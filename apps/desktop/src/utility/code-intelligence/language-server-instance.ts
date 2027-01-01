import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  CancellationTokenSource,
  ErrorCodes,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
} from 'vscode-jsonrpc/node'
import {
  createProtocolConnection,
  type InitializeResult,
  type ProtocolConnection,
  type ServerCapabilities,
} from 'vscode-languageserver-protocol/node'

import type { CodeServerPhase } from '@pact/contracts'

import type { ServerWorkspaceScope as WorkspaceScope } from './workspace-scope'

import { OwnedProcessGroup } from '../owned-process-group'
import { HeaderLengthGuard } from './header-length-guard'
import { until, deadline } from './limits'
import { recordCodeDiagnostic, type CodeDiagnostic, type Launch } from './server-discovery'

function environment(dir: string, launch: Launch) {
  const env: NodeJS.ProcessEnv = {
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    XDG_CACHE_HOME: dir,
    GOCACHE: dir,
  }
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'SystemDrive',
    'PATHEXT',
    'COMSPEC',
    'ProgramFiles',
    'CommonProgramFiles',
    'APPDATA',
    'LANG',
    'LC_ALL',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.PATH = launch.searchPath
  if (launch.engineKind === 'ts-legacy') {
    if (!launch.preloadPath || launch.preloadPath.includes('"'))
      throw new Error('Missing plugin guard')
    env.NODE_OPTIONS = '--require="' + launch.preloadPath.replaceAll('\\', '/') + '"'
  }
  if (launch.engineKind === 'tsgo') Object.assign(env, { GOMAXPROCS: '2', GOMEMLIMIT: '768MiB' })
  return env
}

export type StopReason = NonNullable<CodeDiagnostic['stopReason']>
interface Document {
  version: number
  hash: string
  owners: Set<string>
  writeTail: Promise<void>
}
export class LanguageServerInstance {
  readonly generation = randomUUID()
  readonly documents = new Map<string, Document>()
  readonly group = new OwnedProcessGroup({ ephemeral: true })
  readonly lifetime = new AbortController()
  capabilities: ServerCapabilities = {}
  phase: CodeServerPhase = 'starting'
  lastUsed = Date.now()
  busy = 0
  handshakeComplete = false
  stopReason?: StopReason
  private readonly createdAt = performance.now()
  private writes = 0
  private connection?: ProtocolConnection
  private closing?: Promise<void>
  private physical?: Promise<void>
  private directory?: string
  private endInput?: () => void
  private readonly temp: Promise<string>
  hasOpenedDocument = false
  hasRespondedToQuery = false
  private observedOpen = false
  private initialOpenAt?: number
  private loadStarted?: number
  get awaitingInitialLoad() {
    return this.initialOpenAt !== undefined
  }
  get reportedPhase(): CodeServerPhase {
    return this.transportReady && (this.isProjectLoading || this.awaitingInitialLoad)
      ? 'initializing'
      : this.phase
  }
  private updateLoading(change: () => void) {
    const before = this.reportedPhase
    change()
    if (!this.isProjectLoading && !this.awaitingInitialLoad && this.loadStarted !== undefined) {
      recordCodeDiagnostic(
        this.loadStarted,
        { stage: 'project_load', outcome: 'ok', engineKind: this.launch.engineKind },
        this.launch.serverId,
      )
      delete this.loadStarted
    }
    if (this.reportedPhase !== before) this.changed()
  }
  private readonly progressTokens = new Map<string | number, number>()
  tickMaintenance(now: number) {
    if (!this.isProjectLoading && !this.awaitingInitialLoad) return
    this.updateLoading(() => {
      for (const [token, at] of this.progressTokens)
        if (now - at >= 120000) this.progressTokens.delete(token)
      if (this.initialOpenAt !== undefined && now - this.initialOpenAt >= 15000)
        delete this.initialOpenAt
      // Expiry is not proof of a completed load.
      if (!this.isProjectLoading && !this.awaitingInitialLoad) delete this.loadStarted
    })
  }
  private readonly pending = new Map<
    CancellationTokenSource,
    { method: string; cancelledAt?: number }
  >()
  get pendingCount() {
    return this.pending.size + this.writes
  }
  get isProjectLoading() {
    return this.progressTokens.size > 0
  }
  private lastResponseOrProgressAt = Date.now()
  private watchdog: NodeJS.Timeout | undefined
  private exited: Promise<void> = Promise.resolve()
  constructor(
    readonly scope: WorkspaceScope,
    readonly launch: Launch,
    private readonly changed: () => void,
    private readonly released: () => void,
  ) {
    this.temp = mkdtemp(join(tmpdir(), 'pact-lsp-'))
  }
  get transportReady() {
    return this.phase === 'ready' && !this.lifetime.signal.aborted
  }
  async start(signal: AbortSignal, current: () => boolean) {
    const { scope, launch } = this
    const stop = AbortSignal.any([
      signal,
      this.lifetime.signal,
      AbortSignal.timeout(launch.serverId === 'java' ? 22000 : 20000),
    ])
    this.directory = await this.temp
    stop.throwIfAborted()
    await scope.assertDirectoryPresent()
    await launch.verify(stop)
    stop.throwIfAborted()
    const args =
      launch.useInstanceTempDirs === 'jdtls'
        ? [
            ...launch.args,
            '-configuration',
            join(this.directory, 'jdtls-config'),
            '-data',
            join(this.directory, 'jdtls-data'),
          ]
        : launch.args
    if (!current()) throw new Error('Stale server launch')
    const child = this.group.spawn(launch.executablePath, args, {
      cwd: scope.cwd,
      env: environment(this.directory, launch),
      windowsHide: true,
    })
    child.once('exit', () => {
      if (!this.closing) void this.close(undefined, 'process_exit').catch(() => undefined)
    })
    const fail = () => {
      if (!this.closing) void this.close(undefined, 'transport_error').catch(() => undefined)
    }
    this.exited = new Promise((resolve) =>
      child.once('close', () => {
        resolve()
        if (!this.closing) void this.close(undefined, 'process_exit').catch(() => undefined)
      }),
    )
    this.endInput = () => {
      child.stdin.end()
    }
    child.once('error', fail)
    child.stderr.resume()
    const guard = new HeaderLengthGuard()
    guard.on('error', fail)
    child.stdout.on('error', fail)
    child.stdin.on('error', fail)
    const reader = new StreamMessageReader(guard)
    reader.partialMessageTimeout = 0
    const listen = reader.listen.bind(reader)
    reader.listen = (callback) =>
      listen((message) => {
        if (message && typeof message === 'object' && 'id' in message && !('method' in message))
          this.lastResponseOrProgressAt = Date.now()
        try {
          callback(message)
        } finally {
          guard.settled()
        }
      })
    const connection = (this.connection = createProtocolConnection(
      reader,
      new StreamMessageWriter(child.stdin),
    ))
    connection.onError(fail)
    connection.onClose(fail)
    connection.onRequest(
      'workspace/configuration',
      (request: { items: { section?: string }[] }) => {
        if (!Array.isArray(request.items) || request.items.length > 256)
          throw new Error('Invalid configuration')
        return request.items.map(({ section }) => {
          if (!section) return launch.settings
          if (launch.engineKind === 'tsgo' && section === 'typescript.tsserver')
            return { disableAutomaticTypeAcquisition: true }
          if (/automaticTypeAcquisition/iu.test(section)) return /disable/iu.test(section)
          return Object.hasOwn(launch.settings, section) ? launch.settings[section] : {}
        })
      },
    )
    connection.onRequest('workspace/applyEdit', () => ({ applied: false }))
    connection.onRequest('window/workDoneProgress/create', () => null)
    connection.onNotification(
      '$/progress',
      (params: { token?: unknown; value?: { kind?: unknown } }) => {
        if (this.lifetime.signal.aborted) return
        const token = params?.token
        if (
          !(typeof token === 'string' && token.length <= 1024) &&
          !(typeof token === 'number' && Number.isSafeInteger(token))
        )
          return
        const kind = params.value?.kind
        const now = Date.now()
        if (kind === 'end') {
          if (!this.progressTokens.has(token)) return
          this.updateLoading(() => {
            this.progressTokens.delete(token)
            if (!this.isProjectLoading) delete this.initialOpenAt
          })
        } else if (kind === 'begin') {
          if (!this.progressTokens.has(token) && this.progressTokens.size >= 64) return
          this.updateLoading(() => {
            if (!this.hasRespondedToQuery) this.loadStarted ??= performance.now()
            this.progressTokens.set(token, now)
          })
        } else if (kind === 'report' && this.progressTokens.has(token)) {
          this.progressTokens.set(token, now)
        } else return
        this.lastResponseOrProgressAt = now
        if (this.watchdog) this.checkCancelledRequests()
      },
    )
    connection.onRequest('client/registerCapability', () => null)
    connection.listen()
    child.stdout.pipe(guard)
    this.phase = 'initializing'
    this.changed()
    const rootUri = pathToFileURL(scope.cwd).href
    const result = await until(
      connection.sendRequest<InitializeResult>('initialize', {
        processId: process.pid,
        // TLS 4.4.1 uses rootUri/rootPath for SDK fallback. Open files still carry absolute URIs.
        rootUri: launch.engineKind === 'ts-legacy' ? null : rootUri,
        rootPath: launch.engineKind === 'ts-legacy' ? null : scope.cwd,
        workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
        initializationOptions: launch.initializationOptions,
        capabilities: {
          window: { workDoneProgress: true },
          general: { positionEncodings: ['utf-16'] },
          workspace: { configuration: true },
          textDocument: {
            hover: { contentFormat: ['markdown', 'plaintext'] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            definition: { linkSupport: true },
          },
        },
      }),
      stop,
    )
    if (
      !result?.capabilities ||
      (result.capabilities.positionEncoding && result.capabilities.positionEncoding !== 'utf-16')
    )
      throw new Error('Unsupported position encoding')
    this.capabilities = result.capabilities
    await until(connection.sendNotification('initialized', {}), stop)
    if (Object.keys(launch.settings).length)
      await until(
        connection.sendNotification('workspace/didChangeConfiguration', {
          settings: launch.settings,
        }),
        stop,
      )
    stop.throwIfAborted()
  }
  markReady() {
    this.lifetime.signal.throwIfAborted()
    const before = this.reportedPhase
    this.phase = 'ready'
    if (this.reportedPhase !== before) this.changed()
  }

  // Last-owner close shares the same tail as open/change, including abandoned writes.
  private enqueue<T>(uri: string, doc: Document, work: () => Promise<T>) {
    this.writes++
    const task = doc.writeTail.then(work)
    const settle = async () => {
      try {
        if (doc.writeTail !== tail || doc.owners.size || this.lifetime.signal.aborted) return
        if (doc.version) {
          doc.version = 0
          doc.hash = ''
          await until(
            this.connection!.sendNotification('textDocument/didClose', { textDocument: { uri } }),
            AbortSignal.timeout(1000),
          )
        }
        if (doc.writeTail === tail) this.documents.delete(uri)
      } catch {
        void this.close(undefined, 'transport_error').catch(() => undefined)
      } finally {
        this.writes--
      }
    }
    const tail = task.then(settle, settle)
    doc.writeTail = tail
    return task
  }

  async commitDocument(
    ownerToken: string,
    uri: string,
    languageId: string,
    readAndVerify: () => Promise<
      { content: string; contentHash: string; current: () => boolean } | undefined
    >,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    if (!this.transportReady && this.phase !== 'initializing') throw new Error('Unavailable server')
    let doc = this.documents.get(uri)
    if (!doc && this.documents.size >= 16) return { capacityExceeded: true as const }
    if (this.writes >= 48) throw new Error('Server busy')
    if (!doc) {
      doc = { version: 0, hash: '', owners: new Set(), writeTail: Promise.resolve() }
      this.documents.set(uri, doc)
    }
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    const task = this.enqueue(uri, doc, async () => {
      stop.throwIfAborted()
      const data = await readAndVerify()
      stop.throwIfAborted()
      if (!data?.current()) return undefined
      if (doc.hash !== data.contentHash) {
        const version = doc.version + 1
        try {
          const send = doc.version
            ? this.connection!.sendNotification('textDocument/didChange', {
                textDocument: { uri, version },
                contentChanges: [{ text: data.content }],
              })
            : this.connection!.sendNotification('textDocument/didOpen', {
                textDocument: { uri, languageId, text: data.content, version },
              })
          await until(send, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(25000)]))
        } catch (error) {
          void this.close(undefined, 'transport_error').catch(() => undefined)
          throw error
        }
        if (version === 1) this.hasOpenedDocument = true
        this.lastUsed = Date.now()
        doc.version = version
        doc.hash = data.contentHash
        if (
          version === 1 &&
          this.launch.engineKind === 'ts-legacy' &&
          !this.hasRespondedToQuery &&
          !this.observedOpen
        ) {
          this.observedOpen = true
          this.updateLoading(() => {
            this.initialOpenAt = Date.now()
            this.loadStarted ??= performance.now()
          })
        }
      }
      stop.throwIfAborted()
      if (!data.current()) return undefined
      doc.owners.add(ownerToken)
      return { doc, version: doc.version, hash: doc.hash }
    })
    return until(task, stop)
  }
  retainDocument(uri: string, version: number, hash: string, owner: string) {
    const doc = this.documents.get(uri)
    if (!this.transportReady || !doc || doc.version !== version || doc.hash !== hash)
      throw new Error('Document changed')
    doc.owners.add(owner)
  }
  async release(ownerToken: string, keep = new Set<string>()) {
    const writes: Promise<void>[] = []
    for (const [uri, doc] of this.documents) {
      if (keep.has(uri) || !doc.owners.delete(ownerToken) || doc.owners.size) continue
      void this.enqueue(uri, doc, async () => undefined)
      writes.push(doc.writeTail)
    }
    // A different lease may still be writing. The queued didClose owns its own timeout.
    await until(Promise.all(writes), AbortSignal.timeout(1000)).catch(() => undefined)
  }
  private checkCancelledRequests() {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    if (this.lifetime.signal.aborted) return
    const grace = !this.hasRespondedToQuery || this.isProjectLoading ? 60000 : 30000
    let first = Infinity
    for (const { cancelledAt } of this.pending.values()) {
      if (cancelledAt === undefined) continue
      first = Math.min(
        first,
        Math.max(cancelledAt, this.lastResponseOrProgressAt) + grace,
        cancelledAt + 90000,
      )
    }
    if (!Number.isFinite(first)) return
    const remaining = first - Date.now()
    if (remaining <= 0) {
      void this.close(undefined, 'watchdog').catch(() => undefined)
      return
    }
    this.watchdog = setTimeout(() => this.checkCancelledRequests(), remaining)
    this.watchdog.unref()
  }
  async request<T>(method: string, params: unknown, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.lifetime.signal.aborted) throw new Error('Server stopped')
    if (!this.transportReady || this.pending.size >= 16) throw new Error('Server busy')
    if (
      method === 'textDocument/hover' &&
      [...this.pending.values()].filter((p) => p.method === method).length >= 4
    )
      throw new Error('Server busy')
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    stop.throwIfAborted()
    const token = new CancellationTokenSource()
    this.pending.set(token, { method })
    const cancel = () => token.cancel()
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const work = this.connection!.sendRequest<T>(method, params, token.token)
      void work
        .catch((error) => {
          if (error instanceof ResponseError && error.code === ErrorCodes.MessageWriteError)
            return this.close(undefined, 'transport_error')
          return undefined
        })
        .finally(() => {
          this.pending.delete(token)
          if (this.watchdog) this.checkCancelledRequests()
          token.dispose()
        })
        .catch(() => undefined)
      const result = await until(work, stop)
      if (
        [
          'textDocument/hover',
          'textDocument/definition',
          'textDocument/typeDefinition',
          'textDocument/implementation',
          'textDocument/references',
          'textDocument/documentSymbol',
          'workspace/symbol',
        ].includes(method)
      ) {
        this.hasRespondedToQuery = true
        if (!this.isProjectLoading && this.awaitingInitialLoad)
          this.updateLoading(() => {
            delete this.initialOpenAt
          })
        if (this.watchdog) this.checkCancelledRequests()
      }
      return result
    } catch (error) {
      if (signal.aborted) {
        if (!this.lifetime.signal.aborted && this.pending.has(token)) {
          this.pending.set(token, { method, cancelledAt: Date.now() })
          this.checkCancelledRequests()
        }
        signal.throwIfAborted()
      }
      if (this.lifetime.signal.aborted) throw new Error('Server stopped', { cause: error })
      throw error
    } finally {
      stop.removeEventListener('abort', cancel)
    }
  }
  recheckRelease() {
    if (this.physical && this.group.settledAfterCloseTimeout()) return this.physical
    return undefined
  }
  close(at = Date.now() + 4000, reason: StopReason = 'shutdown') {
    if (this.physical) {
      void this.recheckRelease()
      return until(this.physical, deadline(Math.min(at, Date.now() + 4000)))
    }
    if (!this.closing) {
      this.stopReason = reason
      if (reason === 'process_exit' || reason === 'transport_error' || reason === 'watchdog')
        recordCodeDiagnostic(
          this.createdAt,
          {
            stage: reason === 'watchdog' ? 'watchdog' : 'shutdown',
            stopReason: reason,
            outcome: reason === 'watchdog' ? 'timeout' : 'failed',
            engineKind: this.launch.engineKind,
          },
          this.launch.serverId,
        )
      this.progressTokens.clear()
      this.phase = 'stopping'
      this.lifetime.abort()
      this.closing = this.shutdown(Math.min(at, Date.now() + 4000))
      this.changed()
    }
    return this.closing
  }
  private async shutdown(at: number) {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    const conn = this.connection
    const grace = deadline(Math.min(at - 1000, Date.now() + 2000))
    try {
      if (conn) {
        await until(
          Promise.all(
            [...this.documents].map(async ([uri, doc]) => {
              await doc.writeTail
              if (doc.version && !grace.aborted)
                await conn.sendNotification('textDocument/didClose', { textDocument: { uri } })
            }),
          ),
          grace,
        )
        await this.group.observe().catch(() => undefined)
        await until(conn.sendRequest('shutdown'), grace)
        await until(conn.sendNotification('exit'), grace)
        this.handshakeComplete = true
        await until(this.exited, deadline(Math.min(at, Date.now() + 500)))
      }
    } catch {
      /* Physical group cleanup also covers broken transports. */
    } finally {
      this.documents.clear()
      conn?.dispose()
      this.endInput?.()
      this.physical = this.group.whenReleased().then(async () => {
        const dir = await this.temp.catch(() => undefined)
        if (dir)
          await rm(dir, { force: true, recursive: true, maxRetries: 2 }).catch(() => undefined)
        return this.released()
      })
      void this.group.close(at).catch(async () => {
        await this.exited
        // A forked tsserver can outlive the CLI. Observe physical release within
        // the original deadline without sending another signal or freeing a live slot.
        while (!this.group.settledAfterCloseTimeout() && Date.now() < at) {
          // oxlint-disable-next-line no-await-in-loop -- One group observation per interval.
          await delay(Math.max(1, Math.min(25, at - Date.now())))
        }
      })
      await until(this.physical, deadline(at))
    }
  }
}
