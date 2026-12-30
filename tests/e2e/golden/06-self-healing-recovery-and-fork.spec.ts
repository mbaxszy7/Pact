import { expect, type ElectronApplication } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { agentRuns, conversationMessages } from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const createdAt = '2026-10-04T00:00:00.000Z'
const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function seedNativeForkSource(fixture: RuntimeFixture, resolvedModel: string) {
  const directory = await fixture.createProjectDirectory('native-fork-project', false)
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sourceId = randomUUID()
  const nativeClaude = randomUUID()
  const claudeTurn = randomUUID()
  const claudeAnswer = randomUUID()
  const codexTurn = randomUUID()
  const messageIds = Array.from({ length: 4 }, () => randomUUID())
  const runIds = [randomUUID(), randomUUID()]
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Native fork project',
      directoryPath: directory,
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sourceId, projectId, title: 'Native fork source', createdAt },
      {
        lead: { agentId: 'claude', model: 'opus', effort: 'high' },
        roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-fixture', effort: 'medium' })],
      },
    )
    for (const [index, agentId] of (['claude', 'codex'] as const).entries()) {
      db.drizzle
        .insert(agentRuns)
        .values({
          id: runIds[index]!,
          sessionId: sourceId,
          userMessageId: messageIds[index * 2]!,
          agentId,
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: agentId === 'claude' ? 'opus' : 'gpt-fixture',
          effort: agentId === 'claude' ? 'high' : 'medium',
          nativeSessionId: agentId === 'claude' ? nativeClaude : 'native-source-codex',
          nativeTurnId: agentId === 'claude' ? claudeTurn : codexTurn,
          nativeOutcome: 'completed',
          nativeEffectsState: 'settled',
          dispatchPhase: 'ended',
          createdAt,
          updatedAt: createdAt,
        })
        .run()
    }
    for (const [index, id] of messageIds.entries()) {
      db.drizzle
        .insert(conversationMessages)
        .values({
          id,
          sessionId: sourceId,
          runId: runIds[Math.floor(index / 2)]!,
          role: index % 2 ? 'assistant' : 'user',
          agentId: index % 2 ? (index === 1 ? 'claude' : 'codex') : null,
          content:
            index % 2 ? `Frozen ${index === 1 ? 'Claude' : 'Codex'} answer` : 'Original user task',
          state: 'complete',
          sequence: index,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
    }
  } finally {
    db.close()
  }
  const projectKey = (await realpath(directory)).replace(/[^a-zA-Z0-9]/gu, '-')
  await mkdir(join(fixture.claudeHome, 'projects', projectKey), { recursive: true })
  await writeFile(
    join(fixture.claudeHome, 'projects', projectKey, `${nativeClaude}.jsonl`),
    [
      {
        type: 'user',
        uuid: claudeTurn,
        parentUuid: null,
        sessionId: nativeClaude,
        timestamp: createdAt,
        cwd: directory,
        message: { role: 'user', content: 'Original user task' },
      },
      {
        type: 'assistant',
        uuid: claudeAnswer,
        parentUuid: claudeTurn,
        sessionId: nativeClaude,
        timestamp: createdAt,
        cwd: directory,
        message: {
          role: 'assistant',
          id: 'frozen-claude-answer',
          model: resolvedModel,
          content: [{ type: 'text', text: 'Frozen Claude answer' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join(''),
  )
  const path = join(fixture.codexHome, 'sessions', 'source.jsonl')
  await writeFile(
    path,
    [
      { type: 'session_meta', payload: { id: 'native-source-codex', history_mode: 'legacy' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: codexTurn } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Original user task' }],
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Frozen Codex answer' }],
        },
        metadata: { client_authored: false },
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: codexTurn } },
    ]
      .map((record) => `${JSON.stringify({ timestamp: createdAt, ...record })}\n`)
      .join(''),
  )
  await writeFile(
    join(dirname(fixture.databaseFile), 'codex-app-server-state.json'),
    JSON.stringify({
      methods: [],
      modelStarts: [],
      threadStarts: 0,
      threads: {
        'native-source-codex': {
          path,
          status: 'idle',
          model: 'gpt-fixture',
          reasoningEffort: 'medium',
          turns: [{ id: codexTurn, status: 'completed', error: null }],
          items: [],
        },
      },
    }),
  )
  return { sourceId, messageId: messageIds[3]! }
}

test('self-healing recovery keeps Composer unlocked with zero legacy Rebuild buttons and carries over missing native history with a divider on next Send', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'complete',
  })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('self-healing-carryover', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const now = new Date().toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Self Healing Project',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Carryover Session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
        null,
        undefined,
        undefined,
        { titleSource: 'user' },
      )
      const started = db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Establish initial context before loss.',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'lost-native-thread',
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'lost-turn-1',
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: 'lost-turn-1',
        outputId: 'lost-out-1',
        text: 'Prior context reply.',
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'lost-turn-1',
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(started.run.id, 'settled')

      // Mark native context as provably missing (generation 1 -> 2) as happens when native thread disappears.
      db.conversationRepository.invalidateMissingNativeContext({
        sessionId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        expectedGeneration: 1,
        expectedNativeSessionId: 'lost-native-thread',
        reason: 'Native thread file no longer exists locally.',
      })
    } finally {
      db.close()
    }

    app = await fixture.launch()
    let page = await app.firstWindow()
    await page.getByRole('button', { name: 'Carryover Session', exact: true }).click()

    // Composer stays completely unlocked; zero legacy Check session, Rebuild, or pre-send carryover warning exists.
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await expect(composer).toBeEnabled()
    await expect(
      page.getByText(/Previous conversation history is no longer available locally/u),
    ).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Check session', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Rebuild/u })).toHaveCount(0)

    // Sending the next message transparently starts a fresh native thread with carryover + hairline divider.
    await composer.fill('Continue seamlessly after native history loss')
    await composer.press('Enter')

    await expect(page.locator('[data-pact-carryover-divider]')).toBeVisible({ timeout: 30_000 })
    await expect(
      page.getByText('Continued in a fresh context', {
        exact: true,
      }),
    ).toBeVisible()
    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(
      page.getByText(/Previous conversation history is no longer available locally/u),
    ).toHaveCount(0)

    // Divider persists cleanly across cold restart.
    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.getByRole('button', { name: 'Carryover Session', exact: true }).click()
    await expect(page.locator('[data-pact-carryover-divider]')).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('full Fork UI creates an isolated branch without a model turn, keeps source draft, and recovers failed initialization once across restart', async () => {
  test.setTimeout(150_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'fork_complete',
    claudeResolvedModel: 'custom-fixture-one[1m]',
    codexAppServer: 'fork_complete',
  })
  let app: ElectronApplication | undefined
  try {
    const seeded = await seedNativeForkSource(fixture, 'custom-fixture-one[1m]')
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Native fork source', exact: true }).click()

    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Keep the source draft intact')
    const answer = page.locator(`[data-pact-message-id="${seeded.messageId}"]`)
    await answer.hover()
    await answer.getByRole('button', { name: 'Fork conversation from this reply' }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('custom-fixture-one[1m] — opus')
    await expect(dialog.getByRole('button', { name: 'Create fork', exact: true })).toBeEnabled()
    await dialog.getByRole('button', { name: 'Create fork', exact: true }).click()
    await expect(dialog).toHaveCount(0, { timeout: 25_000 })

    // Fork child is ready immediately without running a model turn; source draft remains untouched.
    await expect(composer).toBeEnabled()
    await expect.poll(() => composer.textContent()).toBe('')
    await expect(page.getByText('Frozen Claude answer', { exact: true })).toBeVisible()
    await expect(page.getByText('Frozen Codex answer', { exact: true })).toBeVisible()
    expect((await fixture.readClaudeFacts()).count).toBe(0)
    expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(0)

    const snapshot = await page.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const catalog = await bridge.getProjectCatalog()
      if (!catalog.ok) throw new Error('Catalog unavailable')
      const sessions = await bridge.getSessionCatalog(catalog.value.projects[0]!.id)
      if (!sessions.ok) throw new Error('Session catalog unavailable')
      const child = sessions.value.sessions.find((session) => session.title.endsWith('(fork)'))
      if (!child) throw new Error('Fork child missing')
      const history = await bridge.getConversation({ scope: 'messages', sessionId: child.id })
      if (!history.ok || history.value.scope !== 'messages') throw new Error('Fork read failed')
      return {
        ready: history.value.header.forkOperation?.ready,
        messages: history.value.messages.length,
      }
    })
    expect(snapshot).toEqual({ ready: true, messages: 4 })

    // Source session keeps its draft; continuing only on the fork branch never leaks into source.
    await page.getByRole('button', { name: 'Native fork source', exact: true }).click()
    await expect.poll(() => composer.textContent()).toBe('Keep the source draft intact')
    await page.getByRole('button', { name: 'Native fork source (fork)', exact: true }).click()
    await composer.fill('Continue only this forked branch')
    await composer.press('Enter')
    await expect(page.getByText('Claude fixture response.', { exact: true })).toBeVisible()
    expect((await fixture.readClaudeFacts()).count).toBe(1)

    await page.getByRole('button', { name: 'Native fork source', exact: true }).click()
    await expect(page.getByText('Claude fixture response.', { exact: true })).toHaveCount(0)
    await expect.poll(() => composer.textContent()).toBe('Keep the source draft intact')

    // Removing the local Claude JSONL file causes a new Fork attempt to reject missing native history cleanly.
    const projectKey = (await realpath(join(fixture.directory, 'native-fork-project'))).replace(
      /[^a-zA-Z0-9]/gu,
      '-',
    )
    await rm(join(fixture.claudeHome, 'projects', projectKey), { recursive: true, force: true })
    await answer.hover()
    await answer.getByRole('button', { name: 'Fork conversation from this reply' }).click()
    await expect(page.getByRole('dialog')).toContainText(/claude.*(?:\.jsonl|history|source)/iu)
    await expect(page.getByRole('button', { name: 'Create fork', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('failed Fork initialization recovers the same candidate once across cold restart', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'fork_settings_once',
    codexAppServer: 'fork_complete',
  })
  let app: ElectronApplication | undefined
  try {
    const seeded = await seedNativeForkSource(fixture, 'custom-fixture-one[1m]')
    app = await fixture.launch()
    let page = await app.firstWindow()
    await page.getByRole('button', { name: 'Native fork source', exact: true }).click()
    const answer = page.locator(`[data-pact-message-id="${seeded.messageId}"]`)
    await answer.hover()
    await answer.getByRole('button', { name: 'Fork conversation from this reply' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Create fork', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 25_000 })

    const child = page.getByRole('button', { name: 'Native fork source (fork)', exact: true })
    await expect(child.locator('output[aria-label$="encountered an error"]')).toHaveCount(1)
    await child.click()
    const recovery = page.getByRole('region', { name: 'Native fork confirmation' })
    await expect(recovery).toContainText('Claude did not confirm')
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeDisabled()

    const before = await fixture.readClaudeFacts()
    const candidate = before.resumes?.at(-1)
    expect(candidate).toBeTruthy()
    await recovery.getByRole('button', { name: 'Check status', exact: true }).click()
    await expect(
      recovery.getByRole('button', { name: 'Complete setup', exact: true }),
    ).toBeEnabled()

    // Cold restart preserves the exact candidate and finishes setup cleanly once.
    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.getByRole('button', { name: 'Native fork source (fork)', exact: true }).click()
    const restored = page.getByRole('region', { name: 'Native fork confirmation' })
    await expect(restored).toHaveCount(1)
    await restored.getByRole('button', { name: 'Complete setup', exact: true }).click()
    await expect(restored).toHaveCount(0, { timeout: 25_000 })
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeEnabled()

    const facts = await fixture.readClaudeFacts()
    expect(facts.resumes?.filter((id) => id === candidate)).toHaveLength(2)
    expect(facts.count).toBe(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('State X (foreground-ended unknown) unlocks Worktree, Message Fork, and Lead CLI in en and zh-Hans while preserving unknown audit fact', async () => {
  test.setTimeout(150_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'fork_complete',
    claudeResolvedModel: 'custom-fixture-one[1m]',
    codexAppServer: 'fork_complete',
  })
  let app: ElectronApplication | undefined
  try {
    const directory = await realpath(
      await fixture.createProjectDirectory('state-x-unlocked-repo', true),
    )
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Pact E2E',
      GIT_AUTHOR_EMAIL: 'pact-e2e@example.com',
      GIT_COMMITTER_NAME: 'Pact E2E',
      GIT_COMMITTER_EMAIL: 'pact-e2e@example.com',
    }
    const runGit = (args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
        {
          cwd: directory,
          env: gitEnv,
          encoding: 'utf8',
        },
      )
    runGit(['checkout', '-B', 'dev'])
    await writeFile(join(directory, 'README.md'), '# State X Repo\n')
    runGit(['add', '-A'])
    runGit(['commit', '-m', 'init', '--quiet'])

    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const runId = randomUUID()
    const userMsgId = randomUUID()
    const assistantMsgId = randomUUID()
    const nativeClaude = randomUUID()
    const claudeTurn = randomUUID()
    const claudeAnswer = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'State X Repo',
        directoryPath: directory,
        kind: 'git',
        createdAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'State X Idle Session', createdAt },
        {
          lead: { agentId: 'claude', model: 'opus', effort: 'high' },
          roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-fixture', effort: 'medium' })],
        },
        null,
        undefined,
        undefined,
        { titleSource: 'user' },
      )
      db.drizzle
        .insert(agentRuns)
        .values({
          id: runId,
          sessionId,
          userMessageId: userMsgId,
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          rolePersistence: 'persistent',
          turnWriteAccess: 'write',
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: 'opus',
          effort: 'high',
          nativeSessionId: nativeClaude,
          nativeTurnId: claudeTurn,
          nativeOutcome: 'completed',
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'native_observation_lost',
          dispatchPhase: 'ended',
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      db.drizzle
        .insert(conversationMessages)
        .values([
          {
            id: userMsgId,
            sessionId,
            runId,
            role: 'user',
            agentId: null,
            content: 'Summarize the worktree architecture.',
            state: 'complete',
            sequence: 0,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: assistantMsgId,
            sessionId,
            runId,
            role: 'assistant',
            agentId: 'claude',
            replyToMessageId: userMsgId,
            content: 'Completed architecture summary with historical unknown effects.',
            state: 'complete',
            sequence: 1,
            createdAt,
            updatedAt: createdAt,
          },
        ])
        .run()
    } finally {
      db.close()
    }

    const projectKey = directory.replace(/[^a-zA-Z0-9]/gu, '-')
    await mkdir(join(fixture.claudeHome, 'projects', projectKey), { recursive: true })
    await writeFile(
      join(fixture.claudeHome, 'projects', projectKey, `${nativeClaude}.jsonl`),
      [
        {
          type: 'user',
          uuid: claudeTurn,
          parentUuid: null,
          sessionId: nativeClaude,
          timestamp: createdAt,
          cwd: directory,
          message: { role: 'user', content: 'Summarize the worktree architecture.' },
        },
        {
          type: 'assistant',
          uuid: claudeAnswer,
          parentUuid: claudeTurn,
          sessionId: nativeClaude,
          timestamp: createdAt,
          cwd: directory,
          message: {
            role: 'assistant',
            id: 'state-x-claude-answer',
            model: 'custom-fixture-one[1m]',
            content: [
              {
                type: 'text',
                text: 'Completed architecture summary with historical unknown effects.',
              },
            ],
            stop_reason: 'end_turn',
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        },
      ]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(''),
    )

    const visualDir = process.env.PACT_CAPTURE_VISUAL_DIR
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (!win) return
      const bounds = win.getBounds()
      win.setSize(Math.max(bounds.width, 1360), Math.max(bounds.height, 860))
    })
    const page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    // 1. English (en): zero buttonless unknown warning, unlocked Worktree, Fork, and Lead CLI
    const sessionButton = page.getByRole('button', { name: 'State X Idle Session', exact: true })
    await expect(sessionButton.locator('output')).toHaveCount(0)
    await sessionButton.click()
    await expect(
      page.getByText('Completed architecture summary with historical unknown effects.'),
    ).toBeVisible()
    await expect(page.getByText('Background task status unknown')).toHaveCount(0)

    const folderTrigger = page
      .locator('.pact-project-context button[popovertarget^="project-folder-"]')
      .first()
    await expect(folderTrigger).toBeVisible()
    await folderTrigger.click()
    const createWorktreeEn = page.getByRole('button', { name: /Create & switch worktree/u })
    await expect(createWorktreeEn).toBeVisible()
    await expect(createWorktreeEn).toBeEnabled()
    if (visualDir) {
      await page.screenshot({ path: join(visualDir, 'state-x-en-main.png') })
    }
    await folderTrigger.click()

    const answer = page.locator(`[data-pact-message-id="${assistantMsgId}"]`)
    await answer.hover()
    await expect(
      answer.getByRole('button', { name: 'Fork conversation from this reply' }),
    ).toBeEnabled()

    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    const leadCliEn = page.getByRole('combobox', { name: 'Lead Agent CLI' })
    await expect(leadCliEn).toBeVisible()
    await expect(leadCliEn).toBeEnabled()
    if (visualDir) {
      await page.screenshot({ path: join(visualDir, 'state-x-en-settings.png') })
    }
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    // 2. Switch live to Simplified Chinese (zh-Hans) and verify identical unlocked UX + localized copy
    await page.getByRole('button', { name: /^(?:Open settings|Settings\b)/u }).click()
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-Hans')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await page.getByRole('button', { name: '返回应用', exact: true }).click()
    await page.getByRole('button', { name: 'State X Idle Session', exact: true }).click()
    await expect(page.getByText('后台任务状态未确认')).toHaveCount(0)

    await folderTrigger.click()
    const createWorktreeZh = page.getByRole('button', { name: /创建并切换 Worktree/u })
    await expect(createWorktreeZh).toBeVisible()
    await expect(createWorktreeZh).toBeEnabled()
    if (visualDir) {
      await page.screenshot({ path: join(visualDir, 'state-x-zh-main.png') })
    }
    await folderTrigger.click()

    await page.getByRole('button', { name: '会话设置', exact: true }).click()
    const leadCliZh = page.getByRole('combobox', { name: '主 Agent CLI' })
    await expect(leadCliZh).toBeVisible()
    await expect(leadCliZh).toBeEnabled()
    if (visualDir) {
      await page.screenshot({ path: join(visualDir, 'state-x-zh-settings.png') })
    }
    await page.getByRole('button', { name: '关闭会话设置', exact: true }).click()

    // 3. Execute real Message Fork end-to-end on the State X session and confirm historical unknown audit fact is preserved
    await answer.hover()
    const forkButtonZh = answer.getByRole('button', { name: '从此回复分叉新会话' })
    await expect(forkButtonZh).toBeEnabled()
    await forkButtonZh.click()
    const forkDialog = page.getByRole('dialog')
    await expect(forkDialog).toBeVisible()
    await forkDialog.getByRole('button', { name: '创建分叉', exact: true }).click()
    await expect(forkDialog).toHaveCount(0, { timeout: 25_000 })
    await expect(
      page.getByText('Completed architecture summary with historical unknown effects.'),
    ).toBeVisible()

    const ro = ReadonlyFixtureDatabase.open(fixture)
    try {
      const sourceRun = ro.drizzle
        .select()
        .from(agentRuns)
        .all()
        .find((row) => row.id === runId)
      expect(sourceRun?.nativeEffectsState).toBe('unknown')
    } finally {
      ro.close()
    }
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

// Keep crypto createHash helper reference clean if extended later.
void createHash
