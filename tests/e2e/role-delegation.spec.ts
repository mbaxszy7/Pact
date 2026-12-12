import { expect, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  COLLABORATION_PROTOCOL,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
} from '../../packages/contracts/src/index.js'
import { PactDatabase } from '../../packages/persistence/src/index.js'
import { quitPact } from './native-quit.js'
import { ReadonlyFixtureDatabase } from './readonly-fixture-database.js'
import { createRuntimeFixture, test } from './runtime-fixture.js'

const execFileAsync = promisify(execFile)

async function initGitCommit(directory: string): Promise<void> {
  await writeFile(join(directory, 'README.md'), '# Delegation fixture\n', 'utf8')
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

async function sendPrompt(page: Page, content: string): Promise<void> {
  const composer = page.getByRole('combobox', { name: 'Message', exact: true })
  await expect(composer).toBeVisible({ timeout: 30_000 })
  await expect(composer).toBeEnabled({ timeout: 30_000 })
  await composer.fill(content)
  await composer.press('Enter')
}

test('@deterministic Lead delegates read-only consultations through auto-dispatch, Proposal Bar cold restart, Skip, Auto-approve in session, and 10/10 limit override', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const directory = await fixture.createProjectDirectory('delegation-readonly', true)
  await initGitCommit(directory)

  const db = await PactDatabase.open({
    filePath: fixture.databaseFile,
    migrationsFolder: resolve(import.meta.dirname, '../../packages/persistence/drizzle'),
  })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Delegation ReadOnly',
      directoryPath: directory,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Read-only Delegation', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
  } finally {
    db.close()
  }

  let app = await fixture.launch()
  try {
    let page = await app.firstWindow()
    await page.getByRole('button', { name: 'Read-only Delegation', exact: true }).click()

    // 1. Consultations #1..#3 auto-dispatch silently; #4 pauses with `read_only_ask`.
    await sendPrompt(page, '[delegate:advisor|chain:4|Check architecture invariants]')
    const askBar = page.locator('[data-pact-delegation-bar="read_only_ask"]')
    await expect(askBar).toBeVisible({ timeout: 45_000 })
    await expect(askBar).toContainText('Lead wants to consult @advisor')
    await expect(askBar.getByRole('button', { name: 'Ask once', exact: true })).toBeVisible()
    await expect(
      askBar.getByRole('button', { name: 'Auto-approve in session', exact: true }),
    ).toBeVisible()
    expect((await fixture.readClaudeFacts()).count).toBe(3)

    // 2. Clicking Skip declines #4 without starting Claude and resumes Lead directly.
    await askBar.getByRole('button', { name: 'Skip', exact: true }).click()
    await expect(askBar).toHaveCount(0, { timeout: 30_000 })
    await expect(page.locator('article[data-pact-speaker="codex"]').last()).toContainText(
      'Lead finished directly after @advisor was declined (4/4).',
      { timeout: 30_000 },
    )
    expect((await fixture.readClaudeFacts()).count).toBe(3)

    // 3. Cold restart while `read_only_ask` is pending cancels the unstarted prompt (I6/I12)
    //    without auto-running Specialist or deadlocking the Composer.
    await sendPrompt(page, '[delegate:advisor|chain:4|Cold restart guard]')
    const restartPendingBar = page.locator('[data-pact-delegation-bar="read_only_ask"]')
    await expect(restartPendingBar).toBeVisible({ timeout: 45_000 })
    expect((await fixture.readClaudeFacts()).count).toBe(6)

    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.locator(`[data-session-menu="${sessionId}"] button[data-nav-primary]`).click()
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeEnabled({
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-delegation-bar]')).toHaveCount(0)
    expect((await fixture.readClaudeFacts()).count).toBe(6)

    // 4. New user message chains 11 read-only consultations:
    //    #1..#3 auto -> #4 asks (`Auto-approve in session`) -> #5..#10 auto -> #11 hits 10/10 limit.
    await sendPrompt(page, '[delegate:advisor|chain:11|Deep audit]')
    const secondAskBar = page.locator('[data-pact-delegation-bar="read_only_ask"]')
    await expect(secondAskBar).toBeVisible({ timeout: 45_000 })
    await secondAskBar.getByRole('button', { name: 'Auto-approve in session', exact: true }).click()

    const limitBar = page.locator('[data-pact-delegation-bar="limit_read_only"]')
    await expect(limitBar).toBeVisible({ timeout: 60_000 })
    await expect(limitBar).toContainText('10 read-only consultations reached')
    await limitBar.getByRole('button', { name: 'No limit in this session', exact: true }).click()
    await expect(limitBar).toHaveCount(0, { timeout: 30_000 })

    await expect(page.locator('article[data-pact-speaker="codex"]').last()).toContainText(
      'Lead synthesized @advisor (11/11): Specialist @advisor report [chain:11|step:11|Deep audit]',
      { timeout: 45_000 },
    )
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeEnabled({
      timeout: 30_000,
    })

    // 5. Verify SQLite persistence and ephemeral_cold isolation across all 17 completed advisor runs.
    const readonly = ReadonlyFixtureDatabase.open(fixture)
    try {
      const delegations = readonly.drizzle.query.roleDelegations
        .findMany({
          where: (fields, { eq }) => eq(fields.sessionId, sessionId),
        })
        .sync()
      const completed = delegations.filter((row) => row.status === 'completed')
      const declined = delegations.filter((row) => row.status === 'declined')
      const cancelled = delegations.filter((row) => row.status === 'cancelled')
      expect(completed).toHaveLength(17)
      expect(declined).toHaveLength(1)
      expect(declined[0]?.specialistRunId).toBeNull()
      expect(declined[0]?.resumeLeadRunId).toBeTruthy()
      expect(cancelled).toHaveLength(1)
      expect(cancelled[0]?.declineReason).toBe('application_restarted')
      expect(cancelled[0]?.specialistRunId).toBeNull()
      for (const row of completed) {
        expect(row.parentRunId).toBeTruthy()
        expect(row.specialistRunId).toBeTruthy()
        expect(row.resumeLeadRunId).toBeTruthy()
        expect(new Set([row.parentRunId, row.specialistRunId, row.resumeLeadRunId]).size).toBe(3)
      }

      const runs = readonly.drizzle.query.agentRuns
        .findMany({
          where: (fields, { eq }) => eq(fields.sessionId, sessionId),
        })
        .sync()
      const advisorRuns = runs.filter((run) => run.roleId === 'builtin:advisor')
      expect(advisorRuns).toHaveLength(17)
      const advisorNativeSessions = advisorRuns
        .map((run) => run.nativeSessionId)
        .filter((value): value is string => Boolean(value))
      expect(advisorNativeSessions).toHaveLength(17)
      expect(new Set(advisorNativeSessions).size).toBe(17)
    } finally {
      readonly.close()
    }
  } finally {
    await quitPact(app)
  }
})

test('@deterministic Lead delegates writable custom role edits through Git session approval, 6/6 limit override, and non-Git Undo honesty', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const gitDir = await fixture.createProjectDirectory('delegation-git', true)
  await initGitCommit(gitDir)
  const nonGitDir = await fixture.createProjectDirectory('delegation-nongit', false)

  const db = await PactDatabase.open({
    filePath: fixture.databaseFile,
    migrationsFolder: resolve(import.meta.dirname, '../../packages/persistence/drizzle'),
  })
  const gitProjectId = randomUUID()
  const gitSessionId = randomUUID()
  const nonGitProjectId = randomUUID()
  const nonGitSessionId = randomUUID()
  const nonGitWorkerId = randomUUID()
  const createdAt = new Date().toISOString()
  const nonGitWorkerRole = {
    id: nonGitWorkerId,
    slug: 'worker',
    isBuiltin: false,
    displayName: 'Worker',
    specialty: 'Persistent Codex worker role',
    capability: 'write' as const,
    agentId: 'codex' as const,
    model: null,
    effort: null,
    instructions: '',
    writeScope: ['*'],
    position: 1,
  }
  try {
    db.projectCatalogRepository.add({
      id: gitProjectId,
      name: 'Delegation Git',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: gitSessionId, projectId: gitProjectId, title: 'Git Delegation', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    db.projectCatalogRepository.add({
      id: nonGitProjectId,
      name: 'Delegation NonGit',
      directoryPath: nonGitDir,
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: nonGitSessionId, projectId: nonGitProjectId, title: 'NonGit Delegation', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex'), nonGitWorkerRole],
      },
    )
  } finally {
    db.close()
  }

  const app = await fixture.launch()
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Git Delegation', exact: true }).click()

    // 1. Add writable `@worker` custom role through the real Session Settings UI.
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    await page.getByRole('button', { name: 'Add role', exact: true }).click()
    await page.getByLabel('Display name').fill('Worker')
    await page.getByLabel('@slug').fill('worker')
    await page.getByLabel('Specialty').fill('Persistent Codex worker')
    await page.getByRole('button', { name: 'Can edit files', exact: true }).click()
    await page.getByLabel('Role Agent CLI').selectOption('codex')
    await page.getByRole('button', { name: 'Save role', exact: true }).click()
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    // 2. Chain 7 writable delegations in Git repo:
    //    #1 shows `write_git` -> `Allow @worker in session` -> #2..#6 auto -> #7 hits `limit_write` (6/6).
    await sendPrompt(page, '[delegate:worker|chain:7|write_file:worker-out.txt]')
    const writeGitBar = page.locator('[data-pact-delegation-bar="write_git"]')
    await expect(writeGitBar).toBeVisible({ timeout: 45_000 })
    await expect(writeGitBar).toContainText('Lead wants @worker to edit files')
    await writeGitBar.getByRole('button', { name: 'Allow @worker in session', exact: true }).click()

    const limitWriteBar = page.locator('[data-pact-delegation-bar="limit_write"]')
    await expect(limitWriteBar).toBeVisible({ timeout: 60_000 })
    await expect(limitWriteBar).toContainText('6 edit delegations reached')
    await limitWriteBar
      .getByRole('button', { name: 'No limit in this session', exact: true })
      .click()
    await expect(limitWriteBar).toHaveCount(0, { timeout: 30_000 })

    await expect(page.locator('article[data-pact-speaker="claude"]').last()).toContainText(
      'Lead synthesized @worker (7/7): Specialist @worker wrote worker-out.txt [chain:7|step:7|write_file:worker-out.txt].',
      { timeout: 45_000 },
    )
    expect(await readFile(join(gitDir, 'worker-out.txt'), 'utf8')).toBe(
      'delegated:worker:chain:7|step:7|write_file:worker-out.txt\n',
    )

    // Verify persistent thread reuse for writable @worker in SQLite.
    const readonly = ReadonlyFixtureDatabase.open(fixture)
    try {
      const workerRuns = readonly.drizzle.query.agentRuns
        .findMany({
          where: (fields, { eq }) => eq(fields.sessionId, gitSessionId),
        })
        .sync()
        .filter((run) => run.agentId === 'codex' && run.roleId !== 'lead')
      expect(workerRuns).toHaveLength(7)
      const workerThreadIds = workerRuns
        .map((run) => run.nativeSessionId)
        .filter((value): value is string => Boolean(value))
      expect(workerThreadIds).toHaveLength(7)
      expect(new Set(workerThreadIds).size).toBe(1)
    } finally {
      readonly.close()
    }

    // 3. Switch to non-Git project Session: writable delegation MUST show `write_non_git` with no session auto-approve.
    await page.getByRole('button', { name: 'NonGit Delegation', exact: true }).click()
    await sendPrompt(page, '[delegate:worker|chain:1|write_file:nongit.txt]')
    const nonGitBar = page.locator('[data-pact-delegation-bar="write_non_git"]')
    await expect(nonGitBar).toBeVisible({ timeout: 45_000 })
    await expect(nonGitBar).toContainText('not a Git repo, so edits can’t be undone in Pact.')
    await expect(
      nonGitBar.getByRole('button', { name: 'Allow @worker in session', exact: true }),
    ).toHaveCount(0)
    await nonGitBar.getByRole('button', { name: 'Allow once without Undo', exact: true }).click()
    await expect(nonGitBar).toHaveCount(0, { timeout: 30_000 })

    await expect(page.locator('article[data-pact-speaker="claude"]').last()).toContainText(
      'Lead synthesized @worker (1/1): Specialist @worker wrote nongit.txt [chain:1|step:1|write_file:nongit.txt].',
      { timeout: 45_000 },
    )
    expect(await readFile(join(nonGitDir, 'nongit.txt'), 'utf8')).toBe(
      'delegated:worker:chain:1|step:1|write_file:nongit.txt\n',
    )
  } finally {
    await quitPact(app)
  }
})

test('@deterministic Lead Read-only coordinator mode enforces zero-writer guard, opens Session settings from Composer, and delegates edits to @coder', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const gitDir = await fixture.createProjectDirectory('lead-readonly-e2e', true)
  await initGitCommit(gitDir)

  const db = await PactDatabase.open({
    filePath: fixture.databaseFile,
    migrationsFolder: resolve(import.meta.dirname, '../../packages/persistence/drizzle'),
  })
  const projectId = randomUUID()
  const planSessionId = randomUUID()
  const chatSessionId = randomUUID()
  const createdAt = new Date().toISOString()
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Lead ReadOnly E2E',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: planSessionId, projectId, title: 'Read-only Plan Guard', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    db.sessionRepository.create(
      { id: chatSessionId, projectId, title: 'Read-only Coordinator', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null, capability: 'read_only' },
        roles: [
          defaultBuiltInAdvisorRole('codex'),
          {
            id: randomUUID(),
            slug: 'coder',
            isBuiltin: false,
            displayName: 'Coder',
            specialty: 'Codex code writer',
            capability: 'write',
            writeScope: ['*'],
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
          },
        ],
      },
    )

    // Seed an approved Plan v1 so we can verify the real zero-writer Implement plan guard in Electron.
    const taskId = randomUUID()
    const planMsgId = randomUUID()
    const planRun = db.conversationRepository.beginRun({
      sessionId: planSessionId,
      clientMessageId: planMsgId,
      content: '/plan Add helper utility',
      agentId: 'claude',
      roleId: 'lead',
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        protocol: COLLABORATION_PROTOCOL,
        id: taskId,
        sessionId: planSessionId,
        kind: 'plan',
        revision: 0,
        owner: 'claude',
        reviewer: 'codex',
        reviewerRoleId: 'builtin:advisor',
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        task: 'Add helper utility',
        taskMessageId: planMsgId,
        stage: 'plan',
        actor: 'claude',
        status: 'running',
        automation: 'active',
        openMode: false,
        planAuthor: 'claude',
        runId: planMsgId,
        inputSequence: 0,
        handledInputSequence: 0,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    })
    db.conversationRepository.recordWorkflowPlan(planRun.run.id, {
      nativeId: 'plan-ro-e2e',
      text: '# Plan v1\n\n1. Create lead-ro-edit.txt via @coder.',
    })
    const finishSeedRun = (runId: string, agentId: 'claude' | 'codex', text: string) => {
      db.conversationRepository.applyEvent(planSessionId, runId, {
        type: 'session.started',
        agentId,
        nativeSessionId: `seed-${agentId}-${planSessionId.slice(0, 8)}`,
      })
      db.conversationRepository.applyEvent(planSessionId, runId, {
        type: 'turn.started',
        agentId,
        turnId: `turn-${runId.slice(0, 8)}`,
      })
      db.conversationRepository.applyEvent(planSessionId, runId, {
        type: 'text.completed',
        agentId,
        turnId: `turn-${runId.slice(0, 8)}`,
        outputId: `out-${runId.slice(0, 8)}`,
        text,
      })
      db.conversationRepository.applyEvent(planSessionId, runId, {
        type: 'turn.completed',
        agentId,
        turnId: `turn-${runId.slice(0, 8)}`,
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(runId, 'settled')
    }
    finishSeedRun(planRun.run.id, 'claude', 'Drafted Plan v1.')
    db.conversationRepository.finishCollaboration(planRun.run.id, true)

    const afterPlan = db.conversationRepository.collaboration(planSessionId)!
    const reviewMsgId = randomUUID()
    const prepReview = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId: planSessionId,
        taskId: afterPlan.id,
        revision: afterPlan.revision,
        clientMessageId: reviewMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const reviewRun = db.conversationRepository.beginRun({
      sessionId: planSessionId,
      clientMessageId: reviewMsgId,
      content: 'Review Plan v1.',
      agentId: 'codex',
      roleId: 'builtin:advisor',
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 1,
      collaboration: prepReview.next!,
      expectedCollaborationRevision: afterPlan.revision,
      collaborationActionReceiptId: prepReview.receipt.id,
    })
    db.conversationRepository.recordWorkflowReview(reviewRun.run.id, { verdict: 'accepted' })
    finishSeedRun(reviewRun.run.id, 'codex', 'Approved Plan v1.')
    db.conversationRepository.finishCollaboration(reviewRun.run.id, true)
  } finally {
    db.close()
  }

  const app = await fixture.launch()
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Read-only Plan Guard', exact: true }).click()

    // 1. Switch Lead to Read-only in Session settings -> zero-writer hint appears and persists.
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    await page.getByRole('button', { name: 'Read-only', exact: true }).click()
    await expect(page.locator('[data-pact-lead-readonly-hint]')).toBeVisible()
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    // 2. Composer displays quiet Read-only trigger; Implement plan is disabled with zero-writer notice.
    const roTrigger = page.locator('[data-pact-lead-readonly-trigger]')
    await expect(roTrigger).toBeVisible()
    await expect(page.locator('[data-pact-zero-writer-notice]')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Implement plan', exact: true })).toBeDisabled()

    // 3. Clicking the Composer Read-only trigger opens Session settings; add writable @coder.
    await roTrigger.click()
    await page.getByRole('button', { name: 'Add role', exact: true }).click()
    await page.getByLabel('Display name').fill('Coder')
    await page.getByLabel('@slug').fill('coder')
    await page.getByLabel('Specialty').fill('Codex code writer')
    await page.getByRole('button', { name: 'Can edit files', exact: true }).last().click()
    await page.getByLabel('Role Agent CLI').selectOption('codex')
    await page.getByRole('button', { name: 'Save role', exact: true }).click()
    await expect(page.locator('[data-pact-lead-readonly-hint]')).toHaveCount(0)
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    // 4. Zero-writer guard clears and Implement plan activates while Lead stays Read-only.
    await expect(page.locator('[data-pact-zero-writer-notice]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Implement plan', exact: true })).toBeEnabled()
    await expect(roTrigger).toBeVisible()

    // 5. In the Read-only Coordinator session, Lead delegates file write to @coder -> Proposal Bar -> file written on disk!
    await page.getByRole('button', { name: 'Read-only Coordinator', exact: true }).click()
    await expect(roTrigger).toBeVisible()
    await sendPrompt(page, '[delegate:coder|chain:1|write_file:lead-ro-edit.txt]')
    const writeBar = page.locator('[data-pact-delegation-bar="write_git"]')
    await expect(writeBar).toBeVisible({ timeout: 45_000 })
    await writeBar.getByRole('button', { name: 'Allow once', exact: true }).click()
    await expect(writeBar).toHaveCount(0, { timeout: 30_000 })

    await expect(page.locator('article[data-pact-speaker="claude"]').last()).toContainText(
      'Lead synthesized @coder (1/1): Specialist @coder wrote lead-ro-edit.txt [chain:1|step:1|write_file:lead-ro-edit.txt].',
      { timeout: 45_000 },
    )
    expect(await readFile(join(gitDir, 'lead-ro-edit.txt'), 'utf8')).toBe(
      'delegated:coder:chain:1|step:1|write_file:lead-ro-edit.txt\n',
    )

    // 6. Verify SQLite invariants: Lead stayed read_only on all turns, @coder ran write.
    const readonly = ReadonlyFixtureDatabase.open(fixture)
    try {
      const runs = readonly.drizzle.query.agentRuns
        .findMany({
          where: (fields, { eq }) => eq(fields.sessionId, chatSessionId),
        })
        .sync()
      const leadRuns = runs.filter((r) => r.roleId === 'lead')
      expect(leadRuns.length).toBeGreaterThanOrEqual(2)
      for (const leadRun of leadRuns) {
        expect(leadRun.turnWriteAccess).toBe('read_only')
        expect(leadRun.roleCapability).toBe('read_only')
      }
      const coderRuns = runs.filter((r) => r.roleSlug === 'coder')
      expect(coderRuns).toHaveLength(1)
      expect(coderRuns[0]?.turnWriteAccess).toBe('write')
    } finally {
      readonly.close()
    }
  } finally {
    await quitPact(app)
  }
})
