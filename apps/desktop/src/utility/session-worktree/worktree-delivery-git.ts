import { constants as fsConstants } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT,
  type AppError,
} from '@pact/contracts'

import {
  readRepoDriverDisableArgs,
  workspaceGitBuffer,
  WorkspaceGitTimeoutError,
} from '../workspace-changes/workspace-git'
import {
  validateSafeRelativePath,
  WorkspaceChangeError,
} from '../workspace-changes/workspace-restore-engine'
import { SessionWorktreeError } from './worktree-path-inspection'

const GIT_OID_PATTERN = /^[a-f0-9]{40,64}$/u
const EMPTY_TREE_OID_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const EMPTY_TREE_OID_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
const INSPECT_TIMEOUT_MS = 8_000
const RECOVERY_TIMEOUT_MS = 5_000
const GIT_IN_PROGRESS_REFS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
] as const
const UNMERGED_STATUS_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
const CHECK_ATTR_BATCH_SIZE = 2048

export const DURABLE_GIT_WRITE_ARGS = [
  '-c',
  'core.fsync=objects,reference',
  '-c',
  'core.fsyncMethod=fsync',
  ...(process.platform === 'darwin' || process.platform === 'win32'
    ? ['-c', 'core.fsyncMethod=batch']
    : []),
] as const

/**
 * Write-safety overrides layered atop `workspaceGitBuffer`'s central hardened config
 * (`core.hooksPath` and `core.attributesFile` are owned exclusively by `workspaceGitBuffer` so
 * callers never override its isolated null-path configuration).
 */
export const SAFE_WRITE_CONFIG_ARGS = ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0'] as const

export interface ParsedPorcelainCounts {
  total: number
  modified: number
  added: number
  deleted: number
  hasUnmerged: boolean
  paths: string[]
}

export interface ResolvedGitAuthor {
  name: string
  email: string
}

export interface GitVersionInfo {
  major: number
  minor: number
}

export interface MergeTreePreflight {
  ok: true
  treeOid: string
}

export interface MergeTreeConflict {
  ok: false
  conflictPaths: string[]
}

interface RawTreeDiffEntry {
  oldMode: string
  newMode: string
  oldOid: string
  newOid: string
  status: 'A' | 'D' | 'M' | 'T'
  path: string
}

interface IndexStatSnapshot {
  exists: boolean
  dev: bigint
  ino: bigint
  size: bigint
  atimeNs: bigint
  mtimeNs: bigint
}

export function isValidOid(value: string): boolean {
  return GIT_OID_PATTERN.test(value)
}

export function shortOid(oid: string): string {
  return oid.slice(0, 7)
}

export function sanitizeCommitDefault(raw: string): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  return truncateContractText(collapsed, 200)
}

export function parseGitVersion(text: string): GitVersionInfo | null {
  const match = /git version (\d+)\.(\d+)/iu.exec(text)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]) }
}

export function supportsModernMergeTree(version: GitVersionInfo | null): boolean {
  if (!version) return false
  return version.major > 2 || (version.major === 2 && version.minor >= 38)
}

export function supportsMergeTreeMergeBase(version: GitVersionInfo | null): boolean {
  if (!version) return false
  return version.major > 2 || (version.major === 2 && version.minor >= 40)
}

/**
 * Parses `git merge-tree --write-tree --no-messages -z` output (Git >= 2.38):
 *   `<treeOid>\0<mode> <oid> <stage>\t<path>\0...\0`
 */
export function parseMergeTreeOutputZ(stdout: Buffer): {
  treeOid: string
  conflictPaths: string[]
} {
  const tokens = stdout.toString('utf8').split('\0')
  const treeOid = (tokens[0] ?? '').trim()
  const conflictPaths: string[] = []
  const seen = new Set<string>()
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i]
    if (!raw) break
    const tabIndex = raw.indexOf('\t')
    const pathToken = tabIndex >= 0 ? raw.slice(tabIndex + 1) : raw
    if (!pathToken) continue
    if (!seen.has(pathToken)) {
      seen.add(pathToken)
      conflictPaths.push(pathToken)
      if (conflictPaths.length >= WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT) break
    }
  }
  return { treeOid, conflictPaths }
}

function parsePorcelainV1Z(stdout: Buffer): ParsedPorcelainCounts {
  if (stdout.length === 0) {
    return { total: 0, modified: 0, added: 0, deleted: 0, hasUnmerged: false, paths: [] }
  }
  const tokens = stdout.toString('utf8').split('\0')
  let total = 0
  let modified = 0
  let added = 0
  let deleted = 0
  let hasUnmerged = false
  const paths: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 3) continue
    total += 1
    const xy = entry.slice(0, 2)
    const x = entry[0]
    const y = entry[1]
    const pathPart = entry.slice(3)
    const isDeleteOnly = (x === 'D' && y === ' ') || (x === ' ' && y === 'D')
    if (pathPart && !isDeleteOnly) {
      paths.push(pathPart)
    }
    if (UNMERGED_STATUS_CODES.has(xy)) {
      hasUnmerged = true
    } else if (xy === '??' || x === 'A' || y === 'A') {
      added += 1
    } else if (x === 'D' || y === 'D') {
      deleted += 1
    } else {
      modified += 1
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1
    }
  }
  return { total, modified, added, deleted, hasUnmerged, paths }
}

function sanitizeGitIdentField(raw: string | null): string | null {
  if (!raw) return null
  const stripped = raw.replace(/[<>\r\n]/gu, '').trim()
  if (!stripped || /^[\s.,:;"']+$/u.test(stripped)) return null
  return truncateContractText(stripped, 256)
}

function readErrnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Surrogate-safe UTF-16 truncation matching Zod `.max(maxChars)` string limits. */
export function truncateContractText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  if (maxChars <= 0) return ''
  let end = maxChars
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return value.slice(0, end)
}

function isZodValidationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ZodError' &&
    'issues' in error &&
    Array.isArray((error as { issues?: unknown }).issues)
  )
}

export function toAppError(error: unknown, fallbackMessage: string): AppError {
  if (error instanceof SessionWorktreeError || error instanceof WorkspaceChangeError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof WorkspaceGitTimeoutError) {
    return {
      code: 'TIMEOUT',
      message: 'Git timed out while accessing the repository. Try again.',
    }
  }
  if (isZodValidationError(error)) {
    return { code: 'INTERNAL', message: fallbackMessage }
  }
  return { code: 'INTERNAL', message: fallbackMessage }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

export async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory()
  } catch {
    return false
  }
}

export async function detectInProgressGitOperation(gitDir: string): Promise<string | null> {
  for (const refName of GIT_IN_PROGRESS_REFS) {
    // oxlint-disable-next-line no-await-in-loop -- Bounded 4-item check on local gitDir.
    if (await fileExists(join(gitDir, refName))) {
      if (refName === 'MERGE_HEAD') return 'merge'
      if (refName === 'REBASE_HEAD') return 'rebase'
      if (refName === 'CHERRY_PICK_HEAD') return 'cherry-pick'
      return 'revert'
    }
  }
  if (
    (await isDirectory(join(gitDir, 'rebase-merge'))) ||
    (await isDirectory(join(gitDir, 'rebase-apply')))
  ) {
    return 'rebase'
  }
  return null
}

/**
 * Returns user-level Git config files in descending precedence order (highest priority first),
 * matching `git-config(1)`: `~/.gitconfig` overrides the active XDG config (`$XDG_CONFIG_HOME/git/config`
 * when `XDG_CONFIG_HOME` is non-empty, otherwise `~/.config/git/config` — never both).
 */
function orderedUserGitConfigPaths(): string[] {
  const home = process.env['HOME'] || process.env['USERPROFILE'] || homedir()
  const xdg = process.env['XDG_CONFIG_HOME']?.trim()
  const candidates: string[] = []
  if (home) {
    candidates.push(join(home, '.gitconfig'))
  }
  if (xdg) {
    candidates.push(join(xdg, 'git', 'config'))
  } else if (home) {
    candidates.push(join(home, '.config', 'git', 'config'))
  }
  return [...new Set(candidates)]
}

async function readGitConfigKeyStrict(
  cwd: string,
  key: string,
  signal: AbortSignal,
  configFile?: string,
): Promise<{ found: true; value: string } | { found: false }> {
  const args = configFile
    ? ['config', '--file', configFile, '--includes', '--get', key]
    : ['config', '--get', key]
  const result = await workspaceGitBuffer(args, cwd, signal, {
    allowedExitCodes: [0, 1],
    maxOutputBytes: 4096,
    timeoutMs: INSPECT_TIMEOUT_MS,
  })
  if (result.code === 1) return { found: false }
  return { found: true, value: result.stdout.toString('utf8').trim() }
}

/**
 * Resolves `user.name` and `user.email` read-only for `targetCwd` obeying Git's exact precedence
 * (worktree/local config in `targetCwd` -> `~/.gitconfig` -> active XDG config) while keeping
 * `GIT_CONFIG_GLOBAL=/dev/null` isolated on all write commands.
 * Distinguishes key-absent (exit 1) from read failure (throws).
 */
export async function resolveLocalGitAuthor(
  targetCwd: string,
  signal: AbortSignal,
): Promise<ResolvedGitAuthor | null> {
  const [localNameRes, localEmailRes] = await Promise.all([
    readGitConfigKeyStrict(targetCwd, 'user.name', signal),
    readGitConfigKeyStrict(targetCwd, 'user.email', signal),
  ])
  let name = localNameRes.found ? sanitizeGitIdentField(localNameRes.value) : null
  let email = localEmailRes.found ? sanitizeGitIdentField(localEmailRes.value) : null

  if (!name || !email) {
    for (const configPath of orderedUserGitConfigPaths()) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Bounded 1-2 user config paths in strict descending precedence order.
      if (!(await fileExists(configPath))) continue
      // oxlint-disable-next-line no-await-in-loop -- Read missing fields in parallel per config file.
      const [candidateName, candidateEmail] = await Promise.all([
        name
          ? Promise.resolve<{ found: false }>({ found: false })
          : readGitConfigKeyStrict(targetCwd, 'user.name', signal, configPath),
        email
          ? Promise.resolve<{ found: false }>({ found: false })
          : readGitConfigKeyStrict(targetCwd, 'user.email', signal, configPath),
      ])
      if (!name && candidateName.found) name = sanitizeGitIdentField(candidateName.value)
      if (!email && candidateEmail.found) email = sanitizeGitIdentField(candidateEmail.value)
      if (name && email) break
    }
  }

  if (!name || !email) return null
  return { name, email }
}

export async function readHeadAndBranch(
  cwd: string,
  signal: AbortSignal,
): Promise<{
  branch: string | null
  symbolicRef: string | null
  headOid: string | null
  detachedShort: string | null
}> {
  const [headRes, symFullRes] = await Promise.all([
    workspaceGitBuffer(['rev-parse', '--verify', 'HEAD'], cwd, signal, {
      allowedExitCodes: [0, 128],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    }),
    workspaceGitBuffer(['symbolic-ref', '--quiet', 'HEAD'], cwd, signal, {
      allowedExitCodes: [0, 1, 128],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    }),
  ])
  const rawHead = headRes.code === 0 ? headRes.stdout.toString('utf8').trim() : ''
  const headOid = isValidOid(rawHead) ? rawHead : null
  const symbolicRef =
    symFullRes.code === 0 ? symFullRes.stdout.toString('utf8').trim() || null : null
  const branch =
    symbolicRef && symbolicRef.startsWith('refs/heads/')
      ? symbolicRef.slice('refs/heads/'.length)
      : null
  return {
    branch,
    symbolicRef,
    headOid,
    detachedShort: !branch && headOid ? shortOid(headOid) : null,
  }
}

export async function readLocalBranchOid(
  cwd: string,
  branchName: string,
  signal: AbortSignal,
): Promise<string | null> {
  const ref = `refs/heads/${branchName}`
  const res = await workspaceGitBuffer(
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    cwd,
    signal,
    {
      allowedExitCodes: [0, 128],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    },
  )
  if (res.code !== 0) return null
  const oid = res.stdout.toString('utf8').trim()
  return isValidOid(oid) ? oid : null
}

export async function readTreeOid(
  cwd: string,
  commitOid: string,
  signal: AbortSignal,
): Promise<string | null> {
  const res = await workspaceGitBuffer(
    ['rev-parse', '--verify', `${commitOid}^{tree}`],
    cwd,
    signal,
    {
      allowedExitCodes: [0, 128],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    },
  )
  if (res.code !== 0) return null
  const oid = res.stdout.toString('utf8').trim()
  return isValidOid(oid) ? oid : null
}

/** Fail-closed ancestry check: exit 0 -> true, exit 1 -> false, exit 128/error -> throws. */
export async function isCommitAncestorStrict(
  cwd: string,
  ancestorOid: string,
  descendantOid: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (ancestorOid === descendantOid) return true
  const res = await workspaceGitBuffer(
    ['merge-base', '--is-ancestor', '--end-of-options', ancestorOid, descendantOid],
    cwd,
    signal,
    {
      allowedExitCodes: [0, 1],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    },
  )
  return res.code === 0
}

/** Fail-closed natural merge-base check: exit 0 -> OID, exit 1 (unrelated) -> null, error -> throws. */
export async function readNaturalMergeBaseStrict(
  cwd: string,
  leftOid: string,
  rightOid: string,
  signal: AbortSignal,
): Promise<string | null> {
  const res = await workspaceGitBuffer(
    ['merge-base', '--end-of-options', leftOid, rightOid],
    cwd,
    signal,
    {
      allowedExitCodes: [0, 1],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    },
  )
  if (res.code === 1) return null
  const oid = res.stdout.toString('utf8').trim()
  return isValidOid(oid) ? oid : null
}

/** Fail-closed ahead/behind count: throws on Git error instead of masking as 0/0. */
export async function readAheadBehindStrict(
  cwd: string,
  baseOid: string,
  headOid: string,
  signal: AbortSignal,
): Promise<{ ahead: number; behind: number }> {
  const res = await workspaceGitBuffer(
    ['rev-list', '--left-right', '--count', `${baseOid}...${headOid}`],
    cwd,
    signal,
    {
      allowedExitCodes: [0],
      maxOutputBytes: 4096,
      timeoutMs: INSPECT_TIMEOUT_MS,
    },
  )
  const [behindRaw, aheadRaw] = res.stdout.toString('utf8').trim().split(/\s+/u)
  const behind = Number.parseInt(behindRaw ?? '', 10)
  const ahead = Number.parseInt(aheadRaw ?? '', 10)
  if (!Number.isInteger(behind) || behind < 0 || !Number.isInteger(ahead) || ahead < 0) {
    throw new SessionWorktreeError('INTERNAL', 'Could not parse ahead/behind commit counts.')
  }
  return { ahead, behind }
}

/**
 * Reads working-tree status with per-cwd driver isolation and explicit `--untracked-files=all`
 * so repo `status.showUntrackedFiles=no` never hides new files or collapses new directories.
 */
export async function readPorcelainStatus(
  cwd: string,
  driverDisableArgs: readonly string[],
  signal: AbortSignal,
  ignoreSubmodules: 'none' | 'dirty' = 'none',
  timeoutMs = INSPECT_TIMEOUT_MS,
): Promise<ParsedPorcelainCounts> {
  const res = await workspaceGitBuffer(
    [
      ...driverDisableArgs,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      `--ignore-submodules=${ignoreSubmodules}`,
    ],
    cwd,
    signal,
    {
      maxOutputBytes: 2 * 1024 * 1024,
      timeoutMs,
    },
  )
  return parsePorcelainV1Z(res.stdout)
}

async function isFilterConfiguredInScope(
  cwd: string,
  filterName: string,
  signal: AbortSignal,
  configFile?: string,
): Promise<boolean> {
  const [cleanRes, processRes, requiredRes] = await Promise.all([
    readGitConfigKeyStrict(cwd, `filter.${filterName}.clean`, signal, configFile),
    readGitConfigKeyStrict(cwd, `filter.${filterName}.process`, signal, configFile),
    readGitConfigKeyStrict(cwd, `filter.${filterName}.required`, signal, configFile),
  ])
  return (
    (cleanRes.found && cleanRes.value.length > 0) ||
    (processRes.found && processRes.value.length > 0) ||
    (requiredRes.found && requiredRes.value.toLowerCase() === 'true')
  )
}

export const SPARSE_OUT_OF_CONE_COMMIT_BLOCK_REASON =
  'Some changed files lie outside this worktree’s sparse-checkout scope. Clean them up, commit in Terminal, or run git sparse-checkout add first.'

/**
 * Zero-write preflight checking whether `git add -A --` would be rejected due to modified or
 * untracked files lying outside the worktree's active sparse-checkout definition.
 */
export async function detectOutOfConeSparseAddRejection(
  worktreeRoot: string,
  driverDisableArgs: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  const res = await workspaceGitBuffer(
    [...driverDisableArgs, 'add', '--dry-run', '-A', '--'],
    worktreeRoot,
    signal,
    {
      allowedExitCodes: [0, 1],
      maxOutputBytes: 2 * 1024 * 1024,
      timeoutMs: INSPECT_TIMEOUT_MS,
    },
  )
  return res.code !== 0
}

/**
 * Checks whether any candidate path requires an active Git content filter (`clean`, `process`,
 * or `required=true` in local/worktree or user global config), preventing offline safe-mode
 * commits from silently storing raw unfiltered bytes (e.g. Git LFS or git-crypt).
 */
export async function detectRequiredContentFilter(
  cwd: string,
  candidatePaths: readonly string[],
  signal: AbortSignal,
): Promise<string | null> {
  if (candidatePaths.length === 0) return null
  const filterNames = new Set<string>()
  for (let offset = 0; offset < candidatePaths.length; offset += CHECK_ATTR_BATCH_SIZE) {
    signal.throwIfAborted()
    const batch = candidatePaths.slice(offset, offset + CHECK_ATTR_BATCH_SIZE)
    // oxlint-disable-next-line no-await-in-loop -- Bounded 2048-path batches checking Git filter attributes.
    const res = await workspaceGitBuffer(['check-attr', '--stdin', '-z', 'filter'], cwd, signal, {
      stdin: `${batch.join('\0')}\0`,
      maxOutputBytes: 1024 * 1024,
      timeoutMs: INSPECT_TIMEOUT_MS,
    })
    const tokens = res.stdout.toString('utf8').split('\0')
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const value = tokens[i + 2]
      if (value && value !== 'unspecified' && value !== 'unset' && value !== 'set') {
        filterNames.add(value)
      }
    }
  }
  if (filterNames.size === 0) return null

  const existingUserConfigs: string[] = []
  for (const configPath of orderedUserGitConfigPaths()) {
    signal.throwIfAborted()
    // oxlint-disable-next-line no-await-in-loop -- Bounded 1-2 user config paths.
    if (await fileExists(configPath)) {
      existingUserConfigs.push(configPath)
    }
  }

  for (const filterName of filterNames) {
    signal.throwIfAborted()
    // oxlint-disable-next-line no-await-in-loop -- Usually 0-1 unique filter names per repo.
    if (await isFilterConfiguredInScope(cwd, filterName, signal)) {
      return filterName
    }
    for (const configPath of existingUserConfigs) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Bounded 1-2 user global config files checked read-only.
      if (await isFilterConfiguredInScope(cwd, filterName, signal, configPath)) {
        return filterName
      }
    }
  }
  return null
}

/**
 * Checks whether any path being materialized into Main declares a custom Git `working-tree-encoding`
 * attribute (e.g. UTF-16 / Shift-JIS). Since safe checkout writes raw UTF-8 blob bytes directly,
 * fail closed before modifying disk so Git in Terminal can perform encoding conversions.
 */
async function detectWorkingTreeEncodingAttribute(
  cwd: string,
  candidatePaths: readonly string[],
  signal: AbortSignal,
): Promise<{ path: string; encoding: string } | null> {
  if (candidatePaths.length === 0) return null
  for (let offset = 0; offset < candidatePaths.length; offset += CHECK_ATTR_BATCH_SIZE) {
    signal.throwIfAborted()
    const batch = candidatePaths.slice(offset, offset + CHECK_ATTR_BATCH_SIZE)
    // oxlint-disable-next-line no-await-in-loop -- Bounded 2048-path batches checking working-tree-encoding.
    const res = await workspaceGitBuffer(
      ['check-attr', '--stdin', '-z', 'working-tree-encoding'],
      cwd,
      signal,
      {
        stdin: `${batch.join('\0')}\0`,
        maxOutputBytes: 1024 * 1024,
        timeoutMs: INSPECT_TIMEOUT_MS,
      },
    )
    const tokens = res.stdout.toString('utf8').split('\0')
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const filePath = tokens[i]
      const value = tokens[i + 2]
      if (filePath && value && value !== 'unspecified' && value !== 'unset' && value !== 'set') {
        return { path: filePath, encoding: value }
      }
    }
  }
  return null
}

/** Reads latest commit subject without invoking any GPG/SSH signature verification binary. */
export async function readLatestSubject(
  cwd: string,
  baseOid: string | null,
  headOid: string | null,
  fallback: string,
  signal: AbortSignal,
): Promise<string> {
  if (!headOid) return sanitizeCommitDefault(fallback)
  try {
    const args = baseOid
      ? [
          '-c',
          'log.showSignature=false',
          'log',
          '-1',
          '--no-show-signature',
          '--format=%s',
          `${baseOid}..${headOid}`,
        ]
      : [
          '-c',
          'log.showSignature=false',
          'log',
          '-1',
          '--no-show-signature',
          '--format=%s',
          headOid,
        ]
    const res = await workspaceGitBuffer(args, cwd, signal, {
      allowedExitCodes: [0, 128],
      maxOutputBytes: 8192,
      timeoutMs: 3_000,
    })
    const subject = res.code === 0 ? res.stdout.toString('utf8').trim() : ''
    return sanitizeCommitDefault(subject || fallback)
  } catch {
    return sanitizeCommitDefault(fallback)
  }
}

/**
 * Three-way merge preflight via `git merge-tree --write-tree --no-messages -z` (Git >= 2.38).
 * When `readOnlyPreview` is true, isolates writes to a temporary `GIT_OBJECT_DIRECTORY` with
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES` so inspect/conflict previews write ZERO objects into `.git/objects`.
 */
export async function runMergeTreePreflight(input: {
  mainRoot: string
  gitCommonDir: string
  baseOid: string
  worktreeHeadOid: string
  driverDisableArgs: readonly string[]
  signal: AbortSignal
  readOnlyPreview: boolean
  mergeBaseOid?: string | undefined
}): Promise<MergeTreePreflight | MergeTreeConflict> {
  const {
    mainRoot,
    gitCommonDir,
    baseOid,
    worktreeHeadOid,
    driverDisableArgs,
    signal,
    readOnlyPreview,
    mergeBaseOid,
  } = input
  const tmpObjDir = readOnlyPreview
    ? await mkdtemp(join(tmpdir(), 'pact-merge-preview-'))
    : undefined
  try {
    const res = await workspaceGitBuffer(
      [
        ...driverDisableArgs,
        'merge-tree',
        '--write-tree',
        '--no-messages',
        '-z',
        ...(mergeBaseOid ? [`--merge-base=${mergeBaseOid}`] : []),
        baseOid,
        worktreeHeadOid,
      ],
      mainRoot,
      signal,
      {
        allowedExitCodes: [0, 1],
        maxOutputBytes: 256 * 1024,
        timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
        ...(tmpObjDir
          ? {
              env: {
                GIT_OBJECT_DIRECTORY: tmpObjDir,
                GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitCommonDir, 'objects'),
              },
            }
          : {}),
      },
    )
    const { treeOid, conflictPaths } = parseMergeTreeOutputZ(res.stdout)
    if (res.code === 0 && isValidOid(treeOid)) {
      return { ok: true, treeOid }
    }
    return { ok: false, conflictPaths }
  } catch (error) {
    if (
      error instanceof Error &&
      /output exceeded|maxBuffer|exceeded/iu.test(error.message) &&
      !signal.aborted
    ) {
      return { ok: false, conflictPaths: [] }
    }
    throw error
  } finally {
    if (tmpObjDir) {
      await rm(tmpObjDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

async function readTreeDiffEntries(
  mainRoot: string,
  oldOid: string,
  newOid: string,
  signal: AbortSignal,
): Promise<RawTreeDiffEntry[]> {
  const res = await workspaceGitBuffer(
    ['diff-tree', '-r', '-z', '--no-renames', '--raw', oldOid, newOid],
    mainRoot,
    signal,
    {
      maxOutputBytes: 4 * 1024 * 1024,
      timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
    },
  )
  const tokens = res.stdout.toString('utf8').split('\0')
  const entries: RawTreeDiffEntry[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]
    const relPath = tokens[i + 1]
    if (!meta || !relPath) break
    // Format: ":<oldMode> <newMode> <oldOid> <newOid> <status>"
    const trimmed = meta.startsWith(':') ? meta.slice(1) : meta
    const parts = trimmed.split(/\s+/u)
    const oldMode = parts[0] ?? ''
    const newMode = parts[1] ?? ''
    const entryOldOid = parts[2] ?? ''
    const entryNewOid = parts[3] ?? ''
    const rawStatus = parts[4] ?? ''
    const statusChar = rawStatus[0]
    if (statusChar !== 'A' && statusChar !== 'D' && statusChar !== 'M' && statusChar !== 'T') {
      throw new SessionWorktreeError(
        'CONFLICT',
        `Unsupported tree transition status (${rawStatus || 'unknown'}) for “${relPath}”.`,
      )
    }
    validateSafeRelativePath(relPath)
    if (oldMode === '160000' || newMode === '160000') {
      throw new SessionWorktreeError(
        'CONFLICT',
        `Submodule entry “${relPath}” changed. Merge or undo submodule changes in Terminal.`,
      )
    }
    entries.push({
      oldMode,
      newMode,
      oldOid: entryOldOid,
      newOid: entryNewOid,
      status: statusChar,
      path: relPath,
    })
  }
  return entries
}

interface DeletedEntryRecord {
  relPath: string
  parentLower: string
  baseLower: string
  parentDirInode: string | null
  dev: number
  ino: number
  consumed: boolean
}

/**
 * Verifies that transitioning `mainRoot` from `oldOid` to `newOid` will not collide with any
 * untracked or gitignored file/directory, matching case-aliases strictly by parent directory
 * + directory entry name (never global inode matching, eliminating hardlink bypasses) and
 * enforcing `--literal-pathspecs` + per-iteration `signal.throwIfAborted()`.
 */
async function assertNoCollidingLocalPathsInMain(
  mainRoot: string,
  entries: readonly RawTreeDiffEntry[],
  signal: AbortSignal,
): Promise<{ caseAliasDeletes: ReadonlySet<string> }> {
  const deletedRecords: DeletedEntryRecord[] = []
  const deletedByParentAndBase = new Map<string, DeletedEntryRecord[]>()
  const deletedExactFileMap = new Map<string, DeletedEntryRecord>()
  const deletedAncestorDirs = new Set<string>()
  const deletedAncestorDirInodes = new Set<string>()
  const parentDirInodeCache = new Map<string, string | null>()

  const getDirInode = async (relDir: string): Promise<string | null> => {
    if (parentDirInodeCache.has(relDir)) return parentDirInodeCache.get(relDir) ?? null
    try {
      const st = await lstat(relDir === '.' ? mainRoot : join(mainRoot, relDir))
      const val = st.isDirectory() ? `${st.dev}:${st.ino}` : null
      parentDirInodeCache.set(relDir, val)
      return val
    } catch {
      parentDirInodeCache.set(relDir, null)
      return null
    }
  }

  for (const entry of entries) {
    signal.throwIfAborted()
    if (entry.status !== 'D') continue
    const fullPath = join(mainRoot, entry.path)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Sequential deadline-checked preflight scan.
      const st = await lstat(fullPath)
      if (!st.isDirectory()) {
        const relParent = dirname(entry.path)
        // oxlint-disable-next-line no-await-in-loop -- Cached per parent directory.
        const parentDirInode = await getDirInode(relParent)
        const rec: DeletedEntryRecord = {
          relPath: entry.path,
          parentLower: relParent.toLowerCase(),
          baseLower: basename(entry.path).toLowerCase(),
          parentDirInode,
          dev: st.dev,
          ino: st.ino,
          consumed: false,
        }
        deletedRecords.push(rec)
        deletedExactFileMap.set(entry.path, rec)
        const lookupKey = `${rec.parentLower}\0${rec.baseLower}`
        const list = deletedByParentAndBase.get(lookupKey) ?? []
        list.push(rec)
        deletedByParentAndBase.set(lookupKey, list)
      }
    } catch (err) {
      const code = readErrnoCode(err)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
    }

    let parent = dirname(entry.path)
    while (parent && parent !== '.' && !deletedAncestorDirs.has(parent)) {
      signal.throwIfAborted()
      deletedAncestorDirs.add(parent)
      // oxlint-disable-next-line no-await-in-loop -- Cached per ancestor directory.
      const dirInode = await getDirInode(parent)
      if (dirInode) deletedAncestorDirInodes.add(dirInode)
      parent = dirname(parent)
    }
  }

  const caseAliasDeletes = new Set<string>()
  const checkedParents = new Set<string>()
  const readdirCache = new Map<string, Set<string> | null>()

  const getActualDirEntries = async (relDir: string): Promise<Set<string> | null> => {
    if (readdirCache.has(relDir)) return readdirCache.get(relDir) ?? null
    try {
      const names = await readdir(relDir === '.' ? mainRoot : join(mainRoot, relDir))
      const set = new Set(names)
      readdirCache.set(relDir, set)
      return set
    } catch {
      readdirCache.set(relDir, null)
      return null
    }
  }

  for (const entry of entries) {
    signal.throwIfAborted()
    if (entry.status !== 'A') continue
    const relPath = entry.path
    const fullPath = join(mainRoot, relPath)
    let targetStat: Awaited<ReturnType<typeof lstat>> | undefined
    try {
      // oxlint-disable-next-line no-await-in-loop -- Sequential deadline-checked collision scan.
      targetStat = await lstat(fullPath)
    } catch (err) {
      const code = readErrnoCode(err)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
    }

    if (targetStat) {
      if (!targetStat.isDirectory()) {
        // Legal ONLY if this exact directory entry is a case-alias of an unconsumed deleted tracked file
        // in the SAME parent directory (same dir inode + same lowercase basename + same dev:ino).
        const relParent = dirname(relPath)
        const baseName = basename(relPath)
        // oxlint-disable-next-line no-await-in-loop -- Cached parent lookup.
        const [parentInode, actualNames] = await Promise.all([
          getDirInode(relParent),
          getActualDirEntries(relParent),
        ])
        const lookupKey = `${relParent.toLowerCase()}\0${baseName.toLowerCase()}`
        const candidates = deletedByParentAndBase.get(lookupKey) ?? []
        const match = candidates.find(
          (cand) =>
            !cand.consumed &&
            cand.dev === targetStat.dev &&
            cand.ino === targetStat.ino &&
            (cand.parentDirInode === null ||
              parentInode === null ||
              cand.parentDirInode === parentInode) &&
            (!actualNames || actualNames.has(basename(cand.relPath))),
        )
        if (!match) {
          throw new SessionWorktreeError(
            'CONFLICT',
            `Main directory already has a local or ignored file at “${relPath}” that would be overwritten. Move or back it up before continuing.`,
          )
        }
        match.consumed = true
        caseAliasDeletes.add(match.relPath)
      } else {
        const dirInodeKey = `${targetStat.dev}:${targetStat.ino}`
        const isTrackedDeletedDir =
          deletedAncestorDirs.has(relPath) || deletedAncestorDirInodes.has(dirInodeKey)
        if (!isTrackedDeletedDir) {
          throw new SessionWorktreeError(
            'CONFLICT',
            `Main directory already has a local directory at “${relPath}” that would be overwritten. Move or back it up before continuing.`,
          )
        }
        let othersOut: Buffer
        try {
          // oxlint-disable-next-line no-await-in-loop -- Literal pathspec check only for tracked dir->file replacement.
          const lsOthers = await workspaceGitBuffer(
            ['--literal-pathspecs', 'ls-files', '--others', '--directory', '-z', '--', relPath],
            mainRoot,
            signal,
            { maxOutputBytes: 64 * 1024, timeoutMs: INSPECT_TIMEOUT_MS },
          )
          othersOut = lsOthers.stdout
        } catch {
          throw new SessionWorktreeError(
            'CONFLICT',
            `Main directory has untracked or ignored files inside “${relPath}” that would be overwritten. Move or back them up before continuing.`,
          )
        }
        if (othersOut.length > 0) {
          throw new SessionWorktreeError(
            'CONFLICT',
            `Main directory has untracked or ignored files inside “${relPath}” that would be overwritten. Move or back them up before continuing.`,
          )
        }
      }
    }

    let parent = dirname(relPath)
    while (parent && parent !== '.' && !checkedParents.has(parent)) {
      signal.throwIfAborted()
      checkedParents.add(parent)
      try {
        // oxlint-disable-next-line no-await-in-loop -- Check ancestor segments for non-directory files blocking new paths.
        const st = await lstat(join(mainRoot, parent))
        if (!st.isDirectory()) {
          const exactDel = deletedExactFileMap.get(parent)
          const parentDir = dirname(parent)
          const lookupKey = `${parentDir.toLowerCase()}\0${basename(parent).toLowerCase()}`
          const caseMatches = deletedByParentAndBase.get(lookupKey) ?? []
          const isDeletedTrackedFile =
            (exactDel !== undefined && exactDel.dev === st.dev && exactDel.ino === st.ino) ||
            caseMatches.some((cand) => cand.dev === st.dev && cand.ino === st.ino)
          if (!isDeletedTrackedFile) {
            throw new SessionWorktreeError(
              'CONFLICT',
              `Main directory has a local or ignored file at “${parent}” blocking “${relPath}”. Move or back it up before continuing.`,
            )
          }
        }
      } catch (err) {
        if (err instanceof SessionWorktreeError) throw err
        const code = readErrnoCode(err)
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
      }
      parent = dirname(parent)
    }
  }

  void deletedRecords
  return { caseAliasDeletes }
}

async function readBlobBytes(cwd: string, blobOid: string, signal: AbortSignal): Promise<Buffer> {
  const res = await workspaceGitBuffer(['cat-file', 'blob', blobOid], cwd, signal, {
    maxOutputBytes: 64 * 1024 * 1024,
    timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  })
  return res.stdout
}

/**
 * Installs a newly added file/symlink atomically WITHOUT overwriting any existing file/symlink
 * (kernel-atomic `link()` / `O_CREAT | O_EXCL` / `symlink()`). Eliminates the `lstat -> write`
 * TOCTOU window where a concurrent build process could create a gitignored file right before write.
 */
async function installNewEntryNoOverwrite(
  mainRoot: string,
  relPath: string,
  gitMode: string,
  bytes: Buffer,
  signal: AbortSignal,
  onDiskMutated?: () => void,
): Promise<void> {
  signal.throwIfAborted()
  const fullPath = join(mainRoot, relPath)
  const parentDir = dirname(fullPath)
  await mkdir(parentDir, { recursive: true })
  if (gitMode === '120000') {
    await symlink(bytes.toString('utf8'), fullPath)
    onDiskMutated?.()
    return
  }
  const fileMode = gitMode === '100755' ? 0o755 : 0o644
  const tmpPath = join(
    parentDir,
    `.pact-delivery-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  )
  try {
    await writeFile(tmpPath, bytes, { mode: fileMode })
    if (process.platform !== 'win32') {
      await chmod(tmpPath, fileMode).catch(() => undefined)
    }
    try {
      await link(tmpPath, fullPath)
      onDiskMutated?.()
      return
    } catch (linkErr) {
      const code = readErrnoCode(linkErr)
      if (code === 'EEXIST') {
        throw new SessionWorktreeError(
          'CONFLICT',
          `A local or ignored file appeared at “${relPath}” during checkout. No local file was overwritten.`,
        )
      }
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') {
        throw linkErr
      }
    }
    // Fallback for filesystems disallowing hardlinks: O_CREAT | O_EXCL is also kernel-atomic.
    const handle = await open(
      fullPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      fileMode,
    )
    onDiskMutated?.()
    try {
      await handle.writeFile(bytes)
    } catch (writeErr) {
      await handle.close().catch(() => undefined)
      await unlink(fullPath).catch(() => undefined)
      throw writeErr
    }
    await handle.close()
  } catch (err) {
    if (err instanceof SessionWorktreeError) throw err
    if (readErrnoCode(err) === 'EEXIST') {
      throw new SessionWorktreeError(
        'CONFLICT',
        `A local or ignored file appeared at “${relPath}” during checkout. No local file was overwritten.`,
      )
    }
    throw err
  } finally {
    await unlink(tmpPath).catch(() => undefined)
  }
}

async function replaceExistingEntryAtomic(
  mainRoot: string,
  relPath: string,
  gitMode: string,
  bytes: Buffer,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const fullPath = join(mainRoot, relPath)
  const parentDir = dirname(fullPath)
  const tmpPath = join(
    parentDir,
    `.pact-delivery-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  )
  try {
    if (gitMode === '120000') {
      await symlink(bytes.toString('utf8'), tmpPath)
      await rename(tmpPath, fullPath)
      return
    }
    let fileMode = gitMode === '100755' ? 0o755 : 0o644
    if (process.platform !== 'win32') {
      try {
        const oldStat = await lstat(fullPath)
        if (!oldStat.isSymbolicLink() && oldStat.isFile()) {
          const existingMode = oldStat.mode & 0o777
          fileMode =
            gitMode === '100755'
              ? existingMode | ((existingMode & 0o444) >> 2)
              : existingMode & ~0o111
        }
      } catch {
        // Keep Git default mode if existing file cannot be stat'd.
      }
    }
    await writeFile(tmpPath, bytes, { mode: fileMode | 0o200 })
    if (process.platform !== 'win32') {
      await chmod(tmpPath, fileMode).catch(() => undefined)
    }
    await rename(tmpPath, fullPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

interface ProtectedDirMatcher {
  readonly exact: ReadonlySet<string>
  readonly lower: ReadonlySet<string>
}

function buildProtectedDirMatcher(
  repoPrefixes: readonly string[] | undefined,
): ProtectedDirMatcher {
  const exact = new Set<string>()
  const lower = new Set<string>()
  if (!repoPrefixes) return { exact, lower }
  for (const repoPrefix of repoPrefixes) {
    if (!repoPrefix) continue
    const trimmed = repoPrefix.endsWith('/') ? repoPrefix.slice(0, -1) : repoPrefix
    if (!trimmed) continue
    let acc = ''
    for (const part of trimmed.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${part}` : part
      exact.add(acc)
      lower.add(acc.toLowerCase())
    }
  }
  return { exact, lower }
}

function isProtectedProjectDir(relDir: string, matcher: ProtectedDirMatcher): boolean {
  if (matcher.exact.size === 0) return false
  if (matcher.exact.has(relDir)) return true
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return matcher.lower.has(relDir.toLowerCase())
  }
  return false
}

async function pruneEmptyParentsUnderRoot(
  mainRoot: string,
  relDirs: Iterable<string>,
  signal?: AbortSignal,
  protectedDirs?: ProtectedDirMatcher,
): Promise<void> {
  const sorted = [...new Set(relDirs)]
    .filter((d) => d && d !== '.')
    .toSorted((a, b) => b.split('/').length - a.split('/').length)
  for (const dir of sorted) {
    let current = dir
    while (current && current !== '.') {
      if (protectedDirs && isProtectedProjectDir(current, protectedDirs)) {
        break
      }
      signal?.throwIfAborted()
      try {
        // oxlint-disable-next-line no-await-in-loop -- Deepest-first empty-dir cleanup; ENOTEMPTY safely preserves local/ignored files.
        await rmdir(join(mainRoot, current))
      } catch {
        break
      }
      current = dirname(current)
    }
  }
}

interface AppliedDiskRecord {
  entry: RawTreeDiffEntry
  phase: 'deleted' | 'added' | 'modified' | 'type_changed'
}

/**
 * Safely applies `oldOid -> newOid` on `mainRoot` (index, working tree, and local branch ref)
 * WITHOUT `git reset --hard` or `git read-tree -u`:
 * - Protects gitignored/untracked files with same-parent case-alias verification + kernel-atomic
 *   `link()`/`O_EXCL`/`symlink()` installation.
 * - Verifies `symbolic-ref HEAD === refs/heads/<baseRef>` and clean checkout before writing and before CAS.
 * - Persists durable intent via `onBeforeFirstWrite()` before the first disk mutation.
 * - On failure, inspects actual Git state under a fresh 5s recovery budget before compensating
 *   (never reverses a CAS that already landed; preserves recovery record on divergence).
 */
export async function applySafeMainCheckoutTransition(input: {
  mainRoot: string
  protectedRepoPrefixes?: readonly string[]
  baseRef: string
  oldOid: string
  newOid: string
  driverDisableArgs: readonly string[]
  signal: AbortSignal
  onBeforeFirstWrite: () => void
  onRecoveryClearPending: () => void
}): Promise<{ outcome: 'landed' }> {
  const {
    mainRoot,
    protectedRepoPrefixes,
    baseRef,
    oldOid,
    newOid,
    driverDisableArgs,
    signal,
    onBeforeFirstWrite,
    onRecoveryClearPending,
  } = input
  const targetRef = `refs/heads/${baseRef}`
  const protectedDirs = buildProtectedDirMatcher(protectedRepoPrefixes)

  // 1. Re-verify Main branch binding, HEAD OID, sparse-checkout mode, and zero uncommitted changes.
  const [headBefore, statusBefore, mainSparseRes] = await Promise.all([
    readHeadAndBranch(mainRoot, signal),
    readPorcelainStatus(mainRoot, driverDisableArgs, signal, 'none'),
    workspaceGitBuffer(['config', '--bool', 'core.sparseCheckout'], mainRoot, signal, {
      allowedExitCodes: [0, 1],
      maxOutputBytes: 1024,
      timeoutMs: INSPECT_TIMEOUT_MS,
    }),
  ])
  if (mainSparseRes.code === 0 && mainSparseRes.stdout.toString('utf8').trim() === 'true') {
    throw new SessionWorktreeError(
      'CONFLICT',
      'Main directory uses Git sparse-checkout. Merge or undo in Terminal so Git applies your sparse-checkout rules safely.',
    )
  }
  if (headBefore.symbolicRef !== targetRef || headBefore.headOid !== oldOid) {
    throw new SessionWorktreeError(
      'CONFLICT',
      `Main directory changed concurrently (expected clean checkout on ${baseRef} at ${shortOid(oldOid)}). Recheck and try again.`,
    )
  }
  if (statusBefore.total > 0) {
    throw new SessionWorktreeError(
      'CONFLICT',
      `Main directory has ${statusBefore.total} uncommitted change${statusBefore.total === 1 ? '' : 's'}. Clean it before continuing.`,
    )
  }

  // 2. Compute exact tree diff and run zero-write encoding, anchor, and collision guards.
  const entries = await readTreeDiffEntries(mainRoot, oldOid, newOid, signal)
  if (protectedDirs.exact.size > 0) {
    for (const entry of entries) {
      if (entry.status !== 'D' && isProtectedProjectDir(entry.path, protectedDirs)) {
        throw new SessionWorktreeError(
          'CONFLICT',
          `Delivery cannot replace the registered Project directory “${entry.path}” with a file or symbolic link.`,
        )
      }
    }
  }
  const writtenPaths = entries.filter((e) => e.status !== 'D').map((e) => e.path)
  const customEncoding = await detectWorkingTreeEncodingAttribute(mainRoot, writtenPaths, signal)
  if (customEncoding) {
    throw new SessionWorktreeError(
      'CONFLICT',
      `File “${customEncoding.path}” uses a custom Git working-tree-encoding (${customEncoding.encoding}). Merge or undo in Terminal so Git can apply encoding conversions.`,
    )
  }
  await assertNoCollidingLocalPathsInMain(mainRoot, entries, signal)

  // 3. Re-verify HEAD binding right before persisting intent & mutating disk.
  const headPreWrite = await readHeadAndBranch(mainRoot, signal)
  if (headPreWrite.symbolicRef !== targetRef || headPreWrite.headOid !== oldOid) {
    throw new SessionWorktreeError(
      'CONFLICT',
      `Main directory switched away from ${baseRef} before checkout update. Recheck and try again.`,
    )
  }

  // Persist durable pending delivery intent BEFORE first disk mutation.
  onBeforeFirstWrite()

  const applied: AppliedDiskRecord[] = []
  let diskMutated = false
  const candidateEmptyDirs = new Set<string>()

  try {
    // Phase A: Delete D entries and old targets of T (type-change) entries.
    for (const entry of entries) {
      signal.throwIfAborted()
      if (entry.status !== 'D' && entry.status !== 'T') continue
      const fullPath = join(mainRoot, entry.path)
      // oxlint-disable-next-line no-await-in-loop -- Sequential ordered tree apply.
      const st = await lstat(fullPath)
      if (st.isDirectory()) {
        throw new SessionWorktreeError(
          'CONFLICT',
          `Expected file at “${entry.path}” in Main directory but found a directory.`,
        )
      }
      // oxlint-disable-next-line no-await-in-loop -- Unlink tracked entry being deleted or type-replaced.
      await unlink(fullPath)
      diskMutated = true
      applied.push({ entry, phase: 'deleted' })
      if (entry.status === 'D') {
        const parent = dirname(entry.path)
        if (parent && parent !== '.') candidateEmptyDirs.add(parent)
      }
    }

    if (candidateEmptyDirs.size > 0) {
      await pruneEmptyParentsUnderRoot(mainRoot, candidateEmptyDirs, signal, protectedDirs)
    }

    // Phase B: Kernel-atomic no-overwrite install for A entries and new targets of T entries.
    for (const entry of entries) {
      signal.throwIfAborted()
      if (entry.status !== 'A' && entry.status !== 'T') continue
      // oxlint-disable-next-line no-await-in-loop -- Read exact target blob from Git object store.
      const bytes = await readBlobBytes(mainRoot, entry.newOid, signal)
      // oxlint-disable-next-line no-await-in-loop -- Kernel-atomic link()/O_EXCL/symlink() refuses overwriting newly appeared ignored files.
      await installNewEntryNoOverwrite(mainRoot, entry.path, entry.newMode, bytes, signal, () => {
        diskMutated = true
      })
      applied.push({ entry, phase: entry.status === 'A' ? 'added' : 'type_changed' })
    }

    // Phase C: Atomic temp+rename for M entries.
    for (const entry of entries) {
      signal.throwIfAborted()
      if (entry.status !== 'M') continue
      // oxlint-disable-next-line no-await-in-loop -- Read exact target blob.
      const bytes = await readBlobBytes(mainRoot, entry.newOid, signal)
      // oxlint-disable-next-line no-await-in-loop -- Atomic replace of tracked modified file.
      await replaceExistingEntryAtomic(mainRoot, entry.path, entry.newMode, bytes, signal)
      diskMutated = true
      applied.push({ entry, phase: 'modified' })
    }

    // Phase D: Verify HEAD is STILL bound to targetRef at oldOid, then update index (NO `-u`!).
    const headBeforeIndex = await readHeadAndBranch(mainRoot, signal)
    if (headBeforeIndex.symbolicRef !== targetRef || headBeforeIndex.headOid !== oldOid) {
      throw new SessionWorktreeError(
        'CONFLICT',
        `Main directory switched branches while applying checkout update.`,
      )
    }
    // Use `--reset` without `-u` so sparse-checkout SKIP_WORKTREE bits are preserved cleanly
    // while never touching working-tree or gitignored files on disk.
    await workspaceGitBuffer(
      [
        ...DURABLE_GIT_WRITE_ARGS,
        ...SAFE_WRITE_CONFIG_ARGS,
        ...driverDisableArgs,
        'read-tree',
        '--reset',
        newOid,
      ],
      mainRoot,
      signal,
      { timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS },
    )

    // Phase E: Final symbolic HEAD check + atomic CAS ref publication.
    const headBeforeRef = await readHeadAndBranch(mainRoot, signal)
    if (headBeforeRef.symbolicRef !== targetRef) {
      throw new SessionWorktreeError(
        'CONFLICT',
        `Main directory switched branches before updating ${baseRef}.`,
      )
    }
    await workspaceGitBuffer(
      [
        ...DURABLE_GIT_WRITE_ARGS,
        ...SAFE_WRITE_CONFIG_ARGS,
        'update-ref',
        targetRef,
        newOid,
        oldOid,
      ],
      mainRoot,
      signal,
      { timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS },
    )

    return { outcome: 'landed' }
  } catch (primaryError) {
    // Inspect actual Git state under a FRESH recovery AbortController before compensating.
    const recoveryController = new AbortController()
    const recoveryTimer = setTimeout(() => recoveryController.abort(), RECOVERY_TIMEOUT_MS)
    try {
      const [liveHead, liveBranchOid, liveStatus] = await Promise.all([
        readHeadAndBranch(mainRoot, recoveryController.signal),
        readLocalBranchOid(mainRoot, baseRef, recoveryController.signal),
        readPorcelainStatus(mainRoot, driverDisableArgs, recoveryController.signal, 'none'),
      ])

      // Case 1: CAS actually landed on disk (e.g., outer timeout fired right after update-ref exited).
      if (liveBranchOid === newOid) {
        if (
          liveHead.symbolicRef === targetRef &&
          liveHead.headOid === newOid &&
          liveStatus.total === 0
        ) {
          return { outcome: 'landed' }
        }
        throw new SessionWorktreeError(
          'WORKSPACE_RECOVERY_REQUIRED',
          `${baseRef} advanced to ${shortOid(newOid)}, but the Main working tree or index diverged. Inspect Main in Terminal before running more delivery operations.`,
        )
      }

      // Case 2: Ref is still at oldOid.
      if (liveBranchOid === oldOid) {
        if (!diskMutated) {
          if (liveHead.symbolicRef === targetRef && liveStatus.total === 0) {
            onRecoveryClearPending()
            throw primaryError
          }
          throw new SessionWorktreeError(
            'WORKSPACE_RECOVERY_REQUIRED',
            `Main directory state changed before checkout update settled. Inspect Main in Terminal before continuing.`,
          )
        }
        if (liveHead.symbolicRef !== targetRef) {
          throw new SessionWorktreeError(
            'WORKSPACE_RECOVERY_REQUIRED',
            `Main directory switched away from ${baseRef} mid-operation. Inspect Main in Terminal to recover.`,
          )
        }
        // Safe reverse rollback of ONLY our applied disk mutations (preserving any newly appeared ignored files!).
        const dirsToPrune = new Set<string>()
        for (let i = applied.length - 1; i >= 0; i -= 1) {
          recoveryController.signal.throwIfAborted()
          const rec = applied[i]!
          if (rec.phase === 'added') {
            // oxlint-disable-next-line no-await-in-loop -- Reverse only files added by this transition.
            await unlink(join(mainRoot, rec.entry.path)).catch(() => undefined)
            const p = dirname(rec.entry.path)
            if (p && p !== '.') dirsToPrune.add(p)
          } else if (rec.phase === 'type_changed') {
            // Only unlink new target of T when Phase B actually installed it.
            // oxlint-disable-next-line no-await-in-loop
            await unlink(join(mainRoot, rec.entry.path)).catch(() => undefined)
          }
        }
        if (dirsToPrune.size > 0) {
          await pruneEmptyParentsUnderRoot(
            mainRoot,
            dirsToPrune,
            recoveryController.signal,
            protectedDirs,
          )
        }
        for (let i = applied.length - 1; i >= 0; i -= 1) {
          recoveryController.signal.throwIfAborted()
          const rec = applied[i]!
          if (rec.phase === 'deleted') {
            // oxlint-disable-next-line no-await-in-loop -- Restore deleted tracked file via no-overwrite install.
            const oldBytes = await readBlobBytes(
              mainRoot,
              rec.entry.oldOid,
              recoveryController.signal,
            )
            // oxlint-disable-next-line no-await-in-loop
            await installNewEntryNoOverwrite(
              mainRoot,
              rec.entry.path,
              rec.entry.oldMode,
              oldBytes,
              recoveryController.signal,
            )
          } else if (rec.phase === 'modified') {
            // oxlint-disable-next-line no-await-in-loop -- Restore modified tracked file.
            const oldBytes = await readBlobBytes(
              mainRoot,
              rec.entry.oldOid,
              recoveryController.signal,
            )
            // oxlint-disable-next-line no-await-in-loop
            await replaceExistingEntryAtomic(
              mainRoot,
              rec.entry.path,
              rec.entry.oldMode,
              oldBytes,
              recoveryController.signal,
            )
          }
        }
        await workspaceGitBuffer(
          [
            ...DURABLE_GIT_WRITE_ARGS,
            ...SAFE_WRITE_CONFIG_ARGS,
            ...driverDisableArgs,
            'read-tree',
            '--reset',
            oldOid,
          ],
          mainRoot,
          recoveryController.signal,
          { timeoutMs: RECOVERY_TIMEOUT_MS },
        )
        const postRollbackStatus = await readPorcelainStatus(
          mainRoot,
          driverDisableArgs,
          recoveryController.signal,
          'none',
        )
        if (postRollbackStatus.total === 0) {
          onRecoveryClearPending()
          throw primaryError
        }
        throw new SessionWorktreeError(
          'WORKSPACE_RECOVERY_REQUIRED',
          `Checkout rollback left uncommitted state in Main directory. Inspect Main in Terminal before continuing.`,
        )
      }

      throw new SessionWorktreeError(
        'WORKSPACE_RECOVERY_REQUIRED',
        `${baseRef} moved to an unexpected commit while updating Main directory. Inspect Main in Terminal before continuing.`,
      )
    } catch (recoveryErr) {
      if (recoveryErr === primaryError) throw primaryError
      if (recoveryErr instanceof SessionWorktreeError) throw recoveryErr
      throw new SessionWorktreeError(
        'WORKSPACE_RECOVERY_REQUIRED',
        `Main directory update did not settle cleanly and could not be verified automatically. Inspect Main in Terminal before continuing.`,
      )
    } finally {
      clearTimeout(recoveryTimer)
    }
  }
}

async function readIndexStatSnapshot(gitDir: string): Promise<IndexStatSnapshot> {
  try {
    const st = await stat(join(gitDir, 'index'), { bigint: true })
    return {
      exists: true,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      atimeNs: st.atimeNs,
      mtimeNs: st.mtimeNs,
    }
  } catch (err) {
    if (readErrnoCode(err) === 'ENOENT') {
      return { exists: false, dev: 0n, ino: 0n, size: 0n, atimeNs: 0n, mtimeNs: 0n }
    }
    throw err
  }
}

function indexSnapshotsMatch(a: IndexStatSnapshot, b: IndexStatSnapshot): boolean {
  if (a.exists !== b.exists) return false
  if (!a.exists) return true
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs
}

/**
 * Publishes an offline commit in `worktreeRoot` using an isolated temporary `GIT_INDEX_FILE`
 * so any failure/cancel preserves the user's real partial staging intact, while acquiring the
 * leaf `sharedGitCommonDirLock` around ref publication (`checkoutLock -> commonDirLock -> child`).
 */
export async function publishIsolatedWorktreeCommit(input: {
  worktreeRoot: string
  worktreeGitDir: string
  gitCommonDir: string
  branchName: string
  headOid: string | null
  message: string
  author: ResolvedGitAuthor
  wtDriverDisableArgs: readonly string[]
  signal: AbortSignal
  validatePublishedTree?: (oldTreeOid: string, newTreeOid: string) => Promise<void>
  withSharedGitCommonDirLock: <T>(
    gitCommonDir: string,
    task: () => Promise<T>,
    signal: AbortSignal,
  ) => Promise<T>
}): Promise<string> {
  const {
    worktreeRoot,
    worktreeGitDir,
    gitCommonDir,
    branchName,
    headOid,
    message,
    author,
    wtDriverDisableArgs,
    signal,
    validatePublishedTree,
    withSharedGitCommonDirLock,
  } = input
  const targetRef = `refs/heads/${branchName}`
  const realIndexPath = join(worktreeGitDir, 'index')
  const indexBefore = await readIndexStatSnapshot(worktreeGitDir)
  const tmpDir = await mkdtemp(join(tmpdir(), 'pact-commit-index-'))
  const tempIndexPath = join(tmpDir, 'index')

  try {
    if (indexBefore.exists) {
      await copyFile(realIndexPath, tempIndexPath)
      // Preserve real index's floored second timestamp so Git's racy-git smudge check still
      // hashes same-second, same-byte-length edits even when copyFile crosses a second boundary.
      const atimeSec = Math.max(0, Number(indexBefore.atimeNs / 1_000_000_000n))
      const mtimeSec = Math.max(0, Number(indexBefore.mtimeNs / 1_000_000_000n))
      await utimes(tempIndexPath, atimeSec, mtimeSec)
    }

    const addRes = await workspaceGitBuffer(
      [...SAFE_WRITE_CONFIG_ARGS, ...wtDriverDisableArgs, 'add', '-A', '--'],
      worktreeRoot,
      signal,
      {
        env: { GIT_INDEX_FILE: tempIndexPath },
        allowedExitCodes: [0, 1],
        timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      },
    )
    if (addRes.code !== 0) {
      if (/sparse-checkout|outside of your sparse/iu.test(addRes.stderr)) {
        throw new SessionWorktreeError('CONFLICT', SPARSE_OUT_OF_CONE_COMMIT_BLOCK_REASON)
      }
      throw new Error(addRes.stderr || `Git command exited with code ${addRes.code}.`)
    }

    const writeTreeRes = await workspaceGitBuffer(
      [...DURABLE_GIT_WRITE_ARGS, ...SAFE_WRITE_CONFIG_ARGS, ...wtDriverDisableArgs, 'write-tree'],
      worktreeRoot,
      signal,
      {
        env: { GIT_INDEX_FILE: tempIndexPath },
        maxOutputBytes: 4096,
        timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      },
    )
    const newTreeOid = writeTreeRes.stdout.toString('utf8').trim()
    if (!isValidOid(newTreeOid)) {
      throw new SessionWorktreeError('INTERNAL', 'Could not write staged tree snapshot.')
    }

    let oldTreeOid: string
    if (headOid) {
      const resolvedHeadTreeOid = await readTreeOid(worktreeRoot, headOid, signal)
      if (!resolvedHeadTreeOid) {
        throw new SessionWorktreeError(
          'CONFLICT',
          'Could not resolve the current worktree HEAD tree before committing.',
        )
      }
      if (resolvedHeadTreeOid === newTreeOid) {
        throw new SessionWorktreeError(
          'CONFLICT',
          'No stageable changes found. Nested Git repositories or submodule working-tree changes must be committed in Terminal.',
        )
      }
      oldTreeOid = resolvedHeadTreeOid
    } else {
      oldTreeOid = newTreeOid.length === 64 ? EMPTY_TREE_OID_SHA256 : EMPTY_TREE_OID_SHA1
    }

    if (validatePublishedTree) {
      await validatePublishedTree(oldTreeOid, newTreeOid)
    }

    const authorEnv = {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
    }

    return await withSharedGitCommonDirLock(
      gitCommonDir,
      async () => {
        const [liveHead, indexNow] = await Promise.all([
          readHeadAndBranch(worktreeRoot, signal),
          readIndexStatSnapshot(worktreeGitDir),
        ])
        if (liveHead.symbolicRef !== targetRef || liveHead.headOid !== headOid) {
          throw new SessionWorktreeError(
            'CONFLICT',
            `${branchName} changed concurrently before commit. Recheck and try again.`,
          )
        }
        if (!indexSnapshotsMatch(indexBefore, indexNow)) {
          throw new SessionWorktreeError(
            'CONFLICT',
            'Worktree staging index changed concurrently. Recheck and try again.',
          )
        }

        // `commit-tree -F -` always preserves message bytes verbatim (immune to commit.cleanup=strip).
        const commitTreeRes = await workspaceGitBuffer(
          [
            ...DURABLE_GIT_WRITE_ARGS,
            ...SAFE_WRITE_CONFIG_ARGS,
            ...wtDriverDisableArgs,
            'commit-tree',
            newTreeOid,
            ...(headOid ? ['-p', headOid] : []),
            '-F',
            '-',
          ],
          worktreeRoot,
          signal,
          {
            env: authorEnv,
            stdin: `${message}\n`,
            maxOutputBytes: 4096,
            timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
          },
        )
        const newCommitOid = commitTreeRes.stdout.toString('utf8').trim()
        if (!isValidOid(newCommitOid)) {
          throw new SessionWorktreeError('INTERNAL', 'Failed to create worktree commit object.')
        }

        const expectedOldRefOid = headOid ?? '0'.repeat(newCommitOid.length)
        try {
          await workspaceGitBuffer(
            [
              ...DURABLE_GIT_WRITE_ARGS,
              ...SAFE_WRITE_CONFIG_ARGS,
              'update-ref',
              targetRef,
              newCommitOid,
              expectedOldRefOid,
            ],
            worktreeRoot,
            signal,
            { timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS },
          )
        } catch (updateRefErr) {
          // Verify under a fresh budget whether CAS actually landed right before timeout/cancel.
          const verifyController = new AbortController()
          const verifyTimer = setTimeout(() => verifyController.abort(), RECOVERY_TIMEOUT_MS)
          try {
            const liveRefOid = await readLocalBranchOid(
              worktreeRoot,
              branchName,
              verifyController.signal,
            )
            if (liveRefOid !== newCommitOid) throw updateRefErr
          } catch {
            throw updateRefErr
          } finally {
            clearTimeout(verifyTimer)
          }
        }

        // Sync real `.git/index` to the newly published commit under a dedicated 5s budget.
        // Because `update-ref` already durably published `newCommitOid`, tolerate a transient
        // external `index.lock` failure rather than falsely reporting the commit failed; the
        // caller immediately refreshes live status so any stale index is accurately surfaced.
        const syncController = new AbortController()
        const syncTimer = setTimeout(() => syncController.abort(), RECOVERY_TIMEOUT_MS)
        try {
          // `--reset` (without `-u`) preserves sparse-checkout SKIP_WORKTREE entries cleanly.
          await workspaceGitBuffer(
            [
              ...DURABLE_GIT_WRITE_ARGS,
              ...SAFE_WRITE_CONFIG_ARGS,
              ...wtDriverDisableArgs,
              'read-tree',
              '--reset',
              newCommitOid,
            ],
            worktreeRoot,
            syncController.signal,
            { timeoutMs: RECOVERY_TIMEOUT_MS },
          )
        } catch {
          // Best-effort post-publish index sync; ref is already committed.
        } finally {
          clearTimeout(syncTimer)
        }

        return newCommitOid
      },
      signal,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function readPerCwdDriverDisableArgs(
  cwd: string,
  signal: AbortSignal,
): Promise<string[]> {
  return readRepoDriverDisableArgs(cwd, signal)
}
