import type {
  AgentRun,
  classifySpecialistOutcome,
  DelegationOutcome,
  DelegationSettlementMetadata,
  DiagnosticEvent,
  RoleDelegationDeclineCode,
  RuntimeAgentId,
} from '@pact/contracts'

import { delegationSettlementMetadata } from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { reconcileReadOnlyRepoAuditOutcome } from './delegation-prep-slots'

const SUMMARY_PREVIEW_CHARS = 240

export function recordDelegationDiagnostic(
  core: ConversationRuntimeCore,
  input: {
    readonly delegationOutcome?: DelegationOutcome
    readonly settlement?: DelegationSettlementMetadata
    readonly phase: 'started' | 'completed' | 'failed' | 'blocked' | 'interrupted'
    readonly level?: 'info' | 'warn' | undefined
    readonly sessionId: string
    readonly runId?: string | null | undefined
    readonly delegationId?: string
    readonly agentId?: RuntimeAgentId | undefined
    readonly stage:
      | 'admit'
      | 'evaluate'
      | 'dispatch'
      | 'skip'
      | 'settlement'
      | 'resume'
      | 'retry_resume'
    readonly reason?: DiagnosticEvent['delegationReason']
  },
): void {
  if (core.disposed) return
  try {
    recordDiagnostic({
      operation: 'delegation',
      phase: input.phase,
      level:
        input.level ?? (input.phase === 'failed' || input.phase === 'blocked' ? 'warn' : 'info'),
      scope: 'run',
      sessionId: input.sessionId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.delegationId ? { operationId: input.delegationId } : {}),
      ...(input.delegationOutcome ? { delegationOutcome: input.delegationOutcome } : {}),
      ...(input.settlement
        ? {
            delegationOutcomeKind: input.settlement.delegationOutcomeKind,
            outcomeCode: input.settlement.outcomeCode,
            hasOutcomeReason: input.settlement.hasOutcomeReason,
          }
        : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      delegationStage: input.stage,
      ...(input.reason ? { delegationReason: input.reason } : {}),
    })
  } catch {
    // Diagnostics are best-effort and must never interfere with delegation state transitions.
  }
}

export function resolveAndRecordReadOnlyRepoAudit(
  core: ConversationRuntimeCore,
  run: Pick<AgentRun, 'id' | 'sessionId'>,
  delegationId: string,
) {
  const memAudit = core.executor.consumeReadOnlyGitAudit(run.id)
  const currentRunPersisted = core.conversations.readPersistedRunAuditEvidence(run.id)
  const currentRunAudit = reconcileReadOnlyRepoAuditOutcome(memAudit, currentRunPersisted)
  if (currentRunAudit?.status === 'unavailable') {
    const auditPatch = core.conversations.recordReadOnlyGitAuditUnavailable({
      sessionId: run.sessionId,
      runId: run.id,
      reason: currentRunAudit.reason,
      stage: currentRunAudit.stage,
      delegationId,
    })
    if (auditPatch && !core.disposed) core.publish(auditPatch)
  }
  const cumulativePersisted = core.conversations.readPersistedRunAuditEvidence(run.id, delegationId)
  const repoAudit = reconcileReadOnlyRepoAuditOutcome(memAudit, cumulativePersisted)
  return {
    repoAudit,
  }
}

function settlementDiagnosticReason(
  code: RoleDelegationDeclineCode | null | undefined,
): DiagnosticEvent['delegationReason'] {
  switch (code) {
    case 'background_effects_uncertain':
      return 'background_work_unconfirmed'
    case 'background_work_active':
    case 'background_work_unconfirmed':
    case 'native_recovery_required':
    case 'role_definition_changed':
    case 'loop_breaker_paused':
    case 'role_cli_unavailable':
    case 'prep_timeout':
    case 'dispatch_failed':
    case 'handoff_failed':
    case 'user_skipped_queued':
      return code
    default:
      return undefined
  }
}

export function settleDelegatedSpecialistRun(
  core: ConversationRuntimeCore,
  input: Parameters<ConversationRuntimeCore['conversations']['settleDelegatedSpecialistRun']>[0],
) {
  const settled = core.conversations.settleDelegatedSpecialistRun(input)
  if (settled.updated && settled.delegation) {
    const row = settled.delegation
    const reason = settled.delegationOutcome
      ? 'brief_conflict'
      : settlementDiagnosticReason(row.declineCode ?? input.declineCode)
    const settlement = delegationSettlementMetadata(
      row.status,
      row.outcomeKind,
      row.outcomeCode,
      Boolean(row.outcomeReason),
    )
    recordDelegationDiagnostic(core, {
      sessionId: row.sessionId,
      delegationId: row.id,
      runId: row.specialistRunId ?? row.parentRunId,
      agentId: row.targetAgentId,
      phase:
        row.status === 'cancelled'
          ? 'interrupted'
          : row.status !== 'completed'
            ? 'failed'
            : settlement.delegationOutcomeKind === 'blocked'
              ? 'blocked'
              : 'completed',
      stage: 'settlement',
      settlement,
      reason,
      ...(row.status === 'cancelled' && reason && reason !== 'user_skipped_queued'
        ? { level: 'warn' as const }
        : {}),
      ...(settled.delegationOutcome ? { delegationOutcome: settled.delegationOutcome } : {}),
    })
  }
  return settled
}

export function summarizeSpecialistRun(
  core: ConversationRuntimeCore,
  run: AgentRun,
  outcome: ReturnType<typeof classifySpecialistOutcome>,
): string {
  const parts: string[] = []
  if (run.workspaceChanges && run.workspaceChanges.fileCount > 0) {
    parts.push(
      `${run.workspaceChanges.fileCount} file${run.workspaceChanges.fileCount === 1 ? '' : 's'} edited (+${run.workspaceChanges.additions}/-${run.workspaceChanges.deletions})`,
    )
  }
  if (outcome.outcomeKind !== 'done' && outcome.reason) parts.push(outcome.reason)
  if (run.responseMessageId) {
    try {
      const snippet = core.conversations
        .readAssistantSection({
          messageId: run.responseMessageId,
          sessionId: run.sessionId,
          runId: run.id,
          section: 'conclusion',
          maxChars: 2048,
        })
        ?.text.trim()
      if (snippet && !parts.includes(snippet)) parts.push(snippet)
    } catch {
      // Bounded preview fallback: never let summary projection block delegation settlement.
    }
  }
  const summary =
    parts.join(' — ') || (outcome.outcomeKind === 'done' ? 'Completed.' : outcome.outcomeKind)
  // Match SQLite's result_summary writer. Even six-byte JSON escapes fit in 1,536 bytes.
  return summary
    .slice(0, SUMMARY_PREVIEW_CHARS)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd()
}
