import { Maximize2, Plus, TriangleAlert, X } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  AGENTS,
  agentDisplayName,
  defaultBuiltInAdvisorRole,
  hasActiveWritableRole,
  isRuntimeAgentEnabled,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  MAX_ROLES_PER_SCOPE,
  type AgentModelCatalog,
  type DefaultRole,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type RequestedAgentsInput,
  type RpcResult,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SessionPermissionMode,
  type SessionSettingsEditorState,
  type UniversalSkill,
  type UniversalSkillRef,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import { runtimeReadinessUnavailableReason } from '../../runtime-preparation/RuntimePreparationView'
import { loadPagedUniversalSkills } from '../skills/load-universal-skills'
import { PinnedSkillsField } from '../skills/PinnedSkillsField'
import {
  LeadInstructionsMarkdownPreview,
  LeadInstructionsTextarea,
  LeadInstructionsWritePreviewToggle,
  type LeadInstructionsViewMode,
} from './LeadInstructionsMarkdownField'
import { RoleEditorForm } from './RoleEditorForm'
import { SettingsSelect, visibleModelOptions } from './SettingsSelect'

export type AgentPairAvailability = Partial<
  Record<
    RuntimeAgentId,
    { available: boolean; disabled?: boolean | undefined; reason?: string | undefined }
  >
>

export interface SessionPairNotice {
  tone: 'info' | 'warning'
  text: string
}

interface ActivePairCatalogPayload {
  modelCatalogs: {
    claude: AgentModelCatalog
    codex: AgentModelCatalog
    agy?: AgentModelCatalog | undefined
  }
}

interface UseActivePairCatalogsOptions {
  editorState: unknown
  baseCatalogs?: ActivePairCatalogPayload['modelCatalogs'] | undefined
  requestedAgents?: readonly RuntimeAgentId[] | undefined
  agentAvailability?: AgentPairAvailability | undefined
  enabled: boolean
  loadForAgents?:
    | ((agents: RequestedAgentsInput) => Promise<RpcResult<ActivePairCatalogPayload>>)
    | undefined
  onFallbackRefresh?: (() => void) | undefined
}

export interface ActivePairCatalogsState {
  fetchedCatalogs: Partial<Record<RuntimeAgentId, AgentModelCatalog>>
  sameSource: boolean
  pairCatalogLoading: boolean
  refreshCatalogs: () => void
}

const UNLOADED_ACTIVE_PAIR_CATALOG_SUFFIX = ' in the active pair to load its models.'
const UNLOADED_CONFIGURED_CATALOG_SUFFIX = ' for the Lead or a custom role to load its models.'
const UNREADY_ACTIVE_PAIR_CATALOG_SUFFIX = ' must be ready before models can be loaded.'

function normalizeAgentSetKey(agents: readonly RuntimeAgentId[]): string {
  const unique = new Set<RuntimeAgentId>(agents)
  return AGENTS.filter((agentId) => unique.has(agentId)).join(':')
}

export function isUnloadedPairCatalog(catalog: AgentModelCatalog | undefined): boolean {
  return (
    !catalog ||
    (catalog.status === 'unavailable' &&
      Boolean(
        catalog.detail?.endsWith(UNLOADED_ACTIVE_PAIR_CATALOG_SUFFIX) ||
        catalog.detail?.endsWith(UNLOADED_CONFIGURED_CATALOG_SUFFIX) ||
        catalog.detail?.endsWith(UNREADY_ACTIVE_PAIR_CATALOG_SUFFIX) ||
        (catalog.detail?.startsWith('Select ') && catalog.detail.endsWith(' to load its models.')),
      ))
  )
}

function mergeFetchedPairCatalogs(
  previous: Partial<Record<RuntimeAgentId, AgentModelCatalog>>,
  incoming: ActivePairCatalogPayload['modelCatalogs'],
  agents: readonly RuntimeAgentId[],
): Partial<Record<RuntimeAgentId, AgentModelCatalog>> {
  const next: Partial<Record<RuntimeAgentId, AgentModelCatalog>> = { ...previous }
  for (const agentId of agents) {
    const candidate = incoming[agentId]
    if (candidate) {
      next[agentId] = candidate
    }
  }
  return next
}

function resolveCatalogEntry(
  base: AgentModelCatalog,
  fetched: AgentModelCatalog | undefined,
  sameSource: boolean,
): AgentModelCatalog {
  if (sameSource && fetched) return fetched
  if (isUnloadedPairCatalog(base) && fetched && !isUnloadedPairCatalog(fetched)) {
    return fetched
  }
  return base
}

function resolveOptionalCatalogEntry(
  base: AgentModelCatalog | undefined,
  fetched: AgentModelCatalog | undefined,
  sameSource: boolean,
): AgentModelCatalog | undefined {
  if (base) return resolveCatalogEntry(base, fetched, sameSource)
  if (sameSource && fetched) return fetched
  if (fetched && !isUnloadedPairCatalog(fetched)) return fetched
  return undefined
}

export function resolveMergedDefaultModelCatalogs(
  base: DefaultSessionSettingsEditorState['modelCatalogs'],
  fetched: Partial<Record<RuntimeAgentId, AgentModelCatalog>>,
  sameSource: boolean,
): DefaultSessionSettingsEditorState['modelCatalogs'] {
  return {
    claude: resolveCatalogEntry(base.claude, fetched.claude, sameSource),
    codex: resolveCatalogEntry(base.codex, fetched.codex, sameSource),
    agy: resolveCatalogEntry(base.agy, fetched.agy, sameSource),
  }
}

export function resolveMergedSessionModelCatalogs(
  base: SessionSettingsEditorState['modelCatalogs'],
  fetched: Partial<Record<RuntimeAgentId, AgentModelCatalog>>,
  sameSource: boolean,
): SessionSettingsEditorState['modelCatalogs'] {
  const agy = resolveOptionalCatalogEntry(base.agy, fetched.agy, sameSource)
  return {
    claude: resolveCatalogEntry(base.claude, fetched.claude, sameSource),
    codex: resolveCatalogEntry(base.codex, fetched.codex, sameSource),
    ...(agy ? { agy } : {}),
  }
}

export function useActivePairCatalogs({
  editorState,
  baseCatalogs,
  requestedAgents,
  agentAvailability,
  enabled,
  loadForAgents,
  onFallbackRefresh,
}: UseActivePairCatalogsOptions): ActivePairCatalogsState {
  const [catalogFetchState, setCatalogFetchState] = useState<{
    source: unknown
    catalogs: Partial<Record<RuntimeAgentId, AgentModelCatalog>>
    probedAgents: ReadonlyArray<RuntimeAgentId>
    failedSelectionKey?: string | undefined
    refreshing: boolean
  }>(() => ({
    source: editorState,
    catalogs: {},
    probedAgents: [],
    failedSelectionKey: undefined,
    refreshing: false,
  }))
  const [initialReadyState, setInitialReadyState] = useState<{
    source: unknown
    readyAgents: ReadonlySet<RuntimeAgentId>
  }>(() => ({
    source: editorState,
    readyAgents: new Set(
      AGENTS.filter((agentId) => agentAvailability?.[agentId]?.available ?? true),
    ),
  }))
  if (initialReadyState.source !== editorState) {
    setInitialReadyState({
      source: editorState,
      readyAgents: new Set(
        AGENTS.filter((agentId) => agentAvailability?.[agentId]?.available ?? true),
      ),
    })
  }
  const initialReadyAgents =
    initialReadyState.source === editorState
      ? initialReadyState.readyAgents
      : new Set(AGENTS.filter((agentId) => agentAvailability?.[agentId]?.available ?? true))
  const trackerRef = useRef<{
    mounted: boolean
    refreshRequestId: number
    requestToken: number
    inFlight: { agentsKey: string; token: number } | undefined
  }>({
    mounted: true,
    refreshRequestId: 0,
    requestToken: 0,
    inFlight: undefined,
  })

  useEffect(() => {
    const tracker = trackerRef.current
    tracker.mounted = true
    return () => {
      tracker.mounted = false
      tracker.refreshRequestId += 1
      tracker.requestToken += 1
      tracker.inFlight = undefined
    }
  }, [])

  const sameSource = catalogFetchState.source === editorState
  const probedAgents = sameSource ? catalogFetchState.probedAgents : []
  const normalizedAgents =
    requestedAgents && requestedAgents.length > 0
      ? AGENTS.filter((agentId) => requestedAgents.includes(agentId))
      : []
  const agentsKey = normalizedAgents.length > 0 ? normalizeAgentSetKey(normalizedAgents) : undefined
  const readyStatesKey = normalizedAgents
    .map((agentId) => String(agentAvailability?.[agentId]?.available ?? true))
    .join(':')
  const selectionKey = agentsKey ? `${agentsKey}:${readyStatesKey}` : undefined
  if (
    sameSource &&
    catalogFetchState.failedSelectionKey &&
    catalogFetchState.failedSelectionKey !== selectionKey
  ) {
    setCatalogFetchState((previous) =>
      previous.source === editorState && previous.failedSelectionKey !== undefined
        ? { ...previous, failedSelectionKey: undefined }
        : previous,
    )
  }
  const hasBridgeLoader = Boolean(loadForAgents)
  const needsPairFetch = Boolean(
    enabled &&
    normalizedAgents.length > 0 &&
    baseCatalogs &&
    !(sameSource && catalogFetchState.failedSelectionKey === selectionKey) &&
    normalizedAgents.some((agentId) => {
      const ready = agentAvailability?.[agentId]?.available ?? true
      if (!ready || probedAgents.includes(agentId)) return false
      const effective = resolveOptionalCatalogEntry(
        baseCatalogs[agentId],
        sameSource ? catalogFetchState.catalogs[agentId] : undefined,
        sameSource,
      )
      if (effective?.status === 'available') return false
      return isUnloadedPairCatalog(effective) || !initialReadyAgents.has(agentId)
    }),
  )
  const autoLoading = Boolean(needsPairFetch && hasBridgeLoader && agentsKey)
  const pairCatalogLoading = (sameSource && catalogFetchState.refreshing) || autoLoading

  const invokeLoader = useEffectEvent(
    async (
      agentsInput: RequestedAgentsInput,
    ): Promise<RpcResult<ActivePairCatalogPayload> | undefined> =>
      loadForAgents ? loadForAgents(agentsInput) : undefined,
  )

  useEffect(() => {
    if (!enabled || !hasBridgeLoader || !agentsKey) return undefined
    const tracker = trackerRef.current
    const targetAgents: RuntimeAgentId[] = AGENTS.filter((agentId) =>
      agentsKey.split(':').includes(agentId),
    )
    if (targetAgents.length === 0) return undefined
    if (!autoLoading) {
      if (tracker.inFlight && tracker.inFlight.agentsKey !== agentsKey) {
        const cancelToken = ++tracker.requestToken
        tracker.inFlight = { agentsKey, token: cancelToken }
        void invokeLoader(targetAgents)
          .catch(() => undefined)
          .finally(() => {
            if (tracker.inFlight?.token === cancelToken) {
              tracker.inFlight = undefined
            }
          })
      }
      return undefined
    }
    let cancelled = false
    const readyMembers = targetAgents.filter(
      (agentId) => agentAvailability?.[agentId]?.available ?? true,
    )
    const token = ++tracker.requestToken
    tracker.inFlight = { agentsKey, token }
    void (async () => {
      try {
        const result = await invokeLoader(targetAgents)
        if (cancelled || !tracker.mounted) return
        setCatalogFetchState((previous) => {
          const baseCatalogMap = previous.source === editorState ? previous.catalogs : {}
          const baseProbed = previous.source === editorState ? previous.probedAgents : []
          if (!result?.ok) {
            return {
              source: editorState,
              catalogs: baseCatalogMap,
              probedAgents: baseProbed,
              failedSelectionKey: selectionKey,
              refreshing: previous.source === editorState ? previous.refreshing : false,
            }
          }
          const nextProbed = [...new Set([...baseProbed, ...readyMembers])]
          return {
            source: editorState,
            catalogs: mergeFetchedPairCatalogs(
              baseCatalogMap,
              result.value.modelCatalogs,
              targetAgents,
            ),
            probedAgents: nextProbed,
            failedSelectionKey: undefined,
            refreshing: previous.source === editorState ? previous.refreshing : false,
          }
        })
      } catch {
        if (cancelled || !tracker.mounted) return
        setCatalogFetchState((previous) => {
          const baseCatalogMap = previous.source === editorState ? previous.catalogs : {}
          const baseProbed = previous.source === editorState ? previous.probedAgents : []
          return {
            source: editorState,
            catalogs: baseCatalogMap,
            probedAgents: baseProbed,
            failedSelectionKey: selectionKey,
            refreshing: previous.source === editorState ? previous.refreshing : false,
          }
        })
      } finally {
        if (tracker.inFlight?.token === token) {
          tracker.inFlight = undefined
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    agentAvailability,
    agentsKey,
    autoLoading,
    editorState,
    enabled,
    hasBridgeLoader,
    selectionKey,
  ])

  const refreshCatalogs = (): void => {
    if (!loadForAgents || normalizedAgents.length === 0 || !agentsKey) {
      onFallbackRefresh?.()
      return
    }
    const tracker = trackerRef.current
    const targetAgents: RuntimeAgentId[] = [...normalizedAgents]
    const readyMembers = targetAgents.filter(
      (agentId) => agentAvailability?.[agentId]?.available ?? true,
    )
    const requestId = ++tracker.refreshRequestId
    const token = ++tracker.requestToken
    tracker.inFlight = { agentsKey, token }
    setCatalogFetchState((previous) => ({
      source: editorState,
      catalogs: previous.source === editorState ? previous.catalogs : {},
      probedAgents: previous.source === editorState ? previous.probedAgents : [],
      failedSelectionKey: undefined,
      refreshing: true,
    }))
    void (async () => {
      try {
        const result = await loadForAgents(targetAgents)
        if (!tracker.mounted) return
        setCatalogFetchState((previous) => {
          const baseCatalogMap = previous.source === editorState ? previous.catalogs : {}
          const baseProbed = previous.source === editorState ? previous.probedAgents : []
          return {
            source: editorState,
            catalogs: result.ok
              ? mergeFetchedPairCatalogs(baseCatalogMap, result.value.modelCatalogs, targetAgents)
              : baseCatalogMap,
            probedAgents: result.ok ? [...new Set([...baseProbed, ...readyMembers])] : baseProbed,
            failedSelectionKey: result.ok ? undefined : selectionKey,
            refreshing: tracker.refreshRequestId === requestId ? false : previous.refreshing,
          }
        })
      } catch {
        if (!tracker.mounted) return
        setCatalogFetchState((previous) => ({
          source: editorState,
          catalogs: previous.source === editorState ? previous.catalogs : {},
          probedAgents: previous.source === editorState ? previous.probedAgents : [],
          failedSelectionKey: selectionKey,
          refreshing: tracker.refreshRequestId === requestId ? false : previous.refreshing,
        }))
      } finally {
        if (tracker.inFlight?.token === token) {
          tracker.inFlight = undefined
        }
      }
    })()
  }

  return {
    fetchedCatalogs: sameSource ? catalogFetchState.catalogs : {},
    sameSource,
    pairCatalogLoading,
    refreshCatalogs,
  }
}

export type EditingRoleTarget = { kind: 'add' } | { kind: 'edit'; roleId: string } | null

const leadInstructionsEncoder = new TextEncoder()
export const LEAD_INSTRUCTIONS_SHOW_METER_BYTES = 12 * 1024
export const LEAD_INSTRUCTIONS_WARN_BYTES = 14 * 1024

export function utf8LeadInstructionsBytes(raw: string | undefined): number {
  return leadInstructionsEncoder.encode(raw ?? '').byteLength
}

export function formatLeadInstructionsKiB(bytes: number): string {
  return (bytes / 1024).toFixed(1)
}

export function isLeadInstructionsWithinBudget(
  settings: Pick<DefaultSessionSettings, 'lead'>,
): boolean {
  return utf8LeadInstructionsBytes(settings.lead.instructions) <= MAX_ROLE_INSTRUCTIONS_BYTES
}

export function normalizeSessionSettingsForSave<T extends DefaultSessionSettings>(settings: T): T {
  return {
    ...settings,
    lead: {
      ...settings.lead,
      instructions: (settings.lead.instructions ?? '').trim(),
    },
  }
}

interface SessionSettingsFieldsProps<T extends DefaultSessionSettings = DefaultSessionSettings> {
  idPrefix: string
  scope?: 'app' | 'session' | undefined
  settings: T
  permissionMode?: SessionPermissionMode | undefined
  modelCatalogs: SessionSettingsEditorState['modelCatalogs']
  agentAvailability?: AgentPairAvailability | undefined
  skillOwner?:
    | {
        readonly projectId?: string | undefined
        readonly sessionId?: string | undefined
        readonly targetHostKey?: string | undefined
      }
    | undefined
  pairNotice?: SessionPairNotice | undefined
  disabled: boolean
  lockedReadOnly?: boolean | undefined
  leadCliDisabled?: boolean | undefined
  leadDraftResetKey?: number | undefined
  refreshing?: boolean
  showRefresh?: boolean
  compact?: boolean
  editingRole?: EditingRoleTarget | undefined
  editingLeadInstructions?: boolean | undefined
  leadInstructionsMode?: LeadInstructionsViewMode | undefined
  roleEditorFormId?: string | undefined
  onEditingRoleChange?: (target: EditingRoleTarget) => void
  onEditingLeadInstructionsChange?: ((open: boolean) => void) | undefined
  onLeadInstructionsModeChange?: ((mode: LeadInstructionsViewMode) => void) | undefined
  onProbeAgent?: (agentId: RuntimeAgentId | undefined) => void
  onSelectLeadAgent?: ((nextLead: RuntimeAgentId) => void) | undefined
  onChange: (settings: T) => void
  onRefresh?: () => void
}

const unavailableModelCatalog = (agentId: RuntimeAgentId): AgentModelCatalog => ({
  agentId,
  status: 'unavailable',
  models: [],
  checkedAt: new Date(0).toISOString(),
})

export const initialSessionSettings: DefaultSessionSettings = {
  lead: { agentId: 'claude', model: null, effort: null, speed: 'native' },
  roles: [defaultBuiltInAdvisorRole('codex')],
}

export function deriveAgentAvailability(
  preparation?: RuntimePreparation,
  t?: I18nRuntime['t'],
): AgentPairAvailability | undefined {
  if (!preparation) return undefined
  const byId = new Map(preparation.agents.map((entry) => [entry.agentId, entry]))
  const result: AgentPairAvailability = {}
  for (const agentId of AGENTS) {
    const entry = byId.get(agentId)
    const disabled = Boolean(entry && !isRuntimeAgentEnabled(entry))
    result[agentId] = {
      available: !disabled && entry?.state === 'ready',
      disabled,
      reason: runtimeReadinessUnavailableReason(entry, t),
    }
  }
  return result
}

export function preferredReadyLeadAndAdvisor(
  preparation?: RuntimePreparation,
  fallbackLead: RuntimeAgentId = 'claude',
  fallbackAdvisor: RuntimeAgentId = 'codex',
): [RuntimeAgentId, RuntimeAgentId] {
  if (!preparation) return [fallbackLead, fallbackAdvisor]
  const readyIds = AGENTS.filter((agentId) => {
    const entry = preparation.agents.find((item) => item.agentId === agentId)
    return Boolean(entry && isRuntimeAgentEnabled(entry) && entry.state === 'ready')
  })
  if (readyIds.length === 0) return [fallbackLead, fallbackAdvisor]
  const lead = readyIds.includes(fallbackLead) ? fallbackLead : readyIds[0]!
  const advisor =
    readyIds.includes(fallbackAdvisor) && fallbackAdvisor !== lead
      ? fallbackAdvisor
      : (readyIds.find((agentId) => agentId !== lead) ?? lead)
  return [lead, advisor]
}

function activeRolesOf<R extends DefaultRole>(roles: readonly R[]): R[] {
  return roles.filter((role) => !('retiredAt' in role && role.retiredAt))
}

function rolesEqual(left: readonly DefaultRole[], right: readonly DefaultRole[]): boolean {
  const leftActive = activeRolesOf(left)
  const rightActive = activeRolesOf(right)
  if (leftActive.length !== rightActive.length) return false
  for (let index = 0; index < leftActive.length; index += 1) {
    const a = leftActive[index]!
    const b = rightActive[index]!
    if (
      a.id !== b.id ||
      a.slug !== b.slug ||
      a.isBuiltin !== b.isBuiltin ||
      a.displayName !== b.displayName ||
      a.specialty !== b.specialty ||
      a.capability !== b.capability ||
      a.agentId !== b.agentId ||
      a.model !== b.model ||
      a.effort !== b.effort ||
      (a.speed ?? 'native') !== (b.speed ?? 'native') ||
      a.instructions !== b.instructions ||
      a.position !== b.position ||
      JSON.stringify(a.writeScope ?? null) !== JSON.stringify(b.writeScope ?? null) ||
      JSON.stringify(a.pinnedSkills ?? []) !== JSON.stringify(b.pinnedSkills ?? [])
    ) {
      return false
    }
  }
  return true
}

export function sessionSettingsEqual(
  left: DefaultSessionSettings,
  right: DefaultSessionSettings,
): boolean {
  return (
    left.lead.agentId === right.lead.agentId &&
    left.lead.model === right.lead.model &&
    left.lead.effort === right.lead.effort &&
    (left.lead.capability ?? 'write') === (right.lead.capability ?? 'write') &&
    (left.lead.instructions ?? '').trim() === (right.lead.instructions ?? '').trim() &&
    JSON.stringify(left.lead.pinnedSkills ?? []) ===
      JSON.stringify(right.lead.pinnedSkills ?? []) &&
    (left.permissionMode ?? null) === (right.permissionMode ?? null) &&
    rolesEqual(left.roles, right.roles)
  )
}

function formatEffortLabel(effort: string | null): string {
  if (!effort) return 'Default'
  if (effort === 'xhigh') return 'Extra High'
  return effort.slice(0, 1).toUpperCase() + effort.slice(1)
}

export function SessionSettingsFields<T extends DefaultSessionSettings = DefaultSessionSettings>({
  idPrefix,
  scope,
  settings,
  permissionMode,
  modelCatalogs,
  agentAvailability,
  skillOwner,
  pairNotice,
  disabled,
  lockedReadOnly = false,
  leadCliDisabled = false,
  leadDraftResetKey,
  refreshing = false,
  showRefresh = false,
  compact = false,
  editingRole: controlledEditingRole,
  editingLeadInstructions = false,
  leadInstructionsMode: controlledLeadInstructionsMode,
  roleEditorFormId,
  onEditingRoleChange,
  onEditingLeadInstructionsChange,
  onLeadInstructionsModeChange,
  onProbeAgent,
  onSelectLeadAgent,
  onChange,
  onRefresh,
}: SessionSettingsFieldsProps<T>): React.JSX.Element {
  const { t, tKey } = useI18n()
  const formatModel = (modelId: string | null, catalog: AgentModelCatalog | undefined): string =>
    modelId === null
      ? t('session_settings.cli_default')
      : (catalog?.models.find((option) => option.id === modelId)?.displayName ?? modelId)
  const formatEffort = (effort: string | null): string =>
    effort ? formatEffortLabel(effort) : t('common.default')
  const effectiveScope = scope ?? (compact ? 'session' : 'app')
  const leadPermissionMode =
    'permissionMode' in settings.lead &&
    (settings.lead.permissionMode === 'native' ||
      settings.lead.permissionMode === 'ask' ||
      settings.lead.permissionMode === 'auto' ||
      settings.lead.permissionMode === 'full')
      ? settings.lead.permissionMode
      : undefined
  const effectivePermissionMode: SessionPermissionMode | undefined =
    permissionMode ?? settings.permissionMode ?? leadPermissionMode
  const [internalEditingRole, setInternalEditingRole] = useState<EditingRoleTarget>(null)
  const [internalLeadInstructionsMode, setInternalLeadInstructionsMode] =
    useState<LeadInstructionsViewMode>('write')
  const [availableSkills, setAvailableSkills] = useState<UniversalSkill[]>([])
  const ownerProjectId = skillOwner?.projectId
  const ownerSessionId = skillOwner?.sessionId
  const ownerTargetHostKey = skillOwner?.targetHostKey

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.pact?.listUniversalSkills !== 'function') {
      return undefined
    }
    let cancelled = false
    const hasProjectOwner = Boolean(ownerProjectId || ownerSessionId)
    void (async () => {
      try {
        const result = await loadPagedUniversalSkills(
          {
            scope: hasProjectOwner ? 'all' : 'global',
            ...(ownerProjectId ? { projectId: ownerProjectId } : {}),
            ...(ownerSessionId ? { sessionId: ownerSessionId } : {}),
            ...(ownerTargetHostKey ? { targetHostKey: ownerTargetHostKey } : {}),
          },
          '',
        )
        if (!cancelled) {
          setAvailableSkills(result.ok ? result.skills : [])
        }
      } catch {
        if (!cancelled) {
          setAvailableSkills([])
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [ownerProjectId, ownerSessionId, ownerTargetHostKey])
  const editingTarget =
    controlledEditingRole !== undefined ? controlledEditingRole : internalEditingRole
  const activeLeadInstructionsMode =
    controlledLeadInstructionsMode !== undefined
      ? controlledLeadInstructionsMode
      : internalLeadInstructionsMode
  const setLeadInstructionsMode = (nextMode: LeadInstructionsViewMode): void => {
    if (onLeadInstructionsModeChange) {
      onLeadInstructionsModeChange(nextMode)
    } else {
      setInternalLeadInstructionsMode(nextMode)
    }
  }

  const setEditingTarget = (next: EditingRoleTarget): void => {
    if (onEditingRoleChange) {
      onEditingRoleChange(next)
    } else {
      setInternalEditingRole(next)
    }
    if (next === null) {
      onProbeAgent?.(undefined)
    }
  }

  const activeRoles = activeRolesOf(settings.roles)
  const editingExistingRole =
    editingTarget?.kind === 'edit'
      ? (activeRoles.find((role) => role.id === editingTarget.roleId) ?? null)
      : null

  const leadCatalog =
    modelCatalogs[settings.lead.agentId] ?? unavailableModelCatalog(settings.lead.agentId)
  const leadLoading = refreshing && isUnloadedPairCatalog(modelCatalogs[settings.lead.agentId])
  const selectedLeadModel = leadCatalog.models.find((item) => item.id === settings.lead.model)
  const leadModelUnavailable = !leadLoading && settings.lead.model !== null && !selectedLeadModel
  const leadEfforts = selectedLeadModel?.supportedEfforts ?? []
  const leadEffortUnavailable =
    !leadLoading && settings.lead.effort !== null && !leadEfforts.includes(settings.lead.effort)
  const leadEffortFixed =
    !leadLoading &&
    settings.lead.model !== null &&
    !leadModelUnavailable &&
    leadEfforts.length === 0 &&
    !leadEffortUnavailable
  const visibleLeadModels = visibleModelOptions(leadCatalog.models, settings.lead.model)

  const duplicateLeadNames = new Map<string, number>()
  for (const option of visibleLeadModels) {
    duplicateLeadNames.set(
      option.displayName,
      (duplicateLeadNames.get(option.displayName) ?? 0) + 1,
    )
  }

  const draftScopeId = `${idPrefix}:${leadDraftResetKey ?? 0}`
  const leadDraftByAgentRef = useRef<{
    scopeId: string
    drafts: Partial<Record<RuntimeAgentId, { model: string | null; effort: string | null }>>
  }>({ scopeId: draftScopeId, drafts: {} })

  const selectLeadAgent = (nextLead: RuntimeAgentId): void => {
    if (nextLead === settings.lead.agentId) return
    if (onSelectLeadAgent) {
      onSelectLeadAgent(nextLead)
      return
    }
    if (leadDraftByAgentRef.current.scopeId !== draftScopeId) {
      leadDraftByAgentRef.current = { scopeId: draftScopeId, drafts: {} }
    }
    leadDraftByAgentRef.current.drafts[settings.lead.agentId] = {
      model: settings.lead.model,
      effort: settings.lead.effort,
    }
    const restored = leadDraftByAgentRef.current.drafts[nextLead]
    onChange({
      ...settings,
      lead: {
        ...settings.lead,
        agentId: nextLead,
        model: restored?.model ?? null,
        effort: restored?.effort ?? null,
        speed: 'native',
      },
    })
  }

  const reindexRoles = (roles: readonly T['roles'][number][]): T['roles'][number][] => {
    const next: T['roles'][number][] = []
    for (let idx = 0; idx < roles.length; idx += 1) {
      next.push(Object.assign({}, roles[idx]!, { position: idx }))
    }
    return next
  }

  const handleSaveRole = (savedRole: DefaultRole): void => {
    const existingIndex = activeRoles.findIndex((role) => role.id === savedRole.id)
    const nextActiveRoles: T['roles'][number][] =
      existingIndex >= 0
        ? activeRoles.map((role, idx) =>
            idx === existingIndex ? Object.assign({}, role, savedRole, { position: idx }) : role,
          )
        : [...activeRoles, Object.assign({}, savedRole, { position: activeRoles.length })]
    onChange({
      ...settings,
      roles: reindexRoles(nextActiveRoles),
    })
    setEditingTarget(null)
  }

  const handleDeleteRole = (roleId: string): void => {
    const target = activeRoles.find((role) => role.id === roleId)
    if (!target || target.isBuiltin) return
    onChange({
      ...settings,
      roles: reindexRoles(activeRoles.filter((role) => role.id !== roleId)),
    })
  }

  const leadInstructions = settings.lead.instructions ?? ''
  const leadInstructionsBytes = utf8LeadInstructionsBytes(leadInstructions)
  const leadInstructionsOverLimit = leadInstructionsBytes > MAX_ROLE_INSTRUCTIONS_BYTES
  const leadInstructionsNearLimit =
    !leadInstructionsOverLimit && leadInstructionsBytes >= LEAD_INSTRUCTIONS_WARN_BYTES
  const showLeadInstructionsMeter =
    leadInstructionsBytes >= LEAD_INSTRUCTIONS_SHOW_METER_BYTES || leadInstructionsOverLimit
  const hasLeadInstructions = leadInstructions.trim().length > 0
  const effectiveLeadInstructionsMode: LeadInstructionsViewMode = hasLeadInstructions
    ? activeLeadInstructionsMode
    : 'write'

  const updateLeadInstructions = (nextInstructions: string): void => {
    onChange({
      ...settings,
      lead: {
        ...settings.lead,
        instructions: nextInstructions,
      },
    })
  }

  if (compact && editingLeadInstructions) {
    return (
      <div className="flex h-full min-h-[320px] flex-1 flex-col gap-2.5 py-panel">
        {lockedReadOnly ? (
          <LeadInstructionsMarkdownPreview
            testAttr="readonly"
            content={leadInstructions}
            contentBytes={leadInstructionsBytes}
            readOnlyTone
            className="min-h-0 flex-1"
          />
        ) : effectiveLeadInstructionsMode === 'preview' ? (
          <LeadInstructionsMarkdownPreview
            testAttr="preview"
            content={leadInstructions}
            contentBytes={leadInstructionsBytes}
            className="min-h-0 flex-1"
          />
        ) : (
          <LeadInstructionsTextarea
            id={`${idPrefix}-lead-instructions-subview`}
            ariaLabel={t('session_settings.lead_instructions_panel_title')}
            value={leadInstructions}
            placeholder={t('session_settings.lead_instructions_placeholder')}
            disabled={disabled}
            overLimit={leadInstructionsOverLimit}
            subview
            onChange={updateLeadInstructions}
          />
        )}
        {leadInstructionsOverLimit ? (
          <p
            role="alert"
            className="shrink-0 rounded-control bg-danger-muted px-2.5 py-1.5 text-caption text-danger"
          >
            {t('session_settings.lead_instructions_over_limit')}
          </p>
        ) : null}
      </div>
    )
  }

  // In compact Session Settings Inspector mode, opening the inline role editor swaps the body cleanly
  // while the outer SessionSettingsPanel updates its header ("Edit @slug") and sticky footer ("Save role").
  if (compact && editingTarget !== null) {
    const editingRoleRevision =
      editingExistingRole &&
      'definitionRevision' in editingExistingRole &&
      typeof editingExistingRole.definitionRevision === 'number'
        ? editingExistingRole.definitionRevision
        : 0
    return (
      <div className="py-panel">
        <RoleEditorForm
          key={
            editingTarget.kind === 'edit' ? `${editingTarget.roleId}:${editingRoleRevision}` : 'add'
          }
          idPrefix={idPrefix}
          scope="session"
          formId={roleEditorFormId}
          role={editingExistingRole}
          allActiveRoles={activeRoles}
          defaultAgentId={settings.lead.agentId}
          permissionMode={effectivePermissionMode}
          modelCatalogs={modelCatalogs}
          agentAvailability={agentAvailability}
          availableSkills={availableSkills}
          disabled={disabled}
          refreshing={refreshing}
          renderFooter={!roleEditorFormId}
          onActiveAgentChange={(agentId) => onProbeAgent?.(agentId)}
          onCancel={() => setEditingTarget(null)}
          onSave={handleSaveRole}
        />
      </div>
    )
  }

  const leadCapability = settings.lead.capability ?? 'write'
  const leadSummary = `${agentDisplayName(settings.lead.agentId)} · ${formatModel(settings.lead.model, leadCatalog)}${leadEffortFixed ? '' : ` · ${formatEffort(settings.lead.effort)}`}${leadCapability === 'read_only' ? ` · ${t('session_settings.read_only')}` : ''}`

  const leadSectionClasses = compact
    ? 'py-panel border-b border-border flex flex-col gap-3'
    : 'rounded-card border border-border bg-surface-raised p-5 flex flex-col gap-3.5'

  const rolesSectionClasses = compact
    ? 'py-panel flex flex-col gap-2.5'
    : 'rounded-card border border-border bg-surface-raised p-5 flex flex-col gap-3.5'

  return (
    <div className={compact ? 'flex flex-col' : 'flex flex-col gap-5 py-section'}>
      {/* Section 1: Lead Agent */}
      <section className={leadSectionClasses} aria-labelledby={`${idPrefix}-lead-title`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2
              id={`${idPrefix}-lead-title`}
              className={
                compact
                  ? 'text-body font-medium text-primary'
                  : 'text-body font-medium tracking-[-0.01em] text-primary'
              }
            >
              {t('session_settings.lead_title')}
            </h2>
            <span className="inline-flex items-center rounded-pill bg-status-ready-muted px-2 py-0.5 text-[11px] font-medium text-status-ready-foreground">
              {t('session_settings.primary_badge')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {!compact ? (
              <span className="text-caption text-tertiary" title={leadSummary}>
                {leadSummary}
              </span>
            ) : null}
            {showRefresh && onRefresh ? (
              <button
                className="h-7 shrink-0 rounded-control px-2.5 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:cursor-wait disabled:opacity-55"
                type="button"
                disabled={refreshing}
                onClick={onRefresh}
              >
                {refreshing
                  ? t('session_settings.refreshing')
                  : t('session_settings.refresh_options')}
              </button>
            ) : null}
          </div>
        </div>

        <div className={compact ? 'flex flex-col gap-2' : 'grid gap-2.5 sm:grid-cols-3'}>
          <label className="block min-w-0 text-caption font-medium text-secondary">
            {t('session_settings.agent_cli')}
            <SettingsSelect
              id={`${idPrefix}-lead-cli`}
              aria-label={t('session_settings.lead_cli_aria')}
              value={settings.lead.agentId}
              disabled={disabled || leadCliDisabled}
              onChange={(event) => {
                const chosen = AGENTS.find((agentId) => agentId === event.target.value)
                if (chosen) selectLeadAgent(chosen)
              }}
            >
              {AGENTS.filter(
                (agentId) =>
                  !agentAvailability?.[agentId]?.disabled || agentId === settings.lead.agentId,
              ).map((agentId) => {
                const availability = agentAvailability?.[agentId]
                const unavailable = availability ? !availability.available : false
                const optionDisabled = unavailable && agentId !== settings.lead.agentId
                const suffix = unavailable
                  ? ` — ${availability?.reason ?? t('session_settings.not_ready')}`
                  : ''
                return (
                  <option key={agentId} value={agentId} disabled={optionDisabled}>
                    {agentDisplayName(agentId)}
                    {suffix}
                  </option>
                )
              })}
            </SettingsSelect>
          </label>

          <div
            className={
              compact ? 'grid grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-2' : 'contents'
            }
          >
            <label className="block min-w-0 text-caption font-medium text-secondary">
              {t('session_settings.model')}
              <SettingsSelect
                id={`${idPrefix}-lead-model`}
                aria-label={t('session_settings.lead_model_aria')}
                value={settings.lead.model ?? ''}
                disabled={disabled || leadLoading}
                onChange={(event) =>
                  onChange({
                    ...settings,
                    lead: {
                      ...settings.lead,
                      model: event.target.value || null,
                      effort: null,
                    },
                  })
                }
              >
                <option value="">
                  {leadLoading
                    ? t('session_settings.loading_models')
                    : t('session_settings.use_cli_default')}
                </option>
                {leadModelUnavailable && settings.lead.model ? (
                  <option value={settings.lead.model}>
                    {t('session_settings.unavailable_suffix', { value: settings.lead.model })}
                  </option>
                ) : null}
                {visibleLeadModels.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.displayName}
                    {(duplicateLeadNames.get(option.displayName) ?? 0) > 1 &&
                    option.id !== option.displayName
                      ? ` (${option.id})`
                      : ''}
                  </option>
                ))}
              </SettingsSelect>
            </label>

            <label
              className="block min-w-0 text-caption font-medium text-secondary"
              title={
                settings.lead.model === null && !leadModelUnavailable
                  ? t('session_settings.effort_title_select_model')
                  : leadEffortFixed
                    ? t('session_settings.effort_title_fixed')
                    : undefined
              }
            >
              {t('session_settings.effort')}
              <SettingsSelect
                id={`${idPrefix}-lead-effort`}
                aria-label={t('session_settings.lead_effort_aria')}
                value={settings.lead.effort ?? ''}
                disabled={
                  disabled ||
                  leadLoading ||
                  settings.lead.model === null ||
                  leadModelUnavailable ||
                  leadEffortFixed
                }
                onChange={(event) =>
                  onChange({
                    ...settings,
                    lead: {
                      ...settings.lead,
                      effort: event.target.value || null,
                    },
                  })
                }
              >
                <option value="">
                  {settings.lead.model === null
                    ? t('session_settings.select_model_first')
                    : leadEffortFixed
                      ? t('session_settings.fixed_by_model')
                      : t('session_settings.use_model_default')}
                </option>
                {leadEffortUnavailable && settings.lead.effort ? (
                  <option value={settings.lead.effort}>
                    {t('session_settings.unavailable_suffix', { value: settings.lead.effort })}
                  </option>
                ) : null}
                {leadEfforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort === selectedLeadModel?.defaultEffort
                      ? t('session_settings.recommended_suffix', { value: effort })
                      : effort}
                  </option>
                ))}
              </SettingsSelect>
            </label>
          </div>
        </div>

        <fieldset className="flex flex-col gap-1.5 border-0 p-0">
          <legend className="text-caption font-medium text-secondary">
            {t('session_settings.access_level')}
          </legend>
          <div className="inline-flex self-start rounded-control border border-border bg-surface-muted p-0.5">
            <button
              type="button"
              className={`rounded-md px-3 py-1 text-caption font-medium transition-colors ${
                leadCapability === 'write'
                  ? 'bg-surface-raised text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              } disabled:cursor-not-allowed disabled:opacity-50`}
              aria-pressed={leadCapability === 'write'}
              disabled={disabled}
              onClick={() =>
                onChange({
                  ...settings,
                  lead: {
                    ...settings.lead,
                    capability: 'write',
                  },
                })
              }
            >
              {t('session_settings.can_edit_files')}
            </button>
            <button
              type="button"
              className={`rounded-md px-3 py-1 text-caption font-medium transition-colors ${
                leadCapability === 'read_only'
                  ? 'bg-surface-raised text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              } disabled:cursor-not-allowed disabled:opacity-50`}
              aria-pressed={leadCapability === 'read_only'}
              disabled={disabled}
              onClick={() =>
                onChange({
                  ...settings,
                  lead: {
                    ...settings.lead,
                    capability: 'read_only',
                  },
                })
              }
            >
              {t('session_settings.read_only')}
            </button>
          </div>
          <p className="text-caption text-tertiary">
            {leadCapability === 'write'
              ? t('session_settings.can_edit_hint')
              : t('session_settings.read_only_hint')}
          </p>
          {leadCapability === 'read_only' && !hasActiveWritableRole(activeRoles) ? (
            <p
              data-pact-lead-readonly-hint
              className="mt-1 rounded-control bg-status-warning-muted px-3 py-2 text-caption leading-relaxed text-status-warning-foreground"
            >
              {t('session_settings.lead_readonly_hint')}
            </p>
          ) : null}
          {effectivePermissionMode === 'auto' &&
          settings.lead.agentId === 'agy' &&
          leadCapability === 'read_only' ? (
            <p
              data-pact-agy-readonly-auto-lead-notice
              className="mt-1 flex items-start gap-2 rounded-control border border-status-warning/25 bg-status-warning-muted px-3 py-2 text-caption leading-relaxed text-status-warning-foreground"
            >
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.75}
              />
              <span>{t('session_settings.agy_readonly_auto_detail_notice')}</span>
            </p>
          ) : null}
        </fieldset>

        {lockedReadOnly && !hasLeadInstructions ? null : (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {lockedReadOnly || effectiveLeadInstructionsMode === 'preview' ? (
                <span className="text-caption font-medium text-secondary">
                  {t('session_settings.lead_instructions_label')}
                </span>
              ) : (
                <label
                  htmlFor={`${idPrefix}-lead-instructions`}
                  className="text-caption font-medium text-secondary"
                >
                  {t('session_settings.lead_instructions_label')}
                </label>
              )}
              <div className="flex items-center gap-1.5">
                {showLeadInstructionsMeter ? (
                  <span
                    data-pact-lead-instructions-meter
                    className={`font-mono text-caption tabular-nums ${
                      leadInstructionsOverLimit
                        ? 'font-semibold text-danger'
                        : leadInstructionsNearLimit
                          ? 'font-medium text-status-warning-foreground'
                          : 'text-tertiary'
                    }`}
                  >
                    {t('session_settings.lead_instructions_meter', {
                      used: formatLeadInstructionsKiB(leadInstructionsBytes),
                    })}
                  </span>
                ) : null}
                {!lockedReadOnly ? (
                  <LeadInstructionsWritePreviewToggle
                    mode={effectiveLeadInstructionsMode}
                    canPreview={hasLeadInstructions}
                    disabled={disabled}
                    onChange={setLeadInstructionsMode}
                  />
                ) : null}
                {compact &&
                onEditingLeadInstructionsChange &&
                (!lockedReadOnly || hasLeadInstructions) ? (
                  <button
                    type="button"
                    data-pact-lead-instructions-expand
                    className="grid size-6 place-items-center rounded-control text-tertiary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                    title={t('session_settings.lead_instructions_expand_aria')}
                    aria-label={t('session_settings.lead_instructions_expand_aria')}
                    disabled={!lockedReadOnly && disabled}
                    onClick={() => onEditingLeadInstructionsChange(true)}
                  >
                    <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  </button>
                ) : null}
              </div>
            </div>
            {lockedReadOnly ? (
              <LeadInstructionsMarkdownPreview
                testAttr="readonly"
                content={leadInstructions}
                contentBytes={leadInstructionsBytes}
                readOnlyTone
                className="max-h-[156px]"
              />
            ) : effectiveLeadInstructionsMode === 'preview' ? (
              <LeadInstructionsMarkdownPreview
                testAttr="preview"
                content={leadInstructions}
                contentBytes={leadInstructionsBytes}
                className={compact ? 'min-h-[86px] max-h-[220px]' : 'min-h-[106px] max-h-[260px]'}
              />
            ) : (
              <LeadInstructionsTextarea
                id={`${idPrefix}-lead-instructions`}
                rows={compact ? 4 : 5}
                value={leadInstructions}
                placeholder={t('session_settings.lead_instructions_placeholder')}
                disabled={disabled}
                overLimit={leadInstructionsOverLimit}
                onChange={updateLeadInstructions}
              />
            )}
            <p className="text-caption leading-snug text-tertiary">
              {lockedReadOnly
                ? t('session_settings.lead_instructions_hint_readonly')
                : effectiveScope === 'session'
                  ? t('session_settings.lead_instructions_hint_session')
                  : t('session_settings.lead_instructions_hint_defaults')}
            </p>
            {leadInstructionsOverLimit ? (
              <p
                role="alert"
                className="rounded-control bg-danger-muted px-2.5 py-1.5 text-caption text-danger"
              >
                {t('session_settings.lead_instructions_over_limit')}
              </p>
            ) : null}
          </div>
        )}

        {lockedReadOnly && (settings.lead.pinnedSkills?.length ?? 0) === 0 ? null : (
          <PinnedSkillsField
            idPrefix={`${idPrefix}-lead`}
            pinnedSkills={settings.lead.pinnedSkills ?? []}
            availableSkills={availableSkills}
            disabled={disabled}
            readOnly={lockedReadOnly}
            onChange={(nextPinned: UniversalSkillRef[]) =>
              onChange({
                ...settings,
                lead: {
                  ...settings.lead,
                  pinnedSkills: nextPinned,
                },
              })
            }
          />
        )}

        {!leadLoading &&
        leadCatalog.status === 'unavailable' &&
        (leadCatalog.detailCode || leadCatalog.detail) ? (
          <p className="text-caption leading-relaxed text-status-warning-foreground">
            {(leadCatalog.detailCode
              ? tKey(leadCatalog.detailCode, leadCatalog.detailParams)
              : undefined) ?? leadCatalog.detail}
          </p>
        ) : null}

        {pairNotice ? (
          <p
            className={`rounded-control px-3 py-2 text-caption leading-relaxed ${
              pairNotice.tone === 'warning'
                ? 'bg-status-warning-muted text-status-warning-foreground'
                : 'bg-surface-muted text-secondary'
            }`}
          >
            {pairNotice.text}
          </p>
        ) : null}
      </section>

      {/* Section 2: Custom Roles (Chief Advisor @advisor lives inside, editable & non-deletable) */}
      <section className={rolesSectionClasses} aria-labelledby={`${idPrefix}-roles-title`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2
                id={`${idPrefix}-roles-title`}
                className="text-body font-medium tracking-[-0.01em] text-primary"
              >
                {t('session_settings.custom_roles')}
              </h2>
              <span className="text-caption text-tertiary tabular-nums">{activeRoles.length}</span>
            </div>
            {!compact ? (
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                {t('session_settings.custom_roles_desc_prefix')}
                <code className="rounded bg-code-surface px-1 py-0.5 font-mono text-[11.5px] text-primary">
                  @slug
                </code>
                {t('session_settings.custom_roles_desc_suffix')}
              </p>
            ) : null}
          </div>

          {editingTarget === null ? (
            <button
              type="button"
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[7px] border border-border bg-surface-raised px-2.5 text-caption font-medium text-primary transition-colors hover:border-border-strong hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-45"
              disabled={disabled || activeRoles.length >= MAX_ROLES_PER_SCOPE}
              onClick={() => setEditingTarget({ kind: 'add' })}
            >
              <Plus aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              {t('session_settings.add_role')}
            </button>
          ) : null}
        </div>

        {!compact && editingTarget !== null ? (
          <RoleEditorForm
            key={editingTarget.kind === 'edit' ? editingTarget.roleId : 'add'}
            idPrefix={idPrefix}
            scope={effectiveScope}
            role={editingExistingRole}
            allActiveRoles={activeRoles}
            defaultAgentId={settings.lead.agentId}
            permissionMode={effectivePermissionMode}
            modelCatalogs={modelCatalogs}
            agentAvailability={agentAvailability}
            availableSkills={availableSkills}
            disabled={disabled}
            refreshing={refreshing}
            renderFooter
            onActiveAgentChange={(agentId) => onProbeAgent?.(agentId)}
            onCancel={() => setEditingTarget(null)}
            onSave={handleSaveRole}
          />
        ) : (
          <ul
            className="divide-y divide-border"
            aria-label={t('session_settings.configured_roles_aria')}
          >
            {activeRoles.map((role) => {
              const roleCatalog = modelCatalogs[role.agentId]
              const roleModelOption =
                role.model && roleCatalog?.status === 'available'
                  ? roleCatalog.models.find((item) => item.id === role.model)
                  : undefined
              const roleEffortFixed =
                roleModelOption !== undefined &&
                roleModelOption.supportedEfforts.length === 0 &&
                !role.effort
              const roleMeta = roleEffortFixed
                ? `${agentDisplayName(role.agentId)} · ${formatModel(role.model, roleCatalog)}`
                : `${agentDisplayName(role.agentId)} · ${formatModel(role.model, roleCatalog)} · ${formatEffort(role.effort)}`
              const isWrite = role.capability === 'write'
              const builtinDefault = role.isBuiltin
                ? defaultBuiltInAdvisorRole(role.agentId)
                : undefined
              const displayName =
                builtinDefault && role.displayName === builtinDefault.displayName
                  ? t('session_settings.builtin_advisor_name')
                  : role.displayName
              const displaySpecialty =
                builtinDefault && role.specialty === builtinDefault.specialty
                  ? t('session_settings.builtin_advisor_specialty')
                  : role.specialty
              return (
                <li
                  key={role.id}
                  className={
                    compact
                      ? 'flex items-start justify-between gap-2.5 py-2.5 first:pt-1 last:pb-0.5'
                      : 'flex items-start justify-between gap-4 py-3 first:pt-1 last:pb-0.5'
                  }
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-body font-medium text-primary">{displayName}</span>
                      <span className="font-mono text-[11.5px] text-secondary">@{role.slug}</span>
                      <span
                        className={`inline-flex items-center rounded-pill px-2 py-0.5 text-[11px] font-medium ${
                          isWrite
                            ? 'bg-status-ready-muted text-status-ready-foreground'
                            : 'bg-status-info-muted text-status-info-foreground'
                        }`}
                      >
                        {isWrite
                          ? compact
                            ? t('session_settings.can_edit_short')
                            : t('session_settings.can_edit_files')
                          : t('session_settings.read_only')}
                      </span>
                      {role.isBuiltin ? (
                        <span className="inline-flex items-center rounded-pill bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                          {t('common.default')}
                        </span>
                      ) : null}
                    </div>
                    {!compact ? (
                      <p className="mt-1 text-caption leading-relaxed text-secondary">
                        {displaySpecialty}
                      </p>
                    ) : null}
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-tertiary">
                      <span>{roleMeta}</span>
                      {!compact && role.writeScope && role.writeScope.length > 0 ? (
                        <span className="font-mono">{role.writeScope.join(', ')}</span>
                      ) : null}
                    </div>
                    {effectivePermissionMode === 'auto' &&
                    role.agentId === 'agy' &&
                    role.capability === 'read_only' ? (
                      <p
                        data-pact-agy-readonly-auto-notice={role.slug}
                        className="mt-1.5 flex items-start gap-1.5 rounded-control border border-status-warning/25 bg-status-warning-muted px-2.5 py-1.5 text-[11.5px] leading-snug text-status-warning-foreground"
                      >
                        <TriangleAlert
                          aria-hidden="true"
                          className="mt-0.5 size-3 shrink-0"
                          strokeWidth={1.85}
                        />
                        <span>{t('session_settings.agy_readonly_auto_row_notice')}</span>
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="h-7 rounded-control px-2.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
                      disabled={disabled}
                      onClick={() => setEditingTarget({ kind: 'edit', roleId: role.id })}
                    >
                      {t('common.edit')}
                    </button>
                    {!role.isBuiltin ? (
                      compact ? (
                        <button
                          type="button"
                          className="grid size-7 place-items-center rounded-control text-danger hover:bg-danger-muted/60 disabled:cursor-not-allowed disabled:opacity-45"
                          title={t('session_settings.remove_role_title', { slug: role.slug })}
                          aria-label={t('session_settings.remove_role_aria', { slug: role.slug })}
                          disabled={disabled}
                          onClick={() => handleDeleteRole(role.id)}
                        >
                          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="h-7 rounded-control px-2.5 text-caption font-medium text-danger hover:bg-danger-muted/60 disabled:cursor-not-allowed disabled:opacity-45"
                          disabled={disabled}
                          onClick={() => handleDeleteRole(role.id)}
                        >
                          {t('common.delete')}
                        </button>
                      )
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
