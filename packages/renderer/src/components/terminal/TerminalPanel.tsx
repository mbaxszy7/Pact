import {
  ChevronDown,
  Folder,
  GitBranch,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Plus,
  SquareTerminal,
  Wrench,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  MAX_TERMINALS_PER_PROJECT,
  type ProjectScript,
  type TerminalSummary,
} from '@pact/contracts'

import {
  appendShortcutToTooltip,
  useKeybinding,
  useShortcutLabel,
} from '../../app/keybindings/KeybindingsProvider'
import { useI18n } from '../../i18n/LocaleProvider'
import { hidePopoverSafely } from '../conversation/conversation-view-helpers'
import { ScrollArea } from '../ui/ScrollArea'
import { ProjectScriptsSplitButton } from './ProjectScriptsControl'
import {
  attachTerminalViewToSlot,
  clearCachedTerminalView,
  detachTerminalView,
  fitAndResizeTerminalView,
  focusTerminalView,
} from './terminal-view-cache'
import {
  clampTerminalHeight,
  DEFAULT_TERMINAL_HEIGHT,
  MIN_TERMINAL_HEIGHT,
  TERMINAL_SEPARATOR_GAP,
  type PendingCloseConfirmation,
  type ProjectTerminalUiState,
  type TerminalScriptRunInfo,
} from './useWorkspaceTerminals'

interface TerminalPanelProps {
  projectId: string
  active: boolean
  platform?: string | undefined
  workspaceContainerRef: React.RefObject<HTMLDivElement | null>
  terminals: TerminalSummary[]
  uiState: ProjectTerminalUiState
  busy: boolean
  error?: string | undefined
  inputError?: string | undefined
  pendingClose?: PendingCloseConfirmation | undefined
  onSelectTab: (terminalId: string) => void
  onCreateTab: () => void
  onCreateMainTab?: (() => void) | undefined
  activeWorktreeBranch?: string | undefined
  onRequestCloseTab: (terminalId: string) => void
  onConfirmCloseTab: () => void
  onCancelCloseTab: () => void
  onToggleMaximize: () => void
  onCollapse: () => void
  onHeightChange: (height: number) => void
  onInputError: (terminalId: string, message: string | undefined) => void
  onManualInput?: ((terminalId: string) => void) | undefined
  nativePresentationSuspended?: boolean | undefined
  scripts?: readonly ProjectScript[] | undefined
  primaryScript?: ProjectScript | undefined
  runningScriptId?: string | undefined
  onRunScript?: ((script: ProjectScript) => void) | undefined
  onOpenManageScripts?: (() => void) | undefined
  activeScriptRun?: TerminalScriptRunInfo | undefined
  onFixError?: ((terminal: TerminalSummary, scriptRun?: TerminalScriptRunInfo) => void) | undefined
  onAttachContext?: ((terminal: TerminalSummary) => void) | undefined
  fixingError?: boolean | undefined
  readOnly?: boolean | undefined
  remoteScopeKey?: string | undefined
  onRemoteSummaryUpdated?: ((summary: TerminalSummary) => void) | undefined
  onRemotePermissionDenied?: ((source?: 'view' | 'control') => void) | undefined
  onTakeOverControl?: ((terminalId: string) => void) | undefined
  takingOverControl?: boolean | undefined
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function resolveTerminalTitle(
  tab: Pick<TerminalSummary, 'title' | 'defaultTitleIndex'>,
  t: I18nRuntime['t'],
): string {
  return tab.defaultTitleIndex
    ? t('placeholder.terminal', { index: String(tab.defaultTitleIndex) })
    : tab.title
}

function statusAriaLabel(terminal: TerminalSummary, t: I18nRuntime['t']): string {
  if (terminal.state === 'starting') return t('terminal.status.starting')
  if (terminal.state === 'closing') return t('terminal.status.closing')
  if (terminal.state === 'unconfirmed') return t('terminal.status.unconfirmed')
  if (terminal.state === 'error') return t('terminal.status.error')
  if (terminal.state === 'exited') {
    return terminal.exitCode !== null && terminal.exitCode !== undefined
      ? t('terminal.status.exited_code', { code: terminal.exitCode })
      : t('terminal.status.exited')
  }
  return terminal.hasActiveChild
    ? t('terminal.status.running', {
        command: terminal.foregroundCommand ?? t('terminal.status.command_fallback'),
      })
    : t('terminal.status.ready')
}

function statusDotClass(terminal: TerminalSummary): string {
  if (terminal.state === 'error' || terminal.state === 'unconfirmed') return 'bg-status-danger'
  if (terminal.state === 'closing') return 'bg-status-warning'
  if (terminal.state === 'exited') {
    return terminal.exitCode !== null && terminal.exitCode !== undefined && terminal.exitCode !== 0
      ? 'bg-status-danger'
      : 'bg-status-ready'
  }
  if (terminal.state === 'starting') return 'bg-status-info'
  return terminal.hasActiveChild ? 'bg-focus' : 'bg-status-ready'
}

let terminalLastExitDelivered = false
let terminalLastExitPromise: Promise<number | undefined> | undefined
let terminalLastExitResetEpoch = 0

export function resetTerminalLastExitNoticeForTests(): void {
  terminalLastExitResetEpoch += 1
  terminalLastExitDelivered = false
  terminalLastExitPromise = undefined
}

export function TerminalPanel({
  projectId,
  active,
  platform,
  workspaceContainerRef,
  terminals,
  uiState,
  busy,
  error,
  inputError,
  pendingClose,
  onSelectTab,
  onCreateTab,
  onCreateMainTab,
  activeWorktreeBranch,
  onRequestCloseTab,
  onConfirmCloseTab,
  onCancelCloseTab,
  onToggleMaximize,
  onCollapse,
  onHeightChange,
  onInputError,
  onManualInput,
  nativePresentationSuspended = false,
  scripts,
  primaryScript,
  runningScriptId,
  onRunScript,
  onOpenManageScripts,
  activeScriptRun,
  onFixError,
  onAttachContext,
  fixingError = false,
  readOnly = false,
  remoteScopeKey,
  onRemoteSummaryUpdated,
  onRemotePermissionDenied,
  onTakeOverControl,
  takingOverControl = false,
}: TerminalPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const panelRef = useRef<HTMLElement>(null)
  const sheetFrameRef = useRef<HTMLDivElement>(null)
  const slotRef = useRef<HTMLDivElement>(null)
  const cancelCloseBtnRef = useRef<HTMLButtonElement>(null)
  const createMenuRef = useRef<HTMLDivElement>(null)
  const createMenuId = `terminal-create-menu-${projectId}`
  const [dragging, setDragging] = useState(false)
  const [containerHeight, setContainerHeight] = useState(() =>
    Math.max(400, window.innerHeight - 60),
  )

  const visible = active && uiState.open
  const [keepMountedForCollapse, setKeepMountedForCollapse] = useState(false)
  const [prevVisibility, setPrevVisibility] = useState({ visible, active })
  if (prevVisibility.visible !== visible || prevVisibility.active !== active) {
    const shouldAnimateCollapse = prevVisibility.visible && !visible && active
    setPrevVisibility({ visible, active })
    setKeepMountedForCollapse(shouldAnimateCollapse)
  }
  const isShown = visible || keepMountedForCollapse

  const activeTerminal =
    terminals.find((item) => item.id === uiState.activeTerminalId) ?? terminals[0]
  const activeTerminalId = activeTerminal?.id
  const clampedHeight = clampTerminalHeight(
    uiState.height || DEFAULT_TERMINAL_HEIGHT,
    containerHeight,
  )

  const visibleRef = useRef(visible)
  const activeTerminalIdRef = useRef(activeTerminalId)
  const activeSummaryRef = useRef(activeTerminal)
  const clampedHeightRef = useRef(clampedHeight)
  const containerHeightRef = useRef(containerHeight)
  const onInputErrorRef = useRef(onInputError)
  const tRef = useRef(t)
  const onManualInputRef = useRef(onManualInput)
  const onRemoteSummaryUpdatedRef = useRef(onRemoteSummaryUpdated)
  const onRemotePermissionDeniedRef = useRef(onRemotePermissionDenied)
  const exitCleanupRef = useRef<(() => void) | null>(null)
  const prevSnapshotRef = useRef<{
    visible: boolean
    maximized: boolean
    rect: DOMRect | null
    sheetRect: DOMRect | null
  }>({
    visible: false,
    maximized: false,
    rect: null,
    sheetRect: null,
  })
  const resizeRafRef = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    visibleRef.current = visible
    activeTerminalIdRef.current = activeTerminalId
    activeSummaryRef.current = activeTerminal
    clampedHeightRef.current = clampedHeight
    containerHeightRef.current = containerHeight
    onInputErrorRef.current = onInputError
    tRef.current = t
    onManualInputRef.current = onManualInput
    onRemoteSummaryUpdatedRef.current = onRemoteSummaryUpdated
    onRemotePermissionDeniedRef.current = onRemotePermissionDenied
  }, [
    visible,
    activeTerminalId,
    activeTerminal,
    clampedHeight,
    containerHeight,
    onInputError,
    t,
    onManualInput,
    onRemoteSummaryUpdated,
    onRemotePermissionDenied,
  ])

  useEffect(
    () => () => {
      exitCleanupRef.current?.()
      panelRef.current?.getAnimations?.().forEach((a) => a.cancel())
      sheetFrameRef.current?.getAnimations?.().forEach((a) => a.cancel())
    },
    [],
  )

  // Clear lingering fill:'forwards' collapse animations ONLY after React commits hidden={true},
  // preventing a 1-frame post-fade flash before the hidden attribute takes effect.
  useLayoutEffect(() => {
    if (isShown) return
    panelRef.current?.getAnimations?.().forEach((a) => a.cancel())
    sheetFrameRef.current?.getAnimations?.().forEach((a) => a.cancel())
    panelRef.current?.setAttribute('data-animating', 'false')
  }, [isShown])

  const popoversSuspended = !visible || nativePresentationSuspended
  useEffect(() => {
    if (popoversSuspended) hidePopoverSafely(createMenuRef.current)
  }, [popoversSuspended])

  // Attach cached xterm view DOM cleanly into slot and subscribe ONLY while visible + active.
  useLayoutEffect(() => {
    const summary = activeSummaryRef.current
    if (!visible || !activeTerminalId || !summary) return undefined
    attachTerminalViewToSlot(
      summary,
      slotRef.current,
      platform,
      {
        onInputReady: () => {
          if (visibleRef.current && activeTerminalIdRef.current === activeTerminalId) {
            onInputErrorRef.current(activeTerminalId, undefined)
            const live = activeSummaryRef.current
            const interactiveHere = remoteScopeKey
              ? !readOnly && live?.controlRole === 'controller'
              : !live?.remoteControlled
            if (interactiveHere) {
              fitAndResizeTerminalView(activeTerminalId)
              focusTerminalView(activeTerminalId)
            }
          }
        },
        onInputError: (notice) => {
          if (!notice) {
            onInputErrorRef.current(activeTerminalId, undefined)
            return
          }
          const message =
            notice.kind === 'message'
              ? notice.message
              : notice.code === 'buffer_limit'
                ? tRef.current('terminal.input_error.buffer_limit')
                : notice.code === 'epoch_changed'
                  ? tRef.current('terminal.input_error.epoch_changed')
                  : tRef.current('terminal.input_error.unavailable')
          onInputErrorRef.current(activeTerminalId, message)
        },
        onManualInput: () => {
          onManualInputRef.current?.(activeTerminalId)
        },
        onRemoteSummaryUpdated: (updated) => {
          onRemoteSummaryUpdatedRef.current?.(updated)
        },
        onRemotePermissionDenied: (source) => {
          onRemotePermissionDeniedRef.current?.(source)
        },
      },
      remoteScopeKey ? { scopeKey: remoteScopeKey, readOnly } : undefined,
    )
    return () => {
      detachTerminalView(activeTerminalId)
    }
  }, [visible, activeTerminalId, platform, readOnly, remoteScopeKey])

  // Fit and focus when the active terminal changes while the panel is already visible.
  useLayoutEffect(() => {
    if (!visible || !activeTerminalId) return
    fitAndResizeTerminalView(activeTerminalId)
    focusTerminalView(activeTerminalId)
  }, [visible, activeTerminalId])

  // Smooth height + opacity Open/Collapse and FLIP maximize transitions with zero post-fade flash.
  useLayoutEffect(() => {
    const el = panelRef.current
    const sheetEl = sheetFrameRef.current
    const prev = prevSnapshotRef.current
    const reduced = prefersReducedMotion()

    const clearCollapseKeepMounted = (): void => {
      queueMicrotask(() => {
        if (!visibleRef.current && !exitCleanupRef.current) {
          setKeepMountedForCollapse(false)
        }
      })
    }

    if (!el) {
      exitCleanupRef.current?.()
      prevSnapshotRef.current = {
        visible: false,
        maximized: uiState.maximized,
        rect: null,
        sheetRect: null,
      }
      if (!visible) {
        clearCollapseKeepMounted()
      }
      return undefined
    }

    if (!active) {
      exitCleanupRef.current?.()
      el.getAnimations?.().forEach((a) => a.cancel())
      sheetEl?.getAnimations?.().forEach((a) => a.cancel())
      el.setAttribute('data-animating', 'false')
      prevSnapshotRef.current = {
        visible: false,
        maximized: uiState.maximized,
        rect: null,
        sheetRect: null,
      }
      return undefined
    }

    if (!visible) {
      const closedNow = prev.visible
      if (closedNow) {
        exitCleanupRef.current?.()
        const liveHeight = Math.round(el.getBoundingClientRect().height)
        const fallbackHeight = Math.round(
          prev.rect?.height ??
            (prev.maximized
              ? containerHeightRef.current
              : clampedHeightRef.current + TERMINAL_SEPARATOR_GAP),
        )
        const startHeight = Math.max(0, liveHeight > 0 ? liveHeight : fallbackHeight)
        const liveSheetHeight = Math.round(sheetEl?.getBoundingClientRect().height ?? 0)
        const fallbackSheetHeight = Math.round(
          prev.sheetRect?.height ??
            (prev.maximized ? startHeight : Math.max(0, startHeight - TERMINAL_SEPARATOR_GAP)),
        )
        const innerStartHeight = Math.max(
          0,
          liveSheetHeight > 0 ? liveSheetHeight : fallbackSheetHeight,
        )
        prevSnapshotRef.current = {
          visible: false,
          maximized: uiState.maximized,
          rect: null,
          sheetRect: null,
        }
        el.getAnimations?.().forEach((a) => a.cancel())
        sheetEl?.getAnimations?.().forEach((a) => a.cancel())
        if (typeof el.animate !== 'function' || startHeight <= 0) {
          el.setAttribute('data-animating', 'false')
          clearCollapseKeepMounted()
          return undefined
        }

        const duration = reduced ? 100 : 220
        el.setAttribute('data-animating', 'true')
        const sheetAnim =
          sheetEl && innerStartHeight > 0 && typeof sheetEl.animate === 'function'
            ? sheetEl.animate(
                [
                  { height: `${innerStartHeight}px`, flex: '0 0 auto' },
                  { height: `${innerStartHeight}px`, flex: '0 0 auto' },
                ],
                { duration, fill: 'forwards' },
              )
            : undefined
        const exitAnim = el.animate(
          reduced
            ? [{ opacity: 1 }, { opacity: 0 }]
            : [
                { height: `${startHeight}px`, opacity: 1 },
                { height: '0px', opacity: 0 },
              ],
          {
            duration,
            easing: reduced ? 'ease-in' : 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'forwards',
          },
        )
        let finished = false
        let fallbackTimer: number | undefined
        const cleanupListeners = (): void => {
          if (fallbackTimer !== undefined) {
            window.clearTimeout(fallbackTimer)
            fallbackTimer = undefined
          }
          exitAnim.removeEventListener('finish', finishCollapse)
          exitAnim.removeEventListener('cancel', finishCollapse)
        }
        const finishCollapse = (): void => {
          if (finished) return
          finished = true
          cleanupListeners()
          if (exitCleanupRef.current === cancelCollapse) {
            exitCleanupRef.current = null
          }
          if (!visibleRef.current) {
            // Keep fill:'forwards' holding height:0/opacity:0 until React commits hidden={true};
            // the [isShown] layout effect cancels the finished animation right after hidden commits.
            setKeepMountedForCollapse(false)
          } else {
            exitAnim.cancel()
            sheetAnim?.cancel()
            panelRef.current?.setAttribute('data-animating', 'false')
          }
        }
        const cancelCollapse = (): void => {
          if (finished) return
          finished = true
          cleanupListeners()
          if (exitCleanupRef.current === cancelCollapse) {
            exitCleanupRef.current = null
          }
          exitAnim.cancel()
          sheetAnim?.cancel()
        }
        exitCleanupRef.current = cancelCollapse
        exitAnim.addEventListener('finish', finishCollapse, { once: true })
        exitAnim.addEventListener('cancel', finishCollapse, { once: true })
        fallbackTimer = window.setTimeout(finishCollapse, duration + 60)
        return undefined
      }

      if (!exitCleanupRef.current) {
        el.getAnimations?.().forEach((a) => a.cancel())
        sheetEl?.getAnimations?.().forEach((a) => a.cancel())
        el.setAttribute('data-animating', 'false')
        clearCollapseKeepMounted()
      }
      prevSnapshotRef.current = {
        visible: false,
        maximized: uiState.maximized,
        rect: null,
        sheetRect: null,
      }
      return undefined
    }

    const fromHeight = el.hidden ? 0 : Math.round(el.getBoundingClientRect().height)
    const fromOpacity = el.hidden ? 0 : Number.parseFloat(getComputedStyle(el).opacity || '0')
    exitCleanupRef.current?.()

    const openedNow = !prev.visible
    const flippedLayout = prev.visible && prev.maximized !== uiState.maximized && prev.rect

    // Commit visible state synchronously so an immediate collapse during the open animation
    // always transitions through the collapse branch instead of stranding keepMountedForCollapse.
    prevSnapshotRef.current = {
      visible: true,
      maximized: uiState.maximized,
      rect: prev.rect,
      sheetRect: prev.sheetRect,
    }

    let anim: Animation | undefined
    let animDuration = 0
    if (openedNow) {
      const resolvedContainerHeight =
        workspaceContainerRef.current?.clientHeight || containerHeightRef.current
      const targetHeight = uiState.maximized
        ? resolvedContainerHeight
        : clampedHeightRef.current + TERMINAL_SEPARATOR_GAP
      const targetSheetHeight = uiState.maximized
        ? resolvedContainerHeight
        : clampedHeightRef.current

      el.getAnimations?.().forEach((a) => a.cancel())
      sheetEl?.getAnimations?.().forEach((a) => a.cancel())
      if (typeof el.animate === 'function') {
        animDuration = reduced ? 100 : 220
        el.setAttribute('data-animating', 'true')
        if (sheetEl && targetSheetHeight > 0 && typeof sheetEl.animate === 'function') {
          sheetEl.animate(
            [
              { height: `${targetSheetHeight}px`, flex: '0 0 auto' },
              { height: `${targetSheetHeight}px`, flex: '0 0 auto' },
            ],
            { duration: animDuration },
          )
        }
        anim = el.animate(
          reduced
            ? [{ opacity: 0 }, { opacity: 1 }]
            : [
                { height: `${fromHeight}px`, opacity: fromHeight > 0 ? fromOpacity : 0 },
                { height: `${targetHeight}px`, opacity: 1 },
              ],
          {
            duration: animDuration,
            easing: reduced ? 'ease-out' : 'cubic-bezier(0.22, 1, 0.36, 1)',
          },
        )
      }
    } else if (flippedLayout && prev.rect && typeof (sheetEl ?? el).animate === 'function') {
      el.getAnimations?.().forEach((a) => a.cancel())
      sheetEl?.getAnimations?.().forEach((a) => a.cancel())
      const targetEl = sheetEl ?? el
      const prevFlipRect = prev.sheetRect ?? prev.rect
      const afterRect = targetEl.getBoundingClientRect()
      if (afterRect.height > 0 && prevFlipRect.height > 0) {
        const dy = prevFlipRect.top - afterRect.top
        const sy = Math.max(0.2, Math.min(4, prevFlipRect.height / afterRect.height))
        animDuration = reduced ? 100 : 240
        anim = targetEl.animate(
          reduced
            ? [{ opacity: 0.72 }, { opacity: 1 }]
            : [
                {
                  transformOrigin: 'top center',
                  transform: `translate3d(0, ${dy}px, 0) scaleY(${sy})`,
                },
                { transformOrigin: 'top center', transform: 'translate3d(0, 0, 0) scaleY(1)' },
              ],
          {
            duration: animDuration,
            easing: reduced ? 'ease-out' : 'cubic-bezier(0.22, 1, 0.36, 1)',
          },
        )
      }
    }

    let settled = false
    let settleTimer: number | undefined
    const commitFit = (): void => {
      if (settled) return
      settled = true
      if (settleTimer !== undefined) {
        window.clearTimeout(settleTimer)
        settleTimer = undefined
      }
      panelRef.current?.getAnimations?.().forEach((a) => a.cancel())
      sheetFrameRef.current?.getAnimations?.().forEach((a) => a.cancel())
      if (panelRef.current) {
        panelRef.current.setAttribute('data-animating', 'false')
      }
      if (visibleRef.current) {
        prevSnapshotRef.current = {
          visible: true,
          maximized: uiState.maximized,
          rect: panelRef.current?.getBoundingClientRect() ?? null,
          sheetRect: sheetFrameRef.current?.getBoundingClientRect() ?? null,
        }
        const liveTerminalId = activeTerminalIdRef.current
        if (liveTerminalId) {
          fitAndResizeTerminalView(liveTerminalId)
        }
      }
    }

    if (anim) {
      anim.addEventListener('finish', commitFit, { once: true })
      anim.addEventListener('cancel', commitFit, { once: true })
      settleTimer = window.setTimeout(commitFit, animDuration + 60)
    } else {
      commitFit()
    }
    return () => {
      if (settleTimer !== undefined) {
        window.clearTimeout(settleTimer)
        settleTimer = undefined
      }
      if (anim) {
        anim.removeEventListener('finish', commitFit)
        anim.removeEventListener('cancel', commitFit)
      }
    }
  }, [visible, active, uiState.maximized, workspaceContainerRef])

  // Track slot resize after separator drag or window resizing via rAF coalescing.
  useEffect(() => {
    const slot = slotRef.current
    if (!visible || !slot || !activeTerminalId) return undefined
    const scheduleFit = (): void => {
      if (resizeRafRef.current !== undefined) return
      resizeRafRef.current = window.requestAnimationFrame(() => {
        resizeRafRef.current = undefined
        if (panelRef.current?.getAttribute('data-animating') === 'true') return
        if (!readOnly) {
          fitAndResizeTerminalView(activeTerminalId)
        }
        if (panelRef.current) {
          prevSnapshotRef.current.rect = panelRef.current.getBoundingClientRect()
          prevSnapshotRef.current.sheetRect = sheetFrameRef.current?.getBoundingClientRect() ?? null
        }
      })
    }
    const observer = new ResizeObserver(scheduleFit)
    observer.observe(slot)
    return () => {
      observer.disconnect()
      if (resizeRafRef.current !== undefined) {
        window.cancelAnimationFrame(resizeRafRef.current)
        resizeRafRef.current = undefined
      }
    }
  }, [visible, activeTerminalId, readOnly])

  // Track container dimensions cleanly and clamp height smoothly if window shrinks down to 720x520 minimum.
  useEffect(() => {
    const container = workspaceContainerRef.current
    if (!container) return undefined
    const syncContainer = (): void => {
      const h = container.clientHeight
      if (h > 0) {
        setContainerHeight(h)
        if (!uiState.maximized) {
          const next = clampTerminalHeight(uiState.height || DEFAULT_TERMINAL_HEIGHT, h)
          if (next !== uiState.height && uiState.height > 0) {
            onHeightChange(next)
          }
        }
      }
    }
    syncContainer()
    const observer = new ResizeObserver(syncContainer)
    observer.observe(container)
    return () => observer.disconnect()
  }, [workspaceContainerRef, uiState.height, uiState.maximized, onHeightChange])

  // Focus Cancel first when inline close confirmation opens, and dismiss on Escape cleanly.
  useEffect(() => {
    if (!pendingClose) return undefined
    window.requestAnimationFrame(() => cancelCloseBtnRef.current?.focus())
    const handleEsc = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancelCloseTab()
      }
    }
    window.addEventListener('keydown', handleEsc)
    return () => window.removeEventListener('keydown', handleEsc)
  }, [pendingClose, onCancelCloseTab])

  const startPointerDrag = useCallback(
    (startEvent: React.PointerEvent<HTMLDivElement>) => {
      if (uiState.maximized) return
      startEvent.preventDefault()
      const container = workspaceContainerRef.current
      if (!container) return
      const startY = startEvent.clientY
      const startHeight = sheetFrameRef.current?.getBoundingClientRect().height ?? clampedHeight
      let latestHeight = startHeight
      let rafId: number | undefined
      setDragging(true)

      const flush = (): void => {
        rafId = undefined
        onHeightChange(clampTerminalHeight(latestHeight, container.clientHeight))
      }

      const onMove = (moveEvent: PointerEvent): void => {
        latestHeight = startHeight + (startY - moveEvent.clientY)
        rafId ??= window.requestAnimationFrame(flush)
      }
      const onUp = (): void => {
        if (rafId !== undefined) window.cancelAnimationFrame(rafId)
        flush()
        setDragging(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [clampedHeight, onHeightChange, uiState.maximized, workspaceContainerRef],
  )

  const handleSeparatorKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (uiState.maximized) return
      const container = workspaceContainerRef.current
      if (!container) return
      const step = event.shiftKey ? 48 : 24
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        onHeightChange(clampTerminalHeight(clampedHeight + step, container.clientHeight))
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        onHeightChange(clampTerminalHeight(clampedHeight - step, container.clientHeight))
      } else if (event.key === 'Home') {
        event.preventDefault()
        onHeightChange(clampTerminalHeight(MIN_TERMINAL_HEIGHT, container.clientHeight))
      } else if (event.key === 'End') {
        event.preventDefault()
        onHeightChange(clampTerminalHeight(container.clientHeight, container.clientHeight))
      }
    },
    [clampedHeight, onHeightChange, uiState.maximized, workspaceContainerRef],
  )

  const [lastExitUnconfirmedCount, setLastExitUnconfirmedCount] = useState<number | undefined>()
  const canAddMore = terminals.length < MAX_TERMINALS_PER_PROJECT

  useEffect(() => {
    if (remoteScopeKey || !active || !uiState.open || terminalLastExitDelivered) {
      return undefined
    }
    let mounted = true
    const epoch = terminalLastExitResetEpoch
    let pending = terminalLastExitPromise
    if (!pending) {
      const request = (window.pact?.consumeTerminalLastExitNotice?.() ?? Promise.resolve(undefined))
        .then((result) => {
          if (epoch !== terminalLastExitResetEpoch) return undefined
          if (!result || !result.ok) {
            if (terminalLastExitPromise === request) terminalLastExitPromise = undefined
            return undefined
          }
          const count = result.value?.unconfirmedCount ?? 0
          if (count <= 0) {
            terminalLastExitDelivered = true
            return undefined
          }
          return count
        })
        .catch(() => {
          if (epoch === terminalLastExitResetEpoch && terminalLastExitPromise === request) {
            terminalLastExitPromise = undefined
          }
          return undefined
        })
      terminalLastExitPromise = request
      pending = request
    }
    void pending.then((count) => {
      if (!mounted || epoch !== terminalLastExitResetEpoch || terminalLastExitDelivered) {
        return undefined
      }
      if (count && count > 0) {
        terminalLastExitDelivered = true
        setLastExitUnconfirmedCount(count)
      }
      return undefined
    })
    return () => {
      mounted = false
    }
  }, [active, remoteScopeKey, uiState.open])
  const terminalStateError =
    activeTerminal?.state === 'error' ? activeTerminal.errorMessage : undefined
  const activeBannerError = inputError ?? terminalStateError ?? error
  const activeTerminalFailed = Boolean(
    activeTerminal &&
    (activeTerminal.state === 'error' ||
      (activeTerminal.state === 'exited' &&
        activeTerminal.exitCode !== null &&
        activeTerminal.exitCode !== undefined &&
        activeTerminal.exitCode !== 0)),
  )
  const attributableScriptRun = activeScriptRun?.phase === 'settled' ? activeScriptRun : undefined
  const canShowFixError = Boolean(
    activeTerminal &&
    onFixError &&
    (activeTerminalFailed ||
      ((activeScriptRun?.phase === 'settled' || activeScriptRun?.phase === 'output_observed') &&
        activeTerminal.state === 'running' &&
        !activeTerminal.hasActiveChild)),
  )
  const canTakeOverTerminalState = Boolean(
    activeTerminal &&
    activeTerminal.state !== 'exited' &&
    activeTerminal.state !== 'closing' &&
    activeTerminal.state !== 'error',
  )
  const showRemoteObserverTakeover = Boolean(
    !readOnly &&
    remoteScopeKey &&
    canTakeOverTerminalState &&
    activeTerminal?.controlRole === 'observer' &&
    onTakeOverControl,
  )
  const showLocalRemoteControlledTakeover = Boolean(
    !remoteScopeKey &&
    canTakeOverTerminalState &&
    activeTerminal?.remoteControlled &&
    onTakeOverControl,
  )
  const showTakeoverBar = showRemoteObserverTakeover || showLocalRemoteControlledTakeover
  const closeTerminalShortcutLabel = useShortcutLabel('terminal.close', platform)
  const newTerminalShortcutLabel = useShortcutLabel('terminal.new', platform)
  const maximizeTerminalShortcutLabel = useShortcutLabel('terminal.toggleMaximize', platform)
  const hideTerminalShortcutLabel = useShortcutLabel('terminal.toggle', platform)
  const terminalShortcutsEnabled = visible && active && !nativePresentationSuspended

  useKeybinding(
    'terminal.close',
    () => {
      if (readOnly || !activeTerminal) return false
      onRequestCloseTab(activeTerminal.id)
      return true
    },
    {
      enabled: Boolean(terminalShortcutsEnabled && !readOnly && activeTerminal),
      scopeRef: panelRef,
      platformHint: platform,
    },
  )

  useKeybinding(
    'terminal.previousTab',
    () => {
      if (terminals.length <= 1 || !activeTerminal) return false
      const idx = terminals.findIndex((item) => item.id === activeTerminal.id)
      const prev = terminals[(Math.max(0, idx) - 1 + terminals.length) % terminals.length]!
      onSelectTab(prev.id)
      focusTerminalView(prev.id)
      return true
    },
    {
      enabled: Boolean(terminalShortcutsEnabled && terminals.length > 1 && activeTerminal),
      scopeRef: panelRef,
      platformHint: platform,
    },
  )

  useKeybinding(
    'terminal.nextTab',
    () => {
      if (terminals.length <= 1 || !activeTerminal) return false
      const idx = terminals.findIndex((item) => item.id === activeTerminal.id)
      const next = terminals[(Math.max(0, idx) + 1) % terminals.length]!
      onSelectTab(next.id)
      focusTerminalView(next.id)
      return true
    },
    {
      enabled: Boolean(terminalShortcutsEnabled && terminals.length > 1 && activeTerminal),
      scopeRef: panelRef,
      platformHint: platform,
    },
  )

  useKeybinding(
    'terminal.toggleMaximize',
    () => {
      onToggleMaximize()
    },
    {
      enabled: terminalShortcutsEnabled,
      scopeRef: panelRef,
      platformHint: platform,
    },
  )

  useKeybinding(
    'terminal.clear',
    () => {
      if (!activeTerminal) return false
      clearCachedTerminalView(activeTerminal.id)
      return true
    },
    {
      enabled: Boolean(terminalShortcutsEnabled && activeTerminal),
      scopeRef: panelRef,
      platformHint: platform,
    },
  )

  return (
    <section
      ref={panelRef}
      className="pact-terminal-dock"
      data-project-id={projectId}
      data-maximized={uiState.maximized ? 'true' : 'false'}
      data-open={visible ? 'true' : 'false'}
      data-animating="false"
      hidden={!isShown}
      inert={!visible || undefined}
      aria-label={t('terminal.panel_aria')}
      style={
        uiState.maximized ? undefined : { height: `${clampedHeight + TERMINAL_SEPARATOR_GAP}px` }
      }
    >
      {!uiState.maximized ? (
        <div
          /* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- WAI-ARIA window splitter requires a focusable separator with aria-valuenow/min/max. */
          role="separator"
          tabIndex={visible ? 0 : -1}
          aria-orientation="horizontal"
          aria-label={t('terminal.resize_aria')}
          aria-valuemin={MIN_TERMINAL_HEIGHT}
          aria-valuemax={Math.max(
            MIN_TERMINAL_HEIGHT,
            containerHeight - TERMINAL_SEPARATOR_GAP - 180,
          )}
          aria-valuenow={clampedHeight}
          className="pact-terminal-separator m-0 border-0"
          data-dragging={dragging ? 'true' : 'false'}
          onPointerDown={startPointerDrag}
          onKeyDown={handleSeparatorKeyDown}
        />
      ) : null}

      <div
        ref={sheetFrameRef}
        className="pact-terminal-sheet-frame"
        style={uiState.maximized ? undefined : { height: `${clampedHeight}px` }}
      >
        <div
          className="workspace-sheet pact-terminal-shell"
          data-maximized={uiState.maximized ? 'true' : 'false'}
        >
          <div className="pact-terminal-header">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <SquareTerminal
                aria-hidden="true"
                className="mr-0.5 size-3.5 shrink-0 text-tertiary"
                strokeWidth={1.75}
              />
              <div
                className="pact-terminal-tablist"
                role="tablist"
                aria-label={t('terminal.tabs_aria')}
              >
                {terminals.map((tab, idx) => {
                  const isSelected = activeTerminal?.id === tab.id
                  const tabTitle = resolveTerminalTitle(tab, t)
                  return (
                    <div
                      key={tab.id}
                      role="presentation"
                      className="pact-terminal-tab-group"
                      data-active={isSelected ? 'true' : 'false'}
                      data-worktree={tab.worktreeId ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        role="tab"
                        id={`terminal-tab-${tab.id}`}
                        aria-selected={isSelected}
                        aria-controls={`terminal-tabpanel-${projectId}`}
                        tabIndex={isSelected ? 0 : -1}
                        title={[
                          tabTitle,
                          tab.worktreeBranch
                            ? t('terminal.tab.worktree_prefix', { branch: tab.worktreeBranch })
                            : undefined,
                          tab.foregroundCommand,
                          tab.cwd,
                        ]
                          .filter(Boolean)
                          .join(' — ')}
                        className="pact-terminal-tab-trigger"
                        onClick={() => {
                          onSelectTab(tab.id)
                          focusTerminalView(tab.id)
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'ArrowRight' && terminals.length > 1) {
                            event.preventDefault()
                            const next = terminals[(idx + 1) % terminals.length]!
                            onSelectTab(next.id)
                            document.getElementById(`terminal-tab-${next.id}`)?.focus()
                          } else if (event.key === 'ArrowLeft' && terminals.length > 1) {
                            event.preventDefault()
                            const prev = terminals[(idx - 1 + terminals.length) % terminals.length]!
                            onSelectTab(prev.id)
                            document.getElementById(`terminal-tab-${prev.id}`)?.focus()
                          }
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className={`size-1.5 shrink-0 rounded-pill ${statusDotClass(tab)}`}
                        />
                        {tab.worktreeId ? (
                          <GitBranch
                            aria-hidden="true"
                            className="size-3 shrink-0 text-focus"
                            strokeWidth={1.9}
                          />
                        ) : null}
                        <span className={tab.worktreeBranch ? 'shrink-0' : 'truncate'}>
                          {tabTitle}
                        </span>
                        {tab.worktreeBranch ? (
                          <span className="max-w-32 truncate font-mono text-[11px] font-normal text-tertiary">
                            {tab.worktreeBranch}
                          </span>
                        ) : null}
                        {tab.state === 'exited' &&
                        tab.exitCode !== null &&
                        tab.exitCode !== undefined ? (
                          <span
                            aria-hidden="true"
                            data-terminal-exit-badge={tab.exitCode === 0 ? 'ok' : 'error'}
                            className={`rounded-[5px] px-1 py-0.5 font-mono text-[10.5px] leading-none font-medium tabular-nums ${
                              tab.exitCode === 0
                                ? 'bg-status-ready-muted text-status-ready-foreground'
                                : 'bg-status-danger-muted text-status-danger-foreground'
                            }`}
                          >
                            {tab.exitCode === 0 ? `✓ ${tab.exitCode}` : `✕ ${tab.exitCode}`}
                          </span>
                        ) : null}
                        <span className="sr-only">{statusAriaLabel(tab, t)}</span>
                      </button>
                      {!readOnly ? (
                        <button
                          type="button"
                          className="pact-terminal-tab-close"
                          aria-label={t('terminal.tab.close', { title: tabTitle })}
                          title={appendShortcutToTooltip(
                            t('terminal.tab.close', { title: tabTitle }),
                            closeTerminalShortcutLabel,
                          )}
                          onClick={(event) => {
                            event.stopPropagation()
                            onRequestCloseTab(tab.id)
                          }}
                        >
                          <X aria-hidden="true" className="size-3" strokeWidth={2} />
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
              {!readOnly ? (
                <button
                  type="button"
                  className="pact-terminal-icon-btn"
                  aria-label={
                    activeWorktreeBranch
                      ? t('terminal.new_in_worktree_aria', { branch: activeWorktreeBranch })
                      : t('terminal.new')
                  }
                  title={
                    !canAddMore
                      ? t('terminal.max_tabs', { max: MAX_TERMINALS_PER_PROJECT })
                      : appendShortcutToTooltip(
                          activeWorktreeBranch
                            ? t('terminal.new_in_worktree_title', { branch: activeWorktreeBranch })
                            : t('terminal.new'),
                          newTerminalShortcutLabel,
                        )
                  }
                  disabled={busy || !canAddMore}
                  onClick={onCreateTab}
                >
                  <Plus aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {!readOnly && activeWorktreeBranch && onCreateMainTab ? (
                <>
                  <button
                    type="button"
                    popoverTarget={createMenuId}
                    className="pact-terminal-icon-btn -ml-1"
                    style={{ anchorName: `--${createMenuId}` }}
                    aria-label={t('terminal.choose_dir_aria')}
                    title={t('terminal.choose_dir_title')}
                    disabled={busy || !canAddMore}
                  >
                    <ChevronDown aria-hidden="true" className="size-3" strokeWidth={1.9} />
                  </button>
                  <div
                    id={createMenuId}
                    ref={createMenuRef}
                    popover="auto"
                    role="menu"
                    aria-label={t('terminal.dir_menu_aria')}
                    className="pact-project-popover pact-composer-popover !w-64"
                    style={{ positionAnchor: `--${createMenuId}` }}
                  >
                    <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-2">
                      <button
                        type="button"
                        role="menuitem"
                        className="pact-composer-menu-item"
                        onClick={() => {
                          hidePopoverSafely(createMenuRef.current)
                          onCreateTab()
                        }}
                      >
                        <GitBranch
                          aria-hidden="true"
                          className="size-4 shrink-0 text-focus"
                          strokeWidth={1.75}
                        />
                        <span className="min-w-0 text-left">
                          <span className="block font-medium">
                            {t('terminal.dir_menu.worktree')}
                          </span>
                          <span className="block truncate font-mono text-[11px] text-secondary">
                            {t('terminal.dir_menu.worktree_default', {
                              branch: activeWorktreeBranch,
                            })}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="pact-composer-menu-item"
                        onClick={() => {
                          hidePopoverSafely(createMenuRef.current)
                          onCreateMainTab()
                        }}
                      >
                        <Folder
                          aria-hidden="true"
                          className="size-4 shrink-0 text-secondary"
                          strokeWidth={1.75}
                        />
                        <span className="min-w-0 text-left">
                          <span className="block font-medium">{t('terminal.dir_menu.main')}</span>
                          <span className="block text-[11px] text-tertiary">
                            {t('terminal.dir_menu.project_root')}
                          </span>
                        </span>
                      </button>
                    </ScrollArea>
                  </div>
                </>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {readOnly ? (
                <span
                  data-terminal-readonly-badge
                  className="inline-flex h-[22px] shrink-0 items-center rounded-pill bg-status-info-muted px-2 text-[11.5px] font-medium text-status-info-foreground"
                >
                  {t('terminal.remote.readonly_badge')}
                </span>
              ) : null}
              {canShowFixError && activeTerminal && onFixError ? (
                <button
                  type="button"
                  data-terminal-fix-error
                  aria-label={t('scripts.fix_error_aria')}
                  disabled={fixingError}
                  onClick={() => onFixError(activeTerminal, attributableScriptRun)}
                  className={`pact-pressable inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-control border px-2 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus disabled:cursor-wait disabled:opacity-60 ${
                    activeTerminalFailed
                      ? 'border-status-danger/30 bg-status-danger-muted text-status-danger-foreground hover:opacity-90'
                      : 'border-border bg-surface-raised text-secondary hover:bg-row-hover hover:text-primary'
                  }`}
                >
                  {fixingError ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3 animate-spin"
                      strokeWidth={2}
                    />
                  ) : (
                    <Wrench aria-hidden="true" className="size-3" strokeWidth={1.9} />
                  )}
                  <span>{t('scripts.fix_error')}</span>
                </button>
              ) : activeTerminal && onAttachContext ? (
                <button
                  type="button"
                  data-terminal-attach-context
                  aria-label={t('conversation.terminal.attach_context_aria')}
                  disabled={fixingError}
                  onClick={() => onAttachContext(activeTerminal)}
                  className="pact-pressable inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface-raised px-2 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus disabled:cursor-wait disabled:opacity-60"
                >
                  {fixingError ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3 animate-spin"
                      strokeWidth={2}
                    />
                  ) : (
                    <SquareTerminal aria-hidden="true" className="size-3" strokeWidth={1.9} />
                  )}
                  <span>{t('conversation.terminal.attach_context')}</span>
                </button>
              ) : null}
              {!readOnly &&
              onRunScript &&
              (onOpenManageScripts || (scripts && scripts.length > 0)) ? (
                <ProjectScriptsSplitButton
                  projectId={projectId}
                  scripts={scripts ?? []}
                  primaryScript={primaryScript}
                  runningScriptId={runningScriptId}
                  disabled={busy}
                  suspended={popoversSuspended}
                  onRunScript={onRunScript}
                  onOpenManage={onOpenManageScripts}
                />
              ) : null}
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  className="pact-terminal-icon-btn"
                  aria-label={uiState.maximized ? t('terminal.restore') : t('terminal.maximize')}
                  aria-pressed={uiState.maximized}
                  title={appendShortcutToTooltip(
                    uiState.maximized ? t('terminal.restore') : t('terminal.maximize'),
                    maximizeTerminalShortcutLabel,
                  )}
                  onClick={onToggleMaximize}
                >
                  {uiState.maximized ? (
                    <Minimize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  ) : (
                    <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  )}
                </button>
                <button
                  type="button"
                  className="pact-terminal-icon-btn"
                  aria-label={t('terminal.hide')}
                  title={appendShortcutToTooltip(t('terminal.hide'), hideTerminalShortcutLabel)}
                  onClick={onCollapse}
                >
                  <ChevronDown aria-hidden="true" className="size-4" strokeWidth={1.75} />
                </button>
              </div>
            </div>
          </div>

          {pendingClose && !readOnly ? (
            <div
              className="pact-terminal-confirm-strip"
              role="alertdialog"
              aria-label={t('terminal.close_confirm.aria')}
            >
              <span className="min-w-0 truncate">
                {pendingClose.foregroundCommand
                  ? t('terminal.close_confirm.with_command', {
                      title: pendingClose.defaultTitleIndex
                        ? t('placeholder.terminal', {
                            index: String(pendingClose.defaultTitleIndex),
                          })
                        : pendingClose.title || t('workspace.shell.terminal'),
                      command: pendingClose.foregroundCommand,
                    })
                  : t('terminal.close_confirm.generic', {
                      title: pendingClose.defaultTitleIndex
                        ? t('placeholder.terminal', {
                            index: String(pendingClose.defaultTitleIndex),
                          })
                        : pendingClose.title || t('workspace.shell.terminal'),
                    })}
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <button
                  ref={cancelCloseBtnRef}
                  type="button"
                  onClick={onCancelCloseTab}
                  className="h-6 cursor-pointer rounded-control border border-border bg-surface-raised px-2 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
                >
                  {t('terminal.close_confirm.keep_open')}
                </button>
                <button
                  type="button"
                  onClick={onConfirmCloseTab}
                  className="h-6 cursor-pointer rounded-control bg-danger px-2 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
                >
                  {t('terminal.close_confirm.close')}
                </button>
              </span>
            </div>
          ) : null}

          {showTakeoverBar && activeTerminal && onTakeOverControl ? (
            <div data-terminal-takeover-bar className="pact-terminal-takeover-strip">
              <output className="min-w-0 truncate">
                {showRemoteObserverTakeover
                  ? t('terminal.remote.host_active_hint')
                  : t('terminal.remote.peer_active_hint')}
              </output>
              <button
                type="button"
                data-terminal-takeover-btn
                disabled={takingOverControl}
                onClick={() => onTakeOverControl(activeTerminal.id)}
                className="pact-pressable h-6 shrink-0 cursor-pointer rounded-control border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus disabled:cursor-wait disabled:opacity-60"
              >
                {t('terminal.remote.take_over')}
              </button>
            </div>
          ) : null}

          {!remoteScopeKey && lastExitUnconfirmedCount ? (
            <output
              data-pact-terminal-last-exit-strip
              className="flex items-center justify-between gap-2 border-b border-border bg-surface-muted px-3 py-1.5 text-caption text-secondary"
            >
              <span className="min-w-0 truncate">
                {t('app.notice.terminal_last_exit', { count: lastExitUnconfirmedCount })}
              </span>
              <button
                type="button"
                aria-label={t('terminal.dismiss')}
                onClick={() => setLastExitUnconfirmedCount(undefined)}
                className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-control text-tertiary hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              >
                <X aria-hidden="true" className="size-3" strokeWidth={1.85} />
              </button>
            </output>
          ) : null}

          {activeBannerError ? (
            <div className="pact-terminal-alert" role="alert">
              <span className="min-w-0 truncate text-danger">{activeBannerError}</span>
              {inputError && activeTerminalId ? (
                <button
                  type="button"
                  onClick={() => onInputError(activeTerminalId, undefined)}
                  className="h-5 shrink-0 cursor-pointer rounded-control px-1.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
                >
                  {t('terminal.dismiss')}
                </button>
              ) : null}
            </div>
          ) : null}

          <div
            id={`terminal-tabpanel-${projectId}`}
            role="tabpanel"
            aria-labelledby={activeTerminal ? `terminal-tab-${activeTerminal.id}` : undefined}
            className="pact-terminal-viewport"
          >
            {activeTerminal ? (
              <div ref={slotRef} className="pact-terminal-slot" />
            ) : (
              <div className="flex h-full items-center justify-center text-caption text-secondary">
                {busy
                  ? t('terminal.starting_shell')
                  : readOnly
                    ? t('terminal.remote.empty_readonly')
                    : t('terminal.empty_hint')}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
