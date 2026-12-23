import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk'

import { isDeepStrictEqual } from 'node:util'

import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import {
  defaultBuiltInAdvisorRole,
  resolveConfiguredAgents,
  type AgentModelCatalog,
  type AgentModelOption,
  type AppError,
  type DefaultSessionSettings as DefaultSessionSettingsValue,
  type DefaultSessionSettingsEditorState,
  type DefaultSessionSettingsSaveInput,
  type DefaultSessionSettingsState,
  type ProjectSessionDefaultsEditorState,
  type ProjectSessionDefaultsSaveInput,
  type ProjectSessionDefaultsState,
  type RequestedAgentsInput,
  type RpcResult,
  type RuntimeAgentId,
  type RuntimeAgentReadiness,
  type RuntimePreparation as RuntimePreparationSnapshot,
  type SessionPermissionMode,
  type SessionSettingsSavePayload,
} from '@pact/contracts'
import {
  DefaultSessionSettingsRepository,
  SessionPermissionConfirmationError,
  WorkspaceArchiveConflictError,
} from '@pact/persistence'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import {
  CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS,
  runClaudeInfoProbe,
  runCodexInfoProbe,
} from '../native-info-probe'
import { OwnedProcessGroup, OwnedProcessIdentityError } from '../owned-process-group'
import {
  AgyProbeError,
  isAgyProbeSettled,
  reconcileSettledAgyProbeArtifact,
  removeDirConfirmed,
  runAgyAcpProbe,
  type AgyAcpRpcTransport,
  type UnconfirmedAgyProbeArtifact,
} from '../runtime-preparation/agy-acp-probe'
import {
  buildAgentDisabledError,
  buildUnavailableRequiredAgentError,
} from '../runtime-preparation/readiness-cache-store'
import {
  type AgyReadinessSessionHook,
  runtimeAgentDisplayName,
  RuntimePreparation,
} from '../runtime-preparation/runtime-preparation'

const ALL_RUNTIME_AGENTS: readonly RuntimeAgentId[] = ['claude', 'codex', 'agy']
const CATALOG_TIMEOUT_MS = 18_000
const AGY_CATALOG_TIMEOUT_MS = 24_000
const MAX_CODEX_MESSAGE_BYTES = 1024 * 1024
const MAX_AGY_FRAME_BYTES = 256 * 1024
const MAX_AGY_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_DISCOVERED_MODELS = 200
const MAX_DISCOVERED_CATALOG_BYTES = 256 * 1024
const OPERATION_TIMEOUT_MS = 42_000
const CLEANUP_RESERVE_MS = 4_000
const MAX_UNCONFIRMED_AGY_PROBE_DIRS = 16

interface CatalogOperation {
  readonly controller: AbortController
  readonly done: Promise<void>
}

interface InFlightCatalogRead {
  readonly key: string
  readonly subscribers: Set<string>
  readonly operation: CatalogOperation
  readonly promise: Promise<CollectedEditorState>
}

interface ScopedCatalogState {
  agentsKey: string
  generation: number
  generationController: AbortController
  subscription: { readonly read: InFlightCatalogRead; readonly token: string } | undefined
  waiters: number
}

interface CodexEffort {
  reasoningEffort: string
}

interface CodexModel {
  id: string
  displayName: string
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: CodexEffort[]
  serviceTiers?: { id: string; name: string; description: string }[]
}

interface AgyModelInfo {
  readonly modelId: string
  readonly name: string
  readonly description?: string
}

interface AgyConfigOptionValue {
  readonly value: string
  readonly name: string
  readonly description?: string
}

interface AgyConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type: string
  readonly currentValue: string
  readonly options?: readonly AgyConfigOptionValue[]
}

interface CollectedEditorState {
  readonly editorState: DefaultSessionSettingsEditorState
  readonly preparation: RuntimePreparationSnapshot
  readonly requestedAgents: readonly RuntimeAgentId[]
  readonly recommendedLeadAgentId: RuntimeAgentId
}

interface CachedEditorStateEntry {
  readonly agentsKey: string
  readonly collectedSeq: number
  readonly expiresAtMs: number
  readonly state: CollectedEditorState
  readonly isAuto?: boolean
}

interface CatalogCacheHit {
  readonly cacheKey: string
  readonly agentsKey: string
}

const CATALOG_CACHE_TTL_MS = 30_000

function normalizeRequestedAgents(agents: readonly RuntimeAgentId[]): RuntimeAgentId[] {
  const unique = new Set<RuntimeAgentId>(agents)
  return ALL_RUNTIME_AGENTS.filter((agentId) => unique.has(agentId))
}

function normalizeAgentsKey(agents: readonly RuntimeAgentId[]): string {
  return normalizeRequestedAgents(agents).join(':')
}

export class DefaultSessionSettings {
  private readonly operations = new Set<CatalogOperation>()
  private readonly activeScopeStates = new Map<string, ScopedCatalogState>()
  private readonly probes = new Set<OwnedProcessGroup>()
  private readonly unconfirmedAgyArtifacts = new Map<
    OwnedProcessGroup,
    UnconfirmedAgyProbeArtifact
  >()
  private readonly pendingArtifactCleanups = new Set<Promise<unknown>>()
  private readonly unconfirmedAgyProbeDirs = new Set<string>()
  private readonly catalogReads = new Map<string, InFlightCatalogRead>()
  private readonly completedCatalogs = new Map<string, CachedEditorStateEntry>()
  private nextCollectedSeq = 1
  private readonly projectDefaultsEpochs = new Map<string, number>()
  private nextSubscriberSeq = 1
  private disposed = false
  private disposal: Promise<void> | undefined
  private disposeFlushDeadlineAt: number | undefined

  constructor(
    private readonly runtimePreparation: RuntimePreparation,
    private readonly repository: DefaultSessionSettingsRepository,
    private readonly options: { env?: NodeJS.ProcessEnv } = {},
  ) {}

  static selectInitialLeadAgent(
    agents: readonly Pick<RuntimeAgentReadiness, 'agentId' | 'state' | 'enabled'>[],
  ): RuntimeAgentId {
    const byId = new Map(agents.map((agent) => [agent.agentId, agent]))
    return (
      ALL_RUNTIME_AGENTS.find((agentId) => {
        const agent = byId.get(agentId)
        return agent?.enabled !== false && agent?.state === 'ready'
      }) ??
      ALL_RUNTIME_AGENTS.find((agentId) => byId.get(agentId)?.enabled !== false) ??
      'claude'
    )
  }

  static selectInitialAdvisorAgent(
    agents: readonly Pick<RuntimeAgentReadiness, 'agentId' | 'state' | 'enabled'>[],
    leadAgentId: RuntimeAgentId,
  ): RuntimeAgentId {
    const byId = new Map(agents.map((agent) => [agent.agentId, agent]))
    const ready = ALL_RUNTIME_AGENTS.filter((agentId) => {
      const agent = byId.get(agentId)
      return agent?.enabled !== false && agent?.state === 'ready'
    })
    return ready.find((agentId) => agentId !== leadAgentId) ?? leadAgentId
  }

  static createInitialSettings(
    agents: readonly Pick<RuntimeAgentReadiness, 'agentId' | 'state' | 'enabled'>[],
  ): DefaultSessionSettingsValue {
    const leadAgentId = DefaultSessionSettings.selectInitialLeadAgent(agents)
    const advisorAgentId = DefaultSessionSettings.selectInitialAdvisorAgent(agents, leadAgentId)
    return {
      lead: { agentId: leadAgentId, model: null, effort: null, speed: 'native' },
      roles: [defaultBuiltInAdvisorRole(advisorAgentId)],
    }
  }

  async loadEditorState(
    workingDirectory = process.cwd(),
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return this.loadScopedEditorState(workingDirectory, workingDirectory, requestedAgents)
  }

  async loadProjectCreationEditorState(
    projectId: string,
    workingDirectory: string,
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return this.loadScopedEditorState(
      `create:${projectId}`,
      workingDirectory,
      requestedAgents,
      projectId,
    )
  }

  async loadProjectDefaultsEditorState(
    projectId: string,
    workingDirectory: string,
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<ProjectSessionDefaultsEditorState>> {
    try {
      const { editorState } = await this.collectEditorState(workingDirectory, requestedAgents, {
        scopeKey: `project-defaults:${projectId}`,
        allowCache: true,
        projectId,
      })
      const state = this.repository.readProjectDefaultsState(projectId)
      return {
        ok: true,
        value: {
          projectId,
          mode: state.mode,
          modelCatalogs: editorState.modelCatalogs,
          ...(editorState.recommendedLeadAgentId
            ? { recommendedLeadAgentId: editorState.recommendedLeadAgentId }
            : {}),
          ...(state.projectOverride ? { projectOverride: state.projectOverride } : {}),
          ...(state.appDefaults ? { appDefaults: state.appDefaults } : {}),
          ...(state.effective ? { effective: state.effective } : {}),
        },
      }
    } catch {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Project default session settings could not be loaded.',
        },
      }
    }
  }

  async loadSessionEditorState(
    sessionId: string,
    workingDirectory: string,
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return this.loadScopedEditorState(`session:${sessionId}`, workingDirectory, requestedAgents)
  }

  private async loadScopedEditorState(
    scopeKey: string,
    workingDirectory: string,
    requestedAgents?: RequestedAgentsInput,
    projectId?: string,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    try {
      const { editorState } = await this.collectEditorState(workingDirectory, requestedAgents, {
        scopeKey,
        allowCache: true,
        ...(projectId ? { projectId } : {}),
      })
      return { ok: true, value: editorState }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Default session settings could not be loaded.' },
      }
    }
  }

  currentDefaultPermissionMode(): SessionPermissionMode | undefined {
    return this.repository.read()?.settings.permissionMode
  }

  effectiveDefaultPermissionMode(projectId: string): SessionPermissionMode | undefined {
    return this.repository.readEffectivePermissionMode(projectId).permissionMode
  }

  readCustomProjectDefaultsSnapshot(
    projectId: string,
    expected?: DefaultSessionSettingsState,
  ): RpcResult<DefaultSessionSettingsState> {
    const { mode, effective } = this.repository.readProjectDefaultsState(projectId)
    if (
      mode !== 'custom' ||
      !effective?.settings ||
      (expected &&
        (effective.updatedAt !== expected.updatedAt ||
          !isDeepStrictEqual(effective.settings, expected.settings)))
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Project custom session defaults are no longer active.',
          messageKey: 'session_create.error.project_defaults_inactive',
        },
      }
    }
    return { ok: true, value: effective }
  }

  async validateProjectDefaultsForQuickCreate(
    projectId: string,
  ): Promise<RpcResult<DefaultSessionSettingsState>> {
    if (this.disposed || this.operations.size >= 4) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: this.disposed
            ? 'Settings are shutting down.'
            : 'Catalog capacity is unavailable.',
        },
      }
    }

    const controller = new AbortController()
    const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>()
    const operation = { controller, done }
    this.operations.add(operation)
    try {
      const snapshot = this.readCustomProjectDefaultsSnapshot(projectId)
      if (!snapshot.ok) return snapshot
      const { settings } = snapshot.value
      const disabledAgent = this.findDisabledAgentForSettings(settings)
      if (disabledAgent) {
        return { ok: false, error: buildAgentDisabledError(disabledAgent, 'VALIDATION') }
      }

      const deadline = Date.now() + OPERATION_TIMEOUT_MS
      await this.runtimePreparation.prepareEnvironment(controller.signal, deadline)
      const leadFailure = await this.checkLeadReadiness(
        settings.lead.agentId,
        deadline,
        controller.signal,
      )
      controller.signal.throwIfAborted()
      if (leadFailure?.kind === 'probe_error') return { ok: false, error: leadFailure.error }
      const liveDisabled = this.findDisabledAgentForSettings(settings)
      if (liveDisabled) {
        return { ok: false, error: buildAgentDisabledError(liveDisabled, 'VALIDATION') }
      }
      if (leadFailure) {
        // A confirmed readiness failure precedes any write and permits remote form fallback.
        return { ok: false, error: { ...leadFailure.error, code: 'VALIDATION' } }
      }
      return snapshot
    } catch {
      return {
        ok: false,
        error: this.disposed
          ? { code: 'RUNTIME_UNAVAILABLE', message: 'Settings are shutting down.' }
          : {
              code: 'INTERNAL',
              message: 'Project session defaults could not be validated.',
              messageKey: 'session_create.error.project_defaults_validation_failed',
            },
      }
    } finally {
      this.operations.delete(operation)
      resolveDone()
    }
  }

  private async checkLeadReadiness(
    agentId: RuntimeAgentId,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ kind: 'probe_error' | 'lead_unavailable'; error: AppError } | undefined> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('Settings are shutting down.')
    const readiness = await this.runtimePreparation.inspectReadiness(signal, [agentId], deadline)
    signal?.throwIfAborted()
    if (!readiness.ok) return { kind: 'probe_error', error: readiness.error }
    if (this.disposed) throw new Error('Settings are shutting down.')
    if (Date.now() >= deadline) throw new Error('The settings readiness deadline was reached.')
    const lead = readiness.value.agents.find((agent) => agent.agentId === agentId)
    if (lead?.enabled === false || lead?.state !== 'ready' || !lead.executablePath) {
      return { kind: 'lead_unavailable', error: buildUnavailableRequiredAgentError(agentId, lead) }
    }
    return undefined
  }

  invalidateAutoCatalogCache(): void {
    for (const [cacheKey, entry] of this.completedCatalogs) {
      if (entry.isAuto) {
        this.completedCatalogs.delete(cacheKey)
      }
    }
  }

  private async validateBeforeSave(
    settings: DefaultSessionSettingsValue,
    workingDirectory: string,
    deadlineAt: number,
    options?: { scopeKey?: string; projectId?: string; confirmedFullAccess?: boolean | undefined },
  ): Promise<RpcResult<{ validated: true }>> {
    if (settings.permissionMode === 'full' && options?.confirmedFullAccess !== true) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Full access requires explicit confirmation.' },
      }
    }
    const configuredAgents = resolveConfiguredAgents(settings)
    const { editorState, preparation } = await this.collectEditorState(
      workingDirectory,
      configuredAgents,
      {
        allowCache: false,
        deadlineAt,
        ...(options?.scopeKey ? { scopeKey: options.scopeKey } : {}),
        ...(options?.projectId ? { projectId: options.projectId } : {}),
      },
    )
    const disabledAgent = DefaultSessionSettings.findDisabledAgentInSettings(settings, preparation)
    if (disabledAgent) {
      return { ok: false, error: buildAgentDisabledError(disabledAgent, 'VALIDATION') }
    }
    const readinessCheck = RuntimePreparation.validateLeadReadiness(
      preparation,
      settings.lead.agentId,
    )
    if (!readinessCheck.ok) {
      return {
        ok: false,
        error: { code: readinessCheck.code, message: readinessCheck.message },
      }
    }
    const validationError = DefaultSessionSettings.validateSettingsSelections(
      settings,
      editorState.modelCatalogs,
    )
    if (validationError) {
      return { ok: false, error: { code: 'VALIDATION', message: validationError } }
    }
    if (this.disposed) throw new Error('Settings are shutting down.')
    if (Date.now() >= deadlineAt) {
      throw new Error('Default session settings save deadline was reached.')
    }
    const liveDisabled = this.runtimePreparation.findDisabledAgent?.(configuredAgents)
    if (liveDisabled) {
      return { ok: false, error: buildAgentDisabledError(liveDisabled, 'VALIDATION') }
    }
    return { ok: true, value: { validated: true } }
  }

  private bumpProjectDefaultsEpoch(projectId: string): number {
    const next = (this.projectDefaultsEpochs.get(projectId) ?? 0) + 1
    this.projectDefaultsEpochs.delete(projectId)
    this.projectDefaultsEpochs.set(projectId, next)
    if (this.projectDefaultsEpochs.size > 256) {
      const oldest = this.projectDefaultsEpochs.keys().next().value
      if (oldest !== undefined) this.projectDefaultsEpochs.delete(oldest)
    }
    return next
  }

  async saveProjectDefaults(
    input: ProjectSessionDefaultsSaveInput,
    workingDirectory: string,
  ): Promise<RpcResult<ProjectSessionDefaultsState>> {
    try {
      const mutationEpoch = this.bumpProjectDefaultsEpoch(input.projectId)
      const saveDeadlineAt = Date.now() + OPERATION_TIMEOUT_MS
      const validated = await this.validateBeforeSave(
        input.settings,
        workingDirectory,
        saveDeadlineAt,
        {
          scopeKey: `project-defaults:${input.projectId}`,
          projectId: input.projectId,
          confirmedFullAccess: input.confirmedFullAccess,
        },
      )
      if (!validated.ok) return validated
      if (this.projectDefaultsEpochs.get(input.projectId) !== mutationEpoch) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Project default session settings changed while validating. Reload and retry.',
          },
        }
      }

      const savedState = this.repository.saveProjectOverride(input.projectId, input.settings, {
        confirmedFullAccess: input.confirmedFullAccess,
      })
      this.invalidateAutoCatalogCache()
      return { ok: true, value: savedState }
    } catch (error) {
      if (error instanceof SessionPermissionConfirmationError) {
        return { ok: false, error: { code: 'VALIDATION', message: error.message } }
      }
      if (error instanceof WorkspaceArchiveConflictError) {
        return { ok: false, error: { code: 'CONFLICT', message: error.message } }
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Project default session settings could not be saved.',
        },
      }
    }
  }

  resetProjectDefaults(projectId: string): RpcResult<ProjectSessionDefaultsState> {
    try {
      this.bumpProjectDefaultsEpoch(projectId)
      const state = this.repository.resetProjectOverride(projectId)
      this.invalidateAutoCatalogCache()
      return { ok: true, value: state }
    } catch (error) {
      if (error instanceof WorkspaceArchiveConflictError) {
        return { ok: false, error: { code: 'CONFLICT', message: error.message } }
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Project default session settings could not be reset.',
        },
      }
    }
  }

  async saveDefaults(
    input: DefaultSessionSettingsSaveInput,
  ): Promise<RpcResult<DefaultSessionSettingsState>> {
    try {
      const saveDeadlineAt = Date.now() + OPERATION_TIMEOUT_MS
      const validated = await this.validateBeforeSave(
        input.settings,
        process.cwd(),
        saveDeadlineAt,
        { confirmedFullAccess: input.confirmedFullAccess },
      )
      if (!validated.ok) return validated

      const savedState = this.repository.save(input.settings, {
        confirmedFullAccess: input.confirmedFullAccess,
      })
      this.invalidateAutoCatalogCache()
      // Notify other open windows to reread `firstUse` / `defaultConfiguredAgents` without clearing
      // cached physical CLI Ready evidence.
      this.runtimePreparation.notifySnapshotMetadataChanged()
      return { ok: true, value: savedState }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Default session settings could not be saved.' },
      }
    }
  }

  findDisabledAgentForSettings(
    settings: DefaultSessionSettingsValue | SessionSettingsSavePayload,
    options?: {
      readonly existingRoles?: readonly { readonly id: string; readonly agentId: RuntimeAgentId }[]
    },
  ): RuntimeAgentId | undefined {
    const existingByRoleId = options?.existingRoles
      ? new Map(options.existingRoles.map((role) => [role.id, role.agentId]))
      : undefined
    const requiredAgents: RuntimeAgentId[] = [settings.lead.agentId]
    for (const role of settings.roles) {
      if (existingByRoleId && existingByRoleId.get(role.id) === role.agentId) continue
      requiredAgents.push(role.agentId)
    }
    return this.runtimePreparation.findDisabledAgent?.(requiredAgents)
  }

  private static findDisabledAgentInSettings(
    settings: DefaultSessionSettingsValue | SessionSettingsSavePayload,
    preparation: RuntimePreparationSnapshot,
    existingRoles?: readonly { readonly id: string; readonly agentId: RuntimeAgentId }[],
  ): RuntimeAgentId | undefined {
    const byId = new Map(preparation.agents.map((agent) => [agent.agentId, agent]))
    if (byId.get(settings.lead.agentId)?.enabled === false) {
      return settings.lead.agentId
    }
    const existingByRoleId = existingRoles
      ? new Map(existingRoles.map((role) => [role.id, role.agentId]))
      : undefined
    for (const role of settings.roles) {
      if (existingByRoleId && existingByRoleId.get(role.id) === role.agentId) continue
      if (byId.get(role.agentId)?.enabled === false) return role.agentId
    }
    return undefined
  }

  async validateSettings(
    settings: DefaultSessionSettingsValue | SessionSettingsSavePayload,
    workingDirectory: string,
    options?: {
      readonly allowCache?: boolean
      readonly existingRoles?: readonly { readonly id: string; readonly agentId: RuntimeAgentId }[]
    },
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    try {
      const configuredAgents = resolveConfiguredAgents(settings)
      const deadlineAt = Date.now() + OPERATION_TIMEOUT_MS
      let collected = await this.collectEditorState(
        workingDirectory,
        configuredAgents,
        options?.allowCache
          ? { allowCache: true, allowCoveringCache: true, deadlineAt }
          : { allowCache: false },
      )
      const { cacheHit } = collected
      let leadFailure = cacheHit
        ? await this.checkLeadReadiness(settings.lead.agentId, deadlineAt)
        : undefined
      if (
        cacheHit &&
        this.runtimePreparation.catalogIdentity(workingDirectory, cacheHit.agentsKey) !==
          cacheHit.cacheKey
      ) {
        // A Role's executable can change while the Lead check is pending. Refresh once.
        if (Date.now() >= deadlineAt) throw new Error('The settings catalog deadline was reached.')
        collected = await this.collectEditorState(workingDirectory, configuredAgents, {
          allowCache: false,
          deadlineAt,
        })
        if (Date.now() >= deadlineAt) throw new Error('The settings catalog deadline was reached.')
        const lead = collected.preparation.agents.find(
          (agent) => agent.agentId === settings.lead.agentId,
        )
        leadFailure =
          lead?.enabled !== false && lead?.state === 'ready' && Boolean(lead.executablePath)
            ? undefined
            : {
                kind: 'lead_unavailable',
                error: buildUnavailableRequiredAgentError(settings.lead.agentId, lead),
              }
      }
      const { editorState, preparation } = collected
      const disabledAgent = DefaultSessionSettings.findDisabledAgentInSettings(
        settings,
        preparation,
        options?.existingRoles,
      )
      if (disabledAgent) {
        return { ok: false, error: buildAgentDisabledError(disabledAgent, 'VALIDATION') }
      }
      const byId = new Map(preparation.agents.map((agent) => [agent.agentId, agent]))
      if (byId.get(settings.lead.agentId)?.state !== 'ready') {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: `${runtimeAgentDisplayName(settings.lead.agentId)} must be ready.`,
          },
        }
      }

      const validationError = DefaultSessionSettings.validateSettingsSelections(
        settings,
        editorState.modelCatalogs,
      )
      if (validationError) {
        return { ok: false, error: { code: 'VALIDATION', message: validationError } }
      }
      const liveDisabled = this.findDisabledAgentForSettings(settings, options)
      if (liveDisabled) {
        return { ok: false, error: buildAgentDisabledError(liveDisabled, 'VALIDATION') }
      }
      if (leadFailure) return { ok: false, error: leadFailure.error }
      return { ok: true, value: editorState }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Session settings could not be validated.' },
      }
    }
  }

  async loadModelCatalogs(
    requestedAgents?: RequestedAgentsInput,
  ): Promise<DefaultSessionSettingsEditorState['modelCatalogs']> {
    return (await this.collectEditorState(process.cwd(), requestedAgents, { allowCache: true }))
      .editorState.modelCatalogs
  }

  private resolveEffectiveAgentsKey(
    requestedAgents?: RequestedAgentsInput,
    projectId?: string,
  ): {
    agentsKey: string
    effectiveAgents: RuntimeAgentId[] | undefined
  } {
    if (requestedAgents && requestedAgents.length > 0) {
      const normalized = normalizeRequestedAgents(requestedAgents)
      return { agentsKey: normalizeAgentsKey(normalized), effectiveAgents: normalized }
    }
    if (projectId) {
      const resolved = this.repository.readProjectDefaultsState(projectId)
      if (resolved.effective) {
        const configured = normalizeRequestedAgents(
          resolveConfiguredAgents(resolved.effective.settings),
        )
        return {
          agentsKey: `auto:${resolved.mode}:${normalizeAgentsKey(configured)}:at:${resolved.effective.updatedAt}`,
          effectiveAgents: configured,
        }
      }
      return { agentsKey: 'auto:first-use', effectiveAgents: undefined }
    }
    const saved = this.repository.read()
    if (saved) {
      const configured = normalizeRequestedAgents(resolveConfiguredAgents(saved.settings))
      return {
        agentsKey: `auto:${normalizeAgentsKey(configured)}:at:${saved.updatedAt}`,
        effectiveAgents: configured,
      }
    }
    return { agentsKey: 'auto:first-use', effectiveAgents: undefined }
  }

  private unsubscribeScopeFromRead(scopeState: ScopedCatalogState): CatalogOperation | undefined {
    const currentSub = scopeState.subscription
    if (!currentSub) return undefined
    scopeState.subscription = undefined
    currentSub.read.subscribers.delete(currentSub.token)
    if (currentSub.read.subscribers.size === 0) {
      if (this.catalogReads.get(currentSub.read.key) === currentSub.read) {
        this.catalogReads.delete(currentSub.read.key)
      }
      currentSub.read.operation.controller.abort()
      return currentSub.read.operation
    }
    return undefined
  }

  private async collectEditorState(
    workingDirectory: string,
    requestedAgents?: RequestedAgentsInput,
    options?: {
      scopeKey?: string
      allowCache?: boolean
      allowCoveringCache?: boolean
      deadlineAt?: number
      projectId?: string
    },
  ): Promise<CollectedEditorState & { readonly cacheHit?: CatalogCacheHit }> {
    const deadline =
      options?.deadlineAt !== undefined
        ? Math.min(options.deadlineAt, Date.now() + OPERATION_TIMEOUT_MS)
        : Date.now() + OPERATION_TIMEOUT_MS
    if (this.disposed) throw new Error('Settings are shutting down.')

    const projectId = options?.projectId
    const scopeKey = options?.scopeKey ?? workingDirectory
    const { agentsKey, effectiveAgents } = this.resolveEffectiveAgentsKey(
      requestedAgents,
      projectId,
    )
    let scopeState = this.activeScopeStates.get(scopeKey)
    let expectedGeneration: number

    // Claim or supersede scopeState BEFORE awaiting prepareEnvironment or checking caches so a
    // newer selection detaches its subscription immediately (and aborts the physical probe iff
    // zero subscribers remain).
    if (!scopeState) {
      if (this.activeScopeStates.size >= 4) {
        throw new Error('Catalog capacity is unavailable.')
      }
      scopeState = {
        agentsKey,
        generation: 1,
        generationController: new AbortController(),
        subscription: undefined,
        waiters: 0,
      }
      this.activeScopeStates.set(scopeKey, scopeState)
      expectedGeneration = 1
    } else if (scopeState.agentsKey !== agentsKey) {
      scopeState.agentsKey = agentsKey
      scopeState.generation += 1
      scopeState.generationController.abort()
      scopeState.generationController = new AbortController()
      expectedGeneration = scopeState.generation
      const orphanedOperation = this.unsubscribeScopeFromRead(scopeState)
      if (orphanedOperation) {
        scopeState.waiters += 1
        try {
          await Promise.race([
            orphanedOperation.done,
            new Promise<void>((resolve) =>
              setTimeout(resolve, Math.max(0, deadline - Date.now() - CLEANUP_RESERVE_MS)),
            ),
          ])
        } finally {
          scopeState.waiters -= 1
        }
      }
      if (this.disposed) throw new Error('Settings are shutting down.')
      if (scopeState.generation !== expectedGeneration) {
        this.pruneScopeState(scopeKey, scopeState)
        const aborted = new Error('The settings selection was superseded.')
        aborted.name = 'AbortError'
        throw aborted
      }
    } else {
      expectedGeneration = scopeState.generation
    }

    try {
      await this.runtimePreparation.prepareEnvironment(undefined, deadline)
    } catch (error) {
      this.pruneScopeState(scopeKey, scopeState)
      throw error
    }
    if (this.disposed) {
      this.pruneScopeState(scopeKey, scopeState)
      throw new Error('Settings are shutting down.')
    }
    if (Date.now() >= deadline) {
      this.pruneScopeState(scopeKey, scopeState)
      throw new Error('The settings catalog deadline was reached.')
    }
    if (scopeState.generation !== expectedGeneration) {
      this.pruneScopeState(scopeKey, scopeState)
      const aborted = new Error('The settings selection was superseded.')
      aborted.name = 'AbortError'
      throw aborted
    }

    const key = this.runtimePreparation.catalogIdentity(workingDirectory, agentsKey)
    if (options?.allowCache) {
      const cached = this.readCompletedCatalogCache(
        key,
        workingDirectory,
        projectId,
        options.allowCoveringCache ? effectiveAgents : undefined,
      )
      if (cached) {
        this.pruneScopeState(scopeKey, scopeState)
        const { state, ...cacheHit } = cached
        return { ...state, cacheHit }
      }
    }

    let inFlight = this.catalogReads.get(key)
    const token = `${scopeKey}#${expectedGeneration}:${this.nextSubscriberSeq++}`

    if (inFlight) {
      inFlight.subscribers.add(token)
    } else {
      if (this.disposed || this.operations.size >= 4 || this.catalogReads.size >= 4) {
        if (this.operations.size >= 4 || this.catalogReads.size >= 4) {
          DefaultSessionSettings.recordFailure(
            'admission',
            new Error('Catalog capacity is unavailable.'),
            'capacity',
          )
        }
        this.pruneScopeState(scopeKey, scopeState)
        throw new Error('Catalog capacity is unavailable.')
      }
      const controller = new AbortController()
      let resolveDone!: () => void
      const operation: CatalogOperation = {
        controller,
        done: new Promise((resolve) => {
          resolveDone = resolve
        }),
      }
      this.operations.add(operation)
      const subscribers = new Set<string>([token])
      const promise = this.collectEditorStateOnce(
        workingDirectory,
        deadline,
        operation,
        resolveDone,
        effectiveAgents,
        projectId,
      ).then((result) => {
        if (this.runtimePreparation.catalogIdentity(workingDirectory, agentsKey) !== key) {
          throw new Error('The native model catalog configuration changed during discovery.')
        }
        this.writeCompletedCatalogCache(key, agentsKey, result, requestedAgents === undefined)
        return result
      })
      const createdRead: InFlightCatalogRead = {
        key,
        subscribers,
        operation,
        promise,
      }
      this.catalogReads.set(key, createdRead)
      const clearRead = (): void => {
        if (this.catalogReads.get(key) === createdRead) {
          this.catalogReads.delete(key)
        }
      }
      void promise.then(clearRead, clearRead)
      inFlight = createdRead
    }

    // Detach any stale subscription on the same agentsKey before attaching this generation's token.
    const staleOrphan = this.unsubscribeScopeFromRead(scopeState)
    void staleOrphan
    const generationSignal = scopeState.generationController.signal
    scopeState.subscription = { read: inFlight, token }
    scopeState.waiters += 1
    let onGenAbort: (() => void) | undefined
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const waiters: Array<Promise<CollectedEditorState>> = [
        inFlight.promise,
        new Promise<never>((_, reject) => {
          onGenAbort = () => {
            const aborted = new Error('The settings selection was superseded.')
            aborted.name = 'AbortError'
            reject(aborted)
          }
          generationSignal.addEventListener('abort', onGenAbort, { once: true })
          if (generationSignal.aborted) onGenAbort()
        }),
      ]
      if (options?.deadlineAt !== undefined) {
        const remainingMs = Math.max(0, deadline - Date.now())
        waiters.push(
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(
              () => reject(new Error('The settings catalog deadline was reached.')),
              remainingMs,
            )
          }),
        )
      }
      const shared = await Promise.race(waiters)
      if (scopeState.generation !== expectedGeneration) {
        const aborted = new Error('The settings selection was superseded.')
        aborted.name = 'AbortError'
        throw aborted
      }
      return this.rebindCollectedState(shared, projectId)
    } finally {
      clearTimeout(deadlineTimer)
      if (onGenAbort) generationSignal.removeEventListener('abort', onGenAbort)
      inFlight.subscribers.delete(token)
      if (scopeState.subscription?.token === token) {
        scopeState.subscription = undefined
      }
      if (inFlight.subscribers.size === 0 && this.catalogReads.get(key) === inFlight) {
        this.catalogReads.delete(key)
        inFlight.operation.controller.abort()
      }
      scopeState.waiters -= 1
      this.pruneScopeState(scopeKey, scopeState)
    }
  }

  private rebindCollectedState(
    source: CollectedEditorState,
    projectId?: string,
  ): CollectedEditorState {
    const {
      current: _previousCurrent,
      defaultsSource: _previousSource,
      ...restEditorState
    } = source.editorState
    if (projectId) {
      const resolved = this.repository.readProjectDefaultsState(projectId)
      const current = resolved.effective
      const defaultsSource: 'app' | 'project' = resolved.mode === 'custom' ? 'project' : 'app'
      return {
        ...source,
        editorState: {
          ...restEditorState,
          recommendedLeadAgentId: current?.settings.lead.agentId ?? source.recommendedLeadAgentId,
          ...(current ? { current, defaultsSource } : {}),
        },
      }
    }
    const current = this.repository.read()
    return {
      ...source,
      editorState: {
        ...restEditorState,
        recommendedLeadAgentId: current?.settings.lead.agentId ?? source.recommendedLeadAgentId,
        ...(current ? { current } : {}),
      },
    }
  }

  private readCompletedCatalogCache(
    key: string,
    workingDirectory: string,
    projectId?: string,
    coveringAgents?: readonly RuntimeAgentId[],
  ): (CatalogCacheHit & { readonly state: CollectedEditorState }) | undefined {
    const nowMs = Date.now()
    for (const [entryKey, entry] of this.completedCatalogs) {
      if (entry.expiresAtMs <= nowMs) this.completedCatalogs.delete(entryKey)
    }
    let hitKey = key
    let hit = this.completedCatalogs.get(key)
    if (!hit && coveringAgents?.length) {
      // LRU promotions change eviction order, not when a catalog was collected.
      for (const [entryKey, entry] of this.completedCatalogs) {
        if (
          (!hit || entry.collectedSeq > hit.collectedSeq) &&
          coveringAgents.every(
            (id) =>
              entry.state.requestedAgents.includes(id) &&
              entry.state.editorState.modelCatalogs[id]?.status === 'available',
          ) &&
          this.runtimePreparation.catalogIdentity(workingDirectory, entry.agentsKey) === entryKey
        ) {
          hitKey = entryKey
          hit = entry
        }
      }
    }
    if (!hit) return undefined
    // Promote the original entry without aliasing it or renewing its TTL.
    this.completedCatalogs.delete(hitKey)
    this.completedCatalogs.set(hitKey, hit)
    return {
      state: this.rebindCollectedState(hit.state, projectId),
      cacheKey: hitKey,
      agentsKey: hit.agentsKey,
    }
  }

  private writeCompletedCatalogCache(
    key: string,
    agentsKey: string,
    state: CollectedEditorState,
    isAuto = false,
  ): void {
    const allAvailable = state.requestedAgents.every(
      (agentId) => state.editorState.modelCatalogs[agentId]?.status === 'available',
    )
    if (!allAvailable) {
      return
    }
    this.completedCatalogs.delete(key)
    this.completedCatalogs.set(key, {
      agentsKey,
      collectedSeq: this.nextCollectedSeq++,
      expiresAtMs: Date.now() + CATALOG_CACHE_TTL_MS,
      state,
      ...(isAuto ? { isAuto: true } : {}),
    })
    while (this.completedCatalogs.size > 4) {
      const oldestKey = this.completedCatalogs.keys().next().value
      if (!oldestKey) break
      this.completedCatalogs.delete(oldestKey)
    }
  }

  private pruneScopeState(scopeKey: string, scopeState: ScopedCatalogState): void {
    if (
      scopeState.subscription === undefined &&
      scopeState.waiters === 0 &&
      this.activeScopeStates.get(scopeKey) === scopeState
    ) {
      this.activeScopeStates.delete(scopeKey)
    }
  }

  private async collectEditorStateOnce(
    workingDirectory: string,
    deadline: number,
    operation: CatalogOperation,
    resolveDone: () => void,
    requestedAgents?: readonly RuntimeAgentId[],
    projectId?: string,
  ): Promise<CollectedEditorState> {
    if (this.disposed) {
      this.operations.delete(operation)
      resolveDone()
      const error = new Error('Settings are shutting down.')
      DefaultSessionSettings.recordFailure('admission', error, 'disposed')
      throw error
    }
    const { controller } = operation
    const timeout = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()))
    let phase: DiagnosticEvent['settingsCatalogPhase'] = 'readiness'
    try {
      const savedBefore = projectId
        ? this.repository.readProjectDefaultsState(projectId).effective
        : this.repository.read()
      const knownAgents: RuntimeAgentId[] | undefined =
        requestedAgents && requestedAgents.length > 0
          ? normalizeRequestedAgents(requestedAgents)
          : savedBefore
            ? normalizeRequestedAgents(resolveConfiguredAgents(savedBefore.settings))
            : undefined
      const wantsAgyCatalog = knownAgents === undefined || knownAgents.includes('agy')
      let hookLatestNotified: AgyConfigOption[] | undefined
      let coalescedAgyCatalog: AgentModelCatalog | undefined
      let coalescedAgyTimedOut = false
      const agySessionHook: AgyReadinessSessionHook | undefined = wantsAgyCatalog
        ? {
            onNotification: (method, params) => {
              if (method !== 'session/update' || !params || typeof params !== 'object') return
              const update = Reflect.get(params, 'update')
              if (!update || typeof update !== 'object') return
              const parsedOptions = DefaultSessionSettings.parseAgyConfigOptions(
                Reflect.get(update, 'configOptions'),
              )
              if (parsedOptions) {
                hookLatestNotified = parsedOptions
              }
            },
            onReset: () => {
              hookLatestNotified = undefined
              coalescedAgyCatalog = undefined
              coalescedAgyTimedOut = false
            },
            inspectSession: async ({ sessionId, newSessionResult, transport }, cliVersion) => {
              try {
                coalescedAgyCatalog = await DefaultSessionSettings.inspectAgySessionCatalog({
                  sessionId,
                  newSessionResult,
                  transport,
                  cliVersion,
                  signal: controller.signal,
                  readLatestNotified: () => hookLatestNotified,
                  clearLatestNotified: () => {
                    hookLatestNotified = undefined
                  },
                })
              } catch (error) {
                if (controller.signal.aborted) return
                if (error instanceof AgyProbeError && error.kind === 'timeout') {
                  coalescedAgyTimedOut = true
                  return
                }
                recordDiagnostic({
                  operation: 'ipc',
                  phase: 'failed',
                  level: 'warn',
                  agentId: 'agy',
                  code: 'INTERNAL',
                  settingsCatalogPhase: 'catalogs',
                  settingsCatalogFailure: 'other',
                })
                coalescedAgyCatalog = DefaultSessionSettings.unavailableCatalog(
                  'agy',
                  'Antigravity did not provide its model list. CLI default remains available.',
                  cliVersion,
                )
              }
            },
          }
        : undefined
      // Runtime Preparation remains the single source of truth for executable selection and
      // readiness. This Module consumes that result instead of rediscovering any CLI.
      const preparation = knownAgents
        ? await this.runtimePreparation.inspectReadiness(
            controller.signal,
            knownAgents,
            deadline,
            agySessionHook ? { agySessionHook } : undefined,
          )
        : await this.runtimePreparation.inspectReadiness(controller.signal, undefined, deadline, {
            agySessionHook: agySessionHook!,
          })
      controller.signal.throwIfAborted()
      if (!preparation.ok) {
        DefaultSessionSettings.recordFailure('readiness', undefined, 'readiness_failed')
        throw new Error(preparation.error.message)
      }

      const initialLeadAgentId = DefaultSessionSettings.selectInitialLeadAgent(
        preparation.value.agents,
      )
      const effectiveAgents =
        knownAgents ??
        normalizeRequestedAgents(
          resolveConfiguredAgents(
            DefaultSessionSettings.createInitialSettings(preparation.value.agents),
          ),
        )
      const activeMembers = new Set<RuntimeAgentId>(effectiveAgents)

      const byId = new Map(preparation.value.agents.map((agent) => [agent.agentId, agent]))
      const remainingCatalogBudget = deadline - Date.now() - CLEANUP_RESERVE_MS
      if (remainingCatalogBudget <= 0) throw new Error('The settings catalog deadline was reached.')
      const catalogTimeout = Math.min(CATALOG_TIMEOUT_MS, remainingCatalogBudget)
      const agyCatalogTimeout = Math.min(AGY_CATALOG_TIMEOUT_MS, remainingCatalogBudget)
      phase = 'catalogs'

      const loadForAgent = (agentId: RuntimeAgentId): Promise<AgentModelCatalog> => {
        const agent = byId.get(agentId)
        if (!activeMembers.has(agentId)) {
          return Promise.resolve(DefaultSessionSettings.unselectedCatalog(agentId, agent))
        }
        if (agent?.enabled === false) {
          return Promise.resolve({
            ...DefaultSessionSettings.unavailableCatalog(
              agentId,
              `${runtimeAgentDisplayName(agentId)} is disabled in Settings → Agent CLIs.`,
              agent.version,
            ),
            detailCode: 'runtime.cli.error.agent_disabled',
            detailParams: { agent: runtimeAgentDisplayName(agentId) },
          })
        }
        if (agent?.state !== 'ready' || !agent.executablePath) {
          return Promise.resolve(
            DefaultSessionSettings.unavailableCatalog(
              agentId,
              `${runtimeAgentDisplayName(agentId)} must be ready before models can be loaded.`,
              agent?.version,
            ),
          )
        }
        if (agentId === 'claude') {
          return this.inspectClaudeModels(
            agent.executablePath,
            workingDirectory,
            agent.version,
            controller.signal,
            catalogTimeout,
          )
        }
        if (agentId === 'codex') {
          return this.inspectCodexModels(
            agent.executablePath,
            workingDirectory,
            agent.version,
            controller.signal,
            catalogTimeout,
          )
        }
        if (coalescedAgyCatalog !== undefined) {
          return Promise.resolve(coalescedAgyCatalog)
        }
        if (coalescedAgyTimedOut && remainingCatalogBudget <= 6_000) {
          recordDiagnostic({
            operation: 'ipc',
            phase: 'failed',
            level: 'warn',
            agentId: 'agy',
            code: 'INTERNAL',
            settingsCatalogPhase: 'catalogs',
            settingsCatalogFailure: 'catalog_deadline',
          })
          return Promise.resolve(
            DefaultSessionSettings.unavailableCatalog(
              'agy',
              'Antigravity did not provide its model list. CLI default remains available.',
              agent.version,
            ),
          )
        }
        return this.inspectAgyModels(
          agent.executablePath,
          agent.version,
          controller.signal,
          agyCatalogTimeout,
          deadline,
        )
      }

      const catalogs = await Promise.allSettled(
        ALL_RUNTIME_AGENTS.map((agentId) =>
          Promise.resolve(loadForAgent(agentId)).catch((error: unknown) => {
            DefaultSessionSettings.recordFailure('catalogs', error)
            controller.abort()
            throw error
          }),
        ),
      )
      const claudeResult = catalogs[0]!,
        codexResult = catalogs[1]!,
        agyResult = catalogs[2]!
      if (
        claudeResult.status !== 'fulfilled' ||
        codexResult.status !== 'fulfilled' ||
        agyResult.status !== 'fulfilled'
      ) {
        throw new Error('The settings catalog cleanup did not settle.')
      }

      phase = 'post_catalog'
      controller.signal.throwIfAborted()
      if (this.disposed) throw new Error('Settings are shutting down.')
      phase = 'repository_read'
      const resolvedProject = projectId
        ? this.repository.readProjectDefaultsState(projectId)
        : undefined
      const current = resolvedProject ? resolvedProject.effective : this.repository.read()
      const recommendedLeadAgentId = current?.settings.lead.agentId ?? initialLeadAgentId
      const defaultsSource: 'app' | 'project' | undefined = resolvedProject
        ? resolvedProject.mode === 'custom'
          ? 'project'
          : 'app'
        : undefined
      return {
        editorState: {
          modelCatalogs: {
            claude: claudeResult.value,
            codex: codexResult.value,
            agy: agyResult.value,
          },
          recommendedLeadAgentId,
          ...(current ? { current } : {}),
          ...(current && defaultsSource ? { defaultsSource } : {}),
        },
        preparation: preparation.value,
        requestedAgents: effectiveAgents,
        recommendedLeadAgentId: initialLeadAgentId,
      }
    } catch (error) {
      DefaultSessionSettings.recordFailure(phase, error)
      throw error
    } finally {
      clearTimeout(timeout)
      this.operations.delete(operation)
      resolveDone()
    }
  }

  /** Only fixed enums leave this boundary; native errors and their causes stay private. */
  private static recordFailure(
    phase: DiagnosticEvent['settingsCatalogPhase'],
    error: unknown,
    failure?: DiagnosticEvent['settingsCatalogFailure'],
  ): void {
    try {
      const names: Record<string, NonNullable<DiagnosticEvent['settingsCatalogFailure']>> = {
        'Catalog process capacity is unavailable.': 'capacity',
        'The owned process did not establish its owned group.': 'root_identity',
        'The owned group lost its verified process identity.': 'anchor_lost',
        'The owned group identity changed.': 'identity_changed',
        'Process group identities could not be checked.': 'os_observation',
        'Process group observation was invalid.': 'invalid_observation',
        'Process group identity was invalid.': 'invalid_observation',
        'Process group observation exceeded its limit.': 'capacity',
        'Process group ownership exceeded its identity limit.': 'capacity',
        'The owned process scope did not release before its deadline.': 'physical_cleanup_deadline',
        'Process input cleanup did not settle.': 'input_cleanup_deadline',
        'The settings catalog deadline was reached.': 'catalog_deadline',
        'Settings are shutting down.': 'disposed',
      }
      let current = error
      let identity: DiagnosticEvent['settingsCatalogIdentity']
      for (let depth = 0; !failure && depth < 8 && current instanceof Error; depth += 1) {
        if (current instanceof OwnedProcessIdentityError) identity = current.diagnostic
        const message = Object.getOwnPropertyDescriptor(current, 'message')?.value
        failure =
          current.name === 'AbortError'
            ? 'cancelled'
            : typeof message === 'string' && Object.hasOwn(names, message)
              ? names[message]
              : undefined
        current = Object.getOwnPropertyDescriptor(current, 'cause')?.value
      }
      recordDiagnostic({
        operation: 'ipc',
        phase: 'failed',
        level: 'error',
        code: 'INTERNAL',
        settingsCatalogPhase: phase,
        settingsCatalogFailure: failure ?? 'other',
        ...(failure === 'root_identity' && identity ? { settingsCatalogIdentity: identity } : {}),
      })
    } catch {
      // Optional diagnostics cannot replace the original catalog/cleanup exception.
    }
  }

  private static async awaitAllWithinDeadline(
    promises: readonly Promise<unknown>[],
    flushDeadlineAt?: number,
  ): Promise<boolean> {
    if (promises.length === 0) return true
    const allSettled = Promise.allSettled(promises).then(() => true)
    if (flushDeadlineAt === undefined) {
      return await allSettled
    }
    const remainingMs = flushDeadlineAt - Date.now()
    if (remainingMs <= 0) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        allSettled,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remainingMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  dispose(flushDeadlineAt?: number): Promise<void> {
    this.disposed = true
    this.disposeFlushDeadlineAt = flushDeadlineAt
    this.completedCatalogs.clear()
    this.disposal ??= (async () => {
      for (const operation of this.operations) operation.controller.abort()
      const gracefulDeadlineAt =
        flushDeadlineAt === undefined
          ? Date.now() + 2_000
          : Math.min(
              flushDeadlineAt,
              Date.now() + Math.max(0, Math.min(1_250, flushDeadlineAt - Date.now() - 1_250)),
            )
      await DefaultSessionSettings.awaitAllWithinDeadline(
        [...this.operations].map((operation) => operation.done),
        gracefulDeadlineAt,
      )
      const results = await Promise.allSettled([
        ...[...this.operations].map((operation) => operation.done),
        ...[...this.probes].map((probe) => probe.close(flushDeadlineAt)),
      ])
      await this.reconcileSettledAgyArtifacts()
      await this.reconcileUnconfirmedAgyProbeDirs()
      const cleanupsSettled = await DefaultSessionSettings.awaitAllWithinDeadline(
        [...this.pendingArtifactCleanups],
        flushDeadlineAt,
      )
      await this.reconcileUnconfirmedAgyProbeDirs()
      for (const probe of this.probes) {
        if (isAgyProbeSettled(probe) && !this.unconfirmedAgyArtifacts.has(probe)) {
          this.probes.delete(probe)
        }
      }
      if (
        results.some((result) => result.status === 'rejected') ||
        !cleanupsSettled ||
        this.probes.size > 0 ||
        this.unconfirmedAgyArtifacts.size > 0 ||
        this.pendingArtifactCleanups.size > 0 ||
        this.unconfirmedAgyProbeDirs.size > 0
      ) {
        throw new Error('Settings catalog processes did not finish their cleanup.')
      }
    })()
    return this.disposal
  }

  private recordUnconfirmedAgyProbeDir(dirPath: string): void {
    this.unconfirmedAgyProbeDirs.add(dirPath)
  }

  private async reconcileUnconfirmedAgyProbeDirs(): Promise<boolean> {
    const pending = [...this.unconfirmedAgyProbeDirs]
    if (pending.length === 0) return false
    await Promise.allSettled(
      pending.map(async (dirPath) => {
        if (await removeDirConfirmed(dirPath)) {
          this.unconfirmedAgyProbeDirs.delete(dirPath)
        }
      }),
    )
    return this.unconfirmedAgyProbeDirs.size >= MAX_UNCONFIRMED_AGY_PROBE_DIRS
  }

  private async reconcileSettledAgyArtifacts(): Promise<void> {
    const settledArtifacts: UnconfirmedAgyProbeArtifact[] = []
    for (const [candidate, artifact] of this.unconfirmedAgyArtifacts.entries()) {
      if (isAgyProbeSettled(candidate)) {
        this.unconfirmedAgyArtifacts.delete(candidate)
        settledArtifacts.push(artifact)
      }
    }
    await Promise.allSettled(
      settledArtifacts.map(async (artifact) => {
        const removed = await reconcileSettledAgyProbeArtifact(artifact).catch(() => false)
        if (!removed) {
          this.recordUnconfirmedAgyProbeDir(artifact.probeRoot)
        }
      }),
    )
  }

  private ownProbe(
    signal: AbortSignal,
    onCloseInput: () => void | Promise<void>,
  ): OwnedProcessGroup {
    signal.throwIfAborted()
    const cleanup = this.reconcileSettledAgyArtifacts().finally(() => {
      this.pendingArtifactCleanups.delete(cleanup)
    })
    this.pendingArtifactCleanups.add(cleanup)
    for (const candidate of this.probes) {
      if (isAgyProbeSettled(candidate)) this.probes.delete(candidate)
    }
    if (this.disposed || this.probes.size >= 8)
      throw new Error('Catalog process capacity is unavailable.')
    const probe = new OwnedProcessGroup({ signal, onCloseInput, ephemeral: true })
    this.probes.add(probe)
    return probe
  }

  private async inspectClaudeModels(
    executablePath: string,
    workingDirectory: string,
    cliVersion: string | undefined,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<AgentModelCatalog> {
    // supportedModels() still requires an SDK session. Keep its input stream idle so discovery
    // cannot submit a model prompt, then abort and close the session after the catalog resolves.
    return runClaudeInfoProbe<AgentModelCatalog>({
      executablePath,
      workingDirectory,
      signal,
      timeoutMs,
      timeoutMessage: 'Model catalog timed out.',
      queryOptions: {
        permissionMode: 'dontAsk',
        permissionPrompts: 'none',
        persistSession: false,
        settingSources: ['user'],
      },
      ownProbe: (probeSignal, onCloseInput) => this.ownProbe(probeSignal, onCloseInput),
      inspect: async (session) => {
        const models = await session.supportedModels()
        if (
          models.length > MAX_DISCOVERED_MODELS ||
          Buffer.byteLength(JSON.stringify(models)) > MAX_DISCOVERED_CATALOG_BYTES
        ) {
          throw new Error('The Claude model catalog exceeds its discovery capacity.')
        }
        return {
          agentId: 'claude',
          status: 'available',
          ...(cliVersion ? { cliVersion } : {}),
          models: models
            .filter((model) => model.value !== 'default')
            .map((model) => DefaultSessionSettings.toClaudeModelOption(model)),
          checkedAt: new Date().toISOString(),
        }
      },
      onFailure: () =>
        DefaultSessionSettings.unavailableCatalog(
          'claude',
          'Claude Code did not provide its model list. CLI default remains available.',
          cliVersion,
        ),
      onCloseError: (error) => {
        DefaultSessionSettings.recordFailure('claude_close', error)
      },
      onProbeSettled: (probe) => {
        if (probe.released) this.probes.delete(probe)
      },
    })
  }

  private async inspectCodexModels(
    executablePath: string,
    workingDirectory: string,
    cliVersion: string | undefined,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<AgentModelCatalog> {
    // App Server exposes the catalog over JSONL. Only initialize the connection and request
    // model/list; do not create a Thread or start a Turn while opening Settings.
    return runCodexInfoProbe<AgentModelCatalog>({
      executablePath,
      workingDirectory,
      signal,
      timeoutMs,
      timeoutMessage: 'Model catalog timed out.',
      maxFrameBytes: MAX_CODEX_MESSAGE_BYTES,
      maxTotalBytes: 2 * MAX_CODEX_MESSAGE_BYTES,
      initializeParams: {
        clientInfo: { name: 'pact', title: 'Pact', version: '0.0.0' },
        capabilities: {
          optOutNotificationMethods: [...CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS],
        },
      },
      ownProbe: (probeSignal, onCloseInput) => this.ownProbe(probeSignal, onCloseInput),
      inspect: async (transport) => {
        const collected: CodexModel[] = []
        const cursors = new Set<string>()
        const collectPages = async (cursor?: string): Promise<void> => {
          const result = await transport.request('model/list', {
            limit: 25,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          })
          const listed = DefaultSessionSettings.parseCodexModelListResult(result)
          if (!listed) throw new Error('Codex App Server returned an invalid model catalog.')
          collected.push(...listed)
          if (
            collected.length > MAX_DISCOVERED_MODELS ||
            Buffer.byteLength(JSON.stringify(collected)) > MAX_DISCOVERED_CATALOG_BYTES
          ) {
            throw new Error('The Codex model catalog exceeds its discovery capacity.')
          }
          const nextCursor =
            result && typeof result === 'object' ? Reflect.get(result, 'nextCursor') : undefined
          if (nextCursor === null || nextCursor === undefined) return
          if (
            typeof nextCursor !== 'string' ||
            nextCursor.length > 1024 ||
            cursors.has(nextCursor) ||
            cursors.size >= 8
          ) {
            throw new Error('The Codex model cursor is invalid.')
          }
          cursors.add(nextCursor)
          await collectPages(nextCursor)
        }
        await collectPages()
        return {
          agentId: 'codex',
          status: 'available',
          ...(cliVersion ? { cliVersion } : {}),
          models: collected.map((model) => DefaultSessionSettings.toCodexModelOption(model)),
          checkedAt: new Date().toISOString(),
        }
      },
      onFailure: () =>
        DefaultSessionSettings.unavailableCatalog(
          'codex',
          'Codex did not provide its model list. CLI default remains available.',
          cliVersion,
        ),
      onCloseError: (error) => {
        DefaultSessionSettings.recordFailure('codex_close', error)
      },
      onProbeSettled: (probe) => {
        if (probe.released) this.probes.delete(probe)
      },
    })
  }

  private async inspectAgyModels(
    executablePath: string,
    cliVersion: string | undefined,
    signal: AbortSignal,
    timeoutMs: number,
    deadline: number,
  ): Promise<AgentModelCatalog> {
    if (
      (await this.reconcileUnconfirmedAgyProbeDirs()) ||
      this.pendingArtifactCleanups.size >= MAX_UNCONFIRMED_AGY_PROBE_DIRS
    ) {
      throw new Error('Catalog process capacity is unavailable.')
    }
    let latestNotifiedConfigOptions: AgyConfigOption[] | undefined
    let closeFailedError: unknown
    const businessDeadlineAt = deadline - CLEANUP_RESERVE_MS
    const closeDeadlineAt = Math.floor(Math.max(Date.now() + 1, deadline - 500))

    try {
      return await runAgyAcpProbe<AgentModelCatalog>({
        executablePath,
        ...(this.options.env ? { env: this.options.env } : {}),
        signal,
        initializeTimeoutMs: Math.min(4_000, Math.max(0, businessDeadlineAt - Date.now())),
        timeoutMs,
        businessDeadlineAt,
        closeDeadlineAt,
        getShutdownDeadlineAt: () => this.disposeFlushDeadlineAt,
        maxFrameBytes: MAX_AGY_FRAME_BYTES,
        maxTotalBytes: MAX_AGY_TOTAL_BYTES,
        ownProbe: (probeSignal, onCloseInput) => this.ownProbe(probeSignal, onCloseInput),
        onNotification: (method, params) => {
          if (method !== 'session/update' || !params || typeof params !== 'object') return
          const update = Reflect.get(params, 'update')
          if (!update || typeof update !== 'object') return
          const parsedOptions = DefaultSessionSettings.parseAgyConfigOptions(
            Reflect.get(update, 'configOptions'),
          )
          if (parsedOptions) {
            latestNotifiedConfigOptions = parsedOptions
          }
        },
        inspectSession: async ({ sessionId, newSessionResult, transport }) =>
          DefaultSessionSettings.inspectAgySessionCatalog({
            sessionId,
            newSessionResult,
            transport,
            cliVersion,
            signal,
            readLatestNotified: () => latestNotifiedConfigOptions,
            clearLatestNotified: () => {
              latestNotifiedConfigOptions = undefined
            },
          }),
        onCloseError: (error, probe, artifact) => {
          closeFailedError = error
          if (!isAgyProbeSettled(probe)) {
            this.unconfirmedAgyArtifacts.set(probe, artifact)
          }
          DefaultSessionSettings.recordFailure('catalogs', error)
        },
        onProbeSettled: (probe) => {
          if (isAgyProbeSettled(probe)) {
            this.unconfirmedAgyArtifacts.delete(probe)
            this.probes.delete(probe)
          }
        },
        reconcileArtifact: async (artifact, options) => {
          const runCleanup = (): Promise<boolean> =>
            reconcileSettledAgyProbeArtifact(artifact)
              .catch(() => false)
              .then((removed) => {
                if (!removed) {
                  this.recordUnconfirmedAgyProbeDir(artifact.probeRoot)
                }
                return removed
              })
          if (options?.awaitFullCompletion) {
            return await runCleanup()
          }
          const task = runCleanup().finally(() => {
            this.pendingArtifactCleanups.delete(task)
          })
          this.pendingArtifactCleanups.add(task)
          const remainingForArtifact = deadline - Date.now() - 100
          if (remainingForArtifact <= 0) return false
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            return await Promise.race([
              task,
              new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(false), remainingForArtifact)
              }),
            ])
          } finally {
            clearTimeout(timer)
          }
        },
        trackSetupCleanup: (cleanup) => {
          const tracked = cleanup
            .catch(() => undefined)
            .finally(() => {
              this.pendingArtifactCleanups.delete(tracked)
            })
          this.pendingArtifactCleanups.add(tracked)
        },
      })
    } catch (error) {
      if (closeFailedError !== undefined) throw error
      if (signal.aborted && this.disposed) throw error
      if (error instanceof Error && error.message === 'Catalog process capacity is unavailable.') {
        throw error
      }
      if (!signal.aborted) {
        recordDiagnostic({
          operation: 'ipc',
          phase: 'failed',
          level: 'warn',
          agentId: 'agy',
          code: 'INTERNAL',
          settingsCatalogPhase: 'catalogs',
          settingsCatalogFailure:
            error instanceof AgyProbeError && error.kind === 'timeout'
              ? 'catalog_deadline'
              : 'other',
        })
      }
      return DefaultSessionSettings.unavailableCatalog(
        'agy',
        'Antigravity did not provide its model list. CLI default remains available.',
        cliVersion,
      )
    }
  }

  private static async inspectAgySessionCatalog(input: {
    readonly sessionId: string
    readonly newSessionResult: Record<string, unknown>
    readonly transport: AgyAcpRpcTransport
    readonly cliVersion: string | undefined
    readonly signal: AbortSignal
    readonly readLatestNotified: () => AgyConfigOption[] | undefined
    readonly clearLatestNotified: () => void
  }): Promise<AgentModelCatalog> {
    const {
      sessionId,
      newSessionResult,
      transport,
      cliVersion,
      signal,
      readLatestNotified,
      clearLatestNotified,
    } = input
    const parsedModels = DefaultSessionSettings.parseAgySessionModels(
      Reflect.get(newSessionResult, 'models'),
    )
    const initialConfigOptions = DefaultSessionSettings.parseAgyConfigOptions(
      Reflect.get(newSessionResult, 'configOptions'),
    )
    const modelConfigOption = initialConfigOptions?.find(
      (option) => option.id === 'model' || option.category === 'model',
    )
    if (!parsedModels && !modelConfigOption?.options?.length) {
      throw new Error('Antigravity ACP returned an invalid model catalog.')
    }
    if (
      parsedModels &&
      (parsedModels.availableModels.length > MAX_DISCOVERED_MODELS ||
        Buffer.byteLength(JSON.stringify(parsedModels.availableModels)) >
          MAX_DISCOVERED_CATALOG_BYTES)
    ) {
      throw new Error('The Antigravity model catalog exceeds its discovery capacity.')
    }
    if (
      modelConfigOption?.options &&
      (modelConfigOption.options.length > MAX_DISCOVERED_MODELS ||
        Buffer.byteLength(JSON.stringify(modelConfigOption.options)) > MAX_DISCOVERED_CATALOG_BYTES)
    ) {
      throw new Error('The Antigravity model catalog exceeds its discovery capacity.')
    }

    const modelConfigId = modelConfigOption?.id ?? 'model'
    let activeModelId =
      modelConfigOption && modelConfigOption.currentValue.length > 0
        ? modelConfigOption.currentValue
        : parsedModels?.currentModelId
    let activeConfigOptions: readonly AgyConfigOption[] | undefined = initialConfigOptions
    let setConfigUnsupported = false
    const resolvedOptions: AgentModelOption[] = []
    const selectableModelIds = new Set<string>()
    const configOptionValues = new Set<string>(
      (modelConfigOption?.options ?? []).map((option) => option.value),
    )

    const probeModelThoughtLevel = async (
      targetModelId: string,
      forcePreferSetModel = false,
    ): Promise<{ supportedEfforts: string[]; defaultEffort?: string }> => {
      let modelConfigOptions: readonly AgyConfigOption[] | undefined
      if (activeModelId === targetModelId && activeConfigOptions !== undefined) {
        modelConfigOptions = activeConfigOptions
      } else {
        clearLatestNotified()
        modelConfigOptions = await DefaultSessionSettings.resolveAgyModelConfigOptions({
          sessionId,
          modelId: targetModelId,
          modelConfigId,
          transport,
          signal,
          preferSetModel: setConfigUnsupported || forcePreferSetModel,
          readLatestNotified,
          onSetConfigUnsupported: () => {
            setConfigUnsupported = true
          },
        })
        if (modelConfigOptions !== undefined) {
          activeModelId = targetModelId
          activeConfigOptions = modelConfigOptions
        } else {
          activeModelId = undefined
          activeConfigOptions = undefined
        }
      }
      return DefaultSessionSettings.extractAgyThoughtLevel(modelConfigOptions)
    }

    if (modelConfigOption?.options?.length) {
      for (const option of modelConfigOption.options) {
        signal.throwIfAborted()
        selectableModelIds.add(option.value)
        // oxlint-disable-next-line no-await-in-loop -- Each selectable model sequentially inspects configOptions on the single open zero-Turn probe session.
        const effortMeta = await probeModelThoughtLevel(option.value)
        resolvedOptions.push({
          id: option.value,
          displayName: option.name,
          supportedEfforts: effortMeta.supportedEfforts,
          ...(effortMeta.defaultEffort ? { defaultEffort: effortMeta.defaultEffort } : {}),
        })
      }
    }

    const knownPreExpandedVariants = new Set<string>()
    for (const resolved of resolvedOptions) {
      for (const effort of resolved.supportedEfforts) {
        knownPreExpandedVariants.add(`${resolved.id}-${effort}`)
      }
    }

    // Pass through ALL real availableModels entries unchanged (without hiding entries via coveredVariantIds).
    for (const model of parsedModels?.availableModels ?? []) {
      signal.throwIfAborted()
      if (selectableModelIds.has(model.modelId)) {
        continue
      }
      selectableModelIds.add(model.modelId)
      if (knownPreExpandedVariants.has(model.modelId)) {
        resolvedOptions.push({
          id: model.modelId,
          displayName: model.name,
          supportedEfforts: [],
        })
        continue
      }
      // oxlint-disable-next-line no-await-in-loop -- Standalone availableModels entries sequentially inspect configOptions on the single open zero-Turn probe session.
      const effortMeta = await probeModelThoughtLevel(
        model.modelId,
        configOptionValues.size > 0 && !configOptionValues.has(model.modelId),
      )
      resolvedOptions.push({
        id: model.modelId,
        displayName: model.name,
        supportedEfforts: effortMeta.supportedEfforts,
        ...(effortMeta.defaultEffort ? { defaultEffort: effortMeta.defaultEffort } : {}),
      })
    }

    if (
      resolvedOptions.length > MAX_DISCOVERED_MODELS ||
      Buffer.byteLength(JSON.stringify(resolvedOptions)) > MAX_DISCOVERED_CATALOG_BYTES
    ) {
      throw new Error('The Antigravity model catalog exceeds its discovery capacity.')
    }
    if (resolvedOptions.length === 0) {
      throw new Error('Antigravity ACP returned an empty model catalog.')
    }

    return {
      agentId: 'agy',
      status: 'available',
      ...(cliVersion ? { cliVersion } : {}),
      models: resolvedOptions,
      checkedAt: new Date().toISOString(),
    }
  }

  private static async resolveAgyModelConfigOptions(input: {
    sessionId: string
    modelId: string
    modelConfigId: string
    transport: { request: (method: string, params: Record<string, unknown>) => Promise<unknown> }
    signal: AbortSignal
    preferSetModel: boolean
    readLatestNotified: () => AgyConfigOption[] | undefined
    onSetConfigUnsupported: () => void
  }): Promise<readonly AgyConfigOption[] | undefined> {
    if (!input.preferSetModel) {
      try {
        const reply = await input.transport.request('session/set_config_option', {
          sessionId: input.sessionId,
          configId: input.modelConfigId,
          value: input.modelId,
        })
        const fromReply =
          reply && typeof reply === 'object'
            ? DefaultSessionSettings.parseAgyConfigOptions(Reflect.get(reply, 'configOptions'))
            : undefined
        return fromReply ?? input.readLatestNotified()
      } catch (error) {
        if (input.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error
        }
        const rpcCode =
          error && typeof error === 'object' && 'rpcCode' in error ? error.rpcCode : undefined
        if (rpcCode === -32601) {
          input.onSetConfigUnsupported()
        }
        // Fall through to session/set_model on any error (e.g. standalone availableModels entry
        // rejected as an invalid configOptions.model value, or -32601 unsupported method).
      }
    }

    try {
      const reply = await input.transport.request('session/set_model', {
        sessionId: input.sessionId,
        modelId: input.modelId,
      })
      const fromReply =
        reply && typeof reply === 'object'
          ? DefaultSessionSettings.parseAgyConfigOptions(Reflect.get(reply, 'configOptions'))
          : undefined
      return fromReply ?? input.readLatestNotified()
    } catch (error) {
      if (input.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error
      }
      return undefined
    }
  }

  private static parseAgySessionModels(value: unknown):
    | {
        readonly availableModels: readonly AgyModelInfo[]
        readonly currentModelId: string | undefined
      }
    | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const rawAvailable = Reflect.get(value, 'availableModels')
    if (!Array.isArray(rawAvailable)) return undefined
    const availableModels: AgyModelInfo[] = []
    for (const entry of rawAvailable) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
      const modelId = Reflect.get(entry, 'modelId')
      const name = Reflect.get(entry, 'name')
      const description = Reflect.get(entry, 'description')
      if (typeof modelId !== 'string' || modelId.length === 0) return undefined
      if (typeof name !== 'string' || name.length === 0) return undefined
      availableModels.push({
        modelId,
        name,
        ...(typeof description === 'string' && description.length > 0 ? { description } : {}),
      })
    }
    const rawCurrent = Reflect.get(value, 'currentModelId')
    return {
      availableModels,
      currentModelId:
        typeof rawCurrent === 'string' && rawCurrent.length > 0 ? rawCurrent : undefined,
    }
  }

  private static parseAgyConfigOptions(value: unknown): AgyConfigOption[] | undefined {
    if (!Array.isArray(value)) return undefined
    const options: AgyConfigOption[] = []
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const id = Reflect.get(item, 'id')
      const name = Reflect.get(item, 'name')
      const type = Reflect.get(item, 'type')
      const currentValue = Reflect.get(item, 'currentValue')
      if (typeof id !== 'string' || id.length === 0) continue
      const category = Reflect.get(item, 'category')
      const rawValues = Reflect.get(item, 'options')
      let values: AgyConfigOptionValue[] | undefined
      if (Array.isArray(rawValues)) {
        values = []
        for (const choice of rawValues) {
          if (!choice || typeof choice !== 'object' || Array.isArray(choice)) continue
          const choiceVal = Reflect.get(choice, 'value')
          const choiceName = Reflect.get(choice, 'name')
          if (typeof choiceVal === 'string' && choiceVal.length > 0) {
            values.push({
              value: choiceVal,
              name:
                typeof choiceName === 'string' && choiceName.length > 0 ? choiceName : choiceVal,
            })
          }
        }
      }
      options.push({
        id,
        name: typeof name === 'string' ? name : id,
        ...(typeof category === 'string' ? { category } : {}),
        type: typeof type === 'string' ? type : 'select',
        currentValue: typeof currentValue === 'string' ? currentValue : '',
        ...(values ? { options: values } : {}),
      })
    }
    return options
  }

  private static extractAgyThoughtLevel(configOptions: readonly AgyConfigOption[] | undefined): {
    supportedEfforts: string[]
    defaultEffort?: string
  } {
    if (!configOptions) return { supportedEfforts: [] }
    const thoughtOption = configOptions.find(
      (option) => option.id === 'thought_level' || option.category === 'thought_level',
    )
    if (!thoughtOption || !thoughtOption.options || thoughtOption.options.length === 0) {
      return { supportedEfforts: [] }
    }
    const supportedEfforts: string[] = []
    for (const option of thoughtOption.options) {
      if (option.value.length > 0 && !supportedEfforts.includes(option.value)) {
        supportedEfforts.push(option.value)
      }
    }
    if (supportedEfforts.length === 0) return { supportedEfforts: [] }
    const defaultEffort =
      thoughtOption.currentValue.length > 0 && supportedEfforts.includes(thoughtOption.currentValue)
        ? thoughtOption.currentValue
        : undefined
    return {
      supportedEfforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    }
  }

  private static validateSettingsSelections(
    settings: DefaultSessionSettingsValue | SessionSettingsSavePayload,
    catalogs: DefaultSessionSettingsEditorState['modelCatalogs'],
  ): string | undefined {
    const leadError = DefaultSessionSettings.validateModelAndEffort(
      settings.lead.agentId,
      settings.lead.model,
      settings.lead.effort,
      catalogs[settings.lead.agentId],
      'Lead Agent',
    )
    if (leadError) return leadError
    for (const role of settings.roles) {
      const catalog = catalogs[role.agentId]
      // Offline/unready non-Lead roles preserve their saved selection and do not block saving Lead.
      if (!catalog || catalog.status !== 'available') continue
      const roleError = DefaultSessionSettings.validateModelAndEffort(
        role.agentId,
        role.model,
        role.effort,
        catalog,
        role.displayName || `@${role.slug}`,
      )
      if (roleError) return roleError
    }
    return undefined
  }

  private static validateModelAndEffort(
    agentId: RuntimeAgentId,
    modelId: string | null,
    effort: string | null,
    catalog: AgentModelCatalog | undefined,
    label: string,
  ): string | undefined {
    if (modelId === null) return undefined
    const agentName = runtimeAgentDisplayName(agentId)
    if (!catalog || catalog.status !== 'available') {
      return `${label} (${agentName}) model catalog is unavailable.`
    }
    const model = catalog.models.find((option) => option.id === modelId)
    if (!model) {
      return `${label} (${agentName}) model is unavailable.`
    }
    if (effort !== null && !model.supportedEfforts.includes(effort)) {
      return `${label} (${agentName}) effort is unavailable for this model.`
    }
    return undefined
  }

  private static unselectedCatalog(
    agentId: RuntimeAgentId,
    readiness: RuntimeAgentReadiness | undefined,
  ): AgentModelCatalog {
    const agentName = runtimeAgentDisplayName(agentId)
    const detail =
      readiness?.state === 'ready'
        ? `Select ${agentName} to load its models.`
        : `${agentName} must be ready before models can be loaded.`
    return DefaultSessionSettings.unavailableCatalog(agentId, detail, readiness?.version)
  }

  private static unavailableCatalog(
    agentId: RuntimeAgentId,
    detail: string,
    cliVersion?: string,
  ): AgentModelCatalog {
    return {
      agentId,
      status: 'unavailable',
      ...(cliVersion ? { cliVersion } : {}),
      models: [],
      detail,
      checkedAt: new Date().toISOString(),
    }
  }

  private static toClaudeModelOption(model: ModelInfo): AgentModelOption {
    return {
      id: model.value,
      ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
      displayName: model.displayName,
      supportedEfforts: model.supportedEffortLevels ?? [],
      ...(typeof model.supportsFastMode === 'boolean'
        ? { supportsFastMode: model.supportsFastMode }
        : {}),
    }
  }

  private static toCodexModelOption(model: CodexModel): AgentModelOption {
    const option: AgentModelOption = {
      id: model.id,
      displayName: model.displayName,
      supportedEfforts:
        model.supportedReasoningEfforts?.map((effort) => effort.reasoningEffort) ?? [],
    }
    if (model.defaultReasoningEffort) option.defaultEffort = model.defaultReasoningEffort
    if (Array.isArray(model.serviceTiers))
      option.supportsFastMode = model.serviceTiers.some(
        (tier) => tier.id === 'priority' && tier.name === 'Fast',
      )
    return option
  }

  private static parseCodexModelListResult(result: unknown): CodexModel[] | undefined {
    if (typeof result !== 'object' || result === null) return undefined
    const data = Reflect.get(result, 'data')
    return Array.isArray(data) && data.every((model) => DefaultSessionSettings.isCodexModel(model))
      ? data
      : undefined
  }

  private static isCodexModel(value: unknown): value is CodexModel {
    if (typeof value !== 'object' || value === null) return false
    const tiers = Reflect.get(value, 'serviceTiers')
    return (
      typeof Reflect.get(value, 'id') === 'string' &&
      typeof Reflect.get(value, 'displayName') === 'string' &&
      (tiers === undefined ||
        (Array.isArray(tiers) &&
          tiers.length <= 16 &&
          tiers.every(
            (tier) =>
              tier &&
              typeof tier === 'object' &&
              typeof Reflect.get(tier, 'id') === 'string' &&
              typeof Reflect.get(tier, 'name') === 'string' &&
              typeof Reflect.get(tier, 'description') === 'string',
          )))
    )
  }
}
