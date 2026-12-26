import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  commentAnchorSchema,
  defaultBuiltInAdvisorRole,
  type AgentNativeForkBoundary,
  type AgentNativeForkWitness,
  type DefaultSessionSettings,
  type WorkspaceArchivePreview,
} from '@pact/contracts'

import { updateSessionNativeMetadata } from './native-presence-metadata.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  anchoredComments,
  collaborationActionReceipts,
  collaborationInputs,
  collaborationTasks,
  collaborationTurns,
  conversationBodyInputs,
  conversationCutoffRevisions,
  conversationCutoffs,
  conversationImageAssets,
  conversationInputBatches,
  conversationInputBatchMembers,
  conversationMessageImages,
  conversationMessages,
  conversationOutputSnapshots,
  conversationQueueOperations,
  nativeForkCandidateReceipts,
  nativeForkIntents,
  nativePresenceMetadata,
  projects,
  searchDocuments,
  sessionCheckpoints,
  sessionControlActions,
  sessionForkOperations,
  sessionGroupMembers,
  sessionGroups,
  sessions,
  sessionWorktrees,
  workflowReviewFindings,
  workflowTurns,
  workspaceArchiveOperations,
  workspaceChangeSets,
  workspaceFileChanges,
  workspaceRestoreOps,
} from './schema/index.js'
import {
  syncCommentSearchDocTx,
  syncMessageSearchDocTx,
  syncWorktreeSearchDocTx,
} from './search-index-mutations.js'
import { WorkspaceArchiveConflictError } from './workspace-archive-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const createdAt = '2026-12-08T12:00:00.000Z'
const settings: DefaultSessionSettings = {
  lead: { agentId: 'claude', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('codex')],
}
const openDatabases: PactDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()?.close()
  }
})

async function createFixture() {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  openDatabases.push(db)
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Delete Test Project',
    directoryPath: '/tmp/pact-delete-test',
    kind: 'git',
    createdAt,
  })
  return { db, projectId }
}

function claimStoppingOperation(db: PactDatabase, projectId: string, sessionId: string): string {
  const operationId = randomUUID()
  const preview: WorkspaceArchivePreview = {
    operationId,
    scope: { kind: 'session', sessionId },
    title: 'Target Session',
    projectId,
    tasks: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  }
  db.conversationRepository.archives.prepare(preview, 'owner-1')
  db.conversationRepository.archives.claim(operationId, 'owner-1', [], [], () => undefined)
  return operationId
}

describe('SessionRepository.deletePermanently (Module D)', () => {
  it('atomically deletes a session populated across every RESTRICT/NO ACTION/CHECK table, active + archived side chats, decrements attention counters, dissolves empty groups, and preserves FTS5 integrity', async () => {
    const { db, projectId } = await createFixture()
    const raw = db.drizzle

    const groupId = randomUUID()
    const groupMutation = db.sessionRepository.createSessionGroup({
      projectId,
      groupId,
      name: 'Release Group',
      color: 'blue',
      expectedRevision: 0,
    })

    const sessionId = randomUUID()
    const created = db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Heavily Populated Session', createdAt },
      settings,
      groupId,
      groupMutation.revision,
    )

    // Seed active + archived side chats
    const activeSideChatId = randomUUID()
    const archivedSideChatId = randomUUID()
    const cutoffIdA = randomUUID()
    const cutoffIdB = randomUUID()
    raw
      .insert(conversationCutoffs)
      .values([
        {
          id: cutoffIdA,
          sourceSessionId: sessionId,
          ownerKind: 'side_chat',
          ownerOperationId: randomUUID(),
          maxMessageSequence: 0,
          sessionMutationSeq: 1,
          createdAt,
        },
        {
          id: cutoffIdB,
          sourceSessionId: sessionId,
          ownerKind: 'side_chat',
          ownerOperationId: randomUUID(),
          maxMessageSequence: 0,
          sessionMutationSeq: 2,
          createdAt,
        },
      ])
      .run()
    raw
      .insert(sessions)
      .values([
        {
          id: activeSideChatId,
          projectId,
          title: 'Active Side Chat',
          titleSource: 'user',
          status: 'idle',
          settingsRevision: 1,
          parentSessionId: sessionId,
          sideChatOrigin: 'btw',
          anchorCutoffId: cutoffIdA,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: archivedSideChatId,
          projectId,
          title: 'Archived Side Chat',
          titleSource: 'user',
          status: 'archived',
          settingsRevision: 1,
          parentSessionId: sessionId,
          sideChatOrigin: 'btw',
          anchorCutoffId: cutoffIdB,
          createdAt,
          updatedAt: createdAt,
          archivedAt: createdAt,
        },
      ])
      .run()
    expect(db.sessionRepository.countAllChildSideChats(sessionId)).toBe(2)

    // Mark needs_attention on root + active side chat (archived side chat stays non-visible)
    updateSessionNativeMetadata(raw, sessionId, true)
    updateSessionNativeMetadata(raw, activeSideChatId, true)
    updateSessionNativeMetadata(raw, archivedSideChatId, true)
    expect(
      raw
        .select({ count: projects.needsAttentionCount })
        .from(projects)
        .where(eq(projects.id, projectId))
        .get()?.count,
    ).toBe(2)
    expect(
      raw
        .select({ total: nativePresenceMetadata.attentionTotal })
        .from(nativePresenceMetadata)
        .where(eq(nativePresenceMetadata.id, 1))
        .get()?.total,
    ).toBe(2)

    // Messages, runs, body inputs
    const userMsgId = randomUUID()
    const assistantMsgId = randomUUID()
    const runId = randomUUID()
    const bodyInputId = randomUUID()
    raw
      .insert(conversationMessages)
      .values([
        {
          id: userMsgId,
          sessionId,
          role: 'user',
          content: 'Check migration constraints',
          state: 'complete',
          sequence: 0,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: assistantMsgId,
          sessionId,
          runId,
          role: 'assistant',
          agentId: 'claude',
          content: 'Verified every table constraint.',
          state: 'complete',
          sequence: 1,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()
    raw
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: runId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'claude',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(conversationBodyInputs)
      .values({
        id: bodyInputId,
        sessionId,
        clientMessageId: randomUUID(),
        ownerKey: 'owner-1',
        purpose: 'cutoff',
        bytes: 12,
        chars: 12,
        parts: 1,
        sealed: true,
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    // Cutoff revision with body_input_id (violates CHECK if conversation_body_inputs cascades first!)
    raw
      .insert(conversationCutoffRevisions)
      .values({
        id: randomUUID(),
        sourceSessionId: sessionId,
        messageId: userMsgId,
        preservedMessageId: userMsgId,
        messageSequence: 0,
        role: 'user',
        messageCreatedAt: createdAt,
        validUpToMutationSeq: 1,
        state: 'complete',
        isVisible: true,
        contentInline: null,
        bodyInputId,
        createdAt,
      })
      .run()

    // Output snapshot (NO ACTION on conversation_messages)
    raw
      .insert(conversationOutputSnapshots)
      .values({
        sessionId,
        runId,
        ordinal: 0,
        afterMessageId: userMsgId,
        sourceMessageId: assistantMsgId,
        sourceSequence: 1,
        afterSequence: 0,
        hasBody: true,
        frozen: true,
        contextSequence: 1,
        contextRank: 0,
      })
      .run()

    // Anchored comment (RESTRICT on conversation_messages) + batch member (RESTRICT on anchored_comments)
    const commentId = randomUUID()
    const taskId = randomUUID()
    const batchId = randomUUID()
    const collabInputId = randomUUID()
    raw
      .insert(anchoredComments)
      .values({
        id: commentId,
        sessionId,
        body: 'Check this line',
        anchorJson: JSON.stringify({
          type: 'message',
          messageId: assistantMsgId,
          quote: 'Verified',
        }),
        createdAt,
        updatedAt: createdAt,
        sentWithMessageId: userMsgId,
        position: 0,
      })
      .run()
    raw
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId,
        stateJson: '{}',
        active: false,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(conversationInputBatches)
      .values({
        id: batchId,
        sessionId,
        taskId,
        sequence: 1,
        clientMessageId: randomUUID(),
        commentsRevision: 1,
        actor: 'claude',
        runId,
        messageId: userMsgId,
        inputId: bodyInputId,
        memberCount: 1,
        createdAt,
      })
      .run()
    raw
      .insert(conversationInputBatchMembers)
      .values({
        batchId,
        memberId: 'm1',
        ordinal: 0,
        commentId,
        commentRevision: 1,
        anchorJson: '{}',
        bodySha256: 'abc',
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(collaborationInputs)
      .values({
        id: collabInputId,
        sessionId,
        taskId,
        anchorRunId: runId,
        inputId: bodyInputId,
        metadataJson: '{}',
        digest: 'digest-1',
        actor: 'claude',
        policy: 'next_round',
        state: 'materialized',
        createdAt,
        deadline: createdAt,
      })
      .run()
    raw
      .insert(conversationQueueOperations)
      .values({
        id: randomUUID(),
        sessionId,
        inputId: collabInputId,
        kind: 'steer',
        state: 'complete',
        expectedRevision: 0,
        targetRunId: runId,
        batchId,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(collaborationActionReceipts)
      .values({
        id: randomUUID(),
        sessionId,
        taskId,
        clientNonce: randomUUID(),
        requestDigest: 'req-digest',
        action: 'approve',
        actor: 'claude',
        handoffId: randomUUID(),
        rootReceiptId: randomUUID(),
        basisJson: '{}',
        state: 'settled',
        boundRunId: runId,
        reviewRunId: runId,
        active: false,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(workflowTurns)
      .values({
        runId,
        taskId,
        stage: 'plan',
        actor: 'claude',
        inputSequence: 0,
        authorizationJson: '{}',
        stateJson: '{}',
        planBodyId: bodyInputId,
        reportBodyId: bodyInputId,
        createdAt,
      })
      .run()
    raw
      .insert(workflowReviewFindings)
      .values({
        runId,
        findingsJson: '[]',
        totalCount: 0,
        blockingCount: 0,
        createdAt,
      })
      .run()
    raw
      .insert(collaborationTurns)
      .values({
        runId,
        taskId,
        stateJson: '{}',
        pendingEnvelopeBodyId: bodyInputId,
        nativeEnvelopeBodyId: bodyInputId,
        answerProjectionBodyId: bodyInputId,
      })
      .run()

    // Checkpoints, workspace_change_sets (RESTRICT on agent_runs + sessions), file changes, restore ops
    const checkpointId = randomUUID()
    const checkpointRef = `refs/pact/checkpoints/${sessionId}/1`
    const checkpointOid = 'a'.repeat(40)
    raw
      .insert(sessionCheckpoints)
      .values({
        id: checkpointId,
        sessionId,
        projectId,
        runId,
        sequence: 1,
        kind: 'turn_settled',
        refName: checkpointRef,
        commitOid: checkpointOid,
        treeOid: 'b'.repeat(40),
        createdAt,
      })
      .run()
    raw
      .insert(workspaceChangeSets)
      .values({
        id: runId,
        runId,
        sessionId,
        projectId,
        agentId: 'claude',
        root: '/tmp/pact-delete-test',
        preCheckpointId: checkpointId,
        postCheckpointId: checkpointId,
        state: 'ready',
        createdAt,
      })
      .run()
    raw
      .insert(workspaceFileChanges)
      .values({
        changeSetId: runId,
        path: 'src/index.ts',
        kind: 'modified',
        beforeBytes: 10,
        beforeMode: 0o100644,
        afterBytes: 20,
        afterMode: 0o100644,
      })
      .run()
    raw
      .insert(workspaceRestoreOps)
      .values({
        id: randomUUID(),
        projectId,
        sessionId,
        changeSetId: runId,
        kind: 'undo',
        status: 'completed',
        root: '/tmp/pact-delete-test',
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    // Settled Fork operation + intent + candidate receipt (all RESTRICT)
    const forkOpId = randomUUID()
    raw
      .insert(sessionForkOperations)
      .values({
        id: forkOpId,
        sessionId,
        sourceSessionId: randomUUID(),
        sourceMessageId: userMsgId,
        sourceSequence: 0,
        sourceRevision: 'rev-1',
        settingsRevision: 1,
        fullConsentJson: '{}',
        ready: true,
        createdAt,
      })
      .run()
    raw
      .insert(nativeForkIntents)
      .values({
        operationId: forkOpId,
        agentId: 'claude',
        sourceJson: '{}',
        state: 'ready',
        nativeWorkState: 'settled',
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(nativeForkCandidateReceipts)
      .values({
        operationId: forkOpId,
        agentId: 'claude',
        nativeSessionId: 'native-fork-1',
        witnessJson: '{}',
        createdAt,
      })
      .run()

    // Session control action
    raw
      .insert(sessionControlActions)
      .values({
        id: randomUUID(),
        sourceSessionId: sessionId,
        sourceRunId: runId,
        sourceMessageId: assistantMsgId,
        nativeCallId: 'call-1',
        kind: 'organize_session',
        status: 'completed',
        targetProjectId: projectId,
        targetSessionId: sessionId,
        targetSessionTitle: 'Heavily Populated Session',
        crossProject: false,
        summaryJson: '{}',
        hopDepth: 0,
        createdAt,
      })
      .run()

    // Index search docs
    syncMessageSearchDocTx(raw, assistantMsgId)
    syncCommentSearchDocTx(raw, commentId)

    // Claim stopping archive operation row (workspace_archive_operations RESTRICT)
    const operationId = claimStoppingOperation(db, projectId, sessionId)

    // Execute atomic permanent delete!
    const result = db.sessionRepository.deletePermanently({
      sessionId,
      operationId,
      removeWorktree: false,
    })

    expect(result.receipt.sessionId).toBe(sessionId)
    expect(result.receipt.projectId).toBe(projectId)
    expect(result.receipt.deletedSideChatCount).toBe(2)
    expect(result.receipt.worktreeRemoved).toBe(false)
    expect(result.receipt.groupId).toBe(groupId)
    expect(result.receipt.dissolvedGroupId).toBe(groupId)
    expect(result.receipt.groupRevision).toBe((created.groupRevision ?? groupMutation.revision) + 1)
    expect(result.deletedSessionIds).toEqual(
      expect.arrayContaining([sessionId, activeSideChatId, archivedSideChatId]),
    )
    expect(result.checkpointRefs).toEqual([
      { refName: checkpointRef, expectedCommitOid: checkpointOid },
    ])
    expect(result.projectDirectory).toBe('/tmp/pact-delete-test')

    // Verify all rows are physically removed
    expect(raw.select().from(sessions).all()).toHaveLength(0)
    expect(raw.select().from(sessionGroups).all()).toHaveLength(0)
    expect(raw.select().from(sessionGroupMembers).all()).toHaveLength(0)
    expect(raw.select().from(workspaceArchiveOperations).all()).toHaveLength(0)
    expect(raw.select().from(workspaceChangeSets).all()).toHaveLength(0)
    expect(raw.select().from(sessionForkOperations).all()).toHaveLength(0)
    expect(raw.select().from(searchDocuments).all()).toHaveLength(0)

    // Verify attention counters decremented cleanly back to 0
    expect(
      raw
        .select({ count: projects.needsAttentionCount })
        .from(projects)
        .where(eq(projects.id, projectId))
        .get()?.count,
    ).toBe(0)
    expect(
      raw
        .select({ total: nativePresenceMetadata.attentionTotal })
        .from(nativePresenceMetadata)
        .where(eq(nativePresenceMetadata.id, 1))
        .get()?.total,
    ).toBe(0)

    // Verify SQLite FTS5 index passes integrity-check with zero orphaned rows
    expect(() => {
      raw.run(sql.raw("INSERT INTO search_fts(search_fts) VALUES('integrity-check')"))
    }).not.toThrow()
  })

  it('prunes unreferenced images while protecting Fork-shared image_id, zero-copy storage_object_id clones, and heldImageIds', async () => {
    const { db, projectId } = await createFixture()
    const raw = db.drizzle

    const targetId = randomUUID()
    const siblingId = randomUUID()
    db.sessionRepository.create({ id: targetId, projectId, title: 'Target', createdAt }, settings)
    db.sessionRepository.create({ id: siblingId, projectId, title: 'Forked', createdAt }, settings)

    const targetMsgId = randomUUID()
    const siblingMsgId = randomUUID()
    raw
      .insert(conversationMessages)
      .values([
        {
          id: targetMsgId,
          sessionId: targetId,
          role: 'user',
          content: 'Images',
          state: 'complete',
          sequence: 0,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: siblingMsgId,
          sessionId: siblingId,
          role: 'user',
          content: 'Forked images',
          state: 'complete',
          sequence: 0,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()

    const exclusiveImgId = randomUUID()
    const exclusiveStorageId = randomUUID()
    const forkSharedImgId = randomUUID()
    const forkSharedStorageId = randomUUID()
    const zeroCopyTargetImgId = randomUUID()
    const zeroCopySiblingImgId = randomUUID()
    const zeroCopyStorageId = randomUUID()
    const heldImgId = randomUUID()
    const heldStorageId = randomUUID()

    raw
      .insert(conversationImageAssets)
      .values([
        {
          id: exclusiveImgId,
          ownerKey: 'owner',
          ownerSessionId: targetId,
          name: 'exclusive.png',
          bytes: 100,
          ready: true,
          committed: true,
          mediaType: 'image/png',
          width: 10,
          height: 10,
          sha256: 'sha-1',
          thumbnailBytes: 20,
          storageObjectId: exclusiveStorageId,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: forkSharedImgId,
          ownerKey: 'owner',
          ownerSessionId: targetId,
          name: 'fork-shared.png',
          bytes: 100,
          ready: true,
          committed: true,
          mediaType: 'image/png',
          width: 10,
          height: 10,
          sha256: 'sha-2',
          thumbnailBytes: 20,
          storageObjectId: forkSharedStorageId,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: zeroCopyTargetImgId,
          ownerKey: 'owner',
          ownerSessionId: targetId,
          name: 'clone-a.png',
          bytes: 100,
          ready: true,
          committed: true,
          mediaType: 'image/png',
          width: 10,
          height: 10,
          sha256: 'sha-3',
          thumbnailBytes: 20,
          storageObjectId: zeroCopyStorageId,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: zeroCopySiblingImgId,
          ownerKey: 'owner',
          ownerSessionId: siblingId,
          name: 'clone-b.png',
          bytes: 100,
          ready: true,
          committed: true,
          mediaType: 'image/png',
          width: 10,
          height: 10,
          sha256: 'sha-3',
          thumbnailBytes: 20,
          storageObjectId: zeroCopyStorageId,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: heldImgId,
          ownerKey: 'owner',
          ownerSessionId: targetId,
          name: 'held.png',
          bytes: 100,
          ready: true,
          committed: false,
          mediaType: 'image/png',
          width: 10,
          height: 10,
          sha256: 'sha-4',
          thumbnailBytes: 20,
          storageObjectId: heldStorageId,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()

    raw
      .insert(conversationMessageImages)
      .values([
        { messageId: targetMsgId, ordinal: 0, imageId: exclusiveImgId },
        { messageId: targetMsgId, ordinal: 1, imageId: forkSharedImgId },
        { messageId: targetMsgId, ordinal: 2, imageId: zeroCopyTargetImgId },
        { messageId: siblingMsgId, ordinal: 0, imageId: forkSharedImgId },
        { messageId: siblingMsgId, ordinal: 1, imageId: zeroCopySiblingImgId },
      ])
      .run()

    const operationId = claimStoppingOperation(db, projectId, targetId)
    const result = db.sessionRepository.deletePermanently({
      sessionId: targetId,
      operationId,
      removeWorktree: false,
      heldImageIds: new Set([heldImgId]),
    })

    // Only exclusiveStorageId is safe to unlink on disk!
    expect(result.prunedStorageObjectIds).toEqual([exclusiveStorageId])

    const remainingIds = raw
      .select({ id: conversationImageAssets.id })
      .from(conversationImageAssets)
      .all()
      .map((row) => row.id)
    expect(remainingIds).toContain(forkSharedImgId)
    expect(remainingIds).toContain(zeroCopySiblingImgId)
    expect(remainingIds).toContain(heldImgId)
    expect(remainingIds).not.toContain(exclusiveImgId)
    expect(remainingIds).not.toContain(zeroCopyTargetImgId)
  })

  it('preserves kept worktree and its search_documents entry (session_id = NULL) while removing deleted worktree and its search doc', async () => {
    const { db, projectId } = await createFixture()
    const raw = db.drizzle

    const keptWtId = randomUUID()
    const removedWtId = randomUUID()
    const sessionKeepId = randomUUID()
    const sessionRemoveId = randomUUID()

    db.sessionWorktreeRepository.beginCreate({
      id: keptWtId,
      projectId,
      canonicalPath: '/tmp/pact-delete-test-wt-keep',
      branchName: 'pact/keep-me',
      baseRef: 'main',
      baseCommitOid: 'c'.repeat(40),
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionKeepId, projectId, title: 'Keep WT Session', createdAt },
      settings,
      null,
      undefined,
      { mode: 'new', worktreeId: keptWtId },
    )
    syncWorktreeSearchDocTx(raw, keptWtId)

    db.sessionWorktreeRepository.beginCreate({
      id: removedWtId,
      projectId,
      canonicalPath: '/tmp/pact-delete-test-wt-remove',
      branchName: 'pact/remove-me',
      baseRef: 'main',
      baseCommitOid: 'd'.repeat(40),
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionRemoveId, projectId, title: 'Remove WT Session', createdAt },
      settings,
      null,
      undefined,
      { mode: 'new', worktreeId: removedWtId },
    )
    syncWorktreeSearchDocTx(raw, removedWtId)

    // Delete with removeWorktree = false -> worktree preserved + search doc survives with sessionId = null
    const opKeep = claimStoppingOperation(db, projectId, sessionKeepId)
    const keepResult = db.sessionRepository.deletePermanently({
      sessionId: sessionKeepId,
      operationId: opKeep,
      removeWorktree: false,
    })
    expect(keepResult.receipt.worktreeRemoved).toBe(false)
    expect(
      raw
        .select({ status: sessionWorktrees.status })
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, keptWtId))
        .get()?.status,
    ).toBe('preserved')
    const keptSearchDoc = raw
      .select()
      .from(searchDocuments)
      .where(eq(searchDocuments.entityId, keptWtId))
      .get()
    expect(keptSearchDoc).toBeDefined()
    expect(keptSearchDoc?.entityKind).toBe('worktree')
    expect(keptSearchDoc?.sessionId).toBeNull()

    // Delete with removeWorktree = true -> worktree marked removed + search doc removed
    const opRemove = claimStoppingOperation(db, projectId, sessionRemoveId)
    const removeResult = db.sessionRepository.deletePermanently({
      sessionId: sessionRemoveId,
      operationId: opRemove,
      removeWorktree: true,
    })
    expect(removeResult.receipt.worktreeRemoved).toBe(true)
    const removedWt = raw
      .select({ status: sessionWorktrees.status, removedAt: sessionWorktrees.removedAt })
      .from(sessionWorktrees)
      .where(eq(sessionWorktrees.id, removedWtId))
      .get()
    expect(removedWt?.status).toBe('removed')
    expect(removedWt?.removedAt).toBeTruthy()
    expect(
      raw.select().from(searchDocuments).where(eq(searchDocuments.entityId, removedWtId)).get(),
    ).toBeUndefined()
  })

  it('rejects side chats, archived sessions, and active forks, while allowing permanently failed forks to be deleted', async () => {
    const { db, projectId } = await createFixture()
    const raw = db.drizzle

    const rootId = randomUUID()
    const archivedId = randomUUID()
    const forkSourceId = randomUUID()
    const forkChildId = randomUUID()
    const failedForkId = randomUUID()

    for (const [id, title] of [
      [rootId, 'Root'],
      [archivedId, 'Archived'],
      [forkSourceId, 'Fork Source'],
      [forkChildId, 'Fork Child'],
      [failedForkId, 'Failed Fork'],
    ] as const) {
      db.sessionRepository.create({ id, projectId, title, createdAt }, settings)
    }

    // Side chat rejection
    const cutoffId = randomUUID()
    const sideChatId = randomUUID()
    raw
      .insert(conversationCutoffs)
      .values({
        id: cutoffId,
        sourceSessionId: rootId,
        ownerKind: 'side_chat',
        ownerOperationId: randomUUID(),
        maxMessageSequence: -1,
        sessionMutationSeq: 1,
        createdAt,
      })
      .run()
    raw
      .insert(sessions)
      .values({
        id: sideChatId,
        projectId,
        title: 'Side Chat',
        titleSource: 'user',
        status: 'idle',
        settingsRevision: 1,
        parentSessionId: rootId,
        sideChatOrigin: 'btw',
        anchorCutoffId: cutoffId,
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    expect(() =>
      db.sessionRepository.deletePermanently({
        sessionId: sideChatId,
        operationId: randomUUID(),
        removeWorktree: false,
      }),
    ).toThrow(WorkspaceArchiveConflictError)

    // Archived session rejection
    db.sessionRepository.archive(archivedId)
    expect(() =>
      db.sessionRepository.deletePermanently({
        sessionId: archivedId,
        operationId: randomUUID(),
        removeWorktree: false,
      }),
    ).toThrow(WorkspaceArchiveConflictError)

    // Active Fork blocks both source and child
    const activeForkOpId = randomUUID()
    raw
      .insert(sessionForkOperations)
      .values({
        id: activeForkOpId,
        sessionId: forkChildId,
        sourceSessionId: forkSourceId,
        sourceMessageId: randomUUID(),
        sourceSequence: 0,
        sourceRevision: 'r1',
        settingsRevision: 1,
        fullConsentJson: '{}',
        ready: false,
        createdAt,
      })
      .run()
    raw
      .insert(nativeForkIntents)
      .values({
        operationId: activeForkOpId,
        agentId: 'claude',
        sourceJson: '{}',
        state: 'prepared',
        nativeWorkState: 'not_dispatched',
        updatedAt: createdAt,
      })
      .run()
    expect(db.sessionRepository.hasActiveForkOperation(forkSourceId)).toBe(true)
    expect(db.sessionRepository.hasActiveForkOperation(forkChildId)).toBe(true)
    const opSource = claimStoppingOperation(db, projectId, forkSourceId)
    expect(() =>
      db.sessionRepository.deletePermanently({
        sessionId: forkSourceId,
        operationId: opSource,
        removeWorktree: false,
      }),
    ).toThrow(WorkspaceArchiveConflictError)

    // Permanently failed Fork (ready=0, intent state='error', nativeWorkState='settled') CAN be deleted!
    const failedForkOpId = randomUUID()
    raw
      .insert(sessionForkOperations)
      .values({
        id: failedForkOpId,
        sessionId: failedForkId,
        sourceSessionId: randomUUID(),
        sourceMessageId: randomUUID(),
        sourceSequence: 0,
        sourceRevision: 'r2',
        settingsRevision: 1,
        fullConsentJson: '{}',
        ready: false,
        createdAt,
      })
      .run()
    raw
      .insert(nativeForkIntents)
      .values({
        operationId: failedForkOpId,
        agentId: 'claude',
        sourceJson: '{}',
        state: 'error',
        nativeWorkState: 'settled',
        updatedAt: createdAt,
      })
      .run()
    expect(db.sessionRepository.hasActiveForkOperation(failedForkId)).toBe(false)
    const opFailed = claimStoppingOperation(db, projectId, failedForkId)
    const failedDeleted = db.sessionRepository.deletePermanently({
      sessionId: failedForkId,
      operationId: opFailed,
      removeWorktree: false,
    })
    expect(failedDeleted.receipt.sessionId).toBe(failedForkId)
  })

  it('degrades inherited cutoff_message anchors to unavailable when re-forking a surviving child after its source session and side chat were permanently deleted', async () => {
    const { db, projectId } = await createFixture()
    const raw = db.drizzle
    const repo = db.conversationRepository

    const sessionA = randomUUID()
    db.sessionRepository.create({ id: sessionA, projectId, title: 'Origin A', createdAt }, settings)

    // Seed a completed native Claude turn on A
    const userMsgA = randomUUID()
    const runA = randomUUID()
    const assistantMsgA = randomUUID()
    const nativeSessionA = 'claude-native-a'
    const nativeTurnA = 'claude-turn-a'
    raw
      .insert(conversationMessages)
      .values({
        id: userMsgA,
        sessionId: sessionA,
        role: 'user',
        content: 'Start session A',
        state: 'complete',
        sequence: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: runA,
        sessionId: sessionA,
        userMessageId: userMsgA,
        agentId: 'claude',
        roleId: 'lead',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        bindingGeneration: 1,
        nativeSessionId: nativeSessionA,
        nativeTurnId: nativeTurnA,
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(conversationMessages)
      .values({
        id: assistantMsgA,
        sessionId: sessionA,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        runId: runA,
        content: 'Reply from A',
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    // Create side chat S1 under A with a message and frozen sync-back cutoff
    const sideChatReceipt = repo.createSideChat({
      operationId: randomUUID(),
      parentSessionId: sessionA,
      origin: 'btw',
    })
    const sideChatId = sideChatReceipt.sideChat.id
    const sideMsgId = randomUUID()
    const sideContent = 'Important finding from side chat S1'
    raw
      .insert(conversationMessages)
      .values({
        id: sideMsgId,
        sessionId: sideChatId,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        content: sideContent,
        state: 'complete',
        sequence: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    const syncCutoffId = randomUUID()
    raw
      .insert(conversationCutoffs)
      .values({
        id: syncCutoffId,
        sourceSessionId: sideChatId,
        ownerKind: 'sync_main',
        ownerOperationId: randomUUID(),
        maxMessageSequence: 0,
        sessionMutationSeq: 1,
        createdAt,
      })
      .run()

    // Seed both empty-body and non-empty-body cutoff_message comments + batch member on A (as @Main sync-back produces)
    const emptyQuote = 'Important finding'
    const noteQuote = 'side chat S1'
    const contentSha256 = createHash('sha256').update(sideContent, 'utf8').digest('hex')
    const anchorEmpty = {
      type: 'cutoff_message' as const,
      sourceSessionId: sideChatId,
      cutoffId: syncCutoffId,
      messageId: sideMsgId,
      quote: emptyQuote,
      startOffset: 0,
      endOffset: emptyQuote.length,
      contentSha256,
    }
    const anchorWithBody = {
      type: 'cutoff_message' as const,
      sourceSessionId: sideChatId,
      cutoffId: syncCutoffId,
      messageId: sideMsgId,
      quote: noteQuote,
      startOffset: 23,
      endOffset: 23 + noteQuote.length,
      contentSha256,
    }
    const commentEmptyId = randomUUID()
    const commentNoteId = randomUUID()
    const batchId = randomUUID()
    raw
      .insert(anchoredComments)
      .values([
        {
          id: commentEmptyId,
          sessionId: sessionA,
          body: '',
          anchorJson: JSON.stringify(anchorEmpty),
          position: 0,
          sentWithMessageId: userMsgA,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: commentNoteId,
          sessionId: sessionA,
          body: 'Follow up on this finding',
          anchorJson: JSON.stringify(anchorWithBody),
          position: 1,
          sentWithMessageId: userMsgA,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()
    raw
      .insert(conversationInputBatches)
      .values({
        id: batchId,
        sessionId: sessionA,
        sequence: 1,
        clientMessageId: randomUUID(),
        commentsRevision: 1,
        actor: 'claude',
        runId: runA,
        messageId: userMsgA,
        memberCount: 2,
        createdAt,
      })
      .run()
    raw
      .insert(conversationInputBatchMembers)
      .values([
        {
          batchId,
          memberId: commentEmptyId,
          ordinal: 0,
          commentId: commentEmptyId,
          commentRevision: 1,
          anchorJson: JSON.stringify(anchorEmpty),
          bodySha256: createHash('sha256').update('', 'utf8').digest('hex'),
          updatedAt: createdAt,
        },
        {
          batchId,
          memberId: commentNoteId,
          ordinal: 1,
          commentId: commentNoteId,
          commentRevision: 1,
          anchorJson: JSON.stringify(anchorWithBody),
          bodySha256: createHash('sha256')
            .update('Follow up on this finding', 'utf8')
            .digest('hex'),
          updatedAt: createdAt,
        },
      ])
      .run()

    // Fork A -> B and complete B's native fork setup
    const loadedA = db.sessionRepository.find(sessionA)!
    const selectionAB = repo.selectForkSource(
      sessionA,
      assistantMsgA,
      loadedA.settings,
      loadedA.settingsRevision,
    )
    const runForAB = selectionAB.runs.claude!
    const prefixAB = repo.forkResponse(runForAB.id, selectionAB.prepared.sequence)
    const boundaryAB: AgentNativeForkBoundary = {
      provider: 'claude',
      nativeSessionId: runForAB.nativeSessionId!,
      nativeCutId: runForAB.nativeTurnId!,
      nativeTurnId: runForAB.nativeTurnId!,
      bindingGeneration: runForAB.bindingGeneration,
      throughSequence: prefixAB.sequence,
      deliveryCursor: prefixAB.deliveryCursor,
      prefixHash: createHash('sha256').update('a-to-b').digest('hex'),
      prefixRecords: 1,
      prefixBytes: 64,
    }
    const forkAB = repo.commitFork(randomUUID(), selectionAB, { claude: boundaryAB }, [])
    const nativeSessionB = 'claude-native-b'
    const witnessAB: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      provider: 'claude',
      sourceNativeSessionId: boundaryAB.nativeSessionId,
      nativeSessionId: nativeSessionB,
      sourceCutId: boundaryAB.nativeCutId,
      sourcePrefixHash: boundaryAB.prefixHash,
      candidatePrefixHash: boundaryAB.prefixHash,
      idMap: [[boundaryAB.nativeTurnId, boundaryAB.nativeTurnId]],
      model: loadedA.settings.lead.model,
      effort: loadedA.settings.lead.effort,
      permissionMode: loadedA.settings.lead.permissionMode ?? 'ask',
      initializedAt: createdAt,
      initializedPrefixHash: createHash('sha256').update('init-b').digest('hex'),
      initializedPrefixBytes: 64,
      initializedPrefixRecords: 1,
    }
    repo.updateForkIntent(forkAB.sessionId, forkAB.id, 'claude', {
      nativeSessionId: nativeSessionB,
      witnessJson: JSON.stringify(witnessAB),
      nativeWorkState: 'settled',
    })
    repo.completeForkSide(forkAB.sessionId, forkAB.id, 'claude', nativeSessionB, witnessAB)

    // Permanently delete A (removing A, S1, and syncCutoffId physically)
    const opDeleteA = claimStoppingOperation(db, projectId, sessionA)
    db.sessionRepository.deletePermanently({
      sessionId: sessionA,
      operationId: opDeleteA,
      removeWorktree: false,
    })
    expect(db.sessionRepository.find(sessionA)).toBeUndefined()
    expect(db.sessionRepository.find(sideChatId)).toBeUndefined()

    // Now re-fork surviving session B -> C! Must succeed and degrade missing cutoff_message anchors to unavailable.
    const sessionB = forkAB.sessionId
    const loadedB = db.sessionRepository.find(sessionB)!
    const assistantMsgB = raw
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(eq(conversationMessages.sessionId, sessionB))
      .all()
      .at(-1)!.id
    const selectionBC = repo.selectForkSource(
      sessionB,
      assistantMsgB,
      loadedB.settings,
      loadedB.settingsRevision,
    )
    const runForBC = selectionBC.runs.claude!
    const prefixBC = repo.forkResponse(runForBC.id, selectionBC.prepared.sequence)
    const boundaryBC: AgentNativeForkBoundary = {
      provider: 'claude',
      nativeSessionId: runForBC.nativeSessionId!,
      nativeCutId: runForBC.nativeTurnId!,
      nativeTurnId: runForBC.nativeTurnId!,
      bindingGeneration: runForBC.bindingGeneration,
      throughSequence: prefixBC.sequence,
      deliveryCursor: prefixBC.deliveryCursor,
      prefixHash: createHash('sha256').update('b-to-c').digest('hex'),
      prefixRecords: 1,
      prefixBytes: 64,
    }
    const forkBC = repo.commitFork(randomUUID(), selectionBC, { claude: boundaryBC }, [])
    const sessionC = forkBC.sessionId

    const commentsC = raw
      .select()
      .from(anchoredComments)
      .where(eq(anchoredComments.sessionId, sessionC))
      .all()
    expect(commentsC).toHaveLength(2)
    expect(commentsC.map((row) => commentAnchorSchema.parse(JSON.parse(row.anchorJson)))).toEqual([
      {
        type: 'unavailable',
        quote: emptyQuote,
        reason: 'The source side chat was permanently deleted.',
      },
      {
        type: 'unavailable',
        quote: noteQuote,
        reason: 'The source side chat was permanently deleted.',
      },
    ])

    const batchC = raw
      .select({ id: conversationInputBatches.id })
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.sessionId, sessionC))
      .get()!
    const membersC = raw
      .select()
      .from(conversationInputBatchMembers)
      .where(eq(conversationInputBatchMembers.batchId, batchC.id))
      .all()
    expect(membersC).toHaveLength(2)
    expect(membersC.map((row) => commentAnchorSchema.parse(JSON.parse(row.anchorJson)))).toEqual([
      {
        type: 'unavailable',
        quote: emptyQuote,
        reason: 'The source side chat was permanently deleted.',
      },
      {
        type: 'unavailable',
        quote: noteQuote,
        reason: 'The source side chat was permanently deleted.',
      },
    ])
  })

  it('protects Git checkpoint refs referenced by surviving forks, blocks active workspace recovery, returns affectedForkSourceSessionIds, and requires a stopping operation row', async () => {
    const { db, projectId } = await createFixture()
    const raw = db.drizzle
    const sourceId = randomUUID()
    const forkChildId = randomUUID()
    const sharedTreeOid = 'c'.repeat(40)
    const unsharedTreeOid = 'd'.repeat(40)

    db.sessionRepository.create(
      { id: sourceId, projectId, title: 'Fork Source', createdAt },
      settings,
    )
    db.sessionRepository.create(
      { id: forkChildId, projectId, title: 'Fork Child', createdAt },
      settings,
    )

    // Without a stopping workspace_archive_operations row, deletePermanently MUST fail closed.
    expect(() =>
      db.sessionRepository.deletePermanently({
        sessionId: sourceId,
        operationId: randomUUID(),
        removeWorktree: false,
      }),
    ).toThrow(WorkspaceArchiveConflictError)

    // Seed two checkpoints on sourceId: one whose treeOid is referenced by a surviving forked change set,
    // and one unreferenced checkpoint.
    const sharedCpId = randomUUID()
    const unsharedCpId = randomUUID()
    const sharedRef = `refs/pact/checkpoints/${sourceId}/1`
    const unsharedRef = `refs/pact/checkpoints/${sourceId}/2`
    const runSourceId = randomUUID()
    const userMsgId = randomUUID()
    raw
      .insert(conversationMessages)
      .values({
        id: userMsgId,
        sessionId: sourceId,
        role: 'user',
        content: 'Seed run',
        state: 'complete',
        sequence: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: runSourceId,
        sessionId: sourceId,
        userMessageId: userMsgId,
        agentId: 'claude',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(sessionCheckpoints)
      .values([
        {
          id: sharedCpId,
          sessionId: sourceId,
          projectId,
          runId: runSourceId,
          sequence: 1,
          kind: 'turn_settled',
          refName: sharedRef,
          commitOid: '1'.repeat(40),
          treeOid: sharedTreeOid,
          createdAt,
        },
        {
          id: unsharedCpId,
          sessionId: sourceId,
          projectId,
          runId: runSourceId,
          sequence: 2,
          kind: 'turn_settled',
          refName: unsharedRef,
          commitOid: '2'.repeat(40),
          treeOid: unsharedTreeOid,
          createdAt,
        },
      ])
      .run()

    // Surviving fork child references sharedTreeOid via a forked workspace_change_sets row.
    const forkChildUserMsgId = randomUUID()
    const forkChildRunId = randomUUID()
    raw
      .insert(conversationMessages)
      .values({
        id: forkChildUserMsgId,
        sessionId: forkChildId,
        role: 'user',
        content: 'Fork child run',
        state: 'complete',
        sequence: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: forkChildRunId,
        sessionId: forkChildId,
        userMessageId: forkChildUserMsgId,
        agentId: 'claude',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        forkSourceRunId: runSourceId,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    raw
      .insert(workspaceChangeSets)
      .values({
        id: forkChildRunId,
        runId: forkChildRunId,
        sessionId: forkChildId,
        projectId,
        agentId: 'claude',
        root: '/tmp/pact-delete-test',
        state: 'ready',
        preTreeOid: sharedTreeOid,
        createdAt,
      })
      .run()

    // Active workspace restore op on sourceId MUST block deletion until completed.
    raw
      .insert(workspaceChangeSets)
      .values({
        id: runSourceId,
        runId: runSourceId,
        sessionId: sourceId,
        projectId,
        agentId: 'claude',
        root: '/tmp/pact-delete-test',
        preCheckpointId: sharedCpId,
        postCheckpointId: unsharedCpId,
        state: 'ready',
        createdAt,
      })
      .run()
    const restoreOpId = randomUUID()
    raw
      .insert(workspaceRestoreOps)
      .values({
        id: restoreOpId,
        sessionId: sourceId,
        projectId,
        changeSetId: runSourceId,
        kind: 'undo',
        root: '/tmp/pact-delete-test',
        status: 'applying',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    expect(db.sessionRepository.hasActiveWorkspaceRecovery(sourceId)).toBe(true)
    const blockedOpId = claimStoppingOperation(db, projectId, sourceId)
    expect(() =>
      db.sessionRepository.deletePermanently({
        sessionId: sourceId,
        operationId: blockedOpId,
        removeWorktree: false,
      }),
    ).toThrow(WorkspaceArchiveConflictError)

    // Complete restore op; now sourceId can be permanently deleted, while sharedRef is pinned (excluded from cleanup)!
    raw
      .update(workspaceRestoreOps)
      .set({ status: 'completed', updatedAt: createdAt })
      .where(eq(workspaceRestoreOps.id, restoreOpId))
      .run()
    expect(db.sessionRepository.hasActiveWorkspaceRecovery(sourceId)).toBe(false)
    const deletedSource = db.sessionRepository.deletePermanently({
      sessionId: sourceId,
      operationId: blockedOpId,
      removeWorktree: false,
    })
    expect(deletedSource.checkpointRefs.map((ref) => ref.refName)).toEqual([unsharedRef])

    // Verify deleting a failed fork child returns affectedForkSourceSessionIds for surviving source refresh.
    const survivingSourceId = randomUUID()
    const failedChildId = randomUUID()
    db.sessionRepository.create(
      { id: survivingSourceId, projectId, title: 'Surviving Source', createdAt },
      settings,
    )
    db.sessionRepository.create(
      { id: failedChildId, projectId, title: 'Failed Fork Child', createdAt },
      settings,
    )
    const failedForkOpId = randomUUID()
    raw
      .insert(sessionForkOperations)
      .values({
        id: failedForkOpId,
        sessionId: failedChildId,
        sourceSessionId: survivingSourceId,
        sourceMessageId: randomUUID(),
        sourceSequence: 0,
        sourceRevision: 'rev-1',
        settingsRevision: 1,
        fullConsentJson: '{}',
        ready: false,
        createdAt,
      })
      .run()
    raw
      .insert(nativeForkIntents)
      .values({
        operationId: failedForkOpId,
        agentId: 'claude',
        sourceJson: '{}',
        state: 'error',
        dispatched: false,
        nativeWorkState: 'not_dispatched',
        updatedAt: createdAt,
      })
      .run()
    const deleteChildOp = claimStoppingOperation(db, projectId, failedChildId)
    const deletedChild = db.sessionRepository.deletePermanently({
      sessionId: failedChildId,
      operationId: deleteChildOp,
      removeWorktree: false,
    })
    expect(deletedChild.affectedForkSourceSessionIds).toEqual([survivingSourceId])
  })
})
