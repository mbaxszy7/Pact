import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  MESSAGE_ANCHOR_TEXT_BASIS,
  type AnchoredComment,
  type CollaborationSession,
  type ConversationPatch,
  type MessageCommentAnchor,
  type Project,
} from '@pact/contracts'

import type { CodeReviewWorkbenchProps } from './CodeReviewWorkbench'

import { CodeIntelligenceWarmPool } from '../../app/code-intelligence-warm-pool'
import {
  hashWorkspaceChangeToken,
  WarmExplorerTreeStore,
  type WarmEvictionFilter,
} from '../../app/code-review-warm-cache'
import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import {
  useCodeReviewWorkbench,
  type CodeReviewWorkbenchState,
} from '../../app/useCodeReviewWorkbench'
import {
  resolveCodeTrailDisplayThreads,
  useCodeTrail,
  type CodeTrailLiveMessageLike,
  type CodeTrailLiveRunLike,
  type CodeTrailState,
} from '../../app/useCodeTrail'
import { useI18n } from '../../i18n/LocaleProvider'
import {
  CodeReviewEntryContext,
  DISABLED_CODE_REVIEW_ENTRY,
  type CodeReviewEntryContextValue,
  type OpenCodeReviewOptions,
  type OpenCodeTrailOptions,
} from './CodeReviewEntryContext'

const LazyCodeReviewWorkbench = lazy(async () => {
  const mod = await import('./CodeReviewWorkbench')
  return { default: mod.CodeReviewWorkbench }
})

export interface CodeReviewConversationSnapshotLike {
  readonly sessionId?: string | undefined
  readonly draftComments?: readonly AnchoredComment[] | undefined
  readonly commentsRevision?: number | undefined
  readonly nativeContexts?:
    | readonly { readonly continuationState?: string | undefined }[]
    | undefined
  readonly rebuildInputRecovery?: unknown
  readonly messages?: readonly CodeTrailLiveMessageLike[] | undefined
  readonly runs?:
    | readonly (CodeTrailLiveRunLike & {
        readonly workspaceChanges?:
          | {
              readonly id: string
              readonly state: string
              readonly revision?: number | undefined
              readonly postCheckpointId?: string | null | undefined
            }
          | null
          | undefined
      })[]
    | undefined
}

export function useCodeReviewEntry(input: {
  readonly session: CollaborationSession | undefined
  readonly projects: readonly Project[] | undefined
  readonly activeHostKey?: string | undefined
  readonly isRemoteDisconnected?: boolean | undefined
  readonly recoveryGeneration?: number | undefined
  readonly utilityRecovery?: number | undefined
  readonly remoteReconnectGeneration?: number | undefined
  readonly platform: string | undefined
  readonly blocked: readonly unknown[]
  readonly presence: {
    readonly nativeAttentionOpen: boolean
    readonly nativeQuitState: unknown
  }
  readonly conversation: {
    readonly snapshot: CodeReviewConversationSnapshotLike | undefined
    readonly removeCommentDraft: CodeReviewWorkbenchProps['onRemoveCommentDraft']
    readonly history?: {
      readonly cachePatch?: ((patch: ConversationPatch) => void) | undefined
      readonly retryRead?: (() => void) | undefined
    }
  }
  readonly panels: {
    readonly createFileComment: (
      anchor: Parameters<CodeReviewWorkbenchProps['onCreateFileComment']>[0],
      body: string,
      options?: { readonly sessionId?: string | undefined },
    ) => ReturnType<CodeReviewWorkbenchProps['onCreateFileComment']>
    readonly navigateMainMessageTarget: (
      parentSessionId: string,
      target: {
        messageId: string
        startOffset: number
        endOffset: number
        textBasis?: MessageCommentAnchor['textBasis'] | undefined
      },
    ) => void
  }
  readonly notifications: {
    readonly showWarning: (message: string) => void
    readonly showToast: (message: string) => void
  }
}): {
  readonly open: boolean
  readonly evictWarm: (filter: WarmEvictionFilter) => void
  readonly evictHostHard: (hostKey: string) => void
  readonly shellProps: Omit<
    Parameters<typeof CodeReviewShell>[0],
    'children' | 'nativeAttention' | 'sessionReminderNotice' | 'quitConfirmation' | 'toastNotice'
  >
} {
  const project = input.session
    ? input.projects?.find((candidate) => candidate.id === input.session!.projectId)
    : undefined
  const activeHostKey = input.activeHostKey ?? 'local'
  const isRemoteDisconnected = Boolean(input.isRemoteDisconnected)
  const recoveryGeneration = input.recoveryGeneration ?? 0
  const utilityRecovery = input.utilityRecovery ?? 0
  const remoteReconnectGeneration = input.remoteReconnectGeneration ?? 0
  const [warmExplorerStore] = useState(() => new WarmExplorerTreeStore())
  const [warmLeasePool] = useState(() => new CodeIntelligenceWarmPool())
  const pendingDisposeRef = useRef(false)

  // Keep activeHostKey synchronized with Main ActiveHostRouter's host-switch lease revocation contract.
  useEffect(() => {
    warmLeasePool.syncActiveHost(activeHostKey)
  }, [activeHostKey, warmLeasePool])

  const prevUtilityRecoveryRef = useRef(utilityRecovery)
  useEffect(() => {
    if (prevUtilityRecoveryRef.current !== utilityRecovery) {
      prevUtilityRecoveryRef.current = utilityRecovery
      // Generation-gated: preserve any foreground lease already attached by child useEffect for the new generation.
      warmLeasePool.invalidateLocalUtility(recoveryGeneration)
    }
  }, [recoveryGeneration, utilityRecovery, warmLeasePool])

  const prevRemoteReconnectRef = useRef<{ readonly hostKey: string; readonly gen: number }>({
    hostKey: activeHostKey,
    gen: remoteReconnectGeneration,
  })
  useEffect(() => {
    const prev = prevRemoteReconnectRef.current
    prevRemoteReconnectRef.current = { hostKey: activeHostKey, gen: remoteReconnectGeneration }
    if (
      activeHostKey !== 'local' &&
      prev.hostKey === activeHostKey &&
      prev.gen !== remoteReconnectGeneration
    ) {
      warmLeasePool.invalidateHostConnection(activeHostKey, recoveryGeneration)
    }
  }, [activeHostKey, recoveryGeneration, remoteReconnectGeneration, warmLeasePool])

  useEffect(() => {
    if (isRemoteDisconnected && activeHostKey !== 'local') {
      warmLeasePool.invalidateHostConnection(activeHostKey)
    }
  }, [activeHostKey, isRemoteDisconnected, warmLeasePool])

  // StrictMode-safe deferred cleanup (matches useConversation.ts): a synchronous StrictMode
  // double-mount clears `pendingDisposeRef` before the microtask runs, preventing permanent disposal.
  useEffect(() => {
    pendingDisposeRef.current = false
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        const now = Date.now()
        warmExplorerStore.pruneExpired(now)
        warmLeasePool.pruneExpired(now)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      pendingDisposeRef.current = true
      queueMicrotask(() => {
        if (!pendingDisposeRef.current) return
        warmLeasePool.dispose()
        warmExplorerStore.clear()
      })
    }
  }, [warmExplorerStore, warmLeasePool])

  const handleWorkspaceMutated = useCallback(
    (physicalWorkspaceKey: string) => {
      warmExplorerStore.markWorkspaceDirty(physicalWorkspaceKey)
      warmLeasePool.invalidateBackgroundWorkspace(physicalWorkspaceKey)
    },
    [warmExplorerStore, warmLeasePool],
  )
  const nativeQuitOpen = Boolean(input.presence.nativeQuitState)
  const canOpenWorkbench = Boolean(
    input.session &&
    !input.session.parentSessionId &&
    project &&
    !project.archivedAt &&
    !input.blocked.some(Boolean) &&
    !input.presence.nativeAttentionOpen &&
    !nativeQuitOpen,
  )
  const canOpenCodeReview = canOpenWorkbench && !isRemoteDisconnected
  const { workspaceChangeToken, trailRunsSignature } = useMemo(() => {
    const snapshot = input.conversation.snapshot
    const hasMatchedSnapshot = Boolean(
      input.session && snapshot && (!snapshot.sessionId || snapshot.sessionId === input.session.id),
    )
    const matchedRuns = hasMatchedSnapshot ? (snapshot?.runs ?? []) : []
    const runsSig = matchedRuns
      .filter((run) => Boolean(run.workspaceChanges))
      .map((run) => {
        const cs = run.workspaceChanges!
        return `${cs.id}:${cs.state}:${cs.revision ?? 0}:${cs.postCheckpointId ?? ''}`
      })
      .join('|')
    const allRunsSig = matchedRuns
      .map(
        (run) =>
          `${run.id ?? ''}:${run.status ?? ''}:${run.responseMessageId ?? ''}:${run.failureKind ?? ''}:${run.controlDisposition ?? ''}:${run.steerSummary?.lastInputMessageId ?? ''}`,
      )
      .join('|')
    return {
      // Only emit a workspaceChangeToken when a session-matched snapshot is loaded so transient
      // unloaded/mismatched snapshots during session switches never fabricate false mutations.
      workspaceChangeToken: hasMatchedSnapshot
        ? `${input.session?.workspaceGeneration ?? 0}:${runsSig}`
        : undefined,
      trailRunsSignature: allRunsSig,
    }
  }, [input.conversation.snapshot, input.session])
  const workspaceChangeDigest = useMemo(
    () => hashWorkspaceChangeToken(workspaceChangeToken),
    [workspaceChangeToken],
  )
  const workbench = useCodeReviewWorkbench({
    activeHostKey,
    remoteDisconnected: isRemoteDisconnected,
    recoveryGeneration,
    onCacheConversationPatch: input.conversation.history?.cachePatch,
    onRefreshConversation: input.conversation.history?.retryRead,
    sessionId: input.session?.id,
    projectId: project?.id,
    projectKind: project?.kind,
    worktreeId: input.session?.worktree?.id,
    workspaceGeneration: input.session?.workspaceGeneration,
    workspaceChangeToken,
    onWorkspaceMutated: handleWorkspaceMutated,
    enabled: canOpenWorkbench,
    draftComments: input.conversation.snapshot?.draftComments ?? [],
    commentsRevision: input.conversation.snapshot?.commentsRevision ?? 0,
    onNotice: input.notifications.showWarning,
    onToast: input.notifications.showToast,
  })
  const evictWorkbenchWarmState = workbench.evictWarmState
  const evictWarm = useCallback(
    (filter: WarmEvictionFilter) => {
      evictWorkbenchWarmState?.(filter)
      warmExplorerStore.evict(filter)
      warmLeasePool.evict(filter)
    },
    [evictWorkbenchWarmState, warmExplorerStore, warmLeasePool],
  )
  const evictHostHard = useCallback(
    (hostKey: string) => {
      evictWorkbenchWarmState?.({ hostKey })
      warmExplorerStore.evict({ hostKey })
      warmLeasePool.invalidateHostConnection(hostKey)
    },
    [evictWorkbenchWarmState, warmExplorerStore, warmLeasePool],
  )
  const codeTrail = useCodeTrail({
    activeHostKey,
    sessionId: input.session?.id,
    enabled: canOpenWorkbench,
    refreshPaused: isRemoteDisconnected,
    refreshSignal: workbench.open
      ? `${input.conversation.snapshot?.commentsRevision ?? 0}:${trailRunsSignature}:${recoveryGeneration}`
      : undefined,
    onNotice: input.notifications.showWarning,
  })
  const liveTrailThreads = useMemo(() => {
    const snapshot = input.conversation.snapshot
    const matchesSession =
      Boolean(input.session) && (!snapshot?.sessionId || snapshot.sessionId === input.session?.id)
    if (!matchesSession) return codeTrail.threads
    return resolveCodeTrailDisplayThreads(codeTrail.threads, {
      messages: snapshot?.messages,
      runs: snapshot?.runs,
    })
  }, [codeTrail.threads, input.conversation.snapshot, input.session])
  const codeTrailWithLiveThreads = useMemo<CodeTrailState>(
    () => ({
      ...codeTrail,
      threads: liveTrailThreads,
    }),
    [codeTrail, liveTrailThreads],
  )
  const exitTrail = codeTrail.exitTrail
  const openTrail = codeTrail.openTrail
  const openWorkbench = workbench.openWorkbench
  const closeWorkbench = workbench.closeWorkbench
  const closeWorkbenchAndTrail = useCallback(() => {
    exitTrail()
    closeWorkbench()
  }, [exitTrail, closeWorkbench])
  const workbenchWithTrailClose = useMemo<CodeReviewWorkbenchState>(
    () => ({
      ...workbench,
      closeWorkbench: closeWorkbenchAndTrail,
    }),
    [closeWorkbenchAndTrail, workbench],
  )
  const openNormalReview = useCallback(
    (options?: OpenCodeReviewOptions) => {
      exitTrail()
      openWorkbench(options)
    },
    [exitTrail, openWorkbench],
  )
  const openCodeTrail = useCallback(
    (options: OpenCodeTrailOptions) => {
      openWorkbench()
      void openTrail(options)
    },
    [openTrail, openWorkbench],
  )
  const sessionId = input.session?.id
  const navigateMainMessageTarget = input.panels.navigateMainMessageTarget
  const locateChatMessage = useCallback(
    (messageId: string) => {
      closeWorkbenchAndTrail()
      if (!sessionId) return
      navigateMainMessageTarget(sessionId, {
        messageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      })
    },
    [closeWorkbenchAndTrail, navigateMainMessageTarget, sessionId],
  )
  useEffect(() => {
    if (!canOpenCodeReview || workbench.open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey) {
        if (event.key.toLowerCase() !== 'e') return
        const target = event.target instanceof HTMLElement ? event.target : null
        if (
          target &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        ) {
          return
        }
        event.preventDefault()
        openNormalReview()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canOpenCodeReview, openNormalReview, workbench.open])

  const entryValue = useMemo<CodeReviewEntryContextValue>(
    () =>
      canOpenCodeReview
        ? {
            canOpenCodeReview,
            sessionId,
            openCodeReview: openNormalReview,
            openCodeTrail,
            lastTrailStepById: codeTrail.lastStepByTrailId,
          }
        : DISABLED_CODE_REVIEW_ENTRY,
    [canOpenCodeReview, codeTrail.lastStepByTrailId, openCodeTrail, openNormalReview, sessionId],
  )
  return {
    open: workbench.open,
    evictWarm,
    evictHostHard,
    shellProps: {
      activeHostKey,
      recoveryGeneration,
      workspaceChangeDigest,
      warmExplorerStore,
      warmLeasePool,
      entryValue,
      workbench: workbenchWithTrailClose,
      codeTrail: codeTrailWithLiveThreads,
      onLocateChatMessage: locateChatMessage,
      session: input.session,
      project,
      platform: input.platform,
      snapshot: input.conversation.snapshot,
      nativeAttentionOpen: input.presence.nativeAttentionOpen,
      nativeQuitOpen,
      onCreateFileComment: (anchor, body) =>
        input.panels.createFileComment(anchor, body, { sessionId: input.session!.id }),
      onRemoveCommentDraft: input.conversation.removeCommentDraft,
      onNotice: input.notifications.showWarning,
      onToast: input.notifications.showToast,
    },
  }
}

export function CodeReviewShell(props: {
  readonly activeHostKey?: string | undefined
  readonly recoveryGeneration?: number | undefined
  readonly workspaceChangeDigest?: string | undefined
  readonly warmExplorerStore?: WarmExplorerTreeStore | undefined
  readonly warmLeasePool?: CodeIntelligenceWarmPool | undefined
  readonly entryValue: CodeReviewEntryContextValue
  readonly workbench: CodeReviewWorkbenchState
  readonly codeTrail?: CodeTrailState | undefined
  readonly onLocateChatMessage?: ((messageId: string) => void) | undefined
  readonly session: CollaborationSession | undefined
  readonly project: Project | undefined
  readonly platform: string | undefined
  readonly snapshot: CodeReviewConversationSnapshotLike | undefined
  readonly nativeAttentionOpen: boolean
  readonly nativeQuitOpen: boolean
  readonly onCreateFileComment: CodeReviewWorkbenchProps['onCreateFileComment']
  readonly onRemoveCommentDraft: CodeReviewWorkbenchProps['onRemoveCommentDraft']
  readonly onNotice: (message: string) => void
  readonly onToast: (message: string) => void
  readonly toastNotice: React.ReactNode
  readonly sessionReminderNotice: React.ReactNode
  readonly nativeAttention: React.ReactNode
  readonly quitConfirmation: React.ReactNode
  readonly children: React.ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  const hidden = props.workbench.open || props.nativeAttentionOpen
  const nativeInputBlocked = Boolean(
    props.snapshot?.nativeContexts?.some((ctx) => ctx.continuationState === 'waiting_user'),
  )
  const recoveryBlocked = Boolean(
    props.snapshot?.nativeContexts?.some((ctx) => ctx.continuationState === 'recovery_required') ||
    props.snapshot?.rebuildInputRecovery,
  )
  return (
    <WorkspaceHostKeyProvider hostKey={props.activeHostKey ?? 'local'}>
      <CodeReviewEntryContext.Provider value={props.entryValue}>
        <div className="relative h-full min-h-0">
          <div
            className="h-full min-h-0"
            inert={hidden || props.nativeQuitOpen}
            aria-hidden={hidden || undefined}
            style={{ visibility: hidden ? 'hidden' : 'visible' }}
          >
            {props.children}
          </div>
          {props.workbench.open && props.session && props.project ? (
            <div className="absolute inset-0 z-30 flex h-full min-h-0 flex-col">
              <Suspense
                fallback={
                  <div className="grid h-full w-full place-items-center bg-canvas text-caption text-secondary">
                    {t('code_review.explorer.loading')}
                  </div>
                }
              >
                <LazyCodeReviewWorkbench
                  key={`${props.activeHostKey ?? 'local'}:${props.session.id}`}
                  workbench={props.workbench}
                  codeTrail={props.codeTrail}
                  projectKind={props.project.kind}
                  onLocateChatMessage={props.onLocateChatMessage}
                  sessionId={props.session.id}
                  sessionTitle={props.session.title}
                  projectId={props.project.id}
                  projectName={props.project.name}
                  worktreeId={props.session.worktree?.id}
                  workspaceGeneration={props.session.workspaceGeneration}
                  workspaceChangeDigest={props.workspaceChangeDigest}
                  recoveryGeneration={props.recoveryGeneration}
                  warmExplorerStore={props.warmExplorerStore}
                  warmLeasePool={props.warmLeasePool}
                  platform={props.platform}
                  draftComments={props.snapshot?.draftComments ?? []}
                  nativeInputBlocked={nativeInputBlocked}
                  recoveryBlocked={recoveryBlocked}
                  onCreateFileComment={props.onCreateFileComment}
                  onRemoveCommentDraft={props.onRemoveCommentDraft}
                  onNotice={props.onNotice}
                  onToast={props.onToast}
                />
              </Suspense>
              {props.toastNotice}
            </div>
          ) : null}
          {props.nativeAttention ? (
            <>
              {props.nativeAttention}
              {props.sessionReminderNotice}
              {props.toastNotice}
            </>
          ) : null}
          {props.quitConfirmation}
        </div>
      </CodeReviewEntryContext.Provider>
    </WorkspaceHostKeyProvider>
  )
}
