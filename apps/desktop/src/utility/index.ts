import { randomUUID } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'

import {
  utilityEventSchema,
  utilityRequestSchema,
  relayCredentialStoredSchema,
  utilityResponseSchema,
  workspaceStorageRootSchema,
  runtimeStartupFailureSchema,
  runtimeStartupFailureAckSchema,
} from '@pact/contracts'
import { PactDatabase, DatabaseOpenError } from '@pact/persistence'

import type { SessionWorkspaceRootResolver } from './session-workspace/session-workspace-root'

import { closeDiagnostics, receiveDiagnostic, recordDiagnostic } from '../diagnostics/utility-log'
import { hasLogicalIpcFixtureNonce, LogicalIpcWorkerTraffic } from '../shared/logical-ipc-traffic'
import { AppUpdates } from './app-updates/app-updates'
import { handleAppearanceRequest } from './appearance/handler'
import {
  configureDefaultAgyStorageTransport,
  ElectronParentPortAgyStorageTransport,
} from './conversation/agy-storage-runner'
import { Conversation } from './conversation/conversation'
import { ConversationImages } from './conversation/conversation-images'
import {
  nativeWorkingMemoryCapacities,
  nativeWorkingMemoryDiagnostics,
} from './conversation/native-working-memory'
import { UtilityRelayCredentialClient } from './conversation/relay-credential-client'
import { DefaultSessionSettings } from './default-session-settings/default-session-settings'
import { configureOwnedProcessGroups } from './owned-process-group'
import { ProjectCatalog } from './project-catalog/project-catalog'
import { ProjectFileReader } from './project-file/project-file-reader'
import { ProviderUsage } from './provider-usage/provider-usage'
import { RuntimePreparation } from './runtime-preparation/runtime-preparation'
import { SessionWorkspace } from './session-workspace/session-workspace'
import {
  SessionWorktreeError,
  SessionWorktreeManager,
} from './session-worktree/session-worktree-manager'
import { WorktreeDeliveryService } from './session-worktree/worktree-delivery-service'
import { handleWorktreeRpcRequest } from './session-worktree/worktree-rpc-router'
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
let database: PactDatabase | undefined
let conversation: Conversation | undefined
let workspaceChanges: WorkspaceChanges | undefined
let directoryFiles: UtilityDirectoryFileClient | undefined
let agyStorageTransportOwner: ElectronParentPortAgyStorageTransport | undefined
let runtimePreparationOwner: RuntimePreparation | undefined
let providerUsageOwner: ProviderUsage | undefined
let terminalManagerOwner: TerminalManager | undefined
let sessionWorktreesOwner: SessionWorktreeManager | undefined
let worktreeDeliveryOwner: WorktreeDeliveryService | undefined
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

  const gitLockPool = new GitLockPool(
    (message) => new WorkspaceChangeError('WORKSPACE_BUSY', message),
  )
  const sessionWorktrees = new SessionWorktreeManager({
    projects: openedDatabase.projectCatalogRepository,
    sessions: openedDatabase.sessionRepository,
    worktrees: openedDatabase.sessionWorktreeRepository,
    storageRoot: runtimeWorkspaceStorageRoot,
    lockPool: gitLockPool,
    assertSessionIdleForWorkspaceSwitch: (sessionId) => {
      if (conversation?.hasActiveSessionWork(sessionId)) {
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
    onWorktreeStatusChanged: (rootSessionId) =>
      conversation?.refreshSessionWorktreeMetadata(rootSessionId),
    onSessionWorkspaceSwitched: (sessionId, previousWorktreePath) =>
      conversation?.handleSessionWorkspaceSwitched(sessionId, previousWorktreePath),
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
    hasActiveWorkInRoot: (projectId, canonicalRoot) =>
      Boolean(
        conversation?.hasActiveWorkInWorkspaceRoot(projectId, canonicalRoot) ||
        workspaceChanges?.hasActiveOrUnsettledWorkInRoot(projectId, canonicalRoot),
      ),
    onWorktreeChanged: (rootSessionId) =>
      conversation?.refreshSessionWorktreeMetadata(rootSessionId),
  })
  worktreeDeliveryOwner = worktreeDelivery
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
  )
  const projectFileReader = new ProjectFileReader(
    openedDatabase.sessionRepository,
    openedDatabase.projectCatalogRepository,
    (input, signal) => directoryOwner.run(input, signal),
    resolveSessionWorkspaceRoot,
  )
  const sessionWorkspace = new SessionWorkspace(
    openedDatabase.projectCatalogRepository,
    openedDatabase.sessionRepository,
    defaultSessionSettings,
    (sessionId) => conversation?.sessionTitleChanged(sessionId),
    () => conversation?.nativeMetadataChanged(),
    resolveSessionWorkspaceRoot,
    sessionWorktrees,
  )
  const images = new ConversationImages(
    openedDatabase.conversationRepository,
    runtimeWorkspaceStorageRoot,
    workerTraffic,
  )
  await images.initialize()
  const relayCredentialClient = new UtilityRelayCredentialClient(parentPort)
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
      if (!session || session.projectId !== project.id) {
        return { cwd: project.directoryPath, worktreeId: null, worktreeBranch: null }
      }
      const resolved = resolveSessionWorkspaceRoot(session, project)
      return {
        cwd: resolved.effectiveCwd,
        worktreeId: resolved.worktreeId,
        worktreeBranch: resolved.worktreeBranch,
      }
    },
    onMissingWorktree: (worktreeId) => {
      openedDatabase.sessionWorktreeRepository.updateStatus(worktreeId, 'missing', {
        bumpCatalog: true,
      })
      const owner = openedDatabase.sessionWorktreeRepository.findActiveOwnerSession(worktreeId)
      if (owner) conversation?.refreshSessionWorktreeMetadata(owner.sessionId)
    },
    isSessionOrWorktreeBusy: (sessionId, worktreeId) =>
      Boolean(
        (sessionId && sessionWorktrees.isSessionWorkspaceBusy(sessionId)) ||
        (worktreeId && sessionWorktrees.isWorktreeBusy(worktreeId)),
      ),
    onOutputEvent: (event) => {
      try {
        parentPort.postMessage(utilityEventSchema.parse({ type: 'terminal.output.event', event }))
      } catch {
        // Ignore oversized/late output events during teardown.
      }
    },
    onStateEvent: (event) => {
      try {
        parentPort.postMessage(utilityEventSchema.parse({ type: 'terminal.state.event', event }))
      } catch {
        // Ignore late state events during teardown.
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
    async (context) => {
      const stored = openedDatabase.conversationRepository.readRelayCredential()
      const generation = openedDatabase.conversationRepository.schedulingConfigurationGeneration()
      if (!stored.ciphertext || context.signal.aborted || Date.now() >= context.deadlineAt)
        return null
      const opened = await relayCredentialClient.decrypt(stored.ciphertext, context)
      if (!opened || context.signal.aborted || Date.now() >= context.deadlineAt) return null
      const after = openedDatabase.conversationRepository.readRelayCredential()
      // Any credential, revision or configuration-generation change while decrypting
      // means this key is not current.
      if (
        after.ciphertext !== stored.ciphertext ||
        after.revision !== stored.revision ||
        openedDatabase.conversationRepository.schedulingConfigurationGeneration() !== generation
      )
        return null
      // Rotation is authority-neutral but must land on the exact prior ciphertext.
      if (
        opened.replacementCiphertext &&
        !openedDatabase.conversationRepository.rotateRelayCredentialCiphertext(
          stored.revision,
          stored.ciphertext,
          opened.replacementCiphertext,
        )
      )
        return null
      return opened.key
    },
    terminalManager,
    resolveSessionWorkspaceRoot,
    sessionWorktrees,
  )
  const unsubscribeScheduling = conversation.subscribeSchedulingChanges(() => {
    parentPort.postMessage(utilityEventSchema.parse({ type: 'scheduling.changed.event' }))
  })
  const unsubscribeNotifications = conversation.subscribeNotifications((event) => {
    parentPort.postMessage(utilityEventSchema.parse({ type: 'session.notification.event', event }))
  })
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
  const appUpdates = new AppUpdates(openedDatabase.appUpdatesRepository)
  const conversationOwner = conversation
  let closing = false
  let activeRequests = 0
  let resolveIdle: (() => void) | undefined
  let shutdown: Promise<void> | undefined
  let shutdownBaseDone = false
  let shutdownCompleted = false
  let terminalShutdownSummary: TerminalDisposeSummary = {
    unconfirmedCount: 0,
  }
  let permanentShutdownError: Error | undefined
  let databaseClosed = false

  const finalizeShutdownTeardown = async (): Promise<void> => {
    if (databaseClosed) return
    databaseClosed = true
    agyStorageTransport.dispose()
    configureDefaultAgyStorageTransport(undefined)
    directoryOwner.dispose()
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

  parentPort.on('message', (event) => {
    if (relayCredentialClient.consume(event.data)) return
    if (agyStorageTransport.consume(event.data, event.ports)) return
    if (receiveDiagnostic(event.data)) return
    const request = utilityRequestSchema.safeParse(event.data)
    if (!request.success) return
    if (closing && request.data.type !== 'runtime.shutdown.request') return

    if (
      handleWorktreeRpcRequest(request.data, {
        sessionWorktrees,
        worktreeDelivery,
        onNativeMetadataChanged: () => conversationOwner.nativeMetadataChanged(),
        postResponse: (response) => parentPort.postMessage(response),
        runRequest,
      })
    ) {
      return
    }

    switch (request.data.type) {
      case 'scheduling.state.get.request': {
        const input = request.data
        runRequest(async () => {
          const result = conversationOwner.getSchedulingState(input.input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'scheduling.state.response',
              requestId: input.requestId,
              result,
            }),
          )
        })
        return
      }
      case 'scheduling.settings.get.request':
      case 'scheduling.settings.save.request': {
        const input = request.data
        runRequest(async () => {
          const result =
            input.type === 'scheduling.settings.get.request'
              ? conversationOwner.getSchedulingSettings()
              : await conversationOwner.saveSchedulingSettings(input.input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'scheduling.settings.response',
              requestId: input.requestId,
              result,
            }),
          )
        })
        return
      }
      case 'scheduling.activity.read.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'scheduling.activity.response',
            requestId: request.data.requestId,
            result: conversationOwner.readSchedulingActivity(request.data.input),
          }),
        )
        return
      }
      case 'relay.credential.write.request': {
        const input = request.data
        runRequest(async () => {
          const result = await conversationOwner.writeRelayCredential(input.input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'relay.credential.write.response',
              requestId: input.requestId,
              result,
            }),
          )
        })
        return
      }
      case 'relay.credential.receipt.read.request': {
        const input = request.data
        let result: import('@pact/contracts').RpcResult<
          import('@pact/contracts').RelayCredentialReceipt | null
        >
        try {
          result = {
            ok: true,
            value:
              openedDatabase.conversationRepository.readRelayCredentialReceipt(input.input.nonce) ??
              null,
          }
        } catch {
          result = {
            ok: false,
            error: { code: 'INTERNAL', message: 'The credential receipt could not be read.' },
          }
        }
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'relay.credential.receipt.read.response',
            requestId: input.requestId,
            result,
          }),
        )
        return
      }
      case 'relay.credential.read.request': {
        const input = request.data
        let result: import('@pact/contracts').RpcResult<
          import('@pact/contracts').RelayCredentialStored
        >
        try {
          if (Date.now() >= input.input.deadlineAt)
            result = {
              ok: false,
              error: { code: 'CONFLICT', message: 'The credential read is no longer current.' },
            }
          else {
            const stored = openedDatabase.conversationRepository.readRelayCredential()
            result =
              stored.revision !== input.input.expectedRevision
                ? {
                    ok: false,
                    error: { code: 'CONFLICT', message: 'The saved credential changed.' },
                  }
                : { ok: true, value: relayCredentialStoredSchema.parse(stored) }
          }
        } catch {
          result = {
            ok: false,
            error: { code: 'INTERNAL', message: 'The stored credential could not be read.' },
          }
        }
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'relay.credential.read.response',
            requestId: input.requestId,
            result,
          }),
        )
        return
      }
      case 'updates.check.request': {
        const requestId = request.data.requestId
        runRequest(async () => {
          const result = await appUpdates.check()
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'updates.state.response', requestId, result }),
          )
        })
        return
      }
      case 'updates.get.request':
      case 'updates.preferences.request':
      case 'updates.notice.request': {
        const input = request.data
        try {
          const repository = openedDatabase.appUpdatesRepository
          if (input.type === 'updates.notice.request') {
            const current = repository.read()
            const claimed =
              current.latest?.version === input.input.version &&
              conversationOwner.canPresentUpdateNotice() &&
              repository.claimNotice(input.input.version)
            parentPort.postMessage(
              utilityResponseSchema.parse({
                type: 'updates.notice.response',
                requestId: input.requestId,
                result: { ok: true, value: { claimed } },
              }),
            )
          } else {
            const result =
              input.type === 'updates.preferences.request' && !repository.update(input.input)
                ? {
                    ok: false,
                    error: { code: 'CONFLICT', message: 'Settings changed. Try again.' },
                  }
                : { ok: true, value: repository.read() }
            parentPort.postMessage(
              utilityResponseSchema.parse({
                type: 'updates.state.response',
                requestId: input.requestId,
                result,
              }),
            )
          }
        } catch {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type:
                input.type === 'updates.notice.request'
                  ? 'updates.notice.response'
                  : 'updates.state.response',
              requestId: input.requestId,
              result: {
                ok: false,
                error: { code: 'INTERNAL', message: 'Update settings are unavailable. Try again.' },
              },
            }),
          )
        }
        return
      }
      case 'native-presence.read.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-presence.read.response',
            requestId: request.data.requestId,
            result: conversationOwner.getNativePresence(),
          }),
        )
        return
      }
      case 'native-attention.read.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-attention.read.response',
            requestId: request.data.requestId,
            result: conversationOwner.readNativeAttention(request.data.input),
          }),
        )
        return
      }
      case 'native-session.resolve.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-session.resolve.response',
            requestId: request.data.requestId,
            result: sessionWorkspace.resolveNativeSession(request.data.input.sessionId),
          }),
        )
        return
      }
      case 'native-session.opened.request': {
        const result = sessionWorkspace.recordNativeSessionOpened(request.data.input)
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-session.opened.response',
            requestId: request.data.requestId,
            result,
          }),
        )
        return
      }
      case 'native-jump-list.suppression.request': {
        const result = sessionWorkspace.updateNativeJumpListSuppression(request.data.input)
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-jump-list.suppression.response',
            requestId: request.data.requestId,
            result,
          }),
        )
        return
      }
      case 'native-quit.prepare.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-quit.prepare.response',
            requestId: request.data.requestId,
            result: conversationOwner.prepareNativeQuit(request.data.input, activeRequests > 0),
          }),
        )
        return
      }
      case 'native-quit.cancel.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'native-quit.cancel.response',
            requestId: request.data.requestId,
            result: conversationOwner.cancelNativeQuit(request.data.input),
          }),
        )
        return
      }
      case 'workspace-archive.prepare.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'workspace-archive.prepare.response',
              requestId,
              result: await conversationOwner.prepareWorkspaceArchiveWithWorktreeStatus(input),
            }),
          )
        })
        return
      }
      case 'workspace-archive.read.request':
      case 'workspace-archive.cancel.request': {
        const { input, requestId, type } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'workspace-archive.receipt.response',
            requestId,
            result:
              type === 'workspace-archive.read.request'
                ? conversationOwner.readWorkspaceArchive(input.operationId)
                : conversationOwner.cancelWorkspaceArchive(input.operationId),
          }),
        )
        return
      }
      case 'session.fork.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = closing
            ? {
                ok: false as const,
                error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Pact is shutting down.' },
              }
            : await conversationOwner.forkSession(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'session.fork.response', requestId, result }),
          )
        })
        return
      }
      case 'conversation.interests.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'conversation.interests.response',
            requestId: request.data.requestId,
            result: conversationOwner.setInterests(request.data.input.sessionIds),
          }),
        )
        return
      }
      case 'runtime.shutdown.request': {
        const requestId = request.data.requestId
        const flushDeadlineAt = request.data.flushDeadlineAt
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
                    ? {
                        unconfirmedTerminals: terminalShutdownSummary.unconfirmedCount,
                      }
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
          worktreeDelivery.cancelReadOperations()
          if (!shutdownBaseDone) {
            unsubscribeScheduling()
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
            // Close credential admission before Conversation disposal; the private
            // consume routes stay alive on parentPort through cleanup.
            relayCredentialClient.dispose()
            const [
              runtimePrepResult,
              providerUsageResult,
              conversationResult,
              defaultSettingsResult,
              projectFileResult,
              terminalDisposeResult,
              drainResult,
            ] = await Promise.allSettled([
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
              runtimePrepResult.status === 'rejected' ||
              providerUsageResult.status === 'rejected' ||
              defaultSettingsResult.status === 'rejected' ||
              projectFileResult.status === 'rejected' ||
              drainResult.status === 'rejected'
            if (nonConversationFailed) {
              permanentShutdownError = new Error(
                'Conversation cleanup did not finish successfully.',
              )
              await finalizeShutdownTeardown()
              throw permanentShutdownError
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
                      ? {
                          unconfirmedTerminals: terminalShutdownSummary.unconfirmedCount,
                        }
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
        return
      }
      case 'runtime.health.request':
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'runtime.health.response',
            requestId: request.data.requestId,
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
                      ] as const,
                    },
                  }
                : {}),
              conversation: {
                ...conversationOwner.diagnostics(),
                completeReads: openedDatabase.conversationRepository.diagnostics().completeReads,
              },
            },
          }),
        )
        return

      case 'runtime-preparation.get.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await runtimePreparation.inspectReadiness(
            undefined,
            undefined,
            undefined,
            input?.forceRefresh === true ? { forceRefresh: true } : undefined,
          )
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'runtime-preparation.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'runtime-preparation.path.update.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await runtimePreparation.selectExecutable(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'runtime-preparation.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'default-session-settings.get.request': {
        const { requestId } = request.data
        const activePair = request.data.input?.activePair
        runRequest(async () => {
          const result = await defaultSessionSettings.loadEditorState(undefined, activePair)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'default-session-settings.get.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'default-session-settings.save.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await defaultSessionSettings.saveDefaults(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'default-session-settings.save.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'provider-usage.get.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'provider-usage.snapshot.response',
            requestId,
            result: providerUsage.read(input.provider),
          }),
        )
        return
      }

      case 'provider-usage.refresh.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await providerUsage.refresh(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'provider-usage.snapshot.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'provider-usage.cancel.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await providerUsage.cancel(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'provider-usage.cancel.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'provider-usage.release-owner.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await providerUsage.releaseOwner(input.ownerId)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'provider-usage.release-owner.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'project-catalog.get.request': {
        const { requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'project-catalog.response',
            requestId,
            result: projectCatalog.load(),
          }),
        )
        return
      }

      case 'project-context.read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'project-context.read.response',
              requestId,
              result: await projectCatalog.readContext(input),
            }),
          )
        })
        return
      }

      case 'project-catalog.add.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await projectCatalog.add(input)
          conversationOwner.nativeMetadataChanged()
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'project-catalog.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'project-catalog.archive.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'project-catalog.response',
              requestId,
              result: await conversationOwner.archiveWorkspace(
                { kind: 'project', projectId: input.projectId },
                input.operationId,
                (operationId) => projectCatalog.archive({ ...input, operationId }),
                () => projectCatalog.load(),
              ),
            }),
          )
          conversationOwner.nativeMetadataChanged()
        })
        return
      }

      case 'project-catalog.rename.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'project-catalog.rename.response',
            requestId,
            result: projectCatalog.rename(input),
          }),
        )
        conversationOwner.nativeMetadataChanged()
        return
      }

      case 'project-catalog.restore.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'project-catalog.response',
            requestId,
            result: projectCatalog.restore(input),
          }),
        )
        conversationOwner.nativeMetadataChanged()
        return
      }

      case 'session-catalog.get.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-catalog.response',
            requestId,
            result: sessionWorkspace.load(input),
          }),
        )
        return
      }

      case 'session-page.get.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-page.response',
            requestId,
            result: sessionWorkspace.loadPage(input),
          }),
        )
        return
      }

      case 'session-groups.get.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-groups.response',
            requestId,
            result: sessionWorkspace.loadGroups(input),
          }),
        )
        return
      }

      case 'session-group.get.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-group.response',
            requestId,
            result: sessionWorkspace.loadGroup(input),
          }),
        )
        return
      }

      case 'session-membership.get.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-membership.response',
            requestId,
            result: sessionWorkspace.loadMembership(input),
          }),
        )
        return
      }

      case 'session-navigation.locate.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-navigation.response',
            requestId,
            result: sessionWorkspace.locate(input),
          }),
        )
        return
      }

      case 'session-creation.state.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-creation-state.response',
            requestId,
            result: sessionWorkspace.loadCreationState(input),
          }),
        )
        return
      }

      case 'session-group.create.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-group-change.response',
            requestId,
            result: sessionWorkspace.createGroup(input),
          }),
        )
        return
      }

      case 'session-group.update.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-group-change.response',
            requestId,
            result: sessionWorkspace.updateGroup(input),
          }),
        )
        return
      }

      case 'session-group.move.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-group-change.response',
            requestId,
            result: sessionWorkspace.moveGroup(input),
          }),
        )
        return
      }

      case 'session-group.dissolve.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-group-change.response',
            requestId,
            result: sessionWorkspace.dissolveGroup(input),
          }),
        )
        return
      }

      case 'session-group.set.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-group-change.response',
            requestId,
            result: sessionWorkspace.setGroup(input),
          }),
        )
        return
      }

      case 'session-creation.prepare.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-creation.prepare.response',
              requestId,
              result: await sessionWorkspace.prepareCreation(input.projectId, input.activePair),
            }),
          )
        })
        return
      }

      case 'session.create.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-catalog.response',
              requestId,
              result: await sessionWorkspace.create(input),
            }),
          )
        })
        return
      }

      case 'session.rename.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-catalog.response',
            requestId,
            result: sessionWorkspace.rename(input),
          }),
        )
        return
      }

      case 'session.mark-read.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-catalog.response',
            requestId,
            result: sessionWorkspace.markRead(input),
          }),
        )
        return
      }

      case 'session.archive.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-catalog.response',
              requestId,
              result: await conversationOwner.archiveWorkspace(
                { kind: 'session', sessionId: input.sessionId },
                input.operationId,
                (operationId) => sessionWorkspace.archive({ ...input, operationId }),
                () => sessionWorkspace.archiveReceipt(input.sessionId),
                { worktreeDisposition: input.worktreeDisposition },
              ),
            }),
          )
        })
        return
      }

      case 'session.restore.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-catalog.response',
            requestId,
            result: sessionWorkspace.restore(input),
          }),
        )
        return
      }

      case 'session-sidebar-hidden.set.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-catalog.response',
            requestId,
            result: sessionWorkspace.setSidebarHidden(input),
          }),
        )
        return
      }

      case 'session-settings.get.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-settings.response',
              requestId,
              result: await sessionWorkspace.loadSettings(input),
            }),
          )
        })
        return
      }

      case 'session-settings.save.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          let result = await sessionWorkspace.saveSettings(input)
          if (result.ok || result.error.code === 'UNCERTAIN') {
            try {
              await conversationOwner.reconcileSessionSettingsChanged(input.sessionId)
            } catch {
              recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'warn' })
              if (result.ok) {
                result = {
                  ok: false,
                  error: {
                    code: 'UNCERTAIN',
                    message:
                      'Session settings were saved, but retiring the previous Full access agent process could not be confirmed.',
                  },
                }
              }
            }
          }
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-settings.save.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'session-permission.save.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          let result = sessionWorkspace.savePermission(input)
          if (result.ok || result.error.code === 'UNCERTAIN') {
            try {
              await conversationOwner.reconcileSessionSettingsChanged(input.sessionId)
            } catch {
              recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'warn' })
              if (result.ok) {
                result = {
                  ok: false,
                  error: {
                    code: 'UNCERTAIN',
                    message:
                      'Session permission was saved, but retiring the previous Full access agent process could not be confirmed.',
                  },
                }
              }
            }
          }
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-catalog.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'session-speed.save.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-catalog.response',
            requestId,
            result: sessionWorkspace.saveSpeed(input),
          }),
        )
        return
      }

      case 'skills.cancel.request': {
        const { input, requestId } = request.data
        conversation?.cancelSkillCatalog(input.sessionId)
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'conversation.interests.response',
            requestId,
            result: { ok: true, value: { ready: true } },
          }),
        )
        return
      }
      case 'skills.read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.readSkillCatalog(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'skills.page.response', requestId, result }),
          )
        })
        return
      }
      case 'skill-document.cancel.request': {
        conversation?.cancelSkillDocument(request.data.input.requestId)
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'skill-document.cancel.response',
            requestId: request.data.requestId,
            result: { ok: true, value: { ready: true } },
          }),
        )
        return
      }
      case 'skill-document.read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.readSkillDocument(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'skill-document.read.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'conversation.get.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          // A malformed saved page fails this read without terminating other owned work.
          const response = utilityResponseSchema.safeParse({
            type: 'conversation.page.response',
            requestId,
            result: (await conversation?.load(input)) ?? {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Conversation runtime is unavailable.',
              },
            },
          })
          parentPort.postMessage(
            response.success
              ? response.data
              : utilityResponseSchema.parse({
                  type: 'conversation.page.response',
                  requestId,
                  result: {
                    ok: false,
                    error: {
                      code: 'INTERNAL',
                      message: 'Saved conversation history could not be read.',
                    },
                  },
                }),
          )
        })
        return
      }

      case 'conversation.image.write.request': {
        const { input, ownerKey, requestId } = request.data
        runRequest(async () => {
          const result = await conversationOwner.writeImage(input, ownerKey)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'conversation.image.write.response',
              requestId,
              result,
            }),
          )
        })
        return
      }
      case 'conversation.image.choose.request': {
        const { sessionId, paths, ownerKey, requestId } = request.data
        runRequest(async () => {
          const result = await conversationOwner.chooseImages(sessionId, paths, ownerKey)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'conversation.image.choose.response',
              requestId,
              result,
            }),
          )
        })
        return
      }
      case 'conversation.image.read.request': {
        const { input, ownerKey, requestId } = request.data
        runRequest(async () => {
          const result = await conversationOwner.readImage(input, ownerKey)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'conversation.image.read.response',
              requestId,
              result,
            }),
          )
        })
        return
      }

      case 'conversation.input.request': {
        const { input, ownerKey, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'conversation.input.response',
            requestId,
            result: conversation?.writeInput(input, ownerKey) ?? {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Conversation runtime is unavailable.',
              },
            },
          }),
        )
        return
      }
      case 'conversation.input.release-owner.request': {
        const { ownerKey, requestId } = request.data
        conversation?.releaseInputOwner(ownerKey)
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'conversation.input.release-owner.response',
            requestId,
            result: { ok: true, value: { ready: true } },
          }),
        )
        return
      }

      case 'conversation.prepared-input.continue.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.continuePreparedInput(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'conversation.prepared-input.continue.response',
              requestId,
              result,
            }),
          )
        })
        return
      }
      case 'conversation.send.request': {
        const { input, requestId, ownerKey } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.send(input, ownerKey)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'conversation.queue.steer.request':
      case 'conversation.queue.return.request':
      case 'conversation.queue.remove.request':
      case 'conversation.queue.resume.request':
      case 'conversation.queue.enabled.request': {
        const operation = request.data
        runRequest(async () => {
          let result
          if (!conversation)
            result = {
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Conversation runtime is unavailable.',
              },
            }
          else
            switch (operation.type) {
              case 'conversation.queue.steer.request':
                result = await conversation.steerQueuedConversationMessage(operation.input)
                break
              case 'conversation.queue.return.request':
                result = conversation.returnQueuedConversationMessage(operation.input)
                break
              case 'conversation.queue.remove.request':
                result = conversation.removeQueuedConversationMessage(operation.input)
                break
              case 'conversation.queue.resume.request':
                result = conversation.resumeConversationQueue(operation.input)
                break
              case 'conversation.queue.enabled.request':
                result = conversation.setConversationQueueEnabled(operation.input)
                break
            }
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'conversation.patch.response',
              requestId: operation.requestId,
              result,
            }),
          )
        })
        return
      }

      case 'conversation.stop.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? conversation.stop(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'relay.decision.answer.request':
      case 'relay.decision.receipt.request': {
        const operation = request.data
        runRequest(async () => {
          const result = conversation
            ? operation.type === 'relay.decision.answer.request'
              ? await conversation.answerRelayDecision(operation.input)
              : conversation.getRelayDecisionReceipt(operation.input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'relay.decision.receipt.response',
              requestId: operation.requestId,
              result,
            }),
          )
        })
        return
      }
      case 'collaboration.action.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.actOnCollaboration(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }
      case 'peer-proposal.accept.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.acceptPeerProposal(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'peer-proposal.dismiss.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? conversation.dismissPeerProposal(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'native-input.read.request': {
        const { input, requestId } = request.data
        const result = conversation?.readNativeInput(input) ?? {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Conversation runtime is unavailable.' },
        }
        parentPort.postMessage(
          utilityResponseSchema.parse({ type: 'native-input.read.response', requestId, result }),
        )
        return
      }
      case 'native-input.respond.request':
      case 'native-input.opened.request': {
        const { input, requestId } = request.data
        const result =
          request.data.type === 'native-input.respond.request'
            ? conversation?.respondNativeInput(request.data.input)
            : conversation?.confirmNativeInputURL(input)
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'conversation.patch.response',
            requestId,
            result: result ?? {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Conversation runtime is unavailable.',
              },
            },
          }),
        )
        return
      }

      case 'native-permission.respond.request': {
        const { input, requestId } = request.data
        const result = conversation?.respondNativePermission(input) ?? {
          ok: false as const,
          error: {
            code: 'RUNTIME_UNAVAILABLE' as const,
            message: 'Conversation runtime is unavailable.',
          },
        }
        parentPort.postMessage(
          utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
        )
        return
      }

      case 'conversation.retry.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.retry(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'native-context.rebuild.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.rebuildNativeContext(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'comment-draft.save.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.saveCommentDraft(input)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
          )
        })
        return
      }

      case 'comment-draft.remove.request': {
        const { input, requestId } = request.data
        const result = conversation
          ? conversation.removeCommentDraft(input)
          : {
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Conversation runtime is unavailable.',
              },
            }
        parentPort.postMessage(
          utilityResponseSchema.parse({ type: 'conversation.patch.response', requestId, result }),
        )
        return
      }

      case 'comment-source.resolve.request': {
        const { sessionId, commentId, requestId } = request.data
        runRequest(async () => {
          const result = conversation
            ? await conversation.resolveCommentSource(sessionId, commentId)
            : {
                ok: false as const,
                error: {
                  code: 'RUNTIME_UNAVAILABLE' as const,
                  message: 'Conversation runtime is unavailable.',
                },
              }
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'comment-source.response', requestId, result }),
          )
        })
        return
      }

      case 'project-file.read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'project-file.response',
              requestId,
              result: await projectFileReader.read(input),
            }),
          )
        })
        return
      }

      case 'workspace-changes.read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'workspace-changes.response',
              requestId,
              result: await conversationOwner.readWorkspaceChanges(input),
            }),
          )
        })
        return
      }

      case 'workspace-changes.file-read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'workspace-changes.file-response',
              requestId,
              result: await conversationOwner.readWorkspaceChangeFile(input),
            }),
          )
        })
        return
      }

      case 'workspace-changes.undo.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'conversation.patch.response',
              requestId,
              result: await conversationOwner.undoWorkspaceChanges(input),
            }),
          )
        })
        return
      }

      case 'session-checkpoints.list.request': {
        const { input, requestId } = request.data
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'session-checkpoints.list.response',
            requestId,
            result: conversationOwner.listSessionCheckpoints(input),
          }),
        )
        return
      }

      case 'session-checkpoints.preview-restore.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-checkpoints.preview-restore.response',
              requestId,
              result: await conversationOwner.previewSessionCheckpointRestore(input),
            }),
          )
        })
        return
      }

      case 'session-checkpoints.restore.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-checkpoints.restore.response',
              requestId,
              result: await conversationOwner.restoreSessionCheckpoint(input),
            }),
          )
        })
        return
      }

      case 'session-checkpoints.restore-and-fork.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-checkpoints.restore-and-fork.response',
              requestId,
              result: await conversationOwner.restoreAndForkSessionCheckpoint(input),
            }),
          )
        })
        return
      }

      case 'session-diff.read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'session-diff.response',
              requestId,
              result: await conversationOwner.readSessionDiff(input),
            }),
          )
        })
        return
      }

      case 'session-diff.file-read.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'workspace-changes.file-response',
              requestId,
              result: await conversationOwner.readSessionDiffFile(input),
            }),
          )
        })
        return
      }

      case 'side-chat.create.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'side-chat.create.response',
              requestId,
              result: await conversationOwner.createSideChat(input),
            }),
          )
        })
        return
      }

      case 'side-chat.create-receipt.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'side-chat.create-receipt.response',
              requestId,
              result: await conversationOwner.readCreateSideChatReceipt(input),
            }),
          )
        })
        return
      }

      case 'side-chat.list.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'side-chat.list.response',
              requestId,
              result: await conversationOwner.listSideChats(input),
            }),
          )
        })
        return
      }

      case 'side-chat.discard-empty.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'side-chat.discard-empty.response',
              requestId,
              result: await conversationOwner.discardEmptySideChat(input),
            }),
          )
        })
        return
      }

      case 'side-chat.sync-main.request': {
        const { input, ownerKey, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'side-chat.sync-main.response',
              requestId,
              result: await conversationOwner.syncSideChatToMain(input, ownerKey),
            }),
          )
        })
        return
      }

      case 'side-chat.sync-main-receipt.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'side-chat.sync-main-receipt.response',
              requestId,
              result: await conversationOwner.readSyncSideChatReceipt(input),
            }),
          )
        })
        return
      }

      case 'terminal.list.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'terminal.list.response',
            requestId: request.data.requestId,
            result: terminalManager.list(request.data.input),
          }),
        )
        return
      }
      case 'terminal.create.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = closing
            ? {
                ok: false as const,
                error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Pact is shutting down.' },
              }
            : await terminalManager.create(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'terminal.create.response', requestId, result }),
          )
        })
        return
      }
      case 'terminal.write.request': {
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'terminal.write.response',
            requestId: request.data.requestId,
            result: terminalManager.write(request.data.input),
          }),
        )
        return
      }
      case 'terminal.resize.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await terminalManager.resize(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'terminal.resize.response', requestId, result }),
          )
        })
        return
      }
      case 'terminal.visibility.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await terminalManager.setVisibility(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({
              type: 'terminal.visibility.response',
              requestId,
              result,
            }),
          )
        })
        return
      }
      case 'terminal.close.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await terminalManager.close(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'terminal.close.response', requestId, result }),
          )
        })
        return
      }
      case 'terminal.snapshot.request': {
        const { input, requestId } = request.data
        runRequest(async () => {
          const result = await terminalManager.readSnapshot(input)
          parentPort.postMessage(
            utilityResponseSchema.parse({ type: 'terminal.snapshot.response', requestId, result }),
          )
        })
        return
      }
      case 'appearance.get.request':
      case 'appearance.update.request':
      case 'appearance.reset.request':
        parentPort.postMessage(
          utilityResponseSchema.parse({
            type: 'appearance.response',
            requestId: request.data.requestId,
            result: handleAppearanceRequest(
              openedDatabase.appearanceSettingsRepository,
              request.data,
              shouldFailAppearanceWrites,
            ),
          }),
        )
    }
  })
  // Publish only after initialization and the sole request handler are ready.
  parentPort.postMessage(utilityEventSchema.parse({ type: 'runtime.ready.event' }))
  recordDiagnostic({ operation: 'utility', phase: 'ready' })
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
  worktreeDeliveryOwner?.dispose()
  void sessionWorktreesOwner?.dispose().catch(() => undefined)
  void terminalManagerOwner?.dispose().catch(() => undefined)
  void conversation?.dispose()
  void providerUsageOwner?.dispose().catch(() => undefined)
  void runtimePreparationOwner?.dispose().catch(() => undefined)
  database?.close()
  directoryFiles?.dispose()
  agyStorageTransportOwner?.dispose()
  configureDefaultAgyStorageTransport(undefined)
})

void bootstrap(databaseFile, migrationsFolder, workspaceStorageRoot).catch(
  async (cause: unknown) => {
    eventLoopProbe?.disable()
    directoryFiles?.dispose()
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
