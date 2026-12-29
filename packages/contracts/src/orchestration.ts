import { z } from 'zod'

import { jsonUtf8WithinBytes } from './utf8.js'
/** A task keeps the original delegation id across attempts and Lead turns. */
export const resultDeliveryStates = [
  'pending',
  'claimed',
  'accepted',
  'unknown',
  'superseded',
] as const
export type ResultDeliveryState = (typeof resultDeliveryStates)[number]
export const runPurposes = [
  'ordinary',
  'delegated_specialist',
  'delegation_clarification',
  'delegation_synthesis',
  'incremental_triage',
] as const
export type RunPurpose = (typeof runPurposes)[number]

export function isIncrementalTriage(actor: { runPurpose?: RunPurpose | undefined }) {
  return actor.runPurpose === 'incremental_triage'
}

export type DeliveryRevision = Pick<ResultDelivery, 'taskId' | 'resultRevision'>

export interface ResultDelivery {
  readonly sessionId: string
  readonly taskId: string
  readonly originRunId: string
  readonly intentRevision: number
  readonly resultRevision: number
  readonly triagedRevision: number
  readonly leadDeliveryState: ResultDeliveryState
  readonly deliveryRunId: string | null
  readonly deliveryIntentRevision: number | null
  readonly partialModifiedPaths?: readonly string[]
}

export function isDelegationEntryUnsettled(entry: {
  readonly status: string
  readonly clarification?: { readonly status: string } | null | undefined
}): boolean {
  if (entry.status === 'cancelled') return false
  return (
    entry.status === 'queued_on_turn' ||
    entry.status === 'awaiting_approval' ||
    entry.status === 'approved' ||
    entry.status === 'running' ||
    entry.clarification?.status === 'pending_lead' ||
    entry.clarification?.status === 'pending_user'
  )
}

export interface ExecutionActor {
  readonly sessionId?: string | undefined
  /** Internal admission evidence only. A synthesis is never a fan-out member. */
  readonly synthesisFanoutBatchId?: string | null | undefined
  readonly isSideChat?: boolean | undefined
  readonly stopRequested?: boolean | undefined
  readonly status?: string | undefined
  readonly nativeEffectsState?: string | null | undefined
  readonly controlDisposition?: string | undefined
  readonly forkSourceRunId?: string | null | undefined
  readonly roleId?: string | null | undefined
  readonly rolePersistence?: string | null | undefined
  readonly roleCapability?: string | null | undefined
  readonly turnWriteAccess?: string | null | undefined
  readonly delegationId?: string | null | undefined
  readonly fanoutBatchId?: string | null | undefined
  readonly collaboration?: unknown
  readonly runPurpose?: RunPurpose | undefined
}

export function isOrdinaryLeadActor(actor: ExecutionActor): boolean {
  return (
    (actor.roleId ?? 'lead') === 'lead' &&
    !actor.delegationId &&
    actor.rolePersistence === 'persistent' &&
    !actor.fanoutBatchId &&
    !actor.collaboration &&
    (!actor.runPurpose || actor.runPurpose === 'ordinary')
  )
}
export function isDelegatedReader(actor: ExecutionActor): boolean {
  return Boolean(
    actor.delegationId &&
    (actor.roleId ?? 'lead') !== 'lead' &&
    actor.rolePersistence === 'ephemeral_cold' &&
    actor.roleCapability === 'read_only' &&
    actor.turnWriteAccess === 'read_only' &&
    !actor.collaboration &&
    (!actor.runPurpose || actor.runPurpose === 'delegated_specialist'),
  )
}

/** Only live ordinary main-session actors in the exact delivery batch may overlap. */
export function synthesisParticipant(actor: ExecutionActor, sessionId: string, batchId: string) {
  if (
    !batchId ||
    !sessionId ||
    actor.sessionId !== sessionId ||
    actor.stopRequested ||
    actor.isSideChat ||
    actor.collaboration ||
    actor.forkSourceRunId ||
    actor.controlDisposition === 'abandoned' ||
    actor.nativeEffectsState === 'unknown' ||
    (actor.status !== undefined && actor.status !== 'starting' && actor.status !== 'running')
  )
    return undefined
  if (isDelegatedReader(actor) && actor.fanoutBatchId === batchId) return 'reader'
  if (
    actor.runPurpose === 'delegation_synthesis' &&
    actor.roleId === 'lead' &&
    actor.rolePersistence === 'persistent' &&
    !actor.delegationId &&
    !actor.fanoutBatchId &&
    actor.synthesisFanoutBatchId === batchId
  )
    return 'synthesis'
  return undefined
}

export interface WorkspaceIdentity {
  readonly checkoutId: string
  readonly canonicalRoot: string
  readonly gitCommonDir: string | null
}
export type WorkspaceEffect = 'proven_read_only' | 'may_write' | 'unknown'
export type PhysicalState = 'active' | 'settled' | 'unconfirmed'
export function isWorkspaceWriter(actor: ExecutionActor) {
  return (
    actor.roleId !== undefined &&
    actor.roleId !== null &&
    actor.roleId !== 'lead' &&
    actor.turnWriteAccess === 'write' &&
    actor.roleCapability === 'write' &&
    !actor.collaboration &&
    !actor.fanoutBatchId
  )
}
export function isCoordinatingLead(actor: ExecutionActor) {
  return isOrdinaryLeadActor(actor) && actor.turnWriteAccess === 'read_only'
}

export interface WorkspaceFreshness {
  readonly provenance: 'untrusted_workspace'
  readonly coverage: 'complete' | 'partial' | 'unknown'
  readonly writerActive: boolean
  readonly reports: readonly {
    reportIndex: number
    duringReview: boolean
    afterReview: boolean
    verified: boolean
  }[]
  readonly paths: readonly { path: string; source: 'lead' | 'writer' | 'external_or_unknown' }[]
  readonly diff: string
}

// Independent of model spacing and the per-batch analysis budget.
export const RESULT_COALESCE_MS = 350
export const TRIAGE_LIMITS = {
  coalesceMs: 350,
  batch: 2,
  global: 2,
  timers: 64,
  spacingMs: 3000,
  deadlineMs: 30000,
  inputBytes: 16_384,
  outputBytes: 1024,
} as const

/** Flat taskId -> revision maps have the same identity regardless of SQLite row order. */
export function triageObservationKey(observed: Record<string, number>): string {
  return JSON.stringify(observed, Object.keys(observed).toSorted())
}

export function failedTriageObservation(
  attempts: readonly { phase: string; observedJson: string }[],
  key: string,
): boolean {
  return attempts.some(
    (a) => a.phase === 'failed' && triageObservationKey(JSON.parse(a.observedJson)) === key,
  )
}
const observation = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
const evidenceIds = z.array(z.uuid()).min(1).max(8)
export const triageDecisionSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('wait'), summary: observation }),
    z.strictObject({
      action: z.literal('cancel_redundant'),
      summary: observation,
      targetIds: z.array(z.uuid()).min(1).max(8),
      evidenceIds,
    }),
    z.strictObject({ action: z.literal('escalate_to_lead'), summary: observation, evidenceIds }),
  ])
  .refine((d) => jsonUtf8WithinBytes(d, TRIAGE_LIMITS.outputBytes))
export type TriageDecision = z.infer<typeof triageDecisionSchema>
export interface TriageMember {
  id: string
  role: string
  status: string
  goal: string
  doneCriteria: string
  revision: number
  summary: string
  outcome: string | null
  verified: boolean | null
  reason: string | null
  outcomeReason?: string | undefined
}
export interface TriageBasis {
  sessionId: string
  batchId: string
  originRunId: string
  intentRevision: number
  goal: string
  members: TriageMember[]
  /** Frozen cumulative evidence and the subset that triggered this attempt. */
  observed: Record<string, number>
  newObserved?: Record<string, number>
}

export function workspaceEffect(actor: ExecutionActor, inheritedWrite = false): WorkspaceEffect {
  if (inheritedWrite) return 'may_write'
  if (actor.turnWriteAccess === 'read_only') return 'proven_read_only'
  return actor.turnWriteAccess === 'write' ? 'may_write' : 'unknown'
}
export function physicalState(state: string | undefined): PhysicalState {
  if (state === 'settled' || state === 'not_dispatched') return 'settled'
  return state === 'pending' ? 'active' : 'unconfirmed'
}
export function protectsWorkspace(effect: WorkspaceEffect, state: PhysicalState) {
  return effect !== 'proven_read_only' && state !== 'settled'
}

export function isStopFailure(kind: string | null | undefined) {
  return kind === 'user_stopped' || kind === 'lead_cancelled'
}
