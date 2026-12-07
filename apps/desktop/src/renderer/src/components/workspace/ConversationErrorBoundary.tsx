import { CircleAlert, RotateCcw } from 'lucide-react'
import { Component, Fragment, type ReactNode } from 'react'

import { useI18n } from '../../i18n/LocaleProvider'

interface Props {
  children: ReactNode
}

interface State {
  failed: boolean
  remount: number
  recentFailures: number[]
  locked: boolean
}

const FAILURE_WINDOW_MS = 60_000
const MAX_FAILURES = 3

/** Replaces only the disposable Conversation view; App still owns its draft. */
export class ConversationErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false, remount: 0, recentFailures: [], locked: false }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true }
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

  override render(): ReactNode {
    if (!this.state.failed) {
      return <Fragment key={this.state.remount}>{this.props.children}</Fragment>
    }

    return <ConversationErrorFallback locked={this.state.locked} onRetry={this.retry} />
  }
}

function ConversationErrorFallback({
  locked,
  onRetry,
}: {
  locked: boolean
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useI18n()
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
