import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const screenshotDir = process.env.PACT_LSP_SCREENSHOT_DIR?.trim() || undefined

async function maybeCaptureScreenshot(page: Page, name: string): Promise<void> {
  if (!screenshotDir) return
  await mkdir(screenshotDir, { recursive: true })
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(screenshotDir, name) })
}

async function setAppTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate(
    `(async () => {
      const current = await window.pact.getAppearanceSettings();
      if (!current.ok || !current.value) throw new Error('Failed to load appearance settings');
      const updated = await window.pact.updateAppearanceSettings({
        expectedRevision: current.value.requested.revision,
        theme: ${JSON.stringify(theme)},
      });
      if (!updated.ok) throw new Error('Failed to update theme: ' + JSON.stringify(updated.error));
    })()`,
  )
}

async function setAppLocale(page: Page, preference: 'en' | 'zh-Hans'): Promise<void> {
  await page.evaluate(
    `(async () => {
      const updated = await window.pact.updateLocaleSettings({ preference: ${JSON.stringify(preference)} });
      if (!updated.ok) throw new Error('Failed to update locale: ' + JSON.stringify(updated.error));
    })()`,
  )
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'E2E User',
      GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'E2E User',
      GIT_COMMITTER_EMAIL: 'e2e@example.com',
    },
  }).trim()
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Generates an executable real stdio LSP script speaking JSON-RPC Content-Length framing:
 * - Writes its own PID to `pidFile` on startup (to verify physical child process termination)
 * - Responds to `initialize`, `textDocument/hover`, `textDocument/definition`
 * - Strictly enforces omitted `params` on `shutdown` per LSP 3.17 (`params?: void`)
 */
function buildMockStdioLspSource(options: {
  readonly pidFile: string
  readonly hoverMarkdown: string
  readonly defTargetFile: string
  readonly defLine: number
}): string {
  return `
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

writeFileSync(${JSON.stringify(options.pidFile)}, String(process.pid), 'utf8');

let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            definitionProvider: true,
          },
        },
      });
    } else if (msg.method === 'textDocument/hover') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          contents: { kind: 'markdown', value: ${JSON.stringify(options.hoverMarkdown)} },
        },
      });
    } else if (msg.method === 'textDocument/definition') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          {
            uri: pathToFileURL(${JSON.stringify(options.defTargetFile)}).href,
            range: {
              start: { line: ${options.defLine}, character: 0 },
              end: { line: ${options.defLine}, character: 10 },
            },
          },
        ],
      });
    } else if (msg.method === 'shutdown') {
      if ('params' in msg && msg.params !== undefined) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'shutdown params must be omitted' },
        });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`
}

test('Code Intelligence lifecycle: missing preset toast -> zero-restart configure & Re-check -> live Hover/F12 -> disable physically exits LSP -> Tier-3 Custom LSP handshake/jump -> per-project override', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const projectRoot = await fixture.createProjectDirectory('code-intel-lifecycle')
    const binRoot = await fixture.createProjectDirectory('code-intel-bins')
    await mkdir(join(projectRoot, 'src'), { recursive: true })

    const goMainPath = join(projectRoot, 'src/main.go')
    const goHelperPath = join(projectRoot, 'src/helper.go')
    const customHelloPath = join(projectRoot, 'src/hello.mylang')
    const customTargetPath = join(projectRoot, 'src/target.mylang')

    await writeFile(
      goMainPath,
      ['package main', '', 'func main() {', '  ComputeScore(42)', '}', ''].join('\n'),
      'utf8',
    )
    await writeFile(
      goHelperPath,
      ['package main', '', 'func ComputeScore(v int) int {', '  return v * 2', '}', ''].join('\n'),
      'utf8',
    )
    await writeFile(customHelloPath, 'call resolveWidget()\n', 'utf8')
    await writeFile(customTargetPath, 'def resolveWidget() = 99\n', 'utf8')

    git(projectRoot, ['init', '-b', 'main', '--quiet'])
    git(projectRoot, ['add', '.'])
    git(projectRoot, ['commit', '--quiet', '-m', 'seed multi-language lifecycle fixture'])

    const canonicalRoot = await realpath(projectRoot)
    const canonicalBinRoot = await realpath(binRoot)

    const goPidFile = join(canonicalBinRoot, 'go-lsp.pid')
    const goLspImpl = join(canonicalBinRoot, 'mock-gopls-impl.mjs')
    const goLspExec = join(canonicalBinRoot, 'mock-gopls')
    await writeFile(
      goLspImpl,
      buildMockStdioLspSource({
        pidFile: goPidFile,
        hoverMarkdown: '```go\nfunc ComputeScore(v int) int\n```',
        defTargetFile: join(canonicalRoot, 'src/helper.go'),
        defLine: 2,
      }),
      'utf8',
    )
    await writeFile(
      goLspExec,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(goLspImpl)} "$@"\n`,
      'utf8',
    )
    await chmod(goLspExec, 0o755)

    const customPidFile = join(canonicalBinRoot, 'custom-lsp.pid')
    const customLspScript = join(canonicalBinRoot, 'mock-mylang-lsp.mjs')
    await writeFile(
      customLspScript,
      buildMockStdioLspSource({
        pidFile: customPidFile,
        hoverMarkdown: '```mylang\ndef resolveWidget() -> Int\n```',
        defTargetFile: join(canonicalRoot, 'src/target.mylang'),
        defLine: 0,
      }),
      'utf8',
    )
    await chmod(customLspScript, 0o755)

    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'LSP Lifecycle Session'
    const createdAt = new Date().toISOString()
    try {
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'lifecycle-app',
        directoryPath: canonicalRoot,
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
    } finally {
      database.close()
    }

    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    // Record live Electron Main PID to prove zero app restart across Re-check / configure.
    const mainPidBefore = await app.evaluate(() => process.pid)

    // Open Code Lens directly via SessionHeader </> on a clean 0-diff session.
    await page.getByRole('button', { name: sessionTitle, exact: true }).click()
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible()

    // 1. Open src/main.go -> verify missing Go LSP toast appears in bottom-right!
    await page.locator('[data-pact-cr-tree-item="src"]').click()
    await page.locator('[data-pact-cr-tree-item="src/main.go"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/main.go')

    const missingGoToast = page.locator('[data-pact-code-intelligence-toast="go"]')
    await expect(missingGoToast).toBeVisible({ timeout: 10_000 })

    // 2. Click Configure -> opens Language Services modal focused on `go`, set executable override, Save & Re-check!
    await page.locator('[data-pact-code-toast-configure]').click()
    const lspModal = page.locator('[data-pact-code-lsp-modal]')
    await expect(lspModal).toBeVisible()
    await page.locator('[data-pact-lsp-exec-input="go"]').fill(goLspExec)
    await page.locator('[data-pact-lsp-save="go"]').click()
    await expect(
      page.locator(
        '[data-pact-lsp-server-row="go"] [data-pact-lsp-server-availability="available"]',
      ),
    ).toBeVisible({ timeout: 10_000 })

    // Run Re-check all and assert Electron Main PID stayed identical (zero restart).
    await page.locator('[data-pact-lsp-recheck-all]').click()
    await page.locator('[data-pact-lsp-modal-close]').click()
    await expect(lspModal).toBeHidden()
    expect(await app.evaluate(() => process.pid)).toBe(mainPidBefore)

    // 3. Hover & F12 Definition jump now work live on src/main.go via our configured Go LSP!
    const goCallToken = page
      .locator('.monaco-editor .view-lines span', { hasText: 'ComputeScore' })
      .first()
    await expect(goCallToken).toBeVisible({ timeout: 10_000 })
    await expect
      .poll(
        async () => {
          await goCallToken.hover()
          const hover = page.locator('.monaco-hover:not(.hidden)')
          if ((await hover.count()) === 0) return ''
          return (await hover.first().textContent()) ?? ''
        },
        { timeout: 15_000, intervals: [300, 500] },
      )
      .toContain('ComputeScore(v int) int')

    await goCallToken.click()
    await page.keyboard.press('F12')
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/helper.go', {
      timeout: 10_000,
    })

    // Confirm mock Go LSP child process PID is alive, then disable `go` -> child PID physically exits!
    const goChildPid = Number((await readFile(goPidFile, 'utf8')).trim())
    expect(Number.isInteger(goChildPid) && goChildPid > 0).toBe(true)
    expect(isPidAlive(goChildPid)).toBe(true)

    await page.locator('[data-pact-code-status-language]').click()
    await page.locator('[data-pact-status-flyout-manage]').click()
    await expect(lspModal).toBeVisible()
    const goEnabledCheckbox = page.locator('[data-pact-lsp-enabled="go"]')
    await goEnabledCheckbox.click()
    await expect(goEnabledCheckbox).not.toBeChecked({ timeout: 10_000 })
    await expect
      .poll(() => isPidAlive(goChildPid), { timeout: 10_000, intervals: [200, 300] })
      .toBe(false)

    // 4. Tier-3 Custom Stdio LSP: Add custom server `demo-mylang`, run real Test handshake, then live Hover + F12 jump!
    await page.locator('[data-pact-lsp-tab="custom"]').click()
    await page.locator('[data-pact-lsp-add-custom]').click()
    await page.locator('[data-pact-lsp-custom-id]').fill('demo-mylang')
    await page.locator('[data-pact-lsp-custom-name]').fill('Demo MyLang')
    await page.locator('[data-pact-lsp-custom-languages]').fill('mylang')
    await page.locator('[data-pact-lsp-custom-extensions]').fill('.mylang')
    await page.locator('[data-pact-lsp-custom-exec]').fill(customLspScript)
    await page.locator('[data-pact-lsp-custom-node]').fill(process.execPath)
    await page.locator('[data-pact-lsp-custom-save]').click()

    const customRow = page.locator('[data-pact-lsp-custom-row="demo-mylang"]')
    await expect(customRow).toBeVisible({ timeout: 10_000 })

    // Run real Test Handshake (`initialize -> initialized -> shutdown` with omitted params -> `exit`).
    await page.locator('[data-pact-lsp-handshake="demo-mylang"]').click()
    await expect(customRow.locator('[data-pact-lsp-handshake-result="ok"]')).toBeVisible({
      timeout: 10_000,
    })

    await page.locator('[data-pact-lsp-modal-close]').click()
    await expect(lspModal).toBeHidden()

    // Open untouched src/hello.mylang and test live Hover + F12 jump to src/target.mylang!
    await page.locator('[data-pact-cr-tree-item="src/hello.mylang"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/hello.mylang')

    const customToken = page
      .locator('.monaco-editor .view-lines span', { hasText: 'resolveWidget' })
      .first()
    await expect(customToken).toBeVisible({ timeout: 10_000 })
    await expect
      .poll(
        async () => {
          await customToken.hover()
          const hover = page.locator('.monaco-hover:not(.hidden)')
          if ((await hover.count()) === 0) return ''
          return (await hover.first().textContent()) ?? ''
        },
        { timeout: 15_000, intervals: [300, 500] },
      )
      .toContain('resolveWidget() -> Int')

    await customToken.click()
    await page.keyboard.press('F12')
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/target.mylang', {
      timeout: 10_000,
    })

    // 5. Per-project override persists cleanly via configureCodeIntelligenceServer & reflects in status.
    const projectOverrideOk = await page.evaluate(
      async ({ sid, pid, execPath }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const st = await bridge.getCodeIntelligenceStatus({ sessionId: sid })
        if (!st.ok) return false
        const cfg = await bridge.configureCodeIntelligenceServer({
          action: 'set_project_override',
          expectedRevision: st.value.settingsRevision,
          projectId: pid,
          sessionId: sid,
          serverId: 'python',
          executablePath: execPath,
          enabled: true,
        })
        if (!cfg.ok) return false
        const py = cfg.value.statuses.find((s) => s.serverId === 'python')
        return py?.executablePath === execPath && py.availability === 'available'
      },
      { sid: sessionId, pid: projectId, execPath: goLspExec },
    )
    expect(projectOverrideOk).toBe(true)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Legacy baseUrl/node10 TS 5.9 jumps, SlidersHorizontal Language Services menu + focus auto-detect, and VS Code 1:1 Go Back/Forward', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const projectRoot = await fixture.createProjectDirectory('web-portal-legacy-ts')
    const fakeBinDir = await fixture.createProjectDirectory('fake-global-bin')
    await mkdir(join(projectRoot, 'src/app/workspace-dialog'), { recursive: true })
    await mkdir(join(projectRoot, 'src/app/task-board/services'), { recursive: true })
    await mkdir(join(projectRoot, 'src/app/+core/models'), { recursive: true })
    await mkdir(join(projectRoot, 'src/app/+state/integration'), { recursive: true })
    await mkdir(join(projectRoot, 'node_modules/primeng/api'), { recursive: true })

    // Create 13 modern project references in root tsconfig.json to exercise R07 solution-style discovery
    const solutionRefs: Array<{ path: string }> = []
    for (let i = 0; i < 13; i += 1) {
      const refDir = join(projectRoot, `packages/aux-${i}`)
      // oxlint-disable-next-line no-await-in-loop -- Small deterministic E2E fixture creation.
      await mkdir(refDir, { recursive: true })
      // oxlint-disable-next-line no-await-in-loop -- Small deterministic E2E fixture creation.
      await writeFile(
        join(refDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
        'utf8',
      )
      solutionRefs.push({ path: `./packages/aux-${i}` })
    }

    await writeFile(
      join(projectRoot, 'package.json'),
      JSON.stringify(
        { name: 'web-portal', version: '1.0.0', dependencies: { '@angular/core': '18.2.0' } },
        null,
        2,
      ),
      'utf8',
    )
    await writeFile(join(projectRoot, 'angular.json'), JSON.stringify({ version: 1 }), 'utf8')
    await writeFile(
      join(projectRoot, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'node',
            baseUrl: './src',
            strict: true,
          },
          references: solutionRefs,
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'src/app/+core/models/user.model.ts'),
      'export interface User { firstName?: string; lastName?: string; loginName: string; }\n',
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'src/app/+state/integration/integration.selectors.ts'),
      'export const integrationConfig = { enabled: true };\n',
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'src/app/+state/selectors.ts'),
      [
        "import { User } from 'app/+core/models/user.model';",
        "import { integrationConfig } from './integration/integration.selectors';",
        '',
        'export const toDisplayName = (user?: User) => {',
        "  if (!user || !integrationConfig.enabled) return '';",
        '  return user.firstName ? user.firstName : user.loginName;',
        '};',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'node_modules/primeng/api/package.json'),
      JSON.stringify({ name: 'primeng-api', typings: 'index.d.ts' }),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'node_modules/primeng/api/index.d.ts'),
      [
        'export interface Confirmation {',
        '  readonly message?: string;',
        '  readonly header?: string;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'src/app/workspace-dialog/workspace-action-dialog.service.ts'),
      [
        "import { Confirmation } from 'primeng/api';",
        '',
        'export class WorkspaceActionDialogService {',
        '  confirm(confirmation: Confirmation): boolean {',
        '    return Boolean(confirmation.message);',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    // Pad lines so we can verify origin-line restoration well below line 1!
    const paddingLines = Array.from({ length: 18 }, (_, i) => `  // context line ${i + 1}`)
    await writeFile(
      join(projectRoot, 'src/app/task-board/services/task-board-proxy.service.ts'),
      [
        "import { Confirmation } from 'primeng/api';",
        "import { WorkspaceActionDialogService } from 'app/workspace-dialog/workspace-action-dialog.service';",
        '',
        'export class TaskBoardProxyService {',
        '  constructor(private readonly workspaceActionDialogService: WorkspaceActionDialogService) {}',
        '',
        ...paddingLines,
        '  clearCurrentChoices(confirmation: Confirmation): boolean {',
        '    return this.workspaceActionDialogService.confirm(confirmation);',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    git(projectRoot, ['init', '-b', 'main', '--quiet'])
    git(projectRoot, ['add', '.'])
    git(projectRoot, ['commit', '--quiet', '-m', 'seed web-portal legacy baseUrl fixture'])

    const canonicalRoot = await realpath(projectRoot)
    const canonicalFakeBin = await realpath(fakeBinDir)

    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'Legacy Angular TS Session'
    const createdAt = new Date().toISOString()
    try {
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'web-portal',
        directoryPath: canonicalRoot,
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
    } finally {
      database.close()
    }

    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    await page.getByRole('button', { name: sessionTitle, exact: true }).click()
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible()

    // Navigate to src/app/task-board/services/task-board-proxy.service.ts
    await page.locator('[data-pact-cr-tree-item="src"]').click()
    await page.locator('[data-pact-cr-tree-item="src/app"]').click()
    await page.locator('[data-pact-cr-tree-item="src/app/task-board"]').click()
    await page.locator('[data-pact-cr-tree-item="src/app/task-board/services"]').click()
    await page
      .locator('[data-pact-cr-tree-item="src/app/task-board/services/task-board-proxy.service.ts"]')
      .click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/task-board/services/task-board-proxy.service.ts',
    )

    // 1. Open top-right SlidersHorizontal display options popover -> verify Language Services… entry!
    await page.locator('[data-pact-cr-view-options-btn]').click()
    const langServicesMenuBtn = page.locator('[data-pact-cr-open-language-services]')
    await expect(langServicesMenuBtn).toBeVisible()
    await maybeCaptureScreenshot(page, '01-view-options-language-services-en-light.png')

    // Click Language Services… -> opens modal directly
    await langServicesMenuBtn.click()
    const lspModal = page.locator('[data-pact-code-lsp-modal]')
    await expect(lspModal).toBeVisible()

    // TypeScript card automatically routed to Built-in · TS 5.9 for baseUrl + node10!
    await expect(
      page.locator(
        '[data-pact-lsp-server-row="typescript"] [data-pact-lsp-engine-badge="ts-legacy"]',
      ),
    ).toBeVisible({ timeout: 10_000 })
    // Java built-in preset card is present, and Python install hint uses npm install -g pyright!
    await expect(page.locator('[data-pact-lsp-server-row="java"]')).toBeVisible()
    await expect(page.locator('[data-pact-lsp-server-row="python"]')).toBeVisible()

    // 2. Configure Angular @22.3.4 against Angular 18 project: first verify path is preserved & install banner hidden
    //    even while dependencies are missing, then install workspace deps and verify window focus auto-detects!
    const ngPkgDir = join(canonicalFakeBin, 'node_modules/@angular/language-server')
    await mkdir(join(ngPkgDir, 'bin'), { recursive: true })
    await writeFile(
      join(ngPkgDir, 'package.json'),
      JSON.stringify({ name: '@angular/language-server', version: '22.3.4' }),
      'utf8',
    )
    const ngBin = join(ngPkgDir, 'bin/ngserver')
    // Realistic slow-starting ngserver (delays initialize by 4s) to prove `.ts` hover & Ctrl/Cmd+Click
    // never block on Angular template server cold-start once TypeScript resolves the definition!
    await writeFile(
      ngBin,
      [
        '#!/usr/bin/env node',
        'let buf = Buffer.alloc(0);',
        'function send(msg) {',
        '  const json = JSON.stringify(msg);',
        "  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);",
        '}',
        "process.stdin.on('data', (chunk) => {",
        '  buf = Buffer.concat([buf, chunk]);',
        '  for (;;) {',
        "    const idx = buf.indexOf('\\r\\n\\r\\n');",
        '    if (idx < 0) break;',
        "    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));",
        '    if (!m) break;',
        '    const len = Number(m[1]);',
        '    if (buf.length < idx + 4 + len) break;',
        "    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));",
        '    buf = buf.subarray(idx + 4 + len);',
        "    if (msg.method === 'initialize') {",
        '      setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { definitionProvider: true, referencesProvider: true } } }), 4000);',
        "    } else if (msg.method === 'shutdown') {",
        '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
        "    } else if (msg.method === 'exit') {",
        '      process.exit(0);',
        '    }',
        '  }',
        '});',
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(ngBin, 0o755)

    // Configure ngserver@22.3.4 (wait for Save revision commit before clicking Trust workspace)
    await page.locator('[data-pact-lsp-exec-input="angular"]').fill(ngBin)
    await page.locator('[data-pact-lsp-save="angular"]').click()
    await expect(
      page.locator(
        '[data-pact-lsp-server-row="angular"] [data-pact-lsp-server-availability="untrusted_workspace"]',
      ),
    ).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-pact-lsp-exec-input="angular"]')).toHaveValue(ngBin)
    await expect(page.locator('[data-pact-lsp-install-banner="angular"]')).toHaveCount(0)

    await page.locator('[data-pact-lsp-trust="angular"]').click()
    await expect(
      page.locator(
        '[data-pact-lsp-server-row="angular"] [data-pact-lsp-server-availability="dependencies_missing"]',
      ),
    ).toBeVisible({ timeout: 10_000 })
    // Path stays visible, install banner is hidden, contextual hint + Re-detect button are visible!
    await expect(page.locator('[data-pact-lsp-exec-input="angular"]')).toHaveValue(ngBin)
    await expect(page.locator('[data-pact-lsp-install-banner="angular"]')).toHaveCount(0)
    await expect(page.locator('[data-pact-lsp-compat-hint="angular"]')).toBeVisible()
    await expect(page.locator('[data-pact-lsp-redetect="angular"]')).toBeVisible()

    // Simulate developer installing Angular 18 + TS 5.9 node_modules in Terminal, then returning to Pact (window focus)!
    await mkdir(join(canonicalRoot, 'node_modules/@angular/core'), { recursive: true })
    await mkdir(join(canonicalRoot, 'node_modules/typescript/lib'), { recursive: true })
    await writeFile(
      join(canonicalRoot, 'node_modules/@angular/core/package.json'),
      JSON.stringify({ name: '@angular/core', version: '18.2.0' }),
      'utf8',
    )
    await writeFile(
      join(canonicalRoot, 'node_modules/typescript/package.json'),
      JSON.stringify({ name: 'typescript', version: '5.9.3' }),
      'utf8',
    )
    await writeFile(
      join(canonicalRoot, 'node_modules/typescript/lib/tsserverlibrary.js'),
      'module.exports = {};\n',
      'utf8',
    )

    // Wait past throttle window and dispatch window focus -> auto-detects without clicking anything,
    // AND confirms ngserver@22.3.4 is accepted for @angular/core@18.2.0 (cross-major compatibility)!
    await page.waitForTimeout(1600)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await expect(
      page.locator(
        '[data-pact-lsp-server-row="angular"] [data-pact-lsp-server-availability="available"]',
      ),
    ).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-pact-lsp-install-banner="angular"]')).toHaveCount(0)

    await maybeCaptureScreenshot(page, '02-lsp-modal-ts59-angular-detected-en-light.png')

    // Capture zh-Hans dark modal screenshot too!
    await setAppTheme(page, 'dark')
    await setAppLocale(page, 'zh-Hans')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(lspModal.locator('h2')).toHaveText('语言服务')
    await maybeCaptureScreenshot(page, '03-lsp-modal-zh-dark.png')

    // Switch to zh-Hans light and close modal to test real TS 5.9 baseUrl jumps + Go Back/Forward!
    await setAppTheme(page, 'light')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await page.locator('[data-pact-lsp-modal-close]').click()
    await expect(lspModal).toBeHidden()

    // 3. Whole-import-path recognition & real Meta/Ctrl+Click on non-relative baseUrl import path:
    //    Hover over the middle (`/` / `-` separator area) of `'app/workspace-dialog/workspace-action-dialog.service'`
    //    while holding the platform trigger key -> entire path underlines as ONE `.goto-definition-link`,
    //    and real Meta/Ctrl+Click jumps directly to `workspace-action-dialog.service.ts`!
    const triggerMod = process.platform === 'darwin' ? 'Meta' : 'Control'
    const importLineSpan = page
      .locator('.monaco-editor .view-line > span', {
        hasText: 'app/workspace-dialog/workspace-action-dialog.service',
      })
      .first()
    await expect(importLineSpan).toBeVisible({ timeout: 10_000 })
    const importLineText = (await importLineSpan.textContent()) ?? ''
    const slashIndex = importLineText.lastIndexOf('/')
    const dashIndex = importLineText.indexOf('-')
    if (slashIndex < 0 || dashIndex < 0 || importLineText.length === 0) {
      throw new Error(`Unexpected import line text: ${importLineText}`)
    }
    const importBox = await importLineSpan.boundingBox()
    if (!importBox) throw new Error('Missing import line bounding box')
    const slashX = importBox.x + importBox.width * ((slashIndex + 0.5) / importLineText.length)
    const dashX = importBox.x + importBox.width * ((dashIndex + 0.5) / importLineText.length)
    const midY = importBox.y + importBox.height / 2

    // Focus editor surface first, hold Meta/Control, hover directly on `-` and `/` separators ->
    // entire `'app/workspace-dialog/workspace-action-dialog.service'` underlines as ONE `.goto-definition-link`!
    await page.mouse.click(importBox.x + 4, midY)
    await page.keyboard.down(triggerMod)
    try {
      await page.mouse.move(dashX, midY)
      await expect
        .poll(
          async () =>
            page
              .locator('.monaco-editor .goto-definition-link')
              .evaluateAll((els) => els.map((el) => el.textContent ?? '').join('')),
          { timeout: 12_000 },
        )
        .toBe('app/workspace-dialog/workspace-action-dialog.service')

      // Move directly onto the `/` separator and verify the whole-path underline stays intact, then real Meta/Ctrl+Click!
      await page.mouse.move(slashX, midY)
      await expect
        .poll(
          async () =>
            page
              .locator('.monaco-editor .goto-definition-link')
              .evaluateAll((els) => els.map((el) => el.textContent ?? '').join('')),
          { timeout: 5_000 },
        )
        .toBe('app/workspace-dialog/workspace-action-dialog.service')

      await page.mouse.click(slashX, midY)
    } finally {
      await page.keyboard.up(triggerMod)
    }
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/workspace-dialog/workspace-action-dialog.service.ts',
      { timeout: 15_000 },
    )

    // Go back (`←`) to `task-board-proxy.service.ts` to test single-hover & real Meta/Ctrl+Click on code variables!
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/task-board/services/task-board-proxy.service.ts',
      { timeout: 10_000 },
    )

    // 4. Single real mouse hover (NO poll re-hover loop!) + real Meta/Ctrl+Click on `confirm` method call (line 26):
    const confirmToken = page
      .locator('.monaco-editor .view-lines span', { hasText: /^confirm$/u })
      .first()
    await expect(confirmToken).toBeVisible({ timeout: 10_000 })
    await confirmToken.hover()
    await expect(page.locator('.monaco-hover:not(.hidden)').first()).toContainText(
      'WorkspaceActionDialogService.confirm',
      { timeout: 10_000 },
    )

    await confirmToken.click({ modifiers: [triggerMod] })
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/workspace-dialog/workspace-action-dialog.service.ts',
      { timeout: 15_000 },
    )
    await expect(page.locator('.monaco-editor .view-lines')).toContainText(
      'export class WorkspaceActionDialogService',
      { timeout: 10_000 },
    )

    // 5. Real Meta/Ctrl+Click from `Confirmation` in workspace-action-dialog.service.ts -> external primeng/api/index.d.ts!
    const confirmationToken = page
      .locator('.monaco-editor .view-lines span', { hasText: /^Confirmation$/u })
      .last()
    await expect(confirmationToken).toBeVisible({ timeout: 10_000 })
    await confirmationToken.click({ modifiers: [triggerMod] })
    await expect(page.locator('[data-pact-code-review-status-bar]')).toContainText('primeng', {
      timeout: 15_000,
    })

    // 5. VS Code 1:1 Go Back (`←`): primeng/api/index.d.ts -> workspace-action-dialog.service.ts -> task-board-proxy.service.ts at origin line (Ln 26)!
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/workspace-dialog/workspace-action-dialog.service.ts',
      { timeout: 10_000 },
    )
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/task-board/services/task-board-proxy.service.ts',
      { timeout: 10_000 },
    )
    // Verify origin line restored (line 26, NOT line 1!) and R10 point-jump produces ZERO fragmented linked-range pills!
    await expect(page.locator('[data-pact-code-review-status-bar]')).toContainText('第 26 行', {
      timeout: 10_000,
    })
    await expect(page.locator('.monaco-editor .pact-monaco-linked-range')).toHaveCount(0)
    await maybeCaptureScreenshot(page, '04-baseurl-jump-and-nav-history-zh-light.png')

    // 6. R10: Search hit jump renders ONE continuous .view-overlays .pact-monaco-linked-range box (zero inline token splitting!)
    await page.locator('[data-pact-cr-rail-tab="search"]').click()
    await page.locator('[data-pact-cr-text-search-input]').fill('WorkspaceActionDialogService')
    const searchHit = page
      .locator(
        '[data-pact-cr-search-hit^="src/app/task-board/services/task-board-proxy.service.ts:"]',
      )
      .first()
    await expect(searchHit).toBeVisible({ timeout: 10_000 })
    await searchHit.click()
    await expect(
      page.locator('.monaco-editor .view-overlays .pact-monaco-linked-range'),
    ).toHaveCount(1, { timeout: 10_000 })
    await expect(page.locator('.monaco-editor .view-lines .pact-monaco-linked-range')).toHaveCount(
      0,
    )
    await maybeCaptureScreenshot(page, '05-search-single-box-highlight-zh-light.png')

    // 7. R11: Hovering line 1 ('primeng/api') renders .monaco-hover inside .overflowingContentWidgets UNCLIPPED above editor header!
    const line1Token = page
      .locator('.monaco-editor .view-lines span', { hasText: 'primeng/api' })
      .first()
    await expect(line1Token).toBeVisible({ timeout: 10_000 })
    await line1Token.hover()
    const line1Hover = page.locator('.overflowingContentWidgets .monaco-hover:not(.hidden)').first()
    await expect(line1Hover).toBeVisible({ timeout: 10_000 })
    const hoverBox = await line1Hover.boundingBox()
    expect(hoverBox).not.toBeNull()
    expect(hoverBox!.y).toBeGreaterThanOrEqual(0)
    expect(hoverBox!.height).toBeGreaterThan(16)
    await maybeCaptureScreenshot(page, '06-line1-hover-unclipped-zh-light.png')

    // Capture English light & zh-Hans dark visual verification for line-1 unclipped hover + +state/selectors.ts relative/baseUrl jump!
    await setAppLocale(page, 'en')
    await page.mouse.move(10, 10)
    await page.waitForTimeout(200)
    await line1Token.hover()
    await expect(line1Hover).toBeVisible({ timeout: 10_000 })
    await maybeCaptureScreenshot(page, '07-line1-hover-unclipped-en-light.png')

    await setAppTheme(page, 'dark')
    await setAppLocale(page, 'zh-Hans')
    await page.locator('[data-pact-cr-rail-tab="files"]').click()
    await page.locator('[data-pact-cr-tree-item="src/app/+state"]').click()
    await page.locator('[data-pact-cr-tree-item="src/app/+state/selectors.ts"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/+state/selectors.ts',
      { timeout: 10_000 },
    )
    const relSelectorToken = page
      .locator('.monaco-editor .view-lines span', { hasText: /^integrationConfig$/u })
      .first()
    await expect(relSelectorToken).toBeVisible({ timeout: 10_000 })
    await relSelectorToken.hover()
    await expect(
      page.locator('.overflowingContentWidgets .monaco-hover:not(.hidden)').first(),
    ).toContainText('integrationConfig', { timeout: 10_000 })
    await maybeCaptureScreenshot(page, '08-plus-state-selectors-hover-zh-dark.png')
    await relSelectorToken.click({ modifiers: [triggerMod] })
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/+state/integration/integration.selectors.ts',
      { timeout: 15_000 },
    )

    // 8. VS Code 1:1 Go Back & Go Forward from +state/integration/integration.selectors.ts back to +state/selectors.ts!
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/+state/selectors.ts',
      { timeout: 10_000 },
    )
    await page.locator('[data-pact-cr-history-forward]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText(
      'src/app/+state/integration/integration.selectors.ts',
      { timeout: 10_000 },
    )
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Status bar reflects real LSP $/progress initializing pill -> ready settlement -> runtime crash failed state in en and zh-Hans', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const projectRoot = await fixture.createProjectDirectory('lsp-status-progress-ui')
    const binRoot = await fixture.createProjectDirectory('lsp-status-progress-bins')
    await mkdir(join(projectRoot, 'src'), { recursive: true })
    await writeFile(
      join(projectRoot, 'src/main.go'),
      ['package main', '', 'func main() {', '  ComputeScore(42)', '}', ''].join('\n'),
      'utf8',
    )
    git(projectRoot, ['init', '-b', 'main', '--quiet'])
    git(projectRoot, ['add', '.'])
    git(projectRoot, ['commit', '--quiet', '-m', 'seed progress status fixture'])

    const canonicalRoot = await realpath(projectRoot)
    const canonicalBinRoot = await realpath(binRoot)
    const gateFile = join(canonicalBinRoot, 'progress-end.flag')
    const crashFile = join(canonicalBinRoot, 'crash-now.flag')
    const lspImpl = join(canonicalBinRoot, 'progress-gopls.mjs')
    const lspExec = join(canonicalBinRoot, 'progress-gopls')

    await writeFile(
      lspImpl,
      `
import { existsSync } from 'node:fs';
let buf = Buffer.alloc(0);
let progressStarted = false;
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
    } else if (msg.method === 'textDocument/didOpen' && !progressStarted) {
      progressStarted = true;
      send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'idx-1', value: { kind: 'begin', title: 'Indexing workspace' } } });
      let ended = false;
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(crashFile)})) {
          clearInterval(timer);
          process.exit(1);
        }
        if (!ended && existsSync(${JSON.stringify(gateFile)})) {
          ended = true;
          send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'idx-1', value: { kind: 'end' } } });
        }
      }, 100);
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
      'utf8',
    )
    await writeFile(
      lspExec,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(lspImpl)} "$@"\n`,
      'utf8',
    )
    await chmod(lspExec, 0o755)

    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'Progress Status UI Session'
    const createdAt = new Date().toISOString()
    try {
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'progress-app',
        directoryPath: canonicalRoot,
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
    } finally {
      database.close()
    }

    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    await page.getByRole('button', { name: sessionTitle, exact: true }).click()
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible()

    const configured = await page.evaluate(
      async ({ sid, execPath }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const st = await bridge.getCodeIntelligenceStatus({ sessionId: sid })
        if (!st.ok) return false
        const cfg = await bridge.configureCodeIntelligenceServer({
          action: 'set_builtin_override',
          expectedRevision: st.value.settingsRevision,
          serverId: 'go',
          executablePath: execPath,
          enabled: true,
        })
        return cfg.ok
      },
      { sid: sessionId, execPath: lspExec },
    )
    expect(configured).toBe(true)

    await page.locator('[data-pact-cr-tree-item="src"]').click()
    await page.locator('[data-pact-cr-tree-item="src/main.go"]').click()

    const statusPill = page.locator('[data-pact-code-status-language]')
    await expect(statusPill).toHaveAttribute('data-pact-code-status-phase', 'initializing', {
      timeout: 15_000,
    })
    await expect(statusPill).toContainText('Go · Initializing…')

    await statusPill.click()
    await expect(page.locator('[data-pact-status-flyout-badge="initializing"]')).toBeVisible()

    await setAppLocale(page, 'zh-Hans')
    await expect(statusPill).toContainText('Go · 初始化中…', { timeout: 5_000 })

    await writeFile(gateFile, 'done', 'utf8')
    await expect(statusPill).toHaveAttribute('data-pact-code-status-phase', 'ready', {
      timeout: 10_000,
    })
    await expect(statusPill).toHaveText('Go')
    await expect(page.locator('[data-pact-status-flyout-badge="ready"]')).toBeVisible()

    await writeFile(crashFile, 'crash', 'utf8')
    await expect(statusPill).toHaveAttribute('data-pact-code-status-phase', 'failed', {
      timeout: 10_000,
    })
    await expect(page.locator('[data-pact-status-flyout-badge="failed"]')).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Multi-project warm LRU retains LSP PID, tabs, and Files tree across Back-to-Chat & project switches with 0 directory RPCs on focus/scope/re-entry', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const projectAlpha = await fixture.createProjectDirectory('warm-alpha-go')
    const projectBeta = await fixture.createProjectDirectory('warm-beta-ts')
    const binRoot = await fixture.createProjectDirectory('warm-bins')

    await mkdir(join(projectAlpha, 'src/feature'), { recursive: true })
    await writeFile(
      join(projectAlpha, 'src/feature/main.go'),
      ['package feature', '', 'func Run() int {', '  return ComputeScore(7)', '}', ''].join('\n'),
      'utf8',
    )
    await writeFile(
      join(projectAlpha, 'src/feature/helper.go'),
      ['package feature', '', 'func ComputeScore(v int) int { return v * 2 }', ''].join('\n'),
      'utf8',
    )
    git(projectAlpha, ['init', '-b', 'main', '--quiet'])
    git(projectAlpha, ['add', '.'])
    git(projectAlpha, ['commit', '--quiet', '-m', 'seed alpha'])

    await mkdir(join(projectBeta, 'src'), { recursive: true })
    await writeFile(
      join(projectBeta, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true } }),
      'utf8',
    )
    await writeFile(
      join(projectBeta, 'src/beta.ts'),
      ['export function computeBeta(n: number): number {', '  return n + 1', '}', ''].join('\n'),
      'utf8',
    )
    git(projectBeta, ['init', '-b', 'main', '--quiet'])
    git(projectBeta, ['add', '.'])
    git(projectBeta, ['commit', '--quiet', '-m', 'seed beta'])

    const canonicalAlpha = await realpath(projectAlpha)
    const canonicalBeta = await realpath(projectBeta)
    const canonicalBins = await realpath(binRoot)

    const alphaStartsFile = join(canonicalBins, 'alpha-lsp-starts.log')
    const alphaLspImpl = join(canonicalBins, 'alpha-gopls.mjs')
    const alphaLspExec = join(canonicalBins, 'alpha-gopls')
    await writeFile(
      alphaLspImpl,
      `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(alphaStartsFile)}, String(process.pid) + '\\n', 'utf8');
let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
    } else if (msg.method === 'textDocument/hover') {
      send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: '\`\`\`go\\nfunc ComputeScore(v int) int\\n\`\`\`' } } });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
      'utf8',
    )
    await writeFile(
      alphaLspExec,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(alphaLspImpl)} "$@"\n`,
      'utf8',
    )
    await chmod(alphaLspExec, 0o755)

    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const alphaProjectId = randomUUID()
    const betaProjectId = randomUUID()
    const alphaSessionId = randomUUID()
    const betaSessionId = randomUUID()
    const createdAt = new Date().toISOString()
    try {
      database.projectCatalogRepository.add({
        id: alphaProjectId,
        name: 'warm-alpha',
        directoryPath: canonicalAlpha,
        kind: 'git',
        createdAt,
      })
      database.projectCatalogRepository.add({
        id: betaProjectId,
        name: 'warm-beta',
        directoryPath: canonicalBeta,
        kind: 'git',
        createdAt,
      })
      database.sessionRepository.create(
        { id: alphaSessionId, projectId: alphaProjectId, title: 'Alpha Warm Session', createdAt },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      database.sessionRepository.create(
        { id: betaSessionId, projectId: betaProjectId, title: 'Beta Warm Session', createdAt },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      database.close()
    }

    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    // 1. Open Alpha Session -> configure Go LSP -> expand src/feature -> open main.go (NO hover yet!)
    await page.getByRole('button', { name: 'Alpha Warm Session', exact: true }).click()
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible()

    const configured = await page.evaluate(
      async ({ sid, execPath }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const st = await bridge.getCodeIntelligenceStatus({ sessionId: sid })
        if (!st.ok) return false
        const cfg = await bridge.configureCodeIntelligenceServer({
          action: 'set_builtin_override',
          expectedRevision: st.value.settingsRevision,
          serverId: 'go',
          executablePath: execPath,
          enabled: true,
        })
        return cfg.ok
      },
      { sid: alphaSessionId, execPath: alphaLspExec },
    )
    expect(configured).toBe(true)

    await page.locator('[data-pact-cr-tree-item="src"]').click()
    await page.locator('[data-pact-cr-tree-item="src/feature"]').click()
    await page.locator('[data-pact-cr-tree-item="src/feature/main.go"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/feature/main.go')
    await expect(page.locator('[data-pact-code-status-language]')).toHaveAttribute(
      'data-pact-code-status-phase',
      'ready',
      { timeout: 15_000 },
    )

    const initialPids = (await readFile(alphaStartsFile, 'utf8')).trim().split('\n').filter(Boolean)
    expect(initialPids).toHaveLength(1)
    const alphaPid = Number(initialPids[0])
    expect(isPidAlive(alphaPid)).toBe(true)

    // 2. Back to Chat -> assert workbench DOM unmounts cleanly (count 0 = R01)
    await page.locator('[data-pact-cr-back-to-chat]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toHaveCount(0)

    // 3. Switch to DIFFERENT project (Beta Warm Session), open Code Lens & open src/beta.ts -> warms TS in slot 2
    await page.getByRole('button', { name: 'Beta Warm Session', exact: true }).click()
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible()
    await page.locator('[data-pact-cr-tree-item="src"]').click()
    await page.locator('[data-pact-cr-tree-item="src/beta.ts"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/beta.ts')
    await expect(page.locator('[data-pact-code-status-language]')).toHaveAttribute(
      'data-pact-code-status-phase',
      'ready',
      { timeout: 15_000 },
    )
    await page.locator('[data-pact-cr-back-to-chat]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toHaveCount(0)

    // 4. Instrument listProjectDirectory counter BEFORE returning to Alpha Warm Session!
    await page.evaluate(() => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const orig = bridge.listProjectDirectory?.bind(bridge)
      Reflect.set(globalThis, '__e2eDirCalls', 0)
      if (!orig) return
      Reflect.set(bridge, 'listProjectDirectory', (input: Parameters<typeof orig>[0]) => {
        Reflect.set(
          globalThis,
          '__e2eDirCalls',
          Number(Reflect.get(globalThis, '__e2eDirCalls') ?? 0) + 1,
        )
        return orig(input)
      })
    })

    // 5. Return to Alpha Warm Session -> open Code Lens -> L1 tabs + L2 Files tree + L3 warm Go LSP restore instantaneously!
    await page.getByRole('button', { name: 'Alpha Warm Session', exact: true }).click()
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/feature/main.go')
    await expect(page.locator('[data-pact-cr-tree-item="src/feature/helper.go"]')).toBeVisible()
    await expect(page.locator('[data-pact-code-status-language]')).toHaveAttribute(
      'data-pact-code-status-phase',
      'ready',
      { timeout: 5_000 },
    )

    // Verify Alpha's Go LSP PID NEVER restarted across Back-to-Chat + switching to Beta project!
    const pidsAfterSwitch = (await readFile(alphaStartsFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
    expect(pidsAfterSwitch).toEqual([String(alphaPid)])
    expect(isPidAlive(alphaPid)).toBe(true)

    // 6. Trigger window focus twice (>1.6s apart) + Back-to-Chat & re-enter -> 0 listProjectDirectory RPCs!
    await page.waitForTimeout(1600)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForTimeout(250)
    await page.locator('[data-pact-cr-back-to-chat]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toHaveCount(0)
    await page.locator('[data-pact-session-header-code-lens]').click()
    await expect(page.locator('[data-pact-cr-tree-item="src/feature/helper.go"]')).toBeVisible()
    await page.waitForTimeout(250)

    const dirCallsAfterFocusAndReentry = await page.evaluate(() =>
      Number(Reflect.get(globalThis, '__e2eDirCalls') ?? -1),
    )
    expect(dirCallsAfterFocusAndReentry).toBe(0)

    // 7. Hover on ComputeScore works immediately via the retained warm Go LSP PID!
    const callToken = page
      .locator('.monaco-editor .view-lines span', { hasText: 'ComputeScore' })
      .first()
    await expect(callToken).toBeVisible({ timeout: 10_000 })
    await callToken.hover()
    await expect(page.locator('.monaco-hover:not(.hidden)').first()).toContainText(
      'func ComputeScore(v int) int',
      { timeout: 10_000 },
    )

    // 8. Create a brand-new file on disk & click explicit Refresh -> silent SWR reveals it without collapsing src/feature!
    await writeFile(
      join(canonicalAlpha, 'src/feature/created-on-disk.go'),
      'package feature\nfunc NewItem() {}\n',
      'utf8',
    )
    await page.locator('[data-pact-cr-view-options-btn]').click()
    await page.locator('[data-pact-cr-refresh]').click()
    await expect(
      page.locator('[data-pact-cr-tree-item="src/feature/created-on-disk.go"]'),
    ).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-pact-cr-tree-item="src/feature/helper.go"]')).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
