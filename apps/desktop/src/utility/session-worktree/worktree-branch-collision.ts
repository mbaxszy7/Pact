import type { SessionWorktreeRecord, SessionWorktreeRepository } from '@pact/persistence'

import { SESSION_WORKTREE_BRANCH_LIMIT } from '@pact/contracts'

import { workspaceGitBuffer } from '../workspace-changes/workspace-git'
import { SessionWorktreeError } from './worktree-path-inspection'

// Reserve room for the suffix and at least one character after the namespace.
function fitSlug(slug: string, tail = '') {
  const limit = 80 - tail.length
  const slash = slug.indexOf('/')
  const stem =
    slash >= limit - 1
      ? slug.slice(0, limit - 2).replace(/(?:\.lock|[.-])+$/gu, '') + slug.slice(slash, slash + 2)
      : slug.slice(0, limit)
  return stem.replace(/(?:\.lock|[./-])+$/gu, '') + tail
}

export function normalizeAgentBranchSlug(raw: string): string {
  if (/[\p{Cc}]/u.test(raw) || raw.includes('..') || raw.includes('@{'))
    throw new Error('Invalid branch slug.')
  const parts = raw
    .toLowerCase()
    .split('/')
    .map((part) =>
      part
        .replace(/[^a-z0-9._-]+/gu, '-')
        .replace(/-+/gu, '-')
        .replace(/(?:\.lock|[.-])+$/gu, '')
        .replace(/^[.-]+/gu, ''),
    )
    .filter(Boolean)
  if (!parts.length) throw new Error('A semantic branch slug is required.')
  if (parts.length === 1) parts.unshift('feat')
  return fitSlug(parts.join('/'))
}

/** Called inside the common-directory lock, through worktree add -b. */
export async function resolveAvailableBranchName(
  topLevel: string,
  record: SessionWorktreeRecord,
  repo: SessionWorktreeRepository,
  suffix: boolean,
  signal: AbortSignal,
): Promise<string> {
  const base = suffix ? normalizeAgentBranchSlug(record.branchName) : record.branchName
  if (!base || base.startsWith('-')) {
    throw new SessionWorktreeError('VALIDATION', `“${base}” is not a valid Git branch name.`)
  }
  if (base.length > SESSION_WORKTREE_BRANCH_LIMIT) {
    throw new SessionWorktreeError(
      'VALIDATION',
      `Branch name exceeds the ${SESSION_WORKTREE_BRANCH_LIMIT}-character limit.`,
    )
  }
  const checkFormat = async (name: string) => {
    const result = await workspaceGitBuffer(
      ['check-ref-format', '--branch', name],
      topLevel,
      signal,
      { allowedExitCodes: [0, 1, 128], timeoutMs: 2_000 },
    )
    if (result.code !== 0)
      throw new SessionWorktreeError('VALIDATION', `“${name}” is not a valid Git branch name.`)
  }
  const occupied = async (name: string, includeDescendants: boolean) => {
    if (repo.hasLiveBranch(record.projectId, name, record.id, includeDescendants)) return true
    const ref = `refs/heads/${name}`
    // A literal for-each-ref pattern matches the exact ref and its slash-delimited descendants.
    const found = await workspaceGitBuffer(
      includeDescendants
        ? ['for-each-ref', '--count=1', '--format=1', ref]
        : ['show-ref', '--verify', '--quiet', ref],
      topLevel,
      signal,
      { allowedExitCodes: includeDescendants ? [0] : [0, 1], timeoutMs: 2000 },
    )
    return includeDescendants ? found.stdout.length > 0 : found.code === 0
  }
  await checkFormat(base)
  // Truncating for a suffix can change an ancestor. Reuse only identical prefix probes
  // while holding the common-directory lock.
  const prefixes = new Map<string, boolean>()
  const resolveParents = async (name: string) => {
    let result = name
    for (let i = result.indexOf('/'); i !== -1; i = result.indexOf('/', i + 1)) {
      const prefix = result.slice(0, i)
      // oxlint-disable-next-line no-await-in-loop -- Each prefix depends on earlier flattening.
      const blocked = prefixes.get(prefix) ?? (await occupied(prefix, false))
      prefixes.set(prefix, blocked)
      if (!blocked) continue
      if (!suffix) throw new SessionWorktreeError('CONFLICT', `A parent branch blocks “${base}”.`)
      result = prefix + '-' + result.slice(i + 1)
    }
    return result
  }
  const available = async (name: string) => {
    const candidate = await resolveParents(name)
    if (await occupied(candidate, true)) return undefined
    if (candidate !== record.branchName) {
      await checkFormat(candidate)
      repo.renameCreatingBranch(record.id, candidate)
    }
    return candidate
  }
  for (let n = 1; n <= (suffix ? 99 : 1); n++) {
    // oxlint-disable-next-line no-await-in-loop -- First free candidate under the shared Git lock.
    const candidate = await available(n === 1 ? base : fitSlug(base, `-${n}`))
    if (candidate) return candidate
  }
  throw new SessionWorktreeError(
    'CONFLICT',
    `Branch “${base}” already exists. Choose another branch name or leave it blank.`,
  )
}
