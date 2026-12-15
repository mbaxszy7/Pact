import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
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
})
