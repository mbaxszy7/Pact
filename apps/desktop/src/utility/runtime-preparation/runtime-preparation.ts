import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'

import type {
  RpcResult,
  RuntimeAgentEnabledUpdate,
  RuntimeAgentId,
  RuntimeAgentReadiness,
  RuntimeExecutablePathReset,
  RuntimeExecutablePathUpdate,
  RuntimePreparation as RuntimePreparationSnapshot,
  RuntimePreparationInvalidatedEvent,
} from '@pact/contracts'
import type { RuntimePreparationRepository } from '@pact/persistence'

import { isConfirmedHardRuntimeFailure } from '@pact/contracts'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { OwnedProcessGroup } from '../owned-process-group'
import {
  isAgyProbeSettled,
  type AgyAcpSessionContext,
  type UnconfirmedAgyProbeArtifact,
} from './agy-acp-probe'
import {
  awaitAllWithinDeadline,
  CLI_PROBE_CLEANUP_RESERVE_MS,
  MacOsShellPathGate,
  MAX_IN_FLIGHT_FS_OPS,
  MAX_UNCONFIRMED_AGY_PROBE_DIRS,
  PreSpawnBudgetExhaustedError,
  PreSpawnUnverifiableError,
  READINESS_RPC_BUDGET_MS,
  runtimeAgentDisplayName,
  RuntimeCliProbeEngine,
  waitWithAbortAndDeadline,
  type AgentProbeExecution,
  type AgySessionHookDispatch,
  type ExecutableDiscoverySource,
  type ExecutableFingerprint,
  type ReadinessDiagnosticReason,
} from './cli-probe-engine'
import {
  ALL_RUNTIME_AGENTS,
  assembleCachedReadinessSnapshot,
  BackgroundReadinessVerifier,
  buildDisabledAgentReadiness,
  buildPersistedReadyCandidate,
  buildPreSpawnCannotVerifySnapshotData,
  derivePathSource,
  enrichAgentReadiness,
  executableFingerprintsMatch,
  readEnabledAgentsMap,
  readSmallWindowsExecutableSha256,
  shouldPersistReadinessState,
  toPersistedReadinessCacheRow,
  validateDisableAgentGuardrails,
  verifyReadyCandidateOnDisk,
} from './readiness-cache-store'

export { runtimeAgentDisplayName }

const AGY_ACP_EXTENDED_BUDGET_MS = 38_000
const SELECT_EXECUTABLE_BUDGET_MS = 25_000
const MAX_CONSECUTIVE_TIMEOUTS = 2
const INVALIDATION_COALESCE_MS = 250
const READY_CACHE_MAX_ENTRIES = 3
const READY_CACHE_MAX_BYTES = 16 * 1024

const SELECTION_SUPERSEDED_ERROR = {
  ok: false as const,
  error: {
    code: 'CONFLICT' as const,
    message: 'Executable selection was superseded or timed out before saving.',
    messageKey: 'runtime.cli.error.selection_superseded',
  },
}

interface CachedReadyReadiness {
  readonly configKey: string
  readonly generation: number
  readonly readinessGeneration: number
  readonly conclusionVersion: number
  readonly selectedPath: string | undefined
  readonly discoverySource: ExecutableDiscoverySource
  readonly fingerprint: ExecutableFingerprint
  readonly readiness: RuntimeAgentReadiness
  readonly cachedAt: number
  readonly bytes: number
  consecutiveTimeouts: number
}

interface AgentProbeOutcome {
  readonly raw: RuntimeAgentReadiness
  readonly gracefulReady?: RuntimeAgentReadiness
  readonly conclusionVersion?: number
  readonly stale?: boolean
}

export interface AgyReadinessSessionHook {
  readonly onNotification?: (method: string, params: unknown) => void
  readonly onReset?: () => void
  readonly inspectSession: (
    context: AgyAcpSessionContext,
    cliVersion: string | undefined,
  ) => Promise<void>
}

interface AttachedAgySessionHook {
  readonly hook: AgyReadinessSessionHook
  readonly signal?: AbortSignal | undefined
}

interface InFlightAgentProbe {
  readonly generation: number
  readonly readinessGeneration: number
  readonly selectedPath: string | undefined
  readonly controller: AbortController
  readonly subscribers: Set<symbol>
  readonly forcedSubscribers: Set<symbol>
  closing: boolean
  agyHooksStarted: boolean
  readonly agySessionHooks: Set<AttachedAgySessionHook>
  readonly promise: Promise<AgentProbeOutcome>
  readonly settled: Promise<void>
}

export class RuntimePreparation {
  private configurationGeneration = 0
  private readonly environmentAbort = new AbortController()
  private readonly shellPathGate: MacOsShellPathGate
  private readonly backgroundVerifier: BackgroundReadinessVerifier
  private readonly agyProbes = new Set<OwnedProcessGroup>()
  private readonly unconfirmedAgyProbes = new Map<OwnedProcessGroup, UnconfirmedAgyProbeArtifact>()
  private readonly inFlightAgentProbes = new Map<RuntimeAgentId, InFlightAgentProbe>()
  private readonly closingAgentProbes = new Set<Promise<void>>()
  private readonly pendingArtifactCleanupsByProvider = new Map<
    RuntimeAgentId,
    Set<Promise<unknown>>
  >([
    ['claude', new Set()],
    ['codex', new Set()],
    ['agy', new Set()],
  ])
  private readonly unconfirmedAgyProbeDirs = new Set<string>()
  private readonly activeAgyDirCleanups = new Map<string, Promise<boolean>>()
  private disposeFlushDeadlineAt: number | undefined
  private readonly cliProbes = new Map<RuntimeAgentId, Set<OwnedProcessGroup>>([
    ['claude', new Set()],
    ['codex', new Set()],
    ['agy', new Set()],
  ])
  private readonly unconfirmedCliProbes = new Map<RuntimeAgentId, Set<OwnedProcessGroup>>([
    ['claude', new Set()],
    ['codex', new Set()],
    ['agy', new Set()],
  ])
  private readonly readyCache = new Map<RuntimeAgentId, CachedReadyReadiness>()
  private readyCacheBytes = 0
  private readonly agentReadinessGeneration = new Map<RuntimeAgentId, number>()
  private readonly agentConclusionVersion = new Map<RuntimeAgentId, number>()
  private readonly lastPublishedState = new Map<RuntimeAgentId, RuntimeAgentReadiness['state']>()
  private readonly inFlightFsOps = new Set<Promise<void>>()
  private readonly lastObservedReadiness = new Map<
    RuntimeAgentId,
    {
      readonly configKey: string
      readonly generation: number
      readonly readinessGeneration: number
      readonly conclusionVersion: number
      readonly selectedPath: string | undefined
      readonly fingerprint?: ExecutableFingerprint
      readonly readiness: RuntimeAgentReadiness
    }
  >()
  /** Bounded (<= 3 entries) confirmed `unsupported_version` evidence preserved across transient `cannot_verify` probes. */
  private readonly confirmedUnsupportedVersions = new Map<
    RuntimeAgentId,
    {
      readonly configKey: string
      readonly generation: number
      readonly readinessGeneration: number
      readonly selectedPath: string | undefined
      readonly fingerprint: ExecutableFingerprint
    }
  >()
  private readonly invalidationListeners = new Set<
    (event: RuntimePreparationInvalidatedEvent) => void
  >()
  private readonly pendingInvalidationTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly selectExecutableGenerations = new Map<RuntimeAgentId, number>()
  private lastAcpAgentInfoVersion: string | undefined
  private disposed = false
  private disposal: Promise<void> | undefined
  private readonly probeEngine: RuntimeCliProbeEngine

  constructor(
    private readonly repository: RuntimePreparationRepository,
    private readonly options: { discoverShellPath?: boolean; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.shellPathGate = new MacOsShellPathGate({
      readInheritedPath: () => process.env.PATH ?? '',
      environmentSignal: this.environmentAbort.signal,
      isDisposed: () => this.disposed,
      onRefreshStarted: () => {
        this.configurationGeneration += 1
      },
    })
    this.backgroundVerifier = new BackgroundReadinessVerifier({
      isDisposed: () => this.disposed,
      isEnabled: (agentId) => readEnabledAgentsMap(this.repository)[agentId],
      readSelectedPath: (agentId) => this.repository.readSelectedExecutablePath(agentId),
      readLiveObserved: (agentId, selectedPath) =>
        this.readCurrentLiveObserved(agentId, selectedPath),
      generationKey: (agentId) =>
        `${this.configurationGeneration}:${agentId}@${this.readinessGenerationOf(agentId)}`,
      lookupReadyCache: (agentId, selectedPath, signal, deadlineAt) =>
        this.lookupReadyCache(agentId, selectedPath, signal, deadlineAt),
      needsEnvironmentPreparation: () =>
        Boolean(
          this.options.discoverShellPath &&
          process.platform === 'darwin' &&
          !this.shellPathGate.isSettled(),
        ),
      prepareEnvironment: (signal, deadlineAt) => this.prepareEnvironment(signal, deadlineAt),
      probeAgent: (agentId, selectedPath, signal, deadlineAt) =>
        this.probeAgentCoalesced(agentId, selectedPath, signal, deadlineAt, undefined, false),
      emitInvalidated: (agentId) => this.emitInvalidated(agentId),
      budgetMs: READINESS_RPC_BUDGET_MS,
    })
    this.probeEngine = new RuntimeCliProbeEngine({
      options: this.options,
      environmentAbort: this.environmentAbort,
      agyProbes: this.agyProbes,
      unconfirmedAgyProbes: this.unconfirmedAgyProbes,
      pendingArtifactCleanupsByProvider: this.pendingArtifactCleanupsByProvider,
      unconfirmedAgyProbeDirs: this.unconfirmedAgyProbeDirs,
      activeAgyDirCleanups: this.activeAgyDirCleanups,
      cliProbes: this.cliProbes,
      unconfirmedCliProbes: this.unconfirmedCliProbes,
      inFlightFsOps: this.inFlightFsOps,
      isDisposed: () => this.disposed,
      getDisposeFlushDeadlineAt: () => this.disposeFlushDeadlineAt,
      setLastAcpAgentInfoVersion: (version) => {
        this.lastAcpAgentInfoVersion = version
      },
      effectiveEnv: () => this.effectiveEnv(),
      pruneSettledCliProbes: (provider) => this.pruneSettledCliProbes(provider),
      unconfirmedProviderProbes: (provider) => this.unconfirmedProviderProbes(provider),
      hasUnconfirmedCleanup: (agentId) => this.hasUnconfirmedCleanup(agentId),
      fingerprintExecutable: (executablePath, signal, deadlineAt) =>
        this.fingerprintExecutable(executablePath, signal, deadlineAt),
      findExecutable: (agentId, selectedPath, signal, deadlineAt) =>
        this.findExecutable(agentId, selectedPath, signal, deadlineAt),
      runTrackedFsOp: (fn, signal, deadlineAt) => this.runTrackedFsOp(fn, signal, deadlineAt),
    })
  }

  static canCompleteOnboarding(preparation: Pick<RuntimePreparationSnapshot, 'agents'>): boolean {
    return (
      preparation.agents.filter((agent) => agent.enabled !== false && agent.state === 'ready')
        .length >= 1
    )
  }

  static validateLeadReadiness(
    preparation: Pick<RuntimePreparationSnapshot, 'agents'>,
    leadAgentId: RuntimeAgentId,
  ): { ok: true } | { ok: false; code: 'VALIDATION' | 'RUNTIME_UNAVAILABLE'; message: string } {
    if (!RuntimePreparation.canCompleteOnboarding(preparation)) {
      return {
        ok: false,
        code: 'RUNTIME_UNAVAILABLE',
        message: 'At least one Agent CLI must be ready before completing setup.',
      }
    }
    const byId = new Map(preparation.agents.map((agent) => [agent.agentId, agent]))
    const lead = byId.get(leadAgentId)
    if (!lead || lead.enabled === false || lead.state !== 'ready') {
      return {
        ok: false,
        code: 'RUNTIME_UNAVAILABLE',
        message: `${runtimeAgentDisplayName(leadAgentId)} must be ready before saving.`,
      }
    }
    return { ok: true }
  }

  readLastAcpAgentVersion(): string | undefined {
    return this.lastAcpAgentInfoVersion
  }

  isAgentEnabled(agentId: RuntimeAgentId): boolean {
    return readEnabledAgentsMap(this.repository)[agentId]
  }

  findDisabledAgent(agentIds: readonly RuntimeAgentId[]): RuntimeAgentId | undefined {
    const enabledMap = readEnabledAgentsMap(this.repository)
    for (const agentId of agentIds) {
      if (!enabledMap[agentId]) return agentId
    }
    return undefined
  }

  /** Resolves the macOS login shell PATH; passes `refreshShellPath: true` to explicitly re-read it without restarting Pact. */
  async prepareEnvironment(
    signal?: AbortSignal,
    deadlineAt?: number,
    options?: { readonly refreshShellPath?: boolean },
  ): Promise<void> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('Runtime preparation is shutting down.')
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new PreSpawnBudgetExhaustedError()
    }
    if (!this.options.discoverShellPath || process.platform !== 'darwin') return
    await this.shellPathGate.prepare(signal, deadlineAt, options)
  }

  private async runTrackedFsOp<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<T> {
    while (this.inFlightFsOps.size >= MAX_IN_FLIGHT_FS_OPS) {
      // oxlint-disable-next-line no-await-in-loop -- Wait for a tracked FS slot within caller deadline.
      await waitWithAbortAndDeadline(Promise.race(this.inFlightFsOps), signal, deadlineAt)
    }
    signal?.throwIfAborted()
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new PreSpawnBudgetExhaustedError()
    }
    const op = fn()
    const slotToken: Promise<void> = op.then(
      () => undefined,
      () => undefined,
    )
    this.inFlightFsOps.add(slotToken)
    void slotToken.finally(() => {
      this.inFlightFsOps.delete(slotToken)
    })
    if (!signal && deadlineAt === undefined) {
      return await op
    }
    return await waitWithAbortAndDeadline(op, signal, deadlineAt)
  }

  dispose(flushDeadlineAt?: number): Promise<void> {
    this.disposed = true
    this.disposeFlushDeadlineAt = flushDeadlineAt
    for (const timer of this.pendingInvalidationTimers.values()) clearTimeout(timer)
    this.pendingInvalidationTimers.clear()
    this.invalidationListeners.clear()
    this.lastObservedReadiness.clear()
    this.confirmedUnsupportedVersions.clear()
    this.deleteReadyCache()
    const bgTasks = this.backgroundVerifier.abortAllAndCollectTasks()
    const flightWaiters = new Set<Promise<void>>(this.closingAgentProbes)
    for (const entry of this.inFlightAgentProbes.values()) {
      entry.closing = true
      this.closingAgentProbes.add(entry.settled)
      flightWaiters.add(entry.settled)
      entry.controller.abort()
    }
    this.environmentAbort.abort()
    // The in-flight owner retains its original absolute cleanup deadline, including on Quit.
    this.disposal ??= (async () => {
      await this.shellPathGate.waitForSettlement()
      if (bgTasks.length > 0) {
        await awaitAllWithinDeadline(bgTasks, flushDeadlineAt)
      }
      const gracefulDeadlineAt =
        flushDeadlineAt === undefined
          ? Date.now() + 2_000
          : Math.min(
              flushDeadlineAt,
              Date.now() + Math.max(0, Math.min(1_250, flushDeadlineAt - Date.now() - 1_250)),
            )
      await awaitAllWithinDeadline([...flightWaiters], gracefulDeadlineAt)
      const allCliProbes: OwnedProcessGroup[] = []
      for (const set of this.cliProbes.values()) {
        allCliProbes.push(...set)
      }
      const closeResults = await Promise.allSettled([
        ...[...this.agyProbes].map((probe) => probe.close(flushDeadlineAt)),
        ...allCliProbes.map((probe) => probe.close(flushDeadlineAt)),
      ])
      const flightsSettled = await awaitAllWithinDeadline([...flightWaiters], flushDeadlineAt)
      await this.probeEngine.reconcileUnconfirmedAgyProbes(flushDeadlineAt)
      await this.probeEngine.reconcileUnconfirmedAgyProbeDirs(flushDeadlineAt)
      const allArtifactCleanups: Array<Promise<unknown>> = []
      for (const set of this.pendingArtifactCleanupsByProvider.values()) {
        allArtifactCleanups.push(...set)
      }
      const artifactsSettled = await awaitAllWithinDeadline(allArtifactCleanups, flushDeadlineAt)
      await this.probeEngine.reconcileUnconfirmedAgyProbeDirs(flushDeadlineAt)
      const remainingArtifactCleanups = (['claude', 'codex', 'agy'] as const).some(
        (agentId) => (this.pendingArtifactCleanupsByProvider.get(agentId)?.size ?? 0) > 0,
      )
      for (const probe of this.agyProbes) {
        if (isAgyProbeSettled(probe)) this.agyProbes.delete(probe)
      }
      for (const agentId of ['claude', 'codex', 'agy'] as const) {
        this.pruneSettledCliProbes(agentId)
      }
      const hasRemainingCliProbes = (['claude', 'codex', 'agy'] as const).some(
        (agentId) =>
          (this.cliProbes.get(agentId)?.size ?? 0) > 0 ||
          (this.unconfirmedCliProbes.get(agentId)?.size ?? 0) > 0,
      )
      const shellError = this.shellPathGate.unconfirmedOwnerError()
      if (shellError) {
        throw shellError
      }
      if (
        closeResults.some((result) => result.status === 'rejected') ||
        !flightsSettled ||
        !artifactsSettled ||
        this.inFlightAgentProbes.size > 0 ||
        this.closingAgentProbes.size > 0 ||
        remainingArtifactCleanups ||
        this.unconfirmedAgyProbeDirs.size > 0 ||
        this.agyProbes.size > 0 ||
        this.unconfirmedAgyProbes.size > 0 ||
        hasRemainingCliProbes
      ) {
        throw new Error('Runtime preparation probes were not released.')
      }
    })()
    return this.disposal
  }

  private effectiveEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env
  }

  catalogIdentity(workingDirectory?: string, activePairKey?: string): string {
    const env = this.effectiveEnv()
    const enabled = readEnabledAgentsMap(this.repository)
    return createHash('sha256')
      .update(
        JSON.stringify([
          workingDirectory,
          ...(activePairKey ? [activePairKey] : []),
          this.configurationGeneration,
          this.readinessGenerationOf('claude'),
          this.readinessGenerationOf('codex'),
          this.readinessGenerationOf('agy'),
          enabled.claude,
          enabled.codex,
          enabled.agy,
          this.repository.readSelectedExecutablePath('claude'),
          this.repository.readSelectedExecutablePath('codex'),
          this.repository.readSelectedExecutablePath('agy'),
          env.PATH,
          env.LOCALAPPDATA,
          env.ANTIGRAVITY_GEMINI_DIR,
        ]),
      )
      .digest('hex')
  }

  providerConfigurationKey(agentId: RuntimeAgentId): string {
    const env = this.effectiveEnv()
    const enabled = readEnabledAgentsMap(this.repository)[agentId]
    return createHash('sha256')
      .update(
        JSON.stringify([
          agentId,
          this.configurationGeneration,
          enabled,
          this.repository.readSelectedExecutablePath(agentId),
          env.PATH,
          env.LOCALAPPDATA,
          ...(agentId === 'agy' ? [env.ANTIGRAVITY_GEMINI_DIR] : []),
        ]),
      )
      .digest('hex')
  }

  private pruneSettledCliProbes(provider: RuntimeAgentId): void {
    const unconfirmedSet = this.unconfirmedCliProbes.get(provider)
    const activeSet = this.cliProbes.get(provider)
    if (unconfirmedSet) {
      for (const probe of unconfirmedSet) {
        if (isAgyProbeSettled(probe)) {
          unconfirmedSet.delete(probe)
          activeSet?.delete(probe)
        }
      }
    }
    if (activeSet) {
      for (const probe of activeSet) {
        if (isAgyProbeSettled(probe) && !unconfirmedSet?.has(probe)) {
          activeSet.delete(probe)
        }
      }
    }
  }

  hasClosingProbe(provider: RuntimeAgentId): boolean {
    return (
      this.inFlightAgentProbes.get(provider)?.closing === true ||
      (this.pendingArtifactCleanupsByProvider.get(provider)?.size ?? 0) > 0 ||
      this.unconfirmedProviderProbes(provider).length > 0
    )
  }

  unconfirmedProviderProbes(provider: RuntimeAgentId): readonly OwnedProcessGroup[] {
    this.pruneSettledCliProbes(provider)
    const unresolved: OwnedProcessGroup[] = [...(this.unconfirmedCliProbes.get(provider) ?? [])]
    if (provider === 'agy') {
      for (const probe of this.unconfirmedAgyProbes.keys()) {
        if (!isAgyProbeSettled(probe)) {
          unresolved.push(probe)
        }
      }
    }
    return unresolved
  }

  async findRecoveryExecutable(
    agentId: RuntimeAgentId,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!readEnabledAgentsMap(this.repository)[agentId]) return undefined
    await this.prepareEnvironment(signal)
    signal.throwIfAborted()
    if (!readEnabledAgentsMap(this.repository)[agentId]) return undefined
    const selected = this.repository.readSelectedExecutablePath(agentId)
    // A read-only history check needs an executable, not auth/version subprocesses.
    const executable =
      selected && (await this.probeEngine.isExecutable(selected))
        ? selected
        : ((agentId === 'claude'
            ? await this.probeEngine.findWindowsDesktopClaude(signal)
            : undefined) ??
          (await (async () => {
            const pathHit = await this.probeEngine.findOnInheritedPathPrioritized(agentId, {
              signal,
            })
            return pathHit.kind === 'found' ? pathHit.executablePath : undefined
          })()))
    signal.throwIfAborted()
    return readEnabledAgentsMap(this.repository)[agentId] ? executable : undefined
  }

  subscribeInvalidated(listener: (event: RuntimePreparationInvalidatedEvent) => void): () => void {
    this.invalidationListeners.add(listener)
    return () => {
      this.invalidationListeners.delete(listener)
    }
  }

  private emitInvalidated(agentId?: RuntimeAgentId): void {
    if (this.disposed || this.invalidationListeners.size === 0) return
    const key = agentId ?? 'all'
    if (this.pendingInvalidationTimers.has(key)) return
    const timer = setTimeout(() => {
      this.pendingInvalidationTimers.delete(key)
      if (this.disposed) return
      const payload: RuntimePreparationInvalidatedEvent = agentId ? { agentId } : {}
      for (const listener of this.invalidationListeners) {
        try {
          listener(payload)
        } catch {
          // Listener errors must never disrupt readiness cache management.
        }
      }
    }, INVALIDATION_COALESCE_MS)
    this.pendingInvalidationTimers.set(key, timer)
  }

  private readinessGenerationOf(agentId: RuntimeAgentId): number {
    return this.agentReadinessGeneration.get(agentId) ?? 0
  }

  private conclusionVersionOf(agentId: RuntimeAgentId): number {
    return this.agentConclusionVersion.get(agentId) ?? 0
  }

  private bumpConclusionVersion(agentId: RuntimeAgentId): number {
    const next = this.conclusionVersionOf(agentId) + 1
    this.agentConclusionVersion.set(agentId, next)
    return next
  }

  private bumpReadinessGeneration(agentId?: RuntimeAgentId): void {
    const targets: readonly RuntimeAgentId[] = agentId ? [agentId] : ['claude', 'codex', 'agy']
    for (const id of targets) {
      this.agentReadinessGeneration.set(id, this.readinessGenerationOf(id) + 1)
      this.bumpConclusionVersion(id)
    }
  }

  /**
   * Notifies subscribed windows to reread snapshot metadata (e.g. `firstUse` or
   * `defaultConfiguredAgents` committed by `DefaultSessionSettings.saveDefaults`) WITHOUT
   * invalidating cached physical CLI readiness evidence.
   */
  notifySnapshotMetadataChanged(agentId?: RuntimeAgentId): void {
    this.emitInvalidated(agentId)
  }

  invalidateAgentReadiness(agentId?: RuntimeAgentId): void {
    this.bumpReadinessGeneration(agentId)
    this.deleteReadyCache(agentId)
    this.repository.clearCachedReadiness?.(agentId)
    if (agentId) {
      this.lastObservedReadiness.delete(agentId)
      this.confirmedUnsupportedVersions.delete(agentId)
      this.backgroundVerifier.clearAgent(agentId)
      if (this.lastPublishedState.get(agentId) === 'ready') {
        this.lastPublishedState.set(agentId, 'cannot_verify')
      }
    } else {
      this.lastObservedReadiness.clear()
      this.confirmedUnsupportedVersions.clear()
      this.backgroundVerifier.clearAgent()
      for (const [id, state] of this.lastPublishedState.entries()) {
        if (state === 'ready') {
          this.lastPublishedState.set(id, 'cannot_verify')
        }
      }
    }
    this.emitInvalidated(agentId)
  }

  private async reconcileAgyCleanupIfNeeded(
    agentId: RuntimeAgentId,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<void> {
    if (
      agentId === 'agy' &&
      (this.unconfirmedAgyProbes.size > 0 || this.unconfirmedAgyProbeDirs.size > 0)
    ) {
      const work = Promise.all([
        this.probeEngine.reconcileUnconfirmedAgyProbes(),
        this.probeEngine.reconcileUnconfirmedAgyProbeDirs(),
      ])
      if (!signal && deadlineAt === undefined) {
        await work
        return
      }
      try {
        await waitWithAbortAndDeadline(work, signal, deadlineAt)
      } catch (error) {
        if (error instanceof PreSpawnBudgetExhaustedError) return
        throw error
      }
    }
  }

  /**
   * Resolves a provider executable for ProviderUsage without triggering `--version` / auth
   * readiness subprocesses or mutating `readyCache`, while preserving PATH initialization,
   * unconfirmed-cleanup gating, generation fencing, and full platform lookup (including Windows `where.exe`).
   */
  async resolveExecutableForUsage(
    provider: RuntimeAgentId,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<
    | {
        readonly ok: true
        readonly configKey?: string
        readonly executablePath?: string
        readonly blockedByCleanup?: boolean
        readonly unsupportedVersion?: boolean
      }
    | { readonly ok: false; readonly reason: 'config_superseded' }
    | { readonly ok: false; readonly reason?: 'resolution_failed'; readonly configKey?: string }
  > {
    const effectiveDeadlineAt = deadlineAt ?? Date.now() + READINESS_RPC_BUDGET_MS
    let lockedConfigKey = this.providerConfigurationKey(provider)
    if (!readEnabledAgentsMap(this.repository)[provider]) {
      return { ok: true, configKey: lockedConfigKey }
    }
    try {
      await this.prepareEnvironment(signal, effectiveDeadlineAt)
      signal?.throwIfAborted()
      await this.reconcileAgyCleanupIfNeeded(provider, signal, effectiveDeadlineAt)
      signal?.throwIfAborted()
      const startGeneration = this.configurationGeneration
      lockedConfigKey = this.providerConfigurationKey(provider)
      if (!readEnabledAgentsMap(this.repository)[provider]) {
        return { ok: true, configKey: lockedConfigKey }
      }
      if (this.isUsageBlockedByCleanup(provider)) {
        return { ok: true, configKey: lockedConfigKey, blockedByCleanup: true }
      }
      const selectedPath = this.repository.readSelectedExecutablePath(provider)
      const isSuperseded = (): boolean =>
        this.configurationGeneration !== startGeneration ||
        this.providerConfigurationKey(provider) !== lockedConfigKey
      const cached = await this.lookupReadyCache(
        provider,
        selectedPath,
        signal,
        effectiveDeadlineAt,
      )
      if (isSuperseded()) {
        return { ok: false, reason: 'config_superseded' }
      }
      if (cached?.readiness.executablePath) {
        return {
          ok: true,
          configKey: lockedConfigKey,
          executablePath: cached.readiness.executablePath,
        }
      }
      const executablePath = await this.findExecutable(
        provider,
        selectedPath,
        signal,
        effectiveDeadlineAt,
      )
      signal?.throwIfAborted()
      if (isSuperseded()) {
        return { ok: false, reason: 'config_superseded' }
      }
      if (!executablePath) return { ok: true, configKey: lockedConfigKey }
      const unsupportedEvidence = this.confirmedUnsupportedVersions.get(provider)
      if (
        unsupportedEvidence &&
        unsupportedEvidence.generation === startGeneration &&
        unsupportedEvidence.readinessGeneration === this.readinessGenerationOf(provider) &&
        unsupportedEvidence.selectedPath === selectedPath &&
        unsupportedEvidence.configKey === lockedConfigKey
      ) {
        const currentFp = await this.fingerprintExecutable(
          executablePath,
          signal,
          effectiveDeadlineAt,
        )
        signal?.throwIfAborted()
        if (isSuperseded()) {
          return { ok: false, reason: 'config_superseded' }
        }
        if (
          currentFp &&
          RuntimePreparation.fingerprintsMatch(unsupportedEvidence.fingerprint, currentFp)
        ) {
          return { ok: true, configKey: lockedConfigKey, executablePath, unsupportedVersion: true }
        }
      }
      return { ok: true, configKey: lockedConfigKey, executablePath }
    } catch (error) {
      if (signal?.aborted) throw error
      if (this.isUsageBlockedByCleanup(provider)) {
        return { ok: true, configKey: lockedConfigKey, blockedByCleanup: true }
      }
      if (this.providerConfigurationKey(provider) !== lockedConfigKey) {
        return { ok: false, reason: 'config_superseded' }
      }
      return { ok: false, reason: 'resolution_failed', configKey: lockedConfigKey }
    }
  }

  private deleteReadyCache(agentId?: RuntimeAgentId): void {
    if (agentId !== undefined) {
      const existing = this.readyCache.get(agentId)
      if (!existing) return
      this.readyCacheBytes = Math.max(0, this.readyCacheBytes - existing.bytes)
      this.readyCache.delete(agentId)
      return
    }
    this.readyCache.clear()
    this.readyCacheBytes = 0
  }

  private revokeReadyCacheEvidence(
    agentId: RuntimeAgentId,
    expectedEntry: CachedReadyReadiness,
  ): void {
    if (this.readyCache.get(agentId) !== expectedEntry) return
    this.deleteReadyCache(agentId)
    const persisted = this.repository.readCachedReadiness?.()?.[agentId]
    if (!persisted || persisted.executablePath === expectedEntry.fingerprint.executablePath) {
      this.repository.clearCachedReadiness?.(agentId)
    }
    const observed = this.lastObservedReadiness.get(agentId)
    if (observed?.readiness.state === 'ready') {
      this.lastObservedReadiness.delete(agentId)
    }
    this.bumpConclusionVersion(agentId)
    if (this.lastPublishedState.get(agentId) === 'ready') {
      this.lastPublishedState.set(agentId, 'cannot_verify')
    }
    this.emitInvalidated(agentId)
  }

  private hasUnconfirmedCleanup(agentId: RuntimeAgentId): boolean {
    return (
      this.unconfirmedProviderProbes(agentId).length > 0 ||
      (agentId === 'agy' &&
        (this.unconfirmedAgyProbes.size > 0 ||
          this.unconfirmedAgyProbeDirs.size > 0 ||
          (this.pendingArtifactCleanupsByProvider.get('agy')?.size ?? 0) > 0))
    )
  }

  private isUsageBlockedByCleanup(agentId: RuntimeAgentId): boolean {
    return (
      this.unconfirmedProviderProbes(agentId).length > 0 ||
      (agentId === 'agy' &&
        (this.unconfirmedAgyProbes.size > 0 ||
          this.unconfirmedAgyProbeDirs.size +
            (this.pendingArtifactCleanupsByProvider.get('agy')?.size ?? 0) >=
            MAX_UNCONFIRMED_AGY_PROBE_DIRS))
    )
  }

  private async fingerprintExecutable(
    executablePath: string,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<ExecutableFingerprint | undefined> {
    if (!(await this.probeEngine.isExecutable(executablePath, signal, deadlineAt))) return undefined
    try {
      const info = await this.runTrackedFsOp(() => stat(executablePath), signal, deadlineAt)
      if (!info.isFile()) return undefined
      const hashed = await this.runTrackedFsOp(
        () => readSmallWindowsExecutableSha256(executablePath, info, signal, deadlineAt),
        signal,
        deadlineAt,
      )
      if (hashed.kind === 'changed') return undefined
      return {
        executablePath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: hashed.kind === 'hashed' ? hashed.ctimeMs : info.ctimeMs,
        ino: info.ino,
        ...(hashed.kind === 'hashed' ? { contentSha256: hashed.sha256 } : {}),
      }
    } catch (error) {
      if (signal?.aborted || error instanceof PreSpawnBudgetExhaustedError) throw error
      return undefined
    }
  }

  private static fingerprintsMatch(
    left: ExecutableFingerprint,
    right: ExecutableFingerprint,
  ): boolean {
    return executableFingerprintsMatch(left, right)
  }

  private storeReadyCache(
    agentId: RuntimeAgentId,
    configKey: string,
    generation: number,
    readinessGeneration: number,
    conclusionVersion: number,
    selectedPath: string | undefined,
    discoverySource: ExecutableDiscoverySource,
    fingerprint: ExecutableFingerprint,
    readiness: RuntimeAgentReadiness,
  ): void {
    this.deleteReadyCache(agentId)
    const now = Date.now()
    const bytes =
      Buffer.byteLength(JSON.stringify(readiness), 'utf8') +
      Buffer.byteLength(fingerprint.executablePath, 'utf8') +
      Buffer.byteLength(configKey, 'utf8')
    if (bytes > READY_CACHE_MAX_BYTES) return
    while (
      this.readyCache.size >= READY_CACHE_MAX_ENTRIES ||
      this.readyCacheBytes + bytes > READY_CACHE_MAX_BYTES
    ) {
      const oldestKey = this.readyCache.keys().next().value
      if (!oldestKey) break
      this.deleteReadyCache(oldestKey)
    }
    if (
      this.readyCache.size >= READY_CACHE_MAX_ENTRIES ||
      this.readyCacheBytes + bytes > READY_CACHE_MAX_BYTES
    ) {
      return
    }
    this.readyCache.set(agentId, {
      configKey,
      generation,
      readinessGeneration,
      conclusionVersion,
      selectedPath,
      discoverySource,
      fingerprint,
      readiness,
      cachedAt: now,
      bytes,
      consecutiveTimeouts: 0,
    })
    this.readyCacheBytes += bytes
  }

  private async lookupReadyCache(
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<
    { readonly readiness: RuntimeAgentReadiness; readonly conclusionVersion: number } | undefined
  > {
    const configKey = this.providerConfigurationKey(agentId)
    const startGeneration = this.configurationGeneration
    const startReadinessGeneration = this.readinessGenerationOf(agentId)
    const startConclusionVersion = this.conclusionVersionOf(agentId)
    const inMemory = this.readyCache.get(agentId)
    const validInMemory =
      inMemory &&
      inMemory.generation === startGeneration &&
      inMemory.readinessGeneration === startReadinessGeneration &&
      inMemory.conclusionVersion === startConclusionVersion &&
      inMemory.selectedPath === selectedPath &&
      inMemory.configKey === configKey
        ? inMemory
        : undefined
    const persisted =
      !validInMemory &&
      this.repository.hasCompletedFirstUseSetup() &&
      readEnabledAgentsMap(this.repository)[agentId] &&
      this.readCurrentLiveObserved(agentId, selectedPath) === undefined
        ? buildPersistedReadyCandidate(
            agentId,
            selectedPath,
            this.repository.readCachedReadiness?.()?.[agentId],
          )
        : undefined
    const candidate = validInMemory ?? persisted
    if (!candidate) return undefined
    const diskCheck = await verifyReadyCandidateOnDisk({
      agentId,
      selectedPath,
      candidate,
      signal,
      deadlineAt,
      isExecutable: (path, s, d) => this.probeEngine.isExecutable(path, s, d),
      checkWindowsDesktopClaudePrioritized: (s, d) =>
        this.probeEngine.checkWindowsDesktopClaudePrioritized(s, d),
      findOnInheritedPathPrioritized: (id, opts) =>
        this.probeEngine.findOnInheritedPathPrioritized(id, opts),
      fingerprintExecutable: (path, s, d) => this.fingerprintExecutable(path, s, d),
    })
    if (this.disposed) {
      throw new Error('Runtime preparation is shutting down.')
    }
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new PreSpawnBudgetExhaustedError()
    }
    if (
      startGeneration !== this.configurationGeneration ||
      startReadinessGeneration !== this.readinessGenerationOf(agentId) ||
      this.providerConfigurationKey(agentId) !== configKey
    ) {
      return undefined
    }
    if (
      !diskCheck.ok ||
      !RuntimePreparation.fingerprintsMatch(candidate.fingerprint, diskCheck.currentFingerprint)
    ) {
      if (startConclusionVersion !== this.conclusionVersionOf(agentId)) return undefined
      if (validInMemory) {
        if (this.readyCache.get(agentId) !== validInMemory) return undefined
        this.revokeReadyCacheEvidence(agentId, validInMemory)
      } else {
        this.bumpConclusionVersion(agentId)
        this.repository.clearCachedReadiness?.(agentId)
      }
      return undefined
    }
    if (this.inFlightAgentProbes.has(agentId) || this.hasUnconfirmedCleanup(agentId)) {
      return undefined
    }
    if (validInMemory) {
      if (
        this.readyCache.get(agentId) !== validInMemory ||
        startConclusionVersion !== this.conclusionVersionOf(agentId)
      ) {
        return undefined
      }
      this.readyCache.delete(agentId)
      this.readyCache.set(agentId, validInMemory)
      return {
        readiness: enrichAgentReadiness(validInMemory.readiness, {
          enabled: true,
          selectedPath,
          stale: false,
        }),
        conclusionVersion: validInMemory.conclusionVersion,
      }
    }
    // If a concurrent reader just promoted the identical persisted fingerprint under the same
    // live generation/configKey while our fs.stat was in flight, reuse that promoted entry cleanly.
    const promotedSibling = this.readyCache.get(agentId)
    if (
      promotedSibling &&
      promotedSibling.generation === startGeneration &&
      promotedSibling.readinessGeneration === startReadinessGeneration &&
      promotedSibling.selectedPath === selectedPath &&
      promotedSibling.configKey === configKey &&
      RuntimePreparation.fingerprintsMatch(
        promotedSibling.fingerprint,
        diskCheck.currentFingerprint,
      )
    ) {
      return {
        readiness: enrichAgentReadiness(promotedSibling.readiness, {
          enabled: true,
          selectedPath,
          stale: false,
        }),
        conclusionVersion: promotedSibling.conclusionVersion,
      }
    }
    if (startConclusionVersion !== this.conclusionVersionOf(agentId)) {
      return undefined
    }
    const conclusionVersion = this.bumpConclusionVersion(agentId)
    this.storeReadyCache(
      agentId,
      configKey,
      startGeneration,
      startReadinessGeneration,
      conclusionVersion,
      selectedPath,
      candidate.discoverySource,
      candidate.fingerprint,
      candidate.readiness,
    )
    this.lastObservedReadiness.set(agentId, {
      configKey,
      generation: startGeneration,
      readinessGeneration: startReadinessGeneration,
      conclusionVersion,
      selectedPath,
      fingerprint: candidate.fingerprint,
      readiness: candidate.readiness,
    })
    this.lastPublishedState.set(agentId, 'ready')
    return { readiness: { ...candidate.readiness }, conclusionVersion }
  }

  private recordReadinessProbeDiagnostic(
    agent: RuntimeAgentReadiness,
    input: {
      readonly phase: 'ready' | 'blocked'
      readonly level: 'info' | 'warn'
      readonly durationMs: number
      readonly reason?: ReadinessDiagnosticReason | undefined
      readonly exitCode?: number | null | undefined
    },
  ): void {
    const cliVersion = agent.version?.match(/\b\d{1,5}\.\d{1,5}\.\d{1,5}\b/u)?.[0]
    recordDiagnostic({
      operation: 'readiness',
      phase: input.phase,
      level: input.level,
      agentId: agent.agentId,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      ...(cliVersion ? { cliVersion } : {}),
      ...(input.reason ? { readinessReason: input.reason } : {}),
      ...(typeof input.exitCode === 'number' ? { exitCode: input.exitCode } : {}),
    })
  }

  private async evaluateFlightOutcome(
    agentId: RuntimeAgentId,
    createdGeneration: number,
    createdReadinessGeneration: number,
    createdSelectedPath: string | undefined,
    createdConfigKey: string,
    startedWithAgyHook: boolean,
    controller: AbortController,
    flightDeadlineAt: number,
    isForced: () => boolean,
    execution: AgentProbeExecution,
  ): Promise<AgentProbeOutcome> {
    const raw = enrichAgentReadiness(execution.raw, {
      enabled: true,
      selectedPath: createdSelectedPath,
      stale: false,
    })
    const { reason, durationMs, exitCode, discoverySource, preFingerprint } = execution
    const isStillCurrent = (): boolean =>
      !this.disposed &&
      !controller.signal.aborted &&
      createdGeneration === this.configurationGeneration &&
      createdReadinessGeneration === this.readinessGenerationOf(agentId) &&
      this.providerConfigurationKey(agentId) === createdConfigKey

    const staleOutcome = (detailCode: string): AgentProbeOutcome => ({
      raw: {
        agentId: raw.agentId,
        state: 'cannot_verify',
        enabled: true,
        pathSource: derivePathSource(createdSelectedPath),
        detailCode,
        checkedAt: new Date().toISOString(),
      },
      stale: true,
    })

    if (!isStillCurrent()) {
      return staleOutcome('runtime.cli.detail.state_changed')
    }

    const commitPublished = (
      readinessInput: RuntimeAgentReadiness,
      fingerprint?: ExecutableFingerprint,
      options?: { readonly preserveConclusionVersion?: boolean },
    ): number => {
      const readiness = enrichAgentReadiness(readinessInput, {
        enabled: true,
        selectedPath: createdSelectedPath,
        stale: false,
      })
      const prevPublished = this.lastPublishedState.get(agentId)
      const conclusionVersion = options?.preserveConclusionVersion
        ? this.conclusionVersionOf(agentId)
        : this.bumpConclusionVersion(agentId)
      this.lastObservedReadiness.set(agentId, {
        configKey: createdConfigKey,
        generation: createdGeneration,
        readinessGeneration: createdReadinessGeneration,
        conclusionVersion,
        selectedPath: createdSelectedPath,
        ...(fingerprint ? { fingerprint } : {}),
        readiness,
      })
      if (shouldPersistReadinessState(readiness.state)) {
        this.repository.writeCachedReadiness?.(
          toPersistedReadinessCacheRow(readiness, fingerprint, discoverySource),
        )
      }
      if (readiness.state === 'unsupported_version' && fingerprint) {
        this.confirmedUnsupportedVersions.set(agentId, {
          configKey: createdConfigKey,
          generation: createdGeneration,
          readinessGeneration: createdReadinessGeneration,
          selectedPath: createdSelectedPath,
          fingerprint,
        })
      } else if (readiness.state !== 'cannot_verify') {
        this.confirmedUnsupportedVersions.delete(agentId)
      }
      const { wasChecking, signatureChanged } = this.backgroundVerifier.recordCommittedVerdict(
        agentId,
        readiness,
      )
      this.lastPublishedState.set(agentId, readiness.state)
      const isFirstUse = !this.repository.hasCompletedFirstUseSetup()
      if (
        isFirstUse ||
        wasChecking ||
        signatureChanged ||
        (prevPublished !== undefined && prevPublished !== readiness.state)
      ) {
        this.emitInvalidated(agentId)
      }
      return conclusionVersion
    }

    if (raw.state === 'ready' && raw.executablePath) {
      let postFingerprint: ExecutableFingerprint | undefined
      try {
        postFingerprint = await this.fingerprintExecutable(
          raw.executablePath,
          controller.signal,
          flightDeadlineAt,
        )
      } catch (error) {
        if (error instanceof PreSpawnBudgetExhaustedError) {
          return staleOutcome('runtime.cli.detail.budget_exhausted')
        }
        throw error
      }
      if (!isStillCurrent()) {
        return staleOutcome('runtime.cli.detail.state_changed')
      }
      // Guard against executable swap mid-probe: pre-probe and post-probe fingerprints must match.
      const identityConsistent = Boolean(
        preFingerprint &&
        postFingerprint &&
        RuntimePreparation.fingerprintsMatch(preFingerprint, postFingerprint),
      )
      if (!identityConsistent) {
        const existingReady = this.readyCache.get(agentId)
        this.repository.clearCachedReadiness?.(agentId)
        if (existingReady) {
          this.revokeReadyCacheEvidence(agentId, existingReady)
        } else {
          const observed = this.lastObservedReadiness.get(agentId)
          if (observed?.readiness.state === 'ready') {
            this.lastObservedReadiness.delete(agentId)
          }
          this.bumpConclusionVersion(agentId)
          if (this.lastPublishedState.get(agentId) === 'ready') {
            this.lastPublishedState.set(agentId, 'cannot_verify')
          }
          this.emitInvalidated(agentId)
        }
        return staleOutcome('runtime.cli.detail.state_changed')
      }
      if (this.hasUnconfirmedCleanup(agentId)) {
        // Do not cache ready while cleanup is unconfirmed, but return the current verified probe result.
        this.deleteReadyCache(agentId)
        const conclusionVersion = commitPublished(raw, postFingerprint)
        this.recordReadinessProbeDiagnostic(raw, { phase: 'ready', level: 'info', durationMs })
        return { raw, conclusionVersion }
      }
      const conclusionVersion = commitPublished(raw, postFingerprint)
      if (!startedWithAgyHook) {
        this.storeReadyCache(
          agentId,
          createdConfigKey,
          createdGeneration,
          createdReadinessGeneration,
          conclusionVersion,
          createdSelectedPath,
          discoverySource ?? 'discovered',
          postFingerprint!,
          raw,
        )
      } else {
        const existingReady = this.readyCache.get(agentId)
        if (
          existingReady &&
          existingReady.configKey === createdConfigKey &&
          existingReady.generation === createdGeneration &&
          existingReady.readinessGeneration === createdReadinessGeneration &&
          existingReady.selectedPath === createdSelectedPath &&
          RuntimePreparation.fingerprintsMatch(existingReady.fingerprint, postFingerprint!)
        ) {
          this.storeReadyCache(
            agentId,
            createdConfigKey,
            createdGeneration,
            createdReadinessGeneration,
            conclusionVersion,
            createdSelectedPath,
            existingReady.discoverySource,
            postFingerprint!,
            raw,
          )
        }
      }
      this.recordReadinessProbeDiagnostic(raw, { phase: 'ready', level: 'info', durationMs })
      return { raw, conclusionVersion }
    }

    const isRealTimeout = reason === 'version_timeout' || reason === 'auth_timeout'
    if (
      raw.state === 'cannot_verify' &&
      isRealTimeout &&
      this.repository.hasCompletedFirstUseSetup() &&
      !this.hasUnconfirmedCleanup(agentId)
    ) {
      const prior = this.readyCache.get(agentId)
      if (
        prior &&
        prior.configKey === createdConfigKey &&
        prior.generation === createdGeneration &&
        prior.readinessGeneration === createdReadinessGeneration &&
        prior.selectedPath === createdSelectedPath &&
        preFingerprint &&
        RuntimePreparation.fingerprintsMatch(prior.fingerprint, preFingerprint)
      ) {
        let currentFingerprint: ExecutableFingerprint | undefined
        try {
          currentFingerprint = await this.fingerprintExecutable(
            prior.fingerprint.executablePath,
            controller.signal,
            flightDeadlineAt,
          )
        } catch (error) {
          if (error instanceof PreSpawnBudgetExhaustedError) {
            return staleOutcome('runtime.cli.detail.budget_exhausted')
          }
          throw error
        }
        if (!isStillCurrent()) {
          return staleOutcome('runtime.cli.detail.state_changed')
        }
        if (this.hasUnconfirmedCleanup(agentId)) {
          return {
            raw: {
              agentId: raw.agentId,
              state: 'cannot_verify',
              enabled: true,
              pathSource: derivePathSource(createdSelectedPath),
              ...(raw.executablePath ? { executablePath: raw.executablePath } : {}),
              detailCode: 'runtime.cli.detail.cleanup_unconfirmed',
              checkedAt: new Date().toISOString(),
            },
          }
        }
        if (
          this.readyCache.get(agentId) === prior &&
          currentFingerprint &&
          RuntimePreparation.fingerprintsMatch(prior.fingerprint, currentFingerprint)
        ) {
          // Every physical timeout probe (forced OR non-forced, including Agy catalog hooks)
          // consumes 1 timeout budget; the 2nd consecutive timeout evicts Ready.
          prior.consecutiveTimeouts += 1
          const evicted = prior.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS
          if (evicted) {
            this.deleteReadyCache(agentId)
            this.repository.clearCachedReadiness?.(agentId)
            const conclusionVersion = commitPublished(raw, preFingerprint)
            this.recordReadinessProbeDiagnostic(raw, {
              phase: 'blocked',
              level: 'warn',
              durationMs,
              reason,
              exitCode,
            })
            return { raw, conclusionVersion }
          }
          if (isForced()) {
            this.recordReadinessProbeDiagnostic(raw, {
              phase: 'blocked',
              level: 'warn',
              durationMs,
              reason,
              exitCode,
            })
            return {
              raw,
              gracefulReady: { ...prior.readiness },
              conclusionVersion: prior.conclusionVersion,
            }
          }
          commitPublished(prior.readiness, prior.fingerprint, { preserveConclusionVersion: true })
          this.recordReadinessProbeDiagnostic(raw, {
            phase: 'ready',
            level: 'warn',
            durationMs,
            reason: 'timeout_absorbed',
          })
          return {
            raw,
            gracefulReady: { ...prior.readiness },
            conclusionVersion: prior.conclusionVersion,
          }
        }
      }
    }

    if (!isStillCurrent()) {
      return staleOutcome('runtime.cli.detail.state_changed')
    }
    if (!startedWithAgyHook || raw.state !== 'ready') {
      this.deleteReadyCache(agentId)
      if (raw.state === 'cannot_verify') {
        this.repository.clearCachedReadiness?.(agentId)
      }
    }
    const conclusionVersion = commitPublished(raw, preFingerprint)
    this.recordReadinessProbeDiagnostic(raw, {
      phase: raw.state === 'ready' ? 'ready' : 'blocked',
      level: raw.state === 'ready' ? 'info' : 'warn',
      durationMs,
      ...(raw.state !== 'ready' ? { reason: reason ?? 'cannot_verify', exitCode } : {}),
    })
    return { raw, conclusionVersion }
  }

  private buildPreSpawnCannotVerifySnapshot(
    requestedAgents: readonly RuntimeAgentId[],
  ): RuntimePreparationSnapshot {
    return buildPreSpawnCannotVerifySnapshotData(this.repository, requestedAgents)
  }

  private readCurrentLiveObserved(
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
  ): RuntimeAgentReadiness | undefined {
    const observed = this.lastObservedReadiness.get(agentId)
    if (
      observed &&
      observed.generation === this.configurationGeneration &&
      observed.readinessGeneration === this.readinessGenerationOf(agentId) &&
      observed.conclusionVersion === this.conclusionVersionOf(agentId) &&
      observed.selectedPath === selectedPath &&
      observed.configKey === this.providerConfigurationKey(agentId)
    ) {
      return observed.readiness
    }
    return undefined
  }

  private buildCachedReadinessSnapshot(
    requestedAgents: readonly RuntimeAgentId[],
    options?: {
      readonly triggerBackground?: boolean
      readonly scopeAgents?: readonly RuntimeAgentId[]
      readonly forceCheckingAgents?: ReadonlySet<RuntimeAgentId>
    },
  ): RuntimePreparationSnapshot {
    const assembled = assembleCachedReadinessSnapshot({
      repository: this.repository,
      requestedAgents,
      liveObserved: (agentId, selectedPath) => this.readCurrentLiveObserved(agentId, selectedPath),
      isChecking: (agentId) => this.inFlightAgentProbes.has(agentId),
      forceCheckingAgents: options?.forceCheckingAgents,
    })
    this.backgroundVerifier.recordServedSnapshot(assembled.agents)
    if (options?.triggerBackground && !assembled.firstUse && !this.disposed) {
      const enabledMap = readEnabledAgentsMap(this.repository)
      const preferred =
        options.scopeAgents && options.scopeAgents.length > 0
          ? options.scopeAgents
          : requestedAgents
      const unverifiedSet = new Set(assembled.unverifiedEnabledAgents)
      const targets = preferred.filter((id) => enabledMap[id] && unverifiedSet.has(id))
      if (targets.length > 0) {
        this.backgroundVerifier.schedule(targets)
      }
    }
    return {
      firstUse: assembled.firstUse,
      agents: assembled.agents,
      ...(assembled.defaultConfiguredAgents && assembled.defaultConfiguredAgents.length > 0
        ? { defaultConfiguredAgents: assembled.defaultConfiguredAgents }
        : {}),
    }
  }

  async inspectReadiness(
    signal?: AbortSignal,
    agentIds?: readonly RuntimeAgentId[],
    deadlineAt?: number,
    options?: {
      readonly agySessionHook?: AgyReadinessSessionHook
      readonly forceRefresh?: boolean
      readonly forceRefreshAgents?: readonly RuntimeAgentId[]
      readonly cachedOnly?: boolean
      readonly refreshShellPath?: boolean
      readonly scopeAgents?: readonly RuntimeAgentId[]
      readonly returnAllAgents?: boolean
    },
  ): Promise<RpcResult<RuntimePreparationSnapshot>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation is shutting down.' },
      }
    }
    const requestedAgents = RuntimePreparation.normalizeRequestedAgents(agentIds)
    if (options?.cachedOnly && !options.forceRefresh && !options.refreshShellPath) {
      return {
        ok: true,
        value: this.buildCachedReadinessSnapshot(
          options.returnAllAgents ? ALL_RUNTIME_AGENTS : requestedAgents,
          {
            triggerBackground: true,
            ...(options.scopeAgents ? { scopeAgents: options.scopeAgents } : {}),
          },
        ),
      }
    }
    const maxBudgetMs = options?.agySessionHook
      ? AGY_ACP_EXTENDED_BUDGET_MS
      : READINESS_RPC_BUDGET_MS
    const effectiveDeadlineAt =
      deadlineAt !== undefined
        ? Math.min(deadlineAt, Date.now() + maxBudgetMs)
        : Date.now() + READINESS_RPC_BUDGET_MS
    try {
      await this.prepareEnvironment(
        signal,
        effectiveDeadlineAt,
        options?.refreshShellPath ? { refreshShellPath: true } : undefined,
      )
      signal?.throwIfAborted()
      return {
        ok: true,
        value: await this.collectReadinessSnapshot(
          signal,
          agentIds,
          effectiveDeadlineAt,
          options?.agySessionHook,
          options?.forceRefresh === true,
          options?.scopeAgents,
          options?.forceRefreshAgents ? new Set(options.forceRefreshAgents) : undefined,
          options?.returnAllAgents === true,
        ),
      }
    } catch (error) {
      if (
        (error instanceof PreSpawnBudgetExhaustedError ||
          error instanceof PreSpawnUnverifiableError) &&
        !this.disposed &&
        !signal?.aborted
      ) {
        return {
          ok: true,
          value: this.buildPreSpawnCannotVerifySnapshot(
            options?.returnAllAgents ? ALL_RUNTIME_AGENTS : requestedAgents,
          ),
        }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation could not be completed.' },
      }
    }
  }

  async inspectProviderReadiness(
    provider: RuntimeAgentId,
    signal?: AbortSignal,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<RpcResult<RuntimeAgentReadiness>> {
    if (!readEnabledAgentsMap(this.repository)[provider]) {
      return {
        ok: true,
        value: buildDisabledAgentReadiness(
          provider,
          this.repository.readSelectedExecutablePath(provider),
          this.repository.readCachedReadiness?.()?.[provider],
        ),
      }
    }
    const deadlineAt = Date.now() + READINESS_RPC_BUDGET_MS
    try {
      await this.prepareEnvironment(signal, deadlineAt)
      signal?.throwIfAborted()
      const { readiness: agent } = await this.probeAgentCoalesced(
        provider,
        this.repository.readSelectedExecutablePath(provider),
        signal,
        deadlineAt,
        undefined,
        options?.forceRefresh === true,
      )
      signal?.throwIfAborted()
      return { ok: true, value: agent }
    } catch (error) {
      if (
        (error instanceof PreSpawnBudgetExhaustedError ||
          error instanceof PreSpawnUnverifiableError) &&
        !this.disposed &&
        !signal?.aborted
      ) {
        return {
          ok: true,
          value: {
            agentId: provider,
            state: 'cannot_verify',
            enabled: true,
            pathSource: derivePathSource(this.repository.readSelectedExecutablePath(provider)),
            detailCode: 'runtime.cli.detail.budget_exhausted',
            checkedAt: new Date().toISOString(),
          },
        }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation could not be completed.' },
      }
    }
  }

  private resetSingleAgentState(
    agentId: RuntimeAgentId,
    options: {
      readonly clearPersistedCache: boolean
      readonly bumpSelectionGeneration: boolean
      readonly forceAbortInFlight: boolean
    },
  ): void {
    if (options.clearPersistedCache) {
      this.repository.clearCachedReadiness?.(agentId)
    }
    if (options.bumpSelectionGeneration) {
      this.selectExecutableGenerations.set(
        agentId,
        (this.selectExecutableGenerations.get(agentId) ?? 0) + 1,
      )
    }
    this.bumpReadinessGeneration(agentId)
    this.deleteReadyCache(agentId)
    this.lastObservedReadiness.delete(agentId)
    this.confirmedUnsupportedVersions.delete(agentId)
    this.backgroundVerifier.clearAgent(agentId)
    const existing = this.inFlightAgentProbes.get(agentId)
    if (existing && (options.forceAbortInFlight || existing.subscribers.size === 0)) {
      existing.closing = true
      this.closingAgentProbes.add(existing.settled)
      existing.controller.abort()
    }
    this.emitInvalidated(agentId)
  }

  private buildDisabledWitnessResult(agentId: RuntimeAgentId, selectedPath: string | undefined) {
    return {
      readiness: buildDisabledAgentReadiness(
        agentId,
        selectedPath,
        this.repository.readCachedReadiness?.()?.[agentId],
      ),
      witness: {
        generation: this.configurationGeneration,
        readinessGeneration: this.readinessGenerationOf(agentId),
        conclusionVersion: this.conclusionVersionOf(agentId),
        selectedPath,
        configKey: this.providerConfigurationKey(agentId),
      },
    }
  }

  async setAgentEnabled(
    input: RuntimeAgentEnabledUpdate,
  ): Promise<RpcResult<RuntimePreparationSnapshot>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation is shutting down.' },
      }
    }
    const enabledMap = readEnabledAgentsMap(this.repository)
    if (!input.enabled) {
      const guardrailError = validateDisableAgentGuardrails({
        agentId: input.agentId,
        enabledMap,
        defaultLeadAgentId: this.repository.readDefaultLeadAgent?.(),
      })
      if (guardrailError) return { ok: false, error: guardrailError }
    }
    this.repository.setAgentEnabled?.(input.agentId, input.enabled)
    this.resetSingleAgentState(input.agentId, {
      clearPersistedCache: false,
      bumpSelectionGeneration: !input.enabled,
      forceAbortInFlight: !input.enabled,
    })
    const snapshot = this.buildCachedReadinessSnapshot(ALL_RUNTIME_AGENTS, {
      triggerBackground: false,
      ...(input.enabled ? { forceCheckingAgents: new Set([input.agentId]) } : {}),
    })
    if (input.enabled) {
      this.backgroundVerifier.schedule([input.agentId])
    }
    return { ok: true, value: snapshot }
  }

  async resetExecutablePath(
    input: RuntimeExecutablePathReset,
  ): Promise<RpcResult<RuntimePreparationSnapshot>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation is shutting down.' },
      }
    }
    this.repository.clearSelectedExecutablePath?.(input.agentId)
    this.resetSingleAgentState(input.agentId, {
      clearPersistedCache: true,
      bumpSelectionGeneration: true,
      forceAbortInFlight: false,
    })
    if (!readEnabledAgentsMap(this.repository)[input.agentId]) {
      return {
        ok: true,
        value: this.buildCachedReadinessSnapshot(ALL_RUNTIME_AGENTS, { triggerBackground: false }),
      }
    }
    return this.inspectReadiness(
      undefined,
      [input.agentId],
      Date.now() + SELECT_EXECUTABLE_BUDGET_MS,
      { forceRefresh: true, returnAllAgents: true },
    )
  }

  async selectExecutable(
    input: RuntimeExecutablePathUpdate,
  ): Promise<RpcResult<RuntimePreparationSnapshot>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation is shutting down.' },
      }
    }
    const deadlineAt = Date.now() + SELECT_EXECUTABLE_BUDGET_MS
    const selectionGeneration = (this.selectExecutableGenerations.get(input.agentId) ?? 0) + 1
    this.selectExecutableGenerations.set(input.agentId, selectionGeneration)
    const isSupersededOrExpired = (): boolean =>
      this.disposed ||
      this.selectExecutableGenerations.get(input.agentId) !== selectionGeneration ||
      Date.now() >= deadlineAt

    try {
      await waitWithAbortAndDeadline(this.prepareEnvironment(), undefined, deadlineAt)
    } catch (error) {
      if (error instanceof PreSpawnBudgetExhaustedError || isSupersededOrExpired()) {
        return SELECTION_SUPERSEDED_ERROR
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation could not be completed.' },
      }
    }
    if (isSupersededOrExpired()) return SELECTION_SUPERSEDED_ERROR
    // Persist only a validated absolute executable path, then immediately re-run the same
    // readiness path used at startup so manual selection cannot bypass authentication checks.
    let executableOk = false
    try {
      executableOk = await this.probeEngine.isExecutable(
        input.executablePath,
        undefined,
        deadlineAt,
      )
    } catch (error) {
      if (error instanceof PreSpawnBudgetExhaustedError || isSupersededOrExpired()) {
        return SELECTION_SUPERSEDED_ERROR
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Runtime preparation could not be completed.' },
      }
    }
    if (isSupersededOrExpired()) return SELECTION_SUPERSEDED_ERROR
    if (!executableOk) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Choose an executable file for this Agent.',
          messageKey: 'runtime.cli.error.invalid_executable',
        },
      }
    }
    this.repository.saveSelectedExecutablePath(input.agentId, input.executablePath)
    // Notify other open windows even when readiness transitions Ready -> Ready on a new path.
    this.resetSingleAgentState(input.agentId, {
      clearPersistedCache: true,
      bumpSelectionGeneration: false,
      forceAbortInFlight: false,
    })
    if (!readEnabledAgentsMap(this.repository)[input.agentId]) {
      return {
        ok: true,
        value: this.buildCachedReadinessSnapshot(ALL_RUNTIME_AGENTS, { triggerBackground: false }),
      }
    }
    return this.inspectReadiness(undefined, undefined, deadlineAt, {
      forceRefreshAgents: [input.agentId],
    })
  }

  private static normalizeRequestedAgents(
    agentIds?: readonly RuntimeAgentId[],
  ): readonly RuntimeAgentId[] {
    if (!agentIds) return ['claude', 'codex', 'agy']
    const unique: RuntimeAgentId[] = []
    for (const agentId of agentIds) {
      if (!unique.includes(agentId)) unique.push(agentId)
    }
    return unique
  }

  private async probeAgentCoalesced(
    agentId: RuntimeAgentId,
    _initialSelectedPath: string | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
    agySessionHook?: AgyReadinessSessionHook,
    forceRefresh = false,
    retryDepth = 0,
  ): Promise<{
    readonly readiness: RuntimeAgentReadiness
    readonly witness: {
      readonly generation: number
      readonly readinessGeneration: number
      readonly conclusionVersion: number
      readonly selectedPath: string | undefined
      readonly configKey: string
      readonly stale?: true
    }
  }> {
    const buildCannotVerifyResult = (detailCode: string, selectedPath: string | undefined) => ({
      readiness: {
        agentId,
        state: 'cannot_verify' as const,
        enabled: true,
        pathSource: derivePathSource(selectedPath),
        detailCode,
        checkedAt: new Date().toISOString(),
      },
      witness: {
        generation: this.configurationGeneration,
        readinessGeneration: this.readinessGenerationOf(agentId),
        conclusionVersion: this.conclusionVersionOf(agentId),
        selectedPath,
        configKey: this.providerConfigurationKey(agentId),
      },
    })
    let entry!: InFlightAgentProbe
    let attachedAgyHookEntry: AttachedAgySessionHook | undefined
    while (true) {
      signal?.throwIfAborted()
      if (this.disposed) {
        throw new Error('Runtime preparation is shutting down.')
      }
      // Always re-read the live enabled flag, selected executable path, and configuration epoch on
      // every iteration so concurrent disables or path changes never spawn stale probes.
      const iterGeneration = this.configurationGeneration
      const iterReadinessGeneration = this.readinessGenerationOf(agentId)
      const iterConfigKey = this.providerConfigurationKey(agentId)
      const currentSelectedPath = this.repository.readSelectedExecutablePath(agentId)
      if (!readEnabledAgentsMap(this.repository)[agentId]) {
        return this.buildDisabledWitnessResult(agentId, currentSelectedPath)
      }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        return buildCannotVerifyResult('runtime.cli.detail.budget_exhausted', currentSelectedPath)
      }

      if (
        !forceRefresh &&
        !(agentId === 'agy' && agySessionHook !== undefined) &&
        !this.inFlightAgentProbes.has(agentId)
      ) {
        // oxlint-disable-next-line no-await-in-loop -- Reconcile settled agy probes/dirs before cache check within caller budget.
        await this.reconcileAgyCleanupIfNeeded(agentId, signal, deadlineAt)
        if (!this.hasUnconfirmedCleanup(agentId)) {
          let cachedHit:
            | { readonly readiness: RuntimeAgentReadiness; readonly conclusionVersion: number }
            | undefined
          try {
            // oxlint-disable-next-line no-await-in-loop -- Verify cached executable metadata on disk before bypassing probe.
            cachedHit = await this.lookupReadyCache(
              agentId,
              currentSelectedPath,
              signal,
              deadlineAt,
            )
          } catch (error) {
            if (
              (error instanceof PreSpawnBudgetExhaustedError ||
                error instanceof PreSpawnUnverifiableError) &&
              !this.disposed &&
              !signal?.aborted
            ) {
              return buildCannotVerifyResult(
                'runtime.cli.detail.budget_exhausted',
                currentSelectedPath,
              )
            }
            throw error
          }
          if (cachedHit) {
            return {
              readiness: cachedHit.readiness,
              witness: {
                generation: this.configurationGeneration,
                readinessGeneration: this.readinessGenerationOf(agentId),
                conclusionVersion: cachedHit.conclusionVersion,
                selectedPath: currentSelectedPath,
                configKey: this.providerConfigurationKey(agentId),
              },
            }
          }
        }
        signal?.throwIfAborted()
        if (this.disposed) {
          throw new Error('Runtime preparation is shutting down.')
        }
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
          return buildCannotVerifyResult('runtime.cli.detail.budget_exhausted', currentSelectedPath)
        }
        if (!readEnabledAgentsMap(this.repository)[agentId]) {
          return this.buildDisabledWitnessResult(
            agentId,
            this.repository.readSelectedExecutablePath(agentId),
          )
        }
        if (
          iterGeneration !== this.configurationGeneration ||
          iterReadinessGeneration !== this.readinessGenerationOf(agentId) ||
          this.repository.readSelectedExecutablePath(agentId) !== currentSelectedPath ||
          this.providerConfigurationKey(agentId) !== iterConfigKey
        ) {
          continue
        }
      }

      const existing = this.inFlightAgentProbes.get(agentId)
      if (existing) {
        if (
          !existing.closing &&
          existing.generation === this.configurationGeneration &&
          existing.readinessGeneration === this.readinessGenerationOf(agentId) &&
          existing.selectedPath === currentSelectedPath &&
          !existing.controller.signal.aborted
        ) {
          if (agentId === 'agy' && agySessionHook && !existing.agyHooksStarted) {
            attachedAgyHookEntry = { hook: agySessionHook, signal }
            existing.agySessionHooks.add(attachedAgyHookEntry)
          }
          entry = existing
          break
        }
        // Wait for any closing or superseded physical probe of the same agent to finish before
        // spawning a replacement so concurrent ACP count stays strictly bounded and stale results
        // are never reused. Pre-spawn deadline exhaustion returns `cannot_verify` for THIS agent
        // without aborting the shared flight or rejecting sibling agents.
        try {
          // oxlint-disable-next-line no-await-in-loop -- Wait on closing/superseded physical flight before retry.
          await waitWithAbortAndDeadline(existing.settled, signal, deadlineAt)
        } catch (error) {
          if (error instanceof PreSpawnBudgetExhaustedError && !this.disposed && !signal?.aborted) {
            return buildCannotVerifyResult(
              'runtime.cli.detail.budget_exhausted',
              currentSelectedPath,
            )
          }
          throw error
        }
        continue
      }

      const controller = new AbortController()
      const subscribers = new Set<symbol>()
      const forcedSubscribers = new Set<symbol>()
      const agySessionHooks = new Set<AttachedAgySessionHook>()
      if (agentId === 'agy' && agySessionHook) {
        attachedAgyHookEntry = { hook: agySessionHook, signal }
        agySessionHooks.add(attachedAgyHookEntry)
      }
      let createdEntry: InFlightAgentProbe | undefined
      const onEnvAbort = (): void => {
        if (createdEntry) {
          createdEntry.closing = true
          this.closingAgentProbes.add(createdEntry.settled)
        }
        controller.abort(this.environmentAbort.signal.reason)
      }
      this.environmentAbort.signal.addEventListener('abort', onEnvAbort, { once: true })
      const standardFlightBudgetMs =
        agentId === 'agy' && agySessionHook !== undefined
          ? AGY_ACP_EXTENDED_BUDGET_MS
          : READINESS_RPC_BUDGET_MS
      const flightDeadlineAt = Math.max(Date.now() + standardFlightBudgetMs, deadlineAt ?? 0)
      const flightCleanupTasks = new Set<Promise<void>>()
      const trackCleanupTask = (task: Promise<void>): void => {
        flightCleanupTasks.add(task)
        void task.finally(() => {
          flightCleanupTasks.delete(task)
        })
      }
      const agySessionDispatch: AgySessionHookDispatch | undefined =
        agentId === 'agy'
          ? {
              useExtendedTimeout: Boolean(agySessionHook && deadlineAt !== undefined),
              onNotification: (method, params) => {
                for (const sub of agySessionHooks) {
                  if (!sub.signal?.aborted) {
                    sub.hook.onNotification?.(method, params)
                  }
                }
              },
              runHooks: async (context, cliVersion) => {
                if (createdEntry) {
                  createdEntry.agyHooksStarted = true
                }
                const snapshot = [...agySessionHooks]
                for (const sub of snapshot) {
                  if (sub.signal?.aborted) continue
                  try {
                    // oxlint-disable-next-line no-await-in-loop -- Coalesced hooks run sequentially on one open ACP probe session.
                    await sub.hook.inspectSession(context, cliVersion)
                  } catch {
                    // Isolate hook errors so readiness still reports ready.
                  }
                }
              },
            }
          : undefined
      const createdGeneration = this.configurationGeneration
      const createdReadinessGeneration = this.readinessGenerationOf(agentId)
      const createdSelectedPath = currentSelectedPath
      const createdConfigKey = this.providerConfigurationKey(agentId)
      const startedWithAgyHook = agentId === 'agy' && agySessionHook !== undefined
      const promise = this.probeEngine
        .probeAgent(
          agentId,
          currentSelectedPath,
          controller.signal,
          flightDeadlineAt,
          trackCleanupTask,
          agySessionDispatch,
        )
        .then((execution) =>
          this.evaluateFlightOutcome(
            agentId,
            createdGeneration,
            createdReadinessGeneration,
            createdSelectedPath,
            createdConfigKey,
            startedWithAgyHook,
            controller,
            flightDeadlineAt,
            () => Boolean(createdEntry && createdEntry.forcedSubscribers.size > 0),
            execution,
          ),
        )
        .catch((error: unknown): AgentProbeOutcome => {
          if (
            !this.disposed &&
            !this.environmentAbort.signal.aborted &&
            controller.signal.aborted
          ) {
            return {
              raw: {
                agentId,
                state: 'cannot_verify',
                enabled: readEnabledAgentsMap(this.repository)[agentId],
                pathSource: derivePathSource(this.repository.readSelectedExecutablePath(agentId)),
                detailCode: 'runtime.cli.detail.state_changed',
                checkedAt: new Date().toISOString(),
              },
              stale: true,
            }
          }
          throw error
        })
        .finally(() => {
          // Seal coalescing BEFORE subscriber `await entry.promise` continuations resume so a
          // sequential follow-up (e.g. `forceRefresh`) never coalesces onto an already-finished flight.
          if (createdEntry) createdEntry.closing = true
        })
      const settled = promise
        .then(
          () => undefined,
          () => undefined,
        )
        .then(async () => {
          if (flightCleanupTasks.size > 0) {
            if (createdEntry) {
              createdEntry.closing = true
              this.closingAgentProbes.add(settled)
            }
            await Promise.allSettled(flightCleanupTasks)
          }
          return undefined
        })
        .finally(() => {
          this.environmentAbort.signal.removeEventListener('abort', onEnvAbort)
          if (createdEntry && this.inFlightAgentProbes.get(agentId) === createdEntry) {
            this.inFlightAgentProbes.delete(agentId)
          }
          this.closingAgentProbes.delete(settled)
        })
      // Prevent unhandled rejections if every subscriber detaches via AbortSignal before settle.
      void promise.catch(() => undefined)
      createdEntry = {
        generation: createdGeneration,
        readinessGeneration: createdReadinessGeneration,
        selectedPath: createdSelectedPath,
        controller,
        subscribers,
        forcedSubscribers,
        closing: false,
        agyHooksStarted: false,
        agySessionHooks,
        promise,
        settled,
      }
      if (this.environmentAbort.signal.aborted) {
        createdEntry.closing = true
        this.closingAgentProbes.add(settled)
        controller.abort(this.environmentAbort.signal.reason)
      }
      entry = createdEntry
      this.inFlightAgentProbes.set(agentId, entry)
      break
    }

    const token = Symbol()
    entry.subscribers.add(token)
    if (forceRefresh) entry.forcedSubscribers.add(token)
    let waitResult:
      | { readonly kind: 'outcome'; readonly outcome: AgentProbeOutcome }
      | { readonly kind: 'deadline' }
    try {
      waitResult = await new Promise<
        | { readonly kind: 'outcome'; readonly outcome: AgentProbeOutcome }
        | { readonly kind: 'deadline' }
      >((resolve, reject) => {
        let callerSettled = false
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        const detachSubscriber = (): void => {
          entry.subscribers.delete(token)
          entry.forcedSubscribers.delete(token)
          if (attachedAgyHookEntry) {
            entry.agySessionHooks.delete(attachedAgyHookEntry)
          }
        }
        const cleanup = (): void => {
          if (signal) signal.removeEventListener('abort', onCallerAbort)
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer)
            deadlineTimer = undefined
          }
        }
        const buildAbortError = (): Error => {
          if (signal?.reason instanceof Error) return signal.reason
          const error = new Error('Runtime preparation probe was aborted.', {
            cause: signal?.reason,
          })
          error.name = 'AbortError'
          return error
        }
        const abortCaller = (): void => {
          if (callerSettled) return
          callerSettled = true
          cleanup()
          detachSubscriber()
          const abortErr = buildAbortError()
          if (entry.subscribers.size === 0) {
            entry.closing = true
            this.closingAgentProbes.add(entry.settled)
            entry.controller.abort(signal?.reason)
            if (deadlineAt !== undefined) {
              const remainingMs = Math.max(0, deadlineAt - Date.now())
              if (remainingMs <= 0) {
                reject(abortErr)
                return
              }
              let abortWaitTimer: ReturnType<typeof setTimeout> | undefined
              void Promise.race([
                entry.settled,
                new Promise<void>((resolveWait) => {
                  abortWaitTimer = setTimeout(resolveWait, remainingMs)
                  abortWaitTimer.unref?.()
                }),
              ]).finally(() => {
                clearTimeout(abortWaitTimer)
                reject(abortErr)
              })
              return
            }
            void entry.settled.finally(() => reject(abortErr))
            return
          }
          reject(abortErr)
        }
        const expireCaller = (): void => {
          if (callerSettled) return
          callerSettled = true
          cleanup()
          detachSubscriber()
          agySessionHook?.onReset?.()
          if (entry.subscribers.size === 0) {
            entry.closing = true
            this.closingAgentProbes.add(entry.settled)
            entry.controller.abort(new PreSpawnBudgetExhaustedError())
          }
          resolve({ kind: 'deadline' })
        }
        const onCallerAbort = (): void => abortCaller()
        if (signal) {
          signal.addEventListener('abort', onCallerAbort, { once: true })
          if (signal.aborted) {
            abortCaller()
            return
          }
        }
        if (deadlineAt !== undefined) {
          const remainingMs = deadlineAt - Date.now()
          if (remainingMs <= 0) {
            expireCaller()
            return
          }
          deadlineTimer = setTimeout(expireCaller, remainingMs)
          deadlineTimer.unref?.()
        }
        void (async () => {
          try {
            const flightOutcome = await entry.promise
            cleanup()
            if (callerSettled) return
            if (signal?.aborted) {
              abortCaller()
              return
            }
            callerSettled = true
            resolve({ kind: 'outcome', outcome: flightOutcome })
          } catch (error: unknown) {
            cleanup()
            if (callerSettled) return
            if (signal?.aborted) {
              abortCaller()
              return
            }
            callerSettled = true
            reject(error instanceof Error ? error : new Error('Runtime probe failed.'))
          }
        })()
      })
    } finally {
      entry.subscribers.delete(token)
      entry.forcedSubscribers.delete(token)
      if (attachedAgyHookEntry) {
        entry.agySessionHooks.delete(attachedAgyHookEntry)
      }
    }

    if (waitResult.kind === 'deadline') {
      return buildCannotVerifyResult('runtime.cli.detail.budget_exhausted', entry.selectedPath)
    }
    const { outcome } = waitResult

    if (outcome.stale) {
      agySessionHook?.onReset?.()
    }
    if (
      outcome.stale &&
      retryDepth < 1 &&
      !this.disposed &&
      !signal?.aborted &&
      (deadlineAt === undefined || deadlineAt - Date.now() > CLI_PROBE_CLEANUP_RESERVE_MS)
    ) {
      try {
        await waitWithAbortAndDeadline(entry.settled, signal, deadlineAt)
      } catch (error) {
        if (error instanceof PreSpawnBudgetExhaustedError && !this.disposed && !signal?.aborted) {
          return buildCannotVerifyResult(
            'runtime.cli.detail.budget_exhausted',
            this.repository.readSelectedExecutablePath(agentId),
          )
        }
        throw error
      }
      const latestSelectedPath = this.repository.readSelectedExecutablePath(agentId)
      if (!readEnabledAgentsMap(this.repository)[agentId]) {
        return this.buildDisabledWitnessResult(agentId, latestSelectedPath)
      }
      return this.probeAgentCoalesced(
        agentId,
        latestSelectedPath,
        signal,
        deadlineAt,
        agySessionHook,
        forceRefresh,
        retryDepth + 1,
      )
    }
    if (outcome.raw.state !== 'ready') {
      agySessionHook?.onReset?.()
    }
    return {
      readiness: forceRefresh ? outcome.raw : (outcome.gracefulReady ?? outcome.raw),
      witness: {
        generation: entry.generation,
        readinessGeneration: entry.readinessGeneration,
        conclusionVersion: outcome.conclusionVersion ?? -1,
        selectedPath: entry.selectedPath,
        configKey: this.providerConfigurationKey(agentId),
        ...(outcome.stale ? { stale: true as const } : {}),
      },
    }
  }

  private async collectReadinessSnapshot(
    signal?: AbortSignal,
    agentIds?: readonly RuntimeAgentId[],
    deadlineAt?: number,
    agySessionHook?: AgyReadinessSessionHook,
    forceRefresh = false,
    scopeAgents?: readonly RuntimeAgentId[],
    forceRefreshAgents?: ReadonlySet<RuntimeAgentId>,
    returnAllAgents = false,
  ): Promise<RuntimePreparationSnapshot> {
    const requestedAgents = RuntimePreparation.normalizeRequestedAgents(agentIds)
    const scopeSet =
      !forceRefresh && scopeAgents && scopeAgents.length > 0 ? new Set(scopeAgents) : undefined
    const isWitnessCurrent = (
      agentId: RuntimeAgentId,
      witness: {
        readonly generation: number
        readonly readinessGeneration: number
        readonly conclusionVersion: number
        readonly selectedPath: string | undefined
        readonly configKey: string
        readonly stale?: true | undefined
      },
    ): boolean =>
      witness.stale !== true &&
      witness.generation === this.configurationGeneration &&
      witness.readinessGeneration === this.readinessGenerationOf(agentId) &&
      witness.conclusionVersion === this.conclusionVersionOf(agentId) &&
      witness.selectedPath === this.repository.readSelectedExecutablePath(agentId) &&
      witness.configKey === this.providerConfigurationKey(agentId)
    const probeOne = (
      agentId: RuntimeAgentId,
    ): ReturnType<RuntimePreparation['probeAgentCoalesced']> => {
      const selectedPath = this.repository.readSelectedExecutablePath(agentId)
      if (!readEnabledAgentsMap(this.repository)[agentId]) {
        return Promise.resolve(this.buildDisabledWitnessResult(agentId, selectedPath))
      }
      const agentForce = forceRefresh || Boolean(forceRefreshAgents?.has(agentId))
      if (
        !agentForce &&
        scopeSet &&
        !scopeSet.has(agentId) &&
        !(agentId === 'agy' && agySessionHook)
      ) {
        const observed = this.lastObservedReadiness.get(agentId)
        if (
          observed &&
          observed.readiness.state !== 'ready' &&
          observed.generation === this.configurationGeneration &&
          observed.readinessGeneration === this.readinessGenerationOf(agentId) &&
          observed.conclusionVersion === this.conclusionVersionOf(agentId) &&
          observed.selectedPath === selectedPath &&
          observed.configKey === this.providerConfigurationKey(agentId)
        ) {
          return Promise.resolve({
            readiness: enrichAgentReadiness(observed.readiness, {
              enabled: true,
              selectedPath,
              stale: false,
            }),
            witness: {
              generation: observed.generation,
              readinessGeneration: observed.readinessGeneration,
              conclusionVersion: observed.conclusionVersion,
              selectedPath: observed.selectedPath,
              configKey: observed.configKey,
            },
          })
        }
      }
      return this.probeAgentCoalesced(
        agentId,
        selectedPath,
        signal,
        deadlineAt,
        agentId === 'agy' ? agySessionHook : undefined,
        agentForce,
      )
    }
    // The probes are independent and bounded, so startup latency is the slowest probe rather than
    // the sum of all active CLIs. When scoped (e.g. passive window focus), idle non-ready CLIs
    // reuse their last observed verdict instead of spawning cold subprocesses, while ready CLIs
    // still run fast O(1) fs.stat fingerprint checks to catch on-disk upgrades/downgrades.
    const settled = await Promise.all(requestedAgents.map((agentId) => probeOne(agentId)))
    signal?.throwIfAborted()
    // Re-validate every actionable verdict (`ready`, `missing`, `authentication_required`,
    // `unsupported_version`, and published `cannot_verify`) against live generations,
    // conclusionVersion, and selectedPath after multi-agent fan-out settles so any agent
    // superseded while awaiting a slower sibling gets one bounded re-probe pass.
    const staleIndices: number[] = []
    for (let index = 0; index < settled.length; index += 1) {
      const item = settled[index]!
      const checkable =
        item.readiness.enabled !== false &&
        (item.readiness.state !== 'cannot_verify' ||
          item.witness.conclusionVersion >= 0 ||
          item.witness.stale === true)
      if (checkable && !isWitnessCurrent(item.readiness.agentId, item.witness)) {
        staleIndices.push(index)
      }
    }
    if (staleIndices.length > 0) {
      const agyStale = staleIndices.some((index) => requestedAgents[index] === 'agy')
      if (agyStale) {
        agySessionHook?.onReset?.()
      }
      const canReprobe =
        !this.disposed &&
        !signal?.aborted &&
        (deadlineAt === undefined || deadlineAt - Date.now() > CLI_PROBE_CLEANUP_RESERVE_MS)
      if (canReprobe) {
        const reprobed = await Promise.all(
          staleIndices.map((index) => {
            const agentId = requestedAgents[index]!
            return probeOne(agentId)
          }),
        )
        signal?.throwIfAborted()
        for (let i = 0; i < staleIndices.length; i += 1) {
          const targetIndex = staleIndices[i]!
          settled[targetIndex] = reprobed[i]!
        }
      }
    }
    // Final synchronous whole-snapshot gate after the last async await: EVERY checkable verdict
    // (including published `cannot_verify` with `conclusionVersion >= 0`) must match live
    // configuration and conclusionVersion at return time; if stale, adopt any confirmed matching
    // hard failure or downgrade to a neutral `cannot_verify` with stale path/version stripped.
    const liveEnabledMap = readEnabledAgentsMap(this.repository)
    for (let index = 0; index < settled.length; index += 1) {
      const item = settled[index]!
      const agentId = item.readiness.agentId
      const liveSelectedPath = this.repository.readSelectedExecutablePath(agentId)
      if (!liveEnabledMap[agentId]) {
        settled[index] = {
          readiness: buildDisabledAgentReadiness(
            agentId,
            liveSelectedPath,
            this.repository.readCachedReadiness?.()?.[agentId],
          ),
          witness: item.witness,
        }
        continue
      }
      const checkable =
        item.readiness.state !== 'cannot_verify' ||
        item.witness.conclusionVersion >= 0 ||
        item.witness.stale === true
      if (checkable && !isWitnessCurrent(agentId, item.witness)) {
        if (agentId === 'agy') {
          agySessionHook?.onReset?.()
        }
        const liveObserved = this.lastObservedReadiness.get(agentId)
        const liveConfigKey = this.providerConfigurationKey(agentId)
        const adoptConfirmedFailure =
          liveObserved &&
          liveObserved.generation === this.configurationGeneration &&
          liveObserved.readinessGeneration === this.readinessGenerationOf(agentId) &&
          liveObserved.conclusionVersion === this.conclusionVersionOf(agentId) &&
          liveObserved.selectedPath === liveSelectedPath &&
          liveObserved.configKey === liveConfigKey &&
          isConfirmedHardRuntimeFailure(liveObserved.readiness)
        settled[index] = {
          readiness: adoptConfirmedFailure
            ? enrichAgentReadiness(liveObserved.readiness, {
                enabled: true,
                selectedPath: liveSelectedPath,
                stale: false,
              })
            : {
                agentId,
                state: 'cannot_verify',
                enabled: true,
                pathSource: derivePathSource(liveSelectedPath),
                detailCode: 'runtime.cli.detail.state_changed',
                checkedAt: new Date().toISOString(),
              },
          witness: item.witness,
        }
      }
    }
    const probedById = new Map(settled.map((item) => [item.readiness.agentId, item.readiness]))
    const agents =
      returnAllAgents && requestedAgents.length < ALL_RUNTIME_AGENTS.length
        ? this.buildCachedReadinessSnapshot(ALL_RUNTIME_AGENTS, {
            triggerBackground: false,
          }).agents.map((fallback) => probedById.get(fallback.agentId) ?? fallback)
        : settled.map((item) => item.readiness)
    const firstUse = !this.repository.hasCompletedFirstUseSetup()
    const defaultConfiguredAgents = firstUse
      ? undefined
      : this.repository.readDefaultConfiguredAgents?.()
    return {
      firstUse,
      agents,
      ...(defaultConfiguredAgents && defaultConfiguredAgents.length > 0
        ? { defaultConfiguredAgents }
        : {}),
    }
  }

  private findExecutable(
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<string | undefined> {
    return this.probeEngine.findExecutable(agentId, selectedPath, signal, deadlineAt)
  }
}
