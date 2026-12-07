import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns2,
  FileDiff,
  Maximize2,
  Minimize2,
  RotateCcw,
  Rows2,
  Space,
  WrapText,
  X,
} from 'lucide-react'
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import {
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  type ProjectFile,
  type SessionDiffPage,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'

import type { DiffHunkState, ProjectDiffViewerHandle } from './ProjectCodeViewer'

import { useI18n } from '../../i18n/LocaleProvider'
import { projectFileLanguage } from './project-file-language'
import { readError } from './useWorkspaceChangesData'
import {
  FILE_KIND_BADGE,
  getFileKindBadgeLabel,
  putBoundedPreviewCache,
  splitFilePath,
} from './workspace-changes-helpers'

const ProjectCodeViewer = lazy(async () => {
  const module = await import('./ProjectCodeViewer')
  return { default: module.ProjectCodeViewer }
})
const ProjectDiffViewer = lazy(async () => {
  const module = await import('./ProjectCodeViewer')
  return { default: module.ProjectDiffViewer }
})

export class SavedCodeBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey: string },
  { failed: boolean; failedKey?: string | undefined }
> {
  override state: { failed: boolean; failedKey?: string | undefined } = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { failed: boolean; failedKey?: string | undefined },
  ): { failed: boolean; failedKey?: string | undefined } | null {
    if (state.failed && state.failedKey === undefined) {
      return { failed: true, failedKey: props.resetKey }
    }
    if (state.failed && state.failedKey !== props.resetKey) {
      return { failed: false, failedKey: undefined }
    }
    return null
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function findOpenModalDialog(): HTMLElement | null {
  try {
    const modal = document.querySelector<HTMLElement>('dialog:modal')
    if (modal) return modal
  } catch {
    // Fallback for test environments (e.g., jsdom) where CSS `:modal` is unsupported.
  }
  return document.querySelector<HTMLElement>('dialog[open][aria-modal="true"]')
}

export function isDiffPanelShortcutBlocked(
  panel: HTMLElement | null,
  event: KeyboardEvent,
  options?: { allowEditableTarget?: boolean | undefined },
): boolean {
  if (event.defaultPrevented) return true
  if (!panel || panel.closest('[hidden], [inert]')) return true
  const modal = findOpenModalDialog()
  if (modal && !modal.contains(panel)) return true
  if (options?.allowEditableTarget) return false
  const target = event.target
  if (target instanceof HTMLElement && !target.closest('.monaco-editor')) {
    if (
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'INPUT' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable ||
      target.closest('.xterm')
    ) {
      return true
    }
  }
  return false
}

interface SessionPreviewEntry {
  key: string
  preview?: WorkspaceChangeFilePreview | undefined
  error?: { message: string; retryable: boolean } | undefined
}

function useSessionDiffSidePreview(
  sessionId: string,
  path: string | undefined,
  side: 'before' | 'after',
  refreshToken: string | number,
  cache: ReadonlyMap<string, SessionPreviewEntry>,
  onCache: (key: string, entry: SessionPreviewEntry) => void,
  onEvict: (key: string) => void,
  enabled: boolean,
): SessionPreviewEntry & { loading: boolean; retry: () => void } {
  const { t } = useI18n()
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([sessionId, path ?? '', side, refreshToken, attempt])
  const cached = enabled && path ? cache.get(key) : undefined
  const [read, setRead] = useState<SessionPreviewEntry>({ key })

  useEffect(() => {
    if (!enabled || !path || cached || typeof window.pact?.readSessionDiffFile !== 'function') {
      return undefined
    }
    let cancelled = false
    const fail = (message: string, retryable: boolean): void => {
      if (!cancelled) setRead({ key, error: { message, retryable } })
    }
    const timeout = window.setTimeout(() => {
      fail(t('changes.preview.timeout'), true)
      cancelled = true
    }, WORKSPACE_OPERATION_TIMEOUT_MS)

    const loadPreview = async (): Promise<void> => {
      try {
        const result = await window.pact.readSessionDiffFile?.({
          sessionId,
          path,
          side,
          target: 'working_tree',
        })
        if (!result) return
        if (cancelled) return
        if (!result.ok) {
          fail(
            result.error.message,
            result.error.code === 'TIMEOUT' || result.error.code === 'RUNTIME_UNAVAILABLE',
          )
          return
        }
        const entry: SessionPreviewEntry = { key, preview: result.value }
        if (
          result.value.status === 'available' ||
          (result.value.reason !== 'temporary_io' && result.value.reason !== 'not_final')
        ) {
          onCache(key, entry)
        }
        setRead(entry)
      } catch {
        fail(t('changes.preview.load_error'), true)
      } finally {
        window.clearTimeout(timeout)
      }
    }
    void loadPreview()

    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [sessionId, path, side, key, enabled, cached, onCache, t])

  const active = cached ?? (read.key === key ? read : { key })
  return {
    ...active,
    loading: enabled && Boolean(path) && !active.preview && !active.error,
    retry: () => {
      onEvict(key)
      setAttempt((value) => value + 1)
    },
  }
}

export function WorkspaceChangesScopeBar({
  scope,
  wholeSessionCount,
  expanded,
  replyTabId,
  sessionTabId,
  replyPanelId,
  sessionPanelId,
  onScopeChange,
  onExpandedChange,
  onClose,
}: {
  scope: 'reply' | 'session'
  wholeSessionCount: number | null
  expanded: boolean
  replyTabId?: string | undefined
  sessionTabId?: string | undefined
  replyPanelId?: string | undefined
  sessionPanelId?: string | undefined
  onScopeChange: (scope: 'reply' | 'session') => void
  onExpandedChange: (expanded: boolean) => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const replyTabRef = useRef<HTMLButtonElement>(null)
  const sessionTabRef = useRef<HTMLButtonElement>(null)

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    let nextScope: 'reply' | 'session' | undefined
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      nextScope = scope === 'reply' ? 'session' : 'reply'
    } else if (event.key === 'Home') {
      nextScope = 'reply'
    } else if (event.key === 'End') {
      nextScope = 'session'
    }
    if (!nextScope) return
    event.preventDefault()
    if (nextScope !== scope) onScopeChange(nextScope)
    const targetRef = nextScope === 'reply' ? replyTabRef : sessionTabRef
    targetRef.current?.focus()
  }

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 bg-surface-muted/70 px-3 pt-2 pb-2">
      <div
        className="inline-flex items-center gap-0.5 rounded-xl border border-border bg-surface p-0.5 text-caption"
        role="tablist"
        aria-label={t('changes.scope_aria')}
      >
        <button
          ref={replyTabRef}
          id={replyTabId}
          type="button"
          role="tab"
          aria-selected={scope === 'reply'}
          aria-controls={replyPanelId}
          tabIndex={scope === 'reply' ? 0 : -1}
          onClick={() => onScopeChange('reply')}
          onKeyDown={handleTabKeyDown}
          className={`h-6 cursor-pointer rounded-[10px] px-2.5 font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
            scope === 'reply'
              ? 'bg-surface-raised text-primary shadow-sheet'
              : 'text-secondary hover:text-primary'
          }`}
        >
          {t('changes.scope.reply')}
        </button>
        <button
          ref={sessionTabRef}
          id={sessionTabId}
          type="button"
          role="tab"
          aria-selected={scope === 'session'}
          aria-controls={sessionPanelId}
          tabIndex={scope === 'session' ? 0 : -1}
          onClick={() => onScopeChange('session')}
          onKeyDown={handleTabKeyDown}
          className={`h-6 cursor-pointer rounded-[10px] px-2.5 font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
            scope === 'session'
              ? 'bg-surface-raised text-primary shadow-sheet'
              : 'text-secondary hover:text-primary'
          }`}
        >
          {t('changes.scope.session')}
          {wholeSessionCount !== null && wholeSessionCount > 0 ? (
            <span className="ml-1 font-mono tabular-nums opacity-70">{wholeSessionCount}</span>
          ) : null}
        </button>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          type="button"
          aria-label={
            expanded ? t('changes.preview.restore_aria') : t('changes.preview.expand_aria')
          }
          title={expanded ? t('file.preview.restore_title') : t('file.preview.expand_title')}
          onClick={() => onExpandedChange(!expanded)}
        >
          {expanded ? (
            <Minimize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          ) : (
            <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          )}
        </button>
        <button
          className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          type="button"
          aria-label={t('changes.preview.close_aria')}
          title={t('file.preview.close_title')}
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
    </div>
  )
}

export interface DiffViewerPreferences {
  readonly split: boolean
  readonly wordWrap: boolean
  readonly ignoreWhitespace: boolean
}

export const DEFAULT_DIFF_VIEWER_PREFERENCES: DiffViewerPreferences = {
  split: true,
  wordWrap: false,
  ignoreWhitespace: false,
}

function diffControlButtonClass(active: boolean): string {
  return `pact-pressable grid size-5.5 cursor-pointer place-items-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40 ${
    active ? 'bg-accent-soft text-focus' : 'text-secondary hover:bg-row-hover hover:text-primary'
  }`
}

export function DiffControlsStrip({
  prefs,
  hunkState,
  onChangePrefs,
  onGoToHunk,
}: {
  prefs: DiffViewerPreferences
  hunkState: DiffHunkState
  onChangePrefs: (updater: (current: DiffViewerPreferences) => DiffViewerPreferences) => void
  onGoToHunk: (direction: -1 | 1) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      className="flex shrink-0 items-center gap-0.5"
      role="toolbar"
      aria-label={t('changes.controls.toolbar_aria')}
    >
      {hunkState.total > 0 ? (
        <>
          <button
            type="button"
            aria-label={t('changes.controls.prev_aria')}
            title={t('changes.controls.prev_title')}
            onClick={() => onGoToHunk(-1)}
            className={diffControlButtonClass(false)}
          >
            <ChevronUp aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
          </button>
          <span
            className="min-w-7 text-center font-mono text-[10px] tabular-nums text-secondary"
            aria-live="polite"
          >
            {hunkState.currentIndex >= 0
              ? `${hunkState.currentIndex + 1}/${hunkState.total}`
              : `0/${hunkState.total}`}
          </span>
          <button
            type="button"
            aria-label={t('changes.controls.next_aria')}
            title={t('changes.controls.next_title')}
            onClick={() => onGoToHunk(1)}
            className={diffControlButtonClass(false)}
          >
            <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
          </button>
          <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-border" />
        </>
      ) : null}
      <button
        type="button"
        aria-label={
          prefs.split ? t('changes.controls.to_unified_aria') : t('changes.controls.to_split_aria')
        }
        aria-pressed={prefs.split}
        title={
          prefs.split ? t('changes.controls.split_title') : t('changes.controls.unified_title')
        }
        onClick={() => onChangePrefs((current) => ({ ...current, split: !current.split }))}
        className={diffControlButtonClass(prefs.split)}
      >
        {prefs.split ? (
          <Columns2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        ) : (
          <Rows2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        )}
      </button>
      <button
        type="button"
        aria-label={t('changes.controls.wrap_aria')}
        aria-pressed={prefs.wordWrap}
        title={prefs.wordWrap ? t('changes.controls.wrap_on') : t('changes.controls.wrap_off')}
        onClick={() => onChangePrefs((current) => ({ ...current, wordWrap: !current.wordWrap }))}
        className={diffControlButtonClass(prefs.wordWrap)}
      >
        <WrapText aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
      </button>
      <button
        type="button"
        aria-label={t('changes.controls.ignore_ws_aria')}
        aria-pressed={prefs.ignoreWhitespace}
        title={
          prefs.ignoreWhitespace
            ? t('changes.controls.ignore_ws_on')
            : t('changes.controls.ignore_ws_aria')
        }
        onClick={() =>
          onChangePrefs((current) => ({
            ...current,
            ignoreWhitespace: !current.ignoreWhitespace,
          }))
        }
        className={diffControlButtonClass(prefs.ignoreWhitespace)}
      >
        <Space aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
      </button>
    </div>
  )
}

export function WholeSessionDiffView({
  sessionId,
  preferredPath,
  refreshToken = 0,
  titleId,
  panelId,
  labelledById,
  diffPrefs,
  onChangeDiffPrefs,
  onFileCountChange,
  onRequestRevertAll,
}: {
  sessionId: string
  preferredPath?: string | undefined
  refreshToken?: string | number | undefined
  titleId?: string | undefined
  panelId?: string | undefined
  labelledById?: string | undefined
  diffPrefs: DiffViewerPreferences
  onChangeDiffPrefs: (updater: (current: DiffViewerPreferences) => DiffViewerPreferences) => void
  onFileCountChange?: ((count: number | null) => void) | undefined
  onRequestRevertAll?: ((baselineCheckpointId: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const bridgeAvailable = typeof window.pact?.readSessionDiff === 'function'
  const [reloadNonce, setReloadNonce] = useState(0)
  const loadKey = `${sessionId}:${refreshToken}:${reloadNonce}:${diffPrefs.ignoreWhitespace ? 'ws1' : 'ws0'}`
  const [diffState, setDiffState] = useState<{
    key: string
    page?: SessionDiffPage | undefined
    files: WorkspaceFileChange[]
    nextPath: string | null
    error?: string | undefined
  }>({ key: '', files: [], nextPath: null })
  const [loadMoreState, setLoadMoreState] = useState<{
    key: string
    loading: boolean
    error?: string | undefined
  }>({ key: '', loading: false })
  const loadingMore = loadMoreState.key === loadKey && loadMoreState.loading
  const loadMoreError = loadMoreState.key === loadKey ? loadMoreState.error : undefined
  const [selectedPath, setSelectedPath] = useState<string | undefined>(preferredPath)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [mode, setMode] = useState<'diff' | 'after'>('diff')
  const [hunkState, setHunkState] = useState<DiffHunkState>({ currentIndex: -1, total: 0 })
  const rootRef = useRef<HTMLDivElement>(null)
  const diffViewerRef = useRef<ProjectDiffViewerHandle | null>(null)
  const loadKeyRef = useRef(loadKey)
  const mountedRef = useRef(true)
  useLayoutEffect(() => {
    loadKeyRef.current = loadKey
  }, [loadKey])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const cacheScopeKey = `${sessionId}:${refreshToken}`
  const [previewCacheState, setPreviewCacheState] = useState<{
    scopeKey: string
    entries: ReadonlyMap<string, SessionPreviewEntry>
  }>(() => ({ scopeKey: cacheScopeKey, entries: new Map() }))
  if (previewCacheState.scopeKey !== cacheScopeKey) {
    setPreviewCacheState({ scopeKey: cacheScopeKey, entries: new Map() })
  }
  const previewCache =
    previewCacheState.scopeKey === cacheScopeKey
      ? previewCacheState.entries
      : new Map<string, SessionPreviewEntry>()

  const drawerId = useId()
  const modeGroupRef = useRef<HTMLDivElement>(null)
  const modeIndicatorRef = useRef<HTMLSpanElement>(null)
  const modeButtonRefs = useRef(new Map<'diff' | 'after', HTMLButtonElement | null>())

  useEffect(() => {
    if (!bridgeAvailable || typeof window.pact?.readSessionDiff !== 'function') return undefined
    let cancelled = false
    const key = loadKey
    const loadDiff = async (): Promise<void> => {
      try {
        const result = await window.pact.readSessionDiff?.({
          sessionId,
          target: 'working_tree',
          ignoreWhitespace: diffPrefs.ignoreWhitespace,
        })
        if (!result) return
        if (cancelled) return
        if (!result.ok) {
          setDiffState({ key, files: [], nextPath: null, error: result.error.message })
          onFileCountChange?.(null)
          return
        }
        const nextPage = result.value
        setDiffState({
          key,
          page: nextPage,
          files: nextPage.files,
          nextPath: nextPage.nextPath,
        })
        onFileCountChange?.(nextPage.unavailableReason ? null : nextPage.fileCount)
        setSelectedPath((current) => {
          if (current && nextPage.files.some((item) => item.path === current)) return current
          if (preferredPath && nextPage.files.some((item) => item.path === preferredPath)) {
            return preferredPath
          }
          return nextPage.files[0]?.path
        })
      } catch {
        if (!cancelled) {
          setDiffState({
            key,
            files: [],
            nextPath: null,
            error: t('changes.session.load_error'),
          })
          onFileCountChange?.(null)
        }
      }
    }
    void loadDiff()
    return () => {
      cancelled = true
    }
  }, [
    bridgeAvailable,
    sessionId,
    loadKey,
    preferredPath,
    onFileCountChange,
    diffPrefs.ignoreWhitespace,
    t,
  ])

  const settled = diffState.key === loadKey
  const loading = bridgeAvailable && !settled
  const page = settled ? diffState.page : undefined
  const files = settled ? diffState.files : []
  const nextPath = settled ? diffState.nextPath : null
  const error = !bridgeAvailable
    ? t('changes.session.unavailable_bridge')
    : settled
      ? diffState.error
      : undefined

  const loadMore = async (): Promise<void> => {
    if (
      !nextPath ||
      loadingMore ||
      files.length >= WORKSPACE_CHANGE_FILES ||
      typeof window.pact?.readSessionDiff !== 'function'
    ) {
      return
    }
    const key = loadKey
    setLoadMoreState({ key, loading: true })
    try {
      const result = await window.pact.readSessionDiff?.({
        sessionId,
        afterPath: nextPath,
        target: 'working_tree',
        ignoreWhitespace: diffPrefs.ignoreWhitespace,
      })
      if (!mountedRef.current || loadKeyRef.current !== key) return
      if (!result) {
        setLoadMoreState({ key, loading: false })
        return
      }
      if (!result.ok) {
        setLoadMoreState({ key, loading: false, error: result.error.message })
        return
      }
      setDiffState((current) => {
        if (current.key !== key) return current
        const seen = new Set(current.files.map((item) => item.path))
        const appended = result.value.files.filter((item) => !seen.has(item.path))
        return {
          ...current,
          files: [...current.files, ...appended],
          nextPath: result.value.nextPath,
        }
      })
      setLoadMoreState({ key, loading: false })
    } catch {
      if (!mountedRef.current || loadKeyRef.current !== key) return
      setLoadMoreState({
        key,
        loading: false,
        error: t('changes.session.load_more_error'),
      })
    }
  }

  const cachePreview = useCallback((entryKey: string, entry: SessionPreviewEntry) => {
    setPreviewCacheState((current) => ({
      ...current,
      entries: putBoundedPreviewCache(current.entries, entryKey, entry),
    }))
  }, [])
  const evictPreview = useCallback((entryKey: string) => {
    setPreviewCacheState((current) => {
      if (!current.entries.has(entryKey)) return current
      const next = new Map(current.entries)
      next.delete(entryKey)
      return { ...current, entries: next }
    })
  }, [])

  const activeFile = files.find((item) => item.path === selectedPath) ?? files[0]
  const activePath = activeFile?.path
  const activeIndex = activePath ? files.findIndex((item) => item.path === activePath) : -1
  const prevPath = activeIndex > 0 ? files[activeIndex - 1]?.path : undefined
  const nextFilePath =
    activeIndex >= 0 && activeIndex + 1 < files.length ? files[activeIndex + 1]?.path : undefined

  const beforeRead = useSessionDiffSidePreview(
    sessionId,
    activePath,
    'before',
    refreshToken,
    previewCache,
    cachePreview,
    evictPreview,
    Boolean(activePath) && mode === 'diff',
  )
  const afterRead = useSessionDiffSidePreview(
    sessionId,
    activePath,
    'after',
    refreshToken,
    previewCache,
    cachePreview,
    evictPreview,
    Boolean(activePath),
  )

  useLayoutEffect(() => {
    const syncIndicator = (): void => {
      const indicator = modeIndicatorRef.current
      const activeButton = modeButtonRefs.current.get(mode)
      if (!indicator || !activeButton) {
        if (indicator) indicator.style.opacity = '0'
        return
      }
      indicator.style.opacity = activeButton.offsetWidth > 0 ? '1' : '0'
      indicator.style.width = `${activeButton.offsetWidth}px`
      indicator.style.transform = `translate3d(${activeButton.offsetLeft}px, 0, 0)`
    }
    syncIndicator()
    const group = modeGroupRef.current
    if (!group || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(syncIndicator)
    observer.observe(group)
    return () => observer.disconnect()
  }, [mode])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && drawerOpen) {
        if (isDiffPanelShortcutBlocked(rootRef.current, event, { allowEditableTarget: true })) {
          return
        }
        event.preventDefault()
        setDrawerOpen(false)
        return
      }
      const isAltOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      const isPrev = isAltOnly && (event.code === 'BracketLeft' || event.key === '[')
      const isNext = isAltOnly && (event.code === 'BracketRight' || event.key === ']')
      const isPrevHunk =
        mode === 'diff' &&
        ((isAltOnly && event.key === 'ArrowUp') ||
          (!event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            event.shiftKey &&
            event.key === 'F7'))
      const isNextHunk =
        mode === 'diff' &&
        ((isAltOnly && event.key === 'ArrowDown') ||
          (!event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            event.key === 'F7'))
      if (!isPrev && !isNext && !isPrevHunk && !isNextHunk) return
      if (isDiffPanelShortcutBlocked(rootRef.current, event)) return
      if (isPrev && prevPath) {
        event.preventDefault()
        setSelectedPath(prevPath)
      } else if (isNext && nextFilePath) {
        event.preventDefault()
        setSelectedPath(nextFilePath)
      } else if (isPrevHunk) {
        event.preventDefault()
        diffViewerRef.current?.goToHunk(-1)
      } else if (isNextHunk) {
        event.preventDefault()
        diffViewerRef.current?.goToHunk(1)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [drawerOpen, mode, prevPath, nextFilePath])

  const beforeFile: ProjectFile | undefined =
    beforeRead.preview?.status === 'available' ? beforeRead.preview.file : undefined
  const afterFile: ProjectFile | undefined =
    afterRead.preview?.status === 'available' ? afterRead.preview.file : undefined
  const displayFile = mode === 'after' ? afterFile : (afterFile ?? beforeFile)
  const previewLoading =
    mode === 'diff' ? beforeRead.loading || afterRead.loading : afterRead.loading
  const beforeError = mode === 'diff' ? readError(beforeRead, t) : undefined
  const afterError = readError(afterRead, t)
  const previewError = mode === 'diff' ? (afterError ?? beforeError) : afterError

  const totalCount = page?.fileCount ?? files.length
  const badge = activeFile ? FILE_KIND_BADGE[activeFile.kind] : undefined
  const activeSplit = activePath ? splitFilePath(activePath) : undefined
  const canRevertAll = Boolean(
    onRequestRevertAll && page?.baselineCheckpointId && totalCount > 0 && !page.unavailableReason,
  )

  return (
    <div
      ref={rootRef}
      id={panelId}
      role={panelId ? 'tabpanel' : undefined}
      aria-labelledby={labelledById}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* Row 2 + Row 3 inside the same header surface */}
      <div className="shrink-0 space-y-2 border-b border-border bg-surface-muted/70 px-3 pt-0 pb-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            id={titleId}
            aria-expanded={files.length > 0 ? drawerOpen : undefined}
            aria-controls={files.length > 0 ? drawerId : undefined}
            disabled={files.length === 0}
            title={activePath ?? t('changes.no_changed_files')}
            onClick={() => setDrawerOpen((open) => !open)}
            className="pact-pressable flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface-raised px-2.5 text-left text-caption transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-60"
          >
            {badge && activeFile ? (
              <span
                className={`inline-grid size-5 shrink-0 place-items-center rounded-md font-mono text-[10px] font-semibold ${badge.className}`}
                aria-label={getFileKindBadgeLabel(activeFile.kind, t)}
              >
                {badge.code}
              </span>
            ) : (
              <FileDiff
                aria-hidden="true"
                className="size-3.5 shrink-0 text-secondary"
                strokeWidth={1.75}
              />
            )}
            <span className="min-w-0 truncate font-mono font-medium text-primary">
              {activeSplit
                ? activeSplit.name
                : loading
                  ? t('changes.loading')
                  : t('changes.no_changed_files')}
            </span>
            {totalCount > 0 ? (
              <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-tertiary">
                <span>
                  {activeIndex >= 0 ? `${activeIndex + 1} / ${totalCount}` : `${totalCount}`}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className={`size-3.5 transition-transform duration-200 ease-[var(--ease-silk-out)] ${drawerOpen ? 'rotate-180' : ''}`}
                  strokeWidth={1.8}
                />
              </span>
            ) : null}
          </button>

          <button
            type="button"
            aria-label={t('changes.prev_file_aria')}
            title={
              prevPath
                ? t('changes.prev_file_title', { path: prevPath })
                : t('changes.first_file_title')
            }
            disabled={!prevPath}
            onClick={() => {
              if (prevPath) setSelectedPath(prevPath)
            }}
            className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg border border-border bg-surface-raised text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label={t('changes.next_file_aria')}
            title={
              nextFilePath
                ? t('changes.next_file_title', { path: nextFilePath })
                : t('changes.last_file_title')
            }
            disabled={!nextFilePath}
            onClick={() => {
              if (nextFilePath) setSelectedPath(nextFilePath)
            }}
            className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg border border-border bg-surface-raised text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            <ChevronRight aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* File Dropdown Drawer */}
        <div
          id={drawerId}
          aria-hidden={!drawerOpen}
          inert={!drawerOpen}
          className={`grid transition-[grid-template-rows,opacity] duration-250 ease-[var(--ease-silk-out)] motion-reduce:transition-opacity motion-reduce:duration-100 ${
            drawerOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
          }`}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="max-h-56 space-y-0.5 overflow-y-auto rounded-xl border border-border bg-surface-raised p-1 text-caption shadow-sm">
              {files.map((file) => {
                const itemBadge = FILE_KIND_BADGE[file.kind]
                const { name, directory } = splitFilePath(file.path)
                const selected = file.path === activePath
                return (
                  <button
                    key={file.path}
                    type="button"
                    tabIndex={drawerOpen ? 0 : -1}
                    aria-current={selected ? 'true' : undefined}
                    title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                    onClick={() => {
                      setSelectedPath(file.path)
                      setDrawerOpen(false)
                    }}
                    className={`relative flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                      selected ? 'bg-accent-soft' : 'hover:bg-row-hover'
                    }`}
                  >
                    <span
                      className={`inline-grid size-4 shrink-0 place-items-center rounded font-mono text-[10px] font-semibold ${itemBadge.className}`}
                      aria-label={getFileKindBadgeLabel(file.kind, t)}
                    >
                      {itemBadge.code}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-mono font-medium text-primary">{name}</span>
                      {directory ? (
                        <span className="ml-1.5 font-mono text-[11px] text-tertiary">
                          {directory}
                        </span>
                      ) : null}
                    </span>
                    {file.additions !== null && file.deletions !== null ? (
                      <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                        <span className="text-diff-added-foreground">+{file.additions}</span>
                        <span className="text-diff-removed-foreground">−{file.deletions}</span>
                      </span>
                    ) : null}
                  </button>
                )
              })}
              {loadMoreError ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-status-warning-foreground"
                >
                  <span className="min-w-0 flex-1 truncate">{loadMoreError}</span>
                  <button
                    type="button"
                    tabIndex={drawerOpen ? 0 : -1}
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                    className="pact-pressable shrink-0 cursor-pointer rounded-md px-2 py-0.5 font-medium text-primary hover:bg-surface-raised disabled:opacity-50"
                  >
                    {t('side_chats.retry')}
                  </button>
                </div>
              ) : nextPath ? (
                <button
                  type="button"
                  tabIndex={drawerOpen ? 0 : -1}
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-50"
                >
                  {loadingMore ? t('changes.loading_more') : t('changes.load_more_files')}
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {/* Row 3: ONLY Diff | After on left, and Revert all on right (ZERO Latest checkpoint pill, ZERO -w button) */}
        <div className="flex items-center justify-between gap-2 text-caption">
          <div
            ref={modeGroupRef}
            className="relative inline-flex items-center gap-0.5 rounded-xl border border-border bg-surface p-0.5"
          >
            <span
              ref={modeIndicatorRef}
              aria-hidden="true"
              className="pact-inspector-tab-indicator"
              style={{ opacity: 0 }}
            />
            {(['diff', 'after'] as const).map((option) => (
              <button
                key={option}
                ref={(node) => {
                  modeButtonRefs.current.set(option, node)
                }}
                type="button"
                aria-pressed={mode === option}
                onClick={() => setMode(option)}
                className={`relative z-10 h-6 cursor-pointer rounded-[10px] px-2.5 text-caption font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                  mode === option ? 'text-primary' : 'text-secondary hover:text-primary'
                }`}
              >
                {option === 'diff' ? t('changes.mode.diff') : t('changes.mode.after')}
              </button>
            ))}
          </div>

          {canRevertAll && page?.baselineCheckpointId ? (
            <button
              type="button"
              title={t('changes.revert_all_title')}
              onClick={() => onRequestRevertAll?.(page.baselineCheckpointId!)}
              className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            >
              <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              <span>{t('changes.revert_all')}</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* File Path & Compact Diff Controls Subheader */}
      {activePath ? (
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-3 text-[11px] text-tertiary">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 truncate font-mono" title={activePath}>
              {activePath}
            </span>
            {activeFile && activeFile.additions !== null && activeFile.deletions !== null ? (
              <span className="flex shrink-0 items-center gap-1 font-mono tabular-nums">
                <span className="text-diff-added-foreground">+{activeFile.additions}</span>
                <span className="text-diff-removed-foreground">−{activeFile.deletions}</span>
              </span>
            ) : null}
          </div>
          {mode === 'diff' && beforeFile && afterFile ? (
            <DiffControlsStrip
              prefs={diffPrefs}
              hunkState={hunkState}
              onChangePrefs={onChangeDiffPrefs}
              onGoToHunk={(direction) => diffViewerRef.current?.goToHunk(direction)}
            />
          ) : null}
        </div>
      ) : null}

      {/* Viewport */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        {loading ? (
          <div
            className="grid min-h-0 flex-1 place-items-center text-caption text-secondary"
            aria-busy="true"
          >
            {t('changes.session.loading')}
          </div>
        ) : error || page?.unavailableReason ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-section" role="alert">
            <div className="w-full max-w-72 text-center">
              <AlertTriangle
                aria-hidden="true"
                className="mx-auto size-5 text-status-warning-foreground"
                strokeWidth={1.75}
              />
              <h3 className="mt-group text-body font-medium text-primary">
                {t('changes.session.unavailable_title')}
              </h3>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                {error ?? page?.unavailableReason}
              </p>
              {error ? (
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="pact-pressable mt-section inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border px-3 text-caption font-medium text-primary hover:bg-surface-muted"
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  {t('common.retry')}
                </button>
              ) : null}
            </div>
          </div>
        ) : files.length === 0 ? (
          <div className="grid min-h-0 flex-1 place-items-center p-section text-center text-caption text-secondary">
            <div>
              <p className="font-medium text-primary">{t('changes.session.empty_title')}</p>
              <p className="mt-1 text-tertiary">{t('changes.session.empty_desc')}</p>
            </div>
          </div>
        ) : previewLoading ? (
          <div
            className="grid min-h-0 flex-1 place-items-center text-caption text-secondary"
            aria-busy="true"
          >
            {t('changes.session.loading_file_diff')}
          </div>
        ) : previewError ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-section" role="alert">
            <div className="w-full max-w-72 text-center">
              <AlertTriangle
                aria-hidden="true"
                className="mx-auto size-5 text-status-warning-foreground"
                strokeWidth={1.75}
              />
              <h3 className="mt-group text-body font-medium text-primary">
                {t('changes.preview.unavailable_title')}
              </h3>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                {previewError.message}
              </p>
              {previewError.retryable ? (
                <button
                  type="button"
                  onClick={() => {
                    beforeRead.retry()
                    afterRead.retry()
                  }}
                  className="pact-pressable mt-section inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border px-3 text-caption font-medium text-primary hover:bg-surface-muted"
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  {t('common.retry')}
                </button>
              ) : null}
            </div>
          </div>
        ) : displayFile && activePath ? (
          <SavedCodeBoundary
            resetKey={`${sessionId}:${activePath}:${mode}:${beforeFile?.contentHash ?? ''}:${afterFile?.contentHash ?? ''}`}
            fallback={
              <div
                className="flex min-h-0 flex-1 items-center justify-center p-section"
                role="alert"
              >
                <div className="w-full max-w-72 text-center">
                  <AlertTriangle
                    aria-hidden="true"
                    className="mx-auto size-5 text-status-warning-foreground"
                    strokeWidth={1.75}
                  />
                  <h3 className="mt-group text-body font-medium text-primary">
                    {t('changes.code_viewer.unavailable_title')}
                  </h3>
                  <p className="mt-1 text-caption leading-relaxed text-secondary">
                    {t('changes.code_viewer.unavailable_desc')}
                  </p>
                </div>
              </div>
            }
          >
            <Suspense
              fallback={
                <div
                  className="grid h-full place-items-center text-caption text-secondary"
                  aria-busy="true"
                >
                  {t('file.code_viewer.loading')}
                </div>
              }
            >
              {mode === 'diff' && beforeFile && afterFile ? (
                <ProjectDiffViewer
                  path={`session-diff/${sessionId}/${activePath}`}
                  before={beforeFile.content}
                  after={afterFile.content}
                  beforeContentHash={beforeFile.contentHash}
                  afterContentHash={afterFile.contentHash}
                  language={projectFileLanguage(activePath) ?? 'plaintext'}
                  renderSideBySide={diffPrefs.split}
                  wordWrap={diffPrefs.wordWrap}
                  ignoreWhitespace={diffPrefs.ignoreWhitespace}
                  viewerRef={diffViewerRef}
                  onHunkStateChange={setHunkState}
                />
              ) : (
                <ProjectCodeViewer
                  path={`session-diff/${sessionId}/${activePath}`}
                  content={displayFile.content}
                  contentHash={displayFile.contentHash}
                  language={projectFileLanguage(activePath) ?? 'plaintext'}
                  wordWrap={diffPrefs.wordWrap}
                />
              )}
            </Suspense>
          </SavedCodeBoundary>
        ) : null}
      </div>
    </div>
  )
}
