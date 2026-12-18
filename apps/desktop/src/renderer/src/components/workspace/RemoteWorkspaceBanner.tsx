import { Globe } from 'lucide-react'

import type { RemoteActiveHostContext } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export interface RemoteComposerConnectionNoticeProps {
  readonly activeHost: RemoteActiveHostContext | undefined
  readonly onReconnect?: ((hostId: string) => void) | undefined
}

/**
 * Compact status strip rendered directly above the composer input box whenever the
 * currently open remote session is disconnected or actively reconnecting.
 */
export function RemoteComposerConnectionNotice({
  activeHost,
  onReconnect,
}: RemoteComposerConnectionNoticeProps): React.JSX.Element | null {
  const { t } = useI18n()
  if (!activeHost || activeHost.kind !== 'remote' || activeHost.connectionState === 'connected') {
    return null
  }
  const name = activeHost.hostName ?? ''
  const isReconnecting =
    activeHost.connectionState === 'reconnecting' || activeHost.connectionState === 'connecting'
  const message =
    activeHost.connectionState === 'connecting'
      ? t('remote_control.composer.connecting', { name })
      : activeHost.connectionState === 'reconnecting'
        ? t('remote_control.composer.reconnecting', { name })
        : t('remote_control.composer.disconnected', { name })

  return (
    <output
      data-testid="remote-composer-connection-notice"
      data-remote-connection-state={activeHost.connectionState}
      className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-caption font-medium ${
        isReconnecting
          ? 'border-border-strong bg-surface-muted text-secondary'
          : 'border-status-warning/30 bg-status-warning-muted text-status-warning-foreground'
      }`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Globe
          aria-hidden="true"
          className={`size-3.5 shrink-0 ${isReconnecting ? 'text-focus pact-globe-breathe' : 'text-current'}`}
          strokeWidth={1.9}
        />
        <span className="truncate">{message}</span>
      </span>
      {!isReconnecting && activeHost.hostId && onReconnect ? (
        <button
          type="button"
          onClick={() => onReconnect(activeHost.hostId!)}
          data-testid="remote-composer-reconnect-button"
          className="shrink-0 cursor-pointer rounded-control border border-status-warning/40 px-2.5 py-0.5 text-[11.5px] font-medium text-status-warning-foreground transition-colors hover:bg-status-warning/15"
        >
          {t('remote_control.sidebar.reconnect')}
        </button>
      ) : null}
    </output>
  )
}
