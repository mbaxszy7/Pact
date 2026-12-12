import { expect } from '@playwright/test'

import { quitPact } from './native-quit.js'
import { test } from './runtime-fixture.js'
import { createRuntimeFixture } from './runtime-fixture.js'

test(
  'saves first-use defaults and reopens the singleton from Settings',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(120_000)
    const fixture = await createRuntimeFixture({ mode: 'real', firstUse: true })

    try {
      let app = await fixture.launch()
      let window = await app.firstWindow()
      await expect(
        window.getByRole('heading', { name: 'Connect your coding agents' }),
      ).toBeVisible()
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
      await expect(window.getByRole('button', { name: 'Save defaults' })).toHaveCSS(
        'cursor',
        'default',
      )
    } finally {
      await fixture.dispose()
    }
  },
)
