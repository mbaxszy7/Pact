import { powerSaveBlocker } from 'electron'
import { randomUUID } from 'node:crypto'

import type {
  ConversationPatch,
  ImageReadPart,
  RemoteActiveHostContext,
  RemoteAddedHost,
  RemoteAuthorizedClient,
  RemoteClientPairingState,
  RemoteClientPlatform,
  RemoteControlStatus,
  RemoteEncryptedAppMessage,
  RemotePairingFailureCode,
  RemotePairingSessionState,
  RemoteRelayErrorCode,
  RemoteRelaySettingsInput,
  RemoteTerminalAccessMode,
  RpcResult,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
} from '@pact/contracts'

import {
  auditRemoteRpcRequest,
  codeBuiltinServerIdSchema,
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
  REMOTE_RELAY_WIRE_VERSION,
  remoteRelayVersionMismatch,
  remoteVersionMismatch,
  remoteEncryptedAppMessageSchema,
  remotePairHandshakeMessageSchema,
  remoteRelayServerMessageSchema,
  remoteSessionHandshakeMessageSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'
import {
  decodeUtf8Fatal,
  maskedWsHeaderBytes,
  probeRelayConnection,
  relayProbeErrorMessageKey,
  startClientPairingWithHost,
  importEd25519Pkcs8Identity,
  type RemoteClientController,
  type TransportStatusSnapshot,
  type RemoteClientPairingSession,
  type RelayControlError,
} from '@pact/remote-client'

import type { MacSigningKind } from '../../application-identity'
import type { UtilityProcessClient } from '../../utility-process/client'

import { desktopRelayWebSocket } from '../remote-client/relay-websocket'
import {
  encodeBinaryRelayFrame,
  decodeBinaryRelayFrame,
  buildSasThreeChoices,
  completeSpake2Host,
  computePairDecisionMac,
  computePairingTranscriptHash,
  computeSessionTranscriptHash,
  computeSpake2Confirmation,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  deriveBoundSasCode,
  deriveDeviceId,
  deriveSessionKeys,
  deriveSpake2Keys,
  generatePairingCode,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signPairDecision,
  signRelayHostAuth,
  signTranscript,
  verifySessionClientHello,
  verifySpake2Confirmation,
  verifyTranscriptSignature,
} from './crypto'
import { remoteCodeOwner } from './remote-code-intelligence-rpc'
import { RemoteControlStore, type SecretStorageAdapter } from './remote-control-store'
import { RemotePatchCoalescer } from './remote-patch-coalescer'
import {
  RemoteHostRoomRateLimiter,
  RemotePeerFrameWriter,
  resolvePreviewCancelAction,
} from './remote-peer-frame-writer'
import {
  createRemoteConnectionQuotaState,
  withoutEnvNames,
  isRemoteWorkspaceLeaseOrTransientRpc,
  projectUninterestedConversationPatchForRemoteWire,
  RemoteRpcExecutor,
  resetRemoteConnectionWorkspaceQuota,
  sanitizeConversationPageTerminalAttachmentsForRemoteWire,
  sanitizeConversationPatchTerminalAttachmentsForRemoteWire,
  type RemoteConnectionQuotaState,
} from './remote-rpc-executor'

export type { RemoteClientController } from '@pact/remote-client'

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
 * Sanitizes outbound `ConversationPatch` payloads before E2EE transmission so Host filesystem
 * `cwd` paths in `terminalAttachments` are never exposed to remote peers.
 */
export function sanitizeConversationPatchForRemoteWire(
  patch: ConversationPatch,
): ConversationPatch {
  return sanitizeConversationPatchTerminalAttachmentsForRemoteWire(patch)
}

/**
 * Sanitizes outbound RPC response payloads before E2EE transmission so Host filesystem `cwd`
 * paths in `terminalAttachments` are never exposed to remote peers.
 */
export function sanitizeRemoteRpcValueForRemoteWire(method: string, value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  if (method === 'conversation.get.request') {
    return sanitizeConversationPageTerminalAttachmentsForRemoteWire(value)
  }
  if (REMOTE_CONVERSATION_PATCH_RPC_METHODS.has(method)) {
    return sanitizeConversationPatchTerminalAttachmentsForRemoteWire(value)
  }
  return value
}

function openRelayWebSocket(url: string, token?: string): WebSocket {
  const args: unknown[] = token ? [url, { headers: { Authorization: `Bearer ${token}` } }] : [url]
  const ws: unknown = Reflect.construct(globalThis.WebSocket, args)
  if (!(ws instanceof globalThis.WebSocket)) {
    throw new Error('WebSocket transport is unavailable.')
  }
  ws.binaryType = 'arraybuffer'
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
        readonly platform: RemoteClientPlatform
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
  readonly interestedSessionIds: Set<string>
  readonly activeImagePrefetches: Set<string>
  workspaceEpoch: number
  pendingDeactivation?: Promise<void> | undefined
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
  private clientController: RemoteClientController | undefined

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
  private hostRelayErrorCode: RemoteRelayErrorCode | undefined
  private clientRelayErrorCode: RelayControlError | undefined
  private haltReconnect = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectAttempt = 0
  private powerSaveBlockerId = -1
  private configRevision = 0
  private saveProbeSeq = 0
  private readonly transportStatuses = new Map<string, TransportStatusSnapshot>()
  private activePairing: HostPairingRuntime | undefined
  private clientPairing: RemoteClientPairingState | undefined
  private clientPairingSession: RemoteClientPairingSession | undefined
  private relayProbe: AbortController | undefined

  private activeWorkspaceHostId: string | null = null
  private unsubscribeConversation: (() => void) | undefined
  private unsubscribeCatalogPush: (() => void) | undefined
  private unsubscribeCode: (() => void) | undefined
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

    const snap = this.store.getSnapshot()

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
    const rawCodeUnsub = this.utilityClient.subscribeCodeIntelligenceChanged?.((event) => {
      // Remote v7 accepts at most 23 statuses and strictly validates each field.
      const statuses = event.statuses
        ?.filter(({ serverId }, _, all) => all.length <= 23 || serverId !== 'java')
        .map(({ serverId, displayName, phase, availability, serverGeneration }) => ({
          serverId,
          displayName: codeBuiltinServerIdSchema.safeParse(serverId).success
            ? displayName
            : serverId,
          phase,
          availability,
          serverGeneration,
        }))
      const safe = { ...event, statuses }
      for (const peer of this.peers.values()) {
        if (peer.confirmed && !peer.pendingDeactivation)
          this.sendEncryptedToPeer(peer.peerId, {
            kind: 'push.code-intelligence.changed',
            event: safe,
          })
      }
    })
    this.unsubscribeCode = typeof rawCodeUnsub === 'function' ? rawCodeUnsub : undefined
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

  attachClientController(controller: RemoteClientController | undefined): void {
    this.clientController = controller
  }

  getConfigRevision(): number {
    return this.configRevision
  }

  setActiveWorkspaceHostId(
    hostId: string | null,
    options?: { readonly suppressEmit?: boolean | undefined },
  ): void {
    this.activeWorkspaceHostId = hostId
    if (!options?.suppressEmit) {
      this.emitStatus()
    }
  }

  setTransportStatus(
    next: TransportStatusSnapshot | undefined,
    options?: { readonly suppressEmit?: boolean | undefined },
  ): void {
    if (!next) {
      this.transportStatuses.clear()
    } else {
      if (next.configRevision !== undefined && next.configRevision !== this.configRevision) return
      const previous = this.transportStatuses.get(next.hostId)
      if (next.connectionState === 'disconnected') this.transportStatuses.delete(next.hostId)
      else this.transportStatuses.set(next.hostId, next)
      if (next.configRevision === this.configRevision && this.store.getSnapshot().relayUrl) {
        if (next.relayControlError !== undefined) {
          this.clientRelayErrorCode = next.relayControlError ?? undefined
        } else if (
          next.connectionState === 'connected' &&
          previous?.connectionState !== 'connected'
        ) {
          this.clientRelayErrorCode = undefined
        }
      }
    }
    if (!options?.suppressEmit) this.emitStatus()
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

    const addedHosts: RemoteAddedHost[] = snap.addedHosts.map((entry) => {
      const { failureReason: _reason, latencyMs: _latency, ...host } = entry
      const transport = this.transportStatuses.get(host.hostId)
      return {
        ...host,
        connectionState: transport ? transport.connectionState : 'disconnected',
        autoReconnecting: transport?.autoReconnecting ?? false,
        ...(transport?.failureReason ? { failureReason: transport.failureReason } : {}),
        ...(transport?.latencyMs !== undefined ? { latencyMs: transport.latencyMs } : {}),
      }
    })

    const activeTarget =
      this.activeWorkspaceHostId !== null
        ? addedHosts.find((host) => host.hostId === this.activeWorkspaceHostId)
        : undefined
    const activeHost: RemoteActiveHostContext = activeTarget
      ? {
          hostKey: `remote:${activeTarget.hostId}`,
          kind: 'remote',
          hostId: activeTarget.hostId,
          hostName: activeTarget.name,
          hostPlatform: activeTarget.platform,
          connectionState: activeTarget.connectionState ?? 'disconnected',
          autoReconnecting: activeTarget.autoReconnecting ?? false,
          ...(activeTarget.failureReason ? { failureReason: activeTarget.failureReason } : {}),
          ...(activeTarget.latencyMs !== undefined ? { latencyMs: activeTarget.latencyMs } : {}),
        }
      : {
          hostKey: 'local',
          kind: 'local',
          hostPlatform: snap.hostPlatform,
          connectionState: 'connected',
        }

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

    const relayErrorCode = this.hostRelayErrorCode ?? this.clientRelayErrorCode
    return {
      relayConfigured: Boolean(snap.relayUrl),
      ...(snap.relayUrl ? { relayUrl: snap.relayUrl } : {}),
      hasRelayToken: snap.hasEncryptedRelayToken,
      relayConnected:
        this.relayConnected || addedHosts.some((host) => host.connectionState === 'connected'),
      ...(relayErrorCode ? { relayErrorCode } : {}),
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
      activeHost,
      sidebarPeerOrder: [...snap.sidebarPeerOrder],
    }
  }

  async saveRelaySettings(
    input: RemoteRelaySettingsInput,
  ): Promise<RpcResult<RemoteControlStatus>> {
    const validated = validateRemoteRelayUrl(input.relayUrl)
    if (!validated.ok) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: validated.reason,
          messageKey: relayProbeErrorMessageKey('invalid_url'),
        },
      }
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
    this.relayProbe?.abort()
    const probeController = new AbortController()
    this.relayProbe = probeController
    const probe = await probeRelayConnection({
      relayUrl: validated.value.normalizedUrl,
      relayToken: nextToken,
      authMode: 'header',
      webSocketFactory: desktopRelayWebSocket,
      expectedOrigin: validated.value.relayOrigin,
      timeoutMs: RELAY_TEST_TIMEOUT_MS,
      signal: probeController.signal,
    })
    if (this.relayProbe === probeController) this.relayProbe = undefined
    if (this.disposed || probeSeq !== this.saveProbeSeq || startRevision !== this.configRevision) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Relay settings update was superseded.' },
      }
    }
    if (!probe.ok) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: probe.message,
          messageKey: relayProbeErrorMessageKey(probe.code),
        },
      }
    }

    const latest = this.store.getSnapshot()
    const relayChanged =
      latest.relayUrl !== validated.value.normalizedUrl ||
      (!keepExistingEncryptedToken && latest.relayToken !== nextToken)
    if (!relayChanged) {
      this.hostRelayErrorCode = undefined
      this.clientRelayErrorCode = undefined
      this.haltReconnect = false
      if (latest.hostEnabled && !this.relayConnected) {
        this.invalidateActivePairingOnDisconnect('relay_disconnected')
        this.disconnectHostRelay(true)
        this.connectHostRelay()
      }
      this.emitStatus()
      return { ok: true, value: this.getStatus() }
    }

    const committedRevision = ++this.configRevision
    this.invalidateActivePairingOnDisconnect('relay_disconnected')
    this.cancelClientPairingInternal()
    this.disconnectHostRelay(true)
    this.clientController?.disconnectAll()
    if (
      this.disposed ||
      probeSeq !== this.saveProbeSeq ||
      committedRevision !== this.configRevision
    ) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Relay settings update was superseded.' },
      }
    }
    this.hostRelayErrorCode = undefined
    this.clientRelayErrorCode = undefined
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
    this.relayProbe?.abort()
    this.configRevision += 1
    this.cancelPairingInternal(false)
    this.cancelClientPairingInternal()
    this.disconnectHostRelay(true)
    this.clientController?.disconnectAll()
    this.hostRelayErrorCode = undefined
    this.clientRelayErrorCode = undefined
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
    this.hostRelayErrorCode = undefined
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
    const revision = this.configRevision
    try {
      const session = startClientPairingWithHost({
        code: rawCode,
        authMode: 'header',
        webSocketFactory: desktopRelayWebSocket,
        relayUrl: snap.relayUrl,
        relayToken: snap.relayToken,
        clientIdentity: importEd25519Pkcs8Identity(snap.identity),
        clientName: snap.hostDeviceName,
        clientPlatform: snap.hostPlatform,
        onRelayControlError: (error) => {
          if (
            this.disposed ||
            revision !== this.configRevision ||
            session !== this.clientPairingSession
          )
            return
          this.clientRelayErrorCode = error ?? undefined
          this.emitStatus()
        },
        onPaired: (host) => {
          if (
            this.disposed ||
            revision !== this.configRevision ||
            session !== this.clientPairingSession
          )
            return { ok: false, reason: 'persist_failed' }
          return this.store.upsertAddedHost(host)
        },
        onStateChange: (state) => {
          if (
            state.phase === 'connecting' ||
            state.phase === 'cancelled' ||
            this.disposed ||
            revision !== this.configRevision ||
            session !== this.clientPairingSession
          )
            return
          this.clientPairing = state
          if (state.phase === 'failed' || state.phase === 'completed')
            this.clientPairingSession = undefined
          this.emitStatus()
        },
      })
      this.clientPairingSession = session
      this.clientPairing = session.getState()
    } catch {
      this.clientPairing = { phase: 'failed', failureCode: 'connection_failed' }
    }
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  cancelClientPairing(): RpcResult<RemoteControlStatus> {
    this.cancelClientPairingInternal()
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  async disconnectHost(hostId: string): Promise<RpcResult<RemoteControlStatus>> {
    this.clientController?.disconnectHost(hostId)
    this.emitStatus()
    return { ok: true, value: this.getStatus() }
  }

  async removeHost(hostId: string): Promise<RpcResult<RemoteControlStatus>> {
    this.clientController?.disconnectHost(hostId)
    this.transportStatuses.delete(hostId)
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
    const outcome = this.clientController
      ? await this.clientController.activateHost(hostId)
      : hostId === null
    this.emitStatus()
    if (!outcome) {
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
    this.relayProbe?.abort()
    this.configRevision += 1
    this.unsubscribeConversation?.()
    this.unsubscribeConversation = undefined
    this.unsubscribeCatalogPush?.()
    this.unsubscribeCatalogPush = undefined
    this.unsubscribeCode?.()
    this.unsubscribeCode = undefined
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

  private ensureHostRelayReady(timeoutMs: number): Promise<boolean> {
    const ready = () => this.relayConnected && this.hostWs?.readyState === WebSocket.OPEN
    if (ready()) return Promise.resolve(true)
    this.connectHostRelay()
    return new Promise((resolveReady) => {
      const timer = setTimeout(() => {
        unsub()
        resolveReady(ready())
      }, timeoutMs)
      timer.unref()
      const unsub = this.subscribe(() => {
        if (ready()) {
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
      this.hostRelayErrorCode = 'unauthorized'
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
      const data: unknown = event.data
      if (typeof data === 'string') return this.handleHostRelayMessage(data)
      const bytes =
        data instanceof ArrayBuffer
          ? Buffer.from(data)
          : ArrayBuffer.isView(data)
            ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
            : undefined
      if (!bytes) return
      this.roomRateLimiter.recordInbound(bytes.length + maskedWsHeaderBytes(bytes.length))
      const decoded = decodeBinaryRelayFrame(bytes)
      if (decoded) this.handleIncomingClientFrame(decoded.peerId, decoded.payload)
    })

    ws.addEventListener('close', (event) => {
      if (this.hostWs !== ws) return
      this.hostWs = undefined
      this.relayConnected = false
      if (event.code === 4029 || event.code === 4002) {
        this.hostRelayErrorCode = event.code === 4029 ? 'monthly_limit' : 'incompatible_version'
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
      if (remoteRelayVersionMismatch(raw)) {
        this.haltReconnect = true
        this.hostRelayErrorCode = 'incompatible_version'
        this.emitStatus()
        this.hostWs?.close(4002, 'Incompatible Pact protocol version')
      }
      return
    }
    const msg = checked.data

    if (msg.type === 'relay.challenge') {
      const snap = this.store.getSnapshot()
      const expectedOrigin = snap.relayOrigin
      if (expectedOrigin && msg.relayOrigin !== expectedOrigin) {
        this.hostRelayErrorCode = 'unauthorized'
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
        version: REMOTE_RELAY_WIRE_VERSION,
        hostId: snap.identity.deviceId,
        ed25519PublicKey: snap.identity.ed25519PublicKey,
        timestampMs,
        signature,
      })
      return
    }

    if (msg.type === 'relay.host_registered') {
      this.relayConnected = true
      this.hostRelayErrorCode = undefined
      this.clientRelayErrorCode = undefined
      this.haltReconnect = false
      this.reconnectAttempt = 0
      this.emitStatus()
      return
    }

    if (msg.type === 'relay.error') {
      if (msg.code === 'HOST_NOT_ALLOWED') {
        this.hostRelayErrorCode = 'host_not_allowed'
        this.haltReconnect = true
        this.invalidateActivePairingOnDisconnect('rejected')
        this.emitStatus()
        return
      }
      if (msg.code === 'UNAUTHORIZED') {
        this.hostRelayErrorCode = 'unauthorized'
        this.haltReconnect = true
        this.invalidateActivePairingOnDisconnect('connection_failed')
        this.emitStatus()
        return
      }
      if (msg.code === 'MONTHLY_LIMIT_EXCEEDED') {
        this.hostRelayErrorCode = 'monthly_limit'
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

    // Client hello is carried by relay.client_connect. Peer traffic must use binary frames.
    if (msg.type === 'relay.frame') {
      if (this.peers.has(msg.peerId)) {
        this.sendHostWs({ type: 'relay.disconnect_peer', peerId: msg.peerId, reason: 'protocol' })
        this.teardownPeer(msg.peerId)
        this.emitStatus()
      }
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
    const session = this.clientPairingSession
    this.clientPairingSession = undefined
    this.clientPairing = undefined
    session?.cancel()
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
    if (
      !this.sendHostWs({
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
    ) {
      this.sendHostWs({ type: 'relay.disconnect_peer', peerId, reason: 'protocol' })
      return
    }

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
        peerIdBytes: peerId.length,
        sendFrame: (frame) => {
          if (!this.hostWs || this.hostWs.readyState !== WebSocket.OPEN) return false
          try {
            this.hostWs.send(encodeBinaryRelayFrame(peerId, frame))
            return true
          } catch {
            return false
          }
        },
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
      interestedSessionIds: new Set<string>(),
      activeImagePrefetches: new Set<string>(),
      workspaceEpoch: 0,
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

  private handleIncomingClientFrame(peerId: string, aeadFrame: Uint8Array): void {
    const peer = this.peers.get(peerId)
    if (!peer) return
    let decrypted: { readonly plaintext: Buffer; readonly flags: number }
    try {
      decrypted = peer.channel.decryptFrame(aeadFrame)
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

    let logicalBytes: Uint8Array | undefined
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
      rawMsg = JSON.parse(decodeUtf8Fatal(logicalBytes))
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
    const isDeactivate = method === 'workspace.deactivate.request'
    if (!isDeactivate && peer.inFlightRpcs >= MAX_CONCURRENT_PEER_RPCS) {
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
    peer.inFlightRpcs += 1
    let responseCancelKey: string | undefined
    let execWorkspaceEpoch = peer.workspaceEpoch
    let result: RpcResult<unknown>
    try {
      if (isDeactivate) {
        const audited = auditRemoteRpcRequest(method, payload, peer.quota.connOwnerKey)
        if (!audited.ok) {
          result = {
            ok: false,
            error: {
              code: audited.code === 'FORBIDDEN' ? 'PERMISSION_DENIED' : 'VALIDATION',
              message: audited.message,
            },
          }
        } else {
          await this.releasePeerWorkspace(peer, { disconnect: false })
          result = { ok: true, value: { ready: true } }
        }
      } else {
        const arrivalWorkspaceEpoch = peer.workspaceEpoch
        while (peer.pendingDeactivation) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Causal barrier drains chained workspace deactivations.
          await peer.pendingDeactivation
          if (this.peers.get(peer.peerId) !== peer || !peer.confirmed) return
        }
        if (
          peer.workspaceEpoch !== arrivalWorkspaceEpoch &&
          isRemoteWorkspaceLeaseOrTransientRpc(method)
        ) {
          result = {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Remote workspace was deactivated.',
            },
          }
        } else {
          const cancelAction = resolvePreviewCancelAction(method, payload)
          if (cancelAction.cancelKeyToAbort) {
            peer.frameWriter.cancelQueued(cancelAction.cancelKeyToAbort)
          }
          responseCancelKey = cancelAction.responseCancelKey
          if (responseCancelKey) peer.frameWriter.registerCancellable(responseCancelKey)
          execWorkspaceEpoch = peer.workspaceEpoch
          result = await this.rpcExecutor.execute(method, payload, peer.quota)
        }
      }
    } finally {
      peer.inFlightRpcs -= 1
    }
    if (this.peers.get(peer.peerId) !== peer) return
    if (method.startsWith('code-intelligence.') && execWorkspaceEpoch !== peer.workspaceEpoch)
      return
    if (result.ok) {
      const responseValue = sanitizeRemoteRpcValueForRemoteWire(method, result.value)
      this.sendEncryptedToPeer(
        peer.peerId,
        { kind: 'rpc.response', requestId, ok: true, value: responseValue },
        responseCancelKey,
      )
      if (
        method === 'conversation.image.read.request' &&
        peer.workspaceEpoch === execWorkspaceEpoch
      ) {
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
    const wirePatch = sanitizeConversationPatchForRemoteWire(patch)
    let projectedUninterested: ConversationPatch | undefined
    for (const peer of this.peers.values()) {
      if (!peer.confirmed) continue
      const interested = peer.interestedSessionIds.has(patch.sessionId)
      if (progress && !interested) continue
      if (interested) {
        peer.coalescer.enqueue(wirePatch, progress)
      } else {
        projectedUninterested ??= projectUninterestedConversationPatchForRemoteWire(wirePatch)
        peer.coalescer.enqueue(projectedUninterested, false)
      }
    }
  }

  private broadcastSessionCatalogPush(event: SessionCatalogPushEvent): void {
    if (this.peers.size === 0) return
    const safe =
      event.kind === 'session-change' ? { ...event, change: withoutEnvNames(event.change) } : event
    for (const peer of this.peers.values()) {
      if (!peer.confirmed) continue
      this.sendEncryptedToPeer(peer.peerId, { kind: 'push.session_catalog', event: safe })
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
    const startWorkspaceEpoch = peer.workspaceEpoch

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
        peer.workspaceEpoch === startWorkspaceEpoch &&
        nextOffset < firstPart.totalBytes
      ) {
        if ((this.hostWs?.bufferedAmount ?? 0) > REMOTE_OUTBOUND_BUFFER_MAX_BYTES) {
          // Pause briefly under backpressure; abort prefetch cleanly if link stays congested so RPCs stay responsive.
          // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential backpressure yield on a single image stream.
          await new Promise<void>((resolve) => setTimeout(resolve, 100))
          if (
            this.disposed ||
            this.peers.get(peer.peerId) !== peer ||
            peer.workspaceEpoch !== startWorkspaceEpoch ||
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
        if (
          this.disposed ||
          this.peers.get(peer.peerId) !== peer ||
          peer.workspaceEpoch !== startWorkspaceEpoch
        ) {
          return
        }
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

  private releasePeerWorkspace(
    peer: ActivePeerSession,
    options: { readonly disconnect: boolean },
  ): Promise<void> {
    const owner = remoteCodeOwner(peer.connOwnerKey, peer.quota.resetEpoch)
    const releaseCode = this.utilityClient
      .releaseCodeIntelligenceOwner?.(owner)
      .catch(() => undefined)
    peer.workspaceEpoch += 1
    peer.interestedSessionIds.clear()
    this.remoteInterestsByOwner.delete(peer.connOwnerKey)
    resetRemoteConnectionWorkspaceQuota(peer.quota)
    if (!options.disconnect) {
      peer.frameWriter.cancelAllCancellable()
    }
    const prev = peer.pendingDeactivation ?? Promise.resolve()
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        await Promise.allSettled([
          releaseCode,
          this.rpcExecutor.releaseWorkspaceLeases(peer.connOwnerKey, {
            disconnect: options.disconnect,
          }),
        ])
        return undefined
      })
      .catch(() => undefined)
    const tracked = run.finally(() => {
      if (peer.pendingDeactivation === tracked) {
        peer.pendingDeactivation = undefined
      }
    })
    peer.pendingDeactivation = tracked
    return tracked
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
    void this.releasePeerWorkspace(peer, { disconnect: true })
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
