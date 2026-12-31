import { and, asc, eq, sql } from 'drizzle-orm'

import {
  WORKSPACE_CHANGE_PAGE_FILES,
  WORKSPACE_CHANGES_PAGE_BYTES,
  sessionCheckpointSchema,
  workspaceChangeSetSchema,
  type SessionChangeCheckpointState,
  type SessionChangeStep,
  type SessionCheckpoint,
  type WorkspaceChangeSet,
  type WorkspaceFileChange,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { truncateUtf16Safe } from './conversation-repository/helpers.js'
import { workspaceGenerationFor } from './live-predicates.js'
import {
  agentRuns,
  sessionCheckpoints,
  sessions,
  workspaceChangeSets,
  workspaceFileChanges,
} from './schema/index.js'

export const CROSS_HEAD_BEFORE_UNAVAILABLE_REASON =
  'Original file version before Git HEAD changed could not be reconstructed unambiguously.'
export const CROSS_HEAD_UNDO_UNAVAILABLE_REASON =
  'Git HEAD changed during this round; automatic Undo is unavailable.'

export type WorkspaceChangeSetRecord = WorkspaceChangeSet & {
  root: string
  rootDevice: string | null
  rootInode: string | null
  preTreeOid: string | null
  postTreeOid: string | null
}

export type SessionCheckpointRecord = SessionCheckpoint & {
  rootDevice: string | null
  rootInode: string | null
  skippedPaths: string[]
  incomplete: boolean
}

export type PersistedWorkspaceFileChange = WorkspaceFileChange & {
  beforeBlobOid: string | null
  afterBlobOid: string | null
}

export interface WorkspaceRestoreOpRecord {
  id: string
  projectId: string
  sessionId: string
  changeSetId: string | null
  kind: 'undo' | 'checkpoint_restore' | 'hunk_reject'
  status: 'applying' | 'recovery_required' | 'completed'
  root: string
  rootDevice: string | null
  rootInode: string | null
  protectiveCheckpointId: string | null
  targetCheckpointId: string | null
  targets: string[]
  reason: string | null
  createdAt: string
  updatedAt: string
}

type WorkspaceChangesQueryDb = Pick<PactDrizzleDatabase, 'select'>

interface WorkspaceFileSummaryStats {
  visibleCount: number
  undoableCount: number
  notUndoneVisibleCount: number
  incompleteCounts: boolean
}

export function aggregateWorkspaceFileStats(
  database: WorkspaceChangesQueryDb,
  changeSetId: string,
): WorkspaceFileSummaryStats {
  const row = database
    .select({
      visibleCount: sql<number>`coalesce(sum(case when ${workspaceFileChanges.hidden} = 0 then 1 else 0 end), 0)`,
      undoableCount: sql<number>`coalesce(sum(case when ${workspaceFileChanges.hidden} = 0 and ${workspaceFileChanges.undone} = 0 and ${workspaceFileChanges.reason} IS NULL then 1 else 0 end), 0)`,
      notUndoneVisibleCount: sql<number>`coalesce(sum(case when ${workspaceFileChanges.hidden} = 0 and ${workspaceFileChanges.undone} = 0 then 1 else 0 end), 0)`,
      incompleteCount: sql<number>`coalesce(sum(case when ${workspaceFileChanges.hidden} = 0 and (${workspaceFileChanges.additions} is null or ${workspaceFileChanges.deletions} is null) then 1 else 0 end), 0)`,
    })
    .from(workspaceFileChanges)
    .where(eq(workspaceFileChanges.changeSetId, changeSetId))
    .get()
  return {
    visibleCount: row?.visibleCount ?? 0,
    undoableCount: row?.undoableCount ?? 0,
    notUndoneVisibleCount: row?.notUndoneVisibleCount ?? 0,
    incompleteCounts: (row?.incompleteCount ?? 0) > 0,
  }
}

function firstUnavailableFileReason(
  database: WorkspaceChangesQueryDb,
  changeSetId: string,
): string | null {
  const row = database
    .select({ reason: workspaceFileChanges.reason })
    .from(workspaceFileChanges)
    .where(
      and(
        eq(workspaceFileChanges.changeSetId, changeSetId),
        eq(workspaceFileChanges.hidden, false),
        eq(workspaceFileChanges.undone, false),
        sql`${workspaceFileChanges.reason} IS NOT NULL`,
      ),
    )
    .orderBy(asc(workspaceFileChanges.path))
    .limit(1)
    .get()
  return row?.reason ?? null
}

export function stripInternalChangeSetFields(row: typeof workspaceChangeSets.$inferSelect) {
  const {
    root,
    rootDevice,
    rootInode,
    preTreeOid,
    postTreeOid,
    projectionPending: _projectionPending,
    ...persisted
  } = row
  return { persisted, internal: { root, rootDevice, rootInode, preTreeOid, postTreeOid } }
}

export function projectChangeSetGeneration(
  summary: WorkspaceChangeSet,
  generation: number,
): WorkspaceChangeSet {
  const earlier = (summary.workspaceGeneration ?? 0) !== generation
  const reason = earlier
    ? 'Changes from an earlier workspace are read-only.'
    : summary.undoUnavailableReason
  return {
    ...summary,
    ...(earlier ? { undoableFileCount: 0 } : {}),
    undoUnavailableReason: reason,
    undoUnavailableCode: earlier ? 'earlier_workspace' : (summary.undoUnavailableCode ?? null),
  }
}

/** Single authoritative summary builder shared by repository reads and publication validation. */
export function buildWorkspaceChangeSetSummary(
  database: WorkspaceChangesQueryDb,
  row: typeof workspaceChangeSets.$inferSelect,
): WorkspaceChangeSet {
  const { persisted } = stripInternalChangeSetFields(row)
  const stats = aggregateWorkspaceFileStats(database, row.id)
  const roundWideBlocked =
    persisted.state === 'undone' ||
    persisted.state === 'recovery_required' ||
    persisted.undoUnavailableReason !== null
  const undoableFileCount = roundWideBlocked ? 0 : stats.undoableCount
  const undoUnavailableReason =
    persisted.undoUnavailableReason ??
    (persisted.state !== 'undone' && stats.notUndoneVisibleCount > stats.undoableCount
      ? (firstUnavailableFileReason(database, row.id) ??
        'Complete Git snapshot versions are unavailable for Undo.')
      : null)
  const current = database
    .select({ generation: sessions.workspaceGeneration })
    .from(sessions)
    .where(eq(sessions.id, row.sessionId))
    .get()
  return projectChangeSetGeneration(
    workspaceChangeSetSchema.parse({
      ...persisted,
      undoableFileCount,
      undoUnavailableReason,
      undoUnavailableCode:
        persisted.undoUnavailableCode ?? (undoUnavailableReason ? 'snapshot_unavailable' : null),
      countsAvailable: !stats.incompleteCounts,
    }),
    current?.generation ?? -1,
  )
}

export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

export function* chunked<T>(items: readonly T[], size = 128): Generator<T[]> {
  for (let offset = 0; offset < items.length; offset += size) {
    yield items.slice(offset, offset + size)
  }
}

export function compareUtf8Path(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

export function toPublicSessionCheckpoint(
  row: SessionCheckpointRecord | typeof sessionCheckpoints.$inferSelect,
): SessionCheckpoint {
  const { rootDevice: _d, rootInode: _i, incomplete: _inc, ...rest } = row
  const {
    skippedPaths: _sp,
    skippedPathsJson: _sj,
    ...publicFields
  } = rest as Record<string, unknown>
  return sessionCheckpointSchema.parse(publicFields)
}

export function matchesPhysicalRoot(
  storedDevice: string | null,
  storedInode: string | null,
  expectedDevice: string | null | undefined,
  expectedInode: string | null | undefined,
): boolean {
  if (!storedDevice || !storedInode || !expectedDevice || !expectedInode) return true
  return storedDevice === expectedDevice && storedInode === expectedInode
}

export function sliceWorkspaceFilePage(
  candidates: readonly WorkspaceFileChange[],
  hasRowsBeyond: boolean,
  buildEnvelope: (files: WorkspaceFileChange[], nextPath: string | null) => unknown,
): { files: WorkspaceFileChange[]; nextPath: string | null } {
  const encoder = new TextEncoder()
  const files: WorkspaceFileChange[] = []
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!
    const hasMoreAfter = index < candidates.length - 1 || hasRowsBeyond
    const candidateNext = hasMoreAfter ? candidate.path : null
    const probe = [...files, candidate]
    if (
      encoder.encode(JSON.stringify(buildEnvelope(probe, candidateNext))).byteLength >
        WORKSPACE_CHANGES_PAGE_BYTES &&
      files.length > 0
    ) {
      break
    }
    files.push(candidate)
  }
  const hasMore = files.length < candidates.length || hasRowsBeyond
  return { files, nextPath: hasMore ? (files.at(-1)?.path ?? null) : null }
}

export function paginateWorkspaceFileList(
  allFiles: readonly WorkspaceFileChange[],
  afterPath: string | undefined,
  buildEnvelope: (files: WorkspaceFileChange[], nextPath: string | null) => unknown,
): { files: WorkspaceFileChange[]; nextPath: string | null } {
  const sorted = [...allFiles].toSorted((a, b) => compareUtf8Path(a.path, b.path))
  const filtered =
    afterPath === undefined
      ? sorted
      : sorted.filter((file) => compareUtf8Path(file.path, afterPath) > 0)
  return sliceWorkspaceFilePage(
    filtered.slice(0, WORKSPACE_CHANGE_PAGE_FILES),
    filtered.length > WORKSPACE_CHANGE_PAGE_FILES,
    buildEnvelope,
  )
}

export const NOT_FORKED_SET_SQL = sql`NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`
export const FORKED_SET_SQL = sql`EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${workspaceChangeSets.runId} AND r.fork_source_run_id IS NOT NULL)`

export type CheckpointRoot = { rootDevice: string; rootInode: string }

export const EPOCH_EVENT = 'workspace.baseline_epoch_anchored'
export function epochJournalRunId(
  sessionId: string,
  generation: number,
  device: string | null,
  inode: string | null,
) {
  return `workspace_epoch:${sessionId}:${generation}:${device ?? ''}:${inode ?? ''}`
}

export type HistoricalStep =
  | SessionChangeStep
  | (Omit<SessionChangeStep, 'state'> & { state: 'undone' })
export type ChangeStepRow = Omit<
  HistoricalStep,
  'promptSummary' | 'promptKind' | 'preCheckpointState' | 'postCheckpointState'
> & {
  rid: number
  prompt_raw: string | null
  terminal_attachments_json: string | null
  conversation_attachments_json: string | null
  has_images: number
  alive_pre_cp_id: string | null
  pre_cp_incomplete: number | null
  alive_post_cp_id: string | null
  post_cp_incomplete: number | null
  post_sequence: number | null
  pre_sequence: number | null
  pre_head_oid: string | null
  post_head_oid: string | null
  undo_reason: string | null
}

function hasAttachments(json: string | null): boolean {
  return json !== null && /^\s*\[\s*[^\s\]]/u.test(json)
}

function checkpointState(
  aliveId: string | null,
  incomplete: number | null,
): SessionChangeCheckpointState {
  return aliveId === null ? 'pruned' : incomplete ? 'incomplete' : 'available'
}

export function toChangeStep(
  {
    rid: _rid,
    prompt_raw,
    terminal_attachments_json,
    conversation_attachments_json,
    has_images,
    alive_pre_cp_id,
    pre_cp_incomplete,
    alive_post_cp_id,
    post_cp_incomplete,
    post_sequence: _sequence,
    pre_sequence,
    pre_head_oid,
    post_head_oid,
    undo_reason,
    ...step
  }: ChangeStepRow,
  originFloor?: number,
): HistoricalStep {
  const withinEpoch =
    originFloor !== undefined && pre_sequence !== null && pre_sequence >= originFloor
  const promptSummary = truncateUtf16Safe((prompt_raw ?? '').replace(/\s+/gu, ' ').trim(), 140)
  const promptKind = promptSummary
    ? 'text'
    : has_images
      ? 'image'
      : hasAttachments(terminal_attachments_json)
        ? 'terminal'
        : hasAttachments(conversation_attachments_json)
          ? 'conversation'
          : 'empty'
  return {
    ...step,
    promptSummary,
    promptKind,
    preCheckpointState:
      !withinEpoch &&
      (undo_reason === CROSS_HEAD_UNDO_UNAVAILABLE_REASON ||
        (alive_pre_cp_id && alive_post_cp_id && pre_head_oid !== post_head_oid))
        ? 'pruned'
        : checkpointState(alive_pre_cp_id, pre_cp_incomplete),
    postCheckpointState: checkpointState(alive_post_cp_id, post_cp_incomplete),
  }
}

export function currentCheckpoints(sessionId: string, root?: CheckpointRoot) {
  return and(
    eq(sessionCheckpoints.sessionId, sessionId),
    eq(sessionCheckpoints.workspaceGeneration, workspaceGenerationFor(sessionId)),
    root && eq(sessionCheckpoints.rootDevice, root.rootDevice),
    root && eq(sessionCheckpoints.rootInode, root.rootInode),
  )
}
