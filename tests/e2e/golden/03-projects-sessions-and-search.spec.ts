import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function addProjectViaDialog(
  fixture: RuntimeFixture,
  app: ElectronApplication,
  window: Page,
  name: string,
): Promise<string> {
  const directory = await fixture.createProjectDirectory(name)
  await app.evaluate(({ dialog }, directoryPath) => {
    Reflect.set(dialog, 'showOpenDialog', async () => ({
      canceled: false,
      filePaths: [directoryPath],
    }))
  }, directory)
  await window.getByRole('button', { name: 'Add project', exact: true }).click()
  const projectRow = window.getByRole('button', { name: `Collapse Project ${name}`, exact: true })
  await expect(projectRow).toBeVisible()
  await expect(projectRow).toHaveText(name)
  return directory
}

test('adds, collapses, archives, restores, and re-adds Projects and Sessions across cold restart', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    let window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()

    const firstDir = await addProjectViaDialog(fixture, app, window, 'project-alpha')
    await addProjectViaDialog(fixture, app, window, 'project-beta')

    // Collapse & expand project row cleanly.
    const alphaRow = window.getByRole('button', {
      name: /^(?:Collapse|Expand) Project project-alpha$/,
    })
    await alphaRow.click()
    await expect(alphaRow).toHaveAttribute('aria-expanded', 'false')
    await alphaRow.click()
    await expect(alphaRow).toHaveAttribute('aria-expanded', 'true')

    // Create a Session in project-beta while preserving project context (hover reveals row actions).
    await window.getByRole('button', { name: 'Collapse Project project-beta', exact: true }).hover()
    await window.getByRole('button', { name: 'New Session in project-beta' }).click()
    await expect(window.getByText(/Session in project-beta/)).toBeVisible()
    await window.getByRole('button', { name: 'Create Session' }).click()
    await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()

    // Pin session from session actions menu and confirm pin state survives cold restart.
    const sessionRow = window.getByRole('button', { name: 'New session', exact: true })
    await sessionRow.hover()
    await window.getByRole('button', { name: 'Session New session actions', exact: true }).click()
    await window.getByRole('menuitem', { name: 'Pin', exact: true }).click()

    await quitPact(app)
    app = await fixture.launch()
    window = await app.firstWindow()
    const restoredSession = window.getByRole('button', { name: 'New session', exact: true })
    await expect(restoredSession).toBeVisible()
    await restoredSession.hover()
    await window.getByRole('button', { name: 'Session New session actions', exact: true }).click()
    await expect(window.getByRole('menuitem', { name: 'Unpin', exact: true })).toBeVisible()
    await window.keyboard.press('Escape')
    await restoredSession.click()
    await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()

    // Archive Session and undo via archive notice.
    await restoredSession.hover()
    await window.getByRole('button', { name: 'Archive Session New session' }).click()
    await expect(restoredSession).toHaveCount(0)
    const archiveNotice = window.getByRole('region', { name: 'Archive results', exact: true })
    await expect(archiveNotice).toBeVisible()
    await archiveNotice.getByRole('button', { name: 'View', exact: true }).click()
    await archiveNotice
      .getByRole('button', { name: 'Undo archive of New session', exact: true })
      .click()
    await expect(window.getByRole('button', { name: 'New session', exact: true })).toBeVisible()

    // Archive project-alpha, undo, archive again, and re-add from same directory.
    const alphaRestored = window.getByRole('button', {
      name: 'Collapse Project project-alpha',
      exact: true,
    })
    const alphaMenuTrigger = window.getByRole('button', {
      name: 'Project project-alpha actions',
      exact: true,
    })
    await alphaRestored.hover()
    await alphaMenuTrigger.click()
    await window.getByRole('menuitem', { name: 'Archive Project', exact: true }).click()
    await expect(alphaRestored).toHaveCount(0)
    await archiveNotice.getByRole('button', { name: 'View', exact: true }).click()
    await archiveNotice
      .getByRole('button', { name: 'Undo archive of project-alpha', exact: true })
      .click()
    await expect(alphaRestored).toBeVisible()

    await alphaRestored.hover()
    await alphaMenuTrigger.click()
    await window.getByRole('menuitem', { name: 'Archive Project', exact: true }).click()
    await window.getByRole('button', { name: 'Dismiss completed archive results' }).click()
    await app.evaluate(({ dialog }, directoryPath) => {
      Reflect.set(dialog, 'showOpenDialog', async () => ({
        canceled: false,
        filePaths: [directoryPath],
      }))
    }, firstDir)
    await window.getByRole('button', { name: 'Add project', exact: true }).click()
    await expect(alphaRestored).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('global workspace search locates sessions and historical messages across projects via Cmd/Ctrl+K', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('search-workspace', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const targetSessionId = randomUUID()
    const otherSessionId = randomUUID()
    const now = new Date().toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Search Workspace',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: now,
      })
      const settings = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }
      db.sessionRepository.create(
        { id: targetSessionId, projectId, title: 'Auth Token Audit', createdAt: now },
        settings,
      )
      db.sessionRepository.create(
        { id: otherSessionId, projectId, title: 'Landing Page Polish', createdAt: now },
        settings,
      )
      const started = db.conversationRepository.beginRun({
        sessionId: targetSessionId,
        clientMessageId: randomUUID(),
        content: 'Investigate X25519 handshake nonce replay window',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      db.conversationRepository.applyEvent(targetSessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: 'search-turn-1',
        outputId: 'search-out-1',
        text: 'Confirmed unique-token-94721 replay window guard is enforced.',
      })
      db.conversationRepository.applyEvent(targetSessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'search-turn-1',
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(started.run.id, 'settled')
    } finally {
      db.close()
    }

    app = await fixture.launch()
    const window = await app.firstWindow()
    await window.getByRole('button', { name: 'Landing Page Polish', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Landing Page Polish' })).toBeVisible()

    // Open global search using keyboard shortcut (focus main window first so macOS Electron receives Cmd+K)
    // and jump straight to the matching message in the other session.
    await window.bringToFront()
    await window.getByRole('heading', { name: 'Landing Page Polish' }).click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    const searchInput = window.getByRole('combobox', {
      name: 'Search sessions, messages, or files',
    })
    await expect(searchInput).toBeVisible()
    await searchInput.fill('unique-token-94721')

    const resultsList = window.getByLabel('Search results')
    await expect(resultsList).toContainText('unique-token-94721', { timeout: 15_000 })
    await resultsList.getByRole('option').first().click()

    await expect(window.getByRole('heading', { name: 'Auth Token Audit' })).toBeVisible()
    await expect(
      window.getByText('Confirmed unique-token-94721 replay window guard is enforced.'),
    ).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
