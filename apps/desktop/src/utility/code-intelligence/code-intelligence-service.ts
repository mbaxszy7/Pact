import { randomUUID } from 'node:crypto'

import type {
  AttachCodeIntelligenceInput,
  CancelCodeIntelligenceRequestInput,
  CodeIntelligenceChanged,
  CodeIntelligenceOwner as Caller,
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

import { codeBuiltinServerIdSchema, CODE_INTELLIGENCE_TIMEOUT_MS } from '@pact/contracts'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'
import type { LanguageServerInstance } from './language-server-instance'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import { CodeResults, hover, supported, type Query } from './code-queries'
import { ExternalTargetGrants } from './external-target-grants'
import { until, deadline } from './limits'
import { RipgrepTextSearch } from './ripgrep-text-search'
import { descriptors, languageFor, type Descriptor } from './server-descriptors'
import {
  angularWorkspace,
  ServerDiscovery,
  recordCodeDiagnostic,
  type CodeDiagnostic,
  type Discovery,
} from './server-discovery'
import { ServerPool } from './server-pool'
import { configure, publicServers } from './server-settings'
import {
  workspaceScope,
  workspaceFileUri,
  readWorkspaceDocument,
  type ServerWorkspaceScope as WorkspaceScope,
} from './workspace-scope'

interface Lease extends Caller {
  leaseId: string
  scope: WorkspaceScope
  cancel: AbortController
  desiredDocuments?: SyncCodeIntelligenceDocumentsInput['documents']
  lastSyncedOrder?: number
  syncActive?: boolean
  pendingSync?: PromiseWithResolvers<boolean>
  latestHover?: AbortController
}
type DocumentIntent = SyncCodeIntelligenceDocumentsInput['documents'][number]
const leaseOwner = (lease: Lease) => 'lease:' + lease.leaseId
function errorOutcome(error: unknown): CodeDiagnostic['outcome'] {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'cancelled'
    if (error.name === 'TimeoutError') return 'timeout'
    if (
      error.message === 'Server busy' ||
      error.message === 'Code intelligence busy' ||
      error.message === 'Location capacity exceeded' ||
      error.message === 'Discovery busy'
    )
      return 'busy'
  }
  return 'failed'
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
  private syncOrder = 0
  private readonly operations = new Map<string, AbortController>()
  private readonly grants = new ExternalTargetGrants()
  private readonly discovery: ServerDiscovery
  private readonly locationTasks = new Set<Promise<CodeResults>>()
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
    work: (signal: AbortSignal) => Promise<T>,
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
      const task = work(signal)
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
  private leasesByLastSync(scope: WorkspaceScope) {
    return [...this.leases.values()]
      .filter((lease) => lease.scope.workspaceGeneration === scope.workspaceGeneration)
      .toSorted((a, b) => (b.lastSyncedOrder ?? 0) - (a.lastSyncedOrder ?? 0))
  }
  private activeTsPath(scope: WorkspaceScope) {
    for (const lease of this.leasesByLastSync(scope)) {
      for (const doc of lease.desiredDocuments ?? []) {
        if (!historical(doc.sourceKind) && /\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(doc.relativePath))
          return doc.relativePath
      }
    }
    return undefined
  }
  private async statuses(
    scope: WorkspaceScope,
    remote: boolean,
    signal: AbortSignal,
    attach = false,
  ) {
    const settings = this.settings()
    const discoveries: [Descriptor, Discovery | undefined][] = []
    for (const d of descriptors(settings, scope.projectId)) {
      signal.throwIfAborted()
      const generation = this.pool.active(scope, d.id)?.generation
      const path = !attach && d.id === 'typescript' ? this.activeTsPath(scope) : undefined
      const found = attach
        ? undefined
        : // oxlint-disable-next-line no-await-in-loop -- Bound probe memory and share individual discoveries.
          await this.discovery.discover(d, scope, settings, signal, false, path)
      if (
        generation &&
        found?.status.availability === 'approval_invalidated' &&
        settings.revision === this.settings().revision
      )
        void this.pool.retireGeneration(generation, 'reconfigured').catch(() => undefined)
      discoveries.push([d, found])
    }
    // Sample all live phases together after the slowest discovery has settled.
    const statuses: CodeServerStatus[] = []
    for (const [d, found] of discoveries) {
      const status = this.pool.projectServerStatus(scope, d, found, remote ? 'remote' : 'local')
      if (status) statuses.push(status)
    }
    return remote && statuses.length > 23 ? statuses.filter((s) => s.serverId !== 'java') : statuses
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
          const statuses = await this.statuses(scope, !!caller.remoteRestricted, signal, true)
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
    await Promise.all([...this.pool.servers].map((s) => s.release(leaseOwner(lease))))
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
      if (!input.serverId || input.serverId === 'typescript' || input.refreshPath)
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
                probe.id === 'typescript' ? this.activeTsPath(scope) : undefined,
              )),
            }
          : undefined
      for (const d of restart) {
        const lease = this.leasesByLastSync(scope).find((l) =>
          l.desiredDocuments?.some(
            (doc) => !historical(doc.sourceKind) && languageFor(d, doc.relativePath),
          ),
        )
        if (lease)
          // oxlint-disable-next-line no-await-in-loop -- Restore only previously active servers within the physical slot limit.
          await this.pool.acquire(
            lease.scope,
            d,
            AbortSignal.any([signal, lease.cancel.signal]),
            false,
            lease.desiredDocuments?.find(
              (doc) => !historical(doc.sourceKind) && languageFor(d, doc.relativePath),
            )?.relativePath,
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
  private async prepareDocument(
    lease: Lease,
    input: DocumentIntent,
    signal: AbortSignal,
    options: { owner?: string; target?: LanguageServerInstance; metrics?: CodeDiagnostic } = {},
  ) {
    const { relativePath: path, expectedContentHash: expected, sourceKind } = input
    const { scope } = lease
    if (historical(sourceKind)) return { reason: 'historical_snapshot_unsupported' } as const
    if (sourceKind === 'diff_modified' && !expected) return { reason: 'content_stale' } as const
    const d = this.route(scope, path)
    const target = options.target
    if (
      !d ||
      (target &&
        target.launch.serverId !== d.id &&
        !(target.launch.serverId === 'angular' && d.id === 'typescript' && /\.ts$/iu.test(path)))
    )
      return { reason: 'server_unavailable' } as const
    if (!target) {
      // Reject stale input before acquiring a slot. The URI write queue verifies again.
      const data = await readWorkspaceDocument(scope, path).catch(() => undefined)
      signal.throwIfAborted()
      if (!data || (expected && data.contentHash !== expected))
        return { reason: 'content_stale' } as const
    }
    const metrics = options.metrics
    const started = performance.now()
    let acquired = target
    try {
      acquired ??= await this.pool.acquire(scope, d, signal, false, path)
    } finally {
      if (metrics) {
        metrics.acquireMs = (metrics.acquireMs ?? 0) + Math.round(performance.now() - started)
        metrics.engineKind = acquired?.launch.engineKind
        metrics.serverId = codeBuiltinServerIdSchema.safeParse(d.id).data ?? 'custom'
        metrics.cold ||= !acquired?.hasRespondedToQuery || acquired.isProjectLoading
      }
    }
    const server = acquired
    if (!server) return { reason: 'server_unavailable' } as const
    const uri = workspaceFileUri(scope, path)
    const token = options.owner ?? leaseOwner(lease)
    const current = () =>
      !lease.cancel.signal.aborted &&
      !signal.aborted &&
      (!!options.owner || !!lease.desiredDocuments?.includes(input))
    const commit = () =>
      server.commitDocument(
        token,
        uri,
        languageFor(d, path)!,
        async () => {
          if (!current()) return undefined
          if (target && !options.owner) {
            // A closed session cannot invalidate another lease sharing this process.
            if (
              !(await scope.assertPresent().then(
                () => true,
                () => false,
              ))
            )
              return undefined
          } else await scope.assertPresent()
          const data = await readWorkspaceDocument(scope, path).catch(() => undefined)
          signal.throwIfAborted()
          if (!data || (expected && data.contentHash !== expected)) return undefined
          return { ...data, current }
        },
        signal,
      )
    const committed = target ? await commit() : await this.pool.use(server, commit)
    if (!committed) return { reason: 'content_stale' } as const
    if ('capacityExceeded' in committed) return { reason: 'server_unavailable' } as const
    return { server, uri, ...committed }
  }

  private async replay(server: LanguageServerInstance, d: Descriptor, signal: AbortSignal) {
    for (const lease of this.leasesByLastSync(server.scope)) {
      for (const doc of lease.desiredDocuments ?? []) {
        signal.throwIfAborted()
        if (!languageFor(d, doc.relativePath) || lease.cancel.signal.aborted) continue
        if (
          server.documents.size >= 16 &&
          !server.documents.has(workspaceFileUri(lease.scope, doc.relativePath))
        )
          continue
        // oxlint-disable-next-line no-await-in-loop -- Replay never acquires another slot.
        await this.prepareDocument(lease, doc, signal, { target: server })
      }
    }
  }

  async syncCodeIntelligenceDocuments(input: SyncCodeIntelligenceDocumentsInput, caller: Caller) {
    const lease = this.lease(input.leaseId, caller)
    if (input.sessionId !== lease.scope.sessionId) throw new Error('Invalid session')
    const started = performance.now()
    const metrics: CodeDiagnostic = {
      stage: 'sync',
      outcome: 'ok',
      remoteRestricted: !!caller.remoteRestricted,
      acquireMs: 0,
      cold: false,
    }
    const result: SyncCodeIntelligenceDocumentsResult = { synced: [], unsupported: [] }
    try {
      return await this.run(
        25000,
        async (signal) => {
          // Publish only admitted snapshots. Only the latest waiter can become the next writer.
          const docs = input.documents
          lease.desiredDocuments = docs
          if (docs.length) lease.lastSyncedOrder = ++this.syncOrder
          while (lease.syncActive) {
            lease.pendingSync?.resolve(false)
            const gate = Promise.withResolvers<boolean>()
            lease.pendingSync = gate
            try {
              // oxlint-disable-next-line no-await-in-loop -- A wakeup does not reserve the writer.
              const woken = await until(gate.promise, signal)
              signal.throwIfAborted()
              if (!woken || lease.desiredDocuments !== docs) return result
            } catch (error) {
              if (lease.pendingSync === gate) delete lease.pendingSync
              throw error
            }
          }
          lease.syncActive = true
          try {
            const scope = await this.scope(input, caller, signal, true)
            this.discovery.invalidateConfigOnSync(scope, docs)
            await this.releaseUnwanted(lease)
            for (const doc of docs) {
              signal.throwIfAborted()
              if (lease.desiredDocuments !== docs) break
              // oxlint-disable-next-line no-await-in-loop -- One document buffer per sync.
              const prepared = await this.prepareDocument(lease, doc, signal, { metrics })
              if ('reason' in prepared) {
                result.unsupported.push({ relativePath: doc.relativePath, reason: prepared.reason })
                continue
              }
              result.synced.push(doc.relativePath)
              const angular = this.pool.find(scope, 'angular')
              if (
                angular &&
                prepared.server.launch.serverId === 'typescript' &&
                /\.ts$/iu.test(doc.relativePath)
              ) {
                // Optional mirror writes are bounded by the instance's URI queue.
                void this.prepareDocument(lease, doc, signal, { target: angular }).catch(
                  () => undefined,
                )
              }
            }
            if (result.unsupported.length)
              metrics.outcome = result.synced.length ? 'partial' : 'unsupported'
            return result
          } finally {
            try {
              await this.releaseUnwanted(
                lease,
                lease.desiredDocuments === docs ? result.synced : undefined,
              )
            } finally {
              const next = lease.pendingSync
              delete lease.pendingSync
              delete lease.syncActive
              next?.resolve(true)
            }
          }
        },
        lease.cancel.signal,
      )
    } catch (error) {
      metrics.outcome = errorOutcome(error)
      throw error
    } finally {
      recordCodeDiagnostic(started, metrics, metrics.serverId)
    }
  }
  private async releaseUnwanted(lease: Lease, synced?: string[]) {
    const paths =
      synced ??
      lease.desiredDocuments?.filter((d) => !historical(d.sourceKind)).map((d) => d.relativePath) ??
      []
    const settings = this.settings()
    const routes = paths.map((path) => ({ path, id: this.route(lease.scope, path, settings)?.id }))
    await Promise.all(
      this.pool.servers.map((server) => {
        const keep = new Set<string>()
        for (const { path, id } of routes) {
          if (
            id === server.launch.serverId ||
            (server.launch.serverId === 'angular' && id === 'typescript' && /\.ts$/iu.test(path))
          )
            keep.add(workspaceFileUri(lease.scope, path))
        }
        return server.release(leaseOwner(lease), keep)
      }),
    )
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
  async searchWorkspaceText(input: SearchWorkspaceTextInput, caller: Caller) {
    const started = performance.now()
    const metrics: CodeDiagnostic = {
      stage: 'query',
      queryKind: 'search',
      outcome: 'ok',
      remoteRestricted: !!caller.remoteRestricted,
    }
    try {
      const at = Date.now() + 8000
      const result = await this.operation(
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
      metrics.partialReason = result.partialReason
      metrics.outcome =
        result.partialReason === 'deadline'
          ? 'timeout'
          : result.truncated
            ? 'partial'
            : result.hits.length
              ? 'ok'
              : 'empty'
      return result
    } catch (error) {
      metrics.outcome = errorOutcome(error)
      throw error
    } finally {
      recordCodeDiagnostic(started, metrics)
    }
  }
  readCodeTarget(input: ReadCodeTargetInput, caller: Caller) {
    const lease = this.lease(input.leaseId, caller)
    return this.run(
      2000,
      async (signal) => {
        await this.scope(input, caller, signal, true)
        return this.grants.read(grantOwner(lease), input.targetId, (generation) =>
          [...this.pool.servers].some(
            (server) => server.generation === generation && server.transportReady,
          ),
        )
      },
      lease.cancel.signal,
    )
  }

  private async sharedLocations(
    key: string,
    lease: Lease,
    signal: AbortSignal,
    work: (stop: AbortSignal, deadlineAt: number) => Promise<CodeResults>,
  ) {
    signal.throwIfAborted()
    let flight = this.inFlightLocations.get(key)
    if (flight?.cancel.signal.aborted) {
      this.inFlightLocations.delete(key)
      flight = undefined
    }
    if (!flight) {
      if (this.locationTasks.size >= 32) throw new Error('Location capacity exceeded')
      const cancel = new AbortController()
      const ms = CODE_INTELLIGENCE_TIMEOUT_MS.query.locations.cold
      const stop = AbortSignal.any([
        this.life.signal,
        lease.cancel.signal,
        cancel.signal,
        AbortSignal.timeout(ms),
      ])
      const task = work(stop, Date.now() + ms).finally(() => {
        this.locationTasks.delete(task)
        clearTimeout(currentFlight.handoff)
        if (this.inFlightLocations.get(key) === currentFlight) this.inFlightLocations.delete(key)
      })
      this.locationTasks.add(task)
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
        s.transportReady &&
        s.scope.workspaceGeneration === lease.scope.workspaceGeneration &&
        [...s.documents.values()].some((doc) => doc.owners.has(leaseOwner(lease))),
    )
  }
  private async query(input: Query, caller: Caller) {
    const lease = this.lease(input.leaseId, caller)
    const started = performance.now()
    const owner = 'op:' + randomUUID()
    const initialIntent = lease.desiredDocuments
    const createResults = () =>
      new CodeResults(this.grants, grantOwner(lease), !!caller.remoteRestricted)
    let results = createResults()
    const kind = 'kind' in input ? input.kind : 'hover'
    const budget =
      CODE_INTELLIGENCE_TIMEOUT_MS.query[
        kind === 'hover'
          ? 'hover'
          : kind === 'workspace' || kind === 'document'
            ? 'symbols'
            : 'locations'
      ]
    const outerMs = budget.cold
    const metrics: CodeDiagnostic = {
      stage: 'query',
      queryKind:
        kind === 'workspace'
          ? 'workspace_symbols'
          : kind === 'document'
            ? 'document_symbols'
            : kind,
      outcome: 'ok',
      cold: true,
      acquireMs: 0,
      remoteRestricted: !!caller.remoteRestricted,
    }
    const outerDeadlineAt = Date.now() + outerMs
    const symbolQuery = kind === 'workspace' || kind === 'document'
    let list = symbolQuery ? results.symbols : results.locations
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
          const allWarm = active.every((s) => s.hasRespondedToQuery && !s.isProjectLoading)
          metrics.cold = !allWarm
          const workspaceSignal = allWarm
            ? AbortSignal.any([signal, AbortSignal.timeout(budget.warm)])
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
        if (!path || !input.contentHash || !input.sourceKind) return reject('content_stale')
        const intent = {
          relativePath: path,
          expectedContentHash: input.contentHash,
          sourceKind: input.sourceKind,
        }
        try {
          const prepared = await this.prepareDocument(lease, intent, signal, { owner, metrics })
          if ('reason' in prepared) return reject(prepared.reason)
          const { server, uri, doc, version } = prepared
          serverId = server.launch.serverId
          if (!supported(server, input)) return reject('capability_unsupported')
          const warm = server.hasRespondedToQuery && !server.isProjectLoading
          metrics.cold = !warm
          const warmMs = budget.warm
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
                const extraOwner = 'op:' + randomUUID()
                try {
                  await this.pool.use(extra, async () => {
                    const copy = await this.prepareDocument(lease, intent, stop, {
                      target: extra,
                      owner: extraOwner,
                    })
                    if ('reason' in copy) throw new Error('Supplement unavailable')
                    await output.collect(extra, input, stop)
                  })
                } finally {
                  void extra.release(extraOwner)
                }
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
            results = await this.sharedLocations(
              key,
              lease,
              querySignal,
              async (stop, flightDeadlineAt) => {
                // Keep the committed version open across the preview-to-click handoff.
                const flightOwner = 'op:' + randomUUID()
                server.retainDocument(uri, version, input.contentHash, flightOwner)
                try {
                  const output = createResults()
                  await collect(stop, output, flightDeadlineAt)
                  return output
                } finally {
                  await server.release(flightOwner)
                }
              },
            )
            list = results.locations
          } else await collect(querySignal, results, queryDeadlineAt)
          if (
            !server.transportReady ||
            server.documents.get(uri) !== doc ||
            doc.version !== version ||
            doc.hash !== input.contentHash ||
            !doc.owners.has(owner) ||
            (initialIntent !== lease.desiredDocuments &&
              !lease.desiredDocuments?.some(
                (item) =>
                  item.relativePath === path &&
                  !historical(item.sourceKind) &&
                  (!item.expectedContentHash || item.expectedContentHash === input.contentHash),
              ))
          ) {
            value = null
            results = createResults()
            list = symbolQuery ? results.symbols : results.locations
            reject('content_stale')
          }
        } finally {
          await Promise.all(this.pool.servers.map((s) => s.release(owner)))
        }
      })
      metrics.outcome = unsupportedReason
        ? 'unsupported'
        : list.partialReason
          ? 'partial'
          : (kind === 'hover' ? !!value : !!list.items.length)
            ? 'ok'
            : 'empty'
    } catch (error) {
      metrics.outcome = errorOutcome(error)
      const timeout = metrics.outcome === 'timeout'
      if ((!admitted && !timeout) || (error instanceof Error && error.name === 'AbortError'))
        throw error
      if (supplement) list.partialReason = 'supplemental_unavailable'
      else if (timeout && kind !== 'hover') list.partialReason = 'deadline'
      else reject('server_unavailable')
    } finally {
      metrics.partialReason = list.partialReason
      metrics.unsupportedReason = unsupportedReason
      recordCodeDiagnostic(started, metrics, serverId ?? metrics.serverId)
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
        Promise.allSettled(this.locationTasks),
      ]),
      deadline(at),
    )
  }
}
