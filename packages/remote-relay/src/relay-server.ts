import type { Duplex } from 'node:stream'

import { verifyRelayHostAuth } from '#crypto'
import { acceptWebSocketUpgrade, MinimalWebSocket, rejectHttpUpgrade } from '#ws-server'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'

/** Relay control-plane wire version (`/healthz`, `relay.challenge`, `relay.host_register`), decoupled from E2EE peer protocol versions. */
export const RELAY_WIRE_VERSION = 3 as const
export const RELAY_BROWSER_AUTH_SUBPROTOCOL = 'pact-relay.v2.auth' as const
const PROTOCOL_VERSION = RELAY_WIRE_VERSION
const MAX_TOKEN_AUTH_BYTES = 1024
const DEFAULT_TOKEN_AUTH_TIMEOUT_MS = 5_000
const MAX_FRAME_BYTES = 512 * 1024
// Envelope overhead around a 512 KiB ciphertext payload
const MAX_WS_MESSAGE_BYTES = MAX_FRAME_BYTES + 8 * 1024
const MAX_SOCKET_BACKPRESSURE_BYTES = 2 * 1024 * 1024
const MAX_GLOBAL_ROOMS = 1024
const MAX_GLOBAL_CONNECTIONS = 4096
const MAX_CONNECTIONS_PER_IP_PREFIX = 32
const UNAUTHENTICATED_HANDSHAKE_TIMEOUT_MS = 15_000
const MAX_CLIENTS_PER_ROOM = 4
const MAX_ROOMS_PER_IP_PREFIX = 4
const MAX_GLOBAL_PAIRING_SLOTS = 256
const MAX_PAIRING_TTL_MS = 5 * 60 * 1000
const MIN_PAIRING_TTL_MS = 10_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
const ROOM_BUCKET_RATE_BYTES_PER_SEC = 1024 * 1024 // 1 MiB/s steady
const ROOM_BUCKET_BURST_BYTES = 12 * 1024 * 1024 // 12 MiB burst shared by all peers

const DEVICE_ID_RE = /^[a-f0-9]{32}$/u
const PAIRING_SLOT_RE = /^[A-Za-z0-9_-]{22}$/u
const HOST_HEADER_RE = /^(?:\[[a-fA-F0-9:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/u

export interface RemoteRelayOptions {
  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly path?: string | undefined
  readonly relayOrigin?: string | undefined
  readonly relayToken?: string | undefined
  readonly allowedWebOrigins?: ReadonlySet<string> | undefined
  readonly tokenAuthTimeoutMs?: number | undefined
  readonly allowedHostIds?: ReadonlySet<string> | undefined
  readonly maxMonthlyBytes?: number | undefined
  /** Optional path for persisting ONLY `{ month, bytes, tripped }` monthly egress counter across restarts. */
  readonly usageStateFile?: string | undefined
  readonly trustProxy?: boolean | undefined
  readonly heartbeatIntervalMs?: number | undefined
  readonly unauthenticatedTimeoutMs?: number | undefined
  readonly maxGlobalConnections?: number | undefined
  readonly maxConnectionsPerIpPrefix?: number | undefined
  readonly now?: (() => number) | undefined
  readonly onWarning?: ((message: string) => void) | undefined
}

export interface RemoteRelayMetrics {
  readonly rooms: number
  readonly pairingSlots: number
  readonly monthlyKey: string
  readonly monthlyBytesUsed: number
  readonly monthlyBytesLimit: number | null
  readonly monthlyTripped: boolean
}

export interface RemoteRelayHandle {
  readonly server: Server
  readonly port: number
  readonly host: string
  readonly url: string
  getMetrics(): RemoteRelayMetrics
  close(): Promise<void>
}

interface TokenBucket {
  tokens: number
  lastRefillMs: number
}

function binaryPrefix(peerId: string): Buffer {
  const prefix = Buffer.allocUnsafe(2 + peerId.length)
  prefix[0] = 1
  prefix[1] = peerId.length
  prefix.write(peerId, 2, 'ascii')
  return prefix
}

interface HostRoom {
  readonly hostPrefix: Buffer
  readonly hostId: string
  readonly socket: MinimalWebSocket
  readonly ipPrefix: string
  readonly clients: Map<string, { readonly clientId: string; readonly socket: MinimalWebSocket }>
  readonly bucket: TokenBucket
}

interface PairingSlot {
  readonly pairingSlotId: string
  readonly hostId: string
  readonly hostSocket: MinimalWebSocket
  readonly expiresAtMs: number
  clientTempId?: string | undefined
  clientSocket?: MinimalWebSocket | undefined
}

interface ConnectionState {
  readonly id: string
  readonly socket: MinimalWebSocket
  readonly ipPrefix: string
  challenge: string
  challengeIssuedAtMs: number
  alive: boolean
  role: 'awaiting_token' | 'unauthenticated' | 'host' | 'client' | 'pairing_client'
  hostId?: string | undefined
  peerId?: string | undefined
  peerPrefix?: Buffer
  pairingSlotId?: string | undefined
  clientTempId?: string | undefined
}

export function parseByteLimit(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$/iu.exec(trimmed)
  if (!match) {
    throw new Error(`Invalid byte limit format: "${raw}". Expected e.g. 20GiB, 500MiB, or bytes.`)
  }
  const value = Number(match[1])
  const unit = (match[2] ?? 'b').toLowerCase()
  const multipliers: Record<string, number> = {
    b: 1,
    kb: 1_000,
    kib: 1024,
    mb: 1_000 ** 2,
    mib: 1024 ** 2,
    gb: 1_000 ** 3,
    gib: 1024 ** 3,
    tb: 1_000 ** 4,
    tib: 1024 ** 4,
  }
  const bytes = Math.floor(value * (multipliers[unit] ?? 1))
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`Byte limit must be a positive safe integer: "${raw}".`)
  }
  return bytes
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

function normalizeWebOrigin(value: string): string | undefined {
  // Require a bare authority before URL parsing can discard paths, credentials or delimiters.
  if (!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/iu.test(value)) return undefined
  const url = URL.parse(value)
  if (!url || url.port === '0') return undefined
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    return undefined
  }
  return url.origin
}

function normalizeAllowedWebOrigins(entries: Iterable<string>): Set<string> {
  const origins = new Set<string>()
  for (const entry of entries) {
    const origin = normalizeWebOrigin(entry)
    if (!origin) throw new Error('Invalid origin in PACT_RELAY_ALLOWED_WEB_ORIGINS.')
    origins.add(origin)
  }
  return origins
}

export function parseAllowedWebOrigins(raw: string | undefined): Set<string> | undefined {
  if (!raw?.trim()) return undefined
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (entries.length === 0) throw new Error('Missing origin in PACT_RELAY_ALLOWED_WEB_ORIGINS.')
  return normalizeAllowedWebOrigins(entries)
}

function checkTokenAuth(
  text: string,
  expectedTokenDigest: Buffer | undefined,
): boolean | 'incompatible' {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return false
  }
  if (
    !isRecord(value) ||
    value.type !== 'relay.auth' ||
    typeof value.token !== 'string' ||
    value.token.length > 256 ||
    /[\p{Cc}\s]/u.test(value.token) ||
    Object.keys(value).length !== 3
  ) {
    return false
  }
  if (expectedTokenDigest && !timingSafeEqual(hashToken(value.token), expectedTokenDigest))
    return false
  return value.version === PROTOCOL_VERSION ? true : 'incompatible'
}

function extractClientToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim())
    if (match?.[1]) return match[1]
  }
  const headerToken = req.headers['x-pact-relay-token']
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim()
  }
  return undefined
}

function extractSafeRequestPath(rawUrl: string | undefined): string | undefined {
  const input = rawUrl ?? '/'
  if (input.length === 0 || input.length > 2048 || /[\r\n\p{Cc}]/u.test(input)) return undefined
  if (input.startsWith('//')) return undefined
  if (input.startsWith('/')) {
    const q = input.indexOf('?')
    const pathOnly = q >= 0 ? input.slice(0, q) : input
    return pathOnly.replace(/\/+$/u, '') || '/'
  }
  try {
    const parsed = new URL(input)
    return parsed.pathname.replace(/\/+$/u, '') || '/'
  } catch {
    return undefined
  }
}

function expandIpv6Hextets(rawIp: string): number[] | undefined {
  const zoneIdx = rawIp.indexOf('%')
  const ip = zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp
  const parts = ip.split('::')
  if (parts.length > 2) return undefined
  const left = parts[0] ? parts[0].split(':') : []
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : []
  // Handle embedded IPv4 tail (e.g. ::ffff:192.0.2.128)
  const lastRight = right.at(-1)
  if (lastRight && lastRight.includes('.')) {
    const v4 = lastRight.split('.').map(Number)
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return undefined
    right.pop()
    right.push(((v4[0]! << 8) | v4[1]!).toString(16), ((v4[2]! << 8) | v4[3]!).toString(16))
  }
  const missing = 8 - (left.length + right.length)
  if ((parts.length === 1 && missing !== 0) || missing < 0) return undefined
  const full = [...left, ...Array.from<string>({ length: missing }).fill('0'), ...right]
  const nums = full.map((g) => (/^[0-9a-f]{1,4}$/iu.test(g) ? Number.parseInt(g, 16) : Number.NaN))
  if (nums.length !== 8 || nums.some((n) => Number.isNaN(n))) return undefined
  return nums
}

function formatNormalizedPrefix(rawIp: string): string | undefined {
  const trimmed = rawIp.trim()
  if (!trimmed) return undefined
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(trimmed)) {
    const octets = trimmed.split('.').map(Number)
    if (octets.some((n) => n < 0 || n > 255)) return undefined
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`
  }
  const hextets = expandIpv6Hextets(trimmed)
  if (!hextets) return undefined
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) maps onto IPv4 /24 bucket
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const a = (hextets[6]! >> 8) & 0xff
    const b = hextets[6]! & 0xff
    const c = (hextets[7]! >> 8) & 0xff
    return `${String(a)}.${String(b)}.${String(c)}.0/24`
  }
  return `${hextets
    .slice(0, 3)
    .map((h) => h.toString(16).padStart(4, '0'))
    .join(':')}::/48`
}

function normalizeIpPrefix(req: IncomingMessage, trustProxy: boolean): string {
  const socketIp = req.socket.remoteAddress ?? '0.0.0.0'
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for']
    const first =
      typeof forwarded === 'string'
        ? forwarded.split(',')[0]?.trim()
        : Array.isArray(forwarded)
          ? forwarded[0]?.split(',')[0]?.trim()
          : undefined
    const parsedForwarded = first ? formatNormalizedPrefix(first) : undefined
    if (parsedForwarded) return parsedForwarded
  }
  return formatNormalizedPrefix(socketIp) ?? socketIp
}

function utcMonthKey(nowMs: number): string {
  const date = new Date(nowMs)
  return `${String(date.getUTCFullYear())}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

function consumeBucket(bucket: TokenBucket, bytes: number, nowMs: number): boolean {
  const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000)
  bucket.tokens = Math.min(
    ROOM_BUCKET_BURST_BYTES,
    bucket.tokens + elapsedSec * ROOM_BUCKET_RATE_BYTES_PER_SEC,
  )
  bucket.lastRefillMs = nowMs
  if (bucket.tokens < bytes) return false
  bucket.tokens -= bytes
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function sendJson(ws: MinimalWebSocket, payload: Record<string, unknown>): boolean {
  if (!ws.isOpen) return false
  const serialized = JSON.stringify(payload)
  // Billing happens atomically inside MinimalWebSocket's onEnqueueBytes callback ONLY when accepted.
  return ws.sendText(serialized).ok
}

/**
 * Creates a stateless, zero-dependency E2EE WebSocket ciphertext relay server.
 * Zero persistence, zero plaintext inspection, strict token/host/monthly-egress/rate limits.
 */
export async function createRemoteRelayServer(
  options: RemoteRelayOptions = {},
): Promise<RemoteRelayHandle> {
  const listenHost = options.host ?? '127.0.0.1'
  const listenPort = options.port ?? 0
  const wsPath = (options.path ?? '/v1').replace(/\/+$/u, '') || '/v1'
  const expectedTokenDigest = options.relayToken ? hashToken(options.relayToken) : undefined
  const tokenAuthTimeoutMs = options.tokenAuthTimeoutMs ?? DEFAULT_TOKEN_AUTH_TIMEOUT_MS
  const allowedWebOrigins =
    options.allowedWebOrigins && normalizeAllowedWebOrigins(options.allowedWebOrigins)
  const allowedHostIds = options.allowedHostIds
  const maxMonthlyBytes = options.maxMonthlyBytes
  const usageStateFile = options.usageStateFile?.trim() || undefined
  const trustProxy = options.trustProxy === true
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const unauthenticatedTimeoutMs =
    options.unauthenticatedTimeoutMs ?? UNAUTHENTICATED_HANDSHAKE_TIMEOUT_MS
  const maxGlobalConnections = options.maxGlobalConnections ?? MAX_GLOBAL_CONNECTIONS
  const maxConnectionsPerIpPrefix =
    options.maxConnectionsPerIpPrefix ?? MAX_CONNECTIONS_PER_IP_PREFIX
  const nowFn = options.now ?? (() => Date.now())
  const warn = options.onWarning ?? ((msg: string) => console.warn(`[pact-relay] ${msg}`))

  const rooms = new Map<string, HostRoom>()
  const roomsByIpPrefix = new Map<string, number>()
  const connectionsByIpPrefix = new Map<string, number>()
  const pairingSlots = new Map<string, PairingSlot>()
  const connections = new Set<ConnectionState>()

  let currentMonthKey = utcMonthKey(nowFn())
  let monthlyBytesUsed = 0
  let monthlyTripped = false
  let monthlyWarningEmitted = false
  let trippingMonthlyBreaker = false
  let lastQueuedFlushBytes = 0
  let dirtyGeneration = 0
  let persistedGeneration = 0
  let flushingPromise: Promise<void> | undefined
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let retryBackoffMs = 1000
  let flushDue = false
  let dirCreated = false
  let closing = false
  let closePromise: Promise<void> | undefined
  let writeSeq = 0
  let persistWarningActive = false

  const warnUsageState = (operation: 'load' | 'persist', error: unknown): void => {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (operation === 'load' && code === 'ENOENT') return
    // Never publish the path, raw JSON or filesystem error message.
    const reason =
      typeof code === 'string' && /^E[A-Z0-9_]{1,31}$/u.test(code)
        ? code
        : error instanceof SyntaxError
          ? 'INVALID_STATE'
          : 'IO_ERROR'
    warn(
      `usage_state_${operation}_failed reason=${reason} month=${currentMonthKey} enforcement=memory`,
    )
  }

  if (usageStateFile) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(usageStateFile, 'utf8'))
      if (
        !isRecord(parsed) ||
        typeof parsed.month !== 'string' ||
        !/^\d{4}-(0[1-9]|1[0-2])$/u.test(parsed.month) ||
        typeof parsed.bytes !== 'number' ||
        !Number.isFinite(parsed.bytes) ||
        parsed.bytes < 0
      )
        throw new SyntaxError('Invalid monthly usage state.')
      if (typeof parsed.tripped !== 'boolean') warnUsageState('load', new SyntaxError())
      if (parsed.month === currentMonthKey) {
        monthlyBytesUsed = Math.floor(parsed.bytes)
        lastQueuedFlushBytes = monthlyBytesUsed
        if (
          maxMonthlyBytes !== undefined &&
          (parsed.tripped === true || monthlyBytesUsed >= maxMonthlyBytes)
        ) {
          monthlyTripped = true
        }
      }
    } catch (error) {
      warnUsageState('load', error)
    }
  }

  // One outstanding snapshot and timer. A new month has its own generation
  // even if its byte count matches the previous month's in-flight snapshot.
  const writeUsage = async (): Promise<boolean> => {
    if (!usageStateFile) return true
    const generation = dirtyGeneration
    const snapshot = { month: currentMonthKey, bytes: monthlyBytesUsed, tripped: monthlyTripped }
    lastQueuedFlushBytes = snapshot.bytes
    const tmp = [usageStateFile, process.pid, ++writeSeq, randomUUID(), 'tmp'].join('.')
    try {
      if (!dirCreated) {
        await mkdir(dirname(usageStateFile), { recursive: true })
        dirCreated = true
      }
      await writeFile(tmp, JSON.stringify(snapshot) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await rename(tmp, usageStateFile)
      persistedGeneration = generation
      retryBackoffMs = 1000
      persistWarningActive = false
      return true
    } catch (error) {
      dirCreated = false
      await unlink(tmp).catch(() => undefined)
      if (!persistWarningActive) warnUsageState('persist', error)
      persistWarningActive = true
      return false
    }
  }

  function scheduleFlush(delayMs: number): void {
    if (closing || flushTimer) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      startFlush()
    }, delayMs)
    flushTimer.unref()
  }

  function startFlush(): void {
    if (closing || dirtyGeneration === persistedGeneration) return
    clearTimeout(flushTimer)
    flushTimer = undefined
    if (flushingPromise) {
      flushDue = true
      return
    }
    flushDue = false
    flushingPromise = writeUsage().then((written) => {
      flushingPromise = undefined
      if (closing || dirtyGeneration === persistedGeneration) return
      if (!written) {
        clearTimeout(flushTimer)
        flushTimer = undefined
        scheduleFlush(retryBackoffMs)
        retryBackoffMs = Math.min(15000, retryBackoffMs * 2)
        return
      }
      if (flushDue) return startFlush()
      return scheduleFlush(1000)
    })
  }

  const persistMonthlyUsage = (force: boolean): void => {
    if (!usageStateFile) return
    dirtyGeneration++
    if (closing || (!force && persistWarningActive && flushTimer)) return
    if (force || Math.abs(monthlyBytesUsed - lastQueuedFlushBytes) >= 256 * 1024) startFlush()
    else scheduleFlush(1000)
  }

  const refreshMonth = (nowMs: number): void => {
    const key = utcMonthKey(nowMs)
    if (key !== currentMonthKey) {
      currentMonthKey = key
      monthlyBytesUsed = 0
      monthlyTripped = false
      monthlyWarningEmitted = false
      persistMonthlyUsage(true)
    }
  }

  const isMonthlyTripped = (nowMs: number): boolean => {
    refreshMonth(nowMs)
    if (maxMonthlyBytes === undefined) return false
    return monthlyTripped || monthlyBytesUsed >= maxMonthlyBytes
  }

  const tripMonthlyCircuitBreaker = (): void => {
    if (trippingMonthlyBreaker) return
    trippingMonthlyBreaker = true
    try {
      monthlyTripped = true
      if (!monthlyWarningEmitted && maxMonthlyBytes !== undefined) {
        monthlyWarningEmitted = true
        warn(
          `Monthly egress circuit breaker tripped (${String(monthlyBytesUsed)} / ${String(maxMonthlyBytes)} bytes for ${currentMonthKey}). Rejecting further relays until next UTC month.`,
        )
      }
      const errPayload = JSON.stringify({
        type: 'relay.error',
        code: 'MONTHLY_LIMIT_EXCEEDED',
        message: 'Relay monthly bandwidth limit exceeded.',
      })
      const snapshot = [...connections]
      for (const activeConn of snapshot) {
        if (activeConn.socket.isOpen) {
          activeConn.socket.sendUnbilledControlText(errPayload)
        }
      }
      // Close non-host sockets first so clients receive 4029 instead of host_disconnected (4001).
      for (const activeConn of snapshot) {
        if (activeConn.role !== 'host' && activeConn.socket.isOpen) {
          activeConn.socket.close(4029, 'Monthly bandwidth limit exceeded')
        }
      }
      for (const activeConn of snapshot) {
        if (activeConn.socket.isOpen) {
          activeConn.socket.close(4029, 'Monthly bandwidth limit exceeded')
        }
      }
    } finally {
      trippingMonthlyBreaker = false
    }
  }

  const chargeMonthlyBytes = (bytes: number, nowMs: number): boolean => {
    refreshMonth(nowMs)
    if (maxMonthlyBytes === undefined) {
      monthlyBytesUsed += bytes
      persistMonthlyUsage(false)
      return true
    }
    if (monthlyTripped || monthlyBytesUsed + bytes > maxMonthlyBytes) {
      if (!monthlyTripped) {
        monthlyTripped = true
        persistMonthlyUsage(true)
      }
      tripMonthlyCircuitBreaker()
      return false
    }
    monthlyBytesUsed += bytes
    if (monthlyBytesUsed >= maxMonthlyBytes) {
      monthlyTripped = true
      persistMonthlyUsage(true)
    } else {
      persistMonthlyUsage(false)
    }
    return true
  }

  const pruneExpiredPairingSlots = (nowMs: number): void => {
    for (const [slotId, slot] of pairingSlots) {
      if (nowMs >= slot.expiresAtMs) {
        pairingSlots.delete(slotId)
        sendJson(slot.hostSocket, {
          type: 'relay.peer_disconnected',
          peerId: slot.pairingSlotId,
          reason: 'pairing_slot_expired',
        })
        slot.clientSocket?.close(4008, 'Pairing slot expired')
      }
    }
  }

  const physicalConnections = new Set<ConnectionState>()

  const releasePhysicalSlot = (conn: ConnectionState): void => {
    if (physicalConnections.delete(conn)) {
      const nextConnCount = (connectionsByIpPrefix.get(conn.ipPrefix) ?? 1) - 1
      if (nextConnCount <= 0) connectionsByIpPrefix.delete(conn.ipPrefix)
      else connectionsByIpPrefix.set(conn.ipPrefix, nextConnCount)
    }
  }

  function evictRoomClient(
    room: HostRoom,
    peerId: string,
    expectedSocket: MinimalWebSocket,
    reason: string,
    closeClient?: { code: number; reason: string },
  ): void {
    if (room.clients.get(peerId)?.socket !== expectedSocket) return
    room.clients.delete(peerId)
    if (closeClient) expectedSocket.close(closeClient.code, closeClient.reason)
    if (
      !trippingMonthlyBreaker &&
      !monthlyTripped &&
      !sendJson(room.socket, { type: 'relay.peer_disconnected', peerId, reason }) &&
      room.socket.isOpen
    )
      room.socket.close(4008, 'Host control buffer full')
  }

  const releaseConnection = (conn: ConnectionState): void => {
    connections.delete(conn)
    if (conn.role === 'host' && conn.hostId) {
      const existing = rooms.get(conn.hostId)
      if (existing && existing.socket === conn.socket) {
        rooms.delete(conn.hostId)
        const nextCount = (roomsByIpPrefix.get(existing.ipPrefix) ?? 1) - 1
        if (nextCount <= 0) roomsByIpPrefix.delete(existing.ipPrefix)
        else roomsByIpPrefix.set(existing.ipPrefix, nextCount)
        for (const [, client] of existing.clients) {
          sendJson(client.socket, {
            type: 'relay.peer_disconnected',
            peerId: existing.hostId,
            reason: 'host_disconnected',
          })
          client.socket.close(4001, 'Host disconnected')
        }
        existing.clients.clear()
      }
      for (const [slotId, slot] of pairingSlots) {
        if (slot.hostSocket === conn.socket) {
          pairingSlots.delete(slotId)
          slot.clientSocket?.close(4001, 'Host closed pairing')
        }
      }
      return
    }
    if (conn.role === 'client' && conn.hostId && conn.peerId) {
      const room = rooms.get(conn.hostId)
      if (room) evictRoomClient(room, conn.peerId, conn.socket, 'client_disconnected')
      return
    }
    if (conn.role === 'pairing_client' && conn.pairingSlotId) {
      const slot = pairingSlots.get(conn.pairingSlotId)
      if (slot && slot.clientSocket === conn.socket) {
        pairingSlots.delete(conn.pairingSlotId)
        sendJson(slot.hostSocket, {
          type: 'relay.peer_disconnected',
          peerId: slot.clientTempId ?? slot.pairingSlotId,
          reason: 'pairing_client_disconnected',
        })
      }
    }
  }

  const resolveOriginForRequest = (req: IncomingMessage, boundPort: number): string => {
    if (options.relayOrigin) return options.relayOrigin
    const forwardedProtoHeader = req.headers['x-forwarded-proto']
    const firstProto =
      typeof forwardedProtoHeader === 'string'
        ? forwardedProtoHeader.split(',')[0]?.trim().toLowerCase()
        : Array.isArray(forwardedProtoHeader)
          ? forwardedProtoHeader[0]?.split(',')[0]?.trim().toLowerCase()
          : undefined
    const proto = trustProxy && firstProto === 'https' ? 'wss:' : 'ws:'
    const rawHostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
    const safeHostHeader = HOST_HEADER_RE.test(rawHostHeader)
      ? rawHostHeader
      : `${listenHost}:${String(boundPort)}`
    return `${proto}//${safeHostHeader}${wsPath}`
  }

  let effectivePort = listenPort

  const handleHttp = (req: IncomingMessage, res: ServerResponse): void => {
    const cleanPath = extractSafeRequestPath(req.url)
    if (!cleanPath) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }
    if (req.method === 'GET' && cleanPath === '/healthz') {
      const nowMs = nowFn()
      const tripped = isMonthlyTripped(nowMs)
      const health = { ok: !tripped, version: PROTOCOL_VERSION }
      let includeMetrics = expectedTokenDigest === undefined
      if (expectedTokenDigest !== undefined) {
        const provided = extractClientToken(req)
        includeMetrics =
          provided !== undefined && timingSafeEqual(hashToken(provided), expectedTokenDigest)
      }
      res.writeHead(tripped ? 503 : 200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(
        JSON.stringify(
          includeMetrics
            ? {
                ...health,
                rooms: rooms.size,
                monthlyBytesUsed,
                monthlyBytesLimit: maxMonthlyBytes ?? null,
              }
            : health,
        ),
      )
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  }

  const server = createServer(handleHttp)
  const rawSockets = new Set<Duplex>()
  const upgradedSockets = new Set<Duplex>()

  server.on('connection', (socket) => {
    if (closing || rawSockets.size >= maxGlobalConnections) {
      socket.destroy()
      return
    }
    rawSockets.add(socket)
    socket.once('close', () => {
      rawSockets.delete(socket)
      upgradedSockets.delete(socket)
    })
  })

  server.on('upgrade', (req, socket, head) => {
    // Guard raw upgrade socket against async EPIPE/ECONNRESET before any rejection or WS handoff.
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })
    if (closing) {
      socket.destroy()
      return
    }
    const cleanPath = extractSafeRequestPath(req.url)
    if (!cleanPath) {
      rejectHttpUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (cleanPath !== wsPath) {
      rejectHttpUpgrade(socket, 404, 'Not Found')
      return
    }

    const origin = req.headers.origin
    if (origin !== undefined) {
      if (
        origin.toLowerCase() === 'null' ||
        origin.includes(',') ||
        (allowedWebOrigins && !allowedWebOrigins.has(normalizeWebOrigin(origin) ?? ''))
      ) {
        rejectHttpUpgrade(socket, 403, 'Forbidden')
        return
      }
    }
    const protocols = req.headers['sec-websocket-protocol']?.split(',').map((part) => part.trim())
    const browserAuth = protocols?.includes(RELAY_BROWSER_AUTH_SUBPROTOCOL) ?? false
    if (
      protocols &&
      (!browserAuth ||
        protocols.length !== 1 ||
        req.headers.authorization !== undefined ||
        req.headers['x-pact-relay-token'] !== undefined)
    ) {
      rejectHttpUpgrade(socket, 400, 'Bad Request')
      return
    }

    const nowMs = nowFn()
    if (isMonthlyTripped(nowMs)) {
      rejectHttpUpgrade(socket, 503, 'Monthly Bandwidth Limit Exceeded')
      return
    }

    if (!browserAuth && expectedTokenDigest) {
      const provided = extractClientToken(req)
      const providedDigest = provided ? hashToken(provided) : undefined
      if (!providedDigest || !timingSafeEqual(expectedTokenDigest, providedDigest)) {
        rejectHttpUpgrade(socket, 401, 'Unauthorized')
        return
      }
    }

    const ipPrefix = normalizeIpPrefix(req, trustProxy)
    if (
      physicalConnections.size >= maxGlobalConnections ||
      rawSockets.size > maxGlobalConnections
    ) {
      rejectHttpUpgrade(socket, 503, 'Relay Capacity Reached')
      return
    }
    const prefixConns = connectionsByIpPrefix.get(ipPrefix) ?? 0
    if (prefixConns >= maxConnectionsPerIpPrefix) {
      rejectHttpUpgrade(socket, 429, 'Too Many Connections')
      return
    }

    const ws = acceptWebSocketUpgrade(req, socket, head, {
      maxMessageBytes: browserAuth ? MAX_TOKEN_AUTH_BYTES : MAX_WS_MESSAGE_BYTES,
      selectedProtocol: browserAuth ? RELAY_BROWSER_AUTH_SUBPROTOCOL : undefined,
      allowPingPong: !browserAuth,
      maxBackpressureBytes: MAX_SOCKET_BACKPRESSURE_BYTES,
      onEnqueueBytes: (wireBytes) => chargeMonthlyBytes(wireBytes, nowFn()),
    })
    if (!ws) return
    upgradedSockets.add(socket)

    const conn: ConnectionState = {
      id: randomUUID(),
      socket: ws,
      ipPrefix,
      challenge: browserAuth ? '' : randomBytes(32).toString('base64url'),
      challengeIssuedAtMs: nowMs,
      alive: true,
      role: browserAuth ? 'awaiting_token' : 'unauthenticated',
    }
    const relayOrigin = resolveOriginForRequest(req, effectivePort)
    connections.add(conn)
    physicalConnections.add(conn)
    connectionsByIpPrefix.set(ipPrefix, prefixConns + 1)

    const sendChallenge = (): void => {
      sendJson(ws, {
        type: 'relay.challenge',
        version: PROTOCOL_VERSION,
        challenge: conn.challenge,
        timestampMs: conn.challengeIssuedAtMs,
        relayOrigin,
        maxFrameBytes: MAX_FRAME_BYTES,
      })
    }
    const rejectAuth = (message: string): void => {
      ws.sendUnbilledControlText(
        JSON.stringify({ type: 'relay.error', code: 'UNAUTHORIZED', message }),
      )
      ws.close(4001, message)
    }
    // setHandlers drains the upgrade head synchronously, including a possible relay.auth.
    let authTimer: ReturnType<typeof setTimeout> | undefined
    if (browserAuth) {
      authTimer = setTimeout(
        () => rejectAuth('Relay authentication timed out.'),
        tokenAuthTimeoutMs,
      )
      authTimer.unref()
    }

    ws.setHandlers({
      onPong: () => {
        conn.alive = true
      },
      onClose: () => {
        clearTimeout(authTimer)
        releaseConnection(conn)
      },
      onSocketClosed: () => {
        releasePhysicalSlot(conn)
      },
      onBinary: (payload, rawBytes) => {
        conn.alive = true
        const frameNow = nowFn()
        if (isMonthlyTripped(frameNow)) return ws.close(4029, 'Monthly bandwidth limit exceeded')
        if (conn.role !== 'host' && conn.role !== 'client')
          return ws.close(1003, 'Binary frames are only allowed for authenticated E2EE peers')
        const length = payload[1] ?? 0
        const start = length + 2
        // Check raw bytes first: Buffer's ASCII decoder discards the high bit.
        if (
          payload[0] !== 1 ||
          length < 1 ||
          length > 64 ||
          start >= payload.length ||
          payload.length - start > MAX_FRAME_BYTES ||
          payload.subarray(2, start).some((byte) => byte < 32 || byte > 126)
        ) {
          sendJson(ws, {
            type: 'relay.error',
            code: 'BAD_FRAME',
            message: 'Invalid binary relay frame.',
          })
          return
        }
        forwardFrame(
          conn,
          payload.toString('ascii', 2, start),
          payload.subarray(start),
          rawBytes,
          frameNow,
        )
      },
      onText: (text, rawBytes) => {
        conn.alive = true
        const frameNow = nowFn()
        if (isMonthlyTripped(frameNow)) {
          ws.close(4029, 'Monthly bandwidth limit exceeded')
          return
        }
        if (conn.role === 'awaiting_token') {
          if (frameNow - nowMs >= tokenAuthTimeoutMs) {
            rejectAuth('Relay authentication timed out.')
            return
          }
          const auth = checkTokenAuth(text, expectedTokenDigest)
          if (auth === 'incompatible') return ws.close(4002, 'Incompatible Pact protocol version')
          if (!auth) {
            rejectAuth('Unauthorized relay token.')
            return
          }
          clearTimeout(authTimer)
          ws.setMaxMessageBytes(MAX_WS_MESSAGE_BYTES)
          ws.setAllowPingPong(true)
          conn.role = 'unauthenticated'
          conn.challenge = randomBytes(32).toString('base64url')
          conn.challengeIssuedAtMs = nowFn()
          authTimer = setTimeout(() => {
            if (conn.role === 'unauthenticated') ws.close(4008, 'Authentication timeout')
          }, unauthenticatedTimeoutMs)
          authTimer.unref()
          sendChallenge()
          return
        }
        pruneExpiredPairingSlots(frameNow)
        if (
          conn.role === 'unauthenticated' &&
          frameNow - conn.challengeIssuedAtMs > unauthenticatedTimeoutMs
        ) {
          ws.close(4008, 'Authentication timeout')
          return
        }

        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          sendJson(ws, {
            type: 'relay.error',
            code: 'BAD_FRAME',
            message: 'Malformed JSON envelope.',
          })
          return
        }
        if (!isRecord(parsed) || typeof parsed.type !== 'string') {
          sendJson(ws, {
            type: 'relay.error',
            code: 'BAD_FRAME',
            message: 'Missing relay message type.',
          })
          return
        }

        if ((browserAuth || origin !== undefined) && parsed.type === 'relay.host_register') {
          ws.close(4003, 'Browser clients cannot register as hosts')
          return
        }
        handleRelayMessage(conn, parsed, relayOrigin, rawBytes, frameNow)
        if (authTimer && conn.role !== 'unauthenticated') {
          clearTimeout(authTimer)
          authTimer = undefined
        }
      },
    })

    if (!browserAuth) sendChallenge()
  })

  function forwardFrame(
    conn: ConnectionState,
    peerId: string,
    payload: string | Buffer,
    rawBytes: number,
    nowMs: number,
  ): void {
    const room = conn.hostId ? rooms.get(conn.hostId) : undefined
    if (!room) {
      sendJson(conn.socket, {
        type: 'relay.error',
        code: 'HOST_OFFLINE',
        message: 'Host room is unavailable.',
      })
      return
    }
    if (
      conn.role === 'host'
        ? conn.socket !== room.socket
        : conn.role !== 'client' ||
          typeof payload === 'string' ||
          !conn.peerId ||
          !conn.peerPrefix ||
          room.clients.get(conn.peerId)?.socket !== conn.socket ||
          peerId !== room.hostId
    ) {
      sendJson(conn.socket, {
        type: 'relay.error',
        code: 'BAD_FRAME',
        message: 'Unauthorized frame route.',
      })
      return
    }
    if (!consumeBucket(room.bucket, rawBytes, nowMs)) {
      sendJson(conn.socket, {
        type: 'relay.error',
        code: 'RATE_LIMITED',
        message: 'Room bandwidth limit exceeded (1 MiB/s steady, 12 MiB burst).',
      })
      // Never silently drop a sequenced AEAD frame while leaving the peer alive: tear down only this peer.
      if (conn.role === 'host') {
        const target = room.clients.get(peerId)
        if (target)
          evictRoomClient(room, peerId, target.socket, 'rate_limited', {
            code: 4008,
            reason: 'Rate limited',
          })
      } else if (conn.role === 'client') {
        conn.socket.close(4008, 'Rate limited')
      }
      return
    }

    if (conn.role === 'host') {
      const target = room.clients.get(peerId)
      if (!target) return
      const sent =
        typeof payload === 'string'
          ? sendJson(target.socket, { type: 'relay.frame', peerId: room.hostId, payload })
          : target.socket.sendBinaryParts([room.hostPrefix, payload]).ok
      // A failed write can synchronously close the socket and release the peer.
      if (!sent)
        evictRoomClient(room, peerId, target.socket, 'backpressure', {
          code: 4008,
          reason: 'Slow receiver backpressure',
        })
      return
    }

    if (typeof payload !== 'string' && conn.peerPrefix) {
      if (!room.socket.sendBinaryParts([conn.peerPrefix, payload]).ok)
        conn.socket.close(4008, 'Host backpressure')
    }
  }

  const handleRelayMessage = (
    conn: ConnectionState,
    msg: Record<string, unknown>,
    relayOrigin: string,
    rawBytes: number,
    nowMs: number,
  ): void => {
    const type = typeof msg.type === 'string' ? msg.type : ''

    if (type === 'relay.host_register') {
      if (conn.role !== 'unauthenticated') {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Connection role is already established.',
        })
        return
      }
      const hostId = typeof msg.hostId === 'string' ? msg.hostId : ''
      const ed25519PublicKey = typeof msg.ed25519PublicKey === 'string' ? msg.ed25519PublicKey : ''
      const timestampMs = typeof msg.timestampMs === 'number' ? msg.timestampMs : 0
      const signature = typeof msg.signature === 'string' ? msg.signature : ''

      if (msg.version !== PROTOCOL_VERSION) {
        conn.socket.close(4002, 'Incompatible Pact protocol version')
        return
      }
      if (
        !verifyRelayHostAuth({
          hostId,
          ed25519PublicKey,
          relayOrigin,
          timestampMs,
          challenge: conn.challenge,
          signature,
          nowMs,
        })
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'UNAUTHORIZED',
          message: 'Host signature verification failed.',
        })
        conn.socket.close(4003, 'Unauthorized host')
        return
      }
      if (allowedHostIds && allowedHostIds.size > 0 && !allowedHostIds.has(hostId)) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'HOST_NOT_ALLOWED',
          message: 'Host ID is not in PACT_ALLOWED_HOST_IDS.',
        })
        conn.socket.close(4003, 'Host not allowed')
        return
      }

      const existingRoom = rooms.get(hostId)
      if (!existingRoom) {
        if (rooms.size >= MAX_GLOBAL_ROOMS) {
          sendJson(conn.socket, {
            type: 'relay.error',
            code: 'QUOTA_EXCEEDED',
            message: 'Relay global room capacity reached.',
          })
          conn.socket.close(4013, 'Room capacity reached')
          return
        }
        const prefixCount = roomsByIpPrefix.get(conn.ipPrefix) ?? 0
        if (prefixCount >= MAX_ROOMS_PER_IP_PREFIX) {
          sendJson(conn.socket, {
            type: 'relay.error',
            code: 'QUOTA_EXCEEDED',
            message: 'Too many active host rooms from this network prefix.',
          })
          conn.socket.close(4013, 'Network prefix quota reached')
          return
        }
      } else {
        // If superseding from a different IP prefix, verify quota on the new prefix before evicting
        if (existingRoom.ipPrefix !== conn.ipPrefix) {
          const newPrefixCount = roomsByIpPrefix.get(conn.ipPrefix) ?? 0
          if (newPrefixCount >= MAX_ROOMS_PER_IP_PREFIX) {
            sendJson(conn.socket, {
              type: 'relay.error',
              code: 'QUOTA_EXCEEDED',
              message: 'Too many active host rooms from this network prefix.',
            })
            conn.socket.close(4013, 'Network prefix quota reached')
            return
          }
        }
        // Supersede stale host socket cleanly (synchronously decrements existingRoom.ipPrefix)
        existingRoom.socket.close(4000, 'Superseded by newer host session')
        if (!conn.socket.isOpen || isMonthlyTripped(nowMs)) {
          return
        }
      }

      const currentPrefixCount = roomsByIpPrefix.get(conn.ipPrefix) ?? 0
      roomsByIpPrefix.set(conn.ipPrefix, currentPrefixCount + 1)
      conn.role = 'host'
      conn.hostId = hostId
      rooms.set(hostId, {
        hostId,
        hostPrefix: binaryPrefix(hostId),
        socket: conn.socket,
        ipPrefix: conn.ipPrefix,
        clients: new Map(),
        bucket: { tokens: ROOM_BUCKET_BURST_BYTES, lastRefillMs: nowMs },
      })
      sendJson(conn.socket, { type: 'relay.host_registered', hostId })
      return
    }

    if (type === 'relay.pair_open') {
      if (conn.role !== 'host' || !conn.hostId) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'UNAUTHORIZED',
          message: 'Only registered hosts can open pairing slots.',
        })
        return
      }
      const pairingSlotId = typeof msg.pairingSlotId === 'string' ? msg.pairingSlotId : ''
      const ttlMs = typeof msg.ttlMs === 'number' ? msg.ttlMs : 0
      if (
        !PAIRING_SLOT_RE.test(pairingSlotId) ||
        ttlMs < MIN_PAIRING_TTL_MS ||
        ttlMs > MAX_PAIRING_TTL_MS
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Invalid pairing slot ID or TTL.',
        })
        return
      }
      const existingAtSlot = pairingSlots.get(pairingSlotId)
      if (
        existingAtSlot &&
        existingAtSlot.hostId !== conn.hostId &&
        nowMs < existingAtSlot.expiresAtMs
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'PAIR_SLOT_BUSY',
          message: 'Pairing slot ID is currently in use by another host.',
        })
        return
      }
      if (!existingAtSlot && pairingSlots.size >= MAX_GLOBAL_PAIRING_SLOTS) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'QUOTA_EXCEEDED',
          message: 'Global pairing slot limit reached.',
        })
        return
      }
      // One active pairing slot per host at a time
      for (const [existingId, slot] of pairingSlots) {
        if (slot.hostId === conn.hostId) {
          pairingSlots.delete(existingId)
          slot.clientSocket?.close(4000, 'Pairing slot replaced')
        }
      }
      const expiresAtMs = nowMs + ttlMs
      pairingSlots.set(pairingSlotId, {
        pairingSlotId,
        hostId: conn.hostId,
        hostSocket: conn.socket,
        expiresAtMs,
      })
      sendJson(conn.socket, { type: 'relay.pair_opened', pairingSlotId, expiresAtMs })
      return
    }

    if (type === 'relay.pair_close') {
      if (conn.role !== 'host' || !conn.hostId) return
      const pairingSlotId = typeof msg.pairingSlotId === 'string' ? msg.pairingSlotId : ''
      const slot = pairingSlots.get(pairingSlotId)
      if (slot && slot.hostId === conn.hostId) {
        pairingSlots.delete(pairingSlotId)
        slot.clientSocket?.close(4000, 'Pairing closed')
      }
      return
    }

    if (type === 'relay.pair_join') {
      if (conn.role !== 'unauthenticated') {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Connection role is already established.',
        })
        return
      }
      const pairingSlotId = typeof msg.pairingSlotId === 'string' ? msg.pairingSlotId : ''
      const payload = typeof msg.payload === 'string' ? msg.payload : ''
      if (
        !PAIRING_SLOT_RE.test(pairingSlotId) ||
        payload.length < 2 ||
        payload.length > 16 * 1024
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Invalid pair_join payload.',
        })
        return
      }
      const slot = pairingSlots.get(pairingSlotId)
      if (!slot || nowMs >= slot.expiresAtMs) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'PAIR_SLOT_NOT_FOUND',
          message: 'Pairing code not found or expired.',
        })
        return
      }
      if (slot.clientSocket) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'PAIR_SLOT_BUSY',
          message: 'Pairing slot is already in use.',
        })
        return
      }
      const hostRoom = rooms.get(slot.hostId)
      if (hostRoom && !consumeBucket(hostRoom.bucket, rawBytes, nowMs)) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'RATE_LIMITED',
          message: 'Room bandwidth limit exceeded (1 MiB/s steady, 12 MiB burst).',
        })
        return
      }
      const clientTempId = randomUUID()
      if (
        !sendJson(slot.hostSocket, {
          type: 'relay.pair_relay',
          pairingSlotId,
          clientTempId,
          payload,
        })
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'HOST_OFFLINE',
          message: 'Host is temporarily unable to accept pairing.',
        })
        conn.socket.close(4008, 'Host unavailable')
        return
      }
      slot.clientTempId = clientTempId
      slot.clientSocket = conn.socket
      conn.role = 'pairing_client'
      conn.pairingSlotId = pairingSlotId
      conn.clientTempId = clientTempId
      return
    }

    if (type === 'relay.pair_relay') {
      const pairingSlotId = typeof msg.pairingSlotId === 'string' ? msg.pairingSlotId : ''
      const payload = typeof msg.payload === 'string' ? msg.payload : ''
      if (
        !PAIRING_SLOT_RE.test(pairingSlotId) ||
        payload.length < 2 ||
        payload.length > 16 * 1024
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Invalid pair_relay payload.',
        })
        return
      }
      const slot = pairingSlots.get(pairingSlotId)
      if (!slot || nowMs >= slot.expiresAtMs || !slot.clientSocket || !slot.clientTempId) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'PAIR_SLOT_NOT_FOUND',
          message: 'Pairing slot is no longer active.',
        })
        return
      }
      const isSlotHost = conn.role === 'host' && conn.socket === slot.hostSocket
      const isSlotClient = conn.role === 'pairing_client' && conn.socket === slot.clientSocket
      if (!isSlotHost && !isSlotClient) return
      if (isSlotHost && msg.clientTempId && msg.clientTempId !== slot.clientTempId) return
      const hostRoom = rooms.get(slot.hostId)
      if (hostRoom && !consumeBucket(hostRoom.bucket, rawBytes, nowMs)) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'RATE_LIMITED',
          message: 'Room bandwidth limit exceeded (1 MiB/s steady, 12 MiB burst).',
        })
        return
      }
      const targetSocket = isSlotHost ? slot.clientSocket : slot.hostSocket
      sendJson(targetSocket, {
        type: 'relay.pair_relay',
        pairingSlotId,
        clientTempId: slot.clientTempId,
        payload,
      })
      return
    }

    if (type === 'relay.client_connect') {
      if (conn.role !== 'unauthenticated') {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Connection role is already established.',
        })
        return
      }
      const hostId = typeof msg.hostId === 'string' ? msg.hostId : ''
      const clientId = typeof msg.clientId === 'string' ? msg.clientId : ''
      const payload = typeof msg.payload === 'string' ? msg.payload : ''
      if (
        !DEVICE_ID_RE.test(hostId) ||
        !DEVICE_ID_RE.test(clientId) ||
        payload.length < 2 ||
        payload.length > 16 * 1024
      ) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Invalid client_connect request.',
        })
        return
      }
      const room = rooms.get(hostId)
      if (!room) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'HOST_OFFLINE',
          message: 'Target host is offline.',
        })
        return
      }
      if (room.clients.size >= MAX_CLIENTS_PER_ROOM) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'QUOTA_EXCEEDED',
          message: 'Target host reached maximum concurrent remote clients.',
        })
        return
      }
      if (!consumeBucket(room.bucket, rawBytes, nowMs)) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'RATE_LIMITED',
          message: 'Room bandwidth limit exceeded (1 MiB/s steady, 12 MiB burst).',
        })
        return
      }
      const peerId = `${clientId}:${conn.id.slice(0, 8)}`
      if (!sendJson(room.socket, { type: 'relay.client_connected', peerId, clientId, payload })) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'HOST_OFFLINE',
          message: 'Target host is temporarily unable to accept connections.',
        })
        conn.socket.close(4008, 'Host backpressured')
        return
      }
      conn.role = 'client'
      conn.hostId = hostId
      conn.peerId = peerId
      conn.peerPrefix = binaryPrefix(peerId)
      room.clients.set(peerId, { clientId, socket: conn.socket })
      return
    }

    if (type === 'relay.frame') {
      const peerId = typeof msg.peerId === 'string' ? msg.peerId : ''
      const payload = typeof msg.payload === 'string' ? msg.payload : ''
      if (!peerId || payload.length === 0 || payload.length > MAX_FRAME_BYTES) {
        sendJson(conn.socket, {
          type: 'relay.error',
          code: 'BAD_FRAME',
          message: 'Invalid or oversized ciphertext frame.',
        })
        return
      }
      forwardFrame(conn, peerId, payload, rawBytes, nowMs)
      return
    }

    if (type === 'relay.disconnect_peer') {
      if (conn.role !== 'host' || !conn.hostId) return
      const peerId = typeof msg.peerId === 'string' ? msg.peerId : ''
      const reason = typeof msg.reason === 'string' ? msg.reason : 'explicit'
      const room = rooms.get(conn.hostId)
      const target = room?.clients.get(peerId)
      if (room && target) {
        room.clients.delete(peerId)
        if (reason === 'incompatible_version') {
          target.socket.close(4002, 'Incompatible Pact protocol version')
          return
        }
        const closeCode = reason === 'timeout' || reason === 'protocol' ? 4008 : 4003
        const closeText =
          reason === 'timeout'
            ? 'Handshake timeout'
            : reason === 'protocol'
              ? 'Protocol error'
              : 'Disconnected by host'
        target.socket.close(closeCode, closeText)
      }
      return
    }

    sendJson(conn.socket, {
      type: 'relay.error',
      code: 'BAD_FRAME',
      message: `Unsupported relay message type "${type}".`,
    })
  }

  const heartbeatTimer = setInterval(() => {
    const nowMs = nowFn()
    pruneExpiredPairingSlots(nowMs)
    for (const conn of Array.from(connections)) {
      if (conn.role === 'awaiting_token') continue
      if (
        conn.role === 'unauthenticated' &&
        nowMs - conn.challengeIssuedAtMs >= unauthenticatedTimeoutMs
      ) {
        conn.socket.close(4008, 'Authentication timeout')
        continue
      }
      if (!conn.alive) {
        conn.socket.terminate()
        continue
      }
      conn.alive = false
      conn.socket.ping()
    }
  }, heartbeatIntervalMs)
  heartbeatTimer.unref()

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(listenPort, listenHost, () => {
      server.off('error', rejectPromise)
      const address = server.address()
      if (address && typeof address === 'object') {
        effectivePort = address.port
      }
      resolvePromise()
    })
  })

  const authorityHost = listenHost.includes(':') ? `[${listenHost}]` : listenHost

  return {
    server,
    port: effectivePort,
    host: listenHost,
    url: `ws://${authorityHost}:${String(effectivePort)}${wsPath}`,
    getMetrics: () => {
      const nowMs = nowFn()
      refreshMonth(nowMs)
      return {
        rooms: rooms.size,
        pairingSlots: pairingSlots.size,
        monthlyKey: currentMonthKey,
        monthlyBytesUsed,
        monthlyBytesLimit: maxMonthlyBytes ?? null,
        monthlyTripped: isMonthlyTripped(nowMs),
      }
    },
    close: () => {
      closePromise ??= shutdown()
      return closePromise
    },
  }

  async function shutdown(): Promise<void> {
    closing = true
    clearTimeout(flushTimer)
    flushTimer = undefined

    clearInterval(heartbeatTimer)
    const active = Array.from(physicalConnections)
    for (const conn of active) {
      conn.socket.close(1001, 'Relay shutting down')
    }
    for (const sock of Array.from(rawSockets)) {
      if (!upgradedSockets.has(sock)) {
        sock.destroy()
      }
    }
    server.closeIdleConnections?.()
    await new Promise<void>((resolveClose) => {
      const forceTimer = setTimeout(() => {
        for (const conn of Array.from(physicalConnections)) conn.socket.terminate()
        for (const sock of Array.from(rawSockets)) sock.destroy()
        resolveClose()
      }, 2_500)
      forceTimer.unref()
      server.close(() => {
        clearTimeout(forceTimer)
        for (const sock of Array.from(rawSockets)) sock.destroy()
        resolveClose()
      })
    })
    await flushingPromise
    if (dirtyGeneration !== persistedGeneration && !(await writeUsage())) {
      throw new Error('Relay could not persist monthly usage.')
    }
  }
}
