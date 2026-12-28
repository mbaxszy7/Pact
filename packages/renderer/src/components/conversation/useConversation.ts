import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import type {
  AppError,
  CollaborationSession,
  ConversationPatch,
  RuntimeAgentId,
  SessionCatalogChange,
  ComposerSkillSelection,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { conversationQueryKeys } from '../../query-client'
import {
  formatLocalizedError,
  getRemoteFailure,
  isRemoteConnectionFailure,
  RpcError,
} from '../../rpc-result'
import { acceptSessionCatalogChange, patchCatalogSession } from '../workspace/session-catalog-cache'
import { ComposerResidencyStore } from './composer-residency-store'
import {
  commentDraftSaveSucceeded,
  EMPTY_ACTIVITY_META,
  EMPTY_COMPOSER_CONVERSATIONS,
  EMPTY_COMPOSER_IMAGES,
  EMPTY_COMPOSER_SKILLS,
  EMPTY_COMPOSER_TERMINALS,
  hasDecisionAnswers,
  sameDecision,
  shouldClearComposerAfterAck,
  type CancelNavigationOptions,
  type CommentDraftSaveOutcome,
  type ComposerConversationAttachmentDraft,
  type ComposerTerminalAttachmentDraft,
  type ConversationComposerMention,
  type ConversationFlow,
  type ConversationHistoryControls,
  type DecisionAnswerDraft,
  type DecisionReplyContext,
  type NativeInputDraft,
} from './conversation-draft-helpers'
import {
  ConversationProjectionController,
  type ConversationProjectionCallbacks,
} from './conversation-projection-controller'
import { useConversationActions } from './useConversationActions'

export {
  commentDraftSaveSucceeded,
  hasDecisionAnswers,
  sameDecision,
  shouldClearComposerAfterAck,
  type CancelNavigationOptions,
  type CommentDraftSaveOutcome,
  type ComposerConversationAttachmentDraft,
  type ComposerTerminalAttachmentDraft,
  type ConversationComposerMention,
  type ConversationFlow,
  type ConversationHistoryControls,
  type DecisionAnswerDraft,
  type DecisionReplyContext,
  type NativeInputDraft,
}

export function useConversation(
  sessionId: string | undefined,
  onNotice: (message: string) => void,
  visible = true,
  onErrorNotice: (message: string) => void = onNotice,
  onInfoNotice: (message: string) => void = onNotice,
  hookOptions?: {
    disableAutoInterest?: boolean | undefined
    ensureSessionInterest?: ((sessionId: string) => Promise<boolean>) | undefined
    getInterestFailureCode?: ((sessionId?: string) => AppError['code'] | undefined) | undefined
    getInterestFailure?:
      | ((sessionId?: string) =>
          | {
              readonly code: AppError['code']
              readonly remoteFailure?: import('@pact/contracts').RemoteFailure
            }
          | undefined)
      | undefined
    waitForInterest?: (() => Promise<boolean>) | undefined
    onRemoteConnectionBlocked?: (() => void) | undefined
    onSessionRead?: ((session: CollaborationSession) => void) | undefined
    onCatalogSessionPatch?: ((session: ConversationPatch['session']) => void) | undefined
    onCatalogSessionRead?: ((change: SessionCatalogChange) => void) | undefined
    projectionActive?: boolean | undefined
    maxWarmWindows?: number | undefined
    warmCacheScopeKey?: string | undefined
    skipWarmRestore?: boolean | undefined
    canStashWarmWindow?:
      | ((window: import('./conversation-window').ConversationWindow) => boolean)
      | undefined
  },
): ConversationFlow {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const disableAutoInterest = Boolean(hookOptions?.disableAutoInterest)
  const isProjectionActive = Boolean(visible || hookOptions?.projectionActive)

  const [composerStore] = useState(
    () =>
      new ComposerResidencyStore({
        activeSessionId: sessionId,
        onNotice,
        tKey,
      }),
  )

  const buildProjectionCallbacks = (): ConversationProjectionCallbacks => ({
    onNotice,
    onErrorNotice,
    onSessionRead: hookOptions?.onSessionRead,
    onCatalogSessionPatch:
      hookOptions?.onCatalogSessionPatch ??
      ((session) => patchCatalogSession(queryClient, session)),
    onCatalogSessionRead:
      hookOptions?.onCatalogSessionRead ??
      ((change) => acceptSessionCatalogChange(queryClient, change)),
    onAcknowledgePatch: (patch) => composerStore.acknowledgePatch(patch),
    // React settles query.data.header.receivedInputIds in its dedicated effect below so receipts
    // settle even while a background refetch is in flight or fails; pure TS callers still use
    // controller.loadInitial() with onReceivedInputIds.
    onWindowCommitted: (next) => {
      const pending = composerStore.getPendingSubmission(next.view.sessionId)
      if (
        pending &&
        next.view.messages.some(
          (message) =>
            message.role === 'user' &&
            message.sessionId === next.view.sessionId &&
            message.id === pending.clientMessageId,
        )
      ) {
        composerStore.settleSubmission(next.view.sessionId, pending.clientMessageId)
      }
      composerStore.releaseSupersededQueueReturn(next)
    },
    disableAutoInterest,
    canStashWarmWindow: hookOptions?.canStashWarmWindow,
    ensureSessionInterest: hookOptions?.ensureSessionInterest,
    getInterestFailureCode: hookOptions?.getInterestFailureCode,
    getInterestFailure: hookOptions?.getInterestFailure,
    waitForInterest: hookOptions?.waitForInterest,
  })

  const [projection] = useState(
    () =>
      new ConversationProjectionController({
        sessionId,
        scopeKey: hookOptions?.warmCacheScopeKey,
        visible,
        projectionActive: isProjectionActive,
        maxWarmWindows: hookOptions?.maxWarmWindows,
        ...buildProjectionCallbacks(),
      }),
  )

  useLayoutEffect(() => {
    composerStore.updateCallbacks({ onNotice, tKey })
    projection.updateCallbacks({
      onNotice,
      onErrorNotice,
      onSessionRead: hookOptions?.onSessionRead,
      onCatalogSessionPatch:
        hookOptions?.onCatalogSessionPatch ??
        ((session) => patchCatalogSession(queryClient, session)),
      onCatalogSessionRead:
        hookOptions?.onCatalogSessionRead ??
        ((change) => acceptSessionCatalogChange(queryClient, change)),
      onAcknowledgePatch: (patch) => composerStore.acknowledgePatch(patch),
      onWindowCommitted: (next) => {
        const pending = composerStore.getPendingSubmission(next.view.sessionId)
        if (
          pending &&
          next.view.messages.some(
            (message) =>
              message.role === 'user' &&
              message.sessionId === next.view.sessionId &&
              message.id === pending.clientMessageId,
          )
        ) {
          composerStore.settleSubmission(next.view.sessionId, pending.clientMessageId)
        }
        composerStore.releaseSupersededQueueReturn(next)
      },
      disableAutoInterest,
      canStashWarmWindow: hookOptions?.canStashWarmWindow,
      ensureSessionInterest: hookOptions?.ensureSessionInterest,
      getInterestFailureCode: hookOptions?.getInterestFailureCode,
      getInterestFailure: hookOptions?.getInterestFailure,
      waitForInterest: hookOptions?.waitForInterest,
    })
  }, [
    composerStore,
    disableAutoInterest,
    hookOptions?.canStashWarmWindow,
    hookOptions?.ensureSessionInterest,
    hookOptions?.getInterestFailureCode,
    hookOptions?.getInterestFailure,
    hookOptions?.onCatalogSessionPatch,
    hookOptions?.onCatalogSessionRead,
    hookOptions?.onSessionRead,
    hookOptions?.waitForInterest,
    onErrorNotice,
    onNotice,
    projection,
    queryClient,
    tKey,
  ])

  const pendingDisposeRef = useRef(false)

  useLayoutEffect(() => {
    pendingDisposeRef.current = false
    composerStore.activate()
    projection.startListening()
    return () => {
      projection.stopListening()
    }
  }, [composerStore, projection])

  const warmCacheScopeKey = hookOptions?.warmCacheScopeKey
  const resolvedScopeKey = warmCacheScopeKey ?? 'local'
  const skipWarmRestore = Boolean(hookOptions?.skipWarmRestore)
  useLayoutEffect(() => {
    composerStore.setActiveSession(sessionId, resolvedScopeKey)
    projection.selectSession(sessionId, {
      preserveOutgoing: true,
      restoreWarm: !skipWarmRestore,
      forceReset: false,
      scopeKey: resolvedScopeKey,
    })
    projection.setVisibility(visible, isProjectionActive)
  }, [
    composerStore,
    isProjectionActive,
    projection,
    resolvedScopeKey,
    sessionId,
    skipWarmRestore,
    visible,
  ])

  const composerSnapshot = useSyncExternalStore(
    composerStore.subscribe,
    composerStore.getSnapshot,
    composerStore.getSnapshot,
  )
  const projectionSnapshot = useSyncExternalStore(
    projection.subscribe,
    projection.getSnapshot,
    projection.getSnapshot,
  )

  const query = useQuery({
    queryKey: conversationQueryKeys.session(sessionId ?? 'none', resolvedScopeKey),
    queryFn: ({ signal }) => projection.executeInitialRead(signal),
    enabled: Boolean(sessionId && isProjectionActive),
    retry: (failureCount, error) =>
      failureCount < 1 &&
      error instanceof RpcError &&
      !isRemoteConnectionFailure(error) &&
      (error.code === 'TIMEOUT' ||
        (error.code === 'RUNTIME_UNAVAILABLE' &&
          error.messageKey === 'conversation.error.subscribe_failed')) &&
      !projection.getSnapshot().readingPositionLost &&
      (Boolean(sessionId && projection.getSnapshot().window?.view.sessionId === sessionId) ||
        error.messageKey !== 'conversation.error.read_timeout'),
    retryDelay: 1_500,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  })
  const refetchConversation = query.refetch

  const prevRefetchRef = useRef<{ scopeKey: string; sessionId: string | undefined }>({
    scopeKey: resolvedScopeKey,
    sessionId,
  })
  useEffect(() => {
    const prev = prevRefetchRef.current
    const scopeSwitched = prev.scopeKey !== resolvedScopeKey
    prevRefetchRef.current = { scopeKey: resolvedScopeKey, sessionId }
    // Selection changes must activate even a fresh cached page (gcTime:0 is
    // asynchronous). Join an existing fetch instead of duplicating its read,
    // except across a host scope switch where the prior host's fetch must be cancelled.
    if (scopeSwitched && prev.sessionId) {
      void queryClient.cancelQueries({
        queryKey: conversationQueryKeys.session(prev.sessionId, prev.scopeKey),
        exact: true,
      })
    }
    if (sessionId && isProjectionActive) {
      if (scopeSwitched) {
        void queryClient.cancelQueries({
          queryKey: conversationQueryKeys.session(sessionId, resolvedScopeKey),
          exact: true,
        })
      }
      void refetchConversation({ cancelRefetch: scopeSwitched })
    } else {
      projection.deactivate()
      if (sessionId) {
        void queryClient.cancelQueries({
          queryKey: conversationQueryKeys.session(sessionId, resolvedScopeKey),
          exact: true,
        })
      }
    }
  }, [
    isProjectionActive,
    projection,
    queryClient,
    refetchConversation,
    resolvedScopeKey,
    sessionId,
  ])

  useEffect(() => {
    // Positive durable receipts settle once regardless of subsequent refresh state or errors.
    if (query.data?.scope === 'messages') {
      for (const id of query.data.header.receivedInputIds ?? []) {
        composerStore.settleSubmission(query.data.sessionId, id)
      }
    }
  }, [composerStore, query.data])

  const scopeMatched = (projectionSnapshot.scopeKey ?? 'local') === resolvedScopeKey
  useEffect(() => {
    if (query.isError || query.isFetching || !scopeMatched) return
    projection.applyInitialPage(query.data, query.dataUpdatedAt)
  }, [projection, query.data, query.dataUpdatedAt, query.isError, query.isFetching, scopeMatched])

  useEffect(
    () => () => {
      // Defer destructive disposal to a microtask so React <StrictMode> / keep-alive synchronous
      // remounts cancel it and preserve reusable Store/Controller state with zero redundant IPC.
      pendingDisposeRef.current = true
      queueMicrotask(() => {
        if (!pendingDisposeRef.current) return
        pendingDisposeRef.current = false
        projection.dispose()
        composerStore.dispose()
      })
    },
    [composerStore, projection],
  )

  const {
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
    restoreReturnedInput,
    discardReturnedInput,
    stop,
    stopSpecialistRun,
  } = useConversationActions({
    sessionId,
    visible,
    onNotice,
    onErrorNotice,
    onInfoNotice,
    onRemoteConnectionBlocked: hookOptions?.onRemoteConnectionBlocked,
    queryClient,
    composerStore,
    projection,
    refetchConversation,
  })

  const setComposer = useCallback(
    (value: string): void => composerStore.setComposer(sessionId, value),
    [composerStore, sessionId],
  )
  const setComposerMention = useCallback(
    (value: ConversationComposerMention | undefined): void =>
      composerStore.setComposerMention(sessionId, value),
    [composerStore, sessionId],
  )
  const addComposerTerminalAttachment = useCallback(
    (
      attachment: ComposerTerminalAttachmentDraft,
      targetSessionId?: string,
    ): 'added' | 'updated' | 'limit' | 'locked' =>
      composerStore.addComposerTerminalAttachment(targetSessionId ?? sessionId, attachment),
    [composerStore, sessionId],
  )
  const updateComposerTerminalAttachment = useCallback(
    (
      terminalId: string,
      updater: (current: ComposerTerminalAttachmentDraft) => ComposerTerminalAttachmentDraft,
      targetSessionId?: string,
      expectedAttachmentId?: string,
    ): void =>
      composerStore.updateComposerTerminalAttachment(
        targetSessionId ?? sessionId,
        terminalId,
        updater,
        expectedAttachmentId,
      ),
    [composerStore, sessionId],
  )
  const removeComposerTerminalAttachment = useCallback(
    (terminalId: string, targetSessionId?: string): void =>
      composerStore.removeComposerTerminalAttachment(targetSessionId ?? sessionId, terminalId),
    [composerStore, sessionId],
  )
  const addComposerConversationAttachment = useCallback(
    (
      attachment: ComposerConversationAttachmentDraft,
      targetSessionId?: string,
    ): 'added' | 'updated' | 'limit' | 'locked' =>
      composerStore.addComposerConversationAttachment(targetSessionId ?? sessionId, attachment),
    [composerStore, sessionId],
  )
  const removeComposerConversationAttachment = useCallback(
    (referencedSessionId: string, targetSessionId?: string): void =>
      composerStore.removeComposerConversationAttachment(
        targetSessionId ?? sessionId,
        referencedSessionId,
      ),
    [composerStore, sessionId],
  )
  const evictWarmWindows = useCallback(
    (scope?: {
      readonly sessionId?: string | undefined
      readonly projectId?: string | undefined
      readonly scopeKey?: string | undefined
    }): void => {
      projection.evictWarmWindows(scope)
    },
    [projection],
  )
  const seedComposerDraft = useCallback(
    (
      targetSessionId: string,
      value: import('./composer-document').ComposerDocument,
      options?: { onConflict?: (() => void) | undefined },
    ): boolean => composerStore.seedDraft(targetSessionId, value, options),
    [composerStore],
  )
  const clearSubmittedComposerDraft = useCallback(
    (
      targetSessionId: string,
      expectedRevision: number,
      consumedImageIds: readonly string[] = [],
    ): void =>
      composerStore.clearSubmittedDraft(targetSessionId, expectedRevision, consumedImageIds),
    [composerStore],
  )
  const protectReading = useCallback(
    (messageId: string | undefined): void => projection.protectReading(messageId),
    [projection],
  )
  const setNativeInputDraft = useCallback(
    (
      request: import('@pact/contracts').NativePermissionRequest,
      draft: Pick<NativeInputDraft, 'values' | 'page'>,
      initializeOnly = false,
    ): void => projection.setNativeInputDraft(request, draft, initializeOnly),
    [projection],
  )
  const loadActivities = useCallback(
    (runId: string, segmentOrdinal = 0, automatic = false): Promise<void> =>
      projection.loadActivities(runId, segmentOrdinal, automatic),
    [projection],
  )
  const setActivityReading = useCallback(
    (runId: string, reading: boolean, segmentOrdinal = 0): void =>
      projection.selectActivityReading(runId, reading, segmentOrdinal),
    [projection],
  )
  const loadMoreDrafts = useCallback((): void => projection.loadMoreDrafts(), [projection])
  const firstDraftPage = useCallback((): void => projection.firstDraftPage(), [projection])
  const retryDrafts = useCallback((): void => projection.retryDrafts(), [projection])
  const retryComments = useCallback((): void => projection.retryComments(), [projection])
  const cachePatch = useCallback(
    (patch: ConversationPatch): void => {
      void projection.cachePatch(patch, resolvedScopeKey)
    },
    [projection, resolvedScopeKey],
  )
  const loadOlder = useCallback((): Promise<void> => projection.loadOlder(), [projection])
  const loadNewer = useCallback((): Promise<void> => projection.loadNewer(), [projection])
  const loadLatest = useCallback((): Promise<void> => projection.loadLatest(), [projection])
  const recoverLatest = useCallback((): Promise<void> => projection.recoverLatest(), [projection])
  const closeRunArtifacts = useCallback((): void => projection.closeRunArtifacts(), [projection])
  const loadCommentPage = useCallback(
    (messageId: string, first = false): void => projection.loadCommentPage(messageId, first),
    [projection],
  )
  const ensureMessage = useCallback(
    (messageId: string, options?: { readonly historicalSource?: boolean }): Promise<void> =>
      projection.ensureMessage(messageId, options),
    [projection],
  )
  const cancelNavigation = useCallback(
    (options?: CancelNavigationOptions): void => projection.cancelNavigation(options),
    [projection],
  )
  const recoverFromGap = useCallback(
    (messageId: string): Promise<void> => projection.recoverFromGap(messageId),
    [projection],
  )
  const loadRunArtifacts = useCallback(
    (
      userMessageId: string,
      agentId: RuntimeAgentId,
      before?: { createdAt: string; id: string },
      roleId?: string,
    ): Promise<void> => projection.loadRunArtifacts(userMessageId, agentId, before, roleId),
    [projection],
  )
  const loadMoreActivityBody = useCallback(
    (source: import('./conversation-window').ActivityBodySource): void =>
      projection.loadMoreActivityBody(source),
    [projection],
  )

  const currentOperations = sessionId ? composerSnapshot.operationsBySession[sessionId] : undefined
  const composerDraft = sessionId ? composerSnapshot.draftsBySession[sessionId] : undefined
  const visibleWindow =
    scopeMatched && projectionSnapshot.window?.view.sessionId === sessionId
      ? projectionSnapshot.window
      : undefined

  return {
    snapshot: visibleWindow?.view,
    composer: composerDraft?.text ?? '',
    composerUserInformation: composerDraft?.userInformation,
    setComposerUserInformation: (value) =>
      composerStore.setComposerUserInformation(sessionId, value),
    composerImages: composerDraft?.images ?? EMPTY_COMPOSER_IMAGES,
    choosingImages: Boolean(currentOperations?.choosingImages),
    addComposerImages: (files) => composerStore.addComposerImages(sessionId, files),
    chooseComposerImages: () => composerStore.chooseComposerImages(sessionId),
    removeComposerImage: (id) => composerStore.removeComposerImage(sessionId, id),
    composerTerminals: composerDraft?.terminalAttachments ?? EMPTY_COMPOSER_TERMINALS,
    addComposerTerminalAttachment,
    updateComposerTerminalAttachment,
    removeComposerTerminalAttachment,
    composerConversations: composerDraft?.conversationAttachments ?? EMPTY_COMPOSER_CONVERSATIONS,
    addComposerConversationAttachment,
    removeComposerConversationAttachment,
    setComposer,
    setComposerDocument: (document) => composerStore.setComposerDocument(sessionId, document),
    composerRoute: composerDraft?.route,
    composerReturnedInputOperationId:
      composerDraft?.returnedInputOperationId ?? composerDraft?.queueReturnOperationId,
    composerSkills: composerDraft?.skills ?? EMPTY_COMPOSER_SKILLS,
    setComposerSkills: (skills: ComposerSkillSelection[]) =>
      composerStore.setComposerSkills(sessionId, skills),
    composerMention: composerDraft?.mention,
    setComposerMention,
    composerRevision: composerDraft?.revision ?? 0,
    seedComposerDraft,
    evictWarmWindows,
    clearSubmittedComposerDraft,
    syncToMain,
    loading: Boolean(
      sessionId &&
      visible &&
      (query.isFetching || (!query.isError && projectionSnapshot.readPending)),
    ),
    sending: Boolean(currentOperations?.sendingOperationId),
    stopping: Boolean(currentOperations?.stoppingOperationId),
    error: currentOperations?.error,
    clearError: () => {
      if (!sessionId) return
      composerStore.updateSessionOperations(sessionId, (current) => ({
        ...current,
        error: undefined,
      }))
    },
    send,
    saveCommentDraft,
    removeCommentDraft,
    undoWorkspaceChanges,
    respondNativePermission,
    respondNativeInput,
    respondRoleDelegation,
    revokeDelegationPolicy,
    nativeInputDrafts: projectionSnapshot.nativeInputDrafts,
    setNativeInputDraft,
    stop,
    stopSpecialistRun,
    evictWarmScope: (scopeKey: string) => projection.evictWarmWindows({ scopeKey }),
    evictComposerScope: (scopeKey: string) => composerStore.evictScope(scopeKey),
    history: {
      composerConversations: composerDraft?.conversationAttachments ?? EMPTY_COMPOSER_CONVERSATIONS,
      addComposerConversationAttachment,
      removeComposerConversationAttachment,
      decisionDraft: composerDraft?.decisionAnswers,
      setDecisionDraft: (draft) => composerStore.setDecisionDraft(sessionId, draft),
      clearDecisionDraft: (keepInMessage) =>
        composerStore.clearDecisionDraft(sessionId, keepInMessage),
      queueActions: {
        pending: Boolean(currentOperations?.queueOperationId) || restoringInput,
        steer: () => performQueueAction('steer'),
        remove: () => performQueueAction('remove'),
        resume: () => performQueueAction('resume'),
        setEnabled: (enabled) => performQueueAction('enabled', enabled),
        returnToComposer: () => returnQueuedInputToComposer(true),
        restoreReturned: () => returnQueuedInputToComposer(false),
      },
      admitComposerEdit: (nextChars) => composerStore.admitComposerEdit(sessionId, nextChars),
      restoringInput,
      restoreReturnedInput,
      discardReturnedInput,
      protectReading,
      readingPositionLost: Boolean(visibleWindow && projectionSnapshot.readingPositionLost),
      readError: query.error
        ? formatLocalizedError(query.error, tKey, t('conversation.error.load_failed'), {
            codeFallbacks: {
              TIMEOUT: t('conversation.error.read_timeout'),
              INTERNAL: t('conversation.error.load_failed'),
            },
          })
        : undefined,
      readErrorRemoteFailure: getRemoteFailure(query.error),
      warmRefreshPending: Boolean(visibleWindow && projectionSnapshot.warmRefreshPending),
      warmUnverified: Boolean(visibleWindow && projectionSnapshot.warmUnverified),
      retryRead: () => {
        if (sessionId && projection.isProjectionActive()) {
          void refetchConversation({ cancelRefetch: false })
        }
      },
      recoverAfterRemoteReconnect: () => {
        projection.recoverFromRemoteReconnect()
        if (sessionId && projection.isProjectionActive()) {
          void refetchConversation({ cancelRefetch: false })
        }
      },
      window: visibleWindow,
      loadingPage: Boolean(visibleWindow && projectionSnapshot.loadingPage),
      explicitAroundTargetId: visibleWindow ? projectionSnapshot.explicitAroundTargetId : undefined,
      failedExplicitAroundTargetId: visibleWindow
        ? projectionSnapshot.failedExplicitAroundTargetId
        : undefined,
      gapRecoveryPending: Boolean(visibleWindow && projectionSnapshot.gapRecoveryPending),
      loadingActivityKey: visibleWindow ? projectionSnapshot.loadingActivityKey : undefined,
      draftLimitExceeded: Boolean(visibleWindow && projectionSnapshot.draftLimitExceeded),
      draftPage: {
        hasMore: projectionSnapshot.draftHasMore,
        hasEarlier: projectionSnapshot.draftHasEarlier,
      },
      loadMoreDrafts,
      firstDraftPage,
      draftsLoading:
        !visibleWindow ||
        projectionSnapshot.draftsReadyRevision !== visibleWindow.view.commentsRevision ||
        (projectionSnapshot.warmUnverified && query.isError),
      draftError: Boolean(visibleWindow && projectionSnapshot.draftError),
      retryDrafts,
      retryComments,
      cachePatch,
      commentPages: projectionSnapshot.commentPages,
      loadingCommentsFor: projectionSnapshot.loadingCommentsFor,
      loadCommentPage,
      oversizedActivities: visibleWindow?.activityMeta ?? EMPTY_ACTIVITY_META,
      expandedActivityBody: visibleWindow ? projectionSnapshot.expandedActivityBody : undefined,
      pageError:
        visibleWindow && projectionSnapshot.pageError
          ? projectionSnapshot.pageErrorKey
            ? (tKey(projectionSnapshot.pageErrorKey) ?? projectionSnapshot.pageError)
            : projectionSnapshot.pageError
          : undefined,
      pageErrorRemoteFailure: visibleWindow ? projectionSnapshot.pageErrorRemoteFailure : undefined,
      activityError:
        visibleWindow && projectionSnapshot.activityError
          ? {
              ...projectionSnapshot.activityError,
              message: projectionSnapshot.activityError.messageKey
                ? (tKey(projectionSnapshot.activityError.messageKey) ??
                  projectionSnapshot.activityError.message)
                : projectionSnapshot.activityError.message,
            }
          : undefined,
      loadOlder,
      loadNewer,
      loadLatest,
      recoverLatest,
      recoverFromGap,
      historyResyncToken: visibleWindow ? projectionSnapshot.historyResyncToken : 0,
      removedMessageSequences: visibleWindow
        ? projectionSnapshot.removedMessageSequences
        : undefined,
      removedMessagesVersion: visibleWindow ? projectionSnapshot.removedMessagesVersion : 0,
      ensureMessage,
      cancelNavigation,
      loadActivities,
      setActivityReading,
      loadRunArtifacts,
      closeRunArtifacts,
      loadingArtifacts: visibleWindow ? projectionSnapshot.loadingArtifacts : undefined,
      artifactError: visibleWindow ? projectionSnapshot.artifactError : undefined,
      loadMoreActivityBody,
    },
  }
}
