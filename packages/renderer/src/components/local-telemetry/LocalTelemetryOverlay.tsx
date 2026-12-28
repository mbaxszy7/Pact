import {
  Camera,
  CheckCircle2,
  FileText,
  FolderOpen,
  LoaderCircle,
  Lock,
  Plus,
  Sparkles,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useEffect, useId, useRef } from 'react'

import {
  agentDisplayName,
  LOCAL_TELEMETRY_MAX_EXTRA_IMAGES,
  LOCAL_TELEMETRY_MAX_NOTE_CHARS,
  type LocalTelemetryAnalysisErrorCode,
  type LocalTelemetryCategory,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { useLocalTelemetry, type LocalTelemetryFlow } from './useLocalTelemetry'

const CATEGORIES: readonly {
  readonly id: LocalTelemetryCategory
  readonly labelKey:
    | 'local_telemetry.category.multi_agent'
    | 'local_telemetry.category.stability'
    | 'local_telemetry.category.ui_ux'
    | 'local_telemetry.category.performance'
}[] = [
  { id: 'multi_agent', labelKey: 'local_telemetry.category.multi_agent' },
  { id: 'stability', labelKey: 'local_telemetry.category.stability' },
  { id: 'ui_ux', labelKey: 'local_telemetry.category.ui_ux' },
  { id: 'performance', labelKey: 'local_telemetry.category.performance' },
]

const ANALYSIS_ERROR_KEYS = {
  repo_unavailable: 'local_telemetry.analysis_error.repo_unavailable',
  cli_disabled: 'local_telemetry.analysis_error.cli_disabled',
  cli_not_ready: 'local_telemetry.analysis_error.cli_not_ready',
  cli_unavailable: 'local_telemetry.analysis_error.cli_unavailable',
  storage_budget_exceeded: 'local_telemetry.analysis_error.storage_budget_exceeded',
  output_too_large: 'local_telemetry.analysis_error.output_too_large',
  invalid_output: 'local_telemetry.analysis_error.invalid_output',
  spawn_failed: 'local_telemetry.analysis_error.spawn_failed',
  cli_execution_failed: 'local_telemetry.analysis_error.cli_execution_failed',
  queue_full: 'local_telemetry.analysis_error.queue_full',
  write_failed: 'local_telemetry.analysis_error.write_failed',
  cancelled: 'local_telemetry.analysis_error.cancelled',
  timeout: 'local_telemetry.analysis_error.timeout',
} as const satisfies Record<LocalTelemetryAnalysisErrorCode, string>

export function LocalTelemetryOverlay({
  sessionId,
  suspended = false,
  telemetry,
}: {
  readonly sessionId: string | null
  readonly suspended?: boolean
  readonly telemetry?: LocalTelemetryFlow | undefined
}): React.JSX.Element | null {
  if (telemetry) {
    return <LocalTelemetryOverlayView telemetry={telemetry} suspended={suspended} />
  }
  return <StandaloneLocalTelemetryOverlay sessionId={sessionId} suspended={suspended} />
}

function StandaloneLocalTelemetryOverlay({
  sessionId,
  suspended,
}: {
  readonly sessionId: string | null
  readonly suspended: boolean
}): React.JSX.Element | null {
  const telemetry = useLocalTelemetry(sessionId)
  return <LocalTelemetryOverlayView telemetry={telemetry} suspended={suspended} />
}

function LocalTelemetryOverlayView({
  telemetry,
  suspended,
}: {
  readonly telemetry: LocalTelemetryFlow
  readonly suspended: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { enabled, prompt, toast, cancel, submit } = telemetry
  const agent = agentDisplayName(prompt?.analysisAgent ?? telemetry.status?.analysisAgent ?? 'agy')
  const headingId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const noteInputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const submitRef = useRef(submit)
  const cancelRef = useRef(cancel)
  const analysisEnabledRef = useRef(prompt?.analysisEnabled ?? false)

  useEffect(() => {
    submitRef.current = submit
    cancelRef.current = cancel
    analysisEnabledRef.current = prompt?.analysisEnabled ?? false
  }, [submit, cancel, prompt?.analysisEnabled])

  const activeCaptureId = prompt?.captureId ?? null
  const modalVisible = Boolean(activeCaptureId && !suspended)

  // Bind native top-layer showModal() lifecycle strictly to captureId & suspended so typing,
  // toggling categories, or attaching images never closes/reopens the dialog or disrupts IME focus.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || !modalVisible || !activeCaptureId) {
      if (dialog?.open) dialog.close()
      return undefined
    }
    if (!dialog.open) dialog.showModal()
    const frame = requestAnimationFrame(() => {
      noteInputRef.current?.focus()
    })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void submitRef.current(analysisEnabledRef.current)
      }
    }
    const onMouseDown = (event: MouseEvent): void => {
      if (event.target === dialog) cancelRef.current()
    }
    dialog.addEventListener('keydown', onKeyDown)
    dialog.addEventListener('mousedown', onMouseDown)
    return () => {
      cancelAnimationFrame(frame)
      dialog.removeEventListener('keydown', onKeyDown)
      dialog.removeEventListener('mousedown', onMouseDown)
      if (dialog.open) dialog.close()
    }
  }, [modalVisible, activeCaptureId])

  if (!enabled || (!prompt && !toast)) {
    return null
  }

  const canAddMoreImages = telemetry.extraImages.length < LOCAL_TELEMETRY_MAX_EXTRA_IMAGES
  const showWindowThumbnail = Boolean(prompt?.previewDataUrl && telemetry.includeWindowScreenshot)
  const savingOnly = telemetry.savingMode === 'save_only'
  const savingAnalyze = telemetry.savingMode === 'analyze'
  const isBackgroundRunningToast = toast?.kind === 'analyzing' || toast?.kind === 'queued'

  const errorBanner =
    telemetry.errorCode === 'invalid_image'
      ? t('local_telemetry.screenshot_invalid')
      : telemetry.errorCode === 'limit_reached'
        ? t('local_telemetry.screenshot_limit_reached', { max: LOCAL_TELEMETRY_MAX_EXTRA_IMAGES })
        : telemetry.errorCode === 'expired'
          ? t('local_telemetry.error.expired')
          : telemetry.errorCode === 'quota_exceeded'
            ? t('local_telemetry.error.quota_exceeded')
            : telemetry.errorCode === 'save_failed'
              ? t('local_telemetry.error.save_failed')
              : null

  return (
    <>
      {prompt ? (
        <dialog
          key={prompt.captureId}
          ref={dialogRef}
          aria-labelledby={headingId}
          data-pact-local-telemetry-modal="true"
          className="fixed inset-0 m-auto flex max-h-[calc(100vh-2rem)] w-[min(35rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-panel border border-border-strong bg-surface-raised p-0 text-primary shadow-dialog backdrop:bg-black/45 backdrop:backdrop-blur-[2px]"
          onCancel={(event) => {
            event.preventDefault()
            if (!suspended) cancel()
          }}
          onPaste={(event) => {
            if (suspended) return
            const items = event.clipboardData?.items
            if (!items) return
            const imageFiles: File[] = []
            for (const item of Array.from(items)) {
              if (item.kind === 'file' && item.type.startsWith('image/')) {
                const file = item.getAsFile()
                if (file) imageFiles.push(file)
              }
            }
            if (imageFiles.length > 0) {
              event.preventDefault()
              void telemetry.addExtraFiles(imageFiles)
            }
          }}
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="flex min-w-0 items-start gap-3">
              <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-control border border-border bg-surface-muted text-secondary">
                <Camera aria-hidden="true" className="size-4" strokeWidth={1.75} />
              </div>
              <div className="min-w-0">
                <h2 id={headingId} className="text-[15px] font-semibold leading-snug text-primary">
                  {t('local_telemetry.title')}
                </h2>
                <p className="mt-0.5 text-caption text-secondary">
                  {t('local_telemetry.subtitle')}
                </p>
              </div>
            </div>
            <button
              type="button"
              className="grid size-7 shrink-0 place-items-center rounded-control text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
              aria-label={t('common.close')}
              disabled={telemetry.saving}
              onClick={cancel}
            >
              <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
            </button>
          </div>

          {/* Body */}
          <ScrollArea
            axis="y"
            inset="compact"
            className="min-h-0 flex-1 px-5 py-4"
            viewportClassName="flex flex-col gap-4"
          >
            {/* Screenshots strip */}
            <div>
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <span className="text-caption font-medium text-primary">
                  {t('local_telemetry.screenshots_label')}
                </span>
                <span className="text-[11px] text-tertiary">
                  {t('local_telemetry.screenshots_hint', {
                    max: LOCAL_TELEMETRY_MAX_EXTRA_IMAGES,
                  })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                {showWindowThumbnail && prompt.previewDataUrl ? (
                  <div className="relative h-20 w-32 overflow-hidden rounded-control border border-border-strong bg-surface-muted">
                    <img
                      src={prompt.previewDataUrl}
                      alt={t('local_telemetry.auto_window_badge')}
                      className="size-full object-cover"
                    />
                    <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                      {t('local_telemetry.auto_window_badge')}
                    </span>
                    <button
                      type="button"
                      className="absolute right-1 top-1 grid size-5 place-items-center rounded-full bg-black/70 text-white opacity-85 transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-focus"
                      aria-label={t('local_telemetry.remove_screenshot')}
                      disabled={telemetry.saving}
                      onClick={telemetry.removeWindowScreenshot}
                    >
                      <X aria-hidden="true" className="size-3" strokeWidth={2} />
                    </button>
                  </div>
                ) : null}

                {telemetry.extraImages.map((image) => (
                  <div
                    key={image.id}
                    className="group relative h-20 w-28 overflow-hidden rounded-control border border-border bg-surface-muted"
                  >
                    <img
                      src={image.previewDataUrl}
                      alt={image.name}
                      className="size-full object-cover"
                    />
                    <button
                      type="button"
                      className="absolute right-1 top-1 grid size-5 place-items-center rounded-full bg-black/70 text-white opacity-85 transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-focus"
                      aria-label={t('local_telemetry.remove_screenshot')}
                      disabled={telemetry.saving}
                      onClick={() => telemetry.removeExtraImage(image.id)}
                    >
                      <X aria-hidden="true" className="size-3" strokeWidth={2} />
                    </button>
                  </div>
                ))}

                {canAddMoreImages ? (
                  <button
                    type="button"
                    className="flex h-20 w-28 flex-col items-center justify-center gap-1 rounded-control border border-dashed border-border-strong bg-surface text-caption text-secondary transition-colors hover:border-focus hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
                    disabled={telemetry.saving}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Plus aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    <span className="text-[11px] font-medium">
                      {t('local_telemetry.add_screenshot')}
                    </span>
                  </button>
                ) : null}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    const files = event.target.files ? Array.from(event.target.files) : []
                    event.target.value = ''
                    if (files.length > 0) void telemetry.addExtraFiles(files)
                  }}
                />
              </div>
            </div>

            {/* Category tags */}
            <div>
              <div className="mb-2 text-caption font-medium text-primary">
                {t('local_telemetry.category_label')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {CATEGORIES.map((item) => {
                  const selected = telemetry.category === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={telemetry.saving}
                      className={`rounded-pill border px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50 ${
                        selected
                          ? 'border-focus bg-accent-soft text-primary'
                          : 'border-border bg-surface text-secondary hover:bg-row-hover hover:text-primary'
                      }`}
                      onClick={() => telemetry.setCategory(selected ? null : item.id)}
                    >
                      {t(item.labelKey)}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Note */}
            <div>
              <label
                htmlFor={`${headingId}-note`}
                className="mb-1.5 block text-caption font-medium text-primary"
              >
                {t('local_telemetry.note_label')}
              </label>
              <textarea
                ref={noteInputRef}
                id={`${headingId}-note`}
                rows={3}
                maxLength={LOCAL_TELEMETRY_MAX_NOTE_CHARS}
                value={telemetry.note}
                disabled={telemetry.saving}
                placeholder={t('local_telemetry.note_placeholder')}
                className="w-full resize-none rounded-control border border-border bg-surface px-3 py-2 text-body text-primary placeholder:text-tertiary focus:border-focus focus:outline-none focus:ring-2 focus:ring-focus/20 disabled:opacity-60"
                onChange={(event) => telemetry.setNote(event.target.value)}
              />
            </div>

            {/* Error banner if any */}
            {errorBanner ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-control border border-status-danger/35 bg-status-danger-muted px-3 py-2 text-caption text-status-danger-foreground"
              >
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1">{errorBanner}</span>
              </div>
            ) : null}

            {/* Privacy / scope summary */}
            <div className="flex items-start gap-1.5 text-[11px] leading-snug text-tertiary">
              <Lock aria-hidden="true" className="mt-0.5 size-3 shrink-0" strokeWidth={1.75} />
              <span>{t('local_telemetry.privacy_summary')}</span>
            </div>
          </ScrollArea>

          {/* Footer actions */}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-surface-muted/45 px-5 py-3">
            <button
              type="button"
              disabled={telemetry.saving}
              className="h-8 rounded-control border border-border bg-surface px-3 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
              onClick={cancel}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={telemetry.saving}
              className={`inline-flex h-8 items-center gap-1.5 rounded-control px-3.5 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50 ${
                prompt.analysisEnabled
                  ? 'border border-border-strong bg-surface text-primary hover:bg-row-hover'
                  : 'bg-surface-inverse text-inverse hover:opacity-90'
              }`}
              onClick={() => void submit(false)}
            >
              {savingOnly ? (
                <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
              ) : null}
              <span>
                {savingOnly ? t('local_telemetry.saving') : t('local_telemetry.save_only')}
              </span>
            </button>
            {prompt.analysisEnabled ? (
              <button
                type="button"
                disabled={telemetry.saving}
                className="inline-flex h-8 items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
                onClick={() => void submit(true)}
              >
                {savingAnalyze ? (
                  <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                ) : (
                  <Sparkles aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                )}
                <span>
                  {savingAnalyze
                    ? t('local_telemetry.saving')
                    : t('local_telemetry.save_and_analyze', { agent })}
                </span>
              </button>
            ) : null}
          </div>
        </dialog>
      ) : null}

      {/* Background snapshot / analysis toast */}
      {toast ? (
        <div
          role={
            toast.kind === 'analysis_failed' || toast.kind === 'analysis_timeout'
              ? 'alert'
              : 'status'
          }
          aria-live="polite"
          data-pact-local-telemetry-toast={toast.kind}
          className="fixed bottom-5 right-5 z-[90] w-[min(26rem,calc(100vw-2.5rem))] rounded-card border border-border-strong bg-surface-raised p-3.5 text-primary shadow-popover"
        >
          <div className="flex items-start gap-2.5">
            {isBackgroundRunningToast ? (
              <LoaderCircle
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 animate-spin text-status-info"
                strokeWidth={1.75}
              />
            ) : toast.kind === 'analysis_failed' || toast.kind === 'analysis_timeout' ? (
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-status-warning"
                strokeWidth={1.75}
              />
            ) : (
              <CheckCircle2
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-status-ready"
                strokeWidth={1.75}
              />
            )}
            <div className="min-w-0 flex-1">
              <p className="text-caption font-medium leading-snug text-primary">
                {toast.kind === 'saved'
                  ? t('local_telemetry.toast.saved', { count: toast.screenshotCount ?? 0 })
                  : toast.kind === 'analyzing'
                    ? t('local_telemetry.toast.analyzing', { agent })
                    : toast.kind === 'queued'
                      ? t('local_telemetry.toast.queued', { agent })
                      : toast.kind === 'analysis_busy'
                        ? t('local_telemetry.toast.analysis_busy')
                        : toast.kind === 'analysis_done'
                          ? t('local_telemetry.toast.analysis_done', {
                              agent,
                              seconds: Math.max(1, Math.round((toast.durationMs ?? 0) / 1000)),
                            })
                          : toast.kind === 'analysis_timeout'
                            ? t('local_telemetry.toast.analysis_timeout')
                            : t('local_telemetry.toast.analysis_failed')}
              </p>
              {isBackgroundRunningToast ? (
                <p className="mt-1 text-[11px] leading-relaxed text-secondary">
                  {t('local_telemetry.toast.analyzing_hint')}
                </p>
              ) : toast.errorMessage || toast.errorCode ? (
                <p className="mt-1 line-clamp-2 text-[11px] text-secondary">
                  {toast.errorMessage ??
                    (toast.errorCode ? t(ANALYSIS_ERROR_KEYS[toast.errorCode], { agent }) : null)}
                </p>
              ) : null}
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1 rounded-control border border-border bg-surface px-2.5 text-[11px] font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
                  onClick={() => telemetry.revealPath(toast.snapshotDir, 'folder')}
                >
                  <FolderOpen aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  <span>{t('local_telemetry.toast.open_folder')}</span>
                </button>
                {isBackgroundRunningToast ? (
                  <button
                    type="button"
                    className="inline-flex h-7 items-center gap-1 rounded-control border border-border bg-surface-muted px-2.5 text-[11px] font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
                    onClick={telemetry.dismissToast}
                  >
                    <span>{t('local_telemetry.toast.close_keep_background')}</span>
                  </button>
                ) : null}
                {toast.analysisFile ? (
                  <button
                    type="button"
                    className="inline-flex h-7 items-center gap-1 rounded-control bg-surface-inverse px-2.5 text-[11px] font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus"
                    onClick={() => telemetry.revealPath(toast.analysisFile!, 'file')}
                  >
                    <FileText aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    <span>{t('local_telemetry.toast.open_report')}</span>
                  </button>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              className="grid size-6 shrink-0 place-items-center rounded-control text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              aria-label={t('common.close')}
              onClick={telemetry.dismissToast}
            >
              <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>
      ) : null}
    </>
  )
}
