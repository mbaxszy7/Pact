import { z } from 'zod'

import { MAX_COMMENTS_PER_MESSAGE } from './anchored-comments.js'
import {
  COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS,
  COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS,
  COLLABORATION_PAGE_BYTES,
  collaborationDocumentSchema,
  collaborationInputBatchReferenceSchema,
} from './collaboration-documents.js'
import {
  collaborationDecisionQuestionsSchema,
  collaborationQuestionsSchema,
  collaborationReviewVerdictSchema,
  reviewFindingsSummarySchema,
  selectedReviewFindingIdsSchema,
} from './review-findings.js'

export const AGENTS = ['claude', 'codex', 'agy'] as const
const agent = z.enum(AGENTS)
type AgentId = z.infer<typeof agent>

export const AGENT_DISPLAY_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
} as const satisfies Record<AgentId, string>

export function agentDisplayName(agentId: AgentId): string {
  return AGENT_DISPLAY_NAMES[agentId]
}

export function defaultSecondaryAgent(primary: AgentId): AgentId {
  return primary === 'claude' ? 'codex' : 'claude'
}

export function isAgentInPair(agentId: AgentId, pair: readonly [AgentId, AgentId]): boolean {
  return pair[0] === agentId || pair[1] === agentId
}

export function resolveActiveAgentPair(settings: {
  primaryAgentId: AgentId
  secondaryAgentId?: AgentId | undefined
}): [AgentId, AgentId] {
  const secondary = settings.secondaryAgentId ?? defaultSecondaryAgent(settings.primaryAgentId)
  if (settings.primaryAgentId === secondary) {
    throw new Error('Primary and Secondary Agents must be distinct.')
  }
  return [settings.primaryAgentId, secondary]
}
export const PACT_SKILLS = ['plan', 'review'] as const
export type PactSkill = (typeof PACT_SKILLS)[number]
export const pactSkillSchema = z.enum(PACT_SKILLS)
export const HISTORICAL_PACT_SKILLS = ['plan', 'build', 'review'] as const
export type HistoricalPactSkill = (typeof HISTORICAL_PACT_SKILLS)[number]
export const historicalPactSkillSchema = z.enum(HISTORICAL_PACT_SKILLS)
export const COLLABORATION_PROTOCOL = 'native-workflow-v1' as const
export const DEFAULT_PLAN_REVIEW_LIMIT = 3
export const DEFAULT_COLLABORATION_LIMITS = {
  maxDiscussionRounds: DEFAULT_PLAN_REVIEW_LIMIT,
  maxReviewCycles: 3,
  maxRepairAttempts: 3,
} as const
export const COLLABORATION_BYTES = COLLABORATION_PAGE_BYTES

export const collaborationStageSchema = z.enum([
  'plan',
  'plan_review',
  'implement',
  'code_review',
  'collaborate',
  'respond',
  'repair',
  'reply',
])
export type CollaborationStage = z.infer<typeof collaborationStageSchema>
export const collaborationWorkStageSchema = collaborationStageSchema.exclude(['reply'])

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength

export const COLLABORATION_PLAN_CHUNK_BYTES = 48 * 1024
export const COLLABORATION_PUBLISHED_PLAN_MAX_BYTES = 2 * 1024 * 1024
export const COLLABORATION_PLAN_SYNC_FAILURE_NOTICE =
  'The latest plan has not been synced to Pact. Restore its saved native source before continuing.'
export const collaborationPublishPlanInputShape = {
  text: z
    .string()
    .max(COLLABORATION_PLAN_CHUNK_BYTES)
    .refine(
      (value) => utf8Bytes(value) <= COLLABORATION_PLAN_CHUNK_BYTES,
      'Plan chunk exceeds 48 KiB.',
    ),
  offset: z.number().int().nonnegative().optional(),
  complete: z.boolean().optional(),
}
export const collaborationPublishPlanInputSchema = z
  .strictObject(collaborationPublishPlanInputShape)
  .refine(
    (value) => (value.offset ?? 0) !== 0 || value.complete === false || Boolean(value.text.trim()),
    'Provide non-empty plan text.',
  )
export type CollaborationPublishPlanInput = z.infer<typeof collaborationPublishPlanInputSchema>

export const collaborationOpenPlanFinalIntentInputSchema = z.strictObject({
  executionId: z.string().min(1).max(COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS).optional(),
  callKey: z.string().min(1).max(COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS),
  progressToken: z.string().min(1).max(COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS).optional(),
  nativePlanId: z.string().min(1).max(COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS).optional(),
  candidateMarkdown: z
    .string()
    .min(1)
    .refine((value) => Boolean(value.trim()), 'Provide non-empty plan markdown.')
    .refine(
      (value) => utf8Bytes(value) <= COLLABORATION_PUBLISHED_PLAN_MAX_BYTES,
      'Candidate plan exceeds 2 MiB.',
    ),
})
export type CollaborationOpenPlanFinalIntentInput = z.infer<
  typeof collaborationOpenPlanFinalIntentInputSchema
>

/** Durable journal fact for an accepted open-mode final publish_plan call; never advances planVersion. */
export const collaborationOpenPlanPublishIntentSchema = z
  .strictObject({
    runId: z.string().uuid(),
    executionId: z.string().min(1).max(COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS).optional(),
    actor: agent,
    callKey: z.string().min(1).max(COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS),
    progressToken: z.string().min(1).max(COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS).optional(),
    nativePlanId: z.string().min(1).max(COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS).optional(),
    document: collaborationDocumentSchema,
  })
  .refine(
    (value) =>
      value.document.bytes > 0 && value.document.bytes <= COLLABORATION_PUBLISHED_PLAN_MAX_BYTES,
    'Open-mode plan publish intent document must be non-empty and within 2 MiB.',
  )
export type CollaborationOpenPlanPublishIntent = z.infer<
  typeof collaborationOpenPlanPublishIntentSchema
>

export const taskStageRolesSchema = z
  .strictObject({
    version: z.literal('task-stage-roles-v1'),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    planAuthor: agent,
    planReviewer: agent,
    codeAuthor: agent,
    codeReviewer: agent,
  })
  .refine(
    (roles) => roles.planAuthor !== roles.planReviewer && roles.codeAuthor !== roles.codeReviewer,
    'Each author requires a distinct reviewer.',
  )
  .refine(
    (roles) =>
      new Set([roles.planAuthor, roles.planReviewer, roles.codeAuthor, roles.codeReviewer]).size ===
      2,
    'All stage roles must belong to a single 2-member Agent pair.',
  )
export type TaskStageRoles = z.infer<typeof taskStageRolesSchema>

export function otherAgent(id: AgentId, pair?: readonly [AgentId, AgentId]): AgentId {
  if (pair) {
    if (pair[0] === pair[1]) {
      throw new Error('Active Agent pair must contain two distinct Agents.')
    }
    if (id === pair[0]) return pair[1]
    if (id === pair[1]) return pair[0]
    throw new Error(`Agent ${id} is not a member of active pair [${pair[0]}, ${pair[1]}].`)
  }
  if (id === 'claude') return 'codex'
  if (id === 'codex') return 'claude'
  throw new Error('Cannot resolve peer of Antigravity without an explicit 2-member Agent pair.')
}

export function defaultTaskStageRoles(
  primary: AgentId,
  secondary: AgentId = defaultSecondaryAgent(primary),
): TaskStageRoles {
  if (primary === secondary) {
    throw new Error('Primary and Secondary Agents must be distinct.')
  }
  return {
    version: 'task-stage-roles-v1',
    revision: 0,
    planAuthor: primary,
    planReviewer: secondary,
    codeAuthor: secondary,
    codeReviewer: primary,
  }
}

export function resolveLegacyCompatibleTaskStageRoles(task: {
  owner: AgentId
  reviewer: AgentId
  stageRoles?: TaskStageRoles | undefined
}): TaskStageRoles {
  if (task.stageRoles !== undefined) {
    return task.stageRoles
  }
  if (task.owner !== task.reviewer) {
    return defaultTaskStageRoles(task.owner, task.reviewer)
  }
  const peer = otherAgent(task.owner)
  return {
    version: 'task-stage-roles-v1',
    revision: 0,
    planAuthor: task.owner,
    planReviewer: peer,
    codeAuthor: peer,
    codeReviewer: task.owner,
  }
}

export function pactEntryPrimary(
  kind: HistoricalPactSkill,
  primary: AgentId,
  entryActor?: AgentId,
  secondary?: AgentId,
): AgentId {
  const pair = resolveActiveAgentPair({ primaryAgentId: primary, secondaryAgentId: secondary })
  if (!entryActor) return primary
  if (!isAgentInPair(entryActor, pair)) {
    throw new Error(`Agent ${entryActor} is not a member of active pair [${pair[0]}, ${pair[1]}].`)
  }
  return kind === 'review' ? otherAgent(entryActor, pair) : entryActor
}

export function pactSessionEntryPrimary(
  kind: HistoricalPactSkill,
  pair: readonly [AgentId, AgentId],
  entryActor?: AgentId,
): AgentId {
  return pactEntryPrimary(kind, pair[0], entryActor, pair[1])
}
type PactEntryRoute = { type: 'agent'; agentId: AgentId } | { type: 'primary' } | { type: 'all' }
export function pactCommandRouteAllowed(
  route: PactEntryRoute | undefined,
  prefixRoute: PactEntryRoute | undefined,
): boolean {
  if (route?.type === 'all' || prefixRoute?.type === 'all') return false
  return (
    !prefixRoute ||
    !route ||
    (route.type === 'agent' &&
      prefixRoute.type === 'agent' &&
      route.agentId === prefixRoute.agentId)
  )
}
export function collaborationInitialStage(kind: HistoricalPactSkill): CollaborationStage {
  return kind === 'plan' ? 'plan' : kind === 'build' ? 'implement' : 'code_review'
}

/** Native current-root submission intent to retain the frozen plan; no model-chosen reference. */
export const collaborationRetainedPlanSchema = z.strictObject({
  nativeId: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().positive(),
  chars: z.number().int().positive(),
  /** Only the host may attest a completed root and drained observation lifecycle. */
  confirmation: z.literal('native_root_settled_v1').optional(),
})
export type CollaborationRetainedPlan = z.infer<typeof collaborationRetainedPlanSchema>

/** The host binds the current frozen plan; a model cannot choose its identity or version. */
export const collaborationPlanRetentionInputSchema = z.strictObject({})

export const collaborationPlanReferenceSchema = z.strictObject({
  version: z.number().int().positive(),
  author: agent.optional(),
  sourceRunId: z.string().uuid(),
  sourceMessageId: z.string().uuid(),
  document: collaborationDocumentSchema,
})
export type CollaborationPlanReference = z.infer<typeof collaborationPlanReferenceSchema>

/** Repository-adopted coverage of additional input on an unchanged, accepted Plan. */
const collaborationPlanCoverageBasisSchema = z.strictObject({
  reviewRunId: z.string().uuid(),
  planReference: collaborationPlanReferenceSchema,
  fromInputSequence: z.number().int().nonnegative(),
  throughInputSequence: z.number().int().nonnegative(),
  producerRunId: z.string().uuid(),
  handoffId: z.string().regex(/^[a-f0-9]{64}$/u),
})
const workflowInputDigest = z.string().regex(/^[a-f0-9]{64}$/u)
export const collaborationPlanAcceptanceCoverageSchema = z.union([
  collaborationPlanCoverageBasisSchema.extend({
    origin: z.literal('relay').optional(),
    evaluationId: z.string().uuid(),
    sourceFingerprint: workflowInputDigest,
  }),
  collaborationPlanCoverageBasisSchema.extend({
    origin: z.literal('native'),
    evaluationId: z.never().optional(),
    sourceFingerprint: z.never().optional(),
    inputId: z.string().uuid(),
    inputDigest: workflowInputDigest,
  }),
])

export const collaborationPlanSettlementSchema = z.strictObject({
  kind: z.enum(['published', 'retained']),
  nativeId: z.string().min(1).max(1024),
  planReference: collaborationPlanReferenceSchema,
  sourceMessageId: z.string().uuid(),
  inputSequence: z.number().int().nonnegative(),
})
export type CollaborationPlanSettlement = z.infer<typeof collaborationPlanSettlementSchema>

export const collaborationReviewSchema = z.strictObject({
  runId: z.string().uuid(),
  actor: agent,
  stage: z.enum(['plan_review', 'code_review']),
  verdict: collaborationReviewVerdictSchema,
  /** This result discharges an older Plan review obligation only. */
  supplementPlanReturn: z.literal(true).optional(),
  inputSequence: z.number().int().nonnegative(),
  planReference: collaborationPlanReferenceSchema.optional(),
  scopeRef: collaborationDocumentSchema.optional(),
  document: collaborationDocumentSchema,
  /** Set when an explicit fix run targeting this review settles cleanly (including 0-diff completions). */
  resolvedByRunId: z.string().uuid().optional(),
  /** Set when a workspace checkpoint restore or undo supersedes this code review. */
  supersededByRestore: z.literal(true).optional(),
})
export type CollaborationReview = z.infer<typeof collaborationReviewSchema>

export const collaborationAskRefSchema = z.strictObject({
  taskId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
})
export type CollaborationAskRef = z.infer<typeof collaborationAskRefSchema>

/**
 * One bounded semantic input basis: the last material user input, plus the
 * settled receipt that proved it. A chain of pure replies keeps one flat level.
 */
const collaborationInputBasisSchema = z.strictObject({
  inputSequence: z.number().int().nonnegative(),
  settled: z
    .strictObject({
      runId: z.string().uuid(),
      inputSequence: z.number().int().nonnegative(),
    })
    .optional(),
})
export type CollaborationInputBasis = z.infer<typeof collaborationInputBasisSchema>

/** The host freezes the current basis before accepting the next user input. */
export const collaborationReplyIntentBasisSchema = z
  .strictObject({
    kind: z.enum(['ask_only', 'explanation_only', 'repair_role_request']),
    inputId: z.string().uuid(),
    inputDigest: workflowInputDigest,
    priorInputSequence: z.number().int().nonnegative(),
    taskRevision: z.number().int().nonnegative(),
    review: collaborationReviewSchema.optional(),
    stageRoles: taskStageRolesSchema.optional(),
    planReference: collaborationPlanReferenceSchema.optional(),
    /** Settled task state frozen before the Ask's pending input; restored when it finishes. */
    askCheckpoint: z
      .strictObject({
        runId: z.string().uuid().optional(),
        stage: collaborationStageSchema,
        actor: agent,
        status: z.enum(['waiting', 'questions', 'ready', 'failed']),
        automation: z.enum(['active', 'paused']),
        pauseReason: z
          .enum(['user_message', 'user', 'needs_user', 'restart', 'limit', 'failure', 'stopped'])
          .optional(),
        nextStage: collaborationWorkStageSchema.optional(),
        notice: z.string().max(512).optional(),
        planInputSequence: z.number().int().nonnegative().optional(),
        inputBasis: collaborationInputBasisSchema.optional(),
      })
      .optional(),
    askBinding: z
      .strictObject({
        nativeSessionId: z.string().min(1).max(1024),
        generation: z.number().int().positive(),
      })
      .optional(),
    priorReviewControl: z
      .strictObject({
        producerRunId: z.string().uuid(),
        fingerprint: workflowInputDigest,
      })
      .optional(),
  })
  .refine((value) => value.kind !== 'repair_role_request' || Boolean(value.review), {
    message: 'Non-question reply intents keep their immutable review basis.',
    path: ['review'],
  })
  .refine((value) => value.kind !== 'explanation_only' || Boolean(value.askCheckpoint), {
    message: 'An explanation basis requires its frozen checkpoint.',
    path: ['askCheckpoint'],
  })
export type CollaborationReplyIntentBasis = z.infer<typeof collaborationReplyIntentBasisSchema>

/** Covers the control input only. The original review and its authorization remain historical. */
export const collaborationReviewControlCoverageSchema = z.strictObject({
  kind: z.literal('repair_role_request'),
  reviewRunId: z.string().uuid(),
  reviewInputSequence: z.number().int().nonnegative(),
  report: collaborationDocumentSchema,
  scope: collaborationDocumentSchema,
  producerRunId: z.string().uuid(),
  priorInputSequence: z.number().int().nonnegative(),
  inputSequence: z.number().int().nonnegative(),
  inputId: z.string().uuid(),
  inputDigest: workflowInputDigest,
})
export type CollaborationReviewControlCoverage = z.infer<
  typeof collaborationReviewControlCoverageSchema
>

export const collaborationInputOutcomeSchema = z.enum([
  'processed',
  'needs_user',
  'incomplete',
  'explanation_only',
  'repair_role_request',
  'plan_revision_required',
])
export type CollaborationInputOutcome = z.infer<typeof collaborationInputOutcomeSchema>
export const collaborationInputObservationSchema = z.strictObject({
  outcome: collaborationInputOutcomeSchema,
  questions: collaborationQuestionsSchema.optional(),
})
export type CollaborationInputObservation = z.infer<typeof collaborationInputObservationSchema>
export const collaborationInputResultSchema = collaborationInputObservationSchema
  .extend({
    outcome: z.enum(['processed', 'needs_user', 'explanation_only']),
  })
  .refine(
    (value) => (value.outcome === 'needs_user') === Boolean(value.questions),
    'Questions are required for needs_user and forbidden otherwise.',
  )
const collaborationInputProcessingSchema = z.strictObject({
  decision: z
    .strictObject({
      runId: z.string().uuid(),
      inputSequence: z.number().int().nonnegative(),
      messageId: z.string().uuid().optional(),
      questions: collaborationDecisionQuestionsSchema.optional(),
      actor: agent.optional(),
      roleId: z.string().min(1).max(128).optional(),
    })
    .optional(),
  pending: z
    .strictObject({ inputId: z.string().uuid(), inputSequence: z.number().int().nonnegative() })
    .optional(),
  settled: z
    .strictObject({
      runId: z.string().uuid(),
      inputSequence: z.number().int().nonnegative(),
      unchanged: collaborationInputBasisSchema.optional(),
    })
    .optional(),
})
export type CollaborationInputProcessing = z.infer<typeof collaborationInputProcessingSchema>

const collaborationPlanRevisionSchema = z.strictObject({
  origin: z.enum(['user', 'agent']).optional(),
  requestRunId: z.string().uuid(),
  inputSequence: z.number().int().nonnegative(),
  writeRunId: z.string().uuid(),
  planReference: collaborationPlanReferenceSchema,
  priorPlanInputSequence: z.number().int().nonnegative().optional(),
  priorReviewRunId: z.string().uuid().optional(),
  startedRunId: z.string().uuid().optional(),
  returnReview: z
    .strictObject({
      receiptId: z.string().uuid(),
      stage: z.enum(['plan_review', 'code_review']),
    })
    .optional(),
})

/** Frozen at Run admission. Native tools never get to choose these identities. */
// A specialist receives evidence only. This projection cannot serve as a workflow Turn authorization.
export const delegatedWorkflowSourcesSchema = z
  .strictObject({
    taskId: z.string().uuid(),
    stage: collaborationStageSchema,
    inputSequence: z.number().int().nonnegative(),
    taskSummary: z.string().max(1024).optional(),
    planVersion: z.number().int().positive().optional(),
    selectedFindingIds: selectedReviewFindingIdsSchema.optional(),
    documents: z.strictObject({
      task: collaborationDocumentSchema.optional(),
      plan: collaborationDocumentSchema.optional(),
      planRevisionContext: collaborationDocumentSchema.optional(),
      review: collaborationDocumentSchema.optional(),
      findings: collaborationDocumentSchema.optional(),
      reviewScope: collaborationDocumentSchema.optional(),
      sourceManifest: collaborationDocumentSchema.optional(),
      targetedRepair: collaborationDocumentSchema.optional(),
    }),
  })
  .refine((s) => !!s.selectedFindingIds === !!s.documents.targetedRepair)
export type DelegatedWorkflowSources = z.infer<typeof delegatedWorkflowSourcesSchema>

export const collaborationTurnAuthorizationSchema = z.strictObject({
  runId: z.string().uuid(),
  taskId: z.string().uuid(),
  taskRevision: z.number().int().nonnegative(),
  actor: agent,
  roleId: z.string().min(1).max(64).optional(),
  stage: collaborationStageSchema,
  stageRoles: taskStageRolesSchema.optional(),
  /** Host-frozen reply execution mode. Missing on historical Runs retains their original policy. */
  replyMode: z.enum(['plan', 'read_only']).optional(),
  /** Host-verified original write source for an ordinary reply's revision intent. */
  planRevisionWriteRunId: z.string().uuid().optional(),
  /** Read access to evidence retained from an earlier authorized write. */
  planRevisionContextRef: collaborationDocumentSchema.optional(),
  /** Verified continuation of a pending supplementary Plan's user decision. */
  supplementPlanAnswerReceiptId: z.string().uuid().optional(),
  supplementPlanReturn: z
    .strictObject({
      receiptId: z.string().uuid(),
      sourceRunId: z.string().uuid(),
      inputSequence: z.number().int().nonnegative(),
    })
    .optional(),
  inputSequence: z.number().int().nonnegative(),
  planReference: collaborationPlanReferenceSchema.optional(),
  reviewScopeRef: collaborationDocumentSchema.optional(),
  inputBatchRef: collaborationInputBatchReferenceSchema.optional(),
  inputProcessing: collaborationInputProcessingSchema.optional(),
  replyIntentBasis: collaborationReplyIntentBasisSchema.optional(),
  /** Fork history retains the source type without inheriting the reply grant. */
  historicalInputKind: z.literal('ask_only').optional(),
  sourceManifestRef: collaborationDocumentSchema.optional(),
  relayWorkRef: collaborationDocumentSchema.optional(),
  selectedFindingIds: selectedReviewFindingIdsSchema.optional(),
  targetedRepairRef: collaborationDocumentSchema.optional(),
  /** Host-frozen review run ID targeted by an explicit fix (or its retry) turn. */
  repairReviewRunId: z.string().uuid().optional(),
  /** A host-verified user receipt; inherited workflow stage is never write authority. */
  userAuthority: z
    .strictObject({
      receiptId: z.string().uuid(),
      rootReceiptId: z.string().uuid(),
      purpose: z.enum([
        'action',
        'write_continuation',
        'supplement_plan',
        'supplement_code_response',
      ]),
      returnStage: z.enum(['plan_review', 'code_review']).optional(),
      returnActor: agent.optional(),
    })
    .optional(),
})
export type CollaborationTurnAuthorization = z.infer<typeof collaborationTurnAuthorizationSchema>

/** Explicit user confirmation that a new Pact command replaces the unfinished current task. */
export const collaborationReplacementSchema = z.strictObject({
  taskId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
})
export type CollaborationReplacement = z.infer<typeof collaborationReplacementSchema>

export const collaborationTaskSchema = z
  .strictObject({
    protocol: z.literal(COLLABORATION_PROTOCOL),
    id: z.string().uuid(),
    sessionId: z.string().uuid(),
    kind: historicalPactSkillSchema,
    revision: z.number().int().nonnegative(),
    /** With split stages these are the frozen Primary and Secondary identities. */
    owner: agent,
    reviewer: agent,
    rolePolicy: z.literal('split-stages-v1').optional(),
    stageRoles: taskStageRolesSchema.optional(),
    task: z.string(),
    taskDocument: collaborationDocumentSchema.optional(),
    taskMessageId: z.string().uuid(),
    latestUserMessageId: z.string().uuid().optional(),
    stage: collaborationStageSchema,
    actor: agent,
    status: z.enum(['running', 'waiting', 'questions', 'ready', 'complete', 'failed']),
    /** Persistent pause intent; inputProcessing separately gates unanswered or pending input. */
    automation: z.enum(['active', 'paused']),
    pauseReason: z
      .enum(['user_message', 'user', 'needs_user', 'restart', 'limit', 'failure', 'stopped'])
      .optional(),
    runId: z.string().uuid(),
    sourceMessageId: z.string().uuid().optional(),
    authorization: collaborationTurnAuthorizationSchema.optional(),
    inputSequence: z.number().int().nonnegative(),
    handledInputSequence: z.number().int().nonnegative(),
    inputProcessing: collaborationInputProcessingSchema.optional(),
    planVersion: z.number().int().nonnegative(),
    planReference: collaborationPlanReferenceSchema.optional(),
    planInputSequence: z.number().int().nonnegative().optional(),
    review: collaborationReviewSchema.optional(),
    planAcceptanceCoverage: collaborationPlanAcceptanceCoverageSchema.optional(),
    reviewControlCoverage: collaborationReviewControlCoverageSchema.optional(),
    reviewScopeRef: collaborationDocumentSchema.optional(),
    codeRunId: z.string().uuid().optional(),
    /** Only an already-authorized unfinished write may be resumed without a new Repair action. */
    pendingWork: z
      .strictObject({
        stage: z.enum(['implement', 'repair']),
        runId: z.string().uuid(),
        inputSequence: z.number().int().nonnegative(),
        planReference: collaborationPlanReferenceSchema.optional(),
        repairReservationReleased: z.boolean().optional(),
      })
      .optional(),
    /** A material scope change fences off prior write authority until a new Implement admission. */
    planRevision: collaborationPlanRevisionSchema.optional(),
    nextStage: collaborationWorkStageSchema.optional(),
    discussionRounds: z.number().int().nonnegative(),
    reviewCycles: z.number().int().nonnegative(),
    repairAttempts: z.number().int().nonnegative(),
    notice: z.string().max(512).optional(),
    /** Tracks whether the current pause was established specifically by a Plan-sync failure. */
    planSyncPaused: z.boolean().optional(),
    openMode: z.boolean().optional(),
    planAuthor: agent.optional(),
    unreviewedCodeActor: agent.optional(),
    unreviewedPlanActor: agent.optional(),
    lastCodeActor: agent.optional(),
    /** Pending role delegation pausing Phase 1 /plan drafting without failing or spending review rounds. */
    awaitingDelegationId: z.string().uuid().optional(),
    /** Deterministic frozen read-only reviewer role for Phase 1 /plan review (defaults to builtin:advisor). */
    reviewerRoleId: z.string().min(1).max(64).optional(),
    reviewerRoleSlug: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,31}$/u)
      .optional(),
    reviewerRoleDisplayName: z.string().min(1).max(48).optional(),
    /** True when an explicit /plan @role reviewer was retired or changed to write mid-review and needs rebind to @advisor. */
    reviewerRebindRequired: z.boolean().optional(),
    /** Terminal lifecycle record; distinct from a successful Complete outcome. */
    ending: z
      .strictObject({
        clientMessageId: z.string().uuid(),
        taskRevision: z.number().int().nonnegative(),
        endedAt: z.string().datetime(),
        reason: z.enum(['ended', 'replaced']),
        replacementMessageId: z.string().uuid().optional(),
        unreviewedChanges: z.boolean(),
      })
      .optional(),
  })
  .refine((task) => !task.rolePolicy || task.owner !== task.reviewer, {
    message: 'Split collaboration stages require two distinct Agents.',
  })
  .refine((task) => !task.stageRoles || task.rolePolicy === 'split-stages-v1', {
    message: 'Explicit stage roles require frozen Primary and Secondary identities.',
  })
  .refine(
    (task) => {
      const participants: AgentId[] = [task.owner, task.reviewer, task.actor]
      const pushOptional = (id: AgentId | undefined) => {
        if (id) participants.push(id)
      }
      const pushRoles = (roles: TaskStageRoles | undefined) => {
        if (!roles) return
        participants.push(
          roles.planAuthor,
          roles.planReviewer,
          roles.codeAuthor,
          roles.codeReviewer,
        )
      }
      pushRoles(task.stageRoles)
      pushOptional(task.planAuthor)
      pushOptional(task.unreviewedCodeActor)
      pushOptional(task.unreviewedPlanActor)
      pushOptional(task.lastCodeActor)
      pushOptional(task.planReference?.author)
      pushOptional(task.review?.actor)
      pushOptional(task.review?.planReference?.author)
      pushOptional(task.pendingWork?.planReference?.author)
      pushOptional(task.planRevision?.planReference?.author)
      pushOptional(task.planAcceptanceCoverage?.planReference.author)
      pushOptional(task.inputProcessing?.decision?.actor)
      if (task.authorization) {
        participants.push(task.authorization.actor)
        pushRoles(task.authorization.stageRoles)
        pushOptional(task.authorization.planReference?.author)
        pushOptional(task.authorization.userAuthority?.returnActor)
        pushOptional(task.authorization.inputProcessing?.decision?.actor)
        pushOptional(task.authorization.replyIntentBasis?.askCheckpoint?.actor)
        pushOptional(task.authorization.replyIntentBasis?.review?.actor)
        pushOptional(task.authorization.replyIntentBasis?.review?.planReference?.author)
        pushOptional(task.authorization.replyIntentBasis?.planReference?.author)
        pushRoles(task.authorization.replyIntentBasis?.stageRoles)
      }
      if (!task.rolePolicy) {
        return true
      }
      if (task.owner !== task.reviewer) {
        const pair: readonly [AgentId, AgentId] = [task.owner, task.reviewer]
        return participants.every((id) => isAgentInPair(id, pair))
      }
      const distinct = new Set(participants)
      if (distinct.size > 2) return false
      if (distinct.has('agy') && distinct.size > 1) return false
      return true
    },
    {
      message:
        'All collaboration task roles and participants must belong to its frozen 2-member Agent pair.',
    },
  )
export type CollaborationTask = z.infer<typeof collaborationTaskSchema>

/** Compact notification boundary projected from the current collaboration facts. */
export const collaborationNotificationStateSchema = z.enum([
  'working',
  'auto_continue',
  'needs_user',
  'failure',
  'complete',
])
export type CollaborationNotificationState = z.infer<typeof collaborationNotificationStateSchema>
export const collaborationNotificationSchema = z.strictObject({
  taskId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  runId: z.string().uuid(),
  state: collaborationNotificationStateSchema,
  agentId: agent.optional(),
})
export type CollaborationNotification = z.infer<typeof collaborationNotificationSchema>

export const collaborationActionSchema = z.enum([
  'execute',
  'review_code',
  'review_plan',
  'continue_plan_review',
  'rebind_plan_reviewer',
  'fix',
  'resume',
  'retry',
  'recover_plan',
])
export type CollaborationAction = z.infer<typeof collaborationActionSchema>
export const collaborationActionInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    taskId: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    action: collaborationActionSchema,
    clientMessageId: z.string().uuid(),
    selectedFindingIds: selectedReviewFindingIdsSchema.optional(),
    note: z.string().trim().max(32_768).optional(),
    commentIds: z.array(z.string().uuid()).max(MAX_COMMENTS_PER_MESSAGE).optional(),
    expectedCommentsRevision: z.number().int().nonnegative().optional(),
    freezeDrafts: z.boolean().optional(),
  })
  .superRefine((value, context) => {
    const hasFixAttachment =
      value.selectedFindingIds !== undefined ||
      value.note !== undefined ||
      value.commentIds !== undefined ||
      value.expectedCommentsRevision !== undefined ||
      value.freezeDrafts !== undefined
    if (hasFixAttachment && value.action !== 'fix') {
      context.addIssue({
        code: 'custom',
        message: 'selectedFindingIds and fix attachments are only permitted when action is "fix".',
      })
    }
    if (value.commentIds && new Set(value.commentIds).size !== value.commentIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'Comment IDs must be unique.',
        path: ['commentIds'],
      })
    }
    if (value.freezeDrafts === false && (value.commentIds?.length ?? 0) > 0) {
      context.addIssue({
        code: 'custom',
        message: 'commentIds cannot be supplied when freezeDrafts is false.',
        path: ['commentIds'],
      })
    }
    if (
      (value.freezeDrafts === true || (value.commentIds?.length ?? 0) > 0) &&
      value.expectedCommentsRevision === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'expectedCommentsRevision is required when freezing comment drafts with fix.',
        path: ['expectedCommentsRevision'],
      })
    }
  })
export type CollaborationActionInput = z.infer<typeof collaborationActionInputSchema>

export const collaborationActionBasisSchema = z.strictObject({
  handoffId: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  sourceRunId: z.string().uuid().optional(),
  taskId: z.string().uuid(),
  inputSequence: z.number().int().nonnegative(),
  stage: collaborationStageSchema,
  actor: agent,
  planReference: collaborationPlanReferenceSchema.nullable(),
  review: collaborationReviewSchema.nullable(),
  reviewScopeRef: collaborationDocumentSchema.nullable(),
  previousRunId: z.string().uuid().nullable(),
  planRevision: collaborationPlanRevisionSchema.optional(),
  actorBinding: z.strictObject({
    generation: z.number().int().positive(),
    nativeSessionId: z.string().max(1024).nullable(),
    continuationState: z.string().max(128).nullable(),
    permissions: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
})

export const collaborationViewSchema = z
  .strictObject({
    task: collaborationTaskSchema.nullable(),
    reportAvailable: z.boolean().default(false),
    accepted: z.boolean().default(false),
    actionable: z.boolean().default(false),
    availableActions: z.array(collaborationActionSchema).max(7).default([]),
    replacement: z
      .strictObject({
        summary: z.string().max(512),
        unreviewedChanges: z.boolean(),
      })
      .optional(),
    nextStep: z.string().max(160).optional(),
    planSync: z
      .strictObject({
        state: z.literal('recovery_required'),
        kind: z.enum(['plan', 'response']),
        runId: z.string().uuid(),
        retainedVersion: z.number().int().nonnegative(),
      })
      .optional(),
    planSource: z
      .strictObject({ runId: z.string().uuid(), messageId: z.string().uuid() })
      .optional(),
    documents: z
      .array(
        z.strictObject({ key: z.string().min(1).max(100), source: collaborationDocumentSchema }),
      )
      .max(24)
      .optional(),
    received: z
      .strictObject({
        id: z.string().uuid(),
        actor: agent,
        state: z.enum(['accepted', 'blocked', 'cancelled']),
        preview: z.string().max(512),
      })
      .optional(),
    reviewFindings: reviewFindingsSummarySchema.optional(),
  })
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= COLLABORATION_BYTES,
    'Collaboration view exceeds 48 KiB.',
  )
export type CollaborationView = z.infer<typeof collaborationViewSchema>
