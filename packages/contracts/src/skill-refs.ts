import { z } from 'zod'

import { jsonUtf8WithinBytes } from './utf8.js'

export const MAX_PINNED_SKILLS_PER_ROLE = 8
export const nameSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\p{L}\p{N}_.:-]+$/u)

export const universalSkillNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)
  .refine(
    (name) => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|credentials)$/iu.test(name),
    'Reserved Skill directory name.',
  )

export const universalSkillScopeSchema = z.enum(['project', 'global'])
export type UniversalSkillScope = z.infer<typeof universalSkillScopeSchema>
export const universalSkillRefSchema = z.strictObject({
  scope: universalSkillScopeSchema,
  name: universalSkillNameSchema,
})
export type UniversalSkillRef = z.infer<typeof universalSkillRefSchema>

function pinKey(ref: UniversalSkillRef): string {
  return `${ref.scope}:${ref.name}`
}

export function normalizePinnedSkills(
  refs: readonly UniversalSkillRef[] = [],
): UniversalSkillRef[] {
  return [...new Map(refs.map((ref) => [pinKey(ref), ref])).values()]
}

export function pinnedSkillsSetEqual(
  a: readonly UniversalSkillRef[] = [],
  b: readonly UniversalSkillRef[] = [],
): boolean {
  const left = new Set(a.map(pinKey))
  const right = new Set(b.map(pinKey))
  return left.size === right.size && [...left].every((key) => right.has(key))
}

export const pinnedSkillsSchema = z
  .array(universalSkillRefSchema)
  .max(MAX_PINNED_SKILLS_PER_ROLE)
  .overwrite(normalizePinnedSkills)
  .refine((refs) => jsonUtf8WithinBytes(refs, 4096), 'Pinned Skills exceed their byte limit.')
