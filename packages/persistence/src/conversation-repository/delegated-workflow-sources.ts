import { eq, sql, type SQLWrapper } from 'drizzle-orm'

import {
  delegatedWorkflowSourcesSchema,
  settledReviewFindingsSchema,
  type CollaborationTurnAuthorization,
  type DelegatedWorkflowSources,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { askOnlyAuthorization, historyAllowed } from '../live-predicates.js'
import { conversationRunSourceRefs, workflowReviewFindings } from '../schema/index.js'
import { trimToSurrogateSafePrefix } from '../side-chat-cutoff-storage.js'
import { RunOperationConflictError } from './types.js'

type Scope = Pick<DelegatedWorkflowSources, 'taskId' | 'inputSequence'>

// Only the immutable parent Turn defines the ceiling. Never read the active task or
// install the parent's authorization on the child's agent_runs/workflow_turns.
export function delegatedWorkflowScope(repo: ConversationRepositoryHost, runId: string) {
  return repo.database.get<Scope>(sql`SELECT w.task_id AS taskId,w.input_sequence AS inputSequence
    FROM agent_runs r JOIN role_delegations d ON d.id=r.delegation_id AND d.session_id=r.session_id
    JOIN workflow_turns w ON w.run_id=d.parent_run_id
    WHERE r.id=${runId} AND d.specialist_run_id=r.id`)
}

export function scopedWorkflowInput(b: SQLWrapper) {
  return sql`EXISTS (SELECT 1 FROM conversation_messages cm
    WHERE cm.id=${b}.message_id AND cm.session_id=${b}.session_id AND cm.is_visible=1
    AND cm.role='user' AND cm.state='complete' AND ${historyAllowed(sql`cm`)})`
}

function matchesTurn(repo: ConversationRepositoryHost, runId: string, scope: Scope) {
  return !!repo.database.get(sql`SELECT 1 FROM workflow_turns w WHERE w.run_id=${runId}
    AND w.task_id=${scope.taskId} AND w.input_sequence<=${scope.inputSequence}
    AND NOT ${askOnlyAuthorization(sql`w.authorization_json`)}`)
}

export function freezeDelegatedWorkflowSources(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
  auth: CollaborationTurnAuthorization,
  state: string,
): DelegatedWorkflowSources {
  const task = repo.decodedCollaboration(state)
  const { taskId, stage, inputSequence } = auth
  if (
    task.id !== taskId ||
    task.sessionId !== sessionId ||
    task.runId !== auth.runId ||
    task.inputSequence !== inputSequence
  )
    throw new RunOperationConflictError('The delegated workflow snapshot changed.')
  const plan = auth.planReference ?? task.planReference
  const review =
    task.review &&
    task.review.inputSequence <= inputSequence &&
    (!auth.repairReviewRunId || auth.repairReviewRunId === task.review.runId)
      ? task.review
      : undefined
  // The review answer and its structured findings are separate durable sources.
  // Seal once under the review owner, deduplicated across all specialist readers.
  const findings =
    review &&
    repo.database
      .select()
      .from(workflowReviewFindings)
      .where(eq(workflowReviewFindings.runId, review.runId))
      .get()
  const projection = delegatedWorkflowSourcesSchema.parse({
    taskId,
    stage,
    inputSequence,
    taskSummary: task.taskDocument ? undefined : trimToSurrogateSafePrefix(task.task, 1024),
    planVersion: plan?.version,
    selectedFindingIds: auth.selectedFindingIds,
    documents: {
      task: task.taskDocument,
      plan: plan?.document,
      planRevisionContext: auth.planRevisionContextRef,
      review: review?.document,
      findings: findings
        ? repo.saveCollaborationDocument(
            findings.runId,
            JSON.stringify({
              findings: settledReviewFindingsSchema.parse(JSON.parse(findings.findingsJson)),
              truncated: findings.truncated,
              droppedCount: findings.droppedCount,
            }),
          )
        : undefined,
      reviewScope: auth.reviewScopeRef ?? review?.scopeRef,
      sourceManifest: auth.sourceManifestRef,
      targetedRepair: auth.targetedRepairRef,
    },
  })
  const anchor = repo.database.get<{ revision: number; batchId: string | null }>(sql`
    SELECT m.content_revision AS revision,b.id AS batchId FROM conversation_messages m
    LEFT JOIN conversation_input_batches b ON b.session_id=m.session_id AND b.client_message_id=m.id
      AND b.task_id=${taskId} AND b.sequence<=${inputSequence}
    WHERE m.id=${task.taskMessageId} AND m.session_id=${sessionId} AND m.is_visible=1 AND ${historyAllowed(sql`m`)}`)
  if (!anchor) throw new RunOperationConflictError('The frozen workflow input is unavailable.')
  const documents = []
  for (const [key, source] of Object.entries(projection.documents)) {
    if (!source) continue
    const owner = repo.collaborationDocumentRow(sessionId, source).sourceRunId
    if (!owner || !matchesTurn(repo, owner, auth))
      throw new RunOperationConflictError('The delegated document is outside the frozen workflow.')
    documents.push({ key, source })
  }
  repo.database
    .insert(conversationRunSourceRefs)
    .values({
      runId,
      sourceMessageId: task.taskMessageId,
      sourceRevision: anchor.revision,
      batchId: anchor.batchId,
      documentsJson: JSON.stringify(documents),
    })
    .run()
  return projection
}

export function delegatedDocumentAuthorized(
  repo: ConversationRepositoryHost,
  runId: string,
  scope: Scope,
  documentId: string,
  owner: string,
) {
  if (!matchesTurn(repo, owner, scope)) return false
  return (
    Boolean(
      repo.database.get(sql`SELECT 1 FROM conversation_run_source_refs s
    JOIN conversation_messages m ON m.id=s.source_message_id AND m.content_revision=s.source_revision
    WHERE s.run_id=${runId} AND m.is_visible=1 AND ${historyAllowed(sql`m`)}
    AND EXISTS(SELECT 1 FROM json_each(s.documents_json) j WHERE json_extract(j.value,'$.source.id')=${documentId})`),
    ) ||
    Boolean(
      repo.database.get(sql`SELECT 1 FROM conversation_input_batches b
      LEFT JOIN conversation_input_batch_members member ON member.batch_id=b.id AND member.state<>'withdrawn'
      WHERE b.run_id=${owner} AND b.task_id=${scope.taskId} AND b.sequence<=${scope.inputSequence} AND b.body_state<>'withdrawn'
      AND ${scopedWorkflowInput(sql`b`)}
      AND ${documentId} IN (json_extract(b.body_document_json,'$.id'),json_extract(b.user_information_document_json,'$.id'),
        json_extract(member.body_document_json,'$.id'),json_extract(member.anchor_document_json,'$.id')) LIMIT 1`),
    )
  )
}
