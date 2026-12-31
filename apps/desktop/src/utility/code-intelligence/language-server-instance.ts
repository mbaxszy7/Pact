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
  private readonly pending = new Map<CancellationTokenSource, number | undefined>()
  private lastActivityAt = Date.now()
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
      AbortSignal.timeout(launch.serverId === 'java' ? 22000 : 10000),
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
        this.lastActivityAt = Date.now()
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
    const doc = existing ?? { version: 0, hash: '', owners: new Set<string>() }
    doc.owners.add(leaseId)
    this.documents.set(uri, doc)
    if (doc.hash === hash) return true
    doc.hash = hash
    const version = ++doc.version
    try {
      const send = existing
        ? this.connection!.sendNotification('textDocument/didChange', {
            textDocument: { uri, version },
            contentChanges: [{ text }],
          })
        : this.connection!.sendNotification('textDocument/didOpen', {
            textDocument: { uri, languageId, text, version },
          })
      void send.catch(() => this.close()).catch(() => undefined)
      await until(send, signal)
    } catch (error) {
      if (!signal.aborted) void this.close().catch(() => undefined)
      throw error
    }
    return true
  }
  async release(leaseId: string, keep = new Set<string>()) {
    const writes: Promise<void>[] = []
    for (const [uri, doc] of this.documents) {
      if (keep.has(uri) || !doc.owners.delete(leaseId) || doc.owners.size) continue
      this.documents.delete(uri)
      if (this.ready || this.phase === 'initializing')
        writes.push(
          this.connection!.sendNotification('textDocument/didClose', { textDocument: { uri } }),
        )
    }
    await until(Promise.all(writes), AbortSignal.timeout(1000)).catch(() => {
      void this.close().catch(() => undefined)
    })
  }
  private checkCancelledRequests() {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    if (this.lifetime.signal.aborted) return
    let oldest = Infinity
    for (const at of this.pending.values()) if (at !== undefined) oldest = Math.min(oldest, at)
    if (!Number.isFinite(oldest)) return
    const remaining = Math.max(oldest, this.lastActivityAt) + 30000 - Date.now()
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
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    stop.throwIfAborted()
    const token = new CancellationTokenSource()
    this.pending.set(token, undefined)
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
      return await until(work, stop)
    } catch (error) {
      if (signal.aborted) {
        if (!this.lifetime.signal.aborted && this.pending.has(token)) {
          this.pending.set(token, Date.now())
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
            [...this.documents.keys()].map((uri) =>
              conn.sendNotification('textDocument/didClose', { textDocument: { uri } }),
            ),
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
