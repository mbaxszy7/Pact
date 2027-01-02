import { expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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

  test('Antigravity read-only role in Auto mode auto-allows verified inspection commands, prompts for unverified commands, denies workspace writes, and toggles localized notices', async ({
    browserName: _browserName,
  }, testInfo) => {
    const fixture = await createRuntimeFixture({
      mode: 'deterministic',
      agy: 'ready',
      agyConversation: 'readonly_auto_commands',
      activePair: ['claude', 'agy'],
    })
    const directory = await fixture.createProjectDirectory('agy-ro-auto-e2e')
    await writeFile(join(directory, 'README.md'), 'alpha beta\n')
    const app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    try {
      const window = await app.firstWindow()
      await app.evaluate(({ dialog }, directoryPath) => {
        Reflect.set(dialog, 'showOpenDialog', async () => ({
          canceled: false,
          filePaths: [directoryPath],
        }))
      }, directory)

      await window.getByRole('button', { name: 'Add project', exact: true }).click()
      await window.getByRole('button', { name: 'New Session in agy-ro-auto-e2e' }).focus()
      await window.getByRole('button', { name: 'New Session in agy-ro-auto-e2e' }).click()
      await window.getByRole('button', { name: 'Create Session' }).click()

      // Switch session permission mode to Auto and verify UI notices on @advisor (Antigravity + Read-only)
      const permTrigger = window.locator('[data-pact-composer-permission-trigger]')
      await permTrigger.click()
      await window.locator('.pact-composer-menu-item', { hasText: 'Auto' }).first().click()
      await expect(permTrigger).toContainText('Auto')

      await window.getByRole('button', { name: 'Session settings', exact: true }).click()
      await expect(window.locator('[data-pact-agy-readonly-auto-notice="advisor"]')).toBeVisible()
      await window
        .locator('li', { hasText: '@advisor' })
        .getByRole('button', { name: 'Edit', exact: true })
        .click()
      await expect(window.locator('[data-pact-agy-readonly-auto-editor-notice]')).toBeVisible()
      await window.getByRole('button', { name: 'Cancel', exact: true }).click()

      // Configure Lead as Antigravity + Read-only so direct turn exercises roleReadOnly + Auto cleanly
      await window.getByLabel('Lead Agent CLI').selectOption('agy')
      await window.getByRole('button', { name: 'Read-only', exact: true }).first().click()
      await expect(window.locator('[data-pact-agy-readonly-auto-lead-notice]')).toBeVisible()
      await window.getByRole('button', { name: 'Save changes', exact: true }).click()
      await expect(window.getByText('Up to date', { exact: true })).toBeVisible()
      await window.getByRole('button', { name: 'Close Session settings', exact: true }).click()

      // PermissionMenu Info tooltip includes the AGY Auto line without adding extra composer chrome
      await permTrigger.click()
      await window.getByRole('button', { name: 'Permission details', exact: true }).focus()
      await expect(window.locator('[data-pact-permission-agy-readonly-auto-detail]')).toBeVisible()
      await permTrigger.click()

      // Send prompt: verified git+grep auto-allows with 0 cards, unverified pnpm test prompts once, write_to_file hard-denies with 0 cards
      const composer = window.getByRole('combobox', { name: 'Message' })
      await composer.fill('Inspect repository read-only')
      await expect(window.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled()
      await composer.press('Enter')

      const card = window.locator('[data-pact-native-permission]')
      await expect(card).toBeVisible({ timeout: 20_000 })
      await expect(card).toContainText('pnpm test')
      await card.getByRole('button', { name: 'Allow once', exact: true }).click()

      await expect(
        window.getByText('Read-only auto command sequence finished.', { exact: true }),
      ).toBeVisible({ timeout: 20_000 })
      await expect(card).toHaveCount(0)

      const facts = await fixture.readAgyFacts()
      expect(facts.setModes).toContain('plan')
      expect(facts.setModes).not.toContain('auto')
      expect(facts.permissionReplies).toEqual([
        { id: 1, toolCallId: 'tc-e2e-ro-verified', optionId: 'allow_once', outcome: 'selected' },
        { id: 2, toolCallId: 'tc-e2e-ro-unverified', optionId: 'allow_once', outcome: 'selected' },
        { id: 3, toolCallId: 'tc-e2e-ro-write', optionId: 'reject_once', outcome: 'selected' },
      ])
    } catch (error) {
      await fixture.captureUiFailure(testInfo).catch(() => undefined)
      throw error
    } finally {
      await quitPact(app)
      await fixture.dispose()
    }
  })
})
