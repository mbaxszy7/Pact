import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentAdapter, AgentPromptEnvelope, AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  PACT_MCP_SERVER_NAMES,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support'
import { AgentExecutionError } from './agent-execution-error'
import {
  buildCompactArgsFingerprint,
  estimateStagedOutcomePayloadBytes,
} from './agy/frame-validator'
import { McpCallCorrelator } from './agy/mcp-correlator'
import { resolveClaudeTurnPolicy } from './claude/permissions-and-settings'
import { ClaudePlanCaptureCoordinator } from './claude/plan-capture-coordinator'
import { buildCodexStartupRequest } from './codex/types'
import { Conversation } from './conversation'
import { ConversationRuntimeCore } from './conversation-runtime-core'
import {
  enqueueDelegationAndSettle,
  hasPendingIsolatedAdapterForNativeSession,
  runAdapterKey,
  runAdapterSlotSuffix,
} from './conversation-types'
import { buildSpecialistTaskPrompt } from './coordinators/role-delegation-prompt'
import { RunExecutor } from './coordinators/run-executor'
import { NativePermissionWait } from './native-permission-wait'
import { NativeWorkingMemory } from './native-working-memory'
import { PactPeerToolServer } from './pact-peer-tool-server'

const openDbs: PactDatabase[] = []
const openFlows: Conversation[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(openFlows.splice(0).map((flow) => flow.dispose().catch(() => undefined)))
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

async function createFixture() {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  openDbs.push(db)
  const dir = mkdtempSync(join(tmpdir(), 'pact-delegation-resume-'))
  tempDirs.push(dir)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Delegation Resume Fixture',
    directoryPath: dir,
    kind: 'directory',
    createdAt,
  })
  const created = db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Delegation Resume Session', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        defaultBuiltInAdvisorRole('codex'),
        {
          id: randomUUID(),
          slug: 'coder',
          isBuiltin: false,
          displayName: 'Code Implementer',
          specialty: 'TypeScript implementation',
          capability: 'write',
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: 'Implement fixes cleanly.',
          position: 1,
        },
      ],
    },
  )
  return {
    db,
    dir,
    projectId,
    sessionId: created.session.id,
    settingsRevision: created.session.settingsRevision,
    roles: created.session.settings.roles,
    createdAt,
  }
}

function beginLeadTurn(
  db: PactDatabase,
  sessionId: string,
  settingsRevision: number,
  content: string,
) {
  const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
  const expectedCommentsRevision = drafts.scope === 'drafts' ? drafts.commentsRevision : 0
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    expectedCommentsRevision,
    commentIds: [],
    agentId: 'claude',
    roleId: LEAD_ROLE_ID,
    roleSlug: LEAD_ROLE_ID,
    roleCapability: 'write',
    rolePersistence: 'persistent',
    turnWriteAccess: 'write',
    settingsRevision,
    model: null,
    effort: null,
    route: { type: 'primary', agentId: 'claude' },
  })
  const nativeSessionId = `lead-sess-${sessionId.slice(0, 8)}`
  const nativeTurnId = `lead-turn-${started.run.id.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'session.started',
    agentId: 'claude',
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.started',
    agentId: 'claude',
    turnId: nativeTurnId,
  })
  return { run: started.run, nativeTurnId }
}

function completeLeadTurn(
  db: PactDatabase,
  sessionId: string,
  runId: string,
  nativeTurnId: string,
) {
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'text.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outputId: `${runId}:lead-out`,
    text: 'Delegated.',
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'turn.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outcome: 'completed',
  })
}

function completeSpecialistDelegationRun(
  db: PactDatabase,
  sessionId: string,
  delegationId: string,
  nativeSessionId: string,
  summaryText: string,
) {
  const started = db.conversationRepository.beginDelegatedSpecialistRun({
    delegationId,
    authorization: { mode: 'auto', isGitRepo: true },
  })
  expect(started).toMatchObject({ ok: true })
  if (!started.ok) throw new Error('expected delegation start')
  const turnId = `spec-turn-${started.run.id.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'session.started',
    agentId: 'codex',
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.started',
    agentId: 'codex',
    turnId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'text.completed',
    agentId: 'codex',
    turnId,
    outputId: `${started.run.id}:out`,
    text: summaryText,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId,
    outcome: 'completed',
  })
  db.conversationRepository.settleDelegatedSpecialistRun({
    delegationId,
    status: 'completed',
    outcomeKind: 'done',
    expectedSpecialistRunId: started.run.id,
    resultSummary: summaryText,
  })
  return started
}

function readPlanDetails(rows: readonly unknown[]): string[] {
  return rows.map((row) =>
    typeof row === 'object' && row !== null && typeof Reflect.get(row, 'detail') === 'string'
      ? String(Reflect.get(row, 'detail'))
      : '',
  )
}

describe('Read-only delegation resume via resumeDelegationId', () => {
  it('chains Round 1 -> Round 2 -> Round 3 natively without touching native_agent_contexts and allows parallel fresh reviews', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Round 1: Cold start @advisor
    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Review this PR')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'call-r1',
      roleSlug: 'advisor',
      goal: 'Round 1 review',
      doneCriteria: 'List findings',
    })
    expect(d1.ok).toBe(true)
    if (!d1.ok) throw new Error('expected d1')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)

    const started1 = completeSpecialistDelegationRun(
      db,
      sessionId,
      d1.delegationId,
      'codex-review-thread-1',
      'Found 2 issues.',
    )
    expect(started1.resumeNativeSessionId).toBeUndefined()
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()

    // Round 2: Resume D1 + launch a separate fresh @advisor in parallel in the same Lead turn
    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Re-review after fixes')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-resume',
      roleSlug: 'advisor',
      goal: 'Round 2 re-review',
      doneCriteria: 'Verify findings fixed',
      resumeDelegationId: d1.delegationId,
    })
    expect(d2.ok).toBe(true)
    if (!d2.ok) throw new Error('expected d2')

    // Idempotent replay with identical resumeDelegationId succeeds; changed resumeDelegationId rejects.
    const d2Replay = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-resume',
      roleSlug: 'advisor',
      goal: 'Round 2 re-review',
      doneCriteria: 'Verify findings fixed',
      resumeDelegationId: d1.delegationId,
    })
    expect(d2Replay).toMatchObject({
      ok: true,
      delegationId: d2.delegationId,
      idempotentReplay: true,
    })

    const d2Mismatch = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-resume',
      roleSlug: 'advisor',
      goal: 'Round 2 re-review',
      doneCriteria: 'Verify findings fixed',
    })
    expect(d2Mismatch).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    // Duplicate resume targeting the same review thread in the same turn is rejected with delegation_resume_busy.
    const d2Collision = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-dup',
      roleSlug: 'advisor',
      goal: 'Another question on same thread',
      doneCriteria: 'Answer',
      resumeDelegationId: d1.delegationId,
    })
    expect(d2Collision).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // A separate fresh @advisor (no resumeDelegationId) in the same turn is allowed in parallel!
    const d2ParallelFresh = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-fresh',
      roleSlug: 'advisor',
      goal: 'Separate security audit',
      doneCriteria: 'Audit security',
    })
    expect(d2ParallelFresh.ok).toBe(true)

    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    expect(repo.getRoleDelegation(d2.delegationId)?.resumeFromDelegationId).toBe(d1.delegationId)

    const started2 = completeSpecialistDelegationRun(
      db,
      sessionId,
      d2.delegationId,
      'codex-review-thread-1',
      '1 minor issue left.',
    )
    expect(repo.resolveDelegationResumeForRun(started2.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-review-thread-1',
    })
    expect(started2.resumeNativeSessionId).toBe('codex-review-thread-1')
    expect(started2.run.rolePersistence).toBe('ephemeral_cold')
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()

    // Round 3: Chain from D2 -> resolves the exact same nativeSessionId and detects collision if D1 is also targeted
    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Final verification')
    const d3 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      nativeCallId: 'call-r3-chain',
      roleSlug: 'advisor',
      goal: 'Round 3 final check',
      doneCriteria: 'Accept or report remaining bug',
      resumeDelegationId: d2.delegationId,
    })
    expect(d3.ok).toBe(true)
    expect(d3).toMatchObject({ ok: true })
    if (!d3.ok) throw new Error(`expected d3: ${JSON.stringify(d3)}`)

    // Trying to also resume D1 while D3 (resuming D2 on the SAME nativeSessionId chain) is queued rejects!
    const d3ChainCollision = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      nativeCallId: 'call-r3-d1-collision',
      roleSlug: 'advisor',
      goal: 'Also resume D1',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    expect(d3ChainCollision).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    completeLeadTurn(db, sessionId, lead3.run.id, lead3.nativeTurnId)
    const started3 = repo.beginDelegatedSpecialistRun({
      delegationId: d3.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(started3.ok).toBe(true)
    if (!started3.ok) throw new Error('expected started3')
    expect(repo.resolveDelegationResumeForRun(started3.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-review-thread-1',
    })
  })

  it('rejects invalid resumeDelegationId targets (write role, unknown ID, incomplete, CLI changed)', async () => {
    const { db, sessionId, settingsRevision, roles } = await createFixture()
    const repo = db.conversationRepository

    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Initial review')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'call-1',
      roleSlug: 'advisor',
      goal: 'Review',
      doneCriteria: 'Done',
    })
    expect(d1.ok).toBe(true)
    if (!d1.ok) throw new Error('expected d1')

    const resumeIncomplete = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      roleSlug: 'advisor',
      goal: 'Re-review',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    expect(resumeIncomplete).toMatchObject({ ok: false, code: 'invalid_arguments' })

    const resumeUnknown = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      roleSlug: 'advisor',
      goal: 'Re-review',
      doneCriteria: 'Done',
      resumeDelegationId: randomUUID(),
    })
    expect(resumeUnknown).toMatchObject({ ok: false, code: 'invalid_arguments' })

    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, d1.delegationId, 'codex-rev-1', 'Done')

    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Next turn')
    const writeResume = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      roleSlug: 'coder',
      goal: 'Fix',
      doneCriteria: 'Fixed',
      resumeDelegationId: d1.delegationId,
    })
    expect(writeResume).toMatchObject({ ok: false, code: 'invalid_arguments' })
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    const switchedRoles = roles.map((r) =>
      r.id === BUILTIN_ADVISOR_ROLE_ID ? Object.assign({}, r, { agentId: 'claude' as const }) : r,
    )
    const updated = db.sessionRepository.saveSettings(
      sessionId,
      {
        lead: { agentId: 'claude', model: null, effort: null, permissionMode: 'auto' },
        roles: switchedRoles,
      },
      settingsRevision,
    )
    const lead3 = beginLeadTurn(db, sessionId, updated.session.settingsRevision, 'After CLI switch')
    const cliChanged = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      roleSlug: 'advisor',
      goal: 'Re-review',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    expect(cliChanged).toMatchObject({ ok: false, code: 'invalid_arguments' })
  })

  it('passes resolved nativeSessionId through RunExecutor and handles context_resume_failed cleanly without polluting native_agent_contexts', async () => {
    const { db, dir, sessionId, settingsRevision, createdAt } = await createFixture()
    const repo = db.conversationRepository

    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 1')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'c1',
      roleSlug: 'advisor',
      goal: 'Audit module',
      doneCriteria: 'Report bugs',
    })
    if (!d1.ok) throw new Error('expected d1')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, d1.delegationId, 'codex-rev-42', 'Found bug #1')

    const observedPreflightSessionIds: Array<string | undefined> = []
    const observedSendSessionIds: Array<string | undefined> = []
    let failNextWithResumeError = false

    const fakeCodexAdapter: AgentAdapter = {
      id: 'codex',
      async probe() {
        return { id: 'codex', available: true }
      },
      preflightPrompt(input) {
        observedPreflightSessionIds.push(input.nativeSessionId)
      },
      async *run(input: AgentRunInput): AsyncIterable<NormalizedAgentEvent> {
        observedSendSessionIds.push(input.nativeSessionId)
        if (failNextWithResumeError) {
          throw new AgentExecutionError(
            'context_resume_failed',
            'Previous native thread was not found on disk.',
            false,
          )
        }
        const sid = input.nativeSessionId ?? 'fresh-thread'
        const tid = `turn-${input.runId.slice(0, 8)}`
        input.host?.lifecycle?.recordDispatch?.('accepted', sid)
        yield { type: 'session.started', agentId: 'codex', nativeSessionId: sid }
        yield { type: 'turn.started', agentId: 'codex', turnId: tid }
        yield {
          type: 'text.completed',
          agentId: 'codex',
          turnId: tid,
          outputId: `${input.runId}:text`,
          text: 'Verified bug #1 is fixed.',
        }
        yield { type: 'turn.completed', agentId: 'codex', turnId: tid, outcome: 'completed' }
        input.host?.effects?.reportNativeEffects?.({
          runId: input.runId,
          generation: input.nativeGeneration ?? '',
          state: 'settled',
          reason: 'native_work_drained',
        })
      },
      async dispose() {},
    }

    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/bin/claude',
            checkedAt: createdAt,
          },
        ],
      },
    })
    let executed: RunExecutor | undefined
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)

    vi.spyOn(ConversationRuntimeCore.prototype, 'adapterFor').mockResolvedValue(fakeCodexAdapter)
    const executeSpy = vi.spyOn(RunExecutor.prototype, 'execute')
    const capturedCore = Reflect.get(flow, 'core')
    const capturedExecutor = Reflect.get(flow, 'executor')
    if (
      capturedExecutor instanceof RunExecutor &&
      capturedCore instanceof ConversationRuntimeCore
    ) {
      executed = capturedExecutor
    }
    expect(executed).toBeDefined()
    expect(executeSpy).toBeDefined()

    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 2')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'c2',
      roleSlug: 'advisor',
      goal: 'Re-verify fix',
      doneCriteria: 'Confirm bug #1 fixed',
      resumeDelegationId: d1.delegationId,
    })
    if (!d2.ok) throw new Error('expected d2')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    const started2 = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(started2.ok).toBe(true)
    if (!started2.ok) throw new Error('expected started2')

    const settings = db.sessionRepository.findSettingsRevision(sessionId, settingsRevision)!
    const prompt = buildSpecialistTaskPrompt({
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Chief Advisor',
      goal: 'Re-verify fix',
      doneCriteria: 'Confirm bug #1 fixed',
      contextRefs: [],
      suggestedPaths: [],
      turnWriteAccess: 'read_only',
      resumedFromDelegation: true,
    })
    expect(prompt).toContain('Resuming your previous delegated review thread')

    const makeEnvelope = (messageId: string): AgentPromptEnvelope => ({
      version: 'pact-agent-prompt-v1',
      sessionId,
      targetAgentId: 'codex',
      message: { id: messageId, content: prompt },
      comments: [],
      handoffContext: [],
      contextMode: 'clean_brief',
    })

    await executed!.execute(
      started2.run,
      makeEnvelope(started2.run.userMessageId),
      dir,
      { ...settings, roles: [started2.executionRole] },
      { claude: '/bin/claude', codex: '/bin/codex', agy: '/bin/agy' },
    )

    await vi.waitFor(() => {
      const finished2 = repo.findRun(started2.run.id)
      expect(finished2?.status).toBe('completed')
      expect(finished2?.nativeEffectsState).toBe('settled')
    })
    expect(observedPreflightSessionIds).toEqual(['codex-rev-42'])
    expect(observedSendSessionIds).toEqual(['codex-rev-42'])
    expect(repo.findRun(started2.run.id)?.nativeSessionId).toBe('codex-rev-42')
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()

    // Round 3: Simulate context_resume_failed when native thread disappeared from disk
    repo.settleDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      expectedSpecialistRunId: started2.run.id,
      resultSummary: 'Verified.',
    })
    failNextWithResumeError = true
    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 3')
    const d3 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      nativeCallId: 'c3',
      roleSlug: 'advisor',
      goal: 'Round 3 check',
      doneCriteria: 'Confirm',
      resumeDelegationId: d2.delegationId,
    })
    expect(d3).toMatchObject({ ok: true })
    if (!d3.ok) throw new Error(`expected d3: ${JSON.stringify(d3)}`)
    completeLeadTurn(db, sessionId, lead3.run.id, lead3.nativeTurnId)

    const started3 = repo.beginDelegatedSpecialistRun({
      delegationId: d3.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!started3.ok) throw new Error('expected started3')

    await executed!.execute(
      started3.run,
      makeEnvelope(started3.run.userMessageId),
      dir,
      { ...settings, roles: [started3.executionRole] },
      { claude: '/bin/claude', codex: '/bin/codex', agy: '/bin/agy' },
    )
    await vi.waitFor(() => {
      expect(repo.findRun(started3.run.id)?.status).toBe('failed')
    })
    const failedRun = repo.findRun(started3.run.id)!
    expect(failedRun.failureKind).toBe('context_resume_failed')
    expect(failedRun.failureMessage).toBe('Previous native thread was not found on disk.')
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()
  })

  it('persists only Codex delegated read-only specialist runs while keeping clarification Lead and clean_brief write runs ephemeral', () => {
    const toolConfig = { config: {}, nativePolicy: {} }
    const sessionId = randomUUID()
    const baseInput: AgentRunInput = {
      runId: randomUUID(),
      sessionId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      rolePersistence: 'ephemeral_cold',
      permissionMode: 'auto',
      peerAssistanceAllowed: false,
      model: null,
      effort: null,
      cwd: '/tmp/repo',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId,
        targetAgentId: 'codex',
        message: { id: randomUUID(), content: 'Review' },
        comments: [],
        handoffContext: [],
      },
    }

    // Delegated read-only specialist -> persisted so future rounds can thread/resume.
    const delegatedReadOnly = buildCodexStartupRequest(
      { ...baseInput, delegationId: randomUUID() },
      toolConfig,
      true,
    )
    expect(delegatedReadOnly.method).toBe('thread/start')
    expect(delegatedReadOnly.params.ephemeral).toBe(false)

    // Silent Lead clarification micro-turn shares delegationId + ephemeral_cold -> MUST stay ephemeral.
    const silentLeadClarification = buildCodexStartupRequest(
      {
        ...baseInput,
        delegationId: randomUUID(),
        roleId: LEAD_ROLE_ID,
      },
      toolConfig,
      true,
    )
    expect(silentLeadClarification.method).toBe('thread/start')
    expect(silentLeadClarification.params.ephemeral).toBe(true)

    // Writable write-access delegation ALWAYS stays persistent (ephemeral: false), even with legacy ephemeral_cold flag.
    const writeDelegation = buildCodexStartupRequest(
      {
        ...baseInput,
        delegationId: randomUUID(),
        roleId: randomUUID(),
        roleCapability: 'write',
        turnWriteAccess: 'write',
      },
      toolConfig,
      false,
    )
    expect(writeDelegation.method).toBe('thread/start')
    expect(writeDelegation.params.ephemeral).toBe(false)

    // Standalone read-only /review on a writable role -> MUST stay ephemeral.
    const standaloneReviewOnWriteRole = buildCodexStartupRequest(
      {
        ...baseInput,
        roleId: randomUUID(),
        roleCapability: 'write',
        turnWriteAccess: 'read_only',
      },
      toolConfig,
      true,
    )
    expect(standaloneReviewOnWriteRole.method).toBe('thread/start')
    expect(standaloneReviewOnWriteRole.params.ephemeral).toBe(true)

    // Non-delegated direct @advisor -> MUST stay ephemeral.
    const nonDelegatedCold = buildCodexStartupRequest(baseInput, toolConfig, true)
    expect(nonDelegatedCold.method).toBe('thread/start')
    expect(nonDelegatedCold.params.ephemeral).toBe(true)

    // Resumed specialist -> thread/resume.
    const delegatedResumed = buildCodexStartupRequest(
      { ...baseInput, delegationId: randomUUID(), nativeSessionId: 'codex-rev-99' },
      toolConfig,
      true,
    )
    expect(delegatedResumed.method).toBe('thread/resume')
    expect(delegatedResumed.params.threadId).toBe('codex-rev-99')
  })

  it('never passes specialist nativeSessionId to a silent Lead clarification run (same CLI or cross-CLI) while resuming specialist after answer', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 1')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'clarify-c1',
      roleSlug: 'advisor',
      goal: 'Audit auth',
      doneCriteria: 'List findings',
    })
    if (!d1.ok) throw new Error('expected d1')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, d1.delegationId, 'codex-thread-clarify', 'Done')

    // Round 2 resumed delegation + parallel sibling so fanoutBatchId is set (enabling silent Lead clarification).
    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 2')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'clarify-c2',
      roleSlug: 'advisor',
      goal: 'Re-review auth',
      doneCriteria: 'Verify fixed',
      resumeDelegationId: d1.delegationId,
    })
    const d2Sibling = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'clarify-c2-sib',
      roleSlug: 'advisor',
      goal: 'Separate check',
      doneCriteria: 'Done',
    })
    if (!d2.ok || !d2Sibling.ok) throw new Error('expected d2 and sibling')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    const started2 = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!started2.ok) throw new Error('expected started2')
    expect(repo.resolveDelegationResumeForRun(started2.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-thread-clarify',
    })

    // Specialist finishes and asks Lead a question -> silent Lead clarification run is created.
    const specTurnId = `spec-turn-${started2.run.id.slice(0, 8)}`
    repo.applyEvent(sessionId, started2.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-thread-clarify',
    })
    repo.applyEvent(sessionId, started2.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: specTurnId,
    })
    repo.applyEvent(sessionId, started2.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: specTurnId,
      outcome: 'completed',
    })
    repo.recordDelegationClarification({
      delegationId: d2.delegationId,
      expectedSpecialistRunId: started2.run.id,
      status: 'pending_lead',
      question: 'Should we keep backwards compatibility?',
    })
    const clarification = repo.beginFanoutClarificationLeadRun({
      delegationId: d2.delegationId,
      expectedLeadAgentId: 'claude',
      expectedSettingsRevision: settingsRevision,
    })
    expect(clarification).toBeDefined()
    expect(clarification!.run.roleId).toBe(LEAD_ROLE_ID)
    expect(clarification!.run.delegationId).toBe(d2.delegationId)
    expect(clarification!.run.rolePersistence).toBe('ephemeral_cold')
    // Cross-CLI silent Lead clarification MUST NOT resolve the specialist's Codex nativeSessionId.
    expect(repo.resolveDelegationResumeForRun(clarification!.run)).toEqual({ kind: 'fresh' })
    // Even if Lead uses the SAME CLI (codex), a Lead clarification run MUST NOT resolve it.
    expect(
      repo.resolveDelegationResumeForRun({
        ...clarification!.run,
        agentId: 'codex',
      }),
    ).toEqual({ kind: 'fresh' })
  })

  it('isolates and evicts per-run Codex adapters for single and parallel delegated read-only runs', () => {
    const sessionId = randomUUID()
    const runId = randomUUID()
    const delegationId = randomUUID()

    const singleCodexSpecialist = {
      id: runId,
      sessionId,
      agentId: 'codex' as const,
      fanoutBatchId: undefined,
      delegationId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      rolePersistence: 'ephemeral_cold' as const,
    }
    expect(runAdapterSlotSuffix(singleCodexSpecialist)).toBe(`delegation:${runId}`)
    expect(
      runAdapterKey(sessionId, 'codex', null, runId, {
        delegationId,
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleCapability: 'read_only',
        turnWriteAccess: 'read_only',
        rolePersistence: 'ephemeral_cold',
      }),
    ).toBe(`${sessionId}:codex:delegation:${runId}`)

    // Parallel fanout Codex specialist continues using fanout:<runId>.
    expect(runAdapterSlotSuffix({ ...singleCodexSpecialist, fanoutBatchId: 'batch-1' })).toBe(
      `fanout:${runId}`,
    )

    // Silent Lead clarification (non-fanout) stays on the session adapter (and runs ephemeral).
    expect(runAdapterSlotSuffix({ ...singleCodexSpecialist, roleId: LEAD_ROLE_ID })).toBeUndefined()

    // Non-Codex single delegation keeps session adapter.
    expect(runAdapterSlotSuffix({ ...singleCodexSpecialist, agentId: 'claude' })).toBeUndefined()
  })

  it('blocks resuming unconfirmed/interrupted/abandoned prior attempts on the same thread while allowing settled/unsent and independent threads', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Create two independent completed reviews: A (thread-A) and C (thread-C).
    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Initial reviews')
    const dA = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'unconf-a',
      roleSlug: 'advisor',
      goal: 'Audit A',
      doneCriteria: 'Done',
    })
    const dC = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'unconf-c',
      roleSlug: 'advisor',
      goal: 'Audit C',
      doneCriteria: 'Done',
    })
    if (!dA.ok || !dC.ok) throw new Error('expected dA and dC')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    const startedA = completeSpecialistDelegationRun(
      db,
      sessionId,
      dA.delegationId,
      'thread-A',
      'Done A',
    )
    completeSpecialistDelegationRun(db, sessionId, dC.delegationId, 'thread-C', 'Done C')

    // Case 1: Confirmed unsent failure on B (not_sent / not_dispatched) MUST allow resuming A again.
    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Attempt B unsent')
    const dB = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'unconf-b',
      roleSlug: 'advisor',
      goal: 'Re-review A',
      doneCriteria: 'Done',
      resumeDelegationId: dA.delegationId,
    })
    if (!dB.ok) throw new Error('expected dB')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)
    const startedB = repo.beginDelegatedSpecialistRun({
      delegationId: dB.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!startedB.ok) throw new Error('expected startedB')
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'failed', native_session_id = 'thread-A', dispatch_phase = 'not_sent',
              native_effects_state = 'not_dispatched', native_outcome = NULL
          WHERE id = ${startedB.run.id}`,
    )
    repo.settleDelegatedSpecialistRun({
      delegationId: dB.delegationId,
      status: 'failed',
      expectedSpecialistRunId: startedB.run.id,
      resultSummary: 'Pre-dispatch failure',
    })

    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Check after unsent failure')
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after unsent failure',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-A' })

    // Case 2: B reached accepted + interrupted with native_effects_state='unknown' -> MUST block A!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'interrupted', dispatch_phase = 'accepted',
              native_effects_state = 'unknown', native_outcome = NULL
          WHERE id = ${startedB.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after crash unknown',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Independent thread C and fresh cold review MUST remain unblocked!
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Resume independent C',
        doneCriteria: 'Done',
        resumeDelegationId: dC.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-C' })
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Fresh cold review',
        doneCriteria: 'Done',
      }),
    ).toMatchObject({ ok: true })

    // Case 3: Explicitly abandoned run with accepted + native_outcome=NULL (even if settled text) MUST still block A!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'interrupted', control_disposition = 'abandoned', dispatch_phase = 'accepted',
              native_effects_state = 'settled', native_outcome = NULL
          WHERE id = ${startedB.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after abandoned',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Case 4: Source A itself completed with unknown background effects -> MUST block A!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'failed', control_disposition = 'retained', dispatch_phase = 'ended',
              native_effects_state = 'settled', native_outcome = 'failed'
          WHERE id = ${startedB.run.id}`,
    )
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_effects_state = 'unknown' WHERE id = ${startedA.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A while source unknown',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Case 5: Crash AFTER thread/resume or session/load (native_effects_state='pending' -> 'unknown')
    // BEFORE session.started persisted (native_session_id IS NULL) MUST STILL block resuming A!
    completeLeadTurn(db, sessionId, lead3.run.id, lead3.nativeTurnId)
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_effects_state = 'settled' WHERE id = ${startedA.run.id}`,
    )
    const leadCrash = beginLeadTurn(db, sessionId, settingsRevision, 'Crash before session.started')
    const dCrash = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadCrash.run.id,
      rootUserMessageId: leadCrash.run.userMessageId,
      nativeCallId: 'crash-pre-session-started',
      roleSlug: 'advisor',
      goal: 'Re-review A before crash',
      doneCriteria: 'Done',
      resumeDelegationId: dA.delegationId,
    })
    if (!dCrash.ok) throw new Error('expected dCrash')
    completeLeadTurn(db, sessionId, leadCrash.run.id, leadCrash.nativeTurnId)
    const startedCrash = repo.beginDelegatedSpecialistRun({
      delegationId: dCrash.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!startedCrash.ok) throw new Error('expected startedCrash')
    expect(startedCrash.run.nativeSessionId).toBeUndefined()
    // Mark pending -> interrupted + unknown WITHOUT ever setting native_session_id, and settle delegation failed.
    repo.recordNativeEffects(startedCrash.run.id, 'pending')
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'interrupted', native_effects_state = 'unknown', native_outcome = NULL
          WHERE id = ${startedCrash.run.id}`,
    )
    repo.settleDelegatedSpecialistRun({
      delegationId: dCrash.delegationId,
      status: 'failed',
      expectedSpecialistRunId: startedCrash.run.id,
      resultSummary: 'Interrupted before session.started',
    })
    const leadAfterCrash = beginLeadTurn(db, sessionId, settingsRevision, 'After crash')
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after pre-session.started crash',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    // Explicitly abandoned + unknown with native_session_id = NULL MUST ALSO still block A.
    db.drizzle.run(
      sql`UPDATE agent_runs SET control_disposition = 'abandoned' WHERE id = ${startedCrash.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after abandoned pre-session.started crash',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    // Independent thread C MUST remain unblocked.
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Resume independent C after crash on A',
        doneCriteria: 'Done',
        resumeDelegationId: dC.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-C' })
    // Confirmed-unsent with native_session_id = NULL MUST allow retrying A.
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'failed', control_disposition = 'retained', dispatch_phase = 'not_sent',
              native_effects_state = 'not_dispatched', native_outcome = NULL
          WHERE id = ${startedCrash.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after confirmed unsent',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-A' })

    // Verify EXPLAIN QUERY PLAN on the FULL production collision SQL (including EXISTS + JOINs).
    const runPlanDetails = readPlanDetails(
      db.drizzle.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
            SELECT id FROM agent_runs
            WHERE session_id = ${sessionId} AND agent_id = 'codex'
              AND (native_session_id = 'thread-A'
                OR (native_session_id IS NULL AND delegation_id IS NOT NULL
                    AND role_id <> 'lead' AND role_id = ${BUILTIN_ADVISOR_ROLE_ID}
                    AND EXISTS (
                      SELECT 1 FROM role_delegations d
                      JOIN role_delegations src ON src.id = d.resume_from_delegation_id
                      JOIN agent_runs sr ON sr.id = src.specialist_run_id
                      WHERE d.id = agent_runs.delegation_id
                        AND d.specialist_run_id = agent_runs.id
                        AND d.session_id = ${sessionId}
                        AND src.session_id = ${sessionId}
                        AND sr.session_id = ${sessionId}
                        AND sr.agent_id = 'codex'
                        AND sr.native_session_id = 'thread-A'
                    )))
              AND (status IN ('starting','running','recovering')
                OR native_effects_state IN ('pending','unknown')
                OR (dispatch_phase IN ('possibly_sent','accepted') AND native_outcome IS NULL))
              AND id <> ${startedCrash.run.id}
            LIMIT 1`,
      ),
    )
    expect(runPlanDetails.some((detail) => detail.includes('USING INDEX'))).toBe(true)
    expect(runPlanDetails.every((detail) => !detail.startsWith('SCAN agent_runs'))).toBe(true)

    const delPlanDetails = readPlanDetails(
      db.drizzle.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
            SELECT id FROM role_delegations
            WHERE session_id = ${sessionId}
              AND status IN ('queued_on_turn','awaiting_approval','approved','running')
              AND id <> ${dCrash.delegationId}
              AND (
                EXISTS (
                  SELECT 1 FROM agent_runs r
                  WHERE r.id = role_delegations.specialist_run_id
                    AND r.session_id = ${sessionId}
                    AND r.agent_id = 'codex'
                    AND r.native_session_id = 'thread-A'
                )
                OR EXISTS (
                  SELECT 1 FROM role_delegations src
                  JOIN agent_runs sr ON sr.id = src.specialist_run_id
                  WHERE src.id = role_delegations.resume_from_delegation_id
                    AND src.session_id = ${sessionId}
                    AND sr.session_id = ${sessionId}
                    AND sr.agent_id = 'codex'
                    AND sr.native_session_id = 'thread-A'
                )
              )
            LIMIT 1`,
      ),
    )
    expect(delPlanDetails.some((detail) => detail.includes('USING INDEX'))).toBe(true)
    expect(delPlanDetails.every((detail) => !detail.startsWith('SCAN role_delegations'))).toBe(true)
  })

  it('keeps an unconfirmed closing isolated Codex adapter pinned in the background slot budget until physical release completes', async () => {
    const { db, dir, sessionId, createdAt } = await createFixture()
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
        ],
      },
    })
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)
    const core = Reflect.get(flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw new Error('expected core')

    const releaseGate = Promise.withResolvers<void>()
    let physicallyReleased = false
    let disposeCalls = 0
    const stuckAdapter: AgentAdapter = {
      id: 'codex',
      async probe() {
        return { id: 'codex', available: true }
      },
      async *run() {
        yield* []
      },
      async dispose() {
        disposeCalls += 1
        if (!physicallyReleased) {
          throw Object.assign(new Error('Process exit unconfirmed.'), {
            code: 'unconfirmed_process',
          })
        }
      },
      whenPhysicallyReleased: () => (physicallyReleased ? undefined : releaseGate.promise),
    }

    const runId = randomUUID()
    const delegationId = randomUUID()
    const runRef = {
      id: runId,
      sessionId,
      agentId: 'codex' as const,
      fanoutBatchId: undefined,
      delegationId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      rolePersistence: 'ephemeral_cold' as const,
    }
    const adapterKey = core.adapterSlotKeyForRun(runRef)
    expect(adapterKey).toBe(`${sessionId}:codex:delegation:${runId}`)
    core.adapters.set(adapterKey, {
      sessionId,
      agentId: 'codex',
      executablePath: '/bin/codex',
      cwd: dir,
      adapter: stuckAdapter,
    })

    // First eviction attempt marks `evicting` synchronously BEFORE adapterSlotTail resolves,
    // then fails with unconfirmed_process -> MUST stay pinned as background_read_only without looping!
    const evictionTask = core.evictIdleFanoutAdapterForRun(runRef)
    expect(core.adapters.get(adapterKey)?.disposalState?.status).toBe('evicting')
    expect(core.pinnedAdapterSlotCount()).toBe(1)
    await evictionTask
    expect(disposeCalls).toBe(1)
    expect(core.adapters.has(adapterKey)).toBe(true)
    expect(core.adapters.get(adapterKey)?.disposalState?.status).toBe('unconfirmed')
    expect(core.pinnedAdapterSlotCount()).toBe(1)

    // Same-thread nativeSessionId check blocks resuming the unconfirmed thread while allowing independent threads.
    core.adapters.get(adapterKey)!.disposalState = {
      ...core.adapters.get(adapterKey)!.disposalState!,
      nativeSessionId: 'codex-unconfirmed-thread',
    }
    expect(
      hasPendingIsolatedAdapterForNativeSession(
        core.adapters,
        sessionId,
        'codex',
        'codex-unconfirmed-thread',
      ),
    ).toBe(true)
    expect(
      hasPendingIsolatedAdapterForNativeSession(
        core.adapters,
        sessionId,
        'codex',
        'codex-other-thread',
      ),
    ).toBe(false)

    // With 1 unconfirmed background adapter pinned, at most 5 more background_read_only slots fit,
    // while 2 foreground slots remain strictly reserved (8/6/2 budget invariant).
    const bgReservations = Array.from({ length: 5 }, (_, idx) =>
      core.tryReserveAdapterSlot(`other-bg-${idx}:codex`, {
        admissionClass: 'background_read_only',
      }),
    )
    expect(bgReservations.every(Boolean)).toBe(true)
    expect(
      core.tryReserveAdapterSlot('other-bg-overflow:codex', {
        admissionClass: 'background_read_only',
      }),
    ).toBeUndefined()
    const fg1 = core.tryReserveAdapterSlot('fg-1:claude', { admissionClass: 'foreground' })
    const fg2 = core.tryReserveAdapterSlot('fg-2:claude', { admissionClass: 'foreground' })
    expect(fg1).toBeDefined()
    expect(fg2).toBeDefined()
    expect(
      core.tryReserveAdapterSlot('fg-3:claude', { admissionClass: 'foreground' }),
    ).toBeUndefined()

    // Once the OS confirms physical process exit, the adapter converges out of cache in exactly ONE retry!
    physicallyReleased = true
    releaseGate.resolve()
    await vi.waitFor(() => {
      expect(core.adapters.has(adapterKey)).toBe(false)
    })
    expect(disposeCalls).toBe(2)
    expect(
      hasPendingIsolatedAdapterForNativeSession(
        core.adapters,
        sessionId,
        'codex',
        'codex-unconfirmed-thread',
      ),
    ).toBe(false)
    const recoveredBgSlot = core.tryReserveAdapterSlot('other-bg-recovered:codex', {
      admissionClass: 'background_read_only',
    })
    expect(recoveredBgSlot).toBeDefined()

    for (const r of [...bgReservations, fg1, fg2, recoveredBgSlot]) r?.release()
    expect(core.pinnedAdapterSlotCount()).toBe(0)

    // Non-physical dispose failure (whenPhysicallyReleased returns undefined) MUST NOT spin in a retry loop!
    let nonPhysicalCalls = 0
    const nonPhysicalRunId = randomUUID()
    const nonPhysicalRef = { ...runRef, id: nonPhysicalRunId }
    const nonPhysicalKey = core.adapterSlotKeyForRun(nonPhysicalRef)
    core.adapters.set(nonPhysicalKey, {
      sessionId,
      agentId: 'codex',
      executablePath: '/bin/codex',
      cwd: dir,
      adapter: {
        id: 'codex',
        async probe() {
          return { id: 'codex', available: true }
        },
        async *run() {
          yield* []
        },
        async dispose() {
          nonPhysicalCalls += 1
          throw new Error('Non-physical cleanup error')
        },
        whenPhysicallyReleased: () => undefined,
      },
    })
    await core.evictIdleFanoutAdapterForRun(nonPhysicalRef)
    expect(nonPhysicalCalls).toBe(1)
    expect(core.adapters.has(nonPhysicalKey)).toBe(false)
  })

  it('enforces consistent duplicate_resume vs capacity and metadata-budget priority across SQLite, Claude, Codex, and Agy', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Seed completed delegation A for SQLite 16-item capacity vs duplicate-resume check.
    const leadSeed = beginLeadTurn(db, sessionId, settingsRevision, 'Seed A')
    const dA = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadSeed.run.id,
      rootUserMessageId: leadSeed.run.userMessageId,
      nativeCallId: 'prio-a',
      roleSlug: 'advisor',
      goal: 'Seed review',
      doneCriteria: 'Done',
    })
    if (!dA.ok) throw new Error('expected dA')
    completeLeadTurn(db, sessionId, leadSeed.run.id, leadSeed.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, dA.delegationId, 'thread-prio-A', 'Done')

    // Fill all 16 read-only delegation slots on a Lead turn (1st resumes dA, next 15 are fresh).
    const leadFull = beginLeadTurn(db, sessionId, settingsRevision, 'Fill 16 slots')
    const firstResume = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadFull.run.id,
      rootUserMessageId: leadFull.run.userMessageId,
      nativeCallId: 'prio-slot-0',
      roleSlug: 'advisor',
      goal: 'Resume A',
      doneCriteria: 'Done',
      resumeDelegationId: dA.delegationId,
    })
    expect(firstResume.ok).toBe(true)
    for (let i = 1; i < MAX_READ_ONLY_DELEGATIONS_PER_TURN; i += 1) {
      const fresh = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadFull.run.id,
        rootUserMessageId: leadFull.run.userMessageId,
        nativeCallId: `prio-slot-${i}`,
        roleSlug: 'advisor',
        goal: `Fresh review ${i}`,
        doneCriteria: 'Done',
      })
      expect(fresh.ok).toBe(true)
    }
    // 17th call targeting SAME resume thread MUST return delegation_resume_busy (not capacity!).
    expect(
      repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadFull.run.id,
        rootUserMessageId: leadFull.run.userMessageId,
        nativeCallId: 'prio-slot-dup-resume',
        roleSlug: 'advisor',
        goal: 'Duplicate resume when full',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    // 17th call for a fresh review MUST return delegation_already_queued.
    expect(
      repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadFull.run.id,
        rootUserMessageId: leadFull.run.userMessageId,
        nativeCallId: 'prio-slot-fresh-overflow',
        roleSlug: 'advisor',
        goal: 'Fresh overflow',
        doneCriteria: 'Done',
      }),
    ).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    // Codex PactPeerToolServer: duplicate resume takes priority over 256 KiB budget & 16-item cap,
    // while distinct resume over metadata budget returns invalid_arguments (never delegation_resume_busy).
    const peerServer = new PactPeerToolServer()
    try {
      const leadUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
      const turnReceipt = peerServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          requireNativeTurnRoot: true,
          validateDelegation: (req) => ({
            ok: true,
            targetRoleSlug: req.roleSlug,
            capability: 'read_only',
            ...(req.resumeDelegationId
              ? { resumeNativeSessionId: `native:${req.resumeDelegationId}` }
              : {}),
          }),
          enqueueDelegation: (req) => ({
            ok: true,
            delegationId: randomUUID(),
            targetRoleSlug: req.roleSlug,
            status: 'queued_on_turn',
            idempotentReplay: false,
          }),
        },
      )
      peerServer.bindNativeTurnRoot(
        turnReceipt,
        { executorId: 'exec-resume', threadId: 'th-resume', turnId: 'turn-resume' },
        () => true,
      )
      const callDelegate = async (args: Record<string, unknown>): Promise<unknown> => {
        const response = await fetch(leadUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: randomUUID(),
            method: 'tools/call',
            params: {
              name: 'delegate_role',
              arguments: args,
              _meta: {
                threadId: 'th-resume',
                'x-codex-turn-metadata': { thread_id: 'th-resume', turn_id: 'turn-resume' },
              },
            },
          }),
        })
        const res: unknown = await response.json()
        const resultObj =
          typeof res === 'object' && res !== null ? Reflect.get(res, 'result') : null
        const content =
          typeof resultObj === 'object' && resultObj !== null
            ? Reflect.get(resultObj, 'content')
            : null
        const first = Array.isArray(content) ? content[0] : null
        const text =
          typeof first === 'object' &&
          first !== null &&
          typeof Reflect.get(first, 'text') === 'string'
            ? String(Reflect.get(first, 'text'))
            : '{}'
        return JSON.parse(text)
      }
      const hugeBrief = 'x'.repeat(16_000)
      const dupResumeId = randomUUID()
      expect(
        await callDelegate({
          roleSlug: 'advisor',
          goal: 'Resume #0',
          doneCriteria: 'Done',
          brief: hugeBrief,
          resumeDelegationId: dupResumeId,
        }),
      ).toMatchObject({ ok: true })
      const largeResults = await Promise.all(
        Array.from({ length: 7 }, (_, idx) =>
          callDelegate({
            roleSlug: 'advisor',
            goal: `Large fresh ${idx + 1}`,
            doneCriteria: 'Done',
            brief: hugeBrief,
          }),
        ),
      )
      for (const out of largeResults) {
        expect(out).toMatchObject({ ok: true })
      }
      // Next distinct resume hits 256 KiB metadata budget -> invalid_arguments, NOT delegation_resume_busy.
      expect(
        await callDelegate({
          roleSlug: 'advisor',
          goal: 'Distinct resume over budget',
          doneCriteria: 'Done',
          brief: hugeBrief,
          resumeDelegationId: randomUUID(),
        }),
      ).toMatchObject({ ok: false, code: 'invalid_arguments' })
      // Duplicate resume when budget is already full -> delegation_resume_busy!
      expect(
        await callDelegate({
          roleSlug: 'advisor',
          goal: 'Duplicate resume over budget',
          doneCriteria: 'Done',
          brief: hugeBrief,
          resumeDelegationId: dupResumeId,
        }),
      ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
      peerServer.endTurn(turnReceipt)
    } finally {
      await peerServer.dispose()
    }

    // Agy McpCallCorrelator & frame-validator: priority + resumeNativeSessionId byte accounting.
    const kindWithResume = {
      type: 'delegate_role' as const,
      args: { roleSlug: 'advisor', goal: 'Re-review', doneCriteria: 'Done' },
      capability: 'read_only' as const,
      resumeNativeSessionId: 'agy-resume-thread-1234567890',
    }
    const kindWithoutResume = {
      type: 'delegate_role' as const,
      args: { roleSlug: 'advisor', goal: 'Re-review', doneCriteria: 'Done' },
      capability: 'read_only' as const,
    }
    expect(estimateStagedOutcomePayloadBytes(kindWithResume)).toBeGreaterThan(
      estimateStagedOutcomePayloadBytes(kindWithoutResume),
    )

    const correlator = new McpCallCorrelator()
    try {
      const stageAgy = async (idx: number, resumeNativeSessionId?: string) => {
        const pt = `pt-${idx}`
        const callId = `call-${idx}`
        const args = { roleSlug: 'advisor', goal: `Goal ${idx}`, doneCriteria: 'Done' }
        const fp = buildCompactArgsFingerprint(args, false)
        if (!fp) throw new Error('expected fingerprint')
        correlator.observeAcpToolCall({
          toolCallId: callId,
          toolName: 'delegate_role',
          status: 'in_progress',
          args,
          argsFingerprint: fp,
          progressToken: pt,
          trajectoryId: 'traj-1',
        })
        expect(correlator.beginInFlightToken(pt, fp)).toEqual({ ok: true })
        const claimed = await correlator.claimOrWaitForHttp(
          'delegate_role',
          fp,
          pt,
          () => true,
          () => 'ok',
          50,
        )
        expect(claimed.ok).toBe(true)
        return {
          callId,
          pt,
          fp,
          staged: correlator.stageOutcome(
            { progressToken: pt, httpFingerprint: fp },
            'delegate_role',
            {
              type: 'delegate_role',
              args,
              capability: 'read_only',
              ...(resumeNativeSessionId ? { resumeNativeSessionId } : {}),
            },
            () => true,
          ),
        }
      }
      const firstAgy = await stageAgy(0, 'agy-thread-busy')
      expect(firstAgy.staged.ok).toBe(true)
      correlator.observeAcpToolCall({
        toolCallId: firstAgy.callId,
        toolName: 'delegate_role',
        status: 'completed',
        argsFingerprint: firstAgy.fp,
        progressToken: firstAgy.pt,
        trajectoryId: 'traj-1',
      })
      const promoted = correlator.promoteCompletedAcpToolCall({
        toolCallId: firstAgy.callId,
        toolName: 'delegate_role',
        progressToken: firstAgy.pt,
        argsFingerprint: firstAgy.fp,
      })
      expect(promoted?.type).toBe('delegate_role')
      expect(correlator.computeCorrelationHeldBytes().metadataBytes).toBeGreaterThan(0)
      const restAgy = await Promise.all(
        Array.from({ length: MAX_READ_ONLY_DELEGATIONS_PER_TURN - 1 }, (_, i) => stageAgy(i + 1)),
      )
      for (const entry of restAgy) {
        expect(entry.staged.ok).toBe(true)
      }
      // At 16/16 full capacity, duplicate resume MUST return delegation_resume_busy with structured reason!
      expect((await stageAgy(99, 'agy-thread-busy')).staged).toEqual({
        ok: false,
        error: 'delegation_resume_busy',
        delegationStageReason: 'duplicate_resume',
      })
    } finally {
      correlator.close()
      expect(correlator.computeCorrelationHeldBytes().totalBytes).toBe(0)
    }
  })

  it('distinguishes duplicate_resume, capacity, and metadata_budget in ClaudePlanCaptureCoordinator', () => {
    const abort = new AbortController()
    const planCapture = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for staged resume unit test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        runId: randomUUID(),
        sessionId: randomUUID(),
        permissionMode: 'auto',
        peerAssistanceAllowed: false,
        model: null,
        effort: null,
        cwd: '/tmp/repo',
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: randomUUID(),
          targetAgentId: 'claude',
          message: { id: randomUUID(), content: 'Lead' },
          comments: [],
          handoffContext: [],
        },
      },
      resolvedSessionId: 'claude-sess-resume-test',
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: false,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: true,
      sessionControlReadAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: abort.signal,
      observationSignal: abort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: new NativeWorkingMemory(),
      isTerminalOrReleased: () => false,
      isPostTerminalWakeDelegationAllowed: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    try {
      const largeBrief = 'b'.repeat(16_000)
      const args1 = {
        roleSlug: 'advisor',
        goal: 'Re-review #1',
        doneCriteria: 'Done',
        brief: largeBrief,
        resumeDelegationId: randomUUID(),
      }
      expect(
        planCapture.stageValidatedDelegation(args1, 'tool-0', 'read_only', 'shared-thread-1').ok,
      ).toBe(true)
      expect(
        planCapture.stageValidatedDelegation(args1, 'tool-dup', 'read_only', 'shared-thread-1'),
      ).toEqual({ ok: false, reason: 'duplicate_resume' })
      // Fill 256 KiB metadata budget with 7 more 16 KiB briefs (total 8 * ~32 KiB).
      for (let i = 1; i < 8; i += 1) {
        expect(
          planCapture.stageValidatedDelegation(
            {
              roleSlug: 'advisor',
              goal: `Fresh #${i}`,
              doneCriteria: 'Done',
              brief: largeBrief,
            },
            `tool-${i}`,
            'read_only',
          ).ok,
        ).toBe(true)
      }
      // Distinct free resume thread over 256 KiB budget MUST return metadata_budget (NOT duplicate_resume!).
      expect(
        planCapture.stageValidatedDelegation(
          {
            roleSlug: 'advisor',
            goal: 'Distinct resume over budget',
            doneCriteria: 'Done',
            brief: largeBrief,
            resumeDelegationId: randomUUID(),
          },
          'tool-over-budget',
          'read_only',
          'free-thread-99',
        ),
      ).toEqual({ ok: false, reason: 'metadata_budget' })
      // Duplicate resume when budget is already full MUST still return duplicate_resume!
      expect(
        planCapture.stageValidatedDelegation(
          args1,
          'tool-dup-over-budget',
          'read_only',
          'shared-thread-1',
        ),
      ).toEqual({ ok: false, reason: 'duplicate_resume' })
    } finally {
      planCapture.dispose()
    }
  })

  it('blocks resumed thread permanently after abandoned + late ended/settled evidence, preserves historical clarification Run A resume projection, enforces Claude clarification persistSession=false, and settles enqueueDelegationAndSettle fail-closed', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // 1. Complete Round 1 (@advisor) and resume Round 2 (Run A) -> ask clarification -> user answers -> Run B replaces specialistRunId.
    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Start review')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'call-r1-proj',
      roleSlug: 'advisor',
      goal: 'Round 1 review',
      doneCriteria: 'Done',
    })
    if (!d1.ok) throw new Error('expected d1 ok')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    const s1 = completeSpecialistDelegationRun(
      db,
      sessionId,
      d1.delegationId,
      'thread-r1-proj',
      'Round 1 findings',
    )

    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Resume review')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-proj',
      roleSlug: 'advisor',
      goal: 'Round 2 resumed review',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    const d2Sib = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-proj-sib',
      roleSlug: 'advisor',
      goal: 'Parallel sibling',
      doneCriteria: 'Done',
    })
    if (!d2.ok || !d2Sib.ok) throw new Error('expected d2 and sibling ok')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)
    const runA = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      handoffSourceRefs: [],
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!runA.ok) throw new Error('expected runA ok')
    const runATurnId = `spec-turn-${runA.run.id.slice(0, 8)}`
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'thread-r1-proj',
    })
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: runATurnId,
    })
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: runATurnId,
      outputId: `${runA.run.id}:out`,
      text: 'Need clarification',
    })
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: runATurnId,
      outcome: 'completed',
    })

    // Silent Lead clarification must NOT project resumeFromDelegationId / resumeFromRunId.
    repo.recordDelegationClarification({
      delegationId: d2.delegationId,
      expectedSpecialistRunId: runA.run.id,
      status: 'pending_lead',
      question: 'Which path?',
    })
    const silentLead = repo.beginFanoutClarificationLeadRun({
      delegationId: d2.delegationId,
      expectedLeadAgentId: 'claude',
      expectedSettingsRevision: settingsRevision,
    })
    expect(silentLead).toBeDefined()
    expect(silentLead!.run.resumeFromDelegationId).toBeUndefined()
    expect(silentLead!.run.resumeFromRunId).toBeUndefined()
    db.drizzle.run(sql`UPDATE agent_runs SET status = 'completed' WHERE id = ${silentLead!.run.id}`)

    // Lead answers clarification -> specialistRunId clears to NULL; historical Run A MUST retain immutable resume projection!
    repo.resolveDelegationClarification({
      sessionId,
      delegationId: d2.delegationId,
      answer: 'Use src/core',
      resolvedBy: 'lead',
    })
    const reloadedRunA = repo.findRun(runA.run.id)
    expect(reloadedRunA?.resumeFromDelegationId).toBe(d1.delegationId)
    expect(reloadedRunA?.resumeFromRunId).toBe(s1.run.id)

    // 2. Abandoned run + late ended/settled/non-null outcome MUST permanently block resume!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'completed', control_disposition = 'abandoned', dispatch_phase = 'ended',
              native_effects_state = 'settled', native_outcome = 'completed'
          WHERE id = ${runA.run.id}`,
    )
    db.drizzle.run(
      sql`UPDATE role_delegations SET status = 'completed' WHERE id IN (${d2.delegationId}, ${d2Sib.delegationId})`,
    )
    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Try resume after abandon')
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Should reject abandoned thread',
        doneCriteria: 'Done',
        resumeDelegationId: d1.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // 3. Claude silent Lead clarification policy sets persistSession=false and rejects nativeSessionId.
    const baseClaudeInput: AgentRunInput = {
      runId: randomUUID(),
      sessionId,
      roleId: LEAD_ROLE_ID,
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      rolePersistence: 'ephemeral_cold',
      delegationId: d2.delegationId,
      permissionMode: 'ask',
      peerAssistanceAllowed: false,
      model: null,
      effort: null,
      cwd: '/tmp',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId,
        targetAgentId: 'claude',
        message: { id: randomUUID(), content: 'Clarify question' },
        comments: [],
        handoffContext: [],
      },
    }
    expect(resolveClaudeTurnPolicy(baseClaudeInput, false).persistSession).toBe(false)
    expect(() =>
      resolveClaudeTurnPolicy({ ...baseClaudeInput, nativeSessionId: 'stale-thread' }, false),
    ).toThrow(/Silent Lead clarification/)
    expect(
      resolveClaudeTurnPolicy({ ...baseClaudeInput, roleId: BUILTIN_ADVISOR_ROLE_ID }, false)
        .persistSession,
    ).toBe(true)

    // 4. enqueueDelegationAndSettle: explicit rejection -> rollback; throw + hasEnqueued=false -> rollback;
    //    throw + hasEnqueued=true -> committed; throw + absent/throwing hasEnqueued -> fail-closed (no settle).
    const outcomes: string[] = []
    const sampleArgs = { roleSlug: 'advisor', goal: 'Audit', doneCriteria: 'Done' }
    await enqueueDelegationAndSettle({
      agentId: 'claude',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-reject',
      args: sampleArgs,
      enqueue: () => ({ ok: false, code: 'invalid_arguments', message: 'bad', nextStep: 'fix' }),
      settle: (o) => outcomes.push(`reject:${o}`),
    })
    await enqueueDelegationAndSettle({
      agentId: 'codex',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-throw-false',
      args: sampleArgs,
      enqueue: () => Promise.reject(new Error('SQLITE_BUSY')),
      hasEnqueued: () => false,
      settle: (o) => outcomes.push(`throw-false:${o}`),
    })
    await enqueueDelegationAndSettle({
      agentId: 'agy',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-throw-true',
      args: sampleArgs,
      enqueue: () => Promise.reject(new Error('post-commit-error')),
      hasEnqueued: () => true,
      settle: (o) => outcomes.push(`throw-true:${o}`),
    })
    await enqueueDelegationAndSettle({
      agentId: 'claude',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-throw-unknown',
      args: sampleArgs,
      enqueue: () => Promise.reject(new Error('io-error')),
      hasEnqueued: () => {
        throw new Error('db-closed')
      },
      settle: (o) => outcomes.push(`throw-unknown:${o}`),
    })
    expect(outcomes).toEqual(['reject:rollback', 'throw-false:rollback', 'throw-true:committed'])
  })
})
