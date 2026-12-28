import { Globe, Info, Laptop, Lock, Plus, Server, TriangleAlert } from 'lucide-react'
import { useState } from 'react'

import {
  remoteRelayTokenSchema,
  validateRemoteRelayUrl,
  type RemoteTerminalAccessMode,
} from '@pact/contracts'

import type { RemoteControlFlow } from '../../../app/useRemoteControl'

import { isWebClientEnvironment } from '../../../app/client-environment'
import { useI18n } from '../../../i18n/LocaleProvider'
import { WebSessionSettingsCard } from '../../remote-web/WebSessionSettingsCard'
import { AddRemoteDeviceModal, HostPairingModal } from './PairingModals'

interface RemoteControlSettingsViewProps {
  readonly flow: RemoteControlFlow
}

export function RemoteControlSettingsView({
  flow,
}: RemoteControlSettingsViewProps): React.JSX.Element {
  const { t } = useI18n()
  const { status, loading, busy, loadError, actionError } = flow

  const [editingRelay, setEditingRelay] = useState(false)
  const [relayUrlDraft, setRelayUrlDraft] = useState('')
  const [relayTokenDraft, setRelayTokenDraft] = useState('')
  const [relayFormError, setRelayFormError] = useState<string | undefined>(undefined)
  const [addModalOpen, setAddModalOpen] = useState(false)

  const relayConfigured = Boolean(status?.relayConfigured)
  const locked = !relayConfigured
  const showRelayExpanded = !relayConfigured || editingRelay

  const openRelayEditor = (): void => {
    setRelayUrlDraft(status?.relayUrl ?? '')
    setRelayTokenDraft('')
    setRelayFormError(undefined)
    flow.clearActionError()
    setEditingRelay(true)
  }

  const handleSaveRelay = async (): Promise<void> => {
    const validated = validateRemoteRelayUrl(relayUrlDraft)
    if (!validated.ok) {
      setRelayFormError(t('remote_control.relay.url_error'))
      return
    }
    const strippedToken = relayTokenDraft
      .trim()
      .replace(/^Bearer\s+/iu, '')
      .trim()
    if (strippedToken && !remoteRelayTokenSchema.safeParse(strippedToken).success) {
      setRelayFormError(t('remote_control.relay.token_error'))
      return
    }
    setRelayFormError(undefined)
    const ok = await flow.saveRelay({
      relayUrl: validated.value.normalizedUrl,
      ...(strippedToken ? { relayToken: strippedToken } : {}),
    })
    if (ok) {
      setEditingRelay(false)
      setRelayTokenDraft('')
    }
  }

  const handleClearRelay = async (): Promise<void> => {
    const ok = await flow.clearRelay()
    if (ok) {
      setEditingRelay(false)
      setRelayUrlDraft('')
      setRelayTokenDraft('')
      setRelayFormError(undefined)
    }
  }

  if (loading && !status) {
    return (
      <main className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section py-spacious sm:px-spacious max-[699px]:px-4 max-[699px]:py-5">
        <p className="text-body text-secondary">{t('remote_control.loading')}</p>
      </main>
    )
  }

  if (loadError && !status) {
    return (
      <main className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col gap-4 px-section py-spacious sm:px-spacious max-[699px]:px-4 max-[699px]:py-5">
        <div
          className="flex items-center justify-between gap-3 rounded-control border border-danger/30 bg-danger-muted px-3.5 py-2.5 text-caption text-danger"
          role="alert"
        >
          <span>{t('remote_control.load_error')}</span>
          <button
            type="button"
            onClick={flow.retry}
            className="font-medium underline underline-offset-4"
          >
            {t('remote_control.retry')}
          </button>
        </div>
      </main>
    )
  }

  const onlineClientsCount = (status?.authorizedClients ?? []).filter((c) => c.connected).length
  const hostEnabled = Boolean(!locked && status?.hostEnabled)
  const terminalAccess: RemoteTerminalAccessMode = status?.terminalAccess ?? 'readonly'
  const terminalAccessOptions: readonly RemoteTerminalAccessMode[] = [
    'off',
    'readonly',
    'interactive',
  ]

  const hostStatusLabel = !hostEnabled
    ? t('remote_control.host.status_off')
    : !status?.relayConnected
      ? t('remote_control.host.status_connecting')
      : onlineClientsCount > 0
        ? t('remote_control.host.status_online_count', { count: onlineClientsCount })
        : t('remote_control.host.status_ready')

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section py-spacious sm:px-spacious max-[699px]:px-4 max-[699px]:py-5">
      <header className="border-b border-border pb-section">
        <h1 className="text-title font-medium tracking-[-0.025em] text-primary">
          {t('remote_control.title')}
        </h1>
        <p className="mt-group max-w-[68ch] text-body leading-relaxed text-secondary">
          {t('remote_control.subtitle')}
        </p>
      </header>

      <div className="flex flex-1 flex-col gap-4 py-section">
        {status?.safeStorageWarning ? (
          <output className="flex items-start gap-2 rounded-control border border-warning/30 bg-warning-muted px-3.5 py-2.5 text-caption text-warning">
            <TriangleAlert
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
              strokeWidth={1.85}
            />
            <span>{t(`remote_control.storage_warning.${status.safeStorageWarning}`)}</span>
          </output>
        ) : null}

        {status?.relayErrorCode ? (
          <div
            className="flex items-start gap-2 rounded-control border border-danger/30 bg-danger-muted px-3.5 py-2.5 text-caption text-danger"
            role="alert"
          >
            <TriangleAlert
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
              strokeWidth={1.85}
            />
            <span>{t(`remote_control.relay.error.${status.relayErrorCode}`)}</span>
          </div>
        ) : null}

        {actionError && !showRelayExpanded && !addModalOpen ? (
          <div
            className="flex items-center justify-between gap-3 rounded-control border border-danger/30 bg-danger-muted px-3.5 py-2.5 text-caption text-danger"
            role="alert"
          >
            <span>{actionError}</span>
            <button
              type="button"
              onClick={flow.clearActionError}
              className="shrink-0 font-medium underline underline-offset-4"
            >
              {t('remote_control.pair_modal.done')}
            </button>
          </div>
        ) : null}

        {/* Card 1: Relay server (expanded when unconfigured; auto-collapses to 1 crisp line once configured) */}
        <section
          className="overflow-hidden rounded-card border border-border bg-surface-raised"
          aria-label={t('remote_control.relay.title')}
        >
          {!showRelayExpanded ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <Server
                  aria-hidden="true"
                  className="size-4 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="text-body font-medium text-primary">
                  {t('remote_control.relay.title')}
                </span>
                <span className="truncate font-mono text-caption text-secondary">
                  {status?.relayUrl}
                </span>
                <span className="inline-flex h-5.5 items-center gap-1.5 rounded-pill bg-status-ready-muted px-2 text-[11.5px] font-medium text-status-ready-foreground">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                  <span>
                    {status?.relayConnected
                      ? t('remote_control.relay.status_connected')
                      : t('remote_control.relay.status_saved')}
                  </span>
                </span>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={openRelayEditor}
                className="inline-flex h-7.5 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-45"
              >
                {t('remote_control.relay.edit')}
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-2">
                  <h2 className="text-body font-medium text-primary">
                    {t('remote_control.relay.title')}
                  </h2>
                  <span
                    className={`inline-flex h-5.5 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${
                      status?.relayConnected
                        ? 'bg-status-ready-muted text-status-ready-foreground'
                        : 'border border-border bg-surface-muted text-secondary'
                    }`}
                  >
                    {status?.relayConnected ? (
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                    ) : null}
                    <span>
                      {status?.relayConnected
                        ? t('remote_control.relay.status_connected')
                        : relayConfigured
                          ? t('remote_control.relay.status_saved')
                          : t('remote_control.relay.status_unconfigured')}
                    </span>
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {relayConfigured ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleClearRelay()}
                        className="inline-flex h-7.5 cursor-pointer items-center rounded-control px-2.5 text-caption font-medium text-danger hover:bg-danger-muted disabled:opacity-45"
                      >
                        {t('remote_control.relay.clear')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setEditingRelay(false)
                          setRelayFormError(undefined)
                          flow.clearActionError()
                        }}
                        className="inline-flex h-7.5 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-45"
                      >
                        {t('remote_control.relay.cancel')}
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveRelay()}
                    className="inline-flex h-7.5 cursor-pointer items-center rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {busy ? t('remote_control.relay.testing') : t('remote_control.relay.test_save')}
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-3 border-t border-border px-4 py-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
                  <div>
                    <label
                      htmlFor="remote-relay-url"
                      className="mb-1 block text-caption font-medium text-secondary"
                    >
                      {t('remote_control.relay.url_label')}
                    </label>
                    <input
                      id="remote-relay-url"
                      type="text"
                      value={relayUrlDraft}
                      onChange={(event) => {
                        setRelayUrlDraft(event.currentTarget.value)
                        setRelayFormError(undefined)
                        flow.clearActionError()
                      }}
                      placeholder={t('remote_control.relay.url_placeholder')}
                      className="h-9 w-full rounded-control border border-border-strong bg-code-surface px-2.5 font-mono text-[12.5px] text-primary placeholder:text-tertiary focus:border-focus focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="remote-relay-token"
                      className="mb-1 block text-caption font-medium text-secondary"
                    >
                      {t('remote_control.relay.token_label')}
                    </label>
                    <input
                      id="remote-relay-token"
                      type="password"
                      value={relayTokenDraft}
                      onChange={(event) => setRelayTokenDraft(event.currentTarget.value)}
                      placeholder={
                        status?.hasRelayToken
                          ? t('remote_control.relay.token_saved_placeholder')
                          : t('remote_control.relay.token_placeholder')
                      }
                      className="h-9 w-full rounded-control border border-border-strong bg-code-surface px-2.5 font-mono text-[12.5px] text-primary placeholder:text-tertiary focus:border-focus focus:outline-none"
                    />
                  </div>
                </div>

                {relayFormError || actionError ? (
                  <p className="text-caption text-danger" role="alert">
                    {relayFormError ?? actionError}
                  </p>
                ) : null}
              </div>
            </>
          )}
        </section>

        {/* Single-line unconfigured gate hint */}
        {locked ? (
          <output className="flex items-center gap-2 px-1 text-caption text-secondary">
            <Info
              aria-hidden="true"
              className="size-3.5 shrink-0 text-tertiary"
              strokeWidth={1.75}
            />
            <span>{t('remote_control.gate_hint')}</span>
          </output>
        ) : null}

        {/* Card 2: Allow remote connections to THIS computer (Desktop only) */}
        {!isWebClientEnvironment() ? (
          <section
            className={`overflow-hidden rounded-card border border-border bg-surface-raised transition-opacity ${
              locked ? 'opacity-50' : ''
            }`}
            aria-label={t('remote_control.host.title')}
          >
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-body font-medium text-primary">
                    {t('remote_control.host.title')}
                  </h2>
                  <span
                    className={`inline-flex h-5.5 items-center rounded-pill px-2 text-[11.5px] font-medium ${
                      hostEnabled && status?.relayConnected
                        ? 'bg-status-ready-muted text-status-ready-foreground'
                        : 'border border-border bg-surface-muted text-secondary'
                    }`}
                  >
                    {hostStatusLabel}
                  </span>
                  {hostEnabled ? (
                    <span className="inline-flex h-5.5 items-center gap-1 rounded-pill bg-status-info-muted px-2 text-[11.5px] font-medium text-status-info-foreground">
                      <Lock aria-hidden="true" className="size-3" strokeWidth={1.85} />
                      <span>{t('remote_control.host.e2ee_badge')}</span>
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-caption leading-relaxed text-secondary">
                  {t('remote_control.host.description')}
                </p>
              </div>

              <span className="relative inline-flex h-[22px] w-10 shrink-0 items-center">
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={hostEnabled}
                  aria-label={t('remote_control.host.title')}
                  checked={hostEnabled}
                  disabled={locked || busy}
                  onChange={(event) => void flow.setHostEnabled(event.currentTarget.checked)}
                  className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                />
                <span
                  aria-hidden="true"
                  className="h-full w-full rounded-pill border border-border-strong bg-surface-muted transition-colors peer-checked:border-transparent peer-checked:bg-focus peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus peer-disabled:opacity-55"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute left-[3px] top-[3px] size-4 rounded-pill bg-white shadow-xs transition-transform peer-checked:translate-x-[18px]"
                />
              </span>
            </div>

            {hostEnabled ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-muted/40 px-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-body font-medium text-primary">
                        {t('remote_control.host.terminal_title')}
                      </h3>
                      {terminalAccess === 'readonly' ? (
                        <span className="inline-flex h-5 items-center rounded-pill border border-border bg-surface-raised px-2 text-[11.5px] font-medium text-secondary">
                          {t('remote_control.host.terminal_default')}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-caption leading-relaxed text-secondary">
                      {t(`remote_control.host.terminal_desc.${terminalAccess}`)}
                    </p>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('remote_control.host.terminal_title')}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-control border border-border-strong bg-surface-raised p-0.5"
                  >
                    {terminalAccessOptions.map((mode) => {
                      const selected = terminalAccess === mode
                      return (
                        <label
                          key={mode}
                          data-remote-terminal-access={mode}
                          className={`inline-flex h-7 items-center rounded-[6px] px-2.5 text-caption font-medium transition-colors focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus ${
                            busy ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
                          } ${
                            selected
                              ? 'bg-surface-inverse text-inverse'
                              : 'text-secondary hover:bg-surface-muted hover:text-primary'
                          }`}
                        >
                          <input
                            type="radio"
                            name="remote-terminal-access"
                            value={mode}
                            checked={selected}
                            disabled={busy}
                            onChange={() => {
                              if (!selected) void flow.setTerminalAccess(mode)
                            }}
                            className="sr-only"
                          />
                          {t(`remote_control.host.terminal_mode.${mode}`)}
                        </label>
                      )
                    })}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-body font-medium text-primary">
                      {t('remote_control.host.pair_title')}
                    </h3>
                    <p className="mt-0.5 text-caption text-secondary">
                      {t('remote_control.host.pair_desc')}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void flow.startPairing()}
                    className="inline-flex h-8 shrink-0 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {t('remote_control.host.show_code')}
                  </button>
                </div>

                {(status?.authorizedClients ?? []).map((client) => (
                  <div
                    key={client.deviceId}
                    className="flex items-center justify-between gap-3 border-t border-border px-4 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-control border border-border bg-surface-muted text-secondary">
                        <Laptop aria-hidden="true" className="size-4" strokeWidth={1.75} />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-body font-medium text-primary">
                            {client.name}
                          </span>
                          <span
                            aria-hidden="true"
                            className={`size-1.5 shrink-0 rounded-full ${
                              client.connected ? 'bg-status-ready-foreground' : 'bg-tertiary'
                            }`}
                          />
                        </div>
                        <p className="text-caption text-secondary">
                          {client.connected
                            ? client.latencyMs !== undefined
                              ? t('remote_control.host.device_connected_rtt', {
                                  ms: client.latencyMs,
                                })
                              : t('remote_control.host.device_connected')
                            : t('remote_control.host.device_offline')}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {client.connected ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void flow.disconnectClient(client.deviceId)}
                          className="inline-flex h-7.5 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-45"
                        >
                          {t('remote_control.host.disconnect')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void flow.revokeClient(client.deviceId)}
                        className="inline-flex h-7.5 cursor-pointer items-center rounded-control px-2.5 text-caption font-medium text-danger hover:bg-danger-muted disabled:opacity-45"
                      >
                        {t('remote_control.host.remove')}
                      </button>
                    </div>
                  </div>
                ))}
              </>
            ) : null}
          </section>
        ) : null}

        {/* Card 3: Remote devices controlled FROM this computer */}
        <section
          className={`overflow-hidden rounded-card border border-border bg-surface-raised transition-opacity ${
            locked ? 'opacity-50' : ''
          }`}
          aria-label={t('remote_control.devices.title')}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <h2 className="text-body font-medium text-primary">
                {t('remote_control.devices.title')}
              </h2>
              <p className="mt-0.5 text-caption text-secondary">
                {t('remote_control.devices.description')}
              </p>
            </div>
            <button
              type="button"
              disabled={locked || busy}
              onClick={() => {
                flow.clearActionError()
                setAddModalOpen(true)
              }}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Plus aria-hidden="true" className="size-3.5" strokeWidth={2} />
              <span>{t('remote_control.devices.add_button')}</span>
            </button>
          </div>

          {!locked ? (
            (status?.addedHosts ?? []).length === 0 ? (
              <div className="border-t border-border px-4 py-3.5 text-caption text-secondary">
                {t('remote_control.devices.empty')}
              </div>
            ) : (
              (status?.addedHosts ?? []).map((host) => {
                const online = host.connectionState === 'connected'
                const reconnecting = host.connectionState === 'reconnecting'
                return (
                  <div
                    key={host.hostId}
                    className="flex items-center justify-between gap-3 border-t border-border px-4 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className={`flex size-8 shrink-0 items-center justify-center rounded-control border border-border bg-surface-muted ${
                          online ? 'text-focus' : 'text-tertiary'
                        }`}
                      >
                        <Globe aria-hidden="true" className="size-4" strokeWidth={1.75} />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-body font-medium text-primary">
                            {t('remote_control.devices.remote_prefix', { name: host.name })}
                          </span>
                          <span
                            aria-hidden="true"
                            className={`size-1.5 shrink-0 rounded-full ${
                              online
                                ? 'bg-status-ready-foreground'
                                : reconnecting
                                  ? 'bg-warning'
                                  : 'bg-tertiary'
                            }`}
                          />
                        </div>
                        <p className="text-caption text-secondary">
                          {online
                            ? host.latencyMs !== undefined
                              ? t('remote_control.devices.state_connected_rtt', {
                                  ms: host.latencyMs,
                                })
                              : t('remote_control.devices.state_connected')
                            : reconnecting
                              ? t('remote_control.devices.state_reconnecting')
                              : t('remote_control.devices.state_offline')}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {online || reconnecting ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void flow.disconnectHost(host.hostId)}
                          className="inline-flex h-7.5 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-45"
                        >
                          {t('remote_control.host.disconnect')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void flow.removeHost(host.hostId)}
                        className="inline-flex h-7.5 cursor-pointer items-center rounded-control px-2.5 text-caption font-medium text-danger hover:bg-danger-muted disabled:opacity-45"
                      >
                        {t('remote_control.host.remove')}
                      </button>
                    </div>
                  </div>
                )
              })
            )
          ) : null}
        </section>

        {isWebClientEnvironment() ? <WebSessionSettingsCard /> : null}
      </div>

      {status?.activePairing ? (
        <HostPairingModal
          pairing={status.activePairing}
          busy={busy}
          onConfirmSas={(sasCode) => void flow.confirmPairingSas(sasCode)}
          onRegenerate={() => void flow.startPairing()}
          onClose={() => void flow.cancelPairing()}
        />
      ) : null}

      {addModalOpen ? (
        <AddRemoteDeviceModal
          clientPairing={status?.clientPairing}
          actionError={actionError}
          busy={busy}
          onSubmitCode={(code) => void flow.pairWithHost(code)}
          onClose={() => {
            setAddModalOpen(false)
            flow.clearActionError()
            void flow.cancelClientPairing()
          }}
        />
      ) : null}
    </main>
  )
}
