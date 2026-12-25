import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function readProofText(filePath: string): Promise<string> {
  const bytes = await readFile(filePath).catch(() => undefined)
  if (!bytes) return ''
  // Windows PowerShell 5.1 writes `>` redirection output as UTF-16LE with a BOM.
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString('utf16le')
  }
  return bytes.toString('utf8')
}

test('built-in Terminal opens, executes a real shell command, closes cleanly with zero orphan exit notice, and saves & runs Project Scripts', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('terminal-scripts-e2e', true)
    const otherProjectDir = await fixture.createProjectDirectory('terminal-other-project', true)
    await writeFile(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'terminal-scripts-e2e',
        scripts: { hello: 'echo PACT_PKG_SCRIPT_OK' },
      }),
      'utf8',
    )
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const otherProjectId = randomUUID()
    const sessionId = randomUUID()
    const otherSessionId = randomUUID()
    const now = new Date().toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Terminal Project',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: now,
      })
      db.projectCatalogRepository.add({
        id: otherProjectId,
        name: 'Other Project',
        directoryPath: otherProjectDir,
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Terminal Session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      db.sessionRepository.create(
        { id: otherSessionId, projectId: otherProjectId, title: 'Other Session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      db.close()
    }

    app = await fixture.launch()
    let page = await app.firstWindow()
    await page.getByRole('button', { name: 'Terminal Session', exact: true }).click()

    // 1a. Rapid double-toggle mid-open animation (R01): panel must collapse cleanly to hidden, never stuck visible + inert.
    const terminalToggle = page.getByRole('button', { name: 'Terminal', exact: true })
    await expect(terminalToggle).toBeVisible()
    await terminalToggle.click()
    await page.waitForTimeout(40)
    await terminalToggle.click()
    const terminalPanel = page.getByRole('region', { name: 'Project Terminal', exact: true })
    await expect(terminalPanel).toBeHidden({ timeout: 5_000 })

    // 1b. Re-open Project Terminal panel and verify live DOM xterm mount (connected open, normal letterSpacing, non-inert).
    await terminalToggle.click()
    await expect(terminalPanel).toBeVisible({ timeout: 20_000 })
    await expect(terminalPanel).not.toHaveAttribute('inert', '')

    // Wait for the real PTY shell to start and render xterm rows in live DOM.
    const markerFile = join(projectDir, 'terminal-proof.txt')
    let terminalInfo: { id: string; inputEpoch: number } | undefined
    await expect
      .poll(
        async () => {
          const found = await page.evaluate(async (pid) => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            const res = await bridge.listTerminals({ projectId: pid })
            if (
              res.ok &&
              res.value.terminals.length > 0 &&
              res.value.terminals[0]!.state === 'running'
            ) {
              return {
                id: res.value.terminals[0]!.id,
                inputEpoch: res.value.terminals[0]!.inputEpoch,
              }
            }
            return null
          }, projectId)
          if (found) terminalInfo = found
          return found !== null
        },
        { timeout: 20_000 },
      )
      .toBe(true)
    if (!terminalInfo) throw new Error('Built-in terminal did not reach running state')

    const xtermRows = terminalPanel.locator('.xterm-rows')
    await expect(xtermRows).toBeVisible({ timeout: 20_000 })
    const letterSpacingPx = await xtermRows.evaluate((el) => {
      const raw = getComputedStyle(el).letterSpacing
      return raw === 'normal' ? 0 : Number.parseFloat(raw)
    })
    expect(Math.abs(letterSpacingPx)).toBeLessThan(3)

    // Focus the live xterm viewport and type a real keyboard command into the PTY shell (R06).
    await terminalPanel.locator('.xterm-screen').click()
    await page.keyboard.type('echo PACT_TERM_LIVE_OK > terminal-proof.txt')
    await page.keyboard.press('Enter')

    await expect
      .poll(async () => readProofText(markerFile), { timeout: 20_000 })
      .toContain('PACT_TERM_LIVE_OK')

    // Warm rapid double-toggle on an already-mounted running TerminalPanel (R01 mounted collapse path).
    await terminalToggle.click()
    await expect(terminalPanel).toBeHidden({ timeout: 5_000 })
    await terminalToggle.click()
    await page.waitForTimeout(40)
    await terminalToggle.click()
    await expect(terminalPanel).toBeHidden({ timeout: 5_000 })
    await terminalToggle.click()
    await expect(terminalPanel).toBeVisible({ timeout: 10_000 })
    await expect(terminalPanel).not.toHaveAttribute('inert', '')

    // 1c. Switching to another Project's session must immediately remove Project A's terminal panel (R03),
    // and switching back must restore Project A's open terminal cleanly.
    await page.getByRole('button', { name: 'Other Session', exact: true }).click()
    await expect(terminalPanel).toHaveCount(0, { timeout: 5_000 })

    await page.getByRole('button', { name: 'Terminal Session', exact: true }).click()
    await expect(terminalPanel).toBeVisible({ timeout: 10_000 })
    await expect(terminalPanel).not.toHaveAttribute('inert', '')
    await expect(terminalPanel.locator('.xterm-rows')).toBeVisible({ timeout: 10_000 })

    // 2. Save a Project Script through the real Project commands UI modal and execute it from the toolbar.
    await page.locator('[data-project-scripts-empty]').click()
    const modal = page.locator('[data-project-scripts-modal]')
    await expect(modal).toBeVisible()
    await modal.getByRole('textbox', { name: 'Name', exact: true }).fill('Write Script Marker')
    await modal
      .getByRole('textbox', { name: 'Command', exact: true })
      .fill('echo PACT_SCRIPT_RUN_OK > script-proof.txt')
    await modal.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(modal).toContainText('Write Script Marker')
    await page.keyboard.press('Escape')
    await expect(modal).toBeHidden()

    const runPrimaryBtn = page.locator('[data-project-scripts-run-primary]')
    await expect(runPrimaryBtn).toContainText('Write Script Marker')
    await runPrimaryBtn.click()

    await expect
      .poll(async () => readProofText(join(projectDir, 'script-proof.txt')), {
        timeout: 20_000,
      })
      .toContain('PACT_SCRIPT_RUN_OK')

    // 3. Close all terminals cleanly and restart -> zero orphan terminal exit warning!
    const allTerminals = await page.evaluate(async (pid) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.listTerminals({ projectId: pid })
      if (!res.ok) throw new Error('listTerminals failed')
      await Promise.all(
        res.value.terminals.map((term) =>
          bridge.closeTerminal({ terminalId: term.id, force: true }),
        ),
      )
      return res.value.terminals.length
    }, projectId)
    expect(allTerminals).toBeGreaterThanOrEqual(1)

    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await expect(
      page.getByText(/background terminal session.*may not have finished closing/iu),
    ).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
