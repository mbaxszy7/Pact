import { z } from 'zod'

import { AGENTS } from './collaboration.js'
import { agentSpeedSchema, sessionPermissionModeSchema } from './execution-settings.js'

const utf8Encoder = new TextEncoder()
const utf8ByteLength = (value: string): number => utf8Encoder.encode(value).byteLength

const roleAgentSchema = z.enum(AGENTS)
type RoleAgentId = z.infer<typeof roleAgentSchema>

export const LEAD_ROLE_ID = 'lead' as const
export const BUILTIN_ADVISOR_ROLE_ID = 'builtin:advisor' as const
export const BUILTIN_ADVISOR_SLUG = 'advisor' as const
export const BUILTIN_ADVISOR_DEFAULT_NAME = 'Chief Advisor' as const
export const BUILTIN_ADVISOR_DEFAULT_SPECIALTY =
  'Architecture, plan & code review, trade-off analysis' as const

export const MAX_ROLES_PER_SCOPE = 32
export const MAX_ROLE_DISPLAY_NAME_CHARS = 48
export const MAX_ROLE_SPECIALTY_CHARS = 120
export const MAX_ROLE_INSTRUCTIONS_BYTES = 16 * 1024
export const MAX_COMPACT_ROSTER_BYTES = 4 * 1024
export const MAX_WRITE_SCOPE_GLOBS = 4
export const MAX_WRITE_SCOPE_CHARS = 240
export const MAX_DELEGATION_SUMMARY_BYTES = 1_536
export const MAX_DELEGATION_PATCH_ITEMS = 4
export const MAX_NATIVE_CONTEXT_PATCH_ITEMS = 8
export const DELEGATION_READ_ONLY_AUTO_LIMIT = 3
export const DELEGATION_READ_ONLY_MAX_LIMIT = 10
export const DELEGATION_WRITE_MAX_LIMIT = 6
export const MAX_PARALLEL_READ_ONLY_FANOUT = 3
export const MAX_DELEGATION_MICRO_LEDGER_BYTES = 2 * 1024

export const COMPACT_ROSTER_PLANNING_RULES = [
  'Delegation guidelines:',
  "1. Respect user-configured role ownership: when a task falls within a write-capable role's declared specialty and scope, delegate the edits to that role via delegate_role instead of doing them directly as Lead.",
  '2. Handle edits directly as Lead when no write-capable role covers the task, or when the user explicitly asks Lead to edit directly.',
  '3. For high-risk architecture, security, or protocol trade-offs, prefer consulting a matching read-only specialist first.',
  '4. If the user skips/declines a delegation or a quota limit stops it, finish directly or ask the user instead of re-requesting the same role.',
  '5. Delegated roles can use native read-only subagents in parallel; bundle related independent targets into one delegate_role call instead of serial calls.',
].join('\n')

export const COMPACT_ROSTER_READ_ONLY_LEAD_RULES = [
  'Lead coordinator mode (Read-only):',
  '1. You are in Read-only coordinator mode and cannot directly edit files or run write commands.',
  "2. Only delegate file edits to a write-capable role whose declared specialty and scope genuinely cover the target files; call Pact's delegate_role tool (not a native subagent).",
  '3. Never force mismatched edits onto an unrelated write role (e.g., do not send app code edits to a tests-only role). If no matching write role is configured, explain what is missing and guide the user to add a role or switch Lead to Can edit files in Session settings.',
  '4. Prefer consulting read-only specialists for architecture, security, or plan review. If the user skips/declines a delegation or a limit stops it, stop re-requesting that role and explain the next steps.',
  '5. Delegated roles can use native read-only subagents in parallel; bundle related independent targets into one delegate_role call instead of serial calls.',
].join('\n')

export function buildLeadCompactRosterPrompt(
  roles: readonly CompactRosterEntry[],
  options?: { readonly leadReadOnly?: boolean | undefined },
): string {
  const roster = serializeCompactRoster(roles)
  if (!roster) return ''
  const rules = options?.leadReadOnly
    ? COMPACT_ROSTER_READ_ONLY_LEAD_RULES
    : COMPACT_ROSTER_PLANNING_RULES
  return `Available session roles (delegate_role: up to 3 read-only in parallel, or 1 write per turn):\n${roster}\n\n${rules}`
}

export type LeadDelegationPolicy = 'none' | 'read_only_only' | 'all_roles'

export interface LeadDelegationPolicyInput {
  readonly roleId?: string | null | undefined
  readonly subagentDepth?: number | undefined
  readonly isSideChat?: boolean | undefined
  readonly stage?: string | null | undefined
  readonly openMode?: boolean | undefined
  readonly replyIntentKind?: string | null | undefined
  readonly isReviewCommand?: boolean | undefined
}

/**
 * Single authoritative policy separating Lead's physical write capability from which roles
 * Lead may delegate to via `delegate_role`.
 */
export function resolveLeadDelegationPolicy(
  input: LeadDelegationPolicyInput,
): LeadDelegationPolicy {
  if (
    input.isSideChat ||
    (input.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID ||
    (input.subagentDepth ?? 0) > 0 ||
    input.isReviewCommand ||
    input.replyIntentKind === 'ask_only'
  ) {
    return 'none'
  }
  const stage = input.stage ?? undefined
  if (!stage) return 'all_roles'
  if (stage === 'plan') return 'read_only_only'
  if (
    stage === 'implement' ||
    stage === 'repair' ||
    (stage === 'collaborate' && input.openMode !== false)
  ) {
    return 'all_roles'
  }
  return 'none'
}

export function hasActiveWritableRole(
  roles: readonly { capability: RoleCapability; retiredAt?: string | null | undefined }[],
): boolean {
  return roles.some((role) => !role.retiredAt && role.capability === 'write')
}

/** True if either Lead or any active non-retired role can write to the workspace. */
export function hasAnyWritableParticipant(settings: {
  readonly lead: { readonly capability?: RoleCapability | undefined }
  readonly roles: readonly {
    readonly capability: RoleCapability
    readonly retiredAt?: string | null | undefined
  }[]
}): boolean {
  return (settings.lead.capability ?? 'write') === 'write' || hasActiveWritableRole(settings.roles)
}

export const ROLE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u

export const RESERVED_ROLE_SLUGS = [
  'lead',
  'all',
  'main',
  'claude',
  'codex',
  'agy',
  'user',
  'system',
  'pact',
  'plan',
  'review',
  'build',
  'btw',
] as const

const RESERVED_ROLE_SLUG_SET: ReadonlySet<string> = new Set(RESERVED_ROLE_SLUGS)

export function isReservedRoleSlug(slug: string): boolean {
  return RESERVED_ROLE_SLUG_SET.has(slug)
}

export const roleCapabilitySchema = z.enum(['read_only', 'write'])
export type RoleCapability = z.infer<typeof roleCapabilitySchema>

export const rolePersistenceSchema = z.enum(['persistent', 'ephemeral_cold'])
export type RolePersistence = z.infer<typeof rolePersistenceSchema>

export const contextModeSchema = z.enum(['clean_brief', 'incremental_handoff'])
export type ContextMode = z.infer<typeof contextModeSchema>

export function defaultDelegationContextMode(capability: RoleCapability): ContextMode {
  return capability === 'read_only' ? 'clean_brief' : 'incremental_handoff'
}

export const turnWriteAccessSchema = z.enum(['read_only', 'write'])
export type TurnWriteAccess = z.infer<typeof turnWriteAccessSchema>

export const roleIdSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      value === LEAD_ROLE_ID ||
      value === BUILTIN_ADVISOR_ROLE_ID ||
      /^legacy:(claude|codex|agy)$/u.test(value) ||
      z.string().uuid().safeParse(value).success,
    'Role ID must be lead, builtin:advisor, or a valid UUID.',
  )
export type RoleId = z.infer<typeof roleIdSchema>

export const roleSlugSchema = z
  .string()
  .regex(
    ROLE_SLUG_PATTERN,
    'Role @slug must start with a lowercase letter or digit and use only a-z, 0-9, or hyphens (max 32 chars).',
  )
export type RoleSlug = z.infer<typeof roleSlugSchema>

export const roleWriteScopeSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^\p{Cc}]+$/u, 'Write scope glob cannot contain control characters.'),
  )
  .max(MAX_WRITE_SCOPE_GLOBS, `Write scope allows at most ${MAX_WRITE_SCOPE_GLOBS} globs.`)
  .refine(
    (globs) => globs.join(', ').length <= MAX_WRITE_SCOPE_CHARS,
    `Write scope total length must not exceed ${MAX_WRITE_SCOPE_CHARS} characters.`,
  )
export type RoleWriteScope = z.infer<typeof roleWriteScopeSchema>

export const roleInstructionsSchema = z
  .string()
  .refine(
    (value) => utf8ByteLength(value) <= MAX_ROLE_INSTRUCTIONS_BYTES,
    `Role instructions must not exceed ${MAX_ROLE_INSTRUCTIONS_BYTES} UTF-8 bytes.`,
  )

export const leadAgentSettingsSchema = z
  .strictObject({
    agentId: roleAgentSchema,
    model: z.string().min(1).nullable(),
    effort: z.string().min(1).nullable(),
    speed: agentSpeedSchema.optional(),
    capability: roleCapabilitySchema.optional(),
  })
  .refine((selection) => selection.model !== null || selection.effort === null, {
    message: 'A concrete effort requires a concrete model.',
    path: ['effort'],
  })
export type LeadAgentSettings = z.infer<typeof leadAgentSettingsSchema>

export const sessionLeadAgentSettingsSchema = z
  .strictObject({
    agentId: roleAgentSchema,
    model: z.string().min(1).nullable(),
    effort: z.string().min(1).nullable(),
    speed: agentSpeedSchema.optional(),
    permissionMode: sessionPermissionModeSchema.optional(),
    capability: roleCapabilitySchema.optional(),
  })
  .refine((selection) => selection.model !== null || selection.effort === null, {
    message: 'A concrete effort requires a concrete model.',
    path: ['effort'],
  })
export type SessionLeadAgentSettings = z.infer<typeof sessionLeadAgentSettingsSchema>

const roleBaseFields = {
  id: z.string().min(1).max(64),
  slug: roleSlugSchema,
  isBuiltin: z.boolean(),
  displayName: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ROLE_DISPLAY_NAME_CHARS)
    .regex(/^[^\p{Cc}]+$/u, 'Role display name cannot contain control characters.'),
  specialty: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ROLE_SPECIALTY_CHARS)
    .regex(/^[^\p{Cc}]+$/u, 'Role specialty cannot contain control characters.'),
  capability: roleCapabilitySchema,
  writeScope: roleWriteScopeSchema.nullable().optional(),
  agentId: roleAgentSchema,
  model: z.string().min(1).nullable(),
  effort: z.string().min(1).nullable(),
  speed: agentSpeedSchema.optional(),
  instructions: roleInstructionsSchema,
  position: z.number().int().nonnegative(),
} as const

function validateRoleRecord(
  role: {
    id: string
    slug: string
    isBuiltin: boolean
    capability: RoleCapability
    writeScope?: readonly string[] | null | undefined
    model: string | null
    effort: string | null
    retiredAt?: string | null | undefined
  },
  ctx: z.RefinementCtx,
): void {
  if (role.model === null && role.effort !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['effort'],
      message: 'A concrete effort requires a concrete model.',
    })
  }
  if (role.capability === 'read_only' && role.writeScope && role.writeScope.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['writeScope'],
      message: 'Read-only roles cannot declare a write scope.',
    })
  }
  if (role.isBuiltin) {
    if (role.id !== BUILTIN_ADVISOR_ROLE_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'Built-in advisor role must retain id builtin:advisor.',
      })
    }
    if (role.slug !== BUILTIN_ADVISOR_SLUG) {
      ctx.addIssue({
        code: 'custom',
        path: ['slug'],
        message: 'Built-in advisor role must retain slug advisor.',
      })
    }
    if (role.capability !== 'read_only') {
      ctx.addIssue({
        code: 'custom',
        path: ['capability'],
        message: 'Built-in advisor role must remain read-only.',
      })
    }
    if (role.retiredAt) {
      ctx.addIssue({
        code: 'custom',
        path: ['retiredAt'],
        message: 'Built-in advisor role cannot be retired.',
      })
    }
    return
  }

  if (
    role.id === BUILTIN_ADVISOR_ROLE_ID ||
    role.id === LEAD_ROLE_ID ||
    !z.string().uuid().safeParse(role.id).success
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['id'],
      message: 'Custom role ID must be a valid UUID.',
    })
  }
  if (role.slug === BUILTIN_ADVISOR_SLUG || isReservedRoleSlug(role.slug)) {
    ctx.addIssue({
      code: 'custom',
      path: ['slug'],
      message: `Role slug @${role.slug} is reserved.`,
    })
  }
}

export const defaultRoleSchema = z.strictObject(roleBaseFields).superRefine(validateRoleRecord)
export type DefaultRole = z.infer<typeof defaultRoleSchema>

export const sessionRoleSchema = z
  .strictObject({
    ...roleBaseFields,
    definitionRevision: z.number().int().positive(),
    retiredAt: z.string().datetime().nullable().optional(),
  })
  .superRefine(validateRoleRecord)
export type SessionRole = z.infer<typeof sessionRoleSchema>

/** Input payload for saving session roles; omits server-managed definitionRevision/retiredAt. */
export const sessionRoleInputSchema = z
  .strictObject({
    ...roleBaseFields,
    definitionRevision: z.number().int().positive().optional(),
    retiredAt: z.null().optional(),
  })
  .superRefine(validateRoleRecord)
export type SessionRoleInput = z.infer<typeof sessionRoleInputSchema>

export type CompactRosterEntry = Pick<
  DefaultRole,
  'slug' | 'displayName' | 'specialty' | 'capability' | 'writeScope'
>

/**
 * Deterministic 1-line-per-role compact roster injected into Lead prompts and validated at save time
 * so full active rosters (up to 32 roles) never silently truncate past 4 KiB UTF-8.
 */
export function serializeCompactRoster(roles: readonly CompactRosterEntry[]): string {
  return roles
    .map((role) => {
      const cap = role.capability === 'write' ? 'write' : 'read-only'
      const scope =
        role.capability === 'write' && role.writeScope && role.writeScope.length > 0
          ? ` | scope: ${role.writeScope.join(', ')}`
          : ''
      return `- @${role.slug} (${role.displayName}) [${cap}${scope}]: ${role.specialty}`
    })
    .join('\n')
}

export function validateRolesCollection(
  roles: readonly (CompactRosterEntry & {
    id: string
    isBuiltin: boolean
    retiredAt?: string | null | undefined
  })[],
  ctx: z.RefinementCtx,
): void {
  const activeRoles = roles.filter((role) => !role.retiredAt)
  if (activeRoles.length > MAX_ROLES_PER_SCOPE) {
    ctx.addIssue({
      code: 'custom',
      path: ['roles'],
      message: `At most ${MAX_ROLES_PER_SCOPE} active roles are allowed.`,
    })
  }
  const builtins = activeRoles.filter((role) => role.isBuiltin)
  if (builtins.length !== 1 || builtins[0]?.id !== BUILTIN_ADVISOR_ROLE_ID) {
    ctx.addIssue({
      code: 'custom',
      path: ['roles'],
      message: 'The built-in Chief Advisor (@advisor) role is required and cannot be removed.',
    })
  }
  const seenIds = new Set<string>()
  const seenActiveSlugs = new Set<string>()
  for (const [index, role] of roles.entries()) {
    if (seenIds.has(role.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['roles', index, 'id'],
        message: `Duplicate role id "${role.id}".`,
      })
    }
    seenIds.add(role.id)
    if (!role.retiredAt) {
      if (seenActiveSlugs.has(role.slug)) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'slug'],
          message: `Duplicate active role slug "@${role.slug}".`,
        })
      }
      seenActiveSlugs.add(role.slug)
    }
  }
  const rosterBytes = Math.max(
    utf8ByteLength(buildLeadCompactRosterPrompt(activeRoles)),
    utf8ByteLength(buildLeadCompactRosterPrompt(activeRoles, { leadReadOnly: true })),
  )
  if (rosterBytes > MAX_COMPACT_ROSTER_BYTES) {
    ctx.addIssue({
      code: 'custom',
      path: ['roles'],
      message: `Active roles compact roster (${rosterBytes} bytes) exceeds the ${MAX_COMPACT_ROSTER_BYTES}-byte limit.`,
    })
  }
}

export const writeApprovalGrantSchema = z.strictObject({
  roleId: roleIdSchema,
  definitionRevision: z.number().int().positive(),
  agentId: roleAgentSchema,
})
export type WriteApprovalGrant = z.infer<typeof writeApprovalGrantSchema>

export const roleDelegationStatusSchema = z.enum([
  'queued_on_turn',
  'awaiting_approval',
  'approved',
  'running',
  'completed',
  'declined',
  'failed',
  'cancelled',
])
export type RoleDelegationStatus = z.infer<typeof roleDelegationStatusSchema>

export const roleDelegationApprovalKindSchema = z.enum([
  'read_only_ask',
  'write_git',
  'write_non_git',
  'limit_read_only',
  'limit_write',
])
export type RoleDelegationApprovalKind = z.infer<typeof roleDelegationApprovalKindSchema>

export const delegationClarificationOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  recommended: z.boolean().optional(),
})
export type DelegationClarificationOption = z.infer<typeof delegationClarificationOptionSchema>

export const delegationClarificationStatusSchema = z.enum([
  'pending_lead',
  'pending_user',
  'answered',
])
export type DelegationClarificationStatus = z.infer<typeof delegationClarificationStatusSchema>

export const delegationClarificationSchema = z.strictObject({
  status: delegationClarificationStatusSchema,
  question: z.string().trim().min(1).max(400),
  options: z.array(delegationClarificationOptionSchema).max(4).optional(),
  answer: z.string().trim().min(1).max(600).optional(),
  resolvedBy: z.enum(['lead', 'user']).optional(),
})
export type DelegationClarification = z.infer<typeof delegationClarificationSchema>

export const specialistNeedsLeadPayloadSchema = z.strictObject({
  question: z.string().trim().min(1).max(400),
  needsUserDecision: z.boolean().optional(),
  options: z.array(delegationClarificationOptionSchema).max(4).optional(),
})
export type SpecialistNeedsLeadPayload = z.infer<typeof specialistNeedsLeadPayloadSchema>

function extractTerminalTagBody(
  text: string,
  openTag: string,
  closeTag: string,
): string | undefined {
  const trimmed = text.trimEnd()
  if (!trimmed.endsWith(closeTag)) return undefined
  const end = trimmed.length - closeTag.length
  const start = trimmed.lastIndexOf(openTag, end)
  if (start < 0 || end - start > 4_096) return undefined
  const body = trimmed.slice(start + openTag.length, end).trim()
  return body || undefined
}

/**
 * Safely parses an optional terminal `<pact_needs_lead>{...}</pact_needs_lead>` block emitted by a
 * read-only delegated specialist at turn end (slot already released; zero deadlock risk).
 * Mid-report quoted examples are ignored because the closing tag must end the response.
 */
export function parseSpecialistNeedsLeadTag(text: string): SpecialistNeedsLeadPayload | undefined {
  const body = extractTerminalTagBody(text, '<pact_needs_lead>', '</pact_needs_lead>')
  if (!body) return undefined
  try {
    const parsed: unknown = JSON.parse(body)
    const checked = specialistNeedsLeadPayloadSchema.safeParse(parsed)
    return checked.success ? checked.data : undefined
  } catch {
    return undefined
  }
}

export type LeadClarificationTagResult =
  | { readonly kind: 'answer'; readonly answer: string }
  | {
      readonly kind: 'needs_user'
      readonly question: string
      readonly options?: DelegationClarificationOption[] | undefined
    }

/**
 * Safely parses Lead's silent clarification micro-turn terminal reply:
 * - `<pact_lead_clarification>...</pact_lead_clarification>` (Lead answers without interrupting user)
 * - `<pact_needs_user>{ "question": "...", "options": [...] }</pact_needs_user>` (escalate to user dock)
 */
export function parseLeadClarificationTag(text: string): LeadClarificationTagResult | undefined {
  const userBody = extractTerminalTagBody(text, '<pact_needs_user>', '</pact_needs_user>')
  if (userBody) {
    try {
      const parsed: unknown = JSON.parse(userBody)
      const checked = specialistNeedsLeadPayloadSchema.safeParse(parsed)
      if (checked.success) {
        return {
          kind: 'needs_user',
          question: checked.data.question,
          ...(checked.data.options?.length ? { options: checked.data.options } : {}),
        }
      }
    } catch {
      return undefined
    }
    return undefined
  }
  const ansBody = extractTerminalTagBody(
    text,
    '<pact_lead_clarification>',
    '</pact_lead_clarification>',
  )
  if (ansBody) {
    let answer = ansBody
    if (ansBody.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(ansBody)
        const checked = z.object({ answer: z.string().trim().min(1) }).safeParse(parsed)
        if (checked.success) {
          answer = checked.data.answer
        }
      } catch {
        // Keep plain-text fallback.
      }
    }
    const trimmed = answer.slice(0, 600)
    if (trimmed) return { kind: 'answer', answer: trimmed }
  }
  return undefined
}

export const roleDelegationSummarySchema = z
  .strictObject({
    id: z.string().uuid(),
    sessionId: z.string().uuid(),
    rootUserMessageId: z.string().uuid(),
    parentRunId: z.string().uuid(),
    fanoutBatchId: z.string().uuid().nullable().optional(),
    turnSequenceOrdinal: z.number().int().positive(),
    targetRoleId: roleIdSchema,
    targetRoleSlug: roleSlugSchema,
    targetRoleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS),
    targetRoleRevision: z.number().int().positive(),
    targetAgentId: roleAgentSchema,
    capability: roleCapabilitySchema,
    turnWriteAccess: turnWriteAccessSchema,
    contextMode: contextModeSchema.optional(),
    status: roleDelegationStatusSchema,
    approvalKind: roleDelegationApprovalKindSchema.nullable().optional(),
    goal: z.string().min(1).max(240),
    doneCriteria: z.string().min(1).max(240),
    specialistRunId: z.string().uuid().nullable().optional(),
    resumeLeadRunId: z.string().uuid().nullable().optional(),
    declineReason: z.string().max(160).nullable().optional(),
    clarification: delegationClarificationSchema.nullable().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .refine(
    (value) => utf8ByteLength(JSON.stringify(value)) <= MAX_DELEGATION_SUMMARY_BYTES,
    `Role delegation summary must not exceed ${MAX_DELEGATION_SUMMARY_BYTES} UTF-8 bytes.`,
  )
export type RoleDelegationSummary = z.infer<typeof roleDelegationSummarySchema>

export function defaultBuiltInAdvisorRole(
  agentId: RoleAgentId,
  overrides: Partial<
    Pick<
      DefaultRole,
      'displayName' | 'specialty' | 'model' | 'effort' | 'speed' | 'instructions' | 'position'
    >
  > = {},
): DefaultRole {
  return {
    id: BUILTIN_ADVISOR_ROLE_ID,
    slug: BUILTIN_ADVISOR_SLUG,
    isBuiltin: true,
    displayName: overrides.displayName ?? BUILTIN_ADVISOR_DEFAULT_NAME,
    specialty: overrides.specialty ?? BUILTIN_ADVISOR_DEFAULT_SPECIALTY,
    capability: 'read_only',
    writeScope: null,
    agentId,
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? '',
    position: overrides.position ?? 0,
  }
}

export function defaultBuiltInSessionAdvisorRole(
  agentId: RoleAgentId,
  overrides: Partial<
    Pick<
      SessionRole,
      | 'displayName'
      | 'specialty'
      | 'model'
      | 'effort'
      | 'speed'
      | 'instructions'
      | 'position'
      | 'definitionRevision'
    >
  > = {},
): SessionRole {
  return {
    ...defaultBuiltInAdvisorRole(agentId, overrides),
    definitionRevision: overrides.definitionRevision ?? 1,
    retiredAt: null,
  }
}

export function resolveAdvisorRole<T extends { id: string; isBuiltin?: boolean }>(
  roles: readonly T[],
): T | undefined {
  return roles.find((role) => role.id === BUILTIN_ADVISOR_ROLE_ID || role.isBuiltin)
}

export function resolveActiveRoles<T extends { retiredAt?: string | null | undefined }>(
  roles: readonly T[],
): T[] {
  return roles.filter((role) => !role.retiredAt)
}

export function resolveRoleBySlug<
  T extends { slug: string; retiredAt?: string | null | undefined },
>(roles: readonly T[], slug: string): T | undefined {
  return roles.find((role) => !role.retiredAt && role.slug === slug)
}

export function resolveRoleById<T extends { id: string }>(
  roles: readonly T[],
  roleId: string,
): T | undefined {
  return roles.find((role) => role.id === roleId)
}

export function defaultLeadPermissionMode(agentId: RoleAgentId): 'native' | 'ask' {
  return agentId === 'codex' ? 'native' : 'ask'
}

export function resolveConfiguredAgents(settings: {
  lead: { agentId: RoleAgentId }
  roles: readonly { agentId: RoleAgentId; retiredAt?: string | null | undefined }[]
}): RoleAgentId[] {
  const unique = new Set<RoleAgentId>([settings.lead.agentId])
  for (const role of settings.roles) {
    if (!role.retiredAt) unique.add(role.agentId)
  }
  return [...unique]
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

export const PACT_MCP_SERVER_NAMES = {
  lead: 'pact_lead',
  specialistReview: 'pact_specialist_review',
  specialistDirect: 'pact_specialist_direct',
  specialistSource: 'pact_specialist_source',
} as const

export type PactMcpServerName = (typeof PACT_MCP_SERVER_NAMES)[keyof typeof PACT_MCP_SERVER_NAMES]

/**
 * Capability-scoped physical Pact MCP server tier (Invariant I5).
 * Only Lead root turns (`roleId === 'lead' && subagentDepth === 0 && !delegationId`) ever receive
 * `pact_lead`. Non-Lead `user_direct` root turns attach to `pact_specialist_direct` (separate
 * endpoint/token from `pact_specialist_source` so loaded Codex threads never reuse a stale cached
 * `tools/list` when switching between `user_direct` and `delegate_role`). Delegated and side-chat
 * specialists attach to `pact_specialist_review` or `pact_specialist_source`.
 */
export function resolvePactMcpServerName(params: {
  readonly roleId?: string | undefined
  readonly subagentDepth?: number | undefined
  readonly hasReviewTool?: boolean | undefined
  readonly isSideChat?: boolean | undefined
  readonly delegationId?: string | undefined
}): PactMcpServerName {
  const roleId = params.roleId ?? LEAD_ROLE_ID
  const subagentDepth = params.subagentDepth ?? 0
  if (roleId === LEAD_ROLE_ID && subagentDepth === 0 && !params.delegationId) {
    return PACT_MCP_SERVER_NAMES.lead
  }
  if (params.hasReviewTool) {
    return PACT_MCP_SERVER_NAMES.specialistReview
  }
  if (subagentDepth === 0 && !params.delegationId && !params.isSideChat) {
    return PACT_MCP_SERVER_NAMES.specialistDirect
  }
  return PACT_MCP_SERVER_NAMES.specialistSource
}

export const MAX_DELEGATION_GOAL_CHARS = 240
export const MAX_DELEGATION_DONE_CRITERIA_CHARS = 240
export const MAX_DELEGATION_GOAL_JSON_BYTES = 360
export const MAX_DELEGATION_DONE_CRITERIA_JSON_BYTES = 360
export const MAX_DELEGATION_DECLINE_REASON_CHARS = 160
export const MAX_DELEGATION_CONTEXT_REFS = 8
export const MAX_DELEGATION_SUGGESTED_PATHS = 8
export const MAX_DELEGATION_REF_CHARS = 240

function sliceCodePoints(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return Array.from(value).slice(0, maxChars).join('')
}

function truncateStringToJsonBytes(value: string, maxJsonBytes: number, fallback: string): string {
  if (utf8ByteLength(JSON.stringify(value)) <= maxJsonBytes) return value
  if (maxJsonBytes <= 4) {
    return utf8ByteLength(JSON.stringify(fallback)) <= maxJsonBytes ? fallback : '…'
  }
  const chars = Array.from(value)
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = `${chars.slice(0, mid).join('')}…`
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxJsonBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  if (low === 0) {
    return utf8ByteLength(JSON.stringify(fallback)) <= maxJsonBytes ? fallback : '…'
  }
  return `${chars.slice(0, low).join('')}…`
}

/**
 * Projects any persisted delegation record into a guaranteed-valid `RoleDelegationSummary`
 * strictly within `MAX_DELEGATION_SUMMARY_BYTES` across all statuses (`queued_on_turn` through
 * `running` / terminal), including multi-byte UTF-8 and JSON-escaped characters.
 */
export function buildBoundedDelegationSummary(
  input: Omit<
    RoleDelegationSummary,
    | 'approvalKind'
    | 'specialistRunId'
    | 'resumeLeadRunId'
    | 'declineReason'
    | 'contextMode'
    | 'fanoutBatchId'
    | 'clarification'
  > & {
    readonly fanoutBatchId?: string | null | undefined
    readonly contextMode?: ContextMode | null | undefined
    readonly approvalKind?: RoleDelegationApprovalKind | null | undefined
    readonly specialistRunId?: string | null | undefined
    readonly resumeLeadRunId?: string | null | undefined
    readonly declineReason?: string | null | undefined
    readonly clarification?: DelegationClarification | null | undefined
  },
): RoleDelegationSummary {
  const baseGoal = sliceCodePoints(input.goal.trim() || 'Delegated task', MAX_DELEGATION_GOAL_CHARS)
  const baseDone = sliceCodePoints(
    input.doneCriteria.trim() || 'Return concise verified summary.',
    MAX_DELEGATION_DONE_CRITERIA_CHARS,
  )
  const baseDecline = input.declineReason
    ? sliceCodePoints(input.declineReason, MAX_DELEGATION_DECLINE_REASON_CHARS)
    : undefined
  const baseClarification: DelegationClarification | undefined = input.clarification
    ? {
        status: input.clarification.status,
        question: sliceCodePoints(
          input.clarification.question.trim() || 'Clarification needed',
          280,
        ),
        ...(input.clarification.options?.length
          ? {
              options: input.clarification.options.slice(0, 4).map((opt) => {
                const label = sliceCodePoints(opt.label.trim() || 'Option', 120)
                return opt.recommended ? { label, recommended: true } : { label }
              }),
            }
          : {}),
        ...(input.clarification.answer
          ? { answer: sliceCodePoints(input.clarification.answer.trim(), 280) }
          : {}),
        ...(input.clarification.resolvedBy ? { resolvedBy: input.clarification.resolvedBy } : {}),
      }
    : undefined

  const summary: RoleDelegationSummary = {
    id: input.id,
    sessionId: input.sessionId,
    rootUserMessageId: input.rootUserMessageId,
    parentRunId: input.parentRunId,
    ...(input.fanoutBatchId ? { fanoutBatchId: input.fanoutBatchId } : {}),
    turnSequenceOrdinal: input.turnSequenceOrdinal,
    targetRoleId: input.targetRoleId,
    targetRoleSlug: input.targetRoleSlug,
    targetRoleDisplayName: sliceCodePoints(
      input.targetRoleDisplayName,
      MAX_ROLE_DISPLAY_NAME_CHARS,
    ),
    targetRoleRevision: input.targetRoleRevision,
    targetAgentId: input.targetAgentId,
    capability: input.capability,
    turnWriteAccess: input.turnWriteAccess,
    ...(input.contextMode ? { contextMode: input.contextMode } : {}),
    status: input.status,
    ...(input.approvalKind ? { approvalKind: input.approvalKind } : {}),
    goal: baseGoal,
    doneCriteria: baseDone,
    ...(input.specialistRunId ? { specialistRunId: input.specialistRunId } : {}),
    ...(input.resumeLeadRunId ? { resumeLeadRunId: input.resumeLeadRunId } : {}),
    ...(baseDecline ? { declineReason: baseDecline } : {}),
    ...(baseClarification ? { clarification: baseClarification } : {}),
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  }

  let excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
  if (excess <= 0) return summary

  if (summary.clarification) {
    if (summary.clarification.answer) {
      const answerBytes = utf8ByteLength(JSON.stringify(summary.clarification.answer))
      const cut = Math.min(Math.max(0, answerBytes - 48), excess)
      if (cut > 0) {
        summary.clarification = {
          ...summary.clarification,
          answer: truncateStringToJsonBytes(summary.clarification.answer, answerBytes - cut, '…'),
        }
        excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
        if (excess <= 0) return summary
      }
    }
    const qBytes = utf8ByteLength(JSON.stringify(summary.clarification.question))
    const qCut = Math.min(Math.max(0, qBytes - 64), excess)
    if (qCut > 0) {
      summary.clarification = {
        ...summary.clarification,
        question: truncateStringToJsonBytes(summary.clarification.question, qBytes - qCut, '…'),
      }
      excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
      if (excess <= 0) return summary
    }
  }

  if (summary.declineReason) {
    const currentBytes = utf8ByteLength(JSON.stringify(summary.declineReason))
    const targetBytes = Math.max(32, currentBytes - excess)
    summary.declineReason = truncateStringToJsonBytes(summary.declineReason, targetBytes, '…')
    excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
    if (excess <= 0) return summary
  }

  const doneBytes = utf8ByteLength(JSON.stringify(summary.doneCriteria))
  const goalBytes = utf8ByteLength(JSON.stringify(summary.goal))
  const minDoneBytes = 32
  const doneCut = Math.min(Math.max(0, doneBytes - minDoneBytes), excess)
  if (doneCut > 0) {
    summary.doneCriteria = truncateStringToJsonBytes(summary.doneCriteria, doneBytes - doneCut, '…')
    excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
    if (excess <= 0) return summary
  }

  const targetGoalBytes = Math.max(24, goalBytes - excess)
  summary.goal = truncateStringToJsonBytes(summary.goal, targetGoalBytes, '…')
  excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
  if (excess > 0 && summary.declineReason) {
    delete summary.declineReason
    excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
  }
  if (excess > 0 && summary.clarification?.options?.length) {
    const opts = summary.clarification.options
    const perOptMax = Math.max(
      16,
      Math.floor(
        (opts.reduce((sum, opt) => sum + utf8ByteLength(JSON.stringify(opt.label)), 0) - excess) /
          opts.length,
      ),
    )
    summary.clarification = {
      ...summary.clarification,
      options: opts.map((opt) => ({
        ...opt,
        label: truncateStringToJsonBytes(opt.label, perOptMax, '…'),
      })),
    }
    excess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
    while (
      excess > 0 &&
      summary.clarification.options &&
      summary.clarification.options.length > 0
    ) {
      summary.clarification = {
        ...summary.clarification,
        options: summary.clarification.options.map((opt) => ({
          ...opt,
          label: truncateStringToJsonBytes(
            opt.label,
            Math.max(
              8,
              utf8ByteLength(JSON.stringify(opt.label)) - Math.ceil(excess / opts.length),
            ),
            '…',
          ),
        })),
      }
      const nextExcess = utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
      if (nextExcess >= excess) {
        const { options: _dropped, ...restClarification } = summary.clarification
        summary.clarification = restClarification
        break
      }
      excess = nextExcess
    }
  }
  return summary
}

export const delegateRoleInputShape = {
  roleSlug: roleSlugSchema,
  goal: z
    .string()
    .trim()
    .min(1)
    .max(MAX_DELEGATION_GOAL_CHARS)
    .regex(/^[^\p{Cc}]+$/u, 'Delegation goal cannot contain control characters.')
    .refine(
      (value) => utf8ByteLength(JSON.stringify(value)) <= MAX_DELEGATION_GOAL_JSON_BYTES,
      `Delegation goal exceeds the ${MAX_DELEGATION_GOAL_JSON_BYTES}-byte JSON UTF-8 budget.`,
    ),
  doneCriteria: z
    .string()
    .trim()
    .min(1)
    .max(MAX_DELEGATION_DONE_CRITERIA_CHARS)
    .regex(/^[^\p{Cc}]+$/u, 'Delegation doneCriteria cannot contain control characters.')
    .refine(
      (value) => utf8ByteLength(JSON.stringify(value)) <= MAX_DELEGATION_DONE_CRITERIA_JSON_BYTES,
      `Delegation doneCriteria exceeds the ${MAX_DELEGATION_DONE_CRITERIA_JSON_BYTES}-byte JSON UTF-8 budget.`,
    ),
  contextRefs: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(MAX_DELEGATION_REF_CHARS)
        .regex(/^[^\p{Cc}]+$/u, 'Context reference cannot contain control characters.'),
    )
    .max(MAX_DELEGATION_CONTEXT_REFS)
    .optional(),
  suggestedPaths: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(MAX_DELEGATION_REF_CHARS)
        .regex(/^[^\p{Cc}]+$/u, 'Suggested path cannot contain control characters.'),
    )
    .max(MAX_DELEGATION_SUGGESTED_PATHS)
    .optional(),
  contextMode: contextModeSchema.optional(),
} as const

export const delegateRoleInputSchema = z.strictObject(delegateRoleInputShape)
export type DelegateRoleInput = z.infer<typeof delegateRoleInputSchema>

export const delegateRoleErrorCodeSchema = z.enum([
  'invalid_arguments',
  'unauthorized_caller',
  'role_not_found',
  'role_retired',
  'write_role_forbidden_in_plan',
  'delegation_already_queued',
  'turn_already_settled',
  'quota_exhausted',
  'role_cli_unavailable',
  'role_declined_on_message',
])
export type DelegateRoleErrorCode = z.infer<typeof delegateRoleErrorCodeSchema>

export const delegationQuotaSnapshotSchema = z.strictObject({
  readOnlyUsed: z.number().int().nonnegative(),
  readOnlyLimit: z.number().int().positive(),
  writeUsed: z.number().int().nonnegative(),
  writeLimit: z.number().int().positive(),
  limitDisabled: z.boolean(),
})
export type DelegationQuotaSnapshot = z.infer<typeof delegationQuotaSnapshotSchema>

export const delegateRoleResultSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    delegationId: z.string().uuid(),
    targetRoleSlug: roleSlugSchema,
    status: z.literal('queued_on_turn'),
    idempotentReplay: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: delegateRoleErrorCodeSchema,
    message: z.string().min(1).max(320),
    remainingQuota: z
      .strictObject({
        readOnly: z.number().int().nonnegative(),
        write: z.number().int().nonnegative(),
      })
      .optional(),
    nextStep: z.string().min(1).max(240),
  }),
])
export type DelegateRoleResult = z.infer<typeof delegateRoleResultSchema>

export const roleDelegationDecisionSchema = z.enum([
  'allow_once',
  'allow_session',
  'disable_limit_and_allow',
  'decline',
  'answer_clarification',
])
export type RoleDelegationDecision = z.infer<typeof roleDelegationDecisionSchema>

export const roleDelegationRespondInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    delegationId: z.string().uuid(),
    decision: roleDelegationDecisionSchema,
    expectedApprovalKind: roleDelegationApprovalKindSchema.optional(),
    answer: z.string().trim().min(1).max(600).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.decision === 'answer_clarification' && !value.answer) {
      ctx.addIssue({
        code: 'custom',
        path: ['answer'],
        message: 'Answering a specialist clarification requires a non-empty answer.',
      })
    }
    if (value.decision !== 'answer_clarification' && value.answer !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['answer'],
        message: 'answer is only valid when decision is answer_clarification.',
      })
    }
  })
export type RoleDelegationRespondInput = z.infer<typeof roleDelegationRespondInputSchema>

export const revokeDelegationPolicyInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    kind: z.enum(['read_only_auto_approve', 'write_role_grant', 'delegation_limit_disabled']),
    roleId: roleIdSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'write_role_grant' && !value.roleId) {
      ctx.addIssue({
        code: 'custom',
        path: ['roleId'],
        message: 'Revoking a write role grant requires roleId.',
      })
    }
    if (value.kind !== 'write_role_grant' && value.roleId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['roleId'],
        message: 'roleId is only valid when revoking a write role grant.',
      })
    }
  })
export type RevokeDelegationPolicyInput = z.infer<typeof revokeDelegationPolicyInputSchema>
