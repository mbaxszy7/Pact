import type { Duplex } from 'node:stream'

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConversationPatch, RemoteEncryptedAppMessage, RpcResult } from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  conversationPatchSchema,
  defaultBuiltInAdvisorRole,
  imageWriteStateSchema,
  providerUsageSnapshotSchema,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RELAY_WIRE_VERSION,
  REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST,
  REMOTE_HOST_MAX_UPLOAD_BYTES,
  REMOTE_MAX_FRAME_BYTES,
  remoteEncryptedAppMessageSchema,
  remoteRelayClientMessageSchema,
  remoteRelayServerMessageSchema,
  remoteSessionHandshakeMessageSchema,
  validateRemoteWorkspaceRelativePath,
  type ProviderUsageSnapshot,
  type RoleDelegationSummary,
} from '@pact/contracts'
import { createRemoteRelayServer } from '@pact/remote-relay'

import type { UtilityProcessClient } from '../../utility-process/client'

import {
  computeSessionTranscriptHash,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  deriveSessionKeys,
  encodeAndEncryptLogicalMessage,
  encodeBinaryRelayFrame,
  generateDeviceIdentity,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signSessionClientHello,
} from './crypto'
import { RemoteControlStore, type SecretStorageAdapter } from './remote-control-store'
import {
  RemoteHostService,
  sanitizeConversationPatchForRemoteWire,
  sanitizeRemoteRpcValueForRemoteWire,
} from './remote-host-service'
import { RemotePatchCoalescer } from './remote-patch-coalescer'
import { RemoteHostRoomRateLimiter, RemotePeerFrameWriter } from './remote-peer-frame-writer'
import {
  createRemoteConnectionQuotaState,
  projectUninterestedConversationPatchForRemoteWire,
  RemoteRpcExecutor,
  resetRemoteConnectionWorkspaceQuota,
} from './remote-rpc-executor'

const UUID_SESSION = '11111111-1111-4111-8111-111111111111'
const UUID_MSG = '33333333-3333-4333-8333-333333333333'
const UUID_OWNER = '44444444-4444-4444-8444-444444444444'
const reqUuid = (n: number): string => `aaaa0000-0000-4000-8000-${String(n).padStart(12, '0')}`

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-remote-host-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

function stubUtilityClient(overrides: Partial<UtilityProcessClient>): UtilityProcessClient {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test double implements the UtilityProcessClient surface under test.
  return new Proxy(overrides, {
    get(target, prop) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop)
      return () =>
        Promise.resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'stub' } })
    },
  }) as unknown as UtilityProcessClient
}

function writeWsFrame(socket: Duplex, opcode: number, payload: Buffer): void {
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
  socket.write(Buffer.concat([header, payload]))
}

async function startFakeIncompatibleRelay(
  mode: 'bad_challenge' | 'pre_challenge_4002',
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const sockets = new Set<Duplex>()
  const server = createServer()
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    if (mode === 'bad_challenge') {
      const text = JSON.stringify({
        type: 'relay.challenge',
        version: REMOTE_RELAY_WIRE_VERSION + 1,
        challenge: randomNonce32(),
        timestampMs: Date.now(),
        relayOrigin: `ws://127.0.0.1:${String(port)}/v1`,
        maxFrameBytes: REMOTE_MAX_FRAME_BYTES,
      })
      writeWsFrame(socket, 0x1, Buffer.from(text, 'utf8'))
    } else {
      const reason = Buffer.from('Incompatible Pact protocol version', 'utf8')
      const closePayload = Buffer.alloc(2 + reason.length)
      closePayload.writeUInt16BE(4002, 0)
      reason.copy(closePayload, 2)
      writeWsFrame(socket, 0x8, closePayload)
      socket.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Expected TCP listen address')
  }
  return {
    url: `ws://127.0.0.1:${String(addr.port)}/v1`,
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function makePatch(
  seq: number,
  mode: 'replace' | 'append',
  contentRevision: number,
  text: string,
  previousRevision?: number,
): ConversationPatch {
  const now = '2026-12-10T00:00:00.000Z'
  return {
    version: 'conversation-patch-v1',
    sessionId: UUID_SESSION,
    observation: {
      incarnation: UUID_OWNER,
      sequence: seq,
    },
    session: {
      id: UUID_SESSION,
      title: 'Remote Session',
      titleSource: 'user',
      status: 'discussing',
      activity: { state: 'agent_working', agentId: 'codex' },
      hasUnread: false,
      updatedAt: now,
    },
    messages: [
      {
        message: {
          id: UUID_MSG,
          sessionId: UUID_SESSION,
          role: 'assistant',
          contentRevision,
          state: 'streaming',
          sequence: 1,
          createdAt: now,
          updatedAt: now,
        },
        mode,
        text,
        ...(previousRevision !== undefined ? { previousRevision } : {}),
        hasComments: false,
      },
    ],
    runs: [],
    activities: [],
    activityStates: [],
  }
}

describe('sanitizeRemoteRpcValueForRemoteWire native payload parity', () => {
  it('preserves provider extraUsage, session-settings effectiveDefaultPermissionMode, outcomeKind=done, and fanoutBatch payloads verbatim', () => {
    const extraUsage = {
      enabled: true,
      usedMinor: 5310,
      limitMinor: null,
      usedPercent: null,
      currency: 'USD',
      decimalPlaces: 2,
    }
    const usageSnapshot = providerUsageSnapshotSchema.parse({
      provider: 'claude',
      revision: 3,
      status: 'partial',
      fiveHour: null,
      sevenDay: null,
      extraUsage,
      checkedAt: '2026-12-15T12:00:00.000Z',
      cooldownUntil: null,
      identityConfirmed: true,
    } satisfies ProviderUsageSnapshot)

    expect(
      sanitizeRemoteRpcValueForRemoteWire('provider-usage.get.request', usageSnapshot),
    ).toStrictEqual(usageSnapshot)
    expect(
      sanitizeRemoteRpcValueForRemoteWire('provider-usage.refresh.request', usageSnapshot),
    ).toStrictEqual(usageSnapshot)

    const sessionSettings = {
      session: { id: 'session-1' },
      modelCatalogs: { claude: { status: 'available' }, codex: { status: 'available' } },
      effectiveDefaultPermissionMode: 'full',
    }
    expect(
      sanitizeRemoteRpcValueForRemoteWire('session-settings.get.request', sessionSettings),
    ).toStrictEqual(sessionSettings)
  })
})

describe('B-P2 RemoteHost regression invariants', () => {
  it('keeps chunked E2EE Base64 frames <= 512 KiB for 400 KiB and 2 MiB payloads', () => {
    const sharedSecret = Buffer.alloc(32, 0x42)
    const transcript = Buffer.alloc(32, 0x77)
    const keys = deriveSessionKeys(sharedSecret, transcript)
    const hostChan = new RemoteAeadChannel('host', keys)
    const clientChan = new RemoteAeadChannel('client', keys)
    const reassembler = new RemoteMessageReassembler()

    for (const size of [400 * 1024, 2 * 1024 * 1024]) {
      const payload = Buffer.alloc(size, 0x61)
      const frames = encodeAndEncryptLogicalMessage(hostChan, payload, 1)
      expect(frames.length).toBeGreaterThan(1)
      let reassembled: Uint8Array | undefined
      for (const frame of frames) {
        const b64 = frame.toString('base64')
        expect(b64.length).toBeLessThanOrEqual(REMOTE_MAX_FRAME_BYTES)
        expect(
          remoteRelayClientMessageSchema.safeParse({
            type: 'relay.frame',
            peerId: 'peer-1',
            payload: b64,
          }).success,
        ).toBe(true)
        const decrypted = clientChan.decryptFrame(Buffer.from(b64, 'base64'))
        reassembled = reassembler.admit(decrypted)
      }
      expect(reassembled && Buffer.from(reassembled).equals(payload)).toBe(true)
    }
  })

  it('never touches safeStorage on unconfigured cold startup and caches encrypted secrets', async () => {
    const dir = await makeTempDir()
    const isEncryptionAvailable = vi.fn<() => boolean>(() => true)
    const getSelectedStorageBackend = vi.fn<() => string>(() => 'keychain')
    const encryptString = vi.fn<(text: string) => Buffer>((text) =>
      Buffer.from(`enc:${text}`, 'utf8'),
    )
    const decryptString = vi.fn<(buf: Buffer) => string>((buf) =>
      buf.toString('utf8').replace(/^enc:/u, ''),
    )
    const spyStorage: SecretStorageAdapter = {
      isEncryptionAvailable,
      getSelectedStorageBackend,
      encryptString,
      decryptString,
    }

    const store = new RemoteControlStore({ userDataDir: dir, secretStorage: spyStorage })
    const snap = store.getSnapshot()
    expect(snap.relayUrl).toBeUndefined()
    expect(snap.safeStorageWarning).toBeUndefined()
    expect(isEncryptionAvailable).not.toHaveBeenCalled()
    expect(getSelectedStorageBackend).not.toHaveBeenCalled()
    expect(encryptString).not.toHaveBeenCalled()
    expect(decryptString).not.toHaveBeenCalled()

    store.setRelayConfig('ws://127.0.0.1:8787/v1', 'secret-token')
    const encCallsAfterRelay = encryptString.mock.calls.length
    expect(encCallsAfterRelay).toBe(3)
    store.setSidebarPeerOrder(['local:p1', 'remote:h1'])
    expect(encryptString.mock.calls.length).toBe(encCallsAfterRelay)

    // Cold restart after clearRelayConfig() MUST make ZERO safeStorage / Keychain calls
    store.clearRelayConfig()
    isEncryptionAvailable.mockClear()
    getSelectedStorageBackend.mockClear()
    encryptString.mockClear()
    decryptString.mockClear()

    const originalDeviceId = store.getSnapshot().hostDeviceId
    const coldAfterClear = new RemoteControlStore({ userDataDir: dir, secretStorage: spyStorage })
    expect(coldAfterClear.getSnapshot().relayUrl).toBeUndefined()
    expect(coldAfterClear.getSnapshot().hostDeviceId).toBe(originalDeviceId)
    expect(isEncryptionAvailable).not.toHaveBeenCalled()
    expect(getSelectedStorageBackend).not.toHaveBeenCalled()
    expect(encryptString).not.toHaveBeenCalled()
    expect(decryptString).not.toHaveBeenCalled()

    // Re-configuring Relay after cold clear MUST unlock the original persisted deviceId (never overwrite with ephemeral key!)
    expect(coldAfterClear.ensureSecretsUnlocked()).toBe(true)
    expect(coldAfterClear.getSnapshot().identity.deviceId).toBe(originalDeviceId)
  })

  it('batches patches losslessly with exact sequences & progress, and preserves activityRunIds & receivedInputIds on degradedResync', () => {
    const emitted: RemoteEncryptedAppMessage[] = []
    let bufferedBytes = 0
    const coalescer = new RemotePatchCoalescer({
      coalesceMs: 200,
      getBufferedBytes: () => bufferedBytes,
      onEmitMessage: (msg) => {
        emitted.push(msg)
        return true
      },
    })

    const p1 = makePatch(1, 'replace', 1, 'Hello ')
    const check = conversationPatchSchema.safeParse(p1)
    expect(check.success ? 'ok' : check.error.issues).toBe('ok')
    coalescer.enqueue(p1, true)
    coalescer.enqueue(makePatch(2, 'append', 2, 'world', 1), true)
    coalescer.enqueue(makePatch(3, 'append', 3, '!', 2), false)
    coalescer.flushNow()

    expect(emitted).toHaveLength(1)
    const batchMsg = emitted[0]
    expect(batchMsg?.kind).toBe('push.conversation_patch_batch')
    const batchItems = batchMsg?.kind === 'push.conversation_patch_batch' ? batchMsg.items : []
    expect(batchItems.map((item) => item.patch.observation.sequence)).toEqual([1, 2, 3])
    expect(batchItems.map((item) => item.progress)).toEqual([true, true, false])

    emitted.length = 0
    const RUN_ID = '88888888-8888-4888-8888-888888888888'
    const INPUT_ID = '99999999-9999-4999-8999-999999999999'
    const p9: ConversationPatch = {
      ...makePatch(9, 'append', 9, 'stale', 8),
      receivedInputIds: [INPUT_ID],
      activityStates: [
        {
          runId: RUN_ID,
          status: 'completed',
        },
      ],
    }
    coalescer.enqueue(p9, true)
    bufferedBytes = 3 * 1024 * 1024
    coalescer.enqueue(makePatch(10, 'append', 10, 'latest', 9), true)
    bufferedBytes = 0
    coalescer.flushNow()

    expect(emitted).toHaveLength(1)
    const resyncMsg = emitted[0]
    expect(resyncMsg?.kind).toBe('push.conversation_patch')
    const resyncPatch = resyncMsg?.kind === 'push.conversation_patch' ? resyncMsg.patch : undefined
    expect(resyncPatch?.observation.sequence).toBe(10)
    expect(resyncPatch?.resync?.messages).toBe(true)
    expect(resyncPatch?.resync?.activityRunIds).toEqual([RUN_ID])
    expect(resyncPatch?.receivedInputIds).toEqual([INPUT_ID])
    expect(remoteEncryptedAppMessageSchema.safeParse(resyncMsg).success).toBe(true)

    // Degraded resync with >4 activityRunIds and >1 receivedInputIds MUST remain schema-valid!
    emitted.length = 0
    bufferedBytes = 3 * 1024 * 1024
    for (let i = 1; i <= 6; i += 1) {
      coalescer.enqueue(
        {
          ...makePatch(10 + i, 'append', 10 + i, `burst-${String(i)}`, 9 + i),
          receivedInputIds: [`99999999-9999-4999-8999-00000000000${String(i)}`],
          activityStates: [
            { runId: `88888888-8888-4888-8888-00000000000${String(i)}`, status: 'completed' },
          ],
        },
        true,
      )
    }
    bufferedBytes = 0
    coalescer.flushNow()
    expect(emitted).toHaveLength(1)
    const multiMsg = emitted[0]
    expect(remoteEncryptedAppMessageSchema.safeParse(multiMsg).success).toBe(true)
    expect(multiMsg?.kind).toBe('push.conversation_patch_batch')
    const multiItems = multiMsg?.kind === 'push.conversation_patch_batch' ? multiMsg.items : []
    expect(multiItems).toHaveLength(6)
    expect(multiItems.at(-1)?.patch.resync?.activityRunIds).toHaveLength(4)
    coalescer.dispose()
  })

  it('passes independent review intent and rejects obsolete or conflicting remote send arguments', async () => {
    const sendConversationMessage = vi.fn<UtilityProcessClient['sendConversationMessage']>(
      async () => ({ ok: false, error: { code: 'VALIDATION', message: 'fixture' } }),
    )
    const executor = new RemoteRpcExecutor(stubUtilityClient({ sendConversationMessage }))
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)
    const input = {
      sessionId: UUID_SESSION,
      clientMessageId: UUID_MSG,
      content: '@advisor Inspect',
      expectedCommentsRevision: 0,
      commentIds: [],
    }
    for (const extra of [
      { contextMode: 'clean_brief' },
      { independentReview: true, resumeFromRunId: UUID_MSG },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Check each denial before submitting a valid request.
      await executor.execute('conversation.send.request', { ...input, ...extra }, quota)
    }
    expect(sendConversationMessage).not.toHaveBeenCalled()
    await executor.execute(
      'conversation.send.request',
      { ...input, independentReview: true },
      quota,
    )
    expect(sendConversationMessage.mock.calls[0]?.[0]).toMatchObject({
      ...input,
      independentReview: true,
    })
  })

  it('prevents concurrent image upload TOCTOU bypass and rejects oversized inline conversation.send', async () => {
    let imageSeq = 0
    const sendConversationMessage = vi.fn<UtilityProcessClient['sendConversationMessage']>(
      async () => ({ ok: false, error: { code: 'VALIDATION', message: 'should not run' } }),
    )
    const fakeUtility = stubUtilityClient({
      writeConversationImage: async () => {
        await new Promise((r) => setTimeout(r, 10))
        imageSeq += 1
        return {
          ok: true,
          value: {
            imageId: `55555555-5555-4555-8555-${String(imageSeq).padStart(12, '0')}`,
            offset: 0,
            ready: false,
          },
        }
      },
      sendConversationMessage,
    })

    const executor = new RemoteRpcExecutor(fakeUtility)
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        executor.execute(
          'conversation.image.write.request',
          {
            type: 'begin',
            sessionId: UUID_SESSION,
            clientImageId: `66666666-6666-4666-8666-${String(i + 1).padStart(12, '0')}`,
            name: `img-${String(i)}.png`,
          },
          quota,
        ),
      ),
    )
    const okCount = results.filter((r) => r.ok).length
    const deniedCount = results.filter((r) => !r.ok && r.error.code === 'PERMISSION_DENIED').length
    expect(okCount).toBe(16)
    expect(deniedCount).toBe(4)

    const hugeSend = await executor.execute(
      'conversation.send.request',
      {
        sessionId: UUID_SESSION,
        clientMessageId: '77777777-7777-4777-8777-777777777777',
        content: 'x'.repeat(70 * 1024),
      },
      quota,
    )
    expect(hugeSend.ok).toBe(false)
    expect(sendConversationMessage).not.toHaveBeenCalled()
  })

  it('rejects replayed session.client_hello and cleans up powerSaveBlocker cleanly', async () => {
    const dir = await makeTempDir()
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'test-token',
    })
    const powerStarts: number[] = []
    const powerStops: number[] = []
    let nextBlockerId = 1

    const fakeUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async (): Promise<RpcResult<{ ready: true }>> => ({
        ok: true,
        value: { ready: true },
      }),
      releaseProviderUsageOwner: async (): Promise<RpcResult<{ ready: true }>> => ({
        ok: true,
        value: { ready: true },
      }),
    })

    const memStorage: SecretStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    }

    const service = new RemoteHostService({
      userDataDir: dir,
      utilityClient: fakeUtility,
      secretStorage: memStorage,
      powerSave: {
        start: () => {
          const id = nextBlockerId++
          powerStarts.push(id)
          return id
        },
        stop: (id) => {
          powerStops.push(id)
        },
      },
    })

    try {
      const saved = await service.saveRelaySettings({
        relayUrl: relay.url,
        relayToken: 'test-token',
      })
      expect(saved.ok).toBe(true)
      service.setHostEnabled(true)

      await vi.waitFor(() => {
        expect(service.getStatus().relayConnected).toBe(true)
      })

      const clientId = generateDeviceIdentity()
      service.store.upsertAuthorizedClient({
        deviceId: clientId.deviceId,
        name: 'Client Mac',
        platform: 'darwin',
        ed25519PublicKey: clientId.ed25519PublicKey,
        x25519PublicKey: clientId.x25519PublicKey,
        pairedAt: new Date().toISOString(),
      })

      const hostId = service.getStatus().hostDeviceId!
      const eph = createEphemeralX25519KeyPair()
      const nonce = randomNonce32()
      const ts = Date.now()
      let cachedPayload: string | undefined

      const connectClient = async (
        sendInitialPing: boolean,
        version: number = REMOTE_PROTOCOL_VERSION,
      ): Promise<{ ws: WebSocket; gotHostHello: boolean; closeCode?: number | undefined }> => {
        const ws: WebSocket = Reflect.construct(globalThis.WebSocket, [
          relay.url,
          { headers: { Authorization: 'Bearer test-token' } },
        ])
        let negotiatedOrigin = relay.url
        let closeCode: number | undefined
        let handledHostHello = false
        const outcome = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 3_000)
          ws.binaryType = 'arraybuffer'
          ws.addEventListener('message', (ev) => {
            if (typeof ev.data !== 'string') return
            const parsed = remoteRelayServerMessageSchema.safeParse(JSON.parse(ev.data))
            if (!parsed.success) return
            const msg = parsed.data
            if (msg.type === 'relay.challenge') {
              negotiatedOrigin = msg.relayOrigin
              if (!cachedPayload) {
                const sig = signSessionClientHello(clientId.ed25519PrivateKeyDer, {
                  relayOrigin: msg.relayOrigin,
                  hostId,
                  clientId: clientId.deviceId,
                  clientEphemeralPublicKey: eph.publicKey,
                  clientNonce: nonce,
                  timestampMs: ts,
                })
                cachedPayload = JSON.stringify({
                  kind: 'session.client_hello',
                  version: REMOTE_PROTOCOL_VERSION,
                  hostId,
                  clientId: clientId.deviceId,
                  clientEphemeralPublicKey: eph.publicKey,
                  clientNonce: nonce,
                  timestampMs: ts,
                  clientSignature: sig,
                })
              }
              ws.send(
                JSON.stringify({
                  type: 'relay.client_connect',
                  hostId,
                  clientId: clientId.deviceId,
                  payload: JSON.stringify({ ...JSON.parse(cachedPayload), version }),
                }),
              )
            } else if (msg.type === 'relay.frame' && !handledHostHello) {
              handledHostHello = true
              const inner = remoteSessionHandshakeMessageSchema.safeParse(JSON.parse(msg.payload))
              if (inner.success && inner.data.kind === 'session.host_hello') {
                if (sendInitialPing) {
                  const secret = computeX25519SharedSecret(
                    eph.privateKeyDer,
                    inner.data.hostEphemeralPublicKey,
                  )
                  const th = computeSessionTranscriptHash({
                    relayOrigin: negotiatedOrigin,
                    hostId,
                    clientId: clientId.deviceId,
                    hostEphemeralPublicKey: inner.data.hostEphemeralPublicKey,
                    clientEphemeralPublicKey: eph.publicKey,
                    hostNonce: inner.data.hostNonce,
                    clientNonce: nonce,
                    clientTimestampMs: ts,
                    hostTimestampMs: inner.data.timestampMs,
                  })
                  const chan = new RemoteAeadChannel('client', deriveSessionKeys(secret, th))
                  const frame = chan.encryptFrame(
                    Buffer.from(
                      JSON.stringify({ kind: 'session.ping', sentAtMs: Date.now() }),
                      'utf8',
                    ),
                  )
                  ws.send(encodeBinaryRelayFrame(hostId, frame))
                }
                clearTimeout(timer)
                resolve(true)
              }
            }
          })
          ws.addEventListener('close', (event) => {
            closeCode = event.code
            clearTimeout(timer)
            resolve(false)
          })
        })
        return { ws, gotHostHello: outcome, closeCode }
      }

      // Reject the old version before reserving the signed nonce or promoting a peer.
      expect(await connectClient(false, 1)).toMatchObject({ gotHostHello: false, closeCode: 4002 })
      expect(powerStarts).toHaveLength(0)
      // First connect sends valid encrypted AEAD ping -> promotes peer & starts powerSaveBlocker
      const first = await connectClient(true)
      expect(first.gotHostHello).toBe(true)
      await vi.waitFor(() => {
        expect(powerStarts).toHaveLength(1)
      })

      const replay = await connectClient(false)
      expect(replay.gotHostHello).toBe(false)
      first.ws.close()
      replay.ws.close()

      await vi.waitFor(() => {
        expect(powerStops).toHaveLength(1)
      })
      const socket = Reflect.get(service, 'hostWs')
      socket.close(4002, 'Version mismatch')
      await vi.waitFor(() => expect(service.getStatus().relayConnected).toBe(false))
      expect(service.getStatus().relayErrorCode).toBe('incompatible_version')
      expect(Reflect.get(service, 'haltReconnect')).toBe(true)
      expect(Reflect.get(service, 'reconnectTimer')).toBeUndefined()
    } finally {
      service.dispose()
      await relay.close()
    }
  })

  it('completes RFC 9382 SPAKE2 pairing end-to-end, rejects wrong PIN, burns slot on wrong SAS, and isolates Relay tokens per origin', async () => {
    const relayA = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'origin-a-secret',
    })
    let seenAuthOnB: string | undefined
    const relayB = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'origin-b-secret',
    })
    relayB.server.on('upgrade', (req) => {
      seenAuthOnB = req.headers.authorization
    })

    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const fakeUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
    })
    const memStorage: SecretStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    }
    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: fakeUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Host Studio',
      powerSave: { start: () => 1, stop: () => undefined },
    })
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: fakeUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Client Air',
      powerSave: { start: () => 1, stop: () => undefined },
    })

    try {
      expect(
        (
          await hostService.saveRelaySettings({
            relayUrl: relayA.url,
            relayToken: 'origin-a-secret',
          })
        ).ok,
      ).toBe(true)
      expect(
        (
          await clientService.saveRelaySettings({
            relayUrl: relayA.url,
            relayToken: 'origin-a-secret',
          })
        ).ok,
      ).toBe(true)

      // Switching Relay URL without passing a new token MUST NOT send origin-a-secret to relayB!
      const badSwitch = await clientService.saveRelaySettings({ relayUrl: relayB.url })
      expect(badSwitch.ok).toBe(false)
      expect(seenAuthOnB).toBeUndefined()

      hostService.setHostEnabled(true)
      await vi.waitFor(() => expect(hostService.getStatus().relayConnected).toBe(true))

      // 1. Wrong PIN MUST fail mutual SPAKE2 key confirmation on Client without entering verify_sas
      const startWrong = await hostService.startPairing()
      expect(startWrong.ok).toBe(true)
      const code1 = hostService.getStatus().activePairing!.code
      const [pairId1, pin1] = code1.split('-')
      const wrongPin = pin1 === '000000' ? '000001' : '000000'
      clientService.pairWithHost(`${pairId1!}-${wrongPin}`)
      await vi.waitFor(() => {
        expect(clientService.getStatus().clientPairing?.phase).toBe('failed')
        expect(clientService.getStatus().clientPairing?.failureCode).toBe('invalid_code')
      })
      expect(clientService.getStatus().addedHosts).toHaveLength(0)

      // 2. Wrong SAS selection immediately burns slot
      const startBurn = await hostService.startPairing()
      expect(startBurn.ok).toBe(true)
      const code2 = hostService.getStatus().activePairing!.code
      clientService.pairWithHost(code2)
      await vi.waitFor(() => {
        expect(hostService.getStatus().activePairing?.phase).toBe('verify_sas')
        expect(clientService.getStatus().clientPairing?.phase).toBe('verify_sas')
      })
      const clientSas2 = clientService.getStatus().clientPairing!.sasCode!
      const wrongChoice = hostService
        .getStatus()
        .activePairing!.pendingClient!.sasChoices.find((c) => c !== clientSas2)!
      hostService.confirmPairingSas(wrongChoice)
      expect(hostService.getStatus().activePairing?.phase).toBe('failed')
      expect(hostService.getStatus().activePairing?.failureCode).toBe('mismatch')
      await vi.waitFor(() => {
        expect(clientService.getStatus().clientPairing?.phase).toBe('failed')
      })
      expect(clientService.getStatus().addedHosts).toHaveLength(0)
      expect(hostService.getStatus().authorizedClients).toHaveLength(0)

      // 3. Valid SPAKE2 + matching SAS authorizes both sides
      const startOk = await hostService.startPairing()
      expect(startOk.ok).toBe(true)
      const code3 = hostService.getStatus().activePairing!.code
      clientService.pairWithHost(code3)
      await vi.waitFor(() => {
        expect(hostService.getStatus().activePairing?.phase).toBe('verify_sas')
        expect(clientService.getStatus().clientPairing?.phase).toBe('verify_sas')
      })
      const realSas = clientService.getStatus().clientPairing!.sasCode!
      expect(hostService.getStatus().activePairing?.pendingClient?.sasChoices).toContain(realSas)
      const approvedRes = hostService.confirmPairingSas(realSas)
      expect(approvedRes.ok).toBe(true)
      await vi.waitFor(() => {
        expect(clientService.getStatus().clientPairing?.phase).toBe('completed')
      })
      expect(hostService.getStatus().authorizedClients).toHaveLength(1)
      expect(hostService.getStatus().activePairing?.phase).toBe('completed')
      expect(hostService.getStatus().activePairing?.pendingClient?.name).toBe('Client Air')
      expect(clientService.getStatus().addedHosts).toHaveLength(1)
    } finally {
      clientService.dispose()
      hostService.dispose()
      await relayA.close()
      await relayB.close()
    }
  })

  it('forwards remoteRestricted flags, charges text input bytes & image release/recreate in quota, and cancels disconnected queued file previews', async () => {
    const restrictedCalls: string[] = []
    let cancelSkillsCalled = 0
    let fileReadStarted = 0
    let releaseFirstFileRead: (() => void) | undefined

    const fakeUtility = stubUtilityClient({
      cancelSkillCatalog: async () => {
        cancelSkillsCalled += 1
        return { ok: true, value: { ready: true } }
      },
      readSkillDocument: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('skill-document')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      readProjectImage: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('project-image')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      undoWorkspaceChanges: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('undo')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      readSessionDiffFile: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('session-diff')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      readWorkingTreeDiffFile: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('working-tree-diff')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      restoreSessionCheckpoint: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('checkpoint-restore')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      resolveCommentSource: async (_sessionId, _commentId, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('comment-source-resolve')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      recreateSessionWorktree: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('worktree-recreate')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      commitWorktree: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('worktree-commit')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      squashMergeWorktree: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('worktree-squash')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      undoWorktreeMerge: async (_input, remoteRestricted) => {
        if (remoteRestricted) restrictedCalls.push('worktree-undo-merge')
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'blocked' } }
      },
      writeConversationInput: async (input) => {
        const bytes =
          input.type === 'append' ? input.offset + Buffer.byteLength(input.text, 'utf8') : 0
        return {
          ok: true,
          value: {
            inputId: UUID_MSG,
            offset: bytes,
            sealed: input.type === 'seal',
            bytes,
            chars: bytes,
          },
        }
      },
      writeConversationImage: async (input) => ({
        ok: true,
        value: {
          imageId: input.type === 'release' ? input.imageId : UUID_MSG,
          offset: 0,
          ready: false,
        },
      }),
      readProjectFile: async () => {
        fileReadStarted += 1
        if (fileReadStarted === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstFileRead = resolve
          })
        }
        return { ok: false, error: { code: 'VALIDATION', message: 'done' } }
      },
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
    })

    const executor = new RemoteRpcExecutor(fakeUtility)
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    // 1. skills.cancel.request must NOT cancel Host local session skill discovery
    const cancelSkillRes = await executor.execute(
      'skills.cancel.request',
      { sessionId: UUID_SESSION },
      quota,
    )
    expect(cancelSkillRes.ok).toBe(true)
    expect(cancelSkillsCalled).toBe(0)

    // 2. All restricted resource owners receive remoteRestricted = true
    await executor.execute(
      'skill-document.read.request',
      {
        requestId: UUID_MSG,
        sessionId: UUID_SESSION,
        agentId: 'claude',
        skillId: 'a'.repeat(64),
      },
      quota,
    )
    await executor.execute(
      'project-image.read.request',
      { sessionId: UUID_SESSION, path: 'docs/logo.png' },
      quota,
    )
    await executor.execute('workspace-changes.undo.request', { changeSetId: UUID_MSG }, quota)
    await executor.execute(
      'session-diff.file-read.request',
      { sessionId: UUID_SESSION, path: 'src/a.ts', side: 'before', target: 'working_tree' },
      quota,
    )
    await executor.execute(
      'working-tree-diff.file-read.request',
      { sessionId: UUID_SESSION, path: 'src/a.ts', side: 'before' },
      quota,
    )
    await executor.execute(
      'session-checkpoints.restore.request',
      { sessionId: UUID_SESSION, checkpointId: UUID_MSG },
      quota,
    )
    await executor.execute(
      'comment-source.resolve.request',
      { sessionId: UUID_SESSION, commentId: UUID_MSG },
      quota,
    )
    await executor.execute('session-worktree.recreate.request', { sessionId: UUID_SESSION }, quota)
    await executor.execute(
      'worktree-delivery.commit.request',
      { sessionId: UUID_SESSION, message: 'test commit' },
      quota,
    )
    await executor.execute(
      'worktree-delivery.squash-merge.request',
      { sessionId: UUID_SESSION, message: 'test merge' },
      quota,
    )
    await executor.execute(
      'worktree-delivery.undo-merge.request',
      { sessionId: UUID_SESSION },
      quota,
    )
    expect(restrictedCalls).toEqual([
      'skill-document',
      'project-image',
      'undo',
      'session-diff',
      'working-tree-diff',
      'checkpoint-restore',
      'comment-source-resolve',
      'worktree-recreate',
      'worktree-commit',
      'worktree-squash',
      'worktree-undo-merge',
    ])

    // 3. Text input chunks count toward the same 64 MiB byte ledger
    quota.uploadedBytes = REMOTE_HOST_MAX_UPLOAD_BYTES - 4
    const okText = await executor.execute(
      'conversation.input.request',
      { type: 'append', sessionId: UUID_SESSION, inputId: UUID_MSG, offset: 0, text: 'abcd' },
      quota,
    )
    expect(okText.ok).toBe(true)
    const deniedText = await executor.execute(
      'conversation.input.request',
      { type: 'append', sessionId: UUID_SESSION, inputId: UUID_MSG, offset: 4, text: 'e' },
      quota,
    )
    expect(deniedText.ok).toBe(false)
    expect(deniedText.ok ? undefined : deniedText.error.code).toBe('PERMISSION_DENIED')

    // 4. Releasing an image frees its slot so recreating the same clientImageId re-enters the 16-image cap
    quota.uploadedBytes = 0
    const cid = '66666666-6666-4666-8666-000000000001'
    expect(
      (
        await executor.execute(
          'conversation.image.write.request',
          { type: 'begin', sessionId: UUID_SESSION, clientImageId: cid, name: 'a.png' },
          quota,
        )
      ).ok,
    ).toBe(true)
    expect(quota.activeClientImages.size).toBe(1)
    expect(
      (
        await executor.execute(
          'conversation.image.write.request',
          { type: 'release', sessionId: UUID_SESSION, imageId: UUID_MSG },
          quota,
        )
      ).ok,
    ).toBe(true)
    expect(quota.activeClientImages.size).toBe(0)

    // 5. Queued file preview for a disconnected connection NEVER starts
    const quota2 = createRemoteConnectionQuotaState('99999999-9999-4999-8999-999999999999')
    const pFirst = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/one.ts' },
      quota,
    )
    const pQueued = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/two.ts' },
      quota2,
    )
    await executor.releaseWorkspaceLeases(quota2.connOwnerKey, { disconnect: true })
    releaseFirstFileRead?.()
    await pFirst
    const queuedRes = await pQueued
    expect(queuedRes.ok).toBe(false)
    expect(fileReadStarted).toBe(1)

    // 6. Secret denylist blocks .envrc and .git-credentials
    expect(validateRemoteWorkspaceRelativePath('.envrc').ok).toBe(false)
    expect(validateRemoteWorkspaceRelativePath('sub/.git-credentials').ok).toBe(false)
  })

  it('R3-2-6: merges queued readiness invalidations union-first and drains after >10 backpressure retries', async () => {
    vi.useFakeTimers()
    try {
      const dir = await makeTempDir()
      const fakeSecrets: SecretStorageAdapter = {
        isEncryptionAvailable: () => false,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      }
      let prepListener: ((event: { agentId?: 'claude' | 'codex' | 'agy' }) => void) | undefined
      const utility = stubUtilityClient({
        subscribeConversation: () => () => undefined,
        subscribeSessionCatalogPush: () => () => undefined,
        subscribeRuntimePreparationInvalidated: (cb) => {
          prepListener = cb
          return () => undefined
        },
      })
      const service = new RemoteHostService({
        userDataDir: dir,
        utilityClient: utility,
        secretStorage: fakeSecrets,
        powerSave: { start: () => 1, stop: () => undefined },
      })
      const sentEvents: Array<RemoteEncryptedAppMessage> = []
      let backpressured = true
      const peerId = 'peer-r3-bp'
      const fakePeer = {
        peerId,
        confirmed: true,
        pendingReadinessInvalidation: undefined as 'claude' | 'codex' | 'agy' | 'all' | undefined,
        readinessRetryAttempts: 0,
        readinessRetryTimer: undefined as ReturnType<typeof setTimeout> | undefined,
        activeImagePrefetches: new Set<string>(),
        coalescer: { dispose: () => undefined },
        reassembler: { clear: () => undefined },
      }
      const rawPeers: unknown = Reflect.get(service, 'peers')
      if (!(rawPeers instanceof Map)) throw new Error('expected peers Map')
      rawPeers.set(peerId, fakePeer)
      Reflect.set(service, 'sendEncryptedToPeer', (_id: string, msg: RemoteEncryptedAppMessage) => {
        if (backpressured) return false
        sentEvents.push(msg)
        return true
      })

      // 1. Backpressure queues `claude`, then `codex` arrives while writable -> merges union-first into `{}` ('all')!
      prepListener?.({ agentId: 'claude' })
      expect(fakePeer.pendingReadinessInvalidation).toBe('claude')
      expect(sentEvents).toHaveLength(0)

      backpressured = false
      prepListener?.({ agentId: 'codex' })
      expect(sentEvents).toEqual([{ kind: 'push.runtime_preparation_invalidated', event: {} }])
      expect(fakePeer.pendingReadinessInvalidation).toBeUndefined()

      // 2. Prolonged backpressure past 10x 500ms retries (>5s) still drains once writable via slow backoff!
      sentEvents.length = 0
      backpressured = true
      prepListener?.({ agentId: 'agy' })
      await vi.advanceTimersByTimeAsync(5_500)
      expect(sentEvents).toHaveLength(0)
      expect(fakePeer.pendingReadinessInvalidation).toBe('agy')

      backpressured = false
      await vi.advanceTimersByTimeAsync(5_500)
      expect(sentEvents).toEqual([
        { kind: 'push.runtime_preparation_invalidated', event: { agentId: 'agy' } },
      ])
      expect(fakePeer.pendingReadinessInvalidation).toBeUndefined()

      // 3. R4-2B-5: If peer is torn down before/during readiness flush, handleEncryptedRpcRequest
      //    MUST NOT admit or execute the RPC on the detached peer owner.
      const rpcExecutorObj: unknown = Reflect.get(service, 'rpcExecutor')
      if (typeof rpcExecutorObj !== 'object' || rpcExecutorObj === null) {
        throw new Error('expected rpcExecutor')
      }
      const executeSpy = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
      Reflect.set(rpcExecutorObj, 'execute', executeSpy)
      rawPeers.delete(peerId)
      const handleRpc: unknown = Reflect.get(service, 'handleEncryptedRpcRequest')
      if (typeof handleRpc !== 'function') throw new Error('expected handleEncryptedRpcRequest')
      await Promise.resolve(
        Reflect.apply(handleRpc, service, [
          fakePeer,
          'req-after-teardown',
          'runtime-preparation.get.request',
          undefined,
        ]),
      )
      expect(executeSpy).not.toHaveBeenCalled()
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves outcomeKind=done and fanoutBatch/fanoutBatches verbatim on outbound pages and patches', () => {
    const now = '2026-12-12T10:00:00.000Z'
    const makeSummary = (
      id: string,
      outcomeKind: 'done' | 'partial' | 'blocked',
    ): RoleDelegationSummary => ({
      id,
      sessionId: UUID_SESSION,
      rootUserMessageId: UUID_MSG,
      parentRunId: UUID_OWNER,
      turnSequenceOrdinal: 1,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Chief Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      goal: 'Check logs',
      doneCriteria: 'Report findings',
      status: 'completed',
      outcomeKind,
      createdAt: now,
      updatedAt: now,
    })

    const doneSummary = makeSummary('11111111-1111-4111-8111-000000000001', 'done')
    const partialSummary = makeSummary('11111111-1111-4111-8111-000000000002', 'partial')
    const blockedSummary = makeSummary('11111111-1111-4111-8111-000000000003', 'blocked')
    const fanoutBatch = {
      batchId: '22222222-2222-4222-8222-222222222222',
      parentRunId: UUID_OWNER,
      rootUserMessageId: UUID_MSG,
      members: [
        {
          delegationId: doneSummary.id,
          ordinal: 1,
          roleSlug: 'advisor',
          agentId: 'codex' as const,
          status: 'completed' as const,
          outcomeKind: 'done' as const,
          goal: 'Check logs',
          canSkip: false,
        },
        {
          delegationId: partialSummary.id,
          ordinal: 2,
          roleSlug: 'advisor',
          agentId: 'codex' as const,
          status: 'completed' as const,
          outcomeKind: 'partial' as const,
          goal: 'Check logs',
          canSkip: false,
        },
      ],
    }

    const patch: ConversationPatch = {
      version: 'conversation-patch-v1',
      observation: { incarnation: UUID_OWNER, sequence: 1 },
      sessionId: UUID_SESSION,
      session: {
        id: UUID_SESSION,
        title: 'Wire Parity',
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: now,
      },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      delegations: [doneSummary, partialSummary],
      terminalPreStartDelegations: [doneSummary, blockedSummary],
      fanoutBatch,
    }

    const sanitizedPatch = sanitizeConversationPatchForRemoteWire(patch)
    expect(sanitizedPatch).toStrictEqual(patch)

    const messagesPage = {
      scope: 'messages',
      sessionId: UUID_SESSION,
      header: { delegations: [doneSummary, blockedSummary], fanoutBatch },
      pageDelegations: [doneSummary, partialSummary],
      terminalPreStartDelegations: [doneSummary],
      fanoutBatches: [fanoutBatch],
      preStartDelegationsCompacted: true as const,
    }
    expect(
      sanitizeRemoteRpcValueForRemoteWire('conversation.get.request', messagesPage),
    ).toStrictEqual(messagesPage)
    expect(sanitizeRemoteRpcValueForRemoteWire('conversation.send.request', patch)).toStrictEqual(
      patch,
    )
    expect(sanitizeRemoteRpcValueForRemoteWire('delegation.respond.request', patch)).toStrictEqual(
      patch,
    )
  })

  it('classifies relay challenge version mismatches as incompatible_version and halts reconnect', async () => {
    const dir = await makeTempDir()
    const service = new RemoteHostService({
      userDataDir: dir,
      utilityClient: stubUtilityClient({
        subscribeConversation: () => () => undefined,
        subscribeSessionCatalogPush: () => () => undefined,
      }),
      secretStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (t) => Buffer.from(t, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      },
    })
    try {
      let closedCode: number | undefined
      Reflect.set(service, 'hostWs', {
        close: (code?: number) => {
          closedCode = code
        },
      })
      const handleMsg: unknown = Reflect.get(service, 'handleHostRelayMessage')
      if (typeof handleMsg !== 'function') throw new Error('expected handleHostRelayMessage')
      Reflect.apply(handleMsg, service, [
        JSON.stringify({
          type: 'relay.challenge',
          version: REMOTE_RELAY_WIRE_VERSION + 1,
          challenge: randomNonce32(),
          timestampMs: Date.now(),
          relayOrigin: 'wss://relay.example.com/v1',
          maxFrameBytes: REMOTE_MAX_FRAME_BYTES,
        }),
      ])
      expect(closedCode).toBe(4002)
      expect(service.getStatus().relayErrorCode).toBe('incompatible_version')
      expect(Reflect.get(service, 'haltReconnect')).toBe(true)
    } finally {
      service.dispose()
    }
  })

  it('propagates relay incompatible_version in client-only pairWithHost, isolates peer mismatch, and protects committed config from candidate probes and stale revisions', async () => {
    const dir = await makeTempDir()
    const validRelay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'client-only-token',
    })
    const service = new RemoteHostService({
      userDataDir: dir,
      utilityClient: stubUtilityClient({
        subscribeConversation: () => () => undefined,
        subscribeSessionCatalogPush: () => () => undefined,
      }),
      secretStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (t) => Buffer.from(t, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      },
    })

    const badChallengeRelay = await startFakeIncompatibleRelay('bad_challenge')
    const close4002Relay = await startFakeIncompatibleRelay('pre_challenge_4002')
    try {
      // Save valid relay in client-only mode (hostEnabled stays false).
      const saved = await service.saveRelaySettings({
        relayUrl: validRelay.url,
        relayToken: 'client-only-token',
      })
      expect(saved.ok).toBe(true)
      expect(service.getStatus().hostEnabled).toBe(false)
      expect(service.getStatus().relayErrorCode).toBeUndefined()

      // Probing an incompatible candidate relay must fail without polluting existing committed status.
      const badProbe = await service.saveRelaySettings({ relayUrl: badChallengeRelay.url })
      expect(badProbe.ok).toBe(false)
      expect(service.getStatus().relayUrl).toBe(validRelay.url)
      expect(service.getStatus().relayErrorCode).toBeUndefined()

      // Case 1: Saved relay now serves incompatible relay.challenge -> client-only pairWithHost reports incompatible_version.
      service.store.setRelayConfig(badChallengeRelay.url, undefined)
      const pair1 = service.pairWithHost('K7M4-381904')
      expect(pair1.ok).toBe(true)
      await vi.waitFor(() => {
        expect(service.getStatus().clientPairing?.phase).toBe('failed')
      })
      expect(service.getStatus().clientPairing?.failureCode).toBe('protocol_error')
      expect(service.getStatus().relayErrorCode).toBe('incompatible_version')
      expect(service.getStatus().addedHosts).toHaveLength(0)

      // Case 2: Saved relay closes pre-challenge with 4002 -> also reports incompatible_version.
      service.clearRelaySettings()
      service.store.setRelayConfig(close4002Relay.url, undefined)
      const pair2 = service.pairWithHost('K7M4-381904')
      expect(pair2.ok).toBe(true)
      await vi.waitFor(() => {
        expect(service.getStatus().clientPairing?.phase).toBe('failed')
      })
      expect(service.getStatus().clientPairing?.failureCode).toBe('protocol_error')
      expect(service.getStatus().relayErrorCode).toBe('incompatible_version')

      // Stale configRevision from an old transport must NOT overwrite a newly saved relay's clean state
      // or clear an active incompatible_version error on the newer config.
      const staleRevision = service.getConfigRevision()
      const resaved = await service.saveRelaySettings({
        relayUrl: validRelay.url,
        relayToken: 'client-only-token',
      })
      expect(resaved.ok).toBe(true)
      expect(service.getStatus().relayErrorCode).toBeUndefined()
      service.setTransportStatus({
        hostId: 'a'.repeat(32),
        connectionState: 'error',
        relayControlError: 'incompatible_version',
        configRevision: staleRevision,
      })
      expect(service.getStatus().relayErrorCode).toBeUndefined()

      const currentRevision = service.getConfigRevision()
      service.setTransportStatus({
        hostId: 'a'.repeat(32),
        connectionState: 'error',
        relayControlError: 'incompatible_version',
        configRevision: currentRevision,
      })
      expect(service.getStatus().relayErrorCode).toBe('incompatible_version')
      service.setTransportStatus({
        hostId: 'a'.repeat(32),
        connectionState: 'connecting',
        relayControlError: null,
        configRevision: staleRevision,
      })
      expect(service.getStatus().relayErrorCode).toBe('incompatible_version')
    } finally {
      service.dispose()
      await Promise.all([validRelay.close(), badChallengeRelay.close(), close4002Relay.close()])
    }
  })

  it('preserves configRevision across identical relay re-saves (keeping verify_sas pairing intact) and separates host vs client relay errors', async () => {
    const relayA = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'same-relay-token',
    })
    const relayB = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'other-relay-token',
    })
    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const fakeUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
    })
    const memStorage: SecretStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    }
    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: fakeUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Host One',
      powerSave: { start: () => 1, stop: () => undefined },
    })
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: fakeUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Client One',
      powerSave: { start: () => 1, stop: () => undefined },
    })

    try {
      expect(
        (
          await hostService.saveRelaySettings({
            relayUrl: relayA.url,
            relayToken: 'same-relay-token',
          })
        ).ok,
      ).toBe(true)
      expect(hostService.setHostEnabled(true).ok).toBe(true)
      await vi.waitFor(() => expect(hostService.getStatus().relayConnected).toBe(true))

      expect(
        (
          await clientService.saveRelaySettings({
            relayUrl: relayA.url,
            relayToken: 'same-relay-token',
          })
        ).ok,
      ).toBe(true)

      // 1. Client in verify_sas re-saves the exact same Relay URL + token -> pairing completes cleanly.
      const start1 = await hostService.startPairing()
      expect(start1.ok).toBe(true)
      const code1 = hostService.getStatus().activePairing!.code
      expect(clientService.pairWithHost(code1).ok).toBe(true)
      await vi.waitFor(() => {
        expect(hostService.getStatus().activePairing?.phase).toBe('verify_sas')
        expect(clientService.getStatus().clientPairing?.phase).toBe('verify_sas')
      })

      const revisionBeforeResave = clientService.getConfigRevision()
      const resaveSame = await clientService.saveRelaySettings({
        relayUrl: relayA.url,
        relayToken: 'same-relay-token',
      })
      expect(resaveSame.ok).toBe(true)
      expect(clientService.getConfigRevision()).toBe(revisionBeforeResave)
      expect(clientService.getStatus().clientPairing?.phase).toBe('verify_sas')

      const sas1 = clientService.getStatus().clientPairing!.sasCode!
      hostService.confirmPairingSas(sas1)
      await vi.waitFor(() => {
        expect(clientService.getStatus().clientPairing?.phase).toBe('completed')
      })
      expect(clientService.getStatus().addedHosts).toHaveLength(1)

      // 2. Changing to a different Relay URL cancels/invalidates in-flight verify_sas pairing.
      const start2 = await hostService.startPairing()
      expect(start2.ok).toBe(true)
      const code2 = hostService.getStatus().activePairing!.code
      expect(clientService.pairWithHost(code2).ok).toBe(true)
      await vi.waitFor(() => {
        expect(clientService.getStatus().clientPairing?.phase).toBe('verify_sas')
      })
      const revBeforeSwitch = clientService.getConfigRevision()
      expect(
        (
          await clientService.saveRelaySettings({
            relayUrl: relayB.url,
            relayToken: 'other-relay-token',
          })
        ).ok,
      ).toBe(true)
      expect(clientService.getConfigRevision()).toBeGreaterThan(revBeforeSwitch)
      expect(clientService.getStatus().clientPairing).toBeUndefined()

      // 3. Host halted by incompatible_version is NOT cleared by a client transport clearing client error,
      //    and re-saving identical Relay settings recovers the halted Host.
      const handleHostMsg: unknown = Reflect.get(hostService, 'handleHostRelayMessage')
      if (typeof handleHostMsg !== 'function') throw new Error('expected handleHostRelayMessage')
      Reflect.apply(handleHostMsg, hostService, [
        JSON.stringify({
          type: 'relay.challenge',
          version: REMOTE_RELAY_WIRE_VERSION + 1,
          challenge: randomNonce32(),
          timestampMs: Date.now(),
          relayOrigin: relayA.url,
          maxFrameBytes: REMOTE_MAX_FRAME_BYTES,
        }),
      ])
      expect(hostService.getStatus().relayErrorCode).toBe('incompatible_version')
      expect(Reflect.get(hostService, 'haltReconnect')).toBe(true)

      hostService.setTransportStatus({
        hostId: 'b'.repeat(32),
        connectionState: 'connecting',
        relayControlError: null,
        configRevision: hostService.getConfigRevision(),
      })
      expect(hostService.getStatus().relayErrorCode).toBe('incompatible_version')

      const recoverSame = await hostService.saveRelaySettings({
        relayUrl: relayA.url,
        relayToken: 'same-relay-token',
      })
      expect(recoverSame.ok).toBe(true)
      await vi.waitFor(() => expect(hostService.getStatus().relayConnected).toBe(true))
      expect(hostService.getStatus().relayErrorCode).toBeUndefined()
    } finally {
      clientService.dispose()
      hostService.dispose()
      await Promise.all([relayA.close(), relayB.close()])
    }
  })

  it('keeps REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST in exact parity with utility rpc-dispatcher conversation.patch.response routes', async () => {
    const dispatcherPath = resolvePath(import.meta.dirname, '../../../utility/rpc-dispatcher.ts')
    const source = await readFile(dispatcherPath, 'utf8')
    const matches = [
      ...source.matchAll(
        /case '([^']+)':\s*\n\s*reply(?:Async|Sync|TrackedSync)\(\s*'conversation\.patch\.response'/gu,
      ),
    ]
    const dispatchedPatchMethods = matches.map((m) => m[1]!).toSorted((a, b) => a.localeCompare(b))
    const contractPatchMethods = [...REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST].toSorted((a, b) =>
      a.localeCompare(b),
    )
    expect(dispatchedPatchMethods.length).toBeGreaterThanOrEqual(18)
    expect(contractPatchMethods).toEqual(dispatchedPatchMethods)
  })

  it('accounts append_batch atomically up to 64 MiB, allows 0-byte release at quota ceiling, and reclaims staged image bytes only on confirmed send', async () => {
    const offsets = new Map<string, number>()
    let nextImageIndex = 1
    let sendOutcome: 'uncertain' | 'ok' = 'uncertain'
    const utilityOverrides: Partial<UtilityProcessClient> = {
      writeConversationImage: async (input) => {
        if (input.type === 'begin') {
          const imageId = `66666666-6666-4666-8666-${String(nextImageIndex++).padStart(12, '0')}`
          offsets.set(imageId, 0)
          return { ok: true, value: { imageId, offset: 0, ready: false } }
        }
        if (input.type === 'append') {
          const bytes = Buffer.from(input.data, 'base64').byteLength
          const nextOffset = input.offset + bytes
          offsets.set(input.imageId, nextOffset)
          return { ok: true, value: { imageId: input.imageId, offset: nextOffset, ready: false } }
        }
        if (input.type === 'seal') {
          return {
            ok: true,
            value: {
              imageId: input.imageId,
              offset: offsets.get(input.imageId) ?? 0,
              ready: true,
            },
          }
        }
        offsets.delete(input.imageId)
        return { ok: true, value: { imageId: input.imageId, offset: 0, ready: false } }
      },
      sendConversationMessage: async () =>
        sendOutcome === 'uncertain'
          ? { ok: false, error: { code: 'UNCERTAIN', message: 'Link dropped during send.' } }
          : {
              ok: true,
              value: {
                version: 'conversation-patch-v1',
                observation: { incarnation: UUID_OWNER, sequence: 1 },
                sessionId: UUID_SESSION,
                session: {
                  id: UUID_SESSION,
                  title: 'Remote Session',
                  titleSource: 'user',
                  status: 'idle',
                  activity: { state: 'idle' },
                  hasUnread: false,
                  updatedAt: '2026-12-15T06:00:00.000Z',
                },
                messages: [],
                runs: [],
                activities: [],
                activityStates: [],
              },
            },
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal test double.
    const fakeUtility = new Proxy(utilityOverrides, {
      get(target, prop) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop)
        return () =>
          Promise.resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'stub' } })
      },
    }) as unknown as UtilityProcessClient
    const executor = new RemoteRpcExecutor(fakeUtility)

    const quota = createRemoteConnectionQuotaState(UUID_OWNER)
    const chunk32k = Buffer.alloc(32 * 1024, 0xab).toString('base64')
    const eightChunksBytes = 8 * 32 * 1024
    const baseUsed = REMOTE_HOST_MAX_UPLOAD_BYTES - eightChunksBytes
    quota.uploadedBytes = baseUsed

    // 1. 8-chunk x 32 KiB append_batch fills exactly to 64 MiB with zero mid-batch double-counting.
    const begin1 = await executor.execute(
      'conversation.image.write.request',
      {
        type: 'begin',
        sessionId: UUID_SESSION,
        clientImageId: '77777777-7777-4777-8777-000000000001',
        name: 'batch.png',
      },
      quota,
    )
    expect(begin1.ok).toBe(true)
    if (!begin1.ok) throw new Error(begin1.error.message)
    const imageId1 = imageWriteStateSchema.parse(begin1.value).imageId

    const batchRes = await executor.execute(
      'conversation.image.write.request',
      {
        type: 'append_batch',
        sessionId: UUID_SESSION,
        imageId: imageId1,
        offset: 0,
        chunks: Array.from({ length: 8 }, () => chunk32k),
      },
      quota,
    )
    expect(batchRes.ok).toBe(true)
    expect(quota.uploadedBytes).toBe(REMOTE_HOST_MAX_UPLOAD_BYTES)
    expect(quota.pendingBytes).toBe(0)

    // 2. Further non-zero append at exact 64 MiB ceiling is denied, while 0-byte release succeeds and reclaims staged bytes.
    const deniedOverCap = await executor.execute(
      'conversation.image.write.request',
      {
        type: 'append',
        sessionId: UUID_SESSION,
        imageId: imageId1,
        offset: eightChunksBytes,
        data: Buffer.from('x').toString('base64'),
      },
      quota,
    )
    expect(deniedOverCap).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    const releasedAtCap = await executor.execute(
      'conversation.image.write.request',
      { type: 'release', sessionId: UUID_SESSION, imageId: imageId1 },
      quota,
    )
    expect(releasedAtCap.ok).toBe(true)
    expect(quota.uploadedBytes).toBe(baseUsed)
    expect(quota.activeClientImages.size).toBe(0)

    // 3. Replacement upload + seal: UNCERTAIN send retains staged bytes, confirmed ok send reclaims them.
    const begin2 = await executor.execute(
      'conversation.image.write.request',
      {
        type: 'begin',
        sessionId: UUID_SESSION,
        clientImageId: '77777777-7777-4777-8777-000000000002',
        name: 'send.png',
      },
      quota,
    )
    expect(begin2.ok).toBe(true)
    if (!begin2.ok) throw new Error(begin2.error.message)
    const imageId2 = imageWriteStateSchema.parse(begin2.value).imageId
    expect(
      (
        await executor.execute(
          'conversation.image.write.request',
          {
            type: 'append',
            sessionId: UUID_SESSION,
            imageId: imageId2,
            offset: 0,
            data: chunk32k,
          },
          quota,
        )
      ).ok,
    ).toBe(true)
    expect(
      (
        await executor.execute(
          'conversation.image.write.request',
          { type: 'seal', sessionId: UUID_SESSION, imageId: imageId2 },
          quota,
        )
      ).ok,
    ).toBe(true)
    expect(quota.uploadedBytes).toBe(baseUsed + 32 * 1024)

    const sendPayload = {
      sessionId: UUID_SESSION,
      clientMessageId: UUID_MSG,
      content: 'Analyze image',
      imageIds: [imageId2],
      expectedCommentsRevision: 0,
    }
    const uncertainSend = await executor.execute('conversation.send.request', sendPayload, quota)
    expect(uncertainSend).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })
    expect(quota.uploadedBytes).toBe(baseUsed + 32 * 1024)
    expect(quota.activeClientImages.size).toBe(1)

    sendOutcome = 'ok'
    const confirmedSend = await executor.execute('conversation.send.request', sendPayload, quota)
    expect(confirmedSend.ok).toBe(true)
    expect(quota.uploadedBytes).toBe(baseUsed)
    expect(quota.activeClientImages.size).toBe(0)
  })

  it('enforces Host terminalAccess (off vs readonly), CWD projection, conversation.send attachment guard, single-in-flight, and wire-byte token bucket', async () => {
    const projectId = '55555555-5555-4555-8555-555555555555'
    const terminalId = '66666666-6666-4666-8666-666666666666'
    const terminalWtId = '77777777-7777-4777-8777-777777777777'
    const hostRoot = '/Users/secret-owner/repos/pact-web'

    let accessMode: 'off' | 'readonly' | 'interactive' = 'readonly'
    let resolveDelayedView: (() => void) | undefined
    let viewPayloadSize = 32

    const makeHostSummary = (id: string, cwd: string, worktreeBranch?: string | null) => ({
      id,
      projectId,
      index: 1,
      title: 'vitest',
      shell: 'zsh',
      cwd,
      ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
      state: 'running' as const,
      hasActiveChild: false,
      childCount: 0,
      cols: 100,
      rows: 24,
      seq: 3,
      inputEpoch: 1,
      inputModes: { bracketedPaste: false, applicationCursor: false },
    })

    const sendConversationMessage = vi.fn<UtilityProcessClient['sendConversationMessage']>(
      async () => ({
        ok: true,
        value: makePatch(1, 'replace', 1, 'ok'),
      }),
    )

    const utility = stubUtilityClient({
      getProjectCatalog: async () => ({
        ok: true,
        value: {
          projects: [
            {
              id: projectId,
              name: 'pact-web',
              directoryPath: hostRoot,
              kind: 'git',
              createdAt: '2026-12-10T00:00:00.000Z',
              available: true,
            },
          ],
          recentDirectoryPath: hostRoot,
        },
      }),
      listTerminals: async () => ({
        ok: true,
        value: {
          projectId,
          terminals: [
            makeHostSummary(terminalId, `${hostRoot}/apps/web`),
            makeHostSummary(terminalWtId, '/Users/secret-owner/wt/feat', 'feat/remote'),
          ],
          activeTerminalId: terminalId,
        },
      }),
      readRemoteTerminalView: async () => {
        if (resolveDelayedView) {
          await new Promise<void>((done) => {
            const finish = resolveDelayedView
            resolveDelayedView = () => {
              finish?.()
              done()
            }
          })
        }
        return {
          ok: true,
          value: {
            kind: 'snapshot' as const,
            terminal: makeHostSummary(terminalId, hostRoot),
            snapshotVersion: 3,
            seq: 3,
            cols: 100,
            rows: 24,
            offset: 0,
            totalBytes: viewPayloadSize,
            text: 'x'.repeat(viewPayloadSize),
            nextOffset: null,
            inputModes: { bracketedPaste: false, applicationCursor: false },
          },
        }
      },
      readTerminalTail: async () => ({
        ok: true,
        value: {
          terminalId,
          text: 'AssertionError',
          truncated: false,
          exitCode: 1,
        },
      }),
      sendConversationMessage,
    })

    const executor = new RemoteRpcExecutor(utility, {
      getTerminalAccess: () => accessMode,
    })
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    // 1. Readonly capabilities + CWD sanitization (no absolute Host path leaked).
    const capsReadonly = await executor.execute('terminal.capabilities.request', {}, quota)
    expect(capsReadonly).toEqual({
      ok: true,
      value: {
        version: 1,
        access: 'readonly',
        canView: true,
        canControl: false,
        canRunSavedScripts: false,
      },
    })
    const listRes = await executor.execute('terminal.list.request', { input: { projectId } }, quota)
    expect(listRes).toMatchObject({
      ok: true,
      value: {
        terminals: [{ cwd: 'apps/web' }, { cwd: 'worktree:feat/remote' }],
      },
    })
    expect(JSON.stringify(listRes)).not.toContain('secret-owner')

    // 2. Switching to 'off' blocks capabilities canView, terminal.* reads, AND conversation.send with terminalAttachments.
    accessMode = 'off'
    const capsOff = await executor.execute('terminal.capabilities.request', {}, quota)
    expect(capsOff).toEqual({
      ok: true,
      value: {
        version: 1,
        access: 'off',
        canView: false,
        canControl: false,
        canRunSavedScripts: false,
      },
    })
    expect(
      await executor.execute('terminal.list.request', { input: { projectId } }, quota),
    ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(
      await executor.execute(
        'terminal.remote-view.request',
        { input: { projectId, terminalId } },
        quota,
      ),
    ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(
      await executor.execute('terminal.tail.request', { input: { terminalId } }, quota),
    ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    const sendWithTermOff = await executor.execute(
      'conversation.send.request',
      {
        input: {
          sessionId: UUID_SESSION,
          clientMessageId: UUID_MSG,
          content: 'fix this',
          expectedCommentsRevision: 0,
          terminalAttachments: [
            {
              terminalId,
              title: 'vitest',
              cwd: '.',
              state: 'exited',
              exitCode: 1,
              capturedText: 'fail',
              capturedTruncated: false,
              capturedAt: '2026-12-10T00:00:00.000Z',
            },
          ],
        },
      },
      quota,
    )
    expect(sendWithTermOff).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(sendConversationMessage).not.toHaveBeenCalled()

    // 3. Per-connOwnerKey single-in-flight guard rejects overlapping remote-view from the same connection.
    accessMode = 'readonly'
    resolveDelayedView = () => undefined
    const firstRead = executor.execute(
      'terminal.remote-view.request',
      { input: { projectId, terminalId } },
      quota,
    )
    const overlappingRead = await executor.execute(
      'terminal.remote-view.request',
      { input: { projectId, terminalId } },
      quota,
    )
    expect(overlappingRead).toMatchObject({ ok: false, error: { code: 'AGENT_CAPACITY' } })
    resolveDelayedView()
    resolveDelayedView = undefined
    const firstSettled = await firstRead
    expect(firstSettled.ok).toBe(true)

    // 4. Host-wide 512 KiB burst wire-byte token bucket enforces real negative debt (no zero clamp).
    viewPayloadSize = 30 * 1024
    let throttled = false
    for (let i = 0; i < 20; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential burst draining token bucket.
      const res = await executor.execute(
        'terminal.remote-view.request',
        { input: { projectId, terminalId } },
        quota,
      )
      if (!res.ok && res.error.code === 'AGENT_CAPACITY') {
        throttled = true
        break
      }
    }
    expect(throttled).toBe(true)

    // 5. In-flight terminal read fails closed when Host narrows terminalAccess to 'off' mid-flight.
    const scriptId = '99999999-9999-4999-8999-999999999991'
    const createReqId = '99999999-9999-4999-8999-999999999992'
    const freshExecutor = new RemoteRpcExecutor(
      stubUtilityClient({
        getProjectCatalog: async () => ({
          ok: true,
          value: {
            projects: [
              {
                id: projectId,
                name: 'Pact',
                directoryPath: hostRoot,
                kind: 'git',
                createdAt: '2026-12-10T00:00:00.000Z',
                available: true,
              },
            ],
            recentDirectoryPath: hostRoot,
          },
        }),
        readRemoteTerminalView: async () => {
          await new Promise<void>((done) => {
            resolveDelayedView = done
          })
          return {
            ok: true,
            value: {
              kind: 'snapshot' as const,
              terminal: makeHostSummary(terminalId, hostRoot),
              snapshotVersion: 4,
              seq: 4,
              cols: 100,
              rows: 24,
              offset: 0,
              totalBytes: 4,
              text: 'hi\r\n',
              nextOffset: null,
              inputModes: { bracketedPaste: false, applicationCursor: false },
            },
          }
        },
        readTerminalTail: async () => ({
          ok: true,
          value: { terminalId, text: 'ok', truncated: false, exitCode: 0 },
        }),
        createTerminal: async () => ({
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: `ENOENT: no such file or directory, realpath '/work/custom-root/project'`,
          },
        }),
        runProjectScript: async () => ({
          ok: true,
          value: {
            script: {
              id: scriptId,
              projectId,
              name: 'Build',
              command: 'pnpm build',
              icon: 'build',
              sortOrder: 0,
              lastUsedAt: null,
              createdAt: '2026-12-10T00:00:00.000Z',
              updatedAt: '2026-12-10T00:00:00.000Z',
            },
            terminal: makeHostSummary(terminalId, hostRoot),
            reusedTerminal: false,
          },
        }),
      }),
      { getTerminalAccess: () => accessMode },
    )
    accessMode = 'readonly'
    resolveDelayedView = () => undefined
    const inFlightView = freshExecutor.execute(
      'terminal.remote-view.request',
      { input: { projectId, terminalId } },
      quota,
    )
    // Shared single-in-flight read gate also blocks concurrent terminal.tail.request from same connection.
    const overlappingTail = await freshExecutor.execute(
      'terminal.tail.request',
      { input: { terminalId } },
      quota,
    )
    expect(overlappingTail).toMatchObject({ ok: false, error: { code: 'AGENT_CAPACITY' } })
    accessMode = 'off'
    freshExecutor.notifyTerminalAccessChanged()
    resolveDelayedView()
    await expect(inFlightView).resolves.toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_DENIED' },
    })

    // 6. Interactive remote script requires expectedUpdatedAt; Host absolute paths in errors & persisted terminalAttachments are scrubbed.
    accessMode = 'interactive'
    freshExecutor.notifyTerminalAccessChanged()
    const missingVersionRes = await freshExecutor.execute(
      'project-scripts.run.request',
      { input: { projectId, scriptId } },
      quota,
    )
    expect(missingVersionRes).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    const validScriptRes = await freshExecutor.execute(
      'project-scripts.run.request',
      {
        input: {
          projectId,
          scriptId,
          expectedUpdatedAt: '2026-12-10T00:00:00.000Z',
        },
      },
      quota,
    )
    expect(validScriptRes).toMatchObject({ ok: true, value: { terminal: { cwd: '.' } } })

    const scrubbedErr = await freshExecutor.execute(
      'terminal.create.request',
      { input: { projectId, requestId: createReqId } },
      quota,
    )
    expect(scrubbedErr).toMatchObject({
      ok: false,
      error: {
        code: 'CONTEXT_UNAVAILABLE',
        message: 'Terminal operation failed on the host computer.',
      },
    })
    expect(JSON.stringify(scrubbedErr)).not.toContain('custom-root')

    // Post-commit narrowing to 'off' while projecting projectRoot returns UNCERTAIN (never PERMISSION_DENIED) without leaking terminal summary.
    let releaseCatalogForCommit!: () => void
    const postCommitExecutor = new RemoteRpcExecutor(
      stubUtilityClient({
        getProjectCatalog: async () => {
          await new Promise<void>((done) => {
            releaseCatalogForCommit = done
          })
          return {
            ok: true,
            value: {
              projects: [
                {
                  id: projectId,
                  name: 'Pact',
                  directoryPath: hostRoot,
                  kind: 'git',
                  createdAt: '2026-12-10T00:00:00.000Z',
                  available: true,
                },
              ],
              recentDirectoryPath: hostRoot,
            },
          }
        },
        runProjectScript: async () => ({
          ok: true,
          value: {
            script: {
              id: scriptId,
              projectId,
              name: 'Build',
              command: 'pnpm build',
              icon: 'build',
              sortOrder: 0,
              lastUsedAt: null,
              createdAt: '2026-12-10T00:00:00.000Z',
              updatedAt: '2026-12-10T00:00:00.000Z',
            },
            terminal: makeHostSummary(terminalId, hostRoot),
            reusedTerminal: false,
          },
        }),
      }),
      { getTerminalAccess: () => accessMode },
    )
    accessMode = 'interactive'
    postCommitExecutor.notifyTerminalAccessChanged()
    const committedScriptPromise = postCommitExecutor.execute(
      'project-scripts.run.request',
      {
        input: {
          projectId,
          scriptId,
          expectedUpdatedAt: '2026-12-10T00:00:00.000Z',
        },
      },
      quota,
    )
    await new Promise((r) => setTimeout(r, 10))
    accessMode = 'off'
    postCommitExecutor.notifyTerminalAccessChanged()
    releaseCatalogForCommit()
    const committedOffRes = await committedScriptPromise
    expect(committedOffRes).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })
    expect(JSON.stringify(committedOffRes)).not.toContain('secret-owner')

    // Removed legacy terminal.snapshot.request is rejected on remote wire.
    expect(
      await freshExecutor.execute('terminal.snapshot.request', { input: { terminalId } }, quota),
    ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // Persisted terminalAttachments[].cwd in ConversationPage (messages / queued-input / rebuild-input) and ConversationPatch are sanitized.
    const rawAttachment = {
      terminalId,
      title: 'vitest',
      cwd: `${hostRoot}/apps/web`,
      state: 'running' as const,
      exitCode: null,
      truncated: false,
      capturedAt: '2026-12-10T00:00:00.000Z',
      excerpt: 'ok',
    }
    const rawWorktreeAttachment = {
      ...rawAttachment,
      cwd: '/Users/secret-owner/worktrees/feat',
      worktreeBranch: 'feat/remote',
    }
    const sanitizedPage = sanitizeRemoteRpcValueForRemoteWire('conversation.get.request', {
      scope: 'messages',
      messages: [
        {
          kind: 'complete',
          message: {
            id: UUID_MSG,
            role: 'user',
            terminalAttachments: [rawAttachment, rawWorktreeAttachment],
          },
        },
      ],
    })
    expect(JSON.stringify(sanitizedPage)).not.toContain('secret-owner')
    expect(sanitizedPage).toMatchObject({
      messages: [
        {
          message: {
            terminalAttachments: [{ cwd: '.' }, { cwd: 'worktree:feat/remote' }],
          },
        },
      ],
    })
    const sanitizedQueued = sanitizeRemoteRpcValueForRemoteWire('conversation.get.request', {
      scope: 'queued-input',
      terminalAttachments: [rawAttachment],
    })
    expect(sanitizedQueued).toMatchObject({ terminalAttachments: [{ cwd: '.' }] })
    const sanitizedPatch = sanitizeConversationPatchForRemoteWire({
      version: 'conversation-patch-v1',
      sessionId: UUID_SESSION,
      observation: { incarnation: UUID_OWNER, sequence: 1 },
      session: {
        id: UUID_SESSION,
        title: 'S',
        titleSource: 'user',
        status: 'idle',
        hasUnread: false,
        updatedAt: '2026-12-10T00:00:00.000Z',
        activity: { state: 'idle' },
      },
      messages: [
        {
          mode: 'metadata',
          hasComments: false,
          message: {
            id: UUID_MSG,
            sessionId: UUID_SESSION,
            role: 'user',
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
            contentRevision: 1,
            state: 'complete',
            sequence: 1,
            terminalAttachments: [rawAttachment],
          },
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(JSON.stringify(sanitizedPatch)).not.toContain('secret-owner')
    expect(sanitizedPatch.messages[0]?.message.terminalAttachments?.[0]?.cwd).toBe('.')
  })

  it('paces large multi-frame responses, shared room single-frame chunks, reliable catalog pushes, and cancellable queued responses in RemotePeerFrameWriter', async () => {
    vi.useFakeTimers()
    try {
      const keys = deriveSessionKeys(Buffer.alloc(32, 0x11), Buffer.alloc(32, 0x22))
      const hostChan = new RemoteAeadChannel('host', keys)
      const clientChan = new RemoteAeadChannel('client', keys)
      const reassembler = new RemoteMessageReassembler()
      const sentFrames: Uint8Array[] = []
      const failed = vi.fn<() => void>()
      const roomRateLimiter = new RemoteHostRoomRateLimiter({
        rateBytesPerSec: 920 * 1024,
        burstBytes: 2 * 1024 * 1024,
        now: () => Date.now(),
      })

      const writer = new RemotePeerFrameWriter({
        channel: hostChan,
        peerIdBytes: 41,
        getBufferedBytes: () => 0,
        isOpen: () => true,
        sendFrame: (frame) => {
          sentFrames.push(frame)
          return true
        },
        onProtocolFailure: failed,
        roomRateLimiter,
        multiFramePacingMs: 100,
      })

      try {
        const bigHtml = 'x'.repeat(2 * 1024 * 1024)
        const queued = writer.enqueue(
          {
            kind: 'rpc.response',
            requestId: UUID_MSG,
            ok: true,
            value: { content: bigHtml },
          },
          { cancelKey: 'preview:active-1' },
        )
        expect(queued).toBe(true)
        // First 2 frames burst immediately (< 2 MiB Relay cap), remaining frames pace asynchronously
        expect(sentFrames).toHaveLength(2)
        expect(writer.hasPendingWork()).toBe(true)

        // Droppable push messages drop cleanly under active multi-frame pacing
        expect(
          writer.enqueue(
            { kind: 'push.runtime_preparation_invalidated', event: {} },
            { isDroppablePush: true },
          ),
        ).toBe(false)

        // Committed session catalog push MUST NOT be dropped while a large HTML paces
        const catalogEvent = {
          kind: 'session-deleted' as const,
          projectId: UUID_OWNER,
          sessionId: UUID_SESSION,
          revision: 1,
        }
        expect(writer.enqueue({ kind: 'push.session_catalog', event: catalogEvent })).toBe(true)

        // Repeatedly queueing + cancelling 4 MiB responses replaces each with a tiny terminal
        // TIMEOUT response so byte budget is reclaimed AND older clients without AbortSignal settle.
        const hugeHtml = 'y'.repeat(4 * 1024 * 1024)
        const cancelledRpcIds = [
          '11111111-1111-4111-8111-111111111101',
          '11111111-1111-4111-8111-111111111102',
          '11111111-1111-4111-8111-111111111103',
          '11111111-1111-4111-8111-111111111104',
          '11111111-1111-4111-8111-111111111105',
        ]
        for (const [i, rpcId] of cancelledRpcIds.entries()) {
          const cancelKey = `preview:cancelled-${String(i)}`
          writer.registerCancellable(cancelKey)
          expect(
            writer.enqueue(
              { kind: 'rpc.response', requestId: rpcId, ok: true, value: { content: hugeHtml } },
              { cancelKey },
            ),
          ).toBe(true)
          expect(writer.cancelQueued(cancelKey)).toBe(true)
          // Duplicate cancel is a safe idempotent no-op (zero duplicate terminal response).
          expect(writer.cancelQueued(cancelKey)).toBe(false)
        }

        // In-flight cancel between Utility execution and enqueue emits one tiny terminal TIMEOUT
        // and clears its registration so a subsequent request with the same key is never poisoned.
        const inFlightCancelRpcId = '11111111-1111-4111-8111-111111111106'
        const reusedKeyRpcId = '11111111-1111-4111-8111-111111111107'
        writer.registerCancellable('preview:in-flight-cancelled')
        expect(writer.cancelQueued('preview:in-flight-cancelled')).toBe(true)
        expect(
          writer.enqueue(
            {
              kind: 'rpc.response',
              requestId: inFlightCancelRpcId,
              ok: true,
              value: { content: hugeHtml },
            },
            { cancelKey: 'preview:in-flight-cancelled' },
          ),
        ).toBe(true)
        writer.registerCancellable('preview:in-flight-cancelled')
        expect(
          writer.enqueue(
            {
              kind: 'rpc.response',
              requestId: reusedKeyRpcId,
              ok: true,
              value: { content: 'fresh-after-cancel' },
            },
            { cancelKey: 'preview:in-flight-cancelled' },
          ),
        ).toBe(true)

        // Follow-up single-frame image chunks respect the shared room rate limiter without dropping
        const chunkPayload = 'z'.repeat(300 * 1024)
        for (let i = 0; i < 6; i += 1) {
          expect(
            writer.enqueue({
              kind: 'rpc.response',
              requestId: UUID_MSG,
              ok: true,
              value: { chunkIndex: i, dataBase64: chunkPayload },
            }),
          ).toBe(true)
        }

        await vi.advanceTimersByTimeAsync(15_000)
        expect(writer.hasPendingWork()).toBe(false)
        expect(failed).not.toHaveBeenCalled()

        const decoded: unknown[] = []
        let totalWireBytes = 0
        for (const frame of sentFrames) {
          totalWireBytes += frame.byteLength + 57
          const decrypted = clientChan.decryptFrame(frame)
          const logical = reassembler.admit(decrypted)
          if (logical) decoded.push(JSON.parse(Buffer.from(logical).toString('utf8')))
        }
        // 1 bigHtml + 1 catalogEvent + 6 tiny cancelled TIMEOUT responses + 1 reused-key success + 6 chunks
        expect(decoded).toHaveLength(15)
        // Confirm none of the 6 cancelled 4 MiB hugeHtml payloads were sent over the wire
        expect(totalWireBytes).toBeLessThan(8 * 1024 * 1024)
        expect(decoded[0]).toMatchObject({
          kind: 'rpc.response',
          requestId: UUID_MSG,
          ok: true,
          value: { content: bigHtml },
        })
        expect(decoded[1]).toEqual({ kind: 'push.session_catalog', event: catalogEvent })
        expect(decoded[2]).toMatchObject({
          kind: 'rpc.response',
          requestId: cancelledRpcIds[0],
          ok: false,
          error: { code: 'TIMEOUT' },
        })
        expect(decoded[7]).toMatchObject({
          kind: 'rpc.response',
          requestId: inFlightCancelRpcId,
          ok: false,
          error: { code: 'TIMEOUT' },
        })
        expect(decoded[8]).toMatchObject({
          kind: 'rpc.response',
          requestId: reusedKeyRpcId,
          ok: true,
          value: { content: 'fresh-after-cancel' },
        })
        expect(decoded[14]).toMatchObject({
          kind: 'rpc.response',
          value: { chunkIndex: 5 },
        })
      } finally {
        writer.dispose()
      }

      // Two peers sharing one room rate limiter: continuous single-frame image chunks + inbound
      // client uploads must neither starve an in-progress multi-frame HTML nor breach Relay's
      // 1 MiB/s + 12 MiB bidirectional room bucket.
      const keysA = deriveSessionKeys(Buffer.alloc(32, 0x31), Buffer.alloc(32, 0x32))
      const keysB = deriveSessionKeys(Buffer.alloc(32, 0x41), Buffer.alloc(32, 0x42))
      const hostChanA = new RemoteAeadChannel('host', keysA)
      const clientChanA = new RemoteAeadChannel('client', keysA)
      const reassemblerA = new RemoteMessageReassembler()
      const hostChanB = new RemoteAeadChannel('host', keysB)
      const clientChanB = new RemoteAeadChannel('client', keysB)
      const reassemblerB = new RemoteMessageReassembler()
      const sharedLimiter = new RemoteHostRoomRateLimiter({
        getActivePeerCount: () => 2,
        now: () => Date.now(),
      })
      const framesA: Uint8Array[] = []
      const framesB: Uint8Array[] = []
      const failA = vi.fn<() => void>()
      const failB = vi.fn<() => void>()

      // Mirror Relay's exact 1 MiB/s steady + 12 MiB burst bidirectional room bucket
      let relayTokens = 12 * 1024 * 1024
      let relayLastMs = Date.now()
      let relayRateLimited = false
      const chargeRelay = (wireBytes: number): void => {
        const now = Date.now()
        relayTokens = Math.min(
          12 * 1024 * 1024,
          relayTokens + ((now - relayLastMs) * 1024 * 1024) / 1000,
        )
        relayLastMs = now
        if (relayTokens < wireBytes) {
          relayRateLimited = true
          return
        }
        relayTokens -= wireBytes
      }

      const writerA = new RemotePeerFrameWriter({
        channel: hostChanA,
        peerIdBytes: 41,
        getBufferedBytes: () => 0,
        isOpen: () => true,
        sendFrame: (frame) => {
          chargeRelay(frame.byteLength + 57)
          framesA.push(frame)
          return true
        },
        onProtocolFailure: failA,
        roomRateLimiter: sharedLimiter,
        multiFramePacingMs: 100,
      })
      const writerB = new RemotePeerFrameWriter({
        channel: hostChanB,
        peerIdBytes: 41,
        getBufferedBytes: () => 0,
        isOpen: () => true,
        sendFrame: (frame) => {
          chargeRelay(frame.byteLength + 57)
          framesB.push(frame)
          return true
        },
        onProtocolFailure: failB,
        roomRateLimiter: sharedLimiter,
        multiFramePacingMs: 100,
      })

      try {
        // Exhaust initial burst with an in-progress 4 MiB HTML on peer A plus concurrent 4 MiB
        // upload inbound bytes + 4 MiB image chunks on peer B.
        const html4m = 'h'.repeat(4 * 1024 * 1024)
        expect(
          writerA.enqueue({
            kind: 'rpc.response',
            requestId: UUID_MSG,
            ok: true,
            value: { content: html4m },
          }),
        ).toBe(true)

        const imgChunk = 'c'.repeat(340 * 1024) // ~466 KiB wire per single-frame chunk
        for (let i = 0; i < 16; i += 1) {
          // Simulate Client 1 uploading a 4 MiB image (16 x 455 KiB inbound) alongside Peer B's 16 chunks
          const inboundWire = 455 * 1024
          chargeRelay(inboundWire)
          sharedLimiter.recordInbound(inboundWire)
          expect(
            writerB.enqueue({
              kind: 'rpc.response',
              requestId: UUID_MSG,
              ok: true,
              value: { chunkIndex: i, dataBase64: imgChunk },
            }),
          ).toBe(true)
          // oxlint-disable-next-line eslint/no-await-in-loop -- Step virtual time across concurrent upload/download arrivals.
          await vi.advanceTimersByTimeAsync(600)
        }

        await vi.advanceTimersByTimeAsync(25_000)
        expect(relayRateLimited).toBe(false)
        expect(failA).not.toHaveBeenCalled()
        expect(failB).not.toHaveBeenCalled()
        expect(writerA.hasPendingWork()).toBe(false)
        expect(writerB.hasPendingWork()).toBe(false)

        const decodedA: unknown[] = []
        for (const frame of framesA) {
          const logical = reassemblerA.admit(clientChanA.decryptFrame(frame))
          if (logical) decodedA.push(JSON.parse(Buffer.from(logical).toString('utf8')))
        }
        const decodedB: unknown[] = []
        for (const frame of framesB) {
          const logical = reassemblerB.admit(clientChanB.decryptFrame(frame))
          if (logical) decodedB.push(JSON.parse(Buffer.from(logical).toString('utf8')))
        }
        expect(decodedA).toHaveLength(1)
        expect(decodedA[0]).toMatchObject({ value: { content: html4m } })
        expect(decodedB).toHaveLength(16)
      } finally {
        writerA.dispose()
        writerB.dispose()
      }

      // Active partially-sent chunked message fails closed before the client's 10s reassembly idle timeout
      let congested = false
      const stallFailed = vi.fn<() => void>()
      const stallWriter = new RemotePeerFrameWriter({
        channel: new RemoteAeadChannel('host', keys),
        peerIdBytes: 41,
        getBufferedBytes: () => (congested ? 1024 * 1024 : 0),
        isOpen: () => true,
        sendFrame: () => true,
        onProtocolFailure: stallFailed,
        multiFramePacingMs: 100,
      })
      try {
        stallWriter.enqueue({
          kind: 'rpc.response',
          requestId: UUID_MSG,
          ok: true,
          value: { content: 's'.repeat(1024 * 1024) },
        })
        congested = true
        await vi.advanceTimersByTimeAsync(9_500)
        expect(stallFailed).toHaveBeenCalledTimes(1)
      } finally {
        stallWriter.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('preempts background file checks, cancels queued foreground reads, and frees queue capacity immediately in RemoteRpcExecutor', async () => {
    let releaseFirst!: () => void
    const startedPaths: string[] = []
    const cancelledIds: string[] = []
    const utility = stubUtilityClient({
      readProjectFile: (input) => {
        startedPaths.push(input.path)
        if (input.backgroundCheck || input.path === 'src/first.html') {
          return new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                ok: true,
                value: {
                  sessionId: input.sessionId,
                  relativePath: input.path,
                  content: input.backgroundCheck ? '' : '<html></html>',
                  contentHash: 'a'.repeat(64),
                  lineCount: input.backgroundCheck ? 0 : 1,
                  updatedAt: new Date().toISOString(),
                },
              })
          })
        }
        return Promise.resolve({
          ok: true,
          value: {
            sessionId: input.sessionId,
            relativePath: input.path,
            content: 'ok',
            contentHash: 'b'.repeat(64),
            lineCount: 1,
            updatedAt: new Date().toISOString(),
          },
        })
      },
      cancelProjectPreviewRead: async (requestId) => {
        cancelledIds.push(requestId)
        return { ok: true, value: { ready: true } }
      },
    })

    const executor = new RemoteRpcExecutor(utility)
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    // 1. Foreground read eagerly cancels an in-flight backgroundCheck instead of queueing behind it
    const bgPromise = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/bg.html', backgroundCheck: true },
      quota,
    )
    const fgPromise = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/fg.html' },
      quota,
    )
    expect(cancelledIds).toHaveLength(1)
    expect((await fgPromise).ok).toBe(true)
    releaseFirst()
    await bgPromise

    // 2. Cancelling queued B & C while A runs immediately frees queue capacity for D
    startedPaths.length = 0
    const reqB = '77777777-7777-4777-8777-777777777771'
    const reqC = '77777777-7777-4777-8777-777777777772'
    const firstFg = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/first.html' },
      quota,
    )
    const queuedB = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/cancel-b.html', requestId: reqB },
      quota,
    )
    const queuedC = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/cancel-c.html', requestId: reqC },
      quota,
    )
    // Background checks arriving while a foreground read is active fail fast without queueing
    const skippedBg = await executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/first.html', backgroundCheck: true },
      quota,
    )
    expect(skippedBg).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })

    await executor.execute('project-preview.cancel.request', { requestId: reqB }, quota)
    await executor.execute('project-preview.cancel.request', { requestId: reqC }, quota)
    expect(await queuedB).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })
    expect(await queuedC).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })

    // Queue slots were immediately reclaimed so D is admitted cleanly while A is still running
    const queuedD = executor.execute(
      'project-file.read.request',
      { sessionId: UUID_SESSION, path: 'src/admitted-d.html' },
      quota,
    )
    releaseFirst()
    expect((await firstFg).ok).toBe(true)
    expect((await queuedD).ok).toBe(true)
    expect(startedPaths).toEqual(['src/first.html', 'src/admitted-d.html'])
  })

  it('R02/R03/R04/R11: resets workspace quota safely across cycles, serializes deactivation ahead of re-claim, cancels queued previews, and projects uninterested patches', async () => {
    // 1. R03: Repeated staged uploads >16 images / >64 MiB reset cleanly without negative pendingBytes
    let releaseSlowBegin: (() => void) | undefined
    let beginCount = 0
    const releaseInputsOwners: string[] = []
    const releaseUsageOwners: string[] = []
    const releaseTerminalOwners: Array<string | undefined> = []
    const interestUpdates: Array<{ owner: string; ids: string[] }> = []
    const quotaUtility = stubUtilityClient({
      writeConversationImage: async (input) => {
        if (input.type === 'begin') {
          beginCount += 1
          if (beginCount === 1) {
            await new Promise<void>((resolve) => {
              releaseSlowBegin = resolve
            })
          }
          return {
            ok: true,
            value: {
              imageId: `55555555-5555-4555-8555-${String(beginCount).padStart(12, '0')}`,
              offset: 0,
              ready: false,
            },
          }
        }
        return {
          ok: true,
          value: { imageId: input.imageId, offset: 4, ready: false },
        }
      },
      writeConversationInput: async (input) => {
        if (input.type === 'begin') {
          return {
            ok: true,
            value: {
              inputId: '66666666-6666-4666-8666-666666666661',
              offset: 0,
              sealed: false,
              bytes: 0,
              chars: 0,
            },
          }
        }
        return {
          ok: true,
          value: {
            inputId: input.inputId,
            offset: 1024,
            sealed: false,
            bytes: 1024,
            chars: 1024,
          },
        }
      },
      releaseConversationInputs: async (ownerKey) => {
        releaseInputsOwners.push(ownerKey)
        return { ok: true, value: { ready: true } }
      },
      releaseProviderUsageOwner: async (ownerKey) => {
        releaseUsageOwners.push(ownerKey)
        return { ok: true, value: { ready: true } }
      },
      releaseRemoteTerminalControl: async (input) => {
        releaseTerminalOwners.push(input.ownerKey)
        return { ok: true, value: { released: 1 } }
      },
    })

    const executor = new RemoteRpcExecutor(quotaUtility, {
      onRemoteInterestsUpdated: async (owner, ids) => {
        interestUpdates.push({ owner, ids })
        return { ok: true, value: { ready: true } }
      },
    })
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    // In-flight image begin overlaps with workspace quota reset -> never re-adds stale entry or drives pendingBytes < 0
    const slowBeginPromise = executor.execute(
      'conversation.image.write.request',
      {
        input: {
          type: 'begin',
          sessionId: UUID_SESSION,
          clientImageId: '66666666-6666-4666-8666-000000000099',
          name: 'slow.png',
        },
      },
      quota,
    )
    expect(quota.activeClientImages.size).toBe(1)
    resetRemoteConnectionWorkspaceQuota(quota)
    expect(quota.uploadedBytes).toBe(0)
    expect(quota.activeClientImages.size).toBe(0)
    expect(quota.resetEpoch).toBe(1)
    releaseSlowBegin?.()
    await slowBeginPromise
    expect(quota.activeClientImages.size).toBe(0)
    expect(quota.pendingBytes).toBe(0)

    // Repeated cycles exceeding 16 images total succeed because each deactivation resets the ledger
    for (let cycle = 0; cycle < 2; cycle += 1) {
      for (let i = 0; i < 10; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential quota cycle verification.
        const begun = await executor.execute(
          'conversation.image.write.request',
          {
            input: {
              type: 'begin',
              sessionId: UUID_SESSION,
              clientImageId: `66666666-6666-4666-8666-${String(cycle * 100 + i + 1).padStart(12, '0')}`,
              name: `img-${i}.png`,
            },
          },
          quota,
        )
        expect(begun.ok).toBe(true)
      }
      resetRemoteConnectionWorkspaceQuota(quota)
      expect(quota.activeClientImages.size).toBe(0)
      expect(quota.uploadedBytes).toBe(0)
    }

    // 2. R02: releaseWorkspaceLeases({ disconnect: false }) releases all Utility leases
    await executor.releaseWorkspaceLeases(UUID_OWNER, { disconnect: false })
    expect(releaseInputsOwners).toContain(UUID_OWNER)
    expect(releaseUsageOwners).toContain(UUID_OWNER)
    expect(releaseTerminalOwners).toContain(UUID_OWNER)
    expect(interestUpdates.at(-1)).toEqual({ owner: UUID_OWNER, ids: [] })

    // 3. R02: RemotePeerFrameWriter.cancelAllCancellable replaces queued preview responses without breaking AEAD stream
    const shared = Buffer.alloc(32, 0x33)
    const transcript = createHash('sha256').update('cancel-all-cancellable').digest()
    const hostKeys = deriveSessionKeys(shared, transcript)
    const hostChannel = new RemoteAeadChannel('host', hostKeys)
    const clientChannel = new RemoteAeadChannel('client', hostKeys)
    const sentFrames: Uint8Array[] = []
    const limiter = new RemoteHostRoomRateLimiter({
      rateBytesPerSec: 1_000_000,
      burstBytes: 1_000_000,
    })
    let buffered = 10 * 1024 * 1024
    const writer = new RemotePeerFrameWriter({
      channel: hostChannel,
      peerIdBytes: 41,
      getBufferedBytes: () => buffered,
      isOpen: () => true,
      sendFrame: (frame) => {
        sentFrames.push(frame)
        return true
      },
      onProtocolFailure: () => undefined,
      roomRateLimiter: limiter,
      multiFramePacingMs: 0,
    })
    const cancelReqId = '22222222-2222-4222-8222-222222222299'
    const cancelKey = `preview:${cancelReqId}`
    writer.registerCancellable(cancelKey)
    expect(
      writer.enqueue(
        {
          kind: 'rpc.response',
          requestId: cancelReqId,
          ok: true,
          value: { content: 'x'.repeat(20_000) },
        },
        { cancelKey },
      ),
    ).toBe(true)
    writer.cancelAllCancellable()
    buffered = 0
    await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThan(0))
    const reassembler = new RemoteMessageReassembler()
    let decoded: RemoteEncryptedAppMessage | undefined
    for (const frame of sentFrames) {
      const dec = clientChannel.decryptFrame(frame)
      const msg = reassembler.admit(dec)
      if (msg)
        decoded = remoteEncryptedAppMessageSchema.parse(
          JSON.parse(Buffer.from(msg).toString('utf8')),
        )
    }
    expect(decoded).toMatchObject({
      kind: 'rpc.response',
      requestId: cancelReqId,
      ok: false,
      error: { code: 'TIMEOUT' },
    })
    writer.dispose()

    // 4. R11: projectUninterestedConversationPatchForRemoteWire strips assistant body & activities while preserving sidebar metadata & hard-failed runs
    const fullPatch: ConversationPatch = {
      version: 'conversation-patch-v1',
      sessionId: UUID_SESSION,
      observation: { incarnation: UUID_OWNER, sequence: 42 },
      session: {
        id: UUID_SESSION,
        title: 'Remote Working Session',
        titleSource: 'agent',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: true,
        updatedAt: '2026-12-24T10:00:00.000Z',
      },
      messages: [
        {
          mode: 'replace',
          message: {
            id: UUID_MSG,
            sessionId: UUID_SESSION,
            sequence: 1,
            role: 'user',
            state: 'complete',
            contentRevision: 1,
            createdAt: '2026-12-24T09:59:00.000Z',
            updatedAt: '2026-12-24T09:59:00.000Z',
          },
          text: 'User prompt body that should be omitted from metadata ACK',
          hasComments: false,
        },
        {
          mode: 'replace',
          message: {
            id: '33333333-3333-4333-8333-333333333334',
            sessionId: UUID_SESSION,
            sequence: 2,
            role: 'assistant',
            state: 'complete',
            contentRevision: 1,
            createdAt: '2026-12-24T10:00:00.000Z',
            updatedAt: '2026-12-24T10:00:00.000Z',
          },
          text: 'Huge assistant reply body that must never cross standby wire',
          hasComments: false,
        },
      ],
      runs: [
        {
          id: '77777777-7777-4777-8777-777777777777',
          sessionId: UUID_SESSION,
          userMessageId: UUID_MSG,
          agentId: 'claude',
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'reviewer',
          contextMode: 'incremental_handoff',
          settingsRevision: 1,
          model: null,
          effort: null,
          status: 'failed',
          failureKind: 'authentication_required',
          failureMessage: 'Private local diagnostic detail',
          attemptCount: 1,
          createdAt: '2026-12-24T10:00:00.000Z',
          updatedAt: '2026-12-24T10:00:00.000Z',
        },
      ],
      activities: [
        {
          mode: 'replace',
          activity: {
            id: '88888888-8888-4888-8888-888888888888',
            sessionId: UUID_SESSION,
            runId: '77777777-7777-4777-8777-777777777777',
            agentId: 'claude',
            nativeId: 'tool-1',
            sequence: 1,
            kind: 'tool',
            title: 'Read file',
            detailRevision: 1,
            status: 'completed',
            createdAt: '2026-12-24T10:00:00.000Z',
            updatedAt: '2026-12-24T10:00:00.000Z',
          },
          detail: 'Large tool output omitted',
        },
      ],
      activityStates: [{ runId: '77777777-7777-4777-8777-777777777777', status: 'failed' }],
    }
    const projected = projectUninterestedConversationPatchForRemoteWire(fullPatch)
    expect(conversationPatchSchema.safeParse(projected).success).toBe(true)
    expect(projected.session).toEqual(fullPatch.session)
    expect(projected.observation).toEqual(fullPatch.observation)
    expect(projected.messages).toHaveLength(1)
    expect(projected.messages[0]?.mode).toBe('metadata')
    expect(projected.messages[0]?.text).toBeUndefined()
    expect(projected.activities).toEqual([])
    expect(projected.activityStates).toEqual([])
    expect(projected.runs).toHaveLength(1)
    expect(projected.runs[0]?.failureKind).toBe('authentication_required')
    expect(projected.runs[0]?.failureMessage).toBeUndefined()
    expect(projected.resync?.messages).toBe(true)

    // 5. R04: Causal barrier on RemoteHostService guarantees workspace.deactivate.request completes before subsequent claim/interests
    const events: string[] = []
    let finishTerminalRelease: (() => void) | undefined
    const barrierDir = await makeTempDir()
    const barrierUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseRemoteTerminalControl: async () => {
        events.push('release-terminal:start')
        await new Promise<void>((resolve) => {
          finishTerminalRelease = resolve
        })
        events.push('release-terminal:end')
        return { ok: true, value: { released: 1 } }
      },
      claimTerminalControl: async () => {
        events.push('claim-terminal')
        return {
          ok: true,
          value: {
            claimed: true,
            terminal: {
              id: '99999999-9999-4999-8999-999999999999',
              projectId: UUID_SESSION,
              index: 1,
              title: 'Shell',
              cwd: '.',
              shell: 'zsh',
              cols: 80,
              rows: 24,
              state: 'running',
              hasActiveChild: false,
              childCount: 0,
              exitCode: null,
              seq: 1,
              inputEpoch: 1,
              inputModes: { bracketedPaste: false, applicationCursor: false },
              controlRole: 'controller',
            },
          },
        }
      },
    })
    const barrierService = new RemoteHostService({
      userDataDir: barrierDir,
      utilityClient: barrierUtility,
      secretStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (t) => Buffer.from(t, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      },
      powerSave: { start: () => 1, stop: () => undefined },
      onRemoteInterestsChanged: async (ids) => {
        events.push(`interests:${ids.join(',')}`)
        return { ok: true, value: { ready: true } }
      },
    })
    try {
      barrierService.setTerminalAccess('interactive')
      const peerId = 'peer-causal'
      const fakeChannel = new RemoteAeadChannel('host', hostKeys)
      const fakePeer = {
        peerId,
        clientId: 'a'.repeat(32),
        connOwnerKey: UUID_OWNER,
        channel: fakeChannel,
        frameWriter: new RemotePeerFrameWriter({
          channel: fakeChannel,
          peerIdBytes: peerId.length,
          getBufferedBytes: () => 0,
          isOpen: () => false,
          sendFrame: () => true,
          onProtocolFailure: () => undefined,
        }),
        reassembler: new RemoteMessageReassembler(),
        quota: createRemoteConnectionQuotaState(UUID_OWNER),
        coalescer: new RemotePatchCoalescer({
          getBufferedBytes: () => 0,
          onEmitMessage: () => true,
        }),
        interestedSessionIds: new Set<string>([UUID_SESSION]),
        activeImagePrefetches: new Set<string>(),
        workspaceEpoch: 0,
        confirmed: true,
        inFlightRpcs: 0,
      }
      const rawPeers: unknown = Reflect.get(barrierService, 'peers')
      if (!(rawPeers instanceof Map)) throw new Error('expected peers map')
      rawPeers.set(peerId, fakePeer)
      const rawHandleRpc: unknown = Reflect.get(barrierService, 'handleEncryptedRpcRequest')
      if (typeof rawHandleRpc !== 'function') throw new Error('expected handleEncryptedRpcRequest')
      const invokeRpc = (
        requestId: string,
        method: string,
        payload: Record<string, unknown>,
      ): Promise<void> =>
        Promise.resolve(
          Reflect.apply(rawHandleRpc, barrierService, [fakePeer, requestId, method, payload]),
        )

      const pDeactivate = invokeRpc('req-1', 'workspace.deactivate.request', {})
      const pInterests = invokeRpc('req-2', 'conversation.interests.request', {
        input: { sessionIds: [UUID_SESSION] },
      })
      const pClaim = invokeRpc('req-3', 'terminal.claim-control.request', {
        input: { terminalId: '99999999-9999-4999-8999-999999999999' },
      })

      await vi.waitFor(() => expect(events).toContain('release-terminal:start'))
      expect(events).not.toContain('claim-terminal')
      expect(events).not.toContain(`interests:${UUID_SESSION}`)

      finishTerminalRelease?.()
      await Promise.all([pDeactivate, pInterests, pClaim])

      const releaseEndIdx = events.indexOf('release-terminal:end')
      const claimIdx = events.indexOf('claim-terminal')
      const reInterestsIdx = events.indexOf(`interests:${UUID_SESSION}`)
      expect(releaseEndIdx).toBeGreaterThanOrEqual(0)
      expect(claimIdx).toBeGreaterThan(releaseEndIdx)
      expect(reInterestsIdx).toBeGreaterThan(releaseEndIdx)
      expect(fakePeer.interestedSessionIds.has(UUID_SESSION)).toBe(true)
    } finally {
      barrierService.dispose()
    }
  })

  it('Review F1-F4a: targeted orphan release preserves epoch-1 drafts, chained deactivation rejects stale #2 lease RPCs, in-flight original image read suppresses post-deactivate prefetch, and deactivate bypasses 32-RPC cap', async () => {
    // 1. Finding 1: Late epoch-0 image/input begin resolutions only release their own IDs and never wipe epoch-1 drafts via releaseConversationInputs(connOwnerKey).
    let releaseEpoch0ImgBegin: (() => void) | undefined
    let releaseEpoch0InputBegin: (() => void) | undefined
    const releasedImageIds: string[] = []
    const releasedInputIds: string[] = []
    let releaseAllInputsCalls = 0
    let imgSeq = 0
    let inputSeq = 0
    const epoch0ImgId = '55555555-5555-4555-8555-000000000001'
    const epoch1ImgId = '55555555-5555-4555-8555-000000000002'
    const epoch0InputId = '66666666-6666-4666-8666-000000000001'
    const epoch1InputId = '66666666-6666-4666-8666-000000000002'

    const f1Utility = stubUtilityClient({
      writeConversationImage: async (input) => {
        if (input.type === 'release') {
          releasedImageIds.push(input.imageId)
          return { ok: true, value: { imageId: input.imageId, offset: 0, ready: false } }
        }
        if (input.type === 'begin') {
          imgSeq += 1
          const current = imgSeq
          if (current === 1) {
            await new Promise<void>((resolve) => {
              releaseEpoch0ImgBegin = resolve
            })
            return { ok: true, value: { imageId: epoch0ImgId, offset: 0, ready: false } }
          }
          return { ok: true, value: { imageId: epoch1ImgId, offset: 0, ready: false } }
        }
        return { ok: true, value: { imageId: input.imageId, offset: 4, ready: false } }
      },
      writeConversationInput: async (input) => {
        if (input.type === 'release') {
          releasedInputIds.push(input.inputId)
          return {
            ok: true,
            value: { inputId: input.inputId, offset: 0, sealed: false, bytes: 0, chars: 0 },
          }
        }
        if (input.type === 'begin') {
          inputSeq += 1
          const current = inputSeq
          if (current === 1) {
            await new Promise<void>((resolve) => {
              releaseEpoch0InputBegin = resolve
            })
            return {
              ok: true,
              value: { inputId: epoch0InputId, offset: 0, sealed: false, bytes: 0, chars: 0 },
            }
          }
          return {
            ok: true,
            value: { inputId: epoch1InputId, offset: 0, sealed: false, bytes: 0, chars: 0 },
          }
        }
        return {
          ok: true,
          value: { inputId: input.inputId, offset: 4, sealed: false, bytes: 4, chars: 4 },
        }
      },
      releaseConversationInputs: async () => {
        releaseAllInputsCalls += 1
        return { ok: true, value: { ready: true } }
      },
    })

    const f1Executor = new RemoteRpcExecutor(f1Utility)
    const f1Quota = createRemoteConnectionQuotaState(UUID_OWNER)

    const pEpoch0Img = f1Executor.execute(
      'conversation.image.write.request',
      {
        input: {
          type: 'begin',
          sessionId: UUID_SESSION,
          clientImageId: '77777777-7777-4777-8777-000000000001',
          name: 'old.png',
        },
      },
      f1Quota,
    )
    const pEpoch0Input = f1Executor.execute(
      'conversation.input.request',
      {
        input: {
          type: 'begin',
          sessionId: UUID_SESSION,
          clientMessageId: '88888888-8888-4888-8888-000000000001',
        },
      },
      f1Quota,
    )
    await vi.waitFor(() =>
      expect(releaseEpoch0ImgBegin !== undefined && releaseEpoch0InputBegin !== undefined).toBe(
        true,
      ),
    )

    resetRemoteConnectionWorkspaceQuota(f1Quota)
    await f1Executor.releaseWorkspaceLeases(UUID_OWNER, { disconnect: false })
    expect(releaseAllInputsCalls).toBe(1)

    const epoch1ClientImgId = '77777777-7777-4777-8777-000000000002'
    const epoch1ImgRes = await f1Executor.execute(
      'conversation.image.write.request',
      {
        input: {
          type: 'begin',
          sessionId: UUID_SESSION,
          clientImageId: epoch1ClientImgId,
          name: 'new.png',
        },
      },
      f1Quota,
    )
    const epoch1InputRes = await f1Executor.execute(
      'conversation.input.request',
      {
        input: {
          type: 'begin',
          sessionId: UUID_SESSION,
          clientMessageId: '88888888-8888-4888-8888-000000000002',
        },
      },
      f1Quota,
    )
    expect(epoch1ImgRes.ok).toBe(true)
    expect(epoch1InputRes.ok).toBe(true)

    releaseEpoch0ImgBegin?.()
    releaseEpoch0InputBegin?.()
    await Promise.all([pEpoch0Img, pEpoch0Input])
    await vi.waitFor(() => {
      expect(releasedImageIds).toEqual([epoch0ImgId])
      expect(releasedInputIds).toEqual([epoch0InputId])
    })
    expect(releaseAllInputsCalls).toBe(1)
    expect(f1Quota.activeClientImages.get(epoch1ClientImgId)?.serverImageId).toBe(epoch1ImgId)
    expect(f1Quota.activeBodyInputs.has(epoch1InputId)).toBe(true)

    // 2. Findings 2, 3, and 4a on RemoteHostService
    const shared = Buffer.alloc(32, 0x44)
    const transcript = createHash('sha256').update('review-f2-f3-f4a').digest()
    const hostKeys = deriveSessionKeys(shared, transcript)
    const sentMessages: RemoteEncryptedAppMessage[] = []
    let releaseDeactivate1: (() => void) | undefined
    let releaseImageRead0: (() => void) | undefined
    let releaseSlowRpcGate: (() => void) | undefined
    let deactivateReleaseCalls = 0
    let terminalController = 'local'
    let claimedCount = 0
    const imageReadOffsets: number[] = []
    const mergedInterestsHistory: string[][] = []

    const hostDir = await makeTempDir()
    const hostUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseRemoteTerminalControl: async () => {
        deactivateReleaseCalls += 1
        if (deactivateReleaseCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseDeactivate1 = resolve
          })
        }
        terminalController = 'local'
        return { ok: true, value: { released: 1 } }
      },
      claimTerminalControl: async (_input, ownerKey) => {
        claimedCount += 1
        terminalController = ownerKey ?? 'remote'
        return {
          ok: true,
          value: {
            claimed: true,
            terminal: {
              id: '99999999-9999-4999-8999-999999999999',
              projectId: UUID_SESSION,
              index: 1,
              title: 'Shell',
              cwd: '.',
              shell: 'zsh',
              cols: 80,
              rows: 24,
              state: 'running',
              hasActiveChild: false,
              childCount: 0,
              exitCode: null,
              seq: 1,
              inputEpoch: 1,
              inputModes: { bracketedPaste: false, applicationCursor: false },
              controlRole: 'controller',
            },
          },
        }
      },
      writeConversationImage: async () => ({
        ok: true,
        value: { imageId: epoch1ImgId, offset: 0, ready: false },
      }),
      readConversationImage: async (input) => {
        imageReadOffsets.push(input.offset)
        if (input.offset === 0) {
          await new Promise<void>((resolve) => {
            releaseImageRead0 = resolve
          })
        }
        return {
          ok: true,
          value: {
            imageId: input.imageId,
            mediaType: 'image/png',
            offset: input.offset,
            nextOffset: input.offset + 64,
            totalBytes: 256,
            hasMore: input.offset + 64 < 256,
            data: Buffer.alloc(64, 0xaa).toString('base64'),
          },
        }
      },
      getProjectCatalog: async () => {
        await new Promise<void>((resolve) => {
          const prev = releaseSlowRpcGate
          releaseSlowRpcGate = () => {
            prev?.()
            resolve()
          }
        })
        return { ok: true, value: { projects: [], recentDirectoryPath: undefined } }
      },
    })

    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (t) => Buffer.from(t, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      },
      powerSave: { start: () => 1, stop: () => undefined },
      onRemoteInterestsChanged: async (ids) => {
        mergedInterestsHistory.push(ids)
        return { ok: true, value: { ready: true } }
      },
    })
    try {
      hostService.setTerminalAccess('interactive')
      const peerId = 'peer-review-f2-f3-f4a'
      const fakeChannel = new RemoteAeadChannel('host', hostKeys)
      const clientChannel = new RemoteAeadChannel('client', hostKeys)
      const clientReassembler = new RemoteMessageReassembler()
      const fakePeer = {
        peerId,
        clientId: 'b'.repeat(32),
        connOwnerKey: UUID_OWNER,
        channel: fakeChannel,
        frameWriter: new RemotePeerFrameWriter({
          channel: fakeChannel,
          peerIdBytes: peerId.length,
          getBufferedBytes: () => 0,
          isOpen: () => true,
          sendFrame: (frame) => {
            const dec = clientChannel.decryptFrame(frame)
            const logical = clientReassembler.admit(dec)
            if (logical) {
              sentMessages.push(
                remoteEncryptedAppMessageSchema.parse(
                  JSON.parse(Buffer.from(logical).toString('utf8')),
                ),
              )
            }
            return true
          },
          onProtocolFailure: () => undefined,
        }),
        reassembler: new RemoteMessageReassembler(),
        quota: createRemoteConnectionQuotaState(UUID_OWNER),
        coalescer: new RemotePatchCoalescer({
          getBufferedBytes: () => 0,
          onEmitMessage: () => true,
        }),
        interestedSessionIds: new Set<string>([UUID_SESSION]),
        activeImagePrefetches: new Set<string>(),
        workspaceEpoch: 0,
        confirmed: true,
        inFlightRpcs: 0,
      }
      Reflect.set(hostService, 'hostWs', { readyState: WebSocket.OPEN })
      const rawPeers: unknown = Reflect.get(hostService, 'peers')
      if (!(rawPeers instanceof Map)) throw new Error('expected peers map')
      rawPeers.set(peerId, fakePeer)
      const rawHandleRpc: unknown = Reflect.get(hostService, 'handleEncryptedRpcRequest')
      if (typeof rawHandleRpc !== 'function') throw new Error('expected handleEncryptedRpcRequest')
      const invokeRpc = (
        requestId: string,
        method: string,
        payload: Record<string, unknown>,
      ): Promise<void> =>
        Promise.resolve(
          Reflect.apply(rawHandleRpc, hostService, [fakePeer, requestId, method, payload]),
        )

      // 2a. Finding 2: deactivate #1 (blocked) -> queued #2 lease RPCs -> deactivate #3 -> release #1
      const reqInt2 = reqUuid(2)
      const reqClaim2 = reqUuid(3)
      const reqImg2 = reqUuid(4)
      const pDeact1 = invokeRpc(reqUuid(1), 'workspace.deactivate.request', {})
      await vi.waitFor(() => expect(releaseDeactivate1).toBeDefined())
      const pInterests2 = invokeRpc(reqInt2, 'conversation.interests.request', {
        input: { sessionIds: [UUID_SESSION] },
      })
      const pClaim2 = invokeRpc(reqClaim2, 'terminal.claim-control.request', {
        input: { terminalId: '99999999-9999-4999-8999-999999999999' },
      })
      const pImg2 = invokeRpc(reqImg2, 'conversation.image.write.request', {
        input: {
          type: 'begin',
          sessionId: UUID_SESSION,
          clientImageId: '99999999-9999-4999-8999-000000000002',
          name: 'stale.png',
        },
      })
      const pDeact3 = invokeRpc(reqUuid(5), 'workspace.deactivate.request', {})

      releaseDeactivate1?.()
      await Promise.all([pDeact1, pInterests2, pClaim2, pImg2, pDeact3])

      expect(fakePeer.interestedSessionIds.size).toBe(0)
      expect(mergedInterestsHistory.at(-1)).toEqual([])
      expect(claimedCount).toBe(0)
      expect(terminalController).toBe('local')
      expect(fakePeer.quota.activeClientImages.size).toBe(0)
      for (const reqId of [reqInt2, reqClaim2, reqImg2]) {
        expect(
          sentMessages.find((m) => m.kind === 'rpc.response' && m.requestId === reqId),
        ).toMatchObject({
          kind: 'rpc.response',
          requestId: reqId,
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE' },
        })
      }

      // 2b. Finding 3: In-flight original image read(offset: 0, hasMore: true) overlapping deactivate does NOT trigger prefetch
      sentMessages.length = 0
      const pImgRead0 = invokeRpc(reqUuid(10), 'conversation.image.read.request', {
        input: {
          sessionId: UUID_SESSION,
          imageId: epoch0ImgId,
          offset: 0,
          variant: 'original',
        },
      })
      await vi.waitFor(() => expect(releaseImageRead0).toBeDefined())
      await invokeRpc(reqUuid(11), 'workspace.deactivate.request', {})
      releaseImageRead0?.()
      await pImgRead0
      await new Promise((r) => setTimeout(r, 30))
      expect(imageReadOffsets).toEqual([0])
      expect(sentMessages.some((m) => m.kind === 'push.image_prefetch_chunk')).toBe(false)

      // 2c. Finding 4a: With 32 slow RPCs in flight, 33rd normal RPC is rejected while workspace.deactivate.request is admitted
      sentMessages.length = 0
      const slowRpcs: Promise<void>[] = []
      for (let i = 0; i < 32; i += 1) {
        slowRpcs.push(invokeRpc(reqUuid(100 + i), 'project-catalog.get.request', {}))
      }
      expect(fakePeer.inFlightRpcs).toBe(32)
      const reqOverflow33 = reqUuid(200)
      const reqDeactUnderCap = reqUuid(201)
      await invokeRpc(reqOverflow33, 'project-catalog.get.request', {})
      expect(
        sentMessages.find((m) => m.kind === 'rpc.response' && m.requestId === reqOverflow33),
      ).toMatchObject({
        kind: 'rpc.response',
        requestId: reqOverflow33,
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE' },
      })
      const releasesBefore = deactivateReleaseCalls
      await invokeRpc(reqDeactUnderCap, 'workspace.deactivate.request', {})
      expect(deactivateReleaseCalls).toBe(releasesBefore + 1)
      expect(
        sentMessages.find((m) => m.kind === 'rpc.response' && m.requestId === reqDeactUnderCap),
      ).toMatchObject({
        kind: 'rpc.response',
        requestId: reqDeactUnderCap,
        ok: true,
        value: { ready: true },
      })
      releaseSlowRpcGate?.()
      await Promise.all(slowRpcs)
    } finally {
      hostService.dispose()
    }
  })

  it('Stage 1 Review Finding 1: ensureHostRelayReady waits for Host WS registration even when client peers in transportStatuses are connected', async () => {
    const dir = await makeTempDir()
    const fakeSecrets: SecretStorageAdapter = {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    }
    const utility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: () => () => undefined,
    })
    const service = new RemoteHostService({
      userDataDir: dir,
      utilityClient: utility,
      secretStorage: fakeSecrets,
      powerSave: { start: () => 1, stop: () => undefined },
    })
    try {
      service.store.setRelayConfig('ws://127.0.0.1:8787/v1', undefined)
      service.store.upsertAddedHost({
        hostId: 'a'.repeat(32),
        name: 'ClientPeer',
        platform: 'darwin',
        ed25519PublicKey: 'A'.repeat(43),
        x25519PublicKey: 'B'.repeat(43),
        pairedAt: '2026-12-26T00:00:00.000Z',
      })
      // Client peer is connected so status.relayConnected is true, while Host WS is NOT registered
      service.setTransportStatus({
        hostId: 'a'.repeat(32),
        connectionState: 'connected',
        latencyMs: 5,
        configRevision: service.getConfigRevision(),
      })
      expect(service.getStatus().relayConnected).toBe(true)

      Reflect.set(service, 'connectHostRelay', () => undefined)
      const ensureReady: unknown = Reflect.get(service, 'ensureHostRelayReady')
      if (typeof ensureReady !== 'function') throw new Error('expected ensureHostRelayReady')
      let resolved: boolean | undefined
      const readyPromise = Promise.resolve(Reflect.apply(ensureReady, service, [200])).then(
        (v: unknown) => {
          resolved = Boolean(v)
          return resolved
        },
      )

      // Triggering another client transport update while hostWs is unregistered must NOT resolve readyPromise
      service.setTransportStatus({
        hostId: 'a'.repeat(32),
        connectionState: 'connected',
        latencyMs: 12,
        configRevision: service.getConfigRevision(),
      })
      await new Promise((r) => setTimeout(r, 30))
      expect(resolved).toBeUndefined()

      // Once Host WS is actually OPEN and relayConnected=true, emitStatus resolves readyPromise true
      Reflect.set(service, 'hostWs', { readyState: WebSocket.OPEN })
      Reflect.set(service, 'relayConnected', true)
      const emitStatus: unknown = Reflect.get(service, 'emitStatus')
      if (typeof emitStatus === 'function') Reflect.apply(emitStatus, service, [])
      expect(await readyPromise).toBe(true)
    } finally {
      service.dispose()
    }
  })

  it('redacts copiedEnvFiles and skippedEnvSymlinks filenames from remote worktree RPC responses', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const worktreeId = '33333333-3333-4333-8333-333333333333'
    const now = '2026-12-26T00:00:00.000Z'
    const fakeChange = {
      kind: 'change' as const,
      revision: 1,
      session: {
        id: sessionId,
        projectId,
        title: 'Remote WT',
        titleSource: 'user' as const,
        status: 'idle' as const,
        activity: { state: 'idle' as const },
        hasUnread: false,
        settings: {
          lead: { agentId: 'codex' as const, model: null, effort: null },
          roles: [{ ...defaultBuiltInAdvisorRole('claude'), definitionRevision: 1 }],
        },
        settingsRevision: 1,
        worktree: {
          id: worktreeId,
          branchName: 'feat/remote-wt',
          baseRef: 'dev',
          canonicalPath: '/tmp/wt',
          status: 'active' as const,
        },
        createdAt: now,
        updatedAt: now,
      },
      copiedEnvFiles: ['.env.local', '.env.prod.local'],
      skippedEnvSymlinks: ['.env.symlink.local'],
    }
    const fakeMutation = {
      change: fakeChange,
      copiedEnvFiles: ['.env.local', '.env.prod.local'],
      skippedEnvSymlinks: ['.env.symlink.local'],
    }
    const fakeUtility = stubUtilityClient({
      createSession: async () => ({ ok: true, value: fakeChange }),
      bindSessionWorktree: async () => ({ ok: true, value: fakeMutation }),
      recreateSessionWorktree: async () => ({ ok: true, value: fakeMutation }),
    })
    const executor = new RemoteRpcExecutor(fakeUtility)
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    const createRes = await executor.execute(
      'session.create.request',
      {
        input: {
          projectId,
          sessionId,
          useProjectDefaults: true,
        },
      },
      quota,
    )
    expect(createRes.ok).toBe(true)
    expect(JSON.stringify(createRes)).not.toContain('.env.local')
    expect(JSON.stringify(createRes)).not.toContain('.env.symlink.local')

    const bindRes = await executor.execute(
      'session-worktree.bind.request',
      { input: { sessionId, target: { mode: 'new', baseRef: 'dev' } } },
      quota,
    )
    expect(bindRes.ok).toBe(true)
    expect(JSON.stringify(bindRes)).not.toContain('.env.local')
    expect(JSON.stringify(bindRes)).not.toContain('.env.symlink.local')

    const recreateRes = await executor.execute(
      'session-worktree.recreate.request',
      { input: { sessionId } },
      quota,
    )
    expect(recreateRes.ok).toBe(true)
    expect(JSON.stringify(recreateRes)).not.toContain('.env.local')
    expect(JSON.stringify(recreateRes)).not.toContain('.env.symlink.local')

    // Also verify push.session_catalog broadcast strips copiedEnvFiles / skippedEnvSymlinks
    let emitCatalog:
      | ((event: { kind: 'session-change'; change: typeof fakeChange }) => void)
      | undefined
    const pushDir = await makeTempDir()
    const pushUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: (listener) => {
        emitCatalog = listener
        return () => undefined
      },
    })
    const pushService = new RemoteHostService({
      userDataDir: pushDir,
      utilityClient: pushUtility,
      secretStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (t) => Buffer.from(t, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      },
      powerSave: { start: () => 1, stop: () => undefined },
    })
    try {
      const sentPush: RemoteEncryptedAppMessage[] = []
      const keys = deriveSessionKeys(Buffer.alloc(32, 0x33), Buffer.from('catalog-env-redact'))
      const hChan = new RemoteAeadChannel('host', keys)
      const cChan = new RemoteAeadChannel('client', keys)
      const cReasm = new RemoteMessageReassembler()
      Reflect.set(pushService, 'hostWs', { readyState: WebSocket.OPEN })
      const peersMap: unknown = Reflect.get(pushService, 'peers')
      if (!(peersMap instanceof Map)) throw new Error('expected peers map')
      peersMap.set('peer-cat-redact', {
        peerId: 'peer-cat-redact',
        clientId: 'c'.repeat(32),
        connOwnerKey: UUID_OWNER,
        channel: hChan,
        frameWriter: new RemotePeerFrameWriter({
          channel: hChan,
          peerIdBytes: 'peer-cat-redact'.length,
          getBufferedBytes: () => 0,
          isOpen: () => true,
          sendFrame: (frame) => {
            const dec = cChan.decryptFrame(frame)
            const logical = cReasm.admit(dec)
            if (logical) {
              sentPush.push(
                remoteEncryptedAppMessageSchema.parse(
                  JSON.parse(Buffer.from(logical).toString('utf8')),
                ),
              )
            }
            return true
          },
          onProtocolFailure: () => undefined,
        }),
        reassembler: new RemoteMessageReassembler(),
        quota: createRemoteConnectionQuotaState(UUID_OWNER),
        coalescer: new RemotePatchCoalescer({
          getBufferedBytes: () => 0,
          onEmitMessage: () => true,
        }),
        interestedSessionIds: new Set<string>(),
        activeImagePrefetches: new Set<string>(),
        workspaceEpoch: 0,
        confirmed: true,
        inFlightRpcs: 0,
      })
      emitCatalog?.({ kind: 'session-change', change: fakeChange })
      expect(sentPush).toHaveLength(1)
      expect(sentPush[0]?.kind).toBe('push.session_catalog')
      expect(JSON.stringify(sentPush[0])).not.toContain('.env.local')
      expect(JSON.stringify(sentPush[0])).not.toContain('.env.symlink.local')
    } finally {
      pushService.dispose()
    }
  })

  it('routes all 7 remote Code Lens / Code Trail RPCs with strict sensitive-path isolation and caller keys', async () => {
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const trailId = '33333333-3333-4333-8333-333333333333'
    const stepId = '44444444-4444-4444-8444-444444444444'
    const scopeKey = 'baseline:55555555-5555-4555-8555-555555555555'
    const hash = 'a'.repeat(64)
    const now = '2026-12-27T12:00:00.000Z'

    const listDirCalls: Array<{ input: unknown; remoteRestricted?: boolean | undefined }> = []
    const symbolCalls: Array<{
      input: unknown
      remoteRestricted?: boolean | undefined
      callerKey?: string | undefined
    }> = []
    const rejectCalls: Array<{ input: unknown; remoteRestricted?: boolean | undefined }> = []
    let trailUsesSensitiveStep = false

    const fakeUtility = stubUtilityClient({
      listProjectDirectory: async (input, remoteRestricted) => {
        listDirCalls.push({ input, remoteRestricted })
        return {
          ok: true,
          value: {
            sessionId,
            scopeRootLabel: 'repo',
            relativePath: input.relativePath ?? '',
            entries: [{ name: 'src', relativePath: 'src', kind: 'directory', ignored: false }],
            nextCursor: null,
            truncated: false,
          },
        }
      },
      readCodeTrail: async () => ({
        ok: true,
        value: {
          trail: {
            trailId,
            segmentOrdinal: 0,
            title: 'Walkthrough',
            mode: 'explore',
            scope: 'session',
            createdAt: now,
            steps: [
              {
                stepId,
                title: 'Inspect handler',
                body: 'Detailed explanation',
                filePath: trailUsesSensitiveStep ? '.env.local' : 'src/app.ts',
                startLine: 1,
                endLine: 5,
                viewMode: 'file',
                contentHash: hash,
              },
            ],
          },
          threads: [
            {
              commentId: '66666666-6666-4666-8666-666666666666',
              sentWithMessageId: '77777777-7777-4777-8777-777777777777',
              filePath: 'src/app.ts',
              startLine: 1,
              endLine: 2,
              contentHash: hash,
              questionBody: 'Safe question',
              createdAt: now,
            },
            {
              commentId: '88888888-8888-4888-8888-888888888888',
              sentWithMessageId: '99999999-9999-4999-8999-999999999999',
              filePath: '.env.local',
              startLine: 1,
              endLine: 1,
              contentHash: hash,
              questionBody: 'Sensitive thread',
              createdAt: now,
            },
          ],
          hasOlder: false,
        },
      }),
      listCodeReviewDecisions: async (_input, remoteRestricted) => ({
        ok: true,
        value: {
          sessionId,
          scopeKey,
          decisions: [
            {
              sessionId,
              scopeKey,
              filePath: 'src/app.ts',
              hunkKey: 'h1',
              decision: 'accepted',
              baseHash: hash,
              modifiedHash: hash,
              updatedAt: now,
            },
            ...(remoteRestricted
              ? []
              : [
                  {
                    sessionId,
                    scopeKey,
                    filePath: '.env.production',
                    hunkKey: 'h2',
                    decision: 'accepted' as const,
                    baseHash: hash,
                    modifiedHash: hash,
                    updatedAt: now,
                  },
                ]),
          ],
        },
      }),
      setCodeReviewDecision: async (input) => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: input.scopeKey,
          filePath: input.filePath,
          decisions: [],
        },
      }),
      clearCodeReviewDecisions: async (input, remoteRestricted) => ({
        ok: true,
        value: { clearedCount: remoteRestricted && !input.filePath ? 1 : 1 },
      }),
      rejectWorkspaceHunk: async (input, remoteRestricted) => {
        rejectCalls.push({ input, remoteRestricted })
        return {
          ok: true,
          value: {
            status: 'applied',
            path: input.path,
            newLiveSha256: hash,
            discardedCommentIds: [],
            reanchoredCommentCount: 0,
          },
        }
      },
      queryCodeLocations: async (input, owner) => {
        symbolCalls.push({
          input,
          remoteRestricted: owner?.remoteRestricted,
          callerKey: owner?.ownerKey,
        })
        return {
          ok: true,
          value: {
            targets: [],
            truncated: false,
          },
        }
      },
    })

    const executor = new RemoteRpcExecutor(fakeUtility)
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    // 1. project-directory.list forwards remoteRestricted=true and rejects sensitive relativePath
    const dirOk = await executor.execute(
      'project-directory.list.request',
      { input: { sessionId, relativePath: '' } },
      quota,
    )
    expect(dirOk.ok).toBe(true)
    expect(listDirCalls[0]?.remoteRestricted).toBe(true)
    const dirBlocked = await executor.execute(
      'project-directory.list.request',
      { input: { sessionId, relativePath: '.ssh' } },
      quota,
    )
    expect(dirBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // 2. code-trail.read filters sensitive threads and blocks entire trail if any step targets sensitive path
    const trailOk = await executor.execute(
      'code-trail.read.request',
      { input: { sessionId, trailId } },
      quota,
    )
    expect(trailOk.ok).toBe(true)
    if (!trailOk.ok) throw new Error('expected code-trail.read.request to succeed')
    expect(trailOk.value).toMatchObject({
      threads: [{ filePath: 'src/app.ts' }],
    })
    trailUsesSensitiveStep = true
    const trailBlocked = await executor.execute(
      'code-trail.read.request',
      { input: { sessionId, trailId } },
      quota,
    )
    expect(trailBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // 3. code-review-decisions list filters sensitive paths; set/clear reject sensitive filePath
    const listDec = await executor.execute(
      'code-review-decisions.list.request',
      { input: { sessionId, scopeKey } },
      quota,
    )
    expect(listDec.ok).toBe(true)
    if (!listDec.ok) throw new Error('expected code-review-decisions.list.request to succeed')
    expect(listDec.value).toMatchObject({
      decisions: [{ filePath: 'src/app.ts' }],
    })
    const setBlocked = await executor.execute(
      'code-review-decisions.set.request',
      {
        input: {
          sessionId,
          scopeKey,
          filePath: '.env.local',
          hunkKeys: ['h1'],
          decision: 'accepted',
          baseHash: hash,
          modifiedHash: hash,
        },
      },
      quota,
    )
    expect(setBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    const clearBlocked = await executor.execute(
      'code-review-decisions.clear.request',
      { input: { sessionId, scopeKey, filePath: '.env.local' } },
      quota,
    )
    expect(clearBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    const clearMissingPath = await executor.execute(
      'code-review-decisions.clear.request',
      { input: { sessionId, scopeKey } },
      quota,
    )
    expect(clearMissingPath).toMatchObject({ ok: true, value: { clearedCount: 1 } })

    // 3b. ConversationPage wire sanitizer strips sensitive codeTrail on runs, header.latestRun, and activities.run
    const sensitiveTrail = {
      trailId,
      segmentOrdinal: 0,
      title: 'Secret trail',
      mode: 'explain',
      scope: 'project',
      steps: [
        {
          stepId,
          title: 'Leak',
          filePath: '.env.local',
          startLine: 1,
          endLine: 2,
          viewMode: 'file',
        },
      ],
    }
    const safeTrail = {
      trailId,
      segmentOrdinal: 0,
      title: 'Safe trail',
      mode: 'explain',
      scope: 'project',
      steps: [
        {
          stepId,
          title: 'Safe',
          filePath: 'src/app.ts',
          startLine: 1,
          endLine: 2,
          viewMode: 'file',
        },
      ],
    }
    const messagesPage = {
      scope: 'messages',
      header: { latestRun: { id: 'r1', codeTrail: sensitiveTrail } },
      runs: [{ id: 'r2', codeTrail: safeTrail }],
      messages: [],
    }
    const sanitizedMessagesPage = sanitizeRemoteRpcValueForRemoteWire(
      'conversation.get.request',
      messagesPage,
    )
    expect(sanitizedMessagesPage).toEqual({
      scope: 'messages',
      header: { latestRun: { id: 'r1' } },
      runs: [{ id: 'r2', codeTrail: safeTrail }],
      messages: [],
    })
    expect(messagesPage.header.latestRun.codeTrail).toEqual(sensitiveTrail)

    const activitiesPage = {
      scope: 'activities',
      run: { id: 'r3', codeTrail: sensitiveTrail },
      activities: [],
    }
    const sanitizedActivitiesPage = sanitizeRemoteRpcValueForRemoteWire(
      'conversation.get.request',
      activitiesPage,
    )
    expect(sanitizedActivitiesPage).toEqual({
      scope: 'activities',
      run: { id: 'r3' },
      activities: [],
    })
    expect(activitiesPage.run.codeTrail).toEqual(sensitiveTrail)

    // 4. workspace-hunk.reject passes remoteRestricted=true and rejects sensitive path
    const rejectOk = await executor.execute(
      'workspace-hunk.reject.request',
      {
        input: {
          sessionId,
          scope: 'session',
          scopeKey,
          path: 'src/app.ts',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 1,
          modStartLine: 1,
          modLineCount: 1,
          expectedBeforeSha256: hash,
          expectedLiveSha256: hash,
        },
      },
      quota,
    )
    expect(rejectOk.ok).toBe(true)
    expect(rejectCalls[0]?.remoteRestricted).toBe(true)
    const rejectBlocked = await executor.execute(
      'workspace-hunk.reject.request',
      {
        input: {
          sessionId,
          scope: 'session',
          scopeKey,
          path: '.env.local',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 1,
          modStartLine: 1,
          modLineCount: 1,
          expectedBeforeSha256: hash,
          expectedLiveSha256: hash,
        },
      },
      quota,
    )
    expect(rejectBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // 5. code-intelligence.query-locations passes remoteRestricted=true & ownerKey and rejects sensitive relativePath
    const symOk = await executor.execute(
      'code-intelligence.query-locations',
      {
        input: {
          sessionId,
          leaseId: 'lease-1',
          operationId: 'op-1',
          kind: 'definition',
          relativePath: 'src/app.ts',
          contentHash: hash,
          sourceKind: 'file',
          position: { line: 0, character: 0 },
        },
      },
      quota,
    )
    expect(symOk.ok).toBe(true)
    expect(symbolCalls[0]).toMatchObject({
      remoteRestricted: true,
      callerKey: `remote:${UUID_OWNER}`,
    })
    const symBlocked = await executor.execute(
      'code-intelligence.query-locations',
      {
        input: {
          sessionId,
          leaseId: 'lease-1',
          operationId: 'op-2',
          kind: 'definition',
          relativePath: '.env.local',
          contentHash: hash,
          sourceKind: 'file',
          position: { line: 0, character: 0 },
        },
      },
      quota,
    )
    expect(symBlocked.ok).toBe(false)
  })

  it('routes v5 step-range diff, change steps, line origins (with remoteRestricted=true), and worktree fork over Remote Control (R18, R19)', async () => {
    const sessionId = crypto.randomUUID()
    const fromCp = crypto.randomUUID()
    const toCp = crypto.randomUUID()
    const msgId = crypto.randomUUID()
    const lineOriginCalls: Array<{ path: string; remoteRestricted: boolean | undefined }> = []
    const diffCalls: unknown[] = []
    const forkCalls: unknown[] = []
    const worktreeFork = {
      available: true as const,
      unavailableReason: null,
      checkpointId: toCp,
      activeWorktreeCount: 1,
    }

    const executor = new RemoteRpcExecutor(
      stubUtilityClient({
        listSessionChangeSteps: async (input) => ({
          ok: true,
          value: { sessionId: input.sessionId, steps: [], nextCursor: null },
        }),
        readSessionLineOrigins: async (input, remoteRestricted) => {
          lineOriginCalls.push({ path: input.path, remoteRestricted })
          return {
            ok: true,
            value: {
              sessionId: input.sessionId,
              path: input.path,
              contentHash: null,
              lineCount: 0,
              completeness: 'complete',
              unavailableReason: null,
              unavailableReasonCode: null,
              inspectedSteps: 0,
              blocks: [],
            },
          }
        },
        readSessionDiff: async (input) => {
          diffCalls.push(input)
          return {
            ok: true,
            value: {
              sessionId: input.sessionId,
              baselineCheckpointId: fromCp,
              headCheckpointId: toCp,
              fromCheckpointId: fromCp,
              toCheckpointId: toCp,
              target: 'checkpoint_range',
              fileCount: 0,
              additions: 0,
              deletions: 0,
              files: [],
              nextPath: null,
              unavailableReason: null,
            },
          }
        },
        forkSession: async (input) => {
          forkCalls.push(input)
          if (input.action === 'prepare') {
            return {
              ok: true,
              value: {
                kind: 'prepared',
                prepared: {
                  sourceSessionId: sessionId,
                  messageId: msgId,
                  messageRevision: 1,
                  settingsRevision: 1,
                  sourceRevision: 'rev',
                  sequence: 2,
                  preview: 'Fork preview',
                  settings: {
                    lead: { agentId: 'codex', model: null, effort: null },
                    roles: [],
                  },
                  worktreeFork,
                },
              },
            }
          }
          return { ok: false, error: { code: 'CONFLICT', message: 'create-seen' } }
        },
      }),
    )
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    // 1. session-change-steps.list.request succeeds over Remote Control.
    const stepsRes = await executor.execute(
      'session-change-steps.list.request',
      { input: { sessionId } },
      quota,
    )
    expect(stepsRes).toMatchObject({ ok: true, value: { sessionId, steps: [], nextCursor: null } })

    // 2. workspace-changes.read-line-origins.request passes remoteRestricted=true & rejects sensitive path.
    const originsOk = await executor.execute(
      'workspace-changes.read-line-origins.request',
      { input: { sessionId, path: 'src/app.ts', target: 'working_tree' } },
      quota,
    )
    expect(originsOk.ok).toBe(true)
    expect(lineOriginCalls).toEqual([{ path: 'src/app.ts', remoteRestricted: true }])
    const originsBlocked = await executor.execute(
      'workspace-changes.read-line-origins.request',
      { input: { sessionId, path: '.env.local', target: 'working_tree' } },
      quota,
    )
    expect(originsBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // 3. session-diff.read.request allows checkpoint_range over Remote Control.
    const rangeRes = await executor.execute(
      'session-diff.read.request',
      {
        input: {
          sessionId,
          target: 'checkpoint_range',
          fromCheckpointId: fromCp,
          toCheckpointId: toCp,
        },
      },
      quota,
    )
    expect(rangeRes.ok).toBe(true)
    expect(diffCalls).toHaveLength(1)

    // 4. session.fork.request preserves worktreeFork on prepare and forwards workspaceMode=worktree on create.
    const prepRes = await executor.execute(
      'session.fork.request',
      { input: { action: 'prepare', sourceSessionId: sessionId, messageId: msgId } },
      quota,
    )
    expect(prepRes).toMatchObject({
      ok: true,
      value: { kind: 'prepared', prepared: { worktreeFork } },
    })
    const createRes = await executor.execute(
      'session.fork.request',
      {
        input: {
          action: 'create',
          operationId: crypto.randomUUID(),
          sourceSessionId: sessionId,
          messageId: msgId,
          messageRevision: 1,
          settingsRevision: 1,
          sourceRevision: 'rev',
          confirmedFullAccessAgents: [],
          workspaceMode: 'worktree',
        },
      },
      quota,
    )
    expect(createRes).toMatchObject({ ok: false, error: { message: 'create-seen' } })
    expect(forkCalls.at(-1)).toMatchObject({ action: 'create', workspaceMode: 'worktree' })
  })

  it('forwards Remote Skill proposal read/resolve, preserves skillChangeProposals on wire, and keeps local-only imports blocked (R06, R09)', async () => {
    const sessionId = crypto.randomUUID()
    const proposalId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const now = new Date().toISOString()
    const readCalls: Array<{
      sessionId: string
      proposalId: string
      remoteRestricted: boolean | undefined
    }> = []
    const resolveCalls: Array<{
      sessionId: string
      proposalId: string
      decision: 'confirm' | 'decline'
      remoteRestricted: boolean | undefined
    }> = []
    const summary = {
      id: proposalId,
      sessionId,
      runId,
      scope: 'global' as const,
      projectId: null,
      name: 'remote-authored-skill',
      operation: 'create' as const,
      expectedHash: null,
      proposedHash: 'a'.repeat(64),
      status: 'pending' as const,
      failureReason: null,
      createdAt: now,
      expiresAt: now,
      resolvedAt: null,
    }
    const fakeUtility = stubUtilityClient({
      readSkillChangeProposal: async (input, remoteRestricted) => {
        readCalls.push({
          sessionId: input.sessionId,
          proposalId: input.proposalId,
          remoteRestricted,
        })
        return {
          ok: true,
          value: {
            proposal: summary,
            currentContent: null,
            proposedContent: '---\nname: remote-authored-skill\ndescription: Test\n---\nBody\n',
            findings: [],
            hasSupportingFiles: false,
          },
        }
      },
      resolveSkillChangeProposal: async (input, remoteRestricted) => {
        resolveCalls.push({
          sessionId: input.sessionId,
          proposalId: input.proposalId,
          decision: input.decision,
          remoteRestricted,
        })
        return {
          ok: true,
          value: {
            proposal: { ...summary, status: 'applied', resolvedAt: now },
          },
        }
      },
    })
    const executor = new RemoteRpcExecutor(fakeUtility)
    const quota = createRemoteConnectionQuotaState(UUID_OWNER)

    const readRes = await executor.execute(
      'universal-skill-proposal.read.request',
      { input: { sessionId, proposalId } },
      quota,
    )
    expect(readRes).toMatchObject({ ok: true, value: { proposal: { id: proposalId } } })
    expect(readCalls).toEqual([{ sessionId, proposalId, remoteRestricted: true }])

    const resolveRes = await executor.execute(
      'universal-skill-proposal.resolve.request',
      { input: { sessionId, proposalId, decision: 'confirm' } },
      quota,
    )
    expect(resolveRes).toMatchObject({ ok: true, value: { proposal: { status: 'applied' } } })
    expect(resolveCalls).toEqual([
      { sessionId, proposalId, decision: 'confirm', remoteRestricted: true },
    ])

    // Local-only import remains strictly forbidden remotely
    const importBlocked = await executor.execute(
      'universal-skill-import.inspect-remote.request',
      { input: { targetScope: 'global', url: 'https://example.com/skill' } },
      quota,
    )
    expect(importBlocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // Wire sanitizers preserve skillChangeProposals while still scrubbing sensitive codeTrail steps
    const sensitiveTrail = {
      trailId: crypto.randomUUID(),
      segmentOrdinal: 0,
      title: 'Leak check',
      mode: 'explore' as const,
      scope: 'session' as const,
      createdAt: now,
      steps: [
        {
          stepId: crypto.randomUUID(),
          title: 'Secret',
          body: 'Should be stripped',
          filePath: '.env.local',
          startLine: 1,
          endLine: 1,
          viewMode: 'file' as const,
          contentHash: 'b'.repeat(64),
        },
      ],
    }
    const sanitizedPage = sanitizeRemoteRpcValueForRemoteWire('conversation.get.request', {
      scope: 'messages',
      skillChangeProposals: [summary],
      runs: [{ id: runId, codeTrail: sensitiveTrail }],
    })
    expect(sanitizedPage).toEqual({
      scope: 'messages',
      skillChangeProposals: [summary],
      runs: [{ id: runId }],
    })

    const sanitizedPatch = sanitizeRemoteRpcValueForRemoteWire('conversation.send.request', {
      skillChangeProposals: [summary],
      runs: [{ id: runId, codeTrail: sensitiveTrail }],
    })
    expect(sanitizedPatch).toEqual({
      skillChangeProposals: [summary],
      runs: [{ id: runId }],
    })
  })
})
