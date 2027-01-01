import type { FitAddon } from '@xterm/addon-fit'
import type { ITheme, Terminal } from '@xterm/xterm'

import {
  MAX_TERMINAL_INPUT_BYTES,
  type TerminalOutputEvent,
  type TerminalSnapshotResult,
  type TerminalSummary,
} from '@pact/contracts'

import { getActiveTerminalKeybindingsEngine } from '../../app/keybindings/engine'
import { readActiveCodeFontMetrics } from '../../app/useAppearanceSettings'

export type TerminalInputErrorNotice =
  | { readonly kind: 'code'; readonly code: 'buffer_limit' | 'epoch_changed' | 'unavailable' }
  | { readonly kind: 'message'; readonly message: string }

interface TerminalViewCallbacks {
  onInputReady?: (() => void) | undefined
  onInputError?: ((notice: TerminalInputErrorNotice | undefined) => void) | undefined
  onManualInput?: (() => void) | undefined
  onRemoteSummaryUpdated?: ((summary: TerminalSummary) => void) | undefined
  onRemotePermissionDenied?: ((source?: 'view' | 'control') => void) | undefined
}

export interface RemoteTerminalAttachmentOptions {
  readonly scopeKey: string
  readonly readOnly: boolean
}

interface DesiredAttachment {
  slot: HTMLDivElement
  summary: TerminalSummary
  platform?: string | undefined
  callbacks: TerminalViewCallbacks
  remote?: RemoteTerminalAttachmentOptions | undefined
}

interface CachedTerminalView {
  terminalId: string
  projectId: string
  hostElement: HTMLDivElement
  term: Terminal
  fitAddon: FitAddon
  summary: TerminalSummary
  appliedSeq: number
  lastCols: number
  lastRows: number
  inputReady: boolean
  attached: boolean
  subscriptionId?: string | undefined
  syncEpoch: number
  syncingPromise?: Promise<void> | undefined
  bufferedLiveEvents: TerminalOutputEvent[]
  activeDisposables: Array<() => void>
  activeInputChain: Promise<void>
  inputGeneration: number
  inputHaltedError?: string | undefined
  pendingAckSeq: number
  pendingAckBytes: number
  ackTimer?: ReturnType<typeof setTimeout> | undefined
  selectionCleanupFrame?: number | undefined
  callbacks: TerminalViewCallbacks
  remote?: RemoteTerminalAttachmentOptions | undefined
  remotePollTimer?: ReturnType<typeof setTimeout> | undefined
  remotePollRunner?: (() => void) | undefined
  remotePollInFlight: boolean
  remoteFastPollRequested: boolean
  remoteIdleDelayMs: number
  remoteInitialSyncDone: boolean
  remoteCatchingUp: boolean
  remoteSnapshotVersion?: number | undefined
  remoteSnapshotOffset?: number | undefined
  remoteSyncedCols: number
  remoteSyncedRows: number
  remoteSyncedInputEpoch: number
  remotePendingInput: string
  remotePendingInputBytes: number
  remotePendingEpoch?: number | undefined
  remoteInputInFlight: boolean
  remoteInputStreamId?: string | undefined
  remoteInputChunkSeq: number
  remoteInputEpoch: number
}

interface XtermRuntime {
  Terminal: typeof Terminal
  FitAddon: typeof FitAddon
}

const views = new Map<string, CachedTerminalView>()
const desiredAttachments = new Map<string, DesiredAttachment>()
const inFlightCreations = new Map<string, Promise<CachedTerminalView | undefined>>()
let xtermRuntimePromise: Promise<XtermRuntime> | undefined
let globalOutputUnsubscribe: (() => void) | undefined
let globalThemeObserver: MutationObserver | undefined

const utf8Encoder = new TextEncoder()
const ACK_FLUSH_THRESHOLD_BYTES = 32 * 1024
const ACK_FLUSH_DELAY_MS = 16
const REMOTE_POLL_CATCHUP_MS = 20
const REMOTE_POLL_ACTIVE_MS = 120
const REMOTE_POLL_IDLE_MIN_MS = 250
const REMOTE_POLL_IDLE_MAX_MS = 1_000
const REMOTE_POLL_HIDDEN_MS = 1_500
const REMOTE_POLL_ERROR_MIN_MS = 400
const REMOTE_POLL_ERROR_MAX_MS = 1_000
const REMOTE_POLL_FAST_ECHO_MS = 15
const MAX_REMOTE_PENDING_INPUT_BYTES = 256 * 1024

function isActiveController(view: CachedTerminalView): boolean {
  if (view.remote) {
    return !view.remote.readOnly && view.summary.controlRole === 'controller'
  }
  return !view.summary.remoteControlled
}

function isRemoteViewCaughtUp(view: CachedTerminalView): boolean {
  return view.remoteInitialSyncDone && !view.remoteCatchingUp && view.appliedSeq >= view.summary.seq
}

function syncViewControlMode(view: CachedTerminalView): void {
  const active = isActiveController(view)
  view.term.options.disableStdin = !active
  view.term.options.cursorBlink = active
}

function clearRemotePendingInput(view: CachedTerminalView): void {
  view.remotePendingInput = ''
  view.remotePendingInputBytes = 0
  view.remotePendingEpoch = undefined
  view.remoteInputStreamId = undefined
  view.remoteInputChunkSeq = 0
  view.inputGeneration += 1
}

function triggerFastRemotePoll(view: CachedTerminalView, delayMs = REMOTE_POLL_FAST_ECHO_MS): void {
  if (!view.remote || !view.attached || views.get(view.terminalId) !== view) return
  view.remoteIdleDelayMs = REMOTE_POLL_IDLE_MIN_MS
  if (view.remotePollInFlight) {
    view.remoteFastPollRequested = true
    return
  }
  const runner = view.remotePollRunner
  if (!runner) return
  clearRemotePollTimer(view)
  view.remotePollTimer = setTimeout(() => {
    view.remotePollTimer = undefined
    runner()
  }, delayMs)
}

async function loadXtermRuntime(): Promise<XtermRuntime> {
  xtermRuntimePromise ??= (async () => {
    const [xtermMod, fitMod] = await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/xterm/css/xterm.css'),
    ])
    return { Terminal: xtermMod.Terminal, FitAddon: fitMod.FitAddon }
  })().catch((error) => {
    xtermRuntimePromise = undefined
    throw error
  })
  return xtermRuntimePromise
}

function isDarkThemeActive(): boolean {
  const root = document.documentElement
  const attr = root.getAttribute('data-theme')
  if (attr === 'dark') return true
  if (attr === 'light') return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

function readHexColorVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const raw = style.getPropertyValue(name).trim()
  return /^#[\da-f]{6}$/i.test(raw) ? raw : fallback
}

export const XTERM_LIGHT_MIN_CONTRAST = 4.5
export const XTERM_DARK_MIN_CONTRAST = 3

export function readComputedXtermMinimumContrastRatio(): number {
  return isDarkThemeActive() ? XTERM_DARK_MIN_CONTRAST : XTERM_LIGHT_MIN_CONTRAST
}

export function readComputedXtermTheme(): ITheme {
  const style = getComputedStyle(document.documentElement)
  const dark = isDarkThemeActive()
  const foreground = readHexColorVar(style, '--pact-code-foreground', dark ? '#edf5fc' : '#101b29')

  if (dark) {
    // Non-zero RGB with 00 alpha keeps canvas transparent while making SGR 7 inverse text
    // and xterm's opaque selection blend resolve against midnight slate rather than #000000.
    return {
      background: '#0e162000',
      foreground,
      cursor: '#cbd8e6',
      cursorAccent: '#0e1620',
      selectionBackground: 'rgba(103, 177, 255, 0.28)',
      selectionInactiveBackground: 'rgba(148, 163, 184, 0.20)',
      scrollbarSliderBackground: 'rgba(148, 163, 184, 0.24)',
      scrollbarSliderHoverBackground: 'rgba(186, 202, 222, 0.40)',
      scrollbarSliderActiveBackground: 'rgba(203, 213, 225, 0.54)',
      black: '#1e293b',
      red: '#ff8a80',
      green: '#5ee58a',
      yellow: '#f4c753',
      blue: '#67b1ff',
      magenta: '#c4b5fd',
      cyan: '#7ad7f0',
      white: '#e2e8f0',
      brightBlack: '#64748b',
      brightRed: '#ffa8a0',
      brightGreen: '#86efac',
      brightYellow: '#fde047',
      brightBlue: '#93c5fd',
      brightMagenta: '#ddd6fe',
      brightCyan: '#a5f3fc',
      brightWhite: '#ffffff',
    }
  }

  return {
    background: '#f3f7fb00',
    foreground,
    cursor: '#2c3a4b',
    cursorAccent: '#f3f7fb',
    selectionBackground: 'rgba(0, 105, 224, 0.22)',
    selectionForeground: foreground,
    selectionInactiveBackground: 'rgba(15, 23, 42, 0.11)',
    scrollbarSliderBackground: 'rgba(100, 116, 139, 0.26)',
    scrollbarSliderHoverBackground: 'rgba(71, 85, 105, 0.44)',
    scrollbarSliderActiveBackground: 'rgba(51, 65, 85, 0.58)',
    black: '#1e293b',
    red: '#b42318',
    green: '#157347',
    yellow: '#a15c07',
    blue: '#0069e0',
    magenta: '#7c3aed',
    cyan: '#0e7490',
    // PowerShell PSReadLine and CLI syntax highlighters emit ANSI white / brightWhite for
    // types, members, and punctuation; keep both high-contrast on the light canvas.
    white: '#475569',
    brightBlack: '#64748b',
    brightRed: '#d92d20',
    brightGreen: '#16883f',
    brightYellow: '#b4690e',
    brightBlue: '#1d4ed8',
    brightMagenta: '#9333ea',
    brightCyan: '#0891b2',
    brightWhite: '#1e293b',
  }
}

export function syncAllTerminalThemes(): void {
  if (views.size === 0) return
  const theme = readComputedXtermTheme()
  const minimumContrastRatio = readComputedXtermMinimumContrastRatio()
  const style = getComputedStyle(document.documentElement)
  const fontFamily =
    style.getPropertyValue('--pact-font-mono').trim() ||
    "'Google Sans Code Variable', 'Google Sans Code', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace"
  const { fontSize } = readActiveCodeFontMetrics()

  for (const view of views.values()) {
    const fontSizeChanged = view.term.options.fontSize !== fontSize
    view.term.options.theme = theme
    view.term.options.minimumContrastRatio = minimumContrastRatio
    view.term.options.fontFamily = fontFamily
    if (fontSizeChanged) {
      view.term.options.fontSize = fontSize
      if (view.attached && view.hostElement.isConnected) {
        fitAndResizeTerminalView(view.terminalId)
      }
    }
  }
}

function ensureThemeWatcher(): void {
  if (globalThemeObserver || typeof document === 'undefined') return
  const observer = new MutationObserver(() => {
    syncAllTerminalThemes()
  })
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-material', 'data-text-size'],
  })
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')
  media?.addEventListener?.('change', () => syncAllTerminalThemes())
  globalThemeObserver = observer
}

function isSurrogateSplitAt(text: string, splitIndex: number): boolean {
  if (splitIndex <= 0 || splitIndex >= text.length) return false
  const prev = text.charCodeAt(splitIndex - 1)
  const curr = text.charCodeAt(splitIndex)
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff
}

function splitUtf16ByUtf8Limit(text: string, maxUtf8Bytes: number): string[] {
  if (!text) return []
  if (utf8Encoder.encode(text).byteLength <= maxUtf8Bytes) return [text]
  const slices: string[] = []
  let start = 0
  while (start < text.length) {
    let low = start + 1
    let high = Math.min(text.length, start + maxUtf8Bytes)
    let best = start + 1
    if (isSurrogateSplitAt(text, best) && best + 1 <= text.length) {
      best = start + 2
      low = best
    }
    const fits = (end: number): boolean =>
      utf8Encoder.encode(text.slice(start, end)).byteLength <= maxUtf8Bytes

    while (low <= high) {
      const mid = (low + high) >>> 1
      if (isSurrogateSplitAt(text, mid)) {
        const left = mid - 1
        const right = mid + 1
        if (left <= start) {
          if (right <= text.length && fits(right)) {
            best = right
            low = right + 1
            continue
          }
          best = Math.min(text.length, start + 2)
          break
        }
        if (!fits(left)) {
          high = left - 1
          continue
        }
        best = left
        if (right <= high && fits(right)) {
          best = right
          low = right + 1
          continue
        }
        break
      }
      if (fits(mid)) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }

    slices.push(text.slice(start, best))
    start = best
  }
  return slices
}

function flushAckNow(view: CachedTerminalView): void {
  if (view.ackTimer !== undefined) {
    clearTimeout(view.ackTimer)
    view.ackTimer = undefined
  }
  const bytes = view.pendingAckBytes
  const seq = view.pendingAckSeq
  const subId = view.subscriptionId
  if (!subId || bytes <= 0) {
    view.pendingAckBytes = 0
    return
  }
  view.pendingAckBytes = 0
  void window.pact
    .ackTerminalOutput({
      subscriptionId: subId,
      terminalId: view.terminalId,
      ackedSeq: seq,
      ackedBytes: bytes,
    })
    .catch(() => undefined)
}

function queueAck(view: CachedTerminalView, seq: number, utf8Bytes: number): void {
  if (!view.subscriptionId || utf8Bytes <= 0) return
  view.pendingAckSeq = Math.max(view.pendingAckSeq, seq)
  view.pendingAckBytes += utf8Bytes
  if (view.pendingAckBytes >= ACK_FLUSH_THRESHOLD_BYTES) {
    flushAckNow(view)
    return
  }
  if (view.ackTimer === undefined) {
    view.ackTimer = setTimeout(() => {
      flushAckNow(view)
    }, ACK_FLUSH_DELAY_MS)
  }
}

function writeToXtermAsync(
  view: CachedTerminalView,
  data: string,
  syncEpoch: number,
): Promise<boolean> {
  if (!data) {
    return Promise.resolve(view.syncEpoch === syncEpoch && views.has(view.terminalId))
  }
  return new Promise((resolve) => {
    view.term.write(data, () => {
      resolve(view.syncEpoch === syncEpoch && views.has(view.terminalId))
    })
  })
}

function cancelSelectionCleanupFrame(view: CachedTerminalView): void {
  if (view.selectionCleanupFrame !== undefined) {
    cancelAnimationFrame(view.selectionCleanupFrame)
    view.selectionCleanupFrame = undefined
  }
}

function resetXtermSelectionRenderModel(view: CachedTerminalView): void {
  // Upstream @xterm/xterm DomRenderer.handleSelectionChanged returns early on empty
  // selection without resetting _selectionRenderModel.selectionStart/End, causing
  // subsequent resize events to resurrect stale selection overlays. Queuing a
  // zero-length selection at (0, 0) runs SelectionRenderModel.update()->clear(),
  // then clearing in the same animation frame drops the Shift+Click anchor at (0, 0).
  view.term.select(0, 0, 0)
  cancelSelectionCleanupFrame(view)
  view.selectionCleanupFrame = requestAnimationFrame(() => {
    view.selectionCleanupFrame = undefined
    if (!views.has(view.terminalId)) return
    if (!view.term.hasSelection()) {
      view.term.clearSelection()
    }
  })
}

function clearSelectionWithDom(view: CachedTerminalView): void {
  if (view.term.hasSelection()) {
    resetXtermSelectionRenderModel(view)
  }
  const domSelection = typeof window !== 'undefined' ? window.getSelection() : null
  if (!domSelection || domSelection.isCollapsed) return
  const container = view.hostElement ?? view.term.element
  if (!container) return
  const anchor = domSelection.anchorNode
  const focus = domSelection.focusNode
  if ((anchor && container.contains(anchor)) || (focus && container.contains(focus))) {
    domSelection.removeAllRanges()
  }
}

function installKeyHandler(view: CachedTerminalView, platform?: string): void {
  const { term } = view
  const isMac = platform === 'darwin'
  term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
    // 1. Preserve clipboard copy/paste & selection-aware Windows Ctrl+C unconditionally.
    if (event.type === 'keydown') {
      if (isMac) {
        if (
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'c'
        ) {
          if (term.hasSelection()) {
            void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined)
            clearSelectionWithDom(view)
            event.preventDefault()
            event.stopPropagation()
            return false
          }
          return true
        }
        if (
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'v'
        ) {
          clearSelectionWithDom(view)
          event.stopPropagation()
          return true
        }
      } else {
        if (event.ctrlKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c') {
          if (term.hasSelection()) {
            void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined)
            clearSelectionWithDom(view)
          }
          event.preventDefault()
          event.stopPropagation()
          return false
        }
        if (event.ctrlKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'v') {
          clearSelectionWithDom(view)
          void navigator.clipboard
            ?.readText()
            .then((text) => {
              if (text) term.paste(text)
              return undefined
            })
            .catch(() => undefined)
          event.preventDefault()
          event.stopPropagation()
          return false
        }
        if (
          platform === 'win32' &&
          event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          event.key.toLowerCase() === 'c'
        ) {
          if (term.hasSelection()) {
            void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined)
            clearSelectionWithDom(view)
            event.preventDefault()
            event.stopPropagation()
            return false
          }
          return true
        }
      }
    }

    // 2. Delegate shortcut arbitration to the live KeybindingsEngine (reacts immediately to user customization & terminalShortcutPolicy).
    const engine = getActiveTerminalKeybindingsEngine()
    if (engine) {
      if (event.type !== 'keydown') {
        if (
          event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          (event.code === 'Backquote' || event.key === '`')
        ) {
          return false
        }
        return true
      }
      const decision = engine.decideXtermKeyEvent(event)
      if (decision === 'clear') {
        term.clear()
        event.preventDefault()
        return false
      }
      if (decision === 'intercept') {
        return false
      }
      return true
    }

    // 3. Fallback when rendered in standalone tests without KeybindingsProvider mounted.
    if (
      event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.code === 'Backquote' || event.key === '`')
    ) {
      return false
    }
    if (event.type !== 'keydown') return true
    if (isMac) {
      if (
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k'
      ) {
        term.clear()
        event.preventDefault()
        return false
      }
      if (
        event.metaKey &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        return false
      }
      return true
    }
    if (
      event.ctrlKey &&
      event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      event.key.toLowerCase() === 'k'
    ) {
      return false
    }
    return true
  })
}

export function clearCachedTerminalView(terminalId: string): void {
  views.get(terminalId)?.term.clear()
}

async function flushRemoteInputQueue(view: CachedTerminalView): Promise<void> {
  if (view.remoteInputInFlight) return
  view.remoteInputInFlight = true
  const myInputGen = view.inputGeneration
  const queuedEpoch = view.remotePendingEpoch ?? view.summary.inputEpoch
  const drainNext = async (): Promise<void> => {
    if (view.inputGeneration !== myInputGen) return
    if (view.remotePendingInput.length === 0) return
    if (
      views.get(view.terminalId) !== view ||
      !view.attached ||
      view.summary.state !== 'running' ||
      !isActiveController(view) ||
      view.summary.inputEpoch !== queuedEpoch
    ) {
      const epochMismatch = view.summary.inputEpoch !== queuedEpoch
      clearRemotePendingInput(view)
      if (epochMismatch) {
        view.inputHaltedError = 'epoch_changed'
        view.callbacks.onInputError?.({ kind: 'code', code: 'epoch_changed' })
      }
      return
    }
    if (!view.inputReady) {
      // Pause while screen/modes finish syncing without dropping accepted input chunks.
      return
    }
    const slices = splitUtf16ByUtf8Limit(view.remotePendingInput, MAX_TERMINAL_INPUT_BYTES)
    const chunk = slices[0]
    if (!chunk) {
      clearRemotePendingInput(view)
      return
    }
    view.remotePendingInput = view.remotePendingInput.slice(chunk.length)
    view.remotePendingInputBytes = view.remotePendingInput
      ? utf8Encoder.encode(view.remotePendingInput).byteLength
      : 0
    if (view.remotePendingInput.length === 0) {
      view.remotePendingEpoch = undefined
    }

    if (!view.remoteInputStreamId || view.remoteInputEpoch !== queuedEpoch) {
      view.remoteInputStreamId = crypto.randomUUID()
      view.remoteInputChunkSeq = 0
      view.remoteInputEpoch = queuedEpoch
    }
    let res: Awaited<ReturnType<typeof window.pact.writeTerminal>>
    try {
      res = await window.pact.writeTerminal({
        terminalId: view.terminalId,
        streamId: view.remoteInputStreamId,
        chunkSeq: view.remoteInputChunkSeq,
        expectedEpoch: queuedEpoch,
        data: chunk,
      })
    } catch {
      if (views.get(view.terminalId) !== view || view.inputGeneration !== myInputGen) return
      clearRemotePendingInput(view)
      view.inputHaltedError = 'unavailable'
      view.callbacks.onInputError?.({ kind: 'code', code: 'unavailable' })
      return
    }
    if (views.get(view.terminalId) !== view || view.inputGeneration !== myInputGen) return
    if (!res.ok) {
      clearRemotePendingInput(view)
      if (res.error.code === 'PERMISSION_DENIED') {
        view.callbacks.onRemotePermissionDenied?.('control')
        return
      }
      if (res.error.code === 'CONFLICT') {
        if (view.summary.controlRole !== 'observer') {
          view.summary = { ...view.summary, controlRole: 'observer' }
          syncViewControlMode(view)
          view.callbacks.onRemoteSummaryUpdated?.(view.summary)
        }
        triggerFastRemotePoll(view, REMOTE_POLL_FAST_ECHO_MS)
        return
      }
      view.inputHaltedError = res.error.message
      view.callbacks.onInputError?.({ kind: 'message', message: res.error.message })
      return
    }
    view.remoteInputChunkSeq += 1
    if (view.inputHaltedError) {
      view.inputHaltedError = undefined
      view.callbacks.onInputError?.(undefined)
    }
    if (!view.summary.hasActiveChild && /[\r\n]/u.test(chunk)) {
      view.callbacks.onManualInput?.()
    }
    triggerFastRemotePoll(view, REMOTE_POLL_FAST_ECHO_MS)
    if (view.inputGeneration === myInputGen && view.remotePendingInput.length > 0) {
      await drainNext()
    }
  }
  try {
    await drainNext()
  } finally {
    view.remoteInputInFlight = false
    if (
      view.remotePendingInput.length > 0 &&
      views.get(view.terminalId) === view &&
      view.attached &&
      view.inputReady &&
      view.summary.state === 'running' &&
      isActiveController(view)
    ) {
      void flushRemoteInputQueue(view)
    }
  }
}

function sendTerminalInput(view: CachedTerminalView, data: string): void {
  if (!isActiveController(view)) return
  if (!data || !view.inputReady || view.summary.state !== 'running') return

  if (view.remote) {
    if (view.remotePendingInput.length === 0) {
      view.remotePendingEpoch = view.summary.inputEpoch
    } else if (view.remotePendingEpoch !== view.summary.inputEpoch) {
      clearRemotePendingInput(view)
      view.inputHaltedError = 'epoch_changed'
      view.callbacks.onInputError?.({ kind: 'code', code: 'epoch_changed' })
      return
    }
    const dataBytes = utf8Encoder.encode(data).byteLength
    if (view.remotePendingInputBytes + dataBytes > MAX_REMOTE_PENDING_INPUT_BYTES) {
      clearRemotePendingInput(view)
      view.inputHaltedError = 'buffer_limit'
      view.callbacks.onInputError?.({ kind: 'code', code: 'buffer_limit' })
      return
    }
    view.remotePendingInput += data
    view.remotePendingInputBytes += dataBytes
    if (!view.remoteInputInFlight) {
      void flushRemoteInputQueue(view)
    }
    return
  }

  const chunks = splitUtf16ByUtf8Limit(data, MAX_TERMINAL_INPUT_BYTES)
  if (chunks.length === 0) return

  const streamId = crypto.randomUUID()
  const expectedEpoch = view.summary.inputEpoch
  const myInputGen = view.inputGeneration

  const sendChunkAt = async (chunkSeq: number): Promise<void> => {
    if (chunkSeq >= chunks.length) {
      if (view.inputHaltedError) {
        view.inputHaltedError = undefined
        view.callbacks.onInputError?.(undefined)
      }
      return
    }
    if (
      views.get(view.terminalId) !== view ||
      !view.attached ||
      !view.inputReady ||
      !isActiveController(view) ||
      view.inputGeneration !== myInputGen ||
      view.summary.state !== 'running' ||
      view.summary.inputEpoch !== expectedEpoch
    ) {
      const code =
        view.summary.inputEpoch !== expectedEpoch
          ? ('epoch_changed' as const)
          : ('unavailable' as const)
      view.inputHaltedError = code
      view.callbacks.onInputError?.({ kind: 'code', code })
      return
    }
    let res: Awaited<ReturnType<typeof window.pact.writeTerminal>>
    try {
      res = await window.pact.writeTerminal({
        terminalId: view.terminalId,
        streamId,
        chunkSeq,
        expectedEpoch,
        data: chunks[chunkSeq]!,
      })
    } catch {
      if (views.get(view.terminalId) !== view || view.inputGeneration !== myInputGen) return
      view.inputHaltedError = 'unavailable'
      view.callbacks.onInputError?.({ kind: 'code', code: 'unavailable' })
      return
    }
    if (views.get(view.terminalId) !== view || view.inputGeneration !== myInputGen) return
    if (!res.ok) {
      view.inputHaltedError = res.error.message
      view.callbacks.onInputError?.({ kind: 'message', message: res.error.message })
      return
    }
    if (!view.summary.hasActiveChild && /[\r\n]/u.test(chunks[chunkSeq]!)) {
      view.callbacks.onManualInput?.()
    }
    await sendChunkAt(chunkSeq + 1)
  }

  view.activeInputChain = view.activeInputChain.catch(() => undefined).then(() => sendChunkAt(0))
}

function ensureGlobalOutputSubscription(): void {
  if (globalOutputUnsubscribe) return
  globalOutputUnsubscribe = window.pact.onTerminalOutput((event: TerminalOutputEvent) => {
    const view = views.get(event.terminalId)
    if (!view || !view.attached || !view.subscriptionId) return

    if (view.syncingPromise) {
      view.bufferedLiveEvents.push(event)
      return
    }

    if (event.seq <= view.appliedSeq) {
      queueAck(view, event.seq, event.utf8Bytes)
      return
    }

    if (event.previousSeq !== view.appliedSeq) {
      view.bufferedLiveEvents.push(event)
      void startSubscribedSync(view)
      return
    }

    view.appliedSeq = event.seq
    const syncEpoch = view.syncEpoch
    view.term.write(event.data, () => {
      if (view.syncEpoch === syncEpoch) {
        queueAck(view, event.seq, event.utf8Bytes)
      }
    })
  })
}

async function applySnapshotPages(
  view: CachedTerminalView,
  firstPage: Extract<TerminalSnapshotResult, { kind: 'snapshot' }>,
  syncEpoch: number,
  retryCount: number,
): Promise<'ok' | 'retry' | 'aborted'> {
  if (view.syncEpoch !== syncEpoch || !views.has(view.terminalId)) return 'aborted'
  view.term.reset()
  resetXtermSelectionRenderModel(view)
  const pinnedVersion = firstPage.snapshotVersion
  let latestSummary = firstPage.terminal

  const applyRemaining = async (
    nextOffset: number | null,
    firstText: string | undefined,
    guard: number,
  ): Promise<'ok' | 'retry' | 'aborted'> => {
    if (view.syncEpoch !== syncEpoch || !views.has(view.terminalId)) return 'aborted'
    if (firstText !== undefined) {
      const ok = await writeToXtermAsync(view, firstText, syncEpoch)
      if (!ok) return 'aborted'
    }
    if (nextOffset === null || guard >= 256) {
      view.appliedSeq = pinnedVersion
      view.summary = latestSummary
      return 'ok'
    }
    const nextRes = await window.pact.readTerminalSnapshot({
      terminalId: view.terminalId,
      offset: nextOffset,
      pinnedVersion,
    })
    if (view.syncEpoch !== syncEpoch || !views.has(view.terminalId)) return 'aborted'
    if (!nextRes.ok || nextRes.value.kind !== 'snapshot') return 'aborted'
    if (nextRes.value.snapshotVersion !== pinnedVersion) {
      return retryCount < 2 ? 'retry' : 'aborted'
    }
    latestSummary = nextRes.value.terminal
    const ok = await writeToXtermAsync(view, nextRes.value.text, syncEpoch)
    if (!ok) return 'aborted'
    return applyRemaining(nextRes.value.nextOffset, undefined, guard + 1)
  }

  return applyRemaining(firstPage.nextOffset, firstPage.text, 0)
}

function startSubscribedSync(
  view: CachedTerminalView,
  forceSubscribe = false,
  forceFullSnapshot = false,
): Promise<void> {
  if (view.syncingPromise) return view.syncingPromise

  const mySyncEpoch = ++view.syncEpoch
  view.inputReady = false

  const task = (async () => {
    if (forceSubscribe || !view.subscriptionId) {
      const subscriptionId = crypto.randomUUID()
      view.subscriptionId = subscriptionId
      view.bufferedLiveEvents = []
      const subRes = await window.pact.subscribeTerminal({
        terminalId: view.terminalId,
        subscriptionId,
      })
      if (view.syncEpoch !== mySyncEpoch || !view.attached || !views.has(view.terminalId)) {
        if (subRes.ok) {
          void window.pact.unsubscribeTerminal({ subscriptionId }).catch(() => undefined)
        }
        return
      }
      if (!subRes.ok) {
        view.subscriptionId = undefined
        view.callbacks.onInputError?.({ kind: 'message', message: subRes.error.message })
        return
      }
      view.summary = subRes.value.terminal
    }

    const runPass = async (retryCount: number): Promise<boolean> => {
      if (view.syncEpoch !== mySyncEpoch || !view.attached || !views.has(view.terminalId)) {
        return false
      }
      const snapRes = await window.pact.readTerminalSnapshot({
        terminalId: view.terminalId,
        ...(forceFullSnapshot && retryCount === 0 ? {} : { fromSeq: view.appliedSeq }),
      })
      if (view.syncEpoch !== mySyncEpoch || !view.attached || !views.has(view.terminalId)) {
        return false
      }
      if (!snapRes.ok) {
        view.callbacks.onInputError?.({ kind: 'message', message: snapRes.error.message })
        return false
      }

      if (snapRes.value.kind === 'delta') {
        const delta = snapRes.value
        const joined = delta.chunks
          .filter((chunk) => chunk.seq > view.appliedSeq)
          .map((chunk) => chunk.data)
          .join('')
        const ok = await writeToXtermAsync(view, joined, mySyncEpoch)
        if (!ok) return false
        view.appliedSeq = Math.max(view.appliedSeq, delta.toSeq)
        view.summary = delta.terminal
      } else {
        const outcome = await applySnapshotPages(view, snapRes.value, mySyncEpoch, retryCount)
        if (outcome === 'retry') return runPass(retryCount + 1)
        if (outcome === 'aborted') return false
      }

      const buffered = view.bufferedLiveEvents.splice(0, view.bufferedLiveEvents.length)
      if (buffered.length > 0) {
        const sorted = buffered.toSorted((a, b) => a.seq - b.seq)
        const toWrite: TerminalOutputEvent[] = []
        let expectedPrev = view.appliedSeq
        let gapDetected = false

        for (const item of sorted) {
          if (item.seq <= view.appliedSeq) {
            queueAck(view, item.seq, item.utf8Bytes)
            continue
          }
          if (item.previousSeq <= expectedPrev && item.seq > expectedPrev) {
            toWrite.push(item)
            expectedPrev = item.seq
          } else {
            queueAck(view, item.seq, item.utf8Bytes)
            gapDetected = true
          }
        }

        if (toWrite.length > 0) {
          const text = toWrite.map((item) => item.data).join('')
          const ok = await writeToXtermAsync(view, text, mySyncEpoch)
          if (!ok) return false
          for (const item of toWrite) {
            queueAck(view, item.seq, item.utf8Bytes)
          }
          view.appliedSeq = expectedPrev
        }
        if (gapDetected) {
          return runPass(retryCount + 1)
        }
      }

      return true
    }

    const completed = await runPass(0)
    if (
      completed &&
      view.syncEpoch === mySyncEpoch &&
      view.attached &&
      views.has(view.terminalId)
    ) {
      view.inputReady = true
      view.callbacks.onInputReady?.()
    }
  })().finally(() => {
    if (view.syncingPromise === task) {
      view.syncingPromise = undefined
    }
  })

  view.syncingPromise = task
  return task
}

function clearRemotePollTimer(view: CachedTerminalView): void {
  if (view.remotePollTimer !== undefined) {
    clearTimeout(view.remotePollTimer)
    view.remotePollTimer = undefined
  }
}

function applyRemoteGeometry(view: CachedTerminalView, cols: number, rows: number): void {
  if (cols < 2 || rows < 1) return
  if (view.term.cols !== cols || view.term.rows !== rows) {
    try {
      view.term.resize(cols, rows)
    } catch {
      // Ignore transient xterm resize errors on unattached canvas.
    }
  }
  view.lastCols = cols
  view.lastRows = rows
}

function startRemoteViewPoll(view: CachedTerminalView): void {
  clearRemotePollTimer(view)
  const mySyncEpoch = ++view.syncEpoch
  view.remoteIdleDelayMs = REMOTE_POLL_IDLE_MIN_MS
  view.remoteFastPollRequested = false

  const scheduleNext = (delayMs: number): void => {
    if (view.syncEpoch !== mySyncEpoch || !view.attached || views.get(view.terminalId) !== view) {
      return
    }
    clearRemotePollTimer(view)
    view.remotePollTimer = setTimeout(() => {
      view.remotePollTimer = undefined
      void runStep()
    }, delayMs)
  }

  const runStep = async (): Promise<void> => {
    if (view.syncEpoch !== mySyncEpoch || !view.attached || views.get(view.terminalId) !== view) {
      return
    }
    if (typeof document !== 'undefined' && document.hidden) {
      scheduleNext(REMOTE_POLL_HIDDEN_MS)
      return
    }
    if (typeof window.pact?.readRemoteTerminalView !== 'function') {
      return
    }

    view.remotePollInFlight = true
    view.remoteFastPollRequested = false
    let nextDelay = REMOTE_POLL_IDLE_MIN_MS
    try {
      const res = await window.pact.readRemoteTerminalView({
        projectId: view.projectId,
        terminalId: view.terminalId,
        expectedInputEpoch: view.remoteSyncedInputEpoch,
        expectedCols: view.remoteSyncedCols,
        expectedRows: view.remoteSyncedRows,
        ...(view.remoteSnapshotOffset !== undefined
          ? {
              snapshotVersion: view.remoteSnapshotVersion,
              offset: view.remoteSnapshotOffset,
            }
          : view.appliedSeq > 0
            ? { fromSeq: view.appliedSeq }
            : {}),
      })
      if (view.syncEpoch !== mySyncEpoch || !view.attached || views.get(view.terminalId) !== view) {
        return
      }
      if (!res.ok) {
        if (res.error.code === 'PERMISSION_DENIED') {
          view.callbacks.onRemotePermissionDenied?.('view')
          return
        }
        view.remoteIdleDelayMs = Math.min(
          REMOTE_POLL_ERROR_MAX_MS,
          Math.max(REMOTE_POLL_ERROR_MIN_MS, Math.round(view.remoteIdleDelayMs * 1.5)),
        )
        scheduleNext(view.remoteIdleDelayMs)
        return
      }

      const payload = res.value
      const summary = payload.terminal
      const wasController = isActiveController(view)
      const wasInputReady = view.inputReady
      const prevInputEpoch = view.remoteSyncedInputEpoch
      view.summary = summary
      view.remoteSyncedCols = summary.cols
      view.remoteSyncedRows = summary.rows
      view.remoteSyncedInputEpoch = summary.inputEpoch
      if (summary.inputEpoch !== prevInputEpoch) {
        clearRemotePendingInput(view)
        view.remoteInitialSyncDone = false
        view.remoteCatchingUp = true
        view.inputReady = false
      }
      syncViewControlMode(view)
      const nowController = isActiveController(view)
      if (!nowController) {
        clearRemotePendingInput(view)
        view.inputReady = false
        applyRemoteGeometry(view, summary.cols, summary.rows)
      }
      view.callbacks.onRemoteSummaryUpdated?.(summary)

      if (payload.kind === 'unchanged') {
        view.appliedSeq = Math.max(view.appliedSeq, payload.seq)
        view.remoteSnapshotVersion = undefined
        view.remoteSnapshotOffset = undefined
        view.remoteCatchingUp = false
        view.remoteInitialSyncDone = true
        nextDelay = view.remoteIdleDelayMs
        view.remoteIdleDelayMs = Math.min(REMOTE_POLL_IDLE_MAX_MS, view.remoteIdleDelayMs * 2)
      } else if (payload.kind === 'delta') {
        view.remoteSnapshotVersion = undefined
        view.remoteSnapshotOffset = undefined
        const joined = payload.chunks
          .filter((chunk) => chunk.seq > view.appliedSeq)
          .map((chunk) => chunk.data)
          .join('')
        const ok = await writeToXtermAsync(view, joined, mySyncEpoch)
        if (!ok) return
        view.appliedSeq = Math.max(view.appliedSeq, payload.toSeq)
        const caughtUp = !payload.hasMore && view.appliedSeq >= summary.seq
        view.remoteCatchingUp = !caughtUp
        if (caughtUp) {
          view.remoteInitialSyncDone = true
        }
        view.remoteIdleDelayMs = REMOTE_POLL_IDLE_MIN_MS
        nextDelay = caughtUp ? REMOTE_POLL_ACTIVE_MS : REMOTE_POLL_CATCHUP_MS
      } else {
        if (payload.offset === 0) {
          view.remoteSyncedCols = payload.cols
          view.remoteSyncedRows = payload.rows
          view.remoteInitialSyncDone = false
          view.remoteCatchingUp = true
          view.inputReady = false
          if (view.remotePendingInput.length > 0) {
            clearRemotePendingInput(view)
            view.inputHaltedError = 'epoch_changed'
            view.callbacks.onInputError?.({ kind: 'code', code: 'epoch_changed' })
          }
          view.term.reset()
          resetXtermSelectionRenderModel(view)
        }
        const ok = await writeToXtermAsync(view, payload.text, mySyncEpoch)
        if (!ok) return
        if (payload.nextOffset !== null) {
          view.remoteSnapshotVersion = payload.snapshotVersion
          view.remoteSnapshotOffset = payload.nextOffset
          view.remoteCatchingUp = true
          nextDelay = REMOTE_POLL_CATCHUP_MS
        } else {
          view.appliedSeq = payload.seq
          view.remoteSnapshotVersion = undefined
          view.remoteSnapshotOffset = undefined
          const caughtUp = payload.seq >= summary.seq
          view.remoteCatchingUp = !caughtUp
          if (caughtUp) {
            view.remoteInitialSyncDone = true
          }
          view.remoteIdleDelayMs = REMOTE_POLL_IDLE_MIN_MS
          nextDelay = caughtUp ? REMOTE_POLL_ACTIVE_MS : REMOTE_POLL_CATCHUP_MS
        }
      }
      const keepLiveControllerReady =
        wasInputReady &&
        wasController &&
        summary.inputEpoch === prevInputEpoch &&
        payload.kind !== 'snapshot'
      view.inputReady =
        nowController &&
        (keepLiveControllerReady || (view.remoteInitialSyncDone && !view.remoteCatchingUp))
      if (view.inputReady && !wasInputReady) {
        view.callbacks.onInputReady?.()
        if (view.remotePendingInput.length > 0 && !view.remoteInputInFlight) {
          void flushRemoteInputQueue(view)
        }
      }
      if (view.inputReady && (!wasController || payload.kind === 'snapshot')) {
        fitAndResizeTerminalView(view.terminalId)
      }
      if (view.remoteFastPollRequested) {
        view.remoteFastPollRequested = false
        nextDelay = Math.min(nextDelay, REMOTE_POLL_FAST_ECHO_MS)
      }
      scheduleNext(nextDelay)
    } catch {
      view.remoteIdleDelayMs = Math.min(
        REMOTE_POLL_ERROR_MAX_MS,
        Math.max(REMOTE_POLL_ERROR_MIN_MS, Math.round(view.remoteIdleDelayMs * 1.5)),
      )
      scheduleNext(view.remoteIdleDelayMs)
    } finally {
      view.remotePollInFlight = false
    }
  }

  view.remotePollRunner = () => {
    void runStep()
  }
  void runStep()
}

function attachExistingView(
  view: CachedTerminalView,
  desired: DesiredAttachment,
): CachedTerminalView {
  const prevRemoteScope = view.remote?.scopeKey
  view.summary = desired.summary
  view.callbacks = desired.callbacks
  view.remote = desired.remote
  view.attached = true
  syncViewControlMode(view)

  for (const other of views.values()) {
    if (other.terminalId !== view.terminalId && other.attached) {
      detachTerminalView(other.terminalId)
    }
  }

  if (view.hostElement.parentElement !== desired.slot) {
    desired.slot.replaceChildren(view.hostElement)
  }

  if (desired.remote) {
    view.remoteInitialSyncDone = false
    view.remoteCatchingUp = false
    view.inputReady = false
    if (prevRemoteScope !== desired.remote.scopeKey) {
      clearRemotePendingInput(view)
      view.appliedSeq = 0
      view.remoteSnapshotVersion = undefined
      view.remoteSnapshotOffset = undefined
      view.term.reset()
      resetXtermSelectionRenderModel(view)
    }
    if (!isActiveController(view)) {
      applyRemoteGeometry(view, desired.summary.cols, desired.summary.rows)
    }
    startRemoteViewPoll(view)
    const attachEpoch = view.syncEpoch
    if (
      !desired.remote.readOnly &&
      view.summary.controlRole !== 'controller' &&
      typeof window.pact?.claimTerminalControl === 'function'
    ) {
      void window.pact
        .claimTerminalControl({ terminalId: view.terminalId, onlyIfUncontested: true })
        .then((res) => {
          if (
            views.get(view.terminalId) !== view ||
            view.syncEpoch !== attachEpoch ||
            !view.attached
          ) {
            return undefined
          }
          if (!res.ok) {
            if (res.error.code === 'PERMISSION_DENIED') {
              view.callbacks.onRemotePermissionDenied?.('control')
            }
            return undefined
          }
          view.summary = res.value.terminal
          syncViewControlMode(view)
          view.callbacks.onRemoteSummaryUpdated?.(res.value.terminal)
          if (res.value.claimed) {
            if (isRemoteViewCaughtUp(view)) {
              view.inputReady = true
              fitAndResizeTerminalView(view.terminalId)
              view.callbacks.onInputReady?.()
              if (view.remotePendingInput.length > 0 && !view.remoteInputInFlight) {
                void flushRemoteInputQueue(view)
              }
            } else {
              view.inputReady = false
              triggerFastRemotePoll(view, 0)
            }
          }
          return undefined
        })
        .catch(() => undefined)
    }
    return view
  }

  clearRemotePollTimer(view)
  view.remotePollRunner = undefined
  if (!view.subscriptionId) {
    void startSubscribedSync(view, true)
  } else if (view.inputReady) {
    view.callbacks.onInputReady?.()
  }

  return view
}

async function createAndAttachView(
  terminalId: string,
  platform?: string,
): Promise<CachedTerminalView | undefined> {
  const existingCreation = inFlightCreations.get(terminalId)
  if (existingCreation) {
    const view = await existingCreation
    const latestDesired = desiredAttachments.get(terminalId)
    if (view && latestDesired && latestDesired.slot.isConnected) {
      return attachExistingView(view, latestDesired)
    }
    return view
  }

  const creationPromise = (async (): Promise<CachedTerminalView | undefined> => {
    const { Terminal: XtermCtor, FitAddon: FitAddonCtor } = await loadXtermRuntime()
    const latestDesired = desiredAttachments.get(terminalId)
    if (!latestDesired || !latestDesired.slot.isConnected) {
      return undefined
    }

    ensureGlobalOutputSubscription()
    ensureThemeWatcher()

    const existing = views.get(terminalId)
    if (existing) {
      return attachExistingView(existing, latestDesired)
    }

    const summary = latestDesired.summary
    const hostElement = document.createElement('div')
    hostElement.className = 'pact-terminal-slot'
    const style = getComputedStyle(document.documentElement)
    const fontFamily =
      style.getPropertyValue('--pact-font-mono').trim() ||
      "'Google Sans Code Variable', 'Google Sans Code', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace"

    const initialInteractive = latestDesired.remote
      ? !latestDesired.remote.readOnly && summary.controlRole === 'controller'
      : !summary.remoteControlled
    const term = new XtermCtor({
      allowProposedApi: true,
      allowTransparency: true,
      cursorBlink: initialInteractive,
      disableStdin: !initialInteractive,
      cursorStyle: 'bar',
      cursorWidth: 2,
      cursorInactiveStyle: 'bar',
      fontFamily,
      fontSize: readActiveCodeFontMetrics().fontSize,
      lineHeight: 1.42,
      scrollback: 2000,
      cols: summary.cols,
      rows: summary.rows,
      minimumContrastRatio: readComputedXtermMinimumContrastRatio(),
      theme: readComputedXtermTheme(),
    })
    const fitAddon = new FitAddonCtor()
    term.loadAddon(fitAddon)

    const da1 = term.parser.registerCsiHandler({ final: 'c' }, () => true)
    const da2 = term.parser.registerCsiHandler({ prefix: '>', final: 'c' }, () => true)
    const dsr = term.parser.registerCsiHandler({ final: 'n' }, () => true)

    const cached: CachedTerminalView = {
      terminalId: summary.id,
      projectId: summary.projectId,
      hostElement,
      term,
      fitAddon,
      summary,
      appliedSeq: 0,
      lastCols: summary.cols,
      lastRows: summary.rows,
      inputReady: false,
      attached: false,
      syncEpoch: 0,
      bufferedLiveEvents: [],
      activeDisposables: [() => da1.dispose(), () => da2.dispose(), () => dsr.dispose()],
      activeInputChain: Promise.resolve(),
      inputGeneration: 0,
      pendingAckSeq: 0,
      pendingAckBytes: 0,
      callbacks: latestDesired.callbacks,
      remote: latestDesired.remote,
      remotePollInFlight: false,
      remoteFastPollRequested: false,
      remoteIdleDelayMs: REMOTE_POLL_IDLE_MIN_MS,
      remoteInitialSyncDone: false,
      remoteCatchingUp: false,
      remoteSyncedCols: summary.cols,
      remoteSyncedRows: summary.rows,
      remoteSyncedInputEpoch: summary.inputEpoch,
      remotePendingInput: '',
      remotePendingInputBytes: 0,
      remoteInputInFlight: false,
      remoteInputChunkSeq: 0,
      remoteInputEpoch: summary.inputEpoch,
    }

    const mountTarget = desiredAttachments.get(summary.id)
    if (!mountTarget || !mountTarget.slot.isConnected) {
      for (const dispose of cached.activeDisposables) dispose()
      term.dispose()
      return undefined
    }
    for (const other of views.values()) {
      if (other.terminalId !== summary.id && other.attached) {
        detachTerminalView(other.terminalId)
      }
    }
    // Mount hostElement into the connected DOM slot BEFORE term.open() so xterm's
    // DomRenderer WidthCache measures connected glyph widths instead of 0.
    mountTarget.slot.replaceChildren(hostElement)

    try {
      installKeyHandler(cached, mountTarget.platform ?? platform)
      term.open(hostElement)
    } catch (error) {
      for (const dispose of cached.activeDisposables) dispose()
      term.dispose()
      hostElement.remove()
      throw error
    }

    const onDataSub = term.onData((data) => {
      if (data) {
        clearSelectionWithDom(cached)
      }
      sendTerminalInput(cached, data)
    })
    const onNativeCopy = (): void => {
      queueMicrotask(() => {
        if (views.has(summary.id)) {
          clearSelectionWithDom(cached)
        }
      })
    }
    const onNativePaste = (): void => {
      clearSelectionWithDom(cached)
    }
    const onMouseDown = (): void => {
      cancelSelectionCleanupFrame(cached)
    }
    hostElement.addEventListener('copy', onNativeCopy)
    hostElement.addEventListener('paste', onNativePaste)
    hostElement.addEventListener('mousedown', onMouseDown)
    cached.activeDisposables.push(
      () => onDataSub.dispose(),
      () => hostElement.removeEventListener('copy', onNativeCopy),
      () => hostElement.removeEventListener('paste', onNativePaste),
      () => hostElement.removeEventListener('mousedown', onMouseDown),
    )

    views.set(summary.id, cached)
    const currentDesired = desiredAttachments.get(summary.id)
    if (currentDesired && currentDesired.slot.isConnected) {
      return attachExistingView(cached, currentDesired)
    }
    return cached
  })().finally(() => {
    if (inFlightCreations.get(terminalId) === creationPromise) {
      inFlightCreations.delete(terminalId)
    }
  })

  inFlightCreations.set(terminalId, creationPromise)
  return creationPromise
}

export function attachTerminalViewToSlot(
  summary: TerminalSummary,
  slotElement: HTMLDivElement | null,
  platform?: string,
  callbacks: TerminalViewCallbacks = {},
  remote?: RemoteTerminalAttachmentOptions,
): void {
  if (!slotElement) return
  const desired: DesiredAttachment = {
    slot: slotElement,
    summary,
    platform,
    callbacks,
    remote,
  }
  desiredAttachments.set(summary.id, desired)

  const existing = views.get(summary.id)
  if (existing) {
    attachExistingView(existing, desired)
    return
  }

  void createAndAttachView(summary.id, platform).catch((error) => {
    callbacks.onInputError?.({
      kind: 'message',
      message: error instanceof Error ? error.message : 'Failed to initialize terminal display.',
    })
  })
}

export function detachTerminalView(terminalId: string): void {
  desiredAttachments.delete(terminalId)
  const view = views.get(terminalId)
  if (!view) return
  view.attached = false
  view.inputReady = false
  view.remoteInitialSyncDone = false
  view.remoteCatchingUp = false
  view.syncEpoch += 1
  clearRemotePollTimer(view)
  view.remotePollRunner = undefined
  view.remoteFastPollRequested = false
  clearRemotePendingInput(view)
  view.bufferedLiveEvents = []
  flushAckNow(view)
  const subId = view.subscriptionId
  view.subscriptionId = undefined
  if (subId) {
    void window.pact.unsubscribeTerminal({ subscriptionId: subId }).catch(() => undefined)
  }
}

function resetViewSubscriptionCursor(
  view: CachedTerminalView,
  options: { unsubscribeOld: boolean; resetAppliedSeq: boolean },
): void {
  clearRemotePollTimer(view)
  if (view.ackTimer !== undefined) {
    clearTimeout(view.ackTimer)
    view.ackTimer = undefined
  }
  view.pendingAckBytes = 0
  view.pendingAckSeq = 0
  if (options.resetAppliedSeq) {
    view.appliedSeq = 0
    view.term.reset()
    resetXtermSelectionRenderModel(view)
  }
  view.bufferedLiveEvents = []
  view.inputReady = false
  view.syncEpoch += 1
  view.syncingPromise = undefined
  const oldSubId = view.subscriptionId
  view.subscriptionId = undefined
  if (options.unsubscribeOld && oldSubId) {
    void window.pact.unsubscribeTerminal({ subscriptionId: oldSubId }).catch(() => undefined)
  }
}

export function resyncCachedTerminalView(terminalId: string, revokedSubscriptionId?: string): void {
  const view = views.get(terminalId)
  if (!view) return
  if (
    revokedSubscriptionId &&
    view.subscriptionId &&
    view.subscriptionId !== revokedSubscriptionId
  ) {
    return
  }
  // Same worker generation: retain appliedSeq so delta catch-up never duplicates displayed lines.
  resetViewSubscriptionCursor(view, { unsubscribeOld: false, resetAppliedSeq: false })
  if (view.attached) {
    void startSubscribedSync(view, true, false)
  }
}

export function updateCachedTerminalSummary(summary: TerminalSummary): void {
  const desired = desiredAttachments.get(summary.id)
  if (desired) {
    desired.summary = summary
  }
  const view = views.get(summary.id)
  if (view) {
    const wasController = isActiveController(view)
    if (view.remote) {
      const prevInputEpoch = view.summary.inputEpoch
      view.summary = summary
      if (summary.inputEpoch !== prevInputEpoch) {
        clearRemotePendingInput(view)
        view.remoteInitialSyncDone = false
        view.remoteCatchingUp = true
        view.inputReady = false
      }
      syncViewControlMode(view)
      const nowController = isActiveController(view)
      if (!nowController) {
        clearRemotePendingInput(view)
        view.inputReady = false
        applyRemoteGeometry(view, summary.cols, summary.rows)
      } else if (!wasController && view.attached) {
        if (isRemoteViewCaughtUp(view)) {
          view.inputReady = true
          fitAndResizeTerminalView(summary.id)
          view.callbacks.onInputReady?.()
          if (view.remotePendingInput.length > 0 && !view.remoteInputInFlight) {
            void flushRemoteInputQueue(view)
          }
        } else {
          view.inputReady = false
          triggerFastRemotePoll(view, 0)
        }
      }
      return
    }
    const prevState = view.summary.state
    const prevInputEpoch = view.summary.inputEpoch
    view.summary = summary
    syncViewControlMode(view)
    const nowController = isActiveController(view)
    if (!nowController) {
      view.inputGeneration += 1
    }
    if (summary.inputEpoch !== prevInputEpoch) {
      // New worker generation: reset screen/cursor and force full snapshot before incremental deltas.
      view.inputGeneration += 1
      resetViewSubscriptionCursor(view, { unsubscribeOld: true, resetAppliedSeq: true })
      if (!nowController) {
        applyRemoteGeometry(view, summary.cols, summary.rows)
      }
      if (view.attached) {
        void startSubscribedSync(view, true, true)
      }
      return
    }
    if (!nowController) {
      applyRemoteGeometry(view, summary.cols, summary.rows)
      return
    }
    if (view.attached && summary.state === 'running' && !view.inputReady && !view.syncingPromise) {
      void startSubscribedSync(view, !view.subscriptionId)
    }
    if (
      view.attached &&
      summary.state === 'running' &&
      (!wasController ||
        prevState !== 'running' ||
        view.term.cols !== summary.cols ||
        view.term.rows !== summary.rows)
    ) {
      fitAndResizeTerminalView(summary.id)
    }
  }
}

export function fitAndResizeTerminalView(terminalId: string): void {
  const view = views.get(terminalId)
  if (!view || !view.hostElement.isConnected) return
  if (!isActiveController(view)) {
    applyRemoteGeometry(view, view.summary.cols, view.summary.rows)
    return
  }
  if (view.hostElement.offsetWidth <= 0 || view.hostElement.offsetHeight <= 0) return
  try {
    view.fitAddon.fit()
  } catch {
    return
  }
  if (
    !view.term.hasSelection() &&
    (view.hostElement.querySelector('.xterm-selection')?.childElementCount ?? 0) > 0
  ) {
    resetXtermSelectionRenderModel(view)
  }
  const cols = view.term.cols
  const rows = view.term.rows
  if (
    cols >= 2 &&
    rows >= 1 &&
    (cols !== view.lastCols ||
      rows !== view.lastRows ||
      cols !== view.summary.cols ||
      rows !== view.summary.rows)
  ) {
    view.lastCols = cols
    view.lastRows = rows
    void window.pact
      .resizeTerminal({ terminalId, cols, rows })
      .then((res) => {
        if (views.get(terminalId) !== view) return undefined
        if (!res.ok) {
          view.lastCols = view.summary.cols
          view.lastRows = view.summary.rows
          if (view.remote && res.error.code === 'PERMISSION_DENIED') {
            view.callbacks.onRemotePermissionDenied?.('control')
          } else if (view.remote && res.error.code === 'CONFLICT') {
            view.summary = { ...view.summary, controlRole: 'observer' }
            syncViewControlMode(view)
            applyRemoteGeometry(view, view.summary.cols, view.summary.rows)
            view.callbacks.onRemoteSummaryUpdated?.(view.summary)
          }
        } else if (
          res.value.resized &&
          (view.summary.cols !== cols || view.summary.rows !== rows)
        ) {
          view.summary = { ...view.summary, cols, rows }
          if (view.remote) {
            view.remoteSyncedCols = cols
            view.remoteSyncedRows = rows
          }
        }
        return undefined
      })
      .catch(() => {
        if (views.get(terminalId) === view) {
          view.lastCols = view.summary.cols
          view.lastRows = view.summary.rows
        }
      })
  } else if (rows > 0) {
    view.term.refresh(0, rows - 1)
  }
}

export function focusTerminalView(terminalId: string): void {
  const view = views.get(terminalId)
  if (!view || !view.hostElement.isConnected) return
  view.term.focus()
}

export function disposeTerminalView(terminalId: string): void {
  desiredAttachments.delete(terminalId)
  const view = views.get(terminalId)
  if (!view) return
  view.syncEpoch += 1
  clearRemotePollTimer(view)
  view.remotePollRunner = undefined
  view.remoteFastPollRequested = false
  clearRemotePendingInput(view)
  flushAckNow(view)
  cancelSelectionCleanupFrame(view)
  const subId = view.subscriptionId
  view.subscriptionId = undefined
  if (subId) {
    void window.pact.unsubscribeTerminal({ subscriptionId: subId }).catch(() => undefined)
  }
  views.delete(terminalId)
  for (const dispose of view.activeDisposables) dispose()
  view.term.dispose()
  view.hostElement.remove()
}

export function disposeAllTerminalViews(): void {
  desiredAttachments.clear()
  for (const id of Array.from(views.keys())) {
    disposeTerminalView(id)
  }
}

export function disposeProjectTerminalViews(projectId: string): void {
  for (const [id, desired] of desiredAttachments) {
    if (desired.summary.projectId === projectId) {
      desiredAttachments.delete(id)
    }
  }
  for (const [id, view] of views) {
    if (view.projectId === projectId) {
      disposeTerminalView(id)
    }
  }
}
