import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import type {
  CodeIntelligenceSettings,
  CodeServerAvailability,
  CodeServerStatus,
} from '@pact/contracts'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { Descriptor } from './server-descriptors'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import { resolveBundledResources } from './bundled-resources'
import { safePath, verifiedBytes, verifiedRead, type WorkspaceScope } from './workspace-scope'

const windows = process.platform === 'win32'
const script = /\.[cm]?js$/iu
const blocked = /(?:\.(?:cmd|bat|ps1)$|(?:^|[/\\])node_modules[/\\]\.bin(?:[/\\]|$))/iu
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
type Context = Pick<WorkspaceScope, 'cwd' | 'repoRoot' | 'blockedRoots' | 'projectId'>
export interface Launch {
  serverId: string
  executablePath: string
  args: string[]
  searchPath: string
  verify(signal: AbortSignal): Promise<void>
  privateValues: ReadonlySet<string>
  fingerprint: string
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
  return (
    (await regular(join(scope.cwd, 'angular.json'))) ||
    !!(await metadata(join(scope.cwd, 'package.json')))?.angular
  )
}

function allowed(file: string, roots: readonly string[]) {
  return (
    safePath(file) &&
    resolve(file) === file &&
    !blocked.test(file) &&
    !roots.some((root) => isPathInsideRoot(file, root))
  )
}
async function canonical(file: string, roots: readonly string[]) {
  if (!allowed(file, roots)) throw new Error('Blocked executable')
  const path = await realpath(file)
  if (!allowed(path, roots) || !(await regular(path))) throw new Error('Blocked executable')
  return path
}
async function fileDigest(file: string, signal: AbortSignal) {
  const h = createHash('sha256')
  signal.throwIfAborted()
  await verifiedBytes(file, 256 * 1024 * 1024, undefined, (chunk) => {
    signal.throwIfAborted()
    h.update(chunk)
  })
  return h.digest('hex')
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
      return path
    if (root === scope.repoRoot) break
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

export class ServerDiscovery {
  private refreshedPath: string | undefined
  constructor(
    private readonly runtime: RuntimePreparation,
    private readonly managed: (file: string) => boolean = () => false,
  ) {}
  async refresh(signal: AbortSignal) {
    if (!windows) {
      await this.runtime.prepareEnvironment(signal, Date.now() + 3500, { refreshShellPath: true })
      return
    }
    const system = process.env.SystemRoot
    if (!system || !isAbsolute(system)) throw new Error('Windows directory unavailable')
    const paths = await Promise.all(
      [
        'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
        'HKCU\\Environment',
      ].map(async (key) => {
        const { stdout } = await promisify(execFile)(
          join(system, 'System32', 'reg.exe'),
          ['query', key, '/v', 'Path'],
          { signal, shell: false, windowsHide: true, timeout: 2000, maxBuffer: 65536 },
        ).catch(() => ({ stdout: '' }))
        return (/REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/iu.exec(stdout)?.[1] ?? '').replace(
          /%([^%]+)%/gu,
          (_, name: string) => process.env[name] ?? '',
        )
      }),
    )
    signal.throwIfAborted()
    if (paths.some(Boolean)) this.refreshedPath = paths.join(';')
  }
  private directories(scope: Context) {
    return (this.refreshedPath ?? process.env.PATH ?? '')
      .split(delimiter)
      .filter(isAbsolute)
      .map((dir) => resolve(dir))
      .filter((dir) => allowed(dir, scope.blockedRoots))
      .slice(0, 128)
  }
  private async find(command: string, scope: Context, node = false) {
    const names = windows
      ? node
        ? [command + '.js', command + '.cjs', command + '.mjs']
        : [command + '.exe']
      : [command]
    if (windows && node)
      names.push(
        command === 'ngserver'
          ? 'node_modules/@angular/language-server/bin/ngserver'
          : 'node_modules/@vue/language-server/bin/vue-language-server.js',
      )
    const dirs = this.directories(scope)
    for (const dir of dirs) {
      for (const name of names) {
        const file = join(dir, name)
        if (!allowed(file, scope.blockedRoots)) continue
        // oxlint-disable-next-line no-await-in-loop -- Preserve PATH precedence without probing later entries.
        const path = await canonical(file, scope.blockedRoots).catch(() => undefined)
        if (path && !this.managed(path)) return path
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
    const fail = (availability: CodeServerAvailability): Discovery => ({
      status: { ...status, availability },
    })
    const pin = project?.executablePath ?? base?.executablePath
    const nodePin = project?.nodeExecutablePath ?? base?.nodeExecutablePath
    const approval =
      project?.executablePath || project?.nodeExecutablePath
        ? project.approvedSha256Fingerprint
        : (base?.approvedSha256Fingerprint ?? project?.approvedSha256Fingerprint)
    if (!approve && (project?.enabled ?? base?.enabled) === false) return fail('disabled')
    try {
      signal.throwIfAborted()
      if (!approve && d.id === 'angular' && !(await angularWorkspace(scope)))
        return fail('dependencies_missing')
      if (!approve && d.trust && !trusted) return fail('untrusted_workspace')
      if (
        (pin && (!allowed(pin, scope.blockedRoots) || this.managed(pin))) ||
        (nodePin && (!allowed(nodePin, scope.blockedRoots) || this.managed(nodePin)))
      )
        return fail('blocked_by_policy')
      const builtin = d.id === 'typescript' && !pin
      if (!approve && d.trust && trusted && !approval && !builtin)
        return fail('approval_invalidated')
      const bundled = builtin ? await resolveBundledResources('tsc') : undefined
      let entry =
        bundled?.executablePath ??
        (pin
          ? await canonical(pin, scope.blockedRoots)
          : await this.find(d.command, scope, !!d.node))
      if (!entry) return fail(approval ? 'approval_invalidated' : 'missing')
      // An explicit Node command must not bypass entrypoint approval via args[0].
      const directNode = d.custom && /^node(?:\.exe)?$/iu.test(basename(entry)) ? entry : undefined
      if (directNode) {
        if (!d.args[0] || nodePin) return fail('invalid_executable')
        entry = await canonical(d.args[0], scope.blockedRoots)
      }
      const node = !!directNode || d.node || script.test(entry) || !!(d.custom && nodePin)
      if ((!node && nodePin) || (node && !d.node && !d.custom)) return fail('invalid_executable')
      const exe =
        directNode ??
        (node
          ? nodePin
            ? await canonical(nodePin, scope.blockedRoots)
            : await this.find('node', scope)
          : entry)
      if (!exe) return fail(approval ? 'approval_invalidated' : 'missing')
      if (!builtin && (this.managed(exe) || this.managed(entry))) return fail('blocked_by_policy')
      if ((windows && !/\.exe$/iu.test(exe)) || script.test(exe)) return fail('invalid_executable')
      await access(exe, constants.X_OK)
      status.executablePath = entry
      if (node) status.nodeExecutablePath = exe
      let initializationOptions: unknown =
        d.custom?.initializationOptions ??
        (d.id === 'rust' ? d.settings?.['rust-analyzer'] : d.id === 'go' ? d.settings?.gopls : {})
      const args = node ? [entry, ...d.args.slice(directNode ? 1 : 0)] : [...d.args]
      const files = new Set([exe, entry])
      if (d.id === 'angular' || d.id === 'vue') {
        const ng = d.id === 'angular'
        const pkg = await packageInfo(
          entry,
          ng ? '@angular/language-server' : '@vue/language-server',
        )
        if (!pkg || (!ng && !/^2\.\d+\.\d+(?:$|-)/u.test(pkg.version)))
          return fail('incompatible_version')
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
        if (!approve) {
          const ts = await dependency(scope, 'typescript/lib/tsserverlibrary.js')
          if (!ts) return fail('dependencies_missing')
          if (ng) {
            const core = await dependency(scope, '@angular/core/package.json')
            const version = core && (await metadata(core))?.version
            if (!version) return fail('dependencies_missing')
            if (!/^\d+\./u.test(version) || pkg.version.split('.')[0] !== version.split('.')[0])
              return fail('incompatible_version')
            args.push('--tsProbeLocations', scope.cwd, '--ngProbeLocations', pkg.dir)
          } else
            initializationOptions = {
              vue: { hybridMode: false },
              typescript: { tsdk: dirname(ts) },
            }
        }
      }
      const keys = [...files]
      const hashes = bundled
        ? [bundled.sha256]
        : await Promise.all(keys.map((file) => fileDigest(file, signal)))
      const verify = async (stop: AbortSignal) => {
        // Repeat after a possible LRU shutdown, immediately before spawning.
        await Promise.all(
          keys.map(async (file, i) => {
            if ((await realpath(file)) !== file || (await fileDigest(file, stop)) !== hashes[i])
              throw new Error('Server approval invalidated')
          }),
        )
      }
      const fingerprint = sha(
        JSON.stringify([
          d.id,
          [...files],
          hashes,
          d.args,
          d.custom?.initializationOptions ?? null,
          d.settings ?? null,
        ]),
      )
      if (!approve && (approval ? approval !== fingerprint : !!pin || !!nodePin || !!d.custom))
        return fail('approval_invalidated')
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
      return {
        status,
        launch: {
          serverId: d.id,
          executablePath: exe,
          args,
          fingerprint,
          privateValues,
          verify,
          searchPath: this.directories(scope).join(delimiter),
          initializationOptions,
          settings: d.settings ?? {},
          declarations: bundled?.declarations ?? new Map(),
          toolchainRoots: await toolchainRoots(d.id, exe, scope),
        },
      }
    } catch {
      signal.throwIfAborted()
      return fail(approval ? 'approval_invalidated' : 'invalid_executable')
    }
  }
}
