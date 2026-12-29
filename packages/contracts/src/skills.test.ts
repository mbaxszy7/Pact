import { describe, expect, it } from 'vitest'

import {
  AGENTS,
  conversationSendInputSchema,
  normalizePinnedSkills,
  pinnedSkillsSetEqual,
} from './index.js'
import {
  composerSkillSelectionSchema,
  frozenSkillInvocationSchema,
  frozenUniversalSkillInvocationSchema,
  MAX_PINNED_SKILLS_PER_ROLE,
  parseComposerCommandPrefix,
  skillArguments,
  SKILL_CATALOG_ITEMS,
  UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES,
  validateSideChatMainSyncContent,
  type SkillSelection,
} from './skills.js'

const selected = (name: string, start: number): SkillSelection => ({
  id: 'a'.repeat(64),
  agentId: 'codex',
  name,
  start,
  end: start + name.length + 1,
})

describe('Composer command boundary', () => {
  it.each([
    ['/first @advisor /second', 'advisor'],
    ['@advisor /first /second', 'advisor'],
    ['/first @security /second', 'security'],
    ['@security /first /second', 'security'],
  ] as const)(
    'routes %s to role %s and shares the exact trailing task across all Skills',
    (commands, roleSlug) => {
      const content = `${commands} --flag 中文\nnext line`
      const prefix = parseComposerCommandPrefix(content)
      expect(prefix.error).toBeUndefined()
      expect(prefix.roleSlug).toBe(roleSlug)
      expect(prefix.skills.map((entry) => entry.name)).toEqual(['first', 'second'])
      expect(skillArguments(content, [])).toBe('--flag 中文\nnext line')
    },
  )

  it('supports /btw with @role and explicitly rejects retired @claude, @codex, @agy, and @gemini mentions', () => {
    const btwAdvisor = parseComposerCommandPrefix('@advisor /btw quick question')
    expect(btwAdvisor.error).toBeUndefined()
    expect(btwAdvisor.btw).toEqual({ start: 9, end: 13 })
    expect(btwAdvisor.roleSlug).toBe('advisor')

    const btwAfter = parseComposerCommandPrefix('/btw @security quick question')
    expect(btwAfter.error).toBeUndefined()
    expect(btwAfter.btw).toEqual({ start: 0, end: 4 })
    expect(btwAfter.roleSlug).toBe('security')

    for (const invalid of [
      '@claude explain this',
      '@codex explain this',
      '@agy explain this',
      '@gemini explain this',
      '/first @gemini check',
      '@agy /btw',
      '/btw @codex',
    ]) {
      const parsed = parseComposerCommandPrefix(invalid)
      expect(parsed.error).toContain('@claude, @codex, and @agy have been retired')
    }

    expect(
      parseComposerCommandPrefix('install @gemini/genai in package.json').error,
    ).toBeUndefined()
    expect(parseComposerCommandPrefix('@gemini/sdk explain package').error).toBeUndefined()

    const unknownBuild = parseComposerCommandPrefix('/build ship settings')
    expect(unknownBuild.error).toBeUndefined()
    expect(unknownBuild.skills).toEqual([{ name: 'build', start: 0, end: 6 }])
    expect(unknownBuild.pact).toBeUndefined()

    const unknownBuildUpper = parseComposerCommandPrefix('/BUILD ship settings')
    expect(unknownBuildUpper.error).toBeUndefined()
    expect(unknownBuildUpper.skills).toEqual([{ name: 'BUILD', start: 0, end: 6 }])
    expect(unknownBuildUpper.pact).toBeUndefined()

    const retiredAll = parseComposerCommandPrefix('@all review this')
    expect(retiredAll.error).toContain('@all has been retired')
    expect(retiredAll.route).toBeUndefined()

    const retiredAllBare = parseComposerCommandPrefix('@all')
    expect(retiredAllBare.error).toContain('@all has been retired')

    const retiredBtwAll = parseComposerCommandPrefix('/btw @all compare options')
    expect(retiredBtwAll.error).toContain('@all has been retired')

    expect(validateSideChatMainSyncContent('@all sync both')).toMatchObject({
      ok: false,
      message: expect.stringContaining('@all has been retired'),
    })

    expect(validateSideChatMainSyncContent('@advisor sync back')).toMatchObject({
      ok: false,
      message: expect.stringContaining('@role'),
    })
    expect(validateSideChatMainSyncContent('@agy sync back')).toMatchObject({
      ok: false,
      message: expect.stringContaining('retired'),
    })
    expect(validateSideChatMainSyncContent('@gemini sync back')).toMatchObject({
      ok: false,
      message: expect.stringContaining('retired'),
    })
    expect(validateSideChatMainSyncContent('Plain conclusion summary')).toEqual({ ok: true })
  })

  it('keeps body references and code text out of explicit command syntax', () => {
    const content = '请解释 /check 和 @claude，代码：`/other`'
    expect(parseComposerCommandPrefix(content)).toEqual({ skills: [], argumentsStart: 0 })
    expect(skillArguments(content, [])).toBe(content)
  })

  it('uses the opaque Skill range rather than absorbing an adjacent suffix', () => {
    const content = '/checkX @claude task'
    const selection = selected('check', 0)
    expect(parseComposerCommandPrefix(content, [selection]).route).toBeUndefined()
    expect(parseComposerCommandPrefix(content, [selection]).skills).toEqual([
      { name: 'check', start: 0, end: 6 },
    ])
    expect(skillArguments(content, [selection])).toBe('X @claude task')
    expect(parseComposerCommandPrefix(content).skills[0]?.name).toBe('checkX')
  })

  it('supports adjacent owned atoms and UTF-16 task text', () => {
    const content = '/check/other😀 task'
    const selections = [selected('check', 0), selected('other', 6)]
    expect(
      parseComposerCommandPrefix(content, selections).skills.map((entry) => entry.name),
    ).toEqual(['check', 'other'])
    expect(skillArguments(content, selections)).toBe('😀 task')
  })

  it('rejects conflicting targets and corrupted/overlapping selected ranges', () => {
    expect(parseComposerCommandPrefix('/check @advisor @security task').error).toContain(
      'one target',
    )
    const selection = selected('check', 0)
    for (const selections of [[selection, selection], [{ ...selection, end: 5 }]]) {
      expect(parseComposerCommandPrefix('/check task', selections).error).toBeDefined()
      expect(() => skillArguments('/check task', selections)).toThrow(
        'selected skill command changed',
      )
    }
  })

  it('refuses a command area over its bound without silently dropping a Skill', () => {
    const content = '/x '.repeat(SKILL_CATALOG_ITEMS + 1) + 'task'
    expect(parseComposerCommandPrefix(content).error).toContain('capacity')
    expect(() => skillArguments(content, [])).toThrow('capacity')
  })
})

describe('Skill trust and payload bounds', () => {
  it('refuses private binding data supplied through Renderer selections', () => {
    expect(
      conversationSendInputSchema.safeParse({
        sessionId: 'ae0f7eea-9fdc-4fcd-9c38-4af81c0e41dc',
        clientMessageId: 'bcd5b50f-4fb1-45a1-8220-d828bb897551',
        content: '/check task',
        expectedCommentsRevision: 0,
        commentIds: [],
        skills: [{ ...selected('check', 0), path: '/private/SKILL.md' }],
      }).success,
    ).toBe(false)
  })

  it('bounds complete frozen metadata while retaining shared task arguments', () => {
    const invocation = {
      version: 'pact-skills-v1',
      arguments: 'task',
      selections: [],
      bindings: Array.from({ length: 20 }, (_, index) => ({
        id: 'a'.repeat(64),
        agentId: 'codex',
        name: `skill-${index}`,
        description: 'd'.repeat(4_096),
        argumentHint: '',
        source: 'user',
      })),
    }
    expect(frozenSkillInvocationSchema.safeParse(invocation).success).toBe(false)
    expect(
      frozenSkillInvocationSchema.parse({
        ...invocation,
        bindings: invocation.bindings.slice(0, 2),
      }).arguments,
    ).toBe('task')
  })

  it('keeps RuntimeAgentId strictly 3 CLIs, normalizes pinnedSkills, and bounds FrozenUniversalSkillInvocation to 32 KiB', () => {
    expect(AGENTS).toEqual(['claude', 'codex', 'agy'])

    const deduped = normalizePinnedSkills([
      { scope: 'global', name: 'ui-atelier' },
      { scope: 'project', name: 'browser-check' },
      { scope: 'global', name: 'ui-atelier' },
    ])
    expect(deduped).toHaveLength(2)
    expect(
      pinnedSkillsSetEqual(deduped, [
        { scope: 'project', name: 'browser-check' },
        { scope: 'global', name: 'ui-atelier' },
      ]),
    ).toBe(true)
    expect(MAX_PINNED_SKILLS_PER_ROLE).toBe(8)

    expect(
      composerSkillSelectionSchema.safeParse({
        origin: 'universal',
        id: 'b'.repeat(64),
        scope: 'project',
        name: 'browser-check',
        start: 0,
        end: 14,
      }).success,
    ).toBe(true)

    // Regression guard (M1 F1): Universal names forbid traversal/reserved/colon names while native keeps plugin:skill.
    for (const bad of ['..', '.', 'foo.', 'a:b', 'con', '.git', '.env', 'credentials']) {
      expect(
        composerSkillSelectionSchema.safeParse({
          origin: 'universal',
          id: 'b'.repeat(64),
          scope: 'global',
          name: bad,
          start: 0,
          end: bad.length + 1,
        }).success,
      ).toBe(false)
    }
    expect(
      composerSkillSelectionSchema.safeParse({
        id: 'a'.repeat(64),
        agentId: 'claude',
        name: 'plugin:skill-name',
        start: 0,
        end: 18,
      }).success,
    ).toBe(true)

    const validFrozen = frozenUniversalSkillInvocationSchema.safeParse({
      version: 'pact-universal-v1',
      entries: [
        {
          id: 'a'.repeat(64),
          scope: 'global',
          name: 'ui-atelier',
          contentHash: 'c'.repeat(64),
          body: 'x'.repeat(16 * 1024),
        },
        {
          id: 'b'.repeat(64),
          scope: 'project',
          name: 'browser-check',
          contentHash: 'd'.repeat(64),
          body: 'y'.repeat(16 * 1024),
        },
      ],
    })
    expect(validFrozen.success).toBe(true)

    const oversizedFrozen = frozenUniversalSkillInvocationSchema.safeParse({
      version: 'pact-universal-v1',
      entries: [
        {
          id: 'a'.repeat(64),
          scope: 'global',
          name: 'ui-atelier',
          contentHash: 'c'.repeat(64),
          body: 'x'.repeat(UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES),
        },
        {
          id: 'b'.repeat(64),
          scope: 'project',
          name: 'browser-check',
          contentHash: 'd'.repeat(64),
          body: 'z',
        },
      ],
    })
    expect(oversizedFrozen.success).toBe(false)
  })
})
