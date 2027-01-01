import type {
  ConversationPatch,
  ImageReadInput,
  ImageReadPart,
  RemoteAddedHost,
  RemoteAllowedRpcMethod,
  RemoteEncryptedAppMessage,
  RemoteHostConnectionState,
  RemoteRelayServerMessage,
  RemoteRelayErrorCode,
  RemoteFailure,
  RpcResult,
  CodeIntelligenceChanged,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
} from '@pact/contracts'
import type { DiagnosticEvent, DiagnosticFailureSource } from '@pact/contracts/diagnostics'

import {
  appErrorSchema,
  REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST,
  REMOTE_HOST_AUTH_MAX_SKEW_MS,
  REMOTE_OUTBOUND_BUFFER_MAX_BYTES,
  REMOTE_PROTOCOL_VERSION,
  remoteRelayVersionMismatch,
  remoteVersionMismatch,
  REMOTE_RPC_TIMEOUT_MS,
  remoteEncryptedAppMessageSchema,
  remoteRelayServerMessageSchema,
  remoteSessionHandshakeMessageSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'
import { diagnosticRequestTypeSchema } from '@pact/contracts/diagnostics'
import { utf8ByteLength } from '@pact/contracts/utf8'

import type { EphemeralX25519KeyPair, RemoteClientIdentity } from '../crypto/index.js'

import { decodeUtf8Fatal, utf8 } from '../crypto/bytes.js'
import {
  computeSessionTranscriptHash,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  deriveSessionKeys,
  logicalMessageChunks,
  decodeBinaryRelayFrame,
  encodeBinaryRelayFrame,
  encryptedChunkWireBytes,
  CRYPTO_CHUNK_PAYLOAD_BYTES,
  type RemoteAeadChannelLike,
  type DerivedSessionKeys,
  importEd25519Pkcs8Identity,
  CRYPTO_MAX_MESSAGE_BYTES,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signSessionClientHello,
  verifyTranscriptSignature,
} from '../crypto/index.js'
import {
  openRelayWebSocket,
  RelayTokenConfigError,
  relayUpgradeStatus,
  type RelayConnectionOptions,
} from './relay-socket.js'
import { RemoteImageCache } from './remote-image-cache.js'
import {
  matchesProposalResponse,
  proposalExpectation,
  responseValidatorFor,
  type ProposalExpectation,
  type RemoteRpcResponseMap,
} from './responses.js'

const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const PING_INTERVAL_MS = 30_000
const HANDSHAKE_TIMEOUT_MS = 10_000
const HANDSHAKE_CLOSE_GRACE_MS = 2_000
const MAX_CLOSING_SOCKETS = 2
const MAX_SYNC_CONTROL_BYTES = 4_096
const MAX_PENDING_RPCS = 64
const MAX_QUEUE_BYTES = 16 * 1024 * 1024
const MAX_INBOUND_FRAMES = 128
const MAX_RELAY_ENVELOPE_BYTES = 520 * 1024

function connectionQueue() {
  return {
    sendChain: Promise.resolve(),
    recvChain: Promise.resolve(),
    outboundBytes: 0,
    outboundCount: 0,
    inboundBytes: 0,
    inboundCount: 0,
    reportedMonthlyLimit: false,
  }
}

const MAX_READY_WAITERS = 64
/**
 * Leaves room for up to `MAX_CLIENTS_PER_ROOM` (4) clients' `1 MiB` bursts alongside Host's
 * `7 MiB` egress burst (`7 + 4 = 11 MiB < 12 MiB` Relay room burst) while comfortably fitting
 * every paced upload RPC (`<= 466 KiB` wire) with zero initial delay.
 */
const CLIENT_UPLOAD_BUCKET_BURST_BYTES = 1 * 1024 * 1024
const CLIENT_UPLOAD_BUCKET_RATE_BYTES_PER_SEC = 920 * 1024
const MAX_UPLOAD_PACING_WAIT_MS = 60_000
const REMOTE_PACED_UPLOAD_METHODS: ReadonlySet<RemoteAllowedRpcMethod> = new Set([
  'conversation.image.write.request',
  'conversation.input.request',
])
const REMOTE_NO_WAIT_TERMINAL_MUTATIONS: ReadonlySet<RemoteAllowedRpcMethod> = new Set([
  'terminal.claim-control.request',
  'terminal.create.request',
  'terminal.write.request',
  'terminal.resize.request',
  'terminal.close.request',
  'project-scripts.run.request',
])

export const REMOTE_MEDIA_TIMEOUT_METHODS: ReadonlySet<RemoteAllowedRpcMethod> = new Set([
  'project-directory.list.request',
  'session-worktree.inspect-main.request',
  'session-worktree.inspect-exit.request',
  'worktree-delivery.inspect.request',
  'project-file.read.request',
  'project-image.read.request',
  'project-image.chunk.request',
  'conversation.image.write.request',
  'conversation.image.read.request',
  'conversation.input.request',
  'workspace-changes.read-line-origins.request',
  'session-diff.read.request',
  'session-diff.file-read.request',
  'working-tree-diff.read.request',
  'working-tree-diff.file-read.request',
  'workspace-changes.read.request',
  'workspace-changes.file-read.request',
  'universal-skills.list.request',
  'universal-skill-preview.read.request',
  'skill-document.read.request',
  'runtime-preparation.get.request',
])

export const REMOTE_SEND_TIMEOUT_METHODS: ReadonlySet<RemoteAllowedRpcMethod> = new Set([
  'universal-skill-proposal.resolve.request',
  'conversation.send.request',
  'project-session-defaults.get.request',
  'project-session-defaults.save.request',
  'project-session-defaults.reset.request',
  'project-catalog.archive.request',
  'project-catalog.restore.request',
  'workspace-archive.prepare.request',
  'workspace-archive.cancel.request',
  'session.create.request',
  'session.archive.request',
  'session.delete.prepare.request',
  'session.delete.confirm.request',
  'session.fork.request',
  'session-creation.prepare.request',
  'session-lead-model.save.request',
  'session-checkpoints.restore.request',
  'session-checkpoints.restore-and-fork.request',
  'session-worktree.bind.request',
  'session-worktree.recreate.request',
  'worktree-delivery.commit.request',
  'worktree-delivery.squash-merge.request',
  'worktree-delivery.undo-merge.request',
  'workspace-hunk.reject.request',
  'workspace-changes.undo.request',
  'collaboration.action.request',
])

/**
 * Complete set of state-mutating remote RPCs.
 * Once handed to the wire (`sentOverWire === true`), ANY disconnect, dispose, timeout, or invalid
 * response MUST settle as `UNCERTAIN` so callers verify durable state rather than assuming non-delivery.
 */
const REMOTE_MUTATION_METHOD_LIST = [
  'universal-skill-proposal.resolve.request',
  'code-review-decisions.set.request',
  'code-review-decisions.clear.request',
  'workspace-hunk.reject.request',
  'project-session-defaults.save.request',
  'project-session-defaults.reset.request',
  'project-catalog.rename.request',
  'project-catalog.archive.request',
  'project-catalog.restore.request',
  'workspace-archive.prepare.request',
  'workspace-archive.cancel.request',
  'session-group.create.request',
  'session-group.update.request',
  'session-group.move.request',
  'session-group.dissolve.request',
  'session-group.set.request',
  'session.create.request',
  'session.rename.request',
  'session.mark-read.request',
  'session.archive.request',
  'session.restore.request',
  'session.delete.prepare.request',
  'session.delete.confirm.request',
  'session-sidebar-hidden.set.request',
  'session-pin.set.request',
  'session-settings.save.request',
  'session-permission.save.request',
  'session-speed.save.request',
  'session-lead-model.save.request',
  'session.fork.request',
  ...REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST,
  'conversation.input.request',
  'conversation.image.write.request',
  'conversation.breaker.respond.request',
  'side-chat.create.request',
  'side-chat.discard-empty.request',
  'session-checkpoints.restore.request',
  'session-checkpoints.restore-and-fork.request',
  'session-worktree.bind.request',
  'session-worktree.recreate.request',
  'worktree-delivery.commit.request',
  'worktree-delivery.squash-merge.request',
  'worktree-delivery.undo-merge.request',
  'terminal.claim-control.request',
  'terminal.create.request',
  'terminal.write.request',
  'terminal.resize.request',
  'terminal.close.request',
  'project-scripts.run.request',
] as const satisfies readonly RemoteAllowedRpcMethod[]
export const REMOTE_MUTATION_METHODS: ReadonlySet<RemoteAllowedRpcMethod> = new Set(
  REMOTE_MUTATION_METHOD_LIST,
)

function timeoutForRemoteMethod(method: RemoteAllowedRpcMethod): number {
  if (
    method === 'code-intelligence.read-hover' ||
    method === 'code-intelligence.query-locations' ||
    method === 'code-intelligence.read-symbols'
  )
    return REMOTE_RPC_TIMEOUT_MS.codeIntelligenceQuery
  if (method.startsWith('code-intelligence.')) return REMOTE_RPC_TIMEOUT_MS.codeIntelligence
  if (REMOTE_SEND_TIMEOUT_METHODS.has(method)) return REMOTE_RPC_TIMEOUT_MS.send
  if (REMOTE_MEDIA_TIMEOUT_METHODS.has(method)) return REMOTE_RPC_TIMEOUT_MS.media
  return REMOTE_RPC_TIMEOUT_MS.read
}

interface UploadPacingWaiter {
  readonly needed: number
  readonly deadlineAt: number
  readonly epoch: number
  readonly resolve: (outcome: 'ok' | 'timeout' | 'disconnected') => void
}

interface PendingRemoteRpc {
  readonly requestId: string
  readonly method: RemoteAllowedRpcMethod
  readonly delivery: { sentOverWire: boolean }
  readonly expectedProposal?: ProposalExpectation
  readonly startedAtMs: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort?: (() => void) | undefined
  readonly resolve: (result: RpcResult<unknown>) => void
}

export type ClientIdentityInput =
  | RemoteClientIdentity
  | Parameters<typeof importEd25519Pkcs8Identity>[0]
export type RelayControlError = 'incompatible_version' | 'unauthorized' | 'monthly_limit'
export interface RemoteClientTransportOptions extends RelayConnectionOptions {
  readonly createAeadChannel?:
    | ((role: 'host' | 'client', keys: DerivedSessionKeys) => RemoteAeadChannelLike)
    | undefined
  readonly host: RemoteAddedHost
  readonly clientIdentity: ClientIdentityInput
  readonly onStateChange: (state: RemoteHostConnectionState, latencyMs?: number) => void
  readonly onConnected?: (() => void) | undefined
  readonly onConversationPatch: (patch: ConversationPatch, progress: boolean) => void
  readonly onSessionCatalogPush: (event: SessionCatalogPushEvent) => void
  readonly onCodeIntelligenceChanged?: ((event: CodeIntelligenceChanged) => void) | undefined
  readonly onRuntimePreparationInvalidated?:
    | ((event: RuntimePreparationInvalidatedEvent) => void)
    | undefined
  readonly onRelayControlError?: ((error: RelayControlError | null) => void) | undefined
  readonly recordDiagnostic?: ((event: DiagnosticEvent) => void) | undefined
}

/**
 * Single active remote host E2EE WSS client transport.
 * Performs mutual Ed25519 + ephemeral X25519 session handshake (with strict `relayOrigin`,
 * timestamp skew, and 10s handshake deadline), AES-256-GCM AEAD framing with anti-replay /
 * anti-reflection, bounded queues & single monotonic RPC deadlines, unified `UNCERTAIN`
 * settlement for in-flight mutations, 128 MiB generation-scoped image prefetch cache, and
 * exponential backoff reconnect (stopping cleanly on explicit Host disconnect `4003`).
 */
export class RemoteClientTransport {
  readonly host: RemoteAddedHost
  private readonly relayOptions: RelayConnectionOptions
  private readonly expectedRelayOrigin: string | undefined
  private readonly clientIdentity: RemoteClientIdentity
  private readonly onStateChange: (state: RemoteHostConnectionState, latencyMs?: number) => void
  private readonly onConnected: (() => void) | undefined
  private readonly onConversationPatch: (patch: ConversationPatch, progress: boolean) => void
  private readonly onSessionCatalogPush: (event: SessionCatalogPushEvent) => void
  private readonly onCodeIntelligenceChanged: RemoteClientTransportOptions['onCodeIntelligenceChanged']
  private readonly onRuntimePreparationInvalidated:
    | ((event: RuntimePreparationInvalidatedEvent) => void)
    | undefined
  private readonly onRelayControlError: ((error: RelayControlError | null) => void) | undefined
  private readonly recordDiagnostic: ((event: DiagnosticEvent) => void) | undefined

  readonly imageCache = new RemoteImageCache()
  private imageGenerationAbort = new AbortController()
  private ws: WebSocket | undefined
  private readonly closingSockets = new Set<WebSocket>()
  private readonly detachSocket = new WeakMap<WebSocket, () => void>()
  private state: RemoteHostConnectionState = 'connecting'
  private latencyMs: number | undefined
  private readonly createAeadChannel: NonNullable<RemoteClientTransportOptions['createAeadChannel']>
  private channel: RemoteAeadChannelLike | undefined
  private reassembler = new RemoteMessageReassembler()
  private nextStreamId = 1

  private pendingHandshake:
    | {
        readonly relayOrigin: string
        readonly clientEphemeral: EphemeralX25519KeyPair
        readonly clientNonce: string
        readonly clientTimestampMs: number
      }
    | undefined

  private readonly pendingRpcs = new Map<string, PendingRemoteRpc>()
  private readonly readyWaiters = new Set<(ok: boolean) => void>()
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private reconnectAttempt = 0
  private haltReconnect = false
  private lastFailureReason: RemoteRelayErrorCode | undefined
  private receivedRelayChallenge = false
  private reportedRelayIncompatible = false
  private pendingCloseState: RemoteHostConnectionState | undefined
  private uploadBucketTokens = CLIENT_UPLOAD_BUCKET_BURST_BYTES
  private uploadBucketLastRefillMs = performance.now()
  private socketEpoch = 0
  private queue = connectionQueue()
  private readonly uploadPacingQueue: UploadPacingWaiter[] = []
  private uploadPacingTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(options: RemoteClientTransportOptions) {
    this.createAeadChannel =
      options.createAeadChannel ?? ((role, keys) => new RemoteAeadChannel(role, keys))
    this.host = options.host
    this.relayOptions = {
      relayUrl: options.relayUrl,
      relayToken: options.relayToken,
      authMode: options.authMode ?? ('sign' in options.clientIdentity ? 'first-frame' : 'header'),
      webSocketFactory: options.webSocketFactory,
    }
    const validated = validateRemoteRelayUrl(options.relayUrl)
    this.expectedRelayOrigin = validated.ok ? validated.value.relayOrigin : undefined
    this.clientIdentity =
      'sign' in options.clientIdentity
        ? options.clientIdentity
        : importEd25519Pkcs8Identity(options.clientIdentity)
    this.onStateChange = options.onStateChange
    this.onConnected = options.onConnected
    this.onConversationPatch = options.onConversationPatch
    this.onSessionCatalogPush = options.onSessionCatalogPush
    this.onCodeIntelligenceChanged = options.onCodeIntelligenceChanged
    this.onRuntimePreparationInvalidated = options.onRuntimePreparationInvalidated
    this.onRelayControlError = options.onRelayControlError
    this.recordDiagnostic = options.recordDiagnostic
    this.connect()
  }

  private emitRpcFailureDiagnostic(
    method: RemoteAllowedRpcMethod | undefined,
    phase: 'failed' | 'timeout' | 'dropped',
    code: DiagnosticEvent['code'],
    failureSource: DiagnosticFailureSource,
    startedAtMs?: number,
  ): void {
    if (!this.recordDiagnostic) return
    try {
      const parsedRequestType = method ? diagnosticRequestTypeSchema.safeParse(method) : undefined
      const durationMs =
        startedAtMs !== undefined
          ? Math.max(0, Math.round(performance.now() - startedAtMs))
          : undefined
      this.recordDiagnostic({
        operation: 'ipc',
        phase,
        level: 'warn',
        scope: 'request',
        ...(parsedRequestType?.success ? { requestType: parsedRequestType.data } : {}),
        ...(code ? { code } : {}),
        failureSource,
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
    } catch {
      // Diagnostics are best-effort observation and must never block RPC settlement or teardown.
    }
  }

  private emitProtocolDropDiagnostic(): void {
    this.emitRpcFailureDiagnostic(undefined, 'dropped', 'protocol_error', 'transport_failure')
  }

  get isAutoReconnecting(): boolean {
    return !this.disposed && !this.haltReconnect && this.state !== 'connected'
  }

  get failureReason(): RemoteRelayErrorCode | undefined {
    return this.lastFailureReason
  }

  getState(): RemoteHostConnectionState {
    return this.state
  }

  getLatencyMs(): number | undefined {
    return this.latencyMs
  }

  async waitUntilConnected(timeoutMs: number = 10_000, signal?: AbortSignal): Promise<boolean> {
    if (this.disposed || this.haltReconnect || signal?.aborted) return false
    if (this.state === 'connected' && this.channel) return true
    if (timeoutMs <= 0 || this.readyWaiters.size >= MAX_READY_WAITERS) return false
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.readyWaiters.delete(done)
        resolve(ok)
      }
      const onAbort = (): void => done(false)
      const timer = setTimeout(() => done(false), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.readyWaiters.add(done)
    })
  }

  /**
   * Reads a conversation image part, transparently serving subsequent 32 KiB slices of
   * `original` images from client RAM populated by Host's 256 KiB streaming prefetch.
   */
  async readConversationImage(
    input: ImageReadInput,
    signal?: AbortSignal,
  ): Promise<RpcResult<ImageReadPart>> {
    const genSignal = this.imageGenerationAbort.signal
    const readSignal = signal ? AbortSignal.any([signal, genSignal]) : genSignal
    const generation = this.imageCache.getGeneration()
    const invalidated = () =>
      readSignal.aborted || this.disposed || this.imageCache.getGeneration() !== generation
    const cancelled: RpcResult<never> = {
      ok: false,
      error: { code: 'TIMEOUT', message: 'Image read cancelled.' },
    }
    if (invalidated()) return cancelled
    if (input.variant === 'original' && input.offset > 0) {
      if (this.state === 'connected' && this.channel) {
        const cached = await this.imageCache.readSlice({
          hostId: this.host.hostId,
          sessionId: input.sessionId,
          imageId: input.imageId,
          variant: input.variant,
          offset: input.offset,
          signal: readSignal,
        })
        if (invalidated()) return cancelled
        if (cached) return { ok: true, value: cached }
      }
    }

    const res = await this.call('conversation.image.read.request', { input }, undefined, readSignal)
    if (!res.ok) return res
    if (invalidated()) return cancelled
    if (input.offset === 0 && input.variant === 'original') {
      this.imageCache.admitFirstPart(
        this.host.hostId,
        input.sessionId,
        'original',
        res.value,
        generation,
      )
    }
    return res
  }

  // handleEncryptedAppMessage resolves success only with the pending method's parsed DTO.
  call<M extends RemoteAllowedRpcMethod>(
    method: M,
    payload?: Record<string, unknown>,
    explicitTimeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<RpcResult<RemoteRpcResponseMap[M]>>
  async call(
    method: RemoteAllowedRpcMethod,
    payload?: Record<string, unknown>,
    explicitTimeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<RpcResult<unknown>> {
    const startedAtMs = performance.now()
    const failBeforeSend = (
      code: 'TIMEOUT' | 'RUNTIME_UNAVAILABLE',
      message: string,
      remoteFailure?: RemoteFailure,
    ): RpcResult<never> => {
      this.emitRpcFailureDiagnostic(
        method,
        code === 'TIMEOUT' ? 'timeout' : 'failed',
        code,
        code === 'TIMEOUT' ? 'timeout' : 'transport_failure',
        startedAtMs,
      )
      return { ok: false, error: { code, message, ...(remoteFailure ? { remoteFailure } : {}) } }
    }

    const unavailable = (message: string): RpcResult<never> =>
      this.lastFailureReason === 'incompatible_version'
        ? failBeforeSend(
            'RUNTIME_UNAVAILABLE',
            'Incompatible Pact protocol version.',
            'incompatible',
          )
        : failBeforeSend('RUNTIME_UNAVAILABLE', message, 'connection_unavailable')

    const cancelledBeforeSend = (): RpcResult<never> => {
      if (signal?.reason === 'connection_unavailable')
        return unavailable('Remote host disconnected before request was sent.')
      if (signal?.reason === 'workspace_switched') {
        return failBeforeSend(
          'RUNTIME_UNAVAILABLE',
          'Remote host connection was superseded.',
          'connection_unavailable',
        )
      }
      return failBeforeSend('TIMEOUT', `Remote request cancelled before sending (${method}).`)
    }
    if (signal?.aborted) return cancelledBeforeSend()
    if (this.disposed) {
      return unavailable('Remote host disconnected before request was sent.')
    }
    if (this.haltReconnect) {
      return unavailable('Remote host is currently offline or reconnecting.')
    }

    if (this.pendingRpcs.size + this.uploadPacingQueue.length >= MAX_PENDING_RPCS) {
      return failBeforeSend('RUNTIME_UNAVAILABLE', 'Too many concurrent remote requests in flight.')
    }

    const isPacedUpload = REMOTE_PACED_UPLOAD_METHODS.has(method)
    const callEpoch = this.socketEpoch
    const methodTimeout = timeoutForRemoteMethod(method)
    const maxTimeout = isPacedUpload
      ? Math.max(methodTimeout, MAX_UPLOAD_PACING_WAIT_MS)
      : methodTimeout
    const totalTimeoutMs = Math.max(
      1,
      explicitTimeoutMs !== undefined ? Math.min(explicitTimeoutMs, maxTimeout) : methodTimeout,
    )
    const deadlineAt = startedAtMs + totalTimeoutMs

    const requestId = globalThis.crypto.randomUUID()
    const pacingOutcome = await this.acquireUploadBudget(
      method,
      payload,
      deadlineAt,
      callEpoch,
      requestId,
    )
    if (signal?.aborted) return cancelledBeforeSend()
    if (pacingOutcome === 'timeout') {
      return failBeforeSend('TIMEOUT', `Remote upload pacing timed out before sending (${method}).`)
    }
    if (
      pacingOutcome === 'disconnected' ||
      this.disposed ||
      this.haltReconnect ||
      (isPacedUpload && this.socketEpoch !== callEpoch)
    ) {
      return unavailable('Remote host disconnected before upload pacing completed.')
    }

    if (
      REMOTE_NO_WAIT_TERMINAL_MUTATIONS.has(method) &&
      (this.state !== 'connected' || !this.channel || this.socketEpoch !== callEpoch)
    ) {
      return unavailable('Remote host is currently offline or reconnecting.')
    }

    if (this.state !== 'connected' || !this.channel) {
      const waitBudget = Math.min(8_000, Math.max(0, Math.ceil(deadlineAt - performance.now())))
      const ready = await this.waitUntilConnected(waitBudget, signal)
      if (signal?.aborted) return cancelledBeforeSend()
      if (
        !ready ||
        this.disposed ||
        !this.channel ||
        (isPacedUpload && this.socketEpoch !== callEpoch)
      ) {
        return unavailable('Remote host is currently offline or reconnecting.')
      }
    }

    const remainingMs = Math.ceil(deadlineAt - performance.now())
    if (remainingMs <= 0) {
      return failBeforeSend('TIMEOUT', `Remote request timed out before sending (${method}).`)
    }

    if (this.pendingRpcs.size >= MAX_PENDING_RPCS) {
      return failBeforeSend('RUNTIME_UNAVAILABLE', 'Too many concurrent remote requests in flight.')
    }

    if (
      (isPacedUpload || REMOTE_NO_WAIT_TERMINAL_MUTATIONS.has(method)) &&
      (this.state !== 'connected' || !this.channel || this.socketEpoch !== callEpoch)
    ) {
      return unavailable('Remote host disconnected before request was sent.')
    }

    const expectedProposal = proposalExpectation(method, payload)
    if (expectedProposal === null)
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid Skill proposal input.' } }
    const delivery = { sentOverWire: false }
    const sent = this.sendEncrypted(
      {
        kind: 'rpc.request',
        requestId,
        method,
        ...(payload ? { payload } : {}),
      },
      signal,
      deadlineAt,
      () => {
        delivery.sentOverWire = true
      },
    )
    if (sent === 'disconnected') {
      return unavailable('Remote host disconnected before request was sent.')
    }
    if (sent === 'buffer_saturated') {
      return failBeforeSend(
        'RUNTIME_UNAVAILABLE',
        'Remote outbound buffer saturated before request was sent.',
      )
    }

    return new Promise<RpcResult<unknown>>((resolve) => {
      const onAbort = (): void => {
        const pending = this.pendingRpcs.get(requestId)
        if (!pending) return
        this.pendingRpcs.delete(requestId)
        if (this.state !== 'connected' || !this.channel) {
          this.rejectDisconnected(pending)
          return
        }
        clearTimeout(timer)
        if (!delivery.sentOverWire) {
          resolve(cancelledBeforeSend())
          return
        }
        const uncertain = delivery.sentOverWire && REMOTE_MUTATION_METHODS.has(method)
        const code = uncertain ? 'UNCERTAIN' : 'TIMEOUT'
        resolve({
          ok: false,
          error: {
            code,
            message: uncertain
              ? `Remote request cancelled after sending (${method}); status uncertain.`
              : `Remote request cancelled (${method}).`,
          },
        })
        this.emitRpcFailureDiagnostic(method, 'timeout', code, 'timeout', startedAtMs)
      }
      const cleanupAbort = signal
        ? () => {
            signal.removeEventListener('abort', onAbort)
          }
        : undefined
      const timer = setTimeout(() => {
        if (!this.pendingRpcs.delete(requestId)) return
        cleanupAbort?.()
        const uncertain = delivery.sentOverWire && REMOTE_MUTATION_METHODS.has(method)
        const code = uncertain ? 'UNCERTAIN' : 'TIMEOUT'
        resolve({
          ok: false,
          error: {
            code,
            message: uncertain
              ? `Remote request timed out after sending (${method}); status uncertain.`
              : `Remote request timed out (${method}).`,
          },
        })
        this.emitRpcFailureDiagnostic(method, 'timeout', code, 'timeout', startedAtMs)
      }, remainingMs)

      this.pendingRpcs.set(requestId, {
        requestId,
        method,
        delivery,
        ...(expectedProposal ? { expectedProposal } : {}),
        startedAtMs,
        timer,
        cleanupAbort,
        resolve,
      })
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Releases transient workspace buffers (queued upload pacing waiters and prefetched original
   * image RAM) when returning to a local workspace while keeping the E2EE transport warm.
   */
  clearWorkspaceBuffers(): void {
    this.cancelUploadPacing()
    this.resetImageGeneration()
  }

  private resetImageGeneration(): void {
    this.imageGenerationAbort.abort()
    this.imageGenerationAbort = new AbortController()
    this.imageCache.clear()
  }

  dispose(): void {
    this.disposed = true
    this.socketEpoch += 1
    this.cancelUploadPacing()
    this.clearHandshakeTimer()
    this.clearReconnectTimer()
    this.stopPingLoop()
    const ws = this.ws
    this.ws = undefined
    this.channel = undefined
    this.pendingHandshake = undefined
    this.receivedRelayChallenge = false
    this.reportedRelayIncompatible = false
    this.reassembler.clear()
    this.setState('disconnected')
    this.rejectAllPending()
    this.resetImageGeneration()
    this.notifyReadyWaiters(false)
    if (ws) this.closingSockets.add(ws)
    for (const socket of this.closingSockets) {
      this.detachSocket.get(socket)?.()
      try {
        socket.close(1000, 'Client disconnected')
      } catch {
        // ignore
      }
    }
    this.closingSockets.clear()
  }

  private connect(): void {
    if (
      this.disposed ||
      this.haltReconnect ||
      this.ws ||
      this.closingSockets.size >= MAX_CLOSING_SOCKETS
    )
      return
    if (!this.expectedRelayOrigin) {
      this.haltReconnect = true
      this.setState('error', 'connection_failed')
      this.notifyReadyWaiters(false)
      return
    }
    this.clearReconnectTimer()
    this.clearHandshakeTimer()
    this.stopPingLoop()
    this.socketEpoch += 1
    this.channel = undefined
    this.pendingHandshake = undefined
    this.receivedRelayChallenge = false
    this.reportedRelayIncompatible = false
    this.pendingCloseState = undefined
    this.reassembler.clear()
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting')

    let ws: WebSocket
    try {
      ws = openRelayWebSocket(this.relayOptions)
    } catch (error) {
      if (error instanceof RelayTokenConfigError) {
        this.haltReconnect = true
        this.setState('error', 'unauthorized')
        this.onRelayControlError?.('unauthorized')
        this.notifyReadyWaiters(false)
        return
      }
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    const queue = connectionQueue()
    this.queue = queue

    const epoch = this.socketEpoch
    let closingEpoch: number | undefined
    const current = () => this.ws === ws && this.socketEpoch === epoch
    const detachIO = () => {
      ws.removeEventListener?.('message', onMessage)
      ws.removeEventListener?.('error', onError)
    }
    const finishClose = (code: number, physicalClosed = false) => {
      if (this.ws !== ws || this.socketEpoch !== (closingEpoch ?? epoch)) return
      detachIO()
      if (!physicalClosed) this.closingSockets.add(ws)
      this.ws = undefined
      this.channel = undefined
      this.pendingHandshake = undefined
      this.clearHandshakeTimer()
      this.stopPingLoop()
      this.socketEpoch += 1
      this.cancelUploadPacing()
      this.reassembler.clear()
      const closeState = this.pendingCloseState
      this.pendingCloseState = undefined
      const beforeChallenge = !this.receivedRelayChallenge
      this.receivedRelayChallenge = false
      if (code === 4002) {
        this.haltReconnect = true
        this.setState('error', 'incompatible_version')
        if (beforeChallenge && !this.reportedRelayIncompatible) {
          this.reportedRelayIncompatible = true
          this.onRelayControlError?.('incompatible_version')
        }
      } else if (code === 4029) {
        this.haltReconnect = true
        this.setState('error', 'monthly_limit')
        this.reportMonthlyLimit()
      } else if (beforeChallenge && code === 4001 && !this.haltReconnect) {
        this.haltReconnect = true
        this.setState('error', 'unauthorized')
        this.onRelayControlError?.('unauthorized')
      } else if (!this.haltReconnect) {
        if (code === 4003) {
          this.haltReconnect = true
          this.setState('disconnected')
        } else {
          this.setState(closeState ?? 'reconnecting')
        }
      }
      this.rejectAllPending()
      this.resetImageGeneration()
      if (this.haltReconnect || closeState === 'offline') this.notifyReadyWaiters(false)
      if (!this.haltReconnect && this.closingSockets.size < MAX_CLOSING_SOCKETS)
        this.scheduleReconnect()
    }

    // Invalidate late handshake continuations first. Reuse the timer slot so a silent
    // peer cannot keep this socket (and the reconnect loop) pending indefinitely.
    this.handshakeTimer = setTimeout(() => {
      if (!current() || this.channel) return
      closingEpoch = ++this.socketEpoch
      this.pendingHandshake = undefined
      this.handshakeTimer = setTimeout(() => finishClose(1006), HANDSHAKE_CLOSE_GRACE_MS)
      try {
        ws.close(1000, 'Handshake timeout')
      } catch {
        finishClose(1006, ws.readyState === WebSocket.CLOSED)
      }
    }, HANDSHAKE_TIMEOUT_MS)

    const onMessage = (event: MessageEvent) => {
      if (!current() || this.haltReconnect) return
      const data: unknown = event.data
      const message =
        typeof data === 'string'
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : undefined
      if (message === undefined || message.length > MAX_RELAY_ENVELOPE_BYTES) {
        ws.close(4008, 'Invalid relay message')
        return
      }
      const size = typeof message === 'string' ? utf8ByteLength(message) : message.byteLength
      if (
        size > MAX_RELAY_ENVELOPE_BYTES ||
        queue.inboundCount >= MAX_INBOUND_FRAMES ||
        queue.inboundBytes + size > MAX_QUEUE_BYTES
      ) {
        this.emitProtocolDropDiagnostic()
        ws.close(4008, 'Receive queue full')
        return
      }
      // A Close frame can put the socket into CLOSING before recvChain runs.
      if (
        typeof message === 'string' &&
        size <= MAX_SYNC_CONTROL_BYTES &&
        message.includes('relay.error')
      ) {
        let raw: unknown
        try {
          raw = JSON.parse(message)
        } catch {
          this.emitProtocolDropDiagnostic()
          return
        }
        const parsed = remoteRelayServerMessageSchema.safeParse(raw)
        if (parsed.success && parsed.data.type === 'relay.error') {
          this.handleRelayError(parsed.data)
          return
        }
      }
      queue.inboundBytes += size
      queue.inboundCount++
      const receive = async () => {
        try {
          if (current() && !this.haltReconnect && ws.readyState === WebSocket.OPEN)
            await this.handleRelayMessage(message)
        } catch {
          if (current() && !this.haltReconnect) this.rejectHandshakeFrame()
        } finally {
          queue.inboundBytes -= size
          queue.inboundCount--
        }
      }
      queue.recvChain = queue.recvChain.then(receive)
    }

    const onError = (event: Event) => {
      if (!current() || this.receivedRelayChallenge || this.haltReconnect) return
      if (relayUpgradeStatus(event, this.relayOptions.webSocketFactory) === 401) {
        this.haltReconnect = true
        this.setState('error', 'unauthorized')
        this.onRelayControlError?.('unauthorized')
        this.notifyReadyWaiters(false)
        ws.close()
      }
    }
    const onClose = (event: CloseEvent) => {
      ws.removeEventListener?.('close', onClose)
      this.detachSocket.delete(ws)
      // A late Close only releases capacity. It cannot classify a newer connection.
      if (this.closingSockets.delete(ws)) {
        if (!this.disposed && !this.haltReconnect && !this.ws && this.reconnectTimer === null)
          this.scheduleReconnect()
        return
      }
      finishClose(event.code, true)
    }
    this.detachSocket.set(ws, () => {
      detachIO()
      ws.removeEventListener?.('close', onClose)
      this.detachSocket.delete(ws)
    })
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
  }

  private reportMonthlyLimit(): void {
    if (this.queue.reportedMonthlyLimit) return
    this.queue.reportedMonthlyLimit = true
    this.onRelayControlError?.('monthly_limit')
  }

  private handleRelayError(msg: Extract<RemoteRelayServerMessage, { type: 'relay.error' }>): void {
    this.pendingHandshake = undefined
    if (msg.code === 'HOST_OFFLINE') {
      this.pendingCloseState = 'offline'
      this.setState('offline')
    } else if (
      msg.code === 'UNAUTHORIZED' ||
      msg.code === 'HOST_NOT_ALLOWED' ||
      msg.code === 'MONTHLY_LIMIT_EXCEEDED'
    ) {
      this.haltReconnect = true
      this.pendingCloseState = 'error'
      this.setState(
        'error',
        msg.code === 'UNAUTHORIZED'
          ? 'unauthorized'
          : msg.code === 'HOST_NOT_ALLOWED'
            ? 'host_not_allowed'
            : 'monthly_limit',
      )
      if (msg.code === 'UNAUTHORIZED') this.onRelayControlError?.('unauthorized')
      if (msg.code === 'MONTHLY_LIMIT_EXCEEDED') this.reportMonthlyLimit()
    }
    this.notifyReadyWaiters(false)
    this.ws?.close()
  }

  private async handleRelayMessage(message: string | Uint8Array): Promise<void> {
    const socket = this.ws
    const epoch = this.socketEpoch
    const current = () =>
      this.ws === socket &&
      this.socketEpoch === epoch &&
      !this.disposed &&
      !this.haltReconnect &&
      socket?.readyState !== WebSocket.CLOSING &&
      socket?.readyState !== WebSocket.CLOSED
    // The preceding host hello may still be awaiting WebCrypto when a binary event arrives.
    if (typeof message !== 'string') return this.handleBinaryFrame(message, current)
    let raw: unknown
    try {
      raw = JSON.parse(message)
    } catch {
      this.emitProtocolDropDiagnostic()
      return
    }
    const parsed = remoteRelayServerMessageSchema.safeParse(raw)
    if (!parsed.success) {
      if (remoteRelayVersionMismatch(raw)) return this.rejectHandshakeFrame('relay')
      this.emitProtocolDropDiagnostic()
      return
    }
    const msg = parsed.data

    if (msg.type === 'relay.challenge') {
      if (
        this.receivedRelayChallenge ||
        !this.expectedRelayOrigin ||
        msg.relayOrigin !== this.expectedRelayOrigin
      ) {
        this.emitProtocolDropDiagnostic()
        this.haltReconnect = true
        this.pendingCloseState = 'error'
        this.setState('error', 'connection_failed')
        this.notifyReadyWaiters(false)
        this.ws?.close()
        return
      }
      this.receivedRelayChallenge = true
      this.onRelayControlError?.(null)
      const clientEphemeral = await createEphemeralX25519KeyPair()
      if (!current()) return
      const clientNonce = randomNonce32()
      const clientTimestampMs = Date.now()
      const clientSignature = await signSessionClientHello(this.clientIdentity, {
        relayOrigin: msg.relayOrigin,
        hostId: this.host.hostId,
        clientId: this.clientIdentity.deviceId,
        clientEphemeralPublicKey: clientEphemeral.publicKey,
        clientNonce,
        timestampMs: clientTimestampMs,
      })
      if (!current()) return
      this.pendingHandshake = {
        relayOrigin: msg.relayOrigin,
        clientEphemeral,
        clientNonce,
        clientTimestampMs,
      }
      this.sendRaw({
        type: 'relay.client_connect',
        hostId: this.host.hostId,
        clientId: this.clientIdentity.deviceId,
        payload: JSON.stringify({
          kind: 'session.client_hello',
          version: REMOTE_PROTOCOL_VERSION,
          hostId: this.host.hostId,
          clientId: this.clientIdentity.deviceId,
          clientEphemeralPublicKey: clientEphemeral.publicKey,
          clientNonce,
          timestampMs: clientTimestampMs,
          clientSignature,
        }),
      })
      return
    }

    if (msg.type === 'relay.error') return this.handleRelayError(msg)

    if (msg.type === 'relay.peer_disconnected') {
      this.ws?.close()
      return
    }

    if (msg.type !== 'relay.frame') return
    if (msg.peerId !== this.host.hostId) {
      this.emitProtocolDropDiagnostic()
      return
    }

    if (this.channel) return this.rejectHandshakeFrame()
    return this.completeHandshake(msg.payload)
  }

  private async handleBinaryFrame(bytes: Uint8Array, current: () => boolean): Promise<void> {
    const channel = this.channel
    if (!channel) return this.rejectHandshakeFrame()
    const decoded = decodeBinaryRelayFrame(bytes)
    if (!decoded) return this.rejectHandshakeFrame()
    if (decoded.peerId !== this.host.hostId) {
      this.emitProtocolDropDiagnostic()
      return
    }
    let logicalBytes: Uint8Array | undefined
    try {
      const result = channel.decryptFrame(decoded.payload)
      const decrypted = result instanceof Promise ? await result : result
      if (!current() || this.channel !== channel) return
      logicalBytes = this.reassembler.admit(decrypted)
    } catch {
      if (current()) this.rejectHandshakeFrame()
      return
    }
    if (!logicalBytes) return

    let appRaw: unknown
    try {
      appRaw = JSON.parse(decodeUtf8Fatal(logicalBytes))
    } catch {
      this.emitProtocolDropDiagnostic()
      return
    }
    const appChecked = remoteEncryptedAppMessageSchema.safeParse(appRaw)
    if (!appChecked.success) {
      this.emitProtocolDropDiagnostic()
      return
    }
    this.handleEncryptedAppMessage(appChecked.data)
  }

  private rejectHandshakeFrame(incompatible: false | 'relay' | 'peer' = false): void {
    this.emitProtocolDropDiagnostic()
    if (incompatible) {
      this.haltReconnect = true
      this.pendingHandshake = undefined
      this.setState('error', 'incompatible_version')
      if (incompatible === 'relay' && !this.reportedRelayIncompatible) {
        this.reportedRelayIncompatible = true
        this.onRelayControlError?.('incompatible_version')
      }
      this.notifyReadyWaiters(false)
      this.ws?.close(4002, 'Incompatible Pact protocol version')
      return
    }
    this.ws?.close()
  }

  private async completeHandshake(payloadText: string): Promise<void> {
    const hs = this.pendingHandshake
    let raw: unknown
    try {
      raw = JSON.parse(payloadText)
    } catch {
      this.rejectHandshakeFrame()
      return
    }
    const parsed = remoteSessionHandshakeMessageSchema.safeParse(raw)
    if (!parsed.success || parsed.data.kind !== 'session.host_hello') {
      this.rejectHandshakeFrame(remoteVersionMismatch(raw) ? 'peer' : false)
      return
    }
    const hostHello = parsed.data
    if (
      !hs ||
      hostHello.hostId !== this.host.hostId ||
      hostHello.clientId !== this.clientIdentity.deviceId ||
      Math.abs(Date.now() - hostHello.timestampMs) > REMOTE_HOST_AUTH_MAX_SKEW_MS
    ) {
      this.rejectHandshakeFrame()
      return
    }

    const transcriptHash = await computeSessionTranscriptHash({
      relayOrigin: hs.relayOrigin,
      hostId: this.host.hostId,
      clientId: this.clientIdentity.deviceId,
      hostEphemeralPublicKey: hostHello.hostEphemeralPublicKey,
      clientEphemeralPublicKey: hs.clientEphemeral.publicKey,
      hostNonce: hostHello.hostNonce,
      clientNonce: hs.clientNonce,
      clientTimestampMs: hs.clientTimestampMs,
      hostTimestampMs: hostHello.timestampMs,
    })

    if (
      !(await verifyTranscriptSignature(
        this.host.ed25519PublicKey,
        'pact-session-host-v1',
        transcriptHash,
        hostHello.hostSignature,
      ))
    ) {
      if (this.pendingHandshake === hs) this.rejectHandshakeFrame()
      return
    }

    if (this.pendingHandshake !== hs) return
    let sharedSecret: Uint8Array
    try {
      sharedSecret = await computeX25519SharedSecret(
        hs.clientEphemeral.privateKey,
        hostHello.hostEphemeralPublicKey,
      )
    } catch {
      if (this.pendingHandshake === hs) this.rejectHandshakeFrame()
      return
    }

    const keys = await deriveSessionKeys(sharedSecret, transcriptHash)
    if (this.pendingHandshake !== hs || this.ws?.readyState !== WebSocket.OPEN) return
    this.clearHandshakeTimer()
    this.channel = this.createAeadChannel('client', keys)
    this.pendingHandshake = undefined
    this.reconnectAttempt = 0
    this.setState('connected')
    if (this.disposed || !this.channel) return
    this.notifyReadyWaiters(true)
    this.startPingLoop()
    this.onConnected?.()
  }

  private handleEncryptedAppMessage(msg: RemoteEncryptedAppMessage): void {
    if (msg.kind === 'rpc.response') {
      const pending = this.pendingRpcs.get(msg.requestId)
      if (!pending) return
      this.pendingRpcs.delete(msg.requestId)
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      if (msg.ok) {
        const validator = responseValidatorFor(pending.method)
        const parsed = validator.safeParse(msg.value)
        if (
          !parsed.success ||
          (pending.expectedProposal &&
            !matchesProposalResponse(parsed.data, pending.expectedProposal))
        ) {
          const isMutation = REMOTE_MUTATION_METHODS.has(pending.method)
          const code = isMutation ? 'UNCERTAIN' : 'RUNTIME_UNAVAILABLE'
          pending.resolve({
            ok: false,
            error: {
              code,
              remoteFailure: 'invalid_response',
              message: `Remote host returned an invalid response for ${pending.method}.`,
            },
          })
          this.emitRpcFailureDiagnostic(
            pending.method,
            'failed',
            code,
            'transport_failure',
            pending.startedAtMs,
          )
          return
        }
        pending.resolve({ ok: true, value: parsed.data })
      } else {
        const parsedCode = appErrorSchema.shape.code.safeParse(msg.error?.code)
        const invalidResponse = !msg.error || !parsedCode.success
        const rawCode = parsedCode.success ? parsedCode.data : 'RUNTIME_UNAVAILABLE'
        const isMutation = REMOTE_MUTATION_METHODS.has(pending.method)
        const effectiveCode =
          isMutation && (rawCode === 'RUNTIME_UNAVAILABLE' || rawCode === 'TIMEOUT')
            ? 'UNCERTAIN'
            : rawCode
        pending.resolve({
          ok: false,
          error: {
            code: effectiveCode,
            ...(invalidResponse ? { remoteFailure: 'invalid_response' as const } : {}),
            message: msg.error?.message ?? 'Remote request failed.',
          },
        })
        this.emitRpcFailureDiagnostic(
          pending.method,
          effectiveCode === 'TIMEOUT' ? 'timeout' : 'failed',
          effectiveCode,
          invalidResponse
            ? 'transport_failure'
            : effectiveCode === 'TIMEOUT'
              ? 'timeout'
              : 'classified_error',
          pending.startedAtMs,
        )
      }
      return
    }

    if (msg.kind === 'push.conversation_patch') {
      this.onConversationPatch(msg.patch, msg.progress ?? false)
      return
    }

    if (msg.kind === 'push.conversation_patch_batch') {
      for (const item of msg.items) {
        this.onConversationPatch(item.patch, item.progress)
      }
      return
    }

    if (msg.kind === 'push.session_catalog') {
      this.onSessionCatalogPush(msg.event)
      return
    }

    if (msg.kind === 'push.code-intelligence.changed') {
      this.onCodeIntelligenceChanged?.(msg.event)
      return
    }
    if (msg.kind === 'push.runtime_preparation_invalidated') {
      this.onRuntimePreparationInvalidated?.(msg.event)
      return
    }

    if (msg.kind === 'push.image_prefetch_chunk') {
      this.imageCache.admitPrefetchChunk({
        hostId: this.host.hostId,
        sessionId: msg.sessionId,
        imageId: msg.imageId,
        variant: msg.variant,
        offset: msg.offset,
        totalBytes: msg.totalBytes,
        mimeType: msg.mimeType,
        chunkBase64: msg.chunkBase64,
        done: msg.done,
      })
      return
    }

    if (msg.kind === 'session.pong') {
      const rtt = Math.max(0, Math.min(60_000, Date.now() - msg.sentAtMs))
      this.latencyMs = rtt
      this.onStateChange(this.state, this.latencyMs)
    }
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  private sendEncrypted(
    msg: RemoteEncryptedAppMessage,
    signal?: AbortSignal,
    deadlineAt = performance.now() + PING_INTERVAL_MS,
    onCommitSend?: () => void,
  ): 'queued' | 'buffer_saturated' | 'disconnected' {
    const { ws, channel, socketEpoch, queue } = this
    if (!channel || !ws || ws.readyState !== WebSocket.OPEN) return 'disconnected'
    if (queue.outboundCount >= MAX_PENDING_RPCS + 1) return 'buffer_saturated'
    let encoded: Uint8Array
    try {
      encoded = utf8(JSON.stringify(msg))
    } catch {
      return 'buffer_saturated'
    }
    if (
      encoded.length > CRYPTO_MAX_MESSAGE_BYTES ||
      queue.outboundBytes + encoded.length > MAX_QUEUE_BYTES
    )
      return 'buffer_saturated'
    const requestId = msg.kind === 'rpc.request' ? msg.requestId : undefined
    const current = () =>
      this.socketEpoch === socketEpoch &&
      this.channel === channel &&
      this.ws === ws &&
      ws.readyState === WebSocket.OPEN
    const cancelled = () =>
      signal?.aborted ||
      performance.now() >= deadlineAt ||
      (requestId !== undefined && !this.pendingRpcs.has(requestId))
    queue.outboundCount++
    queue.outboundBytes += encoded.length
    // Queued requests remain cancellable until the first frame consumes a sequence.
    const send = async () => {
      try {
        if (!current() || cancelled()) return
        const streamId = this.nextStreamId
        this.nextStreamId = (streamId + 1) >>> 0 || 1
        let started = false
        for (const chunk of logicalMessageChunks(encoded, streamId)) {
          const estimatedFrameBytes = encryptedChunkWireBytes(
            chunk.plaintext.byteLength,
            false,
            this.host.hostId.length,
          )
          while (
            current() &&
            !cancelled() &&
            ws.bufferedAmount > 0 &&
            ws.bufferedAmount + estimatedFrameBytes > REMOTE_OUTBOUND_BUFFER_MAX_BYTES
          ) {
            const delay = Math.min(10, Math.max(1, deadlineAt - performance.now()))
            // oxlint-disable-next-line no-await-in-loop -- WebSocket has no drain event. Keep the send chain ordered.
            await new Promise<void>((resolve) => setTimeout(resolve, delay))
          }
          if (!current()) return
          if (cancelled()) {
            if (started) ws.close(4008, 'Interrupted send')
            return
          }
          if (!started) onCommitSend?.()
          const result = channel.encryptFrame(chunk.plaintext, chunk.flags)
          // oxlint-disable-next-line no-await-in-loop -- Preserve the send order for async WebCrypto.
          const frame = result instanceof Promise ? await result : result
          if (!current()) return
          // Encryption consumed a sequence. Finish this frame even if the caller just cancelled.
          ws.send(encodeBinaryRelayFrame(this.host.hostId, frame))
          started = true
        }
      } catch {
        if (current()) ws.close(4008, 'Failed encrypted send')
      } finally {
        queue.outboundBytes -= encoded.length
        queue.outboundCount--
      }
    }
    queue.sendChain = queue.sendChain.then(send)
    return 'queued'
  }

  private startPingLoop(): void {
    this.stopPingLoop()
    this.sendEncrypted({ kind: 'session.ping', sentAtMs: Date.now() })
    this.pingTimer = setInterval(() => {
      if (this.state === 'connected') {
        this.sendEncrypted({ kind: 'session.ping', sentAtMs: Date.now() })
      }
    }, PING_INTERVAL_MS)
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
  }

  pokeReconnect(): void {
    if (this.disposed || this.haltReconnect || this.reconnectTimer === null || this.ws) return
    this.clearReconnectTimer()
    this.connect()
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.haltReconnect || this.reconnectTimer !== null) return
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** Math.min(this.reconnectAttempt, 5),
    )
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private rejectAllPending(): void {
    const entries = [...this.pendingRpcs.values()]
    this.pendingRpcs.clear()
    for (const pending of entries) this.rejectDisconnected(pending)
  }

  private rejectDisconnected(pending: PendingRemoteRpc): void {
    clearTimeout(pending.timer)
    pending.cleanupAbort?.()
    const isMutation = REMOTE_MUTATION_METHODS.has(pending.method)
    const uncertain = pending.delivery.sentOverWire && isMutation
    const code = uncertain ? 'UNCERTAIN' : 'RUNTIME_UNAVAILABLE'
    pending.resolve({
      ok: false,
      error: {
        code,
        remoteFailure: 'connection_lost',
        message: uncertain
          ? 'Remote connection interrupted after sending write request; status uncertain.'
          : 'Remote host disconnected before response completed.',
      },
    })
    this.emitRpcFailureDiagnostic(
      pending.method,
      'failed',
      code,
      'transport_failure',
      pending.startedAtMs,
    )
  }

  private notifyReadyWaiters(ok: boolean): void {
    for (const waiter of Array.from(this.readyWaiters)) {
      waiter(ok)
    }
  }

  private estimateEncryptedWireBytes(
    method: RemoteAllowedRpcMethod,
    payload: Record<string, unknown> | undefined,
    requestId: string,
  ): number {
    const rawBytes = utf8ByteLength(
      JSON.stringify({ kind: 'rpc.request', requestId, method, ...(payload ? { payload } : {}) }),
    )
    const chunked = rawBytes > CRYPTO_CHUNK_PAYLOAD_BYTES
    let total = 0
    for (let remaining = rawBytes; remaining > 0; remaining -= CRYPTO_CHUNK_PAYLOAD_BYTES) {
      total += encryptedChunkWireBytes(
        Math.min(remaining, CRYPTO_CHUNK_PAYLOAD_BYTES),
        chunked,
        this.host.hostId.length,
      )
    }
    return total
  }

  private cancelUploadPacing(): void {
    if (this.uploadPacingTimer) {
      clearTimeout(this.uploadPacingTimer)
      this.uploadPacingTimer = undefined
    }
    const waiters = this.uploadPacingQueue.splice(0)
    for (const waiter of waiters) {
      waiter.resolve('disconnected')
    }
  }

  private refillUploadBucket(nowMs = performance.now()): void {
    const elapsedMs = Math.max(0, nowMs - this.uploadBucketLastRefillMs)
    if (elapsedMs > 0) {
      this.uploadBucketTokens = Math.min(
        CLIENT_UPLOAD_BUCKET_BURST_BYTES,
        this.uploadBucketTokens + (elapsedMs * CLIENT_UPLOAD_BUCKET_RATE_BYTES_PER_SEC) / 1000,
      )
      this.uploadBucketLastRefillMs = nowMs
    }
  }

  private drainUploadPacingQueue(): void {
    if (this.uploadPacingTimer) {
      clearTimeout(this.uploadPacingTimer)
      this.uploadPacingTimer = undefined
    }
    const nowMs = performance.now()
    for (let i = this.uploadPacingQueue.length - 1; i >= 0; i -= 1) {
      const waiter = this.uploadPacingQueue[i]!
      if (this.disposed || this.haltReconnect || waiter.epoch !== this.socketEpoch) {
        this.uploadPacingQueue.splice(i, 1)
        waiter.resolve('disconnected')
      } else if (nowMs >= waiter.deadlineAt) {
        this.uploadPacingQueue.splice(i, 1)
        waiter.resolve('timeout')
      }
    }
    while (this.uploadPacingQueue.length > 0) {
      const head = this.uploadPacingQueue[0]!
      const stepNowMs = performance.now()
      if (this.disposed || this.haltReconnect || head.epoch !== this.socketEpoch) {
        this.uploadPacingQueue.shift()
        head.resolve('disconnected')
        continue
      }
      if (stepNowMs >= head.deadlineAt) {
        this.uploadPacingQueue.shift()
        head.resolve('timeout')
        continue
      }
      this.refillUploadBucket(stepNowMs)
      if (this.uploadBucketTokens >= head.needed) {
        this.uploadBucketTokens -= head.needed
        this.uploadPacingQueue.shift()
        head.resolve('ok')
        continue
      }
      const deficit = head.needed - this.uploadBucketTokens
      const refillWaitMs = Math.max(
        10,
        Math.ceil((deficit / CLIENT_UPLOAD_BUCKET_RATE_BYTES_PER_SEC) * 1000),
      )
      const remainingMs = head.deadlineAt - stepNowMs
      if (refillWaitMs > remainingMs) {
        this.uploadPacingQueue.shift()
        head.resolve('timeout')
        continue
      }
      let earliestDeadlineWaitMs = refillWaitMs
      for (const waiter of this.uploadPacingQueue) {
        const waiterRemaining = Math.max(1, Math.ceil(waiter.deadlineAt - stepNowMs))
        if (waiterRemaining < earliestDeadlineWaitMs) {
          earliestDeadlineWaitMs = waiterRemaining
        }
      }
      this.uploadPacingTimer = setTimeout(
        () => {
          this.uploadPacingTimer = undefined
          this.drainUploadPacingQueue()
        },
        Math.min(refillWaitMs, earliestDeadlineWaitMs),
      )
      return
    }
  }

  private acquireUploadBudget(
    method: RemoteAllowedRpcMethod,
    payload: Record<string, unknown> | undefined,
    deadlineAt: number,
    epoch: number,
    requestId: string,
  ): Promise<'ok' | 'timeout' | 'disconnected'> {
    if (!REMOTE_PACED_UPLOAD_METHODS.has(method)) return Promise.resolve('ok')
    if (this.disposed || this.haltReconnect || epoch !== this.socketEpoch) {
      return Promise.resolve('disconnected')
    }
    const needed = Math.min(
      CLIENT_UPLOAD_BUCKET_BURST_BYTES,
      this.estimateEncryptedWireBytes(method, payload, requestId),
    )
    const nowMs = performance.now()
    if (nowMs >= deadlineAt) return Promise.resolve('timeout')
    this.refillUploadBucket(nowMs)
    if (this.uploadPacingQueue.length === 0 && this.uploadBucketTokens >= needed) {
      this.uploadBucketTokens -= needed
      return Promise.resolve('ok')
    }
    return new Promise<'ok' | 'timeout' | 'disconnected'>((resolve) => {
      this.uploadPacingQueue.push({ needed, deadlineAt, epoch, resolve })
      this.drainUploadPacingQueue()
    })
  }

  private setState(next: RemoteHostConnectionState, reason?: RemoteRelayErrorCode): void {
    if (this.state === next && this.lastFailureReason === reason) return
    this.state = next
    this.lastFailureReason = reason
    if (next !== 'connected') this.latencyMs = undefined
    this.onStateChange(next, this.latencyMs)
  }
}
