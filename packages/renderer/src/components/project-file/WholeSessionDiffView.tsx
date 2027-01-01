import type * as monaco from 'monaco-editor/editor/editor.api.js'

import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns2,
  FileDiff,
  History,
  Maximize2,
  Minimize2,
  RefreshCw,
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

import type { I18nRuntime } from '@pact/i18n'

import {
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  type FileCommentAnchor,
  type ProjectFile,
  type SessionDiffPage,
  type SessionLineOrigins,
  type SessionLineOriginsReasonCode,
  type WorkingTreeDiffPage,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'

import type {
  CodeCommentSelection,
  DiffHunkState,
  ProjectDiffViewerHandle,
} from './ProjectCodeViewer'
import type { FileCommentSaveOutcome } from './ProjectFilePanel'

import { useKeybinding } from '../../app/keybindings/KeybindingsProvider'
import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { OpenInSplitButton } from './OpenInSplitButton'
import { projectFileLanguage } from './project-file-language'
import { readError } from './useWorkspaceChangesData'
import { LineOriginPopoverCard, useMonacoLineOrigins } from './WholeSessionLineOrigins'
import { WholeSessionRangeMenu, type WholeSessionRangeSelection } from './WholeSessionRangeMenu'
import {
  FILE_KIND_BADGE,
  getFileKindBadgeLabel,
  putBoundedPreviewCache,
  splitFilePath,
  type WorkspaceChangesCommentOptions,
} from './workspace-changes-helpers'

const LINE_ORIGINS_REASON_KEYS = {
  non_git: 'changes.origins.reason.non_git',
  file_missing: 'changes.origins.reason.file_missing',
  binary_file: 'changes.origins.reason.binary_file',
  too_large: 'changes.origins.reason.too_large',
  too_many_lines: 'changes.origins.reason.too_many_lines',
  cancelled: 'changes.origins.reason.cancelled',
  timed_out: 'changes.origins.reason.timed_out',
  checkpoint_unavailable: 'changes.origins.reason.checkpoint_unavailable',
  edit_distance_exceeded: 'changes.origins.reason.edit_distance_exceeded',
  blob_budget_exceeded: 'changes.origins.reason.blob_budget_exceeded',
  history_truncated: 'changes.origins.reason.history_truncated',
  unavailable: 'changes.origins.reason.unavailable',
} as const satisfies Record<SessionLineOriginsReasonCode, Parameters<I18nRuntime['t']>[0]>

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
  if (target instanceof HTMLElement) {
    const isMonacoHiddenInput =
      Boolean(target.closest('.monaco-editor')) &&
      (target.classList.contains('inputarea') ||
        target.getAttribute('aria-label') === 'Monaco hidden input')
    if (
      !isMonacoHiddenInput &&
      (target.tagName === 'TEXTAREA' ||
        target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable ||
        Boolean(target.closest('.xterm')))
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

export type WorkspaceChangesScope = 'reply' | 'session' | 'uncommitted'

const UNCOMMITTED_FOCUS_REFRESH_THROTTLE_MS = 1_500

function sessionDiffTargetFor(rangeSelection: WholeSessionRangeSelection | null) {
  return rangeSelection
    ? ({
        target: 'checkpoint_range',
        fromCheckpointId: rangeSelection.fromCheckpointId,
        toCheckpointId: rangeSelection.toCheckpointId,
      } as const)
    : ({ target: 'working_tree' } as const)
}

function useDiffSidePreview(
  source: 'session' | 'uncommitted',
  sessionId: string,
  path: string | undefined,
  side: 'before' | 'after',
  refreshToken: string | number,
  cache: ReadonlyMap<string, SessionPreviewEntry>,
  onCache: (key: string, entry: SessionPreviewEntry) => void,
  onEvict: (key: string) => void,
  enabled: boolean,
  rangeSelection: WholeSessionRangeSelection | null = null,
): SessionPreviewEntry & { loading: boolean; retry: () => void } {
  const { t } = useI18n()
  const [attempt, setAttempt] = useState(0)
  const rangeKey = rangeSelection
    ? `${rangeSelection.fromCheckpointId}:${rangeSelection.toCheckpointId ?? 'live'}`
    : 'all'
  const key = JSON.stringify([source, sessionId, path ?? '', side, rangeKey, refreshToken, attempt])
  const cached = enabled && path ? cache.get(key) : undefined
  const [read, setRead] = useState<SessionPreviewEntry>({ key })

  useEffect(() => {
    const bridgeReady =
      source === 'uncommitted'
        ? 'readWorkingTreeDiffFile' in (window.pact ?? {})
        : 'readSessionDiffFile' in (window.pact ?? {})
    if (!enabled || !path || cached || !bridgeReady) {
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
        const result =
          source === 'uncommitted'
            ? await window.pact.readWorkingTreeDiffFile?.({ sessionId, path, side })
            : await window.pact.readSessionDiffFile?.({
                sessionId,
                path,
                side,
                ...sessionDiffTargetFor(rangeSelection),
              })
        if (!result || cancelled) return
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
  }, [source, sessionId, path, side, key, enabled, cached, onCache, rangeSelection, t])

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

function scopeTabClass(active: boolean): string {
  return `h-6 shrink-0 cursor-pointer whitespace-nowrap rounded-[10px] px-2 font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
    active ? 'bg-surface-raised text-primary shadow-sheet' : 'text-secondary hover:text-primary'
  }`
}

export function WorkspaceChangesScopeBar({
  scope,
  showReplyTab = true,
  showSessionTab = true,
  showUncommittedTab = false,
  wholeSessionCount,
  uncommittedCount = null,
  expanded,
  replyTabId,
  sessionTabId,
  uncommittedTabId,
  replyPanelId,
  sessionPanelId,
  uncommittedPanelId,
  onScopeChange,
  onOpenCodeReview,
  onExpandedChange,
  onClose,
}: {
  scope: WorkspaceChangesScope
  showReplyTab?: boolean | undefined
  showSessionTab?: boolean | undefined
  showUncommittedTab?: boolean | undefined
  wholeSessionCount: number | null
  uncommittedCount?: number | null | undefined
  expanded: boolean
  replyTabId?: string | undefined
  sessionTabId?: string | undefined
  uncommittedTabId?: string | undefined
  replyPanelId?: string | undefined
  sessionPanelId?: string | undefined
  uncommittedPanelId?: string | undefined
  onScopeChange: (scope: WorkspaceChangesScope) => void
  onOpenCodeReview?: (() => void) | undefined
  onExpandedChange: (expanded: boolean) => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const replyTabRef = useRef<HTMLButtonElement>(null)
  const sessionTabRef = useRef<HTMLButtonElement>(null)
  const uncommittedTabRef = useRef<HTMLButtonElement>(null)

  const visibleScopes: WorkspaceChangesScope[] = [
    ...(showReplyTab ? (['reply'] as const) : []),
    ...(showSessionTab ? (['session'] as const) : []),
    ...(showUncommittedTab ? (['uncommitted'] as const) : []),
  ]

  const focusScopeTab = (target: WorkspaceChangesScope): void => {
    const ref =
      target === 'reply' ? replyTabRef : target === 'session' ? sessionTabRef : uncommittedTabRef
    ref.current?.focus()
  }

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (visibleScopes.length <= 1) return
    const currentIndex = visibleScopes.indexOf(scope)
    let nextScope: WorkspaceChangesScope | undefined
    if (event.key === 'ArrowRight') {
      nextScope = visibleScopes[(currentIndex + 1 + visibleScopes.length) % visibleScopes.length]
    } else if (event.key === 'ArrowLeft') {
      nextScope = visibleScopes[(currentIndex - 1 + visibleScopes.length) % visibleScopes.length]
    } else if (event.key === 'Home') {
      nextScope = visibleScopes[0]
    } else if (event.key === 'End') {
      nextScope = visibleScopes.at(-1)
    }
    if (!nextScope) return
    event.preventDefault()
    if (nextScope !== scope) onScopeChange(nextScope)
    focusScopeTab(nextScope)
  }

  return (
    <div className="@container flex shrink-0 items-center justify-between gap-1.5 bg-surface-muted/70 px-2.5 pt-2 pb-2">
      <ScrollArea
        axis="x"
        inset="compact"
        className="min-w-0 max-w-full rounded-xl border border-border bg-surface p-0.5 text-[11.5px]"
        viewportClassName="inline-flex items-center gap-0.5"
        role="tablist"
        aria-label={t('changes.scope_aria')}
      >
        {showReplyTab ? (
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
            className={scopeTabClass(scope === 'reply')}
          >
            {t('changes.scope.reply')}
          </button>
        ) : null}
        {showSessionTab ? (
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
            className={scopeTabClass(scope === 'session')}
          >
            {t('changes.scope.session')}
            {wholeSessionCount !== null && wholeSessionCount > 0 ? (
              <span className="ml-1 font-mono tabular-nums opacity-70">{wholeSessionCount}</span>
            ) : null}
          </button>
        ) : null}
        {showUncommittedTab ? (
          <button
            ref={uncommittedTabRef}
            id={uncommittedTabId}
            type="button"
            role="tab"
            aria-selected={scope === 'uncommitted'}
            aria-controls={uncommittedPanelId}
            tabIndex={scope === 'uncommitted' ? 0 : -1}
            onClick={() => onScopeChange('uncommitted')}
            onKeyDown={handleTabKeyDown}
            className={scopeTabClass(scope === 'uncommitted')}
          >
            {t('changes.scope.uncommitted')}
            {uncommittedCount !== null && uncommittedCount > 0 ? (
              <span className="ml-1 font-mono tabular-nums opacity-70">{uncommittedCount}</span>
            ) : null}
          </button>
        ) : null}
      </ScrollArea>
      <div className="flex shrink-0 items-center gap-1">
        {onOpenCodeReview ? (
          <button
            type="button"
            data-pact-open-code-review-btn
            aria-label={t('code_review.entry.open_workbench')}
            title={t('code_review.entry.open_workbench_title')}
            onClick={onOpenCodeReview}
            className={`pact-pressable mr-0.5 inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border border-border bg-surface text-[11.5px] font-medium text-secondary transition-colors hover:border-border-strong hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-focus ${
              visibleScopes.length >= 3
                ? 'px-1.5 @[480px]:px-2'
                : visibleScopes.length === 2
                  ? 'px-1.5 @[380px]:px-2'
                  : 'px-1.5 @[300px]:px-2'
            }`}
          >
            <span
              className={
                visibleScopes.length >= 3
                  ? 'hidden @[480px]:inline'
                  : visibleScopes.length === 2
                    ? 'hidden @[380px]:inline'
                    : 'hidden @[300px]:inline'
              }
            >
              {t('code_review.header.title')}
            </span>
            <ArrowUpRight
              aria-hidden="true"
              className="size-3.5 shrink-0 opacity-75"
              strokeWidth={1.75}
            />
          </button>
        ) : null}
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
  lineOriginsToggle,
}: {
  prefs: DiffViewerPreferences
  hunkState: DiffHunkState
  onChangePrefs: (updater: (current: DiffViewerPreferences) => DiffViewerPreferences) => void
  onGoToHunk: (direction: -1 | 1) => void
  lineOriginsToggle?:
    | {
        readonly active: boolean
        readonly loading: boolean
        readonly onToggle: () => void
      }
    | undefined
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
      {lineOriginsToggle ? (
        <>
          <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-border" />
          <button
            type="button"
            data-pact-line-origins-toggle
            aria-label={t('changes.origins.toggle_aria')}
            aria-pressed={lineOriginsToggle.active}
            title={
              lineOriginsToggle.active
                ? t('changes.origins.toggle_on_title')
                : t('changes.origins.toggle_off_title')
            }
            onClick={lineOriginsToggle.onToggle}
            className={`pact-pressable inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
              lineOriginsToggle.active
                ? 'bg-accent-soft text-focus'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
          >
            <History
              aria-hidden="true"
              className={`size-3 shrink-0 ${lineOriginsToggle.loading ? 'animate-pulse' : ''}`}
              strokeWidth={1.75}
            />
            <span>{t('changes.origins.toggle')}</span>
          </button>
        </>
      ) : null}
    </div>
  )
}

type UnifiedDiffPage =
  | (SessionDiffPage & { readonly branchName?: null; readonly headCommitOid?: null })
  | (WorkingTreeDiffPage & { readonly baselineCheckpointId?: null; readonly target?: undefined })

export function WholeSessionDiffView({
  source = 'session',
  sessionId,
  projectId,
  worktreeId,
  platform,
  preferredPath,
  refreshToken = 0,
  titleId,
  panelId,
  labelledById,
  diffPrefs,
  onChangeDiffPrefs,
  onFileCountChange,
  onActivePathChange,
  onRequestRevertAll,
  onCreateComment,
  commentingDisabled = false,
  onJumpToMessage,
  onNotice,
}: {
  source?: 'session' | 'uncommitted' | undefined
  sessionId: string
  projectId?: string | undefined
  worktreeId?: string | undefined
  platform?: string | undefined
  preferredPath?: string | undefined
  refreshToken?: string | number | undefined
  titleId?: string | undefined
  panelId?: string | undefined
  labelledById?: string | undefined
  diffPrefs: DiffViewerPreferences
  onChangeDiffPrefs: (updater: (current: DiffViewerPreferences) => DiffViewerPreferences) => void
  onFileCountChange?: ((count: number | null) => void) | undefined
  onActivePathChange?: ((path: string | undefined) => void) | undefined
  onRequestRevertAll?: ((baselineCheckpointId: string) => void) | undefined
  onCreateComment?:
    | ((
        anchor: FileCommentAnchor,
        body: string,
        options?: WorkspaceChangesCommentOptions,
      ) => Promise<FileCommentSaveOutcome>)
    | undefined
  commentingDisabled?: boolean | undefined
  onJumpToMessage?: ((userMessageId: string) => void) | undefined
  onNotice?: ((message: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const isUncommitted = source === 'uncommitted'
  const bridgeAvailable = isUncommitted
    ? typeof window.pact?.readWorkingTreeDiff === 'function'
    : typeof window.pact?.readSessionDiff === 'function'
  const canFilterRange = !isUncommitted && typeof window.pact?.listSessionChangeSteps === 'function'
  const canShowLineOrigins =
    !isUncommitted && typeof window.pact?.readSessionLineOrigins === 'function'
  const [lineOriginsEnabled, setLineOriginsEnabled] = useState(false)
  const [diffEditorInstance, setDiffEditorInstance] = useState<
    monaco.editor.IStandaloneDiffEditor | undefined
  >()
  const [codeEditorInstance, setCodeEditorInstance] = useState<
    monaco.editor.IStandaloneCodeEditor | undefined
  >()
  const [rangeState, setRangeState] = useState<{
    sessionId: string
    selection: WholeSessionRangeSelection | null
  }>({ sessionId, selection: null })
  const rangeSelection =
    canFilterRange && rangeState.sessionId === sessionId ? rangeState.selection : null
  const setRangeSelection = useCallback(
    (next: WholeSessionRangeSelection | null): void => {
      setRangeState({ sessionId, selection: next })
    },
    [sessionId],
  )
  const rangeLoadKey = rangeSelection
    ? `${rangeSelection.fromCheckpointId}:${rangeSelection.toCheckpointId ?? 'live'}`
    : 'all'
  const [reloadNonce, setReloadNonce] = useState(0)
  const loadKey = `${source}:${sessionId}:${rangeLoadKey}:${refreshToken}:${reloadNonce}:${diffPrefs.ignoreWhitespace ? 'ws1' : 'ws0'}`
  const [diffState, setDiffState] = useState<{
    key: string
    settledRevision: number
    page?: UnifiedDiffPage | undefined
    files: WorkspaceFileChange[]
    nextPath: string | null
    error?: string | undefined
  }>({ key: '', settledRevision: 0, files: [], nextPath: null })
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
  const [commentDraft, setCommentDraft] = useState<
    | { path: string; anchor: FileCommentAnchor; quote: string; body: string; saving: boolean }
    | undefined
  >()
  const rootRef = useRef<HTMLDivElement>(null)
  const diffViewerRef = useRef<ProjectDiffViewerHandle | null>(null)
  const loadKeyRef = useRef(loadKey)
  const lastFocusRefreshAtRef = useRef(0)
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
  // Quiet focus/visibility refresh for live Uncommitted and live Whole-session diffs (1.5s throttle, zero polling).
  const isLiveWorkingTreeDiff =
    isUncommitted || rangeSelection === null || rangeSelection.toCheckpointId === null
  useEffect(() => {
    if (!isLiveWorkingTreeDiff || !bridgeAvailable) return undefined
    const triggerRefresh = (): void => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastFocusRefreshAtRef.current < UNCOMMITTED_FOCUS_REFRESH_THROTTLE_MS) return
      lastFocusRefreshAtRef.current = now
      setReloadNonce((n) => n + 1)
    }
    window.addEventListener('focus', triggerRefresh)
    document.addEventListener('visibilitychange', triggerRefresh)
    return () => {
      window.removeEventListener('focus', triggerRefresh)
      document.removeEventListener('visibilitychange', triggerRefresh)
    }
  }, [isLiveWorkingTreeDiff, bridgeAvailable])

  const activeBaselineScope =
    diffState.page && 'baselineCheckpointId' in diffState.page
      ? (diffState.page.baselineCheckpointId ?? 'drift')
      : (diffState.page?.headCommitOid ?? '')
  const cacheScopeKey = `${source}:${sessionId}:${rangeLoadKey}:${refreshToken}:${activeBaselineScope}`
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
    if (!bridgeAvailable) return undefined
    let cancelled = false
    const key = loadKey
    const loadDiff = async (): Promise<void> => {
      try {
        const result = isUncommitted
          ? await window.pact.readWorkingTreeDiff?.({
              sessionId,
              ignoreWhitespace: diffPrefs.ignoreWhitespace,
            })
          : await window.pact.readSessionDiff?.({
              sessionId,
              ...sessionDiffTargetFor(rangeSelection),
              ignoreWhitespace: diffPrefs.ignoreWhitespace,
            })
        if (!result || cancelled) return
        if (!result.ok) {
          setDiffState((current) => ({
            key,
            settledRevision: current.settledRevision,
            files: [],
            nextPath: null,
            error: result.error.message,
          }))
          onFileCountChange?.(null)
          return
        }
        const nextPage = result.value as UnifiedDiffPage
        setDiffState((current) => ({
          key,
          settledRevision: current.settledRevision + 1,
          page: nextPage,
          files: nextPage.files,
          nextPath: nextPage.nextPath,
        }))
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
          setDiffState((current) => ({
            key,
            settledRevision: current.settledRevision,
            files: [],
            nextPath: null,
            error: isUncommitted
              ? t('changes.uncommitted.load_error')
              : t('changes.session.load_error'),
          }))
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
    isUncommitted,
    sessionId,
    loadKey,
    preferredPath,
    onFileCountChange,
    diffPrefs.ignoreWhitespace,
    rangeSelection,
    t,
  ])

  const settled = diffState.key === loadKey
  const refreshing = bridgeAvailable && !settled
  const hasPreviousData =
    diffState.key.startsWith(`${source}:${sessionId}:${rangeLoadKey}:`) &&
    diffState.page !== undefined
  const initialLoading = bridgeAvailable && !settled && !hasPreviousData
  const page = settled || hasPreviousData ? diffState.page : undefined
  const files = settled || hasPreviousData ? diffState.files : []
  const nextPath = settled ? diffState.nextPath : null
  const error = !bridgeAvailable
    ? isUncommitted
      ? t('changes.uncommitted.unavailable_bridge')
      : t('changes.session.unavailable_bridge')
    : settled
      ? diffState.error
      : undefined

  const loadMore = async (): Promise<void> => {
    if (!nextPath || loadingMore || files.length >= WORKSPACE_CHANGE_FILES || !bridgeAvailable) {
      return
    }
    const key = loadKey
    const expectedPage = page
    const expectedSnapshotId = expectedPage?.snapshotId
    setLoadMoreState({ key, loading: true })
    try {
      const result = isUncommitted
        ? await window.pact.readWorkingTreeDiff?.({
            sessionId,
            afterPath: nextPath,
            ...(expectedSnapshotId ? { snapshotId: expectedSnapshotId } : {}),
            ignoreWhitespace: diffPrefs.ignoreWhitespace,
          })
        : await window.pact.readSessionDiff?.({
            sessionId,
            afterPath: nextPath,
            ...(expectedSnapshotId ? { snapshotId: expectedSnapshotId } : {}),
            ...sessionDiffTargetFor(rangeSelection),
            ignoreWhitespace: diffPrefs.ignoreWhitespace,
          })
      if (!mountedRef.current || loadKeyRef.current !== key) return
      if (!result) {
        setLoadMoreState({ key, loading: false })
        return
      }
      const invalidateStaleSnapshot = (): void => {
        setDiffState((current) =>
          current.key === key
            ? { ...current, page: undefined, files: [], nextPath: null }
            : current,
        )
        setLoadMoreState({ key, loading: false })
        onFileCountChange?.(null)
        setReloadNonce((n) => n + 1)
      }
      if (!result.ok) {
        if (result.error.code === 'CONFLICT') {
          invalidateStaleSnapshot()
          return
        }
        setLoadMoreState({ key, loading: false, error: result.error.message })
        return
      }
      const snapshotMismatch =
        Boolean(expectedSnapshotId && result.value.snapshotId !== expectedSnapshotId) ||
        (expectedPage !== undefined &&
          ('headCheckpointId' in expectedPage && 'headCheckpointId' in result.value
            ? expectedPage.baselineCheckpointId !== result.value.baselineCheckpointId ||
              expectedPage.headCheckpointId !== result.value.headCheckpointId ||
              expectedPage.fromCheckpointId !== result.value.fromCheckpointId ||
              expectedPage.toCheckpointId !== result.value.toCheckpointId
            : (expectedPage.headCommitOid ?? null) !==
              ('headCommitOid' in result.value ? result.value.headCommitOid : null)))
      if (snapshotMismatch) {
        invalidateStaleSnapshot()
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
        error: isUncommitted
          ? t('changes.uncommitted.load_more_error')
          : t('changes.session.load_more_error'),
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
  useEffect(() => {
    onActivePathChange?.(activePath)
  }, [activePath, onActivePathChange])
  const activeIndex = activePath ? files.findIndex((item) => item.path === activePath) : -1
  const prevPath = activeIndex > 0 ? files[activeIndex - 1]?.path : undefined
  const nextFilePath =
    activeIndex >= 0 && activeIndex + 1 < files.length ? files[activeIndex + 1]?.path : undefined

  const beforeSideDigest = activeFile
    ? activeFile.kind === 'added'
      ? 'absent'
      : (activeFile.before.hash ?? `b-${diffState.settledRevision}`)
    : `b-${diffState.settledRevision}`
  const afterSideDigest = activeFile
    ? activeFile.kind === 'deleted'
      ? 'absent'
      : (activeFile.after.hash ?? `a-${diffState.settledRevision}`)
    : `a-${diffState.settledRevision}`
  const sideRefreshKey = activeFile
    ? `${refreshToken}:${activeFile.kind}:${beforeSideDigest}:${afterSideDigest}`
    : `${refreshToken}:${diffState.settledRevision}`
  const beforeRead = useDiffSidePreview(
    source,
    sessionId,
    activePath,
    'before',
    sideRefreshKey,
    previewCache,
    cachePreview,
    evictPreview,
    Boolean(activePath) && mode === 'diff',
    rangeSelection,
  )
  const afterRead = useDiffSidePreview(
    source,
    sessionId,
    activePath,
    'after',
    sideRefreshKey,
    previewCache,
    cachePreview,
    evictPreview,
    Boolean(activePath),
    rangeSelection,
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
    if (!drawerOpen) return undefined
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (isDiffPanelShortcutBlocked(rootRef.current, event, { allowEditableTarget: true })) {
          return
        }
        event.preventDefault()
        setDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [drawerOpen])

  useKeybinding(
    'diff.previousFile',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(rootRef.current, event) || !prevPath) return false
      setSelectedPath(prevPath)
      return true
    },
    {
      enabled: Boolean(prevPath),
      priority: 15,
      scopeRef: rootRef,
      modalPolicy: 'search-exceptions',
    },
  )
  useKeybinding(
    'diff.nextFile',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(rootRef.current, event) || !nextFilePath) return false
      setSelectedPath(nextFilePath)
      return true
    },
    {
      enabled: Boolean(nextFilePath),
      priority: 15,
      scopeRef: rootRef,
      modalPolicy: 'search-exceptions',
    },
  )
  useKeybinding(
    'diff.previousHunk',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(rootRef.current, event) || mode !== 'diff') return false
      diffViewerRef.current?.goToHunk(-1)
      return true
    },
    {
      enabled: mode === 'diff',
      priority: 15,
      scopeRef: rootRef,
      modalPolicy: 'search-exceptions',
    },
  )
  useKeybinding(
    'diff.nextHunk',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(rootRef.current, event) || mode !== 'diff') return false
      diffViewerRef.current?.goToHunk(1)
      return true
    },
    {
      enabled: mode === 'diff',
      priority: 15,
      scopeRef: rootRef,
      modalPolicy: 'search-exceptions',
    },
  )

  const rawBeforeFile: ProjectFile | undefined =
    beforeRead.preview?.status === 'available' ? beforeRead.preview.file : undefined
  const rawAfterFile: ProjectFile | undefined =
    afterRead.preview?.status === 'available' ? afterRead.preview.file : undefined
  const rawPreviewLoading =
    mode === 'diff' ? beforeRead.loading || afterRead.loading : afterRead.loading
  const beforeError = mode === 'diff' ? readError(beforeRead, t) : undefined
  const afterError = readError(afterRead, t)
  const previewError = mode === 'diff' ? (afterError ?? beforeError) : afterError
  const previewFileKey = activePath ? `${source}:${sessionId}:${rangeLoadKey}:${activePath}` : ''
  // Stale-while-revalidate: keep the last settled preview for the same file mounted while
  // re-reading updated content so Monaco never unmounts or loses scroll/hunk state on refresh.
  const [retainedPreview, setRetainedPreview] = useState<
    | { key: string; beforeFile?: ProjectFile | undefined; afterFile?: ProjectFile | undefined }
    | undefined
  >()
  if (
    previewFileKey &&
    !rawPreviewLoading &&
    !previewError &&
    (rawBeforeFile || rawAfterFile) &&
    (retainedPreview?.key !== previewFileKey ||
      retainedPreview.beforeFile !== rawBeforeFile ||
      retainedPreview.afterFile !== rawAfterFile)
  ) {
    setRetainedPreview({ key: previewFileKey, beforeFile: rawBeforeFile, afterFile: rawAfterFile })
  }
  const hasRetained = Boolean(
    rawPreviewLoading &&
    previewFileKey &&
    retainedPreview &&
    retainedPreview.key === previewFileKey &&
    !previewError,
  )
  const beforeFile = rawBeforeFile ?? (hasRetained ? retainedPreview?.beforeFile : undefined)
  const afterFile = rawAfterFile ?? (hasRetained ? retainedPreview?.afterFile : undefined)
  const displayFile = mode === 'after' ? afterFile : (afterFile ?? beforeFile)
  const previewLoading = rawPreviewLoading && !hasRetained

  const lineOriginsEligible = Boolean(
    canShowLineOrigins && activePath && afterFile && activeFile?.kind !== 'deleted',
  )
  const originScopeKey = JSON.stringify([
    sessionId,
    activePath ?? '',
    rangeLoadKey,
    afterFile?.contentHash ?? '',
    refreshToken,
    activeBaselineScope,
    isLiveWorkingTreeDiff ? reloadNonce : 0,
  ])
  const [originsState, setOriginsState] = useState<{
    scopeKey: string
    data?: SessionLineOrigins | undefined
    error?: string | undefined
  }>({ scopeKey: '' })

  useEffect(() => {
    if (!lineOriginsEnabled || !lineOriginsEligible || !activePath) return undefined
    if (originsState.scopeKey === originScopeKey) return undefined
    let cancelled = false
    const scope = originScopeKey
    const loadOrigins = async (): Promise<void> => {
      try {
        const result = await window.pact.readSessionLineOrigins?.({
          sessionId,
          path: activePath,
          ...sessionDiffTargetFor(rangeSelection),
        })
        if (!result || cancelled) return
        if (!result.ok) {
          const localizedError =
            result.error.code === 'PERMISSION_DENIED'
              ? t('changes.origins.error.permission_denied')
              : result.error.code === 'TIMEOUT'
                ? t('changes.origins.reason.timed_out')
                : t('changes.origins.unavailable_fallback')
          setOriginsState({
            scopeKey: scope,
            error: localizedError,
          })
          return
        }
        setOriginsState({ scopeKey: scope, data: result.value })
      } catch {
        if (!cancelled) {
          setOriginsState({ scopeKey: scope, error: t('changes.origins.unavailable_fallback') })
        }
      }
    }
    void loadOrigins()
    return () => {
      cancelled = true
    }
  }, [
    activePath,
    lineOriginsEligible,
    lineOriginsEnabled,
    originScopeKey,
    originsState.scopeKey,
    rangeSelection,
    sessionId,
    t,
  ])

  const originsLoading =
    lineOriginsEnabled && lineOriginsEligible && originsState.scopeKey !== originScopeKey
  const alignedOrigins =
    lineOriginsEnabled &&
    lineOriginsEligible &&
    originsState.scopeKey === originScopeKey &&
    originsState.data &&
    afterFile &&
    (originsState.data.completeness === 'unavailable' ||
      originsState.data.contentHash === afterFile.contentHash)
      ? originsState.data
      : undefined
  const originsError =
    lineOriginsEnabled && lineOriginsEligible && originsState.scopeKey === originScopeKey
      ? originsState.error
      : undefined
  const originsUnavailableNotice =
    lineOriginsEnabled && lineOriginsEligible && !originsLoading
      ? (originsError ??
        (alignedOrigins?.completeness === 'unavailable'
          ? alignedOrigins.unavailableReasonCode
            ? t(LINE_ORIGINS_REASON_KEYS[alignedOrigins.unavailableReasonCode])
            : (alignedOrigins.unavailableReason ?? t('changes.origins.unavailable_fallback'))
          : undefined))
      : undefined
  const popoverScopeKey = `${originScopeKey}:${mode}:${diffPrefs.split ? 'split' : 'inline'}`
  const activeOriginEditor =
    mode === 'diff' ? diffEditorInstance?.getModifiedEditor() : codeEditorInstance
  const {
    popover: activeOriginPopover,
    closePopover: closeOriginPopover,
    cardInteractionProps: originPopoverInteractionProps,
  } = useMonacoLineOrigins({
    editor: activeOriginEditor,
    origins: alignedOrigins,
    active: Boolean(
      lineOriginsEnabled &&
      lineOriginsEligible &&
      alignedOrigins &&
      alignedOrigins.completeness !== 'unavailable',
    ),
    scopeKey: popoverScopeKey,
  })
  const lineOriginsToggle = lineOriginsEligible
    ? {
        active: lineOriginsEnabled,
        loading: originsLoading,
        onToggle: () => {
          setLineOriginsEnabled((current) => {
            const next = !current
            if (next) {
              setOriginsState((prev) =>
                prev.error || prev.data?.completeness === 'unavailable' ? { scopeKey: '' } : prev,
              )
            }
            return next
          })
          closeOriginPopover()
        },
      }
    : undefined
  const originPopoverOverlay =
    activeOriginPopover && alignedOrigins ? (
      <LineOriginPopoverCard
        popover={activeOriginPopover}
        completeness={alignedOrigins.completeness}
        onClose={closeOriginPopover}
        onJumpToMessage={onJumpToMessage}
        interactionProps={originPopoverInteractionProps}
      />
    ) : undefined

  const totalCount = page?.fileCount ?? files.length
  const badge = activeFile ? FILE_KIND_BADGE[activeFile.kind] : undefined
  const activeSplit = activePath ? splitFilePath(activePath) : undefined
  const revertAllBaselineId =
    !isUncommitted &&
    settled &&
    !error &&
    rangeSelection === null &&
    onRequestRevertAll &&
    page?.target === 'working_tree' &&
    page.baselineCheckpointId &&
    totalCount > 0 &&
    !page.unavailableReason
      ? page.baselineCheckpointId
      : undefined
  const canCommentOnActive = Boolean(
    onCreateComment &&
    !commentingDisabled &&
    rangeSelection?.toCheckpointId == null &&
    activePath &&
    afterFile &&
    activeFile?.kind !== 'deleted',
  )
  const handleSelectCommentLines = useCallback(
    (selection: CodeCommentSelection): void => {
      if (!activePath || !afterFile || commentingDisabled || !onCreateComment) return
      const anchor: FileCommentAnchor = {
        type: 'file',
        path: activePath.replace(/\\/gu, '/'),
        contentHash: afterFile.contentHash,
        startLine: selection.startLine,
        startColumn: selection.startColumn,
        endLine: selection.endLine,
        endColumn: selection.endColumn,
        quote: selection.quote,
      }
      setCommentDraft({ path: activePath, anchor, quote: selection.quote, body: '', saving: false })
    },
    [activePath, afterFile, commentingDisabled, onCreateComment],
  )
  const handleSaveCommentDraft = async (): Promise<void> => {
    if (!commentDraft || !commentDraft.body.trim() || commentDraft.saving || !onCreateComment)
      return
    const current = commentDraft
    setCommentDraft({ ...current, saving: true })
    try {
      const outcome = await onCreateComment(current.anchor, current.body.trim(), {
        sessionId,
        mode: 'create',
      })
      if (!mountedRef.current) return
      if (outcome && outcome !== true && typeof outcome === 'object' && 'conflict' in outcome) {
        setCommentDraft({ ...current, saving: false })
        return
      }
      if (outcome) {
        setCommentDraft(undefined)
        return
      }
      setCommentDraft({ ...current, saving: false })
    } catch {
      if (mountedRef.current) setCommentDraft({ ...current, saving: false })
    }
  }
  const activeCommentDraft =
    commentDraft &&
    commentDraft.path === activePath &&
    afterFile &&
    commentDraft.anchor.contentHash === afterFile.contentHash
      ? commentDraft
      : undefined
  const headLabel =
    isUncommitted && page
      ? page.branchName
        ? t('changes.uncommitted.head_branch', { branch: page.branchName })
        : t('changes.uncommitted.head_detached')
      : undefined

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
                : initialLoading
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
            <ScrollArea
              axis="y"
              inset="compact"
              className="max-h-56 rounded-xl border border-border bg-surface-raised p-1 text-caption shadow-sm"
              viewportClassName="space-y-0.5"
            >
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
            </ScrollArea>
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
                onClick={() => {
                  setMode(option)
                  closeOriginPopover()
                }}
                className={`relative z-10 h-6 cursor-pointer rounded-[10px] px-2.5 text-caption font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                  mode === option ? 'text-primary' : 'text-secondary hover:text-primary'
                }`}
              >
                {option === 'diff' ? t('changes.mode.diff') : t('changes.mode.after')}
              </button>
            ))}
          </div>

          {isUncommitted ? (
            <div className="flex min-w-0 items-center gap-1.5">
              {headLabel && page ? (
                <span className="flex min-w-0 items-center gap-1.5 truncate font-mono text-[11px] tabular-nums text-tertiary">
                  <span className="truncate">{headLabel}</span>
                  {totalCount > 0 ? (
                    <span className="shrink-0">
                      <span className="text-diff-added-foreground">+{page.additions}</span>{' '}
                      <span className="text-diff-removed-foreground">−{page.deletions}</span>
                    </span>
                  ) : null}
                </span>
              ) : null}
              <button
                type="button"
                aria-label={t('changes.uncommitted.refresh_aria')}
                title={t('changes.uncommitted.refresh_title')}
                disabled={refreshing}
                onClick={() => setReloadNonce((n) => n + 1)}
                className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                />
              </button>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              {revertAllBaselineId ? (
                <button
                  type="button"
                  title={t('changes.revert_all_title')}
                  onClick={() => onRequestRevertAll?.(revertAllBaselineId)}
                  className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  <span>{t('changes.revert_all')}</span>
                </button>
              ) : null}
              {canFilterRange ? (
                <WholeSessionRangeMenu
                  sessionId={sessionId}
                  refreshToken={refreshToken}
                  selection={rangeSelection}
                  onSelect={setRangeSelection}
                />
              ) : null}
            </div>
          )}
        </div>
      </div>

      {/* File Path & Compact Diff Controls Subheader */}
      {activePath ? (
        <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1 text-[11px] text-tertiary">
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
          <div className="flex shrink-0 items-center gap-1.5">
            {mode === 'diff' && beforeFile && afterFile ? (
              <DiffControlsStrip
                prefs={diffPrefs}
                hunkState={hunkState}
                onChangePrefs={(updater) => {
                  closeOriginPopover()
                  onChangeDiffPrefs(updater)
                }}
                onGoToHunk={(direction) => diffViewerRef.current?.goToHunk(direction)}
                lineOriginsToggle={lineOriginsToggle}
              />
            ) : mode === 'after' && lineOriginsToggle ? (
              <button
                type="button"
                data-pact-line-origins-toggle
                aria-label={t('changes.origins.toggle_aria')}
                aria-pressed={lineOriginsToggle.active}
                title={
                  lineOriginsToggle.active
                    ? t('changes.origins.toggle_on_title')
                    : t('changes.origins.toggle_off_title')
                }
                onClick={lineOriginsToggle.onToggle}
                className={`pact-pressable inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                  lineOriginsToggle.active
                    ? 'bg-accent-soft text-focus'
                    : 'text-secondary hover:bg-row-hover hover:text-primary'
                }`}
              >
                <History
                  aria-hidden="true"
                  className={`size-3 shrink-0 ${lineOriginsToggle.loading ? 'animate-pulse' : ''}`}
                  strokeWidth={1.75}
                />
                <span>{t('changes.origins.toggle')}</span>
              </button>
            ) : null}
            {projectId && activeFile?.kind !== 'deleted' ? (
              <OpenInSplitButton
                projectId={projectId}
                sessionId={sessionId}
                worktreeId={worktreeId}
                targetKind="file"
                relativePath={activePath}
                line={hunkState.currentLine}
                copyText={activePath}
                platform={platform}
                onNotice={onNotice}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Viewport */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        {originsUnavailableNotice ? (
          <output
            data-pact-line-origins-notice
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-muted/80 px-3 py-1.5 text-[11px] text-secondary"
          >
            <span className="min-w-0 truncate">{originsUnavailableNotice}</span>
          </output>
        ) : null}
        {initialLoading ? (
          isUncommitted ? (
            <div
              className="space-y-2.5 p-4"
              aria-busy="true"
              aria-label={t('changes.uncommitted.loading')}
            >
              {[0, 1, 2].map((row) => (
                <div
                  key={row}
                  className="flex animate-pulse items-center justify-between gap-3 rounded-lg bg-surface-muted/70 px-3 py-2.5"
                >
                  <div className="h-3 w-44 rounded-full bg-row-hover" />
                  <div className="h-3 w-14 rounded-full bg-row-hover" />
                </div>
              ))}
            </div>
          ) : (
            <div
              className="grid min-h-0 flex-1 place-items-center text-caption text-secondary"
              aria-busy="true"
            >
              {t('changes.session.loading')}
            </div>
          )
        ) : error || page?.unavailableReason ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-section" role="alert">
            <div className="w-full max-w-72 text-center">
              <AlertTriangle
                aria-hidden="true"
                className="mx-auto size-5 text-status-warning-foreground"
                strokeWidth={1.75}
              />
              <h3 className="mt-group text-body font-medium text-primary">
                {isUncommitted
                  ? t('changes.uncommitted.unavailable_title')
                  : t('changes.session.unavailable_title')}
              </h3>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                {error ??
                  (rangeSelection && page?.unavailableReason
                    ? t('changes.range.unavailable_desc')
                    : page?.unavailableReason)}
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
              <p className="font-medium text-primary">
                {isUncommitted
                  ? t('changes.uncommitted.clean_title')
                  : rangeSelection
                    ? t('changes.range.empty_title')
                    : t('changes.session.empty_title')}
              </p>
              <p className="mt-1 text-tertiary">
                {isUncommitted
                  ? page?.branchName
                    ? t('changes.uncommitted.clean_branch', { branch: page.branchName })
                    : t('changes.uncommitted.clean_detached')
                  : rangeSelection
                    ? t('changes.range.empty_desc')
                    : t('changes.session.empty_desc')}
              </p>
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
            resetKey={`${sessionId}:${rangeLoadKey}:${activePath}:${mode}:${beforeFile?.contentHash ?? ''}:${afterFile?.contentHash ?? ''}`}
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
                  path={`${source}-diff/${sessionId}/${activePath}`}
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
                  onCreateComment={canCommentOnActive ? handleSelectCommentLines : undefined}
                  onDiffEditorReady={setDiffEditorInstance}
                  overlay={originPopoverOverlay}
                />
              ) : (
                <ProjectCodeViewer
                  path={`${source}-diff/${sessionId}/${activePath}`}
                  content={displayFile.content}
                  contentHash={displayFile.contentHash}
                  language={projectFileLanguage(activePath) ?? 'plaintext'}
                  wordWrap={diffPrefs.wordWrap}
                  onCreateComment={canCommentOnActive ? handleSelectCommentLines : undefined}
                  onEditorReady={setCodeEditorInstance}
                  overlay={originPopoverOverlay}
                />
              )}
            </Suspense>
          </SavedCodeBoundary>
        ) : null}

        {activeCommentDraft ? (
          <section
            className="absolute inset-x-3 bottom-3 z-20 rounded-xl border border-border bg-surface-raised p-3 shadow-popover"
            data-pact-uncommitted-comment-editor
          >
            <div className="mb-1.5 flex items-center justify-between gap-2 text-caption">
              <span className="truncate font-mono text-secondary" title={activeCommentDraft.quote}>
                {activeCommentDraft.path} · L{activeCommentDraft.anchor.startLine}
                {activeCommentDraft.anchor.endLine !== activeCommentDraft.anchor.startLine
                  ? `–${activeCommentDraft.anchor.endLine}`
                  : ''}
              </span>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setCommentDraft(undefined)}
                className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              </button>
            </div>
            <div className="flex items-end gap-2 rounded-lg bg-surface-muted p-2">
              <textarea
                rows={2}
                value={activeCommentDraft.body}
                placeholder={t('file.comment.placeholder')}
                aria-label={t('conversation.comment_editor.comment_aria')}
                onChange={(event) =>
                  setCommentDraft({ ...activeCommentDraft, body: event.target.value })
                }
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setCommentDraft(undefined)
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    void handleSaveCommentDraft()
                  }
                }}
                className="min-w-0 flex-1 resize-none bg-transparent text-caption text-primary outline-none placeholder:text-tertiary"
              />
              <button
                type="button"
                disabled={!activeCommentDraft.body.trim() || activeCommentDraft.saving}
                onClick={() => void handleSaveCommentDraft()}
                className="pact-pressable h-7 shrink-0 cursor-pointer rounded-lg bg-surface-inverse px-2.5 text-caption font-medium text-inverse hover:opacity-90 disabled:opacity-40"
              >
                {activeCommentDraft.saving ? t('common.saving') : t('file.comment.add')}
              </button>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}
