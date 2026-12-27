import { z } from 'zod'

import { AGENTS } from './collaboration.js'
import { resumeFailureSchema } from './diagnostics.js'
import {
  agentSpeedSchema,
  sessionPermissionModeSchema,
  type SessionPermissionMode,
} from './execution-settings.js'
import {
  LEAD_ROLE_ID,
  BUILTIN_ADVISOR_ROLE_ID,
  roleCapabilitySchema,
  turnWriteAccessSchema,
  contextModeSchema,
  type ContextMode,
  type RoleCapability,
  type TurnWriteAccess,
} from './role-execution-policy.js'
import { normalizePinnedSkills, pinnedSkillsSchema } from './skill-refs.js'

export { normalizePinnedSkills, pinnedSkillsSchema, pinnedSkillsSetEqual } from './skill-refs.js'
export * from './role-execution-policy.js'

const utf8Encoder = new TextEncoder()
const utf8ByteLength = (value: string): number => utf8Encoder.encode(value).byteLength

const roleAgentSchema = z.enum(AGENTS)
type RoleAgentId = z.infer<typeof roleAgentSchema>

export const BUILTIN_ADVISOR_SLUG = 'advisor' as const
export const BUILTIN_ADVISOR_DEFAULT_NAME = 'Chief Advisor' as const
export const BUILTIN_ADVISOR_DEFAULT_SPECIALTY =
  'Architecture, plan & code review, trade-off analysis' as const

export const MAX_ROLES_PER_SCOPE = 32
export const MAX_ROLE_DISPLAY_NAME_CHARS = 48
export const MAX_ROLE_SPECIALTY_CHARS = 120
export const MAX_ROLE_INSTRUCTIONS_BYTES = 16 * 1024
export const MAX_COMPACT_ROSTER_BYTES = 6 * 1024
export const MAX_WRITE_SCOPE_GLOBS = 4
export const MAX_WRITE_SCOPE_CHARS = 240
export const MAX_DELEGATION_SUMMARY_BYTES = 1_536
export const MAX_DELEGATION_PATCH_ITEMS = 4
export const MAX_NATIVE_CONTEXT_PATCH_ITEMS = 8
export const DELEGATION_WRITE_MAX_LIMIT = 6
export const MAX_READ_ONLY_DELEGATIONS_PER_TURN = 16
export const MAX_DELEGATED_READ_ONLY_CONCURRENCY = 6
/** Direct multi-`@role` user mention fan-out cap (decoupled from Lead logical batches). */
export const MAX_PARALLEL_READ_ONLY_FANOUT = 4
export const MAX_FANOUT_BATCH_PROJECTION_BYTES = 8 * 1024
export const MAX_PAGE_FANOUT_BATCHES = 4
export const MAX_DELEGATION_MICRO_LEDGER_BYTES = 2 * 1024
export const USER_SKIPPED_QUEUED_REASON = 'user_skipped_queued' as const

export function delegationPermissionMode(
  current: SessionPermissionMode,
  parent: SessionPermissionMode | null | undefined,
): SessionPermissionMode {
  if (!parent || parent === 'ask' || current === 'ask') return 'ask'
  // A native default may be broader than either Pact policy. Only defer
  // to the CLI when both the authorizing turn and current settings request it.
  if (current === 'native' || parent === 'native') return current === parent ? 'native' : 'ask'
  return current === 'full' && parent === 'full' ? 'full' : 'auto'
}

export function isEffectiveFullDelegationPermission(input: {
  readonly leadPermissionMode?: SessionPermissionMode | undefined
  readonly parentRunPermissionMode?: SessionPermissionMode | undefined
}): boolean {
  return input.leadPermissionMode === 'full' && input.parentRunPermissionMode === 'full'
}

export const LEAD_DELEGATION_MCP_INSTRUCTION =
  'Use delegate_role only with the current authorized role roster.'

const LEAD_DELEGATION_POLICY =
  "By default, use delegate_role for substantive work matching a configured role's specialty."

export const COMPACT_ROSTER_PLANNING_RULES = [
  'Own the goal, decisions, verification and delivery. Follow user instructions, including requests to work alone.',
  LEAD_DELEGATION_POLICY,
  'Brief writers on requirements, constraints and acceptance tests. Prefer roles for independent review. Submit independent read-only scopes together. Respect dependencies, skips and declines.',
  'Handle trivial or unmatched work and coordination directly. Reuse results. Use native read-only subagents only when authorized.',
].join('\n')

export const COMPACT_ROSTER_READ_ONLY_LEAD_RULES = [
  'Lead coordinator mode (Read-only):',
  'You are in Read-only mode and cannot edit files or run mutating commands directly.',
  'Delegate edits only to a matching write role whose specialty and scope cover the files. If unavailable, guide the user to add one or switch Lead to Can edit files in Session settings.',
  COMPACT_ROSTER_PLANNING_RULES,
].join('\n')

export const COMPACT_ROSTER_PLANNING_STAGE_RULES = [
  'Planning stage delegation guidelines (read-only specialists only):',
  'File-editing roles are disabled during planning; reserve edits for after approval.',
  COMPACT_ROSTER_PLANNING_RULES,
].join('\n')

export const COMPACT_ROSTER_RESTRICTED_TURN_RULES = [
  'Restricted turn delegation guidelines (read-only specialists only):',
  'File-editing roles are paused for this turn; use read-only specialists if verification is needed, and defer file-editing delegations until the next user turn.',
  COMPACT_ROSTER_PLANNING_RULES,
].join('\n')

export function buildLeadCompactRosterPrompt(
  roles: readonly CompactRosterEntry[],
  options?: {
    readonly leadReadOnly?: boolean | undefined
    readonly readOnlyOnly?: boolean | undefined
    readonly readOnlyOnlyReason?: 'planning' | 'restricted_turn' | undefined
  },
): string {
  const effectiveRoles = options?.readOnlyOnly
    ? roles.filter((role) => role.capability === 'read_only')
    : roles
  if (effectiveRoles.length === 0) return ''
  const restricted = options?.readOnlyOnly && options.readOnlyOnlyReason === 'restricted_turn'
  const rules = restricted
    ? COMPACT_ROSTER_RESTRICTED_TURN_RULES
    : options?.readOnlyOnly
      ? COMPACT_ROSTER_PLANNING_STAGE_RULES
      : options?.leadReadOnly
        ? COMPACT_ROSTER_READ_ONLY_LEAD_RULES
        : COMPACT_ROSTER_PLANNING_RULES
  const header = restricted
    ? `Available read-only roles for this restricted turn (delegate_role: up to ${MAX_READ_ONLY_DELEGATIONS_PER_TURN} read-only per turn; file-editing roles disabled on this turn):`
    : options?.readOnlyOnly
      ? `Available read-only roles for planning (delegate_role: up to ${MAX_READ_ONLY_DELEGATIONS_PER_TURN} read-only per turn; file-editing roles disabled until implementation):`
      : `Available session roles (delegate_role: up to ${MAX_READ_ONLY_DELEGATIONS_PER_TURN} read-only per turn, or 1 write per turn):`
  const fullRoster = serializeCompactRoster(effectiveRoles, { includeMetadata: true })
  const fullPrompt = `${header}\n${fullRoster}\n\n${rules}`
  if (utf8ByteLength(fullPrompt) <= MAX_COMPACT_ROSTER_BYTES) {
    return fullPrompt
  }
  // Adaptive compaction fallback: omit runtime/playbook tags before failing budget on large teams.
  const compactRoster = serializeCompactRoster(effectiveRoles, { includeMetadata: false })
  return `${header}\n${compactRoster}\n\n${rules}`
}

/**
 * Builds a dynamic, proactive `delegate_role` tool description naming the session's active roles
 * extracted from the frozen compact roster so all 3 CLIs see concrete delegation targets in tool schema.
 */
export function buildDelegateRoleToolDescription(compactRoster?: string): string {
  const base = [
    'Choose a role and specify its goal and completion criteria.',
    `Submit up to ${MAX_READ_ONLY_DELEGATIONS_PER_TURN} independent read-only calls per turn (${MAX_DELEGATED_READ_ONLY_CONCURRENCY} run concurrently and extra calls queue automatically; same role allowed for distinct scopes)`,
    compactRoster?.includes('file-editing roles disabled on this turn')
      ? 'with file-editing roles disabled on this turn.'
      : compactRoster?.includes('file-editing roles disabled')
        ? 'with file-editing roles disabled during planning.'
        : 'or 1 exclusive write role per turn.',
    'Give each call one narrow, self-contained scope. Specify requirements, constraints and acceptance tests in goal, doneCriteria and brief (16 KiB max). Cite suggestedPaths.',
    'Writers retain their thread and get your brief and workspace updates. They read chat on demand. Read-only calls start fresh. Pass resumeDelegationId only to continue a completed read-only delegationId or direct resume_id. Workflow calls receive frozen evidence. End the turn after submitting.',
    'On ordinary main-session read-only calls, set deliveryMode: "on_result" for decisions that gate other work. Leave independent peers at "with_batch" (default). Pact can resume you early while peers continue, then deliver remaining results together. Single tasks resume immediately.',
    'On ordinary Lead turns, use list_task_results to find finished tasks, then read_task_result with taskId and resultRevision.',
  ].join(' ')
  if (!compactRoster) return base
  const roleBadges: string[] = []
  let badgeChars = 0
  for (const line of compactRoster.split('\n')) {
    const match =
      /^- (@[a-z0-9][a-z0-9-]{0,31}) \([^\r\n]*\) \[(write|read-only)(?: \| [^\r\n]+)?\]: /u.exec(
        line.trim(),
      )
    if (!match) continue
    const badge = `${match[1]} (${match[2]})`
    if (badgeChars + badge.length + 2 > 280) {
      roleBadges.push('…')
      break
    }
    roleBadges.push(badge)
    badgeChars += badge.length + 2
  }
  if (roleBadges.length === 0) return base
  return `${base} Active roles: ${roleBadges.join(', ')}.`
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

/**
 * True if either Lead or (on non-side-chat sessions) any active non-retired role can write to the workspace.
 * Side chats cannot delegate to custom roles, so only their Lead capability counts when `isSideChat` is true.
 */
export function hasAnyWritableParticipant(
  settings: {
    readonly lead: { readonly capability?: RoleCapability | undefined }
    readonly roles: readonly {
      readonly capability: RoleCapability
      readonly retiredAt?: string | null | undefined
    }[]
  },
  options?: { readonly isSideChat?: boolean | undefined },
): boolean {
  if ((settings.lead.capability ?? 'write') !== 'read_only') return true
  if (options?.isSideChat) return false
  return hasActiveWritableRole(settings.roles)
}

/**
 * Shared active-run read-only predicate matching Lead write-delegation capability and frozen stages.
 */
export function isActiveRunEffectivelyReadOnly(input: {
  readonly turnWriteAccess?: TurnWriteAccess | undefined
  readonly roleId?: string | null | undefined
  readonly delegationId?: string | null | undefined
  readonly collaborationStage?: string | null | undefined
  readonly sessionReadOnly: boolean
}): boolean {
  if (input.turnWriteAccess !== 'read_only') return false
  if (input.sessionReadOnly) return true
  if ((input.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || Boolean(input.delegationId)) return true
  return Boolean(
    input.collaborationStage &&
    !['implement', 'repair', 'collaborate'].includes(input.collaborationStage),
  )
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

export type DelegationStageRejectionReason =
  | 'write_conflict'
  | 'duplicate_resume'
  | 'capacity'
  | 'metadata_budget'

/**
 * Unified structured rejection payload shared by Claude, Codex, and Antigravity MCP staging
 * so all three CLIs emit identical codes and actionable guidance for local staging conflicts.
 */
export function formatStagedDelegationRejection(
  reason: DelegationStageRejectionReason,
): Extract<DelegateRoleResult, { ok: false }> {
  if (reason === 'duplicate_resume') {
    return {
      ok: false,
      code: 'delegation_resume_busy',
      message: 'Another active or queued delegation is already resuming this review thread.',
      nextStep:
        'Wait for that resumed delegation to finish, or omit resumeDelegationId to start a separate fresh review in parallel.',
    }
  }
  if (reason === 'metadata_budget') {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: 'Staged delegate_role metadata budget exceeded for this Lead turn.',
      nextStep: 'Shorten delegation briefs or split delegations across Lead turns.',
    }
  }
  if (reason === 'write_conflict') {
    return {
      ok: false,
      code: 'delegation_already_queued',
      message:
        'Cannot mix write and read-only delegations or queue more than one write delegation in the same Lead turn.',
      nextStep: 'End this Lead turn so Pact can execute the already-requested delegation.',
    }
  }
  return {
    ok: false,
    code: 'delegation_already_queued',
    message: `At most ${MAX_READ_ONLY_DELEGATIONS_PER_TURN} parallel read-only delegations may be queued per Lead turn.`,
    nextStep:
      'End this Lead turn so Pact can execute the queued read-only specialists in parallel.',
  }
}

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
    instructions: roleInstructionsSchema.optional(),
    pinnedSkills: pinnedSkillsSchema.optional(),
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
    instructions: roleInstructionsSchema.optional(),
    pinnedSkills: pinnedSkillsSchema.optional(),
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
  pinnedSkills: pinnedSkillsSchema.optional(),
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
> &
  Partial<Pick<DefaultRole, 'agentId' | 'model' | 'instructions'>>

/**
 * Deterministic 1-line-per-role compact roster injected into Lead prompts and validated at save time
 * so full active rosters (up to 32 roles) stay within the 6 KiB UTF-8 budget.
 */
export function serializeCompactRoster(
  roles: readonly CompactRosterEntry[],
  options?: { readonly includeMetadata?: boolean | undefined },
): string {
  const includeMetadata = options?.includeMetadata !== false
  return roles
    .map((role) => {
      const cap = role.capability === 'write' ? 'write' : 'read-only'
      const scope =
        role.capability === 'write' && role.writeScope && role.writeScope.length > 0
          ? ` | scope: ${role.writeScope.join(', ')}`
          : ''
      const runtime =
        includeMetadata && role.agentId
          ? ` — ${role.agentId}${role.model ? ` · ${role.model}` : ''}`
          : ''
      const playbook =
        includeMetadata &&
        typeof role.instructions === 'string' &&
        role.instructions.trim().length > 0
          ? ' | custom playbook'
          : ''
      return `- @${role.slug} (${role.displayName}${runtime}) [${cap}${scope}${playbook}]: ${role.specialty}`
    })
    .join('\n')
}

export function measureLeadCompactRosterBytes(roles: readonly CompactRosterEntry[]): number {
  return Math.max(
    utf8ByteLength(buildLeadCompactRosterPrompt(roles)),
    utf8ByteLength(buildLeadCompactRosterPrompt(roles, { leadReadOnly: true })),
    utf8ByteLength(buildLeadCompactRosterPrompt(roles, { readOnlyOnly: true })),
    utf8ByteLength(
      buildLeadCompactRosterPrompt(roles, {
        readOnlyOnly: true,
        readOnlyOnlyReason: 'restricted_turn',
      }),
    ),
  )
}

export function fitsLeadCompactRosterBudget(roles: readonly CompactRosterEntry[]): boolean {
  return measureLeadCompactRosterBytes(roles) <= MAX_COMPACT_ROSTER_BYTES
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
  const rosterBytes = measureLeadCompactRosterBytes(activeRoles)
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

export const roleDelegationDeclineCodeSchema = z.enum([
  'role_cli_unavailable',
  'prep_timeout',
  'handoff_failed',
  'dispatch_failed',
  'user_declined',
  'user_skipped_queued',
  'user_stopped',
  'user_stopped_session',
  'user_stopped_specialist',
  'triage_redundant',
  'lead_cancelled',
  'user_stopped_role',
  'native_binding_rebuilt',
  'parent_background_stopped',
  'authorization_revoked',
  'superseded_by_user_input',
  'superseded_by_plan_submission',
  'superseded_by_plan_capture_failure',
  'role_definition_changed',
  'role_retired',
  'lead_turn_not_completed',
  'turn_superseded',
  'application_restarted',
  'pact_restarted',
  'write_role_forbidden_in_plan',
  'git_required_for_write',
  'worktree_unavailable',
  'concurrent_write_conflict',
  'workspace_archived',
  'workspace_changes_record_failed',
  'workspace_record_failed',
  'background_effects_uncertain',
  'background_work_active',
  'background_work_unconfirmed',
  'native_recovery_required',
  'loop_breaker_paused',
  'specialist_tail_unavailable',
  'specialist_execution_failed',
  'windows_codex_sandbox_blocked',
  'execution_stopped',
  'automatic_delivery_prep_failed',
  'transient_transport',
  'agent_process_crash',
  'authentication_required',
  'quota_or_rate_limit',
  'runtime_incompatible',
  'native_session_occupied',
  'protocol_error',
  'response_too_large',
  'permission_blocked',
  'unknown_delivery',
  'context_resume_failed',
  'context_limit',
])
export type RoleDelegationDeclineCode = z.infer<typeof roleDelegationDeclineCodeSchema>
export type DelegationStopScope = 'session' | 'specialist' | 'parent_background'

export const supersededDelegationsSchema = z
  .array(
    z.strictObject({
      roleSlug: roleSlugSchema,
      status: z.literal('cancelled'),
      reason: z.literal('superseded_by_user_input'),
      started: z.literal(false),
    }),
  )
  .max(MAX_DELEGATION_PATCH_ITEMS)
export type SupersededDelegations = z.infer<typeof supersededDelegationsSchema>

export const supersededDelegationReceiptFields = {
  supersededWriteDelegationIds: z
    .array(z.string().uuid())
    .max(MAX_DELEGATION_PATCH_ITEMS)
    .optional(),
  supersededDelegations: supersededDelegationsSchema.optional(),
}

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

/** Status eligibility only. The persisted resume claim, Stop and parent checks still apply. */
export function isDelegationResult(row: { readonly status: string }): boolean {
  return row.status === 'completed' || row.status === 'declined' || row.status === 'failed'
}

export const roleDelegationApprovalBaseKindSchema = z.enum([
  'read_only_ask',
  'write_git',
  'write_non_git',
  'limit_exceeded',
])
export type RoleDelegationApprovalBaseKind = z.infer<typeof roleDelegationApprovalBaseKindSchema>
const promptIdSchema = z.string().min(1).max(64)
export const roleDelegationApprovalPromptSchema = z
  .strictObject({
    promptId: promptIdSchema,
    baseKind: roleDelegationApprovalBaseKindSchema.optional(),
    unconfirmedPriorWrite: z.literal(true).optional(),
    noGitUndo: z.literal(true).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.baseKind && !value.unconfirmedPriorWrite) {
      ctx.addIssue({
        code: 'custom',
        message: 'Approval prompt must specify baseKind or unconfirmedPriorWrite.',
      })
    }
    if (value.baseKind === 'read_only_ask' && (value.unconfirmedPriorWrite || value.noGitUndo)) {
      ctx.addIssue({
        code: 'custom',
        message: 'read_only_ask approval prompt cannot carry write risk flags.',
      })
    }
    if (value.baseKind === 'write_git' && value.noGitUndo) {
      ctx.addIssue({
        code: 'custom',
        message: 'write_git approval prompt cannot set noGitUndo.',
      })
    }
  })
export type RoleDelegationApprovalPrompt = z.infer<typeof roleDelegationApprovalPromptSchema>

export const delegationApprovalDecisionSchema = z.enum([
  'allow_once',
  'allow_session',
  'disable_limit_and_allow',
  'decline',
])
export type DelegationApprovalDecision = z.infer<typeof delegationApprovalDecisionSchema>

export function allowedDecisionsForApprovalPrompt(
  prompt: RoleDelegationApprovalPrompt,
): readonly DelegationApprovalDecision[] {
  if (prompt.unconfirmedPriorWrite || prompt.noGitUndo || prompt.baseKind === 'write_non_git') {
    return ['allow_once', 'decline']
  }
  return prompt.baseKind === 'limit_exceeded'
    ? ['allow_once', 'disable_limit_and_allow', 'decline']
    : ['allow_once', 'allow_session', 'decline']
}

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

export const delegationOutcomeCodeSchema = z.enum(['brief_conflict'])
export type DelegationOutcomeCode = z.infer<typeof delegationOutcomeCodeSchema>

export interface SpecialistOutcomeTag {
  readonly outcomeCode?: DelegationOutcomeCode
  readonly status: DelegationOutcomeKind
  readonly reason?: string | undefined
}

const MAX_SPECIALIST_OUTCOME_TAG_CHARS = 512
const MAX_SPECIALIST_OUTCOME_REASON_CHARS = 160
const TRAILING_OUTCOME_TAG_START = '<pact_outcome'

function boundedOutcomeText(value: string): string {
  const clean = value
    .replaceAll(/[\t-\r\u0085]/gu, ' ')
    .replaceAll(/[\p{Cc}\p{Cf}\p{Cs}\u034f]/gu, '')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  return sliceCodePoints(clean, MAX_SPECIALIST_OUTCOME_REASON_CHARS).trimEnd()
}

export function delegationOutcomeReason(
  status: RoleDelegationStatus,
  kind: DelegationOutcomeKind | null | undefined,
  reason: string | null | undefined,
): string | undefined {
  if (status !== 'completed' || (kind !== 'partial' && kind !== 'blocked') || !reason)
    return undefined
  return boundedOutcomeText(reason) || undefined
}

const outcomeTextSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.length <= MAX_SPECIALIST_OUTCOME_REASON_CHARS * 2 &&
      value === boundedOutcomeText(value) &&
      utf8ByteLength(JSON.stringify(value)) <= MAX_SPECIALIST_OUTCOME_REASON_CHARS * 4 + 2,
  )

function parseTrailingOutcomeTagSlice(text: string): {
  readonly stripped: string
  readonly tag?: SpecialistOutcomeTag | undefined
} {
  const trimmed = text.trimEnd()
  if (!trimmed.endsWith('/>')) return { stripped: text }
  const start = trimmed.lastIndexOf(TRAILING_OUTCOME_TAG_START)
  if (start < 0 || trimmed.length - start > MAX_SPECIALIST_OUTCOME_TAG_CHARS) {
    return { stripped: text }
  }
  const rawTag = trimmed.slice(start)
  if (!/^<pact_outcome\b(?:[^>"']|"[^"]*"|'[^']*')*\/>$/su.test(rawTag)) return { stripped: text }
  // Tokenize quoted attributes sequentially so a `reason` value mentioning `status=...` can never
  // spoof the actual `status` attribute, and reject duplicate/ambiguous attributes.
  const inner = rawTag.slice(TRAILING_OUTCOME_TAG_START.length, -2).trim()
  const attrRe = /(?:^|\s+)([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/guy
  let parsedStatus: string | undefined
  let parsedReason: string | undefined
  let pos = 0
  while (pos < inner.length) {
    attrRe.lastIndex = pos
    const match = attrRe.exec(inner)
    if (!match) return { stripped: text }
    pos = attrRe.lastIndex
    const name = match[1]!.toLowerCase()
    const value = match[2] ?? match[3] ?? ''
    if (name === 'status') {
      if (parsedStatus !== undefined) return { stripped: text }
      parsedStatus = value.trim().toLowerCase()
    } else if (name === 'reason') {
      if (parsedReason !== undefined) return { stripped: text }
      parsedReason = value
    } else {
      return { stripped: text }
    }
  }
  const normalizedStatus = normalizeDelegationOutcomeKind(parsedStatus)
  if (!normalizedStatus) return { stripped: text }
  // Only the exact, unmodified protocol attribute can carry a machine code.
  const conflict = normalizedStatus === 'blocked' && parsedReason === 'brief_conflict'
  const reason = !conflict && parsedReason ? boundedOutcomeText(parsedReason) : undefined
  const stripped = trimmed.slice(0, start).trimEnd()
  return {
    stripped,
    tag: {
      status: normalizedStatus,
      ...(conflict ? { outcomeCode: 'brief_conflict' as const } : reason ? { reason } : {}),
    },
  }
}

/**
 * Safely parses an optional trailing `<pact_outcome status="done|verified|partial|blocked" reason="..."/>`
 * tag emitted at the very end of a delegated specialist reply. Legacy `verified` tags normalize to `'done'`.
 * Mid-body examples are ignored.
 */
export function parseSpecialistOutcomeTag(text: string): SpecialistOutcomeTag | undefined {
  return parseTrailingOutcomeTagSlice(text).tag
}

export type AssistantDisplayPhase = 'streaming' | 'complete' | 'incomplete' | 'preview'
export type AssistantDisplayAudience = 'direct' | 'delegated' | 'lead'
export type AssistantProtocolAnomalyTag =
  | 'outcome'
  | 'needs_lead'
  | 'needs_user'
  | 'lead_clarification'
export type AssistantProtocolAnomalyKind =
  | 'unexpected_audience'
  | 'invalid_status'
  | 'extra_attribute'
  | 'paired_tag'
  | 'markdown_wrapped'
  | 'incomplete_tail'
  | 'duplicate_tag'
  | 'invalid_payload'

export interface AssistantProtocolAnomaly {
  readonly tag: AssistantProtocolAnomalyTag
  readonly form: AssistantProtocolAnomalyKind
  readonly strictAccepted: boolean
}

export interface AssistantDisplayProjection {
  readonly text: string
  readonly stripped: boolean
  readonly anomaly?: AssistantProtocolAnomaly | undefined
}

interface AssistantDisplayOptions {
  readonly hasPrefix?: boolean
  readonly phase?: AssistantDisplayPhase
  readonly audience?: AssistantDisplayAudience
}

const displayTags = ['outcome', 'needs_lead', 'needs_user', 'lead_clarification'] as const

function malformedOutcomeForm(raw: string): AssistantProtocolAnomalyKind {
  const attributes = raw.replace(/"[^"]*"|'[^']*'/gu, '""')
  if (/\s(?!status\b|reason\b)[\w-]+\s*=/iu.test(attributes)) return 'extra_attribute'
  const status = /\bstatus\s*=\s*["']?([\w-]+)/iu.exec(raw)?.[1]
  return status && !normalizeDelegationOutcomeKind(status.toLowerCase())
    ? 'invalid_status'
    : 'invalid_payload'
}

function isPartialControl(
  raw: string,
  tag: AssistantProtocolAnomalyTag,
  standalone: boolean,
  opening: string | undefined,
): boolean {
  if (raw.includes('</pact_' + tag + '>') || opening?.endsWith('/>')) return false
  if (!opening) {
    // Allow a final unfinished attribute, not a sentence following a literal tag name.
    const head = raw.replace(/"[^"]*"?|'[^']*'?/gu, '_')
    return /^<pact_\w*(?:\s+[\w-]+\s*=\s*[^\s<>]+)*(?:\s+[\w-]+(?:\s*=)?)?\/?$/u.test(head)
  }
  // Preserve prose discussing an opening tag in the middle of a sentence.
  const body = raw.slice(opening.length).trimStart()
  if (!body) return standalone || /\s[^\s>]/u.test(opening)
  if (tag === 'outcome')
    return '</pact_outcome>'.startsWith(body) || (standalone && /\sstatus\s*=/iu.test(opening))
  return body.startsWith('{') || (tag === 'lead_clarification' && standalone)
}

/** Only project a contiguous protocol suffix. Never use this tolerant view for settlement. */
export function projectAssistantDisplay(
  text: string,
  { phase = 'complete', audience = 'direct', hasPrefix = false }: AssistantDisplayOptions = {},
): AssistantDisplayProjection {
  const tailStart = Math.max(0, text.length - 8192)
  let tail = text.slice(tailStart).trimEnd()
  let previous: AssistantProtocolAnomalyTag | undefined
  let anomaly: AssistantProtocolAnomaly | undefined
  for (;;) {
    let start = tail.lastIndexOf('<pact_')
    if (start < 0) break
    const candidate = tail.slice(start)
    const tag = displayTags.find((name) => {
      const opening = '<pact_' + name
      return (
        candidate === opening ||
        (phase === 'streaming' && opening.startsWith(candidate)) ||
        (candidate.startsWith(opening) && /^[\s/>]/u.test(candidate.slice(opening.length)))
      )
    })
    if (!tag) break

    const before = tail.slice(0, start)
    const fenceTail = before.slice(-128)
    const possibleFence = /(?:^|\n)[ \t]*(```|~~~)[\w-]*[ \t]*\r?\n[ \t]*$/u.exec(fenceTail)
    // A bare fence immediately before a standalone tag may close a prose code block.
    const fence =
      possibleFence &&
      (candidate.endsWith(possibleFence[1]!) ||
        possibleFence[0].trim() !== possibleFence[1] ||
        (!hasPrefix &&
          tailStart === 0 &&
          !/(?:^|\n)[ \t]*(?:```|~~~)/u.test(
            before.slice(0, before.length - fenceTail.length + possibleFence.index),
          )))
        ? possibleFence
        : undefined
    const wrapper = fence?.[1] ?? (before.endsWith('`') ? '`' : '')
    const wrapped = Boolean(wrapper && candidate.endsWith(wrapper))
    const partialFence =
      fence && !wrapped ? /\n[ \t]*(?:`{1,2}|~{1,2})$/u.exec(candidate)?.[0] : undefined
    const boundary = wrapped ? wrapper.length : (partialFence?.length ?? 0)
    const raw = boundary ? candidate.slice(0, -boundary).trimEnd() : candidate
    const close = '</pact_' + tag + '>'
    const paired = raw.endsWith(close) && raw.indexOf(close) === raw.length - close.length
    const outcome = tag === 'outcome' ? parseSpecialistOutcomeTag(raw) : undefined
    const opening = /^<pact_\w+\b(?:[^>"']|"[^"]*"|'[^']*')*>/u.exec(raw)?.[0]
    const selfClosing = tag === 'outcome' && opening === raw && raw.endsWith('/>')
    const incomplete = !paired && !selfClosing
    if (wrapper && !wrapped && raw.includes(wrapper)) break
    if (fence) start -= fence[0].length
    else if (wrapper) start -= wrapper.length
    if (
      incomplete &&
      !isPartialControl(raw, tag, /(?:^|\n)[ \t]*$/u.test(tail.slice(0, start)), opening)
    )
      break

    const strictAccepted =
      !wrapper &&
      !incomplete &&
      Boolean(
        tag === 'outcome'
          ? outcome
          : tag === 'needs_lead'
            ? parseSpecialistNeedsLeadTag(raw)
            : parseLeadClarificationTag(raw),
      )
    let form: AssistantProtocolAnomalyKind | undefined
    if (previous && !(tag === 'needs_lead' && previous === 'outcome')) form = 'duplicate_tag'
    else if (incomplete || (wrapper && !wrapped)) form = 'incomplete_tail'
    else if (wrapped) form = 'markdown_wrapped'
    else if (paired && tag === 'outcome') form = 'paired_tag'
    else if (!strictAccepted)
      form = tag === 'outcome' ? malformedOutcomeForm(raw) : 'invalid_payload'
    else if (audience !== 'delegated' || tag === 'needs_user' || tag === 'lead_clarification')
      form = 'unexpected_audience'
    if (form) anomaly = { tag, form, strictAccepted }
    previous = tag
    tail = tail.slice(0, start).trimEnd()
  }
  return {
    text: previous ? text.slice(0, tailStart + tail.length) : text,
    stripped: Boolean(previous),
    ...(anomaly ? { anomaly } : {}),
  }
}

export function projectAssistantDisplayText(
  text: string,
  options?: AssistantDisplayOptions,
): string {
  return projectAssistantDisplay(text, options).text
}

export const CONFIRMED_UNSTARTED_SETTLED_EFFECTS_REASONS = [
  'workflow_input_withheld',
  'native_turn_not_started',
] as const

/**
 * Shared pure predicate verifying whether a Lead Run's persisted or projected fields prove that
 * native execution never started (matching `workflowInputWasNotSent`). Callers must still check
 * `hasCommittedUserStop(run.id)` before reverting any linked delegation batch.
 */
export function isConfirmedUnstartedRunFields(
  run: {
    readonly status?: string | null | undefined
    readonly failureKind?: string | null | undefined
    readonly dispatchPhase?: string | null | undefined
    readonly nativeTurnId?: string | null | undefined
    readonly nativeOutcome?: string | null | undefined
    readonly nativeEffectsState?: string | null | undefined
    readonly nativeEffectsReason?: string | null | undefined
  },
  requireTerminal: boolean,
): boolean {
  if (requireTerminal) {
    if (run.status !== 'failed' && run.status !== 'interrupted') return false
  } else if (run.status === 'completed') {
    return false
  }
  if (Boolean(run.nativeTurnId) || Boolean(run.nativeOutcome)) return false
  if (run.failureKind === 'user_stopped' || run.failureKind === 'unknown_delivery') return false
  if (run.dispatchPhase == null && run.nativeEffectsState == null) return false
  if (
    run.dispatchPhase != null &&
    run.dispatchPhase !== 'not_sent' &&
    run.dispatchPhase !== 'rejected'
  ) {
    return false
  }
  if (run.nativeEffectsState == null || run.nativeEffectsState === 'not_dispatched') {
    return true
  }
  return (
    run.nativeEffectsState === 'settled' &&
    (run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') &&
    (run.nativeEffectsReason === 'workflow_input_withheld' ||
      run.nativeEffectsReason === 'native_turn_not_started')
  )
}

/**
 * Specialist delivery outcome classification strictly derived from the explicit trailing
 * `<pact_outcome status="blocked|partial|done|verified" .../>` protocol tag:
 * - Explicit trailing `blocked` -> `'blocked'`
 * - Explicit trailing `partial` -> `'partial'`
 * - Explicit trailing `done` / legacy `verified`, or normal completion without a tag -> `'done'`
 */
export function classifySpecialistOutcome(input: { readonly tailText?: string | undefined }): {
  readonly outcomeKind: DelegationOutcomeKind
  readonly outcomeCode?: DelegationOutcomeCode
  readonly reason?: string | undefined
} {
  const tail = input.tailText ?? ''
  if (tail) {
    const tag = parseSpecialistOutcomeTag(tail)
    if (tag) {
      return {
        outcomeKind: tag.status,
        ...(tag.outcomeCode ? { outcomeCode: tag.outcomeCode } : {}),
        ...(tag.reason ? { reason: tag.reason } : {}),
      }
    }
  }
  return { outcomeKind: 'done' }
}

/**
 * Safely parses an optional terminal `<pact_needs_lead>{...}</pact_needs_lead>` block emitted by a
 * read-only delegated specialist at turn end (slot already released; zero deadlock risk).
 * Strips any optional trailing `<pact_outcome .../>` tag first so both tags cannot mask `needs_lead`.
 * Mid-report quoted examples are ignored because the closing tag must end the response.
 */
export function parseSpecialistNeedsLeadTag(text: string): SpecialistNeedsLeadPayload | undefined {
  const normalized = parseTrailingOutcomeTagSlice(text).stripped
  const body = extractTerminalTagBody(normalized, '<pact_needs_lead>', '</pact_needs_lead>')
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
        const checked = z
          .strictObject({ answer: z.string().trim().min(1).max(600) })
          .safeParse(JSON.parse(ansBody))
        if (!checked.success) return undefined
        answer = checked.data.answer
      } catch {
        return undefined
      }
    }
    // An incomplete choice can reverse the meaning of the answer.
    if (answer.length <= 600) return { kind: 'answer', answer }
  }
  return undefined
}

export const delegationOutcomeKindSchema = z.enum(['done', 'partial', 'blocked'])
export type DelegationOutcomeKind = z.infer<typeof delegationOutcomeKindSchema>

/**
 * Normalizes stored or legacy wire outcome strings (`'verified'` -> `'done'`).
 * Historical `'partial'` and `'blocked'` values are preserved verbatim.
 */
export function normalizeDelegationOutcomeKind(
  raw: string | null | undefined,
): DelegationOutcomeKind | undefined {
  if (raw === 'done' || raw === 'verified') return 'done'
  if (raw === 'partial' || raw === 'blocked') return raw
  return undefined
}

const wireDelegationOutcomeKindSchema = z
  .enum(['done', 'verified', 'partial', 'blocked'])
  .transform((value): DelegationOutcomeKind => (value === 'verified' ? 'done' : value))

export const delegationResumeFailureCodeSchema = z.enum([
  'loop_breaker_paused',
  'restart_interrupted',
  'upgrade_backfill',
  'workspace_record_failed',
  'dispatch_not_started',
  'native_recovery_required',
  'background_work_active',
  'background_work_unconfirmed',
])
export type DelegationResumeFailureCode = z.infer<typeof delegationResumeFailureCodeSchema>

const LEGACY_RESUME_FAILURE_TEXT_TO_CODE: Readonly<Record<string, DelegationResumeFailureCode>> = {
  'Loop breaker paused automatic Lead resumption.': 'loop_breaker_paused',
  'Application restarted before Lead could resume.': 'restart_interrupted',
  'Previous Lead resumption failed before upgrade.': 'upgrade_backfill',
  'Delegated changes could not be recorded safely.': 'workspace_record_failed',
  'Lead resumption did not dispatch before failing.': 'dispatch_not_started',
  'Resolve the pending native recovery before resuming Lead.': 'native_recovery_required',
  'Active background work prevented automatic Lead resumption.': 'background_work_active',
  'Active background work in another turn prevented automatic Lead resumption.':
    'background_work_active',
  'Background work could not be confirmed before resuming Lead.': 'background_work_unconfirmed',
}

const WORKSPACE_RECORD_FAILURE_PREFIX = 'Delegated changes could not be recorded safely:'

/**
 * Decodes persisted `resume_failure_reason` values into a structured, localizable app code
 * (`DelegationResumeFailureCode`) plus optional verbatim external/CLI diagnostic detail.
 */
export function decodeDelegationResumeFailure(raw: string | null | undefined): {
  readonly code?: DelegationResumeFailureCode | undefined
  readonly detail?: string | undefined
} {
  const trimmed = raw?.trim()
  if (!trimmed) return {}
  const directCode = delegationResumeFailureCodeSchema.safeParse(trimmed)
  if (directCode.success) return { code: directCode.data }
  if (Object.hasOwn(LEGACY_RESUME_FAILURE_TEXT_TO_CODE, trimmed)) {
    return { code: LEGACY_RESUME_FAILURE_TEXT_TO_CODE[trimmed] }
  }
  if (trimmed.startsWith('dispatch_not_started:')) {
    const detail = trimmed.slice('dispatch_not_started:'.length).trim()
    return { code: 'dispatch_not_started', ...(detail ? { detail } : {}) }
  }
  if (trimmed.startsWith(WORKSPACE_RECORD_FAILURE_PREFIX)) {
    const detail = trimmed.slice(WORKSPACE_RECORD_FAILURE_PREFIX.length).trim()
    return {
      code: 'workspace_record_failed',
      ...(detail ? { detail } : {}),
    }
  }
  return { detail: trimmed }
}

// Only durable safety, restart and breaker pauses extend to other deliveries.
export function holdsFanoutBatch(row: {
  resumeFailureReason?: string | null | undefined
  resumeFailureCode?: DelegationResumeFailureCode | null | undefined
  resumeFailedAt?: string | null | undefined
  resumeLeadRunId?: string | null | undefined
}) {
  if (!row.resumeFailedAt || row.resumeLeadRunId) return false
  if (
    row.resumeFailureReason ===
    'The saved specialist answer could not be read. Retry Lead resumption.'
  )
    return true
  const code = row.resumeFailureCode ?? decodeDelegationResumeFailure(row.resumeFailureReason).code
  return !!code && code !== 'dispatch_not_started'
}

export const MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS = 160
export const MAX_DELEGATION_REPO_MODIFIED_PATHS = 4
export const MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS = 120
const MAX_DELEGATION_REPO_MODIFIED_PATHS_JSON_BYTES = 180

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
    resumeFromDelegationId: z.string().uuid().nullable().optional(),
    status: roleDelegationStatusSchema,
    outcomeKind: wireDelegationOutcomeKindSchema.nullable().optional(),
    outcomeCode: delegationOutcomeCodeSchema.optional(),
    outcomeReason: outcomeTextSchema.optional(),
    approvalPrompt: roleDelegationApprovalPromptSchema.optional(),
    goal: z.string().min(1).max(240),
    doneCriteria: z.string().min(1).max(240),
    hasBrief: z.boolean().optional(),
    specialistRunId: z.string().uuid().nullable().optional(),
    resumeLeadRunId: z.string().uuid().nullable().optional(),
    declineCode: roleDelegationDeclineCodeSchema.optional(),
    declineReason: z.string().max(160).nullable().optional(),
    waitingForWriteLease: z.boolean().optional(),
    cancelledBy: z.literal('lead').optional(),
    cancelReason: z.string().max(120).optional(),
    resumeFailureCode: delegationResumeFailureCodeSchema.nullable().optional(),
    resumeFailureReason: z
      .string()
      .max(MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS)
      .nullable()
      .optional(),
    resumeFailedAt: z.string().datetime().nullable().optional(),
    repoModifiedPaths: z
      .array(z.string().min(1).max(MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS))
      .max(MAX_DELEGATION_REPO_MODIFIED_PATHS)
      .optional(),
    repoModifiedCount: z.number().int().nonnegative().optional(),
    clarification: delegationClarificationSchema.nullable().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .refine(
    (value) =>
      !value.outcomeCode ||
      (value.status === 'completed' &&
        value.capability === 'write' &&
        value.turnWriteAccess === 'write' &&
        value.outcomeKind === 'blocked'),
    'A brief conflict requires a completed blocked writer.',
  )
  .refine(
    (value) =>
      !value.outcomeReason ||
      (value.status === 'completed' &&
        (value.outcomeKind === 'partial' || value.outcomeKind === 'blocked')),
  )
  .refine(
    (value) => utf8ByteLength(JSON.stringify(value)) <= MAX_DELEGATION_SUMMARY_BYTES,
    `Role delegation summary must not exceed ${MAX_DELEGATION_SUMMARY_BYTES} UTF-8 bytes.`,
  )
export type RoleDelegationSummary = z.infer<typeof roleDelegationSummarySchema>

export const MAX_FANOUT_MEMBER_GOAL_CHARS = 120
const MAX_FANOUT_MEMBER_GOAL_JSON_BYTES = 160

export function fanoutTerminationReason(reason: string | null | undefined) {
  if (!reason) return undefined
  return roleDelegationDeclineCodeSchema.options.find((code) => code === reason)
}

export const fanoutMemberProjectionSchema = z
  .strictObject({
    roleId: roleIdSchema.optional(),
    delegationId: z.string().uuid(),
    ordinal: z.number().int().positive(),
    roleSlug: roleSlugSchema,
    agentId: roleAgentSchema,
    status: roleDelegationStatusSchema,
    goal: z.string().min(1).max(MAX_FANOUT_MEMBER_GOAL_CHARS).optional(),
    specialistRunId: z.string().uuid().optional(),
    clarificationStatus: z.enum(['pending_lead', 'pending_user', 'answered']).optional(),
    outcomeKind: wireDelegationOutcomeKindSchema.optional(),
    outcomeReason: outcomeTextSchema.optional(),
    conclusionPreview: outcomeTextSchema.optional(),
    // Null explicitly clears a resident failure after Retry, even without a summary patch.
    resumeFailedAt: z.string().datetime().nullable().optional(),
    resumeFailureCode: delegationResumeFailureCodeSchema.optional(),
    resumeFailureReason: z.string().max(MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS).optional(),
    retryBlockedByBatch: z.boolean().optional(),
    canSkip: z.boolean(),
    skipped: z.boolean().optional(),
    terminationReason: roleDelegationDeclineCodeSchema.optional(),
    waitingForWriteLease: z.boolean().optional(),
    cancelledBy: z.literal('lead').optional(),
    cancelReason: z.string().max(120).optional(),
  })
  .refine(
    (member) =>
      (!member.conclusionPreview ||
        (member.status === 'completed' && member.outcomeKind === 'done')) &&
      (!member.outcomeReason ||
        (member.status === 'completed' &&
          (member.outcomeKind === 'partial' || member.outcomeKind === 'blocked'))),
  )
export type FanoutMemberProjection = z.infer<typeof fanoutMemberProjectionSchema>

function sameFanoutSettlement(member: FanoutMemberProjection, previous: RoleDelegationSummary) {
  return (
    member.delegationId === previous.id &&
    member.status === previous.status &&
    (isDelegationResult(member) || member.status === 'cancelled') &&
    (member.specialistRunId ?? null) === (previous.specialistRunId ?? null) &&
    (!member.outcomeKind || member.outcomeKind === previous.outcomeKind)
  )
}

export function fanoutDeclineCode(
  member: FanoutMemberProjection,
  previous: RoleDelegationSummary,
): RoleDelegationDeclineCode | undefined {
  if (member.skipped) return USER_SKIPPED_QUEUED_REASON
  return (
    member.terminationReason ??
    (sameFanoutSettlement(member, previous) ? previous.declineCode : undefined)
  )
}

export function fanoutDelegationDeclineFields(
  member: FanoutMemberProjection,
  previous: RoleDelegationSummary,
): { readonly declineCode?: RoleDelegationDeclineCode; readonly declineReason?: string } {
  const declineCode = fanoutDeclineCode(member, previous)
  const declineReason =
    sameFanoutSettlement(member, previous) && declineCode === previous.declineCode
      ? previous.declineReason
      : undefined
  return {
    ...(declineCode ? { declineCode } : {}),
    ...(declineReason ? { declineReason } : {}),
  }
}

/** Replace all prior settlement fields with this projection when reconciling a resident row. */
export function fanoutDelegationSettlementFields(
  member: FanoutMemberProjection,
  previous: RoleDelegationSummary & Pick<FanoutMemberProjection, 'conclusionPreview'>,
): Pick<
  RoleDelegationSummary,
  | 'outcomeKind'
  | 'outcomeCode'
  | 'outcomeReason'
  | 'declineCode'
  | 'declineReason'
  | 'resumeFailedAt'
  | 'resumeFailureReason'
  | 'resumeFailureCode'
  | 'resumeLeadRunId'
> &
  Pick<FanoutMemberProjection, 'conclusionPreview'> {
  const failed = member.resumeFailedAt && !member.retryBlockedByBatch && isDelegationResult(member)
  const recovery =
    member.resumeFailedAt === undefined
      ? {}
      : {
          resumeFailedAt: failed ? member.resumeFailedAt : null,
          resumeFailureCode: failed ? (member.resumeFailureCode ?? null) : null,
          resumeFailureReason: failed ? (member.resumeFailureReason ?? null) : null,
          ...(failed ? { resumeLeadRunId: null } : {}),
        }
  if (!isDelegationResult(member) && member.status !== 'cancelled') return recovery
  const fields = { ...fanoutDelegationDeclineFields(member, previous), ...recovery }
  if (member.status !== 'completed') return fields
  const prior = sameFanoutSettlement(member, previous) ? previous : undefined
  const outcomeKind = member.outcomeKind ?? prior?.outcomeKind
  if (!outcomeKind) return fields
  const preview = member.conclusionPreview ?? prior?.conclusionPreview
  const reason = member.outcomeReason ?? prior?.outcomeReason
  return {
    ...fields,
    outcomeKind,
    ...(outcomeKind === 'blocked' && prior?.outcomeCode ? { outcomeCode: prior.outcomeCode } : {}),
    ...(outcomeKind === 'done' && preview ? { conclusionPreview: preview } : {}),
    ...(outcomeKind !== 'done' && reason ? { outcomeReason: reason } : {}),
  }
}

export const incrementalTriageSchema = z
  .strictObject({
    phase: z.enum(['analyzing', 'waiting', 'escalated']),
    arrivedCount: z.number().int().min(1).max(16),
    totalCount: z.number().int().min(2).max(16),
    summary: z.string().max(160).optional(),
  })
  .refine((v) => v.arrivedCount <= v.totalCount)
export type IncrementalTriage = z.infer<typeof incrementalTriageSchema>
// Host facts only. Each array is a subset of the same bounded fan-out.
export interface DelegationBatchProgress {
  readonly totalCount: number
  readonly deliveredNow: readonly string[]
  readonly alreadyDeliveredCount: number
  readonly stillRunning: readonly { taskId: string; roleSlug: string }[]
  readonly pendingCount: number
  readonly cancelledCount: number
}

export const fanoutBatchProjectionSchema = z
  .strictObject({
    batchId: z.string().uuid(),
    parentRunId: z.string().uuid(),
    rootUserMessageId: z.string().uuid(),
    acceptedCount: z.number().int().min(0).max(MAX_READ_ONLY_DELEGATIONS_PER_TURN).optional(),
    deliveryUncertain: z.boolean().optional(),
    incrementalTriage: incrementalTriageSchema.optional(),
    members: z.array(fanoutMemberProjectionSchema).min(1).max(MAX_READ_ONLY_DELEGATIONS_PER_TURN),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>()
    for (let i = 0; i < value.members.length; i += 1) {
      const member = value.members[i]!
      if (seen.has(member.delegationId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['members', i, 'delegationId'],
          message: 'Fan-out batch projection must not contain duplicate delegationId values.',
        })
      }
      seen.add(member.delegationId)
    }
    if (value.acceptedCount !== undefined && value.acceptedCount > value.members.length)
      ctx.addIssue({
        code: 'custom',
        path: ['acceptedCount'],
        message: 'Accepted deliveries cannot exceed batch size.',
      })
    if (utf8ByteLength(JSON.stringify(value)) > MAX_FANOUT_BATCH_PROJECTION_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `Fan-out batch projection must not exceed ${MAX_FANOUT_BATCH_PROJECTION_BYTES} UTF-8 bytes.`,
      })
    }
  })
export type FanoutBatchProjection = z.infer<typeof fanoutBatchProjectionSchema>

export function buildBoundedFanoutBatchProjection(input: {
  readonly acceptedCount?: number | undefined
  readonly deliveryUncertain?: boolean | undefined
  readonly incrementalTriage?: IncrementalTriage | undefined
  readonly batchId: string
  readonly parentRunId: string
  readonly rootUserMessageId: string
  readonly members: readonly (Omit<FanoutMemberProjection, 'goal'> & {
    readonly goal?: string | null | undefined
  })[]
}): FanoutBatchProjection | undefined {
  if (input.members.length === 0) return undefined
  const boundedMembers: FanoutMemberProjection[] = input.members
    .slice(0, MAX_READ_ONLY_DELEGATIONS_PER_TURN)
    .toSorted((a, b) => a.ordinal - b.ordinal || a.delegationId.localeCompare(b.delegationId))
    .map((member) => {
      const trimmedGoal = member.goal?.trim()
      const boundedGoal = trimmedGoal
        ? truncateStringToJsonBytes(
            sliceUtf16(trimmedGoal, MAX_FANOUT_MEMBER_GOAL_CHARS),
            MAX_FANOUT_MEMBER_GOAL_JSON_BYTES,
            '…',
          )
        : undefined
      const item: FanoutMemberProjection = {
        delegationId: member.delegationId,
        ordinal: member.ordinal,
        roleSlug: member.roleSlug,
        agentId: member.agentId,
        status: member.status,
        canSkip: member.canSkip,
      }
      if (member.resumeFailedAt !== undefined) item.resumeFailedAt = member.resumeFailedAt
      if (member.resumeFailedAt) {
        if (member.resumeFailureCode) item.resumeFailureCode = member.resumeFailureCode
        if (member.resumeFailureReason)
          item.resumeFailureReason = sliceUtf16(
            member.resumeFailureReason,
            MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS,
          )
        if (member.retryBlockedByBatch) item.retryBlockedByBatch = true
      }
      if (member.waitingForWriteLease) item.waitingForWriteLease = true
      if (member.roleId) item.roleId = member.roleId
      if (boundedGoal) item.goal = boundedGoal
      if (member.specialistRunId) item.specialistRunId = member.specialistRunId
      if (member.clarificationStatus) item.clarificationStatus = member.clarificationStatus
      if (member.outcomeKind) item.outcomeKind = member.outcomeKind
      const reason = delegationOutcomeReason(
        member.status,
        member.outcomeKind,
        member.outcomeReason,
      )
      if (reason) item.outcomeReason = reason
      if (
        member.status === 'completed' &&
        member.outcomeKind === 'done' &&
        member.conclusionPreview
      ) {
        const preview = boundedOutcomeText(member.conclusionPreview)
        if (preview) item.conclusionPreview = preview
      }
      if (member.skipped) item.skipped = true
      if (member.terminationReason) item.terminationReason = member.terminationReason
      if (member.cancelledBy === 'lead') {
        item.cancelledBy = 'lead'
        if (member.cancelReason)
          item.cancelReason = truncateStringToJsonBytes(member.cancelReason, 80, '…')
      }
      return item
    })
  const candidate: FanoutBatchProjection = {
    batchId: input.batchId,
    parentRunId: input.parentRunId,
    rootUserMessageId: input.rootUserMessageId,
    members: boundedMembers,
    ...(input.acceptedCount !== undefined ? { acceptedCount: input.acceptedCount } : {}),
    ...(input.deliveryUncertain !== undefined
      ? { deliveryUncertain: input.deliveryUncertain }
      : {}),
    ...(input.incrementalTriage ? { incrementalTriage: input.incrementalTriage } : {}),
  }
  const excess = () => utf8ByteLength(JSON.stringify(candidate)) - MAX_FANOUT_BATCH_PROJECTION_BYTES
  if (excess() > 0) {
    for (const member of boundedMembers) {
      delete member.conclusionPreview
      delete member.outcomeReason
      delete member.resumeFailureReason
    }
    if (excess() > 0) {
      for (const member of boundedMembers) delete member.cancelReason
    }
    const over = excess()
    if (over > 0) {
      // Share the remaining JSON bytes equally. Reserve a code point and ellipsis for each goal.
      const goals = boundedMembers.flatMap((member) => (member.goal ? [member.goal] : []))
      const bytes = goals.reduce((sum, goal) => sum + utf8ByteLength(JSON.stringify(goal)), 0)
      const cap = Math.max(9, Math.floor((bytes - over) / Math.max(1, goals.length)))
      for (const member of boundedMembers) {
        if (member.goal) member.goal = truncateStringToJsonBytes(member.goal, cap, '…')
      }
      if (excess() > 0) delete candidate.incrementalTriage
      if (excess() > 0)
        for (const member of boundedMembers)
          if (member.retryBlockedByBatch) delete member.resumeFailureCode
      if (excess() > 0) for (const member of boundedMembers) delete member.resumeFailureCode
      if (excess() > 0) for (const member of boundedMembers) delete member.roleId
    }
  }
  return fanoutBatchProjectionSchema.parse(candidate)
}

type AdvisorOverrides = Partial<
  Pick<
    DefaultRole,
    | 'displayName'
    | 'specialty'
    | 'model'
    | 'effort'
    | 'speed'
    | 'instructions'
    | 'pinnedSkills'
    | 'position'
  >
>

export function defaultBuiltInAdvisorRole(
  agentId: RoleAgentId,
  overrides: AdvisorOverrides = {},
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
    ...(overrides.pinnedSkills
      ? { pinnedSkills: normalizePinnedSkills(overrides.pinnedSkills) }
      : {}),
    position: overrides.position ?? 0,
  }
}

export function defaultBuiltInSessionAdvisorRole(
  agentId: RoleAgentId,
  overrides: AdvisorOverrides & Partial<Pick<SessionRole, 'definitionRevision'>> = {},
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
export const MAX_DELEGATION_BRIEF_BYTES = 16 * 1024
export const MAX_DELEGATION_BRIEF_JSON_BYTES = 24 * 1024
export const MAX_DELEGATION_DECLINE_REASON_CHARS = 160
export const MAX_DELEGATION_CONTEXT_REFS = 8
export const MAX_DELEGATION_SUGGESTED_PATHS = 8
export const MAX_DELEGATION_REF_CHARS = 240

function hasUnsupportedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function sliceCodePoints(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return Array.from(value).slice(0, maxChars).join('')
}

// Existing .max() fields count UTF-16 units, including in mixed ASCII/emoji text.
function sliceUtf16(value: string, maxChars: number): string {
  return value.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, '')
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
    | 'approvalPrompt'
    | 'specialistRunId'
    | 'resumeLeadRunId'
    | 'declineCode'
    | 'declineReason'
    | 'resumeFailureCode'
    | 'resumeFailureReason'
    | 'resumeFailedAt'
    | 'outcomeKind'
    | 'outcomeReason'
    | 'repoModifiedPaths'
    | 'repoModifiedCount'
    | 'contextMode'
    | 'resumeFromDelegationId'
    | 'fanoutBatchId'
    | 'clarification'
    | 'hasBrief'
  > & {
    readonly fanoutBatchId?: string | null | undefined
    readonly hasBrief?: boolean | null | undefined
    readonly contextMode?: ContextMode | null | undefined
    readonly resumeFromDelegationId?: string | null | undefined
    readonly outcomeKind?: DelegationOutcomeKind | 'verified' | null | undefined
    readonly outcomeReason?: string | null | undefined
    readonly approvalPrompt?: RoleDelegationApprovalPrompt | undefined
    readonly specialistRunId?: string | null | undefined
    readonly resumeLeadRunId?: string | null | undefined
    readonly declineCode?: RoleDelegationDeclineCode | null | undefined
    readonly declineReason?: string | null | undefined
    readonly resumeFailureCode?: DelegationResumeFailureCode | null | undefined
    readonly resumeFailureReason?: string | null | undefined
    readonly resumeFailedAt?: string | null | undefined
    readonly repoModifiedPaths?: readonly string[] | null | undefined
    readonly repoModifiedCount?: number | null | undefined
    readonly clarification?: DelegationClarification | null | undefined
  },
): RoleDelegationSummary {
  const baseGoal = sliceUtf16(input.goal.trim() || 'Delegated task', MAX_DELEGATION_GOAL_CHARS)
  const baseDone = sliceUtf16(
    input.doneCriteria.trim() || 'Return concise verified summary.',
    MAX_DELEGATION_DONE_CRITERIA_CHARS,
  )
  const baseDecline = input.declineReason
    ? sliceUtf16(input.declineReason, MAX_DELEGATION_DECLINE_REASON_CHARS)
    : undefined
  const decodedResumeFailure = decodeDelegationResumeFailure(input.resumeFailureReason)
  const baseResumeFailureCode = input.resumeFailureCode ?? decodedResumeFailure.code
  const baseResumeFailure = decodedResumeFailure.detail
    ? sliceUtf16(decodedResumeFailure.detail, MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS) ||
      undefined
    : undefined
  const normalizedModifiedPaths: string[] = []
  if (input.repoModifiedPaths && input.repoModifiedPaths.length > 0) {
    let pathsBytes = 2 // "[]"
    for (const rawPath of input.repoModifiedPaths) {
      if (normalizedModifiedPaths.length >= MAX_DELEGATION_REPO_MODIFIED_PATHS) break
      if (rawPath.length === 0) continue
      const bounded = sliceUtf16(rawPath, MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS)
      const nextBytes =
        pathsBytes +
        (normalizedModifiedPaths.length > 0 ? 1 : 0) +
        utf8ByteLength(JSON.stringify(bounded))
      if (nextBytes > MAX_DELEGATION_REPO_MODIFIED_PATHS_JSON_BYTES) break
      normalizedModifiedPaths.push(bounded)
      pathsBytes = nextBytes
    }
  }
  const effectiveRepoModifiedCount =
    typeof input.repoModifiedCount === 'number' && input.repoModifiedCount > 0
      ? Math.max(input.repoModifiedCount, normalizedModifiedPaths.length)
      : normalizedModifiedPaths.length > 0
        ? normalizedModifiedPaths.length
        : undefined
  const trimmedClarificationAnswer = input.clarification?.answer?.trim()
  const baseClarification: DelegationClarification | undefined = input.clarification
    ? {
        status: input.clarification.status,
        question:
          sliceUtf16(
            sliceCodePoints(input.clarification.question.trim() || 'Clarification needed', 280),
            400,
          ) || 'Clarification needed',
        ...(input.clarification.status !== 'answered' && input.clarification.options?.length
          ? {
              options: input.clarification.options.slice(0, 4).map((opt) => {
                const label = sliceUtf16(opt.label.trim() || 'Option', 120)
                return opt.recommended ? { label, recommended: true } : { label }
              }),
            }
          : {}),
        ...(trimmedClarificationAnswer
          ? {
              answer:
                sliceUtf16(sliceCodePoints(trimmedClarificationAnswer, 280), 600) || undefined,
            }
          : {}),
        ...(input.clarification.resolvedBy ? { resolvedBy: input.clarification.resolvedBy } : {}),
      }
    : undefined

  const normalizedOutcomeKind = normalizeDelegationOutcomeKind(input.outcomeKind)
  const outcomeReason = delegationOutcomeReason(
    input.status,
    normalizedOutcomeKind,
    input.outcomeReason,
  )
  const summary: RoleDelegationSummary = {
    id: input.id,
    sessionId: input.sessionId,
    rootUserMessageId: input.rootUserMessageId,
    parentRunId: input.parentRunId,
    ...(input.fanoutBatchId ? { fanoutBatchId: input.fanoutBatchId } : {}),
    turnSequenceOrdinal: input.turnSequenceOrdinal,
    targetRoleId: input.targetRoleId,
    targetRoleSlug: input.targetRoleSlug,
    targetRoleDisplayName: sliceUtf16(input.targetRoleDisplayName, MAX_ROLE_DISPLAY_NAME_CHARS),
    targetRoleRevision: input.targetRoleRevision,
    targetAgentId: input.targetAgentId,
    capability: input.capability,
    turnWriteAccess: input.turnWriteAccess,
    ...(input.contextMode ? { contextMode: input.contextMode } : {}),
    ...(input.resumeFromDelegationId
      ? { resumeFromDelegationId: input.resumeFromDelegationId }
      : {}),
    status: input.status,
    ...(normalizedOutcomeKind ? { outcomeKind: normalizedOutcomeKind } : {}),
    ...(outcomeReason ? { outcomeReason } : {}),
    ...(normalizedOutcomeKind === 'blocked' &&
    input.status === 'completed' &&
    input.capability === 'write' &&
    input.turnWriteAccess === 'write' &&
    input.outcomeCode
      ? { outcomeCode: input.outcomeCode }
      : {}),
    ...(input.approvalPrompt ? { approvalPrompt: input.approvalPrompt } : {}),
    ...(input.waitingForWriteLease &&
    (input.status === 'queued_on_turn' || input.status === 'approved')
      ? { waitingForWriteLease: true }
      : {}),
    goal: baseGoal,
    doneCriteria: baseDone,
    ...(input.hasBrief ? { hasBrief: true } : {}),
    ...(input.specialistRunId ? { specialistRunId: input.specialistRunId } : {}),
    ...(input.resumeLeadRunId ? { resumeLeadRunId: input.resumeLeadRunId } : {}),
    ...(input.declineCode ? { declineCode: input.declineCode } : {}),
    ...(input.declineCode === 'lead_cancelled'
      ? {
          cancelledBy: 'lead' as const,
          ...(baseDecline ? { cancelReason: sliceUtf16(baseDecline, 120) } : {}),
        }
      : baseDecline
        ? { declineReason: baseDecline }
        : {}),
    ...(baseResumeFailureCode ? { resumeFailureCode: baseResumeFailureCode } : {}),
    ...(baseResumeFailure ? { resumeFailureReason: baseResumeFailure } : {}),
    ...(input.resumeFailedAt ? { resumeFailedAt: input.resumeFailedAt } : {}),
    ...(normalizedModifiedPaths.length > 0 ? { repoModifiedPaths: normalizedModifiedPaths } : {}),
    ...(effectiveRepoModifiedCount ? { repoModifiedCount: effectiveRepoModifiedCount } : {}),
    ...(baseClarification ? { clarification: baseClarification } : {}),
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  }

  const recomputeExcess = () =>
    utf8ByteLength(JSON.stringify(summary)) - MAX_DELEGATION_SUMMARY_BYTES
  let excess = recomputeExcess()
  if (excess <= 0) return summary

  const shrink = (value: string, minBytes: number): string => {
    const cur = utf8ByteLength(JSON.stringify(value))
    const cut = Math.min(Math.max(0, cur - minBytes), excess)
    return cut > 0 ? truncateStringToJsonBytes(value, cur - cut, '…') : value
  }
  const compactClarification = (minAnswerBytes: number, minQuestionBytes: number): void => {
    if (excess <= 0 || !summary.clarification) return
    if (summary.clarification.answer) {
      summary.clarification = {
        ...summary.clarification,
        answer: shrink(summary.clarification.answer, minAnswerBytes),
      }
      excess = recomputeExcess()
      if (excess <= 0) return
    }
    summary.clarification = {
      ...summary.clarification,
      question: shrink(summary.clarification.question, minQuestionBytes),
    }
    excess = recomputeExcess()
  }

  if (summary.outcomeReason) {
    const available = utf8ByteLength(JSON.stringify(summary.outcomeReason)) - excess
    if (available >= 9)
      summary.outcomeReason = truncateStringToJsonBytes(summary.outcomeReason, available, '…')
    else delete summary.outcomeReason
    if ((excess = recomputeExcess()) <= 0) return summary
  }
  if (summary.cancelReason) {
    delete summary.cancelReason
    if ((excess = recomputeExcess()) <= 0) return summary
  }
  if (summary.repoModifiedPaths?.length) {
    while (excess > 0 && summary.repoModifiedPaths.length > 1) {
      summary.repoModifiedPaths = summary.repoModifiedPaths.slice(0, -1)
      excess = recomputeExcess()
    }
    if (excess > 0) {
      delete summary.repoModifiedPaths
      excess = recomputeExcess()
    }
    if (excess <= 0) return summary
  }

  summary.doneCriteria = shrink(summary.doneCriteria, 32)
  if ((excess = recomputeExcess()) <= 0) return summary
  if (summary.declineReason) {
    summary.declineReason = shrink(summary.declineReason, 32)
    if ((excess = recomputeExcess()) <= 0) return summary
  }
  if (summary.resumeFailureReason) {
    summary.resumeFailureReason = shrink(summary.resumeFailureReason, 32)
    if ((excess = recomputeExcess()) <= 0) return summary
  }
  // Keep a readable goal preview before compacting clarification Q&A.
  summary.goal = shrink(summary.goal, 180)
  if ((excess = recomputeExcess()) <= 0) return summary

  if (summary.clarification) {
    const qBytes = utf8ByteLength(JSON.stringify(summary.clarification.question))
    const aBytes = summary.clarification.answer
      ? utf8ByteLength(JSON.stringify(summary.clarification.answer))
      : 0
    const qSpare = Math.max(0, qBytes - 120)
    const aSpare = summary.clarification.answer ? Math.max(0, aBytes - 160) : 0
    const totalSpare = qSpare + aSpare
    if (totalSpare > 0) {
      const share = Math.min(excess, totalSpare)
      const aCut = aSpare > 0 ? Math.min(aSpare, Math.round((share * aSpare) / totalSpare)) : 0
      const qCut = Math.min(qSpare, share - aCut)
      const finalACut = aCut + (aSpare > aCut ? Math.min(aSpare - aCut, share - aCut - qCut) : 0)
      summary.clarification = {
        ...summary.clarification,
        ...(qCut > 0
          ? {
              question: truncateStringToJsonBytes(
                summary.clarification.question,
                qBytes - qCut,
                '…',
              ),
            }
          : {}),
        ...(finalACut > 0 && summary.clarification.answer
          ? {
              answer: truncateStringToJsonBytes(
                summary.clarification.answer,
                aBytes - finalACut,
                '…',
              ),
            }
          : {}),
      }
      if ((excess = recomputeExcess()) <= 0) return summary
    }
  }

  summary.goal = shrink(summary.goal, 24)
  if ((excess = recomputeExcess()) <= 0) return summary
  if (summary.declineReason) {
    delete summary.declineReason
    if ((excess = recomputeExcess()) <= 0) return summary
  }
  if (summary.resumeFailureReason) {
    delete summary.resumeFailureReason
    if ((excess = recomputeExcess()) <= 0) return summary
  }
  compactClarification(48, 64)
  if (excess <= 0) return summary

  if (summary.clarification?.options?.length) {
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
    excess = recomputeExcess()
    while (excess > 0 && summary.clarification.options?.length) {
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
      const nextExcess = recomputeExcess()
      if (nextExcess >= excess) {
        const { options: _dropped, ...restClarification } = summary.clarification
        summary.clarification = restClarification
        break
      }
      excess = nextExcess
    }
  }
  if ((excess = recomputeExcess()) > 0) {
    if (summary.clarification?.options) {
      const { options: _dropped, ...restClarification } = summary.clarification
      summary.clarification = restClarification
      excess = recomputeExcess()
    }
    compactClarification(5, 5)
    if (excess > 0) {
      summary.doneCriteria = shrink(summary.doneCriteria, 5)
      excess = recomputeExcess()
    }
    if (excess > 0) {
      summary.goal = shrink(summary.goal, 5)
      excess = recomputeExcess()
    }
    if (excess > 0) {
      summary.targetRoleDisplayName = shrink(summary.targetRoleDisplayName, 5)
    }
  }
  return summary
}

export const delegationDeliveryModeSchema = z.enum(['on_result', 'with_batch'])
export type DelegationDeliveryMode = z.infer<typeof delegationDeliveryModeSchema>

export const delegateRoleInputShape = {
  deliveryMode: delegationDeliveryModeSchema.default('with_batch'),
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
  brief: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) => !hasUnsupportedMultilineControlChars(value),
      'Delegation brief cannot contain unsupported control characters.',
    )
    .refine(
      (value) => utf8ByteLength(value) <= MAX_DELEGATION_BRIEF_BYTES,
      `Delegation brief must not exceed ${MAX_DELEGATION_BRIEF_BYTES} UTF-8 bytes.`,
    )
    .refine(
      (value) => utf8ByteLength(JSON.stringify(value)) <= MAX_DELEGATION_BRIEF_JSON_BYTES,
      `Delegation brief exceeds the ${MAX_DELEGATION_BRIEF_JSON_BYTES}-byte JSON UTF-8 budget.`,
    )
    .optional(),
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
  resumeDelegationId: z.string().uuid().optional(),
} as const

export const delegateRoleInputSchema = z.strictObject(delegateRoleInputShape)
export type DelegateRoleInput = z.input<typeof delegateRoleInputSchema>

export const delegateRoleErrorCodeSchema = z.enum([
  'invalid_arguments',
  'unauthorized_caller',
  'role_not_found',
  'role_retired',
  'write_role_forbidden_in_plan',
  'delegation_already_queued',
  'delegation_resume_busy',
  'turn_already_settled',
  'turn_superseded',
  'role_cli_unavailable',
  'role_declined_on_message',
  'duplicate_brief_conflict',
])
export type DelegateRoleErrorCode = z.infer<typeof delegateRoleErrorCodeSchema>

export const delegateRoleResultSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    delegationId: z.string().uuid(),
    targetRoleSlug: roleSlugSchema,
    status: z.literal('queued_on_turn'),
    idempotentReplay: z.boolean(),
    droppedPaths: z
      .array(z.string().min(1).max(MAX_DELEGATION_REF_CHARS))
      .max(MAX_DELEGATION_SUGGESTED_PATHS)
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: delegateRoleErrorCodeSchema,
    declineCode: roleDelegationDeclineCodeSchema.optional(),
    resumeFailure: resumeFailureSchema.optional(),
    message: z.string().min(1).max(320),
    nextStep: z.string().min(1).max(240),
  }),
])
export type DelegateRoleResult = z.infer<typeof delegateRoleResultSchema>

export const roleDelegationDecisionSchema = z.enum([
  ...delegationApprovalDecisionSchema.options,
  'cancel_waiting_write',
  'skip_queued',
  'answer_clarification',
  'retry_resume',
])
export type RoleDelegationDecision = z.infer<typeof roleDelegationDecisionSchema>

const delegationResponseTarget = {
  sessionId: z.string().uuid(),
  delegationId: z.string().uuid(),
}
export const roleDelegationRespondInputSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    ...delegationResponseTarget,
    decision: delegationApprovalDecisionSchema,
    expectedPromptId: promptIdSchema,
  }),
  z.strictObject({ ...delegationResponseTarget, decision: z.literal('cancel_waiting_write') }),
  z.strictObject({ ...delegationResponseTarget, decision: z.literal('skip_queued') }),
  z.strictObject({ ...delegationResponseTarget, decision: z.literal('retry_resume') }),
  z.strictObject({
    ...delegationResponseTarget,
    decision: z.literal('answer_clarification'),
    // The original ordinal survives clipping, retries and restart.
    answer: z.union([
      z.string().trim().min(1).max(600),
      z.strictObject({ optionIndex: z.number().int().min(0).max(3) }),
    ]),
  }),
])
export type RoleDelegationRespondInput = z.infer<typeof roleDelegationRespondInputSchema>
export type SessionRoleDelegationRespondInput = RoleDelegationRespondInput extends infer Variant
  ? Variant extends RoleDelegationRespondInput
    ? Omit<Variant, 'sessionId'>
    : never
  : never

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

export interface ExpectedBackgroundHandoff {
  readonly runId: string
  readonly executorId: string
  readonly nativeSessionId: string
  readonly bindingGeneration: number
}

export type FanoutParticipant = {
  readonly fanoutBatchId?: string | null | undefined
  readonly actor: 'specialist' | 'clarification' | 'exclusive'
}

export function fanoutParticipant(run: {
  readonly roleId?: string | null | undefined
  readonly delegationId?: string | null | undefined
  readonly fanoutBatchId?: string | null | undefined
  readonly rolePersistence?: string | null | undefined
  readonly turnWriteAccess?: string | null | undefined
}): FanoutParticipant {
  const { fanoutBatchId } = run
  if (
    !fanoutBatchId ||
    run.turnWriteAccess !== 'read_only' ||
    run.rolePersistence !== 'ephemeral_cold'
  )
    return { actor: 'exclusive' }
  if ((run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID) return { fanoutBatchId, actor: 'specialist' }
  return run.delegationId ? { fanoutBatchId, actor: 'clarification' } : { actor: 'exclusive' }
}

/** Six independent readers and one cold clarification may share a batch. */
export function canJoinFanout(
  active: readonly FanoutParticipant[],
  next: FanoutParticipant,
): boolean {
  if (!active.length) return true
  if (!next.fanoutBatchId || next.actor === 'exclusive') return false
  let readers = next.actor === 'specialist' ? 1 : 0
  let leads = next.actor === 'clarification' ? 1 : 0
  for (const entry of active) {
    if (entry.fanoutBatchId !== next.fanoutBatchId || entry.actor === 'exclusive') return false
    if (entry.actor === 'specialist') readers++
    else leads++
  }
  return readers <= MAX_DELEGATED_READ_ONLY_CONCURRENCY && leads <= 1
}

export function isConcurrentReadDelegation(row: {
  readonly capability: string
  readonly turnWriteAccess: string
  readonly rolePersistence: string
}): boolean {
  return (
    row.capability === 'read_only' &&
    row.turnWriteAccess === 'read_only' &&
    row.rolePersistence === 'ephemeral_cold'
  )
}
