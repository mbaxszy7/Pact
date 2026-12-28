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
import { WorkspaceChanges } from './workspace-changes'
import { sha256Hex, sliceRawLineRange, spliceRejectedHunkBytes } from './workspace-hunk-reject'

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

  return { canonicalRoot, db, headOid, projectId, sessionId, workspace }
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
})
