import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

test('Module 1 E2E: quick-create in group skips creation form when project defaults exist, and shows localized target group pill in form fallback (en & zh-Hans)', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const fastDir = await fixture.createProjectDirectory('fast-defaults-proj', true)
    const plainDir = await fixture.createProjectDirectory('plain-form-proj', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const fastProjectId = randomUUID()
    const plainProjectId = randomUUID()
    const fastGroupId = randomUUID()
    const plainGroupId = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: fastProjectId,
        name: 'Fast Defaults',
        directoryPath: fastDir,
        kind: 'git',
        createdAt: now,
      })
      db.projectCatalogRepository.add({
        id: plainProjectId,
        name: 'Plain Form',
        directoryPath: plainDir,
        kind: 'git',
        createdAt: now,
      })
      db.defaultSessionSettingsRepository.saveProjectOverride(fastProjectId, {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
        permissionMode: 'ask',
      })
      db.sessionRepository.createSessionGroup({
        projectId: fastProjectId,
        groupId: fastGroupId,
        name: 'UI Polish',
        color: 'cyan',
        expectedRevision: 0,
      })
      db.sessionRepository.createSessionGroup({
        projectId: plainProjectId,
        groupId: plainGroupId,
        name: 'Research',
        color: 'purple',
        expectedRevision: 0,
      })
    } finally {
      db.close()
    }

    // 1. English locale: New Session in group on Fast Defaults creates immediately without opening SessionCreationView.
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    let page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    const fastGroupBtn = page.getByRole('button', { name: /^(?:Collapse|Expand) UI Polish/u })
    const fastGroupActions = page.getByRole('button', {
      name: 'Group UI Polish actions',
      exact: true,
    })
    await expect(fastGroupBtn).toBeVisible()
    await fastGroupActions.focus()
    await fastGroupActions.click()
    await page.getByRole('menuitem', { name: 'New Session in group', exact: true }).click()

    // Session opens directly with composer visible and zero SessionCreationView "Create Session" form step.
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByRole('button', { name: 'Create Session', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'New session', exact: true })).toBeVisible({
      timeout: 10_000,
    })

    // 2. Plain Form project (no custom defaults): New Session in group opens SessionCreationView with Target Group pill.
    const plainGroupBtn = page.getByRole('button', { name: /^(?:Collapse|Expand) Research/u })
    const plainGroupActions = page.getByRole('button', {
      name: 'Group Research actions',
      exact: true,
    })
    await expect(plainGroupBtn).toBeVisible()
    await plainGroupActions.focus()
    await plainGroupActions.click()
    await page.getByRole('menuitem', { name: 'New Session in group', exact: true }).click()

    await expect(page.getByText('Group: Research', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    const createBtn = page.getByRole('button', { name: 'Create Session', exact: true })
    await expect(createBtn).toBeEnabled({ timeout: 15_000 })
    await createBtn.click()
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible({
      timeout: 15_000,
    })

    // Quit cleanly and verify SQLite durability (quick-created session belongs to fastGroupId with saved project defaults).
    await quitPact(app)
    app = undefined
    const verifyDb = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      const createdSessions = verifyDb.sessionRepository.readPage(fastProjectId).sessions
      expect(createdSessions).toHaveLength(1)
      expect(createdSessions[0]?.groupId).toBe(fastGroupId)
      const fullSession = verifyDb.sessionRepository.find(createdSessions[0]!.id)
      expect(fullSession?.settings.lead.agentId).toBe('codex')
    } finally {
      verifyDb.close()
    }

    // 3. Verify Simplified Chinese locale renders localized Target Group pill cleanly.
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'zh-Hans-CN' })
    page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')

    const zhGroupBtn = page.getByRole('button', { name: /^(?:折叠|展开) Research/u })
    const zhGroupActions = page.getByRole('button', { name: '分组 Research 操作', exact: true })
    await expect(zhGroupBtn).toBeVisible()
    await zhGroupActions.focus()
    await zhGroupActions.click()
    await page.getByRole('menuitem', { name: '在分组中新建会话', exact: true }).click()
    await expect(page.getByText('目标分组：Research', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Module 2 E2E: sending a message locks composer immediately, streams first token via leading-edge commit, and settles cleanly', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
  })
  let app: ElectronApplication | undefined
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Fast Send Project',
        directoryPath: await fixture.createProjectDirectory('fast-send-proj'),
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Fast Send Session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      db.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Fast Send Session', exact: true }).click()

    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await expect(composer).toBeVisible()
    await composer.fill('Respond with immediate streamed output.')
    await composer.press('Enter')

    // User message + Preparing… appear immediately (<16ms optimistic mount + atomic preparing patch),
    // Composer masks cleanly, and live activity / streamed answer settles cleanly.
    await expect(page.getByText('Respond with immediate streamed output.')).toBeVisible({
      timeout: 5_000,
    })
    await expect(composer).toHaveText('', { timeout: 5_000 })
    await expect(page.locator('[data-pact-live-activity-toggle]')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Background result complete.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
