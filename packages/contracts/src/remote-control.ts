import { z } from 'zod'

import { conversationPatchSchema } from './conversation-contracts.js'
import { PROJECT_IMAGE_STREAM_BYTES } from './directory-file-operations.js'
import { hasWindowsReservedDeviceSegment, isUncOrDevicePath } from './local-image-path.js'
import {
  collaborationSessionSchema,
  projectSchema,
  runtimeAgentIdSchema,
  runtimePreparationInvalidatedEventSchema,
  sessionGroupPageCursorSchema,
  sessionGroupSchema,
  sessionPageCursorSchema,
  sessionPageScopeSchema,
} from './runtime-and-sessions.js'
import { remoteTerminalAccessModeSchema } from './terminal.js'
import { sessionCatalogPushEventSchema } from './utility-protocol.js'

/** Relay control-plane wire version (`relay.challenge` / `relay.host_register`), kept in parity with `@pact/remote-relay`. */
export const REMOTE_RELAY_WIRE_VERSION = 2 as const
export const RELAY_BROWSER_AUTH_SUBPROTOCOL = 'pact-relay.v2.auth' as const
/** End-to-end peer protocol version (`pair.*`, `session.*`, AEAD framing, and RPC/push contracts). */
export const REMOTE_PROTOCOL_VERSION = 5 as const

/** Only classify a failed Relay control-plane handshake (`relay.challenge`). */
export function remoteRelayVersionMismatch(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'relay.challenge' &&
    'version' in value &&
    value.version !== REMOTE_RELAY_WIRE_VERSION
  )
}

/** Only classify a failed peer handshake (`pair.*` / `session.*`). Version mismatches cannot be retried on the same connection. */
export function remoteVersionMismatch(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    value.version !== REMOTE_PROTOCOL_VERSION
  )
}

export const REMOTE_MAX_FRAME_BYTES = 512 * 1024
export const REMOTE_CHUNK_PAYLOAD_BYTES = 380 * 1024
export const REMOTE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024
export const REMOTE_MAX_CONCURRENT_STREAMS = 2
export const REMOTE_REASSEMBLY_IDLE_TIMEOUT_MS = 10_000
export const REMOTE_PAIRING_TTL_MS = 5 * 60 * 1000
export const REMOTE_MAX_PAIRED_DEVICES = 16
export const REMOTE_HOST_MAX_UPLOAD_BYTES = 64 * 1024 * 1024
export const REMOTE_HOST_MAX_UPLOAD_IMAGES = 16
export const REMOTE_PATCH_COALESCE_MS = 200
export const REMOTE_OUTBOUND_BUFFER_MAX_BYTES = 2 * 1024 * 1024
export const REMOTE_OUTBOUND_BUFFER_MAX_FRAMES = 256
export const REMOTE_CLIENT_IMAGE_CACHE_MAX_BYTES = 128 * 1024 * 1024
export const REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES = 64 * 1024 * 1024
export const REMOTE_CLIENT_IMAGE_CACHE_TTL_MS = 60_000
export const REMOTE_IMAGE_PREFETCH_CHUNK_BYTES = 256 * 1024
export const REMOTE_PROJECT_IMAGE_CHUNK_BYTES = 256 * 1024
export const REMOTE_PROJECT_IMAGE_STREAM_TTL_MS = 5 * 60 * 1000
export const REMOTE_PROJECT_IMAGE_MAX_GRANTS_PER_CONN = 64
export const REMOTE_PROJECT_IMAGE_MAX_TOTAL_GRANTS = 128
export const REMOTE_HOST_AUTH_MAX_SKEW_MS = 120_000
export const REMOTE_DEFAULT_MONTHLY_LIMIT_BYTES = 20 * 1024 * 1024 * 1024

export const REMOTE_RPC_TIMEOUT_MS = {
  read: 18_000,
  media: 35_000,
  send: 65_000,
} as const

/** Unambiguous Crockford-like Base32 alphabet for 4-char pairing slot IDs (no I/L/O/0/1). */
export const REMOTE_PAIR_ID_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

export const remoteHostPlatformSchema = z.enum(['darwin', 'win32', 'linux'])
export type RemoteHostPlatform = z.infer<typeof remoteHostPlatformSchema>
export const remoteClientPlatformSchema = z.enum(['darwin', 'win32', 'linux', 'web'])
export type RemoteClientPlatform = z.infer<typeof remoteClientPlatformSchema>

/** 128-bit lowercase hex SHA-256 device fingerprint derived from Ed25519 public key. */
export const remoteDeviceIdSchema = z.string().regex(/^[a-f0-9]{32}$/u)
export type RemoteDeviceId = z.infer<typeof remoteDeviceIdSchema>

export const clientEnvironmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('desktop'), hasLocalWorkspace: z.literal(true) }),
  z.strictObject({
    kind: z.literal('web'),
    hasLocalWorkspace: z.literal(false),
    isStandalonePwa: z.boolean().optional(),
  }),
])
export type ClientEnvironment = z.infer<typeof clientEnvironmentSchema>

export interface WebSession {
  getAuthMode(): 'password' | 'trusted-proxy' | 'local-only'
  isTemporaryDevice(): boolean
  signOut(): Promise<void>
  forgetBrowser(): Promise<void>
  canInstallPwa(): boolean
  isPwaInstalled(): boolean
  isIosSafari(): boolean
  promptInstallPwa(): Promise<'accepted' | 'dismissed' | 'unavailable'>
  notificationsSupported(): boolean
  getNotificationPermission(): 'default' | 'granted' | 'denied' | 'unsupported'
  isNotificationsEnabled(): boolean
  setNotificationsEnabled(enabled: boolean): Promise<boolean>
  onStateChanged?(listener: () => void): () => void
}

export const workspaceTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('local'), hostKey: z.literal('local') }),
  z
    .strictObject({
      kind: z.literal('remote'),
      hostId: remoteDeviceIdSchema,
      hostKey: z.string().regex(/^remote:[a-f0-9]{32}$/u),
    })
    .refine(
      (v) => v.hostKey === `remote:${v.hostId}`,
      'Remote workspace hostKey must match hostId.',
    ),
])
export type WorkspaceTarget = z.infer<typeof workspaceTargetSchema>

export const remoteDeviceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\r\n\p{Cc}]+$/u)

export const remoteBase64Url32Schema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u)
export const remoteSpake2ShareSchema = z.string().regex(/^[A-Za-z0-9_-]{44}$/u)
export const remoteBase64Url64Schema = z.string().regex(/^[A-Za-z0-9_-]{86}$/u)
export const remotePairingSlotIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/u)
export const remoteSasCodeSchema = z.string().regex(/^[0-9]{6}$/u)
export const remoteRelayTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\r\n\p{Cc}\s]+$/u)

export const remoteRelayClientAuthMessageSchema = z.strictObject({
  type: z.literal('relay.auth'),
  version: z.literal(REMOTE_RELAY_WIRE_VERSION),
  token: z
    .string()
    .max(256)
    .regex(/^[^\r\n\p{Cc}\s]*$/u),
})
export type RemoteRelayClientAuthMessage = z.infer<typeof remoteRelayClientAuthMessageSchema>

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

export interface ValidatedRelayUrl {
  readonly normalizedUrl: string
  readonly relayOrigin: string
  readonly isLoopback: boolean
}

/**
 * Validates and canonicalizes a user-configured self-hosted Relay URL.
 * Public endpoints MUST use `wss://`; `ws://` is allowed strictly for loopback debugging.
 */
export function validateRemoteRelayUrl(
  raw: string,
):
  | { readonly ok: true; readonly value: ValidatedRelayUrl }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512 || /[\r\n\p{Cc}\s]/u.test(trimmed)) {
    return { ok: false, reason: 'Relay URL must be a valid wss:// URL without whitespace.' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'Relay URL is malformed.' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Relay URL must not embed credentials.' }
  }
  if (parsed.hash) {
    return { ok: false, reason: 'Relay URL must not contain a fragment.' }
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'Relay URL must include a host.' }
  }
  const loopback = isLoopbackHostname(parsed.hostname)
  if (parsed.protocol === 'ws:') {
    if (!loopback) {
      return {
        ok: false,
        reason: 'Relay URL must use wss:// (ws:// is only allowed for localhost/127.0.0.1).',
      }
    }
  } else if (parsed.protocol !== 'wss:') {
    return { ok: false, reason: 'Relay URL must use wss://.' }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '') || '/v1'
  const normalizedUrl = `${parsed.protocol}//${parsed.host}${cleanPath}${parsed.search}`
  const relayOrigin = `${parsed.protocol}//${parsed.host}${cleanPath}`
  return {
    ok: true,
    value: {
      normalizedUrl,
      relayOrigin,
      isLoopback: loopback,
    },
  }
}

export const remoteRelayUrlSchema = z.string().superRefine((value, ctx) => {
  const result = validateRemoteRelayUrl(value)
  if (!result.ok) {
    ctx.addIssue({ code: 'custom', message: result.reason })
  }
})

export interface ParsedPairingCode {
  readonly pairId: string
  readonly pairPin: string
  readonly formatted: string
}

const PAIR_ID_CHAR_SET = new Set(REMOTE_PAIR_ID_ALPHABET)

export function formatPairingCode(pairId: string, pairPin: string): string {
  return `${pairId.toUpperCase()}-${pairPin}`
}

export function formatSasDisplay(sasCode: string): string {
  return sasCode.length === 6 ? `${sasCode.slice(0, 3)} ${sasCode.slice(3)}` : sasCode
}

/**
 * Parses the single V1 short pairing code format `XXXX-NNNNNN`
 * (4 unambiguous Base32 chars for slot derivation + 6-digit PIN).
 */
export function parsePairingCode(raw: string): ParsedPairingCode | undefined {
  const compact = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/gu, '')
  if (compact.length !== 10) return undefined
  const pairId = compact.slice(0, 4)
  const pairPin = compact.slice(4)
  for (const ch of pairId) {
    if (!PAIR_ID_CHAR_SET.has(ch)) return undefined
  }
  if (!/^[0-9]{6}$/u.test(pairPin)) return undefined
  return {
    pairId,
    pairPin,
    formatted: `${pairId}-${pairPin}`,
  }
}

export const remoteHostConnectionStateSchema = z.enum([
  'disconnected',
  'connecting',
  'connected',
  'reconnecting',
  'offline',
  'error',
])
export type RemoteHostConnectionState = z.infer<typeof remoteHostConnectionStateSchema>

export const remoteAuthorizedClientSchema = z.strictObject({
  deviceId: remoteDeviceIdSchema,
  name: remoteDeviceNameSchema,
  platform: remoteClientPlatformSchema,
  ed25519PublicKey: remoteBase64Url32Schema,
  x25519PublicKey: remoteBase64Url32Schema,
  pairedAt: z.string().datetime(),
  lastSeenAt: z.string().datetime().optional(),
  connected: z.boolean().optional(),
  latencyMs: z.number().int().nonnegative().max(60_000).optional(),
})
export type RemoteAuthorizedClient = z.infer<typeof remoteAuthorizedClientSchema>

export const remoteRelayErrorCodeSchema = z.enum([
  'host_not_allowed',
  'unauthorized',
  'monthly_limit',
  'incompatible_version',
  'connection_failed',
])
export type RemoteRelayErrorCode = z.infer<typeof remoteRelayErrorCodeSchema>

export const remoteAddedHostSchema = z.strictObject({
  hostId: remoteDeviceIdSchema,
  name: remoteDeviceNameSchema,
  platform: remoteHostPlatformSchema,
  ed25519PublicKey: remoteBase64Url32Schema,
  x25519PublicKey: remoteBase64Url32Schema,
  pairedAt: z.string().datetime(),
  lastSeenAt: z.string().datetime().optional(),
  connectionState: remoteHostConnectionStateSchema.optional(),
  autoReconnecting: z.boolean().optional(),
  failureReason: remoteRelayErrorCodeSchema.optional(),
  latencyMs: z.number().int().nonnegative().max(60_000).optional(),
})
export type RemoteAddedHost = z.infer<typeof remoteAddedHostSchema>

export const remoteRelaySettingsInputSchema = z.strictObject({
  relayUrl: remoteRelayUrlSchema,
  relayToken: remoteRelayTokenSchema.optional(),
  clearRelayToken: z.boolean().optional(),
})
export type RemoteRelaySettingsInput = z.infer<typeof remoteRelaySettingsInputSchema>

export const remoteActiveHostContextSchema = z.strictObject({
  hostKey: z.string().min(1).max(64),
  kind: z.enum(['local', 'remote']),
  hostId: remoteDeviceIdSchema.optional(),
  hostName: remoteDeviceNameSchema.optional(),
  hostPlatform: remoteHostPlatformSchema,
  connectionState: remoteHostConnectionStateSchema,
  autoReconnecting: z.boolean().optional(),
  failureReason: remoteRelayErrorCodeSchema.optional(),
  latencyMs: z.number().int().nonnegative().max(60_000).optional(),
})
export type RemoteActiveHostContext = z.infer<typeof remoteActiveHostContextSchema>

export const remoteSafeStorageWarningSchema = z.enum([
  'unavailable',
  'insecure_keychain',
  'encryption_failed',
])
export type RemoteSafeStorageWarning = z.infer<typeof remoteSafeStorageWarningSchema>

export const remotePairingFailureCodeSchema = z.enum([
  'mismatch',
  'expired',
  'invalid_code',
  'relay_disconnected',
  'device_limit',
  'self_pairing',
  'signature_failed',
  'timeout',
  'connection_failed',
  'rejected',
  'protocol_error',
])
export type RemotePairingFailureCode = z.infer<typeof remotePairingFailureCodeSchema>

export const remotePairingSessionStateSchema = z.strictObject({
  pairingSlotId: remotePairingSlotIdSchema,
  code: z.string().regex(/^[A-Z2-9]{4}-[0-9]{6}$/u),
  expiresAt: z.string().datetime(),
  phase: z.enum(['waiting_client', 'verify_sas', 'completed', 'cancelled', 'expired', 'failed']),
  pendingClient: z
    .strictObject({
      deviceId: remoteDeviceIdSchema,
      name: remoteDeviceNameSchema,
      platform: remoteClientPlatformSchema,
      sasChoices: z.array(remoteSasCodeSchema).length(3),
    })
    .optional(),
  failureCode: remotePairingFailureCodeSchema.optional(),
})
export type RemotePairingSessionState = z.infer<typeof remotePairingSessionStateSchema>

export const remoteClientPairingStateSchema = z.strictObject({
  phase: z.enum(['connecting', 'verify_sas', 'completed', 'cancelled', 'failed']),
  hostDeviceId: remoteDeviceIdSchema.optional(),
  hostName: remoteDeviceNameSchema.optional(),
  hostPlatform: remoteHostPlatformSchema.optional(),
  sasCode: remoteSasCodeSchema.optional(),
  failureCode: remotePairingFailureCodeSchema.optional(),
})
export type RemoteClientPairingState = z.infer<typeof remoteClientPairingStateSchema>

export const remoteControlHostEnabledInputSchema = z.strictObject({
  enabled: z.boolean(),
})
export type RemoteControlHostEnabledInput = z.infer<typeof remoteControlHostEnabledInputSchema>

export const remoteControlTerminalAccessInputSchema = z.strictObject({
  access: remoteTerminalAccessModeSchema,
})
export type RemoteControlTerminalAccessInput = z.infer<
  typeof remoteControlTerminalAccessInputSchema
>

export const remoteControlSasConfirmInputSchema = z.strictObject({
  sasCode: remoteSasCodeSchema,
})
export type RemoteControlSasConfirmInput = z.infer<typeof remoteControlSasConfirmInputSchema>

export const remoteControlDeviceIdInputSchema = z.strictObject({
  deviceId: remoteDeviceIdSchema,
})
export type RemoteControlDeviceIdInput = z.infer<typeof remoteControlDeviceIdInputSchema>

export const remoteControlPairWithHostInputSchema = z.strictObject({
  code: z.string().trim().min(10).max(24),
})
export type RemoteControlPairWithHostInput = z.infer<typeof remoteControlPairWithHostInputSchema>

export const remoteControlActivateHostInputSchema = z.strictObject({
  hostId: remoteDeviceIdSchema.nullable(),
})
export type RemoteControlActivateHostInput = z.infer<typeof remoteControlActivateHostInputSchema>

export const remoteControlSidebarOrderInputSchema = z.strictObject({
  order: z.array(z.string().min(1).max(80)).max(256),
})
export type RemoteControlSidebarOrderInput = z.infer<typeof remoteControlSidebarOrderInputSchema>

export const remoteHostCatalogSnapshotSchema = z.strictObject({
  hostId: remoteDeviceIdSchema,
  hostName: remoteDeviceNameSchema,
  hostPlatform: remoteHostPlatformSchema,
  connectionState: remoteHostConnectionStateSchema,
  projects: z.array(projectSchema).max(64),
  sessions: z.array(collaborationSessionSchema).max(256),
  groups: z.array(sessionGroupSchema).max(256).optional(),
  groupRevisions: z.record(z.string().uuid(), z.number().int().nonnegative()).optional(),
  nextSessionCursors: z.array(sessionPageCursorSchema).max(256).optional(),
  unloadedSessionScopes: z
    .array(z.strictObject({ projectId: z.string().uuid(), scope: sessionPageScopeSchema }))
    .max(256)
    .optional(),
  nextGroupCursors: z.array(sessionGroupPageCursorSchema).max(64).optional(),
  readyAgents: z.array(runtimeAgentIdSchema).max(3).optional(),
})
export type RemoteHostCatalogSnapshot = z.infer<typeof remoteHostCatalogSnapshotSchema>

export const remoteHostCatalogEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('session-patch'),
    hostId: remoteDeviceIdSchema,
    session: conversationPatchSchema.shape.session,
  }),
  z.strictObject({
    kind: z.literal('catalog-push'),
    hostId: remoteDeviceIdSchema,
    event: sessionCatalogPushEventSchema,
  }),
])
export type RemoteHostCatalogEvent = z.infer<typeof remoteHostCatalogEventSchema>

export const remoteControlStatusSchema = z.strictObject({
  relayConfigured: z.boolean(),
  relayUrl: z.string().max(512).optional(),
  hasRelayToken: z.boolean(),
  relayConnected: z.boolean(),
  relayErrorCode: remoteRelayErrorCodeSchema.optional(),
  hostEnabled: z.boolean(),
  terminalAccess: remoteTerminalAccessModeSchema.optional(),
  hostDeviceId: remoteDeviceIdSchema.optional(),
  hostDeviceName: remoteDeviceNameSchema.optional(),
  hostPlatform: remoteHostPlatformSchema,
  safeStorageWarning: remoteSafeStorageWarningSchema.optional(),
  activePairing: remotePairingSessionStateSchema.optional(),
  clientPairing: remoteClientPairingStateSchema.optional(),
  authorizedClients: z.array(remoteAuthorizedClientSchema).max(REMOTE_MAX_PAIRED_DEVICES),
  addedHosts: z.array(remoteAddedHostSchema).max(REMOTE_MAX_PAIRED_DEVICES),
  activeHost: remoteActiveHostContextSchema,
  sidebarPeerOrder: z.array(z.string().min(1).max(80)).max(256).optional(),
})
export type RemoteControlStatus = z.infer<typeof remoteControlStatusSchema>

/** Pairing handshake messages carried as opaque JSON payloads through Relay pairing slots (Pact v1 SPAKE2 P-256 PAKE). */
export const remotePairHandshakeMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('pair.client_hello'),
    version: z.literal(REMOTE_PROTOCOL_VERSION),
    clientDeviceId: remoteDeviceIdSchema,
    clientName: remoteDeviceNameSchema,
    clientPlatform: remoteClientPlatformSchema,
    clientEd25519PublicKey: remoteBase64Url32Schema,
    clientX25519PublicKey: remoteBase64Url32Schema,
    clientSpake2Share: remoteSpake2ShareSchema,
    clientNonce: remoteBase64Url32Schema,
  }),
  z.strictObject({
    kind: z.literal('pair.host_hello'),
    version: z.literal(REMOTE_PROTOCOL_VERSION),
    hostDeviceId: remoteDeviceIdSchema,
    hostName: remoteDeviceNameSchema,
    hostPlatform: remoteHostPlatformSchema,
    hostEd25519PublicKey: remoteBase64Url32Schema,
    hostX25519PublicKey: remoteBase64Url32Schema,
    hostSpake2Share: remoteSpake2ShareSchema,
    hostNonce: remoteBase64Url32Schema,
    hostSignature: remoteBase64Url64Schema,
    hostConfirm: remoteBase64Url32Schema,
  }),
  z.strictObject({
    kind: z.literal('pair.client_auth'),
    version: z.literal(REMOTE_PROTOCOL_VERSION),
    clientSignature: remoteBase64Url64Schema,
    clientConfirm: remoteBase64Url32Schema,
  }),
  z.strictObject({
    kind: z.literal('pair.decision'),
    version: z.literal(REMOTE_PROTOCOL_VERSION),
    approved: z.boolean(),
    reason: z.string().max(160).optional(),
    hostSignature: remoteBase64Url64Schema,
    decisionMac: remoteBase64Url32Schema,
  }),
])
export type RemotePairHandshakeMessage = z.infer<typeof remotePairHandshakeMessageSchema>

/** Reconnect forward-secret mutual-auth handshake messages between already-paired peers. */
export const remoteSessionHandshakeMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('session.client_hello'),
    version: z.literal(REMOTE_PROTOCOL_VERSION),
    hostId: remoteDeviceIdSchema,
    clientId: remoteDeviceIdSchema,
    clientEphemeralPublicKey: remoteBase64Url32Schema,
    clientNonce: remoteBase64Url32Schema,
    timestampMs: z.number().int().positive(),
    clientSignature: remoteBase64Url64Schema,
  }),
  z.strictObject({
    kind: z.literal('session.host_hello'),
    version: z.literal(REMOTE_PROTOCOL_VERSION),
    hostId: remoteDeviceIdSchema,
    clientId: remoteDeviceIdSchema,
    hostEphemeralPublicKey: remoteBase64Url32Schema,
    hostNonce: remoteBase64Url32Schema,
    timestampMs: z.number().int().positive(),
    hostSignature: remoteBase64Url64Schema,
  }),
])
export type RemoteSessionHandshakeMessage = z.infer<typeof remoteSessionHandshakeMessageSchema>

/** Relay control-plane wire messages (Host/Client -> Relay). */
export const remoteRelayClientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('relay.host_register'),
    version: z.literal(REMOTE_RELAY_WIRE_VERSION),
    hostId: remoteDeviceIdSchema,
    ed25519PublicKey: remoteBase64Url32Schema,
    timestampMs: z.number().int().positive(),
    signature: remoteBase64Url64Schema,
  }),
  z.strictObject({
    type: z.literal('relay.pair_open'),
    pairingSlotId: remotePairingSlotIdSchema,
    ttlMs: z.number().int().min(10_000).max(REMOTE_PAIRING_TTL_MS),
  }),
  z.strictObject({
    type: z.literal('relay.pair_close'),
    pairingSlotId: remotePairingSlotIdSchema,
  }),
  z.strictObject({
    type: z.literal('relay.pair_join'),
    pairingSlotId: remotePairingSlotIdSchema,
    payload: z
      .string()
      .min(2)
      .max(16 * 1024),
  }),
  z.strictObject({
    type: z.literal('relay.pair_relay'),
    pairingSlotId: remotePairingSlotIdSchema,
    clientTempId: z.string().min(1).max(64).optional(),
    payload: z
      .string()
      .min(2)
      .max(16 * 1024),
  }),
  z.strictObject({
    type: z.literal('relay.client_connect'),
    hostId: remoteDeviceIdSchema,
    clientId: remoteDeviceIdSchema,
    payload: z
      .string()
      .min(2)
      .max(16 * 1024),
  }),
  z.strictObject({
    type: z.literal('relay.frame'),
    peerId: z.string().min(1).max(64),
    payload: z.string().min(1).max(REMOTE_MAX_FRAME_BYTES),
  }),
  z.strictObject({
    type: z.literal('relay.disconnect_peer'),
    peerId: z.string().min(1).max(64),
    reason: z.enum(['explicit', 'timeout', 'protocol', 'incompatible_version']).optional(),
  }),
])
export type RemoteRelayClientMessage = z.infer<typeof remoteRelayClientMessageSchema>

/** Relay control-plane wire messages (Relay -> Host/Client). */
export const remoteRelayServerMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('relay.challenge'),
    version: z.literal(REMOTE_RELAY_WIRE_VERSION),
    challenge: remoteBase64Url32Schema,
    timestampMs: z.number().int().positive(),
    relayOrigin: z.string().min(1).max(512),
    maxFrameBytes: z.number().int().positive(),
  }),
  z.strictObject({
    type: z.literal('relay.host_registered'),
    hostId: remoteDeviceIdSchema,
  }),
  z.strictObject({
    type: z.literal('relay.pair_opened'),
    pairingSlotId: remotePairingSlotIdSchema,
    expiresAtMs: z.number().int().positive(),
  }),
  z.strictObject({
    type: z.literal('relay.pair_relay'),
    pairingSlotId: remotePairingSlotIdSchema,
    clientTempId: z.string().min(1).max(64),
    payload: z
      .string()
      .min(2)
      .max(16 * 1024),
  }),
  z.strictObject({
    type: z.literal('relay.client_connected'),
    peerId: z.string().min(1).max(64),
    clientId: remoteDeviceIdSchema,
    payload: z
      .string()
      .min(2)
      .max(16 * 1024),
  }),
  z.strictObject({
    type: z.literal('relay.frame'),
    peerId: z.string().min(1).max(64),
    payload: z.string().min(1).max(REMOTE_MAX_FRAME_BYTES),
  }),
  z.strictObject({
    type: z.literal('relay.peer_disconnected'),
    peerId: z.string().min(1).max(64),
    reason: z.string().max(120),
  }),
  z.strictObject({
    type: z.literal('relay.error'),
    code: z.enum([
      'UNAUTHORIZED',
      'HOST_NOT_ALLOWED',
      'HOST_OFFLINE',
      'PAIR_SLOT_NOT_FOUND',
      'PAIR_SLOT_BUSY',
      'RATE_LIMITED',
      'QUOTA_EXCEEDED',
      'MONTHLY_LIMIT_EXCEEDED',
      'BAD_FRAME',
    ]),
    message: z.string().max(240),
  }),
])
export type RemoteRelayServerMessage = z.infer<typeof remoteRelayServerMessageSchema>

/** Encrypted application-layer messages exchanged inside AES-256-GCM AEAD frames. */
export const remoteEncryptedAppMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('rpc.request'),
    requestId: z.string().uuid(),
    method: z.string().min(1).max(96),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    kind: z.literal('rpc.response'),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    value: z.unknown().optional(),
    error: z
      .strictObject({
        code: z.string().min(1).max(64),
        message: z.string().max(2048),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('rpc.cancel'),
    requestId: z.string().uuid(),
  }),
  z.strictObject({
    kind: z.literal('push.conversation_patch'),
    patch: conversationPatchSchema,
    progress: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('push.conversation_patch_batch'),
    items: z
      .array(
        z.strictObject({
          patch: conversationPatchSchema,
          progress: z.boolean(),
        }),
      )
      .min(1)
      .max(64),
  }),
  z.strictObject({
    kind: z.literal('push.session_catalog'),
    event: sessionCatalogPushEventSchema,
  }),
  z.strictObject({
    kind: z.literal('push.runtime_preparation_invalidated'),
    event: runtimePreparationInvalidatedEventSchema,
  }),
  z.strictObject({
    kind: z.literal('push.image_prefetch_chunk'),
    sessionId: z.string().uuid(),
    imageId: z.string().uuid(),
    variant: z.enum(['original', 'thumbnail']),
    offset: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative().max(REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES),
    mimeType: z.string().min(1).max(128),
    chunkBase64: z.string().max(REMOTE_MAX_FRAME_BYTES),
    done: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('session.ping'),
    sentAtMs: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal('session.pong'),
    sentAtMs: z.number().int().positive(),
  }),
])
export type RemoteEncryptedAppMessage = z.infer<typeof remoteEncryptedAppMessageSchema>

/**
 * Calibrated default-deny RPC whitelist for Remote Control V1.
 * Allows paired devices full project-level and session-level parity (including project defaults,
 * session groups, pins, project/session archive & restore, and two-phase permanent session deletion),
 * while strictly excluding host-global settings, arbitrary directory registration, file pickers,
 * external editors, terminal writes, arbitrary project-script execution, and owner-release bypasses.
 */
export const REMOTE_ALLOWED_RPC_METHOD_LIST = [
  // Sanitized synthesized startup readiness (hides executablePath on Host)
  'runtime-preparation.get.request',
  'default-session-settings.get.request',
  'project-session-defaults.get.request',
  'project-session-defaults.save.request',
  'project-session-defaults.reset.request',
  // Projects & sessions catalog / navigation / organization / lifecycle
  'project-catalog.get.request',
  'project-context.read.request',
  'project-catalog.rename.request',
  'project-catalog.archive.request',
  'project-catalog.restore.request',
  'session-worktree.inspect-main.request',
  'session-worktree.inspect-exit.request',
  'project-worktrees.list.request',
  'workspace-archive.prepare.request',
  'workspace-archive.read.request',
  'workspace-archive.cancel.request',
  'native-session.resolve.request',
  'session-catalog.get.request',
  'session-page.get.request',
  'session-groups.get.request',
  'session-group.get.request',
  'session-membership.get.request',
  'session-navigation.locate.request',
  'session-creation.state.request',
  'session-creation.prepare.request',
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
  'session-settings.get.request',
  'session-settings.save.request',
  'session-permission.save.request',
  'session-speed.save.request',
  'session-lead-model.save.request',
  'session.fork.request',
  // Conversation streaming, messaging, collaboration, delegations & native approvals
  'workspace.deactivate.request',
  'conversation.interests.request',
  'conversation.get.request',
  'conversation.send.request',
  'conversation.input.request',
  'conversation.image.write.request',
  'conversation.image.read.request',
  'conversation.stop.request',
  'conversation.recover-occupied-context.request',
  'conversation.returned-input.request',
  'conversation.usage.get.request',
  'conversation.breaker.respond.request',
  'conversation.queue.steer.request',
  'conversation.queue.return.request',
  'conversation.queue.remove.request',
  'conversation.queue.resume.request',
  'conversation.queue.enabled.request',
  'conversation.resolve-lead-handoff.request',
  'collaboration.action.request',
  'delegation.respond.request',
  'delegation.policy.revoke.request',
  'native-permission.respond.request',
  'native-input.read.request',
  'native-input.respond.request',
  'native-input.opened.request',
  // Comments, skills & side chats
  'comment-draft.save.request',
  'comment-draft.remove.request',
  'comment-source.resolve.request',
  'universal-skills.list.request',
  'universal-skill-preview.read.request',
  'skills.read.request',
  'skills.cancel.request',
  'skill-document.read.request',
  'skill-document.cancel.request',
  'side-chat.create.request',
  'side-chat.create-receipt.request',
  'side-chat.list.request',
  'side-chat.discard-empty.request',
  'side-chat.sync-main.request',
  'side-chat.sync-main-receipt.request',
  // Workspace files (strictly workspaceOnly + sensitive-file deny), diffs, checkpoints & worktree delivery
  'project-file.read.request',
  'project-image.read.request',
  'project-image.chunk.request',
  'project-preview.cancel.request',
  'workspace-changes.read.request',
  'workspace-changes.file-read.request',
  'workspace-changes.undo.request',
  'session-checkpoints.list.request',
  'session-checkpoints.preview-restore.request',
  'session-checkpoints.restore.request',
  'session-checkpoints.restore-and-fork.request',
  'session-change-steps.list.request',
  'workspace-changes.read-line-origins.request',
  'session-diff.read.request',
  'session-diff.file-read.request',
  'working-tree-diff.read.request',
  'working-tree-diff.file-read.request',
  'project-directory.list.request',
  'code-trail.read.request',
  'code-review-decisions.list.request',
  'code-review-decisions.set.request',
  'code-review-decisions.clear.request',
  'workspace-hunk.reject.request',
  'workspace-symbol.definitions.request',
  'session-worktree.bind.request',
  'session-worktree.recreate.request',
  'worktree-delivery.inspect.request',
  'worktree-delivery.commit.request',
  'worktree-delivery.squash-merge.request',
  'worktree-delivery.undo-merge.request',
  // Search, usage & read-only terminal inspection
  'workspace-search.query.request',
  'workspace-search.files.request',
  'workspace-search.conversations.request',
  'workspace-search.conversation-preview.request',
  'provider-usage.get.request',
  'provider-usage.refresh.request',
  'provider-usage.cancel.request',
  'terminal.capabilities.request',
  'terminal.list.request',
  'terminal.remote-view.request',
  'terminal.claim-control.request',
  'terminal.create.request',
  'terminal.write.request',
  'terminal.resize.request',
  'terminal.close.request',
  'terminal.tail.request',
  'project-scripts.list.request',
  'project-scripts.run.request',
] as const

export type RemoteAllowedRpcMethod = (typeof REMOTE_ALLOWED_RPC_METHOD_LIST)[number]

export const REMOTE_ALLOWED_RPC_METHODS = new Set<string>(REMOTE_ALLOWED_RPC_METHOD_LIST)

/** Remote RPC methods whose success value is a `ConversationPatch`. */
export const REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST = [
  'conversation.send.request',
  'conversation.stop.request',
  'conversation.recover-occupied-context.request',
  'conversation.returned-input.request',
  'conversation.queue.steer.request',
  'conversation.queue.return.request',
  'conversation.queue.remove.request',
  'conversation.queue.resume.request',
  'conversation.queue.enabled.request',
  'conversation.resolve-lead-handoff.request',
  'collaboration.action.request',
  'delegation.respond.request',
  'delegation.policy.revoke.request',
  'native-permission.respond.request',
  'native-input.respond.request',
  'native-input.opened.request',
  'comment-draft.save.request',
  'comment-draft.remove.request',
  'workspace-changes.undo.request',
] as const satisfies readonly RemoteAllowedRpcMethod[]

export const REMOTE_CONVERSATION_PATCH_RPC_METHODS = new Set<string>(
  REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST,
)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

const REMOTE_PROJECT_PREVIEW_PATH_METHODS = new Set<string>([
  'project-file.read.request',
  'project-image.read.request',
])

const REMOTE_WORKSPACE_PATH_METHODS = new Set<string>([
  'workspace-changes.read-line-origins.request',
  'workspace-hunk.reject.request',
  'working-tree-diff.file-read.request',
  'session-diff.file-read.request',
  'workspace-changes.file-read.request',
])

const REMOTE_WORKSPACE_PATH_FIELDS = new Map<string, string>([
  ['workspace-changes.undo.request', 'path'],
  ['code-review-decisions.set.request', 'filePath'],
  ['code-review-decisions.clear.request', 'filePath'],
  ['workspace-symbol.definitions.request', 'fromPath'],
  ['project-directory.list.request', 'relativePath'],
  ['working-tree-diff.read.request', 'lookupPath'],
  ['session-diff.read.request', 'lookupPath'],
])
const REMOTE_TOP_LEVEL_OWNER_KEY_METHODS = new Set<string>([
  'conversation.input.request',
  'conversation.image.write.request',
  'conversation.image.read.request',
  'conversation.send.request',
  'side-chat.sync-main.request',
  'terminal.list.request',
  'terminal.remote-view.request',
  'terminal.claim-control.request',
  'terminal.create.request',
  'terminal.write.request',
  'terminal.resize.request',
  'project-scripts.run.request',
])

const REMOTE_INPUT_OWNER_ID_METHODS = new Set<string>([
  'provider-usage.refresh.request',
  'provider-usage.cancel.request',
])

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(?:rc|\..+)?$/iu,
  /^\.git-credentials$/iu,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/iu,
  /^credentials(?:\.json)?$/iu,
  /^auth\.json$/iu,
  /^\.npmrc$/iu,
  /^\.netrc$/iu,
  /^\.pypirc$/iu,
  /^\.dockercfg$/iu,
  /^shadow$/iu,
  /^master\.passwd$/iu,
  /^sudoers$/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/iu,
]

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|\/)\.git\/(?:config|credentials|hooks(?:\/|$))/iu,
  /(?:^|\/)\.ssh(?:\/|$)/iu,
  /(?:^|\/)\.aws(?:\/|$)/iu,
  /(?:^|\/)\.gnupg(?:\/|$)/iu,
  /(?:^|\/)\.kube(?:\/|$)/iu,
  /(?:^|\/)\.docker(?:\/|$)/iu,
  /(?:^|\/)(?:private\/)?etc\/(?:passwd|shadow|master\.passwd|sudoers|ssh(?:\/|$)|ssl\/private(?:\/|$))/iu,
  /(?:^|\/)windows\/system32\/config(?:\/|$)/iu,
  /^proc\//iu,
  /^sys\//iu,
]

/**
 * Single-source-of-truth sensitive path check for both pre-audit and post-`realpath`
 * enforcement on Host (relative or absolute local paths).
 */
export function isRemoteSensitivePath(rawPath: string): boolean {
  const slashNormalized = rawPath.trim().replaceAll('\\', '/')
  if (!slashNormalized) return false
  const body = /^[A-Za-z]:\//u.test(slashNormalized)
    ? slashNormalized.slice(3)
    : slashNormalized.startsWith('/')
      ? slashNormalized.slice(1)
      : slashNormalized.replace(/^\.\//u, '')
  if (!body) return false
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(body))) return true
  const baseName = body.split('/').findLast(Boolean) ?? ''
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))
}

export const remoteProjectImageChunkInputSchema = z.strictObject({
  streamId: z.string().uuid(),
  offset: z.number().int().nonnegative().max(PROJECT_IMAGE_STREAM_BYTES),
  length: z.number().int().positive().max(REMOTE_PROJECT_IMAGE_CHUNK_BYTES),
})
export type RemoteProjectImageChunkInput = z.infer<typeof remoteProjectImageChunkInputSchema>

export const remoteProjectImageChunkResultSchema = z.strictObject({
  streamId: z.string().uuid(),
  offset: z.number().int().nonnegative().max(PROJECT_IMAGE_STREAM_BYTES),
  totalBytes: z.number().int().positive().max(PROJECT_IMAGE_STREAM_BYTES),
  dataBase64: z.string().max(Math.ceil((REMOTE_PROJECT_IMAGE_CHUNK_BYTES * 4) / 3) + 16),
  eof: z.boolean(),
})
export type RemoteProjectImageChunkResult = z.infer<typeof remoteProjectImageChunkResultSchema>

/**
 * Lexically validates a remote workspace file path before it reaches Host `ProjectFileReader`.
 * Blocks absolute paths, URI schemes (`file:`), UNC paths, null bytes, `..` traversal,
 * and sensitive credential/key files (`.env*`, `.git/config`, `*.pem`, `id_ed25519`, etc.).
 */
export function validateRemoteWorkspaceRelativePath(
  rawPath: unknown,
):
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'File path must be a relative workspace path string.' }
  }
  const trimmed = rawPath.trim()
  if (rawPath !== trimmed) return { ok: false, reason: 'Invalid workspace path.' }
  if (!trimmed || trimmed.length > 1024 || /[\0\r\n%?#]/u.test(trimmed)) {
    return {
      ok: false,
      reason: 'File path contains forbidden control, encoded, or query characters or is empty.',
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    return {
      ok: false,
      reason: 'URI schemes and Windows drive paths are forbidden over remote control.',
    }
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.startsWith('~')) {
    return {
      ok: false,
      reason: 'Absolute or home-relative paths are forbidden over remote control.',
    }
  }
  const slashNormalized = trimmed.replaceAll('\\', '/').replace(/^\.\//u, '')
  const segments = slashNormalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return {
      ok: false,
      reason: 'Path traversal and empty segments are forbidden over remote control.',
    }
  }
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(slashNormalized))) {
    return {
      ok: false,
      reason: 'Access to sensitive repository or credential paths is blocked remotely.',
    }
  }
  const baseName = segments.at(-1) ?? ''
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    return {
      ok: false,
      reason: 'Access to sensitive environment or key files is blocked remotely.',
    }
  }
  return { ok: true, normalized: slashNormalized }
}

const FORBIDDEN_ENCODED_PATH_SEQUENCE_RE = /%(?:00|0a|0d|2e|2f|5c)/iu

/**
 * Validates a remote read-only preview path (`project-file.read.request` / `project-image.read.request`).
 * Permits either a valid workspace-relative path OR a structurally safe local `file:///` / absolute path
 * that Host Utility must then match against the same Project's allowlisted roots (never probing unmatched
 * paths on disk). Always blocks UNC/device paths, home-relative paths, non-`file:` schemes, traversal,
 * encoded separator/dot tricks, query/fragment injection, and sensitive credential/key files.
 */
export function validateRemoteProjectPreviewPath(
  rawPath: unknown,
):
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'File path must be a path string.' }
  }
  const trimmed = rawPath.trim()
  if (rawPath !== trimmed) return { ok: false, reason: 'Invalid workspace path.' }
  if (!trimmed || trimmed.length > 4096 || /[\0\r\n?#]/u.test(trimmed)) {
    return {
      ok: false,
      reason: 'File path contains forbidden control or query characters or is empty.',
    }
  }
  if (isUncOrDevicePath(trimmed) || trimmed.startsWith('~')) {
    return {
      ok: false,
      reason: 'Network share, device, and home-relative paths are forbidden over remote control.',
    }
  }

  const isFileUrl = /^file:/iu.test(trimmed)
  const isWinAbs = /^[A-Za-z]:[\\/]/u.test(trimmed)
  const isPosixAbs = trimmed.startsWith('/') && !trimmed.startsWith('//')

  if (!isFileUrl && !isWinAbs && !isPosixAbs) {
    return validateRemoteWorkspaceRelativePath(trimmed)
  }

  let checkPath: string
  if (isFileUrl) {
    if (!/^file:\/\/(?:localhost)?\//iu.test(trimmed)) {
      return {
        ok: false,
        reason: 'Only local file:/// URLs are permitted for same-Project remote previews.',
      }
    }
    if (FORBIDDEN_ENCODED_PATH_SEQUENCE_RE.test(trimmed)) {
      return {
        ok: false,
        reason: 'Encoded path separators or traversal sequences are forbidden over remote control.',
      }
    }
    const rawPathname = trimmed.replace(/^file:\/\/(?:localhost)?/iu, '')
    try {
      checkPath = decodeURIComponent(rawPathname)
    } catch {
      return {
        ok: false,
        reason: 'File URL contains invalid percent-encoding.',
      }
    }
    if (/[\0\r\n]/u.test(checkPath)) {
      return {
        ok: false,
        reason: 'File URL decodes to forbidden control characters.',
      }
    }
    if (/^\/[A-Za-z]:[\\/]/u.test(checkPath)) {
      checkPath = checkPath.slice(1)
    }
  } else {
    if (trimmed.includes('%')) {
      return {
        ok: false,
        reason: 'Encoded characters are forbidden in literal remote paths.',
      }
    }
    if (isPosixAbs && trimmed.includes('\\')) {
      return {
        ok: false,
        reason: 'Backslashes are forbidden in POSIX remote paths.',
      }
    }
    checkPath = trimmed
  }

  if (isUncOrDevicePath(checkPath) || hasWindowsReservedDeviceSegment(checkPath)) {
    return {
      ok: false,
      reason: 'Network share or system device paths are forbidden over remote control.',
    }
  }

  const slashNormalized = checkPath.replaceAll('\\', '/')
  const bodyAfterRoot = /^[A-Za-z]:\//u.test(slashNormalized)
    ? slashNormalized.slice(3)
    : slashNormalized.startsWith('/')
      ? slashNormalized.slice(1)
      : ''
  const segments = bodyAfterRoot.split('/')
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return {
      ok: false,
      reason: 'Path traversal and empty segments are forbidden over remote control.',
    }
  }
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(bodyAfterRoot))) {
    return {
      ok: false,
      reason: 'Access to sensitive repository or credential paths is blocked remotely.',
    }
  }
  const baseName = segments.at(-1) ?? ''
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    return {
      ok: false,
      reason: 'Access to sensitive environment or key files is blocked remotely.',
    }
  }
  return { ok: true, normalized: trimmed }
}

export type RemoteRpcAuditResult =
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | { readonly ok: false; readonly code: 'FORBIDDEN' | 'VALIDATION'; readonly message: string }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.fromEntries(Object.entries(value))
}

function unwrapInputRecord(payload: Record<string, unknown>): Record<string, unknown> {
  return asRecord(payload.input) ?? { ...payload }
}

function wrapInputRecord(
  originalPayload: Record<string, unknown>,
  updatedInput: Record<string, unknown>,
): Record<string, unknown> {
  const nested = originalPayload.input
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return { ...originalPayload, input: updatedInput }
  }
  return updatedInput
}

/**
 * Enforces the default-deny whitelist and Host remote security invariants:
 * 1) Workspace-only relative paths + secret denylist across all file/diff/comment RPCs
 * 2) Host-global settings & arbitrary host directory registration blocked by default-deny
 *    (paired devices may manage project-level defaults, archive/restore, and two-phase session deletion)
 * 3) Unspecified `worktreeDisposition` on `session.archive.request` / `session.delete.confirm.request` normalized to `keep`
 * 4) Server-owned UUID `connOwnerKey` injected (client-supplied `ownerKey`/`ownerId` ignored)
 * 5) Host-local / arbitrary-exec methods rejected by default-deny
 *
 * Paired devices may create/switch Full access Sessions via the standard `confirmedFullAccess` flow.
 */
export function auditRemoteRpcRequest(
  method: string,
  rawPayload: Record<string, unknown> | undefined,
  connOwnerKey: string,
): RemoteRpcAuditResult {
  if (!UUID_RE.test(connOwnerKey)) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: 'Host connection owner key must be a valid UUID.',
    }
  }
  if (!REMOTE_ALLOWED_RPC_METHODS.has(method)) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: `Remote RPC method "${method}" is not permitted.`,
    }
  }
  if (method === 'workspace.deactivate.request') {
    return { ok: true, payload: {} }
  }
  const basePayload: Record<string, unknown> = rawPayload ? { ...rawPayload } : {}

  // Guard 1a: Read-only same-Project preview paths (relative or controlled absolute/file:/// verified on Host)
  if (REMOTE_PROJECT_PREVIEW_PATH_METHODS.has(method)) {
    const input = unwrapInputRecord(basePayload)
    const checked = validateRemoteProjectPreviewPath(input.path)
    if (!checked.ok) {
      return { ok: false, code: 'FORBIDDEN', message: checked.reason }
    }
    input.path = checked.normalized
    if (method === 'project-file.read.request') {
      input.workspaceOnly = true
    }
    return { ok: true, payload: wrapInputRecord(basePayload, input) }
  }

  // Guard 1b: Strict current-workspace relative paths across diff/undo/change-file RPCs
  if (REMOTE_WORKSPACE_PATH_METHODS.has(method)) {
    const input = unwrapInputRecord(basePayload)
    const checked = validateRemoteWorkspaceRelativePath(input.path)
    if (!checked.ok) {
      return { ok: false, code: 'FORBIDDEN', message: checked.reason }
    }
    input.path = checked.normalized
    return { ok: true, payload: wrapInputRecord(basePayload, input) }
  }

  const field = REMOTE_WORKSPACE_PATH_FIELDS.get(method)
  if (field) {
    const input = unwrapInputRecord(basePayload)
    const path = input[field]
    const required = method === 'code-review-decisions.set.request' || field === 'fromPath'
    const root = field === 'relativePath' && path === ''
    if (required || (path !== undefined && !root)) {
      const checked = validateRemoteWorkspaceRelativePath(path)
      if (!checked.ok) {
        return { ok: false, code: 'FORBIDDEN', message: checked.reason }
      }
      input[field] = checked.normalized
    }
    return { ok: true, payload: wrapInputRecord(basePayload, input) }
  }

  if (method === 'comment-draft.save.request') {
    const input = unwrapInputRecord(basePayload)
    const anchor = asRecord(input.anchor)
    if (anchor && anchor.type === 'file') {
      const checked = validateRemoteWorkspaceRelativePath(anchor.path)
      if (!checked.ok) {
        return { ok: false, code: 'FORBIDDEN', message: checked.reason }
      }
      anchor.path = checked.normalized
      input.anchor = anchor
    }
    return { ok: true, payload: wrapInputRecord(basePayload, input) }
  }

  // Guard 2: Normalize default worktreeDisposition ('keep') when unspecified on session archive/delete
  if (method === 'session.archive.request' || method === 'session.delete.confirm.request') {
    const input = unwrapInputRecord(basePayload)
    if (input.worktreeDisposition === undefined) {
      input.worktreeDisposition = 'keep'
    }
    return { ok: true, payload: wrapInputRecord(basePayload, input) }
  }

  // Guard 4: Always bind owner-scoped calls strictly to Host's `connOwnerKey`
  if (REMOTE_TOP_LEVEL_OWNER_KEY_METHODS.has(method)) {
    return { ok: true, payload: { ...basePayload, ownerKey: connOwnerKey } }
  }

  if (REMOTE_INPUT_OWNER_ID_METHODS.has(method)) {
    const input = unwrapInputRecord(basePayload)
    input.ownerId = connOwnerKey
    return { ok: true, payload: wrapInputRecord(basePayload, input) }
  }

  return { ok: true, payload: basePayload }
}
