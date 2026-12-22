import { z } from 'zod'

export const LEAD_ROLE_ID = 'lead' as const
export const BUILTIN_ADVISOR_ROLE_ID = 'builtin:advisor' as const

export const roleCapabilitySchema = z.enum(['read_only', 'write'])
export type RoleCapability = z.infer<typeof roleCapabilitySchema>

export const rolePersistenceSchema = z.enum(['persistent', 'ephemeral_cold'])
export type RolePersistence = z.infer<typeof rolePersistenceSchema>

export const roleThreadModeSchema = z.enum(['role_session', 'fresh_thread', 'resume_delegation'])
export type RoleThreadMode = z.infer<typeof roleThreadModeSchema>

export const contextModeSchema = z.enum(['clean_brief', 'incremental_handoff', 'brief_on_demand'])
export type ContextMode = z.infer<typeof contextModeSchema>

export const turnWriteAccessSchema = z.enum(['read_only', 'write'])
export type TurnWriteAccess = z.infer<typeof turnWriteAccessSchema>

export type RoleInvocation =
  | { readonly kind: 'lead' }
  | {
      readonly kind: 'direct'
      readonly independentReview?: true | undefined
      readonly resumeFromRunId?: string | undefined
    }
  | { readonly kind: 'delegated'; readonly resumeDelegationId?: string | undefined }
  | { readonly kind: 'lead_clarification' }

export interface RoleExecutionPolicyInput {
  readonly roleId: string
  readonly capability: RoleCapability
  readonly turnWriteAccess: TurnWriteAccess
  readonly invocation: RoleInvocation
  readonly collaborationStage?: RolePersistenceContext['collaborationStage'] | null | undefined
  readonly planReviewReply?: boolean | undefined
  readonly strictFrozenReadOnly?: boolean | undefined
  readonly isSideChat?: boolean | undefined
}

export type RoleExecutionPolicyResult =
  | {
      readonly ok: true
      readonly threadMode: RoleThreadMode
      readonly rolePersistence: RolePersistence
      readonly contextMode: ContextMode
      /** Whether the native CLI thread should persist on disk (non-ephemeral) for follow-up resume. */
      readonly persistNativeThread: boolean
      readonly syncWorkspace: boolean
      readonly historyAccess: 'none' | 'search' | 'session_history' | 'workflow'
    }
  | {
      readonly ok: false
      readonly code: 'invalid_arguments'
      readonly message: string
      readonly nextStep: string
    }

const invalidRoleInvocation = (message: string) => ({
  ok: false as const,
  code: 'invalid_arguments' as const,
  message,
  nextStep: 'Start a fresh independent read-only review instead.',
})

export function resolveRoleExecutionPolicy(
  input: RoleExecutionPolicyInput,
): RoleExecutionPolicyResult {
  const { invocation, capability, turnWriteAccess, roleId, collaborationStage } = input
  const lead = invocation.kind === 'lead'
  if ((lead || invocation.kind === 'lead_clarification') !== (roleId === LEAD_ROLE_ID))
    return invalidRoleInvocation('The invocation does not match the assigned role.')
  if (invocation.kind === 'lead_clarification')
    return {
      ok: true,
      threadMode: 'fresh_thread',
      rolePersistence: 'ephemeral_cold',
      contextMode: 'incremental_handoff',
      persistNativeThread: false,
      syncWorkspace: false,
      historyAccess: 'none',
    }
  const delegated = invocation.kind === 'delegated'
  const independent = invocation.kind === 'direct' && invocation.independentReview
  const resume = delegated
    ? invocation.resumeDelegationId
    : invocation.kind === 'direct'
      ? invocation.resumeFromRunId
      : undefined
  const reader = capability === 'read_only' && turnWriteAccess === 'read_only' && !lead
  const ordinary = !input.isSideChat && !input.strictFrozenReadOnly && !collaborationStage
  if ((resume || independent) && (!reader || !ordinary || (resume && independent)))
    return invalidRoleInvocation(
      'Resuming a review thread or requesting an independent review requires an ordinary main-session read-only role. The two options are mutually exclusive.',
    )
  const rolePersistence = deriveRolePersistence(roleId, capability, turnWriteAccess, {
    delegated,
    collaborationStage: collaborationStage ?? undefined,
    planReviewReply: input.planReviewReply,
  })
  const persistent = rolePersistence === 'persistent'
  const threadMode = resume ? 'resume_delegation' : persistent ? 'role_session' : 'fresh_thread'
  const contextMode = delegated
    ? persistent
      ? 'brief_on_demand'
      : 'clean_brief'
    : independent || resume
      ? 'clean_brief'
      : 'incremental_handoff'
  const historyAccess =
    delegated && collaborationStage
      ? 'workflow'
      : !ordinary || contextMode === 'clean_brief'
        ? 'none'
        : reader || delegated
          ? 'session_history'
          : 'search'
  return {
    ok: true,
    threadMode,
    rolePersistence,
    contextMode,
    persistNativeThread: persistent || (reader && ordinary),
    syncWorkspace: persistent || !!resume || contextMode === 'incremental_handoff',
    historyAccess,
  }
}

export interface RolePersistenceContext {
  readonly collaborationStage?:
    | 'plan'
    | 'plan_review'
    | 'implement'
    | 'code_review'
    | 'collaborate'
    | 'respond'
    | 'repair'
    | 'reply'
    | undefined
  readonly planReviewReply?: boolean | undefined
  readonly delegated?: boolean | undefined
}

export function isPlanReviewReplyTurn(params: {
  readonly targetRoleId: string
  readonly collaboration:
    | {
        readonly kind: string
        readonly stage: string
        readonly reviewerRoleId?: string | null | undefined
        readonly codeRunId?: string | null | undefined
        readonly review?: { readonly stage?: string | null | undefined } | null | undefined
      }
    | null
    | undefined
  readonly replyDecisionStage?: string | null | undefined
}): boolean {
  const { collaboration, targetRoleId, replyDecisionStage } = params
  return Boolean(
    collaboration &&
    collaboration.kind === 'plan' &&
    collaboration.stage === 'reply' &&
    targetRoleId === (collaboration.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID) &&
    replyDecisionStage !== 'code_review' &&
    (replyDecisionStage === 'plan_review' ||
      collaboration.review?.stage === 'plan_review' ||
      !collaboration.codeRunId),
  )
}

export function deriveRolePersistence(
  roleId: string,
  capability: RoleCapability,
  turnWriteAccess: TurnWriteAccess,
  context?: RolePersistenceContext,
): RolePersistence {
  if (roleId === LEAD_ROLE_ID) return 'persistent'
  if (capability === 'write' && turnWriteAccess === 'write') return 'persistent'
  if (
    !context?.delegated &&
    (context?.collaborationStage === 'plan_review' || context?.planReviewReply === true)
  ) {
    return 'persistent'
  }
  return 'ephemeral_cold'
}
