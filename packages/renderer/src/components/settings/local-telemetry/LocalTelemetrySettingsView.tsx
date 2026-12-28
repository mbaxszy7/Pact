import {
  Camera,
  CheckCircle2,
  Clock,
  FileText,
  FolderOpen,
  LoaderCircle,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useState } from 'react'

import {
  agentDisplayName,
  type LocalTelemetryAnalysisEntry,
  type LocalTelemetryAnalysisErrorCode,
} from '@pact/contracts'

import type { LocalTelemetryFlow } from '../../local-telemetry/useLocalTelemetry'

import { useI18n } from '../../../i18n/LocaleProvider'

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

interface Props {
  readonly telemetry: LocalTelemetryFlow
  readonly diagnosticsUnavailable?: boolean | undefined
}

export function LocalTelemetrySettingsView({
  telemetry,
  diagnosticsUnavailable = false,
}: Props): React.JSX.Element {
  const { t, formatters } = useI18n()
  const { stateSnapshot, refreshState, activeCount } = telemetry
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  useEffect(() => {
    if (activeCount <= 0) return undefined
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1_000)
    return () => clearInterval(timer)
  }, [activeCount])

  const entries = stateSnapshot?.entries ?? []

  const renderEntryMeta = (entry: LocalTelemetryAnalysisEntry): string => {
    if (entry.status === 'running') {
      const startedMs = entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN
      const elapsedSec = Number.isFinite(startedMs)
        ? Math.max(1, Math.floor((nowMs - startedMs) / 1000))
        : 1
      const seconds = formatters.formatNumber(elapsedSec)
      return entry.model
        ? t('local_telemetry.settings.meta_running', { model: entry.model, seconds })
        : t('local_telemetry.settings.meta_running_unknown_model', { seconds })
    }
    if (entry.status === 'queued') {
      return entry.model
        ? t('local_telemetry.settings.meta_queued', { model: entry.model })
        : t('local_telemetry.settings.meta_queued_unknown_model')
    }
    if (entry.status === 'completed') {
      if (entry.durationMs !== undefined) {
        const seconds = formatters.formatNumber(Math.max(1, Math.round(entry.durationMs / 1000)))
        return t('local_telemetry.settings.meta_completed', { seconds })
      }
      return t('local_telemetry.settings.meta_completed_ready')
    }
    if (entry.status === 'failed' || entry.status === 'timeout') {
      if (entry.errorMessage) return entry.errorMessage
      if (entry.errorCode)
        return t(ANALYSIS_ERROR_KEYS[entry.errorCode], {
          agent: agentDisplayName(
            stateSnapshot?.analysisAgent ?? telemetry.status?.analysisAgent ?? 'agy',
          ),
        })
      return t('local_telemetry.settings.status.failed')
    }
    return t('local_telemetry.settings.meta_saved')
  }

  return (
    <main
      className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section py-spacious sm:px-spacious"
      data-pact-local-telemetry-settings="true"
    >
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-section">
        <div className="min-w-0 flex-1">
          <h1 className="text-title font-medium tracking-[-0.025em] text-primary">
            {t('local_telemetry.settings.title')}
          </h1>
          <p className="mt-group max-w-[68ch] text-body leading-relaxed text-secondary">
            {t('local_telemetry.settings.subtitle')}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={telemetry.openSnapshotsFolder}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
          >
            <FolderOpen aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.75} />
            <span>{t('local_telemetry.settings.open_folder_button')}</span>
          </button>
          <button
            type="button"
            onClick={telemetry.triggerCapture}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus"
          >
            <Camera aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            <span>{t('local_telemetry.settings.capture_button')}</span>
          </button>
        </div>
      </header>

      <div className="flex flex-1 flex-col gap-5 py-section">
        {diagnosticsUnavailable ? (
          <output
            data-pact-diagnostics-unavailable-row
            className="flex items-start gap-2.5 rounded-card border border-border bg-surface-muted px-4 py-3 text-caption text-secondary"
          >
            <TriangleAlert
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-tertiary"
              strokeWidth={1.75}
            />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-primary">
                {t('local_telemetry.settings.diagnostics_unavailable_title')}
              </p>
              <p className="mt-0.5 leading-relaxed text-secondary">
                {t('app.notice.diagnostics_unavailable')}
              </p>
            </div>
          </output>
        ) : null}
        <section
          className="flex flex-col gap-3 rounded-card border border-border bg-surface-raised p-5"
          aria-label={t('local_telemetry.settings.section_tasks')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-subtitle font-medium tracking-[-0.02em] text-primary">
              {t('local_telemetry.settings.section_tasks')}
            </h2>
            {stateSnapshot?.analysisModel ? (
              <span className="inline-flex items-center rounded-md border border-code-border bg-code-surface px-2 py-0.5 font-mono text-[11.5px] text-code-foreground">
                {stateSnapshot.analysisModel}
              </span>
            ) : null}
          </div>

          {entries.length === 0 ? (
            <p className="rounded-control border border-dashed border-border bg-surface px-4 py-6 text-center text-caption text-tertiary">
              {t('local_telemetry.settings.empty')}
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-border border-t border-border">
              {entries.map((entry) => {
                const isRunning = entry.status === 'running'
                const isQueued = entry.status === 'queued'
                const isCompleted = entry.status === 'completed'
                const isFailed = entry.status === 'failed' || entry.status === 'timeout'

                const statusLabel =
                  entry.status === 'running'
                    ? t('local_telemetry.settings.status.running')
                    : entry.status === 'queued'
                      ? t('local_telemetry.settings.status.queued')
                      : entry.status === 'completed'
                        ? t('local_telemetry.settings.status.completed')
                        : entry.status === 'timeout'
                          ? t('local_telemetry.settings.status.timeout')
                          : entry.status === 'failed'
                            ? t('local_telemetry.settings.status.failed')
                            : t('local_telemetry.settings.status.saved')

                const pillClass = isRunning
                  ? 'bg-status-info-muted text-status-info-foreground'
                  : isCompleted
                    ? 'bg-status-ready-muted text-status-ready-foreground'
                    : isFailed
                      ? 'bg-status-warning-muted text-status-warning-foreground'
                      : 'border border-border bg-surface-muted text-secondary'

                return (
                  <li
                    key={entry.snapshotId}
                    data-pact-local-telemetry-entry={entry.status}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-3 last:pb-0"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      {isRunning ? (
                        <LoaderCircle
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0 animate-spin text-status-info"
                          strokeWidth={1.75}
                        />
                      ) : isQueued ? (
                        <Clock
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0 text-tertiary"
                          strokeWidth={1.75}
                        />
                      ) : isCompleted ? (
                        <CheckCircle2
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0 text-status-ready"
                          strokeWidth={1.75}
                        />
                      ) : isFailed ? (
                        <TriangleAlert
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0 text-status-warning"
                          strokeWidth={1.75}
                        />
                      ) : (
                        <Camera
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0 text-tertiary"
                          strokeWidth={1.75}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-mono text-[12.5px] font-medium text-primary">
                            {entry.snapshotId}
                          </span>
                          <span
                            className={`inline-flex h-5 items-center rounded-pill px-2 text-[11px] font-medium ${pillClass}`}
                          >
                            {statusLabel}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-caption text-secondary">
                          {renderEntryMeta(entry)}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => telemetry.revealPath(entry.snapshotDir, 'folder')}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface px-2.5 text-[11.5px] font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
                      >
                        <FolderOpen aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                        <span>{t('local_telemetry.toast.open_folder')}</span>
                      </button>
                      {entry.analysisFile ? (
                        <button
                          type="button"
                          onClick={() => telemetry.revealPath(entry.analysisFile!, 'file')}
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-control bg-surface-inverse px-2.5 text-[11.5px] font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus"
                        >
                          <FileText aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                          <span>{t('local_telemetry.toast.open_report')}</span>
                        </button>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
    </main>
  )
}
