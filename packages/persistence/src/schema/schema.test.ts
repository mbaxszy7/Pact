import { is } from 'drizzle-orm'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'

import * as schemaExports from './index.js'

describe('persistence schema barrel', () => {
  it('registers every exported Drizzle table in the aggregate schema object without omissions or non-table entries', () => {
    const exportedTables = Object.keys(schemaExports)
      .filter((key) => key !== 'schema')
      .toSorted()
    const registeredTables = Object.keys(schemaExports.schema).toSorted()

    expect(exportedTables).toHaveLength(75)
    expect(exportedTables).toContain('conversationMessageChunks')
    expect(exportedTables).toContain('agentRunActivityChunks')
    expect(exportedTables).not.toContain('collaborationTurns')
    expect(exportedTables).toContain('managedWorktreeRoots')
    expect(exportedTables).toContain('worktreePromotionOperations')
    expect(exportedTables).toContain('incrementalTriages')
    expect(exportedTables).toContain('workspaceWriteLeases')
    expect(exportedTables).toContain('workspaceReviewEvidence')
    expect(exportedTables).toContain('workspaceReviewDecisions')
    expect(exportedTables).toContain('resultDeliveries')
    expect(exportedTables).toContain('delegationRoleSnapshots')
    expect(exportedTables).toContain('pactSkillPreferences')
    expect(exportedTables).toContain('pactSkillChangeProposals')
    expect(registeredTables).toEqual(exportedTables)
    for (const [name, entry] of Object.entries(schemaExports.schema)) {
      expect(is(entry, SQLiteTable), `schema.${name} must be a Drizzle SQLiteTable`).toBe(true)
    }
  })
})
