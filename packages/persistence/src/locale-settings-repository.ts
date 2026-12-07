import { and, eq, sql } from 'drizzle-orm'

import {
  localePreferenceSchema,
  localeUpdateInputSchema,
  type LocalePreference,
  type LocaleSettings,
  type LocaleUpdateInput,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { appLocaleSettings } from './schema/index.js'

const LOCALE_SETTINGS_ID = 1

export const DEFAULT_LOCALE_SETTINGS: Readonly<Omit<LocaleSettings, 'revision'>> = {
  preference: 'system',
}

const localeSettingsColumns = {
  preference: appLocaleSettings.preference,
  revision: appLocaleSettings.revision,
}

export type LocaleSettingsMutation =
  | { status: 'updated'; settings: LocaleSettings }
  | { status: 'conflict'; currentRevision: number }

export interface LocaleSettingsRepository {
  /** Strictly read-only SELECT; never triggers writes on initial load or reconciliation retries. */
  get(): LocaleSettings
  update(input: LocaleUpdateInput): LocaleSettingsMutation
}

function normalizePersistedPreference(raw: string): LocalePreference {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'system') return 'system'
  const normalized = trimmed.replaceAll('_', '-')
  const lower = normalized.toLowerCase()
  if (lower === 'zh-cn' || lower === 'zh-hans') return 'zh-Hans'
  if (lower === 'en') return 'en'
  const parsed = localePreferenceSchema.safeParse(normalized)
  return parsed.success ? parsed.data : 'system'
}

export class DrizzleLocaleSettingsRepository implements LocaleSettingsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  get(): LocaleSettings {
    const row = this.database
      .select(localeSettingsColumns)
      .from(appLocaleSettings)
      .where(eq(appLocaleSettings.id, LOCALE_SETTINGS_ID))
      .get()

    if (!row) {
      throw new Error('Locale settings singleton is missing after migration.')
    }

    return {
      preference: normalizePersistedPreference(row.preference),
      revision: row.revision,
    }
  }

  update(input: LocaleUpdateInput): LocaleSettingsMutation {
    const parsed = localeUpdateInputSchema.parse(input)
    const updated = this.database
      .update(appLocaleSettings)
      .set({
        preference: parsed.preference,
        revision: sql`${appLocaleSettings.revision} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(appLocaleSettings.id, LOCALE_SETTINGS_ID),
          eq(appLocaleSettings.revision, parsed.expectedRevision),
        ),
      )
      .returning(localeSettingsColumns)
      .get()

    if (!updated) {
      return { status: 'conflict', currentRevision: this.get().revision }
    }

    return {
      status: 'updated',
      settings: {
        preference: normalizePersistedPreference(updated.preference),
        revision: updated.revision,
      },
    }
  }
}
