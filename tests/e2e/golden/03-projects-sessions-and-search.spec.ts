import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { agentRuns } from '../../../packages/persistence/src/schema/index.js'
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

test('enforces >5 active session Load more threshold across create/archive and isolates Session settings errors from the sidebar footer', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('pact-public', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const retiringSessionId = randomUUID()
    const coderRoleId = randomUUID()
    const baseMs = Date.parse('2026-12-20T01:00:00.000Z')
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Pact-public',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: new Date(baseMs).toISOString(),
      })
      const baseSettings = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }
      const retiringSettings = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: coderRoleId,
            slug: 'coder',
            isBuiltin: false,
            displayName: 'Coder',
            specialty: 'Implements code changes',
            capability: 'read_only' as const,
            agentId: 'claude' as const,
            model: null,
            effort: null,
            speed: 'native' as const,
            instructions: '',
            writeScope: [],
            position: 1,
          },
        ],
      }

      // Seed 3 active sessions + 2 archived sessions (active count = 3 <= 5).
      db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: 'Archive Flash Fix',
          createdAt: new Date(baseMs + 1000).toISOString(),
        },
        baseSettings,
      )
      db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: 'Lead Read-Only During Active Role',
          createdAt: new Date(baseMs + 2000).toISOString(),
        },
        baseSettings,
      )
      db.sessionRepository.create(
        {
          id: retiringSessionId,
          projectId,
          title: 'Retiring Role Session',
          createdAt: new Date(baseMs + 3000).toISOString(),
        },
        retiringSettings,
      )
      for (let i = 1; i <= 2; i++) {
        const archived = db.sessionRepository.create(
          {
            id: randomUUID(),
            projectId,
            title: `Archived Session ${i}`,
            createdAt: new Date(baseMs + (10 + i) * 1000).toISOString(),
          },
          baseSettings,
        )
        db.sessionRepository.archive(archived.session.id)
      }

      // Leave an unsettled @coder delegation run so removing @coder in Session settings triggers the real retiring-role error.
      const parentRun = db.conversationRepository.beginRun({
        sessionId: retiringSessionId,
        clientMessageId: randomUUID(),
        content: 'Delegate to coder',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      const enqueued = db.conversationRepository.enqueueRoleDelegation({
        sessionId: retiringSessionId,
        parentRunId: parentRun.run.id,
        rootUserMessageId: parentRun.run.userMessageId,
        roleSlug: 'coder',
        nativeCallId: 'coder-call-1',
        goal: 'Run coder task',
        doneCriteria: 'Done',
      })
      if (!enqueued.ok) throw new Error(`Failed to enqueue coder delegation: ${enqueued.code}`)
      db.conversationRepository.applyEvent(retiringSessionId, parentRun.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'lead-turn-1',
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(parentRun.run.id, 'settled')
      const spec = db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: enqueued.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!spec.ok) throw new Error(`Failed to start coder run: ${spec.reason}`)
      db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          nativeEffectsState: 'unknown',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
        })
        .run()
    } finally {
      db.close()
    }

    app = await fixture.launch()
    let window = await app.firstWindow()
    let nav = window.getByRole('navigation', { name: 'Projects and Sessions' })
    let loadMoreBtn = nav.getByRole('button', { name: 'Load more Sessions in Pact-public' })

    // 3 active sessions (+ 2 archived): zero Load more.
    await expect(
      nav.getByRole('button', { name: 'Retiring Role Session', exact: true }),
    ).toBeVisible()
    await expect(nav.getByRole('button', { name: 'Archive Flash Fix', exact: true })).toBeVisible()
    await expect(loadMoreBtn).toHaveCount(0)

    const createSessionInProject = async (): Promise<void> => {
      await nav.getByRole('button', { name: 'Collapse Project Pact-public', exact: true }).hover()
      await nav.getByRole('button', { name: 'New Session in Pact-public' }).click()
      await window.getByRole('button', { name: 'Create Session' }).click()
      await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()
    }

    // 4th and 5th active sessions (triggering locateSessionNavigation on the newest session):
    // must keep all 4 then all 5 sessions visible with ZERO Load more Sessions!
    await createSessionInProject()
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(4)
    await expect(loadMoreBtn).toHaveCount(0)

    await createSessionInProject()
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(5)
    await expect(loadMoreBtn).toHaveCount(0)

    // 6th active session created in-place stays visible (zero jarring collapse);
    // after a cold restart (> 5 active sessions in DB), page 1 shows 5 + Load more Sessions!
    await createSessionInProject()
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(6)
    await expect(loadMoreBtn).toHaveCount(0)

    await quitPact(app)
    app = await fixture.launch()
    window = await app.firstWindow()
    nav = window.getByRole('navigation', { name: 'Projects and Sessions' })
    loadMoreBtn = nav.getByRole('button', { name: 'Load more Sessions in Pact-public' })
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(5)
    await expect(loadMoreBtn).toBeVisible()

    // Archive 1 session back to 5 active sessions: Load more Sessions disappears cleanly!
    const newestSession = nav.locator('li[data-session-menu]').first()
    await newestSession.hover()
    await newestSession.getByRole('button', { name: /^Archive Session /u }).click()
    await expect(loadMoreBtn).toHaveCount(0, { timeout: 15_000 })
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(5)

    // Trigger real Session settings retiring-role error: right drawer shows error, left sidebar footer has ZERO alerts!
    await nav.getByRole('button', { name: 'Retiring Role Session', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Retiring Role Session' })).toBeVisible()
    await window.getByRole('button', { name: 'Session settings', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Session settings' })).toBeVisible()

    await window.getByRole('button', { name: 'Remove @coder', exact: true }).click()
    await window.getByRole('button', { name: 'Save changes', exact: true }).click()

    await expect(
      window.getByText(/retiring role.*background effects.*settle before replacing it/iu),
    ).toBeVisible({ timeout: 15_000 })
    // Left sidebar must remain completely clean (zero alerts, zero "Retry loading Sessions").
    await expect(nav.locator('..').getByRole('alert')).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'Retry loading Sessions' })).toHaveCount(0)

    // Closing Session settings clears settingsError cleanly.
    await window.getByRole('button', { name: 'Close Session settings', exact: true }).click()
    await window.getByRole('button', { name: 'Session settings', exact: true }).click()
    await expect(
      window.getByText(/retiring role.*background effects.*settle before replacing it/iu),
    ).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
