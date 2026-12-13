import { expect } from '@playwright/test'

import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

test.describe('Native Session permission lifetime', () => {
  for (const choice of ['once', 'session'] as const) {
    test(`offers only current-call/Session actions and sends the exact ${choice} native response`, async ({
      browserName: _browserName,
    }, testInfo) => {
      const fixture = await createRuntimeFixture({
        mode: 'deterministic',
        codexAppServer: 'session_permission_scope',
      })
      const directory = await fixture.createProjectDirectory('permission-lifetime')
      const app = await fixture.launch()
      try {
        const window = await app.firstWindow()
        await app.evaluate(({ dialog }, directoryPath) => {
          Reflect.set(dialog, 'showOpenDialog', async () => ({
            canceled: false,
            filePaths: [directoryPath],
          }))
        }, directory)
        await window.getByRole('button', { name: 'Add project', exact: true }).click()
        await window.getByRole('button', { name: 'New Session in permission-lifetime' }).focus()
        await window.getByRole('button', { name: 'New Session in permission-lifetime' }).click()
        await window.getByRole('button', { name: 'Create Session' }).click()
        const composer = window.getByRole('combobox', { name: 'Message' })
        await composer.fill('Check permission lifetime')
        await expect(
          window.getByRole('button', { name: 'Send message', exact: true }),
        ).toBeEnabled()
        await composer.press('Enter')

        const card = window.getByRole('region', { name: 'Codex permission request', exact: true })
        await expect(
          card.getByRole('button', { name: 'Allow this command', exact: true }),
        ).toBeVisible()
        await expect(
          card.getByRole('button', { name: 'Allow for this session…', exact: true }),
        ).toBeVisible()
        await expect(
          card.getByRole('button', { name: /command rule|host rule|permission changes/iu }),
        ).toHaveCount(0)

        if (choice === 'session') {
          await card.getByRole('button', { name: 'Allow for this session…', exact: true }).click()
          await expect(
            card.getByRole('group', { name: 'Confirm native permission scope' }),
          ).toBeVisible()
          await expect(
            card.getByText(
              'Codex may reuse this approval for the displayed scope in this native session.',
              { exact: true },
            ),
          ).toBeVisible()
          await card.getByRole('button', { name: 'Confirm native action', exact: true }).click()
        } else {
          await card.getByRole('button', { name: 'Allow this command', exact: true }).click()
        }

        await expect(window.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()
        await expect(card).toHaveCount(0)
        expect((await fixture.readCodexFacts()).permissionDecisions).toEqual([
          choice === 'session' ? 'acceptForSession' : 'accept',
        ])
        expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(1)
      } catch (error) {
        await fixture.captureUiFailure(testInfo).catch(() => undefined)
        throw error
      } finally {
        await quitPact(app)
        await fixture.dispose()
      }
    })
  }
})
