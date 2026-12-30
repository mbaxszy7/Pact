import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { conversationMessages, sessions } from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const resolvedClaudeModel = 'claude-fixture-resolved'

function isolatedGitEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Pact E2E',
    GIT_AUTHOR_EMAIL: 'pact-e2e@example.com',
    GIT_COMMITTER_NAME: 'Pact E2E',
    GIT_COMMITTER_EMAIL: 'pact-e2e@example.com',
    ...extraEnv,
  }
}

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: isolatedGitEnv(extraEnv),
    },
  ).trim()
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function ensureWideWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    const bounds = win.getBounds()
    win.setSize(Math.max(bounds.width, 1440), Math.max(bounds.height, 900))
  })
}

async function captureHiddenGitCheckpoint(
  repoPath: string,
  tempDir: string,
  sessionId: string,
  sequence: number,
): Promise<{ treeOid: string; commitOid: string; headCommitOid: string }> {
  const indexFile = join(tempDir, `checkpoint-index-${sequence}-${randomUUID()}`)
  try {
    const env = { GIT_INDEX_FILE: indexFile }
    git(repoPath, ['read-tree', '--empty'], env)
    git(repoPath, ['add', '-A'], env)
    const treeOid = git(repoPath, ['write-tree'], env)
    const commitOid = git(repoPath, ['commit-tree', treeOid, '-m', `Pact checkpoint ${sequence}`])
    const refName = `refs/pact/checkpoints/${sessionId}/${sequence}`
    git(repoPath, ['update-ref', refName, commitOid])
    const headCommitOid = git(repoPath, ['rev-parse', 'HEAD'])
    return { treeOid, commitOid, headCommitOid }
  } finally {
    await rm(indexFile, { force: true })
  }
}

function hashFileState(repoPath: string, relPath: string, text: string) {
  const bytes = Buffer.byteLength(text, 'utf8')
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex')
  const blobOid = git(repoPath, ['hash-object', '-w', join(repoPath, relPath)])
  return { bytes, sha256, blobOid }
}

async function setThemeAndLocale(
  window: Page,
  theme: 'light' | 'dark',
  locale: 'en' | 'zh-Hans',
): Promise<void> {
  await window.evaluate(
    async ({ nextTheme, nextLocale }) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const current = await bridge.getAppearanceSettings()
      if (!current.ok) throw new Error('Failed to read appearance settings')
      const updated = await bridge.updateAppearanceSettings({
        expectedRevision: current.value.requested.revision,
        theme: nextTheme,
      })
      if (!updated.ok) throw new Error(updated.error.message)
      const localeUpdated = await bridge.updateLocaleSettings({ preference: nextLocale })
      if (!localeUpdated.ok) throw new Error(localeUpdated.error.message)
    },
    { nextTheme: theme, nextLocale: locale },
  )
  if (theme === 'dark') {
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark')
  } else {
    await expect(window.locator('html')).not.toHaveAttribute('data-theme', 'dark')
  }
  await expect(window.locator('html')).toHaveAttribute('lang', locale)
  await window.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  )
}

async function maybeCaptureScreenshot(window: Page, fileName: string): Promise<void> {
  const dir = process.env.PACT_SCREENSHOT_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await window.screenshot({ path: join(dir, fileName) })
}

async function seedMultiStepSession(fixture: RuntimeFixture) {
  const directoryPath = await realpath(
    await fixture.createProjectDirectory('checkpoint-fork-e2e', true),
  )
  git(directoryPath, ['config', 'user.name', 'Pact E2E'])
  git(directoryPath, ['config', 'user.email', 'pact-e2e@example.com'])
  await mkdir(join(directoryPath, 'src'), { recursive: true })

  const authV0 = ['export interface SessionToken {', '  readonly raw: string', '}', ''].join('\n')
  const authV1 = [
    'export interface SessionToken {',
    '  readonly raw: string',
    '}',
    '',
    'export function validateToken(token: SessionToken): boolean {',
    '  return token.raw.startsWith("pact_")',
    '}',
    '',
  ].join('\n')
  const authV2 = [
    'export interface SessionToken {',
    '  readonly raw: string',
    '}',
    '',
    'export function validateToken(token: SessionToken): boolean {',
    '  return token.raw.startsWith("pact_")',
    '}',
    '',
    'export function refreshToken(token: SessionToken): SessionToken {',
    '  return { raw: `${token.raw}_refreshed` }',
    '}',
    '',
  ].join('\n')
  const step1Extra = 'export const stepOneMarker = true\n'
  const step3Extra = 'export const stepThreeMarker = true\n'

  await writeFile(join(directoryPath, 'src', 'auth.ts'), authV0)
  await writeFile(join(directoryPath, 'README.md'), '# Auth Module\n')
  git(directoryPath, ['add', '-A'])
  git(directoryPath, ['commit', '-m', 'initial commit', '--quiet'])

  const rootStat = await stat(directoryPath, { bigint: true })
  const rootDevice = String(rootStat.dev)
  const rootInode = String(rootStat.ino)

  const projectId = randomUUID()
  const sessionId = randomUUID()
  const sessionTitle = 'Checkpoint Origins & Fork E2E'
  const nativeClaudeSessionId = randomUUID()
  const t0 = '2026-12-28T09:10:00.000Z'
  const t1 = '2026-12-28T09:15:00.000Z'
  const t2 = '2026-12-28T09:20:00.000Z'
  const t3 = '2026-12-28T09:25:00.000Z'

  const turn1UserUuid = randomUUID()
  const turn1AsstUuid = randomUUID()
  const turn2UserUuid = randomUUID()
  const turn2AsstUuid = randomUUID()
  const turn3UserUuid = randomUUID()
  const turn3AsstUuid = randomUUID()

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  let turn1AssistantMessageId = ''
  let turn2AssistantMessageId = ''
  let turn3AssistantMessageId = ''

  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'checkpoint-fork-e2e',
      directoryPath,
      kind: 'git',
      createdAt: t0,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: sessionTitle, createdAt: t0 },
      {
        lead: { agentId: 'claude', model: resolvedClaudeModel, effort: 'high' },
        roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-fixture', effort: 'medium' })],
      },
    )
    db.sessionRepository.rename(sessionId, sessionTitle)

    // Baseline checkpoint #1
    const authV0Meta = hashFileState(directoryPath, 'src/auth.ts', authV0)
    const cpBaseGit = await captureHiddenGitCheckpoint(
      directoryPath,
      fixture.directory,
      sessionId,
      1,
    )
    const cpBase = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      sequence: 1,
      kind: 'task_baseline',
      commitOid: cpBaseGit.commitOid,
      treeOid: cpBaseGit.treeOid,
      headCommitOid: cpBaseGit.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: t0,
    })

    // Turn 1 (code edit): adds validateToken in src/auth.ts + creates src/step1.ts
    const started1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Add validateToken helper',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: resolvedClaudeModel,
      effort: 'high',
    })
    db.workspaceChangesRepository.begin({
      runId: started1.run.id,
      sessionId,
      projectId,
      agentId: 'claude',
      root: directoryPath,
      rootDevice,
      rootInode,
      preCheckpointId: cpBase.id,
      preTreeOid: cpBase.treeOid,
    })
    await writeFile(join(directoryPath, 'src', 'auth.ts'), authV1)
    await writeFile(join(directoryPath, 'src', 'step1.ts'), step1Extra)
    const authV1Meta = hashFileState(directoryPath, 'src/auth.ts', authV1)
    const step1Meta = hashFileState(directoryPath, 'src/step1.ts', step1Extra)
    const cp1Git = await captureHiddenGitCheckpoint(directoryPath, fixture.directory, sessionId, 2)
    const cp1 = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      runId: started1.run.id,
      sequence: 2,
      kind: 'turn_settled',
      commitOid: cp1Git.commitOid,
      treeOid: cp1Git.treeOid,
      headCommitOid: cp1Git.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: t1,
    })
    const cs1 = db.workspaceChangesRepository.settle({
      id: started1.run.id,
      postCheckpointId: cp1.id,
      postTreeOid: cp1.treeOid,
      files: [
        {
          path: 'src/auth.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: authV0Meta.sha256, bytes: authV0Meta.bytes, mode: 0o100644 },
          after: { hash: authV1Meta.sha256, bytes: authV1Meta.bytes, mode: 0o100644 },
          beforeBlobOid: authV0Meta.blobOid,
          afterBlobOid: authV1Meta.blobOid,
          additions: 4,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
        {
          path: 'src/step1.ts',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: step1Meta.sha256, bytes: step1Meta.bytes, mode: 0o100644 },
          beforeBlobOid: null,
          afterBlobOid: step1Meta.blobOid,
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
    db.conversationRepository.recordDispatch(started1.run.id, 'accepted', nativeClaudeSessionId)
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: nativeClaudeSessionId,
    })
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: turn1UserUuid,
    })
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: turn1UserUuid,
      outputId: 'turn1-out',
      text: 'Added validateToken in src/auth.ts and src/step1.ts.',
    })
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: turn1UserUuid,
      outcome: 'completed',
    })
    db.conversationRepository.recordWorkspaceChanges(cs1)

    // Turn 2 (pure Q&A, zero file edits -> skipped in Range Menu, disables worktree fork)
    const rev2 =
      db.drizzle
        .select({ id: sessions.id, commentsRevision: sessions.commentsRevision })
        .from(sessions)
        .all()
        .find((row) => row.id === sessionId)?.commentsRevision ?? 0
    const started2 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Explain token format briefly',
      expectedCommentsRevision: rev2,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: resolvedClaudeModel,
      effort: 'high',
    })
    db.conversationRepository.recordDispatch(started2.run.id, 'accepted', nativeClaudeSessionId)
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: turn2UserUuid,
    })
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: turn2UserUuid,
      outputId: 'turn2-out',
      text: 'Tokens use the pact_ prefix and require no file edits for this explanation.',
    })
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: turn2UserUuid,
      outcome: 'completed',
    })

    // Turn 3 (code edit): adds refreshToken in src/auth.ts + creates src/step3.ts
    const rev3 =
      db.drizzle
        .select({ id: sessions.id, commentsRevision: sessions.commentsRevision })
        .from(sessions)
        .all()
        .find((row) => row.id === sessionId)?.commentsRevision ?? 0
    const started3 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Add refreshToken helper',
      expectedCommentsRevision: rev3,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: resolvedClaudeModel,
      effort: 'high',
    })
    db.workspaceChangesRepository.begin({
      runId: started3.run.id,
      sessionId,
      projectId,
      agentId: 'claude',
      root: directoryPath,
      rootDevice,
      rootInode,
      preCheckpointId: cp1.id,
      preTreeOid: cp1.treeOid,
    })
    await writeFile(join(directoryPath, 'src', 'auth.ts'), authV2)
    await writeFile(join(directoryPath, 'src', 'step3.ts'), step3Extra)
    const authV2Meta = hashFileState(directoryPath, 'src/auth.ts', authV2)
    const step3Meta = hashFileState(directoryPath, 'src/step3.ts', step3Extra)
    const cp3Git = await captureHiddenGitCheckpoint(directoryPath, fixture.directory, sessionId, 3)
    const cp3 = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      runId: started3.run.id,
      sequence: 3,
      kind: 'turn_settled',
      commitOid: cp3Git.commitOid,
      treeOid: cp3Git.treeOid,
      headCommitOid: cp3Git.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: t3,
    })
    const cs3 = db.workspaceChangesRepository.settle({
      id: started3.run.id,
      postCheckpointId: cp3.id,
      postTreeOid: cp3.treeOid,
      files: [
        {
          path: 'src/auth.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: authV1Meta.sha256, bytes: authV1Meta.bytes, mode: 0o100644 },
          after: { hash: authV2Meta.sha256, bytes: authV2Meta.bytes, mode: 0o100644 },
          beforeBlobOid: authV1Meta.blobOid,
          afterBlobOid: authV2Meta.blobOid,
          additions: 4,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
        {
          path: 'src/step3.ts',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: step3Meta.sha256, bytes: step3Meta.bytes, mode: 0o100644 },
          beforeBlobOid: null,
          afterBlobOid: step3Meta.blobOid,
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
    db.conversationRepository.recordDispatch(started3.run.id, 'accepted', nativeClaudeSessionId)
    db.conversationRepository.applyEvent(sessionId, started3.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: turn3UserUuid,
    })
    db.conversationRepository.applyEvent(sessionId, started3.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: turn3UserUuid,
      outputId: 'turn3-out',
      text: 'Added refreshToken in src/auth.ts and src/step3.ts.',
    })
    db.conversationRepository.applyEvent(sessionId, started3.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: turn3UserUuid,
      outcome: 'completed',
    })
    db.conversationRepository.recordWorkspaceChanges(cs3)

    const allMsgs = db.drizzle
      .select()
      .from(conversationMessages)
      .all()
      .filter((m) => m.sessionId === sessionId)
    turn1AssistantMessageId =
      allMsgs.find((m) => m.runId === started1.run.id && m.role === 'assistant')?.id ?? ''
    turn2AssistantMessageId =
      allMsgs.find((m) => m.runId === started2.run.id && m.role === 'assistant')?.id ?? ''
    turn3AssistantMessageId =
      allMsgs.find((m) => m.runId === started3.run.id && m.role === 'assistant')?.id ?? ''
  } finally {
    db.close()
  }

  // Seed Claude native JSONL matching all 3 turns so real dual-store cross-CWD Fork works offline.
  const projectKey = directoryPath.replace(/[^a-zA-Z0-9]/gu, '-')
  await mkdir(join(fixture.claudeHome, 'projects', projectKey), { recursive: true })
  await writeFile(
    join(fixture.claudeHome, 'projects', projectKey, `${nativeClaudeSessionId}.jsonl`),
    [
      {
        type: 'user',
        uuid: turn1UserUuid,
        parentUuid: null,
        sessionId: nativeClaudeSessionId,
        timestamp: t1,
        cwd: directoryPath,
        message: { role: 'user', content: 'Add validateToken helper' },
      },
      {
        type: 'assistant',
        uuid: turn1AsstUuid,
        parentUuid: turn1UserUuid,
        sessionId: nativeClaudeSessionId,
        timestamp: t1,
        cwd: directoryPath,
        message: {
          role: 'assistant',
          id: 'e2e-claude-t1',
          model: resolvedClaudeModel,
          content: [{ type: 'text', text: 'Added validateToken in src/auth.ts and src/step1.ts.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: 'user',
        uuid: turn2UserUuid,
        parentUuid: turn1AsstUuid,
        sessionId: nativeClaudeSessionId,
        timestamp: t2,
        cwd: directoryPath,
        message: { role: 'user', content: 'Explain token format briefly' },
      },
      {
        type: 'assistant',
        uuid: turn2AsstUuid,
        parentUuid: turn2UserUuid,
        sessionId: nativeClaudeSessionId,
        timestamp: t2,
        cwd: directoryPath,
        message: {
          role: 'assistant',
          id: 'e2e-claude-t2',
          model: resolvedClaudeModel,
          content: [
            {
              type: 'text',
              text: 'Tokens use the pact_ prefix and require no file edits for this explanation.',
            },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: 'user',
        uuid: turn3UserUuid,
        parentUuid: turn2AsstUuid,
        sessionId: nativeClaudeSessionId,
        timestamp: t3,
        cwd: directoryPath,
        message: { role: 'user', content: 'Add refreshToken helper' },
      },
      {
        type: 'assistant',
        uuid: turn3AsstUuid,
        parentUuid: turn3UserUuid,
        sessionId: nativeClaudeSessionId,
        timestamp: t3,
        cwd: directoryPath,
        message: {
          role: 'assistant',
          id: 'e2e-claude-t3',
          model: resolvedClaudeModel,
          content: [{ type: 'text', text: 'Added refreshToken in src/auth.ts and src/step3.ts.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join(''),
  )

  return {
    projectId,
    sessionId,
    sessionTitle,
    directoryPath,
    authV1,
    authV2,
    step1Extra,
    step3Extra,
    turn1AssistantMessageId,
    turn2AssistantMessageId,
    turn3AssistantMessageId,
  }
}

test('exercises Checkpoint Step Range Diff, Session Line Origins popover + jump, Dual-State Worktree Fork, and bilingual Light/Dark presentation', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture()
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedMultiStepSession(fixture)
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    await ensureWideWindow(app)
    const window = await app.firstWindow()

    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()
    await expect(
      window.getByText('Added validateToken in src/auth.ts and src/step1.ts.'),
    ).toBeVisible()
    await expect(
      window.getByText('Added refreshToken in src/auth.ts and src/step3.ts.'),
    ).toBeVisible()

    // 1. Open Changes panel via Turn 3 "View changes" -> "Whole session" tab and verify M1-A Step Range Menu.
    await window.getByRole('button', { name: 'View changes', exact: true }).last().click()
    const sessionTab = window.getByRole('tab', { name: /^Whole session\b/u })
    await expect(sessionTab).toBeVisible({ timeout: 15_000 })
    await sessionTab.click()
    const rangeButton = window.getByRole('button', { name: 'Filter session changes by step range' })
    await expect(rangeButton).toBeVisible({ timeout: 15_000 })
    await expect(rangeButton).toContainText('All changes')

    // All 3 changed files appear in All changes (1 / 3) and Revert all is visible.
    const panel = window.getByRole('tabpanel', { name: /^Whole session/u })
    await expect(panel.getByRole('button', { name: /auth\.ts 1 \/ 3/u })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Revert all', exact: true })).toBeVisible()

    // Open step range dropdown -> pure Q&A turn ("Explain token format briefly") MUST be skipped!
    await rangeButton.click()
    const rangeMenu = window.getByRole('menu', { name: 'Filter session changes by step range' })
    await expect(
      rangeMenu.getByRole('menuitemradio', { name: /Add refreshToken helper/u }),
    ).toBeVisible()
    await expect(
      rangeMenu.getByRole('menuitemradio', { name: /Add validateToken helper/u }),
    ).toBeVisible()
    await expect(rangeMenu.getByText('Explain token format briefly')).toHaveCount(0)

    // Select Latest step -> file count drops from 3 to 2 (src/step1.ts filtered out) and Revert all hides!
    await rangeMenu.getByRole('menuitemradio', { name: 'Latest step' }).click()
    await expect(rangeButton).toContainText('Latest step')
    await expect(panel.getByRole('button', { name: /auth\.ts 1 \/ 2/u })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Revert all', exact: true })).toHaveCount(0)

    // Reset back to All changes -> 1 / 3 and Revert all return.
    await window.getByRole('button', { name: 'Reset', exact: true }).click()
    await expect(rangeButton).toContainText('All changes')
    await expect(panel.getByRole('button', { name: /auth\.ts 1 \/ 3/u })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Revert all', exact: true })).toBeVisible()

    // 2. M1-B Session Line Origins: expand preview so modified editor >= 28rem (full HH:mm clock gutter),
    // toggle OFF -> ON, verify HH:mm gutter anchors & click popover.
    await window.getByRole('button', { name: 'Expand changes preview' }).click()
    const originsToggle = panel.getByRole('button', { name: 'Toggle session line origins' })
    await expect(originsToggle).toBeVisible()
    await expect(originsToggle).toHaveAttribute('aria-pressed', 'false')
    await originsToggle.click()
    await expect(originsToggle).toHaveAttribute('aria-pressed', 'true')

    // Wait for Monaco modified gutter to display HH:mm clock anchor on block starts.
    const clockLineNumber = window
      .locator('.editor.modified .line-numbers, .modified .line-numbers')
      .filter({ hasText: /^\d{2}:\d{2}\s+\d+$/u })
      .first()
    await expect(clockLineNumber).toBeVisible({ timeout: 15_000 })

    // Hover HH:mm gutter anchor -> move into code outside the popover -> unpinned hover card auto-dismisses cleanly.
    await clockLineNumber.hover()
    const originPopover = window.getByRole('region', { name: 'Line origin details' })
    await expect(originPopover).toBeVisible({ timeout: 5_000 })
    const jumpButton = originPopover.getByRole('button', { name: 'Jump to message', exact: true })
    await expect(jumpButton).toBeVisible()
    // Hovering/clicking gutter line origins MUST NOT trigger Monaco whole-line selection or "+ Add comment" pill,
    // and the popover MUST anchor to the right modified Split Diff pane rather than the far-left original pane.
    const addCommentPill = window.getByRole('button', { name: 'Comment on selected code' })
    await expect(addCommentPill).toHaveCount(0)
    const popoverBox = await originPopover.boundingBox()
    const modifiedPaneBox = await window
      .locator('.editor.modified, .modified')
      .first()
      .boundingBox()
    expect(popoverBox).not.toBeNull()
    expect(modifiedPaneBox).not.toBeNull()
    expect(popoverBox!.x).toBeGreaterThanOrEqual(modifiedPaneBox!.x)

    await window.mouse.move(
      modifiedPaneBox!.x + modifiedPaneBox!.width - 24,
      modifiedPaneBox!.y + 24,
      { steps: 4 },
    )
    await expect(originPopover).toHaveCount(0, { timeout: 3_000 })

    // Click to pin -> capture Group 1 grouped macOS Electron screenshots (en & zh-Hans, Light & Dark).
    await clockLineNumber.click()
    await expect(originPopover).toBeVisible()
    await expect(addCommentPill).toHaveCount(0)
    await setThemeAndLocale(window, 'light', 'en')
    await maybeCaptureScreenshot(window, 'e2e-diff-origins-en-light.png')
    await setThemeAndLocale(window, 'dark', 'en')
    await maybeCaptureScreenshot(window, 'e2e-diff-origins-en-dark.png')
    await setThemeAndLocale(window, 'light', 'zh-Hans')
    await expect(window.getByRole('region', { name: '代码行来源详情' })).toBeVisible()
    await maybeCaptureScreenshot(window, 'e2e-diff-origins-zh-light.png')
    await setThemeAndLocale(window, 'dark', 'zh-Hans')
    await maybeCaptureScreenshot(window, 'e2e-diff-origins-zh-dark.png')
    await setThemeAndLocale(window, 'light', 'en')

    // Escape closes pinned popover cleanly.
    await window.keyboard.press('Escape')
    await expect(originPopover).toHaveCount(0)

    // Hover HH:mm gutter anchor -> move pointer smoothly across gap into popover -> wait past close grace -> click Jump to message.
    await clockLineNumber.hover()
    await expect(originPopover).toBeVisible({ timeout: 5_000 })
    const jumpBox = await jumpButton.boundingBox()
    expect(jumpBox).not.toBeNull()
    await window.mouse.move(jumpBox!.x + jumpBox!.width / 2, jumpBox!.y + jumpBox!.height / 2, {
      steps: 8,
    })
    await window.waitForTimeout(350)
    await expect(originPopover).toBeVisible()
    await expect(jumpButton).toBeVisible()
    await maybeCaptureScreenshot(window, 'e2e-diff-origins-hover-jump.png')
    await jumpButton.click()
    await expect(originPopover).toHaveCount(0)

    // Selecting code text in the modified editor while Line origins is still ON MUST still show "+ Add comment".
    const codeToken = window
      .locator('.editor.modified .view-line span, .modified .view-line span')
      .filter({ hasText: 'validateToken' })
      .last()
    await codeToken.dblclick()
    await expect(addCommentPill).toBeVisible()

    // Close Changes panel so full conversation & Fork dialog are unobstructed.
    await window.getByRole('button', { name: 'Close changes preview' }).click()

    // 3. M2 Dual-State Worktree Fork: pure Q&A reply (2nd assistant reply) disables Isolated worktree with honest reason.
    const forkButtons = window.getByRole('button', { name: 'Fork conversation from this reply' })
    await expect(forkButtons).toHaveCount(3)
    await forkButtons.nth(1).click()
    const qaForkDialog = window.getByRole('dialog')
    await expect(qaForkDialog).toBeVisible()
    await expect(qaForkDialog.getByRole('radio', { name: 'Isolated worktree' })).toBeDisabled()
    await expect(
      qaForkDialog.getByText('This reply has no recorded code changes to restore.'),
    ).toBeVisible()
    await qaForkDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(qaForkDialog).toHaveCount(0)

    // 4. M2 Dual-State Worktree Fork on Turn 1 (1st assistant reply, code-changing) -> capture Group 2 screenshots & execute!
    await forkButtons.nth(0).click()
    const forkDialog = window.getByRole('dialog')
    await expect(forkDialog).toBeVisible()
    const worktreeRadio = forkDialog.getByRole('radio', { name: 'Isolated worktree' })
    await expect(worktreeRadio).toBeEnabled()
    await worktreeRadio.click()
    await expect(worktreeRadio).toBeChecked()

    // Capture Group 2 grouped macOS Electron screenshots (en & zh-Hans, Light & Dark).
    await setThemeAndLocale(window, 'light', 'en')
    await maybeCaptureScreenshot(window, 'e2e-fork-dialog-en-light.png')
    await setThemeAndLocale(window, 'dark', 'en')
    await maybeCaptureScreenshot(window, 'e2e-fork-dialog-en-dark.png')
    await setThemeAndLocale(window, 'light', 'zh-Hans')
    await expect(forkDialog.getByText('独立 Worktree', { exact: true })).toBeVisible()
    await maybeCaptureScreenshot(window, 'e2e-fork-dialog-zh-light.png')
    await setThemeAndLocale(window, 'dark', 'zh-Hans')
    await maybeCaptureScreenshot(window, 'e2e-fork-dialog-zh-dark.png')
    await setThemeAndLocale(window, 'light', 'en')

    // Confirm Dual-State Worktree Fork!
    await forkDialog.getByRole('button', { name: 'Create fork', exact: true }).click()
    await expect(forkDialog).toHaveCount(0, { timeout: 30_000 })

    // Verify forked child session is active in an isolated Git worktree with Turn 1 files restored
    // while Main directory still has Turn 3 files untouched!
    let childWorktreePath = ''
    await expect
      .poll(
        async () => {
          const catalog = await window.evaluate(async (projectId) => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            return bridge.getSessionCatalog(projectId)
          }, seeded.projectId)
          if (!catalog.ok) return false
          const child = catalog.value.sessions.find(
            (s) => s.id !== seeded.sessionId && s.worktree?.status === 'active',
          )
          if (!child?.worktree) return false
          childWorktreePath = child.worktree.canonicalPath
          return true
        },
        { timeout: 30_000, intervals: [250, 500] },
      )
      .toBe(true)

    expect(childWorktreePath).not.toBe(seeded.directoryPath)
    expect(await readFile(join(childWorktreePath, 'src', 'auth.ts'), 'utf8')).toBe(seeded.authV1)
    expect(await readFile(join(childWorktreePath, 'src', 'step1.ts'), 'utf8')).toBe(
      seeded.step1Extra,
    )
    expect(await pathExists(join(childWorktreePath, 'src', 'step3.ts'))).toBe(false)

    // Main directory stays 100% untouched at Turn 3!
    expect(await readFile(join(seeded.directoryPath, 'src', 'auth.ts'), 'utf8')).toBe(seeded.authV2)
    expect(await readFile(join(seeded.directoryPath, 'src', 'step3.ts'), 'utf8')).toBe(
      seeded.step3Extra,
    )
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
