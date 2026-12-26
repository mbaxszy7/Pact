import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LEAD_ROLE_ID,
  SESSION_CONTROL_INBOX_MAX_ITEMS,
  SESSION_CONTROL_UNTRUSTED_RECEIPT_NOTICE,
  defaultBuiltInAdvisorRole,
  type AgentRun,
  type ConversationPatch,
  type SessionCatalogPushEvent,
  type SessionPermissionMode,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { SessionControlToolBroker } from './session-control-tools'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const openDbs: PactDatabase[] = []

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
})

async function createPhase3Fixture(options?: {
  readonly parentPermission?: SessionPermissionMode
  readonly targetPermission?: SessionPermissionMode
  readonly activeSessions?: Set<string>
  readonly steerResult?: boolean
}) {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder,
  })
  openDbs.push(db)

  const projectId = randomUUID()
  const now = '2026-12-09T09:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Pact Core',
    directoryPath: '/tmp/pact-core',
    kind: 'git',
    createdAt: now,
  })

  const createSession = (title: string, permissionMode: SessionPermissionMode) => {
    const id = randomUUID()
    db.sessionRepository.create(
      { id, projectId, title, createdAt: now },
      {
        lead: { agentId: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
        permissionMode,
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
      null,
      undefined,
      undefined,
      permissionMode === 'full' ? { confirmedFullAccess: true } : undefined,
    )
    return id
  }

  const parentSessionId = createSession('Parent Coordinator', options?.parentPermission ?? 'ask')
  const targetSessionId = createSession('Target Worker', options?.targetPermission ?? 'ask')
  const senderASessionId = createSession('Child Alpha', 'ask')
  const senderBSessionId = createSession('Child Beta', 'ask')
  const senderCSessionId = createSession('Child Gamma', 'ask')
  const senderDSessionId = createSession('Child Delta', 'ask')
  const senderESessionId = createSession('Child Epsilon', 'ask')

  const activeSessions = options?.activeSessions ?? new Set<string>()
  const publishedPatches: ConversationPatch[] = []
  const publishedCatalogEvents: SessionCatalogPushEvent[] = []
  const steerCalls: Array<{ sessionId: string; inputId: string; expectedQueueRevision: number }> =
    []
  const scheduleContinuations = vi.fn<() => void>()

  const broker = new SessionControlToolBroker({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    conversations: db.conversationRepository,
    publishPatch: (patch) => {
      publishedPatches.push(patch)
    },
    publishCatalogPush: (event) => {
      publishedCatalogEvents.push(event)
    },
    scheduleTargetContinuations: scheduleContinuations,
    hasActiveSessionWork: (sessionId) => activeSessions.has(sessionId),
    steerQueuedTarget: async (input) => {
      steerCalls.push(input)
      return options?.steerResult ?? true
    },
  })

  const createLeadRun = (sessionId: string, prompt: string) => {
    const session = db.sessionRepository.find(sessionId)
    if (!session) throw new Error(`Missing session ${sessionId}`)
    return db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: prompt,
      commentIds: [],
      agentId: session.settings.lead.agentId,
      roleId: LEAD_ROLE_ID,
      model: session.settings.lead.model ?? null,
      effort: session.settings.lead.effort ?? null,
      settingsRevision: session.settingsRevision,
      expectedCommentsRevision: 0,
      preserveDraftComments: true,
    }).run
  }

  const createLeadPort = (
    sessionId: string,
    runId: string,
    sourcePermissionMode: SessionPermissionMode = 'ask',
    sourceReadOnly = false,
  ) =>
    broker.createPortForRun({
      sessionId,
      runId,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canCreateOrMessage: true,
      canOrganize: true,
      sourcePermissionMode,
      sourceReadOnly,
      isTurnActive: () => true,
    })!

  return {
    db,
    projectId,
    parentSessionId,
    targetSessionId,
    senderASessionId,
    senderBSessionId,
    senderCSessionId,
    senderDSessionId,
    senderESessionId,
    activeSessions,
    publishedPatches,
    publishedCatalogEvents,
    steerCalls,
    scheduleContinuations,
    broker,
    createLeadRun,
    createLeadPort,
    createSession,
  }
}

describe('Phase 3 Cross-Session Parallel Multi-Write Return Flow', () => {
  it('coalesces up to 4 concurrent cross-session messages into one turn payload, rejects the 5th, preserves monotonic privilege, and never hijacks human drafts', async () => {
    const activeSessions = new Set<string>()
    const f = await createPhase3Fixture({
      targetPermission: 'auto',
      activeSessions,
    })
    // Keep target busy so cross-session messages queue and coalesce instead of starting immediately.
    const targetRun = f.createLeadRun(f.targetSessionId, 'Initial long-running turn')
    activeSessions.add(f.targetSessionId)

    const portA = f.createLeadPort(
      f.senderASessionId,
      f.createLeadRun(f.senderASessionId, 'S1').id,
      'ask',
    )
    const portB = f.createLeadPort(
      f.senderBSessionId,
      f.createLeadRun(f.senderBSessionId, 'S2').id,
      'ask',
    )
    const portC = f.createLeadPort(
      f.senderCSessionId,
      f.createLeadRun(f.senderCSessionId, 'S3').id,
      'ask',
    )
    const portD = f.createLeadPort(
      f.senderDSessionId,
      f.createLeadRun(f.senderDSessionId, 'S4').id,
      'ask',
    )

    const res1 = await portA.sendSessionMessage!(
      { targetSessionId: f.targetSessionId, message: 'Receipt 1: auth done', delivery: 'queue' },
      { nativeCallId: 'send-0' },
    )
    const res2 = await portB.sendSessionMessage!(
      { targetSessionId: f.targetSessionId, message: 'Receipt 2: billing done', delivery: 'queue' },
      { nativeCallId: 'send-1' },
    )
    const res3 = await portC.sendSessionMessage!(
      {
        targetSessionId: f.targetSessionId,
        message: 'Receipt 3: telemetry done',
        delivery: 'queue',
      },
      { nativeCallId: 'send-2' },
    )
    const res4 = await portD.sendSessionMessage!(
      { targetSessionId: f.targetSessionId, message: 'Receipt 4: docs done', delivery: 'queue' },
      { nativeCallId: 'send-3' },
    )

    expect(res1).toMatchObject({ ok: true, deliveryStatus: 'queued' })
    expect(res2).toMatchObject({ ok: true, deliveryStatus: 'coalesced', coalescedCount: 2 })
    expect(res3).toMatchObject({ ok: true, deliveryStatus: 'coalesced', coalescedCount: 3 })
    expect(res4).toMatchObject({
      ok: true,
      deliveryStatus: 'coalesced',
      coalescedCount: SESSION_CONTROL_INBOX_MAX_ITEMS,
    })

    // 5th concurrent cross-session message must be rejected when inbox is full (max 4).
    const portE = f.createLeadPort(
      f.senderESessionId,
      f.createLeadRun(f.senderESessionId, 'S5').id,
      'ask',
    )
    const fifth = await portE.sendSessionMessage!(
      { targetSessionId: f.targetSessionId, message: 'Receipt 5 overflow', delivery: 'queue' },
      { nativeCallId: 'send-5' },
    )
    expect(fifth).toMatchObject({ ok: false, code: 'conflict' })

    // Verify coalesced queue body contains all 4 messages & origin metadata tracks minimum privilege ('ask') + coalescedCount=4.
    const received = f.db.conversationRepository.readReceivedInput(f.targetSessionId)
    expect(received?.queueState).toBe('queued')
    expect(received?.metadata.originCrossSession?.sourcePermissionMode).toBe('ask')
    expect(received?.metadata.originCrossSession?.coalescedCount).toBe(4)
    expect(received?.metadata.originCrossSession?.coalescedSources).toHaveLength(4)
    expect(received?.content).toContain('Receipt 1: auth done')
    expect(received?.content).toContain('Receipt 4: docs done')

    // Separate session with a human queued draft: cross-session send MUST NOT hijack or coalesce into human draft.
    const humanTargetId = f.createSession('Human Draft Target', 'ask')
    const humanRun = f.createLeadRun(humanTargetId, 'Active human run')
    activeSessions.add(humanTargetId)
    const humanMsgId = randomUUID()
    const humanOwner = 'renderer-test'
    const began = f.db.conversationRepository.writeConversationInput(
      { type: 'begin', sessionId: humanTargetId, clientMessageId: humanMsgId },
      humanOwner,
    )
    f.db.conversationRepository.writeConversationInput(
      {
        type: 'append',
        sessionId: humanTargetId,
        inputId: began.inputId,
        offset: 0,
        text: 'Human queued follow-up draft',
      },
      humanOwner,
    )
    f.db.conversationRepository.writeConversationInput(
      { type: 'seal', sessionId: humanTargetId, inputId: began.inputId },
      humanOwner,
    )
    f.db.conversationRepository.receiveQueuedInput(
      {
        sessionId: humanTargetId,
        clientMessageId: humanMsgId,
        content: 'Human queued follow-up draft',
        commentIds: [],
        expectedCommentsRevision: 0,
      },
      began.inputId,
      'claude',
      humanOwner,
      humanRun.id,
      true,
    )
    const hijackAttempt = await portA.sendSessionMessage!(
      { targetSessionId: humanTargetId, message: 'Should not merge into human draft' },
      { nativeCallId: 'hijack-1' },
    )
    expect(hijackAttempt).toMatchObject({ ok: false, code: 'conflict' })
    expect(targetRun.id).toBeTruthy()
  })

  it('delivers read-only caller_reply receipt once on child settlement, coalesces multiple children, pauses on monotonic privilege, and stays silent on user_stopped', async () => {
    const activeSessions = new Set<string>()
    const f = await createPhase3Fixture({
      parentPermission: 'ask',
      activeSessions,
    })

    const completeRun = (sessionId: string, runId: string) => {
      f.db.conversationRepository.applyEvent(sessionId, runId, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `turn-${runId}`,
        outcome: 'completed',
      })
      f.db.conversationRepository.recordNativeEffects(runId, 'settled')
    }

    const parentRun1 = f.createLeadRun(f.parentSessionId, 'Launch first parallel child task')
    const parentPort1 = f.createLeadPort(f.parentSessionId, parentRun1.id, 'ask')
    const created1 = await parentPort1.createSession!(
      {
        title: 'Auth Child',
        initialPrompt: 'Implement token rotation',
        replyToCaller: true,
      },
      { nativeCallId: 'create-1' },
    )
    completeRun(f.parentSessionId, parentRun1.id)
    const parentRun2 = f.createLeadRun(f.parentSessionId, 'Launch second parallel child task')
    const parentPort2 = f.createLeadPort(f.parentSessionId, parentRun2.id, 'ask')
    const created2 = await parentPort2.createSession!(
      {
        title: 'Billing Child',
        initialPrompt: 'Implement retry backoff',
        replyToCaller: true,
      },
      { nativeCallId: 'create-2' },
    )
    completeRun(f.parentSessionId, parentRun2.id)
    expect(created1.ok).toBe(true)
    expect(created2.ok).toBe(true)
    if (!created1.ok || !created2.ok) throw new Error('expected created children')

    // Keep parent busy while both children finish so both receipts coalesce into 1 parent wake.
    activeSessions.add(f.parentSessionId)

    const settleChild = (childSessionId: string, replyText: string, status: AgentRun['status']) => {
      const received = f.db.conversationRepository.readReceivedInput(childSessionId)
      const session = f.db.sessionRepository.find(childSessionId)!
      const childRun = f.db.conversationRepository.beginRun({
        sessionId: childSessionId,
        clientMessageId: received!.id,
        receivedInputId: received!.id,
        content: received!.content,
        commentIds: [],
        agentId: session.settings.lead.agentId,
        roleId: LEAD_ROLE_ID,
        model: session.settings.lead.model ?? null,
        effort: session.settings.lead.effort ?? null,
        settingsRevision: session.settingsRevision,
        expectedCommentsRevision: 0,
        preserveDraftComments: true,
      }).run
      f.db.conversationRepository.applyEvent(childSessionId, childRun.id, {
        agentId: 'claude',
        turnId: `turn-${childRun.id}`,
        outputId: `out-${childRun.id}`,
        type: 'text.delta',
        text: replyText,
      })
      f.db.conversationRepository.applyEvent(childSessionId, childRun.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `turn-${childRun.id}`,
        outcome: status === 'completed' ? 'completed' : 'failed',
      })
      const finished: AgentRun = {
        ...f.db.conversationRepository.findRun(childRun.id)!,
        status,
        failureMessage: status === 'failed' ? 'Test runner exited 1' : undefined,
      }
      return finished
    }

    const child1Run = settleChild(
      created1.sessionId,
      'Completed token rotation in src/auth/token-store.ts.\n<pact_needs_lead>{"question":"' +
        'private'.repeat(200) +
        '"}</pact_needs_lead>\n<pact_outcome status="blocked"/>',
      'completed',
    )
    const child2Run = settleChild(
      created2.sessionId,
      'Hit migration conflict in billing tests.',
      'failed',
    )

    f.broker.onChildRunSettled(child1Run)
    // Duplicate settlement call must be a no-op thanks to CAS reply_delivered_at claim.
    f.broker.onChildRunSettled(child1Run)
    f.broker.onChildRunSettled(child2Run)

    const parentReceived = f.db.conversationRepository.readReceivedInput(f.parentSessionId)
    expect(parentReceived?.state).toBe('accepted')
    expect(parentReceived?.metadata.originCrossSession?.kind).toBe('caller_reply')
    // C1: writable child settlement must NOT force sourceReadOnly: true onto parent receipt
    expect(parentReceived?.metadata.originCrossSession?.sourceReadOnly).toBeUndefined()
    expect(parentReceived?.metadata.originCrossSession?.coalescedCount).toBe(2)
    expect(parentReceived?.content).toContain(SESSION_CONTROL_UNTRUSTED_RECEIPT_NOTICE)
    expect(parentReceived?.content).toContain('Auth Child')
    expect(parentReceived?.content).toContain(
      'Summary:\nCompleted token rotation in src/auth/token-store.ts.',
    )
    expect(parentReceived?.content).not.toMatch(/pact_outcome|pact_needs_lead|privateprivate/u)
    expect(parentReceived?.content).toContain('Billing Child')
    expect(parentReceived?.content).toContain('Test runner exited 1')

    // H2: replyToCaller without initialPrompt must be rejected cleanly
    const parentRunNoPrompt = f.createLeadRun(f.parentSessionId, 'Try invalid replyToCaller')
    const parentPortNoPrompt = f.createLeadPort(f.parentSessionId, parentRunNoPrompt.id, 'ask')
    const missingPromptRes = await parentPortNoPrompt.createSession!(
      { title: 'No Prompt Child', replyToCaller: true },
      { nativeCallId: 'create-no-prompt' },
    )
    expect(missingPromptRes).toMatchObject({ ok: false, code: 'invalid_arguments' })
    completeRun(f.parentSessionId, parentRunNoPrompt.id)

    // Child stopped by user must NOT send an automatic caller_reply receipt back to parent.
    const parentRun3 = f.createLeadRun(f.parentSessionId, 'Launch third child task')
    const parentPort3 = f.createLeadPort(f.parentSessionId, parentRun3.id, 'ask')
    const created3 = await parentPort3.createSession!(
      { title: 'Stopped Child', initialPrompt: 'Long scan', replyToCaller: true },
      { nativeCallId: 'create-3' },
    )
    expect(created3.ok).toBe(true)
    if (!created3.ok) throw new Error('expected created child 3')
    const child3Run = settleChild(created3.sessionId, 'Partial work', 'interrupted')
    f.broker.onChildRunSettled({ ...child3Run, failureKind: 'user_stopped' })
    const parentAfterStop = f.db.conversationRepository.readReceivedInput(f.parentSessionId)
    expect(parentAfterStop?.metadata.originCrossSession?.coalescedCount).toBe(2)

    // R05: caller_reply attributes authorization to parent's originating Run (auto/write), so even
    // when the child was downgraded to 'ask', the requested receipt delivers directly without pausing.
    const highParentId = f.createSession('High Priv Parent', 'auto')
    const highRun = f.createLeadRun(highParentId, 'Spawn lower-priv child')
    const highPort = f.createLeadPort(highParentId, highRun.id, 'auto')
    const lowChild = await highPort.createSession!(
      { title: 'Lower Priv Child', initialPrompt: 'Analyze', replyToCaller: true },
      { nativeCallId: 'create-low' },
    )
    expect(lowChild.ok).toBe(true)
    if (!lowChild.ok) throw new Error('expected lowChild')
    // Explicitly downgrade child permission to 'ask' while parent is 'auto'
    f.db.sessionRepository.savePermission({
      sessionId: lowChild.sessionId,
      agentId: 'claude',
      mode: 'ask',
      expectedRevision: 1,
      confirmedFullAccess: false,
    })
    activeSessions.add(highParentId)
    const lowChildRun = settleChild(lowChild.sessionId, 'Finished analysis.', 'completed')
    f.broker.onChildRunSettled(lowChildRun)
    const highParentReceived = f.db.conversationRepository.readReceivedInput(highParentId)
    expect(highParentReceived?.queueState).toBe('queued')
    expect(highParentReceived?.metadata.originCrossSession?.sourcePermissionMode).toBe('auto')
    expect(highParentReceived?.metadata.originCrossSession?.sourceReadOnly).toBeUndefined()
    expect(highParentReceived?.metadata.pauseReasonCode).toBeUndefined()
  })

  it('enforces delivery: steer / auto / queue semantics and hydrates liveTarget projections on parent session', async () => {
    const activeSessions = new Set<string>()
    const f = await createPhase3Fixture({
      parentPermission: 'ask',
      targetPermission: 'ask',
      activeSessions,
      steerResult: true,
    })

    const parentRun = f.createLeadRun(f.parentSessionId, 'Coordinate worker')
    const parentPort = f.createLeadPort(f.parentSessionId, parentRun.id, 'ask')

    // Target is idle: explicit delivery='steer' MUST be rejected with CONFLICT.
    const idleSteer = await parentPort.sendSessionMessage!(
      { targetSessionId: f.targetSessionId, message: 'Steer while idle', delivery: 'steer' },
      { nativeCallId: 'steer-idle' },
    )
    expect(idleSteer).toMatchObject({ ok: false, code: 'conflict' })

    // Start an active non-workflow Lead turn on target with accepted dispatch + native ids -> delivery='steer' succeeds!
    const targetRun = f.createLeadRun(f.targetSessionId, 'Running non-workflow task')
    f.db.drizzle.run(sql`
      UPDATE agent_runs
      SET status = 'running', dispatch_phase = 'accepted', native_session_id = 'native-target-1', native_turn_id = 'turn-target-1'
      WHERE id = ${targetRun.id}
    `)
    activeSessions.add(f.targetSessionId)
    const liveSteer = await parentPort.sendSessionMessage!(
      {
        targetSessionId: f.targetSessionId,
        message: 'Prefer atomic rename over copy',
        delivery: 'steer',
      },
      { nativeCallId: 'steer-live' },
    )
    expect(liveSteer).toMatchObject({ ok: true, deliveryStatus: 'steered' })
    expect(f.steerCalls).toHaveLength(1)
    expect(f.steerCalls[0]?.sessionId).toBe(f.targetSessionId)

    // H3: verify 'steered' deliveryStatus is persisted in session_control_actions.summary_json
    const persistedSteerPage = f.db.conversationRepository.readPage({
      sessionId: f.parentSessionId,
      scope: 'messages',
    })
    if (persistedSteerPage.scope !== 'messages') throw new Error('expected messages page')
    const steerAction = persistedSteerPage.sessionControlActions?.find(
      (entry) => entry.targetSessionId === f.targetSessionId,
    )
    expect(steerAction?.summary.deliveryStatus).toBe('steered')

    // Attach a worktree + pending permission + non-approval question to target session and verify hydration
    const wtId = randomUUID()
    const now = '2026-12-09T09:15:00.000Z'
    f.db.drizzle.run(sql`
      INSERT INTO session_worktrees (
        id, project_id, canonical_path, branch_name, base_ref, status, created_at, updated_at
      ) VALUES (
        ${wtId}, ${f.projectId}, '/tmp/pact-core-wt-1', 'feat/atomic-rename', 'main', 'active', ${now}, ${now}
      )
    `)
    f.db.drizzle.run(sql`
      UPDATE sessions SET worktree_id = ${wtId} WHERE id = ${f.targetSessionId}
    `)

    const questionId = randomUUID()
    const permId = randomUUID()
    const permJson = JSON.stringify([
      {
        id: questionId,
        operationId: targetRun.id,
        kind: 'questions',
        title: 'Choose deploy target',
        detail: 'Staging or prod?',
        createdAt: now,
      },
      {
        id: permId,
        operationId: targetRun.id,
        kind: 'approval',
        title: 'Run pnpm test',
        detail: 'pnpm --filter @pact/core test',
        createdAt: now,
      },
    ])
    f.db.drizzle.run(sql`
      INSERT INTO native_agent_contexts (
        session_id, role_id, agent_id, native_session_id, binding_generation,
        continuation_state, permission_requests_json, state, last_run_id, updated_at
      ) VALUES (
        ${f.targetSessionId}, ${LEAD_ROLE_ID}, 'claude', 'native-target-1', 1,
        'waiting_user', ${permJson}, 'active', ${targetRun.id}, ${now}
      )
    `)

    f.publishedPatches.length = 0
    f.broker.notifyParentSessionsOfChildUpdate(f.targetSessionId)
    expect(f.publishedPatches.some((patch) => patch.sessionId === f.parentSessionId)).toBe(true)

    const parentPage = f.db.conversationRepository.readPage({
      sessionId: f.parentSessionId,
      scope: 'messages',
    })
    if (parentPage.scope !== 'messages') throw new Error('expected messages page')
    const linkedAction = parentPage.sessionControlActions?.find(
      (action) => action.targetSessionId === f.targetSessionId,
    )
    expect(linkedAction?.liveTarget).toMatchObject({
      worktreeBranch: 'feat/atomic-rename',
      worktreeBaseRef: 'main',
      canSteer: true,
      pendingPermission: {
        permissionId: permId,
        operationId: targetRun.id,
        title: 'Run pnpm test',
      },
    })
  })

  it('enforces C2 resume invalidation, H1 causal & atomic receipt safety, H3 steer rollback, and M3 surrogate-pair chunking', async () => {
    const activeSessions = new Set<string>()
    const f = await createPhase3Fixture({
      parentPermission: 'full',
      targetPermission: 'ask',
      activeSessions,
      steerResult: false,
    })

    // C2: read-only source message paused on writable 'full' parent -> user resumes -> new 'full' message coalesces ->
    // prior resume operation must be consumed and merged batch re-paused with sessions.queuePauseReason synced!
    const parentRun = f.createLeadRun(f.parentSessionId, 'Running full parent')
    const readOnlyPort = f.createLeadPort(
      f.senderASessionId,
      f.createLeadRun(f.senderASessionId, 'Read-only sender').id,
      'ask',
      true,
    )
    const firstMsg = await readOnlyPort.sendSessionMessage!(
      {
        targetSessionId: f.parentSessionId,
        message: `Low-priv item 1 ${'x'.repeat(4_500)}`,
        delivery: 'queue',
      },
      { nativeCallId: 'c2-1' },
    )
    expect(firstMsg).toMatchObject({ ok: true, deliveryStatus: 'queued_paused' })
    f.db.conversationRepository.applyEvent(f.parentSessionId, parentRun.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'turn-parent-c2',
      outcome: 'completed',
    })
    f.db.conversationRepository.recordNativeEffects(parentRun.id, 'settled')
    const queuedBeforeResume = f.db.conversationRepository.readReceivedInput(f.parentSessionId)!
    const resumedPage = f.db.conversationRepository.resumeConversationQueue({
      sessionId: f.parentSessionId,
      inputId: queuedBeforeResume.id,
      expectedRevision: queuedBeforeResume.queueRevision,
      operationId: randomUUID(),
    })
    expect(resumedPage.queue?.input?.state).toBe('queued')

    const fullSenderId = f.createSession('Full Peer', 'full')
    const fullPort = f.createLeadPort(
      fullSenderId,
      f.createLeadRun(fullSenderId, 'Full sender').id,
      'full',
    )
    // M3: combined coalesced body crosses the 8_192 chunk boundary right through surrogate pairs (🚀)
    const surrogatePayload = `${'a'.repeat(3_500)}${'🚀'.repeat(200)}after-emoji`
    const coalescedRes = await fullPort.sendSessionMessage!(
      { targetSessionId: f.parentSessionId, message: surrogatePayload, delivery: 'queue' },
      { nativeCallId: 'c2-2' },
    )
    expect(coalescedRes).toMatchObject({
      ok: true,
      deliveryStatus: 'queued_paused',
      coalescedCount: 2,
    })
    const afterCoalesce = f.db.conversationRepository.readReceivedInput(f.parentSessionId)!
    expect(afterCoalesce.manuallyResumed).toBe(false)
    expect(afterCoalesce.queueState).toBe('paused')
    expect(afterCoalesce.content).toContain('🚀after-emoji')

    // H3: explicit delivery:'steer' when steerQueuedTarget returns false must rollback & return conflict
    const targetRun = f.createLeadRun(f.targetSessionId, 'Active worker')
    f.db.drizzle.run(sql`
      UPDATE agent_runs
      SET status = 'running', dispatch_phase = 'accepted', native_session_id = 'ns-1', native_turn_id = 'nt-1'
      WHERE id = ${targetRun.id}
    `)
    activeSessions.add(f.targetSessionId)
    const parentPort = f.createLeadPort(f.parentSessionId, parentRun.id, 'full')
    const failedSteer = await parentPort.sendSessionMessage!(
      { targetSessionId: f.targetSessionId, message: 'Must not silently queue', delivery: 'steer' },
      { nativeCallId: 'h3-steer-fail' },
    )
    expect(failedSteer).toMatchObject({ ok: false, code: 'conflict' })
    expect(f.db.conversationRepository.readReceivedInput(f.targetSessionId)).toBeUndefined()

    // H1 causal guard: queue a future replyToCaller message M2 while targetRun (run_1) is still active.
    // Settling targetRun (run_1) MUST NOT claim M2's reply_to_caller action!
    const queuedM2 = await parentPort.sendSessionMessage!(
      {
        targetSessionId: f.targetSessionId,
        message: 'Queued future round M2',
        delivery: 'queue',
        replyToCaller: true,
      },
      { nativeCallId: 'h1-m2' },
    )
    expect(queuedM2).toMatchObject({ ok: true })
    f.broker.onChildRunSettled({ ...targetRun, status: 'completed' })
    const parentInboxAfterRun1 = f.db.conversationRepository.readReceivedInput(f.parentSessionId)!
    expect(parentInboxAfterRun1.metadata.originCrossSession?.coalescedCount).toBe(2)
  })
})
