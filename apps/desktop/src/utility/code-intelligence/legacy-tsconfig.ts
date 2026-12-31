import { lstat } from 'node:fs/promises'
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
    if (!remaining || depth > 6 || !isPathInsideRoot(file, scope.repoRoot) || !safePath(file))
      return undefined
    resolved.set(file, undefined) // Break cycles while the effective options are being computed.
    if (!(await lstat(file).catch(() => undefined))?.isFile()) return undefined
    remaining--
    let config
    try {
      const { content } = await verifiedRead(file, 256 * 1024)
      dependencies?.add(file)
      config = parseConfig(content)
    } catch {
      return undefined
    }
    async function follow(path: unknown, reference: boolean) {
      if (
        depth >= 6 ||
        typeof path !== 'string' ||
        !path ||
        path.length > 4096 ||
        isAbsolute(path) ||
        /^[\\/]|:/u.test(path)
      )
        return
      const target = resolve(dirname(file), path.replaceAll('\\', '/'))
      if (!isPathInsideRoot(target, scope.repoRoot)) return
      const names = target.endsWith('.json')
        ? [target]
        : reference
          ? [join(target, 'tsconfig.json'), target + '.json']
          : [target + '.json', join(target, 'tsconfig.json')]
      for (const name of names) {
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
      const file = join(dir, name)
      // oxlint-disable-next-line no-await-in-loop -- Prefer nearby projects within the read budget.
      const options = await visit(file)
      if (options) projects.set(file, options)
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
