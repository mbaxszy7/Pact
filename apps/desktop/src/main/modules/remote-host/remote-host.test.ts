import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConversationPatch, RemoteEncryptedAppMessage, RpcResult } from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  conversationPatchSchema,
  imageWriteStateSchema,
  providerUsageSnapshotSchema,
  REMOTE_PROTOCOL_VERSION,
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
import {
  computeSessionTranscriptHash,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  deriveSessionKeys,
  encodeAndEncryptLogicalMessage,
  generateDeviceIdentity,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signSessionClientHello,
} from '@pact/remote-relay/crypto'

import type { UtilityProcessClient } from '../../utility-process/client'

import { RemoteControlStore, type SecretStorageAdapter } from './remote-control-store'
import {
  hasCompactedPreStartBatchesUnrepresentableInRemoteV1,
  RemoteHostService,
  sanitizeConversationPatchForRemoteWire,
  sanitizeRemoteRpcValueForRemoteWire,
} from './remote-host-service'
import { RemotePatchCoalescer, RemoteWireFanoutSyncTracker } from './remote-patch-coalescer'
import { RemoteHostRoomRateLimiter, RemotePeerFrameWriter } from './remote-peer-frame-writer'
import { createRemoteConnectionQuotaState, RemoteRpcExecutor } from './remote-rpc-executor'

const UUID_SESSION = '11111111-1111-4111-8111-111111111111'
const UUID_MSG = '33333333-3333-4333-8333-333333333333'
const UUID_OWNER = '44444444-4444-4444-8444-444444444444'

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

describe.each(['provider-usage.get.request', 'provider-usage.refresh.request'])(
  'Remote v1 %s',
  (method) => {
    const snapshot = {
      provider: 'claude',
      revision: 3,
      status: 'partial',
      fiveHour: null,
      sevenDay: null,
      checkedAt: '2026-12-15T12:00:00.000Z',
      cooldownUntil: null,
      identityConfirmed: true,
    } satisfies ProviderUsageSnapshot
    const extraUsage = {
      enabled: true,
      usedMinor: 5310,
      limitMinor: null,
      usedPercent: null,
      currency: 'USD',
      decimalPlaces: 2,
    }
    const fiveHour = { usedPercent: 25, resetsAt: '2026-12-15T16:00:00.000Z' }
    const sevenDay = { usedPercent: 45, resetsAt: '2026-12-21T12:00:00.000Z' }
    const pools = [
      { id: 'all-models', label: 'All models', fiveHour, sevenDay },
      { id: 'fable', label: 'Fable', fiveHour: null, sevenDay: { ...sevenDay, usedPercent: 65 } },
    ]

    it.each([
      { status: 'ready', fiveHour, sevenDay, pools },
      { status: 'partial', fiveHour: null, sevenDay: null, pools: pools.slice(1) },
    ] satisfies Partial<ProviderUsageSnapshot>[])(
      'preserves quota windows for a $status snapshot while stripping spend',
      (quota) => {
        const legacy = { ...snapshot, ...quota }
        const local = providerUsageSnapshotSchema.parse({ ...legacy, extraUsage })
        const remote = sanitizeRemoteRpcValueForRemoteWire(method, local)

        expect(remote).toStrictEqual(legacy)
        expect(local.extraUsage).toStrictEqual(extraUsage)
      },
    )

    it.each(['partial', 'stale'] as const)(
      'projects an Extra Usage-only %s snapshot as no plan limits',
      (status) => {
        const local = providerUsageSnapshotSchema.parse({ ...snapshot, status, extraUsage })

        expect(sanitizeRemoteRpcValueForRemoteWire(method, local)).toStrictEqual({
          ...snapshot,
          status: 'not_applicable',
          message: 'No plan limits',
        })
        expect(local).toMatchObject({ status, extraUsage })
      },
    )
  },
)

describe('sanitizeRemoteRpcValueForRemoteWire session-settings.get.request', () => {
  it('strips effectiveDefaultPermissionMode so older Remote Wire v1 strictObject clients stay compatible', () => {
    const local = {
      session: { id: 'session-1' },
      modelCatalogs: { claude: { status: 'available' }, codex: { status: 'available' } },
      effectiveDefaultPermissionMode: 'full',
    }
    const sanitized = sanitizeRemoteRpcValueForRemoteWire('session-settings.get.request', local)
    expect(sanitized).toStrictEqual({
      session: { id: 'session-1' },
      modelCatalogs: { claude: { status: 'available' }, codex: { status: 'available' } },
    })
    expect(local.effectiveDefaultPermissionMode).toBe('full')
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
      let reassembled: Buffer | undefined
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
      expect(reassembled?.equals(payload)).toBe(true)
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
          ws.addEventListener('message', (ev) => {
            const parsed = remoteRelayServerMessageSchema.safeParse(JSON.parse(String(ev.data)))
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
                  ws.send(
                    JSON.stringify({
                      type: 'relay.frame',
                      peerId: hostId,
                      payload: frame.toString('base64'),
                    }),
                  )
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
      { sessionId: UUID_SESSION, path: 'src/a.ts', side: 'before' },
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
    await executor.cleanupConnection(quota2.connOwnerKey)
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

  it('omits neutral outcomeKind=done on outbound wire pages and patches while preserving partial/blocked and local immutability', () => {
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

    // 1. Outbound push patch sanitization
    const patch: ConversationPatch = {
      version: 'conversation-patch-v1',
      observation: { incarnation: UUID_OWNER, sequence: 1 },
      sessionId: UUID_SESSION,
      session: {
        id: UUID_SESSION,
        title: 'Wire Compat',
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
    }
    const sanitizedPatch = sanitizeConversationPatchForRemoteWire(patch)
    expect(sanitizedPatch.delegations?.[0]?.outcomeKind).toBeUndefined()
    expect('outcomeKind' in (sanitizedPatch.delegations?.[0] ?? {})).toBe(false)
    expect(sanitizedPatch.delegations?.[1]?.outcomeKind).toBe('partial')
    expect(sanitizedPatch.terminalPreStartDelegations?.[0]?.outcomeKind).toBeUndefined()
    expect(sanitizedPatch.terminalPreStartDelegations?.[1]?.outcomeKind).toBe('blocked')
    // Local source objects are never mutated in place.
    expect(doneSummary.outcomeKind).toBe('done')

    // 2. Outbound conversation.get.request messages page sanitization (header + page + terminalPreStart)
    const messagesPage = {
      scope: 'messages',
      sessionId: UUID_SESSION,
      header: { delegations: [doneSummary, blockedSummary] },
      pageDelegations: [doneSummary, partialSummary],
      terminalPreStartDelegations: [doneSummary],
    }
    const sanitizedPage = sanitizeRemoteRpcValueForRemoteWire(
      'conversation.get.request',
      messagesPage,
    )
    expect(sanitizedPage).toMatchObject({
      header: { delegations: [{ id: doneSummary.id }, { outcomeKind: 'blocked' }] },
      pageDelegations: [{ id: doneSummary.id }, { outcomeKind: 'partial' }],
      terminalPreStartDelegations: [{ id: doneSummary.id }],
    })
    expect(JSON.stringify(sanitizedPage)).not.toContain('"outcomeKind":"done"')

    // 3. Outbound ConversationPatch-returning RPCs (e.g. conversation.send.request, delegation.respond.request)
    const sanitizedSend = sanitizeRemoteRpcValueForRemoteWire('conversation.send.request', patch)
    expect(sanitizedSend).toMatchObject({
      delegations: [{ id: doneSummary.id }, { outcomeKind: 'partial' }],
      terminalPreStartDelegations: [{ id: doneSummary.id }, { outcomeKind: 'blocked' }],
    })
    expect(JSON.stringify(sanitizedSend)).not.toContain('"outcomeKind":"done"')

    const sanitizedRespond = sanitizeRemoteRpcValueForRemoteWire(
      'delegation.respond.request',
      patch,
    )
    expect(sanitizedRespond).toMatchObject({
      delegations: [{ id: doneSummary.id }, { outcomeKind: 'partial' }],
      terminalPreStartDelegations: [{ id: doneSummary.id }, { outcomeKind: 'blocked' }],
    })
    expect(JSON.stringify(sanitizedRespond)).not.toContain('"outcomeKind":"done"')

    // 4. native-input.opened.request is included in REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST
    const sanitizedOpened = sanitizeRemoteRpcValueForRemoteWire(
      'native-input.opened.request',
      patch,
    )
    expect(sanitizedOpened).toMatchObject({
      delegations: [{ id: doneSummary.id }, { outcomeKind: 'partial' }],
      terminalPreStartDelegations: [{ id: doneSummary.id }, { outcomeKind: 'blocked' }],
    })
    expect(JSON.stringify(sanitizedOpened)).not.toContain('"outcomeKind":"done"')

    // 5. R4: Remote v1 fails closed whenever readPage set preStartDelegationsCompacted=true
    // (including multi-message pages), strips the flag if sanitized directly, and passes normal pages.
    const compactedMultiMessagePage = {
      scope: 'messages',
      sessionId: UUID_SESSION,
      messages: [
        { kind: 'complete', message: { id: crypto.randomUUID(), role: 'user' } },
        { kind: 'complete', message: { id: crypto.randomUUID(), role: 'assistant' } },
      ],
      terminalPreStartDelegations: [],
      preStartDelegationsCompacted: true as const,
      fanoutBatches: [
        {
          batchId: crypto.randomUUID(),
          parentRunId: crypto.randomUUID(),
          rootUserMessageId: crypto.randomUUID(),
          members: [],
        },
      ],
    }
    expect(hasCompactedPreStartBatchesUnrepresentableInRemoteV1(compactedMultiMessagePage)).toBe(
      true,
    )
    expect(hasCompactedPreStartBatchesUnrepresentableInRemoteV1(messagesPage)).toBe(false)
    const strippedCompacted = sanitizeRemoteRpcValueForRemoteWire(
      'conversation.get.request',
      compactedMultiMessagePage,
    )
    expect(JSON.stringify(strippedCompacted)).not.toContain('"fanoutBatches"')
    expect(JSON.stringify(strippedCompacted)).not.toContain('"preStartDelegationsCompacted"')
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

  it('signals deduplicated resync.messages on Remote Wire v1 when >4-member fanoutBatch omits members on an open peer, and clears once page syncs (Astra R2 #2)', () => {
    const now = '2026-12-14T10:00:00.000Z'
    let fakeNowMs = 1_000_000
    const tracker = new RemoteWireFanoutSyncTracker({ now: () => fakeNowMs })

    // Open remote client initially received an empty latest page (0 batch members yet).
    tracker.recordMessagesPage(
      {
        scope: 'messages',
        sessionId: UUID_SESSION,
        header: { delegations: [] },
        pageDelegations: [],
        terminalPreStartDelegations: [],
      },
      false,
    )

    const batch16Id = '22222222-2222-4222-8222-222222222222'
    const makeDel = (
      idx: number,
      status: RoleDelegationSummary['status'],
    ): RoleDelegationSummary => ({
      id: `11111111-1111-4111-8111-${String(idx).padStart(12, '0')}`,
      sessionId: UUID_SESSION,
      rootUserMessageId: UUID_MSG,
      parentRunId: UUID_OWNER,
      fanoutBatchId: batch16Id,
      turnSequenceOrdinal: idx,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Chief Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      goal: `Goal #${idx}`,
      doneCriteria: 'Done',
      status,
      createdAt: now,
      updatedAt: now,
    })

    const all16 = Array.from({ length: 16 }, (_, i) =>
      makeDel(i + 1, i === 0 ? 'running' : 'queued_on_turn'),
    )
    const batch16 = {
      batchId: batch16Id,
      parentRunId: UUID_OWNER,
      rootUserMessageId: UUID_MSG,
      members: all16.map((d, idx) => ({
        delegationId: d.id,
        ordinal: idx + 1,
        roleSlug: 'advisor',
        agentId: 'codex' as const,
        status: d.status,
        goal: d.goal,
        canSkip: idx > 0,
      })),
    }

    const basePatch: ConversationPatch = {
      version: 'conversation-patch-v1',
      observation: { incarnation: UUID_OWNER, sequence: 10 },
      sessionId: UUID_SESSION,
      session: {
        id: UUID_SESSION,
        title: 'Wire 16',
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
      delegations: all16.slice(0, 4),
      fanoutBatch: batch16,
    }

    // Role-save termination reasons use existing summaries on v1. A peer
    // missing the other twelve decisions needs one authoritative page reload.
    const settingsTracker = new RemoteWireFanoutSyncTracker()
    settingsTracker.recordMessagesPage(
      { scope: 'messages', sessionId: UUID_SESSION, pageDelegations: all16 },
      false,
    )
    const terminal = all16.map((d) => ({
      ...d,
      status: 'cancelled' as const,
      declineReason: 'user_stopped_role',
    }))
    const stoppedWire = sanitizeConversationPatchForRemoteWire(
      {
        ...basePatch,
        delegations: terminal.slice(0, 4),
        fanoutBatch: {
          ...batch16,
          members: batch16.members.map((member) => ({
            ...member,
            status: 'cancelled',
            terminationReason: 'user_stopped_role',
            canSkip: false,
          })),
        },
      },
      settingsTracker,
    )
    expect(stoppedWire.resync?.messages).toBe(true)
    expect(stoppedWire.delegations?.[0]?.declineReason).toBe('user_stopped_role')
    expect(JSON.stringify(stoppedWire)).not.toContain('terminationReason')
    expect(conversationPatchSchema.safeParse(stoppedWire).success).toBe(true)

    // 1. First push patch triggers resync.messages: true ONCE and strips fanoutBatch.
    const wire1 = sanitizeConversationPatchForRemoteWire(basePatch, tracker)
    expect('fanoutBatch' in wire1).toBe(false)
    expect(wire1.resync?.messages).toBe(true)

    // 2. Subsequent deltas for same uncovered batch within TTL MUST NOT spam resync.messages.
    fakeNowMs += 500
    const wire2 = sanitizeConversationPatchForRemoteWire(
      { ...basePatch, observation: { incarnation: UUID_OWNER, sequence: 11 } },
      tracker,
    )
    expect(wire2.resync?.messages).toBeUndefined()

    // 3. Client completes resync getConversation; tracker records all 16 delivered IDs.
    tracker.recordMessagesPage(
      {
        scope: 'messages',
        sessionId: UUID_SESSION,
        header: { delegations: all16.slice(0, 4) },
        pageDelegations: all16.slice(4),
      },
      false,
    )

    // 4. Steady-state patch after reload no longer needs resync.
    fakeNowMs += 20_000
    const wire3 = sanitizeConversationPatchForRemoteWire(
      { ...basePatch, observation: { incarnation: UUID_OWNER, sequence: 12 } },
      tracker,
    )
    expect(wire3.resync?.messages).toBeUndefined()

    // 5. Masked terminal transition on member #16 (declined outside top 4 & without run/preStart) re-triggers once.
    const cancelled16 = {
      ...batch16,
      members: batch16.members.map((m, idx) =>
        idx === 15
          ? Object.assign({}, m, { status: 'declined' as const, skipped: true, canSkip: false })
          : m,
      ),
    }
    const wire4 = sanitizeRemoteRpcValueForRemoteWire(
      'conversation.send.request',
      {
        ...basePatch,
        observation: { incarnation: UUID_OWNER, sequence: 13 },
        fanoutBatch: cancelled16,
      },
      { fanoutWireSync: tracker },
    )
    expect(conversationPatchSchema.parse(wire4).resync?.messages).toBe(true)

    // 6. Astra R3 #3: Known 5th sibling entering `awaiting_approval` outside top 4 signals resync once,
    //    and masked completion with `outcomeKind: 'blocked'` signals resync while neutral `'done'` does not.
    fakeNowMs += 20_000
    tracker.recordMessagesPage(
      {
        scope: 'messages',
        sessionId: UUID_SESSION,
        header: { delegations: all16.slice(0, 4) },
        pageDelegations: all16.slice(4),
      },
      false,
    )
    const fourApprovals = all16
      .slice(0, 4)
      .map((d) => Object.assign({}, d, { status: 'awaiting_approval' as const }))
    const batchMember5Approval = {
      ...batch16,
      members: batch16.members.map((m, idx) =>
        idx < 5 ? Object.assign({}, m, { status: 'awaiting_approval' as const }) : m,
      ),
    }
    const wireApproval5 = sanitizeConversationPatchForRemoteWire(
      {
        ...basePatch,
        observation: { incarnation: UUID_OWNER, sequence: 14 },
        delegations: fourApprovals,
        fanoutBatch: batchMember5Approval,
      },
      tracker,
    )
    expect(wireApproval5.resync?.messages).toBe(true)

    fakeNowMs += 20_000
    const batchMember6Blocked = {
      ...batchMember5Approval,
      members: batchMember5Approval.members.map((m, idx) =>
        idx === 5
          ? Object.assign({}, m, { status: 'completed' as const, outcomeKind: 'blocked' as const })
          : m,
      ),
    }
    const wireBlocked6 = sanitizeConversationPatchForRemoteWire(
      {
        ...basePatch,
        observation: { incarnation: UUID_OWNER, sequence: 15 },
        delegations: fourApprovals,
        fanoutBatch: batchMember6Blocked,
      },
      tracker,
    )
    expect(wireBlocked6.resync?.messages).toBe(true)

    // Client reloads page acknowledging #5 awaiting_approval and #6 blocked; then neutral `done`
    // completion on member #7 should NOT trigger an extra resync.
    tracker.recordMessagesPage(
      {
        scope: 'messages',
        sessionId: UUID_SESSION,
        header: { delegations: fourApprovals },
        pageDelegations: all16.slice(4).map((d, relIdx) =>
          relIdx === 0
            ? Object.assign({}, d, { status: 'awaiting_approval' as const })
            : relIdx === 1
              ? Object.assign({}, d, {
                  status: 'completed' as const,
                  outcomeKind: 'blocked' as const,
                })
              : d,
        ),
      },
      false,
    )
    fakeNowMs += 20_000
    const batchMember7Done = {
      ...batchMember6Blocked,
      members: batchMember6Blocked.members.map((m, idx) =>
        idx === 6
          ? Object.assign({}, m, { status: 'completed' as const, outcomeKind: 'done' as const })
          : m,
      ),
    }
    const wireDone7 = sanitizeConversationPatchForRemoteWire(
      {
        ...basePatch,
        observation: { incarnation: UUID_OWNER, sequence: 16 },
        delegations: fourApprovals,
        fanoutBatch: batchMember7Done,
      },
      tracker,
    )
    expect(wireDone7.resync?.messages).toBeUndefined()

    // 7. Astra R3 #4: Dual delivery of the exact same `(incarnation, sequence)` via push coalescer
    //    and immediate `delegation.respond.request` RPC reply keeps `resync.messages: true` on BOTH
    //    copies (both push-first and RPC-first), while sequence + 1 with same state deduplicates.
    const respondPatchPushFirst: ConversationPatch = {
      ...basePatch,
      observation: { incarnation: UUID_OWNER, sequence: 17 },
      delegations: fourApprovals,
      fanoutBatch: {
        ...batchMember7Done,
        members: batchMember7Done.members.map((m, idx) =>
          idx === 7
            ? Object.assign({}, m, { status: 'awaiting_approval' as const, canSkip: false })
            : m,
        ),
      },
    }
    const pushCopy = sanitizeConversationPatchForRemoteWire(respondPatchPushFirst, tracker)
    const rpcCopyAfterPush = conversationPatchSchema.parse(
      sanitizeRemoteRpcValueForRemoteWire('delegation.respond.request', respondPatchPushFirst, {
        fanoutWireSync: tracker,
      }),
    )
    expect(pushCopy.resync?.messages).toBe(true)
    expect(rpcCopyAfterPush.resync?.messages).toBe(true)
    const nextSeqPush = sanitizeConversationPatchForRemoteWire(
      {
        ...respondPatchPushFirst,
        observation: { incarnation: UUID_OWNER, sequence: 18 },
      },
      tracker,
    )
    expect(nextSeqPush.resync?.messages).toBeUndefined()

    // Now test RPC-first order on sequence 19 when member #9 enters pending_user.
    const respondPatchRpcFirst: ConversationPatch = {
      ...respondPatchPushFirst,
      observation: { incarnation: UUID_OWNER, sequence: 19 },
      delegations: fourApprovals,
      fanoutBatch: {
        ...respondPatchPushFirst.fanoutBatch!,
        members: respondPatchPushFirst.fanoutBatch!.members.map((m, idx) =>
          idx === 8 ? Object.assign({}, m, { clarificationStatus: 'pending_user' as const }) : m,
        ),
      },
    }
    const rpcCopyFirst = conversationPatchSchema.parse(
      sanitizeRemoteRpcValueForRemoteWire('delegation.respond.request', respondPatchRpcFirst, {
        fanoutWireSync: tracker,
      }),
    )
    const pushCopyAfterRpc = sanitizeConversationPatchForRemoteWire(respondPatchRpcFirst, tracker)
    expect(rpcCopyFirst.resync?.messages).toBe(true)
    expect(pushCopyAfterRpc.resync?.messages).toBe(true)
    const nextSeqRpc = sanitizeConversationPatchForRemoteWire(
      {
        ...respondPatchRpcFirst,
        observation: { incarnation: UUID_OWNER, sequence: 20 },
      },
      tracker,
    )
    expect(nextSeqRpc.resync?.messages).toBeUndefined()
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
      const sentFrames: string[] = []
      const failed = vi.fn<() => void>()
      const roomRateLimiter = new RemoteHostRoomRateLimiter({
        rateBytesPerSec: 920 * 1024,
        burstBytes: 2 * 1024 * 1024,
        now: () => Date.now(),
      })

      const writer = new RemotePeerFrameWriter({
        channel: hostChan,
        getBufferedBytes: () => 0,
        isOpen: () => true,
        sendFrame: (frameBase64) => {
          sentFrames.push(frameBase64)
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
        for (const frameB64 of sentFrames) {
          totalWireBytes += frameB64.length + 128
          const decrypted = clientChan.decryptFrame(Buffer.from(frameB64, 'base64'))
          const logical = reassembler.admit(decrypted)
          if (logical) decoded.push(JSON.parse(logical.toString('utf8')))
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
      const framesA: string[] = []
      const framesB: string[] = []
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
        getBufferedBytes: () => 0,
        isOpen: () => true,
        sendFrame: (frameBase64) => {
          chargeRelay(frameBase64.length + 102)
          framesA.push(frameBase64)
          return true
        },
        onProtocolFailure: failA,
        roomRateLimiter: sharedLimiter,
        multiFramePacingMs: 100,
      })
      const writerB = new RemotePeerFrameWriter({
        channel: hostChanB,
        getBufferedBytes: () => 0,
        isOpen: () => true,
        sendFrame: (frameBase64) => {
          chargeRelay(frameBase64.length + 102)
          framesB.push(frameBase64)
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
          const logical = reassemblerA.admit(clientChanA.decryptFrame(Buffer.from(frame, 'base64')))
          if (logical) decodedA.push(JSON.parse(logical.toString('utf8')))
        }
        const decodedB: unknown[] = []
        for (const frame of framesB) {
          const logical = reassemblerB.admit(clientChanB.decryptFrame(Buffer.from(frame, 'base64')))
          if (logical) decodedB.push(JSON.parse(logical.toString('utf8')))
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
})
