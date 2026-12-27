import {
  frozenUniversalSkillInvocationSchema,
  parseComposerCommandPrefix,
  UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES,
  universalSkillNameSchema,
  type ComposerCommandPrefix,
  type ConversationSendInput,
  type FrozenUniversalSkillEntry,
  type FrozenUniversalSkillInvocation,
  type UniversalSkillSelection,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import {
  discoverUniversalSkills,
  isUniversalSkillEligible,
  type SkillReadOwner,
  type SkillWorkspace,
} from './catalog'
import { portableSkillPath } from './validator'

export function partitionSkillTokens(input: Pick<ConversationSendInput, 'content' | 'skills'>) {
  const selections = input.skills ?? []
  const native = selections.filter((entry) => 'agentId' in entry)
  const universal = selections.filter((entry) => 'origin' in entry)
  const prefix = parseComposerCommandPrefix(input.content, selections)
  if (prefix.error) throw new RunOperationConflictError(prefix.error)
  if (prefix.btw)
    throw new RunOperationConflictError(
      '/btw opens a side chat instead of sending a regular message.',
    )
  const selectedOffsets = new Set(selections.map((entry) => entry.start))
  const bare = prefix.skills.filter((entry) => !selectedOffsets.has(entry.start))
  return { native, universal, bare }
}

// Retain the markdown from the exact inspection that established approval.
// A later read of the same path could belong to a different revision.
export async function freezeUniversalSkills(
  workspace: SkillWorkspace,
  selected: UniversalSkillSelection[],
  bare: ComposerCommandPrefix['skills'],
  remoteRestricted: boolean,
  track: (owner: SkillReadOwner) => void,
): Promise<FrozenUniversalSkillInvocation | undefined> {
  if (remoteRestricted && selected.some((entry) => entry.scope === 'global'))
    throw new RunOperationConflictError('Global Skills are unavailable remotely.')
  const explicit = new Map(selected.map((selection) => [selection.start, selection]))
  const tokens = [...selected, ...bare].toSorted((a, b) => a.start - b.start)
  const names = new Set(
    tokens
      .filter((t) => universalSkillNameSchema.safeParse(t.name).success)
      .map((t) => portableSkillPath(t.name)),
  )
  if (!names.size) return undefined
  const bodies = new Map<string, string>()
  const { skills } = await discoverUniversalSkills(workspace, track, remoteRestricted, {
    names,
    capture(skill, markdown) {
      // At most 32 distinct entries per scope can be admitted, even before merging.
      if (bodies.size < 64 && markdown.byteLength <= UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES)
        bodies.set(skill.contentHash, markdown.toString('utf8'))
    },
  }).catch(() => {
    // Filesystem diagnostics may contain host paths. Expose only an admission failure.
    throw new RunOperationConflictError(
      'Could not verify the Universal Skill catalog. Your draft was preserved.',
    )
  })
  const eligible = new Map(
    skills.filter(isUniversalSkillEligible).map((skill) => [skill.name, skill]),
  )
  const entries: FrozenUniversalSkillEntry[] = []
  const seen = new Set<string>()
  let bytes = 0
  for (const token of tokens) {
    const skill = eligible.get(token.name)
    const selection = explicit.get(token.start)
    if (
      selection &&
      (!skill || skill.scope !== selection.scope || skill.contentHash !== selection.id)
    )
      throw new RunOperationConflictError(
        `/${token.name} changed or is unavailable. Review it and select it again.`,
      )
    if (!skill || seen.has(skill.name)) continue
    seen.add(skill.name)
    if (seen.size > 32)
      throw new RunOperationConflictError(
        'At most 32 Universal Skills can be invoked in one message.',
      )
    const body = bodies.get(skill.contentHash)
    if (
      body === undefined ||
      (bytes += Buffer.byteLength(body)) > UNIVERSAL_SKILL_EXPLICIT_MAX_BYTES
    )
      throw new RunOperationConflictError(
        'Universal Skill bodies exceed 32 KiB. Select fewer Skills. Your draft was preserved.',
      )
    const { id, scope, name, contentHash } = skill
    entries.push({ id, scope, name, contentHash, body })
  }
  return entries.length
    ? frozenUniversalSkillInvocationSchema.parse({ version: 'pact-universal-v1', entries })
    : undefined
}
