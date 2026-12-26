import { AlertTriangle, ArrowLeft, FolderOpen, Plus, X } from 'lucide-react'

import type { RuntimeAgentId, RuntimeAgentReadiness, RuntimePreparation } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import {
  isConfirmedHardRuntimeFailure,
  isRuntimeAgentEnabled,
  RUNTIME_MINIMUM_VERSIONS,
} from '@pact/contracts'
import { createI18n } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import {
  AGENT_CLI_META,
  resolveRuntimeStatusPresentation,
  type RuntimeStatusTone,
} from './runtime-cli-format'

interface RuntimePreparationViewProps {
  preparation?: RuntimePreparation | undefined
  loading: boolean
  explicitRecheck?: boolean | undefined
  recheckSinceIso?: string | undefined
  choosingAgent?: RuntimeAgentId | undefined
  error?: string | undefined
  canReturnToWorkspace: boolean
  onBack: () => void
  onRetry: () => void
  onContinue: () => void
  onChooseExecutable: (agentId: RuntimeAgentId) => void
}

const statusClasses: Record<RuntimeStatusTone, string> = {
  checking: 'bg-status-info-muted text-status-info-foreground',
  ready: 'bg-status-ready-muted text-status-ready-foreground',
  warning: 'bg-status-warning-muted text-status-warning-foreground',
  danger: 'bg-danger-muted text-danger',
  neutral: 'bg-surface-muted text-secondary',
}

function isFreshForRecheck(
  readiness: RuntimeAgentReadiness | undefined,
  recheckSinceIso: string | undefined,
): boolean {
  if (!recheckSinceIso || !readiness?.checkedAt) return false
  return readiness.checkedAt >= recheckSinceIso
}

function isRowChecking(
  readiness: RuntimeAgentReadiness | undefined,
  loading: boolean,
  hasExplicitChecking: boolean,
  explicitRecheck: boolean,
  recheckSinceIso: string | undefined,
): boolean {
  if (readiness && !isRuntimeAgentEnabled(readiness)) return false
  if (readiness?.checking) return true
  if (explicitRecheck) return !isFreshForRecheck(readiness, recheckSinceIso)
  if (hasExplicitChecking) return false
  if (!loading) return false
  if (!readiness) return true
  return readiness.stale === true
}

function AgentBridge({
  preparation,
  loading,
}: {
  preparation?: RuntimePreparation | undefined
  loading: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const readyCount =
    preparation?.agents.filter((agent) => isRuntimeAgentEnabled(agent) && agent.state === 'ready')
      .length ?? 0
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
  checking,
  choosing,
  onChooseExecutable,
}: {
  agentId: RuntimeAgentId
  readiness?: RuntimeAgentReadiness | undefined
  checking: boolean
  choosing: boolean
  onChooseExecutable: (agentId: RuntimeAgentId) => void
}): React.JSX.Element {
  const { t, tKey } = useI18n()
  const status = resolveRuntimeStatusPresentation(
    checking ? undefined : readiness,
    checking,
    t,
    tKey,
    'onboarding',
  )
  const copy = AGENT_CLI_META[agentId]
  const enabled = readiness ? isRuntimeAgentEnabled(readiness) : true
  const hasExecutable = enabled && !checking && Boolean(readiness?.executablePath)
  return (
    <article
      className="runtime-row"
      data-agent={agentId}
      data-state={
        !enabled ? 'disabled' : checking ? 'checking' : (readiness?.state ?? 'cannot_verify')
      }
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
            {checking ? <span className="runtime-status-dot" aria-hidden="true" /> : null}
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
        {enabled && !checking && readiness?.version ? (
          <p className="mt-1 text-caption text-tertiary">
            {t('onboarding.detected_version', { version: readiness.version })}
          </p>
        ) : null}

        {enabled && !hasExecutable && !checking && readiness ? (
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

        {checking ? <div className="runtime-scan-line" aria-hidden="true" /> : null}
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
  if (!isRuntimeAgentEnabled(agent)) return t('agent_clis.status.disabled')
  if (agent.state === 'ready') return undefined
  return resolveRuntimeStatusPresentation(agent, false, t, defaultI18n.tKey, 'onboarding').label
}

export function RuntimePreparationView({
  preparation,
  loading,
  explicitRecheck = false,
  recheckSinceIso,
  choosingAgent,
  error,
  canReturnToWorkspace,
  onBack,
  onRetry,
  onContinue,
  onChooseExecutable,
}: RuntimePreparationViewProps): React.JSX.Element {
  const { t, formatters } = useI18n()
  const readiness = new Map(preparation?.agents.map((agent) => [agent.agentId, agent]))
  const hasExplicitChecking = Boolean(
    preparation?.agents.some((agent) => isRuntimeAgentEnabled(agent) && agent.checking === true),
  )
  const claudeChecking = isRowChecking(
    readiness.get('claude'),
    loading,
    hasExplicitChecking,
    explicitRecheck,
    recheckSinceIso,
  )
  const codexChecking = isRowChecking(
    readiness.get('codex'),
    loading,
    hasExplicitChecking,
    explicitRecheck,
    recheckSinceIso,
  )
  const agyChecking = isRowChecking(
    readiness.get('agy'),
    loading,
    hasExplicitChecking,
    explicitRecheck,
    recheckSinceIso,
  )
  const anyRowChecking = claudeChecking || codexChecking || agyChecking
  const readyAgents =
    preparation?.agents.filter(
      (agent) =>
        isRuntimeAgentEnabled(agent) &&
        !agent.checking &&
        !(explicitRecheck && !isFreshForRecheck(agent, recheckSinceIso)) &&
        !(loading && agent.stale === true) &&
        agent.state === 'ready',
    ) ?? []
  const readyCount = readyAgents.length
  const ready = readyCount >= 1
  const readyNames =
    readyAgents.length > 0
      ? formatters.formatList(readyAgents.map((agent) => AGENT_CLI_META[agent.agentId].name))
      : ''

  const footerHint = ready
    ? anyRowChecking
      ? t('onboarding.streaming.ready_while_checking', {
          count: readyCount,
          names: readyNames,
        })
      : canReturnToWorkspace
        ? t('onboarding.footer.ready_workspace')
        : t('onboarding.footer.ready_next')
    : anyRowChecking || loading
      ? t('onboarding.streaming.waiting')
      : t('onboarding.footer.connect_one')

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
        <ScrollArea inset="sheet" className="workspace-sheet min-h-0 flex-1">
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
                  {canReturnToWorkspace
                    ? t('onboarding.subtitle')
                    : t('onboarding.streaming.subtitle')}
                </p>
              </div>
              <div className="justify-self-start sm:justify-self-end">
                <AgentBridge preparation={preparation} loading={anyRowChecking || loading} />
                <p className="mt-2 text-center text-caption text-tertiary tabular-nums">
                  {anyRowChecking && !ready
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

            <div className="runtime-agent-list" aria-busy={anyRowChecking || loading}>
              <RuntimeRow
                agentId="claude"
                readiness={readiness.get('claude')}
                checking={claudeChecking}
                choosing={choosingAgent === 'claude'}
                onChooseExecutable={onChooseExecutable}
              />
              <RuntimeRow
                agentId="codex"
                readiness={readiness.get('codex')}
                checking={codexChecking}
                choosing={choosingAgent === 'codex'}
                onChooseExecutable={onChooseExecutable}
              />
              <RuntimeRow
                agentId="agy"
                readiness={readiness.get('agy')}
                checking={agyChecking}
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
                  {footerHint}
                </span>
              </output>
              <div className="flex flex-wrap items-center gap-2">
                {ready ? (
                  <button
                    className="pact-pressable h-9 cursor-pointer rounded-control border border-border-strong bg-surface-raised px-3.5 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    type="button"
                    data-pact-runtime-recheck
                    disabled={anyRowChecking || loading}
                    onClick={onRetry}
                  >
                    {anyRowChecking || loading
                      ? t('onboarding.cta.checking')
                      : t('onboarding.cta.check_again')}
                  </button>
                ) : null}
                <button
                  className="primary-action-button"
                  type="button"
                  disabled={!ready && (anyRowChecking || loading)}
                  data-busy={!ready && (anyRowChecking || loading)}
                  aria-busy={!ready && (anyRowChecking || loading)}
                  onClick={ready ? onContinue : onRetry}
                >
                  {!ready && (anyRowChecking || loading) ? (
                    <span className="primary-action-spinner" aria-hidden="true" />
                  ) : null}
                  {ready
                    ? canReturnToWorkspace
                      ? t('onboarding.back_to_workspace')
                      : t('onboarding.cta.continue')
                    : anyRowChecking || loading
                      ? t('onboarding.cta.checking')
                      : t('onboarding.cta.check_again')}
                </button>
              </div>
            </footer>
          </main>
        </ScrollArea>
      </div>
    </section>
  )
}

function buildDegradedReasonText(
  hardFailed: readonly RuntimeAgentReadiness[],
  t: I18nRuntime['t'],
  formatters: ReturnType<typeof useI18n>['formatters'],
): string {
  const outdated = hardFailed.filter((agent) => agent.state === 'unsupported_version')
  const authRequired = hardFailed.filter((agent) => agent.state === 'authentication_required')
  const missing = hardFailed.filter((agent) => agent.state === 'missing')
  const startupFailed = hardFailed.filter((agent) => agent.state === 'startup_failed')

  const parts: string[] = []
  if (outdated.length > 0) {
    const upgradeDetails = formatters.formatList(
      outdated.map(
        (agent) =>
          `${AGENT_CLI_META[agent.agentId].name} ${RUNTIME_MINIMUM_VERSIONS[agent.agentId]}+`,
      ),
    )
    parts.push(t('onboarding.degraded.upgrade_prefix', { details: upgradeDetails }))
  }
  const rest = hardFailed.filter((agent) => agent.state !== 'unsupported_version')
  if (rest.length > 0) {
    if (authRequired.length === rest.length) {
      parts.push(
        t('onboarding.degraded.auth_required', {
          count: authRequired.length,
          names: formatters.formatList(
            authRequired.map((agent) => AGENT_CLI_META[agent.agentId].name),
          ),
        }),
      )
    } else if (missing.length === rest.length) {
      parts.push(
        t('onboarding.degraded.missing', {
          count: missing.length,
          names: formatters.formatList(missing.map((agent) => AGENT_CLI_META[agent.agentId].name)),
        }),
      )
    } else if (startupFailed.length === rest.length) {
      parts.push(
        t('onboarding.degraded.startup_failed', {
          count: startupFailed.length,
          names: formatters.formatList(
            startupFailed.map((agent) => AGENT_CLI_META[agent.agentId].name),
          ),
        }),
      )
    } else {
      parts.push(
        t('onboarding.degraded.needs_attention', {
          count: rest.length,
          names: formatters.formatList(rest.map((agent) => AGENT_CLI_META[agent.agentId].name)),
        }),
      )
    }
  }
  return parts.join(' ')
}

export function RuntimeDegradedNotice({
  preparation,
  relevantAgentIds,
  onReview,
  onRetry,
  onDismiss,
}: {
  preparation: RuntimePreparation
  relevantAgentIds?: readonly RuntimeAgentId[] | undefined
  onReview: () => void
  onRetry: () => void
  onDismiss?: (() => void) | undefined
}): React.JSX.Element | null {
  const { t, formatters } = useI18n()
  const relevantSet = relevantAgentIds ? new Set(relevantAgentIds) : undefined
  const hardFailed = preparation.agents.filter(
    (agent) =>
      isConfirmedHardRuntimeFailure(agent) && (!relevantSet || relevantSet.has(agent.agentId)),
  )
  if (hardFailed.length === 0) return null
  const reasonText = buildDegradedReasonText(hardFailed, t, formatters)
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
          <strong className="font-medium">{t('onboarding.degraded.paused')}</strong> {reasonText}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <button
          className="h-7 cursor-pointer rounded-control px-2.5 text-caption font-medium hover:bg-surface-raised/50"
          type="button"
          onClick={onRetry}
        >
          {t('onboarding.degraded.retry')}
        </button>
        <button
          className="h-7 cursor-pointer rounded-control border border-current px-2.5 text-caption font-medium hover:bg-surface-raised/50"
          type="button"
          onClick={onReview}
        >
          {t('onboarding.degraded.review_setup')}
        </button>
        {onDismiss ? (
          <button
            className="grid size-7 cursor-pointer place-items-center rounded-control hover:bg-surface-raised/50 focus-visible:outline-2 focus-visible:outline-focus"
            type="button"
            data-pact-degraded-dismiss
            aria-label={t('onboarding.degraded.dismiss_aria')}
            onClick={onDismiss}
          >
            <X aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
          </button>
        ) : null}
      </div>
    </div>
  )
}

export function RuntimeInlineRecoveryBar({
  preparation,
  relevantAgentIds,
  includeHardFailed = true,
  readOnlyRemote = false,
  onReview,
  onRetry,
  onDismiss,
}: {
  preparation: RuntimePreparation
  relevantAgentIds?: readonly RuntimeAgentId[] | undefined
  includeHardFailed?: boolean | undefined
  readOnlyRemote?: boolean | undefined
  onReview?: (() => void) | undefined
  onRetry?: (() => void) | undefined
  onDismiss?: (() => void) | undefined
}): React.JSX.Element | null {
  const { t, formatters } = useI18n()
  const relevantSet = relevantAgentIds ? new Set(relevantAgentIds) : undefined
  const hardFailed =
    includeHardFailed && !readOnlyRemote
      ? preparation.agents.filter(
          (agent) =>
            isConfirmedHardRuntimeFailure(agent) &&
            (!relevantSet || relevantSet.has(agent.agentId)),
        )
      : []
  const disabledRelevant = preparation.agents.filter(
    (agent) => !isRuntimeAgentEnabled(agent) && (!relevantSet || relevantSet.has(agent.agentId)),
  )
  if (hardFailed.length === 0 && disabledRelevant.length === 0) return null

  const parts: string[] = []
  if (hardFailed.length > 0) {
    parts.push(buildDegradedReasonText(hardFailed, t, formatters))
  }
  if (disabledRelevant.length > 0) {
    parts.push(
      t(
        readOnlyRemote
          ? 'agent_clis.disabled_session_bar_remote'
          : 'agent_clis.disabled_session_bar',
        {
          count: disabledRelevant.length,
          names: formatters.formatList(
            disabledRelevant.map((agent) => AGENT_CLI_META[agent.agentId].name),
          ),
        },
      ),
    )
  }
  const reasonText = parts.join(' ')

  const showRetry = !readOnlyRemote && hardFailed.length > 0 && Boolean(onRetry)
  const showReview = !readOnlyRemote && Boolean(onReview)

  return (
    <section
      aria-label={t('onboarding.degraded.inline_recovery_aria')}
      data-pact-runtime-inline-recovery
      className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-status-warning/40 bg-status-warning-muted px-3 py-1.5 text-caption text-status-warning-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.9} />
        <span className="truncate font-medium">{reasonText}</span>
      </div>
      {showRetry || showReview || onDismiss ? (
        <div className="flex shrink-0 items-center gap-1.5">
          {showRetry && onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="h-6 cursor-pointer rounded-control px-2 text-caption font-medium hover:bg-surface-raised/50 focus-visible:outline-2 focus-visible:outline-focus"
            >
              {t('onboarding.degraded.retry')}
            </button>
          ) : null}
          {showReview && onReview ? (
            <button
              type="button"
              onClick={onReview}
              className="h-6 cursor-pointer rounded-control border border-current px-2 text-caption font-medium hover:bg-surface-raised/50 focus-visible:outline-2 focus-visible:outline-focus"
            >
              {hardFailed.length > 0
                ? t('onboarding.degraded.review_setup')
                : t('agent_clis.open_settings')}
            </button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              data-pact-degraded-dismiss
              aria-label={t('onboarding.degraded.dismiss_aria')}
              onClick={onDismiss}
              className="grid size-6 cursor-pointer place-items-center rounded-control hover:bg-surface-raised/50 focus-visible:outline-2 focus-visible:outline-focus"
            >
              <X aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
