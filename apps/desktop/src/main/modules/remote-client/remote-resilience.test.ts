import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { auditRemoteRpcRequest, type ConversationPatch } from '@pact/contracts'
import { createRemoteRelayServer } from '@pact/remote-relay'

import type { UtilityProcessClient } from '../../utility-process/client'

import { type SecretStorageAdapter } from '../remote-host/remote-control-store'
import { RemoteHostService } from '../remote-host/remote-host-service'
import { ActiveHostRouter } from './active-host-router'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-remote-resilience-'))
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

async function waitFor(condition: () => boolean, timeoutMs = 8_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) return true
    // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded short poll in tests.
    await new Promise((r) => setTimeout(r, 30))
  }
  return condition()
}

/**
 * Deterministic TCP latency + fault-injection proxy that adds `oneWayDelayMs` in both directions
 * (e.g. 100ms each way = ~200ms RTT) and allows injecting sudden WAN socket drops on demand.
 */
async function startWanLatencyProxy(targetPort: number, oneWayDelayMs: number) {
  const activeSockets = new Set<Socket>()

  const pipeWithDelay = (from: Socket, to: Socket): void => {
    let queue: Promise<void> = Promise.resolve()
    from.on('data', (chunk) => {
      const copy = Buffer.from(chunk)
      queue = queue.then(
        () =>
          new Promise<void>((res) => {
            const timer = setTimeout(() => {
              if (!to.destroyed && to.writable) {
                to.write(copy)
              }
              res()
            }, oneWayDelayMs)
            timer.unref()
          }),
      )
    })
    from.on('end', () => {
      void queue.then(() => {
        if (!to.destroyed) to.end()
        return undefined
      })
    })
    from.on('error', () => {
      if (!to.destroyed) to.destroy()
    })
  }

  const server = createServer((clientSock) => {
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort })
    activeSockets.add(clientSock)
    activeSockets.add(upstream)
    const cleanup = (): void => {
      activeSockets.delete(clientSock)
      activeSockets.delete(upstream)
    }
    clientSock.once('close', cleanup)
    upstream.once('close', cleanup)
    pipeWithDelay(clientSock, upstream)
    pipeWithDelay(upstream, clientSock)
  })

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Proxy failed to bind TCP port.')
  const port = addr.port

  return {
    port,
    url: `ws://127.0.0.1:${String(port)}/v1`,
    dropAllConnections: (): void => {
      for (const sock of Array.from(activeSockets)) {
        sock.destroy()
      }
      activeSockets.clear()
    },
    close: async (): Promise<void> => {
      for (const sock of Array.from(activeSockets)) sock.destroy()
      activeSockets.clear()
      await new Promise<void>((res) => server.close(() => res()))
    },
  }
}

describe('B-P4 Weak-network (~200ms RTT + injected WAN drops), cross-OS & deployment config resilience', () => {
  it('operates over ~200ms RTT proxy, reports UNCERTAIN on mid-flight drop, auto-reconnects, resyncs interests & snapshot without touching local recovery', async () => {
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken: 'bp4-wan-token',
    })
    const relayPort = Number(new URL(relay.url).port)
    const wanProxy = await startWanLatencyProxy(relayPort, 100) // ~200ms RTT

    const hostDir = await makeTempDir()
    const clientDir = await makeTempDir()

    const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
    const SESSION_ID = '22222222-2222-4222-8222-222222222222'
    const INCARNATION = '33333333-3333-4333-8333-333333333333'
    const MSG_1 = '44444444-4444-4444-8444-444444444444'
    const MSG_2 = '55555555-5555-4555-8555-555555555555'
    const NOW = '2026-12-10T02:30:00.000Z'

    let messagesCount = 1
    let stallInFlightMutation: (() => void) | undefined
    let hostPatchSubscriber: ((patch: ConversationPatch, progress: boolean) => void) | undefined

    const hostUtility = stubUtility({
      subscribeConversation: (listener) => {
        hostPatchSubscriber = listener
        return () => {
          hostPatchSubscriber = undefined
        }
      },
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
          ],
        },
      }),
      getProjectCatalog: async () => ({
        ok: true,
        value: {
          projects: [
            {
              id: PROJECT_ID,
              name: 'Pact',
              directoryPath: 'C:\\Work\\Pact',
              kind: 'git',
              createdAt: NOW,
            },
          ],
        },
      }),
      getSessionGroups: async (input) => ({
        ok: true,
        value: { kind: 'groups', projectId: input.projectId, revision: 1, groups: [] },
      }),
      getSessionPage: async (input) => ({
        ok: true,
        value: {
          kind: 'page',
          projectId: input.projectId,
          scope: input.scope,
          groupRevision: 1,
          revision: 1,
          sessions: [],
          hasGroups: false,
        },
      }),
      getConversation: async () => ({
        ok: true,
        value: {
          scope: 'messages',
          sessionId: SESSION_ID,
          observation: { incarnation: INCARNATION, sequence: messagesCount },
          header: {
            session: {
              id: SESSION_ID,
              title: 'WAN Test',
              titleSource: 'user',
              status: 'discussing',
              activity: { state: 'idle' },
              hasUnread: false,
              updatedAt: NOW,
            },
            commentsRevision: 0,
          },
          messages: Array.from({ length: messagesCount }, (_, idx) => ({
            kind: 'complete' as const,
            message: {
              id: idx === 0 ? MSG_1 : MSG_2,
              sessionId: SESSION_ID,
              role: idx === 0 ? ('user' as const) : ('assistant' as const),
              content: idx === 0 ? 'Initial WAN message' : 'Written during outage',
              contentRevision: 1,
              state: 'complete' as const,
              sequence: idx + 1,
              createdAt: NOW,
              updatedAt: NOW,
            },
            hasComments: false,
          })),
          runs: [],
          hasOlder: false,
          hasNewer: false,
        },
      }),
      renameSession: async () =>
        new Promise((resolveRename) => {
          stallInFlightMutation = () =>
            resolveRename({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'late' } })
        }),
    })

    let localRecoverCount = 0
    const clientUtility = stubUtility({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
      recoverSessionOrganization: async () => {
        localRecoverCount += 1
        return { ok: true, value: { ready: true } }
      },
    })

    // Cross-OS pair: Windows Host ('win32') <-> macOS Client ('darwin')!
    const hostService = new RemoteHostService({
      userDataDir: hostDir,
      utilityClient: hostUtility,
      secretStorage: memStorage,
      hostDeviceName: 'Windows Workstation',
      hostPlatform: 'win32',
      powerSave: { start: () => 1, stop: () => undefined },
    })

    let routerRef: ActiveHostRouter | undefined
    let routedRef: UtilityProcessClient | undefined
    let resyncCount = 0
    const clientService = new RemoteHostService({
      userDataDir: clientDir,
      utilityClient: clientUtility,
      secretStorage: memStorage,
      hostDeviceName: 'MacBook Air',
      hostPlatform: 'darwin',
      powerSave: { start: () => 1, stop: () => undefined },
      onActiveHostChangeRequested: (hostId) =>
        routerRef ? routerRef.activateHost(hostId) : Promise.resolve(),
      onHostDisconnectRequested: (hostId) => {
        routerRef?.disconnectHost(hostId)
      },
    })
    routerRef = new ActiveHostRouter(clientUtility, clientService, {
      onInterestsResyncNeeded: () => {
        resyncCount += 1
        if (routerRef?.isRemoteActive()) {
          void routedRef?.setConversationInterests([SESSION_ID]).catch(() => undefined)
        }
      },
    })

    try {
      // Host connects directly to Relay; Client connects through the ~200ms RTT WAN fault proxy
      // Note: Relay computes origin from Host header (`127.0.0.1:<proxyPort>`), so Host and Client
      // both connect through `wanProxy.url` (identical canonical origin).
      await hostService.saveRelaySettings({ relayUrl: wanProxy.url, relayToken: 'bp4-wan-token' })
      hostService.setHostEnabled(true)
      await clientService.saveRelaySettings({ relayUrl: wanProxy.url, relayToken: 'bp4-wan-token' })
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
        name: 'Windows Workstation',
        platform: 'win32',
        ed25519PublicKey: hostSnap.identity.ed25519PublicKey,
        x25519PublicKey: hostSnap.identity.x25519PublicKey,
        pairedAt: NOW,
      })

      // Cross-OS catalog read preserves Windows platform & Windows directory path
      const cat = await routerRef.readRemoteHostCatalog(hostSnap.identity.deviceId)
      expect(cat.ok).toBe(true)
      expect(cat.ok ? cat.value.hostPlatform : undefined).toBe('win32')
      expect(cat.ok ? cat.value.projects[0]?.directoryPath : undefined).toBe('C:\\Work\\Pact')

      // Activate Windows Host over ~200ms RTT link
      await routerRef.activateHost(hostSnap.identity.deviceId)
      expect(clientService.getStatus().activeHost.hostPlatform).toBe('win32')

      // Wait for initial session.ping -> session.pong RTT sample (~200ms+)
      expect(
        await waitFor(() => (clientService.getStatus().activeHost.latencyMs ?? 0) >= 120),
      ).toBe(true)

      // Verify coalesced live patch arrives over ~200ms WAN link
      const routed = routerRef.createRoutedWorkspaceClient()
      routedRef = routed
      const receivedPatches: ConversationPatch[] = []
      const unsub = routed.subscribeConversation((patch) => receivedPatches.push(patch))
      await routed.setConversationInterests([SESSION_ID])

      hostPatchSubscriber?.(
        {
          version: 'conversation-patch-v1',
          observation: { incarnation: INCARNATION, sequence: 1 },
          sessionId: SESSION_ID,
          session: {
            id: SESSION_ID,
            title: 'WAN Test',
            titleSource: 'user',
            status: 'discussing',
            activity: { state: 'agent_working', agentId: 'claude' },
            hasUnread: false,
            updatedAt: NOW,
          },
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
        },
        false,
      )
      expect(await waitFor(() => receivedPatches.length >= 1)).toBe(true)

      // Inject sudden WAN drop mid-flight during a mutation RPC
      const inFlight = routed.renameSession({ sessionId: SESSION_ID, title: 'Mid-Drop Rename' })
      expect(await waitFor(() => stallInFlightMutation !== undefined)).toBe(true)

      const resyncBeforeDrop = resyncCount
      messagesCount = 2 // New assistant message committed on Host during outage!
      wanProxy.dropAllConnections()

      const dropOutcome = await inFlight
      expect(dropOutcome.ok).toBe(false)
      expect(dropOutcome.ok ? undefined : dropOutcome.error.code).toBe('UNCERTAIN')
      stallInFlightMutation?.()

      // Local Utility recovery MUST remain untouched during remote outage
      await routed.recoverSessionOrganization()
      expect(localRecoverCount).toBe(0)

      // Both Host and Client auto-reconnect with exponential backoff & resync interests
      expect(
        await waitFor(
          () =>
            hostService.getStatus().relayConnected &&
            clientService.getStatus().activeHost.connectionState === 'connected' &&
            resyncCount > resyncBeforeDrop,
          12_000,
        ),
      ).toBe(true)

      // Single-page conversation snapshot resync recovers the message written during outage
      const snapRes = await routed.getConversation({ scope: 'messages', sessionId: SESSION_ID })
      expect(snapRes.ok).toBe(true)
      const snapMessages =
        snapRes.ok && snapRes.value.scope === 'messages' ? snapRes.value.messages : []
      expect(snapMessages).toHaveLength(2)
      expect(
        snapMessages[1]?.kind === 'complete' ? snapMessages[1].message.content : undefined,
      ).toBe('Written during outage')

      unsub()
    } finally {
      routerRef.dispose()
      clientService.dispose()
      hostService.dispose()
      await wanProxy.close()
      await relay.close()
    }
  }, 20_000)

  it('enforces cross-OS workspace path & secret-file guards for Windows and POSIX paths', () => {
    const SESSION_ID = '22222222-2222-4222-8222-222222222222'
    const deniedPaths = [
      '../secret.txt',
      '..\\secret.txt',
      '/etc/passwd',
      'C:\\Windows\\System32\\config\\SAM',
      '.env',
      'apps/desktop/.env.production',
      '.ssh/id_rsa',
      '.ssh\\id_ed25519',
      'certs/server.pem',
    ]
    const OWNER_KEY = '66666666-6666-4666-8666-666666666666'
    for (const badPath of deniedPaths) {
      const verdict = auditRemoteRpcRequest(
        'project-file.read.request',
        { input: { sessionId: SESSION_ID, path: badPath } },
        OWNER_KEY,
      )
      expect(verdict.ok, `Expected path to be denied: ${badPath}`).toBe(false)
    }
    const allowed = auditRemoteRpcRequest(
      'project-file.read.request',
      { input: { sessionId: SESSION_ID, path: 'src/index.ts' } },
      OWNER_KEY,
    )
    expect(allowed.ok).toBe(true)
  })

  it('ships hardened self-host deployment templates (Docker Compose, Caddyfile, .env.example, README)', async () => {
    const relayDir = resolve(import.meta.dirname, '../../../../../../packages/remote-relay')
    const [compose, caddy, envExample, readme] = await Promise.all([
      readFile(join(relayDir, 'docker-compose.yml'), 'utf8'),
      readFile(join(relayDir, 'Caddyfile'), 'utf8'),
      readFile(join(relayDir, '.env.example'), 'utf8'),
      readFile(join(relayDir, 'README.md'), 'utf8'),
    ])

    expect(compose).toContain("TRUST_PROXY: 'true'")
    expect(compose).toContain('PACT_RELAY_MAX_MONTHLY_BYTES')
    expect(compose).toContain('read_only: true')
    expect(compose).toContain('no-new-privileges:true')
    expect(caddy).toContain('Strict-Transport-Security')
    expect(caddy).toContain('handle /v1')
    expect(caddy).toContain('handle /healthz')
    expect(envExample).toContain('PACT_RELAY_MAX_MONTHLY_BYTES=20GiB')
    expect(envExample).toContain('PACT_RELAY_TOKEN=')
    expect(envExample).toContain('PACT_ALLOWED_HOST_IDS=')
    expect(readme).toContain('docker compose up -d')
    expect(readme).toContain('asia-southeast1')
    expect(readme).not.toMatch(/[\u3400-\u9fff]/u)
  })
})
