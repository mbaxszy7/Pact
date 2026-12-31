import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import { safePath, verifiedRead, type WorkspaceScope } from './workspace-scope'

// Preserve strings verbatim, including comment delimiters and commas in paths.
function parseConfig(text: string) {
  const tokens = /"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu
  const json = text.replace(tokens, (token) => (token.startsWith('/') ? ' ' : token))
  return JSON.parse(
    json.replace(/"(?:[^"\\]|\\.)*"|,\s*(?=[}\]])/gu, (token) =>
      token.startsWith(',') ? '' : token,
    ),
  )
}

function relativeConfig(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 4096 &&
    !isAbsolute(path) &&
    !/^[\\/]|:/u.test(path)
  )
}

export async function usesLegacyTsConfig(
  scope: Pick<WorkspaceScope, 'cwd' | 'repoRoot'>,
  signal?: AbortSignal,
  dependencies?: Set<string>,
) {
  type Options = { baseUrl?: unknown; moduleResolution?: unknown }
  const resolved = new Map<string, Options | undefined>()
  const pendingReferences = new Map<string, unknown[]>()
  const projects = new Map<string, Options>()
  const inherited = new Set<string>()
  const referenced = new Set<string>()
  let remaining = 12
  const checked = new Map<string, string | undefined>()
  const inside = (path: string) => safePath(path) && isPathInsideRoot(path, scope.repoRoot)
  async function candidate(path: string) {
    signal?.throwIfAborted()
    if (checked.has(path)) return checked.get(path)
    // Bound failed probes separately from the shared content budget.
    if (!remaining || checked.size >= 1024 || !inside(path)) return undefined
    const file = await realpath(path).catch(() => undefined)
    const result =
      file && inside(file) && (await lstat(file).catch(() => undefined))?.isFile()
        ? file
        : undefined
    checked.set(path, result)
    return result
  }
  const parsed = new Map<string, ReturnType<typeof parseConfig>>()
  async function read(file: string) {
    if (parsed.has(file)) return parsed.get(file)
    if (!remaining) return undefined
    remaining--
    parsed.set(file, undefined)
    try {
      const { content } = await verifiedRead(file, 256 * 1024)
      dependencies?.add(file)
      const config = parseConfig(content)
      parsed.set(file, config)
      return config
    } catch {
      return undefined
    }
  }
  async function packageConfig(dir: string, spec: string) {
    if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/u.test(spec)) return undefined
    const packageName = spec
      .split('/')
      .slice(0, spec.startsWith('@') ? 2 : 1)
      .join('/')
    for (let root = dir; remaining && inside(root); root = dirname(root)) {
      const target = join(root, 'node_modules', spec)
      // oxlint-disable-next-line no-await-in-loop -- Resolve the nearest installation first.
      const direct = (await candidate(target)) ?? (await candidate(target + '.json'))
      if (direct) return direct
      if (spec === packageName) {
        // oxlint-disable-next-line no-await-in-loop -- Resolve static metadata only for a bare package.
        const manifest = await candidate(join(target, 'package.json'))
        // oxlint-disable-next-line no-await-in-loop -- Count the package metadata against the same read budget.
        const entry = manifest && (await read(manifest))?.tsconfig
        if (relativeConfig(entry)) {
          const path = resolve(target, entry.replaceAll('\\', '/'))
          if (isPathInsideRoot(path, target)) {
            // oxlint-disable-next-line no-await-in-loop -- Prefer an explicit package config.
            const config = (await candidate(path)) ?? (await candidate(path + '.json'))
            if (config) return config
          }
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- Try the package default before ascending.
      const fallback = await candidate(join(target, 'tsconfig.json'))
      if (fallback) return fallback
      if (root === scope.repoRoot || dirname(root) === root) break
    }
    return undefined
  }
  async function visit(
    file: string,
    depth = 0,
    expandReferences = true,
  ): Promise<Options | undefined> {
    signal?.throwIfAborted()
    const options: Options = {}
    if (resolved.has(file)) {
      if (expandReferences) await expand()
      return resolved.get(file)
    }
    if (!remaining || depth > 6) return undefined
    resolved.set(file, undefined) // Break cycles while computing inherited options.
    const config = await read(file)
    if (!config || typeof config !== 'object') return undefined
    async function follow(path: unknown, reference: boolean) {
      if (depth >= 6 || !relativeConfig(path)) return
      const spec = path.replaceAll('\\', '/')
      const fromPackage = !reference && !spec.startsWith('.')
      const target = fromPackage
        ? await packageConfig(dirname(file), spec)
        : resolve(dirname(file), spec)
      if (!target || !inside(target)) return
      const names =
        fromPackage || target.endsWith('.json')
          ? [target]
          : reference
            ? [join(target, 'tsconfig.json'), target + '.json']
            : [target + '.json', join(target, 'tsconfig.json')]
      for (const nameCandidate of names) {
        // oxlint-disable-next-line no-await-in-loop -- Check both logical and canonical containment.
        const name = await candidate(nameCandidate)
        if (!name) continue
        // oxlint-disable-next-line no-await-in-loop -- Stop at the first resolvable relative config.
        const result = await visit(name, depth + 1, reference)
        if (!result) continue
        if (reference) {
          referenced.add(name)
          projects.set(name, result)
        } else {
          inherited.add(name)
          Object.assign(options, result)
        }
        break
      }
    }
    const bases = Array.isArray(config?.extends) ? config.extends : [config?.extends]
    for (const base of bases.slice(0, 12)) {
      // oxlint-disable-next-line no-await-in-loop -- Later bases override earlier ones.
      await follow(base, false)
    }
    for (const key of ['baseUrl', 'moduleResolution'] as const)
      if (Object.hasOwn(config?.compilerOptions ?? {}, key))
        options[key] = config.compilerOptions[key]
    resolved.set(file, options)
    // A base can later be visited as a project. Expand its references only in that role.
    if (Array.isArray(config?.references))
      pendingReferences.set(
        file,
        config.references.slice(0, 12).map((ref: { path?: unknown } | null) => ref?.path),
      )
    if (expandReferences) await expand()
    return options

    async function expand() {
      const paths = pendingReferences.get(file)
      if (!paths || depth >= 6) return
      pendingReferences.delete(file)
      for (const path of paths) {
        // oxlint-disable-next-line no-await-in-loop -- Share the same read budget across independent projects.
        await follow(path, true)
      }
    }
  }
  for (
    let dir = scope.cwd;
    remaining && isPathInsideRoot(dir, scope.repoRoot);
    dir = dirname(dir)
  ) {
    for (const name of [
      'tsconfig.json',
      'jsconfig.json',
      'tsconfig.app.json',
      'src/tsconfig.app.json',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Probe each project entry in priority order.
      const file = await candidate(join(dir, name))
      if (!file) continue
      // oxlint-disable-next-line no-await-in-loop -- Prefer nearby projects within the read budget.
      const options = await visit(file)
      if (options) projects.set(file, options)
    }
    // oxlint-disable-next-line no-await-in-loop -- Angular config paths are relative to this workspace.
    const angular = await candidate(join(dir, 'angular.json'))
    if (angular) {
      // oxlint-disable-next-line no-await-in-loop -- Count angular.json against the shared budget.
      const config = await read(angular)
      const entries = new Set<string>()
      for (const project of Object.values(config?.projects ?? {})) {
        if (!project || typeof project !== 'object') continue
        for (const targets of [
          'architect' in project && project.architect,
          'targets' in project && project.targets,
        ]) {
          if (!targets || typeof targets !== 'object') continue
          for (const target of Object.values(targets)) {
            const path = target?.options?.tsConfig
            if (relativeConfig(path)) entries.add(resolve(dir, path.replaceAll('\\', '/')))
          }
        }
      }
      for (const entry of entries) {
        if (!remaining) break
        // oxlint-disable-next-line no-await-in-loop -- Reuse already visited projects and their effective options.
        const file = await candidate(entry)
        if (!file) continue
        // oxlint-disable-next-line no-await-in-loop -- An explicit Angular target is an independent project.
        const options = await visit(file)
        if (options) {
          referenced.add(file)
          projects.set(file, options)
        }
      }
    }
    if (dir === scope.repoRoot || dirname(dir) === dir) break
  }
  for (const [file, options] of projects) {
    if (inherited.has(file) && !referenced.has(file)) continue
    if (
      typeof options.baseUrl === 'string' ||
      (typeof options.moduleResolution === 'string' &&
        /^(?:node|node10|classic)$/iu.test(options.moduleResolution))
    )
      return true
  }
  return false
}
