import type {
  CodeIntelligenceChanged,
  CodeIntelligenceSettings,
  CodeServerStatus,
} from '@pact/contracts'

import type { ServerWorkspaceScope as WorkspaceScope } from './workspace-scope'

import { LanguageServerInstance, type StopReason } from './language-server-instance'
import { deadline, until } from './limits'
import { descriptors, type Descriptor } from './server-descriptors'
import { recordCodeDiagnostic, type Discovery, type ServerDiscovery } from './server-discovery'

const MAX_POOL_SLOTS = 3

interface Slot {
  server: LanguageServerInstance
  status: CodeServerStatus
  revision: string
  probe: boolean
  starting?: Promise<LanguageServerInstance | undefined>
}
type Match = (scope: WorkspaceScope, serverId: string) => boolean
const keyOf = (scope: WorkspaceScope, id: string) => scope.workspaceGeneration + ':' + id
const canEvict = (s: LanguageServerInstance) => s.transportReady && !s.busy && !s.pendingCount

export class ServerPool {
  private readonly slots = new Set<Slot>()
  private readonly life = new AbortController()
  private readonly failures = new Map<
    string,
    { scope: WorkspaceScope; status: CodeServerStatus; revision: string; retryAfter: number }
  >()
  private readonly idle: NodeJS.Timeout
  constructor(
    private readonly discovery: ServerDiscovery,
    private readonly settings: () => CodeIntelligenceSettings,
    private readonly notify: (event: CodeIntelligenceChanged) => void,
    private readonly replay: (
      server: LanguageServerInstance,
      d: Descriptor,
      signal: AbortSignal,
    ) => Promise<void>,
    private readonly invalidate: (generation: string) => void,
  ) {
    this.idle = setInterval(() => {
      const now = Date.now()
      for (const { server, probe } of this.slots) {
        void server.recheckRelease()
        server.tickMaintenance(now)
        if (probe || !canEvict(server)) continue
        const ttl = server.documents.size
          ? 900_000
          : server.hasOpenedDocument || server.hasRespondedToQuery
            ? 600_000
            : 60_000
        if (now - server.lastUsed >= ttl)
          void server.close(undefined, 'idle').catch(() => undefined)
      }
    }, 1000)
    this.idle.unref()
  }
  get servers() {
    return [...this.slots].filter((slot) => !slot.probe).map((slot) => slot.server)
  }
  private revision(scope: WorkspaceScope, id: string) {
    return [
      this.settings().revision,
      this.discovery.revision,
      id === 'typescript' ? this.discovery.configRevision(scope) : 0,
    ].join(':')
  }
  clearFailures(match?: Match) {
    for (const [key, f] of this.failures)
      if (!match || match(f.scope, f.status.serverId)) this.failures.delete(key)
  }
  private failure(scope: WorkspaceScope, id: string) {
    const key = keyOf(scope, id)
    const f = this.failures.get(key)
    if (f && f.revision !== this.revision(scope, id)) {
      this.failures.delete(key)
      return undefined
    }
    return f
  }
  private slot(scope: WorkspaceScope, id: string) {
    return [...this.slots].find(
      (s) =>
        !s.probe &&
        s.server.scope.workspaceGeneration === scope.workspaceGeneration &&
        s.status.serverId === id,
    )
  }
  find(scope: WorkspaceScope, id: string) {
    const server = this.slot(scope, id)?.server
    return server?.transportReady ? server : undefined
  }
  active(scope: WorkspaceScope, id: string) {
    const server = this.slot(scope, id)?.server
    return server && !server.lifetime.signal.aborted ? server : undefined
  }
  projectServerStatus(
    scope: WorkspaceScope,
    d: Descriptor,
    found?: Discovery,
    mode: 'remote' | 'local' | 'push' = 'local',
  ): CodeServerStatus | undefined {
    const slot = this.slot(scope, d.id)
    const failure = this.failure(scope, d.id)
    const active = this.active(scope, d.id)
    const server =
      !found?.launch || active?.launch.runtimeFingerprint === found.launch.runtimeFingerprint
        ? active
        : undefined
    const source = found?.status ?? (server ? slot?.status : failure?.status)
    if (!source) return undefined
    const runnable = source.availability === 'available' || source.availability === 'builtin'
    const status: CodeServerStatus = {
      ...source,
      phase: runnable ? (server?.reportedPhase ?? (failure ? 'failed' : 'idle')) : 'idle',
    }
    if (server && runnable) status.serverGeneration = server.generation
    if (mode !== 'local') {
      delete status.executablePath
      delete status.nodeExecutablePath
      if (d.custom) status.displayName = d.id
      if (mode === 'remote') {
        delete status.engineKind
        delete status.compatibilityIssue
      }
    }
    return status
  }
  retireGeneration(generation: string, reason: StopReason) {
    const slot = [...this.slots].find((s) => s.server.generation === generation)
    return slot?.server.close(undefined, reason) ?? Promise.resolve()
  }
  private changed(slot: Slot, d: Descriptor) {
    const { server, status, probe } = slot
    const { scope, stopReason } = server
    if (probe) return
    if (stopReason) {
      this.invalidate(server.generation)
      if (stopReason === 'shutdown' || stopReason === 'reconfigured') return
      if (
        stopReason !== 'idle' &&
        stopReason !== 'evicted' &&
        !this.life.signal.aborted &&
        slot.revision.startsWith(this.settings().revision + ':')
      ) {
        const key = keyOf(scope, d.id)
        this.failures.delete(key)
        if (this.failures.size >= 32) this.failures.delete(this.failures.keys().next().value!)
        this.failures.set(key, {
          scope,
          status,
          revision: this.revision(scope, d.id),
          retryAfter: Date.now() + 3000,
        })
      }
    }
    const row = this.projectServerStatus(scope, d, { status }, 'push')
    if (row)
      this.notify({
        type: 'code-intelligence.changed',
        projectId: scope.projectId,
        workspaceGeneration: scope.workspaceGeneration,
        statuses: [row],
      })
  }

  async acquire(
    scope: WorkspaceScope,
    requested: Descriptor,
    signal: AbortSignal,
    probe = false,
    documentPath?: string,
    attempts = 0,
  ): Promise<LanguageServerInstance | undefined> {
    signal.throwIfAborted()
    if (this.life.signal.aborted) return undefined
    const settings = this.settings()
    const d = descriptors(settings, scope.projectId).find((item) => item.id === requested.id)
    if (!d) return undefined
    const backingOff = () => !probe && (this.failure(scope, d.id)?.retryAfter ?? 0) > Date.now()
    if (backingOff()) return undefined
    const revision = this.revision(scope, d.id)
    const retry = () =>
      attempts < 3 ? this.acquire(scope, d, signal, probe, documentPath, attempts + 1) : undefined
    const found = await this.discovery.discover(d, scope, settings, signal, false, documentPath)
    signal.throwIfAborted()
    if (this.life.signal.aborted) return undefined
    if (revision !== this.revision(scope, d.id)) return retry()
    // Both the creator and joiners can outlive the revision that started the slot.
    const awaitStart = async (slot: Slot, task: NonNullable<Slot['starting']>) => {
      const started = await until(task, signal)
      signal.throwIfAborted()
      if (this.life.signal.aborted) return undefined
      if (started && slot.revision === this.revision(scope, d.id)) return started
      if (!started && (probe || slot.server.stopReason !== 'reconfigured')) return undefined
      return retry()
    }
    const existing = !probe && this.slot(scope, d.id)
    if (existing) {
      const { server } = existing
      if (existing.starting && existing.revision !== revision)
        return awaitStart(existing, existing.starting)
      if (
        !server.stopReason &&
        server.launch.runtimeFingerprint === found.launch?.runtimeFingerprint
      ) {
        if (existing.starting) return awaitStart(existing, existing.starting)
        existing.status = found.status
        existing.revision = revision
        return server.transportReady ? server : undefined
      }
      await until(this.retireGeneration(server.generation, 'reconfigured'), signal)
      if (!found.launch) return undefined
      return retry()
    }
    if (!found.launch || backingOff()) return undefined
    if (this.slots.size >= MAX_POOL_SLOTS) {
      const victim = this.servers
        .filter(canEvict)
        .toSorted(
          (a, b) =>
            Number(b.launch.serverId === 'angular') - Number(a.launch.serverId === 'angular') ||
            Number(a.documents.size > 0) - Number(b.documents.size > 0) ||
            a.lastUsed - b.lastUsed,
        )[0]
      if (!victim || probe || attempts >= 3) return undefined
      await until(victim.close(undefined, 'evicted'), signal)
      return retry()
    }

    // No await between capacity check and reservation. Only physical release frees a slot.
    const server = new LanguageServerInstance(
      scope,
      found.launch,
      () => this.changed(slot, d),
      () => {
        this.slots.delete(slot)
      },
    )
    const slot: Slot = { server, probe, status: found.status, revision }
    this.slots.add(slot)
    slot.starting = this.start(slot, d).finally(() => {
      delete slot.starting
    })
    return awaitStart(slot, slot.starting)
  }
  private async start(slot: Slot, d: Descriptor) {
    const { server, probe, revision } = slot
    const { scope, launch } = server
    const current = () => !this.life.signal.aborted && revision === this.revision(scope, d.id)
    const signal = AbortSignal.any([
      this.life.signal,
      server.lifetime.signal,
      AbortSignal.timeout(d.id === 'java' ? 22000 : 20000),
    ])
    const started = performance.now()
    this.changed(slot, d)
    try {
      await until(server.start(signal, current), signal)
      if (!current()) throw new Error('Stale startup')
      if (probe) {
        await server.close()
        if (!current() || !server.handshakeComplete) throw new Error('Handshake failed')
      } else {
        const replaySignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
        await until(this.replay(server, d, replaySignal), replaySignal)
        replaySignal.throwIfAborted()
        if (!current()) throw new Error('Stale replay')
        this.failures.delete(keyOf(scope, d.id))
        server.markReady()
      }
      recordCodeDiagnostic(
        started,
        { stage: 'startup', outcome: 'ok', engineKind: launch.engineKind },
        d.id,
      )
      return server
    } catch (error) {
      if (current() && server.stopReason !== 'reconfigured')
        recordCodeDiagnostic(
          started,
          {
            stage: 'startup',
            outcome: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'failed',
            engineKind: launch.engineKind,
          },
          d.id,
        )
      await server
        .close(undefined, current() ? 'startup_failed' : 'reconfigured')
        .catch(() => undefined)
      return undefined
    }
  }
  async use<T>(server: LanguageServerInstance, work: () => Promise<T>) {
    if (!server.transportReady) throw new Error('Server unavailable')
    server.busy++
    try {
      const value = await work()
      if (!server.transportReady) throw new Error('Server changed')
      return value
    } finally {
      server.busy--
      server.lastUsed = Date.now()
    }
  }
  async stop(match: Match, at = Date.now() + 4000) {
    this.clearFailures(match)
    const pending = [...this.slots].filter(({ server }) =>
      match(server.scope, server.launch.serverId),
    )
    await until(
      Promise.all(
        pending.flatMap(({ server, starting }) => [
          server.close(at, this.life.signal.aborted ? 'shutdown' : 'reconfigured'),
          starting ?? Promise.resolve(),
        ]),
      ),
      deadline(at),
    )
  }
  async dispose(at: number) {
    this.life.abort()
    clearInterval(this.idle)
    await this.stop(() => true, at)
  }
}
