import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'

const esmWorkspaceSources = [
  new URL('./packages/contracts/src/', import.meta.url).href,
  new URL('./packages/remote-relay/src/', import.meta.url).href,
  new URL('./packages/remote-client/src/', import.meta.url).href,
  new URL('./packages/shared/src/', import.meta.url).href,
  new URL('./apps/web/src/server/', import.meta.url).href,
]
registerHooks({
  load(url, context, nextLoad) {
    if (esmWorkspaceSources.some((prefix) => url.startsWith(prefix)) && url.endsWith('.ts'))
      return nextLoad(url, {
        ...context,
        format: 'module',
        conditions: [
          ...new Set([...context.conditions.filter((value) => value !== 'require'), 'import']),
        ],
      })
    return nextLoad(url, context)
  },
})

export default defineConfig({
  testDir: './tests/e2e/web',
  outputDir: process.env.PACT_E2E_OUTPUT_DIR ?? './test-results/web',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  reporter: [['list']],
  timeout: 120_000,
  use: {
    browserName: 'chromium',
    ...(process.platform === 'darwin' &&
    existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? { channel: 'chrome' as const }
      : {}),
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
})
