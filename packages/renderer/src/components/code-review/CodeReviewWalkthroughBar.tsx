import {
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Columns2,
  FolderOpen,
  FoldVertical,
  LoaderCircle,
  Monitor,
  RefreshCw,
  RotateCcw,
  Settings2,
  SlidersHorizontal,
  Smartphone,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import type { ExternalEditorId, WorkspaceFileChange } from '@pact/contracts'

import type { HtmlViewportMode } from '../project-file/ProjectHtmlViewer'
import type { CodeReviewViewMode } from './CodeReviewRichPreviewStage'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { useInstalledEditors } from '../project-file/OpenInSplitButton'

export interface CodeReviewWalkthroughBarProps {
  readonly activePath: string | undefined
  readonly changeKind?: WorkspaceFileChange['kind'] | undefined
  readonly isChangedFile: boolean
  readonly fileAccepted: boolean
  readonly currentHunkIndex: number
  readonly totalHunks: number
  readonly viewMode: CodeReviewViewMode
  readonly supportsPreviewToggle?: boolean | undefined
  readonly hideTextModeToggle?: boolean | undefined
  readonly htmlViewport?: HtmlViewportMode | undefined
  readonly onHtmlViewportChange?: ((viewport: HtmlViewportMode) => void) | undefined
  readonly renderSideBySide: boolean
  readonly foldUnchanged: boolean
  readonly fileLoading?: boolean | undefined
  readonly compactHunkMode?: boolean | undefined
  readonly maxInlineHunks?: number | undefined
  readonly currentHunkAccepted?: boolean | undefined
  readonly rejecting: boolean
  readonly acceptDisabled?: boolean | undefined
  readonly rejectDisabled?: boolean | undefined
  readonly refreshDisabled?: boolean | undefined
  readonly rejectDisabledReason?: string | undefined
  readonly projectId?: string | undefined
  readonly sessionId?: string | undefined
  readonly worktreeId?: string | undefined
  readonly platform?: string | undefined
  readonly onPrevHunk: () => void
  readonly onNextHunk: () => void
  readonly onAcceptCurrentHunk?: (() => void) | undefined
  readonly onRejectCurrentHunk?: (() => void) | undefined
  readonly onAcceptFile: () => void
  readonly onRejectFile: () => void
  readonly onViewModeChange: (mode: CodeReviewViewMode) => void
  readonly onToggleSplit: () => void
  readonly onToggleFold: () => void
  readonly onRefresh: () => void
  readonly onOpenLanguageServices?: (() => void) | undefined
  readonly onNotice?: ((message: string) => void) | undefined
}

function splitDisplayPath(path: string | undefined): { dirPrefix: string; fileName: string } {
  if (!path) return { dirPrefix: '', fileName: '' }
  const slashIdx = path.lastIndexOf('/')
  if (slashIdx < 0) return { dirPrefix: '', fileName: path }
  return {
    dirPrefix: path.slice(0, slashIdx + 1),
    fileName: path.slice(slashIdx + 1),
  }
}

export function CodeReviewWalkthroughBar({
  activePath,
  changeKind,
  isChangedFile,
  fileAccepted,
  currentHunkIndex,
  totalHunks,
  viewMode,
  supportsPreviewToggle = false,
  hideTextModeToggle = false,
  htmlViewport,
  onHtmlViewportChange,
  renderSideBySide,
  foldUnchanged,
  fileLoading,
  compactHunkMode = false,
  maxInlineHunks = 80,
  currentHunkAccepted = false,
  rejecting,
  acceptDisabled = false,
  rejectDisabled,
  refreshDisabled = false,
  rejectDisabledReason,
  projectId,
  sessionId,
  worktreeId,
  platform: fallbackPlatform,
  onPrevHunk,
  onNextHunk,
  onAcceptCurrentHunk,
  onRejectCurrentHunk,
  onAcceptFile,
  onRejectFile,
  onViewModeChange,
  onToggleSplit,
  onToggleFold,
  onRefresh,
  onOpenLanguageServices,
  onNotice,
}: CodeReviewWalkthroughBarProps): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const [optionsOpen, setOptionsOpen] = useState(false)
  const loadSeqRef = useRef(0)
  const optionsContainerRef = useRef<HTMLDivElement>(null)
  const optionsTriggerRef = useRef<HTMLButtonElement>(null)
  const popoverId = useId()

  // Delay subtle 1.5px Iris loading sweep by 140ms per load cycle so instant cache hits never flicker (U3).
  const loadingKey = fileLoading ? (activePath ?? '__loading__') : undefined
  const [armedLoading, setArmedLoading] = useState<{
    readonly seq: number
    readonly key: string
  } | null>(null)
  useEffect(() => {
    if (!loadingKey) return undefined
    const seq = ++loadSeqRef.current
    const startTimer = window.setTimeout(() => {
      setArmedLoading({ seq, key: loadingKey })
    }, 140)
    return () => {
      window.clearTimeout(startTimer)
    }
  }, [loadingKey])
  const showDelayedLoading = Boolean(loadingKey && armedLoading?.key === loadingKey)

  const canOpenExternal =
    !isRemoteHost && changeKind !== 'deleted' && Boolean(projectId && activePath)
  const { availableIdes, primaryEditor, platform, opening, supported, refresh, openTarget } =
    useInstalledEditors(canOpenExternal, fallbackPlatform)

  useEffect(() => {
    if (!optionsOpen) return undefined
    const handlePointerDown = (event: MouseEvent): void => {
      if (
        optionsContainerRef.current &&
        event.target instanceof Node &&
        !optionsContainerRef.current.contains(event.target)
      ) {
        setOptionsOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (event.defaultPrevented) return
      if (document.querySelector('dialog[open][aria-modal="true"]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setOptionsOpen(false)
      optionsTriggerRef.current?.focus()
    }
    window.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [optionsOpen])

  const { dirPrefix, fileName } = splitDisplayPath(activePath)
  const displayHunkOneBased = currentHunkIndex >= 0 ? Math.min(totalHunks, currentHunkIndex + 1) : 1
  const hasNonDefaultViewOption =
    isChangedFile && viewMode === 'diff' && (renderSideBySide || foldUnchanged)

  const fileManagerLabel =
    platform === 'darwin'
      ? t('editor.reveal_file_mac')
      : platform === 'win32'
        ? t('editor.reveal_file_win')
        : t('editor.reveal_file_other')

  const handleLaunchEditor = (editorId: ExternalEditorId, editorName: string): void => {
    if (!projectId || !activePath) return
    setOptionsOpen(false)
    void openTarget(
      {
        editorId,
        projectId,
        ...(sessionId ? { sessionId } : {}),
        ...(worktreeId ? { worktreeId } : {}),
        targetKind: 'file',
        relativePath: activePath,
        persistPreference: editorId !== 'file-manager',
      },
      editorName,
      onNotice,
    )
  }

  return (
    <div
      data-pact-code-review-walkthrough-bar
      aria-busy={fileLoading ? 'true' : undefined}
      className="relative flex shrink-0 items-center gap-2 border-b border-border/75 bg-surface px-3 text-caption min-[700px]:h-10 max-[699px]:h-auto max-[699px]:flex-wrap max-[699px]:gap-x-1.5 max-[699px]:gap-y-1.5 max-[699px]:py-1.5"
    >
      {/* Group 1: Active file breadcrumb & optional added/deleted inline badge */}
      <div className="flex min-w-0 flex-1 items-center gap-2 max-[699px]:order-1">
        <span
          data-pact-cr-active-path
          title={activePath}
          className="min-w-0 truncate font-mono text-[12px]"
        >
          {dirPrefix ? <span className="text-tertiary">{dirPrefix}</span> : null}
          <span className="font-semibold text-primary">{fileName}</span>
        </span>
        {showDelayedLoading && fileName ? (
          <span
            data-pact-cr-loading-hint
            className="hidden shrink-0 items-center gap-1 text-[11px] text-tertiary sm:inline-flex"
          >
            <LoaderCircle aria-hidden="true" className="size-3 animate-spin text-focus" />
            <span>{t('code_review.walkthrough.loading_target', { name: fileName })}</span>
          </span>
        ) : null}
        {changeKind === 'added' ? (
          <span
            data-pact-cr-file-kind-badge="added"
            className="shrink-0 rounded-md bg-diff-added px-1.5 py-0.5 text-[11px] font-medium text-diff-added-foreground"
          >
            {t('code_review.walkthrough.badge_added')}
          </span>
        ) : changeKind === 'deleted' ? (
          <span
            data-pact-cr-file-kind-badge="deleted"
            className="shrink-0 rounded-md bg-diff-removed px-1.5 py-0.5 text-[11px] font-medium text-diff-removed-foreground"
          >
            {t('code_review.walkthrough.badge_deleted')}
          </span>
        ) : null}
      </div>

      {/* Group 2: View mode, compact hunk stepper, and unified Display options popover */}
      <div className="flex shrink-0 items-center gap-1.5 max-[699px]:contents">
        {!hideTextModeToggle && (isChangedFile || supportsPreviewToggle) ? (
          <div className="inline-flex shrink-0 items-center rounded-lg border border-border bg-surface-muted/60 p-0.5 max-[699px]:order-2">
            {isChangedFile ? (
              <button
                type="button"
                data-pact-cr-mode-diff
                className={`h-6 cursor-pointer whitespace-nowrap rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                  viewMode === 'diff'
                    ? 'bg-surface-raised text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
                onClick={() => onViewModeChange('diff')}
              >
                {t('code_review.walkthrough.mode_diff')}
              </button>
            ) : null}
            <button
              type="button"
              data-pact-cr-mode-file
              className={`h-6 cursor-pointer whitespace-nowrap rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                viewMode === 'file'
                  ? 'bg-surface-raised text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              }`}
              onClick={() => onViewModeChange('file')}
            >
              {supportsPreviewToggle
                ? t('code_review.walkthrough.mode_code')
                : t('code_review.walkthrough.mode_file')}
            </button>
            {supportsPreviewToggle ? (
              <button
                type="button"
                data-pact-cr-mode-preview
                className={`h-6 cursor-pointer whitespace-nowrap rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                  viewMode === 'preview'
                    ? 'bg-surface-raised text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
                onClick={() => onViewModeChange('preview')}
              >
                {t('code_review.walkthrough.mode_preview')}
              </button>
            ) : null}
          </div>
        ) : null}

        {viewMode === 'preview' && htmlViewport && onHtmlViewportChange ? (
          <div className="inline-flex shrink-0 items-center rounded-lg border border-border bg-surface-muted/60 p-0.5 max-[699px]:order-2">
            <button
              type="button"
              data-pact-cr-html-viewport-desktop
              aria-pressed={htmlViewport === 'desktop'}
              title={t('file.preview.viewport_desktop_aria')}
              aria-label={t('file.preview.viewport_desktop_aria')}
              className={`grid size-6 cursor-pointer place-items-center rounded-md transition-colors ${
                htmlViewport === 'desktop'
                  ? 'bg-surface-raised text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              }`}
              onClick={() => onHtmlViewportChange('desktop')}
            >
              <Monitor aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              data-pact-cr-html-viewport-mobile
              aria-pressed={htmlViewport === 'mobile'}
              title={t('file.preview.viewport_mobile_aria')}
              aria-label={t('file.preview.viewport_mobile_aria')}
              className={`grid size-6 cursor-pointer place-items-center rounded-md transition-colors ${
                htmlViewport === 'mobile'
                  ? 'bg-surface-raised text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              }`}
              onClick={() => onHtmlViewportChange('mobile')}
            >
              <Smartphone aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {isChangedFile && viewMode === 'diff' && totalHunks > 0 ? (
          <div className="inline-flex shrink-0 items-center gap-1 max-[699px]:order-5">
            {compactHunkMode ? (
              <span
                data-pact-cr-compact-mode-badge
                title={t('code_review.walkthrough.compact_mode_hint', { max: maxInlineHunks })}
                className="hidden shrink-0 rounded-md border border-border bg-surface-muted px-1.5 py-0.5 text-[10.5px] font-medium text-secondary xl:inline"
              >
                {t('code_review.walkthrough.compact_mode')}
              </span>
            ) : null}
            <div
              data-pact-cr-hunk-stepper
              className="inline-flex h-7 items-center gap-0.5 rounded-lg px-0.5 text-secondary"
            >
              <button
                type="button"
                data-pact-cr-prev-hunk
                title={t('code_review.walkthrough.prev_hunk')}
                aria-label={t('code_review.walkthrough.prev_hunk')}
                className="grid size-6 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                onClick={onPrevHunk}
              >
                <ChevronUp aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
              </button>
              <span
                data-pact-cr-hunk-counter
                className="min-w-8 text-center font-mono text-[11px] font-medium tabular-nums text-secondary"
                aria-live="polite"
              >
                {displayHunkOneBased} / {totalHunks}
              </span>
              <button
                type="button"
                data-pact-cr-next-hunk
                title={t('code_review.walkthrough.next_hunk')}
                aria-label={t('code_review.walkthrough.next_hunk')}
                className="grid size-6 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                onClick={onNextHunk}
              >
                <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
              </button>
            </div>
            {compactHunkMode && onAcceptCurrentHunk && onRejectCurrentHunk ? (
              <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface-muted/60 p-0.5">
                <button
                  type="button"
                  disabled={rejecting || Boolean(fileLoading) || acceptDisabled}
                  aria-pressed={currentHunkAccepted}
                  data-pact-cr-compact-accept-hunk
                  className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                    currentHunkAccepted
                      ? 'bg-diff-added text-diff-added-foreground'
                      : 'text-primary hover:bg-row-hover'
                  }`}
                  onClick={onAcceptCurrentHunk}
                >
                  <Check aria-hidden="true" className="size-3" strokeWidth={2} />
                  <span>{t('code_review.walkthrough.accept_current_hunk')}</span>
                </button>
                <button
                  type="button"
                  disabled={rejecting || Boolean(fileLoading) || Boolean(rejectDisabled)}
                  title={rejectDisabled ? rejectDisabledReason : undefined}
                  data-pact-cr-compact-reject-hunk
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-diff-removed-foreground transition-colors hover:bg-diff-removed/60 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                  onClick={onRejectCurrentHunk}
                >
                  <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.75} />
                  <span>{t('code_review.walkthrough.reject_current_hunk')}</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <div
          ref={optionsContainerRef}
          className="relative shrink-0 max-[699px]:order-3"
          onBlur={(event) => {
            if (
              optionsOpen &&
              event.relatedTarget instanceof Node &&
              !optionsContainerRef.current?.contains(event.relatedTarget)
            ) {
              setOptionsOpen(false)
            }
          }}
        >
          <button
            ref={optionsTriggerRef}
            type="button"
            data-pact-cr-view-options-btn
            aria-label={t('code_review.walkthrough.view_options')}
            title={t('code_review.walkthrough.view_options')}
            aria-haspopup="dialog"
            aria-expanded={optionsOpen}
            aria-controls={optionsOpen ? popoverId : undefined}
            className={`pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
              optionsOpen || hasNonDefaultViewOption
                ? 'bg-accent-soft text-focus'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
            onClick={() => {
              const next = !optionsOpen
              setOptionsOpen(next)
              if (next && canOpenExternal && supported) void refresh()
            }}
          >
            <SlidersHorizontal aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>

          {optionsOpen ? (
            <dialog
              open
              id={popoverId}
              aria-label={t('code_review.walkthrough.view_options')}
              data-pact-cr-view-options-popover
              className="absolute top-9 right-0 left-auto z-40 m-0 w-64 max-w-[calc(100vw-1.5rem)] rounded-[14px] border border-border-strong bg-menu-surface p-1.5 text-caption text-primary shadow-popover"
            >
              {isChangedFile && viewMode === 'diff' ? (
                <>
                  <button
                    type="button"
                    data-pact-cr-toggle-split
                    aria-pressed={renderSideBySide}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                    onClick={onToggleSplit}
                  >
                    <Columns2
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {t('code_review.walkthrough.split')}
                    </span>
                    {renderSideBySide ? (
                      <Check
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-focus"
                        strokeWidth={2}
                      />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    data-pact-cr-toggle-fold
                    aria-pressed={foldUnchanged}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                    onClick={onToggleFold}
                  >
                    <FoldVertical
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {t('code_review.walkthrough.fold_unchanged')}
                    </span>
                    {foldUnchanged ? (
                      <Check
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-focus"
                        strokeWidth={2}
                      />
                    ) : null}
                  </button>
                </>
              ) : null}

              <button
                type="button"
                disabled={refreshDisabled}
                data-pact-cr-refresh
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() => {
                  setOptionsOpen(false)
                  optionsTriggerRef.current?.focus()
                  onRefresh()
                }}
              >
                <RefreshCw
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {t('code_review.walkthrough.refresh')}
                </span>
              </button>

              {onOpenLanguageServices ? (
                <button
                  type="button"
                  data-pact-cr-open-language-services
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                  onClick={() => {
                    setOptionsOpen(false)
                    optionsTriggerRef.current?.focus()
                    onOpenLanguageServices()
                  }}
                >
                  <Settings2
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-secondary"
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {t('code_review.walkthrough.language_services')}
                  </span>
                </button>
              ) : null}

              {canOpenExternal && supported ? (
                <>
                  <div className="my-1 border-t border-border" />
                  <button
                    type="button"
                    disabled={opening}
                    data-pact-cr-open-editor
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    onClick={() =>
                      handleLaunchEditor(
                        primaryEditor?.id ?? 'file-manager',
                        primaryEditor?.name ?? fileManagerLabel,
                      )
                    }
                  >
                    {opening ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="size-3.5 shrink-0 animate-spin text-secondary"
                      />
                    ) : primaryEditor ? (
                      <Code2
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-secondary"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <FolderOpen
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-secondary"
                        strokeWidth={1.75}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {primaryEditor
                        ? t('editor.open_in', { editor: primaryEditor.name })
                        : fileManagerLabel}
                    </span>
                  </button>
                  {primaryEditor && availableIdes.length > 0 ? (
                    <button
                      type="button"
                      disabled={opening}
                      data-pact-cr-reveal-file
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                      onClick={() => handleLaunchEditor('file-manager', fileManagerLabel)}
                    >
                      <FolderOpen
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                        strokeWidth={1.75}
                      />
                      <span className="min-w-0 flex-1 truncate">{fileManagerLabel}</span>
                    </button>
                  ) : null}
                </>
              ) : null}

              <div className="mt-1 border-t border-border px-2 pt-1.5 pb-0.5 text-[11px] leading-snug text-tertiary">
                {t('code_review.symbol.jump_hint')}
              </div>
            </dialog>
          ) : null}
        </div>
      </div>

      {/* Group 3: Primary file-level decision */}
      {isChangedFile ? (
        <>
          <div
            aria-hidden="true"
            className="hidden h-0 basis-full max-[699px]:order-4 max-[699px]:-my-0.5 max-[699px]:block"
          />
          <span
            aria-hidden="true"
            className="mx-0.5 h-4 w-px shrink-0 bg-border max-[699px]:hidden"
          />
          <div className="flex shrink-0 items-center gap-1.5 max-[699px]:order-6 max-[699px]:ml-auto">
            <button
              type="button"
              disabled={rejecting || Boolean(fileLoading) || Boolean(rejectDisabled)}
              title={
                rejectDisabled
                  ? rejectDisabledReason
                  : changeKind === 'added'
                    ? t('code_review.walkthrough.reject_added_file_hint')
                    : undefined
              }
              data-pact-cr-reject-file
              className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[11.5px] font-medium text-diff-removed-foreground transition-colors hover:bg-diff-removed/60 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
              onClick={onRejectFile}
            >
              <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              <span>{t('code_review.walkthrough.reject_file')}</span>
            </button>
            <button
              type="button"
              disabled={rejecting || Boolean(fileLoading) || acceptDisabled}
              aria-pressed={fileAccepted}
              data-pact-cr-accept-file
              className={`pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                fileAccepted
                  ? 'border-diff-added-foreground/30 bg-diff-added text-diff-added-foreground'
                  : 'border-transparent bg-surface-inverse text-inverse hover:brightness-95'
              }`}
              onClick={onAcceptFile}
            >
              <Check aria-hidden="true" className="size-3.5" strokeWidth={2} />
              <span>
                {fileAccepted
                  ? t('code_review.walkthrough.accepted_file')
                  : t('code_review.walkthrough.accept_file')}
              </span>
            </button>
          </div>
        </>
      ) : null}

      {showDelayedLoading ? (
        <div className="pact-cr-loading-track" aria-hidden="true">
          <div className="pact-cr-loading-bar" />
        </div>
      ) : null}
    </div>
  )
}
