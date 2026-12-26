import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { AppError } from '@pact/contracts'
import type {
  SessionWorktreeRecord,
  SessionWorktreeRepository,
  SessionWorktreeLocation,
} from '@pact/persistence'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'

export type WorktreesRootFallbackCode =
  | 'EACCES'
  | 'EPERM'
  | 'ENOSPC'
  | 'EIO'
  | 'CONFLICT'
  | 'VALIDATION'

export class SessionWorktreeError extends Error {
  constructor(
    readonly code: AppError['code'],
    message: string,
    readonly presentation?: Pick<AppError, 'messageKey' | 'messageParams'>,
  ) {
    super(message)
    this.name = 'SessionWorktreeError'
  }
}

export interface ManagedWorktreeCheckoutState {
  readonly worktreeTopLevel: string
  readonly topLevelState: 'missing' | 'valid' | 'invalid'
  readonly dotGitState: 'missing' | 'valid' | 'invalid'
  readonly scopeState: 'missing' | 'valid' | 'invalid'
}

export function samePathForPlatform(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function slugifySegment(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  return cleaned || fallback
}

export function legacyProjectBucket(project: {
  id: string
  name?: string
  directoryPath: string
}): string {
  return `${slugifySegment(project.name || basename(project.directoryPath), 'project')}-${project.id.slice(0, 8)}`
}

function mapWorktreesRootFallbackCode(error: unknown): WorktreesRootFallbackCode {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    if (error.code === 'EACCES') return 'EACCES'
    if (error.code === 'EPERM') return 'EPERM'
    if (error.code === 'ENOSPC') return 'ENOSPC'
    if (error.code === 'EIO') return 'EIO'
  }
  return 'VALIDATION'
}

function rootsOverlap(left: string, right: string): boolean {
  return isPathInsideRoot(left, right) || isPathInsideRoot(right, left)
}

async function canonicalStoragePath(path: string): Promise<string> {
  const target = resolve(path)
  for (let current = target; ; current = dirname(current)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Resolve the first existing ancestor before creation.
      return join(await realpath(current), relative(current, target))
    } catch (error) {
      if (!isEnoent(error) || dirname(current) === current) return target
    }
  }
}

type HistoricalWorktreeHint = Pick<SessionWorktreeRecord, 'canonicalPath' | 'projectId' | 'id'>

function historicalLocation(
  record: HistoricalWorktreeHint,
  legacyRoot: string,
): SessionWorktreeLocation | undefined {
  const scope = resolve(record.canonicalPath)
  if (
    scope !== record.canonicalPath ||
    !/^[a-f0-9]{8}/iu.test(record.id) ||
    !/^[a-f0-9]{8}/iu.test(record.projectId)
  )
    return undefined
  const bucketSuffix = `-${record.projectId.slice(0, 8)}`.toLowerCase()
  const expected = `wt-${record.id.slice(0, 8)}`.toLowerCase()
  let found: SessionWorktreeLocation | undefined
  for (let top = scope; dirname(top) !== top; top = dirname(top)) {
    if (basename(top).toLowerCase() !== expected) continue
    const bucket = dirname(top)
    if (!basename(bucket).toLowerCase().endsWith(bucketSuffix)) continue
    const root = dirname(bucket)
    const legacy = samePathForPlatform(root, legacyRoot)
    if (!legacy && !/^[dp]-[a-f0-9]{8}$/iu.test(basename(root))) continue
    if (found) return undefined
    found = {
      layoutVersion: legacy ? 'legacy' : 'compact-v1',
      managedRoot: root,
      checkoutTopLevel: top,
    }
  }
  return found
}

/** A creation preference never grants ownership of an existing checkout. */
export class ManagedWorktreeRoots {
  private readonly legacyDir: string
  private readonly candidates: string[]
  private activeCreateRoot: string | undefined
  private canonicalLegacyRoot: string | undefined
  private readonly blocked = new Set<string>()
  private overflow = false
  private legacyPath: string
  private initializing: Promise<void> | undefined

  constructor(
    private readonly options: {
      readonly storageRoot: string
      readonly worktrees: SessionWorktreeRepository
      readonly worktreesRootCandidates: readonly string[]
      readonly onFallback?: ((code: WorktreesRootFallbackCode) => void) | undefined
    },
  ) {
    this.legacyDir = resolve(options.storageRoot, 'worktrees')
    this.candidates = options.worktreesRootCandidates
      .map((root) => resolve(root))
      .filter((root) => !samePathForPlatform(root, this.legacyDir))
    this.legacyPath = this.legacyDir
  }

  async initialize(): Promise<void> {
    this.initializing ??= this.loadLocations()
    await this.initializing
  }

  private cacheRoot(path: string) {
    if (this.blocked.size < 32) this.blocked.add(path)
    else this.overflow = true
  }

  private remember(
    raw: string,
    canonical: string,
    layout: SessionWorktreeLocation['layoutVersion'],
  ) {
    this.options.worktrees.registerManagedRoot(raw, canonical, layout)
    this.cacheRoot(raw)
    this.cacheRoot(canonical)
  }

  private async loadLocations() {
    const repo = this.options.worktrees
    const roots = repo.listManagedRoots()
    this.overflow = roots.length > 16
    for (const row of roots) {
      this.cacheRoot(row.rawPath)
      this.cacheRoot(row.canonicalPath)
    }
    const storage = await canonicalStoragePath(this.options.storageRoot)
    this.legacyPath = join(storage, 'worktrees')
    this.remember(this.legacyDir, this.legacyPath, 'legacy')
    let cursor = ''
    for (;;) {
      const page = repo.listUnlocatedWorktrees(cursor)
      if (!page.length) break
      const updates = []
      for (const row of page) {
        cursor = row.id
        const location = historicalLocation(row, this.legacyPath)
        if (!location) {
          // Unknown legacy rows can only deny preview, never authorize filesystem operations.
          this.remember(row.canonicalPath, row.canonicalPath, 'legacy')
          continue
        }
        const root = location.managedRoot
        if (!this.blocked.has(root) && !repo.hasManagedRoot([root])) {
          // oxlint-disable-next-line no-await-in-loop -- Only distinct historical roots need a probe.
          const canonical = await realpath(root).catch(() => root)
          this.remember(root, canonical, location.layoutVersion)
        }
        updates.push({ id: row.id, location })
      }
      repo.saveHistoricalLocations(updates)
    }
    for (const root of this.candidates) this.blocked.add(root)
  }

  blockedInternalRoots(): string[] {
    return [...this.blocked]
  }

  isManagedWorktreePath(path: string): boolean {
    for (const root of this.blocked) if (isPathInsideRoot(path, root)) return true
    if (!this.overflow) return false
    // Never infer absence from a bounded worker list. Probe the registry's primary keys.
    const parents = []
    for (let current = resolve(path); current !== dirname(current); current = dirname(current)) {
      parents.push(current)
      if (parents.length === 128) {
        if (this.options.worktrees.hasManagedRoot(parents)) return true
        parents.length = 0
      }
    }
    return parents.length > 0 && this.options.worktrees.hasManagedRoot(parents)
  }

  async resolveCreationRoot(): Promise<string> {
    await this.initialize()
    const active = this.activeCreateRoot
    if (active) {
      try {
        if ((await realpath(active)) !== active)
          throw new SessionWorktreeError(
            'PERMISSION_DENIED',
            'Managed worktrees directory was redirected.',
          )
        return active
      } catch (error) {
        if (!isEnoent(error)) throw error
        this.activeCreateRoot = undefined
        this.canonicalLegacyRoot = undefined
      }
    }
    for (const candidate of this.candidates) {
      // oxlint-disable-next-line no-await-in-loop -- Ordered preference, at most two probes.
      const canonical = await this.probeConfiguredCreateRoot(candidate)
      if (canonical) {
        this.remember(candidate, canonical, 'flat-v2')
        this.activeCreateRoot = canonical
        return canonical
      }
    }
    const legacy = await this.ensureLegacyRoot()
    this.remember(this.legacyDir, legacy, 'legacy')
    this.activeCreateRoot = legacy
    return legacy
  }

  usesFlatLayout(): boolean {
    return this.activeCreateRoot !== this.canonicalLegacyRoot
  }

  async resolveExistingLocation(
    record: SessionWorktreeRecord,
    options?: { readonly createIfMissing?: boolean | undefined },
  ): Promise<SessionWorktreeLocation> {
    await this.initialize()
    const { layoutVersion, managedRoot: root, checkoutTopLevel: top } = record
    let location: SessionWorktreeLocation | undefined
    if (layoutVersion === null && root === null && top === null) {
      location = historicalLocation(record, this.legacyPath)
    } else if (
      root &&
      top &&
      layoutVersion &&
      isAbsolute(root) &&
      root === resolve(root) &&
      dirname(root) !== root &&
      record.canonicalPath === resolve(record.canonicalPath)
    ) {
      // Recover native spelling from the canonical scope, never from the case-folded index key.
      const scope = relative(root, record.canonicalPath).split(sep)
      const candidate = join(root, ...scope.slice(0, layoutVersion === 'flat-v2' ? 1 : 2))
      if (isPathInsideRoot(record.canonicalPath, root) && samePathForPlatform(candidate, top)) {
        if (layoutVersion === 'flat-v2' && /^w[a-f0-9]{8}$/u.test(basename(candidate))) {
          location = { layoutVersion, managedRoot: root, checkoutTopLevel: candidate }
        } else {
          const historical = historicalLocation(
            { ...record, canonicalPath: candidate },
            this.legacyPath,
          )
          if (historical?.layoutVersion === layoutVersion && historical.managedRoot === root)
            location = historical
        }
      }
    }
    if (!location)
      throw new SessionWorktreeError('VALIDATION', 'Invalid managed worktree location.')
    const managedRoot = location.managedRoot
    try {
      const stat = await lstat(managedRoot)
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        !samePathForPlatform(await realpath(managedRoot), managedRoot)
      )
        throw new SessionWorktreeError(
          'PERMISSION_DENIED',
          'Managed worktrees directory is redirected or invalid.',
        )
    } catch (error) {
      if (error instanceof SessionWorktreeError) throw error
      if (!isEnoent(error))
        throw new SessionWorktreeError(
          'RUNTIME_UNAVAILABLE',
          'Managed worktrees directory is currently unavailable.',
        )
      await this.assertNearestExistingAncestorMatches(managedRoot)
      if (options?.createIfMissing) {
        await mkdir(managedRoot, { recursive: true, mode: 0o700 })
        if (!samePathForPlatform(await realpath(managedRoot), managedRoot))
          throw new SessionWorktreeError(
            'PERMISSION_DENIED',
            'Managed worktrees directory was redirected.',
          )
      }
    }
    if (await hasInvalidIntermediateSegment(managedRoot, location.checkoutTopLevel))
      throw new SessionWorktreeError('PERMISSION_DENIED', 'Managed worktree parent is redirected.')
    return location
  }

  private async assertNearestExistingAncestorMatches(targetPath: string): Promise<void> {
    let current = dirname(resolve(targetPath))
    while (true) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Bounded parent walk up to filesystem root.
        const stat = await lstat(current)
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new SessionWorktreeError(
            'PERMISSION_DENIED',
            'Managed worktrees directory is redirected or invalid.',
          )
        }
        // oxlint-disable-next-line no-await-in-loop -- Runs once on the nearest existing ancestor.
        const canonical = await realpath(current)
        if (!samePathForPlatform(canonical, current)) {
          throw new SessionWorktreeError(
            'PERMISSION_DENIED',
            'Managed worktrees directory is redirected or invalid.',
          )
        }
        return
      } catch (error) {
        if (!isEnoent(error)) throw error
        const parent = dirname(current)
        if (parent === current) {
          throw new SessionWorktreeError(
            'RUNTIME_UNAVAILABLE',
            'Managed worktrees directory is currently unavailable.',
          )
        }
        current = parent
      }
    }
  }

  private async probeConfiguredCreateRoot(candidateDir: string): Promise<string | undefined> {
    if (rootsOverlap(candidateDir, this.legacyDir)) {
      this.options.onFallback?.('CONFLICT')
      return undefined
    }
    let probeSubdir: string | undefined
    try {
      await mkdir(candidateDir, { recursive: true, mode: 0o700 })
      const stat = await lstat(candidateDir)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        this.options.onFallback?.('CONFLICT')
        return undefined
      }
      const canonical = await realpath(candidateDir)
      const legacyActual = await this.inspectExistingLegacyCanonical()
      if (
        rootsOverlap(canonical, this.legacyDir) ||
        (legacyActual && rootsOverlap(canonical, legacyActual))
      ) {
        this.options.onFallback?.('CONFLICT')
        return undefined
      }
      // Verify actual subdirectory creation permission using atomic mkdtemp so we only ever
      // clean up a probe directory we exclusively created.
      probeSubdir = await mkdtemp(join(canonical, '.pact-wt-probe-'))
      await rmdir(probeSubdir)
      probeSubdir = undefined
      return canonical
    } catch (error) {
      if (probeSubdir) {
        await rmdir(probeSubdir).catch(() => undefined)
      }
      this.options.onFallback?.(mapWorktreesRootFallbackCode(error))
      return undefined
    }
  }

  private async inspectExistingLegacyCanonical(): Promise<string | undefined> {
    if (this.canonicalLegacyRoot) return this.canonicalLegacyRoot
    try {
      const stat = await lstat(this.legacyDir)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined
      const canonical = await realpath(this.legacyDir)
      this.canonicalLegacyRoot = canonical
      this.legacyPath = canonical
      return canonical
    } catch {
      return undefined
    }
  }

  private async ensureLegacyRoot(): Promise<string> {
    if (this.canonicalLegacyRoot) return this.canonicalLegacyRoot
    await mkdir(this.legacyDir, { recursive: true, mode: 0o700 })
    const stat = await lstat(this.legacyDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      this.canonicalLegacyRoot = undefined
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Managed worktrees directory is redirected or invalid.',
      )
    }
    this.canonicalLegacyRoot = await realpath(this.legacyDir)
    this.legacyPath = this.canonicalLegacyRoot
    return this.canonicalLegacyRoot
  }
}

export function defaultBranchName(worktreeId: string): string {
  const now = new Date()
  const stamp = [
    now.getUTCFullYear().toString(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('')
  return `pact/wt-${stamp}-${worktreeId.slice(0, 6)}`
}

export function parsePorcelainV1ZCount(stdout: Buffer): number {
  if (stdout.length === 0) return 0
  const tokens = stdout.toString('utf8').split('\0')
  let count = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry) continue
    count += 1
    // Porcelain v1 -z emits an extra source-path NUL token for renames and copies.
    const x = entry[0]
    const y = entry[1]
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1
    }
  }
  return count
}

export function repoPrefixSegments(repoPrefix: string): string[] {
  if (!repoPrefix) return []
  return (repoPrefix.endsWith('/') ? repoPrefix.slice(0, -1) : repoPrefix)
    .split('/')
    .filter(Boolean)
}

export function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

export async function pathMissing(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return false
  } catch (error) {
    return isEnoent(error)
  }
}

async function hasInvalidIntermediateSegment(root: string, targetPath: string): Promise<boolean> {
  const rel = relative(root, targetPath)
  const parts = rel.split(process.platform === 'win32' ? /[/\\]/u : '/').filter(Boolean)
  let current = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = join(current, parts[i]!)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded path depth inside managed worktree.
      const st = await lstat(current)
      if (st.isSymbolicLink() || !st.isDirectory()) return true
    } catch (error) {
      if (isEnoent(error)) return false
      return true
    }
  }
  return false
}

/**
 * Confirms bidirectional linked-worktree ownership: `<wtGitDir>/gitdir` MUST resolve back to
 * `<worktreeTopLevel>/.git`, preventing a tampered `.git` file from masquerading as another
 * linked worktree in the same repository.
 */
export async function verifyWorktreeBidirectionalOwnership(
  worktreeTopLevel: string,
  wtGitDir: string,
): Promise<boolean> {
  try {
    const backPointerRaw = (await readFile(join(wtGitDir, 'gitdir'), 'utf8')).trim()
    if (!backPointerRaw) return false
    const resolvedBackPointer = await realpath(
      isAbsolute(backPointerRaw) ? backPointerRaw : resolve(wtGitDir, backPointerRaw),
    )
    const expectedDotGit = await realpath(join(worktreeTopLevel, '.git'))
    return resolvedBackPointer === expectedDotGit
  } catch {
    return false
  }
}

/**
 * Inspects a managed worktree checkout without following symlinks, keeping three invariants
 * separate: (1) managed top-level directory existence & canonical path, (2) `.git` worktree
 * pointer presence, and (3) registered subdirectory realpath inside `worktreeTopLevel`.
 */
export async function inspectManagedWorktreeCheckout(
  { managedRoot, checkoutTopLevel: worktreeTopLevel }: SessionWorktreeLocation,
  canonicalPath: string,
): Promise<ManagedWorktreeCheckoutState> {
  const invalid = (): ManagedWorktreeCheckoutState => ({
    worktreeTopLevel,
    topLevelState: 'invalid',
    dotGitState: 'invalid',
    scopeState: 'invalid',
  })
  let topStat
  try {
    topStat = await lstat(worktreeTopLevel)
  } catch (error) {
    return isEnoent(error)
      ? {
          worktreeTopLevel,
          topLevelState: 'missing',
          dotGitState: 'missing',
          scopeState: 'missing',
        }
      : invalid()
  }
  if (topStat.isSymbolicLink() || !topStat.isDirectory()) return invalid()
  let topReal: string
  try {
    topReal = await realpath(worktreeTopLevel)
  } catch {
    return invalid()
  }
  if (topReal !== worktreeTopLevel || !isPathInsideRoot(topReal, managedRoot)) return invalid()

  let dotGitState: 'missing' | 'valid' | 'invalid' = 'invalid'
  const dotGitPath = join(worktreeTopLevel, '.git')
  try {
    const dotGitStat = await lstat(dotGitPath)
    if (!dotGitStat.isSymbolicLink() && dotGitStat.isFile() && dotGitStat.size <= 16_384) {
      const content = await readFile(dotGitPath, 'utf8')
      dotGitState = /^\s*gitdir:\s+\S/u.test(content) ? 'valid' : 'invalid'
    }
  } catch (error) {
    if (isEnoent(error)) dotGitState = 'missing'
  }

  if (canonicalPath === worktreeTopLevel) {
    return { worktreeTopLevel, topLevelState: 'valid', dotGitState, scopeState: 'valid' }
  }

  let scopeState: 'missing' | 'valid' | 'invalid' = 'invalid'
  try {
    const scopeStat = await lstat(canonicalPath)
    if (!scopeStat.isSymbolicLink() && scopeStat.isDirectory()) {
      const scopeReal = await realpath(canonicalPath)
      if (scopeReal === canonicalPath && isPathInsideRoot(scopeReal, worktreeTopLevel)) {
        scopeState = 'valid'
      }
    }
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      scopeState = (await hasInvalidIntermediateSegment(worktreeTopLevel, canonicalPath))
        ? 'invalid'
        : 'missing'
    }
  }

  return { worktreeTopLevel, topLevelState: 'valid', dotGitState, scopeState }
}
