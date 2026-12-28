import { Globe } from 'lucide-react'
import { useEffect, useState } from 'react'

import type { RemoteActiveHostContext } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

const AUTO_RECONNECT_GRACE_MS = 1_200

export interface RemoteComposerConnectionNoticeProps {
  readonly activeHost: RemoteActiveHostContext | undefined
  readonly onReconnect?: ((hostId: string) => void) | undefined
  readonly immediateRevealToken?: number | undefined
  readonly announce?: boolean | undefined
}

/**
 * Single connection status surface rendered directly above the composer input box whenever the
 * currently open remote session is disconnected or actively reconnecting beyond a brief grace
 * window (1.2s) for transient network blips.
 */
export function RemoteComposerConnectionNotice({
  activeHost,
  onReconnect,
  immediateRevealToken = 0,
  announce = true,
}: RemoteComposerConnectionNoticeProps): React.JSX.Element | null {
  const { t } = useI18n()
  const activeHostId = activeHost?.kind === 'remote' ? (activeHost.hostId ?? '') : ''
  const isRemoteNonConnected = Boolean(
    activeHost && activeHost.kind === 'remote' && activeHost.connectionState !== 'connected',
  )
  const hostId = isRemoteNonConnected ? activeHostId : ''
  const isAutoReconnecting =
    isRemoteNonConnected &&
    (activeHost?.autoReconnecting ??
      (activeHost?.connectionState === 'connecting' ||
        activeHost?.connectionState === 'reconnecting'))
  const isAutoReconnectingCycle = isRemoteNonConnected && isAutoReconnecting && Boolean(hostId)

  const [graceElapsedHostId, setGraceElapsedHostId] = useState<string>('')
  const [revealBaseline, setRevealBaseline] = useState<{
    readonly hostId: string
    readonly token: number
  }>(() => ({ hostId: activeHostId, token: immediateRevealToken }))
  const [prevCycleState, setPrevCycleState] = useState(() => ({
    hostId: activeHostId,
    isRemoteNonConnected,
    isAutoReconnectingCycle,
  }))

  // Adjust cycle-scoped grace and reveal baseline when host or connection cycle changes.
  // Keeping the previous baseline while remaining connected lets an RPC-before-status race
  // reveal at 0ms when the non-connected frame arrives right after the failed RPC.
  if (
    prevCycleState.hostId !== activeHostId ||
    prevCycleState.isRemoteNonConnected !== isRemoteNonConnected ||
    prevCycleState.isAutoReconnectingCycle !== isAutoReconnectingCycle
  ) {
    const hostChanged = prevCycleState.hostId !== activeHostId
    const reconnected = prevCycleState.isRemoteNonConnected && !isRemoteNonConnected
    const leftAutoCycle = prevCycleState.isAutoReconnectingCycle && !isAutoReconnectingCycle
    setPrevCycleState({
      hostId: activeHostId,
      isRemoteNonConnected,
      isAutoReconnectingCycle,
    })
    if (hostChanged || reconnected || !activeHostId) {
      setRevealBaseline({ hostId: activeHostId, token: immediateRevealToken })
    }
    if (hostChanged || leftAutoCycle || !isAutoReconnectingCycle) {
      setGraceElapsedHostId('')
    }
  }

  // If immediateRevealToken bumped while staying connected (no disconnect arrived within 2s),
  // advance the baseline so a future unrelated transient blip still receives its 1.2s grace.
  useEffect(() => {
    if (
      isRemoteNonConnected ||
      !activeHostId ||
      revealBaseline.hostId !== activeHostId ||
      immediateRevealToken <= revealBaseline.token
    ) {
      return undefined
    }
    const settleTimer = window.setTimeout(() => {
      setRevealBaseline({ hostId: activeHostId, token: immediateRevealToken })
    }, 2_000)
    return () => {
      window.clearTimeout(settleTimer)
    }
  }, [
    activeHostId,
    immediateRevealToken,
    isRemoteNonConnected,
    revealBaseline.hostId,
    revealBaseline.token,
  ])

  // Start ONE 1.2s grace timer per disconnect cycle for hostId while auto-reconnecting;
  // never reset when connectionState oscillates within the same auto-reconnecting cycle.
  useEffect(() => {
    if (!isAutoReconnectingCycle) {
      return undefined
    }
    const timer = window.setTimeout(() => {
      setGraceElapsedHostId(hostId)
    }, AUTO_RECONNECT_GRACE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [hostId, isAutoReconnectingCycle])

  if (!isRemoteNonConnected || !activeHost) {
    return null
  }

  const immediatelyRevealed =
    revealBaseline.hostId === hostId && immediateRevealToken > revealBaseline.token
  if (isAutoReconnecting && graceElapsedHostId !== hostId && !immediatelyRevealed) {
    return null
  }

  const name = activeHost.hostName ?? ''
  const failureReason = activeHost.failureReason
  const isOfflineAutoRetrying = isAutoReconnecting && activeHost.connectionState === 'offline'
  const showWarningTone = !isAutoReconnecting
  const canManualReconnect = Boolean(
    activeHost.hostId &&
    onReconnect &&
    (!isAutoReconnecting || isOfflineAutoRetrying) &&
    failureReason !== 'incompatible_version',
  )

  const message = isAutoReconnecting
    ? activeHost.connectionState === 'connecting'
      ? t('remote_control.composer.connecting', { name })
      : isOfflineAutoRetrying
        ? t('remote_control.composer.offline_retrying', { name })
        : t('remote_control.composer.reconnecting', { name })
    : failureReason === 'incompatible_version'
      ? t('remote_control.composer.incompatible_version', { name })
      : failureReason === 'unauthorized'
        ? t('remote_control.composer.unauthorized', { name })
        : failureReason === 'host_not_allowed'
          ? t('remote_control.composer.host_not_allowed', { name })
          : failureReason === 'monthly_limit'
            ? t('remote_control.composer.monthly_limit', { name })
            : failureReason === 'connection_failed'
              ? t('remote_control.composer.connection_failed', { name })
              : t('remote_control.composer.disconnected', { name })

  const Container = announce ? 'output' : 'div'
  return (
    <Container
      data-testid="remote-composer-connection-notice"
      data-remote-connection-state={activeHost.connectionState}
      data-remote-failure-reason={failureReason ?? undefined}
      data-remote-auto-reconnecting={isAutoReconnecting ? 'true' : 'false'}
      className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-caption font-medium ${
        showWarningTone
          ? 'border-status-warning/30 bg-status-warning-muted text-status-warning-foreground'
          : 'border-border-strong bg-surface-muted text-secondary'
      }`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Globe
          aria-hidden="true"
          className={`size-3.5 shrink-0 ${
            showWarningTone ? 'text-current' : 'text-focus pact-globe-breathe'
          }`}
          strokeWidth={1.9}
        />
        <span className="truncate">{message}</span>
      </span>
      {canManualReconnect ? (
        <button
          type="button"
          onClick={() => onReconnect!(activeHost.hostId!)}
          data-testid="remote-composer-reconnect-button"
          className={
            showWarningTone
              ? 'shrink-0 cursor-pointer rounded-control border border-status-warning/40 px-2.5 py-0.5 text-[11.5px] font-medium text-status-warning-foreground transition-colors hover:bg-status-warning/15'
              : 'shrink-0 cursor-pointer rounded-control border border-border-strong bg-surface-raised px-2.5 py-0.5 text-[11.5px] font-medium text-primary transition-colors hover:bg-row-hover'
          }
        >
          {isOfflineAutoRetrying
            ? t('remote_control.composer.reconnect_now')
            : t('remote_control.sidebar.reconnect')}
        </button>
      ) : null}
    </Container>
  )
}
