import { and, count, desc, eq, gt, lte, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  SKILL_PAGE_ITEMS,
  UNIVERSAL_SKILL_PROPOSAL_MAX_PENDING_GLOBAL,
  UNIVERSAL_SKILL_PROPOSAL_MAX_PENDING_SESSION,
  UNIVERSAL_SKILL_PROPOSAL_MAX_PER_RUN,
  UNIVERSAL_SKILL_PROPOSAL_TTL_MS,
  skillChangeProposalSummarySchema,
  type SkillChangeProposalSummary,
  skillChangeProposalSchema,
  universalSkillPreferenceSchema,
  universalSkillSourceSchema,
  type SkillChangeProposal,
  type SkillChangeProposalStatus,
  type UniversalSkillPreference,
  type UniversalSkillSource,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  pactSkillChangeProposals as proposals,
  pactSkillPreferences as preferences,
} from './schema/index.js'

type PreferenceRow = typeof preferences.$inferSelect
type ProposalRow = typeof proposals.$inferSelect
export type CreateSkillChangeProposal = Pick<
  SkillChangeProposal,
  'sessionId' | 'runId' | 'nativeCallId' | 'operation' | 'scope' | 'name' | 'requestHash'
> &
  Partial<
    Pick<
      SkillChangeProposal,
      | 'id'
      | 'projectId'
      | 'workspaceIdentity'
      | 'workspaceGeneration'
      | 'expectedHash'
      | 'proposedHash'
      | 'proposedContent'
    >
  >
const settlementSchema = skillChangeProposalSchema.shape.status.exclude([
  'pending',
  'applying',
  'expired',
])
type Settlement = Exclude<SkillChangeProposalStatus, 'pending' | 'applying' | 'expired'>

function preference({ sourceJson, ...row }: PreferenceRow): UniversalSkillPreference {
  return universalSkillPreferenceSchema.parse({
    ...row,
    ...(sourceJson === null ? {} : { source: JSON.parse(sourceJson) }),
  })
}

function proposal(row: ProposalRow | undefined): SkillChangeProposal | undefined {
  return row && skillChangeProposalSchema.parse(row)
}

function preferenceKey(scopeKey: string, name: string) {
  return and(eq(preferences.scopeKey, scopeKey), eq(preferences.name, name))
}

function expirePending(db: Pick<PactDrizzleDatabase, 'update'>, timestamp: string): number {
  return db
    .update(proposals)
    .set({ status: 'expired', proposedContent: null, resolvedAt: timestamp })
    .where(and(eq(proposals.status, 'pending'), lte(proposals.expiresAt, timestamp)))
    .run().changes
}

export function listSkillProposalSummaries(
  db: Pick<PactDrizzleDatabase, 'select'>,
  sessionId: string,
): SkillChangeProposalSummary[] {
  const nowIso = new Date().toISOString()
  // Bound the final sort to at most 16 rows per status using the session/status/created index.
  const recent = sql.join(
    skillChangeProposalSchema.shape.status.options.map(
      (state) => sql`
    SELECT id FROM (SELECT id FROM ${proposals} WHERE session_id=${sessionId} AND status=${state}
    ORDER BY created_at DESC LIMIT 16)`,
    ),
    sql` UNION ALL `,
  )
  const {
    id,
    runId,
    operation,
    scope,
    projectId,
    name,
    expectedHash,
    proposedHash,
    status,
    failureReason,
    createdAt,
    expiresAt,
    resolvedAt,
  } = proposals
  return db
    .select({
      id,
      sessionId: proposals.sessionId,
      runId,
      operation,
      scope,
      projectId,
      name,
      expectedHash,
      proposedHash,
      status,
      failureReason,
      createdAt,
      expiresAt,
      resolvedAt,
    })
    .from(proposals)
    .where(sql`${id} IN (${recent})`)
    .orderBy(
      desc(or(eq(status, 'applying'), and(eq(status, 'pending'), gt(expiresAt, nowIso)))!),
      desc(createdAt),
      desc(id),
    )
    .limit(16)
    .all()
    .map((row) =>
      skillChangeProposalSummarySchema.parse(
        row.status === 'pending' && row.expiresAt <= nowIso
          ? { ...row, status: 'expired', resolvedAt: row.resolvedAt ?? row.expiresAt }
          : row,
      ),
    )
}

export class PactSkillsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  listByScopeKey(scopeKey: string, afterName = ''): UniversalSkillPreference[] {
    return this.database
      .select()
      .from(preferences)
      .where(and(eq(preferences.scopeKey, scopeKey), gt(preferences.name, afterName)))
      .orderBy(preferences.name)
      .limit(SKILL_PAGE_ITEMS)
      .all()
      .map(preference)
  }

  get(scopeKey: string, name: string): UniversalSkillPreference | undefined {
    const row = this.database.select().from(preferences).where(preferenceKey(scopeKey, name)).get()
    return row && preference(row)
  }

  upsertEnabled(scopeKey: string, name: string, enabled: boolean): UniversalSkillPreference {
    return this.writePreference(scopeKey, name, { enabled })
  }

  upsertApproval(
    scopeKey: string,
    name: string,
    approvedContentHash: string | null,
    source?: UniversalSkillSource | null,
  ): UniversalSkillPreference {
    return this.writePreference(scopeKey, name, {
      approvedContentHash,
      ...(source === undefined
        ? {}
        : {
            sourceJson:
              source === null ? null : JSON.stringify(universalSkillSourceSchema.parse(source)),
          }),
    })
  }

  private writePreference(
    scopeKey: string,
    name: string,
    patch: Partial<Pick<PreferenceRow, 'enabled' | 'approvedContentHash' | 'sourceJson'>>,
  ): UniversalSkillPreference {
    const updatedAt = new Date().toISOString()
    const values = {
      scopeKey,
      name,
      enabled: true,
      approvedContentHash: null,
      sourceJson: null,
      ...patch,
      updatedAt,
    }
    preference(values)
    return preference(
      this.database
        .insert(preferences)
        .values(values)
        .onConflictDoUpdate({
          target: [preferences.scopeKey, preferences.name],
          set: { ...patch, updatedAt },
        })
        .returning()
        .get(),
    )
  }

  deletePreference(scopeKey: string, name: string): boolean {
    return (
      this.database.delete(preferences).where(preferenceKey(scopeKey, name)).run().changes === 1
    )
  }

  createOrGetIdempotent(input: CreateSkillChangeProposal, now = new Date()): SkillChangeProposal {
    return this.database.transaction((tx) => {
      const timestamp = now.toISOString()
      expirePending(tx, timestamp)
      const prior = tx
        .select()
        .from(proposals)
        .where(
          and(eq(proposals.runId, input.runId), eq(proposals.nativeCallId, input.nativeCallId)),
        )
        .get()
      if (prior) {
        if (prior.sessionId !== input.sessionId || prior.requestHash !== input.requestHash)
          throw new Error('Conflicting Skill proposal for an existing native call.')
        return skillChangeProposalSchema.parse(prior)
      }
      const row = skillChangeProposalSchema.parse({
        projectId: null,
        workspaceIdentity: null,
        workspaceGeneration: null,
        expectedHash: null,
        proposedHash: null,
        proposedContent: null,
        ...input,
        id: input.id ?? randomUUID(),
        status: 'pending',
        failureReason: null,
        createdAt: timestamp,
        expiresAt: new Date(now.getTime() + UNIVERSAL_SKILL_PROPOSAL_TTL_MS).toISOString(),
        resolvedAt: null,
      })
      if (
        (row.scope === 'project') !== Boolean(row.projectId) ||
        (row.operation === 'create') !== (row.expectedHash === null) ||
        (row.operation === 'delete') !== (row.proposedContent === null) ||
        (row.operation === 'delete') !== (row.proposedHash === null)
      )
        throw new Error('Inconsistent Skill proposal target or content.')
      // Match the partial index predicate literally so SQLite can use it for target lookup.
      const active = sql`${proposals.status} IN ('pending', 'applying')`
      const existingTarget = tx
        .select({ id: proposals.id })
        .from(proposals)
        .where(
          and(
            active,
            eq(proposals.scope, row.scope),
            sql`coalesce(${proposals.projectId}, '') = ${row.projectId ?? ''}`,
            sql`lower(${proposals.name}) = ${row.name.toLowerCase()}`,
          ),
        )
        .get()
      if (existingTarget)
        throw new Error('Conflicting Skill proposal: this target already has an active proposal.')
      const total = (condition: typeof active) =>
        tx.select({ n: count() }).from(proposals).where(condition).get()!.n
      if (
        total(eq(proposals.runId, row.runId)) >= UNIVERSAL_SKILL_PROPOSAL_MAX_PER_RUN ||
        total(and(eq(proposals.sessionId, row.sessionId), active)!) >=
          UNIVERSAL_SKILL_PROPOSAL_MAX_PENDING_SESSION ||
        total(active) >= UNIVERSAL_SKILL_PROPOSAL_MAX_PENDING_GLOBAL
      )
        throw new Error('Skill proposal capacity reached.')
      tx.insert(proposals).values(row).run()
      return row
    })
  }

  getById(id: string): SkillChangeProposal | undefined {
    return proposal(this.database.select().from(proposals).where(eq(proposals.id, id)).get())
  }

  listBySession(
    sessionId: string,
    status?: SkillChangeProposalStatus,
    offset = 0,
  ): SkillChangeProposal[] {
    return this.database
      .select()
      .from(proposals)
      .where(and(eq(proposals.sessionId, sessionId), status && eq(proposals.status, status)))
      .orderBy(proposals.status, proposals.createdAt)
      .limit(SKILL_PAGE_ITEMS)
      .offset(offset)
      .all()
      .map((row) => skillChangeProposalSchema.parse(row))
  }

  claimApplying(id: string, now = new Date()): SkillChangeProposal | undefined {
    return proposal(
      this.database
        .update(proposals)
        .set({ status: 'applying' })
        .where(
          and(
            eq(proposals.id, id),
            eq(proposals.status, 'pending'),
            gt(proposals.expiresAt, now.toISOString()),
          ),
        )
        .returning()
        .get(),
    )
  }

  settleProposal(
    id: string,
    status: Settlement,
    failureReason: string | null = null,
    now = new Date(),
  ): SkillChangeProposal | undefined {
    settlementSchema.parse(status)
    const resolvedAt = now.toISOString()
    const pending = and(eq(proposals.status, 'pending'), gt(proposals.expiresAt, resolvedAt))!
    const applying = eq(proposals.status, 'applying')
    const previous =
      status === 'declined'
        ? pending
        : status === 'conflict' || status === 'failed'
          ? or(pending, applying)!
          : applying
    return proposal(
      this.database
        .update(proposals)
        .set({
          status,
          proposedContent: null,
          resolvedAt,
          failureReason: skillChangeProposalSchema.shape.failureReason.parse(failureReason),
        })
        .where(and(eq(proposals.id, id), previous))
        .returning()
        .get(),
    )
  }

  expireStaleProposals(now = new Date()): number {
    const timestamp = now.toISOString()
    return expirePending(this.database, timestamp)
  }

  listApplyingForRecovery(offset = 0): SkillChangeProposal[] {
    return this.database
      .select()
      .from(proposals)
      .where(eq(proposals.status, 'applying'))
      .orderBy(proposals.expiresAt)
      .limit(SKILL_PAGE_ITEMS)
      .offset(offset)
      .all()
      .map((row) => skillChangeProposalSchema.parse(row))
  }
}
