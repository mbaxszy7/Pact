import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type {
  AttachCodeIntelligenceInput,
  CancelCodeIntelligenceRequestInput,
  CodeIntelligenceChanged,
  CodeIntelligenceOwner as Caller,
  CodeIntelligenceSettings,
  CodeServerStatus,
  CodeUnsupportedReason,
  ConfigureCodeIntelligenceServerInput,
  GetCodeIntelligenceStatusInput,
  QueryCodeLocationsInput,
  ReadCodeHoverInput,
  ReadCodeSymbolsInput,
  ReadCodeTargetInput,
  ReleaseCodeIntelligenceInput,
  ReprobeCodeIntelligenceServerInput,
  SearchWorkspaceTextInput,
  SyncCodeIntelligenceDocumentsInput,
  SyncCodeIntelligenceDocumentsResult,
  QueryCodeLocationsResult,
  ReadCodeHoverResult,
  ReadCodeSymbolsResult,
} from '@pact/contracts'
import type { PactDatabase } from '@pact/persistence'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'
import type { LanguageServerInstance } from './language-server-instance'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import { CodeResults, hover, supported, type Query } from './code-queries'
import { ExternalTargetGrants } from './external-target-grants'
import { until, deadline } from './limits'
import { RipgrepTextSearch } from './ripgrep-text-search'
import { descriptors, languageFor, type Descriptor } from './server-descriptors'
import { angularWorkspace, ServerDiscovery } from './server-discovery'
import { ServerPool } from './server-pool'
import { configure, publicServers } from './server-settings'
import { workspaceScope, readWorkspaceDocument, type WorkspaceScope } from './workspace-scope'

interface Lease extends Caller {
  leaseId: string
  scope: WorkspaceScope
  cancel: AbortController
  documents: Map<string, string>
  desiredRevision: number
  desiredDocuments?: SyncCodeIntelligenceDocumentsInput['documents']
  syncActive?: boolean
  pendingSync?: { start: () => void; supersede: () => void }
  latestHover?: AbortController
}
type Operation = CancelCodeIntelligenceRequestInput
function sameOwner(a: Caller, b: Caller) {
  return (
    a.ownerKey === b.ownerKey &&
    a.connectionId === b.connectionId &&
    !!a.remoteRestricted === !!b.remoteRestricted
  )
}
function grantOwner(lease: Lease) {
  return {
    leaseId: lease.leaseId,
    sessionId: lease.scope.sessionId,
    ownerKey: lease.ownerKey,
    connectionId: lease.connectionId,
    workspaceGeneration: lease.scope.workspaceGeneration,
  }
}
function opKey(input: Operation, caller: Caller) {
  return JSON.stringify([
    caller.ownerKey,
    caller.connectionId,
    !!caller.remoteRestricted,
    input.sessionId,
    input.leaseId,
    input.operationId,
  ])
}
function historical(kind: string | undefined) {
  return kind !== undefined && kind !== 'file' && kind !== 'diff_modified'
}

export class CodeIntelligenceService {
  private readonly pendingOwners = new Map<AbortController, Caller>()
  private readonly leases = new Map<string, Lease>()
  private readonly operations = new Map<string, AbortController>()
  private readonly grants = new ExternalTargetGrants()
  private readonly discovery: ServerDiscovery
  private readonly probes = new Map<string, Promise<CodeServerStatus[]>>()
  private readonly pool: ServerPool
  private readonly search = new RipgrepTextSearch()
  private readonly latestSearch = new Map<string, AbortController>()
  private searchTail: Promise<void> = Promise.resolve()
  private readonly life = new AbortController()
  private activeTotal = 0
  private activeHover = 0
  private readonly inFlightTasks = new Set<Promise<unknown>>()
  private readonly inFlightLocations = new Map<
    string,
    {
      cancel: AbortController
      waiters: number
      task: Promise<CodeResults>
      handoff?: NodeJS.Timeout
    }
  >()
  constructor(
    private readonly db: PactDatabase,
    private readonly manager: SessionWorktreeManager,
    runtime: RuntimePreparation,
    private readonly notify: (event: CodeIntelligenceChanged) => void,
  ) {
    this.discovery = new ServerDiscovery(
      runtime,
      (file) =>
        manager.isManagedWorktreePath(file) ||
        [...this.leases.values()].some((lease) => isPathInsideRoot(file, lease.scope.repoRoot)),
    )
    this.pool = new ServerPool(
      this.discovery,
      () => this.settings(),
      notify,
      (server, d, signal) => this.replay(server, d, signal),
      (generation) => this.grants.revoke((g) => g.serverGeneration === generation),
    )
  }
  private settings() {
    return this.db.codeIntelligenceSettingsRepository.get()
  }
  private async run<T>(
    ms: number,
    work: (signal: AbortSignal, releaseSlot: () => void) => Promise<T>,
    extra?: AbortSignal,
    isHover = false,
  ) {
    if (
      this.activeTotal >= 24 ||
      (isHover && this.activeHover >= 18) ||
      this.inFlightTasks.size >= 48 ||
      (isHover && this.inFlightTasks.size >= 36)
    )
      throw new Error('Code intelligence busy')
    const signal = AbortSignal.any([
      this.life.signal,
      AbortSignal.timeout(ms),
      ...(extra ? [extra] : []),
    ])
    signal.throwIfAborted()
    this.activeTotal++
    if (isHover) this.activeHover++
    let released = false
    const releaseSlot = () => {
      if (released) return
      released = true
      this.activeTotal--
      if (isHover) this.activeHover--
    }
    signal.addEventListener('abort', releaseSlot, { once: true })
    try {
      const task = work(signal, releaseSlot)
      this.inFlightTasks.add(task)
      void task.finally(() => this.inFlightTasks.delete(task)).catch(() => undefined)
      return await until(task, signal)
    } finally {
      signal.removeEventListener('abort', releaseSlot)
      releaseSlot()
    }
  }
  private lease(id: string, caller: Caller) {
    const value = this.leases.get(id)
    if (!value || !sameOwner(value, caller)) throw new Error('Invalid lease')
    return value
  }
  private async scope(
    input: GetCodeIntelligenceStatusInput,
    caller: Caller,
    signal: AbortSignal,
    reuse = false,
  ) {
    const lease = input.leaseId ? this.lease(input.leaseId, caller) : undefined
    if (lease && lease.scope.sessionId !== input.sessionId) throw new Error('Invalid session')
    const check =
      reuse && lease
        ? lease.scope.assertPresent().then(() => lease.scope)
        : workspaceScope(this.db, this.manager, input.sessionId, signal)
    const scope = await check.catch(async (error) => {
      const busy =
        (error instanceof Error && /WORKSPACE_BUSY|busy/iu.test(error.message)) ||
        (typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'WORKSPACE_BUSY')
      if (lease && !signal.aborted && !busy)
        await this.releaseCodeIntelligence({ leaseId: lease.leaseId }, caller)
      throw error
    })
    if (lease && lease.scope.workspaceGeneration !== scope.workspaceGeneration) {
      await this.releaseCodeIntelligence({ leaseId: lease.leaseId }, caller)
      throw new Error('Workspace changed')
    }
    signal.throwIfAborted()
    lease?.cancel.signal.throwIfAborted()
    return scope
  }
  private async statuses(scope: WorkspaceScope, remote: boolean, signal: AbortSignal) {
    const settings = this.settings()
    const key = JSON.stringify([
      scope.workspaceGeneration,
      settings.revision,
      this.discovery.revision,
      this.discovery.configRevision(scope),
      remote,
    ])
    const current = this.probes.get(key)
    if (current) return until(current, signal)
    if (this.probes.size >= 2) throw new Error('Discovery busy')
    const task = this.probeServers(scope, remote, signal, settings)
    this.probes.set(key, task)
    try {
      return await task
    } finally {
      this.probes.delete(key)
    }
  }
  private tsHintFor(scope: WorkspaceScope) {
    const hint = this.pool.hintFor(scope, 'typescript')
    if (hint) return hint
    for (const lease of this.leases.values()) {
      if (lease.scope.workspaceGeneration !== scope.workspaceGeneration) continue
      for (const path of lease.documents.keys()) if (/\.[cm]?[jt]sx?$/iu.test(path)) return path
    }
    return undefined
  }
  private async probeServers(
    scope: WorkspaceScope,
    remote: boolean,
    signal: AbortSignal,
    settings: CodeIntelligenceSettings,
  ) {
    const revision = this.discovery.revision
    const configRevision = this.discovery.configRevision(scope)
    const statuses: CodeServerStatus[] = []
    for (const descriptor of descriptors(settings, scope.projectId)) {
      signal.throwIfAborted()
      const running = this.pool.active(scope, descriptor.id)
      // oxlint-disable-next-line no-await-in-loop -- Keep only one executable verification in memory per probe.
      const { status, launch } = await this.discovery.discover(
        descriptor,
        scope,
        settings,
        signal,
        false,
        descriptor.id === 'typescript' ? this.tsHintFor(scope) : undefined,
      )
      const revoked = status.availability === 'approval_invalidated'
      if (
        revision === this.discovery.revision &&
        (revoked ||
          (!remote &&
            running &&
            !running.lifetime.signal.aborted &&
            (descriptor.id !== 'typescript' ||
              configRevision === this.discovery.configRevision(scope)) &&
            running.launch.runtimeFingerprint !== launch?.runtimeFingerprint)) &&
        settings.revision === this.settings().revision
      ) {
        // Retire stale launches without waiting for shutdown or starting work from a status read.
        void this.pool
          .stop(
            (candidate, id) =>
              candidate.workspaceGeneration === scope.workspaceGeneration && id === descriptor.id,
          )
          .catch(() => undefined)
      }
      const active = !revoked && this.pool.active(scope, descriptor.id)
      if (active) {
        status.phase = active.phase
        status.serverGeneration = active.generation
      } else if (this.pool.failedPhase(scope, descriptor.id)) status.phase = 'failed'
      if (remote) {
        delete status.executablePath
        delete status.nodeExecutablePath
        delete status.engineKind
        delete status.compatibilityIssue
        if (descriptor.custom) status.displayName = descriptor.id
      }
      statuses.push(status)
    }
    return remote && statuses.length > 23
      ? statuses.filter((status) => status.serverId !== 'java')
      : statuses
  }
  async releaseOwnerLeases(caller: Caller) {
    for (const [controller, owner] of this.pendingOwners)
      if (sameOwner(owner, caller)) controller.abort()
    const leases = [...this.leases.values()].filter((l) => sameOwner(l, caller))
    await Promise.all(leases.map((l) => this.releaseCodeIntelligence(l, caller)))
    return { released: leases.length > 0 }
  }
  async attachCodeIntelligence(input: AttachCodeIntelligenceInput, caller: Caller) {
    const controller = new AbortController()
    this.pendingOwners.set(controller, caller)
    try {
      return await this.run(
        10000,
        async (signal) => {
          const scope = await this.scope(input, caller, signal)
          const statuses = await this.statuses(scope, !!caller.remoteRestricted, signal)
          signal.throwIfAborted()
          if (this.leases.size >= 64) throw new Error('Too many leases')
          const leaseId = randomUUID()
          this.leases.set(leaseId, {
            ownerKey: caller.ownerKey,
            connectionId: caller.connectionId,
            remoteRestricted: caller.remoteRestricted,
            leaseId,
            scope,
            cancel: new AbortController(),
            documents: new Map(),
            desiredRevision: 0,
          })
          return {
            leaseId,
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            workspaceGeneration: scope.workspaceGeneration,
            statuses,
          }
        },
        controller.signal,
      )
    } finally {
      this.pendingOwners.delete(controller)
    }
  }
  async releaseCodeIntelligence({ leaseId }: ReleaseCodeIntelligenceInput, caller: Caller) {
    const lease = this.leases.get(leaseId)
    if (!lease || !sameOwner(lease, caller)) return { released: false }
    this.leases.delete(leaseId)
    lease.cancel.abort()
    this.grants.revoke((g) => g.leaseId === leaseId)
    await Promise.all([...this.pool.servers].map((s) => s.release(leaseId)))
    return { released: true }
  }
  getCodeIntelligenceStatus(input: GetCodeIntelligenceStatusInput, caller: Caller) {
    return this.run(10000, async (signal) => {
      const scope = await this.scope(input, caller, signal)
      const settings = this.settings()
      return {
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        workspaceGeneration: scope.workspaceGeneration,
        statuses: await this.statuses(scope, !!caller.remoteRestricted, signal),
        settingsRevision: settings.revision,
        customServers: caller.remoteRestricted ? [] : publicServers(settings, scope.projectId),
      }
    })
  }
  configureCodeIntelligenceServer(input: ConfigureCodeIntelligenceServerInput, caller: Caller) {
    if (caller.remoteRestricted) throw new Error('Local only')
    return this.run(15000, async (signal) => {
      const result = await configure(this.db, this.manager, this.discovery, input, signal)
      if (!result) return null
      const { saved, scope } = result
      this.discovery.invalidateConfig()
      this.pool.clearFailures()
      const id = input.action === 'upsert_custom_server' ? input.server.id : input.serverId
      this.notify({ type: 'code-intelligence.changed', settingsRevision: saved.revision })
      await this.pool.stop(
        (candidate, serverId) =>
          serverId === id &&
          (input.action !== 'set_project_override' || candidate.projectId === input.projectId),
      )
      const context = scope ?? this.leases.values().next().value?.scope
      return {
        revision: saved.revision,
        statuses: context ? await this.statuses(context, false, signal) : [],
        customServers: publicServers(saved, context?.projectId),
      }
    })
  }
  reprobeCodeIntelligenceServer(input: ReprobeCodeIntelligenceServerInput, caller: Caller) {
    if (caller.remoteRestricted && (input.testHandshake || input.restart || input.refreshPath))
      throw new Error('Local only')
    const timeout = caller.remoteRestricted
      ? 10000
      : (input.testHandshake || input.restart) && (!input.serverId || input.serverId === 'java')
        ? 30000
        : 20000
    return this.run(timeout, async (signal) => {
      const scope = await this.scope(input, caller, signal)
      if (caller.remoteRestricted)
        return { statuses: await this.statuses(scope, true, signal), handshake: undefined }
      this.pool.clearFailures(
        (candidate, id) =>
          candidate.workspaceGeneration === scope.workspaceGeneration &&
          (!input.serverId || id === input.serverId),
      )
      this.discovery.invalidateConfig(scope)
      if (input.refreshPath) await this.discovery.refresh(signal)
      const selected = descriptors(this.settings(), scope.projectId).filter(
        (d) => !input.serverId || d.id === input.serverId,
      )
      const restart = selected.filter((d) => input.restart && this.pool.find(scope, d.id))
      if (input.restart)
        await this.pool.stop(
          (candidate, id) =>
            candidate.workspaceGeneration === scope.workspaceGeneration &&
            selected.some((d) => d.id === id),
        )
      const probe = selected.find((d) => d.id === input.serverId)
      const handshake =
        input.testHandshake && probe
          ? {
              serverId: probe.id,
              ok: !!(await this.pool.acquire(
                scope,
                probe,
                signal,
                true,
                probe.id === 'typescript' ? this.tsHintFor(scope) : undefined,
              )),
            }
          : undefined
      for (const d of restart) {
        const lease = [...this.leases.values()].find(
          (l) =>
            l.scope.workspaceGeneration === scope.workspaceGeneration &&
            [...l.documents.keys()].some((path) => languageFor(d, path)),
        )
        if (lease)
          // oxlint-disable-next-line no-await-in-loop -- Restore only previously active servers through the single startup slot.
          await this.pool.acquire(
            lease.scope,
            d,
            AbortSignal.any([signal, lease.cancel.signal]),
            false,
            [...lease.documents.keys()].find((path) => languageFor(d, path)),
          )
      }
      return { statuses: await this.statuses(scope, false, signal), handshake }
    })
  }
  private route(scope: WorkspaceScope, path: string, settings = this.settings()) {
    return descriptors(settings, scope.projectId).find((d) => {
      const override = settings.projectOverrides.find(
        (v) => v.serverId === d.id && v.projectId === scope.projectId,
      )
      return (
        (override?.enabled ??
          d.custom?.enabled ??
          settings.servers.find((v) => v.serverId === d.id)?.enabled) !== false &&
        !!languageFor(d, path)
      )
    })
  }
  private async replay(server: LanguageServerInstance, d: Descriptor, signal: AbortSignal) {
    const settings = this.settings()
    for (const lease of this.leases.values()) {
      if (lease.scope.workspaceGeneration !== server.scope.workspaceGeneration) continue
      for (const [path, hash] of lease.documents) {
        if (
          !languageFor(d, path) ||
          (d.id !== 'angular' && this.route(lease.scope, path, settings)?.id !== d.id)
        )
          continue
        const uri = pathToFileURL(join(lease.scope.cwd, path)).href
        if (
          server.documents.get(uri)?.owners.has(lease.leaseId) &&
          server.documents.get(uri)?.hash === hash
        )
          continue
        if (server.documents.size >= 16 && !server.documents.has(uri)) return
        signal.throwIfAborted()
        // oxlint-disable-next-line no-await-in-loop -- Replay a single verified document at a time.
        const data = await readWorkspaceDocument(lease.scope, path).catch(() => undefined)
        if (
          data?.contentHash !== hash ||
          lease.cancel.signal.aborted ||
          lease.documents.get(path) !== hash
        )
          continue
        // oxlint-disable-next-line no-await-in-loop -- Preserve document ownership and version order on replay.
        await server.sync(lease.leaseId, uri, languageFor(d, path)!, data.content, hash, signal)
      }
    }
  }
  syncCodeIntelligenceDocuments(input: SyncCodeIntelligenceDocumentsInput, caller: Caller) {
    const lease = this.lease(input.leaseId, caller)
    if (input.sessionId !== lease.scope.sessionId) throw new Error('Invalid session')
    const desiredRevision = ++lease.desiredRevision
    lease.desiredDocuments = input.documents
    lease.pendingSync?.supersede()
    delete lease.pendingSync
    return this.run<SyncCodeIntelligenceDocumentsResult>(
      25000,
      (signal, releaseSlot) => {
        const result = Promise.withResolvers<SyncCodeIntelligenceDocumentsResult>()
        const start = () => {
          signal.removeEventListener('abort', remove)
          lease.syncActive = true
          void this.syncDocuments(lease, input, desiredRevision, caller, signal)
            .then(result.resolve, result.reject)
            .finally(() => {
              delete lease.syncActive
              const next = lease.pendingSync
              delete lease.pendingSync
              next?.start()
            })
        }
        const remove = () => {
          if (lease.pendingSync?.start === start) delete lease.pendingSync
          result.reject(signal.reason)
        }
        if (lease.syncActive) {
          lease.pendingSync = {
            start,
            supersede: () => {
              releaseSlot()
              signal.removeEventListener('abort', remove)
              result.resolve({ synced: [], unsupported: [] })
            },
          }
          signal.addEventListener('abort', remove, { once: true })
        } else start()
        return result.promise
      },
      lease.cancel.signal,
    )
  }
  private async syncDocuments(
    lease: Lease,
    input: SyncCodeIntelligenceDocumentsInput,
    desiredRevision: number,
    caller: Caller,
    signal: AbortSignal,
  ) {
    const scope = await this.scope(input, caller, signal, true)
    this.discovery.invalidateConfigOnSync(scope, input.documents)
    const result: SyncCodeIntelligenceDocumentsResult = { synced: [], unsupported: [] }
    try {
      const desired =
        lease.desiredRevision === desiredRevision ? [] : (lease.desiredDocuments ?? [])
      const keep = new Set(
        [...input.documents, ...desired]
          .filter((d) => !historical(d.sourceKind))
          .map((d) => pathToFileURL(join(scope.cwd, d.relativePath)).href),
      )
      for (const path of lease.documents.keys())
        if (!keep.has(pathToFileURL(join(scope.cwd, path)).href)) lease.documents.delete(path)
      await Promise.all([...this.pool.servers].map((s) => s.release(lease.leaseId, keep)))
      for (const doc of input.documents) {
        signal.throwIfAborted()
        const { relativePath, sourceKind, expectedContentHash } = doc
        const reject = (reason: CodeUnsupportedReason) =>
          result.unsupported.push({ relativePath, reason })
        if (historical(sourceKind)) {
          reject('historical_snapshot_unsupported')
          continue
        }
        // oxlint-disable-next-line no-await-in-loop -- Keep at most one disk document resident per sync.
        const data = await readWorkspaceDocument(scope, relativePath).catch(() => undefined)
        signal.throwIfAborted()
        if (
          !data ||
          (sourceKind === 'diff_modified' && !expectedContentHash) ||
          (expectedContentHash && data.contentHash !== expectedContentHash)
        ) {
          reject('content_stale')
          continue
        }
        const d = this.route(scope, relativePath)
        // oxlint-disable-next-line no-await-in-loop -- Server eviction and startup depend on the preceding document.
        const server = d && (await this.pool.acquire(lease.scope, d, signal, false, relativePath))
        if (!server || !d) {
          reject('server_unavailable')
          continue
        }
        const uri = pathToFileURL(data.file).href
        const sync = (s: LanguageServerInstance) =>
          this.pool.use(s, () =>
            s.sync(
              lease.leaseId,
              uri,
              languageFor(d, relativePath)!,
              data.content,
              data.contentHash,
              signal,
            ),
          )
        // oxlint-disable-next-line no-await-in-loop -- Write versions in the order admitted for this lease.
        if (!(await sync(server))) {
          reject('server_unavailable')
          continue
        }
        lease.documents.set(relativePath, data.contentHash)
        const angular = this.pool.find(scope, 'angular')
        if (angular && d.id === 'typescript' && /\.ts$/iu.test(relativePath))
          // oxlint-disable-next-line no-await-in-loop -- Send the supplemental copy after the primary accepts this version.
          await sync(angular).catch(() => false)
        result.synced.push(relativePath)
      }
      return result
    } finally {
      // Stale and unsupported documents must not keep a previous overlay open.
      const synced = new Set(result.synced)
      if (lease.desiredRevision !== desiredRevision) {
        for (const doc of lease.desiredDocuments ?? [])
          if (!historical(doc.sourceKind)) synced.add(doc.relativePath)
      }
      for (const path of lease.documents.keys()) if (!synced.has(path)) lease.documents.delete(path)
      const retained = new Set([...synced].map((path) => pathToFileURL(join(scope.cwd, path)).href))
      await Promise.all([...this.pool.servers].map((s) => s.release(lease.leaseId, retained)))
    }
  }
  private async operation<T>(
    input: Query | SearchWorkspaceTextInput,
    caller: Caller,
    ms: number,
    work: (scope: WorkspaceScope, signal: AbortSignal) => Promise<T>,
    search = false,
  ) {
    const key = opKey(input, caller)
    if (this.operations.has(key)) throw new Error('Duplicate operation')
    const lease = input.leaseId ? this.lease(input.leaseId, caller) : undefined
    const cancel = new AbortController()
    if (lease && !search && lease.scope.sessionId === input.sessionId) {
      const kind = 'kind' in input ? input.kind : 'hover'
      if (
        kind === 'hover' ||
        kind === 'definition' ||
        kind === 'typeDefinition' ||
        kind === 'implementation'
      )
        lease.latestHover?.abort()
      if (kind === 'hover') lease.latestHover = cancel
    }
    const searchKey = JSON.stringify([caller.ownerKey, caller.connectionId])
    if (search) {
      this.latestSearch.get(searchKey)?.abort()
      this.latestSearch.set(searchKey, cancel)
    }
    this.operations.set(key, cancel)
    this.pendingOwners.set(cancel, caller)
    try {
      const signal = lease ? AbortSignal.any([cancel.signal, lease.cancel.signal]) : cancel.signal
      return await this.run(
        ms,
        async (stop) => work(await this.scope(input, caller, stop, !search), stop),
        signal,
        !search && !('kind' in input),
      )
    } finally {
      if (lease?.latestHover === cancel) delete lease.latestHover
      if (search && this.latestSearch.get(searchKey) === cancel) this.latestSearch.delete(searchKey)
      this.pendingOwners.delete(cancel)
      this.operations.delete(key)
    }
  }
  async cancelCodeIntelligenceRequest(input: CancelCodeIntelligenceRequestInput, caller: Caller) {
    const operation = this.operations.get(opKey(input, caller))
    operation?.abort()
    return { cancelled: !!operation }
  }
  searchWorkspaceText(input: SearchWorkspaceTextInput, caller: Caller) {
    const at = Date.now() + 8000
    return this.operation(
      input,
      caller,
      8000,
      (scope, signal) => {
        // The shared rg owner replaces concurrent calls. Queue within the original deadline.
        const task = this.searchTail.then(() => {
          signal.throwIfAborted()
          return this.search.search(scope, input, signal, at)
        })
        this.searchTail = task.then(
          () => undefined,
          () => undefined,
        )
        return task
      },
      true,
    )
  }
  readCodeTarget(input: ReadCodeTargetInput, caller: Caller) {
    const lease = this.lease(input.leaseId, caller)
    return this.run(
      2000,
      async (signal) => {
        await this.scope(input, caller, signal, true)
        return this.grants.read(grantOwner(lease), input.targetId, (generation) =>
          [...this.pool.servers].some((server) => server.generation === generation && server.ready),
        )
      },
      lease.cancel.signal,
    )
  }

  private async sharedLocations(
    key: string,
    lease: Lease,
    signal: AbortSignal,
    work: (stop: AbortSignal) => Promise<CodeResults>,
  ) {
    signal.throwIfAborted()
    let flight = this.inFlightLocations.get(key)
    if (flight?.cancel.signal.aborted) {
      this.inFlightLocations.delete(key)
      flight = undefined
    }
    if (!flight) {
      if (this.inFlightLocations.size >= 32) throw new Error('Location capacity exceeded')
      const cancel = new AbortController()
      const stop = AbortSignal.any([
        this.life.signal,
        lease.cancel.signal,
        cancel.signal,
        AbortSignal.timeout(25000),
      ])
      const task = work(stop).finally(() => {
        this.inFlightTasks.delete(task)
        clearTimeout(currentFlight.handoff)
        if (this.inFlightLocations.get(key) === currentFlight) this.inFlightLocations.delete(key)
      })
      this.inFlightTasks.add(task)
      flight = { cancel, waiters: 0, task }
      const currentFlight = flight
      this.inFlightLocations.set(key, flight)
    }
    clearTimeout(flight.handoff)
    flight.waiters++
    try {
      return await until(flight.task, signal)
    } finally {
      if (--flight.waiters === 0 && this.inFlightLocations.get(key) === flight) {
        // Monaco can cancel the preview just before the click reaches Utility.
        const pending = flight
        pending.handoff = setTimeout(() => {
          if (pending.waiters) return
          if (this.inFlightLocations.get(key) === pending) this.inFlightLocations.delete(key)
          pending.cancel.abort()
        }, 100)
        pending.handoff.unref()
      }
    }
  }
  private activeServers(lease: Lease) {
    return [...this.pool.servers].filter(
      (s) =>
        s.ready &&
        s.scope.workspaceGeneration === lease.scope.workspaceGeneration &&
        [...s.documents.values()].some((doc) => doc.owners.has(lease.leaseId)),
    )
  }
  private async query(input: Query, caller: Caller) {
    const lease = this.lease(input.leaseId, caller)
    const revision = lease.desiredRevision
    const duringSync = !!lease.syncActive
    const createResults = () =>
      new CodeResults(this.grants, grantOwner(lease), !!caller.remoteRestricted)
    let results = createResults()
    const kind = 'kind' in input ? input.kind : 'hover'
    const outerMs = kind === 'hover' ? 20000 : 25000
    const outerDeadlineAt = Date.now() + outerMs
    const list = kind === 'workspace' || kind === 'document' ? results.symbols : results.locations
    let value: ReadCodeHoverResult['hover'] = null
    let serverId: string | undefined
    let unsupportedReason: CodeUnsupportedReason | undefined
    const reject = (reason: CodeUnsupportedReason) => {
      unsupportedReason = reason
    }
    let admitted = false
    let supplement = false
    try {
      await this.operation(input, caller, outerMs, async (scope, signal) => {
        admitted = true
        if (historical(input.sourceKind)) return reject('historical_snapshot_unsupported')
        const path = input.relativePath
        if (kind === 'workspace') {
          // Keep workspace symbol queries on servers with live, caller-owned documents.
          const active = this.activeServers(lease)
          if (!active.length) return reject('server_unavailable')
          const allWarm = active.every((s) => s.hasCompletedSemanticQuery && !s.isProjectLoading)
          const workspaceSignal = allWarm
            ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
            : signal
          const providers = active.filter((s) => supported(s, input))
          if (!providers.length) return reject('capability_unsupported')
          for (const provider of providers) {
            supplement = serverId !== undefined
            serverId ??= provider.launch.serverId
            // oxlint-disable-next-line no-await-in-loop -- Both providers share one ordered result and byte cap.
            await this.pool.use(provider, () => results.collect(provider, input, workspaceSignal))
            if (list.partialReason) break
          }
          return
        }
        if (!path || !input.contentHash) return reject('content_stale')
        const data = await readWorkspaceDocument(scope, path).catch(() => undefined)
        signal.throwIfAborted()
        if (!data || data.contentHash !== input.contentHash) return reject('content_stale')
        const d = this.route(scope, path)
        if (!d) return reject('server_unavailable')
        const server = await this.pool.acquire(lease.scope, d, signal, false, path)
        if (!server) return reject('server_unavailable')
        // An older query must not reopen a document removed by a newer snapshot.
        if (
          duringSync ||
          lease.syncActive ||
          lease.pendingSync ||
          revision !== lease.desiredRevision
        ) {
          const wanted = lease.desiredDocuments?.find((doc) => doc.relativePath === path)
          if (
            lease.syncActive || lease.pendingSync
              ? !wanted ||
                historical(wanted.sourceKind) ||
                (wanted.expectedContentHash && wanted.expectedContentHash !== data.contentHash)
              : lease.documents.get(path) !== data.contentHash
          )
            return reject('content_stale')
        }
        if (!lease.documents.has(path) && lease.documents.size >= 16)
          return reject('server_unavailable')
        const uri = pathToFileURL(data.file).href
        if (
          !(await this.pool.use(server, () =>
            server.sync(
              lease.leaseId,
              uri,
              languageFor(d, path)!,
              data.content,
              data.contentHash,
              signal,
            ),
          ))
        )
          return reject('server_unavailable')
        const doc = server.documents.get(uri)
        if (!doc || doc.hash !== input.contentHash || !doc.owners.has(lease.leaseId))
          return reject('content_stale')
        lease.documents.set(path, doc.hash)
        const version = doc.version
        serverId = server.launch.serverId
        if (!supported(server, input)) return reject('capability_unsupported')
        const warm = server.hasCompletedSemanticQuery && !server.isProjectLoading
        const warmMs = kind === 'hover' ? 6000 : 12000
        const queryDeadlineAt = warm
          ? Math.min(outerDeadlineAt, Date.now() + warmMs)
          : outerDeadlineAt
        const querySignal = warm ? AbortSignal.any([signal, AbortSignal.timeout(warmMs)]) : signal
        const collect = (requestSignal: AbortSignal, output: CodeResults, deadlineAt: number) =>
          this.pool.use(server, async () => {
            if (!('kind' in input))
              value = await hover(server, input, !!caller.remoteRestricted, requestSignal)
            else await output.collect(server, input, requestSignal)
            if (
              output.locations.partialReason ||
              serverId !== 'typescript' ||
              !/\.ts$/iu.test(path) ||
              (kind !== 'references' && kind !== 'definition') ||
              (kind === 'definition' && output.locations.items.length > 0)
            )
              return
            const remainingMs = deadlineAt - Date.now()
            if (remainingMs <= 400) {
              output.locations.partialReason ??= 'supplemental_unavailable'
              return
            }
            const supplementMs =
              kind === 'references' ? Math.min(2500, remainingMs - 250) : remainingMs - 250
            const stop = AbortSignal.any([requestSignal, AbortSignal.timeout(supplementMs)])
            try {
              if (!(await until(angularWorkspace(scope), stop))) return
              const angular = descriptors(this.settings(), scope.projectId).find(
                (descriptor) => descriptor.id === 'angular',
              )!
              const extra = await this.pool.acquire(lease.scope, angular, stop)
              if (!extra || !supported(extra, input)) throw new Error('Supplement unavailable')
              await this.pool.use(extra, async () => {
                await this.replay(extra, angular, stop)
                stop.throwIfAborted()
                const copy = extra.documents.get(uri)
                if (!copy?.owners.has(lease.leaseId) || copy.hash !== input.contentHash)
                  throw new Error('Supplement unavailable')
                await output.collect(extra, input, stop)
              })
            } catch {
              requestSignal.throwIfAborted()
              output.locations.partialReason ??= 'supplemental_unavailable'
            }
          })
        if ('kind' in input && 'position' in input) {
          const key = JSON.stringify([
            lease.leaseId,
            server.generation,
            uri,
            version,
            input.contentHash,
            input.kind,
            input.position.line,
            input.position.character,
            input.includeDeclaration ?? true,
            !!caller.remoteRestricted,
          ])
          results = await this.sharedLocations(key, lease, querySignal, async (stop) => {
            // A timed-out waiter must never mutate another waiter's result.
            const output = createResults()
            await collect(stop, output, queryDeadlineAt)
            return output
          })
        } else await collect(querySignal, results, queryDeadlineAt)
        if (
          !server.ready ||
          server.documents.get(uri) !== doc ||
          doc.version !== version ||
          doc.hash !== input.contentHash ||
          !doc.owners.has(lease.leaseId)
        ) {
          value = null
          results = createResults()
          reject('content_stale')
        }
      })
    } catch (error) {
      const timeout = error instanceof Error && error.name === 'TimeoutError'
      if ((!admitted && !timeout) || (error instanceof Error && error.name === 'AbortError'))
        throw error
      if (supplement) list.partialReason = 'supplemental_unavailable'
      else if (timeout && kind !== 'hover') list.partialReason = 'deadline'
      else reject('server_unavailable')
    }
    return { results, value, serverId, unsupportedReason }
  }
  async queryCodeLocations(
    input: QueryCodeLocationsInput,
    caller: Caller,
  ): Promise<QueryCodeLocationsResult> {
    const { results, serverId, unsupportedReason } = await this.query(input, caller)
    return {
      targets: results.locations.items,
      ...results.locations.summary,
      serverId,
      unsupportedReason,
    }
  }
  async readCodeSymbols(
    input: ReadCodeSymbolsInput,
    caller: Caller,
  ): Promise<ReadCodeSymbolsResult> {
    const { results, serverId, unsupportedReason } = await this.query(input, caller)
    return {
      symbols: results.symbols.items,
      ...results.symbols.summary,
      serverId,
      unsupportedReason,
    }
  }
  async readCodeHover(input: ReadCodeHoverInput, caller: Caller): Promise<ReadCodeHoverResult> {
    const { value, serverId, unsupportedReason } = await this.query(input, caller)
    return { hover: value, serverId, unsupportedReason }
  }
  async dispose(deadlineAt = Date.now() + 4000) {
    const at = Math.min(Date.now() + 4000, deadlineAt)
    this.life.abort()
    this.leases.clear()
    this.grants.revoke(() => true)
    await until(
      Promise.all([
        this.pool.dispose(at),
        this.discovery.dispose(at),
        this.search.dispose(at),
        Promise.allSettled(this.inFlightTasks),
      ]),
      deadline(at),
    )
  }
}
