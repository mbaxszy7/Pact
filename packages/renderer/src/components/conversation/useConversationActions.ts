import type { QueryClient } from '@tanstack/react-query'

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'

import type {
  ConversationAttachmentSnapshot,
  ConversationPage,
  ConversationQueueActionInput,
  ConversationSendInput,
  ConversationStopInput,
  RevokeDelegationPolicyInput,
  SessionRoleDelegationRespondInput,
  ComposerSkillSelection,
  TerminalAttachmentSnapshot,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import { resolveActiveRoles, resolveRoleById } from '@pact/contracts'

import type { SessionCatalogCache } from '../workspace/session-catalog-cache'
import type { ComposerResidencyStore } from './composer-residency-store'
import type { ConversationProjectionController } from './conversation-projection-controller'

import { useI18n } from '../../i18n/LocaleProvider'
import { RpcError, sessionWorkspaceQueryKeys, unwrapRpcResult } from '../../query-client'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'
import { assertComposerEditLengths, composerEncodedTextBytes } from './composer-capacity'
import { composerRouteIntent } from './composer-document'
import {
  bodyTextEncoder,
  EMPTY_COMPOSER_CONVERSATIONS,
  EMPTY_COMPOSER_IMAGES,
  EMPTY_COMPOSER_TERMINALS,
  formatDecisionAnswers,
  hasDecisionAnswers,
  INLINE_INPUT_BYTES,
  MAX_PENDING_SYNC_MAIN_SESSIONS,
  releasePreparedInput,
  sameDecision,
  sameSyncMainPayload,
  sha256Hex,
  toWireConversationAttachmentDraft,
  toWireTerminalAttachmentDraft,
  uploadLargeConversationInput,
  type CommentDraftInputWithoutRevision,
  type CommentDraftSaveOutcome,
  type ComposerConversationAttachmentDraft,
  type ComposerTerminalAttachmentDraft,
  type ConversationComposerDraft,
  type ConversationComposerMention,
  type DecisionReplyContext,
  type PendingSubmission,
  type PendingSyncMain,
  type ReturnedInputRead,
} from './conversation-draft-helpers'

export interface ConversationActionsHost {
  readonly sessionId: string | undefined
  readonly visible: boolean
  readonly onNotice: (message: string) => void
  readonly onErrorNotice: (message: string) => void
  readonly onInfoNotice: (message: string) => void
  readonly onRemoteConnectionBlocked?: (() => void) | undefined
  readonly queryClient: QueryClient
  readonly composerStore: ComposerResidencyStore
  readonly projection: ConversationProjectionController
  readonly refetchConversation: (options?: {
    cancelRefetch?: boolean
  }) => Promise<{ isError: boolean }>
}

/**
 * Cohesive React hook owning all conversation write operations, queue & return-to-composer
 * flows, side-chat sync-back, prepared-information cancellation, and native interaction responses.
 */
function snapshotToTerminalDraft(
  snap: import('@pact/contracts').TerminalAttachmentSnapshot,
): ComposerTerminalAttachmentDraft {
  const draft: ComposerTerminalAttachmentDraft = {
    attachmentId: crypto.randomUUID(),
    terminalId: snap.terminalId,
    title: snap.title,
    ...(snap.defaultTitleIndex ? { defaultTitleIndex: snap.defaultTitleIndex } : {}),
    cwd: snap.cwd,
    state: snap.state,
    exitCode: snap.exitCode,
    capturedText: snap.excerpt,
    capturedTruncated: snap.truncated,
    capturedAt: snap.capturedAt,
    tailStatus: 'ready',
  }
  if (snap.worktreeBranch !== undefined) draft.worktreeBranch = snap.worktreeBranch
  if (snap.command !== undefined) draft.command = snap.command
  return draft
}

function snapshotToConversationDraft(
  snap: ConversationAttachmentSnapshot,
): ComposerConversationAttachmentDraft {
  return {
    attachmentId: crypto.randomUUID(),
    sessionId: snap.sessionId,
    projectId: snap.projectId,
    projectName: snap.projectName,
    isCurrentProject: snap.isCurrentProject,
    title: snap.title,
    ...(snap.titlePlaceholderKind ? { titlePlaceholderKind: snap.titlePlaceholderKind } : {}),
    leadAgentId: snap.leadAgentId,
    updatedAt: snap.updatedAt,
  }
}

export function useConversationActions(host: ConversationActionsHost) {
  const { t, tKey } = useI18n()
  const tRef = useRef(t)
  const tKeyRef = useRef(tKey)
  useLayoutEffect(() => {
    tRef.current = t
    tKeyRef.current = tKey
  }, [t, tKey])
  const localizeError = (error: {
    readonly code?: import('@pact/contracts').AppError['code'] | undefined
    readonly remoteFailure?: import('@pact/contracts').RemoteFailure | undefined
    readonly message: string
    readonly messageKey?: string | undefined
    readonly messageParams?: Record<string, string | number | boolean> | undefined
  }): string => formatLocalizedError(error, tKeyRef.current, error.message)
  const {
    sessionId,
    visible,
    onNotice,
    onErrorNotice,
    onRemoteConnectionBlocked,
    composerStore,
    projection,
    refetchConversation,
  } = host

  const composerState = composerStore.getSnapshot()
  const projectionState = projection.getSnapshot()
  const currentOperations = sessionId ? composerState.operationsBySession[sessionId] : undefined
  const sending = Boolean(currentOperations?.sendingOperationId)
  const stopping = Boolean(currentOperations?.stoppingOperationId)
  const composerDraft = sessionId ? composerState.draftsBySession[sessionId] : undefined
  const composer = composerDraft?.text ?? ''
  const composerImages = composerDraft?.images ?? EMPTY_COMPOSER_IMAGES
  const composerTerminals = composerDraft?.terminalAttachments ?? EMPTY_COMPOSER_TERMINALS
  const composerConversations =
    composerDraft?.conversationAttachments ?? EMPTY_COMPOSER_CONVERSATIONS
  const composerMention = composerDraft?.mention
  const restoringInput = composerState.restoringInput
  const windowState = projectionState.window
  const { draftHasMore, draftHasEarlier, draftsReadyRevision } = projectionState

  const queueOperation = useRef<
    { sessionId: string; operationId: string; controller: AbortController } | undefined
  >(undefined)
  const returnAttempt = useRef<string | undefined>(undefined)
  const pendingSyncMainRef = useRef(new Map<string, PendingSyncMain>())
  const pendingSyncInFlightRef = useRef(new Set<string>())
  const disposedRef = useRef(false)
  useEffect(() => {
    disposedRef.current = false
    const pendingSync = pendingSyncMainRef.current
    const inFlight = pendingSyncInFlightRef.current
    return () => {
      disposedRef.current = true
      queueOperation.current?.controller.abort()
      queueOperation.current = undefined
      for (const entry of pendingSync.values()) entry.inputPreparation?.abort()
      pendingSync.clear()
      inFlight.clear()
    }
  }, [])

  const activeScopeKey = projectionState.scopeKey ?? 'local'
  const prevScopeKeyRef = useRef(activeScopeKey)
  useLayoutEffect(() => {
    if (prevScopeKeyRef.current === activeScopeKey) return
    prevScopeKeyRef.current = activeScopeKey
    queueOperation.current?.controller.abort()
    queueOperation.current = undefined
    for (const entry of pendingSyncMainRef.current.values()) {
      entry.inputPreparation?.abort()
    }
  }, [activeScopeKey])

  const send = async (
    composerSnapshot: string,
    commentIds: string[],
    route?: NonNullable<ConversationSendInput['route']>,
    skills?: ComposerSkillSelection[],
    decision?: DecisionReplyContext,
    replaceTask?: ConversationSendInput['replaceTask'],
    options?: {
      readonly standalone?: boolean | undefined
      readonly leadHandoffRunId?: string | undefined
      readonly independentReview?: ConversationSendInput['independentReview']
      readonly resumeFromRunId?: string | undefined
      readonly resendFreshFromRunId?: string | undefined
    },
  ): Promise<boolean> => {
    const standalone = Boolean(options?.standalone)
    const leadHandoffRunId = options?.leadHandoffRunId
    const requestedIndependentReview =
      decision || standalone ? undefined : options?.independentReview
    const requestedResumeFromRunId = decision || standalone ? undefined : options?.resumeFromRunId
    const requestedResendFreshFromRunId =
      !decision && standalone ? options?.resendFreshFromRunId : undefined
    if (!sessionId || sending || composerStore.getReturnOperation()?.sessionId === sessionId)
      return false
    const original = composerSnapshot.trim()
    const draftAnswers = composerStore.getDraftsBySession()[sessionId]?.decisionAnswers
    if (
      decision &&
      hasDecisionAnswers(draftAnswers) &&
      !sameDecision(draftAnswers?.reference, decision.reference)
    ) {
      onNotice(t('conversation.actions.stale_answers'))
      return false
    }
    const answers =
      decision && draftAnswers && sameDecision(draftAnswers.reference, decision.reference)
        ? formatDecisionAnswers(draftAnswers)
        : ''
    if (decision && !answers) return false
    const content = decision ? `**Replies to your questions**\n\n${answers}` : original
    const submissionSkills = decision ? undefined : skills
    const selectedRoute = decision ? undefined : route
    const images =
      decision || standalone ? [] : (composerStore.getDraftsBySession()[sessionId]?.images ?? [])
    if (images.some((image) => image.status !== 'ready' || !image.image)) {
      onNotice(t('conversation.actions.wait_images'))
      return false
    }
    const imageIds = images.map((entry) => entry.image!.id)
    const terminalAttachments =
      decision || standalone
        ? []
        : (composerStore.getDraftsBySession()[sessionId]?.terminalAttachments ?? []).map(
            toWireTerminalAttachmentDraft,
          )
    const conversationAttachments =
      decision || standalone
        ? []
        : (composerStore.getDraftsBySession()[sessionId]?.conversationAttachments ?? []).map(
            toWireConversationAttachmentDraft,
          )
    const view = projection.getWindow()?.view
    const currentRevision = view?.commentsRevision
    if (currentRevision === undefined) return false
    if (!decision && !standalone && draftsReadyRevision !== currentRevision) {
      composerStore.updateSessionOperations(sessionId, (current) => ({
        ...current,
        error: t('conversation.review_fix.drafts_loading'),
      }))
      return false
    }
    let pending = composerStore.getPendingSubmission(sessionId)
    const samePendingTerminalAttachments = (() => {
      if (!pending) return true
      const pendingDrafts = pending.sourceDocument.terminalAttachments ?? []
      const currentDrafts =
        decision || standalone
          ? []
          : (composerStore.getDraftsBySession()[sessionId]?.terminalAttachments ?? [])
      if (
        pendingDrafts.length > 0 &&
        pendingDrafts.every((item) => Boolean(item.attachmentId)) &&
        currentDrafts.every((item) => Boolean(item.attachmentId))
      ) {
        return (
          pendingDrafts.length === currentDrafts.length &&
          pendingDrafts.every(
            (item, index) => item.attachmentId === currentDrafts[index]?.attachmentId,
          )
        )
      }
      return (
        JSON.stringify(pending.terminalAttachments ?? []) === JSON.stringify(terminalAttachments)
      )
    })()
    const samePendingConversationAttachments = (() => {
      if (!pending) return true
      const pendingDrafts = pending.sourceDocument.conversationAttachments ?? []
      const currentDrafts =
        decision || standalone
          ? []
          : (composerStore.getDraftsBySession()[sessionId]?.conversationAttachments ?? [])
      if (
        pendingDrafts.length > 0 &&
        pendingDrafts.every((item) => Boolean(item.attachmentId)) &&
        currentDrafts.every((item) => Boolean(item.attachmentId))
      ) {
        return (
          pendingDrafts.length === currentDrafts.length &&
          pendingDrafts.every(
            (item, index) => item.attachmentId === currentDrafts[index]?.attachmentId,
          )
        )
      }
      return (
        JSON.stringify(pending.conversationAttachments ?? []) ===
        JSON.stringify(conversationAttachments)
      )
    })()
    const samePendingResend = Boolean(
      pending?.standalone &&
      pending.resendFreshFromRunId &&
      pending.resendFreshFromRunId === requestedResendFreshFromRunId,
    )
    if (
      pending &&
      !samePendingResend &&
      (JSON.stringify(pending.imageIds) !== JSON.stringify(imageIds) ||
        !samePendingTerminalAttachments ||
        !samePendingConversationAttachments ||
        pending.content !== content ||
        JSON.stringify(pending.route) !== JSON.stringify(selectedRoute) ||
        JSON.stringify(pending.skills ?? []) !== JSON.stringify(submissionSkills ?? []) ||
        !sameDecision(pending.replyToDecision, decision?.reference) ||
        pending.askOnly !== undefined ||
        Boolean(pending.standalone) !== standalone ||
        pending.leadHandoffRunId !== leadHandoffRunId ||
        pending.independentReview !== requestedIndependentReview ||
        pending.resumeFromRunId !== requestedResumeFromRunId ||
        pending.resendFreshFromRunId !== requestedResendFreshFromRunId ||
        JSON.stringify(pending.replaceTask) !== JSON.stringify(replaceTask))
    ) {
      // If a pending standalone resend targets a read-only role that has since been retired or
      // changed out of read_only, authoritatively reconcile its receipt before blocking new sends:
      // Utility returns the committed Run if it succeeded before ACK loss, or deterministic CONFLICT
      // without creating a new Run if it never committed.
      const pendingResendRoleId =
        pending.standalone && pending.resendFreshFromRunId
          ? (pending.resendFreshRoleId ??
            view?.runs.find((candidate) => candidate.id === pending!.resendFreshFromRunId)?.roleId)
          : undefined
      const catalogSession = host.queryClient
        .getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
        ?.sessions.find((candidate) => candidate.id === sessionId)
      const rolesConfig = catalogSession?.settings.roles
      const pendingResendRoleActive = Boolean(
        pendingResendRoleId &&
        rolesConfig &&
        resolveRoleById(resolveActiveRoles(rolesConfig), pendingResendRoleId)?.capability ===
          'read_only',
      )
      if (
        pending.standalone &&
        pending.resendFreshFromRunId &&
        pendingResendRoleId &&
        rolesConfig &&
        !pendingResendRoleActive
      ) {
        const reconciled = await window.pact
          .sendConversationMessage({
            sessionId,
            clientMessageId: pending.clientMessageId,
            content: '',
            expectedCommentsRevision: pending.expectedCommentsRevision,
            routeIntent: pending.routeIntent,
            composerRevision: pending.composerRevision,
            commentIds: [],
            freezeDrafts: false,
            batchId: pending.clientMessageId,
            ...(pending.route ? { route: pending.route } : {}),
            resendFreshFromRunId: pending.resendFreshFromRunId,
          })
          .catch(() => undefined)
        const latestPending = composerStore.getPendingSubmission(sessionId)
        if (latestPending?.clientMessageId === pending.clientMessageId) {
          if (reconciled?.ok) {
            if (reconciled.value.sessionId === sessionId) {
              composerStore.settleSubmission(sessionId, pending.clientMessageId)
            }
            projection.cachePatch(reconciled.value)
            return false
          }
          if (
            reconciled &&
            !reconciled.ok &&
            reconciled.error.code !== 'TIMEOUT' &&
            reconciled.error.code !== 'UNCERTAIN'
          ) {
            composerStore.deletePendingSubmission(sessionId)
            pending = undefined
          }
        } else {
          pending = latestPending
        }
      }
      if (pending) {
        pending.acknowledgementError = t('conversation.actions.confirm_previous')
        composerStore.updateSessionOperations(sessionId, (current) => ({
          ...current,
          error: t('conversation.actions.confirm_previous'),
        }))
        return false
      }
    }
    const preserved = pending
    const resendFreshRoleId = requestedResendFreshFromRunId
      ? (preserved?.resendFreshRoleId ??
        view?.runs.find((candidate) => candidate.id === requestedResendFreshFromRunId)?.roleId)
      : undefined
    const expectedCommentsRevision = preserved?.expectedCommentsRevision ?? currentRevision
    const submissionCommentIds = preserved?.commentIds ?? (decision ? [] : commentIds)
    const submissionRoute = preserved ? preserved.route : selectedRoute
    const clientMessageId = preserved?.clientMessageId ?? crypto.randomUUID()
    const operationId = crypto.randomUUID()
    const currentDocument = standalone ? undefined : composerStore.getLatestDraft(sessionId)
    const sourceDocument = standalone
      ? { text: composerSnapshot }
      : (preserved?.sourceDocument ?? currentDocument ?? { text: composerSnapshot })
    const returnedInputOperationId =
      decision || standalone
        ? undefined
        : preserved
          ? preserved.returnedInputOperationId
          : sourceDocument.returnedInputOperationId
    const queueReturnOperationId =
      decision || standalone
        ? undefined
        : preserved
          ? preserved.queueReturnOperationId
          : sourceDocument.queueReturnOperationId
    const observedQueueReturnOperationId =
      decision || standalone || queueReturnOperationId
        ? undefined
        : preserved
          ? preserved.observedQueueReturnOperationId
          : projection.getWindow()?.view.sessionId === sessionId
            ? projection.getWindow()?.view.queue?.returnedInput?.operationId
            : undefined
    const routeIntent = preserved
      ? (preserved.routeIntent ?? 'explicit')
      : decision ||
          returnedInputOperationId ||
          queueReturnOperationId ||
          selectedRoute?.type === 'agent' ||
          selectedRoute?.type === 'all' ||
          !currentDocument ||
          currentDocument.text !== composerSnapshot
        ? 'explicit'
        : composerRouteIntent({ ...sourceDocument, skills: sourceDocument.skills ?? [] })
    const frozen: PendingSubmission = {
      kind: decision ? 'decision' : 'message',
      ...(standalone ? { standalone: true } : {}),
      ...(leadHandoffRunId ? { leadHandoffRunId } : {}),
      ...(requestedIndependentReview ? { independentReview: requestedIndependentReview } : {}),
      ...(requestedResumeFromRunId ? { resumeFromRunId: requestedResumeFromRunId } : {}),
      ...(requestedResendFreshFromRunId
        ? { resendFreshFromRunId: requestedResendFreshFromRunId }
        : {}),
      ...(resendFreshRoleId ? { resendFreshRoleId } : {}),
      sourceDocument,
      imageIds: preserved?.imageIds ?? imageIds,
      ...(preserved?.terminalAttachments?.length
        ? { terminalAttachments: preserved.terminalAttachments }
        : terminalAttachments.length
          ? { terminalAttachments }
          : {}),
      ...(preserved?.conversationAttachments?.length
        ? { conversationAttachments: preserved.conversationAttachments }
        : conversationAttachments.length
          ? { conversationAttachments }
          : {}),
      inputId: preserved?.inputId,
      composerRevision: preserved
        ? (preserved.composerRevision ?? preserved.sourceDocument.revision ?? 0)
        : (sourceDocument.revision ?? 0),
      routeIntent,
      returnedInputOperationId,
      queueReturnOperationId,
      ...(observedQueueReturnOperationId ? { observedQueueReturnOperationId } : {}),
      operationId,
      content,
      composerSnapshot,
      skills: preserved?.skills ?? submissionSkills,
      commentIds: submissionCommentIds,
      expectedCommentsRevision,
      clientMessageId,
      route: submissionRoute,
      replyToDecision: preserved?.replyToDecision ?? decision?.reference,
      replaceTask: preserved?.replaceTask ?? replaceTask,
    }
    if (
      !composerStore.admitResidency(composerStore.getDraftsBySession(), {
        sessionId,
        value: frozen,
      })
    )
      return false
    const originScopeKey = composerStore.getActiveScopeKey()
    composerStore.setPendingSubmission(sessionId, frozen)
    composerStore.updateSessionOperations(sessionId, (current) => ({
      ...current,
      sendingOperationId: operationId,
      error: undefined,
    }))
    let didSubmit = false
    const sendMetadata = {
      sessionId,
      clientMessageId,
      ...(frozen.returnedInputOperationId
        ? { returnedInputOperationId: frozen.returnedInputOperationId }
        : {}),
      ...(frozen.queueReturnOperationId
        ? { queueReturnOperationId: frozen.queueReturnOperationId }
        : {}),
      ...(frozen.observedQueueReturnOperationId
        ? { observedQueueReturnOperationId: frozen.observedQueueReturnOperationId }
        : {}),
      ...(frozen.leadHandoffRunId ? { leadHandoffRunId: frozen.leadHandoffRunId } : {}),
      expectedCommentsRevision,
      routeIntent: frozen.routeIntent,
      composerRevision: frozen.composerRevision,
      ...(frozen.replyToDecision ? { replyToDecision: frozen.replyToDecision } : {}),
      ...(frozen.replaceTask ? { replaceTask: frozen.replaceTask } : {}),
      commentIds: [],
      freezeDrafts: frozen.kind !== 'decision' && !frozen.askOnly && !standalone,
      ...(frozen.askOnly ? { askOnly: frozen.askOnly } : {}),
      batchId: clientMessageId,
      ...(submissionRoute ? { route: submissionRoute } : {}),
      ...(frozen.independentReview ? { independentReview: frozen.independentReview } : {}),
      ...(frozen.resumeFromRunId ? { resumeFromRunId: frozen.resumeFromRunId } : {}),
      ...(frozen.resendFreshFromRunId ? { resendFreshFromRunId: frozen.resendFreshFromRunId } : {}),
      ...(frozen.skills?.length ? { skills: frozen.skills } : {}),
      ...(frozen.imageIds.length ? { imageIds: frozen.imageIds } : {}),
      ...(frozen.terminalAttachments?.length
        ? { terminalAttachments: frozen.terminalAttachments }
        : {}),
      ...(frozen.conversationAttachments?.length
        ? { conversationAttachments: frozen.conversationAttachments }
        : {}),
    }
    const inlineBytes =
      bodyTextEncoder.encode(JSON.stringify({ ...sendMetadata, content: '' })).byteLength +
      composerEncodedTextBytes(content)
    try {
      if (!frozen.inputId && inlineBytes > INLINE_INPUT_BYTES) {
        const controller = new AbortController()
        frozen.inputPreparation = controller
        try {
          frozen.inputId = await uploadLargeConversationInput({
            sessionId,
            clientMessageId,
            content,
            controller,
            cancelErrorMessage: t('conversation.actions.send_cancelled_timeout'),
            startErrorMessage: t('conversation.actions.send_start_failed'),
            appendErrorMessage: t('conversation.actions.send_append_failed'),
            sealErrorMessage: t('conversation.actions.send_seal_failed'),
            cancelledCheckErrorMessage: t('conversation.actions.send_cancelled'),
            onInputId: (id) => {
              frozen.inputId = id
            },
            isCurrent: () =>
              composerStore.getActiveScopeKey() === originScopeKey &&
              composerStore.getPendingSubmission(sessionId) === frozen,
            canReleasePreparedInput: () => composerStore.getActiveScopeKey() === originScopeKey,
          })
        } finally {
          frozen.inputPreparation = undefined
        }
      }
      if (composerStore.getActiveScopeKey() !== originScopeKey) {
        composerStore.runInScope(originScopeKey, () => {
          if (composerStore.getPendingSubmission(sessionId)?.operationId === operationId) {
            composerStore.deletePendingSubmission(sessionId)
          }
        })
        return false
      }
      didSubmit = true
      const result = await window.pact.sendConversationMessage({
        ...sendMetadata,
        content: frozen.inputId ? '' : content,
        ...(frozen.inputId ? { inputId: frozen.inputId } : {}),
      })
      const sameScope = composerStore.getActiveScopeKey() === originScopeKey
      if (!result.ok) {
        let shouldReturnFalse = false
        composerStore.runInScope(originScopeKey, () => {
          const outstanding = composerStore.getPendingSubmission(sessionId)
          if (outstanding?.operationId !== operationId) return
          shouldReturnFalse = true
          if (result.error.code === 'AGENT_CAPACITY') {
            composerStore.deletePendingSubmission(sessionId)
            if (sameScope) onNotice(localizeError(result.error))
            return
          }
          if (result.error.code === 'NATIVE_CONTEXT_RECOVERY_REQUIRED') {
            composerStore.deletePendingSubmission(sessionId)
            return
          }
          if (result.error.code === 'NATIVE_CONTEXT_CHECK_FAILED') {
            composerStore.deletePendingSubmission(sessionId)
            if (sameScope) onErrorNotice(t('conversation.actions.native_check_failed'))
            return
          }
          if (
            result.error.code === 'CONTEXT_TOO_LARGE' ||
            result.error.code === 'CONTEXT_UNAVAILABLE'
          ) {
            composerStore.deletePendingSubmission(sessionId)
            if (sameScope) {
              onErrorNotice(
                result.error.code === 'CONTEXT_TOO_LARGE'
                  ? t('conversation.actions.context_too_large')
                  : t('conversation.actions.context_unavailable'),
              )
            }
            return
          }
          if (result.error.code !== 'TIMEOUT' && result.error.code !== 'UNCERTAIN') {
            composerStore.deletePendingSubmission(sessionId)
          }
          if (sameScope && isRemoteConnectionFailure(result.error)) {
            onRemoteConnectionBlocked?.()
          }
          const localizedError =
            result.error.code === 'UNCERTAIN'
              ? t('conversation.actions.remote_send_uncertain')
              : result.error.remoteFailure === 'connection_unavailable'
                ? t('conversation.actions.remote_not_sent_offline')
                : localizeError(result.error)
          outstanding.acknowledgementError = localizedError
          composerStore.updateSessionOperations(sessionId, (current) => ({
            ...current,
            error: localizedError,
          }))
        })
        return !shouldReturnFalse
      }
      // An ok reply from this exact typed Send confirms its durable client-message intent,
      // including when the bounded Patch carries resync instead of the oversized message.
      if (result.value.sessionId === sessionId) {
        composerStore.runInScope(originScopeKey, () => {
          composerStore.settleSubmission(sessionId, clientMessageId)
        })
      }
      if (sameScope) projection.cachePatch(result.value)
      return true
    } catch (error) {
      const sameScope = composerStore.getActiveScopeKey() === originScopeKey
      let returnedTrue = false
      composerStore.runInScope(originScopeKey, () => {
        const outstanding = composerStore.getPendingSubmission(sessionId)
        if (outstanding?.operationId !== operationId) {
          returnedTrue = true
          return
        }
        if (!didSubmit) composerStore.deletePendingSubmission(sessionId)
        if (sameScope && isRemoteConnectionFailure(error)) {
          onRemoteConnectionBlocked?.()
        }
        const localizedError = formatLocalizedError(
          error,
          tKeyRef.current,
          t('conversation.actions.send_failed'),
        )
        outstanding.acknowledgementError = localizedError
        composerStore.updateSessionOperations(sessionId, (current) => ({
          ...current,
          error: localizedError,
        }))
      })
      return returnedTrue
    } finally {
      composerStore.runInScope(originScopeKey, () => {
        if (
          composerStore.getActiveScopeKey() === originScopeKey &&
          frozen.inputId &&
          composerStore.getPendingSubmission(sessionId)?.clientMessageId !== clientMessageId
        ) {
          releasePreparedInput(sessionId, frozen.inputId)
        }
        composerStore.updateSessionOperations(sessionId, (current) =>
          current.sendingOperationId === operationId
            ? { ...current, sendingOperationId: undefined }
            : current,
        )
      })
    }
  }

  const finalizeSyncedSideChatDraft = (
    ownerSessionId: string,
    draftRevision: number,
    consumedImageIds: readonly string[],
    consumedCommentCount: number,
    options?: {
      operationId?: string | undefined
      expectedDocument?: ConversationComposerDraft | undefined
    },
  ): void => {
    composerStore.clearSubmittedDraft(ownerSessionId, draftRevision, consumedImageIds, options)
    if (consumedCommentCount > 0 && composerStore.getActiveSessionId() === ownerSessionId) {
      void refetchConversation({ cancelRefetch: false })
      projection.bumpDraftReloadToken()
    }
  }

  const syncToMain = async (
    composerSnapshot: string,
    commentIds: string[],
    skills?: ComposerSkillSelection[],
  ): Promise<import('@pact/contracts').SideChatSyncMainReceipt | undefined> => {
    const originScopeKey = composerStore.getActiveScopeKey()
    const syncKey = sessionId ? `${originScopeKey}\0${sessionId}` : ''
    if (
      disposedRef.current ||
      composerStore.isDisposed() ||
      !sessionId ||
      sending ||
      composerStore.getReturnOperation()?.sessionId === sessionId ||
      pendingSyncInFlightRef.current.has(syncKey)
    )
      return undefined
    const ownerSessionId = sessionId
    const draft = composerStore.getLatestDraft(ownerSessionId)
    const expectedRevision = draft?.revision ?? 0
    const images = draft?.images ?? []
    if (images.some((image) => image.status !== 'ready' || !image.image)) {
      onNotice(t('conversation.actions.wait_images'))
      return undefined
    }
    const imageIds = images.map((entry) => entry.image!.id)
    const content = composerSnapshot.trim()
    const hasDraftComments = commentIds.length > 0 || draftHasMore || draftHasEarlier
    if (content.length === 0 && imageIds.length === 0 && !hasDraftComments) {
      onNotice(t('conversation.composer.write_before_main'))
      return undefined
    }
    const currentRevision = projection.getWindow()?.view.commentsRevision
    if (currentRevision === undefined) return undefined
    if (draftsReadyRevision !== currentRevision) {
      composerStore.updateSessionOperations(ownerSessionId, (current) => ({
        ...current,
        error: t('conversation.review_fix.drafts_loading'),
      }))
      return undefined
    }
    const normalizedSkills = [...(skills ?? [])]
    const currentPayload: Omit<
      PendingSyncMain,
      'operationId' | 'phase' | 'inputPreparation' | 'inputId' | 'contentSha256' | 'sourceDocument'
    > = {
      content,
      imageIds: [...imageIds],
      commentIds: [...commentIds],
      skills: normalizedSkills,
      expectedRevision,
      expectedCommentsRevision: currentRevision,
    }
    let preserved = pendingSyncMainRef.current.get(syncKey)
    if (preserved && preserved.phase === 'preparing') {
      pendingSyncMainRef.current.delete(syncKey)
      composerStore.releaseSubmittedDraft(preserved.operationId)
      if (preserved.inputId) releasePreparedInput(ownerSessionId, preserved.inputId)
      preserved = undefined
    }
    let activeOperationId = preserved?.operationId ?? crypto.randomUUID()
    let reusedEntry: PendingSyncMain | undefined
    let pendingEntry: PendingSyncMain | undefined
    let preparedInputId: string | undefined
    let preparedContentSha256: string | undefined
    let keepRemoteInput = false
    pendingSyncInFlightRef.current.add(syncKey)
    composerStore.updateSessionOperations(ownerSessionId, (current) => ({
      ...current,
      sendingOperationId: activeOperationId,
      error: undefined,
    }))
    try {
      if (preserved) {
        const verifiedPrevious = await window.pact
          .readSyncSideChatReceipt({ operationId: preserved.operationId })
          .catch(() => undefined)
        if (disposedRef.current || composerStore.isDisposed()) return undefined
        if (verifiedPrevious?.ok && verifiedPrevious.value) {
          if (pendingSyncMainRef.current.get(syncKey) === preserved) {
            pendingSyncMainRef.current.delete(syncKey)
          }
          if (preserved.inputId && composerStore.getActiveScopeKey() === originScopeKey) {
            releasePreparedInput(ownerSessionId, preserved.inputId)
          }
          composerStore.runInScope(originScopeKey, () => {
            finalizeSyncedSideChatDraft(
              ownerSessionId,
              preserved.expectedRevision,
              preserved.imageIds,
              composerStore.getActiveScopeKey() === originScopeKey
                ? Math.max(1, preserved.commentIds.length)
                : 0,
              {
                operationId: preserved.operationId,
                expectedDocument: preserved.sourceDocument,
              },
            )
          })
          if (
            sameSyncMainPayload(preserved, currentPayload) &&
            expectedRevision === preserved.expectedRevision &&
            (!preserved.sourceDocument || draft === preserved.sourceDocument)
          ) {
            return verifiedPrevious.value
          }
          if (composerStore.getActiveScopeKey() === originScopeKey) {
            onNotice(t('conversation.actions.sync_already_sent'))
          }
          return undefined
        }
        // Once dispatched, both a transport error and ok(null) leave the prior operation
        // unconfirmed (receiptJson stays null during server-side preparation). Never drop
        // it or mint a second operationId while its outcome is still unknown.
        if (!sameSyncMainPayload(preserved, currentPayload)) {
          const unresolvedMessage = !verifiedPrevious?.ok
            ? (verifiedPrevious?.error?.message ?? t('conversation.actions.sync_verify_failed'))
            : t('conversation.actions.sync_unconfirmed')
          if (composerStore.getActiveScopeKey() === originScopeKey) onErrorNotice(unresolvedMessage)
          composerStore.runInScope(originScopeKey, () => {
            composerStore.updateSessionOperations(ownerSessionId, (current) => ({
              ...current,
              error: unresolvedMessage,
            }))
          })
          return undefined
        }
        reusedEntry = preserved
        activeOperationId = preserved.operationId
        preparedInputId = preserved.inputId
        preparedContentSha256 = preserved.contentSha256
      }
      if (
        !reusedEntry &&
        !pendingSyncMainRef.current.has(syncKey) &&
        pendingSyncMainRef.current.size >= MAX_PENDING_SYNC_MAIN_SESSIONS
      ) {
        const scopePrefix = `${originScopeKey}\0`
        for (const [candidateKey, candidateEntry] of pendingSyncMainRef.current.entries()) {
          if (!candidateKey.startsWith(scopePrefix)) continue
          const candidateSessionId = candidateKey.slice(scopePrefix.length)
          // oxlint-disable-next-line no-await-in-loop -- Settle one confirmed completed pending sync-back before admitting another.
          const candidateStatus = await window.pact
            .readSyncSideChatReceipt({ operationId: candidateEntry.operationId })
            .catch(() => undefined)
          if (disposedRef.current || composerStore.isDisposed()) return undefined
          if (!candidateStatus?.ok) continue
          if (candidateStatus.value) {
            if (pendingSyncMainRef.current.get(candidateKey) === candidateEntry) {
              pendingSyncMainRef.current.delete(candidateKey)
            }
            if (candidateEntry.inputId && composerStore.getActiveScopeKey() === originScopeKey) {
              releasePreparedInput(candidateSessionId, candidateEntry.inputId)
            }
            composerStore.runInScope(originScopeKey, () => {
              finalizeSyncedSideChatDraft(
                candidateSessionId,
                candidateEntry.expectedRevision,
                candidateEntry.imageIds,
                composerStore.getActiveScopeKey() === originScopeKey
                  ? Math.max(1, candidateEntry.commentIds.length)
                  : 0,
                {
                  operationId: candidateEntry.operationId,
                  expectedDocument: candidateEntry.sourceDocument,
                },
              )
            })
            break
          }
          if (candidateEntry.phase !== 'dispatched') {
            if (pendingSyncMainRef.current.get(candidateKey) === candidateEntry) {
              pendingSyncMainRef.current.delete(candidateKey)
            }
            if (candidateEntry.inputId && composerStore.getActiveScopeKey() === originScopeKey) {
              releasePreparedInput(candidateSessionId, candidateEntry.inputId)
            }
            composerStore.runInScope(originScopeKey, () => {
              composerStore.releaseSubmittedDraft(candidateEntry.operationId)
            })
            break
          }
        }
        if (pendingSyncMainRef.current.size >= MAX_PENDING_SYNC_MAIN_SESSIONS) {
          const capacityMessage = t('conversation.actions.sync_capacity')
          if (composerStore.getActiveScopeKey() === originScopeKey) onErrorNotice(capacityMessage)
          composerStore.runInScope(originScopeKey, () => {
            composerStore.updateSessionOperations(ownerSessionId, (current) => ({
              ...current,
              error: capacityMessage,
            }))
          })
          return undefined
        }
      }
      if (disposedRef.current || composerStore.isDisposed()) return undefined
      if (reusedEntry) {
        pendingEntry = reusedEntry
      } else {
        const sourceDocument = draft ?? { text: composerSnapshot }
        if (
          !composerStore.pinSubmittedDraft(
            ownerSessionId,
            activeOperationId,
            sourceDocument,
            currentPayload.imageIds,
            {
              content: currentPayload.content,
              commentIds: currentPayload.commentIds,
              skills: currentPayload.skills,
              expectedRevision: currentPayload.expectedRevision,
              expectedCommentsRevision: currentPayload.expectedCommentsRevision,
            },
          )
        ) {
          return undefined
        }
        pendingEntry = {
          ...currentPayload,
          operationId: activeOperationId,
          phase: 'preparing',
          sourceDocument,
          ...(preparedInputId ? { inputId: preparedInputId } : {}),
          ...(preparedContentSha256 ? { contentSha256: preparedContentSha256 } : {}),
        }
        pendingSyncMainRef.current.set(syncKey, pendingEntry)
      }

      const syncMetadata = {
        operationId: pendingEntry.operationId,
        sideChatId: ownerSessionId,
        imageIds: pendingEntry.imageIds,
        commentIds: pendingEntry.commentIds,
        skills: pendingEntry.skills,
        expectedCommentsRevision: pendingEntry.expectedCommentsRevision,
      }
      const encodedContentBytes = bodyTextEncoder.encode(pendingEntry.content).byteLength
      const inlineBytes =
        bodyTextEncoder.encode(JSON.stringify({ ...syncMetadata, content: '' })).byteLength +
        encodedContentBytes
      const needsSealedInput =
        pendingEntry.content.length > 0 &&
        (encodedContentBytes > INLINE_INPUT_BYTES || inlineBytes > INLINE_INPUT_BYTES)
      if (needsSealedInput && (!preparedInputId || !preparedContentSha256)) {
        const controller = new AbortController()
        pendingEntry.inputPreparation = controller
        try {
          preparedInputId = await uploadLargeConversationInput({
            sessionId: ownerSessionId,
            clientMessageId: pendingEntry.operationId,
            content: pendingEntry.content,
            controller,
            cancelErrorMessage: t('conversation.actions.send_cancelled_timeout'),
            startErrorMessage: t('conversation.actions.send_start_failed'),
            appendErrorMessage: t('conversation.actions.send_append_failed'),
            sealErrorMessage: t('conversation.actions.send_seal_failed'),
            cancelledCheckErrorMessage: t('conversation.actions.send_cancelled'),
            onInputId: (id) => {
              preparedInputId = id
              if (pendingEntry) pendingEntry.inputId = id
            },
            isCurrent: () =>
              !disposedRef.current &&
              !composerStore.isDisposed() &&
              composerStore.getActiveScopeKey() === originScopeKey &&
              pendingSyncMainRef.current.get(syncKey) === pendingEntry,
            canReleasePreparedInput: () => composerStore.getActiveScopeKey() === originScopeKey,
          })
        } finally {
          pendingEntry.inputPreparation = undefined
        }
        preparedContentSha256 = await sha256Hex(pendingEntry.content)
        pendingEntry.contentSha256 = preparedContentSha256
        if (
          disposedRef.current ||
          composerStore.isDisposed() ||
          composerStore.getActiveScopeKey() !== originScopeKey ||
          controller.signal.aborted ||
          pendingSyncMainRef.current.get(syncKey) !== pendingEntry
        ) {
          throw new Error(t('conversation.actions.send_cancelled'))
        }
      }

      if (
        disposedRef.current ||
        composerStore.isDisposed() ||
        composerStore.getActiveScopeKey() !== originScopeKey ||
        pendingSyncMainRef.current.get(syncKey) !== pendingEntry
      ) {
        return undefined
      }
      pendingEntry.phase = 'dispatched'
      keepRemoteInput = Boolean(preparedInputId)
      const result = await window.pact.syncSideChatToMain({
        ...syncMetadata,
        ...(preparedInputId && preparedContentSha256
          ? { content: '', inputId: preparedInputId, contentSha256: preparedContentSha256 }
          : { content: pendingEntry.content }),
      })
      const sameScope = composerStore.getActiveScopeKey() === originScopeKey
      let receipt: import('@pact/contracts').SideChatSyncMainReceipt | undefined
      let uncertainOutcome = false
      if (result.ok) {
        receipt = result.value
      } else if (
        sameScope &&
        (result.error.code === 'TIMEOUT' || result.error.code === 'UNCERTAIN')
      ) {
        const verified = await window.pact
          .readSyncSideChatReceipt({ operationId: pendingEntry.operationId })
          .catch(() => undefined)
        if (verified?.ok && verified.value) {
          receipt = verified.value
        } else {
          uncertainOutcome = true
        }
      } else if (result.error.code === 'TIMEOUT' || result.error.code === 'UNCERTAIN') {
        uncertainOutcome = true
      }
      if (!receipt) {
        const entry = pendingEntry
        if (!uncertainOutcome && pendingSyncMainRef.current.get(syncKey) === entry) {
          pendingSyncMainRef.current.delete(syncKey)
          composerStore.runInScope(originScopeKey, () => {
            composerStore.releaseSubmittedDraft(entry.operationId)
          })
          keepRemoteInput = false
        }
        if (sameScope && !result.ok && isRemoteConnectionFailure(result.error)) {
          onRemoteConnectionBlocked?.()
        }
        const message = result.ok
          ? t('conversation.actions.sync_failed')
          : localizeError(result.error)
        composerStore.runInScope(originScopeKey, () => {
          composerStore.updateSessionOperations(ownerSessionId, (current) => ({
            ...current,
            error: message,
          }))
        })
        return undefined
      }
      const settledEntry = pendingEntry
      if (pendingSyncMainRef.current.get(syncKey) === settledEntry) {
        pendingSyncMainRef.current.delete(syncKey)
      }
      keepRemoteInput = false
      composerStore.runInScope(originScopeKey, () => {
        finalizeSyncedSideChatDraft(
          ownerSessionId,
          settledEntry.expectedRevision,
          settledEntry.imageIds,
          sameScope && hasDraftComments ? Math.max(1, settledEntry.commentIds.length) : 0,
          {
            operationId: settledEntry.operationId,
            expectedDocument: settledEntry.sourceDocument,
          },
        )
      })
      return receipt
    } catch (error) {
      const failedEntry = pendingEntry
      const uncertainError =
        failedEntry?.phase === 'dispatched' &&
        error instanceof RpcError &&
        (error.code === 'TIMEOUT' || error.code === 'UNCERTAIN')
      if (!uncertainError) {
        if (failedEntry && pendingSyncMainRef.current.get(syncKey) === failedEntry) {
          pendingSyncMainRef.current.delete(syncKey)
          composerStore.runInScope(originScopeKey, () => {
            composerStore.releaseSubmittedDraft(failedEntry.operationId)
          })
        }
        keepRemoteInput = false
      }
      if (
        composerStore.getActiveScopeKey() === originScopeKey &&
        isRemoteConnectionFailure(error)
      ) {
        onRemoteConnectionBlocked?.()
      }
      const message = formatLocalizedError(
        error,
        tKeyRef.current,
        t('conversation.actions.sync_failed'),
      )
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(ownerSessionId, (current) => ({
          ...current,
          error: message,
        }))
      })
      return undefined
    } finally {
      pendingSyncInFlightRef.current.delete(syncKey)
      if (
        preparedInputId &&
        !keepRemoteInput &&
        composerStore.getActiveScopeKey() === originScopeKey
      ) {
        void window.pact
          .writeConversationInput({
            type: 'release',
            sessionId: ownerSessionId,
            inputId: preparedInputId,
          })
          .catch(() => undefined)
      }
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(ownerSessionId, (current) =>
          current.sendingOperationId === activeOperationId
            ? { ...current, sendingOperationId: undefined }
            : current,
        )
      })
    }
  }

  const refreshConflictedDrafts = async (
    ownerSessionId: string,
    expectedScopeKey: string,
  ): Promise<void> => {
    if (
      composerStore.getActiveSessionId() !== ownerSessionId ||
      !projection.isProjectionActive() ||
      composerStore.getActiveScopeKey() !== expectedScopeKey
    )
      return
    projection.setDraftsReadyRevision(undefined)
    // A read started before the rejected save may itself contain the stale revision.
    // Cancel that observation and obtain a new authoritative page after the conflict.
    const result = await refetchConversation({ cancelRefetch: true })
    if (
      composerStore.getActiveSessionId() !== ownerSessionId ||
      !projection.isProjectionActive() ||
      composerStore.getActiveScopeKey() !== expectedScopeKey
    )
      return
    projection.bumpDraftReloadToken()
    if (result.isError) throw new Error(t('conversation.actions.comments_refresh_failed'))
  }

  const saveCommentDraft = async (
    input: CommentDraftInputWithoutRevision,
  ): Promise<CommentDraftSaveOutcome> => {
    if (!sessionId || input.sessionId !== sessionId || sending) return false
    const expectedCommentsRevision = projection.getWindow()?.view.commentsRevision
    if (expectedCommentsRevision === undefined) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    composerStore.updateSessionOperations(sessionId, (current) => ({
      ...current,
      error: undefined,
    }))
    try {
      const patch = unwrapRpcResult(
        await window.pact.saveCommentDraft({ ...input, expectedCommentsRevision }),
      )
      if (composerStore.getActiveScopeKey() === originScopeKey) projection.cachePatch(patch)
      return patch.commentDraftReceipt?.commentId ?? false
    } catch (error) {
      if (composerStore.getActiveScopeKey() !== originScopeKey) return false
      if (error instanceof RpcError && error.code === 'CONFLICT') {
        let message = t('conversation.actions.comments_refreshed_add')
        try {
          await refreshConflictedDrafts(input.sessionId, originScopeKey)
        } catch (refreshError) {
          if (composerStore.getActiveScopeKey() !== originScopeKey) return false
          message =
            refreshError instanceof Error
              ? refreshError.message
              : t('conversation.actions.comment_refresh_failed_short')
        }
        if (composerStore.getActiveScopeKey() !== originScopeKey) return false
        composerStore.runInScope(originScopeKey, () => {
          composerStore.updateSessionOperations(input.sessionId, (current) => ({
            ...current,
            error: message,
          }))
        })
        return { conflict: true }
      }
      if (isRemoteConnectionFailure(error)) {
        onRemoteConnectionBlocked?.()
      }
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(sessionId, (current) => ({
          ...current,
          error: formatLocalizedError(
            error,
            tKeyRef.current,
            t('conversation.actions.comment_save_failed'),
          ),
        }))
      })
      return false
    }
  }

  const removeCommentDraft = async (commentId: string): Promise<boolean> => {
    if (!sessionId || sending) return false
    const expectedCommentsRevision = projection.getWindow()?.view.commentsRevision
    if (expectedCommentsRevision === undefined) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    composerStore.updateSessionOperations(sessionId, (current) => ({
      ...current,
      error: undefined,
    }))
    try {
      const patch = unwrapRpcResult(
        await window.pact.removeCommentDraft({ sessionId, commentId, expectedCommentsRevision }),
      )
      if (composerStore.getActiveScopeKey() === originScopeKey) projection.cachePatch(patch)
      return true
    } catch (error) {
      if (composerStore.getActiveScopeKey() !== originScopeKey) return false
      if (error instanceof RpcError && error.code === 'CONFLICT') {
        let message = t('conversation.actions.comments_refreshed_remove')
        try {
          await refreshConflictedDrafts(sessionId, originScopeKey)
        } catch (refreshError) {
          if (composerStore.getActiveScopeKey() !== originScopeKey) return false
          message =
            refreshError instanceof Error
              ? refreshError.message
              : t('conversation.actions.comment_refresh_failed_short')
        }
        if (composerStore.getActiveScopeKey() !== originScopeKey) return false
        composerStore.runInScope(originScopeKey, () => {
          composerStore.updateSessionOperations(sessionId, (current) => ({
            ...current,
            error: message,
          }))
        })
        return false
      }
      if (isRemoteConnectionFailure(error)) {
        onRemoteConnectionBlocked?.()
      }
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(sessionId, (current) => ({
          ...current,
          error: formatLocalizedError(
            error,
            tKeyRef.current,
            t('conversation.actions.comment_remove_failed'),
          ),
        }))
      })
      return false
    }
  }

  const undoWorkspaceChanges = async (changeSetId: string, path?: string): Promise<boolean> => {
    if (!sessionId) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const result = await window.pact.undoWorkspaceChanges({
        changeSetId,
        ...(path !== undefined ? { path } : {}),
      })
      if (composerStore.getActiveScopeKey() !== originScopeKey) return result.ok
      if (!result.ok) {
        if (isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        onNotice(localizeError(result.error))
        return false
      }
      projection.cachePatch(result.value)
      return true
    } catch (error) {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        if (isRemoteConnectionFailure(error)) onRemoteConnectionBlocked?.()
        onNotice(
          formatLocalizedError(error, tKeyRef.current, t('conversation.actions.undo_failed')),
        )
      }
      return false
    }
  }

  const respondNativePermission = async (
    runId: string,
    permissionId: string,
    decision: import('@pact/contracts').NativePermissionDecision,
  ): Promise<boolean> => {
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const result = await window.pact.respondNativePermission({
        operationId: runId,
        permissionId,
        decision,
      })
      if (composerStore.getActiveScopeKey() !== originScopeKey) return result.ok
      if (!result.ok) {
        if (isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        onNotice(localizeError(result.error))
        return false
      }
      projection.cachePatch(result.value)
      return true
    } catch {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        onNotice(t('conversation.actions.permission_not_delivered'))
      }
      return false
    }
  }

  const respondNativeInput = async (
    input: import('@pact/contracts').NativeInputRespond,
  ): Promise<boolean> => {
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const result = await window.pact.respondNativeInput(input)
      if (composerStore.getActiveScopeKey() !== originScopeKey) return result.ok
      if (!result.ok) {
        if (isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        onNotice(localizeError(result.error))
        return false
      }
      projection.cachePatch(result.value)
      return true
    } catch {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        onNotice(t('conversation.actions.native_response_failed'))
      }
      return false
    }
  }

  const respondRoleDelegation = async (
    input: SessionRoleDelegationRespondInput,
  ): Promise<boolean> => {
    if (!sessionId) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const result = await window.pact.respondRoleDelegation({
        sessionId,
        ...input,
      })
      if (composerStore.getActiveScopeKey() !== originScopeKey) return result.ok
      if (!result.ok) {
        if (isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        onErrorNotice(localizeError(result.error))
        return false
      }
      projection.cachePatch(result.value)
      return true
    } catch {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        onErrorNotice(t('conversation.actions.delegation_failed'))
      }
      return false
    }
  }

  const revokeDelegationPolicy = async (
    input: Omit<RevokeDelegationPolicyInput, 'sessionId'>,
  ): Promise<boolean> => {
    if (!sessionId) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const result = await window.pact.revokeDelegationPolicy({
        sessionId,
        ...input,
      })
      if (composerStore.getActiveScopeKey() !== originScopeKey) return result.ok
      if (!result.ok) {
        if (isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        onErrorNotice(localizeError(result.error))
        return false
      }
      projection.cachePatch(result.value)
      return true
    } catch {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        onErrorNotice(t('conversation.actions.policy_update_failed'))
      }
      return false
    }
  }

  const performQueueAction = async (
    action: 'steer' | 'remove' | 'resume' | 'enabled',
    enabled?: boolean,
  ): Promise<boolean> => {
    const queue = projection.getWindow()?.view.queue
    if (
      !sessionId ||
      !queue ||
      queueOperation.current ||
      composerStore.getReturnOperation() ||
      (action !== 'enabled' && !queue.input)
    )
      return false
    const originScopeKey = composerStore.getActiveScopeKey()
    const operationId = crypto.randomUUID()
    const owner = { sessionId, operationId, controller: new AbortController() }
    queueOperation.current = owner
    composerStore.updateSessionOperations(sessionId, (current) => ({
      ...current,
      queueOperationId: operationId,
    }))
    const timer = window.setTimeout(() => owner.controller.abort(), 10_000)
    try {
      const input: ConversationQueueActionInput = {
        sessionId,
        inputId: queue.input?.id ?? crypto.randomUUID(),
        expectedRevision: queue.revision,
        operationId,
      }
      const request =
        action === 'steer'
          ? window.pact.steerQueuedConversationMessage(input)
          : action === 'remove'
            ? window.pact.removeQueuedConversationMessage(input)
            : action === 'resume'
              ? window.pact.resumeConversationQueue(input)
              : window.pact.setConversationQueueEnabled({
                  sessionId,
                  enabled: enabled ?? true,
                  expectedRevision: queue.revision,
                  operationId,
                })
      const result = await new Promise<Awaited<typeof request>>((resolve, reject) => {
        const abort = () =>
          reject(new Error(t('conversation.actions.queue_action_unconfirmed_check')))
        owner.controller.signal.addEventListener('abort', abort, { once: true })
        if (owner.controller.signal.aborted) abort()
        void request
          .then(resolve, reject)
          .finally(() => owner.controller.signal.removeEventListener('abort', abort))
      })
      if (owner.controller.signal.aborted) return false
      const sameScope = composerStore.getActiveScopeKey() === originScopeKey
      if (!result.ok) {
        if (sameScope && composerStore.getActiveSessionId() === sessionId) {
          const isConnFailure = isRemoteConnectionFailure(result.error)
          if (isConnFailure) onRemoteConnectionBlocked?.()
          onNotice(localizeError(result.error))
          if (!isConnFailure) void refetchConversation({ cancelRefetch: false })
        }
        return false
      }
      if (sameScope) projection.cachePatch(result.value)
      return true
    } catch (error) {
      if (
        composerStore.getActiveScopeKey() === originScopeKey &&
        composerStore.getActiveSessionId() === sessionId
      ) {
        onNotice(
          error instanceof Error
            ? error.message
            : t('conversation.actions.queue_action_unconfirmed'),
        )
        void refetchConversation({ cancelRefetch: false })
      }
      return false
    } finally {
      window.clearTimeout(timer)
      if (queueOperation.current === owner) queueOperation.current = undefined
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(sessionId, (current) =>
          current.queueOperationId === operationId
            ? { ...current, queueOperationId: undefined }
            : current,
        )
      })
    }
  }

  const returnQueuedInputToComposer = async (fromQueue: boolean): Promise<boolean> => {
    const current = projection.getWindow()
    const queue = current?.view.queue
    if (
      !sessionId ||
      current?.view.sessionId !== sessionId ||
      !queue ||
      composerStore.getReturnOperation() ||
      queueOperation.current ||
      composerStore.hasPendingSubmission(sessionId) ||
      (fromQueue && (!queue.input || ['dispatching', 'unknown'].includes(queue.input.state))) ||
      (!fromQueue && !queue.returnedInput)
    )
      return false
    const draft = composerStore.getDraftsBySession()[sessionId] ?? { text: '' }
    const operationId = fromQueue ? crypto.randomUUID() : queue.returnedInput!.operationId
    const inputId = fromQueue ? queue.input!.id : queue.returnedInput!.inputId
    const expectedRevision = fromQueue ? queue.revision : queue.returnedInput!.expectedRevision
    const commentsRevision = current.view.commentsRevision
    const returned = queue.returnedInput
    const replay =
      !fromQueue &&
      returned?.state === 'installed' &&
      returned.installedCommentsRevision === commentsRevision
    if (replay && !returned.claimId) {
      onNotice(t('conversation.actions.restore_receipt_unavailable'))
      return false
    }
    const claimId = replay
      ? returned.claimId!
      : fromQueue || returned?.state !== 'installed'
        ? operationId
        : crypto.randomUUID()
    const originScopeKey = composerStore.getActiveScopeKey()
    const owner: ReturnedInputRead = { sessionId, controller: new AbortController() }
    composerStore.setReturnOperation(owner)
    const timeout = window.setTimeout(() => owner.controller.abort(), 10_000)
    const bounded = async <T>(task: Promise<T>): Promise<T> =>
      new Promise((resolve, reject) => {
        const abort = () => reject(new Error(t('conversation.actions.return_cancelled_timeout')))
        owner.controller.signal.addEventListener('abort', abort, { once: true })
        if (owner.controller.signal.aborted) abort()
        void task
          .then(resolve, reject)
          .finally(() => owner.controller.signal.removeEventListener('abort', abort))
      })
    let installed = false
    try {
      if (fromQueue) {
        const patch = unwrapRpcResult(
          await bounded(
            window.pact.returnQueuedConversationMessage({
              sessionId,
              inputId,
              operationId,
              expectedRevision,
              phase: 'return',
            }),
          ),
        )
        if (patch.queue?.returnedInput?.operationId !== operationId)
          throw new Error(t('conversation.actions.return_unconfirmed'))
        if (
          owner.controller.signal.aborted ||
          composerStore.getActiveScopeKey() !== originScopeKey
        ) {
          return false
        }
        projection.cachePatch(patch)
      }
      let chars = 0,
        offset = 0,
        afterPosition: number | undefined,
        first = true
      let restoredImages: ConversationImage[] = [],
        restoredSkills: ComposerSkillSelection[] = [],
        restoredTerminals: TerminalAttachmentSnapshot[] = [],
        restoredConversations: ConversationAttachmentSnapshot[] = []
      let restoredRoute: import('@pact/contracts').ConversationMessageRoute | undefined
      const chunks: string[] = []
      while (true) {
        if (owner.controller.signal.aborted)
          throw new Error(t('conversation.actions.restore_cancelled_timeout'))
        const page: ConversationPage = unwrapRpcResult(
          // oxlint-disable-next-line no-await-in-loop -- Body and Comment cursors advance together under one ten-second owner.
          await bounded(
            window.pact.getConversation({
              scope: 'queued-input',
              source: 'returned',
              sessionId,
              inputId,
              operationId,
              offset,
              ...(afterPosition === undefined ? {} : { commentsAfterPosition: afterPosition }),
            }),
          ),
        )
        if (
          page.scope !== 'queued-input' ||
          page.sessionId !== sessionId ||
          page.source !== 'returned' ||
          page.inputId !== inputId ||
          page.operationId !== operationId ||
          page.offset !== offset ||
          page.nextOffset !== offset + page.text.length ||
          (page.hasMore && (!page.text || page.nextOffset <= offset))
        )
          throw new Error(t('conversation.actions.return_changed'))
        if (first) {
          restoredImages = page.images ?? []
          restoredSkills = page.skills ?? []
          restoredTerminals = page.terminalAttachments ?? []
          restoredConversations = page.conversationAttachments ?? []
          restoredRoute = page.route
          first = false
        } else if (JSON.stringify(restoredRoute) !== JSON.stringify(page.route)) {
          throw new Error(t('conversation.actions.return_routing_changed'))
        }
        chars += page.text.length
        assertComposerEditLengths(draft.text.length, chars)
        chunks.push(page.text)
        offset = page.nextOffset
        for (const comment of page.comments) {
          if (afterPosition !== undefined && comment.position <= afterPosition)
            throw new Error(t('conversation.actions.return_comments_stalled'))
          afterPosition = comment.position
        }
        if (
          page.commentsNextPosition !== null &&
          (!page.comments.length || page.commentsNextPosition !== afterPosition)
        )
          throw new Error(t('conversation.actions.return_cursor_stalled'))
        if (!page.hasMore && page.commentsNextPosition === null) break
      }
      if (
        owner.controller.signal.aborted ||
        composerStore.getActiveScopeKey() !== originScopeKey ||
        composerStore.getReturnOperation() !== owner ||
        composerStore.getActiveSessionId() !== sessionId ||
        (composerStore.getDraftsBySession()[sessionId]?.revision ?? 0) !== (draft.revision ?? 0)
      )
        return false
      const restoredTerminalDrafts: ComposerTerminalAttachmentDraft[] =
        restoredTerminals.map(snapshotToTerminalDraft)
      const restoredConversationDrafts: ComposerConversationAttachmentDraft[] =
        restoredConversations.map(snapshotToConversationDraft)
      const preparedDraft = composerStore.prepareReturnDraft(owner, {
        text: chunks.join(''),
        queueReturnOperationId: operationId,
        skills: restoredSkills,
        route: restoredRoute,
        images: restoredImages.map((image) => ({
          id: image.id,
          name: image.name,
          status: 'ready',
          image,
        })),
        ...(restoredTerminalDrafts.length ? { terminalAttachments: restoredTerminalDrafts } : {}),
        ...(restoredConversationDrafts.length
          ? { conversationAttachments: restoredConversationDrafts }
          : {}),
      })
      if (!preparedDraft) return false
      const fresh = projection.getWindow()
      if (
        fresh?.view.sessionId !== sessionId ||
        fresh.view.queue?.returnedInput?.operationId !== operationId ||
        fresh.view.commentsRevision !== commentsRevision
      )
        throw new Error(t('conversation.actions.return_drafts_changed'))
      const patch = unwrapRpcResult(
        await bounded(
          window.pact.returnQueuedConversationMessage({
            sessionId,
            inputId,
            operationId,
            expectedRevision,
            phase: 'claim',
            claimId,
            expectedCommentsRevision: commentsRevision,
          }),
        ),
      )
      const receipt = patch.queue?.returnedInput
      if (
        receipt?.operationId !== operationId ||
        receipt.claimId !== claimId ||
        receipt.state !== 'installed' ||
        receipt.installedCommentsRevision === undefined
      )
        throw new Error(t('conversation.actions.return_claim_unconfirmed'))
      if (owner.controller.signal.aborted || composerStore.getActiveScopeKey() !== originScopeKey) {
        return false
      }
      projection.cachePatch(patch)
      if (
        owner.controller.signal.aborted ||
        composerStore.getActiveScopeKey() !== originScopeKey ||
        composerStore.getReturnOperation() !== owner ||
        composerStore.getActiveSessionId() !== sessionId ||
        projection.getWindow()?.view.commentsRevision !== receipt.installedCommentsRevision ||
        (composerStore.getDraftsBySession()[sessionId]?.revision ?? 0) !== (draft.revision ?? 0)
      )
        return false
      installed = composerStore.commitPreparedReturn(owner, draft.revision ?? 0)
      if (!installed) return false
      composerStore.abortSessionImagePreparation(sessionId)
      const restoredImageIds = new Set(restoredImages.map((image) => image.id))
      const replacedImageIds = (draft.images ?? [])
        .map((image) => image.image?.id)
        .filter((id): id is string => Boolean(id && !restoredImageIds.has(id)))
      composerStore.releaseUnheldImages(sessionId, replacedImageIds)
      return installed
    } catch (error) {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        const remoteConnErr = isRemoteConnectionFailure(error)
        if (remoteConnErr) {
          onRemoteConnectionBlocked?.()
        }
        if (composerStore.getActiveSessionId() === sessionId) {
          onNotice(
            formatLocalizedError(
              error,
              tKeyRef.current,
              t('conversation.actions.return_still_available'),
            ),
          )
          if (!remoteConnErr) {
            void refetchConversation({ cancelRefetch: false })
          }
        }
      }
      return false
    } finally {
      window.clearTimeout(timeout)
      if (composerStore.getReturnOperation() === owner) {
        composerStore.setReturnOperation(undefined)
        if (composerStore.getActiveScopeKey() === originScopeKey) {
          composerStore.releaseSupersededQueueReturn(projection.getWindow())
        }
        if (!installed) {
          composerStore.markCancelledPreparingImagesFailed(sessionId)
        }
      } else if (installed) {
        composerStore.releaseSupersededQueueReturn(projection.getWindow())
      }
    }
  }

  const restoreReturnedInput = useCallback(
    async (automatic = false): Promise<boolean> => {
      const current = projection.getWindow(),
        recovery = current?.view.rebuildInputRecovery
      if (
        !sessionId ||
        current?.view.sessionId !== sessionId ||
        !recovery ||
        composerStore.getReturnOperation() ||
        composerStore.hasPendingSubmission(sessionId)
      )
        return false
      const draft = composerState.draftsBySession[sessionId]
      if (draft?.queueReturnOperationId) return false
      const attempt = `${sessionId}:${recovery.operationId}`
      if (
        automatic &&
        (draft?.returnedInputOperationId === recovery.operationId ||
          returnAttempt.current === attempt)
      )
        return false
      if (
        hasDecisionAnswers(draft?.decisionAnswers) ||
        draft?.images?.length ||
        draft?.terminalAttachments?.length ||
        draft?.conversationAttachments?.length ||
        draft?.text ||
        draft?.mention ||
        draftsReadyRevision !== current.view.commentsRevision ||
        recovery.draftEligibility?.commentsRevision !== current.view.commentsRevision ||
        !recovery.draftEligibility.canRestore
      )
        return false
      const context = recovery.roleId
        ? (current.view.nativeContexts.find(
            (item) =>
              item.roleId === recovery.roleId &&
              item.agentId === recovery.agentId &&
              item.bindingGeneration === recovery.bindingGeneration,
          ) ??
          current.view.nativeContexts.find(
            (item) => item.roleId === recovery.roleId && item.agentId === recovery.agentId,
          ))
        : (current.view.nativeContexts.find(
            (item) =>
              item.agentId === recovery.agentId &&
              item.bindingGeneration === recovery.bindingGeneration,
          ) ?? current.view.nativeContexts.find((item) => item.agentId === recovery.agentId))
      const unboundInitialReady = !context && recovery.bindingGeneration === 1
      if (
        !unboundInitialReady &&
        (context?.bindingGeneration !== recovery.bindingGeneration ||
          context.continuationState !== 'ready')
      )
        return false
      if (automatic) returnAttempt.current = attempt
      const owner: ReturnedInputRead = {
        sessionId,
        controller: new AbortController(),
      }
      composerStore.setReturnOperation(owner)
      const timeout = setTimeout(() => owner.controller.abort(), 10_000)
      const bounded = async <T>(task: Promise<T>): Promise<T> =>
        new Promise((resolve, reject) => {
          const abort = () =>
            reject(new Error(tRef.current('conversation.actions.input_restore_timeout')))
          owner.controller.signal.addEventListener('abort', abort, { once: true })
          if (owner.controller.signal.aborted) abort()
          void task
            .then(resolve, reject)
            .finally(() => owner.controller.signal.removeEventListener('abort', abort))
        })
      try {
        let restoredImages: ConversationImage[] = []
        let restoredSkills: ComposerSkillSelection[] = []
        let restoredTerminals: TerminalAttachmentSnapshot[] = []
        let restoredConversations: ConversationAttachmentSnapshot[] = []
        let restoredRoute: import('@pact/contracts').ConversationMessageRoute | undefined
        let explicitReturnedTarget = false
        let chars = 0,
          offset = 0
        const chunks: string[] = []
        let first = true
        while (true) {
          if (owner.controller.signal.aborted)
            throw new Error(tRef.current('conversation.actions.input_restore_timeout'))
          const page = unwrapRpcResult(
            // oxlint-disable-next-line no-await-in-loop -- Original input parts are ordered and share one ten-second owner.
            await bounded(
              window.pact.getConversation({
                scope: 'rebuild-input',
                sessionId,
                operationId: recovery.operationId,
                offset,
              }),
            ),
          )
          if (
            page.scope !== 'rebuild-input' ||
            page.operationId !== recovery.operationId ||
            page.messageId !== recovery.messageId ||
            page.nextOffset < offset ||
            (page.hasMore && (page.nextOffset === offset || !page.text))
          )
            throw new Error(tRef.current('conversation.actions.invalid_returned_page'))
          if (first) {
            restoredImages = page.images ?? []
            restoredSkills = page.skills ?? []
            restoredTerminals = page.terminalAttachments ?? []
            restoredConversations = page.conversationAttachments ?? []
            restoredRoute = page.route
            explicitReturnedTarget = page.route.type !== 'primary'
            first = false
          }
          chars += page.text.length
          assertComposerEditLengths(draft?.text.length ?? 0, chars)
          chunks.push(page.text)
          offset = page.nextOffset
          if (!page.hasMore) break
        }
        const text = chunks.join('')
        if (
          owner.controller.signal.aborted ||
          composerStore.getReturnOperation() !== owner ||
          composerStore.getActiveSessionId() !== sessionId
        )
          return false
        const latest = composerStore.getDraftsBySession()[sessionId]
        if (
          (latest?.revision ?? 0) !== (draft?.revision ?? 0) ||
          latest?.text ||
          latest?.mention ||
          latest?.images?.length ||
          latest?.terminalAttachments?.length ||
          latest?.conversationAttachments?.length ||
          hasDecisionAnswers(latest?.decisionAnswers)
        )
          return false
        let restoredMention: ConversationComposerMention | undefined
        if (explicitReturnedTarget && restoredRoute && restoredRoute.type !== 'primary') {
          const token =
            restoredRoute.type === 'all'
              ? '@all'
              : restoredRoute.agentId === 'codex'
                ? '@codex'
                : restoredRoute.agentId === 'agy'
                  ? '@agy'
                  : '@claude'
          let candidate: RegExpExecArray | undefined,
            ambiguous = false
          for (const entry of text.matchAll(/(?:^|\s)(@(claude|codex|agy|all))(?=\s|$)/gu)) {
            if (entry[1] !== token) continue
            if (candidate) {
              ambiguous = true
              break
            }
            candidate = entry
          }
          if (candidate && !ambiguous) {
            const start = candidate.index + candidate[0].length - token.length
            restoredMention = {
              route: restoredRoute.type === 'all' ? { type: 'all' } : restoredRoute,
              token,
              start,
              end: start + token.length,
            }
          }
        }
        const restoredTerminalDrafts: ComposerTerminalAttachmentDraft[] =
          restoredTerminals.map(snapshotToTerminalDraft)
        const restoredConversationDrafts: ComposerConversationAttachmentDraft[] =
          restoredConversations.map(snapshotToConversationDraft)
        const preparedDraft = composerStore.prepareReturnDraft(owner, {
          text,
          returnedInputOperationId: recovery.operationId,
          skills: restoredSkills,
          images: restoredImages.map((image) => ({
            id: image.id,
            name: image.name,
            status: 'ready',
            image,
          })),
          ...(restoredTerminalDrafts.length ? { terminalAttachments: restoredTerminalDrafts } : {}),
          ...(restoredConversationDrafts.length
            ? { conversationAttachments: restoredConversationDrafts }
            : {}),
          route: restoredRoute,
          mention: restoredMention,
        })
        if (!preparedDraft) return false
        const patch = unwrapRpcResult(
          await bounded(
            window.pact.resolveReturnedInput({
              sessionId,
              operationId: recovery.operationId,
              action: 'claim',
              expectedGeneration: recovery.bindingGeneration,
              expectedCommentsRevision: current.view.commentsRevision,
            }),
          ),
        )
        if (
          owner.controller.signal.aborted ||
          composerStore.getReturnOperation() !== owner ||
          composerStore.getActiveSessionId() !== sessionId
        )
          return false
        projection.cachePatch(patch)
        const value = composerStore.getDraftsBySession()[sessionId]
        if (
          (value?.revision ?? 0) !== (draft?.revision ?? 0) ||
          value?.text ||
          value?.mention ||
          value?.images?.length ||
          value?.terminalAttachments?.length ||
          value?.conversationAttachments?.length ||
          hasDecisionAnswers(value?.decisionAnswers)
        )
          return false
        const installed = composerStore.commitPreparedReturn(owner, draft?.revision ?? 0)
        return installed
      } catch (error) {
        if (!owner.controller.signal.aborted)
          onNotice(
            error instanceof Error
              ? error.message
              : tRef.current('conversation.actions.prev_input_available'),
          )
        return false
      } finally {
        clearTimeout(timeout)
        if (composerStore.getReturnOperation() === owner) {
          composerStore.setReturnOperation(undefined)
          composerStore.markCancelledPreparingImagesFailed(sessionId)
        }
      }
    },
    [
      sessionId,
      composerState.draftsBySession,
      draftsReadyRevision,
      onNotice,
      composerStore,
      projection,
    ],
  )

  const recovery =
    windowState?.view.sessionId === sessionId ? windowState?.view.rebuildInputRecovery : undefined
  useEffect(() => {
    if (
      !recovery ||
      composer ||
      composerMention ||
      composerImages.length ||
      composerTerminals.length ||
      composerConversations.length ||
      hasDecisionAnswers(composerDraft?.decisionAnswers) ||
      !visible
    )
      return
    if (draftsReadyRevision !== windowState?.view.commentsRevision) return
    void restoreReturnedInput(true)
  }, [
    recovery,
    composerDraft?.decisionAnswers,
    composer,
    composerMention,
    composerImages.length,
    composerTerminals.length,
    composerConversations.length,
    visible,
    draftsReadyRevision,
    windowState?.view.commentsRevision,
    restoreReturnedInput,
  ])

  useEffect(() => {
    const ownerSession = sessionId
    return () => {
      const current = composerStore.getReturnOperation()
      if (current && current.sessionId === ownerSession) {
        current.controller.abort()
        composerStore.setReturnOperation(undefined)
      }
      const queueOwner = queueOperation.current
      if (queueOwner && queueOwner.sessionId === ownerSession) {
        queueOwner.controller.abort()
        queueOperation.current = undefined
      }
    }
  }, [sessionId, composerStore])

  const discardQueuedReturn = async (): Promise<boolean> => {
    const current = projection.getWindow()
    const returned =
      current && current.view.sessionId === sessionId ? current.view.queue?.returnedInput : null
    if (
      !sessionId ||
      !returned ||
      composerStore.getReturnOperation() ||
      queueOperation.current ||
      composerStore.hasPendingSubmission(sessionId)
    )
      return false
    const originScopeKey = composerStore.getActiveScopeKey()
    const controller = new AbortController()
    const opId = crypto.randomUUID()
    queueOperation.current = { sessionId, operationId: opId, controller }
    composerStore.updateSessionOperations(sessionId, (existing) => ({
      ...existing,
      queueOperationId: opId,
      error: undefined,
    }))
    try {
      const patch = unwrapRpcResult(
        await window.pact.returnQueuedConversationMessage({
          sessionId,
          inputId: returned.inputId,
          operationId: returned.operationId,
          expectedRevision: returned.expectedRevision,
          phase: 'discard',
          ...(returned.claimId ? { claimId: returned.claimId } : {}),
        }),
      )
      if (!controller.signal.aborted && composerStore.getActiveScopeKey() === originScopeKey) {
        projection.cachePatch(patch)
      }
      return true
    } catch (error) {
      if (!controller.signal.aborted && composerStore.getActiveScopeKey() === originScopeKey) {
        if (isRemoteConnectionFailure(error)) {
          onRemoteConnectionBlocked?.()
        }
        onNotice(
          formatLocalizedError(
            error,
            tKeyRef.current,
            t('conversation.actions.recovery_still_available'),
          ),
        )
      }
      return false
    } finally {
      if (queueOperation.current?.controller === controller) queueOperation.current = undefined
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(sessionId, (existing) =>
          existing.queueOperationId === opId
            ? { ...existing, queueOperationId: undefined }
            : existing,
        )
      })
    }
  }

  const discardReturnedInput = async (): Promise<boolean> => {
    if (!sessionId || !recovery || composerStore.getReturnOperation()) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const patch = unwrapRpcResult(
        await window.pact.resolveReturnedInput({
          sessionId,
          operationId: recovery.operationId,
          action: 'discard',
        }),
      )
      if (composerStore.getActiveScopeKey() === originScopeKey) projection.cachePatch(patch)
      return true
    } catch (error) {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        if (isRemoteConnectionFailure(error)) {
          onRemoteConnectionBlocked?.()
        }
        onNotice(
          formatLocalizedError(
            error,
            tKeyRef.current,
            t('conversation.actions.recovery_still_available'),
          ),
        )
      }
      return false
    }
  }

  const stop = async (
    background?: import('@pact/contracts').BackgroundStopTarget,
    dispatchQueuedInput?: ConversationStopInput['dispatchQueuedInput'],
  ): Promise<boolean> => {
    if (!sessionId || stopping) return false
    const preparing =
      composerStore.getPendingSubmission(sessionId)?.inputPreparation ??
      pendingSyncMainRef.current.get(`${composerStore.getActiveScopeKey()}\0${sessionId}`)
        ?.inputPreparation
    if (preparing && !background) {
      preparing.abort()
      return true
    }
    const originScopeKey = composerStore.getActiveScopeKey()
    const operationId = crypto.randomUUID()
    composerStore.updateSessionOperations(sessionId, (current) => ({
      ...current,
      stoppingOperationId: operationId,
      error: undefined,
    }))
    try {
      const result = await window.pact.stopConversation({
        sessionId,
        ...(background ? { background } : {}),
        ...(dispatchQueuedInput ? { dispatchQueuedInput } : {}),
      })
      const sameScope = composerStore.getActiveScopeKey() === originScopeKey
      if (!result.ok) {
        if (sameScope && isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        composerStore.runInScope(originScopeKey, () => {
          composerStore.updateSessionOperations(sessionId, (current) => ({
            ...current,
            stoppingOperationId: undefined,
            error: localizeError(result.error),
          }))
        })
        return false
      }
      if (sameScope) projection.cachePatch(result.value)
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(sessionId, (current) => ({
          ...current,
          stoppingOperationId: undefined,
        }))
      })
      return true
    } catch (error) {
      composerStore.runInScope(originScopeKey, () => {
        composerStore.updateSessionOperations(sessionId, (current) => ({
          ...current,
          stoppingOperationId: undefined,
          error: error instanceof Error ? error.message : t('conversation.actions.stop_failed'),
        }))
      })
      return false
    }
  }

  const stopSpecialistRun = async (runId: string): Promise<boolean> => {
    if (!sessionId) return false
    const originScopeKey = composerStore.getActiveScopeKey()
    try {
      const result = await window.pact.stopConversation({ sessionId, runId })
      if (composerStore.getActiveScopeKey() !== originScopeKey) return result.ok
      if (!result.ok) {
        if (isRemoteConnectionFailure(result.error)) onRemoteConnectionBlocked?.()
        onErrorNotice(localizeError(result.error))
        return false
      }
      projection.cachePatch(result.value)
      return true
    } catch (error) {
      if (composerStore.getActiveScopeKey() === originScopeKey) {
        onErrorNotice(
          error instanceof Error ? error.message : t('conversation.actions.stop_failed'),
        )
      }
      return false
    }
  }

  return {
    restoringInput,
    send,
    syncToMain,
    saveCommentDraft,
    removeCommentDraft,
    undoWorkspaceChanges,
    respondNativePermission,
    respondNativeInput,
    respondRoleDelegation,
    revokeDelegationPolicy,
    performQueueAction,
    returnQueuedInputToComposer,
    discardQueuedReturn,
    restoreReturnedInput,
    discardReturnedInput,
    stop,
    stopSpecialistRun,
  }
}
