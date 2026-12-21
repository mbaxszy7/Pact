import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type { AppError } from '@pact/contracts'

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

export function formatNewWorktreeRelativeSegments(
  project: { readonly id: string; readonly name?: string; readonly directoryPath: string },
  worktreeId: string,
  compact: boolean,
): readonly [string, string] {
  const rawName = project.name || basename(project.directoryPath)
  const slug = compact
    ? slugifySegment(rawName, 'p').slice(0, 12).replace(/-+$/gu, '') || 'p'
    : slugifySegment(rawName, 'project')
  const projectSuffix = compact
    ? slugifySegment(project.id, 'p').slice(0, 8)
    : project.id.slice(0, 8)
  const wtSuffix = compact ? slugifySegment(worktreeId, 'w').slice(0, 8) : worktreeId.slice(0, 8)
  return [`${slug}-${projectSuffix}`, `wt-${wtSuffix}`]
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

export interface HistoricalWorktreeHint {
  readonly canonicalPath: string
  readonly projectId: string
  readonly id: string
}

function extractHistoricalShortRoot(hint: HistoricalWorktreeHint): string | undefined {
  const normalized = resolve(hint.canonicalPath)
  const sepRe = process.platform === 'win32' ? /[\\/]/u : /\//u
  const parts = normalized.split(sepRe)
  const projectSuffix = `-${slugifySegment(hint.projectId, 'p').slice(0, 8)}`.toLowerCase()
  const expectedWorktreeDir = `wt-${slugifySegment(hint.id, 'w').slice(0, 8)}`.toLowerCase()
  const joinSep = process.platform === 'win32' ? '\\' : '/'
  for (let i = 1; i < parts.length - 2; i += 1) {
    const tag = parts[i] ?? ''
    const projDir = (parts[i + 1] ?? '').toLowerCase()
    const wtDir = (parts[i + 2] ?? '').toLowerCase()
    if (
      /^[dp]-[a-f0-9]{8}$/iu.test(tag) &&
      projDir.endsWith(projectSuffix) &&
      wtDir === expectedWorktreeDir
    ) {
      const prefix = parts.slice(0, i + 1).join(joinSep)
      return isAbsolute(prefix) ? resolve(prefix) : undefined
    }
  }
  return undefined
}

const MAX_HISTORICAL_BLOCKED_ROOTS = 4

/**
 * Owns canonical root resolution for Pact-managed worktrees, supporting a compact primary
 * creation root alongside read/rebuild-in-place/removal compatibility for `<storageRoot>/worktrees`.
 */
export class ManagedWorktreeRoots {
  private readonly legacyDir: string
  private readonly configuredWorktreesDir: string | undefined
  private activeCreateRoot: string | undefined
  private canonicalLegacyRoot: string | undefined
  private fallbackRecognizedRoot: string | undefined
  private readonly historicalShortRoots: string[] = []
  private compactCreateLayout = false
  private initialized = false

  constructor(
    private readonly options: {
      readonly storageRoot: string
      readonly worktreesRoot?: string | undefined
      readonly onFallback?: ((code: WorktreesRootFallbackCode) => void) | undefined
    },
  ) {
    this.legacyDir = resolve(join(options.storageRoot, 'worktrees'))
    const rawConfigured = options.worktreesRoot ? resolve(options.worktreesRoot) : undefined
    this.configuredWorktreesDir =
      rawConfigured && !samePathForPlatform(rawConfigured, this.legacyDir)
        ? rawConfigured
        : undefined
  }

  async initialize(historicalHints: readonly HistoricalWorktreeHint[] = []): Promise<boolean> {
    if (this.initialized) return Boolean(this.activeCreateRoot)
    await this.recordHistoricalShortRoots(historicalHints)
    try {
      await this.ensureCreateRoot()
      this.initialized = true
      return true
    } catch (error) {
      this.options.onFallback?.(
        error instanceof SessionWorktreeError && error.code === 'PERMISSION_DENIED'
          ? 'CONFLICT'
          : mapWorktreesRootFallbackCode(error),
      )
      return false
    }
  }

  private async recordHistoricalShortRoots(
    historicalHints: readonly HistoricalWorktreeHint[],
  ): Promise<void> {
    const extractedRoots: string[] = []
    for (const hint of historicalHints) {
      if (extractedRoots.length >= MAX_HISTORICAL_BLOCKED_ROOTS) break
      const extracted = extractHistoricalShortRoot(hint)
      if (!extracted) continue
      if (isPathInsideRoot(extracted, this.options.storageRoot)) continue
      if (!extractedRoots.some((item) => samePathForPlatform(item, extracted))) {
        extractedRoots.push(extracted)
      }
    }
    const resolvedPairs = await Promise.all(
      extractedRoots.map(async (extracted) => {
        try {
          const stat = await lstat(extracted)
          if (!stat.isSymbolicLink() && stat.isDirectory()) {
            return { extracted, canonical: await realpath(extracted) }
          }
        } catch {
          // Keep lexical historical root blocked even if offline.
        }
        return { extracted, canonical: undefined }
      }),
    )
    for (const { extracted, canonical } of resolvedPairs) {
      if (this.historicalShortRoots.length >= MAX_HISTORICAL_BLOCKED_ROOTS) break
      if (!this.historicalShortRoots.some((item) => samePathForPlatform(item, extracted))) {
        this.historicalShortRoots.push(extracted)
      }
      if (
        canonical &&
        this.historicalShortRoots.length < MAX_HISTORICAL_BLOCKED_ROOTS &&
        !isPathInsideRoot(canonical, this.options.storageRoot) &&
        !this.historicalShortRoots.some((item) => samePathForPlatform(item, canonical))
      ) {
        this.historicalShortRoots.push(canonical)
      }
    }
  }

  isCompactCreateLayout(): boolean {
    return this.compactCreateLayout
  }

  /**
   * Returns raw and canonicalized roots outside `storageRoot` that must be included in
   * `internalBlockedRoots` so external preview cannot bypass protection via 8.3 names, junctions,
   * or env changes across restarts.
   */
  blockedInternalRoots(): string[] {
    const out: string[] = []
    const addIfExternal = (candidate: string | undefined): void => {
      if (!candidate) return
      if (isPathInsideRoot(candidate, this.options.storageRoot)) return
      if (!out.some((existing) => samePathForPlatform(existing, candidate))) {
        out.push(candidate)
      }
    }
    addIfExternal(this.configuredWorktreesDir)
    addIfExternal(this.activeCreateRoot)
    for (const historical of this.historicalShortRoots) {
      addIfExternal(historical)
    }
    return out
  }

  async ensureCreateRoot(): Promise<string> {
    if (this.activeCreateRoot) return this.activeCreateRoot
    if (this.configuredWorktreesDir) {
      const probed = await this.probeConfiguredCreateRoot(this.configuredWorktreesDir)
      if (probed) {
        this.activeCreateRoot = probed
        this.compactCreateLayout = true
        return probed
      }
    }
    const legacy = await this.ensureLegacyRoot()
    this.activeCreateRoot = legacy
    this.compactCreateLayout = false
    return legacy
  }

  /**
   * Resolves which managed root owns `canonicalPath` (primary create root, legacy root, or
   * startup-fallback lexical root). Never creates `legacyDir` unless `createIfMissing` is set
   * for an explicit in-place rebuild/restore of a pre-existing legacy worktree record.
   */
  async resolveOwningRoot(
    canonicalPath: string,
    options?: { readonly createIfMissing?: boolean | undefined },
  ): Promise<string> {
    const createRoot = await this.ensureCreateRoot()
    const normalized = resolve(canonicalPath)
    if (!samePathForPlatform(normalized, createRoot) && isPathInsideRoot(normalized, createRoot)) {
      if (options?.createIfMissing) {
        await this.verifyOrRecreateCreateRoot(createRoot)
      }
      return createRoot
    }

    if (this.compactCreateLayout) {
      const legacyRoot = await this.resolveLegacyRootForExisting(
        normalized,
        Boolean(options?.createIfMissing),
      )
      if (legacyRoot) return legacyRoot
    } else if (
      this.fallbackRecognizedRoot &&
      !rootsOverlap(this.fallbackRecognizedRoot, createRoot) &&
      !samePathForPlatform(normalized, this.fallbackRecognizedRoot) &&
      isPathInsideRoot(normalized, this.fallbackRecognizedRoot)
    ) {
      // Never inspect an unverified/offline root as if its checkouts were confirmed missing;
      // fail closed with RUNTIME_UNAVAILABLE so callers preserve persisted SQLite status.
      throw new SessionWorktreeError(
        'RUNTIME_UNAVAILABLE',
        'Managed worktrees directory is currently unavailable.',
      )
    }

    throw new SessionWorktreeError(
      'VALIDATION',
      'Worktree path lies outside Pact’s managed worktrees directory.',
    )
  }

  private async verifyOrRecreateCreateRoot(createRoot: string): Promise<void> {
    let existed = true
    try {
      const stat = await lstat(createRoot)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SessionWorktreeError(
          'PERMISSION_DENIED',
          'Managed worktrees directory is redirected or invalid.',
        )
      }
    } catch (error) {
      if (!isEnoent(error)) throw error
      existed = false
    }

    if (!existed) {
      await this.assertNearestExistingAncestorMatches(createRoot)
      await mkdir(createRoot, { recursive: true, mode: 0o700 })
      const createdStat = await lstat(createRoot)
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        throw new SessionWorktreeError(
          'PERMISSION_DENIED',
          'Managed worktrees directory is redirected or invalid.',
        )
      }
    }

    const canonical = await realpath(createRoot)
    if (
      !samePathForPlatform(canonical, createRoot) ||
      (this.compactCreateLayout && rootsOverlap(canonical, this.legacyDir))
    ) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Managed worktrees directory is redirected or invalid.',
      )
    }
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
            'PERMISSION_DENIED',
            'Managed worktrees directory is redirected or invalid.',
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
        this.fallbackRecognizedRoot = candidateDir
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
      this.fallbackRecognizedRoot = candidateDir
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
      return canonical
    } catch {
      return undefined
    }
  }

  private async ensureLegacyRoot(forceCreate = false): Promise<string> {
    if (!forceCreate && this.canonicalLegacyRoot) return this.canonicalLegacyRoot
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
    return this.canonicalLegacyRoot
  }

  private async resolveLegacyRootForExisting(
    normalizedPath: string,
    createIfMissing: boolean,
  ): Promise<string | undefined> {
    try {
      const stat = await lstat(this.legacyDir)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined
      const canonical = await realpath(this.legacyDir)
      if (this.activeCreateRoot && rootsOverlap(canonical, this.activeCreateRoot)) return undefined
      this.canonicalLegacyRoot = canonical
      if (
        !samePathForPlatform(normalizedPath, canonical) &&
        isPathInsideRoot(normalizedPath, canonical)
      ) {
        return canonical
      }
      return undefined
    } catch (error) {
      if (!isEnoent(error)) return undefined
      this.canonicalLegacyRoot = undefined
      const canonicalStorage = await realpath(this.options.storageRoot).catch(() =>
        resolve(this.options.storageRoot),
      )
      const canonicalLegacy = join(canonicalStorage, 'worktrees')
      const candidateLegacy =
        !samePathForPlatform(normalizedPath, canonicalLegacy) &&
        isPathInsideRoot(normalizedPath, canonicalLegacy)
          ? canonicalLegacy
          : !samePathForPlatform(normalizedPath, this.legacyDir) &&
              isPathInsideRoot(normalizedPath, this.legacyDir)
            ? this.legacyDir
            : undefined
      if (!candidateLegacy) return undefined
      if (!createIfMissing) return candidateLegacy
      const created = await this.ensureLegacyRoot(true)
      if (this.activeCreateRoot && rootsOverlap(created, this.activeCreateRoot)) return undefined
      return created
    }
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

export function resolveManagedWorktreeTopLevel(managedRoot: string, canonicalPath: string): string {
  const normalized = resolve(canonicalPath)
  if (samePathForPlatform(normalized, managedRoot) || !isPathInsideRoot(normalized, managedRoot)) {
    throw new SessionWorktreeError(
      'VALIDATION',
      'Worktree path lies outside Pact’s managed worktrees directory.',
    )
  }
  const rel = relative(managedRoot, normalized)
  const segments = rel.split(process.platform === 'win32' ? /[/\\]/u : '/').filter(Boolean)
  if (segments.length >= 2) {
    return join(managedRoot, segments[0]!, segments[1]!)
  }
  if (segments.length === 1) {
    return join(managedRoot, segments[0]!)
  }
  throw new SessionWorktreeError(
    'VALIDATION',
    'Worktree path lies outside Pact’s managed worktrees directory.',
  )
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
  managedRoot: string,
  canonicalPath: string,
): Promise<ManagedWorktreeCheckoutState> {
  const worktreeTopLevel = resolveManagedWorktreeTopLevel(managedRoot, canonicalPath)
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
