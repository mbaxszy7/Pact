import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { WorkspaceIdentity } from '@pact/contracts'

import { pathsOverlap, canonicalizePathSync } from './session-workspace-root'

export function gitCheckout(cwd: string) {
  for (let root = cwd; ; root = dirname(root)) {
    const git = join(root, '.git')
    const marker = lstatSync(git, { throwIfNoEntry: false })
    if (marker) return { root, gitCommonDir: marker.isDirectory() ? git : null }
    if (root === dirname(root)) return undefined
  }
}
export function workspaceIdentity(cwd: string): WorkspaceIdentity {
  const canonicalRoot = canonicalizePathSync(cwd)
  const checkout = gitCheckout(canonicalRoot)
  const root = checkout?.root ?? canonicalRoot
  return {
    canonicalRoot,
    checkoutId: createHash('sha256')
      .update(process.platform === 'win32' ? root.replaceAll('\\', '/').toLowerCase() : root)
      .digest('hex'),
    gitCommonDir: checkout?.gitCommonDir ?? null,
  }
}
export function overlaps(a: WorkspaceIdentity, b: WorkspaceIdentity) {
  if (
    !a.canonicalRoot ||
    !b.canonicalRoot ||
    a.checkoutId === b.checkoutId ||
    pathsOverlap(a.canonicalRoot, b.canonicalRoot)
  )
    return true
  const legacy = a.checkoutId.startsWith('legacy:')
    ? a
    : b.checkoutId.startsWith('legacy:')
      ? b
      : undefined
  if (!legacy) return false
  const target = legacy === a ? b : a
  const checkout = gitCheckout(target.canonicalRoot)
  return !!checkout && pathsOverlap(legacy.canonicalRoot, checkout.root)
}

export function rootsOverlap(left: string, right: string) {
  if (pathsOverlap(left, right)) return true
  return overlaps(workspaceIdentity(left), workspaceIdentity(right))
}
