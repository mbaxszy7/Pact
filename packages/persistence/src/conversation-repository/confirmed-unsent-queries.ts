import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  collaborationInputProcessing,
  collaborationTurnAuthorizationSchema,
  confirmedUnsentProofSchema,
  FROZEN_EXECUTION_INPUT_BYTES,
  frozenExecutionEnvelopeSchema,
  frozenExecutionInputSchema,
  PLAN_REVISION_GUIDANCE_BYTES,
  TARGETED_REPAIR_DOC_BYTES,
  reexecutionDispatchGuardSchema,
  runEffectiveExecutionSettingsSchema,
  runRequestedExecutionSettingsSchema,
  unsentBoundaryMatchesProvider,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type ConfirmedUnsentBoundary,
  type RunEffectiveExecutionSettings,
  type RunRequestedExecutionSettings,
  type SchedulingHandoff,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import * as scheduling from '../conversation-scheduling.js'
import { refreshNativeSessionMetadata } from '../native-presence-metadata.js'
import {
  agentRuns,
  collaborationActionReceipts,
  collaborationTurnAuthorizations,
  conversationBodyInputs,
  conversationMessages,
  conversationRunSourceRefs,
  runExecutionInputs,
  runReexecutionOperations,
  schedulingRecoveryFaults,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { assertTargetedReceiptMatchesAuthorization } from './collaboration-action-queries.js'
import { activeRunStatuses, BODY_PART_UNITS, RunOperationConflictError } from './types.js'

/** Optional eligibility capture. Overflow closes recovery only; the original Send remains intact. */

export async function captureExecutionInput(
  repo: ConversationRepositoryHost,
  input: {
    runId: string
    nativeGeneration: string
    requested: RunRequestedExecutionSettings
    source: AsyncIterable<Uint8Array>
    signal: AbortSignal
  },
): Promise<import('@pact/contracts').FrozenExecutionInput | undefined> {
  const run = repo.findRun(input.runId)
  const settings = repo.schedulingSettings()
  const epoch = repo.schedulingRecoveryEpoch
  if (!run || !epoch || !settings.enabled) return undefined
  const prior = executionInput(repo, input.runId)
  if (prior) return prior.input
  const requested = runRequestedExecutionSettingsSchema.parse(input.requested)
  const configurationGeneration = repo.schedulingConfigurationGeneration()
  const ownerKey = `execution:${run.id}`
  const id = randomUUID()
  const now = new Date().toISOString()
  const deadline = Date.now() + 5000
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  repo.database
    .insert(conversationBodyInputs)
    .values({
      id,
      sessionId: run.sessionId,
      clientMessageId: input.nativeGeneration,
      ownerKey,
      purpose: 'collaboration',
      sourceRunId: run.id,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  try {
    for await (const chunk of input.source) {
      input.signal.throwIfAborted()
      bytes += chunk.byteLength
      if (bytes > FROZEN_EXECUTION_INPUT_BYTES || Date.now() >= deadline) return undefined
      const text = decoder.decode(chunk, { stream: true })
      for (let offset = 0; offset < text.length;) {
        let end = Math.min(text.length, offset + BODY_PART_UNITS)
        if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
        const row = repo.bodyInput(id, run.sessionId, ownerKey)
        repo.appendBodyPart(row, row.chars, text.slice(offset, end))
        offset = end
      }
    }
    const tail = decoder.decode()
    if (tail) {
      const row = repo.bodyInput(id, run.sessionId, ownerKey)
      repo.appendBodyPart(row, row.chars, tail)
    }
    input.signal.throwIfAborted()
    if (
      epoch !== repo.schedulingRecoveryEpoch ||
      configurationGeneration !== repo.schedulingConfigurationGeneration() ||
      !repo.schedulingSettings().enabled ||
      !repo.ownsNativeControl(run.id)
    )
      return undefined
    const row = repo.bodyInput(id, run.sessionId, ownerKey)
    const receipt = repo.sealBody(row)
    const sealed = repo.bodyInput(id, run.sessionId, ownerKey)
    if (!sealed.hash) return undefined
    const captured = frozenExecutionInputSchema.parse({
      version: 1,
      runId: run.id,
      document: { id, sha256: sealed.hash, bytes: receipt.bytes, chars: receipt.chars },
      inputSha256: sealed.hash,
    })
    repo.database
      .insert(runExecutionInputs)
      .values({
        runId: run.id,
        documentJson: repo.authorityJson(captured),
        requestedJson: repo.authorityJson(requested),
        nativeGeneration: input.nativeGeneration,
        configurationGeneration,
        utilityEpoch: epoch,
        createdAt: now,
      })
      .run()
    return captured
  } finally {
    if (
      !repo.database
        .select({ id: runExecutionInputs.runId })
        .from(runExecutionInputs)
        .where(eq(runExecutionInputs.runId, run.id))
        .get()
    )
      repo.database.delete(conversationBodyInputs).where(eq(conversationBodyInputs.id, id)).run()
  }
}

export function executionInput(repo: ConversationRepositoryHost, runId: string) {
  const row = repo.database
    .select()
    .from(runExecutionInputs)
    .where(eq(runExecutionInputs.runId, runId))
    .get()
  if (!row) return undefined
  return {
    row,
    input: frozenExecutionInputSchema.parse(JSON.parse(row.documentJson)),
    requested: runRequestedExecutionSettingsSchema.parse(JSON.parse(row.requestedJson)),
    effective: row.effectiveJson
      ? runEffectiveExecutionSettingsSchema.parse(JSON.parse(row.effectiveJson))
      : undefined,
    proof: row.proofJson ? confirmedUnsentProofSchema.parse(JSON.parse(row.proofJson)) : undefined,
  }
}

export function recordEffectiveExecutionSettings(
  repo: ConversationRepositoryHost,
  runId: string,
  nativeGeneration: string,
  raw: RunEffectiveExecutionSettings,
  identity: { executorId: string; nativeSessionId: string },
): void {
  const settings = runEffectiveExecutionSettingsSchema.parse(raw)
  const saved = executionInput(repo, runId)
  const run = repo.findRun(runId)
  if (
    !saved ||
    !run ||
    saved.row.nativeGeneration !== nativeGeneration ||
    saved.row.utilityEpoch !== repo.schedulingRecoveryEpoch ||
    settings.provider !== run.agentId ||
    run.nativeTurnId ||
    run.nativeOutcome ||
    !repo.ownsNativeControl(runId) ||
    (run.executorId && run.executorId !== identity.executorId) ||
    (run.nativeSessionId && run.nativeSessionId !== identity.nativeSessionId)
  )
    return
  const json = repo.authorityJson(settings)
  if (
    saved.row.effectiveJson &&
    (saved.row.effectiveJson !== json ||
      saved.row.executorId !== identity.executorId ||
      saved.row.nativeSessionId !== identity.nativeSessionId)
  )
    throw new RunOperationConflictError('The native-effective execution settings changed.')
  repo.database
    .update(runExecutionInputs)
    .set({ effectiveJson: json, ...identity })
    .where(eq(runExecutionInputs.runId, runId))
    .run()
}

export function recordConfirmedUnsent(
  repo: ConversationRepositoryHost,
  runId: string,
  nativeGeneration: string,
  boundary: ConfirmedUnsentBoundary,
  identity: { executorId: string; nativeSessionId: string },
): void {
  const saved = executionInput(repo, runId)
  const run = repo.findRun(runId)
  if (
    !saved?.effective ||
    !run ||
    run.nativeTurnId ||
    run.nativeOutcome ||
    ['accepted', 'ended'].includes(run.dispatchPhase ?? '') ||
    saved.row.nativeGeneration !== nativeGeneration ||
    saved.row.utilityEpoch !== repo.schedulingRecoveryEpoch ||
    saved.row.executorId !== identity.executorId ||
    saved.row.nativeSessionId !== identity.nativeSessionId ||
    !unsentBoundaryMatchesProvider(run.agentId, boundary.kind)
  )
    return
  const proof = confirmedUnsentProofSchema.parse({
    version: 1,
    runId,
    bindingGeneration: run.bindingGeneration ?? 1,
    nativeGeneration,
    ...identity,
    inputSha256: saved.input.inputSha256,
    effectiveSettingsSha256: createHash('sha256')
      .update(JSON.stringify(saved.effective))
      .digest('hex'),
    boundary,
  })
  repo.database.transaction(() => {
    repo.database
      .update(runExecutionInputs)
      .set({ proofJson: repo.authorityJson(proof) })
      .where(eq(runExecutionInputs.runId, runId))
      .run()
    repo.nativeFact(runId, 'native.root_confirmed_unsent', {
      boundary: boundary.kind,
      inputSha256: proof.inputSha256,
      effectiveSettingsSha256: proof.effectiveSettingsSha256,
      nativeGeneration,
    })
    repo.refreshSchedulingRecoveryFacts(run.sessionId)
  })
}

/** Bounded full immutable input, never reconstructed from the current Composer or history page. */
export function frozenExecutionEnvelope(repo: ConversationRepositoryHost, runId: string) {
  const saved = executionInput(repo, runId)
  const run = repo.findRun(runId)
  if (!saved || !run || saved.input.document.bytes > FROZEN_EXECUTION_INPUT_BYTES)
    throw new RunOperationConflictError('The complete original execution input is unavailable.')
  return frozenExecutionEnvelopeSchema.parse(
    JSON.parse(repo.collaborationDocumentText(run.sessionId, saved.input.document)),
  )
}

function confirmedUnsentTarget(
  repo: ConversationRepositoryHost,
  faultId: string,
  node: SchedulingHandoff,
) {
  const fault = repo.database
    .select()
    .from(schedulingRecoveryFaults)
    .where(eq(schedulingRecoveryFaults.id, faultId))
    .get()
  const run = fault && repo.findRun(fault.runId)
  const saved = run && executionInput(repo, run.id)
  const raw = run && repo.database.select().from(agentRuns).where(eq(agentRuns.id, run.id)).get()
  const context = run && repo.nativeContext(run.sessionId, run.agentId)
  const session =
    run && repo.database.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
  const latestInput =
    run &&
    repo.database
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, run.sessionId),
          eq(conversationMessages.role, 'user'),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(1)
      .get()
  if (
    !fault ||
    !run ||
    !saved?.effective ||
    !saved.proof ||
    !raw ||
    !session ||
    !context ||
    fault.faultKind !== 'run' ||
    !fault.active ||
    fault.utilityEpoch !== repo.schedulingRecoveryEpoch ||
    fault.configurationGeneration !== repo.schedulingConfigurationGeneration() ||
    saved.row.utilityEpoch !== fault.utilityEpoch ||
    saved.row.configurationGeneration !== fault.configurationGeneration ||
    !repo.schedulingSettings().enabled ||
    raw.automaticRecoveryRevoked ||
    run.reexecutedFromRunId ||
    run.forkSourceRunId ||
    repo.collaborationTurnAuthorization(run.id)?.replyIntentBasis?.kind === 'ask_only' ||
    run.controlDisposition === 'abandoned' ||
    !['failed', 'interrupted'].includes(run.status) ||
    run.nativeTurnId ||
    run.nativeOutcome ||
    ['accepted', 'ended'].includes(run.dispatchPhase ?? '') ||
    !['not_dispatched', 'settled'].includes(run.nativeEffectsState ?? '') ||
    repo.hasCompleteResponse(run.id) ||
    session.archivedAt ||
    session.status === 'archived' ||
    session.settingsRevision !== run.settingsRevision ||
    latestInput?.id !== run.userMessageId ||
    repo.latestAgentRun(run.sessionId, run.agentId)?.id !== run.id ||
    context.bindingGeneration !== saved.proof.bindingGeneration ||
    context.nativeSessionId !== saved.proof.nativeSessionId ||
    context.executorId !== saved.proof.executorId ||
    context.continuationState !== 'ready' ||
    context.permissionRequests?.length ||
    repo.receivedCollaborationInput(run.sessionId) ||
    repo.pendingNativeRebuild(run.sessionId, run.agentId) ||
    saved.proof.runId !== run.id ||
    saved.proof.inputSha256 !== saved.input.inputSha256 ||
    !unsentBoundaryMatchesProvider(run.agentId, saved.proof.boundary.kind) ||
    saved.proof.effectiveSettingsSha256 !==
      createHash('sha256').update(JSON.stringify(saved.effective)).digest('hex') ||
    [
      'user_stopped',
      'authentication_required',
      'quota_or_rate_limit',
      'permission_blocked',
      'runtime_incompatible',
    ].includes(run.failureKind ?? '')
  )
    throw new RunOperationConflictError('The original unsent execution is no longer eligible.')
  assertSessionAvailable(repo.database, run.sessionId)
  repo.assertRelayDecisionResolved(run.sessionId)
  repo.assertSchedulingFreshness(node)
  if (
    node.fault?.kind !== fault.faultKind ||
    node.fault.id !== fault.faultId ||
    node.freshnessGuard.runId !== run.id
  )
    throw new RunOperationConflictError('The replacement must retain its original fault target.')
  return { fault, run, saved, raw, context, session }
}

/** Independent operation, same user input and duty. Never freezes drafts or reclaims the handoff. */
export function beginConfirmedUnsentReexecution(
  repo: ConversationRepositoryHost,
  input: {
    operationId: string
    faultId: string
    handoff: SchedulingHandoff
  },
) {
  if (!/^[a-f0-9-]{36}$/u.test(input.operationId))
    throw new RunOperationConflictError('The replacement operation identity is invalid.')
  const result = repo.database.transaction(() => {
    const prior = repo.database
      .select()
      .from(runReexecutionOperations)
      .where(eq(runReexecutionOperations.id, input.operationId))
      .get()
    if (prior) {
      if (prior.faultId !== input.faultId)
        throw new RunOperationConflictError('This operation belongs to another original fault.')
      return { run: repo.findRun(prior.replacementRunId)!, created: false }
    }
    if (
      repo.database
        .select({ id: runReexecutionOperations.id })
        .from(runReexecutionOperations)
        .where(eq(runReexecutionOperations.faultId, input.faultId))
        .get()
    )
      throw new RunOperationConflictError('The original fault already used its one replacement.')
    const { fault, run, saved, raw } = confirmedUnsentTarget(repo, input.faultId, input.handoff)
    if (
      repo.database
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.sessionId, run.sessionId),
            inArray(agentRuns.status, [...activeRunStatuses]),
            ne(agentRuns.controlDisposition, 'abandoned'),
          ),
        )
        .get()
    )
      throw new RunOperationConflictError('The Session already has an active Run.')
    const envelope = frozenExecutionEnvelope(repo, run.id)
    if (
      envelope.message.id !== run.userMessageId ||
      envelope.sessionId !== run.sessionId ||
      envelope.inputBatchRef?.id !== repo.inputBatchForRun(run.id)?.id
    )
      throw new RunOperationConflictError('The original frozen input no longer matches its Run.')
    const now = new Date().toISOString(),
      replacementId = randomUUID()
    const node = scheduling.handoff({
      ...input.handoff,
      slot: 'confirmed_resend',
      eventId: `${fault.faultId}:confirmed_unsent`,
      factFingerprint: scheduling.fingerprint([input.handoff.factFingerprint, saved.proof]),
    })
    const reservation = scheduling.reserveBudget(repo.database, {
      handoff: node,
      budget: 'automatic_resend',
    })
    if (reservation.status !== 'reserved')
      throw new RunOperationConflictError('The automatic replacement allowance is unavailable.')
    const task = repo.collaboration(run.sessionId)
    const turn = repo.database
      .select()
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, run.id))
      .get()
    let next: CollaborationTask | undefined
    let auth: CollaborationTurnAuthorization | undefined
    if (turn) {
      const before = envelope.collaboration,
        originalAuth = envelope.collaborationAuthorization
      const failed = repo.decodedCollaboration(turn.stateJson)
      const normalized = task && { ...task, inputProcessing: collaborationInputProcessing(task) }
      const expected = { ...failed, inputProcessing: collaborationInputProcessing(failed) }
      if (
        !task ||
        !before ||
        !originalAuth ||
        !turn.applied ||
        task.id !== turn.taskId ||
        task.runId !== run.id ||
        task.status !== 'failed' ||
        task.pauseReason !== 'failure' ||
        (task.planRevision && ['implement', 'repair', 'respond'].includes(originalAuth.stage)) ||
        !isDeepStrictEqual(normalized, expected) ||
        !isDeepStrictEqual(originalAuth, JSON.parse(turn.authorizationJson)) ||
        before.id !== task.id ||
        before.inputSequence !== task.inputSequence ||
        before.actor !== task.actor ||
        before.stage !== task.stage ||
        before.owner !== task.owner ||
        before.reviewer !== task.reviewer ||
        before.rolePolicy !== task.rolePolicy ||
        !isDeepStrictEqual(before.stageRoles, task.stageRoles) ||
        !isDeepStrictEqual(before.planReference, task.planReference) ||
        !isDeepStrictEqual(before.review, task.review)
      )
        throw new RunOperationConflictError('The original workflow duty changed after its failure.')
      next = {
        ...task,
        runId: replacementId,
        revision: task.revision + 1,
        status: 'running',
        automation: before.automation,
        pauseReason: before.pauseReason,
        notice: before.notice,
        nextStage: before.nextStage,
        pendingWork: before.pendingWork,
      }
      auth = collaborationTurnAuthorizationSchema.parse({
        ...originalAuth,
        runId: replacementId,
        taskRevision: next.revision,
      })
      next.authorization = auth
      if (turn.reservation) {
        const limits = repo.database
          .select()
          .from(sessionSettingsRevisions)
          .where(
            and(
              eq(sessionSettingsRevisions.sessionId, run.sessionId),
              eq(sessionSettingsRevisions.revision, run.settingsRevision),
            ),
          )
          .get()!
        let limit =
          turn.reservation === 'discussionRounds'
            ? limits.maxDiscussionRounds
            : turn.reservation === 'reviewCycles'
              ? limits.maxReviewCycles
              : limits.maxRepairAttempts
        if (
          turn.reservation === 'discussionRounds' &&
          task.discussionRounds + 1 > limit &&
          originalAuth.userAuthority?.purpose === 'action'
        ) {
          const extension = scheduling.confirmedPlanReviewExtension(
            repo.database,
            originalAuth.userAuthority.receiptId,
          )
          if (
            extension &&
            extension.taskId === task.id &&
            extension.actor === originalAuth.actor &&
            extension.inputSequence === originalAuth.inputSequence &&
            extension.expectedDiscussionRounds === task.discussionRounds &&
            extension.maximum === limits.maxDiscussionRounds &&
            isDeepStrictEqual(extension.planReference, originalAuth.planReference)
          )
            limit = task.discussionRounds + 1
        }
        if (
          task[turn.reservation] !== before[turn.reservation] - 1 ||
          task[turn.reservation] + 1 > limit
        )
          throw new RunOperationConflictError(
            'The original workflow reservation was not refunded exactly once.',
          )
        next[turn.reservation]++
      }
    } else if (run.collaboration || task?.status === 'running')
      throw new RunOperationConflictError('The original workflow authorization is unavailable.')
    repo.database
      .insert(agentRuns)
      .values({
        id: replacementId,
        sessionId: run.sessionId,
        userMessageId: run.userMessageId,
        agentId: run.agentId,
        collaborationTaskId: raw.collaborationTaskId,
        collaborationKind: raw.collaborationKind,
        collaborationStage: raw.collaborationStage,
        answerFormat: raw.answerFormat,
        status: 'starting',
        attemptCount: 1,
        settingsRevision: run.settingsRevision,
        model: saved.requested.model,
        effort: saved.requested.effort,
        permissionMode: saved.requested.permissionMode,
        speed: saved.requested.speed,
        bindingGeneration: run.bindingGeneration ?? 1,
        nativeSessionId: saved.proof!.nativeSessionId,
        nativeEffectsState: 'not_dispatched',
        reexecutedFromRunId: run.id,
        reexecutionOperationId: input.operationId,
        handoffSourceIds: raw.handoffSourceIds,
        handoffMessageCount: raw.handoffMessageCount,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    if (auth && next) {
      for (const field of ['relayWorkRef', 'sourceManifestRef', 'targetedRepairRef'] as const) {
        const document = auth[field]
        if (!document) continue
        const owner = repo.collaborationDocumentRow(run.sessionId, document)
        if (owner.sourceRunId !== run.id) continue
        const maxBytes =
          field === 'targetedRepairRef' ? TARGETED_REPAIR_DOC_BYTES : PLAN_REVISION_GUIDANCE_BYTES
        if (document.bytes > maxBytes)
          throw new RunOperationConflictError(
            'The exact frozen host instruction exceeds its metadata bound.',
          )
        // The same approved host instruction now has the actual completing execution as carrier.
        auth[field] = repo.saveCollaborationDocument(
          replacementId,
          repo.collaborationDocumentText(run.sessionId, document),
        )
      }
      next.authorization = auth
    }
    repo.database
      .insert(runReexecutionOperations)
      .values({
        id: input.operationId,
        faultId: fault.id,
        originalRunId: run.id,
        replacementRunId: replacementId,
        budgetReservationId: reservation.reservation.id,
        handoffJson: repo.authorityJson(node),
        createdAt: now,
        updatedAt: now,
      })
      .run()
    repo.database.run(sql`INSERT INTO conversation_run_source_refs
        (run_id,source_message_id,source_revision,batch_id,documents_json)
        SELECT ${replacementId},source_message_id,source_revision,batch_id,documents_json
        FROM conversation_run_source_refs WHERE run_id=${run.id}`)
    repo.database
      .insert(conversationRunSourceRefs)
      .values({ runId: replacementId, ...repo.quotedSource(run.sessionId, run.userMessageId) })
      .onConflictDoNothing()
      .run()
    if (next && auth && turn) {
      if (auth.userAuthority) {
        const receipt = repo.database
          .select()
          .from(collaborationActionReceipts)
          .where(eq(collaborationActionReceipts.id, auth.userAuthority.receiptId))
          .get()
        if (
          !receipt ||
          receipt.boundRunId !== run.id ||
          receipt.state !== 'not_sent' ||
          receipt.taskId !== auth.taskId ||
          receipt.actor !== auth.actor ||
          receipt.rootReceiptId !== auth.userAuthority.rootReceiptId
        )
          throw new RunOperationConflictError('The original concrete action cannot be rebound.')
        assertTargetedReceiptMatchesAuthorization(receipt, auth, run.sessionId)
        const budgetReservationId = receipt.budgetReservationId
          ? scheduling.reacquireUnsentExtraTurnBudget(
              repo.database,
              receipt.budgetReservationId,
              input.operationId,
            ).id
          : null
        repo.database
          .update(collaborationActionReceipts)
          .set({
            boundRunId: replacementId,
            state: 'bound',
            active: false,
            budgetReservationId,
            updatedAt: now,
          })
          .where(eq(collaborationActionReceipts.id, receipt.id))
          .run()
      }
      repo.database
        .update(collaborationActionReceipts)
        .set({ reviewRunId: replacementId, updatedAt: now })
        .where(
          and(
            eq(collaborationActionReceipts.reviewRunId, run.id),
            eq(collaborationActionReceipts.reviewState, 'pending'),
          ),
        )
        .run()
      repo.saveCollaboration(next)
      repo.database
        .insert(workflowTurns)
        .values({
          runId: replacementId,
          taskId: next.id,
          stage: auth.stage,
          actor: auth.actor,
          inputSequence: auth.inputSequence,
          taskRevision: next.revision,
          authorizationJson: JSON.stringify(auth),
          stateJson: JSON.stringify(repo.storedCollaboration(next)),
          reservation: turn.reservation,
          applied: false,
          createdAt: now,
        })
        .run()
      const originalAuthorization = repo.database
        .select()
        .from(collaborationTurnAuthorizations)
        .where(eq(collaborationTurnAuthorizations.runId, run.id))
        .get()
      if (originalAuthorization)
        repo.database
          .insert(collaborationTurnAuthorizations)
          .values({
            ...originalAuthorization,
            runId: replacementId,
            authorizationJson: JSON.stringify(auth),
            createdAt: now,
          })
          .run()
    }
    const message = repo.internalMessage(run.userMessageId, run.sessionId)
    if (message?.route?.type === 'all' && run.agentId === message.route.firstAgentId) {
      if (
        repo.database
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.userMessageId, run.userMessageId),
              eq(agentRuns.agentId, message.route.secondAgentId),
            ),
          )
          .get()
      )
        throw new RunOperationConflictError('The second routed stage already exists.')
      repo.database
        .update(conversationMessages)
        .set({ routePendingAgentId: message.route.secondAgentId, updatedAt: now })
        .where(eq(conversationMessages.id, run.userMessageId))
        .run()
    }
    scheduling.claimHandoff(repo.database, node, 'confirmed_resend', {
      runId: replacementId,
      operationId: input.operationId,
    })
    repo.database
      .update(schedulingRecoveryFaults)
      .set({
        latestAction: 'resend',
        result: 'reserved',
        armed: false,
        pending: false,
        physicalUnconfirmed: false,
        activityAt: now,
      })
      .where(eq(schedulingRecoveryFaults.id, fault.id))
      .run()
    scheduling.syncRecoveryActivity(repo.database, fault.id, node.id)
    repo.nativeFact(replacementId, 'scheduling.confirmed_unsent_reexecution_admitted', {
      operationId: input.operationId,
      originalRunId: run.id,
      faultId: fault.id,
      inputSha256: saved.input.inputSha256,
      effectiveSettingsSha256: saved.proof!.effectiveSettingsSha256,
      reservationId: reservation.reservation.id,
    })
    refreshNativeSessionMetadata(repo.database, run.sessionId)
    repo.database
      .update(runReexecutionOperations)
      .set({
        dispatchGuardJson: repo.authorityJson(reexecutionDispatchGuard(repo, replacementId)),
      })
      .where(eq(runReexecutionOperations.id, input.operationId))
      .run()
    return { run: repo.findRun(replacementId)!, created: true }
  })
  repo.schedulingChanged()
  return { ...result, patch: repo.runPatch(result.run.id) }
}

function reexecutionDispatchGuard(repo: ConversationRepositoryHost, runId: string) {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The replacement execution is unavailable.')
  const session = repo.database.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()!
  const task = repo.collaboration(run.sessionId)
  return reexecutionDispatchGuardSchema.parse({
    version: 1,
    settingsRevision: session.settingsRevision,
    queueRevision: session.queueRevision,
    receivedInputId: repo.receivedCollaborationInput(run.sessionId)?.id ?? null,
    taskFingerprint: task
      ? scheduling.fingerprint({
          id: task.id,
          revision: task.revision,
          inputSequence: task.inputSequence,
          runId: task.runId,
          status: task.status,
          automation: task.automation,
          pauseReason: task.pauseReason,
        })
      : null,
  })
}

/** Final native-write fence; no await can separate this validation from the native producer. */
export function canDispatchReexecution(repo: ConversationRepositoryHost, runId: string): boolean {
  try {
    const run = repo.findRun(runId)
    const row = repo.database.select().from(agentRuns).where(eq(agentRuns.id, runId)).get()
    const operation = row?.reexecutionOperationId
      ? repo.database
          .select()
          .from(runReexecutionOperations)
          .where(eq(runReexecutionOperations.id, row.reexecutionOperationId))
          .get()
      : undefined
    const saved = operation && executionInput(repo, operation.originalRunId)
    const binding = run && repo.nativeContext(run.sessionId, run.agentId)
    if (
      !run ||
      !['starting', 'running'].includes(run.status) ||
      !row ||
      row.automaticRecoveryRevoked ||
      !operation ||
      !operation.dispatchGuardJson ||
      !saved?.proof ||
      operation.replacementRunId !== runId ||
      !['reserved', 'possibly_sent'].includes(operation.result) ||
      saved.row.utilityEpoch !== repo.schedulingRecoveryEpoch ||
      saved.row.configurationGeneration !== repo.schedulingConfigurationGeneration() ||
      !repo.schedulingSettings().enabled ||
      !repo.ownsNativeControl(runId) ||
      !binding ||
      binding.permissionRequests?.length ||
      binding.nativeSessionId !== saved.proof.nativeSessionId ||
      binding.bindingGeneration !== saved.proof.bindingGeneration ||
      binding.executorId !== saved.proof.executorId ||
      (run.executorId !== undefined && run.executorId !== saved.proof.executorId) ||
      repo
        .nativeContexts(run.sessionId)
        .some(
          (other) => other.agentId !== run.agentId && other.continuationState === 'waiting_user',
        )
    )
      return false
    const guard = reexecutionDispatchGuardSchema.parse(JSON.parse(operation.dispatchGuardJson))
    if (
      guard.receivedInputId !== null ||
      !isDeepStrictEqual(guard, reexecutionDispatchGuard(repo, runId))
    )
      return false
    assertSessionAvailable(repo.database, run.sessionId)
    repo.assertRelayDecisionResolved(run.sessionId)
    repo.assertWorkflowDispatch(runId)
    return true
  } catch {
    return false
  }
}
