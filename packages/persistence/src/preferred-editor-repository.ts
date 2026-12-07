import { eq } from 'drizzle-orm'

import {
  persistableExternalEditorIdSchema,
  preferredEditorUpdateInputSchema,
  type PersistableExternalEditorId,
  type PreferredEditorUpdateInput,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { pactSchemaMeta } from './schema/index.js'

const PREFERRED_EDITOR_META_KEY = 'preferred_editor'

export interface PreferredEditorRepository {
  /** Primary-key read of the persisted external editor preference (null when unset or unrecognized). */
  get(): PersistableExternalEditorId | null
  /** Persists or clears the preferred external editor using existing pact_schema_meta PK storage. */
  set(input: PreferredEditorUpdateInput): PersistableExternalEditorId | null
}

export class DrizzlePreferredEditorRepository implements PreferredEditorRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  get(): PersistableExternalEditorId | null {
    const row = this.database
      .select({ value: pactSchemaMeta.value })
      .from(pactSchemaMeta)
      .where(eq(pactSchemaMeta.key, PREFERRED_EDITOR_META_KEY))
      .get()
    if (!row) return null
    const parsed = persistableExternalEditorIdSchema.safeParse(row.value)
    return parsed.success ? parsed.data : null
  }

  set(input: PreferredEditorUpdateInput): PersistableExternalEditorId | null {
    const parsed = preferredEditorUpdateInputSchema.parse(input)
    if (parsed.editorId === null) {
      this.database
        .delete(pactSchemaMeta)
        .where(eq(pactSchemaMeta.key, PREFERRED_EDITOR_META_KEY))
        .run()
      return null
    }
    this.database
      .insert(pactSchemaMeta)
      .values({ key: PREFERRED_EDITOR_META_KEY, value: parsed.editorId })
      .onConflictDoUpdate({
        target: pactSchemaMeta.key,
        set: { value: parsed.editorId },
      })
      .run()
    return parsed.editorId
  }
}
