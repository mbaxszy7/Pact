import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { DefaultSessionSettings } from '@pact/contracts'

import {
  activeUnresolvedReview,
  collaborationTaskSchema,
  conversationMessageSchema,
  deriveCollaborationDecision,
  WORKSPACE_STATE_SYNC_MAX_EVENTS,
  WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationTasks,
  conversationBodyInputs,
  conversationMessages,
  nativeAgentContexts,
  nativeRebuildOperations,
  sessionCheckpoints,
  workflowReviewFindings,
  workflowTurns,
} from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [
    defaultBuiltInAdvisorRole('claude'),
    {
      id: '00000000-0000-4000-8000-0000000000c1',
      slug: 'claude-writer',
      isBuiltin: false,
      displayName: 'Claude Writer',
      specialty: 'Implementation',
      capability: 'write',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
    },
  ],
}

const ownedDatabases: PactDatabase[] = []

afterEach(() => {
  for (const db of ownedDatabases.splice(0)) {
    db.close()
  }
})

function oid(seed: string): string {
  return createHash('sha1').update(seed).digest('hex')
}

async function createFixture() {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  ownedDatabases.push(db)
  const now = '2026-11-29T00:00:00.000Z'
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const userMsgId = randomUUID()
  const runId = randomUUID()
  const assistantMsgId = randomUUID()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Sync Fixture',
    directoryPath: '/sync-fixture',
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Sync Session', createdAt: now },
    settings,
  )
  db.drizzle
    .insert(conversationMessages)
    .values({
      id: userMsgId,
      sessionId,
      role: 'user',
      content: 'Update app.ts',
      state: 'complete',
      sequence: 0,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  db.drizzle
    .insert(agentRuns)
    .values({
      contextMode: 'incremental_handoff' as const,
      id: runId,
      sessionId,
      userMessageId: userMsgId,
      agentId: 'codex',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      nativeSessionId: 'native-codex-1',
      nativeTurnId: 'turn-codex-1',
      nativeOutcome: 'completed',
      nativeEffectsState: 'settled',
      dispatchPhase: 'ended',
      createdAt: now,
      updatedAt: now,
    })
    .run()
  db.drizzle
    .insert(conversationMessages)
    .values({
      id: assistantMsgId,
      sessionId,
      runId,
      role: 'assistant',
      agentId: 'codex',
      content: 'Updated app.ts',
      state: 'complete',
      sequence: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run()

  const baseline = db.workspaceChangesRepository.recordCheckpoint({
    sessionId,
    projectId,
    sequence: 1,
    kind: 'task_baseline',
    commitOid: oid('baseline-commit'),
    treeOid: oid('baseline-tree'),
    rootDevice: '1',
    rootInode: '2',
  })

  return {
    db,
    now,
    projectId,
    sessionId,
    userMsgId,
    runId,
    assistantMsgId,
    baseline,
  }
}

describe('Workspace State Sync (Layer 1 persistence, divider, and collaboration invalidation)', () => {
  it('records bounded workspace.checkpoint_restored and workspace.round_undone events, skips no-ops, and enforces independent per-Agent watermarks including sequence 0', async () => {
    const f = await createFixture()
    const repo = f.db.conversationRepository
    const ws = f.db.workspaceChangesRepository

    // 1. Sequence 0 checkpoint restore with > 32 applied files is bounded to 32 + truncatedFileCount.
    const fortyFiles = Array.from({ length: 40 }, (_, index) => ({
      path: `src/file-${String(index).padStart(2, '0')}.ts`,
      action: index % 2 === 0 ? ('modify' as const) : ('delete' as const),
    }))
    const op1 = ws.beginRestoreOp({
      projectId: f.projectId,
      sessionId: f.sessionId,
      kind: 'checkpoint_restore',
      root: '/sync-fixture',
      rootDevice: '1',
      rootInode: '2',
      protectiveCheckpointId: f.baseline.id,
      targetCheckpointId: f.baseline.id,
      targets: fortyFiles.map((file) => file.path),
    })
    ws.completeCheckpointRestoreOp({
      opId: op1.id,
      sessionId: f.sessionId,
      checkpointId: f.baseline.id,
      protectiveCheckpointId: f.baseline.id,
      appliedFileCount: 40,
      appliedFiles: fortyFiles,
      targetTreeOid: f.baseline.treeOid,
      liveTreeOidBefore: oid('live-before-1'),
    })

    // 2. No-op checkpoint restore (appliedFileCount = 0) is recorded for audit but skipped by sync queries.
    ws.completeCheckpointRestoreOp({
      sessionId: f.sessionId,
      checkpointId: f.baseline.id,
      protectiveCheckpointId: null,
      appliedFileCount: 0,
      appliedFiles: [],
      targetTreeOid: f.baseline.treeOid,
      liveTreeOidBefore: f.baseline.treeOid,
    })

    // 3. markFilesUndone writes workspace.round_undone ONLY when appliedPaths is non-empty.
    ws.begin({
      runId: f.runId,
      sessionId: f.sessionId,
      projectId: f.projectId,
      agentId: 'codex',
      root: '/sync-fixture',
      rootDevice: '1',
      rootInode: '2',
      preCheckpointId: f.baseline.id,
      preTreeOid: f.baseline.treeOid,
    })
    ws.settle({
      id: f.runId,
      postCheckpointId: f.baseline.id,
      postTreeOid: oid('post-tree-1'),
      files: [
        {
          path: 'src/a.ts',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: oid('before-a'),
          afterBlobOid: oid('after-a'),
          before: { hash: 'a'.repeat(64), bytes: 10, mode: 0o644 },
          after: { hash: 'b'.repeat(64), bytes: 12, mode: 0o644 },
          additions: 1,
          deletions: 0,
          undone: false,
          undoStrategy: 'three_way',
          reason: null,
          hidden: false,
        },
        {
          path: 'src/b.ts',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: oid('before-b'),
          afterBlobOid: oid('after-b'),
          before: { hash: 'c'.repeat(64), bytes: 10, mode: 0o644 },
          after: { hash: 'd'.repeat(64), bytes: 12, mode: 0o644 },
          additions: 1,
          deletions: 0,
          undone: false,
          undoStrategy: 'three_way',
          reason: null,
          hidden: false,
        },
      ],
    })

    // No-op undo (empty appliedPaths) produces no workspace.round_undone row.
    ws.markFilesUndone(f.runId, ['src/a.ts'], undefined, [])
    // Real undo produces bounded workspace.round_undone row.
    ws.markFilesUndone(f.runId, ['src/b.ts'], undefined, ['src/b.ts'])

    // Brand-new Agents (no native_agent_contexts row yet) see sequence=0 AND sequence=2 (skipping seq=1 no-op).
    const claudeUnseenBeforeStart = repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events
    expect(claudeUnseenBeforeStart).toHaveLength(2)
    expect(claudeUnseenBeforeStart[0]).toMatchObject({
      sequence: 0,
      kind: 'checkpoint_restored',
      checkpointId: f.baseline.id,
      appliedFileCount: 40,
      truncatedFileCount: 8,
    })
    const restoredEvent = claudeUnseenBeforeStart[0]
    expect(restoredEvent?.kind).toBe('checkpoint_restored')
    if (restoredEvent?.kind !== 'checkpoint_restored') {
      throw new Error('expected checkpoint_restored')
    }
    expect(restoredEvent.files).toHaveLength(WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT)
    expect(claudeUnseenBeforeStart[1]).toMatchObject({
      sequence: 2,
      kind: 'round_undone',
      changeSetId: f.runId,
      appliedFileCount: 1,
      files: [{ path: 'src/b.ts', action: 'undo' }],
    })

    // Advancing before native_agent_contexts exists returns false cleanly.
    expect(repo.advanceWorkspaceSyncWatermark(f.sessionId, 'claude', 1, 2)).toBe(false)

    const claudeWriterRoleId = f.db.sessionRepository
      .find(f.sessionId)!
      .settings.roles.find((role) => role.agentId === 'claude' && role.capability === 'write')!.id
    // Create native contexts for both claude and codex.
    f.db.drizzle
      .insert(nativeAgentContexts)
      .values([
        {
          sessionId: f.sessionId,
          roleId: claudeWriterRoleId,
          agentId: 'claude',
          nativeSessionId: 'native-claude-1',
          bindingGeneration: 1,
          continuationState: 'ready',
          state: 'active',
          updatedAt: f.now,
        },
        {
          sessionId: f.sessionId,
          roleId: 'lead',
          agentId: 'codex',
          nativeSessionId: 'native-codex-1',
          bindingGeneration: 1,
          continuationState: 'ready',
          state: 'active',
          updatedAt: f.now,
        },
      ])
      .run()

    // Stale bindingGeneration is strictly fenced.
    expect(repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 2).events).toEqual([])
    expect(repo.advanceWorkspaceSyncWatermark(f.sessionId, 'claude', 2, 2)).toBe(false)

    // Advance claude to sequence 0 first -> claude still sees sequence 2; codex still sees both 0 and 2.
    expect(repo.advanceWorkspaceSyncWatermark(f.sessionId, 'claude', 1, 0)).toBe(true)
    expect(
      repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events.map((e) => e.sequence),
    ).toEqual([2])
    expect(
      repo.unseenWorkspaceStateEvents(f.sessionId, 'codex', 1).events.map((e) => e.sequence),
    ).toEqual([0, 2])

    // Advance claude to sequence 2; monotonic max prevents regression to sequence 0.
    expect(repo.advanceWorkspaceSyncWatermark(f.sessionId, 'claude', 1, 2)).toBe(true)
    expect(repo.advanceWorkspaceSyncWatermark(f.sessionId, 'claude', 1, 0)).toBe(true)
    expect(repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events).toEqual([])
    // Codex remains independent and still sees both unseen events.
    expect(repo.unseenWorkspaceStateEvents(f.sessionId, 'codex', 1).events).toHaveLength(2)

    // session.started reconnect for the SAME nativeSessionId preserves claude's watermark (2).
    const claudeRunId = randomUUID()
    f.db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: claudeRunId,
        sessionId: f.sessionId,
        userMessageId: f.userMsgId,
        agentId: 'claude',
        roleId: claudeWriterRoleId,
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        bindingGeneration: 1,
        model: null,
        effort: null,
        createdAt: f.now,
        updatedAt: f.now,
      })
      .run()
    repo.applyEvent(f.sessionId, claudeRunId, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: 'native-claude-1',
    })
    expect(repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events).toEqual([])

    // Verify WORKSPACE_STATE_SYNC_MAX_EVENTS (4) cap returns the 4 newest in ascending order.
    for (let index = 0; index < 6; index += 1) {
      f.db.drizzle
        .insert(agentEventJournal)
        .values({
          sessionId: f.sessionId,
          sequence: 10 + index,
          runId: `checkpoint_restore:${f.baseline.id}`,
          eventType: 'workspace.checkpoint_restored',
          payload: JSON.stringify({
            checkpointId: f.baseline.id,
            appliedFileCount: 1,
            files: [{ path: `src/extra-${index}.ts`, action: 'modify' }],
          }),
          createdAt: f.now,
        })
        .run()
    }
    const { events: capped, hasMore } = repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1)
    expect(hasMore).toBe(true)
    expect(capped).toHaveLength(WORKSPACE_STATE_SYNC_MAX_EVENTS)
    expect(capped.map((event) => event.sequence)).toEqual([12, 13, 14, 15])
  })

  it('persists neutral system restore dividers with session-scoped protectiveCheckpointAvailable and invalidates accepted code_review collaboration state', async () => {
    const f = await createFixture()
    const repo = f.db.conversationRepository
    const ws = f.db.workspaceChangesRepository

    const protective = ws.recordCheckpoint({
      sessionId: f.sessionId,
      projectId: f.projectId,
      sequence: 2,
      kind: 'protective_restore',
      commitOid: oid('protective-commit'),
      treeOid: oid('protective-tree'),
    })

    // Seed an active collaboration task with code_review: accepted and status: complete.
    const taskId = randomUUID()
    const acceptedCodeTask = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId: f.sessionId,
      kind: 'plan',
      revision: 4,
      owner: 'codex',
      reviewer: 'claude',
      task: 'Implement feature',
      taskMessageId: f.userMsgId,
      stage: 'code_review',
      actor: 'claude',
      status: 'complete',
      automation: 'paused',
      runId: f.runId,
      inputSequence: 1,
      handledInputSequence: 1,
      planVersion: 1,
      discussionRounds: 1,
      reviewCycles: 1,
      repairAttempts: 0,
      review: {
        runId: f.runId,
        actor: 'claude',
        stage: 'code_review',
        verdict: 'accepted',
        inputSequence: 1,
        document: {
          id: randomUUID(),
          sha256: 'a'.repeat(64),
          bytes: 12,
          chars: 12,
        },
      },
    })
    f.db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId: f.sessionId,
        stateJson: JSON.stringify(acceptedCodeTask),
        active: true,
        inputSequence: 1,
        updatedAt: f.now,
      })
      .run()

    const forkedSessionId = randomUUID()
    const patch = repo.recordWorkspaceRestoreOutcome({
      sessionId: f.sessionId,
      targetCheckpointId: f.baseline.id,
      protectiveCheckpointId: protective.id,
      appliedFileCount: 3,
      forkedSessionId,
    })

    expect(patch).toBeDefined()
    expect(patch!.messages).toHaveLength(1)
    const dividerChange = patch!.messages[0]!
    const dividerMsg = dividerChange.message
    expect(dividerMsg.role).toBe('system')
    expect(dividerChange.mode).toBe('replace')
    expect(dividerChange.text).toBe('Restored 3 files & forked')
    expect(dividerMsg.workspaceRestore).toEqual({
      targetCheckpointId: f.baseline.id,
      protectiveCheckpointId: protective.id,
      protectiveCheckpointAvailable: true,
      appliedFileCount: 3,
      forkedSessionId,
    })

    // Patch emits the invalidated run (with bumped updatedAt), populates unreviewedCodeActor for re-review, and collaboration view reflects invalidation.
    expect(patch!.runs).toHaveLength(1)
    expect(patch!.runs[0]?.id).toBe(f.runId)
    const invalidatedCollab = repo.collaboration(f.sessionId)
    expect(invalidatedCollab).toMatchObject({
      id: taskId,
      status: 'waiting',
      openMode: true,
      unreviewedCodeActor: 'codex',
      revision: 5,
    })
    expect(invalidatedCollab?.review).toBeUndefined()
    expect(invalidatedCollab?.reviewControlCoverage).toBeUndefined()
    expect(invalidatedCollab?.notice).toMatch(/restored after the last accepted code review/i)
    // [HIGH-1]: deriveCollaborationDecision offers 'review_code' immediately after restore invalidation.
    expect(deriveCollaborationDecision(invalidatedCollab!).availableActions).toContain(
      'review_code',
    )
    const viewPage = repo.readPage({ scope: 'collaboration', sessionId: f.sessionId })
    expect(viewPage.scope === 'collaboration' && viewPage.view.accepted).toBe(false)

    // [LOW-1]: Real Renderer paginated readPage({ scope: 'messages' }) returns the system divider with live protectiveCheckpointAvailable.
    const msgPage = repo.readPage({ scope: 'messages', sessionId: f.sessionId })
    expect(msgPage).toMatchObject({
      scope: 'messages',
      messages: expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            id: dividerMsg.id,
            role: 'system',
            workspaceRestore: expect.objectContaining({ protectiveCheckpointAvailable: true }),
          }),
        }),
      ]),
    })

    // [LOW-2]: conversationMessageSchema rejects non-system messages carrying workspaceRestore metadata.
    expect(
      conversationMessageSchema.safeParse({
        id: randomUUID(),
        sessionId: f.sessionId,
        role: 'assistant',
        agentId: 'codex',
        content: 'Not a system divider',
        workspaceRestore: {
          targetCheckpointId: f.baseline.id,
          protectiveCheckpointId: null,
          appliedFileCount: 1,
        },
        contentRevision: 0,
        state: 'complete',
        sequence: 99,
        createdAt: f.now,
        updatedAt: f.now,
      }).success,
    ).toBe(false)

    // Snapshot read shows protectiveCheckpointAvailable: true while safety snapshot exists.
    const liveRead = repo.read(f.sessionId)
    const liveDivider = liveRead.messages.find((message) => message.id === dividerMsg.id)
    expect(liveDivider?.workspaceRestore?.protectiveCheckpointAvailable).toBe(true)

    // Deleting/pruning the protective checkpoint flips protectiveCheckpointAvailable to false live.
    f.db.drizzle.delete(sessionCheckpoints).where(eq(sessionCheckpoints.id, protective.id)).run()
    const prunedRead = repo.read(f.sessionId)
    const prunedDivider = prunedRead.messages.find((message) => message.id === dividerMsg.id)
    expect(prunedDivider?.workspaceRestore?.protectiveCheckpointAvailable).toBe(false)

    // A plan_review: accepted collaboration task must NOT be invalidated by workspace file restores.
    const planTask = repo.collaboration(f.sessionId)!
    planTask.stage = 'plan_review'
    planTask.review = {
      runId: f.runId,
      actor: 'claude',
      stage: 'plan_review',
      verdict: 'accepted',
      inputSequence: 1,
      document: {
        id: randomUUID(),
        sha256: 'b'.repeat(64),
        bytes: 14,
        chars: 14,
      },
    }
    f.db.drizzle
      .update(collaborationTasks)
      .set({ stateJson: JSON.stringify(planTask) })
      .where(eq(collaborationTasks.id, taskId))
      .run()

    const secondPatch = repo.recordWorkspaceRestoreOutcome({
      sessionId: f.sessionId,
      targetCheckpointId: f.baseline.id,
      protectiveCheckpointId: null,
      appliedFileCount: 1,
    })
    expect(secondPatch?.messages[0]?.text).toBe('Restored 1 file')
    expect(secondPatch?.runs).toEqual([])
    expect(repo.collaboration(f.sessionId)?.review).toMatchObject({
      stage: 'plan_review',
      verdict: 'accepted',
    })
  })

  it('[HIGH-3 & MED-1] filters appliedFileCount=0 in SQL using the partial index and prevents stale restore replay across native rebuild and brand-new handoff Agents', async () => {
    const f = await createFixture()
    const repo = f.db.conversationRepository
    const ws = f.db.workspaceChangesRepository

    // 1. Real restore at sequence 0, followed by 20 no-op restores (appliedFileCount = 0).
    const op = ws.beginRestoreOp({
      projectId: f.projectId,
      sessionId: f.sessionId,
      kind: 'checkpoint_restore',
      root: '/sync-fixture',
      rootDevice: '1',
      rootInode: '2',
      protectiveCheckpointId: f.baseline.id,
      targetCheckpointId: f.baseline.id,
      targets: ['src/real.ts'],
    })
    ws.completeCheckpointRestoreOp({
      opId: op.id,
      sessionId: f.sessionId,
      checkpointId: f.baseline.id,
      protectiveCheckpointId: f.baseline.id,
      appliedFileCount: 3,
      appliedFiles: [{ path: 'src/real.ts', action: 'modify' }],
      targetTreeOid: f.baseline.treeOid,
      liveTreeOidBefore: oid('live-before-noops'),
    })
    for (let idx = 0; idx < 20; idx += 1) {
      ws.completeCheckpointRestoreOp({
        sessionId: f.sessionId,
        checkpointId: f.baseline.id,
        protectiveCheckpointId: null,
        appliedFileCount: 0,
        appliedFiles: [],
        targetTreeOid: f.baseline.treeOid,
        liveTreeOidBefore: f.baseline.treeOid,
      })
    }

    // [HIGH-3]: SQL filters appliedFileCount > 0 before LIMIT, so seq=0 is NEVER pushed out by 20 no-ops.
    const unseenAfterNoops = repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events
    expect(unseenAfterNoops).toHaveLength(1)
    expect(unseenAfterNoops[0]).toMatchObject({
      sequence: 0,
      appliedFileCount: 3,
      files: [{ path: 'src/real.ts', action: 'modify' }],
    })

    // Confirm EXPLAIN QUERY PLAN still hits the partial index with json_extract predicate.
    const plan = f.db.drizzle.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT sequence, event_type, payload, created_at FROM agent_event_journal WHERE session_id = '${f.sessionId}' AND event_type IN ('workspace.checkpoint_restored', 'workspace.round_undone') AND sequence > -1 AND CAST(json_extract(payload, '$.appliedFileCount') AS INTEGER) > 0 ORDER BY sequence DESC LIMIT 8`,
    )
    expect(plan.map((row) => row.detail).join('\n')).toContain(
      'agent_event_journal_workspace_sync_idx',
    )

    // 2. Subsequent Round 2 run completes (journal seq=25), superseding the earlier seq=0 restore.
    const round2MsgId = randomUUID()
    const round2RunId = randomUUID()
    f.db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: round2RunId,
        sessionId: f.sessionId,
        userMessageId: f.userMsgId,
        agentId: 'codex',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt: f.now,
        updatedAt: f.now,
      })
      .run()
    f.db.drizzle
      .insert(conversationMessages)
      .values({
        id: round2MsgId,
        sessionId: f.sessionId,
        runId: round2RunId,
        role: 'assistant',
        agentId: 'codex',
        content: 'Rebuilt app.ts after restore',
        state: 'complete',
        sequence: 2,
        createdAt: f.now,
        updatedAt: f.now,
      })
      .run()
    f.db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId: f.sessionId,
        sequence: 25,
        runId: round2RunId,
        eventType: 'turn.completed',
        payload: '{}',
        createdAt: f.now,
      })
      .run()

    // [MED-1 Part B]: A fresh reader with the explicit Round 2 journal baseline does NOT get stale seq=0 restore.
    expect(
      repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1, {
        afterJournalSeq: 25,
      }).events,
    ).toEqual([])

    // [MED-1 Part A]: Native context rebuild covering through sequence 2 initializes workspaceSyncJournalSeq=25.
    const claudeWriterRoleId = f.db.sessionRepository
      .find(f.sessionId)!
      .settings.roles.find((role) => role.agentId === 'claude' && role.capability === 'write')!.id
    const rebuildId = randomUUID()
    f.db.drizzle
      .insert(nativeRebuildOperations)
      .values({
        id: rebuildId,
        sessionId: f.sessionId,
        roleId: claudeWriterRoleId,
        agentId: 'claude',
        oldGeneration: 1,
        oldNativeSessionId: null,
        provisionalNativeSessionId: 'rebuilt-claude-2',
        stage: 'seeding',
        abandon: false,
        messageCount: 3,
        throughSequence: 2,
        sourceHash: 'a'.repeat(64),
        sourceChunksJson: '[]',
        createdAt: f.now,
        updatedAt: f.now,
      })
      .run()
    repo.completeNativeRebuild(rebuildId, 'rebuilt-claude-2', randomUUID())
    expect(repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 2).events).toEqual([])

    // A NEW restore AFTER Round 2 and Rebuild IS visible to both the rebuilt Agent and brand-new handoff Agents.
    const nextRestoreSeq = (repo.latestJournalSequence(f.sessionId) ?? 25) + 1
    f.db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId: f.sessionId,
        sequence: nextRestoreSeq,
        runId: `checkpoint_restore:${f.baseline.id}`,
        eventType: 'workspace.checkpoint_restored',
        payload: JSON.stringify({
          checkpointId: f.baseline.id,
          appliedFileCount: 1,
          files: [{ path: 'src/newer.ts', action: 'modify' }],
        }),
        createdAt: f.now,
      })
      .run()
    expect(
      repo.unseenWorkspaceStateEvents(f.sessionId, 'claude', 2).events.map((e) => e.sequence),
    ).toEqual([nextRestoreSeq])
    expect(
      repo
        .unseenWorkspaceStateEvents(f.sessionId, 'agy', 1, {
          afterJournalSeq: 25,
        })
        .events.map((e) => e.sequence),
    ).toEqual([nextRestoreSeq])
  })

  it('[HIGH-1] invalidates accepted code_review on single-round Undo and preserves unreviewedCodeActor across subsequent Undo recomputation', async () => {
    const f = await createFixture()
    const repo = f.db.conversationRepository
    const ws = f.db.workspaceChangesRepository

    const taskId = randomUUID()
    const reviewRunId = randomUUID()
    f.db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: reviewRunId,
        sessionId: f.sessionId,
        userMessageId: f.userMsgId,
        agentId: 'claude',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        collaborationTaskId: taskId,
        collaborationKind: 'plan',
        collaborationStage: 'code_review',
        model: null,
        effort: null,
        createdAt: f.now,
        updatedAt: f.now,
      })
      .run()
    f.db.drizzle
      .update(agentRuns)
      .set({
        collaborationTaskId: taskId,
        collaborationKind: 'plan',
        collaborationStage: 'implement',
      })
      .where(eq(agentRuns.id, f.runId))
      .run()

    const acceptedTask = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId: f.sessionId,
      kind: 'plan',
      revision: 3,
      owner: 'codex',
      reviewer: 'claude',
      task: 'Build feature',
      taskMessageId: f.userMsgId,
      stage: 'code_review',
      actor: 'claude',
      status: 'complete',
      automation: 'paused',
      runId: reviewRunId,
      inputSequence: 1,
      handledInputSequence: 1,
      planVersion: 1,
      discussionRounds: 1,
      reviewCycles: 1,
      repairAttempts: 0,
      review: {
        runId: reviewRunId,
        actor: 'claude',
        stage: 'code_review',
        verdict: 'accepted',
        inputSequence: 1,
        document: { id: randomUUID(), sha256: 'c'.repeat(64), bytes: 10, chars: 10 },
      },
    })
    f.db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId: f.sessionId,
        stateJson: JSON.stringify(acceptedTask),
        active: true,
        inputSequence: 1,
        updatedAt: f.now,
      })
      .run()
    const reportBodyId = randomUUID()
    f.db.drizzle
      .insert(conversationBodyInputs)
      .values({
        id: reportBodyId,
        sessionId: f.sessionId,
        sourceRunId: reviewRunId,
        clientMessageId: reportBodyId,
        ownerKey: `test:${reportBodyId}`,
        purpose: 'collaboration',
        bytes: 10,
        chars: 10,
        parts: 1,
        sealed: true,
        hash: 'c'.repeat(64),
        createdAt: f.now,
        updatedAt: f.now,
      })
      .run()
    f.db.drizzle
      .insert(workflowTurns)
      .values({
        runId: reviewRunId,
        taskId,
        stage: 'code_review',
        actor: 'claude',
        inputSequence: 1,
        taskRevision: 3,
        verdict: 'accepted',
        reportBodyId,
        authorizationJson: '{}',
        stateJson: JSON.stringify(acceptedTask),
        applied: true,
        createdAt: f.now,
      })
      .run()
    f.db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId: f.sessionId,
        sequence: 0,
        runId: reviewRunId,
        eventType: 'turn.completed',
        payload: '{}',
        createdAt: f.now,
      })
      .run()

    // Single-round Undo on f.runId mutates disk (writes workspace.round_undone at seq=1) -> recordWorkspaceChanges invalidates accepted code_review!
    ws.begin({
      runId: f.runId,
      sessionId: f.sessionId,
      projectId: f.projectId,
      agentId: 'codex',
      root: '/sync-fixture',
      rootDevice: '1',
      rootInode: '2',
      preCheckpointId: f.baseline.id,
      preTreeOid: f.baseline.treeOid,
    })
    ws.settle({
      id: f.runId,
      postCheckpointId: f.baseline.id,
      postTreeOid: oid('post-undo-tree'),
      files: [
        {
          path: 'src/a.ts',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: oid('u-before'),
          afterBlobOid: oid('u-after'),
          before: { hash: 'a'.repeat(64), bytes: 10, mode: 0o644 },
          after: { hash: 'b'.repeat(64), bytes: 12, mode: 0o644 },
          additions: 1,
          deletions: 0,
          undone: false,
          undoStrategy: 'three_way',
          reason: null,
          hidden: false,
        },
      ],
    })
    const undoneSummary = ws.markFilesUndone(f.runId, 'all', undefined, ['src/a.ts'])
    const patch = repo.recordWorkspaceChanges(undoneSummary)

    // Patch carries both the undone run AND the invalidated review run.
    expect(patch.runs.map((r) => r.id)).toContain(f.runId)
    expect(patch.runs.map((r) => r.id)).toContain(reviewRunId)
    const afterUndoTask = repo.collaboration(f.sessionId)!
    expect(afterUndoTask.review).toBeUndefined()
    expect(afterUndoTask.status).toBe('waiting')
    expect(afterUndoTask.openMode).toBe(true)
    expect(afterUndoTask.unreviewedCodeActor).toBe('codex')
    expect(deriveCollaborationDecision(afterUndoTask).availableActions).toContain('review_code')
  })

  it('invalidates changes_requested code_review on both single-round undo and checkpoint restore even with trailing non-settlement journal events, restoring review_code and avoiding false complete', async () => {
    const setupChangesRequestedReview = async () => {
      const f = await createFixture()
      const repo = f.db.conversationRepository
      const ws = f.db.workspaceChangesRepository
      const taskId = randomUUID()
      const reviewRunId = randomUUID()

      f.db.drizzle
        .insert(agentRuns)
        .values({
          contextMode: 'incremental_handoff' as const,
          id: reviewRunId,
          sessionId: f.sessionId,
          userMessageId: f.userMsgId,
          agentId: 'claude',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: null,
          effort: null,
          nativeSessionId: 'native-claude-review-b3',
          nativeTurnId: 'turn-claude-review-b3',
          nativeOutcome: 'completed',
          nativeEffectsState: 'settled',
          dispatchPhase: 'ended',
          collaborationTaskId: taskId,
          collaborationKind: 'review',
          collaborationStage: 'code_review',
          createdAt: f.now,
          updatedAt: f.now,
        })
        .run()
      f.db.drizzle
        .update(agentRuns)
        .set({
          collaborationTaskId: taskId,
          collaborationKind: 'review',
          collaborationStage: 'implement',
        })
        .where(eq(agentRuns.id, f.runId))
        .run()

      const changesRequestedTask = collaborationTaskSchema.parse({
        protocol: 'native-workflow-v1',
        id: taskId,
        sessionId: f.sessionId,
        kind: 'review',
        revision: 3,
        owner: 'codex',
        reviewer: 'claude',
        openMode: true,
        task: 'Review recent edits',
        taskMessageId: f.userMsgId,
        stage: 'code_review',
        actor: 'claude',
        status: 'waiting',
        automation: 'paused',
        runId: reviewRunId,
        lastCodeActor: 'codex',
        inputSequence: 1,
        handledInputSequence: 1,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 1,
        repairAttempts: 0,
        review: {
          runId: reviewRunId,
          actor: 'claude',
          stage: 'code_review',
          verdict: 'changes_requested',
          inputSequence: 1,
          document: { id: randomUUID(), sha256: 'c'.repeat(64), bytes: 10, chars: 10 },
        },
      })
      f.db.drizzle
        .insert(collaborationTasks)
        .values({
          id: taskId,
          sessionId: f.sessionId,
          stateJson: JSON.stringify(changesRequestedTask),
          active: true,
          inputSequence: 1,
          updatedAt: f.now,
        })
        .run()
      const reportBodyId = randomUUID()
      f.db.drizzle
        .insert(conversationBodyInputs)
        .values({
          id: reportBodyId,
          sessionId: f.sessionId,
          sourceRunId: reviewRunId,
          clientMessageId: reportBodyId,
          ownerKey: `test:${reportBodyId}`,
          purpose: 'collaboration',
          bytes: 10,
          chars: 10,
          parts: 1,
          sealed: true,
          hash: 'c'.repeat(64),
          createdAt: f.now,
          updatedAt: f.now,
        })
        .run()
      f.db.drizzle
        .insert(workflowTurns)
        .values({
          runId: reviewRunId,
          taskId,
          stage: 'code_review',
          actor: 'claude',
          inputSequence: 1,
          taskRevision: 3,
          verdict: 'changes_requested',
          reportBodyId,
          authorizationJson: '{}',
          stateJson: JSON.stringify(changesRequestedTask),
          applied: true,
          createdAt: f.now,
        })
        .run()
      f.db.drizzle
        .insert(workflowReviewFindings)
        .values({
          runId: reviewRunId,
          findingsJson: JSON.stringify([
            {
              id: 'f1',
              severity: 'high',
              blocking: true,
              title: 'Missing bounds check',
              body: 'Check array bounds.',
              recommendation: 'Guard index.',
              locationStatus: 'unverified',
              location: { file: 'src/a.ts', startLine: 1, endLine: 3 },
            },
          ]),
          totalCount: 1,
          blockingCount: 1,
          truncated: false,
          droppedCount: 0,
          settledJournalSeq: 0,
          createdAt: f.now,
        })
        .run()
      f.db.drizzle
        .insert(agentEventJournal)
        .values({
          sessionId: f.sessionId,
          sequence: 0,
          runId: reviewRunId,
          eventType: 'turn.completed',
          payload: '{}',
          createdAt: f.now,
        })
        .run()
      return { f, repo, ws, reviewRunId }
    }

    // 1. Single-round Undo with a late non-settlement event appended AFTER workspace.round_undone under reviewRunId.
    const undoFx = await setupChangesRequestedReview()
    undoFx.ws.begin({
      runId: undoFx.f.runId,
      sessionId: undoFx.f.sessionId,
      projectId: undoFx.f.projectId,
      agentId: 'codex',
      root: '/sync-fixture',
      rootDevice: '1',
      rootInode: '2',
      preCheckpointId: undoFx.f.baseline.id,
      preTreeOid: undoFx.f.baseline.treeOid,
    })
    undoFx.ws.settle({
      id: undoFx.f.runId,
      postCheckpointId: undoFx.f.baseline.id,
      postTreeOid: oid('post-undo-b3'),
      files: [
        {
          path: 'src/a.ts',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: oid('b3-u-before'),
          afterBlobOid: oid('b3-u-after'),
          before: { hash: 'a'.repeat(64), bytes: 10, mode: 0o644 },
          after: { hash: 'b'.repeat(64), bytes: 12, mode: 0o644 },
          additions: 1,
          deletions: 0,
          undone: false,
          undoStrategy: 'three_way',
          reason: null,
          hidden: false,
        },
      ],
    })
    const undoneSummary = undoFx.ws.markFilesUndone(undoFx.f.runId, 'all', undefined, ['src/a.ts'])
    // Append a late non-settlement event under reviewRunId at sequence > workspace.round_undone (regression guard for R2-F1).
    undoFx.f.db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId: undoFx.f.sessionId,
        sequence: 99,
        runId: undoFx.reviewRunId,
        eventType: 'workspace.recording_unavailable',
        payload: JSON.stringify({ reason: 'late note' }),
        createdAt: undoFx.f.now,
      })
      .run()
    const undoPatch = undoFx.repo.recordWorkspaceChanges(undoneSummary)
    expect(undoPatch.runs.map((r) => r.id)).toContain(undoFx.reviewRunId)
    expect(undoPatch.collaborationNotification?.state).not.toBe('complete')

    const afterUndo = undoFx.repo.collaboration(undoFx.f.sessionId)!
    expect(afterUndo.review?.supersededByRestore).toBe(true)
    expect(activeUnresolvedReview(afterUndo)).toBeUndefined()
    expect(afterUndo.status).toBe('waiting')
    expect(afterUndo.openMode).toBe(true)
    expect(afterUndo.unreviewedCodeActor).toBe('codex')
    expect(afterUndo.notice).toMatch(/undone/i)
    const undoDecision = deriveCollaborationDecision(afterUndo)
    expect(undoDecision.availableActions).toContain('review_code')
    expect(undoDecision.availableActions).not.toContain('fix')

    const undoPage = undoFx.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: undoFx.f.sessionId,
      runId: undoFx.reviewRunId,
    })
    if (undoPage.scope !== 'collaboration-findings') throw new Error('expected findings page')
    expect(undoPage.currency).toBe('superseded_by_restore')

    // 2. Checkpoint Restore over changes_requested code_review produces the exact same symmetric recovery.
    const restoreFx = await setupChangesRequestedReview()
    const restoreOp = restoreFx.ws.beginRestoreOp({
      projectId: restoreFx.f.projectId,
      sessionId: restoreFx.f.sessionId,
      kind: 'checkpoint_restore',
      root: '/sync-fixture',
      rootDevice: '1',
      rootInode: '2',
      protectiveCheckpointId: restoreFx.f.baseline.id,
      targetCheckpointId: restoreFx.f.baseline.id,
      targets: ['src/a.ts'],
    })
    restoreFx.ws.completeCheckpointRestoreOp({
      opId: restoreOp.id,
      sessionId: restoreFx.f.sessionId,
      checkpointId: restoreFx.f.baseline.id,
      protectiveCheckpointId: restoreFx.f.baseline.id,
      appliedFileCount: 1,
      appliedFiles: [{ path: 'src/a.ts', action: 'modify' }],
      targetTreeOid: restoreFx.f.baseline.treeOid,
      liveTreeOidBefore: oid('b3-live-before'),
    })
    const restorePatch = restoreFx.repo.recordWorkspaceRestoreOutcome({
      sessionId: restoreFx.f.sessionId,
      targetCheckpointId: restoreFx.f.baseline.id,
      protectiveCheckpointId: restoreFx.f.baseline.id,
      appliedFileCount: 1,
    })
    expect(restorePatch).toBeDefined()
    expect(restorePatch!.runs.map((r) => r.id)).toContain(restoreFx.reviewRunId)
    expect(restorePatch!.collaborationNotification?.state).not.toBe('complete')

    const afterRestore = restoreFx.repo.collaboration(restoreFx.f.sessionId)!
    expect(afterRestore.review?.supersededByRestore).toBe(true)
    expect(activeUnresolvedReview(afterRestore)).toBeUndefined()
    expect(afterRestore.status).toBe('waiting')
    expect(afterRestore.openMode).toBe(true)
    expect(afterRestore.unreviewedCodeActor).toBe('codex')
    expect(afterRestore.notice).toMatch(/restored/i)
    const restoreDecision = deriveCollaborationDecision(afterRestore)
    expect(restoreDecision.availableActions).toContain('review_code')
    expect(restoreDecision.availableActions).not.toContain('fix')

    const restorePage = restoreFx.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: restoreFx.f.sessionId,
      runId: restoreFx.reviewRunId,
    })
    if (restorePage.scope !== 'collaboration-findings') throw new Error('expected findings page')
    expect(restorePage.currency).toBe('superseded_by_restore')
  })

  it('0155 migration enforces session_fork_operations CHECK constraints and hits agent_event_journal_worktree_fork_sync_idx past sequence 4 (R15)', async () => {
    const f = await createFixture()
    const repo = f.db.conversationRepository
    const ts = '2026-12-28T00:00:00.000Z'

    // 1. Insert 12 ordinary journal rows, then a checkpoint_worktree_forked event at sequence=12 (> old seq<=4 cap).
    const forkCpId = randomUUID()
    for (let seq = 0; seq < 12; seq += 1) {
      f.db.drizzle
        .insert(agentEventJournal)
        .values({
          sessionId: f.sessionId,
          sequence: seq,
          runId: randomUUID(),
          eventType: 'run.started',
          payload: '{}',
          createdAt: ts,
        })
        .run()
    }
    f.db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId: f.sessionId,
        sequence: 12,
        runId: randomUUID(),
        eventType: 'workspace.checkpoint_worktree_forked',
        payload: JSON.stringify({
          checkpointId: forkCpId,
          sourceWorkspaceRoot: '/main/repo',
          targetWorkspaceRoot: '/worktrees/fork-12',
          branchName: 'pact/fork-12',
          workspaceGeneration: 0,
        }),
        createdAt: ts,
      })
      .run()

    // EXPLAIN QUERY PLAN matches the exact production unseenWorkspaceStateEvents query (including correlated generation predicate).
    const plan = f.db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          SELECT sequence, event_type, payload, created_at
          FROM agent_event_journal
          WHERE session_id = ${f.sessionId}
            AND event_type = 'workspace.checkpoint_worktree_forked'
            AND sequence > 5
            AND coalesce(json_extract(payload, '$.workspaceGeneration'), 0) =
              (SELECT workspace_generation FROM sessions WHERE id = ${f.sessionId})
          ORDER BY sequence DESC
          LIMIT 1`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(plan).toContain('agent_event_journal_worktree_fork_sync_idx')

    // Drizzle 0000 baseline snapshot must keep unqualified column names in checkConstraints so future SQLite table rebuilds succeed.
    const snapshotJson = await import('node:fs/promises').then((fs) =>
      fs.readFile(resolve(migrationsFolder, 'meta/0000_snapshot.json'), 'utf8'),
    )
    const snapshot: unknown = JSON.parse(snapshotJson)
    const tables: unknown =
      snapshot && typeof snapshot === 'object' ? Reflect.get(snapshot, 'tables') : undefined
    const forkTable: unknown =
      tables && typeof tables === 'object'
        ? Reflect.get(tables, 'session_fork_operations')
        : undefined
    const constraints: unknown =
      forkTable && typeof forkTable === 'object'
        ? Reflect.get(forkTable, 'checkConstraints')
        : undefined
    const checkConstraint: unknown =
      constraints && typeof constraints === 'object'
        ? Reflect.get(constraints, 'session_forks_workspace_check')
        : undefined
    const checkValue: unknown =
      checkConstraint && typeof checkConstraint === 'object'
        ? Reflect.get(checkConstraint, 'value')
        : undefined
    expect(typeof checkValue === 'string' && checkValue.length > 0).toBe(true)
    expect(String(checkValue)).not.toContain('"session_fork_operations".')

    // unseenWorkspaceStateEvents delivers the sequence=12 discriminated transition event with zero appliedFileCount/files.
    const unseen = repo.unseenWorkspaceStateEvents(f.sessionId, 'codex', 1)
    expect(unseen.events).toHaveLength(1)
    expect(unseen.events[0]).toEqual({
      sequence: 12,
      kind: 'checkpoint_worktree_forked',
      createdAt: ts,
      checkpointId: forkCpId,
      sourceWorkspaceRoot: '/main/repo',
      targetWorkspaceRoot: '/worktrees/fork-12',
      branchName: 'pact/fork-12',
    })

    // 2. SQLite CHECK constraint on session_fork_operations rejects invalid main/worktree column combinations.
    const expectCheckFailure = (query: ReturnType<typeof sql>) => {
      let caught: unknown
      try {
        f.db.drizzle.run(query)
      } catch (error) {
        caught = error
      }
      const message =
        caught instanceof Error
          ? `${caught.message} ${caught.cause instanceof Error ? caught.cause.message : ''}`
          : String(caught)
      expect(message).toMatch(/CHECK constraint failed/u)
    }
    expectCheckFailure(
      sql`INSERT INTO session_fork_operations (
        id, session_id, source_session_id, source_message_id, source_sequence,
        source_revision, settings_revision, full_consent_json, revision, ready, created_at,
        workspace_mode, source_workspace_root, target_workspace_root, workspace_generation, checkpoint_id
      ) VALUES (
        ${randomUUID()}, ${f.sessionId}, ${randomUUID()}, ${randomUUID()}, 1,
        'rev', 1, '[]', 1, 0, ${ts},
        'worktree', NULL, NULL, 1, NULL
      )`,
    )

    expectCheckFailure(
      sql`INSERT INTO session_fork_operations (
        id, session_id, source_session_id, source_message_id, source_sequence,
        source_revision, settings_revision, full_consent_json, revision, ready, created_at,
        workspace_mode, source_workspace_root, target_workspace_root, workspace_generation, checkpoint_id
      ) VALUES (
        ${randomUUID()}, ${f.sessionId}, ${randomUUID()}, ${randomUUID()}, 1,
        'rev', 1, '[]', 1, 0, ${ts},
        'main', '/main/repo', '/wt/fork', 0, ${forkCpId}
      )`,
    )
  })
})
