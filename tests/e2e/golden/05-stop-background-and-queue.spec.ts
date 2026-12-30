import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentEventJournal,
  roleDelegations,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const execFileAsync = promisify(execFile)
const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function initGitCommit(directory: string): Promise<void> {
  await writeFile(join(directory, 'README.md'), '# Background handoff fixture\n', 'utf8')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Pact Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@pact.invalid',
    GIT_COMMITTER_NAME: 'Pact Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@pact.invalid',
  }
  await execFileAsync('git', ['add', 'README.md'], { cwd: directory, env: gitEnv })
  await execFileAsync('git', ['commit', '-q', '-m', 'Initial commit'], {
    cwd: directory,
    env: gitEnv,
  })
}

async function submitSessionMessage(page: Page, composer: Locator, text: string): Promise<void> {
  await composer.fill(text)
  await expect.poll(async () => (await composer.textContent())?.trim()).toBe(text)
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled()
  await composer.press('Enter')
}

test('Controlled Stop preserves partial text, draft, and unsaved Comment before exactly one continuation across restart', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'controlled_stop',
  })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  let observer: ReadonlyFixtureDatabase | undefined
  let app: ElectronApplication | undefined
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Controlled Stop',
      directoryPath: await fixture.createProjectDirectory('controlled-stop'),
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Controlled Stop', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    db.close()

    app = await fixture.launch()
    let page = await app.firstWindow()
    observer = ReadonlyFixtureDatabase.open(fixture)
    await page.getByRole('button', { name: 'Controlled Stop', exact: true }).last().click()
    await expect(page.getByRole('heading', { name: 'Controlled Stop', exact: true })).toBeVisible()
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await submitSessionMessage(page, composer, 'STOP_SOURCE controlled request')
    await expect(page.getByText('Controlled partial response remains visible.')).toBeVisible()

    const live = observer.conversationRepository.read(sessionId)
    const original = live.runs[0]!
    const user = live.messages.find((message) => message.role === 'user')!
    const reply = live.messages.find((message) => message.role === 'assistant')!
    expect(original).toMatchObject({ status: 'running', dispatchPhase: 'accepted' })

    // Select text and open an unsaved Comment while typing a continuation draft.
    await page.locator(`[data-pact-message-id="${user.id}"]`).scrollIntoViewIfNeeded()
    await page.evaluate((messageId) => {
      const host = document.querySelector(
        `[data-pact-message-id="${messageId}"] [data-pact-message-content]`,
      )
      const walker = document.createTreeWalker(host!, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode())) {
        if (!(node instanceof Text) || !node.data.includes('STOP_SOURCE')) continue
        host!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
        const start = node.data.indexOf('STOP_SOURCE')
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, start + 'STOP_SOURCE'.length)
        const selection = document.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        node.parentElement!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        return
      }
      throw new Error('Controlled User Message quote unavailable')
    }, user.id)
    await page.getByRole('button', { name: 'Comment on selected text', exact: true }).click()
    const comment = page.getByRole('textbox', { name: 'Comment', exact: true })
    await comment.fill('Keep this unsaved Comment after Stop')
    const draft = 'One explicit continuation'
    await composer.fill(draft)
    await expect.poll(() => composer.textContent()).toBe(draft)

    // Stop active Lead response -> partial reply preserved, draft & unsaved comment intact.
    await page.getByRole('button', { name: 'Stop Lead response', exact: true }).click()
    await expect
      .poll(() => observer!.conversationRepository.read(sessionId).runs[0]?.status)
      .toBe('interrupted')
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled()
    await expect.poll(() => composer.textContent()).toBe(draft)
    await expect(comment).toHaveValue('Keep this unsaved Comment after Stop')

    await comment.press('Enter')
    await expect(page.getByLabel('Attached Comment drafts')).toContainText(
      'Keep this unsaved Comment after Stop',
    )
    const stopped = observer.conversationRepository.read(sessionId)
    const preserved = stopped.messages.find((message) => message.id === reply.id)!
    expect(preserved.state).toBe('incomplete')
    expect((await fixture.readCodexFacts()).methods).toContain('turn/interrupt')
    await expect(
      readFile(join(fixture.directory, 'claude-sdk-state.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' })

    // Explicit continuation resumes the same native thread once.
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()
    await expect
      .poll(() => observer!.conversationRepository.read(sessionId).runs.map((run) => run.status))
      .toEqual(['interrupted', 'completed'])
    const complete = observer.conversationRepository.read(sessionId)
    expect(complete.runs[1]?.nativeSessionId).toBe(original.nativeSessionId)
    expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(2)

    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.locator(`[data-session-menu="${sessionId}"] button[data-nav-primary]`).click()
    const cold = observer.conversationRepository.read(sessionId)
    expect(cold.messages).toEqual(complete.messages)
    expect(cold.comments).toEqual(complete.comments)
  } finally {
    observer?.close()
    if (app) await quitPact(app)
    db.close()
    await fixture.dispose()
  }
})

test('active foreground turn queues a follow-up durably, while active background work keeps sending unlocked alongside independent Stop background', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'controlled_stop',
    claudeConversation: 'background_task',
  })
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const queueSessionId = randomUUID()
  const bgSessionId = randomUUID()
  const createdAt = new Date().toISOString()
  let app: ElectronApplication | undefined
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Queue And Background',
      directoryPath: await fixture.createProjectDirectory('queue-bg'),
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: queueSessionId, projectId, title: 'Foreground Queue Session', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    db.sessionRepository.create(
      { id: bgSessionId, projectId, title: 'Background Task Session', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    db.close()

    app = await fixture.launch()
    const page = await app.firstWindow()

    // Part A: Foreground turn running -> sending enters durable single-slot queue bar, can be removed cleanly.
    await page.getByRole('button', { name: 'Foreground Queue Session', exact: true }).click()
    await expect(
      page.getByRole('heading', { name: 'Foreground Queue Session', exact: true }),
    ).toBeVisible()
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await submitSessionMessage(page, composer, 'Start long foreground turn')
    await expect(page.getByText('Controlled partial response remains visible.')).toBeVisible()

    await composer.fill('Queued follow-up message')
    await composer.press('Enter')
    const queueBar = page.locator('[data-pact-queue-bar="queued"]')
    await expect(queueBar).toBeVisible()
    await expect(queueBar).toContainText('Queued follow-up message')

    // M4 E2E regression: Edit returned queued message -> replace with /btw opens Side Chat with
    // zero deadlock -> returning shows [Restore returned message] + [Dismiss] -> Dismiss clears cleanly.
    await queueBar.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem', { name: 'Edit message', exact: true }).click()
    await expect(queueBar).toHaveCount(0)
    await expect
      .poll(async () => (await composer.textContent())?.trim())
      .toBe('Queued follow-up message')
    await composer.click()
    await page.keyboard.press('Meta+A')
    await page.keyboard.press('Backspace')
    await composer.fill('/btw Quick side check')
    await composer.press('Enter')
    await expect(page.getByText('Quick side check').first()).toBeVisible({ timeout: 15_000 })
    await page.locator(`[data-session-menu="${queueSessionId}"] button[data-nav-primary]`).click()
    const restoreBtn = page.getByRole('button', { name: 'Restore returned message', exact: true })
    const dismissBtn = page.getByRole('button', { name: 'Dismiss', exact: true })
    await expect(restoreBtn).toBeVisible({ timeout: 10_000 })
    await expect(dismissBtn).toBeVisible({ timeout: 10_000 })
    await dismissBtn.click()
    await expect(restoreBtn).toHaveCount(0)
    await expect(dismissBtn).toHaveCount(0)

    // Re-queue and verify Stop active foreground turn pauses follow-up cleanly.
    await composer.fill('Queued follow-up message')
    await composer.press('Enter')
    await expect(queueBar).toBeVisible()
    await expect(queueBar).toContainText('Queued follow-up message')

    // Stop the active foreground turn -> queued follow-up stays paused rather than firing blindly.
    await page.getByRole('button', { name: 'Stop Lead response', exact: true }).click()
    await expect(page.locator('[data-pact-queue-bar="paused"]')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Remove queued message', exact: true }).click()
    await expect(page.locator('[data-pact-queue-bar]')).toHaveCount(0)

    // Part B: Claude persistent session with live background task -> Composer stays unlocked for direct follow-up AND Stop background stops independently.
    await page.getByRole('button', { name: 'Background Task Session', exact: true }).click()
    await expect(
      page.getByRole('heading', { name: 'Background Task Session', exact: true }),
    ).toBeVisible()
    await submitSessionMessage(page, composer, 'Start background audit')
    await expect(page.getByText('Started background audit job.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })

    // Background indicator, Sidebar spinner, SessionHeader Working pill, and independent Stop background appear while Composer remains enabled.
    await expect(page.getByText('Working in background', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    const bgSessionRow = page.locator(`[data-session-menu="${bgSessionId}"]`)
    await page.mouse.move(700, 300)
    await expect(bgSessionRow.locator('.animate-spin').first()).toBeVisible({ timeout: 10_000 })
    await expect(
      page.locator('header, [data-session-header]').getByText('Working').first(),
    ).toBeVisible({
      timeout: 10_000,
    })
    const stopBgBtn = page.getByRole('button', { name: 'Stop background', exact: true })
    await expect(stopBgBtn).toBeVisible()
    await expect(composer).toBeEnabled()

    // User can send a follow-up message directly while background work is still running.
    await composer.fill('Follow-up while background runs')
    await composer.press('Enter')
    await expect(
      page.getByText('Follow-up answered while background active (#2).', { exact: true }),
    ).toBeVisible({ timeout: 30_000 })

    // Independent Stop background stops the background task cleanly without locking input.
    await expect(stopBgBtn).toBeVisible()
    await stopBgBtn.click()
    await expect(stopBgBtn).toHaveCount(0, { timeout: 20_000 })
    await expect(page.locator('header, [data-session-header]').getByText('Working')).toHaveCount(
      0,
      {
        timeout: 10_000,
      },
    )
    await expect(bgSessionRow.locator('.animate-spin')).toHaveCount(0, { timeout: 10_000 })
    await expect(page.getByRole('region', { name: 'Background work', exact: true })).toHaveCount(
      0,
      {
        timeout: 20_000,
      },
    )
    await expect(composer).toBeEnabled()
    await expect
      .poll(async () => (await fixture.readClaudeFacts()).stoppedTasks ?? [], { timeout: 15_000 })
      .toContain('bg-work-1')
  } finally {
    if (app) await quitPact(app)
    db.close()
    await fixture.dispose()
  }
})

test('Full access Claude Lead stays continuously writable across multi-turn live-background handoffs on Git with zero approval/Ask state leak', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'background_task',
  })
  const gitDir = await fixture.createProjectDirectory('full-access-bg-handoff', true)
  await initGitCommit(gitDir)
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  let observer: ReadonlyFixtureDatabase | undefined
  let app: ElectronApplication | undefined
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Full Access Background Handoff',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Full Access Handoff Session', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    db.sessionRepository.savePermission({
      sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: db.sessionRepository.find(sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    db.close()

    app = await fixture.launch()
    const page = await app.firstWindow()
    observer = ReadonlyFixtureDatabase.open(fixture)

    await page.getByRole('button', { name: 'Full Access Handoff Session', exact: true }).click()
    await expect(
      page.getByRole('heading', { name: 'Full Access Handoff Session', exact: true }),
    ).toBeVisible()
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })

    // Turn 1: starts live background job in Full access + write mode.
    await submitSessionMessage(page, composer, 'Trigger CI monitor background job')
    await expect(page.getByText('Started background audit job.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.getByText('Working in background', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    const stopBgBtn = page.getByRole('button', { name: 'Stop background', exact: true })
    await expect(stopBgBtn).toBeVisible()

    // Turn 2: direct writable handoff while background job stays alive.
    await composer.fill('Second turn writable handoff')
    await composer.press('Enter')
    await expect(
      page.getByText('Follow-up answered while background active (#2).', { exact: true }),
    ).toBeVisible({ timeout: 30_000 })
    await expect(stopBgBtn).toBeVisible()

    // Turn 3: second consecutive writable handoff on the same binding with zero approval prompts or Ask/pending_next leak.
    await composer.fill('Third turn writable handoff')
    await composer.press('Enter')
    await expect(
      page.getByText('Follow-up answered while background active (#3).', { exact: true }),
    ).toBeVisible({ timeout: 30_000 })
    await expect(stopBgBtn).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Allow this tool call', exact: true }),
    ).toHaveCount(0)
    await expect(page.getByText(/Applies next turn|下一轮生效/u)).toHaveCount(0)

    // Verify all 3 runs stayed writable + Full access on one continuous Claude nativeSessionId.
    await expect
      .poll(() => observer!.conversationRepository.read(sessionId).runs.map((run) => run.status), {
        timeout: 15_000,
      })
      .toEqual(['completed', 'completed', 'completed'])
    const runs = observer.conversationRepository.read(sessionId).runs
    expect(runs.map((run) => run.turnWriteAccess)).toEqual(['write', 'write', 'write'])
    expect(runs.map((run) => run.permissionMode)).toEqual(['full', 'full', 'full'])
    expect(new Set(runs.map((run) => run.nativeSessionId)).size).toBe(1)
    expect(runs[0]?.nativeEffectsReason).toBe('background_handed_off')
    expect(runs[1]?.nativeEffectsReason).toBe('background_handed_off')
    expect(runs[2]?.nativeEffectsState).toBe('pending')

    // Independent Stop background stops bg-work-1 cleanly and leaves composer unlocked.
    await stopBgBtn.click()
    await expect(stopBgBtn).toHaveCount(0, { timeout: 20_000 })
    await expect(composer).toBeEnabled()
    await expect
      .poll(async () => (await fixture.readClaudeFacts()).stoppedTasks ?? [], { timeout: 15_000 })
      .toContain('bg-work-1')
  } finally {
    observer?.close()
    if (app) await quitPact(app)
    db.close()
    await fixture.dispose()
  }
})

test('handed-off Claude live background auto-synthesizes completed read-only fan-out immediately and restores write access on subsequent user turn', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'scheduling',
    codexAppServer: 'scheduling',
  })
  const gitDir = await fixture.createProjectDirectory('handed-off-fanout-synthesis', true)
  await initGitCommit(gitDir)
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  let observer: ReadonlyFixtureDatabase | undefined
  let app: ElectronApplication | undefined
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Handed Off Fanout Synthesis',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Handed Off Fanout Session', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('codex'),
          {
            id: randomUUID(),
            slug: 'alpha',
            isBuiltin: false,
            displayName: 'Alpha Triage',
            specialty: 'Read-only triage',
            capability: 'read_only',
            writeScope: null,
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
          },
          {
            id: randomUUID(),
            slug: 'beta',
            isBuiltin: false,
            displayName: 'Beta Triage',
            specialty: 'Read-only triage',
            capability: 'read_only',
            writeScope: null,
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 2,
          },
        ],
      },
    )
    db.sessionRepository.savePermission({
      sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: db.sessionRepository.find(sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    db.close()

    app = await fixture.launch()
    const page = await app.firstWindow()
    observer = ReadonlyFixtureDatabase.open(fixture)

    await page.getByRole('button', { name: 'Handed Off Fanout Session', exact: true }).click()
    await expect(
      page.getByRole('heading', { name: 'Handed Off Fanout Session', exact: true }),
    ).toBeVisible()
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })

    // Turn 1 (R2): dispatches 2 held read-only specialists (alpha, beta) AND starts a live Claude background job (task-alpha).
    await submitSessionMessage(page, composer, '[pact-test:fan-bg:alpha,beta]')
    await expect(page.getByText('Dispatched alpha,beta', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.getByText('Working in background', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    await expect
      .poll(
        () =>
          observer!.drizzle
            .select({ sessionId: roleDelegations.sessionId, status: roleDelegations.status })
            .from(roleDelegations)
            .all()
            .filter((row) => row.sessionId === sessionId && row.status === 'running').length,
        { timeout: 20_000 },
      )
      .toBe(2)

    // Turn 2 (R3): user sends an intervening question while alpha, beta, and task-alpha are all running.
    await submitSessionMessage(page, composer, 'Intervening question [pact-test:reply:r3-ok]')
    await expect(page.getByText('Foreground reply r3-ok', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.getByText('Working in background', { exact: true })).toBeVisible()

    // Release both read-only specialists while bg-alpha stays held -> Lead must auto-synthesize immediately WITHOUT any user R4!
    await Promise.all([
      writeFile(join(fixture.directory, 'release-alpha'), 'ready'),
      writeFile(join(fixture.directory, 'release-beta'), 'ready'),
    ])
    await expect(
      page.getByText('Joined reports: alpha completed, beta completed', { exact: true }),
    ).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Working in background', { exact: true })).toBeVisible()

    await expect
      .poll(() => {
        const runs = observer!.conversationRepository
          .read(sessionId)
          .runs.filter((run) => (run.roleId ?? 'lead') === 'lead')
        return runs.map((run) => ({
          purpose: run.runPurpose ?? 'ordinary',
          write: run.turnWriteAccess,
          status: run.status,
          effects: run.nativeEffectsState,
          reason: run.nativeEffectsReason ?? null,
        }))
      })
      .toEqual([
        {
          purpose: 'ordinary',
          write: 'write',
          status: 'completed',
          effects: 'settled',
          reason: 'background_handed_off',
        },
        {
          purpose: 'ordinary',
          write: 'write',
          status: 'completed',
          effects: 'settled',
          reason: 'background_handed_off',
        },
        {
          purpose: 'delegation_synthesis',
          write: 'read_only',
          status: 'completed',
          effects: 'pending',
          reason: 'background_inherited',
        },
      ])

    const leadRunsAfterS1 = observer.conversationRepository
      .read(sessionId)
      .runs.filter((run) => (run.roleId ?? 'lead') === 'lead')
    const s1 = leadRunsAfterS1[2]!
    const s1ResumePayload = observer.drizzle
      .select({
        runId: agentEventJournal.runId,
        eventType: agentEventJournal.eventType,
        payload: agentEventJournal.payload,
      })
      .from(agentEventJournal)
      .all()
      .find((row) => row.runId === s1.id && row.eventType === 'delegation.lead_resumed')
    expect(s1ResumePayload).toBeDefined()
    expect(JSON.parse(s1ResumePayload!.payload)).toMatchObject({
      intentChanged: true,
      strictFrozenResume: false,
    })

    // Turn 3 (R4): subsequent user message while background is still live seamlessly recovers full write mode!
    await submitSessionMessage(page, composer, 'Apply fix [pact-test:modify-hold:after]')
    await writeFile(join(fixture.directory, 'release-after'), 'ready')
    await expect(page.getByText('Held edit settled after', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect
      .poll(() => readFile(join(gitDir, 'edit-after.txt'), 'utf8').catch(() => ''), {
        timeout: 15_000,
      })
      .toBe('from-after\n')

    const leadRunsAfterR4 = observer.conversationRepository
      .read(sessionId)
      .runs.filter((run) => (run.roleId ?? 'lead') === 'lead')
    expect(leadRunsAfterR4[3]?.runPurpose ?? 'ordinary').toBe('ordinary')
    expect(leadRunsAfterR4[3]).toMatchObject({
      turnWriteAccess: 'write',
      status: 'completed',
      nativeEffectsState: 'pending',
    })

    // Independent Stop background clears task-alpha cleanly.
    const stopBgBtn = page.getByRole('button', { name: 'Stop background', exact: true })
    await expect(stopBgBtn).toBeVisible()
    await stopBgBtn.click()
    await expect(stopBgBtn).toHaveCount(0, { timeout: 20_000 })
    await expect(composer).toBeEnabled()
  } finally {
    observer?.close()
    if (app) await quitPact(app)
    db.close()
    await fixture.dispose()
  }
})
