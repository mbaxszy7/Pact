import { randomUUID } from 'node:crypto'

import type {
  ConversationPatch,
  ImageReadInput,
  ImageReadPart,
  RemoteAddedHost,
  RemoteAllowedRpcMethod,
  RemoteEncryptedAppMessage,
  RemoteFailure,
  RemoteHostConnectionState,
  RemoteRelayErrorCode,
  RpcResult,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
} from '@pact/contracts'
import type { DiagnosticEvent, DiagnosticFailureSource } from '@pact/contracts/diagnostics'
import type {
  EphemeralX25519KeyPair,
  RemoteDeviceIdentityMaterial,
} from '@pact/remote-relay/crypto'

import {
  appErrorSchema,
  codeReviewDecisionsListResultSchema,
  codeReviewDecisionSetResultSchema,
  codeReviewDecisionsClearResultSchema,
  conversationInputStateSchema,
  conversationMentionPreviewResultSchema,
  conversationMentionSearchResultSchema,
  conversationPageSchema,
  conversationPatchSchema,
  createSideChatReceiptSchema,
  defaultSessionSettingsEditorStateSchema,
  discardEmptySideChatResultSchema,
  imageReadPartSchema,
  imageWriteStateSchema,
  locatedSessionNavigationSchema,
  loopBreakerActionResultSchema,
  nativeInteractionDetailsSchema,
  projectCatalogStateSchema,
  projectDirectoryListResultSchema,
  projectNameChangeSchema,
  projectScriptRunResultSchema,
  projectScriptsListResultSchema,
  projectSessionDefaultsEditorStateSchema,
  projectSessionDefaultsStateSchema,
  projectWorktreeOverviewSchema,
  readCodeTrailResultSchema,
  REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST,
  REMOTE_HOST_AUTH_MAX_SKEW_MS,
  REMOTE_OUTBOUND_BUFFER_MAX_BYTES,
  REMOTE_PROTOCOL_VERSION,
  remoteRelayVersionMismatch,
  remoteVersionMismatch,
  REMOTE_RPC_TIMEOUT_MS,
  listUniversalSkillsResultSchema,
  universalSkillDocumentSchema,
  remoteEncryptedAppMessageSchema,
  remoteProjectImageWireSchema,
  remoteRelayServerMessageSchema,
  remoteSessionHandshakeMessageSchema,
  remoteTerminalCapabilitiesSchema,
  sessionCatalogChangeSchema,
  sessionWorktreeMainInspectionSchema,
  sessionWorktreeExitInspectionSchema,
  sessionWorktreeMutationResultSchema,
  sessionCatalogPageSchema,
  sessionCheckpointRestoreAndForkResultSchema,
  sessionCheckpointRestoreResultSchema,
  sessionCreationStateSchema,
  sessionDeletePreviewSchema,
  sessionDeleteReceiptSchema,
  sessionForkResultSchema,
  sessionGroupDetailSchema,
  sessionGroupMutationSchema,
  sessionGroupPageSchema,
  sessionMembershipSchema,
  sessionPageSchema,
  sessionSettingsEditorStateSchema,
  sessionSettingsSaveResultSchema,
  sideChatSyncMainReceiptSchema,
  terminalClaimControlResultSchema,
  terminalCloseResultSchema,
  terminalListResultSchema,
  terminalRemoteViewResultSchema,
  terminalResizeResultSchema,
  terminalSummarySchema,
  terminalTailReadResultSchema,
  terminalWriteResultSchema,
  validateRemoteRelayUrl,
  workspaceArchivePreviewSchema,
  workspaceArchiveReceiptSchema,
  workspaceFileSearchResultSchema,
  workspaceHunkRejectResultSchema,
  workspaceSearchResultSchema,
  workspaceSymbolDefinitionsResultSchema,
  worktreeCommitResultSchema,
  worktreeDeliveryStatusSchema,
  worktreeSquashMergeResultSchema,
  worktreeUndoMergeResultSchema,
} from '@pact/contracts'
import { diagnosticRequestTypeSchema } from '@pact/contracts/diagnostics'
import {
  computeSessionTranscriptHash,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  deriveSessionKeys,
  encodeAndEncryptLogicalMessage,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signSessionClientHello,
  verifyTranscriptSignature,
} from '@pact/remote-relay/crypto'

import { RemoteImageCache } from './remote-image-cache'

const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const PING_INTERVAL_MS = 30_000
const HANDSHAKE_TIMEOUT_MS = 10_000
const MAX_PENDING_RPCS = 64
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
  'workspace-symbol.definitions.request',
  'session-worktree.inspect-main.request',
  'session-worktree.inspect-exit.request',
  'worktree-delivery.inspect.request',
  'project-file.read.request',
  'project-image.read.request',
  'project-image.chunk.request',
  'conversation.image.write.request',
  'conversation.image.read.request',
  'conversation.input.request',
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
  'workspace-changes.undo.request',
  'workspace-hunk.reject.request',
  'collaboration.action.request',
  'side-chat.sync-main.request',
])

/**
 * Complete set of state-mutating remote RPCs.
 * Once handed to the wire (`sentOverWire === true`), ANY disconnect, dispose, timeout, or invalid
 * response MUST settle as `UNCERTAIN` so callers verify durable state rather than assuming non-delivery.
 */
const REMOTE_MUTATION_METHOD_LIST = [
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
  'side-chat.sync-main.request',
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
type RemoteMutationRpcMethod = (typeof REMOTE_MUTATION_METHOD_LIST)[number]
export const REMOTE_MUTATION_METHODS: ReadonlySet<RemoteAllowedRpcMethod> = new Set(
  REMOTE_MUTATION_METHOD_LIST,
)

type ResponseValidator = {
  safeParse: (value: unknown) => { success: true; data: unknown } | { success: false }
}

type SidebarValidatedRemoteRpcMethod =
  | 'project-session-defaults.get.request'
  | 'project-session-defaults.save.request'
  | 'project-session-defaults.reset.request'
  | 'project-catalog.get.request'
  | 'project-catalog.rename.request'
  | 'project-catalog.archive.request'
  | 'project-catalog.restore.request'
  | 'workspace-archive.prepare.request'
  | 'workspace-archive.read.request'
  | 'workspace-archive.cancel.request'
  | 'native-session.resolve.request'
  | 'session-catalog.get.request'
  | 'session-page.get.request'
  | 'session-groups.get.request'
  | 'session-group.get.request'
  | 'session-membership.get.request'
  | 'session-navigation.locate.request'
  | 'session-creation.state.request'
  | 'session-creation.prepare.request'
  | 'session-group.create.request'
  | 'session-group.update.request'
  | 'session-group.move.request'
  | 'session-group.dissolve.request'
  | 'session-group.set.request'
  | 'session.create.request'
  | 'session.rename.request'
  | 'session.mark-read.request'
  | 'session.archive.request'
  | 'session.restore.request'
  | 'session.delete.prepare.request'
  | 'session.delete.confirm.request'
  | 'session-sidebar-hidden.set.request'
  | 'session-pin.set.request'

const SIDEBAR_RESPONSE_VALIDATORS: Record<SidebarValidatedRemoteRpcMethod, ResponseValidator> = {
  'project-session-defaults.get.request': projectSessionDefaultsEditorStateSchema,
  'project-session-defaults.save.request': projectSessionDefaultsStateSchema,
  'project-session-defaults.reset.request': projectSessionDefaultsStateSchema,
  'project-catalog.get.request': projectCatalogStateSchema,
  'project-catalog.rename.request': projectNameChangeSchema,
  'project-catalog.archive.request': projectCatalogStateSchema,
  'project-catalog.restore.request': projectCatalogStateSchema,
  'workspace-archive.prepare.request': workspaceArchivePreviewSchema,
  'workspace-archive.read.request': workspaceArchiveReceiptSchema,
  'workspace-archive.cancel.request': workspaceArchiveReceiptSchema,
  'native-session.resolve.request': sessionCatalogChangeSchema,
  'session-catalog.get.request': sessionCatalogPageSchema,
  'session-page.get.request': sessionPageSchema,
  'session-groups.get.request': sessionGroupPageSchema,
  'session-group.get.request': sessionGroupDetailSchema,
  'session-membership.get.request': sessionMembershipSchema,
  'session-navigation.locate.request': locatedSessionNavigationSchema,
  'session-creation.state.request': sessionCreationStateSchema,
  'session-creation.prepare.request': defaultSessionSettingsEditorStateSchema,
  'session-group.create.request': sessionGroupMutationSchema,
  'session-group.update.request': sessionGroupMutationSchema,
  'session-group.move.request': sessionGroupMutationSchema,
  'session-group.dissolve.request': sessionGroupMutationSchema,
  'session-group.set.request': sessionGroupMutationSchema,
  'session.create.request': sessionCatalogChangeSchema,
  'session.rename.request': sessionCatalogChangeSchema,
  'session.mark-read.request': sessionCatalogChangeSchema,
  'session.archive.request': sessionCatalogChangeSchema,
  'session.restore.request': sessionCatalogChangeSchema,
  'session.delete.prepare.request': sessionDeletePreviewSchema,
  'session.delete.confirm.request': sessionDeleteReceiptSchema,
  'session-sidebar-hidden.set.request': sessionCatalogChangeSchema,
  'session-pin.set.request': sessionCatalogChangeSchema,
}

const READY_ACK_VALIDATOR: ResponseValidator = {
  safeParse: (value: unknown) =>
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Reflect.get(value, 'ready') === true
      ? { success: true, data: { ready: true as const } }
      : { success: false },
}

type RemotePatchRpcMethod = (typeof REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST)[number]
type RemoteNonPatchMutationRpcMethod = Exclude<RemoteMutationRpcMethod, RemotePatchRpcMethod>

const NON_PATCH_RESPONSE_VALIDATORS: Partial<Record<RemoteAllowedRpcMethod, ResponseValidator>> &
  Record<RemoteNonPatchMutationRpcMethod, ResponseValidator> = {
  'project-directory.list.request': projectDirectoryListResultSchema,
  'code-trail.read.request': readCodeTrailResultSchema,
  'code-review-decisions.list.request': codeReviewDecisionsListResultSchema,
  'code-review-decisions.set.request': codeReviewDecisionSetResultSchema,
  'code-review-decisions.clear.request': codeReviewDecisionsClearResultSchema,
  'workspace-hunk.reject.request': workspaceHunkRejectResultSchema,
  'workspace-symbol.definitions.request': workspaceSymbolDefinitionsResultSchema,
  'session-checkpoints.restore.request': sessionCheckpointRestoreResultSchema,
  'session-checkpoints.restore-and-fork.request': sessionCheckpointRestoreAndForkResultSchema,
  'session.fork.request': sessionForkResultSchema,
  'project-worktrees.list.request': projectWorktreeOverviewSchema,
  'session-worktree.inspect-main.request': sessionWorktreeMainInspectionSchema,
  'session-worktree.inspect-exit.request': sessionWorktreeExitInspectionSchema,
  'worktree-delivery.inspect.request': worktreeDeliveryStatusSchema,
  'worktree-delivery.commit.request': worktreeCommitResultSchema,
  'worktree-delivery.squash-merge.request': worktreeSquashMergeResultSchema,
  'worktree-delivery.undo-merge.request': worktreeUndoMergeResultSchema,
  'session-worktree.bind.request': sessionWorktreeMutationResultSchema,
  'session-worktree.recreate.request': sessionWorktreeMutationResultSchema,
  'native-input.read.request': nativeInteractionDetailsSchema,
  'workspace.deactivate.request': READY_ACK_VALIDATOR,
  'conversation.interests.request': READY_ACK_VALIDATOR,
  'conversation.breaker.respond.request': loopBreakerActionResultSchema,
  'conversation.input.request': conversationInputStateSchema,
  'conversation.image.write.request': imageWriteStateSchema,
  'conversation.image.read.request': imageReadPartSchema,
  'project-image.read.request': remoteProjectImageWireSchema,
  'conversation.get.request': conversationPageSchema,
  'session-settings.get.request': sessionSettingsEditorStateSchema,
  'session-settings.save.request': sessionSettingsSaveResultSchema,
  'session-permission.save.request': sessionCatalogChangeSchema,
  'session-speed.save.request': sessionCatalogChangeSchema,
  'session-lead-model.save.request': sessionCatalogChangeSchema,
  'universal-skills.list.request': listUniversalSkillsResultSchema.refine(({ skills }) =>
    skills.every(
      (s) =>
        s.scope === 'project' &&
        s.approved &&
        s.overridesGlobal === undefined &&
        s.shadowedByProject === undefined,
    ),
  ),
  'universal-skill-preview.read.request': universalSkillDocumentSchema.refine(
    (doc) => doc.scope === 'project' && doc.approved,
  ),
  'side-chat.create.request': createSideChatReceiptSchema,
  'side-chat.discard-empty.request': discardEmptySideChatResultSchema,
  'side-chat.sync-main.request': sideChatSyncMainReceiptSchema,
  ...SIDEBAR_RESPONSE_VALIDATORS,
  'terminal.capabilities.request': remoteTerminalCapabilitiesSchema,
  'terminal.list.request': terminalListResultSchema,
  'terminal.claim-control.request': terminalClaimControlResultSchema,
  'terminal.create.request': terminalSummarySchema,
  'terminal.write.request': terminalWriteResultSchema,
  'terminal.resize.request': terminalResizeResultSchema,
  'terminal.close.request': terminalCloseResultSchema,
  'terminal.remote-view.request': terminalRemoteViewResultSchema,
  'terminal.tail.request': terminalTailReadResultSchema,
  'project-scripts.list.request': projectScriptsListResultSchema,
  'project-scripts.run.request': projectScriptRunResultSchema,
  'workspace-search.query.request': workspaceSearchResultSchema,
  'workspace-search.files.request': workspaceFileSearchResultSchema,
  'workspace-search.conversations.request': conversationMentionSearchResultSchema,
  'workspace-search.conversation-preview.request': conversationMentionPreviewResultSchema,
}

const RESPONSE_VALIDATORS: Partial<Record<RemoteAllowedRpcMethod, ResponseValidator>> = {
  ...Object.fromEntries(
    REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST.map((method) => [method, conversationPatchSchema]),
  ),
  ...NON_PATCH_RESPONSE_VALIDATORS,
}

function timeoutForRemoteMethod(method: RemoteAllowedRpcMethod): number {
  if (REMOTE_SEND_TIMEOUT_METHODS.has(method)) return REMOTE_RPC_TIMEOUT_MS.send
  if (REMOTE_MEDIA_TIMEOUT_METHODS.has(method)) return REMOTE_RPC_TIMEOUT_MS.media
  return REMOTE_RPC_TIMEOUT_MS.read
}

function openRelayWebSocket(url: string, token?: string): WebSocket {
  const args: unknown[] = token ? [url, { headers: { Authorization: `Bearer ${token}` } }] : [url]
  const ws: unknown = Reflect.construct(globalThis.WebSocket, args)
  if (!(ws instanceof globalThis.WebSocket)) {
    throw new Error('WebSocket transport is unavailable.')
  }
  return ws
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
  readonly sentOverWire: boolean
  readonly startedAtMs: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort?: (() => void) | undefined
  readonly resolve: (result: RpcResult<unknown>) => void
}

export interface RemoteClientTransportOptions {
  readonly host: RemoteAddedHost
  readonly relayUrl: string
  readonly relayToken?: string | undefined
  readonly clientIdentity: RemoteDeviceIdentityMaterial
  readonly onStateChange: (state: RemoteHostConnectionState, latencyMs?: number) => void
  readonly onConnected?: (() => void) | undefined
  readonly onConversationPatch: (patch: ConversationPatch, progress: boolean) => void
  readonly onSessionCatalogPush: (event: SessionCatalogPushEvent) => void
  readonly onRuntimePreparationInvalidated?:
    | ((event: RuntimePreparationInvalidatedEvent) => void)
    | undefined
  readonly onRelayControlError?: ((error: 'incompatible_version' | null) => void) | undefined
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
  private readonly relayUrl: string
  private readonly expectedRelayOrigin: string | undefined
  private readonly relayToken: string | undefined
  private readonly clientIdentity: RemoteDeviceIdentityMaterial
  private readonly onStateChange: (state: RemoteHostConnectionState, latencyMs?: number) => void
  private readonly onConnected: (() => void) | undefined
  private readonly onConversationPatch: (patch: ConversationPatch, progress: boolean) => void
  private readonly onSessionCatalogPush: (event: SessionCatalogPushEvent) => void
  private readonly onRuntimePreparationInvalidated:
    | ((event: RuntimePreparationInvalidatedEvent) => void)
    | undefined
  private readonly onRelayControlError: ((error: 'incompatible_version' | null) => void) | undefined
  private readonly recordDiagnostic: ((event: DiagnosticEvent) => void) | undefined

  readonly imageCache = new RemoteImageCache()
  private ws: WebSocket | undefined
  private state: RemoteHostConnectionState = 'connecting'
  private latencyMs: number | undefined
  private channel: RemoteAeadChannel | undefined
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
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private reconnectAttempt = 0
  private lastFailureReason: RemoteRelayErrorCode | undefined
  private receivedRelayChallenge = false
  private reportedRelayIncompatible = false
  private uploadBucketTokens = CLIENT_UPLOAD_BUCKET_BURST_BYTES
  private uploadBucketLastRefillMs = performance.now()
  private socketEpoch = 0
  private readonly uploadPacingQueue: UploadPacingWaiter[] = []
  private uploadPacingTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(options: RemoteClientTransportOptions) {
    this.host = options.host
    this.relayUrl = options.relayUrl
    const validated = validateRemoteRelayUrl(options.relayUrl)
    this.expectedRelayOrigin = validated.ok ? validated.value.relayOrigin : undefined
    this.relayToken = options.relayToken
    this.clientIdentity = options.clientIdentity
    this.onStateChange = options.onStateChange
    this.onConnected = options.onConnected
    this.onConversationPatch = options.onConversationPatch
    this.onSessionCatalogPush = options.onSessionCatalogPush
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

  getState(): RemoteHostConnectionState {
    return this.state
  }

  private get haltReconnect(): boolean {
    return this.state === 'error' || this.state === 'disconnected'
  }

  private get incompatibleVersion(): boolean {
    return this.lastFailureReason === 'incompatible_version'
  }

  get isAutoReconnecting(): boolean {
    return !this.disposed && !this.haltReconnect && this.state !== 'connected'
  }

  get failureReason(): RemoteRelayErrorCode | undefined {
    return this.lastFailureReason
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
      timer.unref()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.readyWaiters.add(done)
    })
  }

  /**
   * Reads a conversation image part, transparently serving subsequent 32 KiB slices of
   * `original` images from Client Main RAM populated by Host's 256 KiB streaming prefetch.
   */
  async readConversationImage(input: ImageReadInput): Promise<RpcResult<ImageReadPart>> {
    if (input.variant === 'original' && input.offset > 0) {
      if (this.state === 'connected' && this.channel) {
        const cached = await this.imageCache.readSlice({
          hostId: this.host.hostId,
          sessionId: input.sessionId,
          imageId: input.imageId,
          variant: input.variant,
          offset: input.offset,
        })
        if (cached) return { ok: true, value: cached }
      }
    }

    const cacheGen = this.imageCache.getGeneration()
    const res = await this.call('conversation.image.read.request', { input })
    if (!res.ok) return res
    const parsed = imageReadPartSchema.safeParse(res.value)
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Invalid remote image response.',
          remoteFailure: 'invalid_response',
        },
      }
    }
    if (input.offset === 0 && input.variant === 'original' && !this.disposed) {
      this.imageCache.admitFirstPart(
        this.host.hostId,
        input.sessionId,
        'original',
        parsed.data,
        cacheGen,
      )
    }
    return { ok: true, value: parsed.data }
  }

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
      this.incompatibleVersion
        ? failBeforeSend(
            'RUNTIME_UNAVAILABLE',
            'Incompatible Pact protocol version.',
            'incompatible',
          )
        : failBeforeSend('RUNTIME_UNAVAILABLE', message, 'connection_unavailable')

    if (signal?.aborted) {
      return failBeforeSend('TIMEOUT', `Remote request cancelled before sending (${method}).`)
    }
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

    const pacingOutcome = await this.acquireUploadBudget(method, payload, deadlineAt, callEpoch)
    if (signal?.aborted) {
      return failBeforeSend('TIMEOUT', `Remote request cancelled before sending (${method}).`)
    }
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
      if (signal?.aborted) {
        return failBeforeSend('TIMEOUT', `Remote request cancelled before sending (${method}).`)
      }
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

    const requestId = randomUUID()
    const sent = this.sendEncrypted({
      kind: 'rpc.request',
      requestId,
      method,
      ...(payload ? { payload } : {}),
    })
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
        if (!this.pendingRpcs.delete(requestId)) return
        clearTimeout(timer)
        const isMutation = REMOTE_MUTATION_METHODS.has(method)
        const code = isMutation ? 'UNCERTAIN' : 'TIMEOUT'
        resolve({
          ok: false,
          error: {
            code,
            message: isMutation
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
        const isMutation = REMOTE_MUTATION_METHODS.has(method)
        const code = isMutation ? 'UNCERTAIN' : 'TIMEOUT'
        resolve({
          ok: false,
          error: {
            code,
            message: isMutation
              ? `Remote request timed out after sending (${method}); status uncertain.`
              : `Remote request timed out (${method}).`,
          },
        })
        this.emitRpcFailureDiagnostic(method, 'timeout', code, 'timeout', startedAtMs)
      }, remainingMs)
      timer.unref()

      this.pendingRpcs.set(requestId, {
        requestId,
        method,
        sentOverWire: true,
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
    this.imageCache.clear()
    this.rejectAllPending()
    this.notifyReadyWaiters(false)
    if (ws) {
      try {
        ws.close(1000, 'Client disconnected')
      } catch {
        // ignore
      }
    }
    this.setState('disconnected')
  }

  private connect(): void {
    if (this.disposed || this.haltReconnect) return
    if (!this.expectedRelayOrigin) {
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
    this.reassembler.clear()
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting')

    let ws: WebSocket
    try {
      ws = openRelayWebSocket(this.relayUrl, this.relayToken)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws

    // Enforce bounded per-socket handshake deadline so hung connecting sockets cannot stall reuse forever.
    this.handshakeTimer = setTimeout(() => {
      if (this.ws === ws && !this.channel) {
        try {
          ws.close(1000, 'Handshake timeout')
        } catch {
          // ignore
        }
      }
    }, HANDSHAKE_TIMEOUT_MS)
    this.handshakeTimer.unref()

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws || this.haltReconnect) return
      this.handleRelayMessage(String(event.data))
    })

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return
      this.ws = undefined
      this.channel = undefined
      this.pendingHandshake = undefined
      this.clearHandshakeTimer()
      this.stopPingLoop()
      this.socketEpoch += 1
      this.cancelUploadPacing()
      this.reassembler.clear()
      this.imageCache.clear()
      const preChallenge4002 = event.code === 4002 && !this.receivedRelayChallenge
      this.receivedRelayChallenge = false
      if (this.disposed) return
      if (event.code === 4002) {
        this.setState('error', 'incompatible_version')
      } else if (event.code === 4029) {
        this.setState('error', 'monthly_limit')
      } else if (!this.haltReconnect) {
        // Preserve a relay error already reported before close, including a following 4003.
        if (event.code === 4003) this.setState('disconnected')
        else if (this.state !== 'offline') this.setState('reconnecting')
      }
      // Publish the non-connected state before in-flight RPC failures reach the Renderer.
      this.rejectAllPending()
      if (preChallenge4002 && !this.reportedRelayIncompatible) {
        this.reportedRelayIncompatible = true
        this.onRelayControlError?.('incompatible_version')
      }
      if (this.haltReconnect || this.state === 'offline') {
        this.notifyReadyWaiters(false)
      }
      this.scheduleReconnect()
    })

    ws.addEventListener('error', () => {
      // close handler performs cleanup & backoff reconnect
    })
  }

  private handleRelayMessage(text: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(text)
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
      if (!this.expectedRelayOrigin || msg.relayOrigin !== this.expectedRelayOrigin) {
        this.emitProtocolDropDiagnostic()
        this.setState('error', 'connection_failed')
        this.notifyReadyWaiters(false)
        this.ws?.close()
        return
      }
      this.receivedRelayChallenge = true
      this.onRelayControlError?.(null)
      const clientEphemeral = createEphemeralX25519KeyPair()
      const clientNonce = randomNonce32()
      const clientTimestampMs = Date.now()
      const clientSignature = signSessionClientHello(this.clientIdentity.ed25519PrivateKeyDer, {
        relayOrigin: msg.relayOrigin,
        hostId: this.host.hostId,
        clientId: this.clientIdentity.deviceId,
        clientEphemeralPublicKey: clientEphemeral.publicKey,
        clientNonce,
        timestampMs: clientTimestampMs,
      })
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

    if (msg.type === 'relay.error') {
      if (msg.code === 'HOST_OFFLINE') {
        this.setState('offline')
      } else if (msg.code === 'UNAUTHORIZED') {
        this.setState('error', 'unauthorized')
      } else if (msg.code === 'HOST_NOT_ALLOWED') {
        this.setState('error', 'host_not_allowed')
      } else if (msg.code === 'MONTHLY_LIMIT_EXCEEDED') {
        this.setState('error', 'monthly_limit')
      }
      this.notifyReadyWaiters(false)
      this.ws?.close()
      return
    }

    if (msg.type === 'relay.peer_disconnected') {
      this.ws?.close()
      return
    }

    if (msg.type !== 'relay.frame') return
    if (msg.peerId !== this.host.hostId) {
      this.emitProtocolDropDiagnostic()
      return
    }

    // Phase 1: Expect plaintext JSON `session.host_hello` before AEAD channel begins
    if (!this.channel) {
      this.completeHandshake(msg.payload)
      return
    }

    // Phase 2: Encrypted AEAD frames
    let decrypted: { readonly plaintext: Buffer; readonly flags: number }
    try {
      decrypted = this.channel.decryptFrame(Buffer.from(msg.payload, 'base64'))
    } catch {
      this.emitProtocolDropDiagnostic()
      this.ws?.close()
      return
    }

    let logicalBytes: Buffer | undefined
    try {
      logicalBytes = this.reassembler.admit(decrypted)
    } catch {
      this.emitProtocolDropDiagnostic()
      this.ws?.close()
      return
    }
    if (!logicalBytes) return

    let appRaw: unknown
    try {
      appRaw = JSON.parse(logicalBytes.toString('utf8'))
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

  private completeHandshake(payloadText: string): void {
    const hs = this.pendingHandshake
    if (!hs) {
      this.rejectHandshakeFrame()
      return
    }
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
      hostHello.hostId !== this.host.hostId ||
      hostHello.clientId !== this.clientIdentity.deviceId ||
      Math.abs(Date.now() - hostHello.timestampMs) > REMOTE_HOST_AUTH_MAX_SKEW_MS
    ) {
      this.rejectHandshakeFrame()
      return
    }

    const transcriptHash = computeSessionTranscriptHash({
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
      !verifyTranscriptSignature(
        this.host.ed25519PublicKey,
        'pact-session-host-v1',
        transcriptHash,
        hostHello.hostSignature,
      )
    ) {
      this.rejectHandshakeFrame()
      return
    }

    let sharedSecret: Buffer
    try {
      sharedSecret = computeX25519SharedSecret(
        hs.clientEphemeral.privateKeyDer,
        hostHello.hostEphemeralPublicKey,
      )
    } catch {
      this.rejectHandshakeFrame()
      return
    }

    const keys = deriveSessionKeys(sharedSecret, transcriptHash)
    this.clearHandshakeTimer()
    this.channel = new RemoteAeadChannel('client', keys)
    this.pendingHandshake = undefined
    this.reconnectAttempt = 0
    this.setState('connected')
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
        const validator = RESPONSE_VALIDATORS[pending.method]
        const missingValue = msg.value === undefined
        const parsed = validator && !missingValue ? validator.safeParse(msg.value) : undefined
        if (missingValue || (parsed && !parsed.success)) {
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
        pending.resolve({ ok: true, value: parsed ? parsed.data : msg.value })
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
  ): 'sent' | 'buffer_saturated' | 'disconnected' {
    if (!this.channel || !this.ws || this.ws.readyState !== WebSocket.OPEN) return 'disconnected'
    if ((this.ws.bufferedAmount ?? 0) >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES) {
      return 'buffer_saturated'
    }
    let frames: Buffer[]
    try {
      const encoded = Buffer.from(JSON.stringify(msg), 'utf8')
      const streamId = this.nextStreamId
      this.nextStreamId = (this.nextStreamId + 1) >>> 0 || 1
      frames = encodeAndEncryptLogicalMessage(this.channel, encoded, streamId)
    } catch {
      this.ws.close()
      return 'disconnected'
    }
    for (const frame of frames) {
      if (
        !this.sendRaw({
          type: 'relay.frame',
          peerId: this.host.hostId,
          payload: frame.toString('base64'),
        })
      ) {
        // AEAD sequence counter has already advanced; force channel reset to avoid seq desync.
        try {
          this.ws?.close()
        } catch {
          // ignore
        }
        return 'disconnected'
      }
    }
    return 'sent'
  }

  private startPingLoop(): void {
    this.stopPingLoop()
    this.sendEncrypted({ kind: 'session.ping', sentAtMs: Date.now() })
    this.pingTimer = setInterval(() => {
      if (this.state === 'connected') {
        this.sendEncrypted({ kind: 'session.ping', sentAtMs: Date.now() })
      }
    }, PING_INTERVAL_MS)
    this.pingTimer.unref()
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

  private scheduleReconnect(): void {
    if (this.disposed || this.haltReconnect || this.reconnectTimer) return
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** Math.min(this.reconnectAttempt, 5),
    )
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
    this.reconnectTimer.unref()
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private rejectAllPending(): void {
    const entries = [...this.pendingRpcs.values()]
    this.pendingRpcs.clear()
    for (const pending of entries) {
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      const isMutation = REMOTE_MUTATION_METHODS.has(pending.method)
      const uncertain = pending.sentOverWire && isMutation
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
  }

  private notifyReadyWaiters(ok: boolean): void {
    for (const waiter of Array.from(this.readyWaiters)) {
      waiter(ok)
    }
  }

  private estimateEncryptedWireBytes(
    method: RemoteAllowedRpcMethod,
    payload?: Record<string, unknown>,
  ): number {
    const rawBytes = Buffer.byteLength(
      JSON.stringify({
        kind: 'rpc.request',
        method,
        ...(payload ? { payload } : {}),
      }),
      'utf8',
    )
    return Math.ceil(((rawBytes + 64) * 4) / 3) + 192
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
      this.uploadPacingTimer.unref()
      return
    }
  }

  private acquireUploadBudget(
    method: RemoteAllowedRpcMethod,
    payload: Record<string, unknown> | undefined,
    deadlineAt: number,
    epoch: number,
  ): Promise<'ok' | 'timeout' | 'disconnected'> {
    if (!REMOTE_PACED_UPLOAD_METHODS.has(method)) return Promise.resolve('ok')
    if (this.disposed || this.haltReconnect || epoch !== this.socketEpoch) {
      return Promise.resolve('disconnected')
    }
    const needed = Math.min(
      CLIENT_UPLOAD_BUCKET_BURST_BYTES,
      this.estimateEncryptedWireBytes(method, payload),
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
    this.onStateChange(next, this.latencyMs)
  }
}
