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

export type TsConfigCompatibility = 'legacy' | 'modern' | 'indeterminate'

export async function analyzeTsConfigCompatibility(
  scope: Pick<WorkspaceScope, 'cwd' | 'repoRoot'>,
  signal?: AbortSignal,
  dependencies?: Set<string>,
  hintRelativePath?: string,
): Promise<TsConfigCompatibility> {
  type Options = { baseUrl?: unknown; moduleResolution?: unknown }
  type Resolution = { options: Options; complete: boolean }
  const resolved = new Map<string, Resolution | undefined>()
  let incomplete = false
  const referenceQueue: Array<{ file: string; depth: number; paths: unknown[] }> = []
  const projects = new Set<string>()
  let remaining = 32
  let budgetExhausted = false
  const checked = new Map<string, string | undefined>()
  const inside = (path: string) => safePath(path) && isPathInsideRoot(path, scope.repoRoot)
  async function candidate(path: string) {
    signal?.throwIfAborted()
    if (checked.has(path)) return checked.get(path)
    // Bound failed probes separately from the shared content budget.
    if (!inside(path)) return undefined
    if (!remaining || checked.size >= 1024) {
      budgetExhausted = true
      return undefined
    }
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
    if (!remaining) {
      budgetExhausted = true
      return undefined
    }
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
    for (let root = dir; inside(root) && !budgetExhausted; root = dirname(root)) {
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
  async function resolveLink(file: string, path: unknown, reference: boolean) {
    if (!relativeConfig(path)) return undefined
    const spec = path.replaceAll('\\', '/')
    if (!reference && !spec.startsWith('.')) return packageConfig(dirname(file), spec)
    const target = resolve(dirname(file), spec)
    if (!inside(target)) return undefined
    if (target.endsWith('.json')) return candidate(target)
    const directory = join(target, 'tsconfig.json')
    return reference
      ? ((await candidate(directory)) ?? candidate(target + '.json'))
      : ((await candidate(target + '.json')) ?? candidate(directory))
  }

  // Resolve inheritance independently. Only actual projects enqueue references.
  async function optionsFor(file: string, depth: number): Promise<Resolution | undefined> {
    signal?.throwIfAborted()
    if (resolved.has(file)) return resolved.get(file)
    resolved.set(file, undefined)
    const config = await read(file)
    if (!config || typeof config !== 'object') return undefined
    const options: Options = {}
    const bases = Array.isArray(config.extends) ? config.extends : [config.extends]
    let basesComplete = depth < 6 || !bases.some(relativeConfig)
    if (depth < 6) {
      for (const base of bases) {
        // oxlint-disable-next-line no-await-in-loop -- Later bases override earlier ones.
        const name = await resolveLink(file, base, false)
        // oxlint-disable-next-line no-await-in-loop -- Resolve the whole base before the child.
        const parent = name && (await optionsFor(name, depth + 1))
        if (parent) {
          Object.assign(options, parent.options)
          if (!parent.complete) basesComplete = false
        }
        if (budgetExhausted) {
          basesComplete = false
          break
        }
      }
    }
    if (!basesComplete) incomplete = true
    for (const key of ['baseUrl', 'moduleResolution'] as const) {
      if (Object.hasOwn(config.compilerOptions ?? {}, key))
        options[key] = config.compilerOptions[key]
      else if (!basesComplete) delete options[key]
    }
    const result = { options, complete: basesComplete }
    if (basesComplete || !budgetExhausted) resolved.set(file, result)
    else resolved.delete(file)
    return result
  }
  async function visitProject(file: string | undefined, depth = 0) {
    if (!file || projects.has(file)) return false
    projects.add(file)
    const options = (await optionsFor(file, depth))?.options
    if (!options) return false
    if (
      typeof options.baseUrl === 'string' ||
      (typeof options.moduleResolution === 'string' &&
        /^(?:node|node10|classic)$/iu.test(options.moduleResolution))
    )
      return true
    const paths = parsed.get(file)?.references
    if (Array.isArray(paths) && paths.length) {
      if (depth < 6) referenceQueue.push({ file, depth, paths })
      else incomplete = true
    }
    return false
  }
  async function scanEntries(dir: string, names: string[]) {
    for (const name of names) {
      // oxlint-disable-next-line no-await-in-loop -- Prioritize nearby entries within the read budget.
      if (await visitProject(await candidate(join(dir, name)))) return true
    }
    return false
  }
  if (hintRelativePath) {
    for (
      let dir = dirname(resolve(scope.cwd, hintRelativePath));
      isPathInsideRoot(dir, scope.cwd);
      dir = dirname(dir)
    ) {
      // oxlint-disable-next-line no-await-in-loop -- Walk outward from the active document.
      if (await scanEntries(dir, ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json']))
        return 'legacy'
      if (dir === scope.cwd || dirname(dir) === dir || budgetExhausted) break
    }
  }
  for (let dir = scope.cwd; inside(dir); dir = dirname(dir)) {
    if (
      // oxlint-disable-next-line no-await-in-loop -- Scan roots before draining solution references.
      await scanEntries(dir, [
        'tsconfig.json',
        'jsconfig.json',
        'tsconfig.app.json',
        'src/tsconfig.app.json',
      ])
    )
      return 'legacy'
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
        // oxlint-disable-next-line no-await-in-loop -- Angular targets are independent projects.
        if (await visitProject(await candidate(entry))) return 'legacy'
        if (budgetExhausted) break
      }
    }
    if (dir === scope.repoRoot || dirname(dir) === dir || budgetExhausted) break
  }
  for (const { file, depth, paths } of referenceQueue) {
    for (const ref of paths) {
      if (budgetExhausted) return 'indeterminate'
      if (!ref || typeof ref !== 'object' || !('path' in ref)) continue
      // oxlint-disable-next-line no-await-in-loop -- Breadth-first, sharing the root read budget.
      if (await visitProject(await resolveLink(file, ref.path, true), depth + 1)) return 'legacy'
    }
  }
  return budgetExhausted || incomplete ? 'indeterminate' : 'modern'
}

export async function usesLegacyTsConfig(
  scope: Pick<WorkspaceScope, 'cwd' | 'repoRoot'>,
  signal?: AbortSignal,
  dependencies?: Set<string>,
  hintRelativePath?: string,
): Promise<boolean> {
  return (
    (await analyzeTsConfigCompatibility(scope, signal, dependencies, hintRelativePath)) === 'legacy'
  )
}
