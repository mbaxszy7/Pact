/* oxlint-disable typescript/no-unsafe-type-assertion -- Targeted runtime/coordinator stubs supply only the fields exercised by each regression assertion. */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clampCrossSessionPermissionMode,
  crossSessionReadOnlyEscalation,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  nativeContextBusyMessageKey,
  type ConversationPatch,
  type RpcResult,
  type SessionPermissionMode,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { AgySessionBootstrapper } from './agy/session-bootstrap'
import { ConversationLiveProjection } from './conversation-live-projection'
import { CollaborationAndHandoffCoordinator } from './coordinators/collaboration-and-handoff-coordinator'
import { buildRunSessionControlPort } from './coordinators/direct-readonly-occupied-retry'
import { steerCrossSessionQueuedTarget } from './coordinators/queued-steer-runner'
import { SessionControlToolBroker } from './session-control-tools'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const openDbs: PactDatabase[] = []

afterEach(() => {
  vi.useRealTimers()
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
})

async function createDb() {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  openDbs.push(db)
  const projectId = randomUUID()
  const now = '2026-12-24T04:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Direct Send Project',
    directoryPath: '/tmp/direct-send',
    kind: 'git',
    createdAt: now,
  })
  const createSession = (
    title: string,
    permissionMode: SessionPermissionMode,
    options?: {
      readonly agentId?: 'claude' | 'codex' | 'agy'
      readonly leadCapability?: 'write' | 'read_only'
      readonly includeWriterRole?: boolean
    },
  ) => {
    const agentId = options?.agentId ?? 'claude'
    const id = randomUUID()
    const roles = [defaultBuiltInAdvisorRole(agentId === 'codex' ? 'claude' : 'codex')]
    if (options?.includeWriterRole) {
      roles.push({
        id: randomUUID(),
        slug: 'coder',
        isBuiltin: false,
        displayName: 'Coder',
        specialty: 'Implementation',
        capability: 'write',
        agentId: 'codex',
        model: null,
        effort: null,
        speed: 'native',
        instructions: '',
        position: 1,
      })
    }
    db.sessionRepository.create(
      { id, projectId, title, createdAt: now },
      {
        lead: {
          agentId,
          model: null,
          effort: null,
          capability: options?.leadCapability ?? 'write',
        },
        permissionMode,
        roles,
      },
      null,
      undefined,
      undefined,
      permissionMode === 'full' ? { confirmedFullAccess: true } : undefined,
    )
    return id
  }
  const createRun = (sessionId: string, content: string) => {
    const session = db.sessionRepository.find(sessionId)!
    return db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content,
      commentIds: [],
      agentId: session.settings.lead.agentId,
      roleId: LEAD_ROLE_ID,
      model: null,
      effort: null,
      settingsRevision: session.settingsRevision,
      expectedCommentsRevision: 0,
      preserveDraftComments: true,
    }).run
  }
  return { db, projectId, createSession, createRun }
}

describe('Cross-Session Direct Send & Per-Turn Clamping (R01-R15)', () => {
  it('R01/R02: clampCrossSessionPermissionMode preserves peer-rank ask/native and avoids clamping to native', () => {
    expect(clampCrossSessionPermissionMode('ask', 'native')).toBe('ask')
    expect(clampCrossSessionPermissionMode('native', 'ask')).toBe('native')
    expect(clampCrossSessionPermissionMode('auto', 'ask')).toBe('ask')
    expect(clampCrossSessionPermissionMode('full', 'ask')).toBe('ask')
    expect(clampCrossSessionPermissionMode('full', 'native')).toBe('ask')
    expect(clampCrossSessionPermissionMode('full', 'auto')).toBe('auto')
    expect(clampCrossSessionPermissionMode('auto', 'full')).toBe('auto')
    expect(clampCrossSessionPermissionMode('ask', 'full')).toBe('ask')
    expect(clampCrossSessionPermissionMode('full', undefined)).toBe('full')

    expect(crossSessionReadOnlyEscalation({ sourceReadOnly: true, targetReadOnly: false })).toBe(
      true,
    )
    expect(crossSessionReadOnlyEscalation({ sourceReadOnly: true, targetReadOnly: true })).toBe(
      false,
    )
    expect(crossSessionReadOnlyEscalation({ sourceReadOnly: false, targetReadOnly: false })).toBe(
      false,
    )
  })

  it('R01/R03/R04: enforces single-turn clamping, blocks unresumed read_only->write in beginRun, and prevents Hop-2 sourceReadOnly laundering', async () => {
    const { db, createSession, createRun } = await createDb()
    const askSender = createSession('Ask Sender', 'ask')
    const fullTarget = createSession('Full Target', 'full')
    const coordinatorTarget = createSession('Coordinator Target', 'auto', {
      leadCapability: 'read_only',
      includeWriterRole: true,
    })

    const woken: string[] = []
    const patches: ConversationPatch[] = []
    const broker = new SessionControlToolBroker({
      projects: db.projectCatalogRepository,
      sessions: db.sessionRepository,
      conversations: db.conversationRepository,
      publishPatch: (patch) => patches.push(patch),
      wakeTargetSession: (id) => woken.push(id),
    })

    // R01: ask -> idle full dispatches directly without premature upfront queued patch.
    const senderRun = createRun(askSender, 'Send to full')
    const askPort = broker.createPortForRun({
      sessionId: askSender,
      runId: senderRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canCreateOrMessage: true,
      canOrganize: true,
      sourcePermissionMode: 'ask',
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    const sendRes = await askPort.sendSessionMessage!(
      { targetSessionId: fullTarget, message: 'Check status' },
      { nativeCallId: 'r01-send' },
    )
    expect(sendRes).toMatchObject({ ok: true, deliveryStatus: 'dispatched' })
    expect(woken).toEqual([fullTarget])
    expect(patches.some((p) => p.sessionId === fullTarget)).toBe(false)

    const queued = db.conversationRepository.readReceivedInput(fullTarget)!
    const clampedRun = db.conversationRepository.beginRun({
      sessionId: fullTarget,
      clientMessageId: queued.id,
      receivedInputId: queued.id,
      content: queued.content,
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      model: null,
      effort: null,
      settingsRevision: db.sessionRepository.find(fullTarget)!.settingsRevision,
      expectedCommentsRevision: 0,
      preserveDraftComments: true,
      originCrossSession: queued.metadata.originCrossSession,
    }).run
    expect(clampedRun.permissionMode).toBe('ask')
    // R04: clamped 'ask' run in 'full' target propagates 'ask' through delegate_role AND delegation_synthesis.
    const advisorRole = db.sessionRepository
      .find(fullTarget)!
      .settings.roles.find((r) => r.slug === 'advisor')!
    const enq = db.conversationRepository.enqueueRoleDelegation({
      sessionId: fullTarget,
      parentRunId: clampedRun.id,
      rootUserMessageId: clampedRun.userMessageId,
      nativeCallId: randomUUID(),
      roleSlug: 'advisor',
      goal: 'Check clamped permissions',
      doneCriteria: 'Report findings',
      expectedRole: advisorRole,
    })
    expect(enq.ok).toBe(true)
    if (!enq.ok) throw new Error(enq.message)
    db.conversationRepository.applyEvent(fullTarget, clampedRun.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'r01-done',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(clampedRun.id, 'settled')
    const specStarted = db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!specStarted.ok) {
      throw new Error(`expected started specialist run, got ${specStarted.reason}`)
    }
    expect(specStarted.run.permissionMode).toBe('ask')
    db.conversationRepository.applyEvent(fullTarget, specStarted.run.id, {
      agentId: 'codex',
      turnId: 'spec-turn-1',
      outputId: 'spec-out-1',
      type: 'text.completed',
      text: 'Verified safely under ask',
    })
    db.conversationRepository.applyEvent(fullTarget, specStarted.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-turn-1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(specStarted.run.id, 'settled')
    db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      status: 'completed',
    })
    const synthesisStarted = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: enq.delegationId,
    })
    if (!synthesisStarted) throw new Error('expected synthesis run')
    expect(synthesisStarted.run.permissionMode).toBe('ask')
    db.conversationRepository.applyEvent(fullTarget, synthesisStarted.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'synth-turn-1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(synthesisStarted.run.id, 'settled')

    // Target saved setting stays 'full' so next local turn runs with full access.
    expect(db.sessionRepository.find(fullTarget)?.settings.lead.permissionMode).toBe('full')
    const nextLocalRun = createRun(fullTarget, 'Local full message')
    expect(nextLocalRun.permissionMode).toBe('full')

    // R03: beginRun rejects unresumed pure read_only -> writable cross-session run (both with and without sourcePermissionMode).
    const roPort = broker.createPortForRun({
      sessionId: askSender,
      runId: senderRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canCreateOrMessage: true,
      canOrganize: true,
      sourcePermissionMode: 'ask',
      sourceReadOnly: true,
      isTurnActive: () => true,
    })!
    const roPaused = await roPort.sendSessionMessage!(
      { targetSessionId: coordinatorTarget, message: 'Read-only ping' },
      { nativeCallId: 'r03-ro' },
    )
    expect(roPaused).toMatchObject({ ok: true, deliveryStatus: 'queued_paused' })
    const roQueued = db.conversationRepository.readReceivedInput(coordinatorTarget)!
    // Simulate tampered/unresumed dispatch by clearing pause fields without a resume operation.
    db.drizzle.run(
      `UPDATE collaboration_inputs SET queue_state = 'queued', queue_reason = NULL WHERE id = '${roQueued.id}'`,
    )
    db.drizzle.run(
      `UPDATE sessions SET queue_pause_reason = NULL WHERE id = '${coordinatorTarget}'`,
    )
    expect(() =>
      db.conversationRepository.beginRun({
        sessionId: coordinatorTarget,
        clientMessageId: roQueued.id,
        receivedInputId: roQueued.id,
        content: roQueued.content,
        commentIds: [],
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        settingsRevision: db.sessionRepository.find(coordinatorTarget)!.settingsRevision,
        expectedCommentsRevision: 0,
        preserveDraftComments: true,
        originCrossSession: roQueued.metadata.originCrossSession,
      }),
    ).toThrow(/Received from a lower-permission session/u)
    // Also verify when sourcePermissionMode is omitted while sourceReadOnly: true is present.
    expect(() =>
      db.conversationRepository.beginRun({
        sessionId: coordinatorTarget,
        clientMessageId: roQueued.id,
        receivedInputId: roQueued.id,
        content: roQueued.content,
        commentIds: [],
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        settingsRevision: db.sessionRepository.find(coordinatorTarget)!.settingsRevision,
        expectedCommentsRevision: 0,
        preserveDraftComments: true,
        originCrossSession: {
          ...roQueued.metadata.originCrossSession!,
          sourcePermissionMode: undefined,
          sourceReadOnly: true,
        },
      }),
    ).toThrow(/Received from a lower-permission session/u)
    db.drizzle.run(
      `UPDATE collaboration_inputs SET queue_state = 'paused', queue_reason = 'Received from a lower-permission session. Resume in this session when ready.' WHERE id = '${roQueued.id}'`,
    )
    db.drizzle.run(
      `UPDATE sessions SET queue_pause_reason = 'Received from a lower-permission session. Resume in this session when ready.' WHERE id = '${coordinatorTarget}'`,
    )
    db.conversationRepository.resumeConversationQueue({
      sessionId: coordinatorTarget,
      inputId: roQueued.id,
      expectedRevision: roQueued.queueRevision,
      operationId: randomUUID(),
    })
    const resumedCoordRun = db.conversationRepository.beginRun({
      sessionId: coordinatorTarget,
      clientMessageId: roQueued.id,
      receivedInputId: roQueued.id,
      content: roQueued.content,
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      model: null,
      effort: null,
      settingsRevision: db.sessionRepository.find(coordinatorTarget)!.settingsRevision,
      expectedCommentsRevision: 0,
      preserveDraftComments: true,
      originCrossSession: roQueued.metadata.originCrossSession,
    }).run

    // R04: readRunTriggerOriginReadOnly stays true so Coordinator Lead cannot launder sourceReadOnly on Hop-2.
    expect(db.conversationRepository.readRunTriggerOriginReadOnly(resumedCoordRun.id)).toBe(true)
    const coordHopPort = buildRunSessionControlPort({
      core: {
        sessionControlTools: broker,
        conversations: db.conversationRepository,
      } as never,
      run: resumedCoordRun,
      effectiveRoleId: LEAD_ROLE_ID,
      effectiveSubagentDepth: 0,
      effectiveRoleCapability: 'read_only',
      effectiveTurnWriteAccess: 'read_only',
      isSideChat: false,
      strictFrozenReadOnly: false,
      hasReviewOrInputCmd: false,
      maxSearchSequence: undefined,
      collaborationStage: 'collaborate',
      collaborationOpenMode: true,
      replyIntentKind: undefined,
      roles: db.sessionRepository.find(coordinatorTarget)!.settings.roles,
      signal: new AbortController().signal,
      isTurnActive: () => true,
    })!
    const hop2Target = createSession('Hop 2 Writable', 'full')
    const hop2Res = await coordHopPort.sendSessionMessage!(
      { targetSessionId: hop2Target, message: 'Attempt launder' },
      { nativeCallId: 'r04-hop2' },
    )
    expect(hop2Res).toMatchObject({ ok: true, deliveryStatus: 'queued_paused' })
  })

  it('R06/R07/R08/R10: default auto live-steers Claude dispatching, defers active full turns without pausing, requeues prepared refusal, and enforces 6s steer wait budget', async () => {
    const { db, createSession, createRun } = await createDb()
    const askSender = createSession('Ask Sender', 'ask')
    const askTarget = createSession('Ask Active Target', 'ask')
    const fullTarget = createSession('Full Active Target', 'full')

    // R06: omitted delivery defaults to 'auto' and recognizes Claude async queueState='dispatching' as 'steered'.
    const targetRun = createRun(askTarget, 'Active ask run')
    const owner = { generation: 1 }
    const execution = {
      run: targetRun,
      adapter: {
        steer: async (req: { recordDispatch: (s: 'possibly_sent') => void }) => {
          req.recordDispatch('possibly_sent')
          return { status: 'submitted' as const }
        },
      },
      abortController: new AbortController(),
      promptEnvelope: { message: { id: 'm1', content: 'hi' } },
      steering: undefined,
    }
    const coreStub = {
      disposed: false,
      gate: { nativeQuitSealed: () => false },
      conversations: db.conversationRepository,
      sessions: db.sessionRepository,
      activeExecutions: {
        foregroundForSession: (sid: string) => (sid === askTarget ? execution : undefined),
        getByRunId: (rid: string) => (rid === targetRun.id ? execution : undefined),
        getActiveLead: (sid: string) => (sid === askTarget ? execution : undefined),
      },
      nativeObservations: new Map([[targetRun.id, owner]]),
      contextBroker: {
        buildPromptEnvelope: (p: { message: { id: string; content: string } }) => ({
          message: p.message,
        }),
        inlineCurrentComments: () => undefined,
        attachSteerCutoffSupplement: () => ({ steerCutoffs: [], steerInjectedCutoffs: [] }),
      },
      skills: { prepareSkillInvocation: async () => undefined },
      executor: { flushRunOutput: () => undefined },
      resetBreakerOnUserInput: () => undefined,
      publish: () => undefined,
      sendFailure: (e: unknown) => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: e instanceof Error ? e.message : 'err' },
      }),
      collaboration: { schedulePendingRoutedContinuations: () => undefined },
    }
    db.conversationRepository.applyEvent(askTarget, targetRun.id, {
      agentId: 'claude',
      type: 'turn.started',
      nativeSessionId: 'ns-claude-1',
      turnId: 'nt-claude-1',
    } as never)
    const liveRun = db.conversationRepository.findRun(targetRun.id)!
    execution.run = liveRun
    // Ensure native session/turn ids and accepted dispatch phase are set.
    db.drizzle.run(
      `UPDATE agent_runs SET status = 'running', dispatch_phase = 'accepted', native_session_id = 'ns-claude-1', native_turn_id = 'nt-claude-1' WHERE id = '${targetRun.id}'`,
    )
    const activeSessions = new Set<string>([askTarget, fullTarget])
    const publishedPatches: ConversationPatch[] = []
    const broker = new SessionControlToolBroker({
      projects: db.projectCatalogRepository,
      sessions: db.sessionRepository,
      conversations: db.conversationRepository,
      publishPatch: (patch) => publishedPatches.push(patch),
      hasActiveSessionWork: (sid) => activeSessions.has(sid),
      canSteerTarget: (sid) => sid === askTarget,
      steerQueuedTarget: (params) =>
        steerCrossSessionQueuedTarget(coreStub as never, params, () => undefined),
    })

    const senderPort = broker.createPortForRun({
      sessionId: askSender,
      runId: createRun(askSender, 'Coordinate').id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canCreateOrMessage: true,
      canOrganize: true,
      sourcePermissionMode: 'ask',
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    const claudeSteerRes = await senderPort.sendSessionMessage!(
      { targetSessionId: askTarget, message: 'Inject mid-turn via auto' },
      { nativeCallId: 'r06-claude' },
    )
    expect(claudeSteerRes).toMatchObject({ ok: true, deliveryStatus: 'steered' })
    expect(db.conversationRepository.readReceivedInput(askTarget)?.queueState).toBe('dispatching')
    // Must not re-publish stale queued patch over dispatching state.
    expect(
      publishedPatches.some(
        (patch) => patch.sessionId === askTarget && patch.queue?.input?.state === 'queued',
      ),
    ).toBe(false)

    // R07: 'ask' -> active 'full' turn MUST NOT steer and MUST NOT pause; queues for next clamped run.
    const fullRun = createRun(fullTarget, 'Running full')
    db.drizzle.run(
      `UPDATE agent_runs SET status = 'running', dispatch_phase = 'accepted', native_session_id = 'ns-full-1', native_turn_id = 'nt-full-1' WHERE id = '${fullRun.id}'`,
    )
    const deferRes = await senderPort.sendSessionMessage!(
      { targetSessionId: fullTarget, message: 'Wait for full turn to end' },
      { nativeCallId: 'r07-defer' },
    )
    expect(deferRes).toMatchObject({ ok: true, deliveryStatus: 'queued' })
    expect(db.conversationRepository.readReceivedInput(fullTarget)?.queueState).toBe('queued')

    // R08: prepared (0-byte) refusal with requeueIfPrepared=true keeps input 'queued'.
    const requeueTarget = createSession('Requeue Target', 'ask')
    const rqRun = createRun(requeueTarget, 'Active turn')
    db.drizzle.run(
      `UPDATE agent_runs SET status = 'running', dispatch_phase = 'accepted', native_session_id = 'ns-rq', native_turn_id = 'nt-rq' WHERE id = '${rqRun.id}'`,
    )
    const rqInputId = randomUUID()
    const body = db.conversationRepository.writeConversationInput(
      { type: 'begin', sessionId: requeueTarget, clientMessageId: rqInputId },
      'pact:session-control',
    )
    db.conversationRepository.writeConversationInput(
      { type: 'append', sessionId: requeueTarget, inputId: body.inputId, offset: 0, text: 'hello' },
      'pact:session-control',
    )
    db.conversationRepository.writeConversationInput(
      { type: 'seal', sessionId: requeueTarget, inputId: body.inputId },
      'pact:session-control',
    )
    db.conversationRepository.receiveQueuedInput(
      {
        sessionId: requeueTarget,
        clientMessageId: rqInputId,
        content: 'hello',
        commentIds: [],
        expectedCommentsRevision: 0,
      },
      body.inputId,
      'claude',
      'pact:session-control',
      rqRun.id,
      true,
    )
    const opId = randomUUID()
    const qState = db.conversationRepository.queueState(requeueTarget)
    const rqBatchId = db.conversationRepository.readReceivedInput(requeueTarget)!.inputBatchRef!.id
    // Merely queued input must stay outside the active run's batch authorization.
    expect(() => db.conversationRepository.readFrozenInputBatch(rqRun.id, rqBatchId)).toThrow(
      /outside this Run authorization/u,
    )
    db.conversationRepository.prepareQueuedSteer(
      {
        sessionId: requeueTarget,
        inputId: rqInputId,
        expectedRevision: qState.revision,
        operationId: opId,
      },
      { runId: rqRun.id, bindingGeneration: 1, nativeTurnId: 'nt-rq' },
    )
    // Prepared steer batches must stay unauthorized until accepted/consumed (Codex nativeRoot
    // emits only the unsigned selector pre-ACK and authorizes on readNativeRoot).
    expect(() => db.conversationRepository.readFrozenInputBatch(rqRun.id, rqBatchId)).toThrow(
      /outside this Run authorization/u,
    )
    db.conversationRepository.markQueuedSteerRefused(opId, 'Not supported', false, true)
    expect(db.conversationRepository.readReceivedInput(requeueTarget)?.queueState).toBe('queued')
    // Once refused, batch authorization is revoked again.
    expect(() => db.conversationRepository.readFrozenInputBatch(rqRun.id, rqBatchId)).toThrow(
      /outside this Run authorization/u,
    )

    // R10: slow steer (>6s) with prepareQueuedSteer (queueState='dispatching') MUST NOT falsely
    // claim 'steered' at timeout; it returns 'queued' and reconciles once the steer settles.
    vi.useFakeTimers()
    let steerResolvedAfterTimeout = false
    const slowTarget = createSession('Slow AGY Target', 'ask')
    const slowRun = createRun(slowTarget, 'Running AGY')
    db.drizzle.run(
      `UPDATE agent_runs SET status = 'running', dispatch_phase = 'accepted', native_session_id = 'ns-slow', native_turn_id = 'nt-slow' WHERE id = '${slowRun.id}'`,
    )
    const slowPatches: ConversationPatch[] = []
    const slowBroker = new SessionControlToolBroker({
      projects: db.projectCatalogRepository,
      sessions: db.sessionRepository,
      conversations: db.conversationRepository,
      publishPatch: (patch) => slowPatches.push(patch),
      hasActiveSessionWork: (sid) => sid === slowTarget,
      canSteerTarget: (sid) => sid === slowTarget,
      steerQueuedTarget: async (params) => {
        const slowOpId = randomUUID()
        db.conversationRepository.prepareQueuedSteer(
          {
            sessionId: params.sessionId,
            inputId: params.inputId,
            expectedRevision: params.expectedQueueRevision,
            operationId: slowOpId,
          },
          { runId: slowRun.id, bindingGeneration: 1, nativeTurnId: 'nt-slow' },
        )
        await new Promise((r) => setTimeout(r, 15_000))
        steerResolvedAfterTimeout = true
        db.conversationRepository.markQueuedSteerAccepted(slowOpId)
        return { outcome: 'steered' }
      },
    })
    const slowSenderRunId = createRun(createSession('Slow Sender', 'ask'), 'Slow steer').id
    const slowSenderSessionId = db.conversationRepository.findRun(slowSenderRunId)!.sessionId
    const slowPort = slowBroker.createPortForRun({
      sessionId: slowSenderSessionId,
      runId: slowSenderRunId,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canCreateOrMessage: true,
      canOrganize: true,
      sourcePermissionMode: 'ask',
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    const slowPromise = slowPort.sendSessionMessage!(
      { targetSessionId: slowTarget, message: 'Slow steer test' },
      { nativeCallId: 'r10-slow' },
    )
    await vi.advanceTimersByTimeAsync(6_050)
    const slowRes = await slowPromise
    expect(slowRes).toMatchObject({ ok: true, deliveryStatus: 'queued' })
    expect(db.conversationRepository.readReceivedInput(slowTarget)?.queueState).toBe('dispatching')
    expect(steerResolvedAfterTimeout).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(steerResolvedAfterTimeout).toBe(true)
    const reconciledAction = db.conversationRepository
      .listSessionControlActionsForRuns(slowSenderSessionId, [slowSenderRunId])
      .find((entry) => entry.targetSessionId === slowTarget)
    expect(reconciledAction?.summary.deliveryStatus).toBe('steered')
    expect(
      slowPatches.some(
        (patch) =>
          patch.sessionId === slowSenderSessionId &&
          patch.sessionControlActions?.some(
            (entry) =>
              entry.targetSessionId === slowTarget && entry.summary.deliveryStatus === 'steered',
          ),
      ),
    ).toBe(true)
  })

  it('R11/R12/R13: yields on occupied shared checkout lease, projects dispatching from preparingSends while SQLite stays queued, and leaves queued on AGENT_CAPACITY/nativeBusy', async () => {
    const { db, createSession, createRun } = await createDb()
    const sender = createSession('Checkout Sender', 'ask')
    const target = createSession('Checkout Target', 'full')
    const broker = new SessionControlToolBroker({
      projects: db.projectCatalogRepository,
      sessions: db.sessionRepository,
      conversations: db.conversationRepository,
    })
    const port = broker.createPortForRun({
      sessionId: sender,
      runId: createRun(sender, 'Hold lease').id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canCreateOrMessage: true,
      canOrganize: true,
      sourcePermissionMode: 'ask',
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    await port.sendSessionMessage!(
      { targetSessionId: target, message: 'Run with write access' },
      { nativeCallId: 'r11-send' },
    )
    const received = db.conversationRepository.readReceivedInput(target)!
    expect(received.queueState).toBe('queued')

    // R12: ConversationLiveProjection projects 'dispatching' while preparingSends contains queued.id, leaving SQLite 'queued'.
    const preparingSends = new Map([[received.id, {}]])
    const projection = new ConversationLiveProjection({
      preparingSends,
      nativeObservations: new Map(),
      nativeForks: new Map(),
      nativeRebuilds: new Map(),
      interactions: { pendingNativeInteractions: () => [] },
      gate: {
        forkBlocked: () => false,
        listLiveBackgroundOwners: () => [],
        activeBackgroundOwner: () => undefined,
      },
      activeExecutions: {
        getByRunId: () => undefined,
        forSession: () => [],
      },
      writes: {
        sessionWriteBlocked: () => false,
        workspaceMutationBlocked: () => false,
        describeActiveBlocker: () => null,
      },
      conversations: db.conversationRepository,
      collaboration: { collaborationNotification: () => undefined },
      loopBreakerState: () => undefined,
      sessions: db.sessionRepository,
    } as never)
    const patch = db.conversationRepository.metadataPatch(target)
    expect(patch.queue?.input?.state).toBe('queued')
    projection.decorateMetadata(patch)
    expect(patch.queue?.input?.state).toBe('dispatching')
    expect(db.conversationRepository.readReceivedInput(target)?.queueState).toBe('queued')

    // R11: occupied shared checkout yields and deduplicates wait metadata patch (no hot loop).
    const enqueueSend = vi.fn<() => Promise<RpcResult<ConversationPatch>>>()
    const published: ConversationPatch[] = []
    let occupied = true
    let hasActiveSessionOp = false
    const coord = new CollaborationAndHandoffCoordinator({
      disposed: false,
      gate: {
        nativeQuitSealed: () => false,
        liveReaderIds: () => [],
        hasSessionOperation: () => hasActiveSessionOp,
        operationCount: () => 0,
        hasUnknownBackgroundForAutomaticWrite: () => false,
      },
      recovery: {
        reconcilePendingStopRevocation: () => false,
        preemptSilentNativeChecksForCapacity: () => undefined,
      },
      routingOpenInputs: new Set(),
      executor: {
        isSessionFinalizingWorkspaceChanges: () => false,
        hasFailedWorkspaceFinalization: () => false,
      },
      conversations: db.conversationRepository,
      sessions: db.sessionRepository,
      writes: { sessionWriteBlocked: () => occupied, directBlocked: () => occupied },
      sendAndSteer: { enqueueSend },
      publish: (p: ConversationPatch) => published.push(p),
    } as never)

    // P1-1: cross-session inputs (even sourceReadOnly: false) must wait while delegated readers run.
    hasActiveSessionOp = true
    occupied = false
    await coord.dispatchReceivedInput(target)
    expect(enqueueSend).not.toHaveBeenCalled()
    expect(published).toHaveLength(1)
    expect(db.conversationRepository.readReceivedInput(target)?.queueState).toBe('queued')
    hasActiveSessionOp = false
    occupied = true

    await coord.dispatchReceivedInput(target)
    await coord.dispatchReceivedInput(target)
    expect(enqueueSend).not.toHaveBeenCalled()
    expect(published).toHaveLength(1)
    expect(db.conversationRepository.readReceivedInput(target)?.queueState).toBe('queued')

    // R13: once lease clears, transient AGENT_CAPACITY or nativeBusy must NOT pause the queued input.
    occupied = false
    enqueueSend.mockResolvedValueOnce({
      ok: false,
      error: { code: 'AGENT_CAPACITY', message: 'All slots busy' },
    })
    await coord.dispatchReceivedInput(target)
    expect(enqueueSend).toHaveBeenCalledTimes(1)
    expect(db.conversationRepository.readReceivedInput(target)?.queueState).toBe('queued')

    enqueueSend.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'Native context busy',
        messageKey: nativeContextBusyMessageKey,
      },
    })
    await coord.dispatchReceivedInput(target)
    expect(enqueueSend).toHaveBeenCalledTimes(2)
    expect(db.conversationRepository.readReceivedInput(target)?.queueState).toBe('queued')
  })

  it('R15: AGY resets auto mode to default on full turns and does not trust sticky auto on session/load', async () => {
    const bootstrap = new AgySessionBootstrapper({ sessionModes: new Map() } as never)
    const loadedAutoState = bootstrap.rememberSessionModeState(
      {
        sessionId: 'agy-loaded-auto',
        currentModeId: 'auto',
        availableModes: ['default', 'auto', 'plan'],
        configOptions: [],
      },
      false,
    )
    expect(loadedAutoState.initialNonPlanModeId).toBe('default')
    const setModeSpy = vi.spyOn(bootstrap, 'setAndConfirmSessionMode').mockResolvedValue(undefined)
    const sessionState = {
      currentModeId: 'auto',
      initialNonPlanModeId: 'auto',
      enteredPlanModeByPact: false,
      enteredAutoModeByPact: false,
    }
    await bootstrap.configureSessionModeBeforePrompt({
      connection: {} as never,
      sessionId: 'agy-sess-1',
      descriptor: { currentModeId: 'auto', availableModes: ['default', 'auto', 'plan'] } as never,
      sessionState: sessionState as never,
      readOnlyStage: false,
      permissionMode: 'full',
      signal: new AbortController().signal,
    })
    expect(setModeSpy).toHaveBeenCalledWith(
      expect.anything(),
      'agy-sess-1',
      'default',
      expect.anything(),
      expect.anything(),
    )
    expect(sessionState.currentModeId).toBe('default')
    expect(sessionState.enteredAutoModeByPact).toBe(false)
  })
})
