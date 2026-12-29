import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'

import {
  defaultBuiltInAdvisorRole,
  type AppError,
  type NormalizedAgentEvent,
  type RpcResult,
  type RuntimeAgentId,
  type SessionControlToolError,
  type SkillChangeProposalToolResult,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../../project-file/project-file-reader'
import { RuntimePreparation } from '../../runtime-preparation/runtime-preparation'
import { runDirectoryWorker } from '../../workspace-changes/directory-worker.test-support'
import { WorkspaceChanges } from '../../workspace-changes/workspace-changes'
import { Conversation } from '../conversation'
import { nativeSkillCatalog } from '../native-skill-catalog'
import { pactSkillToolCatalog, pactSkillWriteToolCatalog } from './skill-mcp'
import { validateUniversalSkill } from './validator'

const runtime = vi.hoisted(() => ({
  inputs: [] as AgentRunInput[],
  onRun: undefined as ((input: AgentRunInput) => Promise<void>) | undefined,
  holdRun: undefined as Promise<void> | undefined,
  runStarted: undefined as (() => void) | undefined,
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
      if (runtime.holdRun) {
        runtime.runStarted?.()
        await runtime.holdRun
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
  expect(result.ok).toBe(true)
  if (!result.ok) {
    throw new Error(`Expected ok RPC, got ${result.error.code}: ${result.error.message}`)
  }
  return result.value
}

function unwrapErr(result: RpcResult<unknown>): AppError {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('Expected error RPC, got ok')
  return result.error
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pact-skills-m4b-')))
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
    name: 'M4b Repo',
    directoryPath: projectDir,
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M4b Session', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'full',
    },
    null,
    undefined,
    undefined,
    { confirmedFullAccess: true },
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
  runtime.holdRun = undefined
  runtime.runStarted = undefined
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

describe('M4b Agent Skill CRUD Proposals, Staged Confirmation & Crash Reconciliation (R13, R14)', () => {
  it('stages non-blocking create/update/delete proposals even in full permission mode, blocks unauthorized roles/remote, and refuses multi-file delete (R13)', async () => {
    const { db, conversation, globalSkillsDir, sessionId } = await createFixture()

    // Seed a multi-file global skill so delete_pact_skill must refuse with HAS_SUPPORTING_FILES
    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'multi-file',
        description: 'Has supporting files.',
        body: '# Main instructions\n',
      }),
    )
    mkdirSync(join(globalSkillsDir, 'multi-file', 'references'), { recursive: true })
    writeFileSync(
      join(globalSkillsDir, 'multi-file', 'references', 'extra.md'),
      '# Extra reference\n',
      'utf8',
    )
    const seededList = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'global', sessionId }),
    )
    const multiFileSkill = seededList.skills.find((s) => s.name === 'multi-file')!

    const leadOut: {
      canPropose?: boolean | undefined
      create1?: SkillChangeProposalToolResult | SessionControlToolError | undefined
      createIdempotent?: SkillChangeProposalToolResult | SessionControlToolError | undefined
      deleteMulti?: SkillChangeProposalToolResult | SessionControlToolError | undefined
    } = {}

    const newSkillMd =
      '---\nname: agent-authored\ndescription: Authored by agent.\n---\n# Follow checklist\n'
    runtime.onRun = async (input) => {
      const sc = input.host!.sessionControl!
      leadOut.canPropose = sc.canProposeSkillChange
      leadOut.create1 = await sc.savePactSkill!(
        {
          scope: 'global',
          name: 'agent-authored',
          content: newSkillMd,
          expectedHash: null,
        },
        { nativeCallId: 'call-create-1' },
      )
      // Replaying same (runId, nativeCallId) with identical args is idempotent
      leadOut.createIdempotent = await sc.savePactSkill!(
        {
          scope: 'global',
          name: 'agent-authored',
          content: newSkillMd,
          expectedHash: null,
        },
        { nativeCallId: 'call-create-1' },
      )
      // Multi-file skill deletion MUST be refused with HAS_SUPPORTING_FILES
      leadOut.deleteMulti = await sc.deletePactSkill!(
        {
          scope: 'global',
          name: 'multi-file',
          expectedHash: multiFileSkill.contentHash,
        },
        { nativeCallId: 'call-delete-multi' },
      )
    }

    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Propose a new skill',
        expectedCommentsRevision: 0,
        commentIds: [],
      }),
    )
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return runs.length === 1 && runs[0]!.status === 'completed'
    })

    expect(leadOut.canPropose).toBe(true)
    const created = expectToolOk(leadOut.create1)
    expect(created.status).toBe('pending_user_confirmation')
    expect(created.operation).toBe('create')
    expect(expectToolOk(leadOut.createIdempotent).proposalId).toBe(created.proposalId)

    // Disk MUST NOT have been silently written even under permissionMode: 'full'!
    expect(existsSync(join(globalSkillsDir, 'agent-authored', 'SKILL.md'))).toBe(false)

    // Multi-file delete rejected cleanly
    const deleteMultiErr = expectToolErr(leadOut.deleteMulti)
    expect(deleteMultiErr.code).toBe('conflict')
    expect(deleteMultiErr.message).toContain('HAS_SUPPORTING_FILES')

    // Remote read & resolve MUST succeed identically to local (with coalesced read + R05 parity)
    const [remoteDetail, localDetail] = await Promise.all([
      conversation.readSkillChangeProposal(
        { sessionId, proposalId: created.proposalId },
        { remoteRestricted: true },
      ),
      conversation.readSkillChangeProposal({ sessionId, proposalId: created.proposalId }),
    ])
    expect(unwrapOk(remoteDetail).proposal.id).toBe(created.proposalId)
    expect(unwrapOk(localDetail).proposal.id).toBe(created.proposalId)
    const remoteResolved = unwrapOk(
      await conversation.resolveSkillChangeProposal(
        { sessionId, proposalId: created.proposalId, decision: 'confirm' },
        { remoteRestricted: true },
      ),
    )
    expect(remoteResolved.proposal.status).toBe('applied')
    expect(existsSync(join(globalSkillsDir, 'agent-authored', 'SKILL.md'))).toBe(true)

    // Read-only @advisor role MUST NOT receive write proposal capability
    let advisorCanPropose: boolean | undefined = true
    let advisorHasSave: boolean | undefined = true
    runtime.onRun = async (input) => {
      advisorCanPropose = input.host?.sessionControl?.canProposeSkillChange
      advisorHasSave = typeof input.host?.sessionControl?.savePactSkill === 'function'
    }
    const drafts1 = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (drafts1.scope !== 'drafts') throw new Error('Expected drafts')
    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: '@advisor check something',
        expectedCommentsRevision: drafts1.commentsRevision,
        commentIds: [],
      }),
    )
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return runs.length === 2 && runs[1]!.status === 'completed'
    })
    expect(advisorCanPropose).toBeFalsy()
    expect(advisorHasSave).toBe(false)

    // Paired remote callers invoke the same Lead send path and receive proposal tools identically.
    let remoteCanPropose: boolean | undefined = false
    let remoteHasSave: boolean | undefined = false
    runtime.onRun = async (input) => {
      remoteCanPropose = input.host?.sessionControl?.canProposeSkillChange
      remoteHasSave = typeof input.host?.sessionControl?.savePactSkill === 'function'
    }
    const drafts2 = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (drafts2.scope !== 'drafts') throw new Error('Expected drafts')
    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Paired lead proposal attempt',
        expectedCommentsRevision: drafts2.commentsRevision,
        commentIds: [],
      }),
    )
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return runs.length === 3 && runs[2]!.status === 'completed'
    })
    expect(remoteCanPropose).toBe(true)
    expect(remoteHasSave).toBe(true)
  })

  it('confirms create/update (preserving references/scripts)/delete, blocks project confirm during active Run, detects CAS drift, declines cleanly, and scrubs proposedContent (R14)', async () => {
    const { db, conversation, globalSkillsDir, projectDir, sessionId } = await createFixture()

    // 1. Stage create (project) + update (global with supporting files) + delete (global single-file)
    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'keep-refs',
        description: 'Has refs to preserve.',
        body: '# Old body\n',
      }),
    )
    mkdirSync(join(globalSkillsDir, 'keep-refs', 'references'), { recursive: true })
    mkdirSync(join(globalSkillsDir, 'keep-refs', 'scripts'), { recursive: true })
    writeFileSync(
      join(globalSkillsDir, 'keep-refs', 'references', 'doc.md'),
      '# Preserved ref\n',
      'utf8',
    )
    writeFileSync(
      join(globalSkillsDir, 'keep-refs', 'scripts', 'tool.sh'),
      '#!/bin/sh\necho ok\n',
      'utf8',
    )

    const singleSkill = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'single-drop',
        description: 'Will be deleted.',
        body: '# Drop me\n',
      }),
    )
    const listedGlobal = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'global', sessionId }),
    )
    const keepRefsSkill = listedGlobal.skills.find((s) => s.name === 'keep-refs')!

    const staged: {
      createProj?: SkillChangeProposalToolResult | SessionControlToolError | undefined
      updateGlobal?: SkillChangeProposalToolResult | SessionControlToolError | undefined
      deleteSingle?: SkillChangeProposalToolResult | SessionControlToolError | undefined
    } = {}

    const releaseRun = Promise.withResolvers<void>()
    const startedRun = Promise.withResolvers<void>()
    runtime.holdRun = releaseRun.promise
    runtime.runStarted = () => startedRun.resolve()
    runtime.onRun = async (input) => {
      const sc = input.host!.sessionControl!
      staged.createProj = await sc.savePactSkill!(
        {
          scope: 'project',
          name: 'proj-new',
          content: '---\nname: proj-new\ndescription: New project skill.\n---\n# Project Skill\n',
          expectedHash: null,
        },
        { nativeCallId: 'c-proj' },
      )
      staged.updateGlobal = await sc.savePactSkill!(
        {
          scope: 'global',
          name: 'keep-refs',
          content: '---\nname: keep-refs\ndescription: Updated desc.\n---\n# Updated body\n',
          expectedHash: keepRefsSkill.contentHash,
        },
        { nativeCallId: 'u-global' },
      )
      staged.deleteSingle = await sc.deletePactSkill!(
        {
          scope: 'global',
          name: 'single-drop',
          expectedHash: singleSkill.contentHash,
        },
        { nativeCallId: 'd-single' },
      )
    }

    try {
      unwrapOk(
        await conversation.send({
          sessionId,
          clientMessageId: randomUUID(),
          content: 'Stage 3 skill proposals',
          expectedCommentsRevision: 0,
          commentIds: [],
        }),
      )
      await startedRun.promise

      const projProposal = expectToolOk(staged.createProj)
      const updateProposal = expectToolOk(staged.updateGlobal)
      const deleteProposal = expectToolOk(staged.deleteSingle)

      // While the run is active, confirming a PROJECT skill proposal MUST reject with WORKSPACE_BUSY and stay pending!
      const busyErr = unwrapErr(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: projProposal.proposalId,
          decision: 'confirm',
        }),
      )
      expect(busyErr.code).toBe('WORKSPACE_BUSY')
      expect(db.pactSkillsRepository.getById(projProposal.proposalId)?.status).toBe('pending')

      // Release run and wait for completion
      releaseRun.resolve()
      await waitFor(() => {
        const runs = db.conversationRepository.read(sessionId).runs
        return runs.length === 1 && runs[0]!.status === 'completed'
      })

      // Read detail before confirm: proposedContent is present
      const detail = unwrapOk(
        await conversation.readSkillChangeProposal({
          sessionId,
          proposalId: updateProposal.proposalId,
        }),
      )
      expect(detail.proposedContent).toContain('# Updated body')
      expect(detail.currentContent).toContain('# Old body')
      expect(detail.hasSupportingFiles).toBe(true)
      expect(detail.findings.some((f) => f.code === 'scripts')).toBe(true)
      db.pactSkillsRepository.upsertEnabled('global', 'keep-refs', false)

      // Confirm project create -> writes to .agents/skills/proj-new/SKILL.md, approves it, scrubs proposedContent!
      const appliedProj = unwrapOk(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: projProposal.proposalId,
          decision: 'confirm',
        }),
      )
      expect(appliedProj.proposal.status).toBe('applied')
      expect(
        readFileSync(join(projectDir, '.agents', 'skills', 'proj-new', 'SKILL.md'), 'utf8'),
      ).toContain('# Project Skill')
      expect(db.pactSkillsRepository.getById(projProposal.proposalId)?.proposedContent).toBeNull()
      const listedProj = unwrapOk(
        await conversation.listUniversalSkills({ scope: 'project', sessionId }),
      )
      expect(listedProj.skills.find((s) => s.name === 'proj-new')?.approved).toBe(true)

      // Confirm global update -> updates SKILL.md AND preserves references/doc.md + scripts/tool.sh!
      const appliedUpdate = unwrapOk(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: updateProposal.proposalId,
          decision: 'confirm',
        }),
      )
      expect(appliedUpdate.proposal.status).toBe('applied')
      expect(db.pactSkillsRepository.get('global', 'keep-refs')?.enabled).toBe(false)
      expect(readFileSync(join(globalSkillsDir, 'keep-refs', 'SKILL.md'), 'utf8')).toContain(
        '# Updated body',
      )
      expect(
        readFileSync(join(globalSkillsDir, 'keep-refs', 'references', 'doc.md'), 'utf8'),
      ).toContain('# Preserved ref')
      expect(
        readFileSync(join(globalSkillsDir, 'keep-refs', 'scripts', 'tool.sh'), 'utf8'),
      ).toContain('echo ok')
      expect(db.pactSkillsRepository.getById(updateProposal.proposalId)?.proposedContent).toBeNull()

      // Confirm single-file delete -> removes directory!
      const appliedDelete = unwrapOk(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: deleteProposal.proposalId,
          decision: 'confirm',
        }),
      )
      expect(appliedDelete.proposal.status).toBe('applied')
      expect(existsSync(join(globalSkillsDir, 'single-drop'))).toBe(false)

      // Trigger #5: Delete proposal where a supporting file appears before confirm MUST fail with HAS_SUPPORTING_FILES and keep SKILL.md intact!
      const lateSupportSkill = unwrapOk(
        await conversation.createBlankUniversalSkill({
          scope: 'global',
          name: 'late-support',
          description: 'Single file at stage time.',
          body: '# Keep me intact\n',
        }),
      )
      const lateDeleteRow = db.pactSkillsRepository.createOrGetIdempotent({
        sessionId,
        runId: randomUUID(),
        nativeCallId: 'late-delete-1',
        operation: 'delete',
        scope: 'global',
        name: 'late-support',
        expectedHash: lateSupportSkill.contentHash,
        proposedHash: null,
        proposedContent: null,
        requestHash: createHash('sha256').update('late-delete-1').digest('hex'),
      })
      mkdirSync(join(globalSkillsDir, 'late-support', 'references'), { recursive: true })
      writeFileSync(
        join(globalSkillsDir, 'late-support', 'references', 'added.md'),
        '# Added before confirm\n',
        'utf8',
      )
      const lateDeleteErr = unwrapErr(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: lateDeleteRow.id,
          decision: 'confirm',
        }),
      )
      expect(lateDeleteErr.code).toBe('CONFLICT')
      expect(lateDeleteErr.message).toContain('HAS_SUPPORTING_FILES')
      expect(readFileSync(join(globalSkillsDir, 'late-support', 'SKILL.md'), 'utf8')).toContain(
        '# Keep me intact',
      )

      // Decline + CAS drift checks
      const declineRow = db.pactSkillsRepository.createOrGetIdempotent({
        sessionId,
        runId: randomUUID(),
        nativeCallId: 'decline-1',
        operation: 'create',
        scope: 'global',
        name: 'declined-skill',
        expectedHash: null,
        proposedHash: 'a'.repeat(64),
        proposedContent: '---\nname: declined-skill\ndescription: Declined.\n---\n# Declined\n',
        requestHash: createHash('sha256').update('decline-1').digest('hex'),
      })
      const declined = unwrapOk(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: declineRow.id,
          decision: 'decline',
        }),
      )
      expect(declined.proposal.status).toBe('declined')
      expect(existsSync(join(globalSkillsDir, 'declined-skill'))).toBe(false)
      expect(db.pactSkillsRepository.getById(declineRow.id)?.proposedContent).toBeNull()

      const driftRow = db.pactSkillsRepository.createOrGetIdempotent({
        sessionId,
        runId: randomUUID(),
        nativeCallId: 'drift-1',
        operation: 'update',
        scope: 'global',
        name: 'keep-refs',
        expectedHash: 'e'.repeat(64),
        proposedHash: 'f'.repeat(64),
        proposedContent: '---\nname: keep-refs\ndescription: Stale update.\n---\n# Stale\n',
        requestHash: createHash('sha256').update('drift-1').digest('hex'),
      })
      expect(
        unwrapErr(
          await conversation.readSkillChangeProposal({ sessionId, proposalId: driftRow.id }),
        ).code,
      ).toBe('CONFLICT')
      expect(
        unwrapErr(
          await conversation.resolveSkillChangeProposal({
            sessionId,
            proposalId: driftRow.id,
            decision: 'confirm',
          }),
        ).code,
      ).toBe('CONFLICT')
      expect(db.pactSkillsRepository.getById(driftRow.id)?.status).toBe('conflict')
      expect(readFileSync(join(globalSkillsDir, 'keep-refs', 'SKILL.md'), 'utf8')).toContain(
        '# Updated body',
      )
    } finally {
      releaseRun.resolve()
    }
  })

  it('reconciles interrupted applying proposals and expires stale pending rows on startup (R14)', async () => {
    const { db, conversation, globalSkillsDir, sessionId } = await createFixture()

    const runId = randomUUID()
    const now = new Date()
    const past = new Date(now.getTime() - 60 * 60 * 1000)

    const appliedBody = '---\nname: crash-applied\ndescription: Already on disk.\n---\n# Applied\n'
    mkdirSync(join(globalSkillsDir, 'crash-applied'), { recursive: true })
    writeFileSync(join(globalSkillsDir, 'crash-applied', 'SKILL.md'), appliedBody, 'utf8')
    const listedApplied = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'global', sessionId }),
    )
    const appliedHash = listedApplied.skills.find((s) => s.name === 'crash-applied')!.contentHash

    const pApplied = db.pactSkillsRepository.createOrGetIdempotent(
      {
        sessionId,
        runId,
        nativeCallId: 'crash-1',
        operation: 'create',
        scope: 'global',
        name: 'crash-applied',
        expectedHash: null,
        proposedHash: appliedHash,
        proposedContent: appliedBody,
        requestHash: createHash('sha256').update('crash-1').digest('hex'),
      },
      now,
    )
    db.pactSkillsRepository.claimApplying(pApplied.id, now)

    const pFailed = db.pactSkillsRepository.createOrGetIdempotent(
      {
        sessionId,
        runId,
        nativeCallId: 'crash-2',
        operation: 'create',
        scope: 'global',
        name: 'crash-never-written',
        expectedHash: null,
        proposedHash: 'b'.repeat(64),
        proposedContent: '---\nname: crash-never-written\ndescription: Missing.\n---\n# Missing\n',
        requestHash: createHash('sha256').update('crash-2').digest('hex'),
      },
      now,
    )
    db.pactSkillsRepository.claimApplying(pFailed.id, now)

    const recoveryDir = join(globalSkillsDir, 'crash-partial')
    mkdirSync(join(recoveryDir, 'scripts'), { recursive: true })
    const unreviewedCreateBody =
      '---\nname: crash-partial\ndescription: Matching SKILL.md but unreviewed script.\n---\n# Body\n'
    writeFileSync(join(recoveryDir, 'SKILL.md'), unreviewedCreateBody, 'utf8')
    // Trigger #3: compute single-file expected package hash, then add unreviewed scripts/extra.sh!
    const singleFileList = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'global', sessionId }),
    )
    const expectedSingleHash = singleFileList.skills.find(
      (s) => s.name === 'crash-partial',
    )!.contentHash
    writeFileSync(join(recoveryDir, 'scripts', 'extra.sh'), '#!/bin/sh\necho bad\n', 'utf8')
    const pRecovery = db.pactSkillsRepository.createOrGetIdempotent(
      {
        sessionId,
        runId,
        nativeCallId: 'crash-3',
        operation: 'create',
        scope: 'global',
        name: 'crash-partial',
        expectedHash: null,
        proposedHash: expectedSingleHash,
        proposedContent: unreviewedCreateBody,
        requestHash: createHash('sha256').update('crash-3').digest('hex'),
      },
      now,
    )
    db.pactSkillsRepository.claimApplying(pRecovery.id, now)

    const secondSessionId = randomUUID()
    db.sessionRepository.create(
      {
        id: secondSessionId,
        projectId: db.sessionRepository.find(sessionId)!.projectId,
        title: 'M4b Second Session',
        createdAt: past.toISOString(),
      },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    const pExpired = db.pactSkillsRepository.createOrGetIdempotent(
      {
        sessionId: secondSessionId,
        runId: randomUUID(),
        nativeCallId: 'stale-1',
        operation: 'create',
        scope: 'global',
        name: 'stale-pending',
        expectedHash: null,
        proposedHash: 'd'.repeat(64),
        proposedContent: '---\nname: stale-pending\ndescription: Stale.\n---\n# Stale\n',
        requestHash: createHash('sha256').update('stale-1').digest('hex'),
      },
      past,
    )

    await conversation.reconcileProposalsOnStartup()

    const rApplied = db.pactSkillsRepository.getById(pApplied.id)!
    const rFailed = db.pactSkillsRepository.getById(pFailed.id)!
    const rRecovery = db.pactSkillsRepository.getById(pRecovery.id)!
    const rExpired = db.pactSkillsRepository.getById(pExpired.id)!

    expect(rApplied.status).toBe('applied')
    expect(rApplied.proposedContent).toBeNull()
    expect(rFailed.status).toBe('failed')
    expect(rFailed.proposedContent).toBeNull()
    expect(rRecovery.status).toBe('recovery_required')
    expect(rRecovery.proposedContent).toBeNull()
    expect(
      db.pactSkillsRepository.get('global', 'crash-partial')?.approvedContentHash ?? null,
    ).toBeNull()
    expect(rExpired.status).toBe('expired')
    expect(rExpired.proposedContent).toBeNull()
  })
})

it.each(['delete', 'delete-drift', 'restore', 'applied', 'backup-drift'] as const)(
  'reconciles deterministic proposal staging: %s',
  async (mode) => {
    const { conversation, globalSkillsDir, db, sessionId } = await createFixture()
    const name = 'recover'
    const skill = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name,
        description: 'original',
        body: 'original',
      }),
    )
    const dir = join(globalSkillsDir, name)
    const file = join(dir, 'SKILL.md')
    const original = readFileSync(file, 'utf8')
    const repo = db.pactSkillsRepository
    repo.upsertEnabled('global', name, false)
    const deleting = mode.startsWith('delete')
    const content = '---\nname: recover\ndescription: changed\n---\nchanged'
    const hash = validateUniversalSkill([{ path: 'SKILL.md', content }], name).contentHash!
    const proposal = repo.createOrGetIdempotent({
      sessionId,
      runId: randomUUID(),
      nativeCallId: 'interrupt',
      operation: deleting ? 'delete' : 'update',
      scope: 'global',
      name,
      expectedHash: skill.contentHash,
      proposedHash: deleting ? null : hash,
      proposedContent: deleting ? null : content,
      requestHash: 'a'.repeat(64),
    })
    repo.claimApplying(proposal.id)
    const stage = join(globalSkillsDir, '.pact-staging-proposal-' + proposal.id)
    if (deleting) {
      renameSync(dir, stage)
      if (mode === 'delete-drift') writeFileSync(join(stage, 'late.txt'), 'keep')
    } else {
      mkdirSync(stage)
      renameSync(file, join(stage, 'backup-SKILL.md'))
      if (mode === 'restore') writeFileSync(join(stage, 'proposed-SKILL.md'), content)
      else writeFileSync(file, content)
      if (mode === 'backup-drift')
        writeFileSync(join(stage, 'backup-SKILL.md'), 'changed outside Pact')
    }
    await conversation.reconcileProposalsOnStartup()
    const result = repo.getById(proposal.id)!
    expect(result.proposedContent).toBeNull()
    const drifted = mode.endsWith('drift')
    expect(result.status).toBe(
      drifted ? 'recovery_required' : mode === 'restore' ? 'failed' : 'applied',
    )
    expect(existsSync(stage)).toBe(drifted)
    expect(existsSync(file) ? readFileSync(file, 'utf8') : null).toBe(
      deleting ? null : mode === 'restore' ? original : content,
    )
    const preference = repo.get('global', name)
    expect(preference?.enabled).toBe(mode === 'delete' ? undefined : false)
    expect(preference?.approvedContentHash).toBe(
      mode === 'delete' ? undefined : mode === 'applied' ? hash : skill.contentHash,
    )
  },
)

it.each(['busy', 'archive', 'missing', 'available'] as const)(
  'protects project delete recovery when the workspace is %s',
  async (mode) => {
    const { conversation, workspaceChanges, db, projectDir, projectId, sessionId } =
      await createFixture()
    const name = 'recover-project'
    const skill = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'project',
        sessionId,
        name,
        description: 'Example',
        body: 'Body',
      }),
    )
    const repo = db.pactSkillsRepository
    const row = repo.createOrGetIdempotent({
      sessionId,
      runId: randomUUID(),
      nativeCallId: 'delete',
      operation: 'delete',
      scope: 'project',
      projectId,
      workspaceIdentity: projectDir,
      name,
      expectedHash: skill.contentHash,
      requestHash: 'b'.repeat(64),
    })
    repo.claimApplying(row.id)
    const root = join(projectDir, '.agents', 'skills')
    const stage = '.pact-staging-proposal-' + row.id
    renameSync(join(root, name), join(root, stage))
    const moved = join(projectDir, 'unavailable')
    if (mode === 'missing') renameSync(root, moved)
    workspaceChanges.setWorkspaceBusyChecker(() => mode === 'busy')
    workspaceChanges.setProjectArchiveBlockChecker(() => mode === 'archive')
    const lock = vi.spyOn(workspaceChanges, 'runProtectedProjectWrite')
    await conversation.reconcileProposalsOnStartup()
    expect(lock).toHaveBeenCalledOnce()
    const applied = mode === 'available'
    expect(repo.getById(row.id)?.status).toBe(applied ? 'applied' : 'recovery_required')
    expect(repo.get('project:' + projectId, name)?.approvedContentHash).toBe(
      applied ? undefined : skill.contentHash,
    )
    expect(existsSync(join(mode === 'missing' ? moved : root, stage, 'SKILL.md'))).toBe(!applied)
  },
)

describe('Pact Skill MCP tool authoring guidance', () => {
  it('advertises open-standard CLI-neutral SKILL.md guidance on check_pact_skill and save_pact_skill', () => {
    const checkTool = pactSkillToolCatalog.find((entry) => entry.name === 'check_pact_skill')
    const saveTool = pactSkillWriteToolCatalog.find((entry) => entry.name === 'save_pact_skill')
    expect(checkTool?.description).toMatch(/open-standard/iu)
    expect(checkTool?.description).toMatch(/CLI-neutral/iu)
    expect(checkTool?.description).toMatch(/all Agent CLIs/iu)
    expect(saveTool?.description).toMatch(/open-standard/iu)
    expect(saveTool?.description).toMatch(/CLI-neutral/iu)
    expect(saveTool?.description).toMatch(/all Agent CLIs/iu)
    expect(saveTool?.description).toMatch(/\$ARGUMENTS/u)
  })
})

describe('Skill proposal detail single-flight and write coordination', () => {
  it('coalesces concurrent identical readSkillChangeProposal calls and drains an active read before resolveSkillChangeProposal', async () => {
    const { db, conversation, globalSkillsDir, sessionId } = await createFixture()
    const body = '---\nname: concurrent-read\ndescription: Single-flight test.\n---\n# Body\n'
    const hash = validateUniversalSkill(
      [{ path: 'SKILL.md', content: body }],
      'concurrent-read',
    ).contentHash!
    const proposal = db.pactSkillsRepository.createOrGetIdempotent({
      sessionId,
      runId: randomUUID(),
      nativeCallId: 'concurrent-read-1',
      operation: 'create',
      scope: 'global',
      name: 'concurrent-read',
      expectedHash: null,
      proposedHash: hash,
      proposedContent: body,
      requestHash: createHash('sha256').update('concurrent-read-1').digest('hex'),
    })

    // Concurrent identical reads (e.g. React <StrictMode> double-mount) MUST coalesce and both succeed
    const [first, second] = await Promise.all([
      conversation.readSkillChangeProposal({ sessionId, proposalId: proposal.id }),
      conversation.readSkillChangeProposal({ sessionId, proposalId: proposal.id }),
    ])
    expect(unwrapOk(first).proposedContent).toBe(body)
    expect(unwrapOk(second).proposedContent).toBe(body)

    // Starting confirm while a detail read is in flight MUST abort/drain the read and still apply cleanly
    const [readDuringConfirm, confirmed] = await Promise.all([
      conversation.readSkillChangeProposal({ sessionId, proposalId: proposal.id }),
      conversation.resolveSkillChangeProposal({
        sessionId,
        proposalId: proposal.id,
        decision: 'confirm',
      }),
    ])
    expect(unwrapOk(confirmed).proposal.status).toBe('applied')
    expect(readFileSync(join(globalSkillsDir, 'concurrent-read', 'SKILL.md'), 'utf8')).toBe(body)
    expect(
      readDuringConfirm.ok || ['TIMEOUT', 'CONFLICT'].includes(readDuringConfirm.error.code),
    ).toBe(true)

    // Starting decline while a detail read is in flight MUST NOT fail decline or leave pending state
    const body2 = '---\nname: concurrent-decline\ndescription: Decline race test.\n---\n# Body\n'
    const hash2 = validateUniversalSkill(
      [{ path: 'SKILL.md', content: body2 }],
      'concurrent-decline',
    ).contentHash!
    const proposal2 = db.pactSkillsRepository.createOrGetIdempotent({
      sessionId,
      runId: randomUUID(),
      nativeCallId: 'concurrent-decline-1',
      operation: 'create',
      scope: 'global',
      name: 'concurrent-decline',
      expectedHash: null,
      proposedHash: hash2,
      proposedContent: body2,
      requestHash: createHash('sha256').update('concurrent-decline-1').digest('hex'),
    })
    const [readDuringDecline, declined] = await Promise.all([
      conversation.readSkillChangeProposal({ sessionId, proposalId: proposal2.id }),
      conversation.resolveSkillChangeProposal({
        sessionId,
        proposalId: proposal2.id,
        decision: 'decline',
      }),
    ])
    expect(unwrapOk(declined).proposal.status).toBe('declined')
    expect(db.pactSkillsRepository.getById(proposal2.id)?.proposedContent).toBeNull()
    expect(
      readDuringDecline.ok || ['TIMEOUT', 'CONFLICT'].includes(readDuringDecline.error.code),
    ).toBe(true)
  })

  it('rejects update/delete proposals for unapproved, disabled, or Project-shadowed skills and conflicts on approval/shadow drift before confirm (Astra R1)', async () => {
    const { conversation, db, sessionId, projectId, projectDir, globalSkillsDir } =
      await createFixture()
    // 1. Seed eligible Global, eligible Project, disabled Global, shadowed Global, and unapproved Project skills
    const eligibleGlobal = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'drift-global',
        description: 'Initially eligible global.',
        body: '# Initial global\n',
      }),
    )
    const midturnGlobal = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'midturn-global',
        description: 'Mid-turn disable check.',
        body: '# Mid-turn\n',
      }),
    )
    const strayFileGlobal = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'stray-file-global',
        description: 'Same-name stray file in project skills dir.',
        body: '# Stray file\n',
      }),
    )
    const strayDirGlobal = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'stray-dir-global',
        description: 'Same-name helper dir without SKILL.md.',
        body: '# Stray dir\n',
      }),
    )
    mkdirSync(join(projectDir, '.agents', 'skills'), { recursive: true })
    writeFileSync(
      join(projectDir, '.agents', 'skills', 'stray-file-global'),
      'not a skill\n',
      'utf8',
    )
    mkdirSync(join(projectDir, '.agents', 'skills', 'stray-dir-global'), { recursive: true })
    writeFileSync(
      join(projectDir, '.agents', 'skills', 'stray-dir-global', 'README.md'),
      '# Helper only\n',
      'utf8',
    )
    const eligibleProj = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'project',
        projectId,
        name: 'drift-proj',
        description: 'Initially approved project.',
        body: '# Initial project\n',
      }),
    )
    const disabledGlobal = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'disabled-global',
        description: 'Disabled global.',
        body: '# Disabled\n',
      }),
    )
    unwrapOk(
      await conversation.setUniversalSkillEnabled({
        scope: 'global',
        name: 'disabled-global',
        enabled: false,
      }),
    )
    const shadowedGlobal = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'shadowed-skill',
        description: 'Shadowed global.',
        body: '# Global shadow\n',
      }),
    )
    const shadowProjDir = join(projectDir, '.agents', 'skills', 'shadowed-skill')
    mkdirSync(shadowProjDir, { recursive: true })
    writeFileSync(
      join(shadowProjDir, 'SKILL.md'),
      '---\nname: shadowed-skill\ndescription: Shadow project.\n---\n# Project shadow\n',
      'utf8',
    )
    const unapprovedProjDir = join(projectDir, '.agents', 'skills', 'unapproved-proj')
    mkdirSync(unapprovedProjDir, { recursive: true })
    const unapprovedProjBody =
      '---\nname: unapproved-proj\ndescription: Unapproved project.\n---\n# Unapproved\n'
    writeFileSync(join(unapprovedProjDir, 'SKILL.md'), unapprovedProjBody, 'utf8')
    const unapprovedProjHash = validateUniversalSkill(
      [{ path: 'SKILL.md', content: unapprovedProjBody }],
      'unapproved-proj',
    ).contentHash!

    const results: Record<string, unknown> = {}
    runtime.onRun = async (input) => {
      const sc = input.host?.sessionControl
      if (!sc?.savePactSkill || !sc?.deletePactSkill) return
      if (input.promptEnvelope.message.content === 'turn-1') {
        // Existing ineligible targets MUST fail even with exact live expectedHash
        results.inelig1 = await sc.savePactSkill(
          {
            scope: 'project',
            name: 'unapproved-proj',
            content: '---\nname: unapproved-proj\ndescription: Mutated.\n---\n# Mutated\n',
            expectedHash: unapprovedProjHash,
          },
          { nativeCallId: 'inelig-1' },
        )
        results.inelig2 = await sc.deletePactSkill(
          { scope: 'global', name: 'disabled-global', expectedHash: disabledGlobal.contentHash },
          { nativeCallId: 'inelig-2' },
        )
        results.inelig3 = await sc.savePactSkill(
          {
            scope: 'global',
            name: 'shadowed-skill',
            content: '---\nname: shadowed-skill\ndescription: Mutated.\n---\n# Mutated\n',
            expectedHash: shadowedGlobal.contentHash,
          },
          { nativeCallId: 'inelig-3' },
        )

        // Valid proposals staged while eligible (for drift-before-confirm checks)
        results.driftProj = await sc.savePactSkill(
          {
            scope: 'project',
            name: 'drift-proj',
            content: '---\nname: drift-proj\ndescription: Updated proj.\n---\n# Updated proj\n',
            expectedHash: eligibleProj.contentHash,
          },
          { nativeCallId: 'drift-proj-1' },
        )
        results.driftGlobal = await sc.deletePactSkill(
          { scope: 'global', name: 'drift-global', expectedHash: eligibleGlobal.contentHash },
          { nativeCallId: 'drift-delete-1' },
        )

        // Disabling a clean initially-authorized skill (no existing pending proposal) mid-turn MUST reject staging!
        unwrapOk(
          await conversation.setUniversalSkillEnabled({
            scope: 'global',
            name: 'midturn-global',
            enabled: false,
          }),
        )
        results.midturnDisabled = await sc.savePactSkill(
          {
            scope: 'global',
            name: 'midturn-global',
            content: '---\nname: midturn-global\ndescription: Mid-turn disabled.\n---\n# Nope\n',
            expectedHash: midturnGlobal.contentHash,
          },
          { nativeCallId: 'midturn-disabled-1' },
        )
      } else {
        // Stray regular file / directory without SKILL.md MUST NOT falsely shadow valid Global skills
        results.strayFile = await sc.savePactSkill(
          {
            scope: 'global',
            name: 'stray-file-global',
            content: '---\nname: stray-file-global\ndescription: Updated stray.\n---\n# Updated\n',
            expectedHash: strayFileGlobal.contentHash,
          },
          { nativeCallId: 'stray-file-1' },
        )
        results.strayDir = await sc.savePactSkill(
          {
            scope: 'global',
            name: 'stray-dir-global',
            content: '---\nname: stray-dir-global\ndescription: Updated dir.\n---\n# Updated\n',
            expectedHash: strayDirGlobal.contentHash,
          },
          { nativeCallId: 'stray-dir-1' },
        )
      }
    }

    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'turn-1',
        expectedCommentsRevision: 0,
        commentIds: [],
      }),
    )
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return (
        runs.length === 1 &&
        runs[0]?.status === 'completed' &&
        conversation.diagnostics().activeExecutions === 0
      )
    })

    expect(results.inelig1).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
    expect(results.inelig2).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
    expect(results.inelig3).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
    expect(results.driftProj).toMatchObject({ ok: true, status: 'pending_user_confirmation' })
    expect(results.driftGlobal).toMatchObject({ ok: true, status: 'pending_user_confirmation' })
    expect(results.midturnDisabled).toMatchObject({ ok: false, code: 'conflict' })

    const proposals = db.pactSkillsRepository.listBySession(sessionId)
    expect(proposals.map((p) => p.name).toSorted()).toEqual(['drift-global', 'drift-proj'])
    const projUpdateProp = proposals.find((p) => p.name === 'drift-proj')!
    const globalDeleteProp = proposals.find((p) => p.name === 'drift-global')!
    const originalProjBody = readFileSync(
      join(projectDir, '.agents', 'skills', 'drift-proj', 'SKILL.md'),
      'utf8',
    )
    const originalGlobalBody = readFileSync(
      join(globalSkillsDir, 'drift-global', 'SKILL.md'),
      'utf8',
    )

    // Revoke approval on drift-proj BEFORE confirm -> MUST conflict, clear proposedContent, keep disk unchanged
    db.pactSkillsRepository.deletePreference(`project:${projectId}`, 'drift-proj')
    expect(
      unwrapErr(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: projUpdateProp.id,
          decision: 'confirm',
        }),
      ).code,
    ).toBe('CONFLICT')
    expect(db.pactSkillsRepository.getById(projUpdateProp.id)).toMatchObject({
      status: 'conflict',
      proposedContent: null,
    })
    expect(
      readFileSync(join(projectDir, '.agents', 'skills', 'drift-proj', 'SKILL.md'), 'utf8'),
    ).toBe(originalProjBody)

    // Shadow drift-global with a Project skill BEFORE confirming delete -> MUST conflict, clear proposedContent, keep disk unchanged
    const driftShadowDir = join(projectDir, '.agents', 'skills', 'drift-global')
    mkdirSync(driftShadowDir, { recursive: true })
    writeFileSync(
      join(driftShadowDir, 'SKILL.md'),
      '---\nname: drift-global\ndescription: Shadow.\n---\n# Shadow\n',
      'utf8',
    )
    expect(
      unwrapErr(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: globalDeleteProp.id,
          decision: 'confirm',
        }),
      ).code,
    ).toBe('CONFLICT')
    expect(db.pactSkillsRepository.getById(globalDeleteProp.id)).toMatchObject({
      status: 'conflict',
      proposedContent: null,
    })
    expect(readFileSync(join(globalSkillsDir, 'drift-global', 'SKILL.md'), 'utf8')).toBe(
      originalGlobalBody,
    )

    // Turn 2 (now 0 pending proposals): stray file & helper dir without SKILL.md MUST NOT block Global update/confirm
    const draftsPage = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    const expectedCommentsRevision = draftsPage.scope === 'drafts' ? draftsPage.commentsRevision : 0
    unwrapOk(
      await conversation.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'turn-2',
        expectedCommentsRevision,
        commentIds: [],
      }),
    )
    await waitFor(() => {
      const runs = db.conversationRepository.read(sessionId).runs
      return (
        runs.length === 2 &&
        runs[1]?.status === 'completed' &&
        conversation.diagnostics().activeExecutions === 0
      )
    })
    expect(results.strayFile).toMatchObject({ ok: true, status: 'pending_user_confirmation' })
    expect(results.strayDir).toMatchObject({ ok: true, status: 'pending_user_confirmation' })
    const allProposals = db.pactSkillsRepository.listBySession(sessionId)
    const strayFileProp = allProposals.find((p) => p.name === 'stray-file-global')!
    const strayDirProp = allProposals.find((p) => p.name === 'stray-dir-global')!
    expect(
      unwrapOk(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: strayFileProp.id,
          decision: 'confirm',
        }),
      ).proposal.status,
    ).toBe('applied')
    expect(
      unwrapOk(
        await conversation.resolveSkillChangeProposal({
          sessionId,
          proposalId: strayDirProp.id,
          decision: 'confirm',
        }),
      ).proposal.status,
    ).toBe('applied')
  })
})
