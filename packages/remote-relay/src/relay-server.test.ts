import { spawnSync } from 'node:child_process'
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomInt,
  sign as ed25519Sign,
} from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { isLoopbackBindHost, validateRelayCliBindPolicy } from './cli.ts'
import { CRYPTO_PROTOCOL_VERSION, deriveDeviceId } from './crypto.ts'
import {
  createRemoteRelayServer,
  parseAllowedWebOrigins,
  parseByteLimit,
  RELAY_BROWSER_AUTH_SUBPROTOCOL,
  RELAY_WIRE_VERSION,
  type RemoteRelayHandle,
} from './relay-server.ts'
import { truncateUtf8Bytes } from './ws-server.ts'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PAIR_ID_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

function generateDeviceIdentity() {
  const pair = generateKeyPairSync('ed25519')
  const ed25519PublicKey = pair.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(ED25519_SPKI_PREFIX.length)
    .toString('base64url')
  const ed25519PrivateKeyDer = pair.privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64')
  return {
    deviceId: deriveDeviceId(ed25519PublicKey),
    ed25519PublicKey,
    ed25519PrivateKeyDer,
  }
}

function signRelayHostAuth(
  privateKeyDerBase64: string,
  input: { readonly relayOrigin: string; readonly timestampMs: number; readonly challenge: string },
): string {
  const key = createPrivateKey({
    key: Buffer.from(privateKeyDerBase64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const payload = Buffer.from(
    `pact-relay-host-auth-v1\0${input.relayOrigin}\0${String(input.timestampMs)}\0${input.challenge}`,
    'utf8',
  )
  return ed25519Sign(null, payload, key).toString('base64url')
}

function generatePairingCode() {
  let pairId = ''
  for (let i = 0; i < 4; i += 1) {
    pairId += PAIR_ID_ALPHABET[randomInt(0, PAIR_ID_ALPHABET.length)]!
  }
  const pairPin = String(randomInt(0, 1_000_000)).padStart(6, '0')
  const pairingSlotId = createHash('sha256')
    .update('pact-pairing-slot-v1\0')
    .update(pairId)
    .digest()
    .subarray(0, 16)
    .toString('base64url')
  return { pairId, pairPin, code: `${pairId}-${pairPin}`, pairingSlotId }
}

function encodeBinaryRelayFrame(peerId: string, payload: Buffer): Buffer {
  const peerBuf = Buffer.from(peerId, 'ascii')
  return Buffer.concat([Buffer.from([0x01, peerBuf.length]), peerBuf, payload])
}

function decodeBinaryRelayFrame(frame: Buffer): {
  readonly peerId: string
  readonly payload: Buffer
} {
  const len = frame[1]!
  return {
    peerId: frame.toString('ascii', 2, 2 + len),
    payload: frame.subarray(2 + len),
  }
}

function toRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Expected JSON object')
  }
  return Object.fromEntries(Object.entries(raw))
}

function createNodeWebSocket(
  url: string,
  headers?: Record<string, string>,
  protocols?: string | string[],
): WebSocket {
  const args: unknown[] = headers
    ? [url, { headers, ...(protocols ? { protocols } : {}) }]
    : protocols
      ? [url, protocols]
      : [url]
  const instance: unknown = Reflect.construct(globalThis.WebSocket, args)
  if (!(instance instanceof globalThis.WebSocket)) {
    throw new Error('Failed to construct WebSocket')
  }
  instance.binaryType = 'arraybuffer'
  return instance
}

function encodeMaskedClientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const len = payload.length
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = b0
    header[1] = 0x80 | len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = b0
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = b0
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i]! ^ maskKey[i & 3]!
  }
  return Buffer.concat([header, maskKey, masked])
}

class TestWsClient {
  readonly ws: WebSocket
  private readonly queue: Record<string, unknown>[] = []
  private readonly waiters: Array<(msg: Record<string, unknown>) => void> = []
  private readonly binaryQueue: Buffer[] = []
  private readonly binaryWaiters: Array<(buf: Buffer) => void> = []
  closeInfo: { readonly code: number; readonly reason: string } | undefined
  private readonly closePromise: Promise<{ readonly code: number; readonly reason: string }>

  private constructor(ws: WebSocket) {
    this.ws = ws
    this.closePromise = new Promise((resolvePromise) => {
      ws.addEventListener('close', (ev) => {
        this.closeInfo = { code: ev.code, reason: ev.reason }
        resolvePromise(this.closeInfo)
      })
    })
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') {
        const buf =
          ev.data instanceof ArrayBuffer
            ? Buffer.from(ev.data)
            : ArrayBuffer.isView(ev.data)
              ? Buffer.from(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
              : Buffer.alloc(0)
        const waiter = this.binaryWaiters.shift()
        if (waiter) waiter(buf)
        else this.binaryQueue.push(buf)
        return
      }
      const parsed = toRecord(JSON.parse(ev.data))
      const waiter = this.waiters.shift()
      if (waiter) waiter(parsed)
      else this.queue.push(parsed)
    })
  }

  static connect(
    url: string,
    headers?: Record<string, string>,
    protocols?: string | string[],
  ): Promise<TestWsClient> {
    return new Promise((resolvePromise, reject) => {
      const ws = createNodeWebSocket(url, headers, protocols)
      const client = new TestWsClient(ws)
      ws.addEventListener('open', () => resolvePromise(client), { once: true })
      ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')), {
        once: true,
      })
    })
  }

  send(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload))
  }

  sendBinary(payload: Uint8Array): void {
    this.ws.send(new Uint8Array(payload))
  }

  nextBinary(timeoutMs = 5_000): Promise<Buffer> {
    const queued = this.binaryQueue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const idx = this.binaryWaiters.indexOf(onBuf)
        if (idx >= 0) this.binaryWaiters.splice(idx, 1)
        reject(new Error('Timed out waiting for binary relay frame'))
      }, timeoutMs)
      const onBuf = (buf: Buffer): void => {
        clearTimeout(timer)
        resolvePromise(buf)
      }
      this.binaryWaiters.push(onBuf)
    })
  }

  nextMessage(timeoutMs = 5_000): Promise<Record<string, unknown>> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error('Timed out waiting for relay message'))
      }, timeoutMs)
      const onMsg = (msg: Record<string, unknown>): void => {
        clearTimeout(timer)
        resolvePromise(msg)
      }
      this.waiters.push(onMsg)
    })
  }

  waitClose(timeoutMs = 5_000): Promise<{ readonly code: number; readonly reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo)
    return Promise.race([
      this.closePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for close')), timeoutMs),
      ),
    ])
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close()
    }
  }
}

async function registerHost(
  url: string,
  identity: ReturnType<typeof generateDeviceIdentity>,
  options?: { readonly headers?: Record<string, string>; readonly nowMs?: number },
): Promise<{ readonly client: TestWsClient; readonly relayOrigin: string }> {
  const client = await TestWsClient.connect(url, options?.headers)
  const challengeMsg = await client.nextMessage()
  expect(challengeMsg).toMatchObject({ type: 'relay.challenge', version: RELAY_WIRE_VERSION })
  const challenge = String(challengeMsg.challenge)
  const relayOrigin = String(challengeMsg.relayOrigin)
  const timestampMs = options?.nowMs ?? Date.now()
  const signature = signRelayHostAuth(identity.ed25519PrivateKeyDer, {
    relayOrigin,
    timestampMs,
    challenge,
  })
  client.send({
    type: 'relay.host_register',
    version: RELAY_WIRE_VERSION,
    hostId: identity.deviceId,
    ed25519PublicKey: identity.ed25519PublicKey,
    timestampMs,
    signature,
  })
  const registered = await client.nextMessage()
  expect(registered).toEqual({ type: 'relay.host_registered', hostId: identity.deviceId })
  return { client, relayOrigin }
}

describe('parseByteLimit & Caddyfile template', () => {
  it('parses IEC and SI byte suffixes and rejects invalid strings', () => {
    expect(parseByteLimit(undefined)).toBeUndefined()
    expect(parseByteLimit('20GiB')).toBe(20 * 1024 ** 3)
    expect(parseByteLimit('500MiB')).toBe(500 * 1024 ** 2)
    expect(parseByteLimit('1024')).toBe(1024)
    expect(() => parseByteLimit('0GiB')).toThrow(/positive safe integer/iu)
    expect(() => parseByteLimit('abc')).toThrow(/Invalid byte limit format/iu)
  })

  it('truncates multi-byte UTF-8 close reasons strictly on code-point boundaries <= 123B', () => {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for (const sample of [
      `${'a'.repeat(118)}中中`,
      `${'a'.repeat(119)}中中`,
      `${'a'.repeat(120)}😀😀`,
      '中'.repeat(60),
    ]) {
      const cut = truncateUtf8Bytes(sample, 123)
      expect(cut.length).toBeLessThanOrEqual(123)
      expect(decoder.decode(cut)).toBe(sample.slice(0, decoder.decode(cut).length))
    }
  })

  it('places all reverse_proxy directives inside matched handle blocks in Caddyfile', () => {
    const caddyfile = readFileSync(resolve(import.meta.dirname, '../Caddyfile'), 'utf8')
    expect(caddyfile).toMatch(/handle\s+\/v1\s*\{[\s\S]*?reverse_proxy\s+relay:8787/u)
    expect(caddyfile).toMatch(/handle\s+\/healthz\s*\{[\s\S]*?reverse_proxy\s+relay:8787/u)
    expect(caddyfile).not.toMatch(/^\s*reverse_proxy\s+\/v1/mu)
  })
})

describe('createRemoteRelayServer', () => {
  const activeHandles: RemoteRelayHandle[] = []
  const activeClients: TestWsClient[] = []

  afterEach(async () => {
    while (activeClients.length > 0) {
      activeClients.pop()?.close()
    }
    const handlesToClose = activeHandles.splice(0, activeHandles.length)
    await Promise.all(handlesToClose.map((handle) => handle.close()))
  })

  it('rejects mismatched relay wire versions (including v1 and peer E2EE version) before creating a room', async () => {
    const relay = await createRemoteRelayServer()
    activeHandles.push(relay)
    expect(RELAY_WIRE_VERSION).not.toBe(CRYPTO_PROTOCOL_VERSION)
    for (const badVersion of [1, CRYPTO_PROTOCOL_VERSION]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check each incompatible version sequentially.
      const ws = await TestWsClient.connect(relay.url)
      activeClients.push(ws)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Await challenge before sending registration.
      const hello = await ws.nextMessage()
      expect(hello).toMatchObject({ type: 'relay.challenge', version: RELAY_WIRE_VERSION })
      const host = generateDeviceIdentity()
      const timestampMs = Date.now()
      ws.send({
        type: 'relay.host_register',
        version: badVersion,
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        timestampMs,
        signature: signRelayHostAuth(host.ed25519PrivateKeyDer, {
          relayOrigin: String(hello.relayOrigin),
          challenge: String(hello.challenge),
          timestampMs,
        }),
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Await deterministic 4002 close.
      expect(await ws.waitClose()).toMatchObject({
        code: 4002,
        reason: 'Incompatible Pact protocol version',
      })
      expect(relay.getMetrics().rooms).toBe(0)
    }
  })

  it('serves /healthz, enforces PACT_RELAY_TOKEN and PACT_ALLOWED_HOST_IDS', async () => {
    const allowedHost = generateDeviceIdentity()
    const rejectedHost = generateDeviceIdentity()
    const relay = await createRemoteRelayServer({
      relayToken: 'super-secret-relay-token-32bytes',
      allowedHostIds: new Set([allowedHost.deviceId]),
    })
    activeHandles.push(relay)

    const healthRes = await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`)
    expect(healthRes.status).toBe(200)
    const health = toRecord(await healthRes.json())
    expect(health.ok).toBe(true)
    expect(health.version).toBe(RELAY_WIRE_VERSION)
    expect('rooms' in health).toBe(false)
    expect('monthlyBytesUsed' in health).toBe(false)
    expect('monthlyBytesLimit' in health).toBe(false)

    const wrongTokenHealthRes = await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`, {
      headers: { 'X-Pact-Relay-Token': 'wrong-token' },
    })
    expect(wrongTokenHealthRes.status).toBe(200)
    const wrongTokenHealth = toRecord(await wrongTokenHealthRes.json())
    expect(wrongTokenHealth.ok).toBe(true)
    expect('rooms' in wrongTokenHealth).toBe(false)

    const authedHealthRes = await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`, {
      headers: { 'X-Pact-Relay-Token': 'super-secret-relay-token-32bytes' },
    })
    expect(authedHealthRes.status).toBe(200)
    const authedHealth = toRecord(await authedHealthRes.json())
    expect(authedHealth.ok).toBe(true)
    expect(authedHealth.version).toBe(RELAY_WIRE_VERSION)
    expect(authedHealth.rooms).toBe(0)
    expect(authedHealth.monthlyBytesUsed).toBe(0)

    const bearerHealthRes = await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`, {
      headers: { Authorization: 'Bearer super-secret-relay-token-32bytes' },
    })
    expect(bearerHealthRes.status).toBe(200)
    const bearerHealth = toRecord(await bearerHealthRes.json())
    expect(bearerHealth.rooms).toBe(0)

    await expect(TestWsClient.connect(relay.url)).rejects.toThrow(/WebSocket connection failed/u)
    await expect(
      TestWsClient.connect(relay.url, { Authorization: 'Bearer wrong-token' }),
    ).rejects.toThrow(/WebSocket connection failed/u)

    const badHostClient = await TestWsClient.connect(relay.url, {
      Authorization: 'Bearer super-secret-relay-token-32bytes',
    })
    activeClients.push(badHostClient)
    const ch = await badHostClient.nextMessage()
    const badHostTs = Date.now()
    const sig = signRelayHostAuth(rejectedHost.ed25519PrivateKeyDer, {
      relayOrigin: String(ch.relayOrigin),
      timestampMs: badHostTs,
      challenge: String(ch.challenge),
    })
    badHostClient.send({
      type: 'relay.host_register',
      version: RELAY_WIRE_VERSION,
      hostId: rejectedHost.deviceId,
      ed25519PublicKey: rejectedHost.ed25519PublicKey,
      timestampMs: badHostTs,
      signature: sig,
    })
    const err = await badHostClient.nextMessage()
    expect(err.type).toBe('relay.error')
    expect(err.code).toBe('HOST_NOT_ALLOWED')
    expect((await badHostClient.waitClose()).code).toBe(4003)

    const { client: okHost } = await registerHost(relay.url, allowedHost, {
      headers: { Authorization: 'Bearer super-secret-relay-token-32bytes' },
    })
    activeClients.push(okHost)
    expect(relay.getMetrics().rooms).toBe(1)
  })

  it('supports single-use pairing slots, notifies Host on disconnect/expiry, and resolves multi-hop X-Forwarded-Proto', async () => {
    let nowMs = 1_760_000_000_000
    const relay = await createRemoteRelayServer({ now: () => nowMs, trustProxy: true })
    activeHandles.push(relay)

    const host = generateDeviceIdentity()
    const { client: hostWs, relayOrigin } = await registerHost(relay.url, host, {
      nowMs,
      headers: { 'X-Forwarded-Proto': 'HTTPS, http' },
    })
    activeClients.push(hostWs)
    expect(relayOrigin).toBe(`wss://127.0.0.1:${String(relay.port)}/v1`)

    const pair = generatePairingCode()
    hostWs.send({ type: 'relay.pair_open', pairingSlotId: pair.pairingSlotId, ttlMs: 30_000 })
    const opened = await hostWs.nextMessage()
    expect(opened).toEqual({
      type: 'relay.pair_opened',
      pairingSlotId: pair.pairingSlotId,
      expiresAtMs: nowMs + 30_000,
    })

    const client1 = await TestWsClient.connect(relay.url)
    activeClients.push(client1)
    await client1.nextMessage()
    client1.send({
      type: 'relay.pair_join',
      pairingSlotId: pair.pairingSlotId,
      payload: JSON.stringify({ kind: 'pair.client_hello' }),
    })
    const hostGotJoin = await hostWs.nextMessage()
    expect(hostGotJoin.type).toBe('relay.pair_relay')
    expect(hostGotJoin.pairingSlotId).toBe(pair.pairingSlotId)

    const client2 = await TestWsClient.connect(relay.url)
    activeClients.push(client2)
    await client2.nextMessage()
    client2.send({
      type: 'relay.pair_join',
      pairingSlotId: pair.pairingSlotId,
      payload: JSON.stringify({ kind: 'pair.client_hello' }),
    })
    const busy = await client2.nextMessage()
    expect(busy.code).toBe('PAIR_SLOT_BUSY')

    // Disconnecting pairing client MUST notify Host immediately so UI does not hang
    client1.close()
    const hostDisconnectNotice = await hostWs.nextMessage()
    expect(hostDisconnectNotice.type).toBe('relay.peer_disconnected')
    expect(hostDisconnectNotice.reason).toBe('pairing_client_disconnected')

    // Reopen slot and verify expiry notifies Host too
    const pair2 = generatePairingCode()
    hostWs.send({ type: 'relay.pair_open', pairingSlotId: pair2.pairingSlotId, ttlMs: 10_000 })
    await hostWs.nextMessage()
    nowMs += 11_000
    client2.send({
      type: 'relay.pair_join',
      pairingSlotId: pair2.pairingSlotId,
      payload: JSON.stringify({ kind: 'pair.client_hello' }),
    })
    const expired = await client2.nextMessage()
    expect(expired.code).toBe('PAIR_SLOT_NOT_FOUND')
    const hostExpiryNotice = await hostWs.nextMessage()
    expect(hostExpiryNotice.type).toBe('relay.peer_disconnected')
    expect(hostExpiryNotice.reason).toBe('pairing_slot_expired')
  })

  it('forwards opaque OP_BINARY frames end-to-end with peerId rewriting and exact wire billing', async () => {
    const relay = await createRemoteRelayServer()
    activeHandles.push(relay)

    const host = generateDeviceIdentity()
    const client = generateDeviceIdentity()
    const { client: hostWs } = await registerHost(relay.url, host)
    activeClients.push(hostWs)

    const clientWs = await TestWsClient.connect(relay.url)
    activeClients.push(clientWs)
    await clientWs.nextMessage()

    clientWs.send({
      type: 'relay.client_connect',
      hostId: host.deviceId,
      clientId: client.deviceId,
      payload: JSON.stringify({ kind: 'session.client_hello' }),
    })
    const hostConnectedMsg = await hostWs.nextMessage()
    expect(hostConnectedMsg.type).toBe('relay.client_connected')
    const peerId = String(hostConnectedMsg.peerId)

    // Phase 1 text relay.frame (Host -> Client session.host_hello) still forwards as OP_TEXT
    hostWs.send({
      type: 'relay.frame',
      peerId,
      payload: JSON.stringify({ kind: 'session.host_hello' }),
    })
    const hostHelloFrame = await clientWs.nextMessage()
    expect(hostHelloFrame).toEqual({
      type: 'relay.frame',
      peerId: host.deviceId,
      payload: JSON.stringify({ kind: 'session.host_hello' }),
    })

    // Phase 2 Client -> Host binary frame rewrites peerId to conn.peerId
    const reqOpaque = Buffer.from('opaque-aead-request-bytes-0123456789', 'utf8')
    const billedBeforeReq = relay.getMetrics().monthlyBytesUsed
    clientWs.sendBinary(encodeBinaryRelayFrame(host.deviceId, reqOpaque))

    const hostBin = decodeBinaryRelayFrame(await hostWs.nextBinary())
    expect(hostBin.peerId).toBe(peerId)
    expect(hostBin.payload.equals(reqOpaque)).toBe(true)
    const expectedOutPayloadLen = 2 + peerId.length + reqOpaque.length
    expect(relay.getMetrics().monthlyBytesUsed - billedBeforeReq).toBe(2 + expectedOutPayloadLen)

    // Phase 2 Host -> Client binary frame rewrites peerId to room.hostId
    const resOpaque = Buffer.from('opaque-aead-response-bytes-abcdef', 'utf8')
    hostWs.sendBinary(encodeBinaryRelayFrame(peerId, resOpaque))
    const clientBin = decodeBinaryRelayFrame(await clientWs.nextBinary())
    expect(clientBin.peerId).toBe(host.deviceId)
    expect(clientBin.payload.equals(resOpaque)).toBe(true)

    // Client sending OP_TEXT relay.frame is rejected with BAD_FRAME (strict Phase-2 binary)
    clientWs.send({ type: 'relay.frame', peerId: host.deviceId, payload: 'AAAA' })
    expect(await clientWs.nextMessage()).toMatchObject({ type: 'relay.error', code: 'BAD_FRAME' })
  })

  it('bills ALL outbound traffic (including BAD_FRAME errors), trips 4029/503 without re-entrant duplicates, and resets on UTC rollover', async () => {
    let nowMs = Date.UTC(2026, 4, 31, 23, 59, 0)
    const warnings: string[] = []
    const relay = await createRemoteRelayServer({
      maxMonthlyBytes: 1_400,
      now: () => nowMs,
      onWarning: (msg) => warnings.push(msg),
    })
    activeHandles.push(relay)

    // Register a Host + connected Client so tripping exercises multi-connection cleanup without re-entrancy
    const host = generateDeviceIdentity()
    const { client: hostWs } = await registerHost(relay.url, host, { nowMs })
    activeClients.push(hostWs)
    const peerWs = await TestWsClient.connect(relay.url)
    activeClients.push(peerWs)
    await peerWs.nextMessage()
    peerWs.send({
      type: 'relay.client_connect',
      hostId: host.deviceId,
      clientId: generateDeviceIdentity().deviceId,
      payload: '{}',
    })
    await hostWs.nextMessage()

    // Repeated BAD_FRAME error responses MUST count toward monthly egress and trip breaker
    for (let i = 0; i < 16; i += 1) {
      if (peerWs.ws.readyState === WebSocket.OPEN) {
        peerWs.ws.send('not-json')
      }
    }
    expect((await peerWs.waitClose()).code).toBe(4029)
    const hostNotice = await hostWs.nextMessage()
    expect(hostNotice.code).toBe('MONTHLY_LIMIT_EXCEEDED')
    expect((await hostWs.waitClose()).code).toBe(4029)
    // Host must NOT receive duplicate MONTHLY_LIMIT_EXCEEDED frames from re-entrant close loops
    await expect(hostWs.nextMessage(60)).rejects.toThrow(/Timed out/u)
    expect(warnings).toHaveLength(1)
    expect(relay.getMetrics().monthlyTripped).toBe(true)

    const healthTripped = await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`)
    expect(healthTripped.status).toBe(503)
    await expect(TestWsClient.connect(relay.url)).rejects.toThrow(/WebSocket connection failed/u)

    nowMs = Date.UTC(2026, 5, 1, 0, 0, 0)
    const healthReset = await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`)
    expect(healthReset.status).toBe(200)
    expect(relay.getMetrics().monthlyTripped).toBe(false)
    expect(relay.getMetrics().monthlyBytesUsed).toBe(0)
  })

  it('enforces IP-prefix connection/room quotas, unauthenticated timeout, and max 4 clients/room', async () => {
    let nowMs = 1_760_000_000_000
    const relay = await createRemoteRelayServer({
      maxConnectionsPerIpPrefix: 12,
      unauthenticatedTimeoutMs: 5_000,
      heartbeatIntervalMs: 50,
      now: () => nowMs,
    })
    activeHandles.push(relay)

    const hosts = Array.from({ length: 5 }, () => generateDeviceIdentity())
    const registeredHosts = await Promise.all(
      hosts.slice(0, 4).map((identity) => registerHost(relay.url, identity, { nowMs })),
    )
    for (const item of registeredHosts) activeClients.push(item.client)

    const { client: replacementHost0 } = await registerHost(relay.url, hosts[0]!, { nowMs })
    activeClients.push(replacementHost0)
    expect((await registeredHosts[0]!.client.waitClose()).code).toBe(4000)
    expect(relay.getMetrics().rooms).toBe(4)

    const fifthHost = await TestWsClient.connect(relay.url)
    activeClients.push(fifthHost)
    const ch5 = await fifthHost.nextMessage()
    fifthHost.send({
      type: 'relay.host_register',
      version: RELAY_WIRE_VERSION,
      hostId: hosts[4]!.deviceId,
      ed25519PublicKey: hosts[4]!.ed25519PublicKey,
      timestampMs: nowMs,
      signature: signRelayHostAuth(hosts[4]!.ed25519PrivateKeyDer, {
        relayOrigin: String(ch5.relayOrigin),
        timestampMs: nowMs,
        challenge: String(ch5.challenge),
      }),
    })
    const quotaErr = await fifthHost.nextMessage()
    expect(quotaErr.code).toBe('QUOTA_EXCEEDED')
    expect((await fifthHost.waitClose()).code).toBe(4013)

    // Unauthenticated idle connection closes with 4008 after deadline
    const idleUnauth = await TestWsClient.connect(relay.url)
    activeClients.push(idleUnauth)
    await idleUnauth.nextMessage()
    nowMs += 6_000
    expect((await idleUnauth.waitClose()).code).toBe(4008)

    // Max 4 concurrent clients per room
    const fourClients = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const c = await TestWsClient.connect(relay.url)
        activeClients.push(c)
        await c.nextMessage()
        c.send({
          type: 'relay.client_connect',
          hostId: hosts[0]!.deviceId,
          clientId: generateDeviceIdentity().deviceId,
          payload: '{}',
        })
        return c
      }),
    )
    expect(fourClients).toHaveLength(4)
    const connectedMsgs = await Promise.all(
      Array.from({ length: 4 }, () => replacementHost0.nextMessage()),
    )
    for (const msg of connectedMsgs) {
      expect(msg.type).toBe('relay.client_connected')
    }

    const fifthClient = await TestWsClient.connect(relay.url)
    activeClients.push(fifthClient)
    await fifthClient.nextMessage()
    fifthClient.send({
      type: 'relay.client_connect',
      hostId: hosts[0]!.deviceId,
      clientId: generateDeviceIdentity().deviceId,
      payload: '{}',
    })
    const clientQuotaErr = await fifthClient.nextMessage()
    expect(clientQuotaErr.code).toBe('QUOTA_EXCEEDED')
  })

  it('rejects oversized >512 KiB frames (1009), invalid UTF-8 text (1007), and invalid 1-byte close (1002)', async () => {
    const relay = await createRemoteRelayServer()
    activeHandles.push(relay)

    const ws = await TestWsClient.connect(relay.url)
    activeClients.push(ws)
    await ws.nextMessage()
    ws.send({ type: 'relay.frame', peerId: 'p', payload: 'X'.repeat(550 * 1024) })
    expect((await ws.waitClose()).code).toBe(1009)

    // Raw TCP WebSocket test for invalid UTF-8 text -> 1007 and 1-byte close -> 1002
    const sendRawFrameAndReadClose = (
      opcode: number,
      payload: Buffer,
    ): Promise<{ readonly code: number; readonly payloadLen: number }> =>
      new Promise((resolveClose, reject) => {
        const sock = createConnection({ host: '127.0.0.1', port: relay.port })
        let upgraded = false
        let rx = Buffer.alloc(0)
        sock.once('connect', () => {
          sock.write(
            [
              'GET /v1 HTTP/1.1',
              `Host: 127.0.0.1:${String(relay.port)}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Version: 13',
              `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}`,
              '\r\n',
            ].join('\r\n'),
          )
        })
        sock.on('data', (chunk: Buffer) => {
          rx = Buffer.concat([rx, chunk])
          if (!upgraded) {
            const headerEnd = rx.indexOf('\r\n\r\n')
            if (headerEnd < 0) return
            upgraded = true
            rx = rx.subarray(headerEnd + 4)
            sock.write(encodeMaskedClientFrame(opcode, payload))
          }
          // Scan server frames for OP_CLOSE (0x88)
          let offset = 0
          while (offset + 2 <= rx.length) {
            const op = rx[offset]! & 0x0f
            let len = rx[offset + 1]! & 0x7f
            let hdrLen = 2
            if (len === 126) {
              if (offset + 4 > rx.length) break
              len = rx.readUInt16BE(offset + 2)
              hdrLen = 4
            }
            if (offset + hdrLen + len > rx.length) break
            if (op === 0x8) {
              const code = rx.readUInt16BE(offset + hdrLen)
              sock.destroy()
              resolveClose({ code, payloadLen: len })
              return
            }
            offset += hdrLen + len
          }
        })
        sock.on('error', reject)
      })

    // Invalid UTF-8 bytes in OP_TEXT -> 1007
    const invalidUtf8Res = await sendRawFrameAndReadClose(0x1, Buffer.from([0xff, 0xfe, 0x80]))
    expect(invalidUtf8Res.code).toBe(1007)
    expect(invalidUtf8Res.payloadLen).toBeLessThanOrEqual(125)
    // 1-byte OP_CLOSE -> 1002
    const shortCloseRes = await sendRawFrameAndReadClose(0x8, Buffer.from([0x03]))
    expect(shortCloseRes.code).toBe(1002)
    expect(shortCloseRes.payloadLen).toBeLessThanOrEqual(125)
    // 125-byte OP_CLOSE with 123 invalid UTF-8 bytes -> 1007 with server close frame <= 125B
    const badClose = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.alloc(123, 0x80)])
    const badCloseRes = await sendRawFrameAndReadClose(0x8, badClose)
    expect(badCloseRes.code).toBe(1007)
    expect(badCloseRes.payloadLen).toBeLessThanOrEqual(125)
  })

  it('hardens malformed HTTP targets, >64 empty fragments, non-minimal lengths, IPv6 /48 buckets, cross-host slot hijack, and persisted monthly usage', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'pact-relay-state-'))
    const usageStateFile = join(stateDir, 'monthly-usage.json')
    try {
      let nowMs = Date.UTC(2026, 6, 15, 12, 0, 0)
      const relay = await createRemoteRelayServer({
        trustProxy: true,
        maxConnectionsPerIpPrefix: 2,
        maxMonthlyBytes: 50_000,
        usageStateFile,
        now: () => nowMs,
      })
      activeHandles.push(relay)

      // 1. Malformed authority-like request target returns HTTP 400 without crashing relay
      const rawHttpResp = await new Promise<string>((resolveResp, reject) => {
        const sock = createConnection({ host: '127.0.0.1', port: relay.port })
        let data = ''
        sock.once('connect', () => {
          sock.write('GET //[::1]:bad/v1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
        })
        sock.on('data', (chunk) => {
          data += chunk.toString('utf8')
        })
        sock.on('end', () => resolveResp(data))
        sock.on('error', reject)
      })
      expect(rawHttpResp).toMatch(/^HTTP\/1\.1 400 /u)
      expect((await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`)).status).toBe(200)

      // 2. IPv6 zero-compressed /48 normalization maps different host addresses in same /48 to ONE bucket
      const v6A = await TestWsClient.connect(relay.url, { 'X-Forwarded-For': '2001:db8:1::1' })
      activeClients.push(v6A)
      await v6A.nextMessage()
      const v6B = await TestWsClient.connect(relay.url, {
        'X-Forwarded-For': '2001:0db8:0001:abcd::2',
      })
      activeClients.push(v6B)
      await v6B.nextMessage()
      await expect(
        TestWsClient.connect(relay.url, { 'X-Forwarded-For': '2001:db8:1:9999::3' }),
      ).rejects.toThrow(/WebSocket connection failed/u)
      v6A.close()
      v6B.close()
      await Promise.all([v6A.waitClose(), v6B.waitClose()])

      // 3. Cross-host pair_open collision returns PAIR_SLOT_BUSY without hijacking hostA's slot
      const relay2 = await createRemoteRelayServer({ now: () => nowMs })
      activeHandles.push(relay2)
      const hostA = generateDeviceIdentity()
      const hostB = generateDeviceIdentity()
      const { client: wsA } = await registerHost(relay2.url, hostA, { nowMs })
      const { client: wsB } = await registerHost(relay2.url, hostB, { nowMs })
      activeClients.push(wsA, wsB)
      const slot = generatePairingCode()
      wsA.send({ type: 'relay.pair_open', pairingSlotId: slot.pairingSlotId, ttlMs: 30_000 })
      expect((await wsA.nextMessage()).type).toBe('relay.pair_opened')
      wsB.send({ type: 'relay.pair_open', pairingSlotId: slot.pairingSlotId, ttlMs: 30_000 })
      const hijackErr = await wsB.nextMessage()
      expect(hijackErr.code).toBe('PAIR_SLOT_BUSY')

      // 4. >64 empty continuation fragments -> 1009; non-minimal 16-bit length -> 1002
      const sendRawSequence = (frames: Buffer[]): Promise<number> =>
        new Promise((resolveCode, reject) => {
          const sock = createConnection({ host: '127.0.0.1', port: relay2.port })
          let upgraded = false
          let rx = Buffer.alloc(0)
          sock.once('connect', () => {
            sock.write(
              [
                'GET /v1 HTTP/1.1',
                `Host: 127.0.0.1:${String(relay2.port)}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Version: 13',
                `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}`,
                '\r\n',
              ].join('\r\n'),
            )
          })
          sock.on('data', (chunk) => {
            rx = Buffer.concat([rx, chunk])
            if (!upgraded) {
              const idx = rx.indexOf('\r\n\r\n')
              if (idx < 0) return
              upgraded = true
              rx = rx.subarray(idx + 4)
              for (const frame of frames) sock.write(frame)
            }
            let offset = 0
            while (offset + 2 <= rx.length) {
              const op = rx[offset]! & 0x0f
              let len = rx[offset + 1]! & 0x7f
              let hdrLen = 2
              if (len === 126) {
                if (offset + 4 > rx.length) break
                len = rx.readUInt16BE(offset + 2)
                hdrLen = 4
              }
              if (offset + hdrLen + len > rx.length) break
              if (op === 0x8) {
                const code = rx.readUInt16BE(offset + hdrLen)
                sock.destroy()
                resolveCode(code)
                return
              }
              offset += hdrLen + len
            }
          })
          sock.on('error', reject)
        })

      // 65 empty continuation frames without FIN -> 1009
      const fragFrames: Buffer[] = [Buffer.from([0x01, 0x80, 0x12, 0x34, 0x56, 0x78])]
      for (let i = 0; i < 65; i += 1) {
        fragFrames.push(Buffer.from([0x00, 0x80, 0x12, 0x34, 0x56, 0x78]))
      }
      expect(await sendRawSequence(fragFrames)).toBe(1009)

      // Non-minimal 16-bit length encoding for 2-byte payload -> 1002
      const nonMinimal = Buffer.from([0x81, 0xfe, 0x00, 0x02, 0, 0, 0, 0, 0x7b, 0x7d])
      expect(await sendRawSequence([nonMinimal])).toBe(1002)

      // 5. relay.disconnect_peer distinguishes retryable timeout (4008) vs explicit disconnect (4003)
      const hostIdObj = generateDeviceIdentity()
      const { client: hWs } = await registerHost(relay.url, hostIdObj, { nowMs })
      activeClients.push(hWs)
      const cWs = await TestWsClient.connect(relay.url)
      activeClients.push(cWs)
      await cWs.nextMessage()
      cWs.send({
        type: 'relay.client_connect',
        hostId: hostIdObj.deviceId,
        clientId: generateDeviceIdentity().deviceId,
        payload: '{}',
      })
      const connectedNotice = await hWs.nextMessage()
      hWs.send({
        type: 'relay.disconnect_peer',
        peerId: String(connectedNotice.peerId),
        reason: 'timeout',
      })
      expect((await cWs.waitClose()).code).toBe(4008)

      // 6. Persisted monthly byte counter & tripped state survive Relay restart in same UTC month
      const usedBeforeRestart = relay.getMetrics().monthlyBytesUsed
      expect(usedBeforeRestart).toBeGreaterThan(0)
      await relay.close()
      activeHandles.splice(activeHandles.indexOf(relay), 1)

      const restarted = await createRemoteRelayServer({
        maxMonthlyBytes: 50_000,
        usageStateFile,
        now: () => nowMs,
      })
      activeHandles.push(restarted)
      expect(restarted.getMetrics().monthlyBytesUsed).toBeGreaterThanOrEqual(usedBeforeRestart)

      // Rollover to next UTC month resets persisted usage cleanly
      nowMs = Date.UTC(2026, 7, 1, 0, 0, 0)
      expect(restarted.getMetrics().monthlyBytesUsed).toBe(0)
      await restarted.close()
      activeHandles.splice(activeHandles.indexOf(restarted), 1)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('caps un-upgraded raw HTTP sockets against maxGlobalConnections and destroys them during close()', async () => {
    const relay = await createRemoteRelayServer({ maxGlobalConnections: 2 })
    activeHandles.push(relay)

    const s1 = createConnection({ host: relay.host, port: relay.port })
    const s2 = createConnection({ host: relay.host, port: relay.port })
    await Promise.all([
      new Promise<void>((res) => s1.once('connect', () => res())),
      new Promise<void>((res) => s2.once('connect', () => res())),
    ])
    // Hold sockets open as unfinished HTTP requests (never upgraded to WS)
    s1.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\n')
    s2.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\n')
    await new Promise((r) => setTimeout(r, 40))

    // 3rd raw socket exceeds maxGlobalConnections and is immediately closed by Relay
    const s3 = createConnection({ host: relay.host, port: relay.port })
    const s3Closed = await new Promise<boolean>((resolveClose) => {
      const timer = setTimeout(() => resolveClose(false), 1_500)
      s3.once('close', () => {
        clearTimeout(timer)
        resolveClose(true)
      })
      s3.on('error', () => undefined)
    })
    expect(s3Closed).toBe(true)

    // close() MUST destroy open un-upgraded HTTP sockets cleanly instead of hanging
    const closeStart = Date.now()
    await relay.close()
    activeHandles.splice(activeHandles.indexOf(relay), 1)
    expect(Date.now() - closeStart).toBeLessThan(1_500)
    s1.destroy()
    s2.destroy()
    s3.destroy()
  })

  it('supports browser WSS first-frame relay.auth with 1024B cap, timeout, origin checks, and host-registration block', async () => {
    const relayToken = 'browser-relay-secret-token-64chars-0123456789abcdef0123456789abc'
    const relay = await createRemoteRelayServer({
      relayToken,
      allowedWebOrigins: new Set(['https://pact.example.com', 'http://localhost:18790']),
      tokenAuthTimeoutMs: 120,
    })
    activeHandles.push(relay)

    // 1. Desktop Authorization: Bearer continues working seamlessly
    const hostIdentity = generateDeviceIdentity()
    const { client: hostWs } = await registerHost(relay.url, hostIdentity, {
      headers: { Authorization: `Bearer ${relayToken}` },
    })
    activeClients.push(hostWs)

    // 2. Origin: null and non-allowlisted Origins are rejected with 403
    await expect(
      TestWsClient.connect(relay.url, { Origin: 'null' }, [RELAY_BROWSER_AUTH_SUBPROTOCOL]),
    ).rejects.toThrow(/WebSocket connection failed/u)
    await expect(
      TestWsClient.connect(relay.url, { Origin: 'https://evil.example.com' }, [
        RELAY_BROWSER_AUTH_SUBPROTOCOL,
      ]),
    ).rejects.toThrow(/WebSocket connection failed/u)

    // 3. Mixing Bearer header with browser subprotocol or passing unknown subprotocols fails upgrade
    await expect(
      TestWsClient.connect(relay.url, { Authorization: `Bearer ${relayToken}` }, [
        RELAY_BROWSER_AUTH_SUBPROTOCOL,
      ]),
    ).rejects.toThrow(/WebSocket connection failed/u)
    await expect(TestWsClient.connect(relay.url, undefined, ['unknown.proto'])).rejects.toThrow(
      /WebSocket connection failed/u,
    )

    // 4. Wrong token in first frame gets unbilled UNAUTHORIZED + close 4001
    const usedBeforeWrong = relay.getMetrics().monthlyBytesUsed
    const badAuthClient = await TestWsClient.connect(
      relay.url,
      { Origin: 'https://pact.example.com' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(badAuthClient)
    expect(badAuthClient.ws.protocol).toBe(RELAY_BROWSER_AUTH_SUBPROTOCOL)
    badAuthClient.send({ type: 'relay.auth', version: RELAY_WIRE_VERSION, token: 'wrong-token' })
    expect(await badAuthClient.nextMessage()).toMatchObject({
      type: 'relay.error',
      code: 'UNAUTHORIZED',
    })
    expect((await badAuthClient.waitClose()).code).toBe(4001)
    expect(relay.getMetrics().monthlyBytesUsed).toBe(usedBeforeWrong)

    // 5. Missing first frame times out at tokenAuthTimeoutMs with UNAUTHORIZED + 4001
    const silentClient = await TestWsClient.connect(
      relay.url,
      { Origin: 'http://localhost:18790' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(silentClient)
    expect(await silentClient.nextMessage()).toMatchObject({
      type: 'relay.error',
      code: 'UNAUTHORIZED',
    })
    expect((await silentClient.waitClose()).code).toBe(4001)

    // 6. Oversized (> 1024B) pre-auth frame is rejected with 1009 at physical WS layer
    const oversizedClient = await TestWsClient.connect(
      relay.url,
      { Origin: 'https://pact.example.com' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(oversizedClient)
    oversizedClient.ws.send('x'.repeat(1025))
    expect((await oversizedClient.waitClose()).code).toBe(1009)

    // 7. Valid first-frame relay.auth transitions to relay.challenge, restores large message cap,
    //    allows client_connect, and forbids relay.host_register on browser auth connections
    const goodClient = await TestWsClient.connect(
      relay.url,
      { Origin: 'https://pact.example.com' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(goodClient)
    goodClient.send({ type: 'relay.auth', version: RELAY_WIRE_VERSION, token: relayToken })
    const challenge = await goodClient.nextMessage()
    expect(challenge).toMatchObject({ type: 'relay.challenge', version: RELAY_WIRE_VERSION })

    const fakeWebIdentity = generateDeviceIdentity()
    goodClient.send({
      type: 'relay.client_connect',
      hostId: hostIdentity.deviceId,
      clientId: fakeWebIdentity.deviceId,
      payload: 'p'.repeat(4096), // proves maxMessageBytes was lifted above 1024B post-auth
    })
    const forwarded = await hostWs.nextMessage()
    expect(forwarded).toMatchObject({
      type: 'relay.client_connected',
      clientId: fakeWebIdentity.deviceId,
      payload: 'p'.repeat(4096),
    })

    // Browser auth connection trying to register as host must be closed with 4003
    const browserHostAttempt = await TestWsClient.connect(
      relay.url,
      { Origin: 'https://pact.example.com' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(browserHostAttempt)
    browserHostAttempt.send({ type: 'relay.auth', version: RELAY_WIRE_VERSION, token: relayToken })
    const hostChallenge = await browserHostAttempt.nextMessage()
    const ts = Date.now()
    browserHostAttempt.send({
      type: 'relay.host_register',
      version: RELAY_WIRE_VERSION,
      hostId: fakeWebIdentity.deviceId,
      ed25519PublicKey: fakeWebIdentity.ed25519PublicKey,
      timestampMs: ts,
      signature: signRelayHostAuth(fakeWebIdentity.ed25519PrivateKeyDer, {
        relayOrigin: String(hostChallenge.relayOrigin),
        challenge: String(hostChallenge.challenge),
        timestampMs: ts,
      }),
    })
    expect((await browserHostAttempt.waitClose()).code).toBe(4003)
  })

  it('blocks unauthenticated OP_PING billing DoS, supports open-mode empty token, and parses allowed web origins safely', async () => {
    // 1. parseAllowedWebOrigins handles trailing commas & fails closed on comma-only input
    expect(parseAllowedWebOrigins(undefined)).toBeUndefined()
    expect(parseAllowedWebOrigins('   ')).toBeUndefined()
    expect(
      parseAllowedWebOrigins('https://PACT.example.com:443, , http://localhost:18790,'),
    ).toEqual(new Set(['https://pact.example.com', 'http://localhost:18790']))
    expect(() => parseAllowedWebOrigins(',')).toThrow(/PACT_RELAY_ALLOWED_WEB_ORIGINS/u)
    expect(() => parseAllowedWebOrigins('http://evil.example.com')).toThrow(
      /PACT_RELAY_ALLOWED_WEB_ORIGINS/u,
    )

    // 2. Unauthenticated OP_PING before relay.auth must NOT bill monthlyBytesUsed or trip breaker
    const tokenRelay = await createRemoteRelayServer({
      relayToken: 'secret-token-for-ping-dos-check',
      maxMonthlyBytes: 512,
      tokenAuthTimeoutMs: 5_000,
    })
    activeHandles.push(tokenRelay)

    const usedBeforePing = tokenRelay.getMetrics().monthlyBytesUsed
    const pingCloseCode = await new Promise<number>((resolveClose, reject) => {
      const sock = createConnection({ host: tokenRelay.host, port: tokenRelay.port })
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error('Timed out waiting for pre-auth ping close'))
      }, 4_000)
      let upgraded = false
      let rx = Buffer.alloc(0)
      sock.on('connect', () => {
        sock.write(
          [
            'GET /v1 HTTP/1.1',
            `Host: ${tokenRelay.host}:${String(tokenRelay.port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `Sec-WebSocket-Protocol: ${RELAY_BROWSER_AUTH_SUBPROTOCOL}`,
            '\r\n',
          ].join('\r\n'),
        )
      })
      sock.on('data', (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk])
        if (!upgraded) {
          const headerEnd = rx.indexOf('\r\n\r\n')
          if (headerEnd < 0) return
          upgraded = true
          rx = rx.subarray(headerEnd + 4)
          // Send 4 masked 125B OP_PING frames before relay.auth
          const pingFrame = encodeMaskedClientFrame(0x9, Buffer.alloc(125, 0x41))
          sock.write(Buffer.concat([pingFrame, pingFrame, pingFrame, pingFrame]))
        }
        // Inspect server close frame (0x88, len >= 2, big-endian 16-bit code)
        if (rx.length >= 4 && rx[0] === 0x88 && (rx[1]! & 0x7f) >= 2) {
          clearTimeout(timer)
          const code = rx.readUInt16BE(2)
          sock.destroy()
          resolveClose(code)
        }
      })
      sock.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    expect(pingCloseCode).toBe(1008)
    expect(tokenRelay.getMetrics().monthlyBytesUsed).toBe(usedBeforePing)
    expect(tokenRelay.getMetrics().monthlyTripped).toBe(false)

    // 3. Open-mode relay accepts browser pact-relay.v2.auth with token: "" and still blocks host_register
    const openRelay = await createRemoteRelayServer({ tokenAuthTimeoutMs: 2_000 })
    activeHandles.push(openRelay)
    const openBrowser = await TestWsClient.connect(
      openRelay.url,
      { Origin: 'https://pact.example.com' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(openBrowser)
    openBrowser.send({ type: 'relay.auth', version: RELAY_WIRE_VERSION, token: '' })
    const challenge = await openBrowser.nextMessage()
    expect(challenge).toMatchObject({ type: 'relay.challenge', version: RELAY_WIRE_VERSION })
    const fakeHost = generateDeviceIdentity()
    const ts = Date.now()
    openBrowser.send({
      type: 'relay.host_register',
      version: RELAY_WIRE_VERSION,
      hostId: fakeHost.deviceId,
      ed25519PublicKey: fakeHost.ed25519PublicKey,
      timestampMs: ts,
      signature: signRelayHostAuth(fakeHost.ed25519PrivateKeyDer, {
        relayOrigin: String(challenge.relayOrigin),
        challenge: String(challenge.challenge),
        timestampMs: ts,
      }),
    })
    expect((await openBrowser.waitClose()).code).toBe(4003)
  })

  it('warns without leaking file path when usageStateFile is corrupt while ignoring ENOENT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pact-relay-state-'))
    try {
      const missingPath = join(dir, 'fresh-missing.json')
      const missingWarnings: string[] = []
      const freshRelay = await createRemoteRelayServer({
        usageStateFile: missingPath,
        onWarning: (msg) => missingWarnings.push(msg),
      })
      activeHandles.push(freshRelay)
      expect(missingWarnings).toEqual([])

      const corruptPath = join(dir, 'corrupt-state.json')
      writeFileSync(corruptPath, '{not valid json', 'utf8')
      const corruptWarnings: string[] = []
      const corruptRelay = await createRemoteRelayServer({
        usageStateFile: corruptPath,
        onWarning: (msg) => corruptWarnings.push(msg),
      })
      activeHandles.push(corruptRelay)
      expect(corruptWarnings).toHaveLength(1)
      expect(corruptWarnings[0]).toContain('usage_state_load_failed')
      expect(corruptWarnings[0]).toContain('reason=INVALID_STATE')
      expect(corruptWarnings[0]).not.toContain(corruptPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('W4.2 binary framing & 32-bit XOR: unmasks boundary lengths, assembles fragmented OP_BINARY with interleaved OP_PING, rejects pre-auth OP_BINARY (1003), and validates binary envelopes', async () => {
    const relay = await createRemoteRelayServer({ relayToken: 'tok-w42-bin' })
    activeHandles.push(relay)

    // 1. Pre-auth browser awaiting_token & unauthenticated connections reject OP_BINARY with 1003
    const awaitingToken = await TestWsClient.connect(
      relay.url,
      { Origin: 'https://pact.example.com' },
      [RELAY_BROWSER_AUTH_SUBPROTOCOL],
    )
    activeClients.push(awaitingToken)
    awaitingToken.sendBinary(Buffer.from([0x01, 0x01, 0x61, 0x42]))
    expect((await awaitingToken.waitClose()).code).toBe(1003)

    const unauth = await TestWsClient.connect(relay.url, { Authorization: 'Bearer tok-w42-bin' })
    activeClients.push(unauth)
    await unauth.nextMessage()
    unauth.sendBinary(Buffer.from([0x01, 0x01, 0x61, 0x42]))
    expect((await unauth.waitClose()).code).toBe(1003)

    // 2. Register Host + connect Client
    const host = generateDeviceIdentity()
    const client = generateDeviceIdentity()
    const { client: hostWs } = await registerHost(relay.url, host, {
      headers: { Authorization: 'Bearer tok-w42-bin' },
    })
    activeClients.push(hostWs)

    const clientWs = await TestWsClient.connect(relay.url, {
      Authorization: 'Bearer tok-w42-bin',
    })
    activeClients.push(clientWs)
    await clientWs.nextMessage()
    clientWs.send({
      type: 'relay.client_connect',
      hostId: host.deviceId,
      clientId: client.deviceId,
      payload: '{}',
    })
    const peerId = String((await hostWs.nextMessage()).peerId)

    // 3. 32-bit word XOR unmasking parity across boundary payload sizes (1..380 KiB)
    for (const size of [1, 2, 3, 4, 5, 7, 15, 16, 125, 126, 65_536, 380 * 1024]) {
      const payload = Buffer.allocUnsafe(size)
      for (let i = 0; i < size; i += 1) payload[i] = (i * 131 + 17) & 0xff
      hostWs.sendBinary(encodeBinaryRelayFrame(peerId, payload))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Verify each payload size sequentially.
      const got = decodeBinaryRelayFrame(await clientWs.nextBinary())
      expect(got.peerId).toBe(host.deviceId)
      expect(got.payload.equals(payload)).toBe(true)
    }

    // 4. Malformed binary envelopes (wrong type, non-ASCII peerId, empty payload) -> BAD_FRAME
    hostWs.sendBinary(Buffer.from([0x02, 0x04, 0x61, 0x62, 0x63, 0x64, 0x99]))
    expect(await hostWs.nextMessage()).toMatchObject({ type: 'relay.error', code: 'BAD_FRAME' })
    hostWs.sendBinary(Buffer.from([0x01, 0x02, 0x80, 0x61, 0x99]))
    expect(await hostWs.nextMessage()).toMatchObject({ type: 'relay.error', code: 'BAD_FRAME' })

    // 5. Fragmented OP_BINARY with interleaved OP_PING over raw TCP delivers exact reassembled bytes
    const fragPayload = Buffer.from(
      'fragmented-binary-payload-with-interleaved-ping-0123456789',
      'utf8',
    )
    const rawBin = encodeBinaryRelayFrame(host.deviceId, fragPayload)
    const splitAt = Math.floor(rawBin.length / 2)
    const sock = createConnection({ host: '127.0.0.1', port: relay.port })
    let pongSeen = false
    const client2Connected = new Promise<string>((resolvePeerId, reject) => {
      let upgraded = false
      let rx = Buffer.alloc(0)
      sock.once('connect', () => {
        sock.write(
          [
            'GET /v1 HTTP/1.1',
            `Host: 127.0.0.1:${String(relay.port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Version: 13',
            `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}`,
            'Authorization: Bearer tok-w42-bin',
            '\r\n',
          ].join('\r\n'),
        )
      })
      sock.on('data', (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk])
        if (!upgraded) {
          const end = rx.indexOf('\r\n\r\n')
          if (end < 0) return
          upgraded = true
          rx = rx.subarray(end + 4)
          sock.write(
            encodeMaskedClientFrame(
              0x1,
              Buffer.from(
                JSON.stringify({
                  type: 'relay.client_connect',
                  hostId: host.deviceId,
                  clientId: generateDeviceIdentity().deviceId,
                  payload: '{}',
                }),
                'utf8',
              ),
            ),
          )
          void hostWs.nextMessage().then((msg) => {
            const p2 = String(msg.peerId)
            sock.write(encodeMaskedClientFrame(0x2, rawBin.subarray(0, splitAt), false))
            sock.write(encodeMaskedClientFrame(0x9, Buffer.from('hi', 'utf8'), true))
            sock.write(encodeMaskedClientFrame(0x0, rawBin.subarray(splitAt), true))
            resolvePeerId(p2)
            return undefined
          }, reject)
        }
        // Scan for OP_PONG (0x8a)
        let off = 0
        while (off + 2 <= rx.length) {
          const op = rx[off]! & 0x0f
          let len = rx[off + 1]! & 0x7f
          let hdr = 2
          if (len === 126) {
            if (off + 4 > rx.length) break
            len = rx.readUInt16BE(off + 2)
            hdr = 4
          }
          if (off + hdr + len > rx.length) break
          if (op === 0xa) pongSeen = true
          off += hdr + len
        }
      })
      sock.on('error', reject)
    })
    const peer2Id = await client2Connected
    const gotFrag = decodeBinaryRelayFrame(await hostWs.nextBinary())
    expect(gotFrag.peerId).toBe(peer2Id)
    expect(gotFrag.payload.equals(fragPayload)).toBe(true)
    expect(pongSeen).toBe(true)
    sock.destroy()
  })

  it('W4.2 async monthly quota: flushes on 256 KiB threshold, handles UTC rollover across flushes, emits sanitized warning on write error, and rejects close() if final persist fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pact-relay-async-quota-'))
    try {
      const usageStateFile = join(dir, 'usage.json')
      let nowMs = Date.UTC(2026, 8, 30, 23, 59, 50)
      const relay = await createRemoteRelayServer({
        usageStateFile,
        now: () => nowMs,
      })
      activeHandles.push(relay)

      const host = generateDeviceIdentity()
      const client = generateDeviceIdentity()
      const { client: hostWs } = await registerHost(relay.url, host, { nowMs })
      activeClients.push(hostWs)
      const clientWs = await TestWsClient.connect(relay.url)
      activeClients.push(clientWs)
      await clientWs.nextMessage()
      clientWs.send({
        type: 'relay.client_connect',
        hostId: host.deviceId,
        clientId: client.deviceId,
        payload: '{}',
      })
      const peerId = String((await hostWs.nextMessage()).peerId)

      // Exceed 256 KiB flush threshold without closing -> file must flush asynchronously
      const chunk = Buffer.alloc(300 * 1024, 0x41)
      hostWs.sendBinary(encodeBinaryRelayFrame(peerId, chunk))
      await clientWs.nextBinary()

      const deadline = Date.now() + 2_000
      let persisted: { month: string; bytes: number; tripped: boolean } | undefined
      while (Date.now() < deadline) {
        try {
          persisted = JSON.parse(readFileSync(usageStateFile, 'utf8'))
          if (persisted && persisted.bytes >= 300 * 1024) break
        } catch {
          // Wait for async flush
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded poll for async flush file.
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(persisted?.month).toBe('2026-09')
      expect(persisted?.bytes).toBeGreaterThanOrEqual(300 * 1024)

      // Close sockets cleanly, then advance UTC month and verify rollover resets & persists cleanly on close()
      clientWs.close()
      hostWs.close()
      await Promise.all([clientWs.waitClose(), hostWs.waitClose()])
      nowMs = Date.UTC(2026, 9, 1, 0, 0, 5)
      expect(relay.getMetrics().monthlyKey).toBe('2026-10')
      expect(relay.getMetrics().monthlyBytesUsed).toBe(0)
      await Promise.all([relay.close(), relay.close()]) // idempotent close()
      activeHandles.splice(activeHandles.indexOf(relay), 1)

      const afterClose = toRecord(JSON.parse(readFileSync(usageStateFile, 'utf8')))
      expect(afterClose).toEqual({ month: '2026-10', bytes: 0, tripped: false })

      // Unwritable usageStateFile (path is a directory) warns once without leaking path and rejects close()
      const warnings: string[] = []
      const failingRelay = await createRemoteRelayServer({
        usageStateFile: dir,
        onWarning: (msg) => warnings.push(msg),
      })
      const badClient = await TestWsClient.connect(failingRelay.url)
      await badClient.nextMessage()
      badClient.close()
      await expect(failingRelay.close()).rejects.toThrow(/persist monthly usage/u)
      expect(warnings.some((w) => w.includes('usage_state_persist_failed'))).toBe(true)
      for (const w of warnings) expect(w).not.toContain(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Shard B1/B2: closes v2 browser auth with 4002 (no token oracle) and suppresses duplicate peer_disconnected on late pipelined host frames', async () => {
    const relayToken = 'shard-b-token'
    const relay = await createRemoteRelayServer({ relayToken })
    activeHandles.push(relay)

    // 1. B1: Valid token + old wire version 2 closes with 4002 (incompatible_version); wrong token + v2 still closes 4001.
    const badTokBrowser = await TestWsClient.connect(relay.url, undefined, [
      RELAY_BROWSER_AUTH_SUBPROTOCOL,
    ])
    activeClients.push(badTokBrowser)
    badTokBrowser.send({ type: 'relay.auth', version: 2, token: 'wrong-token' })
    expect((await badTokBrowser.waitClose()).code).toBe(4001)

    const oldVerBrowser = await TestWsClient.connect(relay.url, undefined, [
      RELAY_BROWSER_AUTH_SUBPROTOCOL,
    ])
    activeClients.push(oldVerBrowser)
    oldVerBrowser.send({ type: 'relay.auth', version: 2, token: relayToken })
    expect((await oldVerBrowser.waitClose()).code).toBe(4002)

    // 2. B2: Client disconnects while Host sends 2 pipelined binary frames -> Host gets at most ONE peer_disconnected.
    const host = generateDeviceIdentity()
    const client = generateDeviceIdentity()
    const { client: hostWs } = await registerHost(relay.url, host, {
      headers: { authorization: `Bearer ${relayToken}` },
    })
    activeClients.push(hostWs)
    const clientWs = await TestWsClient.connect(relay.url, {
      authorization: `Bearer ${relayToken}`,
    })
    activeClients.push(clientWs)
    await clientWs.nextMessage()
    clientWs.send({
      type: 'relay.client_connect',
      hostId: host.deviceId,
      clientId: client.deviceId,
      payload: '{}',
    })
    const peerId = String((await hostWs.nextMessage()).peerId)

    clientWs.close()
    await clientWs.waitClose()
    const firstDisconnect = await hostWs.nextMessage()
    expect(firstDisconnect).toMatchObject({
      type: 'relay.peer_disconnected',
      peerId,
      reason: 'client_disconnected',
    })

    // Late pipelined host frames targeting the already-disconnected peer MUST NOT emit duplicate peer_disconnected.
    hostWs.sendBinary(encodeBinaryRelayFrame(peerId, Buffer.from('late-frag-1')))
    hostWs.sendBinary(encodeBinaryRelayFrame(peerId, Buffer.from('late-frag-2')))
    // Connect a second client so we have a deterministic barrier proving the late frames were already processed.
    const client2 = generateDeviceIdentity()
    const client2Ws = await TestWsClient.connect(relay.url, {
      authorization: `Bearer ${relayToken}`,
    })
    activeClients.push(client2Ws)
    await client2Ws.nextMessage()
    client2Ws.send({
      type: 'relay.client_connect',
      hostId: host.deviceId,
      clientId: client2.deviceId,
      payload: '{}',
    })
    const nextHostMsg = await hostWs.nextMessage()
    expect(nextHostMsg.type).toBe('relay.client_connected')
  })

  it('enforces fail-closed non-loopback token policy in CLI while allowing loopback and explicit opt-in (R07)', () => {
    expect(isLoopbackBindHost('127.0.0.1')).toBe(true)
    expect(isLoopbackBindHost('::1')).toBe(true)
    expect(isLoopbackBindHost('[::1]')).toBe(true)
    expect(isLoopbackBindHost(' LOCALHOST ')).toBe(true)
    expect(isLoopbackBindHost('0.0.0.0')).toBe(false)
    expect(isLoopbackBindHost('::')).toBe(false)

    expect(() =>
      validateRelayCliBindPolicy({ host: '127.0.0.1', relayToken: undefined, allowOpenEnv: '' }),
    ).not.toThrow()
    expect(() =>
      validateRelayCliBindPolicy({ host: '[::1]', relayToken: undefined, allowOpenEnv: '' }),
    ).not.toThrow()
    expect(() =>
      validateRelayCliBindPolicy({ host: '0.0.0.0', relayToken: 'tok-1', allowOpenEnv: '' }),
    ).not.toThrow()
    expect(() =>
      validateRelayCliBindPolicy({ host: '0.0.0.0', relayToken: undefined, allowOpenEnv: 'true' }),
    ).not.toThrow()
    expect(() =>
      validateRelayCliBindPolicy({ host: '0.0.0.0', relayToken: undefined, allowOpenEnv: '1' }),
    ).not.toThrow()
    expect(() =>
      validateRelayCliBindPolicy({ host: '0.0.0.0', relayToken: undefined, allowOpenEnv: '' }),
    ).toThrow(/PACT_RELAY_TOKEN/u)

    const cliPath = resolve(import.meta.dirname, 'cli.ts')
    const rejected = spawnSync(process.execPath, [cliPath], {
      env: {
        ...process.env,
        HOST: '0.0.0.0',
        PORT: '18787',
        PACT_RELAY_TOKEN: '',
        PACT_RELAY_ALLOW_OPEN: '',
      },
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(rejected.status).not.toBe(0)
    expect(rejected.stderr).toContain('PACT_RELAY_TOKEN')
  })
})
