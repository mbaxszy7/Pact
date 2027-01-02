import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const primaryMod = process.platform === 'darwin' ? 'Meta' : 'Control'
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
  await expect(
    window.getByRole('button', { name: `Collapse Project ${name}`, exact: true }),
  ).toBeVisible()
  return directory
}

test('configures keyboard shortcuts with conflict replacement, persists across cold restart, and arbitrates PTY terminal vs Mod+W safely', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    let window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()

    // Seed a Project + Session so workspace shortcuts, search, and integrated PTY terminal are active.
    await addProjectViaDialog(fixture, app, window, 'shortcuts-repo')
    const newSessionBtn = window.getByRole('button', { name: 'New Session in shortcuts-repo' })
    await newSessionBtn.focus()
    await newSessionBtn.click()
    await window.getByRole('button', { name: 'Create Session' }).click()
    await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()

    // Open Settings -> Shortcuts directly via global shortcut Mod+/ (app.openShortcuts).
    await window.keyboard.press(`${primaryMod}+/`)
    await expect(window.getByTestId('shortcuts-settings-view')).toBeVisible()

    // Trigger inline conflict: assign Mod+K to Toggle left sidebar, then click Replace.
    await window.getByTestId('shortcut-record-navigation.toggleSidebar').click()
    await window.keyboard.press(`${primaryMod}+k`)
    await expect(window.getByTestId('shortcut-conflict-navigation.toggleSidebar')).toBeVisible()
    await window.getByTestId('shortcut-conflict-replace-navigation.toggleSidebar').click()
    await expect(window.getByTestId('shortcut-conflict-navigation.toggleSidebar')).toHaveCount(0)
    await expect(window.getByTestId('shortcut-record-search.toggle')).toHaveText('Unassigned')

    // Rebind Search workspace to Mod+Alt+K and switch terminal policy to Terminal first.
    await window.getByTestId('shortcut-record-search.toggle').click()
    await window.keyboard.press(`${primaryMod}+Alt+k`)
    await expect(window.getByTestId('shortcut-record-search.toggle')).toContainText(
      process.platform === 'darwin' ? '⌥⌘K' : 'Ctrl+Alt+K',
    )
    await window.getByTestId('terminal-policy-terminal-first').click()
    await expect(window.getByTestId('terminal-policy-terminal-first')).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    // Cold restart must preserve SQLite overrides and terminal policy.
    await quitPact(app)
    app = undefined
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    window = await app.firstWindow()

    // Verify live sidebar search badge shows the persisted custom binding and triggers Global Search.
    const expectedBadge = process.platform === 'darwin' ? '⌥⌘K' : 'Ctrl+Alt+K'
    await expect(window.getByTestId('sidebar-search-trigger')).toContainText(expectedBadge)
    await window.keyboard.press(`${primaryMod}+Alt+k`)
    const searchDialog = window.getByRole('dialog', { name: 'Search workspace' })
    await expect(searchDialog).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(searchDialog).toHaveCount(0)

    // Open integrated PTY terminal via Control+Backquote (works even under Terminal first!).
    await window.keyboard.press('Control+Backquote')
    const terminalToggle = window.getByRole('button', { name: 'Terminal', exact: true })
    await expect(terminalToggle).toHaveAttribute('aria-expanded', 'true')
    const xtermInput = window.locator('.xterm-helper-textarea').first()
    await expect(xtermInput).toBeAttached()
    await xtermInput.focus()

    // Under Terminal first, Mod+Alt+K inside xterm does NOT hijack focus to Global Search.
    await window.keyboard.press(`${primaryMod}+Alt+k`)
    await expect(searchDialog).toHaveCount(0)

    // Mod+/ (app.openShortcuts) always works from terminal -> switch back to Pact first.
    await window.keyboard.press(`${primaryMod}+/`)
    await expect(window.getByTestId('shortcuts-settings-view')).toBeVisible()
    await window.getByTestId('terminal-policy-pact-first').click()
    await window.getByRole('button', { name: 'Back to app' }).click()

    // Under Pact first, create a second terminal tab and verify closeTab shortcut never closes/hides main window (R01).
    const terminalPanel = window.getByRole('region', { name: 'Project Terminal', exact: true })
    await expect(terminalPanel.locator('.xterm-rows')).toBeVisible({ timeout: 20_000 })
    await terminalPanel.locator('.xterm-screen').click()
    await window.keyboard.press('Control+Shift+Backquote')
    await expect(window.getByRole('tab', { name: /Terminal 2/u })).toBeVisible()

    // Wait for the newly spawned login shell to settle at its idle prompt (!hasActiveChild) before pressing closeTab.
    await expect
      .poll(
        async () =>
          window.evaluate(async () => {
            const bridge = Reflect.get(globalThis, 'pact')
            const catalog = await bridge.getProjectCatalog()
            const pid = catalog?.ok ? catalog.value?.projects?.[0]?.id : undefined
            if (!pid) return false
            const res = await bridge.listTerminals({ projectId: pid })
            return Boolean(
              res?.ok &&
              res.value.terminals.length === 2 &&
              res.value.terminals.every(
                (term: { state: string; hasActiveChild?: boolean }) =>
                  term.state === 'running' && !term.hasActiveChild,
              ),
            )
          }),
        { timeout: 15_000 },
      )
      .toBe(true)
    await terminalPanel.locator('.xterm-screen').click()

    const closeTabChord = process.platform === 'darwin' ? 'Meta+w' : 'Control+Shift+w'
    await window.keyboard.press(closeTabChord)
    await expect(window.getByRole('tab', { name: /Terminal 2/u })).toHaveCount(0)
    // Also press raw Mod+W when no preview tab is open and verify BrowserWindow stays visible!
    await window.keyboard.press(`${primaryMod}+w`)
    const isWindowVisible = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      return Boolean(win && !win.isDestroyed() && win.isVisible())
    })
    expect(isWindowVisible).toBe(true)

    // Restore defaults in Settings -> Shortcuts and confirm sidebar Search badge returns to ⌘K / Ctrl+K.
    await window.keyboard.press(`${primaryMod}+/`)
    await expect(window.getByTestId('shortcut-record-conversation.addComment')).toContainText(
      process.platform === 'darwin' ? '⌘L' : 'Ctrl+L',
    )
    await window.getByTestId('shortcuts-restore-defaults').click()
    await expect(window.getByTestId('shortcuts-restore-defaults')).toHaveCount(0)
    await window.getByRole('button', { name: 'Back to app' }).click()
    await expect(window.getByTestId('sidebar-search-trigger')).toContainText(
      process.platform === 'darwin' ? '⌘K' : 'Ctrl+K',
    )
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('opens inline message Comment via Mod+L when text is selected and falls back to focusing Composer without selection', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'Message comment shortcut session'
    const createdAt = new Date().toISOString()
    const directoryPath = await fixture.createProjectDirectory('msg-comment-shortcut-repo')
    try {
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'msg-comment-shortcut-repo',
        directoryPath,
        kind: 'git',
        createdAt,
      })
      database.sessionRepository.create(
        { id: sessionId, projectId, title: sessionTitle, createdAt },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      const started = database.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Explain shortcuts.',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      database.conversationRepository.applyEvent(sessionId, started.run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: 'shortcut-turn',
        outputId: 'shortcut-output',
        text: 'Selecting message text lets you comment immediately via shortcut.',
      })
      database.conversationRepository.applyEvent(sessionId, started.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'shortcut-turn',
        outcome: 'completed',
      })
    } finally {
      database.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const window = await app.firstWindow()
    const sessionBtn = window.getByRole('button', { name: sessionTitle, exact: true })
    await expect(sessionBtn).toBeVisible()
    await sessionBtn.click()
    await expect(
      window.getByText('Selecting message text lets you comment immediately via shortcut.'),
    ).toBeVisible()

    // R01: Without message selection, Mod+L focuses the Composer input cleanly.
    const composerInput = window.getByRole('combobox', { name: 'Message' })
    await window.keyboard.press(`${primaryMod}+l`)
    await expect(composerInput).toBeFocused()

    // R02: Select message phrase -> floating Comment button tooltip shows shortcut -> Mod+L opens New comment editor.
    await window.evaluate(() => {
      const phrase = 'comment immediately'
      const host = [...document.querySelectorAll<HTMLElement>('[data-pact-message-content]')].find(
        (candidate) => candidate.textContent?.includes(phrase),
      )
      const span = host?.querySelector<HTMLElement>('[data-pact-projection-start]')
      const text = span?.firstChild
      if (!host || !span || !(text instanceof Text)) {
        throw new Error('Seeded assistant message projection missing.')
      }
      const start = text.data.indexOf(phrase)
      if (start < 0) throw new Error('Seeded phrase missing.')
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
      const range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, start + phrase.length)
      const selection = document.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      span.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    const commentBtn = window.getByRole('button', { name: 'Comment on selected text' })
    await expect(commentBtn).toBeVisible()
    await expect(commentBtn).toHaveAttribute(
      'title',
      expect.stringContaining(process.platform === 'darwin' ? '⌘L' : 'Ctrl+L'),
    )

    await window.keyboard.press(`${primaryMod}+l`)
    await expect(window.getByRole('heading', { name: 'New comment' })).toBeVisible()
    await expect(commentBtn).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
