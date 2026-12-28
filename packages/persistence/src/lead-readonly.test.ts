import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildLeadCompactRosterPrompt,
  collaborationAvailableActions,
  conversationPatchSchema,
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
  defaultSessionSettingsSchema,
  deriveCollaborationDecision,
  hasActiveWritableRole,
  LEAD_ROLE_ID,
  resolveLeadDelegationPolicy,
  TASK_LIST_MAX_BYTES,
  type SessionRoleInput,
} from '@pact/contracts'

import { RunOperationConflictError } from './conversation-errors.js'
import { forkResponse } from './conversation-fork.js'
import { NON_GIT_RECORDING_UNAVAILABLE_REASON } from './conversation-repository/collaboration-stage-queries.js'
import { hydrateLinkedTargetStates } from './conversation-repository/cross-session-inbox-queries.js'
import {
  hasSupersedingUserInputTx,
  supersedingUserInputQuery,
  unstartedWriteFilter,
} from './conversation-repository/delegation-user-input.js'
import { priorSpecialistRunsQuery } from './conversation-repository/fanout-delegation-queries.js'
import { recoveryBlockingRunQuery } from './conversation-repository/native-recovery-block-queries.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  collaborationTasks,
  conversationInputBatches,
  conversationMessages,
  nativeAgentContexts,
  roleDelegations,
  workspaceChangeSets,
} from './schema/index.js'
import { SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const allMigrations = readMigrationFiles({ migrationsFolder })
const databases: PactDatabase[] = []
const directories: string[] = []
const now = '2026-12-06T12:00:00.000Z'

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDbPath(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return join(dir, 'pact.sqlite')
}

function makeCoderRole(overrides: Partial<SessionRoleInput> = {}): SessionRoleInput {
  return {
    id: overrides.id ?? randomUUID(),
    slug: overrides.slug ?? 'coder',
    isBuiltin: false,
    displayName: overrides.displayName ?? 'Coder',
    specialty: overrides.specialty ?? 'Implements code changes and tests',
    capability: overrides.capability ?? 'write',
    writeScope: overrides.writeScope ?? ['packages/**', 'apps/**'],
    agentId: overrides.agentId ?? 'codex',
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? 'Implement approved changes carefully.',
    position: overrides.position ?? 1,
  }
}

async function openMemoryDb(options?: {
  filePath?: string | undefined
  leadAgentId?: 'claude' | 'codex' | 'agy'
  advisorAgentId?: 'claude' | 'codex' | 'agy'
  leadCapability?: 'read_only' | 'write'
  leadPermissionMode?: 'ask' | 'auto' | 'full' | 'native'
  extraRoles?: SessionRoleInput[]
  projectKind?: 'git' | 'directory'
}) {
  const db = await PactDatabase.open({
    filePath: options?.filePath ?? ':memory:',
    migrationsFolder,
  })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Lead Read-Only Test',
    directoryPath: '/tmp/pact-lead-ro',
    kind: options?.projectKind ?? 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Read-only Session', createdAt: now },
    {
      lead: {
        agentId: options?.leadAgentId ?? 'codex',
        model: null,
        effort: null,
        speed: 'native',
        ...(options?.leadCapability ? { capability: options.leadCapability } : {}),
        ...(options?.leadPermissionMode ? { permissionMode: options.leadPermissionMode } : {}),
      },
      roles: [
        defaultBuiltInAdvisorRole(options?.advisorAgentId ?? 'claude'),
        ...(options?.extraRoles ?? []),
      ],
    },
    null,
    undefined,
    undefined,
    options?.leadPermissionMode === 'full' ? { confirmedFullAccess: true } : undefined,
  )
  return { db, projectId, sessionId }
}

function completeRun(
  db: PactDatabase,
  sessionId: string,
  runId: string,
  agentId: 'claude' | 'codex' | 'agy',
  text = 'Done.',
  nativeEffects: 'settled' | 'pending' | 'unknown' = 'settled',
  nativeSessionId?: string,
) {
  const runRow = db.drizzle.select().from(agentRuns).where(eq(agentRuns.id, runId)).get()
  const resolvedNativeId =
    nativeSessionId ??
    runRow?.nativeSessionId ??
    `native-${runRow?.roleId ?? agentId}-${sessionId.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'session.started',
    agentId,
    nativeSessionId: resolvedNativeId,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'turn.started',
    agentId,
    turnId: `turn-${runId.slice(0, 8)}`,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'text.completed',
    agentId,
    turnId: `turn-${runId.slice(0, 8)}`,
    outputId: `out-${runId.slice(0, 8)}`,
    text,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'turn.completed',
    agentId,
    turnId: `turn-${runId.slice(0, 8)}`,
    outcome: 'completed',
  })
  db.conversationRepository.recordNativeEffects(runId, nativeEffects)
}

function beginLeadRun(
  db: PactDatabase,
  sid: string,
  content: string,
  overrides?: Partial<Parameters<PactDatabase['conversationRepository']['beginRun']>[0]>,
) {
  return db.conversationRepository.beginRun({
    sessionId: sid,
    clientMessageId: randomUUID(),
    content,
    agentId: 'claude',
    roleId: LEAD_ROLE_ID,
    roleSlug: 'lead',
    roleDisplayName: 'Lead',
    roleCapability: 'write',
    rolePersistence: 'persistent',
    turnWriteAccess: 'write',
    settingsRevision: 1,
    model: null,
    effort: null,
    commentIds: [],
    expectedCommentsRevision: 0,
    ...overrides,
  }).run
}

function expectSqliteCheckConstraint(work: () => unknown): void {
  let caught: unknown
  try {
    work()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeDefined()
  const cause = caught instanceof Error && 'cause' in caught ? caught.cause : caught
  const detail = cause instanceof Error ? cause.message : String(cause)
  expect(detail).toMatch(/CHECK constraint/iu)
}

describe('Native recovery admission', () => {
  it('keeps the original occupied generation across rebinds and rejects a committed Stop', async () => {
    const { db, sessionId } = await openMemoryDb()
    const repo = db.conversationRepository
    const begin = () =>
      beginLeadRun(db, sessionId, 'Continue', {
        agentId: 'codex',
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
    const first = begin()
    completeRun(db, sessionId, first.id, 'codex', 'First', 'settled', 'original')
    const later = begin()
    completeRun(db, sessionId, later.id, 'codex', 'Later', 'settled', 'original')
    const active = begin()
    const executorId = randomUUID()
    repo.recordNativeEffects(active.id, 'pending')
    repo.recordExecutor(active.id, executorId)
    const rebind = (generation: number, from: string, to: string) =>
      repo.rebindOccupiedThreadToFork({
        sessionId,
        agentId: 'codex',
        expectedGeneration: generation,
        expectedNativeSessionId: from,
        newNativeSessionId: to,
        activeRunId: active.id,
        executorId,
        continuationState: 'responding',
      })
    repo.recordNativeEffects(later.id, 'unknown')
    expect(rebind(1, 'original', 'fork1')).toEqual({ committed: false })
    repo.recordNativeEffects(later.id, 'settled')
    repo.recordNativeEffects(first.id, 'pending')
    expect(rebind(1, 'original', 'fork1')).toEqual({ committed: false })
    repo.recordNativeEffects(first.id, 'unknown')
    expect(rebind(1, 'original', 'fork1')).toMatchObject({ committed: true, bindingGeneration: 2 })
    expect(rebind(2, 'fork1', 'fork2')).toMatchObject({ committed: true, bindingGeneration: 3 })
    const binding = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, sessionId))
      .get()
    expect(binding).toMatchObject({ bindingGeneration: 3, occupiedFromGeneration: 1 })
    expect(repo.findRun(first.id)?.nativeEffectsState).toBe('unknown')
    db.drizzle.run(sql`
      INSERT INTO agent_event_journal(session_id,sequence,run_id,event_type,payload,created_at)
      SELECT ${sessionId}, coalesce(max(sequence),0)+1, ${active.id}, 'run.interrupted',
        '{"userStopped":true}', ${now} FROM agent_event_journal WHERE session_id=${sessionId}
    `)
    expect(repo.hasCommittedUserStop(active.id)).toBe(true)
    expect(rebind(3, 'fork2', 'fork3')).toEqual({ committed: false })
    expect(repo.findRun(active.id)?.nativeSessionId).toBe('fork2')
  })

  it('isolates only unrelated terminal cold reads, including retired and unacknowledged history', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      extraRoles: [{ ...makeCoderRole(), capability: 'read_only', writeScope: null }],
    })
    const repo = db.conversationRepository
    const parent = beginLeadRun(db, sessionId, 'Check')
    const request = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: parent.id,
      rootUserMessageId: parent.userMessageId,
      roleSlug: 'coder',
      nativeCallId: 'check',
      goal: 'Check',
      doneCriteria: 'Report',
    })
    if (!request.ok) throw new Error(request.code)
    completeRun(db, sessionId, parent.id, 'claude')
    const specialist = repo.beginDelegatedSpecialistRun({
      delegationId: request.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!specialist.ok) throw new Error(specialist.reason)
    const runId = specialist.run.id
    const batch = randomUUID()
    const update = (values: Partial<typeof agentRuns.$inferSelect>) =>
      db.drizzle.update(agentRuns).set(values).where(eq(agentRuns.id, runId)).run()
    completeRun(db, sessionId, runId, 'codex')
    repo.settleDelegatedSpecialistRun({
      delegationId: request.delegationId,
      expectedSpecialistRunId: runId,
      status: 'completed',
      outcomeKind: 'done',
    })
    update({
      status: 'interrupted',
      nativeEffectsState: 'unknown',
      dispatchPhase: 'possibly_sent',
      nativeOutcome: null,
      fanoutBatchId: batch,
    })
    const scope: { parentRunId: string; fanoutBatchId: string } = {
      parentRunId: randomUUID(),
      fanoutBatchId: randomUUID(),
    }
    const modes = ['delegated_write', 'delegation_lead_resume'] as const
    const expectBoth = (blocked: boolean, current = scope) => {
      for (const mode of modes)
        expect(repo.nativeRecoveryBlocksInput(sessionId, mode, current)).toBe(blocked)
    }
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(true)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'interactive_send')).toBe(false)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'delegated_read_only')).toBe(false)
    expectBoth(false)
    expectBoth(true, { ...scope, parentRunId: parent.id })
    expectBoth(true, { ...scope, fanoutBatchId: batch })
    expect(() => repo.beginDelegationResumeLeadRun({ delegationId: request.delegationId })).toThrow(
      /could not be confirmed/u,
    )
    update({ turnWriteAccess: 'write' })
    expectBoth(true)
    update({ turnWriteAccess: 'read_only', status: 'recovering' })
    expectBoth(true)
    update({ status: 'running', nativeEffectsState: 'pending' })
    // Actively executing foreground cold turn must NOT trigger interactive_send recovery block.
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'interactive_send')).toBe(false)
    update({ status: 'failed', nativeEffectsState: 'pending' })
    expectBoth(true)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'interactive_send')).toBe(true)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'live_background_queue')).toBe(false)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'delegated_read_only')).toBe(true)
    expect(
      repo.nativeRecoveryBlocksInput(sessionId, 'delegated_read_only', {
        ignoreFanoutBatchId: batch,
      }),
    ).toBe(false)
    const taskId = randomUUID()
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId,
        stateJson: '{"status":"waiting"}',
        updatedAt: now,
      })
      .run()
    update({ nativeEffectsState: 'unknown', collaborationTaskId: taskId })
    expectBoth(true)
    update({ collaborationTaskId: null })
    db.drizzle.run(sql`UPDATE agent_runs SET collaboration_task_id=${taskId} WHERE id=${parent.id}`)
    expectBoth(true)
    // Completed workflows keep active=1 in SQLite; status='complete' must unblock cold history.
    db.drizzle.run(
      sql`UPDATE collaboration_tasks SET state_json='{"status":"complete"}' WHERE id=${taskId}`,
    )
    expectBoth(false)
    db.drizzle.run(
      sql`UPDATE session_roles SET retired_at=${now} WHERE session_id=${sessionId} AND id=${specialist.run.roleId}`,
    )
    expectBoth(false)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'delegated_read_only')).toBe(false)
    update({ nativeEffectsState: 'pending' })
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'live_background_queue')).toBe(true)
    expectBoth(true)
    update({ nativeEffectsState: 'unknown', rolePersistence: 'persistent' })
    expectBoth(true)
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'delegated_read_only')).toBe(false)
    const plan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN ${recoveryBlockingRunQuery(sessionId, 'delegated_write', scope)}`,
      )
      .map((row) => row.detail)
      .join(' ')
    expect(plan).toContain('agent_runs_native_quit_unsettled_idx')
    expect(plan).toContain('agent_runs_native_role_generation_latest_idx')
    expect(plan).not.toMatch(/SCAN (agent_runs|d|parent|t)\b/u)
  })

  it('blocks active checks for every mode and passive recovery only for conservative admission', async () => {
    const { db, sessionId } = await openMemoryDb({ leadAgentId: 'claude' })
    const repo = db.conversationRepository
    const lead = beginLeadRun(db, sessionId, 'Check')
    completeRun(db, sessionId, lead.id, 'claude')
    for (const state of ['recovery_required', 'checking', 'rebuilding'] as const) {
      db.drizzle
        .update(nativeAgentContexts)
        .set({ continuationState: state })
        .where(eq(nativeAgentContexts.sessionId, sessionId))
        .run()
      for (const mode of ['strict', 'delegated_write', 'delegation_lead_resume'] as const)
        expect(repo.nativeRecoveryBlocksInput(sessionId, mode)).toBe(true)
      for (const mode of [
        'interactive_send',
        'live_background_queue',
        'delegated_read_only',
      ] as const)
        expect(repo.nativeRecoveryBlocksInput(sessionId, mode)).toBe(state !== 'recovery_required')
    }
  })

  it.each(['role_cli_unavailable', 'prep_timeout', 'handoff_failed'] as const)(
    'classifies previous pre-launch failures by exact code (%s)',
    async (declineCode) => {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const parent = beginLeadRun(db, sessionId, 'Review')
      const request = {
        sessionId,
        rootUserMessageId: parent.userMessageId,
        roleSlug: 'advisor',
        goal: 'Review',
        doneCriteria: 'Report',
      }
      const first = repo.enqueueRoleDelegation({
        ...request,
        parentRunId: parent.id,
        nativeCallId: 'first',
      })
      if (!first.ok) throw new Error(first.code)
      completeRun(db, sessionId, parent.id, 'claude')
      repo.settleDelegatedSpecialistRun({
        delegationId: first.delegationId,
        status: 'failed',
        declineCode,
        declineReason: 'role_cli_unavailable: untrusted detail',
      })
      const resume = repo.beginDelegationResumeLeadRun({ delegationId: first.delegationId })!
      const next = repo.enqueueRoleDelegation({
        ...request,
        parentRunId: resume.run.id,
        nativeCallId: 'next',
      })
      const expectedNext =
        declineCode === 'role_cli_unavailable'
          ? { ok: false, code: 'role_cli_unavailable' }
          : { ok: true }
      expect(next).toMatchObject(expectedNext)
    },
  )

  it('allows manual_retry past persistent writer unknown+recovery_required and allows automatic read-only Lead resume past historical write unknown', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    // 1. Manual retry after persistent write specialist ends unknown + Lead/coder passive recovery_required.
    const lead1 = beginLeadRun(db, sessionId, 'Implement patch')
    const writeDel = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: lead1.userMessageId,
      parentRunId: lead1.id,
      nativeCallId: 'coder-retry',
      roleSlug: 'coder',
      goal: 'Edit file',
      doneCriteria: 'Done',
    })
    if (!writeDel.ok) throw new Error(writeDel.code)
    completeRun(db, sessionId, lead1.id, 'claude')
    repo.prepareDelegationApproval(writeDel.delegationId, true)
    repo.recordDelegationDecision({
      sessionId,
      delegationId: writeDel.delegationId,
      decision: 'allow_once',
      expectedPromptId: repo.getRoleDelegation(writeDel.delegationId)!.approvalPrompt!.promptId,
      isGitRepo: true,
    })
    const writer = repo.beginDelegatedSpecialistRun({
      delegationId: writeDel.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    if (!writer.ok) throw new Error(writer.reason)
    db.drizzle.run(sql`
      UPDATE agent_runs
      SET status = 'interrupted', dispatch_phase = 'ended', native_effects_state = 'unknown'
      WHERE id = ${writer.run.id}
    `)
    repo.settleDelegatedSpecialistRun({
      delegationId: writeDel.delegationId,
      status: 'failed',
      expectedSpecialistRunId: writer.run.id,
      declineCode: 'background_work_unconfirmed',
    })
    db.drizzle.run(sql`
      UPDATE native_agent_contexts
      SET continuation_state = 'recovery_required'
      WHERE session_id = ${sessionId}
    `)
    expect(() =>
      repo.beginDelegationResumeLeadRun({ delegationId: writeDel.delegationId }),
    ).toThrow(/could not be confirmed/u)
    const manualResumed = repo.beginDelegationResumeLeadRun({
      delegationId: writeDel.delegationId,
      trigger: 'manual_retry',
    })
    expect(manualResumed?.run.id).toBeTruthy()
    expect(repo.nativeContext(sessionId, 'claude', LEAD_ROLE_ID)?.continuationState).toBe('ready')
    completeRun(db, sessionId, manualResumed!.run.id, 'claude')

    // 2. Automatic read-only Lead resume succeeds past an earlier write run left unknown.
    const { db: db2, sessionId: sid2 } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
    })
    const repo2 = db2.conversationRepository
    const priorWrite = beginLeadRun(db2, sid2, 'Interrupted write')
    db2.drizzle.run(sql`
      UPDATE agent_runs
      SET status = 'interrupted', dispatch_phase = 'ended', native_effects_state = 'unknown'
      WHERE id = ${priorWrite.id}
    `)
    const roLead = repo2.beginRun({
      sessionId: sid2,
      clientMessageId: randomUUID(),
      content: 'Read-only planning',
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: repo2.read(sid2).commentsRevision,
      turnWriteAccess: 'read_only',
    }).run
    const advDel = repo2.enqueueRoleDelegation({
      sessionId: sid2,
      rootUserMessageId: roLead.userMessageId,
      parentRunId: roLead.id,
      nativeCallId: 'adv-ro',
      roleSlug: 'advisor',
      goal: 'Review plan',
      doneCriteria: 'Done',
    })
    if (!advDel.ok) throw new Error(advDel.code)
    completeRun(db2, sid2, roLead.id, 'claude')
    const advRun = repo2.beginDelegatedSpecialistRun({
      delegationId: advDel.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!advRun.ok) throw new Error(advRun.reason)
    completeRun(db2, sid2, advRun.run.id, 'codex')
    repo2.settleDelegatedSpecialistRun({
      delegationId: advDel.delegationId,
      status: 'completed',
      expectedSpecialistRunId: advRun.run.id,
      outcomeKind: 'done',
      resultSummary: 'Looks solid.',
    })
    const roResumed = repo2.beginDelegationResumeLeadRun({ delegationId: advDel.delegationId })
    expect(roResumed?.run.turnWriteAccess).toBe('read_only')
  })
})

describe('Delegation decision and delivery boundaries', () => {
  it.each([
    ['ask', 'full', 'ask'],
    ['full', 'ask', 'ask'],
    ['auto', 'full', 'auto'],
    ['full', 'auto', 'auto'],
    ['native', 'auto', 'ask'],
    ['auto', 'native', 'ask'],
    ['native', 'native', 'native'],
    ['full', 'full', 'full'],
  ] as const)(
    'keeps the parent %s and current %s permission bounds on both runs',
    async (parent, current, expected) => {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        leadPermissionMode: current,
      })
      const repo = db.conversationRepository
      const lead = beginLeadRun(db, sessionId, 'Check the source')
      db.drizzle.run(sql`UPDATE agent_runs SET permission_mode=${parent} WHERE id=${lead.id}`)
      const request = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: lead.id,
        rootUserMessageId: lead.userMessageId,
        nativeCallId: 'review',
        roleSlug: 'advisor',
        goal: 'Review',
        doneCriteria: 'Report',
      })
      if (!request.ok) throw new Error(request.code)
      completeRun(db, sessionId, lead.id, 'claude')
      const { delegationId } = request
      const run = repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!run.ok) throw new Error(run.reason)
      expect(run.run.permissionMode).toBe(expected)
      completeRun(db, sessionId, run.run.id, 'codex')
      repo.settleDelegatedSpecialistRun({
        delegationId,
        expectedSpecialistRunId: run.run.id,
        status: 'completed',
        outcomeKind: 'done',
      })
      expect(repo.beginDelegationResumeLeadRun({ delegationId })?.run.permissionMode).toBe(expected)
    },
  )

  it.each(['allow_session', 'disable_limit_and_allow'] as const)(
    'rejects %s before a stale decision can modify session grants',
    async (decision) => {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const lead = beginLeadRun(db, sessionId, 'Edit a report')
      const request = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: lead.id,
        rootUserMessageId: lead.userMessageId,
        nativeCallId: 'write',
        roleSlug: 'coder',
        goal: 'Edit the report',
        doneCriteria: 'Review changes',
      })
      if (!request.ok) throw new Error(request.code)
      completeRun(db, sessionId, lead.id, 'claude')
      const { delegationId } = request
      const waiting = repo.prepareDelegationApproval(delegationId, true)!
      const expectedPromptId = waiting.delegation.approvalPrompt!.promptId
      if (decision === 'disable_limit_and_allow') {
        db.drizzle.run(
          sql`UPDATE role_delegations SET approval_prompt_json=json_set(approval_prompt_json,'$.baseKind','limit_exceeded') WHERE id=${delegationId}`,
        )
      }
      db.drizzle.run(
        sql`UPDATE native_agent_contexts SET binding_generation=binding_generation+1 WHERE session_id=${sessionId} AND role_id='lead'`,
      )
      const outcome = repo.recordDelegationDecision({
        sessionId,
        delegationId,
        expectedPromptId,
        decision,
        isGitRepo: true,
      })
      expect(outcome.action).toBe('stale_cancelled')
      expect(db.sessionRepository.readDelegationPolicy(sessionId)).toMatchObject({
        autoApproveWriteGrants: [],
        delegationLimitDisabled: false,
      })
      expect(repo.getRoleDelegation(delegationId)?.declineCode).toBe('turn_superseded')
    },
  )

  it('rejects a staged role upgraded to write after the original read-only validation', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      leadPermissionMode: 'auto',
      extraRoles: [{ ...makeCoderRole(), capability: 'read_only', writeScope: null }],
    })
    const repo = db.conversationRepository
    const lead = beginLeadRun(db, sessionId, 'Check the documents')
    const session = db.sessionRepository.find(sessionId)!
    const expectedRole = session.settings.roles.find((r) => r.slug === 'coder')!
    const input = {
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      roleSlug: 'coder',
      goal: 'Summarize findings',
      doneCriteria: 'Cite evidence',
      expectedRole,
    }
    expect(repo.validateRoleDelegation(input)).toMatchObject({ ok: true, capability: 'read_only' })
    db.sessionRepository.saveSettings(sessionId, {
      lead: session.settings.lead,
      roles: session.settings.roles.map((r) =>
        r.id === expectedRole.id ? Object.assign({}, r, { capability: 'write' as const }) : r,
      ),
    })
    expect(repo.enqueueRoleDelegation({ ...input, nativeCallId: 'staged' })).toMatchObject({
      ok: false,
      code: 'turn_superseded',
    })
    expect(repo.listDelegationsForSession(sessionId)).toHaveLength(0)

    // Compatible read-only role edit (same id/agentId/read_only capability, bumped definitionRevision)
    // is admitted mid-turn using the newly saved role definition instead of failing with turn_superseded.
    const advisorRole = session.settings.roles.find((r) => r.slug === 'advisor')!
    const refreshed = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: refreshed.settings.lead,
      roles: refreshed.settings.roles.map((r) =>
        r.id === advisorRole.id
          ? Object.assign({}, r, { instructions: 'Updated read-only focus' })
          : r,
      ),
    })
    const latestAdvisor = db.sessionRepository
      .find(sessionId)!
      .settings.roles.find((r) => r.id === advisorRole.id)!
    expect(latestAdvisor.definitionRevision).toBeGreaterThan(advisorRole.definitionRevision)
    const compatibleEnqueued = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      roleSlug: 'advisor',
      goal: 'Check updated focus',
      doneCriteria: 'Return summary',
      expectedRole: advisorRole,
      nativeCallId: 'staged-compatible',
    })
    expect(compatibleEnqueued.ok).toBe(true)
    expect(repo.listDelegationsForSession(sessionId)).toMatchObject([
      {
        targetRoleId: advisorRole.id,
        targetRoleRevision: latestAdvisor.definitionRevision,
      },
    ])
  })

  it('reads full pending choices and resolves their original ordinal, not their clipped label', async () => {
    const { db, repo, sessionId, delegationId, specialistRunId } = await completedAttempt()
    const options = [0, 1, 2, 3].map((i) => ({ label: '选择'.repeat(58) + i }))
    repo.recordDelegationClarification({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'pending_user',
      question: '问题'.repeat(195),
      options,
    })
    const request = { sessionId, scope: 'delegation-clarification' as const, delegationId }
    expect(repo.readPage(request)).toMatchObject({
      clarification: { question: '问题'.repeat(195), options },
    })
    expect(repo.readPage({ ...request, sessionId: randomUUID() })).toMatchObject({
      clarification: null,
    })
    const answer = { sessionId, delegationId, resolvedBy: 'user' as const, optionIndex: 3 }
    expect(() => repo.resolveDelegationClarification({ ...answer, optionIndex: 4 })).toThrow(
      /invalid/,
    )
    expect(repo.resolveDelegationClarification(answer).delegation.clarification?.answer).toBe(
      options[3]!.label,
    )
    expect(repo.resolveDelegationClarification(answer).alreadyResolved).toBe(true)
    expect(repo.readPage(request)).toMatchObject({ clarification: null })
    expect(() => repo.resolveDelegationClarification({ ...answer, optionIndex: 2 })).toThrow(
      /differently/,
    )
    expect(db.conversationRepository.listExecutableDelegationCandidates().items).toHaveLength(1)
  })

  it('returns full untruncated resolved clarification and priorSpecialistRunIds only when includeResolved is true while preserving fail-closed pending_user default (R01, R02, R07)', async () => {
    const { db, repo, sessionId, delegationId, specialistRunId: run1Id } = await completedAttempt()
    const fullQuestion = '提问内容：'.concat('无命令行无法读取构建日志与trace'.repeat(20))
    const fullAnswer = '静默答复：'.concat('请停止定性并整理待下载路径清单交回'.repeat(30))
    expect(fullQuestion.length).toBeGreaterThan(300)
    expect(fullQuestion.length).toBeLessThanOrEqual(400)
    expect(fullAnswer.length).toBeGreaterThan(450)
    expect(fullAnswer.length).toBeLessThanOrEqual(600)

    repo.recordDelegationClarification({
      delegationId,
      expectedSpecialistRunId: run1Id,
      status: 'pending_lead',
      question: fullQuestion,
      options: [{ label: '选项 A', recommended: true }, { label: '选项 B' }],
    })

    // R01: default query (includeResolved omitted/false) MUST fail closed for pending_lead.
    expect(repo.readPage({ sessionId, scope: 'delegation-clarification', delegationId })).toEqual({
      scope: 'delegation-clarification',
      sessionId,
      delegationId,
      clarification: null,
    })

    // While still on Run #1 (pending_lead), includeResolved returns full question with NO duplicate priorSpecialistRunIds.
    const pendingPage = repo.readPage({
      sessionId,
      scope: 'delegation-clarification',
      delegationId,
      includeResolved: true,
    })
    expect(pendingPage).toEqual({
      scope: 'delegation-clarification',
      sessionId,
      delegationId,
      clarification: {
        status: 'pending_lead',
        question: fullQuestion,
        options: [{ label: '选项 A', recommended: true }, { label: '选项 B' }],
      },
    })

    // Silent Lead micro-turn runs on the same delegationId — MUST NOT appear in priorSpecialistRunIds!
    const leadMicro = repo.beginFanoutClarificationLeadRun({ delegationId })
    expect(leadMicro).toBeDefined()
    completeRun(
      db,
      sessionId,
      leadMicro!.run.id,
      leadMicro!.run.agentId,
      `<pact_lead_clarification>${fullAnswer}</pact_lead_clarification>`,
    )

    repo.resolveDelegationClarification({
      sessionId,
      delegationId,
      answer: fullAnswer,
      resolvedBy: 'lead',
    })

    // Start & complete Run #2 (post-clarification specialist attempt).
    const run2Started = repo.beginDelegatedSpecialistRun({
      delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    if (!run2Started.ok) throw new Error(run2Started.reason)
    const run2Id = run2Started.run.id
    completeRun(db, sessionId, run2Id, run2Started.run.agentId, 'Post-reply final report.')
    repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: run2Id,
      status: 'completed',
      outcomeKind: 'partial',
      outcomeReason: 'Awaiting downloaded traces',
      resultSummary: 'Post-reply final report.',
    })

    // R01: Default query STILL returns null after answer + completion.
    expect(repo.readPage({ sessionId, scope: 'delegation-clarification', delegationId })).toEqual({
      scope: 'delegation-clarification',
      sessionId,
      delegationId,
      clarification: null,
    })

    // R02: Mismatched sessionId fails closed even when includeResolved is true.
    expect(
      repo.readPage({
        sessionId: randomUUID(),
        scope: 'delegation-clarification',
        delegationId,
        includeResolved: true,
      }),
    ).toMatchObject({ clarification: null })

    // Insert an abandoned specialist run on the same delegationId — MUST be excluded from priorSpecialistRunIds.
    const abandonedRunId = randomUUID()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: abandonedRunId,
        sessionId,
        userMessageId: run2Started.run.userMessageId,
        agentId: run2Started.run.agentId,
        roleId: run2Started.run.roleId ?? BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleDisplayName: 'Advisor',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        contextMode: 'clean_brief',
        delegationId,
        runPurpose: 'delegated_specialist',
        status: 'interrupted',
        controlDisposition: 'abandoned',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt: '2026-12-06T12:00:01.000Z',
        updatedAt: '2026-12-06T12:00:02.000Z',
      })
      .run()

    // Verify SQLite uses partial index `agent_runs_delegation_idx` for the exact production prior-specialist lookup.
    const planRows = db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN ${priorSpecialistRunsQuery(sessionId, delegationId, run2Id)}`,
    )
    expect(planRows.some((row) => row.detail.includes('agent_runs_delegation_idx'))).toBe(true)
    expect(planRows.some((row) => /\bSCAN agent_runs\b/u.test(row.detail))).toBe(false)

    // includeResolved: true returns full untruncated question + answer + priorSpecialistRunIds=[run1Id] (excluding run2, Lead micro-turn, and abandoned runs).
    const resolvedPage = repo.readPage({
      sessionId,
      scope: 'delegation-clarification',
      delegationId,
      includeResolved: true,
    })
    expect(resolvedPage).toEqual({
      scope: 'delegation-clarification',
      sessionId,
      delegationId,
      clarification: {
        status: 'answered',
        question: fullQuestion,
        options: [{ label: '选项 A', recommended: true }, { label: '选项 B' }],
        answer: fullAnswer,
        resolvedBy: 'lead',
      },
      priorSpecialistRunIds: [run1Id],
    })

    // R02: Terminal row with stale pending_lead JSON must be suppressed (clarification: null, no priorSpecialistRunIds).
    db.drizzle
      .update(roleDelegations)
      .set({
        clarificationJson: JSON.stringify({ status: 'pending_lead', question: 'Stale question' }),
      })
      .where(eq(roleDelegations.id, delegationId))
      .run()
    expect(
      repo.readPage({
        sessionId,
        scope: 'delegation-clarification',
        delegationId,
        includeResolved: true,
      }),
    ).toEqual({
      scope: 'delegation-clarification',
      sessionId,
      delegationId,
      clarification: null,
    })
  })

  async function queuedBatch(size = 16, filePath?: string) {
    const { db, sessionId } = await openMemoryDb({
      filePath,
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
    })
    const repo = db.conversationRepository
    const lead = beginLeadRun(db, sessionId, 'Check documents')
    const ids = Array.from({ length: size }, (_, i) => {
      const request = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: lead.userMessageId,
        parentRunId: lead.id,
        nativeCallId: 'call' + i,
        roleSlug: 'advisor',
        goal: 'Check document ' + i,
        doneCriteria: 'Cite sources',
      })
      if (!request.ok) throw new Error(request.code)
      return request.delegationId
    })
    completeRun(db, sessionId, lead.id, 'claude')
    repo.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
    const affected: string[] = []
    const save = (instructions: string, stop = false, agentId: 'codex' | 'agy' = 'codex') => {
      const session = db.sessionRepository.find(sessionId)!
      return db.sessionRepository.saveSettings(
        sessionId,
        {
          lead: session.settings.lead,
          roles: session.settings.roles.map((role) => ({
            ...role,
            agentId,
            instructions,
            model: 'new-model',
            effort: 'high',
          })),
        },
        session.settingsRevision,
        stop ? session.settings.roles.map((r) => r.id) : [],
        (batchIds) => affected.splice(0, affected.length, ...batchIds),
      )
    }
    const start = (delegationId: string) =>
      repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
    const snapshots = () => db.drizzle.all(sql`SELECT revision FROM delegation_role_snapshots`)
    return { db, repo, sessionId, ids, save, start, snapshots, lead, affected }
  }

  async function triageFixture(size = 3) {
    const f = await queuedBatch(size)
    const { repo, db, sessionId, ids, start } = f
    const batch = repo.getRoleDelegation(ids[0]!)!.fanoutBatchId!
    const settle = (index: number) => {
      const delegationId = ids[index]!
      const worker = start(delegationId)
      if (!worker.ok) throw Error(worker.reason)
      completeRun(
        db,
        sessionId,
        worker.run.id,
        'codex',
        'Raw report ' + index,
        'settled',
        randomUUID(),
      )
      repo.settleDelegatedSpecialistRun({
        delegationId,
        expectedSpecialistRunId: worker.run.id,
        status: 'completed',
        outcomeKind: 'done',
      })
    }
    const snapshot = () => repo.triage.snapshot(sessionId, batch)!
    const begin = (i: number, at = Date.now()) => {
      const runId = randomUUID()
      const state = snapshot()
      const started = repo.triage.begin(
        { ...state, observed: { [ids[i]!]: 1 } },
        runId,
        state.settingsRevision,
        at,
      )
      return started ? runId : null
    }
    settle(0)
    return { ...f, batch, settle, snapshot, begin }
  }

  it.each(['failed', 'interrupted'] as const)(
    'keeps %s triage out of catalogs and linked diff metadata but bills Lead usage',
    async (ending) => {
      const { db, sessionId, repo, begin, ids } = await triageFixture()
      const sessions = db.sessionRepository
      const projectId = sessions.find(sessionId)!.projectId
      const runId = repo.getRoleDelegation(ids[0]!)!.specialistRunId!
      const changes = {
        id: randomUUID(),
        runId,
        sessionId,
        projectId,
        agentId: 'codex',
        state: 'ready',
        fileCount: 1,
        additions: 9,
        deletions: 2,
        undoUnavailableReason: null,
        createdAt: now,
        finalizedAt: now,
      }
      db.drizzle
        .update(agentRuns)
        .set({ workspaceChangesJson: JSON.stringify(changes) })
        .where(eq(agentRuns.id, runId))
        .run()
      const activity = () => [
        sessions.find(sessionId)?.activity,
        sessions.readPage(projectId).sessions[0]?.activity,
        sessions.readSessionPage({ projectId, scope: { kind: 'ungrouped' } }).sessions[0]?.activity,
      ]
      const before = activity()
      const id = begin(0)!
      repo.triage.finish(id, undefined, { inputTokens: 17 }, ending === 'failed')
      expect(repo.findRun(id)?.status).toBe(ending)
      expect(activity()).toEqual(before)
      expect(hydrateLinkedTargetStates(db.drizzle, [sessionId]).get(sessionId)).toMatchObject({
        latestRunStatus: 'completed',
        diffStats: { filesChanged: 1, additions: 9, deletions: 2 },
      })
      expect(repo.readSessionUsageSnapshot(sessionId).roleTotals[0]).toMatchObject({
        roleId: 'lead',
        inputTokens: 17,
        capability: 'write',
      })
    },
  )

  it('reads the visible answer and ordered oversized body parts without accepting delivery', async () => {
    const { db, repo, sessionId, ids } = await triageFixture()
    const caller = acceptTaskCaller(db, sessionId)
    const id = ids[0]!
    const worker = repo.getRoleDelegation(id)!.specialistRunId!
    const message = repo.findRun(worker)!.responseMessageId!
    const text = 'Long detailed report. '.repeat(32)
    db.drizzle.run(sql`UPDATE conversation_messages SET content=${text} WHERE id=${message}`)
    expect(repo.tasks.result(caller, sessionId, id)).toMatchObject({
      excerpt: text,
      truncated: false,
    })
    db.drizzle.run(sql`UPDATE conversation_messages SET content='' WHERE id=${message}`)
    const body = randomUUID()
    const second = '👍'.repeat(4200)
    const fullSealed = text + second
    const bodyHash = createHash('sha256').update(fullSealed).digest('hex')
    db.drizzle
      .run(sql`INSERT INTO conversation_body_inputs(id,session_id,client_message_id,owner_key,purpose,sealed,source_run_id,committed_message_id,hash,chars,parts,bytes,created_at,updated_at)
    VALUES(${body},${sessionId},${randomUUID()},'fixture','answer',1,${worker},${message},${bodyHash},${fullSealed.length},2,${Buffer.byteLength(fullSealed)},${now},${now})`)
    db.drizzle.run(
      sql`INSERT INTO conversation_body_parts(input_id,offset,text,end_bytes) VALUES(${body},${text.length},${second},${Buffer.byteLength(fullSealed)}),(${body},0,${text},${Buffer.byteLength(text)})`,
    )
    const result = repo.tasks.result(caller, sessionId, id)!
    const emojiPairsInFirstPage = Math.floor((4096 - text.length) / 2)
    expect(result.excerpt).toBe(text + '👍'.repeat(emojiPairsInFirstPage))
    expect(result.truncated).toBe(true)
    const page2 = repo.tasks.result(caller, sessionId, id, {
      section: 'full',
      offset: result.excerpt.length,
      resultRevision: result.resultRevision!,
    })!
    expect(page2.excerpt.startsWith('👍')).toBe(true)
    expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe('pending')
  })

  it('paginates 65 finished tasks with tie timestamps and multi-revisions without duplicates/skips and uses indexed EXPLAIN QUERY PLAN (M2b 11, N09)', async () => {
    const { db, repo, sessionId } = await triageFixture(1)
    const caller = acceptTaskCaller(db, sessionId)
    const parentRun = db.drizzle.get<{ id: string; userMessageId: string }>(
      sql`SELECT id, user_message_id userMessageId FROM agent_runs WHERE session_id=${sessionId} AND status='completed' AND role_id=${LEAD_ROLE_ID} LIMIT 1`,
    )
    const statuses = ['completed', 'failed', 'declined', 'cancelled'] as const
    const insertedIds: string[] = []
    for (let i = 0; i < 65; i++) {
      const id = randomUUID()
      insertedIds.push(id)
      const status = statuses[i % statuses.length]!
      // Force tie timestamps across groups of 5 rows to stress (created_at DESC, id DESC) keyset stability.
      const ts = `2026-12-20T10:${String(Math.floor(i / 5)).padStart(2, '0')}:00.000Z`
      db.drizzle.run(sql`
        INSERT INTO role_delegations(
          id, session_id, parent_run_id, root_user_message_id, turn_sequence_ordinal,
          target_role_id, target_role_slug, target_role_display_name, target_role_revision, target_agent_id,
          capability, role_persistence, turn_write_access, context_mode, goal, done_criteria,
          status, outcome_kind, native_call_id, created_at, updated_at
        ) VALUES(
          ${id}, ${sessionId}, ${parentRun.id}, ${parentRun.userMessageId}, ${100 + i},
          ${BUILTIN_ADVISOR_ROLE_ID}, 'advisor', 'Advisor', 1, 'claude',
          'read_only', 'ephemeral_cold', 'read_only', 'clean_brief',
          ${`Task #${i} ${'中文描述😀'.repeat(10)}`}, 'Done',
          ${status}, ${status === 'completed' ? 'done' : null}, ${`call-${i}`}, ${ts}, ${ts}
        )`)
      // Insert multiple historical revisions (1..3) so listResults must return ONLY revision 3 per taskId.
      for (let rev = 1; rev <= 3; rev++) {
        db.drizzle.run(sql`
          INSERT OR REPLACE INTO result_deliveries(
            session_id, task_id, origin_run_id, intent_revision, result_revision,
            lead_delivery_state, delivery_run_id, delivery_intent_revision
          ) VALUES(
            ${sessionId}, ${id}, ${parentRun.id}, 0, ${rev},
            ${rev === 3 ? 'pending' : 'accepted'}, ${rev === 3 ? null : parentRun.id},
            ${rev === 3 ? null : 0}
          )`)
      }
    }

    const seen = new Map<string, number>()
    let cursor: { createdAt: string; id: string } | undefined
    let pages = 0
    for (;;) {
      const page = repo.tasks.listResults(caller, sessionId, cursor)
      pages++
      expect(pages).toBeLessThanOrEqual(5)
      expect(page.results.length).toBeLessThanOrEqual(32)
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
        TASK_LIST_MAX_BYTES,
      )
      for (const item of page.results) {
        expect(seen.has(item.taskId)).toBe(false)
        seen.set(item.taskId, item.resultRevision)
      }
      expect(page.hasMore).toBe(Boolean(page.nextCursor))
      if (!page.hasMore) break
      cursor = page.nextCursor
    }
    for (const id of insertedIds) {
      expect(seen.get(id)).toBe(3)
    }

    // Verify EXPLAIN QUERY PLAN for the full 4-branch UNION ALL listResults query (with managed + reportSequence).
    const planBranches = statuses.map(
      (status) => sql`
        SELECT d.id taskId, d.created_at createdAt,
          (SELECT max(msg.sequence) FROM conversation_messages msg INDEXED BY conversation_messages_run_role_idx
            WHERE msg.run_id=d.specialist_run_id AND msg.session_id=d.session_id AND msg.role='assistant'
              AND msg.is_visible=1 AND msg.state='complete') IS NOT NULL hasReport
        FROM agent_runs caller
        CROSS JOIN role_delegations d INDEXED BY role_delegations_session_status_created_idx
        CROSS JOIN agent_runs p ON p.id=d.parent_run_id
        CROSS JOIN result_deliveries rd
          ON rd.task_id=d.id AND rd.session_id=d.session_id AND rd.origin_run_id=d.parent_run_id
          AND rd.result_revision=(SELECT max(v.result_revision) FROM result_deliveries v WHERE v.task_id=d.id)
        WHERE caller.id=${caller} AND d.session_id=caller.session_id AND p.session_id=d.session_id
          AND p.id<>caller.id AND p.status='completed'
          AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id=p.id)
          AND d.status=${status}`,
    )
    const planRows = db.drizzle.all<{ detail: string }>(sql`
      EXPLAIN QUERY PLAN
      ${sql.join(planBranches, sql` UNION ALL `)}
      ORDER BY createdAt DESC, taskId DESC
      LIMIT 33`)
    const planText = planRows.map((r) => r.detail).join('\n')
    expect(planText).toContain('role_delegations_session_status_created_idx')
    expect(planText).toContain('conversation_messages_run_role_idx')
    expect(planText).not.toContain('SCAN role_delegations')
    expect(planText).not.toContain('SCAN result_deliveries')
    expect(planText).not.toContain('SCAN conversation_messages')
  })

  it('maintains outcome_reason lifecycle, 0144 trigger accepted/unknown guard, and FanoutBatchProjection preview/reason parity (M3a 10, N01-N02)', async () => {
    const { db, repo, sessionId, ids } = await triageFixture(2)
    const firstId = ids[0]!
    const secondId = ids[1]!
    const firstDel = repo.getRoleDelegation(firstId)!
    const secondDel = repo.getRoleDelegation(secondId)!
    expect(firstDel.fanoutBatchId).toBeTruthy()

    // 1. Settle second member as completed + partial with outcomeReason -> projected in summary & FanoutBatchProjection.
    repo.settleDelegatedSpecialistRun({
      delegationId: secondId,
      expectedSpecialistRunId: secondDel.specialistRunId ?? undefined,
      status: 'completed',
      outcomeKind: 'partial',
      outcomeReason: 'Rate limit hit on staging endpoint',
      resultSummary: 'Partial audit complete',
    })
    const partialRec = repo.getRoleDelegation(secondId)!
    expect(partialRec.outcomeKind).toBe('partial')
    expect(partialRec.outcomeReason).toBe('Rate limit hit on staging endpoint')

    // Done sibling carries conclusionPreview from readAssistantSection, partial carries outcomeReason, and patch validates under P2P v3 schema.
    const patch = repo.metadataPatch(sessionId, { fanoutBatchId: firstDel.fanoutBatchId! })
    expect(conversationPatchSchema.parse(patch)).toBeTruthy()
    const m1 = patch.fanoutBatch?.members.find((m) => m.delegationId === firstId)
    const m2 = patch.fanoutBatch?.members.find((m) => m.delegationId === secondId)
    expect(m1?.outcomeKind).toBe('done')
    expect(m1?.conclusionPreview).toBeTruthy()
    expect(m1?.outcomeReason).toBeUndefined()
    expect(m2?.outcomeKind).toBe('partial')
    expect(m2?.outcomeReason).toBe('Rate limit hit on staging endpoint')
    expect(m2?.conclusionPreview).toBeUndefined()

    // 2. 0144 trigger: updating outcome_reason while pending advances result_revision cleanly.
    const beforeRev = repo.getResultDelivery(secondId)!.resultRevision
    expect(repo.getResultDelivery(secondId)?.leadDeliveryState).toBe('pending')
    db.drizzle.run(
      sql`UPDATE role_delegations SET outcome_reason='Refined pending reason' WHERE id=${secondId}`,
    )
    const afterPending = repo.getResultDelivery(secondId)!
    expect(afterPending.resultRevision).toBe(beforeRev + 1)
    expect(afterPending.leadDeliveryState).toBe('pending')

    // 3. 0144 trigger guard: updating outcome_reason when accepted or unknown MUST NOT reset delivery back to pending.
    for (const lockedState of ['accepted', 'unknown'] as const) {
      const targetId = lockedState === 'accepted' ? firstId : secondId
      const current = repo.getResultDelivery(targetId)!
      const ownerRunId = repo.getRoleDelegation(targetId)!.parentRunId
      db.drizzle.run(sql`
        UPDATE result_deliveries
        SET lead_delivery_state=${lockedState}, delivery_run_id=${ownerRunId}, delivery_intent_revision=0
        WHERE task_id=${targetId} AND result_revision=${current.resultRevision}`)
      db.drizzle.run(
        sql`UPDATE role_delegations SET outcome_reason=${`Post-${lockedState} note`} WHERE id=${targetId}`,
      )
      const afterLocked = repo.getResultDelivery(targetId)!
      expect(afterLocked.resultRevision).toBe(current.resultRevision)
      expect(afterLocked.leadDeliveryState).toBe(lockedState)
    }

    // 4. Reopening via parkQuestionTx (recordDelegationClarification) clears outcome_reason to NULL; re-settling as done leaves outcome_reason NULL.
    db.drizzle.run(
      sql`UPDATE role_delegations SET status='running', outcome_kind='partial', outcome_reason='Stale before park' WHERE id=${secondId}`,
    )
    repo.recordDelegationClarification({
      delegationId: secondId,
      expectedSpecialistRunId: secondDel.specialistRunId!,
      question: 'Which region?',
      status: 'pending_user',
    })
    const reopenedRow = db.drizzle
      .select({ reason: roleDelegations.outcomeReason })
      .from(roleDelegations)
      .where(eq(roleDelegations.id, secondId))
      .get()
    expect(reopenedRow?.reason).toBeNull()
    repo.settleDelegatedSpecialistRun({
      delegationId: secondId,
      expectedSpecialistRunId: secondDel.specialistRunId ?? undefined,
      status: 'completed',
      outcomeKind: 'done',
      outcomeReason: 'Should be stripped for done',
      resultSummary: 'Now done',
    })
    expect(repo.getRoleDelegation(secondId)?.outcomeReason).toBeUndefined()
  })

  it('supports 3-set partial-batch claim, out-of-order report history (N14), scoped triage notes (N16), subset Retry, empty-tail cancellation, and targeted acceptedCount refresh (M5b 17-24, 28-29, N03, N04)', async () => {
    const { db, repo, sessionId, ids, batch, settle, begin } = await triageFixture(3)
    const id1 = ids[0]!
    const id2 = ids[1]!
    const id3 = ids[2]!

    // Settle ordinal 3 FIRST while ordinals 1 & 2 are still running (out-of-order arrival).
    settle(2)
    const del3Delivery = repo.getResultDelivery(id3)!
    expect(del3Delivery.leadDeliveryState).toBe('pending')

    // Record a waiting triage note covering ordinal 1+2 (not ordinal 3) to verify N16 scoped claim.
    // Note: triageFixture(3) already settled id1 (index 0) and left id2 (index 1) + id3 (index 2) running.
    // Verify initial states and explicitly run early partial claim on ONLY id3 (ordinal 3).
    const triageAttempt = begin(0)
    if (triageAttempt) {
      repo.triage.finish(triageAttempt, { action: 'wait', summary: 'Checked #1 only' }, {}, true)
    }

    // Claim L1 for ONLY id3 (ordinal 3) via deliveryResults while id2 is still running.
    const l1 = repo.beginDelegationResumeLeadRun({
      delegationId: id3,
      deliveryResults: [{ taskId: id3, resultRevision: del3Delivery.resultRevision }],
      activeReaderIds: [repo.getRoleDelegation(id2)!.specialistRunId!],
    })
    expect(l1).toBeDefined()
    expect(l1?.run.fanoutBatchId).toBeUndefined()
    expect(l1?.synthesisFanoutBatchId).toBe(batch)
    expect(l1?.batchProgress?.totalCount).toBe(3)
    expect(l1?.batchProgress?.deliveredNow).toEqual([id3])
    expect(l1?.batchProgress?.stillRunning).toHaveLength(1)
    // Before native accepted, acceptedCount must stay 0 (never fake with resumeClaimedAt!).
    expect(repo.metadataPatch(sessionId, { fanoutBatchId: batch }).fanoutBatch?.acceptedCount).toBe(
      0,
    )

    // Accept L1 dispatch -> acceptedCount immediately becomes 1 and completes L1.
    const l1Exec = randomUUID()
    const l1Native = randomUUID()
    repo.recordExecutor(l1!.run.id, l1Exec)
    const acceptPatch = repo.recordDispatch(l1!.run.id, 'accepted', l1Native, l1Exec)
    expect(acceptPatch.fanoutBatch?.batchId).toBe(batch)
    expect(acceptPatch.fanoutBatch?.acceptedCount).toBe(1)
    repo.applyEvent(sessionId, l1!.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: l1!.run.id,
      outcome: 'completed',
    })
    repo.settleKnownNativeEnding(l1!.run.id)
    repo.recordNativeEffects(l1!.run.id, 'settled')

    // Now settle id2 (ordinal 2). Claim L2 for remaining settled members (id1 + id2, NOT already-accepted id3!).
    settle(1)
    const l2 = repo.beginDelegationResumeLeadRun({ delegationId: id1 })
    expect(l2).toBeDefined()
    expect(l2?.batchProgress?.alreadyDeliveredCount).toBe(1)
    expect(l2?.batchProgress?.deliveredNow).toEqual([id1, id2])

    // N14: L2 (ordinals 1 & 2) MUST be able to read ordinal 3's earlier accepted report via BOTH previousReports and readSourceRows pagination!
    const id3SpecRunId = repo.getRoleDelegation(id3)!.specialistRunId!
    const id3Msg = db.drizzle
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        sql`${conversationMessages.runId}=${id3SpecRunId} AND ${conversationMessages.role}='assistant'`,
      )
      .get()!
    expect(
      repo.readRunSources(l2!.run.id, 0).items.some((item) => item.messageId === id3Msg.id),
    ).toBe(true)

    // Subset failure on L2 + exact Retry (keeping { sessionId, delegationId } unchanged) + N04 deliveryBatchId capture before clear:
    const reverted = repo.revertUnstartedDelegationResumeLeadRun({
      sessionId,
      delegationId: id1,
      runId: l2!.run.id,
      reason: 'Transient L2 start error',
    })
    expect(reverted.reverted).toBe(true)
    expect(reverted.patch?.fanoutBatch?.batchId).toBe(batch)
    repo.pausePlanOnDelegationResumeFailure({
      delegationId: id1,
      reason: 'Transient L2 start error',
    })
    const retried = repo.retryDelegationResume({ sessionId, delegationId: id1 })
    expect(retried.action).toBe('retried')
    expect(repo.getResultDelivery(id3)?.leadDeliveryState).toBe('accepted')
    expect(repo.getResultDelivery(id1)?.leadDeliveryState).toBe('pending')

    // Empty-tail cancellation guard (20): in a 2-member batch where member 0 is already accepted and member 1 is cancelled, no empty Lead starts.
    const emptyTail = await triageFixture(2)
    const t0Delivery = emptyTail.repo.getResultDelivery(emptyTail.ids[0]!)!
    const t0Lead = emptyTail.repo.beginDelegationResumeLeadRun({
      delegationId: emptyTail.ids[0]!,
      deliveryResults: [{ taskId: emptyTail.ids[0]!, resultRevision: t0Delivery.resultRevision }],
      activeReaderIds: [emptyTail.repo.getRoleDelegation(emptyTail.ids[1]!)!.specialistRunId!],
    })!
    const t0Exec = randomUUID()
    emptyTail.repo.recordExecutor(t0Lead.run.id, t0Exec)
    emptyTail.repo.recordDispatch(t0Lead.run.id, 'accepted', randomUUID(), t0Exec)
    emptyTail.repo.settleDelegatedSpecialistRun({
      delegationId: emptyTail.ids[1]!,
      status: 'cancelled',
      declineCode: 'user_stopped',
    })
    expect(
      emptyTail.repo.beginDelegationResumeLeadRun({ delegationId: emptyTail.ids[1]! }),
    ).toBeUndefined()
  })

  it('normalizes omitted deliveryMode to with_batch for nativeCallId idempotency, rejects deliveryMode mutation conflict, and rejects on_result for write roles (M5c)', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      extraRoles: [
        {
          id: randomUUID(),
          slug: 'builder',
          displayName: 'Builder',
          isBuiltin: false,
          specialty: 'Code implementation',
          agentId: 'codex',
          capability: 'write',
          instructions: 'Edit files safely.',
          model: null,
          effort: null,
          position: 1,
        },
      ],
    })
    const lead = beginLeadRun(db, sessionId, 'Delegate with deliveryMode')
    const callId = 'call-delivery-mode-idempotency'
    const first = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      nativeCallId: callId,
      roleSlug: 'advisor',
      goal: 'Check schema',
      doneCriteria: 'Return findings',
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw Error(first.code)

    // Explicit 'with_batch' under the same nativeCallId is idempotency-equivalent to omitted deliveryMode.
    const sameDefault = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      nativeCallId: callId,
      roleSlug: 'advisor',
      goal: 'Check schema',
      doneCriteria: 'Return findings',
      deliveryMode: 'with_batch',
    })
    expect(sameDefault.ok).toBe(true)
    if (!sameDefault.ok) throw Error(sameDefault.code)
    expect(sameDefault.delegationId).toBe(first.delegationId)

    // Mutating deliveryMode to 'on_result' under the same nativeCallId MUST reject.
    const mutated = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      nativeCallId: callId,
      roleSlug: 'advisor',
      goal: 'Check schema',
      doneCriteria: 'Return findings',
      deliveryMode: 'on_result',
    })
    expect(mutated.ok).toBe(false)

    // Valid 'on_result' on ordinary read-only delegation succeeds and persists delivery_mode = 'on_result'.
    const onResult = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      nativeCallId: 'call-on-result-ok',
      roleSlug: 'advisor',
      goal: 'Gate check',
      doneCriteria: 'Return gate verdict',
      deliveryMode: 'on_result',
    })
    expect(onResult.ok).toBe(true)
    if (!onResult.ok) throw Error(onResult.code)
    const storedMode = db.drizzle
      .select({ mode: roleDelegations.deliveryMode })
      .from(roleDelegations)
      .where(eq(roleDelegations.id, onResult.delegationId))
      .get()
    expect(storedMode?.mode).toBe('on_result')

    // 'on_result' on a write role MUST be rejected.
    const writeOnResult = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      nativeCallId: 'call-write-on-result-bad',
      roleSlug: 'builder',
      goal: 'Edit code',
      doneCriteria: 'Pass tests',
      deliveryMode: 'on_result',
    })
    expect(writeOnResult.ok).toBe(false)
  })

  it('keeps unresolved analytical work in durable archive and quit checks', async () => {
    const { repo, sessionId, begin, settle } = await triageFixture(2)
    const id = begin(0)!
    settle(1)
    repo.cancelDelegationsForStop(sessionId, { scope: 'session' })
    const scope = { kind: 'session' as const, sessionId }
    expect(repo.archives.hasNativeWork(scope)).toBe(true)
    expect(repo.nativeQuitUnsettled([]).sessionIds).toContain(sessionId)
    expect(repo.nativeQuitUnsettled([sessionId]).count).toBe(0)
    repo.triage.finish(id, undefined, {}, false)
    expect(repo.archives.hasNativeWork(scope)).toBe(false)
    expect(repo.nativeQuitUnsettled([]).count).toBe(0)
  })

  it.each(['cancel_redundant', 'escalate_to_lead'] as const)(
    'rejects invented %s evidence without advancing delivery',
    async (action) => {
      const { repo, ids, begin } = await triageFixture()
      const id = begin(0)!
      const proposal = { summary: 'Not observed', evidenceIds: [randomUUID()] }
      const result = repo.triage.finish(
        id,
        action === 'cancel_redundant'
          ? { ...proposal, action, targetIds: [ids[1]!] }
          : { ...proposal, action },
        {},
        true,
      )
      expect(result).toMatchObject({ phase: 'failed', decision: undefined })
      expect(repo.getResultDelivery(ids[0]!)).toMatchObject({
        triagedRevision: 0,
        leadDeliveryState: 'pending',
      })
    },
  )

  it('skips an earlier ineligible batch and rolls back the user and claims on prompt rejection', async () => {
    const { repo, sessionId, db, ids, settle } = await triageFixture(4)
    settle(2)
    settle(3)
    const first = '00000000-0000-4000-8000-000000000001',
      second = '00000000-0000-4000-8000-000000000002'
    for (const [i, id] of ids.entries())
      db.drizzle
        .update(roleDelegations)
        .set({ fanoutBatchId: i < 2 ? first : second })
        .where(eq(roleDelegations.id, id))
        .run()
    expect(repo.triage.ready(sessionId)?.batchId).toBe(second)
    const before = repo.read(sessionId)
    expect(() =>
      beginLeadRun(db, sessionId, 'Over budget', {
        expectedCommentsRevision: before.commentsRevision,
        includeReadyResults: true,
        assertReadyResultsFit: (_run, _batch, _superseded, reports) => {
          if (reports.length === 2) throw Error('Rejected carried reports')
        },
      }),
    ).toThrow('Rejected carried reports')
    expect(repo.read(sessionId).messages).toEqual(before.messages)
    expect(repo.triage.ready(sessionId)?.batchId).toBe(second)
    for (const id of ids.slice(2))
      expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe('pending')
  })

  it.each(['not_dispatched', 'settled'] as const)(
    'releases pre-dispatch user_stopped claims with %s proof',
    async (nativeEffectsState) => {
      const { repo, db, sessionId, ids, settle } = await triageFixture(2)
      settle(1)
      const user = beginLeadRun(db, sessionId, 'Combine results', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        includeReadyResults: true,
      })
      db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          failureKind: 'user_stopped',
          nativeEffectsState,
          nativeEffectsReason: 'native_turn_not_started',
        })
        .where(eq(agentRuns.id, user.id))
        .run()
      for (const id of ids)
        expect(repo.getResultDelivery(id)).toMatchObject({
          leadDeliveryState: 'pending',
          deliveryRunId: null,
        })
    },
  )

  it('uses frozen settings and cursor on escalation and releases an unsent wake only to synthesis', async () => {
    const { repo, db, sessionId, batch, begin, ids, snapshot, settle, lead } =
      await triageFixture(2)
    const id = begin(0)!
    const proposal = {
      action: 'escalate_to_lead' as const,
      summary: 'Problem',
      evidenceIds: [ids[0]!],
    }
    repo.triage.finish(id, proposal, {}, true)
    const settingsRevision = snapshot().settingsRevision
    db.drizzle.run(
      sql`UPDATE session_settings_revisions SET lead_model='updated-model',lead_effort='medium' WHERE session_id=${sessionId} AND revision=${settingsRevision}`,
    )
    const source = await repo.readCollaborationSource(
      sessionId,
      lead.userMessageId,
      new AbortController().signal,
    )
    const cursor = repo.handoffRange(sessionId, 'claude', 'lead').afterSequence
    const prepared = {
      settingsRevision,
      agentId: 'claude' as const,
      sourceRefs: [
        { id: source.messageId, revision: source.contentRevision, digest: source.digest },
      ],
      writeReserved: true,
    }
    expect(
      repo.triage.escalate(sessionId, batch, id, { ...prepared, agentId: 'codex' }),
    ).toBeUndefined()
    const wake = repo.triage.escalate(sessionId, batch, id, prepared)!
    expect(wake).toMatchObject({
      model: 'updated-model',
      effort: 'medium',
      turnWriteAccess: 'write',
    })
    expect(
      db.drizzle.select().from(agentRuns).where(eq(agentRuns.id, wake.id)).get()
        ?.handoffCursorSequence,
    ).toBe(cursor)
    expect(
      (await repo.readRunHandoff(wake.id, new AbortController().signal)).map((b) => b.messageId),
    ).toEqual([source.messageId])
    repo.failRun(wake.id, 'runtime_incompatible', 'No dispatch', false)
    expect(snapshot().attempts[0]).toMatchObject({ phase: 'waiting', leadRunId: null })
    expect(repo.triage.escalate(sessionId, batch, id, prepared)).toBeUndefined()
    settle(1)
    const final = repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })!
    expect(repo.triage.notes(final.run.id)).toEqual([proposal])
  })

  it('limits a 16-member batch to two spaced attempts, accounts usage, and fences replay', async () => {
    const { repo, sessionId, settle, begin, snapshot, ids, batch } = await triageFixture(16)
    const startedAt = Date.now()
    const id = begin(0, startedAt)!
    expect(id).toBeTruthy()
    expect(begin(0, startedAt)).toBeNull()
    expect(
      repo.metadataPatch(sessionId, { fanoutBatchId: batch }).fanoutBatch?.incrementalTriage,
    ).toEqual({ phase: 'analyzing', arrivedCount: 1, totalCount: 16 })
    const wait = { action: 'wait', summary: 'More context needed' } as const
    expect(repo.triage.finish(id, wait, { inputTokens: 12, outputTokens: 4 }, true)?.phase).toBe(
      'waiting',
    )
    expect(repo.triage.finish(id, wait, {}, true)).toBeUndefined()
    expect(repo.findRun(id)).toMatchObject({
      runPurpose: 'incremental_triage',
      usage: { inputTokens: 12, outputTokens: 4 },
    })
    expect(repo.ownsNativeControl(id)).toBe(false)
    expect(
      repo.readSessionUsageSnapshot(sessionId).roleTotals.find((role) => role.roleId === 'lead'),
    ).toMatchObject({ inputTokens: 12, outputTokens: 4 })
    settle(1)
    expect(begin(1, startedAt + 2999)).toBeNull()
    const second = begin(1, startedAt + 3000)!
    expect(repo.triage.finish(second, wait, {}, true)?.phase).toBe('waiting')
    settle(2)
    expect(begin(2, startedAt + 90000)).toBeNull()
    expect(snapshot().attempts).toHaveLength(2)
    expect(repo.getResultDelivery(ids[2]!)).toMatchObject({
      triagedRevision: 0,
      leadDeliveryState: 'pending',
    })
  })

  it.each([
    'same',
    'project numbers',
    'two identical',
    'multi target',
    'other',
    'explicit',
    'started',
    'wrong batch',
    'mixed',
    'approval',
    'stopped',
  ] as const)('guards automatic cancellation: %s', async (kind) => {
    const { repo, db, sessionId, lead, ids, begin, start } = await triageFixture(3)
    const target = ids[1]!,
      evidence = ids[0]!
    if (kind !== 'other')
      db.drizzle
        .update(roleDelegations)
        .set({ goal: 'Check document 0' })
        .where(eq(roleDelegations.id, target))
        .run()
    if (kind === 'project numbers' || kind === 'multi target')
      db.drizzle.run(
        sql`UPDATE conversation_messages SET content=${kind === 'multi target' ? 'Run 2 checks' : 'Check PR #42 v2'} WHERE id=${lead.userMessageId}`,
      )
    if (kind === 'two identical')
      db.drizzle.run(
        sql`UPDATE conversation_messages SET content='Run two identical checks' WHERE id=${lead.userMessageId}`,
      )
    if (kind === 'explicit')
      db.drizzle.run(
        sql`UPDATE conversation_messages SET content='Please include @advisor' WHERE id=${lead.userMessageId}`,
      )
    if (kind === 'started') start(target)
    if (kind === 'approval')
      db.drizzle
        .update(roleDelegations)
        .set({ status: 'awaiting_approval' })
        .where(eq(roleDelegations.id, target))
        .run()
    const id = begin(0)!
    if (kind === 'stopped') repo.triage.stop(sessionId)
    const initial = repo.getRoleDelegation(target)?.status
    const proposal = {
      action: 'cancel_redundant' as const,
      summary: 'Same check',
      targetIds:
        kind === 'wrong batch' ? [randomUUID()] : kind === 'mixed' ? [target, ids[2]!] : [target],
      evidenceIds: [evidence],
    }
    const result = repo.triage.finish(id, proposal, {}, true)
    // Different native calls can be intentional even when their text matches exactly.
    expect(repo.getResultDelivery(target)).toBeUndefined()
    expect(result?.decision?.action).toBe(kind === 'stopped' ? undefined : 'escalate_to_lead')
    expect(repo.getRoleDelegation(target)?.status).toBe(initial)
    expect(repo.getResultDelivery(evidence)?.leadDeliveryState).toBe('pending')
  })
  it('rejects expired control and does not retry a malformed decision', async () => {
    const { repo, ids, begin, snapshot } = await triageFixture()
    const id = begin(0, Date.now() - 30001)!
    expect(
      repo.triage.finish(
        id,
        { action: 'escalate_to_lead', summary: 'Expired', evidenceIds: [ids[0]!] },
        {},
        true,
      )?.phase,
    ).toBe('failed')
    expect(snapshot().deliveries[0]?.triagedRevision).toBe(0)
    const other = await triageFixture(3)
    const bad = other.begin(0)!
    expect(other.repo.triage.finish(bad, undefined, {}, true)?.phase).toBe('failed')
    // M4 (14): same (taskId, resultRevision) set after failed attempt MUST NOT retry.
    expect(other.begin(0, Date.now() + 5000)).toBeNull()
    // M4 (15): settling a new member changes the observed set -> allowed to use remaining attempt budget.
    other.settle(1)
    const retryAfterNewMember = other.begin(1, Date.now() + 5000)
    expect(retryAfterNewMember).toBeTruthy()
    expect(
      other.repo.triage.finish(
        retryAfterNewMember!,
        { action: 'wait', summary: 'First two checked' },
        {},
        true,
      )?.phase,
    ).toBe('waiting')
    expect(other.snapshot().deliveries.every((d) => d.leadDeliveryState === 'pending')).toBe(true)

    // M4 (N12): triageProjection skips failed attempts (so only attempt 1's observed member counts)
    // and hides stale waiting summary when that observed member gets a newer result_revision at the same arrivedCount.
    const batchBefore = other.repo.metadataPatch(other.sessionId, {
      fanoutBatchId: other.batch,
    }).fanoutBatch
    expect(batchBefore?.incrementalTriage).toMatchObject({
      phase: 'waiting',
      arrivedCount: 1,
      summary: 'First two checked',
    })
    other.db.drizzle.run(
      sql`UPDATE role_delegations SET result_summary='Revised summary after reopen' WHERE id=${other.ids[1]!}`,
    )
    const batchAfterBump = other.repo.metadataPatch(other.sessionId, {
      fanoutBatchId: other.batch,
    }).fanoutBatch
    expect(batchAfterBump?.incrementalTriage).toBeUndefined()

    // Cumulative observed + incremental newObserved triage check (after first success, second attempt observes A+B while advancing only B).
    const t = await triageFixture(3)
    const [t0, t1] = t.ids
    if (!t0 || !t1) throw new Error('expected triage ids')
    const nowMs = Date.now()
    const firstId = randomUUID()
    const snap1 = t.snapshot()
    const obs1 = { [t0]: 1 }
    expect(
      t.repo.triage.begin({ ...snap1, observed: obs1, newObserved: obs1 }, firstId, 1, nowMs),
    ).toBe(true)
    expect(
      t.repo.triage.finish(firstId, { action: 'wait', summary: 'First ok' }, {}, true)?.phase,
    ).toBe('waiting')
    expect(t.repo.getResultDelivery(t0)?.triagedRevision).toBe(1)
    t.settle(1)
    const secondId = randomUUID()
    const snap2 = t.snapshot()
    const cumulativeObs2 = { [t0]: 1, [t1]: 1 }
    const newObs2 = { [t1]: 1 }
    expect(
      t.repo.triage.begin(
        { ...snap2, observed: cumulativeObs2, newObserved: newObs2 },
        secondId,
        1,
        nowMs + 5000,
      ),
    ).toBe(true)
    expect(
      t.repo.triage.finish(secondId, { action: 'wait', summary: 'Both checked' }, {}, true)?.phase,
    ).toBe('waiting')
    expect(t.repo.getResultDelivery(t0)?.triagedRevision).toBe(1)
    expect(t.repo.getResultDelivery(t1)?.triagedRevision).toBe(1)
    expect(
      t.repo.metadataPatch(t.sessionId, { fanoutBatchId: t.batch }).fanoutBatch?.incrementalTriage,
    ).toMatchObject({ phase: 'waiting', arrivedCount: 2, summary: 'Both checked' })
  })

  it('keeps an interrupted analysis out of the transcript and never retries it on restart', async () => {
    const { repo, sessionId, begin, ids, snapshot } = await triageFixture()
    const id = begin(0)!
    repo.triage.recover()
    repo.triage.recover()
    expect(snapshot().attempts[0]?.phase).toBe('invalidated')
    expect(repo.read(sessionId).runs.map((r) => r.id)).not.toContain(id)
    expect(repo.getResultDelivery(ids[0]!)?.leadDeliveryState).toBe('pending')
    expect(repo.triage.finish(id, { action: 'wait', summary: 'late' }, {}, true)).toBeUndefined()
  })

  it('coalesces a pending escalation into the final raw reports before another wake', async () => {
    const { repo, ids, batch, settle, sessionId, begin } = await triageFixture(2)
    const id = begin(0)!
    const escalation = {
      action: 'escalate_to_lead' as const,
      summary: 'Blocking finding',
      evidenceIds: [ids[0]!],
    }
    expect(repo.triage.finish(id, escalation, {}, true)?.phase).toBe('escalated')
    settle(1)
    expect(
      repo.triage.escalate(sessionId, batch, id, {
        agentId: 'claude',
        settingsRevision: 1,
        sourceRefs: [],
        writeReserved: false,
      }),
    ).toBeUndefined()
    const final = repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })
    if (!final) throw Error('No final synthesis')
    expect(repo.triage.notes(final.run.id)).toEqual([escalation])
    expect(final.batchDelegations).toHaveLength(2)
  })

  it.each(['not_dispatched', 'unknown'] as const)(
    'recovers carried reports from %s without blind replay',
    async (effects) => {
      const { db, sessionId, repo, settle, ids } = await triageFixture(2)
      settle(1)
      const user = beginLeadRun(db, sessionId, 'Combine reports', {
        includeReadyResults: true,
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      db.drizzle
        .update(agentRuns)
        .set({ status: 'failed', nativeEffectsState: effects })
        .where(eq(agentRuns.id, user.id))
        .run()
      for (const id of ids) {
        expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe(
          effects === 'unknown' ? 'unknown' : 'pending',
        )
        expect(repo.getRoleDelegation(id)?.resumeClaimedAt === null).toBe(
          effects === 'not_dispatched',
        )
      }
      expect(!!repo.triage.ready(sessionId)).toBe(effects === 'not_dispatched')
    },
  )
  it('preserves fresh user authority when carrying older reports', async () => {
    const { db, sessionId, repo, settle } = await triageFixture(2)
    settle(1)
    const user = beginLeadRun(db, sessionId, 'Check a different source', {
      includeReadyResults: true,
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    const d = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: user.userMessageId,
      parentRunId: user.id,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Check another',
      doneCriteria: 'Report',
    })
    if (!d.ok) throw Error(d.code)
    expect(
      db.drizzle
        .select({ revision: roleDelegations.intentRevision })
        .from(roleDelegations)
        .where(eq(roleDelegations.id, d.delegationId))
        .get()?.revision,
    ).toBe(2)
  })
  it.each(['foreground', 'stop', 'accepted', 'uncertain'] as const)(
    'preserves ordinary late dispatch evidence: %s',
    async (kind) => {
      const { db, sessionId, repo, settle, ids } = await triageFixture(2)
      settle(1)
      const user = beginLeadRun(db, sessionId, 'Deliver', {
        includeReadyResults: true,
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const possible = kind === 'accepted' || kind === 'uncertain'
      db.drizzle.run(
        sql`UPDATE agent_runs SET native_effects_state='pending', dispatch_phase=${possible ? 'possibly_sent' : 'not_sent'} WHERE id=${user.id}`,
      )
      db.drizzle.run(
        sql`UPDATE agent_runs SET status='interrupted',failure_kind='user_stopped' WHERE id=${user.id}`,
      )
      if (kind !== 'foreground') repo.cancelDelegationsForStop(sessionId, { scope: 'session' })
      expect(repo.getResultDelivery(ids[0]!)).toMatchObject({
        deliveryRunId: user.id,
        leadDeliveryState: 'unknown',
      })
      if (!possible)
        db.drizzle.run(
          sql`UPDATE agent_runs SET native_effects_state='not_dispatched',native_effects_reason='stopped_before_native_dispatch' WHERE id=${user.id}`,
        )
      if (kind === 'accepted')
        db.drizzle.run(sql`UPDATE agent_runs SET dispatch_phase='accepted' WHERE id=${user.id}`)
      for (const id of ids)
        expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe(
          { foreground: 'pending', stop: 'superseded', accepted: 'accepted', uncertain: 'unknown' }[
            kind
          ],
        )
    },
  )
  it.each([
    'foreground',
    'stop first',
    'stop last',
    'archive first',
    'archive last',
    'unknown',
  ] as const)(
    'reconciles ordinary delivery after possibly_sent and rejection: %s',
    async (kind) => {
      const { db, sessionId, repo, settle, ids } = await triageFixture(2)
      settle(1)
      const user = beginLeadRun(db, sessionId, 'Deliver', {
        includeReadyResults: true,
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const revoke = () =>
        repo.cancelDelegationsForStop(sessionId, {
          scope: 'session',
          ...(kind.startsWith('archive') ? { reason: 'workspace_archived' as const } : {}),
        })
      db.drizzle.run(
        sql`UPDATE agent_runs SET dispatch_phase='possibly_sent',native_effects_state='pending' WHERE id=${user.id}`,
      )
      expect(repo.getResultDelivery(ids[0]!)?.leadDeliveryState).toBe('unknown')
      if (kind.endsWith('first')) revoke()
      db.drizzle.run(
        sql`UPDATE agent_runs SET status='failed',dispatch_phase='rejected',failure_kind=${kind === 'unknown' ? 'unknown_delivery' : 'user_stopped'},native_effects_state='settled',native_effects_reason='native_turn_not_started' WHERE id=${user.id}`,
      )
      if (kind.endsWith('last')) revoke()
      for (const id of ids)
        expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe(
          kind === 'foreground' ? 'pending' : kind === 'unknown' ? 'unknown' : 'superseded',
        )
      expect(Boolean(repo.triage.ready(sessionId))).toBe(kind === 'foreground')
    },
  )
  it('counts only observed arrivals and retires escalation on settings drift', async () => {
    const { db, sessionId, repo, begin, settle, ids, batch, save, snapshot } =
      await triageFixture(4)
    const id = begin(0)!
    settle(1)
    repo.triage.finish(
      id,
      { action: 'escalate_to_lead', summary: 'Problem', evidenceIds: [ids[0]!] },
      {},
      true,
    )
    expect(
      repo.metadataPatch(sessionId, { fanoutBatchId: batch }).fanoutBatch?.incrementalTriage
        ?.arrivedCount,
    ).toBe(1)
    const revision = snapshot().settingsRevision
    save('Changed role')
    expect(
      repo.triage.escalate(sessionId, batch, id, {
        settingsRevision: revision,
        agentId: 'claude',
        sourceRefs: [],
        writeReserved: false,
      }),
    ).toBeUndefined()
    expect(db.drizzle.get(sql`SELECT phase FROM incremental_triages WHERE id=${id}`)).toEqual({
      phase: 'invalidated',
    })
  })
  it('atomically carries ready reports on the winning user Lead and acknowledges only at native acceptance', async () => {
    const { db, sessionId, repo, settle, ids } = await triageFixture(2)
    settle(1)
    expect(repo.triage.ready(sessionId)).toBeDefined()
    let carried = 0
    const user = beginLeadRun(db, sessionId, 'Now what?', {
      includeReadyResults: true,
      assertReadyResultsFit: (_run, _batch, _superseded, reports) => {
        carried = reports.length
      },
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    expect(carried).toBe(2)
    for (const id of ids)
      expect(repo.getResultDelivery(id)).toMatchObject({
        deliveryRunId: user.id,
        leadDeliveryState: 'claimed',
      })
    expect(repo.triage.ready(sessionId)).toBeUndefined()
    completeRun(db, sessionId, user.id, 'claude')
    for (const id of ids) expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe('accepted')
    expect(repo.hasPendingDelegationForSession(sessionId)).toBe(false)
  })

  it('admits delegated readers beside an ordinary Lead in either order but rejects a second Lead', async () => {
    const { db, repo, sessionId, ids, lead, start } = await queuedBatch(2)
    const send = () =>
      beginLeadRun(db, sessionId, 'Progress?', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
    const later = send()
    const first = start(ids[0]!)
    if (!first.ok) throw Error(first.reason)
    expect(() => send()).toThrow(/active Run/)
    completeRun(db, sessionId, later.id, 'claude')
    expect(
      repo.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false }).queuedDelegations,
    ).toHaveLength(1)
    expect(start(ids[1]!).ok).toBe(true)
    for (const command of ['/plan', '/review'])
      expect(() =>
        beginLeadRun(db, sessionId, command + ' inspect changes', {
          expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        }),
      ).toThrow(/active Run/)
    const next = send()
    expect(() => send()).toThrow(/active Run/)
    completeRun(db, sessionId, first.run.id, 'codex')
    expect(repo.getRoleDelegation(ids[0]!)?.parentRunId).toBe(lead.id)
    expect(repo.findRun(next.id)?.status).toBe('starting')
    expect(repo.getRoleDelegation(ids[1]!)?.status).toBe('running')
    expect(db.drizzle.get(sql`SELECT intent_revision FROM sessions WHERE id=${sessionId}`)).toEqual(
      { intent_revision: 3 },
    )
  })

  function acceptTaskCaller(db: PactDatabase, sid: string) {
    const repo = db.conversationRepository
    const caller = beginLeadRun(db, sid, 'Status', {
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      expectedCommentsRevision: repo.read(sid).commentsRevision,
    })
    repo.applyEvent(sid, caller.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: 'native-lead-' + sid.slice(0, 8),
    })
    repo.applyEvent(sid, caller.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: randomUUID(),
    })
    return caller.id
  }

  it('clears the persisted waiting flag on Lead cancellation', async () => {
    const { db, repo, sessionId, ids } = await queuedBatch(2)
    const caller = acceptTaskCaller(db, sessionId)
    const id = ids[0]!
    db.drizzle
      .update(roleDelegations)
      .set({ capability: 'write', turnWriteAccess: 'write', rolePersistence: 'persistent' })
      .where(eq(roleDelegations.id, id))
      .run()
    expect(repo.writes.wait(id)).toBe(true)
    const task = repo.tasks.list(caller, sessionId).tasks.find((t) => t.taskId === id)!
    expect(
      repo.tasks.cancel(
        caller,
        sessionId,
        'cancel',
        { taskId: id, reason: 'No longer needed' },
        task.executionVersion,
      ).result.status,
    ).toBe('cancelled')
    expect(
      db.drizzle.select().from(roleDelegations).where(eq(roleDelegations.id, id)).get(),
    ).toMatchObject({ status: 'cancelled', waitingForWriteLease: false })
  })

  it.each(['failed', 'interrupted', 'pending_user', 'pending_lead', 'approved', 'writer'] as const)(
    'preserves %s specialist state when cancellation cannot safely settle the Run',
    async (scenario) => {
      const { db, sessionId, repo, start, ids } = await queuedBatch(2)
      const taskId = ids[0]!
      const started = start(taskId)
      if (!started.ok) throw Error(started.reason)
      const caller = acceptTaskCaller(db, sessionId)
      const parked = scenario === 'pending_user' || scenario === 'pending_lead'
      const writer = scenario === 'writer'
      const runStatus =
        scenario === 'failed' || scenario === 'interrupted'
          ? scenario
          : writer
            ? 'running'
            : 'completed'
      db.drizzle
        .update(agentRuns)
        .set({
          status: runStatus,
          nativeEffectsState: runStatus === 'completed' ? 'pending' : 'settled',
        })
        .where(eq(agentRuns.id, started.run.id))
        .run()
      db.drizzle
        .update(roleDelegations)
        .set({
          status: scenario === 'approved' ? 'approved' : 'running',
          ...(writer
            ? {
                capability: 'write' as const,
                turnWriteAccess: 'write' as const,
                rolePersistence: 'persistent' as const,
              }
            : {}),
          clarificationJson: parked
            ? JSON.stringify({ status: scenario, question: 'Which file?' })
            : null,
        })
        .where(eq(roleDelegations.id, taskId))
        .run()
      const read = () =>
        db.drizzle.select().from(roleDelegations).where(eq(roleDelegations.id, taskId)).get()
      const before = read()
      expect(repo.tasks.blocksReaderOverlap(sessionId)).toBe(parked || writer)
      const { executionVersion } = repo.tasks
        .list(caller, sessionId)
        .tasks.find((t) => t.taskId === taskId)!
      const decision = repo.tasks.cancel(
        caller,
        sessionId,
        'cancel',
        { taskId, executionVersion, reason: 'Redundant' },
        executionVersion,
        () => true,
      )
      expect(decision).toEqual({ result: { ok: true, status: 'stop_unconfirmed', taskId } })
      expect(read()).toEqual(before)
    },
  )

  it('isolates task controls by caller and session and never reports an unowned worker as stopped', async () => {
    const { db, sessionId, repo, start, ids } = await queuedBatch(2)
    const started = start(ids[0]!)
    if (!started.ok) throw Error(started.reason)
    const other = randomUUID()
    db.sessionRepository.create(
      {
        id: other,
        projectId: db.sessionRepository.find(sessionId)!.projectId,
        title: 'Other',
        createdAt: new Date().toISOString(),
      },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const caller = acceptTaskCaller(db, sessionId),
      foreign = acceptTaskCaller(db, other)
    const task = repo.tasks.list(caller, sessionId).tasks.find((t) => t.taskId === ids[0])!
    expect(repo.tasks.list(foreign, other).tasks).toEqual([])
    expect(() => repo.tasks.list(started.run.id, sessionId)).toThrow(/main Lead/)
    expect(() => repo.tasks.list(foreign, sessionId)).toThrow(/main Lead/)
    const input = {
      taskId: task.taskId,
      reason: 'No longer needed',
      executionVersion: task.executionVersion,
    }
    expect(
      repo.tasks.cancel(foreign, other, 'call', input, task.executionVersion).result.status,
    ).toBe('not_found_or_forbidden')
    expect(
      repo.tasks.cancel(caller, sessionId, 'call', input, task.executionVersion).result.status,
    ).toBe('stop_unconfirmed')
    expect(repo.getRoleDelegation(task.taskId)?.status).toBe('running')
  })

  it('M1C fences mixed Wake, scopes pending exemption to the live Lead and caps deferrals per batch', async () => {
    const { db, sessionId } = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const repo = db.conversationRepository
    const prior = beginLeadRun(db, sessionId, 'Prior work')
    completeRun(db, sessionId, prior.id, 'claude')
    const lead = beginLeadRun(db, sessionId, 'Review both', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    const executorId = randomUUID()
    repo.recordExecutor(lead.id, executorId)
    const request = {
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      roleSlug: 'advisor',
      goal: 'Check both files',
      doneCriteria: 'Cite evidence',
    }
    const ids = [1, 2].map((index) => {
      const result = repo.enqueueRoleDelegation({ ...request, nativeCallId: 'ordinary-' + index })
      if (!result.ok) throw new Error(result.code)
      return result.delegationId
    })
    completeRun(db, sessionId, lead.id, 'claude', 'Reviewing', 'pending')
    const expectedHandoff = {
      runId: lead.id,
      executorId,
      nativeSessionId: repo.findRun(lead.id)!.nativeSessionId!,
      bindingGeneration: 1,
    }
    expect(
      repo.enqueueWakeRoleDelegation({ ...request, nativeCallId: 'claude:wake:late' }),
    ).toMatchObject({ ok: false, code: 'turn_superseded' })
    expect(repo.listDelegationsForParentRun(lead.id)).toHaveLength(2)
    const gate = () => repo.bindingWriteGate(sessionId, LEAD_ROLE_ID, { expectedHandoff })
    expect(repo.bindingWriteGate(sessionId, LEAD_ROLE_ID)).toEqual({
      kind: 'active',
      blockingRunId: lead.id,
    })
    expect(
      repo.bindingWriteGate(sessionId, LEAD_ROLE_ID, {
        expectedHandoff: { ...expectedHandoff, executorId: randomUUID() },
      }).kind,
    ).toBe('active')
    expect(gate()).toEqual({ kind: 'clear' })
    for (const mode of ['delegated_read_only', 'delegation_lead_resume'] as const) {
      const scope = { parentRunId: lead.id, expectedHandoff }
      expect(repo.nativeRecoveryBlocksInput(sessionId, mode)).toBe(true)
      expect(repo.nativeRecoveryBlocksInput(sessionId, mode, scope)).toBe(false)
      expect(
        repo.nativeRecoveryBlocksInput(sessionId, mode, {
          ...scope,
          expectedHandoff: { ...expectedHandoff, executorId: randomUUID() },
        }),
      ).toBe(true)
    }
    expect(repo.metadataPatch(sessionId).fanoutBatch?.members.map((m) => m.canSkip)).toEqual([
      true,
      true,
    ])
    expect(repo.skipQueuedReadOnlyDelegation({ sessionId, delegationId: ids[1]! }).action).toBe(
      'skipped',
    )
    const delegationId = ids[0]!
    const authorization = { mode: 'auto' as const, isGitRepo: true }
    expect(() => repo.beginDelegatedSpecialistRun({ delegationId, authorization })).toThrow(
      /background/u,
    )
    const started = repo.beginDelegatedSpecialistRun({
      delegationId,
      authorization,
      expectedBackground: expectedHandoff,
    })
    if (!started.ok) throw new Error(started.reason)
    completeRun(db, sessionId, started.run.id, 'codex')
    repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: started.run.id,
      status: 'completed',
      outcomeKind: 'done',
    })
    repo.recordNativeEffects(prior.id, 'unknown')
    expect(gate()).toMatchObject({
      kind: 'unconfirmed',
      blockingRunId: prior.id,
      bindingGeneration: 1,
      riskFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    })
    const resume = () => repo.beginDelegationResumeLeadRun({ delegationId, expectedHandoff })!
    expect(resume).toThrow(/could not be confirmed/u)
    repo.recordNativeEffects(prior.id, 'pending')
    expect(gate()).toEqual({ kind: 'active', blockingRunId: prior.id })
    repo.recordNativeEffects(prior.id, 'settled')
    for (const attempt of [1, 2]) {
      const { run } = resume()
      expect(run.turnWriteAccess).toBe('read_only')
      expect(repo.returnUnsentRunInput(sessionId, run.id)).toBeUndefined()
      expect(
        repo.revertUnstartedDelegationResumeLeadRun({
          sessionId,
          runId: run.id,
          disposition: 'defer_handoff',
          reason: 'handoff unavailable',
        }).reverted,
      ).toBe(true)
      for (const id of ids) {
        const row = repo.getRoleDelegation(id)!
        expect(row.resumeLeadRunId).toBeNull()
        expect(Boolean(row.resumeFailedAt)).toBe(attempt === 2)
        expect(Boolean(row.resumeClaimedAt)).toBe(attempt === 2)
      }
    }
  })

  it('M1C keeps a writer queued even with the exact live parent identity', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    const lead = beginLeadRun(db, sessionId, 'Change a file')
    const executorId = randomUUID()
    repo.recordExecutor(lead.id, executorId)
    const request = {
      sessionId,
      parentRunId: lead.id,
      rootUserMessageId: lead.userMessageId,
      nativeCallId: 'ordinary-write',
      roleSlug: 'coder',
      goal: 'Edit docs',
      doneCriteria: 'Review changes',
    }
    const writer = repo.enqueueRoleDelegation(request)
    if (!writer.ok) throw new Error(writer.code)
    completeRun(db, sessionId, lead.id, 'claude', 'Working', 'pending')
    expect(() =>
      repo.beginDelegatedSpecialistRun({
        delegationId: writer.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
        expectedBackground: {
          runId: lead.id,
          executorId,
          bindingGeneration: 1,
          nativeSessionId: repo.findRun(lead.id)!.nativeSessionId!,
        },
      }),
    ).toThrow(/background/u)
    const queued = repo.getRoleDelegation(writer.delegationId)!
    expect(queued.status).toBe('queued_on_turn')
    expect(queued.specialistRunId).toBeUndefined()
    expect(repo.read(sessionId).runs.map((run) => run.id)).toEqual([lead.id])
  })

  it('0137 upgrades populated 0136 approvals without granting consent to prior writes', () => {
    const raw = new Database(':memory:')
    try {
      raw.transaction(() => {
        for (const migration of allMigrations.slice(0, 137))
          for (const statement of migration.sql) raw.exec(statement)
      })()
      raw.exec(`
        INSERT INTO projects(id,name,directory_path,kind,created_at)
          VALUES('p','Fixture','/tmp/pact-0137','git','${now}');
        INSERT INTO sessions(id,project_id,title,status,settings_revision,last_seen_message_sequence,created_at,updated_at)
          VALUES('s','p','Fixture','idle',1,0,'${now}','${now}');
        INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at)
          VALUES('m','s','user','Review','complete',1,'${now}','${now}');
        INSERT INTO agent_runs(id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,
          permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,created_at,updated_at)
          VALUES('r','s','m','claude','completed',1,1,'ask','lead','write','persistent','write','incremental_handoff','${now}','${now}');
      `)
      const insert = raw.prepare(`INSERT INTO role_delegations
        (id,session_id,root_user_message_id,parent_run_id,native_call_id,turn_sequence_ordinal,target_role_id,
        target_role_slug,target_role_display_name,target_role_revision,target_agent_id,capability,role_persistence,
        turn_write_access,context_mode,goal,done_criteria,status,approval_kind,clarification_json,created_at,updated_at)
        VALUES (?,'s','m','r',?,?,'coder','coder','Coder',1,'codex','write','persistent',
          'write','incremental_handoff','Edit','Done',?,?,?, ?,?)`)
      const cases = [
        ['awaiting_approval', 'write_non_git', null],
        ['approved', 'write_git', null],
        ['awaiting_approval', 'limit_write', null],
        ['awaiting_approval', 'read_only_ask', 'pending_user'],
        ['running', 'read_only_ask', 'pending_lead'],
        ...['completed', 'declined', 'failed', 'cancelled'].map((status) => [
          status,
          'write_git',
          null,
        ]),
      ]
      cases.forEach(([status, kind, clar], index) =>
        insert.run(
          randomUUID(),
          randomUUID(),
          index + 1,
          status,
          kind,
          clar ? JSON.stringify({ status: clar, question: 'Which?' }) : null,
          now,
          now,
        ),
      )
      raw.transaction(() => {
        for (const statement of allMigrations[137]!.sql) raw.exec(statement)
      })()
      const tableInfo = raw.pragma('table_info(role_delegations)')
      expect(tableInfo).not.toContainEqual(expect.objectContaining({ name: 'approval_kind' }))
      expect(raw.pragma('foreign_key_check')).toEqual([])
      const rows = raw
        .prepare('SELECT approval_prompt_json FROM role_delegations ORDER BY turn_sequence_ordinal')
        .pluck()
        .all()
      const prompts = rows.slice(0, 3).map((value) => JSON.parse(String(value)))
      expect(prompts).toEqual([
        { promptId: expect.any(String), baseKind: 'write_non_git', noGitUndo: true },
        { promptId: expect.any(String), baseKind: 'write_git' },
        { promptId: expect.any(String), baseKind: 'limit_exceeded' },
      ])
      expect(new Set(prompts.map((prompt) => prompt.promptId)).size).toBe(3)
      expect(rows.slice(3)).toEqual(Array(cases.length - 3).fill(null))
    } finally {
      raw.close()
    }
  })

  it('retains binding risk without pinning the checkout through recorder recovery, allow_once failure and Rebuild', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      leadPermissionMode: 'ask',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    const role = db.sessionRepository
      .find(sessionId)!
      .settings.roles.find((r) => r.slug === 'coder')!
    const prior = beginLeadRun(db, sessionId, 'Previous edit', {
      agentId: 'codex',
      roleId: role.id,
      roleSlug: role.slug,
      roleDisplayName: role.displayName,
    })
    repo.applyEvent(sessionId, prior.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'prior-writer',
    })
    repo.recordDispatch(prior.id, 'accepted', 'prior-writer', randomUUID())
    repo.recordNativeEffects(prior.id, 'pending')
    repo.recoverInterruptedRuns()
    repo.setContinuation(sessionId, 'codex', 'recovery_required', 'unknown', 1, undefined, role.id)
    expect(repo.findRun(prior.id)).toMatchObject({
      status: 'interrupted',
      nativeEffectsState: 'unknown',
    })
    const parent = beginLeadRun(db, sessionId, 'New edit', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    const requested = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: parent.id,
      rootUserMessageId: parent.userMessageId,
      nativeCallId: 'next',
      roleSlug: 'coder',
      goal: 'Implement',
      doneCriteria: 'Test',
    })
    if (!requested.ok) throw new Error(requested.code)
    const { delegationId } = requested
    completeRun(db, sessionId, parent.id, 'claude')
    const start = (mode: 'auto' | 'user_approved') =>
      repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode, isGitRepo: true },
      })

    const identity = {
      canonicalRoot: '/tmp/pact-lead-ro',
      checkoutId: 'test-checkout',
      gitCommonDir: null,
      recording: true,
      sessionId,
    }
    const store = repo.writes
    const overlaps = (x: { checkoutId: string }, y: { checkoutId: string }) =>
      x.checkoutId === identity.checkoutId && x.checkoutId === y.checkoutId
    const reserve = () => store.acquire(identity, overlaps, 5, () => false)
    const first = store.acquire(identity, overlaps, 5, () => false)
    if (first.kind !== 'acquired') throw Error('No initial lease')
    store.bind(first.token, sessionId, prior.id)
    store.recover(undefined, new Set([prior.id]))
    expect(store.owner(prior.id)?.recording).toBe(true)
    store.recover()
    expect(store.owner(prior.id)).toBeUndefined()
    expect(repo.bindingWriteGate(sessionId, role.id).kind).toBe('unconfirmed')
    repo.prepareDelegationApproval(delegationId, true)
    const prompt = repo.getRoleDelegation(delegationId)!.approvalPrompt!
    expect(prompt.unconfirmedPriorWrite).toBe(true)
    repo.recordDelegationDecision({
      sessionId,
      delegationId,
      decision: 'allow_once',
      expectedPromptId: prompt.promptId,
      isGitRepo: true,
    })
    const held = Array.from({ length: 5 }, (_, i) =>
      store.acquire(
        {
          ...identity,
          sessionId: randomUUID(),
          checkoutId: 'other' + i,
          canonicalRoot: '/other' + i,
        },
        overlaps,
        5,
        () => false,
      ),
    )
    expect(reserve().kind).toBe('recording_capacity')
    const free = held[0]!
    if (free.kind !== 'acquired') throw Error('Expected independent slots')
    store.abandonPreparation(free.token)
    const next = reserve()
    if (next.kind !== 'acquired') throw Error(next.kind)
    const launched = start('user_approved')
    if (!launched.ok) throw Error(launched.reason)
    store.bind(next.token, sessionId, launched.run.id, true)
    expect(store.owner(launched.run.id)).toMatchObject({ recording: true, priorRunId: null })
    repo.failRun(launched.run.id, 'runtime_incompatible', 'Before dispatch', false)
    expect(store.release(launched.run.id)).toBe(true)
    expect(repo.bindingWriteGate(sessionId, role.id).kind).toBe('unconfirmed')
    expect(repo.findRun(prior.id)?.nativeEffectsState).toBe('unknown')
    db.drizzle.run(sql`UPDATE agent_runs SET control_disposition='abandoned' WHERE id=${prior.id}`)
    db.drizzle.run(
      sql`UPDATE native_agent_contexts SET binding_generation=2 WHERE session_id=${sessionId} AND role_id=${role.id}`,
    )
    store.retireRecovered(identity, () => false)
    store.recover()
    expect(store.owner(prior.id)).toBeUndefined()
    expect(repo.findRun(prior.id)).toMatchObject({
      nativeEffectsState: 'unknown',
      controlDisposition: 'abandoned',
    })
    expect(repo.bindingWriteGate(sessionId, role.id).kind).toBe('clear')
    expect(
      store.acquire({ ...identity, sessionId: randomUUID() }, overlaps, 5, () => false).kind,
    ).toBe('acquired')
  })

  it.each(['same', 'changed', 'settled', 'pure', 'new'] as const)(
    '7759fcf1 binds one-shot consent to the %s writer risk',
    async (variant) => {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        leadPermissionMode: variant === 'pure' ? 'auto' : 'ask',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const role = db.sessionRepository
        .find(sessionId)!
        .settings.roles.find((r) => r.slug === 'coder')!
      const prior = beginLeadRun(db, sessionId, 'Previous edit', {
        agentId: 'codex',
        roleId: role.id,
        roleSlug: role.slug,
        roleDisplayName: role.displayName,
      })
      repo.applyEvent(sessionId, prior.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'prior-writer',
      })
      repo.recordDispatch(prior.id, 'accepted', 'prior-writer', randomUUID())
      repo.recordNativeEffects(prior.id, 'pending')
      repo.recoverInterruptedRuns()
      repo.setContinuation(
        sessionId,
        'codex',
        'recovery_required',
        'unknown',
        1,
        undefined,
        role.id,
      )
      expect(repo.findRun(prior.id)).toMatchObject({
        status: 'interrupted',
        nativeEffectsState: 'unknown',
      })
      const parent = beginLeadRun(db, sessionId, 'New edit', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const requested = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: parent.id,
        rootUserMessageId: parent.userMessageId,
        nativeCallId: 'next',
        roleSlug: 'coder',
        goal: 'Implement',
        doneCriteria: 'Test',
      })
      if (!requested.ok) throw new Error(requested.code)
      const { delegationId } = requested
      completeRun(db, sessionId, parent.id, 'claude')
      const start = (mode: 'auto' | 'user_approved') =>
        repo.beginDelegatedSpecialistRun({
          delegationId,
          authorization: { mode, isGitRepo: true },
        })
      let preApprovalSummary: {
        readonly hadPriorWrite?: boolean
        readonly reclassifiedAction?: string
        readonly rotatedPromptId?: boolean
        readonly autoStartResult?: unknown
      }
      if (variant === 'new') {
        db.drizzle
          .update(agentRuns)
          .set({
            dispatchPhase: 'ended',
            nativeEffectsState: 'settled',
            nativeOutcome: 'interrupted',
          })
          .where(eq(agentRuns.id, prior.id))
          .run()
        const first = repo.prepareDelegationApproval(delegationId, true)!.delegation.approvalPrompt!
        repo.recordNativeEffects(prior.id, 'unknown')
        const reclassified = repo.recordDelegationDecision({
          sessionId,
          delegationId,
          decision: 'allow_session',
          expectedPromptId: first.promptId,
          isGitRepo: true,
        })
        preApprovalSummary = {
          hadPriorWrite: Boolean(first.unconfirmedPriorWrite),
          reclassifiedAction: reclassified.action,
          rotatedPromptId:
            repo.getRoleDelegation(delegationId)?.approvalPrompt?.promptId !== first.promptId,
        }
      } else {
        preApprovalSummary = {
          autoStartResult: start('auto'),
        }
      }
      expect(preApprovalSummary).toMatchObject(
        variant === 'new'
          ? { hadPriorWrite: false, reclassifiedAction: 'reclassified', rotatedPromptId: true }
          : { autoStartResult: { ok: false, reason: 'reapproval_required' } },
      )
      const read = () => repo.getRoleDelegation(delegationId)!
      const raw = () =>
        db.drizzle
          .select({ value: roleDelegations.approvalPromptJson })
          .from(roleDelegations)
          .where(eq(roleDelegations.id, delegationId))
          .get()!.value
      const initial = read().approvalPrompt!
      expect(initial).toEqual({
        promptId: expect.any(String),
        ...(variant === 'pure' ? {} : { baseKind: 'write_git' }),
        unconfirmedPriorWrite: true,
      })
      expect(JSON.parse(raw()!).risk).toMatchObject({
        bindingGeneration: 1,
        fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
      })
      expect(repo.prepareDelegationApproval(delegationId, true)?.delegation.approvalPrompt).toEqual(
        initial,
      )
      const decide = (
        expectedPromptId: string,
        decision: 'allow_once' | 'allow_session' | 'disable_limit_and_allow' | 'decline',
      ) =>
        repo.recordDelegationDecision({
          sessionId,
          delegationId,
          decision,
          expectedPromptId,
          isGitRepo: true,
        })
      expect(() => decide('stale', 'decline')).toThrow(/expired/u)
      expect(() => decide(initial.promptId, 'allow_session')).toThrow(/unavailable/u)
      expect(() => decide(initial.promptId, 'disable_limit_and_allow')).toThrow(/unavailable/u)
      expect(decide(initial.promptId, 'allow_once').action).toBe('approved')
      expect(read().approvalPrompt).toEqual(initial)
      expect(db.sessionRepository.readDelegationPolicy(sessionId)).toMatchObject({
        autoApproveWriteGrants: [],
        delegationLimitDisabled: false,
      })
      const blocked = () =>
        repo.nativeRecoveryBlocksInput(sessionId, 'delegated_write', {
          approvedDelegationId: delegationId,
          parentRunId: parent.id,
        })
      expect(blocked()).toBe(false)
      expect(
        repo.nativeRecoveryBlocksInput(sessionId, 'delegated_write', {
          approvedDelegationId: delegationId,
          parentRunId: randomUUID(),
        }),
      ).toBe(true)
      repo.recordNativeEffects(prior.id, 'pending')
      expect(blocked()).toBe(true)
      expect(() => start('user_approved')).toThrow(/background/u)
      repo.recordNativeEffects(prior.id, 'unknown')
      repo.setContinuation(sessionId, 'codex', 'checking', undefined, 1, undefined, role.id)
      expect(blocked()).toBe(true)
      repo.setContinuation(
        sessionId,
        'codex',
        'recovery_required',
        'unknown',
        1,
        undefined,
        role.id,
      )
      repo.recordNativeEffects(parent.id, 'unknown')
      expect(blocked()).toBe(true)
      repo.recordNativeEffects(parent.id, 'settled')
      let postApprovalSummary: Record<string, unknown> = {}
      if (variant === 'changed') {
        db.drizzle
          .update(agentRuns)
          .set({ executorId: randomUUID() })
          .where(eq(agentRuns.id, prior.id))
          .run()
        const blockedAfterChange = blocked()
        const startAfterChange = start('user_approved')
        const fresh = read().approvalPrompt!
        const statusAfterChange = read().status
        let staleRejected = false
        try {
          decide(initial.promptId, 'allow_once')
        } catch (error) {
          staleRejected = /expired/u.test(String(error))
        }
        const freshDecision = decide(fresh.promptId, 'allow_once').action
        postApprovalSummary = {
          blockedAfterChange,
          startAfterChange,
          statusAfterChange,
          rotated: fresh.promptId !== initial.promptId,
          staleRejected,
          freshDecision,
        }
      } else if (variant === 'settled') {
        db.drizzle
          .update(agentRuns)
          .set({
            nativeEffectsState: 'settled',
            nativeOutcome: 'interrupted',
            dispatchPhase: 'ended',
          })
          .where(eq(agentRuns.id, prior.id))
          .run()
        postApprovalSummary = {
          gateKind: repo.bindingWriteGate(sessionId, role.id).kind,
        }
      }
      expect(postApprovalSummary).toMatchObject(
        variant === 'changed'
          ? {
              blockedAfterChange: true,
              startAfterChange: { ok: false, reason: 'reapproval_required' },
              statusAfterChange: 'awaiting_approval',
              rotated: true,
              staleRejected: true,
              freshDecision: 'approved',
            }
          : variant === 'settled'
            ? { gateKind: 'clear' }
            : {},
      )
      expect(start('user_approved')).toMatchObject({ ok: true, run: { roleId: role.id } })
      expect(raw()).toBeNull()
      expect(read().approvalPrompt).toBeUndefined()
      expect(repo.nativeContext(sessionId, 'codex', role.id)?.continuationState).toBe('ready')
      expect(() => start('user_approved')).toThrow(/already started/u)
    },
  )

  it('7759fcf1 fingerprints all unsuperseded passive runs on repeated crashes and unblocks Continue once', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      leadPermissionMode: 'auto',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    const role = db.sessionRepository
      .find(sessionId)!
      .settings.roles.find((r) => r.slug === 'coder')!

    // 1. Run 1 interrupts with unknown effects (gen 1).
    const run1 = beginLeadRun(db, sessionId, 'First edit', {
      agentId: 'codex',
      roleId: role.id,
      roleSlug: role.slug,
      roleDisplayName: role.displayName,
    })
    repo.applyEvent(sessionId, run1.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'coder-thread-1',
    })
    repo.recordDispatch(run1.id, 'accepted', 'coder-thread-1', randomUUID())
    repo.recordNativeEffects(run1.id, 'pending')
    repo.recoverInterruptedRuns()
    repo.setContinuation(sessionId, 'codex', 'recovery_required', 'unknown', 1, undefined, role.id)

    // 2. Delegation A approved via Continue once -> Run 2 ALSO crashes with unknown effects (gen 1).
    const parentA = beginLeadRun(db, sessionId, 'Lead asks coder A', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    const delA = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: parentA.id,
      rootUserMessageId: parentA.userMessageId,
      nativeCallId: 'call-a',
      roleSlug: 'coder',
      goal: 'Fix A',
      doneCriteria: 'Done A',
    })
    if (!delA.ok) throw new Error(delA.code)
    completeRun(db, sessionId, parentA.id, 'claude')
    expect(
      repo.beginDelegatedSpecialistRun({
        delegationId: delA.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      }),
    ).toMatchObject({ ok: false, reason: 'reapproval_required' })
    const promptA = repo.getRoleDelegation(delA.delegationId)!.approvalPrompt!
    expect(
      repo.recordDelegationDecision({
        sessionId,
        delegationId: delA.delegationId,
        decision: 'allow_once',
        expectedPromptId: promptA.promptId,
        isGitRepo: true,
      }).action,
    ).toBe('approved')
    const startedA = repo.beginDelegatedSpecialistRun({
      delegationId: delA.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(startedA.ok).toBe(true)
    if (!startedA.ok) throw new Error('expected run2')
    const run2 = startedA.run
    repo.recordDispatch(run2.id, 'accepted', 'coder-thread-1', randomUUID())
    repo.recordNativeEffects(run2.id, 'pending')
    repo.recoverInterruptedRuns()
    repo.setContinuation(sessionId, 'codex', 'recovery_required', 'unknown', 1, undefined, role.id)
    repo.settleDelegatedSpecialistRun({
      delegationId: delA.delegationId,
      expectedSpecialistRunId: run2.id,
      status: 'failed',
      declineReason: 'interrupted',
    })
    expect(repo.getRoleDelegation(delA.delegationId)?.status).toBe('failed')

    // 3. Now BOTH Run 1 and Run 2 are unsuperseded unknown runs in gen 1.
    // Delegation B must fingerprint BOTH, approve cleanly, unblock nativeRecoveryBlocksInput,
    // still invalidate if OLDER Run 1 mutates, and launch Run 3 once fresh prompt is approved.
    const parentB = beginLeadRun(db, sessionId, 'Lead asks coder B', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    const delB = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: parentB.id,
      rootUserMessageId: parentB.userMessageId,
      nativeCallId: 'call-b',
      roleSlug: 'coder',
      goal: 'Fix B',
      doneCriteria: 'Done B',
    })
    if (!delB.ok) throw new Error(delB.code)
    completeRun(db, sessionId, parentB.id, 'claude')
    expect(
      repo.beginDelegatedSpecialistRun({
        delegationId: delB.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      }),
    ).toMatchObject({ ok: false, reason: 'reapproval_required' })
    const promptB1 = repo.getRoleDelegation(delB.delegationId)!.approvalPrompt!
    expect(
      repo.recordDelegationDecision({
        sessionId,
        delegationId: delB.delegationId,
        decision: 'allow_once',
        expectedPromptId: promptB1.promptId,
        isGitRepo: true,
      }).action,
    ).toBe('approved')
    expect(
      repo.nativeRecoveryBlocksInput(sessionId, 'delegated_write', {
        approvedDelegationId: delB.delegationId,
        parentRunId: parentB.id,
      }),
    ).toBe(false)

    // Mutating OLDER Run 1 changes the aggregate risk fingerprint -> blocks & forces fresh prompt.
    db.drizzle
      .update(agentRuns)
      .set({ executorId: randomUUID() })
      .where(eq(agentRuns.id, run1.id))
      .run()
    expect(
      repo.nativeRecoveryBlocksInput(sessionId, 'delegated_write', {
        approvedDelegationId: delB.delegationId,
        parentRunId: parentB.id,
      }),
    ).toBe(true)
    expect(
      repo.beginDelegatedSpecialistRun({
        delegationId: delB.delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      }),
    ).toMatchObject({ ok: false, reason: 'reapproval_required' })
    const promptB2 = repo.getRoleDelegation(delB.delegationId)!.approvalPrompt!
    expect(promptB2.promptId).not.toBe(promptB1.promptId)
    expect(
      repo.recordDelegationDecision({
        sessionId,
        delegationId: delB.delegationId,
        decision: 'allow_once',
        expectedPromptId: promptB2.promptId,
        isGitRepo: true,
      }).action,
    ).toBe('approved')
    expect(
      repo.nativeRecoveryBlocksInput(sessionId, 'delegated_write', {
        approvedDelegationId: delB.delegationId,
        parentRunId: parentB.id,
      }),
    ).toBe(false)
    expect(
      repo.beginDelegatedSpecialistRun({
        delegationId: delB.delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      }),
    ).toMatchObject({ ok: true, run: { roleId: role.id } })
  })

  it('0136 splits historical machine codes without changing diagnostic text or outcomes', () => {
    const raw = new Database(':memory:')
    try {
      raw.exec('CREATE TABLE role_delegations (decline_reason TEXT, outcome_code TEXT)')
      const insert = raw.prepare('INSERT INTO role_delegations VALUES (?, ?)')
      insert.run('role_cli_unavailable: no binary: local', null)
      insert.run('handoff_failed: cannot read', null)
      insert.run('user_declined', null)
      insert.run('unrecognized_text', 'brief_conflict')
      insert.run(null, null)
      for (const statement of allMigrations[136]!.sql) raw.exec(statement)
      expect(
        raw
          .prepare(
            'SELECT decline_code, decline_reason, outcome_code FROM role_delegations ORDER BY rowid',
          )
          .raw()
          .all(),
      ).toEqual([
        ['role_cli_unavailable', 'no binary: local', null],
        ['handoff_failed', 'cannot read', null],
        ['user_declined', null, null],
        [null, 'unrecognized_text', 'brief_conflict'],
        [null, null, null],
      ])
    } finally {
      raw.close()
    }
  })

  async function pendingWriter(coldId?: string) {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    // Row order is authoritative for supersession. Seed old work before the parent.
    if (coldId) {
      db.drizzle
        .insert(agentRuns)
        .values({
          id: coldId,
          sessionId,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          contextMode: 'clean_brief',
          status: 'interrupted',
          attemptCount: 1,
          settingsRevision: 1,
          dispatchPhase: 'possibly_sent',
          nativeEffectsState: 'pending',
          createdAt: now,
          updatedAt: now,
        })
        .run()
    }
    const lead = beginLeadRun(db, sessionId, 'First instruction')
    const request = {
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'coder-1',
      roleSlug: 'coder',
      goal: 'Change a file',
      doneCriteria: 'Review it',
    }
    const result = repo.enqueueRoleDelegation(request)
    if (!result.ok) throw new Error(result.code)
    completeRun(db, sessionId, lead.id, 'claude')
    const next = {
      sessionId,
      clientMessageId: randomUUID(),
      content: 'New direction',
      agentId: 'claude' as const,
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    }
    const queue = (targetRunId = lead.id) => {
      const { inputId } = repo.writeConversationInput(
        { type: 'begin', sessionId, clientMessageId: next.clientMessageId },
        'sender',
      )
      repo.writeConversationInput(
        { type: 'append', sessionId, inputId, offset: 0, text: next.content },
        'sender',
      )
      repo.writeConversationInput({ type: 'seal', sessionId, inputId }, 'sender')
      return repo.receiveQueuedInput({ ...next, inputId }, inputId, 'claude', 'sender', targetRunId)
    }
    return { db, repo, sessionId, lead, request, delegationId: result.delegationId, next, queue }
  }

  it('restores writable synthesis across a clean intervening Lead turn and revokes a later unstarted writer on Turn 3', async () => {
    const { db, repo, sessionId, delegationId } = await pendingWriter()
    const prompt = repo.prepareDelegationApproval(delegationId, true)!.delegation.approvalPrompt!
    repo.recordDelegationDecision({
      sessionId,
      delegationId,
      decision: 'allow_session',
      expectedPromptId: prompt.promptId,
      isGitRepo: true,
    })
    const finishSpecialist = (id: string, mode: 'user_approved' | 'auto') => {
      const started = repo.beginDelegatedSpecialistRun({
        delegationId: id,
        authorization: { mode, isGitRepo: true },
      })
      if (!started.ok) throw Error(started.reason)
      completeRun(db, sessionId, started.run.id, 'codex')
      repo.settleDelegatedSpecialistRun({
        delegationId: id,
        expectedSpecialistRunId: started.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Done',
      })
    }
    finishSpecialist(delegationId, 'user_approved')
    const first = repo.beginDelegationResumeLeadRun({ delegationId })!.run
    const delegate = (parent: typeof first, roleSlug: string) =>
      repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: parent.userMessageId,
        parentRunId: parent.id,
        nativeCallId: randomUUID(),
        roleSlug,
        goal: 'Check the implementation',
        doneCriteria: 'Report',
      })
    const review = delegate(first, 'advisor')
    if (!review.ok) throw Error(review.code)
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, first.id)).toBe(false)
    completeRun(db, sessionId, first.id, 'claude')
    const newer = beginLeadRun(db, sessionId, 'Change the scope', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    completeRun(db, sessionId, newer.id, 'claude')
    expect(repo.queueState(sessionId).input).toBeNull()
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, first.id)).toBe(true)
    finishSpecialist(review.delegationId, 'auto')
    const synthesis = repo.beginDelegationResumeLeadRun({ delegationId: review.delegationId })!
    expect(synthesis.intentChanged).toBe(true)
    expect(synthesis.strictFrozenResume).toBe(false)
    expect(synthesis.run.turnWriteAccess).toBe('write')
    const followup = delegate(synthesis.run, 'advisor')
    if (!followup.ok) throw Error(followup.code)
    completeRun(db, sessionId, synthesis.run.id, 'claude')
    finishSpecialist(followup.delegationId, 'auto')
    expect(repo.getResultDelivery(followup.delegationId)?.intentRevision).toBe(2)
    const second = repo.beginDelegationResumeLeadRun({ delegationId: followup.delegationId })!
    expect(second.intentChanged).toBe(false)
    expect(second.strictFrozenResume).toBe(false)
    expect(second.run.turnWriteAccess).toBe('write')
    expect(
      db.sessionRepository.readDelegationPolicy(sessionId).autoApproveWriteGrants,
    ).toHaveLength(1)
    const writeFollowup = delegate(second.run, 'coder')
    expect(writeFollowup).toMatchObject({ ok: true })
    completeRun(db, sessionId, second.run.id, 'claude')
    const turn3 = beginLeadRun(db, sessionId, 'Stop the edit', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, second.run.id)).toBe(true)
    expect(
      repo.getRoleDelegation(writeFollowup.ok ? writeFollowup.delegationId : ''),
    ).toMatchObject({
      status: 'cancelled',
    })
    completeRun(db, sessionId, turn3.id, 'claude')
  })

  it('preserves original intent through a second read-only delegation after a synthesis steer', async () => {
    const { db, repo, sessionId, delegationId, queue } = await pendingWriter()
    const prompt = repo.prepareDelegationApproval(delegationId, true)!.delegation.approvalPrompt!
    repo.recordDelegationDecision({
      sessionId,
      delegationId,
      decision: 'allow_session',
      expectedPromptId: prompt.promptId,
      isGitRepo: true,
    })
    const finishSpecialist = (id: string, mode: 'user_approved' | 'auto') => {
      const started = repo.beginDelegatedSpecialistRun({
        delegationId: id,
        authorization: { mode, isGitRepo: true },
      })
      if (!started.ok) throw Error(started.reason)
      completeRun(db, sessionId, started.run.id, 'codex')
      repo.settleDelegatedSpecialistRun({
        delegationId: id,
        expectedSpecialistRunId: started.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Done',
      })
    }
    finishSpecialist(delegationId, 'user_approved')
    const first = repo.beginDelegationResumeLeadRun({ delegationId })!.run
    const delegate = (parent: typeof first, roleSlug: string) =>
      repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: parent.userMessageId,
        parentRunId: parent.id,
        nativeCallId: randomUUID(),
        roleSlug,
        goal: 'Check the implementation',
        doneCriteria: 'Report',
      })
    const review = delegate(first, 'advisor')
    if (!review.ok) throw Error(review.code)
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, first.id)).toBe(false)
    const nativeSessionId = repo.nativeContext(sessionId, 'claude', LEAD_ROLE_ID)!.nativeSessionId!
    const nativeTurnId = randomUUID(),
      executorId = randomUUID()
    repo.recordExecutor(first.id, executorId)
    repo.recordDispatch(first.id, 'accepted', nativeSessionId, executorId)
    repo.applyEvent(sessionId, first.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId,
    })
    repo.applyEvent(sessionId, first.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: nativeTurnId,
    })
    repo.recordNativeEffects(first.id, 'pending')
    queue(first.id)
    const state = repo.queueState(sessionId)
    const target = {
      runId: first.id,
      bindingGeneration: first.bindingGeneration!,
      nativeTurnId,
      executorId,
    }
    const request = {
      sessionId,
      inputId: state.input!.id,
      expectedRevision: state.revision,
      operationId: randomUUID(),
    }
    repo.prepareQueuedSteer(request, target)
    repo.markQueuedSteerPossiblySent(request.operationId)
    repo.recordQueuedSteerConsumption({ ...target, sessionId, nativeSessionId }, request.inputId)
    repo.applyEvent(sessionId, first.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: nativeTurnId,
      outputId: 'answer',
      text: 'Checking',
    })
    repo.applyEvent(sessionId, first.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: nativeTurnId,
      outcome: 'completed',
    })
    repo.recordNativeEffects(first.id, 'settled')
    expect(repo.queueState(sessionId).input).toBeNull()
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, first.id)).toBe(true)
    finishSpecialist(review.delegationId, 'auto')
    const synthesis = repo.beginDelegationResumeLeadRun({ delegationId: review.delegationId })!
    expect(synthesis.intentChanged).toBe(true)
    expect(synthesis.strictFrozenResume).toBe(true)
    expect(synthesis.freezeReason).toBe('unhandled_user_input')
    expect(synthesis.run.turnWriteAccess).toBe('read_only')
    const followup = delegate(synthesis.run, 'advisor')
    if (!followup.ok) throw Error(followup.code)
    completeRun(db, sessionId, synthesis.run.id, 'claude')
    finishSpecialist(followup.delegationId, 'auto')
    expect(repo.getResultDelivery(followup.delegationId)?.intentRevision).toBe(1)
    const second = repo.beginDelegationResumeLeadRun({ delegationId: followup.delegationId })!
    expect(second.intentChanged).toBe(true)
    expect(second.strictFrozenResume).toBe(true)
    expect(second.run.turnWriteAccess).toBe('read_only')
    expect(
      db.sessionRepository.readDelegationPolicy(sessionId).autoApproveWriteGrants,
    ).toHaveLength(1)
    expect(delegate(second.run, 'coder')).toMatchObject({ ok: false, code: 'turn_superseded' })
    expect(repo.listDelegationsForParentRun(second.run.id)).toHaveLength(0)
  })

  it('admits the writer and Lead past unrelated cold history but rechecks pending work on each claim', async () => {
    const coldId = randomUUID()
    const { db, repo, sessionId, delegationId } = await pendingWriter(coldId)
    repo.prepareDelegationApproval(delegationId, true)
    repo.recordDelegationDecision({
      sessionId,
      delegationId,
      decision: 'allow_once',
      expectedPromptId: repo.getRoleDelegation(delegationId)!.approvalPrompt!.promptId,
      isGitRepo: true,
    })
    const start = () =>
      repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      })
    expect(() => start()).toThrow(/recovery/u)
    repo.recordNativeEffects(coldId, 'unknown')
    const writer = start()
    if (!writer.ok) throw new Error(writer.reason)
    completeRun(db, sessionId, writer.run.id, 'codex')
    repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: writer.run.id,
      status: 'completed',
      outcomeKind: 'done',
    })
    repo.recordNativeEffects(coldId, 'pending')
    expect(() => repo.beginDelegationResumeLeadRun({ delegationId })).toThrow(
      /could not be confirmed/u,
    )
    expect(repo.getRoleDelegation(delegationId)?.resumeClaimedAt).toBeNull()
    repo.recordNativeEffects(coldId, 'unknown')
    expect(repo.beginDelegationResumeLeadRun({ delegationId })?.run.roleId).toBe(LEAD_ROLE_ID)
    expect(repo.findRun(coldId)?.nativeEffectsState).toBe('unknown')
  })

  it('commits the direct write revocation and its bounded fact only if the new Run commits', async () => {
    const { repo, sessionId, delegationId, request, next } = await pendingWriter()
    repo.prepareDelegationApproval(delegationId, true)
    const facts = [
      {
        roleSlug: 'coder',
        status: 'cancelled',
        reason: 'superseded_by_user_input',
        started: false,
      },
    ]
    expect(() =>
      repo.beginRun({
        ...next,
        assertSupersededDelegationsFit: () => {
          throw new Error('budget exceeded')
        },
      }),
    ).toThrow('budget exceeded')
    expect(repo.getRoleDelegation(delegationId)?.status).toBe('awaiting_approval')
    const started = repo.beginRun(next)
    expect(started.supersededDelegations).toEqual(facts)
    expect(repo.getRoleDelegation(delegationId)).toMatchObject({
      status: 'cancelled',
      declineCode: 'superseded_by_user_input',
      resumeClaimedAt: expect.any(String),
    })
    expect(
      repo.enqueueWakeRoleDelegation({ ...request, nativeCallId: 'claude:wake:old' }),
    ).toMatchObject({ ok: false, declineCode: 'superseded_by_user_input' })
    expect(repo.beginRun(next).created).toBe(false)
    expect(repo.listDelegationsForSession(sessionId)).toHaveLength(1)
  })

  it('revokes an approved write on queue receipt, rejects stale claims and never revives it on removal', async () => {
    const { repo, sessionId, delegationId, request, next, queue } = await pendingWriter()
    repo.prepareDelegationApproval(delegationId, true)
    repo.recordDelegationDecision({
      sessionId,
      delegationId,
      decision: 'allow_once',
      expectedPromptId: repo.getRoleDelegation(delegationId)!.approvalPrompt!.promptId,
      isGitRepo: true,
    })
    expect(repo.getRoleDelegation(delegationId)?.status).toBe('approved')
    queue()
    expect(repo.readReceivedInput(sessionId)?.metadata.supersededWriteDelegationIds).toEqual([
      delegationId,
    ])
    expect(repo.enqueueRoleDelegation({ ...request, nativeCallId: 'late' })).toMatchObject({
      ok: false,
      declineCode: 'superseded_by_user_input',
    })
    repo.removeQueuedConversationMessage({
      sessionId,
      inputId: next.clientMessageId,
      expectedRevision: repo.queueState(sessionId).revision,
      operationId: randomUUID(),
    })
    expect(repo.getRoleDelegation(delegationId)).toMatchObject({
      status: 'cancelled',
      declineCode: 'superseded_by_user_input',
    })
    expect(() =>
      repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      }),
    ).toThrow(/settled/)
  })

  it('rolls back write cancellation on failed queue insertion and uses indexed authorization checks', async () => {
    const { db, repo, sessionId, lead, delegationId, queue } = await pendingWriter()
    const queryPlan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN ${supersedingUserInputQuery(sessionId, lead.id)}`,
      )
      .map((row) => row.detail)
      .join('\n')
    expect(queryPlan).toContain('collaboration_inputs_pending_session')
    expect(queryPlan).not.toMatch(/SCAN (m|r|ev|parent|i)\b/u)
    const filterPlan = db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM role_delegations WHERE ${unstartedWriteFilter(sessionId)}`,
    )
    expect(
      filterPlan.some((row) => row.detail.includes('role_delegations_session_status_created_idx')),
    ).toBe(true)
    db.drizzle.run(sql`CREATE TRIGGER reject_receipt BEFORE INSERT ON collaboration_inputs
      BEGIN SELECT RAISE(ABORT,'queue failure'); END`)
    expect(queue).toThrow('queue failure')
    expect(repo.getRoleDelegation(delegationId)?.status).toBe('queued_on_turn')
    expect(repo.readReceivedInput(sessionId)).toBeUndefined()
  })

  it('does not treat side-chat sync or cross-session input as a new main user instruction', async () => {
    const { db, repo, sessionId, lead, delegationId, next } = await pendingWriter()
    const side = repo.beginRun({
      ...next,
      originSideChat: {
        sideChatId: randomUUID(),
        cutoffId: randomUUID(),
        sideChatTitle: 'Side chat',
      },
    })
    expect(side.supersededDelegations).toBeUndefined()
    completeRun(db, sessionId, side.run.id, 'claude')
    const cross = repo.beginRun({
      ...next,
      clientMessageId: randomUUID(),
      originCrossSession: {
        kind: 'sent',
        sourceSessionId: randomUUID(),
        sourceProjectId: randomUUID(),
        sourceSessionTitle: 'From',
        sourceProjectName: 'Project',
        sourceRunId: null,
        actionId: randomUUID(),
        crossProject: false,
        hopDepth: 1,
      },
    })
    expect(cross.supersededDelegations).toBeUndefined()
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, lead.id)).toBe(false)
    expect(repo.getRoleDelegation(delegationId)?.status).toBe('queued_on_turn')
  })

  it('preserves a started writer on queue receipt and parent background stop', async () => {
    const { repo, sessionId, lead, delegationId, queue } = await pendingWriter()
    repo.prepareDelegationApproval(delegationId, true)
    repo.recordDelegationDecision({
      sessionId,
      delegationId,
      decision: 'allow_once',
      expectedPromptId: repo.getRoleDelegation(delegationId)!.approvalPrompt!.promptId,
      isGitRepo: true,
    })
    const writer = repo.beginDelegatedSpecialistRun({
      delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    if (!writer.ok) throw new Error(writer.reason)
    queue()
    expect(repo.readReceivedInput(sessionId)?.metadata.supersededDelegations).toBeUndefined()
    repo.cancelDelegationsForStop(sessionId, { scope: 'parent_background', runId: lead.id })
    expect(repo.getRoleDelegation(delegationId)).toMatchObject({
      status: 'running',
      specialistRunId: writer.run.id,
    })
  })

  it('checks a queued instruction inside the last specialist claim transaction', async () => {
    const { db, repo, delegationId, queue } = await pendingWriter()
    queue()
    // Model an older database where a receipt and a stale unclaimed write coexist.
    db.drizzle.run(
      sql`UPDATE role_delegations SET status='queued_on_turn', decline_code=NULL, resume_claimed_at=NULL WHERE id=${delegationId}`,
    )
    const result = repo.beginDelegatedSpecialistRun({
      delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(result).toMatchObject({
      ok: false,
      delegation: { status: 'cancelled', declineCode: 'superseded_by_user_input' },
    })
    expect(repo.getRoleDelegation(delegationId)?.specialistRunId).toBeUndefined()
  })

  it('distinguishes parent background, specialist and session Stop without crossing sibling scopes', async () => {
    const writer = await pendingWriter()
    writer.repo.cancelDelegationsForStop(writer.sessionId, {
      scope: 'parent_background',
      runId: randomUUID(),
    })
    expect(writer.repo.getRoleDelegation(writer.delegationId)?.status).toBe('queued_on_turn')
    writer.repo.cancelDelegationsForStop(writer.sessionId, {
      scope: 'parent_background',
      runId: writer.lead.id,
    })
    expect(writer.repo.getRoleDelegation(writer.delegationId)?.declineCode).toBe(
      'parent_background_stopped',
    )

    const { db, repo, sessionId, lead, ids, start } = await queuedBatch(3)
    const question = start(ids[0]!)
    if (!question.ok) throw new Error(question.reason)
    completeRun(db, sessionId, question.run.id, 'codex')
    repo.recordDelegationClarification({
      delegationId: ids[0]!,
      expectedSpecialistRunId: question.run.id,
      status: 'pending_user',
      question: 'Which section?',
    })
    const running = start(ids[1]!)
    if (!running.ok) throw new Error(running.reason)
    expect(
      repo.cancelDelegationsForStop(sessionId, { scope: 'parent_background', runId: lead.id })
        .cancelledIds,
    ).toEqual([])
    expect(repo.getRoleDelegation(ids[1]!)?.status).toBe('running')
    repo.cancelDelegationsForStop(sessionId, { scope: 'specialist', runId: running.run.id })
    expect(repo.getRoleDelegation(ids[1]!)?.declineCode).toBe('user_stopped_specialist')
    expect(repo.getRoleDelegation(ids[0]!)?.clarification?.status).toBe('pending_user')
    expect(repo.getRoleDelegation(ids[2]!)?.status).toBe('queued_on_turn')
    repo.cancelDelegationsForStop(sessionId, { scope: 'session' })
    expect(repo.getRoleDelegation(ids[2]!)?.declineCode).toBe('user_stopped_session')
  })

  it('clears the workflow anchor when a waiting writer is cancelled', async () => {
    const { db, repo, sessionId, lead, delegationId } = await pendingWriter()
    repo.writes.wait(delegationId)
    const taskNow = new Date().toISOString()
    const baseTask = {
      protocol: 'native-workflow-v1',
      kind: 'plan',
      revision: 1,
      owner: 'claude',
      reviewer: 'codex',
      task: 'Implement feature',
      stage: 'implement',
      actor: 'claude',
      status: 'waiting',
      automation: 'active',
      inputSequence: 0,
      handledInputSequence: 0,
      planVersion: 1,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
    }
    const taskId = randomUUID()
    db.drizzle.run(sql`
      INSERT INTO collaboration_tasks (id, session_id, state_json, active, updated_at)
      VALUES (${taskId}, ${sessionId}, ${JSON.stringify({ ...baseTask, id: taskId, sessionId, runId: lead.id, taskMessageId: lead.userMessageId, awaitingDelegationId: delegationId })}, 1, ${taskNow})
    `)

    repo.writes.cancelWaiting(sessionId, delegationId)
    expect(repo.collaboration(sessionId)?.awaitingDelegationId).toBeUndefined()
    expect(repo.getRoleDelegation(delegationId)?.status).toBe('cancelled')
  })
  it('supersedes task-mode awaiting write delegation and clears awaitingDelegationId while preserving read-only', async () => {
    const { db, repo, sessionId, lead, delegationId, queue } = await pendingWriter()
    repo.prepareDelegationApproval(delegationId, true)
    const taskNow = new Date().toISOString()
    const baseTask = {
      protocol: 'native-workflow-v1',
      kind: 'plan',
      revision: 1,
      owner: 'claude',
      reviewer: 'codex',
      task: 'Implement feature',
      stage: 'implement',
      actor: 'claude',
      status: 'waiting',
      automation: 'active',
      inputSequence: 0,
      handledInputSequence: 0,
      planVersion: 1,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
    }
    const taskId = randomUUID()
    db.drizzle.run(sql`
      INSERT INTO collaboration_tasks (id, session_id, state_json, active, updated_at)
      VALUES (${taskId}, ${sessionId}, ${JSON.stringify({ ...baseTask, id: taskId, sessionId, runId: lead.id, taskMessageId: lead.userMessageId, awaitingDelegationId: delegationId })}, 1, ${taskNow})
    `)
    expect(repo.collaboration(sessionId)?.awaitingDelegationId).toBe(delegationId)
    queue()
    expect(repo.getRoleDelegation(delegationId)).toMatchObject({
      status: 'cancelled',
      declineCode: 'superseded_by_user_input',
    })
    expect(repo.collaboration(sessionId)?.awaitingDelegationId).toBeUndefined()

    const roBatch = await queuedBatch(1)
    const roId = roBatch.ids[0]!
    roBatch.repo.prepareDelegationApproval(roId, true)
    const roTaskId = randomUUID()
    roBatch.db.drizzle.run(sql`
      INSERT INTO collaboration_tasks (id, session_id, state_json, active, updated_at)
      VALUES (${roTaskId}, ${roBatch.sessionId}, ${JSON.stringify({ ...baseTask, id: roTaskId, sessionId: roBatch.sessionId, runId: roBatch.lead.id, taskMessageId: roBatch.lead.userMessageId, awaitingDelegationId: roId })}, 1, ${taskNow})
    `)
    expect(roBatch.repo.collaboration(roBatch.sessionId)?.awaitingDelegationId).toBe(roId)
    const roMsgId = randomUUID()
    const { inputId: roInputId } = roBatch.repo.writeConversationInput(
      { type: 'begin', sessionId: roBatch.sessionId, clientMessageId: roMsgId },
      'sender',
    )
    roBatch.repo.writeConversationInput(
      {
        type: 'append',
        sessionId: roBatch.sessionId,
        inputId: roInputId,
        offset: 0,
        text: 'Follow-up instruction',
      },
      'sender',
    )
    roBatch.repo.writeConversationInput(
      { type: 'seal', sessionId: roBatch.sessionId, inputId: roInputId },
      'sender',
    )
    roBatch.repo.receiveQueuedInput(
      {
        sessionId: roBatch.sessionId,
        clientMessageId: roMsgId,
        inputId: roInputId,
        content: 'Follow-up instruction',
        commentIds: [],
        expectedCommentsRevision: roBatch.repo.read(roBatch.sessionId).commentsRevision,
      },
      roInputId,
      'claude',
      'sender',
      roBatch.lead.id,
      true,
    )
    expect(roBatch.repo.getRoleDelegation(roId)?.status).toBe('awaiting_approval')
    expect(roBatch.repo.collaboration(roBatch.sessionId)?.awaitingDelegationId).toBe(roId)
  })

  it('rejects new wake read-only delegation when a main user input is queued while preserving already-queued wake read-only', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
    })
    const repo = db.conversationRepository
    const lead = beginLeadRun(db, sessionId, 'First instruction')
    completeRun(db, sessionId, lead.id, 'claude')
    const beforeQueue = repo.enqueueWakeRoleDelegation({
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'claude:wake:before-queue',
      roleSlug: 'advisor',
      goal: 'Already queued read-only',
      doneCriteria: 'Report',
    })
    if (!beforeQueue.ok) throw new Error(beforeQueue.code)
    const nextMsgId = randomUUID()
    const { inputId } = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: nextMsgId },
      'sender',
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId, offset: 0, text: 'New user instruction' },
      'sender',
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId }, 'sender')
    repo.receiveQueuedInput(
      {
        sessionId,
        clientMessageId: nextMsgId,
        inputId,
        content: 'New user instruction',
        commentIds: [],
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      },
      inputId,
      'claude',
      'sender',
      lead.id,
      true,
    )
    const afterQueue = repo.enqueueWakeRoleDelegation({
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'claude:wake:after-queue',
      roleSlug: 'advisor',
      goal: 'Late wake read-only',
      doneCriteria: 'Report',
    })
    expect(afterQueue).toMatchObject({ ok: false, code: 'turn_superseded' })
    const launched = repo.beginDelegatedSpecialistRun({
      delegationId: beforeQueue.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(launched).toMatchObject({ ok: true })
  })

  it('shares one original definition across six active and ten queued tasks and releases it at settlement', async () => {
    const { db, repo, sessionId, ids, save, start, snapshots } = await queuedBatch()
    const original = db.sessionRepository.find(sessionId)!.settings.roles[0]!
    const active = ids.slice(0, 6).map((id) => start(id))
    save('Sensitive changed instructions')
    save('Changed twice')
    expect(snapshots()).toEqual([{ revision: original.definitionRevision }])
    const events = db.drizzle.all<{ payload: string }>(
      sql`SELECT payload FROM agent_event_journal WHERE event_type='delegation.role_changed' ORDER BY sequence`,
    )
    expect(events).toHaveLength(2)
    expect(JSON.parse(events[0]!.payload)).toMatchObject({
      running: 6,
      queued: 10,
      cancelled: 0,
      changedFields: ['model', 'effort', 'instructions'],
    })
    expect(JSON.stringify(events)).not.toContain('Sensitive')
    for (const [i, id] of ids.entries()) {
      const started = active[i] ?? start(id)
      if (!started.ok) throw new Error(started.reason)
      expect(started.executionRole).toEqual(original)
      expect(started.run.model).toBe(original.model)
      completeRun(db, sessionId, started.run.id, 'codex')
      repo.settleDelegatedSpecialistRun({
        delegationId: id,
        expectedSpecialistRunId: started.run.id,
        status: 'completed',
        outcomeKind: 'done',
      })
      expect(snapshots()).toHaveLength(i === 15 ? 0 : 1)
    }
    const resumed = repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })
    expect(resumed?.batchDelegations).toHaveLength(16)
    if (!resumed) throw new Error('Expected a resume')
    const next = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: resumed.run.userMessageId,
      parentRunId: resumed.run.id,
      nativeCallId: 'fresh',
      roleSlug: 'advisor',
      goal: 'Additional material',
      doneCriteria: 'Cite sources',
    })
    if (!next.ok) throw new Error(next.code)
    completeRun(db, sessionId, resumed.run.id, 'claude')
    repo.reconcileLeadTurnDelegations(resumed.run.id, { planSubmitted: false })
    expect(start(next.delegationId)).toMatchObject({
      ok: true,
      executionRole: { instructions: 'Changed twice', model: 'new-model', effort: 'high' },
    })
    expect(repo.beginDelegationResumeLeadRun({ delegationId: ids[1]! })).toBeUndefined()
  })

  it('keeps old settings across clarification, then explicitly stops only pending work', async () => {
    const { db, repo, sessionId, ids, save, start, snapshots } = await queuedBatch(2)
    const started = start(ids[0]!)
    if (!started.ok) throw new Error(started.reason)
    completeRun(db, sessionId, started.run.id, 'codex')
    repo.recordDelegationClarification({
      delegationId: ids[0]!,
      status: 'pending_user',
      question: 'Region?',
      expectedSpecialistRunId: started.run.id,
    })
    save('Updated instructions')
    repo.resolveDelegationClarification({
      sessionId,
      delegationId: ids[0]!,
      answer: 'Europe',
      resolvedBy: 'user',
    })
    const continued = repo.beginDelegatedSpecialistRun({
      delegationId: ids[0]!,
      authorization: { mode: 'user_approved' },
    })
    if (!continued.ok) throw new Error(continued.reason)
    expect(continued.executionRole).toEqual(started.executionRole)
    save('Stop old work', true)
    expect(snapshots()).toHaveLength(0)
    for (const id of ids)
      expect(repo.getRoleDelegation(id)).toMatchObject({
        status: 'cancelled',
        declineCode: 'user_stopped_role',
      })
    expect(repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })).toBeUndefined()
  })

  it('invalidates a pending Lead question on a CLI change and refuses a stale answer', async () => {
    const { db, repo, sessionId, ids, save, start, snapshots } = await queuedBatch(2)
    const started = start(ids[0]!)
    if (!started.ok) throw new Error(started.reason)
    completeRun(db, sessionId, started.run.id, 'codex')
    repo.recordDelegationClarification({
      delegationId: ids[0]!,
      status: 'pending_lead',
      question: 'Which document?',
      expectedSpecialistRunId: started.run.id,
    })
    save('Updated instructions')
    save('Different CLI', false, 'agy')
    save('Restored CLI')
    expect(snapshots()).toHaveLength(0)
    expect(() =>
      repo.resolveDelegationClarification({
        sessionId,
        delegationId: ids[0]!,
        answer: 'First',
        resolvedBy: 'lead',
      }),
    ).toThrow(/cancelled or settled/)
    expect(repo.getRoleDelegation(ids[0]!)).toMatchObject({
      status: 'cancelled',
      declineCode: 'role_definition_changed',
    })
  })

  it('closes a configuration-only cancellation even across restart', async () => {
    const { db, repo, ids, sessionId, save } = await queuedBatch()
    save('Switch providers', false, 'agy')
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
    for (const id of ids)
      expect(repo.getRoleDelegation(id)).toMatchObject({
        status: 'cancelled',
        declineCode: 'role_definition_changed',
      })
    repo.recoverCollaborationTasks()
    expect(repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })).toBeUndefined()
    expect(repo.read(sessionId).runs).toHaveLength(1)
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
    const plans = db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM role_delegations WHERE session_id=${sessionId} AND target_role_id='builtin:advisor' AND target_role_revision=1 AND status IN ('queued_on_turn','approved','awaiting_approval','running') LIMIT 1`,
    )
    expect(plans.map((row) => row.detail).join(' ')).toContain(
      'role_delegations_active_role_revision_idx',
    )
  })

  it('publishes the whole batch when saving stops sixteen unstarted consultations', async () => {
    const { affected, repo, sessionId, save } = await queuedBatch()
    save('Cancel old tasks', true)
    const patch = repo.metadataPatch(sessionId, {
      fanoutBatchId: affected[0],
    })
    expect(patch.fanoutBatch?.members).toHaveLength(16)
    expect(
      patch.fanoutBatch?.members.every(
        (member) =>
          member.status === 'cancelled' && member.terminationReason === 'user_stopped_role',
      ),
    ).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(patch.fanoutBatch))).toBeLessThanOrEqual(8192)
    expect(Buffer.byteLength(JSON.stringify(patch))).toBeLessThanOrEqual(65536)
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
  })

  it('delivers mixed results despite a queued follow-up and permits a proven unsent retry', async () => {
    const { db, repo, ids, sessionId, lead, start, save } = await queuedBatch()
    for (const id of ids.slice(0, 15)) {
      const run = start(id)
      if (!run.ok) throw new Error(run.reason)
      completeRun(db, sessionId, run.run.id, 'codex', 'Original report')
      repo.settleDelegatedSpecialistRun({
        delegationId: id,
        expectedSpecialistRunId: run.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Original report',
      })
    }
    const clientMessageId = randomUUID(),
      key = randomUUID()
    const { inputId } = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId },
      key,
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId, offset: 0, text: 'Follow up' },
      key,
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId }, key)
    const drafts = repo.readPage({ scope: 'drafts', sessionId })
    if (drafts.scope !== 'drafts') throw new Error('Missing draft page')
    repo.receiveQueuedInput(
      {
        sessionId,
        clientMessageId,
        content: '',
        inputId,
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
      },
      inputId,
      'claude',
      key,
      lead.id,
      true,
    )
    save('Switch', false, 'agy')
    const delegationId = ids[0]!
    const first = repo.beginDelegationResumeLeadRun({ delegationId })!
    expect(first.run.dispatchPhase).toBe('not_sent')
    expect(
      repo.revertUnstartedDelegationResumeLeadRun({
        sessionId,
        delegationId,
        runId: first.run.id,
        reason: 'Preparation failed',
      }).reverted,
    ).toBe(true)
    expect(repo.retryDelegationResume({ sessionId, delegationId }).action).toBe('retried')
    const retry = repo.beginDelegationResumeLeadRun({ delegationId })
    expect(retry?.batchDelegations).toHaveLength(16)
    expect(
      retry?.batchDelegations?.filter((item) => item.delegation.status === 'completed'),
    ).toHaveLength(15)
    expect(retry?.batchDelegations?.at(-1)?.delegation.status).toBe('cancelled')
    expect(repo.read(sessionId).runs.filter((r) => r.roleId !== 'lead')).toHaveLength(15)
  })

  it('keeps the terminal projection and closes both questions when every specialist has parked', async () => {
    const { db, repo, sessionId, ids, start, save, affected } = await queuedBatch(2)
    for (const delegationId of ids) {
      const run = start(delegationId)
      if (!run.ok) throw new Error(run.reason)
      completeRun(db, sessionId, run.run.id, 'codex')
      repo.recordDelegationClarification({
        delegationId,
        expectedSpecialistRunId: run.run.id,
        status: 'pending_user',
        question: 'Which section?',
      })
    }
    save('Stop waiting', true)
    const patch = repo.metadataPatch(sessionId, {
      fanoutBatchId: affected[0],
    })
    expect(patch.fanoutBatch?.members).toHaveLength(2)
    expect(
      patch.fanoutBatch?.members.every(
        (m) =>
          m.specialistRunId &&
          m.terminationReason === 'user_stopped_role' &&
          !m.clarificationStatus,
      ),
    ).toBe(true)
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
  })

  it('respects Stop between system cancellation and delivery', async () => {
    const { repo, ids, sessionId, save } = await queuedBatch(2)
    save('Switch providers', false, 'agy')
    repo.cancelDelegationsForStop(sessionId, { scope: 'session' })
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
    expect(repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })).toBeUndefined()
    expect(() => repo.retryDelegationResume({ sessionId, delegationId: ids[0]! })).toThrow(
      /Stopped delegations/,
    )
  })

  it('discards normal batch delivery after a new binding without reopening specialist work', async () => {
    const { db, repo, ids, sessionId, start } = await queuedBatch(2)
    for (const id of ids) {
      const run = start(id)
      if (!run.ok) throw new Error(run.reason)
      completeRun(db, sessionId, run.run.id, 'codex')
      repo.settleDelegatedSpecialistRun({
        delegationId: id,
        expectedSpecialistRunId: run.run.id,
        status: 'completed',
        outcomeKind: 'done',
      })
    }
    db.drizzle.run(
      sql`UPDATE native_agent_contexts SET binding_generation=binding_generation+1 WHERE session_id=${sessionId} AND role_id='lead'`,
    )
    expect(repo.beginDelegationResumeLeadRun({ delegationId: ids[0]! })).toBeUndefined()
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
  })

  it('recovers a shared definition after reopening SQLite and does not snapshot a no-op save', async () => {
    const filePath = await tempDbPath('pact-role-edit-')
    const { db, sessionId, save, ids, snapshots } = await queuedBatch(2, filePath)
    const session = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, session.settings, session.settingsRevision)
    expect(snapshots()).toHaveLength(0)
    save('Updated after queueing')
    databases.splice(databases.indexOf(db), 1)
    db.close()
    const reopened = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(reopened)
    const repo = reopened.conversationRepository
    const started = repo.beginDelegatedSpecialistRun({
      delegationId: ids[0]!,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(started).toMatchObject({ ok: true, executionRole: session.settings.roles[0] })
    repo.cancelDelegationsForStop(sessionId, { scope: 'session' })
    expect(reopened.drizzle.all(sql`SELECT revision FROM delegation_role_snapshots`)).toHaveLength(
      0,
    )
  })

  it('fails closed on a missing snapshot instead of substituting new instructions', async () => {
    const { db, start, ids, save } = await queuedBatch(1)
    save('Updated instructions')
    db.drizzle.run(sql`DELETE FROM delegation_role_snapshots`)
    expect(start(ids[0]!)).toMatchObject({ ok: false, reason: 'role_changed' })
  })

  async function completedAttempt(withSibling = false, filePath?: string) {
    const { db, sessionId } = await openMemoryDb({
      filePath,
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
    })
    const repo = db.conversationRepository
    const lead = beginLeadRun(db, sessionId, 'Review the evidence')
    const request = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'review',
      roleSlug: 'advisor',
      goal: 'Check sources',
      doneCriteria: 'Compare accounts',
    })
    if (!request.ok) throw new Error(request.code)
    const { delegationId } = request
    const sibling = withSibling
      ? repo.enqueueRoleDelegation({
          sessionId,
          rootUserMessageId: lead.userMessageId,
          parentRunId: lead.id,
          nativeCallId: 'other',
          roleSlug: 'advisor',
          goal: 'Check dates',
          doneCriteria: 'List dates',
        })
      : undefined
    if (sibling && !sibling.ok) throw new Error(sibling.code)
    completeRun(db, sessionId, lead.id, 'claude')
    repo.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
    const started = repo.beginDelegatedSpecialistRun({
      delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!started.ok) throw new Error(started.reason)
    completeRun(db, sessionId, started.run.id, 'codex', 'Evidence checked')
    if (sibling) {
      const other = repo.beginDelegatedSpecialistRun({
        delegationId: sibling.delegationId,
        authorization: { mode: 'auto', isGitRepo: false },
      })
      if (!other.ok) throw new Error(other.reason)
      completeRun(db, sessionId, other.run.id, 'codex', 'Dates checked')
      repo.settleDelegatedSpecialistRun({
        delegationId: sibling.delegationId,
        expectedSpecialistRunId: other.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Dates checked',
      })
    }
    return {
      db,
      repo,
      sessionId,
      delegationId,
      siblingId: sibling?.delegationId,
      specialistRunId: started.run.id,
    }
  }

  it('delivers late results behind a newer accepted cursor once, preserving root and Fork cut', async () => {
    const { db, repo, sessionId, delegationId, siblingId, specialistRunId } =
      await completedAttempt(true)
    const origin = repo.getRoleDelegation(delegationId)!
    expect(repo.beginDelegationResumeLeadRun({ delegationId: siblingId! })).toBeUndefined()
    const later = beginLeadRun(db, sessionId, 'Progress?', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    completeRun(db, sessionId, later.id, 'claude', 'Still checking')
    const cursor = repo.handoffRange(sessionId, 'claude', LEAD_ROLE_ID).afterSequence
    expect(cursor).toBeGreaterThan(0)
    repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Evidence checked',
    })
    expect(repo.getResultDelivery(delegationId)).toMatchObject({
      originRunId: origin.parentRunId,
      leadDeliveryState: 'pending',
      intentRevision: 1,
      triagedRevision: 0,
      resultRevision: 1,
    })
    expect(() =>
      repo.beginDelegationResumeLeadRun({ delegationId, expectedResultRevision: 2 }),
    ).toThrow(/changed during preparation/)
    db.drizzle.run(
      sql`UPDATE result_deliveries SET triaged_revision=1 WHERE task_id=${delegationId}`,
    )
    const resumed = repo.beginDelegationResumeLeadRun({ delegationId, expectedResultRevision: 1 })!
    expect(resumed.intentChanged).toBe(true)
    expect(resumed.strictFrozenResume).toBe(false)
    expect(resumed.freezeReason).toBeUndefined()
    expect(resumed.run.turnWriteAccess).toBe('write')
    expect(resumed.batchDelegations?.every((d) => d.reportRef !== undefined)).toBe(true)
    for (const id of [delegationId, siblingId!])
      expect(repo.getResultDelivery(id)).toMatchObject({
        leadDeliveryState: 'claimed',
        deliveryRunId: resumed.run.id,
        deliveryIntentRevision: 2,
        originRunId: origin.parentRunId,
      })
    expect(repo.getResultDelivery(delegationId)?.triagedRevision).toBe(1)
    repo.recordDispatch(resumed.run.id, 'possibly_sent')
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('unknown')
    completeRun(db, sessionId, resumed.run.id, 'claude', 'Final evidence')
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('accepted')
    const after = repo.handoffRange(sessionId, 'claude', LEAD_ROLE_ID)
    expect(after.afterSequence).toBe(cursor)
    expect(
      forkResponse(db.drizzle, resumed.run.id, after.throughSequence).deliveryCursor,
    ).toBeGreaterThanOrEqual(cursor)
    expect(repo.beginDelegationResumeLeadRun({ delegationId: siblingId! })).toBeUndefined()
  })

  it.each(['not_sent', 'effects_pending', 'possibly_sent', 'accepted'] as const)(
    'recovers a %s claim on disk without replay',
    async (phase) => {
      const filePath = await tempDbPath('pact-result-delivery-')
      const { db, repo, sessionId, delegationId, specialistRunId } = await completedAttempt(
        false,
        filePath,
      )
      repo.settleDelegatedSpecialistRun({
        delegationId,
        expectedSpecialistRunId: specialistRunId,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Evidence checked',
      })
      const resume = repo.beginDelegationResumeLeadRun({ delegationId })!
      if (phase === 'effects_pending') {
        repo.recordNativeEffects(resume.run.id, 'pending')
      } else if (phase !== 'not_sent') repo.recordDispatch(resume.run.id, phase)
      expect(repo.findRun(resume.run.id)?.dispatchPhase).toBe(
        phase === 'effects_pending' ? 'not_sent' : phase,
      )
      databases.splice(databases.indexOf(db), 1)
      db.close()
      const reopened = await PactDatabase.open({ filePath, migrationsFolder })
      databases.push(reopened)
      const recovered = reopened.conversationRepository
      recovered.recoverInterruptedRuns()
      recovered.recoverCollaborationTasks()
      expect(recovered.findRun(resume.run.id)?.nativeEffectsState).toBe(
        phase === 'effects_pending' ? 'unknown' : 'not_dispatched',
      )
      const receipt = recovered.getResultDelivery(delegationId)
      expect(receipt?.leadDeliveryState).toBe(
        phase === 'accepted' ? 'accepted' : phase === 'not_sent' ? 'pending' : 'unknown',
      )
      expect(receipt?.deliveryRunId).toBe(phase === 'not_sent' ? null : resume.run.id)
      expect(recovered.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
      expect(recovered.read(sessionId).runs).toHaveLength(3)
      expect(recovered.retryDelegationResume({ sessionId, delegationId }).action).toBe(
        phase === 'not_sent' ? 'retried' : 'already_resumed',
      )
    },
  )

  async function settledResults(withSibling = false) {
    const f = await completedAttempt(withSibling)
    f.repo.settleDelegatedSpecialistRun({
      delegationId: f.delegationId,
      expectedSpecialistRunId: f.specialistRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Evidence checked',
    })
    expect(f.repo.getResultDelivery(f.delegationId)?.leadDeliveryState).toBe('pending')
    return f
  }

  it('supersedes unclaimed results on archive and never revives them on restore', async () => {
    const { db, repo, sessionId, delegationId } = await settledResults()
    db.sessionRepository.archive(sessionId)
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('superseded')
    db.sessionRepository.restore(sessionId)
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('superseded')
    expect(repo.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
  })

  it('removes a paused Lead retry from the active summaries across archive and restore', async () => {
    const { db, repo, sessionId, delegationId } = await settledResults()
    const run = repo.beginDelegationResumeLeadRun({ delegationId })!.run
    expect(
      repo.revertUnstartedDelegationResumeLeadRun({
        sessionId,
        runId: run.id,
        reason: 'Preparation failed',
      }).reverted,
    ).toBe(true)
    const showsRetry = () => {
      const page = repo.readPage({ scope: 'messages', sessionId })
      if (page.scope !== 'messages') throw new Error('Expected a messages page')
      return (
        page.header.delegations?.some((row) => row.id === delegationId && !!row.resumeFailedAt) ??
        false
      )
    }
    expect(repo.getRoleDelegation(delegationId)).toMatchObject({
      resumeLeadRunId: null,
      resumeFailedAt: expect.any(String),
    })
    expect(showsRetry()).toBe(true)
    db.sessionRepository.archive(sessionId)
    db.sessionRepository.restore(sessionId)
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('superseded')
    expect(repo.getRoleDelegation(delegationId)).toMatchObject({
      resumeFailedAt: null,
      resumeFailureReason: null,
    })
    expect(showsRetry()).toBe(false)
    expect(() => repo.retryDelegationResume({ sessionId, delegationId })).toThrow(
      RunOperationConflictError,
    )
  })

  it('supersedes the result when a waiting implementation lacks user authority', async () => {
    const { db, repo, sessionId, delegationId } = await settledResults()
    const source = repo.getRoleDelegation(delegationId)!
    const task = {
      id: randomUUID(),
      sessionId,
      protocol: 'native-workflow-v1',
      kind: 'plan',
      revision: 1,
      owner: 'claude',
      reviewer: 'codex',
      task: 'Implement changes',
      stage: 'implement',
      actor: 'claude',
      status: 'waiting',
      automation: 'active',
      openMode: true,
      inputSequence: 0,
      handledInputSequence: 0,
      planVersion: 1,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
      runId: source.parentRunId,
      taskMessageId: source.rootUserMessageId,
      awaitingDelegationId: delegationId,
    }
    db.drizzle.run(sql`INSERT INTO collaboration_tasks (id,session_id,state_json,active,updated_at)
      VALUES (${task.id},${sessionId},${JSON.stringify(task)},1,${now})`)
    expect(repo.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
    expect(repo.collaboration(sessionId)).toMatchObject({
      status: 'waiting',
      automation: 'paused',
      pauseReason: 'user',
    })
    expect(repo.getResultDelivery(delegationId)).toMatchObject({
      leadDeliveryState: 'superseded',
      deliveryRunId: null,
    })
  })

  it('checks every delivery even for an apparently already-pending retry', async () => {
    const { db, repo, sessionId, delegationId, siblingId } = await settledResults(true)
    expect(repo.retryDelegationResume({ sessionId, delegationId }).action).toBe('already_pending')
    db.drizzle.run(
      sql`UPDATE result_deliveries SET lead_delivery_state='superseded' WHERE task_id=${siblingId!}`,
    )
    expect(() => repo.retryDelegationResume({ sessionId, delegationId })).toThrow(
      RunOperationConflictError,
    )
  })

  it('rejects a mixed pending and superseded retry before clearing any failure or emitting a retry event', async () => {
    const { db, repo, sessionId, delegationId, siblingId } = await settledResults(true)
    const run = repo.beginDelegationResumeLeadRun({ delegationId })!.run
    expect(
      repo.revertUnstartedDelegationResumeLeadRun({
        sessionId,
        runId: run.id,
        reason: 'Preparation failed',
      }).reverted,
    ).toBe(true)
    const failures = () =>
      [delegationId, siblingId!].map((id) => repo.getRoleDelegation(id)?.resumeFailedAt)
    const before = failures()
    expect(before.every(Boolean)).toBe(true)
    db.drizzle.run(
      sql`UPDATE result_deliveries SET lead_delivery_state='superseded' WHERE task_id=${siblingId!}`,
    )
    expect(() => repo.retryDelegationResume({ sessionId, delegationId })).toThrow(
      RunOperationConflictError,
    )
    expect(failures()).toEqual(before)
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('pending')
    expect(
      db.drizzle.all(sql`SELECT 1 FROM agent_event_journal WHERE session_id=${sessionId}
      AND event_type='delegation.lead_resume_retried'`),
    ).toHaveLength(0)
  })

  it('rolls back a partial batch claim and never revives a stopped pending delivery', async () => {
    const { db, repo, sessionId, delegationId, siblingId, specialistRunId } =
      await completedAttempt(true)
    repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Checks',
    })
    expect(() =>
      db.drizzle.transaction((tx) => {
        tx.run(
          sql`UPDATE result_deliveries SET lead_delivery_state='superseded' WHERE task_id=${siblingId!}`,
        )
        repo.beginDelegationResumeLeadRun({ delegationId })
      }),
    ).toThrow(/no longer pending/)
    expect(repo.getRoleDelegation(delegationId)?.resumeLeadRunId).toBeNull()
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('pending')
    expect(repo.read(sessionId).runs).toHaveLength(3)
    repo.cancelDelegationsForStop(sessionId, { scope: 'session' })
    expect(repo.getResultDelivery(delegationId)?.leadDeliveryState).toBe('superseded')
    expect(repo.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
  })

  it('permits explicit retry of a late, proven-unsent synthesis on the same binding', async () => {
    const { db, repo, sessionId, delegationId, specialistRunId } = await completedAttempt()
    const next = beginLeadRun(db, sessionId, 'Another question', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    completeRun(db, sessionId, next.id, 'claude')
    repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Ready',
    })
    const first = repo.beginDelegationResumeLeadRun({ delegationId })!
    expect(
      repo.revertUnstartedDelegationResumeLeadRun({
        sessionId,
        runId: first.run.id,
        reason: 'Before dispatch',
      }).reverted,
    ).toBe(true)
    expect(repo.getResultDelivery(delegationId)).toMatchObject({
      deliveryRunId: null,
      leadDeliveryState: 'pending',
    })
    expect(repo.retryDelegationResume({ sessionId, delegationId }).action).toBe('retried')
    const again = repo.beginDelegationResumeLeadRun({ delegationId, trigger: 'manual_retry' })!
    expect(again.intentChanged).toBe(true)
    expect(repo.getResultDelivery(delegationId)?.deliveryRunId).toBe(again.run.id)
    expect(again.run.id).not.toBe(first.run.id)
    expect(repo.getRoleDelegation(delegationId)?.specialistRunId).toBe(specialistRunId)
  })

  it('drops a late specialist question without losing workspace evidence', async () => {
    const { db, repo, sessionId, delegationId, specialistRunId } = await completedAttempt()
    db.drizzle.run(
      sql`UPDATE native_agent_contexts SET binding_generation=binding_generation+1 WHERE session_id=${sessionId} AND role_id='lead'`,
    )
    repo.recordDelegationClarification({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'pending_user',
      question: 'Which region?',
      repoModifiedPaths: ['artifact.txt'],
      repoModifiedTotalCount: 1,
    })
    const row = repo.getRoleDelegation(delegationId)
    expect(row).toMatchObject({
      status: 'cancelled',
      declineCode: 'turn_superseded',
      repoModifiedPaths: ['artifact.txt'],
    })
    expect(row?.clarification).toBeUndefined()
    expect(repo.findPendingDelegationForSession(sessionId)).toBeUndefined()
  })

  it('expires a parked question before a late answer can requeue it under a new Lead binding', async () => {
    const { db, repo, sessionId, delegationId, specialistRunId } = await completedAttempt()
    repo.recordDelegationClarification({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'pending_user',
      question: 'Which region?',
    })
    db.drizzle.run(
      sql`UPDATE native_agent_contexts SET binding_generation=binding_generation+1 WHERE session_id=${sessionId} AND role_id='lead'`,
    )
    const answer = repo.resolveDelegationClarification({
      sessionId,
      delegationId,
      answer: 'Europe',
      resolvedBy: 'user',
    })
    expect(answer.delegation.status).toBe('cancelled')
    expect(answer.delegation.clarification).toBeUndefined()
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
  })

  async function expireSilentQuestion(withSibling: boolean) {
    const { db, repo, sessionId, delegationId, specialistRunId, siblingId } =
      await completedAttempt(withSibling)
    repo.recordDelegationClarification({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'pending_lead',
      question: 'Which region?',
    })
    const silent = repo.beginFanoutClarificationLeadRun({ delegationId })
    expect(silent).toBeDefined()
    completeRun(db, sessionId, silent!.run.id, 'claude', 'Invalid reply')
    db.drizzle.run(
      sql`UPDATE native_agent_contexts SET binding_generation=binding_generation+1 WHERE session_id=${sessionId} AND role_id='lead'`,
    )
    const result = repo.settleDelegatedSpecialistRun({
      delegationId,
      expectedSpecialistRunId: specialistRunId,
      status: 'completed',
      outcomeKind: 'blocked',
      unansweredLead: true,
      resultSummary: 'Which region?',
    })
    expect(result.delegation).toMatchObject({
      status: 'cancelled',
      declineCode: 'turn_superseded',
    })
    return { repo, sessionId, delegationId, siblingId }
  }

  it('expires an unanswered silent clarification when the Lead binding changes', async () => {
    const { repo, sessionId, delegationId } = await expireSilentQuestion(false)
    expect(repo.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
    expect(repo.read(sessionId).runs).toHaveLength(3)
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
  })

  it('retains completed siblings without delivering a superseded batch to a new Lead', async () => {
    const { repo, sessionId, delegationId, siblingId } = await expireSilentQuestion(true)
    if (!siblingId) throw new Error('Expected a sibling')
    expect(repo.beginDelegationResumeLeadRun({ delegationId: siblingId })).toBeUndefined()
    expect(() => repo.retryDelegationResume({ sessionId, delegationId: siblingId })).toThrow(
      /superseded/,
    )
    expect(repo.getRoleDelegation(siblingId)).toMatchObject({
      status: 'completed',
      resultSummary: 'Dates checked',
    })

    expect(repo.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
    expect(repo.read(sessionId).runs).toHaveLength(4)
    expect(repo.listExecutableDelegationCandidates().items).toHaveLength(0)
  })

  it.each(['possibly_sent', 'accepted'] as const)(
    'retains a %s Lead resume without repeating dispatch or specialist work',
    async (phase) => {
      const { repo, sessionId, delegationId, specialistRunId } = await completedAttempt()
      repo.settleDelegatedSpecialistRun({
        delegationId,
        expectedSpecialistRunId: specialistRunId,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Evidence checked',
      })
      const resume = repo.beginDelegationResumeLeadRun({ delegationId })!
      repo.recordDispatch(resume.run.id, phase)
      expect(
        repo.revertUnstartedDelegationResumeLeadRun({
          sessionId,
          delegationId,
          runId: resume.run.id,
          reason: 'Interrupted delivery',
        }).reverted,
      ).toBe(false)
      expect(repo.retryDelegationResume({ sessionId, delegationId }).action).toBe('already_resumed')
      expect(repo.beginDelegationResumeLeadRun({ delegationId })).toBeUndefined()
      expect(repo.getRoleDelegation(delegationId)).toMatchObject({
        specialistRunId,
        resumeLeadRunId: resume.run.id,
        resultSummary: 'Evidence checked',
      })
      expect(repo.read(sessionId).runs).toHaveLength(3)
    },
  )
})

describe('Lead Read-only Mode: contracts, migration 0117, persistence guards & settlement', () => {
  it('upgrades 0131 read quota prompts without authorizing work, changing write limits or losing decision evidence', async () => {
    const filePath = await tempDbPath('pact-role-0132-')
    const raw = new Database(filePath)
    const sessionId = randomUUID(),
      projectId = randomUUID(),
      parent = randomUUID(),
      messageId = randomUUID()
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    const index = allMigrations.findIndex((m) =>
      m.sql.some((s) => s.includes('delegation.read_quota_retired')),
    )
    expect(index).toBe(132)
    try {
      raw.exec(
        'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      raw.transaction(() => {
        for (const migration of allMigrations.slice(0, index)) {
          for (const stmt of migration.sql) raw.exec(stmt)
          raw
            .prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES(?,?)')
            .run(migration.hash, migration.folderMillis)
        }
        raw
          .prepare(
            "INSERT INTO projects (id,name,directory_path,kind,created_at) VALUES (?,'Documents',?,'git',?)",
          )
          .run(projectId, '/tmp/pact-role-0132', now)
        raw
          .prepare(
            "INSERT INTO sessions (id,project_id,title,status,settings_revision,last_seen_message_sequence,created_at,updated_at) VALUES (?,?,'Session','idle',1,0,?,?)",
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            "INSERT INTO conversation_messages (id,session_id,role,content,state,sequence,created_at,updated_at) VALUES (?,?,'user','Review','complete',1,?,?)",
          )
          .run(messageId, sessionId, now, now)
        raw
          .prepare(
            "INSERT INTO agent_runs (id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,permission_mode,role_id,role_slug,role_capability,role_persistence,turn_write_access,created_at,updated_at) VALUES (?,?,?,'claude','completed',1,1,'ask','lead','lead','write','persistent','write',?,?)",
          )
          .run(parent, sessionId, messageId, now, now)
        const insert = raw.prepare(
          `INSERT INTO role_delegations (id,session_id,root_user_message_id,parent_run_id,native_call_id,turn_sequence_ordinal,target_role_id,target_role_slug,target_role_display_name,target_role_revision,target_agent_id,capability,role_persistence,turn_write_access,context_mode,goal,done_criteria,status,approval_kind,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'advisor','Advisor',1,'codex','read_only','ephemeral_cold','read_only','clean_brief','Review','Report',?,'limit_read_only',?,?)`,
        )
        for (const [i, id] of ids.entries())
          insert.run(
            id,
            sessionId,
            messageId,
            parent,
            'request-' + i,
            i + 1,
            BUILTIN_ADVISOR_ROLE_ID,
            i === 2 ? 'declined' : 'awaiting_approval',
            now,
            now,
          )
      })()
    } finally {
      raw.close()
    }
    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    for (const id of ids.slice(0, 2)) {
      expect(db.conversationRepository.getRoleDelegation(id)).toMatchObject({
        status: 'cancelled',
        declineCode: 'application_restarted',
      })
      expect(db.conversationRepository.getRoleDelegation(id)?.approvalPrompt).toBeUndefined()
    }
    expect(
      db.drizzle.all(sql`SELECT id FROM role_delegations WHERE approval_prompt_json IS NOT NULL`),
    ).toHaveLength(0)
    expect(db.conversationRepository.getRoleDelegation(ids[2]!)?.status).toBe('declined')
    expect(
      db.drizzle.all(
        sql`SELECT sequence FROM agent_event_journal WHERE session_id=${sessionId} AND event_type='delegation.read_quota_retired'`,
      ),
    ).toHaveLength(3)
    expect(
      db.drizzle.get(
        sql`SELECT delegation_limit_disabled AS disabled FROM sessions WHERE id=${sessionId}`,
      ),
    ).toEqual({ disabled: 0 })
    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
  })

  it('upgrades a populated 0116 database cleanly through 0117_lead_capability with CHECK constraints and foreign_key_check=[]', async () => {
    const filePath = await tempDbPath('pact-0116-to-0117-')
    const upTo0116 = allMigrations.slice(0, 117)
    expect(upTo0116.length).toBe(117)

    const raw = new Database(filePath)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      raw.exec(
        'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        for (const migration of upTo0116) {
          for (const stmt of migration.sql) raw.exec(stmt)
          raw
            .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
            .run(migration.hash, migration.folderMillis)
        }
        raw
          .prepare(
            `INSERT INTO default_session_settings (
               id, lead_agent_id, lead_model, lead_effort, lead_speed,
               running_message_policy, updated_at
             ) VALUES (1, 'codex', NULL, NULL, 'native', 'immediate_safe_point', ?)`,
          )
          .run(now)
        raw
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Upgrade 0116', '/upgrade/0116', 'git', now)
        raw
          .prepare(
            `INSERT INTO sessions (id, project_id, title, status, settings_revision, last_seen_message_sequence, created_at, updated_at)
             VALUES (?, ?, 'Pre-0117 Session', 'idle', 1, 0, ?, ?)`,
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            `INSERT INTO session_settings_revisions (
               session_id, revision, lead_agent_id, lead_model, lead_effort, lead_speed,
               lead_permission_mode, running_message_policy, created_at
             ) VALUES (?, 1, 'codex', NULL, NULL, 'native', 'full', 'immediate_safe_point', ?)`,
          )
          .run(sessionId, now)
        raw
          .prepare(
            `INSERT INTO session_roles (
               session_id, id, slug, is_builtin, display_name, specialty, capability,
               agent_id, model, effort, speed, instructions, position, definition_revision, created_at, updated_at
             ) VALUES (?, ?, 'advisor', 1, 'Chief Advisor', 'Reviews plans and code', 'read_only', 'claude', NULL, NULL, 'native', '', 0, 1, ?, ?)`,
          )
          .run(sessionId, BUILTIN_ADVISOR_ROLE_ID, now, now)
      })()
    } finally {
      raw.close()
    }

    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(db.defaultSessionSettingsRepository.read()?.settings.lead.capability).toBe('write')
    expect(db.sessionRepository.find(sessionId)?.settings.lead.capability).toBe('write')

    // CHECK constraint rejects invalid lead_capability values
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(
        sql`UPDATE default_session_settings SET lead_capability = 'invalid' WHERE id = 1`,
      ),
    )
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(
        sql`UPDATE session_settings_revisions SET lead_capability = 'invalid' WHERE session_id = ${sessionId}`,
      ),
    )
  })

  it('evaluates resolveLeadDelegationPolicy across all stages, modes, and role kinds, and checks compact roster dual-mode budget', () => {
    expect(resolveLeadDelegationPolicy({ roleId: 'custom-role', isSideChat: false })).toBe('none')
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, isSideChat: true })).toBe('none')
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, subagentDepth: 1 })).toBe('none')
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, isReviewCommand: true })).toBe(
      'none',
    )
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, isSideChat: false })).toBe(
      'all_roles',
    )
    expect(
      resolveLeadDelegationPolicy({
        roleId: LEAD_ROLE_ID,
        isSideChat: false,
        stage: 'plan',
      }),
    ).toBe('read_only_only')
    for (const stage of ['implement', 'repair', 'collaborate'] as const) {
      expect(
        resolveLeadDelegationPolicy({
          roleId: LEAD_ROLE_ID,
          isSideChat: false,
          stage,
          openMode: true,
          replyIntentKind: stage === 'collaborate' ? 'explanation_only' : undefined,
        }),
      ).toBe('all_roles')
    }
    for (const stage of ['plan_review', 'code_review', 'reply'] as const) {
      expect(
        resolveLeadDelegationPolicy({
          roleId: LEAD_ROLE_ID,
          isSideChat: false,
          stage,
        }),
      ).toBe('none')
    }
    expect(
      resolveLeadDelegationPolicy({
        roleId: LEAD_ROLE_ID,
        isSideChat: false,
        stage: 'implement',
        replyIntentKind: 'ask_only',
      }),
    ).toBe('none')

    const advisor = defaultBuiltInAdvisorRole('claude')
    const coder = makeCoderRole()
    expect(hasActiveWritableRole([advisor])).toBe(false)
    expect(hasActiveWritableRole([advisor, coder])).toBe(true)

    const roPrompt = buildLeadCompactRosterPrompt([advisor, coder], { leadReadOnly: true })
    expect(roPrompt).toContain('Lead coordinator mode (Read-only):')
    expect(roPrompt).toContain('@coder')
    const writePrompt = buildLeadCompactRosterPrompt([advisor, coder], { leadReadOnly: false })
    expect(writePrompt).not.toContain('Lead coordinator mode (Read-only):')

    // defaultSessionSettingsSchema validates the 4 KiB UTF-8 compact roster budget under BOTH modes
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: {
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          capability: 'read_only',
        },
        roles: [advisor, coder],
      }).success,
    ).toBe(true)
  })

  it('preserves existing lead.capability when omitted on save and enforces safe switching guards without wiping Lead context', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadCapability: 'read_only',
      leadPermissionMode: 'full',
    })

    // Default session settings preservation
    db.defaultSessionSettingsRepository.save({
      lead: {
        agentId: 'codex',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'read_only',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })
    db.defaultSessionSettingsRepository.save({
      lead: { agentId: 'codex', model: 'gpt-5', effort: null, speed: 'native' },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })
    expect(db.defaultSessionSettingsRepository.read()?.settings.lead.capability).toBe('read_only')

    // Session settings preservation when omitted
    const s1 = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: {
        agentId: 'codex',
        model: 'gpt-5',
        effort: null,
        speed: 'native',
        permissionMode: 'full',
      },
      roles: s1.settings.roles,
    })
    const s2 = db.sessionRepository.find(sessionId)!
    expect(s2.settings.lead.capability).toBe('read_only')

    // Active Lead run blocks lead.capability switch
    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Analyze codebase',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write', // Should be clamped to 'read_only'!
      settingsRevision: s2.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    // Verify beginRun monotonically clamped turnWriteAccess and persisted read-only state
    expect(leadRun.run.turnWriteAccess).toBe('read_only')
    expect(leadRun.run.roleCapability).toBe('read_only')
    const storedLeadRun = db.drizzle
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, leadRun.run.id))
      .get()
    expect(storedLeadRun?.turnWriteAccess).toBe('read_only')

    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: { ...s2.settings.lead, capability: 'write' },
        roles: s2.settings.roles,
      }),
    ).toThrow(SessionSettingsConflictError)

    // Complete Lead run with unsettled native effects ('pending') -> still blocks switch
    completeRun(db, sessionId, leadRun.run.id, 'codex', 'Report ready', 'pending')
    // Flip turnWriteAccess to write on that row to simulate unsettled Lead write effects
    db.drizzle
      .update(agentRuns)
      .set({ turnWriteAccess: 'write' })
      .where(eq(agentRuns.id, leadRun.run.id))
      .run()
    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: { ...s2.settings.lead, capability: 'write' },
        roles: s2.settings.roles,
      }),
    ).toThrow(SessionSettingsConflictError)

    // Settling native effects allows switching capability without breaking Lead native context
    db.conversationRepository.recordNativeEffects(leadRun.run.id, 'settled')
    const saved = db.sessionRepository.saveSettings(sessionId, {
      lead: { ...s2.settings.lead, capability: 'write' },
      roles: s2.settings.roles,
    })
    expect(saved.session.settings.lead.capability).toBe('write')
  })

  it('blocks execute and code-review fix under Read-only Lead with zero writers while allowing plan-review Update plan', async () => {
    const { db, sessionId } = await openMemoryDb({ leadCapability: 'read_only' })
    const taskId = randomUUID()
    const userMsgId = randomUUID()
    const planRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: userMsgId,
      content: '/plan Refactor parser',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        protocol: COLLABORATION_PROTOCOL,
        id: taskId,
        sessionId,
        kind: 'plan',
        revision: 0,
        owner: 'codex',
        reviewer: 'claude',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        task: 'Refactor parser',
        taskMessageId: userMsgId,
        stage: 'collaborate',
        actor: 'codex',
        status: 'running',
        automation: 'active',
        openMode: true,
        planAuthor: 'codex',
        runId: userMsgId,
        inputSequence: 0,
        handledInputSequence: 0,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    })
    db.conversationRepository.recordWorkflowPlan(planRun.run.id, {
      nativeId: 'plan-1',
      text: '# Plan v1\n\nRefactor parser cleanly.',
    })
    completeRun(db, sessionId, planRun.run.id, 'codex', 'Plan v1 drafted.')
    db.conversationRepository.finishCollaboration(planRun.run.id, true)

    // Advisor requests changes on Plan v1 -> plan-review Update plan (`fix`) MUST still be allowed with 0 writers
    const afterPlan = db.conversationRepository.collaboration(sessionId)!
    const revMsgId = randomUUID()
    const prepRev = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterPlan.id,
        revision: afterPlan.revision,
        clientMessageId: revMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const revRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: revMsgId,
      content: 'Review Plan v1.',
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 1,
      collaboration: prepRev.next!,
      expectedCollaborationRevision: afterPlan.revision,
      collaborationActionReceiptId: prepRev.receipt.id,
    })
    db.conversationRepository.writes.save({
      runId: revRun.run.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    db.conversationRepository.recordWorkflowReview(revRun.run.id, {
      verdict: 'changes_requested',
    })
    completeRun(db, sessionId, revRun.run.id, 'claude', 'Please clarify edge cases.')
    db.conversationRepository.finishCollaboration(revRun.run.id, true)

    const afterChanges = db.conversationRepository.collaboration(sessionId)!
    const updatePlanMsgId = randomUUID()
    const prepUpdatePlan = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterChanges.id,
        revision: afterChanges.revision,
        clientMessageId: updatePlanMsgId,
        action: 'fix',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepUpdatePlan.next?.stage).toBe('collaborate')
    const updatePlanRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: updatePlanMsgId,
      content: 'Update plan v2.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 2,
      collaboration: prepUpdatePlan.next!,
      expectedCollaborationRevision: afterChanges.revision,
      collaborationActionReceiptId: prepUpdatePlan.receipt.id,
    })
    db.conversationRepository.recordWorkflowPlan(updatePlanRun.run.id, {
      nativeId: 'plan-2',
      text: '# Plan v2\n\nClarified edge cases.',
    })
    completeRun(db, sessionId, updatePlanRun.run.id, 'codex', 'Updated Plan v2.')
    db.conversationRepository.finishCollaboration(updatePlanRun.run.id, true)

    // Advisor accepts Plan v2 -> `execute` (Implement plan) MUST throw when 0 writable roles exist
    const afterPlanV2 = db.conversationRepository.collaboration(sessionId)!
    const acceptMsgId = randomUUID()
    const prepAccept = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterPlanV2.id,
        revision: afterPlanV2.revision,
        clientMessageId: acceptMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const acceptRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: acceptMsgId,
      content: 'Review Plan v2.',
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 3,
      collaboration: prepAccept.next!,
      expectedCollaborationRevision: afterPlanV2.revision,
      collaborationActionReceiptId: prepAccept.receipt.id,
    })
    db.conversationRepository.writes.save({
      runId: acceptRun.run.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    db.conversationRepository.recordWorkflowReview(acceptRun.run.id, { verdict: 'accepted' })
    completeRun(db, sessionId, acceptRun.run.id, 'claude', 'Approved.')
    db.conversationRepository.finishCollaboration(acceptRun.run.id, true)

    const approvedTask = db.conversationRepository.collaboration(sessionId)!
    expect(() =>
      db.conversationRepository.prepareCollaborationAction(
        {
          sessionId,
          taskId: approvedTask.id,
          revision: approvedTask.revision,
          clientMessageId: randomUUID(),
          action: 'execute',
        },
        DEFAULT_COLLABORATION_LIMITS,
      ),
    ).toThrow(/Read-only|writable/iu)

    // Adding a writable @coder immediately unblocks `execute`
    const cur = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: cur.settings.lead,
      roles: [
        ...cur.settings.roles,
        { ...makeCoderRole(), definitionRevision: 1, retiredAt: null },
      ],
    })
    const prepExec = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: approvedTask.id,
        revision: approvedTask.revision,
        clientMessageId: randomUUID(),
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepExec.next?.stage).toBe('implement')
    db.conversationRepository.cancelPreparedCollaborationAction(prepExec.receipt.id)
  })

  it.each(['declined', 'conflict', 'partial', 'plan', 'revised'])(
    'enforces read-only settlement, multi-delegation review scope, inherited source auth, same-CLI routing, loop guard, and missing-batch fail-closed (%s)',
    checkReadOnlySettlement,
  )
  async function checkReadOnlySettlement(result: string) {
    const coder = makeCoderRole({ agentId: 'codex' }) // Same CLI as Lead ('codex')!
    const { db, projectId, sessionId } = await openMemoryDb({
      leadAgentId: 'codex',
      advisorAgentId: 'claude',
      leadCapability: 'read_only',
      extraRoles: [coder],
      projectKind: 'directory', // Non-Git!
    })

    // 1. Seed a Plan -> Approved -> Implement task in Open Mode so we test zero-delegation recovery too
    const taskId = randomUUID()
    const userMsgId = randomUUID()
    const planRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: userMsgId,
      content: 'Implement feature X cleanly',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        protocol: COLLABORATION_PROTOCOL,
        id: taskId,
        sessionId,
        kind: 'plan',
        revision: 0,
        owner: 'codex',
        reviewer: 'claude',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        task: 'Implement feature X cleanly',
        taskMessageId: userMsgId,
        stage: 'collaborate',
        actor: 'codex',
        status: 'running',
        automation: 'active',
        openMode: true,
        planAuthor: 'codex',
        runId: userMsgId,
        inputSequence: 0,
        handledInputSequence: 0,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    })
    db.conversationRepository.recordWorkflowPlan(planRun.run.id, {
      nativeId: 'open-plan-1',
      text: '# Open Plan\n\nStep 1: edit a.ts\nStep 2: edit b.ts',
    })
    completeRun(db, sessionId, planRun.run.id, 'codex', 'Open plan ready.')
    db.conversationRepository.finishCollaboration(planRun.run.id, true)

    // Advisor accepts Open Plan
    const afterPlan = db.conversationRepository.collaboration(sessionId)!
    const revMsgId = randomUUID()
    const prepRev = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterPlan.id,
        revision: afterPlan.revision,
        clientMessageId: revMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const revRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: revMsgId,
      content: 'Review Plan v1.',
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 1,
      collaboration: prepRev.next!,
      expectedCollaborationRevision: afterPlan.revision,
      collaborationActionReceiptId: prepRev.receipt.id,
    })
    db.conversationRepository.writes.save({
      runId: revRun.run.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    db.conversationRepository.recordWorkflowReview(revRun.run.id, {
      verdict: result === 'plan' ? 'changes_requested' : 'accepted',
    })
    completeRun(
      db,
      sessionId,
      revRun.run.id,
      'claude',
      result === 'plan' ? 'Update plan' : 'Approved open plan.',
    )
    db.conversationRepository.finishCollaboration(revRun.run.id, true)

    if (result === 'plan') return checkWriter(startFix())
    // Start Implement plan under Read-only Lead, complete WITHOUT delegating -> MUST remain recoverable!
    const approved = db.conversationRepository.collaboration(sessionId)!
    const zeroImplMsgId = randomUUID()
    const prepZeroImpl = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: approved.id,
        revision: approved.revision,
        clientMessageId: zeroImplMsgId,
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const zeroImplRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: zeroImplMsgId,
      content: 'Implement Plan v1.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 2,
      collaboration: prepZeroImpl.next!,
      expectedCollaborationRevision: approved.revision,
      collaborationActionReceiptId: prepZeroImpl.receipt.id,
    })
    completeRun(db, sessionId, zeroImplRun.run.id, 'codex', 'I forgot to delegate.')
    db.conversationRepository.finishCollaboration(zeroImplRun.run.id, true)

    const afterZeroImpl = db.conversationRepository.collaboration(sessionId)!
    expect(afterZeroImpl.review?.resolvedByRunId).toBeUndefined()
    expect(deriveCollaborationDecision(afterZeroImpl).availableActions).toContain('execute')

    // 2. Retry Implement plan: Read-only Lead delegates twice to same-CLI @coder, and also hits repeated-decline loop guard
    const realImplMsgId = randomUUID()
    const prepRealImpl = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterZeroImpl.id,
        revision: afterZeroImpl.revision,
        clientMessageId: realImplMsgId,
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const implRun1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: realImplMsgId,
      content: 'Implement Plan v1 now.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 3,
      collaboration: prepRealImpl.next!,
      expectedCollaborationRevision: afterZeroImpl.revision,
      collaborationActionReceiptId: prepRealImpl.receipt.id,
    })

    // First delegation to @coder (write) succeeds even though Lead's turnWriteAccess === 'read_only'!
    const del1 = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: implRun1.run.userMessageId,
      parentRunId: implRun1.run.id,
      nativeCallId: 'call-1',
      roleSlug: 'coder',
      goal: 'Edit a.ts',
      doneCriteria: 'a.ts updated',
    })
    expect(del1.ok).toBe(true)
    if (!del1.ok) throw new Error('expected del1 ok')
    completeRun(db, sessionId, implRun1.run.id, 'codex', 'Delegating part 1 to @coder.')
    db.conversationRepository.reconcileLeadTurnDelegations(implRun1.run.id, {
      planSubmitted: false,
    })
    db.conversationRepository.prepareDelegationApproval(del1.delegationId, false)
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: del1.delegationId,
      decision: 'allow_once',
      isGitRepo: false,
      expectedPromptId: db.conversationRepository.getRoleDelegation(del1.delegationId)!
        .approvalPrompt!.promptId,
    })
    const spec1 = db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: del1.delegationId,
      effectivePermissionMode: 'ask',
      authorization: { mode: 'user_approved', isGitRepo: false },
    })
    expect(spec1.ok).toBe(true)
    if (!spec1.ok) throw new Error('expected spec1 ok')

    // Delegated @coder inherits parent frozen Plan & workflow input read authorization!
    expect(
      db.conversationRepository.sourceDocumentAuthorized(
        spec1.run.id,
        afterZeroImpl.planReference!.document,
      ),
    ).toBe(true)
    const workflowInputs = db.conversationRepository.readWorkflowInputs(spec1.run.id)
    expect(workflowInputs.items.length).toBeGreaterThanOrEqual(1)

    db.conversationRepository.recordWorkspaceRecordingUnavailable(
      spec1.run.id,
      NON_GIT_RECORDING_UNAVAILABLE_REASON,
    )
    completeRun(db, sessionId, spec1.run.id, 'codex', 'Edited a.ts.')
    db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: del1.delegationId,
      status: 'completed',
      resultSummary: 'Edited a.ts',
    })

    // Resume Lead (still read_only) and delegate part 2 to @coder
    const resume1 = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: del1.delegationId,
    })
    expect(resume1?.run).toBeTruthy()
    if (!resume1) throw new Error('expected resume1')
    expect(resume1.run.turnWriteAccess).toBe('read_only')

    const del2 = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: resume1.run.userMessageId,
      parentRunId: resume1.run.id,
      nativeCallId: 'call-2',
      roleSlug: 'coder',
      goal: 'Edit b.ts',
      doneCriteria: 'b.ts updated',
    })
    expect(del2.ok).toBe(true)
    if (!del2.ok) throw new Error('expected del2 ok')
    completeRun(db, sessionId, resume1.run.id, 'codex', 'Delegating part 2 to @coder.')
    db.conversationRepository.reconcileLeadTurnDelegations(resume1.run.id, {
      planSubmitted: false,
    })
    db.conversationRepository.prepareDelegationApproval(del2.delegationId, false)
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: del2.delegationId,
      decision: 'allow_once',
      isGitRepo: false,
      expectedPromptId: db.conversationRepository.getRoleDelegation(del2.delegationId)!
        .approvalPrompt!.promptId,
    })
    const spec2 = db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: del2.delegationId,
      effectivePermissionMode: 'ask',
      authorization: { mode: 'user_approved', isGitRepo: false },
    })
    expect(spec2.ok).toBe(true)
    if (!spec2.ok) throw new Error('expected spec2 ok')
    db.conversationRepository.recordWorkspaceRecordingUnavailable(
      spec2.run.id,
      NON_GIT_RECORDING_UNAVAILABLE_REASON,
    )
    completeRun(db, sessionId, spec2.run.id, 'codex', 'Edited b.ts.')
    db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: del2.delegationId,
      status: 'completed',
      resultSummary: 'Edited b.ts',
    })

    const resume2 = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: del2.delegationId,
    })
    expect(resume2?.run).toBeTruthy()
    if (!resume2) throw new Error('expected resume2')

    // Complete Lead after 2 completed write delegations on non-Git project -> code change detected even without workspaceChangeSets!
    completeRun(db, sessionId, resume2.run.id, 'codex', 'Both parts implemented.')
    db.conversationRepository.finishCollaboration(resume2.run.id, true)
    const afterImpl = db.conversationRepository.collaboration(sessionId)!
    expect(afterImpl.codeRunId).toBe(spec2.run.id)
    expect(afterImpl.unreviewedCodeActor).toBe('codex')

    // Record workspace change evidence for both specialist runs -> code_review scope aggregates both in `delegatedChanges`!
    for (const specRunId of [spec1.run.id, spec2.run.id]) {
      db.drizzle
        .insert(workspaceChangeSets)
        .values({
          id: specRunId,
          runId: specRunId,
          sessionId,
          projectId,
          agentId: 'codex',
          root: '/tmp/pact-lead-ro',
          state: 'ready',
          fileCount: 1,
          additions: 5,
          deletions: 1,
          createdAt: now,
          finalizedAt: now,
          projectionPending: false,
          revision: 1,
        })
        .run()
    }

    // Code review action aggregates both delegated runs in reviewScopeRef!
    const codeRevMsgId = randomUUID()
    const prepCodeRev = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterImpl.id,
        revision: afterImpl.revision,
        clientMessageId: codeRevMsgId,
        action: 'review_code',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepCodeRev.next?.stage).toBe('code_review')
    const codeRevRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: codeRevMsgId,
      content: 'Review code changes.',
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 4,
      collaboration: prepCodeRev.next!,
      expectedCollaborationRevision: afterImpl.revision,
      collaborationActionReceiptId: prepCodeRev.receipt.id,
    })
    const codeRevTask = db.conversationRepository.collaboration(sessionId)!
    expect(codeRevTask.reviewScopeRef).toBeDefined()
    const scopePage = db.conversationRepository.readPage({
      scope: 'collaboration-text',
      sessionId,
      runId: codeRevRun.run.id,
      document: codeRevTask.reviewScopeRef!,
      offset: 0,
    })
    expect(scopePage.scope).toBe('collaboration-text')
    if (scopePage.scope !== 'collaboration-text') throw new Error('expected collaboration-text')
    const parsedScope: unknown = JSON.parse(scopePage.text)
    const delegatedChanges =
      typeof parsedScope === 'object' &&
      parsedScope !== null &&
      'delegatedChanges' in parsedScope &&
      Array.isArray(parsedScope.delegatedChanges)
        ? parsedScope.delegatedChanges
        : []
    const delegatedRunIds = delegatedChanges.map((entry: unknown) =>
      typeof entry === 'object' && entry !== null && 'runId' in entry ? entry.runId : undefined,
    )
    expect(delegatedRunIds).toEqual([spec1.run.id, spec2.run.id])

    // Advisor requests changes on code review -> Read-only Lead starts Fix issues, @coder is declined ->
    // 1) re-delegating to @coder on same root message returns `role_declined_on_message`
    // 2) completing Fix issues without any completed write delegation NEVER marks `resolvedByRunId`!
    db.conversationRepository.writes.save({
      runId: codeRevRun.run.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    db.conversationRepository.recordWorkflowReview(codeRevRun.run.id, {
      verdict: 'changes_requested',
    })
    completeRun(db, sessionId, codeRevRun.run.id, 'claude', 'Fix edge case in b.ts.')
    db.conversationRepository.finishCollaboration(codeRevRun.run.id, true)

    function startFix() {
      const afterCodeChanges = db.conversationRepository.collaboration(sessionId)!
      const fixMsgId = randomUUID()
      const prepFix = db.conversationRepository.prepareCollaborationAction(
        {
          sessionId,
          taskId: afterCodeChanges.id,
          revision: afterCodeChanges.revision,
          clientMessageId: fixMsgId,
          action: 'fix',
        },
        DEFAULT_COLLABORATION_LIMITS,
      )
      return db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: fixMsgId,
        content: 'Fix issues found in code review.',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
        commentIds: [],
        expectedCommentsRevision: result === 'plan' ? 2 : 5,
        collaboration: prepFix.next!,
        expectedCollaborationRevision: afterCodeChanges.revision,
        collaborationActionReceiptId: prepFix.receipt.id,
      })
    }
    const fixRun = startFix()
    function checkWriter(fix: ReturnType<typeof startFix>) {
      const repo = db.conversationRepository
      const perform = (lead: typeof fix.run, revised: boolean) => {
        const proposed = repo.enqueueRoleDelegation({
          sessionId,
          rootUserMessageId: lead.userMessageId,
          parentRunId: lead.id,
          nativeCallId: randomUUID(),
          roleSlug: 'coder',
          goal: revised ? 'Fix with revised scope' : 'Fix edge case',
          doneCriteria: 'Verified',
        })
        if (!proposed.ok) throw Error(proposed.message)
        const delegationId = proposed.delegationId
        completeRun(db, sessionId, lead.id, 'codex', 'Delegating')
        repo.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
        repo.prepareDelegationApproval(delegationId, false)
        repo.recordDelegationDecision({
          sessionId,
          delegationId,
          decision: 'allow_once',
          isGitRepo: false,
          expectedPromptId: repo.getRoleDelegation(delegationId)!.approvalPrompt!.promptId,
        })
        const spec = repo.beginDelegatedSpecialistRun({
          delegationId,
          effectivePermissionMode: 'ask',
          authorization: { mode: 'user_approved', isGitRepo: false },
        })
        if (!spec.ok) throw Error(spec.reason)
        completeRun(
          db,
          sessionId,
          spec.run.id,
          'codex',
          revised
            ? result === 'partial'
              ? 'Incomplete.\n<pact_outcome status="partial"/>'
              : 'Fixed'
            : 'Conflicting brief.\n<pact_outcome status="blocked" reason="brief_conflict"/>',
        )
        repo.settleDelegatedSpecialistRun({
          delegationId,
          status: 'completed',
          expectedSpecialistRunId: spec.run.id,
          outcomeKind: revised ? (result === 'partial' ? 'partial' : 'done') : 'blocked',
          outcomeCode: revised ? undefined : 'brief_conflict',
        })
        return repo.beginDelegationResumeLeadRun({ delegationId })!.run
      }
      const first = perform(fix.run, false)
      const last = result === 'revised' || result === 'partial' ? perform(first, true) : first
      completeRun(db, sessionId, last.id, 'codex', result === 'revised' ? 'Done' : 'What scope?')
      repo.finishCollaboration(last.id, true)
      const review = repo.collaboration(sessionId)!.review!
      expect(review.resolvedByRunId).toBe(result === 'revised' ? last.id : undefined)
      expect(collaborationAvailableActions(repo.collaboration(sessionId)!).includes('fix')).toBe(
        result !== 'revised',
      )
    }
    if (result !== 'declined') return checkWriter(fixRun)
    const declinedDel = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: fixRun.run.userMessageId,
      parentRunId: fixRun.run.id,
      nativeCallId: 'call-fix-decline',
      roleSlug: 'coder',
      goal: 'Fix edge case in b.ts',
      doneCriteria: 'Edge case handled',
    })
    expect(declinedDel.ok).toBe(true)
    if (!declinedDel.ok) throw new Error('expected declinedDel ok')
    completeRun(db, sessionId, fixRun.run.id, 'codex', 'Delegating fix to @coder.')
    db.conversationRepository.reconcileLeadTurnDelegations(fixRun.run.id, {
      planSubmitted: false,
    })
    db.conversationRepository.prepareDelegationApproval(declinedDel.delegationId, false)
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: declinedDel.delegationId,
      decision: 'decline',
      isGitRepo: false,
      expectedPromptId: db.conversationRepository.getRoleDelegation(declinedDel.delegationId)!
        .approvalPrompt!.promptId,
    })

    const resumeAfterDecline = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: declinedDel.delegationId,
    })
    expect(resumeAfterDecline?.run).toBeTruthy()
    if (!resumeAfterDecline) throw new Error('expected resumeAfterDecline')

    // Loop guard rejects re-delegating to declined @coder on the same root message
    const loopAttempt = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: resumeAfterDecline.run.userMessageId,
      parentRunId: resumeAfterDecline.run.id,
      nativeCallId: 'call-fix-loop',
      roleSlug: 'coder',
      goal: 'Try again to fix b.ts',
      doneCriteria: 'Edge case handled',
    })
    expect(loopAttempt).toMatchObject({
      ok: false,
      code: 'role_declined_on_message',
    })

    // Finishing the Fix run with zero completed write delegations keeps the finding UNRESOLVED!
    completeRun(
      db,
      sessionId,
      resumeAfterDecline.run.id,
      'codex',
      'User declined @coder so no files were modified.',
    )
    db.conversationRepository.finishCollaboration(resumeAfterDecline.run.id, true)
    const afterDeclinedFix = db.conversationRepository.collaboration(sessionId)!
    expect(afterDeclinedFix.review?.resolvedByRunId).toBeUndefined()

    // Missing root workflow batch fails closed on beginDelegationResumeLeadRun (pauses task with notice instead of picking an unrelated batch)
    const missingBatchFixMsgId = randomUUID()
    const prepMissingBatchFix = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterDeclinedFix.id,
        revision: afterDeclinedFix.revision,
        clientMessageId: missingBatchFixMsgId,
        action: 'fix',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const missingBatchRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: missingBatchFixMsgId,
      content: 'Missing batch check',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 6,
      collaboration: prepMissingBatchFix.next!,
      expectedCollaborationRevision: afterDeclinedFix.revision,
      collaborationActionReceiptId: prepMissingBatchFix.receipt.id,
    })
    const missingBatchDel = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: missingBatchRun.run.userMessageId,
      parentRunId: missingBatchRun.run.id,
      nativeCallId: 'call-missing-batch',
      roleSlug: 'advisor',
      goal: 'Quick review',
      doneCriteria: 'Summary',
    })
    expect(missingBatchDel.ok).toBe(true)
    if (!missingBatchDel.ok) throw new Error('expected missingBatchDel ok')
    completeRun(db, sessionId, missingBatchRun.run.id, 'codex', 'Waiting for advisor.')
    db.conversationRepository.finishCollaboration(missingBatchRun.run.id, true)
    db.conversationRepository.reconcileLeadTurnDelegations(missingBatchRun.run.id, {
      planSubmitted: false,
    })
    db.conversationRepository.prepareDelegationApproval(missingBatchDel.delegationId, true)
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: missingBatchDel.delegationId,
      decision: 'decline',
      isGitRepo: false,
      expectedPromptId: db.conversationRepository.getRoleDelegation(missingBatchDel.delegationId)!
        .approvalPrompt!.promptId,
    })
    // Simulate corrupted/deleted workflow input batches for this session
    db.drizzle
      .delete(conversationInputBatches)
      .where(eq(conversationInputBatches.sessionId, sessionId))
      .run()
    const failedClosedResume = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: missingBatchDel.delegationId,
    })
    expect(failedClosedResume).toBeUndefined()
    const pausedAfterMissingBatch = db.conversationRepository.collaboration(sessionId)!
    expect(pausedAfterMissingBatch.pauseReason).toBe('failure')
    expect(pausedAfterMissingBatch.notice).toMatch(/frozen workflow input batch/iu)
  }

  it('projects hasBrief on delegation summaries and serves full brief strictly scoped to the owning session', async () => {
    const { db, projectId, sessionId } = await openMemoryDb()
    const otherSessionId = randomUUID()
    db.sessionRepository.create(
      { id: otherSessionId, projectId, title: 'Other session', createdAt: now },
      {
        lead: {
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )

    const run = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Audit with brief',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run

    const fullBrief = 'Line 1: Context from Jenkins #57\nLine 2: Check hub topic and auth cookie'
    const enqueued = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: run.userMessageId,
      parentRunId: run.id,
      nativeCallId: 'call-brief-1',
      roleSlug: 'advisor',
      goal: 'Audit trace #57',
      doneCriteria: 'Return root cause',
      brief: fullBrief,
    })
    expect(enqueued.ok).toBe(true)
    if (!enqueued.ok) throw new Error('expected enqueued ok')

    const msgPage = db.conversationRepository.readPage({ scope: 'messages', sessionId })
    if (msgPage.scope !== 'messages') throw new Error('expected messages page')
    const summary = msgPage.header.delegations?.find((entry) => entry.id === enqueued.delegationId)
    expect(summary?.hasBrief).toBe(true)

    const ownBrief = db.conversationRepository.readPage({
      scope: 'delegation-brief',
      sessionId,
      delegationId: enqueued.delegationId,
    })
    expect(ownBrief).toEqual({
      scope: 'delegation-brief',
      sessionId,
      delegationId: enqueued.delegationId,
      brief: fullBrief,
    })

    // Cross-session read must never leak another session's brief!
    const crossSessionBrief = db.conversationRepository.readPage({
      scope: 'delegation-brief',
      sessionId: otherSessionId,
      delegationId: enqueued.delegationId,
    })
    expect(crossSessionBrief).toEqual({
      scope: 'delegation-brief',
      sessionId: otherSessionId,
      delegationId: enqueued.delegationId,
      brief: null,
    })
  })

  it('preserves queued read-only wake work during launch, /plan restart retry anchor recovery, and >4 settled pageDelegations hydration', async () => {
    // A new queued instruction cannot revoke a read-only wake delegation.
    const { db, sessionId } = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Check logs in background',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    completeRun(db, sessionId, lead.id, 'claude', 'Background started.')
    const wakeEnq = db.conversationRepository.enqueueWakeRoleDelegation({
      sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'claude:wake:tu-wake-1',
      roleSlug: 'advisor',
      goal: 'Review wake output',
      doneCriteria: 'Return findings',
    })
    expect(wakeEnq.ok).toBe(true)
    if (!wakeEnq.ok) throw new Error('expected wake enqueue')
    db.conversationRepository.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
    // User sends a follow-up message into the pending queue while specialist prep is in flight.
    const queuedClientMsgId = randomUUID()
    const queuedBody = db.conversationRepository.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: queuedClientMsgId },
      'owner-1',
    )
    db.conversationRepository.writeConversationInput(
      {
        type: 'append',
        sessionId,
        inputId: queuedBody.inputId,
        offset: 0,
        text: 'Actually cancel that and check auth instead',
      },
      'owner-1',
    )
    db.conversationRepository.writeConversationInput(
      { type: 'seal', sessionId, inputId: queuedBody.inputId },
      'owner-1',
    )
    db.conversationRepository.receiveQueuedInput(
      {
        sessionId,
        clientMessageId: queuedClientMsgId,
        content: '',
        inputId: queuedBody.inputId,
        commentIds: [],
        expectedCommentsRevision: 0,
        freezeDrafts: false,
      },
      queuedBody.inputId,
      'claude',
      'owner-1',
      lead.id,
    )
    const wakeLaunch = db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: wakeEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(wakeLaunch.ok).toBe(true)
    expect(db.conversationRepository.getRoleDelegation(wakeEnq.delegationId)?.status).toBe(
      'running',
    )
    expect(
      db.conversationRepository.countRootDelegationUsage(sessionId, lead.userMessageId)
        .readOnlyUsed,
    ).toBe(1)

    // 2. S1-4: /plan Lead resume failure -> recoverCollaborationTasks() sets pauseReason='restart' ->
    //    manual retryDelegationResume() restores awaitingDelegationId and beginDelegationResumeLeadRun creates Lead Run.
    const planEnv = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const planTaskId = randomUUID()
    const planClientMsgId = randomUUID()
    const planLead = planEnv.db.conversationRepository.beginRun({
      sessionId: planEnv.sessionId,
      clientMessageId: planClientMsgId,
      content: '/plan Refactor orchestration',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        id: planTaskId,
        sessionId: planEnv.sessionId,
        kind: 'plan',
        protocol: COLLABORATION_PROTOCOL,
        revision: 0,
        owner: 'claude',
        reviewer: 'codex',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        automation: 'active',
        inputSequence: 0,
        handledInputSequence: 0,
        stage: 'plan',
        actor: 'claude',
        status: 'running',
        task: '/plan Refactor orchestration',
        taskMessageId: planClientMsgId,
        runId: planClientMsgId,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    }).run
    const planDel = planEnv.db.conversationRepository.enqueueRoleDelegation({
      sessionId: planEnv.sessionId,
      rootUserMessageId: planLead.userMessageId,
      parentRunId: planLead.id,
      nativeCallId: 'plan-call-1',
      roleSlug: 'advisor',
      goal: 'Check schema',
      doneCriteria: 'Report schema',
    })
    expect(planDel.ok).toBe(true)
    if (!planDel.ok) throw new Error('expected plan delegation')
    completeRun(planEnv.db, planEnv.sessionId, planLead.id, 'claude', 'Delegating to advisor.')
    planEnv.db.conversationRepository.reconcileLeadTurnDelegations(planLead.id, {
      planSubmitted: false,
    })
    const planSpec = planEnv.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: planDel.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(planSpec.ok).toBe(true)
    if (!planSpec.ok) throw new Error('expected plan specialist')
    completeRun(planEnv.db, planEnv.sessionId, planSpec.run.id, 'codex', 'Schema checked.')
    planEnv.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: planDel.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Schema checked.',
    })
    planEnv.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: planDel.delegationId,
      reason: 'Transient prep timeout',
    })
    // Simulate application restart recovery rewriting pauseReason -> 'restart'.
    planEnv.db.conversationRepository.recoverCollaborationTasks()
    expect(planEnv.db.conversationRepository.collaboration(planEnv.sessionId)?.pauseReason).toBe(
      'restart',
    )
    const retried = planEnv.db.conversationRepository.retryDelegationResume({
      sessionId: planEnv.sessionId,
      delegationId: planDel.delegationId,
    })
    expect(retried.action).toBe('retried')
    expect(
      planEnv.db.conversationRepository.collaboration(planEnv.sessionId)?.awaitingDelegationId,
    ).toBe(planDel.delegationId)
    const resumedLead = planEnv.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: planDel.delegationId,
    })
    expect(resumedLead?.run.id).toBeTruthy()
    // Replaying retryDelegationResume while Lead Run is STILL active returns already_resumed!
    const liveReplay = planEnv.db.conversationRepository.retryDelegationResume({
      sessionId: planEnv.sessionId,
      delegationId: planDel.delegationId,
    })
    expect(liveReplay.action).toBe('already_resumed')

    // 3. S1-8: >4 settled specialists hydrate older blocked delegation via page.pageDelegations on reload.
    const histEnv = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const createdDelegationIds: string[] = []
    for (let idx = 0; idx < 5; idx += 1) {
      const turnLead = histEnv.db.conversationRepository.beginRun({
        sessionId: histEnv.sessionId,
        clientMessageId: randomUUID(),
        content: `Turn ${idx}`,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
        commentIds: [],
        expectedCommentsRevision: idx,
      }).run
      const del = histEnv.db.conversationRepository.enqueueRoleDelegation({
        sessionId: histEnv.sessionId,
        rootUserMessageId: turnLead.userMessageId,
        parentRunId: turnLead.id,
        nativeCallId: `hist-call-${idx}`,
        roleSlug: 'advisor',
        goal: `Check ${idx}`,
        doneCriteria: `Done ${idx}`,
        brief: `Brief for check ${idx}`,
      })
      if (!del.ok) throw new Error('expected hist delegation')
      createdDelegationIds.push(del.delegationId)
      completeRun(histEnv.db, histEnv.sessionId, turnLead.id, 'claude', `Lead ${idx}`)
      histEnv.db.conversationRepository.reconcileLeadTurnDelegations(turnLead.id, {
        planSubmitted: false,
      })
      const spec = histEnv.db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: del.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!spec.ok) throw new Error('expected hist spec')
      completeRun(histEnv.db, histEnv.sessionId, spec.run.id, 'codex', `Result ${idx}`)
      histEnv.db.conversationRepository.settleDelegatedSpecialistRun({
        delegationId: del.delegationId,
        status: 'completed',
        outcomeKind: idx === 0 ? 'blocked' : 'done',
        repoModifiedPaths: idx === 0 ? ['docs/leaked.log'] : undefined,
        resultSummary: `Summary ${idx}`,
      })
      const resumeRun = histEnv.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: del.delegationId,
      })
      if (resumeRun) {
        completeRun(histEnv.db, histEnv.sessionId, resumeRun.run.id, 'claude', `Synthesized ${idx}`)
      }
    }
    const page = histEnv.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: histEnv.sessionId,
    })
    if (page.scope !== 'messages') throw new Error('expected messages page')
    expect(page.header.delegations?.length ?? 0).toBeLessThanOrEqual(4)
    const oldestId = createdDelegationIds[0]!
    const combinedDelegations = [
      ...(page.header.delegations ?? []),
      ...(page.pageDelegations ?? []),
    ]
    const hydratedOldest = combinedDelegations.find((entry) => entry.id === oldestId)
    expect(hydratedOldest).toMatchObject({
      id: oldestId,
      outcomeKind: 'blocked',
      hasBrief: true,
      repoModifiedPaths: ['docs/leaked.log'],
    })

    // 4. R2-1B-8 & R3-1B-6: Verify SQLite query planner uses both 0129 partial indexes on the
    //    EXACT hot predicates from activeDelegationSummaries (with zero TEMP B-TREE).
    const failedPlan = histEnv.db.drizzle
      .all(
        sql`EXPLAIN QUERY PLAN SELECT id FROM role_delegations WHERE session_id = ${histEnv.sessionId} AND resume_failed_at IS NOT NULL AND resume_lead_run_id IS NULL ORDER BY updated_at DESC, id DESC LIMIT 4`,
      )
      .map((r) => JSON.stringify(r))
      .join('\n')
    expect(failedPlan).toContain('role_delegations_session_resume_failed_idx')
    expect(failedPlan).not.toContain('TEMP B-TREE')
    const settledPlan = histEnv.db.drizzle
      .all(
        sql`EXPLAIN QUERY PLAN SELECT id FROM role_delegations WHERE role_delegations.session_id = ${histEnv.sessionId} AND role_delegations.resume_claimed_at IS NOT NULL AND role_delegations.resume_failed_at IS NULL AND ((role_delegations.status IN ('completed', 'failed', 'declined') AND ((role_delegations.fanout_batch_id IS NOT NULL AND role_delegations.clarification_json IS NOT NULL) OR role_delegations.outcome_kind IS NOT NULL OR role_delegations.repo_modified_paths_json IS NOT NULL)) OR (role_delegations.status = 'cancelled' AND (role_delegations.repo_modified_paths_json IS NOT NULL OR role_delegations.decline_code = 'lead_cancelled'))) ORDER BY role_delegations.updated_at DESC, role_delegations.id DESC LIMIT 4`,
      )
      .map((r) => JSON.stringify(r))
      .join('\n')
    expect(settledPlan).toContain('role_delegations_session_settled_summary_idx')
    expect(settledPlan).not.toContain('TEMP B-TREE')

    // 5. R3-1B-1: One-time 0128->0129 migration backfill restores pre-0129 resume failures while
    //    excluding stopped rows, AND post-0129 Stop revocations stay permanently revoked across restarts.
    const migDir = await mkdtemp(join(tmpdir(), 'pact-0129-upgrade-'))
    directories.push(migDir)
    const migFile = join(migDir, 'upgrade.sqlite')
    const rawPre = new Database(migFile)
    const upProjId = randomUUID()
    const upSessId = randomUUID()
    const upUserMsg1 = randomUUID()
    const upUserMsg2 = randomUUID()
    const upLead1 = randomUUID()
    const upSpec1 = randomUUID()
    const upDelStopped = randomUUID()
    const upLead2 = randomUUID()
    const upSpec2 = randomUUID()
    const upDelAuthentic = randomUUID()
    try {
      rawPre.exec(
        'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      const idx0129 = allMigrations.findIndex((migration) =>
        migration.sql.some((statement) =>
          statement.includes('role_delegations_session_resume_failed_idx'),
        ),
      )
      expect(idx0129).toBeGreaterThan(0)
      const pre0129Migrations = allMigrations.slice(0, idx0129)
      rawPre.transaction(() => {
        for (const migration of pre0129Migrations) {
          for (const statement of migration.sql) rawPre.exec(statement)
          rawPre
            .prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)')
            .run(migration.hash, migration.folderMillis)
        }
        rawPre
          .prepare(
            `INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, 'git', ?)`,
          )
          .run(upProjId, 'UpProj', migDir, now)
        rawPre
          .prepare(
            `INSERT INTO sessions (id, project_id, title, status, settings_revision, last_seen_message_sequence, created_at, updated_at) VALUES (?, ?, 'UpSess', 'idle', 1, 0, ?, ?)`,
          )
          .run(upSessId, upProjId, now, now)
        for (const [idx, [msgId, text]] of (
          [
            [upUserMsg1, 'turn 1'],
            [upUserMsg2, 'turn 2'],
          ] as const
        ).entries()) {
          rawPre
            .prepare(
              `INSERT INTO conversation_messages (id, session_id, role, agent_id, content, state, sequence, created_at, updated_at) VALUES (?, ?, 'user', NULL, ?, 'complete', ?, ?, ?)`,
            )
            .run(msgId, upSessId, text, idx + 1, now, now)
        }
        for (const [runId, msgId, roleId, roleSlug, cap, persist] of [
          [upLead1, upUserMsg1, LEAD_ROLE_ID, 'lead', 'write', 'persistent'],
          [upSpec1, upUserMsg1, BUILTIN_ADVISOR_ROLE_ID, 'advisor', 'read_only', 'ephemeral_cold'],
          [upLead2, upUserMsg2, LEAD_ROLE_ID, 'lead', 'write', 'persistent'],
          [upSpec2, upUserMsg2, BUILTIN_ADVISOR_ROLE_ID, 'advisor', 'read_only', 'ephemeral_cold'],
        ] as const) {
          rawPre
            .prepare(
              `INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, permission_mode, role_id, role_slug, role_capability, role_persistence, turn_write_access, created_at, updated_at) VALUES (?, ?, ?, 'claude', 'completed', 1, 1, 'ask', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(runId, upSessId, msgId, roleId, roleSlug, cap, persist, cap, now, now)
        }
        rawPre
          .prepare(
            `INSERT INTO role_delegations (id, session_id, root_user_message_id, parent_run_id, specialist_run_id, native_call_id, turn_sequence_ordinal, target_role_id, target_role_slug, target_role_display_name, target_role_revision, target_agent_id, capability, role_persistence, turn_write_access, context_mode, goal, done_criteria, status, decline_reason, resume_claimed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'call-stopped', 0, ?, 'advisor', 'Advisor', 1, 'codex', 'read_only', 'ephemeral_cold', 'read_only', 'clean_brief', 'Check', 'Done', 'completed', 'user_stopped', ?, ?, ?)`,
          )
          .run(
            upDelStopped,
            upSessId,
            upUserMsg1,
            upLead1,
            upSpec1,
            BUILTIN_ADVISOR_ROLE_ID,
            now,
            now,
            now,
          )
        rawPre
          .prepare(
            `INSERT INTO role_delegations (id, session_id, root_user_message_id, parent_run_id, specialist_run_id, native_call_id, turn_sequence_ordinal, target_role_id, target_role_slug, target_role_display_name, target_role_revision, target_agent_id, capability, role_persistence, turn_write_access, context_mode, goal, done_criteria, status, resume_claimed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'call-failed', 0, ?, 'advisor', 'Advisor', 1, 'codex', 'read_only', 'ephemeral_cold', 'read_only', 'clean_brief', 'Check', 'Done', 'completed', ?, ?, ?)`,
          )
          .run(
            upDelAuthentic,
            upSessId,
            upUserMsg2,
            upLead2,
            upSpec2,
            BUILTIN_ADVISOR_ROLE_ID,
            now,
            now,
            now,
          )
        rawPre
          .prepare(
            `INSERT INTO agent_event_journal (session_id, sequence, run_id, event_type, payload, created_at) VALUES (?, 1, ?, 'delegation.lead_resume_failed', ?, ?)`,
          )
          .run(
            upSessId,
            upSpec2,
            JSON.stringify({ delegationId: upDelAuthentic, reason: 'CLI offline before upgrade' }),
            now,
          )
      })()
    } finally {
      rawPre.close()
    }
    const upgradedDb = await PactDatabase.open({ filePath: migFile, migrationsFolder })
    databases.push(upgradedDb)
    expect(
      upgradedDb.conversationRepository.getRoleDelegation(upDelAuthentic)?.resumeFailedAt,
    ).toBeTruthy()
    expect(
      upgradedDb.conversationRepository.getRoleDelegation(upDelStopped)?.resumeFailedAt,
    ).toBeNull()
    // Post-0129 Stop permanently revokes retry eligibility even across repeated restarts!
    upgradedDb.conversationRepository.cancelDelegationsForStop(upSessId, { scope: 'session' })
    upgradedDb.conversationRepository.recoverCollaborationTasks()
    upgradedDb.conversationRepository.recoverCollaborationTasks()
    expect(
      upgradedDb.conversationRepository.getRoleDelegation(upDelAuthentic)?.resumeFailedAt,
    ).toBeNull()
    expect(() =>
      upgradedDb.conversationRepository.retryDelegationResume({
        sessionId: upSessId,
        delegationId: upDelAuthentic,
      }),
    ).toThrow(/not waiting for resume recovery/iu)

    // 6. R3-1B-2/3/4: Stale specialist Run A replay cannot affect Run B; absorbed Steer on Lead
    //    Run A never supersedes Run B's delegations; 65+65 disjoint & overlapping paths preserve exact count.
    const r3Env = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const leadA = r3Env.db.conversationRepository.beginRun({
      sessionId: r3Env.sessionId,
      clientMessageId: randomUUID(),
      content: 'Root user prompt',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    // Insert a Steer user message absorbed by Lead Run A (so conversation_messages has a newer user row!)
    r3Env.db.drizzle
      .insert(conversationMessages)
      .values({
        id: randomUUID(),
        sessionId: r3Env.sessionId,
        runId: leadA.id,
        role: 'user',
        content: 'Mid-turn steer absorbed by Run A',
        state: 'complete',
        sequence: 99,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    const delA = r3Env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: r3Env.sessionId,
      rootUserMessageId: leadA.userMessageId,
      parentRunId: leadA.id,
      nativeCallId: 'r3-call-a',
      roleSlug: 'advisor',
      goal: 'Check A',
      doneCriteria: 'Done A',
    })
    if (!delA.ok) throw new Error('expected delA')
    completeRun(r3Env.db, r3Env.sessionId, leadA.id, 'claude', 'Lead A delegated.')
    r3Env.db.conversationRepository.reconcileLeadTurnDelegations(leadA.id, { planSubmitted: false })
    const specA = r3Env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: delA.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!specA.ok) throw new Error('expected specA')
    completeRun(r3Env.db, r3Env.sessionId, specA.run.id, 'codex', 'Need clarification.')
    // Attempt 1 writes 65 disjoint paths (including leading/trailing spaces & long shared prefix) and asks clarification
    const prefix130 = 'x'.repeat(130)
    const batch1Paths = [
      ` ${prefix130}/space-lead.ts `,
      `${prefix130}/alpha.ts`,
      ...Array.from({ length: 63 }, (_, i) => `b1/f-${String(i).padStart(2, '0')}.ts`),
    ]
    r3Env.db.conversationRepository.recordDelegationClarification({
      delegationId: delA.delegationId,
      status: 'pending_user',
      question: 'Clarify scope?',
      expectedSpecialistRunId: specA.run.id,
      repoModifiedPaths: batch1Paths,
      repoModifiedTotalCount: 65,
    })
    r3Env.db.conversationRepository.resolveDelegationClarification({
      sessionId: r3Env.sessionId,
      delegationId: delA.delegationId,
      answer: 'Use strict mode',
      resolvedBy: 'user',
    })
    const specB = r3Env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: delA.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    if (!specB.ok) throw new Error('expected specB')
    // Stale replay from specA MUST NOT overwrite or settle specB!
    const staleSettle = r3Env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: delA.delegationId,
      status: 'failed',
      declineReason: 'stale_run_a',
      expectedSpecialistRunId: specA.run.id,
    })
    expect(staleSettle.updated).toBe(false)
    expect(r3Env.db.conversationRepository.getRoleDelegation(delA.delegationId)?.status).toBe(
      'running',
    )
    expect(
      r3Env.db.conversationRepository.recordDelegationClarification({
        delegationId: delA.delegationId,
        status: 'pending_user',
        question: 'Stale question from A',
        expectedSpecialistRunId: specA.run.id,
      }),
    ).toBeUndefined()
    // Attempt 2 writes 65 disjoint paths -> exact union count = 130 (no 129 truncation drift!)
    const batch2Paths = [
      `${prefix130}/beta.ts`,
      ...Array.from({ length: 64 }, (_, i) => `b2/g-${String(i).padStart(2, '0')}.ts`),
    ]
    completeRun(r3Env.db, r3Env.sessionId, specB.run.id, 'codex', 'Spec B done.')
    r3Env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: delA.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      expectedSpecialistRunId: specB.run.id,
      repoModifiedPaths: batch2Paths,
      repoModifiedTotalCount: 65,
      resultSummary: 'Done B',
    })
    const settledDelA = r3Env.db.conversationRepository.getRoleDelegation(delA.delegationId)!
    expect(settledDelA.repoModifiedCount).toBe(130)
    expect(settledDelA.repoModifiedPaths.length).toBeLessThanOrEqual(32)
    // Idempotent overlapping replay preserves 130 (never double-counts)
    r3Env.db.conversationRepository.recordDelegationRepoModifiedPaths(
      delA.delegationId,
      batch2Paths,
      65,
      specB.run.id,
    )
    expect(
      r3Env.db.conversationRepository.getRoleDelegation(delA.delegationId)?.repoModifiedCount,
    ).toBe(130)
    // Resume Lead as Run B -> Run B delegates again -> absorbed Steer from Run A MUST NOT supersede!
    const leadB = r3Env.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: delA.delegationId,
    })
    expect(leadB?.run.id).toBeTruthy()
    const delB = r3Env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: r3Env.sessionId,
      rootUserMessageId: leadB!.run.userMessageId,
      parentRunId: leadB!.run.id,
      nativeCallId: 'r3-call-b',
      roleSlug: 'advisor',
      goal: 'Check B after steer',
      doneCriteria: 'Done B',
    })
    if (!delB.ok) throw new Error('expected delB')
    completeRun(r3Env.db, r3Env.sessionId, leadB!.run.id, 'claude', 'Lead B delegated.')
    const recB = r3Env.db.conversationRepository.reconcileLeadTurnDelegations(leadB!.run.id, {
      planSubmitted: false,
    })
    expect(recB.supersededDelegationId).toBeUndefined()
    expect(recB.queuedDelegations?.length).toBe(1)

    // 7. R2-1B-6 & R2-1B-7: Stop-cancelled pending_user clarification is stripped from summary.
    const prefix120 = 'p'.repeat(120)
    const manyPaths = [
      `${prefix120}/file-alpha.ts`,
      `${prefix120}/file-beta.ts`,
      ...Array.from({ length: 31 }, (_, i) => `dir/file-${String(i).padStart(2, '0')}.ts`),
    ]
    const evEnv = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const evLead = evEnv.db.conversationRepository.beginRun({
      sessionId: evEnv.sessionId,
      clientMessageId: randomUUID(),
      content: 'Evidence test',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    const evDel = evEnv.db.conversationRepository.enqueueRoleDelegation({
      sessionId: evEnv.sessionId,
      rootUserMessageId: evLead.userMessageId,
      parentRunId: evLead.id,
      nativeCallId: 'ev-call-1',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!evDel.ok) throw new Error('expected evDel')
    completeRun(evEnv.db, evEnv.sessionId, evLead.id, 'claude', 'Lead ok')
    evEnv.db.conversationRepository.reconcileLeadTurnDelegations(evLead.id, {
      planSubmitted: false,
    })
    const evSpec = evEnv.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: evDel.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!evSpec.ok) throw new Error('expected evSpec')
    evEnv.db.conversationRepository.recordDelegationClarification({
      delegationId: evDel.delegationId,
      status: 'pending_user',
      question: 'Pick A or B?',
      repoModifiedPaths: manyPaths,
      repoModifiedTotalCount: 33,
      expectedSpecialistRunId: evSpec.run.id,
    })
    // Simulate restart cancelling awaiting_approval while pending_user clarification existed.
    evEnv.db.conversationRepository.recoverCollaborationTasks()
    const evPage = evEnv.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: evEnv.sessionId,
    })
    if (evPage.scope !== 'messages') throw new Error('expected messages page')
    const evSummary = [
      ...(evPage.header.delegations ?? []),
      ...(evPage.pageDelegations ?? []),
    ].find((entry) => entry.id === evDel.delegationId)
    expect(evSummary?.status).toBe('cancelled')
    expect(evSummary?.clarification).toBeUndefined()
    expect(evSummary?.repoModifiedCount).toBe(33)
    expect(evSummary?.repoModifiedPaths?.length).toBeLessThanOrEqual(32)

    // 8. R4-1B-3 / R4-1B-4 / R4-1B-5: pending_lead replay cannot settle `completed`, 1,025 distinct
    //    path hashes merge losslessly across two executions, and summary queries avoid `trim(brief)`.
    const r4Env = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const r4Lead = r4Env.db.conversationRepository.beginRun({
      sessionId: r4Env.sessionId,
      clientMessageId: randomUUID(),
      content: 'Round 4 persistence invariants',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    const r4Del = r4Env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: r4Env.sessionId,
      rootUserMessageId: r4Lead.userMessageId,
      parentRunId: r4Lead.id,
      nativeCallId: 'r4-call-1',
      roleSlug: 'advisor',
      goal: 'Audit',
      doneCriteria: 'Done',
      brief: 'B'.repeat(16 * 1024),
    })
    if (!r4Del.ok) throw new Error('expected r4Del')
    completeRun(r4Env.db, r4Env.sessionId, r4Lead.id, 'claude', 'Lead done')
    r4Env.db.conversationRepository.reconcileLeadTurnDelegations(r4Lead.id, {
      planSubmitted: false,
    })
    const r4SpecA = r4Env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: r4Del.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!r4SpecA.ok) throw new Error('expected r4SpecA')
    const hashesRun1 = Array.from(
      { length: 1_024 },
      (_, idx) => `a1${String(idx).padStart(14, '0')}`,
    )
    const hashesRun2 = [...hashesRun1.slice(0, 512), 'b200000000001025']
    r4Env.db.conversationRepository.recordDelegationClarification({
      delegationId: r4Del.delegationId,
      status: 'pending_lead',
      question: 'Confirm strict mode?',
      repoModifiedPaths: [' run1.txt'],
      repoModifiedPathHashes: hashesRun1,
      repoModifiedTotalCount: 1_024,
      expectedSpecialistRunId: r4SpecA.run.id,
    })
    // Replaying Run A settlement while pending_lead MUST NOT transition to `completed` or emit `delegation.completed`,
    // while still merging any late Layer-3 evidence idempotently!
    const replayWhilePending = r4Env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: r4Del.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Premature replay',
      repoModifiedPaths: ['run2.txt'],
      repoModifiedPathHashes: hashesRun2,
      repoModifiedTotalCount: hashesRun2.length,
      expectedSpecialistRunId: r4SpecA.run.id,
    })
    expect(replayWhilePending.updated).toBe(false)
    expect(replayWhilePending.evidenceUpdated).toBe(true)
    const afterReplay = r4Env.db.conversationRepository.getRoleDelegation(r4Del.delegationId)!
    expect(afterReplay.status).toBe('running')
    expect(afterReplay.clarification?.status).toBe('pending_lead')
    expect(afterReplay.repoModifiedCount).toBe(1_025)
    // Idempotent replay of Run 1 evidence preserves exact 1,025 count!
    r4Env.db.conversationRepository.recordDelegationRepoModifiedPaths(
      r4Del.delegationId,
      [' run1.txt'],
      1_024,
      r4SpecA.run.id,
      hashesRun1,
    )
    expect(
      r4Env.db.conversationRepository.getRoleDelegation(r4Del.delegationId)?.repoModifiedCount,
    ).toBe(1_025)
    // Summary readers return `hasBrief: true` without selecting the 16 KiB `brief` blob.
    const parentSummaries = r4Env.db.conversationRepository.listDelegationsForParentRun(r4Lead.id)
    const sessionSummaries = r4Env.db.conversationRepository.listDelegationsForSession(
      r4Env.sessionId,
    )
    expect(parentSummaries[0]?.hasBrief).toBe(true)
    expect(sessionSummaries[0]?.hasBrief).toBe(true)
    expect('brief' in (parentSummaries[0] ?? {})).toBe(false)
    expect('brief' in (sessionSummaries[0] ?? {})).toBe(false)
  }, 20_000)

  it('R5-1B regressions: mixed fan-out Stop clears residual resumeFailedAt, unstarted workflow resume reverts & cold-recovers, /plan restart pause stays retryable, and durable read-only audit survives replay', async () => {
    // 1. R5-1B-1: Mixed cancelled+completed batch Stop clears residual resumeFailedAt on cancelled rows.
    const env1 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead1 = env1.db.conversationRepository.beginRun({
      sessionId: env1.sessionId,
      clientMessageId: randomUUID(),
      content: 'Mixed fanout stop',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    const d1 = env1.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env1.sessionId,
      rootUserMessageId: lead1.userMessageId,
      parentRunId: lead1.id,
      nativeCallId: 'r5-b1-1',
      roleSlug: 'advisor',
      goal: 'A',
      doneCriteria: 'A done',
    })
    const d2 = env1.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env1.sessionId,
      rootUserMessageId: lead1.userMessageId,
      parentRunId: lead1.id,
      nativeCallId: 'r5-b1-2',
      roleSlug: 'advisor',
      goal: 'B',
      doneCriteria: 'B done',
    })
    if (!d1.ok || !d2.ok) throw new Error('expected fanout enqueues')
    completeRun(env1.db, env1.sessionId, lead1.id, 'claude', 'Lead delegated 2')
    env1.db.conversationRepository.reconcileLeadTurnDelegations(lead1.id, { planSubmitted: false })
    const s1 = env1.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    const s2 = env1.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!s1.ok || !s2.ok) throw new Error('expected specialist runs')
    completeRun(env1.db, env1.sessionId, s1.run.id, 'codex', 'A ok')
    env1.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'A ok',
    })
    env1.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: d2.delegationId,
      reason: 'transient pause',
    })
    env1.db.conversationRepository.cancelDelegationsForStop(env1.sessionId, { scope: 'session' })
    env1.db.conversationRepository.failRun(s2.run.id, 'user_stopped', 'Stopped by user', false)
    expect(env1.db.conversationRepository.getRoleDelegation(d2.delegationId)?.status).toBe(
      'cancelled',
    )
    expect(
      env1.db.conversationRepository.getRoleDelegation(d2.delegationId)?.resumeFailedAt,
    ).toBeNull()
    expect(() =>
      env1.db.conversationRepository.retryDelegationResume({
        sessionId: env1.sessionId,
        delegationId: d1.delegationId,
      }),
    ).toThrow('This delegation is not waiting for resume recovery.')

    // 2. R5-1B-2 & R5-1B-3: Unstarted workflow Lead resume recovers cleanly on restart, and /plan
    //    task paused with `pauseReason: 'restart'` stamps retryable `resumeFailedAt`.
    const env2 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const r5PlanClientMsgId = randomUUID()
    const planLead = env2.db.conversationRepository.beginRun({
      sessionId: env2.sessionId,
      clientMessageId: r5PlanClientMsgId,
      content: '/plan design',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        id: randomUUID(),
        sessionId: env2.sessionId,
        kind: 'plan',
        protocol: COLLABORATION_PROTOCOL,
        revision: 0,
        owner: 'claude',
        reviewer: 'codex',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        automation: 'active',
        inputSequence: 0,
        handledInputSequence: 0,
        stage: 'plan',
        actor: 'claude',
        status: 'running',
        task: '/plan design',
        taskMessageId: r5PlanClientMsgId,
        runId: r5PlanClientMsgId,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    }).run
    const dp = env2.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env2.sessionId,
      rootUserMessageId: planLead.userMessageId,
      parentRunId: planLead.id,
      nativeCallId: 'r5-plan-1',
      roleSlug: 'advisor',
      goal: 'Check plan constraints',
      doneCriteria: 'Constraints listed',
    })
    if (!dp.ok) throw new Error('expected dp')
    completeRun(env2.db, env2.sessionId, planLead.id, 'claude', 'Wait for advisor')
    env2.db.conversationRepository.reconcileLeadTurnDelegations(planLead.id, {
      planSubmitted: false,
    })
    const sp = env2.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: dp.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!sp.ok) throw new Error('expected sp')
    completeRun(env2.db, env2.sessionId, sp.run.id, 'codex', 'Constraints checked')
    env2.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: dp.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Constraints checked',
    })
    const resumed = env2.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: dp.delegationId,
    })
    expect(resumed?.run.id).toBeTruthy()
    // Simulate crash/failure before native dispatch -> recoverCollaborationTasks must revert link!
    env2.db.conversationRepository.failRun(
      resumed!.run.id,
      'runtime_incompatible',
      'Restarted before send',
      true,
    )
    env2.db.conversationRepository.recoverCollaborationTasks()
    const recoveredDel = env2.db.conversationRepository.getRoleDelegation(dp.delegationId)!
    expect(recoveredDel.resumeLeadRunId).toBeNull()
    expect(recoveredDel.resumeFailedAt).toBeTruthy()
    expect(env2.db.conversationRepository.collaboration(env2.sessionId)?.runId).toBe(planLead.id)

    // 3. R5-1B-4: Durable journal audit evidence survives cold replay.
    env2.db.conversationRepository.recordReadOnlyGitAuditRequired({
      sessionId: env2.sessionId,
      runId: sp.run.id,
      delegationId: dp.delegationId,
    })
    expect(env2.db.conversationRepository.readPersistedRunAuditEvidence(sp.run.id)).toMatchObject({
      gitAuditRequired: true,
      gitAuditResult: undefined,
    })
    env2.db.conversationRepository.recordReadOnlyGitAuditResult({
      sessionId: env2.sessionId,
      runId: sp.run.id,
      delegationId: dp.delegationId,
      outcome: {
        status: 'modified',
        paths: ['docs/out.log'],
        pathHashes: ['0123456789abcdef'],
        totalCount: 1,
      },
    })
    expect(env2.db.conversationRepository.readPersistedRunAuditEvidence(sp.run.id)).toMatchObject({
      gitAuditRequired: true,
      gitAuditResult: { status: 'modified', paths: ['docs/out.log'], totalCount: 1 },
    })

    // 4. R6-1B regressions:
    //    (a) Archived session with unstarted failed resumeLeadRunId is NEVER un-archived by recoverCollaborationTasks.
    const envArch = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const archLead = beginLeadRun(envArch.db, envArch.sessionId, 'Check logs')
    const archEnq = envArch.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envArch.sessionId,
      rootUserMessageId: archLead.userMessageId,
      parentRunId: archLead.id,
      nativeCallId: 'call-r6-arch',
      roleSlug: 'advisor',
      goal: 'Check logs',
      doneCriteria: 'Done',
    })
    if (!archEnq.ok) throw new Error('expected archEnq')
    completeRun(envArch.db, envArch.sessionId, archLead.id, 'claude', 'Delegated')
    envArch.db.conversationRepository.reconcileLeadTurnDelegations(archLead.id, {
      planSubmitted: false,
    })
    const archSpec = envArch.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: archEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!archSpec.ok) throw new Error('expected archSpec')
    completeRun(envArch.db, envArch.sessionId, archSpec.run.id, 'codex', 'Report')
    envArch.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: archEnq.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Report',
    })
    const archResumed = envArch.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: archEnq.delegationId,
    })
    expect(archResumed?.run.id).toBeTruthy()
    envArch.db.conversationRepository.failRun(
      archResumed!.run.id,
      'runtime_incompatible',
      'Failed before send',
      true,
    )
    envArch.db.sessionRepository.archive(envArch.sessionId)
    const archivedBefore = envArch.db.sessionRepository.find(envArch.sessionId)!
    expect(archivedBefore.status).toBe('archived')
    envArch.db.conversationRepository.recoverCollaborationTasks()
    const archivedAfter = envArch.db.sessionRepository.find(envArch.sessionId)!
    expect(archivedAfter.status).toBe('archived')
    expect(archivedAfter.archivedAt).toBe(archivedBefore.archivedAt)
    expect(
      envArch.db.conversationRepository.getRoleDelegation(archEnq.delegationId)?.resumeFailedAt,
    ).toBeNull()

    //    (b) Whole-session Stop BEFORE revert of an unstarted failed resumeLeadRunId revokes retry!
    const envStop = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const stopLead = beginLeadRun(envStop.db, envStop.sessionId, 'Inspect')
    const stopEnq = envStop.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envStop.sessionId,
      rootUserMessageId: stopLead.userMessageId,
      parentRunId: stopLead.id,
      nativeCallId: 'call-r6-stop-order',
      roleSlug: 'advisor',
      goal: 'Inspect',
      doneCriteria: 'Done',
    })
    if (!stopEnq.ok) throw new Error('expected stopEnq')
    completeRun(envStop.db, envStop.sessionId, stopLead.id, 'claude', 'Delegated')
    envStop.db.conversationRepository.reconcileLeadTurnDelegations(stopLead.id, {
      planSubmitted: false,
    })
    const stopSpec = envStop.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: stopEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!stopSpec.ok) throw new Error('expected stopSpec')
    completeRun(envStop.db, envStop.sessionId, stopSpec.run.id, 'codex', 'Report')
    envStop.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: stopEnq.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Report',
    })
    const stopResumed = envStop.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: stopEnq.delegationId,
    })
    envStop.db.conversationRepository.failRun(
      stopResumed!.run.id,
      'runtime_incompatible',
      'Failed before send',
      true,
    )
    envStop.db.conversationRepository.cancelDelegationsForStop(envStop.sessionId, {
      scope: 'session',
    })
    const afterStopDel = envStop.db.conversationRepository.getRoleDelegation(stopEnq.delegationId)!
    expect(afterStopDel.resumeLeadRunId).toBeNull()
    expect(afterStopDel.resumeFailedAt).toBeNull()
    expect(() =>
      envStop.db.conversationRepository.retryDelegationResume({
        sessionId: envStop.sessionId,
        delegationId: stopEnq.delegationId,
      }),
    ).toThrow(/not waiting for resume recovery/iu)

    //    (c) Approval deny counts in readPersistedRunAuditEvidence, while non-approval question/form cancel does NOT.
    envStop.db.conversationRepository.recordContextPermissions(
      envStop.sessionId,
      'codex',
      stopSpec.run.id,
      [],
      { permissionId: 'p-form-1', source: 'user', decision: 'cancel', interactionKind: 'form' },
    )
    envStop.db.conversationRepository.recordContextPermissions(
      envStop.sessionId,
      'codex',
      stopSpec.run.id,
      [],
      {
        permissionId: 'p-appr-1',
        source: 'user',
        decision: 'decline',
        actionKind: 'decline',
        interactionKind: 'approval',
      },
    )
    expect(
      envStop.db.conversationRepository.readPersistedRunAuditEvidence(stopSpec.run.id)
        .permissionDeniedCount,
    ).toBe(1)

    //    (d) Cancelled delegation receives modified paths atomically inside recordReadOnlyGitAuditResult.
    const envCanc = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const cancLead = beginLeadRun(envCanc.db, envCanc.sessionId, 'Check')
    const cancEnq = envCanc.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envCanc.sessionId,
      rootUserMessageId: cancLead.userMessageId,
      parentRunId: cancLead.id,
      nativeCallId: 'call-r6-canc-mod',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!cancEnq.ok) throw new Error('expected cancEnq')
    completeRun(envCanc.db, envCanc.sessionId, cancLead.id, 'claude', 'Delegated')
    envCanc.db.conversationRepository.reconcileLeadTurnDelegations(cancLead.id, {
      planSubmitted: false,
    })
    const cancSpec = envCanc.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: cancEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!cancSpec.ok) throw new Error('expected cancSpec')
    envCanc.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: cancEnq.delegationId,
      status: 'cancelled',
      declineCode: 'user_stopped',
    })
    envCanc.db.conversationRepository.recordReadOnlyGitAuditResult({
      sessionId: envCanc.sessionId,
      runId: cancSpec.run.id,
      delegationId: cancEnq.delegationId,
      outcome: {
        status: 'modified',
        paths: ['dirty.log'],
        pathHashes: ['fedcba9876543210'],
        totalCount: 1,
      },
    })
    const cancAfter = envCanc.db.conversationRepository.getRoleDelegation(cancEnq.delegationId)!
    expect(cancAfter.status).toBe('cancelled')
    expect(cancAfter.repoModifiedPaths).toEqual(['dirty.log'])
    expect(cancAfter.repoModifiedCount).toBe(1)

    //    (e) Writable Side Chat inherits parent `permissionMode: 'full'`; read-only Side Chat freezes to `'ask'`.
    const envSc = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      leadPermissionMode: 'full',
    })
    const parentMsg = beginLeadRun(envSc.db, envSc.sessionId, 'Root')
    completeRun(envSc.db, envSc.sessionId, parentMsg.id, 'claude', 'Root reply')
    const sc = envSc.db.conversationRepository.createSideChat({
      parentSessionId: envSc.sessionId,
      origin: 'btw',
      operationId: randomUUID(),
    })
    const scSession = envSc.db.sessionRepository.find(sc.sideChat.id)!
    const scWritable = beginLeadRun(envSc.db, sc.sideChat.id, 'Writable side chat turn', {
      settingsRevision: scSession.settingsRevision,
      roleId: LEAD_ROLE_ID,
      roleCapability: 'write',
      turnWriteAccess: 'write',
    })
    expect(scWritable.permissionMode).toBe('full')
    completeRun(envSc.db, sc.sideChat.id, scWritable.id, 'claude', 'Done')
    const scReadOnly = beginLeadRun(envSc.db, sc.sideChat.id, 'Read-only side chat turn', {
      agentId: 'codex',
      settingsRevision: scSession.settingsRevision,
      expectedCommentsRevision: 1,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
    })
    expect(scReadOnly.permissionMode).toBe('ask')
  }, 20_000)

  it('R7-1B regressions: breaker pause/retry lifecycle, /plan restart clarification approval gate, fan-out unknown recovery unblock, and atomic direct read-only audit', async () => {
    // 1. R7-1A1-1 & R7-1B2-1: breaker pause -> retry clears pause (without losing cancelled sibling's
    //    declineReason) -> subsequent post-retry breaker pause re-latches paused!
    const envBrk = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const brkLead = beginLeadRun(envBrk.db, envBrk.sessionId, 'Parallel audit')
    const bd1 = envBrk.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envBrk.sessionId,
      rootUserMessageId: brkLead.userMessageId,
      parentRunId: brkLead.id,
      nativeCallId: 'r7-brk-1',
      roleSlug: 'advisor',
      goal: 'A',
      doneCriteria: 'Done A',
    })
    const bd2 = envBrk.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envBrk.sessionId,
      rootUserMessageId: brkLead.userMessageId,
      parentRunId: brkLead.id,
      nativeCallId: 'r7-brk-2',
      roleSlug: 'advisor',
      goal: 'B',
      doneCriteria: 'Done B',
    })
    if (!bd1.ok || !bd2.ok) throw new Error('expected brk delegations')
    completeRun(envBrk.db, envBrk.sessionId, brkLead.id, 'claude', 'Delegated 2')
    envBrk.db.conversationRepository.reconcileLeadTurnDelegations(brkLead.id, {
      planSubmitted: false,
    })
    const bs1 = envBrk.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: bd1.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    const bs2 = envBrk.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: bd2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!bs1.ok || !bs2.ok) throw new Error('expected brk specialist runs')
    completeRun(envBrk.db, envBrk.sessionId, bs1.run.id, 'codex', 'A ok')
    envBrk.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: bd1.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'A ok',
    })
    envBrk.db.conversationRepository.failRun(
      bs2.run.id,
      'transient_transport',
      'Paused by breaker',
      true,
      { userStopped: false },
    )
    envBrk.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: bd2.delegationId,
      status: 'cancelled',
      declineCode: 'loop_breaker_paused',
    })
    envBrk.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: bd1.delegationId,
      reason: 'loop_breaker_paused',
    })
    const batchId = envBrk.db.conversationRepository.getRoleDelegation(
      bd1.delegationId,
    )!.fanoutBatchId!
    expect(
      envBrk.db.conversationRepository.isDelegationBatchBreakerPaused(envBrk.sessionId, {
        fanoutBatchId: batchId,
        delegationId: bd1.delegationId,
      }),
    ).toBe(true)
    expect(
      envBrk.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: bd1.delegationId,
      }),
    ).toBeUndefined()
    expect(
      envBrk.db.conversationRepository.retryDelegationResume({
        sessionId: envBrk.sessionId,
        delegationId: bd1.delegationId,
      }).action,
    ).toBe('retried')
    expect(
      envBrk.db.conversationRepository.isDelegationBatchBreakerPaused(envBrk.sessionId, {
        fanoutBatchId: batchId,
        delegationId: bd1.delegationId,
      }),
    ).toBe(false)
    expect(envBrk.db.conversationRepository.getRoleDelegation(bd2.delegationId)?.declineCode).toBe(
      'loop_breaker_paused',
    )
    // A NEW breaker pause after retry MUST re-block resumption!
    envBrk.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: bd1.delegationId,
      reason: 'loop_breaker_paused',
    })
    expect(
      envBrk.db.conversationRepository.isDelegationBatchBreakerPaused(envBrk.sessionId, {
        fanoutBatchId: batchId,
        delegationId: bd1.delegationId,
      }),
    ).toBe(true)

    // 2. R7-1B1-1: /plan restart-paused task parks Lead-answered clarification in awaiting_approval
    //    and refuses beginDelegatedSpecialistRun until user approves via recordDelegationDecision.
    const envPlan = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const planMsgId = randomUUID()
    const planRun = envPlan.db.conversationRepository.beginRun({
      sessionId: envPlan.sessionId,
      clientMessageId: planMsgId,
      content: '/plan design',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        id: randomUUID(),
        sessionId: envPlan.sessionId,
        kind: 'plan',
        protocol: COLLABORATION_PROTOCOL,
        revision: 0,
        owner: 'claude',
        reviewer: 'codex',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        automation: 'active',
        inputSequence: 0,
        handledInputSequence: 0,
        stage: 'plan',
        actor: 'claude',
        status: 'running',
        task: '/plan design',
        taskMessageId: planMsgId,
        runId: planMsgId,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    }).run
    const pDel = envPlan.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envPlan.sessionId,
      rootUserMessageId: planRun.userMessageId,
      parentRunId: planRun.id,
      nativeCallId: 'r7-plan-clar',
      roleSlug: 'advisor',
      goal: 'Check plan',
      doneCriteria: 'Done',
    })
    if (!pDel.ok) throw new Error('expected pDel')
    completeRun(envPlan.db, envPlan.sessionId, planRun.id, 'claude', 'Wait')
    envPlan.db.conversationRepository.reconcileLeadTurnDelegations(planRun.id, {
      planSubmitted: false,
    })
    const pSpec = envPlan.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: pDel.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!pSpec.ok) throw new Error('expected pSpec')
    completeRun(envPlan.db, envPlan.sessionId, pSpec.run.id, 'codex', 'Need clarification')
    envPlan.db.conversationRepository.recordDelegationClarification({
      delegationId: pDel.delegationId,
      status: 'pending_lead',
      question: 'Confirm boundary?',
      expectedSpecialistRunId: pSpec.run.id,
    })
    // Commit the silent Lead clarification micro-turn right before restart so the pending_lead
    // delegation is preserved across restart while the `/plan` workflow task pauses with `restart`.
    const clarLead = envPlan.db.conversationRepository.beginFanoutClarificationLeadRun({
      delegationId: pDel.delegationId,
    })
    if (!clarLead) throw new Error('expected clarLead')
    completeRun(envPlan.db, envPlan.sessionId, clarLead.run.id, 'claude', 'Strict boundary')
    // Simulate restart pause on the workflow task
    envPlan.db.conversationRepository.recoverCollaborationTasks()
    expect(envPlan.db.conversationRepository.collaboration(envPlan.sessionId)?.pauseReason).toBe(
      'restart',
    )
    envPlan.db.conversationRepository.resolveDelegationClarification({
      sessionId: envPlan.sessionId,
      delegationId: pDel.delegationId,
      answer: 'Strict boundary',
      resolvedBy: 'lead',
    })
    const parked = envPlan.db.conversationRepository.getRoleDelegation(pDel.delegationId)!
    expect(parked.status).toBe('awaiting_approval')
    expect(parked.clarification?.status).toBe('answered')
    expect(() =>
      envPlan.db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: pDel.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      }),
    ).toThrow(/already started or settled/iu)
    envPlan.db.conversationRepository.recordDelegationDecision({
      sessionId: envPlan.sessionId,
      delegationId: pDel.delegationId,
      decision: 'allow_once',
      expectedPromptId: envPlan.db.conversationRepository.getRoleDelegation(pDel.delegationId)!
        .approvalPrompt!.promptId,
      isGitRepo: true,
    })
    expect(envPlan.db.conversationRepository.collaboration(envPlan.sessionId)?.automation).toBe(
      'active',
    )
    const resumedSpec = envPlan.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: pDel.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(resumedSpec.ok).toBe(true)

    // 3. R7-1B2-2: Two pending_lead siblings where A is terminal `unknown` unblock A's targeted
    //    recovery while keeping generic `hasPendingDelegationForSession(sid)` true!
    const envFan = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const fanLead = beginLeadRun(envFan.db, envFan.sessionId, 'Dual clarify')
    const fd1 = envFan.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envFan.sessionId,
      rootUserMessageId: fanLead.userMessageId,
      parentRunId: fanLead.id,
      nativeCallId: 'r7-fan-1',
      roleSlug: 'advisor',
      goal: 'A',
      doneCriteria: 'Done A',
    })
    const fd2 = envFan.db.conversationRepository.enqueueRoleDelegation({
      sessionId: envFan.sessionId,
      rootUserMessageId: fanLead.userMessageId,
      parentRunId: fanLead.id,
      nativeCallId: 'r7-fan-2',
      roleSlug: 'advisor',
      goal: 'B',
      doneCriteria: 'Done B',
    })
    if (!fd1.ok || !fd2.ok) throw new Error('expected fan delegations')
    completeRun(envFan.db, envFan.sessionId, fanLead.id, 'claude', 'Delegated 2')
    envFan.db.conversationRepository.reconcileLeadTurnDelegations(fanLead.id, {
      planSubmitted: false,
    })
    const fs1 = envFan.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: fd1.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    const fs2 = envFan.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: fd2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!fs1.ok || !fs2.ok) throw new Error('expected fan specialist runs')
    completeRun(envFan.db, envFan.sessionId, fs1.run.id, 'codex', 'Q1')
    completeRun(envFan.db, envFan.sessionId, fs2.run.id, 'codex', 'Q2')
    envFan.db.conversationRepository.recordDelegationClarification({
      delegationId: fd1.delegationId,
      status: 'pending_lead',
      question: 'Q1?',
      expectedSpecialistRunId: fs1.run.id,
    })
    envFan.db.conversationRepository.recordDelegationClarification({
      delegationId: fd2.delegationId,
      status: 'pending_lead',
      question: 'Q2?',
      expectedSpecialistRunId: fs2.run.id,
    })
    envFan.db.conversationRepository.recordNativeEffects(fs1.run.id, 'unknown')
    expect(envFan.db.conversationRepository.hasPendingDelegationForSession(envFan.sessionId)).toBe(
      true,
    )
    expect(
      envFan.db.conversationRepository.hasPendingDelegationForSession(envFan.sessionId, {
        forNativeRecoveryRunId: fs1.run.id,
      }),
    ).toBe(false)

    // 4. R7-1B2-3, R7-1A2-4 & R7-1A2-5: Direct read-only `clean` returns undefined (no sequence skip),
    //    `modified` with `auditGapReason` writes `run.readonly_workspace_modified` in 1 tx & returns patch!
    const cleanPatch = envFan.db.conversationRepository.recordReadOnlyGitAuditResult({
      sessionId: envFan.sessionId,
      runId: fanLead.id,
      outcome: { status: 'clean' },
    })
    expect(cleanPatch).toBeUndefined()
    const directRoEnv = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const directRoRun = beginLeadRun(directRoEnv.db, directRoEnv.sessionId, 'Direct read-only', {
      turnWriteAccess: 'read_only',
    })
    const directModPatch = directRoEnv.db.conversationRepository.recordReadOnlyGitAuditResult({
      sessionId: directRoEnv.sessionId,
      runId: directRoRun.id,
      outcome: {
        status: 'modified',
        paths: ['src/leak.ts'],
        pathHashes: ['1122334455667788'],
        totalCount: 1,
        auditGapReason: 'submodule_unavailable',
      },
    })
    expect(directModPatch).toBeDefined()
    expect(
      directRoEnv.db.conversationRepository.readPersistedRunAuditEvidence(directRoRun.id),
    ).toMatchObject({
      hasAuditGap: true,
      gitAuditResult: {
        status: 'modified',
        paths: ['src/leak.ts'],
        totalCount: 1,
        auditGapReason: 'submodule_unavailable',
      },
    })
  })

  it('readPage includes all concurrent active fan-out specialist runs and unsettled batch siblings before assistant messages exist', async () => {
    const env = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const leadRun = beginLeadRun(env.db, env.sessionId, 'Run 3 read-only checks in parallel')
    const d1 = env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env.sessionId,
      rootUserMessageId: leadRun.userMessageId,
      parentRunId: leadRun.id,
      nativeCallId: 'sync-fan-1',
      roleSlug: 'advisor',
      goal: 'Inspect trace 1',
      doneCriteria: 'Report trace 1',
    })
    const d2 = env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env.sessionId,
      rootUserMessageId: leadRun.userMessageId,
      parentRunId: leadRun.id,
      nativeCallId: 'sync-fan-2',
      roleSlug: 'advisor',
      goal: 'Inspect trace 2',
      doneCriteria: 'Report trace 2',
    })
    const d3 = env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env.sessionId,
      rootUserMessageId: leadRun.userMessageId,
      parentRunId: leadRun.id,
      nativeCallId: 'sync-fan-3',
      roleSlug: 'advisor',
      goal: 'Inspect trace 3',
      doneCriteria: 'Report trace 3',
    })
    if (!d1.ok || !d2.ok || !d3.ok) throw new Error('expected 3 delegations')
    completeRun(env.db, env.sessionId, leadRun.id, 'claude', 'Dispatching 3 specialists.')
    env.db.conversationRepository.reconcileLeadTurnDelegations(leadRun.id, {
      planSubmitted: false,
    })

    const s1 = env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    const s2 = env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!s1.ok || !s2.ok) throw new Error('expected s1 and s2 to start')

    // Neither specialist has emitted an assistant message yet; readPage must still return BOTH active runs.
    const twoRunningPage = env.db.conversationRepository.readPage({
      sessionId: env.sessionId,
      scope: 'messages',
    })
    if (twoRunningPage.scope !== 'messages') throw new Error('expected messages page')
    const twoRunningIds = new Set(twoRunningPage.runs.map((run) => run.id))
    expect(twoRunningIds.has(s1.run.id)).toBe(true)
    expect(twoRunningIds.has(s2.run.id)).toBe(true)

    // Add a 3rd concurrent specialist and settle s1 without writing an assistant message; all 3 batch runs stay present.
    const s3 = env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: d3.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!s3.ok) throw new Error('expected s3 to start')
    env.db.conversationRepository.failRun(
      s1.run.id,
      'agent_process_crash',
      'tool timeout before text',
    )
    env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      status: 'failed',
    })

    const threeBatchPage = env.db.conversationRepository.readPage({
      sessionId: env.sessionId,
      scope: 'messages',
    })
    if (threeBatchPage.scope !== 'messages') throw new Error('expected messages page')
    const threeBatchIds = new Set(threeBatchPage.runs.map((run) => run.id))
    expect(threeBatchIds.has(s1.run.id)).toBe(true)
    expect(threeBatchIds.has(s2.run.id)).toBe(true)
    expect(threeBatchIds.has(s3.run.id)).toBe(true)
  })

  it('normalizes legacy SQLite outcome_kind=verified to done across summary and record readers while preserving partial/done rows', async () => {
    const env = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead = beginLeadRun(env.db, env.sessionId, 'Legacy outcome check')
    const dLegacy = env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env.sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'legacy-verified-1',
      roleSlug: 'advisor',
      goal: 'Legacy verified row',
      doneCriteria: 'Done',
    })
    const dPartial = env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env.sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'legacy-partial-2',
      roleSlug: 'advisor',
      goal: 'Partial row',
      doneCriteria: 'Done',
    })
    if (!dLegacy.ok || !dPartial.ok) throw new Error('expected delegations')
    completeRun(env.db, env.sessionId, lead.id, 'claude', 'Dispatched.')
    env.db.conversationRepository.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
    const s1 = env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: dLegacy.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    const s2 = env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: dPartial.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!s1.ok || !s2.ok) throw new Error('expected specialist runs')
    completeRun(env.db, env.sessionId, s1.run.id, 'codex', 'Checked.')
    completeRun(env.db, env.sessionId, s2.run.id, 'codex', 'Partial.')
    env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: dLegacy.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Checked.',
    })
    env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: dPartial.delegationId,
      status: 'completed',
      outcomeKind: 'partial',
      resultSummary: 'Partial.',
    })

    // Simulate pre-existing SQLite row written by older Pact build with outcome_kind = 'verified'.
    env.db.drizzle.run(
      sql`UPDATE role_delegations SET outcome_kind = 'verified' WHERE id = ${dLegacy.delegationId}`,
    )

    // Both full record reader (`toDelegationRecord`) and summary readers (`toDelegationSummary`) normalize 'verified' -> 'done'.
    expect(env.db.conversationRepository.getRoleDelegation(dLegacy.delegationId)?.outcomeKind).toBe(
      'done',
    )
    expect(
      env.db.conversationRepository.getRoleDelegation(dPartial.delegationId)?.outcomeKind,
    ).toBe('partial')
    const summaries = env.db.conversationRepository.listDelegationsForSession(env.sessionId)
    expect(summaries.find((item) => item.id === dLegacy.delegationId)?.outcomeKind).toBe('done')
    expect(summaries.find((item) => item.id === dPartial.delegationId)?.outcomeKind).toBe('partial')

    const page = env.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env.sessionId,
    })
    if (page.scope !== 'messages') throw new Error('expected messages page')
    const pageCombined = [...(page.header.delegations ?? []), ...(page.pageDelegations ?? [])]
    expect(pageCombined.find((item) => item.id === dLegacy.delegationId)?.outcomeKind).toBe('done')
    expect(pageCombined.find((item) => item.id === dPartial.delegationId)?.outcomeKind).toBe(
      'partial',
    )
  })

  it('closes Astra R1 persistence invariants: pending-parent Skip refusal (A1), pending_user priority over resumeFailedAt (A2), >25 pre-start batch pagination (A3), and Lead CLI switch supersession (B4)', async () => {
    // 1. A1: parentRun with nativeEffectsState='pending' refuses skip_queued and sets canSkip=false.
    const env1 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead1 = beginLeadRun(env1.db, env1.sessionId, 'A1 pending parent')
    completeRun(env1.db, env1.sessionId, lead1.id, 'claude', 'Background running.')
    env1.db.conversationRepository.recordNativeEffects(lead1.id, 'pending', 'bg_task')
    const wake1 = env1.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env1.sessionId,
      rootUserMessageId: lead1.userMessageId,
      parentRunId: lead1.id,
      nativeCallId: 'claude:wake:1',
      roleSlug: 'advisor',
      goal: 'Wake 1',
      doneCriteria: 'Done',
      allowCompletedWake: true,
    })
    const wake2 = env1.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env1.sessionId,
      rootUserMessageId: lead1.userMessageId,
      parentRunId: lead1.id,
      nativeCallId: 'claude:wake:2',
      roleSlug: 'advisor',
      goal: 'Wake 2',
      doneCriteria: 'Done',
      allowCompletedWake: true,
    })
    if (!wake1.ok || !wake2.ok) throw new Error('expected wake delegations')
    const pendingPatch = env1.db.conversationRepository.metadataPatch(env1.sessionId)
    expect(pendingPatch.fanoutBatch?.members.every((m) => !m.canSkip)).toBe(true)
    expect(() =>
      env1.db.conversationRepository.skipQueuedReadOnlyDelegation({
        sessionId: env1.sessionId,
        delegationId: wake1.delegationId,
      }),
    ).toThrow(/settled/u)
    env1.db.conversationRepository.recordNativeEffects(lead1.id, 'settled')
    const settledPatch = env1.db.conversationRepository.metadataPatch(env1.sessionId)
    expect(settledPatch.fanoutBatch?.members.every((m) => m.canSkip)).toBe(true)
    const skipped = env1.db.conversationRepository.skipQueuedReadOnlyDelegation({
      sessionId: env1.sessionId,
      delegationId: wake1.delegationId,
    })
    expect(skipped.action).toBe('skipped')

    // 2. A2: pending_user stays at priority 0 ahead of 4 settled siblings carrying resumeFailedAt.
    const env2 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead2 = beginLeadRun(env2.db, env2.sessionId, 'A2 five-member batch')
    const fiveIds: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const enq = env2.db.conversationRepository.enqueueRoleDelegation({
        sessionId: env2.sessionId,
        rootUserMessageId: lead2.userMessageId,
        parentRunId: lead2.id,
        nativeCallId: `a2-call-${i}`,
        roleSlug: 'advisor',
        goal: `Member ${i + 1}`,
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error('expected enqueue')
      fiveIds.push(enq.delegationId)
    }
    completeRun(env2.db, env2.sessionId, lead2.id, 'claude', 'Five delegated.')
    env2.db.conversationRepository.reconcileLeadTurnDelegations(lead2.id, { planSubmitted: false })
    for (let i = 0; i < 5; i += 1) {
      const started = env2.db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: fiveIds[i]!,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!started.ok) throw new Error('expected specialist run')
      completeRun(env2.db, env2.sessionId, started.run.id, 'codex', `Result ${i + 1}`)
    }
    env2.db.conversationRepository.recordDelegationClarification({
      delegationId: fiveIds[0]!,
      status: 'pending_user',
      question: 'Which approach?',
    })
    for (let i = 1; i <= 3; i += 1) {
      env2.db.conversationRepository.settleDelegatedSpecialistRun({
        delegationId: fiveIds[i]!,
        status: 'completed',
        outcomeKind: 'done',
      })
    }
    env2.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: fiveIds[4]!,
      status: 'failed',
      declineCode: 'workspace_record_failed',
      suppressLeadResume: true,
    })
    const a2Patch = env2.db.conversationRepository.metadataPatch(env2.sessionId)
    expect(a2Patch.delegations?.[0]?.id).toBe(fiveIds[0])
    expect(a2Patch.delegations?.[0]?.clarification?.status).toBe('pending_user')
    const failedResumeEntries = (a2Patch.delegations ?? []).filter((d) => d.resumeFailedAt != null)
    expect(failedResumeEntries).toHaveLength(1)

    // 3. A3 + R4: 26 pre-start terminal batch delegations under 1 rootUserMessageId paginate cleanly,
    // mark preStartDelegationsCompacted=true even when other messages (earlier history or later
    // summary reply) share the page via aroundMessageId or reverse pagination.
    const env3 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const earlierLead = beginLeadRun(env3.db, env3.sessionId, 'Earlier ordinary history message')
    completeRun(env3.db, env3.sessionId, earlierLead.id, 'claude', 'Earlier reply.')
    let currentLead = beginLeadRun(env3.db, env3.sessionId, 'A3 root user message', {
      expectedCommentsRevision: 1,
    })
    const rootUserMessageId = currentLead.userMessageId
    let lastBatchFirstId = ''
    for (let batchIdx = 0; batchIdx < 2; batchIdx += 1) {
      const ids: string[] = []
      for (let i = 0; i < 13; i += 1) {
        const enq = env3.db.conversationRepository.enqueueRoleDelegation({
          sessionId: env3.sessionId,
          rootUserMessageId,
          parentRunId: currentLead.id,
          nativeCallId: `a3-${batchIdx}-${i}`,
          roleSlug: 'advisor',
          goal: `Pre-start ${batchIdx}-${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error('expected enqueue')
        ids.push(enq.delegationId)
      }
      // End Lead without assistant message so both batches fall back to rootUserMessageId.
      env3.db.conversationRepository.applyEvent(env3.sessionId, currentLead.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `t-${batchIdx}`,
        outcome: 'completed',
      })
      for (const id of ids) {
        env3.db.conversationRepository.skipQueuedReadOnlyDelegation({
          sessionId: env3.sessionId,
          delegationId: id,
        })
      }
      lastBatchFirstId = ids[0]!
      if (batchIdx === 0) {
        const resumed = env3.db.conversationRepository.beginDelegationResumeLeadRun({
          delegationId: ids[0]!,
        })
        if (!resumed?.run) throw new Error('expected Lead resume run reusing rootUserMessageId')
        currentLead = resumed.run
      }
    }
    // Resume Lead after the 2nd batch and emit a normal assistant summary message.
    const finalResumed = env3.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: lastBatchFirstId,
    })
    if (!finalResumed?.run) throw new Error('expected final Lead resume run')
    completeRun(env3.db, env3.sessionId, finalResumed.run.id, 'claude', 'Final Lead summary reply.')

    // Forward aroundMessageId read: root user message (compacted) + final assistant reply (2 messages!).
    const singleItemPage = env3.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3.sessionId,
      aroundMessageId: rootUserMessageId,
    })
    if (singleItemPage.scope !== 'messages') throw new Error('expected messages page')
    expect(singleItemPage.messages).toHaveLength(2)
    expect(singleItemPage.terminalPreStartDelegations ?? []).toHaveLength(0)
    expect(singleItemPage.preStartDelegationsCompacted).toBe(true)
    expect(singleItemPage.fanoutBatches).toHaveLength(2)
    expect(
      singleItemPage.fanoutBatches!.reduce((sum, batch) => sum + batch.members.length, 0),
    ).toBe(26)

    // Reverse pagination: newest page stops cleanly before compacted root; next older page
    // admits compacted root + earlier history messages and STILL sets preStartDelegationsCompacted=true!
    const revPage1 = env3.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3.sessionId,
    })
    if (revPage1.scope !== 'messages') throw new Error('expected revPage1')
    expect(revPage1.messages).toHaveLength(1)
    expect(revPage1.preStartDelegationsCompacted).toBeUndefined()
    expect(revPage1.hasOlder).toBe(true)
    const revPage2 = env3.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3.sessionId,
      beforeSequence: revPage1.messages[0]!.message.sequence,
    })
    if (revPage2.scope !== 'messages') throw new Error('expected revPage2')
    expect(revPage2.messages.length).toBeGreaterThanOrEqual(2)
    expect(revPage2.preStartDelegationsCompacted).toBe(true)
    expect(revPage2.fanoutBatches).toHaveLength(2)

    // 3b. R2-2: 5 x 2 pre-start terminal batches across 5 separate user messages paginate cleanly
    // across 2 pages without advancing the cursor past the 5th batch, and keep terminalPreStartDelegations
    // populated for Remote v1 compatibility.
    const env3b = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const allFiveBatchDelIds: string[] = []
    for (let msgIdx = 0; msgIdx < 5; msgIdx += 1) {
      const lead = beginLeadRun(env3b.db, env3b.sessionId, `R2-2 separate msg #${msgIdx + 1}`, {
        expectedCommentsRevision: msgIdx,
      })
      const ids: string[] = []
      for (let i = 0; i < 2; i += 1) {
        const enq = env3b.db.conversationRepository.enqueueRoleDelegation({
          sessionId: env3b.sessionId,
          rootUserMessageId: lead.userMessageId,
          parentRunId: lead.id,
          nativeCallId: `r2-2-sep-${msgIdx}-${i}`,
          roleSlug: 'advisor',
          goal: `Separate ${msgIdx}-${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error('expected enqueue')
        ids.push(enq.delegationId)
        allFiveBatchDelIds.push(enq.delegationId)
      }
      env3b.db.conversationRepository.applyEvent(env3b.sessionId, lead.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `t-sep-${msgIdx}`,
        outcome: 'completed',
      })
      for (const id of ids) {
        env3b.db.conversationRepository.skipQueuedReadOnlyDelegation({
          sessionId: env3b.sessionId,
          delegationId: id,
        })
      }
      // Mark resume claimed so next user message starts cleanly.
      env3b.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: ids[0]!,
        yieldOnly: true,
      })
    }
    const sepPage1 = env3b.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3b.sessionId,
    })
    if (sepPage1.scope !== 'messages') throw new Error('expected messages page')
    expect(sepPage1.messages).toHaveLength(4)
    expect(sepPage1.fanoutBatches).toHaveLength(4)
    expect(sepPage1.terminalPreStartDelegations).toHaveLength(8)
    expect(sepPage1.hasOlder).toBe(true)
    const oldestMsgOnPage1 = sepPage1.messages[0]!
    const sepPage2 = env3b.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3b.sessionId,
      beforeSequence: oldestMsgOnPage1.message.sequence,
    })
    if (sepPage2.scope !== 'messages') throw new Error('expected messages page 2')
    expect(sepPage2.messages).toHaveLength(1)
    expect(sepPage2.fanoutBatches).toHaveLength(1)
    expect(sepPage2.terminalPreStartDelegations).toHaveLength(2)
    const deliveredViaBatches = new Set([
      ...(sepPage1.fanoutBatches ?? []).flatMap((b) => b.members.map((m) => m.delegationId)),
      ...(sepPage2.fanoutBatches ?? []).flatMap((b) => b.members.map((m) => m.delegationId)),
    ])
    const deliveredViaPreStart = new Set([
      ...(sepPage1.terminalPreStartDelegations ?? []).map((d) => d.id),
      ...(sepPage2.terminalPreStartDelegations ?? []).map((d) => d.id),
    ])
    expect(deliveredViaBatches).toEqual(new Set(allFiveBatchDelIds))
    expect(deliveredViaPreStart).toEqual(new Set(allFiveBatchDelIds))

    // 3c. R2-2: 5 x 2 pre-start terminal batches all under 1 assistantless root user message
    // keep 4 in fanoutBatches AND all 10 in terminalPreStartDelegations with zero lost members.
    const env3c = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    let singleRootLead = beginLeadRun(env3c.db, env3c.sessionId, 'R2-2 single root 5 batches')
    const singleRootId = singleRootLead.userMessageId
    const singleRootDelIds: string[] = []
    for (let batchIdx = 0; batchIdx < 5; batchIdx += 1) {
      const ids: string[] = []
      for (let i = 0; i < 2; i += 1) {
        const enq = env3c.db.conversationRepository.enqueueRoleDelegation({
          sessionId: env3c.sessionId,
          rootUserMessageId: singleRootId,
          parentRunId: singleRootLead.id,
          nativeCallId: `r2-2-single-${batchIdx}-${i}`,
          roleSlug: 'advisor',
          goal: `SingleRoot ${batchIdx}-${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error('expected enqueue')
        ids.push(enq.delegationId)
        singleRootDelIds.push(enq.delegationId)
      }
      env3c.db.conversationRepository.applyEvent(env3c.sessionId, singleRootLead.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `t-single-${batchIdx}`,
        outcome: 'completed',
      })
      for (const id of ids) {
        env3c.db.conversationRepository.skipQueuedReadOnlyDelegation({
          sessionId: env3c.sessionId,
          delegationId: id,
        })
      }
      if (batchIdx < 4) {
        const resumed = env3c.db.conversationRepository.beginDelegationResumeLeadRun({
          delegationId: ids[0]!,
        })
        if (!resumed?.run) throw new Error('expected Lead resume run')
        singleRootLead = resumed.run
      }
    }
    const singleRootPage = env3c.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3c.sessionId,
      aroundMessageId: singleRootId,
    })
    if (singleRootPage.scope !== 'messages') throw new Error('expected single-root page')
    expect(singleRootPage.fanoutBatches).toHaveLength(4)
    expect(new Set((singleRootPage.terminalPreStartDelegations ?? []).map((d) => d.id))).toEqual(
      new Set(singleRootDelIds),
    )

    // 3d. R3: Two separate root messages each with 13 pre-start terminal delegations split across
    // 2 pages so BOTH fanoutBatches AND Remote-v1 terminalPreStartDelegations deliver all 26 IDs.
    const env3d = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const all26Ids: string[] = []
    for (let msgIdx = 0; msgIdx < 2; msgIdx += 1) {
      const lead = beginLeadRun(env3d.db, env3d.sessionId, `R3 split 13 #${msgIdx + 1}`, {
        expectedCommentsRevision: msgIdx,
      })
      const ids: string[] = []
      for (let i = 0; i < 13; i += 1) {
        const enq = env3d.db.conversationRepository.enqueueRoleDelegation({
          sessionId: env3d.sessionId,
          rootUserMessageId: lead.userMessageId,
          parentRunId: lead.id,
          nativeCallId: `r3-13-${msgIdx}-${i}`,
          roleSlug: 'advisor',
          goal: `Split13 ${msgIdx}-${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error('expected enqueue')
        ids.push(enq.delegationId)
        all26Ids.push(enq.delegationId)
      }
      env3d.db.conversationRepository.applyEvent(env3d.sessionId, lead.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `t-split13-${msgIdx}`,
        outcome: 'completed',
      })
      for (const id of ids) {
        env3d.db.conversationRepository.skipQueuedReadOnlyDelegation({
          sessionId: env3d.sessionId,
          delegationId: id,
        })
      }
      env3d.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: ids[0]!,
        yieldOnly: true,
      })
    }
    const splitP1 = env3d.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3d.sessionId,
    })
    if (splitP1.scope !== 'messages') throw new Error('expected messages page')
    expect(splitP1.messages).toHaveLength(1)
    expect(splitP1.terminalPreStartDelegations).toHaveLength(13)
    expect(splitP1.hasOlder).toBe(true)
    const splitP2 = env3d.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3d.sessionId,
      beforeSequence: splitP1.messages[0]!.message.sequence,
    })
    if (splitP2.scope !== 'messages') throw new Error('expected messages page 2')
    expect(splitP2.messages).toHaveLength(1)
    expect(splitP2.terminalPreStartDelegations).toHaveLength(13)
    expect(
      new Set([
        ...(splitP1.terminalPreStartDelegations ?? []).map((d) => d.id),
        ...(splitP2.terminalPreStartDelegations ?? []).map((d) => d.id),
      ]),
    ).toEqual(new Set(all26Ids))

    // 3e. R3: Single assistantless root message with 6 batches of sizes [2,2,2,2,13,13] (= 34)
    // projects the 4 largest batches into fanoutBatches (30) and leaves 4 in terminalPreStartDelegations.
    const env3e = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    let rootLead6 = beginLeadRun(env3e.db, env3e.sessionId, 'R3 six batches on 1 root')
    const rootId6 = rootLead6.userMessageId
    const all34Ids: string[] = []
    const batchSizes = [2, 2, 2, 2, 13, 13]
    for (let b = 0; b < batchSizes.length; b += 1) {
      const ids: string[] = []
      for (let i = 0; i < batchSizes[b]!; i += 1) {
        const enq = env3e.db.conversationRepository.enqueueRoleDelegation({
          sessionId: env3e.sessionId,
          rootUserMessageId: rootId6,
          parentRunId: rootLead6.id,
          nativeCallId: `r3-6b-${b}-${i}`,
          roleSlug: 'advisor',
          goal: `SixBatch ${b}-${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error('expected enqueue')
        ids.push(enq.delegationId)
        all34Ids.push(enq.delegationId)
      }
      env3e.db.conversationRepository.applyEvent(env3e.sessionId, rootLead6.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `t-6b-${b}`,
        outcome: 'completed',
      })
      for (const id of ids) {
        env3e.db.conversationRepository.skipQueuedReadOnlyDelegation({
          sessionId: env3e.sessionId,
          delegationId: id,
        })
      }
      if (b < batchSizes.length - 1) {
        const resumed = env3e.db.conversationRepository.beginDelegationResumeLeadRun({
          delegationId: ids[0]!,
        })
        if (!resumed?.run) throw new Error('expected Lead resume run')
        rootLead6 = resumed.run
      }
    }
    const page34 = env3e.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3e.sessionId,
      aroundMessageId: rootId6,
    })
    if (page34.scope !== 'messages') throw new Error('expected messages page')
    expect(page34.fanoutBatches).toHaveLength(4)
    expect(page34.terminalPreStartDelegations).toHaveLength(4)
    const union34 = new Set([
      ...(page34.fanoutBatches ?? []).flatMap((batch) => batch.members.map((m) => m.delegationId)),
      ...(page34.terminalPreStartDelegations ?? []).map((d) => d.id),
    ])
    expect(union34).toEqual(new Set(all34Ids))

    // 3f. R3: Mixed pending_user + pending_lead siblings in one batch both clear pending clarifications
    // when parent Lead turn is superseded (no stale pending_user projected in fanoutBatches).
    const env3f = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead3f = beginLeadRun(env3f.db, env3f.sessionId, 'R3 mixed clarification supersede')
    env3f.db.conversationRepository.applyEvent(env3f.sessionId, lead3f.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'claude-3f-1',
    })
    const enqUser = env3f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env3f.sessionId,
      rootUserMessageId: lead3f.userMessageId,
      parentRunId: lead3f.id,
      nativeCallId: 'r3-mix-user',
      roleSlug: 'advisor',
      goal: 'Needs user',
      doneCriteria: 'Done',
    })
    const enqLead = env3f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env3f.sessionId,
      rootUserMessageId: lead3f.userMessageId,
      parentRunId: lead3f.id,
      nativeCallId: 'r3-mix-lead',
      roleSlug: 'advisor',
      goal: 'Needs lead',
      doneCriteria: 'Done',
    })
    if (!enqUser.ok || !enqLead.ok) throw new Error('expected mixed enqueue')
    completeRun(env3f.db, env3f.sessionId, lead3f.id, 'claude', 'Done.')
    const specU = env3f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqUser.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    const specL = env3f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqLead.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!specU.ok || !specL.ok) throw new Error('expected specialist starts')
    completeRun(env3f.db, env3f.sessionId, specU.run.id, 'codex', 'Asking user.')
    completeRun(env3f.db, env3f.sessionId, specL.run.id, 'codex', 'Asking lead.')
    env3f.db.conversationRepository.recordDelegationClarification({
      delegationId: enqUser.delegationId,
      status: 'pending_user',
      question: 'User choice?',
      options: [],
    })
    env3f.db.conversationRepository.recordDelegationClarification({
      delegationId: enqLead.delegationId,
      status: 'pending_lead',
      question: 'Lead choice?',
      options: [],
    })
    env3f.db.drizzle.run(
      sql`UPDATE native_agent_contexts SET agent_id = 'codex', binding_generation = binding_generation + 1 WHERE session_id = ${env3f.sessionId} AND role_id = 'lead'`,
    )
    expect(
      env3f.db.conversationRepository.beginFanoutClarificationLeadRun({
        delegationId: enqLead.delegationId,
      }),
    ).toBeUndefined()
    const rowU = env3f.db.conversationRepository.getRoleDelegation(enqUser.delegationId)!
    const rowL = env3f.db.conversationRepository.getRoleDelegation(enqLead.delegationId)!
    expect(rowU.status).toBe('cancelled')
    expect(rowU.clarification).toBeUndefined()
    expect(rowL.status).toBe('cancelled')
    expect(rowL.clarification).toBeUndefined()
    const page3f = env3f.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env3f.sessionId,
    })
    if (page3f.scope !== 'messages') throw new Error('expected messages page')
    for (const batch of page3f.fanoutBatches ?? []) {
      expect(
        batch.members.every(
          (m) =>
            m.clarificationStatus !== 'pending_user' && m.clarificationStatus !== 'pending_lead',
        ),
      ).toBe(true)
    }

    // 4. B4: Normal (non-wake) queued_on_turn delegation rejects as plan_superseded if Lead CLI switched.
    const env4 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead4 = beginLeadRun(env4.db, env4.sessionId, 'B4 Lead CLI switch')
    env4.db.conversationRepository.applyEvent(env4.sessionId, lead4.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'claude-lead-1',
    })
    const del4 = env4.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env4.sessionId,
      rootUserMessageId: lead4.userMessageId,
      parentRunId: lead4.id,
      nativeCallId: 'normal-b4-1',
      roleSlug: 'advisor',
      goal: 'Check auth',
      doneCriteria: 'Done',
    })
    if (!del4.ok) throw new Error('expected enqueue')
    completeRun(env4.db, env4.sessionId, lead4.id, 'claude', 'Done.')
    // Switch Lead native context to codex in place.
    env4.db.drizzle.run(
      sql`UPDATE native_agent_contexts SET agent_id = 'codex', binding_generation = binding_generation + 1 WHERE session_id = ${env4.sessionId} AND role_id = 'lead'`,
    )
    const superseded = env4.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: del4.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(superseded.ok).toBe(false)
    if (superseded.ok) throw new Error('expected superseded')
    expect(superseded.reason).toBe('plan_superseded')
    expect(
      env4.db.conversationRepository.countRootDelegationUsage(env4.sessionId, lead4.userMessageId)
        .readOnlyUsed,
    ).toBe(0)
  }, 20_000)

  it('hydrates all 6 active fan-out siblings into page.pageDelegations even when header.delegations is capped at 4', async () => {
    const env6 = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const lead6 = beginLeadRun(env6.db, env6.sessionId, '6-member active fanout pagination')
    const delegationIds: string[] = []
    for (let idx = 1; idx <= 6; idx += 1) {
      const enq = env6.db.conversationRepository.enqueueRoleDelegation({
        sessionId: env6.sessionId,
        rootUserMessageId: lead6.userMessageId,
        parentRunId: lead6.id,
        nativeCallId: `batch6-call-${idx}`,
        roleSlug: 'advisor',
        goal: `Check item #${idx}`,
        doneCriteria: `Done #${idx}`,
      })
      if (!enq.ok) throw new Error(`expected enqueue #${idx}`)
      delegationIds.push(enq.delegationId)
    }
    completeRun(env6.db, env6.sessionId, lead6.id, 'claude', 'Queued 6 checks.')

    const startedFirst = env6.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: delegationIds[0]!,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!startedFirst.ok) throw new Error('expected first delegation to start')

    const page = env6.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env6.sessionId,
    })
    if (page.scope !== 'messages') throw new Error('expected messages page')
    expect((page.header.delegations ?? []).length).toBeLessThanOrEqual(4)
    const combinedIds = new Set([
      ...(page.header.delegations ?? []).map((d) => d.id),
      ...(page.pageDelegations ?? []).map((d) => d.id),
    ])
    for (const id of delegationIds) {
      expect(combinedIds.has(id)).toBe(true)
    }

    // Also verify when 20 older settled delegations occupy pageDelegations alongside an active
    // 16-member batch (4 in header + 12 queued), readPage prioritizes all 12 active siblings within 25 items!
    const envCap = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    for (let oldIdx = 1; oldIdx <= 20; oldIdx += 1) {
      const oldLead = beginLeadRun(envCap.db, envCap.sessionId, `Old check #${oldIdx}`, {
        expectedCommentsRevision: oldIdx - 1,
      })
      const oldDel = envCap.db.conversationRepository.enqueueRoleDelegation({
        sessionId: envCap.sessionId,
        rootUserMessageId: oldLead.userMessageId,
        parentRunId: oldLead.id,
        nativeCallId: `old-cap-${oldIdx}`,
        roleSlug: 'advisor',
        goal: `Old ${oldIdx}`,
        doneCriteria: 'Done',
      })
      if (!oldDel.ok) throw new Error('expected old enqueue')
      completeRun(envCap.db, envCap.sessionId, oldLead.id, 'claude', `Old lead #${oldIdx}`)
      const oldSpec = envCap.db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: oldDel.delegationId,
        authorization: { mode: 'auto', isGitRepo: false },
      })
      if (!oldSpec.ok) throw new Error('expected old spec start')
      completeRun(envCap.db, envCap.sessionId, oldSpec.run.id, 'codex', `Old spec #${oldIdx}`)
      envCap.db.conversationRepository.settleDelegatedSpecialistRun({
        delegationId: oldDel.delegationId,
        status: 'completed',
        resultSummary: 'ok',
      })
      envCap.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: oldDel.delegationId,
        yieldOnly: true,
      })
    }
    const lead16 = beginLeadRun(envCap.db, envCap.sessionId, '16-member active batch', {
      expectedCommentsRevision: 20,
    })
    const batch16Ids: string[] = []
    for (let idx = 1; idx <= 16; idx += 1) {
      const enq = envCap.db.conversationRepository.enqueueRoleDelegation({
        sessionId: envCap.sessionId,
        rootUserMessageId: lead16.userMessageId,
        parentRunId: lead16.id,
        nativeCallId: `cap16-${idx}`,
        roleSlug: 'advisor',
        goal: `Active #${idx}`,
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error(`expected cap16 #${idx}`)
      batch16Ids.push(enq.delegationId)
    }
    completeRun(envCap.db, envCap.sessionId, lead16.id, 'claude', 'Running 16 checks.')

    const capPage = envCap.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: envCap.sessionId,
    })
    if (capPage.scope !== 'messages') throw new Error('expected capPage')
    expect((capPage.pageDelegations ?? []).length).toBeLessThanOrEqual(25)
    const capVisibleIds = new Set([
      ...(capPage.header.delegations ?? []).map((d) => d.id),
      ...(capPage.pageDelegations ?? []).map((d) => d.id),
    ])
    for (const id of batch16Ids) {
      expect(capVisibleIds.has(id)).toBe(true)
    }

    // 4. Astra R3 #1: Turn 1 had a 16-member completed parallel batch (`oldBatchId`) in `page.runs`,
    //    followed by Turn 2 having an active 16-member parallel batch (`newBatchId`):
    //    - latest readPage evicts `oldBatchId` entries cleanly inside the 25-item cap so all 16 `newBatchId` members survive;
    //    - older-history pagination (beforeSequence targeting Turn 1) while Turn 2 has a running specialist
    //      NEVER leaks `newBatchId` queued siblings into Turn 1's `pageDelegations`.
    const envDualBatch = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const oldBatchLead = beginLeadRun(envDualBatch.db, envDualBatch.sessionId, 'Turn 1 16-batch', {
      expectedCommentsRevision: 0,
    })
    const oldBatchIds: string[] = []
    for (let idx = 1; idx <= 16; idx += 1) {
      const enq = envDualBatch.db.conversationRepository.enqueueRoleDelegation({
        sessionId: envDualBatch.sessionId,
        rootUserMessageId: oldBatchLead.userMessageId,
        parentRunId: oldBatchLead.id,
        nativeCallId: `old-b16-${idx}`,
        roleSlug: 'advisor',
        goal: `OldBatch #${idx}`,
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error(`expected old-b16 #${idx}`)
      oldBatchIds.push(enq.delegationId)
    }
    completeRun(
      envDualBatch.db,
      envDualBatch.sessionId,
      oldBatchLead.id,
      'claude',
      'Turn 1 started.',
    )
    for (let idx = 0; idx < oldBatchIds.length; idx += 1) {
      const id = oldBatchIds[idx]!
      const started = envDualBatch.db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: id,
        authorization: { mode: 'auto', isGitRepo: false },
      })
      if (!started.ok) throw new Error(`expected old spec start #${idx + 1}`)
      completeRun(
        envDualBatch.db,
        envDualBatch.sessionId,
        started.run.id,
        'codex',
        `Old #${idx + 1}`,
      )
      envDualBatch.db.conversationRepository.settleDelegatedSpecialistRun({
        delegationId: id,
        status: 'completed',
        resultSummary: 'done',
      })
    }
    const resumeOldLead = envDualBatch.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: oldBatchIds[0]!,
    })
    if (!resumeOldLead?.run) throw new Error('expected Turn 1 resume Lead')
    completeRun(
      envDualBatch.db,
      envDualBatch.sessionId,
      resumeOldLead.run.id,
      'claude',
      'Turn 1 synthesized.',
    )

    const newBatchLead = beginLeadRun(envDualBatch.db, envDualBatch.sessionId, 'Turn 2 16-batch', {
      expectedCommentsRevision: 1,
    })
    const newBatchIds: string[] = []
    for (let idx = 1; idx <= 16; idx += 1) {
      const enq = envDualBatch.db.conversationRepository.enqueueRoleDelegation({
        sessionId: envDualBatch.sessionId,
        rootUserMessageId: newBatchLead.userMessageId,
        parentRunId: newBatchLead.id,
        nativeCallId: `new-b16-${idx}`,
        roleSlug: 'advisor',
        goal: `NewBatch #${idx}`,
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error(`expected new-b16 #${idx}`)
      newBatchIds.push(enq.delegationId)
    }
    completeRun(
      envDualBatch.db,
      envDualBatch.sessionId,
      newBatchLead.id,
      'claude',
      'Turn 2 running.',
    )
    const startedNewFirst = envDualBatch.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: newBatchIds[0]!,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!startedNewFirst.ok) throw new Error('expected new spec #1 start')

    const latestDualPage = envDualBatch.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: envDualBatch.sessionId,
    })
    if (latestDualPage.scope !== 'messages') throw new Error('expected latestDualPage')
    expect((latestDualPage.pageDelegations ?? []).length).toBeLessThanOrEqual(25)
    const latestVisibleIds = new Set([
      ...(latestDualPage.header.delegations ?? []).map((d) => d.id),
      ...(latestDualPage.pageDelegations ?? []).map((d) => d.id),
    ])
    for (const id of newBatchIds) {
      expect(latestVisibleIds.has(id)).toBe(true)
    }

    const turn2RootMsg = latestDualPage.messages.find(
      (m) => m.message.id === newBatchLead.userMessageId,
    )
    if (!turn2RootMsg) throw new Error('expected Turn 2 root message')
    const olderDualPage = envDualBatch.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: envDualBatch.sessionId,
      beforeSequence: turn2RootMsg.message.sequence,
    })
    if (olderDualPage.scope !== 'messages') throw new Error('expected olderDualPage')
    const olderPageDelIds = new Set((olderDualPage.pageDelegations ?? []).map((d) => d.id))
    for (const queuedId of newBatchIds.slice(1)) {
      expect(olderPageDelIds.has(queuedId)).toBe(false)
    }
  }, 20_000)

  it('closes Astra R2 S1-R2-F1/F2 & S2-Adv: 25-run zero-output cursor rollback + activities hydration, large unsealed non-BMP async pagination + invalid_input, and cumulative newObserved triage', async () => {
    // 1. Multi-root 25-run saturation with pre-first-char failed specialists rolls back cursor cleanly
    //    and hydrates omitted zero-output runs via both older pagination and scope: 'activities'.
    const env = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const makeBatchTurn = (label: string, okCount: number, zeroOutputFailCount: number) => {
      const lead = beginLeadRun(env.db, env.sessionId, label, {
        expectedCommentsRevision: env.db.conversationRepository.read(env.sessionId)
          .commentsRevision,
      })
      const total = okCount + zeroOutputFailCount
      const delIds: string[] = []
      for (let i = 0; i < total; i += 1) {
        const enq = env.db.conversationRepository.enqueueRoleDelegation({
          sessionId: env.sessionId,
          rootUserMessageId: lead.userMessageId,
          parentRunId: lead.id,
          nativeCallId: `${label}-${i}`,
          roleSlug: 'advisor',
          goal: `${label} item ${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error(enq.code)
        delIds.push(enq.delegationId)
      }
      completeRun(env.db, env.sessionId, lead.id, 'claude', `${label} dispatched`)
      const zeroFailRunIds: string[] = []
      for (let i = 0; i < total; i += 1) {
        const started = env.db.conversationRepository.beginDelegatedSpecialistRun({
          delegationId: delIds[i]!,
          authorization: { mode: 'auto', isGitRepo: false },
        })
        if (!started.ok) throw new Error('expected specialist start')
        if (i < okCount) {
          completeRun(env.db, env.sessionId, started.run.id, 'codex', `${label} report ${i}`)
          env.db.conversationRepository.settleDelegatedSpecialistRun({
            delegationId: delIds[i]!,
            status: 'completed',
            resultSummary: `ok ${i}`,
          })
        } else {
          env.db.conversationRepository.failRun(
            started.run.id,
            'agent_process_crash',
            'Crashed before first token',
            false,
          )
          env.db.conversationRepository.settleDelegatedSpecialistRun({
            delegationId: delIds[i]!,
            status: 'failed',
            declineReason: 'agent_process_crash',
          })
          zeroFailRunIds.push(started.run.id)
        }
      }
      const resume = env.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: delIds[0]!,
      })
      if (!resume) throw new Error('expected synthesis resume')
      completeRun(env.db, env.sessionId, resume.run.id, 'claude', `${label} synthesized`)
      return { lead, delIds, zeroFailRunIds }
    }
    const turn1 = makeBatchTurn('B1', 9, 3)
    const turn2 = makeBatchTurn('B2', 9, 3)
    const collectedRunIds = new Set<string>()
    let page = env.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: env.sessionId,
    })
    if (page.scope !== 'messages') throw new Error('expected messages page')
    for (let hop = 0; hop < 4; hop += 1) {
      expect(page.runs.length).toBeLessThanOrEqual(25)
      for (const r of page.runs) collectedRunIds.add(r.id)
      if (!page.hasOlder) break
      const oldest = page.messages[0]?.message
      if (!oldest) break
      const next = env.db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: env.sessionId,
        beforeSequence: oldest.sequence,
      })
      if (next.scope !== 'messages') throw new Error('expected older messages page')
      page = next
    }
    for (const failRunId of [...turn1.zeroFailRunIds, ...turn2.zeroFailRunIds]) {
      expect(collectedRunIds.has(failRunId)).toBe(true)
    }
    const actPage = env.db.conversationRepository.readPage({
      scope: 'activities',
      sessionId: env.sessionId,
      runId: turn1.zeroFailRunIds[0]!,
    })
    if (actPage.scope !== 'activities') throw new Error('expected activities page')
    expect(actPage.run?.id).toBe(turn1.zeroFailRunIds[0]!)
    expect(actPage.delegation?.specialistRunId).toBe(turn1.zeroFailRunIds[0]!)

    // 2. Large (>128 KiB) unsealed non-BMP emoji report pagination via tasks.resultAsync + AbortSignal + range error.
    const bigBody = `🚀${'a'.repeat(140_000)}🎯END`
    const bigLead = beginLeadRun(env.db, env.sessionId, 'Big unsealed report', {
      expectedCommentsRevision: env.db.conversationRepository.read(env.sessionId).commentsRevision,
    })
    const bigEnq = env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: env.sessionId,
      rootUserMessageId: bigLead.userMessageId,
      parentRunId: bigLead.id,
      nativeCallId: 'big-unsealed-1',
      roleSlug: 'advisor',
      goal: 'Produce huge report',
      doneCriteria: 'Done',
    })
    if (!bigEnq.ok) throw new Error(bigEnq.code)
    completeRun(env.db, env.sessionId, bigLead.id, 'claude', 'Dispatched big report')
    const bigSpec = env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: bigEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!bigSpec.ok) throw new Error('expected big specialist start')
    completeRun(env.db, env.sessionId, bigSpec.run.id, 'codex', bigBody)
    env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: bigEnq.delegationId,
      status: 'completed',
      resultSummary: 'short summary',
    })
    const readerLead = beginLeadRun(env.db, env.sessionId, 'Read huge report', {
      expectedCommentsRevision: env.db.conversationRepository.read(env.sessionId).commentsRevision,
    })
    env.db.drizzle.run(
      sql`UPDATE agent_runs SET status='running', dispatch_phase='accepted' WHERE id=${readerLead.id}`,
    )
    let reconstructed = ''
    let cursorOffset = 0
    let rev: number | undefined
    for (let pages = 0; pages < 45; pages += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential forward pagination verifies LRU checkpoint continuity.
      const res = await env.db.conversationRepository.tasks.resultAsync(
        readerLead.id,
        env.sessionId,
        bigEnq.delegationId,
        { section: 'full', offset: cursorOffset, ...(rev ? { resultRevision: rev } : {}) },
      )
      expect(res).toBeDefined()
      rev ??= res!.resultRevision!
      reconstructed += res!.excerpt
      if (!res!.truncated) break
      cursorOffset += res!.excerpt.length
    }
    expect(reconstructed).toBe(bigBody)
    // Out-of-range and surrogate-splitting offsets throw TaskResultRangeError.
    await expect(
      env.db.conversationRepository.tasks.resultAsync(
        readerLead.id,
        env.sessionId,
        bigEnq.delegationId,
        { section: 'full', offset: 1, resultRevision: rev },
      ),
    ).rejects.toThrow(/splits a Unicode character/u)
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      env.db.conversationRepository.tasks.resultAsync(
        readerLead.id,
        env.sessionId,
        bigEnq.delegationId,
        { section: 'full', offset: 0, resultRevision: rev },
        aborted.signal,
      ),
    ).rejects.toThrow(/abort/iu)

    // Mid-pagination content_revision drift invalidates stale resultRevision, and losing Lead ownership rejects.
    const bigSpecRun = env.db.conversationRepository
      .read(env.sessionId)
      .runs.find((r) => r.id === bigSpec.run.id)
    expect(bigSpecRun?.responseMessageId).toBeTruthy()
    const bigActPage = env.db.conversationRepository.readPage({
      scope: 'activities',
      sessionId: env.sessionId,
      runId: bigSpec.run.id,
    })
    if (bigActPage.scope !== 'activities') throw new Error('expected activities page')
    expect(bigActPage.responseMessage?.message.id).toBe(bigSpecRun!.responseMessageId)
    expect(bigActPage.responseMessage?.message.runId).toBe(bigSpec.run.id)

    env.db.drizzle.run(
      sql`UPDATE conversation_messages SET content_revision = content_revision + 1 WHERE id=${bigSpecRun!.responseMessageId!}`,
    )
    const afterRevBump = await env.db.conversationRepository.tasks.resultAsync(
      readerLead.id,
      env.sessionId,
      bigEnq.delegationId,
      { section: 'full', offset: 0, resultRevision: rev },
    )
    expect(afterRevBump?.resultRevision).toBe(rev)
    // Revoke caller Lead active ownership -> tasks.resultAsync fails closed.
    env.db.drizzle.run(sql`UPDATE agent_runs SET status='interrupted' WHERE id=${readerLead.id}`)
    await expect(
      env.db.conversationRepository.tasks.resultAsync(
        readerLead.id,
        env.sessionId,
        bigEnq.delegationId,
        { section: 'full', offset: 0 },
      ),
    ).rejects.toThrow(/active main Lead turn/u)

    // 3. Shard 1 S1-CR1-F1: Same root message creates 1 standalone zero-output failed delegation,
    //    then two 13-member zero-output terminal fan-out batches -> earliest standalone failed run
    //    MUST remain discoverable across cold message pagination.
    const s1Env = await openMemoryDb({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const s1Lead1 = beginLeadRun(s1Env.db, s1Env.sessionId, 'Single root multi-wave zero-output', {
      expectedCommentsRevision: 0,
    })
    const soloEnq = s1Env.db.conversationRepository.enqueueRoleDelegation({
      sessionId: s1Env.sessionId,
      rootUserMessageId: s1Lead1.userMessageId,
      parentRunId: s1Lead1.id,
      nativeCallId: 'solo-zero-fail',
      roleSlug: 'advisor',
      goal: 'Standalone zero-output check',
      doneCriteria: 'Done',
    })
    if (!soloEnq.ok) throw new Error(soloEnq.code)
    completeRun(s1Env.db, s1Env.sessionId, s1Lead1.id, 'claude', 'Wave 1 dispatched')
    const soloSpec = s1Env.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: soloEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!soloSpec.ok) throw new Error('expected solo specialist start')
    s1Env.db.conversationRepository.failRun(
      soloSpec.run.id,
      'agent_process_crash',
      'Solo crashed before first char',
      false,
    )
    s1Env.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: soloEnq.delegationId,
      status: 'failed',
      declineReason: 'agent_process_crash',
    })
    let prevDelId = soloEnq.delegationId
    for (const wave of ['W2', 'W3'] as const) {
      const waveLead = s1Env.db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: prevDelId,
      })
      if (!waveLead) throw new Error(`expected resume lead for ${wave}`)
      const waveDelIds: string[] = []
      for (let i = 0; i < 13; i += 1) {
        const enq = s1Env.db.conversationRepository.enqueueRoleDelegation({
          sessionId: s1Env.sessionId,
          rootUserMessageId: s1Lead1.userMessageId,
          parentRunId: waveLead.run.id,
          nativeCallId: `${wave}-${i}`,
          roleSlug: 'advisor',
          goal: `${wave} zero-output ${i}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error(enq.code)
        waveDelIds.push(enq.delegationId)
      }
      completeRun(s1Env.db, s1Env.sessionId, waveLead.run.id, 'claude', `${wave} dispatched`)
      for (const delId of waveDelIds) {
        const started = s1Env.db.conversationRepository.beginDelegatedSpecialistRun({
          delegationId: delId,
          authorization: { mode: 'auto', isGitRepo: false },
        })
        if (!started.ok) throw new Error('expected wave specialist start')
        s1Env.db.conversationRepository.failRun(
          started.run.id,
          'agent_process_crash',
          'Batch member crashed before first char',
          false,
        )
        s1Env.db.conversationRepository.settleDelegatedSpecialistRun({
          delegationId: delId,
          status: 'failed',
          declineReason: 'agent_process_crash',
        })
      }
      prevDelId = waveDelIds[0]!
    }
    const finalSynth = s1Env.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: prevDelId,
    })
    if (!finalSynth) throw new Error('expected final synthesis')
    completeRun(s1Env.db, s1Env.sessionId, finalSynth.run.id, 'claude', 'All waves finished')

    const s1FoundRunIds = new Set<string>()
    let s1Page = s1Env.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: s1Env.sessionId,
    })
    if (s1Page.scope !== 'messages') throw new Error('expected messages page')
    for (let hop = 0; hop < 8; hop += 1) {
      expect(s1Page.runs.length).toBeLessThanOrEqual(25)
      for (const r of s1Page.runs) s1FoundRunIds.add(r.id)
      if (!s1Page.hasOlder) break
      const oldest = s1Page.messages[0]?.message
      if (!oldest) break
      const next = s1Env.db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: s1Env.sessionId,
        beforeSequence: oldest.sequence,
      })
      if (next.scope !== 'messages') throw new Error('expected older messages page')
      s1Page = next
    }
    expect(s1FoundRunIds.has(soloSpec.run.id)).toBe(true)
  }, 30_000)

  it('R02: freezes synthesis when intervening user input is failed, direct non-Lead, or pending/paused', async () => {
    const setupActiveAdvisor = async () => {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const t1 = beginLeadRun(db, sessionId, 'Turn 1 delegate advisor')
      const enq = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: t1.userMessageId,
        parentRunId: t1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Review code',
        doneCriteria: 'Report',
      })
      if (!enq.ok) throw new Error(enq.code)
      completeRun(db, sessionId, t1.id, 'claude', 'Delegated')
      const spec = repo.beginDelegatedSpecialistRun({
        delegationId: enq.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!spec.ok) throw new Error(spec.reason)
      return { db, repo, sessionId, t1, delegationId: enq.delegationId, specRunId: spec.run.id }
    }

    // (a) Completed Turn 2 followed by a failed Turn 3 -> strictFrozenResume with freezeReason='unhandled_user_input'.
    const fFailed = await setupActiveAdvisor()
    const t2Ok = beginLeadRun(fFailed.db, fFailed.sessionId, 'Turn 2 ok', {
      expectedCommentsRevision: fFailed.repo.read(fFailed.sessionId).commentsRevision,
    })
    completeRun(fFailed.db, fFailed.sessionId, t2Ok.id, 'claude', 'Handled Turn 2')
    const t3Fail = beginLeadRun(fFailed.db, fFailed.sessionId, 'Turn 3 failed', {
      expectedCommentsRevision: fFailed.repo.read(fFailed.sessionId).commentsRevision,
    })
    fFailed.repo.failRun(t3Fail.id, 'agent_process_crash', 'Turn 3 crashed', false)
    completeRun(fFailed.db, fFailed.sessionId, fFailed.specRunId, 'codex', 'Report ready')
    fFailed.repo.settleDelegatedSpecialistRun({
      delegationId: fFailed.delegationId,
      expectedSpecialistRunId: fFailed.specRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Report ready',
    })
    const resFailed = fFailed.repo.beginDelegationResumeLeadRun({
      delegationId: fFailed.delegationId,
    })!
    expect(resFailed.intentChanged).toBe(true)
    expect(resFailed.strictFrozenResume).toBe(true)
    expect(resFailed.freezeReason).toBe('unhandled_user_input')
    expect(resFailed.run.turnWriteAccess).toBe('read_only')
    expect(
      fFailed.repo.enqueueRoleDelegation({
        sessionId: fFailed.sessionId,
        rootUserMessageId: resFailed.run.userMessageId,
        parentRunId: resFailed.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'coder',
        goal: 'Blocked edit',
        doneCriteria: 'Blocked',
      }),
    ).toMatchObject({ ok: false, code: 'turn_superseded' })

    // (b) Direct non-Lead Turn 2 (@advisor) -> Lead never saw Turn 2 -> strictFrozenResume ('unhandled_user_input').
    const fDirect = await setupActiveAdvisor()
    completeRun(fDirect.db, fDirect.sessionId, fDirect.specRunId, 'codex', 'Report ready')
    fDirect.repo.settleDelegatedSpecialistRun({
      delegationId: fDirect.delegationId,
      expectedSpecialistRunId: fDirect.specRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Report ready',
    })
    const sessionDirect = fDirect.db.sessionRepository.find(fDirect.sessionId)!
    const advisorRole = sessionDirect.settings.roles.find((r) => r.slug === 'advisor')!
    const directRun = fDirect.repo.beginRun({
      sessionId: fDirect.sessionId,
      clientMessageId: randomUUID(),
      content: 'Direct question to advisor',
      agentId: advisorRole.agentId,
      roleId: advisorRole.id,
      roleSlug: advisorRole.slug,
      roleDisplayName: advisorRole.displayName,
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: sessionDirect.settingsRevision,
      expectedCommentsRevision: fDirect.repo.read(fDirect.sessionId).commentsRevision,
      commentIds: [],
      model: null,
      effort: null,
      route: { type: 'agent', agentId: advisorRole.agentId },
    }).run
    completeRun(fDirect.db, fDirect.sessionId, directRun.id, 'codex', 'Direct answer')
    const resDirect = fDirect.repo.beginDelegationResumeLeadRun({
      delegationId: fDirect.delegationId,
    })!
    expect(resDirect.intentChanged).toBe(true)
    expect(resDirect.strictFrozenResume).toBe(true)
    expect(resDirect.freezeReason).toBe('unhandled_user_input')
    expect(resDirect.run.turnWriteAccess).toBe('read_only')

    // (c) Queued/paused collaboration_inputs row -> strictFrozenResume ('pending_input') even without intentChanged.
    const fPending = await setupActiveAdvisor()
    const pendingClientId = randomUUID()
    const { inputId: pendingInputId } = fPending.repo.writeConversationInput(
      { type: 'begin', sessionId: fPending.sessionId, clientMessageId: pendingClientId },
      'sender',
    )
    fPending.repo.writeConversationInput(
      {
        type: 'append',
        sessionId: fPending.sessionId,
        inputId: pendingInputId,
        offset: 0,
        text: 'Paused message',
      },
      'sender',
    )
    fPending.repo.writeConversationInput(
      { type: 'seal', sessionId: fPending.sessionId, inputId: pendingInputId },
      'sender',
    )
    fPending.repo.receiveQueuedInput(
      {
        sessionId: fPending.sessionId,
        clientMessageId: pendingClientId,
        inputId: pendingInputId,
        content: 'Paused message',
        expectedCommentsRevision: fPending.repo.read(fPending.sessionId).commentsRevision,
        commentIds: [],
        route: { type: 'primary' },
      },
      pendingInputId,
      'claude',
      'sender',
      fPending.t1.id,
      true,
      { initialQueueState: 'paused', initialQueueReason: 'Paused for test' },
    )
    completeRun(fPending.db, fPending.sessionId, fPending.specRunId, 'codex', 'Report ready')
    fPending.repo.settleDelegatedSpecialistRun({
      delegationId: fPending.delegationId,
      expectedSpecialistRunId: fPending.specRunId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Report ready',
    })
    const resPending = fPending.repo.beginDelegationResumeLeadRun({
      delegationId: fPending.delegationId,
    })!
    expect(resPending.strictFrozenResume).toBe(true)
    expect(resPending.freezeReason).toBe('pending_input')
    expect(resPending.run.turnWriteAccess).toBe('read_only')
  })

  it('R03: freezes Turn 1 synthesis with pending_writer while protecting Turn 2 awaiting_approval/approved write delegation from false cancellation', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    // Turn 1 delegates @advisor
    const t1 = beginLeadRun(db, sessionId, 'Turn 1 start advisor')
    const advEnq = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: t1.userMessageId,
      parentRunId: t1.id,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Inspect architecture',
      doneCriteria: 'Report',
    })
    if (!advEnq.ok) throw new Error(advEnq.code)
    completeRun(db, sessionId, t1.id, 'claude', 'Advisor running')
    const advSpec = repo.beginDelegatedSpecialistRun({
      delegationId: advEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!advSpec.ok) throw new Error(advSpec.reason)

    // Turn 2 delegates @coder -> awaiting_approval
    const t2 = beginLeadRun(db, sessionId, 'Turn 2 implement fix', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    const writeEnq = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: t2.userMessageId,
      parentRunId: t2.id,
      nativeCallId: randomUUID(),
      roleSlug: 'coder',
      goal: 'Implement fix',
      doneCriteria: 'Tests pass',
    })
    if (!writeEnq.ok) throw new Error(writeEnq.code)
    completeRun(db, sessionId, t2.id, 'claude', 'Waiting approval for @coder')
    const prompt = repo.prepareDelegationApproval(writeEnq.delegationId, true)!.delegation
      .approvalPrompt!

    // Turn 1 @advisor completes while Turn 2 @coder is awaiting_approval -> synthesis freezes with pending_writer.
    completeRun(db, sessionId, advSpec.run.id, 'codex', 'Advisor done')
    repo.settleDelegatedSpecialistRun({
      delegationId: advEnq.delegationId,
      expectedSpecialistRunId: advSpec.run.id,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Advisor done',
    })
    const synth = repo.beginDelegationResumeLeadRun({ delegationId: advEnq.delegationId })!
    expect(synth.strictFrozenResume).toBe(true)
    expect(synth.freezeReason).toBe('pending_writer')
    expect(synth.run.turnWriteAccess).toBe('read_only')
    expect(repo.delegationResumeFacts(synth.run.id)).toMatchObject({
      strictFrozenResume: true,
      freezeReason: 'pending_writer',
    })
    completeRun(db, sessionId, synth.run.id, 'claude', 'Noted advisor report')

    // Approving and starting Turn 2 @coder MUST succeed (not falsely cancelled by older Turn 1 synthesis!).
    repo.recordDelegationDecision({
      sessionId,
      delegationId: writeEnq.delegationId,
      decision: 'allow_once',
      expectedPromptId: prompt.promptId,
      isGitRepo: true,
    })
    const startedCoder = repo.beginDelegatedSpecialistRun({
      delegationId: writeEnq.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(startedCoder.ok).toBe(true)
    expect(repo.getRoleDelegation(writeEnq.delegationId)?.status).toBe('running')
  })

  it('R04: authorized writable synthesis can delegate @coder without Turn 2 superseding it, while post-synthesis Turn 3 revokes unstarted @coder', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
      extraRoles: [makeCoderRole()],
    })
    const repo = db.conversationRepository
    const t1 = beginLeadRun(db, sessionId, 'Turn 1 delegate advisor')
    const advEnq = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: t1.userMessageId,
      parentRunId: t1.id,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Audit',
      doneCriteria: 'Report',
    })
    if (!advEnq.ok) throw new Error(advEnq.code)
    completeRun(db, sessionId, t1.id, 'claude', 'Advisor running')
    const advSpec = repo.beginDelegatedSpecialistRun({
      delegationId: advEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!advSpec.ok) throw new Error(advSpec.reason)

    // Intervening Turn 2 completes cleanly on Lead.
    const t2 = beginLeadRun(db, sessionId, 'Turn 2 quick question', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    completeRun(db, sessionId, t2.id, 'claude', 'Answered cleanly')

    completeRun(db, sessionId, advSpec.run.id, 'codex', 'Found issue')
    repo.settleDelegatedSpecialistRun({
      delegationId: advEnq.delegationId,
      expectedSpecialistRunId: advSpec.run.id,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Found issue',
    })

    // Authorized writable synthesis delegates @coder.
    const synth = repo.beginDelegationResumeLeadRun({ delegationId: advEnq.delegationId })!
    expect(synth.strictFrozenResume).toBe(false)
    expect(synth.run.turnWriteAccess).toBe('write')
    expect(synth.run.userMessageId).toBe(t1.userMessageId)
    const writeEnq = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: synth.run.userMessageId,
      parentRunId: synth.run.id,
      nativeCallId: randomUUID(),
      roleSlug: 'coder',
      goal: 'Fix audited issue',
      doneCriteria: 'Fixed',
    })
    if (!writeEnq.ok) throw new Error(writeEnq.code)
    completeRun(db, sessionId, synth.run.id, 'claude', 'Delegated @coder')

    // Turn 2 happened BEFORE synthesis -> MUST NOT supersede synth's @coder!
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, synth.run.id)).toBe(false)
    const prompt = repo.prepareDelegationApproval(writeEnq.delegationId, true)!.delegation
      .approvalPrompt!
    repo.recordDelegationDecision({
      sessionId,
      delegationId: writeEnq.delegationId,
      decision: 'allow_once',
      expectedPromptId: prompt.promptId,
      isGitRepo: true,
    })
    const startedCoder = repo.beginDelegatedSpecialistRun({
      delegationId: writeEnq.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(startedCoder.ok).toBe(true)

    // Verify a post-synthesis queued input DOES mark synth as superseded for a fresh unstarted writer.
    completeRun(db, sessionId, startedCoder.ok ? startedCoder.run.id : '', 'codex', 'Fixed')
    repo.settleDelegatedSpecialistRun({
      delegationId: writeEnq.delegationId,
      expectedSpecialistRunId: startedCoder.ok ? startedCoder.run.id : '',
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Fixed',
    })
    const synth2 = repo.beginDelegationResumeLeadRun({ delegationId: writeEnq.delegationId })!
    const writeEnq2 = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: synth2.run.userMessageId,
      parentRunId: synth2.run.id,
      nativeCallId: randomUUID(),
      roleSlug: 'coder',
      goal: 'Second fix',
      doneCriteria: 'Fixed',
    })
    if (!writeEnq2.ok) throw new Error(writeEnq2.code)
    completeRun(db, sessionId, synth2.run.id, 'claude', 'Delegated second @coder')
    const queuedClientId = randomUUID()
    const { inputId: queuedInputId } = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: queuedClientId },
      'sender',
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId: queuedInputId, offset: 0, text: 'Hold on' },
      'sender',
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId: queuedInputId }, 'sender')
    repo.receiveQueuedInput(
      {
        sessionId,
        clientMessageId: queuedClientId,
        inputId: queuedInputId,
        content: 'Hold on',
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        commentIds: [],
        route: { type: 'primary' },
      },
      queuedInputId,
      'claude',
      'sender',
      synth2.run.id,
      true,
      { initialQueueState: 'paused', initialQueueReason: 'Paused for test' },
    )
    expect(hasSupersedingUserInputTx(db.drizzle, sessionId, synth2.run.id)).toBe(true)
  })

  it('R05 & R09: disables silent incremental_triage on cross-intent synthesis child batches while preserving claimReady, fails closed on legacy journal rows, and keeps hot queries indexed', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadAgentId: 'claude',
      advisorAgentId: 'codex',
    })
    const repo = db.conversationRepository
    const t1 = beginLeadRun(db, sessionId, 'Turn 1 old goal')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: t1.userMessageId,
      parentRunId: t1.id,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Initial scan',
      doneCriteria: 'Done',
    })
    if (!d1.ok) throw new Error(d1.code)
    completeRun(db, sessionId, t1.id, 'claude', 'Started')
    const s1 = repo.beginDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!s1.ok) throw new Error(s1.reason)

    // Intervening Turn 2 completes cleanly -> advances intentRevision to 2.
    const t2 = beginLeadRun(db, sessionId, 'Turn 2 new goal', {
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    completeRun(db, sessionId, t2.id, 'claude', 'Done')

    completeRun(db, sessionId, s1.run.id, 'codex', 'Scan done')
    repo.settleDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      expectedSpecialistRunId: s1.run.id,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Scan done',
    })
    const synth = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
    expect(synth.intentChanged).toBe(true)
    expect(synth.strictFrozenResume).toBe(false)

    // Cross-intent synthesis delegates 2 parallel @advisor checks.
    const childA = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: synth.run.userMessageId,
      parentRunId: synth.run.id,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Check A',
      doneCriteria: 'Done',
    })
    const childB = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: synth.run.userMessageId,
      parentRunId: synth.run.id,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Check B',
      doneCriteria: 'Done',
    })
    if (!childA.ok || !childB.ok) throw new Error('Expected child fanout enqueue ok')
    completeRun(db, sessionId, synth.run.id, 'claude', 'Dispatched 2 follow-ups')

    const batchId = repo.getRoleDelegation(childA.delegationId)!.fanoutBatchId!
    const runA = repo.beginDelegatedSpecialistRun({
      delegationId: childA.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    const runB = repo.beginDelegatedSpecialistRun({
      delegationId: childB.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!runA.ok || !runB.ok) throw new Error('Expected child specialists to start')
    completeRun(db, sessionId, runA.run.id, 'codex', 'A done')
    repo.settleDelegatedSpecialistRun({
      delegationId: childA.delegationId,
      expectedSpecialistRunId: runA.run.id,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'A done',
    })

    // R05: snapshot() remains non-null so claimReady() works, but triageDeliveries is empty and current is false.
    const snap = repo.triage.snapshot(sessionId, batchId)
    expect(snap).toBeDefined()
    expect(snap?.triageDeliveries).toEqual([])
    expect(snap?.current).toBe(false)
    expect(repo.triage.hasPendingEscalation(sessionId, batchId)).toBe(false)

    // Completing childB still lets normal batch synthesis claim cleanly.
    completeRun(db, sessionId, runB.run.id, 'codex', 'B done')
    repo.settleDelegatedSpecialistRun({
      delegationId: childB.delegationId,
      expectedSpecialistRunId: runB.run.id,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'B done',
    })
    const finalSynth = repo.beginDelegationResumeLeadRun({ delegationId: childA.delegationId })
    expect(finalSynth?.run.roleId).toBe(LEAD_ROLE_ID)

    // R09: Legacy journal rows fail closed in delegationResumeFacts().
    db.drizzle.run(sql`
      UPDATE agent_event_journal
      SET payload = json_set(
        json_remove(payload, '$.freezeReason'),
        '$.intentChanged', json('true'),
        '$.strictFrozenResume', json('true'),
        '$.workflowOrSideChatFrozenResume', json('false')
      )
      WHERE run_id = ${synth.run.id} AND event_type = 'delegation.lead_resumed'
    `)
    expect(repo.delegationResumeFacts(synth.run.id)).toMatchObject({
      strictFrozenResume: true,
      workflowOrSideChatFrozenResume: false,
      intentChanged: true,
    })

    db.drizzle.run(sql`
      UPDATE agent_event_journal
      SET payload = json_remove(payload, '$.strictFrozenResume', '$.workflowOrSideChatFrozenResume')
      WHERE run_id = ${synth.run.id} AND event_type = 'delegation.lead_resumed'
    `)
    expect(repo.delegationResumeFacts(synth.run.id)).toMatchObject({
      strictFrozenResume: true,
      workflowOrSideChatFrozenResume: true,
      intentChanged: true,
    })

    // Verify indexed EXPLAIN QUERY PLAN for hot intervening-input scan (no full table scan).
    const plan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          SELECT m.id FROM conversation_messages m
          WHERE m.session_id=${sessionId} AND m.role='user' AND m.sequence>0
          ORDER BY m.sequence ASC LIMIT 65`,
      )
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).not.toContain('SCAN m')
    expect(plan).toContain('SEARCH m USING INDEX')
  })

  it('Review R1 F1-F5: propagates freeze across S1->D2->S2, restores multi-hop writable synthesis, freezes @all and standalone /review, and skips triage after consumed steer', async () => {
    const finishAdvisor = (db: PactDatabase, sessionId: string, delegationId: string) => {
      const repo = db.conversationRepository
      const started = repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!started.ok) throw new Error(started.reason)
      completeRun(db, sessionId, started.run.id, 'codex', 'Advisor done')
      repo.settleDelegatedSpecialistRun({
        delegationId,
        expectedSpecialistRunId: started.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Advisor done',
      })
    }

    // F1: S1 frozen by paused input -> delegates D2 -> user removes paused input -> S2 MUST stay strictFrozenResume=true & block @coder.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'First check',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Delegated D1')
      finishAdvisor(db, sessionId, d1.delegationId)
      const qClient = randomUUID()
      const { inputId } = repo.writeConversationInput(
        { type: 'begin', sessionId, clientMessageId: qClient },
        'sender',
      )
      repo.writeConversationInput(
        { type: 'append', sessionId, inputId, offset: 0, text: 'Wait' },
        'sender',
      )
      repo.writeConversationInput({ type: 'seal', sessionId, inputId }, 'sender')
      repo.receiveQueuedInput(
        {
          sessionId,
          clientMessageId: qClient,
          inputId,
          content: 'Wait',
          expectedCommentsRevision: repo.read(sessionId).commentsRevision,
          commentIds: [],
          route: { type: 'primary' },
        },
        inputId,
        'claude',
        'sender',
        r1.id,
        true,
        { initialQueueState: 'paused', initialQueueReason: 'Paused' },
      )
      const s1 = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(s1.strictFrozenResume).toBe(true)
      expect(s1.freezeReason).toBe('pending_input')
      const d2 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: s1.run.userMessageId,
        parentRunId: s1.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Second check',
        doneCriteria: 'Done',
      })
      if (!d2.ok) throw new Error(d2.code)
      completeRun(db, sessionId, s1.run.id, 'claude', 'Delegated D2')
      // User removes queued input before D2 settles.
      const qs = repo.queueState(sessionId)
      repo.removeQueuedConversationMessage({
        sessionId,
        inputId: qs.input!.id,
        expectedRevision: qs.revision,
        operationId: randomUUID(),
      })
      finishAdvisor(db, sessionId, d2.delegationId)
      const s2 = repo.beginDelegationResumeLeadRun({ delegationId: d2.delegationId })!
      expect(s2.strictFrozenResume).toBe(true)
      expect(s2.freezeReason).toBe('pending_input')
      expect(s2.run.turnWriteAccess).toBe('read_only')
      expect(
        repo.enqueueRoleDelegation({
          sessionId,
          rootUserMessageId: s2.run.userMessageId,
          parentRunId: s2.run.id,
          nativeCallId: randomUUID(),
          roleSlug: 'coder',
          goal: 'Blocked write',
          doneCriteria: 'Blocked',
        }),
      ).toMatchObject({ ok: false, code: 'turn_superseded' })
    }

    // F2: Multi-hop writable synthesis R1 -> D1 -> M2(Lead) -> S1(writable) -> D2 -> M3(Lead) -> S2(writable).
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Check 1',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Started D1')
      const r2 = beginLeadRun(db, sessionId, 'Turn 2', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      completeRun(db, sessionId, r2.id, 'claude', 'Handled Turn 2')
      finishAdvisor(db, sessionId, d1.delegationId)
      const s1 = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(s1.strictFrozenResume).toBe(false)
      expect(s1.run.turnWriteAccess).toBe('write')
      const d2 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: s1.run.userMessageId,
        parentRunId: s1.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Check 2',
        doneCriteria: 'Done',
      })
      if (!d2.ok) throw new Error(d2.code)
      completeRun(db, sessionId, s1.run.id, 'claude', 'Started D2')
      const r3 = beginLeadRun(db, sessionId, 'Turn 3', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      completeRun(db, sessionId, r3.id, 'claude', 'Handled Turn 3')
      finishAdvisor(db, sessionId, d2.delegationId)
      const s2 = repo.beginDelegationResumeLeadRun({ delegationId: d2.delegationId })!
      expect(s2.intentChanged).toBe(true)
      expect(s2.strictFrozenResume).toBe(false)
      expect(s2.run.turnWriteAccess).toBe('write')
    }

    // F3: @all intervening turn (route_kind='all') stays frozen as unhandled_user_input even after Lead leg finishes.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Check',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Started')
      finishAdvisor(db, sessionId, d1.delegationId)
      const rAll = beginLeadRun(db, sessionId, 'Compare approaches across agents', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        route: { type: 'all' },
      })
      completeRun(db, sessionId, rAll.id, 'claude', 'Claude leg done')
      const synth = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(synth.intentChanged).toBe(true)
      expect(synth.strictFrozenResume).toBe(true)
      expect(synth.freezeReason).toBe('unhandled_user_input')
      expect(synth.run.turnWriteAccess).toBe('read_only')
    }

    // F4: Standalone /review (collaboration_stage='code_review' starting a task on m.id) is NOT skipped after a clean Lead Turn 2.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Check',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Started')
      const r2 = beginLeadRun(db, sessionId, 'Turn 2 clean chat', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      completeRun(db, sessionId, r2.id, 'claude', 'Clean reply')
      finishAdvisor(db, sessionId, d1.delegationId)
      const taskId = randomUUID()
      const reviewClientId = randomUUID()
      const reviewRun = repo.beginRun({
        sessionId,
        clientMessageId: reviewClientId,
        content: '/review check changes',
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        commentIds: [],
        agentId: 'codex',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleDisplayName: 'Advisor',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        settingsRevision: db.sessionRepository.find(sessionId)!.settingsRevision,
        model: null,
        effort: null,
        route: { type: 'agent', agentId: 'codex' },
        collaboration: {
          protocol: COLLABORATION_PROTOCOL,
          id: taskId,
          sessionId,
          kind: 'review',
          revision: 0,
          owner: 'claude',
          reviewer: 'codex',
          reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
          reviewerRoleSlug: 'advisor',
          reviewerRoleDisplayName: 'Chief Advisor',
          task: 'check changes',
          taskMessageId: reviewClientId,
          stage: 'code_review',
          actor: 'codex',
          status: 'running',
          automation: 'active',
          openMode: true,
          runId: reviewClientId,
          inputSequence: 0,
          handledInputSequence: 0,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
        },
      }).run
      repo.writes.save({
        runId: reviewRun.id,
        checkoutId: 'fixture',
        formal: true,
        verified: true,
        completion: '{}',
      })
      repo.recordWorkflowReview(reviewRun.id, { verdict: 'accepted' })
      completeRun(db, sessionId, reviewRun.id, 'codex', 'Review complete')
      repo.finishCollaboration(reviewRun.id, true)
      const synth = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(synth.intentChanged).toBe(true)
      expect(synth.strictFrozenResume).toBe(true)
      expect(synth.freezeReason).toBe('unhandled_user_input')
      expect(synth.run.turnWriteAccess).toBe('read_only')
    }

    // F5: Consumed steer on R1 -> writable S1 delegates parallel [D2a, D2b] -> triage disabled (triageDeliveries=[], current=false) while snapshot stays non-null.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1 old goal')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Initial scan',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      const nativeSessionId = `native-lead-${sessionId.slice(0, 8)}`
      const nativeTurnId = randomUUID()
      const executorId = randomUUID()
      repo.recordExecutor(r1.id, executorId)
      repo.recordDispatch(r1.id, 'accepted', nativeSessionId, executorId)
      repo.applyEvent(sessionId, r1.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId,
      })
      repo.applyEvent(sessionId, r1.id, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: nativeTurnId,
      })
      repo.recordNativeEffects(r1.id, 'pending')
      const sClient = randomUUID()
      const { inputId } = repo.writeConversationInput(
        { type: 'begin', sessionId, clientMessageId: sClient },
        'sender',
      )
      repo.writeConversationInput(
        { type: 'append', sessionId, inputId, offset: 0, text: 'Steer: narrow scope' },
        'sender',
      )
      repo.writeConversationInput({ type: 'seal', sessionId, inputId }, 'sender')
      repo.receiveQueuedInput(
        {
          sessionId,
          clientMessageId: sClient,
          inputId,
          content: 'Steer: narrow scope',
          expectedCommentsRevision: repo.read(sessionId).commentsRevision,
          commentIds: [],
          route: { type: 'primary' },
        },
        inputId,
        'claude',
        'sender',
        r1.id,
      )
      const qs = repo.queueState(sessionId)
      const target = {
        runId: r1.id,
        bindingGeneration: r1.bindingGeneration!,
        nativeTurnId,
        executorId,
      }
      const steerReq = {
        sessionId,
        inputId: qs.input!.id,
        expectedRevision: qs.revision,
        operationId: randomUUID(),
      }
      repo.prepareQueuedSteer(steerReq, target)
      repo.markQueuedSteerPossiblySent(steerReq.operationId)
      repo.recordQueuedSteerConsumption({ ...target, sessionId, nativeSessionId }, steerReq.inputId)
      repo.applyEvent(sessionId, r1.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: nativeTurnId,
        outputId: 'ans',
        text: 'Acknowledged steer',
      })
      repo.applyEvent(sessionId, r1.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: nativeTurnId,
        outcome: 'completed',
      })
      repo.recordNativeEffects(r1.id, 'settled')
      finishAdvisor(db, sessionId, d1.delegationId)
      const s1 = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(s1.intentChanged).toBe(true)
      expect(s1.strictFrozenResume).toBe(false)
      const childA = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: s1.run.userMessageId,
        parentRunId: s1.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Follow-up A',
        doneCriteria: 'Done',
      })
      const childB = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: s1.run.userMessageId,
        parentRunId: s1.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Follow-up B',
        doneCriteria: 'Done',
      })
      if (!childA.ok || !childB.ok) throw new Error('Expected child enqueue ok')
      completeRun(db, sessionId, s1.run.id, 'claude', 'Dispatched follow-ups')
      const batchId = repo.getRoleDelegation(childA.delegationId)!.fanoutBatchId!
      finishAdvisor(db, sessionId, childA.delegationId)
      const snap = repo.triage.snapshot(sessionId, batchId)
      expect(snap).toBeDefined()
      expect(snap?.triageDeliveries).toEqual([])
      expect(snap?.current).toBe(false)
      expect(repo.triage.hasPendingEscalation(sessionId, batchId)).toBe(false)
    }
  })

  it('Astra XHigh R1 F1-F5: blocks triage escalation under frozen synthesis, keeps cross-intent writer synthesis frozen, rejects output-unavailable Turn 2, and protects awaiting write delegation from silent clarification', async () => {
    const finishAdvisor = (db: PactDatabase, sessionId: string, delegationId: string) => {
      const repo = db.conversationRepository
      const started = repo.beginDelegatedSpecialistRun({
        delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!started.ok) throw new Error(started.reason)
      completeRun(db, sessionId, started.run.id, 'codex', 'Advisor done')
      repo.settleDelegatedSpecialistRun({
        delegationId,
        expectedSpecialistRunId: started.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Advisor done',
      })
    }

    // F1: Frozen S1 (paused input, unchanged intentRevision) delegates [D2a, D2b]; after paused input removed and D2a completes, triage is disabled (triageDeliveries=[], current=false) while final S2 still converges strictly frozen.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Initial check',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Started D1')
      finishAdvisor(db, sessionId, d1.delegationId)
      const qClient = randomUUID()
      const { inputId } = repo.writeConversationInput(
        { type: 'begin', sessionId, clientMessageId: qClient },
        'sender',
      )
      repo.writeConversationInput(
        { type: 'append', sessionId, inputId, offset: 0, text: 'Hold' },
        'sender',
      )
      repo.writeConversationInput({ type: 'seal', sessionId, inputId }, 'sender')
      repo.receiveQueuedInput(
        {
          sessionId,
          clientMessageId: qClient,
          inputId,
          content: 'Hold',
          expectedCommentsRevision: repo.read(sessionId).commentsRevision,
          commentIds: [],
          route: { type: 'primary' },
        },
        inputId,
        'claude',
        'sender',
        r1.id,
        true,
        { initialQueueState: 'paused', initialQueueReason: 'Paused' },
      )
      const s1 = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(s1.strictFrozenResume).toBe(true)
      const d2a = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: s1.run.userMessageId,
        parentRunId: s1.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Child A',
        doneCriteria: 'Done',
      })
      const d2b = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: s1.run.userMessageId,
        parentRunId: s1.run.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Child B',
        doneCriteria: 'Done',
      })
      if (!d2a.ok || !d2b.ok) throw new Error('Expected child enqueue ok')
      completeRun(db, sessionId, s1.run.id, 'claude', 'Dispatched D2a/D2b')
      const qs = repo.queueState(sessionId)
      repo.removeQueuedConversationMessage({
        sessionId,
        inputId: qs.input!.id,
        expectedRevision: qs.revision,
        operationId: randomUUID(),
      })
      const batchId = repo.getRoleDelegation(d2a.delegationId)!.fanoutBatchId!
      finishAdvisor(db, sessionId, d2a.delegationId)
      const snap = repo.triage.snapshot(sessionId, batchId)
      expect(snap).toBeDefined()
      expect(snap?.triageDeliveries).toEqual([])
      expect(snap?.current).toBe(false)
      expect(repo.triage.hasPendingEscalation(sessionId, batchId)).toBe(false)
      finishAdvisor(db, sessionId, d2b.delegationId)
      const s2 = repo.beginDelegationResumeLeadRun({ delegationId: d2a.delegationId })!
      expect(s2.strictFrozenResume).toBe(true)
      expect(s2.run.turnWriteAccess).toBe('read_only')
    }

    // F2: Cross-intent write delegation (@coder) stays frozen even after a clean intervening Turn 2 on Lead.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1 edit via coder')
      const w1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'coder',
        goal: 'Edit file',
        doneCriteria: 'Done',
      })
      if (!w1.ok) throw new Error(w1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Dispatched coder')
      const prompt = repo.prepareDelegationApproval(w1.delegationId, true)!.delegation
        .approvalPrompt!
      repo.recordDelegationDecision({
        sessionId,
        delegationId: w1.delegationId,
        decision: 'allow_once',
        expectedPromptId: prompt.promptId,
        isGitRepo: true,
      })
      const started = repo.beginDelegatedSpecialistRun({
        delegationId: w1.delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      })
      if (!started.ok) throw new Error(started.reason)
      completeRun(db, sessionId, started.run.id, 'codex', 'Edited')
      repo.settleDelegatedSpecialistRun({
        delegationId: w1.delegationId,
        expectedSpecialistRunId: started.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Edited',
      })
      const r2 = beginLeadRun(db, sessionId, 'Turn 2 clean chat', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      completeRun(db, sessionId, r2.id, 'claude', 'Replied')
      const synth = repo.beginDelegationResumeLeadRun({ delegationId: w1.delegationId })!
      expect(synth.intentChanged).toBe(true)
      expect(synth.strictFrozenResume).toBe(true)
      expect(synth.freezeReason).toBe('unhandled_user_input')
      expect(synth.run.turnWriteAccess).toBe('read_only')
    }

    // F3: Intervening Turn 2 with status='completed' & settled effects but missing complete output (pact.output_unavailable) keeps synthesis frozen.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Check',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Delegated')
      finishAdvisor(db, sessionId, d1.delegationId)
      const r2 = beginLeadRun(db, sessionId, 'Turn 2 output unavailable', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const nativeSessionId = repo.nativeContext(
        sessionId,
        'claude',
        LEAD_ROLE_ID,
      )!.nativeSessionId!
      repo.applyEvent(sessionId, r2.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId,
      })
      repo.applyEvent(sessionId, r2.id, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: `turn-${r2.id.slice(0, 8)}`,
      })
      repo.applyEvent(sessionId, r2.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `turn-${r2.id.slice(0, 8)}`,
        outcome: 'completed',
      })
      repo.recordNativeEffects(r2.id, 'settled')
      const synth = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(synth.intentChanged).toBe(true)
      expect(synth.strictFrozenResume).toBe(true)
      expect(synth.freezeReason).toBe('unhandled_user_input')
      expect(synth.run.turnWriteAccess).toBe('read_only')
    }

    // F5: Silent Lead clarification for T1's @advisor does NOT falsely supersede T2's awaiting_approval @coder.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1 advisor')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Check',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Started advisor')
      const advSpec = repo.beginDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!advSpec.ok) throw new Error(advSpec.reason)
      const r2 = beginLeadRun(db, sessionId, 'Turn 2 coder', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const w2 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r2.userMessageId,
        parentRunId: r2.id,
        nativeCallId: randomUUID(),
        roleSlug: 'coder',
        goal: 'Implement fix',
        doneCriteria: 'Done',
      })
      if (!w2.ok) throw new Error(w2.code)
      completeRun(db, sessionId, r2.id, 'claude', 'Waiting approval')
      const prompt = repo.prepareDelegationApproval(w2.delegationId, true)!.delegation
        .approvalPrompt!
      // T1's @advisor completes attempt #1 with a question -> silent Lead clarification creates & completes an ephemeral delegation_clarification Lead run.
      completeRun(db, sessionId, advSpec.run.id, 'codex', 'Need directory clarification')
      repo.recordDelegationClarification({
        delegationId: d1.delegationId,
        expectedSpecialistRunId: advSpec.run.id,
        status: 'pending_lead',
        question: 'Which directory?',
      })
      const clarRun = repo.beginFanoutClarificationLeadRun({
        delegationId: d1.delegationId,
      })!.run
      completeRun(db, sessionId, clarRun.id, 'claude', 'Use packages/persistence')
      repo.resolveDelegationClarification({
        sessionId,
        delegationId: d1.delegationId,
        answer: 'Use packages/persistence',
        resolvedBy: 'lead',
      })
      // Complete T1's advisor attempt #2 so T2's coder can start cleanly.
      const advSpec2 = repo.beginDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      })
      if (!advSpec2.ok) throw new Error(advSpec2.reason)
      completeRun(db, sessionId, advSpec2.run.id, 'codex', 'Advisor done')
      repo.settleDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        expectedSpecialistRunId: advSpec2.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Advisor done',
      })
      // User approves and starts T2's @coder -> MUST succeed (NOT turn_superseded by silent clarification!).
      repo.recordDelegationDecision({
        sessionId,
        delegationId: w2.delegationId,
        decision: 'allow_once',
        expectedPromptId: prompt.promptId,
        isGitRepo: true,
      })
      const startedCoder = repo.beginDelegatedSpecialistRun({
        delegationId: w2.delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      })
      expect(startedCoder.ok).toBe(true)
      expect(repo.getRoleDelegation(w2.delegationId)?.status).toBe('running')
    }
  })

  it('Astra XHigh R2 F1-F2: restores write after zero-text declined/failed delegation synthesis succeeds, stays frozen without clean synthesis output, and defers strict-frozen read-only Lead handoff pre-claim', async () => {
    const setupZeroTextDeclinedT2 = async (
      t2SynthMode: 'none' | 'clean_output' | 'output_unavailable',
    ) => {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        extraRoles: [makeCoderRole()],
      })
      const repo = db.conversationRepository
      const r1 = beginLeadRun(db, sessionId, 'Turn 1 advisor')
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Inspect repo',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Delegated advisor')
      const advSpec = repo.beginDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!advSpec.ok) throw new Error(advSpec.reason)
      // T1's @advisor pauses on clarification (exact R2-F1 scenario), freeing the execution slot.
      completeRun(db, sessionId, advSpec.run.id, 'codex', 'Need clarification')
      repo.recordDelegationClarification({
        delegationId: d1.delegationId,
        expectedSpecialistRunId: advSpec.run.id,
        status: 'pending_user',
        question: 'Confirm scope?',
      })

      // Turn 2: zero-text Lead delegates @coder; user declines @coder.
      const r2 = beginLeadRun(db, sessionId, 'Turn 2 zero-text delegate', {
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const w2 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r2.userMessageId,
        parentRunId: r2.id,
        nativeCallId: randomUUID(),
        roleSlug: 'coder',
        goal: 'Apply patch',
        doneCriteria: 'Done',
      })
      if (!w2.ok) throw new Error(w2.code)
      const completeZeroTextRun = (runId: string) => {
        const nativeSessionId = `native-lead-${sessionId.slice(0, 8)}`
        repo.applyEvent(sessionId, runId, {
          type: 'session.started',
          agentId: 'claude',
          nativeSessionId,
        })
        repo.applyEvent(sessionId, runId, {
          type: 'turn.started',
          agentId: 'claude',
          turnId: `turn-${runId.slice(0, 8)}`,
        })
        repo.applyEvent(sessionId, runId, {
          type: 'turn.completed',
          agentId: 'claude',
          turnId: `turn-${runId.slice(0, 8)}`,
          outcome: 'completed',
        })
        repo.recordNativeEffects(runId, 'settled')
      }
      // Complete Turn 2 with ZERO visible assistant text (only delegation handoff).
      completeZeroTextRun(r2.id)
      const prompt = repo.prepareDelegationApproval(w2.delegationId, true)!.delegation
        .approvalPrompt!
      repo.recordDelegationDecision({
        sessionId,
        delegationId: w2.delegationId,
        decision: 'decline',
        expectedPromptId: prompt.promptId,
        isGitRepo: true,
      })

      if (t2SynthMode !== 'none') {
        const s2 = repo.beginDelegationResumeLeadRun({ delegationId: w2.delegationId })!
        if (t2SynthMode === 'clean_output') {
          completeRun(db, sessionId, s2.run.id, 'claude', 'Understood, skipped @coder.')
        } else {
          completeZeroTextRun(s2.run.id)
          repo.recordOutputFailure(s2.run.id, {
            kind: 'runtime_incompatible',
            message: 'empty stream',
          })
        }
      }

      // Resolve T1's clarification, finish attempt #2, and resume Lead for T1.
      repo.resolveDelegationClarification({
        sessionId,
        delegationId: d1.delegationId,
        answer: 'Full repo scope',
        resolvedBy: 'user',
      })
      const advSpec2 = repo.beginDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        authorization: { mode: 'user_approved', isGitRepo: true },
      })
      if (!advSpec2.ok) throw new Error(advSpec2.reason)
      completeRun(db, sessionId, advSpec2.run.id, 'codex', 'Advisor done')
      repo.settleDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        expectedSpecialistRunId: advSpec2.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Advisor done',
      })
      const s1 = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      return s1
    }

    // R2-F1a: Unresumed declined delegation on zero-text T2 stays fail-closed (frozen).
    const s1NoSynth = await setupZeroTextDeclinedT2('none')
    expect(s1NoSynth.strictFrozenResume).toBe(true)
    expect(s1NoSynth.freezeReason).toBe('unhandled_user_input')
    expect(s1NoSynth.run.turnWriteAccess).toBe('read_only')

    // R2-F1b: Once T2's synthesis completes cleanly with output, T1's synthesis restores write!
    const s1CleanSynth = await setupZeroTextDeclinedT2('clean_output')
    expect(s1CleanSynth.strictFrozenResume).toBe(false)
    expect(s1CleanSynth.freezeReason).toBeUndefined()
    expect(s1CleanSynth.run.turnWriteAccess).toBe('write')

    // R2-F1c: If T2's synthesis suffered pact.output_unavailable, T1's synthesis stays frozen.
    const s1FailedSynth = await setupZeroTextDeclinedT2('output_unavailable')
    expect(s1FailedSynth.strictFrozenResume).toBe(true)
    expect(s1FailedSynth.freezeReason).toBe('unhandled_user_input')
    expect(s1FailedSynth.run.turnWriteAccess).toBe('read_only')

    // R2-F2: Configured read_only Lead + expectedHandoff + paused main input defers pre-claim without claiming or burning retry.
    {
      const { db, sessionId } = await openMemoryDb({
        leadAgentId: 'claude',
        advisorAgentId: 'codex',
        leadCapability: 'read_only',
      })
      const repo = db.conversationRepository
      const executorId = randomUUID()
      const r1 = beginLeadRun(db, sessionId, 'Read-only Lead starts advisor')
      repo.recordExecutor(r1.id, executorId)
      const d1 = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r1.userMessageId,
        parentRunId: r1.id,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Inspect files',
        doneCriteria: 'Done',
      })
      if (!d1.ok) throw new Error(d1.code)
      completeRun(db, sessionId, r1.id, 'claude', 'Started advisor', 'pending')
      const expectedHandoff = {
        runId: r1.id,
        executorId,
        nativeSessionId: repo.findRun(r1.id)!.nativeSessionId!,
        bindingGeneration: 1,
      }
      const advSpec = repo.beginDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
        expectedBackground: expectedHandoff,
      })
      if (!advSpec.ok) throw new Error(advSpec.reason)
      completeRun(db, sessionId, advSpec.run.id, 'codex', 'Advisor done')
      repo.settleDelegatedSpecialistRun({
        delegationId: d1.delegationId,
        expectedSpecialistRunId: advSpec.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Advisor done',
      })
      // Park a paused main input so strictFrozenResume becomes true.
      const qClient = randomUUID()
      const { inputId } = repo.writeConversationInput(
        { type: 'begin', sessionId, clientMessageId: qClient },
        'sender',
      )
      repo.writeConversationInput(
        { type: 'append', sessionId, inputId, offset: 0, text: 'Paused follow-up' },
        'sender',
      )
      repo.writeConversationInput({ type: 'seal', sessionId, inputId }, 'sender')
      repo.receiveQueuedInput(
        {
          sessionId,
          clientMessageId: qClient,
          inputId,
          content: 'Paused follow-up',
          expectedCommentsRevision: repo.read(sessionId).commentsRevision,
          commentIds: [],
          route: { type: 'primary' },
        },
        inputId,
        'claude',
        'sender',
        r1.id,
        true,
        { initialQueueState: 'paused', initialQueueReason: 'Paused' },
      )
      expect(() =>
        repo.beginDelegationResumeLeadRun({
          delegationId: d1.delegationId,
          expectedHandoff,
        }),
      ).toThrow(/wait for background work to drain/u)
      // Must NOT have claimed or marked failed!
      const unclaimed = repo.getRoleDelegation(d1.delegationId)!
      expect(unclaimed.resumeClaimedAt).toBeNull()
      expect(unclaimed.resumeLeadRunId).toBeNull()
      expect(unclaimed.resumeFailedAt).toBeNull()

      // Once background drains (settled, no expectedHandoff), synthesis claims cleanly.
      repo.recordNativeEffects(r1.id, 'settled')
      const drained = repo.beginDelegationResumeLeadRun({ delegationId: d1.delegationId })!
      expect(drained.strictFrozenResume).toBe(true)
      expect(drained.freezeReason).toBe('pending_input')
      expect(drained.run.roleCapability).toBe('read_only')
      expect(drained.run.turnWriteAccess).toBe('read_only')
    }
  })
})
