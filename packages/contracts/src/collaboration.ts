import { z } from 'zod'

import { MAX_COMMENTS_PER_MESSAGE } from './anchored-comments.js'
import {
  COLLABORATION_PAGE_BYTES,
  collaborationDocumentSchema,
  type CollaborationDocument,
  collaborationInputBatchReferenceSchema,
} from './collaboration-documents.js'
import {
  collaborationDecisionQuestionsSchema,
  collaborationQuestionsSchema,
  collaborationReviewVerdictSchema,
  reviewFindingsSummarySchema,
  selectedReviewFindingIdsSchema,
  type CollaborationReviewVerdict,
} from './review-findings.js'
import { schedulingHandoffSchema } from './scheduling.js'

export * from './collaboration-documents.js'
export * from './review-findings.js'
export * from './scheduling.js'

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
export const PACT_SKILLS = ['plan', 'build', 'review'] as const
export type PactSkill = (typeof PACT_SKILLS)[number]
export const pactSkillSchema = z.enum(PACT_SKILLS)
export const COLLABORATION_PROTOCOL = 'native-workflow-v1' as const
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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256HexUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!
      const w2 = w[i - 2]!
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((word) => word.toString(16).padStart(8, '0')).join('')
}

export const COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS = 256
export const COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS = 1024

/** Deterministic bounded encoding shared by adapter admission, persistence, and cold recovery. */
export function encodeBoundedCollaborationIdentity(
  raw: string,
  maxChars = COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS,
): string {
  if (raw.length <= maxChars) return raw
  const digest = sha256HexUtf8(raw)
  const suffix = `:sha256:${digest}`
  const prefixLimit = Math.max(0, maxChars - suffix.length)
  return `${raw.slice(0, prefixLimit)}${suffix}`
}

export function encodeBoundedOpenPlanCallKey(rawCallKey: string): string {
  return encodeBoundedCollaborationIdentity(rawCallKey, COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS)
}

export function encodeBoundedOpenPlanProgressToken(rawToken: string): string {
  return encodeBoundedCollaborationIdentity(rawToken, COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS)
}

/** Single canonical native Plan ID shared by live promotion and cold Open-mode recovery. */
export function buildBoundedNativePlanId(nativeSessionId: string, suffixId: string): string {
  const direct = `${nativeSessionId}:${suffixId}`
  if (direct.length <= COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS) return direct
  const digest = sha256HexUtf8(`${nativeSessionId}\0${suffixId}`)
  return `${nativeSessionId.slice(0, 480)}:sha256:${digest}`
}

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

export const initialTaskRoleCandidateIdSchema = z.enum([
  'roles_codex_codex',
  'roles_codex_claude',
  'roles_codex_agy',
  'roles_claude_codex',
  'roles_claude_claude',
  'roles_claude_agy',
  'roles_agy_codex',
  'roles_agy_claude',
  'roles_agy_agy',
])
export type InitialTaskRoleCandidateId = z.infer<typeof initialTaskRoleCandidateIdSchema>
export const initialTaskRoleCandidateSchema = z.strictObject({
  id: initialTaskRoleCandidateIdSchema,
  roles: taskStageRolesSchema.refine((roles) => roles.revision === 0, {
    message: 'Initial candidates always start at revision 0.',
  }),
})
export type InitialTaskRoleCandidate = z.infer<typeof initialTaskRoleCandidateSchema>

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
  kind: PactSkill,
  primary: AgentId,
  entryActor?: AgentId,
  secondary?: AgentId,
): AgentId {
  const pair = resolveActiveAgentPair({ primaryAgentId: primary, secondaryAgentId: secondary })
  if (!entryActor) return primary
  if (!isAgentInPair(entryActor, pair)) {
    throw new Error(`Agent ${entryActor} is not a member of active pair [${pair[0]}, ${pair[1]}].`)
  }
  return kind === 'build' ? otherAgent(entryActor, pair) : entryActor
}

export function pactSessionEntryPrimary(
  kind: PactSkill,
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
const CANONICAL_CANDIDATE_AGENT_ORDER: readonly AgentId[] = ['codex', 'claude', 'agy']

export function initialTaskRoleCandidates(
  kind: PactSkill,
  primary: AgentId,
  secondary: AgentId = defaultSecondaryAgent(primary),
): InitialTaskRoleCandidate[] {
  const pair = resolveActiveAgentPair({ primaryAgentId: primary, secondaryAgentId: secondary })
  const defaults = defaultTaskStageRoles(primary, secondary)
  const pairMembers = CANONICAL_CANDIDATE_AGENT_ORDER.filter((id) => isAgentInPair(id, pair))
  const planAuthors: AgentId[] = kind === 'plan' ? pairMembers : [defaults.planAuthor]
  const candidates: InitialTaskRoleCandidate[] = []
  for (const planAuthor of planAuthors) {
    for (const codeAuthor of pairMembers) {
      if (planAuthor === defaults.planAuthor && codeAuthor === defaults.codeAuthor) continue
      candidates.push({
        id: `roles_${planAuthor}_${codeAuthor}`,
        roles: {
          version: 'task-stage-roles-v1',
          revision: 0,
          planAuthor,
          planReviewer: otherAgent(planAuthor, pair),
          codeAuthor,
          codeReviewer: otherAgent(codeAuthor, pair),
        },
      })
    }
  }
  return candidates
}
export function collaborationInitialStage(kind: PactSkill): CollaborationStage {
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
export const collaborationTurnAuthorizationSchema = z.strictObject({
  runId: z.string().uuid(),
  taskId: z.string().uuid(),
  taskRevision: z.number().int().nonnegative(),
  actor: agent,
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
    kind: pactSkillSchema,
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

/**
 * The semantic basis of the workflow's material user input. Pure explanation
 * replies advance the durable input cursor without replacing this basis;
 * receipts, pending input and authorization always use the real cursor.
 */
export function collaborationWorkflowInputBasis(task: CollaborationTask): CollaborationInputBasis {
  const state = task.inputProcessing
  const settled = state?.settled
  if (
    !state?.pending &&
    !state?.decision &&
    settled?.inputSequence === task.inputSequence &&
    settled.unchanged &&
    settled.unchanged.inputSequence <= task.inputSequence
  )
    return settled.unchanged
  return {
    inputSequence: task.inputSequence,
    ...(settled ? { settled: { runId: settled.runId, inputSequence: settled.inputSequence } } : {}),
  }
}

export function isCollaborationOpenMode(
  task: Pick<CollaborationTask, 'openMode' | 'kind' | 'codeRunId'>,
): boolean {
  return task.openMode ?? (task.kind !== 'plan' || Boolean(task.codeRunId))
}

export function collaborationAskMode(
  task: CollaborationTask | undefined,
  authorization: CollaborationTurnAuthorization | undefined = task?.authorization,
): boolean {
  return authorization?.stage === 'reply' && authorization.replyIntentBasis?.kind === 'ask_only'
}

/** Only the assigned Phase 1 plan author may publish or retain a native plan for this root. */
export function collaborationPlanMode(
  task: CollaborationTask | undefined,
  authorization?: CollaborationTurnAuthorization,
): boolean {
  if (!task || collaborationAskMode(task, authorization ?? task.authorization)) return false
  if (isCollaborationOpenMode(task)) return false
  const stage = authorization?.stage ?? task.stage
  const actor = authorization?.actor ?? task.actor
  const planningReply = authorization
    ? authorization.replyMode === 'plan' ||
      (authorization.replyMode === undefined && task.kind === 'plan' && !task.codeRunId)
    : task.kind === 'plan' && !task.codeRunId && !task.pendingWork && !task.planRevision
  return (
    actor === collaborationActor(task, 'plan') &&
    (stage === 'plan' || (stage === 'reply' && planningReply))
  )
}

/** In Open Mode, the active agent may publish a new plan version when not in a read-only stage. */
export function collaborationOpenPlanPublishAllowed(
  task: CollaborationTask | undefined,
  authorization: CollaborationTurnAuthorization | undefined = task?.authorization,
): boolean {
  if (!task || !isCollaborationOpenMode(task) || collaborationAskMode(task, authorization))
    return false
  const stage = authorization?.stage ?? task.stage
  if (['plan', 'plan_review', 'code_review'].includes(stage)) return false
  const actor = authorization?.actor ?? task.actor
  return actor === task.actor
}

/** Shared by both providers; only the assigned plan author with an existing plan may retain it. */
export function collaborationPlanRetentionAllowed(
  task: CollaborationTask | undefined,
  authorization: CollaborationTurnAuthorization | undefined = task?.authorization,
): boolean {
  return Boolean(
    task &&
    authorization &&
    authorization.taskId === task.id &&
    authorization.taskRevision === task.revision &&
    authorization.runId === task.runId &&
    authorization.actor === task.actor &&
    authorization.stage === task.stage &&
    authorization.inputSequence === task.inputSequence &&
    collaborationPlanMode(task, authorization) &&
    authorization.planReference,
  )
}

export const collaborationActionSchema = z.enum([
  'execute',
  'review_code',
  'review_plan',
  'fix',
  'swap_code_roles',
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
  handoff: schedulingHandoffSchema,
  rolePolicy: z.literal('split-stages-v1').optional(),
  stageRoles: taskStageRolesSchema.optional(),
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
export interface CollaborationLimits {
  maxDiscussionRounds: number
  maxReviewCycles: number
  maxRepairAttempts: number
}

export function collaborationRequiresPlan(task: CollaborationTask): boolean {
  if (task.planRevision) return true
  if (isCollaborationOpenMode(task) || task.kind !== 'plan' || task.codeRunId) return false
  const pending = task.pendingWork
  if (pending?.stage !== 'implement') return true
  const unchangedPlan =
    Boolean(pending.planReference && task.planReference) &&
    pending.planReference?.version === task.planReference?.version &&
    pending.planReference?.document.sha256 === task.planReference?.document.sha256 &&
    pending.planReference?.document.bytes === task.planReference?.document.bytes &&
    pending.planReference?.document.chars === task.planReference?.document.chars
  if (!unchangedPlan) return true
  if (pending.inputSequence === task.inputSequence || collaborationPlanAccepted(task)) return false
  // A later processed reply advances the input cursor, not the original write grant.
  // Later replies cannot erase an outstanding review of a genuinely retained/revised Plan.
  return (
    (task.planInputSequence !== undefined &&
      task.planInputSequence > pending.inputSequence &&
      acceptedPlanReview(task)?.review.inputSequence !== task.planInputSequence) ||
    Boolean(collaborationInputGate(task)) ||
    task.handledInputSequence !== task.inputSequence ||
    collaborationInputProcessing(task).settled?.inputSequence !== task.inputSequence
  )
}

function acceptedPlanReview(task: CollaborationTask) {
  const plan = task.planReference
  const review = task.review
  const reference = review?.planReference
  if (
    !plan ||
    review?.stage !== 'plan_review' ||
    review.supplementPlanReturn ||
    review.actor !== collaborationActor(task, 'plan_review') ||
    review.verdict !== 'accepted' ||
    reference?.version !== plan.version ||
    reference.document.sha256 !== plan.document.sha256
  )
    return undefined
  return { plan, review, reference }
}

export function collaborationPlanAccepted(task: CollaborationTask): boolean {
  const accepted = acceptedPlanReview(task)
  const basis = collaborationWorkflowInputBasis(task)
  if (!accepted || collaborationInputGate(task) || task.planInputSequence !== basis.inputSequence)
    return false
  const { plan, review, reference } = accepted
  if (
    task.planRevision &&
    (task.planRevision.returnReview ||
      review.inputSequence < task.planRevision.inputSequence ||
      review.runId === task.planRevision.priorReviewRunId)
  )
    return false
  if (review.inputSequence === basis.inputSequence) return true

  const coverage = task.planAcceptanceCoverage
  const settled = basis.settled
  const sameReference = (ref: CollaborationPlanReference) =>
    ref.version === plan.version &&
    ref.sourceRunId === plan.sourceRunId &&
    ref.sourceMessageId === plan.sourceMessageId &&
    ref.document.id === plan.document.id &&
    ref.document.sha256 === plan.document.sha256 &&
    ref.document.bytes === plan.document.bytes &&
    ref.document.chars === plan.document.chars
  return Boolean(
    task.kind === 'plan' &&
    coverage &&
    coverage.reviewRunId === review.runId &&
    coverage.fromInputSequence === review.inputSequence &&
    coverage.fromInputSequence < coverage.throughInputSequence &&
    coverage.throughInputSequence === basis.inputSequence &&
    settled?.inputSequence === coverage.throughInputSequence &&
    settled.runId === coverage.producerRunId &&
    sameReference(coverage.planReference) &&
    sameReference(reference),
  )
}

const sameCollaborationDocument = (
  left: CollaborationDocument | undefined,
  right: CollaborationDocument,
) =>
  left?.id === right.id &&
  left.sha256 === right.sha256 &&
  left.bytes === right.bytes &&
  left.chars === right.chars

export function collaborationAskAvailable(task: CollaborationTask): boolean {
  return (
    !task.ending &&
    task.status !== 'running' &&
    task.status !== 'complete' &&
    !collaborationInputGate(task) &&
    (task.automation === 'paused' || collaborationNextStage(task) === undefined)
  )
}

/** The reviewer answers for a review checkpoint; other checkpoints use the reply actor. */
export function collaborationAskActor(task: CollaborationTask) {
  return task.stage === 'code_review'
    ? collaborationActor(task, 'code_review')
    : collaborationActor(task, 'reply')
}

/** Exact identity/digest equality for a frozen Plan reference. */
function samePlanReference(
  left: CollaborationPlanReference | undefined,
  right: CollaborationPlanReference,
): boolean {
  return (
    left?.version === right.version &&
    left.sourceRunId === right.sourceRunId &&
    left.sourceMessageId === right.sourceMessageId &&
    left.document.id === right.document.id &&
    left.document.sha256 === right.document.sha256 &&
    left.document.bytes === right.document.bytes &&
    left.document.chars === right.document.chars
  )
}

export function collaborationCanSwapCodeRoles(task: CollaborationTask): boolean {
  return (
    !isCollaborationOpenMode(task) &&
    task.kind === 'plan' &&
    task.rolePolicy === 'split-stages-v1' &&
    !task.ending &&
    task.status === 'ready' &&
    !task.planRevision &&
    !task.codeRunId &&
    !task.pendingWork &&
    task.reviewCycles === 0 &&
    task.repairAttempts === 0 &&
    !collaborationInputGate(task) &&
    collaborationPlanAccepted(task) &&
    (task.stageRoles?.revision ?? 0) < Number.MAX_SAFE_INTEGER
  )
}

/** One action basis for both the review's own input and a settled role-control input. */
export function collaborationCodeReviewCurrent(task: CollaborationTask): boolean {
  const { review, reviewScopeRef, reviewControlCoverage: coverage } = task
  if (
    task.planRevision ||
    collaborationInputGate(task) ||
    review?.stage !== 'code_review' ||
    review.verdict !== 'changes_requested'
  )
    return false
  const basis = collaborationWorkflowInputBasis(task)
  if (review.inputSequence === basis.inputSequence) return true
  return Boolean(
    coverage &&
    coverage.reviewRunId === review.runId &&
    coverage.reviewInputSequence === review.inputSequence &&
    coverage.inputSequence === basis.inputSequence &&
    coverage.reviewInputSequence <= coverage.priorInputSequence &&
    coverage.priorInputSequence + 1 === coverage.inputSequence &&
    sameCollaborationDocument(review.document, coverage.report) &&
    sameCollaborationDocument(review.scopeRef, coverage.scope) &&
    sameCollaborationDocument(reviewScopeRef, coverage.scope),
  )
}

/** Only Phase 1 frozen replies can submit a structured input result. */
export function collaborationInputOutcomeAllowed(
  task: CollaborationTask,
  auth: CollaborationTurnAuthorization | undefined,
  outcome: CollaborationInputOutcome,
): boolean {
  if (isCollaborationOpenMode(task) || (auth?.stage ?? task.stage) === 'collaborate') return false
  if (collaborationAskMode(task, auth)) return false
  if (outcome === 'explanation_only')
    return Boolean(
      auth?.stage === 'reply' &&
      !auth.userAuthority &&
      !auth.supplementPlanAnswerReceiptId &&
      !auth.supplementPlanReturn &&
      auth.replyIntentBasis?.kind !== 'ask_only' &&
      auth.replyIntentBasis?.askCheckpoint?.inputBasis &&
      auth.inputProcessing?.pending?.inputId === auth.replyIntentBasis.inputId &&
      auth.inputProcessing?.pending?.inputSequence === auth.inputSequence,
    )
  if (outcome === 'plan_revision_required' || outcome === 'repair_role_request') return false
  const planning = collaborationPlanMode(task, auth)
  return outcome !== 'processed' || !planning
}

/** Older native-workflow records retain their unresolved questions until proved processed. */
export function collaborationInputProcessing(
  task: CollaborationTask,
): CollaborationInputProcessing {
  if (task.inputProcessing) return task.inputProcessing
  const decision =
    task.status === 'questions' && task.runId !== task.review?.runId
      ? {
          runId: task.runId,
          inputSequence: task.authorization?.inputSequence ?? task.inputSequence,
          ...(task.sourceMessageId ? { messageId: task.sourceMessageId } : {}),
        }
      : task.review?.verdict === 'needs_user'
        ? {
            runId: task.review.runId,
            inputSequence: task.review.inputSequence,
            ...(task.runId === task.review.runId && task.sourceMessageId
              ? { messageId: task.sourceMessageId }
              : {}),
          }
        : undefined
  return {
    ...(decision ? { decision } : {}),
    ...(task.stage === 'reply' &&
    (task.status === 'running' ||
      task.status === 'failed' ||
      task.handledInputSequence < task.inputSequence)
      ? {
          pending: {
            inputId: task.latestUserMessageId ?? task.taskMessageId,
            inputSequence: task.inputSequence,
          },
        }
      : {}),
  }
}

export function collaborationInputGate(
  task: CollaborationTask,
): 'needs_reply' | 'queued' | 'processing' | 'incomplete' | undefined {
  const input = collaborationInputProcessing(task)
  const open = isCollaborationOpenMode(task)
  if (
    !open &&
    task.stage === 'reply' &&
    task.status === 'failed' &&
    !(collaborationAskMode(task) && !input.pending) &&
    (input.settled?.runId !== task.runId || input.settled.inputSequence !== task.inputSequence)
  )
    return 'incomplete'
  if (!input.pending) return input.decision ? 'needs_reply' : undefined
  if (task.status === 'failed')
    return open ? (input.decision ? 'needs_reply' : undefined) : 'incomplete'
  if ((task.stage === 'reply' || task.stage === 'collaborate') && task.status === 'running')
    return 'processing'
  return 'queued'
}

function hasCurrentUnreviewedPlan(task: CollaborationTask): boolean {
  return Boolean(task.unreviewedPlanActor && task.planReference)
}

/** Recompute Phase 1 automatic step from current facts; Open Mode never auto-chains. */
function collaborationResolvedNextStage(task: CollaborationTask): CollaborationStage | undefined {
  if (isCollaborationOpenMode(task)) return undefined
  if (task.planRevision?.returnReview) return task.planRevision.returnReview.stage
  const basis = collaborationWorkflowInputBasis(task)
  if (collaborationRequiresPlan(task)) {
    if (!task.planReference || task.planInputSequence !== basis.inputSequence) return 'plan'
    if (collaborationPlanAccepted(task)) return undefined
    if (
      task.review?.stage === 'plan_review' &&
      task.review.inputSequence === basis.inputSequence &&
      task.review.planReference?.version === task.planReference.version &&
      task.review.verdict === 'changes_requested' &&
      task.nextStage === 'plan'
    )
      return 'plan'
    return 'plan_review'
  }
  return undefined
}

export function collaborationNextStage(task: CollaborationTask): CollaborationStage | undefined {
  return deriveCollaborationDecision(task).nextStage
}

/** Resolve the acting Agent for both Phase 1 split stages and Open Mode collaboration. */
export function collaborationActor(
  task: Pick<
    CollaborationTask,
    | 'owner'
    | 'reviewer'
    | 'rolePolicy'
    | 'stageRoles'
    | 'kind'
    | 'codeRunId'
    | 'pendingWork'
    | 'planRevision'
  > &
    Partial<
      Pick<
        CollaborationTask,
        | 'openMode'
        | 'lastCodeActor'
        | 'unreviewedCodeActor'
        | 'unreviewedPlanActor'
        | 'planAuthor'
        | 'review'
        | 'status'
        | 'runId'
      >
    >,
  stage: CollaborationStage,
) {
  const roles = task.stageRoles
  const taskPair: readonly [AgentId, AgentId] | undefined =
    task.owner !== task.reviewer ? [task.owner, task.reviewer] : undefined
  const defaultCodeAuthor = roles
    ? roles.codeAuthor
    : task.rolePolicy === 'split-stages-v1'
      ? task.reviewer
      : task.owner
  const defaultCodeReviewer = roles
    ? roles.codeReviewer
    : task.rolePolicy === 'split-stages-v1'
      ? task.owner
      : task.reviewer
  const defaultPlanAuthor = roles ? roles.planAuthor : task.owner
  const defaultPlanReviewer = roles ? roles.planReviewer : task.reviewer

  if (isCollaborationOpenMode(task)) {
    if (stage === 'collaborate' || stage === 'reply' || stage === 'respond' || stage === 'repair')
      return task.kind === 'review' && !task.lastCodeActor && stage === 'reply'
        ? defaultCodeReviewer
        : (task.lastCodeActor ?? defaultCodeAuthor)
    if (stage === 'code_review')
      return task.unreviewedCodeActor
        ? otherAgent(task.unreviewedCodeActor, taskPair)
        : task.lastCodeActor
          ? otherAgent(task.lastCodeActor, taskPair)
          : defaultCodeReviewer
    if (stage === 'plan_review')
      return task.unreviewedPlanActor
        ? otherAgent(task.unreviewedPlanActor, taskPair)
        : task.planAuthor
          ? otherAgent(task.planAuthor, taskPair)
          : defaultPlanReviewer
    if (stage === 'implement')
      return task.status === 'running'
        ? (task.lastCodeActor ?? defaultCodeAuthor)
        : task.review?.stage === 'plan_review' &&
            task.review.verdict === 'accepted' &&
            (!task.runId || task.review.runId === task.runId)
          ? otherAgent(task.review.actor, taskPair)
          : (task.lastCodeActor ?? defaultCodeAuthor)
    return task.planAuthor ?? defaultPlanAuthor
  }

  if (stage === 'reply' && task.planRevision) return collaborationActor(task, 'plan')
  if (roles) {
    if (stage === 'plan') return roles.planAuthor
    if (stage === 'plan_review') return roles.planReviewer
    if (stage === 'code_review') return roles.codeReviewer
    if (stage === 'reply')
      return task.kind === 'review'
        ? roles.codeReviewer
        : task.kind === 'plan' && !task.codeRunId && !task.pendingWork
          ? roles.planAuthor
          : roles.codeAuthor
    return roles.codeAuthor
  }
  if (task.rolePolicy === 'split-stages-v1') {
    if (stage === 'plan' || stage === 'code_review') return task.owner
    if (stage === 'reply')
      return task.kind === 'review' ||
        (task.kind === 'plan' && !task.codeRunId && !task.pendingWork)
        ? task.owner
        : task.reviewer
    return task.reviewer
  }
  return stage === 'plan_review' || stage === 'code_review'
    ? task.reviewer
    : stage === 'reply' && task.kind === 'review'
      ? task.reviewer
      : task.owner
}

/** Shared parent target resolver used identically by Main sync UI badges and Utility dispatch. */
export function resolveMainChatSyncTarget(
  primaryAgentId: AgentId,
  task?: Pick<
    CollaborationTask,
    | 'owner'
    | 'reviewer'
    | 'rolePolicy'
    | 'stageRoles'
    | 'kind'
    | 'codeRunId'
    | 'pendingWork'
    | 'planRevision'
    | 'openMode'
    | 'lastCodeActor'
    | 'unreviewedCodeActor'
    | 'unreviewedPlanActor'
    | 'planAuthor'
    | 'review'
    | 'status'
    | 'runId'
  >,
): AgentId {
  return task ? collaborationActor(task, 'reply') : primaryAgentId
}

export function collaborationStageLabel(stage: CollaborationStage, kind?: PactSkill): string {
  return {
    plan: 'Update the plan',
    plan_review: 'Review the current plan',
    implement: kind === 'build' ? 'Implement the task' : 'Implement the accepted plan',
    code_review: 'Review the current changes',
    collaborate: 'Continue collaboration',
    respond: 'Respond to the review',
    repair: 'Repair the reviewed changes',
    reply: 'Reply to your message',
  }[stage]
}

export function collaborationActionPrompt(
  task: Pick<CollaborationTask, 'stage' | 'kind' | 'planVersion' | 'review'>,
  action?: CollaborationAction,
  selectedFindingIds?: readonly string[],
): string {
  if (task.stage === 'plan_review')
    return task.planVersion > 0 ? `Review Plan v${task.planVersion}.` : 'Review the current plan.'
  if (task.stage === 'plan')
    return task.planVersion > 0
      ? `Update Plan v${task.planVersion} based on the review.`
      : 'Draft the plan.'
  if (task.stage === 'implement')
    return task.planVersion > 0 ? `Implement Plan v${task.planVersion}.` : 'Implement the task.'
  if (task.stage === 'code_review') return 'Review the latest code changes.'
  if (task.stage === 'collaborate') {
    if (
      (action === 'fix' || action === 'retry') &&
      selectedFindingIds &&
      selectedFindingIds.length > 0
    ) {
      const normalizedIds = selectedReviewFindingIdsSchema.parse(selectedFindingIds)
      const count = normalizedIds.length
      const noun = count === 1 ? 'finding' : 'findings'
      const ids = normalizedIds.join(', ')
      if (task.review?.stage === 'plan_review') {
        return task.planVersion > 0
          ? `Update Plan v${task.planVersion} for ${count} selected review ${noun} (${ids}).`
          : `Update the plan for ${count} selected review ${noun} (${ids}).`
      }
      return `Fix ${count} selected review ${noun} (${ids}).`
    }
    if (action === 'fix')
      return task.review?.stage === 'plan_review' && task.planVersion > 0
        ? `Update Plan v${task.planVersion} based on the review.`
        : 'Fix the issues from code review.'
    return 'Continue with the previous request.'
  }
  return `${collaborationStageLabel(task.stage, task.kind)}.`
}

export interface CollaborationStageLimit {
  stage: 'plan_review' | 'code_review' | 'repair'
  used: number
  maximum: number
}

/** The projection and actual reservation use the same stage allowance. */
function collaborationStageLimit(
  task: CollaborationTask,
  stage: CollaborationStage | undefined,
  limits: CollaborationLimits,
): CollaborationStageLimit | undefined {
  if (stage === 'plan_review' && task.discussionRounds >= limits.maxDiscussionRounds)
    return { stage, used: task.discussionRounds, maximum: limits.maxDiscussionRounds }
  if (stage === 'code_review' && task.reviewCycles >= limits.maxReviewCycles)
    return { stage, used: task.reviewCycles, maximum: limits.maxReviewCycles }
  if (
    stage === 'repair' &&
    (!task.pendingWork || task.pendingWork.repairReservationReleased) &&
    task.repairAttempts >= limits.maxRepairAttempts
  )
    return { stage, used: task.repairAttempts, maximum: limits.maxRepairAttempts }
  return undefined
}

export interface CollaborationDecision {
  inputGate: ReturnType<typeof collaborationInputGate>
  nextStage: CollaborationStage | undefined
  nextActor: AgentId | undefined
  availableActions: CollaborationAction[]
  continuationLimit: CollaborationStageLimit | undefined
}

/**
 * Returns the active review eligible for `fix` or direct post-review actions.
 * In Open Mode, an unresolved `changes_requested` review stays actionable across
 * pure Q&A `collaborate` turns that produced neither code changes nor a newer plan.
 */
export function activeUnresolvedReview(
  task: Pick<
    CollaborationTask,
    | 'openMode'
    | 'kind'
    | 'runId'
    | 'review'
    | 'codeRunId'
    | 'unreviewedCodeActor'
    | 'unreviewedPlanActor'
    | 'planReference'
    | 'planVersion'
  >,
): CollaborationReview | undefined {
  if (!task.review) return undefined
  if (task.review.supersededByRestore || task.review.resolvedByRunId) return undefined
  if (task.review.runId === task.runId) return task.review
  if (!isCollaborationOpenMode(task) || task.review.verdict !== 'changes_requested') {
    return undefined
  }
  if (task.review.stage === 'code_review') {
    if (task.unreviewedCodeActor) return undefined
    if (task.codeRunId && task.codeRunId === task.runId) return undefined
    return task.review
  }
  if (task.review.stage === 'plan_review') {
    const reviewedRef = task.review.planReference
    if (reviewedRef) {
      if (task.planVersion > reviewedRef.version) return undefined
      if (
        task.planReference &&
        (task.planReference.version !== reviewedRef.version ||
          task.planReference.sourceRunId !== reviewedRef.sourceRunId ||
          task.planReference.document.sha256 !== reviewedRef.document.sha256)
      ) {
        return undefined
      }
    } else if (task.unreviewedPlanActor) {
      return undefined
    }
    if (task.planReference && task.planReference.sourceRunId === task.runId) return undefined
    return task.review
  }
  return undefined
}

/** Resolve next step and available user Proposal actions from current task facts. */
export function deriveCollaborationDecision(
  task: CollaborationTask,
  limits?: CollaborationLimits,
): CollaborationDecision {
  const inputGate = collaborationInputGate(task)
  const open = isCollaborationOpenMode(task)
  const gated = Boolean(task.ending || task.status === 'complete' || inputGate)
  const nextStage = gated || open ? undefined : collaborationResolvedNextStage(task)
  const continuationLimit =
    limits && !open && !gated && task.status !== 'running' && task.status !== 'failed'
      ? collaborationStageLimit(task, nextStage, limits)
      : undefined
  const availableActions: CollaborationAction[] = []

  if (!task.ending && task.status !== 'complete' && !inputGate) {
    if (task.status === 'failed') {
      if (!continuationLimit) availableActions.push('retry')
    } else if (task.status !== 'running') {
      if (open) {
        const latestReview = activeUnresolvedReview(task)
        if (latestReview?.stage === 'code_review') {
          if (latestReview.verdict === 'changes_requested') availableActions.push('fix')
          if (hasCurrentUnreviewedPlan(task)) availableActions.push('review_plan')
        } else if (latestReview?.stage === 'plan_review') {
          if (latestReview.verdict === 'accepted') availableActions.push('execute')
          else if (latestReview.verdict === 'changes_requested') availableActions.push('fix')
          if (task.unreviewedCodeActor) availableActions.push('review_code')
        } else {
          const hasPlan = hasCurrentUnreviewedPlan(task)
          const hasCode = Boolean(task.unreviewedCodeActor)
          if (
            hasCode &&
            task.codeRunId === task.runId &&
            task.planReference?.sourceRunId !== task.runId
          ) {
            availableActions.push('review_code')
            if (hasPlan) availableActions.push('review_plan')
          } else {
            if (hasPlan) availableActions.push('review_plan')
            if (hasCode) availableActions.push('review_code')
          }
        }
      } else if (collaborationPlanAccepted(task)) {
        availableActions.push('execute')
        if (collaborationCanSwapCodeRoles(task)) availableActions.push('swap_code_roles')
      } else if (nextStage === 'plan_review') {
        if (continuationLimit) availableActions.push('execute')
        else availableActions.push('review_plan')
      } else if (nextStage === 'plan' && task.automation === 'paused') {
        availableActions.push('resume')
      }
    }
  }

  return {
    inputGate,
    nextStage,
    nextActor: nextStage ? collaborationActor(task, nextStage) : undefined,
    availableActions,
    continuationLimit,
  }
}

export function collaborationAvailableActions(task: CollaborationTask): CollaborationAction[] {
  return deriveCollaborationDecision(task).availableActions
}

export function collaborationContinuationLimit(
  task: CollaborationTask,
  limits: CollaborationLimits,
): CollaborationStageLimit | undefined {
  return deriveCollaborationDecision(task, limits).continuationLimit
}

export type CollaborationTransitionReason =
  | { kind: 'limit'; limit: CollaborationStageLimit }
  | {
      kind:
        | 'ended'
        | 'complete'
        | 'recorded_control_action'
        | 'recovery_only'
        | 'input_pending'
        | 'not_paused'
        | 'running'
        | 'paused'
        | 'plan_not_accepted'
        | 'review_not_current'
        | 'no_next_step'
        | 'unavailable_action'
    }

export class CollaborationTransitionError extends Error {
  constructor(
    readonly reason: CollaborationTransitionReason,
    message: string,
  ) {
    super(message)
    this.name = 'CollaborationTransitionError'
  }
}

/** Advance Phase 1 automatically between plan and plan_review. Open Mode never auto-chains. */
export function advanceAutomaticCollaboration(
  task: CollaborationTask,
  limits: CollaborationLimits,
): CollaborationTask {
  if (isCollaborationOpenMode(task))
    throw new CollaborationTransitionError(
      { kind: 'no_next_step' },
      'Open collaboration does not auto-advance.',
    )
  if (task.ending)
    throw new CollaborationTransitionError(
      { kind: 'ended' },
      'This task has already ended. Start a new task instead.',
    )
  if (task.status === 'complete')
    throw new CollaborationTransitionError(
      { kind: 'complete' },
      'This collaboration is already complete.',
    )
  if (task.status === 'running')
    throw new CollaborationTransitionError(
      { kind: 'running' },
      'The current Agent is still working.',
    )
  if (task.automation === 'paused')
    throw new CollaborationTransitionError(
      { kind: 'paused' },
      'Continue collaboration before starting its next action.',
    )
  const decision = deriveCollaborationDecision(task, limits)
  if (decision.inputGate)
    throw new CollaborationTransitionError(
      { kind: 'input_pending' },
      'Reply to the questions and wait until your reply has been processed before continuing collaboration.',
    )
  if (decision.continuationLimit)
    throw new CollaborationTransitionError(
      { kind: 'limit', limit: decision.continuationLimit },
      'Plan review limit reached.',
    )
  const stage = decision.nextStage
  if (stage !== 'plan' && stage !== 'plan_review')
    throw new CollaborationTransitionError(
      { kind: 'no_next_step' },
      'This task has no next automatic step.',
    )
  const next = structuredClone(task)
  if (stage === 'plan_review') next.discussionRounds++
  next.stage = stage
  next.actor = collaborationActor(next, stage)
  next.status = 'running'
  next.nextStage = undefined
  next.authorization = undefined
  next.notice = undefined
  next.revision++
  return collaborationTaskSchema.parse(next)
}

/** Reserve counters before dispatch; proven-unsent reservations alone may be released. */
export function advanceCollaboration(
  task: CollaborationTask,
  action: CollaborationAction,
  limits: CollaborationLimits,
): CollaborationTask {
  if (task.ending)
    throw new CollaborationTransitionError(
      { kind: 'ended' },
      'This task has already ended. Start a new task instead.',
    )
  if (task.status === 'complete')
    throw new CollaborationTransitionError(
      { kind: 'complete' },
      'This collaboration is already complete.',
    )
  if (action === 'swap_code_roles')
    throw new CollaborationTransitionError(
      { kind: 'recorded_control_action' },
      'Swapping initial implementer is a recorded control action, not a workflow turn.',
    )
  if (action === 'recover_plan')
    throw new CollaborationTransitionError(
      { kind: 'recovery_only' },
      'Plan recovery checks the original source; it cannot advance collaboration.',
    )
  const decision = deriveCollaborationDecision(task, limits)
  const next = structuredClone(task)
  const open = isCollaborationOpenMode(next)
  if (decision.inputGate)
    throw new CollaborationTransitionError(
      { kind: 'input_pending' },
      'Reply to the questions and wait until your reply has been processed before continuing collaboration.',
    )
  if (task.status === 'running')
    throw new CollaborationTransitionError(
      { kind: 'running' },
      'The current Agent is still working.',
    )

  if (action === 'retry') {
    const legacyPendingAfterReply =
      !next.openMode &&
      Boolean(next.pendingWork) &&
      (next.pendingWork?.stage === 'implement' || next.pendingWork?.stage === 'repair') &&
      (task.status === 'waiting' || task.status === 'ready') &&
      !decision.inputGate
    if (task.status !== 'failed' && !legacyPendingAfterReply)
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'Only a stopped or failed turn can be retried.',
      )
    if (legacyPendingAfterReply && next.pendingWork) {
      next.stage = next.pendingWork.stage
      next.actor = collaborationActor(next, next.pendingWork.stage)
    } else if (
      !open &&
      next.stage === 'plan_review' &&
      next.discussionRounds < limits.maxDiscussionRounds
    )
      next.discussionRounds++
    if (open && next.stage === 'reply') next.stage = 'collaborate'
    next.automation = 'active'
    next.pauseReason = undefined
    next.status = 'running'
    next.nextStage = undefined
    next.authorization = undefined
    next.notice = undefined
    next.revision++
    return collaborationTaskSchema.parse(next)
  }

  let stage: CollaborationStage | undefined
  let actor: AgentId | undefined
  const nextPair: readonly [AgentId, AgentId] | undefined =
    next.owner !== next.reviewer ? [next.owner, next.reviewer] : undefined

  if (action === 'resume') {
    if (task.automation !== 'paused' || open || decision.nextStage !== 'plan')
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'No paused plan update can be resumed here.',
      )
    stage = 'plan'
    actor = collaborationActor(next, 'plan')
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'execute') {
    const phase1AtLimit =
      !open &&
      Boolean(next.planReference) &&
      next.planInputSequence === collaborationWorkflowInputBasis(next).inputSequence &&
      next.discussionRounds >= limits.maxDiscussionRounds
    const openPlanAccepted =
      open &&
      next.review?.runId === next.runId &&
      next.review.stage === 'plan_review' &&
      next.review.verdict === 'accepted'
    if (!((!open && (collaborationPlanAccepted(next) || phase1AtLimit)) || openPlanAccepted))
      throw new CollaborationTransitionError(
        { kind: 'plan_not_accepted' },
        'The current plan is not ready for implementation.',
      )
    actor = open ? otherAgent(next.review!.actor, nextPair) : collaborationActor(next, 'implement')
    stage = 'implement'
    next.openMode = true
    next.lastCodeActor = actor
    next.unreviewedPlanActor = undefined
    next.pendingWork = undefined
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'review_plan') {
    if (!next.planReference)
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'No plan version is available to review.',
      )
    if (open) {
      if (!hasCurrentUnreviewedPlan(next))
        throw new CollaborationTransitionError(
          { kind: 'unavailable_action' },
          'The current plan revision does not need review.',
        )
      actor = otherAgent(next.unreviewedPlanActor!, nextPair)
      next.automation = 'active'
      next.pauseReason = undefined
    } else {
      const limit = collaborationStageLimit(next, 'plan_review', limits)
      if (limit)
        throw new CollaborationTransitionError(
          { kind: 'limit', limit },
          'Plan review limit reached.',
        )
      actor = collaborationActor(next, 'plan_review')
      next.discussionRounds++
      next.automation = 'active'
      next.pauseReason = undefined
    }
    stage = 'plan_review'
  } else if (action === 'review_code') {
    if (!next.unreviewedCodeActor)
      throw new CollaborationTransitionError(
        { kind: 'review_not_current' },
        'There are no unreviewed code changes.',
      )
    actor = otherAgent(next.unreviewedCodeActor, nextPair)
    stage = 'code_review'
    next.openMode = true
    next.reviewCycles++
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'fix') {
    if (!open || task.status === 'failed')
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'Fix is only available after a review requests changes in open collaboration.',
      )
    const latestReview = activeUnresolvedReview(next)
    if (
      !latestReview ||
      (latestReview.stage !== 'code_review' && latestReview.stage !== 'plan_review') ||
      latestReview.verdict !== 'changes_requested' ||
      !decision.availableActions.includes('fix')
    )
      throw new CollaborationTransitionError(
        { kind: 'review_not_current' },
        'There is no review requesting changes.',
      )
    actor = otherAgent(latestReview.actor, nextPair)
    stage = 'collaborate'
    next.openMode = true
    if (latestReview.stage === 'code_review') {
      next.repairAttempts++
      next.lastCodeActor = actor
    }
    next.automation = 'active'
    next.pauseReason = undefined
  }

  if (!stage || !actor)
    throw new CollaborationTransitionError(
      { kind: 'unavailable_action' },
      'This collaboration action is unavailable.',
    )

  next.stage = stage
  next.actor = actor
  next.status = 'running'
  next.nextStage = undefined
  next.authorization = undefined
  next.notice = undefined
  next.revision++
  return collaborationTaskSchema.parse(next)
}

type CollaborationSettlementDecision = NonNullable<
  NonNullable<CollaborationTask['inputProcessing']>['decision']
>
type CollaborationReviewAuthorization = CollaborationTurnAuthorization & {
  stage: 'plan_review' | 'code_review'
}
type CollaborationWorkAuthorization = CollaborationTurnAuthorization & {
  stage: 'implement' | 'repair' | 'respond'
}
export type CollaborationStageSettlement =
  | { kind: 'unavailable'; reason: 'effects' | 'source' | 'reply' | 'recovered_reply' }
  | {
      kind: 'interrupted'
      authorization: CollaborationTurnAuthorization
      stopped: boolean
      unstarted: boolean
      failed: boolean
      ended: boolean
      effectsSettled: boolean
      completeResponse: boolean
      reservation?: 'discussionRounds' | 'reviewCycles' | 'repairAttempts'
      supplementReviewState?: 'pending' | 'fulfilled' | 'not_required'
      notice?: string
    }
  | { kind: 'reply' }
  | { kind: 'recovered_reply' }
  | { kind: 'recovered_plan'; actor?: AgentId }
  | {
      kind: 'plan'
      authorization: CollaborationTurnAuthorization
      settled: boolean
      supersededInput: boolean
      observed: boolean
      decision?: CollaborationSettlementDecision
    }
  | {
      kind: 'review'
      authorization: CollaborationReviewAuthorization
      verdict: CollaborationReviewVerdict
      verdictConflict: boolean
      supersededInput: boolean
      document?: CollaborationDocument
      decision?: CollaborationSettlementDecision
    }
  | {
      kind: 'work'
      authorization: CollaborationWorkAuthorization
      hasCodeChanges?: boolean
      hasPublishedPlan?: boolean
      planCaptureFailed?: boolean
      decision?: CollaborationSettlementDecision
    }
  | {
      kind: 'collaborate'
      authorization: CollaborationTurnAuthorization
      hasCodeChanges: boolean
      hasPublishedPlan: boolean
      planCaptureFailed?: boolean
      decision?: CollaborationSettlementDecision
    }
  | { kind: 'input_processed'; runId: string; inputSequence: number }
  | { kind: 'input_control'; inputSequence: number }
  | { kind: 'input_needs_user'; decision: CollaborationSettlementDecision }
  | { kind: 'input_unconfirmed' }
  | { kind: 'input_plan_withdrawn' }

function preservedExplicitPauseReason(
  task: Pick<CollaborationTask, 'automation' | 'pauseReason'>,
): CollaborationTask['pauseReason'] | undefined {
  return task.automation === 'paused' &&
    task.pauseReason !== undefined &&
    task.pauseReason !== 'failure'
    ? task.pauseReason
    : undefined
}

/** Apply only host-verified facts. Does not authorize work, persist, or increment revision. */
export function settleCollaborationStage(
  task: CollaborationTask,
  settlement: CollaborationStageSettlement,
): CollaborationTask {
  const next = structuredClone(task)
  switch (settlement.kind) {
    case 'unavailable': {
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = 'failure'
      next.notice =
        settlement.reason === 'effects'
          ? 'Background changes from the last turn didn’t finish saving.'
          : settlement.reason === 'source'
            ? 'Full response text isn’t available.'
            : 'Couldn’t confirm whether this turn finished.'
      break
    }
    case 'interrupted': {
      const auth = settlement.authorization
      const legacyStage =
        !next.openMode &&
        Boolean(next.pendingWork) &&
        (auth.stage === 'implement' || auth.stage === 'repair')
          ? auth.stage
          : undefined
      const open = isCollaborationOpenMode(next) || auth.stage === 'collaborate'
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = settlement.stopped ? 'stopped' : 'failure'
      delete next.planSyncPaused
      next.notice = settlement.stopped ? undefined : settlement.notice?.slice(0, 512)
      if (legacyStage) {
        next.openMode = next.codeRunId ? false : undefined
        next.nextStage = undefined
        next.pendingWork = {
          ...next.pendingWork!,
          stage: legacyStage,
          runId: auth.runId,
          inputSequence: auth.inputSequence,
        }
        next.inputProcessing = { ...collaborationInputProcessing(next), pending: undefined }
      } else if (open) {
        next.openMode = true
        next.nextStage = undefined
        next.pendingWork = undefined
        next.inputProcessing = { ...collaborationInputProcessing(next), pending: undefined }
      } else {
        if (auth.stage !== 'reply' && auth.stage !== 'respond') next.nextStage = auth.stage
      }
      if (settlement.unstarted && settlement.reservation)
        next[settlement.reservation] = Math.max(0, next[settlement.reservation] - 1)
      break
    }
    case 'reply': {
      next.status = 'waiting'
      if (isCollaborationOpenMode(next)) next.nextStage = undefined
      else if (collaborationRequiresPlan(next))
        next.nextStage =
          next.planReference && next.planInputSequence === next.inputSequence
            ? 'plan_review'
            : 'plan'
      break
    }
    case 'recovered_reply': {
      next.status = 'waiting'
      const stage = deriveCollaborationDecision(next).nextStage
      next.nextStage = stage === 'reply' ? undefined : stage
      break
    }
    case 'recovered_plan': {
      if (isCollaborationOpenMode(next)) {
        const decision = collaborationInputProcessing(next).decision
        next.status = decision && decision.runId === next.runId ? 'questions' : 'waiting'
        next.nextStage = undefined
        const pausedByPlanSync =
          next.planSyncPaused === true ||
          (next.pauseReason === 'failure' && next.notice === COLLABORATION_PLAN_SYNC_FAILURE_NOTICE)
        if (pausedByPlanSync && next.pauseReason === 'failure') {
          next.automation = 'active'
          next.pauseReason = undefined
          next.notice = undefined
        } else if (next.notice === COLLABORATION_PLAN_SYNC_FAILURE_NOTICE) {
          next.notice = undefined
        }
        delete next.planSyncPaused
        if (settlement.actor) next.unreviewedPlanActor = settlement.actor
      } else {
        next.status = 'waiting'
        next.nextStage = 'plan_review'
        next.notice = undefined
        delete next.planSyncPaused
        if (next.pauseReason === 'failure') next.pauseReason = 'user'
      }
      break
    }
    case 'plan': {
      if (settlement.settled) {
        next.status = 'waiting'
        next.nextStage = 'plan_review'
        next.unreviewedPlanActor = undefined
        next.notice = undefined
      } else if (settlement.supersededInput) {
        next.status = 'waiting'
        next.nextStage = 'plan'
      } else if (settlement.decision) {
        next.status = 'questions'
        next.nextStage = 'plan'
        next.inputProcessing = {
          ...collaborationInputProcessing(next),
          decision: settlement.decision,
        }
        next.notice = undefined
      } else {
        next.status = 'failed'
        next.nextStage = 'plan'
        next.automation = 'paused'
        next.pauseReason = 'failure'
        next.notice = settlement.observed
          ? 'The latest plan hasn’t finished syncing to Pact.'
          : 'The agent finished without saving a plan.'
      }
      break
    }
    case 'review': {
      const auth = settlement.authorization
      const open = isCollaborationOpenMode(next)
      next.planAcceptanceCoverage = undefined
      next.reviewControlCoverage = undefined
      if (
        open &&
        !settlement.supersededInput &&
        next.inputProcessing?.pending?.inputSequence === auth.inputSequence &&
        settlement.verdict !== 'needs_user'
      ) {
        next.inputProcessing = { settled: { runId: auth.runId, inputSequence: auth.inputSequence } }
      }
      if (settlement.document)
        next.review = {
          runId: auth.runId,
          actor: auth.actor,
          stage: auth.stage,
          verdict: settlement.verdict,
          inputSequence: auth.inputSequence,
          ...(auth.planReference ? { planReference: auth.planReference } : {}),
          ...(auth.reviewScopeRef ? { scopeRef: auth.reviewScopeRef } : {}),
          document: settlement.document,
        }
      const currentBasis =
        auth.inputSequence === next.inputSequence &&
        (auth.stage !== 'plan_review' ||
          (auth.planReference?.version === next.planReference?.version &&
            auth.planReference?.document.sha256 === next.planReference?.document.sha256))
      if (
        currentBasis &&
        ((auth.stage === 'plan_review' && settlement.verdict === 'accepted') ||
          (auth.stage === 'code_review' &&
            (settlement.verdict === 'accepted' || settlement.verdict === 'changes_requested')))
      ) {
        if (auth.stage === 'plan_review') next.unreviewedPlanActor = undefined
        if (auth.stage === 'code_review') next.unreviewedCodeActor = undefined
      }
      if (open && settlement.verdict !== 'incomplete') {
        const incomingExplicitPauseReason = preservedExplicitPauseReason(task)
        if (incomingExplicitPauseReason) {
          next.automation = 'paused'
          next.pauseReason = incomingExplicitPauseReason
        } else {
          next.automation = 'active'
          next.pauseReason = undefined
        }
      }
      if (settlement.verdict === 'accepted' && currentBasis) {
        if (auth.stage === 'plan_review') {
          next.status = open ? 'waiting' : 'ready'
        } else {
          next.status = next.kind === 'plan' ? 'waiting' : 'complete'
        }
        next.nextStage = undefined
        next.notice = undefined
      } else if (settlement.verdict === 'changes_requested' && currentBasis) {
        next.status = 'waiting'
        next.nextStage = auth.stage === 'plan_review' && !open ? 'plan' : undefined
        next.notice = undefined
      } else if (settlement.verdict === 'incomplete') {
        next.status = 'failed'
        next.nextStage = open ? undefined : auth.stage
        next.automation = 'paused'
        next.pauseReason = 'failure'
        next.notice = settlement.verdictConflict
          ? 'The review returned conflicting results.'
          : 'The review didn’t return a complete result.'
      } else if (settlement.verdict === 'needs_user') {
        if (!settlement.decision)
          throw new Error('A needs_user review requires a supplied decision.')
        const priorInput = collaborationInputProcessing(next)
        const newerPending =
          priorInput.pending && priorInput.pending.inputSequence > auth.inputSequence
            ? priorInput.pending
            : undefined
        next.status = 'questions'
        next.nextStage = open ? undefined : auth.stage === 'plan_review' ? 'plan' : 'code_review'
        next.inputProcessing = {
          ...priorInput,
          pending: newerPending,
          decision: settlement.decision,
        }
        next.notice = undefined
      } else {
        next.status = 'waiting'
        next.nextStage = auth.stage === 'plan_review' && !open ? 'plan' : undefined
      }
      break
    }
    case 'work': {
      const auth = settlement.authorization
      const priorInput = collaborationInputProcessing(next)
      const newerPending =
        priorInput.pending && priorInput.pending.inputSequence > auth.inputSequence
          ? priorInput.pending
          : undefined
      const incomingExplicitPauseReason = preservedExplicitPauseReason(task)
      next.openMode = true
      if (incomingExplicitPauseReason) {
        next.automation = 'paused'
        next.pauseReason = incomingExplicitPauseReason
      } else {
        next.automation = 'active'
        next.pauseReason = undefined
      }
      delete next.planSyncPaused
      next.status = settlement.decision ? 'questions' : 'waiting'
      next.nextStage = undefined
      next.pendingWork = undefined
      next.notice = undefined
      if (settlement.decision) {
        next.inputProcessing = {
          ...priorInput,
          pending: newerPending,
          decision: settlement.decision,
        }
      }
      next.lastCodeActor = auth.actor
      if (settlement.hasCodeChanges !== false) {
        next.codeRunId = auth.runId
        next.unreviewedCodeActor = auth.actor
      }
      if (settlement.hasPublishedPlan) {
        next.unreviewedPlanActor = auth.actor
      } else if (settlement.planCaptureFailed) {
        if (!settlement.decision) next.status = 'failed'
        next.automation = 'paused'
        if (incomingExplicitPauseReason) {
          next.pauseReason = incomingExplicitPauseReason
          delete next.planSyncPaused
        } else {
          next.pauseReason = 'failure'
          next.planSyncPaused = true
        }
        next.notice = COLLABORATION_PLAN_SYNC_FAILURE_NOTICE
      }
      break
    }
    case 'collaborate': {
      const auth = settlement.authorization
      const priorInput = collaborationInputProcessing(next)
      const newerPending =
        priorInput.pending && priorInput.pending.inputSequence > auth.inputSequence
          ? priorInput.pending
          : undefined
      const incomingExplicitPauseReason = preservedExplicitPauseReason(task)
      next.openMode = true
      if (incomingExplicitPauseReason) {
        next.automation = 'paused'
        next.pauseReason = incomingExplicitPauseReason
      } else {
        next.automation = 'active'
        next.pauseReason = undefined
      }
      delete next.planSyncPaused
      next.pendingWork = undefined
      next.nextStage = undefined
      next.notice = undefined
      if (settlement.decision) {
        next.status = 'questions'
        next.inputProcessing = {
          ...priorInput,
          pending: newerPending,
          decision: settlement.decision,
        }
      } else {
        next.status = 'waiting'
        next.inputProcessing = {
          ...(newerPending ? { pending: newerPending } : {}),
          settled: { runId: auth.runId, inputSequence: auth.inputSequence },
        }
      }
      if (settlement.hasCodeChanges) {
        next.codeRunId = auth.runId
        next.lastCodeActor = auth.actor
        next.unreviewedCodeActor = auth.actor
      }
      if (
        !settlement.decision &&
        auth.repairReviewRunId &&
        next.review &&
        next.review.runId === auth.repairReviewRunId &&
        next.review.verdict === 'changes_requested'
      ) {
        next.review = { ...next.review, resolvedByRunId: auth.runId }
      }
      if (settlement.hasPublishedPlan) {
        next.unreviewedPlanActor = auth.actor
      } else if (settlement.planCaptureFailed) {
        if (!settlement.decision) next.status = 'failed'
        next.automation = 'paused'
        if (incomingExplicitPauseReason) {
          next.pauseReason = incomingExplicitPauseReason
          delete next.planSyncPaused
        } else {
          next.pauseReason = 'failure'
          next.planSyncPaused = true
        }
        next.notice = COLLABORATION_PLAN_SYNC_FAILURE_NOTICE
      }
      break
    }
    case 'input_processed': {
      next.inputProcessing = {
        settled: { runId: settlement.runId, inputSequence: settlement.inputSequence },
      }
      next.notice = undefined
      break
    }
    case 'input_control': {
      next.inputProcessing = {}
      next.handledInputSequence = settlement.inputSequence
      next.status = 'waiting'
      next.nextStage = undefined
      break
    }
    case 'input_needs_user': {
      const inputProcessing = collaborationInputProcessing(next)
      next.status = 'questions'
      next.inputProcessing = {
        ...inputProcessing,
        pending: undefined,
        decision: settlement.decision,
      }
      next.notice = undefined
      break
    }
    case 'input_unconfirmed': {
      next.inputProcessing = collaborationInputProcessing(next)
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = 'failure'
      next.notice = 'Couldn’t confirm your reply.'
      break
    }
    case 'input_plan_withdrawn': {
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = 'failure'
      next.notice = 'A newer message was cancelled.'
      break
    }
  }
  const settled = next.inputProcessing?.settled
  if (
    settled?.unchanged &&
    ((settlement.kind === 'plan' && settlement.settled) ||
      (settlement.kind === 'review' && next.review?.runId === settlement.authorization.runId) ||
      settlement.kind === 'work' ||
      settlement.kind === 'collaborate')
  ) {
    if (
      settlement.kind === 'review' &&
      settlement.authorization.stage === 'plan_review' &&
      next.planReference &&
      samePlanReference(settlement.authorization.planReference, next.planReference) &&
      next.planInputSequence === settled.unchanged?.inputSequence
    )
      next.planInputSequence = settlement.authorization.inputSequence
    next.inputProcessing = {
      ...next.inputProcessing,
      settled: { runId: settled.runId, inputSequence: settled.inputSequence },
    }
  }
  return next
}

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
