import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  agentDisplayName,
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  collaborationAskActor,
  collaborationAskAvailable,
  collaborationInputGate,
  collaborationInputProcessing,
  collaborationReceivedMetadataSchema,
  frozenUniversalSkillInvocationSchema,
  collaborationTurnAuthorizationSchema,
  collaborationWorkflowInputBasis,
  conversationAttachmentSnapshotsSchema,
  LEAD_ROLE_ID,
  MAX_COMMENTS_PER_MESSAGE,
  originCrossSessionSchema,
  originSideChatSchema,
  pactCommandRouteAllowed,
  parseComposerCommandPrefix,
  resolveRoleExecutionPolicy,
  stripRetiredCollaborationFields,
  terminalAttachmentSnapshotsSchema,
  type AnchoredComment,
  type CollaborationAskRef,
  type CollaborationReplyIntentBasis,
  type CollaborationTask,
  type ComposerCommandPrefix,
  type ConversationAttachmentSnapshot,
  type ConversationPatch,
  type OriginCrossSession,
  type OriginSideChat,
  type RuntimeAgentId,
  type TerminalAttachmentSnapshot,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import {
  agentRuns,
  anchoredComments,
  collaborationActionReceipts,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationImageAssets,
  conversationInputBatches,
  conversationQueueOperations,
  nativeRebuildOperations,
  roleDelegations,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { handOffLeadHandoffProposalTx } from '../session-control-queries.js'
import {
  finalizeMainSyncBackReceipt,
  recoverIncompleteSyncMainOperations,
} from '../side-chat-persistence.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import {
  reconcileCollaborationActionReceipts,
  resolveCheckpointBusinessRunId,
} from './collaboration-action-queries.js'
import {
  receivedCollaborationInput,
  receivedInputReceipt,
  collaboration,
  collaborationDocumentRow,
  saveQueuedSkillDocument,
  queuedSkillDocumentText,
  workflowInputWasNotSent,
} from './collaboration-document-queries.js'
import {
  consumeReturnedInputReceiptTx,
  withdrawInputBatch,
  saveCollaboration,
  finishCollaboration,
} from './collaboration-stage-queries.js'
import { supersedeUnstartedWriteDelegationsForUserInputTx } from './delegation-user-input.js'
import { storedReceivedMetadata } from './helpers.js'
import {
  recoverInterruptedReadOnlyGitAudits,
  resolveDelegationResumeTargetTx,
} from './role-delegation-queries.js'
import { recoverUnstartedDelegationResumeLeadRuns } from './role-delegation-resume-queries.js'
import { activeRunStatuses, BODY_INTERNAL_READ_BYTES, RunOperationConflictError } from './types.js'

/** New user input admission; durable receipts and authorized workflow dispatch are checked separately. */
export function assertDecisionInput(
  repo: ConversationRepositoryHost,
  input: Pick<
    import('@pact/contracts').ConversationSendInput,
    | 'sessionId'
    | 'content'
    | 'replyToDecision'
    | 'replaceTask'
    | 'freezeDrafts'
    | 'imageIds'
    | 'terminalAttachments'
    | 'conversationAttachments'
    | 'commentIds'
    | 'skills'
    | 'route'
    | 'returnedInputOperationId'
    | 'queueReturnOperationId'
  >,
): void {
  const saved = collaboration(repo, input.sessionId)
  const task = saved?.status === 'complete' ? undefined : saved
  const decision = task && collaborationInputProcessing(task).decision
  if (!input.replyToDecision) {
    if (decision) {
      const replacingRetiredBuild =
        task.kind === 'build' &&
        Boolean(input.replaceTask) &&
        Boolean(parseComposerCommandPrefix(input.content, input.skills).pact)
      if (!replacingRetiredBuild) {
        throw new RunOperationConflictError(
          'Answer the current questions in the question card before sending another message. Your message draft was preserved.',
        )
      }
    }
    return
  }
  const ref = input.replyToDecision
  const gate = task && collaborationInputGate(task)
  const previous = task && repo.findRun(task.runId)
  const confirmedFollowUp =
    gate === 'incomplete' &&
    previous &&
    ((previous.dispatchPhase === 'ended' && previous.nativeEffectsState === 'settled') ||
      workflowInputWasNotSent(repo, previous)) &&
    !repo.nativeRecoveryBlocksInput(input.sessionId, 'interactive_send')
  if (
    !task ||
    !decision ||
    task.id !== ref.taskId ||
    decision.runId !== ref.runId ||
    decision.inputSequence !== ref.decisionInputSequence ||
    task.inputSequence !== ref.expectedInputSequence ||
    (gate !== 'needs_reply' && !confirmedFollowUp)
  )
    throw new RunOperationConflictError(
      'These questions changed or the previous answer is not yet settled. Your answers were preserved; review the current request or recovery notice.',
    )
  const prefix = parseComposerCommandPrefix(input.content, input.skills)
  if (
    input.freezeDrafts !== false ||
    input.imageIds?.length ||
    input.terminalAttachments?.length ||
    input.conversationAttachments?.length ||
    input.commentIds.length ||
    input.skills?.length ||
    input.returnedInputOperationId ||
    input.queueReturnOperationId ||
    input.route ||
    prefix.pact ||
    prefix.route ||
    prefix.roleSlug
  )
    throw new RunOperationConflictError(
      'Submit only the card answers. Your message, attachments and other drafts must stay separate.',
    )
}

/** A new Pact command can replace the unfinished current task only with its confirmed reference. */

/** A new Pact command can replace the unfinished current task only with its confirmed reference. */
export function assertTaskReplacement(
  repo: ConversationRepositoryHost,
  input: Pick<import('@pact/contracts').ConversationSendInput, 'sessionId' | 'replaceTask'>,
  workflowCommand: boolean,
): void {
  const saved = collaboration(repo, input.sessionId)
  const unfinished = saved && saved.status !== 'complete' && !saved.ending ? saved : undefined
  const reference = input.replaceTask
  if (!workflowCommand) {
    if (reference)
      throw new RunOperationConflictError(
        'This task replacement no longer matches its command. Send it again.',
      )
    return
  }
  if (!unfinished) {
    if (reference && saved?.id !== reference.taskId)
      throw new RunOperationConflictError(
        'The confirmed task is no longer current. Review and send this command again.',
      )
    return
  }
  if (
    !reference ||
    reference.taskId !== unfinished.id ||
    reference.revision !== unfinished.revision
  )
    throw new RunOperationConflictError(
      'Confirm replacing the current task before sending this command. Your draft was preserved.',
    )
}

function freezeReplyIntent(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  inputId: string,
  inputDigest: string,
  actor: RuntimeAgentId,
  _explicitTarget: RuntimeAgentId | undefined,
  waitingForWork: boolean,
  askOnly?: CollaborationAskRef,
): CollaborationReplyIntentBasis | undefined {
  if (askOnly)
    return freezeReplyCheckpoint(
      repo,
      task,
      inputId,
      inputDigest,
      actor,
      waitingForWork,
      askOnly,
      'ask_only',
    )
  return freezeReplyCheckpoint(
    repo,
    task,
    inputId,
    inputDigest,
    actor,
    waitingForWork,
    undefined,
    'explanation_only',
  )
}

/**
 * Freeze a settled checkpoint for a read-only reply. Only the host receipt creates this
 * record; a missing review is never fabricated and no unrelated native context is initialized.
 * ask_only keeps its legacy identity checks; explanation_only binds the already-admitted
 * ordinary input and carries the semantic workflow basis inside the checkpoint.
 */

/**
 * Freeze a settled checkpoint for a read-only reply. Only the host receipt creates this
 * record; a missing review is never fabricated and no unrelated native context is initialized.
 * ask_only keeps its legacy identity checks; explanation_only binds the already-admitted
 * ordinary input and carries the semantic workflow basis inside the checkpoint.
 */
function isVerifiedReviewTurn(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  review: NonNullable<CollaborationTask['review']>,
): boolean {
  const row = repo.database
    .select()
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, review.runId))
    .get()
  if (
    !row ||
    row.taskId !== task.id ||
    !row.applied ||
    !row.reportBodyId ||
    row.verdictConflict ||
    row.verdict !== review.verdict ||
    row.inputSequence !== review.inputSequence ||
    row.actor !== review.actor ||
    row.inputSequence > task.inputSequence
  )
    return false
  const run = repo.findRun(row.runId)
  const auth = collaborationTurnAuthorizationSchema.safeParse(
    stripRetiredCollaborationFields(JSON.parse(row.authorizationJson)),
  )
  if (
    !run ||
    !auth.success ||
    run.sessionId !== task.sessionId ||
    run.collaboration?.taskId !== task.id ||
    run.forkSourceRunId ||
    run.controlDisposition === 'abandoned' ||
    run.status !== 'completed' ||
    run.dispatchPhase !== 'ended' ||
    run.nativeOutcome !== 'completed' ||
    run.nativeEffectsState !== 'settled' ||
    run.agentId !== row.actor ||
    !repo.hasCompleteResponse(run.id) ||
    !run.responseMessageId ||
    auth.data.taskId !== task.id ||
    auth.data.runId !== run.id ||
    auth.data.actor !== row.actor ||
    auth.data.stage !== row.stage ||
    auth.data.inputSequence !== row.inputSequence ||
    auth.data.taskRevision !== row.taskRevision ||
    !isDeepStrictEqual(auth.data.planReference, review.planReference)
  )
    return false
  const document = repo.documentReference(task.sessionId, row.reportBodyId)
  const carrier = collaborationDocumentRow(repo, task.sessionId, document)
  return carrier.sourceRunId === run.id && isDeepStrictEqual(document, review.document)
}

function freezeReplyCheckpoint(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  inputId: string,
  inputDigest: string,
  actor: RuntimeAgentId,
  waitingForWork: boolean,
  askOnly: CollaborationAskRef | undefined,
  mode: 'ask_only' | 'explanation_only',
): CollaborationReplyIntentBasis | undefined {
  const status = task.status
  if (
    waitingForWork ||
    (mode === 'ask_only' &&
      (askOnly?.taskId !== task.id || askOnly.expectedRevision !== task.revision)) ||
    status === 'running' ||
    status === 'complete' ||
    (mode === 'ask_only' && actor !== collaborationAskActor(task)) ||
    !collaborationAskAvailable(task) ||
    repo.nativeRecoveryBlocksInput(task.sessionId, 'interactive_send') ||
    repo.hasPendingRoutedContinuation(task.sessionId)
  )
    return undefined
  const askIsReviewer =
    task.stage === 'code_review' ||
    (task.kind === 'review' && !task.lastCodeActor) ||
    actor !== task.owner
  const askRoleId =
    task.reviewerRoleId !== undefined
      ? askIsReviewer
        ? task.reviewerRoleId
        : LEAD_ROLE_ID
      : undefined
  const binding = repo.nativeContext(task.sessionId, actor, askRoleId)
  if (
    !binding?.nativeSessionId ||
    binding.bindingGeneration === undefined ||
    binding.state === 'missing' ||
    (binding.continuationState !== 'ready' && binding.continuationState !== 'recovery_required') ||
    binding.permissionRequests?.length
  )
    return undefined
  const review = task.review
  if (review && !isVerifiedReviewTurn(repo, task, review)) return undefined
  if (task.planReference) {
    const document = collaborationDocumentRow(repo, task.sessionId, task.planReference.document)
    if (document.sourceRunId !== task.planReference.sourceRunId) return undefined
  }
  const checkpointRunId = resolveCheckpointBusinessRunId(repo, task, false)
  return {
    kind: mode,
    askBinding: {
      nativeSessionId: binding.nativeSessionId,
      generation: binding.bindingGeneration,
    },
    askCheckpoint: {
      ...(checkpointRunId ? { runId: checkpointRunId } : {}),
      stage: task.stage,
      actor: task.actor,
      status,
      automation: task.automation,
      ...(task.pauseReason ? { pauseReason: task.pauseReason } : {}),
      ...(task.nextStage ? { nextStage: task.nextStage } : {}),
      ...(task.notice ? { notice: task.notice } : {}),
      ...(mode === 'explanation_only'
        ? {
            ...(task.planInputSequence !== undefined
              ? { planInputSequence: task.planInputSequence }
              : {}),
            inputBasis: collaborationWorkflowInputBasis(task),
          }
        : {}),
    },
    inputId,
    inputDigest,
    priorInputSequence: task.inputSequence,
    taskRevision: task.revision,
    ...(review ? { review } : {}),
    planReference: task.planReference,
  }
}

export function receiveCollaborationInput(
  repo: ConversationRepositoryHost,
  input: import('@pact/contracts').ConversationSendInput,
  inputId: string,
  actor: RuntimeAgentId,
  policy: 'immediate_safe_point' | 'next_round',
  ownerKey: string,
  waitingForWork = false,
  anchorRunId?: string,
  options?: {
    originSideChat?: OriginSideChat
    originCrossSession?: OriginCrossSession
    remoteRestricted?: boolean | undefined
    initialQueueState?: 'queued' | 'paused'
    initialQueueReason?: string
    initialQueueReasonCode?: 'cross_session_permission'
    initialQueueReasonKey?: string
    universalSkillInvocation?: import('@pact/contracts').FrozenUniversalSkillInvocation | undefined
    writeLeaseWait?: import('@pact/contracts').CollaborationReceivedMetadata['writeLeaseWait']
    allowBackgroundWait?: boolean
    allowFinalizationWait?: boolean
    syncMainOperationId?: string
    targetRoleId?: string
    targetRoleSlug?: string
    terminalAttachments?: TerminalAttachmentSnapshot[]
    conversationAttachments?: ConversationAttachmentSnapshot[]
  },
): ConversationPatch {
  return repo.database.transaction(() => {
    assertSessionAvailable(repo.database, input.sessionId)
    const originSideChat = options?.originSideChat
      ? originSideChatSchema.parse(options.originSideChat)
      : undefined
    const originCrossSession = options?.originCrossSession
      ? originCrossSessionSchema.parse(options.originCrossSession)
      : undefined
    if (originSideChat && originCrossSession) {
      throw new RunOperationConflictError(
        'A message cannot carry both side-chat and cross-session origin metadata.',
      )
    }
    const isExternalOrigin = Boolean(originSideChat || originCrossSession)
    const initialQueueState = options?.initialQueueState ?? 'queued'
    const initialQueueReason =
      initialQueueState === 'paused' ? (options?.initialQueueReason?.slice(0, 512) ?? null) : null
    const initialQueueReasonCode =
      initialQueueState === 'paused' ? options?.initialQueueReasonCode : undefined
    const initialQueueReasonKey =
      initialQueueState === 'paused' ? options?.initialQueueReasonKey : undefined
    const allowBackgroundWait = options?.allowBackgroundWait === true
    const allowFinalizationWait = options?.allowFinalizationWait === true
    const priorReceipt = receivedInputReceipt(
      repo,
      input.sessionId,
      input.clientMessageId,
      input,
      waitingForWork,
      actor,
    )
    if (priorReceipt) return priorReceipt
    if (receivedCollaborationInput(repo, input.sessionId))
      throw new RunOperationConflictError(
        'One message is already waiting. Your draft was preserved.',
      )
    const count = repo.database
      .select({ value: sql<number>`count(*)` })
      .from(collaborationInputs)
      .where(inArray(collaborationInputs.state, ['accepted', 'blocked']))
      .get()!.value
    if (count >= 64)
      throw new RunOperationConflictError(
        'Too many queued messages are pending across sessions. Your draft was preserved.',
      )
    const session = repo.database
      .select()
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    const freezeDrafts = input.freezeDrafts ?? true
    if (
      !session ||
      (!isExternalOrigin &&
        freezeDrafts &&
        session.commentsRevision !== input.expectedCommentsRevision)
    )
      throw new RunOperationConflictError('Comment drafts changed before receipt.')
    if (
      !session.queueEnabled &&
      !originCrossSession &&
      !allowBackgroundWait &&
      (!collaboration(repo, input.sessionId) ||
        collaboration(repo, input.sessionId)?.status === 'complete')
    )
      throw new RunOperationConflictError('The queue is disabled. Your draft was preserved.')
    if (!freezeDrafts && input.commentIds.length)
      throw new RunOperationConflictError(
        'A preserved draft cannot also be included in this message.',
      )
    const commentCount = repo.database
      .select({ value: sql<number>`count(*)` })
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, input.sessionId),
          isExternalOrigin
            ? eq(anchoredComments.pendingReceiptId, input.clientMessageId)
            : and(
                isNull(anchoredComments.sentWithMessageId),
                isNull(anchoredComments.pendingReceiptId),
                freezeDrafts ? undefined : sql`0`,
              ),
        ),
      )
      .get()!.value
    const body = repo.bodyInput(inputId, input.sessionId, ownerKey)
    if (
      !body.sealed ||
      body.bytes > BODY_INTERNAL_READ_BYTES ||
      body.clientMessageId !== input.clientMessageId
    )
      throw new RunOperationConflictError('The received input is not sealed.')
    if (
      (!input.inputId && createHash('sha256').update(input.content).digest('hex') !== body.hash) ||
      (input.inputId && input.inputId !== inputId)
    )
      throw new RunOperationConflictError('The received nonce has different body content.')
    const source = repo.readBody(body, true)
    if (source.hash !== body.hash)
      throw new RunOperationConflictError('The received body changed after sealing.')
    assertDecisionInput(repo, { ...input, content: source.text })
    // Cross-session prose is untrusted generated text and must stay literal Lead input.
    const prefix: ComposerCommandPrefix = originCrossSession
      ? { skills: [], argumentsStart: 0 }
      : parseComposerCommandPrefix(source.text, input.skills)
    if (prefix.error) throw new RunOperationConflictError(prefix.error)
    if (
      input.askOnly &&
      (prefix.pact ||
        prefix.route ||
        prefix.roleSlug ||
        input.route ||
        freezeDrafts ||
        input.commentIds.length ||
        input.imageIds?.length ||
        input.terminalAttachments?.length ||
        input.conversationAttachments?.length ||
        input.skills?.length ||
        input.userInformation ||
        input.replyToDecision ||
        input.returnedInputOperationId ||
        input.queueReturnOperationId)
    )
      throw new RunOperationConflictError('Ask only sends question text to the Plan author.')
    const savedTask = collaboration(repo, input.sessionId)
    const candidate = savedTask?.status === 'complete' ? undefined : savedTask
    const inTaskReview = repo.isInTaskReviewCommand(candidate, prefix.pact)
    const workflowCommand = Boolean(prefix.pact) && !inTaskReview
    const settings = repo.database
      .select({
        leadAgentId: sessionSettingsRevisions.leadAgentId,
        leadCapability: sessionSettingsRevisions.leadCapability,
      })
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, input.sessionId),
          eq(sessionSettingsRevisions.revision, session.settingsRevision),
        ),
      )
      .get()
    if (!settings) {
      throw new RunOperationConflictError('Session settings are unavailable.')
    }
    const allowedMembers = new Set<RuntimeAgentId>([settings.leadAgentId])
    const activeRoles = repo.database
      .select({
        id: sessionRoles.id,
        slug: sessionRoles.slug,
        agentId: sessionRoles.agentId,
        capability: sessionRoles.capability,
        definitionRevision: sessionRoles.definitionRevision,
      })
      .from(sessionRoles)
      .where(and(eq(sessionRoles.sessionId, input.sessionId), isNull(sessionRoles.retiredAt)))
      .all()
    for (const role of activeRoles) allowedMembers.add(role.agentId)
    let explicitRole: (typeof activeRoles)[number] | undefined
    if (prefix.roleSlug) {
      explicitRole = activeRoles.find((role) => role.slug === prefix.roleSlug)
      if (!explicitRole) {
        const retiredRole = repo.database
          .select({ id: sessionRoles.id })
          .from(sessionRoles)
          .where(
            and(
              eq(sessionRoles.sessionId, input.sessionId),
              eq(sessionRoles.slug, prefix.roleSlug),
              isNotNull(sessionRoles.retiredAt),
            ),
          )
          .limit(1)
          .get()
        throw new RunOperationConflictError(
          retiredRole
            ? `@${prefix.roleSlug} has been retired in this Session. Choose an active @role; your draft was preserved.`
            : `No active role named @${prefix.roleSlug} is configured in this Session. Your draft was preserved.`,
        )
      }
      if (prefix.pact === 'plan' && explicitRole.capability !== 'read_only') {
        throw new RunOperationConflictError(
          `Plan reviewer @${explicitRole.slug} must be a read-only role. Choose @advisor or another read-only role; your draft was preserved.`,
        )
      }
    }
    if (!workflowCommand && candidate) {
      allowedMembers.add(candidate.owner)
      allowedMembers.add(candidate.reviewer)
    }
    if (!allowedMembers.has(actor)) {
      throw new RunOperationConflictError(
        `${agentDisplayName(actor)} is not an active Agent in this Session.`,
      )
    }
    if (prefix.route?.type === 'agent' && !allowedMembers.has(prefix.route.agentId)) {
      throw new RunOperationConflictError(
        `@${prefix.route.agentId} is not an active Agent in this Session.`,
      )
    }
    if (input.route?.type === 'agent' && !allowedMembers.has(input.route.agentId)) {
      throw new RunOperationConflictError(
        `@${input.route.agentId} is not an active Agent in this Session.`,
      )
    }
    for (const skill of input.skills ?? []) {
      if (!('agentId' in skill)) continue
      if (!allowedMembers.has(skill.agentId)) {
        throw new RunOperationConflictError(
          `Skill /${skill.name} belongs to ${agentDisplayName(skill.agentId)}, which is not an active Agent in this Session.`,
        )
      }
    }
    if (!workflowCommand && candidate?.kind === 'build') {
      throw new RunOperationConflictError(
        '/build has been retired; historical /build tasks are read-only. Start a new /plan or /review to replace it.',
      )
    }
    const anchor = anchorRunId ? repo.findRun(anchorRunId) : undefined
    const anchorTaskId =
      anchor?.collaboration?.taskId ??
      (anchor?.delegationId
        ? (() => {
            const delegationRow = repo.database
              .select({ parentRunId: roleDelegations.parentRunId })
              .from(roleDelegations)
              .where(eq(roleDelegations.id, anchor.delegationId))
              .get()
            return delegationRow
              ? repo.findRun(delegationRow.parentRunId)?.collaboration?.taskId
              : undefined
          })()
        : undefined)
    const task =
      !originCrossSession && !workflowCommand && (!anchor || anchorTaskId === candidate?.id)
        ? candidate
        : undefined
    assertTaskReplacement(repo, input, workflowCommand)
    if (
      (task && input.route && prefix.route && !isDeepStrictEqual(input.route, prefix.route)) ||
      (prefix.pact && !pactCommandRouteAllowed(input.route, prefix.route))
    )
      throw new RunOperationConflictError(
        'The explicit Agent recipients conflict. Your draft was preserved.',
      )
    const images = repo.resolveMessageImages(input.sessionId, input.imageIds ?? [], ownerKey)
    const terminalAttachments = options?.terminalAttachments?.length
      ? terminalAttachmentSnapshotsSchema.parse(options.terminalAttachments)
      : undefined
    const conversationAttachments = options?.conversationAttachments?.length
      ? conversationAttachmentSnapshotsSchema.parse(options.conversationAttachments)
      : undefined
    if (
      !commentCount &&
      !images.length &&
      !terminalAttachments?.length &&
      !conversationAttachments?.length &&
      !repo.bodyHasText(body)
    )
      throw new RunOperationConflictError(
        'Write a message, add a Comment, or attach an image, terminal, or conversation before sending.',
      )
    const requestedRoute = input.route ?? prefix.route
    const intent =
      task && !inTaskReview && !input.replyToDecision
        ? freezeReplyIntent(
            repo,
            task,
            input.clientMessageId,
            body.hash,
            actor,
            requestedRoute?.type === 'agent' ? requestedRoute.agentId : undefined,
            waitingForWork,
            input.askOnly,
          )
        : undefined
    const askOnly = intent?.kind === 'ask_only'
    if (input.askOnly && !askOnly)
      throw new RunOperationConflictError(
        'Ask only needs an idle Agent at the current task checkpoint.',
      )
    const frozenQueueRoute =
      requestedRoute?.type === 'all'
        ? {
            type: 'all' as const,
            firstAgentId: actor,
            secondAgentId: [...allowedMembers].find((id) => id !== actor) ?? actor,
          }
        : input.route
    const advisorRole = activeRoles.find((role) => role.id === BUILTIN_ADVISOR_ROLE_ID)
    const replyDecisionRun = input.replyToDecision
      ? repo.findRun(input.replyToDecision.runId)
      : undefined
    const lastCodeRunRoleId =
      task?.codeRunId && task.lastCodeActor === actor
        ? repo.findRun(task.codeRunId)?.roleId
        : undefined
    const lastCodeActiveRole =
      lastCodeRunRoleId && lastCodeRunRoleId !== LEAD_ROLE_ID
        ? activeRoles.find((role) => role.id === lastCodeRunRoleId && role.agentId === actor)
        : undefined
    const frozenTargetRoleId =
      replyDecisionRun?.roleId ??
      options?.targetRoleId ??
      (prefix.pact === 'plan'
        ? LEAD_ROLE_ID
        : explicitRole
          ? explicitRole.id
          : prefix.pact === 'review' || inTaskReview
            ? (advisorRole?.id ?? BUILTIN_ADVISOR_ROLE_ID)
            : task?.kind === 'review' && !task.lastCodeActor
              ? (task.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID)
              : actor === settings.leadAgentId
                ? LEAD_ROLE_ID
                : lastCodeActiveRole
                  ? lastCodeActiveRole.id
                  : (
                      activeRoles.find(
                        (role) => role.id === BUILTIN_ADVISOR_ROLE_ID && role.agentId === actor,
                      ) ?? activeRoles.find((role) => role.agentId === actor)
                    )?.id)
    const frozenTargetRoleSlug =
      options?.targetRoleSlug ??
      (frozenTargetRoleId === LEAD_ROLE_ID
        ? LEAD_ROLE_ID
        : explicitRole && explicitRole.id === frozenTargetRoleId
          ? explicitRole.slug
          : activeRoles.find((role) => role.id === frozenTargetRoleId)?.slug)
    const frozenTargetRoleCapability = replyDecisionRun
      ? replyDecisionRun.roleCapability
      : frozenTargetRoleId === LEAD_ROLE_ID
        ? settings.leadCapability
        : frozenTargetRoleId
          ? activeRoles.find((role) => role.id === frozenTargetRoleId)?.capability
          : undefined
    if (options?.writeLeaseWait) {
      const route = input.route ?? prefix.route
      const writer =
        explicitRole ??
        (route?.type === 'agent' && route.agentId === actor && actor !== settings.leadAgentId
          ? activeRoles.find((role) => role.id === frozenTargetRoleId)
          : undefined)
      if (
        !writer ||
        writer.id !== frozenTargetRoleId ||
        writer.agentId !== actor ||
        writer.capability !== 'write' ||
        writer.definitionRevision !== options.writeLeaseWait.definitionRevision ||
        task ||
        workflowCommand ||
        isExternalOrigin
      )
        throw new RunOperationConflictError('The queued writer changed before receipt.')
    }
    const frozenPlanReviewerRoleId =
      prefix.pact === 'plan' && explicitRole ? explicitRole.id : undefined
    const frozenParallelTargets =
      prefix.roleSlugs && prefix.roleSlugs.length > 1 && !prefix.pact && !prefix.btw
        ? (() => {
            const resolved = prefix.roleSlugs
              .map((slug) => activeRoles.find((r) => r.slug === slug))
              .filter(
                (r): r is (typeof activeRoles)[number] =>
                  r !== undefined && r.capability === 'read_only',
              )
            return resolved.length === prefix.roleSlugs.length
              ? resolved.map((r) => ({ roleId: r.id, roleSlug: r.slug, agentId: r.agentId }))
              : undefined
          })()
        : undefined
    if (
      input.independentReview &&
      (workflowCommand ||
        inTaskReview ||
        originSideChat ||
        originCrossSession ||
        input.replyToDecision ||
        input.replaceTask ||
        input.askOnly ||
        frozenQueueRoute?.type === 'all' ||
        session.parentSessionId !== null ||
        !frozenTargetRoleId ||
        frozenTargetRoleId === LEAD_ROLE_ID ||
        frozenTargetRoleCapability !== 'read_only')
    )
      throw new RunOperationConflictError('Independent review requires a direct read-only role.')
    if (input.resumeFromRunId) {
      if (
        workflowCommand ||
        inTaskReview ||
        originSideChat ||
        originCrossSession ||
        input.replyToDecision ||
        input.replaceTask ||
        input.askOnly ||
        frozenParallelTargets ||
        frozenQueueRoute?.type === 'all' ||
        session.parentSessionId !== null ||
        !frozenTargetRoleId ||
        frozenTargetRoleId === LEAD_ROLE_ID ||
        frozenTargetRoleCapability !== 'read_only'
      ) {
        throw new RunOperationConflictError(
          'Resuming a read-only review thread is only supported for direct single-role follow-ups.',
        )
      }
      const resumePolicy = resolveRoleExecutionPolicy({
        roleId: frozenTargetRoleId,
        capability: frozenTargetRoleCapability,
        turnWriteAccess: 'read_only',
        invocation: {
          kind: 'direct',
          independentReview: input.independentReview,
          resumeFromRunId: input.resumeFromRunId,
        },
        isSideChat: session.parentSessionId !== null,
      })
      if (!resumePolicy.ok) {
        throw new RunOperationConflictError(resumePolicy.message)
      }
      const resolvedResume = resolveDelegationResumeTargetTx(repo.database, {
        sessionId: input.sessionId,
        resumeFromRunId: input.resumeFromRunId,
        targetRole: {
          id: frozenTargetRoleId,
          slug: frozenTargetRoleSlug ?? frozenTargetRoleId,
          agentId: actor,
          capability: frozenTargetRoleCapability,
        },
        checkActiveCollision: true,
      })
      if (!resolvedResume.ok) {
        throw new RunOperationConflictError(resolvedResume.message)
      }
    }
    const now = new Date().toISOString()
    const superseded =
      !session.parentSessionId &&
      !isExternalOrigin &&
      !inTaskReview &&
      !input.replyToDecision &&
      !askOnly
        ? supersedeUnstartedWriteDelegationsForUserInputTx(
            repo,
            repo.database,
            input.sessionId,
            now,
            { anchorRunId },
          )
        : undefined
    const receiptAnchor =
      options?.writeLeaseWait && !anchorRunId
        ? input.clientMessageId
        : (anchorRunId ??
          task?.runId ??
          repo.database
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(
              and(
                eq(agentRuns.sessionId, input.sessionId),
                inArray(agentRuns.status, [...activeRunStatuses]),
              ),
            )
            .get()?.id ??
          input.clientMessageId)
    const universal =
      options?.universalSkillInvocation &&
      frozenUniversalSkillInvocationSchema.parse(options.universalSkillInvocation)
    const metadata = JSON.stringify(
      collaborationReceivedMetadataSchema.parse({
        ...superseded,
        workflowCommand,
        ...(inTaskReview ? { inTaskReview: true } : {}),
        ...(input.routeIntent ? { routeIntent: input.routeIntent } : {}),
        replyIntentBasis: intent,
        ...(options?.remoteRestricted ? { remoteRestricted: true } : {}),
        skills: input.skills ?? [],
        ...(universal
          ? {
              queuedUniversalSkills:
                receiptAnchor === input.clientMessageId
                  ? saveQueuedSkillDocument(
                      repo,
                      input.sessionId,
                      input.clientMessageId,
                      JSON.stringify(universal),
                    )
                  : repo.saveCollaborationDocument(receiptAnchor, JSON.stringify(universal)),
            }
          : {}),
        imageIds: images.map((v) => v.id),
        ...(terminalAttachments ? { terminalAttachments } : {}),
        ...(conversationAttachments ? { conversationAttachments } : {}),
        commentIds: [],
        batchId: input.batchId ?? input.clientMessageId,
        freezeDrafts,
        route: frozenQueueRoute,
        ...(frozenTargetRoleId ? { targetRoleId: frozenTargetRoleId } : {}),
        ...(frozenTargetRoleSlug ? { targetRoleSlug: frozenTargetRoleSlug } : {}),
        ...(frozenTargetRoleCapability ? { targetRoleCapability: frozenTargetRoleCapability } : {}),
        ...(frozenParallelTargets ? { parallelTargets: frozenParallelTargets } : {}),
        ...(input.independentReview ? { independentReview: true as const } : {}),
        ...(input.resumeFromRunId ? { resumeFromRunId: input.resumeFromRunId } : {}),
        ...(frozenPlanReviewerRoleId ? { planReviewerRoleId: frozenPlanReviewerRoleId } : {}),
        replyToDecision: input.replyToDecision,
        replaceTask: input.replaceTask,
        ...(originSideChat ? { originSideChat } : {}),
        ...(originCrossSession ? { originCrossSession } : {}),
        ...(initialQueueReasonCode ? { pauseReasonCode: initialQueueReasonCode } : {}),
        ...(initialQueueReasonKey ? { pauseReasonKey: initialQueueReasonKey } : {}),
        ...(options?.writeLeaseWait ? { writeLeaseWait: options.writeLeaseWait } : {}),
        ...(allowBackgroundWait ? { allowBackgroundWait: true } : {}),
        ...(allowFinalizationWait ? { allowFinalizationWait: true } : {}),
      }),
    )
    if (Buffer.byteLength(metadata) > 64 * 1024)
      throw new RunOperationConflictError('Received metadata exceeds 64 KiB.')
    const queuedReturnId =
      input.returnedInputOperationId ??
      (!isExternalOrigin && freezeDrafts
        ? repo.rebuildInputRecovery(input.sessionId)?.operationId
        : undefined)
    let withdrewPendingReturnedBatch = false
    if (queuedReturnId) {
      withdrewPendingReturnedBatch = consumeReturnedInputReceiptTx(repo, {
        sessionId: input.sessionId,
        operationId: queuedReturnId,
        replacementMessageId: input.clientMessageId,
        explicitReturnOperation: Boolean(input.returnedInputOperationId),
        reason: input.returnedInputOperationId ? 'returned_input_queued' : 'new_input_queued',
      })
    }
    const effectiveTask =
      task && withdrewPendingReturnedBatch
        ? (() => {
            const refreshed = collaboration(repo, input.sessionId)
            return refreshed && refreshed.id === task.id && refreshed.status !== 'complete'
              ? refreshed
              : undefined
          })()
        : task
    repo.freezeInputBatch({
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      commentsRevision: session.commentsRevision,
      actor,
      ...(effectiveTask && !askOnly ? { taskId: effectiveTask.id } : {}),
      inputId,
      ...(isExternalOrigin ? { pendingReceiptId: input.clientMessageId } : {}),
      preserveDraftComments: !freezeDrafts,
      ...(input.batchId ? { batchId: input.batchId } : {}),
    })
    repo.database
      .insert(collaborationInputs)
      .values({
        id: input.clientMessageId,
        sessionId: input.sessionId,
        taskId: effectiveTask?.id ?? null,
        anchorRunId: receiptAnchor,
        preview: repo.receivedBodyPreview(body.id),
        queueRevision: session.queueRevision + 1,
        queueState: initialQueueState,
        queueReason: initialQueueReason,
        inputId,
        digest: body.hash,
        actor,
        policy,
        metadataJson: metadata,
        state: 'accepted',
        createdAt: now,
        deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
      })
      .run()
    repo.database
      .update(conversationBodyInputs)
      .set({ pendingReceiptId: input.clientMessageId })
      .where(eq(conversationBodyInputs.id, inputId))
      .run()
    if (commentCount && !isExternalOrigin)
      repo.database
        .update(anchoredComments)
        .set({ pendingReceiptId: input.clientMessageId })
        .where(
          and(
            eq(anchoredComments.sessionId, input.sessionId),
            isNull(anchoredComments.sentWithMessageId),
            isNull(anchoredComments.pendingReceiptId),
          ),
        )
        .run()
    if (images.length)
      repo.database
        .update(conversationImageAssets)
        .set({ pendingReceiptId: input.clientMessageId, committed: true })
        .where(
          inArray(
            conversationImageAssets.id,
            images.map((v) => v.id),
          ),
        )
        .run()
    repo.database
      .update(sessions)
      .set({
        commentsRevision: isExternalOrigin
          ? session.commentsRevision
          : session.commentsRevision + 1,
        queueRevision: session.queueRevision + 1,
        queuePauseReason: initialQueueReason,
      })
      .where(eq(sessions.id, input.sessionId))
      .run()
    if (options?.syncMainOperationId && originSideChat) {
      finalizeMainSyncBackReceipt(repo.database, {
        operationId: options.syncMainOperationId,
        sideChatId: originSideChat.sideChatId,
        parentSessionId: input.sessionId,
        cutoffId: originSideChat.cutoffId,
        disposition: 'queued',
        mainMessageId: null,
        queuedOperationId: input.clientMessageId,
      })
    }
    if (input.queueReturnOperationId) {
      repo.requireInstalledQueueReturn(input.sessionId, input.queueReturnOperationId)
      repo.consumeQueuedReturn(input.sessionId, input.queueReturnOperationId)
    }
    if (effectiveTask && !workflowCommand && !inTaskReview) {
      repo.registerWorkflowInput(input.sessionId, input.clientMessageId, askOnly)
    }
    const handoffUpdatedRunIds = input.leadHandoffRunId
      ? handOffLeadHandoffProposalTx(repo.database, input.sessionId, input.leadHandoffRunId)
      : []
    const patchRuns = [
      ...(task ? [repo.findRun(task.runId)] : []),
      ...handoffUpdatedRunIds.filter((id) => id !== task?.runId).map((id) => repo.findRun(id)),
    ].filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    return repo.createPatch(input.sessionId, {
      receivedInputIds: [input.clientMessageId],
      ...(waitingForWork ? { queuedInputIds: [input.clientMessageId] } : {}),
      resync: { messages: false, drafts: !isExternalOrigin, activityRunIds: [] },
      runs: patchRuns,
      comments: {
        revision: isExternalOrigin ? session.commentsRevision : session.commentsRevision + 1,
        upserts: [],
        removedIds:
          !isExternalOrigin && input.commentIds.length <= MAX_COMMENTS_PER_MESSAGE
            ? input.commentIds
            : [],
      },
    })
  })
}

export function pendingCollaborationInputs(
  repo: ConversationRepositoryHost,
  cursor?: { createdAt: string; id: string },
  limit = 16,
) {
  const safeLimit = Math.max(1, Math.min(limit, 64))
  return repo.database
    .select({
      sessionId: collaborationInputs.sessionId,
      id: collaborationInputs.id,
      queueRevision: collaborationInputs.queueRevision,
      deadline: collaborationInputs.deadline,
      createdAt: collaborationInputs.createdAt,
    })
    .from(collaborationInputs)
    .where(
      and(
        eq(collaborationInputs.state, 'accepted'),
        eq(collaborationInputs.queueState, 'queued'),
        cursor
          ? sql`(${collaborationInputs.createdAt} > ${cursor.createdAt} OR (${collaborationInputs.createdAt} = ${cursor.createdAt} AND ${collaborationInputs.id} > ${cursor.id}))`
          : undefined,
      ),
    )
    .orderBy(asc(collaborationInputs.createdAt), asc(collaborationInputs.id))
    .limit(safeLimit)
    .all()
}

export function readReceivedInput(repo: ConversationRepositoryHost, sessionId: string) {
  const input = receivedCollaborationInput(repo, sessionId)
  if (!input) return undefined
  const body = repo.database
    .select()
    .from(conversationBodyInputs)
    .where(eq(conversationBodyInputs.id, input.inputId))
    .get()
  if (!body || !body.sealed || body.hash !== input.digest)
    throw new RunOperationConflictError('The received body is unavailable.')
  const read = repo.readBody(body, true)
  if (read.hash !== input.digest) throw new RunOperationConflictError('The received body changed.')
  const metadata = storedReceivedMetadata(input.metadataJson)
  const frozen = metadata.queuedUniversalSkills
  const universalSkillInvocation =
    frozen &&
    ('entries' in frozen
      ? frozen
      : frozenUniversalSkillInvocationSchema.parse(
          JSON.parse(
            input.anchorRunId === input.id
              ? queuedSkillDocumentText(repo, sessionId, input.id, frozen)
              : repo.collaborationDocumentText(sessionId, frozen),
          ),
        ))
  return {
    universalSkillInvocation,
    ...input,
    manuallyResumed: Boolean(
      repo.database
        .select({ id: conversationQueueOperations.id })
        .from(conversationQueueOperations)
        .where(
          and(
            eq(conversationQueueOperations.sessionId, sessionId),
            eq(conversationQueueOperations.inputId, input.id),
            eq(conversationQueueOperations.kind, 'resume'),
            eq(conversationQueueOperations.state, 'complete'),
          ),
        )
        .orderBy(desc(conversationQueueOperations.createdAt))
        .limit(1)
        .get(),
    ),
    content: read.text,
    metadata,
    comments: [] as AnchoredComment[],
    inputBatchRef: repo.database
      .select()
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.clientMessageId, input.id))
      .get(),
  }
}

export function setReceivedInputState(
  repo: ConversationRepositoryHost,
  sessionId: string,
  state: 'accepted' | 'blocked' | 'cancelled',
  receiptId?: string,
): ConversationPatch {
  return repo.database.transaction(() => {
    const row = receiptId
      ? repo.database
          .select()
          .from(collaborationInputs)
          .where(
            and(
              eq(collaborationInputs.id, receiptId),
              eq(collaborationInputs.sessionId, sessionId),
            ),
          )
          .get()
      : receivedCollaborationInput(repo, sessionId)
    if (!row || row.state === 'materialized') {
      if (receiptId)
        throw new RunOperationConflictError('This received input is no longer available.')
      return repo.metadataPatch(sessionId)
    }
    if (row.queueState === 'dispatching' || row.queueState === 'unknown')
      return repo.metadataPatch(sessionId)
    if (state !== 'cancelled' && row.state === 'cancelled')
      throw new RunOperationConflictError(
        'Cancelled input cannot be reauthorized. Send a new message.',
      )
    repo.database
      .update(collaborationInputs)
      .set({
        state,
        ...(state === 'blocked'
          ? {
              queueState: 'paused' as const,
              queueReason: 'Automatic queue delivery is paused. Resume when ready.',
            }
          : state === 'cancelled'
            ? { queueState: 'removed' as const }
            : {}),
        deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
      })
      .where(eq(collaborationInputs.id, row.id))
      .run()
    if (state === 'cancelled') {
      const batch = repo.database
        .select({ id: conversationInputBatches.id })
        .from(conversationInputBatches)
        .where(eq(conversationInputBatches.clientMessageId, row.id))
        .get()
      if (batch) withdrawInputBatch(repo, batch.id)
    }
    repo.advanceQueue(sessionId)
    const task = collaboration(repo, sessionId)
    if (task) {
      task.revision++
      saveCollaboration(repo, task)
    }
    return repo.metadataPatch(sessionId)
  })
}

function recoverUnsentPlanQuestions(repo: ConversationRepositoryHost): void {
  // Only current tasks can still own a pending question. A terminal Run can be
  // saved just before the Utility settles its workflow input.
  let afterSession = ''
  for (;;) {
    const rows = repo.database
      .select({ sessionId: collaborationTasks.sessionId, runId: agentRuns.id })
      .from(collaborationTasks)
      .innerJoin(
        agentRuns,
        sql`${agentRuns.id}=json_extract(${collaborationTasks.stateJson}, '$.runId')`,
      )
      .innerJoin(workflowTurns, eq(workflowTurns.runId, agentRuns.id))
      .where(
        and(
          sql`${collaborationTasks.active} = 1`,
          gt(collaborationTasks.sessionId, afterSession),
          eq(workflowTurns.taskId, collaborationTasks.id),
          eq(workflowTurns.applied, false),
          inArray(agentRuns.status, ['failed', 'interrupted']),
          inArray(agentRuns.dispatchPhase, ['not_sent', 'rejected']),
          sql`json_extract(${workflowTurns.authorizationJson}, '$.replyIntentBasis.kind') = 'ask_only'`,
        ),
      )
      .orderBy(asc(collaborationTasks.sessionId))
      .limit(25)
      .all()
    if (!rows.length) return
    for (const { runId } of rows) {
      const run = repo.findRun(runId)
      if (run && workflowInputWasNotSent(repo, run))
        finishCollaboration(repo, runId, false, 'The question was never sent.')
    }
    afterSession = rows.at(-1)!.sessionId
  }
}

function recoverUnsentWorkflowTurns(repo: ConversationRepositoryHost): void {
  let afterSession = ''
  for (;;) {
    const rows = repo.database
      .select({ sessionId: collaborationTasks.sessionId, runId: agentRuns.id })
      .from(collaborationTasks)
      .innerJoin(
        agentRuns,
        sql`${agentRuns.id}=json_extract(${collaborationTasks.stateJson}, '$.runId')`,
      )
      .innerJoin(workflowTurns, eq(workflowTurns.runId, agentRuns.id))
      .where(
        and(
          sql`${collaborationTasks.active} = 1`,
          gt(collaborationTasks.sessionId, afterSession),
          eq(workflowTurns.taskId, collaborationTasks.id),
          eq(workflowTurns.applied, false),
          inArray(agentRuns.status, ['failed', 'interrupted']),
          inArray(agentRuns.dispatchPhase, ['not_sent', 'rejected']),
          sql`coalesce(json_extract(${workflowTurns.authorizationJson}, '$.replyIntentBasis.kind'), '') <> 'ask_only'`,
        ),
      )
      .orderBy(asc(collaborationTasks.sessionId))
      .limit(25)
      .all()
    if (!rows.length) return
    for (const { runId } of rows) {
      const run = repo.findRun(runId)
      if (run && workflowInputWasNotSent(repo, run))
        finishCollaboration(repo, runId, false, 'Application restarted before sending the turn.')
    }
    afterSession = rows.at(-1)!.sessionId
  }
}

export function recoverCollaborationTasks(repo: ConversationRepositoryHost): void {
  reconcileCollaborationActionReceipts(repo)
  // A saved grant is audit history, never a queue to resume after restart.
  repo.database
    .update(collaborationActionReceipts)
    .set({ state: 'cancelled', active: false, updatedAt: new Date().toISOString() })
    .where(eq(collaborationActionReceipts.state, 'available'))
    .run()
  repo.database
    .update(collaborationInputs)
    .set({
      queueState: 'paused',
      queueReason: 'Application restarted before delivery began. Resume when ready.',
    })
    .where(
      sql`${collaborationInputs.id} IN (SELECT q.input_id FROM conversation_queue_operations q WHERE q.kind='steer' AND q.state='prepared')`,
    )
    .run()
  repo.database
    .update(conversationQueueOperations)
    .set({ state: 'refused' })
    .where(
      and(
        eq(conversationQueueOperations.kind, 'steer'),
        eq(conversationQueueOperations.state, 'prepared'),
      ),
    )
    .run()
  repo.database
    .update(collaborationInputs)
    .set({
      queueState: 'paused',
      queueReason: 'Application restarted. Resume the queue when ready.',
    })
    .where(
      and(
        inArray(collaborationInputs.state, ['accepted', 'blocked']),
        inArray(collaborationInputs.queueState, ['queued', 'paused']),
      ),
    )
    .run()
  repo.database
    .update(collaborationInputs)
    .set({
      queueState: 'unknown',
      queueReason: 'Delivery was interrupted. Resolve the original delivery before continuing.',
    })
    .where(
      and(
        inArray(collaborationInputs.state, ['accepted', 'blocked']),
        eq(collaborationInputs.queueState, 'dispatching'),
      ),
    )
    .run()
  repo.database
    .update(conversationQueueOperations)
    .set({ state: 'unknown' })
    .where(
      and(
        eq(conversationQueueOperations.kind, 'steer'),
        eq(conversationQueueOperations.state, 'possibly_sent'),
      ),
    )
    .run()
  repo.database
    .update(sessions)
    .set({
      queuePauseReason: 'Application restarted. Resume the queue when ready.',
      queueRevision: sql`${sessions.queueRevision} + 1`,
    })
    .where(
      sql`${sessions.id} IN (SELECT i.session_id FROM collaboration_inputs i WHERE i.state IN ('accepted','blocked'))`,
    )
    .run()
  // First revert any terminated, confirmed-unstarted Lead resume runs whose delegation batch
  // still points at `resumeLeadRunId`, restoring workflow parent run anchors before generic
  // unsent workflow turn cleanup runs, and finalize any interrupted Layer-3 Git audits.
  recoverUnstartedDelegationResumeLeadRuns(repo)
  recoverInterruptedReadOnlyGitAudits(repo)
  // Cancel unstarted/unrecoverable delegations across restart and clear expired pending
  // clarification prompts (preserving answered Q&A history), while preserving already-settled
  // specialist runs (including `unknown` native effects) and `pending_lead` rows with an
  // already-committed Lead clarification micro-turn so startup reconciliation can settle/consume
  // them cleanly once without dropping committed work or reviving Stop-revoked batches.
  const restartNow = new Date().toISOString()
  const preservedRunningDelegation = sql`(
    ${roleDelegations.status} = 'running'
    AND NOT EXISTS (
      SELECT 1 FROM agent_event_journal ev
      WHERE ev.session_id = ${roleDelegations.sessionId}
        AND ev.event_type = 'delegation.resume_revoked_by_stop'
        AND json_extract(ev.payload, '$.delegationId') = ${roleDelegations.id}
    )
    AND (
      (
        json_extract(${roleDelegations.clarificationJson}, '$.status') = 'pending_lead'
        AND EXISTS (
          SELECT 1 FROM agent_runs lr
          WHERE lr.session_id = ${roleDelegations.sessionId}
            AND lr.delegation_id = ${roleDelegations.id}
            AND lr.role_id = ${LEAD_ROLE_ID}
            AND lr.role_persistence = 'ephemeral_cold'
            AND lr.status IN ('completed', 'failed', 'interrupted')
            AND coalesce(lr.failure_kind, '') <> 'user_stopped'
            AND coalesce(lr.native_effects_state, 'settled') <> 'pending'
            AND NOT EXISTS (
              SELECT 1 FROM agent_event_journal ev
              WHERE ev.run_id = lr.id
                AND ev.event_type = 'run.interrupted'
                AND (json_extract(ev.payload, '$.userStopped') = 1 OR json_extract(ev.payload, '$.failureKind') = 'user_stopped')
            )
        )
      )
      OR (
        (${roleDelegations.clarificationJson} IS NULL OR json_extract(${roleDelegations.clarificationJson}, '$.status') NOT IN ('pending_lead', 'pending_user'))
        AND ${roleDelegations.specialistRunId} IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM agent_runs sr
          WHERE sr.id = ${roleDelegations.specialistRunId}
            AND sr.status IN ('completed', 'failed', 'interrupted')
            AND coalesce(sr.failure_kind, '') <> 'user_stopped'
            AND coalesce(sr.native_effects_state, 'settled') <> 'pending'
            AND NOT EXISTS (
              SELECT 1 FROM agent_event_journal ev
              WHERE ev.run_id = sr.id
                AND ev.event_type = 'run.interrupted'
                AND (json_extract(ev.payload, '$.userStopped') = 1 OR json_extract(ev.payload, '$.failureKind') = 'user_stopped')
            )
        )
      )
    )
  )`
  repo.database
    .update(roleDelegations)
    .set({
      approvalPromptJson: null,
      status: 'cancelled',
      declineCode: 'application_restarted',
      clarificationJson: sql`CASE WHEN json_extract(${roleDelegations.clarificationJson}, '$.status') IN ('pending_user', 'pending_lead') THEN NULL ELSE ${roleDelegations.clarificationJson} END`,
      resumeClaimedAt: restartNow,
      updatedAt: restartNow,
    })
    .where(
      and(
        inArray(roleDelegations.status, [
          'queued_on_turn',
          'awaiting_approval',
          'approved',
          'running',
        ]),
        sql`NOT ${preservedRunningDelegation}`,
      ),
    )
    .run()
  repo.database
    .update(roleDelegations)
    .set({
      resumeClaimedAt: restartNow,
      resumeFailedAt: restartNow,
      resumeFailureReason: 'restart_interrupted',
      updatedAt: restartNow,
    })
    .where(
      and(
        inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
        isNull(roleDelegations.resumeClaimedAt),
        isNull(roleDelegations.resumeLeadRunId),
      ),
    )
    .run()
  // Reconcile active workflow `awaitingDelegationId` anchors by fan-out batch: if the anchor row
  // was cancelled while a same-batch sibling was preserved as `running` (already-committed
  // specialist run awaiting startup settlement), repoint the anchor to that preserved sibling so
  // batch retry eligibility survives restart instead of being dropped.
  const anchoredTasks = repo.database
    .select({
      sessionId: collaborationTasks.sessionId,
    })
    .from(collaborationTasks)
    .where(
      and(
        eq(collaborationTasks.active, true),
        sql`json_extract(${collaborationTasks.stateJson}, '$.protocol') = ${COLLABORATION_PROTOCOL}`,
        sql`json_extract(${collaborationTasks.stateJson}, '$.status') <> 'complete'`,
        sql`json_extract(${collaborationTasks.stateJson}, '$.awaitingDelegationId') IS NOT NULL`,
      ),
    )
    .all()
  for (const anchored of anchoredTasks) {
    const task = collaboration(repo, anchored.sessionId)
    if (!task?.awaitingDelegationId || task.status === 'complete' || task.ending) continue
    const anchorRow = repo.database
      .select({
        id: roleDelegations.id,
        status: roleDelegations.status,
        fanoutBatchId: roleDelegations.fanoutBatchId,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.id, task.awaitingDelegationId),
          eq(roleDelegations.sessionId, anchored.sessionId),
        ),
      )
      .get()
    if (anchorRow?.status === 'running') continue
    const preservedSibling = anchorRow?.fanoutBatchId
      ? repo.database
          .select({ id: roleDelegations.id })
          .from(roleDelegations)
          .where(
            and(
              eq(roleDelegations.sessionId, anchored.sessionId),
              eq(roleDelegations.fanoutBatchId, anchorRow.fanoutBatchId),
              eq(roleDelegations.status, 'running'),
            ),
          )
          .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
          .limit(1)
          .get()
      : undefined
    if (preservedSibling) {
      saveCollaboration(repo, {
        ...task,
        awaitingDelegationId: preservedSibling.id,
      })
    } else {
      saveCollaboration(repo, {
        ...task,
        awaitingDelegationId: undefined,
        ...(!task.openMode ? { nextStage: 'plan' as const } : {}),
      })
    }
  }
  recoverUnsentWorkflowTurns(repo)
  // Keep native outcome/current work intact; unfinished automation restarts paused.
  const limitPaused = sql`(json_extract(${collaborationTasks.stateJson}, '$.automation') = 'paused' AND json_extract(${collaborationTasks.stateJson}, '$.pauseReason') = 'limit' AND json_extract(${collaborationTasks.stateJson}, '$.kind') = 'plan' AND json_extract(${collaborationTasks.stateJson}, '$.stage') IN ('plan', 'reply') AND json_extract(${collaborationTasks.stateJson}, '$.status') = 'waiting' AND json_extract(${collaborationTasks.stateJson}, '$.pendingWork') IS NULL AND json_extract(${collaborationTasks.stateJson}, '$.inputProcessing.pending') IS NULL)`
  repo.database
    .update(collaborationTasks)
    .set({
      stateJson: sql`json_set(${collaborationTasks.stateJson}, '$.automation', 'paused', '$.pauseReason', CASE WHEN ${limitPaused} THEN 'limit' ELSE 'restart' END, '$.revision', json_extract(${collaborationTasks.stateJson}, '$.revision') + 1, '$.notice', CASE WHEN json_extract(${collaborationTasks.stateJson}, '$.inputProcessing.pending') IS NOT NULL THEN coalesce(json_extract(${collaborationTasks.stateJson}, '$.notice'), 'Check the previous reply, then send a follow-up before continuing.') WHEN ${limitPaused} THEN coalesce(json_extract(${collaborationTasks.stateJson}, '$.notice'), 'Plan review limit reached.') ELSE 'Application restarted. Check the original execution, then continue collaboration.' END)`,
    })
    .where(
      and(
        eq(collaborationTasks.active, true),
        sql`json_extract(${collaborationTasks.stateJson}, '$.protocol') = ${COLLABORATION_PROTOCOL}`,
        sql`json_extract(${collaborationTasks.stateJson}, '$.status') <> 'complete'`,
      ),
    )
    .run()
  recoverUnsentPlanQuestions(repo)
  recoverIncompleteSyncMainOperations(repo.database)
  // Reconcile pre-upgrade returned-input receipts (`pending`/`installed`) whose provably unsent
  // batch is still referenced by an active task (bounded scan; idempotent `withdrawInputBatch`).
  const legacyReturnedRows = repo.database
    .select({
      sessionId: nativeRebuildOperations.sessionId,
      returnedInputJson: nativeRebuildOperations.returnedInputJson,
    })
    .from(nativeRebuildOperations)
    .innerJoin(
      collaborationTasks,
      and(
        eq(collaborationTasks.sessionId, nativeRebuildOperations.sessionId),
        eq(collaborationTasks.active, true),
      ),
    )
    .where(
      and(
        eq(nativeRebuildOperations.stage, 'completed'),
        isNotNull(nativeRebuildOperations.returnedInputJson),
      ),
    )
    .limit(128)
    .all()
  for (const row of legacyReturnedRows) {
    if (!row.returnedInputJson) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(row.returnedInputJson)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const state = Reflect.get(parsed, 'state')
    const runId = Reflect.get(parsed, 'runId')
    const batchRef = Reflect.get(parsed, 'inputBatchRef')
    const batchId = batchRef && typeof batchRef === 'object' ? Reflect.get(batchRef, 'id') : null
    if (
      (state !== 'pending' && state !== 'installed') ||
      typeof runId !== 'string' ||
      typeof batchId !== 'string'
    ) {
      continue
    }
    const run = repo.findRun(runId)
    if (!run || !workflowInputWasNotSent(repo, run)) continue
    withdrawInputBatch(repo, batchId)
  }
}
