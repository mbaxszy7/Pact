import type {
  CodeIntelligenceChanged,
  CodeIntelligenceSettings,
  CodeServerStatus,
} from '@pact/contracts'

import type { Descriptor } from './server-descriptors'
import type { ServerDiscovery } from './server-discovery'
import type { WorkspaceScope } from './workspace-scope'

import { LanguageServerInstance } from './language-server-instance'
import { deadline, until } from './limits'

export class ServerPool {
  readonly servers = new Set<LanguageServerInstance>()
  private readonly life = new AbortController()
  private readonly probes = new Set<LanguageServerInstance>()
  private starting:
    | { key: string | undefined; task: Promise<LanguageServerInstance | undefined> }
    | undefined
  private readonly idle: NodeJS.Timeout
  private stopped = false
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
      for (const server of this.servers)
        if (server.ready && !server.busy && Date.now() - server.lastUsed >= 60000)
          void server.close().catch(() => undefined)
    }, 1000)
    this.idle.unref()
  }

  find(scope: WorkspaceScope, id: string) {
    return [...this.servers].find(
      (s) =>
        s.scope.workspaceGeneration === scope.workspaceGeneration &&
        s.launch.serverId === id &&
        s.ready,
    )
  }
  private async start(scope: WorkspaceScope, d: Descriptor, signal: AbortSignal, probe: boolean) {
    const settings = this.settings()
    const found = await this.discovery.discover(d, scope, settings, signal)
    if (!found.launch || this.stopped || this.settings().revision !== settings.revision)
      return undefined
    if (this.servers.size + this.probes.size >= 2) {
      const victim = [...this.servers]
        .filter((s) => !s.busy && s.ready)
        .toSorted(
          (a, b) =>
            Number(b.launch.serverId === 'angular') - Number(a.launch.serverId === 'angular') ||
            a.lastUsed - b.lastUsed,
        )[0]
      if (!victim || probe) return undefined
      await victim.close()
    }
    signal.throwIfAborted()
    if (
      this.stopped ||
      this.servers.size + this.probes.size >= 2 ||
      this.settings().revision !== settings.revision
    )
      return undefined
    const status = found.status
    const slots = probe ? this.probes : this.servers
    const changed = () => {
      if (probe) return
      if (server.lifetime.signal.aborted) this.invalidate(server.generation)
      const phase = this.servers.has(server) ? server.phase : 'idle'
      const eventStatus: CodeServerStatus = {
        serverId: d.id,
        displayName: d.custom ? d.id : d.displayName,
        availability: status.availability,
        phase,
        ...(phase !== 'idle' ? { serverGeneration: server.generation } : {}),
      }
      this.notify({
        type: 'code-intelligence.changed',
        projectId: scope.projectId,
        workspaceGeneration: scope.workspaceGeneration,
        statuses: [eventStatus],
      })
    }
    const server = new LanguageServerInstance(scope, found.launch, changed, () => {
      slots.delete(server)
      changed()
    })
    slots.add(server)
    changed()
    try {
      await server.start(signal)
      if (probe) {
        await server.close()
        if (!server.handshakeComplete) return undefined
      } else {
        const replaySignal = AbortSignal.any([
          this.life.signal,
          server.lifetime.signal,
          AbortSignal.timeout(5000),
        ])
        await until(this.replay(server, d, replaySignal), replaySignal)
        replaySignal.throwIfAborted()
        server.markReady()
      }
      return server
    } catch {
      await server.close().catch(() => undefined)
      return undefined
    }
  }
  async acquire(
    scope: WorkspaceScope,
    d: Descriptor,
    signal: AbortSignal,
    probe = false,
  ): Promise<LanguageServerInstance | undefined> {
    signal.throwIfAborted()
    if (this.stopped) return undefined
    const existing = this.find(scope, d.id)
    if (existing && !probe) return existing
    const key = probe
      ? undefined
      : JSON.stringify([scope.workspaceGeneration, d.id, this.settings().revision])
    if (this.starting) {
      const flight = this.starting
      if (key && flight.key === key) return until(flight.task, signal)
      await until(
        flight.task.catch(() => undefined),
        signal,
      )
      return this.acquire(scope, d, signal, probe)
    }
    const owned = AbortSignal.any([this.life.signal, AbortSignal.timeout(10000)])
    const task = this.start(scope, d, owned, probe).finally(() => {
      this.starting = undefined
    })
    this.starting = { key, task }
    return until(task, signal)
  }
  async use<T>(server: LanguageServerInstance, work: () => Promise<T>) {
    if (!server.ready) throw new Error('Server unavailable')
    server.busy++
    try {
      const result = await work()
      if (!server.ready) throw new Error('Server changed')
      return result
    } finally {
      server.busy--
      server.lastUsed = Date.now()
    }
  }
  async stop(match: (server: LanguageServerInstance) => boolean, at = Date.now() + 4000) {
    await Promise.all([...this.servers].filter(match).map((server) => server.close(at)))
  }
  async dispose(at: number) {
    this.stopped = true
    this.life.abort()
    clearInterval(this.idle)
    await until(
      Promise.all([
        this.stop(() => true, at),
        this.starting?.task.catch(() => undefined),
        ...[...this.probes].map((server) => server.close(at)),
      ]),
      deadline(at),
    )
  }
}
