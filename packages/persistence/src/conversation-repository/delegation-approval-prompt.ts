import { and, eq, isNull } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  roleDelegationApprovalPromptSchema,
  type RoleDelegationApprovalBaseKind,
  type RoleDelegationApprovalPrompt,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { roleDelegations } from '../schema/index.js'
import { bindingWriteGate, type BindingWriteGate } from './native-control-queries.js'
import { RunOperationConflictError } from './types.js'

type Row = typeof roleDelegations.$inferSelect
type Database = ConversationRepositoryHost['database']

export interface StoredDelegationApprovalPrompt extends RoleDelegationApprovalPrompt {
  readonly risk?: { readonly bindingGeneration: number; readonly fingerprint: string }
}

export function storedApprovalPrompt(
  raw: string | null,
): StoredDelegationApprovalPrompt | undefined {
  if (raw === null) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const fields: Record<string, unknown> = {}
    let risk: unknown
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'risk') risk = entry
      else fields[key] = entry
    }
    const prompt = roleDelegationApprovalPromptSchema.parse(fields)
    if (!prompt.unconfirmedPriorWrite) return risk === undefined ? prompt : undefined
    if (
      !risk ||
      typeof risk !== 'object' ||
      Array.isArray(risk) ||
      Object.keys(risk).length !== 2 ||
      !('bindingGeneration' in risk) ||
      typeof risk.bindingGeneration !== 'number' ||
      !Number.isSafeInteger(risk.bindingGeneration) ||
      risk.bindingGeneration < 1 ||
      !('fingerprint' in risk) ||
      typeof risk.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(risk.fingerprint)
    )
      return undefined
    return {
      ...prompt,
      risk: { bindingGeneration: risk.bindingGeneration, fingerprint: risk.fingerprint },
    }
  } catch {
    return undefined
  }
}

export function publicApprovalPrompt(raw: string | null): RoleDelegationApprovalPrompt | undefined {
  const stored = storedApprovalPrompt(raw)
  if (!stored) return undefined
  const { risk: _risk, ...prompt } = stored
  return prompt
}

export function clarificationApprovalJson(): string {
  return JSON.stringify({
    promptId: randomUUID(),
    baseKind: 'read_only_ask',
  } satisfies RoleDelegationApprovalPrompt)
}

export function matchesRisk(prompt: StoredDelegationApprovalPrompt, gate: BindingWriteGate) {
  return (
    gate.kind === 'unconfirmed' &&
    prompt.risk?.bindingGeneration === gate.bindingGeneration &&
    prompt.risk.fingerprint === gate.riskFingerprint
  )
}

// Recheck the persisted consent inside the recovery gate. Neither a caller-provided
// role ID nor an earlier observation of a binding grants a recovery exemption.
export function confirmedWriteRisk(
  host: ConversationRepositoryHost,
  sessionId: string,
  delegationId: string,
  parentRunId: string,
) {
  const row = host.database
    .select({
      roleId: roleDelegations.targetRoleId,
      raw: roleDelegations.approvalPromptJson,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.id, delegationId),
        eq(roleDelegations.parentRunId, parentRunId),
        eq(roleDelegations.capability, 'write'),
        eq(roleDelegations.status, 'approved'),
        eq(roleDelegations.rolePersistence, 'persistent'),
        eq(roleDelegations.turnWriteAccess, 'write'),
        isNull(roleDelegations.specialistRunId),
      ),
    )
    .get()
  if (!row) return undefined
  const prompt = storedApprovalPrompt(row.raw)
  if (!prompt?.risk) return undefined
  const gate = bindingWriteGate(host, sessionId, row.roleId)
  if (gate.kind !== 'clear' && !matchesRisk(prompt, gate)) return undefined
  return {
    roleId: row.roleId,
    generation: prompt.risk.bindingGeneration,
  }
}

/** Re-evaluate before the prompt, the policy mutation and the physical claim.
 * An approved prompt may cover a reduced requirement (e.g. its own grant or
 * settled prior work). A new risk or stronger requirement always needs a new ID.
 */
export function reconcileApprovalTx(
  db: Database,
  row: Row,
  baseKind: RoleDelegationApprovalBaseKind | undefined,
  isGitRepo: boolean,
  gate: BindingWriteGate,
  now: string,
): Row | undefined {
  if (gate.kind === 'active') {
    throw new RunOperationConflictError(
      'Wait for target role background work to settle before delegation.',
    )
  }
  const stored = storedApprovalPrompt(row.approvalPromptJson)
  if (row.status !== 'queued_on_turn' && !stored) {
    throw new RunOperationConflictError('This delegation approval is no longer valid.')
  }
  const noGitUndo = row.capability === 'write' && !isGitRepo
  const needsRisk = gate.kind === 'unconfirmed'
  if (!baseKind && !needsRisk) return undefined
  if (stored) {
    const sameRisk = needsRisk ? matchesRisk(stored, gate) : !stored.risk
    const sameBase = stored.baseKind === baseKind && Boolean(stored.noGitUndo) === noGitUndo
    if (sameBase && sameRisk) return undefined
    if (
      row.status === 'approved' &&
      !needsRisk &&
      (sameBase || (stored.baseKind === 'limit_exceeded' && baseKind === 'write_git' && !noGitUndo))
    )
      return undefined
  }
  const prompt: StoredDelegationApprovalPrompt = {
    promptId: randomUUID(),
    ...(baseKind ? { baseKind } : {}),
    ...(noGitUndo ? { noGitUndo: true } : {}),
    ...(gate.kind === 'unconfirmed'
      ? {
          unconfirmedPriorWrite: true,
          risk: { bindingGeneration: gate.bindingGeneration, fingerprint: gate.riskFingerprint },
        }
      : {}),
  }
  const updated = db
    .update(roleDelegations)
    .set({
      status: 'awaiting_approval',
      approvalPromptJson: JSON.stringify(prompt),
      updatedAt: now,
    })
    .where(
      and(
        eq(roleDelegations.id, row.id),
        eq(roleDelegations.status, row.status),
        isNull(roleDelegations.specialistRunId),
        row.approvalPromptJson === null
          ? isNull(roleDelegations.approvalPromptJson)
          : eq(roleDelegations.approvalPromptJson, row.approvalPromptJson),
      ),
    )
    .returning()
    .get()
  if (!updated) throw new RunOperationConflictError('The delegation changed before approval.')
  appendAgentEvent(db, {
    sessionId: row.sessionId,
    runId: row.parentRunId,
    eventType: stored ? 'delegation.prompt_reclassified' : 'delegation.awaiting_approval',
    payload: JSON.stringify({
      delegationId: row.id,
      targetRoleSlug: row.targetRoleSlug,
      approvalPrompt: publicApprovalPrompt(updated.approvalPromptJson),
    }),
    createdAt: now,
  })
  return updated
}
