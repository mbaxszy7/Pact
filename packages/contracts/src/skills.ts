import { z } from 'zod'

import { PACT_SKILLS, pactSkillSchema, type PactSkill } from './collaboration.js'
import { isReservedRoleSlug, MAX_PARALLEL_READ_ONLY_FANOUT, ROLE_SLUG_PATTERN } from './roles.js'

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
const nameSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\p{L}\p{N}_.:-]+$/u)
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

export function skillArguments(content: string, selections: SkillSelection[]): string {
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
