import type * as monaco from 'monaco-editor/editor/editor.api.js'

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'

import type { CodeSourceKind } from '@pact/contracts'

import type {
  CodeIntelligenceWarmPool,
  WarmLeasePublicSnapshot,
} from '../../app/code-intelligence-warm-pool'
import type { CodeReviewWorkbenchState } from '../../app/useCodeReviewWorkbench'

import { warmOwnerKey } from '../../app/code-review-warm-cache'
import { useCodeIntelligence, type SyncedCodeDocument } from '../../app/useCodeIntelligence'
import { projectFileLanguage } from '../project-file/project-file-language'
import {
  bindEditorCodeIntelligence,
  clearSameFileJumpCandidates,
  disposePeekModelsForAuthority,
} from './project-code-intelligence'

export interface DependencyTabState {
  readonly tabId: string
  readonly targetId: string
  readonly displayName: string
  readonly packageLabel?: string | undefined
  readonly languageId: string
  readonly content?: string | undefined
  readonly contentHash?: string | undefined
  readonly loading: boolean
  readonly error?: string | undefined
  readonly line?: number | undefined
  readonly nonce: number
}

export interface UseCodeReviewCodeIntelligenceOptions {
  readonly workbench: CodeReviewWorkbenchState
  readonly sessionId: string
  readonly projectId: string
  readonly hostKey: string
  readonly worktreeId?: string | undefined
  readonly workspaceGeneration?: number | undefined
  readonly recoveryGeneration?: number | undefined
  readonly platform?: string | undefined
  readonly offlineBlocked: boolean
  readonly activePath?: string | undefined
  readonly activeChangedFileKind?: string | undefined
  readonly displayedMode: 'diff' | 'file'
  readonly fileLoading: boolean
  readonly fileError?: string | undefined
  readonly isRetainedLoading: boolean
  readonly afterContentHash: string | null
  readonly activeMonacoEditor?: monaco.editor.ICodeEditor | undefined
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly mountedRef: RefObject<boolean>
  readonly cursorPositionRef: RefObject<{ readonly line: number; readonly column: number }>
  readonly dependencyTabs: readonly DependencyTabState[]
  readonly setDependencyTabs: Dispatch<SetStateAction<readonly DependencyTabState[]>>
  readonly activeDependencyTabId?: string | undefined
  readonly setActiveDependencyTabId: Dispatch<SetStateAction<string | undefined>>
  readonly quickOpenVisible: boolean
  readonly lspModalOpen: boolean
  readonly feedbackOpen: boolean
  readonly dependencyLoadFailedMessage: string
  readonly warmLeasePool?: CodeIntelligenceWarmPool | undefined
}

const NOOP_SUBSCRIBE = () => () => undefined
const EMPTY_WARM_POOL_SNAPSHOT: WarmLeasePublicSnapshot = {
  leaseId: undefined,
  workspaceGeneration: undefined,
  statuses: [],
  customServers: [],
  settingsRevision: 0,
  loading: false,
  reprobing: false,
  toastDismissEpoch: 0,
}

export interface UseCodeReviewCodeIntelligenceResult {
  readonly activeDependencyTab?: DependencyTabState | undefined
  readonly activeCodeSourceKind?: CodeSourceKind | undefined
  readonly codeIntelligence: ReturnType<typeof useCodeIntelligence>
  readonly recordCurrentNavigationOrigin: () => void
  readonly openDependencyTarget: (
    target: {
      readonly targetId: string
      readonly displayName: string
      readonly packageLabel?: string | undefined
      readonly languageId?: string | undefined
      readonly line?: number | undefined
      readonly column?: number | undefined
    },
    options?: { readonly pushHistory?: boolean | undefined },
  ) => Promise<void>
  readonly handleNavigateBack: () => void
  readonly handleNavigateForward: () => void
}

export function useCodeReviewCodeIntelligence({
  workbench,
  sessionId,
  projectId,
  hostKey,
  worktreeId,
  workspaceGeneration,
  recoveryGeneration,
  platform,
  offlineBlocked,
  activePath,
  activeChangedFileKind,
  displayedMode,
  fileLoading,
  fileError,
  isRetainedLoading,
  afterContentHash,
  activeMonacoEditor,
  rootRef,
  mountedRef,
  cursorPositionRef,
  dependencyTabs,
  setDependencyTabs,
  activeDependencyTabId,
  setActiveDependencyTabId,
  quickOpenVisible,
  lspModalOpen,
  feedbackOpen,
  dependencyLoadFailedMessage,
  warmLeasePool,
}: UseCodeReviewCodeIntelligenceOptions): UseCodeReviewCodeIntelligenceResult {
  const depNavNonceRef = useRef(0)
  const workspaceScopeKey = `${hostKey}:${sessionId}:${worktreeId ?? ''}:${workspaceGeneration ?? 0}`
  const workspaceScopeKeyRef = useRef(workspaceScopeKey)

  useEffect(() => {
    if (workspaceScopeKeyRef.current === workspaceScopeKey) return
    workspaceScopeKeyRef.current = workspaceScopeKey
    setDependencyTabs([])
    setActiveDependencyTabId(undefined)
  }, [setActiveDependencyTabId, setDependencyTabs, workspaceScopeKey])

  const activeDependencyTab = useMemo(
    () =>
      activeDependencyTabId
        ? dependencyTabs.find((tab) => tab.tabId === activeDependencyTabId)
        : undefined,
    [activeDependencyTabId, dependencyTabs],
  )

  // Determine exact LSP sourceKind per 4-row Diff truth:
  // `file` mode & live working-tree Diff `modified` side (`uncommitted` & default `session` working_tree)
  // bind to LSP with verified `afterContentHash`; deleted files & historical original snapshots never do.
  const activeCodeSourceKind = useMemo<CodeSourceKind | undefined>(() => {
    if (activeDependencyTab || !activePath) return undefined
    if (activeChangedFileKind === 'deleted') return 'deleted'
    if (displayedMode === 'file') return 'file'
    if (workbench.scope === 'uncommitted' || workbench.scope === 'session') return 'diff_modified'
    return 'diff_checkpoint_modified'
  }, [activeChangedFileKind, activeDependencyTab, activePath, displayedMode, workbench.scope])

  const syncedCodeDocuments = useMemo<readonly SyncedCodeDocument[]>(() => {
    if (!activePath || !activeCodeSourceKind || activeDependencyTab || fileLoading) {
      return []
    }
    if (activeCodeSourceKind !== 'file' && activeCodeSourceKind !== 'diff_modified') {
      return []
    }
    if (!afterContentHash || fileError) {
      return []
    }
    return [
      {
        relativePath: activePath,
        expectedContentHash: afterContentHash,
        sourceKind: activeCodeSourceKind,
      },
    ]
  }, [
    activeCodeSourceKind,
    activeDependencyTab,
    activePath,
    afterContentHash,
    fileError,
    fileLoading,
  ])

  const workspaceIdentity = `${worktreeId ?? ''}:${workspaceGeneration ?? 0}`
  const holdSync = Boolean(activeDependencyTab || fileLoading)
  const warmLeaseKey = warmOwnerKey(hostKey, sessionId)

  // Standalone fallback when mounted outside CodeReviewShell (e.g. direct unit tests).
  const standaloneCodeIntelligence = useCodeIntelligence({
    enabled: !warmLeasePool && !offlineBlocked,
    sessionId,
    projectId,
    activeHostKey: hostKey,
    remoteDisconnected: offlineBlocked,
    workspaceIdentity,
    recoveryGeneration,
    documents: syncedCodeDocuments,
    holdSync,
  })

  const warmPoolSnapshot = useSyncExternalStore(
    warmLeasePool ? warmLeasePool.subscribe : NOOP_SUBSCRIBE,
    () => (warmLeasePool ? warmLeasePool.getSnapshot(warmLeaseKey) : EMPTY_WARM_POOL_SNAPSHOT),
  )

  useEffect(() => {
    if (!warmLeasePool || offlineBlocked) return undefined
    const activeKey = warmLeasePool.activateForeground({
      hostKey,
      projectId,
      sessionId,
      worktreeId,
      workspaceIdentity,
      recoveryGeneration: recoveryGeneration ?? 0,
    })
    return () => {
      warmLeasePool.deactivateToBackground(activeKey)
    }
  }, [
    hostKey,
    offlineBlocked,
    projectId,
    recoveryGeneration,
    sessionId,
    warmLeasePool,
    workspaceIdentity,
    worktreeId,
  ])

  useEffect(() => {
    if (!warmLeasePool || offlineBlocked) return undefined
    warmLeasePool.setForegroundSyncIntent(warmLeaseKey, syncedCodeDocuments, holdSync)
    if (!warmPoolSnapshot.leaseId || holdSync) return undefined
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      void warmLeasePool.syncForegroundDocuments(warmLeaseKey, syncedCodeDocuments)
    }, 30)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    holdSync,
    offlineBlocked,
    syncedCodeDocuments,
    warmLeaseKey,
    warmLeasePool,
    warmPoolSnapshot.leaseId,
  ])

  const pooledCodeIntelligence = useMemo(
    () =>
      warmLeasePool
        ? warmLeasePool.createController(
            warmLeaseKey,
            hostKey,
            projectId,
            sessionId,
            warmPoolSnapshot,
          )
        : undefined,
    [hostKey, projectId, sessionId, warmLeaseKey, warmLeasePool, warmPoolSnapshot],
  )
  const codeIntelligence = pooledCodeIntelligence ?? standaloneCodeIntelligence

  const recordCurrentNavigationOrigin = useCallback((): void => {
    const pos = cursorPositionRef.current
    if (activeDependencyTab) {
      workbench.recordNavigationOrigin?.({
        kind: 'dependency',
        tabId: activeDependencyTab.tabId,
        line: pos.line,
        column: pos.column,
      })
    } else if (activePath) {
      workbench.recordNavigationOrigin?.({
        kind: 'workspace',
        path: activePath,
        line: pos.line,
        column: pos.column,
      })
    }
  }, [activeDependencyTab, activePath, cursorPositionRef, workbench])

  const openDependencyTarget = useCallback(
    async (
      target: {
        readonly targetId: string
        readonly displayName: string
        readonly packageLabel?: string | undefined
        readonly languageId?: string | undefined
        readonly line?: number | undefined
        readonly column?: number | undefined
      },
      options?: { readonly pushHistory?: boolean | undefined },
    ): Promise<void> => {
      const leaseId = codeIntelligence.leaseId
      if (!leaseId) return
      const tabId = `dep:${target.targetId}`
      if (options?.pushHistory !== false) {
        recordCurrentNavigationOrigin()
        workbench.pushNavigationEntry?.({
          kind: 'dependency',
          tabId,
          targetId: target.targetId,
          displayName: target.displayName,
          packageLabel: target.packageLabel,
          languageId: target.languageId,
          ...(target.line !== undefined ? { line: target.line } : {}),
          ...(target.column !== undefined ? { column: target.column } : {}),
        })
      }
      const nonce = ++depNavNonceRef.current
      const startScopeKey = workspaceScopeKeyRef.current
      const existingLoaded = dependencyTabs.find(
        (item) => item.tabId === tabId && item.content !== undefined && !item.error,
      )
      setActiveDependencyTabId(tabId)
      setDependencyTabs((prev) => {
        const existing = prev.find((item) => item.tabId === tabId)
        if (existing) {
          return prev.map((item) =>
            item.tabId === tabId
              ? { ...item, line: target.line, loading: !existingLoaded, nonce }
              : item,
          )
        }
        const next: DependencyTabState = {
          tabId,
          targetId: target.targetId,
          displayName: target.displayName,
          packageLabel: target.packageLabel,
          languageId: target.languageId ?? projectFileLanguage(target.displayName) ?? 'plaintext',
          loading: true,
          line: target.line,
          nonce,
        }
        return [...prev.slice(-3), next]
      })
      if (existingLoaded) return
      try {
        const res = await window.pact.readCodeTarget?.({
          sessionId,
          leaseId,
          targetId: target.targetId,
        })
        if (!mountedRef.current || workspaceScopeKeyRef.current !== startScopeKey) return
        if (res?.ok) {
          setDependencyTabs((prev) =>
            prev.map((item) =>
              item.tabId === tabId && item.nonce === nonce
                ? {
                    ...item,
                    displayName: res.value.displayName,
                    packageLabel: res.value.packageLabel ?? item.packageLabel,
                    languageId: res.value.languageId || item.languageId,
                    content: res.value.content,
                    contentHash: res.value.contentHash,
                    loading: false,
                    error: undefined,
                  }
                : item,
            ),
          )
        } else {
          setDependencyTabs((prev) =>
            prev.map((item) =>
              item.tabId === tabId && item.nonce === nonce
                ? {
                    ...item,
                    loading: false,
                    error: res?.error.message ?? dependencyLoadFailedMessage,
                  }
                : item,
            ),
          )
        }
      } catch {
        if (!mountedRef.current || workspaceScopeKeyRef.current !== startScopeKey) return
        setDependencyTabs((prev) =>
          prev.map((item) =>
            item.tabId === tabId && item.nonce === nonce
              ? { ...item, loading: false, error: dependencyLoadFailedMessage }
              : item,
          ),
        )
      }
    },
    [
      codeIntelligence.leaseId,
      dependencyLoadFailedMessage,
      dependencyTabs,
      mountedRef,
      recordCurrentNavigationOrigin,
      sessionId,
      setActiveDependencyTabId,
      setDependencyTabs,
      workbench,
    ],
  )

  const handleOpenWorkspaceFromLsp = useCallback(
    (
      relativePath: string,
      location?: { readonly line?: number | undefined; readonly column?: number | undefined },
    ) => {
      recordCurrentNavigationOrigin()
      setActiveDependencyTabId(undefined)
      workbench.openFile(relativePath, {
        ...(location?.line ? { line: location.line } : {}),
        ...(location?.column ? { column: location.column } : {}),
        pin: false,
        transient: false,
        pushHistory: true,
      })
    },
    [recordCurrentNavigationOrigin, setActiveDependencyTabId, workbench],
  )

  const handleNavigateSameFile = useCallback(
    (jump: {
      readonly fromLine: number
      readonly fromColumn: number
      readonly toLine: number
      readonly toColumn: number
    }) => {
      if (!activePath || activeDependencyTab) return
      workbench.recordNavigationOrigin?.({
        kind: 'workspace',
        path: activePath,
        line: jump.fromLine,
        column: jump.fromColumn,
      })
      workbench.pushNavigationEntry?.({
        kind: 'workspace',
        path: activePath,
        line: jump.toLine,
        column: jump.toColumn,
      })
    },
    [activeDependencyTab, activePath, workbench],
  )

  const handleNavigateBack = useCallback((): void => {
    clearSameFileJumpCandidates()
    if (!workbench.canGoBack) {
      if (activeDependencyTab && activePath) {
        setActiveDependencyTabId(undefined)
      }
      return
    }
    const target = workbench.goBack()
    if (target && target.kind === 'dependency') {
      void openDependencyTarget(target, { pushHistory: false })
    } else {
      setActiveDependencyTabId(undefined)
    }
  }, [activeDependencyTab, activePath, openDependencyTarget, setActiveDependencyTabId, workbench])

  const handleNavigateForward = useCallback((): void => {
    clearSameFileJumpCandidates()
    if (!workbench.canGoForward) return
    const target = workbench.goForward()
    if (target && target.kind === 'dependency') {
      void openDependencyTarget(target, { pushHistory: false })
    } else {
      setActiveDependencyTabId(undefined)
    }
  }, [openDependencyTarget, setActiveDependencyTabId, workbench])

  // VS Code 1:1 Go Back / Go Forward keyboard shortcuts & mouse side buttons
  useEffect(() => {
    const isMacPlatform = platform
      ? platform === 'darwin'
      : typeof navigator !== 'undefined' && /mac/iu.test(navigator.platform)
    const isBlockedEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false
      if (target.closest('.monaco-editor')) return false
      return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        quickOpenVisible ||
        lspModalOpen ||
        feedbackOpen ||
        document.querySelector('dialog[open][aria-modal="true"]')
      )
        return
      if (isBlockedEditableTarget(event.target)) return
      if (isMacPlatform) {
        if (
          event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          (event.code === 'Minus' || event.key === '-' || event.key === '_')
        ) {
          event.preventDefault()
          event.stopPropagation()
          if (event.shiftKey) {
            handleNavigateForward()
          } else {
            handleNavigateBack()
          }
        }
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          event.stopPropagation()
          handleNavigateBack()
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          event.stopPropagation()
          handleNavigateForward()
        }
      }
    }
    const onMouseNavUp = (event: MouseEvent): void => {
      if (event.button !== 3 && event.button !== 4) return
      if (quickOpenVisible || lspModalOpen) return
      event.preventDefault()
      event.stopPropagation()
      if (event.button === 3) {
        handleNavigateBack()
      } else {
        handleNavigateForward()
      }
    }
    const onMouseNavAuxClick = (event: MouseEvent): void => {
      if (event.button !== 3 && event.button !== 4) return
      if (quickOpenVisible || lspModalOpen) return
      event.preventDefault()
      event.stopPropagation()
    }
    const rootEl = rootRef.current
    window.addEventListener('keydown', onKeyDown, true)
    rootEl?.addEventListener('mouseup', onMouseNavUp)
    rootEl?.addEventListener('auxclick', onMouseNavAuxClick)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      rootEl?.removeEventListener('mouseup', onMouseNavUp)
      rootEl?.removeEventListener('auxclick', onMouseNavAuxClick)
    }
  }, [
    feedbackOpen,
    handleNavigateBack,
    handleNavigateForward,
    lspModalOpen,
    platform,
    quickOpenVisible,
    rootRef,
  ])

  const navHandlersRef = useRef({
    onOpenWorkspaceFile: handleOpenWorkspaceFromLsp,
    onOpenDependencyTarget: (target: Parameters<typeof openDependencyTarget>[0]) => {
      void openDependencyTarget(target)
    },
    onNavigateSameFile: handleNavigateSameFile,
  })
  useEffect(() => {
    navHandlersRef.current = {
      onOpenWorkspaceFile: handleOpenWorkspaceFromLsp,
      onOpenDependencyTarget: (target) => {
        void openDependencyTarget(target)
      },
      onNavigateSameFile: handleNavigateSameFile,
    }
  }, [handleNavigateSameFile, handleOpenWorkspaceFromLsp, openDependencyTarget])

  // Bind active Code Lens Monaco editor model to the live LSP lease (stable across unrelated parent re-renders)
  useEffect(() => {
    if (
      !activeMonacoEditor ||
      activeDependencyTab ||
      !codeIntelligence.leaseId ||
      !activePath ||
      !afterContentHash ||
      !activeCodeSourceKind ||
      (activeCodeSourceKind !== 'file' && activeCodeSourceKind !== 'diff_modified') ||
      isRetainedLoading
    ) {
      return undefined
    }
    return bindEditorCodeIntelligence(activeMonacoEditor, {
      hostKey,
      sessionId,
      leaseId: codeIntelligence.leaseId,
      relativePath: activePath,
      contentHash: afterContentHash,
      sourceKind: activeCodeSourceKind,
      onOpenWorkspaceFile: (relativePath, location) =>
        navHandlersRef.current.onOpenWorkspaceFile(relativePath, location),
      onOpenDependencyTarget: (target) => navHandlersRef.current.onOpenDependencyTarget(target),
      onNavigateSameFile: (jump) => navHandlersRef.current.onNavigateSameFile(jump),
    })
  }, [
    activeCodeSourceKind,
    activeDependencyTab,
    activeMonacoEditor,
    activePath,
    afterContentHash,
    codeIntelligence.leaseId,
    hostKey,
    isRetainedLoading,
    sessionId,
  ])

  // Clean up ephemeral Peek models when lease/editor tears down or workspace refreshes (F4)
  const peekAuthorityRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!codeIntelligence.leaseId && !activeMonacoEditor) return undefined
    const syncAuthority = (): void => {
      const next = activeMonacoEditor?.getModel()?.uri.authority
      if (next) peekAuthorityRef.current = next
    }
    syncAuthority()
    const sub = activeMonacoEditor?.onDidChangeModel(() => {
      syncAuthority()
    })
    return () => {
      sub?.dispose()
      const authority = peekAuthorityRef.current ?? activeMonacoEditor?.getModel()?.uri.authority
      if (authority) disposePeekModelsForAuthority(authority)
      peekAuthorityRef.current = undefined
    }
  }, [activeMonacoEditor, codeIntelligence.leaseId])

  useEffect(() => {
    const authority = peekAuthorityRef.current
    if (authority && workbench.refreshNonce > 0) {
      disposePeekModelsForAuthority(authority, 'pact-code')
    }
  }, [workbench.refreshNonce])

  return {
    activeDependencyTab,
    activeCodeSourceKind,
    codeIntelligence,
    recordCurrentNavigationOrigin,
    openDependencyTarget,
    handleNavigateBack,
    handleNavigateForward,
  }
}
