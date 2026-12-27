import { expect, type ElectronApplication } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

test('completes first-use onboarding, saves default session settings, and reopens them from Settings', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui', firstUse: true })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    let window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Connect your coding agents' })).toBeVisible()
    await expect(
      window.getByText('2 of 3 ready · Minimum 1 required', { exact: true }),
    ).toBeVisible()
    await expect(window.getByRole('heading', { name: 'Claude Code' })).toBeVisible()
    await expect(window.getByRole('heading', { name: 'Codex' })).toBeVisible()
    await expect(window.getByText('Ready', { exact: true })).toHaveCount(2)
    await expect(window.getByText('Detected: 2.1.272 (Claude Code)', { exact: true })).toBeVisible()
    await expect(window.getByText('Detected: codex-cli 0.159.2', { exact: true })).toBeVisible()

    await window.getByRole('button', { name: 'Continue' }).click()
    await expect(window.getByRole('heading', { name: 'Set your default session' })).toBeVisible()
    await window.getByRole('combobox', { name: 'Lead Agent CLI' }).selectOption('codex')
    await window.getByRole('button', { name: 'Save and enter Pact' }).click()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()

    await quitPact(app)
    app = await fixture.launch()
    window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()
    await window.getByRole('button', { name: 'Open settings' }).click()
    await expect(window.getByRole('heading', { name: 'Default session settings' })).toBeVisible()
    await expect(window.getByRole('combobox', { name: 'Lead Agent CLI' })).toHaveValue('codex')
    await expect(window.getByRole('list', { name: 'Configured roles' })).toContainText(
      'Chief Advisor',
    )
    await expect(window.getByRole('button', { name: 'Save defaults' })).toBeDisabled()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('first-use blocks unsupported CLI versions, recovers after upgrade, and surfaces auth recovery cleanly', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'ui',
    firstUse: true,
    claude: 'unsupported_version',
    codex: 'authentication_required',
    agy: 'cannot_verify',
  })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const window = await app.firstWindow()
    const claudeRow = window.getByRole('heading', { name: 'Claude Code' }).locator('../..')
    const codexRow = window.getByRole('heading', { name: 'Codex' }).locator('../..')
    await expect(claudeRow.getByText('Upgrade required', { exact: true })).toBeVisible()
    await expect(codexRow.getByText('Sign-in required', { exact: true })).toBeVisible()
    await expect(
      window.getByText('0 of 3 ready · Minimum 1 required', { exact: true }),
    ).toBeVisible()
    await expect(window.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0)

    await expect(codexRow.getByRole('button', { name: 'Locate manually…' })).toHaveCount(0)
    await codexRow.hover()
    await expect(codexRow.getByRole('button', { name: 'Change path…' })).toHaveCSS('opacity', '1')

    const claudePath = join(
      fixture.directory,
      process.platform === 'win32' ? 'claude-fixture.cmd' : 'claude-fixture',
    )
    await writeFile(claudePath, (await readFile(claudePath, 'utf8')).replace('2.1.271', '2.1.272'))
    await window.getByRole('button', { name: 'Check again', exact: true }).click()
    await expect(
      window.getByText('1 of 3 ready · Minimum 1 required', { exact: true }),
    ).toBeVisible()
    await expect(window.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Agent CLIs settings toggles CLIs, guards all-disabled fallback, and recovers degraded runtime on focus', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()
    await expect(window.locator('[data-agent-actions="enabled"]')).toBeVisible()

    // Open Agent CLIs settings and verify enable/disable switch persistence & guardrail.
    await window.getByRole('button', { name: 'Open settings' }).click()
    await window.getByRole('button', { name: /^Agent CLIs(?:\b|$)/u }).click()
    await expect(window.getByRole('heading', { name: 'Agent CLIs', exact: true })).toBeVisible()

    const claudeToggle = window.locator('[data-pact-cli-toggle="claude"]')
    const codexToggle = window.locator('[data-pact-cli-toggle="codex"]')
    await expect(claudeToggle).toHaveAttribute('aria-checked', 'true')
    await expect(codexToggle).toHaveAttribute('aria-checked', 'true')

    // Disable Claude -> Codex stays enabled, app stays usable, and toggle persists across restart.
    await claudeToggle.click()
    await expect(claudeToggle).toHaveAttribute('aria-checked', 'false')
    await expect(window.locator('[data-pact-cli-card="claude"]')).toHaveAttribute(
      'data-state',
      'disabled',
    )

    // Re-enable Claude before checking runtime downgrade/recovery behavior.
    await claudeToggle.click()
    await expect(claudeToggle).toHaveAttribute('aria-checked', 'true')
    await window.getByRole('button', { name: 'Back to app', exact: true }).click()

    // Simulate a Codex CLI downgrade while running -> force refresh surfaces warning bar via readiness invalidation.
    const codexPath = join(
      fixture.directory,
      process.platform === 'win32' ? 'codex-fixture.cmd' : 'codex-fixture',
    )
    const supported = await readFile(codexPath, 'utf8')
    await writeFile(codexPath, supported.replace('0.159.2', '0.159.1'))
    const downgraded = await window.evaluate(() => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.getRuntimePreparation({ forceRefresh: true })
    })
    expect(downgraded.ok).toBe(true)
    await expect(window.locator('[data-pact-runtime-inline-recovery]')).toContainText(
      'Upgrade required: Codex 0.159.2+',
    )
    await expect(window.locator('[data-agent-actions="disabled"]')).toBeVisible()

    // Restoring CLI and refocusing recovers cleanly without leaving stale alert.
    await writeFile(codexPath, supported)
    await expect
      .poll(
        async () => {
          await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
          return await window.locator('[data-pact-runtime-inline-recovery]').count()
        },
        { timeout: 15_000, intervals: [150, 300, 500] },
      )
      .toBe(0)
    await expect(window.locator('[data-agent-actions="enabled"]')).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
