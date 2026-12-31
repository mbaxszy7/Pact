import { dirname } from 'node:path'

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
    | {
        scope: WorkspaceScope
        serverId: string
        cancel: AbortController
        key: string | undefined
        task: Promise<LanguageServerInstance | undefined>
      }
    | undefined
  private readonly lastHints = new Map<
    string,
    { scope: WorkspaceScope; serverId: string; configRevision: number; hint: string }
  >()
  private readonly failures = new Map<
    string,
    {
      scope: WorkspaceScope
      serverId: string
      retryAfter: number
      settingsRevision: number
      discoveryRevision: number
      configRevision: number
    }
  >()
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
      this.recheckReleases()
      for (const server of this.servers)
        if (
          server.ready &&
          !server.busy &&
          server.pendingCount === 0 &&
          Date.now() - server.lastUsed >= (server.documents.size ? 900000 : 60000)
        )
          void server.close().catch(() => undefined)
    }, 1000)
    this.idle.unref()
  }

  clearFailures(match?: (scope: WorkspaceScope, serverId: string) => boolean) {
    for (const [key, entry] of this.lastHints)
      if (!match || match(entry.scope, entry.serverId)) this.lastHints.delete(key)
    for (const [key, failure] of this.failures)
      if (!match || match(failure.scope, failure.serverId)) this.failures.delete(key)
  }
  hintFor(scope: WorkspaceScope, id: string) {
    const active = this.active(scope, id)?.hintRelativePath
    if (active) return active
    const entry = this.lastHints.get(scope.workspaceGeneration + ':' + id)
    if (
      entry &&
      (id !== 'typescript' || entry.configRevision === this.discovery.configRevision(scope))
    )
      return entry.hint
    return undefined
  }
  private failure(scope: WorkspaceScope, id: string) {
    const key = scope.workspaceGeneration + ':' + id
    const record = this.failures.get(key)
    if (
      record &&
      (record.settingsRevision !== this.settings().revision ||
        record.discoveryRevision !== this.discovery.revision ||
        (id === 'typescript' && record.configRevision !== this.discovery.configRevision(scope)))
    ) {
      this.failures.delete(key)
      return undefined
    }
    return record
  }
  failedPhase(scope: WorkspaceScope, id: string) {
    return this.failure(scope, id) && !this.active(scope, id) ? ('failed' as const) : undefined
  }

  private recheckReleases() {
    for (const server of [...this.servers, ...this.probes]) void server.recheckRelease()
  }
  find(scope: WorkspaceScope, id: string) {
    return [...this.servers].find(
      (s) =>
        s.scope.workspaceGeneration === scope.workspaceGeneration &&
        s.launch.serverId === id &&
        s.ready,
    )
  }
  active(scope: WorkspaceScope, id: string) {
    return (
      this.find(scope, id) ??
      [...this.servers].find(
        (s) =>
          s.scope.workspaceGeneration === scope.workspaceGeneration &&
          s.launch.serverId === id &&
          !s.lifetime.signal.aborted,
      )
    )
  }
  private async start(
    scope: WorkspaceScope,
    d: Descriptor,
    explicitCancel: AbortSignal,
    startSignal: AbortSignal,
    probe: boolean,
    configDirKey: string,
    hintRelativePath?: string,
  ) {
    const failureKey = scope.workspaceGeneration + ':' + d.id
    const settings = this.settings()
    const revision = this.discovery.revision
    const configRevision = d.id === 'typescript' ? this.discovery.configRevision(scope) : 0
    const current = () =>
      !this.stopped &&
      !explicitCancel.aborted &&
      this.settings().revision === settings.revision &&
      revision === this.discovery.revision &&
      (!configRevision || configRevision === this.discovery.configRevision(scope))
    const found = await this.discovery.discover(
      d,
      scope,
      settings,
      startSignal,
      false,
      hintRelativePath,
    )
    if (!current()) return undefined
    const hint =
      found.status.engineKind === 'ts-legacy' || found.status.compatibilityIssue !== undefined
        ? hintRelativePath
        : undefined
    if (hint) {
      this.lastHints.delete(failureKey)
      if (this.lastHints.size >= 16) this.lastHints.delete(this.lastHints.keys().next().value!)
      this.lastHints.set(failureKey, { scope, serverId: d.id, configRevision, hint })
    }
    await Promise.all(
      [...this.servers, ...this.probes]
        .map((server) => server.recheckRelease())
        .filter((pending): pending is Promise<void> => pending !== undefined),
    )
    for (const old of this.servers) {
      if (
        old.scope.workspaceGeneration === scope.workspaceGeneration &&
        old.launch.serverId === d.id &&
        !old.ready
      ) {
        // oxlint-disable-next-line no-await-in-loop -- Release the previous generation before reusing its slot.
        await old.close()
      }
    }
    if (!current()) return undefined
    const existing = this.find(scope, d.id)
    // A handshake has its own slot. The following status probe reconciles the live instance.
    if (existing && !probe) {
      // A legacy project upgrades the whole live workspace until its inputs change.
      if (
        existing.launch.engineKind === 'ts-legacy' &&
        found.launch?.engineKind === 'tsgo' &&
        existing.settingsRevision === settings.revision &&
        existing.discoveryRevision === revision &&
        existing.configRevision === configRevision
      )
        return existing
      if (existing.launch.runtimeFingerprint !== found.launch?.runtimeFingerprint) {
        existing.superseded = true
        await existing.close()
      } else {
        existing.settingsRevision = settings.revision
        existing.discoveryRevision = revision
        if (hint || existing.configRevision !== configRevision) existing.hintRelativePath = hint
        existing.markConfigDirVerified(configDirKey, configRevision)
        return existing
      }
    }
    if (!found.launch) return undefined
    if (this.servers.size + this.probes.size >= 2) {
      const victim = [...this.servers]
        .filter((s) => !s.busy && s.ready)
        .toSorted(
          (a, b) =>
            Number(b.launch.serverId === 'angular') - Number(a.launch.serverId === 'angular') ||
            Number(a.documents.size > 0) - Number(b.documents.size > 0) ||
            a.lastUsed - b.lastUsed,
        )[0]
      if (!victim || probe) return undefined
      await victim.close()
    }
    if (!current() || this.servers.size + this.probes.size >= 2) return undefined
    const status = found.status
    const slots = probe ? this.probes : this.servers
    const changed = () => {
      if (probe) return
      if (server.lifetime.signal.aborted) this.invalidate(server.generation)
      if (server.superseded) return
      const phase =
        this.failedPhase(scope, d.id) ?? (this.servers.has(server) ? server.phase : 'idle')
      if (phase === 'idle' && this.active(scope, d.id)) return
      const eventStatus: CodeServerStatus = {
        serverId: d.id,
        displayName: d.custom ? d.id : d.displayName,
        availability: status.availability,
        engineKind: status.engineKind,
        compatibilityIssue: status.compatibilityIssue,
        phase,
        ...(phase !== 'idle' && phase !== 'failed' ? { serverGeneration: server.generation } : {}),
      }
      this.notify({
        type: 'code-intelligence.changed',
        projectId: scope.projectId,
        workspaceGeneration: scope.workspaceGeneration,
        statuses: [eventStatus],
      })
    }
    const server = new LanguageServerInstance(
      scope,
      found.launch,
      settings.revision,
      revision,
      configRevision,
      changed,
      () => {
        slots.delete(server)
        if (server.superseded) this.invalidate(server.generation)
        else if (!this.failedPhase(scope, d.id)) changed()
      },
    )
    server.markConfigDirVerified(configDirKey)
    server.hintRelativePath = hint
    slots.add(server)
    changed()
    try {
      await until(server.start(startSignal, current), startSignal)
      startSignal.throwIfAborted()
      if (!current()) throw new Error('Stale server initialization')
      if (probe) {
        await server.close()
        if (!current() || !server.handshakeComplete) return undefined
      } else {
        const replaySignal = AbortSignal.any([
          startSignal,
          server.lifetime.signal,
          AbortSignal.timeout(5000),
        ])
        await until(this.replay(server, d, replaySignal), replaySignal)
        replaySignal.throwIfAborted()
        if (!current()) throw new Error('Stale document replay')
        this.failures.delete(failureKey)
        server.markReady()
      }
      return server
    } catch {
      const failed = !probe && current()
      if (failed) {
        this.failures.delete(failureKey)
        if (this.failures.size >= 32) this.failures.delete(this.failures.keys().next().value!)
        this.failures.set(failureKey, {
          scope,
          serverId: d.id,
          retryAfter: Date.now() + 3000,
          settingsRevision: settings.revision,
          discoveryRevision: revision,
          configRevision,
        })
        if (server.lifetime.signal.aborted) changed()
      }
      if (!server.lifetime.signal.aborted) await server.close().catch(() => undefined)
      return undefined
    }
  }
  async acquire(
    scope: WorkspaceScope,
    d: Descriptor,
    signal: AbortSignal,
    probe = false,
    hintRelativePath?: string,
  ): Promise<LanguageServerInstance | undefined> {
    signal.throwIfAborted()
    if (this.stopped) return undefined
    if (!probe && (this.failure(scope, d.id)?.retryAfter ?? 0) > Date.now()) return undefined
    const configDirKey = hintRelativePath && d.id === 'typescript' ? dirname(hintRelativePath) : '.'
    const existing = !probe && this.find(scope, d.id)
    const settingsRevision = this.settings().revision
    const configRevision = d.id === 'typescript' ? this.discovery.configRevision(scope) : 0
    if (
      existing &&
      existing.settingsRevision === settingsRevision &&
      existing.discoveryRevision === this.discovery.revision &&
      existing.configRevision === configRevision &&
      (d.id !== 'typescript' ||
        existing.launch.engineKind === 'ts-legacy' ||
        existing.verifiedConfigDirs.has(configDirKey))
    )
      return existing
    const key = probe
      ? undefined
      : JSON.stringify([
          scope.workspaceGeneration,
          d.id,
          settingsRevision,
          this.discovery.revision,
          configRevision,
          configDirKey,
        ])
    if (this.starting) {
      const flight = this.starting
      if (!flight.cancel.signal.aborted && key && flight.key === key)
        return until(flight.task, signal)
      await until(
        flight.task.catch(() => undefined),
        signal,
      )
      return this.acquire(scope, d, signal, probe, hintRelativePath)
    }
    const cancel = new AbortController()
    const explicitCancel = AbortSignal.any([cancel.signal, this.life.signal])
    const timeoutSignal = AbortSignal.timeout(d.id === 'java' ? 22000 : 20000)
    const startSignal = AbortSignal.any([explicitCancel, timeoutSignal])
    const task = this.start(
      scope,
      d,
      explicitCancel,
      startSignal,
      probe,
      configDirKey,
      hintRelativePath,
    )
      .catch((error) => {
        if (startSignal.aborted) return undefined
        throw error
      })
      .finally(() => {
        this.starting = undefined
      })
    this.starting = { key, task, scope, serverId: d.id, cancel }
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
  async stop(match: (scope: WorkspaceScope, serverId: string) => boolean, at = Date.now() + 4000) {
    this.clearFailures(match)
    this.recheckReleases()
    const flight = this.starting
    const pending = flight && match(flight.scope, flight.serverId) ? flight : undefined
    pending?.cancel.abort()
    const closing = [...this.servers, ...this.probes]
      .filter((s) => match(s.scope, s.launch.serverId))
      .map((s) => {
        s.superseded = true
        return s.close(at)
      })
    await until(Promise.all([...closing, pending?.task.catch(() => undefined)]), deadline(at))
  }
  async dispose(at: number) {
    this.stopped = true
    this.life.abort()
    clearInterval(this.idle)
    await this.stop(() => true, at)
  }
}
