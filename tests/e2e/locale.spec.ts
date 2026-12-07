import { expect, type ElectronApplication } from '@playwright/test'

import { quitPact } from './native-quit.js'
import { createRuntimeFixture, test } from './runtime-fixture.js'

test(
  'follows Simplified Chinese system locale on first use with no extra titlebar chrome',
  { tag: '@ui' },
  async () => {
    const fixture = await createRuntimeFixture({ firstUse: true })
    let app: ElectronApplication | undefined
    try {
      app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'zh-Hans-CN' })
      const window = await app.firstWindow()

      await expect(window.locator('html')).toHaveAttribute('lang', 'zh-Hans')
      await expect(window.getByRole('heading', { name: '连接你的编程 Agent' })).toBeVisible()
      await expect(window.getByText('已就绪 2 / 3 · 至少需要 1 个', { exact: true })).toBeVisible()
      await expect(window.getByRole('button', { name: '继续' })).toBeEnabled()
      await expect(window.locator('select')).toHaveCount(0)
    } finally {
      if (app) await quitPact(app)
      await fixture.dispose()
    }
  },
)

test(
  'switches interface language live in Appearance, updates native menus, and persists across cold restart',
  { tag: '@ui' },
  async () => {
    const fixture = await createRuntimeFixture()
    let app: ElectronApplication | undefined
    try {
      app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
      const window = await app.firstWindow()

      await expect(window.locator('html')).toHaveAttribute('lang', 'en')
      await window.getByRole('button', { name: /^(Open settings|Settings)$/u }).click()
      await window.getByRole('button', { name: 'Appearance', exact: true }).click()
      await expect(window.getByRole('heading', { name: 'Appearance' })).toBeVisible()
      await expect(window.getByText('Following system: English')).toBeVisible()

      const select = window.getByRole('combobox', { name: 'Language' })
      await expect(select).toHaveValue('system')

      await select.selectOption('zh-Hans')
      await expect(window.locator('html')).toHaveAttribute('lang', 'zh-Hans')
      await expect(window.getByRole('heading', { name: '外观' })).toBeVisible()
      await expect(window.getByRole('button', { name: '默认会话', exact: true })).toBeVisible()
      await expect(window.getByRole('button', { name: '外观', exact: true })).toBeVisible()
      await expect(window.getByRole('button', { name: '关于与更新', exact: true })).toBeVisible()

      const menuLabels = await app.evaluate(({ Menu }) => {
        const menu = Menu.getApplicationMenu()
        if (!menu) return []
        const labels: string[] = []
        for (const item of menu.items) {
          labels.push(item.label)
          for (const child of item.submenu?.items ?? []) {
            labels.push(child.label)
          }
        }
        return labels
      })
      expect(menuLabels).toContain('检查更新…')
      expect(menuLabels).toContain('诊断')
      expect(menuLabels).toContain('打开日志文件夹')

      // Restore defaults resets appearance theme/material without resetting language.
      await window.getByRole('radio', { name: '深色' }).click()
      await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark')
      await window.getByRole('button', { name: '恢复默认' }).click()
      await expect(window.locator('html')).toHaveAttribute('lang', 'zh-Hans')

      await quitPact(app)
      app = undefined

      // Cold restart under en-US OS locale must preserve saved zh-Hans preference.
      app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
      const restarted = await app.firstWindow()
      await expect(restarted.locator('html')).toHaveAttribute('lang', 'zh-Hans')
      await restarted
        .getByRole('button', { name: /^(Open settings|Settings|打开设置|设置)$/u })
        .click()
      await restarted.getByRole('button', { name: '外观', exact: true }).click()
      await expect(restarted.getByRole('combobox', { name: '界面语言' })).toHaveValue('zh-Hans')
    } finally {
      if (app) await quitPact(app)
      await fixture.dispose()
    }
  },
)
