import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type {
  AnchoredComment,
  FileCommentAnchor,
  MessageCommentAnchor,
  SessionSettingsEditorState,
  SideChatSyncMainReceipt,
} from '@pact/contracts'

import { isLocalRasterImagePath, MESSAGE_ANCHOR_TEXT_BASIS } from '@pact/contracts'

import type { ProjectFileTarget } from '../components/conversation/MessageMarkdown'
import type { RichPreviewPayload } from '../components/conversation/rich-media/rich-media-types'
import type {
  SkillDocumentPanelState,
  SkillDocumentTarget,
} from '../components/conversation/SkillDocumentPanel'
import type {
  CommentDraftSaveOutcome,
  ConversationFlow,
} from '../components/conversation/useConversation'
import type { ProjectFilePanelState } from '../components/project-file/ProjectFilePanel'
import type { HtmlViewportMode } from '../components/project-file/ProjectHtmlViewer'
import type { WorkspaceChangesPanelState } from '../components/project-file/WorkspaceChangesPanel'
import type { AppToastTone } from '../components/workspace/AppToast'

import {
  invalidateRemoteWorkspaceMediaCache,
  type RemoteMediaLifecyclePhase,
} from '../components/conversation/rich-media/WorkspaceImageEmbed'
import { isMarkdownPreviewAutoDefault } from '../components/project-file/ProjectMarkdownViewer'
import { useI18n } from '../i18n/LocaleProvider'
import {
  activatePreviewTab,
  beginPreviewTabRehydrate,
  buildFilePreviewTabId,
  cancelLoadingPreviewTab,
  closeAllPreviewTabs,
  closeOtherPreviewTabs,
  closePreviewTab,
  closePreviewTabsToRight,
  dehydrateBackgroundPreviewPayloads,
  dehydrateStreamedImagePreviewPayloads,
  EMPTY_PREVIEW_WORKBENCH_STATE,
  getNextPreviewTabIdleExpiryAt,
  getSessionPreviewTabs,
  isPreviewTabDehydrated,
  isPreviewTabIdleExpired,
  needsRemoteReconnectRehydrate,
  normalizePreviewTargetKey,
  openFilePreviewTab,
  openRichBlockPreviewTab,
  pinPreviewTab,
  resolvePreviewTabRequest,
  updatePreviewTabUi,
  type PreviewTab,
  type PreviewTabViewMode,
  type PreviewWorkbenchState,
} from './preview-tabs'
import {
  acquireSharedPreviewReadSlot,
  releaseSharedPreviewReadSlot,
} from './project-file-read-scheduler'

const WORKBENCH_READ_DEADLINE_MS = 35_000

interface PendingWorkbenchReadEntry {
  readonly readKey: string
  readonly ipcRequestId: string
  readonly sessionId: string
  readonly tabId: string
  readonly tabRequestId: number
  state: 'queued' | 'dispatched' | 'settled'
  cancelled: boolean
  navEpoch: number
  readonly reconnectGen: number
  deadlineTimer?: number | undefined
  latestOptions?:
    | {
        readonly isCurrent?: (() => boolean) | undefined
        readonly sideChatBackId?: string | undefined
        readonly dismissSideChatOnSuccess?: boolean | undefined
        readonly clearInspectionTargetsOnSuccess?: boolean | undefined
        readonly silentRehydrate?: boolean | undefined
      }
    | undefined
  cancelQueued?: (() => void) | undefined
}

export interface PreviewWorkbenchFlow {
  readonly tabs: readonly PreviewTab[]
  readonly activeTabId: string | undefined
  readonly activeTab: PreviewTab | undefined
  readonly onSelectTab: (tabId: string) => void
  readonly onPinTab: (tabId: string, pinned?: boolean) => void
  readonly onCloseTab: (tabId: string) => void
  readonly onCloseOtherTabs: (tabId: string) => void
  readonly onCloseTabsToRight: (tabId: string) => void
  readonly onViewModeChange: (mode: PreviewTabViewMode) => void
  readonly onHtmlViewportChange: (viewport: HtmlViewportMode) => void
  readonly onStartComment: () => void
}

export interface WorkspaceProjectFilePanelState extends ProjectFilePanelState {
  requestId?: number | undefined
}

export interface WorkspaceChangesNavigationTarget {
  sessionId: string
  changeSetId: string
  path: string
  revision?: number | undefined
  expectedGeneration?: number | undefined
}

export type WorkspaceChangesNavigationGuard = (target: WorkspaceChangesNavigationTarget) => boolean

export interface MessageNavigationState {
  sessionId: string
  navigationId: string
  messageId: string
  queuedOperationId?: string | undefined
  startOffset: number
  endOffset: number
  textBasis?: MessageCommentAnchor['textBasis']
  plan?: MessageCommentAnchor['plan']
  report?: MessageCommentAnchor['report']
}

export interface CreateFileCommentOptions {
  commentId?: string | undefined
  sessionId?: string | undefined
  requestId?: string | undefined
  mode?: 'create' | 'edit' | undefined
}

export interface WorkspacePanelsFlow {
  projectFilePanel: WorkspaceProjectFilePanelState | undefined
  projectFileSessionId: string | undefined
  workspaceChangesPanel: WorkspaceChangesPanelState | undefined
  visibleWorkspaceChangesPanel: WorkspaceChangesPanelState | undefined
  changesNavigationToken: number
  fileNavigationToken: number
  projectFilePanelExpanded: boolean
  setProjectFilePanelExpanded: React.Dispatch<React.SetStateAction<boolean>>
  skillDocumentPanel: SkillDocumentPanelState | undefined
  richPreviewPanel: RichPreviewPayload | undefined
  previewWorkbench: PreviewWorkbenchFlow
  messageNavigation: MessageNavigationState | undefined
  setMessageNavigation: React.Dispatch<React.SetStateAction<MessageNavigationState | undefined>>
  overlayCloseToken: number
  inspectionResetToken: number
  clearInspectionTargets: () => void
  invalidateContextRead: () => number
  invalidateRemoteStreamedImages: (options: {
    readonly phase: RemoteMediaLifecyclePhase
    readonly rehydrateActive?: boolean
  }) => void
  clearContextPanels: (options?: { clearMessageNavigation?: boolean }) => void
  dismissInspectorForMainFocus: (options?: {
    clearMessageNavigation?: boolean
    closePlanOverlay?: boolean
  }) => void
  clearWorkspaceChangesPanel: () => void
  focusChangesTab: () => void
  registerChangesNavigationGuard: (guard: WorkspaceChangesNavigationGuard | undefined) => void
  confirmExternalWorkspaceChanges: (target: WorkspaceChangesNavigationTarget) => void
  readSkillDocument: (
    sessionId: string,
    skill: SkillDocumentTarget,
    activeFile?: string,
  ) => Promise<void>
  openSkillDocument: (skill: SkillDocumentTarget, sessionIdOverride?: string) => void
  retrySkillDocument: () => void
  selectSkillDocumentFile: (relativePath: string) => void
  openProjectFile: (target: ProjectFileTarget, sessionIdOverride?: string) => void
  openRichPreview: (payload: RichPreviewPayload) => void
  openSideChatRichPreview: (payload: RichPreviewPayload, sideChatId: string) => void
  openWorkspaceChanges: (
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
    targetSessionId?: string,
  ) => void
  openSideChatProjectFile: (target: ProjectFileTarget, sideChatId: string) => void
  openSideChatSkillDocument: (sideChatId: string, skill: SkillDocumentTarget) => void
  openSideChatWorkspaceChanges: (
    sideChatId: string,
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
  ) => void
  viewSyncedMainMessage: (receipt: SideChatSyncMainReceipt) => void
  jumpToSelectedSessionMessage: (messageId: string) => void
  navigateMainMessageTarget: (
    parentSessionId: string,
    target: {
      messageId: string
      queuedOperationId?: string | undefined
      startOffset: number
      endOffset: number
      textBasis?: MessageCommentAnchor['textBasis'] | undefined
      report?: MessageCommentAnchor['report'] | undefined
    },
    options?: {
      expectSessionSwitch?: boolean
      dismissPanels?: boolean
      isCurrent?: () => boolean
    },
  ) => void
  openCommentById: (
    requestedSessionId: string,
    commentId: string,
    options?: {
      expectedParentSessionId?: string
      expectSessionSwitch?: boolean
      dismissPanels?: boolean
      isCurrent?: () => boolean
      onOpenCutoffSideChat?: (
        sideChatId: string,
        onOpened: (resolvedSideChatId: string) => void,
      ) => void
    },
  ) => void
  openSentComment: (comment: AnchoredComment) => void
  createFileComment: (
    anchor: FileCommentAnchor,
    body: string,
    options?: CreateFileCommentOptions,
  ) => Promise<CommentDraftSaveOutcome>
  retryProjectFile: () => void
}

export function useWorkspacePanels({
  selectedSessionId,
  selectedSessionIdRef,
  activeSideChatId,
  previewBackToSideChatId,
  workspaceChangesPanel,
  setWorkspaceChangesPanel,
  projectFileSessionId,
  setProjectFileSessionId,
  messageNavigation: controlledMessageNavigation,
  setMessageNavigation: setControlledMessageNavigation,
  changesTabVisible = false,
  fileTabVisible = false,
  activeHostKey = 'local',
  isRemoteDisconnected = false,
  waitForInterest,
  utilityRecovery = 0,
  inspectorNavigationEpochRef,
  onInspectorNavigate,
  conversation,
  sideChatConversation,
  setSessionSettingsOpen,
  setSessionSettingsEditorState,
  setSideChatsOpen,
  setActiveSideChatId,
  setPreviewBackToSideChatId,
  maybeDiscardEmptySideChat,
  openSideChatDetail,
  showToast,
}: {
  selectedSessionId: string | undefined
  selectedSessionIdRef: React.RefObject<string | undefined>
  activeSideChatId: string | undefined
  previewBackToSideChatId: string | undefined
  workspaceChangesPanel: WorkspaceChangesPanelState | undefined
  setWorkspaceChangesPanel: React.Dispatch<
    React.SetStateAction<WorkspaceChangesPanelState | undefined>
  >
  projectFileSessionId: string | undefined
  setProjectFileSessionId: React.Dispatch<React.SetStateAction<string | undefined>>
  messageNavigation?: MessageNavigationState | undefined
  setMessageNavigation?:
    | React.Dispatch<React.SetStateAction<MessageNavigationState | undefined>>
    | undefined
  changesTabVisible?: boolean | undefined
  fileTabVisible?: boolean | undefined
  activeHostKey?: string | undefined
  isRemoteDisconnected?: boolean | undefined
  waitForInterest?: (() => Promise<boolean>) | undefined
  utilityRecovery?: number | undefined
  inspectorNavigationEpochRef?: React.RefObject<number> | undefined
  onInspectorNavigate?: (() => void) | undefined
  conversation: Pick<ConversationFlow, 'snapshot' | 'saveCommentDraft'>
  sideChatConversation: Pick<ConversationFlow, 'snapshot' | 'saveCommentDraft'>
  setSessionSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>
  setSessionSettingsEditorState: React.Dispatch<
    React.SetStateAction<SessionSettingsEditorState | undefined>
  >
  setSideChatsOpen: React.Dispatch<React.SetStateAction<boolean>>
  setActiveSideChatId: React.Dispatch<React.SetStateAction<string | undefined>>
  setPreviewBackToSideChatId: React.Dispatch<React.SetStateAction<string | undefined>>
  maybeDiscardEmptySideChat: (sideChatId: string) => boolean
  openSideChatDetail: (sideChatId: string) => void
  showToast: (message: string, tone?: AppToastTone) => void
}): WorkspacePanelsFlow {
  const { t } = useI18n()
  const [workbenchState, setWorkbenchState] = useState<PreviewWorkbenchState>(
    EMPTY_PREVIEW_WORKBENCH_STATE,
  )
  const [activeWorkbenchSessionId, setActiveWorkbenchSessionId] = useState<string | undefined>()
  const [projectFilePanelExpanded, setProjectFilePanelExpanded] = useState(false)
  const [skillDocumentPanel, setSkillDocumentPanel] = useState<SkillDocumentPanelState>()
  const { tabs: activePreviewTabs, activeTab: activePreviewTab } = useMemo(
    () => getSessionPreviewTabs(workbenchState, activeWorkbenchSessionId),
    [workbenchState, activeWorkbenchSessionId],
  )
  const projectFilePanel = useMemo<WorkspaceProjectFilePanelState | undefined>(() => {
    if (!activePreviewTab || activePreviewTab.kind === 'rich-block' || !activePreviewTab.target) {
      return undefined
    }
    return {
      target: activePreviewTab.target,
      file: activePreviewTab.file,
      image: activePreviewTab.image,
      loading: activePreviewTab.loading,
      error: activePreviewTab.error,
      requestId: activePreviewTab.requestId,
    }
  }, [activePreviewTab])
  const richPreviewPanel =
    activePreviewTab?.kind === 'rich-block' ? activePreviewTab.richPayload : undefined
  const workbenchStateRef = useRef(workbenchState)
  const activeWorkbenchSessionIdRef = useRef(activeWorkbenchSessionId)
  const activePreviewTabsRef = useRef(activePreviewTabs)
  const activePreviewTabRef = useRef(activePreviewTab)
  const readProjectFileRef = useRef<
    (
      sessionId: string,
      target: ProjectFileTarget,
      options?: {
        isCurrent?: (() => boolean) | undefined
        sideChatBackId?: string | undefined
        dismissSideChatOnSuccess?: boolean | undefined
        clearInspectionTargetsOnSuccess?: boolean | undefined
        pin?: boolean | undefined
        forceFresh?: boolean | undefined
        silentRehydrate?: boolean | undefined
      },
    ) => Promise<void>
  >(async () => undefined)
  useLayoutEffect(() => {
    workbenchStateRef.current = workbenchState
    activeWorkbenchSessionIdRef.current = activeWorkbenchSessionId
    activePreviewTabsRef.current = activePreviewTabs
    activePreviewTabRef.current = activePreviewTab
  }, [workbenchState, activeWorkbenchSessionId, activePreviewTabs, activePreviewTab])

  // Deterministic cleanup of connection-bound leased image URLs (e.g. Web Blob URLs) whenever
  // a preview tab closes, reloads, evicts, dehydrates in-batch, switches host, or unmounts.
  const ownedMediaLeaseIdsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const liveLeaseIds = new Set<string>()
    for (const tabs of Object.values(workbenchState.tabsBySession)) {
      for (const tab of tabs) {
        const leaseId = tab.image?.mediaLease?.resourceId
        if (leaseId) {
          liveLeaseIds.add(leaseId)
          ownedMediaLeaseIdsRef.current.add(leaseId)
        }
      }
    }
    for (const ownedLeaseId of Array.from(ownedMediaLeaseIdsRef.current)) {
      if (!liveLeaseIds.has(ownedLeaseId)) {
        ownedMediaLeaseIdsRef.current.delete(ownedLeaseId)
        window.pact?.releaseProjectImageLease?.(ownedLeaseId)
      }
    }
  }, [workbenchState])
  useEffect(() => {
    const ownedLeases = ownedMediaLeaseIdsRef.current
    return () => {
      for (const leaseId of Array.from(ownedLeases)) {
        window.pact?.releaseProjectImageLease?.(leaseId)
      }
      ownedLeases.clear()
    }
  }, [])
  const [uncontrolledMessageNavigation, setUncontrolledMessageNavigation] = useState<
    MessageNavigationState | undefined
  >()
  const messageNavigation = setControlledMessageNavigation
    ? controlledMessageNavigation
    : uncontrolledMessageNavigation
  const setMessageNavigationState =
    setControlledMessageNavigation ?? setUncontrolledMessageNavigation
  const [overlayCloseToken, setOverlayCloseToken] = useState(0)
  const [inspectionResetToken, setInspectionResetToken] = useState(0)
  const [changesNavigationToken, setChangesNavigationToken] = useState(0)
  const [fileNavigationToken, setFileNavigationToken] = useState(0)

  const clearInspectionTargets = useCallback((): void => {
    setInspectionResetToken((current) => current + 1)
  }, [])

  const projectFileRequestRef = useRef(0)
  const previewTabRequestRef = useRef(0)
  const inFlightWorkbenchReadsRef = useRef(new Map<string, PendingWorkbenchReadEntry>())
  /** Synchronous tab-request ownership table so queued wakes in the same React batch never mistake an uncommitted tab for an evicted one. */
  const liveTabRequestIdsRef = useRef(new Map<string, number>())
  const mountedRef = useRef(true)
  const skillDocumentRequestRef = useRef<string | undefined>(undefined)
  const viewSourceTimerRef = useRef<number | undefined>(undefined)

  const releaseWorkbenchReadSlot = useCallback((): void => {
    releaseSharedPreviewReadSlot()
  }, [])

  const cancelWorkbenchReadEntry = useCallback(
    (
      entry: PendingWorkbenchReadEntry,
      options?: { readonly clearLoadingState?: boolean },
    ): void => {
      const wasDispatched = entry.state === 'dispatched'
      const alreadyCancelled = entry.cancelled
      entry.cancelled = true
      if (entry.deadlineTimer !== undefined) {
        window.clearTimeout(entry.deadlineTimer)
        entry.deadlineTimer = undefined
      }
      if (entry.state === 'queued') {
        entry.cancelQueued?.()
      } else if (wasDispatched && !alreadyCancelled) {
        void window.pact?.cancelProjectPreviewRead?.(entry.ipcRequestId)?.catch(() => undefined)
      }
      if (inFlightWorkbenchReadsRef.current.get(entry.readKey) === entry) {
        inFlightWorkbenchReadsRef.current.delete(entry.readKey)
      }
      const tabOwnerKey = `${entry.sessionId}\0${entry.tabId}`
      if (liveTabRequestIdsRef.current.get(tabOwnerKey) === entry.tabRequestId) {
        liveTabRequestIdsRef.current.delete(tabOwnerKey)
      }
      if (options?.clearLoadingState !== false && mountedRef.current) {
        setWorkbenchState((current) =>
          cancelLoadingPreviewTab(current, entry.sessionId, entry.tabId, entry.tabRequestId),
        )
      }
    },
    [],
  )

  const cancelWorkbenchReadsWhere = useCallback(
    (
      predicate: (entry: PendingWorkbenchReadEntry) => boolean,
      options?: { readonly clearLoadingState?: boolean },
    ): void => {
      for (const entry of inFlightWorkbenchReadsRef.current.values()) {
        if (predicate(entry)) {
          cancelWorkbenchReadEntry(entry, options)
        }
      }
    },
    [cancelWorkbenchReadEntry],
  )

  const cancelReadsEvictedByTransition = useCallback(
    (
      prevState: PreviewWorkbenchState,
      nextState: PreviewWorkbenchState,
      targetSessionId: string,
      skipEntry?: PendingWorkbenchReadEntry,
    ): void => {
      const survivingSessions = new Set(nextState.sessionOrder)
      const prunedSessions = new Set(
        prevState.sessionOrder.filter((sid) => !survivingSessions.has(sid)),
      )
      const prevTabs = prevState.tabsBySession[targetSessionId] ?? []
      const survivingIds = new Set(
        (nextState.tabsBySession[targetSessionId] ?? []).map((tab) => tab.id),
      )
      const evictedIds = new Set(
        prevTabs.map((tab) => tab.id).filter((id) => !survivingIds.has(id)),
      )
      if (prunedSessions.size === 0 && evictedIds.size === 0) return
      for (const ownerKey of liveTabRequestIdsRef.current.keys()) {
        const sep = ownerKey.indexOf('\0')
        const sid = sep >= 0 ? ownerKey.slice(0, sep) : ''
        const tid = sep >= 0 ? ownerKey.slice(sep + 1) : ''
        if (prunedSessions.has(sid) || (sid === targetSessionId && evictedIds.has(tid))) {
          if (!(skipEntry && skipEntry.sessionId === sid && skipEntry.tabId === tid)) {
            liveTabRequestIdsRef.current.delete(ownerKey)
          }
        }
      }
      cancelWorkbenchReadsWhere(
        (entry) =>
          entry !== skipEntry &&
          (prunedSessions.has(entry.sessionId) ||
            (entry.sessionId === targetSessionId && evictedIds.has(entry.tabId))),
        { clearLoadingState: false },
      )
    },
    [cancelWorkbenchReadsWhere],
  )

  const acquireWorkbenchReadSlot = useCallback(
    (entry: PendingWorkbenchReadEntry): Promise<boolean> | undefined => {
      const cleanupOnCancel = (): void => {
        entry.state = 'settled'
        entry.cancelled = true
        entry.cancelQueued = undefined
        if (inFlightWorkbenchReadsRef.current.get(entry.readKey) === entry) {
          inFlightWorkbenchReadsRef.current.delete(entry.readKey)
        }
        const tabOwnerKey = `${entry.sessionId}\0${entry.tabId}`
        if (liveTabRequestIdsRef.current.get(tabOwnerKey) === entry.tabRequestId) {
          liveTabRequestIdsRef.current.delete(tabOwnerKey)
        }
        if (mountedRef.current) {
          setWorkbenchState((current) =>
            cancelLoadingPreviewTab(current, entry.sessionId, entry.tabId, entry.tabRequestId),
          )
        }
      }
      const slot = acquireSharedPreviewReadSlot({
        priority: 'foreground',
        onCancelled: cleanupOnCancel,
      })
      if (!slot.wait) {
        entry.state = 'dispatched'
        return undefined
      }
      entry.cancelQueued = slot.cancelQueued
      return slot.wait.then((acquired) => {
        entry.cancelQueued = undefined
        if (acquired) {
          entry.state = 'dispatched'
        }
        return acquired
      })
    },
    [],
  )
  const cancelPendingNavigationTimer = useCallback((): void => {
    window.clearTimeout(viewSourceTimerRef.current)
    viewSourceTimerRef.current = undefined
  }, [])
  const setMessageNavigation: React.Dispatch<
    React.SetStateAction<MessageNavigationState | undefined>
  > = useCallback(
    (next) => {
      cancelPendingNavigationTimer()
      setMessageNavigationState(next)
    },
    [cancelPendingNavigationTimer, setMessageNavigationState],
  )
  const changesNavigationGuardRef = useRef<WorkspaceChangesNavigationGuard | undefined>(undefined)
  const workspaceChangesPanelRef = useRef(workspaceChangesPanel)
  const fileTabVisibleRef = useRef(fileTabVisible)
  const activeHostKeyRef = useRef(activeHostKey)
  const isRemoteDisconnectedRef = useRef(isRemoteDisconnected)
  const remoteReconnectGenRef = useRef(0)
  const waitForInterestRef = useRef(waitForInterest)
  const onInspectorNavigateRef = useRef(onInspectorNavigate)
  useLayoutEffect(() => {
    workspaceChangesPanelRef.current = workspaceChangesPanel
    fileTabVisibleRef.current = fileTabVisible
    activeHostKeyRef.current = activeHostKey
    isRemoteDisconnectedRef.current = isRemoteDisconnected
    waitForInterestRef.current = waitForInterest
    onInspectorNavigateRef.current = onInspectorNavigate
  }, [
    workspaceChangesPanel,
    fileTabVisible,
    activeHostKey,
    isRemoteDisconnected,
    waitForInterest,
    onInspectorNavigate,
  ])

  const registerChangesNavigationGuard = useCallback(
    (guard: WorkspaceChangesNavigationGuard | undefined): void => {
      changesNavigationGuardRef.current = guard
    },
    [],
  )

  const focusChangesTab = useCallback((): void => {
    setChangesNavigationToken((current) => current + 1)
  }, [])

  const cancelSkillDocumentRead = (preserveSkillPanel = false): void => {
    const request = skillDocumentRequestRef.current
    skillDocumentRequestRef.current = undefined
    if (request) void window.pact.cancelSkillDocument(request).catch(() => undefined)
    if (!preserveSkillPanel) setSkillDocumentPanel(undefined)
  }

  const invalidateContextRead = (options?: { readonly preserveSkillPanel?: boolean }): number => {
    cancelSkillDocumentRead(Boolean(options?.preserveSkillPanel))
    cancelWorkbenchReadsWhere(() => true)
    setActiveWorkbenchSessionId(undefined)
    setWorkbenchState((current) => dehydrateBackgroundPreviewPayloads(current, undefined))
    return ++projectFileRequestRef.current
  }

  const invalidateRemoteStreamedImages = useCallback(
    (options: {
      readonly phase: RemoteMediaLifecyclePhase
      readonly rehydrateActive?: boolean
    }): void => {
      const hostKey = activeHostKeyRef.current
      if (options.phase === 'disconnected') {
        remoteReconnectGenRef.current += 1
        isRemoteDisconnectedRef.current = true
        invalidateRemoteWorkspaceMediaCache('disconnected')
        cancelWorkbenchReadsWhere((entry) => entry.tabId.startsWith('image:'))
        setWorkbenchState((current) => dehydrateStreamedImagePreviewPayloads(current, hostKey))
        return
      }
      // Reconnected: invalidate any leftover stale grants/cache without cancelling reads already
      // launched for the current connection, then perform at most ONE silent rehydrate if visible.
      const prevGen = remoteReconnectGenRef.current
      remoteReconnectGenRef.current += 1
      isRemoteDisconnectedRef.current = false
      invalidateRemoteWorkspaceMediaCache('reconnected')
      cancelWorkbenchReadsWhere(
        (entry) => entry.tabId.startsWith('image:') && entry.reconnectGen <= prevGen,
      )
      const activeSessionId = activeWorkbenchSessionIdRef.current
      const activeTab = activePreviewTabRef.current
      const hostMatches =
        !activeTab?.pendingRemoteHostKey || activeTab.pendingRemoteHostKey === hostKey
      const shouldRehydrateActive = Boolean(
        options.rehydrateActive &&
        fileTabVisibleRef.current &&
        activeSessionId &&
        activeTab &&
        hostMatches &&
        activeTab.kind === 'image' &&
        activeTab.target &&
        (Boolean(activeTab.image?.mediaUrl) || needsRemoteReconnectRehydrate(activeTab)),
      )
      setWorkbenchState((current) => dehydrateStreamedImagePreviewPayloads(current, hostKey))
      if (shouldRehydrateActive && activeSessionId && activeTab?.target) {
        void readProjectFileRef.current(activeSessionId, activeTab.target, {
          pin: activeTab.pinned,
          sideChatBackId: activeTab.sideChatBackId,
          forceFresh: true,
          silentRehydrate: true,
        })
      }
    },
    [cancelWorkbenchReadsWhere],
  )

  // Recover a hidden remote-invalidated or dehydrated image tab quietly ONLY when the File panel
  // transitions from hidden -> visible on the matching connected host (same-commit reconnect recovery
  // is owned exclusively by `invalidateRemoteStreamedImages('reconnected')` above, preventing double reads).
  const prevFileTabVisibleRef = useRef(fileTabVisible)
  useEffect(() => {
    const becameVisible = !prevFileTabVisibleRef.current && fileTabVisible
    prevFileTabVisibleRef.current = fileTabVisible
    if (!becameVisible || isRemoteDisconnected) return
    if (!activeWorkbenchSessionId || !activePreviewTab) return
    if (
      activePreviewTab.pendingRemoteHostKey &&
      activePreviewTab.pendingRemoteHostKey !== activeHostKey
    ) {
      return
    }
    if (!needsRemoteReconnectRehydrate(activePreviewTab) || !activePreviewTab.target) {
      return
    }
    void readProjectFileRef.current(activeWorkbenchSessionId, activePreviewTab.target, {
      pin: activePreviewTab.pinned,
      sideChatBackId: activePreviewTab.sideChatBackId,
      forceFresh: true,
      silentRehydrate: true,
    })
  }, [
    activeHostKey,
    activePreviewTab,
    activeWorkbenchSessionId,
    fileTabVisible,
    isRemoteDisconnected,
  ])

  useEffect(() => {
    mountedRef.current = true
    const inFlightReads = inFlightWorkbenchReadsRef.current
    const liveTabRequestIds = liveTabRequestIdsRef.current
    return () => {
      mountedRef.current = false
      if (skillDocumentRequestRef.current)
        void window.pact.cancelSkillDocument(skillDocumentRequestRef.current).catch(() => undefined)
      window.clearTimeout(viewSourceTimerRef.current)
      for (const entry of inFlightReads.values()) {
        const wasDispatched = entry.state === 'dispatched'
        entry.cancelled = true
        if (entry.deadlineTimer !== undefined) {
          window.clearTimeout(entry.deadlineTimer)
          entry.deadlineTimer = undefined
        }
        entry.cancelQueued?.()
        if (wasDispatched) {
          void window.pact?.cancelProjectPreviewRead?.(entry.ipcRequestId)?.catch(() => undefined)
        }
      }
      inFlightReads.clear()
      liveTabRequestIds.clear()
    }
  }, [])

  const selectedChangesSnapshot =
    workspaceChangesPanel &&
    sideChatConversation.snapshot &&
    workspaceChangesPanel.sessionId === activeSideChatId &&
    sideChatConversation.snapshot.sessionId === activeSideChatId
      ? sideChatConversation.snapshot
      : workspaceChangesPanel &&
          conversation.snapshot &&
          workspaceChangesPanel.sessionId === selectedSessionId &&
          conversation.snapshot.sessionId === selectedSessionId
        ? conversation.snapshot
        : undefined

  const selectedChangesRevision = selectedChangesSnapshot
    ? selectedChangesSnapshot.runs.find(
        (run) => run.workspaceChanges?.id === workspaceChangesPanel?.changeSetId,
      )?.workspaceChanges?.revision
    : undefined

  if (
    workspaceChangesPanel &&
    selectedChangesRevision !== undefined &&
    selectedChangesRevision > (workspaceChangesPanel.revision ?? 0)
  ) {
    setWorkspaceChangesPanel((current) =>
      current &&
      current.sessionId === workspaceChangesPanel.sessionId &&
      current.changeSetId === workspaceChangesPanel.changeSetId &&
      selectedChangesRevision > (current.revision ?? 0)
        ? { ...current, revision: selectedChangesRevision }
        : current,
    )
  }

  const activeChangesSessionId = workspaceChangesPanel?.sessionId
  const activeChangesSetId = workspaceChangesPanel?.changeSetId
  useEffect(() => {
    if (!activeChangesSessionId || !activeChangesSetId) return undefined
    return window.pact?.onConversationChanged?.((patch) => {
      if (patch.sessionId !== activeChangesSessionId) return
      let maxRevision = 0
      for (const run of patch.runs) {
        if (
          run.workspaceChanges?.id === activeChangesSetId &&
          run.workspaceChanges.revision !== undefined
        ) {
          maxRevision = Math.max(maxRevision, run.workspaceChanges.revision)
        }
      }
      if (maxRevision <= 0) return
      setWorkspaceChangesPanel((current) =>
        current &&
        current.sessionId === activeChangesSessionId &&
        current.changeSetId === activeChangesSetId &&
        maxRevision > (current.revision ?? 0)
          ? { ...current, revision: maxRevision }
          : current,
      )
    })
  }, [activeChangesSessionId, activeChangesSetId, setWorkspaceChangesPanel])

  const prevChangesTabVisibleRef = useRef(changesTabVisible)
  const prevUtilityRecoveryRef = useRef(utilityRecovery)
  useEffect(() => {
    const visibleNow = changesTabVisible
    const wasVisible = prevChangesTabVisibleRef.current
    prevChangesTabVisibleRef.current = visibleNow
    const recoveryIncremented = utilityRecovery > prevUtilityRecoveryRef.current
    prevUtilityRecoveryRef.current = utilityRecovery

    if (!activeChangesSessionId || !activeChangesSetId) return undefined
    let cancelled = false
    let inFlight = false
    const runRefresh = async (): Promise<void> => {
      if (inFlight) return
      inFlight = true
      try {
        if (waitForInterestRef.current) {
          const ready = await waitForInterestRef.current()
          if (cancelled || !ready) return
        }
        const result = await window.pact?.readWorkspaceChanges?.({
          changeSetId: activeChangesSetId,
        })
        if (cancelled || !result?.ok) return
        const { changeSet } = result.value
        if (changeSet.id !== activeChangesSetId || changeSet.sessionId !== activeChangesSessionId) {
          return
        }
        const nextRevision = changeSet.revision ?? 0
        setWorkspaceChangesPanel((current) =>
          current &&
          current.sessionId === activeChangesSessionId &&
          current.changeSetId === activeChangesSetId &&
          nextRevision > (current.revision ?? 0)
            ? { ...current, revision: Math.max(current.revision ?? 0, nextRevision) }
            : current,
        )
      } catch {
        // Bounded best-effort metadata refresh; ignore transient read failures.
      } finally {
        inFlight = false
      }
    }

    if ((visibleNow && !wasVisible) || recoveryIncremented) {
      void runRefresh()
    }

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible' && visibleNow) {
        void runRefresh()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [
    activeChangesSessionId,
    activeChangesSetId,
    changesTabVisible,
    utilityRecovery,
    setWorkspaceChangesPanel,
  ])

  const visibleWorkspaceChangesPanel = useMemo(() => {
    const visible =
      workspaceChangesPanel?.sessionId === selectedSessionId ||
      (activeSideChatId && workspaceChangesPanel?.sessionId === activeSideChatId)
        ? workspaceChangesPanel
        : undefined
    if (!visible || selectedChangesRevision === undefined) return visible
    if (selectedChangesRevision <= (visible.revision ?? 0)) return visible
    return { ...visible, revision: selectedChangesRevision }
  }, [activeSideChatId, selectedChangesRevision, selectedSessionId, workspaceChangesPanel])

  const clearContextPanels = (options?: { clearMessageNavigation?: boolean }): void => {
    cancelPendingNavigationTimer()
    const closingSessionId = activeWorkbenchSessionIdRef.current
    invalidateContextRead()
    if (closingSessionId) {
      setWorkbenchState((current) => closeAllPreviewTabs(current, closingSessionId))
    }
    setWorkspaceChangesPanel(undefined)
    setProjectFileSessionId(undefined)
    setProjectFilePanelExpanded(false)
    if (options?.clearMessageNavigation) setMessageNavigation(undefined)
  }

  const dismissInspectorForMainFocus = (options?: {
    clearMessageNavigation?: boolean
    closePlanOverlay?: boolean
  }): void => {
    cancelPendingNavigationTimer()
    if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
    setSideChatsOpen(false)
    setActiveSideChatId(undefined)
    setPreviewBackToSideChatId(undefined)
    setSessionSettingsOpen(false)
    setSessionSettingsEditorState(undefined)
    clearContextPanels(options)
    clearInspectionTargets()
    if (options?.closePlanOverlay !== false) {
      setOverlayCloseToken((current) => current + 1)
    }
  }

  const clearWorkspaceChangesPanel = (): void => {
    setWorkspaceChangesPanel(undefined)
  }

  const readProjectFile = async (
    sessionId: string,
    target: ProjectFileTarget,
    options?: {
      isCurrent?: (() => boolean) | undefined
      sideChatBackId?: string | undefined
      dismissSideChatOnSuccess?: boolean | undefined
      clearInspectionTargetsOnSuccess?: boolean | undefined
      pin?: boolean | undefined
      forceFresh?: boolean | undefined
      silentRehydrate?: boolean | undefined
    },
  ): Promise<void> => {
    const silentRehydrate = options?.silentRehydrate === true
    const startHostKey = activeHostKeyRef.current
    const startReconnectGen = remoteReconnectGenRef.current
    if (!silentRehydrate) {
      cancelPendingNavigationTimer()
      cancelSkillDocumentRead()
      setWorkspaceChangesPanel(undefined)
      setSessionSettingsEditorState(undefined)
      setSessionSettingsOpen(false)
    }
    const navEpoch = silentRehydrate
      ? projectFileRequestRef.current
      : ++projectFileRequestRef.current
    const commentNavigation = Boolean(target.commentId)
    const isFileUrlTarget = /^file:/iu.test(target.path)
    const isImageTarget =
      !commentNavigation &&
      isLocalRasterImagePath(target.path, { literalPath: !isFileUrlTarget }) &&
      typeof window.pact.readProjectImage === 'function'
    const tabKind: 'file' | 'image' = isImageTarget ? 'image' : 'file'

    const openedTabId = buildFilePreviewTabId(sessionId, tabKind, target.path, target.rootScope)
    if (
      silentRehydrate &&
      !(workbenchStateRef.current.tabsBySession[sessionId] ?? []).some(
        (tab) => tab.id === openedTabId,
      )
    ) {
      return
    }
    const rootScopeKey = target.rootScope
      ? target.rootScope.kind === 'main'
        ? 'main'
        : `wt:${target.rootScope.worktreeId}`
      : 'current'
    const omitRangeForClamp = Boolean(target.autoComment || target.clampLineRange)
    const allowBinaryFallback =
      !commentNavigation && target.lineStart === undefined && !target.autoComment
    const readKey = isImageTarget
      ? `image\0${sessionId}\0${rootScopeKey}\0${isFileUrlTarget ? 'url' : 'lit'}\0${normalizePreviewTargetKey(target.path)}`
      : `file\0${sessionId}\0${rootScopeKey}\0${commentNavigation ? 'c' : 'f'}\0${omitRangeForClamp ? '' : (target.lineStart ?? '')}:${omitRangeForClamp ? '' : (target.lineEnd ?? '')}\0${allowBinaryFallback ? 'b' : 't'}\0${target.expectedContentHash ?? ''}\0${normalizePreviewTargetKey(target.path)}`

    // Single-flight: coalesce rapid duplicate clicks for the same in-flight target into ONE bridge call.
    const existingInFlight = inFlightWorkbenchReadsRef.current.get(readKey)
    if (
      !options?.forceFresh &&
      existingInFlight &&
      !existingInFlight.cancelled &&
      existingInFlight.state !== 'settled'
    ) {
      existingInFlight.navEpoch = navEpoch
      existingInFlight.latestOptions = options
      if (!commentNavigation) {
        setProjectFileSessionId(sessionId)
        setActiveWorkbenchSessionId(sessionId)
        setWorkbenchState((current) => {
          const tabs = current.tabsBySession[sessionId] ?? []
          const match = tabs.find((tab) => tab.id === openedTabId)
          if (match) {
            let next = activatePreviewTab(current, sessionId, openedTabId)
            if (options?.pin && !match.pinned) {
              next = pinPreviewTab(next, sessionId, openedTabId, true)
            }
            return next
          }
          return openFilePreviewTab(current, {
            sessionId,
            kind: tabKind,
            target,
            requestId: existingInFlight.tabRequestId,
            pin: options?.pin,
            sideChatBackId: options?.sideChatBackId,
          }).state
        })
        onInspectorNavigateRef.current?.()
        setFileNavigationToken((current) => current + 1)
      }
      return
    }

    // Supersede any previous in-flight read targeting the same tab (e.g., explicit reload or line-range jump).
    cancelWorkbenchReadsWhere(
      (entry) => entry.sessionId === sessionId && entry.tabId === openedTabId,
      { clearLoadingState: false },
    )

    const tabRequestId = ++previewTabRequestRef.current
    const ipcRequestId = crypto.randomUUID()
    const tabOwnerKey = `${sessionId}\0${openedTabId}`
    const readEntry: PendingWorkbenchReadEntry = {
      readKey,
      ipcRequestId,
      sessionId,
      tabId: openedTabId,
      tabRequestId,
      state: 'queued',
      cancelled: false,
      navEpoch,
      reconnectGen: startReconnectGen,
      latestOptions: options,
    }
    inFlightWorkbenchReadsRef.current.set(readKey, readEntry)
    if (!commentNavigation) {
      liveTabRequestIdsRef.current.set(tabOwnerKey, tabRequestId)
    }

    if (!commentNavigation) {
      if (silentRehydrate) {
        setWorkbenchState((current) =>
          beginPreviewTabRehydrate(current, sessionId, openedTabId, tabRequestId),
        )
      } else {
        setProjectFileSessionId(sessionId)
        setActiveWorkbenchSessionId(sessionId)
        setWorkbenchState((current) => {
          const opened = openFilePreviewTab(current, {
            sessionId,
            kind: tabKind,
            target,
            requestId: tabRequestId,
            pin: options?.pin,
            sideChatBackId: options?.sideChatBackId,
          })
          cancelReadsEvictedByTransition(current, opened.state, sessionId, readEntry)
          return opened.state
        })
        onInspectorNavigateRef.current?.()
        setFileNavigationToken((current) => current + 1)
      }
    }

    const slotWait = acquireWorkbenchReadSlot(readEntry)
    let acquiredSlot = slotWait === undefined
    if (slotWait) {
      acquiredSlot = await slotWait
      if (!acquiredSlot) {
        return
      }
      // Re-verify synchronous tab-request ownership after queue wait so evicted/replaced tabs never
      // dispatch to Bridge while uncommitted tabs from the same React batch proceed cleanly.
      if (
        readEntry.cancelled ||
        (!commentNavigation && liveTabRequestIdsRef.current.get(tabOwnerKey) !== tabRequestId)
      ) {
        readEntry.state = 'settled'
        if (inFlightWorkbenchReadsRef.current.get(readKey) === readEntry) {
          inFlightWorkbenchReadsRef.current.delete(readKey)
        }
        if (mountedRef.current && !commentNavigation) {
          setWorkbenchState((current) =>
            cancelLoadingPreviewTab(current, sessionId, openedTabId, tabRequestId),
          )
        }
        releaseWorkbenchReadSlot()
        return
      }
    }

    try {
      if (readEntry.cancelled || !mountedRef.current) {
        return
      }
      readEntry.deadlineTimer = window.setTimeout(() => {
        if (readEntry.state !== 'dispatched' || readEntry.cancelled) return
        readEntry.cancelled = true
        void window.pact?.cancelProjectPreviewRead?.(readEntry.ipcRequestId)?.catch(() => undefined)
        if (inFlightWorkbenchReadsRef.current.get(readKey) === readEntry) {
          inFlightWorkbenchReadsRef.current.delete(readKey)
        }
        if (mountedRef.current && !commentNavigation) {
          setWorkbenchState((current) =>
            resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
              error: t('file.error.read_timeout'),
              displayedSessionId: activeWorkbenchSessionIdRef.current,
            }),
          )
        }
      }, WORKBENCH_READ_DEADLINE_MS)

      const effectiveOptions = () => readEntry.latestOptions
      const isActiveEntry = (): boolean => !readEntry.cancelled && mountedRef.current

      if (isImageTarget && typeof window.pact.readProjectImage === 'function') {
        const imageResult = await window.pact.readProjectImage({
          sessionId,
          path: target.path,
          literalPath: !isFileUrlTarget,
          requestId: ipcRequestId,
          ...(target.rootScope ? { rootScope: target.rootScope } : {}),
        })
        const acquiredLeaseId = imageResult.ok
          ? imageResult.value.mediaLease?.resourceId
          : undefined
        if (acquiredLeaseId) {
          ownedMediaLeaseIdsRef.current.add(acquiredLeaseId)
        }
        const releaseAbandonedLease = (): void => {
          if (acquiredLeaseId) {
            ownedMediaLeaseIdsRef.current.delete(acquiredLeaseId)
            window.pact?.releaseProjectImageLease?.(acquiredLeaseId)
          }
        }
        if (!isActiveEntry()) {
          releaseAbandonedLease()
          return
        }
        if (
          silentRehydrate &&
          (activeHostKeyRef.current !== startHostKey ||
            remoteReconnectGenRef.current !== startReconnectGen)
        ) {
          releaseAbandonedLease()
          return
        }
        const latestOpts = effectiveOptions()
        if (latestOpts?.isCurrent && !latestOpts.isCurrent()) {
          releaseAbandonedLease()
          return
        }
        if (!imageResult.ok) {
          const isRemoteDisconnectError =
            imageResult.error.code === 'RUNTIME_UNAVAILABLE' &&
            (isRemoteDisconnectedRef.current || remoteReconnectGenRef.current !== startReconnectGen)
          setWorkbenchState((current) =>
            resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
              error: imageResult.error.message,
              pendingRemoteReconnect: isRemoteDisconnectError,
              ...(isRemoteDisconnectError ? { pendingRemoteHostKey: startHostKey } : {}),
              displayedSessionId: activeWorkbenchSessionIdRef.current,
            }),
          )
          return
        }
        setWorkbenchState((current) =>
          resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
            image: imageResult.value,
            displayedSessionId: activeWorkbenchSessionIdRef.current,
          }),
        )
        if (latestOpts?.silentRehydrate || readEntry.navEpoch !== projectFileRequestRef.current) {
          return
        }
        if (latestOpts?.sideChatBackId) {
          setSideChatsOpen(true)
          setPreviewBackToSideChatId(latestOpts.sideChatBackId)
        } else if (latestOpts?.dismissSideChatOnSuccess) {
          if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
          setSideChatsOpen(false)
          setActiveSideChatId(undefined)
          setPreviewBackToSideChatId(undefined)
        }
        setProjectFileSessionId(sessionId)
        setActiveWorkbenchSessionId(sessionId)
        if (latestOpts?.clearInspectionTargetsOnSuccess) {
          clearInspectionTargets()
        }
        return
      }

      const {
        autoComment: _autoComment,
        clampLineRange: _clampLineRange,
        commentId: _commentId,
        endColumn: _endColumn,
        expectedContentHash,
        initialView: _initialView,
        lineEnd,
        lineStart,
        quote: _quote,
        startColumn: _startColumn,
        ...input
      } = target
      const result = await window.pact.readProjectFile({
        sessionId,
        ...input,
        requestId: ipcRequestId,
        ...(!omitRangeForClamp && lineStart !== undefined ? { lineStart } : {}),
        ...(!omitRangeForClamp && lineEnd !== undefined ? { lineEnd } : {}),
        ...(allowBinaryFallback ? { allowBinaryFallback: true } : {}),
      })
      if (!isActiveEntry()) return
      const latestOpts = effectiveOptions()
      if (latestOpts?.isCurrent && !latestOpts.isCurrent()) {
        return
      }
      if (commentNavigation && readEntry.navEpoch !== projectFileRequestRef.current) {
        return
      }
      if (!result.ok) {
        if (commentNavigation) {
          showToast(t('comment.error.source_unavailable'), 'error')
          return
        }
        setWorkbenchState((current) =>
          resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
            error: result.error.message,
            displayedSessionId: activeWorkbenchSessionIdRef.current,
          }),
        )
        return
      }
      if (expectedContentHash && result.value.contentHash !== expectedContentHash) {
        if (commentNavigation) {
          showToast(t('comment.error.source_changed'), 'warning')
          return
        }
        setWorkbenchState((current) =>
          resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
            error: t('file.error.version_mismatch'),
            displayedSessionId: activeWorkbenchSessionIdRef.current,
          }),
        )
        return
      }
      const viewModeOverride: PreviewTabViewMode | undefined =
        !result.value.binaryFallback &&
        /\.mdx?$/iu.test(result.value.relativePath) &&
        !isMarkdownPreviewAutoDefault(result.value.content) &&
        target.initialView !== 'preview'
          ? 'code'
          : undefined
      if (commentNavigation) {
        if (latestOpts?.sideChatBackId) {
          setSideChatsOpen(true)
          setPreviewBackToSideChatId(latestOpts.sideChatBackId)
        } else if (latestOpts?.dismissSideChatOnSuccess) {
          if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
          setSideChatsOpen(false)
          setActiveSideChatId(undefined)
          setPreviewBackToSideChatId(undefined)
        }
        setProjectFileSessionId(sessionId)
        setActiveWorkbenchSessionId(sessionId)
        setWorkbenchState((current) => {
          const opened = openFilePreviewTab(current, {
            sessionId,
            kind: 'file',
            target,
            requestId: tabRequestId,
            pin: true,
            sideChatBackId: latestOpts?.sideChatBackId,
          })
          cancelReadsEvictedByTransition(current, opened.state, sessionId, readEntry)
          return resolvePreviewTabRequest(opened.state, sessionId, opened.tabId, tabRequestId, {
            file: result.value,
            viewModeOverride: 'code',
            displayedSessionId: sessionId,
          })
        })
        if (latestOpts?.clearInspectionTargetsOnSuccess) {
          clearInspectionTargets()
        }
        onInspectorNavigateRef.current?.()
        setFileNavigationToken((current) => current + 1)
        return
      }

      setWorkbenchState((current) =>
        resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
          file: result.value,
          ...(viewModeOverride ? { viewModeOverride } : {}),
          displayedSessionId: activeWorkbenchSessionIdRef.current,
        }),
      )
      if (readEntry.navEpoch !== projectFileRequestRef.current) {
        return
      }
      if (latestOpts?.sideChatBackId) {
        setSideChatsOpen(true)
        setPreviewBackToSideChatId(latestOpts.sideChatBackId)
      } else if (latestOpts?.dismissSideChatOnSuccess) {
        if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
        setSideChatsOpen(false)
        setActiveSideChatId(undefined)
        setPreviewBackToSideChatId(undefined)
      }
      setProjectFileSessionId(sessionId)
      setActiveWorkbenchSessionId(sessionId)
      if (latestOpts?.clearInspectionTargetsOnSuccess) {
        clearInspectionTargets()
      }
    } catch {
      if (readEntry.cancelled || !mountedRef.current) return
      const latestOpts = readEntry.latestOptions
      if (latestOpts?.isCurrent && !latestOpts.isCurrent()) {
        return
      }
      if (commentNavigation) {
        if (readEntry.navEpoch !== projectFileRequestRef.current) return
        showToast(t('comment.error.source_unavailable'), 'error')
        return
      }
      setWorkbenchState((current) =>
        resolvePreviewTabRequest(current, sessionId, openedTabId, tabRequestId, {
          error: t('file.error.reader_disconnected'),
          displayedSessionId: activeWorkbenchSessionIdRef.current,
        }),
      )
    } finally {
      if (readEntry.deadlineTimer !== undefined) {
        window.clearTimeout(readEntry.deadlineTimer)
        readEntry.deadlineTimer = undefined
      }
      readEntry.state = 'settled'
      if (inFlightWorkbenchReadsRef.current.get(readKey) === readEntry) {
        inFlightWorkbenchReadsRef.current.delete(readKey)
      }
      if (!commentNavigation && liveTabRequestIdsRef.current.get(tabOwnerKey) === tabRequestId) {
        liveTabRequestIdsRef.current.delete(tabOwnerKey)
      }
      if (acquiredSlot) {
        releaseWorkbenchReadSlot()
      }
    }
  }
  useLayoutEffect(() => {
    readProjectFileRef.current = readProjectFile
  })

  const readSkillDocument = async (
    sessionId: string,
    skill: SkillDocumentTarget,
    activeFile = 'SKILL.md',
  ): Promise<void> => {
    cancelPendingNavigationTimer()
    const epoch = invalidateContextRead({ preserveSkillPanel: true })
    const requestId = crypto.randomUUID()
    skillDocumentRequestRef.current = requestId
    setProjectFileSessionId(undefined)
    setWorkspaceChangesPanel(undefined)
    setSessionSettingsEditorState(undefined)
    setSessionSettingsOpen(false)
    setSkillDocumentPanel((previous) => {
      const sameSkill =
        previous &&
        previous.sessionId === sessionId &&
        previous.skill.id === skill.id &&
        previous.skill.name === skill.name &&
        'origin' in previous.skill === 'origin' in skill &&
        (!('origin' in skill) ||
          ('origin' in previous.skill && previous.skill.scope === skill.scope))
      const preservedFiles = sameSkill
        ? previous.document && 'origin' in previous.document
          ? previous.document.files
          : previous.files
        : undefined
      const preservedHasScripts = sameSkill
        ? previous.document && 'origin' in previous.document
          ? previous.document.hasScripts
          : previous.hasScripts
        : undefined
      return {
        sessionId,
        skill,
        activeFile,
        loading: true,
        ...(preservedFiles ? { files: preservedFiles } : {}),
        ...(preservedHasScripts !== undefined ? { hasScripts: preservedHasScripts } : {}),
      }
    })
    onInspectorNavigateRef.current?.()
    setFileNavigationToken((current) => current + 1)
    try {
      const expectedContentHash =
        'origin' in skill
          ? (skill.expectedContentHash ?? (/^[a-f0-9]{64}$/u.test(skill.id) ? skill.id : undefined))
          : undefined
      const result =
        'origin' in skill
          ? await window.pact.readUniversalSkillPreview({
              scope: skill.scope,
              name: skill.name,
              sessionId,
              activeFile,
              requestId,
              ...(expectedContentHash ? { expectedContentHash } : {}),
            })
          : await window.pact.readSkillDocument({
              sessionId,
              agentId: skill.agentId,
              skillId: skill.id,
              requestId,
            })
      if (epoch !== projectFileRequestRef.current) return
      setSkillDocumentPanel((previous) => {
        const preservedFiles = previous?.files
        const preservedHasScripts = previous?.hasScripts
        return result.ok
          ? {
              sessionId,
              skill,
              activeFile,
              loading: false,
              document: result.value,
              ...('origin' in result.value
                ? { files: result.value.files, hasScripts: result.value.hasScripts }
                : {}),
            }
          : {
              sessionId,
              skill,
              activeFile,
              loading: false,
              error: result.error.message,
              ...(preservedFiles ? { files: preservedFiles } : {}),
              ...(preservedHasScripts !== undefined ? { hasScripts: preservedHasScripts } : {}),
            }
      })
    } catch {
      if (epoch === projectFileRequestRef.current)
        setSkillDocumentPanel((previous) => ({
          sessionId,
          skill,
          activeFile,
          loading: false,
          error: t('file.error.skill_read_failed'),
          ...(previous?.files ? { files: previous.files } : {}),
          ...(previous?.hasScripts !== undefined ? { hasScripts: previous.hasScripts } : {}),
        }))
    } finally {
      if (skillDocumentRequestRef.current === requestId) skillDocumentRequestRef.current = undefined
    }
  }

  const openSkillDocument = (skill: SkillDocumentTarget, sessionIdOverride?: string): void => {
    const targetSessionId = sessionIdOverride ?? selectedSessionId
    if (!targetSessionId) return
    if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
    setActiveSideChatId(undefined)
    setSideChatsOpen(false)
    setPreviewBackToSideChatId(undefined)
    void readSkillDocument(targetSessionId, skill)
  }

  const openProjectFile = (target: ProjectFileTarget, sessionIdOverride?: string): void => {
    const targetSessionId = sessionIdOverride ?? selectedSessionId
    if (!targetSessionId) return
    if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
    setActiveSideChatId(undefined)
    setSideChatsOpen(false)
    setPreviewBackToSideChatId(undefined)
    void readProjectFile(targetSessionId, target)
  }

  const openSideChatProjectFile = (target: ProjectFileTarget, sideChatId: string): void => {
    setSessionSettingsOpen(false)
    setSideChatsOpen(true)
    setPreviewBackToSideChatId(sideChatId)
    void readProjectFile(sideChatId, target, { sideChatBackId: sideChatId })
  }

  const openSideChatSkillDocument = (sideChatId: string, skill: SkillDocumentTarget): void => {
    setSessionSettingsOpen(false)
    setSideChatsOpen(true)
    setPreviewBackToSideChatId(sideChatId)
    void readSkillDocument(sideChatId, skill)
  }

  const openRichPreview = (payload: RichPreviewPayload): void => {
    const targetSessionId = selectedSessionId
    if (!targetSessionId) return
    cancelPendingNavigationTimer()
    cancelSkillDocumentRead()
    // Advance global navigation epoch so in-flight Skill Document or Comment Source lookups
    // cannot resurrect stale panels after Rich Preview takes focus, while preserving open tabs.
    projectFileRequestRef.current += 1
    if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
    setActiveSideChatId(undefined)
    setSideChatsOpen(false)
    setPreviewBackToSideChatId(undefined)
    setWorkspaceChangesPanel(undefined)
    setSessionSettingsEditorState(undefined)
    setSessionSettingsOpen(false)
    setProjectFileSessionId(targetSessionId)
    setActiveWorkbenchSessionId(targetSessionId)
    setWorkbenchState((current) => {
      const opened = openRichBlockPreviewTab(current, { sessionId: targetSessionId, payload })
      cancelReadsEvictedByTransition(current, opened.state, targetSessionId)
      return opened.state
    })
    onInspectorNavigateRef.current?.()
    setFileNavigationToken((current) => current + 1)
  }

  const openSideChatRichPreview = (payload: RichPreviewPayload, sideChatId: string): void => {
    cancelPendingNavigationTimer()
    cancelSkillDocumentRead()
    projectFileRequestRef.current += 1
    setWorkspaceChangesPanel(undefined)
    setSessionSettingsEditorState(undefined)
    setSessionSettingsOpen(false)
    setSideChatsOpen(true)
    setPreviewBackToSideChatId(sideChatId)
    setProjectFileSessionId(sideChatId)
    setActiveWorkbenchSessionId(sideChatId)
    setWorkbenchState((current) => {
      const opened = openRichBlockPreviewTab(current, {
        sessionId: sideChatId,
        payload,
        sideChatBackId: sideChatId,
      })
      cancelReadsEvictedByTransition(current, opened.state, sideChatId)
      return opened.state
    })
    onInspectorNavigateRef.current?.()
    setFileNavigationToken((current) => current + 1)
  }

  const applyWorkspaceChangesTarget = (
    target: WorkspaceChangesNavigationTarget,
    isSideChatTarget: boolean,
  ): void => {
    cancelPendingNavigationTimer()
    if (isSideChatTarget) {
      invalidateContextRead()
      setProjectFileSessionId(undefined)
      setSessionSettingsEditorState(undefined)
      setSessionSettingsOpen(false)
      setSideChatsOpen(true)
      setPreviewBackToSideChatId(target.sessionId)
      const observedRevision =
        sideChatConversation.snapshot?.sessionId === target.sessionId
          ? sideChatConversation.snapshot.runs.find(
              (run) => run.workspaceChanges?.id === target.changeSetId,
            )?.workspaceChanges?.revision
          : undefined
      setWorkspaceChangesPanel((current) => ({
        sessionId: target.sessionId,
        changeSetId: target.changeSetId,
        path: target.path,
        revision:
          Math.max(
            target.revision ?? 0,
            observedRevision ?? 0,
            current?.sessionId === target.sessionId && current.changeSetId === target.changeSetId
              ? (current.revision ?? 0)
              : 0,
          ) || undefined,
      }))
    } else {
      if (activeSideChatId) maybeDiscardEmptySideChat(activeSideChatId)
      setActiveSideChatId(undefined)
      setSideChatsOpen(false)
      setPreviewBackToSideChatId(undefined)
      invalidateContextRead()
      setProjectFileSessionId(undefined)
      setSessionSettingsEditorState(undefined)
      setSessionSettingsOpen(false)
      const observedRevision =
        conversation.snapshot?.sessionId === target.sessionId
          ? conversation.snapshot.runs.find(
              (run) => run.workspaceChanges?.id === target.changeSetId,
            )?.workspaceChanges?.revision
          : undefined
      setWorkspaceChangesPanel((current) => ({
        sessionId: target.sessionId,
        changeSetId: target.changeSetId,
        path: target.path,
        revision:
          Math.max(
            target.revision ?? 0,
            observedRevision ?? 0,
            current?.sessionId === target.sessionId && current.changeSetId === target.changeSetId
              ? (current.revision ?? 0)
              : 0,
          ) || undefined,
      }))
    }
    onInspectorNavigateRef.current?.()
    setChangesNavigationToken((current) => current + 1)
  }

  const shouldBlockWorkspaceChangesSwitch = (target: WorkspaceChangesNavigationTarget): boolean => {
    const current = workspaceChangesPanelRef.current
    if (!current) return false
    const switching =
      current.sessionId !== target.sessionId ||
      current.changeSetId !== target.changeSetId ||
      current.path !== target.path
    if (!switching) return false
    return Boolean(changesNavigationGuardRef.current?.(target))
  }

  const openSideChatWorkspaceChanges = (
    sideChatId: string,
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
  ): void => {
    if (expectedGeneration !== undefined && expectedGeneration !== projectFileRequestRef.current)
      return
    const target: WorkspaceChangesNavigationTarget = {
      sessionId: sideChatId,
      changeSetId,
      path,
      revision,
      expectedGeneration,
    }
    if (shouldBlockWorkspaceChangesSwitch(target)) return
    applyWorkspaceChangesTarget(target, true)
  }

  const openWorkspaceChanges = (
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
    targetSessionId?: string,
  ): void => {
    if (targetSessionId && targetSessionId !== selectedSessionId) {
      openSideChatWorkspaceChanges(targetSessionId, changeSetId, path, expectedGeneration, revision)
      return
    }
    if (!selectedSessionId) return
    if (expectedGeneration !== undefined && expectedGeneration !== projectFileRequestRef.current)
      return
    const target: WorkspaceChangesNavigationTarget = {
      sessionId: selectedSessionId,
      changeSetId,
      path,
      revision,
      expectedGeneration,
    }
    if (shouldBlockWorkspaceChangesSwitch(target)) return
    applyWorkspaceChangesTarget(target, false)
  }

  const confirmExternalWorkspaceChanges = (target: WorkspaceChangesNavigationTarget): void => {
    if (!selectedSessionId) return
    const isSideChatTarget = target.sessionId !== selectedSessionId
    applyWorkspaceChangesTarget(target, isSideChatTarget)
  }

  const navigateMainMessageTarget = (
    parentSessionId: string,
    target: {
      messageId: string
      queuedOperationId?: string | undefined
      startOffset: number
      endOffset: number
      textBasis?: MessageCommentAnchor['textBasis'] | undefined
      report?: MessageCommentAnchor['report'] | undefined
    },
    options?: {
      expectSessionSwitch?: boolean
      dismissPanels?: boolean
      isCurrent?: () => boolean
    },
  ): void => {
    cancelPendingNavigationTimer()
    const isOverlayModal = typeof window !== 'undefined' && window.innerWidth < 1100
    const applyNavigation = (verifySelected: boolean): void => {
      if (options?.isCurrent && !options.isCurrent()) return
      if (verifySelected && selectedSessionIdRef.current !== parentSessionId) return
      setMessageNavigation({
        sessionId: parentSessionId,
        navigationId: crypto.randomUUID(),
        messageId: target.messageId,
        ...(target.queuedOperationId ? { queuedOperationId: target.queuedOperationId } : {}),
        startOffset: target.startOffset,
        endOffset: target.endOffset,
        textBasis: target.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
        ...(target.report ? { report: target.report } : {}),
      })
    }
    if (options?.dismissPanels || isOverlayModal) {
      dismissInspectorForMainFocus({ clearMessageNavigation: false })
      if (isOverlayModal) {
        const timerInspectorEpoch = inspectorNavigationEpochRef?.current
        viewSourceTimerRef.current = window.setTimeout(() => {
          viewSourceTimerRef.current = undefined
          if (
            inspectorNavigationEpochRef &&
            timerInspectorEpoch !== inspectorNavigationEpochRef.current
          ) {
            return
          }
          applyNavigation(true)
        }, 160)
        return
      }
      applyNavigation(!options?.expectSessionSwitch)
      return
    }
    setProjectFilePanelExpanded(false)
    applyNavigation(!options?.expectSessionSwitch)
  }

  const jumpToSelectedSessionMessage = (messageId: string): void => {
    if (!selectedSessionId) return
    navigateMainMessageTarget(
      selectedSessionId,
      { messageId, startOffset: 0, endOffset: 0 },
      { dismissPanels: false },
    )
  }

  const viewSyncedMainMessage = (receipt: SideChatSyncMainReceipt): void => {
    if (!selectedSessionId || selectedSessionId !== receipt.parentSessionId) return
    if (receipt.mainMessageId) {
      navigateMainMessageTarget(receipt.parentSessionId, {
        messageId: receipt.mainMessageId,
        startOffset: 0,
        endOffset: 0,
      })
      return
    }
    if (receipt.disposition === 'queued' && receipt.queuedOperationId) {
      navigateMainMessageTarget(receipt.parentSessionId, {
        messageId: receipt.queuedOperationId,
        queuedOperationId: receipt.queuedOperationId,
        startOffset: 0,
        endOffset: 0,
      })
    }
  }

  const openCommentById = (
    requestedSessionId: string,
    commentId: string,
    options?: {
      expectedParentSessionId?: string
      expectSessionSwitch?: boolean
      dismissPanels?: boolean
      isCurrent?: () => boolean
      onOpenCutoffSideChat?: (
        sideChatId: string,
        onOpened: (resolvedSideChatId: string) => void,
      ) => void
    },
  ): void => {
    const parentSessionId = options?.expectedParentSessionId ?? selectedSessionIdRef.current
    if (!parentSessionId) return
    cancelPendingNavigationTimer()
    setWorkspaceChangesPanel(undefined)
    setProjectFileSessionId(undefined)
    setProjectFilePanelExpanded(false)
    setPreviewBackToSideChatId(undefined)
    setSessionSettingsOpen(false)
    const requestId = invalidateContextRead()
    void (async () => {
      const resolved = await window.pact
        .resolveCommentSource(requestedSessionId, commentId)
        .catch(() => undefined)
      if (
        requestId !== projectFileRequestRef.current ||
        (options?.isCurrent && !options.isCurrent())
      ) {
        return
      }
      if (!resolved?.ok) {
        showToast(t('comment.error.source_unavailable'), 'error')
        return
      }
      if (resolved.value.status !== 'resolved') {
        if (resolved.value.status === 'outdated') {
          const snippet = resolved.value.quote.trim().slice(0, 120)
          const suffix = resolved.value.quote.trim().length > 120 ? '…' : ''
          showToast(
            snippet ? `${resolved.value.reason} "${snippet}${suffix}"` : resolved.value.reason,
            'warning',
          )
        } else {
          showToast(resolved.value.reason || t('comment.error.location_unavailable'), 'warning')
        }
        return
      }
      const anchor = resolved.value.anchor
      if (anchor.type === 'file') {
        const isSideChatComment = requestedSessionId !== parentSessionId
        void readProjectFile(
          requestedSessionId,
          {
            path: anchor.path,
            lineStart: anchor.startLine,
            lineEnd: anchor.endLine,
            startColumn: anchor.startColumn,
            endColumn: anchor.endColumn,
            expectedContentHash: anchor.contentHash,
            commentId,
            quote: anchor.quote,
          },
          {
            isCurrent: options?.isCurrent,
            clearInspectionTargetsOnSuccess: Boolean(options?.dismissPanels),
            ...(isSideChatComment
              ? { sideChatBackId: requestedSessionId }
              : { dismissSideChatOnSuccess: true }),
          },
        )
        return
      }
      if (anchor.type === 'cutoff_message') {
        if (anchor.sourceSessionId === parentSessionId) {
          navigateMainMessageTarget(
            anchor.sourceSessionId,
            {
              messageId: anchor.messageId,
              startOffset: anchor.startOffset,
              endOffset: anchor.endOffset,
              textBasis: anchor.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
            },
            {
              ...(options?.expectSessionSwitch ? { expectSessionSwitch: true } : {}),
              ...(options?.dismissPanels ? { dismissPanels: true } : {}),
              ...(options?.isCurrent ? { isCurrent: options.isCurrent } : {}),
            },
          )
          return
        }
        const applySideChatNavigation = (resolvedSideChatId: string): void => {
          setMessageNavigation({
            sessionId: resolvedSideChatId,
            navigationId: crypto.randomUUID(),
            messageId: anchor.messageId,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            textBasis: anchor.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
          })
        }
        if (options?.onOpenCutoffSideChat) {
          options.onOpenCutoffSideChat(anchor.sourceSessionId, applySideChatNavigation)
          return
        }
        if (options?.dismissPanels) clearInspectionTargets()
        openSideChatDetail(anchor.sourceSessionId)
        applySideChatNavigation(anchor.sourceSessionId)
        return
      }
      if (requestedSessionId === parentSessionId && !anchor.plan) {
        navigateMainMessageTarget(
          requestedSessionId,
          {
            messageId: anchor.messageId,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            textBasis: anchor.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
            ...(anchor.report ? { report: anchor.report } : {}),
          },
          {
            ...(options?.expectSessionSwitch ? { expectSessionSwitch: true } : {}),
            dismissPanels: true,
            ...(options?.isCurrent ? { isCurrent: options.isCurrent } : {}),
          },
        )
        return
      }
      if (anchor.plan && options?.dismissPanels) {
        dismissInspectorForMainFocus({ clearMessageNavigation: false, closePlanOverlay: false })
      }
      setMessageNavigation({
        sessionId: requestedSessionId,
        navigationId: crypto.randomUUID(),
        messageId: anchor.messageId,
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        textBasis: anchor.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
        ...(anchor.plan ? { plan: anchor.plan } : {}),
        ...(anchor.report ? { report: anchor.report } : {}),
      })
    })()
  }

  const openSentComment = (comment: AnchoredComment): void => {
    if (!selectedSessionId) return
    openCommentById(comment.sessionId, comment.id, { expectedParentSessionId: selectedSessionId })
  }

  const createFileComment = async (
    anchor: FileCommentAnchor,
    body: string,
    options?: CreateFileCommentOptions,
  ): Promise<CommentDraftSaveOutcome> => {
    const targetSessionId = options?.sessionId ?? previewBackToSideChatId ?? selectedSessionId
    if (!targetSessionId) return false
    const draftOwner =
      targetSessionId !== selectedSessionId &&
      (targetSessionId === activeSideChatId || targetSessionId === previewBackToSideChatId)
        ? sideChatConversation
        : conversation
    const commentId = options?.commentId ?? crypto.randomUUID()
    const requestPart = options?.requestId ? { requestId: options.requestId } : {}
    if (options?.mode === 'edit') {
      return draftOwner.saveCommentDraft({
        mode: 'edit',
        ...requestPart,
        sessionId: targetSessionId,
        commentId,
        body,
      })
    }
    return draftOwner.saveCommentDraft({
      mode: 'create',
      ...requestPart,
      sessionId: targetSessionId,
      commentId,
      body,
      anchor,
    })
  }

  const retryProjectFile = (): void => {
    const activeTab = activePreviewTabRef.current
    const targetSessionId =
      activeWorkbenchSessionIdRef.current ??
      projectFileSessionId ??
      previewBackToSideChatId ??
      selectedSessionId
    if (!targetSessionId || !activeTab || !activeTab.target || activeTab.kind === 'rich-block') {
      return
    }
    setWorkbenchState((current) =>
      updatePreviewTabUi(current, targetSessionId, activeTab.id, {
        dirtyOnDisk: false,
        bumpReloadNonce: true,
      }),
    )
    void readProjectFile(targetSessionId, activeTab.target, {
      pin: activeTab.pinned,
      sideChatBackId: activeTab.sideChatBackId,
      forceFresh: true,
    })
  }

  // Lightweight disk-freshness check (ZERO persistent fs.watch): runs on window focus or when
  // workspace mutations/runs settle (NOT on every streaming text updatedAt tick), inspecting
  // ONLY the currently active tab.
  const activeTabIdForWatch = activePreviewTab?.id
  const activeTabKindForWatch = activePreviewTab?.kind
  const activeTabRequestIdForWatch = activePreviewTab?.requestId
  const activeTabLoadingForWatch = activePreviewTab?.loading ?? false
  const activeTabDirtyForWatch = activePreviewTab?.dirtyOnDisk ?? false
  const activeWatchedSnapshot =
    activeWorkbenchSessionId &&
    sideChatConversation.snapshot?.sessionId === activeWorkbenchSessionId
      ? sideChatConversation.snapshot
      : activeWorkbenchSessionId && conversation.snapshot?.sessionId === activeWorkbenchSessionId
        ? conversation.snapshot
        : undefined
  const activeSessionWorkspaceToken = useMemo(() => {
    if (!activeWatchedSnapshot) return undefined
    let changesSig = ''
    for (const run of activeWatchedSnapshot.runs) {
      if (run.workspaceChanges) {
        changesSig += `${run.id}:${run.workspaceChanges.revision ?? 0}:${run.workspaceChanges.state}|`
      }
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'interrupted') {
        changesSig += `${run.id}:${run.status}|`
      }
    }
    return `${activeWatchedSnapshot.sessionId}:${activeWatchedSnapshot.session.workspaceGeneration ?? 0}:${changesSig}`
  }, [activeWatchedSnapshot])
  const lastDiskCheckAtRef = useRef(0)
  const scheduleFreshnessCheckRef = useRef<(() => void) | undefined>(undefined)
  const prevWorkspaceTokenRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    const sessionId = activeWorkbenchSessionId
    if (
      !sessionId ||
      !activeTabIdForWatch ||
      activeTabKindForWatch === 'rich-block' ||
      activeTabLoadingForWatch ||
      activeTabDirtyForWatch
    ) {
      scheduleFreshnessCheckRef.current = undefined
      return undefined
    }
    const DISK_CHECK_THROTTLE_MS = 1_500
    let cancelled = false
    let inFlight = false
    let pendingFollowUp = false
    let throttleTimer: number | undefined
    let activeCheckRequestId: string | undefined
    let cancelQueuedCheck: (() => void) | undefined

    const runCheck = async (): Promise<void> => {
      if (cancelled) return
      if (inFlight) {
        pendingFollowUp = true
        return
      }
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      const tab = activePreviewTabRef.current
      if (
        !tab ||
        tab.id !== activeTabIdForWatch ||
        tab.requestId !== activeTabRequestIdForWatch ||
        tab.kind === 'rich-block' ||
        tab.loading ||
        tab.dirtyOnDisk ||
        !tab.target
      ) {
        return
      }
      lastDiskCheckAtRef.current = Date.now()
      inFlight = true
      const checkRequestId = crypto.randomUUID()
      activeCheckRequestId = checkRequestId
      let ownsSlot = false
      try {
        const slot = acquireSharedPreviewReadSlot({ priority: 'background' })
        if (slot.wait) {
          cancelQueuedCheck = slot.cancelQueued
          const acquired = await slot.wait
          if (cancelQueuedCheck === slot.cancelQueued) cancelQueuedCheck = undefined
          if (!acquired) return
          ownsSlot = true
          if (cancelled) return
        } else {
          ownsSlot = true
        }
        const currentTab = activePreviewTabRef.current
        if (
          !currentTab ||
          currentTab.id !== tab.id ||
          currentTab.requestId !== tab.requestId ||
          currentTab.loading ||
          currentTab.dirtyOnDisk ||
          !currentTab.target
        ) {
          return
        }
        if (
          tab.kind === 'image' &&
          tab.image &&
          typeof window.pact?.readProjectImage === 'function'
        ) {
          const isFileUrl = /^file:/iu.test(tab.target.path)
          const res = await window.pact.readProjectImage({
            sessionId,
            path: tab.target.path,
            literalPath: !isFileUrl,
            metadataOnly: true,
            requestId: checkRequestId,
            ...(tab.target.rootScope ? { rootScope: tab.target.rootScope } : {}),
          })
          const latestTab = activePreviewTabRef.current
          if (
            cancelled ||
            !res.ok ||
            !latestTab ||
            latestTab.id !== tab.id ||
            latestTab.requestId !== tab.requestId ||
            !latestTab.image
          ) {
            return
          }
          const latestImage = latestTab.image
          const changed =
            res.value.byteLength !== latestImage.byteLength ||
            (res.value.statVersion && latestImage.statVersion
              ? res.value.statVersion !== latestImage.statVersion
              : Boolean(res.value.revision && latestImage.revision) &&
                res.value.revision !== latestImage.revision)
          if (changed) {
            setWorkbenchState((current) =>
              updatePreviewTabUi(current, sessionId, tab.id, { dirtyOnDisk: true }),
            )
          }
          return
        }
        if (tab.kind === 'file' && tab.file && typeof window.pact?.readProjectFile === 'function') {
          const res = await window.pact.readProjectFile({
            sessionId,
            path: tab.target.path,
            ...(tab.target.rootScope ? { rootScope: tab.target.rootScope } : {}),
            ...(tab.file.binaryFallback ? { allowBinaryFallback: true } : {}),
            backgroundCheck: true,
            requestId: checkRequestId,
          })
          const latestTab = activePreviewTabRef.current
          if (
            cancelled ||
            !res.ok ||
            !latestTab ||
            latestTab.id !== tab.id ||
            latestTab.requestId !== tab.requestId ||
            !latestTab.file
          ) {
            return
          }
          const changed = latestTab.file.binaryFallback
            ? res.value.binaryFallback?.byteLength !== latestTab.file.binaryFallback.byteLength ||
              res.value.updatedAt !== latestTab.file.updatedAt
            : res.value.contentHash !== latestTab.file.contentHash
          if (changed) {
            setWorkbenchState((current) =>
              updatePreviewTabUi(current, sessionId, tab.id, { dirtyOnDisk: true }),
            )
          }
        }
      } catch {
        // Best-effort single-shot freshness check; ignore transient errors.
      } finally {
        if (ownsSlot) releaseSharedPreviewReadSlot()
        if (activeCheckRequestId === checkRequestId) {
          activeCheckRequestId = undefined
        }
        inFlight = false
        if (!cancelled && pendingFollowUp) {
          pendingFollowUp = false
          scheduleCheck()
        }
      }
    }

    const scheduleCheck = (): void => {
      if (cancelled) return
      if (inFlight) {
        pendingFollowUp = true
        return
      }
      const elapsed = Date.now() - lastDiskCheckAtRef.current
      if (elapsed < DISK_CHECK_THROTTLE_MS) {
        if (throttleTimer === undefined) {
          throttleTimer = window.setTimeout(() => {
            throttleTimer = undefined
            void runCheck()
          }, DISK_CHECK_THROTTLE_MS - elapsed)
        }
        return
      }
      void runCheck()
    }

    scheduleFreshnessCheckRef.current = scheduleCheck
    const onWindowFocus = (): void => {
      scheduleCheck()
    }
    window.addEventListener('focus', onWindowFocus)

    return () => {
      cancelled = true
      pendingFollowUp = false
      cancelQueuedCheck?.()
      cancelQueuedCheck = undefined
      if (activeCheckRequestId) {
        void window.pact?.cancelProjectPreviewRead?.(activeCheckRequestId)?.catch(() => undefined)
        activeCheckRequestId = undefined
      }
      if (throttleTimer !== undefined) {
        window.clearTimeout(throttleTimer)
        throttleTimer = undefined
      }
      if (scheduleFreshnessCheckRef.current === scheduleCheck) {
        scheduleFreshnessCheckRef.current = undefined
      }
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [
    activeWorkbenchSessionId,
    activeTabIdForWatch,
    activeTabKindForWatch,
    activeTabRequestIdForWatch,
    activeTabLoadingForWatch,
    activeTabDirtyForWatch,
  ])

  useEffect(() => {
    const prev = prevWorkspaceTokenRef.current
    prevWorkspaceTokenRef.current = activeSessionWorkspaceToken
    if (prev && activeSessionWorkspaceToken && prev !== activeSessionWorkspaceToken) {
      scheduleFreshnessCheckRef.current?.()
    }
  }, [activeSessionWorkspaceToken])

  // Schedule ONE timer for the earliest non-displayed tab reaching `PREVIEW_TAB_IDLE_TTL_MS`
  // so background payloads are proactively released without waiting for a future user click.
  const nextIdleExpiryAt = useMemo(
    () => getNextPreviewTabIdleExpiryAt(workbenchState, activeWorkbenchSessionId),
    [workbenchState, activeWorkbenchSessionId],
  )
  useEffect(() => {
    if (nextIdleExpiryAt === undefined) return undefined
    const delayMs = Math.max(0, nextIdleExpiryAt - Date.now())
    const timer = window.setTimeout(() => {
      setWorkbenchState((current) =>
        dehydrateBackgroundPreviewPayloads(current, activeWorkbenchSessionIdRef.current),
      )
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [nextIdleExpiryAt])

  const previewWorkbench = useMemo<PreviewWorkbenchFlow>(
    () => ({
      tabs: activePreviewTabs,
      activeTabId: activePreviewTab?.id,
      activeTab: activePreviewTab,
      onSelectTab: (tabId: string) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        if (!sessionId) return
        const now = Date.now()
        const targetTab = activePreviewTabsRef.current.find((tab) => tab.id === tabId)
        const needsRehydrate = Boolean(
          targetTab &&
          targetTab.target &&
          (isPreviewTabDehydrated(targetTab) ||
            needsRemoteReconnectRehydrate(targetTab) ||
            isPreviewTabIdleExpired(
              workbenchStateRef.current,
              sessionId,
              sessionId,
              targetTab,
              now,
            )),
        )
        setWorkbenchState((current) =>
          activatePreviewTab(current, sessionId, tabId, now, sessionId),
        )
        if (needsRehydrate && targetTab?.target) {
          void readProjectFileRef.current(sessionId, targetTab.target, {
            pin: targetTab.pinned,
            sideChatBackId: targetTab.sideChatBackId,
          })
        }
      },
      onPinTab: (tabId: string, pinned?: boolean) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        if (!sessionId) return
        setWorkbenchState((current) => pinPreviewTab(current, sessionId, tabId, pinned))
      },
      onCloseTab: (tabId: string) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        if (!sessionId) return
        cancelWorkbenchReadsWhere((entry) => entry.sessionId === sessionId && entry.tabId === tabId)
        const remainingTabs = activePreviewTabsRef.current.filter((tab) => tab.id !== tabId)
        setWorkbenchState((current) => closePreviewTab(current, sessionId, tabId))
        if (remainingTabs.length === 0) {
          setActiveWorkbenchSessionId(undefined)
          setProjectFileSessionId(undefined)
          setProjectFilePanelExpanded(false)
        } else if (activePreviewTabRef.current?.id === tabId) {
          const closingIdx = activePreviewTabsRef.current.findIndex((tab) => tab.id === tabId)
          const neighbor =
            remainingTabs[Math.min(Math.max(0, closingIdx), remainingTabs.length - 1)]
          if (
            neighbor &&
            (isPreviewTabDehydrated(neighbor) ||
              (!isRemoteDisconnectedRef.current && needsRemoteReconnectRehydrate(neighbor))) &&
            neighbor.target
          ) {
            void readProjectFileRef.current(sessionId, neighbor.target, {
              pin: neighbor.pinned,
              sideChatBackId: neighbor.sideChatBackId,
            })
          }
        }
      },
      onCloseOtherTabs: (tabId: string) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        if (!sessionId) return
        cancelWorkbenchReadsWhere((entry) => entry.sessionId === sessionId && entry.tabId !== tabId)
        const kept = activePreviewTabsRef.current.find((tab) => tab.id === tabId)
        setWorkbenchState((current) => closeOtherPreviewTabs(current, sessionId, tabId))
        if (kept && isPreviewTabDehydrated(kept) && kept.target) {
          void readProjectFileRef.current(sessionId, kept.target, {
            pin: kept.pinned,
            sideChatBackId: kept.sideChatBackId,
          })
        }
      },
      onCloseTabsToRight: (tabId: string) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        if (!sessionId) return
        const anchorIdx = activePreviewTabsRef.current.findIndex((tab) => tab.id === tabId)
        if (anchorIdx >= 0) {
          const removedIds = new Set(
            activePreviewTabsRef.current.slice(anchorIdx + 1).map((tab) => tab.id),
          )
          cancelWorkbenchReadsWhere(
            (entry) => entry.sessionId === sessionId && removedIds.has(entry.tabId),
          )
        }
        const anchorTab = anchorIdx >= 0 ? activePreviewTabsRef.current[anchorIdx] : undefined
        const activeWasRemoved =
          anchorIdx >= 0 &&
          activePreviewTabsRef.current
            .slice(anchorIdx + 1)
            .some((tab) => tab.id === activePreviewTabRef.current?.id)
        setWorkbenchState((current) => closePreviewTabsToRight(current, sessionId, tabId))
        if (
          activeWasRemoved &&
          anchorTab &&
          isPreviewTabDehydrated(anchorTab) &&
          anchorTab.target
        ) {
          void readProjectFileRef.current(sessionId, anchorTab.target, {
            pin: anchorTab.pinned,
            sideChatBackId: anchorTab.sideChatBackId,
          })
        }
      },
      onViewModeChange: (mode: PreviewTabViewMode) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        const activeTab = activePreviewTabRef.current
        if (!sessionId || !activeTab) return
        setWorkbenchState((current) =>
          updatePreviewTabUi(current, sessionId, activeTab.id, { viewMode: mode }),
        )
      },
      onHtmlViewportChange: (viewport: HtmlViewportMode) => {
        const sessionId = activeWorkbenchSessionIdRef.current
        const activeTab = activePreviewTabRef.current
        if (!sessionId || !activeTab) return
        setWorkbenchState((current) =>
          updatePreviewTabUi(current, sessionId, activeTab.id, { htmlViewport: viewport }),
        )
      },
      onStartComment: () => {
        const sessionId = activeWorkbenchSessionIdRef.current
        const activeTab = activePreviewTabRef.current
        if (!sessionId || !activeTab || activeTab.pinned) return
        setWorkbenchState((current) => pinPreviewTab(current, sessionId, activeTab.id, true))
      },
    }),
    [activePreviewTabs, activePreviewTab, cancelWorkbenchReadsWhere, setProjectFileSessionId],
  )

  return {
    projectFilePanel,
    projectFileSessionId,
    workspaceChangesPanel,
    visibleWorkspaceChangesPanel,
    changesNavigationToken,
    fileNavigationToken,
    projectFilePanelExpanded,
    setProjectFilePanelExpanded,
    skillDocumentPanel,
    richPreviewPanel,
    previewWorkbench,
    messageNavigation,
    setMessageNavigation,
    overlayCloseToken,
    inspectionResetToken,
    clearInspectionTargets,
    invalidateContextRead,
    invalidateRemoteStreamedImages,
    clearContextPanels,
    dismissInspectorForMainFocus,
    clearWorkspaceChangesPanel,
    focusChangesTab,
    registerChangesNavigationGuard,
    confirmExternalWorkspaceChanges,
    readSkillDocument,
    openSkillDocument,
    retrySkillDocument: () => {
      if (skillDocumentPanel) {
        void readSkillDocument(
          skillDocumentPanel.sessionId,
          skillDocumentPanel.skill,
          skillDocumentPanel.activeFile,
        )
      }
    },
    selectSkillDocumentFile: (relativePath: string) => {
      if (skillDocumentPanel) {
        void readSkillDocument(skillDocumentPanel.sessionId, skillDocumentPanel.skill, relativePath)
      }
    },
    openProjectFile,
    openRichPreview,
    openSideChatRichPreview,
    openWorkspaceChanges,
    openSideChatProjectFile,
    openSideChatSkillDocument,
    openSideChatWorkspaceChanges,
    viewSyncedMainMessage,
    jumpToSelectedSessionMessage,
    navigateMainMessageTarget,
    openCommentById,
    openSentComment,
    createFileComment,
    retryProjectFile,
  }
}
