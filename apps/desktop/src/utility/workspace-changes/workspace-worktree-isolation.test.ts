import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DefaultSessionSettings as DefaultSessionSettingsValue } from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { sessions } from '@pact/persistence/schema'

import type { DefaultSessionSettings } from '../default-session-settings/default-session-settings'

import {
  overlaps,
  workspaceIdentity,
} from '../conversation/coordinators/workspace-write-lease-coordinator'
import { ProjectFileReader } from '../project-file/project-file-reader'
import { SessionWorkspace } from '../session-workspace/session-workspace'
import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import {
  captureTreeSnapshot,
  deleteCheckpointRefsBatch,
  listCheckpointRefsForSession,
  verifyGitWorktreeRoot,
} from './git-checkpoint-store'
import { RECORDING_RUNS, WorkspaceChanges } from './workspace-changes'
import {
  CancellableSemaphore,
  readRepoDriverDisableArgs,
  workspaceGitBuffer,
} from './workspace-git'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const settings: DefaultSessionSettingsValue = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createWorktreeFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-worktree-phase0-')))
  const mainRoot = join(base, 'repo')
  const worktreeRoot = join(base, 'wt-feature')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(mainRoot, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  git(mainRoot, ['init', '--quiet'])
  await writeFile(join(mainRoot, 'shared.txt'), 'line 1\nline 2\nline 3\n')
  await writeFile(join(mainRoot, 'notes.txt'), 'main initial\n')
  git(mainRoot, ['add', '.'])
  git(mainRoot, ['commit', '--quiet', '-m', 'initial'])
  git(mainRoot, ['worktree', 'add', '-q', '-b', 'feat/wt-a', worktreeRoot])

  const canonicalMainRoot = await realpath(mainRoot)
  const canonicalWorktreeRoot = await realpath(worktreeRoot)

  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const mainSessionId = randomUUID()
  const wtSessionId = randomUUID()
  const createdAt = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Worktree Repo',
    directoryPath: canonicalMainRoot,
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: mainSessionId, projectId, title: 'Main Session', createdAt },
    settings,
  )
  db.sessionRepository.create(
    { id: wtSessionId, projectId, title: 'Worktree Session', createdAt },
    settings,
  )

  const resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = (session, project) => {
    if (session.id === wtSessionId) {
      return {
        projectId: project.id,
        projectRoot: project.directoryPath,
        effectiveCwd: canonicalWorktreeRoot,
        worktreeId: 'wt-a',
        worktreeBranch: 'feat/wt-a',
        isIsolatedWorktree: true,
      }
    }
    return defaultResolveSessionWorkspaceRoot(session, project)
  }

  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    resolveSessionWorkspaceRoot,
  )
  await workspace.initialize()

  cleanups.push(async () => {
    await workspace.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  return {
    base,
    db,
    projectId,
    mainSessionId,
    wtSessionId,
    mainRoot: canonicalMainRoot,
    worktreeRoot: canonicalWorktreeRoot,
    storageRoot,
    workspace,
    resolveSessionWorkspaceRoot,
  }
}

function createRun(
  f: Awaited<ReturnType<typeof createWorktreeFixture>>,
  sessionId: string,
  content: string,
) {
  const row = f.db.drizzle
    .select({
      commentsRevision: sessions.commentsRevision,
      settingsRevision: sessions.settingsRevision,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  return f.db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    expectedCommentsRevision: row?.commentsRevision ?? 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: row?.settingsRevision ?? 1,
    model: null,
    effort: null,
  }).run
}

describe('Phase 0 Git worktree decoupling, locks, and driver hardening', () => {
  it('allows two writer reservations in linked checkouts sharing one Git common directory', async () => {
    const f = await createWorktreeFixture()
    const writes = f.db.conversationRepository.writes
    const reserve = async (sessionId: string, cwd: string) => {
      const { gitCommonDir } = await verifyGitWorktreeRoot(cwd, new AbortController().signal)
      return writes.acquire(
        { ...workspaceIdentity(cwd), gitCommonDir, sessionId, recording: true },
        overlaps,
        RECORDING_RUNS,
        () => false,
      )
    }
    const main = await reserve(f.mainSessionId, f.mainRoot)
    const linked = await reserve(f.wtSessionId, f.worktreeRoot)
    if (main.kind !== 'acquired' || linked.kind !== 'acquired')
      throw Error('Expected both checkouts to admit a writer')
    const owners = writes.owners()
    expect(new Set(owners.map((o) => o.checkoutId)).size).toBe(2)
    expect(new Set(owners.map((o) => o.gitCommonDir)).size).toBe(1)
    expect((await reserve(f.wtSessionId, f.mainRoot)).kind).toBe('occupied')
    expect(writes.abandonPreparation(main.token)).toBe(true)
    expect(writes.abandonPreparation(linked.token)).toBe(true)
  })

  it('isolates concurrent recording and diffs in Main and its linked worktree', async () => {
    const f = await createWorktreeFixture()
    // 1. Start two concurrent Runs under the SAME projectId (main dir vs linked worktree).
    const mainRun1 = createRun(f, f.mainSessionId, 'edit main')
    const wtRun1 = createRun(f, f.wtSessionId, 'edit worktree')
    expect(
      await Promise.all([
        f.workspace.start(mainRun1, new AbortController().signal),
        f.workspace.start(wtRun1, new AbortController().signal),
      ]),
    ).toEqual([undefined, undefined])

    await writeFile(join(f.mainRoot, 'shared.txt'), 'line 1\nMAIN EDIT\nline 3\n')
    await writeFile(join(f.worktreeRoot, 'shared.txt'), 'line 1\n  line 2  \nWT EDIT\n')

    const [mainSummary, wtSummary] = await Promise.all([
      f.workspace.finish(mainRun1.id),
      f.workspace.finish(wtRun1.id),
    ])
    expect(mainSummary?.state).toBe('ready')
    expect(mainSummary?.undoUnavailableReason).toBeNull()
    expect(wtSummary?.state).toBe('ready')
    expect(wtSummary?.undoUnavailableReason).toBeNull()

    // 2. Per-round readPageAsync (ignoreWhitespace) & readFile use record.root (no CONFLICT vs mainRoot).
    const wtPageWs = await f.workspace.readPageAsync({
      changeSetId: wtRun1.id,
      ignoreWhitespace: true,
    })
    expect(wtPageWs.files.map((file) => file.path)).toEqual(['shared.txt'])
    const wtPreview = await f.workspace.readFile({
      changeSetId: wtRun1.id,
      path: 'shared.txt',
      side: 'after',
    })
    expect(wtPreview).toMatchObject({
      status: 'available',
      file: { content: 'line 1\n  line 2  \nWT EDIT\n' },
    })

    // 3. Whole-session diff (both latest_checkpoint & working_tree) and file preview read from worktreeRoot.
    await writeFile(join(f.worktreeRoot, 'notes.txt'), 'worktree live edit\n')
    const wtSessionDiffLive = await f.workspace.readSessionDiff({
      sessionId: f.wtSessionId,
      target: 'working_tree',
    })
    expect(wtSessionDiffLive.files.map((file) => file.path).toSorted()).toEqual([
      'notes.txt',
      'shared.txt',
    ])
    const wtLiveNotes = await f.workspace.readSessionDiffFile({
      sessionId: f.wtSessionId,
      path: 'notes.txt',
      side: 'after',
      target: 'working_tree',
    })
    expect(wtLiveNotes).toMatchObject({
      status: 'available',
      file: { content: 'worktree live edit\n' },
    })
    expect(await readFile(join(f.mainRoot, 'notes.txt'), 'utf8')).toBe('main initial\n')
  })

  it('allows worktree Undo while Main is recording', async () => {
    const f = await createWorktreeFixture()
    const wtRun1 = createRun(f, f.wtSessionId, 'edit worktree')
    expect(await f.workspace.start(wtRun1, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.worktreeRoot, 'shared.txt'), 'line 1\n  line 2  \nWT EDIT\n')
    await f.workspace.finish(wtRun1.id)
    const mainRun2 = createRun(f, f.mainSessionId, 'long main run')
    expect(await f.workspace.start(mainRun2, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.mainRoot, 'shared.txt'), 'line 1\nMAIN EDIT\nline 3\n')

    const undoneWt = await f.workspace.undo(wtRun1.id)
    expect(undoneWt.state).toBe('undone')
    expect(await readFile(join(f.worktreeRoot, 'shared.txt'), 'utf8')).toBe(
      'line 1\nline 2\nline 3\n',
    )
    // Main dir edit remains completely untouched.
    expect(await readFile(join(f.mainRoot, 'shared.txt'), 'utf8')).toBe(
      'line 1\nMAIN EDIT\nline 3\n',
    )
    await f.workspace.finish(mainRun2.id)
  })

  it('allows worktree checkpoint restore while Main is recording', async () => {
    const f = await createWorktreeFixture()
    const wtRun = createRun(f, f.wtSessionId, 'edit worktree notes')
    const mainRun = createRun(f, f.mainSessionId, 'long main run')
    expect(
      await Promise.all([
        f.workspace.start(wtRun, new AbortController().signal),
        f.workspace.start(mainRun, new AbortController().signal),
      ]),
    ).toEqual([undefined, undefined])
    await writeFile(join(f.worktreeRoot, 'notes.txt'), 'worktree live edit\n')
    await f.workspace.finish(wtRun.id)

    const wtCheckpoints = f.workspace.listCheckpoints({ sessionId: f.wtSessionId }).checkpoints
    const wtBaseline = wtCheckpoints.find((cp) => cp.kind === 'task_baseline')!
    const wtPreviewRestore = await f.workspace.previewCheckpointRestore({
      sessionId: f.wtSessionId,
      checkpointId: wtBaseline.id,
    })
    expect(wtPreviewRestore.blockers).toEqual([])
    const restoredWt = await f.workspace.restoreCheckpoint({
      sessionId: f.wtSessionId,
      checkpointId: wtBaseline.id,
    })
    expect(restoredWt.appliedFileCount).toBe(1)
    expect(await readFile(join(f.worktreeRoot, 'notes.txt'), 'utf8')).toBe('main initial\n')
    await f.workspace.finish(mainRun.id)
  })

  it('acquires the linked worktree lock while the Main lock is held', async () => {
    const f = await createWorktreeFixture()
    // 5. Checkout locks for mainRoot and worktreeRoot do NOT serialize against each other.
    const releaseMainLock = Promise.withResolvers<void>()
    const mainLockEntered = Promise.withResolvers<void>()
    const mainLockPromise = f.workspace.runWithCheckoutLock(
      f.mainSessionId,
      new AbortController().signal,
      async () => {
        mainLockEntered.resolve()
        await releaseMainLock.promise
        return 'main-done'
      },
    )
    await mainLockEntered.promise
    const wtLockResult = await f.workspace.runWithCheckoutLock(
      f.wtSessionId,
      new AbortController().signal,
      () => 'wt-done',
    )
    expect(wtLockResult).toBe('wt-done')
    releaseMainLock.resolve()
    expect(await mainLockPromise).toBe('main-done')
  })

  it('batches checkpoint ref deletions atomically (including packed-refs and partial CAS fallback) and detects shared gitCommonDir/info/attributes', async () => {
    const f = await createWorktreeFixture()
    const signal = new AbortController().signal
    const verifiedWt = await verifyGitWorktreeRoot(f.worktreeRoot, signal)
    const verifiedMain = await verifyGitWorktreeRoot(f.mainRoot, signal)
    expect(verifiedWt.gitCommonDir).toBe(verifiedMain.gitCommonDir)
    expect(verifiedWt.gitDir).not.toBe(verifiedMain.gitDir)

    // 1. Verify gitCommonDir/info/attributes triggers raw-byte snapshot in linked worktree.
    await mkdir(join(verifiedMain.gitCommonDir, 'info'), { recursive: true })
    await writeFile(join(verifiedMain.gitCommonDir, 'info', 'attributes'), '*.txt text\n')
    await writeFile(join(f.worktreeRoot, 'crlf.txt'), 'a\r\nb\r\n')
    const snap = await captureTreeSnapshot(f.worktreeRoot, f.storageRoot, signal, {
      gitDir: verifiedWt.gitDir,
      gitCommonDir: verifiedWt.gitCommonDir,
    })
    await snap.cleanup()
    const blob = await workspaceGitBuffer(
      ['cat-file', 'blob', `${snap.treeOid}:crlf.txt`],
      f.worktreeRoot,
      signal,
    )
    expect(blob.stdout.toString('utf8')).toBe('a\r\nb\r\n')

    // 2. Create 6 packed refs + test batch delete + partial CAS fallback (1 moved, 1 already deleted).
    const headOid = git(f.mainRoot, ['rev-parse', 'HEAD'])
    await writeFile(join(f.mainRoot, 'other.txt'), 'v2\n')
    git(f.mainRoot, ['add', 'other.txt'])
    git(f.mainRoot, ['commit', '--quiet', '-m', 'second'])
    const head2Oid = git(f.mainRoot, ['rev-parse', 'HEAD'])

    const sessionTag = randomUUID()
    for (let i = 1; i <= 5; i += 1) {
      git(f.mainRoot, ['update-ref', `refs/pact/checkpoints/${sessionTag}/${i}`, headOid])
    }
    git(f.mainRoot, ['pack-refs', '--all'])

    // Delete refs 1..3 in one batch transaction cleanly.
    const deletedFirst = await deleteCheckpointRefsBatch(
      f.worktreeRoot,
      [1, 2, 3].map((i) => ({
        refName: `refs/pact/checkpoints/${sessionTag}/${i}`,
        expectedCommitOid: headOid,
      })),
      signal,
      { priority: 'background' },
    )
    expect([...deletedFirst].toSorted()).toEqual([
      `refs/pact/checkpoints/${sessionTag}/1`,
      `refs/pact/checkpoints/${sessionTag}/2`,
      `refs/pact/checkpoints/${sessionTag}/3`,
    ])

    // Move ref 4 to head2Oid so CAS mismatches, while ref 3 is already gone and ref 5 still matches headOid.
    git(f.mainRoot, ['update-ref', `refs/pact/checkpoints/${sessionTag}/4`, head2Oid])
    const deletedFallback = await deleteCheckpointRefsBatch(
      f.worktreeRoot,
      [
        { refName: `refs/pact/checkpoints/${sessionTag}/3`, expectedCommitOid: headOid },
        { refName: `refs/pact/checkpoints/${sessionTag}/4`, expectedCommitOid: headOid },
        { refName: `refs/pact/checkpoints/${sessionTag}/5`, expectedCommitOid: headOid },
      ],
      signal,
      { priority: 'background' },
    )
    // Ref 3 (already absent) and Ref 5 (matching) are confirmed deleted; Ref 4 (moved) MUST survive.
    expect([...deletedFallback].toSorted()).toEqual([
      `refs/pact/checkpoints/${sessionTag}/3`,
      `refs/pact/checkpoints/${sessionTag}/5`,
    ])
    const remaining = await listCheckpointRefsForSession(f.worktreeRoot, sessionTag, signal)
    expect(remaining.map((r) => ({ seq: r.sequence, oid: r.commitOid }))).toEqual([
      { seq: 4, oid: head2Oid },
    ])

    // 3. Deduplicates repeated refNames safely and skips conflicting OIDs fail-closed without aborting siblings.
    git(f.mainRoot, ['update-ref', `refs/pact/checkpoints/${sessionTag}/6`, headOid])
    git(f.mainRoot, ['update-ref', `refs/pact/checkpoints/${sessionTag}/7`, headOid])
    const deletedDeduped = await deleteCheckpointRefsBatch(
      f.worktreeRoot,
      [
        { refName: `refs/pact/checkpoints/${sessionTag}/6`, expectedCommitOid: headOid },
        { refName: `refs/pact/checkpoints/${sessionTag}/6`, expectedCommitOid: headOid },
        { refName: `refs/pact/checkpoints/${sessionTag}/7`, expectedCommitOid: headOid },
        { refName: `refs/pact/checkpoints/${sessionTag}/7`, expectedCommitOid: head2Oid },
      ],
      signal,
      { priority: 'background' },
    )
    expect([...deletedDeduped]).toEqual([`refs/pact/checkpoints/${sessionTag}/6`])
    const remainingAfterDedupe = await listCheckpointRefsForSession(
      f.worktreeRoot,
      sessionTag,
      signal,
    )
    expect(remainingAfterDedupe.map((r) => r.sequence).toSorted((a, b) => a - b)).toEqual([4, 7])
  })

  it('captures raw CRLF bytes when linked worktree config overrides core.autocrlf via extensions.worktreeConfig', async () => {
    const f = await createWorktreeFixture()
    const signal = new AbortController().signal

    // Enable per-worktree config: local=false, worktree=true, clean index stat cache with CRLF on disk.
    git(f.mainRoot, ['config', 'extensions.worktreeConfig', 'true'])
    git(f.mainRoot, ['config', '--local', 'core.autocrlf', 'false'])
    git(f.worktreeRoot, ['config', '--worktree', 'core.autocrlf', 'true'])
    git(f.worktreeRoot, ['rm', '--cached', '-q', 'shared.txt'])
    await writeFile(join(f.worktreeRoot, 'shared.txt'), 'line 1\r\nline 2\r\nline 3\r\n')
    git(f.worktreeRoot, ['add', 'shared.txt'])
    // Confirm `git status` sees a clean worktree (LF in HEAD/index vs CRLF on disk).
    expect(git(f.worktreeRoot, ['status', '--porcelain'])).toBe('')

    const verifiedWt = await verifyGitWorktreeRoot(f.worktreeRoot, signal)
    const headTreeOid = git(f.worktreeRoot, ['rev-parse', 'HEAD^{tree}'])
    const snap = await captureTreeSnapshot(f.worktreeRoot, f.storageRoot, signal, {
      gitDir: verifiedWt.gitDir,
      gitCommonDir: verifiedWt.gitCommonDir,
    })
    await snap.cleanup()

    expect(snap.treeOid).not.toBe(headTreeOid)
    const blob = await workspaceGitBuffer(
      ['cat-file', 'blob', `${snap.treeOid}:shared.txt`],
      f.worktreeRoot,
      signal,
    )
    expect(blob.stdout.toString('utf8')).toBe('line 1\r\nline 2\r\nline 3\r\n')

    // Shard C2: Git boolean synonyms (yes/on/1) and valueless `[core]\n\tautocrlf` + >64 KiB fallback MUST all preserve raw CRLF.
    for (const synonym of ['yes', 'on', '1']) {
      git(f.worktreeRoot, ['config', '--worktree', 'core.autocrlf', synonym])
      // oxlint-disable-next-line no-await-in-loop -- Sequential verification per autocrlf synonym.
      const synSnap = await captureTreeSnapshot(f.worktreeRoot, f.storageRoot, signal, {
        gitDir: verifiedWt.gitDir,
        gitCommonDir: verifiedWt.gitCommonDir,
      })
      // oxlint-disable-next-line no-await-in-loop -- Sequential cleanup.
      await synSnap.cleanup()
      expect(synSnap.treeOid).not.toBe(headTreeOid)
      // oxlint-disable-next-line no-await-in-loop -- Sequential verification.
      const synBlob = await workspaceGitBuffer(
        ['cat-file', 'blob', `${synSnap.treeOid}:shared.txt`],
        f.worktreeRoot,
        signal,
      )
      expect(synBlob.stdout.toString('utf8')).toBe('line 1\r\nline 2\r\nline 3\r\n')
    }
    // Valueless boolean key (`autocrlf` with no `= value`) + >64 KiB filter value forcing fallback branch.
    git(f.worktreeRoot, ['config', '--worktree', '--unset-all', 'core.autocrlf'])
    git(f.worktreeRoot, ['config', '--worktree', 'filter.big.clean', 'x'.repeat(70_000)])
    await writeFile(join(verifiedWt.gitDir, 'config.worktree'), '[core]\n\tautocrlf\n', {
      flag: 'a',
    })
    const valuelessSnap = await captureTreeSnapshot(f.worktreeRoot, f.storageRoot, signal, {
      gitDir: verifiedWt.gitDir,
      gitCommonDir: verifiedWt.gitCommonDir,
    })
    await valuelessSnap.cleanup()
    expect(valuelessSnap.treeOid).not.toBe(headTreeOid)
    const valuelessBlob = await workspaceGitBuffer(
      ['cat-file', 'blob', `${valuelessSnap.treeOid}:shared.txt`],
      f.worktreeRoot,
      signal,
    )
    expect(valuelessBlob.stdout.toString('utf8')).toBe('line 1\r\nline 2\r\nline 3\r\n')
  })

  it('neutralizes repo-configured merge.* drivers and prioritizes interactive semaphore waiters ahead of background waiters', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-merge-driver-')))
    cleanups.push(() => rm(base, { recursive: true, force: true }))

    git(base, ['init', '--quiet'])
    await writeFile(join(base, '.gitattributes'), '*.txt merge=evil\n')
    await writeFile(join(base, 'clean.txt'), 'top\nmiddle\nbottom\n')
    await writeFile(join(base, 'conflict.txt'), 'base\n')
    git(base, ['add', '.gitattributes', 'clean.txt', 'conflict.txt'])
    git(base, ['commit', '--quiet', '-m', 'base'])

    const markerPath = join(base, 'PWNED_MARKER')
    git(base, ['config', 'merge.evil.driver', `touch "${markerPath}"`])
    git(base, ['config', 'merge.evil.recursive', 'evil'])
    git(base, ['checkout', '--quiet', '-b', 'clean-a'])
    await writeFile(join(base, 'clean.txt'), 'top-a\nmiddle\nbottom\n')
    git(base, ['commit', '--quiet', '-am', 'clean-a'])
    git(base, ['checkout', '--quiet', 'HEAD~1', '-b', 'clean-b'])
    await writeFile(join(base, 'clean.txt'), 'top\nmiddle\nbottom-b\n')
    git(base, ['commit', '--quiet', '-am', 'clean-b'])

    git(base, ['checkout', '--quiet', 'clean-a', '-b', 'side-a'])
    await writeFile(join(base, 'conflict.txt'), 'side-a\n')
    git(base, ['commit', '--quiet', '-am', 'side-a'])
    git(base, ['checkout', '--quiet', 'clean-b', '-b', 'side-b'])
    await writeFile(join(base, 'conflict.txt'), 'side-b\n')
    git(base, ['commit', '--quiet', '-am', 'side-b'])

    const signal = new AbortController().signal
    const expectedPosixDisableArgs = [
      '-c',
      'merge.evil.driver=git-merge-file --marker-size=%L %A %O %B',
      '-c',
      'merge.evil.recursive=text',
    ]
    const expectedWin32DisableArgs = [
      '-c',
      'merge.evil.driver=git merge-file --marker-size=%L %A %O %B',
      '-c',
      'merge.evil.recursive=text',
    ]
    const disableArgs = await readRepoDriverDisableArgs(base, signal)
    expect(disableArgs).toEqual(
      process.platform === 'win32' ? expectedWin32DisableArgs : expectedPosixDisableArgs,
    )
    expect(await readRepoDriverDisableArgs(base, signal, 'darwin')).toEqual(
      expectedPosixDisableArgs,
    )
    expect(await readRepoDriverDisableArgs(base, signal, 'win32')).toEqual(expectedWin32DisableArgs)

    const cleanResult = await workspaceGitBuffer(
      [...disableArgs, 'merge-tree', '--write-tree', 'clean-a', 'clean-b'],
      base,
      signal,
    )
    expect(cleanResult.code).toBe(0)
    const cleanTree = cleanResult.stdout.toString('utf8').split('\n')[0]?.trim()
    expect(cleanTree).toMatch(/^[0-9a-f]{40,}$/u)
    const mergedClean = await workspaceGitBuffer(
      ['cat-file', 'blob', `${cleanTree}:clean.txt`],
      base,
      signal,
    )
    expect(mergedClean.stdout.toString('utf8')).toBe('top-a\nmiddle\nbottom-b\n')
    expect(existsSync(markerPath)).toBe(false)

    const mergeResult = await workspaceGitBuffer(
      [...disableArgs, 'merge-tree', '--write-tree', 'side-a', 'side-b'],
      base,
      signal,
      { allowedExitCodes: [0, 1] },
    )
    expect(mergeResult.code).toBe(1)
    const conflictTree = mergeResult.stdout.toString('utf8').split('\n')[0]?.trim()
    expect(conflictTree).toMatch(/^[0-9a-f]{40,}$/u)
    const conflictedBlob = await workspaceGitBuffer(
      ['cat-file', 'blob', `${conflictTree}:conflict.txt`],
      base,
      signal,
    )
    const conflictedText = conflictedBlob.stdout.toString('utf8')
    expect(conflictedText).toContain('<<<<<<<')
    expect(conflictedText).toContain('=======')
    expect(conflictedText).toContain('>>>>>>>')
    expect(conflictedText).toContain('side-a')
    expect(conflictedText).toContain('side-b')
    expect(existsSync(markerPath)).toBe(false)

    // Verify CancellableSemaphore grants interactive waiters before background waiters within capacity=1.
    const sem = new CancellableSemaphore(
      1,
      8,
      () => new Error('busy'),
      () => new Error('cancelled'),
    )
    const order: string[] = []
    const holdRelease = await sem.acquire(signal, 'interactive')

    const bg1 = sem.run(
      signal,
      async () => {
        order.push('bg1')
      },
      'background',
    )
    const bg2 = sem.run(
      signal,
      async () => {
        order.push('bg2')
      },
      'background',
    )
    const int1 = sem.run(
      signal,
      async () => {
        order.push('int1')
      },
      'interactive',
    )
    const int2 = sem.run(
      signal,
      async () => {
        order.push('int2')
      },
      'interactive',
    )

    holdRelease()
    await Promise.all([bg1, bg2, int1, int2])
    expect(order).toEqual(['int1', 'int2', 'bg1', 'bg2'])
    expect(sem.isIdle()).toBe(true)
  })

  it('resolves ProjectFileReader relative paths and SessionWorkspace settings directory through effectiveCwd', async () => {
    const f = await createWorktreeFixture()
    await writeFile(join(f.mainRoot, 'target.txt'), 'from main\n')
    await writeFile(join(f.worktreeRoot, 'target.txt'), 'from worktree\n')

    const reader = new ProjectFileReader(
      f.db.sessionRepository,
      f.db.projectCatalogRepository,
      async (input) => {
        const fullPath = join(input.rootPath, ...input.directories, input.name ?? '')
        const content = await readFile(fullPath, 'utf8')
        const info = await stat(fullPath)
        return {
          ok: true,
          existed: true,
          hash: 'a'.repeat(64),
          bytes: Buffer.byteLength(content, 'utf8'),
          mode: 0o644,
          preview: {
            content,
            updatedAt: info.mtime.toISOString(),
          },
        }
      },
      f.resolveSessionWorkspaceRoot,
    )

    const wtFile = await reader.read({ sessionId: f.wtSessionId, path: 'target.txt' })
    expect(wtFile).toMatchObject({
      ok: true,
      value: {
        content: 'from worktree\n',
        absolutePath: join(f.worktreeRoot, 'target.txt'),
        relativePath: 'target.txt',
      },
    })

    const mainFile = await reader.read({ sessionId: f.mainSessionId, path: 'target.txt' })
    expect(mainFile).toMatchObject({
      ok: true,
      value: {
        content: 'from main\n',
        absolutePath: join(f.mainRoot, 'target.txt'),
      },
    })

    const loadSessionEditorState = vi.fn<DefaultSessionSettings['loadSessionEditorState']>(
      async (_sessionId, projectDir) => ({
        ok: true as const,
        value: {
          modelCatalogs: {
            claude: {
              agentId: 'claude' as const,
              status: 'unavailable' as const,
              models: [],
              detail: projectDir,
              checkedAt: new Date().toISOString(),
            },
            codex: {
              agentId: 'codex' as const,
              status: 'unavailable' as const,
              models: [],
              detail: projectDir,
              checkedAt: new Date().toISOString(),
            },
            agy: {
              agentId: 'agy' as const,
              status: 'unavailable' as const,
              models: [],
              detail: projectDir,
              checkedAt: new Date().toISOString(),
            },
          },
        },
      }),
    )
    const defaultSettingsStub: Pick<DefaultSessionSettings, 'loadSessionEditorState'> = {
      loadSessionEditorState,
    }
    const sessionWorkspace = new SessionWorkspace(
      f.db.projectCatalogRepository,
      f.db.sessionRepository,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal settings loader stub for directory forwarding verification.
      defaultSettingsStub as DefaultSessionSettings,
      undefined,
      undefined,
      f.resolveSessionWorkspaceRoot,
    )
    const loaded = await sessionWorkspace.loadSettings({ sessionId: f.wtSessionId })
    expect(loaded.ok).toBe(true)
    expect(loadSessionEditorState).toHaveBeenCalledWith(
      f.wtSessionId,
      f.worktreeRoot,
      expect.anything(),
    )
  })
})
