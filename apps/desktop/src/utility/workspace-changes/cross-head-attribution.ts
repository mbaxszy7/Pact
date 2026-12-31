import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { gitOidSchema, WORKSPACE_CHANGE_FILES, WORKSPACE_FILE_BYTES } from '@pact/contracts'
import {
  compareUtf8Path,
  WorkspaceChangesRepository,
  type PersistedWorkspaceFileChange,
} from '@pact/persistence'

import type { ActiveRunRecording } from './workspace-checkpoint-ops'

import {
  batchCheckObjectSizes,
  diffTrees,
  readTreeEntriesForPaths,
  resolveHeadSubtreeOid,
  revParseQuiet,
  type CapturedTreeSnapshot,
  type TreeDiffResult,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import {
  attributeEnabled,
  captureUncommittedTree,
  readUncommittedAttributes,
  type LiveTreeContext,
} from './git-uncommitted-tree'
import { workspaceGitBuffer } from './workspace-git'

type Entry = { mode: string; oid: string }
type Pair = {
  path: string
  before: Entry | undefined
  after: Entry | undefined
  ignoreCrAtEol?: boolean
}
type Context = Pick<LiveTreeContext, 'verifiedRoot' | 'storageRoot' | 'signal'>

// Git modes encode the object type, including trees (040000) and gitlinks (160000).
function sameEntry(a?: Entry, b?: Entry) {
  return a?.mode === b?.mode && a?.oid === b?.oid
}
function isBlob(entry?: Entry): entry is Entry {
  return !!entry && ['100644', '100755', '120000'].includes(entry.mode)
}

const key = (i: number) => 'f' + String(i).padStart(3, '0')
const recordedEntry = (oid: string | null, mode: number) =>
  oid
    ? { oid, mode: (mode & 0o170000) === 0o120000 ? '120000' : mode & 0o111 ? '100755' : '100644' }
    : undefined

// Only the tree containers are temporary. Both sides reference durable blobs, never clean-filter output.
async function comparePairs(ctx: Context, pairs: Pair[], ignoreWhitespace: boolean) {
  const { verifiedRoot: root, storageRoot, signal } = ctx
  if (!pairs.length) return new Map<string, PersistedWorkspaceFileChange>()
  const work = join(storageRoot, 'work')
  await mkdir(work, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(work, 'ws-ignore-'))
  const objectEnv = {
    GIT_OBJECT_DIRECTORY: dir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: root.gitObjectsDir,
  }
  const tree = async (side: 'before' | 'after') => {
    const stdin = pairs
      .map((pair, i) => {
        const entry = pair[side]
        return entry ? `${entry.mode} blob ${gitOidSchema.parse(entry.oid)}\t${key(i)}\0` : ''
      })
      .join('')
    const result = await workspaceGitBuffer(['mktree', '-z', '--missing'], root.topLevel, signal, {
      env: objectEnv,
      stdin,
      maxOutputBytes: 4096,
    })
    return gitOidSchema.parse(result.stdout.toString('utf8').trim())
  }
  try {
    const before = await tree('before')
    const after = await tree('after')
    const diff = await diffTrees(root.topLevel, before, after, signal, {
      objectEnv,
      noRenames: true,
      ignoreWhitespace,
      computeSha256: !ignoreWhitespace,
      enforceRoundBudget: !ignoreWhitespace,
      ignoreCrAtEol: new Set(pairs.flatMap((p, i) => (p.ignoreCrAtEol ? [key(i)] : []))),
    })
    return new Map(
      diff.files.map((file) => {
        const path = pairs[Number(file.path.slice(1))]!.path
        return [path, { ...file, path }]
      }),
    )
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 })
  }
}

export async function compareRecordedFiles(ctx: Context, files: PersistedWorkspaceFileChange[]) {
  const pairs = files
    .filter((f) => f.reason === null)
    .map((f) => ({
      path: f.path,
      before: recordedEntry(f.beforeBlobOid, f.before.mode),
      after: recordedEntry(f.afterBlobOid, f.after.mode),
    }))
  const compared = await comparePairs(ctx, pairs, true)
  // A pure rename still belongs in the list when its two blobs compare equal.
  for (const file of files)
    if (file.previousPath && !compared.has(file.path))
      compared.set(file.path, { ...file, additions: 0, deletions: 0 })
  return compared
}

function entries(root: VerifiedGitRoot, tree: string | null, paths: string[], signal: AbortSignal) {
  return tree
    ? readTreeEntriesForPaths(root.topLevel, tree, paths, signal, undefined, 'background', true)
    : new Map<string, Entry>()
}

export async function unchangedTreePaths(
  root: VerifiedGitRoot,
  before: string | null,
  after: string | null,
  paths: string[],
  signal: AbortSignal,
): Promise<boolean> {
  if (before === after) return true
  const old = await entries(root, before, paths, signal)
  const current = await entries(root, after, paths, signal)
  return paths.every((path) => sameEntry(old.get(path), current.get(path)))
}

// Undefined asks the recorder to recapture BOTH observations under its original deadline.
export async function attributeCrossHead(
  ctx: LiveTreeContext,
  active: ActiveRunRecording,
  post: CapturedTreeSnapshot,
): Promise<TreeDiffResult | undefined> {
  const { verifiedRoot: root, signal } = ctx
  const live = await captureUncommittedTree({
    ...ctx,
    initialHeadCommitOid: post.headCommitOid,
    verifyRawEntries: true,
  })
  try {
    if (live.retried || live.headCommitOid !== post.headCommitOid) return undefined
    const postSkipped = new Set(post.skippedPaths)
    const skipped = new Set(live.skippedPaths)
    const prevSkipped = new Set(active.preSkippedPaths)
    const candidates = [
      ...new Set([...live.changedEntries.keys(), ...live.removedPaths, ...skipped]),
    ]
    const w0 = await entries(root, active.preTreeOid, candidates, signal)
    const w1 = await entries(root, post.treeOid, candidates, signal)
    const missingGitlinks = candidates.filter(
      (path) => live.changedEntries.get(path)?.mode === '160000' && !w1.has(path),
    )
    const h1ForGitlinks = await entries(root, live.headTreeOid, missingGitlinks, signal)
    // Discard dirty paths carried unchanged across HEAD before spending the round's path budget.
    const changed: string[] = []
    for (const path of candidates) {
      const old = w0.get(path),
        current = w1.get(path)
      if (live.absentWorktreeIgnoredPaths.has(path)) {
        if (!prevSkipped.has(path) && sameEntry(old, current)) continue
      } else if (skipped.has(path)) {
        if (!postSkipped.has(path)) return undefined
        const sig = post.skippedPathStats?.[path]
        const later = live.skippedPathStats[path]
        if (sig && later && !later.startsWith(sig + ':')) return undefined
        if (!old && !current && sig !== undefined && sig === active.preSkippedPathStats?.[path])
          continue
      } else {
        if (postSkipped.has(path)) return undefined
        const expected = live.rawOverrides.get(path)?.rawEntry ?? live.changedEntries.get(path)
        // Raw checkpoints omit untracked nested repositories. A missing tracked gitlink is drift.
        if (expected?.mode === '160000' && !current && !h1ForGitlinks.has(path)) continue
        const absent = live.removedPaths.has(path)
        if (
          absent ? current && current.mode !== '040000' : !current || !sameEntry(current, expected)
        )
          return undefined
        if (!prevSkipped.has(path) && sameEntry(old, current)) continue
      }
      changed.push(path)
    }
    const truncated = changed.length > WORKSPACE_CHANGE_FILES
    const paths = changed.toSorted(compareUtf8Path).slice(0, WORKSPACE_CHANGE_FILES)
    if (!paths.length) {
      if ((await revParseQuiet(root.topLevel, 'HEAD^{commit}', signal)) !== post.headCommitOid)
        return undefined
      return { files: [], truncated }
    }
    const prevTree = await resolveHeadSubtreeOid(
      root.topLevel,
      active.preHeadCommitOid,
      root.repoPrefix,
      signal,
    )
    const h0 = await entries(root, prevTree, paths, signal)
    const h1 = await entries(root, live.headTreeOid, paths, signal)
    const attrs = await readUncommittedAttributes(root, paths, signal)
    const sizes = await batchCheckObjectSizes(
      root.topLevel,
      [...h1.values()].filter(isBlob).map((e) => e.oid),
      signal,
    )
    const unavailable = new Map<string, string>()
    const pairs: Pair[] = []
    for (const path of paths) {
      const old = w0.get(path),
        current = w1.get(path)
      const base = h0.get(path),
        head = h1.get(path)
      const moved = !sameEntry(base, head)
      // A shared Git base preserves the user's dirty Before. A new base requires clean old bytes.
      const before = moved ? head : old
      const rules = attrs.get(path)!
      const filtered =
        attributeEnabled(rules.filter) ||
        attributeEnabled(rules['working-tree-encoding']) ||
        live.headPointers.has(path) ||
        live.rawOverrides.get(path)?.isLfs
      const tooLarge =
        skipped.has(path) || (moved && head && (sizes.get(head.oid) ?? 0) > WORKSPACE_FILE_BYTES)
      const symlink =
        live.rawOverrides.get(path)?.effectiveMode === '120000' ||
        [live.changedEntries.get(path), current, before, base, head].some(
          (entry) => entry?.mode === '120000',
        )
      const unsupported = symlink || (before && !isBlob(before)) || (current && !isBlob(current))
      if (
        tooLarge ||
        unsupported ||
        prevSkipped.has(path) ||
        (moved && (!sameEntry(old, base) || filtered)) ||
        live.worktreeIgnoredPaths.has(path)
      ) {
        const reason = symlink
          ? 'Symbolic link changes are read-only and cannot be undone automatically.'
          : skipped.has(path)
            ? 'Skipped from Git checkpoint because the file exceeds the 64 MiB size limit.'
            : current?.mode === '160000' || before?.mode === '160000'
              ? 'Nested Git repository changes cannot be undone automatically.'
              : WorkspaceChangesRepository.CROSS_HEAD_BEFORE_UNAVAILABLE_REASON
        unavailable.set(path, reason)
        if (!symlink && isBlob(current)) pairs.push({ path, before: undefined, after: current })
      } else {
        pairs.push({
          path,
          before,
          after: current,
          ignoreCrAtEol: moved && !!before && !!live.rawOverrides.get(path)?.rawCrlf,
        })
      }
    }
    const compared = await comparePairs(ctx, pairs, false)
    const files: PersistedWorkspaceFileChange[] = []
    for (const path of paths) {
      const row = compared.get(path)
      const reason = unavailable.get(path)
      if (!reason) {
        if (row) files.push(row)
        continue
      }
      const empty = { hash: null, bytes: 0, mode: 0 }
      files.push({
        path,
        previousPath: null,
        hidden: false,
        reason,
        undoStrategy: 'unavailable',
        kind:
          !h1.has(path) && !w0.has(path)
            ? 'added'
            : !w1.has(path) && !skipped.has(path)
              ? 'deleted'
              : 'modified',
        beforeBlobOid: null,
        before: empty,
        afterBlobOid: row?.reason ? null : (row?.afterBlobOid ?? null),
        after: row?.reason ? empty : (row?.after ?? empty),
        additions: null,
        deletions: null,
      })
    }
    if ((await revParseQuiet(root.topLevel, 'HEAD^{commit}', signal)) !== post.headCommitOid)
      return undefined
    return { files, truncated }
  } finally {
    await live.cleanup()
  }
}
