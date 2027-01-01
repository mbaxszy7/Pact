import { describe, expect, it, vi } from 'vitest'

import {
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RPC_TIMEOUT_MS,
  validateRemoteWorkspaceRelativePath,
} from '@pact/contracts'

import { fromBase64, toBase64 } from './crypto/bytes.js'
import {
  ActiveHostRouter,
  completeSpake2Client,
  completeSpake2HostWithScalar,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  createSpake2ClientShare,
  decodeBinaryRelayFrame,
  deriveDeviceId,
  deriveSessionKeys,
  deriveSpake2PasswordScalar,
  encodeAndEncryptLogicalMessage,
  encodeBinaryRelayFrame,
  encryptedChunkWireBytes,
  frameWireBytes,
  generatePortableWebClientIdentity,
  randomNonce32,
  REMOTE_MEDIA_TIMEOUT_METHODS,
  REMOTE_MUTATION_METHODS,
  REMOTE_SEND_TIMEOUT_METHODS,
  RemoteAeadChannel,
  RemoteClientTransport,
  RemoteImageCache,
  RemoteMessageReassembler,
  restorePortableWebClientIdentity,
  signTranscript,
  validateSealedImageWriteReply,
  verifyTranscriptSignature,
} from './index.js'
import {
  type HostTransportEntry,
  MAX_CONCURRENT_REMOTE_TRANSPORTS,
  oldestIdleStandby,
} from './routing/host-transport-pool.js'
import { RemoteInterestPropagator } from './routing/remote-interest-propagator.js'
import { responseValidatorFor } from './transport/responses.js'

function getPendingIds(transport: RemoteClientTransport): string[] {
  const map: unknown = Reflect.get(transport, 'pendingRpcs')
  if (!(map instanceof Map)) throw new Error('Expected pendingRpcs Map')
  return [...map.keys()].filter((k): k is string => typeof k === 'string')
}

function invokePrivate(transport: RemoteClientTransport, name: string, ...args: unknown[]): void {
  const fn: unknown = Reflect.get(transport, name)
  if (typeof fn !== 'function') throw new Error(`Expected method ${name}`)
  Reflect.apply(fn, transport, args)
}

function getQueueObject(transport: RemoteClientTransport): object {
  const q: unknown = Reflect.get(transport, 'queue')
  if (!q || typeof q !== 'object') throw new Error('Expected transport queue')
  return q
}

async function awaitSendChain(transport: RemoteClientTransport): Promise<void> {
  const chain: unknown = Reflect.get(getQueueObject(transport), 'sendChain')
  if (chain instanceof Promise) await chain
}

function makePoolEntry(
  hostId: string,
  lastUsedAt: number,
  overrides: {
    readonly state?: 'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'error'
    readonly inFlightCount?: number
    readonly connecting?: Promise<boolean>
    readonly pendingDeactivation?: Promise<void>
  } = {},
): HostTransportEntry {
  const transport = new RemoteClientTransport({
    host: {
      hostId,
      name: hostId,
      platform: 'darwin',
      ed25519PublicKey: 'a',
      x25519PublicKey: 'b',
      pairedAt: '2026-12-26T00:00:00.000Z',
    },
    relayUrl: 'ws://127.0.0.1:1/v1',
    clientIdentity: {
      deviceId: 'c'.repeat(32),
      ed25519PublicKey: 'd',
      x25519PublicKey: 'e',
      sign: () => Promise.resolve(new Uint8Array(64)),
    },
    webSocketFactory: () => {
      throw new Error('offline stub')
    },
    onStateChange: () => undefined,
    onConversationPatch: () => undefined,
    onSessionCatalogPush: () => undefined,
  })
  Reflect.set(transport, 'state', overrides.state ?? 'connected')
  return {
    hostId,
    transport,
    connectionEpoch: 1,
    lastUsedAt,
    inFlightCount: overrides.inFlightCount ?? 0,
    connecting: overrides.connecting,
    pendingDeactivation: overrides.pendingDeactivation,
  }
}

describe('@pact/remote-client pure WebCrypto primitives', () => {
  it('generates non-extractable Ed25519 identity without static X25519 private key and supports restore + signing', async () => {
    const id = await generatePortableWebClientIdentity()
    expect(id.signingKey.extractable).toBe(false)
    await expect(globalThis.crypto.subtle.exportKey('pkcs8', id.signingKey)).rejects.toThrow(
      /extractable/iu,
    )
    expect('x25519PrivateKey' in id).toBe(false)
    expect(id.deviceId).toBe(await deriveDeviceId(id.ed25519PublicKey))

    const restored = restorePortableWebClientIdentity({
      deviceId: id.deviceId,
      ed25519PublicKey: id.ed25519PublicKey,
      x25519PublicKey: id.x25519PublicKey,
      signingKey: id.signingKey,
    })
    const digest = new Uint8Array(32).fill(0x5a)
    const sig = await signTranscript(restored, 'pact-test-domain-v1', digest)
    expect(
      await verifyTranscriptSignature(
        restored.ed25519PublicKey,
        'pact-test-domain-v1',
        digest,
        sig,
      ),
    ).toBe(true)
    expect(
      await verifyTranscriptSignature(
        restored.ed25519PublicKey,
        'pact-other-domain-v1',
        digest,
        sig,
      ),
    ).toBe(false)
  })

  it('encrypts, chunks, reassembles, and enforces anti-replay & anti-reflection over WebCrypto AEAD', async () => {
    const a = await createEphemeralX25519KeyPair()
    const b = await createEphemeralX25519KeyPair()
    const sA = await computeX25519SharedSecret(a.privateKey, b.publicKey)
    const sB = await computeX25519SharedSecret(b.privateKey, a.publicKey)
    expect(sA).toEqual(sB)

    const transcriptHash = new Uint8Array(32).fill(0x3c)
    const keys = await deriveSessionKeys(sA, transcriptHash)
    const clientChan = new RemoteAeadChannel('client', keys)
    const hostChan = new RemoteAeadChannel('host', keys)

    const large = new TextEncoder().encode(randomNonce32().repeat(10_500))
    const frames = await encodeAndEncryptLogicalMessage(clientChan, large, 1)
    expect(frames.length).toBeGreaterThan(1)

    // Reflection attack (client trying to decrypt its own client->host frame) must fail
    await expect(clientChan.decryptFrame(frames[0]!)).rejects.toThrow(/wrong-direction/iu)

    const reassembler = new RemoteMessageReassembler()
    let rebuilt: Uint8Array | undefined
    for (const frame of frames) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Decrypt frames in sequence order.
      rebuilt = reassembler.admit(await hostChan.decryptFrame(frame))
    }
    expect(rebuilt).toEqual(large)

    // Replay attack must fail
    await expect(hostChan.decryptFrame(frames[0]!)).rejects.toThrow(/replayed/iu)
  })

  it('caches and evicts Uint8Array image chunks cleanly in RemoteImageCache', async () => {
    const cache = new RemoteImageCache()
    const hostId = 'a'.repeat(32)
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const imageId = '22222222-2222-4222-8222-222222222222'
    const gen = cache.getGeneration()
    cache.admitFirstPart(
      hostId,
      sessionId,
      'original',
      {
        imageId,
        mediaType: 'image/png',
        offset: 0,
        nextOffset: 4,
        totalBytes: 4,
        data: btoa('ABCD'),
        hasMore: false,
      },
      gen,
    )
    expect(
      (await cache.readSlice({ hostId, sessionId, imageId, variant: 'original', offset: 0 }))?.data,
    ).toBe(btoa('ABCD'))
    cache.clear()
    expect(cache.getGeneration()).toBeGreaterThan(gen)
    expect(
      await cache.readSlice({ hostId, sessionId, imageId, variant: 'original', offset: 0 }),
    ).toBeUndefined()
  })

  it('F3 regression: extends resync deadline when coalesced conversation interest update arrives near timeout', async () => {
    const sent: string[][] = []
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for RemoteInterestPropagator.
    const mockTransport = {
      call: async (_method: string, payload?: Record<string, unknown>) => {
        const input = payload?.input
        if (
          input &&
          typeof input === 'object' &&
          'sessionIds' in input &&
          Array.isArray(input.sessionIds)
        ) {
          sent.push(input.sessionIds.map(String))
        }
        await new Promise((r) => setTimeout(r, sent.length === 1 ? 60 : 10))
        return { ok: true as const, value: { ready: true as const } }
      },
    } as unknown as Pick<RemoteClientTransport, 'call'>
    const abort = new AbortController()
    const propagator = new RemoteInterestPropagator(() => ({
      epoch: 'epoch-1',
      transport: mockTransport,
      signal: abort.signal,
    }))

    const s1 = '11111111-1111-4111-8111-111111111111'
    const s2 = '22222222-2222-4222-8222-222222222222'
    const first = propagator.setConversationInterests([s1], 50)
    await new Promise((r) => setTimeout(r, 30))
    const second = propagator.setConversationInterests([s2], 5_000)
    const [r1, r2] = await Promise.all([first, second])
    expect(r1).toEqual({ ok: true, value: { ready: true } })
    expect(r2).toEqual({ ok: true, value: { ready: true } })
    expect(sent).toEqual([[s1], [s2]])
  })

  it('Stage 1 pool LRU (R05): evicts only oldest idle standby and skips active, in-flight, connecting, and deactivating peers', () => {
    expect(MAX_CONCURRENT_REMOTE_TRANSPORTS).toBe(8)
    const entries: HostTransportEntry[] = [
      makePoolEntry('active-oldest', 10),
      makePoolEntry('inflight-old', 20, { inFlightCount: 1 }),
      makePoolEntry('connecting-old', 30, { state: 'connecting' }),
      makePoolEntry('deactivating-old', 40, { pendingDeactivation: Promise.resolve() }),
      makePoolEntry('idle-standby-oldest', 50),
      makePoolEntry('idle-standby-newer', 90),
    ]
    try {
      expect(oldestIdleStandby(entries, 'active-oldest')?.hostId).toBe('idle-standby-oldest')
      expect(oldestIdleStandby(entries.slice(0, 4), 'active-oldest')).toBeUndefined()
    } finally {
      for (const entry of entries) entry.transport.dispose()
    }
  })

  it('Stage 1 RemoteInterestPropagator: dispatches synchronously on first call and honours waitForBarrier workspace cancellation', async () => {
    let dispatchedSync = false
    let releaseBarrier!: () => void
    const barrierCalls: string[] = []
    const sent: string[][] = []
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for RemoteInterestPropagator.
    const mockTransport = {
      call: async (_method: string, payload?: Record<string, unknown>) => {
        dispatchedSync = true
        const input = payload?.input
        if (
          input &&
          typeof input === 'object' &&
          'sessionIds' in input &&
          Array.isArray(input.sessionIds)
        ) {
          sent.push(input.sessionIds.map(String))
        }
        return { ok: true as const, value: { ready: true as const } }
      },
    } as unknown as Pick<RemoteClientTransport, 'call'>
    const abort = new AbortController()
    let useBarrier = false
    const propagator = new RemoteInterestPropagator(() => ({
      epoch: 'epoch-1',
      transport: mockTransport,
      signal: abort.signal,
      waitForBarrier: useBarrier
        ? () =>
            new Promise<boolean>((resolve) => {
              barrierCalls.push('waiting')
              releaseBarrier = () => resolve(true)
            })
        : undefined,
    }))

    const s1 = '11111111-1111-4111-8111-111111111111'
    const s2 = '22222222-2222-4222-8222-222222222222'
    const first = propagator.setConversationInterests([s1])
    expect(dispatchedSync).toBe(true)
    expect(await first).toEqual({ ok: true, value: { ready: true } })

    // With barrier active, clear() cancels the waiting update without calling transport.call
    useBarrier = true
    const blocked = propagator.setConversationInterests([s2])
    expect(barrierCalls).toEqual(['waiting'])
    propagator.clear()
    releaseBarrier()
    const blockedRes = await blocked
    expect(blockedRes.ok).toBe(false)
    expect(sent).toEqual([[s1]])
  })

  it('classifies all 11 newly wired remote RPCs (Worktree, Universal Skills, Code Lens/Trail) with exact timeouts and mutation flags', () => {
    for (const method of [
      'session-worktree.inspect-main.request',
      'session-worktree.inspect-exit.request',
      'worktree-delivery.inspect.request',
      'universal-skills.list.request',
      'universal-skill-preview.read.request',
      'project-directory.list.request',
    ] as const) {
      expect(REMOTE_MEDIA_TIMEOUT_METHODS.has(method)).toBe(true)
    }
    expect(REMOTE_RPC_TIMEOUT_MS.codeIntelligence).toBe(35_000)
    expect(REMOTE_RPC_TIMEOUT_MS.codeIntelligenceQuery).toBe(60_000)
    expect(REMOTE_MEDIA_TIMEOUT_METHODS.has('code-trail.read.request')).toBe(false)
    for (const method of [
      'session-worktree.bind.request',
      'session-worktree.recreate.request',
      'workspace-hunk.reject.request',
    ] as const) {
      expect(REMOTE_SEND_TIMEOUT_METHODS.has(method)).toBe(true)
    }
    for (const method of [
      'code-review-decisions.set.request',
      'code-review-decisions.clear.request',
      'workspace-hunk.reject.request',
    ] as const) {
      expect(REMOTE_MUTATION_METHODS.has(method)).toBe(true)
    }
    expect(REMOTE_MUTATION_METHODS.has('project-directory.list.request')).toBe(false)
    expect(REMOTE_MUTATION_METHODS.has('code-trail.read.request')).toBe(false)
    expect(REMOTE_MUTATION_METHODS.has('code-intelligence.query-locations')).toBe(false)
  })

  it('routes cross-host cancelSkillDocument(requestId) to standby Host B without cancelling active Host A', async () => {
    const hostA = 'a'.repeat(32)
    const hostB = 'b'.repeat(32)
    const projectId = '11111111-1111-4111-8111-111111111111'
    const requestId = '22222222-2222-4222-8222-222222222222'
    const callsA: string[] = []
    const callsB: Array<{ method: string; payload: unknown }> = []
    let releasePreviewB!: () => void

    const identity = await generatePortableWebClientIdentity()
    const router = new ActiveHostRouter({
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            relayUrl: 'ws://127.0.0.1:1/v1',
            identity,
            addedHosts: [
              {
                hostId: hostA,
                name: 'HostA',
                platform: 'darwin',
                ed25519PublicKey: 'A'.repeat(43),
                x25519PublicKey: 'B'.repeat(43),
                pairedAt: '2026-12-27T00:00:00.000Z',
              },
              {
                hostId: hostB,
                name: 'HostB',
                platform: 'win32',
                ed25519PublicKey: 'C'.repeat(43),
                x25519PublicKey: 'D'.repeat(43),
                pairedAt: '2026-12-27T00:00:00.000Z',
              },
            ],
          }),
        },
        getConfigRevision: () => 1,
        attachClientController: () => undefined,
        setTransportStatus: () => undefined,
        setActiveWorkspaceHostId: () => undefined,
      },
    })

    const entryA = makePoolEntry(hostA, 100)
    const entryB = makePoolEntry(hostB, 200)
    Reflect.set(entryA.transport, 'call', async (method: string) => {
      callsA.push(method)
      return { ok: true, value: { ready: true } }
    })
    Reflect.set(entryB.transport, 'call', async (method: string, payload: unknown) => {
      callsB.push({ method, payload })
      if (method === 'universal-skill-preview.read.request') {
        await new Promise<void>((resolve) => {
          releasePreviewB = resolve
        })
        return {
          ok: true,
          value: {
            scope: 'project',
            name: 'demo-skill',
            description: 'Demo',
            enabled: true,
            approved: true,
            hasScripts: false,
            files: ['SKILL.md'],
            contentHash: 'f'.repeat(64),
            activeFile: 'SKILL.md',
            content: '# Demo',
            truncated: false,
            isBinary: false,
            findings: [],
          },
        }
      }
      return { ok: true, value: { ready: true } }
    })

    const transports: unknown = Reflect.get(router, 'transports')
    if (!(transports instanceof Map)) throw new Error('expected transports map')
    transports.set(hostA, entryA)
    transports.set(hostB, entryB)
    Reflect.set(router, 'activeHostId', hostA)

    const routed = router.createRoutedWorkspaceClient()
    try {
      const previewPromise = routed.readUniversalSkillPreview({
        scope: 'project',
        projectId,
        name: 'demo-skill',
        activeFile: 'SKILL.md',
        requestId,
        targetHostKey: `remote:${hostB}`,
      })
      await new Promise((r) => setTimeout(r, 15))
      const cancelRes = await routed.cancelSkillDocument(requestId)
      expect(cancelRes).toEqual({ ok: true, value: { ready: true } })
      expect(callsA).toEqual([])
      expect(callsB.map((c) => c.method)).toEqual([
        'universal-skill-preview.read.request',
        'skill-document.cancel.request',
      ])
      releasePreviewB()
      expect((await previewPromise).ok).toBe(true)

      // Local preview while remote Host A is active must cancel locally without messaging Host A
      const localCancels: string[] = []
      const localReqId = '33333333-3333-4333-8333-333333333333'
      let releaseLocalPreview!: () => void
      const routerWithLocal = new ActiveHostRouter({
        hostService: {
          store: {
            ensureSecretsUnlocked: () => true,
            getSnapshot: () => ({
              relayUrl: 'ws://127.0.0.1:1/v1',
              identity,
              addedHosts: [
                {
                  hostId: hostA,
                  name: 'HostA',
                  platform: 'darwin',
                  ed25519PublicKey: 'A'.repeat(43),
                  x25519PublicKey: 'B'.repeat(43),
                  pairedAt: '2026-12-27T00:00:00.000Z',
                },
              ],
            }),
          },
          getConfigRevision: () => 1,
          attachClientController: () => undefined,
          setTransportStatus: () => undefined,
          setActiveWorkspaceHostId: () => undefined,
        },
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal local workspace test stub
        localWorkspace: {
          subscribeConversation: () => () => undefined,
          readUniversalSkillPreview: async () => {
            await new Promise<void>((r) => {
              releaseLocalPreview = r
            })
            return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'cancelled' } }
          },
          cancelSkillDocument: async (reqId: string) => {
            localCancels.push(reqId)
            return { ok: true, value: { ready: true } }
          },
        } as unknown as ConstructorParameters<typeof ActiveHostRouter>[0]['localWorkspace'],
      })
      const localTransports: unknown = Reflect.get(routerWithLocal, 'transports')
      if (!(localTransports instanceof Map)) throw new Error('expected transports map')
      localTransports.set(hostA, entryA)
      Reflect.set(routerWithLocal, 'activeHostId', hostA)
      const routedLocal = routerWithLocal.createRoutedWorkspaceClient()
      try {
        const localRead = routedLocal.readUniversalSkillPreview({
          scope: 'project',
          projectId,
          name: 'demo-skill',
          activeFile: 'SKILL.md',
          requestId: localReqId,
          targetHostKey: 'local',
        })
        await new Promise((r) => setTimeout(r, 15))
        expect(await routedLocal.cancelSkillDocument(localReqId)).toEqual({
          ok: true,
          value: { ready: true },
        })
        expect(localCancels).toEqual([localReqId])
        expect(callsA).toEqual([])
        releaseLocalPreview()
        await localRead
      } finally {
        routerWithLocal.dispose()
      }
    } finally {
      router.dispose()
    }
  })

  it('publishes terminal error state before onRelayControlError and preserves failureReason across trailing 4003 close', async () => {
    const observed: Array<{
      readonly state: string
      readonly autoReconnecting: boolean
      readonly failureReason?: string | undefined
      readonly relayControlError?: string | undefined
    }> = []
    let listeners: Record<string, Array<(ev: unknown) => void>> = {}
    let closed = false
    const fakeWs = {
      readyState: 1,
      bufferedAmount: 0,
      send: () => undefined,
      close: () => {
        if (closed) return
        closed = true
        for (const fn of listeners.close ?? []) fn({ code: 4003 })
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        ;(listeners[type] ??= []).push(fn)
      },
    }
    const transport = new RemoteClientTransport({
      host: {
        hostId: 'a'.repeat(32),
        name: 'HostA',
        platform: 'darwin',
        ed25519PublicKey: 'A'.repeat(43),
        x25519PublicKey: 'B'.repeat(43),
        pairedAt: '2026-12-27T00:00:00.000Z',
      },
      relayUrl: 'ws://127.0.0.1:1/v1',
      clientIdentity: {
        deviceId: 'c'.repeat(32),
        ed25519PublicKey: 'd',
        x25519PublicKey: 'e',
        sign: () => Promise.resolve(new Uint8Array(64)),
      },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake WebSocket stub for transport state test
      webSocketFactory: () => fakeWs as unknown as WebSocket,
      onRelayControlError: (relayControlError) => {
        observed.push({
          state: transport.getState(),
          autoReconnecting: transport.isAutoReconnecting,
          failureReason: transport.failureReason,
          relayControlError: relayControlError ?? undefined,
        })
      },
      onStateChange: () => {
        observed.push({
          state: transport.getState(),
          autoReconnecting: transport.isAutoReconnecting,
          failureReason: transport.failureReason,
        })
      },
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })
    try {
      for (const fn of listeners.message ?? []) {
        fn({
          data: JSON.stringify({
            type: 'relay.error',
            code: 'UNAUTHORIZED',
            message: 'Bad token',
          }),
        })
      }
      await new Promise((r) => setTimeout(r, 10))
      expect(transport.getState()).toBe('error')
      expect(transport.isAutoReconnecting).toBe(false)
      expect(transport.failureReason).toBe('unauthorized')
      const relayErrEvent = observed.find((entry) => entry.relayControlError === 'unauthorized')
      expect(relayErrEvent).toEqual({
        state: 'error',
        autoReconnecting: false,
        failureReason: 'unauthorized',
        relayControlError: 'unauthorized',
      })
    } finally {
      transport.dispose()
    }
  })

  it('preserves HOST_OFFLINE when Close frame transitions socket to CLOSING in the same tick, rejects whitespace-padded remote paths, and enforces sealed image.bytes === offset', () => {
    expect(validateRemoteWorkspaceRelativePath(' app.ts')).toMatchObject({ ok: false })
    expect(validateRemoteWorkspaceRelativePath('app.ts ')).toMatchObject({ ok: false })
    expect(validateRemoteWorkspaceRelativePath('./src/app.ts')).toEqual({
      ok: true,
      normalized: 'src/app.ts',
    })

    const mismatchedSeal = validateSealedImageWriteReply(
      {
        ok: true,
        value: {
          imageId: 'img-1',
          offset: 128,
          ready: true,
          image: {
            id: 'img-1',
            name: 'shot.png',
            mediaType: 'image/png',
            bytes: 64,
            width: 2,
            height: 2,
            sha256: 'a'.repeat(64),
          },
        },
      },
      'img-1',
      128,
      'seal mismatch',
    )
    expect(mismatchedSeal).toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN', remoteFailure: 'invalid_response' },
    })

    const listeners: Record<string, Array<(ev: unknown) => void>> = {}
    const fakeWs = {
      readyState: 1,
      bufferedAmount: 0,
      send: () => undefined,
      close: () => undefined,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        ;(listeners[type] ??= []).push(fn)
      },
    }
    const transport = new RemoteClientTransport({
      host: {
        hostId: 'a'.repeat(32),
        name: 'HostA',
        platform: 'darwin',
        ed25519PublicKey: 'A'.repeat(43),
        x25519PublicKey: 'B'.repeat(43),
        pairedAt: '2026-12-27T00:00:00.000Z',
      },
      relayUrl: 'ws://127.0.0.1:1/v1',
      clientIdentity: {
        deviceId: 'c'.repeat(32),
        ed25519PublicKey: 'd',
        x25519PublicKey: 'e',
        sign: () => Promise.resolve(new Uint8Array(64)),
      },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake WebSocket stub for same-tick close test
      webSocketFactory: () => fakeWs as unknown as WebSocket,
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })
    try {
      // Simulate Undici single-read batch: message event followed synchronously by readyState=CLOSING + close(4008)
      for (const fn of listeners.message ?? []) {
        fn({
          data: JSON.stringify({
            type: 'relay.error',
            code: 'HOST_OFFLINE',
            message: 'Host offline',
          }),
        })
      }
      fakeWs.readyState = 2
      for (const fn of listeners.close ?? []) fn({ code: 4008 })
      expect(transport.getState()).toBe('offline')
      expect(transport.isAutoReconnecting).toBe(true)
    } finally {
      transport.dispose()
    }
  })

  it('caps unclosed handshake-timeout sockets at MAX_CLOSING_SOCKETS and resumes reconnect once one closes', () => {
    vi.useFakeTimers()
    interface FakeSocketEntry {
      readonly listeners: Record<string, Array<(ev: unknown) => void>>
      readonly ws: {
        readyState: number
        bufferedAmount: number
        send: () => void
        close: () => void
        addEventListener: (type: string, fn: (ev: unknown) => void) => void
        removeEventListener: (type: string, fn: (ev: unknown) => void) => void
      }
      closedCalled: boolean
    }
    const sockets: FakeSocketEntry[] = []
    const transport = new RemoteClientTransport({
      host: {
        hostId: 'a'.repeat(32),
        name: 'HostA',
        platform: 'darwin',
        ed25519PublicKey: 'A'.repeat(43),
        x25519PublicKey: 'B'.repeat(43),
        pairedAt: '2026-12-27T00:00:00.000Z',
      },
      relayUrl: 'ws://127.0.0.1:1/v1',
      clientIdentity: {
        deviceId: 'c'.repeat(32),
        ed25519PublicKey: 'd',
        x25519PublicKey: 'e',
        sign: () => Promise.resolve(new Uint8Array(64)),
      },
      webSocketFactory: () => {
        const listeners: Record<string, Array<(ev: unknown) => void>> = {}
        const entry: FakeSocketEntry = {
          listeners,
          closedCalled: false,
          ws: {
            readyState: 1,
            bufferedAmount: 0,
            send: () => undefined,
            close: () => {
              entry.closedCalled = true
              entry.ws.readyState = 2
            },
            addEventListener: (type, fn) => {
              ;(listeners[type] ??= []).push(fn)
            },
            removeEventListener: (type, fn) => {
              const list = listeners[type]
              if (!list) return
              const idx = list.indexOf(fn)
              if (idx >= 0) list.splice(idx, 1)
            },
          },
        }
        sockets.push(entry)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake WebSocket stub for closing socket cap test
        return entry.ws as unknown as WebSocket
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })

    try {
      expect(sockets).toHaveLength(1)
      // Socket 1 handshake timeout (10s) + close grace (2s) -> added to closingSockets, reconnects after 1s
      vi.advanceTimersByTime(10_000 + 2_000 + 1_000)
      expect(sockets).toHaveLength(2)
      expect(sockets[0]?.closedCalled).toBe(true)
      expect(sockets[0]?.listeners.message).toHaveLength(0)
      expect(sockets[0]?.listeners.error).toHaveLength(0)
      expect(sockets[0]?.listeners.close).toHaveLength(1)

      // Socket 2 handshake timeout (10s) + close grace (2s) -> closingSockets hits cap (2); pauses reconnect
      vi.advanceTimersByTime(10_000 + 2_000 + 30_000)
      expect(sockets).toHaveLength(2)
      expect(sockets[1]?.closedCalled).toBe(true)
      expect(sockets[1]?.listeners.message).toHaveLength(0)

      // Socket 1 finally completes physical close -> capacity released -> schedules reconnect (4s backoff)
      const firstSocket = sockets[0]
      expect(firstSocket).toBeDefined()
      if (!firstSocket) throw new Error('expected socket 0')
      firstSocket.ws.readyState = 3
      const closeListeners = (firstSocket.listeners.close ?? []).slice()
      for (const fn of closeListeners) fn({ code: 1006 })
      expect(firstSocket.listeners.close).toHaveLength(0)
      vi.advanceTimersByTime(10_000)
      expect(sockets).toHaveLength(3)
    } finally {
      transport.dispose()
      vi.useRealTimers()
    }
  })

  it('W4.2 crypto & codec: Buffer toBase64/fromBase64 handles subarray slabs & strict errors, Noble P-256 SPAKE2 matches golden scalar & rejects bad points, binary relay codec validates bounds', async () => {
    // 1. Subarray with non-zero byteOffset must never leak adjacent slab bytes
    const slab = new Uint8Array([0xde, 0xad, 0x01, 0x02, 0x03, 0x04, 0xbe, 0xef])
    const view = slab.subarray(2, 6)
    const encoded = toBase64(view)
    expect(encoded).toBe('AQIDBA==')
    const decoded = fromBase64(encoded)
    expect(Array.from(decoded)).toEqual([1, 2, 3, 4])
    expect(decoded.buffer.byteLength).toBe(4)

    // Unpadded Base64URL (43-char 32-byte key) decodes identically
    const keyBytes = new Uint8Array(32)
    for (let i = 0; i < 32; i++) keyBytes[i] = i * 7 + 3
    const b64url = toBase64(keyBytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
    expect(b64url.length).toBe(43)
    expect(fromBase64(b64url)).toEqual(keyBytes)

    // Malformed Base64/Base64URL & non-ASCII MUST throw (never silently drop or modulo-256 chars)
    for (const bad of [
      'A',
      '!!!',
      'AA=A',
      'AA=',
      '====',
      'A===',
      'AA!A',
      'AA\nA',
      'A\0==',
      '\u0141AAA',
      'AA中A',
      'AA😀',
    ]) {
      expect(() => fromBase64(bad)).toThrow(TypeError)
    }

    // 2. Noble P-256 SPAKE2 golden vector parity + end-to-end exchange + invalid point rejection
    const w = await deriveSpake2PasswordScalar(
      '482913',
      'wss://relay.example.com/v1',
      'abcdefghijklmnopqrstuv',
    )
    expect(w.toString(16).padStart(64, '0')).toBe(
      '410cd5bac5f333c58998e3a7625ad6a8e1fc46d53ef49a759b72fd4830b18502',
    )
    const clientShare = await createSpake2ClientShare(
      '482913',
      'wss://relay.example.com/v1',
      'abcdefghijklmnopqrstuv',
    )
    const hostResult = completeSpake2HostWithScalar(w, clientShare.shareBase64Url)
    const clientResult = completeSpake2Client(clientShare, hostResult.shareBase64Url)
    expect(clientResult.sharedPointBytes).toEqual(hostResult.sharedPointBytes)
    expect(clientResult.passwordScalarBytes).toEqual(hostResult.passwordScalarBytes)

    // Wrong PIN scalar produces different shared point
    const wrongW = await deriveSpake2PasswordScalar(
      '000000',
      'wss://relay.example.com/v1',
      'abcdefghijklmnopqrstuv',
    )
    const wrongHost = completeSpake2HostWithScalar(wrongW, clientShare.shareBase64Url)
    expect(wrongHost.sharedPointBytes).not.toEqual(clientResult.sharedPointBytes)

    // Invalid prefix & malformed length shares MUST throw
    const badPrefix = toBase64(new Uint8Array(33).fill(0x05))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/u, '')
    expect(() => completeSpake2HostWithScalar(w, badPrefix)).toThrow(/prefix|share|point/iu)
    expect(() => completeSpake2HostWithScalar(w, 'short')).toThrow(/share/iu)

    // 3. Binary relay frame codec & wire-byte accounting
    const peerId = `${'a'.repeat(32)}:12345678`
    const aeadBytes = new Uint8Array([5, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 9, 8, 7])
    const wire = encodeBinaryRelayFrame(peerId, aeadBytes)
    const decodedFrame = decodeBinaryRelayFrame(wire)
    expect(decodedFrame?.peerId).toBe(peerId)
    expect(decodedFrame?.payload).toEqual(aeadBytes)
    expect(decodeBinaryRelayFrame(new Uint8Array([0x02, 0x01, 0x61, 0x00]))).toBeUndefined()
    expect(decodeBinaryRelayFrame(new Uint8Array([0x01, 0x01, 0x80, 0x00]))).toBeUndefined()
    expect(decodeBinaryRelayFrame(new Uint8Array([0x01, 0x01, 0x61]))).toBeUndefined()
    expect(frameWireBytes(100, 41)).toBe(143 + 8) // 2 + 41 + 100 = 143 (>= 126 -> 8B masked header)
    expect(encryptedChunkWireBytes(100, false, 41)).toBe(frameWireBytes(100 + 27, 41))
    expect(encryptedChunkWireBytes(100, true, 41)).toBe(frameWireBytes(100 + 27 + 16, 41))
  })

  it('W4.2 ActiveHostRouter Proxy caches stable method wrappers and routes dynamically across local/remote switches', async () => {
    const localCalls: string[] = []
    const localWorkspace = {
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: () => () => undefined,
      getSessionSettings: async (input: { sessionId: string }) => {
        localCalls.push(`local:${input.sessionId}`)
        return { ok: true as const, value: { sessionId: input.sessionId } }
      },
      getProjectCatalog: async () => {
        localCalls.push('catalog')
        return { ok: true as const, value: { projects: [] } }
      },
    }
    const router = new ActiveHostRouter({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal local WorkspaceRpcClient test double.
      localWorkspace: localWorkspace as unknown as ConstructorParameters<
        typeof ActiveHostRouter
      >[0]['localWorkspace'],
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            identity: {
              deviceId: 'c'.repeat(32),
              ed25519PublicKey: 'A'.repeat(43),
              x25519PublicKey: 'B'.repeat(43),
              sign: () => Promise.resolve(new Uint8Array(64)),
            },
            addedHosts: [],
          }),
        },
        attachClientController: () => undefined,
        getConfigRevision: () => 1,
        setActiveWorkspaceHostId: () => undefined,
        setTransportStatus: () => undefined,
      },
    })
    try {
      const client = router.createRoutedWorkspaceClient()
      // Repeated property reads return the exact cached wrapper reference (zero per-call closure alloc)
      const fn1 = Reflect.get(client, 'getSessionSettings')
      const fn2 = Reflect.get(client, 'getSessionSettings')
      expect(fn1).toBe(fn2)
      expect(Reflect.get(client, 'getProjectCatalog')).toBe(
        Reflect.get(client, 'getProjectCatalog'),
      )
      if (typeof fn1 !== 'function') throw new Error('Expected cached method wrapper')

      const localRes = await Reflect.apply(fn1, undefined, [
        { sessionId: '11111111-1111-4111-8111-111111111111' },
      ])
      expect(localRes).toMatchObject({ ok: true })
      expect(localCalls).toEqual(['local:11111111-1111-4111-8111-111111111111'])

      // Even using the previously captured `fn1`, switching activeHostId to a remote host routes
      // dynamically to remote (and fails closed as connection_unavailable when disconnected)
      Reflect.set(router, 'activeHostId', 'a'.repeat(32))
      const remoteRes = await Reflect.apply(fn1, undefined, [
        { sessionId: '22222222-2222-4222-8222-222222222222' },
      ])
      expect(remoteRes).toMatchObject({ ok: false })
      expect(localCalls).toEqual(['local:11111111-1111-4111-8111-111111111111'])
    } finally {
      router.dispose()
    }
  })

  it('enforces v6 protocol, proposal mutation UNCERTAIN registration, active-host targetHostKey CONFLICT, and Global skill responses (R02, R04, R08)', async () => {
    expect(REMOTE_PROTOCOL_VERSION).toBe(7)
    expect(REMOTE_MUTATION_METHODS.has('universal-skill-proposal.resolve.request')).toBe(true)
    expect(REMOTE_SEND_TIMEOUT_METHODS.has('universal-skill-proposal.resolve.request')).toBe(true)
    expect(REMOTE_MUTATION_METHODS.has('universal-skill-proposal.read.request')).toBe(false)

    // Response validators allow Host global + unapproved project skills cleanly on v6
    const hash = 'a'.repeat(64)
    const listParsed = responseValidatorFor('universal-skills.list.request').safeParse({
      skills: [
        {
          origin: 'universal',
          id: hash,
          scope: 'global',
          name: 'host-global',
          description: 'Global skill',
          enabled: true,
          approved: true,
          contentHash: hash,
          hasScripts: false,
          files: ['SKILL.md'],
        },
        {
          origin: 'universal',
          id: hash,
          scope: 'project',
          name: 'pending-proj',
          description: 'Unapproved project skill',
          enabled: true,
          approved: false,
          contentHash: hash,
          hasScripts: false,
          files: ['SKILL.md'],
        },
      ],
      nextOffset: null,
      totalCount: 2,
      generation: 'gen-v6',
    })
    expect(listParsed.success).toBe(true)

    const previewParsed = responseValidatorFor('universal-skill-preview.read.request').safeParse({
      status: 'available',
      origin: 'universal',
      scope: 'global',
      name: 'host-global',
      skillId: hash,
      content: '# Host Global\n',
      contentHash: hash,
      updatedAt: new Date().toISOString(),
      hasScripts: false,
      approved: true,
      files: ['SKILL.md'],
      activeFile: 'SKILL.md',
      findings: [],
    })
    expect(previewParsed.success).toBe(true)

    // ActiveHostRouter rejects targetHostKey mismatch with CONFLICT on both proposal RPCs (R02)
    const hostA = 'a'.repeat(32)
    const hostB = 'b'.repeat(32)
    const localProposalCalls: string[] = []
    const router = new ActiveHostRouter({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal local WorkspaceRpcClient test double.
      localWorkspace: {
        subscribeConversation: () => () => undefined,
        subscribeSessionCatalogPush: () => () => undefined,
        subscribeRuntimePreparationInvalidated: () => () => undefined,
        readSkillChangeProposal: async () => {
          localProposalCalls.push('read')
          return { ok: true, value: {} }
        },
        resolveSkillChangeProposal: async () => {
          localProposalCalls.push('resolve')
          return { ok: true, value: {} }
        },
      } as unknown as ConstructorParameters<typeof ActiveHostRouter>[0]['localWorkspace'],
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            identity: {
              deviceId: 'c'.repeat(32),
              ed25519PublicKey: 'A'.repeat(43),
              x25519PublicKey: 'B'.repeat(43),
              sign: () => Promise.resolve(new Uint8Array(64)),
            },
            addedHosts: [],
          }),
        },
        attachClientController: () => undefined,
        getConfigRevision: () => 1,
        setActiveWorkspaceHostId: () => undefined,
        setTransportStatus: () => undefined,
      },
    })
    try {
      const client = router.createRoutedWorkspaceClient()
      Reflect.set(router, 'activeHostId', hostA)
      const sessionId = '11111111-1111-4111-8111-111111111111'
      const proposalId = '22222222-2222-4222-8222-222222222222'
      const mismatchRead = await client.readSkillChangeProposal({
        sessionId,
        proposalId,
        targetHostKey: `remote:${hostB}`,
      })
      const mismatchResolve = await client.resolveSkillChangeProposal({
        sessionId,
        proposalId,
        decision: 'confirm',
        targetHostKey: `remote:${hostB}`,
      })
      const localTargetWhileRemote = await client.resolveSkillChangeProposal({
        sessionId,
        proposalId,
        decision: 'confirm',
        targetHostKey: 'local',
      })
      expect(mismatchRead).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(mismatchResolve).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(localTargetWhileRemote).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(localProposalCalls).toEqual([])
    } finally {
      router.dispose()
    }
  })

  it('validates proposal response identity/outcome and distinguishes queued-before-send vs post-send disconnects (Astra R1)', async () => {
    const a = await createEphemeralX25519KeyPair()
    const b = await createEphemeralX25519KeyPair()
    const keys = await deriveSessionKeys(
      await computeX25519SharedSecret(a.privateKey, b.publicKey),
      new Uint8Array(32).fill(0x41),
    )
    const hostId = 'a'.repeat(32)
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const otherSessionId = '99999999-9999-4999-8999-999999999999'
    const proposalId = '22222222-2222-4222-8222-222222222222'
    const otherProposalId = '88888888-8888-4888-8888-888888888888'
    const baseSummary = {
      id: proposalId,
      sessionId,
      runId: '33333333-3333-4333-8333-333333333333',
      operation: 'create' as const,
      scope: 'global' as const,
      projectId: null,
      name: 'demo-skill',
      expectedHash: null,
      proposedHash: 'a'.repeat(64),
      status: 'applied' as const,
      failureReason: null,
      createdAt: '2026-12-28T00:00:00.000Z',
      expiresAt: '2026-12-29T00:00:00.000Z',
      resolvedAt: '2026-12-28T00:01:00.000Z',
    }

    const createConnectedTransport = () => {
      const sentFrames: unknown[] = []
      const fakeWs: {
        readyState: number
        bufferedAmount: number
        send: ReturnType<typeof vi.fn<(frame: unknown) => void>>
        close: ReturnType<typeof vi.fn<() => void>>
      } = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: vi.fn<(frame: unknown) => void>((frame) => {
          sentFrames.push(frame)
        }),
        close: vi.fn<() => void>(() => {
          fakeWs.readyState = WebSocket.CLOSED
        }),
      }
      const transport = new RemoteClientTransport({
        host: {
          hostId,
          name: hostId,
          platform: 'darwin',
          ed25519PublicKey: 'a',
          x25519PublicKey: 'b',
          pairedAt: '2026-12-26T00:00:00.000Z',
        },
        relayUrl: 'ws://127.0.0.1:1/v1',
        clientIdentity: {
          deviceId: 'c'.repeat(32),
          ed25519PublicKey: 'd',
          x25519PublicKey: 'e',
          sign: () => Promise.resolve(new Uint8Array(64)),
        },
        webSocketFactory: () => {
          throw new Error('offline stub')
        },
        onStateChange: () => undefined,
        onConversationPatch: () => undefined,
        onSessionCatalogPush: () => undefined,
      })
      Reflect.set(transport, 'state', 'connected')
      Reflect.set(transport, 'ws', fakeWs)
      Reflect.set(transport, 'channel', new RemoteAeadChannel('client', keys))
      Reflect.set(transport, 'socketEpoch', 1)
      return { transport, fakeWs, sentFrames }
    }

    // 1. Mismatched proposal ID / sessionId / contradicting outcome settle as invalid_response
    const t1 = createConnectedTransport()
    try {
      const handleMsg = (msg: unknown) =>
        invokePrivate(t1.transport, 'handleEncryptedAppMessage', msg)

      // 1a. Resolve returns different proposalId -> UNCERTAIN + invalid_response
      const wrongIdCall = t1.transport.call('universal-skill-proposal.resolve.request', {
        input: { sessionId, proposalId, decision: 'confirm' },
      })
      await vi.waitFor(() => expect(getPendingIds(t1.transport)).toHaveLength(1))
      const req1 = getPendingIds(t1.transport)[0]!
      handleMsg({
        kind: 'rpc.response',
        requestId: req1,
        ok: true,
        value: { proposal: { ...baseSummary, id: otherProposalId } },
      })
      expect(await wrongIdCall).toMatchObject({
        ok: false,
        error: { code: 'UNCERTAIN', remoteFailure: 'invalid_response' },
      })

      // 1b. Resolve confirm returns contradicting status 'declined' -> UNCERTAIN + invalid_response
      const wrongStatusCall = t1.transport.call('universal-skill-proposal.resolve.request', {
        input: { sessionId, proposalId, decision: 'confirm' },
      })
      await vi.waitFor(() => expect(getPendingIds(t1.transport)).toHaveLength(1))
      const req2 = getPendingIds(t1.transport)[0]!
      handleMsg({
        kind: 'rpc.response',
        requestId: req2,
        ok: true,
        value: { proposal: { ...baseSummary, status: 'declined' } },
      })
      expect(await wrongStatusCall).toMatchObject({
        ok: false,
        error: { code: 'UNCERTAIN', remoteFailure: 'invalid_response' },
      })

      // 1c. Read returns wrong sessionId -> RUNTIME_UNAVAILABLE + invalid_response
      const wrongSessionRead = t1.transport.call('universal-skill-proposal.read.request', {
        input: { sessionId, proposalId },
      })
      await vi.waitFor(() => expect(getPendingIds(t1.transport)).toHaveLength(1))
      const req3 = getPendingIds(t1.transport)[0]!
      handleMsg({
        kind: 'rpc.response',
        requestId: req3,
        ok: true,
        value: {
          proposal: {
            ...baseSummary,
            sessionId: otherSessionId,
            status: 'pending',
            resolvedAt: null,
          },
          currentContent: null,
          proposedContent: '# Skill\n',
          findings: [],
          hasSupportingFiles: false,
        },
      })
      expect(await wrongSessionRead).toMatchObject({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', remoteFailure: 'invalid_response' },
      })

      // 1d. Valid matching confirm response succeeds
      const okCall = t1.transport.call('universal-skill-proposal.resolve.request', {
        input: { sessionId, proposalId, decision: 'confirm' },
      })
      await vi.waitFor(() => expect(getPendingIds(t1.transport)).toHaveLength(1))
      const req4 = getPendingIds(t1.transport)[0]!
      handleMsg({
        kind: 'rpc.response',
        requestId: req4,
        ok: true,
        value: { proposal: baseSummary },
      })
      expect(await okCall).toMatchObject({
        ok: true,
        value: { proposal: { id: proposalId, status: 'applied' } },
      })
    } finally {
      t1.transport.dispose()
    }

    // 2. Disconnect while queued in sendChain BEFORE first frame encrypt/send -> RUNTIME_UNAVAILABLE & 0 frames
    const t2 = createConnectedTransport()
    try {
      const unblockQueue = Promise.withResolvers<void>()
      Reflect.set(getQueueObject(t2.transport), 'sendChain', unblockQueue.promise)
      const queuedResolve = t2.transport.call('universal-skill-proposal.resolve.request', {
        input: { sessionId, proposalId, decision: 'confirm' },
      })
      await vi.waitFor(() => expect(getPendingIds(t2.transport)).toHaveLength(1))
      // Disconnect before queue releases
      t2.fakeWs.readyState = WebSocket.CLOSED
      Reflect.set(t2.transport, 'socketEpoch', 2)
      Reflect.set(t2.transport, 'ws', undefined)
      Reflect.set(t2.transport, 'channel', undefined)
      invokePrivate(t2.transport, 'rejectAllPending')
      expect(await queuedResolve).toMatchObject({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', remoteFailure: 'connection_lost' },
      })
      expect(t2.sentFrames).toHaveLength(0)
      unblockQueue.resolve()
      await awaitSendChain(t2.transport)
      expect(t2.sentFrames).toHaveLength(0)
    } finally {
      t2.transport.dispose()
    }

    // 3. Disconnect AFTER first frame is submitted over wire -> UNCERTAIN
    const t3 = createConnectedTransport()
    try {
      const sentResolve = t3.transport.call('universal-skill-proposal.resolve.request', {
        input: { sessionId, proposalId, decision: 'confirm' },
      })
      await vi.waitFor(() => expect(t3.sentFrames.length).toBeGreaterThanOrEqual(1))
      invokePrivate(t3.transport, 'rejectAllPending')
      expect(await sentResolve).toMatchObject({
        ok: false,
        error: { code: 'UNCERTAIN', remoteFailure: 'connection_lost' },
      })
    } finally {
      t3.transport.dispose()
    }
  })
})
