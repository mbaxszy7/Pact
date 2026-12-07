import { sql } from 'drizzle-orm'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { PactDatabase } from './pact-database.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

describe('PreferredEditorRepository', () => {
  let db: PactDatabase | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  it('defaults to null, persists and updates whitelisted editors, clears on null, and ignores invalid values', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    expect(db.preferredEditorRepository.get()).toBeNull()

    expect(db.preferredEditorRepository.set({ editorId: 'cursor' })).toBe('cursor')
    expect(db.preferredEditorRepository.get()).toBe('cursor')

    expect(db.preferredEditorRepository.set({ editorId: 'zed' })).toBe('zed')
    expect(db.preferredEditorRepository.get()).toBe('zed')

    expect(db.preferredEditorRepository.set({ editorId: null })).toBeNull()
    expect(db.preferredEditorRepository.get()).toBeNull()

    // Corrupted/unsupported value in pact_schema_meta safely falls back to null.
    db.drizzle.run(
      sql`INSERT OR REPLACE INTO pact_schema_meta (key, value) VALUES ('preferred_editor', 'malicious-shell-cmd')`,
    )
    expect(db.preferredEditorRepository.get()).toBeNull()

    // Rejects invalid editorId on write via Zod schema.
    const invalidInput = JSON.parse('{"editorId":"file-manager"}')
    expect(() => db!.preferredEditorRepository.set(invalidInput)).toThrow(/Invalid option/u)
  })
})
