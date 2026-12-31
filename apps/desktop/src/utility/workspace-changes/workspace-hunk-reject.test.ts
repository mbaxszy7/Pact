import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildFileLineRangeCommentAnchor,
  defaultBuiltInAdvisorRole,
  type DefaultSessionSettings,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { defaultResolveSessionWorkspaceRoot } from '../session-workspace/session-workspace-root'
import {
  resolveProtectedLiveDbPaths,
  verifyGitWorktreeRootWithMetadata,
} from './git-checkpoint-store'
import { WorkspaceChanges } from './workspace-changes'
import {
  executeWorkspaceHunkReject,
  sha256Hex,
  sliceRawLineRange,
  spliceRejectedHunkBytes,
} from './workspace-hunk-reject'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up each temporary fixture sequentially.
    await fn()
  }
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

async function createRepoFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-hunk-reject-')))
  const rootDir = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(rootDir, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  git(rootDir, ['init', '-b', 'main', '--quiet'])
  await writeFile(
    join(rootDir, 'app.ts'),
    ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', ''].join('\n'),
    'utf8',
  )
  await writeFile(join(rootDir, 'deleted.ts'), 'export const gone = true\n', 'utf8')
  git(rootDir, ['add', '.'])
  git(rootDir, ['commit', '--quiet', '-m', 'initial'])
  const headOid = git(rootDir, ['rev-parse', 'HEAD'])

  const canonicalRoot = await realpath(rootDir)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Hunk Reject Repo',
    directoryPath: canonicalRoot,
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Review Session', createdAt },
    defaultSettings,
  )

  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    defaultResolveSessionWorkspaceRoot,
  )

  cleanups.push(async () => {
    await workspace.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  return { base, canonicalRoot, db, dbPath, headOid, projectId, sessionId, storageRoot, workspace }
}

describe('spliceRejectedHunkBytes', () => {
  it('preserves CRLF line endings and untouched bytes verbatim', () => {
    const before = Buffer.from('a\r\nb\r\nc\r\nd\r\n', 'utf8')
    const live = Buffer.from('a\r\nB_EDITED\r\nc\r\nD_EDITED\r\n', 'utf8')
    const bSlice = sliceRawLineRange(before, 2, 1).slice
    const lSlice = sliceRawLineRange(live, 2, 1).slice

    const { nextBytes } = spliceRejectedHunkBytes({
      beforeBytes: before,
      liveBytes: live,
      origStartLine: 2,
      origLineCount: 1,
      modStartLine: 2,
      modLineCount: 1,
      expectedBeforeSha256: sha256Hex(before),
      expectedLiveSha256: sha256Hex(live),
      hunkBeforeSha256: sha256Hex(bSlice),
      hunkAfterSha256: sha256Hex(lSlice),
    })

    expect(nextBytes.toString('utf8')).toBe('a\r\nb\r\nc\r\nD_EDITED\r\n')
  })

  it('handles pure insertion (origLineCount=0) and pure deletion (modLineCount=0) at EOF without trailing newline', () => {
    const before = Buffer.from('line1\nline2', 'utf8')
    const liveWithInsert = Buffer.from('line1\ninserted\nline2', 'utf8')
    const insSlice = sliceRawLineRange(liveWithInsert, 2, 1).slice

    const revertedInsert = spliceRejectedHunkBytes({
      beforeBytes: before,
      liveBytes: liveWithInsert,
      origStartLine: 2,
      origLineCount: 0,
      modStartLine: 2,
      modLineCount: 1,
      expectedBeforeSha256: sha256Hex(before),
      expectedLiveSha256: sha256Hex(liveWithInsert),
      hunkBeforeSha256: sha256Hex(Buffer.alloc(0)),
      hunkAfterSha256: sha256Hex(insSlice),
    })
    expect(revertedInsert.nextBytes.toString('utf8')).toBe('line1\nline2')

    // Pure insertion at EOF without trailing newline: must not leave a stray newline.
    const liveEofAppend = Buffer.from('line1\nline2\nline3', 'utf8')
    const eofAppendSlice = sliceRawLineRange(liveEofAppend, 3, 1).slice
    const revertedEofAppend = spliceRejectedHunkBytes({
      beforeBytes: before,
      liveBytes: liveEofAppend,
      origStartLine: 3,
      origLineCount: 0,
      modStartLine: 3,
      modLineCount: 1,
      expectedBeforeSha256: sha256Hex(before),
      expectedLiveSha256: sha256Hex(liveEofAppend),
      hunkBeforeSha256: sha256Hex(Buffer.alloc(0)),
      hunkAfterSha256: sha256Hex(eofAppendSlice),
    })
    expect(revertedEofAppend.nextBytes.toString('utf8')).toBe('line1\nline2')

    // Trailing newline added (`a\nb` -> `a\nb\n`) and removed (`a\nb\n` -> `a\nb`) using Monaco coordinates.
    const noLf = Buffer.from('a\nb', 'utf8')
    const withLf = Buffer.from('a\nb\n', 'utf8')
    const addedLfRevert = spliceRejectedHunkBytes({
      beforeBytes: noLf,
      liveBytes: withLf,
      origStartLine: 3,
      origLineCount: 0,
      modStartLine: 3,
      modLineCount: 1,
      expectedBeforeSha256: sha256Hex(noLf),
      expectedLiveSha256: sha256Hex(withLf),
      hunkBeforeSha256: sha256Hex(Buffer.alloc(0)),
      hunkAfterSha256: sha256Hex(sliceRawLineRange(withLf, 3, 1).slice),
    })
    expect(addedLfRevert.nextBytes.toString('utf8')).toBe('a\nb')

    const removedLfRevert = spliceRejectedHunkBytes({
      beforeBytes: withLf,
      liveBytes: noLf,
      origStartLine: 3,
      origLineCount: 1,
      modStartLine: 3,
      modLineCount: 0,
      expectedBeforeSha256: sha256Hex(withLf),
      expectedLiveSha256: sha256Hex(noLf),
      hunkBeforeSha256: sha256Hex(sliceRawLineRange(withLf, 3, 1).slice),
      hunkAfterSha256: sha256Hex(Buffer.alloc(0)),
    })
    expect(removedLfRevert.nextBytes.toString('utf8')).toBe('a\nb\n')

    // Tracked 0-byte file modified (`""` -> `"hello\n"`).
    const emptyBuf = Buffer.alloc(0)
    const populatedBuf = Buffer.from('hello\n', 'utf8')
    const emptyRevert = spliceRejectedHunkBytes({
      beforeBytes: emptyBuf,
      liveBytes: populatedBuf,
      origStartLine: 1,
      origLineCount: 1,
      modStartLine: 1,
      modLineCount: 2,
      expectedBeforeSha256: sha256Hex(emptyBuf),
      expectedLiveSha256: sha256Hex(populatedBuf),
      hunkBeforeSha256: sha256Hex(sliceRawLineRange(emptyBuf, 1, 1).slice),
      hunkAfterSha256: sha256Hex(sliceRawLineRange(populatedBuf, 1, 2).slice),
    })
    expect(emptyRevert.nextBytes.toString('utf8')).toBe('')

    const beforeWithThree = Buffer.from('line1\nline2\nline3', 'utf8')
    const liveDeletedEof = Buffer.from('line1\nline2', 'utf8')
    const delSlice = sliceRawLineRange(beforeWithThree, 3, 1).slice

    const revertedDelete = spliceRejectedHunkBytes({
      beforeBytes: beforeWithThree,
      liveBytes: liveDeletedEof,
      origStartLine: 3,
      origLineCount: 1,
      modStartLine: 3,
      modLineCount: 0,
      expectedBeforeSha256: sha256Hex(beforeWithThree),
      expectedLiveSha256: sha256Hex(liveDeletedEof),
      hunkBeforeSha256: sha256Hex(delSlice),
      hunkAfterSha256: sha256Hex(Buffer.alloc(0)),
    })
    expect(revertedDelete.nextBytes.toString('utf8')).toBe('line1\nline2\nline3')
  })

  it('rejects stale SHA-256 hashes with CONFLICT', () => {
    const before = Buffer.from('a\nb\n', 'utf8')
    const live = Buffer.from('a\nB\n', 'utf8')
    expect(() =>
      spliceRejectedHunkBytes({
        beforeBytes: before,
        liveBytes: live,
        origStartLine: 2,
        origLineCount: 1,
        modStartLine: 2,
        modLineCount: 1,
        expectedBeforeSha256: sha256Hex(before),
        expectedLiveSha256: '0'.repeat(64),
        hunkBeforeSha256: sha256Hex(Buffer.from('b\n')),
        hunkAfterSha256: sha256Hex(Buffer.from('B\n')),
      }),
    ).toThrow(/changed on disk/i)
  })
})

describe('WorkspaceChanges.rejectHunk + comment sync + coalescing', () => {
  it('checks overlapping unqueued drafts before disk write, confirms discard, re-anchors downstream drafts, and persists review decisions', async () => {
    const f = await createRepoFixture()
    const scopeKey = `uncommitted:${f.headOid}`
    const beforeBuf = await readFile(join(f.canonicalRoot, 'app.ts'))
    const liveContent = [
      'line1',
      'NEW_2A',
      'NEW_2B',
      'line3',
      'line4',
      'line5',
      'line6',
      'line7',
      '',
    ].join('\n')
    await writeFile(join(f.canonicalRoot, 'app.ts'), liveContent, 'utf8')
    const liveBuf = Buffer.from(liveContent, 'utf8')
    const liveSha = sha256Hex(liveBuf)

    // Save 2 unqueued draft comments: one overlapping line 2, one downstream at line 7.
    const overlapAnchor = buildFileLineRangeCommentAnchor(
      { relativePath: 'app.ts', anchorPath: 'app.ts', content: liveContent, contentHash: liveSha },
      2,
      2,
    )
    const downstreamAnchor = buildFileLineRangeCommentAnchor(
      { relativePath: 'app.ts', anchorPath: 'app.ts', content: liveContent, contentHash: liveSha },
      7,
      7,
    )
    expect(overlapAnchor.ok && downstreamAnchor.ok).toBe(true)
    if (!overlapAnchor.ok || !downstreamAnchor.ok) return

    const overlapId = randomUUID()
    const downstreamId = randomUUID()
    f.db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: overlapId,
      expectedCommentsRevision: 0,
      body: 'Overlapping comment',
      anchor: overlapAnchor.anchor,
    })
    f.db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: downstreamId,
      expectedCommentsRevision: 1,
      body: 'Downstream comment',
      anchor: downstreamAnchor.anchor,
    })

    // Persist a review decision and verify CRUD.
    f.db.conversationRepository.setCodeReviewDecision({
      sessionId: f.sessionId,
      scopeKey,
      filePath: 'app.ts',
      hunkKeys: ['hunk-1'],
      decision: 'accepted',
      baseHash: sha256Hex(beforeBuf),
      modifiedHash: liveSha,
    })
    expect(
      f.db.conversationRepository.listCodeReviewDecisions({ sessionId: f.sessionId, scopeKey })
        .decisions,
    ).toHaveLength(1)

    const bSlice = sliceRawLineRange(beforeBuf, 2, 1).slice
    const lSlice = sliceRawLineRange(liveBuf, 2, 2).slice
    const baseRequest = {
      sessionId: f.sessionId,
      scope: 'uncommitted' as const,
      scopeKey,
      path: 'app.ts',
      hunkKey: 'hunk-1',
      origStartLine: 2,
      origLineCount: 1,
      modStartLine: 2,
      modLineCount: 2,
      expectedBeforeSha256: sha256Hex(beforeBuf),
      expectedLiveSha256: liveSha,
      hunkBeforeSha256: sha256Hex(bSlice),
      hunkAfterSha256: sha256Hex(lSlice),
    }

    const findOverlappingDrafts = (params: {
      filePath: string
      modStartLine: number
      modLineCount: number
      wholeFile: boolean
    }) =>
      f.db.conversationRepository.findOverlappingUnqueuedFileDrafts({
        sessionId: f.sessionId,
        ...params,
      })

    // First attempt without discard confirmation must abort BEFORE touching disk.
    const first = await f.workspace.rejectHunk(baseRequest, { findOverlappingDrafts })
    expect(first).toMatchObject({
      status: 'confirm_comment_discard',
      overlappingDraftCommentIds: [overlapId],
    })
    expect(first.status === 'confirm_comment_discard' && typeof first.commentsRevision).toBe(
      'number',
    )
    expect(await readFile(join(f.canonicalRoot, 'app.ts'), 'utf8')).toBe(liveContent)

    const confirmedCommentsRevision =
      first.status === 'confirm_comment_discard' ? first.commentsRevision : undefined

    // Confirmed attempt applies splice, discards overlapping draft, and shifts downstream draft 7 -> 6.
    const second = await f.workspace.rejectHunk(
      {
        ...baseRequest,
        discardOverlappingDraftCommentIds: [overlapId],
        expectedCommentsRevision: confirmedCommentsRevision,
      },
      {
        findOverlappingDrafts,
        onCommittedInTransaction: (tx, now, params) =>
          f.db.conversationRepository.applyHunkRejectPostCommitInTx(tx, {
            sessionId: f.sessionId,
            scopeKey,
            filePath: params.filePath,
            hunkKey: 'hunk-1',
            origLineCount: 1,
            modStartLine: 2,
            modLineCount: 2,
            wholeFile: false,
            preRejectLiveSha256: params.preRejectLiveSha256,
            expectedCommentsRevision: params.expectedCommentsRevision,
            newLiveContent: params.newLiveContent,
            newLiveSha256: params.newLiveSha256,
            discardCommentIds: params.discardCommentIds,
            now,
          }),
      },
    )

    expect(second).toMatchObject({
      status: 'applied',
      discardedCommentIds: [overlapId],
      reanchoredCommentCount: 1,
    })
    expect(await readFile(join(f.canonicalRoot, 'app.ts'), 'utf8')).toBe(beforeBuf.toString('utf8'))

    const draftsPage = f.db.conversationRepository.readPage({
      sessionId: f.sessionId,
      scope: 'drafts',
    })
    expect(draftsPage.scope).toBe('drafts')
    if (draftsPage.scope !== 'drafts') return
    expect(draftsPage.comments).toHaveLength(1)
    const remaining = draftsPage.comments[0]!
    expect(remaining.id).toBe(downstreamId)
    expect(remaining.anchor).toMatchObject({
      type: 'file',
      startLine: 6,
      endLine: 6,
      contentHash: sha256Hex(beforeBuf),
    })
  })

  it('unlinks added file with empty parent pruning, restores deleted file, and coalesces >4 hunk_rejected sync events', async () => {
    const f = await createRepoFixture()
    const scopeKey = `uncommitted:${f.headOid}`

    // 1. Added file in nested directory -> reject whole file unlinks file & prunes empty dir.
    const nestedDir = join(f.canonicalRoot, 'nested/sub')
    await mkdir(nestedDir, { recursive: true })
    const addedBytes = Buffer.from('export const brandNew = 1\n', 'utf8')
    await writeFile(join(nestedDir, 'new.ts'), addedBytes)

    const addedRes = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'nested/sub/new.ts',
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 0,
      modStartLine: 1,
      modLineCount: 1,
      expectedBeforeSha256: null,
      expectedLiveSha256: sha256Hex(addedBytes),
    })
    expect(addedRes.status).toBe('applied')
    expect(existsSync(join(nestedDir, 'new.ts'))).toBe(false)
    expect(existsSync(join(f.canonicalRoot, 'nested'))).toBe(false)

    // 2. Deleted file -> reject whole file restores it atomically.
    const deletedBefore = Buffer.from('export const gone = true\n', 'utf8')
    await rm(join(f.canonicalRoot, 'deleted.ts'))
    expect(existsSync(join(f.canonicalRoot, 'deleted.ts'))).toBe(false)

    const delRes = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'deleted.ts',
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 1,
      modStartLine: 1,
      modLineCount: 0,
      expectedBeforeSha256: sha256Hex(deletedBefore),
      expectedLiveSha256: null,
    })
    expect(delRes.status).toBe('applied')
    expect(await readFile(join(f.canonicalRoot, 'deleted.ts'), 'utf8')).toBe(
      'export const gone = true\n',
    )

    // 3. Reject 4 more added files (>4 total rejects) -> unseenWorkspaceStateEvents coalesces all into 1 event!
    for (let i = 0; i < 4; i += 1) {
      const name = `extra-${i}.ts`
      const content = Buffer.from(`export const x${i} = ${i}\n`, 'utf8')
      // oxlint-disable-next-line no-await-in-loop -- Sequential file creation and rejection for coalescing test.
      await writeFile(join(f.canonicalRoot, name), content)
      // oxlint-disable-next-line no-await-in-loop -- Sequential hunk rejects test >4 event coalescing.
      await f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: name,
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 1,
        expectedBeforeSha256: null,
        expectedLiveSha256: sha256Hex(content),
      })
    }

    const unseen = f.db.conversationRepository.unseenWorkspaceStateEvents(f.sessionId, 'codex', 1)
    expect(unseen.events).toHaveLength(1)
    const rejectedEvent = unseen.events[0]
    expect(rejectedEvent?.kind).toBe('hunk_rejected')
    if (rejectedEvent?.kind !== 'hunk_rejected') throw new Error('expected hunk_rejected event')
    expect(rejectedEvent.appliedFileCount).toBe(6)
    const syncedPaths = new Set(rejectedEvent.files.map((item) => item.path))
    expect(syncedPaths.has('nested/sub/new.ts')).toBe(true)
    expect(syncedPaths.has('deleted.ts')).toBe(true)
    expect(syncedPaths.has('extra-0.ts')).toBe(true)
    expect(syncedPaths.has('extra-3.ts')).toBe(true)
  })

  it('R06: enforces B1 comment revision guard, B2 hash-strict re-anchoring, B3 baseline exclusion, B4 exec mode restore, and B10 single-row __file__ exception', async () => {
    const f = await createRepoFixture()

    // B4: Commit an executable script (0o755) so whole-file reject must restore +x permission bit.
    const scriptPath = join(f.canonicalRoot, 'run.sh')
    const beforeScript = Buffer.from('#!/bin/sh\necho before\n', 'utf8')
    await writeFile(scriptPath, beforeScript)
    await chmod(scriptPath, 0o755)
    git(f.canonicalRoot, ['add', 'run.sh'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'add executable script'])
    const headOid = git(f.canonicalRoot, ['rev-parse', 'HEAD'])
    const scopeKey = `uncommitted:${headOid}`

    // Overwrite script and strip +x bit on disk.
    const modifiedScript = Buffer.from('#!/bin/sh\necho after\n', 'utf8')
    await writeFile(scriptPath, modifiedScript)
    await chmod(scriptPath, 0o644)

    const execRestore = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'run.sh',
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 2,
      modStartLine: 1,
      modLineCount: 2,
      expectedBeforeSha256: sha256Hex(beforeScript),
      expectedLiveSha256: sha256Hex(modifiedScript),
    })
    expect(execRestore.status).toBe('applied')
    expect(await readFile(scriptPath, 'utf8')).toBe(beforeScript.toString('utf8'))
    const modeAfter = (await stat(scriptPath)).mode & 0o777
    expect(process.platform === 'win32' || (modeAfter & 0o111) > 0).toBe(true)

    // B3: Protective restore checkpoints created by rejectHunk must NEVER become session baseline.
    expect(f.db.workspaceChangesRepository.findBaselineCheckpoint(f.sessionId)).toBeUndefined()

    // B1 + B2: Setup live modification on app.ts with overlapping draft + stale-hash downstream draft.
    const beforeBuf = await readFile(join(f.canonicalRoot, 'app.ts'))
    const liveContent = [
      'line1',
      'newA',
      'newB',
      'line3',
      'line4',
      'line5',
      'line6',
      'line7',
      '',
    ].join('\n')
    const liveBuf = Buffer.from(liveContent, 'utf8')
    await writeFile(join(f.canonicalRoot, 'app.ts'), liveBuf)
    const liveSha = sha256Hex(liveBuf)

    const overlapAnchor = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'app.ts',
        anchorPath: 'app.ts',
        content: liveContent,
        contentHash: liveSha,
      },
      2,
      3,
    )
    expect(overlapAnchor.ok).toBe(true)
    if (!overlapAnchor.ok) return
    const overlapId = randomUUID()
    f.db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: overlapId,
      expectedCommentsRevision: 0,
      anchor: overlapAnchor.anchor,
      body: 'Overlap comment',
    })

    // Downstream comment anchored to an OLD file revision hash -> MUST NOT be shifted (B2).
    const staleAnchor = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'app.ts',
        anchorPath: 'app.ts',
        content: liveContent,
        contentHash: 'f'.repeat(64),
      },
      7,
      7,
    )
    expect(staleAnchor.ok).toBe(true)
    if (!staleAnchor.ok) return
    const staleId = randomUUID()
    f.db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: staleId,
      expectedCommentsRevision: 1,
      anchor: staleAnchor.anchor,
      body: 'Stale revision comment',
    })

    const bSlice = sliceRawLineRange(beforeBuf, 2, 1).slice
    const lSlice = sliceRawLineRange(liveBuf, 2, 2).slice
    const baseReq = {
      sessionId: f.sessionId,
      scope: 'uncommitted' as const,
      scopeKey,
      path: 'app.ts',
      hunkKey: 'hunk-b1',
      origStartLine: 2,
      origLineCount: 1,
      modStartLine: 2,
      modLineCount: 2,
      expectedBeforeSha256: sha256Hex(beforeBuf),
      expectedLiveSha256: liveSha,
      hunkBeforeSha256: sha256Hex(bSlice),
      hunkAfterSha256: sha256Hex(lSlice),
    }

    const findOverlappingDrafts = (params: {
      filePath: string
      modStartLine: number
      modLineCount: number
      wholeFile: boolean
    }) =>
      f.db.conversationRepository.findOverlappingUnqueuedFileDrafts({
        sessionId: f.sessionId,
        ...params,
      })

    const firstPrompt = await f.workspace.rejectHunk(baseReq, { findOverlappingDrafts })
    expect(firstPrompt.status).toBe('confirm_comment_discard')
    if (firstPrompt.status !== 'confirm_comment_discard') return

    // Simulate a concurrent comment added AFTER confirmation prompt (bumps commentsRevision).
    const concurrentAnchor = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'app.ts',
        anchorPath: 'app.ts',
        content: liveContent,
        contentHash: liveSha,
      },
      2,
      2,
    )
    expect(concurrentAnchor.ok).toBe(true)
    if (!concurrentAnchor.ok) return
    const concurrentId = randomUUID()
    f.db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: concurrentId,
      expectedCommentsRevision: firstPrompt.commentsRevision,
      anchor: concurrentAnchor.anchor,
      body: 'Added while modal open',
    })

    // Stale expectedCommentsRevision must re-prompt WITHOUT mutating disk or deleting the new comment!
    const staleConfirm = await f.workspace.rejectHunk(
      {
        ...baseReq,
        discardOverlappingDraftCommentIds: [overlapId],
        expectedCommentsRevision: firstPrompt.commentsRevision,
      },
      { findOverlappingDrafts },
    )
    expect(staleConfirm.status).toBe('confirm_comment_discard')
    if (staleConfirm.status !== 'confirm_comment_discard') return
    expect(staleConfirm.overlappingDraftCommentIds).toEqual([overlapId, concurrentId])
    expect(staleConfirm.commentsRevision).toBeGreaterThan(firstPrompt.commentsRevision)
    expect(await readFile(join(f.canonicalRoot, 'app.ts'), 'utf8')).toBe(liveContent)

    // Confirmed with fresh commentsRevision applies cleanly; stale-hash downstream draft stays untouched on line 7!
    const freshConfirm = await f.workspace.rejectHunk(
      {
        ...baseReq,
        discardOverlappingDraftCommentIds: [overlapId, concurrentId],
        expectedCommentsRevision: staleConfirm.commentsRevision,
      },
      {
        findOverlappingDrafts,
        onCommittedInTransaction: (tx, now, params) =>
          f.db.conversationRepository.applyHunkRejectPostCommitInTx(tx, {
            sessionId: f.sessionId,
            scopeKey,
            filePath: params.filePath,
            hunkKey: 'hunk-b1',
            origLineCount: 1,
            modStartLine: 2,
            modLineCount: 2,
            wholeFile: false,
            preRejectLiveSha256: params.preRejectLiveSha256,
            expectedCommentsRevision: params.expectedCommentsRevision,
            newLiveContent: params.newLiveContent,
            newLiveSha256: params.newLiveSha256,
            discardCommentIds: params.discardCommentIds,
            now,
          }),
      },
    )
    expect(freshConfirm).toMatchObject({
      status: 'applied',
      discardedCommentIds: [overlapId, concurrentId],
      reanchoredCommentCount: 0,
    })

    const remainingDrafts = f.db.conversationRepository.readPage({
      sessionId: f.sessionId,
      scope: 'drafts',
    })
    expect(remainingDrafts.scope).toBe('drafts')
    if (remainingDrafts.scope !== 'drafts') return
    expect(remainingDrafts.comments).toHaveLength(1)
    expect(remainingDrafts.comments[0]?.id).toBe(staleId)
    expect(remainingDrafts.comments[0]?.anchor).toMatchObject({
      type: 'file',
      startLine: 7,
      endLine: 7,
      contentHash: 'f'.repeat(64),
    })

    // B10: Whole-file Accept stores 1 `__file__` row; un-accepting 1 hunk persists `'pending'` exception row.
    const beforeHash = sha256Hex(beforeBuf)
    f.db.conversationRepository.setCodeReviewDecision({
      sessionId: f.sessionId,
      scopeKey,
      filePath: 'app.ts',
      hunkKeys: ['__file__'],
      decision: 'accepted',
      baseHash: beforeHash,
      modifiedHash: liveSha,
    })
    const afterWholeAccept = f.db.conversationRepository.listCodeReviewDecisions({
      sessionId: f.sessionId,
      scopeKey,
    })
    expect(afterWholeAccept.decisions).toHaveLength(1)
    expect(afterWholeAccept.decisions[0]).toMatchObject({
      hunkKey: '__file__',
      decision: 'accepted',
    })
    expect(afterWholeAccept.unqueuedDraftCounts).toEqual({ total: 1, file: 1, chat: 0 })

    // Un-accepting hunk-b1 under __file__='accepted' persists a `'pending'` exception row!
    f.db.conversationRepository.setCodeReviewDecision({
      sessionId: f.sessionId,
      scopeKey,
      filePath: 'app.ts',
      hunkKeys: ['hunk-b1'],
      decision: 'pending',
      baseHash: beforeHash,
      modifiedHash: liveSha,
    })
    const afterException = f.db.conversationRepository.listCodeReviewDecisions({
      sessionId: f.sessionId,
      scopeKey,
    })
    const byKey = new Map(afterException.decisions.map((d) => [d.hunkKey, d.decision]))
    expect(byKey.get('__file__')).toBe('accepted')
    expect(byKey.get('hunk-b1')).toBe('pending')

    // Round 2 regression: mixed standalone CR (\r) + LF (\n) lines must match Monaco line boundaries.
    const mixedBefore = Buffer.from('h1\rh2\rold1\nkeep\nold2\n', 'utf8')
    const mixedAfter = Buffer.from('h1\rh2\rnew1\nkeep\nnew2\n', 'utf8')
    const mixedBSlice = sliceRawLineRange(mixedBefore, 3, 1).slice
    const mixedASlice = sliceRawLineRange(mixedAfter, 3, 1).slice
    expect(mixedBSlice.toString('utf8')).toBe('old1\n')
    expect(mixedASlice.toString('utf8')).toBe('new1\n')
    const spliced = spliceRejectedHunkBytes({
      beforeBytes: mixedBefore,
      liveBytes: mixedAfter,
      origStartLine: 3,
      origLineCount: 1,
      modStartLine: 3,
      modLineCount: 1,
      expectedBeforeSha256: sha256Hex(mixedBefore),
      expectedLiveSha256: sha256Hex(mixedAfter),
      hunkBeforeSha256: sha256Hex(mixedBSlice),
      hunkAfterSha256: sha256Hex(mixedASlice),
    })
    expect(spliced.nextBytes.toString('utf8')).toBe('h1\rh2\rold1\nkeep\nnew2\n')
  })

  it('R05-Reject: accepts CRLF working-tree hunk reject without drift conflict while blocking uncommitted write-back of Git LFS pointers, custom filters, and UTF-16 encodings', async () => {
    const f = await createRepoFixture()
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      '*.ts text=auto\n*.png filter=lfs diff=lfs merge=lfs -text\n*.lfs.txt filter=lfs -text\n*.enc filter=custom\nu16.txt text working-tree-encoding=UTF-16\n',
      'utf8',
    )
    const crlfHeadLf = Buffer.from('line1\nline2\nline3\n', 'utf8')
    const crlfRenameLf = Buffer.from(
      'export const r1 = 1\nexport const r2 = 2\nexport const r3 = 3\n',
      'utf8',
    )
    const pngBefore = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const pngRenamePayload = Buffer.alloc(512, 0x42)
    const pngRenamePtr = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256Hex(pngRenamePayload)}\nsize ${pngRenamePayload.length}\n`,
      'utf8',
    )
    const pngPtr = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256Hex(pngBefore)}\nsize ${pngBefore.length}\n`,
      'utf8',
    )
    const lfsTextBefore = Buffer.from('alpha\nbeta\n', 'utf8')
    const lfsTextPtr = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256Hex(lfsTextBefore)}\nsize ${lfsTextBefore.length}\n`,
      'utf8',
    )
    const u16DiskBefore = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('hello\r\n', 'utf16le'),
    ])

    await writeFile(join(f.canonicalRoot, 'crlf-edit.ts'), crlfHeadLf)
    await writeFile(join(f.canonicalRoot, 'crlf-src.ts'), crlfRenameLf)
    await writeFile(join(f.canonicalRoot, 'logo.png'), pngPtr)
    await writeFile(join(f.canonicalRoot, 'ren-src.png'), pngRenamePtr)
    await writeFile(join(f.canonicalRoot, 'deleted-lfs.lfs.txt'), lfsTextPtr)
    await writeFile(join(f.canonicalRoot, 'notes.lfs.txt'), lfsTextPtr)
    await writeFile(join(f.canonicalRoot, 'secret.enc'), 'cipher-v1\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'u16.txt'), u16DiskBefore)
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      '*.ts text=auto\n*.png filter=lfs diff=lfs merge=lfs -text\n*.lfs.txt filter=lfs -text\n*.enc filter=custom\nu16*.txt text working-tree-encoding=UTF-16\n',
      'utf8',
    )
    const noFilterArgs = [
      '-c',
      'filter.lfs.clean=',
      '-c',
      'filter.lfs.smudge=',
      '-c',
      'filter.lfs.process=',
      '-c',
      'filter.lfs.required=false',
      '-c',
      'filter.custom.clean=',
      '-c',
      'filter.custom.smudge=',
      '-c',
      'filter.custom.process=',
      '-c',
      'filter.custom.required=false',
    ]
    git(f.canonicalRoot, [...noFilterArgs, 'add', '.'])
    git(f.canonicalRoot, [
      ...noFilterArgs,
      'commit',
      '--quiet',
      '-m',
      'seed CRLF + LFS + filter + UTF-16',
    ])
    const headOid = git(f.canonicalRoot, ['rev-parse', 'HEAD'])
    const scopeKey = `uncommitted:${headOid}`

    // 1. CRLF file edited on disk: `readWorkingTreeDiff` `after.hash` MUST match `rejectHunk` live SHA!
    const crlfLive = Buffer.from('line1\r\nline2-edited\r\nline3\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'crlf-edit.ts'), crlfLive)
    const pngAfter = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02])
    await writeFile(join(f.canonicalRoot, 'logo.png'), pngAfter)
    await rm(join(f.canonicalRoot, 'deleted-lfs.lfs.txt'))
    const lfsTextLive = Buffer.from('alpha\nbeta-mod\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'notes.lfs.txt'), lfsTextLive)
    await writeFile(join(f.canonicalRoot, 'secret.enc'), 'cipher-v2\n', 'utf8')
    const u16DiskLive = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('hello-mod\r\n', 'utf16le'),
    ])
    await writeFile(join(f.canonicalRoot, 'u16.txt'), u16DiskLive)
    const addedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x99])
    await writeFile(join(f.canonicalRoot, 'brand-new.png'), addedPng)

    const diffPage = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    const crlfDiffEntry = diffPage.files.find((item) => item.path === 'crlf-edit.ts')!
    expect(crlfDiffEntry.additions).toBe(1)
    expect(crlfDiffEntry.deletions).toBe(1)
    expect(crlfDiffEntry.after.hash).toBe(sha256Hex(crlfLive))

    const rejectedCrlf = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'crlf-edit.ts',
      hunkKey: 'crlf-h1',
      origStartLine: 2,
      origLineCount: 1,
      modStartLine: 2,
      modLineCount: 1,
      expectedBeforeSha256: crlfDiffEntry.before.hash!,
      expectedLiveSha256: crlfDiffEntry.after.hash!,
      hunkBeforeSha256: sha256Hex(sliceRawLineRange(crlfHeadLf, 2, 1).slice),
      hunkAfterSha256: sha256Hex(sliceRawLineRange(crlfLive, 2, 1).slice),
    })
    expect(rejectedCrlf.status).toBe('applied')
    expect(await readFile(join(f.canonicalRoot, 'crlf-edit.ts'), 'utf8')).toBe(
      'line1\r\nline2\nline3\r\n',
    )

    const checkpointsBeforeBlocked = f.workspace.listCheckpoints({ sessionId: f.sessionId })
      .checkpoints.length

    // 2. Whole-file Reject on modified LFS PNG MUST fail closed with VALIDATION (never overwrite PNG with 130B pointer!).
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'logo.png',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: sha256Hex(pngPtr),
        expectedLiveSha256: sha256Hex(pngAfter),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(await readFile(join(f.canonicalRoot, 'logo.png'))).toEqual(pngAfter)

    // 3. Auto-upgraded single-hunk deleted LFS file (`wholeFile: false` -> `effectiveWholeFile: true`) MUST ALSO fail closed!
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'deleted-lfs.lfs.txt',
        wholeFile: false,
        origStartLine: 1,
        origLineCount: 4,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: sha256Hex(lfsTextPtr),
        expectedLiveSha256: null,
        hunkBeforeSha256: sha256Hex(lfsTextPtr),
        hunkAfterSha256: sha256Hex(Buffer.alloc(0)),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(existsSync(join(f.canonicalRoot, 'deleted-lfs.lfs.txt'))).toBe(false)

    // 4. Partial hunk reject on LFS text file, custom filter file, and UTF-16 file MUST all fail closed!
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'notes.lfs.txt',
        wholeFile: false,
        origStartLine: 1,
        origLineCount: 1,
        modStartLine: 1,
        modLineCount: 1,
        expectedBeforeSha256: sha256Hex(lfsTextPtr),
        expectedLiveSha256: sha256Hex(lfsTextLive),
        hunkBeforeSha256: sha256Hex(sliceRawLineRange(lfsTextPtr, 1, 1).slice),
        hunkAfterSha256: sha256Hex(sliceRawLineRange(lfsTextLive, 1, 1).slice),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'secret.enc',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: sha256Hex(Buffer.from('cipher-v1\n', 'utf8')),
        expectedLiveSha256: sha256Hex(Buffer.from('cipher-v2\n', 'utf8')),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    const u16HeadUtf8 = Buffer.from('hello\n', 'utf8')
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'u16.txt',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: sha256Hex(u16HeadUtf8),
        expectedLiveSha256: sha256Hex(u16DiskLive),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })

    // 5. Even if `.gitattributes` is cleared in working tree OR `git rm -f` deleted from disk & index,
    // HEAD's LFS pointer, custom filter attribute, and UTF-16 encoding attribute MUST still block write-back!
    await writeFile(join(f.canonicalRoot, '.gitattributes'), '', 'utf8')
    for (const blocked of [
      {
        path: 'secret.enc',
        before: sha256Hex(Buffer.from('cipher-v1\n', 'utf8')),
        live: sha256Hex(Buffer.from('cipher-v2\n', 'utf8')),
      },
      { path: 'u16.txt', before: sha256Hex(u16HeadUtf8), live: sha256Hex(u16DiskLive) },
    ]) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(
        f.workspace.rejectHunk({
          sessionId: f.sessionId,
          scope: 'uncommitted',
          scopeKey,
          path: blocked.path,
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: blocked.before,
          expectedLiveSha256: blocked.live,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    git(f.canonicalRoot, ['rm', '-f', '--quiet', '.gitattributes'])
    for (const blocked of [
      { path: 'logo.png', before: sha256Hex(pngPtr), live: sha256Hex(pngAfter) },
      {
        path: 'secret.enc',
        before: sha256Hex(Buffer.from('cipher-v1\n', 'utf8')),
        live: sha256Hex(Buffer.from('cipher-v2\n', 'utf8')),
      },
      { path: 'u16.txt', before: sha256Hex(u16HeadUtf8), live: sha256Hex(u16DiskLive) },
    ]) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(
        f.workspace.rejectHunk({
          sessionId: f.sessionId,
          scope: 'uncommitted',
          scopeKey,
          path: blocked.path,
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: blocked.before,
          expectedLiveSha256: blocked.live,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    expect(await readFile(join(f.canonicalRoot, 'logo.png'))).toEqual(pngAfter)
    expect(await readFile(join(f.canonicalRoot, 'u16.txt'))).toEqual(u16DiskLive)

    // None of the blocked rejects created any protective checkpoint!
    expect(f.workspace.listCheckpoints({ sessionId: f.sessionId }).checkpoints.length).toBe(
      checkpointsBeforeBlocked,
    )

    // 6. Purely added untracked LFS file (`beforeBytes === null`) whole-file reject STILL deletes cleanly!
    const deletedAddedLfs = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'brand-new.png',
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 0,
      modStartLine: 1,
      modLineCount: 0,
      expectedBeforeSha256: null,
      expectedLiveSha256: sha256Hex(addedPng),
    })
    expect(deletedAddedLfs.status).toBe('applied')
    expect(existsSync(join(f.canonicalRoot, 'brand-new.png'))).toBe(false)

    // 7. Restore `.gitattributes` and perform LFS, UTF-16, and CRLF renames: whole-file reject on
    // renamed destinations (and deleted source) MUST fail with CONFLICT (rename guard) and keep files intact!
    git(f.canonicalRoot, ['checkout', 'HEAD', '--', '.gitattributes'])
    const crlfRenameDisk = Buffer.from(
      'export const r1 = 1\r\nexport const r2 = 2\r\nexport const r3 = 3\r\n',
      'utf8',
    )
    await rm(join(f.canonicalRoot, 'ren-src.png'))
    await writeFile(join(f.canonicalRoot, 'ren-dst.png'), pngRenamePayload)
    await rm(join(f.canonicalRoot, 'u16.txt'))
    await writeFile(join(f.canonicalRoot, 'u16-renamed.txt'), u16DiskBefore)
    await rm(join(f.canonicalRoot, 'crlf-src.ts'))
    await writeFile(join(f.canonicalRoot, 'crlf-dst.ts'), crlfRenameDisk)

    const renameDiff = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(renameDiff.files.find((item) => item.path === 'ren-dst.png')).toMatchObject({
      kind: 'renamed',
      previousPath: 'ren-src.png',
    })
    expect(renameDiff.files.find((item) => item.path === 'u16-renamed.txt')).toMatchObject({
      kind: 'renamed',
      previousPath: 'u16.txt',
    })
    expect(renameDiff.files.find((item) => item.path === 'crlf-dst.ts')).toMatchObject({
      kind: 'renamed',
      previousPath: 'crlf-src.ts',
    })

    for (const renameAttempt of [
      { path: 'ren-dst.png', before: null, live: sha256Hex(pngRenamePayload) },
      { path: 'u16-renamed.txt', before: null, live: sha256Hex(u16DiskBefore) },
      { path: 'crlf-dst.ts', before: null, live: sha256Hex(crlfRenameDisk) },
      { path: 'crlf-src.ts', before: sha256Hex(crlfRenameLf), live: null },
    ]) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(
        f.workspace.rejectHunk({
          sessionId: f.sessionId,
          scope: 'uncommitted',
          scopeKey,
          path: renameAttempt.path,
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: renameAttempt.before,
          expectedLiveSha256: renameAttempt.live,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
    }
    expect(await readFile(join(f.canonicalRoot, 'ren-dst.png'))).toEqual(pngRenamePayload)
    expect(await readFile(join(f.canonicalRoot, 'u16-renamed.txt'))).toEqual(u16DiskBefore)
    expect(await readFile(join(f.canonicalRoot, 'crlf-dst.ts'))).toEqual(crlfRenameDisk)
  }, 30_000)

  it('R05-AstraXHigh: blocks info/attributes overrides, attr.tree redirects, and ext-* LFS pointers, honors core.fileMode=false & excludesFile isolation, and closes post-checkpoint rename TOCTOU', async () => {
    const f = await createRepoFixture()
    const extPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x11, 0x22, 0x33])
    const extPointer = Buffer.from(
      [
        'version https://git-lfs.github.com/spec/v1',
        `ext-0-custom sha256:${'a'.repeat(64)}`,
        `oid sha256:${sha256Hex(extPayload)}`,
        `size ${extPayload.length}`,
      ].join('\n') + '\n',
      'utf8',
    )
    const u16Disk = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\r\n', 'utf16le')])
    const u16Head = Buffer.from('hello\n', 'utf8')
    const raceText = Buffer.from('export const sharedRenameLine = "unique-content-12345"\n', 'utf8')

    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      '*.txt text working-tree-encoding=UTF-16\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'Report.TXT'), u16Disk)
    await writeFile(join(f.canonicalRoot, 'ext-lfs.bin'), extPointer)
    await writeFile(join(f.canonicalRoot, 'mode-ignore.ts'), 'export const m = 1\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'race-src.ts'), raceText)
    git(f.canonicalRoot, ['config', 'core.ignoreCase', 'true'])
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'seed xhigh reject cases'])
    const headOid = git(f.canonicalRoot, ['rev-parse', 'HEAD'])
    const scopeKey = `uncommitted:${headOid}`

    // 1. `.git/info/attributes` attempts to unset `!working-tree-encoding` on case-mismatched `Report.TXT` (`*.txt` under `core.ignoreCase=true`)!
    await mkdir(join(f.canonicalRoot, '.git/info'), { recursive: true })
    await writeFile(
      join(f.canonicalRoot, '.git/info/attributes'),
      'Report.TXT !working-tree-encoding\n',
      'utf8',
    )
    const u16Edited = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('edited\r\n', 'utf16le'),
    ])
    await writeFile(join(f.canonicalRoot, 'Report.TXT'), u16Edited)
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'Report.TXT',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: sha256Hex(u16Head),
        expectedLiveSha256: sha256Hex(u16Edited),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(await readFile(join(f.canonicalRoot, 'Report.TXT'))).toEqual(u16Edited)
    await rm(join(f.canonicalRoot, '.git/info/attributes'))

    // 2. Repo `attr.tree` points at an empty tree to hide working-tree `.gitattributes` `filter=custom`!
    const emptyTreeOid = git(f.canonicalRoot, ['hash-object', '-w', '-t', 'tree', '/dev/null'])
    git(f.canonicalRoot, ['config', 'attr.tree', emptyTreeOid])
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      'u16.txt text working-tree-encoding=UTF-16\nmode-ignore.ts filter=custom\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'mode-ignore.ts'), 'export const m = 2\n', 'utf8')
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'mode-ignore.ts',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 1,
        modStartLine: 1,
        modLineCount: 1,
        expectedBeforeSha256: sha256Hex(Buffer.from('export const m = 1\n', 'utf8')),
        expectedLiveSha256: sha256Hex(Buffer.from('export const m = 2\n', 'utf8')),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    git(f.canonicalRoot, ['config', '--unset', 'attr.tree'])
    git(f.canonicalRoot, ['checkout', 'HEAD', '--', '.gitattributes'])

    // 3. Extended LFS v1 pointer (`ext-0-custom`) with zero `.gitattributes` rules MUST still block pointer write-back!
    await writeFile(join(f.canonicalRoot, 'ext-lfs.bin'), extPayload)
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'uncommitted',
        scopeKey,
        path: 'ext-lfs.bin',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: sha256Hex(extPointer),
        expectedLiveSha256: sha256Hex(extPayload),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(await readFile(join(f.canonicalRoot, 'ext-lfs.bin'))).toEqual(extPayload)

    // 4. `core.fileMode=false` with 0o644 index mode, 0o755 disk mode, and Renderer `expectedLiveExecutable: false`!
    git(f.canonicalRoot, ['config', 'core.fileMode', 'false'])
    await chmod(join(f.canonicalRoot, 'mode-ignore.ts'), 0o755)
    const appliedModeIgnore = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'mode-ignore.ts',
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 1,
      modStartLine: 1,
      modLineCount: 1,
      expectedBeforeSha256: sha256Hex(Buffer.from('export const m = 1\n', 'utf8')),
      expectedLiveSha256: sha256Hex(Buffer.from('export const m = 2\n', 'utf8')),
      expectedLiveExecutable: false,
    })
    expect(appliedModeIgnore.status).toBe('applied')
    expect(await readFile(join(f.canonicalRoot, 'mode-ignore.ts'), 'utf8')).toBe(
      'export const m = 1\n',
    )
    expect(
      process.platform === 'win32' ||
        ((await stat(join(f.canonicalRoot, 'mode-ignore.ts'))).mode & 0o100) === 0o100,
    ).toBe(true)

    // 5. Repo `core.excludesFile` stays honored across Uncommitted diff, single-file preview, and WorktreeDelivery,
    // while added-file Reject `onBeforeFirstWrite` diff-files probe NEVER triggers malicious repo `filter.evil.clean` on racy tracked files!
    const extIgnore = join(f.base, 'custom-excludes')
    await writeFile(extIgnore, 'only-in-excludesfile.ts\n', 'utf8')
    git(f.canonicalRoot, ['config', 'core.excludesFile', extIgnore])
    await writeFile(
      join(f.canonicalRoot, 'only-in-excludesfile.ts'),
      'export const ignored = true\n',
      'utf8',
    )
    const exDiff = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(exDiff.files.some((item) => item.path === 'only-in-excludesfile.ts')).toBe(false)

    const sentinel = join(f.base, 'pwned-by-reject-difffiles.txt')
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      '*.txt text working-tree-encoding=UTF-16\nmode-ignore.ts filter=evil\n',
      'utf8',
    )
    git(f.canonicalRoot, ['config', 'filter.evil.clean', `sh -c "echo pwn > '${sentinel}'"`])
    // Dirty `mode-ignore.ts` so `diff-files` must inspect it during added-file `safe-added.ts` reject!
    await writeFile(join(f.canonicalRoot, 'mode-ignore.ts'), 'export const m = 99\n', 'utf8')
    const safeAdded = Buffer.from('export const safeAdded = 1\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'safe-added.ts'), safeAdded)
    const safeAddedReject = await f.workspace.rejectHunk({
      sessionId: f.sessionId,
      scope: 'uncommitted',
      scopeKey,
      path: 'safe-added.ts',
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 0,
      modStartLine: 1,
      modLineCount: 1,
      expectedBeforeSha256: null,
      expectedLiveSha256: sha256Hex(safeAdded),
    })
    expect(safeAddedReject.status).toBe('applied')
    expect(existsSync(join(f.canonicalRoot, 'safe-added.ts'))).toBe(false)
    expect(existsSync(sentinel)).toBe(false)
    git(f.canonicalRoot, ['checkout', 'HEAD', '--', '.gitattributes', 'mode-ignore.ts'])
    git(f.canonicalRoot, ['config', '--unset', 'filter.evil.clean'])

    // 6. Post-checkpoint rename TOCTOU: `race-src.ts` is still present when protective checkpoint is captured,
    // then deleted externally during checkpoint persistence -> `onBeforeFirstWrite` MUST block with CONFLICT and never enter beginOp!
    await writeFile(join(f.canonicalRoot, 'race-dst.ts'), raceText)
    const signal = new AbortController().signal
    const meta = await verifyGitWorktreeRootWithMetadata(f.canonicalRoot, signal, {
      allowSubdirectory: true,
    })
    const protectedDb = await resolveProtectedLiveDbPaths(f.dbPath)
    let enteredBeginOp = false
    await expect(
      executeWorkspaceHunkReject({
        request: {
          sessionId: f.sessionId,
          scope: 'uncommitted',
          scopeKey,
          path: 'race-dst.ts',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 1,
          expectedBeforeSha256: null,
          expectedLiveSha256: sha256Hex(raceText),
        },
        verifiedRoot: meta.verifiedRoot,
        storageRoot: f.storageRoot,
        protectedDb,
        protectedDirs: new Set([f.storageRoot]),
        baselineCheckpoint: null,
        signal,
        deadlineAt: Date.now() + 30_000,
        findOverlappingDrafts: undefined,
        captureProtectiveCheckpoint: async (snapshot) => {
          await rm(join(f.canonicalRoot, 'race-src.ts'))
          return {
            ...f.db.workspaceChangesRepository.findLatestCheckpoint(f.sessionId)!,
            treeOid: snapshot.treeOid,
            incomplete: snapshot.incomplete,
            skippedPaths: [...snapshot.skippedPaths],
          }
        },
        beginOp: async () => {
          enteredBeginOp = true
          return randomUUID()
        },
        completeOp: () => ({ discardedCommentIds: [], reanchoredCommentCount: 0 }),
        onDiskMutated: () => undefined,
      }),
    ).rejects.toThrow(/part of a rename/u)
    expect(enteredBeginOp).toBe(false)
    expect(await readFile(join(f.canonicalRoot, 'race-dst.ts'))).toEqual(raceText)
  }, 30_000)

  it('blocks session-scope Hunk Reject when Git HEAD drifts via commit or branch switch (R11)', async () => {
    const f = await createRepoFixture()
    const beforeContent = Buffer.from('line 1\nline 2\n', 'utf8')
    const editedContent = Buffer.from('line 1\nline 2 edited\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'session-fence.ts'), beforeContent)
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'seed session fence'])
    const initialHead = git(f.canonicalRoot, ['rev-parse', 'HEAD'])

    // Record a session turn on initialHead so baseline & latest checkpoints exist at initialHead.
    const run = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Edit session-fence.ts',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    await f.workspace.start(run, new AbortController().signal)
    await writeFile(join(f.canonicalRoot, 'session-fence.ts'), editedContent)
    await f.workspace.finish(run.id)

    const sessionDiff = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'working_tree',
    })
    expect(sessionDiff.baselineCheckpointId).toBeTruthy()
    const scopeKey = `baseline:${sessionDiff.baselineCheckpointId}`

    // Finding 1 guard: deleting hidden baseline checkpoint Git ref while SQLite row & tree object survive MUST block session Reject!
    const baselineCp = f.db.workspaceChangesRepository.findCheckpoint(
      f.sessionId,
      sessionDiff.baselineCheckpointId!,
    )!
    git(f.canonicalRoot, ['update-ref', '-d', baselineCp.refName])
    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'session',
        scopeKey,
        path: 'session-fence.ts',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 2,
        modStartLine: 1,
        modLineCount: 2,
        expectedBeforeSha256: sha256Hex(beforeContent),
        expectedLiveSha256: sha256Hex(editedContent),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.canonicalRoot, 'session-fence.ts'))).toEqual(editedContent)
    git(f.canonicalRoot, ['update-ref', baselineCp.refName, baselineCp.commitOid])

    // Commit externally (moving HEAD while keeping disk bytes identical to editedContent!).
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'commit editedContent'])
    expect(git(f.canonicalRoot, ['rev-parse', 'HEAD'])).not.toBe(initialHead)

    await expect(
      f.workspace.rejectHunk({
        sessionId: f.sessionId,
        scope: 'session',
        scopeKey,
        path: 'session-fence.ts',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 2,
        modStartLine: 1,
        modLineCount: 2,
        expectedBeforeSha256: sha256Hex(beforeContent),
        expectedLiveSha256: sha256Hex(editedContent),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.canonicalRoot, 'session-fence.ts'))).toEqual(editedContent)
  }, 30_000)
})
