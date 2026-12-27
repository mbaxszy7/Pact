import { pinnedSkillsSchema, type UniversalSkillRef } from '@pact/contracts'

// Keep legacy empty settings projections unchanged. An omitted field on save preserves
// the existing pins, while an explicit empty array removes them.
export function readPinnedSkills(json: string): { pinnedSkills?: UniversalSkillRef[] } {
  if (json === '[]') return {}
  const pinnedSkills = pinnedSkillsSchema.parse(JSON.parse(json))
  return pinnedSkills.length ? { pinnedSkills } : {}
}

export function pinnedSkillsJson(refs: UniversalSkillRef[] | undefined, existing = '[]'): string {
  return refs === undefined ? existing : JSON.stringify(pinnedSkillsSchema.parse(refs))
}
