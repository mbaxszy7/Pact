import { expect, type ElectronApplication } from '@playwright/test'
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
