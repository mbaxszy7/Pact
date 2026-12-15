import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE,
  MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
  type ProjectScript,
  type ProjectScriptRunResult,
  type RemoteHostConnectionState,
  type RemoteTerminalCapabilities,
  type TerminalOutputEvent,
  type TerminalStateEvent,
  type TerminalSummary,
} from '@pact/contracts'

import type { ConversationFlow } from '../conversation/useConversation'
import type { ProjectScriptsController } from './ProjectScriptsControl'

import {
  disposeAllTerminalViews,
  disposeProjectTerminalViews,
  disposeTerminalView,
  fitAndResizeTerminalView,
  focusTerminalView,
  resyncCachedTerminalView,
  updateCachedTerminalSummary,
} from './terminal-view-cache'

export const DEFAULT_TERMINAL_HEIGHT = 248
export const MIN_TERMINAL_HEIGHT = 140
export const TERMINAL_SEPARATOR_GAP = 8
const MIN_CHAT_WORKSPACE_HEIGHT = 180
const SCRIPT_OUTPUT_SETTLE_MS = 450

export interface ProjectTerminalUiState {
  open: boolean
  maximized: boolean
  height: number
  activeTerminalId?: string | undefined
}

export interface PendingCloseConfirmation {
  terminalId: string
  title: string
  defaultTitleIndex?: number | undefined
  foregroundCommand?: string | null | undefined
}

export interface TerminalScriptRunInfo {
  runId: string
  scriptId: string
  scriptName: string
  command: string
  startedAtMs: number
  dispatchedSeq: number
  phase: 'dispatched' | 'observed_running' | 'output_observed' | 'settled'
}

export interface RemoteTerminalAccessState {
  readonly capabilities: RemoteTerminalCapabilities | undefined
  readonly canView: boolean
  readonly canControl: boolean
  readonly canRunSavedScripts: boolean
  readonly readOnly: boolean
  readonly scopeKey: string
  readonly handlePermissionDenied: (source?: 'view' | 'control') => void
}

const OFF_REMOTE_TERMINAL_CAPABILITIES: RemoteTerminalCapabilities = {
  version: 1,
  access: 'off',
  canView: false,
  canControl: false,
  canRunSavedScripts: false,
}

export function useRemoteTerminalAccess(options: {
  readonly remoteActive: boolean
  readonly activeHostKey: string
  readonly connectionState?: RemoteHostConnectionState | undefined
  readonly conversationComposerTerminals?: readonly { readonly terminalId: string }[] | undefined
  readonly onRemoveConversationTerminalAttachment?:
    | ((terminalId: string, sessionId?: string) => void)
    | undefined
  readonly selectedSessionId?: string | undefined
}): RemoteTerminalAccessState {
  const {
    remoteActive,
    activeHostKey,
    connectionState,
    conversationComposerTerminals,
    onRemoveConversationTerminalAttachment,
    selectedSessionId,
  } = options
  const remoteConnected = remoteActive && connectionState === 'connected'
  const [state, setState] = useState<{
    hostKey: string
    connectGen: number
    capabilities?: RemoteTerminalCapabilities | undefined
    explicitlyOff?: boolean | undefined
  }>({ hostKey: activeHostKey, connectGen: remoteConnected ? 1 : 0 })
  const [prevConn, setPrevConn] = useState({
    hostKey: activeHostKey,
    connected: remoteConnected,
  })
  if (prevConn.hostKey !== activeHostKey || prevConn.connected !== remoteConnected) {
    setPrevConn({ hostKey: activeHostKey, connected: remoteConnected })
    if (prevConn.hostKey !== activeHostKey) {
      setState({
        hostKey: activeHostKey,
        connectGen: remoteConnected ? 1 : 0,
      })
    } else if (remoteConnected && !prevConn.connected) {
      setState((curr) => ({
        hostKey: activeHostKey,
        connectGen: curr.connectGen + 1,
        capabilities: curr.capabilities,
        explicitlyOff: curr.explicitlyOff,
      }))
    }
  }

  const currentConnectGen = state.hostKey === activeHostKey ? state.connectGen : 0
  const lastProbeAtRef = useRef(0)
  const forceProbeRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    if (!remoteConnected) {
      forceProbeRef.current = undefined
      return undefined
    }
    if (typeof window.pact?.getRemoteTerminalCapabilities !== 'function') {
      forceProbeRef.current = undefined
      return undefined
    }
    let cancelled = false
    let inFlight = false
    const probe = async (force: boolean): Promise<void> => {
      if (cancelled || inFlight) return
      const now = Date.now()
      if (!force && now - lastProbeAtRef.current < 2_000) return
      inFlight = true
      lastProbeAtRef.current = now
      try {
        const res = await window.pact.getRemoteTerminalCapabilities!()
        if (cancelled) return
        if (!res.ok) {
          if (res.error.code === 'PERMISSION_DENIED') {
            setState((curr) =>
              curr.hostKey === activeHostKey && curr.connectGen === currentConnectGen
                ? { ...curr, capabilities: OFF_REMOTE_TERMINAL_CAPABILITIES, explicitlyOff: true }
                : curr,
            )
          }
          return
        }
        const nextCaps = res.value
        const nextExplicitlyOff = nextCaps.access === 'off'
        setState((curr) => {
          if (curr.hostKey !== activeHostKey || curr.connectGen !== currentConnectGen) return curr
          const prev = curr.capabilities
          if (
            prev &&
            prev.version === nextCaps.version &&
            prev.access === nextCaps.access &&
            prev.canView === nextCaps.canView &&
            prev.canControl === nextCaps.canControl &&
            prev.canRunSavedScripts === nextCaps.canRunSavedScripts &&
            curr.explicitlyOff === nextExplicitlyOff
          ) {
            return curr
          }
          return { ...curr, capabilities: nextCaps, explicitlyOff: nextExplicitlyOff }
        })
      } catch {
        // Keep last confirmed capabilities during transient transport/IPC errors.
      } finally {
        inFlight = false
      }
    }
    forceProbeRef.current = () => {
      void probe(true)
    }
    void probe(true)
    const handleFocus = (): void => {
      void probe(false)
    }
    const handleVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        void probe(false)
      }
    }
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibility)
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void probe(false)
      }
    }, 4_000)
    return () => {
      cancelled = true
      forceProbeRef.current = undefined
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibility)
      window.clearInterval(intervalId)
    }
  }, [activeHostKey, currentConnectGen, remoteConnected])

  const handlePermissionDenied = useCallback(
    (source: 'view' | 'control' = 'view'): void => {
      setState((curr) => {
        if (curr.hostKey !== activeHostKey) return curr
        if (source === 'control' && curr.capabilities?.canView) {
          return {
            ...curr,
            explicitlyOff: false,
            capabilities: {
              version: 1,
              access: 'readonly',
              canView: true,
              canControl: false,
              canRunSavedScripts: false,
            },
          }
        }
        return { ...curr, explicitlyOff: true, capabilities: OFF_REMOTE_TERMINAL_CAPABILITIES }
      })
      forceProbeRef.current?.()
    },
    [activeHostKey],
  )

  const capabilities =
    remoteActive && state.hostKey === activeHostKey ? state.capabilities : undefined
  const explicitlyOff = Boolean(
    remoteActive && state.hostKey === activeHostKey && state.explicitlyOff,
  )
  const canView = Boolean(remoteActive && capabilities?.canView)
  const canControl = Boolean(remoteActive && remoteConnected && canView && capabilities?.canControl)
  const canRunSavedScripts = Boolean(
    remoteActive && remoteConnected && canView && capabilities?.canRunSavedScripts,
  )
  const readOnly = remoteActive && canView && !canControl
  const scopeKey = remoteActive
    ? `${activeHostKey}:${currentConnectGen}:${canView ? 'view' : 'off'}`
    : 'local'

  useEffect(() => {
    if (
      !explicitlyOff ||
      !conversationComposerTerminals?.length ||
      !onRemoveConversationTerminalAttachment
    ) {
      return
    }
    for (const item of conversationComposerTerminals) {
      onRemoveConversationTerminalAttachment(item.terminalId, selectedSessionId)
    }
  }, [
    explicitlyOff,
    conversationComposerTerminals,
    onRemoveConversationTerminalAttachment,
    selectedSessionId,
  ])

  return {
    capabilities,
    canView,
    canControl,
    canRunSavedScripts,
    readOnly,
    scopeKey,
    handlePermissionDenied,
  }
}

export interface TerminalComposerActionsState {
  readonly fixingErrorTerminalId: string | undefined
  readonly handleRunProjectScript: (script: ProjectScript) => Promise<void>
  readonly handleFixTerminalError: (
    terminal: TerminalSummary,
    scriptRun?: TerminalScriptRunInfo,
  ) => Promise<void>
}

export function useTerminalComposerActions(options: {
  readonly selectedSessionId: string | undefined
  readonly selectedSessionProjectId: string | undefined
  readonly remoteActive: boolean
  readonly workspaceTerminals: WorkspaceTerminalsState
  readonly projectScripts: ProjectScriptsController
  readonly canAttachTerminalRef: React.RefObject<(() => boolean) | undefined>
  readonly onAddConversationTerminalAttachment?:
    | ConversationFlow['addComposerTerminalAttachment']
    | undefined
  readonly onRemotePermissionDenied: (source?: 'view' | 'control') => void
  readonly onNotice: (message: string) => void
  readonly t: I18nRuntime['t']
}): TerminalComposerActionsState {
  const {
    selectedSessionId,
    selectedSessionProjectId,
    remoteActive,
    workspaceTerminals,
    projectScripts,
    canAttachTerminalRef,
    onAddConversationTerminalAttachment,
    onRemotePermissionDenied,
    onNotice,
    t,
  } = options
  const [fixingErrorTerminalId, setFixingErrorTerminalId] = useState<string | undefined>()
  const runningScriptRef = useRef(false)
  const fixingErrorRef = useRef(false)
  const terminalsByProjectRef = useRef(workspaceTerminals.terminalsByProject)
  const selectedSessionIdRef = useRef(selectedSessionId)
  useLayoutEffect(() => {
    terminalsByProjectRef.current = workspaceTerminals.terminalsByProject
    selectedSessionIdRef.current = selectedSessionId
  }, [workspaceTerminals.terminalsByProject, selectedSessionId])

  const handleRunProjectScript = async (script: ProjectScript): Promise<void> => {
    if (runningScriptRef.current) return
    runningScriptRef.current = true
    projectScripts.setRunningScriptId(script.id)
    try {
      const result = await workspaceTerminals.runProjectScript(script.projectId, script.id, {
        sessionId: selectedSessionProjectId === script.projectId ? selectedSessionId : undefined,
        target: 'session_workspace',
        expectedUpdatedAt: script.updatedAt,
      })
      if (!result.ok) {
        onNotice(result.message || t('scripts.error.run_failed'))
        return
      }
      projectScripts.applyRunSuccess(result.value.script)
    } finally {
      runningScriptRef.current = false
      projectScripts.setRunningScriptId(undefined)
    }
  }

  const handleFixTerminalError = useCallback(
    async (terminal: TerminalSummary, scriptRun?: TerminalScriptRunInfo): Promise<void> => {
      const targetSessionId = selectedSessionId
      if (
        !targetSessionId ||
        fixingErrorRef.current ||
        !onAddConversationTerminalAttachment ||
        typeof window.pact?.readTerminalTail !== 'function'
      ) {
        return
      }
      if (!canAttachTerminalRef.current?.()) {
        onNotice(t('scripts.error.draft_locked'))
        return
      }
      const startNavEpoch = workspaceTerminals.getProjectNavEpoch(terminal.projectId)
      fixingErrorRef.current = true
      setFixingErrorTerminalId(terminal.id)
      try {
        const result = await window.pact.readTerminalTail({
          terminalId: terminal.id,
          maxBytes: MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
        })
        if (!result.ok) {
          if (remoteActive && result.error.code === 'PERMISSION_DENIED') {
            onRemotePermissionDenied('view')
          }
          onNotice(result.error.message || t('scripts.error.read_tail_failed'))
          return
        }
        if (selectedSessionIdRef.current !== targetSessionId) return
        if (!canAttachTerminalRef.current?.()) {
          onNotice(t('scripts.error.draft_locked'))
          return
        }
        const latestTerminal =
          terminalsByProjectRef.current[terminal.projectId]?.find(
            (item) => item.id === terminal.id,
          ) ?? terminal
        const terminalTitle = latestTerminal.defaultTitleIndex
          ? t('placeholder.terminal', { index: String(latestTerminal.defaultTitleIndex) })
          : latestTerminal.title
        const command =
          scriptRun?.command ||
          latestTerminal.foregroundCommand ||
          latestTerminal.lastCommand ||
          undefined
        const outcome = onAddConversationTerminalAttachment(
          {
            terminalId: latestTerminal.id,
            title: terminalTitle,
            ...(latestTerminal.defaultTitleIndex
              ? { defaultTitleIndex: latestTerminal.defaultTitleIndex }
              : {}),
            cwd: latestTerminal.cwd,
            ...(latestTerminal.worktreeBranch !== undefined
              ? { worktreeBranch: latestTerminal.worktreeBranch }
              : {}),
            ...(command ? { command } : {}),
            state: latestTerminal.state,
            exitCode: result.value.exitCode ?? latestTerminal.exitCode ?? null,
            inputEpoch: latestTerminal.inputEpoch,
            capturedText: result.value.text,
            capturedTruncated: result.value.truncated,
            capturedAt: new Date().toISOString(),
            tailStatus: 'ready',
          },
          targetSessionId,
        )
        if (outcome === 'limit') {
          onNotice(
            t('conversation.terminal.max_attached', { max: MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE }),
          )
          return
        }
        if (outcome === 'locked') {
          onNotice(t('scripts.error.draft_locked'))
          return
        }
        const navEpochMatches =
          workspaceTerminals.getProjectNavEpoch(terminal.projectId) === startNavEpoch
        if (navEpochMatches) {
          workspaceTerminals.unmaximizeIfCurrent(terminal.projectId, startNavEpoch)
          window.requestAnimationFrame(() => {
            if (
              selectedSessionIdRef.current !== targetSessionId ||
              workspaceTerminals.getProjectNavEpoch(terminal.projectId) !== startNavEpoch
            ) {
              return
            }
            const composer = document.querySelector<HTMLElement>('.pact-composer-editor')
            if (
              composer &&
              composer.isConnected &&
              !composer.closest('[hidden]') &&
              !composer.closest('[inert]')
            ) {
              composer.focus({ preventScroll: true })
            }
          })
        }
      } catch {
        onNotice(t('scripts.error.read_tail_failed'))
      } finally {
        fixingErrorRef.current = false
        setFixingErrorTerminalId((curr) => (curr === terminal.id ? undefined : curr))
      }
    },
    [
      canAttachTerminalRef,
      onAddConversationTerminalAttachment,
      onNotice,
      onRemotePermissionDenied,
      remoteActive,
      selectedSessionId,
      t,
      workspaceTerminals,
    ],
  )

  return {
    fixingErrorTerminalId,
    handleRunProjectScript,
    handleFixTerminalError,
  }
}

export interface WorkspaceTerminalsOptions {
  readonly remoteMode?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly scopeKey?: string | undefined
  readonly onPermissionDenied?: ((source?: 'view' | 'control') => void) | undefined
}

export interface WorkspaceTerminalsState {
  terminalsByProject: Record<string, TerminalSummary[]>
  uiByProject: Record<string, ProjectTerminalUiState>
  busyByProject: Record<string, boolean>
  errorByProject: Record<string, string | undefined>
  inputErrorByTerminal: Record<string, string | undefined>
  scriptRunsByTerminal: Record<string, TerminalScriptRunInfo>
  pendingClose?: PendingCloseConfirmation | undefined
  claimingTerminalId?: string | undefined
  openProjectTerminal(
    projectId: string,
    options?: { sessionId?: string | undefined },
  ): Promise<void>
  toggleProjectTerminal(
    projectId: string,
    options?: { sessionId?: string | undefined },
  ): Promise<void>
  collapseProjectTerminal(projectId: string): void
  setProjectMaximized(projectId: string, maximized: boolean): void
  setProjectHeight(projectId: string, height: number): void
  selectTerminalTab(projectId: string, terminalId: string): void
  createTab(
    projectId: string,
    options?: {
      sessionId?: string | undefined
      target?: 'session_workspace' | 'main_directory'
    },
  ): Promise<void>
  runProjectScript(
    projectId: string,
    scriptId: string,
    options?: {
      sessionId?: string | undefined
      target?: 'session_workspace' | 'main_directory'
      expectedUpdatedAt?: string | undefined
    },
  ): Promise<{ ok: true; value: ProjectScriptRunResult } | { ok: false; message: string }>
  claimControl(projectId: string, terminalId: string): Promise<boolean>
  requestCloseTab(projectId: string, terminalId: string): Promise<void>
  confirmPendingClose(): Promise<void>
  cancelPendingClose(): void
  setTerminalInputError(terminalId: string, message: string | undefined): void
  clearTerminalScriptRun(terminalId: string): void
  updateRemoteTerminalSummary(summary: TerminalSummary): void
  getProjectNavEpoch(projectId: string): number
  unmaximizeIfCurrent(projectId: string, expectedNavEpoch: number): boolean
  disposeProject(projectId: string): void
}

const DEFAULT_UI_STATE: ProjectTerminalUiState = {
  open: false,
  maximized: false,
  height: DEFAULT_TERMINAL_HEIGHT,
}

export function clampTerminalHeight(desired: number, containerHeight: number): number {
  const usableHeight = Math.max(MIN_TERMINAL_HEIGHT, containerHeight - TERMINAL_SEPARATOR_GAP)
  const maxAllowed =
    usableHeight > MIN_TERMINAL_HEIGHT + MIN_CHAT_WORKSPACE_HEIGHT
      ? usableHeight - MIN_CHAT_WORKSPACE_HEIGHT
      : Math.max(MIN_TERMINAL_HEIGHT, Math.floor(usableHeight * 0.55))
  return Math.max(MIN_TERMINAL_HEIGHT, Math.min(maxAllowed, Math.round(desired)))
}

export function useWorkspaceTerminals(
  activeProjectId: string | undefined,
  onRestoreFocusAfterClose?: (projectId: string) => void,
  hookOptions?: WorkspaceTerminalsOptions,
): WorkspaceTerminalsState {
  const remoteMode = Boolean(hookOptions?.remoteMode)
  const readOnly = Boolean(hookOptions?.readOnly)
  const scopeKey = hookOptions?.scopeKey ?? 'local'
  const onPermissionDeniedRef = useRef(hookOptions?.onPermissionDenied)
  const scopeKeyRef = useRef(scopeKey)
  const remoteModeRef = useRef(remoteMode)
  const readOnlyRef = useRef(readOnly)
  const [readOnlyWatch, setReadOnlyWatch] = useState({ prev: readOnly, epoch: 0 })
  if (readOnlyWatch.prev !== readOnly) {
    setReadOnlyWatch({
      prev: readOnly,
      epoch: readOnly ? readOnlyWatch.epoch + 1 : readOnlyWatch.epoch,
    })
  }
  const controlAuthEpochRef = useRef(readOnlyWatch.epoch)
  useLayoutEffect(() => {
    onPermissionDeniedRef.current = hookOptions?.onPermissionDenied
    scopeKeyRef.current = scopeKey
    remoteModeRef.current = remoteMode
    readOnlyRef.current = readOnly
    controlAuthEpochRef.current = readOnlyWatch.epoch
  }, [hookOptions?.onPermissionDenied, scopeKey, remoteMode, readOnly, readOnlyWatch.epoch])

  const [terminalsByProject, setTerminalsByProject] = useState<Record<string, TerminalSummary[]>>(
    {},
  )
  const [uiByProject, setUiByProject] = useState<Record<string, ProjectTerminalUiState>>({})
  const [busyByProject, setBusyByProject] = useState<Record<string, boolean>>({})
  const [errorByProject, setErrorByProject] = useState<Record<string, string | undefined>>({})
  const [inputErrorByTerminal, setInputErrorByTerminal] = useState<
    Record<string, string | undefined>
  >({})
  const [scriptRunsByTerminal, setScriptRunsByTerminal] = useState<
    Record<string, TerminalScriptRunInfo>
  >({})
  const [pendingClose, setPendingClose] = useState<PendingCloseConfirmation | undefined>()
  const [claimingTerminalId, setClaimingTerminalId] = useState<string | undefined>()

  const terminalsRef = useRef(terminalsByProject)
  const uiRef = useRef(uiByProject)
  const scriptRunsRef = useRef(scriptRunsByTerminal)
  useLayoutEffect(() => {
    terminalsRef.current = terminalsByProject
    uiRef.current = uiByProject
    scriptRunsRef.current = scriptRunsByTerminal
  }, [terminalsByProject, uiByProject, scriptRunsByTerminal])
  const creatingProjectsRef = useRef(new Set<string>())
  const loadedProjectsRef = useRef(new Set<string>())
  const prevProjectIdRef = useRef<string | undefined>(undefined)
  const prevScopeKeyRef = useRef<string>(scopeKey)
  const navEpochByProjectRef = useRef<Record<string, number>>({})
  const latestOutputSeqByTerminalRef = useRef(new Map<string, number>())
  const outputSettleTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  const clearOutputSettleTimer = useCallback((terminalId: string): void => {
    const timer = outputSettleTimersRef.current.get(terminalId)
    if (timer !== undefined) {
      clearTimeout(timer)
      outputSettleTimersRef.current.delete(terminalId)
    }
  }, [])

  const scheduleOutputSettle = useCallback((terminalId: string, runId: string): void => {
    if (outputSettleTimersRef.current.has(terminalId)) return
    const timer = setTimeout(() => {
      outputSettleTimersRef.current.delete(terminalId)
      const currentSummary = Object.values(terminalsRef.current)
        .flat()
        .find((item) => item.id === terminalId)
      if (!currentSummary || currentSummary.state !== 'running' || currentSummary.hasActiveChild) {
        return
      }
      setScriptRunsByTerminal((prev) => {
        const run = prev[terminalId]
        if (!run || run.runId !== runId || run.phase !== 'dispatched') return prev
        return { ...prev, [terminalId]: { ...run, phase: 'output_observed' } }
      })
    }, SCRIPT_OUTPUT_SETTLE_MS)
    outputSettleTimersRef.current.set(terminalId, timer)
  }, [])

  useEffect(
    () => () => {
      for (const timer of outputSettleTimersRef.current.values()) {
        clearTimeout(timer)
      }
      outputSettleTimersRef.current.clear()
    },
    [],
  )
  const bumpProjectNavEpoch = useCallback((projectId: string): number => {
    const next = (navEpochByProjectRef.current[projectId] ?? 0) + 1
    navEpochByProjectRef.current[projectId] = next
    return next
  }, [])
  const getProjectNavEpoch = useCallback(
    (projectId: string): number => navEpochByProjectRef.current[projectId] ?? 0,
    [],
  )

  const cleanupRemovedTerminals = useCallback(
    (removedIds: readonly string[]): void => {
      if (removedIds.length === 0) return
      const removedSet = new Set(removedIds)
      for (const id of removedSet) {
        clearOutputSettleTimer(id)
        latestOutputSeqByTerminalRef.current.delete(id)
        disposeTerminalView(id)
      }
      setInputErrorByTerminal((prev) => {
        let changed = false
        const copy = { ...prev }
        for (const id of removedSet) {
          if (id in copy) {
            delete copy[id]
            changed = true
          }
        }
        return changed ? copy : prev
      })
      setScriptRunsByTerminal((prev) => {
        let changed = false
        const copy = { ...prev }
        for (const id of removedSet) {
          if (id in copy) {
            delete copy[id]
            changed = true
          }
        }
        return changed ? copy : prev
      })
      setPendingClose((curr) => (curr && removedSet.has(curr.terminalId) ? undefined : curr))
    },
    [clearOutputSettleTimer],
  )

  const advanceScriptRunForSummary = useCallback(
    (summary: TerminalSummary): void => {
      const liveRun = scriptRunsRef.current[summary.id]
      if (!liveRun) return
      const prevSeq = latestOutputSeqByTerminalRef.current.get(summary.id) ?? 0
      if (summary.seq > prevSeq) {
        latestOutputSeqByTerminalRef.current.set(summary.id, summary.seq)
      }
      if (
        remoteModeRef.current &&
        liveRun.phase === 'dispatched' &&
        !summary.hasActiveChild &&
        summary.state === 'running' &&
        summary.seq > liveRun.dispatchedSeq
      ) {
        scheduleOutputSettle(summary.id, liveRun.runId)
      }
      setScriptRunsByTerminal((prev) => {
        const run = prev[summary.id]
        if (!run) return prev
        const nextPhase = summary.hasActiveChild
          ? 'observed_running'
          : summary.state === 'exited' || run.phase === 'observed_running'
            ? 'settled'
            : run.phase
        if (nextPhase !== 'dispatched') {
          clearOutputSettleTimer(summary.id)
        }
        return nextPhase === run.phase
          ? prev
          : { ...prev, [summary.id]: { ...run, phase: nextPhase } }
      })
    },
    [clearOutputSettleTimer, scheduleOutputSettle],
  )

  const loadProjectList = useCallback(
    async (
      projectId: string,
    ): Promise<{
      readonly status: 'ok' | 'aborted' | 'error'
      readonly terminals: TerminalSummary[]
    }> => {
      if (typeof window.pact?.listTerminals !== 'function') {
        return { status: 'error', terminals: terminalsRef.current[projectId] ?? [] }
      }
      const startScopeKey = scopeKeyRef.current
      const result = await window.pact.listTerminals({ projectId })
      if (scopeKeyRef.current !== startScopeKey) {
        return { status: 'aborted', terminals: [] }
      }
      if (!result.ok) {
        if (result.error.code === 'PERMISSION_DENIED') {
          onPermissionDeniedRef.current?.('view')
        }
        return { status: 'error', terminals: terminalsRef.current[projectId] ?? [] }
      }
      loadedProjectsRef.current.add(projectId)
      const { terminals, activeTerminalId } = result.value
      const nextIds = new Set(terminals.map((t) => t.id))
      const removedIds = (terminalsRef.current[projectId] ?? [])
        .filter((item) => !nextIds.has(item.id))
        .map((item) => item.id)
      cleanupRemovedTerminals(removedIds)
      for (const summary of terminals) {
        updateCachedTerminalSummary(summary)
        advanceScriptRunForSummary(summary)
      }
      setTerminalsByProject((prev) => ({ ...prev, [projectId]: terminals }))
      setUiByProject((prev) => {
        const current = prev[projectId] ?? DEFAULT_UI_STATE
        const nextActive =
          current.activeTerminalId && terminals.some((t) => t.id === current.activeTerminalId)
            ? current.activeTerminalId
            : (activeTerminalId ?? terminals[0]?.id)
        return {
          ...prev,
          [projectId]: { ...current, activeTerminalId: nextActive },
        }
      })
      return { status: 'ok', terminals }
    },
    [advanceScriptRunForSummary, cleanupRemovedTerminals],
  )

  const refreshProjectList = useCallback(
    async (projectId: string): Promise<TerminalSummary[]> =>
      (await loadProjectList(projectId)).terminals,
    [loadProjectList],
  )

  // Reset host-scoped terminal UI & cached views whenever scopeKey changes (e.g. reconnect or host switch).
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return
    prevScopeKeyRef.current = scopeKey
    disposeAllTerminalViews()
    for (const timer of outputSettleTimersRef.current.values()) {
      clearTimeout(timer)
    }
    outputSettleTimersRef.current.clear()
    latestOutputSeqByTerminalRef.current.clear()
    loadedProjectsRef.current.clear()
    creatingProjectsRef.current.clear()
    prevProjectIdRef.current = undefined
    setTerminalsByProject({})
    setUiByProject({})
    setBusyByProject({})
    setErrorByProject({})
    setInputErrorByTerminal({})
    setScriptRunsByTerminal({})
    setPendingClose(undefined)
  }, [scopeKey])

  // Clear pending close confirmations whenever terminal control is suspended (e.g. reconnect or readonly downgrade).
  const [clearedCloseEpoch, setClearedCloseEpoch] = useState(readOnlyWatch.epoch)
  if (clearedCloseEpoch !== readOnlyWatch.epoch) {
    setClearedCloseEpoch(readOnlyWatch.epoch)
    setPendingClose(undefined)
  }

  // On Project switch or scope change, dispose ONLY Renderer terminal views of the previous Project while Utility keeps shells alive.
  useEffect(() => {
    if (!scopeKey) return
    const prevProjectId = prevProjectIdRef.current
    if (prevProjectId && prevProjectId !== activeProjectId) {
      disposeProjectTerminalViews(prevProjectId)
      if (
        !remoteModeRef.current &&
        typeof window.pact?.releaseProjectTerminalViews === 'function'
      ) {
        void window.pact
          .releaseProjectTerminalViews({ projectId: prevProjectId })
          .catch(() => undefined)
      }
    }
    prevProjectIdRef.current = activeProjectId
    if (activeProjectId && !loadedProjectsRef.current.has(activeProjectId)) {
      void refreshProjectList(activeProjectId)
    }
  }, [activeProjectId, refreshProjectList, scopeKey])

  // In remote mode, periodically refresh the active project's terminal list while the panel is visibly open.
  const activeRemotePanelOpen = Boolean(
    remoteMode && activeProjectId && uiByProject[activeProjectId]?.open,
  )
  useEffect(() => {
    if (!activeRemotePanelOpen || !activeProjectId) return undefined
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void refreshProjectList(activeProjectId)
    }, 4_000)
    return () => {
      clearInterval(timer)
    }
  }, [activeRemotePanelOpen, activeProjectId, refreshProjectList])

  useEffect(() => {
    if (remoteMode || typeof window.pact?.onTerminalState !== 'function') return undefined
    const unsub = window.pact.onTerminalState((event: TerminalStateEvent) => {
      if (event.kind === 'resync') {
        resyncCachedTerminalView(event.terminalId, event.subscriptionId)
        return
      }
      if (event.kind === 'upsert') {
        const summary = event.terminal
        updateCachedTerminalSummary(summary)
        setTerminalsByProject((prev) => {
          const list = prev[summary.projectId] ?? []
          const idx = list.findIndex((item) => item.id === summary.id)
          const next =
            idx >= 0
              ? [...list.slice(0, idx), summary, ...list.slice(idx + 1)]
              : [...list, summary].toSorted((a, b) => a.index - b.index)
          return { ...prev, [summary.projectId]: next }
        })
        advanceScriptRunForSummary(summary)
        return
      }

      cleanupRemovedTerminals([event.terminalId])
      setTerminalsByProject((prev) => {
        const existing = prev[event.projectId] ?? []
        const remaining = existing.filter((item) => item.id !== event.terminalId)
        setUiByProject((uiPrev) => {
          const curUi = uiPrev[event.projectId]
          if (!curUi) return uiPrev
          const stillHasActive = remaining.some((item) => item.id === curUi.activeTerminalId)
          const nextActive = stillHasActive ? curUi.activeTerminalId : remaining[0]?.id
          const shouldCollapse = remaining.length === 0
          return {
            ...uiPrev,
            [event.projectId]: {
              ...curUi,
              activeTerminalId: nextActive,
              ...(shouldCollapse ? { open: false, maximized: false } : {}),
            },
          }
        })
        return { ...prev, [event.projectId]: remaining }
      })
    })
    return () => unsub()
  }, [advanceScriptRunForSummary, cleanupRemovedTerminals, remoteMode])

  useEffect(() => {
    if (remoteMode || typeof window.pact?.onTerminalOutput !== 'function') return undefined
    const unsub = window.pact.onTerminalOutput((event: TerminalOutputEvent) => {
      const prevSeq = latestOutputSeqByTerminalRef.current.get(event.terminalId) ?? 0
      if (event.seq > prevSeq) {
        latestOutputSeqByTerminalRef.current.set(event.terminalId, event.seq)
      }
      const run = scriptRunsRef.current[event.terminalId]
      if (run && run.phase === 'dispatched' && event.seq > run.dispatchedSeq) {
        scheduleOutputSettle(event.terminalId, run.runId)
      }
    })
    return () => unsub()
  }, [remoteMode, scheduleOutputSettle])

  const createTabInternal = useCallback(
    async (
      projectId: string,
      options?: {
        sessionId?: string | undefined
        target?: 'session_workspace' | 'main_directory'
        navEpoch?: number | undefined
      },
    ): Promise<void> => {
      if (typeof window.pact?.createTerminal !== 'function') return
      if (creatingProjectsRef.current.has(projectId)) return
      const opNavEpoch = options?.navEpoch ?? bumpProjectNavEpoch(projectId)
      const startScopeKey = scopeKeyRef.current
      creatingProjectsRef.current.add(projectId)
      setBusyByProject((prev) => ({ ...prev, [projectId]: true }))
      setErrorByProject((prev) => ({ ...prev, [projectId]: undefined }))
      try {
        const requestId = crypto.randomUUID()
        const result = await window.pact.createTerminal({
          projectId,
          requestId,
          ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
          ...(options?.target ? { target: options.target } : {}),
        })
        if (scopeKeyRef.current !== startScopeKey) return
        if (!result.ok) {
          if (remoteModeRef.current && result.error.code === 'PERMISSION_DENIED') {
            onPermissionDeniedRef.current?.('control')
          }
          setErrorByProject((prev) => ({ ...prev, [projectId]: result.error.message }))
          return
        }
        const created = result.value
        updateCachedTerminalSummary(created)
        setTerminalsByProject((prev) => {
          const list = prev[projectId] ?? []
          const next = list.some((t) => t.id === created.id)
            ? list.map((t) => (t.id === created.id ? created : t))
            : [...list, created].toSorted((a, b) => a.index - b.index)
          return { ...prev, [projectId]: next }
        })
        if ((navEpochByProjectRef.current[projectId] ?? 0) === opNavEpoch) {
          setUiByProject((prev) => {
            const cur = prev[projectId] ?? DEFAULT_UI_STATE
            return {
              ...prev,
              [projectId]: { ...cur, open: true, activeTerminalId: created.id },
            }
          })
        }
      } finally {
        if (scopeKeyRef.current === startScopeKey) {
          creatingProjectsRef.current.delete(projectId)
          setBusyByProject((prev) => ({ ...prev, [projectId]: false }))
        }
      }
    },
    [bumpProjectNavEpoch],
  )

  const createTab = useCallback(
    (
      projectId: string,
      options?: { sessionId?: string | undefined; target?: 'session_workspace' | 'main_directory' },
    ): Promise<void> => createTabInternal(projectId, options),
    [createTabInternal],
  )

  const runProjectScript = useCallback(
    async (
      projectId: string,
      scriptId: string,
      options?: {
        sessionId?: string | undefined
        target?: 'session_workspace' | 'main_directory'
        expectedUpdatedAt?: string | undefined
      },
    ): Promise<{ ok: true; value: ProjectScriptRunResult } | { ok: false; message: string }> => {
      if (typeof window.pact?.runProjectScript !== 'function') {
        return { ok: false, message: '' }
      }
      const opNavEpoch = bumpProjectNavEpoch(projectId)
      const startScopeKey = scopeKeyRef.current
      setBusyByProject((prev) => ({ ...prev, [projectId]: true }))
      setErrorByProject((prev) => ({ ...prev, [projectId]: undefined }))
      try {
        const result = await window.pact.runProjectScript({
          projectId,
          scriptId,
          ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
          ...(options?.target ? { target: options.target } : {}),
          ...(options?.expectedUpdatedAt ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
        })
        if (scopeKeyRef.current !== startScopeKey) {
          return { ok: false, message: '' }
        }
        if (!result.ok) {
          if (remoteModeRef.current && result.error.code === 'PERMISSION_DENIED') {
            onPermissionDeniedRef.current?.('control')
          }
          setErrorByProject((prev) => ({ ...prev, [projectId]: result.error.message }))
          return { ok: false, message: result.error.message }
        }
        const { script, terminal } = result.value
        loadedProjectsRef.current.add(projectId)
        updateCachedTerminalSummary(terminal)
        setTerminalsByProject((prev) => {
          const list = prev[projectId] ?? []
          const next = list.some((t) => t.id === terminal.id)
            ? list.map((t) => (t.id === terminal.id ? terminal : t))
            : [...list, terminal].toSorted((a, b) => a.index - b.index)
          return { ...prev, [projectId]: next }
        })
        clearOutputSettleTimer(terminal.id)
        const runId = crypto.randomUUID()
        const initialPhase: TerminalScriptRunInfo['phase'] = terminal.hasActiveChild
          ? 'observed_running'
          : terminal.state === 'exited'
            ? 'settled'
            : 'dispatched'
        setScriptRunsByTerminal((prev) => ({
          ...prev,
          [terminal.id]: {
            runId,
            scriptId: script.id,
            scriptName: script.name,
            command: script.command,
            startedAtMs: Date.now(),
            dispatchedSeq: terminal.seq,
            phase: initialPhase,
          },
        }))
        if (
          initialPhase === 'dispatched' &&
          (latestOutputSeqByTerminalRef.current.get(terminal.id) ?? 0) > terminal.seq
        ) {
          scheduleOutputSettle(terminal.id, runId)
        }
        if ((navEpochByProjectRef.current[projectId] ?? 0) === opNavEpoch) {
          setUiByProject((prev) => {
            const cur = prev[projectId] ?? DEFAULT_UI_STATE
            return {
              ...prev,
              [projectId]: { ...cur, open: true, activeTerminalId: terminal.id },
            }
          })
        }
        return { ok: true, value: result.value }
      } catch (error) {
        if (scopeKeyRef.current !== startScopeKey) {
          return { ok: false, message: '' }
        }
        const message = error instanceof Error ? error.message : ''
        if (message) setErrorByProject((prev) => ({ ...prev, [projectId]: message }))
        return { ok: false, message }
      } finally {
        if (scopeKeyRef.current === startScopeKey) {
          setBusyByProject((prev) => ({ ...prev, [projectId]: false }))
        }
      }
    },
    [bumpProjectNavEpoch, clearOutputSettleTimer, scheduleOutputSettle],
  )

  const openProjectTerminal = useCallback(
    async (projectId: string, options?: { sessionId?: string | undefined }): Promise<void> => {
      const opNavEpoch = bumpProjectNavEpoch(projectId)
      const startScopeKey = scopeKeyRef.current
      const listOutcome =
        !remoteModeRef.current && loadedProjectsRef.current.has(projectId)
          ? { status: 'ok' as const, terminals: terminalsRef.current[projectId] ?? [] }
          : await loadProjectList(projectId)
      if (
        scopeKeyRef.current !== startScopeKey ||
        listOutcome.status === 'aborted' ||
        (navEpochByProjectRef.current[projectId] ?? 0) !== opNavEpoch
      ) {
        return
      }
      const currentList = listOutcome.terminals

      setUiByProject((prev) => {
        const cur = prev[projectId] ?? DEFAULT_UI_STATE
        return {
          ...prev,
          [projectId]: {
            ...cur,
            open: true,
            activeTerminalId:
              cur.activeTerminalId && currentList.some((item) => item.id === cur.activeTerminalId)
                ? cur.activeTerminalId
                : currentList[0]?.id,
          },
        }
      })

      if (listOutcome.status === 'ok' && currentList.length === 0 && !readOnlyRef.current) {
        await createTabInternal(projectId, { ...options, navEpoch: opNavEpoch })
      }
    },
    [bumpProjectNavEpoch, createTabInternal, loadProjectList],
  )

  const collapseProjectTerminal = useCallback(
    (projectId: string): void => {
      bumpProjectNavEpoch(projectId)
      setPendingClose((curr) => {
        if (!curr) return curr
        const belongs = (terminalsRef.current[projectId] ?? []).some(
          (t) => t.id === curr.terminalId,
        )
        return belongs ? undefined : curr
      })
      setUiByProject((prev) => {
        const cur = prev[projectId] ?? DEFAULT_UI_STATE
        return { ...prev, [projectId]: { ...cur, open: false, maximized: false } }
      })
    },
    [bumpProjectNavEpoch],
  )

  const toggleProjectTerminal = useCallback(
    async (projectId: string, options?: { sessionId?: string | undefined }): Promise<void> => {
      const cur = uiRef.current[projectId] ?? DEFAULT_UI_STATE
      if (cur.open) {
        collapseProjectTerminal(projectId)
        onRestoreFocusAfterClose?.(projectId)
      } else {
        await openProjectTerminal(projectId, options)
      }
    },
    [collapseProjectTerminal, onRestoreFocusAfterClose, openProjectTerminal],
  )

  const setProjectMaximized = useCallback(
    (projectId: string, maximized: boolean): void => {
      bumpProjectNavEpoch(projectId)
      setUiByProject((prev) => {
        const cur = prev[projectId] ?? DEFAULT_UI_STATE
        return { ...prev, [projectId]: { ...cur, open: true, maximized } }
      })
    },
    [bumpProjectNavEpoch],
  )

  const unmaximizeIfCurrent = useCallback(
    (projectId: string, expectedNavEpoch: number): boolean => {
      if ((navEpochByProjectRef.current[projectId] ?? 0) !== expectedNavEpoch) return false
      const cur = uiRef.current[projectId]
      if (!cur?.open || !cur.maximized) return false
      setUiByProject((prev) => {
        const live = prev[projectId]
        if (!live?.open || !live.maximized) return prev
        return { ...prev, [projectId]: { ...live, maximized: false } }
      })
      return true
    },
    [],
  )

  const setProjectHeight = useCallback((projectId: string, height: number): void => {
    setUiByProject((prev) => {
      const cur = prev[projectId] ?? DEFAULT_UI_STATE
      return { ...prev, [projectId]: { ...cur, height } }
    })
  }, [])

  const selectTerminalTab = useCallback(
    (projectId: string, terminalId: string): void => {
      bumpProjectNavEpoch(projectId)
      setPendingClose(undefined)
      setUiByProject((prev) => {
        const cur = prev[projectId] ?? DEFAULT_UI_STATE
        return { ...prev, [projectId]: { ...cur, activeTerminalId: terminalId } }
      })
    },
    [bumpProjectNavEpoch],
  )

  const setTerminalInputError = useCallback(
    (terminalId: string, message: string | undefined): void => {
      setInputErrorByTerminal((prev) => {
        if (prev[terminalId] === message) return prev
        if (message === undefined) {
          const copy = { ...prev }
          delete copy[terminalId]
          return copy
        }
        return { ...prev, [terminalId]: message }
      })
    },
    [],
  )

  const clearTerminalScriptRun = useCallback(
    (terminalId: string): void => {
      clearOutputSettleTimer(terminalId)
      setScriptRunsByTerminal((prev) => {
        if (!(terminalId in prev)) return prev
        const copy = { ...prev }
        delete copy[terminalId]
        return copy
      })
    },
    [clearOutputSettleTimer],
  )

  const claimControl = useCallback(
    async (projectId: string, terminalId: string): Promise<boolean> => {
      if (typeof window.pact?.claimTerminalControl !== 'function') return false
      const startScope = scopeKeyRef.current
      setClaimingTerminalId(terminalId)
      setErrorByProject((prev) => ({ ...prev, [projectId]: undefined }))
      try {
        const result = await window.pact.claimTerminalControl({ terminalId })
        if (scopeKeyRef.current !== startScope) return false
        if (!result.ok) {
          if (remoteModeRef.current && result.error.code === 'PERMISSION_DENIED') {
            onPermissionDeniedRef.current?.('control')
          }
          setErrorByProject((prev) => ({ ...prev, [projectId]: result.error.message }))
          return false
        }
        const updated = result.value.terminal
        updateCachedTerminalSummary(updated)
        setTerminalsByProject((prev) => {
          const list = prev[projectId]
          if (!list) return prev
          const idx = list.findIndex((item) => item.id === updated.id)
          if (idx < 0) return prev
          const next = [...list.slice(0, idx), updated, ...list.slice(idx + 1)]
          return { ...prev, [projectId]: next }
        })
        setInputErrorByTerminal((prev) => {
          if (!(terminalId in prev)) return prev
          const copy = { ...prev }
          delete copy[terminalId]
          return copy
        })
        if (result.value.claimed) {
          fitAndResizeTerminalView(terminalId)
          focusTerminalView(terminalId)
        }
        return result.value.claimed
      } finally {
        setClaimingTerminalId((curr) => (curr === terminalId ? undefined : curr))
      }
    },
    [],
  )

  const performClose = useCallback(
    async (projectId: string, terminalId: string, force: boolean): Promise<void> => {
      if (typeof window.pact?.closeTerminal !== 'function') return
      if (readOnlyRef.current) {
        setPendingClose(undefined)
        return
      }
      bumpProjectNavEpoch(projectId)
      const startScopeKey = scopeKeyRef.current
      const startControlEpoch = controlAuthEpochRef.current
      const summary = (terminalsRef.current[projectId] ?? []).find((t) => t.id === terminalId)
      const result = await window.pact.closeTerminal({ terminalId, force })
      if (scopeKeyRef.current !== startScopeKey) return
      if (!result.ok) {
        if (remoteModeRef.current && result.error.code === 'PERMISSION_DENIED') {
          onPermissionDeniedRef.current?.('control')
        }
        setErrorByProject((prev) => ({ ...prev, [projectId]: result.error.message }))
        return
      }
      if (result.value.confirmationRequired) {
        if (controlAuthEpochRef.current !== startControlEpoch || readOnlyRef.current) {
          return
        }
        setPendingClose({
          terminalId,
          title: summary?.title ?? 'Terminal',
          ...(summary?.defaultTitleIndex ? { defaultTitleIndex: summary.defaultTitleIndex } : {}),
          foregroundCommand: result.value.foregroundCommand ?? summary?.foregroundCommand,
        })
        return
      }
      cleanupRemovedTerminals([terminalId])
      const list = terminalsRef.current[projectId] ?? []
      const remaining = list.filter((t) => t.id !== terminalId)
      setTerminalsByProject((prev) => ({ ...prev, [projectId]: remaining }))
      setUiByProject((prev) => {
        const cur = prev[projectId] ?? DEFAULT_UI_STATE
        const nextActive =
          cur.activeTerminalId && remaining.some((t) => t.id === cur.activeTerminalId)
            ? cur.activeTerminalId
            : remaining[0]?.id
        const shouldCollapse = remaining.length === 0
        return {
          ...prev,
          [projectId]: {
            ...cur,
            activeTerminalId: nextActive,
            ...(shouldCollapse ? { open: false, maximized: false } : {}),
          },
        }
      })
      if (remaining.length === 0) {
        onRestoreFocusAfterClose?.(projectId)
      }
    },
    [bumpProjectNavEpoch, cleanupRemovedTerminals, onRestoreFocusAfterClose],
  )

  const requestCloseTab = useCallback(
    async (projectId: string, terminalId: string): Promise<void> => {
      await performClose(projectId, terminalId, false)
    },
    [performClose],
  )

  const confirmPendingClose = useCallback(async (): Promise<void> => {
    if (!pendingClose) return
    const target = pendingClose
    const ownerProject = Object.entries(terminalsRef.current).find(([, list]) =>
      list.some((item) => item.id === target.terminalId),
    )?.[0]
    if (!ownerProject) {
      setPendingClose(undefined)
      return
    }
    await performClose(ownerProject, target.terminalId, true)
  }, [pendingClose, performClose])

  const cancelPendingClose = useCallback((): void => {
    setPendingClose(undefined)
  }, [])

  const updateRemoteTerminalSummary = useCallback(
    (summary: TerminalSummary): void => {
      advanceScriptRunForSummary(summary)
      setTerminalsByProject((prev) => {
        const list = prev[summary.projectId]
        if (!list) return prev
        const idx = list.findIndex((item) => item.id === summary.id)
        if (idx < 0) return prev
        const current = list[idx]!
        if (
          current.state === summary.state &&
          current.exitCode === summary.exitCode &&
          current.hasActiveChild === summary.hasActiveChild &&
          current.foregroundCommand === summary.foregroundCommand &&
          current.cols === summary.cols &&
          current.rows === summary.rows &&
          current.title === summary.title &&
          current.inputEpoch === summary.inputEpoch &&
          current.seq === summary.seq &&
          current.controlRole === summary.controlRole &&
          current.remoteControlled === summary.remoteControlled
        ) {
          return prev
        }
        const next = [...list.slice(0, idx), summary, ...list.slice(idx + 1)]
        return { ...prev, [summary.projectId]: next }
      })
    },
    [advanceScriptRunForSummary],
  )

  const disposeProject = useCallback(
    (projectId: string): void => {
      disposeProjectTerminalViews(projectId)
      if (
        !remoteModeRef.current &&
        typeof window.pact?.releaseProjectTerminalViews === 'function'
      ) {
        void window.pact.releaseProjectTerminalViews({ projectId }).catch(() => undefined)
      }
      loadedProjectsRef.current.delete(projectId)
      const disposedIds = new Set((terminalsRef.current[projectId] ?? []).map((t) => t.id))
      if (disposedIds.size > 0) {
        for (const id of disposedIds) {
          clearOutputSettleTimer(id)
          latestOutputSeqByTerminalRef.current.delete(id)
        }
        setScriptRunsByTerminal((prev) => {
          let changed = false
          const copy = { ...prev }
          for (const id of disposedIds) {
            if (id in copy) {
              delete copy[id]
              changed = true
            }
          }
          return changed ? copy : prev
        })
      }
      setTerminalsByProject((prev) => {
        if (!(projectId in prev)) return prev
        const copy = { ...prev }
        delete copy[projectId]
        return copy
      })
      setUiByProject((prev) => {
        if (!(projectId in prev)) return prev
        const copy = { ...prev }
        delete copy[projectId]
        return copy
      })
    },
    [clearOutputSettleTimer],
  )

  return {
    terminalsByProject,
    uiByProject,
    busyByProject,
    errorByProject,
    inputErrorByTerminal,
    scriptRunsByTerminal,
    pendingClose,
    claimingTerminalId,
    openProjectTerminal,
    toggleProjectTerminal,
    collapseProjectTerminal,
    setProjectMaximized,
    setProjectHeight,
    selectTerminalTab,
    createTab,
    runProjectScript,
    claimControl,
    requestCloseTab,
    confirmPendingClose,
    cancelPendingClose,
    setTerminalInputError,
    clearTerminalScriptRun,
    updateRemoteTerminalSummary,
    getProjectNavEpoch,
    unmaximizeIfCurrent,
    disposeProject,
  }
}
