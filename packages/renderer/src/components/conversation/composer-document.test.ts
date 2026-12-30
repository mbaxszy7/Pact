import { describe, expect, it } from 'vitest'

import { defaultBuiltInSessionAdvisorRole, parseComposerCommandPrefix } from '@pact/contracts'

import {
  composerHasContent,
  composerListCommand,
  composerPactCommand,
  editComposerDocument,
  extractBtwSideChatDraft,
  extractComposerFileMentions,
  extractComposerMainMentions,
  formatWorkspaceFileMentionToken,
  indexComposerLists,
  normalizeWorkspaceFilePath,
  releaseComposerRoute,
  resolveComposerRoute,
  wholeComposerAtoms,
  type ComposerDocument,
} from './composer-document'
import { mentionQueryAt } from './conversation-view-helpers'

const document = (text: string): ComposerDocument => ({ text, skills: [] })
function command(
  value: ComposerDocument,
  start: number,
  action: Parameters<typeof composerListCommand>[2],
) {
  const result = composerListCommand(value, { start, end: start }, action)
  if (!result) throw new Error('Expected an owned list transaction')
  return result
}

describe('Pact command projection ranges', () => {
  it.each(['plan', 'review'])('projects completed /%s without native metadata', (name) => {
    expect(composerPactCommand(document(`  /${name} task`))).toEqual({
      kind: 'pact',
      name,
      start: 2,
      end: 3 + name.length,
    })
    expect(composerPactCommand(document(`/${name}`))).toBeUndefined()
    expect(composerPactCommand(document(`body /${name} task`))).toBeUndefined()
    expect(composerPactCommand(document(`@codex /${name} task`))).toBeUndefined()
  })

  it('keeps explicit native names and conflicting command syntax as their original facts', () => {
    expect(
      composerPactCommand({
        text: '/plan task',
        skills: [
          {
            id: 'a'.repeat(64),
            agentId: 'codex',
            name: 'plan',
            start: 0,
            end: 5,
          },
        ],
      }),
    ).toBeUndefined()
    for (const text of ['/plan /build task', '/native /plan task', '`/plan` task'])
      expect(composerPactCommand(document(text))).toBeUndefined()
    expect(wholeComposerAtoms(document('/plan task'), { start: 4, end: 5 })).toEqual({
      start: 0,
      end: 5,
    })
  })
})

describe('canonical list editing', () => {
  it('keeps an arbitrary start and renumbers an inserted middle item', () => {
    const value = document('7. first\n8. second')
    const next = command(value, '7. first'.length, 'break')
    expect(next.document.text).toBe('7. first\n8. \n9. second')
    expect(next.selection).toEqual({ start: 12, end: 12 })
    expect(value.text).toBe('7. first\n8. second')
  })

  it('increments long decimal starts without numeric precision loss', () => {
    const value = document('999999999999999999999999. work')
    expect(command(value, value.text.length, 'break').document.text).toBe(
      '999999999999999999999999. work\n1000000000000000000000000. ',
    )
  })

  it('requires a parent, supports indent/outdent, and refuses a third level', () => {
    const first = document('1. first')
    expect(command(first, first.text.length, 'indent').document).toEqual(first)
    const value = document('1. first\n2. second')
    const child = command(value, value.text.length, 'indent')
    expect(child.document.text).toBe('1. first\n    a. second')
    expect(command(child.document, child.selection.start, 'indent').document).toEqual(
      child.document,
    )
    expect(command(child.document, child.selection.start, 'outdent').document.text).toBe(value.text)
  })

  it('continues child letters from z to aa', () => {
    const value = document(
      '1. parent\n' +
        Array.from(
          { length: 26 },
          (_, index) => `    ${String.fromCharCode(97 + index)}. child`,
        ).join('\n'),
    )
    expect(command(value, value.text.length, 'break').document.text).toBe(value.text + '\n    aa. ')
  })

  it('lifts an empty child and then exits an empty top-level item', () => {
    const value = document('1. parent\n    a. ')
    const lifted = command(value, value.text.length, 'break')
    expect(lifted.document.text).toBe('1. parent\n2. ')
    expect(command(lifted.document, lifted.selection.start, 'break').document.text).toBe(
      '1. parent\n',
    )
    expect(composerHasContent('1. \n    a. ')).toBe(false)
  })

  it('preserves body text when Backspace lifts or removes the list prefix', () => {
    const value = document('1. parent\n    a. child')
    const lifted = command(value, '1. parent\n    a. '.length, 'backspace')
    expect(lifted.document.text).toBe('1. parent\n2. child')
    const plain = command(lifted.document, '1. parent\n2. '.length, 'backspace')
    expect(plain.document.text).toBe('1. parent\nchild')
  })

  it('moves opaque Skill facts with numbering and deletes the whole atom on partial replacement', () => {
    const text = '9. parent\n10. /check body'
    const start = text.indexOf('/check')
    const value: ComposerDocument = {
      text,
      route: { type: 'agent', agentId: 'codex' },
      returnedInputOperationId: '094bfd68-9cc5-44b2-b26e-b5da8569d6d7',
      skills: [{ id: 'a'.repeat(64), agentId: 'codex', name: 'check', start, end: start + 6 }],
    }
    const child = command(value, value.text.length, 'indent').document
    expect(child.text).toBe('9. parent\n    a. /check body')
    expect(child.skills).toEqual([{ ...value.skills[0]!, start: 17, end: 23 }])
    expect(child.route).toEqual(value.route)
    expect(child.returnedInputOperationId).toBe(value.returnedInputOperationId)
    const removed = editComposerDocument(child, { start: 18, end: 19, text: '' }).document
    expect(removed.text).toBe('9. parent\n    a.  body')
    expect(removed.skills).toEqual([])
    expect(value.skills[0]?.start).toBe(start)
  })

  it('refuses oversized list structure without changing the original draft', () => {
    const value = document('1. kept')
    const pasted = Array.from({ length: 1_025 }, (_, index) => `${index + 1}. task`).join('\n')
    expect(() => indexComposerLists(pasted)).toThrow('1,024')
    expect(() =>
      editComposerDocument(value, { start: 0, end: value.text.length, text: pasted }),
    ).toThrow('1,024')
    expect(value).toEqual(document('1. kept'))
  })
})

describe('routing current and returned drafts', () => {
  it('uses current explicit role syntax on a new Send of returned input', () => {
    const advisor = defaultBuiltInSessionAdvisorRole('claude')
    expect(
      resolveComposerRoute(
        {
          ...document('/check @advisor task'),
          route: { type: 'primary', agentId: 'codex' },
          returnedInputOperationId: '094bfd68-9cc5-44b2-b26e-b5da8569d6d7',
        },
        'codex',
        { roles: [advisor] },
      ),
    ).toEqual({
      route: {
        type: 'role',
        roleSlug: 'advisor',
        agentId: 'claude',
      },
      targets: ['claude'],
      sendRoute: undefined,
    })
  })

  it('retains fixed fallback targets until receipt release and then uses current primary', () => {
    const value: ComposerDocument = {
      ...document('task'),
      route: { type: 'primary', agentId: 'codex' },
      returnedInputOperationId: '094bfd68-9cc5-44b2-b26e-b5da8569d6d7',
    }
    expect(resolveComposerRoute(value, 'claude').targets).toEqual(['codex'])
    expect(
      resolveComposerRoute(
        { ...value, route: releaseComposerRoute(value.route), returnedInputOperationId: undefined },
        'claude',
      ).targets,
    ).toEqual(['claude'])
  })

  it('extracts /btw drafts with shifted skill offsets and projects inline @Main atoms with CJK/email boundary guards', () => {
    expect(composerPactCommand(document('/btw quick question'))).toEqual({
      kind: 'pact',
      name: 'btw',
      start: 0,
      end: 4,
    })
    expect(composerPactCommand(document('/btw'))).toBeUndefined()

    const btwDraft = extractBtwSideChatDraft({
      text: '/btw /audit check auth',
      skills: [{ id: 'a'.repeat(64), agentId: 'claude', name: 'audit', start: 5, end: 11 }],
    })
    expect(btwDraft).toEqual({
      text: '/audit check auth',
      skills: [{ id: 'a'.repeat(64), agentId: 'claude', name: 'audit', start: 0, end: 6 }],
      returnedInputOperationId: undefined,
      mention: undefined,
      route: undefined,
    })

    // @Main is purely an inline prompt mention, never a ComposerRoute override
    expect(resolveComposerRoute(document('@Main takeaway'), 'codex').route).toEqual({
      type: 'primary',
    })

    // Shared CJK-friendly leading/trailing boundaries for mentionQueryAt & extractComposerMainMentions
    expect(mentionQueryAt('你总结一下上面的聊天，让@', 13)).toEqual({
      start: 12,
      end: 13,
      query: '',
      atLineStart: false,
    })
    expect(mentionQueryAt('foo@Main', 8)).toBeUndefined()
    expect(mentionQueryAt('a+b@Main', 8)).toBeUndefined()
    expect(mentionQueryAt('https://x.com/@main', 19)).toBeUndefined()
    // Completed @Main followed by spaceless CJK or punctuation closes the mention popover
    expect(mentionQueryAt('让@Main知晓', 8)).toBeUndefined()
    expect(mentionQueryAt('让@Main知晓', 6)).toBeUndefined()
    expect(mentionQueryAt('让@Main，请同步', 10)).toBeUndefined()
    expect(mentionQueryAt('(@Main)', 7)).toBeUndefined()
    expect(mentionQueryAt('Ask @Main.', 10)).toBeUndefined()
    // File mention queries starting with @main remain active
    expect(mentionQueryAt('check @main.ts', 14)).toEqual({
      start: 6,
      end: 14,
      query: 'main.ts',
      atLineStart: false,
    })

    expect(extractComposerMainMentions('你总结一下上面的聊天，让@Main知晓')).toEqual([
      { kind: 'main', token: '@Main', start: 12, end: 17 },
    ])
    expect(extractComposerMainMentions('Please summarize and let @Main know.')).toEqual([
      { kind: 'main', token: '@Main', start: 25, end: 30 },
    ])
    expect(extractComposerMainMentions('Ask @Main. Next')).toEqual([
      { kind: 'main', token: '@Main', start: 4, end: 9 },
    ])
    expect(extractComposerMainMentions('(@Main) 让@Main：看下')).toEqual([
      { kind: 'main', token: '@Main', start: 1, end: 6 },
      { kind: 'main', token: '@Main', start: 9, end: 14 },
    ])
    expect(
      extractComposerMainMentions(
        'foo@Main.com a+b@Main.com (@Main.com) @Mainland 123@Main @Main_2 @main.ts @Main.tsx @main/index.ts https://x.com/@main/a https://x.com/@main',
      ),
    ).toEqual([])

    // Atomic range expansion includes @Main only when includeMainMentions is enabled (side chat)
    const cjkDoc = document('让@Main知晓')
    expect(wholeComposerAtoms(cjkDoc, { start: 3, end: 3 }, false, false)).toEqual({
      start: 3,
      end: 3,
    })
    expect(wholeComposerAtoms(cjkDoc, { start: 3, end: 3 }, false, true)).toEqual({
      start: 1,
      end: 6,
    })
  })

  it('resolves @advisor backed by agy and /btw @advisor /skill handoff cleanly', () => {
    const agyAdvisor = defaultBuiltInSessionAdvisorRole('agy')
    expect(
      resolveComposerRoute(document('@advisor inspect trajectory'), 'claude', {
        roles: [agyAdvisor],
      }),
    ).toEqual({
      route: {
        type: 'role',
        roleSlug: 'advisor',
        agentId: 'agy',
      },
      targets: ['agy'],
      sendRoute: undefined,
    })

    const roleRoute = {
      type: 'role' as const,
      roleSlug: 'advisor',
      agentId: 'agy' as const,
    }
    const btwAgy = extractBtwSideChatDraft({
      text: '/btw @advisor /trace check latency',
      mention: { route: roleRoute, token: '@advisor', start: 5, end: 13 },
      route: roleRoute,
      skills: [{ id: 'c'.repeat(64), agentId: 'agy', name: 'trace', start: 14, end: 20 }],
    })
    expect(btwAgy).toEqual({
      text: '@advisor /trace check latency',
      mention: { route: roleRoute, token: '@advisor', start: 0, end: 8 },
      route: undefined,
      skills: [{ id: 'c'.repeat(64), agentId: 'agy', name: 'trace', start: 9, end: 15 }],
      returnedInputOperationId: undefined,
    })
  })
})

describe('workspace file mentions', () => {
  it('formats root extensionless files with @./ prefix so they never collide with @role routing', () => {
    expect(normalizeWorkspaceFilePath('.\\src\\auth\\token-store.ts')).toBe(
      'src/auth/token-store.ts',
    )
    expect(formatWorkspaceFileMentionToken('Makefile')).toBe('@./Makefile')
    expect(formatWorkspaceFileMentionToken('./Dockerfile')).toBe('@./Dockerfile')
    expect(formatWorkspaceFileMentionToken('src/auth/token-store.ts')).toBe(
      '@src/auth/token-store.ts',
    )
    expect(formatWorkspaceFileMentionToken('.gitignore')).toBe('@.gitignore')

    const text = '@./Makefile check build targets'
    expect(parseComposerCommandPrefix(text, []).roleSlug).toBeUndefined()
    expect(resolveComposerRoute(document(text), 'codex').route).toEqual({ type: 'primary' })
  })

  it('extracts plausible workspace paths across trailing-space and message modes while rejecting non-files', () => {
    const sample =
      '@./Makefile @./Makefile. @.gitignore @.github/workflows/ci.yml @src/auth/token-store.ts @. @.. @../etc/passwd foo@bar.com @pact/contracts @advisor'

    expect(
      extractComposerFileMentions(sample, { requireTrailingSpace: true }).map((entry) => ({
        path: entry.path,
        name: entry.name,
      })),
    ).toEqual([
      { path: './Makefile', name: 'Makefile' },
      { path: '.gitignore', name: '.gitignore' },
      { path: '.github/workflows/ci.yml', name: 'ci.yml' },
      { path: 'src/auth/token-store.ts', name: 'token-store.ts' },
    ])

    expect(
      extractComposerFileMentions(sample, { requireTrailingSpace: false }).map((entry) => ({
        path: entry.path,
        name: entry.name,
      })),
    ).toEqual([
      { path: './Makefile', name: 'Makefile' },
      { path: './Makefile', name: 'Makefile' },
      { path: '.gitignore', name: '.gitignore' },
      { path: '.github/workflows/ci.yml', name: 'ci.yml' },
      { path: 'src/auth/token-store.ts', name: 'token-store.ts' },
    ])

    expect(
      wholeComposerAtoms(document('Inspect @src/auth/token-store.ts now'), { start: 12, end: 15 }),
    ).toEqual({
      start: 8,
      end: 32,
    })
  })

  it('preserves numbered lines inside nested triple-backtick fences wrapped by a four-backtick fence', () => {
    const wrapped = [
      'Terminal `Test` (exit 1):',
      '````text',
      '```',
      '1. expected',
      '9. actual',
      '```',
      '````',
    ].join('\n')
    const edited = editComposerDocument(document(''), { start: 0, end: 0, text: wrapped })
    expect(edited.document.text).toBe(wrapped)
    expect(indexComposerLists(wrapped).groups).toEqual([])
  })
})
