import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const screenshotDir = process.env.PACT_CODE_REVIEW_SCREENSHOT_DIR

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

function sha256(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex')
}

async function seedMonorepoReviewFixture(fixture: RuntimeFixture): Promise<{
  sessionTitle: string
  appRoot: string
}> {
  const monoRoot = await fixture.createProjectDirectory('code-review-monorepo')
  const appRoot = join(monoRoot, 'packages/app')
  const siblingRoot = join(monoRoot, 'packages/sibling')
  await mkdir(join(appRoot, 'src/utils'), { recursive: true })
  await mkdir(join(appRoot, 'node_modules/@demo/sdk'), { recursive: true })
  await mkdir(join(siblingRoot, 'src'), { recursive: true })

  await writeFile(
    join(appRoot, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
    'utf8',
  )
  await writeFile(
    join(appRoot, 'node_modules/@demo/sdk/package.json'),
    JSON.stringify({ name: '@demo/sdk', version: '1.0.0', types: './index.d.ts' }),
    'utf8',
  )
  await writeFile(
    join(appRoot, 'node_modules/@demo/sdk/index.d.ts'),
    [
      '/** External dependency configuration contract. */',
      'export interface ScoreConfig {',
      '  readonly multiplier: number',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )

  const mathSource = [
    "import type { ScoreConfig } from '@demo/sdk'",
    '',
    '/** Doubles an input score value. */',
    'export function calculateScore(value: number, config?: ScoreConfig): number {',
    '  return value * (config?.multiplier ?? 2)',
    '}',
    '',
  ].join('\n')
  const serviceBefore = [
    "import { calculateScore } from './utils/math'",
    '',
    'export function runService(input: number): number {',
    '  const base = calculateScore(input)',
    '  return base + 1',
    '}',
    '',
  ].join('\n')
  const serviceAfter = [
    "import { calculateScore } from './utils/math'",
    '',
    'export function runService(input: number): number {',
    '  const base = calculateScore(input)',
    '  const bonus = base > 10 ? 5 : 2',
    '  return base + bonus',
    '}',
    '',
  ].join('\n')
  const notesAdded = ['export const REVIEW_NOTES = [', "  'Verify bonus threshold',", ']', ''].join(
    '\n',
  )
  const pythonHelper = [
    '# Weighted scoring helper',
    'def compute_weight(value: int) -> int:',
    '    if value > 10:',
    '        return value * 3',
    '    return value * 2',
    '',
  ].join('\n')

  await writeFile(join(siblingRoot, 'src/secret.ts'), 'export const outsideOnly = 1\n', 'utf8')
  await writeFile(join(appRoot, 'src/utils/math.ts'), mathSource, 'utf8')
  await writeFile(join(appRoot, 'src/utils/scoring.py'), pythonHelper, 'utf8')
  await writeFile(join(appRoot, 'src/service.ts'), serviceBefore, 'utf8')
  await writeFile(join(appRoot, 'src/logo.bin'), Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47]))

  git(monoRoot, ['init', '-b', 'main', '--quiet'])
  git(monoRoot, ['add', '.'])
  git(monoRoot, ['commit', '--quiet', '-m', 'initial monorepo commit'])

  // Apply live uncommitted edits strictly inside packages/app.
  await writeFile(join(appRoot, 'src/service.ts'), serviceAfter, 'utf8')
  await writeFile(join(appRoot, 'src/notes.ts'), notesAdded, 'utf8')

  const canonicalAppRoot = await realpath(appRoot)
  const database = await PactDatabase.open({
    filePath: fixture.databaseFile,
    migrationsFolder,
  })

  const projectId = randomUUID()
  const sessionId = randomUUID()
  const sessionTitle = 'Code Review Workbench Session'
  const createdAt = new Date().toISOString()

  try {
    database.projectCatalogRepository.add({
      id: projectId,
      name: 'app',
      directoryPath: canonicalAppRoot,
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
    const started = database.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Add bonus scoring to runService.',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    database.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 'cr-turn-1',
      outputId: 'cr-out-1',
      text: 'Updated `src/service.ts` with bonus scoring and added `src/notes.ts`.',
    })
    database.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'cr-turn-1',
      outcome: 'completed',
    })

    // Seed a visible WorkspaceChangeSet so WorkspaceChangesCard renders on the completed reply.
    const changeSet = database.workspaceChangesRepository.begin({
      runId: started.run.id,
      sessionId,
      projectId,
      agentId: 'codex',
      root: canonicalAppRoot,
      preCheckpointId: null,
      preTreeOid: null,
    })
    const settled = database.workspaceChangesRepository.settle({
      id: changeSet.id,
      postCheckpointId: null,
      postTreeOid: null,
      files: [
        {
          path: 'src/service.ts',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: null,
          afterBlobOid: null,
          before: {
            hash: sha256(serviceBefore),
            bytes: Buffer.byteLength(serviceBefore),
            mode: 0o100644,
          },
          after: {
            hash: sha256(serviceAfter),
            bytes: Buffer.byteLength(serviceAfter),
            mode: 0o100644,
          },
          additions: 2,
          deletions: 1,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
        {
          path: 'src/notes.ts',
          previousPath: null,
          kind: 'added',
          beforeBlobOid: null,
          afterBlobOid: null,
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: sha256(notesAdded), bytes: Buffer.byteLength(notesAdded), mode: 0o100644 },
          additions: 3,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: false,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
      ],
    })
    database.conversationRepository.recordWorkspaceChanges(settled)
  } finally {
    database.close()
  }

  return { sessionTitle, appRoot: canonicalAppRoot }
}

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

test('Code Review Workbench walkthrough: monorepo subtree scope, accept/reject on disk, inline comments, decoupled feedback, quick open & i18n/themes', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedMonorepoReviewFixture(fixture)
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    // R11: Verify inline @layer base reload backdrop + translucent steady-state rule in real Electron.
    const backdropState = await page.evaluate(() => {
      const styleTexts = [...document.querySelectorAll('style')].map((el) => el.textContent ?? '')
      const hasLayerRule = styleTexts.some(
        (txt) =>
          txt.includes('@layer base') &&
          txt.includes('var(--pact-canvas, #ebf5ff)') &&
          txt.includes('var(--pact-canvas, #0f1720)') &&
          txt.includes("html[data-material='translucent']"),
      )
      const root = document.documentElement
      const originalMaterial = root.dataset.material
      const originalTheme = root.dataset.theme
      root.dataset.theme = 'light'
      root.dataset.material = 'translucent'
      const translucentBg = getComputedStyle(root).backgroundColor
      delete root.dataset.material
      const fallbackLightBg = getComputedStyle(root).backgroundColor
      if (originalMaterial === undefined) delete root.dataset.material
      else root.dataset.material = originalMaterial
      if (originalTheme === undefined) delete root.dataset.theme
      else root.dataset.theme = originalTheme
      return { hasLayerRule, translucentBg, fallbackLightBg }
    })
    expect(backdropState.hasLayerRule).toBe(true)
    expect(backdropState.translucentBg).toBe('rgba(0, 0, 0, 0)')
    expect(backdropState.fallbackLightBg).toBe('rgb(235, 245, 255)')

    // Open the seeded session.
    const sessionBtn = page.getByRole('button', { name: seeded.sessionTitle, exact: true })
    await expect(sessionBtn).toBeVisible()
    await sessionBtn.click()
    await expect(page.locator('[data-pact-review-changes-btn]')).toBeVisible()

    // Type an unsent draft in Chat's Composer to prove decoupled Send feedback preserves it.
    const composerInput = page.getByRole('combobox', { name: 'Message', exact: true })
    await composerInput.fill('Keep this composer draft untouched')

    // Entry 1: Open Code Review Workbench from WorkspaceChangesCard primary button.
    await page.locator('[data-pact-review-changes-btn]').click()
    const workbench = page.locator('[data-pact-code-review-workbench]')
    await expect(workbench).toBeVisible()

    // R01: Verify titlebar uses `.pact-titlebar` + `.pact-titlebar-content` and clears macOS traffic lights when titlebar-area-x is present.
    const crHeader = page.locator('[data-pact-code-review-workbench] > header')
    await expect(crHeader).toHaveClass(/pact-titlebar/u)
    await expect(crHeader).toHaveClass(/workspace-titlebar/u)
    const crTitlebarContent = crHeader.locator('[data-pact-cr-titlebar-content]')
    await expect(crTitlebarContent).toHaveClass(/pact-titlebar-content/u)
    await expect(crHeader.locator('fieldset')).toHaveAttribute('data-titlebar-interactive', 'true')
    await expect(page.locator('[data-pact-cr-send-feedback-btn]').locator('..')).toHaveAttribute(
      'data-titlebar-interactive',
      'true',
    )

    // Verify Warm Porcelain Atelier floating editor sheet & Explorer toggle (U1).
    const editorSheet = page.locator('[data-pact-cr-editor-sheet]')
    await expect(editorSheet).toBeVisible()
    await expect(editorSheet).toHaveClass(/workspace-sheet/u)
    await expect(workbench).toHaveAttribute('data-explorer-open', 'true')

    // Verify changed files loaded with `+additions / -deletions` stats (auto-falls back to Uncommitted since no baseline ref was seeded).
    const serviceRow = page.locator('[data-pact-cr-changed-file="src/service.ts"]')
    await expect(serviceRow).toBeVisible()
    await expect(serviceRow).toContainText('+2')
    await expect(page.locator('[data-pact-cr-changed-file="src/notes.ts"]')).toBeVisible()
    await expect(page.getByText('File preview is busy or closing. Try again.')).toHaveCount(0)

    // Select src/service.ts and wait for Monaco diff hunk action bar to render.
    await serviceRow.click()
    const firstHunkPill = page.locator('[data-pact-cr-hunk-pill]').first()
    await expect(firstHunkPill).toBeVisible({ timeout: 15_000 })

    // R01: Verify hunk pill stays comfortably clear of Monaco's right overview ruler & scrollbar.
    const workbenchBox = await workbench.boundingBox()
    const overlayBox = await page.locator('[data-pact-code-review-overlay]').boundingBox()
    const hunkPillBox = await firstHunkPill.boundingBox()
    expect(workbenchBox).not.toBeNull()
    expect(overlayBox).not.toBeNull()
    expect(hunkPillBox).not.toBeNull()
    expect(
      workbenchBox!.x + workbenchBox!.width - (hunkPillBox!.x + hunkPillBox!.width),
    ).toBeGreaterThanOrEqual(40)

    // R03: Verify no-baseline fallback disables session scope with tooltip instead of rendering a blue banner.
    const sessionScopeBtn = page.locator('[data-pact-cr-scope="session"]')
    await expect(sessionScopeBtn).toBeDisabled()
    await expect(sessionScopeBtn).toHaveAttribute('title', /No session baseline yet/i)

    // Capture Light (en) screenshot of Diff walkthrough.
    await maybeCaptureScreenshot(page, '01-workbench-en-light.png')

    // Verify Explorer collapse & expand via titlebar toggle (`PanelLeft` / `data-explorer-open`).
    const explorerToggle = page.locator('[data-pact-cr-explorer-toggle]')
    await expect(explorerToggle).toHaveAttribute('aria-expanded', 'true')
    await explorerToggle.click()
    await expect(workbench).toHaveAttribute('data-explorer-open', 'false')
    await expect(explorerToggle).toHaveAttribute('aria-expanded', 'false')
    await maybeCaptureScreenshot(page, '08-explorer-collapsed-en-light.png')
    await explorerToggle.click()
    await expect(workbench).toHaveAttribute('data-explorer-open', 'true')
    await expect(explorerToggle).toHaveAttribute('aria-expanded', 'true')

    // Accept the hunk and verify file-centric progress updates to 1 / 2 reviewed.
    await page.locator('[data-pact-cr-hunk-accept]').first().click()
    await expect(page.locator('[data-pact-cr-files-progress]')).toContainText('1 / 2')

    // Add an inline comment from the hunk Comment icon button.
    await page.locator('[data-pact-cr-hunk-comment]').first().click()
    const commentTextarea = page.locator('[data-pact-inline-comment-textarea]')
    await expect(commentTextarea).toBeVisible()
    await expect(commentTextarea).toHaveValue('')
    await commentTextarea.fill('Please make the bonus threshold configurable.')
    await page.locator('[data-pact-inline-comment-save]').click()
    await expect(commentTextarea).toBeHidden()
    const commentCard = page.locator('[data-pact-inline-comment-card]').first()
    await expect(commentCard).toBeVisible()
    await expect(page.locator('[data-pact-cr-send-feedback-btn]')).toContainText('(1)')

    // R04: Verify unified hunk stepper renders `1 / 1` and prev/next controls work.
    await expect(page.locator('[data-pact-cr-hunk-counter]')).toHaveText('1 / 1')
    await page.locator('[data-pact-cr-next-hunk]').click()
    await page.locator('[data-pact-cr-prev-hunk]').click()

    // R01: Verify inline comment card is indented past Monaco `.view-lines` code start and bounded <= 660px.
    const inlineViewLinesBox = await page
      .locator('.monaco-diff-editor .editor.modified .view-lines')
      .first()
      .boundingBox()
    const commentBox = await commentCard.boundingBox()
    expect(inlineViewLinesBox).not.toBeNull()
    expect(commentBox).not.toBeNull()
    expect(commentBox!.width).toBeLessThanOrEqual(660)
    expect(commentBox!.x).toBeGreaterThanOrEqual(inlineViewLinesBox!.x - 4)

    // Capture Light (en) screenshot with inline comment card rendered.
    await maybeCaptureScreenshot(page, '02-inline-comment-en-light.png')

    // R02 + R01: Open Display options popover, enable Split Diff and verify modified-pane overlay bounds.
    await page.locator('[data-pact-cr-view-options-btn]').click()
    const optionsPopover = page.locator('[data-pact-cr-view-options-popover]')
    await expect(optionsPopover).toBeVisible()
    await maybeCaptureScreenshot(page, '06-view-options-popover-en-light.png')
    await page.locator('[data-pact-cr-toggle-split]').click()
    await expect(page.locator('[data-pact-cr-toggle-split]')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await page.keyboard.press('Escape')
    await expect(optionsPopover).toBeHidden()

    await expect(firstHunkPill).toBeVisible()
    await expect(commentCard).toBeVisible()
    const splitModifiedBox = await page
      .locator('.monaco-diff-editor .editor.modified')
      .first()
      .boundingBox()
    const splitOverlayBox = await page.locator('[data-pact-code-review-overlay]').boundingBox()
    const splitHunkBox = await firstHunkPill.boundingBox()
    const splitCommentBox = await commentCard.boundingBox()
    expect(splitModifiedBox).not.toBeNull()
    expect(splitOverlayBox).not.toBeNull()
    expect(splitHunkBox).not.toBeNull()
    expect(splitCommentBox).not.toBeNull()
    expect(splitOverlayBox!.x).toBeGreaterThanOrEqual(splitModifiedBox!.x - 2)
    expect(splitOverlayBox!.x + splitOverlayBox!.width).toBeLessThanOrEqual(
      splitModifiedBox!.x + splitModifiedBox!.width + 2,
    )
    expect(splitHunkBox!.x + splitHunkBox!.width).toBeLessThanOrEqual(
      splitModifiedBox!.x + splitModifiedBox!.width - 14,
    )
    expect(splitCommentBox!.x + splitCommentBox!.width).toBeLessThanOrEqual(
      splitModifiedBox!.x + splitModifiedBox!.width - 14,
    )

    // Switch back to Inline Diff, then verify Full-file mode keeps comment card bounded & aligned.
    await page.locator('[data-pact-cr-view-options-btn]').click()
    await page.locator('[data-pact-cr-toggle-split]').click()
    await expect(page.locator('[data-pact-cr-toggle-split]')).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    await page.keyboard.press('Escape')
    await expect(optionsPopover).toBeHidden()

    await page.locator('[data-pact-cr-mode-file]').click()
    await expect(commentCard).toBeVisible({ timeout: 10_000 })
    const fullFileCommentBox = await commentCard.boundingBox()
    expect(fullFileCommentBox).not.toBeNull()
    expect(fullFileCommentBox!.width).toBeLessThanOrEqual(660)
    await page.locator('[data-pact-cr-mode-diff]').click()
    await expect(firstHunkPill).toBeVisible({ timeout: 10_000 })

    // Verify Monorepo Subtree Scoping in the Files explorer rail + rapid file switching & binary fallback.
    await page.locator('[data-pact-cr-rail-tab="files"]').click()
    await expect(page.locator('[data-pact-cr-scope-root-label]')).toContainText('app')
    await expect(page.locator('[data-pact-cr-tree-item="src"]')).toBeVisible()
    await expect(page.locator('[data-pact-cr-tree-item="sibling"]')).toHaveCount(0)
    // Active file (`src/service.ts`) auto-expands `src` cleanly on switching to Files tab.
    await expect(page.locator('[data-pact-cr-tree-item="src/logo.bin"]')).toBeVisible()
    // Rapidly click across files (text + binary + back to text) to verify zero 1-slot busy collision and zero crash.
    await page.locator('[data-pact-cr-tree-item="src/service.ts"]').click()
    await page.locator('[data-pact-cr-tree-item="src/notes.ts"]').click()
    await page.locator('[data-pact-cr-tree-item="src/logo.bin"]').click()
    await expect(page.locator('[data-pact-binary-fallback]')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('File preview is busy or closing. Try again.')).toHaveCount(0)
    await page.locator('[data-pact-cr-tree-item="src/service.ts"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/service.ts')
    await expect(page.getByText('File preview is busy or closing. Try again.')).toHaveCount(0)

    // Test Quick Open modal (`Cmd+P` button) & navigation history Back button.
    await page.locator('[data-pact-cr-quick-open-btn]').click()
    const quickInput = page.locator('[data-pact-code-review-quick-open-input]')
    await expect(quickInput).toBeVisible()
    await quickInput.fill('scoring.py')
    await expect(page.locator('[data-pact-quick-open-hit="src/utils/scoring.py"]')).toBeVisible()
    await page.locator('[data-pact-quick-open-hit="src/utils/scoring.py"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/utils/scoring.py')
    // R04: Verify non-TS/JS Python file renders real multi-token Monaco syntax highlighting (not plain .mtk1).
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const spans = Array.from(
              document.querySelectorAll('.monaco-editor .view-lines span[class*="mtk"]'),
            )
            const classes = new Set<string>()
            for (const el of spans) {
              for (const cls of el.classList) {
                if (/^mtk\d+$/u.test(cls)) classes.add(cls)
              }
            }
            return classes.size
          }),
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(3)
    await maybeCaptureScreenshot(page, '09-python-highlight-en-light.png')

    // Return to src/service.ts and verify real cross-file Cmd/Ctrl+Click function jump (`calculateScore` -> `src/utils/math.ts`).
    await expect(page.locator('[data-pact-cr-history-back]')).toBeEnabled()
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/service.ts')
    await expect(firstHunkPill).toBeVisible({ timeout: 10_000 })

    const symbolToken = page
      .locator('.monaco-diff-editor .editor.modified .view-lines span', {
        hasText: 'calculateScore',
      })
      .last()
    await expect(symbolToken).toBeVisible({ timeout: 10_000 })
    const jumpModifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await symbolToken.click({ modifiers: [jumpModifier] })
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/utils/math.ts', {
      timeout: 10_000,
    })
    await expect(page.locator('[data-pact-cr-history-back]')).toBeEnabled()
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/service.ts')

    // Test Dark mode (en) + zh-Hans localization screenshots!
    await setAppTheme(page, 'dark')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await maybeCaptureScreenshot(page, '03-workbench-en-dark.png')

    await setAppLocale(page, 'zh-Hans')
    await expect(page.locator('[data-pact-cr-back-to-chat]')).toContainText('返回对话')
    await maybeCaptureScreenshot(page, '04-workbench-zh-dark.png')

    await setAppTheme(page, 'light')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await maybeCaptureScreenshot(page, '05-workbench-zh-light.png')

    // Switch back to English for remaining assertions.
    await setAppLocale(page, 'en')
    await expect(page.locator('[data-pact-cr-back-to-chat]')).toContainText('Back to Chat')

    // Real disk reject of added file `src/notes.ts` (R05: no redundant info toast).
    await page.locator('[data-pact-cr-rail-tab="changed"]').click()
    await page.locator('[data-pact-cr-changed-file="src/notes.ts"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/notes.ts')
    await page.locator('[data-pact-cr-reject-file]').click()
    await expect
      .poll(() => existsSync(join(seeded.appRoot, 'src/notes.ts')), { timeout: 10_000 })
      .toBe(false)
    await expect(page.locator('[data-pact-toast-tone="info"]')).toHaveCount(0)
    await expect(page.getByText(/rejected on disk/i)).toHaveCount(0)
    // Verify `src/service.ts` was NOT touched by rejecting `src/notes.ts`.
    expect(await readFile(join(seeded.appRoot, 'src/service.ts'), 'utf8')).toContain('const bonus')

    // Send feedback popover: verify note is empty (never pre-filled) and Chat Composer stays preserved.
    await page.locator('[data-pact-cr-send-feedback-btn]').click()
    const feedbackPopover = page.locator('[data-pact-cr-feedback-popover]')
    await expect(feedbackPopover).toBeVisible()
    await expect(page.locator('[data-pact-cr-feedback-note]')).toHaveValue('')
    await page.locator('[data-pact-cr-back-to-chat]').click()
    await expect(workbench).toBeHidden()
    await expect(composerInput).toHaveText('Keep this composer draft untouched')

    // Entry 2: Open lightweight ContextInspector via file row, then jump to Code Review Workbench.
    await page
      .locator('[data-pact-workspace-changes] button', { hasText: 'service.ts' })
      .first()
      .click()
    const jumpBtn = page.locator('[data-pact-open-code-review-btn]').first()
    await expect(jumpBtn).toBeVisible({ timeout: 10_000 })
    await jumpBtn.click()
    await expect(workbench).toBeVisible()
    await expect(page.getByText('File preview is busy or closing. Try again.')).toHaveCount(0)

    // Verify macOS WCO safe-area shift when `titlebar-area-x` = 80px (matches live macOS BrowserWindow).
    if (screenshotDir) {
      await page.evaluate(() => {
        const content = document.querySelector<HTMLElement>('[data-pact-cr-titlebar-content]')
        if (content) {
          content.style.marginLeft = '80px'
          content.style.width = 'calc(100% - 80px)'
          content.style.maxWidth = 'calc(100% - 80px)'
        }
      })
      const shiftedBackBox = await page.locator('[data-pact-cr-back-to-chat]').boundingBox()
      expect(shiftedBackBox).not.toBeNull()
      expect(shiftedBackBox!.x).toBeGreaterThanOrEqual(84)
      await maybeCaptureScreenshot(page, '07-titlebar-macos-inset-en-light.png')
    }
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

function makePng(seed: number): Buffer {
  return Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    seed & 0xff,
    (seed >> 8) & 0xff,
    0x55,
  ])
}

function makePtr(buf: Buffer): string {
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(buf).digest('hex')}\nsize ${buf.length}\n`
}

test('Uncommitted Git Diff & Code Lens handle 270+ clean Git LFS binaries + CRLF edits in a monorepo subdirectory without false 256 overflow or LFS pointer overwrite', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const monoRoot = await fixture.createProjectDirectory('acme-monorepo')
    const appRoot = join(monoRoot, 'acme-frontend/apps/web-portal')
    await mkdir(join(appRoot, 'docs/user-guide'), { recursive: true })
    await mkdir(join(appRoot, 'src/app'), { recursive: true })

    await writeFile(
      join(monoRoot, '.gitattributes'),
      '*.png filter=lfs diff=lfs merge=lfs -text\n* text=auto\n',
      'utf8',
    )

    const cleanLfsFiles: Array<{ rel: string; buf: Buffer }> = [
      { rel: 'docs/user-guide/status-banner.png', buf: makePng(0) },
      ...Array.from({ length: 269 }, (_, idx) => ({
        rel: `docs/user-guide/shot-${String(idx + 1).padStart(3, '0')}.png`,
        buf: makePng(idx + 1),
      })),
    ]
    const editedPngBefore = makePng(900)
    const editedPngAfter = makePng(901)
    const serviceHeadLf = 'export const a = 1\nexport const b = 2\nexport const c = 3\n'
    const cleanCrlfFile = 'export const cleanOnly = true\r\n'

    await Promise.all([
      ...cleanLfsFiles.map(({ rel, buf }) => writeFile(join(appRoot, rel), makePtr(buf), 'utf8')),
      writeFile(join(appRoot, 'docs/edited.png'), makePtr(editedPngBefore), 'utf8'),
      writeFile(join(appRoot, 'src/app/service.ts'), serviceHeadLf, 'utf8'),
      writeFile(join(appRoot, 'src/app/clean-crlf.ts'), 'export const cleanOnly = true\n', 'utf8'),
    ])

    const noFilterArgs = [
      '-c',
      'filter.lfs.clean=',
      '-c',
      'filter.lfs.smudge=',
      '-c',
      'filter.lfs.process=',
      '-c',
      'filter.lfs.required=false',
    ]
    git(monoRoot, ['init', '-b', 'feature/lfs-subdir', '--quiet'])
    git(monoRoot, [...noFilterArgs, 'add', '.'])
    git(monoRoot, [...noFilterArgs, 'commit', '--quiet', '-m', 'seed 270 LFS pointers + specs'])
    const headOid = git(monoRoot, ['rev-parse', 'HEAD'])

    // Materialize all 270 clean LFS PNGs + clean CRLF file + 3 real uncommitted changes on disk.
    const serviceAfterCrlf = 'export const a = 1\r\nexport const b = 222\r\nexport const c = 3\r\n'
    const addedSpec = 'export const migratedSpec = true\n'
    await Promise.all([
      ...cleanLfsFiles.map(({ rel, buf }) => writeFile(join(appRoot, rel), buf)),
      writeFile(join(appRoot, 'src/app/clean-crlf.ts'), cleanCrlfFile, 'utf8'),
      writeFile(join(appRoot, 'docs/edited.png'), editedPngAfter),
      writeFile(join(appRoot, 'src/app/service.ts'), serviceAfterCrlf, 'utf8'),
      writeFile(join(appRoot, 'src/app/toolbar-actions-menu.module.spec.ts'), addedSpec, 'utf8'),
    ])

    const canonicalAppRoot = await realpath(appRoot)
    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'LFS & CRLF Monorepo Subdir Session'
    const createdAt = new Date().toISOString()
    try {
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'web-portal',
        directoryPath: canonicalAppRoot,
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
      const started = database.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Add standalone migration spec.',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      database.conversationRepository.applyEvent(sessionId, started.run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: 'lfs-turn-1',
        outputId: 'lfs-out-1',
        text: 'Added `src/app/toolbar-actions-menu.module.spec.ts` and updated `src/app/service.ts`.',
      })
      database.conversationRepository.applyEvent(sessionId, started.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'lfs-turn-1',
        outcome: 'completed',
      })
      const changeSet = database.workspaceChangesRepository.begin({
        runId: started.run.id,
        sessionId,
        projectId,
        agentId: 'codex',
        root: canonicalAppRoot,
        preCheckpointId: null,
        preTreeOid: null,
      })
      const settled = database.workspaceChangesRepository.settle({
        id: changeSet.id,
        postCheckpointId: null,
        postTreeOid: null,
        files: [
          {
            path: 'src/app/toolbar-actions-menu.module.spec.ts',
            previousPath: null,
            kind: 'added',
            beforeBlobOid: null,
            afterBlobOid: null,
            before: { hash: null, bytes: 0, mode: 0 },
            after: { hash: sha256(addedSpec), bytes: Buffer.byteLength(addedSpec), mode: 0o100644 },
            additions: 1,
            deletions: 0,
            hidden: false,
            reason: null,
            beforeAvailable: false,
            afterAvailable: true,
            modeKnown: true,
            undoStrategy: 'three_way',
          },
        ],
      })
      database.conversationRepository.recordWorkspaceChanges(settled)
    } finally {
      database.close()
    }

    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    await page.getByRole('button', { name: sessionTitle, exact: true }).click()
    await page.getByRole('button', { name: 'View changes', exact: true }).click()

    // 1. Switch to Uncommitted tab in the right Inspector: must show exact count `3` and zero 256 overflow!
    const uncommittedTab = page.getByRole('tab', { name: /^Uncommitted/u })
    await expect(uncommittedTab).toBeVisible()
    await expect(uncommittedTab).toContainText('3', { timeout: 15_000 })
    await uncommittedTab.click()
    await expect(page.getByText('Uncommitted diff unavailable')).toHaveCount(0)
    await expect(page.getByText('status-banner.png')).toHaveCount(0)

    // 2. Open Code Lens Workbench in Uncommitted scope: verify exact 3 files, `+1 / -1` on CRLF file, and real CRLF hunk Reject!
    await page.locator('[data-pact-open-code-review-btn]').first().click()
    const workbench = page.locator('[data-pact-code-review-workbench]')
    await expect(workbench).toBeVisible()
    await expect(
      page.locator('[data-pact-cr-changed-file="docs/user-guide/status-banner.png"]'),
    ).toHaveCount(0)
    await expect(page.locator('[data-pact-cr-changed-file="docs/edited.png"]')).toBeVisible()
    await expect(
      page.locator('[data-pact-cr-changed-file="src/app/toolbar-actions-menu.module.spec.ts"]'),
    ).toBeVisible()

    const serviceRow = page.locator('[data-pact-cr-changed-file="src/app/service.ts"]')
    await expect(serviceRow).toBeVisible()
    await expect(serviceRow).toContainText('+1')
    await serviceRow.click()
    await expect(page.locator('[data-pact-cr-hunk-pill]').first()).toBeVisible({ timeout: 15_000 })
    await page.locator('[data-pact-cr-hunk-reject]').first().click()

    await expect
      .poll(() => readFile(join(canonicalAppRoot, 'src/app/service.ts'), 'utf8'), {
        timeout: 10_000,
      })
      .toBe('export const a = 1\r\nexport const b = 2\nexport const c = 3\r\n')

    // 3. Verify IPC fail-closed guard blocks overwriting materialized LFS PNG on disk with HEAD's 130-byte pointer!
    const ptrBytes = Buffer.from(makePtr(editedPngBefore), 'utf8')
    const lfsRejectRes = await page.evaluate(
      async ({ sid, hOid, beforeSha, liveSha }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.rejectWorkspaceHunk!({
          sessionId: sid,
          scope: 'uncommitted',
          scopeKey: `uncommitted:${hOid}`,
          path: 'docs/edited.png',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: beforeSha,
          expectedLiveSha256: liveSha,
        })
      },
      {
        sid: sessionId,
        hOid: headOid,
        beforeSha: createHash('sha256').update(ptrBytes).digest('hex'),
        liveSha: createHash('sha256').update(editedPngAfter).digest('hex'),
      },
    )
    expect(lfsRejectRes.ok).toBe(false)
    expect(await readFile(join(canonicalAppRoot, 'docs/edited.png'))).toEqual(editedPngAfter)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Code Lens 0-diff full-project IDE: SessionHeader entry, untouched TS Hover, F12 jump, Shift+F12 Inline Peek, external .d.ts tab, single-input Cmd+P (@/#), and Explorer Search', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const projectRoot = await fixture.createProjectDirectory('code-lens-zero-diff-ide')
    await mkdir(join(projectRoot, 'src/utils'), { recursive: true })
    await mkdir(join(projectRoot, 'docs'), { recursive: true })
    await mkdir(join(projectRoot, 'node_modules/@demo/sdk'), { recursive: true })

    await writeFile(
      join(projectRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*'],
      }),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'node_modules/@demo/sdk/package.json'),
      JSON.stringify({ name: '@demo/sdk', version: '1.0.0', types: './index.d.ts' }),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'node_modules/@demo/sdk/index.d.ts'),
      [
        '/** External score contract from @demo/sdk. */',
        'export interface ScoreConfig {',
        '  readonly multiplier: number',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'src/utils/math.ts'),
      [
        "import type { ScoreConfig } from '@demo/sdk'",
        '',
        '/** Doubles a numeric score using optional config. */',
        'export function calculateScore(value: number, config?: ScoreConfig): number {',
        '  return value * (config?.multiplier ?? 2)',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'src/service.ts'),
      [
        "import { calculateScore } from './utils/math'",
        '',
        'export function runService(input: number): number {',
        '  return calculateScore(input) + 1',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    await writeFile(
      join(projectRoot, 'docs/guide.md'),
      '# Architecture Guide\n\nRendered natively inside Code Lens.\n',
      'utf8',
    )
    await writeFile(
      join(projectRoot, 'docs/logo.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
    await writeFile(
      join(projectRoot, 'docs/diagram.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" id="root" class="fixed inset-0 z-50 !max-w-none" width="48" height="48" viewBox="0 0 48 48"><circle cx="24" cy="24" r="18" fill="#0069e0"/></svg>\n',
      'utf8',
    )

    await writeFile(join(projectRoot, '.gitignore'), 'node_modules/\n', 'utf8')
    git(projectRoot, ['init', '-b', 'main', '--quiet'])
    git(projectRoot, ['add', '.gitignore', 'tsconfig.json', 'src', 'docs'])
    git(projectRoot, ['commit', '--quiet', '-m', 'clean 0-diff commit'])

    const canonicalRoot = await realpath(projectRoot)
    const database = await PactDatabase.open({
      filePath: fixture.databaseFile,
      migrationsFolder,
    })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'Zero Diff IDE Session'
    const createdAt = new Date().toISOString()
    try {
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'zero-diff-ide',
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

    // 1. Direct 0-diff entry via SessionHeader </> button -> Explorer auto-defaults to Files tab!
    await page.getByRole('button', { name: sessionTitle, exact: true }).click()
    const headerCodeBtn = page.locator('[data-pact-session-header-code-lens]')
    await expect(headerCodeBtn).toBeVisible()
    await headerCodeBtn.click()

    const workbench = page.locator('[data-pact-code-review-workbench]')
    await expect(workbench).toBeVisible()
    await expect(page.locator('[data-pact-cr-tree-item="src"]')).toBeVisible({ timeout: 10_000 })

    // 2. Open untouched src/service.ts -> verify 24px bottom status bar + bundled tsc@7.0.2 Hover!
    await page.locator('[data-pact-cr-tree-item="src"]').click()
    await page.locator('[data-pact-cr-tree-item="src/service.ts"]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/service.ts')
    await expect(page.locator('[data-pact-code-review-status-bar]')).toBeVisible()
    await expect(page.locator('[data-pact-code-status-language]')).toContainText('TypeScript')

    const callToken = page
      .locator('.monaco-editor .view-lines span', { hasText: 'calculateScore' })
      .last()
    await expect(callToken).toBeVisible({ timeout: 15_000 })

    // Wait for bundled tsc@7.0.2 LSP to respond to Hover on untouched file!
    await expect
      .poll(
        async () => {
          await callToken.hover()
          const hover = page.locator('.monaco-hover:not(.hidden)')
          if ((await hover.count()) === 0) return ''
          return (await hover.first().textContent()) ?? ''
        },
        { timeout: 20_000, intervals: [400, 600, 800] },
      )
      .toContain('calculateScore')

    // 3. F12 Go to Definition across untouched files (`src/service.ts` -> `src/utils/math.ts`)!
    await callToken.click()
    await page.keyboard.press('F12')
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/utils/math.ts', {
      timeout: 15_000,
    })

    // 4. Shift+F12 Inline Peek on `calculateScore` in `src/utils/math.ts` -> authentic `.peekview-widget`!
    const findTokenCenter = async (token: string, occurrence = 0) =>
      page.evaluate(
        ({ tok, occ }) => {
          const walker = document.createTreeWalker(
            document.querySelector('.monaco-editor .view-lines')!,
            NodeFilter.SHOW_TEXT,
          )
          let seen = 0
          for (;;) {
            const node = walker.nextNode()
            if (!node) break
            const text = node.textContent ?? ''
            let from = 0
            for (;;) {
              const idx = text.indexOf(tok, from)
              if (idx < 0) break
              if (seen === occ) {
                const range = document.createRange()
                range.setStart(node, idx)
                range.setEnd(node, idx + tok.length)
                const rect = range.getBoundingClientRect()
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
              }
              seen += 1
              from = idx + tok.length
            }
          }
          return null
        },
        { tok: token, occ: occurrence },
      )

    await expect(page.locator('.monaco-editor .view-lines')).toContainText(
      'Doubles a numeric score',
      { timeout: 10_000 },
    )
    const mathFnPoint = await findTokenCenter('calculateScore', 0)
    expect(mathFnPoint).not.toBeNull()
    await page.mouse.click(mathFnPoint!.x, mathFnPoint!.y)
    await expect(page.locator('[data-pact-code-status-cursor]')).toContainText('Ln 4', {
      timeout: 5_000,
    })
    await page.keyboard.press('Shift+F12')
    const peekWidget = page.locator('.peekview-widget')
    await expect(peekWidget).toBeVisible({ timeout: 15_000 })
    await expect(peekWidget).toContainText('service.ts')
    await expect(peekWidget.locator('.ref-tree .reference-file .label-name').first()).toBeVisible({
      timeout: 5_000,
    })
    await expect(peekWidget.locator('.ref-tree .referenceMatch').first()).toBeVisible({
      timeout: 5_000,
    })

    const peekTreeGeometry = await page.evaluate(() => {
      const refTree = document.querySelector<HTMLElement>('.reference-zone-widget .ref-tree')
      const fileRow = refTree?.querySelector('.reference-file')?.closest('.monaco-tl-row')
      const twistie = fileRow?.querySelector<HTMLElement>('.monaco-tl-twistie.collapsible')
      const labelContainer = fileRow?.querySelector<HTMLElement>(
        '.reference-file .monaco-icon-label-container',
      )
      const label = fileRow?.querySelector<HTMLElement>('.reference-file .label-name')
      const badge = fileRow?.querySelector<HTMLElement>('.reference-file .monaco-count-badge')
      const matchRow = refTree?.querySelector('.referenceMatch')?.closest('.monaco-tl-row')
      const matchContents = matchRow?.querySelector<HTMLElement>('.monaco-tl-contents')
      if (!refTree || !twistie || !labelContainer || !label || !badge || !matchContents) {
        return null
      }
      const treeRect = refTree.getBoundingClientRect()
      const twistieRect = twistie.getBoundingClientRect()
      const labelRect = label.getBoundingClientRect()
      const badgeRect = badge.getBoundingClientRect()
      const matchRect = matchContents.getBoundingClientRect()
      const containerStyle = window.getComputedStyle(labelContainer)
      return {
        twistieWidth: twistieRect.width,
        twistieRight: twistieRect.right,
        twistieCenterY: twistieRect.top + twistieRect.height / 2,
        labelLeft: labelRect.left,
        labelCenterY: labelRect.top + labelRect.height / 2,
        matchLeft: matchRect.left,
        badgeRight: badgeRect.right,
        treeRight: treeRect.right,
        containerDisplay: containerStyle.display,
        containerTextOverflow: containerStyle.textOverflow,
      }
    })
    expect(peekTreeGeometry).not.toBeNull()
    expect(peekTreeGeometry!.twistieWidth).toBeGreaterThanOrEqual(26)
    expect(peekTreeGeometry!.twistieRight).toBeLessThanOrEqual(peekTreeGeometry!.labelLeft + 0.5)
    expect(
      Math.abs(peekTreeGeometry!.twistieCenterY - peekTreeGeometry!.labelCenterY),
    ).toBeLessThanOrEqual(1.5)
    expect(peekTreeGeometry!.matchLeft).toBeGreaterThanOrEqual(peekTreeGeometry!.labelLeft + 7)
    expect(peekTreeGeometry!.badgeRight).toBeLessThanOrEqual(peekTreeGeometry!.treeRight + 0.5)
    expect(peekTreeGeometry!.containerDisplay).toBe('block')
    expect(peekTreeGeometry!.containerTextOverflow).toBe('ellipsis')
    await page.keyboard.press('Escape')

    // 5. F12 on `ScoreConfig` opens read-only external `.d.ts` dependency tab from `node_modules/@demo/sdk`!
    const configPoint = await findTokenCenter('ScoreConfig', 1)
    expect(configPoint).not.toBeNull()
    await page.mouse.click(configPoint!.x, configPoint!.y)
    await page.keyboard.press('F12')
    await expect(page.locator('[data-pact-code-review-status-bar]')).toContainText('@demo/sdk', {
      timeout: 15_000,
    })
    await expect(page.locator('.monaco-editor .view-lines')).toContainText('multiplier')

    // Return to workspace file via Back history button.
    await page.locator('[data-pact-cr-history-back]').click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/utils/math.ts')

    // 6. Single-input Cmd+P: `@` document outline + `#` workspace symbols (zero segmented tablist)!
    await page.locator('[data-pact-cr-quick-open-btn]').click()
    const quickOpenDialog = page.locator('[data-pact-code-review-quick-open]')
    await expect(quickOpenDialog).toBeVisible()
    await expect(quickOpenDialog.getByRole('tablist')).toHaveCount(0)
    const quickInput = page.locator('[data-pact-code-review-quick-open-input]')
    await quickInput.fill('@calculate')
    await expect(quickOpenDialog).toContainText('calculateScore', { timeout: 10_000 })
    await quickInput.fill('#runService')
    await expect(quickOpenDialog).toContainText('runService', { timeout: 10_000 })
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/service.ts', {
      timeout: 10_000,
    })

    // 7. Explorer 3rd tab `Search` (bundled ripgrep): search `multiplier` -> verify highlighted match pill -> click hit -> navigates to `src/utils/math.ts`!
    await page.locator('[data-pact-cr-rail-tab="search"]').click()
    const textSearchInput = page.locator('[data-pact-cr-text-search-input]')
    await expect(textSearchInput).toBeVisible()
    await textSearchInput.fill('multiplier')
    const hitBtn = page.locator('[data-pact-cr-search-hit="src/utils/math.ts:5"]')
    await expect(hitBtn).toBeVisible({ timeout: 10_000 })
    await expect(hitBtn.locator('mark[data-pact-cr-search-highlight]')).toHaveText('multiplier')
    await hitBtn.click()
    await expect(page.locator('[data-pact-cr-active-path]')).toHaveText('src/utils/math.ts', {
      timeout: 10_000,
    })

    // 8. Rich non-code previews inside Code Lens: Markdown (`docs/guide.md`) & Raster Image (`docs/logo.png`)!
    await page.locator('[data-pact-cr-rail-tab="files"]').click()
    const docsNode = page.locator('[data-pact-cr-tree-item="docs"]')
    await expect(docsNode).toBeVisible({ timeout: 10_000 })
    await docsNode.click()
    await page.locator('[data-pact-cr-tree-item="docs/guide.md"]').click()
    await expect(page.locator('[data-pact-cr-markdown-stage]')).toContainText(
      'Architecture Guide',
      {
        timeout: 10_000,
      },
    )
    await page.locator('[data-pact-cr-mode-file]').click()
    await expect(page.locator('.monaco-editor .view-lines')).toContainText('# Architecture Guide', {
      timeout: 10_000,
    })

    await page.locator('[data-pact-cr-tree-item="docs/logo.png"]').click()
    await expect(page.locator('[data-pact-cr-image-stage]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-pact-image-zoom-pill]')).toBeVisible()

    // R09: SVG preview renders inside isolated <img> with zero inline <svg> or DOM clobbering
    await page.locator('[data-pact-cr-tree-item="docs/diagram.svg"]').click()
    const svgStage = page.locator('[data-pact-cr-svg-stage]')
    await expect(svgStage).toBeVisible({ timeout: 10_000 })
    await expect(svgStage.locator('> div:last-child svg')).toHaveCount(0)
    await expect(svgStage.locator('[id="root"]')).toHaveCount(0)
    const svgImg = svgStage.locator('img')
    await expect(svgImg).toBeVisible()
    await expect
      .poll(() => svgImg.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)))
      .toBeGreaterThan(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
