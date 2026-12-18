import { Check, Copy, X } from 'lucide-react'
import { useEffect, useState } from 'react'

import type { RemoteClientPairingState, RemotePairingSessionState } from '@pact/contracts'

import { formatSasDisplay, parsePairingCode } from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'

function formatCountdown(expiresAt: string, nowMs: number): string {
  const remainingSec = Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 1000))
  const mins = Math.floor(remainingSec / 60)
  const secs = remainingSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

interface HostPairingModalProps {
  readonly pairing: RemotePairingSessionState
  readonly busy: boolean
  readonly onConfirmSas: (sasCode: string) => void
  readonly onRegenerate: () => void
  readonly onClose: () => void
}

export function HostPairingModal({
  pairing,
  busy,
  onConfirmSas,
  onRegenerate,
  onClose,
}: HostPairingModalProps): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (pairing.phase !== 'waiting_client' && pairing.phase !== 'verify_sas') return undefined
    const timer = setInterval(() => setNowMs(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [pairing.phase])

  const copyCode = (): void => {
    void navigator.clipboard?.writeText(pairing.code).catch(() => undefined)
    setCopied(true)
    setTimeout(() => setCopied(false), 1_800)
  }

  return (
    <dialog
      open
      aria-modal="true"
      aria-label={t('remote_control.pair_modal.title')}
      className="fixed inset-0 z-50 m-0 flex size-full max-h-none max-w-none items-center justify-center border-0 bg-black/50 p-4 text-inherit backdrop-blur-[2px]"
    >
      <div className="w-full max-w-[420px] overflow-hidden rounded-card border border-border-strong bg-surface-raised shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-body font-semibold text-primary">
            {t('remote_control.pair_modal.title')}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('remote_control.pair_modal.close_aria')}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-control text-secondary hover:bg-row-hover hover:text-primary"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </div>

        <div className="flex flex-col gap-3.5 p-4">
          {pairing.phase === 'waiting_client' ? (
            <>
              <p className="text-caption leading-relaxed text-secondary">
                {t('remote_control.pair_modal.code_tip')}
              </p>
              <div className="flex items-center justify-between gap-3 rounded-control border border-border-strong bg-code-surface px-3.5 py-3">
                <span className="font-mono text-[20px] font-semibold tracking-[0.06em] tabular-nums text-primary">
                  {pairing.code}
                </span>
                <button
                  type="button"
                  onClick={copyCode}
                  className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90"
                >
                  {copied ? (
                    <Check aria-hidden="true" className="size-3.5" strokeWidth={2} />
                  ) : (
                    <Copy aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
                  )}
                  <span>
                    {copied
                      ? t('remote_control.pair_modal.copied')
                      : t('remote_control.pair_modal.copy_code')}
                  </span>
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 text-caption text-tertiary">
                <span>{t('remote_control.pair_modal.waiting')}</span>
                <span className="shrink-0 tabular-nums">
                  {t('remote_control.pair_modal.remaining', {
                    time: formatCountdown(pairing.expiresAt, nowMs),
                  })}
                </span>
              </div>
            </>
          ) : pairing.phase === 'verify_sas' && pairing.pendingClient ? (
            <>
              <p className="text-body font-medium leading-snug text-primary">
                {t('remote_control.pair_modal.sas_prompt', { name: pairing.pendingClient.name })}
              </p>
              <div className="grid grid-cols-3 gap-2">
                {pairing.pendingClient.sasChoices.map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    disabled={busy}
                    onClick={() => onConfirmSas(choice)}
                    className="h-13 cursor-pointer rounded-control border border-border-strong bg-surface-muted font-mono text-[16px] font-semibold tracking-[0.06em] tabular-nums text-primary transition-colors hover:border-focus hover:bg-navigation-selected disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {formatSasDisplay(choice)}
                  </button>
                ))}
              </div>
              <p className="text-caption text-tertiary">
                {t('remote_control.pair_modal.sas_warning')}
              </p>
            </>
          ) : pairing.phase === 'completed' ? (
            <>
              <div className="flex items-center gap-2 rounded-control border border-status-ready-foreground/25 bg-status-ready-muted px-3 py-2.5 text-caption font-medium text-status-ready-foreground">
                <Check aria-hidden="true" className="size-4 shrink-0" strokeWidth={2} />
                <span>
                  {t('remote_control.pair_modal.verified', {
                    name: pairing.pendingClient?.name ?? '',
                  })}
                </span>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse hover:opacity-90"
                >
                  {t('remote_control.pair_modal.done')}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="rounded-control border border-danger/30 bg-danger-muted px-3 py-2.5 text-caption leading-relaxed text-danger">
                {pairing.phase === 'expired'
                  ? t('remote_control.pair_modal.expired')
                  : pairing.failureCode
                    ? t(`remote_control.pair_error.${pairing.failureCode}`)
                    : t('remote_control.pair_modal.failed')}
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={onRegenerate}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-50"
                >
                  {t('remote_control.pair_modal.regenerate')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </dialog>
  )
}

interface AddRemoteDeviceModalProps {
  readonly clientPairing: RemoteClientPairingState | undefined
  readonly actionError?: string | undefined
  readonly busy: boolean
  readonly onSubmitCode: (code: string) => void
  readonly onClose: () => void
}

export function AddRemoteDeviceModal({
  clientPairing,
  actionError,
  busy,
  onSubmitCode,
  onClose,
}: AddRemoteDeviceModalProps): React.JSX.Element {
  const { t } = useI18n()
  const [codeInput, setCodeInput] = useState('')
  const [localError, setLocalError] = useState<string | undefined>(undefined)

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault()
    const parsed = parsePairingCode(codeInput)
    if (!parsed) {
      setLocalError(t('remote_control.add_modal.invalid_code'))
      return
    }
    setLocalError(undefined)
    onSubmitCode(parsed.formatted)
  }

  return (
    <dialog
      open
      aria-modal="true"
      aria-label={t('remote_control.add_modal.title')}
      className="fixed inset-0 z-50 m-0 flex size-full max-h-none max-w-none items-center justify-center border-0 bg-black/50 p-4 text-inherit backdrop-blur-[2px]"
    >
      <div className="w-full max-w-[420px] overflow-hidden rounded-card border border-border-strong bg-surface-raised shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-body font-semibold text-primary">
            {t('remote_control.add_modal.title')}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('remote_control.add_modal.close_aria')}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-control text-secondary hover:bg-row-hover hover:text-primary"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </div>

        <div className="flex flex-col gap-3.5 p-4">
          {clientPairing?.phase === 'verify_sas' && clientPairing.sasCode ? (
            <>
              <p className="text-body font-medium text-primary">
                {t('remote_control.add_modal.sas_title', {
                  name: clientPairing.hostName ?? '',
                })}
              </p>
              <div className="flex items-center justify-center rounded-control border border-border-strong bg-code-surface py-4">
                <span className="font-mono text-[26px] font-semibold tracking-[0.12em] tabular-nums text-primary">
                  {formatSasDisplay(clientPairing.sasCode)}
                </span>
              </div>
              <p className="text-caption text-secondary">
                {t('remote_control.add_modal.sas_waiting')}
              </p>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted"
                >
                  {t('remote_control.add_modal.cancel')}
                </button>
              </div>
            </>
          ) : clientPairing?.phase === 'completed' ? (
            <>
              <div className="flex items-center gap-2 rounded-control border border-status-ready-foreground/25 bg-status-ready-muted px-3 py-2.5 text-caption font-medium text-status-ready-foreground">
                <Check aria-hidden="true" className="size-4 shrink-0" strokeWidth={2} />
                <span>
                  {t('remote_control.add_modal.completed', {
                    name: clientPairing.hostName ?? '',
                  })}
                </span>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse hover:opacity-90"
                >
                  {t('remote_control.pair_modal.done')}
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={handleSubmit} className="flex flex-col gap-3">
              <p className="text-caption leading-relaxed text-secondary">
                {t('remote_control.add_modal.description')}
              </p>
              <input
                type="text"
                autoFocus
                value={codeInput}
                onChange={(event) => {
                  setCodeInput(event.currentTarget.value.toUpperCase())
                  setLocalError(undefined)
                }}
                placeholder={t('remote_control.add_modal.placeholder')}
                className="h-9.5 w-full rounded-control border border-border-strong bg-code-surface px-3 font-mono text-body tracking-[0.06em] text-primary placeholder:text-tertiary focus:border-focus focus:outline-none"
              />
              {localError || actionError || clientPairing?.phase === 'failed' ? (
                <p className="text-caption text-danger" role="alert">
                  {localError ??
                    (clientPairing?.failureCode
                      ? t(`remote_control.pair_error.${clientPairing.failureCode}`)
                      : (actionError ?? t('remote_control.pair_error.rejected')))}
                </p>
              ) : null}
              <div className="flex justify-end gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted"
                >
                  {t('remote_control.add_modal.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={busy || clientPairing?.phase === 'connecting'}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {clientPairing?.phase === 'connecting'
                    ? t('remote_control.add_modal.connecting')
                    : t('remote_control.add_modal.connect')}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </dialog>
  )
}
