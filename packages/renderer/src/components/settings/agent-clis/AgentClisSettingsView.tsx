import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Info, RefreshCw, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  AGENTS,
  isRuntimeAgentEnabled,
  type AppError,
  type RemoteAddedHost,
  type RuntimeAgentId,
  type RuntimeAgentReadiness,
  type RuntimePreparation,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import { foundationQueryKeys, unwrapRpcResult } from '../../../query-client'
import {
  AGENT_CLI_META,
  formatRelativeCheckedTime,
  localizeAppError,
  resolveLatestCheckedAt,
  resolveRuntimeStatusPresentation,
  type RuntimeStatusTone,
} from '../../runtime-preparation/runtime-cli-format'

interface AgentClisSettingsViewProps {
  localPreparation: RuntimePreparation | undefined
  localLoading?: boolean | undefined
  localLoadError?: string | undefined
  activeHostKey?: string | undefined
  activeRemotePreparation?: RuntimePreparation | undefined
  activeRemoteLoading?: boolean | undefined
  activeRemoteLoadError?: string | undefined
  addedHosts: readonly RemoteAddedHost[]
  choosingAgent?: RuntimeAgentId | undefined
  togglingAgent?: RuntimeAgentId | undefined
  resettingAgent?: RuntimeAgentId | undefined
  checkingAgents: ReadonlySet<RuntimeAgentId>
  refreshingAll: boolean
  actionError?: AppError | undefined
  onClearActionError: () => void
  onRetryLocalHydration: () => Promise<unknown>
  onRetryActiveRemote?: () => Promise<unknown>
  onCheckAllLocal: () => Promise<void>
  onCheckOneLocal: (agentId: RuntimeAgentId) => Promise<void>
  onSetAgentEnabled: (agentId: RuntimeAgentId, enabled: boolean) => Promise<void>
  onChooseExecutable: (agentId: RuntimeAgentId) => Promise<void>
  onResetExecutablePath: (agentId: RuntimeAgentId) => Promise<void>
}

const pillClassesByTone: Record<RuntimeStatusTone, string> = {
  ready: 'bg-status-ready-muted text-status-ready-foreground',
  warning: 'bg-status-warning-muted text-status-warning-foreground',
  danger: 'bg-danger-muted text-danger',
  checking: 'bg-status-info-muted text-status-info-foreground',
  neutral: 'border border-border bg-surface-muted text-secondary',
}

function readNowMs(): number {
  return Date.now()
}

function formatVersionBadge(version: string | undefined): string | undefined {
  if (!version) return undefined
  const trimmed = version.trim()
  if (!trimmed) return undefined
  const semverMatch = trimmed.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u)
  if (semverMatch?.[1]) return `v${semverMatch[1]}`
  return trimmed
}

const EMPTY_AGENT_SET: ReadonlySet<RuntimeAgentId> = new Set()

export function AgentClisSettingsView({
  localPreparation,
  localLoading = false,
  localLoadError,
  activeHostKey = 'local',
  activeRemotePreparation,
  activeRemoteLoading = false,
  activeRemoteLoadError,
  addedHosts,
  choosingAgent,
  togglingAgent,
  resettingAgent,
  checkingAgents,
  refreshingAll,
  actionError,
  onClearActionError,
  onRetryLocalHydration,
  onRetryActiveRemote,
  onCheckAllLocal,
  onCheckOneLocal,
  onSetAgentEnabled,
  onChooseExecutable,
  onResetExecutablePath,
}: AgentClisSettingsViewProps): React.JSX.Element {
  const { t, tKey, formatters } = useI18n()
  const queryClient = useQueryClient()
  const [selectedHostKey, setSelectedHostKey] = useState<string>(() =>
    activeHostKey !== 'local' &&
    addedHosts.some((host) => `remote:${host.hostId}` === activeHostKey)
      ? activeHostKey
      : 'local',
  )
  const [nowMs, setNowMs] = useState<number>(readNowMs)
  const [remoteCheckingByHost, setRemoteCheckingByHost] = useState<
    Record<string, ReadonlySet<RuntimeAgentId>>
  >({})
  const [remoteRefreshingByHost, setRemoteRefreshingByHost] = useState<Record<string, number>>({})
  const [remoteActionErrorByHost, setRemoteActionErrorByHost] = useState<
    Record<string, AppError | undefined>
  >({})
  const requestEpochRef = useRef(0)
  const remoteAllSeqByHostRef = useRef(new Map<string, number>())
  const remoteCardSeqByKeyRef = useRef(new Map<string, number>())
  const mountedRef = useRef(true)

  const effectiveHostKey =
    selectedHostKey !== 'local' &&
    addedHosts.some((host) => `remote:${host.hostId}` === selectedHostKey)
      ? selectedHostKey
      : 'local'
  const effectiveHostKeyRef = useRef(effectiveHostKey)

  useEffect(() => {
    effectiveHostKeyRef.current = effectiveHostKey
  }, [effectiveHostKey])

  useEffect(() => {
    mountedRef.current = true
    const timer = window.setInterval(() => setNowMs(readNowMs()), 30_000)
    return () => {
      mountedRef.current = false
      window.clearInterval(timer)
    }
  }, [])

  const isRemoteScope = effectiveHostKey !== 'local'
  const viewingActiveRemoteHost = isRemoteScope && effectiveHostKey === activeHostKey
  const selectedRemoteHost = isRemoteScope
    ? addedHosts.find((host) => `remote:${host.hostId}` === effectiveHostKey)
    : undefined

  // Only mount a TanStack Query observer for non-active remote hosts; the active remote host is
  // solely owned by useRuntimePreparationFlow to prevent dual-observer queryFn clobbering.
  const inactiveRemoteQueryKey = useMemo(
    () =>
      isRemoteScope && !viewingActiveRemoteHost
        ? ([...foundationQueryKeys.runtimePreparation, effectiveHostKey] as const)
        : ([...foundationQueryKeys.runtimePreparation, '__settings_inactive__'] as const),
    [effectiveHostKey, isRemoteScope, viewingActiveRemoteHost],
  )
  const remoteQueryKey = useMemo(
    () => [...foundationQueryKeys.runtimePreparation, effectiveHostKey] as const,
    [effectiveHostKey],
  )
  const inactiveRemotePreparationQuery = useQuery({
    queryKey: inactiveRemoteQueryKey,
    enabled: isRemoteScope && !viewingActiveRemoteHost,
    queryFn: async () =>
      unwrapRpcResult(await window.pact.getRuntimePreparation({ targetHostKey: effectiveHostKey })),
    retry: 0,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })

  const activePreparation = !isRemoteScope
    ? localPreparation
    : viewingActiveRemoteHost
      ? activeRemotePreparation
      : inactiveRemotePreparationQuery.data
  const readinessByAgent = useMemo(
    () => new Map(activePreparation?.agents.map((agent) => [agent.agentId, agent]) ?? []),
    [activePreparation],
  )

  const currentRemoteRefreshing = isRemoteScope
    ? Boolean(remoteRefreshingByHost[effectiveHostKey])
    : false
  const remoteInitialLoading = viewingActiveRemoteHost
    ? activeRemoteLoading && !activePreparation
    : inactiveRemotePreparationQuery.isLoading && !activePreparation
  const isCheckingAll = isRemoteScope
    ? currentRemoteRefreshing ||
      (viewingActiveRemoteHost ? activeRemoteLoading : inactiveRemotePreparationQuery.isFetching)
    : refreshingAll
  const activeCheckingAgents = isRemoteScope
    ? (remoteCheckingByHost[effectiveHostKey] ?? EMPTY_AGENT_SET)
    : checkingAgents
  const latestCheckedAt = useMemo(
    () => resolveLatestCheckedAt(activePreparation),
    [activePreparation],
  )
  const checkedLabel = isCheckingAll
    ? t('agent_clis.checking_now')
    : formatRelativeCheckedTime(latestCheckedAt, nowMs, t, formatters)

  const nextRemoteAllSeq = (hostKey: string): number => {
    const next = (remoteAllSeqByHostRef.current.get(hostKey) ?? 0) + 1
    remoteAllSeqByHostRef.current.set(hostKey, next)
    return next
  }

  const nextRemoteCardSeq = (hostKey: string, agentId: RuntimeAgentId): number => {
    const key = `${hostKey}:${agentId}`
    const next = (remoteCardSeqByKeyRef.current.get(key) ?? 0) + 1
    remoteCardSeqByKeyRef.current.set(key, next)
    return next
  }

  const handleCheckAll = async (): Promise<void> => {
    if (!isRemoteScope) {
      setNowMs(readNowMs())
      await onCheckAllLocal()
      if (mountedRef.current) setNowMs(readNowMs())
      return
    }
    const targetHostKey = effectiveHostKey
    const targetQueryKey = remoteQueryKey
    if (remoteRefreshingByHost[targetHostKey]) return
    const epoch = ++requestEpochRef.current
    const allSeq = nextRemoteAllSeq(targetHostKey)
    setRemoteRefreshingByHost((current) => ({ ...current, [targetHostKey]: epoch }))
    setRemoteActionErrorByHost((current) => ({ ...current, [targetHostKey]: undefined }))
    try {
      const result = await window.pact.getRuntimePreparation({
        targetHostKey,
        forceRefresh: true,
        refreshShellPath: true,
      })
      if (!mountedRef.current) return
      if (result.ok) {
        if (remoteAllSeqByHostRef.current.get(targetHostKey) === allSeq) {
          queryClient.setQueryData<RuntimePreparation>(targetQueryKey, result.value)
        }
        if (effectiveHostKeyRef.current === targetHostKey) setNowMs(readNowMs())
      } else if (effectiveHostKeyRef.current === targetHostKey) {
        setRemoteActionErrorByHost((current) => ({
          ...current,
          [targetHostKey]: result.error,
        }))
      }
    } catch (error) {
      if (mountedRef.current && effectiveHostKeyRef.current === targetHostKey) {
        setRemoteActionErrorByHost((current) => ({
          ...current,
          [targetHostKey]: {
            code: 'INTERNAL',
            message: error instanceof Error ? error.message : 'Failed to refresh Agent CLIs.',
            ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
          },
        }))
      }
    } finally {
      if (mountedRef.current) {
        setRemoteRefreshingByHost((current) => {
          if (current[targetHostKey] !== epoch) return current
          const next = { ...current }
          delete next[targetHostKey]
          return next
        })
      }
    }
  }

  const handleCheckOne = async (agentId: RuntimeAgentId): Promise<void> => {
    if (!isRemoteScope) {
      await onCheckOneLocal(agentId)
      if (mountedRef.current) setNowMs(readNowMs())
      return
    }
    const targetHostKey = effectiveHostKey
    const targetQueryKey = remoteQueryKey
    const currentSet = remoteCheckingByHost[targetHostKey]
    if (remoteRefreshingByHost[targetHostKey] || currentSet?.has(agentId)) return
    const startAllSeq = remoteAllSeqByHostRef.current.get(targetHostKey) ?? 0
    const cardSeq = nextRemoteCardSeq(targetHostKey, agentId)
    setRemoteCheckingByHost((current) => {
      const nextSet = new Set(current[targetHostKey] ?? [])
      nextSet.add(agentId)
      return { ...current, [targetHostKey]: nextSet }
    })
    setRemoteActionErrorByHost((current) => ({ ...current, [targetHostKey]: undefined }))
    try {
      const result = await window.pact.getRuntimePreparation({
        targetHostKey,
        agentIds: [agentId],
        forceRefresh: true,
        refreshShellPath: true,
      })
      if (!mountedRef.current) return
      if (result.ok) {
        const latestAllSeq = remoteAllSeqByHostRef.current.get(targetHostKey) ?? 0
        const latestCardSeq = remoteCardSeqByKeyRef.current.get(`${targetHostKey}:${agentId}`)
        if (latestAllSeq === startAllSeq && latestCardSeq === cardSeq) {
          const updatedAgent = result.value.agents.find((entry) => entry.agentId === agentId)
          queryClient.setQueryData<RuntimePreparation>(targetQueryKey, (existing) => {
            if (!existing || !updatedAgent) return result.value
            const hasAgent = existing.agents.some((entry) => entry.agentId === agentId)
            return {
              ...existing,
              agents: hasAgent
                ? existing.agents.map((entry) => (entry.agentId === agentId ? updatedAgent : entry))
                : [...existing.agents, updatedAgent],
            }
          })
        }
        if (effectiveHostKeyRef.current === targetHostKey) setNowMs(readNowMs())
      } else if (effectiveHostKeyRef.current === targetHostKey) {
        setRemoteActionErrorByHost((current) => ({
          ...current,
          [targetHostKey]: result.error,
        }))
      }
    } catch (error) {
      if (mountedRef.current && effectiveHostKeyRef.current === targetHostKey) {
        setRemoteActionErrorByHost((current) => ({
          ...current,
          [targetHostKey]: {
            code: 'INTERNAL',
            message: error instanceof Error ? error.message : 'Failed to refresh Agent CLI.',
            ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
          },
        }))
      }
    } finally {
      if (mountedRef.current) {
        setRemoteCheckingByHost((current) => {
          const existing = current[targetHostKey]
          if (!existing?.has(agentId)) return current
          const nextSet = new Set(existing)
          nextSet.delete(agentId)
          return { ...current, [targetHostKey]: nextSet }
        })
      }
    }
  }

  const dismissibleActionError = isRemoteScope
    ? localizeAppError(remoteActionErrorByHost[effectiveHostKey], tKey, t)
    : localizeAppError(actionError, tKey, t)

  const remoteQueryError = viewingActiveRemoteHost
    ? activeRemoteLoadError
    : inactiveRemotePreparationQuery.error
  const loadError = isRemoteScope
    ? remoteQueryError
      ? t('agent_clis.remote_load_error', {
          name: selectedRemoteHost?.name ?? effectiveHostKey,
        })
      : undefined
    : !localPreparation && localLoadError
      ? t('agent_clis.local_load_error')
      : undefined

  const dismissActionError = (): void => {
    if (isRemoteScope) {
      setRemoteActionErrorByHost((current) => ({ ...current, [effectiveHostKey]: undefined }))
    } else {
      onClearActionError()
    }
  }

  const retryLoad = (): void => {
    if (!isRemoteScope) {
      void onRetryLocalHydration()
    } else if (viewingActiveRemoteHost) {
      void onRetryActiveRemote?.()
    } else {
      void inactiveRemotePreparationQuery.refetch()
    }
  }

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section py-spacious sm:px-spacious">
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-section">
        <div className="min-w-0 flex-1">
          <h1 className="text-title font-medium tracking-[-0.025em] text-primary">
            {t('agent_clis.title')}
          </h1>
          <p className="mt-group max-w-[52ch] text-body leading-relaxed text-secondary">
            {t('agent_clis.subtitle')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {checkedLabel ? (
            <span className="text-caption text-tertiary tabular-nums">{checkedLabel}</span>
          ) : null}
          <button
            type="button"
            data-pact-agent-clis-refresh-all
            disabled={isCheckingAll}
            onClick={() => void handleCheckAll()}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RefreshCw
              aria-hidden="true"
              className={`size-3.5 ${isCheckingAll ? 'motion-safe:animate-spin' : ''}`}
              strokeWidth={1.85}
            />
            <span>{t('agent_clis.refresh_all')}</span>
          </button>
        </div>
      </header>

      <div className="flex flex-1 flex-col gap-3.5 py-section">
        {addedHosts.length > 0 ? (
          <div
            data-pact-agent-clis-host-scope
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-card border border-border bg-surface-muted px-3 py-2 text-caption text-secondary"
          >
            <span>{t('agent_clis.host_scope_label')}</span>
            <div
              role="tablist"
              aria-label={t('agent_clis.host_scope_label')}
              className="inline-flex flex-wrap items-center gap-1 rounded-control border border-border bg-surface p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={!isRemoteScope}
                data-pact-agent-clis-scope="local"
                onClick={() => {
                  const wasRemote = isRemoteScope
                  setSelectedHostKey('local')
                  if (wasRemote && activeHostKey !== 'local') {
                    void onRetryLocalHydration()
                  }
                }}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-caption font-medium transition-colors ${
                  !isRemoteScope
                    ? 'bg-surface-raised text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-status-ready-foreground"
                />
                <span>{t('agent_clis.host_local')}</span>
              </button>
              {addedHosts.map((host) => {
                const key = `remote:${host.hostId}`
                const active = effectiveHostKey === key
                const dotClass =
                  host.connectionState === 'connected' || host.connectionState === 'reconnecting'
                    ? 'bg-focus'
                    : 'bg-tertiary'
                return (
                  <button
                    key={host.hostId}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-pact-agent-clis-scope={key}
                    onClick={() => {
                      setSelectedHostKey(key)
                      onClearActionError()
                    }}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-caption font-medium transition-colors ${
                      active
                        ? 'bg-surface-raised text-primary shadow-xs'
                        : 'text-secondary hover:text-primary'
                    }`}
                  >
                    <span aria-hidden="true" className={`size-1.5 rounded-full ${dotClass}`} />
                    <span>{t('agent_clis.host_remote', { name: host.name })}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        {isRemoteScope ? (
          <output className="flex items-center gap-2 px-1 text-caption text-secondary">
            <Info
              aria-hidden="true"
              className="size-3.5 shrink-0 text-tertiary"
              strokeWidth={1.75}
            />
            <span>{t('agent_clis.remote_readonly_hint')}</span>
          </output>
        ) : null}

        {dismissibleActionError ? (
          <div
            role="alert"
            data-pact-agent-clis-error
            className="flex items-center justify-between gap-3 rounded-control border border-danger/30 bg-danger-muted px-3.5 py-2.5 text-caption text-danger"
          >
            <span>{dismissibleActionError}</span>
            <button
              type="button"
              aria-label={t('agent_clis.action_error_dismiss_aria')}
              onClick={dismissActionError}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md hover:bg-surface-raised/40"
            >
              <X aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
            </button>
          </div>
        ) : null}

        {loadError && !activePreparation ? (
          <div
            role="alert"
            data-pact-agent-clis-load-error
            className="flex items-center justify-between gap-3 rounded-control border border-danger/30 bg-danger-muted px-3.5 py-3 text-caption text-danger"
          >
            <span>{loadError}</span>
            <button
              type="button"
              onClick={retryLoad}
              className="shrink-0 cursor-pointer font-medium underline underline-offset-4"
            >
              {t('common.retry')}
            </button>
          </div>
        ) : (isRemoteScope && remoteInitialLoading) ||
          (!isRemoteScope && localLoading && !activePreparation) ? (
          <div className="flex flex-col gap-3" aria-busy="true">
            <p className="text-caption text-secondary">
              {isRemoteScope ? t('agent_clis.remote_loading') : t('agent_clis.checking_now')}
            </p>
            {[0, 1, 2].map((index) => (
              <div key={index} className="h-24 animate-pulse rounded-card bg-surface-muted" />
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-3" data-pact-agent-clis-list>
            {AGENTS.map((agentId) => {
              const agent = readinessByAgent.get(agentId)
              const enabled = agent ? isRuntimeAgentEnabled(agent) : true
              const rowChecking =
                enabled &&
                (Boolean(agent?.checking) || activeCheckingAgents.has(agentId) || isCheckingAll)
              return (
                <AgentCliCard
                  key={agentId}
                  agentId={agentId}
                  agent={agent}
                  enabled={enabled}
                  checking={rowChecking}
                  readOnly={isRemoteScope}
                  choosing={!isRemoteScope && choosingAgent === agentId}
                  toggling={!isRemoteScope && togglingAgent === agentId}
                  resetting={!isRemoteScope && resettingAgent === agentId}
                  onRefresh={() => void handleCheckOne(agentId)}
                  onToggle={(nextEnabled) => void onSetAgentEnabled(agentId, nextEnabled)}
                  onChoosePath={() => void onChooseExecutable(agentId)}
                  onResetPath={() => void onResetExecutablePath(agentId)}
                />
              )
            })}
          </div>
        )}
      </div>
    </main>
  )
}

function AgentCliCard({
  agentId,
  agent,
  enabled,
  checking,
  readOnly,
  choosing,
  toggling,
  resetting,
  onRefresh,
  onToggle,
  onChoosePath,
  onResetPath,
}: {
  agentId: RuntimeAgentId
  agent: RuntimeAgentReadiness | undefined
  enabled: boolean
  checking: boolean
  readOnly: boolean
  choosing: boolean
  toggling: boolean
  resetting: boolean
  onRefresh: () => void
  onToggle: (enabled: boolean) => void
  onChoosePath: () => void
  onResetPath: () => void
}): React.JSX.Element {
  const { t, tKey } = useI18n()
  const meta = AGENT_CLI_META[agentId]
  const status = resolveRuntimeStatusPresentation(agent, checking, t, tKey, 'settings')
  const versionBadge = enabled ? formatVersionBadge(agent?.version) : undefined
  const isCustomPath = agent?.pathSource === 'custom'
  const effectivePath = agent?.executablePath
  const showAuthAlert = enabled && !checking && agent?.state === 'authentication_required'
  const showMissingAlert = enabled && !checking && agent?.state === 'missing'
  const showOtherAlert =
    enabled &&
    !checking &&
    agent !== undefined &&
    (agent.state === 'unsupported_version' ||
      agent.state === 'startup_failed' ||
      (agent.state === 'cannot_verify' && Boolean(agent.detailCode || agent.detail)))

  return (
    <article
      data-pact-cli-card={agentId}
      data-enabled={enabled ? 'true' : 'false'}
      data-state={
        enabled ? (checking ? 'checking' : (agent?.state ?? 'cannot_verify')) : 'disabled'
      }
      className={`overflow-hidden rounded-card border border-border shadow-xs transition-colors ${
        enabled ? 'bg-surface-raised' : 'bg-surface-muted/85 opacity-85'
      }`}
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className={`inline-flex size-8.5 shrink-0 items-center justify-center rounded-[10px] text-[14px] font-semibold ${meta.markClass}`}
          >
            {meta.mark}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[14.5px] font-medium tracking-[-0.015em] text-primary">
                {meta.name}
              </h2>
              {versionBadge ? (
                <span className="font-mono text-[11.5px] text-tertiary">{versionBadge}</span>
              ) : null}
              <span
                className={`inline-flex h-5.5 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${pillClassesByTone[status.tone]}`}
              >
                {status.tone !== 'neutral' ? (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                ) : null}
                <span>{status.label}</span>
              </span>
            </div>
            {!enabled ? (
              <p className="mt-0.5 text-caption text-tertiary">{t('agent_clis.disabled_note')}</p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {enabled ? (
            <button
              type="button"
              data-pact-cli-refresh={agentId}
              aria-label={t('agent_clis.refresh_one_aria', { agent: meta.name })}
              title={t('agent_clis.refresh_one_aria', { agent: meta.name })}
              disabled={checking || choosing || resetting}
              onClick={onRefresh}
              className="grid size-7.5 cursor-pointer place-items-center rounded-control border border-border bg-transparent text-secondary transition-colors hover:border-border-strong hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
            >
              <RefreshCw
                aria-hidden="true"
                className={`size-3.5 ${checking ? 'motion-safe:animate-spin' : ''}`}
                strokeWidth={1.85}
              />
            </button>
          ) : null}

          {!readOnly ? (
            <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
              <input
                type="checkbox"
                role="switch"
                data-pact-cli-toggle={agentId}
                aria-checked={enabled}
                aria-label={t('agent_clis.toggle_aria', { agent: meta.name })}
                checked={enabled}
                disabled={toggling}
                onChange={(event) => onToggle(event.currentTarget.checked)}
                className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
              />
              <span
                aria-hidden="true"
                className="h-full w-full rounded-pill border border-border-strong bg-surface-muted transition-colors peer-checked:border-transparent peer-checked:bg-focus peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus peer-disabled:opacity-55"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-[3px] top-[3px] size-3.5 rounded-pill bg-white shadow-xs transition-transform peer-checked:translate-x-4"
              />
            </span>
          ) : null}
        </div>
      </div>

      {enabled ? (
        <div className="flex flex-col gap-2.5 border-t border-border/70 px-4 py-3">
          {showAuthAlert ? (
            <output className="block rounded-[9px] border border-status-warning/35 bg-status-warning-muted px-3 py-2 text-caption leading-relaxed text-status-warning-foreground">
              {readOnly ? (
                <span>{t('agent_clis.remote_action_hint')}</span>
              ) : agentId === 'claude' ? (
                <span>{t('agent_clis.auth_claude_alert')}</span>
              ) : (
                <span>
                  {t('agent_clis.auth_alert_prefix')}
                  <code className="rounded bg-black/10 px-1.5 py-0.5 font-mono text-[11.5px] dark:bg-white/10">
                    {meta.loginCommand}
                  </code>
                  {t('agent_clis.auth_alert_suffix')}
                </span>
              )}
            </output>
          ) : null}

          {showMissingAlert ? (
            <output className="block rounded-[9px] border border-danger/30 bg-danger-muted px-3 py-2 text-caption leading-relaxed text-danger">
              <span>{readOnly ? t('agent_clis.remote_action_hint') : status.detail}</span>
            </output>
          ) : null}

          {showOtherAlert ? (
            <output
              className={`block rounded-[9px] px-3 py-2 text-caption leading-relaxed ${
                status.tone === 'danger'
                  ? 'border border-danger/30 bg-danger-muted text-danger'
                  : 'border border-status-warning/35 bg-status-warning-muted text-status-warning-foreground'
              }`}
            >
              <span>{status.detail}</span>
            </output>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex items-center gap-1.5 text-caption text-secondary">
                <span>{t('agent_clis.executable_label')}</span>
                {effectivePath || isCustomPath || (readOnly && agent) ? (
                  <span
                    className={`rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium leading-none ${
                      isCustomPath
                        ? 'border border-focus/30 bg-status-info-muted text-status-info-foreground'
                        : 'border border-border bg-surface-muted text-tertiary'
                    }`}
                  >
                    {isCustomPath ? t('agent_clis.source_custom') : t('agent_clis.source_auto')}
                  </span>
                ) : null}
              </div>
              <div
                className={
                  effectivePath
                    ? 'truncate font-mono text-caption text-primary'
                    : 'truncate text-caption text-tertiary'
                }
                title={effectivePath ?? undefined}
              >
                {effectivePath ??
                  (readOnly
                    ? t('agent_clis.path_hidden_remote')
                    : t('agent_clis.path_not_detected'))}
              </div>
            </div>

            {!readOnly ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-pact-cli-choose={agentId}
                  disabled={choosing || resetting}
                  onClick={onChoosePath}
                  className="inline-flex h-7.5 cursor-pointer items-center rounded-control border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {choosing ? t('onboarding.opening') : t('agent_clis.choose_path')}
                </button>
                {isCustomPath ? (
                  <button
                    type="button"
                    data-pact-cli-reset={agentId}
                    disabled={resetting || choosing}
                    onClick={onResetPath}
                    className="inline-flex h-7.5 cursor-pointer items-center rounded-control px-2 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {resetting ? t('agent_clis.resetting') : t('agent_clis.reset_auto')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </article>
  )
}
