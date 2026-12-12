import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type {
  ProjectScriptRunResult,
  TerminalOutputEvent,
  TerminalStateEvent,
  TerminalSummary,
} from '@pact/contracts'

import {
  disposeProjectTerminalViews,
  disposeTerminalView,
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

export interface WorkspaceTerminalsState {
  terminalsByProject: Record<string, TerminalSummary[]>
  uiByProject: Record<string, ProjectTerminalUiState>
  busyByProject: Record<string, boolean>
  errorByProject: Record<string, string | undefined>
  inputErrorByTerminal: Record<string, string | undefined>
  scriptRunsByTerminal: Record<string, TerminalScriptRunInfo>
  pendingClose?: PendingCloseConfirmation | undefined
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
    },
  ): Promise<{ ok: true; value: ProjectScriptRunResult } | { ok: false; message: string }>
  requestCloseTab(projectId: string, terminalId: string): Promise<void>
  confirmPendingClose(): Promise<void>
  cancelPendingClose(): void
  setTerminalInputError(terminalId: string, message: string | undefined): void
  clearTerminalScriptRun(terminalId: string): void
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
): WorkspaceTerminalsState {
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

  const refreshProjectList = useCallback(async (projectId: string): Promise<TerminalSummary[]> => {
    if (typeof window.pact?.listTerminals !== 'function') {
      return terminalsRef.current[projectId] ?? []
    }
    const result = await window.pact.listTerminals({ projectId })
    if (!result.ok) return terminalsRef.current[projectId] ?? []
    loadedProjectsRef.current.add(projectId)
    const { terminals, activeTerminalId } = result.value
    for (const summary of terminals) {
      updateCachedTerminalSummary(summary)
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
    return terminals
  }, [])

  // On Project switch, dispose ONLY Renderer terminal views of the previous Project while Utility keeps shells alive.
  useEffect(() => {
    const prevProjectId = prevProjectIdRef.current
    if (prevProjectId && prevProjectId !== activeProjectId) {
      disposeProjectTerminalViews(prevProjectId)
      if (typeof window.pact?.releaseProjectTerminalViews === 'function') {
        void window.pact
          .releaseProjectTerminalViews({ projectId: prevProjectId })
          .catch(() => undefined)
      }
    }
    prevProjectIdRef.current = activeProjectId
    if (activeProjectId && !loadedProjectsRef.current.has(activeProjectId)) {
      void refreshProjectList(activeProjectId)
    }
  }, [activeProjectId, refreshProjectList])

  useEffect(() => {
    if (typeof window.pact?.onTerminalState !== 'function') return undefined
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
        return
      }

      clearOutputSettleTimer(event.terminalId)
      latestOutputSeqByTerminalRef.current.delete(event.terminalId)
      disposeTerminalView(event.terminalId)
      setInputErrorByTerminal((prev) => {
        if (!(event.terminalId in prev)) return prev
        const copy = { ...prev }
        delete copy[event.terminalId]
        return copy
      })
      setScriptRunsByTerminal((prev) => {
        if (!(event.terminalId in prev)) return prev
        const copy = { ...prev }
        delete copy[event.terminalId]
        return copy
      })
      setPendingClose((curr) => (curr?.terminalId === event.terminalId ? undefined : curr))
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
  }, [clearOutputSettleTimer])

  useEffect(() => {
    if (typeof window.pact?.onTerminalOutput !== 'function') return undefined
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
  }, [scheduleOutputSettle])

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
        if (!result.ok) {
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
        creatingProjectsRef.current.delete(projectId)
        setBusyByProject((prev) => ({ ...prev, [projectId]: false }))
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
      },
    ): Promise<{ ok: true; value: ProjectScriptRunResult } | { ok: false; message: string }> => {
      if (typeof window.pact?.runProjectScript !== 'function') {
        return { ok: false, message: '' }
      }
      const opNavEpoch = bumpProjectNavEpoch(projectId)
      setBusyByProject((prev) => ({ ...prev, [projectId]: true }))
      setErrorByProject((prev) => ({ ...prev, [projectId]: undefined }))
      try {
        const result = await window.pact.runProjectScript({
          projectId,
          scriptId,
          ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
          ...(options?.target ? { target: options.target } : {}),
        })
        if (!result.ok) {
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
        const message = error instanceof Error ? error.message : ''
        if (message) setErrorByProject((prev) => ({ ...prev, [projectId]: message }))
        return { ok: false, message }
      } finally {
        setBusyByProject((prev) => ({ ...prev, [projectId]: false }))
      }
    },
    [bumpProjectNavEpoch, clearOutputSettleTimer, scheduleOutputSettle],
  )

  const openProjectTerminal = useCallback(
    async (projectId: string, options?: { sessionId?: string | undefined }): Promise<void> => {
      const opNavEpoch = bumpProjectNavEpoch(projectId)
      const currentList = loadedProjectsRef.current.has(projectId)
        ? (terminalsRef.current[projectId] ?? [])
        : await refreshProjectList(projectId)
      if ((navEpochByProjectRef.current[projectId] ?? 0) !== opNavEpoch) return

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

      if (currentList.length === 0) {
        await createTabInternal(projectId, { ...options, navEpoch: opNavEpoch })
      }
    },
    [bumpProjectNavEpoch, createTabInternal, refreshProjectList],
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

  const performClose = useCallback(
    async (projectId: string, terminalId: string, force: boolean): Promise<void> => {
      if (typeof window.pact?.closeTerminal !== 'function') return
      bumpProjectNavEpoch(projectId)
      const summary = (terminalsRef.current[projectId] ?? []).find((t) => t.id === terminalId)
      const result = await window.pact.closeTerminal({ terminalId, force })
      if (!result.ok) {
        setErrorByProject((prev) => ({ ...prev, [projectId]: result.error.message }))
        return
      }
      if (result.value.confirmationRequired) {
        setPendingClose({
          terminalId,
          title: summary?.title ?? 'Terminal',
          ...(summary?.defaultTitleIndex ? { defaultTitleIndex: summary.defaultTitleIndex } : {}),
          foregroundCommand: result.value.foregroundCommand ?? summary?.foregroundCommand,
        })
        return
      }
      setPendingClose((curr) => (curr?.terminalId === terminalId ? undefined : curr))
      clearOutputSettleTimer(terminalId)
      latestOutputSeqByTerminalRef.current.delete(terminalId)
      disposeTerminalView(terminalId)
      setInputErrorByTerminal((prev) => {
        if (!(terminalId in prev)) return prev
        const copy = { ...prev }
        delete copy[terminalId]
        return copy
      })
      setScriptRunsByTerminal((prev) => {
        if (!(terminalId in prev)) return prev
        const copy = { ...prev }
        delete copy[terminalId]
        return copy
      })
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
    [bumpProjectNavEpoch, clearOutputSettleTimer, onRestoreFocusAfterClose],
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

  const disposeProject = useCallback(
    (projectId: string): void => {
      disposeProjectTerminalViews(projectId)
      if (typeof window.pact?.releaseProjectTerminalViews === 'function') {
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
    openProjectTerminal,
    toggleProjectTerminal,
    collapseProjectTerminal,
    setProjectMaximized,
    setProjectHeight,
    selectTerminalTab,
    createTab,
    runProjectScript,
    requestCloseTab,
    confirmPendingClose,
    cancelPendingClose,
    setTerminalInputError,
    clearTerminalScriptRun,
    getProjectNavEpoch,
    unmaximizeIfCurrent,
    disposeProject,
  }
}
