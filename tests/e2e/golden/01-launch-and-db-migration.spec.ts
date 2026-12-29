import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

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

test('initializes the single baseline SQLite database on Electron launch, preserves data across restart, and stays idempotent', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui', skipDatabaseOpen: true })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('baseline-restart-repo', true)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const messageId = randomUUID()
    const createdAt = '2026-12-08T00:00:00.000Z'

    const seededDb = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    seededDb.close()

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
        .run(projectId, 'Baseline Restart Project', projectDir, 'git', createdAt)
      seedSqlite
        .prepare(
          'INSERT INTO sessions (id, project_id, title, title_source, status, settings_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
        )
        .run(sessionId, projectId, 'Baseline Session', 'user', 'idle', createdAt, createdAt)
      seedSqlite
        .prepare(
          'INSERT INTO session_settings_revisions (session_id, revision, lead_agent_id, lead_model, lead_effort, lead_speed, lead_permission_mode, running_message_policy, created_at, lead_capability) VALUES (?, 1, ?, NULL, NULL, ?, ?, ?, ?, ?)',
        )
        .run(sessionId, 'codex', 'native', 'native', 'next_round', createdAt, 'write')
      const messageContent = 'Preserve this message across SQLite restart.'
      seedSqlite
        .prepare(
          'INSERT INTO conversation_messages (id, session_id, role, agent_id, content, content_bytes, content_chars, state, sequence, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, ?, ?)',
        )
        .run(
          messageId,
          sessionId,
          'user',
          messageContent,
          Buffer.byteLength(messageContent),
          messageContent.length,
          'complete',
          createdAt,
          createdAt,
        )
    } finally {
      seedSqlite.close()
    }

    app = await fixture.launch()
    let page = await app.firstWindow()
    await expect(page.getByRole('button', { name: 'Baseline Session', exact: true })).toBeVisible({
      timeout: 25_000,
    })
    await page.getByRole('button', { name: 'Baseline Session', exact: true }).click()
    await expect(
      page.getByText('Preserve this message across SQLite restart.', { exact: true }),
    ).toBeVisible()

    const dbDir = dirname(fixture.databaseFile)
    expect((await readdir(dbDir)).filter((name) => name.includes('.before-migrate-'))).toHaveLength(
      0,
    )

    const readSqlite = new DatabaseSync(fixture.databaseFile, { readOnly: true })
    try {
      const applied = readSqlite.prepare('SELECT COUNT(*) as total FROM __drizzle_migrations').get()
      expect(typeof applied === 'object' && applied !== null && 'total' in applied).toBe(true)
      expect(Number(Reflect.get(Object(applied), 'total'))).toBe(1)
      expect(readSqlite.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(readSqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0)
    } finally {
      readSqlite.close()
    }

    // Second cold restart stays idempotent and keeps all persisted rows intact.
    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.getByRole('button', { name: 'Baseline Session', exact: true }).click()
    await expect(
      page.getByText('Preserve this message across SQLite restart.', { exact: true }),
    ).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
