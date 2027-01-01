import { expect, type ElectronApplication, type Page } from '@playwright/test'

import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const primaryMod = process.platform === 'darwin' ? 'Meta' : 'Control'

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
