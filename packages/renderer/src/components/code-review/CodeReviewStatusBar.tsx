import {
  AlertTriangle,
  Braces,
  CheckCircle2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { CodeServerAvailability, CodeServerStatus } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

export interface CodeReviewStatusBarProps {
  readonly languageLabel: string
  readonly cursorPosition: { readonly line: number; readonly column: number }
  readonly activeServer: CodeServerStatus | undefined
  readonly dependencyPackageLabel?: string | undefined
  readonly isRichPreview?: boolean | undefined
  readonly previewSummary?: string | undefined
  readonly isRemote: boolean
  readonly reprobing: boolean
  readonly toastDismissed: boolean
  readonly onDismissToast: (serverId: string) => void
  readonly onRestartServer: (serverId: string) => void
  readonly onRecheckServer: (serverId?: string) => void
  readonly onTrustWorkspace: (serverId: string) => void
  readonly onOpenLanguageServices: (focusServerId?: string) => void
}

const WARNING_STATES = new Set<CodeServerAvailability>([
  'missing',
  'untrusted_workspace',
  'dependencies_missing',
  'incompatible_version',
  'invalid_executable',
  'approval_invalidated',
  'blocked_by_policy',
])

const TOAST_STATES = new Set<CodeServerAvailability>([
  'missing',
  'untrusted_workspace',
  'dependencies_missing',
])

const LANGUAGE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  html: 'HTML',
  vue: 'Vue',
  python: 'Python',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
  cpp: 'C++',
  c: 'C',
  json: 'JSON',
  css: 'CSS',
  scss: 'SCSS',
  markdown: 'Markdown',
  yaml: 'YAML',
  sql: 'SQL',
  shell: 'Shell',
  plaintext: 'Plain Text',
}

export function formatLanguageDisplay(languageId: string): string {
  return LANGUAGE_DISPLAY_NAMES[languageId] ?? languageId.toUpperCase()
}

export type CodeServerPresentationKind = 'initializing' | 'ready' | 'idle' | 'warning' | 'failed'

export interface CodeServerPresentation {
  readonly kind: CodeServerPresentationKind
  readonly label: string
}

export function resolveCodeServerPresentation(
  status: CodeServerStatus,
  t: I18nRuntime['t'],
): CodeServerPresentation {
  if (status.phase === 'initializing') {
    return { kind: 'initializing', label: t('code_review.status.state_initializing') }
  }
  if (status.phase === 'starting' || status.phase === 'probing') {
    return { kind: 'initializing', label: t('code_review.status.state_starting') }
  }
  if (status.phase === 'failed') {
    return { kind: 'failed', label: t('code_review.status.state_failed') }
  }
  if (status.phase === 'degraded') {
    return { kind: 'failed', label: t('code_review.status.state_degraded') }
  }
  if (WARNING_STATES.has(status.availability)) {
    switch (status.availability) {
      case 'missing':
        return { kind: 'warning', label: t('code_review.status.state_missing') }
      case 'untrusted_workspace':
        return { kind: 'warning', label: t('code_review.status.state_untrusted') }
      case 'dependencies_missing':
        return { kind: 'warning', label: t('code_review.status.state_deps_missing') }
      case 'incompatible_version':
        return { kind: 'warning', label: t('code_review.status.state_incompatible') }
      case 'invalid_executable':
        return { kind: 'warning', label: t('code_review.status.state_invalid') }
      case 'approval_invalidated':
        return { kind: 'warning', label: t('code_review.status.state_approval_invalidated') }
      case 'blocked_by_policy':
        return { kind: 'warning', label: t('code_review.status.state_blocked') }
      default:
        return { kind: 'warning', label: t('code_review.status.state_missing') }
    }
  }
  if (status.phase === 'ready') {
    return { kind: 'ready', label: t('code_review.status.state_ready') }
  }
  switch (status.availability) {
    case 'builtin':
      return { kind: 'idle', label: t('code_review.status.state_builtin') }
    case 'available':
      return { kind: 'idle', label: t('code_review.status.state_available') }
    case 'disabled':
      return { kind: 'idle', label: t('code_review.status.state_disabled') }
    default:
      return { kind: 'warning', label: t('code_review.status.state_missing') }
  }
}

export function formatServerStateLabel(status: CodeServerStatus, t: I18nRuntime['t']): string {
  return resolveCodeServerPresentation(status, t).label
}

export function CodeReviewStatusBar({
  languageLabel,
  cursorPosition,
  activeServer,
  dependencyPackageLabel,
  isRichPreview = false,
  previewSummary,
  isRemote,
  reprobing,
  toastDismissed,
  onDismissToast,
  onRestartServer,
  onRecheckServer,
  onTrustWorkspace,
  onOpenLanguageServices,
}: CodeReviewStatusBarProps): React.JSX.Element {
  const { t } = useI18n()
  const [flyoutOpen, setFlyoutOpen] = useState(false)
  const flyoutContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!flyoutOpen) return undefined
    const onPointerDown = (event: MouseEvent): void => {
      if (
        flyoutContainerRef.current &&
        event.target instanceof Node &&
        !flyoutContainerRef.current.contains(event.target)
      ) {
        setFlyoutOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setFlyoutOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [flyoutOpen])

  const activePresentation = activeServer
    ? resolveCodeServerPresentation(activeServer, t)
    : undefined
  const hasWarning = Boolean(activeServer && WARNING_STATES.has(activeServer.availability))
  const isInitializing = activePresentation?.kind === 'initializing'
  const isProblem = activePresentation?.kind === 'warning' || activePresentation?.kind === 'failed'
  const showToast = Boolean(
    !isRichPreview &&
    activeServer &&
    TOAST_STATES.has(activeServer.availability) &&
    !toastDismissed &&
    !flyoutOpen,
  )

  return (
    <div
      ref={flyoutContainerRef}
      className="relative shrink-0 select-none border-t border-border bg-surface-muted/70 text-[11px] text-secondary"
      data-pact-code-review-status-bar
    >
      {/* Compact VS Code bottom-right missing/untrusted language server toast */}
      {showToast && activeServer ? (
        <output
          data-pact-code-intelligence-toast={activeServer.serverId}
          className="absolute right-3 bottom-8 z-30 block w-80 max-w-[calc(100vw-24px)] rounded-xl border border-border-strong bg-surface-raised p-3 text-caption text-primary shadow-popover"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 text-status-warning"
              strokeWidth={1.9}
            />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-primary">
                {activeServer.availability === 'untrusted_workspace'
                  ? t('code_review.status.toast_untrusted_title', {
                      name: activeServer.displayName,
                    })
                  : activeServer.availability === 'dependencies_missing'
                    ? t('code_review.status.toast_deps_title', {
                        name: activeServer.displayName,
                      })
                    : t('code_review.status.toast_missing_title', {
                        name: activeServer.displayName,
                      })}
              </p>
              <p className="mt-0.5 text-[11px] leading-snug text-secondary">
                {isRemote
                  ? t('code_review.status.toast_remote_hint')
                  : activeServer.availability === 'untrusted_workspace'
                    ? t('code_review.status.toast_untrusted_desc')
                    : activeServer.availability === 'dependencies_missing'
                      ? t('code_review.status.toast_deps_desc')
                      : t('code_review.status.toast_missing_desc')}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {!isRemote && activeServer.availability === 'untrusted_workspace' ? (
                  <button
                    type="button"
                    data-pact-code-toast-trust
                    onClick={() => onTrustWorkspace(activeServer.serverId)}
                    className="inline-flex h-6 cursor-pointer items-center rounded-md bg-surface-inverse px-2 text-[11px] font-medium text-inverse hover:opacity-90"
                  >
                    {t('code_review.status.toast_trust')}
                  </button>
                ) : !isRemote ? (
                  <button
                    type="button"
                    data-pact-code-toast-configure
                    onClick={() => onOpenLanguageServices(activeServer.serverId)}
                    className="inline-flex h-6 cursor-pointer items-center rounded-md bg-surface-inverse px-2 text-[11px] font-medium text-inverse hover:opacity-90"
                  >
                    {t('code_review.status.toast_configure')}
                  </button>
                ) : null}
                {!isRemote ? (
                  <button
                    type="button"
                    data-pact-code-toast-recheck
                    disabled={reprobing}
                    onClick={() => onRecheckServer(activeServer.serverId)}
                    className="inline-flex h-6 cursor-pointer items-center rounded-md border border-border bg-surface px-2 text-[11px] font-medium text-primary hover:bg-row-hover disabled:opacity-50"
                  >
                    {t('code_review.status.toast_recheck')}
                  </button>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              aria-label={t('code_review.status.toast_dismiss')}
              data-pact-code-toast-dismiss
              onClick={() => onDismissToast(activeServer.serverId)}
              className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
            >
              <X aria-hidden="true" className="size-3" strokeWidth={1.8} />
            </button>
          </div>
        </output>
      ) : null}

      {/* Compact bottom-right VS Code language status flyout */}
      {!isRichPreview && flyoutOpen ? (
        <dialog
          open
          aria-label={t('code_review.lsp_modal.title')}
          data-pact-code-status-flyout
          className="absolute right-2 bottom-7 left-auto z-30 m-0 w-64 rounded-xl border border-border-strong bg-surface-raised p-1.5 text-caption text-primary shadow-popover"
        >
          {activeServer ? (
            <div className="mb-1 border-b border-border px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium text-primary">
                  {activeServer.displayName}
                </span>
                <span
                  data-pact-status-flyout-badge={activePresentation?.kind ?? 'idle'}
                  className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    isProblem
                      ? 'bg-status-warning-muted text-status-warning-foreground'
                      : 'bg-surface-muted text-secondary'
                  }`}
                >
                  {isInitializing ? (
                    <Loader2
                      aria-hidden="true"
                      className="size-2.5 animate-spin text-accent"
                      strokeWidth={2}
                    />
                  ) : isProblem ? (
                    <AlertTriangle aria-hidden="true" className="size-2.5" strokeWidth={2} />
                  ) : activePresentation?.kind === 'ready' ? (
                    <CheckCircle2
                      aria-hidden="true"
                      className="size-2.5 text-status-ready"
                      strokeWidth={2}
                    />
                  ) : null}
                  {activePresentation?.label ?? formatServerStateLabel(activeServer, t)}
                </span>
              </div>
            </div>
          ) : null}
          <div className="space-y-0.5">
            {!isRemote && activeServer?.availability === 'untrusted_workspace' ? (
              <button
                type="button"
                data-pact-status-flyout-trust
                onClick={() => {
                  setFlyoutOpen(false)
                  onTrustWorkspace(activeServer.serverId)
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-primary hover:bg-row-hover"
              >
                <ShieldCheck
                  aria-hidden="true"
                  className="size-3.5 text-status-warning"
                  strokeWidth={1.8}
                />
                <span>{t('code_review.status.flyout_trust')}</span>
              </button>
            ) : null}
            {!isRemote &&
            activeServer &&
            !hasWarning &&
            activeServer.availability !== 'disabled' ? (
              <button
                type="button"
                data-pact-status-flyout-restart
                disabled={reprobing}
                onClick={() => {
                  setFlyoutOpen(false)
                  onRestartServer(activeServer.serverId)
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-primary hover:bg-row-hover disabled:opacity-50"
              >
                <RotateCcw
                  aria-hidden="true"
                  className="size-3.5 text-secondary"
                  strokeWidth={1.8}
                />
                <span>{t('code_review.status.flyout_restart')}</span>
              </button>
            ) : null}
            {!isRemote ? (
              <button
                type="button"
                data-pact-status-flyout-recheck
                disabled={reprobing}
                onClick={() => {
                  setFlyoutOpen(false)
                  onRecheckServer(activeServer?.serverId)
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-primary hover:bg-row-hover disabled:opacity-50"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={`size-3.5 text-secondary ${reprobing ? 'animate-spin' : ''}`}
                  strokeWidth={1.8}
                />
                <span>{t('code_review.status.flyout_recheck')}</span>
              </button>
            ) : null}
            <button
              type="button"
              data-pact-status-flyout-manage
              onClick={() => {
                setFlyoutOpen(false)
                onOpenLanguageServices(activeServer?.serverId)
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-primary hover:bg-row-hover"
            >
              <Settings2 aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.8} />
              <span>{t('code_review.status.flyout_manage')}</span>
            </button>
          </div>
        </dialog>
      ) : null}

      {/* 24px VS Code status bar */}
      <div className="flex h-6 items-center justify-between gap-3 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-tertiary">
            {dependencyPackageLabel
              ? t('code_review.status.dependency_badge', { pkg: dependencyPackageLabel })
              : t('code_review.status.read_only')}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-3 tabular-nums">
          {isRichPreview ? (
            previewSummary ? (
              <span data-pact-code-status-preview-meta className="font-mono text-tertiary">
                {previewSummary}
              </span>
            ) : null
          ) : (
            <>
              <span data-pact-code-status-cursor>
                {t('code_review.status.position', {
                  line: cursorPosition.line,
                  column: cursorPosition.column,
                })}
              </span>
              <span className="text-tertiary">{t('code_review.status.encoding')}</span>
              <button
                type="button"
                data-pact-code-status-language
                data-pact-code-status-phase={activeServer?.phase ?? 'idle'}
                aria-expanded={flyoutOpen}
                aria-label={t('code_review.status.language_aria', { language: languageLabel })}
                onClick={() => setFlyoutOpen((prev) => !prev)}
                className={`inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1.5 transition-colors hover:bg-row-hover hover:text-primary ${
                  isInitializing
                    ? 'bg-surface-raised/90 text-primary ring-1 ring-border/80'
                    : isProblem
                      ? 'text-status-warning-foreground'
                      : 'text-secondary'
                }`}
              >
                {isInitializing ? (
                  <Loader2
                    aria-hidden="true"
                    className="size-3 animate-spin text-accent"
                    strokeWidth={2}
                  />
                ) : isProblem ? (
                  <AlertTriangle
                    aria-hidden="true"
                    className="size-3 text-status-warning"
                    strokeWidth={2}
                  />
                ) : (
                  <Braces aria-hidden="true" className="size-3 text-tertiary" strokeWidth={1.9} />
                )}
                <span>
                  {isInitializing
                    ? t('code_review.status.pill_initializing', { language: languageLabel })
                    : languageLabel}
                </span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
