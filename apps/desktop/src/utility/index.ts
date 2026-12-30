import { randomUUID } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'

import {
  runtimeStartupFailureAckSchema,
  runtimeStartupFailureSchema,
  utilityEventSchema,
  utilityRequestSchema,
  utilityResponseSchema,
  workspaceStorageRootSchema,
  worktreesRootCandidatesSchema,
} from '@pact/contracts'
import {
  DatabaseOpenError,
  PactDatabase,
  workspaceArchiveBlocked,
  readSessionAssistantBatchedHeads,
  readSessionAssistantCitationSignature,
  readSessionAssistantCitationSnapshot,
  readSessionAssistantFullMessageText,
  readSessionAssistantGiantMessageHeadAndTail,
  readSessionAssistantGiantMessageSlice,
  readSessionAssistantMessageHeaderPage,
  resolveSessionCitationScopes,
} from '@pact/persistence'
import {
  hasLogicalIpcFixtureNonce,
  LogicalIpcWorkerTraffic,
} from '@pact/shared/logical-ipc-traffic'

import type { SessionWorkspaceRootResolver } from './session-workspace/session-workspace-root'

import { closeDiagnostics, receiveDiagnostic, recordDiagnostic } from '../diagnostics/utility-log'
import { AppUpdates } from './app-updates/app-updates'
import { CodeIntelligenceService } from './code-intelligence/code-intelligence-service'
import {
  configureDefaultAgyStorageTransport,
  ElectronParentPortAgyStorageTransport,
} from './conversation/agy-storage-runner'
import { Conversation } from './conversation/conversation'
import { ConversationImages } from './conversation/conversation-images'
import { UtilityDiagnosticLogClient } from './conversation/diagnostic-log-client'
import { configureLocalTelemetryTracker } from './conversation/local-telemetry-tracker'
import {
  nativeWorkingMemoryCapacities,
  nativeWorkingMemoryDiagnostics,
} from './conversation/native-working-memory'
import { DefaultSessionSettings } from './default-session-settings/default-session-settings'
import { configureOwnedProcessGroups, reclaimOrphanedWindowsReceipts } from './owned-process-group'
import { ProjectCatalog } from './project-catalog/project-catalog'
import { ProjectFileReader } from './project-file/project-file-reader'
import { SessionCitedExternalPathIndex } from './project-file/session-cited-external-paths'
import { ProviderUsage } from './provider-usage/provider-usage'
import { dispatchUtilityRpcRequest } from './rpc-dispatcher'
import { RuntimePreparation } from './runtime-preparation/runtime-preparation'
import { SearchBackfillCoordinator } from './search/search-backfill-coordinator'
import { WorkspaceFileSearch } from './search/workspace-file-search'
import { WorkspaceSearchService } from './search/workspace-search-service'
import { SessionWorkspace } from './session-workspace/session-workspace'
import {
  SessionWorktreeError,
  SessionWorktreeManager,
} from './session-worktree/session-worktree-manager'
import { WorktreeDeliveryService } from './session-worktree/worktree-delivery-service'
import { ProjectScriptsService } from './terminal/project-scripts-service'
import { TerminalManager, type TerminalDisposeSummary } from './terminal/terminal-manager'
import { UtilityDirectoryFileClient } from './workspace-changes/directory-file-client'
import { GitLockPool } from './workspace-changes/git-lock-pool'
import { WorkspaceChangeError, WorkspaceChanges } from './workspace-changes/workspace-changes'

const parentPort = process.parentPort

function isRetryableUnconfirmedProcessError(error: unknown): boolean {
  let current: unknown = error
  const seen = new Set<unknown>()
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    if (
      Reflect.get(current, 'code') === 'unconfirmed_process' &&
      Reflect.get(current, 'retryable') === true
    ) {
      return true
    }
    current = Reflect.get(current, 'cause')
  }
  return false
}

const databaseFile = process.argv[2]
const migrationsFolder = process.argv[3]
const workspaceStorageRoot = workspaceStorageRootSchema.parse(process.argv[5])
const worktreeRoots = worktreesRootCandidatesSchema.parse(process.argv.slice(10).filter(Boolean))
let database: PactDatabase | undefined
let conversation: Conversation | undefined
let workspaceChanges: WorkspaceChanges | undefined
let directoryFiles: UtilityDirectoryFileClient | undefined
let diagnosticLogsClient: UtilityDiagnosticLogClient | undefined
let agyStorageTransportOwner: ElectronParentPortAgyStorageTransport | undefined
let codeIntelligenceOwner: CodeIntelligenceService | undefined
let runtimePreparationOwner: RuntimePreparation | undefined
let providerUsageOwner: ProviderUsage | undefined
let terminalManagerOwner: TerminalManager | undefined
let sessionWorktreesOwner: SessionWorktreeManager | undefined
let worktreeDeliveryOwner: WorktreeDeliveryService | undefined
let searchBackfillOwner: SearchBackfillCoordinator | undefined
let workspaceFileSearchOwner: WorkspaceFileSearch | undefined
let eventLoopProbe: ReturnType<typeof monitorEventLoopDelay> | undefined
let resourceHighWater = 0
let workerTraffic: LogicalIpcWorkerTraffic | undefined

if (!parentPort) throw new Error('Pact utility runtime requires an Electron parent port')
if (
  !databaseFile ||
  !migrationsFolder ||
  !workspaceStorageRoot ||
  !isAbsolute(workspaceStorageRoot)
) {
  throw new Error('Pact utility runtime requires database, migration and private workspace paths')
}
if (
  databaseFile === ':memory:' &&
  !/^pact-workspace-memory-[a-f\d-]{36}$/u.test(basename(workspaceStorageRoot))
)
  throw new Error('Memory-only workspace storage requires an owned temporary directory.')
if (worktreeRoots.some((root) => !isAbsolute(root))) {
  throw new Error('Pact utility runtime requires an absolute worktrees root path')
}
if (databaseFile === ':memory:' && worktreeRoots.length > 0) {
  throw new Error('Memory-only workspace storage cannot configure an external worktrees root.')
}

function performanceSnapshot(
  openedDatabase: PactDatabase,
): import('@pact/contracts').RuntimeHealth['performance'] {
  const probe = eventLoopProbe
  const sqlite = openedDatabase.performanceDiagnostics()
  if (!probe || !sqlite) return undefined
  const resources = process.getActiveResourcesInfo()
  resourceHighWater = Math.max(resourceHighWater, resources.length)
  const activeResources: Record<string, number> = {}
  const resourceCapacityExceeded =
    resources.length > 256 || resources.some((name) => name.length > 64)
  if (!resourceCapacityExceeded)
    for (const name of resources) activeResources[name] = (activeResources[name] ?? 0) + 1
  const eventLoopSamples = probe.count
  const eventLoopLagP95Ms = eventLoopSamples
    ? Math.max(0, probe.percentile(95) / 1_000_000 - 10)
    : 0
  probe.reset()
  return {
    ...sqlite,
    eventLoopLagP95Ms,
    eventLoopSamples,
    activeResources,
    resourceHighWater,
    resourceCapacityExceeded,
    nativeMemory: nativeWorkingMemoryDiagnostics(),
    nativeMemoryCapacities: nativeWorkingMemoryCapacities(),
  }
}

async function bootstrap(
  runtimeDatabaseFile: string,
  runtimeMigrationsFolder: string,
  runtimeWorkspaceStorageRoot: string,
  worktreesRootCandidates: string[],
): Promise<void> {
  if (process.platform === 'win32') {
    const windowsBridgeExecutable = process.argv[7]
    if (!windowsBridgeExecutable || !isAbsolute(windowsBridgeExecutable))
      throw new Error('Windows native work requires its installed process owner.')
    configureOwnedProcessGroups({
      windowsBridgeExecutable,
      receiptDirectory: join(runtimeWorkspaceStorageRoot, 'native-process-receipts'),
    })
  }
  recordDiagnostic({ operation: 'utility', phase: 'started' })
  const measurementRoot = process.env.PACT_E2E_ROOT
  const measurePerformance = Boolean(
    measurementRoot &&
    hasLogicalIpcFixtureNonce(process.env) &&
    runtimeDatabaseFile !== ':memory:' &&
    (await realpath(dirname(runtimeDatabaseFile))) === (await realpath(measurementRoot)),
  )
  const openedDatabase = await PactDatabase.open({
    filePath: runtimeDatabaseFile,
    migrationsFolder: runtimeMigrationsFolder,
    measurePerformance,
  })
  database = openedDatabase
  if (process.platform === 'win32') {
    // Runs after DB open with a single bounded 2s deadline before any provider process starts.
    // No SQLite table currently persists DecisionWindowsPhysicalWitness; if durable witness
    // persistence is added, collect unretired witness receipt IDs here before calling reclaim.
    await reclaimOrphanedWindowsReceipts(undefined, {
      activeReceiptIds: new Set<string>(),
      deadlineAt: Date.now() + 2_000,
    }).catch(() => undefined)
  }
  if (measurePerformance) {
    workerTraffic = new LogicalIpcWorkerTraffic(
      [
        'utility-markdown',
        'utility-image',
        'utility-native-json',
        'utility-native-fork',
        'utility-terminal',
      ],
      randomUUID(),
    )
    eventLoopProbe = monitorEventLoopDelay({ resolution: 10 })
    eventLoopProbe.enable()
  }
  const directoryOwner = new UtilityDirectoryFileClient(parentPort)
  directoryFiles = directoryOwner
  const diagnosticLogOwner = new UtilityDiagnosticLogClient(parentPort)
  diagnosticLogsClient = diagnosticLogOwner

  const gitLockPool = new GitLockPool(
    (message) => new WorkspaceChangeError('WORKSPACE_BUSY', message),
  )
  const resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = (session, project) =>
    sessionWorktrees.resolveSessionWorkspaceRoot(session, project)
  workspaceChanges = new WorkspaceChanges(
    openedDatabase.workspaceChangesRepository,
    openedDatabase.sessionRepository,
    openedDatabase.projectCatalogRepository,
    runtimeWorkspaceStorageRoot,
    runtimeDatabaseFile,
    resolveSessionWorkspaceRoot,
    gitLockPool,
  )
  const workspaceOwner = workspaceChanges
  const hasActiveWorkInRoot = (projectId: string, canonicalRoot: string) =>
    conversation?.hasActiveWorkInWorkspaceRoot(projectId, canonicalRoot) ||
    workspaceOwner.hasActiveOrUnsettledWorkInRoot(projectId, canonicalRoot)
  const sessionWorktrees = new SessionWorktreeManager({
    hasActiveWriteWorkInRoot: (projectId, canonicalRoot) =>
      conversation?.hasActiveWriteLeaseInRoot(canonicalRoot) ||
      workspaceOwner.hasActiveOrUnsettledWorkInRoot(projectId, canonicalRoot),
    workspaceChanges: workspaceOwner,
    evictWorktreeAdapters: async (topLevel) =>
      conversation?.evictIdleAdaptersForCwd(topLevel) ?? { drained: false },
    onWorkspacePromoted: async (family) => conversation?.workspacePromoted(family),
    projects: openedDatabase.projectCatalogRepository,
    sessions: openedDatabase.sessionRepository,
    worktrees: openedDatabase.sessionWorktreeRepository,
    storageRoot: runtimeWorkspaceStorageRoot,
    worktreesRootCandidates,
    onWorktreesRootFallback: (code) => {
      recordDiagnostic({
        operation: 'utility',
        phase: 'failed',
        level: 'warn',
        blockingReason: 'worktrees_root_fallback',
        code,
      })
    },
    lockPool: gitLockPool,
    assertSessionIdleForWorkspaceSwitch: (sessionId) => {
      if (
        conversation?.isQuitSealed() ||
        conversation?.isTerminalQuitSealed() ||
        conversation?.hasActiveSessionWork(sessionId)
      ) {
        throw new SessionWorktreeError(
          'WORKSPACE_BUSY',
          'Wait for active work in this Session to finish before changing its workspace.',
        )
      }
      const existingWt = openedDatabase.sessionWorktreeRepository.findForSession(sessionId, {
        includeRemoved: true,
      })
      if (existingWt && terminalManagerOwner?.hasActiveTerminalsForWorktree(existingWt.id)) {
        throw new SessionWorktreeError(
          'WORKSPACE_BUSY',
          'Close open terminals in this worktree before changing its workspace.',
        )
      }
    },
    hasActiveWorkInWorktree: (worktreeId) =>
      Boolean(
        terminalManagerOwner?.hasActiveTerminalsForWorktree(worktreeId) ||
        worktreeDeliveryOwner?.hasActiveWriteForWorktree(worktreeId),
      ),
    onWorktreeStatusChanged: (rootSessionId, action) => {
      workspaceFileSearchOwner?.invalidateAll()
      conversation?.refreshSessionWorktreeMetadata(rootSessionId, action)
    },
    onSessionWorkspaceSwitched: (sessionId, previousWorktreePath) => {
      if (previousWorktreePath) workspaceFileSearchOwner?.invalidateRoot(previousWorktreePath)
      else workspaceFileSearchOwner?.invalidateAll()
      conversation?.handleSessionWorkspaceSwitched(sessionId, previousWorktreePath)
    },
  })
  sessionWorktreesOwner = sessionWorktrees
  await sessionWorktrees.initialize()
  const worktreeDelivery = new WorktreeDeliveryService({
    projects: openedDatabase.projectCatalogRepository,
    sessions: openedDatabase.sessionRepository,
    worktrees: openedDatabase.sessionWorktreeRepository,
    manager: sessionWorktrees,
    lockPool: gitLockPool,
    isQuitSealed: () =>
      Boolean(conversation?.isTerminalQuitSealed() || conversation?.isQuitSealed()),
    isSessionBlockedByArchive: (sessionId) =>
      Boolean(conversation?.isSessionBlockedByArchive(sessionId)),
    hasActiveWorkInRoot,
    onWorktreeChanged: (rootSessionId) => {
      workspaceFileSearchOwner?.invalidateAll()
      conversation?.refreshSessionWorktreeMetadata(rootSessionId)
    },
  })
  worktreeDeliveryOwner = worktreeDelivery
  workspaceOwner.setExternalRootBusyChecker((canonicalRoot) =>
    sessionWorktrees.hasActiveOperationOverlappingRoot(canonicalRoot),
  )
  for (const summary of await workspaceOwner.initialize()) {
    if (summary.fileCount === 0 && summary.state === 'mixed' && summary.undoUnavailableReason) {
      openedDatabase.conversationRepository.recordWorkspaceRecordingUnavailable(
        summary.runId,
        summary.undoUnavailableReason,
      )
    } else {
      openedDatabase.conversationRepository.recordWorkspaceChanges(summary)
    }
  }

  const runtimePreparation = new RuntimePreparation(openedDatabase.runtimePreparationRepository, {
    discoverShellPath: true,
  })
  runtimePreparationOwner = runtimePreparation
  const codeIntelligence = new CodeIntelligenceService(
    openedDatabase,
    sessionWorktrees,
    runtimePreparation,
    (event) => {
      parentPort.postMessage(utilityEventSchema.parse(event))
    },
  )
  codeIntelligenceOwner = codeIntelligence
  void runtimePreparation.prepareEnvironment().catch(() => undefined)
  const providerUsage = new ProviderUsage(runtimePreparation, runtimeWorkspaceStorageRoot)
  providerUsageOwner = providerUsage
  const defaultSessionSettings = new DefaultSessionSettings(
    runtimePreparation,
    openedDatabase.defaultSessionSettingsRepository,
  )
  const projectCatalog = new ProjectCatalog(
    openedDatabase.projectCatalogRepository,
    openedDatabase.sessionRepository,
    resolveSessionWorkspaceRoot,
    openedDatabase.sessionWorktreeRepository,
  )
  await projectCatalog.reconcileProjectKinds()
  const internalBlockedRoots = [
    ...new Set([
      runtimeWorkspaceStorageRoot,
      ...(runtimeDatabaseFile !== ':memory:'
        ? [join(dirname(runtimeDatabaseFile), 'backups')]
        : []),
    ]),
  ]
  const sessionCitedExternalPaths = new SessionCitedExternalPathIndex({
    resolveScopes: (sessionId) => resolveSessionCitationScopes(openedDatabase.drizzle, sessionId),
    readSignature: (sessionId) =>
      readSessionAssistantCitationSignature(openedDatabase.drizzle, sessionId),
    readSnapshot: (sessionId) =>
      readSessionAssistantCitationSnapshot(openedDatabase.drizzle, sessionId),
    readHeaderPage: (scopeSessionId, beforeSequence, limit) =>
      readSessionAssistantMessageHeaderPage(
        openedDatabase.drizzle,
        scopeSessionId,
        beforeSequence,
        limit,
      ),
    readBatchedHeads: (messageIds) =>
      readSessionAssistantBatchedHeads(openedDatabase.drizzle, messageIds),
    readFullMessage: (messageId) =>
      readSessionAssistantFullMessageText(openedDatabase.drizzle, messageId),
    readGiantHeadAndTail: (messageId) =>
      readSessionAssistantGiantMessageHeadAndTail(openedDatabase.drizzle, messageId),
    readGiantSlice: (messageId, byteOffset, requestBytes) =>
      readSessionAssistantGiantMessageSlice(
        openedDatabase.drizzle,
        messageId,
        byteOffset,
        requestBytes,
      ),
  })
  const projectFileReader = new ProjectFileReader(
    openedDatabase.sessionRepository,
    openedDatabase.projectCatalogRepository,
    (input, signal) => directoryOwner.run(input, signal),
    resolveSessionWorkspaceRoot,
    {
      listProjectWorktreePaths: (projectId) =>
        sessionWorktrees.listWorktreePathsForProject(projectId),
      listProjectWorktrees: (projectId) =>
        openedDatabase.sessionWorktreeRepository
          .listForProject(projectId)
          .filter(
            (item) =>
              item.removedAt === null && (item.status === 'active' || item.status === 'preserved'),
          )
          .map(({ id, canonicalPath, branchName }) => ({
            id,
            canonicalPath,
            branchName,
          })),
      internalBlockedRoots,
      getInternalBlockedRoots: () => sessionWorktrees.blockedInternalRoots(),
      isManagedWorktreePath: (path) => sessionWorktrees.isManagedWorktreePath(path),
      isSessionCitedExternalPath: (sessionId, localPath, checkOptions) =>
        sessionCitedExternalPaths.isCitedExternalPath(sessionId, localPath, checkOptions),
      clearCitationCache: () => sessionCitedExternalPaths.clear(),
    },
  )
  const sessionWorkspace = new SessionWorkspace(
    openedDatabase.projectCatalogRepository,
    openedDatabase.sessionRepository,
    defaultSessionSettings,
    (sessionId) => conversation?.sessionTitleChanged(sessionId),
    () => conversation?.nativeMetadataChanged(),
    resolveSessionWorkspaceRoot,
    sessionWorktrees,
    (sessionId) => conversation?.liveBackgroundAgentForSession(sessionId),
    (event) => conversation?.publishSessionCatalogPush(event),
  )
  const images = new ConversationImages(
    openedDatabase.conversationRepository,
    runtimeWorkspaceStorageRoot,
    workerTraffic,
  )
  await images.initialize()
  const agyStorageTransport = new ElectronParentPortAgyStorageTransport(parentPort)
  agyStorageTransportOwner = agyStorageTransport
  configureDefaultAgyStorageTransport(agyStorageTransport)
  const rawTerminalHelperArg = process.argv[8]
  const terminalHelperExecutablePath =
    rawTerminalHelperArg && isAbsolute(rawTerminalHelperArg) ? rawTerminalHelperArg : undefined
  const terminalManager = new TerminalManager({
    projectCatalog: openedDatabase.projectCatalogRepository,
    helperExecutablePath: terminalHelperExecutablePath,
    traffic: workerTraffic?.collector('utility-terminal'),
    resolveTerminalTarget: (projectId, sessionId, target) => {
      const project = openedDatabase.projectCatalogRepository.find(projectId)
      if (!project) {
        return { cwd: '', worktreeId: null, worktreeBranch: null }
      }
      if (target === 'main_directory' || !sessionId) {
        return { cwd: project.directoryPath, worktreeId: null, worktreeBranch: null }
      }
      const session = openedDatabase.sessionRepository.find(sessionId)
      if (!session || session.projectId !== project.id || session.status === 'archived') {
        return { cwd: '', worktreeId: null, worktreeBranch: null }
      }
      const resolved = resolveSessionWorkspaceRoot(session, project)
      return {
        cwd: resolved.effectiveCwd,
        worktreeId: resolved.worktreeId,
        worktreeBranch: resolved.worktreeBranch,
      }
    },
    onMissingWorktree: (worktreeId) => {
      void sessionWorktrees.handleReportedMissingWorktree(worktreeId).then((markedMissing) => {
        if (!markedMissing) return undefined
        const owner = openedDatabase.sessionWorktreeRepository.findActiveOwnerSession(worktreeId)
        if (owner) conversation?.refreshSessionWorktreeMetadata(owner.sessionId)
        return undefined
      })
    },
    isSessionOrWorktreeBusy: (sessionId, worktreeId) =>
      Boolean(
        (sessionId && sessionWorktrees.isSessionWorkspaceBusy(sessionId)) ||
        (worktreeId && sessionWorktrees.isWorktreeBusy(worktreeId)),
      ),
    onStateEvent: (event) => {
      try {
        parentPort.postMessage(utilityEventSchema.parse({ type: 'terminal.state.event', event }))
      } catch {
        // Ignore late state events during teardown.
      }
    },
    onPortControlMessage: (message) => {
      try {
        parentPort.postMessage(message)
      } catch {
        // Ignore late port control packets during teardown.
      }
    },
    isQuitSealed: () => Boolean(conversation?.isTerminalQuitSealed()),
  })
  terminalManagerOwner = terminalManager
  conversation = new Conversation(
    openedDatabase.conversationRepository,
    openedDatabase.sessionRepository,
    openedDatabase.projectCatalogRepository,
    runtimePreparation,
    projectFileReader,
    runtimeDatabaseFile === ':memory:' ? undefined : workspaceOwner,
    images,
    workerTraffic,
    terminalManager,
    resolveSessionWorkspaceRoot,
    sessionWorktrees,
    (input, signal) => diagnosticLogOwner.readRecentLogs(input, signal),
    openedDatabase.defaultSessionSettingsRepository,
    {
      workspaceChanges: workspaceOwner,
      repository: openedDatabase.pactSkillsRepository,
      globalSkillsDir: join(
        runtimeDatabaseFile === ':memory:'
          ? runtimeWorkspaceStorageRoot
          : dirname(runtimeDatabaseFile),
        'skills',
      ),
    },
  )
  if (runtimeDatabaseFile === ':memory:')
    workspaceOwner.setArchiveBlockChecker((id) =>
      openedDatabase.conversationRepository.archives.blocksSession(id),
    )
  workspaceOwner.setProjectArchiveBlockChecker((projectId) =>
    workspaceArchiveBlocked(openedDatabase.drizzle, projectId),
  )
  workspaceOwner.setWorkspaceBusyChecker((projectId, root) =>
    Boolean(conversation?.hasActiveWorkInWorkspaceRoot(projectId, root)),
  )
  await conversation.reconcileProposalsOnStartup()
  const unsubscribeNotifications = conversation.subscribeNotifications((event) => {
    parentPort.postMessage(utilityEventSchema.parse({ type: 'session.notification.event', event }))
  })
  const unsubscribeCatalogPush = conversation.subscribeSessionCatalogPush((event) => {
    parentPort.postMessage(utilityEventSchema.parse({ type: 'session-catalog.push.event', event }))
  })
  const unsubscribeRuntimePreparationInvalidated = runtimePreparation.subscribeInvalidated(
    (event) => {
      parentPort.postMessage(
        utilityEventSchema.parse({ type: 'runtime-preparation.invalidated.event', event }),
      )
    },
  )
  conversation.subscribe((patch, progress) => {
    parentPort.postMessage(
      utilityEventSchema.parse({ type: 'conversation.patch.event', patch, progress }),
    )
  })
  conversation.subscribeNativePresence((version) => {
    parentPort.postMessage(
      utilityEventSchema.parse({ type: 'native-presence.changed.event', version }),
    )
  })
  void conversation.initializeNativePresence().catch(() => {
    recordDiagnostic({ operation: 'utility', phase: 'failed' })
  })
  const shouldFailAppearanceWrites = process.argv[4] === '1'
  const localTelemetryEnabled = process.argv[9] === '1'
  configureLocalTelemetryTracker(localTelemetryEnabled)
  const appUpdates = new AppUpdates(openedDatabase.appUpdatesRepository)
  const conversationOwner = conversation
  let closing = false
  const projectScripts = new ProjectScriptsService({
    projectCatalog: openedDatabase.projectCatalogRepository,
    scripts: openedDatabase.projectScriptsRepository,
    terminals: terminalManager,
    isClosing: () => closing,
  })
  const workspaceFileSearch = new WorkspaceFileSearch()
  workspaceFileSearchOwner = workspaceFileSearch
  const workspaceSearch = new WorkspaceSearchService({
    projects: openedDatabase.projectCatalogRepository,
    sessions: openedDatabase.sessionRepository,
    searchRepository: openedDatabase.searchRepository,
    fileSearch: workspaceFileSearch,
    resolveSessionWorkspaceRoot,
  })
  const searchBackfill = new SearchBackfillCoordinator({
    searchRepository: openedDatabase.searchRepository,
    isClosing: () => closing,
    onBatchError: () => {
      recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'warn' })
    },
  })
  searchBackfillOwner = searchBackfill
  let activeRequests = 0
  let resolveIdle: (() => void) | undefined
  let shutdown: Promise<void> | undefined
  let shutdownBaseDone = false
  let shutdownCompleted = false
  let terminalShutdownSummary: TerminalDisposeSummary = {
    unconfirmedCount: 0,
  }
  let nonConversationShutdownError: Error | undefined
  let permanentShutdownError: Error | undefined
  let databaseClosed = false

  const finalizeShutdownTeardown = async (): Promise<void> => {
    if (databaseClosed) return
    databaseClosed = true
    unsubscribeCatalogPush()
    unsubscribeRuntimePreparationInvalidated()
    agyStorageTransport.dispose()
    configureDefaultAgyStorageTransport(undefined)
    directoryOwner.dispose()
    diagnosticLogOwner.dispose()
    openedDatabase.close()
    database = undefined
    if (runtimeDatabaseFile === ':memory:')
      await rm(runtimeWorkspaceStorageRoot, { recursive: true, force: true })
  }
  const convergeConversationShutdown = async (
    initialError: unknown,
    deadlineAt: number | undefined,
  ): Promise<void> => {
    if (deadlineAt === undefined || !isRetryableUnconfirmedProcessError(initialError)) {
      permanentShutdownError = new Error('Conversation cleanup did not finish successfully.', {
        cause: initialError,
      })
      await finalizeShutdownTeardown()
      throw permanentShutdownError
    }
    let lastError: unknown = initialError
    let permanentCause: unknown
    let hasPermanentError = false
    while (Date.now() < deadlineAt) {
      const waitMs = Math.min(25, Math.max(1, deadlineAt - Date.now()))
      // oxlint-disable-next-line no-await-in-loop -- Bounded single-shutdown wait for late physical release confirmation before deadlineAt.
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      try {
        // oxlint-disable-next-line no-await-in-loop -- Re-check late physical release convergence under the same shutdown deadline.
        await conversationOwner.dispose({ flushDeadlineAt: deadlineAt })
        return
      } catch (retryError) {
        if (!isRetryableUnconfirmedProcessError(retryError)) {
          permanentCause = retryError
          hasPermanentError = true
          break
        }
        lastError = retryError
      }
    }
    if (hasPermanentError) {
      permanentShutdownError = new Error('Conversation cleanup did not finish successfully.', {
        cause: permanentCause,
      })
      await finalizeShutdownTeardown()
      throw permanentShutdownError
    }
    // Keep openedDatabase and parentPort storage transport alive when physical release
    // remains unconfirmed past deadlineAt, without falsely acknowledging flushed.
    throw lastError
  }
  // No second request queue: count the async handlers already owned here. Quit
  // has one idle waiter; Main's shutdown deadline bounds its lifetime.
  const runRequest = (work: () => Promise<void>): void => {
    activeRequests += 1
    void work()
      .catch(() => {
        recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'warn' })
      })
      .finally(() => {
        activeRequests -= 1
        if (activeRequests === 0) {
          resolveIdle?.()
          resolveIdle = undefined
        }
      })
  }

  const handleShutdownRequest = (requestId: string, flushDeadlineAt: number | undefined): void => {
    if (shutdownCompleted) {
      parentPort.postMessage(
        utilityResponseSchema.parse({
          type: 'runtime.shutdown.response',
          requestId,
          result: {
            ok: true,
            value: {
              flushed: true,
              ...(terminalShutdownSummary.unconfirmedCount > 0
                ? { unconfirmedTerminals: terminalShutdownSummary.unconfirmedCount }
                : {}),
            },
          },
        }),
      )
      return
    }
    if (permanentShutdownError) {
      parentPort.postMessage(
        utilityResponseSchema.parse({
          type: 'runtime.shutdown.response',
          requestId,
          result: {
            ok: false,
            error: { code: 'INTERNAL', message: 'Pact could not finish its shutdown flush.' },
          },
        }),
      )
      return
    }
    const currentAttempt = (shutdown ??= (async () => {
      closing = true
      searchBackfill.dispose()
      workspaceFileSearch.dispose()
      worktreeDelivery.cancelReadOperations()
      if (!shutdownBaseDone) {
        unsubscribeNotifications()
        await appUpdates.dispose()
        projectCatalog.dispose()
        const drainRequests =
          activeRequests === 0
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                resolveIdle = resolve
              })
        // Await every request before closing its database, even if one owner's
        // cleanup fails. A failed owner never produces a successful flush ACK.
        const [
          codeIntelligenceResult,
          runtimePrepResult,
          providerUsageResult,
          conversationResult,
          defaultSettingsResult,
          projectFileResult,
          terminalDisposeResult,
          drainResult,
        ] = await Promise.allSettled([
          codeIntelligence.dispose(flushDeadlineAt),
          runtimePreparation.dispose(flushDeadlineAt),
          providerUsage.dispose(flushDeadlineAt),
          flushDeadlineAt === undefined
            ? conversationOwner.dispose()
            : conversationOwner.dispose({ flushDeadlineAt }),
          defaultSessionSettings.dispose(flushDeadlineAt),
          projectFileReader.dispose(),
          terminalManager.dispose(flushDeadlineAt),
          drainRequests,
        ])
        if (terminalDisposeResult.status === 'fulfilled') {
          terminalShutdownSummary = terminalDisposeResult.value
        }
        let workspaceError: unknown
        try {
          worktreeDelivery.dispose()
          await sessionWorktrees.dispose()
          await workspaceOwner.dispose()
        } catch (error) {
          workspaceError = error
        }
        const nonConversationFailed =
          workspaceError !== undefined ||
          codeIntelligenceResult.status === 'rejected' ||
          runtimePrepResult.status === 'rejected' ||
          providerUsageResult.status === 'rejected' ||
          defaultSettingsResult.status === 'rejected' ||
          projectFileResult.status === 'rejected' ||
          terminalDisposeResult.status === 'rejected' ||
          drainResult.status === 'rejected'
        if (nonConversationFailed) {
          nonConversationShutdownError = new Error(
            'Conversation cleanup did not finish successfully.',
          )
        }
        shutdownBaseDone = true
        if (conversationResult.status === 'rejected') {
          await convergeConversationShutdown(conversationResult.reason, flushDeadlineAt)
        }
      } else {
        try {
          await (flushDeadlineAt === undefined
            ? conversationOwner.dispose()
            : conversationOwner.dispose({ flushDeadlineAt }))
        } catch (error) {
          await convergeConversationShutdown(error, flushDeadlineAt)
        }
      }
      if (nonConversationShutdownError) {
        permanentShutdownError = nonConversationShutdownError
        await finalizeShutdownTeardown()
        throw permanentShutdownError
      }
      try {
        parentPort.postMessage(
          utilityEventSchema.parse({
            type: 'native-presence.quit-recent.event',
            version: conversationOwner.nativePresenceVersion(),
            sessions: sessionWorkspace.readQuitRecent(),
          }),
        )
      } finally {
        await finalizeShutdownTeardown()
      }
      shutdownCompleted = true
    })())
    void currentAttempt.then(
      () => {
        closeDiagnostics()
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'runtime.shutdown.response',
            requestId,
            result: {
              ok: true,
              value: {
                flushed: true,
                ...(terminalShutdownSummary.unconfirmedCount > 0
                  ? { unconfirmedTerminals: terminalShutdownSummary.unconfirmedCount }
                  : {}),
              },
            },
          }),
        )
        return undefined
      },
      () => {
        if (shutdown === currentAttempt && !permanentShutdownError && !shutdownCompleted) {
          shutdown = undefined
        }
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'runtime.shutdown.response',
            requestId,
            result: {
              ok: false,
              error: { code: 'INTERNAL', message: 'Pact could not finish its shutdown flush.' },
            },
          }),
        )
      },
    )
  }

  const handleHealthRequest = (requestId: string): void => {
    try {
      const parsed = utilityResponseSchema.safeParse({
        type: 'runtime.health.response',
        requestId,
        health: {
          status: 'ready',
          database: 'ready',
          pid: process.pid,
          checkedAt: new Date().toISOString(),
          ...(eventLoopProbe ? { performance: performanceSnapshot(openedDatabase) } : {}),
          ...(workerTraffic
            ? {
                ipcTraffic: {
                  schemaVersion: 1 as const,
                  unit: 'json-utf8-regexp-source-flags-null-binary-skeleton-plus-visible-binary-bytes-v1' as const,
                  complete: false,
                  owners: workerTraffic.snapshots(),
                  uncovered: [
                    'renderer-main-bridge',
                    'main-utility-diagnostic-control',
                    'main-directory-worker',
                    'main-diagnostic-log-worker',
                    'renderer-monaco-workers',
                    'utility-renderer-terminal-port',
                  ] as const,
                },
              }
            : {}),
          conversation: {
            ...conversationOwner.diagnostics(),
            completeReads: openedDatabase.conversationRepository.diagnostics().completeReads,
          },
        },
      })
      if (parsed.success) {
        parentPort.postMessage(parsed.data)
        return
      }
      recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'error', code: 'INTERNAL' })
    } catch {
      recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'error', code: 'INTERNAL' })
    }
    const fallback = utilityResponseSchema.safeParse({
      type: 'runtime.health.response',
      requestId,
      health: {
        status: 'ready',
        database: 'ready',
        pid: process.pid,
        checkedAt: new Date().toISOString(),
      },
    })
    if (fallback.success) {
      parentPort.postMessage(fallback.data)
    }
  }

  const dispatcherContext = {
    openedDatabase,
    codeIntelligence,
    conversation: conversationOwner,
    appUpdates,
    runtimePreparation,
    defaultSessionSettings,
    providerUsage,
    projectCatalog,
    projectFileReader,
    sessionWorkspace,
    sessionWorktrees,
    worktreeDelivery,
    terminalManager,
    projectScripts,
    workspaceSearch,
    workspaceFileSearch,
    searchBackfill,
    shouldFailAppearanceWrites,
    localTelemetryEnabled,
    isClosing: () => closing,
    hasActiveRequests: () => activeRequests > 0,
    postResponse: (response: import('@pact/contracts').UtilityResponse) => {
      parentPort.postMessage(response)
    },
    runRequest,
    onResponseError: () => {
      recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'error', code: 'INTERNAL' })
    },
  }

  parentPort.on('message', (event) => {
    if (agyStorageTransport.consume(event.data, event.ports)) return
    if (terminalManager.consumeParentPortMessage(event.data, event.ports)) return
    if (receiveDiagnostic(event.data)) return
    const request = utilityRequestSchema.safeParse(event.data)
    if (!request.success) return
    if (closing && request.data.type !== 'runtime.shutdown.request') return

    if (request.data.type === 'runtime.shutdown.request') {
      handleShutdownRequest(request.data.requestId, request.data.flushDeadlineAt)
      return
    }
    if (request.data.type === 'runtime.health.request') {
      handleHealthRequest(request.data.requestId)
      return
    }
    try {
      dispatchUtilityRpcRequest(request.data, dispatcherContext)
    } catch {
      recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'error', code: 'INTERNAL' })
    }
  })
  // Publish only after initialization and the sole request handler are ready.
  parentPort.postMessage(utilityEventSchema.parse({ type: 'runtime.ready.event' }))
  recordDiagnostic({ operation: 'utility', phase: 'ready' })
  // Historical search backfill begins only after runtime readiness so startup deadlines stay flat.
  searchBackfill.trigger()
}

process.on('uncaughtExceptionMonitor', (_error, origin) => {
  recordDiagnostic({
    operation: 'process',
    phase: 'failed',
    level: 'error',
    code: origin === 'unhandledRejection' ? 'UNHANDLED_REJECTION' : 'UNHANDLED_ERROR',
  })
})

process.once('exit', () => {
  eventLoopProbe?.disable()
  searchBackfillOwner?.dispose()
  workspaceFileSearchOwner?.dispose()
  worktreeDeliveryOwner?.dispose()
  void codeIntelligenceOwner?.dispose().catch(() => undefined)
  void sessionWorktreesOwner?.dispose().catch(() => undefined)
  void terminalManagerOwner?.dispose().catch(() => undefined)
  void conversation?.dispose()
  void providerUsageOwner?.dispose().catch(() => undefined)
  void runtimePreparationOwner?.dispose().catch(() => undefined)
  database?.close()
  directoryFiles?.dispose()
  diagnosticLogsClient?.dispose()
  agyStorageTransportOwner?.dispose()
  configureDefaultAgyStorageTransport(undefined)
})

void bootstrap(databaseFile, migrationsFolder, workspaceStorageRoot, worktreeRoots).catch(
  async (cause: unknown) => {
    eventLoopProbe?.disable()
    directoryFiles?.dispose()
    diagnosticLogsClient?.dispose()
    agyStorageTransportOwner?.dispose()
    configureDefaultAgyStorageTransport(undefined)
    const failure = runtimeStartupFailureSchema.parse({
      type: 'runtime.startup-failed.event',
      failureId: randomUUID(),
      stage: cause instanceof DatabaseOpenError ? 'persistence' : 'runtime',
      code: cause instanceof DatabaseOpenError ? cause.code : 'DATABASE_STORAGE_FAILED',
      reason: cause instanceof DatabaseOpenError ? cause.reason : 'runtime-initialization-failed',
      dataFilePath: cause instanceof DatabaseOpenError ? cause.dataFilePath : databaseFile,
      ...(cause instanceof DatabaseOpenError && cause.backupFilePath
        ? { backupFilePath: cause.backupFilePath }
        : {}),
      ...(cause instanceof DatabaseOpenError && cause.partialBackupFilePath
        ? { partialBackupFilePath: cause.partialBackupFilePath }
        : {}),
      ...(cause instanceof DatabaseOpenError && cause.stagingFilePath
        ? { stagingFilePath: cause.stagingFilePath }
        : {}),
    })
    recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'error', code: failure.code })
    await codeIntelligenceOwner?.dispose().catch(() => undefined)
    await terminalManagerOwner?.dispose().catch(() => undefined)
    await conversation?.dispose()
    await providerUsageOwner?.dispose().catch(() => undefined)
    await runtimePreparationOwner?.dispose().catch(() => undefined)
    database?.close()
    // An explicit bounded ACK prevents an immediate exit from dropping the failure message.
    await new Promise<void>((resolveAck) => {
      const receive = (message: Electron.MessageEvent): void => {
        const ack = runtimeStartupFailureAckSchema.safeParse(message.data)
        if (ack.success && ack.data.failureId === failure.failureId) finish()
      }
      const finish = (): void => {
        clearTimeout(timer)
        parentPort.removeListener('message', receive)
        resolveAck()
      }
      const timer = setTimeout(finish, 3000)
      parentPort.on('message', receive)
      try {
        parentPort.postMessage(failure)
      } catch {
        finish()
      }
    })
    closeDiagnostics()
    process.exit(1)
  },
)
