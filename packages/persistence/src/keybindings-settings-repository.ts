import { eq, sql } from 'drizzle-orm'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  keybindingsSettingsSchema,
  MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES,
  utf8ByteLength,
  type KeybindingsOverrides,
  type KeybindingsSettings,
  type KeybindingsSettingsUpdate,
} from '@pact/contracts'

import type { PactDrizzleDatabase, PactDrizzleTransaction } from './drizzle-database.js'

import { pactSchemaMeta } from './schema/index.js'

const key = 'keybindings_settings'

export type KeybindingsSettingsMutation =
  | { status: 'updated'; settings: KeybindingsSettings }
  | { status: 'conflict'; currentRevision: number }
  | { status: 'unsupported_version'; formatVersion: number }

export interface KeybindingsSettingsRepository {
  get(): KeybindingsSettings
  update(input: KeybindingsSettingsUpdate): KeybindingsSettingsMutation
}

type StoredSettings =
  | { kind: 'current'; settings: KeybindingsSettings }
  | { kind: 'unsupported_version'; formatVersion: number }

function sanitizeOverrides(overrides: KeybindingsOverrides): KeybindingsOverrides {
  return Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
}

function readStored(db: PactDrizzleDatabase | PactDrizzleTransaction): StoredSettings {
  const row = db
    .select({
      value: sql<string | null>`case
        when length(cast(${pactSchemaMeta.value} as blob)) <= ${MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES + 128}
        then ${pactSchemaMeta.value} else null end`,
    })
    .from(pactSchemaMeta)
    .where(eq(pactSchemaMeta.key, key))
    .get()

  if (row) {
    // An oversized row has an unknown version. Preserve it even on a revision-zero write.
    if (row.value === null) return { kind: 'unsupported_version', formatVersion: 0 }
    let raw: unknown
    try {
      raw = JSON.parse(row.value)
    } catch {
      // An unreadable row can be replaced at revision zero.
    }
    if (raw && typeof raw === 'object' && 'formatVersion' in raw) {
      const { formatVersion, ...settings } = raw
      if (
        typeof formatVersion === 'number' &&
        Number.isInteger(formatVersion) &&
        formatVersion > 1
      ) {
        return { kind: 'unsupported_version', formatVersion }
      }
      if (formatVersion === 1) {
        const parsed = keybindingsSettingsSchema.safeParse(settings)
        if (parsed.success) return { kind: 'current', settings: parsed.data }
      }
    }
  }
  return { kind: 'current', settings: { ...DEFAULT_KEYBINDINGS_SETTINGS, overrides: {} } }
}

export class DrizzleKeybindingsSettingsRepository implements KeybindingsSettingsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  get(): KeybindingsSettings {
    const stored = readStored(this.database)
    return stored.kind === 'current'
      ? stored.settings
      : { ...DEFAULT_KEYBINDINGS_SETTINGS, overrides: {} }
  }

  update(input: KeybindingsSettingsUpdate): KeybindingsSettingsMutation {
    return this.database.transaction(
      (tx): KeybindingsSettingsMutation => {
        const stored = readStored(tx)
        if (stored.kind === 'unsupported_version') {
          return { status: 'unsupported_version', formatVersion: stored.formatVersion }
        }
        const current = stored.settings
        if (current.revision !== input.expectedRevision) {
          return { status: 'conflict', currentRevision: current.revision }
        }
        const settings = keybindingsSettingsSchema.parse({
          revision: input.expectedRevision + 1,
          terminalShortcutPolicy: input.terminalShortcutPolicy ?? current.terminalShortcutPolicy,
          overrides: sanitizeOverrides(input.overrides ?? current.overrides),
        })
        const value = JSON.stringify({ formatVersion: 1, ...settings })
        if (utf8ByteLength(value) > MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES + 64) {
          throw new RangeError('Keyboard shortcut settings exceed storage budget.')
        }
        tx.insert(pactSchemaMeta)
          .values({ key, value })
          .onConflictDoUpdate({ target: pactSchemaMeta.key, set: { value } })
          .run()
        return { status: 'updated', settings }
      },
      { behavior: 'immediate' },
    )
  }
}
