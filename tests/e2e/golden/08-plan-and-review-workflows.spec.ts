import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function closeContextOverlay(page: Page): Promise<void> {
  const overlay = page.getByRole('dialog', { name: 'Context panel', exact: true })
  if (await overlay.isVisible()) {
    await page.getByRole('button', { name: 'Close context panel', exact: true }).click()
  }
}

async function currentCollaboration(page: Page, sessionId: string) {
  const response = await page.evaluate(async (id) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    return bridge.getConversation({ scope: 'collaboration', sessionId: id })
  }, sessionId)
  if (!response.ok || response.value.scope !== 'collaboration')
    throw new Error('Workflow unavailable')
  return response.value.view.task
}

test('/plan generates, clarifies via structured question, reviews, implements, and completes a code-review repair cycle', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'collaboration',
    claudeConversation: 'collaboration',
  })
  const directory = await fixture.createProjectDirectory('plan-review-workflow')
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Workflow Project',
      directoryPath: directory,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Plan & Review', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Plan & Review', exact: true }).click()

    const editor = page.getByRole('combobox', { name: 'Message', exact: true })
    const send = async (content: string) => {
      await closeContextOverlay(page)
      await editor.fill(content)
      await editor.press('Enter')
    }

    // 1. Unclear /plan triggers structured clarification question; answering produces approved plan v1.
    await send('/plan unclear cancellation scope')
    const questionCard = page.getByRole('region', { name: 'Collaboration questions', exact: true })
    await expect(questionCard).toBeVisible({ timeout: 30_000 })
    await questionCard.getByRole('radio', { name: 'Current request', exact: true }).check({
      force: true,
    })
    await questionCard.getByRole('button', { name: 'Send answers', exact: true }).click()

    const dockBar = page.getByRole('region', { name: 'Workflow next step', exact: true })
    await expect(dockBar.getByRole('button', { name: 'Implement plan', exact: true })).toBeEnabled({
      timeout: 45_000,
    })
    expect(await currentCollaboration(page, sessionId)).toMatchObject({
      owner: 'codex',
      status: 'ready',
      planVersion: 1,
    })

    // Open plan panel and verify plan text is readable.
    await page.getByRole('button', { name: 'Open plan', exact: true }).click()
    await expect(page.getByRole('region', { name: /Current plan|Plan source/ })).toContainText(
      'Keep cancellation with its owner.',
    )
    await closeContextOverlay(page)

    // 2. Implement plan -> request code review -> first review requests changes -> repair -> second review accepts.
    await dockBar.getByRole('button', { name: 'Implement plan', exact: true }).click()
    await expect(
      dockBar.getByRole('button', { name: 'Review code · Chief Advisor', exact: true }),
    ).toBeEnabled({ timeout: 45_000 })
    await dockBar.getByRole('button', { name: 'Review code · Chief Advisor', exact: true }).click()

    await expect(dockBar.getByRole('button', { name: 'Fix issues', exact: true })).toBeEnabled({
      timeout: 45_000,
    })
    await dockBar.getByRole('button', { name: 'Fix issues', exact: true }).click()

    await expect(
      dockBar.getByRole('button', { name: 'Review code · Chief Advisor', exact: true }),
    ).toBeEnabled({ timeout: 45_000 })
    await dockBar.getByRole('button', { name: 'Review code · Chief Advisor', exact: true }).click()

    await expect(
      page.getByText('No unresolved feedback. Cancellation and restart verified.'),
    ).toBeVisible({ timeout: 45_000 })
    await expect
      .poll(() => currentCollaboration(page, sessionId), { timeout: 15_000 })
      .toMatchObject({
        status: 'waiting',
        review: { stage: 'code_review', verdict: 'accepted' },
      })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Skill composer menu selects native Codex Skills by keyboard, previews SKILL.md, and attaches exact skill inputs', async () => {
  const skillDir = join(resolve(import.meta.dirname, '../../..'), '.pact-data')
  void skillDir
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'complete',
    codexSkills: [
      {
        name: 'release-check',
        description: 'Verify release artifacts before tagging.',
        path: '',
        scope: 'repo',
        enabled: true,
      },
    ],
  })
  const projectDir = await fixture.createProjectDirectory('skill-composer-golden')
  const skillFile = join(projectDir, '.codex', 'skills', 'release-check', 'SKILL.md')
  await mkdir(join(projectDir, '.codex', 'skills', 'release-check'), { recursive: true })
  await writeFile(skillFile, '# Release Check\n\nVerify all checksums before release.\n', 'utf8')

  // Rewrite the fixture's codexSkills path inside the generated app-server script so it points to our real SKILL.md.
  const serverScript = join(fixture.directory, 'codex-app-server-fixture.mjs')
  const { readFile } = await import('node:fs/promises')
  await writeFile(
    serverScript,
    (await readFile(serverScript, 'utf8')).replace(
      '"path":""',
      `"path":${JSON.stringify(skillFile)}`,
    ),
  )

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = new Date().toISOString()
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Skill Project',
      directoryPath: projectDir,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Skill Composer', createdAt: now },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Skill Composer', exact: true }).click()

    const editor = page.getByRole('combobox', { name: 'Message', exact: true })
    await editor.fill('/')
    const menu = page.getByRole('listbox', { name: 'Native Skills' })
    await expect(menu).toBeVisible()
    await expect(menu).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 })

    // Select Pact /plan badge via menu, then clear and select native Codex skill.
    await page.locator('#skill-pact-plan').click()
    await expect(editor.locator('[data-pact-command="plan"]')).toHaveText('pact:plan')
    await editor.fill('')
    await editor.fill('/release')
    await expect(menu).toContainText('release-check')
    await editor.press('Enter')

    // Skill chip opens SKILL.md document preview in the right panel.
    const skillChip = editor.getByRole('button', { name: /Open .* Skill release-check/u })
    await expect(skillChip).toBeVisible()
    await skillChip.click()
    await expect(page.getByText('Verify all checksums before release.')).toBeVisible()

    // Sending message delivers the exact skill binding to codex app-server.
    await editor.click()
    await page.keyboard.insertText(' Run verification now.')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible({
      timeout: 25_000,
    })
    const facts = await fixture.readCodexFacts()
    expect(facts.skillInputs?.[0]).toEqual([{ name: 'release-check', path: skillFile }])
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
