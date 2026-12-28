import { describe, expect, it, vi } from 'vitest'

import { validateRemoteWorkspaceRelativePath } from '@pact/contracts'

import {
  ActiveHostRouter,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  deriveDeviceId,
  deriveSessionKeys,
  encodeAndEncryptLogicalMessage,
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
    const mockTransport: Pick<RemoteClientTransport, 'call'> = {
      call: async (_method, payload) => {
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
    }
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
    const mockTransport: Pick<RemoteClientTransport, 'call'> = {
      call: async (_method, payload) => {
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
    }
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
      'workspace-symbol.definitions.request',
    ] as const) {
      expect(REMOTE_MEDIA_TIMEOUT_METHODS.has(method)).toBe(true)
    }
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
    expect(REMOTE_MUTATION_METHODS.has('workspace-symbol.definitions.request')).toBe(false)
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
            mimeType: 'image/png',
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
})
