import { expect, type ElectronApplication } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { LEAD_ROLE_ID, MAX_ROLE_INSTRUCTIONS_BYTES } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

test('persists Lead Agent Markdown instructions across App Defaults, new Session inheritance, full-height subview editing, Codex mid-session thread/inject_items update, and explicit clear', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'complete',
    claudeConversation: 'complete',
  })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('lead-instructions-proj', true)
    const projectId = randomUUID()
    const now = new Date().toISOString()
    const seedDb = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      seedDb.projectCatalogRepository.add({
        id: projectId,
        name: 'lead-instructions-proj',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: now,
      })
    } finally {
      seedDb.close()
    }

    const appV1 = '### App Rule V1\n- Prefer `@advisor` first'
    const sessionV2 = '### Session Rule V2\n- Run `pnpm check`'

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    // 1. Configure Lead Agent Markdown instructions in App Default Session Settings + verify Write | Preview.
    await page.getByRole('button', { name: /^(?:Open settings|Settings\b)/u }).click()
    await expect(page.getByRole('heading', { name: 'Default session settings' })).toBeVisible({
      timeout: 15_000,
    })
    await page.getByRole('combobox', { name: 'Lead Agent CLI' }).selectOption('codex')
    const defaultTextarea = page.getByRole('textbox', {
      name: 'Instructions (Markdown)',
      exact: true,
    })
    await defaultTextarea.fill(appV1)
    await page.locator('[data-pact-lead-instructions-mode="preview"]').click()
    await expect(page.getByRole('heading', { name: 'App Rule V1', level: 3 })).toBeVisible()
    await expect(page.locator('[data-pact-lead-instructions-preview] code')).toHaveText('@advisor')
    await page.locator('[data-pact-lead-instructions-mode="write"]').click()

    const saveDefaults = page.getByRole('button', { name: 'Save defaults', exact: true })
    await expect(saveDefaults).toBeEnabled()
    await saveDefaults.click()
    await expect(saveDefaults).toBeDisabled({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Back to app', exact: true }).click()

    // 2. Create a new Session on the seeded project and verify inherited Lead instructions.
    const projectRow = page.getByRole('button', {
      name: 'Collapse Project lead-instructions-proj',
      exact: true,
    })
    await expect(projectRow).toBeVisible()
    await projectRow.hover()
    await page.getByRole('button', { name: 'New Session in lead-instructions-proj' }).click()
    await page.getByRole('button', { name: /Customize this Session/i }).click()
    const creationTextarea = page.getByRole('textbox', {
      name: 'Instructions (Markdown)',
      exact: true,
    })
    await expect(creationTextarea).toHaveValue(appV1, { timeout: 15_000 })
    const createSessionBtn = page.getByRole('button', { name: 'Create Session', exact: true })
    await expect(createSessionBtn).toBeEnabled({ timeout: 15_000 })
    await createSessionBtn.click()

    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await expect(composer).toBeVisible({ timeout: 15_000 })

    // 3. Turn 1 on Codex Lead establishes the persistent thread with V1 instructions.
    await composer.fill('Run turn 1')
    await composer.press('Enter')
    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toHaveCount(1, {
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0, {
      timeout: 15_000,
    })

    // 4. Open Inspector Session settings -> expand full-height subview -> verify >16 KiB blocks Save,
    //    then edit to V2, verify Preview in subview, Done, Save changes.
    await page.locator('[data-pact-role-strip-trigger]').click()
    await page.locator('[data-pact-composer-switch-cli]').click()
    await expect(page.getByRole('heading', { name: 'Session settings', exact: true })).toBeVisible({
      timeout: 15_000,
    })
    await page.locator('[data-pact-lead-instructions-expand="true"]').click()
    const subviewTextarea = page.getByRole('textbox', {
      name: 'Lead instructions',
      exact: true,
    })
    await expect(subviewTextarea).toHaveValue(appV1)

    await subviewTextarea.fill('x'.repeat(MAX_ROLE_INSTRUCTIONS_BYTES + 128))
    await expect(page.getByRole('alert')).toContainText('16 KiB')
    await page.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled()

    await page.locator('[data-pact-lead-instructions-expand="true"]').click()
    await subviewTextarea.fill(sessionV2)
    await page.locator('[data-pact-lead-instructions-mode="preview"]').click()
    await expect(page.getByRole('heading', { name: 'Session Rule V2', level: 3 })).toBeVisible()
    await page.getByRole('button', { name: 'Done', exact: true }).click()

    const saveChanges = page.getByRole('button', { name: 'Save changes', exact: true })
    await expect(saveChanges).toBeEnabled()
    await saveChanges.click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    // 5. Turn 2 triggers thread/inject_items with V2 on the existing Codex thread.
    await composer.fill('Run turn 2')
    await composer.press('Enter')
    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toHaveCount(2, {
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0, {
      timeout: 15_000,
    })

    // 6. Re-open Session settings -> subview Clear -> Done -> Save changes (explicit "") -> Turn 3.
    await page.locator('[data-pact-role-strip-trigger]').click()
    await page.locator('[data-pact-composer-switch-cli]').click()
    await expect(page.getByRole('heading', { name: 'Session settings', exact: true })).toBeVisible({
      timeout: 15_000,
    })
    await page.locator('[data-pact-lead-instructions-expand="true"]').click()
    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    await page.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(saveChanges).toBeEnabled()
    await saveChanges.click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    await composer.fill('Run turn 3')
    await composer.press('Enter')
    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toHaveCount(3, {
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0, {
      timeout: 15_000,
    })

    // 7. Quit cleanly and verify physical SQLite + Codex rollout JSONL durability.
    await quitPact(app)
    app = undefined

    const verifyDb = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      const appDefaults = verifyDb.defaultSessionSettingsRepository.read()
      expect(appDefaults?.settings.lead.instructions).toBe(appV1)

      const sessions = verifyDb.sessionRepository.readPage(projectId).sessions
      expect(sessions).toHaveLength(1)
      const sessionId = sessions[0]!.id
      const fullSession = verifyDb.sessionRepository.find(sessionId)
      expect(fullSession?.settings.lead.instructions).toBe('')
      expect(fullSession?.settingsRevision).toBeGreaterThanOrEqual(3)

      expect(
        verifyDb.conversationRepository.getDeliveredInstructionsSha256(sessionId, LEAD_ROLE_ID),
      ).toBe(sha256Hex(''))
    } finally {
      verifyDb.close()
    }

    const codexStateRaw = await readFile(
      join(fixture.directory, 'codex-app-server-state.json'),
      'utf8',
    )
    const codexState: unknown = JSON.parse(codexStateRaw)
    if (typeof codexState !== 'object' || codexState === null) {
      throw new Error('Unexpected codex-app-server-state.json payload')
    }
    const methods: unknown = Reflect.get(codexState, 'methods')
    expect(Array.isArray(methods) && methods.includes('thread/inject_items')).toBe(true)
    const threads: unknown = Reflect.get(codexState, 'threads')
    const fixtureThread: unknown =
      typeof threads === 'object' && threads !== null
        ? Reflect.get(threads, 'fixture-thread')
        : undefined
    const rolloutPath: unknown =
      typeof fixtureThread === 'object' && fixtureThread !== null
        ? Reflect.get(fixtureThread, 'path')
        : undefined
    expect(typeof rolloutPath).toBe('string')
    if (typeof rolloutPath !== 'string') {
      throw new Error('Missing fixture-thread rollout path')
    }
    const rolloutJsonl = await readFile(rolloutPath, 'utf8')
    expect(rolloutJsonl).toContain('<lead_instructions>')
    expect(rolloutJsonl).toContain('### Session Rule V2')
    expect(rolloutJsonl).toContain('User-configured Lead instructions have been cleared.')
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
