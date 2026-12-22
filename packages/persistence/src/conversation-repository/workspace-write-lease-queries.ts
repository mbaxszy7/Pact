import { eq, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import type { WorkspaceIdentity } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  workspaceWriteLeases as leases,
  workspaceReviewEvidence as evidence,
} from '../schema/index.js'
import { repointOrClearAwaitingDelegationOnPlanTx } from './role-delegation-queries.js'
import { RunOperationConflictError } from './types.js'

// Bound the materialized set by checkout, including legacy nested roots.
function checkoutScope(root: string, checkoutId?: string, legacyRoot = root) {
  const dir = sql`lower(rtrim(replace(${root},char(92),'/'),'/')||'/')`
  const held = sql`lower(rtrim(replace(canonical_root,char(92),'/'),'/')||'/')`
  const ancestor = sql`lower(rtrim(replace(${legacyRoot},char(92),'/'),'/')||'/')`
  return sql`checkout_id=${checkoutId ?? null} OR instr(${held},${dir})=1 OR instr(${dir},${held})=1
   OR (checkout_id GLOB 'legacy:*' AND (canonical_root='' OR instr(${held},${ancestor})=1))`
}
type Owner = typeof leases.$inferSelect
type Evidence = typeof evidence.$inferInsert
type Request = WorkspaceIdentity & {
  sessionId: string
  recording: boolean
}
export class WorkspaceWriteLeaseQueries {
  constructor(private readonly host: ConversationRepositoryHost) {}
  private get db() {
    return this.host.database
  }
  // Utility is the sole execution owner. No pre-dispatch preparation survives startup.
  private resolveIdentity?: (root: string) => WorkspaceIdentity
  private checkoutRoot?: ((root: string) => string | undefined) | undefined
  private intersects?: ((a: WorkspaceIdentity, b: WorkspaceIdentity) => boolean) | undefined
  private legacyCursor = ''
  recover(
    identity?: (root: string) => WorkspaceIdentity,
    held: ReadonlySet<string> = new Set(),
    checkoutRoot?: (root: string) => string | undefined,
    intersects?: (a: WorkspaceIdentity, b: WorkspaceIdentity) => boolean,
  ) {
    this.checkoutRoot = checkoutRoot
    this.intersects = intersects
    this.legacyCursor = ''
    if (identity) this.resolveIdentity = identity
    // No pre-restart execution or reservation survives. Native recovery and
    // destructive-operation guards consult agent_runs, never the lease table.
    this.db.transaction((tx) => {
      tx.run(sql`DELETE FROM workspace_write_leases WHERE run_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM json_each(${JSON.stringify([...held])}) WHERE value=workspace_write_leases.run_id)`)
      for (const id of held) {
        const row = this.owner(id)
        if (!row) continue
        if (row.checkoutId.startsWith('legacy:')) this.normalizeLegacy(row)
        if (row.effectRunId === 'unconfirmed')
          tx.update(leases).set({ effectRunId: null }).where(eq(leases.token, row.token)).run()
      }
    })
  }
  private normalizeLegacy(row: Owner) {
    if (!this.resolveIdentity || !isAbsolute(row.canonicalRoot)) return
    let current: WorkspaceIdentity
    try {
      current = this.resolveIdentity(realpathSync(row.canonicalRoot))
    } catch {
      return
    } // Retain the saved root across unmounts.
    this.db.update(leases).set(current).where(eq(leases.token, row.token)).run()
  }
  private scope(root: string, checkoutId?: string) {
    // Probe remounts in bounded batches. SQL always checks *all* saved roots,
    // including sibling subdirectories beneath the target's Git checkout.
    const rows = this.db
      .select()
      .from(leases)
      .where(sql`checkout_id GLOB 'legacy:*' AND token>${this.legacyCursor}`)
      .orderBy(leases.token)
      .limit(8)
      .all()
    for (const row of rows) this.normalizeLegacy(row)
    const legacy = rows.length || this.legacyCursor
    this.legacyCursor = rows.length === 8 ? rows[7]!.token : ''
    return checkoutScope(root, checkoutId, legacy ? this.checkoutRoot?.(root) : undefined)
  }
  recordingSettled(runId: string) {
    return (
      this.db.run(sql`UPDATE workspace_write_leases SET recording=0
      WHERE run_id=${runId} AND recording=1 AND NOT EXISTS(
        SELECT 1 FROM workspace_change_sets WHERE id=${runId} AND state='recording')`).changes > 0
    )
  }
  occupiedSession(sessionId: string) {
    const scope = this.db.get<{
      root: string
    }>(sql`SELECT coalesce(t.canonical_path,p.directory_path) root
      FROM sessions s JOIN sessions owner ON owner.id=coalesce(s.parent_session_id,s.id)
      JOIN projects p ON p.id=owner.project_id LEFT JOIN session_worktrees t ON t.id=owner.worktree_id
      WHERE s.id=${sessionId}`)
    if (!scope) return false
    let root: string
    try {
      root = realpathSync(scope.root)
    } catch {
      root = resolve(scope.root)
    }
    try {
      const target = this.resolveIdentity?.(root)
      const rows = this.owners(root, target?.checkoutId)
      return (
        rows.length > 64 ||
        rows.some((row) => !target || !this.intersects || this.intersects(row, target))
      )
    } catch {
      return true
    }
  }
  narrowSynthesis(id: string) {
    if (
      !this.db
        .run(sql`UPDATE agent_runs SET turn_write_access='read_only' WHERE id=${id} AND run_purpose='delegation_synthesis'
    AND role_id='lead' AND status IN ('starting','running') AND dispatch_phase='not_sent' AND native_turn_id IS NULL AND native_outcome IS NULL AND native_effects_state='not_dispatched' AND control_disposition='retained'`)
        .changes
    )
      throw new RunOperationConflictError(
        'Review evidence changed after the synthesis turn was prepared.',
      )
  }
  autoWriteSource(id: string) {
    return this.db.get<{ deliveryId: string | null; reviewId: string | null }>(sql`
      SELECT CASE WHEN e.delivery IS NOT NULL THEN e.run_id END deliveryId,
        coalesce(json_extract(t.authorization_json,'$.repairReviewRunId'),
          CASE WHEN json_extract(t.authorization_json,'$.stage') IN ('implement','repair')
          THEN json_extract(t.state_json,'$.review.runId') END) reviewId
      FROM agent_event_journal j JOIN role_delegations d ON d.specialist_run_id=j.run_id
      LEFT JOIN workspace_review_evidence e ON e.run_id=d.parent_run_id
      LEFT JOIN workflow_turns t ON t.run_id=d.parent_run_id
      WHERE j.run_id=${id} AND j.event_type='delegation.specialist_started' AND json_extract(j.payload,'$.authorization')='auto' LIMIT 1`)
  }
  databaseFile() {
    return this.db.get<{ file: string }>(sql`PRAGMA database_list`)?.file
  }
  retireRecovered(identity: WorkspaceIdentity, live: (id: string) => boolean) {
    return this.owners(identity.canonicalRoot, identity.checkoutId).filter(
      (row) => !row.runId || !this.retire(row, live),
    )
  }
  retire(row: Owner, live: (id: string) => boolean) {
    if (
      !row.runId ||
      row.recording ||
      live(row.runId) ||
      (row.effectRunId && live(row.effectRunId))
    )
      return false
    return this.remove(row.runId, true)
  }
  // Include a sentinel. Never infer availability from a truncated owner set.
  owners(root?: string, checkoutId?: string) {
    return this.db
      .select()
      .from(leases)
      .where(root ? this.scope(root, checkoutId) : undefined)
      .limit(65)
      .all()
  }
  commonDir(runId: string, gitCommonDir: string) {
    this.db.update(leases).set({ gitCommonDir }).where(eq(leases.runId, runId)).run()
  }
  effectOwner(runId: string) {
    return this.db.select().from(leases).where(eq(leases.effectRunId, runId)).get()
  }
  owner(runId: string) {
    return this.db.select().from(leases).where(eq(leases.runId, runId)).get()
  }
  // The first pass never reserves a slot. Recheck under the immediate transaction
  // after all async preparation and provider admission have completed.
  availability(
    request: Request,
    overlaps: (a: WorkspaceIdentity, b: WorkspaceIdentity) => boolean,
    recordingLimit: number,
    live: (id: string) => boolean,
  ) {
    const owners = this.retireRecovered(request, live)
    if (owners.length > 64 || owners.some((o) => overlaps(o, request)))
      return { kind: 'occupied' } as const
    if (request.recording) {
      const used = this.db.get<{ total: number }>(
        sql`SELECT count(*) total FROM workspace_write_leases WHERE recording=1`,
      ).total
      if (used >= recordingLimit) return { kind: 'recording_capacity' } as const
    }
    return { kind: 'available' } as const
  }
  acquire(...args: Parameters<WorkspaceWriteLeaseQueries['availability']>) {
    return this.db.transaction(
      (tx) => {
        const ready = this.availability(...args)
        if (ready.kind !== 'available') return ready
        const { sessionId, canonicalRoot, gitCommonDir, checkoutId, recording } = args[0]
        const token = randomUUID()
        tx.insert(leases)
          .values({
            sessionId,
            canonicalRoot,
            gitCommonDir,
            checkoutId,
            recording,
            token,
            createdAt: new Date().toISOString(),
          })
          .run()
        return { kind: 'acquired', token } as const
      },
      { behavior: 'immediate' },
    )
  }
  bind(token: string, sessionId: string, runId: string, recording?: boolean) {
    if (
      !this.db
        .run(sql`UPDATE workspace_write_leases SET run_id=${runId} WHERE token=${token} AND session_id=${sessionId}
   AND run_id IS NULL AND (${recording === undefined ? null : Number(recording)} IS NULL OR recording=${Number(recording)})
   AND EXISTS(SELECT 1 FROM agent_runs WHERE id=${runId} AND session_id=${sessionId} AND turn_write_access='write'
     AND (run_purpose<>'delegation_synthesis' OR (
       role_id='lead' AND role_persistence='persistent' AND role_capability='write'
       AND control_disposition='retained' AND status='starting' AND dispatch_phase='not_sent'
       AND native_turn_id IS NULL AND native_outcome IS NULL AND native_effects_state='not_dispatched')))`)
        .changes
    )
      throw new RunOperationConflictError('The workspace reservation is no longer valid.')
  }
  abandonPreparation(token: string) {
    return (
      this.db.run(sql`DELETE FROM workspace_write_leases WHERE token=${token} AND run_id IS NULL`)
        .changes > 0
    )
  }
  release(runId: string) {
    return this.remove(runId, false)
  }
  private remove(runId: string, physicallyDrained: boolean) {
    return (
      this.db.run(sql`DELETE FROM workspace_write_leases WHERE run_id=${runId} AND EXISTS(
    SELECT 1 FROM agent_runs WHERE id=coalesce(workspace_write_leases.effect_run_id,workspace_write_leases.run_id) AND (status NOT IN ('starting','running','recovering') OR
       (id=workspace_write_leases.run_id AND run_purpose='delegation_synthesis' AND turn_write_access='read_only'
        AND native_effects_state='not_dispatched' AND dispatch_phase='not_sent' AND native_turn_id IS NULL AND native_outcome IS NULL))
    AND ((native_effects_state IN ('settled','not_dispatched') AND coalesce(native_effects_reason,'')<>'background_handed_off')
      OR (${Number(physicallyDrained)}=1 AND recording=0 AND native_effects_state<>'pending')))
    AND NOT EXISTS(SELECT 1 FROM workspace_change_sets WHERE id=${runId} AND state='recording')`)
        .changes > 0
    )
  }
  // Older or edited queue receipts may predate the frozen writer. Pin it
  // before any async preparation; a losing lease CAS then needs no queue rewrite.
  pinQueuedWriter(
    sessionId: string,
    id: string,
    revision: number,
    checkoutId: string,
    definitionRevision: number,
  ) {
    const wait = JSON.stringify({ checkoutId, definitionRevision })
    return (
      this.db
        .run(sql`UPDATE collaboration_inputs SET metadata_json=json_set(metadata_json,'$.writeLeaseWait',json(${wait}))
      WHERE id=${id} AND session_id=${sessionId} AND queue_revision=${revision} AND queue_state='queued'
      AND state IN ('accepted','blocked') AND json_extract(metadata_json,'$.writeLeaseWait') IS NULL
      AND length(cast(json_set(metadata_json,'$.writeLeaseWait',json(${wait})) as blob))<=65536`)
        .changes === 1
    )
  }
  // The first status predicate matches the active-role partial index.
  hasWaitingWriter() {
    return !!this.db
      .get(sql`SELECT 1 FROM role_delegations WHERE status IN ('queued_on_turn','approved','awaiting_approval','running')
     AND status IN ('queued_on_turn','approved') AND waiting_for_write_lease=1 AND specialist_run_id IS NULL
    UNION ALL SELECT 1 FROM collaboration_inputs WHERE state IN ('accepted','blocked') AND queue_state='queued'
      AND json_extract(metadata_json,'$.writeLeaseWait') IS NOT NULL LIMIT 1`)
  }
  wait(id: string) {
    return (
      this.db.run(sql`UPDATE role_delegations SET waiting_for_write_lease=1 WHERE id=${id}
   AND capability='write' AND status IN ('queued_on_turn','approved') AND specialist_run_id IS NULL AND waiting_for_write_lease=0`)
        .changes > 0
    )
  }
  cancelWaiting(sessionId: string, id: string) {
    this.db.transaction((tx) => {
      const now = new Date().toISOString()
      const row = tx.get<{
        parent: string
        id: string
        fanoutBatchId: string | null
      }>(sql`UPDATE role_delegations SET waiting_for_write_lease=0,status='cancelled',decline_code='user_stopped_specialist',
    approval_prompt_json=NULL,resume_claimed_at=${now},updated_at=${now}
    WHERE id=${id} AND session_id=${sessionId} AND waiting_for_write_lease=1 AND capability='write'
    AND status IN ('queued_on_turn','approved') AND specialist_run_id IS NULL RETURNING parent_run_id parent,id,fanout_batch_id fanoutBatchId`)
      if (!row) throw new RunOperationConflictError('This writer is no longer waiting.')
      repointOrClearAwaitingDelegationOnPlanTx(this.host, tx, sessionId, [row], 'stopped')
      appendAgentEvent(tx, {
        runId: row.parent,
        sessionId,
        eventType: 'delegation.cancelled',
        createdAt: now,
        payload: JSON.stringify({ delegationId: id, cancelledBy: 'user' }),
      })
    })
    return this.host.metadataPatch(sessionId)
  }
  evidence(id: string) {
    return this.db.select().from(evidence).where(eq(evidence.runId, id)).get()
  }
  save(row: Omit<Evidence, 'updatedAt'>) {
    const data = { ...row, updatedAt: new Date().toISOString() }
    this.db
      .insert(evidence)
      .values(data)
      .onConflictDoUpdate({ target: evidence.runId, set: data })
      .run()
  }
  partial(runId: string, owner: Owner) {
    const paths = this.db
      .all<{ path: string }>(
        sql`SELECT path FROM workspace_file_changes WHERE change_set_id=${runId} ORDER BY path LIMIT 256`,
      )
      .map((r) => r.path)
    if (paths.length)
      this.save({ runId, checkoutId: owner.checkoutId, partialPaths: JSON.stringify(paths) })
    return paths
  }
  recordedChange(sessionId: string, root: string, path: string, after: string, since: string) {
    return this.db.get<{ id: string; author: string }>(sql`SELECT w.id,r.role_id author
      FROM workspace_change_sets w JOIN workspace_file_changes f ON f.change_set_id=w.id
      JOIN agent_runs r ON r.id=w.id
      WHERE w.session_id=${sessionId} AND w.root=${root} AND w.finalized_at>=${since}
      AND w.state IN ('ready','mixed') AND w.effects_uncertain=0 AND f.path=${path}
      AND f.hidden=0 AND f.undone=0 AND f.after_sha256=${after} AND f.after_bytes<=65536 AND f.before_bytes<=65536
      ORDER BY w.finalized_at DESC LIMIT 1`)
  }
  previousPartial(checkoutId: string) {
    // Select the latest settlement first. An undone or superseding writer cannot
    // expose an older cancellation, even after a restart.
    return this.db.get<{ paths: string; root: string; runId: string }>(sql`
      SELECT e.run_id runId,(SELECT json_group_array(j.value) FROM json_each(e.partial_paths) j
        JOIN workspace_file_changes f ON f.change_set_id=w.id AND f.path=j.value WHERE f.undone=0 AND f.hidden=0) paths,w.root
      FROM (SELECT run_id,partial_paths FROM workspace_review_evidence
        WHERE checkout_id=${checkoutId} AND partial_paths IS NOT NULL
        ORDER BY updated_at DESC,rowid DESC LIMIT 1) e
      JOIN workspace_change_sets w ON w.run_id=e.run_id
      WHERE e.partial_paths<>'[]' AND paths<>'[]' AND w.state IN ('ready','mixed') AND NOT EXISTS(
        SELECT 1 FROM workspace_change_sets next WHERE next.root=w.root
          AND next.state<>'recording' AND next.finalized_at IS NOT NULL
          AND (next.finalized_at,next.rowid)>(w.finalized_at,w.rowid))`)
  }
}
