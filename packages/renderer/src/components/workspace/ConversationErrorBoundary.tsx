import type { RootOptions } from 'react-dom/client'

import { CircleAlert, RotateCcw } from 'lucide-react'
import { Component, Fragment, type ReactNode } from 'react'

import { useI18n } from '../../i18n/LocaleProvider'

type ErrorBoundaryVariant = 'conversation' | 'panel' | 'root'

interface ViewErrorBoundaryProps {
  readonly variant: ErrorBoundaryVariant
  readonly children: ReactNode
  readonly resetKey?: string | undefined
  readonly onClosePanel?: (() => void) | undefined
}

interface State {
  failed: boolean
  remount: number
  recentFailures: number[]
  locked: boolean
  lastResetKey?: string | undefined
}

const FAILURE_WINDOW_MS = 60_000
const MAX_FAILURES = 3

const SECONDARY_ACTION_CLASS =
  'inline-flex h-9 cursor-pointer items-center gap-2 rounded-[0.625rem] border border-border-strong bg-surface px-4 text-body font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus'

class ViewErrorBoundary extends Component<ViewErrorBoundaryProps, State> {
  override state: State = {
    failed: false,
    remount: 0,
    recentFailures: [],
    locked: false,
    lastResetKey: this.props.resetKey,
  }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true }
  }

  static getDerivedStateFromProps(
    props: ViewErrorBoundaryProps,
    state: State,
  ): Partial<State> | null {
    if (props.resetKey === state.lastResetKey) return null
    return {
      failed: false,
      locked: false,
      recentFailures: [],
      lastResetKey: props.resetKey,
      ...(state.failed ? { remount: state.remount + 1 } : {}),
    }
  }

  override componentDidCatch(): void {
    // Never copy the thrown error, component stack or Message body to diagnostics.
    try {
      window.pact?.reportRendererFault?.('view')
    } catch {
      // Diagnostic transport cannot prevent recovery of the disposable view.
    }
    const now = Date.now()
    this.setState((current) => {
      const recentFailures = [
        ...current.recentFailures.filter((time) => now - time < FAILURE_WINDOW_MS),
        now,
      ].slice(-MAX_FAILURES)
      return { recentFailures, locked: recentFailures.length >= MAX_FAILURES }
    })
  }

  private retry = (): void => {
    if (this.state.locked) return
    this.setState((current) => ({ failed: false, remount: current.remount + 1 }))
  }

  private closePanel = (): void => {
    this.setState((current) => ({
      failed: false,
      locked: false,
      recentFailures: [],
      remount: current.remount + 1,
    }))
    this.props.onClosePanel?.()
  }

  override render(): ReactNode {
    if (!this.state.failed) {
      return <Fragment key={this.state.remount}>{this.props.children}</Fragment>
    }

    return (
      <ViewErrorFallback
        variant={this.props.variant}
        locked={this.state.locked}
        onRetry={this.retry}
        onClosePanel={this.props.onClosePanel ? this.closePanel : undefined}
      />
    )
  }
}

/** Replaces only the disposable Conversation view; App still owns its draft. */
export function ConversationErrorBoundary({
  children,
}: {
  readonly children: ReactNode
}): React.JSX.Element {
  return <ViewErrorBoundary variant="conversation">{children}</ViewErrorBoundary>
}

/** Isolates right-side ContextInspector render faults without interrupting main conversation or draft. */
export function PanelErrorBoundary({
  children,
  resetKey,
  onClosePanel,
}: {
  readonly children: ReactNode
  readonly resetKey?: string | undefined
  readonly onClosePanel?: (() => void) | undefined
}): React.JSX.Element {
  return (
    <ViewErrorBoundary variant="panel" resetKey={resetKey} onClosePanel={onClosePanel}>
      {children}
    </ViewErrorBoundary>
  )
}

/** Root window fallback preventing full-window white-screen freezes on uncaught shell render faults. */
export function AppRootErrorBoundary({
  children,
}: {
  readonly children: ReactNode
}): React.JSX.Element {
  return <ViewErrorBoundary variant="root">{children}</ViewErrorBoundary>
}

function ViewErrorFallback({
  variant,
  locked,
  onRetry,
  onClosePanel,
}: {
  readonly variant: ErrorBoundaryVariant
  readonly locked: boolean
  readonly onRetry: () => void
  readonly onClosePanel?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()

  if (variant === 'root') {
    return (
      <div
        className="flex h-screen w-screen items-center justify-center bg-surface px-section py-spacious text-primary"
        data-pact-root-recovery
        role="alert"
      >
        <div className="w-full max-w-[30rem] text-center">
          <CircleAlert
            aria-hidden="true"
            className="mx-auto size-7 text-status-warning-foreground"
            strokeWidth={1.6}
          />
          <h2 className="mt-section text-subtitle font-medium text-primary">
            {t('workspace.root_error_boundary.title')}
          </h2>
          <p className="mx-auto mt-group max-w-[46ch] text-body leading-relaxed text-secondary">
            {t('workspace.root_error_boundary.desc')}
          </p>
          <button
            className="primary-action-button mt-section"
            type="button"
            onClick={() => window.location.reload()}
          >
            {t('workspace.error_boundary.reload_app')}
          </button>
          <p className="mt-2 text-caption text-tertiary">
            {t('workspace.error_boundary.reload_hint')}
          </p>
        </div>
      </div>
    )
  }

  if (variant === 'panel') {
    return (
      <div
        className="flex h-full min-h-0 items-center justify-center bg-surface px-5 py-spacious text-primary"
        data-pact-panel-recovery
        data-pact-panel-recovery-locked={locked ? 'true' : 'false'}
        role="alert"
      >
        <div className="w-full max-w-[24rem] text-center">
          <CircleAlert
            aria-hidden="true"
            className="mx-auto size-7 text-status-warning-foreground"
            strokeWidth={1.6}
          />
          <h2 className="mt-section text-subtitle font-medium text-primary">
            {t('workspace.panel_error_boundary.title')}
          </h2>
          <p className="mx-auto mt-group max-w-[38ch] text-body leading-relaxed text-secondary">
            {locked
              ? t('workspace.panel_error_boundary.desc_locked')
              : t('workspace.panel_error_boundary.desc_retryable')}
          </p>
          <div className="mt-section flex flex-wrap items-center justify-center gap-2">
            {locked ? (
              <>
                {onClosePanel ? (
                  <button className="primary-action-button" type="button" onClick={onClosePanel}>
                    {t('workspace.panel_error_boundary.close_panel')}
                  </button>
                ) : null}
                <button
                  className={onClosePanel ? SECONDARY_ACTION_CLASS : 'primary-action-button'}
                  type="button"
                  onClick={() => window.location.reload()}
                >
                  {t('workspace.error_boundary.reload_app')}
                </button>
              </>
            ) : (
              <>
                <button className="primary-action-button" type="button" onClick={onRetry}>
                  <RotateCcw aria-hidden="true" className="size-4" strokeWidth={1.75} />
                  {t('common.retry')}
                </button>
                {onClosePanel ? (
                  <button className={SECONDARY_ACTION_CLASS} type="button" onClick={onClosePanel}>
                    {t('workspace.panel_error_boundary.close_panel')}
                  </button>
                ) : null}
              </>
            )}
          </div>
          {locked ? (
            <p className="mt-2 text-caption text-tertiary">
              {t('workspace.error_boundary.reload_hint')}
            </p>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div
      className="flex h-full min-h-0 items-center justify-center px-section py-spacious"
      data-pact-conversation-recovery
      role="alert"
    >
      <div className="w-full max-w-[30rem] text-center">
        <CircleAlert
          aria-hidden="true"
          className="mx-auto size-7 text-status-warning-foreground"
          strokeWidth={1.6}
        />
        <h2 className="mt-section text-subtitle font-medium text-primary">
          {t('workspace.error_boundary.title')}
        </h2>
        <p className="mx-auto mt-group max-w-[48ch] text-body leading-relaxed text-secondary">
          {locked
            ? t('workspace.error_boundary.desc_locked')
            : t('workspace.error_boundary.desc_retryable')}
        </p>
        {locked ? (
          <>
            <button
              className="primary-action-button mt-section"
              type="button"
              onClick={() => window.location.reload()}
            >
              {t('workspace.error_boundary.reload_app')}
            </button>
            <p className="mt-2 text-caption text-tertiary">
              {t('workspace.error_boundary.reload_hint')}
            </p>
          </>
        ) : (
          <button className="primary-action-button mt-section" type="button" onClick={onRetry}>
            <RotateCcw aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {t('common.retry')}
          </button>
        )}
      </div>
    </div>
  )
}

export function createSanitizedRootErrorOptions(): RootOptions {
  return {
    // Suppress React 19's default console.error(rawError) so user text and raw stacks never leak.
    // ViewErrorBoundary reports `'view'` in componentDidCatch; nested viewer boundaries that only
    // flip local fallback state get sanitized `'view'` fault reporting here without double-reporting.
    onCaughtError: (_error, errorInfo) => {
      if (errorInfo.errorBoundary instanceof ViewErrorBoundary) return
      try {
        window.pact?.reportRendererFault?.('view')
      } catch {
        // Diagnostic transport cannot break root error isolation.
      }
    },
    onUncaughtError: () => {
      try {
        window.pact?.reportRendererFault?.('error')
      } catch {
        // Diagnostic transport cannot break root error isolation.
      }
    },
    onRecoverableError: () => undefined,
  }
}
