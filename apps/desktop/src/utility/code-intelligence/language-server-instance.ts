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

import type { Launch } from './server-discovery'
import type { WorkspaceScope } from './workspace-scope'

import { OwnedProcessGroup } from '../owned-process-group'
import { HeaderLengthGuard } from './header-length-guard'
import { until, deadline } from './limits'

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

interface Document {
  version: number
  hash: string
  owners: Set<string>
  writeTail: Promise<void>
  pendingHash?: string
  pendingWrite?: Promise<boolean>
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
  superseded = false
  private connection?: ProtocolConnection
  private closing?: Promise<void>
  private physical?: Promise<void>
  private directory?: string
  private endInput?: () => void
  private readonly temp: Promise<string>
  hasCompletedSemanticQuery = false
  hintRelativePath: string | undefined
  readonly verifiedConfigDirs = new Set<string>()
  markConfigDirVerified(dirKey: string, revision = this.configRevision) {
    if (revision !== this.configRevision) {
      this.verifiedConfigDirs.clear()
      this.configRevision = revision
    }
    if (this.verifiedConfigDirs.size < 64) this.verifiedConfigDirs.add(dirKey)
  }
  private readonly progressTokens = new Map<string | number, number>()
  private pruneProgressTokens(now = Date.now()) {
    for (const [token, updatedAt] of this.progressTokens)
      if (now - updatedAt >= 120000) this.progressTokens.delete(token)
  }
  private readonly pending = new Map<
    CancellationTokenSource,
    { method: string; cancelledAt?: number }
  >()
  get pendingCount() {
    return this.pending.size
  }
  get isProjectLoading() {
    this.pruneProgressTokens()
    return this.progressTokens.size > 0
  }
  private lastResponseOrProgressAt = Date.now()
  private watchdog: NodeJS.Timeout | undefined
  private exited: Promise<void> = Promise.resolve()
  constructor(
    readonly scope: WorkspaceScope,
    readonly launch: Launch,
    public settingsRevision: number,
    public discoveryRevision: number,
    public configRevision: number,
    private readonly changed: () => void,
    private readonly released: () => void,
  ) {
    this.temp = mkdtemp(join(tmpdir(), 'pact-lsp-'))
  }
  get ready() {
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
    await scope.assertPresent()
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
    const fail = () => {
      if (!this.closing) void this.close().catch(() => undefined)
    }
    this.exited = new Promise((resolve) =>
      child.once('close', () => {
        resolve()
        fail()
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
        this.pruneProgressTokens(now)
        if (kind === 'end') {
          if (!this.progressTokens.delete(token)) return
        } else {
          if (kind !== 'begin' && kind !== 'report') return
          if (
            !this.progressTokens.has(token) &&
            (kind === 'report' || this.progressTokens.size >= 64)
          )
            return
          this.progressTokens.set(token, now)
        }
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
    this.phase = 'ready'
    this.changed()
  }
  async sync(
    leaseId: string,
    uri: string,
    languageId: string,
    text: string,
    hash: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    if (!this.ready && this.phase !== 'initializing') throw new Error('Unavailable server')
    const existing = this.documents.get(uri)
    if (!existing && this.documents.size >= 16) return false
    const doc: Document = existing ?? {
      version: 0,
      hash: '',
      owners: new Set(),
      writeTail: Promise.resolve(),
    }
    doc.owners.add(leaseId)
    this.documents.set(uri, doc)
    if (!doc.pendingWrite && doc.hash === hash) return true
    if (doc.pendingWrite && doc.pendingHash === hash) return until(doc.pendingWrite, signal)

    // A waiter can leave without cancelling a write shared by other owners.
    const write = doc.writeTail
      .then(async () => {
        this.lifetime.signal.throwIfAborted()
        if (doc.hash === hash) return true
        const version = doc.version + 1
        if (doc.version) {
          await this.connection!.sendNotification('textDocument/didChange', {
            textDocument: { uri, version },
            contentChanges: [{ text }],
          })
        } else {
          await this.connection!.sendNotification('textDocument/didOpen', {
            textDocument: { uri, languageId, text, version },
          })
        }
        doc.version = version
        doc.hash = hash
        return true
      })
      .finally(() => {
        if (doc.pendingWrite === write) {
          delete doc.pendingWrite
          delete doc.pendingHash
        }
      })
    doc.pendingHash = hash
    doc.pendingWrite = write
    doc.writeTail = write.then(
      () => undefined,
      () => {
        void this.close().catch(() => undefined)
      },
    )
    return until(write, signal)
  }
  async release(leaseId: string, keep = new Set<string>()) {
    const writes: Promise<void>[] = []
    for (const [uri, doc] of this.documents) {
      if (keep.has(uri) || !doc.owners.delete(leaseId) || doc.owners.size) continue
      // Keep the entry until close settles so a concurrent reopen joins the same tail.
      const close = doc.writeTail.then(async () => {
        if (doc.owners.size || this.lifetime.signal.aborted) return undefined
        if (doc.version) {
          doc.hash = ''
          doc.version = 0
          await this.connection!.sendNotification('textDocument/didClose', {
            textDocument: { uri },
          })
        }
        if (!doc.owners.size && this.documents.get(uri) === doc) {
          this.documents.delete(uri)
          this.lastUsed = Date.now()
        }
        return undefined
      })
      doc.writeTail = close
      writes.push(close)
    }
    await until(Promise.all(writes), AbortSignal.timeout(1000)).catch(() => {
      void this.close().catch(() => undefined)
    })
  }
  private checkCancelledRequests() {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    if (this.lifetime.signal.aborted) return
    const grace = !this.hasCompletedSemanticQuery || this.isProjectLoading ? 60000 : 30000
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
      void this.close().catch(() => undefined)
      return
    }
    this.watchdog = setTimeout(() => this.checkCancelledRequests(), remaining)
    this.watchdog.unref()
  }
  async request<T>(method: string, params: unknown, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.lifetime.signal.aborted) throw new Error('Server stopped')
    if (!this.ready || this.pending.size >= 16) throw new Error('Server busy')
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
            return this.close()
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
        this.hasCompletedSemanticQuery = true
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
  close(at = Date.now() + 4000) {
    if (this.physical) {
      void this.recheckRelease()
      return until(this.physical, deadline(Math.min(at, Date.now() + 4000)))
    }
    if (!this.closing) {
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
