/* oxlint-disable no-await-in-loop -- Serialize bounded file operations so only one file is resident and rollback runs in reverse order. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  rename,
  rmdir,
  symlink,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_FILE_BYTES,
  WORKSPACE_ROUND_BYTES,
  hasWindowsReservedDeviceSegment,
  type SessionWorktreeInspectMainInput,
  type SessionWorktreeMainInspection,
} from '@pact/contracts'

import {
  isProtectedLiveDbPath,
  validateRemoteScopedRelativePath,
  verifyGitWorktreeRoot,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from '../workspace-changes/git-checkpoint-store'
import {
  isPathInsideRoot,
  readRepoDriverDisableArgs,
  workspaceGitBuffer,
} from '../workspace-changes/workspace-git'
import { validateSafeRelativePath } from '../workspace-changes/workspace-restore-engine'
import {
  isEnoent,
  SessionWorktreeError,
  verifyWorktreeBidirectionalOwnership,
} from './worktree-path-inspection'

const LIST_TIMEOUT_MS = 5_000
const METADATA_BYTES = 2 * 1024 * 1024
const noFollow = constants.O_NOFOLLOW ?? 0
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function conflict(
  message = 'The checkout changed during worktree preparation. Inspect it and try again.',
): never {
  throw new SessionWorktreeError('CONFLICT', message)
}

async function resolveOid(root: VerifiedGitRoot, ref: string, signal: AbortSignal) {
  const result = await workspaceGitBuffer(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    root.topLevel,
    signal,
    { allowedExitCodes: [0, 1], maxOutputBytes: 128 },
  )
  if (result.code !== 0) return null
  const oid = result.stdout.toString('ascii').trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid)) conflict()
  return oid
}

export async function verifyMain(path: string, signal: AbortSignal, expected?: string) {
  const root = await verifyGitWorktreeRoot(path, signal, {
    allowSubdirectory: true,
    requireCanonicalMatch: true,
  })
  const head = await resolveOid(root, 'HEAD', signal)
  if (expected && head !== expected) conflict('Main HEAD changed since inspection.')
  return { root, head }
}

function scopeArgs(root: VerifiedGitRoot) {
  return root.repoPrefix ? ['--', `:(top,literal)${root.repoPrefix}`] : ['--']
}

function scopedPath(root: VerifiedGitRoot, path: string) {
  if (!path.startsWith(root.repoPrefix)) conflict()
  const rel = validateSafeRelativePath(path.slice(root.repoPrefix.length))
  if (
    process.platform === 'win32' &&
    (hasWindowsReservedDeviceSegment(rel) || rel.includes(':') || /[. ](?:\/|$)/u.test(rel))
  )
    conflict()
  return rel
}

interface Change {
  tracked: boolean
  untracked: boolean
  inHead: boolean
  onDisk: boolean
}

// Disable rename heuristics: each endpoint is independently scoped, indexed and verified.
async function readStatus(root: VerifiedGitRoot, signal: AbortSignal, whole = false) {
  const args = await readRepoDriverDisableArgs(root.topLevel, signal)
  const { stdout } = await workspaceGitBuffer(
    [
      ...args,
      ...(process.platform !== 'win32' ? ['-c', 'core.fileMode=true'] : []),
      'status',
      '--porcelain=v2',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=none',
      ...(whole ? [] : scopeArgs(root)),
    ],
    root.topLevel,
    signal,
    { maxOutputBytes: METADATA_BYTES },
  )
  const paths = new Map<string, Change>()
  let stagedCount = 0,
    unstagedCount = 0,
    untrackedCount = 0,
    unmerged = false,
    submodule = false
  const scope = whole ? { ...root, repoPrefix: '' } : root
  for (const line of decoder.decode(stdout).split('\0')) {
    if (!line) continue
    if (line.startsWith('? ')) {
      const raw = line.slice(2)
      // Git reports nested untracked repositories as a single directory.
      if (raw.endsWith('/')) submodule = true
      const path = scopedPath(scope, raw.endsWith('/') ? raw.slice(0, -1) : raw)
      const item = paths.get(path) ?? {
        tracked: false,
        untracked: false,
        inHead: false,
        onDisk: true,
      }
      item.untracked = true
      item.onDisk = true
      paths.set(path, item)
      untrackedCount++
      continue
    }
    const fields = line.split(' ')
    const [kind, xy, sub, mH, mI] = fields
    if ((kind !== '1' && kind !== 'u') || xy?.length !== 2 || !sub || !mH || !mI) conflict()
    if (kind === 'u') unmerged = true
    if (sub.startsWith('S') || fields.slice(3, kind === 'u' ? 7 : 6).includes('160000'))
      submodule = true
    if (xy[0] !== '.') stagedCount++
    if (xy[1] !== '.') unstagedCount++
    const path = scopedPath(scope, fields.slice(kind === 'u' ? 10 : 8).join(' '))
    paths.set(path, {
      tracked: true,
      untracked: paths.get(path)?.untracked ?? false,
      inHead: mH !== '000000',
      onDisk: fields[5] !== '000000' || Boolean(paths.get(path)?.untracked),
    })
  }
  return {
    args,
    paths,
    stagedCount,
    unstagedCount,
    untrackedCount,
    unmerged,
    submodule,
    hash: createHash('sha256').update(stdout).digest('hex'),
  }
}

type Status = Awaited<ReturnType<typeof readStatus>>

function blocked(
  status: Status,
  head: string | null,
  base: string | null,
  dirtyTarget: boolean,
): SessionWorktreeMainInspection['copyBlockedReason'] {
  if (!head) return 'unborn_head'
  if (status.unmerged) return 'unmerged_conflicts'
  if (status.submodule) return 'submodule_dirty'
  if (dirtyTarget) return 'reuse_worktree_dirty'
  return head === base ? null : 'different_base'
}

// An Agent can keep writing until settlement. Pin the inspected checkout and changed-file
// identities without exporting paths to the tool or reading file contents.
async function inspectionFingerprint(
  root: VerifiedGitRoot,
  head: string | null,
  base: string | null,
  status: Status,
  signal: AbortSignal,
) {
  if (status.paths.size > WORKSPACE_CHANGE_FILES)
    conflict('Too many changed paths to schedule a workspace switch.')
  const hash = createHash('sha256').update(
    JSON.stringify([root.rootDevice, root.rootInode, head, base, status.hash]),
  )
  const files = new Set(
    [...status.paths].filter(([, item]) => item.onDisk).map(([path]) => join(root.scopeRoot, path)),
  )
  for (const path of status.paths.keys()) {
    signal.throwIfAborted()
    if (!(await checkParents(root, path, undefined, files))) continue
    const st = await lstat(join(root.scopeRoot, path), { bigint: true }).catch((error) => {
      if (!isEnoent(error)) throw error
    })
    if (st) hash.update([st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':') + ';')
  }
  return hash.digest('hex')
}

export async function inspectDirtyMain(
  path: string,
  target: SessionWorktreeInspectMainInput['target'],
  preservedPath: string | undefined,
  signal: AbortSignal,
  onFingerprint?: (value: string) => void,
): Promise<SessionWorktreeMainInspection> {
  const { root, head } = await verifyMain(path, signal)
  const status = await readStatus(root, signal)
  let dirtyTarget = false
  let base: string | null
  if (target.mode === 'reuse') {
    if (!preservedPath) conflict()
    const preserved = await verifyMain(preservedPath, signal)
    dirtyTarget = (await readStatus(preserved.root, signal, true)).paths.size > 0
    base = preserved.head
  } else base = target.baseRef ? await resolveOid(root, target.baseRef, signal) : head
  if ((await resolveOid(root, 'HEAD', signal)) !== head) conflict()
  if (onFingerprint) onFingerprint(await inspectionFingerprint(root, head, base, status, signal))
  const copyBlockedReason = blocked(status, head, base, dirtyTarget)
  return {
    isDirty: status.paths.size > 0,
    dirtyFileCount: status.paths.size,
    stagedCount: status.stagedCount,
    unstagedCount: status.unstagedCount,
    untrackedCount: status.untrackedCount,
    mainHeadOid: head,
    targetBaseOid: base,
    copyBlockedReason,
    canCopyLosslessly: copyBlockedReason === null,
  }
}

interface IndexChange {
  path: string
  before: string
  after: string
}

async function stagedChanges(root: VerifiedGitRoot, args: string[], signal: AbortSignal) {
  const { stdout } = await workspaceGitBuffer(
    [
      ...args,
      'diff-index',
      '--cached',
      '--no-renames',
      '--no-ext-diff',
      '--raw',
      '--no-abbrev',
      '-z',
      'HEAD',
      ...scopeArgs(root),
    ],
    root.topLevel,
    signal,
    { maxOutputBytes: METADATA_BYTES },
  )
  const records = decoder.decode(stdout).split('\0')
  const changes: IndexChange[] = []
  for (let i = 0; i < records.length - 1; i += 2) {
    const raw = records[i] ?? ''
    const path = records[i + 1]
    const match =
      /^:(000000|100644|100755|120000) (000000|100644|100755|120000) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [ADMT]$/u.exec(
        raw,
      )
    if (!path || !match) conflict('Unsupported staged index entry.')
    scopedPath(root, path)
    changes.push({ path, before: `${match[1]} ${match[3]}`, after: `${match[2]} ${match[4]}` })
  }
  return changes
}

async function updateIndex(
  root: VerifiedGitRoot,
  changes: IndexChange[],
  side: 'before' | 'after',
  signal: AbortSignal,
) {
  if (!changes.length) return
  const index = join(await realpath(root.gitDir), 'index')
  const stat = await lstat(index)
  if (!stat.isFile() || stat.nlink !== 1 || (await realpath(index)) !== index) conflict()
  const stdin = changes
    .toSorted((a, b) => Number(b[side].startsWith('000000')) - Number(a[side].startsWith('000000')))
    .map((change) => `${change[side]}\t${change.path}\0`)
    .join('')
  await workspaceGitBuffer(['update-index', '-z', '--index-info'], root.topLevel, signal, {
    stdin,
    env: { GIT_INDEX_FILE: index },
  })
}

async function checkParents(
  root: VerifiedGitRoot,
  path: string,
  created?: string[],
  files?: ReadonlySet<string>,
) {
  if ((await realpath(root.scopeRoot)) !== root.scopeRoot) conflict()
  const anchor = await lstat(root.scopeRoot, { bigint: true })
  if (String(anchor.dev) !== root.rootDevice || String(anchor.ino) !== root.rootInode) conflict()
  let parent = root.scopeRoot
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part)
    if (!isPathInsideRoot(parent, root.scopeRoot) || part.toLowerCase() === '.git') conflict()
    const info = await lstat(parent).catch((error) => {
      if (!isEnoent(error)) throw error
    })
    if (!info) {
      if (!created) return false
      await mkdir(parent, { mode: 0o755 })
      created.push(parent)
    } else if (info.isFile() && files?.has(parent)) return false
    else if (!info.isDirectory() || info.isSymbolicLink())
      conflict('A changed path traverses a link or non-directory.')
    if ((await realpath(parent)) !== parent) conflict()
  }
  return true
}

function checkRemotePath(root: VerifiedGitRoot, path: string) {
  if (!validateRemoteScopedRelativePath(path, root.repoPrefix).ok)
    throw new SessionWorktreeError(
      'PERMISSION_DENIED',
      'This change cannot be transferred remotely.',
    )
}

// Status can omit assume-unchanged files and silently clear skip-worktree for present files.
async function checkIndexFlags(root: VerifiedGitRoot, signal: AbortSignal, remote: boolean) {
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let tail = ''
  const consumeStdout = async (chunks: AsyncIterable<Buffer>, deadline: AbortSignal) => {
    for await (const chunk of chunks) {
      deadline.throwIfAborted()
      const records = (tail + utf8.decode(chunk, { stream: true })).split('\0')
      tail = records.pop()!
      if (tail.length > 16_384) conflict()
      for (const entry of records) {
        if (/^[a-z] /u.test(entry))
          conflict('Cannot copy changes with assume-unchanged index entries.')
        if (!entry.startsWith('S ')) continue
        deadline.throwIfAborted()
        const path = scopedPath(root, entry.slice(2))
        if (remote) checkRemotePath(root, path)
        if (await checkParents(root, path)) {
          const present = await lstat(join(root.scopeRoot, path)).catch((error) => {
            if (!isEnoent(error)) conflict()
          })
          if (present) conflict('Cannot copy changes with materialized skip-worktree entries.')
        }
      }
    }
  }
  await workspaceGitBuffer(
    ['-c', 'core.sparseCheckout=false', 'ls-files', '-v', '-z', ...scopeArgs(root)],
    root.topLevel,
    signal,
    { timeoutMs: LIST_TIMEOUT_MS, consumeStdout },
  )
  if (tail || utf8.decode()) conflict()
}

function checkLinkName(path: string) {
  if (/^\.env(?:\.|$)/iu.test(basename(path)))
    conflict('Environment file links cannot be transferred.')
}

async function validateLinkTarget(
  root: VerifiedGitRoot,
  path: string,
  value: string,
  db: ProtectedLiveDbScope,
  remote: boolean,
) {
  const abs = resolve(dirname(join(root.scopeRoot, path)), value)
  if (isAbsolute(value) || !isPathInsideRoot(abs, root.scopeRoot) || isProtectedLiveDbPath(abs, db))
    conflict('A link leaves the workspace or targets protected storage.')
  const rel = relative(root.scopeRoot, abs).split(sep).join('/')
  if (remote) checkRemotePath(root, rel)
  // Check the literal walk too: resolve() would hide a chained link in e.g. link/../file.
  const walk = path.slice(0, path.lastIndexOf('/') + 1) + value.split(sep).join('/')
  if (!(await checkParents(root, walk)) || abs === root.scopeRoot) return
  validateSafeRelativePath(rel)
  const st = await lstat(abs, { bigint: true }).catch((error) => {
    if (!isEnoent(error)) throw error
  })
  if (
    st &&
    (st.isSymbolicLink() ||
      (!st.isFile() && !st.isDirectory()) ||
      isProtectedLiveDbPath(abs, db, st))
  )
    conflict('A link has an unsafe target.')
}

interface DiskEntry {
  key: string
  size: number
  mode: number
  link?: string
}

async function diskEntry(
  root: VerifiedGitRoot,
  path: string,
  db: ProtectedLiveDbScope,
  files?: ReadonlySet<string>,
): Promise<DiskEntry | null> {
  if (!(await checkParents(root, path, undefined, files))) return null
  const name = join(root.scopeRoot, path)
  if (isProtectedLiveDbPath(name, db)) conflict('A protected database file cannot be transferred.')
  const st = await lstat(name, { bigint: true }).catch((error) => {
    if (!isEnoent(error)) throw error
  })
  if (!st || (st.isDirectory() && files && !files.has(name))) return null
  if (
    st.nlink !== 1n ||
    isProtectedLiveDbPath(name, db, st) ||
    (!st.isFile() && !st.isSymbolicLink())
  )
    conflict('Unsupported file type or hard link in workspace changes.')
  if (st.isSymbolicLink()) checkLinkName(path)
  if (st.size > BigInt(WORKSPACE_FILE_BYTES))
    conflict('A changed file exceeds the transfer budget.')
  const key = [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':')
  return {
    key,
    size: Number(st.size),
    mode: Number(st.mode) & 0o111 ? 0o755 : 0o644,
    ...(st.isSymbolicLink()
      ? { link: decoder.decode(await readlink(name, { encoding: 'buffer' })) }
      : {}),
  }
}

async function stageFile(source: string, entry: DiskEntry, stage: string, signal: AbortSignal) {
  const input = await open(source, constants.O_RDONLY | noFollow | constants.O_NONBLOCK)
  try {
    const st = await input.stat({ bigint: true })
    if (
      !st.isFile() ||
      [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':') !== entry.key
    )
      conflict()
    const output = await open(stage, 'wx', entry.mode)
    try {
      const buf = Buffer.allocUnsafe(Math.min(entry.size, 256 * 1024))
      let total = 0
      while (total < entry.size) {
        signal.throwIfAborted()
        const { bytesRead } = await input.read(
          buf,
          0,
          Math.min(buf.length, entry.size - total),
          null,
        )
        if (!bytesRead) conflict()
        let offset = 0
        while (offset < bytesRead) {
          const { bytesWritten } = await output.write(buf, offset, bytesRead - offset, null)
          if (!bytesWritten) conflict()
          offset += bytesWritten
        }
        total += bytesRead
      }
      if (process.platform !== 'win32') await output.chmod(entry.mode)
    } finally {
      await output.close()
    }
  } finally {
    await input.close()
  }
}

interface TransferFile {
  path: string
  source: DiskEntry | null
  original: DiskEntry | null
  stage: string
  backup: string
  backedUp: boolean
  published?: string
  publishedKey?: string
}

async function assertCheckoutPair(main: VerifiedGitRoot, target: VerifiedGitRoot) {
  const admin = await realpath(target.gitDir)
  if (
    main.gitCommonDir !== target.gitCommonDir ||
    main.repoPrefix !== target.repoPrefix ||
    isPathInsideRoot(main.topLevel, target.topLevel) ||
    isPathInsideRoot(target.topLevel, main.topLevel) ||
    admin === (await realpath(main.gitDir)) ||
    dirname(admin) !== join(main.gitCommonDir, 'worktrees') ||
    !(await verifyWorktreeBidirectionalOwnership(target.topLevel, admin))
  )
    conflict('Invalid destination checkout identity.')
}

// Hard linking changes ctime and link count. Keep a witness usable even if stage cleanup fails.
async function publicationIdentity(path: string) {
  const st = await lstat(path, { bigint: true })
  if (st.isSymbolicLink()) return 'link:' + (await readlink(path))
  return [st.dev, st.ino, st.mode, st.size, st.mtimeNs].join(':')
}

async function publish(entry: DiskEntry, from: string, to: string, file?: TransferFile) {
  const identity = file ? await publicationIdentity(from) : undefined
  if (entry.link !== undefined) await symlink(entry.link, to)
  else await link(from, to)
  if (file && identity) file.published = identity
  await unlink(from)
}

async function copyDirtyFiles(
  main: VerifiedGitRoot,
  target: VerifiedGitRoot,
  head: string,
  status: Status,
  db: ProtectedLiveDbScope,
  signal: AbortSignal,
  fingerprint?: string,
  remote = false,
) {
  if (status.paths.size > WORKSPACE_CHANGE_FILES)
    conflict('Too many changed paths for a lossless transfer.')
  const targetArgs = await readRepoDriverDisableArgs(target.topLevel, signal)
  const changes = await stagedChanges(main, status.args, signal)
  if (
    changes.length !== status.stagedCount ||
    changes.some((change) => !status.paths.has(scopedPath(main, change.path)))
  )
    conflict('The staged index cannot be reproduced safely.')
  const validateLink = async (path: string, value: string) => {
    await validateLinkTarget(main, path, value, db, remote)
    await validateLinkTarget(target, path, value, db, remote)
  }
  // A staged link can differ from (or be absent in) the working tree.
  for (const change of changes) {
    if (!change.after.startsWith('120000 ')) continue
    const path = scopedPath(main, change.path)
    checkLinkName(path)
    const blob = await workspaceGitBuffer(
      ['cat-file', 'blob', change.after.slice(7)],
      main.topLevel,
      signal,
      { maxOutputBytes: 4096 },
    )
    await validateLink(path, decoder.decode(blob.stdout))
  }
  const untracked = await workspaceGitBuffer(
    [...status.args, 'ls-files', '--others', '--exclude-standard', '-z', ...scopeArgs(main)],
    main.topLevel,
    signal,
    { maxOutputBytes: METADATA_BYTES },
  )
  const others = new Set(decoder.decode(untracked.stdout).split('\0').filter(Boolean))
  const paths = [...status.paths].toSorted(([, a], [, b]) => Number(b.tracked) - Number(a.tracked))
  const files: TransferFile[] = []
  const created: string[] = []
  const removed = new Map<string, number>()
  const headFiles = new Set<string>()
  const mainFiles = new Set<string>()
  const copiedFiles = new Set<string>()
  for (const [path, item] of paths) {
    if (item.inHead) headFiles.add(join(target.scopeRoot, path))
    if (item.onDisk) {
      mainFiles.add(join(main.scopeRoot, path))
      copiedFiles.add(join(target.scopeRoot, path))
    }
  }
  // Only remove ancestors of tracked leaves that must give way to a file.
  const replaceDirs = new Set<string>()
  for (const leaf of headFiles) {
    const chain: string[] = []
    for (let dir = dirname(leaf); dir !== target.scopeRoot; dir = dirname(dir)) {
      chain.push(dir)
      if (copiedFiles.has(dir)) {
        for (const part of chain) replaceDirs.add(part)
        break
      }
    }
  }
  const scratch = await mkdtemp(join(dirname(target.topLevel), '.pact-transfer-'))
  const reservation = await lstat(scratch, { bigint: true })
  async function checkScratch() {
    const stat = await lstat(scratch, { bigint: true })
    if (
      !stat.isDirectory() ||
      stat.dev !== reservation.dev ||
      stat.ino !== reservation.ino ||
      (await realpath(scratch)) !== scratch
    )
      conflict()
  }
  let indexAttempted = false
  let total = 0

  const verifyMainState = async () => {
    signal.throwIfAborted()
    if (
      (fingerprint &&
        fingerprint !== (await inspectionFingerprint(main, head, head, status, signal))) ||
      (await readStatus(main, signal)).hash !== status.hash ||
      (await resolveOid(main, 'HEAD', signal)) !== head
    )
      conflict()
    for (const file of files) {
      signal.throwIfAborted()
      if ((await diskEntry(main, file.path, db, mainFiles))?.key !== file.source?.key) conflict()
    }
  }

  const verify = async () => {
    await assertCheckoutPair(main, target)
    if (
      (await resolveOid(target, 'HEAD', signal)) !== head ||
      (await readStatus(target, signal)).hash !== status.hash
    )
      conflict('The destination did not reproduce the staged and working changes exactly.')
    for (const file of files) {
      signal.throwIfAborted()
      if ((await diskEntry(target, file.path, db, copiedFiles))?.key !== file.publishedKey)
        conflict()
    }
    await verifyMainState()
  }

  const finish = async (committed: boolean) => {
    let failed = false
    if (!committed && indexAttempted) {
      const cleanup = AbortSignal.timeout(5000)
      try {
        await assertCheckoutPair(main, target)
        if ((await resolveOid(target, 'HEAD', cleanup)) !== head) conflict()
        const live = await stagedChanges(target, targetArgs, cleanup)
        if (live.length) {
          if (JSON.stringify(live) !== JSON.stringify(changes)) conflict()
          await updateIndex(target, changes, 'before', cleanup)
        }
      } catch {
        failed = true
      }
    }
    if (!committed) {
      for (const file of files.toReversed()) {
        if (!file.published) continue
        try {
          const to = join(target.scopeRoot, file.path)
          if (!(await checkParents(target, file.path))) conflict()
          if (
            file.publishedKey
              ? (await diskEntry(target, file.path, db))?.key !== file.publishedKey
              : (await publicationIdentity(to)) !== file.published
          )
            conflict()
          await unlink(to)
        } catch {
          failed = true
        }
      }
      for (const dir of created.toReversed())
        await rmdir(dir).catch(() => {
          failed = true
        })
      for (const [dir, mode] of [...removed].toReversed()) {
        try {
          if (!(await checkParents(target, relative(target.scopeRoot, dir).split(sep).join('/'))))
            conflict()
          await mkdir(dir, { mode })
        } catch {
          failed = true
        }
      }
    }
    for (const file of files.toReversed()) {
      try {
        await checkScratch()
        if (file.backedUp && file.original) {
          if (committed) await unlink(file.backup)
          else {
            if (!(await checkParents(target, file.path))) conflict()
            await publish(file.original, file.backup, join(target.scopeRoot, file.path))
          }
        }
        await unlink(file.stage).catch((error) => {
          if (!isEnoent(error)) throw error
        })
      } catch {
        failed = true
      }
    }
    await rmdir(scratch).catch(() => {
      failed = true
    })
    if (failed && !committed)
      conflict(
        'The checkout changed during rollback. Inspect the destination and retained transfer backups before retrying.',
      )
  }

  try {
    // Preflight and stage all disk bytes outside the checkout before changing the index.
    for (const [path, item] of paths) {
      signal.throwIfAborted()
      if (item.untracked !== others.has(main.repoPrefix + path)) conflict()
      const source = await diskEntry(main, path, db, mainFiles)
      const original = await diskEntry(target, path, db, headFiles)
      if (Boolean(original) !== item.inHead || Boolean(source) !== item.onDisk)
        conflict('A destination path is occupied or a required file is missing.')
      if (source?.link !== undefined) await validateLink(path, source.link)
      total += source?.size ?? 0
      if (total > WORKSPACE_ROUND_BYTES) conflict('Changes exceed the transfer byte budget.')
      const stage = join(scratch, `new-${files.length}`)
      const backup = join(scratch, `old-${files.length}`)
      files.push({ path, source, original, stage, backup, backedUp: false })
    }
    // Freeze every preimage before reading the first byte.
    for (const { path, source, stage } of files) {
      signal.throwIfAborted()
      if (source) {
        await checkScratch()
        if ((await diskEntry(main, path, db))?.key !== source.key) conflict()
        if (source.link !== undefined) await symlink(source.link, stage)
        else await stageFile(join(main.scopeRoot, path), source, stage, signal)
      }
    }
    await verifyMainState()
    await assertCheckoutPair(main, target)
    if (
      (await resolveOid(target, 'HEAD', signal)) !== head ||
      (await readStatus(target, signal, true)).paths.size
    )
      conflict()
    indexAttempted = changes.length > 0
    await updateIndex(target, changes, 'after', signal)
    // Always install the actual disk image, even if it equals HEAD but differs from the index.
    for (const file of files) {
      signal.throwIfAborted()
      const to = join(target.scopeRoot, file.path)
      await checkScratch()
      if (!file.original) continue
      if ((await diskEntry(target, file.path, db))?.key !== file.original.key) conflict()
      await rename(to, file.backup)
      file.backedUp = true
    }
    for (const dir of [...replaceDirs].toSorted((a, b) => b.length - a.length)) {
      signal.throwIfAborted()
      if (!(await checkParents(target, relative(target.scopeRoot, dir).split(sep).join('/'))))
        conflict()
      const st = await lstat(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) conflict()
      await rmdir(dir)
      removed.set(dir, st.mode & 0o777)
    }
    for (const file of files) {
      signal.throwIfAborted()
      if (file.source) {
        const to = join(target.scopeRoot, file.path)
        await checkScratch()
        await checkParents(target, file.path, created)
        await publish(file.source, file.stage, to, file)
        const published = await diskEntry(target, file.path, db)
        if (!published) conflict()
        file.publishedKey = published.key
      }
    }
    await verify()
    return { count: files.length, verify, finish }
  } catch (error) {
    await finish(false)
    throw error
  }
}

export function promotionTransfer(
  path: string,
  mode: 'copy' | 'clean',
  expected?: string,
  fingerprint?: string,
  remote = false,
) {
  return async (target: VerifiedGitRoot, db: ProtectedLiveDbScope, signal: AbortSignal) => {
    const { root: main, head } = await verifyMain(path, signal, expected)
    await assertCheckoutPair(main, target)
    const copyStatus = async () => {
      if (!head) conflict('Main has no commit to copy from.')
      await checkIndexFlags(main, signal, remote)
      await checkIndexFlags(target, signal, remote)
      const status = await readStatus(main, signal)
      if (remote) for (const rel of status.paths.keys()) checkRemotePath(main, rel)
      const base = await resolveOid(target, 'HEAD', signal)
      const dirty = (await readStatus(target, signal, true)).paths.size > 0
      const reason = blocked(status, head, base, dirty)
      if (reason) conflict(`Main changes cannot be copied safely (${reason}).`)
      return { status, head }
    }
    const verifyInspection = async () => {
      if (
        fingerprint &&
        fingerprint !==
          (await inspectionFingerprint(
            main,
            head,
            await resolveOid(target, 'HEAD', signal),
            await readStatus(main, signal),
            signal,
          ))
      )
        conflict('Main or the requested branch changed after the switch was scheduled.')
    }
    await verifyInspection()
    const unchanged = {
      count: 0,
      async verify() {
        await verifyInspection()
        if (
          (await resolveOid(main, 'HEAD', signal)) !== head ||
          (mode === 'copy' && (await copyStatus()).status.paths.size)
        )
          conflict()
      },
      async finish() {},
    }
    if (mode === 'clean') return unchanged
    try {
      const copy = await copyStatus()
      if (!copy.status.paths.size) return unchanged
      return await copyDirtyFiles(
        main,
        target,
        copy.head,
        copy.status,
        db,
        signal,
        fingerprint,
        remote,
      )
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof SessionWorktreeError) throw error
      return conflict(
        'The changes could not be copied safely. Inspect the destination before retrying.',
      )
    }
  }
}
