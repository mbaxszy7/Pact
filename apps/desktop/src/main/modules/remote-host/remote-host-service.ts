import { powerSaveBlocker } from 'electron'
import { randomUUID } from 'node:crypto'

import type {
  ConversationPatch,
  ImageReadPart,
  RemoteActiveHostContext,
  RemoteAddedHost,
  RemoteAuthorizedClient,
  RemoteClientPairingState,
  RemoteControlStatus,
  RemoteEncryptedAppMessage,
  RemoteHostConnectionState,
  RemotePairingFailureCode,
  RemotePairingSessionState,
  RemoteRelayErrorCode,
  RemoteRelaySettingsInput,
  RemoteTerminalAccessMode,
  RpcResult,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
} from '@pact/contracts'
import type { Spake2ClientSession } from '@pact/remote-relay/crypto'

import {
  conversationPatchSchema,
  imageReadInputSchema,
  imageReadPartSchema,
  parsePairingCode,
  REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES,
  REMOTE_CONVERSATION_PATCH_RPC_METHODS,
  REMOTE_HOST_AUTH_MAX_SKEW_MS,
  REMOTE_IMAGE_PREFETCH_CHUNK_BYTES,
  REMOTE_MAX_PAIRED_DEVICES,
  REMOTE_OUTBOUND_BUFFER_MAX_BYTES,
  REMOTE_PAIRING_TTL_MS,
  REMOTE_PROTOCOL_VERSION,
  remoteVersionMismatch,
  remoteEncryptedAppMessageSchema,
  remotePairHandshakeMessageSchema,
  remoteRelayServerMessageSchema,
  remoteSessionHandshakeMessageSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'
import {
  buildSasThreeChoices,
  completeSpake2Client,
  completeSpake2Host,
  computePairDecisionMac,
  computePairingTranscriptHash,
  computeSessionTranscriptHash,
  computeSpake2Confirmation,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  createSpake2ClientShare,
  deriveBoundSasCode,
  deriveDeviceId,
  derivePairingSlotId,
  deriveSessionKeys,
  deriveSpake2Keys,
  generatePairingCode,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signPairDecision,
  signRelayHostAuth,
  signTranscript,
  verifyPairDecision,
  verifyPairDecisionMac,
  verifySessionClientHello,
  verifySpake2Confirmation,
  verifyTranscriptSignature,
} from '@pact/remote-relay/crypto'

import type { MacSigningKind } from '../../application-identity'
import type { UtilityProcessClient } from '../../utility-process/client'

import { RemoteControlStore, type SecretStorageAdapter } from './remote-control-store'
import { RemotePatchCoalescer, RemoteWireFanoutSyncTracker } from './remote-patch-coalescer'
import {
  RELAY_WS_MASKED_FRAME_HEADER_BYTES,
  RemoteHostRoomRateLimiter,
  RemotePeerFrameWriter,
  resolvePreviewCancelAction,
} from './remote-peer-frame-writer'
import {
  createRemoteConnectionQuotaState,
  omitNeutralDoneFromUnknownArray,
  omitNeutralDoneOutcome,
  RemoteRpcExecutor,
  sanitizeConversationPageTerminalAttachmentsForRemoteWire,
  sanitizeConversationPatchTerminalAttachmentsForRemoteWire,
  sanitizeSessionSettingsForRemoteWire,
  type RemoteConnectionQuotaState,
} from './remote-rpc-executor'

const RELAY_TEST_TIMEOUT_MS = 8_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const CLIENT_HELLO_REPLAY_TTL_MS = 2 * REMOTE_HOST_AUTH_MAX_SKEW_MS + 10_000
const CLIENT_HELLO_REPLAY_MAX_ENTRIES = 256
const MAX_CONCURRENT_PEER_RPCS = 32
const UNCONFIRMED_PEER_TIMEOUT_MS = 10_000

export interface PowerSaveAdapter {
  start(): number
  stop(id: number): void
}

const defaultPowerSave: PowerSaveAdapter = {
  start: () => {
    try {
      return powerSaveBlocker.start('prevent-app-suspension')
    } catch {
      return -1
    }
  },
  stop: (id: number) => {
    if (id < 0) return
    try {
      if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id)
    } catch {
      // Ignore shutdown races
    }
  },
}

/**
 * Omits neutral `outcomeKind: 'done'` on remote wire delegation summaries so older remote clients
 * with strict pre-`done` enum validation parse cleanly and render their existing neutral "Done"
 * fallback, while preserving explicit `'partial'` and `'blocked'` outcomes verbatim. When
 * `fanoutWireSync` detects an authoritative `fanoutBatch` containing uncovered members or masked
 * state transitions beyond Remote v1's 4-item patch limit, attaches a deduplicated `resync.messages`
 * signal before stripping `fanoutBatch`.
 */
export function sanitizeConversationPatchForRemoteWire(
  patch: ConversationPatch,
  fanoutWireSync?: RemoteWireFanoutSyncTracker,
): ConversationPatch {
  const needsResync = fanoutWireSync?.needsMessagesResyncForPatch(patch) ?? false
  const nextDelegations = omitNeutralDoneOutcome(patch.delegations)
  const nextTerminalPreStart = omitNeutralDoneOutcome(patch.terminalPreStartDelegations)
  const hasFanoutBatch = 'fanoutBatch' in patch && patch.fanoutBatch !== undefined
  if (!nextDelegations && !nextTerminalPreStart && !hasFanoutBatch && !needsResync) {
    return sanitizeConversationPatchTerminalAttachmentsForRemoteWire(patch)
  }
  const { fanoutBatch: _omittedFanoutBatch, ...rest } = patch
  return sanitizeConversationPatchTerminalAttachmentsForRemoteWire({
    ...rest,
    ...(nextDelegations ? { delegations: nextDelegations } : {}),
    ...(nextTerminalPreStart ? { terminalPreStartDelegations: nextTerminalPreStart } : {}),
    ...(needsResync && !patch.resync?.messages
      ? {
          resync: {
            messages: true,
            drafts: Boolean(patch.resync?.drafts),
            activityRunIds: patch.resync?.activityRunIds ?? [],
            ...(patch.resync?.progressStepsOmitted ? { progressStepsOmitted: true } : {}),
          },
        }
      : {}),
  })
}

/**
 * Detects a message page whose pre-start terminal delegations were compacted into `fanoutBatches`
 * (due to the 25-item or 1 MiB page budget), making it unrepresentable to a Remote v1 client once
 * `fanoutBatches` is stripped on the wire.
 */
export function hasCompactedPreStartBatchesUnrepresentableInRemoteV1(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    Reflect.get(value, 'scope') === 'messages' &&
    Reflect.get(value, 'preStartDelegationsCompacted') === true,
  )
}

export function sanitizeRemoteRpcValueForRemoteWire(
  method: string,
  value: unknown,
  options?: { readonly fanoutWireSync?: RemoteWireFanoutSyncTracker | undefined },
): unknown {
  if (!value || typeof value !== 'object') return value
  if (method === 'session-settings.get.request') {
    return sanitizeSessionSettingsForRemoteWire(value)
  }
  if (
    (method === 'provider-usage.get.request' || method === 'provider-usage.refresh.request') &&
    'extraUsage' in value &&
    Reflect.get(value, 'extraUsage') !== undefined
  ) {
    const { extraUsage: _extraUsage, ...snapshot } = value as Record<string, unknown>
    const pools = snapshot['pools']
    const hasWindow =
      snapshot['fiveHour'] != null ||
      snapshot['sevenDay'] != null ||
      (Array.isArray(pools) &&
        pools.some(
          (pool: unknown) =>
            pool !== null &&
            typeof pool === 'object' &&
            (Reflect.get(pool, 'fiveHour') != null || Reflect.get(pool, 'sevenDay') != null),
        ))
    const status = snapshot['status']
    if (!hasWindow && (status === 'ready' || status === 'partial' || status === 'stale')) {
      const { pools: _pools, ...withoutPools } = snapshot
      return {
        ...withoutPools,
        status: 'not_applicable',
        fiveHour: null,
        sevenDay: null,
        message: 'No plan limits',
      }
    }
    return snapshot
  }
  if (method === 'conversation.get.request') {
    if (Reflect.get(value, 'scope') !== 'messages') {
      return sanitizeConversationPageTerminalAttachmentsForRemoteWire(value)
    }
    const rawHeader: unknown = Reflect.get(value, 'header')
    const nextHeaderDelegations =
      rawHeader && typeof rawHeader === 'object'
        ? omitNeutralDoneFromUnknownArray(Reflect.get(rawHeader, 'delegations'))
        : undefined
    const hasHeaderFanoutBatch =
      rawHeader !== null &&
      typeof rawHeader === 'object' &&
      'fanoutBatch' in rawHeader &&
      Reflect.get(rawHeader, 'fanoutBatch') !== undefined
    const hasPageFanoutBatches =
      'fanoutBatches' in value && Reflect.get(value, 'fanoutBatches') !== undefined
    const hasCompactedFlag =
      'preStartDelegationsCompacted' in value &&
      Reflect.get(value, 'preStartDelegationsCompacted') !== undefined
    const nextPageDelegations = omitNeutralDoneFromUnknownArray(
      Reflect.get(value, 'pageDelegations'),
    )
    const nextTerminalPreStart = omitNeutralDoneFromUnknownArray(
      Reflect.get(value, 'terminalPreStartDelegations'),
    )
    if (
      !nextHeaderDelegations &&
      !nextPageDelegations &&
      !nextTerminalPreStart &&
      !hasHeaderFanoutBatch &&
      !hasPageFanoutBatches &&
      !hasCompactedFlag
    ) {
      return sanitizeConversationPageTerminalAttachmentsForRemoteWire(value)
    }
    const nextValue = Object.fromEntries(
      Object.entries(value).filter(
        ([key]) =>
          !(hasPageFanoutBatches && key === 'fanoutBatches') &&
          !(hasCompactedFlag && key === 'preStartDelegationsCompacted'),
      ),
    )
    if (
      rawHeader &&
      typeof rawHeader === 'object' &&
      (nextHeaderDelegations || hasHeaderFanoutBatch)
    ) {
      const nextHeader = Object.fromEntries(
        Object.entries(rawHeader).filter(
          ([key]) => !(hasHeaderFanoutBatch && key === 'fanoutBatch'),
        ),
      )
      if (nextHeaderDelegations) nextHeader.delegations = nextHeaderDelegations
      nextValue.header = nextHeader
    }
    if (nextPageDelegations) nextValue.pageDelegations = nextPageDelegations
    if (nextTerminalPreStart) nextValue.terminalPreStartDelegations = nextTerminalPreStart
    return sanitizeConversationPageTerminalAttachmentsForRemoteWire(nextValue)
  }
  if (REMOTE_CONVERSATION_PATCH_RPC_METHODS.has(method)) {
    if (options?.fanoutWireSync) {
      const parsedPatch = conversationPatchSchema.safeParse(value)
      if (parsedPatch.success) {
        return sanitizeConversationPatchForRemoteWire(parsedPatch.data, options.fanoutWireSync)
      }
    }
    const nextDelegations = omitNeutralDoneFromUnknownArray(Reflect.get(value, 'delegations'))
    const nextTerminalPreStart = omitNeutralDoneFromUnknownArray(
      Reflect.get(value, 'terminalPreStartDelegations'),
    )
    const hasFanoutBatch = 'fanoutBatch' in value && Reflect.get(value, 'fanoutBatch') !== undefined
    if (!nextDelegations && !nextTerminalPreStart && !hasFanoutBatch) {
      return sanitizeConversationPatchTerminalAttachmentsForRemoteWire(value)
    }
    const nextValue = Object.fromEntries(
      Object.entries(value).filter(([key]) => !(hasFanoutBatch && key === 'fanoutBatch')),
    )
    if (nextDelegations) nextValue.delegations = nextDelegations
    if (nextTerminalPreStart) nextValue.terminalPreStartDelegations = nextTerminalPreStart
    return sanitizeConversationPatchTerminalAttachmentsForRemoteWire(nextValue)
  }
  return value
}

function openRelayWebSocket(url: string, token?: string): WebSocket {
  const args: unknown[] = token ? [url, { headers: { Authorization: `Bearer ${token}` } }] : [url]
  const ws: unknown = Reflect.construct(globalThis.WebSocket, args)
  if (!(ws instanceof globalThis.WebSocket)) {
    throw new Error('WebSocket transport is unavailable.')
  }
  return ws
}

interface HostPairingRuntime {
  readonly pairId: string
  readonly pairPin: string
  readonly code: string
  readonly pairingSlotId: string
  readonly expiresAtMs: number
  readonly expiresAt: string
  step: 'waiting_hello' | 'waiting_auth' | 'verify_sas' | 'terminal'
  phase: RemotePairingSessionState['phase']
  clientTempId?: string | undefined
  transcriptHash?: Buffer | undefined
  confirmKeyClient?: Buffer | undefined
  decisionKey?: Buffer | undefined
  expectedSas?: string | undefined
  pendingClient?:
    | {
        readonly deviceId: string
        readonly name: string
        readonly platform: 'darwin' | 'win32' | 'linux'
        readonly ed25519PublicKey: string
        readonly x25519PublicKey: string
        readonly sasChoices: [string, string, string]
      }
    | undefined
  failureCode?: RemotePairingFailureCode | undefined
  expiryTimer?: ReturnType<typeof setTimeout> | undefined
}

interface ActivePeerSession {
  readonly peerId: string
  readonly clientId: string
  readonly connOwnerKey: string
  readonly channel: RemoteAeadChannel
  readonly frameWriter: RemotePeerFrameWriter
  readonly reassembler: RemoteMessageReassembler
  readonly quota: RemoteConnectionQuotaState
  readonly coalescer: RemotePatchCoalescer
  readonly fanoutWireSync: RemoteWireFanoutSyncTracker
  readonly interestedSessionIds: Set<string>
  readonly activeImagePrefetches: Set<string>
  confirmed: boolean
  unconfirmedTimer?: ReturnType<typeof setTimeout> | undefined
  pendingReadinessInvalidation?: RuntimePreparationInvalidatedEvent['agentId'] | 'all' | undefined
  readinessRetryTimer?: ReturnType<typeof setTimeout> | undefined
  readinessRetryAttempts?: number | undefined
  inFlightRpcs: number
  latencyMs?: number | undefined
}

export interface RemoteHostServiceOptions {
  readonly userDataDir: string
  readonly utilityClient: UtilityProcessClient
  readonly macSigning?: MacSigningKind | undefined
  readonly secretStorage?: SecretStorageAdapter | undefined
  readonly powerSave?: PowerSaveAdapter | undefined
  readonly hostDeviceName?: string | undefined
  readonly hostPlatform?: 'darwin' | 'win32' | 'linux' | undefined
  readonly onRemoteInterestsChanged?:
    | ((sessionIds: string[]) => Promise<RpcResult<{ ready: true }>>)
    | undefined
  readonly onActiveHostChangeRequested?:
    | ((hostId: string | null) => Promise<boolean | void>)
    | undefined
  readonly onHostDisconnectRequested?: ((hostId: string) => void) | undefined
}

/**
 * Owns Host-side Remote Control lifecycle, Relay WSS connection, single-use `XXXX-NNNNNN`
 * pairing with 3-choice SAS verification, client-side pairing helper (`pairWithHost`),
 * authenticated E2EE peer sessions, bounded Patch coalescing, and `powerSaveBlocker`.
 */
export class RemoteHostService {
  readonly store: RemoteControlStore
  private readonly utilityClient: UtilityProcessClient
  private readonly rpcExecutor: RemoteRpcExecutor
  private readonly powerSave: PowerSaveAdapter
  private readonly onRemoteInterestsChanged?:
    | ((sessionIds: string[]) => Promise<RpcResult<{ ready: true }>>)
    | undefined
  private readonly onActiveHostChangeRequested?:
    | ((hostId: string | null) => Promise<boolean | void>)
    | undefined
  private readonly onHostDisconnectRequested?: ((hostId: string) => void) | undefined

  private readonly listeners = new Set<(status: RemoteControlStatus) => void>()
  private readonly peers = new Map<string, ActivePeerSession>()
  private readonly roomRateLimiter = new RemoteHostRoomRateLimiter({
    getActivePeerCount: () => this.peers.size,
  })
  private readonly remoteInterestsByOwner = new Map<string, string[]>()
  private readonly seenClientHellos = new Map<string, number>()

  private hostWs: WebSocket | undefined
  private hostRelayOrigin: string | undefined
  private relayConnected = false
  private relayErrorCode: RemoteRelayErrorCode | undefined
  private haltReconnect = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectAttempt = 0
  private powerSaveBlockerId = -1
  private configRevision = 0
  private saveProbeSeq = 0
  private transportStatus:
    | {
        readonly hostId: string
        readonly connectionState: RemoteHostConnectionState
        readonly latencyMs?: number | undefined
      }
    | undefined

  private activePairing: HostPairingRuntime | undefined
  private clientPairing: RemoteClientPairingState | undefined
  private clientPairingWs: WebSocket | undefined

  private activeHostContext: RemoteActiveHostContext
  private unsubscribeConversation: (() => void) | undefined
  private unsubscribeCatalogPush: (() => void) | undefined
  private unsubscribeRuntimePrepInvalidated: (() => void) | undefined
  private disposed = false

  constructor(options: RemoteHostServiceOptions) {
    this.store = new RemoteControlStore({
      userDataDir: options.userDataDir,
      macSigning: options.macSigning,
      secretStorage: options.secretStorage,
      hostDeviceName: options.hostDeviceName,
      hostPlatform: options.hostPlatform,
    })
    this.utilityClient = options.utilityClient
    this.powerSave = options.powerSave ?? defaultPowerSave
    this.onRemoteInterestsChanged = options.onRemoteInterestsChanged
    this.onActiveHostChangeRequested = options.onActiveHostChangeRequested
    this.onHostDisconnectRequested = options.onHostDisconnectRequested

    const snap = this.store.getSnapshot()
    this.activeHostContext = {
      hostKey: 'local',
      kind: 'local',
      hostPlatform: snap.hostPlatform,
      connectionState: 'connected',
    }

    this.rpcExecutor = new RemoteRpcExecutor(this.utilityClient, {
      getTerminalAccess: () => this.store.getSnapshot().terminalAccess,
      onRemoteInterestsUpdated: async (connOwnerKey, sessionIds) => {
        const peer = [...this.peers.values()].find((p) => p.connOwnerKey === connOwnerKey)
        if (!peer) {
          this.remoteInterestsByOwner.delete(connOwnerKey)
          return this.syncMergedRemoteInterests()
        }
        peer.interestedSessionIds.clear()
        for (const id of sessionIds) peer.interestedSessionIds.add(id)
        if (sessionIds.length === 0) {
          this.remoteInterestsByOwner.delete(connOwnerKey)
        } else {
          this.remoteInterestsByOwner.set(connOwnerKey, sessionIds)
        }
        return this.syncMergedRemoteInterests()
      },
    })

    this.unsubscribeConversation = this.utilityClient.subscribeConversation((patch, progress) => {
      this.broadcastConversationPatch(patch, progress)
    })
    const rawCatalogUnsub = this.utilityClient.subscribeSessionCatalogPush?.((event) => {
      this.broadcastSessionCatalogPush(event)
    })
    this.unsubscribeCatalogPush =
      typeof rawCatalogUnsub === 'function' ? rawCatalogUnsub : undefined
    const rawPrepUnsub = this.utilityClient.subscribeRuntimePreparationInvalidated?.((event) => {
      this.broadcastRuntimePreparationInvalidated(event)
    })
    this.unsubscribeRuntimePrepInvalidated =
      typeof rawPrepUnsub === 'function' ? rawPrepUnsub : undefined

    if (snap.relayUrl && snap.hostEnabled) {
      this.connectHostRelay()
    }
  }

  subscribe(listener: (status: RemoteControlStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setActiveHostContext(next: RemoteActiveHostContext): void {
    this.activeHostContext = next
    this.emitStatus()
  }

  setTransportStatus(
    next:
      | {
          readonly hostId: string
          readonly connectionState: RemoteHostConnectionState
          readonly latencyMs?: number | undefined
        }
      | undefined,
  ): void {
    this.transportStatus = next
    this.emitStatus()
  }

  getStatus(): RemoteControlStatus {
    const snap = this.store.getSnapshot()
    const connectedByClientId = new Map<string, ActivePeerSession>()
    for (const peer of this.peers.values()) {
      if (peer.confirmed) connectedByClientId.set(peer.clientId, peer)
    }

    const authorizedClients: RemoteAuthorizedClient[] = snap.authorizedClients.map((client) => {
      const active = connectedByClientId.get(client.deviceId)
      return {
        ...client,
        connected: Boolean(active),
        ...(active?.latencyMs !== undefined ? { latencyMs: active.latencyMs } : {}),
      }
    })

    const addedHosts: RemoteAddedHost[] = snap.addedHosts.map((host) => {
      const isActive =
        this.activeHostContext.kind === 'remote' && this.activeHostContext.hostId === host.hostId
      const preview =
        !isActive && this.transportStatus?.hostId === host.hostId ? this.transportStatus : undefined
      const connectionState = isActive
        ? this.activeHostContext.connectionState
        : preview
          ? preview.connectionState
          : 'disconnected'
      const latencyMs = isActive ? this.activeHostContext.latencyMs : preview?.latencyMs
      return {
        ...host,
        connectionState,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
      }
    })

    const activePairing: RemotePairingSessionState | undefined = this.activePairing
      ? {
          pairingSlotId: this.activePairing.pairingSlotId,
          code: this.activePairing.code,
          expiresAt: this.activePairing.expiresAt,
          phase: this.activePairing.phase,
          ...(this.activePairing.pendingClient
            ? {
                pendingClient: {
                  deviceId: this.activePairing.pendingClient.deviceId,
                  name: this.activePairing.pendingClient.name,
                  platform: this.activePairing.pendingClient.platform,
                  sasChoices: [...this.activePairing.pendingClient.sasChoices],
                },
              }
            : {}),
          ...(this.activePairing.failureCode
            ? { failureCode: this.activePairing.failureCode }
            : {}),
        }
      : undefined

    return {
      relayConfigured: Boolean(snap.relayUrl),
      ...(snap.relayUrl ? { relayUrl: snap.relayUrl } : {}),
      hasRelayToken: snap.hasEncryptedRelayToken,
      relayConnected: this.relayConnected,
      ...(this.relayErrorCode ? { relayErrorCode: this.relayErrorCode } : {}),
      hostEnabled: snap.hostEnabled,
      terminalAccess: snap.terminalAccess,
      hostDeviceId: snap.hostDeviceId,
      hostDeviceName: snap.hostDeviceName,
      hostPlatform: snap.hostPlatform,
      ...(snap.safeStorageWarning ? { safeStorageWarning: snap.safeStorageWarning } : {}),
      ...(activePairing ? { activePairing } : {}),
      ...(this.clientPairing ? { clientPairing: this.clientPairing } : {}),
      authorizedClients,
      addedHosts,
      activeHost: this.activeHostContext,
      sidebarPeerOrder: [...snap.sidebarPeerOrder],
    }
  }

  async saveRelaySettings(
    input: RemoteRelaySettingsInput,
  ): Promise<RpcResult<RemoteControlStatus>> {
    const validated = validateRemoteRelayUrl(input.relayUrl)
    if (!validated.ok) {
      return { ok: false, error: { code: 'VALIDATION', message: validated.reason } }
    }
    this.store.ensureSecretsUnlocked()
    const existing = this.store.getSnapshot()
    const sameOrigin = existing.relayOrigin === validated.value.relayOrigin
    const keepExistingEncryptedToken =
      !input.clearRelayToken &&
      input.relayToken === undefined &&
      sameOrigin &&
      existing.hasPersistedRelayToken &&
      !existing.relayToken
    // Never send a previously saved Bearer token to a different Relay origin during probing or reconnect.
    const nextToken = input.clearRelayToken
      ? undefined
      : input.relayToken !== undefined
        ? input.relayToken.trim() || undefined
        : sameOrigin
          ? existing.relayToken
          : undefined

    const probeSeq = ++this.saveProbeSeq
    const startRevision = this.configRevision
    const probe = await this.probeRelayConnection(
      validated.value.normalizedUrl,
      nextToken,
      validated.value.relayOrigin,
    )
    if (this.disposed || probeSeq !== this.saveProbeSeq || startRevision !== this.configRevision) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Relay settings update was superseded.' },
      }
    }
    if (!probe.ok) {
      return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: probe.message } }
    }

    const latest = this.store.getSnapshot()
    const relayChanged =
      latest.relayUrl !== validated.value.normalizedUrl ||
      (!keepExistingEncryptedToken && latest.relayToken !== nextToken)
    if (!relayChanged && this.relayConnected) {
      this.relayErrorCode = undefined
      this.haltReconnect = false
      this.emitStatus()
      return { ok: true, value: this.getStatus() }
    }

    const committedRevision = ++this.configRevision
    this.invalidateActivePairingOnDisconnect('relay_disconnected')
    if (relayChanged) {
      this.cancelClientPairingInternal()
    }
    this.disconnectHostRelay(true)
    if (relayChanged) {
      await this.onActiveHostChangeRequested?.(null)
      if (this.disposed || committedRevision !== this.configRevision) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'Relay settings update was superseded.' },
        }
      }
    }
    this.relayErrorCode = undefined
    this.haltReconnect = false
    if (
      !this.store.setRelayConfig(validated.value.normalizedUrl, nextToken, {
        keepExistingEncryptedToken,
      })
    ) {
      if (this.store.getSnapshot().hostEnabled) {
        this.connectHostRelay()
      }
      this.emitStatus()
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Failed to save relay configuration.' },
      }
    }
    if (this.store.getSnapshot().hostEnabled) {
      this.connectHostRelay()
    }
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  clearRelaySettings(): RpcResult<RemoteControlStatus> {
    this.saveProbeSeq += 1
    this.configRevision += 1
    this.cancelPairingInternal(false)
    this.cancelClientPairingInternal()
    this.disconnectHostRelay(true)
    void this.onActiveHostChangeRequested?.(null)
    this.relayErrorCode = undefined
    this.haltReconnect = false
    const persisted = this.store.clearRelayConfig()
    this.emitStatus()
    if (!persisted) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Disconnected relay, but failed to persist cleared settings to disk.',
        },
      }
    }
    return { ok: true, value: this.getStatus() }
  }

  setTerminalAccess(access: RemoteTerminalAccessMode): RpcResult<RemoteControlStatus> {
    const persisted = this.store.setTerminalAccess(access)
    this.rpcExecutor.notifyTerminalAccessChanged()
    if (this.store.getSnapshot().terminalAccess !== 'interactive') {
      this.rpcExecutor.releaseAllInteractiveControllers()
    }
    this.emitStatus()
    return persisted
      ? { ok: true, value: this.getStatus() }
      : {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Failed to save remote terminal access.' },
        }
  }

  setHostEnabled(enabled: boolean): RpcResult<RemoteControlStatus> {
    if (enabled) {
      this.store.ensureSecretsUnlocked()
    }
    const snap = this.store.getSnapshot()
    if (enabled && !snap.relayUrl) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Configure your relay server first.' },
      }
    }
    this.relayErrorCode = undefined
    this.haltReconnect = false
    if (!enabled) {
      this.cancelPairingInternal(false)
      this.disconnectHostRelay(true)
    }
    const persisted = this.store.setHostEnabled(enabled)
    if (!persisted) {
      this.emitStatus()
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: enabled
            ? 'Failed to save Host enable state to disk.'
            : 'Disabled Host for this session, but failed to persist state to disk.',
        },
      }
    }
    if (enabled) {
      this.connectHostRelay()
    }
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  async startPairing(): Promise<RpcResult<RemoteControlStatus>> {
    const snap = this.store.getSnapshot()
    if (!snap.relayUrl || !snap.hostEnabled) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Enable remote connections on this computer before generating a pairing code.',
        },
      }
    }
    if (snap.authorizedClients.length >= REMOTE_MAX_PAIRED_DEVICES) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: `Maximum of ${String(REMOTE_MAX_PAIRED_DEVICES)} paired devices reached. Remove an older device first.`,
        },
      }
    }
    const connected = await this.ensureHostRelayReady(RELAY_TEST_TIMEOUT_MS)
    if (!connected || !this.hostWs || this.hostWs.readyState !== WebSocket.OPEN) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Not connected to relay server. Check your relay configuration and try again.',
        },
      }
    }

    this.cancelPairingInternal(true)
    const generated = generatePairingCode()
    const expiresAtMs = Date.now() + REMOTE_PAIRING_TTL_MS
    const runtime: HostPairingRuntime = {
      pairId: generated.pairId,
      pairPin: generated.pairPin,
      code: generated.code,
      pairingSlotId: generated.pairingSlotId,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      step: 'waiting_hello',
      phase: 'waiting_client',
    }
    runtime.expiryTimer = setTimeout(() => {
      if (this.activePairing === runtime && runtime.step !== 'terminal') {
        this.terminatePairing(runtime, 'expired', 'expired')
        this.sendHostWs({ type: 'relay.pair_close', pairingSlotId: runtime.pairingSlotId })
        this.emitStatus()
      }
    }, REMOTE_PAIRING_TTL_MS)
    runtime.expiryTimer.unref()

    this.activePairing = runtime
    this.sendHostWs({
      type: 'relay.pair_open',
      pairingSlotId: runtime.pairingSlotId,
      ttlMs: REMOTE_PAIRING_TTL_MS,
    })
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  cancelPairing(): RpcResult<RemoteControlStatus> {
    this.cancelPairingInternal(true)
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  confirmPairingSas(chosenSas: string): RpcResult<RemoteControlStatus> {
    const pairing = this.activePairing
    if (
      !pairing ||
      pairing.step !== 'verify_sas' ||
      pairing.phase !== 'verify_sas' ||
      !pairing.pendingClient ||
      !pairing.expectedSas ||
      !pairing.transcriptHash ||
      !pairing.decisionKey
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'No active pairing verification is awaiting confirmation.',
        },
      }
    }

    if (Date.now() >= pairing.expiresAtMs) {
      this.terminatePairing(pairing, 'expired', 'expired')
      this.sendHostWs({ type: 'relay.pair_close', pairingSlotId: pairing.pairingSlotId })
      this.emitStatus()
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Pairing code expired before confirmation.' },
      }
    }

    const snap = this.store.getSnapshot()
    const pendingClient = pairing.pendingClient
    const transcriptHash = pairing.transcriptHash
    const decisionKey = pairing.decisionKey
    const clientTempId = pairing.clientTempId
    const pairingSlotId = pairing.pairingSlotId
    const approved = chosenSas === pairing.expectedSas

    const sendDecision = (isApproved: boolean, reason?: string): void => {
      if (!clientTempId) return
      const hostSignature = signPairDecision(
        snap.identity.ed25519PrivateKeyDer,
        transcriptHash,
        isApproved,
      )
      const decisionMac = computePairDecisionMac(decisionKey, transcriptHash, isApproved)
      this.sendHostWs({
        type: 'relay.pair_relay',
        pairingSlotId,
        clientTempId,
        payload: JSON.stringify({
          kind: 'pair.decision',
          version: REMOTE_PROTOCOL_VERSION,
          approved: isApproved,
          ...(isApproved ? {} : { reason: reason ?? 'Security code mismatch.' }),
          hostSignature,
          decisionMac,
        }),
      })
    }

    if (approved) {
      // Commit durable authorization to disk BEFORE sending approval to the remote client.
      const saved = this.store.upsertAuthorizedClient({
        deviceId: pendingClient.deviceId,
        name: pendingClient.name,
        platform: pendingClient.platform,
        ed25519PublicKey: pendingClient.ed25519PublicKey,
        x25519PublicKey: pendingClient.x25519PublicKey,
        pairedAt: new Date().toISOString(),
      })
      if (!saved.ok) {
        sendDecision(false, 'Host could not persist authorization.')
        this.sendHostWs({ type: 'relay.pair_close', pairingSlotId })
        this.terminatePairing(
          pairing,
          'failed',
          saved.reason === 'device_limit' ? 'device_limit' : 'rejected',
        )
        this.emitStatus()
        return {
          ok: false,
          error: {
            code: saved.reason === 'device_limit' ? 'VALIDATION' : 'RUNTIME_UNAVAILABLE',
            message:
              saved.reason === 'device_limit'
                ? `Maximum of ${String(REMOTE_MAX_PAIRED_DEVICES)} paired devices reached.`
                : 'Failed to persist device authorization to disk.',
          },
        }
      }
      sendDecision(true)
      this.sendHostWs({ type: 'relay.pair_close', pairingSlotId })
      this.terminatePairing(pairing, 'completed')
    } else {
      // Single wrong selection immediately burns the pairing slot and clears all handshake material.
      sendDecision(false, 'Security code mismatch.')
      this.sendHostWs({ type: 'relay.pair_close', pairingSlotId })
      this.terminatePairing(pairing, 'failed', 'mismatch')
    }

    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  disconnectClient(deviceId: string): RpcResult<RemoteControlStatus> {
    for (const [peerId, peer] of Array.from(this.peers)) {
      if (peer.clientId === deviceId) {
        this.sendHostWs({ type: 'relay.disconnect_peer', peerId, reason: 'explicit' })
        this.teardownPeer(peerId)
      }
    }
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  revokeClient(deviceId: string): RpcResult<RemoteControlStatus> {
    this.disconnectClient(deviceId)
    const outcome = this.store.removeAuthorizedClient(deviceId)
    this.emitStatus()
    if (!outcome.persisted) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message:
            'Disconnected device for this session, but failed to persist revocation to disk. Retry revoking.',
        },
      }
    }
    return { ok: true, value: this.getStatus() }
  }

  /**
   * Client-side single-code Pact v1 SPAKE2-style (P-256) PAKE pairing flow (`XXXX-NNNNNN`):
   * performs mutual PIN-authenticated key exchange with key confirmation (zero offline PIN oracle
   * and zero rogue-Relay Host spoofing), displays the bound 6-digit SAS code for Host 3-choice
   * confirmation, verifies Host's signed + MAC-authenticated `pair.decision`, and persists Host.
   */
  pairWithHost(rawCode: string): RpcResult<RemoteControlStatus> {
    const unlocked = this.store.ensureSecretsUnlocked()
    const snap = this.store.getSnapshot()
    if (!snap.relayUrl || !snap.relayOrigin) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Configure your relay server first.' },
      }
    }
    if (!unlocked) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Remote credentials could not be unlocked.',
        },
      }
    }
    const parsedCode = parsePairingCode(rawCode)
    if (!parsedCode) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Enter a valid pairing code in XXXX-NNNNNN format.',
        },
      }
    }
    if (snap.addedHosts.length >= REMOTE_MAX_PAIRED_DEVICES) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: `Maximum of ${String(REMOTE_MAX_PAIRED_DEVICES)} remote devices reached.`,
        },
      }
    }

    this.cancelClientPairingInternal()
    this.clientPairing = { phase: 'connecting' }
    this.emitStatus()

    const pairingRevision = this.configRevision
    const pairingSlotId = derivePairingSlotId(parsedCode.pairId)
    const clientNonce = randomNonce32()

    let negotiatedOrigin = snap.relayOrigin
    let spakeClient: Spake2ClientSession | undefined
    let expectedHostInfo:
      | {
          readonly hostId: string
          readonly name: string
          readonly platform: 'darwin' | 'win32' | 'linux'
          readonly ed25519PublicKey: string
          readonly x25519PublicKey: string
          readonly transcriptHash: Buffer
          readonly decisionKey: Buffer
        }
      | undefined

    const ws = openRelayWebSocket(snap.relayUrl, snap.relayToken)
    this.clientPairingWs = ws

    const failClientPairing = (code: RemotePairingFailureCode): void => {
      if (this.clientPairingWs !== ws) return
      this.clientPairingWs = undefined
      this.clientPairing = { phase: 'failed', failureCode: code }
      try {
        ws.close()
      } catch {
        // ignore
      }
      this.emitStatus()
    }

    const timeout = setTimeout(() => {
      failClientPairing('timeout')
    }, REMOTE_PAIRING_TTL_MS)
    timeout.unref()

    ws.addEventListener('error', () => {
      clearTimeout(timeout)
      failClientPairing('connection_failed')
    })

    ws.addEventListener('close', () => {
      clearTimeout(timeout)
      if (
        this.clientPairingWs === ws &&
        this.clientPairing &&
        this.clientPairing.phase !== 'completed' &&
        this.clientPairing.phase !== 'failed' &&
        this.clientPairing.phase !== 'cancelled'
      ) {
        failClientPairing('relay_disconnected')
      }
    })

    ws.addEventListener('message', (event) => {
      if (this.clientPairingWs !== ws || this.disposed || this.configRevision !== pairingRevision) {
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(String(event.data))
      } catch {
        failClientPairing('protocol_error')
        return
      }
      const checked = remoteRelayServerMessageSchema.safeParse(raw)
      if (!checked.success) return failClientPairing('protocol_error')
      const msg = checked.data

      if (msg.type === 'relay.challenge') {
        const expectedOrigin = snap.relayOrigin
        if (expectedOrigin && msg.relayOrigin !== expectedOrigin) {
          clearTimeout(timeout)
          failClientPairing('protocol_error')
          return
        }
        negotiatedOrigin = msg.relayOrigin
        try {
          spakeClient = createSpake2ClientShare(parsedCode.pairPin, negotiatedOrigin, pairingSlotId)
        } catch {
          clearTimeout(timeout)
          failClientPairing('protocol_error')
          return
        }
        ws.send(
          JSON.stringify({
            type: 'relay.pair_join',
            pairingSlotId,
            payload: JSON.stringify({
              kind: 'pair.client_hello',
              version: REMOTE_PROTOCOL_VERSION,
              clientDeviceId: snap.identity.deviceId,
              clientName: snap.hostDeviceName,
              clientPlatform: snap.hostPlatform,
              clientEd25519PublicKey: snap.identity.ed25519PublicKey,
              clientX25519PublicKey: snap.identity.x25519PublicKey,
              clientSpake2Share: spakeClient.shareBase64Url,
              clientNonce,
            }),
          }),
        )
        return
      }

      if (msg.type === 'relay.error') {
        clearTimeout(timeout)
        const mapped: RemotePairingFailureCode =
          msg.code === 'PAIR_SLOT_NOT_FOUND'
            ? 'expired'
            : msg.code === 'UNAUTHORIZED'
              ? 'connection_failed'
              : 'rejected'
        failClientPairing(mapped)
        return
      }

      if (msg.type !== 'relay.pair_relay' || msg.pairingSlotId !== pairingSlotId) return
      let innerRaw: unknown
      try {
        innerRaw = JSON.parse(msg.payload)
      } catch {
        failClientPairing('protocol_error')
        return
      }
      const inner = remotePairHandshakeMessageSchema.safeParse(innerRaw)
      if (!inner.success) {
        failClientPairing('protocol_error')
        return
      }

      if (inner.data.kind === 'pair.host_hello' && spakeClient && !expectedHostInfo) {
        const hostHello = inner.data
        if (hostHello.hostDeviceId === snap.identity.deviceId) {
          failClientPairing('self_pairing')
          return
        }
        if (deriveDeviceId(hostHello.hostEd25519PublicKey) !== hostHello.hostDeviceId) {
          failClientPairing('signature_failed')
          return
        }
        let exchanged: { readonly sharedPointBytes: Buffer; readonly passwordScalarBytes: Buffer }
        try {
          exchanged = completeSpake2Client(spakeClient, hostHello.hostSpake2Share)
        } catch {
          failClientPairing('protocol_error')
          return
        }
        const transcriptHash = computePairingTranscriptHash({
          version: REMOTE_PROTOCOL_VERSION,
          relayOrigin: negotiatedOrigin,
          pairingSlotId,
          hostDeviceId: hostHello.hostDeviceId,
          hostName: hostHello.hostName,
          hostPlatform: hostHello.hostPlatform,
          hostEd25519PublicKey: hostHello.hostEd25519PublicKey,
          hostX25519PublicKey: hostHello.hostX25519PublicKey,
          hostSpake2Share: hostHello.hostSpake2Share,
          hostNonce: hostHello.hostNonce,
          clientDeviceId: snap.identity.deviceId,
          clientName: snap.hostDeviceName,
          clientPlatform: snap.hostPlatform,
          clientEd25519PublicKey: snap.identity.ed25519PublicKey,
          clientX25519PublicKey: snap.identity.x25519PublicKey,
          clientSpake2Share: spakeClient.shareBase64Url,
          clientNonce,
          sharedPointBytes: exchanged.sharedPointBytes,
          passwordScalarBytes: exchanged.passwordScalarBytes,
        })
        const spakeKeys = deriveSpake2Keys(transcriptHash, exchanged.sharedPointBytes)
        // Mutual PAKE key confirmation: rejects any peer/Relay that does not hold the exact pairing PIN.
        if (
          !verifySpake2Confirmation(spakeKeys.confirmKeyHost, transcriptHash, hostHello.hostConfirm)
        ) {
          failClientPairing('invalid_code')
          return
        }
        if (
          !verifyTranscriptSignature(
            hostHello.hostEd25519PublicKey,
            'pact-pair-host-v1',
            transcriptHash,
            hostHello.hostSignature,
          )
        ) {
          failClientPairing('signature_failed')
          return
        }
        const sasCode = deriveBoundSasCode(spakeKeys.sasKey, transcriptHash)
        expectedHostInfo = {
          hostId: hostHello.hostDeviceId,
          name: hostHello.hostName,
          platform: hostHello.hostPlatform,
          ed25519PublicKey: hostHello.hostEd25519PublicKey,
          x25519PublicKey: hostHello.hostX25519PublicKey,
          transcriptHash,
          decisionKey: spakeKeys.decisionKey,
        }
        const clientConfirm = computeSpake2Confirmation(spakeKeys.confirmKeyClient, transcriptHash)
        const clientSignature = signTranscript(
          snap.identity.ed25519PrivateKeyDer,
          'pact-pair-client-v1',
          transcriptHash,
        )
        ws.send(
          JSON.stringify({
            type: 'relay.pair_relay',
            pairingSlotId,
            payload: JSON.stringify({
              kind: 'pair.client_auth',
              version: REMOTE_PROTOCOL_VERSION,
              clientSignature,
              clientConfirm,
            }),
          }),
        )
        this.clientPairing = {
          phase: 'verify_sas',
          hostDeviceId: hostHello.hostDeviceId,
          hostName: hostHello.hostName,
          hostPlatform: hostHello.hostPlatform,
          sasCode,
        }
        this.emitStatus()
        return
      }

      if (inner.data.kind === 'pair.decision' && expectedHostInfo) {
        clearTimeout(timeout)
        const decision = inner.data
        const validMac = verifyPairDecisionMac(
          expectedHostInfo.decisionKey,
          expectedHostInfo.transcriptHash,
          decision.approved,
          decision.decisionMac,
        )
        const validSig = verifyPairDecision(
          expectedHostInfo.ed25519PublicKey,
          expectedHostInfo.transcriptHash,
          decision.approved,
          decision.hostSignature,
        )
        if (!validMac || !validSig) {
          failClientPairing('signature_failed')
          return
        }
        if (!decision.approved) {
          failClientPairing('mismatch')
          return
        }
        if (this.disposed || this.configRevision !== pairingRevision) {
          failClientPairing('relay_disconnected')
          return
        }
        const saved = this.store.upsertAddedHost({
          hostId: expectedHostInfo.hostId,
          name: expectedHostInfo.name,
          platform: expectedHostInfo.platform,
          ed25519PublicKey: expectedHostInfo.ed25519PublicKey,
          x25519PublicKey: expectedHostInfo.x25519PublicKey,
          pairedAt: new Date().toISOString(),
        })
        if (!saved.ok) {
          failClientPairing(saved.reason === 'device_limit' ? 'device_limit' : 'rejected')
          return
        }
        this.clientPairingWs = undefined
        this.clientPairing = {
          phase: 'completed',
          hostDeviceId: expectedHostInfo.hostId,
          hostName: expectedHostInfo.name,
          hostPlatform: expectedHostInfo.platform,
        }
        try {
          ws.close()
        } catch {
          // ignore
        }
        this.emitStatus()
      }
    })

    return { ok: true, value: this.getStatus() }
  }

  cancelClientPairing(): RpcResult<RemoteControlStatus> {
    this.cancelClientPairingInternal()
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  async disconnectHost(hostId: string): Promise<RpcResult<RemoteControlStatus>> {
    if (this.onHostDisconnectRequested) {
      this.onHostDisconnectRequested(hostId)
    } else if (
      this.activeHostContext.kind === 'remote' &&
      this.activeHostContext.hostId === hostId
    ) {
      await this.onActiveHostChangeRequested?.(null)
    }
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  async removeHost(hostId: string): Promise<RpcResult<RemoteControlStatus>> {
    if (this.onHostDisconnectRequested) {
      this.onHostDisconnectRequested(hostId)
    } else if (
      this.activeHostContext.kind === 'remote' &&
      this.activeHostContext.hostId === hostId
    ) {
      await this.onActiveHostChangeRequested?.(null)
    }
    const outcome = this.store.removeAddedHost(hostId)
    this.emitStatus()
    if (!outcome.persisted) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Disconnected remote host, but failed to persist removal to disk.',
        },
      }
    }
    return { ok: true, value: this.getStatus() }
  }

  async activateHost(hostId: string | null): Promise<RpcResult<RemoteControlStatus>> {
    const outcome = await this.onActiveHostChangeRequested?.(hostId)
    this.emitStatus()
    if (outcome === false) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Host switch was superseded or host is unavailable.' },
      }
    }
    return { ok: true, value: this.getStatus() }
  }

  setSidebarPeerOrder(order: readonly string[]): RpcResult<RemoteControlStatus> {
    const persisted = this.store.setSidebarPeerOrder(order)
    this.emitStatus()
    if (!persisted) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Failed to save sidebar order to disk.' },
      }
    }
    return { ok: true, value: this.getStatus() }
  }

  dispose(): void {
    this.disposed = true
    this.configRevision += 1
    this.unsubscribeConversation?.()
    this.unsubscribeConversation = undefined
    this.unsubscribeCatalogPush?.()
    this.unsubscribeCatalogPush = undefined
    this.unsubscribeRuntimePrepInvalidated?.()
    this.unsubscribeRuntimePrepInvalidated = undefined
    this.cancelPairingInternal(false)
    this.cancelClientPairingInternal()
    this.disconnectHostRelay(true)
    this.rpcExecutor.dispose()
    this.releasePowerSave()
    this.listeners.clear()
  }

  // ── Internal Relay Host Connection & Protocol ───────────────────────────────

  private async probeRelayConnection(
    relayUrl: string,
    relayToken: string | undefined,
    expectedOrigin: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    return new Promise((resolveProbe) => {
      let settled = false
      let ws: WebSocket
      try {
        ws = openRelayWebSocket(relayUrl, relayToken)
      } catch {
        resolveProbe({ ok: false, message: 'Failed to open WebSocket connection to relay.' })
        return
      }
      const finish = (
        result: { readonly ok: true } | { readonly ok: false; readonly message: string },
      ): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {
          // ignore
        }
        resolveProbe(result)
      }
      const timer = setTimeout(() => {
        finish({
          ok: false,
          message: 'Timed out connecting to relay server. Check URL, TLS certificate, and token.',
        })
      }, RELAY_TEST_TIMEOUT_MS)
      timer.unref()

      ws.addEventListener('error', () => {
        finish({
          ok: false,
          message: 'Could not reach relay server. Check URL and access token.',
        })
      })
      ws.addEventListener('close', (ev) => {
        if (!settled) {
          finish({
            ok: false,
            message:
              ev.code === 4029
                ? 'Relay server reached its monthly bandwidth limit.'
                : 'Relay server closed the connection during verification.',
          })
        }
      })
      ws.addEventListener('message', (ev) => {
        try {
          const raw: unknown = JSON.parse(String(ev.data))
          if (remoteVersionMismatch(raw))
            return finish({ ok: false, message: 'Incompatible Pact protocol version.' })
          const parsed = remoteRelayServerMessageSchema.safeParse(raw)
          if (parsed.success && parsed.data.type === 'relay.challenge') {
            if (parsed.data.relayOrigin !== expectedOrigin) {
              finish({
                ok: false,
                message: 'Relay server reported a mismatched origin. Check RELAY_ORIGIN and URL.',
              })
              return
            }
            finish({ ok: true })
          }
        } catch {
          finish({ ok: false, message: 'Relay server returned an invalid handshake response.' })
        }
      })
    })
  }

  private ensureHostRelayReady(timeoutMs: number): Promise<boolean> {
    if (this.relayConnected && this.hostWs && this.hostWs.readyState === WebSocket.OPEN) {
      return Promise.resolve(true)
    }
    this.connectHostRelay()
    return new Promise((resolveReady) => {
      const timer = setTimeout(() => {
        unsub()
        resolveReady(this.relayConnected)
      }, timeoutMs)
      timer.unref()
      const unsub = this.subscribe((status) => {
        if (status.relayConnected) {
          clearTimeout(timer)
          unsub()
          resolveReady(true)
        }
      })
    })
  }

  private connectHostRelay(): void {
    if (this.disposed) return
    const unlocked = this.store.ensureSecretsUnlocked()
    const snap = this.store.getSnapshot()
    if (!snap.relayUrl || !snap.hostEnabled) return
    if (!unlocked) {
      this.relayConnected = false
      this.relayErrorCode = 'unauthorized'
      this.haltReconnect = true
      this.emitStatus()
      return
    }
    if (
      this.hostWs &&
      (this.hostWs.readyState === WebSocket.OPEN || this.hostWs.readyState === WebSocket.CONNECTING)
    ) {
      return
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }

    let ws: WebSocket
    try {
      ws = openRelayWebSocket(snap.relayUrl, snap.relayToken)
    } catch {
      this.scheduleHostReconnect()
      return
    }
    this.hostWs = ws
    this.roomRateLimiter.reset()

    ws.addEventListener('message', (event) => {
      if (this.hostWs !== ws) return
      this.handleHostRelayMessage(String(event.data))
    })

    ws.addEventListener('close', (event) => {
      if (this.hostWs !== ws) return
      this.hostWs = undefined
      this.relayConnected = false
      if (event.code === 4029 || event.code === 4002) {
        this.relayErrorCode = event.code === 4029 ? 'monthly_limit' : 'connection_failed'
        this.haltReconnect = true
      }
      this.invalidateActivePairingOnDisconnect('relay_disconnected')
      this.teardownAllPeers()
      this.emitStatus()
      if (
        !this.disposed &&
        !this.haltReconnect &&
        this.store.getSnapshot().hostEnabled &&
        this.store.getSnapshot().relayUrl
      ) {
        this.scheduleHostReconnect()
      }
    })

    ws.addEventListener('error', () => {
      // Close event handles cleanup & backoff reconnect
    })
  }

  private scheduleHostReconnect(): void {
    if (this.disposed || this.reconnectTimer) return
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** Math.min(this.reconnectAttempt, 5),
    )
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connectHostRelay()
    }, delay)
    this.reconnectTimer.unref()
  }

  private disconnectHostRelay(teardownPeers: boolean): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.reconnectAttempt = 0
    const ws = this.hostWs
    this.hostWs = undefined
    this.relayConnected = false
    if (ws) {
      try {
        ws.close(1000, 'Host disabled')
      } catch {
        // ignore
      }
    }
    if (teardownPeers) {
      this.teardownAllPeers()
    }
  }

  private sendHostWs(payload: Record<string, unknown>): boolean {
    if (!this.hostWs || this.hostWs.readyState !== WebSocket.OPEN) return false
    try {
      this.hostWs.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  private handleHostRelayMessage(text: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return
    }
    const checked = remoteRelayServerMessageSchema.safeParse(raw)
    if (!checked.success) {
      if (remoteVersionMismatch(raw)) {
        this.haltReconnect = true
        this.relayErrorCode = 'connection_failed'
        this.hostWs?.close(4002, 'Incompatible Pact protocol version')
      }
      return
    }
    const msg = checked.data

    if (msg.type === 'relay.challenge') {
      const snap = this.store.getSnapshot()
      const expectedOrigin = snap.relayOrigin
      if (expectedOrigin && msg.relayOrigin !== expectedOrigin) {
        this.relayErrorCode = 'unauthorized'
        this.haltReconnect = true
        this.emitStatus()
        this.hostWs?.close()
        return
      }
      this.hostRelayOrigin = msg.relayOrigin
      const timestampMs = Date.now()
      const signature = signRelayHostAuth(snap.identity.ed25519PrivateKeyDer, {
        relayOrigin: msg.relayOrigin,
        timestampMs,
        challenge: msg.challenge,
      })
      this.sendHostWs({
        type: 'relay.host_register',
        version: REMOTE_PROTOCOL_VERSION,
        hostId: snap.identity.deviceId,
        ed25519PublicKey: snap.identity.ed25519PublicKey,
        timestampMs,
        signature,
      })
      return
    }

    if (msg.type === 'relay.host_registered') {
      this.relayConnected = true
      this.relayErrorCode = undefined
      this.haltReconnect = false
      this.reconnectAttempt = 0
      this.emitStatus()
      return
    }

    if (msg.type === 'relay.error') {
      if (msg.code === 'HOST_NOT_ALLOWED') {
        this.relayErrorCode = 'host_not_allowed'
        this.haltReconnect = true
        this.invalidateActivePairingOnDisconnect('rejected')
        this.emitStatus()
        return
      }
      if (msg.code === 'UNAUTHORIZED') {
        this.relayErrorCode = 'unauthorized'
        this.haltReconnect = true
        this.invalidateActivePairingOnDisconnect('connection_failed')
        this.emitStatus()
        return
      }
      if (msg.code === 'MONTHLY_LIMIT_EXCEEDED') {
        this.relayErrorCode = 'monthly_limit'
        this.haltReconnect = true
        this.invalidateActivePairingOnDisconnect('relay_disconnected')
        this.emitStatus()
        return
      }
      if (
        this.activePairing &&
        this.activePairing.phase !== 'completed' &&
        (msg.code.startsWith('PAIR_') || msg.code === 'QUOTA_EXCEEDED')
      ) {
        this.failActivePairing('rejected')
      }
      return
    }

    if (msg.type === 'relay.pair_relay') {
      this.handleHostPairingRelay(msg.pairingSlotId, msg.clientTempId, msg.payload)
      return
    }

    if (msg.type === 'relay.client_connected') {
      this.handleIncomingClientConnect(msg.peerId, msg.clientId, msg.payload)
      return
    }

    if (msg.type === 'relay.frame') {
      this.roomRateLimiter.recordInbound(
        Buffer.byteLength(text, 'utf8') + RELAY_WS_MASKED_FRAME_HEADER_BYTES,
      )
      this.handleIncomingClientFrame(msg.peerId, msg.payload)
      return
    }

    if (msg.type === 'relay.peer_disconnected') {
      if (this.peers.has(msg.peerId)) {
        this.teardownPeer(msg.peerId)
        this.emitStatus()
      } else if (
        this.activePairing &&
        (msg.peerId === this.activePairing.clientTempId ||
          msg.peerId === this.activePairing.pairingSlotId) &&
        this.activePairing.step !== 'terminal'
      ) {
        this.terminatePairing(
          this.activePairing,
          msg.reason === 'pairing_slot_expired' ? 'expired' : 'failed',
          msg.reason === 'pairing_slot_expired' ? 'expired' : 'relay_disconnected',
        )
        this.emitStatus()
      }
    }
  }

  private terminatePairing(
    pairing: HostPairingRuntime,
    phase: 'completed' | 'failed' | 'expired' | 'cancelled',
    failureCode?: RemotePairingFailureCode,
  ): void {
    if (pairing.expiryTimer) {
      clearTimeout(pairing.expiryTimer)
      pairing.expiryTimer = undefined
    }
    pairing.step = 'terminal'
    pairing.phase = phase
    pairing.failureCode = failureCode
    pairing.clientTempId = undefined
    pairing.transcriptHash = undefined
    pairing.confirmKeyClient = undefined
    pairing.decisionKey = undefined
    pairing.expectedSas = undefined
    if (phase !== 'completed') {
      pairing.pendingClient = undefined
    }
  }

  private invalidateActivePairingOnDisconnect(code: RemotePairingFailureCode): void {
    const pairing = this.activePairing
    if (!pairing || pairing.step === 'terminal') {
      return
    }
    this.terminatePairing(pairing, 'failed', code)
  }

  private handleHostPairingRelay(
    pairingSlotId: string,
    clientTempId: string,
    payloadText: string,
  ): void {
    const pairing = this.activePairing
    if (!pairing || pairing.pairingSlotId !== pairingSlotId || pairing.step === 'terminal') return
    if (Date.now() >= pairing.expiresAtMs) {
      this.terminatePairing(pairing, 'expired', 'expired')
      this.sendHostWs({ type: 'relay.pair_close', pairingSlotId: pairing.pairingSlotId })
      this.emitStatus()
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(payloadText)
    } catch {
      return
    }
    const parsed = remotePairHandshakeMessageSchema.safeParse(raw)
    if (!parsed.success) return this.failActivePairing('protocol_error')

    const snap = this.store.getSnapshot()
    const relayOrigin = this.hostRelayOrigin ?? snap.relayOrigin ?? ''

    if (parsed.data.kind === 'pair.client_hello' && pairing.step === 'waiting_hello') {
      const hello = parsed.data
      if (hello.clientDeviceId === snap.identity.deviceId) {
        this.failActivePairing('self_pairing')
        return
      }
      if (deriveDeviceId(hello.clientEd25519PublicKey) !== hello.clientDeviceId) {
        this.failActivePairing('signature_failed')
        return
      }
      let spakeHost: ReturnType<typeof completeSpake2Host>
      try {
        spakeHost = completeSpake2Host({
          pairPin: pairing.pairPin,
          relayOrigin,
          pairingSlotId,
          clientShareBase64Url: hello.clientSpake2Share,
        })
      } catch {
        this.failActivePairing('protocol_error')
        return
      }
      const hostNonce = randomNonce32()
      const transcriptHash = computePairingTranscriptHash({
        version: REMOTE_PROTOCOL_VERSION,
        relayOrigin,
        pairingSlotId,
        hostDeviceId: snap.identity.deviceId,
        hostName: snap.hostDeviceName,
        hostPlatform: snap.hostPlatform,
        hostEd25519PublicKey: snap.identity.ed25519PublicKey,
        hostX25519PublicKey: snap.identity.x25519PublicKey,
        hostSpake2Share: spakeHost.shareBase64Url,
        hostNonce,
        clientDeviceId: hello.clientDeviceId,
        clientName: hello.clientName,
        clientPlatform: hello.clientPlatform,
        clientEd25519PublicKey: hello.clientEd25519PublicKey,
        clientX25519PublicKey: hello.clientX25519PublicKey,
        clientSpake2Share: hello.clientSpake2Share,
        clientNonce: hello.clientNonce,
        sharedPointBytes: spakeHost.sharedPointBytes,
        passwordScalarBytes: spakeHost.passwordScalarBytes,
      })
      const spakeKeys = deriveSpake2Keys(transcriptHash, spakeHost.sharedPointBytes)
      const hostConfirm = computeSpake2Confirmation(spakeKeys.confirmKeyHost, transcriptHash)
      const hostSignature = signTranscript(
        snap.identity.ed25519PrivateKeyDer,
        'pact-pair-host-v1',
        transcriptHash,
      )
      const expectedSas = deriveBoundSasCode(spakeKeys.sasKey, transcriptHash)
      pairing.step = 'waiting_auth'
      pairing.clientTempId = clientTempId
      pairing.transcriptHash = transcriptHash
      pairing.confirmKeyClient = spakeKeys.confirmKeyClient
      pairing.decisionKey = spakeKeys.decisionKey
      pairing.expectedSas = expectedSas
      pairing.pendingClient = {
        deviceId: hello.clientDeviceId,
        name: hello.clientName,
        platform: hello.clientPlatform,
        ed25519PublicKey: hello.clientEd25519PublicKey,
        x25519PublicKey: hello.clientX25519PublicKey,
        sasChoices: buildSasThreeChoices(expectedSas),
      }
      this.sendHostWs({
        type: 'relay.pair_relay',
        pairingSlotId,
        clientTempId,
        payload: JSON.stringify({
          kind: 'pair.host_hello',
          version: REMOTE_PROTOCOL_VERSION,
          hostDeviceId: snap.identity.deviceId,
          hostName: snap.hostDeviceName,
          hostPlatform: snap.hostPlatform,
          hostEd25519PublicKey: snap.identity.ed25519PublicKey,
          hostX25519PublicKey: snap.identity.x25519PublicKey,
          hostSpake2Share: spakeHost.shareBase64Url,
          hostNonce,
          hostSignature,
          hostConfirm,
        }),
      })
      return
    }

    if (
      parsed.data.kind === 'pair.client_auth' &&
      pairing.step === 'waiting_auth' &&
      pairing.clientTempId === clientTempId &&
      pairing.pendingClient &&
      pairing.transcriptHash &&
      pairing.confirmKeyClient
    ) {
      const validPinConfirm = verifySpake2Confirmation(
        pairing.confirmKeyClient,
        pairing.transcriptHash,
        parsed.data.clientConfirm,
      )
      if (!validPinConfirm) {
        this.failActivePairing('invalid_code')
        return
      }
      const validClientSig = verifyTranscriptSignature(
        pairing.pendingClient.ed25519PublicKey,
        'pact-pair-client-v1',
        pairing.transcriptHash,
        parsed.data.clientSignature,
      )
      if (!validClientSig) {
        this.failActivePairing('signature_failed')
        return
      }
      pairing.step = 'verify_sas'
      pairing.phase = 'verify_sas'
      this.emitStatus()
    }
  }

  private failActivePairing(code: RemotePairingFailureCode): void {
    const pairing = this.activePairing
    if (!pairing || pairing.step === 'terminal') return
    this.sendHostWs({ type: 'relay.pair_close', pairingSlotId: pairing.pairingSlotId })
    this.terminatePairing(pairing, 'failed', code)
    this.emitStatus()
  }

  private cancelPairingInternal(notifyRelay: boolean): void {
    const pairing = this.activePairing
    if (!pairing) return
    if (pairing.expiryTimer) {
      clearTimeout(pairing.expiryTimer)
      pairing.expiryTimer = undefined
    }
    if (notifyRelay) {
      this.sendHostWs({ type: 'relay.pair_close', pairingSlotId: pairing.pairingSlotId })
    }
    this.activePairing = undefined
  }

  private cancelClientPairingInternal(): void {
    const ws = this.clientPairingWs
    this.clientPairingWs = undefined
    this.clientPairing = undefined
    if (ws) {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  }

  private handleIncomingClientConnect(peerId: string, clientId: string, payloadText: string): void {
    const snap = this.store.getSnapshot()
    const authorized = snap.authorizedClients.find((c) => c.deviceId === clientId)
    if (!authorized) {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId })
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(payloadText)
    } catch {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId })
      return
    }
    const parsed = remoteSessionHandshakeMessageSchema.safeParse(raw)
    if (!parsed.success || parsed.data.kind !== 'session.client_hello') {
      this.sendHostWs({
        type: 'relay.disconnect_peer',
        peerId,
        reason: remoteVersionMismatch(raw) ? 'incompatible_version' : 'protocol',
      })
      return
    }
    const hello = parsed.data
    if (hello.hostId !== snap.identity.deviceId || hello.clientId !== clientId) {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId })
      return
    }
    const relayOrigin = this.hostRelayOrigin ?? snap.relayOrigin ?? ''
    if (
      !verifySessionClientHello({
        relayOrigin,
        hostId: snap.identity.deviceId,
        clientId,
        clientEd25519PublicKey: authorized.ed25519PublicKey,
        clientEphemeralPublicKey: hello.clientEphemeralPublicKey,
        clientNonce: hello.clientNonce,
        timestampMs: hello.timestampMs,
        signature: hello.clientSignature,
      })
    ) {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId })
      return
    }
    if (!this.recordUniqueClientHello(clientId, hello.clientNonce)) {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId })
      return
    }

    const hostEph = createEphemeralX25519KeyPair()
    let sharedSecret: Buffer
    try {
      sharedSecret = computeX25519SharedSecret(
        hostEph.privateKeyDer,
        hello.clientEphemeralPublicKey,
      )
    } catch {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId })
      return
    }

    const hostNonce = randomNonce32()
    const hostTimestampMs = Date.now()
    const transcriptHash = computeSessionTranscriptHash({
      relayOrigin,
      hostId: snap.identity.deviceId,
      clientId,
      hostEphemeralPublicKey: hostEph.publicKey,
      clientEphemeralPublicKey: hello.clientEphemeralPublicKey,
      hostNonce,
      clientNonce: hello.clientNonce,
      clientTimestampMs: hello.timestampMs,
      hostTimestampMs,
    })
    const hostSignature = signTranscript(
      snap.identity.ed25519PrivateKeyDer,
      'pact-session-host-v1',
      transcriptHash,
    )

    // Send plaintext session.host_hello wrapped in relay.frame (Client detects JSON before AEAD starts)
    this.sendHostWs({
      type: 'relay.frame',
      peerId,
      payload: JSON.stringify({
        kind: 'session.host_hello',
        version: REMOTE_PROTOCOL_VERSION,
        hostId: snap.identity.deviceId,
        clientId,
        hostEphemeralPublicKey: hostEph.publicKey,
        hostNonce,
        timestampMs: hostTimestampMs,
        hostSignature,
      }),
    })

    const keys = deriveSessionKeys(sharedSecret, transcriptHash)
    const connOwnerKey = randomUUID()
    const channel = new RemoteAeadChannel('host', keys)
    const peer: ActivePeerSession = {
      peerId,
      clientId,
      connOwnerKey,
      channel,
      frameWriter: new RemotePeerFrameWriter({
        channel,
        getBufferedBytes: () => this.hostWs?.bufferedAmount ?? 0,
        isOpen: () => this.hostWs?.readyState === WebSocket.OPEN,
        sendFrame: (payload) => this.sendHostWs({ type: 'relay.frame', peerId, payload }),
        roomRateLimiter: this.roomRateLimiter,
        onProtocolFailure: () => {
          this.sendHostWs({ type: 'relay.disconnect_peer', peerId, reason: 'protocol' })
          this.teardownPeer(peerId)
          this.emitStatus()
        },
      }),
      reassembler: new RemoteMessageReassembler(),
      quota: createRemoteConnectionQuotaState(connOwnerKey),
      coalescer: new RemotePatchCoalescer({
        getBufferedBytes: () => this.hostWs?.bufferedAmount ?? 0,
        onEmitMessage: (msg) => this.sendEncryptedToPeer(peerId, msg),
      }),
      fanoutWireSync: new RemoteWireFanoutSyncTracker(),
      interestedSessionIds: new Set<string>(),
      activeImagePrefetches: new Set<string>(),
      confirmed: false,
      inFlightRpcs: 0,
    }
    // Peer stays pending (no online status, no lastSeenAt write, no powerSaveBlocker) until it proves
    // possession of the fresh session key with a valid encrypted AEAD frame.
    peer.unconfirmedTimer = setTimeout(() => {
      if (this.peers.get(peerId) === peer && !peer.confirmed) {
        this.sendHostWs({ type: 'relay.disconnect_peer', peerId, reason: 'timeout' })
        this.teardownPeer(peerId)
      }
    }, UNCONFIRMED_PEER_TIMEOUT_MS)
    peer.unconfirmedTimer.unref()

    if (this.peers.has(peerId)) {
      this.teardownPeer(peerId)
    }
    this.peers.set(peerId, peer)
  }

  private handleIncomingClientFrame(peerId: string, base64Frame: string): void {
    const peer = this.peers.get(peerId)
    if (!peer) return
    let decrypted: { readonly plaintext: Buffer; readonly flags: number }
    try {
      decrypted = peer.channel.decryptFrame(Buffer.from(base64Frame, 'base64'))
    } catch {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId, reason: 'protocol' })
      this.teardownPeer(peerId)
      this.emitStatus()
      return
    }

    if (!peer.confirmed) {
      peer.confirmed = true
      if (peer.unconfirmedTimer) {
        clearTimeout(peer.unconfirmedTimer)
        peer.unconfirmedTimer = undefined
      }
      this.store.touchAuthorizedClient(peer.clientId, new Date().toISOString())
      this.updatePowerSaveState()
      this.emitStatus()
    }

    let logicalBytes: Buffer | undefined
    try {
      logicalBytes = peer.reassembler.admit(decrypted)
    } catch {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId, reason: 'protocol' })
      this.teardownPeer(peerId)
      this.emitStatus()
      return
    }
    if (!logicalBytes) return

    let rawMsg: unknown
    try {
      rawMsg = JSON.parse(logicalBytes.toString('utf8'))
    } catch {
      return
    }
    const parsed = remoteEncryptedAppMessageSchema.safeParse(rawMsg)
    if (!parsed.success) return

    const msg = parsed.data
    if (msg.kind === 'session.ping') {
      this.sendEncryptedToPeer(peerId, { kind: 'session.pong', sentAtMs: msg.sentAtMs })
      this.flushPendingReadinessInvalidation(peer)
      return
    }
    if (msg.kind === 'rpc.request') {
      this.flushPendingReadinessInvalidation(peer)
      void this.handleEncryptedRpcRequest(peer, msg.requestId, msg.method, msg.payload)
    }
  }

  private recordUniqueClientHello(clientId: string, clientNonce: string): boolean {
    const now = Date.now()
    for (const [key, expiresAt] of this.seenClientHellos) {
      if (expiresAt <= now) this.seenClientHellos.delete(key)
    }
    const replayKey = `${clientId}:${clientNonce}`
    if (this.seenClientHellos.has(replayKey)) return false
    // Never evict unexpired replay entries: fail closed if the replay window is saturated.
    if (this.seenClientHellos.size >= CLIENT_HELLO_REPLAY_MAX_ENTRIES) {
      return false
    }
    this.seenClientHellos.set(replayKey, now + CLIENT_HELLO_REPLAY_TTL_MS)
    return true
  }

  private async handleEncryptedRpcRequest(
    peer: ActivePeerSession,
    requestId: string,
    method: string,
    payload: Record<string, unknown> | undefined,
  ): Promise<void> {
    // Reject immediately if a preceding readiness flush or teardown already detached this peer
    // so a torn-down connection owner can never re-admit new RPCs or Usage/input resources.
    if (this.peers.get(peer.peerId) !== peer || !peer.confirmed) return
    if (peer.inFlightRpcs >= MAX_CONCURRENT_PEER_RPCS) {
      this.sendEncryptedToPeer(peer.peerId, {
        kind: 'rpc.response',
        requestId,
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Too many concurrent remote requests.',
        },
      })
      return
    }
    const { cancelKeyToAbort, responseCancelKey } = resolvePreviewCancelAction(method, payload)
    if (cancelKeyToAbort) peer.frameWriter.cancelQueued(cancelKeyToAbort)
    if (responseCancelKey) peer.frameWriter.registerCancellable(responseCancelKey)
    peer.inFlightRpcs += 1
    let result: RpcResult<unknown>
    try {
      result = await this.rpcExecutor.execute(method, payload, peer.quota)
    } finally {
      peer.inFlightRpcs -= 1
    }
    if (this.peers.get(peer.peerId) !== peer) return
    if (result.ok) {
      if (
        method === 'conversation.get.request' &&
        hasCompactedPreStartBatchesUnrepresentableInRemoteV1(result.value)
      ) {
        this.sendEncryptedToPeer(peer.peerId, {
          kind: 'rpc.response',
          requestId,
          ok: false,
          error: {
            code: 'CONFLICT',
            message:
              'This message page requires a newer Pact client to display all parallel delegations.',
          },
        })
        return
      }
      if (method === 'conversation.get.request') {
        const rawReqInput =
          payload && payload['input'] !== undefined && typeof payload['input'] === 'object'
            ? payload['input']
            : payload
        const isOlderHistoryPage = Boolean(
          rawReqInput &&
          typeof rawReqInput === 'object' &&
          (Reflect.get(rawReqInput, 'beforeSequence') !== undefined ||
            Reflect.get(rawReqInput, 'beforeDisplay') !== undefined),
        )
        peer.fanoutWireSync.recordMessagesPage(result.value, isOlderHistoryPage)
      }
      const responseValue = sanitizeRemoteRpcValueForRemoteWire(method, result.value, {
        fanoutWireSync: peer.fanoutWireSync,
      })
      this.sendEncryptedToPeer(
        peer.peerId,
        { kind: 'rpc.response', requestId, ok: true, value: responseValue },
        responseCancelKey,
      )
      if (method === 'conversation.image.read.request') {
        const rawImageInput =
          payload && payload['input'] !== undefined
            ? payload['input']
            : payload
              ? (() => {
                  const { ownerKey: _omitted, ...rest } = payload
                  return rest
                })()
              : undefined
        const reqInput = imageReadInputSchema.safeParse(rawImageInput)
        const firstPart = imageReadPartSchema.safeParse(result.value)
        if (
          reqInput.success &&
          firstPart.success &&
          reqInput.data.offset === 0 &&
          reqInput.data.variant === 'original' &&
          firstPart.data.hasMore &&
          firstPart.data.totalBytes <= REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES
        ) {
          void this.prefetchOriginalImageForPeer(peer, reqInput.data.sessionId, firstPart.data)
        }
      }
    } else {
      if (responseCancelKey) peer.frameWriter.finishCancellable(responseCancelKey)
      this.sendEncryptedToPeer(peer.peerId, {
        kind: 'rpc.response',
        requestId,
        ok: false,
        error: {
          code: result.error.code,
          message: result.error.message.slice(0, 2048),
        },
      })
    }
  }

  private sendEncryptedToPeer(
    peerId: string,
    msg: RemoteEncryptedAppMessage,
    cancelKey?: string,
  ): boolean {
    const peer = this.peers.get(peerId)
    if (!peer || !this.hostWs || this.hostWs.readyState !== WebSocket.OPEN) return false
    // Keep committed `push.session_catalog` on the reliable FIFO during multi-frame preview pacing.
    const isDroppablePush =
      msg.kind === 'push.conversation_patch' ||
      msg.kind === 'push.conversation_patch_batch' ||
      msg.kind === 'push.runtime_preparation_invalidated' ||
      msg.kind === 'push.image_prefetch_chunk'
    return peer.frameWriter.enqueue(msg, { isDroppablePush, cancelKey })
  }

  private broadcastConversationPatch(patch: ConversationPatch, progress: boolean): void {
    if (this.peers.size === 0) return
    for (const peer of this.peers.values()) {
      if (!peer.confirmed) continue
      if (progress && !peer.interestedSessionIds.has(patch.sessionId)) continue
      const wirePatch = sanitizeConversationPatchForRemoteWire(patch, peer.fanoutWireSync)
      peer.coalescer.enqueue(wirePatch, progress)
    }
  }

  private broadcastSessionCatalogPush(event: SessionCatalogPushEvent): void {
    if (this.peers.size === 0) return
    for (const peer of this.peers.values()) {
      if (!peer.confirmed) continue
      this.sendEncryptedToPeer(peer.peerId, { kind: 'push.session_catalog', event })
    }
  }

  private broadcastRuntimePreparationInvalidated(event: RuntimePreparationInvalidatedEvent): void {
    if (this.peers.size === 0) return
    // Forward only the minimal `{ agentId? }` signal — never host paths or diagnostics.
    const sanitized: RuntimePreparationInvalidatedEvent = event.agentId
      ? { agentId: event.agentId }
      : {}
    for (const peer of this.peers.values()) {
      if (!peer.confirmed) continue
      this.deliverOrQueueReadinessInvalidation(peer, sanitized, false)
    }
  }

  private flushPendingReadinessInvalidation(peer: ActivePeerSession): void {
    const pending = peer.pendingReadinessInvalidation
    if (pending === undefined || this.peers.get(peer.peerId) !== peer || !peer.confirmed) return
    this.deliverOrQueueReadinessInvalidation(
      peer,
      pending === 'all' ? {} : { agentId: pending },
      false,
    )
  }

  private deliverOrQueueReadinessInvalidation(
    peer: ActivePeerSession,
    event: RuntimePreparationInvalidatedEvent,
    isRetry: boolean,
  ): void {
    if (this.peers.get(peer.peerId) !== peer || !peer.confirmed) return
    // Merge FIRST with any previously queued invalidation so a newer single-agent event can never
    // silently drop an earlier queued invalidation for a different agent.
    const incoming: RuntimePreparationInvalidatedEvent['agentId'] | 'all' = event.agentId ?? 'all'
    const merged: RuntimePreparationInvalidatedEvent['agentId'] | 'all' =
      peer.pendingReadinessInvalidation === undefined
        ? incoming
        : peer.pendingReadinessInvalidation === incoming
          ? incoming
          : 'all'
    peer.pendingReadinessInvalidation = merged
    const sent = this.sendEncryptedToPeer(peer.peerId, {
      kind: 'push.runtime_preparation_invalidated',
      event: merged === 'all' ? {} : { agentId: merged },
    })
    if (sent) {
      peer.pendingReadinessInvalidation = undefined
      peer.readinessRetryAttempts = 0
      if (peer.readinessRetryTimer) {
        clearTimeout(peer.readinessRetryTimer)
        peer.readinessRetryTimer = undefined
      }
      return
    }
    // Peer may have been torn down by sendEncryptedToPeer on protocol/socket failure.
    if (this.peers.get(peer.peerId) !== peer || !peer.confirmed) return
    const attempts = isRetry
      ? (peer.readinessRetryAttempts ?? 0) + 1
      : (peer.readinessRetryAttempts ?? 0)
    peer.readinessRetryAttempts = attempts
    // Bounded backoff: 10 fast 500ms retries (5s), then up to 11 slow 5s retries (~60s total).
    // If backpressure stays wedged past 60s, cleanly disconnect the peer so client reconnect triggers full resync.
    if (attempts >= 21) {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId: peer.peerId, reason: 'timeout' })
      this.teardownPeer(peer.peerId)
      this.emitStatus()
      return
    }
    if (peer.readinessRetryTimer) return
    const delayMs = attempts < 10 ? 500 : 5_000
    peer.readinessRetryTimer = setTimeout(() => {
      peer.readinessRetryTimer = undefined
      const pending = peer.pendingReadinessInvalidation
      if (!pending || this.peers.get(peer.peerId) !== peer || !peer.confirmed) return
      this.deliverOrQueueReadinessInvalidation(
        peer,
        pending === 'all' ? {} : { agentId: pending },
        true,
      )
    }, delayMs)
    peer.readinessRetryTimer.unref?.()
  }

  /**
   * Streams remaining bytes of an `original` conversation image in 256 KiB windows after the
   * client reads `offset: 0`, eliminating 512-RTT stop-and-wait stalls on public WAN links.
   */
  private async prefetchOriginalImageForPeer(
    peer: ActivePeerSession,
    sessionId: string,
    firstPart: ImageReadPart,
  ): Promise<void> {
    const key = `${sessionId}:${firstPart.imageId}`
    if (peer.activeImagePrefetches.has(key) || peer.activeImagePrefetches.size >= 2) return
    peer.activeImagePrefetches.add(key)

    try {
      let nextOffset = firstPart.nextOffset
      let chunkStartOffset = nextOffset
      let bufferedParts: Buffer[] = []
      let bufferedBytes = 0

      const flushChunk = (done: boolean): boolean => {
        if (bufferedBytes === 0 && !done) return true
        const combined =
          bufferedParts.length === 1 ? bufferedParts[0]! : Buffer.concat(bufferedParts)
        bufferedParts = []
        bufferedBytes = 0
        const sent = this.sendEncryptedToPeer(peer.peerId, {
          kind: 'push.image_prefetch_chunk',
          sessionId,
          imageId: firstPart.imageId,
          variant: 'original',
          offset: chunkStartOffset,
          totalBytes: firstPart.totalBytes,
          mimeType: firstPart.mediaType,
          chunkBase64: combined.toString('base64'),
          done,
        })
        chunkStartOffset = nextOffset
        return sent
      }

      while (
        !this.disposed &&
        this.peers.get(peer.peerId) === peer &&
        nextOffset < firstPart.totalBytes
      ) {
        if ((this.hostWs?.bufferedAmount ?? 0) > REMOTE_OUTBOUND_BUFFER_MAX_BYTES) {
          // Pause briefly under backpressure; abort prefetch cleanly if link stays congested so RPCs stay responsive.
          // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential backpressure yield on a single image stream.
          await new Promise<void>((resolve) => setTimeout(resolve, 100))
          if (
            this.disposed ||
            this.peers.get(peer.peerId) !== peer ||
            (this.hostWs?.bufferedAmount ?? 0) > REMOTE_OUTBOUND_BUFFER_MAX_BYTES
          ) {
            return
          }
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential local image part read.
        const partResult = await this.utilityClient.readConversationImage(
          {
            sessionId,
            imageId: firstPart.imageId,
            offset: nextOffset,
            variant: 'original',
          },
          peer.connOwnerKey,
        )
        if (this.disposed || this.peers.get(peer.peerId) !== peer) return
        if (!partResult.ok) return

        const bytes = Buffer.from(partResult.value.data, 'base64')
        if (bytes.byteLength === 0 && partResult.value.hasMore) return
        if (partResult.value.nextOffset !== nextOffset + bytes.byteLength) return

        if (
          bufferedBytes > 0 &&
          bufferedBytes + bytes.byteLength > REMOTE_IMAGE_PREFETCH_CHUNK_BYTES
        ) {
          if (!flushChunk(false)) return
        }
        if (bytes.byteLength > 0) {
          bufferedParts.push(bytes)
          bufferedBytes += bytes.byteLength
        }
        nextOffset = partResult.value.nextOffset
        const done = !partResult.value.hasMore || nextOffset >= firstPart.totalBytes
        if (done || bufferedBytes >= REMOTE_IMAGE_PREFETCH_CHUNK_BYTES) {
          if (!flushChunk(done)) return
        }
        if (done) return
      }
    } finally {
      peer.activeImagePrefetches.delete(key)
    }
  }

  private teardownPeer(peerId: string): void {
    const peer = this.peers.get(peerId)
    if (!peer) return
    this.peers.delete(peerId)
    if (peer.unconfirmedTimer) clearTimeout(peer.unconfirmedTimer)
    if (peer.readinessRetryTimer) clearTimeout(peer.readinessRetryTimer)
    peer.unconfirmedTimer = undefined
    peer.readinessRetryTimer = undefined
    peer.pendingReadinessInvalidation = undefined
    peer.activeImagePrefetches.clear()
    peer.coalescer.dispose()
    peer.frameWriter?.dispose()
    peer.reassembler.clear()
    this.remoteInterestsByOwner.delete(peer.connOwnerKey)
    void this.rpcExecutor.cleanupConnection(peer.connOwnerKey)
    this.updatePowerSaveState()
  }

  private teardownAllPeers(): void {
    for (const peerId of Array.from(this.peers.keys())) this.teardownPeer(peerId)
  }

  private syncMergedRemoteInterests(): Promise<RpcResult<{ ready: true }>> {
    const unique = [...new Set([...this.remoteInterestsByOwner.values()].flat())]
    return this.onRemoteInterestsChanged
      ? this.onRemoteInterestsChanged(unique)
      : Promise.resolve({ ok: true, value: { ready: true } })
  }

  private updatePowerSaveState(): void {
    const hasConfirmedPeer = [...this.peers.values()].some((p) => p.confirmed)
    const shouldHold = !this.disposed && this.store.getSnapshot().hostEnabled && hasConfirmedPeer
    if (shouldHold && this.powerSaveBlockerId < 0) this.powerSaveBlockerId = this.powerSave.start()
    else if (!shouldHold && this.powerSaveBlockerId >= 0) this.releasePowerSave()
  }

  private releasePowerSave(): void {
    if (this.powerSaveBlockerId < 0) return
    this.powerSave.stop(this.powerSaveBlockerId)
    this.powerSaveBlockerId = -1
  }

  private emitStatus(): void {
    if (this.disposed) return
    const status = this.getStatus()
    for (const listener of this.listeners) listener(status)
  }
}
