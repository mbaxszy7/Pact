/* oxlint-disable no-await-in-loop -- Bound metadata probes and compare at most one pair of copied files at a time. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import type { SessionWorktreeRecord } from '@pact/persistence'

import {
  SESSION_WORKTREE_BRANCH_LIMIT,
  SESSION_WORKTREE_ENV_FILE_MAX_BYTES,
  SESSION_WORKTREE_ENV_MAX_FILES,
  SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES,
  WORKSPACE_CHANGE_FILES,
  type SessionBindWorktreeTarget,
  type SessionWorktreeExitInspection,
} from '@pact/contracts'

import type { SessionWorktreeManagerOptions } from './session-worktree-manager'

import { canonicalizePathSync, pathsOverlap } from '../session-workspace/session-workspace-root'
import {
  verifyGitWorktreeRoot,
  type VerifiedGitRoot,
} from '../workspace-changes/git-checkpoint-store'
import { readRepoDriverDisableArgs, workspaceGitBuffer } from '../workspace-changes/workspace-git'
import { validateSafeRelativePath } from '../workspace-changes/workspace-restore-engine'
import { readRegisteredWorktrees } from './archive-restore-checkout'
import { matchesWorktreeEnvFilename } from './env-copy'
import { readAheadCount, verifySquashMergedIntoBase } from './worktree-checkout-status'
import {
  detectInProgressGitOperation,
  readHeadAndBranch,
  truncateContractText,
} from './worktree-delivery-git'
import { assertSwitchRootsIdle } from './worktree-operations'
import {
  isEnoent,
  parsePorcelainV1ZCount,
  pathMissing,
  samePathForPlatform,
  SessionWorktreeError,
} from './worktree-path-inspection'

export interface ExitSource {
  options: SessionWorktreeManagerOptions
  sessionId: string
  generation: number
  projectDirectory: string
  record: SessionWorktreeRecord
  topLevel: string
  verifyDeletion: (main: VerifiedGitRoot, signal: AbortSignal) => Promise<boolean>
}
type MainTarget = Extract<SessionBindWorktreeTarget, { mode: 'main' }>

function conflict(): never {
  throw new SessionWorktreeError(
    'CONFLICT',
    'The worktree changed or could not be verified. Inspect it again before removing it.',
  )
}

function assertSource(source: ExitSource, detached: boolean) {
  const { options, sessionId, record, generation } = source
  const current = options.worktrees.findById(record.id)
  const session = options.sessions.find(sessionId)
  if (
    !session ||
    session.projectId !== record.projectId ||
    (session.workspaceGeneration ?? 0) !== generation + Number(detached) ||
    (detached
      ? session.worktree || options.worktrees.hasBoundSession(record.id)
      : session.worktree?.id !== record.id) ||
    !current ||
    current.projectId !== record.projectId ||
    current.pendingDelivery ||
    current.status !== (detached ? 'preserved' : 'active') ||
    current.canonicalPath !== record.canonicalPath ||
    current.checkoutTopLevel !== record.checkoutTopLevel ||
    current.managedRoot !== record.managedRoot ||
    current.layoutVersion !== record.layoutVersion ||
    current.branchName !== record.branchName ||
    current.baseCommitOid !== record.baseCommitOid ||
    current.baseRef !== record.baseRef
  )
    conflict()
}

// Only compare the root/scope files admitted by the creation allowlist. Never return their
// paths or contents. Any symlink, size race or unverified ignored entry prevents auto-clean.
async function readRegularCopy(path: string, remaining: number, signal: AbortSignal) {
  const before = await lstat(path, { bigint: true })
  if (
    !before.isFile() ||
    before.size > BigInt(Math.min(remaining, SESSION_WORKTREE_ENV_FILE_MAX_BYTES))
  )
    return undefined
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat({ bigint: true })
    if (
      !stat.isFile() ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size !== before.size
    )
      return undefined
    const bytes = Buffer.alloc(Number(stat.size) + 1)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== Number(stat.size)) return undefined
    const after = await lstat(path, { bigint: true })
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs)
      return undefined
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function verifiedCopies(
  paths: string[],
  main: VerifiedGitRoot,
  source: ExitSource,
  signal: AbortSignal,
) {
  if (paths.length > SESSION_WORKTREE_ENV_MAX_FILES) return false
  let remaining = SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES
  for (const path of paths) {
    const name = basename(path)
    if (!matchesWorktreeEnvFilename(name) || (path !== name && path !== main.repoPrefix + name))
      return false
    const scoped = path !== name
    const original = join(scoped ? main.scopeRoot : main.topLevel, name)
    const copy = join(scoped ? source.record.canonicalPath : source.topLevel, name)
    const a = await readRegularCopy(original, remaining, signal).catch(() => undefined)
    const b = await readRegularCopy(copy, remaining, signal).catch(() => undefined)
    signal.throwIfAborted()
    if (!a || !b || !a.equals(b)) return false
    remaining -= a.length
  }
  return true
}

function overlapsActiveProject({ options, topLevel }: ExitSource): boolean {
  return options.projects
    .read()
    .projects.some(
      (project) =>
        !project.archivedAt && pathsOverlap(canonicalizePathSync(project.directoryPath), topLevel),
    )
}

// Pin staged blob IDs and disk identities even when the porcelain status stays MM.
async function dirtyDigest(top: string, stdout: Buffer, ignored: string[], signal: AbortSignal) {
  const staged = await workspaceGitBuffer(
    [
      'diff',
      '--cached',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--',
    ],
    top,
    signal,
    { maxOutputBytes: 2 * 1024 * 1024, timeoutMs: 5_000 },
  )
  const hash = createHash('sha256')
    .update(stdout)
    .update(staged.stdout)
    .update(JSON.stringify(ignored))
  const tokens = new TextDecoder('utf-8', { fatal: true }).decode(stdout).split('\0')
  const paths = [...ignored]
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry) continue
    paths.push(entry.slice(3))
    if (/[RC]/u.test(entry.slice(0, 2))) i++
  }
  if (paths.length > WORKSPACE_CHANGE_FILES) return null
  for (const raw of paths) {
    signal.throwIfAborted()
    const path = join(top, validateSafeRelativePath(raw.replace(/\/$/u, '')))
    try {
      if (!samePathForPlatform(await realpath(dirname(path)), dirname(path))) return null
      const stat = await lstat(path, { bigint: true })
      hash.update(
        [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':') + ';',
      )
    } catch (error) {
      if (
        !isEnoent(error) &&
        !(error instanceof Error && 'code' in error && error.code === 'ENOTDIR')
      )
        throw error
      hash.update('missing;')
    }
  }
  return hash.digest('hex')
}

async function inspectLocked(
  source: ExitSource,
  main: VerifiedGitRoot,
  signal: AbortSignal,
  detached: boolean,
): Promise<SessionWorktreeExitInspection> {
  const { options, sessionId, generation, record, topLevel } = source
  assertSource(source, detached)
  if (!(await source.verifyDeletion(main, signal))) conflict()
  const [head, mainHead] = await Promise.all([
    readHeadAndBranch(topLevel, signal),
    readHeadAndBranch(main.topLevel, signal),
  ])
  const info = {
    worktreeId: record.id,
    branchName:
      head.branch && head.branch.length <= SESSION_WORKTREE_BRANCH_LIMIT
        ? head.branch
        : truncateContractText(record.branchName, SESSION_WORKTREE_BRANCH_LIMIT) || 'HEAD',
    baseRef: record.baseRef,
    mainBranch:
      mainHead.branch && mainHead.branch.length <= SESSION_WORKTREE_BRANCH_LIMIT
        ? mainHead.branch
        : null,
    mainDetachedCommit: mainHead.detachedShort,
  }
  try {
    const driverArgs = await readRepoDriverDisableArgs(topLevel, signal)
    const { stdout } = await workspaceGitBuffer(
      [
        ...driverArgs,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ],
      topLevel,
      signal,
      { maxOutputBytes: 2 * 1024 * 1024, timeoutMs: 18_000 },
    )
    const dirtyFileCount = parsePorcelainV1ZCount(stdout)
    const ignored = await workspaceGitBuffer(
      ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
      topLevel,
      signal,
      { maxOutputBytes: 256 * 1024, timeoutMs: 5_000 },
    )
    const paths = new TextDecoder('utf-8', { fatal: true })
      .decode(ignored.stdout)
      .split('\0')
      .filter(Boolean)
    const unverified = !(await verifiedCopies(paths, main, source, signal))
    const digest = await dirtyDigest(topLevel, stdout, paths, signal)
    const aheadCommitCount = await readAheadCount(
      topLevel,
      record.baseRef,
      record.baseCommitOid,
      signal,
    )
    const mergedIntoBase = Boolean(
      record.mergedCommitOid &&
      (await verifySquashMergedIntoBase(
        topLevel,
        record.baseRef,
        record.mergedCommitOid,
        record.mergedWorktreeHeadOid,
        signal,
      )),
    )
    const [current, checkout] = await Promise.all([
      readHeadAndBranch(topLevel, signal),
      verifyGitWorktreeRoot(topLevel, signal, { requireCanonicalMatch: true }),
    ])
    if (
      current.headOid !== head.headOid ||
      current.branch !== head.branch ||
      checkout.gitCommonDir !== main.gitCommonDir ||
      checkout.gitDir === main.gitDir
    )
      conflict()
    const operation = await detectInProgressGitOperation(checkout.gitDir)
    assertSource(source, detached)
    signal.throwIfAborted()
    const other = options.worktrees.hasOtherSessionReference(record.id, sessionId)
    const statusUnavailableReason = !head.branch
      ? 'Detached HEAD cannot be safely removed without losing commits.'
      : overlapsActiveProject(source)
        ? 'Another Project uses this directory.'
        : other
          ? 'Another Session still references this worktree.'
          : operation
            ? 'Finish the in-progress Git operation before removing this worktree.'
            : aheadCommitCount === null
              ? 'The base comparison is unavailable.'
              : !digest || !head.headOid
                ? 'The checkout could not be verified for removal.'
                : null
    const inspectionFingerprint =
      statusUnavailableReason !== null
        ? null
        : createHash('sha256')
            .update(
              JSON.stringify([
                record.id,
                generation,
                topLevel,
                checkout.rootDevice,
                checkout.rootInode,
                head.headOid,
                head.branch,
                mainHead.branch,
                digest,
                unverified,
              ]),
            )
            .digest('hex')
    return {
      ...info,
      dirtyFileCount,
      aheadCommitCount,
      mergedIntoBase,
      hasUnverifiedIgnoredFiles: unverified,
      inspectionFingerprint,
      statusUnavailableReason,
      canAutoClean: Boolean(
        inspectionFingerprint &&
        head.branch === record.branchName &&
        head.headOid === record.baseCommitOid &&
        dirtyFileCount === 0 &&
        aheadCommitCount === 0 &&
        !unverified,
      ),
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof SessionWorktreeError) throw error
    return {
      ...info,
      dirtyFileCount: null,
      aheadCommitCount: null,
      mergedIntoBase: false,
      hasUnverifiedIgnoredFiles: false,
      inspectionFingerprint: null,
      canAutoClean: false,
      statusUnavailableReason: 'Git could not safely inspect all worktree changes.',
    }
  }
}

async function withExitLocks<T>(
  source: ExitSource,
  signal: AbortSignal,
  task: (main: VerifiedGitRoot) => Promise<T>,
) {
  const { options, record, topLevel } = source
  const roots = [...new Set([topLevel, record.canonicalPath])].toSorted()
  const lock = async (i: number): Promise<T> => {
    const root = roots[i]
    if (root) return options.lockPool.withCheckoutLock(root, () => lock(i + 1), signal)
    const main = await verifyGitWorktreeRoot(source.projectDirectory, signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })
    return task(main)
  }
  return lock(0)
}

export function inspectWorktreeForExitCore(source: ExitSource, signal: AbortSignal) {
  return withExitLocks(source, signal, (main) => inspectLocked(source, main, signal, false))
}

export function verifyExitRemoval(inspection: SessionWorktreeExitInspection, target: MainTarget) {
  if (
    !inspection.inspectionFingerprint ||
    (target.inspectionFingerprint &&
      target.inspectionFingerprint !== inspection.inspectionFingerprint) ||
    (target.discardChanges ? !target.inspectionFingerprint : !inspection.canAutoClean)
  )
    conflict()
  return inspection.inspectionFingerprint
}

export async function removeExitWorktreeCheckoutCore(
  source: ExitSource,
  target: MainTarget,
  fingerprint: string,
  signal: AbortSignal,
  assertPostCommitRemovalAllowed?: () => void,
) {
  const { options, record, topLevel } = source
  await withExitLocks(source, signal, async (main) => {
    await options.lockPool.withSharedGitCommonDirLock(
      main.gitCommonDir,
      async () => {
        const entry = (await readRegisteredWorktrees(main.topLevel, signal)).find((row) =>
          samePathForPlatform(row.path, topLevel),
        )
        if (
          !entry ||
          entry.facts.some(
            (fact) => fact.startsWith('locked') && fact !== 'locked pact-session-worktree',
          )
        )
          conflict()
        const inspection = await inspectLocked(source, main, signal, true)
        if (verifyExitRemoval(inspection, target) !== fingerprint) conflict()
        const assertRemovalAllowed = () => {
          signal.throwIfAborted()
          assertSource(source, true)
          assertSwitchRootsIdle(options, record.projectId, topLevel, record.canonicalPath)
          if (
            overlapsActiveProject(source) ||
            options.hasActiveWorkInWorktree?.(record.id, record.canonicalPath) ||
            options.hasActiveWorkInWorktree?.(record.id, topLevel)
          )
            conflict()
          assertPostCommitRemovalAllowed?.()
        }
        const locked = entry.facts.includes('locked pact-session-worktree')
        assertRemovalAllowed()
        try {
          if (locked) {
            await workspaceGitBuffer(
              ['worktree', 'unlock', '--', topLevel],
              main.topLevel,
              signal,
              {
                allowedExitCodes: [0, 128],
                timeoutMs: 5_000,
              },
            )
            assertRemovalAllowed()
          }
          await workspaceGitBuffer(
            ['worktree', 'remove', ...(target.discardChanges ? ['--force'] : []), '--', topLevel],
            main.topLevel,
            signal,
            { timeoutMs: 15_000 },
          )
          if (!(await pathMissing(topLevel))) conflict()
        } catch (error) {
          // An aborted unlock may already have taken effect. Restore only Pact's own lock.
          if (locked && !(await pathMissing(topLevel))) {
            await workspaceGitBuffer(
              ['worktree', 'lock', '--reason', 'pact-session-worktree', '--', topLevel],
              main.topLevel,
              AbortSignal.timeout(5_000),
              { timeoutMs: 5_000 },
            ).catch(() => undefined)
          }
          throw error
        }
      },
      signal,
    )
  })
}
