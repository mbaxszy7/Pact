import { app, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

import {
  diagnosticPacketSchema,
  NATIVE_METADATA_TIMEOUT_MS,
  diagnosticLogReadMessageSchema,
  directoryFileOperationMessageSchema,
  runtimeStartupFailureAckSchema,
  terminalPortAttachMessageSchema,
  terminalPortAttachResponseSchema,
  terminalPortDetachMessageSchema,
  terminalPortRevokedEventSchema,
  utilityEventSchema,
  utilityRequestSchema,
  utilityResponseSchema,
  workspaceStorageRootSchema,
  worktreesRootCandidatesSchema,
  type AppError,
  type ConversationPatch,
  type DiagnosticEvent,
  type NativePresenceVersion,
  type NativeSessionRow,
  type RpcResult,
  type RuntimeHealth,
  type RuntimeStartupFailure,
  type CodeIntelligenceChanged,
  type RuntimePreparationInvalidatedEvent,
  type SessionCatalogPushEvent,
  type SessionNotificationEvent,
  type TerminalPortRevokedEvent,
  type TerminalStateEvent,
  type UtilityRequest,
  type UtilityResponse,
} from '@pact/contracts'
import {
  hasLogicalIpcFixtureNonce,
  LogicalIpcTrafficCollector,
  LogicalIpcWorkerTraffic,
  logicalIpcTrafficSnapshot,
} from '@pact/shared/logical-ipc-traffic'

import type { DiagnosticLogs } from '../modules/diagnostics'
import type { HostReverseChannels } from './host-reverse-channels'
import type { TrackedTerminalMirror } from './tracked-terminal-mirror'

import {
  isNavigationReadRequest,
  NavigationReadBarrier,
  type NavigationReadState,
} from './session-organization-recovery'

function messageTypes(
  options: readonly { shape: { type: { value: string } } }[],
): ReadonlySet<string> {
  return new Set(options.map((option) => option.shape.type.value))
}
const diagnosticTypes = messageTypes(diagnosticPacketSchema.options)
const directoryTypes = messageTypes(directoryFileOperationMessageSchema.options)
const logReadTypes = messageTypes(diagnosticLogReadMessageSchema.options)
const eventTypes = messageTypes(utilityEventSchema.options)
const responseTypes = messageTypes(utilityResponseSchema.options)

const REQUEST_TIMEOUT_MS = 2_000
const STARTUP_TIMEOUT_MS = 10_000
const SHUTDOWN_TIMEOUT_MS = 5_000

const diagnosticUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu.test(value)

export interface UtilityProcessStartOptions {
  traffic?: LogicalIpcWorkerTraffic
  databaseFile: string
  migrationsFolder: string
  workspaceStorageRoot?: string
  worktreesRoot?: string
  worktreesRootCandidates?: string[]
  simulateAppearanceWriteFailure?: boolean
  localTelemetryEnabled?: boolean
  onExit?: () => void
  diagnostics?: Pick<DiagnosticLogs, 'identity' | 'record' | 'attachUtility' | 'acceptUtility'> &
    Partial<Pick<DiagnosticLogs, 'directory' | 'isDebugEnabled'>>
  onStartupFailed?: (failure: RuntimeStartupFailure) => void
}

type WithoutRequestId<Request> = Request extends unknown ? Omit<Request, 'requestId'> : never

export type UtilityRequestPayload = WithoutRequestId<UtilityRequest>

export type UtilityTransportResult =
  | { kind: 'response'; response: UtilityResponse }
  | { kind: 'not-sent'; error: AppError }
  | { kind: 'unknown-delivery'; error: AppError }

export type NativeQuitPreparationAttempt =
  | { kind: 'not-sent'; error: AppError }
  | { kind: 'attempted'; result: RpcResult<import('@pact/contracts').NativeQuitPreparation> }

export type ResultUtilityResponse = Extract<UtilityResponse, { result: RpcResult<unknown> }>
type ResultValueMap = {
  [K in ResultUtilityResponse['type']]: Extract<
    ResultUtilityResponse,
    { type: K }
  >['result'] extends RpcResult<infer Value>
    ? Value
    : never
}

function extractResponseResult<TType extends ResultUtilityResponse['type']>(
  response: UtilityResponse,
  expectedType: TType,
): RpcResult<ResultValueMap[TType]> | undefined {
  if (response.type !== expectedType || !('result' in response)) return undefined
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- Prevents tsc TS2590 union explosion across UtilityResponse.
  return response.result as RpcResult<ResultValueMap[TType]>
}

interface InFlightRequest {
  readonly child: UtilityProcess
  readonly expectedResponseType: UtilityResponse['type']
  readonly resolve: (result: UtilityTransportResult) => void
  readonly timeout: ReturnType<typeof setTimeout>
  sent: boolean
  startedAt: number
  requestType: UtilityRequestPayload['type']
  operation: DiagnosticEvent['operation']
  sessionId: string | undefined
  runId: string | undefined
  logSuccess: boolean
}

export interface UtilityTransportCoreOptions {
  readonly utilityScriptPath: string
  readonly reverseChannels: HostReverseChannels
  readonly terminalMirror: TrackedTerminalMirror
}

/**
 * Owns the Electron `UtilityProcess` child lifecycle, startup/ready handshake, in-flight request
 * correlation & timeouts, `not-sent` vs `unknown-delivery` classification, navigation-read barrier
 * integration, IPC traffic measurement, event fan-out, and two-phase graceful shutdown.
 */
export class UtilityTransportCore {
  private readonly utilityScriptPath: string
  private readonly reverseChannels: HostReverseChannels
  private readonly terminalMirror: TrackedTerminalMirror
  private readonly navigationBarrier = new NavigationReadBarrier()

  private shutdownTask:
    | Promise<
        RpcResult<{
          flushed: true
          unconfirmedTerminals?: number | undefined
        }>
      >
    | undefined
  private shutdownActive = false
  private latestSettlement: Promise<void> = Promise.resolve()
  private child: UtilityProcess | undefined
  private readyChild: UtilityProcess | undefined
  private startupDeadline: number | undefined
  private startupWait:
    | {
        child: UtilityProcess
        promise: Promise<RpcResult<{ ready: true }>>
        resolve: (result: RpcResult<{ ready: true }>) => void
        timeout: ReturnType<typeof setTimeout>
      }
    | undefined
  private terminatingChild: UtilityProcess | undefined
  private startupFailure: RuntimeStartupFailure | undefined
  private restartOptions: UtilityProcessStartOptions | undefined
  private startupFailureCallback: UtilityProcessStartOptions['onStartupFailed']
  private diagnostics: UtilityProcessStartOptions['diagnostics']
  private traffic: LogicalIpcTrafficCollector | undefined
  private workerTraffic: LogicalIpcWorkerTraffic | undefined

  private readonly inFlightRequests = new Map<string, InFlightRequest>()
  private readonly conversationListeners = new Set<
    (patch: ConversationPatch, progress: boolean) => void
  >()
  private readonly sessionNotificationListeners = new Set<
    (event: SessionNotificationEvent) => void
  >()
  private readonly sessionCatalogPushListeners = new Set<(event: SessionCatalogPushEvent) => void>()
  private readonly codeListeners = new Set<(event: CodeIntelligenceChanged) => void>()
  private readonly runtimePreparationInvalidatedListeners = new Set<
    (event: RuntimePreparationInvalidatedEvent) => void
  >()
  private readonly nativePresenceListeners = new Set<(version: NativePresenceVersion) => void>()
  private readonly nativeQuitRecentListeners = new Set<
    (version: NativePresenceVersion, sessions: NativeSessionRow[]) => void
  >()
  private readonly terminalStateListeners = new Set<(event: TerminalStateEvent) => void>()
  private readonly terminalPortRevokedListeners = new Set<
    (event: TerminalPortRevokedEvent) => void
  >()
  private readonly utilityExitListeners = new Set<() => void>()
  private readonly pendingTerminalPortAttaches = new Map<
    string,
    {
      readonly child: UtilityProcess
      readonly resolve: (result: RpcResult<{ attached: true }>) => void
      readonly timeout: ReturnType<typeof setTimeout>
    }
  >()

  constructor(options: UtilityTransportCoreOptions) {
    this.utilityScriptPath = options.utilityScriptPath
    this.reverseChannels = options.reverseChannels
    this.terminalMirror = options.terminalMirror
  }

  static unavailable(message: string): AppError {
    return { code: 'RUNTIME_UNAVAILABLE', message }
  }

  static timeoutError(): AppError {
    return { code: 'TIMEOUT', message: 'Pact background service request timed out.' }
  }

  static toNativeResult<T extends ResultUtilityResponse['type']>(
    result: UtilityTransportResult,
    responseType: T,
  ): RpcResult<ResultValueMap[T]> {
    if (result.kind !== 'response') {
      return {
        ok: false,
        error: {
          ...result.error,
          ...(result.kind === 'unknown-delivery' ? { code: 'UNCERTAIN' as const } : {}),
        },
      }
    }
    return (
      extractResponseResult(result.response, responseType) ?? {
        ok: false,
        error: { code: 'INTERNAL', message: 'Invalid native metadata response.' },
      }
    )
  }

  isRunning(): boolean {
    return this.child !== undefined
  }

  isReady(): boolean {
    return Boolean(this.child && this.readyChild === this.child)
  }

  hasShutdownTask(): boolean {
    return this.shutdownTask !== undefined
  }

  getActiveChild(): UtilityProcess | undefined {
    const target = this.child
    if (!target || this.terminatingChild || this.shutdownTask) return undefined
    return target
  }

  isActiveChild(target: UtilityProcess): boolean {
    return this.child === target && !this.terminatingChild && !this.shutdownTask
  }

  hasRestartOptions(): boolean {
    return this.restartOptions !== undefined
  }

  restartWithSavedOptions(): boolean {
    if (!this.restartOptions || this.shutdownTask || this.shutdownActive || this.terminatingChild) {
      return false
    }
    this.start(this.restartOptions)
    return Boolean(this.child)
  }

  start(options: UtilityProcessStartOptions): void {
    if (this.child || this.shutdownActive || this.terminatingChild) return
    if (options.databaseFile !== ':memory:' && !isAbsolute(options.databaseFile)) {
      throw new TypeError('Runtime database path must be absolute or :memory:.')
    }
    if (!isAbsolute(options.migrationsFolder)) {
      throw new TypeError('Runtime migrations folder must be absolute.')
    }
    if (options.workspaceStorageRoot && !isAbsolute(options.workspaceStorageRoot))
      throw new TypeError('Workspace storage must be an absolute private path.')
    if (options.workspaceStorageRoot) workspaceStorageRootSchema.parse(options.workspaceStorageRoot)
    const worktreeRoots = worktreesRootCandidatesSchema.parse(
      options.worktreesRootCandidates ?? (options.worktreesRoot ? [options.worktreesRoot] : []),
    )
    if (worktreeRoots.some((path) => !isAbsolute(path)))
      throw new TypeError('Worktrees roots must be absolute private paths.')

    this.restartOptions = options
    this.diagnostics = options.diagnostics
    this.reverseChannels.configureDiagnosticsDirectory(options.diagnostics?.directory)
    this.shutdownTask = undefined
    this.terminalMirror.clear()
    this.terminatingChild = undefined
    this.readyChild = undefined
    this.startupDeadline = performance.now() + STARTUP_TIMEOUT_MS
    this.startupFailure = undefined
    this.startupFailureCallback = options.onStartupFailed
    this.reverseChannels.reopenForStart()
    const startedChild = utilityProcess.fork(
      this.utilityScriptPath,
      [
        options.databaseFile,
        options.migrationsFolder,
        options.simulateAppearanceWriteFailure ? '1' : '0',
        options.workspaceStorageRoot ?? '',
        options.diagnostics ? JSON.stringify(options.diagnostics.identity) : '',
        process.platform === 'win32'
          ? join(
              app.isPackaged ? process.resourcesPath : dirname(__dirname),
              'native',
              `owned-process-group-win32-${process.arch}.exe`,
            )
          : '',
        process.platform === 'darwin' || process.platform === 'win32'
          ? join(
              app.isPackaged ? process.resourcesPath : dirname(__dirname),
              'native',
              process.platform === 'darwin'
                ? `terminal-darwin-${process.arch}`
                : `terminal-win32-${process.arch}.exe`,
            )
          : '',
        options.localTelemetryEnabled ? '1' : '0',
        worktreeRoots[0] ?? '',
        ...worktreeRoots.slice(1),
      ],
      { serviceName: 'Pact Utility Process' },
    )
    if (options.traffic) {
      this.workerTraffic = options.traffic
      this.traffic = options.traffic.collector('main-utility')
      this.reverseChannels.configureDirectoryTraffic(options.traffic.collector('main-directory'))
    }
    if (this.traffic) this.traffic.advanceTransportEpoch()
    else if (
      hasLogicalIpcFixtureNonce(process.env) &&
      process.env.PACT_E2E_ROOT &&
      options.databaseFile !== ':memory:'
    ) {
      try {
        if (realpathSync(dirname(options.databaseFile)) === realpathSync(process.env.PACT_E2E_ROOT))
          this.traffic = new LogicalIpcTrafficCollector('main-utility', randomUUID())
      } catch {
        // An unproved measurement root stays disabled; absence leaves instrumentation disabled.
      }
    }
    this.reverseChannels.configureAgyTraffic(this.traffic)

    let resolvePhysicalSettlement!: () => void
    const childSettlement = new Promise<void>((resolve) => {
      resolvePhysicalSettlement = resolve
    })
    this.latestSettlement = childSettlement

    this.child = startedChild
    this.diagnostics?.attachUtility(startedChild)
    this.diagnostics?.record({
      operation: 'utility',
      phase: 'started',
      ...(startedChild.pid ? { pid: startedChild.pid } : {}),
    })
    startedChild.on('message', (message) => this.receiveResponse(startedChild, message))
    startedChild.on('exit', (code) => {
      this.diagnostics?.record({
        operation: 'utility',
        phase: 'closed',
        level: this.shutdownTask ? 'info' : 'error',
        exitCode: code,
      })
      const wasCurrent = this.child === startedChild
      if (wasCurrent) {
        this.child = undefined
        this.readyChild = undefined
        this.startupDeadline = undefined
      }
      this.navigationBarrier.clearForChild(startedChild)
      this.reverseChannels.cancelSource(startedChild)
      if (this.terminatingChild === startedChild) this.terminatingChild = undefined
      // Capture all reverse-channel physical work after closing this source's admission
      // and before invoking `onExit`, so late flush-phase workers cannot escape `settlement()`.
      void this.reverseChannels.settlement().finally(() => resolvePhysicalSettlement())
      if (!wasCurrent) return
      this.settleStartup(startedChild, {
        ok: false,
        error: UtilityTransportCore.unavailable(
          'Pact background service exited before finishing startup.',
        ),
      })
      this.failChildRequests(
        startedChild,
        this.startupFailureError() ??
          UtilityTransportCore.unavailable(
            `Pact background service exited unexpectedly (code ${code}).`,
          ),
      )
      for (const listener of Array.from(this.utilityExitListeners)) {
        try {
          listener()
        } catch {
          // Listener failure must not block exit settlement.
        }
      }
      options.onExit?.()
    })
  }

  waitUntilReady(): Promise<RpcResult<{ ready: true }>> {
    const startupError = this.startupFailureError()
    if (startupError) return Promise.resolve({ ok: false, error: startupError })
    const target = this.child
    if (!target || this.terminatingChild || this.shutdownTask)
      return Promise.resolve({
        ok: false,
        error: UtilityTransportCore.unavailable('Pact background service is not available.'),
      })
    if (this.readyChild === target) return Promise.resolve({ ok: true, value: { ready: true } })
    if (this.startupWait?.child === target) return this.startupWait.promise

    // The first wait includes fork/module loading. Only an explicit caller retry
    // starts another bounded wait; timeout never releases or restarts the child.
    this.startupDeadline ??= performance.now() + STARTUP_TIMEOUT_MS
    const completion = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const timeout = setTimeout(
      () => {
        this.startupDeadline = undefined
        this.settleStartup(target, {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Pact background service took too long to start.' },
        })
      },
      Math.max(0, this.startupDeadline - performance.now()),
    )
    this.startupWait = {
      child: target,
      promise: completion.promise,
      resolve: completion.resolve,
      timeout,
    }
    return completion.promise
  }

  request(
    payload: UtilityRequestPayload,
    expectedResponseType: UtilityResponse['type'],
    timeoutMs = REQUEST_TIMEOUT_MS,
    navigationBarrierFor?: NavigationReadState,
  ): Promise<UtilityTransportResult> {
    const startupError = this.startupFailureError()
    if (startupError) return Promise.resolve({ kind: 'not-sent', error: startupError })
    if (
      this.terminatingChild ||
      (this.shutdownTask && payload.type !== 'runtime.shutdown.request')
    ) {
      return Promise.resolve({
        kind: 'not-sent',
        error: UtilityTransportCore.unavailable('Pact background service is shutting down.'),
      })
    }
    const target = this.child
    if (!target) {
      return Promise.resolve({
        kind: 'not-sent',
        error: UtilityTransportCore.unavailable('Pact background service is not running.'),
      })
    }

    const navigationRead = isNavigationReadRequest(payload.type)
    const prior = this.navigationBarrier.current
    if (navigationRead && prior) {
      const busy: UtilityTransportResult = {
        kind: 'not-sent',
        error: { code: 'CONFLICT', message: 'Still loading the previous view. Try again.' },
      }
      if (
        this.inFlightRequests.has(prior.id) ||
        prior.barrierIds.length >= 2 ||
        prior.barrierIds.some((id) => this.inFlightRequests.has(id))
      )
        return Promise.resolve(busy)
      // Navigation reads and this health reply execute synchronously on the same
      // Utility message port. The reply proves that an earlier lost read settled.
      const deadline = performance.now() + timeoutMs
      return this.request(
        { type: 'runtime.health.request' },
        'runtime.health.response',
        Math.min(timeoutMs, REQUEST_TIMEOUT_MS),
        prior,
      ).then((settlement) => {
        const remaining = deadline - performance.now()
        if (
          settlement.kind !== 'response' ||
          this.child !== target ||
          this.navigationBarrier.current === prior ||
          remaining <= 0
        )
          return busy
        return this.request(payload, expectedResponseType, remaining)
      })
    }

    const type = payload.type
    const operation =
      type === 'runtime.shutdown.request'
        ? 'shutdown'
        : type === 'conversation.send.request'
          ? 'send'
          : type === 'conversation.stop.request'
            ? 'stop'
            : type === 'session.fork.request'
              ? 'fork'
              : type.includes('undo')
                ? 'undo'
                : type.includes('runtime-preparation')
                  ? 'readiness'
                  : 'ipc'
    const input = 'input' in payload ? payload.input : undefined
    const sessionId =
      input && typeof input === 'object'
        ? Reflect.get(input, 'sessionId')
        : 'sessionId' in payload
          ? payload.sessionId
          : undefined
    const runId = input && typeof input === 'object' ? Reflect.get(input, 'runId') : undefined
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        const request = this.inFlightRequests.get(requestId)
        if (request) {
          this.finishRequest(
            requestId,
            UtilityTransportCore.requestFailure(request, UtilityTransportCore.timeoutError()),
          )
        }
      }, timeoutMs)
      const request: InFlightRequest = {
        child: target,
        expectedResponseType,
        resolve,
        timeout,
        sent: false,
        startedAt: Date.now(),
        requestType: type,
        operation,
        sessionId: diagnosticUuid(sessionId) ? sessionId : undefined,
        runId: diagnosticUuid(runId) ? runId : undefined,
        logSuccess: operation !== 'ipc' || (this.diagnostics?.isDebugEnabled?.() ?? true),
      }
      this.inFlightRequests.set(requestId, request)
      if (request.logSuccess)
        this.diagnostics?.record(UtilityTransportCore.requestDiagnostic(request, requestId))

      try {
        const packet = { ...payload, requestId }
        if (navigationRead) {
          this.navigationBarrier.registerNavigationRead(target, requestId, expectedResponseType)
        }
        if (navigationBarrierFor) {
          this.navigationBarrier.registerBarrierProbe(navigationBarrierFor, requestId)
        }
        target.postMessage(packet)
        request.sent = true
        const traffic = this.traffic
        if (traffic) {
          try {
            const observed = utilityRequestSchema.safeParse(packet)
            if (observed.success)
              traffic.record(
                'main-utility.request',
                payload.type === 'runtime.health.request' ||
                  payload.type === 'runtime.shutdown.request'
                  ? 'control'
                  : 'business',
                packet,
              )
            else traffic.invalidate('unvalidated_message')
          } catch {
            traffic.invalidate('unvalidated_message')
          }
        }
      } catch {
        this.navigationBarrier.rollbackNavigationRead(requestId)
        if (navigationBarrierFor) {
          this.navigationBarrier.rollbackBarrierProbe(navigationBarrierFor, requestId)
        }
        this.traffic?.invalidate('transport_error')
        this.finishRequest(requestId, {
          kind: 'not-sent',
          error: UtilityTransportCore.unavailable(
            'Couldn’t send the request to Pact background service.',
          ),
        })
      }
    })
  }

  async callResult<TType extends ResultUtilityResponse['type']>(
    payload: UtilityRequestPayload,
    expectedResponseType: TType,
    timeoutMs: number,
    unexpectedMessage: string,
  ): Promise<RpcResult<ResultValueMap[TType]>> {
    const result = await this.request(payload, expectedResponseType, timeoutMs)
    if (result.kind !== 'response') return { ok: false, error: result.error }
    const extracted = extractResponseResult(result.response, expectedResponseType)
    if (!extracted) {
      return { ok: false, error: { code: 'INTERNAL', message: unexpectedMessage } }
    }
    return extracted
  }

  async callUncertain<TType extends ResultUtilityResponse['type']>(
    payload: UtilityRequestPayload,
    expectedResponseType: TType,
    timeoutMs: number,
    unexpectedMessage: string,
    uncertainMessage?: string,
  ): Promise<RpcResult<ResultValueMap[TType]>> {
    const result = await this.request(payload, expectedResponseType, timeoutMs)
    if (result.kind === 'unknown-delivery') {
      return {
        ok: false,
        error: { code: 'UNCERTAIN', message: uncertainMessage ?? result.error.message },
      }
    }
    if (result.kind !== 'response') return { ok: false, error: result.error }
    const extracted = extractResponseResult(result.response, expectedResponseType)
    if (!extracted) {
      return { ok: false, error: { code: 'INTERNAL', message: unexpectedMessage } }
    }
    return extracted
  }

  callPatch(
    payload: UtilityRequestPayload,
    timeoutMs: number,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.callUncertain(
      payload,
      'conversation.patch.response',
      timeoutMs,
      'Unexpected Conversation Patch.',
    )
  }

  async callNative<T extends ResultUtilityResponse['type']>(
    payload: UtilityRequestPayload,
    responseType: T,
  ): Promise<RpcResult<ResultValueMap[T]>> {
    const result = await this.request(payload, responseType, NATIVE_METADATA_TIMEOUT_MS)
    return UtilityTransportCore.toNativeResult(result, responseType)
  }

  async getHealth(): Promise<RpcResult<RuntimeHealth>> {
    const result = await this.request({ type: 'runtime.health.request' }, 'runtime.health.response')
    const healthResult: RpcResult<RuntimeHealth> =
      result.kind !== 'response'
        ? { ok: false, error: result.error }
        : result.response.type !== 'runtime.health.response'
          ? {
              ok: false,
              error: {
                code: 'INTERNAL',
                message: 'Pact background service returned an unexpected status response.',
              },
            }
          : { ok: true, value: result.response.health }

    return healthResult.ok && this.traffic
      ? {
          ok: true,
          value: {
            ...healthResult.value,
            ipcTraffic: logicalIpcTrafficSnapshot(this.traffic.snapshot(), [
              ...(this.workerTraffic
                ?.snapshots()
                .filter((owner) => owner.owner !== 'main-utility') ?? []),
              ...(healthResult.value.ipcTraffic?.owners.filter((owner) =>
                [
                  'utility-markdown',
                  'utility-image',
                  'utility-native-json',
                  'utility-native-fork',
                  'utility-terminal',
                ].includes(owner.owner),
              ) ?? []),
            ]),
          },
        }
      : healthResult
  }

  subscribeNativePresence(listener: (version: NativePresenceVersion) => void): () => void {
    this.nativePresenceListeners.add(listener)
    return () => this.nativePresenceListeners.delete(listener)
  }

  subscribeNativeQuitRecent(
    listener: (version: NativePresenceVersion, sessions: NativeSessionRow[]) => void,
  ): () => void {
    this.nativeQuitRecentListeners.add(listener)
    return () => this.nativeQuitRecentListeners.delete(listener)
  }

  subscribeConversation(
    listener: (patch: ConversationPatch, progress: boolean) => void,
  ): () => void {
    this.conversationListeners.add(listener)
    return () => this.conversationListeners.delete(listener)
  }

  subscribeSessionNotifications(listener: (event: SessionNotificationEvent) => void): () => void {
    this.sessionNotificationListeners.add(listener)
    return () => this.sessionNotificationListeners.delete(listener)
  }

  subscribeSessionCatalogPush(listener: (event: SessionCatalogPushEvent) => void): () => void {
    this.sessionCatalogPushListeners.add(listener)
    return () => this.sessionCatalogPushListeners.delete(listener)
  }
  subscribeCodeIntelligenceChanged(listener: (event: CodeIntelligenceChanged) => void) {
    this.codeListeners.add(listener)
    return () => {
      this.codeListeners.delete(listener)
    }
  }
  subscribeRuntimePreparationInvalidated(
    listener: (event: RuntimePreparationInvalidatedEvent) => void,
  ): () => void {
    this.runtimePreparationInvalidatedListeners.add(listener)
    return () => this.runtimePreparationInvalidatedListeners.delete(listener)
  }

  subscribeTerminalState(listener: (event: TerminalStateEvent) => void): () => void {
    this.terminalStateListeners.add(listener)
    return () => this.terminalStateListeners.delete(listener)
  }

  subscribeTerminalPortRevoked(listener: (event: TerminalPortRevokedEvent) => void): () => void {
    this.terminalPortRevokedListeners.add(listener)
    return () => this.terminalPortRevokedListeners.delete(listener)
  }

  subscribeUtilityExit(listener: () => void): () => void {
    this.utilityExitListeners.add(listener)
    return () => this.utilityExitListeners.delete(listener)
  }

  attachTerminalSubscriptionPort(
    input: { subscriptionId: string; terminalId: string },
    port: MessagePortMain,
  ): Promise<RpcResult<{ attached: true }>> {
    const closePort = (): void => {
      try {
        port.close()
      } catch {
        // Ignore already-closed port.
      }
    }
    const target = this.getActiveChild()
    if (!target) {
      closePort()
      return Promise.resolve({
        ok: false,
        error: UtilityTransportCore.unavailable('Pact background service is not available.'),
      })
    }
    const requestId = randomUUID()
    const packet = terminalPortAttachMessageSchema.parse({
      type: 'terminal.port.attach',
      requestId,
      subscriptionId: input.subscriptionId,
      terminalId: input.terminalId,
    })
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        const pending = this.pendingTerminalPortAttaches.get(requestId)
        if (!pending) return
        this.pendingTerminalPortAttaches.delete(requestId)
        pending.resolve({ ok: false, error: UtilityTransportCore.timeoutError() })
      }, REQUEST_TIMEOUT_MS)
      this.pendingTerminalPortAttaches.set(requestId, { child: target, resolve, timeout })
      try {
        target.postMessage(packet, [port])
        this.traffic?.record('main-utility.control', 'control', packet)
      } catch {
        clearTimeout(timeout)
        this.pendingTerminalPortAttaches.delete(requestId)
        closePort()
        this.traffic?.invalidate('transport_error')
        resolve({
          ok: false,
          error: UtilityTransportCore.unavailable('Couldn’t transfer terminal data port.'),
        })
      }
    })
  }

  detachTerminalSubscriptionPort(input: {
    subscriptionId: string
    terminalId: string
    rendererRetained?: boolean | undefined
  }): boolean {
    // Allow revocations to reach a still-live child even while graceful shutdown is draining PTYs.
    const target = this.child
    if (!target) return false
    const packet = terminalPortDetachMessageSchema.parse({
      type: 'terminal.port.detach',
      subscriptionId: input.subscriptionId,
      terminalId: input.terminalId,
      ...(input.rendererRetained !== undefined ? { rendererRetained: input.rendererRetained } : {}),
    })
    try {
      target.postMessage(packet)
      this.traffic?.record('main-utility.control', 'control', packet)
      return true
    } catch {
      this.traffic?.invalidate('transport_error')
      return false
    }
  }

  shutdown(): Promise<
    RpcResult<{
      flushed: true
      unconfirmedTerminals?: number | undefined
    }>
  > {
    const target = this.child
    if (target)
      this.settleStartup(target, {
        ok: false,
        error: UtilityTransportCore.unavailable('Pact background service is shutting down.'),
      })
    if (this.shutdownTask) return this.shutdownTask
    const deadline = performance.now() + SHUTDOWN_TIMEOUT_MS
    const flushDeadlineAt = Date.now() + SHUTDOWN_TIMEOUT_MS - 1_000
    this.shutdownActive = true
    this.shutdownTask = this.request(
      { type: 'runtime.shutdown.request', flushDeadlineAt },
      'runtime.shutdown.response',
      SHUTDOWN_TIMEOUT_MS - 1_000,
    )
      .then(
        async (
          result,
        ): Promise<
          RpcResult<{
            flushed: true
            unconfirmedTerminals?: number | undefined
          }>
        > => {
          const acknowledged: RpcResult<{
            flushed: true
            unconfirmedTerminals?: number | undefined
          }> =
            result.kind !== 'response'
              ? { ok: false, error: result.error }
              : result.response.type === 'runtime.shutdown.response'
                ? result.response.result
                : {
                    ok: false,
                    error: { code: 'INTERNAL', message: 'Unexpected shutdown acknowledgement.' },
                  }
          this.disposeForTarget(target)
          if (!(await this.reverseChannels.directorySettlement(deadline)))
            return {
              ok: false,
              error: {
                code: 'UNCERTAIN',
                message: 'Couldn’t confirm that background tasks exited cleanly.',
              },
            }
          if (!(await this.reverseChannels.agyStorageSettlement(deadline)))
            return {
              ok: false,
              error: {
                code: 'UNCERTAIN',
                message: 'Couldn’t confirm that background tasks exited cleanly.',
              },
            }
          if (target && !(await this.waitForExit(target, deadline)))
            return {
              ok: false,
              error: {
                code: 'UNCERTAIN',
                message: 'Couldn’t confirm that background tasks exited cleanly.',
              },
            }
          return acknowledged
        },
      )
      .finally(() => {
        this.shutdownActive = false
      })
    return this.shutdownTask
  }

  async settlement(): Promise<void> {
    await Promise.all([this.latestSettlement, this.reverseChannels.settlement()])
  }

  dispose(): void {
    this.disposeForTarget(this.child)
  }

  private disposeForTarget(target: UtilityProcess | undefined): void {
    // Only tear down shared listeners and reverse channels when no replacement child owns them.
    if (this.child !== undefined && this.child !== target) return
    // Main's measurement lives through child shutdown and diagnostic-log close. Its fixed
    // counters survive late deliveries/restarts; disposing this client must not reset them.
    this.conversationListeners.clear()
    this.sessionNotificationListeners.clear()
    this.sessionCatalogPushListeners.clear()
    this.codeListeners.clear()
    this.runtimePreparationInvalidatedListeners.clear()
    this.nativePresenceListeners.clear()
    this.nativeQuitRecentListeners.clear()
    this.terminalStateListeners.clear()
    this.terminalPortRevokedListeners.clear()
    this.utilityExitListeners.clear()
    this.readyChild = undefined
    this.startupDeadline = undefined
    if (target)
      this.settleStartup(target, {
        ok: false,
        error: UtilityTransportCore.unavailable('Pact background service is shutting down.'),
      })
    this.reverseChannels.disposeAll()
    if (!target || this.terminatingChild === target || this.child !== target) return
    this.terminatingChild = target
    this.failChildRequests(
      target,
      UtilityTransportCore.unavailable('Pact background service is shutting down.'),
    )
    try {
      target.kill()
    } catch {
      // A failed kill request does not release the child or its profile ownership.
    }
  }

  private settleStartup(target: UtilityProcess, result: RpcResult<{ ready: true }>): void {
    const waiting = this.startupWait
    if (waiting?.child !== target) return
    clearTimeout(waiting.timeout)
    this.startupWait = undefined
    waiting.resolve(result)
  }

  private waitForExit(target: UtilityProcess, deadline: number): Promise<boolean> {
    if (this.child !== target) return Promise.resolve(true)
    return new Promise((resolve) => {
      const completed = (exited: boolean): void => {
        clearTimeout(timeout)
        target.removeListener('exit', exitedHandler)
        resolve(exited)
      }
      const exitedHandler = (): void => completed(true)
      const timeout = setTimeout(() => completed(false), Math.max(0, deadline - performance.now()))
      target.on('exit', exitedHandler)
    })
  }

  private finishRequest(requestId: string, result: UtilityTransportResult): void {
    const request = this.inFlightRequests.get(requestId)
    if (!request) return
    clearTimeout(request.timeout)
    const resultBody =
      result.kind === 'response' ? Reflect.get(result.response, 'result') : undefined
    const failed = result.kind !== 'response' || resultBody?.ok === false
    const candidateCode = result.kind !== 'response' ? result.error.code : resultBody?.error?.code
    if (this.diagnostics && (failed || request.logSuccess)) {
      const diagnostic = UtilityTransportCore.requestDiagnostic(request, requestId)
      this.diagnostics.record({
        ...diagnostic,
        phase:
          result.kind === 'unknown-delivery' ? 'unknown_delivery' : failed ? 'failed' : 'completed',
        level: failed ? 'warn' : diagnostic.level,
        durationMs: Date.now() - request.startedAt,
        ...(candidateCode ? { code: candidateCode } : {}),
      })
    }
    this.inFlightRequests.delete(requestId)
    request.resolve(result)
  }

  private failChildRequests(target: UtilityProcess, error: AppError): void {
    for (const [requestId, request] of this.inFlightRequests) {
      if (request.child !== target) continue
      this.finishRequest(requestId, UtilityTransportCore.requestFailure(request, error))
    }
    for (const [requestId, pending] of this.pendingTerminalPortAttaches) {
      if (pending.child !== target) continue
      clearTimeout(pending.timeout)
      this.pendingTerminalPortAttaches.delete(requestId)
      pending.resolve({ ok: false, error })
    }
  }

  private receiveResponse(source: UtilityProcess, message: unknown): void {
    const type =
      typeof message === 'object' && message !== null ? Reflect.get(message, 'type') : undefined
    const invalid = (): void => this.traffic?.invalidate('unvalidated_message')
    if (typeof type !== 'string') return invalid()
    if (
      type === terminalPortAttachResponseSchema.shape.type.value ||
      type === terminalPortRevokedEventSchema.shape.type.value
    ) {
      if (type === terminalPortAttachResponseSchema.shape.type.value) {
        const parsed = terminalPortAttachResponseSchema.safeParse(message)
        if (!parsed.success) {
          this.traffic?.invalidate('unvalidated_message')
          return
        }
        this.traffic?.record('utility-main.control', 'control', parsed.data)
        const pending = this.pendingTerminalPortAttaches.get(parsed.data.requestId)
        if (!pending || pending.child !== source) return
        clearTimeout(pending.timeout)
        this.pendingTerminalPortAttaches.delete(parsed.data.requestId)
        if (parsed.data.ok) {
          pending.resolve({ ok: true, value: { attached: true } })
        } else {
          pending.resolve({
            ok: false,
            error: {
              code: parsed.data.code ?? 'CONFLICT',
              message: parsed.data.message ?? 'Terminal subscription could not attach.',
            },
          })
        }
        return
      }
      const parsed = terminalPortRevokedEventSchema.safeParse(message)
      if (!parsed.success) {
        this.traffic?.invalidate('unvalidated_message')
        return
      }
      this.traffic?.record('utility-main.control', 'control', parsed.data)
      if (this.child !== source) return
      for (const listener of Array.from(this.terminalPortRevokedListeners)) {
        listener(parsed.data)
      }
      return
    }

    if (type.startsWith('agy-storage.')) {
      this.reverseChannels.receivePreDiagnostic(
        source,
        message,
        () => source === this.child && !this.terminatingChild,
      )
      return
    }
    if (diagnosticTypes.has(type)) {
      const diagnostic = diagnosticPacketSchema.safeParse(message)
      if (!diagnostic.success) return invalid()
      this.traffic?.record('utility-main.control', 'control', message)
      this.diagnostics?.acceptUtility(source, diagnostic.data)
      return
    }
    if (directoryTypes.has(type)) {
      if (
        !this.reverseChannels.receiveDirectoryOperation(
          source,
          message,
          () => source === this.child,
          this.traffic,
        )
      )
        invalid()
      return
    }
    if (logReadTypes.has(type)) {
      if (
        !this.reverseChannels.receiveDiagnosticLogRead(
          source,
          message,
          () => source === this.child,
          this.traffic,
        )
      )
        invalid()
      return
    }
    if (eventTypes.has(type)) {
      const event = utilityEventSchema.safeParse(message)
      if (!event.success) return invalid()
      this.traffic?.record(
        'utility-main.event',
        event.data.type === 'runtime.startup-failed.event' ||
          event.data.type === 'runtime.ready.event'
          ? 'control'
          : 'business',
        message,
      )
      if (this.child !== source) return
      if (event.data.type === 'runtime.startup-failed.event') {
        if (this.startupFailure) return
        this.startupFailure = event.data
        const error = this.startupFailureError()!
        this.settleStartup(source, { ok: false, error })
        for (const [requestId, request] of this.inFlightRequests) {
          if (request.child !== source) continue
          this.finishRequest(
            requestId,
            event.data.stage === 'persistence'
              ? { kind: 'not-sent', error }
              : UtilityTransportCore.requestFailure(request, error),
          )
        }
        try {
          const packet = runtimeStartupFailureAckSchema.parse({
            type: 'runtime.startup-failed.ack',
            failureId: event.data.failureId,
          })
          source.postMessage(packet)
          this.traffic?.record('main-utility.control', 'control', packet)
        } catch {
          this.traffic?.invalidate('transport_error')
          /* The retained failure remains available even when the failed child has exited. */
        }
        try {
          this.startupFailureCallback?.(event.data)
        } catch {
          this.diagnostics?.record({
            operation: 'utility',
            phase: 'failed',
            level: 'error',
            code: 'STARTUP_FAILURE_DISPLAY_FAILED',
          })
        }
        return
      }
      if (event.data.type === 'runtime.ready.event') {
        if (this.shutdownTask || this.terminatingChild || this.startupFailure) return
        this.readyChild = source
        this.startupDeadline = undefined
        this.settleStartup(source, { ok: true, value: { ready: true } })
      }
      if (event.data.type === 'native-presence.quit-recent.event') {
        for (const listener of this.nativeQuitRecentListeners)
          listener(event.data.version, event.data.sessions)
      }
      if (event.data.type === 'native-presence.changed.event') {
        for (const listener of this.nativePresenceListeners) listener(event.data.version)
      }
      if (event.data.type === 'conversation.patch.event') {
        for (const listener of this.conversationListeners)
          listener(event.data.patch, event.data.progress)
      }
      if (event.data.type === 'session.notification.event') {
        for (const listener of this.sessionNotificationListeners) listener(event.data.event)
      }
      if (event.data.type === 'session-catalog.push.event') {
        for (const listener of this.sessionCatalogPushListeners) listener(event.data.event)
      }
      if (event.data.type === 'code-intelligence.changed') {
        for (const listener of this.codeListeners) listener(event.data)
      }
      if (event.data.type === 'runtime-preparation.invalidated.event') {
        for (const listener of this.runtimePreparationInvalidatedListeners) {
          listener(event.data.event)
        }
      }
      if (event.data.type === 'terminal.state.event') {
        const stateEvent = event.data.event
        this.terminalMirror.applyStateEvent(stateEvent)
        for (const listener of this.terminalStateListeners) listener(stateEvent)
      }
      return
    }

    if (!responseTypes.has(type)) return invalid()
    const parsed = utilityResponseSchema.safeParse(message)
    if (!parsed.success) {
      invalid()
      return
    }
    this.traffic?.record(
      'utility-main.reply',
      parsed.data.type === 'runtime.health.response' ||
        parsed.data.type === 'runtime.shutdown.response'
        ? 'control'
        : 'business',
      message,
    )
    if (this.child !== source) return

    this.navigationBarrier.observeResponse(source, parsed.data.requestId, parsed.data.type)

    const request = this.inFlightRequests.get(parsed.data.requestId)
    if (!request || request.child !== source || request.expectedResponseType !== parsed.data.type)
      return
    this.finishRequest(parsed.data.requestId, { kind: 'response', response: parsed.data })
  }

  private startupFailureError(): AppError | undefined {
    if (!this.startupFailure) return undefined
    return {
      code: this.startupFailure.code,
      message: `Pact stopped opening its data: ${this.startupFailure.reason}. Existing data and recovery files are preserved.`,
    }
  }

  private static requestFailure(request: InFlightRequest, error: AppError): UtilityTransportResult {
    return request.sent ? { kind: 'unknown-delivery', error } : { kind: 'not-sent', error }
  }

  private static requestDiagnostic(request: InFlightRequest, operationId: string): DiagnosticEvent {
    return {
      operation: request.operation,
      operationId,
      requestType: request.requestType,
      phase: 'started',
      scope: 'request',
      level: request.operation === 'ipc' ? 'debug' : 'info',
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.runId ? { runId: request.runId } : {}),
    }
  }
}
