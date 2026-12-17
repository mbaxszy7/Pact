import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  conversationPageSchema,
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  REMOTE_ALLOWED_RPC_METHODS,
  remoteEncryptedAppMessageSchema,
  remoteImageWriteInputSchema,
  remoteRelayServerMessageSchema,
  remoteSessionHandshakeMessageSchema,
  type ConversationPatch,
  type RemoteHostCatalogEvent,
  type RemoteImageWriteInput,
  type SessionCatalogPushEvent,
} from '@pact/contracts'
import { diagnosticEventSchema, type DiagnosticEvent } from '@pact/contracts/diagnostics'
import { PactDatabase } from '@pact/persistence'
import { createRemoteRelayServer } from '@pact/remote-relay'
import {
  computeSessionTranscriptHash,
  createEphemeralX25519KeyPair,
  generateDeviceIdentity,
  randomNonce32,
  signRelayHostAuth,
  signTranscript,
} from '@pact/remote-relay/crypto'

import type { DefaultSessionSettings } from '../../../utility/default-session-settings/default-session-settings'
import type { UtilityProcessClient } from '../../utility-process/client'

import { SessionWorkspace } from '../../../utility/session-workspace/session-workspace'
import { type SecretStorageAdapter } from '../remote-host/remote-control-store'
import { RemoteHostService } from '../remote-host/remote-host-service'
import { sanitizeRuntimePreparationForRemote } from '../remote-host/remote-rpc-executor'
import { ActiveHostRouter, REMOTE_WORKSPACE_RPC_METHODS } from './active-host-router'
import {
  normalizeLegacyRemoteWireAppMessage,
  normalizeLegacyRemoteWireRpcValue,
  REMOTE_MEDIA_TIMEOUT_METHODS,
  REMOTE_MUTATION_METHODS,
  REMOTE_SEND_TIMEOUT_METHODS,
  RemoteClientTransport,
} from './remote-client-transport'
import { RemoteImageCache } from './remote-image-cache'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-remote-client-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

function stubUtility(overrides: Partial<UtilityProcessClient>): UtilityProcessClient {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal test double for UtilityProcessClient.
  return new Proxy(overrides, {
    get(target, prop) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop)
      return () =>
        Promise.resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'stub' } })
    },
  }) as unknown as UtilityProcessClient
}

const memStorage: SecretStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (t) => Buffer.from(t, 'utf8'),
  decryptString: (b) => b.toString('utf8'),
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) return true
    // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded short poll in tests.
    await new Promise((r) => setTimeout(r, 25))
  }
  return condition()
}

describe('B-P3 RemoteClientTransport, ActiveHostRouter & RemoteImageCache', () => {
  it('enforces single-source-of-truth RPC method allowlist consistency (F-1)', () => {
    for (const [clientKey, mapping] of Object.entries(REMOTE_WORKSPACE_RPC_METHODS)) {
      expect(
        REMOTE_ALLOWED_RPC_METHODS.has(mapping.rpc),
        `${clientKey} -> ${mapping.rpc} must exist in REMOTE_ALLOWED_RPC_METHODS`,
      ).toBe(true)
    }
    for (const method of REMOTE_MEDIA_TIMEOUT_METHODS) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(true)
    }
    for (const method of REMOTE_SEND_TIMEOUT_METHODS) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(true)
    }
  })

  it('evicts stalled RemoteImageCache entries immediately and reaps idle entries after TTL (F-6)', async () => {
    let now = 1_000
    const cache = new RemoteImageCache({ now: () => now })
    const IMAGE_ID = '33333333-3333-4333-8333-333333333333'
    const firstChunk = Buffer.alloc(32 * 1024, 0xaa)

    cache.admitFirstPart('host-1', 'sess-1', 'original', {
      imageId: IMAGE_ID,
      offset: 0,
      nextOffset: 32 * 1024,
      totalBytes: 1024 * 1024,
      mediaType: 'image/png',
      data: firstChunk.toString('base64'),
      hasMore: true,
    })
    expect(cache.getStats()).toEqual({ items: 1, bytes: 1024 * 1024 })

    // No prefetch chunk arrives -> wait times out and IMMEDIATELY evicts incomplete buffer
    const miss1 = await cache.readSlice({
      hostId: 'host-1',
      sessionId: 'sess-1',
      imageId: IMAGE_ID,
      variant: 'original',
      offset: 32 * 1024,
      waitMs: 40,
    })
    expect(miss1).toBeUndefined()
    expect(cache.getStats()).toEqual({ items: 0, bytes: 0 })

    // Subsequent slice misses in 0ms without blocking
    const startMs = Date.now()
    const miss2 = await cache.readSlice({
      hostId: 'host-1',
      sessionId: 'sess-1',
      imageId: IMAGE_ID,
      variant: 'original',
      offset: 64 * 1024,
      waitMs: 500,
    })
    expect(miss2).toBeUndefined()
    expect(Date.now() - startMs).toBeLessThan(80)

    // Late non-zero prefetch chunk after eviction MUST NOT re-allocate cache memory!
    cache.admitPrefetchChunk({
      hostId: 'host-1',
      sessionId: 'sess-1',
      imageId: IMAGE_ID,
      variant: 'original',
      offset: 64 * 1024,
      totalBytes: 1024 * 1024,
      mimeType: 'image/png',
      chunkBase64: firstChunk.toString('base64'),
      done: false,
    })
    expect(cache.getStats()).toEqual({ items: 0, bytes: 0 })

    // Complete entry expires cleanly after TTL, idempotent admitFirstPart preserves progress, and out-of-range offset returns undefined
    cache.admitFirstPart('host-1', 'sess-1', 'original', {
      imageId: IMAGE_ID,
      offset: 0,
      nextOffset: 32 * 1024,
      totalBytes: 64 * 1024,
      mediaType: 'image/png',
      data: firstChunk.toString('base64'),
      hasMore: true,
    })
    cache.admitPrefetchChunk({
      hostId: 'host-1',
      sessionId: 'sess-1',
      imageId: IMAGE_ID,
      variant: 'original',
      offset: 32 * 1024,
      totalBytes: 64 * 1024,
      mimeType: 'image/png',
      chunkBase64: firstChunk.toString('base64'),
      done: true,
    })
    // Re-opening offset 0 MUST keep prefetched 64 KiB bytes instead of regressing to 32 KiB
    cache.admitFirstPart('host-1', 'sess-1', 'original', {
      imageId: IMAGE_ID,
      offset: 0,
      nextOffset: 32 * 1024,
      totalBytes: 64 * 1024,
      mediaType: 'image/png',
      data: firstChunk.toString('base64'),
      hasMore: true,
    })
    const secondHalf = await cache.readSlice({
      hostId: 'host-1',
      sessionId: 'sess-1',
      imageId: IMAGE_ID,
      variant: 'original',
      offset: 32 * 1024,
      waitMs: 5,
    })
    expect(secondHalf?.nextOffset).toBe(64 * 1024)
    cache.clear()

    cache.admitFirstPart('host-1', 'sess-1', 'original', {
      imageId: IMAGE_ID,
      offset: 0,
      nextOffset: 32 * 1024,
      totalBytes: 32 * 1024,
      mediaType: 'image/png',
      data: firstChunk.toString('base64'),
      hasMore: false,
    })
    expect(cache.getStats().bytes).toBe(32 * 1024)
    expect(
      await cache.readSlice({
        hostId: 'host-1',
        sessionId: 'sess-1',
        imageId: IMAGE_ID,
        variant: 'original',
        offset: 64 * 1024,
      }),
    ).toBeUndefined()
    now += 61_000
    expect(cache.getStats()).toEqual({ items: 0, bytes: 0 })
    cache.clear()
  })

  it('browses remote catalog without hijacking local workspace, streams 256 KiB image prefetch, preserves business error codes & UNCERTAIN on drop, resyncs interests on reconnect, and disposes on clearRelay (F-1..F-5)', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'bp3-e2e-token',
    })
    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()

    const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
    const SESSION_ID = '22222222-2222-4222-8222-222222222222'
    const IMAGE_ID = '33333333-3333-4333-8333-333333333333'
    const NOW = '2026-12-10T01:30:00.000Z'

    const rawImage = Buffer.alloc(100 * 1024, 0x5a)
    let hostImageReadCalls = 0
    let stallPendingSend: (() => void) | undefined
    let receivedDefaultSettingsAgents: string[] | undefined

    const hostUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
      getRuntimePreparation: async () => ({
        ok: true,
        value: {
          firstUse: false,
          agents: [
            { agentId: 'claude', state: 'ready', checkedAt: NOW },
            { agentId: 'codex', state: 'ready', checkedAt: NOW },
            { agentId: 'agy', state: 'missing', checkedAt: NOW },
          ],
        },
      }),
      getDefaultSessionSettingsEditorState: async (agents) => {
        receivedDefaultSettingsAgents = agents
        return {
          ok: false,
          error: { code: 'WORKSPACE_CONFLICT', message: 'Simulated business conflict code.' },
        }
      },
      getProjectCatalog: async () => ({
        ok: true,
        value: {
          projects: [
            {
              id: PROJECT_ID,
              name: 'Pact',
              directoryPath: '/Users/studio/Pact',
              kind: 'git',
              createdAt: NOW,
            },
          ],
        },
      }),
      getSessionCatalog: async () => ({
        ok: true,
        value: { kind: 'page', projectId: PROJECT_ID, revision: 1, sessions: [] },
      }),
      readConversationImage: async (input) => {
        hostImageReadCalls += 1
        const start = input.offset
        const end = Math.min(rawImage.byteLength, start + 32 * 1024)
        return {
          ok: true,
          value: {
            imageId: IMAGE_ID,
            offset: start,
            nextOffset: end,
            totalBytes: rawImage.byteLength,
            mediaType: 'image/png',
            data: rawImage.subarray(start, end).toString('base64'),
            hasMore: end < rawImage.byteLength,
          },
        }
      },
      renameSession: async () =>
        new Promise((resolve) => {
          stallPendingSend = () =>
            resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'late' } })
        }),
    })

    let localRecoverCalled = 0
    let localPinCalled = 0
    let localPatchListener: ((patch: ConversationPatch, progress: boolean) => void) | undefined
    const clientUtility = stubUtility({
      subscribeConversation: (listener) => {
        localPatchListener = listener
        return () => {
          localPatchListener = undefined
        }
      },
      subscribeSessionCatalogPush: () => () => undefined,
      recoverSessionOrganization: async () => {
        localRecoverCalled += 1
        return { ok: true, value: { ready: true } }
      },
      setSessionPinned: async () => {
        localPinCalled += 1
        return { ok: false, error: { code: 'VALIDATION', message: 'local-pin-hit' } }
      },
    })

    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Mac Studio',
      powerSave: { start: () => 1, stop: () => undefined },
    })

    let routerRef: ActiveHostRouter | undefined
    let interestsResyncCount = 0
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'MacBook Air',
      powerSave: { start: () => 1, stop: () => undefined },
      onActiveHostChangeRequested: (hostId) =>
        routerRef ? routerRef.activateHost(hostId) : Promise.resolve(false),
      onHostDisconnectRequested: (hostId) => {
        routerRef?.disconnectHost(hostId)
      },
    })
    routerRef = new ActiveHostRouter(clientUtility, clientService, {
      onInterestsResyncNeeded: () => {
        interestsResyncCount += 1
      },
    })

    try {
      await hostService.saveRelaySettings({ relayUrl: relay.url, relayToken: 'bp3-e2e-token' })
      hostService.setHostEnabled(true)
      await clientService.saveRelaySettings({ relayUrl: relay.url, relayToken: 'bp3-e2e-token' })
      expect(await waitFor(() => hostService.getStatus().relayConnected)).toBe(true)

      const hostSnap = hostService.store.getSnapshot()
      const clientSnap = clientService.store.getSnapshot()
      hostService.store.upsertAuthorizedClient({
        deviceId: clientSnap.identity.deviceId,
        name: 'MacBook Air',
        platform: 'darwin',
        ed25519PublicKey: clientSnap.identity.ed25519PublicKey,
        x25519PublicKey: clientSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })
      clientService.store.upsertAddedHost({
        hostId: hostSnap.identity.deviceId,
        name: 'Mac Studio',
        platform: 'darwin',
        ed25519PublicKey: hostSnap.identity.ed25519PublicKey,
        x25519PublicKey: hostSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })

      // F-2: Browsing remote host catalog MUST NOT hijack active local workspace!
      let localPatchesDelivered = 0
      const routed = routerRef.createRoutedWorkspaceClient()
      const unsub = routed.subscribeConversation(() => {
        localPatchesDelivered += 1
      })

      const catalogRes = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(catalogRes.ok).toBe(true)
      const catalogVal = catalogRes.ok ? catalogRes.value : undefined
      expect(catalogVal?.projects).toHaveLength(1)
      expect(catalogVal?.projects[0]?.name).toBe('Pact')
      expect(catalogVal?.readyAgents).toEqual(['claude', 'codex'])
      expect(routerRef.getActiveHostId()).toBeNull()
      expect(clientService.getStatus().activeHost.kind).toBe('local')
      expect(routerRef.hasActiveTransport()).toBe(true)
      // Settings Card 2 accurately reflects live preview transport status while local workspace stays active
      expect(clientService.getStatus().addedHosts[0]?.connectionState).toBe('connected')

      // R2-F1: Disconnecting a sidebar-browsed host while still on local workspace MUST tear down its preview transport!
      await clientService.disconnectHost(hostSnap.identity.deviceId)
      expect(routerRef.hasActiveTransport()).toBe(false)
      expect(clientService.getStatus().addedHosts[0]?.connectionState).toBe('disconnected')

      // Re-reading catalog rebuilds transport cleanly
      const catalogRes2 = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(catalogRes2.ok).toBe(true)
      expect(routerRef.getActiveHostId()).toBeNull()

      // Local patch stream remains uninterrupted while browsing remote catalog
      const samplePatch: ConversationPatch = {
        version: 'conversation-patch-v1',
        observation: { incarnation: PROJECT_ID, sequence: 1 },
        sessionId: SESSION_ID,
        session: {
          id: SESSION_ID,
          title: 'Local Session',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: false,
          updatedAt: NOW,
        },
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      }
      localPatchListener?.(samplePatch, false)
      expect(localPatchesDelivered).toBe(1)

      // Explicitly activate remote host -> resyncs interests
      const resyncBeforeActivate = interestsResyncCount
      expect(await routerRef.activateHost(hostSnap.identity.deviceId)).toBe(true)
      expect(routerRef.getActiveHostId()).toBe(hostSnap.identity.deviceId)
      expect(interestsResyncCount).toBeGreaterThan(resyncBeforeActivate)

      // Local sidebar organization actions MUST hit local Utility even while remote workspace is active!
      const pinRes = await routed.setSessionPinned({
        sessionId: SESSION_ID,
        pinned: true,
      })
      expect(localPinCalled).toBe(1)
      expect(pinRes.ok ? undefined : pinRes.error.message).toBe('local-pin-hit')

      // F-1 + F-5: getDefaultSessionSettingsEditorState wraps { requestedAgents } AND preserves WORKSPACE_CONFLICT code
      const defRes = await routed.getDefaultSessionSettingsEditorState(['claude'])
      expect(receivedDefaultSettingsAgents).toEqual(['claude'])
      expect(defRes.ok).toBe(false)
      expect(defRes.ok ? undefined : defRes.error.code).toBe('WORKSPACE_CONFLICT')

      // 100 KiB original image streaming prefetch over AES-256-GCM
      const assembled: Buffer[] = []
      let offset = 0
      while (offset < rawImage.byteLength) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Ordered image slice reads.
        const part = await routed.readConversationImage(
          { sessionId: SESSION_ID, imageId: IMAGE_ID, offset, variant: 'original' },
          '44444444-4444-4444-8444-444444444444',
        )
        expect(part.ok).toBe(true)
        if (!part.ok) break
        assembled.push(Buffer.from(part.value.data, 'base64'))
        offset = part.value.nextOffset
        if (!part.value.hasMore) break
      }
      expect(Buffer.concat(assembled).equals(rawImage)).toBe(true)
      expect(hostImageReadCalls).toBe(4)

      // F-5: In-flight RPC interrupted by Host disconnect returns UNCERTAIN (not RUNTIME_UNAVAILABLE)
      const inFlightPromise = routed.renameSession({ sessionId: SESSION_ID, title: 'Renamed' })
      expect(await waitFor(() => stallPendingSend !== undefined)).toBe(true)
      hostService.setHostEnabled(false)
      const droppedRes = await inFlightPromise
      expect(droppedRes.ok).toBe(false)
      expect(droppedRes.ok ? undefined : droppedRes.error.code).toBe('UNCERTAIN')
      stallPendingSend?.()

      // Remote disconnect NEVER calls local recoverSessionOrganization
      const rec = await routed.recoverSessionOrganization()
      expect(rec.ok).toBe(true)
      expect(localRecoverCalled).toBe(0)

      // F-3: Re-enabling Host causes automatic Client reconnect and triggers interests resync!
      const resyncBeforeReconnect = interestsResyncCount
      hostService.setHostEnabled(true)
      expect(
        await waitFor(
          () =>
            clientService.getStatus().activeHost.connectionState === 'connected' &&
            interestsResyncCount > resyncBeforeReconnect,
          6_000,
        ),
      ).toBe(true)

      // F-2: clearRelaySettings immediately disposes active transport, returns UNCERTAIN for in-flight write, & resets activeHost to 'local'
      let releaseSecondStall: (() => void) | undefined
      stallPendingSend = undefined
      const inFlightBeforeDispose = routed.renameSession({ sessionId: SESSION_ID, title: 'Race' })
      expect(
        await waitFor(() => {
          releaseSecondStall = stallPendingSend
          return releaseSecondStall !== undefined
        }),
      ).toBe(true)
      clientService.clearRelaySettings()
      const disposeRes = await inFlightBeforeDispose
      expect(disposeRes.ok).toBe(false)
      expect(disposeRes.ok ? undefined : disposeRes.error.code).toBe('UNCERTAIN')
      releaseSecondStall?.()
      expect(routerRef.getActiveHostId()).toBeNull()
      expect(routerRef.hasActiveTransport()).toBe(false)
      expect(clientService.getStatus().activeHost.hostKey).toBe('local')

      unsub()
    } finally {
      routerRef.dispose()
      clientService.dispose()
      hostService.dispose()
      await relay.close()
    }
  })

  it('rejects spoofed relayOrigin and stale hostHello timestamps during handshake (F-5)', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayOrigin: 'wss://evil-relay.example.com/v1',
    })
    const hostIdentity = generateDeviceIdentity()
    const clientIdentity = generateDeviceIdentity()
    const states: string[] = []
    const transport = new RemoteClientTransport({
      host: {
        hostId: hostIdentity.deviceId,
        name: 'Spoofed Host',
        platform: 'darwin',
        ed25519PublicKey: hostIdentity.ed25519PublicKey,
        x25519PublicKey: hostIdentity.x25519PublicKey,
        pairedAt: '2026-12-10T01:30:00.000Z',
        connectionState: 'disconnected',
      },
      relayUrl: relay.url,
      clientIdentity,
      onStateChange: (s) => states.push(s),
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })

    try {
      const ok = await transport.waitUntilConnected(2_000)
      expect(ok).toBe(false)
      expect(states).toContain('error')
    } finally {
      transport.dispose()
      await relay.close()
    }

    // Stale hostHello timestamp (> 120s skew) must also be rejected!
    const relay2 = await createRemoteRelayServer({ host: '127.0.0.1', port: 0 })
    const hostWs = new globalThis.WebSocket(relay2.url)
    let hostRegistered = false
    hostWs.addEventListener('message', (ev) => {
      const parsedMsg = remoteRelayServerMessageSchema.safeParse(JSON.parse(String(ev.data)))
      if (!parsedMsg.success) return
      const msg = parsedMsg.data
      if (msg.type === 'relay.challenge') {
        const ts = Date.now()
        hostWs.send(
          JSON.stringify({
            type: 'relay.host_register',
            version: 1,
            hostId: hostIdentity.deviceId,
            ed25519PublicKey: hostIdentity.ed25519PublicKey,
            timestampMs: ts,
            signature: signRelayHostAuth(hostIdentity.ed25519PrivateKeyDer, {
              relayOrigin: msg.relayOrigin,
              timestampMs: ts,
              challenge: msg.challenge,
            }),
          }),
        )
      } else if (msg.type === 'relay.host_registered') {
        hostRegistered = true
      } else if (msg.type === 'relay.client_connected') {
        const parsedHello = remoteSessionHandshakeMessageSchema.safeParse(JSON.parse(msg.payload))
        if (!parsedHello.success || parsedHello.data.kind !== 'session.client_hello') return
        const hello = parsedHello.data
        const hostEph = createEphemeralX25519KeyPair()
        const hostNonce = randomNonce32()
        const staleTs = Date.now() - 300_000 // 5 minutes stale!
        const th = computeSessionTranscriptHash({
          relayOrigin: relay2.url,
          hostId: hostIdentity.deviceId,
          clientId: clientIdentity.deviceId,
          hostEphemeralPublicKey: hostEph.publicKey,
          clientEphemeralPublicKey: hello.clientEphemeralPublicKey,
          hostNonce,
          clientNonce: hello.clientNonce,
          clientTimestampMs: hello.timestampMs,
          hostTimestampMs: staleTs,
        })
        hostWs.send(
          JSON.stringify({
            type: 'relay.frame',
            peerId: msg.peerId,
            payload: JSON.stringify({
              kind: 'session.host_hello',
              version: 1,
              hostId: hostIdentity.deviceId,
              clientId: clientIdentity.deviceId,
              hostEphemeralPublicKey: hostEph.publicKey,
              hostNonce,
              timestampMs: staleTs,
              hostSignature: signTranscript(
                hostIdentity.ed25519PrivateKeyDer,
                'pact-session-host-v1',
                th,
              ),
            }),
          }),
        )
      }
    })
    expect(await waitFor(() => hostRegistered)).toBe(true)

    const transport2 = new RemoteClientTransport({
      host: {
        hostId: hostIdentity.deviceId,
        name: 'Stale Clock Host',
        platform: 'darwin',
        ed25519PublicKey: hostIdentity.ed25519PublicKey,
        x25519PublicKey: hostIdentity.x25519PublicKey,
        pairedAt: '2026-12-10T01:30:00.000Z',
        connectionState: 'disconnected',
      },
      relayUrl: relay2.url,
      clientIdentity,
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })

    try {
      const ok = await transport2.waitUntilConnected(600)
      expect(ok).toBe(false)
      expect(transport2.getState()).not.toBe('connected')
    } finally {
      transport2.dispose()
      hostWs.close(1000)
      await relay2.close()
    }
  })

  it('halts auto-reconnect on Host explicit disconnect (4003), paginates >5 sessions and >12 projects, and fails on page error', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'bp3-4003-token',
    })
    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const NOW = '2026-12-10T01:30:00.000Z'

    const projects = Array.from({ length: 14 }, (_, i) => ({
      id: `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`,
      name: `Proj-${String(i + 1)}`,
      directoryPath: `/Users/studio/proj-${String(i + 1)}`,
      kind: 'git' as const,
      createdAt: NOW,
    }))
    let failCatalogPage = false
    const makeSession = (projectId: string, idx: number) => ({
      id: `22222222-2222-4222-8222-${projectId.slice(-4)}${String(idx).padStart(8, '0')}`,
      projectId,
      title: `Session ${String(idx)}`,
      titleSource: 'user' as const,
      status: 'idle' as const,
      activity: { state: 'idle' as const },
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: {
          agentId: 'claude' as const,
          model: null,
          effort: null,
          permissionMode: 'ask' as const,
        },
        roles: [
          {
            id: BUILTIN_ADVISOR_ROLE_ID,
            slug: 'advisor',
            isBuiltin: true,
            displayName: 'Advisor',
            specialty: 'Review',
            capability: 'read_only' as const,
            agentId: 'codex' as const,
            model: null,
            effort: null,
            instructions: '',
            position: 0,
            definitionRevision: 1,
          },
        ],
      },
      createdAt: NOW,
      updatedAt: NOW,
    })

    let hostReadinessListener:
      | ((event: { readonly agentId?: 'claude' | 'codex' | 'agy' }) => void)
      | undefined
    const hostUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: (listener) => {
        hostReadinessListener = listener
        return () => {
          hostReadinessListener = undefined
        }
      },
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
      getRuntimePreparation: async () => ({
        ok: true,
        value: { firstUse: false, agents: [{ agentId: 'claude', state: 'ready', checkedAt: NOW }] },
      }),
      getProjectCatalog: async () => ({ ok: true, value: { projects } }),
      renameSession: async () => ({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Host utility crashed after commit' },
      }),
      writeConversationImage: async (input) => {
        const imageId = '99999999-9999-4999-8999-000000000099'
        if (input.type === 'begin') {
          return { ok: true, value: { imageId, offset: 0, ready: false } }
        }
        if (input.type === 'append') {
          const chunkLen = Buffer.from(input.data, 'base64').length
          return {
            ok: true,
            value: { imageId: input.imageId, offset: input.offset + chunkLen, ready: false },
          }
        }
        if (input.type === 'seal') {
          return {
            ok: true,
            value: {
              imageId: input.imageId,
              offset: 4,
              ready: true,
              image: {
                id: input.imageId,
                name: 'picked.png',
                mediaType: 'image/png' as const,
                bytes: 4,
                width: 1,
                height: 1,
                sha256: 'a'.repeat(64),
              },
            },
          }
        }
        return { ok: true, value: { imageId: input.imageId, offset: 0, ready: false } }
      },
      getSessionCatalog: async (input) => {
        if (failCatalogPage) {
          return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'page-failed' } }
        }
        // Project 1 has 6 sessions across 2 pages; Project 14 has 1 session
        if (input.projectId === projects[0]!.id) {
          if (!input.cursor) {
            return {
              ok: true,
              value: {
                kind: 'page',
                projectId: input.projectId,
                revision: 1,
                sessions: Array.from({ length: 5 }, (_, idx) =>
                  makeSession(input.projectId, idx + 1),
                ),
                nextCursor: {
                  projectId: input.projectId,
                  revision: 1,
                  createdAt: NOW,
                  id: makeSession(input.projectId, 5).id,
                },
              },
            }
          }
          return {
            ok: true,
            value: {
              kind: 'page',
              projectId: input.projectId,
              revision: 1,
              sessions: [makeSession(input.projectId, 6)],
            },
          }
        }
        if (input.projectId === projects[13]!.id) {
          return {
            ok: true,
            value: {
              kind: 'page',
              projectId: input.projectId,
              revision: 1,
              sessions: [makeSession(input.projectId, 1)],
            },
          }
        }
        return {
          ok: true,
          value: { kind: 'page', projectId: input.projectId, revision: 1, sessions: [] },
        }
      },
    })

    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })
    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: memStorage,
      powerSave: { start: () => 1, stop: () => undefined },
    })
    let routerRef: ActiveHostRouter | undefined
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      powerSave: { start: () => 1, stop: () => undefined },
      onActiveHostChangeRequested: (hostId) =>
        routerRef ? routerRef.activateHost(hostId) : Promise.resolve(false),
    })
    routerRef = new ActiveHostRouter(clientUtility, clientService)

    try {
      await hostService.saveRelaySettings({ relayUrl: relay.url, relayToken: 'bp3-4003-token' })
      hostService.setHostEnabled(true)
      await clientService.saveRelaySettings({ relayUrl: relay.url, relayToken: 'bp3-4003-token' })
      expect(await waitFor(() => hostService.getStatus().relayConnected)).toBe(true)

      const hostSnap = hostService.store.getSnapshot()
      const clientSnap = clientService.store.getSnapshot()
      hostService.store.upsertAuthorizedClient({
        deviceId: clientSnap.identity.deviceId,
        name: 'Client',
        platform: 'darwin',
        ed25519PublicKey: clientSnap.identity.ed25519PublicKey,
        x25519PublicKey: clientSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })
      clientService.store.upsertAddedHost({
        hostId: hostSnap.identity.deviceId,
        name: 'Host',
        platform: 'darwin',
        ed25519PublicKey: hostSnap.identity.ed25519PublicKey,
        x25519PublicKey: hostSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })

      // 1. Paginates all 6 sessions of Project 1 AND the 14th project's session
      const catalog = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(catalog.ok).toBe(true)
      const catalogVal = catalog.ok ? catalog.value : undefined
      expect(catalogVal?.projects).toHaveLength(14)
      expect(catalogVal?.sessions.filter((s) => s.projectId === projects[0]!.id)).toHaveLength(6)
      expect(catalogVal?.sessions.filter((s) => s.projectId === projects[13]!.id)).toHaveLength(1)

      // 2. Session page failure surfaces error instead of empty projects
      failCatalogPage = true
      const failedCatalog = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(failedCatalog.ok).toBe(false)
      failCatalogPage = false

      // 2b. Remote mutation returning RUNTIME_UNAVAILABLE from Host Utility normalizes to UNCERTAIN
      expect(await routerRef.activateHost(hostSnap.identity.deviceId)).toBe(true)
      const routed = routerRef.createRoutedWorkspaceClient()
      const renameRes = await routed.renameSession({
        sessionId: makeSession(projects[0]!.id, 1).id,
        title: 'Renamed',
      })
      expect(renameRes).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })

      // 2c. Remote chooseConversationImages reads Client local file and uploads chunks via E2EE
      const pickedPng = join(clientDir, 'picked.png')
      await writeFile(pickedPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const chosenRes = await routed.chooseConversationImages(
        makeSession(projects[0]!.id, 1).id,
        [pickedPng],
        '11111111-1111-4111-8111-111111111111',
      )
      expect(chosenRes).toMatchObject({
        ok: true,
        value: [{ id: '99999999-9999-4999-8999-000000000099', name: 'picked.png' }],
      })

      // 3. S2-9: Host runtimePreparationInvalidated pushes over E2EE relay to ActiveHostRouter
      //    (e.g. CLI recovered to ready with zero conversation patches).
      expect(
        await waitFor(() =>
          hostService.getStatus().authorizedClients.some((c) => c.connected === true),
        ),
      ).toBe(true)
      const remoteInvalidations: Array<{ agentId?: string | undefined }> = []
      const unsubRemotePrep = routed.subscribeRuntimePreparationInvalidated!((ev) => {
        remoteInvalidations.push(ev)
      })
      hostReadinessListener?.({ agentId: 'claude' })
      expect(await waitFor(() => remoteInvalidations.some((ev) => ev.agentId === 'claude'))).toBe(
        true,
      )
      // R2-2-9: Host-to-Client reconnect triggers a coalesced readiness resync (`{}`) on active host.
      remoteInvalidations.length = 0
      const activeTransport: unknown = Reflect.get(routerRef, 'activeTransport')
      const onConnectedFn: unknown =
        activeTransport && typeof activeTransport === 'object'
          ? Reflect.get(activeTransport, 'onConnected')
          : undefined
      expect(typeof onConnectedFn).toBe('function')
      if (typeof onConnectedFn === 'function') {
        Reflect.apply(onConnectedFn, activeTransport, [])
      }
      expect(await waitFor(() => remoteInvalidations.length > 0)).toBe(true)
      unsubRemotePrep()

      // 4. Explicit Host disconnectClient (4003) moves Client to 'disconnected' and halts auto-reconnect

      hostService.disconnectClient(clientSnap.identity.deviceId)
      expect(
        await waitFor(
          () => clientService.getStatus().activeHost.connectionState === 'disconnected',
        ),
      ).toBe(true)

      // Wait >1.3s (past the 1s base reconnect delay) and confirm Client did NOT auto-reconnect!
      await new Promise((r) => setTimeout(r, 1_300))
      expect(clientService.getStatus().activeHost.connectionState).toBe('disconnected')
      expect(hostService.getStatus().authorizedClients.some((c) => c.connected === true)).toBe(
        false,
      )
    } finally {
      routerRef.dispose()
      clientService.dispose()
      hostService.dispose()
      await relay.close()
    }
  })

  it('R5-2B-6 & R5-2B-7: strips host paths in sanitizeRuntimePreparationForRemote and enforces expectedHostKey conflict on ActiveHostRouter', async () => {
    const now = new Date().toISOString()
    const sanitized = sanitizeRuntimePreparationForRemote({
      firstUse: false,
      agents: [
        {
          agentId: 'claude',
          state: 'cannot_verify',
          executablePath: 'C:\\Users\\Alice\\claude.exe',
          version: '2.1.272 (/Users/alice/.local/bin/claude)',
          agentInfoVersion: 'acp-host /opt/secret/agy 1.2.3',
          detail:
            "EACCES: permission denied, scandir 'C:\\Users\\Alice\\AppData\\Local\\Claude-Data'",
          checkedAt: now,
        },
      ],
    })
    expect(sanitized.agents[0]?.executablePath).toBeUndefined()
    expect(sanitized.agents[0]?.version).toBe('2.1.272')
    expect(sanitized.agents[0]?.agentInfoVersion).toBe('1.2.3')
    expect(sanitized.agents[0]?.detail).not.toContain('Alice')
    expect(sanitized.agents[0]?.detail).not.toContain('Claude-Data')

    const seenInputs: unknown[] = []
    const localUtility = stubUtility({
      getRuntimePreparation: async (input) => {
        seenInputs.push(input)
        return { ok: true, value: { firstUse: false, agents: [] } }
      },
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })
    const clientDir = await makeTempDir()
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: localUtility,
      secretStorage: memStorage,
      powerSave: { start: () => 1, stop: () => undefined },
    })
    const router = new ActiveHostRouter(localUtility, clientService)
    try {
      const routed = router.createRoutedWorkspaceClient()
      const mismatch = await routed.getRuntimePreparation({ expectedHostKey: 'remote:host-B' })
      expect(mismatch).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(seenInputs).toHaveLength(0)

      const matched = await routed.getRuntimePreparation({ expectedHostKey: 'local' })
      expect(matched).toMatchObject({ ok: true })
      expect(seenInputs).toEqual([undefined])

      // R7-2B-7: Background remote catalog preview (which does NOT switch active workspace)
      // must NOT cause an in-flight local `getRuntimePreparation` to fail with `CONFLICT`.
      let releaseLocalPrep!: () => void
      const slowLocalUtility = stubUtility({
        getRuntimePreparation: async () => {
          await new Promise<void>((resolve) => {
            releaseLocalPrep = resolve
          })
          return { ok: true, value: { firstUse: false, agents: [] } }
        },
        subscribeConversation: () => () => undefined,
        subscribeSessionCatalogPush: () => () => undefined,
      })
      const r7Router = new ActiveHostRouter(slowLocalUtility, clientService)
      try {
        const r7Routed = r7Router.createRoutedWorkspaceClient()
        const inFlight = r7Routed.getRuntimePreparation({ expectedHostKey: 'local' })
        // Trigger a failed catalog preview (touches relay/catalog path without activating workspace)
        await r7Router.readRemoteHostCatalog('non-existent-preview-host')
        releaseLocalPrep()
        expect(await inFlight).toMatchObject({ ok: true })
      } finally {
        r7Router.dispose()
      }
    } finally {
      router.dispose()
      clientService.dispose()
    }
  })

  it('forwards remote session activity transitions and catalog pushes via subscribeRemoteHostCatalog without polluting local sidebar streams', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'remote-catalog-sync-token',
    })
    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
    const SESSION_ID = '22222222-2222-4222-8222-222222222222'
    const NOW = '2026-12-12T06:00:00.000Z'

    let hostPatchListener: ((patch: ConversationPatch, progress: boolean) => void) | undefined
    let hostCatalogPushListener: ((event: SessionCatalogPushEvent) => void) | undefined
    const hostUtility = stubUtility({
      subscribeConversation: (listener) => {
        hostPatchListener = listener
        return () => {
          hostPatchListener = undefined
        }
      },
      subscribeSessionCatalogPush: (listener) => {
        hostCatalogPushListener = listener
        return () => {
          hostCatalogPushListener = undefined
        }
      },
      getRuntimePreparation: async () => ({
        ok: true,
        value: {
          firstUse: false,
          agents: [{ agentId: 'claude', state: 'ready', checkedAt: NOW }],
        },
      }),
      getProjectCatalog: async () => ({
        ok: true,
        value: {
          projects: [
            {
              id: PROJECT_ID,
              name: 'Pact',
              directoryPath: '/Users/studio/Pact',
              kind: 'git',
              createdAt: NOW,
            },
          ],
        },
      }),
      getSessionCatalog: async () => ({
        ok: true,
        value: { kind: 'page', projectId: PROJECT_ID, revision: 1, sessions: [] },
      }),
    })

    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })

    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Workstation-Win',
      powerSave: { start: () => 1, stop: () => undefined },
    })

    let routerRef: ActiveHostRouter | undefined
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'MacBook',
      powerSave: { start: () => 1, stop: () => undefined },
      onActiveHostChangeRequested: (hostId) =>
        routerRef ? routerRef.activateHost(hostId) : Promise.resolve(false),
      onHostDisconnectRequested: (hostId) => {
        routerRef?.disconnectHost(hostId)
      },
    })
    routerRef = new ActiveHostRouter(clientUtility, clientService)

    try {
      await hostService.saveRelaySettings({
        relayUrl: relay.url,
        relayToken: 'remote-catalog-sync-token',
      })
      hostService.setHostEnabled(true)
      await clientService.saveRelaySettings({
        relayUrl: relay.url,
        relayToken: 'remote-catalog-sync-token',
      })
      expect(await waitFor(() => hostService.getStatus().relayConnected)).toBe(true)

      const hostSnap = hostService.store.getSnapshot()
      const clientSnap = clientService.store.getSnapshot()
      hostService.store.upsertAuthorizedClient({
        deviceId: clientSnap.identity.deviceId,
        name: 'MacBook',
        platform: 'darwin',
        ed25519PublicKey: clientSnap.identity.ed25519PublicKey,
        x25519PublicKey: clientSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })
      clientService.store.upsertAddedHost({
        hostId: hostSnap.identity.deviceId,
        name: 'Workstation-Win',
        platform: 'win32',
        ed25519PublicKey: hostSnap.identity.ed25519PublicKey,
        x25519PublicKey: hostSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })

      const routed = routerRef.createRoutedWorkspaceClient()
      const localCatalogEvents: SessionCatalogPushEvent[] = []
      const localConversationPatches: ConversationPatch[] = []
      const remoteCatalogEvents: RemoteHostCatalogEvent[] = []
      const unsubLocalCat = routed.subscribeSessionCatalogPush?.((event) => {
        localCatalogEvents.push(event)
      })
      const unsubLocalConv = routed.subscribeConversation((patch) => {
        localConversationPatches.push(patch)
      })
      const unsubRemoteCat = routerRef.subscribeRemoteHostCatalog((event) => {
        remoteCatalogEvents.push(event)
      })

      // Open preview transport while local workspace remains active (activeHostId === null).
      const catalogRes = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(catalogRes.ok).toBe(true)
      expect(routerRef.getActiveHostId()).toBeNull()

      // Remote host finishes a turn (working -> idle): non-progress patch MUST reach remote catalog
      // subscribers immediately even while viewing local workspace, WITHOUT polluting local streams!
      hostPatchListener?.(
        {
          version: 'conversation-patch-v1',
          observation: { incarnation: PROJECT_ID, sequence: 10 },
          sessionId: SESSION_ID,
          session: {
            id: SESSION_ID,
            title: 'Remote Session',
            titleSource: 'user',
            status: 'idle',
            activity: { state: 'idle' },
            hasUnread: true,
            updatedAt: '2026-12-12T06:00:01.000Z',
          },
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
        },
        false,
      )
      hostCatalogPushListener?.({
        kind: 'session-deleted',
        sessionId: '55555555-5555-4555-8555-555555555555',
        projectId: PROJECT_ID,
        revision: 2,
      })

      expect(
        await waitFor(
          () =>
            remoteCatalogEvents.some(
              (ev) => ev.kind === 'session-patch' && ev.session.activity.state === 'idle',
            ) &&
            remoteCatalogEvents.some(
              (ev) => ev.kind === 'catalog-push' && ev.event.kind === 'session-deleted',
            ),
          4_000,
        ),
      ).toBe(true)
      expect(localCatalogEvents).toHaveLength(0)
      expect(localConversationPatches).toHaveLength(0)
      expect(remoteCatalogEvents.every((ev) => ev.hostId === hostSnap.identity.deviceId)).toBe(true)

      unsubLocalCat?.()
      unsubLocalConv()
      unsubRemoteCat()
    } finally {
      routerRef.dispose()
      clientService.dispose()
      hostService.dispose()
      await relay.close()
    }
  })

  it('normalizes legacy remote host outcomeKind=verified to done across conversation.get, patch RPCs, and push messages', async () => {
    const clientIdentity = generateDeviceIdentity()
    const hostIdentity = generateDeviceIdentity()
    const transport = new RemoteClientTransport({
      relayUrl: 'wss://relay.example.invalid/ws',
      relayToken: 'test-token',
      clientIdentity,
      host: {
        hostId: hostIdentity.deviceId,
        name: 'LegacyWinHost',
        platform: 'win32',
        ed25519PublicKey: hostIdentity.ed25519PublicKey,
        x25519PublicKey: hostIdentity.x25519PublicKey,
        pairedAt: '2026-12-12T10:00:00.000Z',
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })

    const sessionId = '22222222-2222-4222-8222-222222222222'
    const runId = '33333333-3333-4333-8333-333333333333'
    const msgId = '44444444-4444-4444-8444-444444444444'
    const now = '2026-12-12T10:00:00.000Z'
    const legacyDelegation = {
      id: '55555555-5555-4555-8555-555555555555',
      sessionId,
      rootUserMessageId: msgId,
      parentRunId: runId,
      turnSequenceOrdinal: 1,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Chief Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      goal: 'Inspect logs',
      doneCriteria: 'Summarize findings',
      status: 'completed',
      outcomeKind: 'verified',
      createdAt: now,
      updatedAt: now,
    }

    const pendingRpcs: unknown = Reflect.get(transport, 'pendingRpcs')
    const handleMsg: unknown = Reflect.get(transport, 'handleEncryptedAppMessage')
    if (!(pendingRpcs instanceof Map) || typeof handleMsg !== 'function') {
      throw new Error('expected RemoteClientTransport internals')
    }

    const resolveRpc = async (method: string, rawValue: unknown) =>
      await new Promise<{ ok: boolean; value?: unknown }>((resolve) => {
        const requestId = `req-${method}`
        const timer = setTimeout(() => undefined, 10_000)
        pendingRpcs.set(requestId, { method, resolve, timer })
        Reflect.apply(handleMsg, transport, [
          { kind: 'rpc.response', requestId, ok: true, value: rawValue },
        ])
      })

    // 1. conversation.get.request (ConversationPage) normalizes legacy 'verified' -> 'done'
    const pageRes = await resolveRpc('conversation.get.request', {
      scope: 'messages',
      sessionId,
      observation: { incarnation: runId, sequence: 1 },
      header: {
        session: {
          id: sessionId,
          title: 'Legacy',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: false,
          updatedAt: now,
        },
        commentsRevision: 0,
        delegations: [legacyDelegation],
      },
      messages: [],
      runs: [],
      pageDelegations: [legacyDelegation],
      terminalPreStartDelegations: [legacyDelegation],
      hasOlder: false,
      hasNewer: false,
    })
    expect(pageRes.ok).toBe(true)
    expect(pageRes.value).toMatchObject({
      scope: 'messages',
      header: { delegations: [{ outcomeKind: 'done' }] },
      pageDelegations: [{ outcomeKind: 'done' }],
      terminalPreStartDelegations: [{ outcomeKind: 'done' }],
    })

    // 2. Patch-returning RPCs (conversation.send.request & delegation.respond.request) normalize 'verified' -> 'done'
    const rawPatch = {
      version: 'conversation-patch-v1',
      observation: { incarnation: runId, sequence: 2 },
      sessionId,
      session: {
        id: sessionId,
        title: 'Legacy',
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
      delegations: [legacyDelegation],
      terminalPreStartDelegations: [legacyDelegation],
    }
    const sendRes = await resolveRpc('conversation.send.request', rawPatch)
    expect(sendRes.ok).toBe(true)
    expect(sendRes.value).toMatchObject({
      delegations: [{ outcomeKind: 'done' }],
      terminalPreStartDelegations: [{ outcomeKind: 'done' }],
    })

    const respondRes = await resolveRpc('delegation.respond.request', rawPatch)
    expect(respondRes.ok).toBe(true)
    expect(respondRes.value).toMatchObject({
      delegations: [{ outcomeKind: 'done' }],
      terminalPreStartDelegations: [{ outcomeKind: 'done' }],
    })

    // native-input.opened.request normalizes legacy 'verified' -> 'done' and rejects invalid payloads as UNCERTAIN.
    const openedRes = await resolveRpc('native-input.opened.request', rawPatch)
    expect(openedRes.ok).toBe(true)
    expect(openedRes.value).toMatchObject({
      delegations: [{ outcomeKind: 'done' }],
      terminalPreStartDelegations: [{ outcomeKind: 'done' }],
    })
    const invalidOpenedRes = await resolveRpc('native-input.opened.request', { broken: true })
    expect(invalidOpenedRes).toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN' },
    })

    // 3. Push conversation patch envelope schema normalizes legacy 'verified' -> 'done'
    const parsedPush = remoteEncryptedAppMessageSchema.parse({
      kind: 'push.conversation_patch',
      patch: rawPatch,
    })
    if (parsedPush.kind !== 'push.conversation_patch') {
      throw new Error('expected push.conversation_patch')
    }
    expect(parsedPush.patch.delegations?.[0]?.outcomeKind).toBe('done')

    transport.dispose()
  })

  it('probes 2-chunk append_batch then upgrades to 8-chunk batches, falls back on legacy VALIDATION, retries failed sealed release, and aborts pacing on disconnect', async () => {
    const dir = await makeTempDir()
    const localUtilityStub = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: () => () => undefined,
    })
    const hostService = new RemoteHostService({
      userDataDir: dir,
      secretStorage: memStorage,
      utilityClient: localUtilityStub,
    })
    const router = new ActiveHostRouter(localUtilityStub, hostService)
    const routed = router.createRoutedWorkspaceClient()
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const ownerKey = '44444444-4444-4444-8444-444444444444'
    const clientImageId1 = '55555555-5555-4555-8555-000000000001'
    const serverImageId1 = '66666666-6666-4666-8666-000000000001'
    const clientImageId2 = '55555555-5555-4555-8555-000000000002'
    const serverImageId2 = '66666666-6666-4666-8666-000000000002'
    const chunk32k = Buffer.alloc(32 * 1024, 0x55).toString('base64')

    const wireInputs: RemoteImageWriteInput[] = []
    let failFirstRelease = true
    let rejectBatchAsLegacy = false
    const makeFakeTransport = () => ({
      getState: () => 'connected',
      getLatencyMs: () => 5,
      dispose: () => undefined,
      call: async (_method: string, payload?: Record<string, unknown>) => {
        const input = remoteImageWriteInputSchema.parse(payload?.input)
        wireInputs.push(input)
        if (input.type === 'begin') {
          const imageId = input.clientImageId === clientImageId1 ? serverImageId1 : serverImageId2
          return { ok: true, value: { imageId, offset: 0, ready: false } }
        }
        if (input.type === 'append_batch') {
          if (rejectBatchAsLegacy) {
            return {
              ok: false,
              error: { code: 'VALIDATION', message: 'Unknown image write type: append_batch' },
            }
          }
          const nextOffset =
            input.offset +
            input.chunks.reduce((sum, c) => sum + Buffer.from(c, 'base64').byteLength, 0)
          return {
            ok: true,
            value: { imageId: input.imageId, offset: nextOffset, ready: false },
          }
        }
        if (input.type === 'append') {
          const nextOffset = input.offset + Buffer.from(input.data, 'base64').byteLength
          return {
            ok: true,
            value: { imageId: input.imageId, offset: nextOffset, ready: false },
          }
        }
        if (input.type === 'seal') {
          return {
            ok: true,
            value: { imageId: input.imageId, offset: 10 * 32 * 1024, ready: true },
          }
        }
        if (failFirstRelease) {
          failFirstRelease = false
          return { ok: false, error: { code: 'TIMEOUT', message: 'Transient release timeout' } }
        }
        return { ok: true, value: { imageId: input.imageId, offset: 0, ready: false } }
      },
    })

    // 1. Modern host: 2-chunk probe -> 8-chunk batch upgrade (10 chunks = 2 append_batch RPCs total) + sealed release retry.
    Reflect.set(router, 'activeHostId', 'host-1')
    Reflect.set(router, 'activeTransport', makeFakeTransport())
    Reflect.set(router, 'transportConnectionEpoch', 1)

    const begin1 = await routed.writeConversationImage(
      { type: 'begin', sessionId, clientImageId: clientImageId1, name: 'modern.png' },
      ownerKey,
    )
    expect(begin1.ok).toBe(true)
    for (let i = 0; i < 10; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Ordered image chunks.
      const appendRes = await routed.writeConversationImage(
        {
          type: 'append',
          sessionId,
          imageId: serverImageId1,
          offset: i * 32 * 1024,
          data: chunk32k,
        },
        ownerKey,
      )
      expect(appendRes.ok).toBe(true)
    }
    const seal1 = await routed.writeConversationImage(
      { type: 'seal', sessionId, imageId: serverImageId1 },
      ownerKey,
    )
    expect(seal1).toMatchObject({ ok: true, value: { ready: true } })
    const batchSizes = wireInputs.flatMap((entry) =>
      entry.type === 'append_batch' ? [entry.chunks.length] : [],
    )
    expect(batchSizes).toEqual([2, 8])

    // Failed release on sealed image preserves session for retry, then deletes once release succeeds.
    const relFail = await routed.writeConversationImage(
      { type: 'release', sessionId, imageId: serverImageId1 },
      ownerKey,
    )
    expect(relFail).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    const relRetry = await routed.writeConversationImage(
      { type: 'release', sessionId, imageId: serverImageId1 },
      ownerKey,
    )
    expect(relRetry.ok).toBe(true)

    // 2. Legacy host (fresh epoch): VALIDATION on 2-chunk probe falls back to single-chunk append cleanly.
    wireInputs.length = 0
    rejectBatchAsLegacy = true
    Reflect.set(router, 'transportConnectionEpoch', 2)
    Reflect.set(router, 'activeTransport', makeFakeTransport())
    expect(
      (
        await routed.writeConversationImage(
          { type: 'begin', sessionId, clientImageId: clientImageId2, name: 'legacy.png' },
          ownerKey,
        )
      ).ok,
    ).toBe(true)
    for (let i = 0; i < 3; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Ordered image chunks.
      const legacyAppend = await routed.writeConversationImage(
        {
          type: 'append',
          sessionId,
          imageId: serverImageId2,
          offset: i * 32 * 1024,
          data: chunk32k,
        },
        ownerKey,
      )
      expect(legacyAppend.ok).toBe(true)
    }
    expect(wireInputs.filter((entry) => entry.type === 'append_batch')).toHaveLength(1)
    expect(wireInputs.filter((entry) => entry.type === 'append')).toHaveLength(3)

    // 3. RemoteClientTransport aborts queued outbound upload pacing immediately on disconnect/dispose.
    const clientIdentity = generateDeviceIdentity()
    const hostIdentity = generateDeviceIdentity()
    const transport = new RemoteClientTransport({
      relayUrl: 'wss://relay.example.invalid/ws',
      relayToken: 'test-token',
      clientIdentity,
      host: {
        hostId: hostIdentity.deviceId,
        name: 'PacingHost',
        platform: 'darwin',
        ed25519PublicKey: hostIdentity.ed25519PublicKey,
        x25519PublicKey: hostIdentity.x25519PublicKey,
        pairedAt: '2026-12-15T06:00:00.000Z',
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })
    Reflect.set(transport, 'uploadBucketTokens', 0)
    Reflect.set(transport, 'uploadBucketLastRefillMs', performance.now())
    const pacedCall = transport.call(
      'conversation.image.write.request',
      {
        input: {
          type: 'append',
          sessionId,
          imageId: serverImageId2,
          offset: 0,
          data: chunk32k,
        },
      },
      30_000,
    )
    transport.dispose()
    await expect(pacedCall).resolves.toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })

    router.dispose()
    hostService.dispose()
  })

  it('routes targetHostKey RPCs to local Utility or the owning remote host and guards stale-host session creation', async () => {
    const dir = await makeTempDir()
    const localCalls: Array<{ method: string; input: unknown }> = []
    const localUtilityStub = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: () => () => undefined,
      setSessionPinned: async (input) => {
        localCalls.push({ method: 'setSessionPinned', input })
        return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'local stub' } }
      },
      prepareSessionCreation: async (input) => {
        localCalls.push({ method: 'prepareSessionCreation', input })
        return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'local stub' } }
      },
    })
    const hostService = new RemoteHostService({
      userDataDir: dir,
      secretStorage: memStorage,
      utilityClient: localUtilityStub,
    })
    const router = new ActiveHostRouter(localUtilityStub, hostService)
    const routed = router.createRoutedWorkspaceClient()
    const hostA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const hostB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const projectId = '33333333-3333-4333-8333-333333333333'

    const remoteCalls: Array<{ hostId: string; method: string; payload: unknown }> = []
    Reflect.set(
      router,
      'callRemoteHostMethod',
      async (hostId: string, method: string, payload?: Record<string, unknown>) => {
        remoteCalls.push({ hostId, method, payload })
        return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'remote stub' } }
      },
    )
    Reflect.set(router, 'activeHostId', hostA)

    // 1. targetHostKey === 'local' hits local Utility even while hostA is active, stripping targetHostKey.
    await routed.setSessionPinned({
      sessionId,
      pinned: true,
      targetHostKey: 'local',
    })
    expect(localCalls).toEqual([{ method: 'setSessionPinned', input: { sessionId, pinned: true } }])

    // 2. targetHostKey === 'remote:<hostB>' routes to hostB even while hostA is active, stripping targetHostKey.
    await routed.setSessionPinned({
      sessionId,
      pinned: false,
      targetHostKey: `remote:${hostB}`,
    })
    expect(remoteCalls).toEqual([
      {
        hostId: hostB,
        method: 'session-pin.set.request',
        payload: { input: { sessionId, pinned: false } },
      },
    ])

    // 3. prepareSessionCreation without targetHostKey defaults to local Utility (ALWAYS_LOCAL_SIDEBAR_METHODS).
    await routed.prepareSessionCreation({ projectId })
    expect(localCalls.at(-1)).toEqual({
      method: 'prepareSessionCreation',
      input: { projectId },
    })

    // 4. prepareSessionCreation for inactive remote hostB fails closed with CONFLICT.
    const staleCreate = await routed.prepareSessionCreation({
      projectId,
      targetHostKey: `remote:${hostB}`,
    })
    expect(staleCreate).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT' },
    })

    router.dispose()
    hostService.dispose()
  })

  it('provides local terminal capabilities fallback and routes remote terminal read RPCs over E2EE', async () => {
    const localUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: () => () => undefined,
    })
    const dir = await makeTempDir()
    const hostService = new RemoteHostService({
      userDataDir: dir,
      utilityClient: localUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Local',
    })
    const router = new ActiveHostRouter(localUtility, hostService)
    try {
      const localCaps = await router.createRoutedWorkspaceClient().getRemoteTerminalCapabilities?.()
      expect(localCaps).toEqual({
        ok: true,
        value: {
          version: 1,
          access: 'interactive',
          canView: true,
          canControl: true,
          canRunSavedScripts: true,
        },
      })
      expect(REMOTE_WORKSPACE_RPC_METHODS.getRemoteTerminalCapabilities).toEqual({
        rpc: 'terminal.capabilities.request',
        wrapInput: false,
      })
      expect(REMOTE_WORKSPACE_RPC_METHODS.readRemoteTerminalView).toEqual({
        rpc: 'terminal.remote-view.request',
        wrapInput: true,
      })
      expect(REMOTE_WORKSPACE_RPC_METHODS.listTerminals).toEqual({
        rpc: 'terminal.list.request',
        wrapInput: true,
      })
      expect('readTerminalSnapshot' in REMOTE_WORKSPACE_RPC_METHODS).toBe(false)
      expect(REMOTE_MUTATION_METHODS.has('terminal.claim-control.request')).toBe(true)
      expect(REMOTE_MUTATION_METHODS.has('terminal.resize.request')).toBe(true)
      expect(REMOTE_MUTATION_METHODS.has('terminal.write.request')).toBe(true)

      // Lease-bound interactive terminal RPCs fail fast while transport is reconnecting/offline instead of replaying onto a new session.
      const clientIdentity = generateDeviceIdentity()
      const hostIdentity = generateDeviceIdentity()
      const disconnectedTransport = new RemoteClientTransport({
        relayUrl: 'wss://relay.example.invalid/ws',
        relayToken: 'test-token',
        clientIdentity,
        host: {
          hostId: hostIdentity.deviceId,
          name: 'OfflineHost',
          platform: 'darwin',
          ed25519PublicKey: hostIdentity.ed25519PublicKey,
          x25519PublicKey: hostIdentity.x25519PublicKey,
          pairedAt: '2026-12-15T06:00:00.000Z',
        },
        onStateChange: () => undefined,
        onConversationPatch: () => undefined,
        onSessionCatalogPush: () => undefined,
      })
      try {
        const startedAt = Date.now()
        for (const method of [
          'terminal.claim-control.request',
          'terminal.create.request',
          'terminal.write.request',
          'terminal.resize.request',
          'terminal.close.request',
          'project-scripts.run.request',
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Verify each terminal mutation fails fast sequentially.
          const res = await disconnectedTransport.call(method, { input: {} }, 5_000)
          expect(res).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })
        }
        expect(Date.now() - startedAt).toBeLessThan(1_000)
      } finally {
        disconnectedTransport.dispose()
      }
    } finally {
      router.dispose()
      hostService.dispose()
    }
  })

  it('propagates live SessionCatalogPushEvent bidirectionally across Host and paired Remote clients for group and session mutations', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'catalog-push-sync-token',
    })
    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const migrationsFolder = resolvePath(
      import.meta.dirname,
      '../../../../../../packages/persistence/drizzle',
    )
    const db = await PactDatabase.open({
      filePath: join(hostDir, 'pact.sqlite'),
      migrationsFolder,
    })

    const projectId = randomUUID()
    const now = '2026-12-15T11:45:00.000Z'
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'acme-dev-feature/web-portal',
      directoryPath: hostDir,
      kind: 'directory',
      createdAt: now,
    })

    const hostPushListeners = new Set<(event: SessionCatalogPushEvent) => void>()
    const hostLocalPushes: SessionCatalogPushEvent[] = []
    hostPushListeners.add((event) => hostLocalPushes.push(event))

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal test double for DefaultSessionSettings.
    const defaultSettingsStub = {
      loadEditorState: async () => ({
        ok: false as const,
        error: { code: 'INTERNAL' as const, message: 'unused' },
      }),
      save: async () => ({
        ok: false as const,
        error: { code: 'INTERNAL' as const, message: 'unused' },
      }),
      validateSettings: async () => ({ ok: true as const, value: undefined }),
      findDisabledAgentForSettings: () => undefined,
    } as unknown as DefaultSessionSettings

    const hostSessionWorkspace = new SessionWorkspace(
      db.projectCatalogRepository,
      db.sessionRepository,
      defaultSettingsStub,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (event) => {
        for (const listener of hostPushListeners) listener(event)
      },
    )

    const hostUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: (listener) => {
        hostPushListeners.add(listener)
        return () => {
          hostPushListeners.delete(listener)
        }
      },
      getProjectCatalog: async () => ({
        ok: true,
        value: db.projectCatalogRepository.read(),
      }),
      getSessionPage: async (input) => hostSessionWorkspace.loadPage(input),
      getSessionGroups: async (input) => hostSessionWorkspace.loadGroups(input),
      createSessionGroup: async (input) => hostSessionWorkspace.createGroup(input),
      updateSessionGroup: async (input) => hostSessionWorkspace.updateGroup(input),
      setSessionGroup: async (input) => hostSessionWorkspace.setGroup(input),
      createSession: async (input) => hostSessionWorkspace.create(input),
      archiveSession: async (input) => hostSessionWorkspace.archive(input),
      restoreSession: async (input) => hostSessionWorkspace.restore(input),
    })

    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })

    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Workstation-Win',
      powerSave: { start: () => 1, stop: () => undefined },
    })

    let routerRef: ActiveHostRouter | undefined
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'MacBook',
      powerSave: { start: () => 1, stop: () => undefined },
      onActiveHostChangeRequested: (hostId) =>
        routerRef ? routerRef.activateHost(hostId) : Promise.resolve(false),
      onHostDisconnectRequested: (hostId) => {
        routerRef?.disconnectHost(hostId)
      },
    })
    routerRef = new ActiveHostRouter(clientUtility, clientService)

    const clientCatalogEvents: RemoteHostCatalogEvent[] = []
    const unsubRemoteCatalog = routerRef.subscribeRemoteHostCatalog((event) => {
      clientCatalogEvents.push(event)
    })

    try {
      await hostService.saveRelaySettings({
        relayUrl: relay.url,
        relayToken: 'catalog-push-sync-token',
      })
      hostService.setHostEnabled(true)
      await clientService.saveRelaySettings({
        relayUrl: relay.url,
        relayToken: 'catalog-push-sync-token',
      })
      expect(await waitFor(() => hostService.getStatus().relayConnected)).toBe(true)

      const hostSnap = hostService.store.getSnapshot()
      const clientSnap = clientService.store.getSnapshot()
      hostService.store.upsertAuthorizedClient({
        deviceId: clientSnap.identity.deviceId,
        name: 'MacBook',
        platform: 'darwin',
        ed25519PublicKey: clientSnap.identity.ed25519PublicKey,
        x25519PublicKey: clientSnap.identity.x25519PublicKey,
        pairedAt: now,
      })
      clientService.store.upsertAddedHost({
        hostId: hostSnap.identity.deviceId,
        name: 'Workstation-Win',
        platform: 'win32',
        ed25519PublicKey: hostSnap.identity.ed25519PublicKey,
        x25519PublicKey: hostSnap.identity.x25519PublicKey,
        pairedAt: now,
      })

      const targetHostKey = `remote:${hostSnap.identity.deviceId}` as const
      const initialCatalog = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(initialCatalog.ok).toBe(true)
      expect(await routerRef.activateHost(hostSnap.identity.deviceId)).toBe(true)

      const routed = routerRef.createRoutedWorkspaceClient()

      // 1. Remote client creates group `test` -> Host local window AND paired remote observers receive live group-mutation push
      const groupId = randomUUID()
      const createdGroup = await routed.createSessionGroup({
        projectId,
        groupId,
        name: 'test',
        color: 'orange',
        expectedRevision: 0,
        targetHostKey,
      })
      expect(createdGroup.ok).toBe(true)
      if (!createdGroup.ok) throw new Error(createdGroup.error.message)

      expect(
        hostLocalPushes.some(
          (e) =>
            e.kind === 'group-mutation' &&
            e.projectId === projectId &&
            e.mutation.group?.id === groupId,
        ),
      ).toBe(true)
      expect(
        await waitFor(() =>
          clientCatalogEvents.some(
            (e) =>
              e.kind === 'catalog-push' &&
              e.event.kind === 'group-mutation' &&
              e.event.mutation.group?.id === groupId,
          ),
        ),
      ).toBe(true)

      // 2. Remote client creates a new session inside `test` -> Host local window AND remote observers receive live session-change (created: true)
      const sessionId = randomUUID()
      const createdSession = await routed.createSession({
        projectId,
        sessionId,
        groupId,
        expectedGroupRevision: createdGroup.value.revision,
        settings: {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
          permissionMode: 'ask',
        },
        targetHostKey,
      })
      expect(createdSession.ok).toBe(true)

      expect(
        hostLocalPushes.some(
          (e) =>
            e.kind === 'session-change' &&
            e.created === true &&
            e.change.session.id === sessionId &&
            e.change.session.groupId === groupId,
        ),
      ).toBe(true)
      expect(
        await waitFor(() =>
          clientCatalogEvents.some(
            (e) =>
              e.kind === 'catalog-push' &&
              e.event.kind === 'session-change' &&
              e.event.created === true &&
              e.event.change.session.id === sessionId,
          ),
        ),
      ).toBe(true)

      // 3. Host-local archive + undo restore -> paired remote client receives live archive then created:true restore push
      const archived = hostSessionWorkspace.archive({ sessionId })
      expect(archived.ok).toBe(true)
      expect(
        await waitFor(() =>
          clientCatalogEvents.some(
            (e) =>
              e.kind === 'catalog-push' &&
              e.event.kind === 'session-change' &&
              e.event.change.session.id === sessionId &&
              e.event.change.session.status === 'archived',
          ),
        ),
      ).toBe(true)

      const restored = hostSessionWorkspace.restore({ sessionId })
      expect(restored.ok).toBe(true)
      expect(
        await waitFor(() =>
          clientCatalogEvents.some(
            (e) =>
              e.kind === 'catalog-push' &&
              e.event.kind === 'session-change' &&
              e.event.created === true &&
              e.event.change.session.id === sessionId &&
              e.event.change.session.status !== 'archived' &&
              e.event.change.revision === (restored.ok ? restored.value.revision : -1),
          ),
        ),
      ).toBe(true)
    } finally {
      unsubRemoteCatalog()
      routerRef.dispose()
      clientService.dispose()
      hostService.dispose()
      db.close()
      await relay.close()
    }
  })

  it('normalizes retired limit_read_only approvalKind on settled legacy remote wire delegations without rewriting live awaiting prompts', () => {
    const now = '2026-12-16T10:00:00.000Z'
    const sessionId = randomUUID()
    const rootMsgId = randomUUID()
    const parentRunId = randomUUID()
    const incarnation = randomUUID()
    const baseSession = {
      id: sessionId,
      title: 'Legacy remote session',
      titleSource: 'user' as const,
      status: 'idle' as const,
      activity: { state: 'idle' as const },
      hasUnread: false,
      updatedAt: now,
    }
    const makeLegacyDelegation = (status: 'completed' | 'cancelled' | 'awaiting_approval') => ({
      id: randomUUID(),
      sessionId,
      rootUserMessageId: rootMsgId,
      parentRunId,
      turnSequenceOrdinal: 1,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex' as const,
      capability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      contextMode: 'clean_brief' as const,
      status,
      approvalKind: 'limit_read_only',
      goal: 'Inspect architecture',
      doneCriteria: 'Return findings',
      createdAt: now,
      updatedAt: now,
    })

    // 1. Settled legacy limit_read_only in conversation.get.request is normalized and passes strict schema.
    const legacyPage = {
      scope: 'messages',
      sessionId,
      observation: { incarnation, sequence: 5 },
      header: {
        session: baseSession,
        commentsRevision: 0,
        delegations: [makeLegacyDelegation('completed')],
      },
      messages: [],
      runs: [],
      pageDelegations: [makeLegacyDelegation('completed')],
      terminalPreStartDelegations: [makeLegacyDelegation('cancelled')],
      hasOlder: false,
      hasNewer: false,
    }
    expect(conversationPageSchema.safeParse(legacyPage).success).toBe(false)
    const normalizedPage = normalizeLegacyRemoteWireRpcValue('conversation.get.request', legacyPage)
    const parsedPage = conversationPageSchema.safeParse(normalizedPage)
    expect(parsedPage.success).toBe(true)

    // 2. Settled legacy limit_read_only in push.conversation_patch and batch passes strict schema.
    const legacyPatch = {
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 6 },
      session: baseSession,
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      delegations: [makeLegacyDelegation('completed')],
      terminalPreStartDelegations: [makeLegacyDelegation('cancelled')],
    }
    const pushSingle = { kind: 'push.conversation_patch', patch: legacyPatch, progress: false }
    expect(remoteEncryptedAppMessageSchema.safeParse(pushSingle).success).toBe(false)
    expect(
      remoteEncryptedAppMessageSchema.safeParse(normalizeLegacyRemoteWireAppMessage(pushSingle))
        .success,
    ).toBe(true)

    const pushBatch = {
      kind: 'push.conversation_patch_batch',
      items: [{ patch: legacyPatch, progress: false }],
    }
    expect(remoteEncryptedAppMessageSchema.safeParse(pushBatch).success).toBe(false)
    expect(
      remoteEncryptedAppMessageSchema.safeParse(normalizeLegacyRemoteWireAppMessage(pushBatch))
        .success,
    ).toBe(true)

    // 3. Adversarial invariant: an active awaiting_approval limit_read_only prompt MUST NOT be rewritten.
    const livePromptPage = {
      ...legacyPage,
      header: {
        ...legacyPage.header,
        delegations: [makeLegacyDelegation('awaiting_approval')],
      },
      pageDelegations: [],
      terminalPreStartDelegations: [],
    }
    const untouchedLivePrompt = normalizeLegacyRemoteWireRpcValue(
      'conversation.get.request',
      livePromptPage,
    )
    expect(untouchedLivePrompt).toBe(livePromptPage)
    expect(conversationPageSchema.safeParse(untouchedLivePrompt).success).toBe(false)

    // 4. Zero-copy fast path when no legacy approvalKind exists, plus mixed batch & direct patch RPC.
    const modernPage = {
      ...legacyPage,
      header: { session: baseSession, commentsRevision: 0 },
      pageDelegations: [],
      terminalPreStartDelegations: [],
    }
    expect(normalizeLegacyRemoteWireRpcValue('conversation.get.request', modernPage)).toBe(
      modernPage,
    )
    const modernPatch = {
      ...legacyPatch,
      delegations: undefined,
      terminalPreStartDelegations: undefined,
    }
    const modernBatch = {
      kind: 'push.conversation_patch_batch',
      items: [{ patch: modernPatch, progress: true }],
    }
    expect(normalizeLegacyRemoteWireAppMessage(modernBatch)).toBe(modernBatch)

    const mixedBatch = {
      kind: 'push.conversation_patch_batch',
      items: [
        { patch: modernPatch, progress: true },
        { patch: legacyPatch, progress: false },
      ],
    }
    expect(
      remoteEncryptedAppMessageSchema.safeParse(normalizeLegacyRemoteWireAppMessage(mixedBatch))
        .success,
    ).toBe(true)

    const directPatchRpc = normalizeLegacyRemoteWireRpcValue(
      'conversation.send.request',
      legacyPatch,
    )
    expect(
      remoteEncryptedAppMessageSchema.safeParse({
        kind: 'push.conversation_patch',
        patch: directPatchRpc,
        progress: false,
      }).success,
    ).toBe(true)

    const mixedWithLivePromptBatch = {
      kind: 'push.conversation_patch_batch',
      items: [
        { patch: legacyPatch, progress: false },
        {
          patch: { ...legacyPatch, delegations: [makeLegacyDelegation('awaiting_approval')] },
          progress: false,
        },
      ],
    }
    expect(
      remoteEncryptedAppMessageSchema.safeParse(
        normalizeLegacyRemoteWireAppMessage(mixedWithLivePromptBatch),
      ).success,
    ).toBe(false)

    // Oversized delegation arrays (> MAX_DELEGATION_PATCH_ITEMS) are left untouched for strict schema rejection.
    const oversizedPatch = {
      ...legacyPatch,
      delegations: Array.from({ length: 5 }, () => makeLegacyDelegation('completed')),
      terminalPreStartDelegations: undefined,
    }
    expect(normalizeLegacyRemoteWireRpcValue('conversation.send.request', oversizedPatch)).toBe(
      oversizedPatch,
    )
  })

  it('hydrates remote full-session effectiveDefaultPermissionMode on the same connection only, without reconnecting on 4003 or disturbing host switches', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'settings-hydrate-token',
    })
    const hostADir = await makeTempDir()
    const hostBDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const now = '2026-12-16T11:00:00.000Z'
    const projectId = randomUUID()
    const fullSessionId = randomUUID()
    const askSessionId = randomUUID()
    const modelCatalogs = {
      claude: {
        agentId: 'claude' as const,
        status: 'available' as const,
        models: [],
        checkedAt: now,
      },
      codex: {
        agentId: 'codex' as const,
        status: 'available' as const,
        models: [],
        checkedAt: now,
      },
    }
    const makeSession = (id: string, permissionMode: 'full' | 'ask') => ({
      id,
      projectId,
      title: `Session ${permissionMode}`,
      titleSource: 'user' as const,
      status: 'idle' as const,
      activity: { state: 'idle' as const },
      hasUnread: false,
      settings: {
        lead: { agentId: 'claude' as const, model: null, effort: null, permissionMode },
        roles: [defaultBuiltInSessionAdvisorRole('codex')],
      },
      settingsRevision: 1,
      createdAt: now,
      updatedAt: now,
    })

    let defaultsCallsA = 0
    let settingsModeA: 'normal' | 'disconnect_after_reply' | 'switch_to_b_after_reply' = 'normal'
    let onHostASettingsGate: (() => Promise<void>) | undefined
    const hostAUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
      getSessionSettings: async (input) => {
        if (onHostASettingsGate) await onHostASettingsGate()
        const session =
          input.sessionId === fullSessionId
            ? makeSession(fullSessionId, 'full')
            : makeSession(askSessionId, 'ask')
        return { ok: true, value: { session, modelCatalogs } }
      },
      getProjectSessionDefaultsEditorState: async () => {
        defaultsCallsA += 1
        return {
          ok: true,
          value: {
            projectId,
            mode: 'inherit',
            effective: {
              settings: {
                lead: { agentId: 'claude', model: null, effort: null },
                roles: [defaultBuiltInAdvisorRole('codex')],
                permissionMode: 'full',
              },
              updatedAt: now,
            },
            modelCatalogs: {
              ...modelCatalogs,
              agy: { agentId: 'agy', status: 'available', models: [], checkedAt: now },
            },
          },
        }
      },
    })
    const hostBUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
    })
    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })
    const hostAService = new RemoteHostService({
      userDataDir: hostADir,
      utilityClient: hostAUtility,
      secretStorage: memStorage,
      hostDeviceName: 'HostA',
      hostPlatform: 'win32',
    })
    const hostBService = new RemoteHostService({
      userDataDir: hostBDir,
      utilityClient: hostBUtility,
      secretStorage: memStorage,
      hostDeviceName: 'HostB',
      hostPlatform: 'win32',
    })
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'ClientMac',
      hostPlatform: 'darwin',
    })
    const router = new ActiveHostRouter(clientUtility, clientService)

    try {
      const relayUrl = `ws://127.0.0.1:${relay.port}/v1`
      await hostAService.saveRelaySettings({ relayUrl, relayToken: 'settings-hydrate-token' })
      hostAService.setHostEnabled(true)
      await hostBService.saveRelaySettings({ relayUrl, relayToken: 'settings-hydrate-token' })
      hostBService.setHostEnabled(true)
      await clientService.saveRelaySettings({ relayUrl, relayToken: 'settings-hydrate-token' })

      const snapA = hostAService.store.getSnapshot()
      const snapB = hostBService.store.getSnapshot()
      const snapC = clientService.store.getSnapshot()
      for (const svc of [hostAService, hostBService]) {
        svc.store.upsertAuthorizedClient({
          deviceId: snapC.identity.deviceId,
          name: 'ClientMac',
          platform: 'darwin',
          ed25519PublicKey: snapC.identity.ed25519PublicKey,
          x25519PublicKey: snapC.identity.x25519PublicKey,
          pairedAt: now,
        })
      }
      clientService.store.upsertAddedHost({
        hostId: snapA.identity.deviceId,
        name: 'HostA',
        platform: 'win32',
        ed25519PublicKey: snapA.identity.ed25519PublicKey,
        x25519PublicKey: snapA.identity.x25519PublicKey,
        pairedAt: now,
      })
      clientService.store.upsertAddedHost({
        hostId: snapB.identity.deviceId,
        name: 'HostB',
        platform: 'win32',
        ed25519PublicKey: snapB.identity.ed25519PublicKey,
        x25519PublicKey: snapB.identity.x25519PublicKey,
        pairedAt: now,
      })
      expect(
        await waitFor(
          () => hostAService.getStatus().relayConnected && hostBService.getStatus().relayConnected,
        ),
      ).toBe(true)
      expect(await router.activateHost(snapA.identity.deviceId)).toBe(true)
      const routed = router.createRoutedWorkspaceClient()

      // 1. Remote full-access session hydrates effectiveDefaultPermissionMode on the same connection.
      const fullRes = await routed.getSessionSettings({ sessionId: fullSessionId })
      expect(fullRes.ok).toBe(true)
      if (!fullRes.ok) throw new Error(fullRes.error.message)
      expect(fullRes.value.effectiveDefaultPermissionMode).toBe('full')
      expect(defaultsCallsA).toBe(1)

      // Non-full session does NOT issue a defaults fallback RPC.
      const askRes = await routed.getSessionSettings({ sessionId: askSessionId })
      expect(askRes.ok).toBe(true)
      expect(defaultsCallsA).toBe(1)

      // 2. Host switch A -> B mid-flight MUST NOT reconnect A or tear down B.
      settingsModeA = 'switch_to_b_after_reply'
      const switchGate = Promise.withResolvers<void>()
      onHostASettingsGate = async () => {
        if (settingsModeA === 'switch_to_b_after_reply') {
          await switchGate.promise
        }
      }
      const staleSettingsPromise = routed.getSessionSettings({ sessionId: fullSessionId })
      await new Promise((r) => setTimeout(r, 30))
      expect(await router.activateHost(snapB.identity.deviceId)).toBe(true)
      const transportB = Reflect.get(router, 'activeTransport')
      switchGate.resolve()
      const staleRes = await staleSettingsPromise
      expect(staleRes.ok).toBe(false)
      expect(Reflect.get(router, 'activeHostId')).toBe(snapB.identity.deviceId)
      expect(Reflect.get(router, 'activeTransport')).toBe(transportB)
      expect(defaultsCallsA).toBe(1)

      // 3. Explicit 4003 disconnect from Host A MUST NOT be reconnected by fallback probe.
      onHostASettingsGate = undefined
      expect(await router.activateHost(snapA.identity.deviceId)).toBe(true)
      const transportA = Reflect.get(router, 'activeTransport')
      const disconnectGate = Promise.withResolvers<void>()
      settingsModeA = 'disconnect_after_reply'
      onHostASettingsGate = async () => {
        if (settingsModeA === 'disconnect_after_reply') {
          await disconnectGate.promise
        }
      }
      const settingsBefore4003 = routed.getSessionSettings({ sessionId: fullSessionId })
      await new Promise((r) => setTimeout(r, 30))
      hostAService.disconnectClient(snapC.identity.deviceId)
      disconnectGate.resolve()
      await settingsBefore4003
      expect(
        await waitFor(
          () =>
            transportA instanceof RemoteClientTransport && transportA.getState() === 'disconnected',
        ),
      ).toBe(true)
      expect(Reflect.get(router, 'activeTransport')).toBe(transportA)
      expect(defaultsCallsA).toBe(1)
    } finally {
      router.dispose()
      clientService.dispose()
      hostBService.dispose()
      hostAService.dispose()
      await relay.close()
    }
  })

  it('isolates throwing recordDiagnostic across RPC failures/dispose and records protocol drops across all invalid frame paths', async () => {
    const clientIdentity = generateDeviceIdentity()
    const hostIdentity = generateDeviceIdentity()
    const droppedEvents: DiagnosticEvent[] = []
    const transport = new RemoteClientTransport({
      relayUrl: 'wss://relay.example.invalid/ws',
      relayToken: 'test-token',
      clientIdentity,
      host: {
        hostId: hostIdentity.deviceId,
        name: 'DiagDropHost',
        platform: 'win32',
        ed25519PublicKey: hostIdentity.ed25519PublicKey,
        x25519PublicKey: hostIdentity.x25519PublicKey,
        pairedAt: '2026-12-16T10:00:00.000Z',
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
      recordDiagnostic: (event) => droppedEvents.push(event),
    })

    const handleRelayMsg: unknown = Reflect.get(transport, 'handleRelayMessage')
    if (typeof handleRelayMsg !== 'function') throw new Error('expected handleRelayMessage')

    // 1. Invalid Relay JSON & invalid Relay envelope both record dropped protocol_error.
    Reflect.apply(handleRelayMsg, transport, ['{not-json'])
    Reflect.apply(handleRelayMsg, transport, [JSON.stringify({ type: 'relay.unknown_kind' })])
    expect(droppedEvents).toHaveLength(2)
    expect(
      droppedEvents.every(
        (d) =>
          d.phase === 'dropped' &&
          d.code === 'protocol_error' &&
          d.failureSource === 'transport_failure' &&
          diagnosticEventSchema.safeParse(d).success,
      ),
    ).toBe(true)

    // 2. Decrypt failure, reassembler failure, invalid app JSON, and invalid app schema all emit dropped;
    // incomplete multi-frame fragment emits ZERO dropped events.
    let decryptMode: 'throw' | 'ok' = 'throw'
    let admitMode: 'incomplete' | 'throw' | 'bad_json' | 'bad_schema' = 'incomplete'
    let closeCalls = 0
    Reflect.set(transport, 'ws', {
      close: () => {
        closeCalls += 1
      },
    })
    Reflect.set(transport, 'channel', {
      decryptFrame: () => {
        if (decryptMode === 'throw') throw new Error('bad tag')
        return { plaintext: Buffer.from('part1'), flags: 0 }
      },
    })
    Reflect.set(transport, 'reassembler', {
      clear: () => undefined,
      admit: () => {
        if (admitMode === 'incomplete') return undefined
        if (admitMode === 'throw') throw new Error('bad stream')
        if (admitMode === 'bad_json') return Buffer.from('{bad-app-json', 'utf8')
        return Buffer.from(JSON.stringify({ kind: 'push.unknown' }), 'utf8')
      },
    })
    const relayFrame = JSON.stringify({
      type: 'relay.frame',
      peerId: hostIdentity.deviceId,
      payload: Buffer.from('x').toString('base64'),
    })
    Reflect.apply(handleRelayMsg, transport, [relayFrame])
    expect(droppedEvents).toHaveLength(3)
    expect(closeCalls).toBe(1)

    // Normal incomplete fragment -> zero new dropped events.
    decryptMode = 'ok'
    admitMode = 'incomplete'
    Reflect.apply(handleRelayMsg, transport, [relayFrame])
    expect(droppedEvents).toHaveLength(3)

    // Reassembler error -> dropped.
    admitMode = 'throw'
    Reflect.apply(handleRelayMsg, transport, [relayFrame])
    expect(droppedEvents).toHaveLength(4)
    expect(closeCalls).toBe(2)

    // Invalid decrypted JSON -> dropped.
    admitMode = 'bad_json'
    Reflect.apply(handleRelayMsg, transport, [relayFrame])
    expect(droppedEvents).toHaveLength(5)

    // Invalid decrypted app schema -> dropped.
    admitMode = 'bad_schema'
    Reflect.apply(handleRelayMsg, transport, [relayFrame])
    expect(droppedEvents).toHaveLength(6)

    // Wrong peerId on relay.frame -> dropped without closing socket.
    const wrongPeerFrame = JSON.stringify({
      type: 'relay.frame',
      peerId: 'f'.repeat(32),
      payload: Buffer.from('x').toString('base64'),
    })
    Reflect.apply(handleRelayMsg, transport, [wrongPeerFrame])
    expect(droppedEvents).toHaveLength(7)
    expect(closeCalls).toBe(2)

    // Normal relay.peer_disconnected closes cleanly WITHOUT emitting a protocol drop.
    Reflect.apply(handleRelayMsg, transport, [
      JSON.stringify({
        type: 'relay.peer_disconnected',
        peerId: hostIdentity.deviceId,
        reason: 'host_closed',
      }),
    ])
    expect(droppedEvents).toHaveLength(7)
    expect(closeCalls).toBe(3)

    // Wrong relayOrigin on relay.challenge -> dropped + closes + halts reconnect.
    const badOriginChallenge = JSON.stringify({
      type: 'relay.challenge',
      version: 1,
      challenge: randomNonce32(),
      timestampMs: Date.now(),
      relayOrigin: 'https://evil.example',
      maxFrameBytes: 65_536,
    })
    Reflect.apply(handleRelayMsg, transport, [badOriginChallenge])
    expect(droppedEvents).toHaveLength(8)
    expect(closeCalls).toBe(4)

    // Handshake rejection paths (missing pendingHandshake, bad JSON, bad schema/signature) -> dropped + closes.
    Reflect.set(transport, 'channel', undefined)
    Reflect.set(transport, 'pendingHandshake', undefined)
    Reflect.apply(handleRelayMsg, transport, [
      JSON.stringify({ type: 'relay.frame', peerId: hostIdentity.deviceId, payload: '{}' }),
    ])
    expect(droppedEvents).toHaveLength(9)
    expect(closeCalls).toBe(5)

    Reflect.set(transport, 'pendingHandshake', {
      relayOrigin: 'https://relay.example.invalid',
      clientEphemeral: createEphemeralX25519KeyPair(),
      clientNonce: randomNonce32(),
      clientTimestampMs: Date.now(),
    })
    Reflect.apply(handleRelayMsg, transport, [
      JSON.stringify({ type: 'relay.frame', peerId: hostIdentity.deviceId, payload: '{bad-hs' }),
    ])
    expect(droppedEvents).toHaveLength(10)
    expect(closeCalls).toBe(6)
    Reflect.apply(handleRelayMsg, transport, [
      JSON.stringify({
        type: 'relay.frame',
        peerId: hostIdentity.deviceId,
        payload: JSON.stringify({ kind: 'session.host_hello', version: 1 }),
      }),
    ])
    expect(droppedEvents).toHaveLength(11)
    expect(closeCalls).toBe(7)

    // Invalid conversation.interests.request ({} and { ready: false }) and invalid session-settings.get.request
    // responses MUST be rejected and each emit one metadata-only failure diagnostic.
    const transportPending: unknown = Reflect.get(transport, 'pendingRpcs')
    const transportHandleApp: unknown = Reflect.get(transport, 'handleEncryptedAppMessage')
    if (!(transportPending instanceof Map) || typeof transportHandleApp !== 'function') {
      throw new Error('expected RemoteClientTransport internals')
    }
    const rpcFailuresBefore = droppedEvents.length
    const rpcDiagnostics: DiagnosticEvent[] = []
    Reflect.set(transport, 'recordDiagnostic', (event: DiagnosticEvent) => {
      rpcDiagnostics.push(event)
    })
    for (const badCase of [
      { id: 'bad-int-empty', method: 'conversation.interests.request', value: {} },
      { id: 'bad-int-false', method: 'conversation.interests.request', value: { ready: false } },
      { id: 'bad-settings', method: 'session-settings.get.request', value: { session: 'bad' } },
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Assert each response validator case sequentially.
      const settled = await new Promise<{ ok: boolean; error?: { code: string } }>((resolve) => {
        const timer = setTimeout(() => undefined, 10_000)
        transportPending.set(badCase.id, {
          requestId: badCase.id,
          method: badCase.method,
          sentOverWire: true,
          startedAtMs: performance.now(),
          timer,
          resolve,
        })
        Reflect.apply(transportHandleApp, transport, [
          { kind: 'rpc.response', requestId: badCase.id, ok: true, value: badCase.value },
        ])
      })
      expect(settled.ok).toBe(false)
      expect(settled.error?.code).toBe('RUNTIME_UNAVAILABLE')
    }
    expect(droppedEvents).toHaveLength(rpcFailuresBefore)
    expect(rpcDiagnostics).toHaveLength(3)
    expect(rpcDiagnostics.map((d) => d.requestType)).toEqual([
      'conversation.interests.request',
      'conversation.interests.request',
      'session-settings.get.request',
    ])
    for (const ev of rpcDiagnostics) {
      expect(diagnosticEventSchema.safeParse(ev).success).toBe(true)
      expect(ev.phase).toBe('failed')
      expect(ev.code).toBe('RUNTIME_UNAVAILABLE')
    }
    transport.dispose()

    // 3. Synchronously throwing recordDiagnostic MUST NEVER block RPC settlement, handshake cleanup, or rejectAllPending.
    const throwingTransport = new RemoteClientTransport({
      relayUrl: 'wss://relay.example.invalid/ws',
      relayToken: 'test-token',
      clientIdentity,
      host: {
        hostId: hostIdentity.deviceId,
        name: 'ThrowDiagHost',
        platform: 'win32',
        ed25519PublicKey: hostIdentity.ed25519PublicKey,
        x25519PublicKey: hostIdentity.x25519PublicKey,
        pairedAt: '2026-12-16T10:00:00.000Z',
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
      recordDiagnostic: () => {
        throw new Error('diagnostic sink exploded')
      },
    })
    let throwWsCloseCalls = 0
    Reflect.set(throwingTransport, 'ws', {
      close: () => {
        throwWsCloseCalls += 1
      },
    })
    const throwHandleRelay: unknown = Reflect.get(throwingTransport, 'handleRelayMessage')
    if (typeof throwHandleRelay !== 'function') {
      throw new Error('expected handleRelayMessage')
    }
    Reflect.apply(throwHandleRelay, throwingTransport, [badOriginChallenge])
    expect(throwWsCloseCalls).toBe(1)
    expect(throwingTransport.getState()).toBe('error')
    const pendingRpcs: unknown = Reflect.get(throwingTransport, 'pendingRpcs')
    const handleAppMsg: unknown = Reflect.get(throwingTransport, 'handleEncryptedAppMessage')
    if (!(pendingRpcs instanceof Map) || typeof handleAppMsg !== 'function') {
      throw new Error('expected RemoteClientTransport internals')
    }

    const invalidRespPromise = new Promise<{ ok: boolean; error?: { code: string } }>((resolve) => {
      const timer = setTimeout(() => undefined, 10_000)
      pendingRpcs.set('req-invalid', {
        requestId: 'req-invalid',
        method: 'conversation.get.request',
        sentOverWire: true,
        startedAtMs: performance.now(),
        timer,
        resolve,
      })
      Reflect.apply(handleAppMsg, throwingTransport, [
        { kind: 'rpc.response', requestId: 'req-invalid', ok: true, value: { bad: true } },
      ])
    })
    const invalidRes = await invalidRespPromise
    expect(invalidRes.ok).toBe(false)
    expect(invalidRes.error?.code).toBe('RUNTIME_UNAVAILABLE')

    const readPending = new Promise<{ ok: boolean; error?: { code: string } }>((resolve) => {
      const timer = setTimeout(() => undefined, 10_000)
      pendingRpcs.set('req-read', {
        requestId: 'req-read',
        method: 'conversation.get.request',
        sentOverWire: true,
        startedAtMs: performance.now(),
        timer,
        resolve,
      })
    })
    const writePending = new Promise<{ ok: boolean; error?: { code: string } }>((resolve) => {
      const timer = setTimeout(() => undefined, 10_000)
      pendingRpcs.set('req-write', {
        requestId: 'req-write',
        method: 'conversation.send.request',
        sentOverWire: true,
        startedAtMs: performance.now(),
        timer,
        resolve,
      })
    })
    // dispose() invokes rejectAllPending() -> both read and write MUST settle despite throwing sink.
    throwingTransport.dispose()
    const [readSettled, writeSettled] = await Promise.all([readPending, writePending])
    expect(readSettled.error?.code).toBe('RUNTIME_UNAVAILABLE')
    expect(writeSettled.error?.code).toBe('UNCERTAIN')
    expect(pendingRpcs.size).toBe(0)

    // Pre-send failure after dispose also settles cleanly without throwing.
    const postDispose = await throwingTransport.call('conversation.get.request')
    expect(postDispose.ok).toBe(false)
  })

  it('records schema-valid metadata-only diagnostics for remote RPC failures without leaking payloads', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'diag-test-token',
    })
    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()
    const diagnostics: DiagnosticEvent[] = []
    const hostUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      releaseConversationInputs: async () => ({ ok: true, value: { ready: true } }),
      releaseProviderUsageOwner: async () => ({ ok: true, value: { ready: true } }),
      getConversation: async () => ({
        ok: true,
        // Deliberately return an invalid page shape so RemoteClientTransport fails response validation.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Intentional schema violation test double.
        value: { scope: 'messages', invalid: true } as unknown as never,
      }),
    })
    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })
    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: memStorage,
      hostDeviceName: 'DiagHost',
      hostPlatform: 'win32',
    })
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'DiagClient',
      hostPlatform: 'darwin',
    })
    const router = new ActiveHostRouter(clientUtility, clientService, {
      recordDiagnostic: (event) => diagnostics.push(event),
    })

    try {
      const relayUrl = `ws://127.0.0.1:${relay.port}/v1`
      await hostService.saveRelaySettings({ relayUrl, relayToken: 'diag-test-token' })
      hostService.setHostEnabled(true)
      await clientService.saveRelaySettings({ relayUrl, relayToken: 'diag-test-token' })
      const hostSnap = hostService.store.getSnapshot()
      const clientSnap = clientService.store.getSnapshot()
      const hostId = hostSnap.identity.deviceId
      hostService.store.upsertAuthorizedClient({
        deviceId: clientSnap.identity.deviceId,
        name: 'DiagClient',
        platform: 'darwin',
        ed25519PublicKey: clientSnap.identity.ed25519PublicKey,
        x25519PublicKey: clientSnap.identity.x25519PublicKey,
        pairedAt: new Date().toISOString(),
      })
      clientService.store.upsertAddedHost({
        hostId,
        name: 'DiagHost',
        platform: 'win32',
        ed25519PublicKey: hostSnap.identity.ed25519PublicKey,
        x25519PublicKey: hostSnap.identity.x25519PublicKey,
        pairedAt: new Date().toISOString(),
      })

      expect(await waitFor(() => hostService.getStatus().relayConnected)).toBe(true)
      expect(await router.activateHost(hostId)).toBe(true)

      const res = await router.createRoutedWorkspaceClient().getConversation({
        scope: 'messages',
        sessionId: randomUUID(),
      })
      expect(res.ok).toBe(false)
      expect(diagnostics.length).toBeGreaterThanOrEqual(1)
      const invalidRespEvent = diagnostics.find(
        (d) =>
          d.operation === 'ipc' &&
          d.phase === 'failed' &&
          d.requestType === 'conversation.get.request' &&
          d.code === 'RUNTIME_UNAVAILABLE' &&
          d.failureSource === 'transport_failure',
      )
      expect(invalidRespEvent).toBeDefined()
      expect(diagnosticEventSchema.safeParse(invalidRespEvent).success).toBe(true)
      expect(JSON.stringify(invalidRespEvent)).not.toContain('diag-test-token')
      expect(JSON.stringify(invalidRespEvent)).not.toContain(hostId)
    } finally {
      router.dispose()
      clientService.dispose()
      hostService.dispose()
      await relay.close()
    }
  })

  it('aborts in-flight remote preview RPCs on cancelProjectPreviewRead and downgrades extended fields on legacy Host VALIDATION', async () => {
    const clientDir = await makeTempDir()
    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'PreviewClient',
      hostPlatform: 'darwin',
    })
    const router = new ActiveHostRouter(clientUtility, clientService)
    try {
      const seenCalls: Array<{
        method: string
        payload: Record<string, unknown> | undefined
        aborted?: boolean
      }> = []
      const fakeTransport = {
        call: (
          method: string,
          payload?: Record<string, unknown>,
          _timeoutMs?: number,
          signal?: AbortSignal,
        ): Promise<
          | { readonly ok: true; readonly value: unknown }
          | {
              readonly ok: false
              readonly error: { readonly code: string; readonly message: string }
            }
        > => {
          const entry: {
            method: string
            payload: Record<string, unknown> | undefined
            aborted?: boolean
          } = { method, payload }
          seenCalls.push(entry)
          if (method === 'project-preview.cancel.request') {
            return Promise.resolve({ ok: true, value: { ready: true } })
          }
          const rawInput: Record<string, unknown> =
            payload && typeof payload.input === 'object' && payload.input !== null
              ? Object.fromEntries(Object.entries(payload.input))
              : {}
          if (rawInput.path === 'docs/slow.html') {
            return new Promise((resolve) => {
              signal?.addEventListener(
                'abort',
                () => {
                  entry.aborted = true
                  resolve({
                    ok: false,
                    error: { code: 'TIMEOUT', message: 'Remote request cancelled.' },
                  })
                },
                { once: true },
              )
            })
          }
          if (rawInput.path === 'docs/missing.md') {
            return Promise.resolve({
              ok: false,
              error: { code: 'VALIDATION', message: 'The linked line is outside this file.' },
            })
          }
          // Simulate an older strictObject Remote Host rejecting Wave 4 optional fields
          if (
            rawInput.requestId !== undefined ||
            rawInput.allowBinaryFallback !== undefined ||
            rawInput.literalPath !== undefined ||
            rawInput.backgroundCheck !== undefined ||
            rawInput.metadataOnly !== undefined
          ) {
            return Promise.resolve({
              ok: false,
              error: {
                code: 'VALIDATION',
                message:
                  method === 'project-image.read.request'
                    ? 'Invalid project image read input.'
                    : 'Invalid project file read input.',
              },
            })
          }
          return Promise.resolve({
            ok: true,
            value:
              method === 'project-image.read.request'
                ? {
                    sessionId: rawInput.sessionId,
                    relativePath: rawInput.path,
                    mimeType: 'image/png',
                    byteLength: 68,
                    dataUrl: 'data:image/png;base64,AA==',
                  }
                : {
                    sessionId: rawInput.sessionId,
                    relativePath: rawInput.path,
                    content: 'legacy ok',
                    contentHash: 'a'.repeat(64),
                    lineCount: 1,
                    updatedAt: new Date().toISOString(),
                  },
          })
        },
        dispose: () => undefined,
      }
      Reflect.set(router, 'activeHostId', 'a'.repeat(32))
      Reflect.set(router, 'activeTransport', fakeTransport)
      const workspace = router.createRoutedWorkspaceClient()
      const sessionId = randomUUID()

      // 1. cancelProjectPreviewRead immediately aborts the client-side in-flight RPC promise
      const slowRequestId = randomUUID()
      const slowPromise = workspace.readProjectFile({
        sessionId,
        path: 'docs/slow.html',
        requestId: slowRequestId,
        allowBinaryFallback: true,
      })
      await workspace.cancelProjectPreviewRead?.(slowRequestId)
      expect(await slowPromise).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      expect(seenCalls[0]?.aborted).toBe(true)

      // 2. Modern business VALIDATION errors do NOT trigger legacy downgrade retries
      const callsBeforeBusinessErr = seenCalls.length
      const businessErr = await workspace.readProjectFile({
        sessionId,
        path: 'docs/missing.md',
        lineStart: 999,
        requestId: randomUUID(),
        allowBinaryFallback: true,
      })
      expect(businessErr).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION', message: 'The linked line is outside this file.' },
      })
      expect(seenCalls.length).toBe(callsBeforeBusinessErr + 1)

      // 3. Foreground file & image reads downgrade gracefully on exact legacy Host schema VALIDATION
      const legacyFile = await workspace.readProjectFile({
        sessionId,
        path: 'docs/readme.md',
        requestId: randomUUID(),
        allowBinaryFallback: true,
      })
      expect(legacyFile).toMatchObject({ ok: true, value: { content: 'legacy ok' } })

      const legacyImg = await workspace.readProjectImage({
        sessionId,
        path: 'docs/shot.png',
        literalPath: true,
        requestId: randomUUID(),
      })
      expect(legacyImg).toMatchObject({ ok: true, value: { relativePath: 'docs/shot.png' } })

      // 4. literalPath image containing '#' is NOT downgraded (would silently alter path semantics)
      const callsBeforeLiteralHash = seenCalls.length
      const hashImg = await workspace.readProjectImage({
        sessionId,
        path: 'docs/shot#1.png',
        literalPath: true,
        requestId: randomUUID(),
      })
      expect(hashImg.ok).toBe(false)
      expect(seenCalls.length).toBe(callsBeforeLiteralHash + 1)

      // 5. Background freshness checks do NOT downgrade into full downloads on legacy Hosts
      const callsBeforeBg = seenCalls.length
      const bgFile = await workspace.readProjectFile({
        sessionId,
        path: 'docs/readme.md',
        backgroundCheck: true,
        requestId: randomUUID(),
      })
      expect(bgFile.ok).toBe(false)
      expect(seenCalls.length).toBe(callsBeforeBg + 1)
    } finally {
      router.dispose()
      clientService.dispose()
    }
  })
})
