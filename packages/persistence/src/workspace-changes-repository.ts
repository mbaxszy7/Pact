import { and, asc, desc, eq, gt, gte, inArray, lt, lte, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { dirname, sep } from 'node:path'

import {
  SESSION_CHANGE_STEPS_PAGE_ITEMS,
  SESSION_CHECKPOINT_PAGE_ITEMS,
  SESSION_CHECKPOINT_PINNED_LIMIT,
  SESSION_CHECKPOINT_RETENTION,
  SESSION_LINE_ORIGINS_MAX_CHECKPOINTS,
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_CHANGE_PAGE_FILES,
  WORKSPACE_CHANGES_PAGE_BYTES,
  WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT,
  checkpointRefNameSchema,
  gitOidSchema,
  sessionChangeStepsListInputSchema,
  sessionChangeStepsPageSchema,
  sessionCheckpointSchema,
  workspaceChangeSetSchema,
  workspaceChangesPageSchema,
  workspaceChangesReadInputSchema,
  workspaceFileChangeSchema,
  type RuntimeAgentId,
  type SessionChangeStepCursor,
  type SessionChangeStepsListInput,
  type SessionChangeStepsPage,
  type SessionCheckpoint,
  type SessionCheckpointKind,
  type WorkspaceChangeSet,
  type WorkspaceChangesPage,
  type WorkspaceChangesReadInput,
  type WorkspaceUndoUnavailableCode,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { appendAgentEvent } from './agent-event-journal.js'
import {
  agentEventJournal,
  agentRuns,
  sessionCheckpoints,
  sessions,
  workspaceChangeSets,
  workspaceFileChanges,
  workspaceRestoreOps,
} from './schema/index.js'
import {
  CROSS_HEAD_BEFORE_UNAVAILABLE_REASON,
  CROSS_HEAD_UNDO_UNAVAILABLE_REASON,
  type WorkspaceChangeSetRecord,
  type SessionCheckpointRecord,
  type PersistedWorkspaceFileChange,
  type WorkspaceRestoreOpRecord,
  aggregateWorkspaceFileStats,
  stripInternalChangeSetFields,
  buildWorkspaceChangeSetSummary,
  parseJsonStringArray,
  chunked,
  toPublicSessionCheckpoint,
  matchesPhysicalRoot,
  sliceWorkspaceFilePage,
  NOT_FORKED_SET_SQL,
  FORKED_SET_SQL,
  type CheckpointRoot,
  EPOCH_EVENT,
  epochJournalRunId,
  type HistoricalStep,
  type ChangeStepRow,
  toChangeStep,
  currentCheckpoints,
} from './workspace-changes-repository-helpers.js'

export {
  CROSS_HEAD_BEFORE_UNAVAILABLE_REASON,
  CROSS_HEAD_UNDO_UNAVAILABLE_REASON,
  type WorkspaceChangeSetRecord,
  type SessionCheckpointRecord,
  type PersistedWorkspaceFileChange,
  type WorkspaceRestoreOpRecord,
  projectChangeSetGeneration,
  buildWorkspaceChangeSetSummary,
  compareUtf8Path,
  toPublicSessionCheckpoint,
  matchesPhysicalRoot,
  paginateWorkspaceFileList,
} from './workspace-changes-repository-helpers.js'

const RECOVERABLE_SET_PAGE_ITEMS = 100
const MAX_SKIPPED_PATHS_STORED = 256
const PROTECTIVE_CHECKPOINT_RETENTION = 3
const AGED_OUT_REASON =
  'This round aged out of the retained checkpoint window; its Git snapshot is no longer pinned for Undo.'
const INTERRUPTED_RESTORE_PREFIX =
  'A previous Undo or Checkpoint Restore did not confirm completion'

/** Durable Git-ref checkpoint, round change-set, and restore-intent metadata; Utility owns Git subprocesses and disk I/O. */
export class WorkspaceChangesRepository {
  static readonly CROSS_HEAD_BEFORE_UNAVAILABLE_REASON = CROSS_HEAD_BEFORE_UNAVAILABLE_REASON
  static readonly CROSS_HEAD_UNDO_UNAVAILABLE_REASON = CROSS_HEAD_UNDO_UNAVAILABLE_REASON
  static readonly CONCURRENT_OVERLAP_REASON =
    'Another Session or Run overlapped in this Project concurrently; inspect or restore via Session Checkpoints instead of per-round Undo.'

  constructor(private readonly database: PactDrizzleDatabase) {}

  // Session Checkpoints

  nextCheckpointSequence(sessionId: string): number {
    const row = this.database
      .select({
        maxSequence: sql<number>`coalesce(max(${sessionCheckpoints.sequence}), 0)`,
      })
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, sessionId))
      .get()
    return (row?.maxSequence ?? 0) + 1
  }

  recordCheckpoint(input: {
    anchorSessionEpoch?: boolean
    id?: string
    sessionId: string
    projectId: string
    runId?: string | null
    sequence: number
    kind: SessionCheckpointKind
    refName?: string
    commitOid: string
    treeOid: string
    headCommitOid?: string | null
    pinned?: boolean
    sourceCheckpointId?: string | null
    rootDevice?: string | null
    rootInode?: string | null
    skippedPaths?: string[]
    incomplete?: boolean
    createdAt?: string
  }): SessionCheckpointRecord {
    const canonicalRef = checkpointRefNameSchema.parse(
      `refs/pact/checkpoints/${input.sessionId}/${input.sequence}`,
    )
    if (input.refName !== undefined && input.refName !== canonicalRef) {
      throw new Error('Checkpoint refName does not match sessionId and sequence.')
    }
    const workspaceGeneration = this.assertSessionInProject(
      input.sessionId,
      input.projectId,
      'Checkpoint Session does not belong to this Project.',
    )
    if (input.runId) {
      const run = this.database
        .select({ sessionId: agentRuns.sessionId, generation: agentRuns.workspaceGeneration })
        .from(agentRuns)
        .where(eq(agentRuns.id, input.runId))
        .get()
      if (!run || run.sessionId !== input.sessionId || run.generation !== workspaceGeneration) {
        throw new Error('Checkpoint runId does not belong to this Session.')
      }
    }
    const checkpoint = sessionCheckpointSchema.parse({
      id: input.id ?? randomUUID(),
      workspaceGeneration,
      sessionId: input.sessionId,
      projectId: input.projectId,
      runId: input.runId ?? null,
      sequence: input.sequence,
      kind: input.kind,
      refName: canonicalRef,
      commitOid: gitOidSchema.parse(input.commitOid),
      treeOid: gitOidSchema.parse(input.treeOid),
      headCommitOid: input.headCommitOid ? gitOidSchema.parse(input.headCommitOid) : null,
      pinned: input.pinned ?? false,
      sourceCheckpointId: input.sourceCheckpointId ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
    })
    const uniqueSkipped = [...new Set(input.skippedPaths ?? [])]
    const skippedPaths = uniqueSkipped.slice(0, MAX_SKIPPED_PATHS_STORED)
    const incomplete = Boolean(input.incomplete) || uniqueSkipped.length > MAX_SKIPPED_PATHS_STORED
    const rootDevice = input.rootDevice ?? null
    const rootInode = input.rootInode ?? null
    this.database.transaction(() => {
      if (checkpoint.pinned) {
        this.assertPinLimitAvailable(checkpoint.sessionId)
      }
      const runId = epochJournalRunId(
        checkpoint.sessionId,
        workspaceGeneration,
        rootDevice,
        rootInode,
      )
      const anchors: SessionCheckpoint[] = []
      if (input.anchorSessionEpoch && checkpoint.kind !== 'protective_restore')
        anchors.push(checkpoint)
      if (
        !input.anchorSessionEpoch &&
        checkpoint.kind !== 'protective_restore' &&
        checkpoint.headCommitOid !== null &&
        !this.database
          .get(sql`SELECT 1 FROM agent_event_journal WHERE session_id=${checkpoint.sessionId}
            AND run_id=${runId} AND event_type=${EPOCH_EVENT} LIMIT 1`)
      ) {
        const root = rootDevice && rootInode ? { rootDevice, rootInode } : undefined
        const existing = this.resolveSessionEpochBaseline(checkpoint.sessionId, root)
        if (
          existing.status === 'ok' &&
          (existing.checkpoint.kind === 'task_baseline' || existing.reanchored) &&
          existing.checkpoint.rootDevice === rootDevice &&
          existing.checkpoint.rootInode === rootInode
        ) {
          anchors.push(existing.checkpoint)
          // Legacy imports without a continuity decision can themselves cross a branch boundary.
          if (input.anchorSessionEpoch === undefined) {
            const prev = this.findLatestCheckpoint(checkpoint.sessionId, {
              excludeProtective: true,
              ...(root ? { root } : {}),
            })
            if (
              prev?.headCommitOid &&
              prev.headCommitOid !== checkpoint.headCommitOid &&
              (prev.treeOid !== checkpoint.treeOid ||
                prev.incomplete ||
                incomplete ||
                prev.skippedPaths.length ||
                skippedPaths.length)
            )
              anchors.push(checkpoint)
          }
        }
      }
      this.database
        .insert(sessionCheckpoints)
        .values({
          ...checkpoint,
          rootDevice,
          rootInode,
          skippedPathsJson: JSON.stringify(skippedPaths),
          incomplete,
        })
        .run()
      for (const anchor of anchors) {
        appendAgentEvent(this.database, {
          sessionId: checkpoint.sessionId,
          runId,
          eventType: EPOCH_EVENT,
          payload: JSON.stringify({
            version: 1,
            checkpointId: anchor.id,
            checkpointSequence: anchor.sequence,
            headCommitOid: anchor.headCommitOid,
            workspaceGeneration,
            rootDevice,
            rootInode,
          }),
          createdAt: checkpoint.createdAt,
        })
      }
    })
    return { ...checkpoint, rootDevice, rootInode, skippedPaths, incomplete }
  }

  findCheckpoint(sessionId: string, checkpointId: string): SessionCheckpointRecord | undefined {
    const row = this.database
      .select()
      .from(sessionCheckpoints)
      .where(
        and(eq(sessionCheckpoints.sessionId, sessionId), eq(sessionCheckpoints.id, checkpointId)),
      )
      .get()
    return row ? WorkspaceChangesRepository.toCheckpointRecord(row) : undefined
  }

  // A surviving copy of the same tree cannot establish the original checkpoint's HEAD.
  findUndoCheckpoints(record: WorkspaceChangeSetRecord, root: CheckpointRoot) {
    const { preCheckpointId, postCheckpointId, preTreeOid, postTreeOid } = record
    if (
      !preCheckpointId ||
      !postCheckpointId ||
      preCheckpointId === postCheckpointId ||
      !preTreeOid ||
      !postTreeOid
    )
      return undefined
    const resolve = (id: string, treeOid: string) => {
      const cp = this.findCheckpoint(record.sessionId, id)
      return cp &&
        cp.projectId === record.projectId &&
        (cp.workspaceGeneration ?? 0) === (record.workspaceGeneration ?? 0) &&
        cp.rootDevice === root.rootDevice &&
        cp.rootInode === root.rootInode &&
        cp.treeOid === treeOid
        ? cp
        : undefined
    }
    const pre = resolve(preCheckpointId, preTreeOid)
    const post = resolve(postCheckpointId, postTreeOid)
    return pre && post ? { pre, post } : undefined
  }

  private recentChangeSteps(
    sessionId: string,
    limit: number,
    cursor?: SessionChangeStepCursor,
    upToSequence?: number,
  ): ChangeStepRow[] {
    const session = this.database
      .select({ generation: sessions.workspaceGeneration })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (!session) return []

    // The explicit upper bound lets SQLite seek into the generation index before the rowid tie-break.
    const before = cursor
      ? sql`AND created_at <= ${cursor.createdAt}
            AND (created_at < ${cursor.createdAt} OR (created_at = ${cursor.createdAt} AND rowid < ${cursor.rowId}))`
      : sql.empty()
    // Seek from the closing round, retaining missing post checkpoints as stop markers.
    let atCheckpoint = sql.empty()
    if (upToSequence !== undefined) {
      const cut = this.database.get<{
        kind: string
        createdAt: string
        closedAt: string | null
        rid: number | null
      }>(sql`
        SELECT cp.kind, cp.created_at AS createdAt, w.created_at AS closedAt, w.rowid AS rid
        FROM session_checkpoints cp
        LEFT JOIN workspace_change_sets w ON w.run_id=cp.run_id AND w.post_checkpoint_id=cp.id
          AND w.session_id=cp.session_id AND w.workspace_generation=cp.workspace_generation
        WHERE cp.session_id=${sessionId} AND cp.workspace_generation=${session.generation}
          AND cp.sequence=${upToSequence}`)
      if (!cut) return []
      if (cut.kind === 'turn_settled') {
        atCheckpoint =
          cut.rid === null || cut.closedAt === null
            ? sql`AND created_at <= ${cut.createdAt}`
            : sql`AND (created_at,rowid) <= (${cut.closedAt},${cut.rid})`
      } else {
        // A non-step checkpoint cannot order rounds tied on its timestamp.
        atCheckpoint = sql`AND created_at < ${cut.createdAt}`
      }
    }
    return this.database.all<ChangeStepRow>(sql`
      WITH recent AS MATERIALIZED (
        SELECT id, run_id, pre_checkpoint_id, post_checkpoint_id, file_count,
               additions, deletions, state, created_at, finalized_at, undo_unavailable_reason, rowid AS rid
        FROM workspace_change_sets
        WHERE session_id = ${sessionId} AND workspace_generation = ${session.generation}
          ${upToSequence === undefined ? sql`AND state != 'undone'` : sql.empty()}
          AND state != 'recording' AND file_count > 0
          ${before}
          ${atCheckpoint}
          ${
            upToSequence === undefined
              ? sql.empty()
              : sql`AND NOT EXISTS (
            SELECT 1 FROM session_checkpoints p
            WHERE p.id = workspace_change_sets.post_checkpoint_id AND p.sequence > ${upToSequence}
          ) AND NOT EXISTS (SELECT 1 FROM session_checkpoints pre WHERE pre.id=workspace_change_sets.pre_checkpoint_id AND pre.sequence >= ${upToSequence})`
          }
        ORDER BY created_at DESC, rowid DESC
        LIMIT ${limit}
      )
      SELECT r.id AS changeSetId, r.run_id AS runId, r.pre_checkpoint_id AS preCheckpointId,
             r.post_checkpoint_id AS postCheckpointId, r.file_count AS fileCount,
             r.additions, r.deletions, r.state, r.created_at AS createdAt,
             r.finalized_at AS finalizedAt, r.rid,
             cm.id AS userMessageId, ar.agent_id AS agentId, ar.role_id AS roleId,
             ar.role_slug AS roleSlug, ar.role_display_name AS roleDisplayName,
             substr(cm.content, 1, 160) AS prompt_raw,
             cm.terminal_attachments_json, cm.conversation_attachments_json,
             EXISTS(SELECT 1 FROM conversation_message_images cmi WHERE cmi.message_id = cm.id LIMIT 1) AS has_images,
             pre_cp.head_commit_oid AS pre_head_oid, post_cp.head_commit_oid AS post_head_oid,
             pre_cp.sequence AS pre_sequence, r.undo_unavailable_reason AS undo_reason,
             pre_cp.id AS alive_pre_cp_id, pre_cp.incomplete AS pre_cp_incomplete,
             post_cp.id AS alive_post_cp_id, post_cp.incomplete AS post_cp_incomplete, post_cp.sequence AS post_sequence
      FROM recent r
      INNER JOIN agent_runs ar ON ar.id = r.run_id
      LEFT JOIN conversation_messages cm ON cm.id = ar.user_message_id AND cm.session_id=ar.session_id AND cm.is_visible=1
      LEFT JOIN session_checkpoints pre_cp ON pre_cp.id = r.pre_checkpoint_id
      LEFT JOIN session_checkpoints post_cp ON post_cp.id = r.post_checkpoint_id
      ORDER BY r.created_at DESC, r.rid DESC
    `)
  }

  listFileOriginStepCandidates(
    sessionId: string,
    maxSteps = SESSION_LINE_ORIGINS_MAX_CHECKPOINTS,
    upToSequence?: number,
    afterSequence?: number,
  ) {
    const limit = Math.min(SESSION_LINE_ORIGINS_MAX_CHECKPOINTS, Math.trunc(maxSteps))
    if (!(limit > 0)) return []
    const afterAnchorCreatedAt =
      afterSequence === undefined
        ? undefined
        : this.database
            .select({ createdAt: sessionCheckpoints.createdAt })
            .from(sessionCheckpoints)
            .where(
              and(currentCheckpoints(sessionId), eq(sessionCheckpoints.sequence, afterSequence)),
            )
            .get()?.createdAt
    const steps: HistoricalStep[] = []
    for (const row of this.recentChangeSteps(sessionId, limit, undefined, upToSequence)) {
      if (afterSequence !== undefined) {
        if (row.post_sequence === null) {
          // Keep a missing post image as a stop marker so tracing cannot jump to the baseline.
          const inEpoch =
            row.pre_sequence !== null
              ? row.pre_sequence >= afterSequence
              : afterAnchorCreatedAt !== undefined &&
                (row.finalizedAt ?? row.createdAt) >= afterAnchorCreatedAt
          if (inEpoch) steps.push(toChangeStep(row, afterSequence))
          break
        }
        if (
          row.post_sequence <= afterSequence ||
          (row.pre_sequence !== null && row.pre_sequence < afterSequence)
        )
          break
      }
      steps.push(toChangeStep(row, afterSequence))
    }
    if (!steps.length) return []
    const files = this.database
      .select({
        changeSetId: workspaceFileChanges.changeSetId,
        path: workspaceFileChanges.path,
        previousPath: workspaceFileChanges.previousPath,
        kind: workspaceFileChanges.kind,
        undone: workspaceFileChanges.undone,
      })
      .from(workspaceFileChanges)
      .where(
        inArray(
          workspaceFileChanges.changeSetId,
          steps.map((step) => step.changeSetId),
        ),
      )
      .limit(steps.length * WORKSPACE_CHANGE_FILES)
      .all()
    const byStep = Map.groupBy(files, (file) => file.changeSetId)
    return steps.map((step) => ({ step, files: byStep.get(step.changeSetId) ?? [] }))
  }

  listSessionChangeSteps(input: SessionChangeStepsListInput): SessionChangeStepsPage {
    const { sessionId, cursor } = sessionChangeStepsListInputSchema.parse(input)
    const rows = this.recentChangeSteps(sessionId, SESSION_CHANGE_STEPS_PAGE_ITEMS + 1, cursor)
    const page: SessionChangeStepsPage = { sessionId, steps: [], nextCursor: null }
    let stepsBytes = 0
    for (const row of rows) {
      if (page.steps.length === SESSION_CHANGE_STEPS_PAGE_ITEMS) break
      const step = toChangeStep(row)
      if (step.state === 'undone') continue
      const nextCursor =
        page.steps.length + 1 < rows.length ? { createdAt: row.createdAt, rowId: row.rid } : null
      stepsBytes += Buffer.byteLength(JSON.stringify(step)) + (page.steps.length ? 1 : 0)
      const envelopeBytes = Buffer.byteLength(JSON.stringify({ sessionId, steps: [], nextCursor }))
      if (stepsBytes + envelopeBytes > WORKSPACE_CHANGES_PAGE_BYTES) {
        if (!page.steps.length) throw new Error('Session change step exceeds the page byte limit.')
        break
      }
      page.steps.push(step)
      page.nextCursor = nextCursor
    }
    return sessionChangeStepsPageSchema.parse(page)
  }

  listCheckpointsPage(
    sessionId: string,
    afterSequence?: number,
  ): { checkpoints: SessionCheckpoint[]; nextSequence: number | null } {
    const rows = this.database
      .select()
      .from(sessionCheckpoints)
      .where(
        and(
          currentCheckpoints(sessionId),
          afterSequence === undefined ? undefined : gt(sessionCheckpoints.sequence, afterSequence),
        ),
      )
      .orderBy(asc(sessionCheckpoints.sequence))
      .limit(SESSION_CHECKPOINT_PAGE_ITEMS + 1)
      .all()
    const hasMore = rows.length > SESSION_CHECKPOINT_PAGE_ITEMS
    const checkpoints = rows.slice(0, SESSION_CHECKPOINT_PAGE_ITEMS).map(toPublicSessionCheckpoint)
    return {
      checkpoints,
      nextSequence: hasMore ? (checkpoints.at(-1)?.sequence ?? null) : null,
    }
  }

  findBaselineCheckpoint(
    sessionId: string,
    root?: CheckpointRoot,
    upToSequence?: number,
  ): SessionCheckpointRecord | undefined {
    const result = this.resolveSessionEpochBaseline(sessionId, root, upToSequence)
    return result.status === 'ok' ? result.checkpoint : undefined
  }

  resolveSessionEpochBaseline(
    sessionId: string,
    root?: CheckpointRoot,
    upToSequence?: number,
  ):
    | { status: 'ok'; checkpoint: SessionCheckpointRecord; reanchored: boolean }
    | { status: 'empty' }
    | { status: 'unavailable'; reason: string } {
    const session = this.database
      .select({ generation: sessions.workspaceGeneration })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (!session) return { status: 'empty' }
    const identity = root ?? this.findLatestCheckpoint(sessionId, { excludeProtective: true })
    if (!identity) return { status: 'empty' }
    const { rootDevice, rootInode } = identity
    const events = this.database
      .select({ payload: sql<string>`substr(${agentEventJournal.payload},1,4096)` })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.sessionId, sessionId),
          eq(
            agentEventJournal.runId,
            epochJournalRunId(sessionId, session.generation, rootDevice, rootInode),
          ),
          eq(agentEventJournal.eventType, EPOCH_EVENT),
        ),
      )
      .orderBy(desc(agentEventJournal.sequence))
      .limit(upToSequence === undefined ? 1 : 128)
      .all()
    if (events.length) {
      const unavailable = {
        status: 'unavailable',
        reason: 'The current Session baseline checkpoint is no longer available.',
      } as const
      for (const event of events) {
        let fact: unknown
        try {
          fact = JSON.parse(event.payload)
        } catch {
          continue
        }
        if (
          !fact ||
          typeof fact !== 'object' ||
          !('version' in fact) ||
          fact.version !== 1 ||
          !('checkpointSequence' in fact) ||
          typeof fact.checkpointSequence !== 'number' ||
          (upToSequence !== undefined && fact.checkpointSequence > upToSequence)
        )
          continue
        if (
          !(
            'checkpointId' in fact &&
            'headCommitOid' in fact &&
            'workspaceGeneration' in fact &&
            'rootDevice' in fact &&
            'rootInode' in fact
          ) ||
          typeof fact.checkpointId !== 'string' ||
          fact.workspaceGeneration !== session.generation ||
          fact.rootDevice !== rootDevice ||
          fact.rootInode !== rootInode
        )
          return unavailable
        const cp = this.findCheckpoint(sessionId, fact.checkpointId)
        if (
          !cp ||
          cp.kind === 'protective_restore' ||
          (cp.workspaceGeneration ?? 0) !== session.generation ||
          cp.sequence !== fact.checkpointSequence ||
          cp.headCommitOid !== fact.headCommitOid ||
          cp.rootDevice !== rootDevice ||
          cp.rootInode !== rootInode
        )
          return unavailable
        return { status: 'ok', checkpoint: cp, reanchored: true }
      }
      return unavailable
    }

    // Older sessions have no epoch facts. Infer only discontinuities visible in retained snapshots.
    const scope = rootDevice && rootInode ? { rootDevice, rootInode } : undefined
    const rows = this.database
      .select({
        id: sessionCheckpoints.id,
        kind: sessionCheckpoints.kind,
        sequence: sessionCheckpoints.sequence,
        treeOid: sessionCheckpoints.treeOid,
        headCommitOid: sessionCheckpoints.headCommitOid,
        incomplete: sessionCheckpoints.incomplete,
        skipped: sql<number>`${sessionCheckpoints.skippedPathsJson} <> '[]'`,
      })
      .from(sessionCheckpoints)
      .where(
        and(
          currentCheckpoints(sessionId, scope),
          upToSequence === undefined ? undefined : lte(sessionCheckpoints.sequence, upToSequence),
          ne(sessionCheckpoints.kind, 'protective_restore'),
        ),
      )
      .orderBy(desc(sessionCheckpoints.sequence))
      .limit(128)
      .all()
      .toReversed()
    let anchor = rows.find((row) => row.kind === 'task_baseline') ?? rows[0]
    if (!anchor) return { status: 'empty' }
    let reanchored = false
    let prev: (typeof rows)[number] | undefined
    for (const curr of rows) {
      // Legacy NULL can mean missing metadata. Compare consecutive known HEADs only.
      if (curr.headCommitOid === null) continue
      if (
        curr.sequence > anchor.sequence &&
        prev &&
        prev.headCommitOid !== curr.headCommitOid &&
        (prev.treeOid !== curr.treeOid ||
          prev.incomplete ||
          curr.incomplete ||
          prev.skipped ||
          curr.skipped)
      ) {
        anchor = curr
        reanchored = true
      }
      prev = curr
    }
    const checkpoint = this.findCheckpoint(sessionId, anchor.id)
    return checkpoint ? { status: 'ok', checkpoint, reanchored } : { status: 'empty' }
  }

  findLatestCheckpoint(
    sessionId: string,
    options?: { excludeProtective?: boolean; root?: CheckpointRoot },
  ): SessionCheckpointRecord | undefined {
    const row = this.database
      .select()
      .from(sessionCheckpoints)
      .where(
        and(
          currentCheckpoints(sessionId, options?.root),
          options?.excludeProtective
            ? ne(sessionCheckpoints.kind, 'protective_restore')
            : undefined,
        ),
      )
      .orderBy(desc(sessionCheckpoints.sequence))
      .limit(1)
      .get()
    return row ? WorkspaceChangesRepository.toCheckpointRecord(row) : undefined
  }

  /**
   * Returns the latest non-incomplete, zero-skipped-paths checkpoint `treeOid` matching the exact
   * physical `(rootDevice, rootInode)` — preferring the current Session, then falling back to any
   * sibling Session on the same checkout.
   */
  findLatestCompleteSeedTreeOid(input: {
    projectId: string
    sessionId: string
    rootDevice: string
    rootInode: string
  }): string | undefined {
    if (!input.rootDevice || !input.rootInode) return undefined
    const common = and(
      eq(sessionCheckpoints.rootDevice, input.rootDevice),
      eq(sessionCheckpoints.rootInode, input.rootInode),
      eq(sessionCheckpoints.incomplete, false),
      eq(sessionCheckpoints.skippedPathsJson, '[]'),
    )
    const ownRow = this.database
      .select({ treeOid: sessionCheckpoints.treeOid })
      .from(sessionCheckpoints)
      .where(and(currentCheckpoints(input.sessionId), common))
      .orderBy(desc(sessionCheckpoints.sequence))
      .limit(1)
      .get()
    if (ownRow) return ownRow.treeOid
    const recentSiblings = this.database
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, input.projectId),
          sql`${sessions.status} <> 'archived'`,
          ne(sessions.id, input.sessionId),
        ),
      )
      .orderBy(desc(sessions.createdAt), desc(sessions.id))
      .limit(16)
      .all()
    for (const sibling of recentSiblings) {
      const siblingRow = this.database
        .select({ treeOid: sessionCheckpoints.treeOid })
        .from(sessionCheckpoints)
        .where(and(currentCheckpoints(sibling.id), common))
        .orderBy(desc(sessionCheckpoints.sequence))
        .limit(1)
        .get()
      if (siblingRow) return siblingRow.treeOid
    }
    return undefined
  }

  private assertPinLimitAvailable(sessionId: string): void {
    const countRow = this.database
      .select({ count: sql<number>`count(*)` })
      .from(sessionCheckpoints)
      .where(and(eq(sessionCheckpoints.sessionId, sessionId), eq(sessionCheckpoints.pinned, true)))
      .get()
    if ((countRow?.count ?? 0) >= SESSION_CHECKPOINT_PINNED_LIMIT) {
      throw new Error(
        `At most ${SESSION_CHECKPOINT_PINNED_LIMIT} checkpoints can be pinned per Session.`,
      )
    }
  }

  setCheckpointPinned(id: string, pinned: boolean): SessionCheckpoint {
    return this.database.transaction(() => {
      const existing = this.database
        .select({ sessionId: sessionCheckpoints.sessionId, pinned: sessionCheckpoints.pinned })
        .from(sessionCheckpoints)
        .where(eq(sessionCheckpoints.id, id))
        .get()
      if (!existing) throw new Error('Session Checkpoint does not exist.')
      if (pinned && !existing.pinned) {
        this.assertPinLimitAvailable(existing.sessionId)
      }
      const updated = this.database
        .update(sessionCheckpoints)
        .set({ pinned })
        .where(eq(sessionCheckpoints.id, id))
        .returning()
        .get()
      if (!updated) throw new Error('Session Checkpoint does not exist.')
      return toPublicSessionCheckpoint(updated)
    })
  }

  /** Lists all tracked checkpoint ref names for a Session (used for bounded orphan ref cleanup under lock). */
  listSessionCheckpointRefNames(sessionId: string): Set<string> {
    const rows = this.database
      .select({ refName: sessionCheckpoints.refName })
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, sessionId))
      .all()
    return new Set(rows.map((r) => r.refName))
  }

  /**
   * Returns up to `maxBatch` unpinned checkpoints beyond `retention`, ALWAYS protecting (before
   * counting FIFO slots): pinned, earliest baseline, latest protective & non-protective,
   * `extraProtectedIds`, recording/unfinished-restore refs, cross-session forks, and other roots.
   */
  findPrunableCheckpoints(
    sessionId: string,
    retention = SESSION_CHECKPOINT_RETENTION,
    options: {
      maxBatch?: number
      extraProtectedIds?: ReadonlySet<string>
      rootDevice?: string
      rootInode?: string
    } = {},
  ): SessionCheckpointRecord[] {
    const maxBatch = Math.max(1, Math.min(64, options.maxBatch ?? 64))
    const protectedIds = new Set<string>(options.extraProtectedIds)
    const root =
      options.rootDevice && options.rootInode
        ? { rootDevice: options.rootDevice, rootInode: options.rootInode }
        : undefined
    const pickAnchor = (filter: ReturnType<typeof eq>, ascending = false) =>
      this.database
        .select({ id: sessionCheckpoints.id, projectId: sessionCheckpoints.projectId })
        .from(sessionCheckpoints)
        .where(and(currentCheckpoints(sessionId, root), filter))
        .orderBy(ascending ? asc(sessionCheckpoints.sequence) : desc(sessionCheckpoints.sequence))
        .limit(1)
        .get()
    const resolvedEpoch = this.resolveSessionEpochBaseline(sessionId, root)
    const anchors = [
      resolvedEpoch.status === 'ok' && resolvedEpoch.reanchored
        ? resolvedEpoch.checkpoint
        : undefined,
      pickAnchor(eq(sessionCheckpoints.kind, 'task_baseline'), true),
      pickAnchor(eq(sessionCheckpoints.kind, 'protective_restore')),
      pickAnchor(ne(sessionCheckpoints.kind, 'protective_restore')),
    ]
    let projectId: string | undefined
    for (const anchor of anchors) {
      if (!anchor) continue
      protectedIds.add(anchor.id)
      projectId ??= anchor.projectId
    }
    if (!projectId) return []

    const activeRefs = [
      ...this.database
        .select({
          a: workspaceChangeSets.preCheckpointId,
          b: workspaceChangeSets.postCheckpointId,
        })
        .from(workspaceChangeSets)
        .where(
          and(
            eq(workspaceChangeSets.sessionId, sessionId),
            eq(workspaceChangeSets.state, 'recording'),
          ),
        )
        .all(),
      ...this.database
        .select({
          a: workspaceRestoreOps.protectiveCheckpointId,
          b: workspaceRestoreOps.targetCheckpointId,
        })
        .from(workspaceRestoreOps)
        .where(
          and(
            eq(workspaceRestoreOps.sessionId, sessionId),
            ne(workspaceRestoreOps.status, 'completed'),
          ),
        )
        .all(),
    ]
    for (const ref of activeRefs) {
      if (ref.a) protectedIds.add(ref.a)
      if (ref.b) protectedIds.add(ref.b)
    }

    // Pre-seed trees already anchored by pinned or ID-protected checkpoints on this physical root so
    // duplicate ordinary checkpoints with the same Fork-inherited tree still age out via FIFO.
    const anchoredProtectedTrees = new Set<string>()
    const protectedList = [...protectedIds]
    for (const anchorRow of this.database
      .select({
        treeOid: sessionCheckpoints.treeOid,
        rootDevice: sessionCheckpoints.rootDevice,
        rootInode: sessionCheckpoints.rootInode,
      })
      .from(sessionCheckpoints)
      .where(
        and(
          eq(sessionCheckpoints.sessionId, sessionId),
          or(
            eq(sessionCheckpoints.pinned, true),
            protectedList.length > 0 ? inArray(sessionCheckpoints.id, protectedList) : undefined,
          ),
        ),
      )
      .all()) {
      if (
        matchesPhysicalRoot(
          anchorRow.rootDevice,
          anchorRow.rootInode,
          options.rootDevice,
          options.rootInode,
        )
      ) {
        anchoredProtectedTrees.add(anchorRow.treeOid)
      }
    }

    const prunable: SessionCheckpointRecord[] = []
    const checkedTrees = new Map<string, boolean>()
    const PAGE_SIZE = 128
    let cursorSequence: number | undefined
    let keptUnprotected = 0
    let keptProtective = 0
    const extraProtectiveSlots = Math.max(0, PROTECTIVE_CHECKPOINT_RETENTION - 1)

    for (let page = 0; page < 64 && prunable.length < maxBatch; page += 1) {
      const rows = this.database
        .select()
        .from(sessionCheckpoints)
        .where(
          and(
            currentCheckpoints(sessionId),
            eq(sessionCheckpoints.pinned, false),
            cursorSequence === undefined
              ? undefined
              : lt(sessionCheckpoints.sequence, cursorSequence),
          ),
        )
        .orderBy(desc(sessionCheckpoints.sequence))
        .limit(PAGE_SIZE)
        .all()
      if (rows.length === 0) break
      cursorSequence = rows.at(-1)!.sequence

      const matchingRows = rows.filter((r) =>
        matchesPhysicalRoot(r.rootDevice, r.rootInode, options.rootDevice, options.rootInode),
      )
      const uncachedTrees = [
        ...new Set(
          matchingRows
            .filter(
              (r) =>
                !protectedIds.has(r.id) &&
                !anchoredProtectedTrees.has(r.treeOid) &&
                !checkedTrees.has(r.treeOid),
            )
            .map((r) => r.treeOid),
        ),
      ]
      if (uncachedTrees.length > 0) {
        const referenced = new Set<string>()
        // Protect cross-session tree anchors ONLY for Fork-inherited history or in-flight/recovery
        // work on the SAME physical root; ordinary settled Sessions age out independently.
        for (const col of [
          workspaceChangeSets.preTreeOid,
          workspaceChangeSets.postTreeOid,
        ] as const) {
          for (const hit of this.database
            .select({
              oid: col,
              rootDevice: workspaceChangeSets.rootDevice,
              rootInode: workspaceChangeSets.rootInode,
            })
            .from(workspaceChangeSets)
            .where(
              and(
                eq(workspaceChangeSets.projectId, projectId),
                ne(workspaceChangeSets.sessionId, sessionId),
                inArray(col, uncachedTrees),
                or(
                  inArray(workspaceChangeSets.state, ['recording', 'recovery_required']),
                  FORKED_SET_SQL,
                ),
              ),
            )
            .all()) {
            if (
              hit.oid &&
              matchesPhysicalRoot(
                hit.rootDevice,
                hit.rootInode,
                options.rootDevice,
                options.rootInode,
              )
            ) {
              referenced.add(hit.oid)
            }
          }
        }
        for (const oid of uncachedTrees) checkedTrees.set(oid, referenced.has(oid))
      }

      for (const row of matchingRows) {
        if (protectedIds.has(row.id)) {
          anchoredProtectedTrees.add(row.treeOid)
          continue
        }
        if (row.kind === 'protective_restore') {
          if (keptProtective < extraProtectiveSlots) {
            keptProtective += 1
            anchoredProtectedTrees.add(row.treeOid)
            continue
          }
        } else if (keptUnprotected < retention) {
          keptUnprotected += 1
          anchoredProtectedTrees.add(row.treeOid)
          continue
        }
        if (checkedTrees.get(row.treeOid) && !anchoredProtectedTrees.has(row.treeOid)) {
          // Keep ONE deterministic newest representative per cross-session protected tree so
          // duplicate ordinary checkpoints with the same tree still age out cleanly.
          anchoredProtectedTrees.add(row.treeOid)
          continue
        }
        prunable.push(WorkspaceChangesRepository.toCheckpointRecord(row))
        if (prunable.length >= maxBatch) break
      }
      if (rows.length < PAGE_SIZE) break
    }
    return prunable
  }

  /** Deletes pruned checkpoints in chunks, degrading unanchored change sets and bumping affected revisions. */
  deleteCheckpoints(ids: string[]): WorkspaceChangeSet[] {
    if (ids.length === 0) return []
    const affectedIds = new Set<string>()
    this.database.transaction(() => {
      const deleting: Array<{
        projectId: string
        sessionId: string
        treeOid: string
        rootDevice: string | null
        rootInode: string | null
      }> = []
      const directSets = new Map<string, Partial<typeof workspaceChangeSets.$inferInsert>>()
      for (const chunk of chunked(ids)) {
        deleting.push(
          ...this.database
            .select({
              projectId: sessionCheckpoints.projectId,
              sessionId: sessionCheckpoints.sessionId,
              treeOid: sessionCheckpoints.treeOid,
              rootDevice: sessionCheckpoints.rootDevice,
              rootInode: sessionCheckpoints.rootInode,
            })
            .from(sessionCheckpoints)
            .where(inArray(sessionCheckpoints.id, chunk))
            .all(),
        )
        for (const r of this.database
          .select({
            id: workspaceChangeSets.id,
            state: workspaceChangeSets.state,
            reason: workspaceChangeSets.undoUnavailableReason,
            code: workspaceChangeSets.undoUnavailableCode,
            forked: FORKED_SET_SQL,
          })
          .from(workspaceChangeSets)
          .where(
            or(
              inArray(workspaceChangeSets.preCheckpointId, chunk),
              inArray(workspaceChangeSets.postCheckpointId, chunk),
            ),
          )
          .all()) {
          // ON DELETE SET NULL removes at least one of these exact checkpoint identities.
          const lostIdentity = !r.forked && (r.state === 'ready' || r.state === 'mixed')
          directSets.set(
            r.id,
            lostIdentity
              ? {
                  state: 'mixed',
                  undoUnavailableReason: r.reason ?? AGED_OUT_REASON,
                  undoUnavailableCode: r.code ?? 'snapshot_aged_out',
                }
              : {},
          )
        }
      }
      if (deleting.length === 0) return
      for (const chunk of chunked(ids)) {
        this.database.delete(sessionCheckpoints).where(inArray(sessionCheckpoints.id, chunk)).run()
      }

      const byProject = new Map<
        string,
        {
          projectId: string
          trees: Map<string, Array<{ rootDevice: string | null; rootInode: string | null }>>
        }
      >()
      for (const row of deleting) {
        let bucket = byProject.get(row.projectId)
        if (!bucket) {
          bucket = { projectId: row.projectId, trees: new Map() }
          byProject.set(row.projectId, bucket)
        }
        let roots = bucket.trees.get(row.treeOid)
        if (!roots) {
          roots = []
          bucket.trees.set(row.treeOid, roots)
        }
        if (!roots.some((r) => r.rootDevice === row.rootDevice && r.rootInode === row.rootInode)) {
          roots.push({ rootDevice: row.rootDevice, rootInode: row.rootInode })
        }
      }
      const degradedIds = new Set<string>()
      for (const { projectId, trees } of byProject.values()) {
        const treeList = [...trees.keys()]
        const survivingAnchors = new Map<
          string,
          Array<{ rootDevice: string | null; rootInode: string | null }>
        >()
        for (const chunk of chunked(treeList)) {
          for (const r of this.database
            .select({
              oid: sessionCheckpoints.treeOid,
              rootDevice: sessionCheckpoints.rootDevice,
              rootInode: sessionCheckpoints.rootInode,
            })
            .from(sessionCheckpoints)
            .where(
              and(
                eq(sessionCheckpoints.projectId, projectId),
                inArray(sessionCheckpoints.treeOid, chunk),
              ),
            )
            .all()) {
            let list = survivingAnchors.get(r.oid)
            if (!list) {
              list = []
              survivingAnchors.set(r.oid, list)
            }
            list.push({ rootDevice: r.rootDevice, rootInode: r.rootInode })
          }
        }
        const treeLostAnchorForRoot = (
          oid: string | null,
          rootDevice: string | null,
          rootInode: string | null,
        ): boolean => {
          if (!oid) return false
          const deletedRoots = trees.get(oid)
          if (
            !deletedRoots ||
            !deletedRoots.some((dr) =>
              matchesPhysicalRoot(rootDevice, rootInode, dr.rootDevice, dr.rootInode),
            )
          ) {
            return false
          }
          const survivors = survivingAnchors.get(oid) ?? []
          return !survivors.some((sr) =>
            matchesPhysicalRoot(rootDevice, rootInode, sr.rootDevice, sr.rootInode),
          )
        }
        for (const chunk of chunked(treeList)) {
          for (const setRow of this.database
            .select({
              id: workspaceChangeSets.id,
              state: workspaceChangeSets.state,
              undoUnavailableReason: workspaceChangeSets.undoUnavailableReason,
              undoUnavailableCode: workspaceChangeSets.undoUnavailableCode,
              rootDevice: workspaceChangeSets.rootDevice,
              rootInode: workspaceChangeSets.rootInode,
              preTreeOid: workspaceChangeSets.preTreeOid,
              postTreeOid: workspaceChangeSets.postTreeOid,
            })
            .from(workspaceChangeSets)
            .where(
              and(
                eq(workspaceChangeSets.projectId, projectId),
                NOT_FORKED_SET_SQL,
                or(
                  inArray(workspaceChangeSets.preTreeOid, chunk),
                  inArray(workspaceChangeSets.postTreeOid, chunk),
                ),
              ),
            )
            .all()) {
            if (
              setRow.state === 'undone' ||
              setRow.state === 'recovery_required' ||
              degradedIds.has(setRow.id)
            ) {
              continue
            }
            const lostPre = treeLostAnchorForRoot(
              setRow.preTreeOid,
              setRow.rootDevice,
              setRow.rootInode,
            )
            const lostPost = treeLostAnchorForRoot(
              setRow.postTreeOid,
              setRow.rootDevice,
              setRow.rootInode,
            )
            if (!lostPre && !lostPost) continue
            degradedIds.add(setRow.id)
            this.bumpChangeSet(setRow.id, {
              state: 'mixed',
              undoUnavailableReason: setRow.undoUnavailableReason ?? AGED_OUT_REASON,
              undoUnavailableCode: setRow.undoUnavailableCode ?? 'snapshot_aged_out',
            })
            affectedIds.add(setRow.id)
          }
        }
      }
      for (const [setId, fields] of directSets) {
        if (degradedIds.has(setId)) continue
        this.bumpChangeSet(setId, fields)
        affectedIds.add(setId)
      }
    })
    return [...affectedIds].map((id) => this.summary(id))
  }

  // Durable Restore / Undo Operation Intents

  beginRestoreOp(
    input: Omit<
      WorkspaceRestoreOpRecord,
      'id' | 'status' | 'reason' | 'createdAt' | 'updatedAt' | 'changeSetId' | 'targetCheckpointId'
    > & { id?: string; changeSetId?: string | null; targetCheckpointId?: string | null },
  ): WorkspaceRestoreOpRecord {
    const now = new Date().toISOString()
    const targets = [...new Set(input.targets)]
    if (targets.length > WORKSPACE_CHANGE_FILES * 2) {
      throw new Error('Restore operation exceeds the maximum tracked endpoint budget.')
    }
    this.assertSessionInProject(
      input.sessionId,
      input.projectId,
      'Restore operation Session does not belong to this Project.',
    )
    if (input.changeSetId) {
      const setRow = this.find(input.changeSetId)
      if (!setRow || setRow.sessionId !== input.sessionId || setRow.projectId !== input.projectId) {
        throw new Error('Restore operation change set does not belong to this Session.')
      }
    }
    for (const cpId of [input.targetCheckpointId, input.protectiveCheckpointId]) {
      if (!cpId) continue
      const cp = this.findCheckpoint(input.sessionId, cpId)
      if (!cp || cp.sessionId !== input.sessionId || cp.projectId !== input.projectId) {
        throw new Error('Restore operation checkpoint does not belong to this Session.')
      }
    }
    const { targets: _t, ...fields } = input
    const base = {
      ...fields,
      id: input.id ?? randomUUID(),
      changeSetId: input.changeSetId ?? null,
      targetCheckpointId: input.targetCheckpointId ?? null,
      status: 'applying' as const,
      reason: null,
      createdAt: now,
      updatedAt: now,
    }
    this.database
      .insert(workspaceRestoreOps)
      .values({ ...base, targetsJson: JSON.stringify(targets) })
      .run()
    return { ...base, targets }
  }

  /** Removes a restore op that aborted BEFORE the first disk write. */
  cancelRestoreOpBeforeWrite(opId: string): void {
    this.database
      .delete(workspaceRestoreOps)
      .where(and(eq(workspaceRestoreOps.id, opId), eq(workspaceRestoreOps.status, 'applying')))
      .run()
  }

  /**
   * Atomically completes a verified Checkpoint Restore op, writes its audit fact, and optionally
   * clears matching-physical-root recovery barriers in the same SQLite transaction.
   */
  completeCheckpointRestoreOp(input: {
    opId?: string | null
    sessionId: string
    checkpointId: string
    protectiveCheckpointId: string | null
    appliedFileCount: number
    appliedFiles?: ReadonlyArray<{ path: string; action: 'modify' | 'restore' | 'delete' }>
    targetTreeOid: string
    liveTreeOidBefore: string
    resolveRootRecovery?: {
      root: string
      rootDevice?: string | null
      rootInode?: string | null
      clearOrphanedApplying?: boolean
    }
    onCommittedInTransaction?: (
      transaction: Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0],
    ) => void
  }): WorkspaceChangeSet[] {
    if (input.opId) {
      if (input.appliedFileCount < 0) throw new Error('Invalid appliedFileCount.')
    } else if (input.appliedFileCount !== 0 || input.targetTreeOid !== input.liveTreeOidBefore) {
      throw new Error(
        'Completing a Checkpoint Restore with workspace mutations requires an active restore opId.',
      )
    }
    const now = new Date().toISOString()
    const updatedSetIds: string[] = []
    const boundedFiles = (input.appliedFiles ?? [])
      .slice(0, WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT)
      .map((entry) => ({ path: entry.path, action: entry.action }))
    const totalSummaryFiles = Math.max(input.appliedFileCount, input.appliedFiles?.length ?? 0)
    const truncatedFileCount =
      totalSummaryFiles > boundedFiles.length ? totalSummaryFiles - boundedFiles.length : undefined
    this.database.transaction((transaction) => {
      if (input.opId) {
        const status = this.consumeApplyingRestoreOp(transaction, input.opId, {
          kind: 'checkpoint_restore',
          sessionId: input.sessionId,
          targetCheckpointId: input.checkpointId,
          now,
        })
        if (status === 'already_completed') return
      }
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId: `checkpoint_restore:${input.checkpointId}`,
        eventType: 'workspace.checkpoint_restored',
        payload: JSON.stringify({
          workspaceGeneration:
            this.findCheckpoint(input.sessionId, input.checkpointId)?.workspaceGeneration ?? 0,
          ...(input.opId ? { opId: input.opId } : {}),
          checkpointId: input.checkpointId,
          protectiveCheckpointId: input.protectiveCheckpointId,
          appliedFileCount: input.appliedFileCount,
          ...(boundedFiles.length > 0 ? { files: boundedFiles } : {}),
          ...(truncatedFileCount !== undefined ? { truncatedFileCount } : {}),
          targetTreeOid: input.targetTreeOid,
          liveTreeOidBefore: input.liveTreeOidBefore,
          nativeContextPolicy: 'workspace_files_only',
        }),
        createdAt: now,
      })
      if (input.resolveRootRecovery) {
        updatedSetIds.push(
          ...this.resolveRecoveryForRootTx(
            input.resolveRootRecovery.root,
            input.resolveRootRecovery.rootDevice,
            input.resolveRootRecovery.rootInode,
            now,
            {
              clearOrphanedApplying: Boolean(input.resolveRootRecovery.clearOrphanedApplying),
              excludeOpId: input.opId ?? undefined,
            },
          ),
        )
      }
      if (input.appliedFileCount > 0) {
        input.onCommittedInTransaction?.(transaction)
      }
    })
    return updatedSetIds.map((id) => this.summary(id))
  }

  /**
   * Atomically completes a verified Hunk/File Reject op, writes its `workspace.hunk_rejected`
   * audit event, and runs the optional post-commit transaction callback (e.g. re-anchoring
   * unqueued file draft comments and invalidating accepted `/review` state).
   */
  completeHunkRejectOp<T = void>(input: {
    opId: string
    sessionId: string
    filePath: string
    scopeKey: string
    hunkKey?: string | undefined
    protectiveCheckpointId: string | null
    onCommittedInTransaction?: (
      transaction: Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0],
      now: string,
    ) => T
  }): T | undefined {
    const now = new Date().toISOString()
    let callbackResult: T | undefined
    this.database.transaction((transaction) => {
      const status = this.consumeApplyingRestoreOp(transaction, input.opId, {
        kind: 'hunk_reject',
        sessionId: input.sessionId,
        now,
      })
      if (status === 'already_completed') return
      const session = transaction
        .select({ workspaceGeneration: sessions.workspaceGeneration })
        .from(sessions)
        .where(eq(sessions.id, input.sessionId))
        .get()
      if (!session) throw new Error('The Hunk Reject Session is unavailable.')
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId: `hunk_reject:${input.opId}`,
        eventType: 'workspace.hunk_rejected',
        payload: JSON.stringify({
          workspaceGeneration: session.workspaceGeneration,
          opId: input.opId,
          scopeKey: input.scopeKey,
          ...(input.hunkKey ? { hunkKey: input.hunkKey } : {}),
          protectiveCheckpointId: input.protectiveCheckpointId,
          appliedFileCount: 1,
          files: [{ path: input.filePath, action: 'hunk_reject' }],
        }),
        createdAt: now,
      })
      callbackResult = input.onCommittedInTransaction?.(transaction, now)
    })
    return callbackResult
  }

  /** Marks an in-progress restore/undo op recovery_required (and its changeSet if undo) after partial writes. */
  markRestoreOpRecoveryRequired(opId: string, reason: string): WorkspaceChangeSet | undefined {
    const sanitized = WorkspaceChangesRepository.reason(reason)
    const now = new Date().toISOString()
    let updatedChangeSetId: string | null = null
    this.database.transaction(() => {
      const op = this.database
        .select()
        .from(workspaceRestoreOps)
        .where(eq(workspaceRestoreOps.id, opId))
        .get()
      if (!op || op.status === 'completed') return
      this.database
        .update(workspaceRestoreOps)
        .set({ status: 'recovery_required', reason: sanitized, updatedAt: now })
        .where(eq(workspaceRestoreOps.id, opId))
        .run()
      if (op.changeSetId) {
        const setRow = this.find(op.changeSetId)
        if (setRow && setRow.state !== 'undone') {
          this.bumpChangeSet(op.changeSetId, {
            state: 'recovery_required',
            undoUnavailableReason: setRow.undoUnavailableReason ?? sanitized,
            undoUnavailableCode:
              setRow.undoUnavailableCode ?? (sanitized ? 'snapshot_unavailable' : null),
          })
          updatedChangeSetId = op.changeSetId
        }
      }
    })
    return updatedChangeSetId ? this.summary(updatedChangeSetId) : undefined
  }

  /** Reconciles any `applying` restore ops left by a crash into `recovery_required` on startup (zero disk writes). */
  reconcileInterruptedRestoreOps(): WorkspaceChangeSet[] {
    const reason = `${INTERRUPTED_RESTORE_PREFIX} before Pact exited. Inspect workspace files or restore from the protective checkpoint.`
    return this.database
      .select({ id: workspaceRestoreOps.id })
      .from(workspaceRestoreOps)
      .where(eq(workspaceRestoreOps.status, 'applying'))
      .all()
      .flatMap((op) => {
        const updated = this.markRestoreOpRecoveryRequired(op.id, reason)
        return updated ? [updated] : []
      })
  }

  /** Clears matching-identity root recovery_required ops/change sets (excluding frozen Fork history). */
  resolveRecoveryForRoot(
    root: string,
    rootDevice?: string | null,
    rootInode?: string | null,
    options?: { clearOrphanedApplying?: boolean },
  ): WorkspaceChangeSet[] {
    const now = new Date().toISOString()
    let updatedSetIds: string[] = []
    this.database.transaction(() => {
      updatedSetIds = this.resolveRecoveryForRootTx(root, rootDevice, rootInode, now, options)
    })
    return updatedSetIds.map((id) => this.summary(id))
  }

  private resolveRecoveryForRootTx(
    root: string,
    rootDevice: string | null | undefined,
    rootInode: string | null | undefined,
    now: string,
    options?: { clearOrphanedApplying?: boolean; excludeOpId?: string | undefined },
  ): string[] {
    const updatedSetIds: string[] = []
    const resolvedReasons = new Map<string, Set<string>>()
    const matches = (r: { rootDevice: string | null; rootInode: string | null }) =>
      matchesPhysicalRoot(r.rootDevice, r.rootInode, rootDevice, rootInode)
    const ops = this.database
      .select({
        id: workspaceRestoreOps.id,
        changeSetId: workspaceRestoreOps.changeSetId,
        rootDevice: workspaceRestoreOps.rootDevice,
        rootInode: workspaceRestoreOps.rootInode,
        reason: workspaceRestoreOps.reason,
      })
      .from(workspaceRestoreOps)
      .where(
        and(
          eq(workspaceRestoreOps.root, root),
          options?.clearOrphanedApplying
            ? ne(workspaceRestoreOps.status, 'completed')
            : eq(workspaceRestoreOps.status, 'recovery_required'),
        ),
      )
      .all()
    for (const op of ops) {
      if (op.id === options?.excludeOpId || !matches(op)) continue
      if (op.changeSetId && op.reason !== null) {
        const reasons = resolvedReasons.get(op.changeSetId) ?? new Set<string>()
        reasons.add(op.reason)
        resolvedReasons.set(op.changeSetId, reasons)
      }
      this.database
        .update(workspaceRestoreOps)
        .set({
          status: 'completed',
          reason: op.reason ?? 'Resolved by a later Checkpoint Restore.',
          updatedAt: now,
        })
        .where(eq(workspaceRestoreOps.id, op.id))
        .run()
    }
    const sets = this.database
      .select()
      .from(workspaceChangeSets)
      .where(
        and(
          eq(workspaceChangeSets.root, root),
          eq(workspaceChangeSets.state, 'recovery_required'),
          NOT_FORKED_SET_SQL,
        ),
      )
      .all()
    for (const setRow of sets) {
      if (!matches(setRow)) continue
      const stats = aggregateWorkspaceFileStats(this.database, setRow.id)
      let { undoUnavailableReason, undoUnavailableCode } = setRow
      if (
        undoUnavailableReason !== null &&
        undoUnavailableCode === 'snapshot_unavailable' &&
        undoUnavailableReason !== CROSS_HEAD_UNDO_UNAVAILABLE_REASON &&
        (resolvedReasons.get(setRow.id)?.has(undoUnavailableReason) ||
          undoUnavailableReason.startsWith(INTERRUPTED_RESTORE_PREFIX))
      ) {
        undoUnavailableReason = null
        undoUnavailableCode = null
      }
      if (undoUnavailableReason === null) {
        // Recovery projects historical metadata. Undo separately verifies distinct IDs, trees and refs.
        const resolve = (id: string | null) => {
          const cp = id && this.findCheckpoint(setRow.sessionId, id)
          return cp &&
            cp.projectId === setRow.projectId &&
            (cp.workspaceGeneration ?? 0) === setRow.workspaceGeneration &&
            matchesPhysicalRoot(
              cp.rootDevice,
              cp.rootInode,
              rootDevice ?? setRow.rootDevice,
              rootInode ?? setRow.rootInode,
            )
            ? cp
            : undefined
        }
        const pre = resolve(setRow.preCheckpointId)
        const post = resolve(setRow.postCheckpointId)
        if (!pre || !post || !setRow.preTreeOid || !setRow.postTreeOid) {
          undoUnavailableReason = AGED_OUT_REASON
          undoUnavailableCode = 'snapshot_aged_out'
        } else if (pre.headCommitOid !== post.headCommitOid) {
          undoUnavailableReason = CROSS_HEAD_UNDO_UNAVAILABLE_REASON
          undoUnavailableCode = 'snapshot_unavailable'
        }
      }
      const nextState =
        stats.visibleCount > 0 && stats.notUndoneVisibleCount === 0
          ? ('undone' as const)
          : undoUnavailableReason === null && stats.undoableCount === stats.notUndoneVisibleCount
            ? ('ready' as const)
            : ('mixed' as const)
      this.bumpChangeSet(setRow.id, {
        state: nextState,
        undoUnavailableReason,
        undoUnavailableCode,
      })
      updatedSetIds.push(setRow.id)
    }
    return updatedSetIds
  }

  // Per-Round Workspace Change Sets

  begin(input: {
    overlapped?: boolean
    runId: string
    sessionId: string
    projectId: string
    agentId: RuntimeAgentId
    root: string
    rootDevice?: string | null
    rootInode?: string | null
    preCheckpointId: string | null
    preTreeOid: string | null
  }): WorkspaceChangeSet {
    const run = this.database
      .select({
        sessionId: agentRuns.sessionId,
        agentId: agentRuns.agentId,
        workspaceGeneration: agentRuns.workspaceGeneration,
        current: sessions.workspaceGeneration,
        projectId: sessions.projectId,
      })
      .from(agentRuns)
      .innerJoin(sessions, eq(agentRuns.sessionId, sessions.id))
      .where(eq(agentRuns.id, input.runId))
      .get()
    if (
      !run ||
      run.sessionId !== input.sessionId ||
      run.projectId !== input.projectId ||
      run.workspaceGeneration !== run.current ||
      run.agentId !== input.agentId
    ) {
      throw new Error('Workspace changes do not belong to this Agent Run.')
    }
    if (!input.root || input.root.length > 4096) throw new Error('Invalid workspace root path.')
    const validatedPreTreeOid =
      input.preTreeOid === null ? null : gitOidSchema.parse(input.preTreeOid)
    const previous = this.find(input.runId)
    if (previous) {
      if (
        previous.root !== input.root ||
        !matchesPhysicalRoot(
          previous.rootDevice,
          previous.rootInode,
          input.rootDevice,
          input.rootInode,
        )
      ) {
        throw new Error('Workspace change root cannot be replaced.')
      }
      return this.summary(input.runId)
    }
    const changeSet = workspaceChangeSetSchema.parse({
      workspaceGeneration: run.workspaceGeneration,
      id: input.runId,
      runId: input.runId,
      sessionId: input.sessionId,
      projectId: input.projectId,
      agentId: input.agentId,
      state: 'recording',
      preCheckpointId: input.preCheckpointId,
      postCheckpointId: null,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      undoUnavailableCode: input.overlapped ? 'concurrent_write_overlap' : null,
      undoUnavailableReason: input.overlapped
        ? WorkspaceChangesRepository.CONCURRENT_OVERLAP_REASON
        : null,
      createdAt: new Date().toISOString(),
      finalizedAt: null,
    })
    this.database
      .insert(workspaceChangeSets)
      .values({
        ...changeSet,
        effectsUncertain: input.overlapped ?? false,
        root: input.root,
        rootDevice: input.rootDevice ?? null,
        rootInode: input.rootInode ?? null,
        preTreeOid: validatedPreTreeOid,
        postTreeOid: null,
      })
      .run()
    return this.summary(input.runId)
  }

  /** Atomically replaces a recording round's file list from a Git tree diff and finalizes it. */
  settle(input: {
    id: string
    postCheckpointId: string | null
    postTreeOid: string | null
    files: PersistedWorkspaceFileChange[]
    undoUnavailableReason?: string | null
    undoUnavailableCode?: WorkspaceUndoUnavailableCode | null
    effectsUncertain?: boolean
  }): WorkspaceChangeSet {
    if (input.files.length > WORKSPACE_CHANGE_FILES) {
      throw new Error('Workspace changes exceed the round file limit.')
    }
    const parsedFiles = input.files.map(({ beforeBlobOid, afterBlobOid, ...pub }) => ({
      ...workspaceFileChangeSchema.parse(pub),
      beforeBlobOid: beforeBlobOid === null ? null : gitOidSchema.parse(beforeBlobOid),
      afterBlobOid: afterBlobOid === null ? null : gitOidSchema.parse(afterBlobOid),
    }))
    const validatedPostTreeOid =
      input.postTreeOid === null ? null : gitOidSchema.parse(input.postTreeOid)
    const roundWideReason = WorkspaceChangesRepository.reason(
      input.undoUnavailableReason ?? undefined,
    )
    this.database.transaction(() => {
      const current = this.require(input.id)
      const hasPublishedRunSummary = this.recordingRun(current.runId)?.summary != null
      if (current.state !== 'recording' && current.state !== 'recovery_required') {
        if (current.fileCount === 0 && !hasPublishedRunSummary) {
          this.database
            .update(workspaceChangeSets)
            .set({ projectionPending: false })
            .where(
              and(
                eq(workspaceChangeSets.id, input.id),
                eq(workspaceChangeSets.projectionPending, true),
              ),
            )
            .run()
        }
        return
      }
      this.database
        .delete(workspaceFileChanges)
        .where(eq(workspaceFileChanges.changeSetId, input.id))
        .run()
      for (const file of parsedFiles) {
        this.database
          .insert(workspaceFileChanges)
          .values(WorkspaceChangesRepository.fileRow(input.id, file))
          .run()
      }
      const visible = parsedFiles.filter((file) => !file.hidden)
      const stats = aggregateWorkspaceFileStats(this.database, input.id)
      const crossHead = roundWideReason === CROSS_HEAD_UNDO_UNAVAILABLE_REASON
      const effectiveReason = crossHead
        ? roundWideReason
        : (current.undoUnavailableReason ?? roundWideReason)
      const nextState =
        current.state === 'recovery_required'
          ? ('recovery_required' as const)
          : stats.visibleCount > 0 && stats.notUndoneVisibleCount === 0
            ? ('undone' as const)
            : effectiveReason === null && stats.undoableCount === stats.notUndoneVisibleCount
              ? ('ready' as const)
              : ('mixed' as const)
      this.bumpChangeSet(input.id, {
        postCheckpointId: input.postCheckpointId,
        postTreeOid: validatedPostTreeOid,
        state: nextState,
        fileCount: visible.length,
        additions: visible.reduce((total, file) => total + (file.additions ?? 0), 0),
        deletions: visible.reduce((total, file) => total + (file.deletions ?? 0), 0),
        undoUnavailableReason: nextState === 'undone' ? null : effectiveReason,
        undoUnavailableCode:
          nextState === 'undone' || effectiveReason === null
            ? null
            : crossHead
              ? 'snapshot_unavailable'
              : (current.undoUnavailableCode ??
                input.undoUnavailableCode ??
                'snapshot_unavailable'),
        effectsUncertain: Boolean(current.effectsUncertain || input.effectsUncertain),
        finalizedAt: current.finalizedAt ?? new Date().toISOString(),
        projectionPending:
          stats.visibleCount > 0 || nextState === 'recovery_required' || hasPublishedRunSummary,
      })
    })
    return this.summary(input.id)
  }

  /** Drops an untouched 0-file recording row cleanly so read-only turns leave no ghost change set. */
  discardEmptyRecording(
    id: string,
    reason: 'unchanged' | 'unstarted' | 'head_changed' = 'unchanged',
  ): boolean {
    return this.database.transaction(() => {
      const r = this.find(id)
      if (!r || r.state !== 'recording') return false
      const overlapped = r.undoUnavailableCode === 'concurrent_write_overlap'
      if (r.undoUnavailableReason !== null && !overlapped) return false
      // A peer can mark overlap during preparation. Only proven non-dispatch
      // permits discarding such a baseline, never a verified-unchanged receipt.
      if (
        (r.effectsUncertain || overlapped) &&
        (reason !== 'unstarted' ||
          !this.database.get(sql`
        SELECT 1 FROM agent_runs WHERE id=${r.runId} AND dispatch_phase IN ('not_sent','rejected')
        AND native_turn_id IS NULL AND native_outcome IS NULL AND coalesce(failure_kind,'')<>'unknown_delivery'
        AND (native_effects_state='not_dispatched' OR (native_effects_state='settled'
          AND native_effects_reason IN ('native_turn_not_started','workflow_input_withheld')))`))
      ) {
        return false
      }
      const run = this.recordingRun(r.runId)
      if (run?.summary != null) return false
      // A verified empty Git diff is distinct from a run with no recorder.
      if (reason === 'unchanged' && run?.contextMode === 'brief_on_demand')
        appendAgentEvent(this.database, {
          sessionId: r.sessionId,
          runId: r.runId,
          eventType: 'workspace.unchanged',
          payload: '{}',
          createdAt: new Date().toISOString(),
        })
      this.database.delete(workspaceChangeSets).where(eq(workspaceChangeSets.id, id)).run()
      return true
    })
  }

  observeConcurrentOverlap(id: string): void {
    this.database.run(sql`UPDATE workspace_change_sets SET effects_uncertain=1,
      undo_unavailable_code='concurrent_write_overlap',undo_unavailable_reason=${WorkspaceChangesRepository.CONCURRENT_OVERLAP_REASON},
      projection_pending=1, revision=revision+1 WHERE id=${id} AND state='recording'`)
  }

  observeUncertainEffects(id: string): void {
    this.bumpChangeSet(id, { effectsUncertain: true })
  }

  /** Marks an interrupted recording round finalized on startup without modifying disk. */
  recoverInterruptedRecording(id: string, customReason?: string): WorkspaceChangeSet {
    this.database.transaction(() => {
      const current = this.require(id)
      if (current.state !== 'recording') return
      const reason =
        WorkspaceChangesRepository.reason(customReason) ??
        'This round was interrupted before its closing Git checkpoint could be captured. Use a Session Checkpoint to inspect or restore workspace files.'
      this.bumpChangeSet(id, {
        state: 'mixed',
        projectionPending:
          current.fileCount > 0 ||
          this.recordingRun(current.runId)?.summary != null ||
          Boolean(reason),
        undoUnavailableReason: current.undoUnavailableReason ?? reason,
        undoUnavailableCode: current.undoUnavailableCode ?? 'recording_interrupted',
        finalizedAt: current.finalizedAt ?? new Date().toISOString(),
      })
    })
    return this.summary(id)
  }

  /** Marks specific or all visible files as undone and completes paired restore op atomically. */
  markFilesUndone(
    changeSetId: string,
    targetPaths: string[] | 'all',
    opId?: string,
    appliedPaths?: readonly string[],
  ): WorkspaceChangeSet {
    this.database.transaction((transaction) => {
      const current = this.require(changeSetId)
      const now = new Date().toISOString()
      if (opId) {
        const status = this.consumeApplyingRestoreOp(transaction, opId, {
          kind: 'undo',
          sessionId: current.sessionId,
          changeSetId,
          now,
        })
        if (status === 'already_completed') return
      }
      if (current.state === 'undone') return
      if (current.state !== 'ready' && current.state !== 'mixed') {
        throw new Error('This round cannot complete Undo safely.')
      }
      if (current.undoUnavailableReason !== null) throw new Error(current.undoUnavailableReason)
      if (targetPaths !== 'all' && targetPaths.length === 0) {
        throw new Error('No files were selected for Undo.')
      }
      transaction
        .update(workspaceFileChanges)
        .set({ undone: true })
        .where(
          targetPaths === 'all'
            ? and(
                eq(workspaceFileChanges.changeSetId, changeSetId),
                eq(workspaceFileChanges.hidden, false),
                eq(workspaceFileChanges.undone, false),
              )
            : and(
                eq(workspaceFileChanges.changeSetId, changeSetId),
                inArray(workspaceFileChanges.path, targetPaths),
              ),
        )
        .run()
      const stats = aggregateWorkspaceFileStats(this.database, changeSetId)
      const nextState =
        stats.notUndoneVisibleCount === 0
          ? ('undone' as const)
          : stats.undoableCount === stats.notUndoneVisibleCount
            ? ('ready' as const)
            : ('mixed' as const)
      this.bumpChangeSet(changeSetId, {
        state: nextState,
        undoUnavailableReason: nextState === 'undone' ? null : current.undoUnavailableReason,
        undoUnavailableCode: nextState === 'undone' ? null : current.undoUnavailableCode,
        finalizedAt: current.finalizedAt ?? now,
      })
      if (appliedPaths && appliedPaths.length > 0) {
        const uniquePaths = [...new Set(appliedPaths)]
        const boundedFiles = uniquePaths
          .slice(0, WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT)
          .map((path) => ({ path, action: 'undo' as const }))
        const truncatedFileCount =
          uniquePaths.length > boundedFiles.length
            ? uniquePaths.length - boundedFiles.length
            : undefined
        appendAgentEvent(transaction, {
          sessionId: current.sessionId,
          runId: `round_undo:${changeSetId}`,
          eventType: 'workspace.round_undone',
          payload: JSON.stringify({
            workspaceGeneration: current.workspaceGeneration ?? 0,
            ...(opId ? { opId } : {}),
            changeSetId,
            appliedFileCount: uniquePaths.length,
            files: boundedFiles,
            ...(truncatedFileCount !== undefined ? { truncatedFileCount } : {}),
          }),
          createdAt: now,
        })
      }
    })
    return this.summary(changeSetId)
  }

  summary(id: string): WorkspaceChangeSet {
    const row = this.database
      .select()
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.id, id))
      .get()
    if (!row) throw new Error('Workspace changes do not exist.')
    return buildWorkspaceChangeSetSummary(this.database, row)
  }

  find(id: string): WorkspaceChangeSetRecord | undefined {
    const row = this.database
      .select()
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.id, id))
      .get()
    return row ? WorkspaceChangesRepository.toSet(row) : undefined
  }

  /** Cold startup reconciliation reads only metadata; no Project file is touched. */
  recoverableSets(afterId?: string): WorkspaceChangeSetRecord[] {
    return this.database
      .select()
      .from(workspaceChangeSets)
      .where(
        and(
          afterId === undefined ? undefined : gt(workspaceChangeSets.id, afterId),
          sql`NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`,
          sql`(${workspaceChangeSets.projectionPending} = 1 OR ${workspaceChangeSets.state} = 'recording' OR ${workspaceChangeSets.finalizedAt} IS NULL)`,
        ),
      )
      .orderBy(asc(workspaceChangeSets.id))
      .limit(RECOVERABLE_SET_PAGE_ITEMS)
      .all()
      .map((changeSet) => WorkspaceChangesRepository.toSet(changeSet))
  }

  hasRecoveryForRoot(root: string, rootDevice?: string | null, rootInode?: string | null): boolean {
    const matches = (r: { rootDevice: string | null; rootInode: string | null }) =>
      matchesPhysicalRoot(r.rootDevice, r.rootInode, rootDevice, rootInode)
    const setRows = this.database
      .select({
        rootDevice: workspaceChangeSets.rootDevice,
        rootInode: workspaceChangeSets.rootInode,
      })
      .from(workspaceChangeSets)
      .where(
        and(
          eq(workspaceChangeSets.root, root),
          sql`NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`,
          eq(workspaceChangeSets.state, 'recovery_required'),
        ),
      )
      .all()
    if (setRows.some(matches)) return true
    return this.database
      .select({
        rootDevice: workspaceRestoreOps.rootDevice,
        rootInode: workspaceRestoreOps.rootInode,
      })
      .from(workspaceRestoreOps)
      .where(and(eq(workspaceRestoreOps.root, root), ne(workspaceRestoreOps.status, 'completed')))
      .all()
      .some(matches)
  }

  /**
   * Lists bounded distinct persisted recovery entries (`workspace_change_sets.state = 'recovery_required'`
   * or incomplete `workspace_restore_ops`) at `root`, any strict ancestor of `root`, or any strict
   * descendant of `root`, using existing `(root, state)` / `(root, status)` indexes.
   * Sets `truncated: true` if any branch has more distinct roots than the bounded page so callers
   * can fail closed instead of silently skipping valid recovery barriers behind stale entries.
   */
  listOverlappingRecoveryRoots(root: string): {
    entries: Array<{ root: string; rootDevice: string | null; rootInode: string | null }>
    truncated: boolean
  } {
    const ancestors: string[] = []
    let cur = root
    let ancestorsExhausted = false
    for (let depth = 0; depth < 128; depth += 1) {
      ancestors.push(cur)
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
      if (depth === 127) {
        ancestorsExhausted = true
      }
    }
    const descendantPrefix = root.endsWith(sep) ? root : `${root}${sep}`
    const descendantUpper =
      descendantPrefix.slice(0, -1) +
      String.fromCharCode(descendantPrefix.charCodeAt(descendantPrefix.length - 1) + 1)

    const limitPerBranch = 64
    const probeLimit = limitPerBranch + 1
    const setFilter = and(
      sql`NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`,
      eq(workspaceChangeSets.state, 'recovery_required'),
    )
    const setAncestorRows = this.database
      .selectDistinct({
        root: workspaceChangeSets.root,
        rootDevice: workspaceChangeSets.rootDevice,
        rootInode: workspaceChangeSets.rootInode,
      })
      .from(workspaceChangeSets)
      .where(and(inArray(workspaceChangeSets.root, ancestors), setFilter))
      .limit(probeLimit)
      .all()
    const setDescendantRows = this.database
      .selectDistinct({
        root: workspaceChangeSets.root,
        rootDevice: workspaceChangeSets.rootDevice,
        rootInode: workspaceChangeSets.rootInode,
      })
      .from(workspaceChangeSets)
      .where(
        and(
          gte(workspaceChangeSets.root, descendantPrefix),
          lt(workspaceChangeSets.root, descendantUpper),
          setFilter,
        ),
      )
      .limit(probeLimit)
      .all()

    const opAncestorRows = this.database
      .selectDistinct({
        root: workspaceRestoreOps.root,
        rootDevice: workspaceRestoreOps.rootDevice,
        rootInode: workspaceRestoreOps.rootInode,
      })
      .from(workspaceRestoreOps)
      .where(
        and(
          inArray(workspaceRestoreOps.root, ancestors),
          ne(workspaceRestoreOps.status, 'completed'),
        ),
      )
      .limit(probeLimit)
      .all()
    const opDescendantRows = this.database
      .selectDistinct({
        root: workspaceRestoreOps.root,
        rootDevice: workspaceRestoreOps.rootDevice,
        rootInode: workspaceRestoreOps.rootInode,
      })
      .from(workspaceRestoreOps)
      .where(
        and(
          gte(workspaceRestoreOps.root, descendantPrefix),
          lt(workspaceRestoreOps.root, descendantUpper),
          ne(workspaceRestoreOps.status, 'completed'),
        ),
      )
      .limit(probeLimit)
      .all()

    const truncated =
      ancestorsExhausted ||
      setAncestorRows.length > limitPerBranch ||
      setDescendantRows.length > limitPerBranch ||
      opAncestorRows.length > limitPerBranch ||
      opDescendantRows.length > limitPerBranch

    const seen = new Set<string>()
    const entries: Array<{ root: string; rootDevice: string | null; rootInode: string | null }> = []
    for (const row of [
      ...setAncestorRows.slice(0, limitPerBranch),
      ...setDescendantRows.slice(0, limitPerBranch),
      ...opAncestorRows.slice(0, limitPerBranch),
      ...opDescendantRows.slice(0, limitPerBranch),
    ]) {
      const key = `${row.root}\0${row.rootDevice ?? ''}\0${row.rootInode ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(row)
    }
    return { entries, truncated }
  }

  private assertSessionInProject(sessionId: string, projectId: string, message: string): number {
    const row = this.database
      .select({ projectId: sessions.projectId, generation: sessions.workspaceGeneration })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (!row || row.projectId !== projectId) throw new Error(message)
    return row.generation
  }

  private hasCheckpointRestoreAudit(
    db: Pick<PactDrizzleDatabase, 'select'>,
    sessionId: string,
    checkpointId: string,
    opId: string,
  ): boolean {
    const rows = db
      .select({ payload: agentEventJournal.payload })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.sessionId, sessionId),
          eq(agentEventJournal.runId, `checkpoint_restore:${checkpointId}`),
          eq(agentEventJournal.eventType, 'workspace.checkpoint_restored'),
        ),
      )
      .limit(32)
      .all()
    for (const row of rows) {
      try {
        const parsed: unknown = JSON.parse(row.payload)
        if (
          parsed &&
          typeof parsed === 'object' &&
          'opId' in parsed &&
          parsed.opId === opId &&
          'checkpointId' in parsed &&
          parsed.checkpointId === checkpointId
        ) {
          return true
        }
      } catch {
        /* Ignore malformed audit rows. */
      }
    }
    return false
  }

  private consumeApplyingRestoreOp(
    db: Pick<PactDrizzleDatabase, 'select' | 'update'>,
    opId: string,
    expected: {
      kind: 'undo' | 'checkpoint_restore' | 'hunk_reject'
      sessionId: string
      changeSetId?: string
      targetCheckpointId?: string
      now: string
    },
  ): 'consumed' | 'already_completed' {
    const op = db
      .select({
        kind: workspaceRestoreOps.kind,
        sessionId: workspaceRestoreOps.sessionId,
        changeSetId: workspaceRestoreOps.changeSetId,
        targetCheckpointId: workspaceRestoreOps.targetCheckpointId,
        status: workspaceRestoreOps.status,
        reason: workspaceRestoreOps.reason,
      })
      .from(workspaceRestoreOps)
      .where(eq(workspaceRestoreOps.id, opId))
      .get()
    if (!op || op.kind !== expected.kind || op.sessionId !== expected.sessionId) {
      throw new Error('Restore operation does not match the target resource.')
    }
    if (op.status === 'completed') {
      if (expected.kind === 'checkpoint_restore' && expected.targetCheckpointId !== undefined) {
        if (
          !this.hasCheckpointRestoreAudit(db, expected.sessionId, expected.targetCheckpointId, opId)
        ) {
          throw new Error('Restore operation does not match the target resource.')
        }
        return 'already_completed'
      }
      if (
        (expected.changeSetId !== undefined && op.changeSetId !== expected.changeSetId) ||
        op.reason !== null
      ) {
        throw new Error('Restore operation does not match the target resource.')
      }
      return 'already_completed'
    }
    if (
      (expected.changeSetId !== undefined && op.changeSetId !== expected.changeSetId) ||
      (expected.targetCheckpointId !== undefined &&
        op.targetCheckpointId !== expected.targetCheckpointId)
    ) {
      throw new Error('Restore operation does not match the target resource.')
    }
    if (op.status !== 'applying') throw new Error('Restore operation is not in applying state.')
    const updated = db
      .update(workspaceRestoreOps)
      .set({ status: 'completed', updatedAt: expected.now })
      .where(
        and(
          eq(workspaceRestoreOps.id, opId),
          eq(workspaceRestoreOps.kind, expected.kind),
          eq(workspaceRestoreOps.sessionId, expected.sessionId),
          expected.changeSetId !== undefined
            ? eq(workspaceRestoreOps.changeSetId, expected.changeSetId)
            : undefined,
          expected.targetCheckpointId !== undefined
            ? eq(workspaceRestoreOps.targetCheckpointId, expected.targetCheckpointId)
            : undefined,
          eq(workspaceRestoreOps.status, 'applying'),
        ),
      )
      .run()
    if (updated.changes !== 1) {
      throw new Error('Restore operation could not be transitioned to completed.')
    }
    return 'consumed'
  }

  private bumpChangeSet(
    id: string,
    fields: Partial<typeof workspaceChangeSets.$inferInsert>,
  ): void {
    this.database
      .update(workspaceChangeSets)
      .set({
        projectionPending: true,
        ...fields,
        revision: sql`${workspaceChangeSets.revision} + 1`,
      })
      .where(eq(workspaceChangeSets.id, id))
      .run()
  }

  private recordingRun(runId: string) {
    return this.database
      .select({ summary: agentRuns.workspaceChangesJson, contextMode: agentRuns.contextMode })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .get()
  }

  file(id: string, path: string): PersistedWorkspaceFileChange | undefined {
    const row = this.database
      .select()
      .from(workspaceFileChanges)
      .where(and(eq(workspaceFileChanges.changeSetId, id), eq(workspaceFileChanges.path, path)))
      .get()
    return row ? WorkspaceChangesRepository.toPersistedFile(row) : undefined
  }

  files(id: string): PersistedWorkspaceFileChange[] {
    this.require(id)
    const rows = this.database
      .select()
      .from(workspaceFileChanges)
      .where(eq(workspaceFileChanges.changeSetId, id))
      .orderBy(asc(workspaceFileChanges.path))
      .limit(WORKSPACE_CHANGE_FILES + 1)
      .all()
    if (rows.length > WORKSPACE_CHANGE_FILES) {
      throw new Error('Workspace changes exceed the round file limit.')
    }
    return rows.map((row) => WorkspaceChangesRepository.toPersistedFile(row))
  }

  readPage(input: WorkspaceChangesReadInput): WorkspaceChangesPage {
    const { changeSetId, afterPath } = workspaceChangesReadInputSchema.parse(input)
    const rows = this.database
      .select()
      .from(workspaceFileChanges)
      .where(
        and(
          eq(workspaceFileChanges.changeSetId, changeSetId),
          eq(workspaceFileChanges.hidden, false),
          afterPath === undefined ? undefined : gt(workspaceFileChanges.path, afterPath),
        ),
      )
      .orderBy(asc(workspaceFileChanges.path))
      .limit(WORKSPACE_CHANGE_PAGE_FILES + 1)
      .all()
    const changeSet = this.summary(changeSetId)
    const candidates = rows.slice(0, WORKSPACE_CHANGE_PAGE_FILES).map((row) => {
      const {
        beforeBlobOid: _b,
        afterBlobOid: _a,
        ...pub
      } = WorkspaceChangesRepository.toPersistedFile(row)
      return pub
    })
    const paged = sliceWorkspaceFilePage(
      candidates,
      rows.length > WORKSPACE_CHANGE_PAGE_FILES,
      (files, nextPath) => ({ changeSet, files, nextPath }),
    )
    return workspaceChangesPageSchema.parse({ changeSet, ...paged })
  }

  private require(id: string): WorkspaceChangeSetRecord {
    const record = this.find(id)
    if (!record) throw new Error('Workspace changes do not exist.')
    return record
  }

  private static reason(value: string | undefined): string | null {
    if (value === undefined) return null
    if (!value || value.length > 1024) throw new Error('Invalid workspace Undo warning.')
    return value
  }

  private static toCheckpointRecord(
    row: typeof sessionCheckpoints.$inferSelect,
  ): SessionCheckpointRecord {
    return {
      ...toPublicSessionCheckpoint(row),
      rootDevice: row.rootDevice,
      rootInode: row.rootInode,
      skippedPaths: parseJsonStringArray(row.skippedPathsJson),
      incomplete: row.incomplete,
    }
  }

  private static toSet(row: typeof workspaceChangeSets.$inferSelect): WorkspaceChangeSetRecord {
    const { persisted, internal } = stripInternalChangeSetFields(row)
    return { ...workspaceChangeSetSchema.parse(persisted), ...internal }
  }

  private static toPersistedFile(
    row: typeof workspaceFileChanges.$inferSelect,
  ): PersistedWorkspaceFileChange {
    const available = row.reason === null
    const uncertainBefore = row.reason === CROSS_HEAD_BEFORE_UNAVAILABLE_REASON
    return {
      ...workspaceFileChangeSchema.parse({
        path: row.path,
        previousPath: row.previousPath,
        kind: row.kind,
        before: { hash: row.beforeSha256, bytes: row.beforeBytes, mode: row.beforeMode },
        after: { hash: row.afterSha256, bytes: row.afterBytes, mode: row.afterMode },
        additions: row.additions,
        deletions: row.deletions,
        hidden: row.hidden,
        reason: row.reason,
        beforeAvailable: uncertainBefore ? row.beforeBlobOid !== null : available,
        afterAvailable: uncertainBefore
          ? row.afterBlobOid !== null || row.kind === 'deleted'
          : available,
        modeKnown: uncertainBefore ? row.afterBlobOid !== null : available,
        undoStrategy: available ? 'three_way' : 'unavailable',
        undone: row.undone,
      }),
      beforeBlobOid: row.beforeBlobOid,
      afterBlobOid: row.afterBlobOid,
    }
  }

  private static fileRow(
    id: string,
    file: PersistedWorkspaceFileChange,
  ): typeof workspaceFileChanges.$inferInsert {
    return {
      changeSetId: id,
      path: file.path,
      previousPath: file.previousPath,
      kind: file.kind,
      beforeBlobOid: file.beforeBlobOid,
      beforeSha256: file.before.hash,
      beforeBytes: file.before.bytes,
      beforeMode: file.before.mode,
      afterBlobOid: file.afterBlobOid,
      afterSha256: file.after.hash,
      afterBytes: file.after.bytes,
      afterMode: file.after.mode,
      additions: file.additions,
      deletions: file.deletions,
      hidden: file.hidden,
      undone: Boolean(file.undone),
      reason: file.reason,
    }
  }
}
