import { QueryClientContext } from '@tanstack/react-query'
import { useContext, useEffect, useId, useRef, useState } from 'react'

import {
  agentDisplayName,
  LEAD_ROLE_ID,
  type AgentModelCatalog,
  type RuntimeAgentId,
  type SessionLeadModelSaveInput,
  type SessionSettings,
  type SessionSettingsEditorState,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { sessionWorkspaceQueryKeys } from '../../query-client'
import { isUnloadedPairCatalog } from '../settings/session/SessionSettingsFields'
import { SettingsSelect, visibleModelOptions } from '../settings/session/SettingsSelect'
import { speakerDotClass } from './conversation-view-helpers'

const CATALOG_FRESH_TTL_MS = 30_000

const unavailableCatalog = (agentId: RuntimeAgentId): AgentModelCatalog => ({
  agentId,
  status: 'unavailable',
  models: [],
  checkedAt: new Date(0).toISOString(),
})

function catalogCheckedAtMs(catalog: AgentModelCatalog | undefined): number {
  if (!catalog) return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(catalog.checkedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function isUsableAvailableCatalog(
  catalog: AgentModelCatalog | undefined,
): catalog is AgentModelCatalog {
  return Boolean(
    catalog &&
    catalog.status === 'available' &&
    catalog.models.length > 0 &&
    !isUnloadedPairCatalog(catalog),
  )
}

function isStaleCatalog(catalog: AgentModelCatalog, nowMs: number): boolean {
  const checkedAt = catalogCheckedAtMs(catalog)
  return checkedAt > 0 && nowMs - checkedAt >= CATALOG_FRESH_TTL_MS
}

export function resolveAtomicLeadModelChange(
  nextModel: string | null,
  currentEffort: string | null,
  catalog: AgentModelCatalog | undefined,
): { model: string | null; effort: string | null } {
  if (nextModel === null) {
    return { model: null, effort: null }
  }
  const modelOption = catalog?.models.find((item) => item.id === nextModel)
  const supportedEfforts = modelOption?.supportedEfforts ?? []
  const nextEffort =
    currentEffort !== null && supportedEfforts.includes(currentEffort) ? currentEffort : null
  return { model: nextModel, effort: nextEffort }
}

export function ComposerLeadModelFields({
  sessionId,
  settings,
  settingsRevision,
  activeRunInProgress = false,
  disabled = false,
  isDisabledCli = false,
  hasHardFailure = false,
  unavailableReason,
  dotClass,
  dotTitle,
  popoverOpen,
  onSaveLeadModel,
  onOpenSessionSettings,
  onClosePopover,
}: {
  sessionId: string
  settings: SessionSettings
  settingsRevision?: number | undefined
  activeRunInProgress?: boolean | undefined
  disabled?: boolean | undefined
  isDisabledCli?: boolean | undefined
  hasHardFailure?: boolean | undefined
  unavailableReason?: string | undefined
  dotClass?: string | undefined
  dotTitle?: string | undefined
  popoverOpen: boolean
  onSaveLeadModel: (input: SessionLeadModelSaveInput) => Promise<boolean>
  onOpenSessionSettings?: (() => void) | undefined
  onClosePopover: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const idPrefix = useId()
  const queryClient = useContext(QueryClientContext)
  const leadAgentId = settings.lead.agentId
  const [loadedEntry, setLoadedEntry] = useState<{
    key: string
    attemptId: string
    catalog: AgentModelCatalog
    loadedAtMs: number
  }>()
  const [failedAttemptId, setFailedAttemptId] = useState<string>()
  const [openEpoch, setOpenEpoch] = useState(() => (popoverOpen ? 1 : 0))
  const [wasPopoverOpen, setWasPopoverOpen] = useState(popoverOpen)
  const [saving, setSaving] = useState(false)
  const requestCounterRef = useRef(0)

  if (popoverOpen !== wasPopoverOpen) {
    setWasPopoverOpen(popoverOpen)
    if (popoverOpen) {
      setOpenEpoch((current) => current + 1)
    } else {
      if (failedAttemptId !== undefined) {
        setFailedAttemptId(undefined)
      }
      if (loadedEntry && !isUsableAvailableCatalog(loadedEntry.catalog)) {
        setLoadedEntry(undefined)
      }
    }
  }

  const cacheKey = `${sessionId}:${leadAgentId}`
  const attemptId = `${cacheKey}:${openEpoch}`
  const cachedEditor = queryClient?.getQueryData<SessionSettingsEditorState>(
    sessionWorkspaceQueryKeys.settings(sessionId),
  )
  const cachedCatalog = cachedEditor?.modelCatalogs[leadAgentId]
  const usableCachedCatalog = isUsableAvailableCatalog(cachedCatalog) ? cachedCatalog : undefined
  const localCatalog = loadedEntry?.key === cacheKey ? loadedEntry.catalog : undefined
  const resolvedCatalog = (() => {
    if (localCatalog && usableCachedCatalog) {
      if (!isUsableAvailableCatalog(localCatalog)) return usableCachedCatalog
      return catalogCheckedAtMs(usableCachedCatalog) > catalogCheckedAtMs(localCatalog)
        ? usableCachedCatalog
        : localCatalog
    }
    return localCatalog ?? usableCachedCatalog
  })()
  const canLoadCatalog =
    !isDisabledCli &&
    typeof window !== 'undefined' &&
    typeof window.pact?.getSessionSettings === 'function'
  const hasSettledThisOpen = loadedEntry?.attemptId === attemptId || failedAttemptId === attemptId
  const loading =
    popoverOpen &&
    canLoadCatalog &&
    !isUsableAvailableCatalog(resolvedCatalog) &&
    !hasSettledThisOpen

  useEffect(() => {
    if (!popoverOpen || !canLoadCatalog || hasSettledThisOpen) {
      return undefined
    }
    const nowMs = Date.now()
    const isFreshLoaded =
      loadedEntry?.key === cacheKey &&
      isUsableAvailableCatalog(loadedEntry.catalog) &&
      nowMs - loadedEntry.loadedAtMs < CATALOG_FRESH_TTL_MS &&
      !isStaleCatalog(loadedEntry.catalog, nowMs)
    const isFreshCached =
      usableCachedCatalog !== undefined && !isStaleCatalog(usableCachedCatalog, nowMs)
    if (isFreshLoaded || isFreshCached) {
      return undefined
    }
    let cancelled = false
    const token = ++requestCounterRef.current
    void (async () => {
      try {
        const result = await window.pact.getSessionSettings(sessionId, [leadAgentId])
        if (cancelled || requestCounterRef.current !== token) return
        if (result.ok) {
          const fetched = result.value.modelCatalogs[leadAgentId]
          if (fetched) {
            setLoadedEntry({ key: cacheKey, attemptId, catalog: fetched, loadedAtMs: Date.now() })
          } else {
            setFailedAttemptId(attemptId)
          }
          queryClient?.setQueryData<SessionSettingsEditorState>(
            sessionWorkspaceQueryKeys.settings(sessionId),
            (previous) => {
              if (!previous) return result.value
              const existing = previous.modelCatalogs[leadAgentId]
              const fetchedUsable = isUsableAvailableCatalog(fetched)
              const existingUsable = isUsableAvailableCatalog(existing)
              const shouldUpdateCatalog =
                fetched &&
                ((fetchedUsable &&
                  (!existingUsable ||
                    catalogCheckedAtMs(fetched) >= catalogCheckedAtMs(existing))) ||
                  (!existingUsable && !isUnloadedPairCatalog(fetched)))
              if (!shouldUpdateCatalog) return previous
              return {
                ...previous,
                modelCatalogs: {
                  ...previous.modelCatalogs,
                  [leadAgentId]: fetched,
                },
              }
            },
          )
        } else {
          setFailedAttemptId(attemptId)
        }
      } catch {
        if (!cancelled && requestCounterRef.current === token) {
          setFailedAttemptId(attemptId)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    attemptId,
    cacheKey,
    canLoadCatalog,
    hasSettledThisOpen,
    leadAgentId,
    loadedEntry,
    popoverOpen,
    queryClient,
    sessionId,
    usableCachedCatalog,
  ])

  const catalog = resolvedCatalog ?? unavailableCatalog(leadAgentId)
  const selectedModel = catalog.models.find((item) => item.id === settings.lead.model)
  const modelUnavailable = !loading && settings.lead.model !== null && !selectedModel
  const efforts = selectedModel?.supportedEfforts ?? []
  const effortUnavailable =
    !loading && settings.lead.effort !== null && !efforts.includes(settings.lead.effort)
  const effortFixed =
    !loading &&
    settings.lead.model !== null &&
    !modelUnavailable &&
    efforts.length === 0 &&
    !effortUnavailable
  const visibleModels = visibleModelOptions(catalog.models, settings.lead.model)
  const duplicateNames = new Map<string, number>()
  for (const option of visibleModels) {
    duplicateNames.set(option.displayName, (duplicateNames.get(option.displayName) ?? 0) + 1)
  }

  const commitLeadModel = async (model: string | null, effort: string | null): Promise<void> => {
    if (saving || disabled) return
    if (model === settings.lead.model && effort === settings.lead.effort) return
    setSaving(true)
    try {
      await onSaveLeadModel({
        sessionId,
        ...(settingsRevision !== undefined ? { expectedRevision: settingsRevision } : {}),
        model,
        effort,
      })
    } finally {
      setSaving(false)
    }
  }

  const controlsDisabled = disabled || isDisabledCli || saving || loading

  return (
    <div
      data-pact-composer-lead-picker
      data-pact-role-roster-row={LEAD_ROLE_ID}
      data-pact-role-hard-failure={hasHardFailure ? 'true' : undefined}
      data-pact-role-disabled-cli={isDisabledCli ? 'true' : undefined}
      title={dotTitle}
      className="flex flex-col gap-1.5 border-b border-border bg-surface/40 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium text-primary">
          <span
            aria-hidden="true"
            className={`size-1.5 shrink-0 rounded-full ${dotClass ?? speakerDotClass(leadAgentId)}`}
          />
          <span className="truncate">{t('conversation.role.lead')}</span>
          <span aria-hidden="true" className="text-tertiary">
            ·
          </span>
          <span className="truncate font-normal text-secondary">
            {agentDisplayName(leadAgentId)}
          </span>
          {saving ? (
            <span className="shrink-0 font-normal text-tertiary">
              {t('conversation.composer.lead_model_saving')}
            </span>
          ) : null}
        </span>
        {onOpenSessionSettings ? (
          <button
            type="button"
            data-pact-composer-switch-cli
            disabled={disabled}
            aria-label={t('conversation.composer.lead_switch_cli_aria')}
            onClick={() => {
              onClosePopover()
              onOpenSessionSettings()
            }}
            className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-caption font-medium text-focus hover:bg-row-hover hover:underline focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {t('conversation.composer.lead_switch_cli')}
          </button>
        ) : null}
      </div>

      {(hasHardFailure || isDisabledCli) && unavailableReason ? (
        <p
          data-pact-composer-lead-readiness
          className={`text-[11px] leading-snug ${hasHardFailure ? 'text-status-warning-foreground' : 'text-tertiary'}`}
          title={dotTitle}
        >
          {`${agentDisplayName(leadAgentId)} · ${unavailableReason}`}
        </p>
      ) : null}

      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-[1.35]">
          <SettingsSelect
            size="sm"
            inline
            id={`${idPrefix}-composer-lead-model`}
            data-pact-composer-lead-model
            aria-label={t('session_settings.lead_model_aria')}
            value={settings.lead.model ?? ''}
            disabled={controlsDisabled}
            onChange={(event) => {
              const nextModel = event.target.value || null
              const atomic = resolveAtomicLeadModelChange(
                nextModel,
                settings.lead.effort,
                resolvedCatalog,
              )
              void commitLeadModel(atomic.model, atomic.effort)
            }}
          >
            <option value="">
              {loading
                ? t('session_settings.loading_models')
                : t('conversation.composer.lead_cli_default')}
            </option>
            {modelUnavailable && settings.lead.model ? (
              <option value={settings.lead.model}>
                {t('session_settings.unavailable_suffix', { value: settings.lead.model })}
              </option>
            ) : null}
            {visibleModels.map((option) => (
              <option key={option.id} value={option.id}>
                {option.displayName}
                {(duplicateNames.get(option.displayName) ?? 0) > 1 &&
                option.id !== option.displayName
                  ? ` (${option.id})`
                  : ''}
              </option>
            ))}
          </SettingsSelect>
        </div>

        <div
          className="min-w-0 flex-1"
          title={
            settings.lead.model === null && !modelUnavailable
              ? t('session_settings.effort_title_select_model')
              : effortFixed
                ? t('session_settings.effort_title_fixed')
                : undefined
          }
        >
          <SettingsSelect
            size="sm"
            inline
            id={`${idPrefix}-composer-lead-effort`}
            data-pact-composer-lead-effort
            aria-label={t('session_settings.lead_effort_aria')}
            value={settings.lead.effort ?? ''}
            disabled={
              controlsDisabled || settings.lead.model === null || modelUnavailable || effortFixed
            }
            onChange={(event) => {
              const nextEffort = event.target.value || null
              void commitLeadModel(settings.lead.model, nextEffort)
            }}
          >
            <option value="">
              {loading || settings.lead.model === null || modelUnavailable
                ? t('conversation.composer.lead_effort_none')
                : effortFixed
                  ? t('conversation.composer.lead_effort_fixed')
                  : t('conversation.composer.lead_effort_default')}
            </option>
            {effortUnavailable && settings.lead.effort ? (
              <option value={settings.lead.effort}>
                {t('session_settings.unavailable_suffix', { value: settings.lead.effort })}
              </option>
            ) : null}
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {effort === selectedModel?.defaultEffort
                  ? t('session_settings.recommended_suffix', { value: effort })
                  : effort}
              </option>
            ))}
          </SettingsSelect>
        </div>
      </div>

      {!isDisabledCli &&
      !loading &&
      canLoadCatalog &&
      (failedAttemptId === attemptId ||
        (resolvedCatalog !== undefined && !isUsableAvailableCatalog(resolvedCatalog))) ? (
        <div
          data-pact-composer-lead-catalog-error
          className="flex items-center justify-between gap-2 text-[11px] leading-snug text-secondary"
        >
          <span>{t('conversation.composer.lead_models_unavailable')}</span>
          <button
            type="button"
            data-pact-composer-lead-catalog-retry
            disabled={disabled}
            onClick={() => {
              setFailedAttemptId(undefined)
              setLoadedEntry(undefined)
              setOpenEpoch((current) => current + 1)
            }}
            className="shrink-0 cursor-pointer font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {t('common.retry')}
          </button>
        </div>
      ) : null}

      {activeRunInProgress ? (
        <p
          data-pact-composer-lead-next-turn-note
          className="text-[11px] leading-snug text-secondary"
        >
          {t('conversation.composer.lead_active_run_notice')}
        </p>
      ) : null}
    </div>
  )
}
