import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  COLLABORATION_PROTOCOL,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRunActivities,
  agentRuns,
  conversationMessages,
  nativeAgentContexts,
  roleDelegations,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const execFileAsync = promisify(execFile)
const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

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

test('parallel read-only fan-out renders ParallelFanoutCard, supports queued Skip and SpecialistDetailPanel inspection, and resets panel on session switch', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const gitDir = await fixture.createProjectDirectory('delegation-fanout', true)
  await initGitCommit(gitDir)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const fanoutSessionId = randomUUID()
  const otherSessionId = randomUUID()
  const createdAt = new Date().toISOString()
  const extraReadOnlyRoles = ['perf', 'security', 'triage', 'qa', 'docs', 'ux', 'infra'].map(
    (slug, idx) => ({
      id: randomUUID(),
      slug,
      isBuiltin: false,
      displayName: slug.toUpperCase(),
      specialty: `Read-only ${slug} specialist`,
      capability: 'read_only' as const,
      agentId: 'claude' as const,
      model: null,
      effort: null,
      speed: 'native' as const,
      instructions: '',
      writeScope: [] as string[],
      position: idx + 1,
    }),
  )
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Fanout Project',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: fanoutSessionId, projectId, title: 'Parallel Fanout Session', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude'), ...extraReadOnlyRoles],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )
    db.sessionRepository.create(
      { id: otherSessionId, projectId, title: 'Secondary Session', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Parallel Fanout Session', exact: true }).click()

    // Fan out 8 read-only roles in one turn (exceeds per-session concurrency 6 -> 6 run, 2 queue).
    await sendPrompt(
      page,
      '[fanout:advisor,perf,security,triage,qa,docs,ux,infra|Audit module delay:1500]',
    )

    const fanoutCard = page.locator('[data-pact-fanout-card]').first()
    await expect(fanoutCard).toBeVisible({ timeout: 45_000 })

    // While running, at least one queued row should expose Skip (skip_queued CAS); click it if visible.
    const skipBtn = fanoutCard.locator('[data-pact-fanout-skip]').first()
    const sawSkip = await skipBtn.isVisible({ timeout: 10_000 }).catch(() => false)
    if (sawSkip) {
      await skipBtn.click()
    }

    // Wait for the fan-out batch to settle and Lead to synthesize.
    await expect(fanoutCard).toHaveAttribute('data-pact-fanout-state', 'settled', {
      timeout: 60_000,
    })
    // Option A settled counter pill counts every settled member (including skipped rows), and cold drain flashes zero composer warnings (M1 + M6).
    await expect(fanoutCard.locator('[data-pact-fanout-counter]')).toHaveText('8/8', {
      timeout: 15_000,
    })
    await expect(page.locator('[data-pact-session-warning]')).toHaveCount(0)
    await expect(page.locator('article[data-pact-speaker="codex"]').last()).toContainText(
      'Lead synthesized fanout (8):',
      { timeout: 45_000 },
    )

    // Clicking a specialist row opens SpecialistDetailPanel on the right with full-status outcome badge (expand card first if auto-collapsed).
    const expandBtn = fanoutCard.getByRole('button', { name: 'Details', exact: true })
    if (await expandBtn.isVisible().catch(() => false)) {
      await expandBtn.click()
    }
    const firstRowButton = fanoutCard.locator('[data-pact-fanout-row] button').first()
    await firstRowButton.click()
    await expect(page.locator('[data-pact-specialist-panel]')).toBeVisible()
    await expect(page.locator('[data-pact-specialist-outcome]')).toBeVisible()

    // Switching to another session and back must keep SpecialistDetailPanel closed (no ghost reopen).
    await page.getByRole('button', { name: 'Secondary Session', exact: true }).click()
    await expect(page.locator('[data-pact-specialist-panel]')).toHaveCount(0)
    await page.getByRole('button', { name: 'Parallel Fanout Session', exact: true }).click()
    await expect(page.locator('[data-pact-specialist-panel]')).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Lead continues past 20 read-only consultations without approval or replay on cold restart', async () => {
  test.setTimeout(240_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const directory = await fixture.createProjectDirectory('delegation-readonly', true)
  await initGitCommit(directory)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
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

    await sendPrompt(page, '[delegate:advisor|chain:21|Check architecture invariants]')
    await expect(page.locator('article[data-pact-speaker="codex"]').last()).toContainText(
      'Lead synthesized @advisor (21/21): Specialist @advisor report [chain:21|step:21|Check architecture invariants]',
      { timeout: 90_000 },
    )
    await expect(page.locator('[data-pact-delegation-bar]')).toHaveCount(0)
    expect((await fixture.readClaudeFacts()).count).toBe(21)

    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.locator(`[data-session-menu="${sessionId}"] button[data-nav-primary]`).click()
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeEnabled({
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-delegation-bar]')).toHaveCount(0)
    expect((await fixture.readClaudeFacts()).count).toBe(21)
    await sendPrompt(page, '[delegate:advisor|chain:27|Deep audit]')
    await expect(page.locator('article[data-pact-speaker="codex"]').last()).toContainText(
      'Lead synthesized @advisor (27/27): Specialist @advisor report [chain:27|step:27|Deep audit]',
      { timeout: 100_000 },
    )
    await expect(page.locator('[data-pact-delegation-bar]')).toHaveCount(0)
    expect((await fixture.readClaudeFacts()).count).toBe(48)

    const readonly = ReadonlyFixtureDatabase.open(fixture)
    try {
      const delegations = readonly.drizzle.query.roleDelegations
        .findMany({ where: (fields, { eq }) => eq(fields.sessionId, sessionId) })
        .sync()
      expect(delegations).toHaveLength(48)
      expect(
        delegations.every((row) => row.status === 'completed' && row.approvalPromptJson === null),
      ).toBe(true)
      expect(new Set(delegations.map((row) => row.rootUserMessageId)).size).toBe(2)
    } finally {
      readonly.close()
    }
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('writable role edits enforce Git session approval, 6/6 limit, non-Git Undo honesty, and Lead Read-only zero-writer guard', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const gitDir = await fixture.createProjectDirectory('delegation-git', true)
  await initGitCommit(gitDir)
  const nonGitDir = await fixture.createProjectDirectory('delegation-nongit', false)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const gitProjectId = randomUUID()
  const gitSessionId = randomUUID()
  const nonGitProjectId = randomUUID()
  const nonGitSessionId = randomUUID()
  const planSessionId = randomUUID()
  const createdAt = new Date().toISOString()
  const workerRole = {
    id: randomUUID(),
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
    db.sessionRepository.create(
      { id: planSessionId, projectId: gitProjectId, title: 'Read-only Plan Guard', createdAt },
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
        roles: [defaultBuiltInAdvisorRole('codex'), workerRole],
      },
    )

    // Seed approved Plan v1 so we verify Lead Read-only zero-writer guard on Implement plan.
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
    const finishSeed = (runId: string, agentId: 'claude' | 'codex', text: string) => {
      db.conversationRepository.applyEvent(planSessionId, runId, {
        type: 'session.started',
        agentId,
        nativeSessionId: `seed-${agentId}`,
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
    finishSeed(planRun.run.id, 'claude', 'Drafted Plan v1.')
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
    db.conversationRepository.writes.save({
      runId: reviewRun.run.id,
      checkoutId: createHash('sha256').update(gitDir).digest('hex'),
      formal: true,
      verified: true,
      completion: '{}',
    })
    finishSeed(reviewRun.run.id, 'codex', 'Approved Plan v1.')
    db.conversationRepository.finishCollaboration(reviewRun.run.id, true)
    expect(db.conversationRepository.collaboration(planSessionId)?.status).toBe('ready')
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const page = await app.firstWindow()

    // 1. Add writable @worker in Session Settings and verify Git approval + 6/6 limit override.
    await page.getByRole('button', { name: 'Git Delegation', exact: true }).click()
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

    await sendPrompt(page, '[delegate:worker|chain:7|write_file:worker-out.txt]')
    const writeGitBar = page.locator('[data-pact-delegation-bar="write_git"]')
    await expect(writeGitBar).toBeVisible({ timeout: 45_000 })
    await writeGitBar.getByRole('button', { name: 'Allow @worker in session', exact: true }).click()

    const limitWriteBar = page.locator('[data-pact-delegation-bar="limit_exceeded"]')
    await expect(limitWriteBar).toBeVisible({ timeout: 60_000 })
    await limitWriteBar
      .getByRole('button', { name: 'No limit in this session', exact: true })
      .click()
    await expect(page.locator('article[data-pact-speaker="claude"]').last()).toContainText(
      'Lead synthesized @worker (7/7): Specialist @worker wrote worker-out.txt [chain:7|step:7|write_file:worker-out.txt].',
      { timeout: 45_000 },
    )
    expect(await readFile(join(gitDir, 'worker-out.txt'), 'utf8')).toBe(
      'delegated:worker:chain:7|step:7|write_file:worker-out.txt\n',
    )

    // 2. Non-Git repo shows write_non_git without session auto-approve.
    await page.getByRole('button', { name: 'NonGit Delegation', exact: true }).click()
    await sendPrompt(page, '[delegate:worker|chain:1|write_file:nongit.txt]')
    const nonGitBar = page.locator('[data-pact-delegation-bar="write_non_git"]')
    await expect(nonGitBar).toBeVisible({ timeout: 45_000 })
    await expect(
      nonGitBar.getByRole('button', { name: 'Allow @worker in session', exact: true }),
    ).toHaveCount(0)
    await nonGitBar.getByRole('button', { name: 'Allow once without Undo', exact: true }).click()
    await expect(page.locator('article[data-pact-speaker="claude"]').last()).toContainText(
      'Lead synthesized @worker (1/1): Specialist @worker wrote nongit.txt [chain:1|step:1|write_file:nongit.txt].',
      { timeout: 45_000 },
    )

    // 3. Lead Read-only coordinator enforces zero-writer Implement plan guard until writable role is added.
    await page.getByRole('button', { name: 'Read-only Plan Guard', exact: true }).click()
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    await page.getByRole('button', { name: 'Read-only', exact: true }).click()
    await expect(page.locator('[data-pact-lead-readonly-hint]')).toBeVisible()
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    await expect(
      page.getByRole('button', { name: /^Session permissions for the next task:/u }),
    ).toBeVisible()
    await page.getByRole('button', { name: /^Session permissions for the next task:/u }).click()
    await expect(page.locator('[data-pact-permission-all-readonly-notice]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-pact-zero-writer-notice]')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Implement plan', exact: true })).toBeDisabled()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

async function ensurePreStartRowExpanded(row: ReturnType<Page['locator']>): Promise<void> {
  const toggle = row.getByRole('button')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click()
  }
}

test('pre-start cancelled delegations render decoupled decline copy in both en and zh-Hans without Lead-resume wording', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({ mode: 'deterministic' })
  const gitDir = await fixture.createProjectDirectory('decline-copy-check', true)
  await initGitCommit(gitDir)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  const advisorRole = defaultBuiltInAdvisorRole('claude')
  const seededIds: Record<
    'background_work_active' | 'native_recovery_required' | 'loop_breaker_paused',
    string
  > = {
    background_work_active: '',
    native_recovery_required: '',
    loop_breaker_paused: '',
  }
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Decline Copy Project',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Cancelled Decline Copy', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [advisorRole],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )
    const session = db.sessionRepository.find(sessionId)!
    const sessionAdvisorRole = session.settings.roles.find((role) => role.slug === 'advisor')!
    for (const declineCode of [
      'background_work_active',
      'native_recovery_required',
      'loop_breaker_paused',
    ] as const) {
      const started = db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: `Check ${declineCode}`,
        expectedCommentsRevision: db.conversationRepository.read(sessionId).commentsRevision,
        commentIds: [],
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: session.settingsRevision,
        model: null,
        effort: null,
        route: { type: 'primary', agentId: 'claude' },
      })
      const enq = db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: started.run.id,
        rootUserMessageId: started.run.userMessageId,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: `Verify ${declineCode} copy`,
        doneCriteria: 'Copy verified',
        expectedRole: sessionAdvisorRole,
      })
      if (!enq.ok) throw new Error(`Expected enqueue ok, got ${enq.code}`)
      const turnId = `turn-${started.run.id.slice(0, 8)}`
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId,
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'claude',
        turnId,
        outputId: `${started.run.id}:answer`,
        text: `Delegated for ${declineCode}.`,
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId,
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(started.run.id, 'settled')
      db.conversationRepository.settleDelegatedSpecialistRun({
        delegationId: enq.delegationId,
        status: 'cancelled',
        declineCode,
      })
      seededIds[declineCode] = enq.delegationId
    }
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.getByRole('button', { name: 'Cancelled Decline Copy', exact: true }).click()

    const bgRow = page.locator(
      `[data-pact-pre-start-delegation="${seededIds.background_work_active}"]`,
    )
    const recRow = page.locator(
      `[data-pact-pre-start-delegation="${seededIds.native_recovery_required}"]`,
    )
    const loopRow = page.locator(
      `[data-pact-pre-start-delegation="${seededIds.loop_breaker_paused}"]`,
    )
    await ensurePreStartRowExpanded(bgRow)
    await ensurePreStartRowExpanded(recRow)
    await ensurePreStartRowExpanded(loopRow)

    await expect(bgRow).toContainText(
      'Blocked from starting because active background work is still running.',
    )
    await expect(bgRow).not.toContainText('Lead resumption')
    await expect(recRow).toContainText(
      'Blocked from starting until pending native recovery is resolved.',
    )
    await expect(loopRow).toContainText(
      'Blocked from starting because repeated failures paused automatic delegation.',
    )
    await page.screenshot({ path: test.info().outputPath('decline-copy-en.png') })

    // Switch live to zh-Hans and inspect localized pre-start decline copy in Electron.
    await page.getByRole('button', { name: /^(?:Open settings|Settings\b)/u }).click()
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-Hans')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await page.getByRole('button', { name: '返回应用' }).click()

    await ensurePreStartRowExpanded(bgRow)
    await ensurePreStartRowExpanded(recRow)
    await ensurePreStartRowExpanded(loopRow)
    await expect(bgRow).toContainText('因仍有后台任务运行受阻，未能启动。')
    await expect(bgRow).not.toContainText('主 Agent 自动续跑')
    await expect(recRow).toContainText('因需先处理待定的原生会话恢复，未能启动。')
    await expect(loopRow).toContainText('因连续失败触发自动委派暂停，未能启动。')
    await page.screenshot({ path: test.info().outputPath('decline-copy-zh-Hans.png') })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('2537c664 notice E2E: empty completed reply renders localized neutral notice in en/zh-Hans without interrupted_network, and zero-prose delegating Lead renders zero false notice', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({ mode: 'deterministic' })
  const dir = await fixture.createProjectDirectory('empty-reply-e2e', false)
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const emptySessionId = randomUUID()
  const delegatingSessionId = randomUUID()
  const createdAt = '2026-12-23T08:26:51.000Z'
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Notice Regression Project',
      directoryPath: dir,
      kind: 'directory',
      createdAt,
    })
    const advisorRole = defaultBuiltInAdvisorRole('claude')
    db.sessionRepository.create(
      { id: emptySessionId, projectId, title: 'Empty Completed Reply Session', createdAt },
      { lead: { agentId: 'claude', model: null, effort: null }, roles: [advisorRole] },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )
    db.sessionRepository.create(
      { id: delegatingSessionId, projectId, title: 'Zero Prose Delegating Session', createdAt },
      { lead: { agentId: 'claude', model: null, effort: null }, roles: [advisorRole] },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )
    const emptyUserMsg = randomUUID()
    const emptyRunId = randomUUID()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: emptyRunId,
        sessionId: emptySessionId,
        userMessageId: emptyUserMsg,
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        contextMode: 'incremental_handoff',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        nativeSessionId: 'native-empty-1',
        nativeTurnId: 'turn-empty-1',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: emptyUserMsg,
        sessionId: emptySessionId,
        runId: emptyRunId,
        role: 'user',
        content: 'Trigger empty completed turn',
        state: 'complete',
        sequence: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId: emptySessionId,
        agentId: 'claude',
        roleId: 'lead',
        nativeSessionId: 'native-empty-1',
        bindingGeneration: 1,
        state: 'active',
        continuationState: 'ready',
        lastRunId: emptyRunId,
        updatedAt: createdAt,
      })
      .run()

    const delSession = db.sessionRepository.find(delegatingSessionId)!
    const delAdvisor = delSession.settings.roles.find((r) => r.slug === 'advisor')!
    const startedDel = db.conversationRepository.beginRun({
      sessionId: delegatingSessionId,
      clientMessageId: randomUUID(),
      content: 'Delegate silently',
      expectedCommentsRevision:
        db.conversationRepository.read(delegatingSessionId).commentsRevision,
      commentIds: [],
      agentId: 'claude',
      roleId: 'lead',
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: delSession.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    const delEnq = db.conversationRepository.enqueueRoleDelegation({
      sessionId: delegatingSessionId,
      parentRunId: startedDel.run.id,
      rootUserMessageId: startedDel.run.userMessageId,
      nativeCallId: 'call-del-1',
      roleSlug: 'advisor',
      goal: 'Check diff',
      doneCriteria: 'Done',
      expectedRole: delAdvisor,
    })
    if (!delEnq.ok) throw new Error(`Expected enqueue ok, got ${delEnq.code}`)
    db.conversationRepository.applyEvent(delegatingSessionId, startedDel.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: 'turn-del-1',
    })
    db.conversationRepository.applyEvent(delegatingSessionId, startedDel.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: 'turn-del-1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(startedDel.run.id, 'settled')
    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId: delegatingSessionId,
        agentId: 'claude',
        roleId: 'lead',
        nativeSessionId: 'native-del-1',
        bindingGeneration: 1,
        state: 'active',
        continuationState: 'ready',
        lastRunId: startedDel.run.id,
        updatedAt: createdAt,
      })
      .onConflictDoNothing()
      .run()
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Empty Completed Reply Session', exact: true }).click()
    // M2: zero-output completed run renders calm 1-line HistoricalRunOutcomeLine in transcript (no warning card above Composer).
    await expect(page.locator('[data-pact-run-outcome="no_visible_output"]')).toBeVisible({
      timeout: 15_000,
    })
    await expect(
      page.getByText('Turn finished with no visible output', { exact: true }),
    ).toBeVisible()
    await expect(page.getByText('The previous turn finished without a visible reply')).toHaveCount(
      0,
    )
    await expect(page.getByText('Connection interrupted')).toHaveCount(0)

    // Zero-prose delegating Lead session MUST show zero false warning notice and zero empty-reply outcome!
    await page.getByRole('button', { name: 'Zero Prose Delegating Session', exact: true }).click()
    await expect(page.getByText('Delegate silently')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-pact-run-outcome="no_visible_output"]')).toHaveCount(0)
    await expect(page.getByText('The previous turn finished without a visible reply')).toHaveCount(
      0,
    )
    await expect(page.getByText('Connection interrupted')).toHaveCount(0)

    // Switch live to zh-Hans and verify localized calm transcript outcome line
    await page.getByRole('button', { name: /^(?:Open settings|Settings\b)/u }).click()
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-Hans')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await page.getByRole('button', { name: '返回应用' }).click()
    await page.getByRole('button', { name: 'Empty Completed Reply Session', exact: true }).click()
    await expect(page.locator('[data-pact-run-outcome="no_visible_output"]')).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByText('本轮未返回可见内容', { exact: true })).toBeVisible()
    await expect(page.getByText('连接中断')).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('scrolling up to an older live/retryable fan-out batch and jumping back to latest never drops the older card below the latest batch or steals its footer', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const gitDir = await fixture.createProjectDirectory('fanout-scroll-isolation', true)
  await initGitCommit(gitDir)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const baseMs = Date.parse('2026-12-24T02:00:00.000Z')
  const iso = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString()

  const triageRole = {
    id: randomUUID(),
    slug: 'triage',
    isBuiltin: false,
    displayName: 'Triage',
    specialty: 'CI trace triage specialist',
    capability: 'read_only' as const,
    agentId: 'claude' as const,
    model: null,
    effort: null,
    speed: 'native' as const,
    instructions: '',
    writeScope: [] as string[],
    position: 1,
  }
  const batchAId = randomUUID()
  const batchBId = randomUUID()
  const turnAUserMsgId = randomUUID()
  const turnALeadRunId = randomUUID()
  const turnALeadMsgId = randomUUID()
  const turnBUserMsgId = randomUUID()
  const turnBLeadRunId = randomUUID()
  const turnBLeadMsgId = randomUUID()

  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Fanout Scroll Project',
      directoryPath: gitDir,
      kind: 'git',
      createdAt: iso(0),
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Fanout Scroll Regression', createdAt: iso(0) },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude'), triageRole],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )

    // Turn A (older, >100 messages earlier) with a 2-member retryable/live fan-out batch
    // where one specialist finishes LATE (sequence = 205, after Turn B).
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: turnAUserMsgId,
        sessionId,
        role: 'user',
        content: 'Start older batch A',
        state: 'complete',
        sequence: 1,
        createdAt: iso(10),
        updatedAt: iso(10),
      })
      .run()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: turnALeadRunId,
        sessionId,
        userMessageId: turnAUserMsgId,
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        contextMode: 'incremental_handoff',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        nativeSessionId: 'native-lead-scroll',
        nativeTurnId: 'turn-a-scroll',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt: iso(12),
        updatedAt: iso(18),
      })
      .run()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: turnALeadMsgId,
        sessionId,
        runId: turnALeadRunId,
        replyToMessageId: turnAUserMsgId,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        content: 'Dispatching older batch A now.',
        state: 'complete',
        sequence: 2,
        createdAt: iso(16),
        updatedAt: iso(18),
      })
      .run()

    const batchAMembers = [
      {
        status: 'completed' as const,
        goal: 'Batch A retryable specialist',
        summary: 'Completed earlier but Lead resume failed.',
        late: false,
        resumeFailed: true,
      },
      {
        status: 'completed' as const,
        goal: 'Batch A late specialist',
        summary: 'Finished after Turn B started.',
        late: true,
        resumeFailed: false,
      },
    ]
    for (let i = 0; i < batchAMembers.length; i += 1) {
      const member = batchAMembers[i]!
      const delId = randomUUID()
      const specRunId = randomUUID()
      const specMsgId = randomUUID()
      const finishedAt = member.late ? iso(5060) : iso(40)
      db.drizzle
        .insert(agentRuns)
        .values({
          id: specRunId,
          sessionId,
          userMessageId: turnAUserMsgId,
          agentId: 'claude',
          roleId: triageRole.id,
          roleSlug: triageRole.slug,
          roleDisplayName: triageRole.displayName,
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          contextMode: 'clean_brief',
          delegationId: delId,
          fanoutBatchId: batchAId,
          runPurpose: 'delegated_specialist',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          nativeEffectsState: 'settled',
          dispatchPhase: 'ended',
          createdAt: iso(20 + i),
          updatedAt: finishedAt,
        })
        .run()
      db.drizzle
        .insert(conversationMessages)
        .values({
          id: specMsgId,
          sessionId,
          runId: specRunId,
          replyToMessageId: turnAUserMsgId,
          role: 'assistant',
          agentId: 'claude',
          roleId: triageRole.id,
          roleSlug: triageRole.slug,
          roleDisplayName: triageRole.displayName,
          delegationId: delId,
          content: member.summary,
          state: 'complete',
          isVisible: true,
          sequence: member.late ? 205 : 3 + i,
          createdAt: finishedAt,
          updatedAt: finishedAt,
        })
        .run()
      db.drizzle
        .insert(roleDelegations)
        .values({
          id: delId,
          sessionId,
          rootUserMessageId: turnAUserMsgId,
          parentRunId: turnALeadRunId,
          fanoutBatchId: batchAId,
          nativeCallId: `scroll-a-${i}`,
          turnSequenceOrdinal: i + 1,
          targetRoleId: triageRole.id,
          targetRoleSlug: triageRole.slug,
          targetRoleDisplayName: triageRole.displayName,
          targetRoleRevision: 1,
          targetAgentId: 'claude',
          capability: 'read_only',
          turnWriteAccess: 'read_only',
          rolePersistence: 'ephemeral_cold',
          contextMode: 'clean_brief',
          goal: member.goal,
          doneCriteria: 'Done',
          status: member.status,
          outcomeKind: 'done',
          resultSummary: member.summary,
          specialistRunId: specRunId,
          resumeFailedAt: member.resumeFailed ? iso(45) : null,
          resumeFailureReason: member.resumeFailed ? 'dispatch_not_started' : null,
          createdAt: iso(20 + i),
          updatedAt: finishedAt,
        })
        .run()
    }

    // 110 intermediate messages (> CONVERSATION_WINDOW_MESSAGES = 100) so scrolling up evicts tail.
    let seq = 10
    for (let k = 0; k < 55; k += 1) {
      const uId = randomUUID()
      const aId = randomUUID()
      const rId = randomUUID()
      db.drizzle
        .insert(conversationMessages)
        .values({
          id: uId,
          sessionId,
          role: 'user',
          content: `Intermediate check #${k + 1}`,
          state: 'complete',
          sequence: seq++,
          createdAt: iso(1000 + k * 60),
          updatedAt: iso(1000 + k * 60),
        })
        .run()
      db.drizzle
        .insert(agentRuns)
        .values({
          id: rId,
          sessionId,
          userMessageId: uId,
          agentId: 'claude',
          roleId: 'lead',
          roleSlug: 'lead',
          roleDisplayName: 'Lead',
          roleCapability: 'read_only',
          rolePersistence: 'persistent',
          turnWriteAccess: 'read_only',
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          nativeEffectsState: 'settled',
          dispatchPhase: 'ended',
          createdAt: iso(1000 + k * 60),
          updatedAt: iso(1020 + k * 60),
        })
        .run()
      db.drizzle
        .insert(conversationMessages)
        .values({
          id: aId,
          sessionId,
          runId: rId,
          replyToMessageId: uId,
          role: 'assistant',
          agentId: 'claude',
          roleId: 'lead',
          roleSlug: 'lead',
          roleDisplayName: 'Lead',
          content: `Intermediate reply #${k + 1}`,
          state: 'complete',
          sequence: seq++,
          createdAt: iso(1020 + k * 60),
          updatedAt: iso(1020 + k * 60),
        })
        .run()
    }

    // Turn B (latest) with its own 2-member batch B.
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: turnBUserMsgId,
        sessionId,
        role: 'user',
        content: 'Start latest batch B',
        state: 'complete',
        sequence: 200,
        createdAt: iso(5000),
        updatedAt: iso(5000),
      })
      .run()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: turnBLeadRunId,
        sessionId,
        userMessageId: turnBUserMsgId,
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        contextMode: 'incremental_handoff',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        nativeSessionId: 'native-lead-scroll',
        nativeTurnId: 'turn-b-scroll',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt: iso(5002),
        updatedAt: iso(5020),
      })
      .run()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: turnBLeadMsgId,
        sessionId,
        runId: turnBLeadRunId,
        replyToMessageId: turnBUserMsgId,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        content: 'Dispatching latest batch B now.',
        state: 'complete',
        sequence: 201,
        createdAt: iso(5010),
        updatedAt: iso(5020),
      })
      .run()
    for (let i = 0; i < 2; i += 1) {
      db.drizzle
        .insert(roleDelegations)
        .values({
          id: randomUUID(),
          sessionId,
          rootUserMessageId: turnBUserMsgId,
          parentRunId: turnBLeadRunId,
          fanoutBatchId: batchBId,
          nativeCallId: `scroll-b-${i}`,
          turnSequenceOrdinal: i + 1,
          targetRoleId: triageRole.id,
          targetRoleSlug: triageRole.slug,
          targetRoleDisplayName: triageRole.displayName,
          targetRoleRevision: 1,
          targetAgentId: 'claude',
          capability: 'read_only',
          turnWriteAccess: 'read_only',
          rolePersistence: 'ephemeral_cold',
          contextMode: 'clean_brief',
          goal: `Batch B task ${i + 1}`,
          doneCriteria: 'Done',
          status: 'cancelled',
          declineCode: 'user_stopped',
          specialistRunId: null,
          createdAt: iso(5015 + i),
          updatedAt: iso(5015 + i),
        })
        .run()
    }
    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId,
        agentId: 'claude',
        roleId: 'lead',
        nativeSessionId: 'native-lead-scroll',
        bindingGeneration: 1,
        state: 'active',
        continuationState: 'ready',
        lastRunId: turnBLeadRunId,
        updatedAt: iso(5020),
      })
      .run()
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Fanout Scroll Regression', exact: true }).click()

    const batchACard = page.locator(`[data-pact-fanout-card="${batchAId}"]`)
    const batchBCard = page.locator(`[data-pact-fanout-card="${batchBId}"]`)
    await expect(batchBCard).toBeVisible({ timeout: 20_000 })
    await expect(batchACard).toHaveCount(0)

    // Scroll up via real wheel events until Turn A + Batch A load into view.
    const scroller = page.locator('[data-pact-transcript-scroll]').first()
    await expect(scroller).toBeVisible({ timeout: 10_000 })
    const box = await scroller.boundingBox()
    if (!box) throw new Error('Transcript scroller boundingBox unavailable')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await expect
      .poll(
        async () => {
          if ((await batchACard.count()) > 0) return true
          await page.mouse.wheel(0, -2400)
          return (await batchACard.count()) > 0
        },
        { timeout: 15_000, intervals: [350] },
      )
      .toBe(true)
    await expect(batchACard).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Dispatching older batch A now.')).toBeVisible()

    // Jump back to latest: Batch A MUST stay off-window and MUST NOT drop below Batch B.
    const jumpLatest = page.locator('[data-pact-transcript-pill="jump-latest"]')
    await expect(jumpLatest).toBeVisible({ timeout: 10_000 })
    await jumpLatest.click()
    await expect(batchBCard).toBeVisible({ timeout: 15_000 })
    await expect(batchACard).toHaveCount(0)
    await expect(
      batchBCard.locator('xpath=ancestor::li[1]').locator('[data-pact-message-actions]'),
    ).toHaveCount(1)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Silent Lead Q&A displays untruncated reply on expand and SpecialistDetailPanel replays full pre-clarification + Lead reply + post-reply history', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'delegation',
    claudeConversation: 'delegation',
  })
  const projectDir = await fixture.createProjectDirectory('silent-lead-qa-e2e', false)
  await writeFile(join(projectDir, 'README.md'), '# Silent Lead Q&A E2E\n', 'utf8')

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const triageRoleId = randomUUID()
  const aideRoleId = randomUUID()
  const baseMs = Date.parse('2026-12-24T04:00:00.000Z')
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString()

  const fullQuestion =
    '我没有命令行，读不到四个构建的 trace。请指派能执行命令的角色把 trace 下载解压到 %TEMP%/handoff/master1224/triage-release-extra/<build>/ 后重派（优先 hippo #360 和 speech #95），或者确认是否先基于现有日志给初判并列出待下载清单？'
  const fullAnswer =
    '不接受用替代证据定论：E2E 失败必须看实际 trace 才能区分产品回归与环境问题。请先不要下最终结论，现在直接结束本任务，把 15 个 case 的日志初判和精确的 trace 下载解压路径清单交回，我会安排有命令行的步骤先下载 trace 再重派给你核验。'

  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Silent QA E2E Project',
      directoryPath: projectDir,
      kind: 'directory',
      createdAt: iso(0),
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Silent QA Full History E2E', createdAt: iso(0) },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: triageRoleId,
            slug: 'triage',
            isBuiltin: false,
            displayName: 'Triage',
            specialty: 'Trace triage specialist',
            capability: 'read_only',
            agentId: 'claude',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            writeScope: [],
            position: 1,
          },
          {
            id: aideRoleId,
            slug: 'aide',
            isBuiltin: false,
            displayName: 'Aide',
            specialty: 'Commit verification specialist',
            capability: 'read_only',
            agentId: 'claude',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            writeScope: [],
            position: 2,
          },
        ],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )

    const repo = db.conversationRepository
    const finishRun = (runId: string, agentId: 'claude' | 'codex', text: string): void => {
      repo.applyEvent(sessionId, runId, {
        type: 'session.started',
        agentId,
        nativeSessionId: `native-${runId.slice(0, 8)}`,
      })
      repo.applyEvent(sessionId, runId, {
        type: 'turn.started',
        agentId,
        turnId: `turn-${runId.slice(0, 8)}`,
      })
      repo.applyEvent(sessionId, runId, {
        type: 'text.completed',
        agentId,
        turnId: `turn-${runId.slice(0, 8)}`,
        outputId: `out-${runId.slice(0, 8)}`,
        text,
      })
      repo.applyEvent(sessionId, runId, {
        type: 'turn.completed',
        agentId,
        turnId: `turn-${runId.slice(0, 8)}`,
        outcome: 'completed',
      })
      repo.recordNativeEffects(runId, 'settled')
    }

    const lead = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Check release traces and branch landing.',
      agentId: 'codex',
      roleId: 'lead',
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: lead.run.userMessageId,
      parentRunId: lead.run.id,
      nativeCallId: 'call-triage-e2e',
      roleSlug: 'triage',
      goal: 'Check four acme-main release builds via Playwright traces',
      doneCriteria: 'Verify all 15 failing cases strictly using trace evidence',
    })
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: lead.run.userMessageId,
      parentRunId: lead.run.id,
      nativeCallId: 'call-aide-e2e',
      roleSlug: 'aide',
      goal: 'Check master merge status for cross-chat spec edits',
      doneCriteria: 'Report commit status',
    })
    if (!d1.ok || !d2.ok) throw new Error('Failed to enqueue delegations')

    finishRun(lead.run.id, 'codex', 'Dispatched @triage and @aide in parallel.')
    repo.reconcileLeadTurnDelegations(lead.run.id, { planSubmitted: false })

    // Delegation 1 (@triage): Run #1 (preamble + activity) -> Silent Lead Q&A -> Run #2 (post-reply Partial)
    const run1 = repo.beginDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!run1.ok) throw new Error(run1.reason)
    db.drizzle
      .insert(agentRunActivities)
      .values({
        id: randomUUID(),
        sessionId,
        runId: run1.run.id,
        agentId: 'claude',
        nativeId: 'prior-tool-1',
        kind: 'tool',
        toolName: 'read_file',
        title: 'Read release-index-prior.json',
        detail: 'Read release-index-prior.json',
        detailRevision: 1,
        status: 'completed',
        segmentOrdinal: 0,
        sequence: 1,
        createdAt: iso(10),
        updatedAt: iso(80),
      })
      .run()
    finishRun(
      run1.run.id,
      'claude',
      `Initial console log inventory completed before asking Lead.\n<pact_needs_lead>${JSON.stringify({ question: fullQuestion, needsUserDecision: false })}</pact_needs_lead>`,
    )
    repo.recordDelegationClarification({
      delegationId: d1.delegationId,
      expectedSpecialistRunId: run1.run.id,
      status: 'pending_lead',
      question: fullQuestion,
    })
    repo.resolveDelegationClarification({
      sessionId,
      delegationId: d1.delegationId,
      answer: fullAnswer,
      resolvedBy: 'lead',
    })
    const run2 = repo.beginDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: false },
    })
    if (!run2.ok) throw new Error(run2.reason)
    db.drizzle
      .insert(agentRunActivities)
      .values({
        id: randomUUID(),
        sessionId,
        runId: run2.run.id,
        agentId: 'claude',
        nativeId: 'post-tool-1',
        kind: 'tool',
        toolName: 'read_file',
        title: 'Read release-summary-post.md',
        detail: 'Read release-summary-post.md',
        detailRevision: 1,
        status: 'completed',
        segmentOrdinal: 0,
        sequence: 2,
        createdAt: iso(100),
        updatedAt: iso(150),
      })
      .run()
    finishRun(
      run2.run.id,
      'claude',
      'Post-reply triage response: 15 cases listed with priority download paths.\n<pact_outcome status="partial" reason="Awaiting downloaded traces"/>',
    )
    repo.settleDelegatedSpecialistRun({
      delegationId: d1.delegationId,
      expectedSpecialistRunId: run2.run.id,
      status: 'completed',
      outcomeKind: 'partial',
      outcomeReason: 'Awaiting downloaded traces',
      resultSummary: 'Post-reply triage response',
    })

    // Delegation 2 (@aide): Ordinary run with NO clarification
    const aideRun = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!aideRun.ok) throw new Error(aideRun.reason)
    finishRun(aideRun.run.id, 'claude', 'Aide verified master status without clarification.')
    repo.settleDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      expectedSpecialistRunId: aideRun.run.id,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Aide verified master status',
    })
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Silent QA Full History E2E', exact: true }).click()

    // 1. Expand Silent Lead Q&A in ParallelFanoutCard and verify full untruncated CJK answer loads.
    const qaToggle = page.locator('[data-pact-fanout-silent-qa-toggle]').first()
    await expect(qaToggle).toBeVisible({ timeout: 20_000 })
    await qaToggle.click()
    await expect(page.getByText(fullQuestion)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(fullAnswer)).toBeVisible({ timeout: 15_000 })

    // 2. Open @triage in SpecialistDetailPanel and verify full chronological thread:
    //    Run #1 preamble + collapsible prior activity + question -> Lead silent reply -> Run #2 activity + findings.
    await page
      .locator('[data-pact-fanout-row][data-pact-fanout-role="triage"] button')
      .first()
      .click()
    const detailPanel = page.locator('[data-pact-specialist-panel]')
    await expect(
      detailPanel.locator('[data-pact-specialist-clarification-thread="answered"]'),
    ).toBeVisible({
      timeout: 15_000,
    })
    await expect(
      detailPanel.getByText('Initial console log inventory completed before asking Lead.'),
    ).toBeVisible({
      timeout: 15_000,
    })
    await expect(detailPanel.locator('[data-pact-specialist-clarification-question]')).toHaveText(
      fullQuestion,
    )
    await expect(detailPanel.locator('[data-pact-specialist-clarification-answer]')).toHaveText(
      fullAnswer,
    )
    await expect(detailPanel.getByText('Read release-summary-post.md')).toBeVisible()
    await expect(
      detailPanel.getByText(
        'Post-reply triage response: 15 cases listed with priority download paths.',
      ),
    ).toBeVisible()

    // Expanding prior attempt's activity list reveals Run #1's tool call.
    await detailPanel.locator('[data-pact-specialist-prior-attempt] button').first().click()
    await expect(detailPanel.getByText('Read release-index-prior.json')).toBeVisible({
      timeout: 10_000,
    })

    // 3. Switching to @aide (no clarification) clears the clarification thread cleanly.
    await page
      .locator('[data-pact-fanout-row][data-pact-fanout-role="aide"] button')
      .first()
      .click()
    await expect(
      detailPanel.getByText('Aide verified master status without clarification.'),
    ).toBeVisible({
      timeout: 15_000,
    })
    await expect(detailPanel.locator('[data-pact-specialist-clarification-thread]')).toHaveCount(0)

    // 4. Switch live to zh-Hans and verify localized Silent Lead Q&A + SpecialistDetailPanel thread.
    await page.getByRole('button', { name: /^(?:Open settings|Settings\b)/u }).click()
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-Hans')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await page.getByRole('button', { name: '返回应用' }).click()

    await expect(page.locator('[data-pact-fanout-silent-qa-toggle]').first()).toContainText(
      'Lead 已静默答复（1）',
    )
    await page
      .locator('[data-pact-fanout-row][data-pact-fanout-role="triage"] button')
      .first()
      .click()
    await expect(
      detailPanel.locator('[data-pact-specialist-clarification-reply="lead"]'),
    ).toContainText('静默答复')
    await expect(detailPanel.locator('[data-pact-specialist-clarification-answer]')).toHaveText(
      fullAnswer,
    )
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

async function setLoopBreakerAppearance(
  page: Page,
  locale: 'en' | 'zh-Hans',
  theme: 'light' | 'dark',
): Promise<void> {
  await page.evaluate(
    `(async () => {
      await window.pact.updateLocaleSettings({ preference: ${JSON.stringify(locale)} })
      const cur = await window.pact.getAppearanceSettings()
      if (cur.ok) {
        await window.pact.updateAppearanceSettings({
          expectedRevision: cur.value.requested.revision,
          theme: ${JSON.stringify(theme)},
        })
      }
    })()`,
  )
  await expect(page.locator('html')).toHaveAttribute('lang', locale)
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
  await page.waitForTimeout(250)
}

test('two-tier loop breaker stays silent on routine command failures, renders lightweight mild strip that self-heals, and upgrades genuine loops to escalated/auto-paused controls', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'loop_breaker',
    claudeConversation: 'complete',
  })
  const gitDir = await fixture.createProjectDirectory('loop-breaker-e2e', true)
  await initGitCommit(gitDir)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Loop Breaker Project',
      directoryPath: gitDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Loop Breaker Session', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )
  } finally {
    db.close()
  }

  const shotDir = process.env.PACT_CAPTURE_LOOP_BREAKER_SHOTS
  const captureDockedShot = async (page: Page, name: string): Promise<void> => {
    if (!shotDir) return
    const dock = page.locator('.pact-conversation-input-dock').first()
    await expect(dock).toBeVisible({ timeout: 10_000 })
    await dock.screenshot({ path: join(shotDir, `${name}.png`) })
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Loop Breaker Session', exact: true }).click()

    const breakerBar = page.locator('[data-pact-loop-breaker]')

    // 1. R01: 4 distinct non-zero commands stay completely silent (zero bar shown).
    await sendPrompt(page, '@advisor [loop:distinct4]')
    await expect(page.locator('[data-pact-speaker="codex"]').first()).toBeVisible({
      timeout: 20_000,
    })
    await page.waitForTimeout(300)
    await expect(breakerBar).toHaveCount(0)
    await writeFile(join(gitDir, '.loop-distinct4-release'), 'go', 'utf8')
    await expect(page.getByText('Exploratory checks completed.')).toBeVisible({ timeout: 20_000 })
    await expect(breakerBar).toHaveCount(0)

    // 2. R02 & R03: 3 identical failed commands render Tier 1 lightweight mild strip (1 dismiss button only) and self-heal on recovery.
    await sendPrompt(page, '@advisor [loop:mild3-recover]')
    await expect(breakerBar).toBeVisible({ timeout: 20_000 })
    await expect(breakerBar).toHaveAttribute('data-pact-loop-breaker', 'warning')
    await expect(breakerBar).toHaveAttribute('data-pact-loop-breaker-tier', 'mild')
    await expect(breakerBar).toContainText('@advisor')
    await expect(breakerBar.locator('button')).toHaveCount(1)
    await expect(breakerBar.locator('[data-pact-breaker-ignore]')).toBeVisible()
    await expect(breakerBar.locator('[data-pact-breaker-auto-pause]')).toHaveCount(0)
    await expect(breakerBar.locator('[data-pact-breaker-stop]')).toHaveCount(0)
    await captureDockedShot(page, 'loop-breaker-tier1-en-light')
    if (shotDir) {
      await setLoopBreakerAppearance(page, 'zh-Hans', 'light')
      await expect(breakerBar).toContainText('同一操作连续失败（3 次）')
      await captureDockedShot(page, 'loop-breaker-tier1-zh-light')
      await setLoopBreakerAppearance(page, 'zh-Hans', 'dark')
      await captureDockedShot(page, 'loop-breaker-tier1-zh-dark')
      await setLoopBreakerAppearance(page, 'en', 'light')
    }

    await writeFile(join(gitDir, '.loop-mild3-release'), 'go', 'utf8')
    await expect(page.getByText('Recovered after mild command retry.')).toBeVisible({
      timeout: 20_000,
    })
    await expect(breakerBar).toHaveCount(0)

    // 3. R02, R04, R07: 5 identical failed commands render Tier 2A escalated dead-loop bar; enabling Auto-pause stops on step 6 into Tier 2B Auto-paused; dismissing returns focus to Composer.
    await sendPrompt(page, '@advisor [loop:escalate5-autopause]')
    await expect(breakerBar).toBeVisible({ timeout: 20_000 })
    await expect(breakerBar).toHaveAttribute('data-pact-loop-breaker', 'warning')
    await expect(breakerBar).toHaveAttribute('data-pact-loop-breaker-tier', 'escalated')
    await expect(breakerBar.locator('[data-pact-breaker-auto-pause]')).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    await expect(breakerBar.locator('[data-pact-breaker-stop]')).toBeVisible()
    await expect(breakerBar.locator('[data-pact-breaker-ignore]')).toBeVisible()
    await captureDockedShot(page, 'loop-breaker-tier2a-en-light')
    if (shotDir) {
      await setLoopBreakerAppearance(page, 'zh-Hans', 'light')
      await expect(breakerBar).toContainText('疑似陷入循环')
      await captureDockedShot(page, 'loop-breaker-tier2a-zh-light')
      await setLoopBreakerAppearance(page, 'zh-Hans', 'dark')
      await captureDockedShot(page, 'loop-breaker-tier2a-zh-dark')
      await setLoopBreakerAppearance(page, 'en', 'light')
    }

    // Turn Auto-pause ON (pure toggle, does not kill immediately) then advance step 6 to trigger graceful auto-pause.
    await breakerBar.locator('[data-pact-breaker-auto-pause]').click()
    await expect(breakerBar.locator('[data-pact-breaker-auto-pause]')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await writeFile(join(gitDir, '.loop-escalate-step6'), 'go', 'utf8')

    await expect(breakerBar).toHaveAttribute('data-pact-loop-breaker', 'paused_for_user', {
      timeout: 20_000,
    })
    await expect(breakerBar).toHaveAttribute('data-pact-loop-breaker-tier', 'paused')
    await expect(breakerBar).toContainText('Auto-paused')
    await expect(breakerBar.locator('[data-pact-breaker-stop]')).toHaveCount(0)
    await expect(breakerBar.locator('[data-pact-breaker-dismiss]')).toBeVisible()
    await captureDockedShot(page, 'loop-breaker-tier2b-en-light')
    if (shotDir) {
      await setLoopBreakerAppearance(page, 'zh-Hans', 'light')
      await expect(breakerBar).toContainText('已自动暂停')
      await captureDockedShot(page, 'loop-breaker-tier2b-zh-light')
      await setLoopBreakerAppearance(page, 'zh-Hans', 'dark')
      await captureDockedShot(page, 'loop-breaker-tier2b-zh-dark')
      await setLoopBreakerAppearance(page, 'en', 'light')
    }

    // Dismissing Tier 2B clears the bar and returns keyboard focus directly to the Composer.
    await breakerBar.locator('[data-pact-breaker-dismiss]').click()
    await expect(breakerBar).toHaveCount(0)
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await expect(composer).toBeFocused({ timeout: 5_000 })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('anchors a failed standalone specialist under its parent Lead hop and keeps later Lead footer on the latest changes card', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  const gitDir = await fixture.createProjectDirectory('standalone-specialist-anchor', true)
  await initGitCommit(gitDir)

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const rootUserMsgId = randomUUID()
  const lead1RunId = randomUUID()
  const lead1MsgId = randomUUID()
  const failedSpecRunId = randomUUID()
  const failedDelegationId = randomUUID()
  const lead2RunId = randomUUID()
  const lead2MsgId = randomUUID()
  const reviewerRole = {
    id: randomUUID(),
    slug: 'reviewer',
    isBuiltin: false,
    displayName: 'Stage Reviewer',
    specialty: 'Independent read-only reviewer',
    capability: 'read_only' as const,
    agentId: 'agy' as const,
    model: null,
    effort: null,
    speed: 'native' as const,
    instructions: '',
    writeScope: [] as string[],
    position: 1,
  }
  const baseMs = Date.UTC(2027, 0, 2, 10, 50, 0)
  const iso = (seconds: number): string => new Date(baseMs + seconds * 1000).toISOString()

  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Anchor Regression Project',
      directoryPath: gitDir,
      kind: 'git',
      createdAt: iso(0),
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Standalone Anchor Regression', createdAt: iso(0) },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex'), reviewerRole],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )

    db.drizzle
      .insert(conversationMessages)
      .values({
        id: rootUserMsgId,
        sessionId,
        role: 'user',
        content: 'Run Phase 1 and verify the backoff guard.',
        state: 'complete',
        sequence: 1,
        createdAt: iso(1),
        updatedAt: iso(1),
      })
      .run()

    // Lead 1 hop at 10:50:10 -> delegates standalone @reviewer that fails at 10:50:24 with zero assistant message.
    db.drizzle
      .insert(agentRuns)
      .values({
        id: lead1RunId,
        sessionId,
        userMessageId: rootUserMsgId,
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        contextMode: 'incremental_handoff',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        nativeSessionId: 'native-lead-anchor',
        nativeTurnId: 'turn-lead-1',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt: iso(5),
        updatedAt: iso(15),
      })
      .run()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: lead1MsgId,
        sessionId,
        runId: lead1RunId,
        replyToMessageId: rootUserMsgId,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        content: 'Lead hop 1 delegated Phase 1 review.',
        state: 'complete',
        sequence: 2,
        createdAt: iso(10),
        updatedAt: iso(15),
      })
      .run()

    db.drizzle
      .insert(agentRuns)
      .values({
        id: failedSpecRunId,
        sessionId,
        userMessageId: rootUserMsgId,
        agentId: 'agy',
        roleId: reviewerRole.id,
        roleSlug: reviewerRole.slug,
        roleDisplayName: reviewerRole.displayName,
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        contextMode: 'clean_brief',
        delegationId: failedDelegationId,
        runPurpose: 'delegated_specialist',
        status: 'failed',
        attemptCount: 1,
        settingsRevision: 1,
        failureKind: 'transient_transport',
        failureMessage: 'Connection to the Agent was interrupted.',
        nativeEffectsState: 'settled',
        dispatchPhase: 'not_sent',
        createdAt: iso(16),
        updatedAt: iso(25),
      })
      .run()
    db.drizzle
      .insert(roleDelegations)
      .values({
        id: failedDelegationId,
        sessionId,
        rootUserMessageId: rootUserMsgId,
        parentRunId: lead1RunId,
        nativeCallId: 'anchor-failed-reviewer',
        turnSequenceOrdinal: 1,
        targetRoleId: reviewerRole.id,
        targetRoleSlug: reviewerRole.slug,
        targetRoleDisplayName: reviewerRole.displayName,
        targetRoleRevision: 1,
        targetAgentId: 'agy',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        rolePersistence: 'ephemeral_cold',
        contextMode: 'clean_brief',
        goal: 'Independent Phase 1 stage review: single-instance reusable AGY identity worker lifecycle',
        doneCriteria: 'Review completed',
        status: 'failed',
        specialistRunId: failedSpecRunId,
        createdAt: iso(16),
        updatedAt: iso(25),
      })
      .run()

    // Lead 2 hop much later (same rootUserMessageId) with reply + workspaceChanges card.
    db.drizzle
      .insert(agentRuns)
      .values({
        id: lead2RunId,
        sessionId,
        userMessageId: rootUserMsgId,
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        contextMode: 'incremental_handoff',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        nativeSessionId: 'native-lead-anchor',
        nativeTurnId: 'turn-lead-2',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt: iso(6000),
        updatedAt: iso(6120),
      })
      .run()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: lead2MsgId,
        sessionId,
        runId: lead2RunId,
        replyToMessageId: rootUserMsgId,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        content: 'Lead hop 2 strengthened backoff guard and verified all tests.',
        state: 'complete',
        sequence: 3,
        createdAt: iso(6100),
        updatedAt: iso(6120),
      })
      .run()

    const beforeContent = '# Delegation fixture\n'
    const afterContent = '# Delegation fixture\nupdated\n'
    const changeSet = db.workspaceChangesRepository.begin({
      runId: lead2RunId,
      sessionId,
      projectId,
      agentId: 'claude',
      root: gitDir,
      preCheckpointId: null,
      preTreeOid: null,
    })
    const settled = db.workspaceChangesRepository.settle({
      id: changeSet.id,
      postCheckpointId: null,
      postTreeOid: null,
      files: [
        {
          path: 'README.md',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: null,
          afterBlobOid: null,
          before: {
            hash: createHash('sha256').update(beforeContent).digest('hex'),
            bytes: Buffer.byteLength(beforeContent),
            mode: 0o100644,
          },
          after: {
            hash: createHash('sha256').update(afterContent).digest('hex'),
            bytes: Buffer.byteLength(afterContent),
            mode: 0o100644,
          },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
      ],
    })
    db.conversationRepository.recordWorkspaceChanges(settled)

    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId,
        agentId: 'claude',
        roleId: 'lead',
        nativeSessionId: 'native-lead-anchor',
        bindingGeneration: 1,
        state: 'active',
        continuationState: 'ready',
        lastRunId: lead2RunId,
        updatedAt: iso(6120),
      })
      .run()
  } finally {
    db.close()
  }

  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Standalone Anchor Regression', exact: true }).click()

    const lead1Article = page.locator(`article[data-pact-message-id="${lead1MsgId}"]`)
    const failedSpecRow = page.locator(`[data-pact-specialist-row="${failedSpecRunId}"]`)
    const lead2Article = page.locator(`article[data-pact-message-id="${lead2MsgId}"]`)
    const lead2ChangesArticle = page.locator(`article[data-pact-change-run-id="${lead2RunId}"]`)

    const assertOrderAndFooter = async (): Promise<void> => {
      await expect(lead1Article).toBeVisible({ timeout: 20_000 })
      await expect(failedSpecRow).toBeVisible({ timeout: 20_000 })
      await expect(lead2Article).toBeVisible({ timeout: 20_000 })
      await expect(lead2ChangesArticle).toBeVisible({ timeout: 20_000 })

      const [lead1Box, failedBox, lead2Box, changesBox] = await Promise.all([
        lead1Article.boundingBox(),
        failedSpecRow.boundingBox(),
        lead2Article.boundingBox(),
        lead2ChangesArticle.boundingBox(),
      ])
      expect(lead1Box && failedBox && lead2Box && changesBox).toBeTruthy()
      // Exact visual order: Lead 1 -> failed standalone @reviewer -> Lead 2 -> Lead 2 changes card.
      expect(failedBox!.y).toBeGreaterThan(lead1Box!.y)
      expect(lead2Box!.y).toBeGreaterThan(failedBox!.y)
      expect(changesBox!.y).toBeGreaterThan(lead2Box!.y)

      // Lead 2's footer stays attached to Lead 2's changes card (never hijacked by older @reviewer).
      await expect(lead2ChangesArticle.locator('[data-pact-message-actions]')).toHaveCount(1)
      await expect(lead2Article.locator('[data-pact-message-actions]')).toHaveCount(0)
      const failedListItem = failedSpecRow.locator('xpath=ancestor::li[1]')
      await expect(failedListItem.locator('[data-pact-message-actions]')).toHaveCount(0)
    }

    await assertOrderAndFooter()

    // Re-verify in zh-Hans locale as well.
    await setLoopBreakerAppearance(page, 'zh-Hans', 'light')
    await assertOrderAndFooter()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
