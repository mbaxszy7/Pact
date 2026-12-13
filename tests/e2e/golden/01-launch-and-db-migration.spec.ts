import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

/** Build a sliced historical migrations folder (0000..0120) so Electron performs a real upgrade. */
async function createHistoricalMigrationsFolder(
  targetDir: string,
  maxIdx: number,
): Promise<number> {
  const metaDir = join(targetDir, 'meta')
  await mkdir(metaDir, { recursive: true })
  const rawJournal: unknown = JSON.parse(
    await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
  )
  if (
    typeof rawJournal !== 'object' ||
    rawJournal === null ||
    !('entries' in rawJournal) ||
    !Array.isArray(rawJournal.entries)
  ) {
    throw new Error('Migration journal has unexpected shape.')
  }
  const entries = rawJournal.entries.filter(
    (
      entry,
    ): entry is { idx: number; version: string; when: number; tag: string; breakpoints: boolean } =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.idx === 'number' &&
      typeof entry.tag === 'string',
  )
  const slicedEntries = entries.filter((entry) => entry.idx <= maxIdx)
  if (slicedEntries.length === 0 || slicedEntries.length >= entries.length) {
    throw new Error('Historical migration slice must be a strict subset of current migrations.')
  }
  await writeFile(
    join(metaDir, '_journal.json'),
    JSON.stringify({ ...rawJournal, entries: slicedEntries }, null, 2),
  )
  await Promise.all(
    slicedEntries.map((entry) =>
      copyFile(join(migrationsFolder, `${entry.tag}.sql`), join(targetDir, `${entry.tag}.sql`)),
    ),
  )
  return rawJournal.entries.length
}

test('starts the empty workspace and preserves light/dark appearance tokens and keyboard focus', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Add project', exact: true })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Open settings' })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Hide navigation panel' })).toHaveCount(0)

    await window.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })
    await expect
      .poll(() =>
        window.evaluate(() => {
          const root = getComputedStyle(document.documentElement)
          return {
            canvas: root.getPropertyValue('--pact-canvas').trim(),
            surface: root.getPropertyValue('--pact-surface').trim(),
            text: root.getPropertyValue('--pact-text-primary').trim(),
            focus: root.getPropertyValue('--pact-focus').trim(),
          }
        }),
      )
      .toEqual({
        canvas: '#ebf5ff',
        surface: '#fafdff',
        text: '#0a0d12',
        focus: '#0069e0',
      })

    await window.getByRole('button', { name: 'Open settings' }).click()
    await expect(window.getByRole('heading', { name: 'Default session settings' })).toBeVisible()
    await window.keyboard.press('Tab')
    await expect(window.getByRole('button', { name: 'Hide navigation panel' })).toBeFocused()
    await expect
      .poll(() =>
        window
          .getByRole('button', { name: 'Hide navigation panel' })
          .evaluate((element) => getComputedStyle(element).outlineColor),
      )
      .toBe('rgb(0, 105, 224)')

    await window.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await expect
      .poll(() =>
        window.evaluate(() => {
          const root = getComputedStyle(document.documentElement)
          return {
            canvas: root.getPropertyValue('--pact-canvas').trim(),
            surface: root.getPropertyValue('--pact-surface').trim(),
            text: root.getPropertyValue('--pact-text-primary').trim(),
            focus: root.getPropertyValue('--pact-focus').trim(),
          }
        }),
      )
      .toEqual({
        canvas: '#0f1720',
        surface: '#141e28',
        text: '#f2f7fb',
        focus: '#67b1ff',
      })

    await window.setViewportSize({ width: 720, height: 900 })
    await expect
      .poll(() =>
        window.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      )
      .toBe(true)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('upgrades a closed historical SQLite database on Electron launch, creates a pre-migration backup, preserves data, and stays idempotent across restart', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui', skipDatabaseOpen: true })
  let app: ElectronApplication | undefined
  try {
    const historicalDir = join(fixture.directory, 'historical-drizzle')
    const totalCurrentMigrations = await createHistoricalMigrationsFolder(historicalDir, 120)
    const projectDir = await fixture.createProjectDirectory('legacy-upgrade-repo', true)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const messageId = randomUUID()
    const createdAt = '2026-12-08T00:00:00.000Z'

    // Create a closed schema-0120 SQLite database without running newer migrations (0121..current).
    const legacyDb = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder: historicalDir,
    })
    legacyDb.close()

    // Seed historical data directly into the closed 0120 schema using Node's built-in node:sqlite.
    const seedSqlite = new DatabaseSync(fixture.databaseFile)
    try {
      seedSqlite.prepare('UPDATE app_setup_state SET completed_at = ? WHERE id = 1').run(createdAt)
      const insertCli = seedSqlite.prepare(
        'INSERT INTO runtime_cli_paths (agent_id, executable_path, updated_at) VALUES (?, ?, ?)',
      )
      if (fixture.cliPaths.claude) {
        insertCli.run('claude', fixture.cliPaths.claude, createdAt)
      }
      insertCli.run('codex', fixture.cliPaths.codex, createdAt)
      if (fixture.cliPaths.agy) {
        insertCli.run('agy', fixture.cliPaths.agy, createdAt)
      }
      seedSqlite
        .prepare(
          'INSERT INTO default_session_settings (id, lead_agent_id, lead_model, lead_effort, lead_speed, running_message_policy, updated_at, lead_capability, permission_mode) VALUES (1, ?, NULL, NULL, ?, ?, ?, ?, ?)',
        )
        .run('codex', 'native', 'next_round', createdAt, 'write', 'native')
      seedSqlite
        .prepare(
          'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(projectId, 'Legacy Upgrade Project', projectDir, 'git', createdAt)
      seedSqlite
        .prepare(
          'INSERT INTO sessions (id, project_id, title, title_source, status, settings_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
        )
        .run(sessionId, projectId, 'Pre-upgrade Session', 'user', 'idle', createdAt, createdAt)
      seedSqlite
        .prepare(
          'INSERT INTO session_settings_revisions (session_id, revision, lead_agent_id, lead_model, lead_effort, lead_speed, lead_permission_mode, running_message_policy, created_at, lead_capability) VALUES (?, 1, ?, NULL, NULL, ?, ?, ?, ?, ?)',
        )
        .run(sessionId, 'codex', 'native', 'native', 'next_round', createdAt, 'write')
      seedSqlite
        .prepare(
          'INSERT INTO conversation_messages (id, session_id, role, agent_id, content, state, sequence, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?)',
        )
        .run(
          messageId,
          sessionId,
          'user',
          'Preserve this message across SQLite schema upgrade.',
          'complete',
          createdAt,
          createdAt,
        )
    } finally {
      seedSqlite.close()
    }

    // First Electron launch must detect pending migrations, create a pre-migration backup, upgrade, and show legacy data.
    app = await fixture.launch()
    let page = await app.firstWindow()
    await expect(
      page.getByRole('button', { name: 'Pre-upgrade Session', exact: true }),
    ).toBeVisible({ timeout: 25_000 })
    await page.getByRole('button', { name: 'Pre-upgrade Session', exact: true }).click()
    await expect(
      page.getByText('Preserve this message across SQLite schema upgrade.', { exact: true }),
    ).toBeVisible()

    const dbDir = dirname(fixture.databaseFile)
    const backupsAfterFirstLaunch = (await readdir(dbDir)).filter(
      (name) => name.includes('.before-migrate-') && name.endsWith('.sqlite'),
    )
    expect(backupsAfterFirstLaunch).toHaveLength(1)

    const readSqlite = new DatabaseSync(fixture.databaseFile, { readOnly: true })
    try {
      const applied = readSqlite.prepare('SELECT COUNT(*) as total FROM __drizzle_migrations').get()
      expect(typeof applied === 'object' && applied !== null && 'total' in applied).toBe(true)
      expect(Number(Reflect.get(Object(applied), 'total'))).toBe(totalCurrentMigrations)
      const fkViolations = readSqlite.prepare('PRAGMA foreign_key_check').all()
      expect(fkViolations).toHaveLength(0)
    } finally {
      readSqlite.close()
    }

    // Second cold restart must NOT re-migrate or create another pre-migration backup.
    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.getByRole('button', { name: 'Pre-upgrade Session', exact: true }).click()
    await expect(
      page.getByText('Preserve this message across SQLite schema upgrade.', { exact: true }),
    ).toBeVisible()

    const backupsAfterSecondLaunch = (await readdir(dbDir)).filter(
      (name) => name.includes('.before-migrate-') && name.endsWith('.sqlite'),
    )
    expect(backupsAfterSecondLaunch).toEqual(backupsAfterFirstLaunch)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
