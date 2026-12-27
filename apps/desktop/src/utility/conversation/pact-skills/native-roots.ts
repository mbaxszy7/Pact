import { lstat, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

async function canonicalPath(path: string, linksLeft = 32): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    const parent = dirname(path)
    if (parent === path || !(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error
    // realpath also reports ENOENT for a symlink whose destination does not yet exist.
    const entry = await lstat(path).catch((cause: unknown) => {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined
      throw cause
    })
    if (!entry) return join(await canonicalPath(parent, linksLeft), basename(path))
    if (!entry.isSymbolicLink() || linksLeft === 0) throw error
    const destination = resolve(await realpath(parent), await readlink(path))
    return canonicalPath(destination, linksLeft - 1)
  }
}

const key = (path: string) => path.normalize('NFC').toUpperCase().toLowerCase()
const contains = (root: string, path: string) => path === root || path.startsWith(root + sep)

// Compare lexical paths as well as real ancestors, including roots which do not exist yet.
export async function overlapsNativeSkills(
  path: string,
  includeParents = true,
  cwd = process.cwd(),
) {
  const home = homedir()
  const roots = ['.agents', '.codex', '.claude', '.gemini/config'].map((dir) =>
    join(home, dir, 'skills'),
  )
  const codexHome = process.env['CODEX_HOME']
  if (codexHome !== undefined) roots.push(resolve(cwd, codexHome, 'skills'))
  for (const variable of ['CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_GEMINI_DIR']) {
    const value = process.env[variable]?.trim()
    if (value)
      roots.push(resolve(value, variable === 'ANTIGRAVITY_GEMINI_DIR' ? 'config/skills' : 'skills'))
  }
  const target = resolve(path)
  const overlaps = (candidate: string, root: string) =>
    contains(key(root), key(candidate)) || (includeParents && contains(key(candidate), key(root)))
  if (roots.some((root) => overlaps(target, root))) return true
  const canonical = await canonicalPath(target)
  for (const root of roots) {
    // oxlint-disable-next-line no-await-in-loop -- Never leave sibling reads running after an error.
    if (overlaps(canonical, await canonicalPath(root))) return true
  }
  return false
}
