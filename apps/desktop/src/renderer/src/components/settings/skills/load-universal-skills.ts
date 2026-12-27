import type { ListUniversalSkillsInput, UniversalSkill } from '@pact/contracts'

const MAX_RESIDENT_SKILLS = 200
const MAX_RESIDENT_BYTES = 256 * 1024
const MAX_PAGES = 5

const utf8Encoder = new TextEncoder()

export type LoadUniversalSkillsResult =
  | { readonly ok: true; readonly skills: UniversalSkill[]; readonly totalCount: number }
  | { readonly ok: false; readonly message: string }

/**
 * Loads contiguous pages from `listUniversalSkills` up to the Renderer resident budget
 * (200 items / 256 KiB per docs/technical-foundation.md).
 */
export async function loadPagedUniversalSkills(
  input: Omit<ListUniversalSkillsInput, 'offset' | 'generation'>,
  fallbackError: string,
): Promise<LoadUniversalSkillsResult> {
  if (typeof window === 'undefined' || typeof window.pact?.listUniversalSkills !== 'function') {
    return { ok: false, message: fallbackError }
  }
  const collected: UniversalSkill[] = []
  let bytes = 0
  let offset = 0
  let generation: string | undefined
  let totalCount = 0

  for (let page = 0; page < MAX_PAGES; page++) {
    // oxlint-disable-next-line no-await-in-loop -- Bounded contiguous keyset/offset paging within a single generation.
    const result = await window.pact.listUniversalSkills({
      ...input,
      offset,
      ...(generation ? { generation } : {}),
    })
    if (!result.ok) {
      return { ok: false, message: result.error.message }
    }
    generation = result.value.generation
    totalCount = result.value.totalCount
    for (const skill of result.value.skills) {
      const nextBytes = bytes + utf8Encoder.encode(JSON.stringify(skill)).byteLength
      if (collected.length >= MAX_RESIDENT_SKILLS || nextBytes > MAX_RESIDENT_BYTES) {
        return { ok: true, skills: collected, totalCount }
      }
      collected.push(skill)
      bytes = nextBytes
    }
    if (result.value.nextOffset === null || result.value.nextOffset <= offset) {
      break
    }
    offset = result.value.nextOffset
  }

  return { ok: true, skills: collected, totalCount }
}
