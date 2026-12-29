import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  formatPactSkillIndex,
  serializeAgentPromptEnvelope,
  type AgentRunInput,
} from '@pact/agent-runtime'
import {
  defaultBuiltInAdvisorRole,
  PACT_SKILL_READ_TOOL_NAMES,
  UNIVERSAL_SKILL_INDEX_MAX_BYTES,
  UNIVERSAL_SKILL_INDEX_MAX_ITEMS,
  type CheckPactSkillToolResult,
  type ListPactSkillsToolResult,
  type NormalizedAgentEvent,
  type ReadPactSkillToolResult,
  type RpcResult,
  type RuntimeAgentId,
  type SessionControlToolError,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../../project-file/project-file-reader'
import { RuntimePreparation } from '../../runtime-preparation/runtime-preparation'
import { runDirectoryWorker } from '../../workspace-changes/directory-worker.test-support'
import { WorkspaceChanges } from '../../workspace-changes/workspace-changes'
import { Conversation } from '../conversation'
import { nativeSkillCatalog } from '../native-skill-catalog'

const runtime = vi.hoisted(() => ({
  inputs: [] as AgentRunInput[],
  onRun: undefined as ((input: AgentRunInput) => Promise<void>) | undefined,
}))

function createMockAdapter(id: RuntimeAgentId) {
  return class {
    readonly id = id
    async probe() {
      return { id, available: true }
    }
    async discoverSkills(cwd: string) {
      return nativeSkillCatalog(id, cwd, process.execPath, [])
    }
    async *run(input: AgentRunInput): AsyncGenerator<NormalizedAgentEvent> {
      runtime.inputs.push(input)
      const turnId = `turn-${runtime.inputs.length}`
      yield { agentId: id, type: 'session.started', nativeSessionId: `sess-${id}` }
      yield { agentId: id, type: 'turn.started', turnId }
      if (runtime.onRun) {
        await runtime.onRun(input)
      }
      yield {
        agentId: id,
        type: 'text.completed',
        turnId,
        outputId: `out-${runtime.inputs.length}`,
        text: `Done ${runtime.inputs.length}`,
      }
      yield { agentId: id, type: 'turn.completed', turnId, outcome: 'completed' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
    }
    async dispose() {}
  }
}

vi.mock('../codex-agent-adapter', () => ({ CodexAgentAdapter: createMockAdapter('codex') }))
vi.mock('../claude-agent-adapter', () => ({ ClaudeAgentAdapter: createMockAdapter('claude') }))

const migrationsFolder = resolve(
  import.meta.dirname,
  '../../../../../../packages/persistence/drizzle',
)

const activeFixtures: Array<{
  db: PactDatabase
  conversation: Conversation
  workspaceChanges: WorkspaceChanges
  dir: string
}> = []

function unwrapOk<T>(result: RpcResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected ok RPC, got ${result.error.code}: ${result.error.message}`)
  }
  expect(result.ok).toBe(true)
  return result.value
}

function expectToolOk<T extends { ok: true }>(result: T | SessionControlToolError | undefined): T {
  expect(result?.ok).toBe(true)
  if (!result || !result.ok) {
    throw new Error(`Expected ok tool result, got ${JSON.stringify(result)}`)
  }
  return result
}

function expectToolErr(
  result: { ok: true } | SessionControlToolError | undefined,
): SessionControlToolError {
  expect(result?.ok).toBe(false)
  if (!result || result.ok) {
    throw new Error(`Expected tool error, got ${JSON.stringify(result)}`)
  }
  return result
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    // oxlint-disable-next-line no-await-in-loop -- Bounded polling helper for async run completion.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20))
  }
  throw new Error('Timed out waiting for condition')
}

async function createFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pact-skills-m4a-')))
  const globalSkillsDir = join(dir, 'user-data', 'skills')
  const projectDir = join(dir, 'repo')
  mkdirSync(globalSkillsDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  const createdAt = '2026-12-27T00:00:00.000Z'
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'M4a Repo',
    directoryPath: projectDir,
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M4a Session', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        {
          agentId: 'codex',
          executablePath: process.execPath,
          state: 'ready',
          checkedAt: createdAt,
        },
        {
          agentId: 'claude',
          executablePath: process.execPath,
          state: 'ready',
          checkedAt: createdAt,
        },
      ],
    },
  })
  const projectFiles = new ProjectFileReader(
    db.sessionRepository,
    db.projectCatalogRepository,
    runDirectoryWorker,
  )
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    join(dir, 'ws-storage'),
  )
  await workspaceChanges.initialize()
  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    projectFiles,
    workspaceChanges,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { globalSkillsDir, repository: db.pactSkillsRepository },
  )
  activeFixtures.push({ db, conversation, workspaceChanges, dir })
  return {
    db,
    conversation,
    workspaceChanges,
    dir,
    globalSkillsDir,
    projectDir,
    projectId,
    sessionId,
  }
}

beforeEach(() => {
  runtime.inputs.length = 0
  runtime.onRun = undefined
})

afterEach(async () => {
  await Promise.all(
    activeFixtures.splice(0).map(async (f) => {
      try {
        await f.conversation.dispose()
        await f.workspaceChanges.dispose()
      } finally {
        f.db.close()
        rmSync(f.dir, { recursive: true, force: true })
      }
    }),
  )
  vi.restoreAllMocks()
})

describe('M4a Progressive-Disclosure Index, Read MCP Tools & Quiet Work Log Fact (R06–R10, R15)', () => {
  it('orders Pinned > Project > Global, caps index at <= 4 KiB / <= 32 items independently, and omits when empty (R06, R08)', async () => {
    const { db, conversation, projectDir, globalSkillsDir, sessionId } = await createFixture()

    // 1. Zero eligible skills -> availablePactSkills MUST be omitted (undefined)
    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Hello with no skills',
        expectedCommentsRevision: 0,
        commentIds: [],
      }),
    )
    await waitFor(() => runtime.inputs.length === 1)
    expect(runtime.inputs[0]!.promptEnvelope.availablePactSkills).toBeUndefined()
    expect(serializeAgentPromptEnvelope(runtime.inputs[0]!.promptEnvelope)).not.toContain(
      'Available Pact skills',
    )

    // 2. Create 8 pinned global skills + 34 more global skills + 2 approved project skills
    const pinnedRefs: Array<{ scope: 'global' | 'project'; name: string }> = []
    for (let i = 0; i < 42; i += 1) {
      const name = `global-skill-${String(i).padStart(2, '0')}`
      const skillDir = join(globalSkillsDir, name)
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Reusable guideline number ${i} for workflow checks.\n---\n# ${name}\n`,
        'utf8',
      )
      if (i >= 34) {
        pinnedRefs.push({ scope: 'global', name })
      }
    }
    for (const projName of ['proj-alpha', 'proj-beta']) {
      const projDir = join(projectDir, '.agents', 'skills', projName)
      mkdirSync(projDir, { recursive: true })
      writeFileSync(
        join(projDir, 'SKILL.md'),
        `---\nname: ${projName}\ndescription: Project-specific workflow ${projName}.\n---\n# ${projName}\n`,
        'utf8',
      )
    }
    const projList = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'project', sessionId }),
    )
    const alpha = projList.skills.find((s) => s.name === 'proj-alpha')!
    const beta = projList.skills.find((s) => s.name === 'proj-beta')!
    unwrapOk(
      await conversation.approveUniversalSkill({
        scope: 'project',
        name: 'proj-alpha',
        expectedContentHash: alpha.contentHash,
        sessionId,
      }),
    )
    unwrapOk(
      await conversation.approveUniversalSkill({
        scope: 'project',
        name: 'proj-beta',
        expectedContentHash: beta.contentHash,
        sessionId,
      }),
    )

    // Pin 8 global skills on Lead and verify ordering & bounds
    const current = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      ...current.settings,
      lead: {
        ...current.settings.lead,
        pinnedSkills: pinnedRefs,
      },
    })

    const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')

    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Run with 44 eligible skills and 8 pins',
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
      }),
    )
    await waitFor(() => runtime.inputs.length === 2)

    const rawIndex = runtime.inputs[1]!.promptEnvelope.availablePactSkills
    expect(rawIndex).toBeDefined()
    const lines = rawIndex!.split('\n')
    expect(lines.length).toBeLessThanOrEqual(UNIVERSAL_SKILL_INDEX_MAX_ITEMS)
    expect(Buffer.byteLength(formatPactSkillIndex(rawIndex!))).toBeLessThanOrEqual(
      UNIVERSAL_SKILL_INDEX_MAX_BYTES,
    )
    // First 8 lines are all [pinned]
    for (let i = 0; i < 8; i += 1) {
      expect(lines[i]).toMatch(/^\[pinned\] /u)
    }
    // Next 2 lines are Project skills before unpinned Global skills
    expect(lines[8]).toContain('project /proj-alpha')
    expect(lines[9]).toContain('project /proj-beta')
    expect(lines[10]).toContain('global /global-skill-00')

    // R06: Switch Lead CLI from codex -> claude; pinned skills remain available in index
    const updated = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      ...updated.settings,
      lead: {
        ...updated.settings.lead,
        agentId: 'claude',
      },
    })
    const drafts2 = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (drafts2.scope !== 'drafts') throw new Error('Expected drafts page')
    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Run after switching CLI to claude',
        expectedCommentsRevision: drafts2.commentsRevision,
        commentIds: [],
      }),
    )
    await waitFor(() => runtime.inputs.length === 3)
    expect(runtime.inputs[2]!.promptEnvelope.availablePactSkills).toBe(rawIndex)
  })

  it('enforces read-only access, path/symlink/scripts/byte limits, Turn revocation, deduplicated pact:skill_loaded fact, and AGY immediate read classification (R07, R09, R15)', async () => {
    const { db, conversation, globalSkillsDir, dir, sessionId } = await createFixture()

    // Read-only Pact skill MCP tool names remain the exact 3 expected tools
    expect(PACT_SKILL_READ_TOOL_NAMES).toEqual([
      'list_pact_skills',
      'read_pact_skill',
      'check_pact_skill',
    ])

    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'read-docs',
        description: 'Inspect documentation references.',
        body: 'Use Read, Grep, and TodoWrite if needed.\n# Docs guide\n',
      }),
    )
    const skillRoot = join(globalSkillsDir, 'read-docs')
    mkdirSync(join(skillRoot, 'references'), { recursive: true })
    mkdirSync(join(skillRoot, 'scripts'), { recursive: true })
    writeFileSync(join(skillRoot, 'references', 'api.md'), '# API Reference\n', 'utf8')
    writeFileSync(join(skillRoot, 'references', 'big.md'), 'X'.repeat(33 * 1024), 'utf8')
    writeFileSync(join(skillRoot, 'references', 'chunk.md'), 'C'.repeat(30 * 1024), 'utf8')
    writeFileSync(join(skillRoot, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8')
    const outsideFile = join(dir, 'outside-secret.txt')
    writeFileSync(outsideFile, 'SECRET', 'utf8')
    // Refresh skill metadata after adding legitimate supporting files
    const listedBeforeRun = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'global', sessionId }),
    )
    const updatedSkill = listedBeforeRun.skills.find((s) => s.name === 'read-docs')!

    let capturedPort: AgentRunInput['host']
    const results: {
      roleId?: string | undefined
      canCreateOrMessage?: boolean | undefined
      canOrganize?: boolean | undefined
      createSessionResult?: { ok: true } | SessionControlToolError | undefined
      list?: ListPactSkillsToolResult | SessionControlToolError
      read1?: ReadPactSkillToolResult | SessionControlToolError
      read2?: ReadPactSkillToolResult | SessionControlToolError
      readRef?: ReadPactSkillToolResult | SessionControlToolError
      rejectScript?: ReadPactSkillToolResult | SessionControlToolError
      rejectTraversal?: ReadPactSkillToolResult | SessionControlToolError
      rejectAbsolute?: ReadPactSkillToolResult | SessionControlToolError
      rejectSymlink?: ReadPactSkillToolResult | SessionControlToolError
      rejectOversized?: ReadPactSkillToolResult | SessionControlToolError
      checkDisk?: CheckPactSkillToolResult | SessionControlToolError
      checkDraft?: CheckPactSkillToolResult | SessionControlToolError
      chunkReads?: Array<ReadPactSkillToolResult | SessionControlToolError>
    } = {}

    runtime.onRun = async (input) => {
      capturedPort = input.host
      const sc = input.host?.sessionControl
      results.roleId = input.roleId
      results.canCreateOrMessage = sc?.canCreateOrMessage
      results.canOrganize = sc?.canOrganize
      if (sc?.createSession) {
        results.createSessionResult = await sc.createSession(
          {
            projectId: '22222222-2222-4222-8222-222222222222',
            title: 'Unauthorized',
          },
          { nativeCallId: 'call-1' },
        )
      }
      if (!sc?.listPactSkills || !sc.readPactSkill || !sc.checkPactSkill) return

      results.list = await sc.listPactSkills({ scope: 'all', offset: 0 })
      // Read SKILL.md twice -> only 1 deduplicated pact:skill_loaded activity!
      results.read1 = await sc.readPactSkill({ name: 'read-docs' })
      results.read2 = await sc.readPactSkill({ name: 'read-docs', relativePath: 'SKILL.md' })
      // Read references/api.md -> succeeds, must NOT emit a second pact:skill_loaded activity
      results.readRef = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/api.md',
      })
      // Security rejections: scripts/*, .., absolute path, symlink, > 32 KiB single read
      results.rejectScript = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'scripts/run.sh',
      })
      results.rejectTraversal = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: '../outside-secret.txt',
      })
      results.rejectAbsolute = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: '/etc/passwd',
      })
      results.rejectOversized = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/big.md',
      })

      // R15: check_pact_skill on disk & draft content -> ZERO vendor-tool-name warnings (Read/Grep/TodoWrite)
      results.checkDisk = await sc.checkPactSkill({ name: 'read-docs' })
      results.checkDraft = await sc.checkPactSkill({
        content:
          '---\nname: draft-check\ndescription: Validates draft without vendor sniffing.\n---\nCall Read, Grep, TodoWrite.\n',
      })

      // Cumulative 128 KiB per-turn byte cap (chunk.md is 30 KiB; 5th read exceeds 128 KiB)
      const c1 = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/chunk.md',
      })
      const c2 = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/chunk.md',
      })
      const c3 = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/chunk.md',
      })
      const c4 = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/chunk.md',
      })
      const c5 = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/chunk.md',
      })
      results.chunkReads = [c1, c2, c3, c4, c5]

      // Mid-turn symlink injection MUST fail closed (never escape skill dir)
      symlinkSync(outsideFile, join(skillRoot, 'references', 'escape.md'))
      results.rejectSymlink = await sc.readPactSkill({
        name: 'read-docs',
        relativePath: 'references/escape.md',
      })
    }

    // Trigger read-only @advisor role directly (R07)
    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: '@advisor inspect docs skill',
        expectedCommentsRevision: 0,
        commentIds: [],
      }),
    )
    await waitFor(() => runtime.inputs.length === 1)
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return runs.length >= 1 && runs[0]!.status === 'completed'
    })

    // Read-only advisor role must NOT gain write/management session-control capabilities
    expect(results.roleId).toBe('builtin:advisor')
    expect(results.canCreateOrMessage).toBe(false)
    expect(results.canOrganize).toBe(false)
    expect(expectToolErr(results.createSessionResult).code).toBe('unauthorized_caller')

    expectToolOk(results.list)
    expectToolOk(results.read1)
    expectToolOk(results.read2)
    expect(expectToolOk(results.readRef).content).toContain('# API Reference')

    expect(expectToolErr(results.rejectScript).code).toBe('PERMISSION_DENIED')
    expect(expectToolErr(results.rejectTraversal).code).toBe('PERMISSION_DENIED')
    expect(expectToolErr(results.rejectAbsolute).code).toBe('PERMISSION_DENIED')
    expect(['PERMISSION_DENIED', 'unavailable']).toContain(
      expectToolErr(results.rejectSymlink).code,
    )
    expect(expectToolErr(results.rejectOversized).code).toBe('rate_limited')

    expect(results.chunkReads?.some((r) => !r.ok && r.code === 'rate_limited')).toBe(true)

    // R15: Zero vendor-tool-name warnings
    const checkDisk = expectToolOk(results.checkDisk)
    expect(checkDisk.valid).toBe(true)
    expect(checkDisk.findings.some((f) => JSON.stringify(f).includes('TodoWrite'))).toBe(false)
    const checkDraft = expectToolOk(results.checkDraft)
    expect(checkDraft.valid).toBe(true)
    expect(checkDraft.findings).toEqual([])

    // R07: After Turn completes, frozen handle MUST be revoked
    const afterEnd = expectToolErr(
      await capturedPort!.sessionControl!.readPactSkill!({ name: 'read-docs' }),
    )
    expect(afterEnd.code).toBe('unauthorized_caller')

    // R09: Exactly ONE deduplicated pact:skill_loaded activity with structured JSON detail (zero body/path)
    const snapshot = db.conversationRepository.read(sessionId)
    const loadedActivities = snapshot.activities.filter((a) => a.toolName === 'pact:skill_loaded')
    expect(loadedActivities).toHaveLength(1)
    expect(loadedActivities[0]!.title).toBe('read-docs')
    expect(loadedActivities[0]!.nativeId).toBe(
      `pact-skill:${updatedSkill.id}:${updatedSkill.contentHash}`,
    )
    expect(JSON.parse(loadedActivities[0]!.detail ?? '{}')).toEqual({
      scope: 'global',
      name: 'read-docs',
      skillId: updatedSkill.id,
      contentHash: updatedSkill.contentHash,
    })
    expect(loadedActivities[0]!.detail).not.toContain(globalSkillsDir)
    expect(loadedActivities[0]!.detail).not.toContain('# Docs guide')
  })

  it('exposes Host Global + approved Project skills with Pinned ordering and Project shadowing without local/remote split (R03)', async () => {
    const { db, conversation, projectDir, sessionId } = await createFixture()

    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'host-global-skill',
        description: 'Host global skill available in remote sessions.',
        body: '# Host Global',
      }),
    )

    const projDir = join(projectDir, '.agents', 'skills', 'shared-proj')
    mkdirSync(projDir, { recursive: true })
    writeFileSync(
      join(projDir, 'SKILL.md'),
      '---\nname: shared-proj\ndescription: Approved shared project skill.\n---\n# Shared\n',
      'utf8',
    )
    const unapprovedDir = join(projectDir, '.agents', 'skills', 'unapproved-proj')
    mkdirSync(unapprovedDir, { recursive: true })
    writeFileSync(
      join(unapprovedDir, 'SKILL.md'),
      '---\nname: unapproved-proj\ndescription: Must stay excluded until approved.\n---\n# Unapproved\n',
      'utf8',
    )
    const projList = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'project', sessionId }),
    )
    const projSkill = projList.skills.find((s) => s.name === 'shared-proj')!
    unwrapOk(
      await conversation.approveUniversalSkill({
        scope: 'project',
        name: 'shared-proj',
        expectedContentHash: projSkill.contentHash,
        sessionId,
      }),
    )

    // Pin the Global skill on Lead -> pinned Global + approved Project appear, unapproved stays excluded!
    const current = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      ...current.settings,
      lead: {
        ...current.settings.lead,
        pinnedSkills: [{ scope: 'global', name: 'host-global-skill' }],
      },
    })

    const mcpOutcomes: {
      listAll?: ListPactSkillsToolResult | SessionControlToolError
      listGlobal?: ListPactSkillsToolResult | SessionControlToolError
      readGlobal?: ReadPactSkillToolResult | SessionControlToolError
      readGlobalExplicit?: ReadPactSkillToolResult | SessionControlToolError
      checkGlobal?: CheckPactSkillToolResult | SessionControlToolError
      readProject?: ReadPactSkillToolResult | SessionControlToolError
      readUnapproved?: ReadPactSkillToolResult | SessionControlToolError
    } = {}
    runtime.onRun = async (input) => {
      const sc = input.host!.sessionControl!
      mcpOutcomes.listAll = await sc.listPactSkills!({ scope: 'all', offset: 0 })
      mcpOutcomes.listGlobal = await sc.listPactSkills!({ scope: 'global', offset: 0 })
      mcpOutcomes.readGlobal = await sc.readPactSkill!({ name: 'host-global-skill' })
      mcpOutcomes.readGlobalExplicit = await sc.readPactSkill!({
        name: 'host-global-skill',
        scope: 'global',
      })
      mcpOutcomes.checkGlobal = await sc.checkPactSkill!({
        name: 'host-global-skill',
        scope: 'global',
      })
      mcpOutcomes.readProject = await sc.readPactSkill!({ name: 'shared-proj' })
      mcpOutcomes.readUnapproved = await sc.readPactSkill!({ name: 'unapproved-proj' })
    }

    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Session turn checking Host Global + Project skills',
        expectedCommentsRevision: 0,
        commentIds: [],
      }),
    )
    await waitFor(() => runtime.inputs.length === 1)
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return runs.length === 1 && runs[0]!.status === 'completed'
    })

    const skillIndex = runtime.inputs[0]!.promptEnvelope.availablePactSkills ?? ''
    expect(skillIndex).toContain('host-global-skill')
    expect(skillIndex).toContain('shared-proj')
    expect(skillIndex).not.toContain('unapproved-proj')
    expect(skillIndex.indexOf('host-global-skill')).toBeLessThan(skillIndex.indexOf('shared-proj'))

    const listAll = expectToolOk(mcpOutcomes.listAll)
    expect(listAll.skills.map((s) => s.name)).toEqual(['host-global-skill', 'shared-proj'])
    expect(expectToolOk(mcpOutcomes.listGlobal).skills.map((s) => s.name)).toEqual([
      'host-global-skill',
    ])
    expect(expectToolOk(mcpOutcomes.readGlobal).content).toContain('# Host Global')
    expect(expectToolOk(mcpOutcomes.readGlobalExplicit).content).toContain('# Host Global')
    expect(expectToolOk(mcpOutcomes.checkGlobal).valid).toBe(true)
    expect(expectToolOk(mcpOutcomes.readProject).content).toContain('# Shared')
    expect(expectToolErr(mcpOutcomes.readUnapproved).code).toBe('PERMISSION_DENIED')
  })

  it('serializes parallel read_pact_skill calls without colliding with UI preview, caps draft check at 32 KiB, and truncates long index descriptions (M4a Review Triggers #2, #4, #5)', async () => {
    const { db, conversation, globalSkillsDir, sessionId } = await createFixture()

    // Trigger #5: 3,900-char legal description on Pinned skill MUST NOT starve following skills!
    const longDesc = 'Detailed architectural checklist '.repeat(115).trim()
    const skillADir = join(globalSkillsDir, 'long-desc-skill')
    mkdirSync(join(skillADir, 'references'), { recursive: true })
    writeFileSync(
      join(skillADir, 'SKILL.md'),
      `---\nname: long-desc-skill\ndescription: "${longDesc}"\n---\n# Long Desc Skill\n`,
      'utf8',
    )
    writeFileSync(join(skillADir, 'references', 'part-a.md'), '# Part A\n', 'utf8')
    writeFileSync(join(skillADir, 'references', 'part-b.md'), '# Part B\n', 'utf8')

    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'second-skill',
        description: 'Must still appear in compact index.',
        body: '# Second Skill\n',
      }),
    )

    const current = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      ...current.settings,
      lead: {
        ...current.settings.lead,
        pinnedSkills: [
          { scope: 'global', name: 'long-desc-skill' },
          { scope: 'global', name: 'second-skill' },
        ],
      },
    })

    let parallelReads: Array<ReadPactSkillToolResult | SessionControlToolError> = []
    let previewResult: RpcResult<unknown> | undefined
    let check33k: CheckPactSkillToolResult | SessionControlToolError | undefined
    let check28k: CheckPactSkillToolResult | SessionControlToolError | undefined

    runtime.onRun = async (input) => {
      const sc = input.host!.sessionControl!
      // Trigger #2: parallel read_pact_skill + concurrent UI preview read must all succeed!
      const [r1, r2, r3, uiPreview] = await Promise.all([
        sc.readPactSkill!({ name: 'long-desc-skill', relativePath: 'SKILL.md' }),
        sc.readPactSkill!({ name: 'long-desc-skill', relativePath: 'references/part-a.md' }),
        sc.readPactSkill!({ name: 'long-desc-skill', relativePath: 'references/part-b.md' }),
        conversation.readUniversalSkillPreview({
          scope: 'global',
          name: 'second-skill',
          sessionId,
          activeFile: 'SKILL.md',
          requestId: randomUUID(),
        }),
      ])
      parallelReads = [r1, r2, r3]
      previewResult = uiPreview

      // Trigger #4: check_pact_skill draft content capped at 32 KiB for 3-CLI 64 KiB HTTP safety
      check33k = await sc.checkPactSkill!({
        content: `---\nname: huge-draft\ndescription: Too large.\n---\n${'A'.repeat(33 * 1024)}\n`,
      })
      check28k = await sc.checkPactSkill!({
        content: `---\nname: safe-draft\ndescription: Fits 32 KiB.\n---\n${'B'.repeat(28 * 1024)}\n`,
      })
    }

    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Run parallel read and long description index checks',
        expectedCommentsRevision: 0,
        commentIds: [],
      }),
    )
    await waitFor(() => runtime.inputs.length === 1)
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return runs.length === 1 && runs[0]!.status === 'completed'
    })

    // Trigger #5 assertions
    const index = runtime.inputs[0]!.promptEnvelope.availablePactSkills!
    expect(Buffer.byteLength(formatPactSkillIndex(index))).toBeLessThanOrEqual(
      UNIVERSAL_SKILL_INDEX_MAX_BYTES,
    )
    expect(index).toContain('[pinned] global /long-desc-skill')
    expect(index).toContain('[pinned] global /second-skill')

    // Trigger #2 assertions
    expect(expectToolOk(parallelReads[0]).content).toContain('# Long Desc Skill')
    expect(expectToolOk(parallelReads[1]).content).toContain('# Part A')
    expect(expectToolOk(parallelReads[2]).content).toContain('# Part B')
    expect(previewResult?.ok).toBe(true)

    // Trigger #4 assertions
    expect(expectToolErr(check33k).code).toBe('invalid_arguments')
    expect(expectToolOk(check28k).valid).toBe(true)
  })
})
