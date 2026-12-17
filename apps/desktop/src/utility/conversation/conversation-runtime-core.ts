import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import { Worker } from 'node:worker_threads'

import type {
  AgentRun,
  CollaborationDocument,
  ContextMode,
  ConversationGetInput,
  ConversationInputState,
  ConversationInputWrite,
  ConversationPage,
  ConversationPatch,
  ConversationStreamTrace,
  LoopBreakerActionInput,
  LoopBreakerActionResult,
  LoopBreakerState,
  NativeLoopDeltaObservation,
  NativePresenceVersion,
  NormalizedAgentEvent,
  RolePersistence,
  RpcResult,
  RuntimeAgentId,
  SessionCatalogPushEvent,
  SessionCheckpointForkEligibility,
  SessionCheckpointRestoreInput,
  SessionCheckpointRestorePreview,
  SessionCheckpointRestorePreviewInput,
  SessionCheckpointRestoreResult,
  SessionCheckpointsList,
  SessionCheckpointsListInput,
  SessionDiffFileReadInput,
  SessionDiffPage,
  SessionDiffReadInput,
  SessionNotificationEvent,
  SessionUsageGetInput,
  SessionUsageSnapshot,
  WorkingTreeDiffFileReadInput,
  WorkingTreeDiffPage,
  WorkingTreeDiffReadInput,
  WorkspaceChangeFilePreview,
  WorkspaceChangeFileReadInput,
  WorkspaceChangesPage,
  WorkspaceChangesReadInput,
  WorkspaceChangesUndoInput,
} from '@pact/contracts'
import type {
  ConversationImage,
  ImageReadInput,
  ImageReadPart,
  ImageWriteInput,
  ImageWriteState,
} from '@pact/contracts/images'
import type {
  ConversationRepository,
  DefaultSessionSettingsRepository,
  ProjectCatalogRepository,
  SessionRepository,
} from '@pact/persistence'

import { LoopCircuitBreaker, type AgentAdapter } from '@pact/agent-runtime'
import {
  agentDisplayName,
  buildBoundedNativePlanId,
  collaborationMarkdownPageSchema,
  conversationInterestsSchema,
  conversationPatchSchema,
  conversationStreamTraceSchema,
  encodeBoundedOpenPlanCallKey,
  encodeBoundedOpenPlanProgressToken,
  PACT_MCP_SERVER_NAMES,
  resolveActiveRoles,
  resolveConfiguredAgents,
  STREAM_TRACE_TTL_MS,
} from '@pact/contracts'
import {
  HandoffSourceUnavailableError,
  HandoffTooLargeError,
  OversizedConversationEntityError,
  RunOperationConflictError,
  SideChatPersistenceError,
  StaleConversationCursorError,
  WorkspaceArchiveConflictError,
} from '@pact/persistence'

import type { LogicalIpcWorkerTraffic } from '../../shared/logical-ipc-traffic'
import type { ProjectFileReader } from '../project-file/project-file-reader'
import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import type { AgentStreamBuffer } from './agent-stream-buffer'
import type { AgyAgentAdapterOptions, AgyCompletedPactPublishPlanCall } from './agy-agent-adapter'
import type { ConversationAdmissionGate } from './conversation-admission-gate'
import type { ConversationImages } from './conversation-images'
import type {
  ActiveNativeCheck,
  ActiveNativeFork,
  ActiveNativeTitleSync,
  ActiveTitleEnrichment,
  AdapterSlotReservation,
  CachedAdapter,
  ConversationTerminalCoordinator,
  ForkPreparationEntry,
  NativeObservation,
  NativeQuitPreparationState,
  OwnedStreamTrace,
  PendingPermissionEntry,
  PreparedSession,
  PreparingContinuation,
  PreparingSend,
  SkillCatalogEntry,
  SkillDiscoveryEntry,
  SkillDocumentOwner,
} from './conversation-types'
import type { ArchiveAndQuitCoordinator } from './coordinators/archive-and-quit-coordinator'
import type { CollaborationAndHandoffCoordinator } from './coordinators/collaboration-and-handoff-coordinator'
import type { ForkCoordinator } from './coordinators/fork-coordinator'
import type { InteractionAndTitleCoordinator } from './coordinators/interaction-and-title-coordinator'
import type { NativeRecoveryCoordinator } from './coordinators/native-recovery-coordinator'
import type { RoleDelegationCoordinator } from './coordinators/role-delegation-coordinator'
import type { RunExecutor } from './coordinators/run-executor'
import type { SendAndSteerCoordinator } from './coordinators/send-and-steer-coordinator'
import type { SideChatCoordinator } from './coordinators/side-chat-coordinator'
import type { SkillsCoordinator } from './coordinators/skills-coordinator'

import { observeWorkerTraffic } from '../../shared/logical-ipc-traffic'
import { buildUnavailableRequiredAgentError } from '../runtime-preparation/readiness-cache-store'
import {
  canonicalizePathSync,
  defaultResolveSessionWorkspaceRoot,
  pathsOverlap,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import {
  SessionWorktreeError,
  type SessionWorktreeManager,
} from '../session-worktree/session-worktree-manager'
import { WorkspaceChangeError } from '../workspace-changes/workspace-changes'
import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import { ActiveExecutionRegistry } from './active-execution-registry'
import { AgentExecutionError } from './agent-execution-error'
import { AgyAcpConnectionPool } from './agy-acp-connection'
import {
  AgyAgentAdapter,
  buildAgyPactMcpServerName,
  buildAgyTieredMcpServerName,
} from './agy-agent-adapter'
import {
  createAgyNativeStorageClient,
  resolveEffectiveAgyAppDataDir,
  stripCallKeyPrefix,
} from './agy/native-storage-client'
import { ClaudeAgentAdapter } from './claude-agent-adapter'
import { CodexAgentAdapter } from './codex-agent-adapter'
import { boundConversationPatchToBudget } from './conversation-patch-budget'
import {
  AGY_PREPARATION_TIMEOUT_MS,
  CAPACITY_NOTICE,
  computeAdapterEvictionPriority,
  countOtherAdapterReservations,
  disposeIsolatedCachedAdapter,
  evictSubtreeIdleAdapters,
  markIsolatedAdapterPendingEviction,
  MAX_ADAPTER_SLOTS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  PREPARATION_TIMEOUT_MS,
  runAdapterSlotSuffix,
  selectIdleAdapterForEviction,
  type AdapterSlotRunRef,
  type AdmissionClass,
} from './conversation-types'
import { createCodexWriterReleaseTrackerForCore } from './coordinators/occupied-context-recovery'
import { CrossAgentContextBroker, type CollectedHandoff } from './cross-agent-context-broker'
import { type DiagnosticLogReaderFn } from './diagnostic-log-client'
import { NativeForkFiles } from './native-fork-files'
import { NativeWorkingMemory } from './native-working-memory'
import { SessionControlToolBroker } from './session-control-tools'
import {
  abortActiveExecutionsForSessionAutoPause,
  clearSessionLoopBreakerRun,
  loopBreakerForSession,
  loopBreakerStateForSession,
  observeSessionBreakerDelegationSettlement,
  observeSessionBreakerEvent,
  readSessionLoopBreakerTelemetry,
  readSessionUsageWithCompactions,
  resetSessionLoopBreakerOnUserInput,
  respondSessionLoopBreaker,
} from './session-loop-breaker-host'
import { SessionNotificationProjector } from './session-notification-projector'

export interface ConversationCoordinatorRegistry {
  readonly gate: ConversationAdmissionGate
  readonly archiveAndQuit: ArchiveAndQuitCoordinator
  readonly fork: ForkCoordinator
  readonly interactions: InteractionAndTitleCoordinator
  readonly skills: SkillsCoordinator
  readonly recovery: NativeRecoveryCoordinator
  readonly sendAndSteer: SendAndSteerCoordinator
  readonly executor: RunExecutor
  readonly collaboration: CollaborationAndHandoffCoordinator
  readonly delegations: RoleDelegationCoordinator
  readonly sideChats: SideChatCoordinator
  /** Invokes the public `Conversation.stop({ sessionId })` entry so test spies observe it. */
  readonly stopSession: (sessionId: string) => RpcResult<ConversationPatch>
}

/** Single authoritative runtime state owner shared by all Conversation coordinators. */
export class ConversationRuntimeCore {
  readonly nativeIncarnation = randomUUID()
  nativeRevision = 0
  nativeInitialization: Promise<void> | undefined
  readonly nativeListeners = new Set<(version: NativePresenceVersion) => void>()
  nativeQuitPreparation: NativeQuitPreparationState | undefined
  readonly archiveOwnerId = randomUUID()
  readonly archiveOperations = new Set<string>()
  readonly forkPreparations = new Map<string, ForkPreparationEntry>()
  readonly nativeForks = new Map<string, ActiveNativeFork>()
  readonly listeners = new Set<(patch: ConversationPatch, progress: boolean) => void>()
  readonly notificationProjector = new SessionNotificationProjector()
  readonly notificationListeners = new Set<(event: SessionNotificationEvent) => void>()
  interestedSessionIds = new Set<string>()
  readonly steerReceiptChecks = new Map<string, string>()
  readonly probedSteerReceiptRuns = new Map<string, Set<string>>()
  private readonly backgroundStopEpochs = new Map<string, number>()
  private readonly stopEpochWatchers = new Map<string, number>()
  private readonly adapterSlotReservations = new Map<
    symbol,
    {
      readonly key: string
      readonly admissionClass: AdmissionClass
      readonly allowFanoutRebind?: boolean | undefined
    }
  >()
  directFanoutPrepCount = 0
  lastSettledStreamTrace: OwnedStreamTrace | undefined
  suppressedProgress = 0
  publishedProgress = 0
  readonly activeExecutions = new ActiveExecutionRegistry()
  readonly preparingSends = new Map<string, PreparingSend>()
  readonly collaborationActions = new Map<
    string,
    { request: string; task: Promise<RpcResult<ConversationPatch>> }
  >()
  readonly preparingContinuations = new Map<string, PreparingContinuation>()
  readonly routingOpenInputs = new Map<string, AbortController>()
  readonly titleEnrichments = new Map<string, ActiveTitleEnrichment>()
  readonly nativeTitleSyncs = new Map<string, ActiveNativeTitleSync>()
  readonly skillCatalogs = new Map<string, SkillCatalogEntry>()
  readonly skillDiscoveries = new Map<string, SkillDiscoveryEntry>()
  readonly adapters = new Map<string, CachedAdapter>()
  skillDocumentOwner: SkillDocumentOwner | undefined
  readonly nativeObservations = new Map<string, NativeObservation>()
  readonly unrecordedArchiveFailures = new Map<string, { sessionId: string; error: unknown }>()
  unrecordedArchiveFailureOverflow = false
  readonly nativeChecks = new Map<string, ActiveNativeCheck>()
  adapterSlotTail: Promise<void> = Promise.resolve()
  pendingContinuationScheduled = false
  pendingContinuationWakeAgain = false
  pendingContinuationImmediate: NodeJS.Immediate | undefined
  workflowCandidateCursor: { updatedAt: string; id: string } | undefined
  workflowCandidateRescan = false
  queueCandidateCursor: { createdAt: string; id: string } | undefined
  queueCandidateRescan = false
  readonly markdownPreparations = new Map<
    string,
    { id: string; deadline: number; task: Promise<void> }
  >()
  markdownTail: Promise<void> = Promise.resolve()
  markdownWorker: Worker | undefined
  disposed = false
  drainingForClose = false
  readonly permissions = new Map<string, PendingPermissionEntry>()
  disposal: Promise<void> | undefined
  baseShutdownDone = false
  shutdownDeadlineAt: number | undefined
  permanentShutdownFailure: Error | undefined
  readonly agyConnectionPools = new Map<string, AgyAcpConnectionPool>()
  readonly retiringAgyPools = new Set<AgyAcpConnectionPool>()
  agyForkFiles: NativeForkFiles | undefined
  readonly contextBroker: CrossAgentContextBroker
  readonly sessionControlTools: SessionControlToolBroker
  private readonly sessionCatalogPushListeners = new Set<(event: SessionCatalogPushEvent) => void>()
  readonly loopBreakers = new Map<string, LoopCircuitBreaker>()
  readonly recentCompactions = new Map<string, number>()
  readonly settledDelegationBreakerIds = new Set<string>()
  readonly seenBreakerToolStarts = new Set<string>()
  readonly seenBreakerToolEnds = new Set<string>()
  readonly codexWriterReleaseTracker = createCodexWriterReleaseTrackerForCore(this.adapters)

  gate!: ConversationAdmissionGate
  archiveAndQuit!: ArchiveAndQuitCoordinator
  fork!: ForkCoordinator
  interactions!: InteractionAndTitleCoordinator
  skills!: SkillsCoordinator
  recovery!: NativeRecoveryCoordinator
  sendAndSteer!: SendAndSteerCoordinator
  executor!: RunExecutor
  collaboration!: CollaborationAndHandoffCoordinator
  delegations!: RoleDelegationCoordinator
  sideChats!: SideChatCoordinator
  stopSession!: (sessionId: string) => RpcResult<ConversationPatch>

  constructor(
    readonly conversations: ConversationRepository,
    readonly sessions: SessionRepository,
    readonly projects: ProjectCatalogRepository,
    readonly runtimePreparation: RuntimePreparation,
    readonly projectFiles: ProjectFileReader,
    readonly workspaceChanges?: WorkspaceChanges,
    readonly images?: ConversationImages,
    readonly ipcTraffic?: LogicalIpcWorkerTraffic,
    readonly terminalCoordinator?: ConversationTerminalCoordinator,
    readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
    readonly sessionWorktrees?: SessionWorktreeManager,
    readDiagnosticLogs?: DiagnosticLogReaderFn,
    readonly defaultSettings?: DefaultSessionSettingsRepository,
  ) {
    this.contextBroker = new CrossAgentContextBroker({
      conversations,
      workspaceChanges,
      images,
    })
    this.sessionControlTools = new SessionControlToolBroker({
      sessions,
      conversations,
      projects,
      defaultSettings,
      sessionWorktrees,
      terminals: terminalCoordinator,
      readDiagnosticLogs,
      publishPatch: (patch) => this.publish(patch),
      publishCatalogPush: (event) => this.publishSessionCatalogPush(event),
      scheduleTargetContinuations: () => this.collaboration?.schedulePendingRoutedContinuations(),
      hasActiveSessionWork: (sessionId) =>
        this.activeExecutions.has(sessionId) || this.gate.hasSessionOperation(sessionId, true),
      canSteerTarget: (sessionId) => this.sendAndSteer?.canLiveSteerSession(sessionId) ?? false,
      steerQueuedTarget: (p) =>
        this.sendAndSteer?.steerCrossSessionQueuedTarget(p) ?? Promise.resolve(false),
      onTitleChanged: (sessionId) => this.archiveAndQuit?.sessionTitleChanged(sessionId),
      onNativeMetadataChanged: () => this.archiveAndQuit?.nativeMetadataChanged(),
    })
    workspaceChanges?.setArchiveBlockChecker((sessionId) =>
      this.conversations.archives.blocksSession(sessionId),
    )
    workspaceChanges?.setOnChangeSetsUpdated((summaries) => {
      for (const summary of summaries) {
        if (!this.conversations.findRun(summary.runId)) continue
        try {
          this.publish(this.conversations.recordWorkspaceChanges(summary))
        } catch {
          /* Failed live publication remains projectionPending=true for startup recovery. */
        }
      }
    })
  }

  bindCoordinators(registry: ConversationCoordinatorRegistry): void {
    this.gate = registry.gate
    this.archiveAndQuit = registry.archiveAndQuit
    this.fork = registry.fork
    this.interactions = registry.interactions
    this.skills = registry.skills
    this.recovery = registry.recovery
    this.sendAndSteer = registry.sendAndSteer
    this.executor = registry.executor
    this.collaboration = registry.collaboration
    this.delegations = registry.delegations
    this.sideChats = registry.sideChats
    this.stopSession = registry.stopSession
  }

  subscribeSessionCatalogPush(listener: (event: SessionCatalogPushEvent) => void): () => void {
    this.sessionCatalogPushListeners.add(listener)
    return () => {
      this.sessionCatalogPushListeners.delete(listener)
    }
  }

  private notifyListeners<TArgs extends readonly unknown[]>(
    listeners: Iterable<(...args: TArgs) => void>,
    ...args: TArgs
  ): void {
    for (const listener of listeners) {
      try {
        listener(...args)
      } catch {
        // Subscriber errors are isolated per listener.
      }
    }
  }

  publishSessionCatalogPush(event: SessionCatalogPushEvent): void {
    if (!this.disposed)
      this.notifyListeners(this.sessionCatalogPushListeners, this.gate.decorateCatalogPush(event))
  }

  adapterSlotKeyForRun(run: AdapterSlotRunRef): string {
    const suffix = runAdapterSlotSuffix(run)
    return suffix ? `${run.sessionId}:${run.agentId}:${suffix}` : `${run.sessionId}:${run.agentId}`
  }

  adapterOwnsExecutor(adapter: AgentAdapter, expectedExecutorId: string): boolean {
    const fn: unknown = Reflect.get(adapter, 'hasExecutor')
    if (typeof fn === 'function') {
      return Boolean(fn.call(adapter, expectedExecutorId))
    }
    return adapter.executorId === expectedExecutorId
  }

  shuttingDown(): RpcResult<never> {
    return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' } }
  }

  quitPrepared(): RpcResult<never> {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'Pact is preparing to exit. Cancel exit to continue working.',
      },
    }
  }

  archiveBusy(): RpcResult<never> {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'This project or session is being archived. Wait or cancel archive first.',
      },
    }
  }

  nativeRecoveryRequired(): RpcResult<never> {
    return {
      ok: false,
      error: {
        code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
        message: 'Wait for the current native session operation to finish before continuing.',
      },
    }
  }

  capacityFailure(): RpcResult<never> {
    return { ok: false, error: { code: 'AGENT_CAPACITY', message: CAPACITY_NOTICE } }
  }

  sendFailure(error: unknown): RpcResult<never> {
    if (
      error instanceof Error &&
      error.name === 'ZodError' &&
      'issues' in error &&
      Array.isArray((error as { issues?: unknown }).issues)
    ) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'The request could not be completed.',
        },
      }
    }
    return {
      ok: false,
      error: {
        code:
          error instanceof WorkspaceChangeError || error instanceof SessionWorktreeError
            ? error.code
            : error instanceof SideChatPersistenceError
              ? (error.code ?? 'CONFLICT')
              : error instanceof RunOperationConflictError ||
                  error instanceof WorkspaceArchiveConflictError
                ? 'CONFLICT'
                : error instanceof HandoffTooLargeError ||
                    error instanceof OversizedConversationEntityError ||
                    (error instanceof AgentExecutionError && error.kind === 'response_too_large')
                  ? 'CONTEXT_TOO_LARGE'
                  : error instanceof HandoffSourceUnavailableError
                    ? 'CONTEXT_UNAVAILABLE'
                    : 'INTERNAL',
        message: error instanceof Error ? error.message : 'The Run could not be started.',
      },
    }
  }

  isConflict(error: unknown): boolean {
    return error instanceof RunOperationConflictError
  }

  hash(value: string): string {
    return createHash('sha256').update(value).digest('hex')
  }

  async markdownVisibleProjection(markdown: string): Promise<string> {
    const projection = await import('../../shared/message-anchor-text.js')
    return projection.markdownVisibleProjection(markdown)
  }

  delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timeout)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const timeout = setTimeout(finish, milliseconds)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  localTitle(content: string, fallback = 'New session'): string {
    const plain = content
      .replace(/```[\s\S]*?```/gu, ' ')
      .replace(/[`*_>#()[\]]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
    if (!plain) return fallback
    let title = ''
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
      plain,
    )) {
      if (title.length + segment.length > 120) break
      title += segment
    }
    return title.trimEnd() || fallback
  }

  async reconcileSessionSettingsChanged(
    sessionId: string,
    batches: readonly string[] = [],
  ): Promise<void> {
    if (this.disposed) return
    const fanoutBatchId = this.delegations.abortInvalidatedWork(sessionId)
    const session = this.sessions.find(sessionId)
    const project = session ? this.projects.find(session.projectId) : undefined
    const parentSession = session?.parentSessionId
      ? this.sessions.find(session.parentSessionId)
      : undefined
    const isArchived = Boolean(
      !session ||
      session.status === 'archived' ||
      session.archivedAt ||
      parentSession?.status === 'archived' ||
      parentSession?.archivedAt ||
      project?.archivedAt,
    )
    const hasAgyWritableRole = Boolean(
      session &&
      resolveActiveRoles(session.settings.roles).some(
        (role) => role.agentId === 'agy' && role.capability === 'write',
      ),
    )
    const hasAgyWritableLead = Boolean(
      session &&
      session.settings.lead.agentId === 'agy' &&
      (session.settings.lead.capability ?? 'write') !== 'read_only',
    )
    const agyFullAccess =
      !isArchived &&
      (session?.settings.lead.permissionMode ?? 'ask') === 'full' &&
      (hasAgyWritableLead || hasAgyWritableRole)
    if (!agyFullAccess) {
      const retireTasks: Promise<void>[] = []
      const cached = this.adapters.get(`${sessionId}:agy`)
      if (cached?.retireFullAccess)
        retireTasks.push(cached.retireFullAccess({ cwd: cached.cwd, sessionId }))
      for (const pool of new Set([...this.agyConnectionPools.values(), ...this.retiringAgyPools])) {
        retireTasks.push(pool.retireFullAccess({ sessionId }))
      }
      if (retireTasks.length) await Promise.all(retireTasks)
    }
    if (!isArchived && !this.disposed) {
      const affected = [...new Set(fanoutBatchId ? [...batches, fanoutBatchId] : batches)]
      const options = { fanoutBatchId: affected[0], resyncMessages: affected.length > 1 }
      this.publish(this.conversations.metadataPatch(sessionId, options))
      this.collaboration.schedulePendingRoutedContinuations()
    }
  }

  collectHandoff(
    sessionId: string,
    targetAgentId: RuntimeAgentId,
    signal: AbortSignal,
    excludeMessageId?: string,
    throughSequence?: number,
    workflow = false,
    targetRoleId?: string,
    targetRolePersistence?: RolePersistence,
    contextMode?: ContextMode,
    activityThroughSequence?: number,
    resumeParentRunId?: string,
  ): Promise<CollectedHandoff> {
    return this.contextBroker.collectHandoff({
      sessionId,
      targetAgentId,
      signal,
      excludeMessageId,
      throughSequence,
      workflow,
      targetRoleId,
      targetRolePersistence,
      contextMode,
      activityThroughSequence,
      resumeParentRunId,
    })
  }

  sessionPreparationTimeoutMs(
    sessionId: string,
    extraAgents: readonly RuntimeAgentId[] = [],
  ): number {
    if (extraAgents.includes('agy')) return AGY_PREPARATION_TIMEOUT_MS
    const session = this.sessions.find(sessionId)
    if (session && resolveConfiguredAgents(session.settings).includes('agy')) {
      return AGY_PREPARATION_TIMEOUT_MS
    }
    return PREPARATION_TIMEOUT_MS
  }

  async prepareSession(
    sessionId: string,
    signal?: AbortSignal,
    extraRequiredAgents: readonly RuntimeAgentId[] = [],
  ): Promise<RpcResult<PreparedSession>> {
    if (this.gate.nativeQuitSealed()) return this.quitPrepared()
    if (this.conversations.archives.blocksSession(sessionId)) return this.archiveBusy()
    const session = this.sessions.find(sessionId)
    if (!session || session.status === 'archived') {
      return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
    }
    const project = this.projects.find(session.projectId)
    if (!project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project is unavailable.' } }
    }
    const requiredAgents = new Set<RuntimeAgentId>(
      extraRequiredAgents.length > 0
        ? [session.settings.lead.agentId, ...extraRequiredAgents]
        : [session.settings.lead.agentId],
    )
    const requiredAgentList = [...requiredAgents]
    const preparationDeadlineAt =
      Date.now() + this.sessionPreparationTimeoutMs(sessionId, requiredAgentList)
    const readiness = await this.runtimePreparation.inspectReadiness(
      signal,
      requiredAgentList,
      preparationDeadlineAt,
    )
    if (!readiness.ok) return readiness
    if (this.conversations.archives.blocksSession(sessionId)) return this.archiveBusy()
    const discoveredPaths: Partial<Record<RuntimeAgentId, string>> = {}
    const agentsById = new Map(readiness.value.agents.map((agent) => [agent.agentId, agent]))
    for (const agent of readiness.value.agents) {
      if (agent.enabled !== false && agent.state === 'ready' && agent.executablePath) {
        discoveredPaths[agent.agentId] = agent.executablePath
      }
    }
    for (const requiredAgent of requiredAgents) {
      if (!discoveredPaths[requiredAgent]) {
        return {
          ok: false,
          error: buildUnavailableRequiredAgentError(requiredAgent, agentsById.get(requiredAgent)),
        }
      }
    }
    const executablePaths: Record<RuntimeAgentId, string> = {
      claude: discoveredPaths.claude ?? '',
      codex: discoveredPaths.codex ?? '',
      agy: discoveredPaths.agy ?? '',
    }
    try {
      await this.sessionWorktrees?.assertSessionWorkspacePresent(sessionId)
    } catch (error) {
      return this.sendFailure(error)
    }
    const currentSession = this.sessions.find(sessionId)
    if (!currentSession || currentSession.status === 'archived') {
      return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
    }
    const resolvedWorkspace = this.resolveSessionWorkspaceRoot(currentSession, project)
    return {
      ok: true,
      value: {
        session: currentSession,
        projectDirectory: resolvedWorkspace.effectiveCwd,
        executablePaths,
      },
    }
  }

  refreshSessionWorktreeMetadata(rootSessionId: string): void {
    if (this.disposed) return
    const targetIds = new Set<string>([rootSessionId])
    for (const sid of this.interestedSessionIds) {
      if (sid === rootSessionId) continue
      const candidate = this.sessions.find(sid)
      if (candidate?.parentSessionId === rootSessionId) {
        targetIds.add(sid)
      }
    }
    for (const sid of targetIds) {
      try {
        this.publish(this.conversations.metadataPatch(sid))
      } catch {
        // Ignore if session was archived or removed concurrently.
      }
    }
    this.sessionControlTools.notifyParentSessionsOfChildUpdate(rootSessionId)
  }

  handleSessionWorkspaceSwitched(sessionId: string, previousWorktreePath?: string): void {
    const prefix = `${sessionId}:`
    for (const key of this.skillCatalogs.keys()) {
      if (key.startsWith(prefix)) this.skillCatalogs.delete(key)
    }
    for (const [key, discovery] of this.skillDiscoveries.entries()) {
      if (discovery.sessionId === sessionId || key.startsWith(prefix)) {
        discovery.invalidated = true
        discovery.controller.abort()
        this.skillDiscoveries.delete(key)
      }
    }
    if (previousWorktreePath) {
      void this.evictIdleAdaptersForCwd(previousWorktreePath).catch(() => undefined)
    }
  }

  stopEpoch(sessionId: string): number {
    return this.backgroundStopEpochs.get(sessionId) ?? 0
  }

  bumpStopEpoch(sessionId: string): void {
    if ((this.stopEpochWatchers.get(sessionId) ?? 0) > 0)
      this.backgroundStopEpochs.set(sessionId, this.stopEpoch(sessionId) + 1)
  }

  beginStopEpochWatch(sessionId: string): { readonly epoch: number; readonly release: () => void } {
    this.stopEpochWatchers.set(sessionId, (this.stopEpochWatchers.get(sessionId) ?? 0) + 1)
    let released = false
    return {
      epoch: this.stopEpoch(sessionId),
      release: () => {
        if (released) return
        released = true
        const remaining = (this.stopEpochWatchers.get(sessionId) ?? 1) - 1
        if (remaining <= 0) {
          this.stopEpochWatchers.delete(sessionId)
          this.backgroundStopEpochs.delete(sessionId)
        } else this.stopEpochWatchers.set(sessionId, remaining)
      },
    }
  }

  private pinnedAdapterSlotBreakdown(ignoreToken?: symbol): Map<string, AdmissionClass> {
    const pinned = new Map<string, AdmissionClass>()
    const mark = (key: string, admissionClass: AdmissionClass): void => {
      const prior = pinned.get(key)
      if (!prior || admissionClass === 'foreground') {
        pinned.set(key, admissionClass)
      }
    }
    for (const [token, reserved] of this.adapterSlotReservations.entries()) {
      if (token !== ignoreToken) mark(reserved.key, reserved.admissionClass)
    }
    for (const [key, candidate] of this.adapters.entries()) {
      if (candidate.disposalState) {
        mark(key, candidate.disposalState.admissionClass)
        continue
      }
      if (
        this.isCachedAdapterIdleEligible(candidate, key, ignoreToken ? [ignoreToken] : undefined)
      ) {
        continue
      }
      const hasBackgroundReservation = pinned.get(key) === 'background_read_only'
      const a = candidate.adapter
      const hasForegroundOwner =
        [...this.skillDiscoveries.values()].some((owner) => owner.adapter === a) ||
        [...this.preparingSends.values()].some((preparing) => preparing.adapter === a) ||
        (key === `${candidate.sessionId}:${candidate.agentId}` &&
          [...this.preparingContinuations.values()].some(
            (preparing) =>
              preparing.sessionId === candidate.sessionId &&
              preparing.protectedAgentId === candidate.agentId,
          )) ||
        [...this.nativeForks.values()].some((owner) => Boolean(owner.activeAdapters?.has(a))) ||
        [...this.nativeChecks.values()].some((owner) => owner.adapter === a && !owner.silent) ||
        [...this.activeExecutions.values()].some(
          (execution) =>
            execution.adapter === a &&
            !(execution.run.delegationId && execution.run.turnWriteAccess === 'read_only'),
        ) ||
        [...this.nativeObservations.values()].some(
          (owner) => owner.adapter === a && !owner.backgroundReadOnly,
        )
      const hasBackgroundReadOnlyOwner =
        [...this.nativeChecks.values()].some((owner) => owner.adapter === a && owner.silent) ||
        [...this.activeExecutions.values()].some(
          (execution) =>
            execution.adapter === a &&
            Boolean(execution.run.delegationId && execution.run.turnWriteAccess === 'read_only'),
        ) ||
        [...this.nativeObservations.values()].some(
          (owner) => owner.adapter === a && Boolean(owner.backgroundReadOnly),
        )
      mark(
        key,
        hasForegroundOwner || (!hasBackgroundReadOnlyOwner && !hasBackgroundReservation)
          ? 'foreground'
          : 'background_read_only',
      )
    }
    return pinned
  }

  private pinnedAdapterSlotKeys(ignoreToken?: symbol): Set<string> {
    return new Set(this.pinnedAdapterSlotBreakdown(ignoreToken).keys())
  }

  pinnedAdapterSlotCount(): number {
    return this.pinnedAdapterSlotBreakdown().size
  }

  tryReserveAdapterSlot(
    adapterKey: string,
    maxSlotsOrOptions:
      | number
      | {
          readonly maxSlots?: number | undefined
          readonly admissionClass?: AdmissionClass | undefined
          readonly allowFanoutRebind?: boolean | undefined
        } = MAX_ADAPTER_SLOTS,
  ): AdapterSlotReservation | undefined {
    const maxSlots =
      typeof maxSlotsOrOptions === 'number'
        ? maxSlotsOrOptions
        : (maxSlotsOrOptions.maxSlots ?? MAX_ADAPTER_SLOTS)
    const admissionClass: AdmissionClass =
      typeof maxSlotsOrOptions === 'number'
        ? 'foreground'
        : (maxSlotsOrOptions.admissionClass ?? 'foreground')
    const allowFanoutRebind =
      typeof maxSlotsOrOptions === 'number' ? false : Boolean(maxSlotsOrOptions.allowFanoutRebind)
    const pinned = this.pinnedAdapterSlotBreakdown()
    if (!pinned.has(adapterKey) && pinned.size >= maxSlots) return undefined
    if (admissionClass === 'background_read_only' && !pinned.has(adapterKey)) {
      let backgroundPinned = 0
      for (const cls of pinned.values()) {
        if (cls === 'background_read_only') backgroundPinned += 1
      }
      if (backgroundPinned >= MAX_BACKGROUND_READ_ONLY_OPERATIONS) return undefined
    }
    const token = Symbol(adapterKey)
    this.adapterSlotReservations.set(token, {
      key: adapterKey,
      admissionClass,
      ...(allowFanoutRebind ? { allowFanoutRebind: true } : {}),
    })
    return {
      token,
      adapterKey,
      admissionClass,
      release: () => {
        if (this.adapterSlotReservations.delete(token)) {
          this.recovery.scheduleDrainPendingSilentChecks()
          this.collaboration.schedulePendingRoutedContinuations()
        }
      },
    }
  }

  private isCachedAdapterIdleEligible(
    candidate: CachedAdapter,
    adapterKey?: string,
    ignoreTokens?: readonly (symbol | undefined)[],
  ): boolean {
    if (candidate.disposalState) return false
    if (
      adapterKey &&
      [...this.adapterSlotReservations.entries()].some(
        ([token, reserved]) => reserved.key === adapterKey && !ignoreTokens?.includes(token),
      )
    )
      return false
    const a = candidate.adapter
    return (
      !a.hasActiveBackgroundWork?.() &&
      [...this.nativeChecks.values()].every((owner) => owner.adapter !== a) &&
      [...this.skillDiscoveries.values()].every((owner) => owner.adapter !== a) &&
      [...this.activeExecutions.values()].every((execution) => execution.adapter !== a) &&
      [...this.preparingSends.values()].every((preparing) => preparing.adapter !== a) &&
      ((adapterKey !== undefined && adapterKey !== `${candidate.sessionId}:${candidate.agentId}`) ||
        [...this.preparingContinuations.values()].every(
          (preparing) =>
            preparing.sessionId !== candidate.sessionId ||
            preparing.protectedAgentId !== candidate.agentId,
        )) &&
      [...this.nativeForks.values()].every((owner) => !owner.activeAdapters?.has(a))
    )
  }

  private async disposeIdleCachedAdapter(
    targetKey: string,
    candidate: CachedAdapter,
    retireSessionLease = false,
  ): Promise<void> {
    const title = this.titleEnrichments.get(candidate.sessionId)
    if (title?.agentId === candidate.agentId) {
      this.interactions.cancelTitleEnrichment(candidate.sessionId)
      await title.promise
    }
    if (candidate.agentId === 'codex') {
      await this.interactions.cancelNativeTitleSync(candidate.sessionId)
    }
    await Promise.all([
      candidate.adapter.dispose(),
      retireSessionLease && candidate.retireFullAccess
        ? candidate.retireFullAccess({ cwd: candidate.cwd, sessionId: candidate.sessionId })
        : Promise.resolve(),
      candidate.disposeExtra ? candidate.disposeExtra() : Promise.resolve(),
    ])
    this.adapters.delete(targetKey)
  }

  private hasActiveWorkInSubtree(targetCanonical: string): boolean {
    const sessionOverlaps = (sessionId: string): boolean => {
      const session = this.sessions.find(sessionId)
      const project = session ? this.projects.find(session.projectId) : undefined
      if (!session || !project) return true
      const effectiveCwd = this.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      return pathsOverlap(canonicalizePathSync(effectiveCwd), targetCanonical)
    }
    if (this.gate?.workspaceRootHasNativeWork('', targetCanonical)) {
      return true
    }
    return (
      [...this.routingOpenInputs.keys()].some(sessionOverlaps) ||
      [...this.skillDiscoveries.values()].some((owner) => sessionOverlaps(owner.sessionId)) ||
      [...this.nativeChecks.entries()].some(([key, owner]) => {
        const sessionId = key.split(':')[0]
        if (sessionId && sessionOverlaps(sessionId)) return true
        if (!owner.adapter) return false
        for (const cached of this.adapters.values()) {
          if (
            cached.adapter === owner.adapter &&
            pathsOverlap(canonicalizePathSync(cached.cwd), targetCanonical)
          ) {
            return true
          }
        }
        return false
      })
    )
  }

  private async withAdapterSlotGate<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.adapterSlotTail
    const gate = Promise.withResolvers<void>()
    this.adapterSlotTail = gate.promise
    await previous
    try {
      return await work()
    } finally {
      gate.resolve()
    }
  }

  /** Disposes strictly the exact idle ephemeral fan-out/delegation adapter for `run`. */
  async evictIdleFanoutAdapterForRun(run: AdapterSlotRunRef, allowRetry = false): Promise<void> {
    if (!runAdapterSlotSuffix(run)) return
    const nativeSessionId = this.conversations.findRun(run.id)?.nativeSessionId
    const isIdleEligible = (c: CachedAdapter, k: string) => this.isCachedAdapterIdleEligible(c, k)
    if (
      !allowRetry &&
      !markIsolatedAdapterPendingEviction({
        adapters: this.adapters,
        run,
        nativeSessionId,
        isIdleEligible,
      })
    )
      return
    const evicted = await this.withAdapterSlotGate(() =>
      disposeIsolatedCachedAdapter({
        adapters: this.adapters,
        run,
        allowRetry,
        nativeSessionId,
        onLateReleaseReady: () =>
          !this.disposed && void this.evictIdleFanoutAdapterForRun(run, true),
      }),
    )
    if (evicted && !this.disposed) {
      this.recovery.scheduleDrainPendingSilentChecks()
      this.collaboration.schedulePendingRoutedContinuations()
    }
  }

  async evictIdleAdaptersForSessions(sessionIds: ReadonlySet<string>): Promise<void> {
    if (sessionIds.size === 0) return
    await this.withAdapterSlotGate(async () => {
      const entries = [...this.adapters.entries()].filter(
        ([key, candidate]) =>
          sessionIds.has(candidate.sessionId) && this.isCachedAdapterIdleEligible(candidate, key),
      )
      for (const [key, candidate] of entries) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Dispose each idle adapter cleanly under the adapter slot gate.
        await this.disposeIdleCachedAdapter(key, candidate, true).catch(() => undefined)
      }
    })
  }

  /** Evicts idle cached adapters rooted at or inside `cwd`; retires pooled AGY connections only when drained. */
  async evictIdleAdaptersForCwd(
    cwd: string,
  ): Promise<{ readonly evictedAdapters: number; readonly drained: boolean }> {
    return this.withAdapterSlotGate(async () => {
      const targetCanonical = await realpath(cwd).catch(() => resolvePath(cwd))
      const { evictedAdapters, hasBusyOrFailed } = await evictSubtreeIdleAdapters({
        adapters: this.adapters,
        isInsideSubtree: (candidateCwd) =>
          isPathInsideRoot(canonicalizePathSync(candidateCwd), targetCanonical),
        isIdleEligible: (candidate, key) => this.isCachedAdapterIdleEligible(candidate, key),
        disposeIdle: (key, candidate) => this.disposeIdleCachedAdapter(key, candidate, true),
      })
      if (hasBusyOrFailed || this.hasActiveWorkInSubtree(targetCanonical))
        return { evictedAdapters, drained: false }
      const pools = new Set([...this.agyConnectionPools.values(), ...this.retiringAgyPools])
      if (pools.size === 0) return { evictedAdapters, drained: true }
      const results = await Promise.all([...pools].map((pool) => pool.retireCwd(targetCanonical)))
      return { evictedAdapters, drained: results.every((result) => result.drained) }
    })
  }

  async adapterFor(
    sessionId: string,
    agentId: RuntimeAgentId,
    executablePath: string,
    signal?: AbortSignal,
    cwd?: string,
    onAcquired?: (adapter: AgentAdapter) => void,
    slotSuffix?: string,
    reservation?: AdapterSlotReservation,
  ): Promise<AgentAdapter> {
    const previous = this.adapterSlotTail
    const gate = Promise.withResolvers<void>()
    this.adapterSlotTail = gate.promise
    await previous
    try {
      if (this.disposed || signal?.aborted) {
        throw new Error('Pact is shutting down or recovery was cancelled.')
      }
      if (this.gate.nativeQuitSealed()) {
        throw new RunOperationConflictError('Pact is preparing to exit.')
      }
      if (!cwd) throw new Error('The Agent Adapter requires a confirmed project directory.')
      if (!executablePath) {
        throw new RunOperationConflictError(`${agentDisplayName(agentId)} is not ready.`)
      }
      const agyAppDataDir = agentId === 'agy' ? resolveEffectiveAgyAppDataDir() : undefined
      const key = slotSuffix ? `${sessionId}:${agentId}:${slotSuffix}` : `${sessionId}:${agentId}`
      const cached = this.adapters.get(key)
      const liveReservationEntry = reservation
        ? this.adapterSlotReservations.get(reservation.token)
        : undefined
      const canRebindFanout = Boolean(
        liveReservationEntry?.allowFanoutRebind &&
        liveReservationEntry.key.startsWith(`${sessionId}:${agentId}:fanout-`) &&
        key.startsWith(`${sessionId}:${agentId}:fanout:`),
      )
      const reservationMatchesKey = Boolean(
        liveReservationEntry && (liveReservationEntry.key === key || canRebindFanout),
      )
      if (reservation && liveReservationEntry && !reservationMatchesKey) {
        throw new Error('Adapter slot reservation does not match the requested adapter key.')
      }
      if (reservation && liveReservationEntry && canRebindFanout) {
        this.adapterSlotReservations.set(reservation.token, {
          key,
          admissionClass: liveReservationEntry.admissionClass,
        })
      }
      const hasLiveReservation = reservationMatchesKey
      const pinnedBefore = this.pinnedAdapterSlotKeys(
        hasLiveReservation ? reservation?.token : undefined,
      )
      if (!pinnedBefore.has(key) && pinnedBefore.size >= MAX_ADAPTER_SLOTS) {
        throw new Error('No idle Agent Adapter slot is available.')
      }
      if (
        cached?.executablePath === executablePath &&
        cached.cwd === cwd &&
        (agentId !== 'agy' ||
          (cached.appDataDir === agyAppDataDir &&
            cached.connectionPool !== undefined &&
            cached.poolKey !== undefined &&
            !this.retiringAgyPools.has(cached.connectionPool) &&
            this.agyConnectionPools.get(cached.poolKey) === cached.connectionPool))
      ) {
        this.adapters.delete(key)
        this.adapters.set(key, cached)
        onAcquired?.(cached.adapter)
        reservation?.release()
        return cached.adapter
      }
      const allocToken = hasLiveReservation ? undefined : Symbol(`alloc:${key}`)
      if (allocToken) {
        this.adapterSlotReservations.set(allocToken, {
          key,
          admissionClass: reservation?.admissionClass ?? 'foreground',
        })
      }
      try {
        if (cached) {
          if (!this.isCachedAdapterIdleEligible(cached, key, [reservation?.token, allocToken])) {
            throw new RunOperationConflictError(
              'This Agent Adapter is still in use. Its configuration was not replaced.',
            )
          }
          await this.disposeIdleCachedAdapter(key, cached)
        }
        const acquiringParentId = this.sessions.find(sessionId)?.parentSessionId
        const evictionPriority = (candidateSessionId: string): number =>
          computeAdapterEvictionPriority(
            candidateSessionId,
            sessionId,
            acquiringParentId,
            this.interestedSessionIds,
            (id) => this.sessions.find(id)?.parentSessionId,
          )
        const countOtherReservations = (): number =>
          countOtherAdapterReservations(
            this.adapterSlotReservations,
            this.adapters,
            key,
            allocToken,
            reservation?.token,
          )
        const failedEvictionKeys = new Set<string>()
        while (this.adapters.size >= MAX_ADAPTER_SLOTS - countOtherReservations()) {
          if (this.disposed || signal?.aborted)
            throw new Error('Pact is shutting down or recovery was cancelled.')
          if (MAX_ADAPTER_SLOTS - countOtherReservations() <= 0)
            throw new Error('No idle Agent Adapter slot is available.')
          const idle = selectIdleAdapterForEviction(
            this.adapters,
            failedEvictionKeys,
            (candidate, entryKey) => this.isCachedAdapterIdleEligible(candidate, entryKey),
            evictionPriority,
          )
          if (!idle) throw new Error('No idle Agent Adapter slot is available.')
          const [idleKey, candidate] = idle
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Reclaim each slot completely before admitting its replacement.
            await this.disposeIdleCachedAdapter(idleKey, candidate, true)
          } catch {
            failedEvictionKeys.add(idleKey)
          }
        }
        if (this.disposed || signal?.aborted) {
          throw new Error('Pact is shutting down or recovery was cancelled.')
        }
        let adapter: AgentAdapter
        let retireFullAccess:
          | ((options?: { cwd?: string; sessionId?: string }) => Promise<void>)
          | undefined
        let assignedPoolKey: string | undefined
        let assignedPool: AgyAcpConnectionPool | undefined
        if (agentId === 'claude') {
          adapter = new ClaudeAgentAdapter(executablePath, undefined, this.ipcTraffic)
        } else if (agentId === 'codex') {
          const keepAlive = slotSuffix
            ? undefined
            : () => this.delegations.hasActiveSessionDelegation(sessionId)
          adapter = new CodexAgentAdapter(
            executablePath,
            undefined,
            {},
            this.ipcTraffic,
            keepAlive,
            this.codexWriterReleaseTracker,
          )
        } else {
          const resolvedAppDataDir = agyAppDataDir ?? resolveEffectiveAgyAppDataDir()
          const poolKey = JSON.stringify([executablePath, resolvedAppDataDir])
          let connectionPool = this.agyConnectionPools.get(poolKey)
          if (connectionPool && this.retiringAgyPools.has(connectionPool)) {
            await connectionPool.dispose().catch(() => undefined)
            if (connectionPool.occupiedProcessSlotCount === 0) {
              if (this.agyConnectionPools.get(poolKey) === connectionPool) {
                this.agyConnectionPools.delete(poolKey)
              }
              this.retiringAgyPools.delete(connectionPool)
              connectionPool = undefined
            } else {
              throw new Error(
                'Antigravity connection pool for this configuration is still retiring.',
              )
            }
          }
          if (connectionPool) {
            this.agyConnectionPools.delete(poolKey)
            this.agyConnectionPools.set(poolKey, connectionPool)
          } else {
            if (this.agyConnectionPools.size >= 8) {
              const evictionDeadlineAt = Date.now() + 3_000
              let evictedPool = false
              const tryEvictCandidatePool = async (
                candidatePoolKey: string,
                candidatePool: AgyAcpConnectionPool,
                referencingEntries: ReadonlyArray<[string, CachedAdapter]>,
              ): Promise<boolean> => {
                if (this.retiringAgyPools.has(candidatePool)) {
                  if (candidatePool.activeLeaseCount > 0) {
                    return false
                  }
                  await candidatePool.dispose(evictionDeadlineAt)
                  if (candidatePool.occupiedProcessSlotCount === 0) {
                    if (this.agyConnectionPools.get(candidatePoolKey) === candidatePool) {
                      this.agyConnectionPools.delete(candidatePoolKey)
                    }
                    this.retiringAgyPools.delete(candidatePool)
                    return true
                  }
                  return false
                }
                const retirement = candidatePool.tryRetireIdle(evictionDeadlineAt)
                if (retirement.kind === 'busy') {
                  return false
                }
                this.retiringAgyPools.add(candidatePool)
                void retirement.physical.then(
                  () => {
                    if (
                      this.agyConnectionPools.get(candidatePoolKey) === candidatePool &&
                      candidatePool.occupiedProcessSlotCount === 0
                    ) {
                      this.agyConnectionPools.delete(candidatePoolKey)
                      this.retiringAgyPools.delete(candidatePool)
                    }
                    return undefined
                  },
                  () => undefined,
                )
                for (const [refKey, refEntry] of referencingEntries) {
                  // oxlint-disable-next-line eslint/no-await-in-loop -- Detach idle cached adapters bound to this retiring pool.
                  await this.disposeIdleCachedAdapter(refKey, refEntry, false)
                }
                await retirement.physical
                if (candidatePool.occupiedProcessSlotCount === 0) {
                  if (this.agyConnectionPools.get(candidatePoolKey) === candidatePool) {
                    this.agyConnectionPools.delete(candidatePoolKey)
                  }
                  this.retiringAgyPools.delete(candidatePool)
                  return true
                }
                return false
              }
              const attemptedPools = new Set<AgyAcpConnectionPool>()
              for (const [candidatePoolKey, candidatePool] of Array.from(this.agyConnectionPools)) {
                const referencingEntries = [...this.adapters.entries()].filter(
                  ([, entry]) => entry.connectionPool === candidatePool,
                )
                if (referencingEntries.length === 0) {
                  attemptedPools.add(candidatePool)
                  // oxlint-disable-next-line no-await-in-loop -- Wait for unreferenced pool retirement before allocating replacement.
                  if (await tryEvictCandidatePool(candidatePoolKey, candidatePool, [])) {
                    evictedPool = true
                    break
                  }
                }
              }
              if (!evictedPool) {
                for (const [candidatePoolKey, candidatePool] of Array.from(
                  this.agyConnectionPools,
                )) {
                  if (attemptedPools.has(candidatePool)) continue
                  const referencingEntries = [...this.adapters.entries()].filter(
                    ([, entry]) => entry.connectionPool === candidatePool,
                  )
                  if (
                    referencingEntries.every(([refKey, entry]) =>
                      this.isCachedAdapterIdleEligible(entry, refKey),
                    )
                  ) {
                    // oxlint-disable-next-line no-await-in-loop -- Retire idle pool atomically and confirm physical release before replacing slot.
                    const evicted = await tryEvictCandidatePool(
                      candidatePoolKey,
                      candidatePool,
                      referencingEntries,
                    )
                    if (evicted) {
                      evictedPool = true
                      break
                    }
                  }
                }
              }
              if (!evictedPool) {
                throw new Error('No idle Antigravity connection pool slot is available.')
              }
            }
            connectionPool = new AgyAcpConnectionPool({
              executablePath,
              ...(this.ipcTraffic ? { ipcTraffic: this.ipcTraffic } : {}),
            })
            this.agyConnectionPools.set(poolKey, connectionPool)
          }
          assignedPoolKey = poolKey
          assignedPool = connectionPool
          this.agyForkFiles ??= new NativeForkFiles(this.ipcTraffic)
          const sharedForkFiles = this.agyForkFiles
          const agyOptions: AgyAgentAdapterOptions = {
            executablePath,
            appDataDir: resolvedAppDataDir,
            connectionPool,
            ...(this.ipcTraffic ? { ipcTraffic: this.ipcTraffic } : {}),
            storageClient: createAgyNativeStorageClient(
              sharedForkFiles,
              resolvedAppDataDir,
              (targetRunId, terminalState, nativeSessionId) =>
                this.resolveColdOpenPlanIntent(targetRunId, terminalState, nativeSessionId),
            ),
            subscribeStoragePhysicalOperations: (observer) =>
              sharedForkFiles.addPhysicalOperationObserver(observer),
          }
          const agyAdapter = new AgyAgentAdapter(agyOptions)
          retireFullAccess = (opts) => agyAdapter.retireFullAccess(opts)
          adapter = agyAdapter
        }
        this.adapters.set(key, {
          sessionId,
          agentId,
          executablePath,
          cwd,
          adapter,
          ...(agyAppDataDir ? { appDataDir: agyAppDataDir } : {}),
          ...(assignedPoolKey ? { poolKey: assignedPoolKey } : {}),
          ...(assignedPool ? { connectionPool: assignedPool } : {}),
          ...(retireFullAccess ? { retireFullAccess } : {}),
        })
        adapter.setSkillCatalogListener?.(() => {
          if (this.adapters.get(key)?.adapter !== adapter) return
          this.skillCatalogs.delete(key)
          const discovery = this.skillDiscoveries.get(key)
          if (discovery) {
            discovery.invalidated = true
            discovery.controller.abort()
          }
        })
        onAcquired?.(adapter)
        reservation?.release()
        return adapter
      } finally {
        if (allocToken) this.adapterSlotReservations.delete(allocToken)
      }
    } finally {
      gate.resolve()
    }
  }

  resolveColdOpenPlanIntent(
    runId: string,
    terminalState: {
      executionId: string
      status: 'completed' | 'failed' | 'canceled' | 'running'
      hasCompletedPactPublishPlan?: boolean | undefined
      completedPactPublishPlanCalls?: readonly AgyCompletedPactPublishPlanCall[] | undefined
      completedPactPublishPlanTokens?: readonly string[] | undefined
    },
    nativeSessionId?: string,
  ): { plan: { nativeId: string; text: string } } | { planUnavailable: true } | undefined {
    if (terminalState.status !== 'completed') return undefined
    const intents = this.conversations.workflowOpenPlanPublishIntents(runId)
    if (intents.length === 0) return undefined
    if (terminalState.hasCompletedPactPublishPlan !== true) {
      return { planUnavailable: true }
    }
    const eligibleIntents = intents.filter(
      (intent) =>
        intent.executionId === undefined ||
        !terminalState.executionId ||
        intent.executionId === terminalState.executionId,
    )
    if (eligibleIntents.length === 0) {
      return { planUnavailable: true }
    }
    const effectiveNativeSessionId =
      nativeSessionId ?? this.conversations.findRun(runId)?.nativeSessionId ?? runId

    if (terminalState.completedPactPublishPlanCalls !== undefined) {
      const expectedRunServerName = buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.lead, runId)
      const legacyServerName = buildAgyPactMcpServerName(runId)
      const serverCalls = terminalState.completedPactPublishPlanCalls.filter((call) => {
        const trimmed = call.serverName.trim()
        return (
          trimmed === expectedRunServerName ||
          trimmed === PACT_MCP_SERVER_NAMES.lead ||
          trimmed === legacyServerName
        )
      })
      if (serverCalls.length === 0) {
        return { planUnavailable: true }
      }
      const latestCall = serverCalls[serverCalls.length - 1]!
      const rawCallId = latestCall.callId?.trim() || undefined
      const rawProgressToken = latestCall.progressToken?.trim() || undefined
      if (!rawCallId && !rawProgressToken) {
        return { planUnavailable: true }
      }
      const callIdKeys = new Set<string>()
      let normalizedCallIdForNativeId: string | undefined
      if (rawCallId) {
        const bareRawCallId = rawCallId.startsWith('call:')
          ? rawCallId.slice('call:'.length)
          : rawCallId
        normalizedCallIdForNativeId = bareRawCallId
        if (rawCallId.startsWith('call:')) {
          callIdKeys.add(rawCallId)
          callIdKeys.add(encodeBoundedOpenPlanCallKey(rawCallId))
          callIdKeys.add(bareRawCallId)
        } else {
          callIdKeys.add(rawCallId)
          callIdKeys.add(`call:${rawCallId}`)
          callIdKeys.add(encodeBoundedOpenPlanCallKey(`call:${rawCallId}`))
        }
      }
      const progressTokenKeys = new Set<string>()
      const provisionalTokenCallKeys = new Set<string>()
      if (rawProgressToken) {
        progressTokenKeys.add(rawProgressToken)
        progressTokenKeys.add(encodeBoundedOpenPlanProgressToken(rawProgressToken))
        provisionalTokenCallKeys.add(`token:${rawProgressToken}`)
        provisionalTokenCallKeys.add(encodeBoundedOpenPlanCallKey(`token:${rawProgressToken}`))
      }
      const matchedIntents = eligibleIntents.filter((intent) => {
        if (
          intent.progressToken !== undefined &&
          rawProgressToken !== undefined &&
          !progressTokenKeys.has(intent.progressToken)
        ) {
          return false
        }
        if (intent.callKey.startsWith('call:')) {
          if (rawCallId !== undefined) {
            return callIdKeys.has(intent.callKey)
          }
          return intent.progressToken !== undefined && progressTokenKeys.has(intent.progressToken)
        }
        if (intent.callKey.startsWith('token:')) {
          return (
            (intent.progressToken !== undefined && progressTokenKeys.has(intent.progressToken)) ||
            provisionalTokenCallKeys.has(intent.callKey)
          )
        }
        if (rawCallId !== undefined) {
          return callIdKeys.has(intent.callKey)
        }
        return intent.progressToken !== undefined && progressTokenKeys.has(intent.progressToken)
      })
      if (matchedIntents.length !== 1) {
        return { planUnavailable: true }
      }
      const matchedIntent = matchedIntents[0]!
      const text = this.conversations.readOpenPlanPublishIntentText(runId, matchedIntent.callKey)
      if (!text || text.trim().length === 0) {
        return { planUnavailable: true }
      }
      const bareCallKey = stripCallKeyPrefix(matchedIntent.callKey)
      const nativeId =
        matchedIntent.nativePlanId ??
        buildBoundedNativePlanId(
          effectiveNativeSessionId,
          matchedIntent.callKey.startsWith('call:')
            ? bareCallKey
            : (normalizedCallIdForNativeId ?? bareCallKey),
        )
      return { plan: { nativeId, text } }
    }

    const rawCompletedTokens = (terminalState.completedPactPublishPlanTokens ?? [])
      .map((token) => token.trim())
      .filter((token) => token.length > 0)
    if (rawCompletedTokens.length === 0) {
      return { planUnavailable: true }
    }
    const completedTokens = new Set<string>()
    for (const raw of rawCompletedTokens) {
      completedTokens.add(raw)
      completedTokens.add(encodeBoundedOpenPlanProgressToken(raw))
      completedTokens.add(encodeBoundedOpenPlanCallKey(`call:${raw}`))
      completedTokens.add(encodeBoundedOpenPlanCallKey(`token:${raw}`))
    }
    const matchedIntents = eligibleIntents.filter((intent) => {
      const bareCallKey = stripCallKeyPrefix(intent.callKey)
      const callKeyMatches = completedTokens.has(intent.callKey) || completedTokens.has(bareCallKey)
      const progressTokenMatches =
        intent.progressToken !== undefined && completedTokens.has(intent.progressToken)
      return callKeyMatches || progressTokenMatches
    })
    if (matchedIntents.length !== 1) {
      return { planUnavailable: true }
    }
    const matchedIntent = matchedIntents[0]!
    const text = this.conversations.readOpenPlanPublishIntentText(runId, matchedIntent.callKey)
    if (!text || text.trim().length === 0) {
      return { planUnavailable: true }
    }
    const bareCallKey = stripCallKeyPrefix(matchedIntent.callKey)
    const nativeId =
      matchedIntent.nativePlanId ?? buildBoundedNativePlanId(effectiveNativeSessionId, bareCallKey)
    return { plan: { nativeId, text } }
  }

  async prepareMarkdown(
    sessionId: string,
    runId: string,
    source: CollaborationDocument,
  ): Promise<void> {
    const row = this.conversations.collaborationDocumentRow(sessionId, source)
    if (row.sourceRunId !== runId) throw new Error('The source Run changed.')
    if (row.projectionPages !== null || row.projectionBasis === 'plain-visible-v1') return
    const existing = this.markdownPreparations.get(source.id)
    if (existing) return existing.task
    if (this.disposed || this.markdownPreparations.size >= 32) {
      throw new Error('Document processing is busy. Try reading again.')
    }
    const expires = Date.now() + 30_000
    const previous = this.markdownTail
    let timedOut = false
    const task = (async () => {
      await previous
      if (this.disposed || Date.now() >= expires) {
        throw new Error('Document preparation timed out. Original content is preserved.')
      }
      const memory = new NativeWorkingMemory().reserve(128 * 1024 * 1024)
      let worker: Worker
      try {
        worker = new Worker(join(__dirname, 'markdown-projection-worker.js'), {
          resourceLimits: {
            maxOldGenerationSizeMb: 96,
            maxYoungGenerationSizeMb: 16,
            stackSizeMb: 8,
          },
        })
      } catch (error) {
        memory.release()
        throw error
      }
      observeWorkerTraffic(
        worker,
        this.ipcTraffic?.collector('utility-markdown'),
        'utility-markdown.request',
        'markdown-utility.reply',
      )
      worker.on('error', () => undefined)
      this.markdownWorker = worker
      const timer = setTimeout(
        () => {
          timedOut = true
          void worker.terminate()
        },
        Math.min(10_000, expires - Date.now()),
      )
      try {
        this.conversations.beginMarkdownProjection(sessionId, source)
        const request = (message: object): Promise<Record<string, unknown>> =>
          new Promise((resolve, reject) => {
            const cleanup = () => {
              worker.off('message', answer)
              worker.off('error', failed)
              worker.off('exit', exited)
            }
            const answer = (reply: Record<string, unknown>) => {
              cleanup()
              if (reply.type === 'error') reject(new Error(String(reply.message)))
              else resolve(reply)
            }
            const failed = (error: Error) => {
              cleanup()
              reject(error)
            }
            const exited = () =>
              failed(new Error('Document processing stopped. Original content is preserved.'))
            worker.once('message', answer)
            worker.once('error', failed)
            worker.once('exit', exited)
            worker.postMessage(message)
          })
        let offset = 0
        while (offset < source.chars) {
          const part = this.conversations.readPage({
            scope: 'collaboration-text',
            sessionId,
            runId,
            document: source,
            offset,
          })
          if (part.scope !== 'collaboration-text' || !part.text.length) {
            throw new Error('The document source has a missing segment.')
          }
          // Markdown worker caps each append segment at 8,192 UTF-16 code units; chunk larger L2 pages safely.
          for (let seg = 0; seg < part.text.length;) {
            let end = Math.min(part.text.length, seg + 8_192)
            if (end < part.text.length && /[\uD800-\uDBFF]/u.test(part.text[end - 1]!)) end -= 1
            // oxlint-disable-next-line no-await-in-loop -- One physical input segment is credited at a time.
            await request({ type: 'append', text: part.text.slice(seg, end) })
            seg = end
          }
          offset += part.text.length
        }
        let pages = 0
        let type: 'compile' | 'next' = 'compile'
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- The Worker sends one bounded page only after the prior page commits.
          const reply = await request({ type })
          if (reply.type === 'complete') break
          if (reply.type !== 'page') throw new Error('Invalid Markdown compiler response.')
          const page = collaborationMarkdownPageSchema.parse(reply.page)
          this.conversations.recordMarkdownPage(sessionId, source, page)
          pages++
          type = 'next'
        }
        this.conversations.sealMarkdownProjection(sessionId, source, pages)
      } finally {
        clearTimeout(timer)
        await worker.terminate()
        if (this.markdownWorker === worker) this.markdownWorker = undefined
        memory.release()
      }
    })().catch((error: unknown) => {
      if (
        !this.disposed &&
        error instanceof Error &&
        (Reflect.get(error, 'code') === 'ERR_WORKER_OUT_OF_MEMORY' ||
          timedOut ||
          /projection exceeded its working stack/u.test(error.message))
      ) {
        this.conversations.usePlainCollaborationProjection(sessionId, source)
      } else {
        throw error
      }
    })
    const preparation = { id: randomUUID(), deadline: expires, task }
    this.markdownPreparations.set(source.id, preparation)
    this.markdownTail = task.catch(() => undefined)
    let status: 'ready' | 'failed' = 'failed'
    try {
      await task
      status = 'ready'
    } finally {
      if (this.markdownPreparations.get(source.id) === preparation) {
        this.markdownPreparations.delete(source.id)
      }
      if (!this.disposed && this.sessions.find(sessionId)) {
        const metadata = this.conversations.metadataPatch(sessionId)
        const patch = conversationPatchSchema.parse({
          version: metadata.version,
          sessionId,
          observation: metadata.observation,
          session: metadata.session,
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
          documentProjection: {
            runId,
            document: source,
            preparationId: preparation.id,
            status,
            ...(status === 'failed'
              ? { message: 'The plan could not be prepared. Try again.' }
              : {}),
          },
        })
        for (const listener of this.listeners) {
          try {
            listener(patch, false)
          } catch {
            // Notification delivery cannot invalidate durable pages.
          }
        }
      }
    }
  }

  async load(
    input: ConversationGetInput,
    allowArchived = false,
  ): Promise<RpcResult<ConversationPage>> {
    const session = this.sessions.find(input.sessionId)
    const project = session && this.projects.find(session.projectId)
    const parent = session?.parentSessionId ? this.sessions.find(session.parentSessionId) : session
    if (!session || !parent || !project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
    }
    const archived = session.status === 'archived' || parent.status === 'archived'
    if (archived && !allowArchived) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
    }
    try {
      if (
        !archived &&
        (input.scope === 'collaboration' || input.scope === 'collaboration-findings')
      ) {
        if (input.scope === 'collaboration') {
          await this.sendAndSteer.awaitSettlingExecution(input.sessionId, input.runId)
        } else {
          await this.gate.awaitSettlingCheckoutExecutions(input.sessionId)
        }
        if (this.disposed) return this.shuttingDown()
        const currentSession = this.sessions.find(input.sessionId)
        if (!currentSession || currentSession.status === 'archived') {
          return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
        }
      }
      if (input.scope === 'collaboration-markdown' && input.basis !== 'plain-visible-v1') {
        const row = this.conversations.collaborationDocumentRow(input.sessionId, input.document)
        if (row.sourceRunId !== input.runId) throw new Error('The source Run changed.')
        if (row.projectionPages === null && row.projectionBasis !== 'plain-visible-v1') {
          if (!input.preparationId) {
            void this.prepareMarkdown(input.sessionId, input.runId, input.document).catch(
              () => undefined,
            )
          }
          const preparation = this.markdownPreparations.get(input.document.id)
          if (!preparation || (input.preparationId && preparation.id !== input.preparationId)) {
            throw new Error('Document preparation is unavailable. Try again.')
          }
          return {
            ok: true,
            value: {
              scope: 'collaboration-markdown-pending',
              sessionId: input.sessionId,
              runId: input.runId,
              document: input.document,
              preparationId: preparation.id,
              deadline: preparation.deadline,
            },
          }
        }
      }
      const page = this.conversations.readPage(input)
      if (archived && page.scope === 'messages') {
        page.header.pendingNativeInteractions = []
        page.header.forkBlocked = true
      }
      if (!archived && page.scope === 'messages') {
        page.header.pendingNativeInteractions = this.interactions.pendingNativeInteractions(
          input.sessionId,
        )
        page.header.forkBlocked = this.gate.forkBlocked(input.sessionId)
        page.header.session = this.gate.decorateSessionActivity(page.header.session)
        page.header.sessionIssues = this.gate.sessionIssues(
          input.sessionId,
          page.header.nativeContexts ?? [],
        )
        const breakerState = this.loopBreakerState(input.sessionId)
        if (breakerState) page.header.loopBreaker = breakerState
        if (input.scope === 'messages') {
          this.recovery.scheduleSteerReceiptCheck(page, input)
          this.recovery.scheduleSessionLoadNativeChecks(page)
        }
      }
      return { ok: true, value: page }
    } catch (error) {
      return {
        ok: false,
        error: {
          code:
            error instanceof StaleConversationCursorError
              ? 'CONFLICT'
              : error instanceof OversizedConversationEntityError
                ? 'VALIDATION'
                : 'INTERNAL',
          message:
            error instanceof StaleConversationCursorError ||
            error instanceof OversizedConversationEntityError
              ? error.message
              : 'Saved conversation history could not be read.',
        },
      }
    }
  }

  async writeImage(input: ImageWriteInput, owner: string): Promise<RpcResult<ImageWriteState>> {
    try {
      if (this.disposed || !this.images) throw new Error('Image input is unavailable.')
      return { ok: true, value: await this.images.write(input, owner) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async chooseImages(
    session: string,
    paths: string[],
    owner: string,
  ): Promise<RpcResult<ConversationImage[]>> {
    try {
      if (this.disposed || !this.images) throw new Error('Image input is unavailable.')
      return { ok: true, value: await this.images.choose(session, paths, owner) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async readImage(input: ImageReadInput, owner: string): Promise<RpcResult<ImageReadPart>> {
    try {
      if (this.disposed || !this.images) throw new Error('Image input is unavailable.')
      return { ok: true, value: await this.images.read(input, owner) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  writeInput(input: ConversationInputWrite, ownerKey: string): RpcResult<ConversationInputState> {
    if (this.disposed) return this.shuttingDown()
    try {
      return { ok: true, value: this.conversations.writeConversationInput(input, ownerKey) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  releaseInputOwner(ownerKey: string): void {
    this.conversations.releaseConversationInputs(ownerKey)
    void this.images?.releaseOwner(ownerKey).catch(() => undefined)
  }

  async readWorkspaceChanges(
    input: WorkspaceChangesReadInput,
  ): Promise<RpcResult<WorkspaceChangesPage>> {
    try {
      if (!this.workspaceChanges) throw new Error('Protected file changes are unavailable.')
      return { ok: true, value: await this.workspaceChanges.readPageAsync(input) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async readWorkspaceChangeFile(
    input: WorkspaceChangeFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    try {
      if (!this.workspaceChanges) throw new Error('Protected file changes are unavailable.')
      return { ok: true, value: await this.workspaceChanges.readFile(input, options) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async undoWorkspaceChanges(
    input: WorkspaceChangesUndoInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.gate.nativeQuitSealed()) return this.quitPrepared()
    try {
      if (!this.workspaceChanges || this.disposed) {
        throw new Error('Protected Undo is unavailable.')
      }
      const runSessionId = this.conversations.findRun(input.changeSetId)?.sessionId
      if (runSessionId && this.gate.hasSessionOperation(runSessionId, true)) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message: 'Wait for active operations in this session to finish before undoing files.',
          },
        }
      }
      const targetPathValue: unknown = Reflect.get(input, 'path')
      const targetPath = typeof targetPathValue === 'string' ? targetPathValue : undefined
      const summary = await this.workspaceChanges.undo(
        input.changeSetId,
        (projectId, canonicalRoot) =>
          this.gate.workspaceRootHasNativeWork(projectId, canonicalRoot),
        targetPath,
        options,
      )
      const patch = this.conversations.recordWorkspaceChanges(summary)
      this.publish(patch)
      return { ok: true, value: patch }
    } catch (error) {
      const run = this.conversations.findRun(input.changeSetId)
      const summary = this.workspaceChanges?.summary(input.changeSetId)
      if (run && summary?.state === 'recovery_required') {
        this.publish(this.conversations.recordWorkspaceChanges(summary))
      }
      return this.sendFailure(error)
    }
  }

  listSessionCheckpoints(input: SessionCheckpointsListInput): RpcResult<SessionCheckpointsList> {
    try {
      if (!this.workspaceChanges) throw new Error('Session Checkpoints are unavailable.')
      return { ok: true, value: this.workspaceChanges.listCheckpoints(input) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async previewSessionCheckpointRestore(
    input: SessionCheckpointRestorePreviewInput,
  ): Promise<RpcResult<SessionCheckpointRestorePreview>> {
    try {
      if (!this.workspaceChanges || this.disposed) {
        throw new Error('Session Checkpoints are unavailable.')
      }
      return {
        ok: true,
        value: await this.workspaceChanges.previewCheckpointRestore(
          input,
          (projectId, canonicalRoot) =>
            this.gate.workspaceRootHasNativeWork(projectId, canonicalRoot),
          (checkpoint) => {
            const session = this.sessions.find(input.sessionId)
            if (!session) return {}
            const context = this.conversations.evaluateCheckpointRestoreContext({
              sessionId: input.sessionId,
              checkpoint,
              settings: session.settings,
              settingsRevision: session.settingsRevision,
            })
            if (session.worktree) {
              const forkEligibility: SessionCheckpointForkEligibility = {
                eligible: false,
                targetMessageId: null,
                reason:
                  'Restore and fork is not supported for isolated worktree Sessions yet. Use Restore without forking instead.',
              }
              return {
                ...context,
                forkEligibility,
              }
            }
            return context
          },
        ),
      }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async restoreSessionCheckpoint(
    input: SessionCheckpointRestoreInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<SessionCheckpointRestoreResult>> {
    if (this.gate.nativeQuitSealed()) return this.quitPrepared()
    try {
      if (!this.workspaceChanges || this.disposed) {
        throw new Error('Session Checkpoints are unavailable.')
      }
      if (this.gate.hasSessionOperation(input.sessionId, true)) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message:
              'Wait for active operations in this session to finish before restoring workspace files.',
          },
        }
      }
      let recordedOutcome:
        | { dividerId?: string | undefined; invalidatedRunIds: string[] }
        | undefined
      const value = await this.workspaceChanges.restoreCheckpoint(
        input,
        (projectId, canonicalRoot) =>
          this.gate.workspaceRootHasNativeWork(projectId, canonicalRoot),
        {
          ...(options?.remoteRestricted ? { remoteRestricted: true } : {}),
          onCommittedInTransaction: (transaction, outcome) => {
            recordedOutcome = this.conversations.recordWorkspaceRestoreOutcomeInTx(transaction, {
              sessionId: input.sessionId,
              targetCheckpointId: outcome.targetCheckpointId,
              protectiveCheckpointId: outcome.protectiveCheckpointId,
              appliedFileCount: outcome.appliedFileCount,
            })
          },
        },
      )
      if (recordedOutcome) {
        const patch = this.conversations.createWorkspaceRestorePatch(
          input.sessionId,
          recordedOutcome,
        )
        if (patch) this.publish(patch)
      }
      return { ok: true, value }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async readSessionDiff(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>> {
    try {
      if (!this.workspaceChanges) throw new Error('Session Diff is unavailable.')
      return { ok: true, value: await this.workspaceChanges.readSessionDiff(input) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async readSessionDiffFile(
    input: SessionDiffFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    try {
      if (!this.workspaceChanges) throw new Error('Session Diff is unavailable.')
      return { ok: true, value: await this.workspaceChanges.readSessionDiffFile(input, options) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async readWorkingTreeDiff(
    input: WorkingTreeDiffReadInput,
  ): Promise<RpcResult<WorkingTreeDiffPage>> {
    try {
      if (!this.workspaceChanges) throw new Error('Working tree diff is unavailable.')
      return { ok: true, value: await this.workspaceChanges.readWorkingTreeDiff(input) }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  async readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    try {
      if (!this.workspaceChanges) throw new Error('Working tree diff is unavailable.')
      return {
        ok: true,
        value: await this.workspaceChanges.readWorkingTreeDiffFile(input, options),
      }
    } catch (error) {
      return this.sendFailure(error)
    }
  }

  setInterests(sessionIds: string[]): RpcResult<{ ready: true }> {
    if (this.disposed) return this.shuttingDown()
    const input = conversationInterestsSchema.safeParse({ sessionIds })
    if (!input.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a bounded set of Sessions.' },
      }
    }
    for (const owner of this.skillDiscoveries.values()) {
      if (!input.data.sessionIds.includes(owner.sessionId)) {
        this.skills.cancelSkillCatalog(owner.sessionId)
      }
    }
    for (const id of this.steerReceiptChecks.keys()) {
      if (!input.data.sessionIds.includes(id)) this.steerReceiptChecks.delete(id)
    }
    for (const id of this.probedSteerReceiptRuns.keys()) {
      if (!input.data.sessionIds.includes(id)) this.probedSteerReceiptRuns.delete(id)
    }
    for (const [key, check] of this.nativeChecks.entries()) {
      const checkSessionId =
        check.receiptSessionId ?? (check.silent ? key.split(':')[0] : undefined)
      if (checkSessionId && !input.data.sessionIds.includes(checkSessionId)) {
        check.controller.abort()
      }
    }
    this.interestedSessionIds = new Set(input.data.sessionIds)
    return { ok: true, value: { ready: true } }
  }

  createStreamTrace(run: AgentRun, owner: NativeObservation): OwnedStreamTrace | undefined {
    try {
      const reservation = owner.archiver.archiveMemory.reserve(8192)
      const startedAt = performance.now()
      return {
        startedAt,
        expiresAt: startedAt + STREAM_TRACE_TTL_MS,
        reservation,
        data: {
          runId: run.id,
          sessionId: run.sessionId,
          generationSha256: createHash('sha256').update(owner.generation).digest('hex'),
          capturedAfterMs: 0,
          state: 'active',
          nativeBound: false,
          invalid: false,
          outputFailed: false,
          loop: {
            text: 0,
            reasoning: 0,
            bytes: 0,
            foreignThread: 0,
            foreignTurn: 0,
            missingIdentity: 0,
            firstMs: null,
            lastMs: null,
          },
          normalized: { text: 0, reasoning: 0, bytes: 0, current: 0, archived: 0, lastMs: null },
          publication: { attempts: 0, suppressed: 0, published: 0, lastMs: null },
          foregroundBuffer: null,
          archiveBuffer: null,
          transport: null,
        },
      }
    } catch {
      return undefined
    }
  }

  currentStreamTrace(owner: NativeObservation): OwnedStreamTrace | undefined {
    const trace = owner.streamTrace
    if (!trace) return undefined
    if (
      performance.now() >= trace.expiresAt ||
      this.nativeObservations.get(trace.data.runId) !== owner
    ) {
      trace.reservation.release()
      owner.streamTrace = undefined
      return undefined
    }
    const elapsed = Math.floor(performance.now() - trace.startedAt)
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) trace.data.invalid = true
    else trace.data.capturedAfterMs = elapsed
    return trace
  }

  bumpStreamTrace(
    trace: OwnedStreamTrace,
    group: Record<string, number | null>,
    key: string,
    amount = 1,
  ): void {
    if (trace.data.invalid) return
    const value = group[key]
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      !Number.isSafeInteger(value + amount)
    ) {
      trace.data.invalid = true
      return
    }
    group[key] = value + amount
  }

  observeNativeDelta(owner: NativeObservation, value: NativeLoopDeltaObservation): void {
    const trace = this.currentStreamTrace(owner)
    if (!trace || trace.data.invalid) return
    if (
      !['text', 'reasoning'].includes(value.kind) ||
      !Number.isSafeInteger(value.bytes) ||
      value.bytes <= 0
    ) {
      trace.data.invalid = true
      return
    }
    if (value.identity !== 'matched') {
      const key = {
        foreign_thread: 'foreignThread',
        foreign_turn: 'foreignTurn',
        missing_identity: 'missingIdentity',
      }[value.identity]
      this.bumpStreamTrace(trace, trace.data.loop, key)
      return
    }
    this.bumpStreamTrace(trace, trace.data.loop, value.kind)
    this.bumpStreamTrace(trace, trace.data.loop, 'bytes', value.bytes)
    trace.data.loop.firstMs ??= trace.data.capturedAfterMs
    trace.data.loop.lastMs = trace.data.capturedAfterMs
  }

  observeNormalizedDelta(
    owner: NativeObservation,
    event: NormalizedAgentEvent,
    archived: boolean,
  ): void {
    if (event.type !== 'text.delta' && event.type !== 'reasoning.summary.delta') return
    if (!event.text.length) return
    const trace = this.currentStreamTrace(owner)
    if (!trace || trace.data.invalid) return
    this.bumpStreamTrace(
      trace,
      trace.data.normalized,
      event.type === 'text.delta' ? 'text' : 'reasoning',
    )
    this.bumpStreamTrace(
      trace,
      trace.data.normalized,
      'bytes',
      Buffer.byteLength(event.text, 'utf8'),
    )
    this.bumpStreamTrace(trace, trace.data.normalized, archived ? 'archived' : 'current')
    trace.data.normalized.lastMs = trace.data.capturedAfterMs
  }

  projectStreamTrace(
    owner: NativeObservation,
    foreground?: AgentStreamBuffer,
  ): ConversationStreamTrace | undefined {
    const trace = this.currentStreamTrace(owner)
    if (!trace) return undefined
    try {
      const execution = this.activeExecutions.get(trace.data.sessionId)
      const buffer =
        foreground ?? (execution?.run.id === trace.data.runId ? execution.streamBuffer : undefined)
      if (buffer) trace.data.foregroundBuffer = buffer.diagnostics()
      if (owner.archiver.archiveBuffer) {
        trace.data.archiveBuffer = owner.archiver.archiveBuffer.diagnostics()
      }
      trace.data.outputFailed = Boolean(owner.archiver.outputFailure)
      const run = this.conversations.findRun(trace.data.runId)
      trace.data.nativeBound = Boolean(run?.nativeSessionId && run.nativeTurnId)
      if (
        owner.adapter instanceof CodexAgentAdapter &&
        typeof owner.adapter.diagnostics === 'function'
      ) {
        const facts = owner.adapter.diagnostics()
        trace.data.transport = {
          queuedMessages: facts.queuedMessages,
          queuedInboundBytes: facts.queuedInboundBytes,
          stdoutPaused: facts.stdoutPaused,
          open: facts.open,
        }
      }
      const parsed = conversationStreamTraceSchema.safeParse(trace.data)
      if (!parsed.success) {
        trace.reservation.release()
        owner.streamTrace = undefined
        return undefined
      }
      return parsed.data
    } catch {
      trace.reservation.release()
      owner.streamTrace = undefined
      return undefined
    }
  }

  retireStreamTrace(owner: NativeObservation, foreground?: AgentStreamBuffer): void {
    const snapshot = this.projectStreamTrace(owner, foreground)
    const trace = owner.streamTrace
    owner.streamTrace = undefined
    if (!snapshot || !trace) return
    try {
      snapshot.state =
        this.conversations.findRun(snapshot.runId)?.nativeEffectsState === 'settled'
          ? 'settled'
          : 'retired'
      this.lastSettledStreamTrace?.reservation.release()
      trace.data = snapshot
      this.lastSettledStreamTrace = trace
    } catch {
      trace.reservation.release()
    }
  }

  streamTraceProjections(): ConversationStreamTrace[] {
    const result: ConversationStreamTrace[] = []
    for (const owner of this.nativeObservations.values()) this.currentStreamTrace(owner)
    for (const execution of this.activeExecutions.values()) {
      const owner = this.nativeObservations.get(execution.run.id)
      const trace = owner && this.projectStreamTrace(owner, execution.streamBuffer)
      if (trace) result.push(trace)
    }
    const last = this.lastSettledStreamTrace
    if (last && performance.now() >= last.expiresAt) {
      last.reservation.release()
      this.lastSettledStreamTrace = undefined
    } else if (last && !result.some((trace) => trace.runId === last.data.runId)) {
      result.push(structuredClone(last.data))
    }
    return result
  }

  diagnostics() {
    return {
      interestedSessionIds: [...this.interestedSessionIds],
      streamTraces: this.streamTraceProjections(),
      interestedSessions: this.interestedSessionIds.size,
      suppressedProgress: this.suppressedProgress,
      publishedProgress: this.publishedProgress,
      activeExecutions: this.activeExecutions.size,
      pendingStreamItems: [...this.activeExecutions.values()].reduce(
        (sum, owner) => sum + (owner.streamBuffer?.diagnostics().pendingItems ?? 0),
        0,
      ),
      nativeForks: this.nativeForks.size,
      forkPreparations: this.forkPreparations.size,
      preparingExecutions: this.preparingSends.size + this.preparingContinuations.size,
      adapterSlots: this.adapters.size,
    }
  }

  recordUnrecordedArchiveFailure(runId: string, sessionId: string, error: unknown): void {
    if (this.unrecordedArchiveFailures.size >= 64 && !this.unrecordedArchiveFailures.has(runId)) {
      this.unrecordedArchiveFailureOverflow = true
      const oldest = this.unrecordedArchiveFailures.keys().next().value
      if (oldest !== undefined) this.unrecordedArchiveFailures.delete(oldest)
    }
    this.unrecordedArchiveFailures.set(runId, { sessionId, error })
  }

  subscribe(listener: (patch: ConversationPatch, progress: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribeNotifications(listener: (event: SessionNotificationEvent) => void): () => void {
    this.notificationListeners.add(listener)
    return () => this.notificationListeners.delete(listener)
  }

  private readonly drainingSessionPublications = new Set<string>()

  private drainPendingStreamPublications(sessionId: string, beforeSequence: number): void {
    if (this.drainingSessionPublications.has(sessionId)) return
    this.drainingSessionPublications.add(sessionId)
    try {
      const buffers = new Set<AgentStreamBuffer>()
      for (const execution of this.activeExecutions.forSession(sessionId)) {
        if (execution.streamBuffer) buffers.add(execution.streamBuffer)
      }
      for (const owner of this.nativeObservations.values()) {
        if (owner.archiver.sessionId !== sessionId) continue
        buffers.add(owner.archiver.foregroundBuffer)
        if (owner.archiver.archiveBuffer) buffers.add(owner.archiver.archiveBuffer)
      }
      while (buffers.size > 0) {
        let earliestBuffer: AgentStreamBuffer | undefined
        let earliestSeq: number | undefined
        for (const buffer of buffers) {
          const seq = buffer.peekNextCommittedSequence()
          if (seq === undefined || seq >= beforeSequence) continue
          if (earliestSeq === undefined || seq < earliestSeq) {
            earliestSeq = seq
            earliestBuffer = buffer
          }
        }
        if (!earliestBuffer) break
        if (!earliestBuffer.publishNextCommitted()) {
          buffers.delete(earliestBuffer)
        }
      }
    } finally {
      this.drainingSessionPublications.delete(sessionId)
    }
  }

  publish(
    patch: ConversationPatch | undefined,
    progress = false,
    streamOwner?: NativeObservation,
  ): void {
    if (!patch || this.disposed) return
    const streamTrace = progress && streamOwner ? this.currentStreamTrace(streamOwner) : undefined
    if (streamTrace) this.bumpStreamTrace(streamTrace, streamTrace.data.publication, 'attempts')
    let notificationEvents: SessionNotificationEvent[] = []
    try {
      if (this.nativeObservations.size > 0) {
        patch.session = this.gate.decorateSessionActivity(patch.session)
      }
      if (!progress) {
        this.archiveAndQuit.nativeMetadataChanged()
        this.collaboration.schedulePendingRoutedContinuations()
        patch.forkBlocked = this.gate.forkBlocked(patch.sessionId)
        if (patch.nativeContexts !== undefined) {
          patch.sessionIssues = this.gate.sessionIssues(patch.sessionId, patch.nativeContexts)
        }
        const collaboration = this.conversations.collaboration(patch.sessionId)
        const notification = collaboration
          ? this.collaboration.collaborationNotification(collaboration)
          : undefined
        if (notification) patch.collaborationNotification = notification
        patch.pendingNativeInteractions = this.interactions.pendingNativeInteractions(
          patch.sessionId,
        )
        patch.pendingRoutedContinuation = this.conversations.hasPendingRoutedContinuation(
          patch.sessionId,
        )
        if (patch.loopBreaker === undefined) {
          const breakerState = this.loopBreakerState(patch.sessionId)
          if (breakerState) patch.loopBreaker = breakerState
        }
        if (
          this.notificationListeners.size > 0 &&
          !this.disposed &&
          !this.gate.nativeQuitSealed()
        ) {
          notificationEvents = this.notificationProjector.observe(patch, false)
        }
        boundConversationPatchToBudget(patch)
      }
      this.drainPendingStreamPublications(patch.sessionId, patch.observation.sequence)
    } catch {
      // Non-authoritative projection enrichment must never abort post-commit lifecycle work.
      return
    }
    if (progress && !this.interestedSessionIds.has(patch.sessionId)) {
      if (streamTrace) {
        this.bumpStreamTrace(streamTrace, streamTrace.data.publication, 'suppressed')
        streamTrace.data.publication.lastMs = streamTrace.data.capturedAfterMs
      }
      this.suppressedProgress += 1
      return
    }
    if (progress) {
      if (streamTrace) {
        this.bumpStreamTrace(streamTrace, streamTrace.data.publication, 'published')
        streamTrace.data.publication.lastMs = streamTrace.data.capturedAfterMs
      }
      this.publishedProgress += 1
    }
    this.notifyListeners(this.listeners, patch, progress)
    if (!this.disposed && !this.gate.nativeQuitSealed()) {
      for (const event of notificationEvents) {
        this.notifyListeners(this.notificationListeners, event)
      }
    }
  }

  recoveryResult(sessionId: string): RpcResult<ConversationPatch> {
    const patch = this.conversations.contextPatch(sessionId)
    this.publish(patch)
    return { ok: true, value: patch }
  }

  loopBreakerFor(sessionId: string): LoopCircuitBreaker {
    return loopBreakerForSession(this, sessionId)
  }
  loopBreakerState(sessionId: string): LoopBreakerState | undefined {
    return loopBreakerStateForSession(this, sessionId)
  }
  observeBreakerEvent(
    sessionId: string,
    runId: string,
    roleId: string,
    roleSlug: string,
    event: NormalizedAgentEvent,
  ): void {
    observeSessionBreakerEvent(this, sessionId, runId, roleId, roleSlug, event)
  }
  clearLoopBreakerRun(sessionId: string, runId: string): void {
    clearSessionLoopBreakerRun(this, sessionId, runId)
  }
  observeBreakerDelegationSettlement(
    sessionId: string,
    delegationId: string,
    roleSlug: string,
    outcome: 'completed' | 'failed',
    options?: {
      readonly fanoutBatchId?: string | null | undefined
      readonly transientStartupFailure?: boolean | undefined
    },
  ): boolean {
    return observeSessionBreakerDelegationSettlement(
      this,
      sessionId,
      delegationId,
      roleSlug,
      outcome,
      options,
    )
  }
  abortActiveExecutionsForAutoPause(sessionId: string): void {
    abortActiveExecutionsForSessionAutoPause(this, sessionId)
  }
  resetBreakerOnUserInput(sessionId: string): void {
    resetSessionLoopBreakerOnUserInput(this, sessionId)
  }
  clearSessionBreaker(sessionId: string): void {
    this.loopBreakers.delete(sessionId)
    const prefix = `${sessionId}:`
    for (const key of this.recentCompactions.keys()) {
      if (key.startsWith(prefix)) this.recentCompactions.delete(key)
    }
  }
  getSessionUsage(input: SessionUsageGetInput): RpcResult<SessionUsageSnapshot> {
    return readSessionUsageWithCompactions(this, input)
  }
  respondLoopBreaker(input: LoopBreakerActionInput): RpcResult<LoopBreakerActionResult> {
    return respondSessionLoopBreaker(this, input)
  }
  getLoopBreakerTelemetrySnapshot(sessionId: string | null) {
    return readSessionLoopBreakerTelemetry(this, sessionId)
  }
}

export { boundConversationPatchToBudget }
