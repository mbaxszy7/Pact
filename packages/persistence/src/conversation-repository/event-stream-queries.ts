import { and, desc, eq, getTableColumns, inArray, isNull, max, ne, or, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setImmediate as yieldImmediate } from 'node:timers/promises'

import {
  CONVERSATION_PATCH_ACTIVITY_ITEMS,
  CONVERSATION_PATCH_TEXT_BYTES,
  CONVERSATION_STREAM_BATCH_BYTES,
  CONVERSATION_STREAM_BATCH_ITEMS,
  conversationStreamDeltaKey,
  isLeadProgressEligible,
  LEAD_ROLE_ID,
  type AgentRun,
  type ConversationActivityChange,
  type ConversationMessageChange,
  type ConversationPatch,
  type NativeBackgroundReport,
  type NativeRecoveredOutput,
  type NormalizedAgentEvent,
  type RunFailureKind,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  detachMessageDocumentTx,
  latestOutputCut,
  outputHasBodySql,
  resolveSteerSegmentContent,
  sealMessageSegmentBody,
  sealOutputCut,
  segmentMetadata,
  sliceVerifiedPostSteerBytes,
  syncOutputCutAfterWrite,
  verifyFrozenPrefixBytes,
} from '../conversation-output-snapshots.js'
import { refreshNativeSessionMetadata } from '../native-presence-metadata.js'
import {
  agentEventJournal,
  agentRunActivities,
  agentRunActivityChunks,
  agentRuns,
  anchoredComments,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessageChunks,
  conversationMessages,
  conversationOutputSnapshots,
  nativeAgentContexts,
  sessionForkOperations,
  sessions,
} from '../schema/index.js'
import {
  deleteMessageSearchDocTx,
  syncMessageSearchDocTx,
  syncSessionSearchDocTx,
} from '../search-index-mutations.js'
import { supersedePendingLeadHandoffProposalsTx } from '../session-control-queries.js'
import {
  allocateSessionMessageSequence,
  preserveMessagesBeforeCutoffMutation,
} from '../side-chat-persistence.js'
import {
  backgroundReportId,
  clearStaleDelegationResumeFailuresTx,
  validBodyText,
} from './helpers.js'
import { deliveryBatchId } from './result-delivery.js'
import {
  hasCommittedStop,
  hasCommittedUserStop,
  hasOutputUnavailable,
  recordSystemMessage,
  recoverInterruptedRuns,
  restorePreDispatchContext,
  settleKnownNativeEnding,
} from './run-lifecycle-recovery-queries.js'
import {
  materializeRun,
  materializeStream,
  messageText,
  planAppend,
  writeTail,
} from './stream-chunks.js'
import { hasActivePeer, ownsParallelRun } from './task-control-queries.js'
export {
  hasCommittedStop,
  hasCommittedUserStop,
  hasOutputUnavailable,
  recordSystemMessage,
  recoverInterruptedRuns,
  restorePreDispatchContext,
  settleKnownNativeEnding,
}
import {
  activeRunStatuses,
  BODY_PART_UNITS,
  RunOperationConflictError,
  type BackgroundReportIdentity,
  type CompleteAnswerMetadata,
  type EventChanges,
  type SealedBodyFact,
  type StreamDeltaEvent,
} from './types.js'

export function applyEvent(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  event: NormalizedAgentEvent,
): ConversationPatch {
  return commitEvents(repo, sessionId, runId, [event])
}

/** Seal a complete authority snapshot before replacing a saved partial body. */
export async function completeAnswer(
  repo: ConversationRepositoryHost,
  runId: string,
  metadata: CompleteAnswerMetadata,
  source: (physicalSignal: AbortSignal) => AsyncIterable<string>,
  signal: AbortSignal,
  options: { archive?: boolean; bodyState?: 'complete' | 'incomplete' } = {},
): Promise<ConversationPatch> {
  signal.throwIfAborted()
  const run = repo.findRun(runId)
  if (
    !run ||
    metadata.agentId !== run.agentId ||
    (run.nativeTurnId && run.nativeTurnId !== metadata.turnId)
  )
    throw new RunOperationConflictError('This complete answer has no matching Run owner.')
  return sealAnswerBody(repo, run, randomUUID(), metadata.outputId, source, signal, (body) =>
    commitEvents(
      repo,
      run.sessionId,
      runId,
      [{ ...metadata, text: '' }],
      options.archive ?? false,
      options.bodyState,
      body,
    ),
  )
}

const inFlightBackgroundReports = new WeakMap<
  ConversationRepositoryHost,
  Map<string, { digest: string; promise: Promise<ConversationPatch | undefined> }>
>()

export async function recordBackgroundReport(
  repo: ConversationRepositoryHost,
  report: NativeBackgroundReport,
  source: (physicalSignal: AbortSignal) => AsyncIterable<string>,
  signal: AbortSignal,
): Promise<ConversationPatch | undefined> {
  signal.throwIfAborted()
  const run = backgroundReportRun(repo, report)
  const id = backgroundReportId(report)
  const digest = createHash('sha256').update(report.text).digest('hex')
  let inFlight = inFlightBackgroundReports.get(repo)
  const active = inFlight?.get(id)
  if (active) {
    if (active.digest !== digest) {
      throw new RunOperationConflictError('A background update repeated with a different source.')
    }
    return active.promise
  }
  const previous = repo.database
    .select({
      hash: conversationBodyInputs.hash,
      committed: conversationBodyInputs.committedMessageId,
      clientMessageId: conversationBodyInputs.clientMessageId,
    })
    .from(conversationBodyInputs)
    .where(eq(conversationBodyInputs.id, id))
    .get()
  if (previous) {
    if (
      previous.committed !== id ||
      previous.hash !== digest ||
      previous.clientMessageId !== `${report.nativeMessageId}:${id}`
    )
      throw new RunOperationConflictError('A background update repeated with a different source.')
    return undefined
  }
  // A prior complete or unavailable admission is already durable. Never re-seal a replay
  // after its uncommitted body was discarded on cancellation or cold startup.
  const existingMessage = repo.database
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, id))
    .get()
  if (existingMessage) return undefined
  if (!inFlight) {
    inFlight = new Map()
    inFlightBackgroundReports.set(repo, inFlight)
  }
  const sealing = (async (): Promise<ConversationPatch | undefined> => {
    commitBackgroundReport(repo, report, id, undefined, 'pending')
    return sealAnswerBody(repo, run, id, report.nativeMessageId, source, signal, (body) => {
      if (body.sha256 !== digest)
        throw new RunOperationConflictError('The complete background update source changed.')
      return commitBackgroundReport(repo, report, id, body)
    })
  })()
  inFlight.set(id, { digest, promise: sealing })
  try {
    return await sealing
  } finally {
    if (inFlight.get(id)?.promise === sealing) {
      inFlight.delete(id)
    }
  }
}

export function recordBackgroundReportUnavailable(
  repo: ConversationRepositoryHost,
  report: BackgroundReportIdentity,
): ConversationPatch | undefined {
  return commitBackgroundReport(repo, report, backgroundReportId(report))
}

function backgroundReportRun(
  repo: ConversationRepositoryHost,
  report: BackgroundReportIdentity,
): AgentRun {
  const run = repo.findRun(report.runId)
  if (
    !run ||
    run.forkSourceRunId ||
    run.agentId !== report.agentId ||
    run.dispatchPhase !== 'ended' ||
    run.nativeOutcome !== 'completed' ||
    run.nativeSessionId !== report.nativeSessionId ||
    run.nativeTurnId !== report.nativeTurnId ||
    run.bindingGeneration !== report.bindingGeneration ||
    run.executorId !== report.executorId
  )
    throw new RunOperationConflictError(
      'The background update has no matching completed native owner.',
    )
  return run
}

function commitBackgroundReport(
  repo: ConversationRepositoryHost,
  report: BackgroundReportIdentity,
  id: string,
  body?: SealedBodyFact,
  phase: 'pending' | 'unavailable' = 'unavailable',
): ConversationPatch | undefined {
  return repo.database.transaction((transaction) => {
    const run = backgroundReportRun(repo, report)
    const isColdRun = run.rolePersistence === 'ephemeral_cold'
    const runRoleId = run.roleId ?? LEAD_ROLE_ID
    const binding = isColdRun
      ? undefined
      : repo.nativeContext(run.sessionId, run.agentId, runRoleId)
    const visible =
      repo.ownsBackgroundControl(run.id) &&
      (isColdRun ||
        (binding?.nativeSessionId === report.nativeSessionId &&
          binding.executorId === report.executorId)) &&
      repo.sourceQueries.session().get({ sessionId: run.sessionId })?.status !== 'archived'
    const previous = transaction
      .select({
        state: conversationMessages.state,
        visible: conversationMessages.isVisible,
        revision: conversationMessages.contentRevision,
      })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, id))
      .get()
    if (
      previous &&
      (previous.state === 'complete' || (!body && (phase === 'pending' || previous.revision > 0)))
    )
      return undefined
    const current = visible && (previous?.visible ?? true)

    const content = body
      ? sql<string>`(SELECT group_concat(text, '') FROM (SELECT text FROM conversation_body_parts WHERE input_id=${body.inputId} ORDER BY offset))`
      : ''
    const now = new Date().toISOString()
    const state = body ? 'complete' : 'incomplete'
    if (previous) {
      preserveMessagesBeforeCutoffMutation(transaction, [id])
      transaction
        .update(conversationMessages)
        .set({
          state,
          content,
          contentBytes: body?.bytes ?? 0,
          contentChars: body?.chars ?? 0,
          updatedAt: now,
          isVisible: current,
          contentRevision: sql`${conversationMessages.contentRevision} + 1`,
        })
        .where(eq(conversationMessages.id, id))
        .run()
    } else {
      const messageSequence = allocateSessionMessageSequence(transaction, run.sessionId)
      transaction
        .insert(conversationMessages)
        .values({
          id,
          sessionId: run.sessionId,
          sourceMessageId: run.userMessageId,
          role: 'assistant',
          agentId: report.agentId,
          roleId: runRoleId,
          roleSlug: run.roleSlug ?? null,
          roleDisplayName: run.roleDisplayName ?? null,
          roleCapability: run.roleCapability ?? 'write',
          rolePersistence: run.rolePersistence ?? 'persistent',
          contextMode: run.contextMode,
          delegationId: run.delegationId ?? null,
          fanoutBatchId: run.fanoutBatchId ?? null,
          isVisible: current,
          state,
          content,
          contentBytes: body?.bytes ?? 0,
          contentChars: body?.chars ?? 0,
          contentRevision: !body && phase === 'unavailable' ? 1 : 0,
          sequence: messageSequence,
          createdAt: now,
          updatedAt: now,
        })
        .run()
    }
    syncMessageSearchDocTx(transaction, id)
    if (body)
      transaction
        .update(conversationBodyInputs)
        .set({ committedMessageId: id })
        .where(eq(conversationBodyInputs.id, body.inputId))
        .run()
    appendAgentEvent(transaction, {
      sessionId: run.sessionId,
      runId: run.id,
      eventType: body ? 'background.report' : `background.report_${phase}`,
      payload: JSON.stringify({
        frameId: report.frameId,
        nativeMessageId: report.nativeMessageId,
        executorId: report.executorId,
        bindingGeneration: report.bindingGeneration,
        messageId: id,
        ...(body ? { source: body } : {}),
      }),
      createdAt: now,
    })
    if (!current || (!body && phase === 'pending')) return undefined
    transaction.update(sessions).set({ updatedAt: now }).where(eq(sessions.id, run.sessionId)).run()
    refreshNativeSessionMetadata(transaction, run.sessionId)
    return repo.createPatch(run.sessionId, {
      messages: [repo.messageChange(id, 'replace')],
    })
  })
}

async function sealAnswerBody<T>(
  repo: ConversationRepositoryHost,
  run: AgentRun,
  inputId: string,
  outputId: string,
  source: (physicalSignal: AbortSignal) => AsyncIterable<string>,
  signal: AbortSignal,
  commit: (body: SealedBodyFact) => T,
): Promise<T> {
  const runId = run.id
  const ownerKey = `answer:${runId}`
  repo.sweepConversationInputs()
  const now = new Date().toISOString()
  const expiresAt = performance.now() + 10_000
  repo.database.transaction(() => {
    repo.bodyCapacity(ownerKey, 0, true)
    repo.database
      .insert(conversationBodyInputs)
      .values({
        id: inputId,
        sessionId: run.sessionId,
        clientMessageId: `${outputId}:${inputId}`,
        ownerKey,
        purpose: 'answer',
        sourceRunId: runId,
        createdAt: now,
        updatedAt: now,
      })
      .run()
  })
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), Math.max(1, expiresAt - performance.now()))
  const observed = AbortSignal.any([signal, deadline.signal])
  const check = (): void => {
    if (performance.now() >= expiresAt) deadline.abort()
    observed.throwIfAborted()
  }
  const digest = createHash('sha256')
  const batch: (typeof conversationBodyParts.$inferInsert)[] = []
  let bytes = 0,
    chars = 0,
    parts = 0,
    pendingBytes = 0
  const flush = () => {
    check()
    repo.database.transaction((tx) => {
      const row = repo.bodyInput(inputId, run.sessionId, ownerKey)
      if (
        row.sealed ||
        row.sourceRunId !== runId ||
        row.chars !== batch[0]?.offset ||
        row.bytes !== bytes - pendingBytes ||
        row.parts !== parts - batch.length
      )
        throw new RunOperationConflictError('Complete answer candidate changed.')
      tx.insert(conversationBodyParts).values(batch).run()
      tx.update(conversationBodyInputs)
        .set({ bytes, chars, parts, updatedAt: new Date().toISOString() })
        .where(eq(conversationBodyInputs.id, inputId))
        .run()
      check()
    })
    batch.length = 0
    pendingBytes = 0
    return yieldImmediate(undefined, { signal: observed })
  }
  let iterator: AsyncIterator<string> | undefined
  try {
    // This seam accepts only controlled, cooperative snapshot sources. It does not
    // admit arbitrary external readers whose next/return cannot respond to abort.
    iterator = source(observed)[Symbol.asyncIterator]()
    for (;;) {
      check()
      // oxlint-disable-next-line no-await-in-loop -- This candidate has one physical source read in flight.
      const next = await iterator.next()
      check()
      if (next.done) break
      const text = next.value
      if (typeof text !== 'string' || text.length > 64 * 1024 || !validBodyText(text))
        throw new RunOperationConflictError(
          'Complete answer source must provide bounded Unicode segments.',
        )
      for (let offset = 0; offset < text.length;) {
        let end = Math.min(text.length, offset + BODY_PART_UNITS)
        if (
          end < text.length &&
          text.charCodeAt(end - 1) >= 0xd800 &&
          text.charCodeAt(end - 1) <= 0xdbff
        )
          end--
        const part = text.slice(offset, end)
        check()
        const size = Buffer.byteLength(part)
        if (batch.length === 32 || pendingBytes + size > 256 * 1024) {
          // oxlint-disable-next-line no-await-in-loop -- Yield between committed batches.
          await flush()
        }
        digest.update(part)
        bytes += size
        pendingBytes += size
        batch.push({ inputId, offset: chars, text: part, endBytes: bytes })
        chars += part.length
        parts++
        offset = end
      }
    }
    if (batch.length) await flush()
    check()
    const sha256 = digest.digest('hex')
    repo.database.transaction((tx) => {
      const row = repo.bodyInput(inputId, run.sessionId, ownerKey)
      if (
        row.sealed ||
        row.sourceRunId !== runId ||
        row.chars !== chars ||
        row.bytes !== bytes ||
        row.parts !== parts
      )
        throw new RunOperationConflictError('Complete answer candidate changed.')
      tx.update(conversationBodyInputs)
        .set({ sealed: true, hash: sha256, updatedAt: new Date().toISOString() })
        .where(eq(conversationBodyInputs.id, inputId))
        .run()
    })
    check()
    return commit({ version: 1, inputId, sha256, bytes, chars })
  } finally {
    deadline.abort()
    try {
      // A logical cancellation cannot release the candidate before its source closes.
      await iterator?.return?.()
    } finally {
      clearTimeout(timer)
      // Committed versions are durable Journal sources; only abandoned candidates can be removed.
      repo.database
        .delete(conversationBodyInputs)
        .where(
          and(
            eq(conversationBodyInputs.id, inputId),
            isNull(conversationBodyInputs.committedMessageId),
            isNull(conversationBodyInputs.pendingReceiptId),
          ),
        )
        .run()
    }
  }
}

export function applyArchivedEvent(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  event: NormalizedAgentEvent,
): ConversationPatch {
  return commitEvents(repo, sessionId, runId, [event], true)
}

function prepareNativeOutput(
  repo: ConversationRepositoryHost,
  runId: string,
  output: NativeRecoveredOutput,
): { run: AgentRun } | { patch: ConversationPatch } {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('Native output has no recorded Run owner.')
  if (!run.nativeTurnId) {
    repo.nativeFact(runId, 'native.unbound_output_not_projected', {
      outputId: output.outputId,
      hash: createHash('sha256').update(output.text).digest('hex'),
      reason: 'No native Turn identity was confirmed for this output.',
    })
    return { patch: repo.runPatch(runId) }
  }
  // A complete archived version is durable evidence, not proof of UI delivery.
  // Preserve every accepted visible answer, including one before a newer archive.
  const acceptedComplete = repo.hasCompleteResponse(runId)
  const latestCut = !acceptedComplete ? latestOutputCut(repo.database, runId) : undefined
  const mayProject = !acceptedComplete && repo.mayProjectNativeBody(run)
  const previous = !acceptedComplete
    ? repo.database
        .select({
          content: messageText,
          state: conversationMessages.state,
          isVisible: conversationMessages.isVisible,
        })
        .from(conversationMessages)
        .where(
          latestCut
            ? mayProject
              ? latestCut.sourceMessageId
                ? eq(conversationMessages.id, latestCut.sourceMessageId)
                : sql`0 = 1`
              : and(
                  eq(conversationMessages.runId, runId),
                  eq(conversationMessages.replyToMessageId, latestCut.afterMessageId),
                  eq(conversationMessages.role, 'assistant'),
                  eq(conversationMessages.isVisible, false),
                )
            : and(
                eq(conversationMessages.runId, runId),
                eq(conversationMessages.role, 'assistant'),
              ),
        )
        .orderBy(desc(conversationMessages.sequence))
        .limit(1)
        .get()
    : undefined
  const cutPrefixBytes = latestCut && latestCut.prefixChars > 0 ? latestCut.prefixChars : 0
  const rawOutputBuf =
    latestCut && cutPrefixBytes > 0 ? Buffer.from(output.text, 'utf8') : undefined
  const frozenPrefixMatched =
    !latestCut ||
    cutPrefixBytes <= 0 ||
    Boolean(
      rawOutputBuf &&
      rawOutputBuf.byteLength >= cutPrefixBytes &&
      verifyFrozenPrefixBytes(repo.database, latestCut, (s, n) => rawOutputBuf.subarray(s, s + n)),
    )
  const partialShortOfFrozenPrefix =
    Boolean(latestCut && cutPrefixBytes > 0 && output.completeness === 'partial') &&
    (!frozenPrefixMatched || (rawOutputBuf?.byteLength ?? 0) <= cutPrefixBytes)
  const projectedPartialText =
    latestCut && output.completeness === 'partial' && cutPrefixBytes > 0
      ? sliceVerifiedPostSteerBytes(output.text, cutPrefixBytes)
      : output.text
  const projectedArchiveText =
    latestCut && cutPrefixBytes > 0
      ? sliceVerifiedPostSteerBytes(output.text, cutPrefixBytes)
      : output.text
  const repeatedHidden =
    frozenPrefixMatched &&
    previous?.isVisible === false &&
    previous.content === projectedArchiveText &&
    previous.state === (output.completeness === 'complete' ? 'complete' : 'incomplete') &&
    !mayProject
  if (
    acceptedComplete ||
    repeatedHidden ||
    partialShortOfFrozenPrefix ||
    (previous &&
      output.completeness === 'partial' &&
      !projectedPartialText.startsWith(previous.content))
  ) {
    repo.nativeFact(runId, 'native.recovered_output_not_projected', {
      outputId: output.outputId,
      completeness: output.completeness,
      hash: createHash('sha256').update(output.text).digest('hex'),
      reason: acceptedComplete
        ? 'The accepted completed answer was preserved.'
        : repeatedHidden
          ? 'This hidden recovered version was already recorded.'
          : 'Partial readback cannot replace the saved answer.',
    })
    return { patch: repo.runPatch(runId) }
  }
  return { run }
}

export function recordNativeOutput(
  repo: ConversationRepositoryHost,
  runId: string,
  output: NativeRecoveredOutput,
): ConversationPatch {
  const prepared = prepareNativeOutput(repo, runId, output)
  if ('patch' in prepared) return prepared.patch
  const { run } = prepared
  return commitEvents(
    repo,
    run.sessionId,
    runId,
    [
      {
        agentId: run.agentId,
        type: 'text.completed',
        turnId: run.nativeTurnId!,
        outputId: output.outputId,
        text: output.text,
        finalSegmentOffset: output.finalSegmentOffset,
      },
    ],
    true,
    output.completeness === 'complete' ? 'complete' : 'incomplete',
  )
}

export async function recordNativeOutputComplete(
  repo: ConversationRepositoryHost,
  runId: string,
  output: NativeRecoveredOutput,
  signal: AbortSignal,
): Promise<ConversationPatch> {
  if (Buffer.byteLength(output.text) <= CONVERSATION_PATCH_TEXT_BYTES)
    return recordNativeOutput(repo, runId, output)
  const prepared = prepareNativeOutput(repo, runId, output)
  if ('patch' in prepared) return prepared.patch
  const { run } = prepared
  const source = (physicalSignal: AbortSignal): AsyncIterable<string> =>
    (async function* (): AsyncIterable<string> {
      for (let offset = 0; offset < output.text.length;) {
        let end = Math.min(output.text.length, offset + BODY_PART_UNITS)
        if (
          end < output.text.length &&
          output.text.charCodeAt(end - 1) >= 0xd800 &&
          output.text.charCodeAt(end - 1) <= 0xdbff
        )
          end--
        physicalSignal.throwIfAborted()
        yield output.text.slice(offset, end)
        offset = end
      }
    })()
  return completeAnswer(
    repo,
    runId,
    {
      agentId: run.agentId,
      type: 'text.completed',
      turnId: run.nativeTurnId!,
      outputId: output.outputId,
      finalSegmentOffset: output.finalSegmentOffset,
    },
    source,
    signal,
    { archive: true, bodyState: output.completeness === 'complete' ? 'complete' : 'incomplete' },
  )
}

export function applyArchivedBatch(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  events: readonly StreamDeltaEvent[],
): ConversationPatch {
  return commitEvents(repo, sessionId, runId, events, true)
}

export function applyStreamBatch(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  events: readonly StreamDeltaEvent[],
): ConversationPatch {
  if (events.length === 0 || events.length > CONVERSATION_STREAM_BATCH_ITEMS)
    throw new Error('Invalid stream batch size.')
  if (Buffer.byteLength(JSON.stringify(events), 'utf8') > CONVERSATION_STREAM_BATCH_BYTES)
    throw new Error('Stream batch exceeds its serialized byte limit.')
  // Buffer owns coalescing; reject ambiguous batches rather than merge twice.
  const keys = new Set<string>()
  for (const event of events) {
    const key = conversationStreamDeltaKey(event)
    if (keys.has(key)) throw new Error('Stream batch must contain coalesced keys.')
    keys.add(key)
  }
  return commitEvents(repo, sessionId, runId, events)
}

export function commitEvents(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  events: readonly NormalizedAgentEvent[],
  archive = false,
  bodyState?: 'complete' | 'incomplete',
  sealedBody?: SealedBodyFact,
): ConversationPatch {
  if (
    events.every((event) => event.type === 'session.title.updated') &&
    !repo.ownsNativeControl(runId)
  )
    archive = true
  const observation = repo.observations.get(sessionId)
  const patchesBefore = repo.patchCount
  try {
    const patch = repo.database.transaction((transaction) => {
      if (events.some((event) => event.type !== 'session.title.updated')) {
        const latest = archive ? undefined : repo.streamQueries.latest().get({ sessionId })
        const current = repo.streamQueries.current().get({ sessionId, runId })
        const ownsSession =
          archive ||
          (latest?.id === runId && current?.runPurpose !== 'delegation_synthesis') ||
          ownsParallelRun(transaction, sessionId, runId, latest?.id) ||
          Boolean(
            current?.fanoutBatchId &&
            current.turnWriteAccess === 'read_only' &&
            latest?.fanoutBatchId === current.fanoutBatchId &&
            latest.turnWriteAccess === 'read_only',
          )
        if (
          !current ||
          !ownsSession ||
          events.some((event) => event.agentId !== current.agentId) ||
          !(archive || activeRunStatuses.some((status) => status === current.status))
        )
          throw new RunOperationConflictError('This Run no longer owns the Session.')
        if (
          events.some(
            (event) =>
              'turnId' in event && current.nativeTurnId && event.turnId !== current.nativeTurnId,
          )
        )
          throw new RunOperationConflictError('This result belongs to an earlier native Turn.')
      }
      const fanoutBatchId = events.some(
        (e) => e.type === 'turn.started' || e.type === 'turn.completed',
      )
        ? deliveryBatchId(transaction, runId)
        : undefined
      const changes = events.map((event) =>
        applyEventWithinTransaction(
          repo,
          transaction,
          sessionId,
          runId,
          event,
          archive,
          bodyState,
          sealedBody,
        ),
      )
      if (!archive)
        transaction
          .update(sessions)
          .set({ updatedAt: new Date().toISOString() })
          .where(eq(sessions.id, sessionId))
          .run()
      const messageChanges: Array<NonNullable<EventChanges['message']>> = changes.flatMap(
        (change) => [
          ...(change.snapshotMessageIds ?? []).map((id) => ({ id, mode: 'metadata' as const })),
          ...(change.message ? [change.message] : []),
        ],
      )
      if (
        events.some((event) => event.type === 'turn.completed' && event.outcome !== 'completed')
      ) {
        const failedRun = transaction
          .select({ userMessageId: agentRuns.userMessageId })
          .from(agentRuns)
          .where(eq(agentRuns.id, runId))
          .get()
        if (failedRun)
          messageChanges.push({ id: failedRun.userMessageId, mode: 'metadata' as const })
      }
      const uniqueMessages = new Map<string, (typeof messageChanges)[number]>()
      for (const change of messageChanges) {
        const previous = uniqueMessages.get(change.id)
        uniqueMessages.set(change.id, previous?.mode === 'replace' ? previous : change)
      }
      const messages = [...uniqueMessages.values()]
        .filter((change) => Boolean(repo.streamQueries.visible().get({ id: change.id })?.visible))
        .map((change) =>
          repo.messageChange(change.id, change.mode, change.text, change.previousRevision),
        )
      const activityChanges = changes.flatMap((change) =>
        change.activity ? [change.activity] : [],
      )
      const activities = activityChanges
        .slice(0, CONVERSATION_PATCH_ACTIVITY_ITEMS)
        .map((change) =>
          repo.activityChange(change.id, change.mode, change.detail, change.previousRevision),
        )
      if (
        events.some((event) =>
          ['session.started', 'turn.started', 'turn.completed', 'text.completed'].includes(
            event.type,
          ),
        )
      )
        refreshNativeSessionMetadata(transaction, sessionId)
      const run = repo.findRun(runId)
      const supersededHandoffRuns = [
        ...new Set(changes.flatMap((change) => change.supersededHandoffRunIds ?? [])),
      ]
        .filter((id) => id !== run?.id)
        .map((id) => repo.findRun(id))
        .filter((entry): entry is AgentRun => Boolean(entry))
      const patchRuns = [...(run ? [run] : []), ...supersededHandoffRuns]
      const removedMessageIds = changes.flatMap((change) => change.removedMessageIds ?? [])
      const activityStates = changes.flatMap((change) => change.activityStates)
      const streamDeltaOnly =
        !archive &&
        events.length > 0 &&
        events.every(
          (event) => event.type === 'text.delta' || event.type === 'reasoning.summary.delta',
        ) &&
        messages.length === uniqueMessages.size &&
        messages.length + activities.length === events.length &&
        removedMessageIds.length === 0 &&
        activities.length === activityChanges.length &&
        activities.every((change) => change.mode === 'append') &&
        activityStates.length === 0 &&
        supersededHandoffRuns.length === 0 &&
        messages.every((change) => change.mode === 'append')
      return repo.createPatch(sessionId, {
        fanoutBatchId,
        messages,
        removedMessageIds,
        activities,
        ...(patchRuns.length > 0 ? { runs: patchRuns } : {}),
        activityStates,
        ...(streamDeltaOnly ? { streamDeltaOnly: true } : {}),
        ...(activityChanges.length > activities.length
          ? { resync: { messages: false, drafts: false, activityRunIds: [runId] } }
          : {}),
      })
    })
    repo.eventTransactionCount += 1
    return patch
  } catch (error) {
    // Projection validation and writes are atomic; no Patch escapes before COMMIT.
    if (observation) repo.observations.set(sessionId, observation)
    else repo.observations.delete(sessionId)
    repo.patchCount = patchesBefore
    throw error
  }
}

function applyEventWithinTransaction(
  repo: ConversationRepositoryHost,
  transaction: PactDrizzleDatabase,
  sessionId: string,
  runId: string,
  event: NormalizedAgentEvent,
  archive = false,
  bodyState?: 'complete' | 'incomplete',
  sealedBody?: SealedBodyFact,
): EventChanges {
  const now = new Date().toISOString()
  const removedMessageIds: string[] = []
  let supersededHandoffRunIds: string[] = []
  let messageChange:
    | {
        id: string
        mode: ConversationMessageChange['mode']
        text?: string
        previousRevision?: number
      }
    | undefined
  const snapshotMessageIds: string[] = []
  let activityChange:
    | {
        id: string
        mode: ConversationActivityChange['mode']
        detail?: string
        previousRevision?: number
      }
    | undefined
  const activityStates: ConversationPatch['activityStates'] = []

  let eventSequence: number | undefined
  if (
    !sealedBody &&
    event.type !== 'text.delta' &&
    event.type !== 'reasoning.summary.delta' &&
    event.type !== 'run.steps.updated'
  ) {
    eventSequence = repo.streamQueries.append({
      sessionId,
      runId,
      eventType: event.type,
      payload: JSON.stringify(event),
      createdAt: now,
    })
  }

  if (event.type === 'session.started') {
    const run = repo.findRun(runId)
    if (!run) throw new RunOperationConflictError('The native Run is unavailable.')
    if (run.nativeSessionId && run.nativeSessionId !== event.nativeSessionId)
      throw new RunOperationConflictError('Native startup acknowledged a different Run binding.')
    if (archive || run.rolePersistence === 'ephemeral_cold') {
      transaction
        .update(agentRuns)
        .set({
          nativeSessionId: event.nativeSessionId,
          ...(archive ? {} : { status: 'running', updatedAt: now }),
        })
        .where(eq(agentRuns.id, runId))
        .run()
      return { activityStates, removedMessageIds }
    }
    const roleId = run.roleId ?? LEAD_ROLE_ID
    const priorContext = transaction
      .select({
        nativeSessionId: nativeAgentContexts.nativeSessionId,
        bindingGeneration: nativeAgentContexts.bindingGeneration,
        rebuildMessageCount: nativeAgentContexts.rebuildMessageCount,
        rebuiltThroughSequence: nativeAgentContexts.rebuiltThroughSequence,
        deliveredCutoffIdsJson: nativeAgentContexts.deliveredCutoffIdsJson,
        deliveredInstructionsSha256: nativeAgentContexts.deliveredInstructionsSha256,
        workspaceSyncJournalSeq: nativeAgentContexts.workspaceSyncJournalSeq,
      })
      .from(nativeAgentContexts)
      .where(
        and(eq(nativeAgentContexts.sessionId, sessionId), eq(nativeAgentContexts.roleId, roleId)),
      )
      .get()
    const sameNativeContext = priorContext?.nativeSessionId === event.nativeSessionId
    const freshPostSwitchContext =
      priorContext?.nativeSessionId === null &&
      priorContext.bindingGeneration === (run.bindingGeneration ?? 1)
    if (
      priorContext &&
      ((!sameNativeContext && !freshPostSwitchContext) ||
        priorContext.bindingGeneration !== run.bindingGeneration)
    )
      throw new RunOperationConflictError(
        'The native binding changed before startup acknowledgement.',
      )
    transaction
      .insert(nativeAgentContexts)
      .values({
        sessionId,
        roleId,
        agentId: event.agentId,
        nativeSessionId: event.nativeSessionId,
        bindingGeneration: run.bindingGeneration ?? 1,
        executorId: run.executorId ?? null,
        continuationState: 'responding',
        state: 'active',
        lastRunId: runId,
        recoveryReason: null,
        recoveryAction: null,
        recoveryFailureKind: null,
        recoveryFailureMessage: null,
        deliveredCutoffIdsJson: null,
        deliveredInstructionsSha256: null,
        workspaceSyncJournalSeq: -1,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [nativeAgentContexts.sessionId, nativeAgentContexts.roleId],
        set: {
          agentId: event.agentId,
          nativeSessionId: event.nativeSessionId,
          bindingGeneration: run.bindingGeneration ?? 1,
          executorId: run.executorId ?? null,
          continuationState: 'responding',
          state: 'active',
          lastRunId: runId,
          recoveryReason: null,
          recoveryAction: null,
          recoveryFailureKind: null,
          recoveryFailureMessage: null,
          rebuildMessageCount: sameNativeContext ? priorContext.rebuildMessageCount : null,
          rebuiltThroughSequence: sameNativeContext ? priorContext.rebuiltThroughSequence : null,
          deliveredCutoffIdsJson: sameNativeContext ? priorContext.deliveredCutoffIdsJson : null,
          deliveredInstructionsSha256: sameNativeContext
            ? priorContext.deliveredInstructionsSha256
            : null,
          workspaceSyncJournalSeq: sameNativeContext ? priorContext.workspaceSyncJournalSeq : -1,
          updatedAt: now,
        },
      })
      .run()
    transaction
      .update(agentRuns)
      .set({ nativeSessionId: event.nativeSessionId, status: 'running', updatedAt: now })
      .where(eq(agentRuns.id, runId))
      .run()
  } else if (event.type === 'run.speed.resolved') {
    transaction
      .update(agentRuns)
      .set({
        ...(event.speed ? { observedSpeed: event.speed } : {}),
        speedDetail: event.detail ?? null,
        updatedAt: now,
      })
      .where(eq(agentRuns.id, runId))
      .run()
  } else if (event.type === 'run.model.resolved') {
    transaction
      .update(agentRuns)
      .set({
        model: event.model,
        ...(event.effort !== undefined ? { effort: event.effort } : {}),
        updatedAt: now,
      })
      .where(eq(agentRuns.id, runId))
      .run()
  } else if (event.type === 'run.usage.updated') {
    const u = event.usage
    const updates: Partial<typeof agentRuns.$inferInsert> = { updatedAt: now }
    if (u.inputTokens !== undefined) updates.inputTokens = u.inputTokens
    if (u.outputTokens !== undefined) updates.outputTokens = u.outputTokens
    if (u.cacheReadTokens !== undefined) updates.cacheReadTokens = u.cacheReadTokens
    if (u.cacheWriteTokens !== undefined) updates.cacheWriteTokens = u.cacheWriteTokens
    if (u.contextUsedTokens !== undefined) updates.contextUsedTokens = u.contextUsedTokens
    if (u.contextWindowTokens !== undefined) updates.contextWindowTokens = u.contextWindowTokens
    if (u.durationMs !== undefined) updates.durationMs = u.durationMs
    transaction.update(agentRuns).set(updates).where(eq(agentRuns.id, runId)).run()
  } else if (event.type === 'run.steps.updated') {
    if (archive) return { activityStates, removedMessageIds }
    const existing = transaction
      .select({
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        progressStepsJson: agentRuns.progressStepsJson,
        parentSessionId: sessions.parentSessionId,
      })
      .from(agentRuns)
      .innerJoin(sessions, eq(sessions.id, agentRuns.sessionId))
      .where(eq(agentRuns.id, runId))
      .get()
    if (
      !existing ||
      !isLeadProgressEligible({
        roleId: existing.roleId,
        delegationId: existing.delegationId,
        isSideChat: Boolean(existing.parentSessionId),
      })
    ) {
      return { activityStates, removedMessageIds }
    }
    const nextJson = event.steps.length > 0 ? JSON.stringify(event.steps) : null
    if (nextJson !== (existing.progressStepsJson ?? null)) {
      transaction
        .update(agentRuns)
        .set({ progressStepsJson: nextJson, updatedAt: now })
        .where(eq(agentRuns.id, runId))
        .run()
    }
  } else if (event.type === 'run.compaction') {
    // Transient compaction phase notification; observed in-memory by the loop circuit breaker.
  } else if (event.type === 'session.title.updated') {
    if (archive) return { activityStates, removedMessageIds }
    if (event.origin !== 'turn_result') {
      const current = transaction
        .select({ title: sessions.title, source: sessions.titleSource })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
      // A successfully reported Pact title survives failed/uncertain Native naming
      // and cold resume. Older Native-only titles retain their existing priority.
      if (
        current?.source === 'agent' &&
        transaction
          .select({ sequence: agentEventJournal.sequence })
          .from(agentEventJournal)
          .where(
            and(
              eq(agentEventJournal.sessionId, sessionId),
              sql`${agentEventJournal.eventType} = 'session.title.updated'`,
              sql`json_extract(${agentEventJournal.payload}, '$.titleAdopted') = 1`,
              sql`json_extract(${agentEventJournal.payload}, '$.title') = ${current.title}`,
            ),
          )
          .limit(1)
          .get()
      )
        return { activityStates, removedMessageIds }
    }
    const latestRunId = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .innerJoin(conversationMessages, eq(conversationMessages.id, agentRuns.userMessageId))
      .where(
        and(eq(agentRuns.sessionId, sessionId), ne(agentRuns.runPurpose, 'incremental_triage')),
      )
      .orderBy(
        desc(conversationMessages.sequence),
        desc(agentRuns.createdAt),
        desc(sql`${agentRuns}.rowid`),
      )
      .limit(1)
      .get()?.id
    if (latestRunId === runId && repo.ownsNativeControl(runId)) {
      const adopted = transaction
        .update(sessions)
        .set({ title: event.title, titleSource: 'agent', updatedAt: now })
        .where(
          and(
            eq(sessions.id, sessionId),
            ne(sessions.titleSource, 'user'),
            ...(event.origin === 'turn_result'
              ? [inArray(sessions.titleSource, ['placeholder', 'local'])]
              : []),
            // A Fork's local title is frozen inherited metadata, not the first
            // question's temporary fallback. Native readback cannot replace it.
            or(
              ne(sessions.titleSource, 'local'),
              sql`NOT EXISTS (
              SELECT 1 FROM ${sessionForkOperations}
              WHERE ${sessionForkOperations.sessionId} = ${sessions.id}
            )`,
            ),
          ),
        )
        .returning({ id: sessions.id })
        .get()
      if (adopted) syncSessionSearchDocTx(transaction, sessionId)
      if (adopted && event.origin === 'turn_result' && eventSequence !== undefined)
        transaction
          .update(agentEventJournal)
          .set({ payload: JSON.stringify({ ...event, titleAdopted: true }) })
          .where(
            and(
              eq(agentEventJournal.sessionId, sessionId),
              eq(agentEventJournal.sequence, eventSequence),
            ),
          )
          .run()
    }
  } else if (event.type === 'turn.started') {
    const startedRun = transaction
      .update(agentRuns)
      .set({
        nativeTurnId: sql`COALESCE(${agentRuns.nativeTurnId}, ${event.turnId})`,
        dispatchPhase: sql`CASE WHEN ${agentRuns.dispatchPhase} = 'ended' THEN 'ended' ELSE 'accepted' END`,
        ...(!archive
          ? {
              status: sql`CASE WHEN ${agentRuns.dispatchPhase} = 'ended' THEN ${agentRuns.status} ELSE 'running' END`,
              updatedAt: now,
            }
          : {}),
      })
      .where(eq(agentRuns.id, runId))
      .returning({ delegationId: agentRuns.delegationId })
      .get()
    if (!archive && startedRun && !startedRun.delegationId) {
      clearStaleDelegationResumeFailuresTx(transaction, sessionId, runId, now)
    }
  } else if (event.type === 'interaction.requested') {
    // Audited in agent_event_journal above; live session waiting_for_user status is owned
    // synchronously by recordContextPermissions so fast answers or early cancels cannot race.
  } else if (
    event.type === 'reasoning.summary.delta' ||
    event.type === 'reasoning.summary.completed' ||
    event.type === 'tool.started' ||
    event.type === 'tool.completed'
  ) {
    const nativeId =
      event.type === 'reasoning.summary.delta' || event.type === 'reasoning.summary.completed'
        ? event.activityId
        : event.toolCallId
    const kind =
      event.type === 'reasoning.summary.delta' || event.type === 'reasoning.summary.completed'
        ? ('reasoning' as const)
        : ('tool' as const)
    const existing = repo.streamQueries.activity().get({ runId, kind, nativeId })
    repo.streamLookups.activity.queries += 1
    repo.streamLookups.activity.returnedRows += Number(existing !== undefined)
    const title =
      event.type === 'tool.started' || event.type === 'tool.completed' ? event.title : 'Reasoning'
    const toolName =
      event.type === 'tool.started' || event.type === 'tool.completed' ? event.toolName : undefined
    const append =
      event.type === 'reasoning.summary.delta'
        ? planAppend(
            existing && existing.detailBytes > 8192 ? undefined : (existing?.detail ?? ''),
            existing?.detailBytes ?? 0,
            existing?.detailChars ?? 0,
            event.text,
          )
        : undefined
    const detail = 'text' in event ? event.text : event.detail
    const fields = append
      ? {
          ...(append.inline !== undefined ? { detail: append.inline || null } : {}),
          detailBytes: append.bytes,
          detailChars: append.chars,
        }
      : {
          detail: detail || null,
          detailBytes: Buffer.byteLength(detail ?? ''),
          detailChars: detail?.length ?? 0,
        }
    const status =
      event.type === 'reasoning.summary.completed'
        ? ('completed' as const)
        : event.type === 'tool.completed'
          ? event.outcome
          : ('running' as const)

    if (existing) {
      if (!append && existing.detailBytes > 8192)
        transaction
          .delete(agentRunActivityChunks)
          .where(eq(agentRunActivityChunks.activityId, existing.id))
          .run()
      transaction
        .update(agentRunActivities)
        .set({
          toolName: toolName ?? null,
          title,
          ...fields,
          detailRevision: existing.detailRevision + 1,
          status,
          updatedAt: now,
        })
        .where(eq(agentRunActivities.id, existing.id))
        .run()
      if (append) writeTail(transaction, 'activity', existing.id, append)
      const appending = event.type === 'reasoning.summary.delta' && status === existing.status
      activityChange = {
        id: existing.id,
        ...(appending
          ? {
              mode: 'append' as const,
              detail: event.text,
              previousRevision: existing.detailRevision,
            }
          : append?.tail
            ? { mode: 'invalidate' as const }
            : { mode: 'replace' as const, detail: append?.inline ?? detail ?? '' }),
      }
      if (status !== existing.status) {
        const owningCut = transaction
          .select({ sourceMessageId: conversationOutputSnapshots.sourceMessageId })
          .from(conversationOutputSnapshots)
          .where(
            and(
              eq(conversationOutputSnapshots.runId, runId),
              eq(conversationOutputSnapshots.ordinal, existing.segmentOrdinal),
            ),
          )
          .get()
        if (owningCut?.sourceMessageId) {
          snapshotMessageIds.push(owningCut.sourceMessageId)
        }
      }
    } else {
      const sequence =
        (transaction
          .select({ value: max(agentRunActivities.sequence) })
          .from(agentRunActivities)
          .where(eq(agentRunActivities.sessionId, sessionId))
          .get()?.value ?? -1) + 1
      const activeSegmentOrdinal = latestOutputCut(transaction, runId)?.ordinal ?? 0
      const activityId = randomUUID()
      transaction
        .insert(agentRunActivities)
        .values({
          id: activityId,
          sessionId,
          runId,
          agentId: event.agentId,
          nativeId,
          kind,
          toolName: toolName ?? null,
          title,
          ...fields,
          status,
          segmentOrdinal: activeSegmentOrdinal,
          sequence,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      if (append) writeTail(transaction, 'activity', activityId, append)
      activityChange = {
        id: activityId,
        mode: detail === undefined ? 'metadata' : 'replace',
        ...(detail === undefined ? {} : { detail }),
      }
    }
  } else if (event.type === 'text.delta' || event.type === 'text.completed') {
    const archivedRun = archive ? repo.findRun(runId) : undefined
    const mayProjectBody =
      !archive ||
      (bodyState !== undefined &&
        archivedRun !== undefined &&
        repo.mayProjectNativeBody(archivedRun))
    if (event.type === 'text.completed')
      transaction
        .update(agentRuns)
        .set({ nativeTurnId: event.turnId })
        .where(and(eq(agentRuns.id, runId), sql`${agentRuns.nativeTurnId} IS NULL`))
        .run()
    // Re-read the cut inside this transaction, after any asynchronous answer seal.
    const cut = latestOutputCut(transaction, runId)
    // Steer prefixes are UTF-8 bytes. Only an uncut, authoritative snapshot
    // shares the assembler's UTF-16 coordinates (sealed events carry empty text).
    const offset = event.type === 'text.completed' ? event.finalSegmentOffset : undefined
    const finalSegmentOffset =
      !cut &&
      bodyState !== 'incomplete' &&
      offset !== undefined &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < (sealedBody?.chars ?? event.text.length)
        ? offset
        : null
    let cutPrefixMismatch = false
    let cutSkipBytesForSealed = 0,
      cutSkipChars = 0
    if (cut && event.type === 'text.delta' && !event.text)
      return { activityStates, removedMessageIds }
    const previous =
      !cut && !sealedBody
        ? repo.streamQueries.message().get({ runId })
        : (transaction
            .select({
              ...getTableColumns(conversationMessages),
              content: sql<string>`CASE WHEN content_bytes<=8192 THEN content ELSE '' END`,
            })
            .from(conversationMessages)
            .where(
              cut
                ? mayProjectBody
                  ? cut.sourceMessageId
                    ? eq(conversationMessages.id, cut.sourceMessageId)
                    : sql`0 = 1`
                  : and(
                      eq(conversationMessages.runId, runId),
                      eq(conversationMessages.replyToMessageId, cut.afterMessageId),
                      eq(conversationMessages.role, 'assistant'),
                      eq(conversationMessages.isVisible, false),
                    )
                : and(
                    eq(conversationMessages.runId, runId),
                    eq(conversationMessages.role, 'assistant'),
                  ),
            )
            .orderBy(desc(conversationMessages.sequence))
            .limit(1)
            .get() ??
          (cut && !mayProjectBody && event.type === 'text.delta' && cut.sourceMessageId
            ? transaction
                .select({
                  ...getTableColumns(conversationMessages),
                  content: sql<string>`CASE WHEN content_bytes<=8192 THEN content ELSE '' END`,
                })
                .from(conversationMessages)
                .where(eq(conversationMessages.id, cut.sourceMessageId))
                .limit(1)
                .get()
            : undefined))
    repo.streamLookups.text.queries += 1
    repo.streamLookups.text.returnedRows += Number(previous !== undefined)

    let nextSeamChars = cut?.seamChars ?? 0
    let deltaText = event.text
    let nextContent: string | ReturnType<typeof sql<string>>
    if (cut) {
      const resolved = resolveSteerSegmentContent(transaction, cut, {
        eventType: event.type,
        text: event.text,
        previousBytes: previous?.contentBytes ?? 0,
        hasPrevious: Boolean(previous),
        sealedBodyInputId: sealedBody?.inputId,
      })
      nextSeamChars = resolved.seamChars
      if (resolved.kind === 'empty') {
        if (previous && event.type === 'text.completed')
          materializeStream(transaction, 'message', previous.id, 'item')
        if (sealedBody && event.type === 'text.completed') {
          // Retain the sealed cumulative run-level native evidence even when the post-steer suffix is empty.
          transaction
            .update(conversationBodyInputs)
            .set({ pendingReceiptId: `run-answer:${runId}` })
            .where(eq(conversationBodyInputs.id, sealedBody.inputId))
            .run()
          appendAgentEvent(transaction, {
            sessionId,
            runId,
            eventType: 'text.body.sealed',
            createdAt: now,
            payload: JSON.stringify({
              agentId: event.agentId,
              turnId: event.turnId,
              outputId: event.outputId,
              source: sealedBody,
            }),
          })
        }
        if (!mayProjectBody) {
          return { activityStates, removedMessageIds }
        }
        if (
          event.type === 'text.completed' &&
          (bodyState === undefined || bodyState === 'complete')
        ) {
          if (previous && previous.isVisible && previous.state !== 'complete') {
            preserveMessagesBeforeCutoffMutation(transaction, [previous.id])
            transaction
              .update(conversationMessages)
              .set({ isVisible: false, state: 'incomplete', updatedAt: now })
              .where(eq(conversationMessages.id, previous.id))
              .run()
            deleteMessageSearchDocTx(transaction, previous.id)
            removedMessageIds.push(previous.id)
            transaction
              .update(conversationOutputSnapshots)
              .set({ sourceMessageId: null, sourceSequence: null, hasBody: false })
              .where(
                and(
                  eq(conversationOutputSnapshots.runId, runId),
                  eq(conversationOutputSnapshots.ordinal, cut.ordinal),
                ),
              )
              .run()
          }
          // Only an authoritative complete readback (`archive && bodyState === 'complete'`) seals an
          // empty post-steer cut here; a live intermediate `item/completed` (`bodyState === undefined`)
          // may be followed by M2 or settled by live `turn.completed`.
          if (archive && bodyState === 'complete') {
            sealOutputCut(transaction, runId, cut.ordinal, now, resolved.seamChars)
          } else if (resolved.seamChars !== cut.seamChars) {
            transaction
              .update(conversationOutputSnapshots)
              .set({ seamChars: resolved.seamChars })
              .where(
                and(
                  eq(conversationOutputSnapshots.runId, runId),
                  eq(conversationOutputSnapshots.ordinal, cut.ordinal),
                ),
              )
              .run()
          }
          return { activityStates, removedMessageIds }
        }
        if (previous && bodyState) {
          preserveMessagesBeforeCutoffMutation(transaction, [previous.id])
          transaction
            .update(conversationMessages)
            .set({ state: bodyState, updatedAt: now })
            .where(eq(conversationMessages.id, previous.id))
            .run()
          if (bodyState === 'complete' || bodyState === 'incomplete') {
            syncMessageSearchDocTx(transaction, previous.id)
          }
          messageChange = { id: previous.id, mode: 'metadata' }
        }
        return { activityStates, removedMessageIds, message: messageChange }
      }
      if (resolved.kind === 'prefix_mismatch') {
        cutPrefixMismatch = true
      } else {
        cutSkipChars = resolved.skipChars ?? 0
        cutSkipBytesForSealed = (cut.prefixChars > 0 ? cut.prefixChars : 0) + resolved.seamChars
      }
      deltaText = resolved.deltaText
      nextContent = resolved.nextContent
    } else {
      nextContent = sealedBody
        ? sql<string>`(SELECT group_concat(text, '') FROM (SELECT text FROM conversation_body_parts WHERE input_id=${sealedBody.inputId} ORDER BY offset))`
        : event.text
    }

    const previousContentMatches = Boolean(
      previous &&
      event.type === 'text.completed' &&
      transaction
        .select({ same: sql<number>`${messageText} = ${nextContent}` })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, previous.id))
        .get()?.same,
    )
    const identicalHiddenSnapshot = Boolean(
      !mayProjectBody &&
      previous &&
      !previous.isVisible &&
      previousContentMatches &&
      (bodyState === undefined || previous.state === bodyState),
    )
    const anchoredSource =
      archive &&
      previous &&
      !previous.isVisible &&
      previous.state === 'streaming' &&
      transaction
        .select({ id: anchoredComments.id })
        .from(anchoredComments)
        .where(
          and(
            eq(anchoredComments.sessionId, sessionId),
            sql`json_extract(${anchoredComments.anchorJson}, '$.type') = 'message'`,
            sql`json_extract(${anchoredComments.anchorJson}, '$.messageId') = ${previous.id}`,
          ),
        )
        .limit(1)
        .get()
    // Recovery can extend a body already referenced by a Comment; preserve its source row.
    const existing =
      previous &&
      !(
        (archive && (previous.isVisible || previous.state !== 'streaming' || anchoredSource)) ||
        (event.type === 'text.completed' &&
          bodyState !== undefined &&
          (!previousContentMatches || (bodyState === 'complete' && !previous.isVisible)))
      )
        ? previous
        : undefined
    const append =
      event.type === 'text.delta'
        ? planAppend(
            previous && previous.contentBytes > 8192 ? undefined : (previous?.content ?? ''),
            previous?.contentBytes ?? 0,
            previous?.contentChars ?? 0,
            deltaText,
          )
        : undefined
    const sizes = append
      ? { contentBytes: append.bytes, contentChars: append.chars }
      : typeof nextContent === 'string'
        ? { contentBytes: Buffer.byteLength(nextContent), contentChars: nextContent.length }
        : {
            contentBytes: sealedBody!.bytes - cutSkipBytesForSealed,
            contentChars: sealedBody!.chars - cutSkipChars,
          }
    if (!append && previous && (!existing || identicalHiddenSnapshot))
      materializeStream(transaction, 'message', previous.id, 'item')
    if (identicalHiddenSnapshot && previous) {
      // Deduplicate repeated hidden-only recovery of identical text and state without mutating the visible row.
      if (finalSegmentOffset !== null && previous.finalSegmentOffset !== finalSegmentOffset) {
        transaction
          .update(conversationMessages)
          .set({ finalSegmentOffset })
          .where(eq(conversationMessages.id, previous.id))
          .run()
      }
      messageChange = { id: previous.id, mode: 'metadata' }
    } else if (existing) {
      preserveMessagesBeforeCutoffMutation(transaction, [existing.id])
      if (!append)
        transaction
          .delete(conversationMessageChunks)
          .where(eq(conversationMessageChunks.messageId, existing.id))
          .run()
      transaction
        .update(conversationMessages)
        .set({
          ...sizes,
          ...(append
            ? append.inline === undefined
              ? {}
              : { content: append.inline }
            : { content: nextContent }),
          finalSegmentOffset:
            finalSegmentOffset ??
            (previousContentMatches && !cut && bodyState !== 'incomplete'
              ? existing.finalSegmentOffset
              : null),
          contentRevision: existing.contentRevision + 1,
          state: bodyState ?? 'streaming',
          updatedAt: now,
        })
        .where(eq(conversationMessages.id, existing.id))
        .run()
      if (append) writeTail(transaction, 'message', existing.id, append)
      if (bodyState === 'complete' || bodyState === 'incomplete') {
        syncMessageSearchDocTx(transaction, existing.id)
      }
      if (event.type === 'text.completed' && !sealedBody) {
        detachMessageDocumentTx(transaction, sessionId, runId, existing.id)
      }
      if (cut && existing.isVisible) {
        syncOutputCutAfterWrite(transaction, cut, {
          messageId: existing.id,
          seamChars: nextSeamChars,
          ...(cutPrefixMismatch ? { prefixChars: -1 } : {}),
          isAppend: event.type === 'text.delta',
          mayProjectBody,
          sealedBody: Boolean(sealedBody),
          nextContent,
        })
      }
      messageChange = {
        id: existing.id,
        mode: event.type === 'text.delta' ? 'append' : 'replace',
        ...(sealedBody
          ? {}
          : {
              text:
                event.type === 'text.delta'
                  ? deltaText
                  : typeof nextContent === 'string'
                    ? nextContent
                    : event.text,
            }),
        ...(event.type === 'text.delta' ? { previousRevision: existing.contentRevision } : {}),
      }
    } else {
      const run = repo.findRun(runId)
      if (!run) throw new Error('Agent Run does not exist.')
      const runRoleId = run.roleId ?? LEAD_ROLE_ID
      const segmentReplyToId = cut ? cut.afterMessageId : run.userMessageId
      const allowCrossRunIncompleteReplacement =
        !cut && !run.delegationId && run.rolePersistence !== 'ephemeral_cold'
      const visible =
        transaction
          .select({
            id: conversationMessages.id,
            runId: conversationMessages.runId,
            state: conversationMessages.state,
            hasBody: sql<number>`length(trim(${messageText}, char(9) || char(10) || char(13) || ' ')) > 0`,
          })
          .from(conversationMessages)
          .where(
            and(
              eq(conversationMessages.runId, runId),
              eq(conversationMessages.replyToMessageId, segmentReplyToId),
              eq(conversationMessages.role, 'assistant'),
              eq(conversationMessages.isVisible, true),
            ),
          )
          .limit(1)
          .get() ??
        (allowCrossRunIncompleteReplacement
          ? transaction
              .select({
                id: conversationMessages.id,
                runId: conversationMessages.runId,
                state: conversationMessages.state,
                hasBody: sql<number>`length(trim(${messageText}, char(9) || char(10) || char(13) || ' ')) > 0`,
              })
              .from(conversationMessages)
              .where(
                and(
                  eq(conversationMessages.replyToMessageId, segmentReplyToId),
                  eq(conversationMessages.role, 'assistant'),
                  eq(conversationMessages.roleId, runRoleId),
                  eq(conversationMessages.isVisible, true),
                  inArray(conversationMessages.state, ['incomplete', 'streaming']),
                ),
              )
              .limit(1)
              .get()
          : undefined)
      const replacesRecoveredSource =
        mayProjectBody &&
        bodyState === 'complete' &&
        visible?.runId === runId &&
        repo.ownsNativeControl(runId)
      const nextIsVisible = mayProjectBody && (replacesRecoveredSource || !visible?.hasBody)
      if (
        visible &&
        ((!visible.hasBody && (!archive || (nextIsVisible && visible.runId === runId))) ||
          replacesRecoveredSource)
      ) {
        preserveMessagesBeforeCutoffMutation(transaction, [visible.id])
        if (visible.state === 'streaming')
          materializeStream(transaction, 'message', visible.id, 'item')
        transaction
          .update(conversationMessages)
          .set({
            isVisible: false,
            ...(visible.state === 'streaming'
              ? { state: 'incomplete' as const, updatedAt: now }
              : {}),
          })
          .where(eq(conversationMessages.id, visible.id))
          .run()
        deleteMessageSearchDocTx(transaction, visible.id)
        removedMessageIds.push(visible.id)
      }
      const messageSequence = allocateSessionMessageSequence(transaction, sessionId)
      const messageId = randomUUID()
      // An archived continuation owns a new row. Copy the prefix and tail without
      // hydrating the source or changing the revision referenced by a Comment.
      const copyFrom = append && previous && previous.contentBytes > 8192 ? previous.id : undefined
      transaction
        .insert(conversationMessages)
        .values({
          id: messageId,
          sessionId,
          runId,
          role: 'assistant',
          replyToMessageId: segmentReplyToId,
          isVisible: nextIsVisible,
          agentId: event.agentId,
          roleId: run.roleId ?? LEAD_ROLE_ID,
          roleSlug: run.roleSlug ?? null,
          roleDisplayName: run.roleDisplayName ?? null,
          roleCapability: run.roleCapability ?? 'write',
          rolePersistence: run.rolePersistence ?? 'persistent',
          contextMode: run.contextMode,
          delegationId: run.delegationId ?? null,
          fanoutBatchId: run.fanoutBatchId ?? null,
          ...sizes,
          content: copyFrom
            ? sql<string>`(SELECT content FROM conversation_messages WHERE id=${copyFrom})`
            : (append?.inline ?? nextContent),
          finalSegmentOffset,
          state: bodyState ?? 'streaming',
          sequence: messageSequence,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      if (copyFrom)
        transaction.run(sql`INSERT INTO conversation_message_chunks(message_id,offset,end_bytes,text)
          SELECT ${messageId},offset,end_bytes,text FROM conversation_message_chunks WHERE message_id=${copyFrom}`)
      if (append) writeTail(transaction, 'message', messageId, append)
      if (bodyState === 'complete' || bodyState === 'incomplete') {
        syncMessageSearchDocTx(transaction, messageId)
      }
      if (cut && nextIsVisible) {
        syncOutputCutAfterWrite(transaction, cut, {
          messageId,
          messageSequence,
          seamChars: nextSeamChars,
          ...(cutPrefixMismatch ? { prefixChars: -1 } : {}),
          isAppend: event.type === 'text.delta',
          mayProjectBody,
          sealedBody: Boolean(sealedBody),
          nextContent,
        })
      }
      messageChange = {
        id: messageId,
        mode: 'replace',
        ...(append && previous
          ? append.tail === '' && append.inline !== undefined
            ? { text: append.inline }
            : {}
          : sealedBody
            ? {}
            : { text: typeof nextContent === 'string' ? nextContent : deltaText }),
      }
    }
    if (sealedBody && event.type === 'text.completed' && messageChange) {
      if (cutSkipBytesForSealed > 0) {
        // Protect the full cumulative sealed body from sealAnswerBody/startup cleanup as durable
        // Journal native evidence while sealing a separate message-scoped document for M2.
        transaction
          .update(conversationBodyInputs)
          .set({ pendingReceiptId: `run-answer:${runId}` })
          .where(eq(conversationBodyInputs.id, sealedBody.inputId))
          .run()
        const segRow = transaction
          .select({ content: conversationMessages.content })
          .from(conversationMessages)
          .where(eq(conversationMessages.id, messageChange.id))
          .get()
        if (segRow) {
          sealMessageSegmentBody(transaction, {
            sessionId,
            runId,
            messageId: messageChange.id,
            content: segRow.content,
            now,
          })
        }
      } else {
        transaction
          .update(conversationBodyInputs)
          .set({ committedMessageId: messageChange.id })
          .where(eq(conversationBodyInputs.id, sealedBody.inputId))
          .run()
      }
      const version = transaction
        .select({ revision: conversationMessages.contentRevision })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, messageChange.id))
        .get()!
      appendAgentEvent(transaction, {
        sessionId,
        runId,
        eventType: 'text.body.sealed',
        createdAt: now,
        payload: JSON.stringify({
          agentId: event.agentId,
          turnId: event.turnId,
          outputId: event.outputId,
          ...(finalSegmentOffset !== null ? { finalSegmentOffset } : {}),
          source: { ...sealedBody, messageId: messageChange.id, revision: version.revision },
        }),
      })
    }
  } else if (event.type === 'turn.completed') {
    materializeRun(transaction, runId)
    const existingRunOutcome = transaction
      .select({
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        rolePersistence: agentRuns.rolePersistence,
        fanoutBatchId: agentRuns.fanoutBatchId,
        turnWriteAccess: agentRuns.turnWriteAccess,
        status: agentRuns.status,
        dispatchPhase: agentRuns.dispatchPhase,
        nativeOutcome: agentRuns.nativeOutcome,
        failureKind: agentRuns.failureKind,
        failureMessage: agentRuns.failureMessage,
        durationMs: agentRuns.durationMs,
        createdAt: agentRuns.createdAt,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .get()
    // B-F6: Preserve an already-verified native `completed` outcome monotonically so a
    // truncated-visible-body `turn.completed { outcome: 'failed' }` keeps the assistant
    // message `incomplete` without downgrading verified `nativeOutcome` or falsely treating
    // a racing native completion after Stop as a native crash (R2-F2).
    const nextNativeOutcome =
      existingRunOutcome?.dispatchPhase === 'ended' &&
      existingRunOutcome.nativeOutcome === 'completed'
        ? 'completed'
        : event.outcome
    const nativeFailed = nextNativeOutcome === 'failed'
    const userStopped = hasCommittedStop(repo, runId)
    const effectiveOutcome: 'completed' | 'failed' | 'interrupted' =
      userStopped && !nativeFailed ? 'interrupted' : event.outcome
    if (!archive && existingRunOutcome?.rolePersistence !== 'ephemeral_cold')
      transaction
        .update(nativeAgentContexts)
        .set({
          state: effectiveOutcome === 'failed' ? 'interrupted' : 'active',
          continuationState: 'ready',
          recoveryReason: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, existingRunOutcome?.roleId ?? LEAD_ROLE_ID),
            eq(nativeAgentContexts.lastRunId, runId),
          ),
        )
        .run()
    // A-2: Preserve recorded failure diagnostics when `turn.completed` settles non-completed.
    // Option 1 intent boundary: once user Stop committed, a racing native `completed` still
    // records `nativeOutcome = 'completed'` for audit while keeping the Run neutrally
    // `interrupted / user_stopped`. A real native `failed` outcome must never be masked.
    const clearFailureDiagnostics = effectiveOutcome === 'completed'
    const nextFailureKind = clearFailureDiagnostics
      ? null
      : userStopped && nativeFailed
        ? 'agent_process_crash'
        : (existingRunOutcome?.failureKind ?? null)
    const nextFailureMessage = clearFailureDiagnostics
      ? null
      : userStopped && nativeFailed
        ? 'The native Turn failed before Stop settled.'
        : (existingRunOutcome?.failureMessage ?? null)
    const computedDurationMs =
      existingRunOutcome?.durationMs ??
      (existingRunOutcome?.createdAt
        ? Math.min(
            86_400_000,
            Math.max(0, Date.parse(now) - Date.parse(existingRunOutcome.createdAt)),
          )
        : null)
    transaction
      .update(agentRuns)
      .set({
        status: effectiveOutcome,
        nativeOutcome: nextNativeOutcome,
        dispatchPhase: 'ended',
        failureKind: nextFailureKind,
        failureMessage: nextFailureMessage,
        ...(computedDurationMs !== null && Number.isFinite(computedDurationMs)
          ? { durationMs: computedDurationMs }
          : {}),
        updatedAt: now,
      })
      .where(eq(agentRuns.id, runId))
      .run()
    if (!archive && existingRunOutcome && !existingRunOutcome.delegationId) {
      clearStaleDelegationResumeFailuresTx(transaction, sessionId, runId, now)
    }
    if (effectiveOutcome !== 'completed' && !archive) {
      supersededHandoffRunIds = supersedePendingLeadHandoffProposalsTx(transaction, sessionId)
      const failedRun = transaction
        .select({ userMessageId: agentRuns.userMessageId })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .get()
      if (failedRun)
        transaction
          .update(conversationMessages)
          .set({ routePendingAgentId: null, updatedAt: now })
          .where(eq(conversationMessages.id, failedRun.userMessageId))
          .run()
    }
    const nextActivityStatus: 'completed' | 'failed' | 'interrupted' =
      effectiveOutcome === 'completed'
        ? 'completed'
        : userStopped || effectiveOutcome === 'interrupted'
          ? 'interrupted'
          : 'failed'
    transaction
      .update(agentRunActivities)
      .set({
        status: nextActivityStatus,
        updatedAt: now,
      })
      .where(and(eq(agentRunActivities.runId, runId), eq(agentRunActivities.status, 'running')))
      .run()
    const latestCut = latestOutputCut(transaction, runId)
    const assistantMessage = transaction
      .select({
        id: conversationMessages.id,
        state: conversationMessages.state,
        visible: conversationMessages.isVisible,
        sequence: conversationMessages.sequence,
        replyTo: conversationMessages.replyToMessageId,
        hasBody: sql<number>`length(trim(${messageText}, char(9) || char(10) || char(13) || ' ')) > 0`,
      })
      .from(conversationMessages)
      .where(
        latestCut
          ? archive
            ? and(
                eq(conversationMessages.runId, runId),
                eq(conversationMessages.replyToMessageId, latestCut.afterMessageId),
                eq(conversationMessages.role, 'assistant'),
              )
            : latestCut.sourceMessageId
              ? eq(conversationMessages.id, latestCut.sourceMessageId)
              : sql`0 = 1`
          : and(eq(conversationMessages.runId, runId), eq(conversationMessages.role, 'assistant')),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(1)
      .get()
    if (
      assistantMessage &&
      (!archive || !assistantMessage.visible || repo.ownsNativeControl(runId))
    ) {
      if (
        effectiveOutcome === 'completed' &&
        assistantMessage.state !== 'incomplete' &&
        assistantMessage.replyTo &&
        assistantMessage.hasBody
      ) {
        const completedRun = repo.findRun(runId)
        const completedRoleId = completedRun?.roleId ?? LEAD_ROLE_ID
        const allowCrossRunIncompleteReplacement =
          !latestCut &&
          !completedRun?.delegationId &&
          completedRun?.rolePersistence !== 'ephemeral_cold'
        const previous =
          transaction
            .select({
              id: conversationMessages.id,
              runId: conversationMessages.runId,
              state: conversationMessages.state,
            })
            .from(conversationMessages)
            .where(
              and(
                eq(conversationMessages.runId, runId),
                eq(conversationMessages.replyToMessageId, assistantMessage.replyTo),
                eq(conversationMessages.role, 'assistant'),
                eq(conversationMessages.isVisible, true),
                ne(conversationMessages.id, assistantMessage.id),
              ),
            )
            .get() ??
          (allowCrossRunIncompleteReplacement
            ? transaction
                .select({
                  id: conversationMessages.id,
                  runId: conversationMessages.runId,
                  state: conversationMessages.state,
                })
                .from(conversationMessages)
                .where(
                  and(
                    eq(conversationMessages.replyToMessageId, assistantMessage.replyTo),
                    eq(conversationMessages.role, 'assistant'),
                    eq(conversationMessages.roleId, completedRoleId),
                    eq(conversationMessages.isVisible, true),
                    inArray(conversationMessages.state, ['incomplete', 'streaming']),
                    ne(conversationMessages.id, assistantMessage.id),
                  ),
                )
                .get()
            : undefined)
        const replacesArchivedSource =
          archive &&
          previous?.runId === runId &&
          (previous.state === 'incomplete' || previous.state === 'streaming') &&
          repo.ownsNativeControl(runId)
        if (previous && (!archive || replacesArchivedSource)) {
          preserveMessagesBeforeCutoffMutation(transaction, [previous.id])
          if (previous.state === 'streaming')
            materializeStream(transaction, 'message', previous.id, 'item')
          transaction
            .update(conversationMessages)
            .set({
              isVisible: false,
              ...(previous.state === 'streaming'
                ? { state: 'incomplete' as const, updatedAt: now }
                : {}),
            })
            .where(eq(conversationMessages.id, previous.id))
            .run()
          deleteMessageSearchDocTx(transaction, previous.id)
          removedMessageIds.push(previous.id)
        }
        if (!archive || replacesArchivedSource) {
          preserveMessagesBeforeCutoffMutation(transaction, [assistantMessage.id])
          transaction
            .update(conversationMessages)
            .set({ isVisible: true })
            .where(eq(conversationMessages.id, assistantMessage.id))
            .run()
          if (!assistantMessage.visible && latestCut) {
            transaction
              .update(conversationOutputSnapshots)
              .set({
                sourceMessageId: assistantMessage.id,
                sourceSequence: assistantMessage.sequence,
                hasBody: sql`(SELECT ${outputHasBodySql(conversationMessages.content)} FROM conversation_messages WHERE id=${assistantMessage.id})`,
              })
              .where(
                and(
                  eq(conversationOutputSnapshots.runId, runId),
                  eq(conversationOutputSnapshots.ordinal, latestCut.ordinal),
                ),
              )
              .run()
          }
        }
      }
      preserveMessagesBeforeCutoffMutation(transaction, [assistantMessage.id])
      transaction
        .update(conversationMessages)
        .set({
          state:
            effectiveOutcome === 'completed' && assistantMessage.state !== 'incomplete'
              ? 'complete'
              : 'incomplete',
          updatedAt: now,
        })
        .where(eq(conversationMessages.id, assistantMessage.id))
        .run()
      syncMessageSearchDocTx(transaction, assistantMessage.id)
      messageChange = {
        id: assistantMessage.id,
        mode: assistantMessage.visible ? 'metadata' : 'replace',
      }
    } else if (
      !archive &&
      latestCut &&
      !latestCut.sourceMessageId &&
      effectiveOutcome === 'completed' &&
      !hasOutputUnavailable(repo, runId)
    ) {
      sealOutputCut(transaction, runId, latestCut.ordinal, now)
    }
    const staleStreamingRows = transaction
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.runId, runId),
          eq(conversationMessages.role, 'assistant'),
          eq(conversationMessages.isVisible, true),
          eq(conversationMessages.state, 'streaming'),
          ...(assistantMessage ? [ne(conversationMessages.id, assistantMessage.id)] : []),
        ),
      )
      .all()
    if (staleStreamingRows.length > 0) {
      const staleIds = staleStreamingRows.map((row) => row.id)
      preserveMessagesBeforeCutoffMutation(transaction, staleIds)
      for (const id of staleIds) {
        const meta = segmentMetadata(repo.database, id)
        transaction
          .update(conversationMessages)
          .set({ state: meta?.segmentFrozen ? 'complete' : 'incomplete', updatedAt: now })
          .where(eq(conversationMessages.id, id))
          .run()
        syncMessageSearchDocTx(transaction, id)
        snapshotMessageIds.push(id)
      }
    }
    if (!archive) repo.finishCollaboration(runId, effectiveOutcome === 'completed')
    activityStates.push({
      runId,
      status: nextActivityStatus,
    })
    if (!archive) {
      const hasActiveSiblingFanout = hasActivePeer(repo.database, sessionId, runId)
      if (!hasActiveSiblingFanout) {
        transaction
          .update(sessions)
          .set({
            status: effectiveOutcome === 'completed' ? 'idle' : 'paused',
            updatedAt: now,
          })
          .where(and(eq(sessions.id, sessionId), isNull(sessions.archivedAt)))
          .run()
      }
    }
  }
  return {
    message: messageChange,
    ...(snapshotMessageIds.length > 0 ? { snapshotMessageIds } : {}),
    activity: activityChange,
    activityStates,
    removedMessageIds,
    ...(supersededHandoffRunIds.length > 0 ? { supersededHandoffRunIds } : {}),
  }
}

export function failRun(
  repo: ConversationRepositoryHost,
  runId: string,
  failureKind: RunFailureKind,
  failureMessage: string,
  interrupted = false,
  options?: { userStopped?: boolean },
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new Error('Agent Run does not exist.')
  const latest = repo.database
    .select({
      id: agentRuns.id,
      fanoutBatchId: agentRuns.fanoutBatchId,
      turnWriteAccess: agentRuns.turnWriteAccess,
    })
    .from(agentRuns)
    .where(
      and(eq(agentRuns.sessionId, run.sessionId), ne(agentRuns.runPurpose, 'incremental_triage')),
    )
    .orderBy(desc(agentRuns.createdAt), desc(sql`rowid`))
    .limit(1)
    .get()
  const ownsFailureSettlement =
    (latest?.id === runId && run.runPurpose !== 'delegation_synthesis') ||
    ownsParallelRun(repo.database, run.sessionId, runId, latest?.id) ||
    Boolean(
      run.fanoutBatchId &&
      run.turnWriteAccess === 'read_only' &&
      latest?.fanoutBatchId === run.fanoutBatchId &&
      latest.turnWriteAccess === 'read_only',
    )
  const isUserStop =
    interrupted && (failureKind === 'user_stopped' || options?.userStopped === true)
  if (
    !ownsFailureSettlement ||
    run.status === 'completed' ||
    (isUserStop && run.dispatchPhase === 'ended' && run.nativeOutcome === 'completed')
  )
    throw new RunOperationConflictError('This Run no longer owns failure settlement.')
  const updatedAt = new Date().toISOString()
  // Never let a later Stop mask an already-recorded real output/protocol failure on this Run.
  const effectiveFailureKind =
    isUserStop && run.failureKind && run.failureKind !== 'user_stopped'
      ? run.failureKind
      : failureKind
  const effectiveFailureMessage =
    isUserStop && run.failureKind && run.failureKind !== 'user_stopped'
      ? (run.failureMessage ?? failureMessage)
      : failureMessage
  const fanoutBatchId = deliveryBatchId(repo.database, runId)
  const cleanStop =
    interrupted &&
    (effectiveFailureKind === 'user_stopped' || effectiveFailureKind === 'lead_cancelled')
  let supersededHandoffRunIds: string[] = []
  const nextActivityStatus: 'failed' | 'interrupted' = cleanStop ? 'interrupted' : 'failed'
  repo.nativeMetadataTransaction(run.sessionId, (transaction) => {
    materializeRun(transaction, runId)
    const partialMessage = transaction
      .select({ content: conversationMessages.content })
      .from(conversationMessages)
      .where(and(eq(conversationMessages.runId, runId), eq(conversationMessages.role, 'assistant')))
      .orderBy(desc(conversationMessages.sequence))
      .limit(1)
      .get()
    appendAgentEvent(transaction, {
      sessionId: run.sessionId,
      runId,
      eventType: interrupted ? 'run.interrupted' : 'run.failed',
      payload: JSON.stringify({
        failureKind: effectiveFailureKind,
        ...(isUserStop ? { userStopped: true } : {}),
        partialOutputPreserved: Boolean(partialMessage?.content),
        partialOutputLength: partialMessage?.content.length ?? 0,
      }),
      createdAt: updatedAt,
    })
    transaction
      .update(agentRuns)
      .set({
        status: interrupted ? 'interrupted' : 'failed',
        failureKind: effectiveFailureKind,
        failureMessage: effectiveFailureMessage,
        updatedAt,
      })
      .where(eq(agentRuns.id, runId))
      .run()
    transaction
      .update(conversationMessages)
      .set({ routePendingAgentId: null, updatedAt })
      .where(eq(conversationMessages.id, run.userMessageId))
      .run()
    const failedAssistantMessages = transaction
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.runId, runId),
          eq(conversationMessages.role, 'assistant'),
          ne(conversationMessages.state, 'complete'),
        ),
      )
      .all()
    if (failedAssistantMessages.length > 0) {
      preserveMessagesBeforeCutoffMutation(
        transaction,
        failedAssistantMessages.map((item) => item.id),
      )
      transaction
        .update(conversationMessages)
        .set({ state: 'incomplete', updatedAt })
        .where(
          and(
            eq(conversationMessages.runId, runId),
            eq(conversationMessages.role, 'assistant'),
            ne(conversationMessages.state, 'complete'),
          ),
        )
        .run()
      for (const item of failedAssistantMessages) {
        syncMessageSearchDocTx(transaction, item.id)
      }
    }
    transaction
      .update(agentRunActivities)
      .set({ status: nextActivityStatus, updatedAt })
      .where(and(eq(agentRunActivities.runId, runId), eq(agentRunActivities.status, 'running')))
      .run()
    if (!cleanStop && run.rolePersistence !== 'ephemeral_cold')
      transaction
        .update(nativeAgentContexts)
        .set({ state: 'interrupted', updatedAt })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, run.sessionId),
            eq(nativeAgentContexts.roleId, run.roleId ?? LEAD_ROLE_ID),
            eq(nativeAgentContexts.lastRunId, runId),
          ),
        )
        .run()
    supersededHandoffRunIds = supersedePendingLeadHandoffProposalsTx(transaction, run.sessionId)
    const hasActiveSiblingFanout = hasActivePeer(transaction, run.sessionId, runId)
    if (!hasActiveSiblingFanout) {
      transaction
        .update(sessions)
        .set({ status: 'paused', updatedAt })
        .where(and(eq(sessions.id, run.sessionId), isNull(sessions.archivedAt)))
        .run()
    }
  })
  const updated = repo.findRun(runId)
  if (!updated) throw new Error('Agent Run does not exist.')
  const supersededHandoffRuns = supersededHandoffRunIds
    .filter((id) => id !== updated.id)
    .map((id) => repo.findRun(id))
    .filter((entry): entry is AgentRun => Boolean(entry))
  const assistantMessage = repo.database
    .select({ id: conversationMessages.id, visible: conversationMessages.isVisible })
    .from(conversationMessages)
    .where(and(eq(conversationMessages.runId, runId), eq(conversationMessages.role, 'assistant')))
    .orderBy(desc(conversationMessages.sequence))
    .limit(1)
    .get()
  const messages = [repo.messageChange(run.userMessageId, 'metadata')]
  if (assistantMessage?.visible) messages.push(repo.messageChange(assistantMessage.id, 'metadata'))
  return repo.createPatch(run.sessionId, {
    fanoutBatchId,
    runs: [updated, ...supersededHandoffRuns],
    messages,
    activityStates: [{ runId, status: nextActivityStatus }],
  })
}

export function interruptRun(
  repo: ConversationRepositoryHost,
  runId: string,
  deliveryPossible?: boolean,
): void {
  const run = repo.findRun(runId)
  if (!run || !activeRunStatuses.some((status) => status === run.status)) return
  const reconcilingDelivery =
    run.failureKind === 'unknown_delivery' || (deliveryPossible ?? Boolean(run.nativeSessionId))
  failRun(
    repo,
    run.id,
    reconcilingDelivery ? 'unknown_delivery' : 'agent_process_crash',
    reconcilingDelivery
      ? 'Pact stopped while reconciling Agent delivery. Recovery can continue safely.'
      : 'Pact stopped before this Run completed.',
    true,
  )
  if (run.rolePersistence !== 'ephemeral_cold') {
    repo.database
      .update(nativeAgentContexts)
      .set({ state: 'interrupted', updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, run.sessionId),
          eq(nativeAgentContexts.roleId, run.roleId ?? LEAD_ROLE_ID),
        ),
      )
      .run()
  }
}
