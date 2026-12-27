import { and, asc, eq, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm'

import type { SessionDeleteReceipt } from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { updateSessionNativeMetadata } from './native-presence-metadata.js'
import {
  agentRuns,
  anchoredComments,
  collaborationActionReceipts,
  collaborationInputs,
  collaborationTasks,
  collaborationTurns,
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
  projects,
  searchDocuments,
  sessionCheckpoints,
  sessionForkOperations,
  sessionGroupMembers,
  sessions,
  sessionWorktrees,
  workflowTurns,
  workspaceArchiveOperations,
  workspaceChangeSets,
  workspaceRestoreOps,
  workspaceReviewDecisions,
} from './schema/index.js'
import { syncWorktreeSearchDocTx } from './search-index-mutations.js'
import {
  bumpCatalogRevision,
  dissolveIfSidebarEmpty,
  readCatalogRevision,
  readGroupRevision,
  shiftMembers,
} from './session-repository/session-group-queries.js'
import {
  assertArchiveCommit,
  SessionDeleteScopeChangedError,
  WorkspaceArchiveConflictError,
} from './workspace-archive-repository.js'
import { matchesPhysicalRoot } from './workspace-changes-repository.js'

const FORKED_SET_SQL = sql`EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`
const NOT_FORKED_SET_SQL = sql`NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`

type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]

export interface DeleteSessionPermanentlyInput {
  readonly sessionId: string
  readonly operationId: string
  readonly removeWorktree: boolean
  readonly heldImageIds?: ReadonlySet<string> | undefined
  readonly expectedWorktreeId?: string | null | undefined
  readonly expectedSideChatIds?: readonly string[] | undefined
}

export interface SessionCheckpointRefTarget {
  readonly refName: string
  readonly expectedCommitOid: string
}

export interface DeleteSessionPermanentlyResult {
  readonly receipt: SessionDeleteReceipt
  readonly deletedSessionIds: readonly string[]
  readonly affectedForkSourceSessionIds: readonly string[]
  readonly prunedStorageObjectIds: readonly string[]
  readonly checkpointRefs: readonly SessionCheckpointRefTarget[]
  readonly projectDirectory: string
}

export function listAllChildSideChatIds(
  database: PactDrizzleDatabase | DrizzleTransaction,
  sessionId: string,
): string[] {
  return database
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.parentSessionId, sessionId))
    .orderBy(asc(sessions.id))
    .all()
    .map((row) => row.id)
}

export function countAllChildSideChats(database: PactDrizzleDatabase, sessionId: string): number {
  const row = database
    .select({ count: sql<number>`count(*)` })
    .from(sessions)
    .where(eq(sessions.parentSessionId, sessionId))
    .get()
  return row?.count ?? 0
}

/**
 * Returns true if `sessionId` or any of its side chats owns an unresolved workspace restore
 * recovery barrier (`workspace_restore_ops.status != 'completed'` or non-fork
 * `workspace_change_sets.state = 'recovery_required'`).
 */
export function hasActiveWorkspaceRecovery(
  database: PactDrizzleDatabase | DrizzleTransaction,
  sessionId: string,
): boolean {
  const scopeIds = [sessionId, ...listAllChildSideChatIds(database, sessionId)]
  const activeRestore = database
    .select({ id: workspaceRestoreOps.id })
    .from(workspaceRestoreOps)
    .where(
      and(
        inArray(workspaceRestoreOps.sessionId, scopeIds),
        ne(workspaceRestoreOps.status, 'completed'),
      ),
    )
    .limit(1)
    .get()
  if (activeRestore) return true
  const activeRecoverySet = database
    .select({ id: workspaceChangeSets.id })
    .from(workspaceChangeSets)
    .where(
      and(
        inArray(workspaceChangeSets.sessionId, scopeIds),
        eq(workspaceChangeSets.state, 'recovery_required'),
        NOT_FORKED_SET_SQL,
      ),
    )
    .limit(1)
    .get()
  return Boolean(activeRecoverySet)
}

/**
 * Returns true if any in-flight or unready Fork operation touches `sessionId` or any of its
 * side chats (either as source or destination). Permanently failed Forks whose intents are all
 * settled in `error` do not block permanent deletion.
 */
export function hasActiveForkOperation(
  database: PactDrizzleDatabase | DrizzleTransaction,
  sessionId: string,
): boolean {
  return Boolean(
    database
      .select({ id: sessionForkOperations.id })
      .from(sessionForkOperations)
      .where(
        and(
          sql`(${sessionForkOperations.sourceSessionId} = ${sessionId}
            OR ${sessionForkOperations.sessionId} = ${sessionId}
            OR ${sessionForkOperations.sourceSessionId} IN (SELECT id FROM sessions WHERE parent_session_id = ${sessionId})
            OR ${sessionForkOperations.sessionId} IN (SELECT id FROM sessions WHERE parent_session_id = ${sessionId}))`,
          sql`(
            EXISTS (
              SELECT 1 FROM ${nativeForkIntents} i
              WHERE i.operation_id = ${sessionForkOperations.id}
                AND (
                  i.native_work_state IN ('pending', 'unknown')
                  OR i.state IN ('prepared', 'forking', 'unconfirmed', 'initializing')
                )
            )
            OR (
              ${sessionForkOperations.ready} = 0
              AND NOT EXISTS (
                SELECT 1 FROM ${nativeForkIntents} i
                WHERE i.operation_id = ${sessionForkOperations.id}
              )
            )
          )`,
        ),
      )
      .limit(1)
      .get(),
  )
}

function isStorageObjectStillReferencedTx(
  tx: DrizzleTransaction,
  storageObjectId: string,
): boolean {
  return Boolean(
    tx
      .select({ id: conversationImageAssets.id })
      .from(conversationImageAssets)
      .where(
        or(
          eq(conversationImageAssets.storageObjectId, storageObjectId),
          and(
            isNull(conversationImageAssets.storageObjectId),
            eq(conversationImageAssets.id, storageObjectId),
          ),
        ),
      )
      .limit(1)
      .get(),
  )
}

export function deleteSessionPermanently(
  database: PactDrizzleDatabase,
  input: DeleteSessionPermanentlyInput,
): DeleteSessionPermanentlyResult {
  const now = new Date().toISOString()
  const held = input.heldImageIds ?? new Set<string>()
  return database.transaction((tx) => {
    const target = tx
      .select({
        id: sessions.id,
        projectId: sessions.projectId,
        parentSessionId: sessions.parentSessionId,
        archivedAt: sessions.archivedAt,
        status: sessions.status,
        worktreeId: sessions.worktreeId,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (!target) {
      throw new Error('Session does not exist.')
    }
    if (target.parentSessionId) {
      throw new WorkspaceArchiveConflictError('Side chats cannot be permanently deleted directly.')
    }
    if (target.archivedAt || target.status === 'archived') {
      throw new WorkspaceArchiveConflictError('This Session is no longer available.')
    }

    // Unconditionally require an active 'stopping' operation row for this session before physical delete.
    const stoppingOp = tx
      .select({
        id: workspaceArchiveOperations.id,
        state: workspaceArchiveOperations.state,
        sessionId: workspaceArchiveOperations.sessionId,
      })
      .from(workspaceArchiveOperations)
      .where(eq(workspaceArchiveOperations.id, input.operationId))
      .get()
    if (
      !stoppingOp ||
      stoppingOp.state !== 'stopping' ||
      stoppingOp.sessionId !== input.sessionId
    ) {
      throw new WorkspaceArchiveConflictError(
        'Permanent deletion requires an active stopping confirmation for this Session.',
      )
    }

    assertArchiveCommit(tx, { kind: 'session', sessionId: input.sessionId }, input.operationId, {
      destructive: true,
    })

    if (hasActiveForkOperation(tx, input.sessionId)) {
      throw new WorkspaceArchiveConflictError(
        'Wait for the active Session Fork to finish before permanently deleting this Session.',
      )
    }
    if (hasActiveWorkspaceRecovery(tx, input.sessionId)) {
      throw new WorkspaceArchiveConflictError(
        'Finish resolving the incomplete workspace restore before permanently deleting this Session.',
      )
    }

    const project = tx
      .select({ directoryPath: projects.directoryPath })
      .from(projects)
      .where(eq(projects.id, target.projectId))
      .get()
    if (!project) {
      throw new WorkspaceArchiveConflictError('This Project is no longer available.')
    }

    // 1. Collect all child side chats (UNFILTERED — includes archived side chats) and re-verify
    // the previewed delete scope atomically before deleting any row.
    const childSideChats = tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.parentSessionId, input.sessionId))
      .all()
    const childIds = childSideChats.map((row) => row.id)
    if (
      input.expectedWorktreeId !== undefined &&
      (target.worktreeId ?? null) !== input.expectedWorktreeId
    ) {
      throw new SessionDeleteScopeChangedError(
        'This Session’s side chats or worktree changed since the preview. Review the confirmation again.',
      )
    }
    if (input.expectedSideChatIds !== undefined) {
      const sortedCurrent = childIds.toSorted()
      const sortedExpected = [...input.expectedSideChatIds].toSorted()
      if (
        sortedCurrent.length !== sortedExpected.length ||
        sortedCurrent.some((id, index) => id !== sortedExpected[index])
      ) {
        throw new SessionDeleteScopeChangedError(
          'This Session’s side chats or worktree changed since the preview. Review the confirmation again.',
        )
      }
    }
    const allSessionIds = [input.sessionId, ...childIds]
    const allSessionIdSet = new Set(allSessionIds)

    // 2. Snapshot checkpoint refs (excluding refs still protecting surviving Fork/recovery trees)
    // and candidate image assets before cascading deletes.
    const candidateCheckpoints = tx
      .select({
        refName: sessionCheckpoints.refName,
        expectedCommitOid: sessionCheckpoints.commitOid,
        treeOid: sessionCheckpoints.treeOid,
        rootDevice: sessionCheckpoints.rootDevice,
        rootInode: sessionCheckpoints.rootInode,
      })
      .from(sessionCheckpoints)
      .where(inArray(sessionCheckpoints.sessionId, allSessionIds))
      .all()

    const checkpointRefs: SessionCheckpointRefTarget[] = []
    if (candidateCheckpoints.length > 0) {
      const candidateTreeOids = [...new Set(candidateCheckpoints.map((row) => row.treeOid))]
      const survivingProtectedConsumers = new Map<
        string,
        Array<{ rootDevice: string | null; rootInode: string | null }>
      >()
      for (const col of [
        workspaceChangeSets.preTreeOid,
        workspaceChangeSets.postTreeOid,
      ] as const) {
        for (const hit of tx
          .select({
            oid: col,
            rootDevice: workspaceChangeSets.rootDevice,
            rootInode: workspaceChangeSets.rootInode,
          })
          .from(workspaceChangeSets)
          .where(
            and(
              eq(workspaceChangeSets.projectId, target.projectId),
              notInArray(workspaceChangeSets.sessionId, allSessionIds),
              inArray(col, candidateTreeOids),
              or(
                inArray(workspaceChangeSets.state, ['recording', 'recovery_required']),
                FORKED_SET_SQL,
              ),
            ),
          )
          .all()) {
          if (!hit.oid) continue
          const list = survivingProtectedConsumers.get(hit.oid) ?? []
          list.push({ rootDevice: hit.rootDevice, rootInode: hit.rootInode })
          survivingProtectedConsumers.set(hit.oid, list)
        }
      }
      const survivingAnchors = new Map<
        string,
        Array<{ rootDevice: string | null; rootInode: string | null }>
      >()
      if (survivingProtectedConsumers.size > 0) {
        for (const anchor of tx
          .select({
            oid: sessionCheckpoints.treeOid,
            rootDevice: sessionCheckpoints.rootDevice,
            rootInode: sessionCheckpoints.rootInode,
          })
          .from(sessionCheckpoints)
          .where(
            and(
              eq(sessionCheckpoints.projectId, target.projectId),
              notInArray(sessionCheckpoints.sessionId, allSessionIds),
              inArray(sessionCheckpoints.treeOid, [...survivingProtectedConsumers.keys()]),
            ),
          )
          .all()) {
          const list = survivingAnchors.get(anchor.oid) ?? []
          list.push({ rootDevice: anchor.rootDevice, rootInode: anchor.rootInode })
          survivingAnchors.set(anchor.oid, list)
        }
      }
      const preservedOneRefPerRootTree = new Set<string>()
      for (const cp of candidateCheckpoints) {
        const consumers = survivingProtectedConsumers.get(cp.treeOid)
        const protectsSurvivingConsumer = Boolean(
          consumers?.some((consumer) =>
            matchesPhysicalRoot(
              consumer.rootDevice,
              consumer.rootInode,
              cp.rootDevice,
              cp.rootInode,
            ),
          ),
        )
        const hasSurvivingAnchor = Boolean(
          survivingAnchors
            .get(cp.treeOid)
            ?.some((anchor) =>
              matchesPhysicalRoot(anchor.rootDevice, anchor.rootInode, cp.rootDevice, cp.rootInode),
            ),
        )
        const rootTreeKey = `${cp.treeOid}:${cp.rootDevice ?? ''}:${cp.rootInode ?? ''}`
        if (
          protectsSurvivingConsumer &&
          !hasSurvivingAnchor &&
          !preservedOneRefPerRootTree.has(rootTreeKey)
        ) {
          // Keep one Git ref pinned so surviving Fork/recovery tree & blob objects remain GC-reachable.
          preservedOneRefPerRootTree.add(rootTreeKey)
          continue
        }
        checkpointRefs.push({
          refName: cp.refName,
          expectedCommitOid: cp.expectedCommitOid,
        })
      }
    }

    const linkedImageRows = tx
      .select({ imageId: conversationMessageImages.imageId })
      .from(conversationMessageImages)
      .innerJoin(
        conversationMessages,
        eq(conversationMessages.id, conversationMessageImages.messageId),
      )
      .where(inArray(conversationMessages.sessionId, allSessionIds))
      .all()
    const ownedImageRows = tx
      .select({ id: conversationImageAssets.id })
      .from(conversationImageAssets)
      .where(inArray(conversationImageAssets.ownerSessionId, allSessionIds))
      .all()
    const candidateImageIds = new Set<string>()
    for (const row of linkedImageRows) candidateImageIds.add(row.imageId)
    for (const row of ownedImageRows) candidateImageIds.add(row.id)

    // 3. Decrement native attention counters for root + all side chats before deleting rows.
    for (const sid of allSessionIds) {
      updateSessionNativeMetadata(tx, sid, false)
    }

    // 4. Compact session group membership & dissolve empty group before deleting session.
    const membership = tx
      .select({
        groupId: sessionGroupMembers.groupId,
        position: sessionGroupMembers.position,
      })
      .from(sessionGroupMembers)
      .where(eq(sessionGroupMembers.sessionId, input.sessionId))
      .get()
    let groupId: string | null | undefined = null
    let dissolvedGroupId: string | null | undefined
    let groupRevision: number | undefined
    if (membership) {
      groupId = membership.groupId
      const currentGroupMeta = readGroupRevision(tx, target.projectId)
      tx.delete(sessionGroupMembers).where(eq(sessionGroupMembers.sessionId, input.sessionId)).run()
      shiftMembers(tx, target.projectId, membership.groupId, membership.position + 1, -1)
      dissolvedGroupId = dissolveIfSidebarEmpty(tx, target.projectId, membership.groupId) ?? null
      groupRevision = currentGroupMeta.revision + 1
      tx.update(projects)
        .set({ sessionGroupRevision: groupRevision })
        .where(eq(projects.id, target.projectId))
        .run()
    }

    // 5. Explicit topological deletion for all RESTRICT, NO ACTION, and SET NULL+CHECK tables.
    // 5a. Cutoff revisions (ON DELETE SET NULL on body_input_id violates body CHECK constraint!)
    tx.delete(conversationCutoffRevisions)
      .where(inArray(conversationCutoffRevisions.sourceSessionId, allSessionIds))
      .run()
    tx.delete(conversationCutoffs)
      .where(inArray(conversationCutoffs.sourceSessionId, allSessionIds))
      .run()

    // 5b. Queue operations & collaboration receipts (NO ACTION FKs to runs/inputs/batches)
    tx.delete(conversationQueueOperations)
      .where(inArray(conversationQueueOperations.sessionId, allSessionIds))
      .run()
    tx.delete(collaborationActionReceipts)
      .where(inArray(collaborationActionReceipts.sessionId, allSessionIds))
      .run()

    // 5c. Workflow & collaboration turns (NO ACTION FKs to conversation_body_inputs)
    const runIdSubquery = tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(inArray(agentRuns.sessionId, allSessionIds))
    const taskIdSubquery = tx
      .select({ id: collaborationTasks.id })
      .from(collaborationTasks)
      .where(inArray(collaborationTasks.sessionId, allSessionIds))
    tx.delete(workflowTurns)
      .where(
        or(
          inArray(workflowTurns.runId, runIdSubquery),
          inArray(workflowTurns.taskId, taskIdSubquery),
        ),
      )
      .run()
    tx.delete(collaborationTurns)
      .where(
        or(
          inArray(collaborationTurns.runId, runIdSubquery),
          inArray(collaborationTurns.taskId, taskIdSubquery),
        ),
      )
      .run()

    // 5d. Collaboration inputs (NO ACTION FK to conversation_body_inputs)
    tx.delete(collaborationInputs)
      .where(inArray(collaborationInputs.sessionId, allSessionIds))
      .run()

    // 5e. Input batch members (RESTRICT on anchored_comments) & input batches (NO ACTION on body inputs)
    const batchIdSubquery = tx
      .select({ id: conversationInputBatches.id })
      .from(conversationInputBatches)
      .where(inArray(conversationInputBatches.sessionId, allSessionIds))
    const commentIdSubquery = tx
      .select({ id: anchoredComments.id })
      .from(anchoredComments)
      .where(inArray(anchoredComments.sessionId, allSessionIds))
    tx.delete(conversationInputBatchMembers)
      .where(
        or(
          inArray(conversationInputBatchMembers.batchId, batchIdSubquery),
          inArray(conversationInputBatchMembers.commentId, commentIdSubquery),
        ),
      )
      .run()
    tx.delete(conversationInputBatches)
      .where(inArray(conversationInputBatches.sessionId, allSessionIds))
      .run()

    // 5f. Anchored comments (RESTRICT on conversation_messages)
    tx.delete(anchoredComments).where(inArray(anchoredComments.sessionId, allSessionIds)).run()

    // 5g. Output snapshots (NO ACTION FKs on conversation_messages)
    tx.delete(conversationOutputSnapshots)
      .where(inArray(conversationOutputSnapshots.sessionId, allSessionIds))
      .run()

    // 5h. Message image links (NO ACTION FK on conversation_image_assets)
    const messageIdSubquery = tx
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(inArray(conversationMessages.sessionId, allSessionIds))
    tx.delete(conversationMessageImages)
      .where(inArray(conversationMessageImages.messageId, messageIdSubquery))
      .run()

    // 5i. Workspace restore ops, review decisions & change sets (RESTRICT on agent_runs and sessions)
    tx.delete(workspaceReviewDecisions)
      .where(inArray(workspaceReviewDecisions.sessionId, allSessionIds))
      .run()
    tx.delete(workspaceRestoreOps)
      .where(inArray(workspaceRestoreOps.sessionId, allSessionIds))
      .run()
    tx.delete(workspaceChangeSets)
      .where(inArray(workspaceChangeSets.sessionId, allSessionIds))
      .run()

    // 5j. Fork receipts -> intents -> operations (all RESTRICT)
    const forkOpRows = tx
      .select({
        id: sessionForkOperations.id,
        sourceSessionId: sessionForkOperations.sourceSessionId,
      })
      .from(sessionForkOperations)
      .where(inArray(sessionForkOperations.sessionId, allSessionIds))
      .all()
    const affectedForkSourceSessionIds = [
      ...new Set(
        forkOpRows
          .map((row) => row.sourceSessionId)
          .filter((sid) => Boolean(sid) && !allSessionIdSet.has(sid)),
      ),
    ]
    if (forkOpRows.length > 0) {
      const forkOpIds = forkOpRows.map((row) => row.id)
      tx.delete(nativeForkCandidateReceipts)
        .where(inArray(nativeForkCandidateReceipts.operationId, forkOpIds))
        .run()
      tx.delete(nativeForkIntents).where(inArray(nativeForkIntents.operationId, forkOpIds)).run()
      tx.delete(sessionForkOperations).where(inArray(sessionForkOperations.id, forkOpIds)).run()
    }

    // 5k. Archive operations (RESTRICT on sessions — includes current 'stopping' row)
    tx.delete(workspaceArchiveOperations)
      .where(inArray(workspaceArchiveOperations.sessionId, allSessionIds))
      .run()

    // 5l. Detach worktree (RESTRICT on sessions.worktree_id), transition status, and sync search doc
    // BEFORE deleting sessions so preserved worktrees have session_id = NULL and survive CASCADE!
    let worktreeRemoved = false
    if (target.worktreeId) {
      tx.update(sessions).set({ worktreeId: null }).where(inArray(sessions.id, allSessionIds)).run()
      if (input.removeWorktree) {
        tx.update(sessionWorktrees)
          .set({ status: 'removed', removedAt: now, updatedAt: now })
          .where(eq(sessionWorktrees.id, target.worktreeId))
          .run()
        worktreeRemoved = true
      } else {
        tx.update(sessionWorktrees)
          .set({ status: 'preserved', updatedAt: now })
          .where(
            and(eq(sessionWorktrees.id, target.worktreeId), eq(sessionWorktrees.status, 'active')),
          )
          .run()
      }
      syncWorktreeSearchDocTx(tx, target.worktreeId)
    }

    // 5m. Delete non-worktree search documents (SQLite FTS5 AFTER DELETE triggers clean search_fts)
    tx.delete(searchDocuments)
      .where(
        and(
          inArray(searchDocuments.sessionId, allSessionIds),
          ne(searchDocuments.entityKind, 'worktree'),
        ),
      )
      .run()

    // 5n. Delete child side chats first, then the root session (cascades remaining child tables)
    if (childIds.length > 0) {
      tx.delete(sessions).where(inArray(sessions.id, childIds)).run()
    }
    tx.delete(sessions).where(eq(sessions.id, input.sessionId)).run()

    // 6. Prune unreferenced conversation_image_assets while protecting Fork-shared and held assets.
    const candidateStorageObjectIds = new Set<string>()
    for (const assetId of candidateImageIds) {
      if (held.has(assetId)) continue
      const asset = tx
        .select({
          id: conversationImageAssets.id,
          ownerSessionId: conversationImageAssets.ownerSessionId,
          committed: conversationImageAssets.committed,
          storageObjectId: conversationImageAssets.storageObjectId,
        })
        .from(conversationImageAssets)
        .where(eq(conversationImageAssets.id, assetId))
        .get()
      if (!asset) continue
      const stillLinked = Boolean(
        tx
          .select({ messageId: conversationMessageImages.messageId })
          .from(conversationMessageImages)
          .where(eq(conversationMessageImages.imageId, assetId))
          .limit(1)
          .get(),
      )
      if (stillLinked) continue
      if (!allSessionIdSet.has(asset.ownerSessionId) && !asset.committed) continue
      tx.delete(conversationImageAssets).where(eq(conversationImageAssets.id, assetId)).run()
      candidateStorageObjectIds.add(asset.storageObjectId ?? asset.id)
    }

    const prunedStorageObjectIds: string[] = []
    for (const storageObjectId of candidateStorageObjectIds) {
      if (held.has(storageObjectId)) continue
      if (!isStorageObjectStillReferencedTx(tx, storageObjectId)) {
        prunedStorageObjectIds.push(storageObjectId)
      }
    }

    // 7. Advance global catalog revision.
    bumpCatalogRevision(tx)
    const revision = readCatalogRevision(tx)

    const receipt: SessionDeleteReceipt = {
      operationId: input.operationId,
      sessionId: input.sessionId,
      projectId: target.projectId,
      deletedSideChatCount: childIds.length,
      worktreeRemoved,
      ...(groupId !== undefined ? { groupId } : {}),
      ...(dissolvedGroupId !== undefined ? { dissolvedGroupId } : {}),
      ...(groupRevision !== undefined ? { groupRevision } : {}),
      revision,
    }

    return {
      receipt,
      deletedSessionIds: allSessionIds,
      affectedForkSourceSessionIds,
      prunedStorageObjectIds,
      checkpointRefs,
      projectDirectory: project.directoryPath,
    }
  })
}
