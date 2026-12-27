import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const SCREENSHOTS_DIR = process.env.PACT_CAPTURE_SCREENSHOTS_DIR

function manifestHash(entries: ReadonlyArray<readonly [string, string]>): string {
  const manifest = entries
    .toSorted(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))
    .map(
      ([path, content]) =>
        [
          path,
          Buffer.byteLength(content),
          createHash('sha256').update(content).digest('hex'),
        ] as const,
    )
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
}

async function setLocaleAndTheme(
  page: Page,
  locale: 'en' | 'zh-Hans',
  theme: 'light' | 'dark',
): Promise<void> {
  await page.evaluate(
    async ({ nextLocale, nextTheme }) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      await bridge.updateLocaleSettings({ preference: nextLocale })
      const current = await bridge.getAppearanceSettings()
      if (current.ok && current.value.requested.theme !== nextTheme) {
        await bridge.updateAppearanceSettings({
          expectedRevision: current.value.requested.revision,
          theme: nextTheme,
        })
      }
    },
    { nextLocale: locale, nextTheme: theme },
  )
  await expect.poll(async () => page.evaluate(() => document.documentElement.lang)).toBe(locale)
}

async function maybeCapture(page: Page, filename: string): Promise<void> {
  if (!SCREENSHOTS_DIR) return
  await mkdir(SCREENSHOTS_DIR, { recursive: true })
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(SCREENSHOTS_DIR, filename) })
}

test('Universal Skills end-to-end: App Settings, Project Defaults, Composer /, ContextInspector, Work Log & Proposal Confirmation', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  const projectDir = await fixture.createProjectDirectory('skills-demo')
  const projectSkillDir = join(projectDir, '.agents', 'skills', 'browser-check')
  await mkdir(join(projectSkillDir, 'references'), { recursive: true })
  await mkdir(join(projectSkillDir, 'scripts'), { recursive: true })
  const browserCheckMd = [
    '---',
    'name: browser-check',
    'description: Verify responsive layouts and console errors with Playwright.',
    '---',
    '# Browser Check',
    '',
    'Inspect key desktop breakpoints and report layout issues.',
    '',
  ].join('\n')
  const breakpointsMd = '# Breakpoints\n- Wide >= 1280px\n- Compact 960px\n'
  const checkScript = 'console.log("ok")\n'
  await writeFile(join(projectSkillDir, 'SKILL.md'), browserCheckMd, 'utf8')
  await writeFile(join(projectSkillDir, 'references', 'breakpoints.md'), breakpointsMd, 'utf8')
  await writeFile(join(projectSkillDir, 'scripts', 'check.mjs'), checkScript, 'utf8')

  // Seed one pre-existing Global skill 'ui-review' so the pending 'update' proposal shows a real +/- diff
  const userDataDir = dirname(fixture.databaseFile)
  const uiReviewDir = join(userDataDir, 'skills', 'ui-review')
  await mkdir(uiReviewDir, { recursive: true })
  const uiReviewCurrentMd = [
    '---',
    'name: ui-review',
    'description: Review layout hierarchy and contrast tokens.',
    '---',
    '# UI Review',
    '',
    'Check light porcelain tokens.',
    '',
  ].join('\n')
  await writeFile(join(uiReviewDir, 'SKILL.md'), uiReviewCurrentMd, 'utf8')
  const uiReviewCurrentHash = manifestHash([['SKILL.md', uiReviewCurrentMd]])
  const uiReviewProposedMd = [
    '---',
    'name: ui-review',
    'description: Review layout hierarchy, contrast tokens, and bilingual copy.',
    '---',
    '# UI Review',
    '',
    'Check light and dark porcelain tokens.',
    'Verify focus rings and bilingual parity.',
    '',
  ].join('\n')
  const uiReviewProposedHash = manifestHash([['SKILL.md', uiReviewProposedMd]])

  const database = await PactDatabase.open({
    filePath: fixture.databaseFile,
    migrationsFolder: resolve(import.meta.dirname, '../../../packages/persistence/drizzle'),
  })
  const now = '2026-12-27T00:00:00.000Z'
  const projectId = randomUUID()
  const sessionId = randomUUID()

  database.projectCatalogRepository.add({
    id: projectId,
    name: 'Pact Demo',
    directoryPath: projectDir,
    kind: 'directory',
    createdAt: now,
  })
  database.sessionRepository.create(
    { id: sessionId, projectId, title: 'Universal Skills Demo', createdAt: now },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )

  const seededRun = database.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content: 'Audit desktop layout and propose an update to ui-atelier.',
    agentId: 'codex',
    roleId: LEAD_ROLE_ID,
    roleSlug: 'lead',
    roleDisplayName: 'Lead',
    roleCapability: 'write',
    rolePersistence: 'persistent',
    turnWriteAccess: 'write',
    settingsRevision: 1,
    model: null,
    effort: null,
    commentIds: [],
    expectedCommentsRevision: 0,
  }).run
  const browserCheckHash = manifestHash([
    ['SKILL.md', browserCheckMd],
    ['references/breakpoints.md', breakpointsMd],
    ['scripts/check.mjs', checkScript],
  ])
  database.conversationRepository.applyEvent(sessionId, seededRun.id, {
    type: 'session.started',
    agentId: 'codex',
    nativeSessionId: `native-lead-${sessionId.slice(0, 8)}`,
  })
  database.conversationRepository.applyEvent(sessionId, seededRun.id, {
    type: 'turn.started',
    agentId: 'codex',
    turnId: 'turn-seeded-1',
  })
  database.conversationRepository.applyEvent(sessionId, seededRun.id, {
    type: 'tool.completed',
    agentId: 'codex',
    turnId: 'turn-seeded-1',
    toolCallId: `pact-skill:project:browser-check:${browserCheckHash}`,
    toolName: 'pact:skill_loaded',
    title: 'browser-check',
    detail: JSON.stringify({
      scope: 'project',
      name: 'browser-check',
      skillId: 'project:browser-check',
      contentHash: browserCheckHash,
    }),
    outcome: 'completed',
  })
  database.conversationRepository.applyEvent(sessionId, seededRun.id, {
    type: 'text.completed',
    agentId: 'codex',
    turnId: 'turn-seeded-1',
    outputId: 'out-seeded-1',
    text: 'I loaded browser-check and staged a proposed update to ui-atelier for your review.',
  })
  database.conversationRepository.applyEvent(sessionId, seededRun.id, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId: 'turn-seeded-1',
    outcome: 'completed',
  })
  database.conversationRepository.recordNativeEffects(seededRun.id, 'settled')
  const proposal = database.pactSkillsRepository.createOrGetIdempotent({
    sessionId,
    runId: seededRun.id,
    nativeCallId: 'e2e-proposal-1',
    operation: 'update',
    scope: 'global',
    name: 'ui-review',
    expectedHash: uiReviewCurrentHash,
    proposedHash: uiReviewProposedHash,
    proposedContent: uiReviewProposedMd,
    requestHash: createHash('sha256').update('e2e-proposal-1').digest('hex'),
  })
  database.close()

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1360, height: 860 })
    await setLocaleAndTheme(page, 'en', 'light')

    // 1. App Settings -> Skills: create Global skill via centered modal
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Skills', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Skills', exact: true })).toBeVisible()
    // Must never hardcode 3 CLI names in settings subtitle
    await expect(page.getByText(/all enabled Agent CLIs/i)).toBeVisible()

    await page.getByRole('button', { name: 'Add skill', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('tab', { name: 'Blank template', exact: true }).click()
    await page.getByLabel(/Skill name/i).fill('ui-atelier')
    await page
      .getByLabel(/^Description/i)
      .fill('Audit visual hierarchy, tokens, and contrast calmly.')
    await page
      .getByLabel(/Instructions \(Markdown\)/i)
      .fill('# UI Atelier\n\nCheck light and dark porcelain tokens.\n')
    await maybeCapture(page, '01-settings-add-modal-en-light.png')
    await page.getByRole('button', { name: 'Create skill', exact: true }).click()
    await expect(page.getByText('ui-atelier', { exact: true })).toBeVisible()
    await maybeCapture(page, '02-settings-skills-en-light.png')

    // Verify zh-Hans Light & Dark on App Settings -> Skills
    await setLocaleAndTheme(page, 'zh-Hans', 'light')
    await expect(page.getByRole('heading', { name: '技能', exact: true })).toBeVisible()
    await maybeCapture(page, '03-settings-skills-zh-light.png')

    await setLocaleAndTheme(page, 'zh-Hans', 'dark')
    await maybeCapture(page, '04-settings-skills-zh-dark.png')
    await setLocaleAndTheme(page, 'en', 'light')

    // 2. Return to workspace -> Project Defaults -> approve project skill & pin skill on Lead
    await page.getByRole('button', { name: 'Back to app', exact: true }).click()
    const projectMenuContainer = page.locator(`[data-project-menu="${projectId}"]`)
    await expect(projectMenuContainer).toBeVisible()
    await projectMenuContainer.hover()
    const projectMoreButton = projectMenuContainer
      .getByRole('button', { name: /More actions for Project|Project actions/i })
      .first()
    if (await projectMoreButton.isVisible()) {
      await projectMoreButton.click()
    } else {
      await projectMenuContainer.click({ button: 'right' })
    }
    await page.getByRole('menuitem', { name: /Project defaults/i }).click()
    await expect(page.getByText('browser-check', { exact: true })).toBeVisible()
    await expect(page.getByText('Review needed', { exact: true })).toBeVisible()
    await maybeCapture(page, '05-project-defaults-en-light.png')

    // Approve browser-check via centered preview modal
    await page.getByRole('button', { name: 'Review', exact: true }).first().click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('button', { name: 'Approve skill', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('Review needed', { exact: true })).toHaveCount(0)

    // Switch to custom project defaults so Lead Role Editor exposes Pin skill, pin ui-atelier & save
    await page.getByRole('button', { name: /Custom for this project/i }).click()
    await page.getByRole('button', { name: 'Pin skill', exact: true }).first().click()
    await page
      .getByRole('button', { name: /ui-atelier/i })
      .first()
      .click()
    await page.getByRole('button', { name: 'Save', exact: true }).first().click()

    await setLocaleAndTheme(page, 'zh-Hans', 'dark')
    await maybeCapture(page, '06-project-defaults-zh-dark.png')
    await setLocaleAndTheme(page, 'en', 'light')

    // 3. Open Session -> inspect Work Log 'Loaded skill · browser-check' + SkillProposalCard + Composer '/' + ContextInspector
    await page.getByRole('button', { name: 'Universal Skills Demo', exact: true }).click()
    await expect(page.locator(`[data-pact-skill-proposal-id="${proposal.id}"]`)).toBeVisible()
    // Expand work log if collapsed or check visible Loaded skill button
    const loadedSkillBtn = page.getByRole('button', { name: /Loaded skill.*browser-check/i })
    if (!(await loadedSkillBtn.isVisible())) {
      const workLogToggle = page.getByRole('button', { name: /1 step|step|steps/i }).first()
      if (await workLogToggle.isVisible()) await workLogToggle.click()
    }
    await expect(loadedSkillBtn).toBeVisible()
    await maybeCapture(page, '10-chat-worklog-and-proposal-en-light.png')

    // Click quiet Loaded skill Work Log row -> opens ContextInspector SkillDocumentPanel
    await loadedSkillBtn.click()
    await expect(page.getByText(/executable scripts/i)).toBeVisible()
    await page.getByRole('tab', { name: 'references/breakpoints.md', exact: true }).click()
    await expect(page.getByRole('region', { name: 'Skill document' })).toContainText(
      'Wide >= 1280px',
    )
    await maybeCapture(page, '08-inspector-skill-en-light.png')

    await setLocaleAndTheme(page, 'zh-Hans', 'dark')
    await maybeCapture(page, '09-inspector-skill-zh-dark.png')
    await setLocaleAndTheme(page, 'en', 'light')

    // Test Composer '/' 3-group picker
    const composer = page
      .getByRole('combobox', { name: 'Message' })
      .or(page.getByRole('textbox'))
      .first()
    await composer.click()
    await composer.type('/bro')
    const slashMenu = page.getByRole('listbox')
    await expect(slashMenu).toBeVisible()
    await expect(slashMenu.getByText(/Universal skills/i)).toBeVisible()
    await expect(slashMenu.getByRole('option', { name: /browser-check/i })).toBeVisible()
    await maybeCapture(page, '07-composer-slash-en-light.png')
    await slashMenu.getByRole('option', { name: /browser-check/i }).click()

    // Test Proposal Diff Modal + Reject
    await page.getByRole('button', { name: 'View details', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByText(/Verify focus rings/u)).toBeVisible()
    await maybeCapture(page, '11-proposal-modal-en-light.png')

    await setLocaleAndTheme(page, 'zh-Hans', 'dark')
    await maybeCapture(page, '12-proposal-modal-zh-dark.png')

    await page.getByRole('button', { name: '拒绝', exact: true }).last().click()
    await expect(page.getByText('已拒绝', { exact: true })).toBeVisible()

    // R01: Zero native CLI global directories touched in isolated CLI homes
    expect(existsSync(join(fixture.claudeHome, 'skills'))).toBe(false)
    expect(existsSync(join(fixture.codexHome, 'skills'))).toBe(false)
    expect(existsSync(join(fixture.geminiHome, 'config', 'skills'))).toBe(false)

    // Verify user-data global skill file was persisted cleanly
    const globalSkillPath = join(userDataDir, 'skills', 'ui-atelier', 'SKILL.md')
    expect(readFileSync(globalSkillPath, 'utf8')).toContain('# UI Atelier')
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
