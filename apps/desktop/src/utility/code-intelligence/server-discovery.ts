import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, watch, type FSWatcher } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import type {
  CodeIntelligenceSettings,
  CodeServerAvailability,
  CodeServerStatus,
} from '@pact/contracts'
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import { codeBuiltinServerIdSchema } from '@pact/contracts'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { Descriptor } from './server-descriptors'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { OwnedProcessGroup } from '../owned-process-group'
import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import { MissingDevelopmentDependency, resolveBundledResources } from './bundled-resources'
import { discoverJava } from './jdtls'
import { analyzeTsConfigCompatibility } from './legacy-tsconfig'
import { deadline, until } from './limits'
import {
  identity,
  safePath,
  verifiedBytes,
  verifiedRead,
  type WorkspaceScope,
} from './workspace-scope'

export type CodeDiagnostic = NonNullable<DiagnosticEvent['codeIntelligence']>
export function recordCodeDiagnostic(
  start: number,
  details: Omit<CodeDiagnostic, 'serverId'>,
  id?: string,
) {
  const { stage, outcome } = details
  const durationMs = Math.max(0, Math.round(performance.now() - start))
  const fault = outcome === 'failed' || outcome === 'busy' || outcome === 'timeout'
  if (
    outcome === 'cancelled' ||
    (!fault && durationMs < 1000 && (stage === 'sync' || stage === 'query' || stage === 'discover'))
  )
    return
  const serverId =
    id === undefined ? undefined : (codeBuiltinServerIdSchema.safeParse(id).data ?? 'custom')
  recordDiagnostic({
    operation: 'code_intelligence',
    phase: outcome === 'timeout' ? 'timeout' : fault ? 'failed' : 'completed',
    durationMs,
    level: fault ? 'warn' : 'info',
    codeIntelligence: { ...details, serverId },
  })
}

const windows = process.platform === 'win32'
const configName = /^(?:ts|js)config(?:\..+)?\.json$/iu
const script = /\.[cm]?js$/iu
const blockedBin = /(?:^|[/\\])node_modules[/\\]\.bin(?:[/\\]|$)/iu
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
type Context = Pick<WorkspaceScope, 'cwd' | 'repoRoot' | 'blockedRoots' | 'projectId'> &
  Partial<Pick<WorkspaceScope, 'workspaceGeneration'>>
export interface Launch {
  serverId: string
  executablePath: string
  args: string[]
  searchPath: string
  verify(signal: AbortSignal, cached?: boolean): Promise<void>
  privateValues: ReadonlySet<string>
  fingerprint: string
  runtimeFingerprint: string
  preloadPath?: string
  engineKind?: CodeServerStatus['engineKind']
  useInstanceTempDirs?: 'jdtls'
  initializationOptions: unknown
  settings: Record<string, unknown>
  declarations: Map<string, string>
  toolchainRoots: string[]
}
export interface Discovery {
  status: CodeServerStatus
  launch?: Launch
}
async function metadata(file: string) {
  try {
    const data = JSON.parse((await verifiedRead(file, 524288)).content)
    return {
      name: String(data.name),
      version: String(data.version),
      main: typeof data.main === 'string' ? data.main : undefined,
      angular: !!(data.dependencies?.['@angular/core'] || data.devDependencies?.['@angular/core']),
    }
  } catch {
    return undefined
  }
}
async function regular(file: string) {
  return (await lstat(file).catch(() => undefined))?.isFile() === true
}
export async function angularWorkspace(scope: Context) {
  for (let root = scope.cwd; isPathInsideRoot(root, scope.repoRoot); root = dirname(root)) {
    if (
      // oxlint-disable-next-line no-await-in-loop -- Stop at the first Angular ancestor.
      (await regular(join(root, 'angular.json'))) ||
      // oxlint-disable-next-line no-await-in-loop -- Read one manifest at a time.
      (await metadata(join(root, 'package.json')))?.angular
    )
      return true
    if (root === scope.repoRoot || dirname(root) === root) break
  }
  return !!(await dependency(scope, '@angular/core/package.json'))
}

function allowed(file: string, roots: readonly string[], jdtlsHint = false) {
  return (
    file.length <= 4096 &&
    safePath(file) &&
    resolve(file) === file &&
    !blockedBin.test(file) &&
    (!/\.(?:cmd|bat|ps1)$/iu.test(file) ||
      (jdtlsHint && /^jdtls\.(?:bat|cmd)$/iu.test(basename(file)))) &&
    !roots.some((root) => isPathInsideRoot(file, root))
  )
}
async function canonical(file: string, roots: readonly string[]) {
  if (!allowed(file, roots)) throw new Error('Blocked executable')
  const path = await realpath(file)
  if (!allowed(path, roots) || !(await regular(path))) throw new Error('Blocked executable')
  return path
}
async function packageInfo(entry: string, name: string) {
  let dir = dirname(entry)
  for (let i = 0; i < 4; i++) {
    // oxlint-disable-next-line no-await-in-loop -- Use the nearest enclosing server package.
    const pkg = await metadata(join(dir, 'package.json'))
    if (pkg?.name === name) return { ...pkg, dir }
    dir = dirname(dir)
  }
  return undefined
}

async function dependency(scope: Context, rel: string) {
  for (let root = scope.cwd; isPathInsideRoot(root, scope.repoRoot); root = dirname(root)) {
    const file = join(root, 'node_modules', rel)
    // oxlint-disable-next-line no-await-in-loop -- Stop at the first verified dependency within this checkout.
    const path = await realpath(file).catch(() => undefined)
    if (
      path &&
      safePath(path) &&
      isPathInsideRoot(path, scope.repoRoot) &&
      path.split(/[/\\]/u).includes('node_modules') &&
      // oxlint-disable-next-line no-await-in-loop -- Check the candidate before ascending another level.
      (await regular(path))
    )
      return { path, logicalRoot: root }
    if (root === scope.repoRoot || dirname(root) === root) break
  }
  return undefined
}

async function toolchainRoots(id: string, exe: string, scope: Context) {
  const prefix = dirname(dirname(exe))
  const paths: Record<string, string[]> = {
    python: [
      join(scope.cwd, '.venv', 'lib'),
      join(scope.cwd, '.venv', 'Lib', 'site-packages'),
      join(prefix, 'lib', 'python'),
      join(prefix, 'Lib', 'site-packages'),
    ],
    go: [
      join(scope.cwd, 'vendor'),
      join(prefix, 'go', 'src'),
      join(prefix, 'pkg', 'mod'),
      '/usr/local/go/src',
    ],
    rust: [join(prefix, 'lib/rustlib/src/rust/library'), join(scope.cwd, 'vendor')],
    cpp: [join(prefix, 'include'), join(prefix, 'lib/clang'), '/usr/include', '/usr/local/include'],
  }
  if (!Object.hasOwn(paths, id)) return []
  const roots = await Promise.all(
    paths[id]!.map(async (root) => {
      if (
        safePath(root) &&
        (await realpath(root).catch(() => null)) === root &&
        (await lstat(root)).isDirectory()
      )
        return root
      return undefined
    }),
  )
  return roots.filter((v) => v !== undefined)
}

function windowsPath(paths: string[]) {
  const { APPDATA, LOCALAPPDATA, PNPM_HOME, ProgramFiles, NVM_SYMLINK } = process.env
  const dirs = new Map<string, string>()
  for (const part of [
    ...paths,
    process.env.PATH,
    APPDATA && join(APPDATA, 'npm'),
    LOCALAPPDATA && join(LOCALAPPDATA, 'pnpm'),
    PNPM_HOME,
    ProgramFiles && join(ProgramFiles, 'nodejs'),
    NVM_SYMLINK,
  ]) {
    for (const raw of part?.split(';') ?? []) {
      const dir = raw
        .trim()
        .replace(/^"(.*)"$/u, '$1')
        .replace(/%([^%]+)%/gu, (token, name: string) => process.env[name] ?? token)
      if (!/^[a-z]:[/\\]/iu.test(dir) || /%[^%]+%/u.test(dir)) continue
      const path = resolve(dir)
      if (!dirs.has(path.toLowerCase())) dirs.set(path.toLowerCase(), path)
      if (dirs.size === 128) return [...dirs.values()]
    }
  }
  return [...dirs.values()]
}

const npmEntries: Record<string, string> = {
  ngserver: '@angular/language-server/bin/ngserver',
  'vue-language-server': '@vue/language-server/bin/vue-language-server.js',
  pyright: 'pyright/langserver.index.js',
  basedpyright: 'basedpyright/langserver.index.js',
}

async function pythonPackage(entry: string, name: string, roots: readonly string[]) {
  if (basename(entry) !== 'langserver.index.js') return undefined
  const dir = dirname(entry)
  const pkg = join(dir, 'package.json')
  const info = await metadata(pkg)
  if (info?.name !== name || !Number.isFinite(major(info.version))) return undefined
  const files = [pkg]
  const dist = join(dir, 'dist', name + '-langserver.js')
  if (name === 'pyright' || (await lstat(dist).catch(() => undefined)))
    files.push(await canonical(dist, roots))
  return files
}

const major = (value: string | undefined) =>
  Number(/^(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/u.exec(value ?? '')?.[1])

function probeLocations(...paths: (string | undefined)[]) {
  return [...new Set(paths.filter((p) => p && !p.includes(',')))].join(',')
}

export class ServerDiscovery {
  private readonly plans = new Map<string, { task: Promise<Discovery>; expires: number }>()
  private readonly life = new AbortController()
  private refreshedPath: string[] | undefined
  private readonly digests = new Map<string, { stamp: string; hash: string }>()
  private async fileDigest(file: string, signal: AbortSignal) {
    const revision = this.revision
    signal.throwIfAborted()
    const stamp = identity(await lstat(file, { bigint: true }))
    const cached = this.digests.get(file)
    if (cached?.stamp === stamp && (await realpath(file)) === file) {
      signal.throwIfAborted()
      if (this.digests.get(file) === cached) {
        this.digests.delete(file)
        this.digests.set(file, cached)
      }
      return cached.hash
    }
    const h = createHash('sha256')
    await verifiedBytes(file, 256 * 1024 * 1024, stamp, (chunk) => {
      signal.throwIfAborted()
      h.update(chunk)
    })
    const hash = h.digest('hex')
    if (!this.disposed && revision === this.revision) {
      this.digests.delete(file)
      if (this.digests.size >= 32) this.digests.delete(this.digests.keys().next().value!)
      this.digests.set(file, { stamp, hash })
    }
    return hash
  }
  private readonly versions = new Map<string, { expires: number; major: number }>()
  private readonly probing = new Map<string, { group: OwnedProcessGroup; task: Promise<number> }>()
  private disposed = false
  private configSequence = 0
  private readonly configs = new Map<
    string,
    {
      revision: number
      legacyEvidence?: string
      dirResults: Map<string, Promise<boolean>>
      dependencies: Set<string>
      watchers: Map<string, FSWatcher>
      incomplete: boolean
    }
  >()

  invalidateConfig(scope?: WorkspaceScope) {
    this.plans.clear()
    for (const key of scope ? [scope.workspaceGeneration] : this.configs.keys())
      this.dropConfig(key)
  }
  invalidateConfigOnSync(scope: WorkspaceScope, documents: readonly { relativePath: string }[]) {
    const snapshot = this.configs.get(scope.workspaceGeneration)
    if (
      snapshot &&
      (snapshot.incomplete ||
        documents.some(
          (doc) =>
            configName.test(basename(doc.relativePath)) ||
            snapshot.dependencies.has(join(scope.cwd, doc.relativePath)),
        ))
    )
      this.dropConfig(scope.workspaceGeneration)
  }
  private dropConfig(key: string) {
    const snapshot = this.configs.get(key)
    this.configs.delete(key)
    for (const watcher of snapshot?.watchers.values() ?? []) watcher.close()
  }
  configRevision(scope: Pick<WorkspaceScope, 'workspaceGeneration'>) {
    const key = scope.workspaceGeneration
    let snapshot = this.configs.get(key)
    if (!snapshot) {
      if (this.configs.size >= 8) this.dropConfig(this.configs.keys().next().value!)
      snapshot = {
        revision: ++this.configSequence,
        dirResults: new Map(),
        dependencies: new Set(),
        watchers: new Map(),
        incomplete: false,
      }
      this.configs.set(key, snapshot)
    }
    return snapshot.revision
  }
  private async classic(scope: Context, signal: AbortSignal, documentPath?: string) {
    const key = scope.workspaceGeneration
    const snapshot = key ? this.configs.get(key) : undefined
    if (snapshot?.legacyEvidence) return true
    const dirKey = documentPath ? dirname(documentPath) : '.'
    const cached = snapshot?.dirResults.get(dirKey)
    if (cached) return until(cached, signal)
    const dependencies = new Set<string>()
    const ownSignal = AbortSignal.any([this.life.signal, AbortSignal.timeout(10000)])
    const analyze = async () => {
      const result = await analyzeTsConfigCompatibility(
        scope,
        ownSignal,
        dependencies,
        documentPath,
      )
      const classic =
        result === 'legacy' || (result === 'indeterminate' && (await angularWorkspace(scope)))
      ownSignal.throwIfAborted()
      if (!snapshot || !key || this.configs.get(key) !== snapshot) return classic
      if (classic) snapshot.legacyEvidence ??= dirKey
      const invalidate = () => {
        if (this.configs.get(key) === snapshot) this.dropConfig(key)
      }
      for (const file of dependencies) {
        if (snapshot.dependencies.size >= 16 * 32) {
          snapshot.incomplete = true
          break
        }
        snapshot.dependencies.add(file)
      }
      const dirs = new Set([scope.cwd, scope.repoRoot, ...[...dependencies].map(dirname)])
      if (documentPath) {
        for (
          let dir = dirname(resolve(scope.cwd, documentPath));
          isPathInsideRoot(dir, scope.cwd);
          dir = dirname(dir)
        ) {
          dirs.add(dir)
          if (dir === scope.cwd || dirname(dir) === dir) break
        }
      }
      for (const dir of dirs) {
        if (snapshot.watchers.has(dir)) continue
        if (snapshot.watchers.size >= 64) {
          snapshot.incomplete = true
          break
        }
        try {
          const watcher = watch(dir, { persistent: false }, (_, name) => {
            if (
              !name ||
              configName.test(name) ||
              name === 'angular.json' ||
              snapshot.dependencies.has(join(dir, name))
            )
              invalidate()
          })
          watcher.on('error', () => {
            snapshot.incomplete = true
            snapshot.watchers.delete(dir)
            watcher.close()
          })
          snapshot.watchers.set(dir, watcher)
        } catch {
          snapshot.incomplete = true
        }
      }
      return classic
    }
    const task = analyze()
    if (snapshot) {
      const results = snapshot.dirResults
      if (results.size >= 16) results.delete(results.keys().next().value!)
      results.set(dirKey, task)
      void task.catch(() => {
        if (results.get(dirKey) === task) {
          results.delete(dirKey)
          snapshot.incomplete = true
        }
      })
    }
    return until(task, signal)
  }
  async dispose(at: number) {
    this.disposed = true
    this.life.abort()
    this.invalidateConfig()
    this.plans.clear()
    this.digests.clear()
    this.versions.clear()
    await until(
      Promise.all(
        [...this.probing.values()].map(({ group }) => {
          void group.close(at).catch(() => group.settledAfterCloseTimeout())
          return group.whenReleased()
        }),
      ),
      deadline(at),
    )
  }
  revision = 0
  constructor(
    private readonly runtime: RuntimePreparation,
    private readonly managed: (file: string) => boolean = () => false,
  ) {}
  async refresh(signal: AbortSignal) {
    if (!windows) {
      await this.runtime.prepareEnvironment(signal, Date.now() + 3500, { refreshShellPath: true })
    } else {
      const system = process.env.SystemRoot
      const paths = await Promise.all(
        [
          'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
          'HKCU\\Environment',
        ].map(async (key) => {
          if (!system || !isAbsolute(system)) return ''
          const { stdout } = await promisify(execFile)(
            join(system, 'System32', 'reg.exe'),
            ['query', key, '/v', 'Path'],
            { signal, shell: false, windowsHide: true, timeout: 2000, maxBuffer: 65536 },
          ).catch(() => ({ stdout: '' }))
          return /REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/iu.exec(stdout)?.[1] ?? ''
        }),
      )
      signal.throwIfAborted()
      this.refreshedPath = windowsPath(paths)
    }
    this.plans.clear()
    this.digests.clear()
    this.versions.clear()
    this.revision++
  }
  private directories(scope: Context) {
    return (
      this.refreshedPath ?? (windows ? windowsPath([]) : (process.env.PATH ?? '').split(delimiter))
    )
      .filter(isAbsolute)
      .map((dir) => resolve(dir))
      .filter((dir) => allowed(dir, scope.blockedRoots) && !this.managed(dir))
      .slice(0, 128)
  }
  private async nodeMajor(exe: string, signal: AbortSignal) {
    const key = JSON.stringify([exe, identity(await lstat(exe, { bigint: true }))])
    signal.throwIfAborted()
    if (this.disposed) throw new Error('Discovery disposed')
    const cached = this.versions.get(key)
    this.versions.delete(key)
    if (cached && cached.expires > Date.now()) {
      this.versions.set(key, cached)
      return cached.major
    }
    const revision = this.revision
    const flightKey = JSON.stringify([revision, key])
    for (const { group } of this.probing.values()) group.settledAfterCloseTimeout()
    const current = this.probing.get(flightKey)
    if (current) return until(current.task, signal)
    if (this.probing.size >= 16) throw new Error('Node probe capacity exceeded')
    const group = new OwnedProcessGroup({ ephemeral: true })
    const task = new Promise<number>((resolveVersion) => {
      let output = ''
      let bytes = 0
      const stop = () => {
        resolveVersion(0)
        void group.close().catch(() => group.settledAfterCloseTimeout())
      }
      const timer = setTimeout(stop, 4000)
      try {
        const env: NodeJS.ProcessEnv = {}
        if (windows) {
          for (const name of [
            'SystemRoot',
            'WINDIR',
            'SystemDrive',
            'PATHEXT',
            'COMSPEC',
            'TEMP',
            'TMP',
          ]) {
            if (process.env[name] !== undefined) env[name] = process.env[name]
          }
        }
        const child = group.spawn(exe, ['-p', 'process.versions.node'], {
          windowsHide: true,
          cwd: dirname(exe),
          env,
        })
        child.stdout.on('error', stop)
        child.stderr.on('error', stop)
        child.stdin.end()
        const consume = (chunk: Buffer, stdout: boolean) => {
          if (bytes > 1024) return
          bytes += chunk.length
          if (bytes > 1024) stop()
          else if (stdout) output += chunk.toString('ascii')
        }
        child.stdout.on('data', (chunk: Buffer) => consume(chunk, true))
        child.stderr.on('data', (chunk: Buffer) => consume(chunk, false))
        child.once('error', stop)
        child.once('close', (code) => {
          clearTimeout(timer)
          const version = code === 0 && bytes <= 1024 ? major(output.trim()) : 0
          resolveVersion(version || 0)
          void group.close().catch(() => group.settledAfterCloseTimeout())
        })
      } catch {
        clearTimeout(timer)
        stop()
      }
    }).then((version) => {
      if (version && !this.disposed && revision === this.revision) {
        if (this.versions.size >= 16) this.versions.delete(this.versions.keys().next().value!)
        this.versions.set(key, { major: version, expires: Date.now() + 60000 })
      }
      return version
    })
    this.probing.set(flightKey, { group, task })
    void group.whenReleased().then(() => this.probing.delete(flightKey))
    return until(task, signal)
  }

  private async find(
    command: string,
    scope: Context,
    node?: string,
    valid?: (entry: string) => Promise<boolean>,
    signal?: AbortSignal,
  ) {
    const pkg = npmEntries[command]
    const python = command === 'pyright' || command === 'basedpyright'
    const names = pkg
      ? python
        ? [command + '-langserver']
        : windows
          ? [command + '.js', command + '.cjs', command + '.mjs']
          : [command]
      : [windows ? command + '.exe' : command]
    if (pkg) names.push('node_modules/' + pkg)
    const dirs = this.directories(scope)
    const candidates = dirs.flatMap((dir) => names.map((name) => join(dir, name)))
    if (pkg && node)
      candidates.push(join(dirname(node), windows ? 'node_modules' : '../lib/node_modules', pkg))
    const seen = new Set<string>()
    for (const file of new Set(candidates)) {
      signal?.throwIfAborted()
      if (this.managed(file)) continue
      // oxlint-disable-next-line no-await-in-loop -- Preserve PATH precedence and stop at the first suitable entry.
      const path = await canonical(file, scope.blockedRoots).catch(() => undefined)
      if (!path || this.managed(path) || (python && basename(path) !== 'langserver.index.js'))
        continue
      if (seen.has(path)) continue
      seen.add(path)
      if (!pkg) {
        if (
          // oxlint-disable-next-line no-await-in-loop -- Skip non-executable PATH entries.
          !(await access(path, constants.X_OK).then(
            () => true,
            () => false,
          ))
        )
          continue
        if (command.endsWith('-langserver')) {
          // oxlint-disable-next-line no-await-in-loop -- Skip pip wrappers which install pyright on demand.
          const wrapper = await verifiedBytes(path, 256 * 1024).catch(() => undefined)
          if (
            script.test(path) ||
            (wrapper &&
              /\b(?:from|import)\s+pyright\b|pyright-python|\bpyright\.langserver/iu.test(
                wrapper.toString('latin1'),
              ))
          )
            continue
        }
      }
      if (valid) {
        // oxlint-disable-next-line no-await-in-loop -- Preserve candidate precedence and cancellation.
        const accepted = await valid(path).catch(() => false)
        signal?.throwIfAborted()
        if (!accepted) continue
      }
      return path
    }
    return undefined
  }

  private async python(
    scope: Context,
    pin: string | undefined,
    node: string | undefined,
    nodePin: string | undefined,
    defaultArgs: readonly string[],
  ) {
    const pinned = pin && (await canonical(pin, scope.blockedRoots))
    for (const name of ['pyright', 'basedpyright']) {
      if (!node && !pinned) break
      let files: string[] | undefined
      const valid = async (entry: string) => {
        files = await pythonPackage(entry, name, scope.blockedRoots)
        return !!files && files.every((file) => !this.managed(file))
      }
      // oxlint-disable-next-line no-await-in-loop -- Exhaust a provider before trying the next one.
      const entry = pinned || (await this.find(name, scope, node, valid))
      if (!entry) continue
      // oxlint-disable-next-line no-await-in-loop -- Never substitute another installation for a pin.
      if (pinned && !(await valid(entry).catch(() => false))) continue
      if (files) return { entry, exe: node, files, args: [entry, '--stdio'] }
    }
    if (nodePin) return undefined
    if (pinned) {
      if (script.test(pinned)) return undefined
      const pyright = [basename(pinned), basename(pin)].some((name) =>
        /(?:based)?pyright/iu.test(name),
      )
      return {
        entry: pinned,
        exe: pinned,
        files: [],
        args: pyright ? ['--stdio'] : [...defaultArgs],
      }
    }
    for (const name of ['basedpyright-langserver', 'pyright-langserver', 'ty']) {
      // oxlint-disable-next-line no-await-in-loop -- Preserve native provider priority.
      const entry = await this.find(name, scope)
      if (entry)
        return {
          entry,
          exe: entry,
          files: [],
          args: name === 'ty' ? [...defaultArgs] : ['--stdio'],
        }
    }
    return undefined
  }

  async discover(
    d: Descriptor,
    scope: Context,
    settings: CodeIntelligenceSettings,
    signal: AbortSignal,
    approve = false,
    documentPath?: string,
  ): Promise<Discovery> {
    const started = performance.now()
    signal.throwIfAborted()
    const key = scope.workspaceGeneration
    const ts =
      d.id === 'typescript' &&
      !approve &&
      !(
        settings.projectOverrides.find(
          (p) => p.serverId === d.id && p.projectId === scope.projectId,
        )?.executablePath ?? settings.servers.find((p) => p.serverId === d.id)?.executablePath
      )
    if (ts && key) this.configRevision({ workspaceGeneration: key })
    const cachedScope = key ? this.configs.get(key) : undefined
    const classic =
      ts && ((await this.classic(scope, signal, documentPath)) || !!cachedScope?.legacyEvidence)
    if (approve || !key) return this.resolvePlan(d, scope, settings, signal, approve, classic)
    const cacheKey = sha(
      JSON.stringify([
        key,
        scope.cwd,
        scope.projectId,
        scope.blockedRoots,
        d.id,
        settings.revision,
        settings.projectOverrides.find(
          (p) => p.projectId === scope.projectId && p.serverId === d.id,
        ),
        d.custom ?? settings.servers.find((s) => s.serverId === d.id),
        this.revision,
        ts ? cachedScope?.revision : 0,
        classic,
        this.directories(scope),
        d.id === 'java' ? process.env.JAVA_HOME : undefined,
      ]),
    )
    let entry = this.plans.get(cacheKey)
    if (entry && entry.expires > performance.now()) {
      const found = await until(entry.task, signal)
      try {
        await found.launch?.verify(signal, true)
        if (this.plans.get(cacheKey) === entry) {
          this.plans.delete(cacheKey)
          this.plans.set(cacheKey, entry)
        }
        if (ts && !classic && cachedScope?.legacyEvidence)
          return this.discover(d, scope, settings, signal)
        return found
      } catch {
        signal.throwIfAborted()
        if (this.plans.get(cacheKey) === entry) this.plans.delete(cacheKey)
        return this.discover(d, scope, settings, signal, false, documentPath)
      }
    }
    this.plans.delete(cacheKey)
    if (this.plans.size >= 64) {
      const victim = [...this.plans].find(([, plan]) => Number.isFinite(plan.expires))
      if (!victim) throw new Error('Discovery busy')
      this.plans.delete(victim[0])
    }
    const own = AbortSignal.any([this.life.signal, AbortSignal.timeout(10000)])
    const task = this.resolvePlan(d, scope, settings, own, false, classic)
    entry = { task, expires: Infinity }
    this.plans.set(cacheKey, entry)
    const plan = entry
    void task.then(
      (found) => {
        plan.expires = performance.now() + (found.launch ? 15000 : 5000)
        const failed = ['approval_invalidated', 'invalid_executable'].includes(
          found.status.availability,
        )
        recordCodeDiagnostic(
          started,
          {
            stage: 'discover',
            engineKind: found.status.engineKind,
            outcome: failed ? 'failed' : found.launch ? 'ok' : 'unsupported',
          },
          d.id,
        )
        return undefined
      },
      () => {
        if (this.plans.get(cacheKey) === plan) this.plans.delete(cacheKey)
        if (!this.disposed)
          recordCodeDiagnostic(
            started,
            { stage: 'discover', outcome: own.aborted ? 'timeout' : 'failed' },
            d.id,
          )
        return undefined
      },
    )
    const found = await until(task, signal)
    if (ts && !classic && cachedScope?.legacyEvidence)
      return this.discover(d, scope, settings, signal)
    return found
  }
  private async resolvePlan(
    d: Descriptor,
    scope: Context,
    settings: CodeIntelligenceSettings,
    signal: AbortSignal,
    approve: boolean,
    classic: boolean,
  ): Promise<Discovery> {
    const project = settings.projectOverrides.find(
      (p) => p.projectId === scope.projectId && p.serverId === d.id,
    )
    const custom = settings.customServers.find((p) => p.id === d.id)
    const base = custom ?? settings.servers.find((p) => p.serverId === d.id)
    const trusted =
      (project?.trustedWorkspace ?? custom?.trustedWorkspace) === true &&
      (project?.trustedWorkspace !== undefined ? project : base)?.trustedWorkspaceCanonicalPath ===
        scope.cwd
    const status: CodeServerStatus = {
      serverId: d.id,
      displayName: d.displayName,
      phase: 'idle',
      availability: 'missing',
      trustedWorkspace: trusted,
    }
    const pin = project?.executablePath ?? base?.executablePath
    const approval =
      project?.executablePath || project?.nodeExecutablePath
        ? project.approvedSha256Fingerprint
        : (base?.approvedSha256Fingerprint ?? project?.approvedSha256Fingerprint)
    const fail = (availability: CodeServerAvailability): Discovery => ({
      status: {
        ...status,
        availability:
          approval &&
          !approve &&
          (availability === 'missing' ||
            availability === 'invalid_executable' ||
            availability === 'blocked_by_policy')
            ? 'approval_invalidated'
            : availability,
      },
    })
    if (!approve && (project?.enabled ?? base?.enabled) === false) return fail('disabled')
    const permitted = (file: string) =>
      allowed(file, scope.blockedRoots, windows && d.id === 'java') && !this.managed(file)
    const builtin = d.id === 'typescript' && !pin
    const approvalHash = (files: string[], hashes: string[]) =>
      sha(
        JSON.stringify([
          d.id,
          files,
          hashes,
          d.args,
          d.custom?.initializationOptions ?? null,
          d.settings ?? null,
        ]),
      )
    try {
      signal.throwIfAborted()
      const nodePin =
        !builtin || classic || approve
          ? (project?.nodeExecutablePath ?? base?.nodeExecutablePath)
          : undefined
      if ((pin && !permitted(pin)) || (nodePin && !permitted(nodePin)))
        return fail('blocked_by_policy')
      let entry: string | undefined
      let directBinding: readonly [string, string] | undefined
      let exe: string | undefined
      let args = [...d.args]
      let extraFiles: string[] = []
      let initializationOptions: unknown =
        d.custom?.initializationOptions ??
        (d.id === 'rust' ? d.settings?.['rust-analyzer'] : d.id === 'go' ? d.settings?.gopls : {})
      let serverSettings = d.settings ?? {}
      let bundled: Awaited<ReturnType<typeof resolveBundledResources>> | undefined
      let nodeHash: string | undefined
      let nodeApproval: string | undefined
      const node = async () =>
        nodePin ? canonical(nodePin, scope.blockedRoots) : this.find('node', scope)
      let languagePackage: Awaited<ReturnType<typeof packageInfo>>
      if (builtin) {
        let runtime: string | undefined
        let compatible = false
        if (nodePin) runtime = await node()
        else if (classic) {
          let first: string | undefined
          const scanSignal = AbortSignal.any([signal, AbortSignal.timeout(4500)])
          const scan = this.find(
            'node',
            scope,
            undefined,
            async (candidate) => {
              if (
                !permitted(candidate) ||
                script.test(candidate) ||
                (windows && !/\.exe$/iu.test(candidate))
              )
                return false
              first ??= candidate
              return (await this.nodeMajor(candidate, scanSignal)) >= 18
            },
            scanSignal,
          )
          runtime = await until(scan, scanSignal).catch((error) => {
            signal.throwIfAborted()
            if (!scanSignal.aborted) throw error
            return undefined
          })
          compatible = !!runtime
          runtime ??= first
        }
        if (runtime) {
          if (!permitted(runtime)) return fail('blocked_by_policy')
          if (script.test(runtime) || (windows && !/\.exe$/iu.test(runtime)))
            return fail('invalid_executable')
          await access(runtime, constants.X_OK)
          status.nodeExecutablePath = runtime
          nodeHash = await this.fileDigest(runtime, signal)
          // Never execute a changed or unapproved pin, even for a version probe.
          if (nodePin) {
            nodeApproval = approvalHash([runtime], [nodeHash])
            if (!approve && approval !== nodeApproval) return fail('approval_invalidated')
          }
        }
        if (nodePin && runtime) compatible = (await this.nodeMajor(runtime, signal)) >= 18
        if (!compatible && (classic || nodePin)) {
          status.compatibilityIssue = runtime ? 'node_incompatible' : 'node_missing'
          if (nodePin) return fail('incompatible_version')
        }
        const legacy =
          classic && compatible
            ? await resolveBundledResources('ts-legacy').catch((error) => {
                if (error instanceof MissingDevelopmentDependency) return undefined
                throw error
              })
            : undefined
        if (legacy && runtime) {
          bundled = legacy
          status.engineKind = 'ts-legacy'
          entry = legacy.executablePath
          exe = runtime
          args = [entry, '--stdio']
          initializationOptions = {
            disableAutomaticTypingAcquisition: true,
            maxTsServerMemory: 3072,
            plugins: [],
            tsserver: { path: legacy.tsserverPath, useSyntaxServer: 'never' },
            preferences: { includePackageJsonAutoImports: 'off' },
          }
          serverSettings = {
            typescript: {
              tsserver: { maxTsServerMemory: 3072, pluginPaths: [] },
              disableAutomaticTypeAcquisition: true,
            },
            javascript: { disableAutomaticTypeAcquisition: true },
          }
        } else {
          bundled = await resolveBundledResources('tsc')
          status.engineKind = 'tsgo'
          entry = exe = bundled.executablePath
        }
      } else if (d.id === 'java') {
        if (nodePin) return fail('invalid_executable')
        const java = await discoverJava(pin, this.directories(scope), permitted, signal)
        if (!java) return fail(pin ? 'invalid_executable' : 'missing')
        status.executablePath = java.jar
        if (java.issue) {
          status.compatibilityIssue = java.issue
          if (approval && !approve) return fail('approval_invalidated')
          return fail(java.issue === 'jdk_missing' ? 'missing' : 'incompatible_version')
        }
        entry = java.jar
        exe = java.exe
        args = java.args
        extraFiles = java.files
      } else if (d.id === 'python') {
        const provider = await this.python(scope, pin, await node(), nodePin, d.args)
        if (!provider) return fail(pin || nodePin ? 'invalid_executable' : 'missing')
        ;({ entry, exe, args, files: extraFiles } = provider)
      } else {
        const runtime = d.node ? await node() : undefined
        if (runtime) {
          if (!permitted(runtime)) return fail('blocked_by_policy')
          status.nodeExecutablePath = runtime
        }
        let incompatibleVue = false
        const valid = async (file: string) => {
          const ng = d.id === 'angular'
          const pkg = await packageInfo(
            file,
            ng ? '@angular/language-server' : '@vue/language-server',
          )
          if (!pkg) return false
          const version = major(pkg.version)
          if (!ng && version !== 2) {
            incompatibleVue = true
            return false
          }
          if (!(version >= 1)) return false
          if (pkg.main) {
            const main = resolve(pkg.dir, pkg.main)
            if (!isPathInsideRoot(main, pkg.dir) || !permitted(main) || !(await regular(main)))
              return false
          }
          languagePackage = pkg
          return true
        }
        entry = pin
          ? await canonical(pin, scope.blockedRoots)
          : await this.find(d.command, scope, runtime, d.node ? valid : undefined)
        if (pin && entry && d.node && !(await valid(entry)))
          return fail(approval ? 'approval_invalidated' : 'incompatible_version')
        if (!entry) return fail(incompatibleVue && !approval ? 'incompatible_version' : 'missing')
        // An explicit Node command must not bypass entrypoint approval via args[0].
        const directNode =
          d.custom && /^node(?:\.exe)?$/iu.test(basename(entry)) ? entry : undefined
        if (directNode) {
          if (!d.args[0] || nodePin) return fail('invalid_executable')
          entry = await canonical(d.args[0], scope.blockedRoots)
          directBinding = [d.args[0], entry]
        }
        const scriptEntry = !!directNode || d.node || script.test(entry) || !!(d.custom && nodePin)
        if ((!scriptEntry && nodePin) || (scriptEntry && !d.node && !d.custom))
          return fail('invalid_executable')
        exe = scriptEntry ? (directNode ?? (d.node ? runtime : await node())) : entry
        if (scriptEntry) args = [entry, ...d.args.slice(directNode ? 1 : 0)]
        if (d.id === 'typescript') status.engineKind = 'tsgo'
      }
      if (!entry || (!builtin && !permitted(entry))) return fail('blocked_by_policy')
      status.executablePath = entry
      if (!exe) return fail('missing')
      if (!builtin && (!permitted(exe) || extraFiles.some((file) => !permitted(file))))
        return fail('blocked_by_policy')
      if ((windows && !/\.exe$/iu.test(exe)) || script.test(exe)) return fail('invalid_executable')
      await access(exe, constants.X_OK)
      if (entry !== exe && d.id !== 'java') status.nodeExecutablePath = exe
      if (!approve && d.id === 'angular' && !(await angularWorkspace(scope)))
        return fail('dependencies_missing')
      if (!approve && d.trust && !trusted) return fail('untrusted_workspace')
      if (!approve && d.trust && !approval) return fail('approval_invalidated')
      const files = new Set([exe, entry, ...extraFiles])
      if (d.id === 'angular' || d.id === 'vue') {
        const ng = d.id === 'angular'
        const pkg = languagePackage
        if (!pkg) return fail(approval ? 'approval_invalidated' : 'incompatible_version')
        files.add(join(pkg.dir, 'package.json'))
        const candidates = await Promise.all(
          [
            join(pkg.dir, 'index.js'),
            join(pkg.dir, 'lib/index.js'),
            join(pkg.dir, 'dist/index.js'),
          ].map(async (candidate) =>
            (await regular(candidate)) ? canonical(candidate, scope.blockedRoots) : undefined,
          ),
        )
        for (const candidate of candidates) if (candidate) files.add(candidate)
        if (pkg.main) files.add(resolve(pkg.dir, pkg.main))
        if (!approve) {
          const ts = await dependency(scope, 'typescript/lib/tsserverlibrary.js')
          if (!ts) return fail('dependencies_missing')
          if (ng) {
            const core = await dependency(scope, '@angular/core/package.json')
            if (!core) return fail('dependencies_missing')
            const version = (await metadata(core.path))?.version
            const sdk = await metadata(join(dirname(ts.path), '../package.json'))
            if (!(major(version) >= 15) || (sdk && !(major(sdk.version) >= 5)))
              return fail('incompatible_version')
            const service = await dependency(scope, '@angular/language-service/package.json')
            const tsProbes = probeLocations(ts.logicalRoot, scope.cwd, pkg.dir)
            const ngProbes = probeLocations(service?.logicalRoot, pkg.dir)
            if (!tsProbes || !ngProbes) return fail('dependencies_missing')
            args.push('--tsProbeLocations', tsProbes, '--ngProbeLocations', ngProbes)
          } else
            initializationOptions = {
              vue: { hybridMode: false },
              typescript: { tsdk: dirname(ts.path) },
            }
        }
      }
      const keys = bundled ? (bundled.tsserverPath ? [exe] : []) : [...files]
      const hashes =
        bundled?.tsserverPath && nodeHash
          ? [nodeHash]
          : await Promise.all(keys.map((file) => this.fileDigest(file, signal)))
      const fingerprint = nodeApproval ?? approvalHash(keys, hashes)
      if (
        !approve &&
        !builtin &&
        (approval ? approval !== fingerprint : !!pin || !!nodePin || !!d.custom)
      )
        return fail('approval_invalidated')
      const bindings = await Promise.all(
        [pin, nodePin]
          .filter((p): p is string => !!p)
          .map(async (p) => [p, await realpath(p)] as const),
      )
      if (directBinding) bindings.push(directBinding)
      const verify = async (stop: AbortSignal, cached = false) => {
        stop.throwIfAborted()
        await access(exe, constants.X_OK)
        await Promise.all(
          bindings.map(async ([path, original]) => {
            if (!permitted(path) || !permitted(original) || (await realpath(path)) !== original)
              throw new Error('Server approval invalidated')
          }),
        )
        // Repeat after a possible LRU shutdown, immediately before spawning.
        if (bundled && !cached) {
          const fresh = await resolveBundledResources(
            bundled.tsserverPath ? 'ts-legacy' : 'tsc',
            true,
          )
          if (
            fresh.executablePath !== entry ||
            fresh.preloadPath !== bundled.preloadPath ||
            fresh.tsserverPath !== bundled.tsserverPath ||
            fresh.sha256 !== bundled.sha256
          )
            throw new Error('Bundled resources changed')
        }
        await Promise.all(
          keys.map(async (file, i) => {
            if (!permitted(file) || (await this.fileDigest(file, stop)) !== hashes[i])
              throw new Error('Server approval invalidated')
          }),
        )
      }
      const privateValues = new Set<string>()
      function collect(item: unknown) {
        if (typeof item === 'string' && item.length >= 4) privateValues.add(item)
        else if (item && typeof item === 'object') Object.values(item).forEach(collect)
      }
      collect(pin)
      collect(nodePin)
      for (const arg of d.custom?.args ?? []) {
        collect(arg)
        if (arg.includes('=')) collect(arg.slice(arg.indexOf('=') + 1))
      }
      collect(d.custom?.initializationOptions)
      status.availability = builtin ? 'builtin' : 'available'
      const searchPath = this.directories(scope).join(delimiter)
      const runtimeFingerprint = sha(
        JSON.stringify([
          fingerprint,
          bundled?.sha256,
          status.engineKind,
          exe,
          args,
          searchPath,
          initializationOptions,
          serverSettings,
        ]),
      )
      return {
        status,
        launch: {
          serverId: d.id,
          executablePath: exe,
          args,
          fingerprint,
          runtimeFingerprint,
          ...(bundled?.preloadPath ? { preloadPath: bundled.preloadPath } : {}),
          engineKind: status.engineKind,
          ...(d.id === 'java' ? { useInstanceTempDirs: 'jdtls' } : {}),
          privateValues,
          verify,
          searchPath,
          initializationOptions,
          settings: serverSettings,
          declarations: bundled?.declarations ?? new Map(),
          toolchainRoots: await toolchainRoots(d.id, exe, scope),
        },
      }
    } catch {
      signal.throwIfAborted()
      return fail('invalid_executable')
    }
  }
}
