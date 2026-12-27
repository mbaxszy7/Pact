import { z } from 'zod'

import { PACT_SKILLS, pactSkillSchema, type PactSkill } from './collaboration.js'
import { isReservedRoleSlug, MAX_PARALLEL_READ_ONLY_FANOUT, ROLE_SLUG_PATTERN } from './roles.js'
import {
  nameSchema,
  universalSkillNameSchema,
  universalSkillScopeSchema,
  universalSkillRefSchema,
} from './skill-refs.js'

export {
  MAX_PINNED_SKILLS_PER_ROLE,
  universalSkillNameSchema,
  universalSkillScopeSchema,
  universalSkillRefSchema,
  type UniversalSkillRef,
  type UniversalSkillScope,
} from './skill-refs.js'

export const PACT_COMPOSER_SKILLS = [...PACT_SKILLS, 'btw'] as const
export type PactComposerSkill = (typeof PACT_COMPOSER_SKILLS)[number]
export const pactComposerSkillSchema = z.enum(PACT_COMPOSER_SKILLS)

export const SKILL_CATALOG_ITEMS = 4_096
export const SKILL_CATALOG_BYTES = 1_024 * 1_024
export const SKILL_PAGE_ITEMS = 50
export const SKILL_PAGE_BYTES = 64 * 1_024
export const SKILL_INVOCATION_BYTES = 64 * 1_024
export const SKILL_ITEM_BYTES = 8 * 1_024

const agentSchema = z.enum(['claude', 'codex', 'agy'])
const fits = (value: unknown, bytes: number): boolean =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength <= bytes

/** A disposable native projection; paths and configuration remain in Utility. */
export const nativeSkillSchema = z
  .strictObject({
    id: z.string().regex(/^[a-f0-9]{64}$/u),
    agentId: agentSchema,
    name: nameSchema,
    description: z.string().max(4_096),
    argumentHint: z.string().max(1_024),
    source: z.enum(['system', 'user', 'project', 'plugin', 'native']),
  })
  .refine((value) => fits(value, SKILL_ITEM_BYTES), 'Skill metadata exceeds its byte limit.')
export type NativeSkill = z.infer<typeof nativeSkillSchema>

export const skillSelectionSchema = z.strictObject({
  id: nativeSkillSchema.shape.id,
  agentId: agentSchema,
  name: nameSchema,
  start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  end: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
})
export type SkillSelection = z.infer<typeof skillSelectionSchema>

export const skillSelectionsSchema = z
  .array(skillSelectionSchema)
  .max(SKILL_CATALOG_ITEMS)
  .refine(
    (value) => fits(value, SKILL_INVOCATION_BYTES),
    'Selected Skills exceed their byte limit.',
  )

export const skillCatalogReadSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    agentId: agentSchema,
    query: z.string().max(512).default(''),
    names: z.array(nameSchema).max(SKILL_CATALOG_ITEMS).optional(),
    generation: z.string().uuid().optional(),
    offset: z.number().int().min(0).max(SKILL_CATALOG_ITEMS).default(0),
    refresh: z.boolean().default(false),
  })
  .refine((value) => fits(value, SKILL_PAGE_BYTES), 'Skill catalog request exceeds its byte limit.')
export type SkillCatalogRead = z.infer<typeof skillCatalogReadSchema>

export const skillCatalogPageSchema = z
  .strictObject({
    agentId: agentSchema,
    generation: z.string().uuid(),
    checkedAt: z.string(),
    skills: z.array(nativeSkillSchema).max(SKILL_PAGE_ITEMS),
    total: z.number().int().min(0).max(SKILL_CATALOG_ITEMS),
    nextOffset: z.number().int().min(0).max(SKILL_CATALOG_ITEMS).nullable(),
  })
  .refine((value) => fits(value, SKILL_PAGE_BYTES), 'Skill page exceeds its byte limit.')
export type SkillCatalogPage = z.infer<typeof skillCatalogPageSchema>

export const skillDocumentReadSchema = z.strictObject({
  sessionId: z.string().uuid(),
  agentId: agentSchema,
  skillId: nativeSkillSchema.shape.id,
  requestId: z.string().uuid(),
})
export type SkillDocumentRead = z.infer<typeof skillDocumentReadSchema>
export const skillDocumentSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('available'),
      agentId: agentSchema,
      skillId: nativeSkillSchema.shape.id,
      name: nameSchema,
      content: z.string().max(1_024 * 1_024),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/u),
      updatedAt: z.string().datetime(),
    }),
    z.strictObject({
      status: z.literal('unavailable'),
      agentId: agentSchema,
      skillId: nativeSkillSchema.shape.id,
      name: nameSchema,
      reason: z.literal('native_document_not_exposed'),
      description: z.string().max(4_096),
      argumentHint: z.string().max(1_024),
    }),
  ])
  .refine((value) => fits(value, 1_024 * 1_024 - 2_048), 'Skill document exceeds its byte limit.')
export type SkillDocument = z.infer<typeof skillDocumentSchema>

export const composerEditingStateSchema = z.strictObject({
  ownerId: z.string().uuid(),
  focused: z.boolean(),
  editable: z.boolean(),
  composing: z.boolean(),
  canUndo: z.boolean(),
  canRedo: z.boolean(),
})
export type ComposerEditingState = z.infer<typeof composerEditingStateSchema>
export const composerEditCommandSchema = z.strictObject({
  ownerId: z.string().uuid(),
  requestId: z.string().uuid(),
  action: z.enum(['undo', 'redo']),
  expiresAt: z.number().int().positive(),
})
export type ComposerEditCommand = z.infer<typeof composerEditCommandSchema>
export const composerEditReceiptSchema = z.strictObject({
  ownerId: z.string().uuid(),
  requestId: z.string().uuid(),
  disposition: z.enum(['handled', 'native_target', 'blocked']),
})
export type ComposerEditReceipt = z.infer<typeof composerEditReceiptSchema>

/** Utility-created admission evidence. Never accepted from Renderer or exposed as a page. */
export const skillBindingSchema = nativeSkillSchema.safeExtend({
  path: z.string().max(4_096).optional(),
})
export const nativeCodexSkillListSchema = z.object({
  data: z
    .array(
      z.object({
        cwd: z.string().max(4_096),
        skills: z
          .array(
            z
              .object({
                name: nameSchema,
                description: z.string().max(4_096),
                path: z.string().min(1).max(4_096),
                scope: z.string().max(128),
                enabled: z.boolean(),
                pluginId: z.string().max(512).nullable().optional(),
              })
              .passthrough(),
          )
          .max(SKILL_CATALOG_ITEMS),
        errors: z.array(z.unknown()).max(SKILL_CATALOG_ITEMS),
      }),
    )
    .max(1),
})

export type SkillBinding = z.infer<typeof skillBindingSchema>
export const frozenSkillInvocationSchema = z
  .strictObject({
    version: z.literal('pact-skills-v1'),
    arguments: z.string(),
    selections: skillSelectionsSchema,
    bindings: z
      .array(skillBindingSchema)
      .max(SKILL_CATALOG_ITEMS * 2)
      .refine(
        (value) => fits(value, SKILL_INVOCATION_BYTES),
        'Skill bindings exceed their byte limit.',
      ),
  })
  .refine(
    ({ arguments: _arguments, ...metadata }) => fits(metadata, SKILL_INVOCATION_BYTES),
    'Skill invocation metadata exceeds its total byte limit.',
  )
export interface FrozenSkillInvocation {
  version: 'pact-skills-v1'
  arguments: string
  selections: SkillSelection[]
  bindings: SkillBinding[]
}

type AgentRoute = { type: 'agent'; agentId: 'claude' | 'codex' | 'agy' } | { type: 'all' }
export interface ComposerCommandPrefix {
  pact?: PactSkill
  btw?: { start: number; end: number }
  route?: AgentRoute
  roleSlug?: string
  /** Up to 3 distinct leading `@<role_slug>` targets for direct read-only parallel fan-out. */
  roleSlugs?: string[]
  skills: Array<{ name: string; start: number; end: number }>
  argumentsStart: number
  error?: string
}

/** Only the leading command area is syntax. History and quoted context never enter this parser. */
export const RETIRED_ALL_MENTION_ERROR =
  '@all has been retired. Send directly to the Lead Agent or mention a configured @role.'

export const RETIRED_AGENT_MENTION_ERROR =
  '@claude, @codex, and @agy have been retired. Mention a configured @role (for example @advisor) or send directly to the Lead Agent.'

export function parseComposerCommandPrefix(
  content: string,
  selections: readonly Pick<SkillSelection, 'name' | 'start' | 'end'>[] = [],
): ComposerCommandPrefix {
  const result: ComposerCommandPrefix = { skills: [], argumentsStart: 0 }
  if (selections.length > SKILL_CATALOG_ITEMS || !fits(selections, SKILL_INVOCATION_BYTES))
    return { ...result, error: 'Too many skills selected at once (over capacity).' }
  const atoms = new Map<number, Pick<SkillSelection, 'name' | 'start' | 'end'>>()
  let previousEnd = 0
  for (const entry of selections.toSorted((a, b) => a.start - b.start)) {
    if (
      !Number.isInteger(entry.start) ||
      !Number.isInteger(entry.end) ||
      entry.start < previousEnd ||
      entry.end <= entry.start ||
      entry.end > content.length ||
      !nameSchema.safeParse(entry.name).success ||
      content.slice(entry.start, entry.end) !== `/${entry.name}`
    )
      return { ...result, error: 'The selected skill command changed. Select it again.' }
    atoms.set(entry.start, entry)
    previousEnd = entry.end
  }
  let offset = 0
  while (offset < content.length) {
    const whitespace = /^\s*/u.exec(content.slice(offset))![0].length
    offset += whitespace
    const atom = atoms.get(offset)
    if (atom) {
      if (result.skills.length >= SKILL_CATALOG_ITEMS) {
        result.error = 'Too many skills selected at once (over capacity).'
        break
      }
      result.skills.push({ name: atom.name, start: atom.start, end: atom.end })
      offset = atom.end
      // An opaque chip ends at its stored range. Adjacent ordinary text is task content,
      // even when it starts with a character that could otherwise be command syntax.
      if (offset < content.length && !/\s/u.test(content[offset]!) && !atoms.has(offset)) break
      continue
    }
    const unsupportedGemini = /^@gemini(?=\s|$)/iu.exec(content.slice(offset))
    if (unsupportedGemini) {
      result.error = RETIRED_AGENT_MENTION_ERROR
      break
    }
    const token = /^(?:@([a-z0-9][a-z0-9-]{0,31})|\/([\p{L}\p{N}_.:-]+))(?=\s|$)/iu.exec(
      content.slice(offset),
    )
    if (!token) break
    const pact = pactSkillSchema.safeParse(token[2])
    if (token[1]) {
      const target = token[1].toLowerCase()
      if (target === 'all') {
        result.error = RETIRED_ALL_MENTION_ERROR
        break
      }
      if (target === 'claude' || target === 'codex' || target === 'agy') {
        result.error = RETIRED_AGENT_MENTION_ERROR
        break
      }
      if (isReservedRoleSlug(target) || !ROLE_SLUG_PATTERN.test(target)) {
        break
      }
      if (result.route) {
        result.error = 'Choose one target role for this message.'
        break
      }
      if (result.roleSlug) {
        if (result.pact || result.btw) {
          result.error = 'Choose one target role for this message.'
          break
        }
        const existing = result.roleSlugs ?? [result.roleSlug]
        if (existing.includes(target)) {
          result.error = 'Mention each target role only once.'
          break
        }
        if (existing.length >= MAX_PARALLEL_READ_ONLY_FANOUT) {
          result.error = `Mention at most ${MAX_PARALLEL_READ_ONLY_FANOUT} read-only roles in parallel.`
          break
        }
        result.roleSlugs = [...existing, target]
      } else {
        result.roleSlug = target
        result.roleSlugs = [target]
      }
    } else if (token[2]?.toLowerCase() === 'build') {
      result.error =
        '/build has been retired. Send your request directly to the Lead Agent, or use /plan or /review.'
      break
    } else if (token[2] === 'btw') {
      if (result.pact || result.btw) {
        result.error = 'Choose one Pact Skill for this task.'
        break
      }
      result.btw = { start: offset, end: offset + token[0].length }
      offset += token[0].length
      const afterBtw = content.slice(offset)
      if (/^\s*@all(?=\s|$)/iu.test(afterBtw)) {
        result.error = RETIRED_ALL_MENTION_ERROR
      } else if (/^\s*@(?:claude|codex|agy|gemini)(?=\s|$)/iu.test(afterBtw)) {
        result.error = RETIRED_AGENT_MENTION_ERROR
      } else {
        const btwRole = /^\s*@([a-z0-9][a-z0-9-]{0,31})(?=\s|$)/iu.exec(afterBtw)
        if (btwRole?.[1]) {
          const slug = btwRole[1].toLowerCase()
          if (!isReservedRoleSlug(slug) && ROLE_SLUG_PATTERN.test(slug)) {
            if (result.roleSlug) {
              result.error = 'Choose one target role for this message.'
            } else {
              result.roleSlug = slug
            }
          }
        }
      }
      break
    } else if (pact.success) {
      if (result.pact) {
        result.error = 'Choose one Pact Skill for this task.'
        break
      }
      result.pact = pact.data
    } else {
      if (result.skills.length >= SKILL_CATALOG_ITEMS) {
        result.error = 'The Skill command area exceeds its capacity.'
        break
      }
      result.skills.push({ name: token[2]!, start: offset, end: offset + token[0].length })
    }
    offset += token[0].length
  }
  if (
    (result.pact || result.btw || result.skills.length > 0 || selections.length > 0) &&
    result.roleSlugs &&
    result.roleSlugs.length > 1
  )
    result.error = 'Choose one target role for this message.'
  if (result.pact && (result.skills.length || selections.length))
    result.error = 'Use a Pact Skill or native Skills in one request, not both.'
  if (result.pact && result.route?.type === 'all')
    result.error = 'Choose one Agent to start this Pact task.'
  result.argumentsStart = offset
  return result
}

export function skillArguments(
  content: string,
  selections: readonly ComposerSkillSelection[],
): string {
  const prefix = parseComposerCommandPrefix(content, selections)
  if (prefix.error) throw new Error(prefix.error)
  const ranges = selections.filter((entry) => entry.start >= prefix.argumentsStart)
  let result = '',
    offset = prefix.argumentsStart
  for (const entry of ranges.toSorted((a, b) => a.start - b.start)) {
    if (entry.start < offset || content.slice(entry.start, entry.end) !== `/${entry.name}`)
      throw new Error('The selected skill command changed. Select it again.')
    result += content.slice(offset, entry.start)
    offset = entry.end
  }
  return (result + content.slice(offset)).trim()
}

/** Rejects residual Pact/agent directives left after stripping a leading `@Main` target. */
export function validateSideChatMainSyncContent(
  content: string,
  selections: readonly Pick<SkillSelection, 'name' | 'start' | 'end'>[] = [],
): { ok: true } | { ok: false; message: string } {
  const prefix = parseComposerCommandPrefix(content, selections)
  if (prefix.error) return { ok: false, message: prefix.error }
  if (prefix.btw) {
    return {
      ok: false,
      message: '/btw opens a side chat instead of sending a regular message.',
    }
  }
  if (prefix.pact) {
    return {
      ok: false,
      message: 'Pact commands (/plan, /review) can only be used directly in the main chat.',
    }
  }
  if (prefix.route || prefix.roleSlug) {
    return {
      ok: false,
      message:
        'Remove @role or retired agent mentions after @Main before sending to the main chat.',
    }
  }
  return { ok: true }
}

export const UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES = 32 * 1024
export const UNIVERSAL_SKILL_INDEX_MAX_BYTES = 4 * 1024
export const UNIVERSAL_SKILL_INDEX_MAX_ITEMS = 32
export const availablePactSkillsSchema = z
  .string()
  .min(1)
  .max(UNIVERSAL_SKILL_INDEX_MAX_BYTES)
  .refine(
    (text) =>
      new TextEncoder().encode(text).byteLength <= UNIVERSAL_SKILL_INDEX_MAX_BYTES &&
      text.split('\n').length <= UNIVERSAL_SKILL_INDEX_MAX_ITEMS,
  )
export const UNIVERSAL_SKILL_MCP_READ_MAX_BYTES = 32 * 1024
export const UNIVERSAL_SKILL_MCP_TURN_MAX_BYTES = 128 * 1024
export const UNIVERSAL_SKILL_MAX_FILES = 32
export const UNIVERSAL_SKILL_MAX_TOTAL_BYTES = 2 * 1024 * 1024
export const UNIVERSAL_SKILL_MAX_FILE_BYTES = 512 * 1024
export const UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES = 128 * 1024
export const UNIVERSAL_SKILL_MAX_DEPTH = 6
export const UNIVERSAL_SKILL_PROPOSAL_MAX_BYTES = 32 * 1024
export const UNIVERSAL_SKILL_PROPOSAL_MAX_PER_RUN = 3
export const UNIVERSAL_SKILL_PROPOSAL_MAX_PENDING_SESSION = 3
export const UNIVERSAL_SKILL_PROPOSAL_MAX_PENDING_GLOBAL = 16
export const UNIVERSAL_SKILL_PROPOSAL_TTL_MS = 30 * 60 * 1000

const hashSchema = nativeSkillSchema.shape.id
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength
const boundedText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => utf8Bytes(value) <= max)
const fileName = z.string().min(1).max(512)
const skillFiles = z.array(fileName).max(UNIVERSAL_SKILL_MAX_FILES)
export const universalSkillStaticFindingSchema = z.strictObject({
  severity: z.enum(['blocking', 'warning', 'info']),
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(512),
  file: z.string().max(512).optional(),
  line: z.number().int().positive().optional(),
})
export type UniversalSkillStaticFinding = z.infer<typeof universalSkillStaticFindingSchema>
const findings = z.array(universalSkillStaticFindingSchema).max(256)
export const universalSkillSourceSchema = z
  .strictObject({
    kind: z.enum(['local', 'github', 'skills_sh', 'blank', 'agent']),
    repo: z.string().max(2048).optional(),
    commit: z.string().max(128).optional(),
    installedAt: z.string().datetime().optional(),
  })
  .refine((value) => fits(value, 4096))
export type UniversalSkillSource = z.infer<typeof universalSkillSourceSchema>

export const universalSkillSchema = z
  .strictObject({
    origin: z.literal('universal'),
    id: hashSchema,
    ...universalSkillRefSchema.shape,
    description: z.string().max(4096),
    enabled: z.boolean(),
    approved: z.boolean(),
    contentHash: hashSchema,
    hasScripts: z.boolean(),
    overridesGlobal: z.boolean().optional(),
    shadowedByProject: z.boolean().optional(),
    files: skillFiles,
    source: universalSkillSourceSchema.optional(),
  })
  .refine((value) => fits(value, SKILL_ITEM_BYTES), 'Skill metadata exceeds its byte limit.')
export type UniversalSkill = z.infer<typeof universalSkillSchema>

export const universalSkillSelectionSchema = z.strictObject({
  origin: z.literal('universal'),
  id: hashSchema,
  ...universalSkillRefSchema.shape,
  start: skillSelectionSchema.shape.start,
  end: skillSelectionSchema.shape.end,
})
export type UniversalSkillSelection = z.infer<typeof universalSkillSelectionSchema>
export const composerSkillSelectionSchema = z.union([
  skillSelectionSchema,
  universalSkillSelectionSchema,
])
export type ComposerSkillSelection = z.infer<typeof composerSkillSelectionSchema>

export const composerSkillSelectionsSchema = z
  .array(composerSkillSelectionSchema)
  .max(SKILL_CATALOG_ITEMS)
  .refine(
    (value) => fits(value, SKILL_INVOCATION_BYTES),
    'Selected Skills exceed their byte limit.',
  )

export const frozenUniversalSkillEntrySchema = z.strictObject({
  id: hashSchema,
  ...universalSkillRefSchema.shape,
  contentHash: hashSchema,
  body: boundedText(UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES),
})
export type FrozenUniversalSkillEntry = z.infer<typeof frozenUniversalSkillEntrySchema>
export const frozenUniversalSkillInvocationSchema = z
  .strictObject({
    version: z.literal('pact-universal-v1'),
    entries: z.array(frozenUniversalSkillEntrySchema).max(32),
  })
  .refine(
    ({ entries }) =>
      entries.reduce((total, entry) => total + utf8Bytes(entry.body), 0) <=
      UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES,
    'Combined Skill bodies exceed their byte limit.',
  )
export type FrozenUniversalSkillInvocation = z.infer<typeof frozenUniversalSkillInvocationSchema>

// SQLite projections read $.selections for every version. Only the native
// branch ever carries executable CLI bindings.
const storedFields = { arguments: z.string(), selections: composerSkillSelectionsSchema }
export const persistedSkillInvocationSchema = z.discriminatedUnion('version', [
  frozenSkillInvocationSchema,
  frozenUniversalSkillInvocationSchema
    .safeExtend(storedFields)
    .refine(({ selections }) => selections.every((entry) => 'origin' in entry)),
  z
    .strictObject({
      version: z.literal('pact-skills-mixed-v1'),
      ...storedFields,
      bindings: frozenSkillInvocationSchema.shape.bindings.min(1),
      universalSkillInvocation: frozenUniversalSkillInvocationSchema,
    })
    .refine(({ selections, bindings }) =>
      fits({ version: 'pact-skills-v1', selections, bindings }, SKILL_INVOCATION_BYTES),
    ),
])
export type PersistedSkillInvocation = z.infer<typeof persistedSkillInvocationSchema>

export function nativeInvocationPart(
  value: PersistedSkillInvocation | undefined,
): FrozenSkillInvocation | undefined {
  if (!value || value.version === 'pact-universal-v1') return undefined
  if (value.version === 'pact-skills-v1') return value
  return {
    version: 'pact-skills-v1',
    arguments: value.arguments,
    bindings: value.bindings,
    selections: value.selections.filter((entry) => 'agentId' in entry),
  }
}
export function universalInvocationPart(
  value: PersistedSkillInvocation | undefined,
): FrozenUniversalSkillInvocation | undefined {
  if (!value || value.version === 'pact-skills-v1') return undefined
  if (value.version === 'pact-skills-mixed-v1') return value.universalSkillInvocation
  return { version: value.version, entries: value.entries }
}

export const universalSkillDocumentSchema = z
  .strictObject({
    status: z.literal('available'),
    origin: z.literal('universal'),
    ...universalSkillRefSchema.shape,
    skillId: hashSchema,
    content: boundedText(UNIVERSAL_SKILL_MAX_FILE_BYTES),
    contentHash: hashSchema,
    updatedAt: z.string().datetime(),
    hasScripts: z.boolean(),
    approved: z.boolean(),
    files: skillFiles,
    activeFile: fileName,
    findings,
  })
  .refine(
    (value) =>
      value.files.includes(value.activeFile) &&
      (value.activeFile !== 'SKILL.md' ||
        utf8Bytes(value.content) <= UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES) &&
      fits(value, 1024 * 1024 - 2048),
  )
export type UniversalSkillDocument = z.infer<typeof universalSkillDocumentSchema>

export const universalSkillPreferenceSchema = z.strictObject({
  scopeKey: z
    .string()
    .max(256)
    .regex(/^(?:global|project:[^\s:]+)$/u),
  name: universalSkillNameSchema,
  enabled: z.boolean(),
  approvedContentHash: hashSchema.nullable(),
  source: universalSkillSourceSchema.optional(),
  updatedAt: z.string().datetime(),
})
export type UniversalSkillPreference = z.infer<typeof universalSkillPreferenceSchema>

export const skillChangeProposalStatusSchema = z.enum([
  'pending',
  'applying',
  'applied',
  'declined',
  'expired',
  'conflict',
  'failed',
  'recovery_required',
])
export type SkillChangeProposalStatus = z.infer<typeof skillChangeProposalStatusSchema>
const proposalId = z.string().min(1).max(256)
export const skillChangeProposalSchema = z.strictObject({
  id: proposalId,
  sessionId: proposalId,
  runId: proposalId,
  nativeCallId: proposalId,
  operation: z.enum(['create', 'update', 'delete']),
  scope: universalSkillScopeSchema,
  projectId: proposalId.nullable(),
  name: universalSkillNameSchema,
  workspaceIdentity: z.string().max(4096).nullable(),
  workspaceGeneration: z.number().int().nonnegative().nullable(),
  expectedHash: hashSchema.nullable(),
  proposedHash: hashSchema.nullable(),
  proposedContent: boundedText(UNIVERSAL_SKILL_PROPOSAL_MAX_BYTES).nullable(),
  requestHash: hashSchema,
  status: skillChangeProposalStatusSchema,
  failureReason: z.string().max(512).nullable(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable(),
})
export type SkillChangeProposal = z.infer<typeof skillChangeProposalSchema>
export const skillChangeProposalSummarySchema = skillChangeProposalSchema
  .omit({
    nativeCallId: true,
    workspaceIdentity: true,
    workspaceGeneration: true,
    proposedContent: true,
    requestHash: true,
  })
  .extend({
    addedLines: z.number().int().nonnegative().optional(),
    removedLines: z.number().int().nonnegative().optional(),
  })
export type SkillChangeProposalSummary = z.infer<typeof skillChangeProposalSummarySchema>
export const skillChangeProposalsSchema = z.array(skillChangeProposalSummarySchema).max(16)
export const readSkillChangeProposalInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  proposalId,
})
export type ReadSkillChangeProposalInput = z.infer<typeof readSkillChangeProposalInputSchema>
export const skillChangeProposalDetailSchema = z.strictObject({
  proposal: skillChangeProposalSummarySchema,
  proposedContent: skillChangeProposalSchema.shape.proposedContent,
  currentContent: boundedText(UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES).nullable(),
  findings,
  hasSupportingFiles: z.boolean(),
})
export type SkillChangeProposalDetail = z.infer<typeof skillChangeProposalDetailSchema>
export const resolveSkillChangeProposalInputSchema = readSkillChangeProposalInputSchema.extend({
  decision: z.enum(['confirm', 'decline']),
})
export type ResolveSkillChangeProposalInput = z.infer<typeof resolveSkillChangeProposalInputSchema>
export const resolveSkillChangeProposalResultSchema = z.strictObject({
  proposal: skillChangeProposalSummarySchema,
})
export type ResolveSkillChangeProposalResult = z.infer<
  typeof resolveSkillChangeProposalResultSchema
>

export const skillCheckResultSchema = z.strictObject({
  approved: z.boolean().optional(),
  existsInScope: z.boolean().optional(),
  overridesGlobal: z.boolean().optional(),
  valid: z.boolean(),
  name: universalSkillNameSchema.optional(),
  description: z.string().max(4096).optional(),
  contentHash: hashSchema.optional(),
  hasScripts: z.boolean(),
  files: skillFiles,
  findings,
})
export type SkillCheckResult = z.infer<typeof skillCheckResultSchema>

const skillOwnerFields = {
  projectId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
}
const skillTargetFields = { ...universalSkillRefSchema.shape, ...skillOwnerFields }
const importTargetFields = { targetScope: universalSkillScopeSchema, ...skillOwnerFields }
function hasSkillOwner(input: {
  scope?: string
  targetScope?: string
  projectId?: string | undefined
  sessionId?: string | undefined
}) {
  return (
    (input.scope ?? input.targetScope) !== 'project' || Boolean(input.projectId || input.sessionId)
  )
}

// Routing metadata is valid only on the two read operations.
const skillTargetHostKey = z
  .union([z.literal('local'), z.string().regex(/^remote:[a-f0-9]{32}$/u)])
  .optional()

export const listUniversalSkillsInputSchema = z
  .strictObject({
    scope: z.enum(['global', 'project', 'all']),
    query: z.string().max(200).optional(),
    names: z.array(universalSkillNameSchema).max(40).optional(),
    offset: z.number().int().min(0).max(SKILL_CATALOG_ITEMS).default(0),
    generation: z.string().min(1).max(128).optional(),
    targetHostKey: skillTargetHostKey,
    ...skillOwnerFields,
  })
  .refine(hasSkillOwner)
export type ListUniversalSkillsInput = z.input<typeof listUniversalSkillsInputSchema>
export const listUniversalSkillsResultSchema = z
  .strictObject({
    skills: z.array(universalSkillSchema).max(SKILL_PAGE_ITEMS),
    nextOffset: z.number().int().min(1).max(SKILL_CATALOG_ITEMS).nullable(),
    totalCount: z.number().int().min(0).max(SKILL_CATALOG_ITEMS),
    generation: z.string().min(1).max(128),
  })
  .refine((value) => fits(value, SKILL_PAGE_BYTES))
export type ListUniversalSkillsResult = z.infer<typeof listUniversalSkillsResultSchema>
export const readUniversalSkillPreviewInputSchema = z
  .strictObject({
    ...skillTargetFields,
    targetHostKey: skillTargetHostKey,
    expectedContentHash: hashSchema.optional(),
    activeFile: fileName.default('SKILL.md'),
    requestId: z.string().uuid(),
  })
  .refine(hasSkillOwner)
export type ReadUniversalSkillPreviewInput = z.input<typeof readUniversalSkillPreviewInputSchema>
export const setUniversalSkillEnabledInputSchema = z
  .strictObject({ ...skillTargetFields, enabled: z.boolean() })
  .refine(hasSkillOwner)
export type SetUniversalSkillEnabledInput = z.infer<typeof setUniversalSkillEnabledInputSchema>
export const approveUniversalSkillInputSchema = z
  .strictObject({ ...skillTargetFields, expectedContentHash: hashSchema })
  .refine(hasSkillOwner)
export type ApproveUniversalSkillInput = z.infer<typeof approveUniversalSkillInputSchema>
export const deleteUniversalSkillInputSchema = z
  .strictObject({ ...skillTargetFields, expectedContentHash: hashSchema.optional() })
  .refine(hasSkillOwner)
export type DeleteUniversalSkillInput = z.infer<typeof deleteUniversalSkillInputSchema>
export const deleteUniversalSkillResultSchema = z.strictObject({ deleted: z.literal(true) })
export type DeleteUniversalSkillResult = z.infer<typeof deleteUniversalSkillResultSchema>
export const createBlankUniversalSkillInputSchema = z
  .strictObject({
    ...skillTargetFields,
    description: z
      .string()
      .min(1)
      .max(1024)
      .regex(/^[^\p{Cc}]+$/u),
    body: z
      .string()
      .min(1)
      .max(UNIVERSAL_SKILL_PROPOSAL_MAX_BYTES)
      .refine((value) => utf8Bytes(value) <= UNIVERSAL_SKILL_PROPOSAL_MAX_BYTES),
  })
  .refine(hasSkillOwner)
export type CreateBlankUniversalSkillInput = z.infer<typeof createBlankUniversalSkillInputSchema>
export const pickAndInspectLocalSkillDirectoryInputSchema = z
  .strictObject(importTargetFields)
  .refine(hasSkillOwner)
export type PickAndInspectLocalSkillDirectoryInput = z.infer<
  typeof pickAndInspectLocalSkillDirectoryInputSchema
>
export const inspectRemoteSkillUrlInputSchema = z
  .strictObject({
    ...importTargetFields,
    url: z.string().trim().min(1).max(2048),
  })
  .refine(hasSkillOwner)
export type InspectRemoteSkillUrlInput = z.infer<typeof inspectRemoteSkillUrlInputSchema>
/** Only Main can supply the path selected by the native picker. */
export const inspectLocalSkillDirectoryInputSchema = z
  .strictObject({ ...importTargetFields, directoryPath: z.string().min(1).max(32768) })
  .refine(hasSkillOwner)
export type InspectLocalSkillDirectoryInput = z.infer<typeof inspectLocalSkillDirectoryInputSchema>
const reviewId = z.string().uuid()
export const universalSkillImportReviewSchema = z.strictObject({
  canceled: z.literal(false),
  reviewId,
  sourceKind: z.enum(['local', 'github', 'skills_sh']),
  sourceRepo: z.string().min(1).max(140).optional(),
  sourceCommit: z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .optional(),
  name: universalSkillNameSchema,
  description: z.string().max(4096),
  contentHash: hashSchema,
  hasScripts: z.boolean(),
  files: skillFiles,
  skillMarkdown: boundedText(UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES),
  findings,
  conflictExists: z.boolean(),
  expiresAt: z.string().datetime(),
})
export type UniversalSkillImportReview = z.infer<typeof universalSkillImportReviewSchema>
export const pickAndInspectLocalSkillDirectoryResultSchema = z.union([
  z.strictObject({ canceled: z.literal(true) }),
  universalSkillImportReviewSchema,
])
export type PickAndInspectLocalSkillDirectoryResult = z.infer<
  typeof pickAndInspectLocalSkillDirectoryResultSchema
>
export const readSkillImportReviewFileInputSchema = z.strictObject({
  reviewId,
  relativePath: fileName,
})
export type ReadSkillImportReviewFileInput = z.infer<typeof readSkillImportReviewFileInputSchema>
export const readSkillImportReviewFileResultSchema = z
  .strictObject({
    reviewId,
    relativePath: fileName,
    content: boundedText(UNIVERSAL_SKILL_MAX_FILE_BYTES),
    isText: z.boolean(),
    sizeBytes: z.number().int().min(0).max(UNIVERSAL_SKILL_MAX_FILE_BYTES),
  })
  .refine((value) => value.isText || !value.content)
export type ReadSkillImportReviewFileResult = z.infer<typeof readSkillImportReviewFileResultSchema>
export const installReviewedSkillInputSchema = z
  .strictObject({ ...importTargetFields, reviewId })
  .refine(hasSkillOwner)
export type InstallReviewedSkillInput = z.infer<typeof installReviewedSkillInputSchema>
export const discardSkillImportReviewInputSchema = z.strictObject({ reviewId })
export type DiscardSkillImportReviewInput = z.infer<typeof discardSkillImportReviewInputSchema>
export const discardSkillImportReviewResultSchema = z.strictObject({ discarded: z.literal(true) })
export type DiscardSkillImportReviewResult = z.infer<typeof discardSkillImportReviewResultSchema>
export const openGlobalSkillsFolderResultSchema = z.strictObject({ opened: z.literal(true) })
export type OpenGlobalSkillsFolderResult = z.infer<typeof openGlobalSkillsFolderResultSchema>
