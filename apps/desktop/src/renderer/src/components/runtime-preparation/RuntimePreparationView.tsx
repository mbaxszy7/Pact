import { ArrowLeft, FolderOpen, Plus } from 'lucide-react'

import type { RuntimeAgentId, RuntimeAgentReadiness, RuntimePreparation } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { RUNTIME_MINIMUM_VERSIONS } from '@pact/contracts'
import { createI18n } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

interface RuntimePreparationViewProps {
  preparation?: RuntimePreparation | undefined
  loading: boolean
  choosingAgent?: RuntimeAgentId | undefined
  error?: string | undefined
  canReturnToWorkspace: boolean
  onBack: () => void
  onRetry: () => void
  onContinue: () => void
  onChooseExecutable: (agentId: RuntimeAgentId) => void
}

const agentMeta = {
  claude: { name: 'Claude Code', mark: 'C', installKey: 'onboarding.install.claude' as const },
  codex: { name: 'Codex', mark: 'X', installKey: 'onboarding.install.codex' as const },
  agy: { name: 'Antigravity', mark: 'A', installKey: 'onboarding.install.agy' as const },
} as const

function statusCopy(
  agent: RuntimeAgentReadiness | undefined,
  loading: boolean,
  t: I18nRuntime['t'],
): {
  label: string
  detail: string
  tone: 'checking' | 'ready' | 'warning' | 'danger'
} {
  if (!agent) {
    return loading
      ? {
          label: t('onboarding.status.checking'),
          detail: t('onboarding.status.checking_detail'),
          tone: 'checking',
        }
      : {
          label: t('onboarding.status.not_checked'),
          detail: t('onboarding.status.not_checked_detail'),
          tone: 'warning',
        }
  }
  switch (agent.state) {
    case 'ready':
      return {
        label: t('onboarding.status.ready'),
        detail: t('onboarding.status.ready_detail'),
        tone: 'ready',
      }
    case 'missing':
      return {
        label: t('onboarding.status.missing'),
        detail: agent.executablePath
          ? (agent.detail ?? t(agentMeta[agent.agentId].installKey))
          : agent.detail && agent.detail !== 'No executable was found.'
            ? agent.detail
            : t(agentMeta[agent.agentId].installKey),
        tone: 'danger',
      }
    case 'unsupported_version':
      return {
        label: t('onboarding.status.upgrade'),
        detail:
          agent.detail ??
          t('onboarding.status.upgrade_detail', {
            minVersion: RUNTIME_MINIMUM_VERSIONS[agent.agentId],
            agent: agentMeta[agent.agentId].name,
          }),
        tone: 'warning',
      }
    case 'authentication_required':
      return {
        label:
          agent.agentId === 'claude'
            ? t('onboarding.status.setup_required')
            : t('onboarding.status.signin_required'),
        detail:
          agent.detail ??
          (agent.agentId === 'claude'
            ? t('onboarding.status.claude_auth')
            : agent.agentId === 'agy'
              ? t('onboarding.status.agy_auth')
              : t('onboarding.status.codex_auth')),
        tone: 'warning',
      }
    case 'startup_failed':
      return {
        label: t('onboarding.status.startup_failed'),
        detail: agent.detail ?? t('onboarding.status.startup_failed_detail'),
        tone: 'danger',
      }
    case 'cannot_verify':
      return {
        label: t('onboarding.status.cannot_verify'),
        detail: agent.detail ?? t('onboarding.status.cannot_verify_detail'),
        tone: 'warning',
      }
  }
  return {
    label: t('onboarding.status.cannot_verify'),
    detail: t('onboarding.status.unreadable_detail'),
    tone: 'warning',
  }
}

const statusClasses = {
  checking: 'bg-surface-muted text-secondary',
  ready: 'bg-status-ready-muted text-status-ready-foreground',
  warning: 'bg-status-warning-muted text-status-warning-foreground',
  danger: 'bg-danger-muted text-danger',
} as const

function AgentBridge({
  preparation,
  loading,
}: {
  preparation?: RuntimePreparation | undefined
  loading: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const readyCount = preparation?.agents.filter((agent) => agent.state === 'ready').length ?? 0
  return (
    <div
      className="runtime-bridge"
      data-loading={loading}
      aria-label={t('onboarding.bridge_aria', { readyCount })}
    >
      <span className="runtime-bridge-node bg-speaker-claude text-speaker-claude-foreground">
        C
      </span>
      <span className="runtime-bridge-track" aria-hidden="true">
        <span className="runtime-bridge-signal" />
      </span>
      <span className="runtime-bridge-node bg-speaker-codex text-speaker-codex-foreground">X</span>
      <span className="runtime-bridge-track" aria-hidden="true">
        <span className="runtime-bridge-signal runtime-bridge-signal-delayed" />
      </span>
      <span className="runtime-bridge-core" aria-hidden="true">
        <Plus className="size-4" strokeWidth={1.75} />
      </span>
      <span className="runtime-bridge-track" aria-hidden="true">
        <span className="runtime-bridge-signal" />
      </span>
      <span className="runtime-bridge-node bg-speaker-agy text-speaker-agy-foreground">A</span>
    </div>
  )
}

function RuntimeRow({
  agentId,
  readiness,
  loading,
  choosing,
  onChooseExecutable,
}: {
  agentId: RuntimeAgentId
  readiness?: RuntimeAgentReadiness | undefined
  loading: boolean
  choosing: boolean
  onChooseExecutable: (agentId: RuntimeAgentId) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const status = statusCopy(loading ? undefined : readiness, loading, t)
  const copy = agentMeta[agentId]
  const hasExecutable = !loading && Boolean(readiness?.executablePath)
  return (
    <article
      className="runtime-row"
      data-agent={agentId}
      data-state={loading ? 'checking' : (readiness?.state ?? 'cannot_verify')}
    >
      <span className="runtime-agent-mark" aria-hidden="true">
        <span>{copy.mark}</span>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-7 flex-wrap items-center gap-2">
          <h2 className="text-subtitle font-medium tracking-[-0.015em] text-primary">
            {copy.name}
          </h2>
          <span className={`runtime-status ${statusClasses[status.tone]}`} aria-live="polite">
            {loading ? <span className="runtime-status-dot" aria-hidden="true" /> : null}
            {status.label}
          </span>
        </div>
        <p className="mt-1 max-w-[65ch] text-body leading-relaxed text-secondary">
          {status.detail}
        </p>

        {hasExecutable && readiness?.executablePath ? (
          <div className="runtime-path-line">
            <span
              className="min-w-0 truncate font-mono text-caption text-tertiary"
              title={readiness.executablePath}
            >
              {readiness.executablePath}
            </span>
            <button
              className="runtime-path-action"
              type="button"
              disabled={choosing}
              onClick={() => onChooseExecutable(agentId)}
            >
              {choosing ? t('onboarding.opening') : t('onboarding.change_path')}
            </button>
          </div>
        ) : null}
        {!loading && readiness?.version ? (
          <p className="mt-1 text-caption text-tertiary">
            {t('onboarding.detected_version', { version: readiness.version })}
          </p>
        ) : null}

        {!hasExecutable && !loading && readiness ? (
          <button
            className="runtime-locate-action"
            type="button"
            disabled={choosing}
            onClick={() => onChooseExecutable(agentId)}
          >
            <FolderOpen aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {choosing ? t('onboarding.opening') : t('onboarding.locate_manually')}
          </button>
        ) : null}

        {loading ? <div className="runtime-scan-line" aria-hidden="true" /> : null}
      </div>
    </article>
  )
}

const defaultI18n = createI18n('en')

export function runtimeReadinessUnavailableReason(
  agent: RuntimeAgentReadiness | undefined,
  t: I18nRuntime['t'] = defaultI18n.t,
): string | undefined {
  if (!agent) return t('onboarding.status.not_checked')
  if (agent.state === 'ready') return undefined
  return statusCopy(agent, false, t).label
}

export function RuntimePreparationView({
  preparation,
  loading,
  choosingAgent,
  error,
  canReturnToWorkspace,
  onBack,
  onRetry,
  onContinue,
  onChooseExecutable,
}: RuntimePreparationViewProps): React.JSX.Element {
  const { t } = useI18n()
  const readiness = new Map(preparation?.agents.map((agent) => [agent.agentId, agent]))
  const readyCount = preparation?.agents.filter((agent) => agent.state === 'ready').length ?? 0
  const ready = readyCount >= 1
  return (
    <section
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-canvas text-primary"
      aria-labelledby="runtime-preparation-title"
    >
      <header className="pact-titlebar h-12 shrink-0 bg-canvas">
        <div className="pact-titlebar-content flex h-full items-center px-section">
          <span className="text-body font-medium tracking-[-0.015em]">Pact</span>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 p-1.5 pt-0">
        <div className="workspace-sheet min-h-0 flex-1 overflow-auto">
          <main className="mx-auto flex min-h-full w-full max-w-[58rem] flex-col px-section py-spacious sm:px-spacious">
            {canReturnToWorkspace ? (
              <button
                className="pact-pressable mb-section flex h-8 items-center gap-2 self-start rounded-xl px-2.5 text-caption font-medium text-primary hover:bg-row-hover"
                type="button"
                onClick={onBack}
              >
                <ArrowLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
                {t('onboarding.back_to_workspace')}
              </button>
            ) : null}

            <div className="grid items-end gap-section border-b border-border pb-spacious sm:grid-cols-[minmax(0,1fr)_auto]">
              <div>
                <h1
                  id="runtime-preparation-title"
                  className="max-w-[14ch] text-title font-medium tracking-[-0.025em]"
                >
                  {t('onboarding.title')}
                </h1>
                <p className="mt-group max-w-[60ch] text-body leading-relaxed text-secondary">
                  {t('onboarding.subtitle')}
                </p>
              </div>
              <div className="justify-self-start sm:justify-self-end">
                <AgentBridge preparation={preparation} loading={loading} />
                <p className="mt-2 text-center text-caption text-tertiary tabular-nums">
                  {loading
                    ? t('onboarding.checking_locally')
                    : t('onboarding.ready_summary', { readyCount })}
                </p>
              </div>
            </div>

            {error ? (
              <div
                className="mt-section flex flex-wrap items-center justify-between gap-group rounded-control bg-danger-muted px-group py-3 text-caption text-danger"
                role="alert"
              >
                <span>{error}</span>
                <button
                  className="h-8 rounded-control border border-current px-3 font-medium hover:bg-surface-raised/30"
                  type="button"
                  onClick={onRetry}
                >
                  {t('common.retry')}
                </button>
              </div>
            ) : null}

            <div className="runtime-agent-list" aria-busy={loading}>
              <RuntimeRow
                agentId="claude"
                readiness={readiness.get('claude')}
                loading={loading}
                choosing={choosingAgent === 'claude'}
                onChooseExecutable={onChooseExecutable}
              />
              <RuntimeRow
                agentId="codex"
                readiness={readiness.get('codex')}
                loading={loading}
                choosing={choosingAgent === 'codex'}
                onChooseExecutable={onChooseExecutable}
              />
              <RuntimeRow
                agentId="agy"
                readiness={readiness.get('agy')}
                loading={loading}
                choosing={choosingAgent === 'agy'}
                onChooseExecutable={onChooseExecutable}
              />
            </div>

            <footer className="mt-auto flex flex-wrap items-center justify-between gap-group pt-spacious">
              <output className="flex items-center gap-2 text-caption" aria-live="polite">
                <span
                  className={`size-2 rounded-full ${ready ? 'bg-status-ready' : 'bg-status-warning'}`}
                  aria-hidden="true"
                />
                <span className={ready ? 'text-status-ready-foreground' : 'text-secondary'}>
                  {ready
                    ? canReturnToWorkspace
                      ? t('onboarding.footer.ready_workspace')
                      : t('onboarding.footer.ready_next')
                    : t('onboarding.footer.connect_one')}
                </span>
              </output>
              <button
                className="primary-action-button"
                type="button"
                disabled={loading}
                data-busy={loading}
                aria-busy={loading}
                onClick={ready ? onContinue : onRetry}
              >
                {loading ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
                {loading
                  ? t('onboarding.cta.checking')
                  : ready
                    ? canReturnToWorkspace
                      ? t('onboarding.back_to_workspace')
                      : t('onboarding.cta.continue')
                    : t('onboarding.cta.check_again')}
              </button>
            </footer>
          </main>
        </div>
      </div>
    </section>
  )
}

export function RuntimeDegradedNotice({
  preparation,
  relevantAgentIds,
  onReview,
  onRetry,
}: {
  preparation: RuntimePreparation
  relevantAgentIds?: readonly RuntimeAgentId[] | undefined
  onReview: () => void
  onRetry: () => void
}): React.JSX.Element | null {
  const { t, formatters } = useI18n()
  const relevantSet = relevantAgentIds ? new Set(relevantAgentIds) : undefined
  const unavailable = preparation.agents.filter(
    (agent) => agent.state !== 'ready' && (!relevantSet || relevantSet.has(agent.agentId)),
  )
  if (unavailable.length === 0) return null
  const unavailableNames = formatters.formatList(
    unavailable.map((agent) => agentMeta[agent.agentId].name),
  )
  const outdated = unavailable.filter((agent) => agent.state === 'unsupported_version')
  const upgradeDetails = formatters.formatList(
    outdated.map(
      (agent) => `${agentMeta[agent.agentId].name} ${RUNTIME_MINIMUM_VERSIONS[agent.agentId]}+`,
    ),
  )
  const otherUnavailable = unavailable.filter((agent) => agent.state !== 'unsupported_version')
  const otherUnavailableNames = formatters.formatList(
    otherUnavailable.map((agent) => agentMeta[agent.agentId].name),
  )
  return (
    <div
      className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-group border-b border-status-warning bg-status-warning-muted px-section py-2 text-status-warning-foreground"
      role="alert"
    >
      <div className="flex min-w-0 items-center gap-group">
        <span
          className="grid size-5 shrink-0 place-items-center rounded-full border border-current text-caption font-medium"
          aria-hidden="true"
        >
          !
        </span>
        <p className="min-w-0 text-caption">
          <strong className="font-medium">{t('onboarding.degraded.paused')}</strong>{' '}
          {outdated.length > 0 ? (
            <>
              {t('onboarding.degraded.upgrade_prefix', { details: upgradeDetails })}
              {otherUnavailable.length > 0
                ? ` ${t('onboarding.degraded.needs_attention', {
                    count: otherUnavailable.length,
                    names: otherUnavailableNames,
                  })}`
                : ''}
            </>
          ) : (
            t('onboarding.degraded.needs_attention', {
              count: unavailable.length,
              names: unavailableNames,
            })
          )}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <button
          className="h-7 rounded-control px-2.5 text-caption font-medium hover:bg-surface-raised/50"
          type="button"
          onClick={onRetry}
        >
          {t('onboarding.degraded.retry')}
        </button>
        <button
          className="h-7 rounded-control border border-current px-2.5 text-caption font-medium hover:bg-surface-raised/50"
          type="button"
          onClick={onReview}
        >
          {t('onboarding.degraded.review_setup')}
        </button>
      </div>
    </div>
  )
}
