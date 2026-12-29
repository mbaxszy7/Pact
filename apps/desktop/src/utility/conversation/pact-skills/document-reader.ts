import {
  universalSkillDocumentSchema,
  type UniversalSkill,
  type UniversalSkillDocument,
} from '@pact/contracts'

import {
  inspectSkill,
  resolveSkillRoot,
  runSkillRead,
  type SkillReadOwner,
  type SkillWorkspace,
} from './catalog'
import { SkillFailure } from './skill-import'
import { decodeSkillText, isSkillPath } from './validator'

/** Preview only. Never use the preview's approval flag to authorize a later model read. */
export function readUniversalSkillDocument(
  workspace: SkillWorkspace,
  selection: Pick<UniversalSkill, 'scope' | 'name'> &
    Partial<Pick<UniversalSkill, 'id' | 'contentHash'>> & {
      expectedContentHash?: string | undefined
    },
  activeFile = 'SKILL.md',
  track?: (owner: SkillReadOwner) => void,
): Promise<UniversalSkillDocument> {
  return runSkillRead(
    3000,
    async (signal) => {
      if (
        !isSkillPath(activeFile) ||
        (activeFile !== 'SKILL.md' &&
          !activeFile.startsWith('references/') &&
          !activeFile.startsWith('scripts/'))
      )
        throw new Error('File is not available for Skill preview.')
      const root = await resolveSkillRoot(workspace, selection.scope)
      if (!root) throw new Error('Skill directory unavailable.')
      const { skill, files, findings } = await inspectSkill(workspace, root, selection.name, signal)
      if (
        (selection.expectedContentHash !== undefined &&
          skill.contentHash !== selection.expectedContentHash) ||
        (selection.id !== undefined && skill.id !== selection.id) ||
        (selection.contentHash !== undefined && skill.contentHash !== selection.contentHash)
      )
        throw new SkillFailure('CONFLICT', 'Skill changed. Refresh the catalog.')
      const file = files.find((entry) => entry.path === activeFile)
      if (!file) throw new Error('Skill file unavailable.')
      return universalSkillDocumentSchema.parse({
        status: 'available',
        origin: skill.origin,
        scope: skill.scope,
        name: skill.name,
        skillId: skill.id,
        content: decodeSkillText(file.content),
        contentHash: skill.contentHash,
        updatedAt: file.updatedAt,
        hasScripts: skill.hasScripts,
        approved: skill.approved,
        files: skill.files,
        activeFile,
        findings,
      })
    },
    track,
  )
}
