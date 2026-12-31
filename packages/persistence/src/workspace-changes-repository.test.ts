import { and, eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { DefaultSessionSettings } from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  conversationMessages,
  sessions,
  workspaceFileChanges,
  workspaceChangeSets,
  agentEventJournal,
  workspaceRestoreOps,
} from './schema/index.js'
import {
  CROSS_HEAD_BEFORE_UNAVAILABLE_REASON,
  CROSS_HEAD_UNDO_UNAVAILABLE_REASON,
  type PersistedWorkspaceFileChange,
} from './workspace-changes-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

function oid(seed: string): string {
  return createHash('sha1').update(seed).digest('hex')
}

async function fixture(filePath = ':memory:') {
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Workspace',
    kind: 'git',
    directoryPath: '/fixture',
    createdAt,
  })
  db.sessionRepository.create({ id: sessionId, projectId, title: 'Workspace', createdAt }, settings)
  const run = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content: 'Edit',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  }).run
  const repo = db.workspaceChangesRepository
  const baseline = repo.recordCheckpoint({
    sessionId,
    projectId,
    runId: run.id,
    sequence: repo.nextCheckpointSequence(sessionId),
    kind: 'task_baseline',
    refName: `refs/pact/checkpoints/${sessionId}/1`,
    commitOid: oid('commit-1'),
    treeOid: oid('tree-1'),
    headCommitOid: oid('head-1'),
  })
  repo.begin({
    runId: run.id,
    sessionId,
    projectId,
    agentId: 'codex',
    root: '/fixture',
    rootDevice: '1',
    rootInode: '2',
    preCheckpointId: baseline.id,
    preTreeOid: baseline.treeOid,
  })
  return { db, repo, run, sessionId, projectId, baseline }
}

function sha256(seed: string): string {
  return createHash('sha256').update(seed).digest('hex')
}

function version(content: string) {
  return {
    hash: sha256(content),
    bytes: Buffer.byteLength(content),
    mode: 0o644,
  }
}

function file(path: string, before: string, after: string): PersistedWorkspaceFileChange {
  return {
    path,
    previousPath: null,
    kind: 'modified',
    before: version(before),
    after: version(after),
    beforeBlobOid: oid(before),
    afterBlobOid: oid(after),
    beforeAvailable: true,
    afterAvailable: true,
    modeKnown: true,
    undoStrategy: 'three_way',
    additions: 1,
    deletions: 1,
    hidden: false,
    reason: null,
  }
}

describe('WorkspaceChangesRepository (Git-ref Session Checkpoints)', () => {
  it('settles Git-diffed files, bumps revision, rejects stale publication, and tracks single-file & full Undo cleanly', async () => {
    const f = await fixture()
    try {
      const stale = f.repo.summary(f.run.id)
      const post = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: f.run.id,
        sequence: f.repo.nextCheckpointSequence(f.sessionId),
        kind: 'turn_settled',
        refName: `refs/pact/checkpoints/${f.sessionId}/2`,
        commitOid: oid('commit-2'),
        treeOid: oid('tree-2'),
      })
      const settled = f.repo.settle({
        id: f.run.id,
        postCheckpointId: post.id,
        postTreeOid: post.treeOid,
        files: [file('src/a.ts', 'a1', 'a2'), file('src/b.ts', 'b1', 'b2')],
      })
      expect(settled).toMatchObject({
        state: 'ready',
        fileCount: 2,
        undoableFileCount: 2,
        additions: 2,
        deletions: 2,
        preCheckpointId: f.baseline.id,
        postCheckpointId: post.id,
      })
      expect(settled.revision).toBeGreaterThan(stale.revision ?? 0)
      expect(() => f.db.conversationRepository.recordWorkspaceChanges(stale)).toThrow(
        'changed before publication',
      )
      f.db.conversationRepository.recordWorkspaceChanges(settled)
      expect(f.repo.recoverableSets()).toEqual([])

      const afterFirstUndo = f.repo.markFilesUndone(f.run.id, ['src/a.ts'])
      expect(afterFirstUndo).toMatchObject({
        state: 'ready',
        fileCount: 2,
        undoableFileCount: 1,
      })
      expect(f.repo.file(f.run.id, 'src/a.ts')?.undone).toBe(true)
      expect(f.repo.file(f.run.id, 'src/b.ts')?.undone).toBe(false)

      const afterAllUndo = f.repo.markFilesUndone(f.run.id, 'all')
      expect(afterAllUndo).toMatchObject({
        state: 'undone',
        fileCount: 2,
        undoableFileCount: 0,
      })
      f.db.conversationRepository.recordWorkspaceChanges(afterAllUndo)
      expect(f.repo.recoverableSets()).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it('recovers interrupted recording on reopen without touching disk', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-workspace-recording-'))
    let db: PactDatabase | undefined
    try {
      const filePath = join(directory, 'pact.sqlite'),
        f = await fixture(filePath)
      db = f.db
      db.close()
      db = await PactDatabase.open({ filePath, migrationsFolder })
      const repo = db.workspaceChangesRepository
      expect(repo.recoverableSets().map((set) => set.id)).toContain(f.run.id)
      const recovered = repo.recoverInterruptedRecording(f.run.id)
      expect(recovered).toMatchObject({
        state: 'mixed',
        fileCount: 0,
        undoUnavailableReason: expect.stringContaining('interrupted'),
      })
      // 0-file interrupted rounds stay projectionPending until the warning is published to agent_runs.
      expect(repo.recoverableSets().map((set) => set.id)).toContain(f.run.id)
      db.conversationRepository.recordWorkspaceRecordingUnavailable(
        f.run.id,
        recovered.undoUnavailableReason!,
      )
      expect(repo.recoverableSets()).toEqual([])
      // Replaying publication must be idempotent (no duplicate journal facts).
      db.conversationRepository.recordWorkspaceRecordingUnavailable(
        f.run.id,
        recovered.undoUnavailableReason!,
      )
      const unavailableFacts = db.drizzle
        .select()
        .from(agentEventJournal)
        .where(eq(agentEventJournal.eventType, 'workspace.recording_unavailable'))
        .all()
      expect(unavailableFacts).toHaveLength(1)
      // 0-file runs with only workspaceRecordingUnavailableReason are kept in DB/journal for backend
      // handoff recordingGap checks, but must NOT surface as visible UI run-artifacts.
      const windowPage = db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: f.sessionId,
      })
      if (windowPage.scope !== 'messages') throw new Error('expected messages page')
      expect(windowPage.runArtifacts).toEqual([])
      const planRows = db.drizzle.all<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT id FROM agent_runs WHERE user_message_id = '${f.run.userMessageId}' AND agent_id = 'codex' AND (control_disposition = 'abandoned' OR (workspace_changes_json IS NOT NULL AND json_extract(workspace_changes_json, '$.fileCount') > 0)) ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      const planDetail = planRows.map((row) => row.detail).join(' | ')
      expect(planDetail).toContain('SEARCH agent_runs USING INDEX')
      expect(planDetail).not.toContain('TEMP B-TREE')
    } finally {
      db?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('protects baseline, pinned, latest protective_restore, latest non-protective, active recording, and cross-session referenced trees during FIFO pruning', async () => {
    const f = await fixture()
    try {
      f.repo.settle({
        id: f.run.id,
        postCheckpointId: null,
        postTreeOid: f.baseline.treeOid,
        files: [],
      })
      const created = []
      for (let seq = 2; seq <= 16; seq += 1) {
        const cp = f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          sequence: seq,
          kind: seq === 5 ? 'protective_restore' : 'turn_settled',
          refName: `refs/pact/checkpoints/${f.sessionId}/${seq}`,
          commitOid: oid(`c-${seq}`),
          treeOid: oid(`t-${seq}`),
          pinned: seq === 3,
        })
        created.push(cp)
      }
      // Protected BEFORE FIFO slots: baseline(1), pinned(3), latest protective(5), latest non-protective(16).
      // Retention = 10 unprotected ordinary => keeps 15,14,13,12,11,10,9,8,7,6; prunes 4,2.
      const prunable = f.repo.findPrunableCheckpoints(f.sessionId, 10)
      expect(prunable.map((c) => c.sequence).toSorted((a, b) => a - b)).toEqual([2, 4])

      // Now reference seq 4's tree from a second session (simulating a fork) -> seq 4 becomes protected!
      const otherSessionId = randomUUID()
      f.db.sessionRepository.create(
        {
          id: otherSessionId,
          projectId: f.projectId,
          title: 'Forked',
          createdAt: new Date().toISOString(),
        },
        settings,
      )
      const otherRun = f.db.conversationRepository.beginRun({
        sessionId: otherSessionId,
        clientMessageId: randomUUID(),
        content: 'Fork',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.repo.begin({
        runId: otherRun.id,
        sessionId: otherSessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        preCheckpointId: null,
        preTreeOid: oid('t-4'),
      })
      const prunableWithFork = f.repo.findPrunableCheckpoints(f.sessionId, 10)
      expect(prunableWithFork.map((c) => c.sequence).toSorted((a, b) => a - b)).toEqual([2])

      f.repo.deleteCheckpoints(prunableWithFork.map((c) => c.id))
      expect(
        f.repo.findCheckpoint(f.sessionId, created.find((c) => c.sequence === 2)!.id),
      ).toBeUndefined()
      expect(f.repo.findCheckpoint(f.sessionId, f.baseline.id)).toBeDefined()
      expect(
        f.repo.findCheckpoint(f.sessionId, created.find((c) => c.sequence === 3)!.id),
      ).toBeDefined()
      expect(
        f.repo.findCheckpoint(f.sessionId, created.find((c) => c.sequence === 5)!.id),
      ).toBeDefined()
    } finally {
      f.db.close()
    }
  })

  it('appends workspace.checkpoint_restored audit fact to agent_event_journal and retains 0-file uncertain rows cleanly', async () => {
    const f = await fixture()
    try {
      f.repo.observeUncertainEffects(f.run.id)
      const settled = f.repo.settle({
        id: f.run.id,
        postCheckpointId: null,
        postTreeOid: f.baseline.treeOid,
        files: [],
      })
      expect(settled).toMatchObject({ fileCount: 0, state: 'ready', effectsUncertain: true })
      expect(
        f.db.drizzle.query.workspaceChangeSets
          .findFirst({
            columns: { projectionPending: true },
            where: (t) => eq(t.id, f.run.id),
          })
          .sync()?.projectionPending,
      ).toBe(false)

      // Unbacked positive appliedFileCount without an applying opId MUST fail.
      expect(() =>
        f.repo.completeCheckpointRestoreOp({
          sessionId: f.sessionId,
          checkpointId: f.baseline.id,
          protectiveCheckpointId: null,
          appliedFileCount: 3,
          targetTreeOid: f.baseline.treeOid,
          liveTreeOidBefore: oid('live-tree'),
        }),
      ).toThrow(/opId/i)

      const restoreOp = f.repo.beginRestoreOp({
        projectId: f.projectId,
        sessionId: f.sessionId,
        kind: 'checkpoint_restore',
        root: '/tmp/repo',
        rootDevice: '1',
        rootInode: '100',
        protectiveCheckpointId: null,
        targetCheckpointId: f.baseline.id,
        targets: ['a.ts'],
      })
      // Cross-kind opId mismatch MUST fail.
      expect(() => f.repo.markFilesUndone(f.run.id, 'all', restoreOp.id)).toThrow(/does not match/i)

      f.repo.completeCheckpointRestoreOp({
        opId: restoreOp.id,
        sessionId: f.sessionId,
        checkpointId: f.baseline.id,
        protectiveCheckpointId: null,
        appliedFileCount: 3,
        targetTreeOid: f.baseline.treeOid,
        liveTreeOidBefore: oid('live-tree'),
      })
      // Idempotent replay of an already-completed opId MUST NOT append a duplicate audit fact.
      f.repo.completeCheckpointRestoreOp({
        opId: restoreOp.id,
        sessionId: f.sessionId,
        checkpointId: f.baseline.id,
        protectiveCheckpointId: null,
        appliedFileCount: 3,
        targetTreeOid: f.baseline.treeOid,
        liveTreeOidBefore: oid('live-tree'),
      })
      const facts = f.db.drizzle
        .select()
        .from(agentEventJournal)
        .where(eq(agentEventJournal.sessionId, f.sessionId))
        .all()
      const restoreFacts = facts.filter((row) => row.eventType === 'workspace.checkpoint_restored')
      expect(restoreFacts).toHaveLength(1)
      expect(JSON.parse(restoreFacts[0]!.payload)).toMatchObject({
        opId: restoreOp.id,
        checkpointId: f.baseline.id,
        appliedFileCount: 3,
        nativeContextPolicy: 'workspace_files_only',
      })
    } finally {
      f.db.close()
    }
  })

  it('counts the overflow sentinel only for changes beyond the review watermark', async () => {
    const { db, projectId, sessionId, run } = await fixture()
    try {
      const repo = db.conversationRepository
      const start = repo.latestJournalSequence(sessionId)! + 1
      const peers = Array.from({ length: 66 }, () => randomUUID())
      db.drizzle.transaction((tx) => {
        for (const [i, id] of peers.entries()) {
          const createdAt = new Date(Date.UTC(2026, 0, 1) + i).toISOString()
          tx.insert(agentRuns)
            .values({
              id,
              sessionId,
              userMessageId: run.userMessageId,
              agentId: 'codex',
              status: 'completed',
              attemptCount: 1,
              settingsRevision: 1,
              contextMode: 'incremental_handoff',
              createdAt,
              updatedAt: createdAt,
            })
            .run()
          tx.insert(workspaceChangeSets)
            .values({
              id,
              runId: id,
              sessionId,
              projectId,
              agentId: 'codex',
              root: '/fixture',
              state: 'ready',
              fileCount: 1,
              createdAt,
            })
            .run()
          tx.insert(workspaceFileChanges)
            .values({
              changeSetId: id,
              path: 'peer.ts',
              kind: 'modified',
              beforeBytes: 2,
              afterBytes: 4,
              beforeMode: 420,
              afterMode: 420,
            })
            .run()
          tx.insert(agentEventJournal)
            .values({
              sessionId,
              sequence: start + i * 2,
              runId: id,
              eventType: 'workspace.changes_updated',
              payload: '{}',
              createdAt,
            })
            .run()
        }
        tx.insert(agentEventJournal)
          .values({
            sessionId,
            runId: run.id,
            eventType: 'turn.started',
            sequence: start + 129,
            payload: '{}',
            createdAt: new Date().toISOString(),
          })
          .run()
      })
      const target = {
        ...run,
        id: randomUUID(),
        roleId: 'builtin:advisor',
        agentId: 'claude' as const,
        rolePersistence: 'ephemeral_cold' as const,
      }
      expect(repo.workspaceDelivery(target).truncated).toBe(true)
      const resumed = repo.workspaceDelivery({ ...target, resumeFromRunId: run.id })
      expect(resumed.candidates.map((row) => row.runId)).toEqual([peers[65]])
      expect(resumed.truncated).toBe(false)
    } finally {
      db.close()
    }
  })

  it('selects peers from the workspace journal, degrades unanchored rounds on prune, paginates checkpoints, and reconciles interrupted restore ops', async () => {
    const f = await fixture()
    try {
      const post = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: f.run.id,
        sequence: f.repo.nextCheckpointSequence(f.sessionId),
        kind: 'turn_settled',
        commitOid: oid('c-post'),
        treeOid: oid('t-post'),
      })
      const settled = f.repo.settle({
        id: f.run.id,
        postCheckpointId: post.id,
        postTreeOid: post.treeOid,
        files: [file('src/x.ts', 'x1', 'x2')],
      })
      f.db.conversationRepository.recordWorkspaceChanges(settled)
      f.db.conversationRepository.applyEvent(f.sessionId, f.run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: f.run.id,
        outputId: 'out-1',
        text: 'Done',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, f.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: f.run.id,
        outcome: 'completed',
      })

      // Handoff peer workspace candidate query works cleanly against 0108 `undone` column (no native_evidence_json crash!)
      const msgPage = f.db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: f.sessionId,
      })
      if (msgPage.scope !== 'messages') throw new Error('expected messages page')
      const assistantMsgId = msgPage.messages.find((m) => m.message.role === 'assistant')?.message
        .id
      expect(assistantMsgId).toBeDefined()
      const candidatesBefore = f.db.conversationRepository.workspaceDelivery({
        ...f.run,
        id: randomUUID(),
        roleId: 'builtin:advisor',
        agentId: 'claude',
      }).candidates
      expect(candidatesBefore).toHaveLength(1)
      expect(candidatesBefore[0]?.changeSetId).toBe(f.run.id)

      // Deleting the post checkpoint degrades the now-unanchored change set and bumps revision
      const revBefore = f.repo.summary(f.run.id).revision ?? 0
      const degraded = f.repo.deleteCheckpoints([post.id])
      expect(degraded).toHaveLength(1)
      expect(degraded[0]?.undoableFileCount).toBe(0)
      expect(degraded[0]?.undoUnavailableReason).toContain('aged out')
      expect(degraded[0]?.revision).toBeGreaterThan(revBefore)

      // Durable workspace_restore_ops protects checkpoint and escalates interrupted applying op to recovery_required
      const op = f.repo.beginRestoreOp({
        projectId: f.projectId,
        sessionId: f.sessionId,
        changeSetId: f.run.id,
        kind: 'undo',
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        protectiveCheckpointId: f.baseline.id,
        targets: ['src/x.ts'],
      })
      expect(f.repo.hasRecoveryForRoot('/fixture', '1', '2')).toBe(true)
      expect(f.repo.hasRecoveryForRoot('/fixture', '1', '999')).toBe(false)
      f.repo.reconcileInterruptedRestoreOps()
      const opRow = f.db.drizzle
        .select()
        .from(workspaceRestoreOps)
        .where(eq(workspaceRestoreOps.id, op.id))
        .get()
      expect(opRow?.status).toBe('recovery_required')
      expect(f.repo.resolveRecoveryForRoot('/fixture', '1', '999')).toEqual([])
      expect(f.repo.hasRecoveryForRoot('/fixture', '1', '2')).toBe(true)
      const resolvedSets = f.repo.resolveRecoveryForRoot('/fixture', '1', '2')
      expect(resolvedSets.map((s) => s.id)).toContain(f.run.id)
      expect(f.repo.hasRecoveryForRoot('/fixture', '1', '2')).toBe(false)

      // setCheckpointPinned returns strict public DTO and enforces 32-pin per-session cap
      const pinnedBaseline = f.repo.setCheckpointPinned(f.baseline.id, true)
      expect(pinnedBaseline).toMatchObject({ id: f.baseline.id, pinned: true })
      expect('rootDevice' in pinnedBaseline).toBe(false)

      // beginRestoreOp accepts 512 unique rename endpoints (256 * 2) and rejects 513
      const maxTargets = Array.from({ length: 512 }, (_, idx) => `p/${idx}.ts`)
      const bigOp = f.repo.beginRestoreOp({
        projectId: f.projectId,
        sessionId: f.sessionId,
        kind: 'checkpoint_restore',
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        protectiveCheckpointId: f.baseline.id,
        targets: maxTargets,
      })
      f.repo.cancelRestoreOpBeforeWrite(bigOp.id)
      expect(() =>
        f.repo.beginRestoreOp({
          projectId: f.projectId,
          sessionId: f.sessionId,
          kind: 'checkpoint_restore',
          root: '/fixture',
          rootDevice: '1',
          rootInode: '2',
          protectiveCheckpointId: f.baseline.id,
          targets: [...maxTargets, 'p/512.ts'],
        }),
      ).toThrow(/budget/i)

      // Pagination cursor traverses > 64 checkpoints cleanly + enforces 32-pin limit
      for (let seq = 3; seq <= 70; seq += 1) {
        const cp = f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          sequence: seq,
          kind: 'turn_settled',
          commitOid: oid(`pg-c-${seq}`),
          treeOid: oid(`pg-t-${seq}`),
        })
        if (seq <= 33) f.repo.setCheckpointPinned(cp.id, true)
      }
      const unpinnedCp = f.repo.findLatestCheckpoint(f.sessionId)!
      expect(() => f.repo.setCheckpointPinned(unpinnedCp.id, true)).toThrow(/32/)
      const p1 = f.repo.listCheckpointsPage(f.sessionId)
      expect(p1.checkpoints).toHaveLength(64)
      expect(p1.nextSequence).not.toBeNull()
      const p2 = f.repo.listCheckpointsPage(f.sessionId, p1.nextSequence!)
      expect(p2.checkpoints.length).toBeGreaterThan(0)
      expect(p2.nextSequence).toBeNull()

      // recordCheckpoint rejects pinned=true past 32-pin cap and rejects wrong projectId
      expect(() =>
        f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          sequence: 71,
          kind: 'turn_settled',
          commitOid: oid('pg-c-71'),
          treeOid: oid('pg-t-71'),
          pinned: true,
        }),
      ).toThrow(/32/)
      expect(() =>
        f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: randomUUID(),
          sequence: 72,
          kind: 'turn_settled',
          commitOid: oid('pg-c-72'),
          treeOid: oid('pg-t-72'),
        }),
      ).toThrow(/does not belong/i)

      // Atomic completeCheckpointRestoreOp clears orphaned applying ops on same physical root
      const orphaned = f.repo.beginRestoreOp({
        projectId: f.projectId,
        sessionId: f.sessionId,
        kind: 'undo',
        changeSetId: f.run.id,
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        protectiveCheckpointId: f.baseline.id,
        targets: ['src/x.ts'],
      })
      expect(f.repo.hasRecoveryForRoot('/fixture', '1', '2')).toBe(true)
      const finishingRestore = f.repo.beginRestoreOp({
        projectId: f.projectId,
        sessionId: f.sessionId,
        kind: 'checkpoint_restore',
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        protectiveCheckpointId: f.baseline.id,
        targetCheckpointId: f.baseline.id,
        targets: ['src/x.ts'],
      })
      f.repo.completeCheckpointRestoreOp({
        opId: finishingRestore.id,
        sessionId: f.sessionId,
        checkpointId: f.baseline.id,
        protectiveCheckpointId: f.baseline.id,
        appliedFileCount: 1,
        targetTreeOid: f.baseline.treeOid,
        liveTreeOidBefore: oid('live-after-orphan'),
        resolveRootRecovery: {
          root: '/fixture',
          rootDevice: '1',
          rootInode: '2',
          clearOrphanedApplying: true,
        },
      })
      expect(orphaned.id).toBeTruthy()
      expect(f.repo.hasRecoveryForRoot('/fixture', '1', '2')).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('ages ordinary alternating cross-session checkpoints normally while protecting Fork-inherited tree anchors', async () => {
    const f = await fixture()
    try {
      const s2Id = randomUUID()
      f.db.sessionRepository.create(
        {
          id: s2Id,
          projectId: f.projectId,
          title: 'Session B',
          createdAt: new Date().toISOString(),
        },
        settings,
      )
      // Simulate Session A and Session B alternating trees: B references A's settled trees as ordinary preTreeOid
      const sessionACheckpoints: string[] = []
      const forkedProtectedTree = oid('fork-protected-tree')
      const forkAnchoredCp = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 2,
        kind: 'turn_settled',
        commitOid: oid('fork-protected-commit'),
        treeOid: forkedProtectedTree,
        rootDevice: '1',
        rootInode: '2',
      })
      for (let seq = 3; seq <= 16; seq += 1) {
        const tree = oid(`alt-tree-${seq}`)
        const cp = f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          sequence: seq,
          kind: 'turn_settled',
          commitOid: oid(`alt-commit-${seq}`),
          treeOid: tree,
          rootDevice: '1',
          rootInode: '2',
        })
        sessionACheckpoints.push(cp.id)
        const bRun = f.db.conversationRepository.beginRun({
          sessionId: s2Id,
          clientMessageId: randomUUID(),
          content: `Peer B turn ${seq}`,
          expectedCommentsRevision: 0,
          commentIds: [],
          preserveDraftComments: true,
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        }).run
        f.db.conversationRepository.applyEvent(s2Id, bRun.id, {
          agentId: 'codex',
          type: 'turn.completed',
          turnId: `b-turn-${seq}`,
          outcome: 'completed',
        })
        f.repo.begin({
          runId: bRun.id,
          sessionId: s2Id,
          projectId: f.projectId,
          agentId: 'codex',
          root: '/fixture',
          rootDevice: '1',
          rootInode: '2',
          preCheckpointId: null,
          preTreeOid: tree,
        })
        f.repo.settle({
          id: bRun.id,
          postCheckpointId: null,
          postTreeOid: oid(`alt-b-post-${seq}`),
          files: [file(`b-${seq}.ts`, `ba-${seq}`, `bb-${seq}`)],
        })
      }
      // Fork-inherited row in Session B keeps its inherited Session A tree anchor protected from pruning
      // AND stays excluded when Session A completes a root recovery restore.
      const s2ForkRun = f.db.conversationRepository.beginRun({
        sessionId: s2Id,
        clientMessageId: randomUUID(),
        content: 'Fork-inherited run',
        expectedCommentsRevision: 0,
        commentIds: [],
        preserveDraftComments: true,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.conversationRepository.applyEvent(s2Id, s2ForkRun.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'b-fork-turn',
        outcome: 'completed',
      })
      f.repo.begin({
        runId: s2ForkRun.id,
        sessionId: s2Id,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        preCheckpointId: null,
        preTreeOid: forkedProtectedTree,
      })
      f.repo.settle({
        id: s2ForkRun.id,
        postCheckpointId: null,
        postTreeOid: oid('fork-b-post'),
        files: [file('forked.ts', 'fa', 'fb')],
      })
      f.db.drizzle.run(
        sql`UPDATE agent_runs SET fork_source_run_id = ${f.run.id} WHERE id = ${s2ForkRun.id}`,
      )

      // Ordinary settled peer Session B MUST NOT freeze Session A's retention window,
      // while the Fork-inherited tree anchor MUST remain protected.
      const prunable = f.repo.findPrunableCheckpoints(f.sessionId, 10, {
        rootDevice: '1',
        rootInode: '2',
      })
      expect(prunable.length).toBeGreaterThan(0)
      expect(sessionACheckpoints.includes(prunable[0]!.id)).toBe(true)
      expect(prunable.some((cp) => cp.id === forkAnchoredCp.id)).toBe(false)

      // Resolving root recovery via completeCheckpointRestoreOp MUST NOT mutate Fork-inherited sets.
      f.db.drizzle.run(
        sql`UPDATE workspace_change_sets SET state = 'recovery_required' WHERE id = ${s2ForkRun.id}`,
      )
      const rootRestoreOp = f.repo.beginRestoreOp({
        sessionId: f.sessionId,
        projectId: f.projectId,
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        kind: 'checkpoint_restore',
        protectiveCheckpointId: f.baseline.id,
        targetCheckpointId: f.baseline.id,
        targets: ['src/x.ts'],
      })
      f.repo.completeCheckpointRestoreOp({
        opId: rootRestoreOp.id,
        sessionId: f.sessionId,
        checkpointId: f.baseline.id,
        protectiveCheckpointId: f.baseline.id,
        appliedFileCount: 1,
        targetTreeOid: f.baseline.treeOid,
        liveTreeOidBefore: oid('live-before-fork-check'),
        resolveRootRecovery: { root: '/fixture', rootDevice: '1', rootInode: '2' },
      })
      expect(f.repo.summary(s2ForkRun.id)?.state).toBe('recovery_required')

      // Duplicate ordinary checkpoints repeating the same Fork-inherited tree MUST still prune down to 1 anchor.
      const dupCp = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 17,
        kind: 'turn_settled',
        commitOid: oid('dup-fork-commit'),
        treeOid: forkedProtectedTree,
        rootDevice: '1',
        rootInode: '2',
      })
      const prunableAfterDup = f.repo.findPrunableCheckpoints(f.sessionId, 10, {
        rootDevice: '1',
        rootInode: '2',
      })
      // Newer dupCp is inside the 10-turn retention window so older forkAnchoredCp becomes prunable!
      expect(prunableAfterDup.some((cp) => cp.id === forkAnchoredCp.id)).toBe(true)
      expect(prunableAfterDup.some((cp) => cp.id === dupCp.id)).toBe(false)

      // Distinct physical root with identical treeOid MUST NOT keep another physical root's change set anchored.
      const sharedTree = oid('shared-tree-two-roots')
      const cpRoot1 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 18,
        kind: 'turn_settled',
        commitOid: oid('root1-commit'),
        treeOid: sharedTree,
        rootDevice: '1',
        rootInode: '2',
      })
      const cpRoot2 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 19,
        kind: 'turn_settled',
        commitOid: oid('root2-commit'),
        treeOid: sharedTree,
        rootDevice: '99',
        rootInode: '100',
      })
      const root2Run = f.db.conversationRepository.beginRun({
        sessionId: s2Id,
        clientMessageId: randomUUID(),
        content: 'Root 2 run',
        expectedCommentsRevision: 0,
        commentIds: [],
        preserveDraftComments: true,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.conversationRepository.applyEvent(s2Id, root2Run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'root2-turn',
        outcome: 'completed',
      })
      f.repo.begin({
        runId: root2Run.id,
        sessionId: s2Id,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '99',
        rootInode: '100',
        preCheckpointId: null,
        preTreeOid: sharedTree,
      })
      f.repo.settle({
        id: root2Run.id,
        postCheckpointId: null,
        postTreeOid: oid('root2-post'),
        files: [file('root2.ts', 'r2a', 'r2b')],
      })
      // Delete cpRoot2 (the only anchor on root 99:100); cpRoot1 on root 1:2 MUST NOT prevent root2Run from degrading!
      f.repo.deleteCheckpoints([cpRoot2.id])
      expect(f.repo.summary(root2Run.id).state).toBe('mixed')
      expect(f.repo.summary(root2Run.id).undoUnavailableReason).toContain('aged out')

      // Completed Checkpoint Restore replay stays idempotent even AFTER its target checkpoint is pruned (ON DELETE SET NULL).
      const replayTarget = cpRoot1
      const replayOp = f.repo.beginRestoreOp({
        sessionId: f.sessionId,
        projectId: f.projectId,
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        kind: 'checkpoint_restore',
        protectiveCheckpointId: f.baseline.id,
        targetCheckpointId: replayTarget.id,
        targets: ['src/replay.ts'],
      })
      f.repo.completeCheckpointRestoreOp({
        opId: replayOp.id,
        sessionId: f.sessionId,
        checkpointId: replayTarget.id,
        protectiveCheckpointId: f.baseline.id,
        appliedFileCount: 1,
        targetTreeOid: replayTarget.treeOid,
        liveTreeOidBefore: oid('live-replay'),
      })
      f.repo.deleteCheckpoints([replayTarget.id])
      // Exact same (opId, checkpointId) replay MUST succeed idempotently with zero duplicate audit rows.
      f.repo.completeCheckpointRestoreOp({
        opId: replayOp.id,
        sessionId: f.sessionId,
        checkpointId: replayTarget.id,
        protectiveCheckpointId: f.baseline.id,
        appliedFileCount: 1,
        targetTreeOid: replayTarget.treeOid,
        liveTreeOidBefore: oid('live-replay'),
      })
      const replayAudits = f.db.drizzle
        .select()
        .from(agentEventJournal)
        .where(eq(agentEventJournal.runId, `checkpoint_restore:${replayTarget.id}`))
        .all()
      expect(replayAudits).toHaveLength(1)
      // Replaying with a DIFFERENT checkpointId MUST reject.
      expect(() =>
        f.repo.completeCheckpointRestoreOp({
          opId: replayOp.id,
          sessionId: f.sessionId,
          checkpointId: f.baseline.id,
          protectiveCheckpointId: f.baseline.id,
          appliedFileCount: 1,
          targetTreeOid: f.baseline.treeOid,
          liveTreeOidBefore: oid('live-replay'),
        }),
      ).toThrow(/does not match/)
    } finally {
      f.db.close()
    }
  })

  it('clears undoUnavailableReason when resolving recovery_required sets and keeps protective_restore on its own retention quota', async () => {
    const f = await fixture()
    try {
      f.repo.settle({
        id: f.run.id,
        postCheckpointId: f.baseline.id,
        postTreeOid: oid('c3-post'),
        files: [file('src/recover.ts', 'before', 'after')],
      })
      const crashedOp = f.repo.beginRestoreOp({
        sessionId: f.sessionId,
        projectId: f.projectId,
        changeSetId: f.run.id,
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        kind: 'undo',
        protectiveCheckpointId: f.baseline.id,
        targets: ['src/recover.ts'],
      })
      f.repo.markRestoreOpRecoveryRequired(crashedOp.id, 'Simulated partial Undo crash.')
      expect(f.repo.summary(f.run.id)).toMatchObject({
        state: 'recovery_required',
        undoableFileCount: 0,
        undoUnavailableReason: 'Simulated partial Undo crash.',
      })

      const recoveryRestore = f.repo.beginRestoreOp({
        sessionId: f.sessionId,
        projectId: f.projectId,
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        kind: 'checkpoint_restore',
        protectiveCheckpointId: f.baseline.id,
        targetCheckpointId: f.baseline.id,
        targets: ['src/recover.ts'],
      })
      f.repo.completeCheckpointRestoreOp({
        opId: recoveryRestore.id,
        sessionId: f.sessionId,
        checkpointId: f.baseline.id,
        protectiveCheckpointId: f.baseline.id,
        appliedFileCount: 1,
        targetTreeOid: f.baseline.treeOid,
        liveTreeOidBefore: oid('live-before-c3-recovery'),
        resolveRootRecovery: { root: '/fixture', rootDevice: '1', rootInode: '2' },
      })
      // C3: recovery resolution MUST clear undoUnavailableReason and restore ready/undoableFileCount!
      expect(f.repo.summary(f.run.id)).toMatchObject({
        state: 'ready',
        undoableFileCount: 1,
        undoUnavailableReason: null,
      })

      // C4: 5 protective_restore checkpoints MUST NOT evict any of the 10 ordinary turn_settled checkpoints.
      const ordinaryIds: string[] = []
      for (let seq = 2; seq <= 11; seq += 1) {
        ordinaryIds.push(
          f.repo.recordCheckpoint({
            sessionId: f.sessionId,
            projectId: f.projectId,
            sequence: seq,
            kind: 'turn_settled',
            commitOid: oid(`c4-ord-c-${seq}`),
            treeOid: oid(`c4-ord-t-${seq}`),
            rootDevice: '1',
            rootInode: '2',
          }).id,
        )
      }
      const protectiveIds: string[] = []
      for (let seq = 12; seq <= 16; seq += 1) {
        protectiveIds.push(
          f.repo.recordCheckpoint({
            sessionId: f.sessionId,
            projectId: f.projectId,
            sequence: seq,
            kind: 'protective_restore',
            commitOid: oid(`c4-prot-c-${seq}`),
            treeOid: oid(`c4-prot-t-${seq}`),
            rootDevice: '1',
            rootInode: '2',
          }).id,
        )
      }
      const prunable = f.repo.findPrunableCheckpoints(f.sessionId, 10, {
        rootDevice: '1',
        rootInode: '2',
      })
      // Only the 2 oldest protective checkpoints (seq 12, 13) should be pruned; all 10 ordinary stay intact!
      expect(prunable.map((cp) => cp.id)).toEqual([protectiveIds[1], protectiveIds[0]])
      expect(prunable.some((cp) => ordinaryIds.includes(cp.id))).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('lists session change steps via workspace_change_sets_generation_idx without temp B-tree, skipping Q&A, undone, recording, and stale generations', async () => {
    const f = await fixture()
    try {
      let lastRunId: string | undefined = f.run.id
      const startNextRun = (content: string) => {
        if (lastRunId) {
          f.db.conversationRepository.applyEvent(f.sessionId, lastRunId, {
            agentId: 'codex',
            type: 'turn.completed',
            turnId: lastRunId,
            outcome: 'completed',
          })
        }
        const session = f.db.drizzle
          .select({
            commentsRevision: sessions.commentsRevision,
            settingsRevision: sessions.settingsRevision,
          })
          .from(sessions)
          .where(eq(sessions.id, f.sessionId))
          .get()
        const run = f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content,
          expectedCommentsRevision: session?.commentsRevision ?? 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: session?.settingsRevision ?? 1,
          model: null,
          effort: null,
        }).run
        lastRunId = run.id
        return run
      }

      // Settle the initial fixture run as a 0-file Q&A run so it is skipped.
      f.repo.settle({
        id: f.run.id,
        postCheckpointId: null,
        postTreeOid: f.baseline.treeOid,
        files: [],
      })

      // Insert 30 pure Q&A runs (file_count = 0) and 1 undone run and 1 recording run.
      for (let i = 0; i < 30; i += 1) {
        const qaRun = startNextRun(`Pure Q&A question ${i}`)
        f.repo.begin({
          runId: qaRun.id,
          sessionId: f.sessionId,
          projectId: f.projectId,
          agentId: 'codex',
          root: '/fixture',
          preCheckpointId: f.baseline.id,
          preTreeOid: f.baseline.treeOid,
        })
        f.repo.settle({
          id: qaRun.id,
          postCheckpointId: null,
          postTreeOid: f.baseline.treeOid,
          files: [],
        })
      }

      // Create 70 code-changing steps (exceeding the 64-item page cap) to test cursor pagination,
      // surrogate-safe prompt truncation, Steer deduplication, and pruned checkpoint availability flags.
      const createdStepRunIds: string[] = []
      const prunedPostIds: string[] = []
      let step70PrimaryUserMessageId = ''
      let prevCp = f.baseline
      for (let i = 1; i <= 70; i += 1) {
        const longEmojiPrompt =
          i === 70
            ? `${'a'.repeat(139)}🚀tail-must-be-trimmed-without-orphan-surrogate`
            : `Step ${i}   change\nwith whitespace`
        const stepRun = startNextRun(longEmojiPrompt)
        if (i === 69) {
          f.db.drizzle
            .update(conversationMessages)
            .set({ content: '' })
            .where(eq(conversationMessages.id, stepRun.userMessageId))
            .run()
        }
        if (i === 70) {
          step70PrimaryUserMessageId = stepRun.userMessageId
          // Simulate a Steer follow-up user message attached to the same run_id (R06):
          // listSessionChangeSteps must emit ONE step keyed to agent_runs.user_message_id.
          const maxSeqRow = f.db.drizzle.all<{ maxSeq: number }>(
            sql`SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM conversation_messages WHERE session_id = ${f.sessionId}`,
          )[0]
          const nowIso = new Date().toISOString()
          f.db.drizzle
            .insert(conversationMessages)
            .values({
              id: randomUUID(),
              sessionId: f.sessionId,
              sequence: (maxSeqRow?.maxSeq ?? 0) + 1,
              role: 'user',
              agentId: 'codex',
              runId: stepRun.id,
              content: 'Follow-up steer message that must not duplicate the step',
              state: 'complete',
              createdAt: nowIso,
              updatedAt: nowIso,
            })
            .run()
        }
        const seq = f.repo.nextCheckpointSequence(f.sessionId)
        const postCp = f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          runId: stepRun.id,
          sequence: seq,
          kind: 'turn_settled',
          refName: `refs/pact/checkpoints/${f.sessionId}/${seq}`,
          commitOid: oid(`step-commit-${i}`),
          treeOid: oid(`step-tree-${i}`),
          incomplete: i === 68,
        })
        f.repo.begin({
          runId: stepRun.id,
          sessionId: f.sessionId,
          projectId: f.projectId,
          agentId: 'codex',
          root: '/fixture',
          preCheckpointId: prevCp.id,
          preTreeOid: prevCp.treeOid,
        })
        f.repo.settle({
          id: stepRun.id,
          postCheckpointId: postCp.id,
          postTreeOid: postCp.treeOid,
          files: [file(`src/step-${i}.ts`, `before-${i}`, `after-${i}`)],
        })
        createdStepRunIds.push(stepRun.id)
        if (i === 67) prunedPostIds.push(postCp.id)
        prevCp = postCp
      }

      // Mark one extra run undone and one still recording so both are excluded.
      const undoneRun = startNextRun('Undone change')
      f.repo.begin({
        runId: undoneRun.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        preCheckpointId: prevCp.id,
        preTreeOid: prevCp.treeOid,
      })
      f.repo.settle({
        id: undoneRun.id,
        postCheckpointId: prevCp.id,
        postTreeOid: prevCp.treeOid,
        files: [file('src/undone.ts', 'u1', 'u2')],
      })
      f.repo.markFilesUndone(undoneRun.id, 'all')

      const recordingRun = startNextRun('Still recording')
      f.repo.begin({
        runId: recordingRun.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        preCheckpointId: prevCp.id,
        preTreeOid: prevCp.treeOid,
      })

      // Delete step 67's post checkpoint to simulate FIFO pruning.
      f.repo.deleteCheckpoints(prunedPostIds)

      // Verify EXPLAIN QUERY PLAN hits workspace_change_sets_generation_idx with zero TEMP B-TREE.
      const planRows = f.db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT id, run_id, pre_checkpoint_id, post_checkpoint_id, file_count,
               additions, deletions, state, created_at, finalized_at, rowid AS rid
        FROM workspace_change_sets
        WHERE session_id = ${f.sessionId} AND workspace_generation = 0
          AND state != 'undone' AND state != 'recording' AND file_count > 0
        ORDER BY created_at DESC, rowid DESC
        LIMIT 65
      `)
      const planDetail = planRows.map((row) => row.detail).join(' | ')
      expect(planDetail).toContain('workspace_change_sets_generation_idx')
      expect(planDetail).not.toContain('TEMP B-TREE')

      // Page 1 returns 64 steps; Page 2 returns the remaining 6 steps (total 70, zero duplicates).
      const page1 = f.repo.listSessionChangeSteps({ sessionId: f.sessionId })
      expect(page1.steps).toHaveLength(64)
      expect(page1.nextCursor).not.toBeNull()

      // Step 70 (index 0): surrogate-safe truncation stops at 139 chars without splitting '🚀'
      // and keeps primary agent_runs.user_message_id despite the steer message (R06).
      expect(page1.steps[0]?.runId).toBe(createdStepRunIds[69])
      expect(page1.steps[0]?.userMessageId).toBe(step70PrimaryUserMessageId)
      expect(page1.steps[0]?.promptSummary).toBe('a'.repeat(139))
      expect(page1.steps[0]?.promptKind).toBe('text')
      expect(page1.steps[0]?.postCheckpointState).toBe('available')

      // Step 69 (index 1): empty promptKind.
      expect(page1.steps[1]?.promptKind).toBe('empty')

      // Step 68 (index 2): incomplete post checkpoint is honestly distinguished from pruned.
      expect(page1.steps[2]?.postCheckpointState).toBe('incomplete')

      // Step 67 (index 3): pruned post checkpoint is marked pruned.
      expect(page1.steps[3]?.postCheckpointState).toBe('pruned')

      const page2 = f.repo.listSessionChangeSteps({
        sessionId: f.sessionId,
        cursor: page1.nextCursor!,
      })
      expect(page2.steps).toHaveLength(6)
      expect(page2.nextCursor).toBeNull()

      const allRunIds = [...page1.steps, ...page2.steps].map((step) => step.runId)
      expect(new Set(allRunIds).size).toBe(70)
      expect(allRunIds).toEqual([...createdStepRunIds].toReversed())
      expect(allRunIds).not.toContain(f.run.id)
      expect(allRunIds).not.toContain(undoneRun.id)
      expect(allRunIds).not.toContain(recordingRun.id)

      // R19: hidden user messages (is_visible = 0) never leak promptSummary in step or origin queries.
      const hiddenRun = startNextRun('TOP SECRET HIDDEN PROMPT')
      f.db.drizzle
        .update(conversationMessages)
        .set({ isVisible: false })
        .where(eq(conversationMessages.id, hiddenRun.userMessageId))
        .run()
      const hiddenSeq = f.repo.nextCheckpointSequence(f.sessionId)
      const hiddenCp = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: hiddenRun.id,
        sequence: hiddenSeq,
        kind: 'turn_settled',
        refName: `refs/pact/checkpoints/${f.sessionId}/${hiddenSeq}`,
        commitOid: oid('hidden-commit'),
        treeOid: oid('hidden-tree'),
      })
      f.repo.begin({
        runId: hiddenRun.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        preCheckpointId: prevCp.id,
        preTreeOid: prevCp.treeOid,
      })
      f.repo.settle({
        id: hiddenRun.id,
        postCheckpointId: hiddenCp.id,
        postTreeOid: hiddenCp.treeOid,
        files: [file('src/hidden.ts', 'h1', 'h2')],
      })
      const afterHidden = f.repo.listSessionChangeSteps({ sessionId: f.sessionId })
      const hiddenStep = afterHidden.steps.find((s) => s.runId === hiddenRun.id)
      expect(hiddenStep?.promptSummary).toBe('')
      expect(hiddenStep?.promptKind).toBe('empty')
      const originCandidates = f.repo.listFileOriginStepCandidates(f.sessionId)
      const hiddenOrigin = originCandidates.find((s) => s.step.runId === hiddenRun.id)
      expect(hiddenOrigin?.step.promptSummary).toBe('')
      expect(hiddenOrigin?.step.promptKind).toBe('empty')
    } finally {
      f.db.close()
    }
  })

  it('enforces dual-checkpoint Undo identity on prune/recovery and suppresses workspace.unchanged on head_changed discard', async () => {
    const f = await fixture()
    try {
      // 1. Even when an identical postTreeOid survives on a later checkpoint, deleting preCheckpoint
      // or postCheckpoint degrades the round to snapshot_aged_out so single-end HEAD drift can never unlock Undo.
      const sharedPostTree = oid('shared-post-tree')
      const cpPost1 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: f.run.id,
        sequence: 2,
        kind: 'turn_settled',
        commitOid: oid('cp-post-1-c'),
        treeOid: sharedPostTree,
        headCommitOid: oid('head-a'),
        rootDevice: '1',
        rootInode: '2',
      })
      f.repo.settle({
        id: f.run.id,
        postCheckpointId: cpPost1.id,
        postTreeOid: sharedPostTree,
        files: [file('src/dual.ts', 'v0', 'v1')],
      })
      expect(f.repo.summary(f.run.id)).toMatchObject({ state: 'ready', undoableFileCount: 1 })

      // Another checkpoint on a different HEAD happens to share the exact same raw treeOid.
      f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 3,
        kind: 'turn_settled',
        commitOid: oid('cp-post-2-c'),
        treeOid: sharedPostTree,
        headCommitOid: oid('head-b'),
        rootDevice: '1',
        rootInode: '2',
      })
      const degraded = f.repo.deleteCheckpoints([cpPost1.id])
      expect(degraded).toHaveLength(1)
      expect(f.repo.summary(f.run.id)).toMatchObject({
        state: 'mixed',
        undoUnavailableCode: 'snapshot_aged_out',
        undoableFileCount: 0,
      })

      const nextRun = (prevId: string, content: string) => {
        f.db.conversationRepository.applyEvent(f.sessionId, prevId, {
          agentId: 'codex',
          type: 'turn.completed',
          turnId: prevId,
          outcome: 'completed',
        })
        const s = f.db.drizzle
          .select({
            commentsRevision: sessions.commentsRevision,
            settingsRevision: sessions.settingsRevision,
          })
          .from(sessions)
          .where(eq(sessions.id, f.sessionId))
          .get()
        return f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content,
          expectedCommentsRevision: s?.commentsRevision ?? 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: s?.settingsRevision ?? 1,
          model: null,
          effort: null,
        }).run
      }

      // 2. Resolving recovery_required preserves cross-HEAD read-only status (never unlocking Undo).
      const crossRun = nextRun(f.run.id, 'switch branch')
      const crossRunId = crossRun.id
      const cpCrossPost = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: crossRunId,
        sequence: 4,
        kind: 'turn_settled',
        commitOid: oid('cp-cross-c'),
        treeOid: oid('cp-cross-t'),
        headCommitOid: oid('head-cross-b'),
        rootDevice: '1',
        rootInode: '2',
      })
      f.repo.begin({
        runId: crossRunId,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        preCheckpointId: f.baseline.id,
        preTreeOid: f.baseline.treeOid,
      })
      // Simulate a legacy cross-HEAD card that entered recovery_required via an interrupted restore op.
      f.repo.settle({
        id: crossRunId,
        postCheckpointId: cpCrossPost.id,
        postTreeOid: cpCrossPost.treeOid,
        files: [file('src/cross.ts', 'ca', 'cb')],
      })
      const crossOp = f.repo.beginRestoreOp({
        sessionId: f.sessionId,
        projectId: f.projectId,
        changeSetId: crossRunId,
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        kind: 'undo',
        protectiveCheckpointId: f.baseline.id,
        targets: ['src/cross.ts'],
      })
      f.repo.markRestoreOpRecoveryRequired(crossOp.id, 'Simulated partial crash on legacy card.')
      f.repo.resolveRecoveryForRoot('/fixture', '1', '2')
      expect(f.repo.summary(crossRunId)).toMatchObject({
        state: 'mixed',
        undoUnavailableCode: 'snapshot_unavailable',
        undoUnavailableReason: CROSS_HEAD_UNDO_UNAVAILABLE_REASON,
        undoableFileCount: 0,
      })

      // 3. discardEmptyRecording('head_changed') never emits a false workspace.unchanged fact on brief_on_demand runs.
      const headMoveRun = nextRun(crossRunId, 'head move')
      const headMoveRunId = headMoveRun.id
      f.db.drizzle
        .update(agentRuns)
        .set({ contextMode: 'brief_on_demand' })
        .where(eq(agentRuns.id, headMoveRunId))
        .run()
      f.repo.begin({
        runId: headMoveRunId,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '1',
        rootInode: '2',
        preCheckpointId: cpCrossPost.id,
        preTreeOid: cpCrossPost.treeOid,
      })
      expect(f.repo.discardEmptyRecording(headMoveRunId, 'head_changed')).toBe(true)
      expect(f.repo.find(headMoveRunId)).toBeUndefined()
      const unchangedEvents = f.db.drizzle
        .select()
        .from(agentEventJournal)
        .where(
          and(
            eq(agentEventJournal.runId, headMoveRunId),
            eq(agentEventJournal.eventType, 'workspace.unchanged'),
          ),
        )
        .all()
      expect(unchangedEvents).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it('persists atomic epoch baseline journal facts via index, self-heals legacy polluted sessions, guards FIFO/step-range/origins, and preserves After-only previews (R04, R05, R09, R10, R12, R13)', async () => {
    const f = await fixture()
    try {
      const nextRun = (prevId: string, content: string) => {
        f.db.conversationRepository.applyEvent(f.sessionId, prevId, {
          agentId: 'codex',
          type: 'turn.completed',
          turnId: prevId,
          outcome: 'completed',
        })
        const s = f.db.drizzle
          .select({
            commentsRevision: sessions.commentsRevision,
            settingsRevision: sessions.settingsRevision,
          })
          .from(sessions)
          .where(eq(sessions.id, f.sessionId))
          .get()
        return f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content,
          expectedCommentsRevision: s?.commentsRevision ?? 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: s?.settingsRevision ?? 1,
          model: null,
          effort: null,
        }).run
      }

      // 1. Legacy already-polluted session (no epoch journal events yet):
      // cp1(TA, HA) -> cp2(TB, HB) -> cp3(TB, HC same-tree commit) -> cp4(TB2, HC)
      // Must self-heal active baseline to cp2 (reanchored: true) and keep cp2 across same-tree commit cp3!
      const cp1 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 2,
        kind: 'task_baseline',
        commitOid: oid('leg-c1'),
        treeOid: oid('leg-tree-a'),
        headCommitOid: oid('leg-head-a'),
        rootDevice: '7',
        rootInode: '8',
      })
      const rCross = nextRun(f.run.id, 'Legacy branch switch')
      const cp2 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: rCross.id,
        sequence: 3,
        kind: 'turn_settled',
        commitOid: oid('leg-c2'),
        treeOid: oid('leg-tree-b'),
        headCommitOid: oid('leg-head-b'),
        rootDevice: '7',
        rootInode: '8',
      })
      f.repo.begin({
        runId: rCross.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '7',
        rootInode: '8',
        preCheckpointId: cp1.id,
        preTreeOid: cp1.treeOid,
      })
      // R04 & R05: Settle a cross-HEAD file with Before unavailable + After available.
      f.repo.settle({
        id: rCross.id,
        postCheckpointId: cp2.id,
        postTreeOid: cp2.treeOid,
        undoUnavailableReason: CROSS_HEAD_UNDO_UNAVAILABLE_REASON,
        undoUnavailableCode: 'snapshot_unavailable',
        files: [
          {
            path: 'src/ambiguous.bin',
            previousPath: null,
            kind: 'modified',
            before: { hash: null, bytes: 0, mode: 0 },
            after: version('after-bytes'),
            beforeBlobOid: null,
            afterBlobOid: oid('after-blob'),
            additions: null,
            deletions: null,
            hidden: false,
            reason: CROSS_HEAD_BEFORE_UNAVAILABLE_REASON,
          },
        ],
      })
      const persistedAmbiguous = f.repo.file(rCross.id, 'src/ambiguous.bin')
      expect(persistedAmbiguous).toMatchObject({
        beforeAvailable: false,
        afterAvailable: true,
        modeKnown: true,
        undoStrategy: 'unavailable',
      })
      // R05: Cross-HEAD step projects preCheckpointState: 'pruned' so Latest step never replays raw W0->W1.
      const stepsAfterCross = f.repo.listSessionChangeSteps({ sessionId: f.sessionId })
      expect(stepsAfterCross.steps.find((s) => s.runId === rCross.id)?.preCheckpointState).toBe(
        'pruned',
      )

      // Same-tree commit cp3 (TB, HC) must NOT wipe cp2 as baseline in legacy scan!
      f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 4,
        kind: 'turn_settled',
        commitOid: oid('leg-c3'),
        treeOid: oid('leg-tree-b'),
        headCommitOid: oid('leg-head-c'),
        rootDevice: '7',
        rootInode: '8',
      })
      const rAfterCommit = nextRun(rCross.id, 'Edit after branch switch')
      const cp4 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: rAfterCommit.id,
        sequence: 5,
        kind: 'turn_settled',
        commitOid: oid('leg-c4'),
        treeOid: oid('leg-tree-b2'),
        headCommitOid: oid('leg-head-c'),
        rootDevice: '7',
        rootInode: '8',
      })
      f.repo.begin({
        runId: rAfterCommit.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '7',
        rootInode: '8',
        preCheckpointId: cp2.id,
        preTreeOid: cp2.treeOid,
      })
      f.repo.settle({
        id: rAfterCommit.id,
        postCheckpointId: cp4.id,
        postTreeOid: cp4.treeOid,
        files: [file('src/post-switch.ts', 'p0', 'p1')],
      })
      // Card-less HEAD-only turn_settled checkpoint at seq 6 (`cut.rid === null` regression guard R12):
      f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 6,
        kind: 'turn_settled',
        commitOid: oid('leg-c5-head-only'),
        treeOid: oid('leg-tree-b2'),
        headCommitOid: oid('leg-head-d'),
        rootDevice: '7',
        rootInode: '8',
      })

      const legacyResolved = f.repo.resolveSessionEpochBaseline(f.sessionId, {
        rootDevice: '7',
        rootInode: '8',
      })
      expect(legacyResolved).toMatchObject({
        status: 'ok',
        reanchored: true,
        checkpoint: { id: cp2.id },
      })
      // R12: Origin candidates bounded by afterSequence=cp2.sequence include rAfterCommit (seq 5)
      // even when queried upToSequence=6 (card-less turn_settled), and stop before rCross (seq 3)!
      const boundedOrigins = f.repo.listFileOriginStepCandidates(
        f.sessionId,
        undefined,
        6,
        cp2.sequence,
      )
      expect(boundedOrigins.map((c) => c.step.runId)).toEqual([rAfterCommit.id])

      // 2. Explicit atomic journal epoch anchor + EXPLAIN QUERY PLAN index verification + FIFO protection (R09, R12, R13).
      const cpEpoch = f.repo.recordCheckpoint({
        anchorSessionEpoch: true,
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 7,
        kind: 'turn_settled',
        commitOid: oid('epoch-c7'),
        treeOid: oid('epoch-tree-7'),
        headCommitOid: oid('epoch-head-7'),
        rootDevice: '7',
        rootInode: '8',
      })
      for (let seq = 8; seq <= 22; seq += 1) {
        f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          sequence: seq,
          kind: 'turn_settled',
          commitOid: oid(`epoch-c-${seq}`),
          treeOid: oid(`epoch-t-${seq}`),
          headCommitOid: oid('epoch-head-7'),
          rootDevice: '7',
          rootInode: '8',
        })
      }
      const eqp = f.db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT substr(payload, 1, 4096) FROM agent_event_journal
        WHERE session_id = ${f.sessionId}
          AND run_id = ${`workspace_epoch:${f.sessionId}:0:7:8`}
          AND event_type = 'workspace.baseline_epoch_anchored'
        ORDER BY sequence DESC LIMIT 1
      `)
      const planText = eqp.map((r) => r.detail).join(' | ')
      expect(planText).toContain('agent_event_journal_run_type_sequence')
      expect(planText).not.toContain('SCAN agent_event_journal')

      expect(
        f.repo.findBaselineCheckpoint(f.sessionId, { rootDevice: '7', rootInode: '8' })?.id,
      ).toBe(cpEpoch.id)
      const prunable = f.repo.findPrunableCheckpoints(f.sessionId, 10, {
        rootDevice: '7',
        rootInode: '8',
      })
      expect(prunable.some((c) => c.id === cpEpoch.id)).toBe(false)

      // Deleting the anchored epoch checkpoint must fail closed ('unavailable'), NEVER falling back to cp1!
      f.repo.deleteCheckpoints([cpEpoch.id])
      expect(
        f.repo.resolveSessionEpochBaseline(f.sessionId, { rootDevice: '7', rootInode: '8' }),
      ).toMatchObject({ status: 'unavailable' })

      // 3. Stage 2 R1 Finding 2 guards:
      // (a) In-epoch pruned postCheckpoint is retained as trailing stop-marker under afterSequence,
      //     while pre-epoch pruned steps are excluded.
      // (b) 20 newer steps with created_at <= cut.createdAt never starve upToSequence behind SQL LIMIT 16.
      const cpEpoch2 = f.repo.recordCheckpoint({
        anchorSessionEpoch: true,
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 30,
        kind: 'turn_settled',
        commitOid: oid('epoch2-c30'),
        treeOid: oid('epoch2-t30'),
        headCommitOid: oid('epoch2-h30'),
        rootDevice: '7',
        rootInode: '8',
      })
      const rPrunedInEpoch = nextRun(rAfterCommit.id, 'Step whose post checkpoint will prune')
      const cpToPrune = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: rPrunedInEpoch.id,
        sequence: 31,
        kind: 'turn_settled',
        commitOid: oid('epoch2-c31'),
        treeOid: oid('epoch2-t31'),
        headCommitOid: oid('epoch2-h30'),
        rootDevice: '7',
        rootInode: '8',
      })
      f.repo.begin({
        runId: rPrunedInEpoch.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '7',
        rootInode: '8',
        preCheckpointId: cpEpoch2.id,
        preTreeOid: cpEpoch2.treeOid,
      })
      f.repo.settle({
        id: rPrunedInEpoch.id,
        postCheckpointId: cpToPrune.id,
        postTreeOid: cpToPrune.treeOid,
        files: [file('src/pruned-stop.ts', 's0', 's1')],
      })
      f.repo.deleteCheckpoints([cpToPrune.id])

      const rAliveInEpoch = nextRun(rPrunedInEpoch.id, 'Alive step in epoch 2')
      const cpAlive32 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: rAliveInEpoch.id,
        sequence: 32,
        kind: 'turn_settled',
        commitOid: oid('epoch2-c32'),
        treeOid: oid('epoch2-t32'),
        headCommitOid: oid('epoch2-h30'),
        rootDevice: '7',
        rootInode: '8',
      })
      f.repo.begin({
        runId: rAliveInEpoch.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '7',
        rootInode: '8',
        preCheckpointId: cpEpoch2.id,
        preTreeOid: cpEpoch2.treeOid,
      })
      f.repo.settle({
        id: rAliveInEpoch.id,
        postCheckpointId: cpAlive32.id,
        postTreeOid: cpAlive32.treeOid,
        files: [file('src/alive-32.ts', 'a0', 'a1')],
      })
      const cutCreatedAt = new Date(Date.now() + 60_000).toISOString()
      const cpCardless33 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        sequence: 33,
        kind: 'turn_settled',
        commitOid: oid('epoch2-c33-cardless'),
        treeOid: oid('epoch2-t32'),
        headCommitOid: oid('epoch2-h31'),
        rootDevice: '7',
        rootInode: '8',
        createdAt: cutCreatedAt,
      })
      // Create 20 newer steps at seq 34..53 whose changeSet created_at is <= cutCreatedAt!
      let prevRunId = rAliveInEpoch.id
      for (let seq = 34; seq <= 53; seq += 1) {
        const rLater = nextRun(prevRunId, `Later step ${seq}`)
        prevRunId = rLater.id
        const cpLater = f.repo.recordCheckpoint({
          sessionId: f.sessionId,
          projectId: f.projectId,
          runId: rLater.id,
          sequence: seq,
          kind: 'turn_settled',
          commitOid: oid(`later-c-${seq}`),
          treeOid: oid(`later-t-${seq}`),
          headCommitOid: oid('epoch2-h31'),
          rootDevice: '7',
          rootInode: '8',
        })
        f.repo.begin({
          runId: rLater.id,
          sessionId: f.sessionId,
          projectId: f.projectId,
          agentId: 'codex',
          root: '/fixture',
          rootDevice: '7',
          rootInode: '8',
          preCheckpointId: cpAlive32.id,
          preTreeOid: cpAlive32.treeOid,
        })
        f.repo.settle({
          id: rLater.id,
          postCheckpointId: cpLater.id,
          postTreeOid: cpLater.treeOid,
          files: [file(`src/later-${seq}.ts`, 'l0', 'l1')],
        })
      }
      const candidatesAt33 = f.repo.listFileOriginStepCandidates(
        f.sessionId,
        16,
        cpCardless33.sequence,
        cpEpoch2.sequence,
      )
      expect(candidatesAt33.map((c) => [c.step.runId, c.step.postCheckpointState])).toEqual([
        [rAliveInEpoch.id, 'available'],
        [rPrunedInEpoch.id, 'pruned'],
      ])

      // Advisory 2 guard: same-millisecond subsequent step whose `pre` >= upToSequence (33) and `post` was pruned
      // MUST NOT masquerade as an earlier pruned stop-marker at upToSequence=33!
      const rSameMsAfter33 = nextRun(prevRunId, 'Same-ms post-pruned step after 33')
      const cpPrunedPost54 = f.repo.recordCheckpoint({
        sessionId: f.sessionId,
        projectId: f.projectId,
        runId: rSameMsAfter33.id,
        sequence: 54,
        kind: 'turn_settled',
        commitOid: oid('post-54-to-prune'),
        treeOid: oid('post-54-tree'),
        headCommitOid: oid('epoch2-h31'),
        rootDevice: '7',
        rootInode: '8',
      })
      f.repo.begin({
        runId: rSameMsAfter33.id,
        sessionId: f.sessionId,
        projectId: f.projectId,
        agentId: 'codex',
        root: '/fixture',
        rootDevice: '7',
        rootInode: '8',
        preCheckpointId: cpCardless33.id,
        preTreeOid: cpCardless33.treeOid,
      })
      f.repo.settle({
        id: rSameMsAfter33.id,
        postCheckpointId: cpPrunedPost54.id,
        postTreeOid: cpPrunedPost54.treeOid,
        files: [file('src/same-ms-54.ts', 's0', 's1')],
      })
      f.db.drizzle
        .update(workspaceChangeSets)
        .set({ createdAt: cutCreatedAt, finalizedAt: cutCreatedAt })
        .where(eq(workspaceChangeSets.id, rSameMsAfter33.id))
        .run()
      f.repo.deleteCheckpoints([cpPrunedPost54.id])
      const candidatesAt33AfterPrune = f.repo.listFileOriginStepCandidates(
        f.sessionId,
        16,
        cpCardless33.sequence,
        cpEpoch2.sequence,
      )
      expect(candidatesAt33AfterPrune.map((c) => c.step.runId)).toEqual([
        rAliveInEpoch.id,
        rPrunedInEpoch.id,
      ])

      // Finding 7 guard: Legacy pre-upgrade session without epoch journal events (`c1(H0,T0) -> c2(H0,T1)`)
      // followed by continuous same-tree commit `c3(H1,T1)` stabilizes `c1` before FIFO prunes `c2`!
      const legSessionId = randomUUID()
      f.db.sessionRepository.create(
        {
          id: legSessionId,
          projectId: f.projectId,
          title: 'Legacy FIFO Epoch Session',
          createdAt: new Date().toISOString(),
        },
        settings,
      )
      const legC1 = f.repo.recordCheckpoint({
        sessionId: legSessionId,
        projectId: f.projectId,
        sequence: 1,
        kind: 'task_baseline',
        commitOid: oid('leg-c1'),
        treeOid: oid('leg-t0'),
        headCommitOid: oid('leg-h0'),
        rootDevice: '7',
        rootInode: '8',
      })
      const legC2 = f.repo.recordCheckpoint({
        sessionId: legSessionId,
        projectId: f.projectId,
        sequence: 2,
        kind: 'turn_settled',
        commitOid: oid('leg-c2'),
        treeOid: oid('leg-t1'),
        headCommitOid: oid('leg-h0'),
        rootDevice: '7',
        rootInode: '8',
      })
      // Remove journal events to simulate pre-upgrade DB rows!
      f.db.drizzle
        .delete(agentEventJournal)
        .where(eq(agentEventJournal.sessionId, legSessionId))
        .run()
      // Post-upgrade continuous commit `c3(H1, T1)` (`anchorSessionEpoch: false`):
      f.repo.recordCheckpoint({
        sessionId: legSessionId,
        projectId: f.projectId,
        sequence: 3,
        kind: 'turn_settled',
        commitOid: oid('leg-c3'),
        treeOid: oid('leg-t1'),
        headCommitOid: oid('leg-h1'),
        anchorSessionEpoch: false,
        rootDevice: '7',
        rootInode: '8',
      })
      // Now FIFO evicts intermediate checkpoint `c2`: `c1` MUST remain the active epoch baseline!
      f.repo.deleteCheckpoints([legC2.id])
      expect(
        f.repo.resolveSessionEpochBaseline(legSessionId, { rootDevice: '7', rootInode: '8' }),
      ).toMatchObject({
        status: 'ok',
        checkpoint: { id: legC1.id },
      })
    } finally {
      f.db.close()
    }
  })
})
