import { eq, sql } from 'drizzle-orm'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_KEYBINDINGS_SETTINGS } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import { pactSchemaMeta } from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

const databases: PactDatabase[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('DrizzleKeybindingsSettingsRepository', () => {
  it('returns default keybindings settings with strictly zero writes under query_only=ON', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    db.drizzle.run(sql`PRAGMA query_only = ON`)
    try {
      expect(db.keybindingsSettingsRepository.get()).toEqual(DEFAULT_KEYBINDINGS_SETTINGS)
    } finally {
      db.drizzle.run(sql`PRAGMA query_only = OFF`)
    }
  })

  it('enforces immediate revision CAS, sparse override replacement, single-action reset, and full restore', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    const first = db.keybindingsSettingsRepository.update({
      expectedRevision: 0,
      terminalShortcutPolicy: 'terminal-first',
      overrides: {
        'search.toggle': 'Mod+Alt+K',
        'navigation.toggleSidebar': null,
      },
    })
    expect(first).toEqual({
      status: 'updated',
      settings: {
        revision: 1,
        terminalShortcutPolicy: 'terminal-first',
        overrides: {
          'search.toggle': 'Mod+Alt+K',
          'navigation.toggleSidebar': null,
        },
      },
    })
    expect(db.keybindingsSettingsRepository.get()).toEqual({
      revision: 1,
      terminalShortcutPolicy: 'terminal-first',
      overrides: {
        'search.toggle': 'Mod+Alt+K',
        'navigation.toggleSidebar': null,
      },
    })

    // Stale expectedRevision returns conflict without mutating stored settings.
    const stale = db.keybindingsSettingsRepository.update({
      expectedRevision: 0,
      terminalShortcutPolicy: 'pact-first',
    })
    expect(stale).toEqual({ status: 'conflict', currentRevision: 1 })
    expect(db.keybindingsSettingsRepository.get().revision).toBe(1)

    // Single-action reset omits the key from the replacement overrides map.
    const singleReset = db.keybindingsSettingsRepository.update({
      expectedRevision: 1,
      overrides: {
        'navigation.toggleSidebar': null,
      },
    })
    expect(singleReset).toEqual({
      status: 'updated',
      settings: {
        revision: 2,
        terminalShortcutPolicy: 'terminal-first',
        overrides: {
          'navigation.toggleSidebar': null,
        },
      },
    })

    // Full restore clears overrides and restores pact-first policy while advancing revision monotonically.
    const restored = db.keybindingsSettingsRepository.update({
      expectedRevision: 2,
      terminalShortcutPolicy: 'pact-first',
      overrides: {},
    })
    expect(restored).toEqual({
      status: 'updated',
      settings: {
        revision: 3,
        terminalShortcutPolicy: 'pact-first',
        overrides: {},
      },
    })
  })

  it('fails closed on newer formatVersion > 1 without overwriting future data and self-heals malformed JSON at revision 0', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    const futurePayload = JSON.stringify({
      formatVersion: 2,
      revision: 9,
      terminalShortcutPolicy: 'terminal-first',
      futureField: ['keep-me'],
    })
    db.drizzle
      .insert(pactSchemaMeta)
      .values({ key: 'keybindings_settings', value: futurePayload })
      .onConflictDoUpdate({ target: pactSchemaMeta.key, set: { value: futurePayload } })
      .run()

    // Read falls back safely to defaults in memory without clobbering disk row.
    expect(db.keybindingsSettingsRepository.get()).toEqual(DEFAULT_KEYBINDINGS_SETTINGS)

    // Write refuses mutation so future schema versions are never silently destroyed.
    expect(
      db.keybindingsSettingsRepository.update({
        expectedRevision: 0,
        terminalShortcutPolicy: 'terminal-first',
      }),
    ).toEqual({
      status: 'unsupported_version',
      formatVersion: 2,
    })
    const preservedRow = db.drizzle
      .select({ value: pactSchemaMeta.value })
      .from(pactSchemaMeta)
      .where(eq(pactSchemaMeta.key, 'keybindings_settings'))
      .get()
    expect(preservedRow?.value).toBe(futurePayload)

    // Oversized future payload (> 32896 UTF-8 bytes) also fails closed without overwriting disk row.
    const oversizedPayload = JSON.stringify({
      formatVersion: 2,
      revision: 99,
      blob: 'x'.repeat(34_000),
    })
    db.drizzle
      .update(pactSchemaMeta)
      .set({ value: oversizedPayload })
      .where(eq(pactSchemaMeta.key, 'keybindings_settings'))
      .run()
    expect(db.keybindingsSettingsRepository.get()).toEqual(DEFAULT_KEYBINDINGS_SETTINGS)
    expect(
      db.keybindingsSettingsRepository.update({
        expectedRevision: 0,
        terminalShortcutPolicy: 'terminal-first',
      }),
    ).toEqual({
      status: 'unsupported_version',
      formatVersion: 0,
    })
    const preservedOversized = db.drizzle
      .select({ value: pactSchemaMeta.value })
      .from(pactSchemaMeta)
      .where(eq(pactSchemaMeta.key, 'keybindings_settings'))
      .get()
    expect(preservedOversized?.value).toBe(oversizedPayload)

    // Corrupt JSON falls back to revision 0 and allows clean recovery write at expectedRevision: 0.
    db.drizzle
      .update(pactSchemaMeta)
      .set({ value: '{corrupt-json' })
      .where(eq(pactSchemaMeta.key, 'keybindings_settings'))
      .run()
    expect(db.keybindingsSettingsRepository.get()).toEqual(DEFAULT_KEYBINDINGS_SETTINGS)
    const recovered = db.keybindingsSettingsRepository.update({
      expectedRevision: 0,
      overrides: { 'app.openShortcuts': 'Mod+Shift+/' },
    })
    expect(recovered).toMatchObject({
      status: 'updated',
      settings: {
        revision: 1,
        overrides: { 'app.openShortcuts': 'Mod+Shift+/' },
      },
    })
  })
})
