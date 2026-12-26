import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  anchoredComments,
  conversationInputBatches,
  conversationMessages,
  sessions,
  sessionWorktrees,
} from './schema/index.js'
import { SessionWorktreeConflictError } from './session-worktree-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const createdAt = '2026-11-30T00:00:00.000Z'

const defaultSettings = {
  lead: { agentId: 'codex' as const, model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude' as const)],
}

const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Tear down each temp SQLite folder cleanly.
    await rm(dir, { recursive: true, force: true })
  }
})

async function openTestDatabase() {
  const dir = await mkdtemp(join(tmpdir(), 'pact-wt-repo-'))
  cleanupDirs.push(dir)
  const db = await PactDatabase.open({
    filePath: join(dir, 'pact.sqlite'),
    migrationsFolder,
  })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'demo-repo',
    directoryPath: join(dir, 'demo-repo'),
    kind: 'git',
    createdAt,
  })
  return { db, dir, projectId }
}

describe('SessionWorktreeRepository & SessionRepository worktree persistence', () => {
  it('enforces 1:1 active worktree exclusivity, lifecycle transitions, and restore safety', async () => {
    const { db, dir, projectId } = await openTestDatabase()
    try {
      const s1 = randomUUID()
      const s2 = randomUUID()
      const wtId = randomUUID()
      const wtPath = join(dir, 'worktrees', 'wt-1')

      db.sessionRepository.create({ id: s1, projectId, title: 'First', createdAt }, defaultSettings)
      db.sessionRepository.create(
        { id: s2, projectId, title: 'Second', createdAt },
        defaultSettings,
      )

      db.sessionWorktreeRepository.beginCreate({
        id: wtId,
        projectId,
        canonicalPath: wtPath,
        branchName: 'feat/one',
        baseRef: 'dev',
        baseCommitOid: 'a'.repeat(40),
        createdAt,
      })
      const active = db.sessionWorktreeRepository.activateAndBindToSession({
        worktreeId: wtId,
        sessionId: s1,
        canonicalPath: wtPath,
        branchName: 'feat/one',
        baseCommitOid: 'a'.repeat(40),
        requireEmptySession: true,
      })
      expect(active.status).toBe('active')
      expect(db.sessionRepository.find(s1)?.worktree?.branchName).toBe('feat/one')

      // Second active session cannot attach the same active worktree (1:1 exclusive).
      expect(() =>
        db.sessionWorktreeRepository.attachPreservedToSession({
          worktreeId: wtId,
          sessionId: s2,
          requireEmptySession: true,
        }),
      ).toThrow(SessionWorktreeConflictError)

      // Partial unique index enforces 1:1 exclusivity even on direct SQL writes.
      expect(() =>
        db.drizzle.update(sessions).set({ worktreeId: wtId }).where(eq(sessions.id, s2)).run(),
      ).toThrow(/UNIQUE/i)

      // Archiving s1 with keep transitions active -> preserved, allowing s2 to attach it.
      const keepArchive = db.sessionRepository.archive(s1, undefined, { removeWorktree: false })
      expect(keepArchive.worktreeRemoved).toBeUndefined()
      expect(db.sessionWorktreeRepository.findById(wtId)?.status).toBe('preserved')

      db.sessionWorktreeRepository.attachPreservedToSession({
        worktreeId: wtId,
        sessionId: s2,
        requireEmptySession: true,
      })
      expect(db.sessionWorktreeRepository.findById(wtId)?.status).toBe('active')

      // Restoring s1 must be rejected while s2 owns the worktree.
      expect(() => db.sessionRepository.restore(s1)).toThrow(/in use by/i)

      // Unbinding s2 back to Main returns wtId to preserved, allowing s1 restore -> active.
      db.sessionWorktreeRepository.unbindEmptySessionToMain(s2)
      expect(db.sessionWorktreeRepository.findById(wtId)?.status).toBe('preserved')
      const restoredS1 = db.sessionRepository.restore(s1)
      expect(restoredS1.session.worktree?.status).toBe('active')
      expect(db.sessionWorktreeRepository.findById(wtId)?.status).toBe('active')
    } finally {
      db.close()
    }
  })

  it('blocks empty-session switching when input batches, comments, messages, or assertIdleInTx fail', async () => {
    const { db, dir, projectId } = await openTestDatabase()
    try {
      const sMsg = randomUUID()
      const sBatch = randomUUID()
      const sComment = randomUUID()
      const sBusy = randomUUID()
      for (const id of [sMsg, sBatch, sComment, sBusy]) {
        db.sessionRepository.create({ id, projectId, title: 'Empty', createdAt }, defaultSettings)
      }

      // 1. Messages block switch
      db.drizzle
        .insert(conversationMessages)
        .values({
          id: randomUUID(),
          sessionId: sMsg,
          isVisible: true,
          role: 'user',
          content: 'hello',
          contentRevision: 0,
          state: 'complete',
          sequence: 1,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      expect(db.sessionWorktreeRepository.isSessionEmptyForSwitch(sMsg)).toBe(false)

      // 2. conversation_input_batches blocks switch (Carbon High F5)
      db.drizzle
        .insert(conversationInputBatches)
        .values({
          id: randomUUID(),
          sessionId: sBatch,
          sequence: 1,
          clientMessageId: randomUUID(),
          commentsRevision: 0,
          actor: 'codex',
          dispatchState: 'prepared',
          memberCount: 1,
          createdAt,
        })
        .run()
      expect(db.sessionWorktreeRepository.isSessionEmptyForSwitch(sBatch)).toBe(false)

      // 3. anchored_comments alone (0 messages) blocks switch (Carbon High F5)
      db.drizzle
        .insert(anchoredComments)
        .values({
          id: randomUUID(),
          sessionId: sComment,
          position: 0,
          body: 'draft comment',
          anchorJson: JSON.stringify({ type: 'file', path: 'src/app.ts' }),
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      expect(db.sessionWorktreeRepository.isSessionEmptyForSwitch(sComment)).toBe(false)

      // 4. assertIdleInTx aborts transaction atomically before binding (Carbon High F5)
      const wtId = randomUUID()
      db.sessionWorktreeRepository.beginCreate({
        id: wtId,
        projectId,
        canonicalPath: join(dir, 'worktrees', 'wt-busy'),
        branchName: 'feat/busy',
        baseRef: 'dev',
        baseCommitOid: 'b'.repeat(40),
        createdAt,
      })
      expect(() =>
        db.sessionWorktreeRepository.activateAndBindToSession({
          worktreeId: wtId,
          sessionId: sBusy,
          canonicalPath: join(dir, 'worktrees', 'wt-busy'),
          branchName: 'feat/busy',
          baseCommitOid: 'b'.repeat(40),
          requireEmptySession: true,
          assertIdleInTx: () => {
            throw new SessionWorktreeConflictError('Active work in flight')
          },
        }),
      ).toThrow(/Active work in flight/)
      expect(db.sessionRepository.find(sBusy)?.worktree).toBeUndefined()
      expect(db.sessionWorktreeRepository.findById(wtId)?.status).toBe('creating')
    } finally {
      db.close()
    }
  })

  it('derives durable worktreeRemoved on archive receipts & changes and fails closed for unarchived removed records', async () => {
    const { db, dir, projectId } = await openTestDatabase()
    try {
      const sArchived = randomUUID()
      const sUnarchived = randomUUID()
      const wtArchived = randomUUID()
      const wtBroken = randomUUID()
      db.sessionRepository.create(
        { id: sArchived, projectId, title: 'Archived wt', createdAt },
        defaultSettings,
      )
      db.sessionRepository.create(
        { id: sUnarchived, projectId, title: 'Active broken wt', createdAt },
        defaultSettings,
      )
      for (const [id, sid, branch] of [
        [wtArchived, sArchived, 'feat/removed'],
        [wtBroken, sUnarchived, 'feat/broken'],
      ] as const) {
        db.sessionWorktreeRepository.beginCreate({
          id,
          projectId,
          canonicalPath: join(dir, 'worktrees', branch.replace('/', '-')),
          branchName: branch,
          baseRef: 'dev',
          baseCommitOid: 'c'.repeat(40),
          createdAt,
        })
        db.sessionWorktreeRepository.activateAndBindToSession({
          worktreeId: id,
          sessionId: sid,
          canonicalPath: join(dir, 'worktrees', branch.replace('/', '-')),
          branchName: branch,
          baseCommitOid: 'c'.repeat(40),
          requireEmptySession: true,
        })
      }

      // Archive sArchived with remove via WorkspaceArchiveRepository.finish (Carbon High F6)
      const opId = randomUUID()
      const ownerId = randomUUID()
      db.conversationRepository.archives.prepare(
        {
          operationId: opId,
          scope: { kind: 'session', sessionId: sArchived },
          title: 'Archived wt',
          projectId,
          tasks: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
        ownerId,
      )
      db.conversationRepository.archives.claim(opId, ownerId, [], [], () => undefined)
      const change = db.conversationRepository.archives.finish(opId, [], () =>
        db.sessionRepository.archive(sArchived, opId, { removeWorktree: true }),
      )
      expect(change.worktreeRemoved).toBe(true)
      expect(db.sessionRepository.change(sArchived).worktreeRemoved).toBe(true)
      expect(db.conversationRepository.archives.read(opId)?.worktreeRemoved).toBe(true)
      let restoreError: unknown
      try {
        db.sessionRepository.restore(sArchived)
      } catch (error) {
        restoreError = error
      }
      expect(restoreError).toBeInstanceOf(SessionWorktreeConflictError)
      if (!(restoreError instanceof SessionWorktreeConflictError)) {
        throw new Error('Expected SessionWorktreeConflictError')
      }
      expect(restoreError.message).toBe(
        'This Session’s worktree needs verification before it can be restored.',
      )
      expect(restoreError.presentation).toEqual({
        messageKey: 'conversation.archive.worktree_unavailable',
      })
      const stillArchived = db.drizzle
        .select({ status: sessions.status, archivedAt: sessions.archivedAt })
        .from(sessions)
        .where(eq(sessions.id, sArchived))
        .get()
      expect(stillArchived?.status).toBe('archived')
      expect(stillArchived?.archivedAt).toEqual(expect.any(String))
      expect(db.sessionRepository.change(sArchived).worktreeRemoved).toBe(true)
      expect(
        db.sessionWorktreeRepository.findForSession(sArchived, { includeRemoved: true })?.status,
      ).toBe('removed')

      // Even if a broken/removed state ever hits an unarchived session, projection fails closed as 'missing' (Carbon High F1)
      db.drizzle
        .update(sessionWorktrees)
        .set({ status: 'removed', removedAt: createdAt })
        .where(eq(sessionWorktrees.id, wtBroken))
        .run()
      expect(db.sessionWorktreeRepository.findForSession(sUnarchived)).toBeUndefined()
      expect(
        db.sessionWorktreeRepository.findForSession(sUnarchived, { includeRemoved: true })?.status,
      ).toBe('removed')
      expect(db.sessionRepository.find(sUnarchived)?.worktree?.status).toBe('missing')
      expect(
        db.sessionRepository.readPage(projectId).sessions.find((s) => s.id === sUnarchived)
          ?.worktree?.status,
      ).toBe('missing')
      expect(db.conversationRepository.metadataPatch(sUnarchived).session.worktree?.status).toBe(
        'missing',
      )
    } finally {
      db.close()
    }
  })

  it('prioritizes active and preserved worktrees ahead of missing ones in listForProject', async () => {
    const { db, dir, projectId } = await openTestDatabase()
    try {
      const makeWt = (branch: string, status: 'active' | 'preserved' | 'missing', ts: string) => {
        const id = randomUUID()
        db.drizzle
          .insert(sessionWorktrees)
          .values({
            id,
            projectId,
            canonicalPath: join(dir, 'worktrees', branch),
            branchName: branch,
            baseRef: 'dev',
            baseCommitOid: 'd'.repeat(40),
            status,
            createdAt: ts,
            updatedAt: ts,
          })
          .run()
        return id
      }

      // Missing has newer updatedAt than active & preserved, yet must sort AFTER them.
      makeWt('wt-missing-newer', 'missing', '2026-11-30T10:00:00.000Z')
      makeWt('wt-preserved-older', 'preserved', '2026-11-30T08:00:00.000Z')
      makeWt('wt-active-oldest', 'active', '2026-11-30T07:00:00.000Z')

      const listed = db.sessionWorktreeRepository.listForProject(projectId)
      expect(listed.map((w) => w.branchName)).toEqual([
        'wt-preserved-older',
        'wt-active-oldest',
        'wt-missing-newer',
      ])
    } finally {
      db.close()
    }
  })

  it('persists managed_worktree_roots and enforces live checkout_top_level uniqueness across non-removed rows', async () => {
    const { db, dir, projectId } = await openTestDatabase()
    try {
      const managedRoot = join(dir, 'pact-wt', 'p')
      const topLevel = join(managedRoot, 'w12345678')
      const canonicalScope = join(topLevel, 'apps', 'web')
      db.sessionWorktreeRepository.registerManagedRoot(managedRoot, managedRoot, 'flat-v2')
      expect(db.sessionWorktreeRepository.hasManagedRoot([managedRoot])).toBe(true)
      expect(db.sessionWorktreeRepository.hasManagedRoot([join(dir, 'other')])).toBe(false)

      const wt1 = randomUUID()
      db.sessionWorktreeRepository.beginCreate({
        id: wt1,
        projectId,
        canonicalPath: canonicalScope,
        location: { layoutVersion: 'flat-v2', managedRoot, checkoutTopLevel: topLevel },
        branchName: 'feat/unique-top-1',
        baseRef: 'main',
        baseCommitOid: 'e'.repeat(40),
        createdAt,
      })

      // A second live row targeting the same checkoutTopLevel MUST be rejected by partial unique index
      const wt2 = randomUUID()
      expect(() =>
        db.sessionWorktreeRepository.beginCreate({
          id: wt2,
          projectId,
          canonicalPath: join(topLevel, 'apps', 'other'),
          location: { layoutVersion: 'flat-v2', managedRoot, checkoutTopLevel: topLevel },
          branchName: 'feat/unique-top-2',
          baseRef: 'main',
          baseCommitOid: 'e'.repeat(40),
          createdAt,
        }),
      ).toThrow(/UNIQUE/i)

      // Once the first row transitions to 'removed', the same checkoutTopLevel can be allocated again
      db.sessionWorktreeRepository.updateStatus(wt1, 'removed', { removedAt: createdAt })
      db.sessionWorktreeRepository.beginCreate({
        id: wt2,
        projectId,
        canonicalPath: canonicalScope,
        location: { layoutVersion: 'flat-v2', managedRoot, checkoutTopLevel: topLevel },
        branchName: 'feat/unique-top-2',
        baseRef: 'main',
        baseCommitOid: 'e'.repeat(40),
        createdAt,
      })
      expect(db.sessionWorktreeRepository.findById(wt2)?.checkoutTopLevel).toBe(topLevel)
    } finally {
      db.close()
    }
  })
})
