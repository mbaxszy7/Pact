import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  collaborationTaskSchema,
  defaultBuiltInAdvisorRole,
  type DefaultSessionSettings,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRuns,
  collaborationTasks,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const execFileAsync = promisify(execFile)

async function addProjectViaDialog(
  fixture: RuntimeFixture,
  app: ElectronApplication,
  window: Page,
  name: string,
): Promise<string> {
  const directory = await fixture.createProjectDirectory(name)
  await app.evaluate(({ dialog }, directoryPath) => {
    Reflect.set(dialog, 'showOpenDialog', async () => ({
      canceled: false,
      filePaths: [directoryPath],
    }))
  }, directory)
  await window.getByRole('button', { name: 'Add project', exact: true }).click()
  const projectRow = window.getByRole('button', { name: `Collapse Project ${name}`, exact: true })
  await expect(projectRow).toBeVisible()
  await expect(projectRow).toHaveText(name)
  return directory
}

test('adds, collapses, archives, restores, and re-adds Projects and Sessions across cold restart', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    app = await fixture.launch()
    let window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Start with a project' })).toBeVisible()

    const firstDir = await addProjectViaDialog(fixture, app, window, 'project-alpha')
    await addProjectViaDialog(fixture, app, window, 'project-beta')

    // Collapse & expand project row cleanly.
    const alphaRow = window.getByRole('button', {
      name: /^(?:Collapse|Expand) Project project-alpha$/,
    })
    await alphaRow.click()
    await expect(alphaRow).toHaveAttribute('aria-expanded', 'false')
    await alphaRow.click()
    await expect(alphaRow).toHaveAttribute('aria-expanded', 'true')

    // Create a Session in project-beta while preserving project context (hover reveals row actions).
    await window.getByRole('button', { name: 'Collapse Project project-beta', exact: true }).hover()
    await window.getByRole('button', { name: 'New Session in project-beta' }).click()
    await expect(window.getByText(/Session in project-beta/)).toBeVisible()
    await window.getByRole('button', { name: 'Create Session' }).click()
    await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()

    // Pin session from session actions menu and confirm pin state survives cold restart.
    const sessionRow = window.getByRole('button', { name: 'New session', exact: true })
    await expect(
      sessionRow.locator('.lucide-message-square, .lucide-git-branch, .lucide-pin'),
    ).toHaveCount(0)
    await sessionRow.hover()
    await window.getByRole('button', { name: 'Session New session actions', exact: true }).click()
    await window.getByRole('menuitem', { name: 'Pin', exact: true }).click()

    await quitPact(app)
    app = await fixture.launch()
    window = await app.firstWindow()
    const restoredSession = window.getByRole('button', { name: 'New session', exact: true })
    await expect(restoredSession).toBeVisible()
    await expect(restoredSession.locator('.lucide-pin')).toHaveCount(1)
    await expect(restoredSession.locator('.lucide-message-square, .lucide-git-branch')).toHaveCount(
      0,
    )
    await restoredSession.hover()
    await window.getByRole('button', { name: 'Session New session actions', exact: true }).click()
    await expect(window.getByRole('menuitem', { name: 'Unpin', exact: true })).toBeVisible()
    await window.keyboard.press('Escape')
    await restoredSession.click()
    await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()

    // Archive Session and undo via archive notice.
    await restoredSession.hover()
    await window.getByRole('button', { name: 'Archive Session New session' }).click()
    await expect(restoredSession).toHaveCount(0)
    const archiveNotice = window.getByRole('region', { name: 'Archive results', exact: true })
    await expect(archiveNotice).toBeVisible()
    await archiveNotice.getByRole('button', { name: 'View', exact: true }).click()
    await archiveNotice
      .getByRole('button', { name: 'Undo archive of New session', exact: true })
      .click()
    await expect(window.getByRole('button', { name: 'New session', exact: true })).toBeVisible()

    // Archive project-alpha, undo, archive again, and re-add from same directory.
    const alphaRestored = window.getByRole('button', {
      name: 'Collapse Project project-alpha',
      exact: true,
    })
    const alphaMenuTrigger = window.getByRole('button', {
      name: 'Project project-alpha actions',
      exact: true,
    })
    await alphaRestored.hover()
    await alphaMenuTrigger.click()
    await window.getByRole('menuitem', { name: 'Archive Project', exact: true }).click()
    await expect(alphaRestored).toHaveCount(0)
    await archiveNotice.getByRole('button', { name: 'View', exact: true }).click()
    await archiveNotice
      .getByRole('button', { name: 'Undo archive of project-alpha', exact: true })
      .click()
    await expect(alphaRestored).toBeVisible()

    await alphaRestored.hover()
    await alphaMenuTrigger.click()
    await window.getByRole('menuitem', { name: 'Archive Project', exact: true }).click()
    await window.getByRole('button', { name: 'Dismiss completed archive results' }).click()
    await app.evaluate(({ dialog }, directoryPath) => {
      Reflect.set(dialog, 'showOpenDialog', async () => ({
        canceled: false,
        filePaths: [directoryPath],
      }))
    }, firstDir)
    await window.getByRole('button', { name: 'Add project', exact: true }).click()
    await expect(alphaRestored).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('global workspace search locates sessions and historical messages across projects via Cmd/Ctrl+K', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('search-workspace', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const targetSessionId = randomUUID()
    const otherSessionId = randomUUID()
    const now = new Date().toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Search Workspace',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: now,
      })
      const settings = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }
      db.sessionRepository.create(
        { id: targetSessionId, projectId, title: 'Auth Token Audit', createdAt: now },
        settings,
      )
      db.sessionRepository.create(
        { id: otherSessionId, projectId, title: 'Landing Page Polish', createdAt: now },
        settings,
      )
      const started = db.conversationRepository.beginRun({
        sessionId: targetSessionId,
        clientMessageId: randomUUID(),
        content: 'Investigate X25519 handshake nonce replay window',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      db.conversationRepository.applyEvent(targetSessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: 'search-turn-1',
        outputId: 'search-out-1',
        text: 'Confirmed unique-token-94721 replay window guard is enforced.',
      })
      db.conversationRepository.applyEvent(targetSessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'search-turn-1',
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(started.run.id, 'settled')
    } finally {
      db.close()
    }

    app = await fixture.launch()
    const window = await app.firstWindow()
    await window.getByRole('button', { name: 'Landing Page Polish', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Landing Page Polish' })).toBeVisible()

    // Open global search using keyboard shortcut (focus main window first so macOS Electron receives Cmd+K)
    // and jump straight to the matching message in the other session.
    await window.bringToFront()
    await window.getByRole('heading', { name: 'Landing Page Polish' }).click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    const searchInput = window.getByRole('combobox', {
      name: 'Search sessions, messages, or files',
    })
    await expect(searchInput).toBeVisible()
    await searchInput.fill('unique-token-94721')

    const resultsList = window.getByLabel('Search results')
    await expect(resultsList).toContainText('unique-token-94721', { timeout: 15_000 })
    await resultsList.getByRole('option').first().click()

    await expect(window.getByRole('heading', { name: 'Auth Token Audit' })).toBeVisible()
    await expect(
      window.getByText('Confirmed unique-token-94721 replay window guard is enforced.'),
    ).toBeVisible()
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('enforces >5 active session Load more threshold across create/archive and isolates Session settings errors from the sidebar footer', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('pact-public', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const retiringSessionId = randomUUID()
    const coderRoleId = randomUUID()
    const baseMs = Date.parse('2026-12-20T01:00:00.000Z')
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Pact-public',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: new Date(baseMs).toISOString(),
      })
      const baseSettings = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }
      const retiringSettings = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: coderRoleId,
            slug: 'coder',
            isBuiltin: false,
            displayName: 'Coder',
            specialty: 'Implements code changes',
            capability: 'read_only' as const,
            agentId: 'claude' as const,
            model: null,
            effort: null,
            speed: 'native' as const,
            instructions: '',
            writeScope: [],
            position: 1,
          },
        ],
      }

      // Seed 3 active sessions + 2 archived sessions (active count = 3 <= 5).
      db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: 'Archive Flash Fix',
          createdAt: new Date(baseMs + 1000).toISOString(),
        },
        baseSettings,
      )
      db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: 'Lead Read-Only During Active Role',
          createdAt: new Date(baseMs + 2000).toISOString(),
        },
        baseSettings,
      )
      db.sessionRepository.create(
        {
          id: retiringSessionId,
          projectId,
          title: 'Retiring Role Session',
          createdAt: new Date(baseMs + 3000).toISOString(),
        },
        retiringSettings,
      )
      for (let i = 1; i <= 2; i++) {
        const archived = db.sessionRepository.create(
          {
            id: randomUUID(),
            projectId,
            title: `Archived Session ${i}`,
            createdAt: new Date(baseMs + (10 + i) * 1000).toISOString(),
          },
          baseSettings,
        )
        db.sessionRepository.archive(archived.session.id)
      }

      // Leave an unsettled @coder delegation run so removing @coder in Session settings triggers the real retiring-role error.
      const parentRun = db.conversationRepository.beginRun({
        sessionId: retiringSessionId,
        clientMessageId: randomUUID(),
        content: 'Delegate to coder',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      const enqueued = db.conversationRepository.enqueueRoleDelegation({
        sessionId: retiringSessionId,
        parentRunId: parentRun.run.id,
        rootUserMessageId: parentRun.run.userMessageId,
        roleSlug: 'coder',
        nativeCallId: 'coder-call-1',
        goal: 'Run coder task',
        doneCriteria: 'Done',
      })
      if (!enqueued.ok) throw new Error(`Failed to enqueue coder delegation: ${enqueued.code}`)
      db.conversationRepository.applyEvent(retiringSessionId, parentRun.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'lead-turn-1',
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(parentRun.run.id, 'settled')
      const spec = db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: enqueued.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!spec.ok) throw new Error(`Failed to start coder run: ${spec.reason}`)
      db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          nativeEffectsState: 'unknown',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
        })
        .run()
    } finally {
      db.close()
    }

    app = await fixture.launch()
    let window = await app.firstWindow()
    let nav = window.getByRole('navigation', { name: 'Projects and Sessions' })
    let loadMoreBtn = nav.getByRole('button', { name: 'Load more Sessions in Pact-public' })

    // 3 active sessions (+ 2 archived): zero Load more.
    await expect(
      nav.getByRole('button', { name: 'Retiring Role Session', exact: true }),
    ).toBeVisible()
    await expect(nav.getByRole('button', { name: 'Archive Flash Fix', exact: true })).toBeVisible()
    await expect(loadMoreBtn).toHaveCount(0)

    const createSessionInProject = async (): Promise<void> => {
      await nav.getByRole('button', { name: 'Collapse Project Pact-public', exact: true }).hover()
      await nav.getByRole('button', { name: 'New Session in Pact-public' }).click()
      await window.getByRole('button', { name: 'Create Session' }).click()
      await expect(window.getByRole('heading', { name: 'New session' })).toBeVisible()
    }

    // 4th and 5th active sessions (triggering locateSessionNavigation on the newest session):
    // must keep all 4 then all 5 sessions visible with ZERO Load more Sessions!
    await createSessionInProject()
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(4)
    await expect(loadMoreBtn).toHaveCount(0)

    await createSessionInProject()
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(5)
    await expect(loadMoreBtn).toHaveCount(0)

    // 6th active session created in-place stays visible (zero jarring collapse);
    // after a cold restart (> 5 active sessions in DB), page 1 shows 5 + Load more Sessions!
    await createSessionInProject()
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(6)
    await expect(loadMoreBtn).toHaveCount(0)

    await quitPact(app)
    app = await fixture.launch()
    window = await app.firstWindow()
    nav = window.getByRole('navigation', { name: 'Projects and Sessions' })
    loadMoreBtn = nav.getByRole('button', { name: 'Load more Sessions in Pact-public' })
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(5)
    await expect(loadMoreBtn).toBeVisible()

    // Archive 1 session back to 5 active sessions: Load more Sessions disappears cleanly!
    const newestSession = nav.locator('li[data-session-menu]').first()
    await newestSession.hover()
    await newestSession.getByRole('button', { name: /^Archive Session /u }).click()
    await expect(loadMoreBtn).toHaveCount(0, { timeout: 15_000 })
    await expect(nav.locator('li[data-session-menu]')).toHaveCount(5)

    // Trigger real Session settings retiring-role error: right drawer shows error, left sidebar footer has ZERO alerts!
    await nav.getByRole('button', { name: 'Retiring Role Session', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Retiring Role Session' })).toBeVisible()
    await window.getByRole('button', { name: 'Session settings', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Session settings' })).toBeVisible()

    await window.getByRole('button', { name: 'Remove @coder', exact: true }).click()
    await window.getByRole('button', { name: 'Save changes', exact: true }).click()

    await expect(
      window.getByText(/retiring role.*background effects.*settle before replacing it/iu),
    ).toBeVisible({ timeout: 15_000 })
    // Left sidebar must remain completely clean (zero alerts, zero "Retry loading Sessions").
    await expect(nav.locator('..').getByRole('alert')).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'Retry loading Sessions' })).toHaveCount(0)

    // Closing Session settings clears settingsError cleanly.
    await window.getByRole('button', { name: 'Close Session settings', exact: true }).click()
    await window.getByRole('button', { name: 'Session settings', exact: true }).click()
    await expect(
      window.getByText(/retiring role.*background effects.*settle before replacing it/iu),
    ).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('references past conversations across projects via @ -> Conversations with keyboard navigation, preview, send, and jump', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'complete',
  })
  let app: ElectronApplication | undefined
  try {
    const pactDir = await fixture.createProjectDirectory('Pact-Mentions')
    const billingDir = await fixture.createProjectDirectory('Billing-Mentions')

    // Seed workspace files (one modified tracked file `M` and one untracked added file `A`)
    // to exercise the @ -> Files Level-2 submenu and inline @query quick-hits.
    await mkdir(join(pactDir, 'src'), { recursive: true })
    await writeFile(join(pactDir, 'src', 'oauth-pkce.ts'), 'export const oauth = 1\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: pactDir })
    await execFileAsync('git', ['commit', '-m', 'seed'], {
      cwd: pactDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Pact Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Pact Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    await writeFile(join(pactDir, 'src', 'oauth-pkce.ts'), 'export const oauth = 2\n', 'utf8')
    await writeFile(join(pactDir, 'src', 'stripe-webhook.ts'), 'export const stripe = 1\n', 'utf8')

    const pactProjectId = randomUUID()
    const billingProjectId = randomUUID()
    const activeSessionId = randomUUID()
    const refAuthSessionId = randomUUID()
    const refStripeSessionId = randomUUID()
    const archivedSessionId = randomUUID()
    let sideChatSessionId = ''

    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      const settings: DefaultSessionSettings = {
        lead: {
          agentId: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          capability: 'write',
          speed: 'native',
          instructions: '',
        },
        roles: [defaultBuiltInAdvisorRole('codex')],
        permissionMode: 'ask',
      }
      const nowIso = new Date().toISOString()
      const earlierIso = new Date(Date.now() - 10 * 60_000).toISOString()
      db.projectCatalogRepository.add({
        id: pactProjectId,
        name: 'Pact-Mentions',
        directoryPath: pactDir,
        kind: 'git',
        createdAt: earlierIso,
      })
      db.projectCatalogRepository.add({
        id: billingProjectId,
        name: 'Billing-Mentions',
        directoryPath: billingDir,
        kind: 'git',
        createdAt: earlierIso,
      })
      for (const [id, projectId, title, ts] of [
        [activeSessionId, pactProjectId, 'Active Mention Session', nowIso],
        [refAuthSessionId, pactProjectId, 'OAuth PKCE Refresh Flow', earlierIso],
        [archivedSessionId, pactProjectId, 'Archived OAuth Session', earlierIso],
        [refStripeSessionId, billingProjectId, 'Stripe Webhook Idempotency', earlierIso],
      ] as const) {
        db.sessionRepository.create(
          { id, projectId, title, createdAt: ts },
          settings,
          null,
          undefined,
          undefined,
          { titleSource: 'user' },
        )
      }

      const seedMsgs = (
        sessionId: string,
        msgs: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>,
      ): string[] => {
        const ids: string[] = []
        msgs.forEach((item, index) => {
          if (index === 0 && item.role === 'user') {
            const begun = db.conversationRepository.beginRun({
              sessionId,
              clientMessageId: randomUUID(),
              content: item.content,
              agentId: 'claude',
              route: { type: 'primary' },
              expectedCommentsRevision: 0,
              commentIds: [],
              settingsRevision: 1,
              model: 'claude-sonnet-4-6',
              effort: 'medium',
            })
            ids.push(begun.run.userMessageId)
            db.conversationRepository.applyEvent(sessionId, begun.run.id, {
              type: 'turn.completed',
              outcome: 'completed',
              agentId: 'claude',
              turnId: begun.run.id,
            })
            return
          }
          const id = randomUUID()
          ids.push(id)
          db.drizzle
            .insert(conversationMessages)
            .values({
              id,
              sessionId,
              isVisible: true,
              role: item.role,
              agentId: item.role === 'assistant' ? 'claude' : null,
              roleId: item.role === 'assistant' ? 'lead' : null,
              roleDisplayName: item.role === 'assistant' ? 'Lead' : null,
              content: item.content,
              state: 'complete',
              sequence: index + 10,
              createdAt: earlierIso,
              updatedAt: earlierIso,
            })
            .run()
        })
        return ids
      }

      const authMsgIds = seedMsgs(refAuthSessionId, [
        { role: 'user', content: 'Review OAuth PKCE refresh lock strategy.' },
        { role: 'assistant', content: 'Single-flight lock in Main with 90s preemptive window.' },
      ])
      seedMsgs(archivedSessionId, [{ role: 'user', content: 'Archived OAuth context.' }])
      seedMsgs(refStripeSessionId, [
        { role: 'user', content: 'Ensure Stripe webhook signature verification & idempotency.' },
        { role: 'assistant', content: 'Added unique event.id index and 5-attempt retry queue.' },
      ])

      // Seed a Side-Chat with history to ensure it never appears in Conversations mentions.
      const sideChatReceipt = db.conversationRepository.createSideChat({
        origin: 'btw',
        operationId: randomUUID(),
        parentSessionId: activeSessionId,
        initialTitleHint: 'Excluded Side-Chat Thread',
      })
      sideChatSessionId = sideChatReceipt.sideChat.id
      seedMsgs(sideChatSessionId, [{ role: 'user', content: 'Side-chat scratchpad' }])

      db.sessionRepository.archive(archivedSessionId)

      // Seed Plan v2 on refAuthSessionId.
      const planDocId = randomUUID()
      const planRunId = randomUUID()
      const planText = '## OAuth PKCE Plan\n1. Single-flight refresh lock.\n2. Verify state.'
      const planBytes = Buffer.byteLength(planText, 'utf8')
      const planSha = createHash('sha256').update(planText).digest('hex')
      db.drizzle
        .insert(conversationBodyInputs)
        .values({
          id: planDocId,
          sessionId: refAuthSessionId,
          clientMessageId: authMsgIds[1]!,
          committedMessageId: authMsgIds[1]!,
          ownerKey: 'plan-owner',
          purpose: 'collaboration',
          bytes: planBytes,
          chars: planText.length,
          parts: 1,
          sealed: true,
          hash: planSha,
          createdAt: earlierIso,
          updatedAt: earlierIso,
        })
        .run()
      db.drizzle
        .insert(conversationBodyParts)
        .values({ inputId: planDocId, offset: 0, text: planText, endBytes: planBytes })
        .run()
      const planTask = collaborationTaskSchema.parse({
        protocol: 'native-workflow-v1',
        id: randomUUID(),
        sessionId: refAuthSessionId,
        kind: 'plan',
        stage: 'plan',
        status: 'complete',
        task: 'OAuth PKCE plan',
        taskMessageId: authMsgIds[1]!,
        revision: 2,
        inputSequence: 2,
        handledInputSequence: 2,
        owner: 'claude',
        reviewer: 'codex',
        actor: 'claude',
        automation: 'paused',
        runId: planRunId,
        planVersion: 2,
        planReference: {
          version: 2,
          sourceRunId: planRunId,
          sourceMessageId: authMsgIds[1]!,
          document: { id: planDocId, bytes: planBytes, chars: planText.length, sha256: planSha },
        },
        discussionRounds: 1,
        reviewCycles: 1,
        repairAttempts: 0,
      })
      db.drizzle
        .insert(collaborationTasks)
        .values({
          id: planTask.id,
          sessionId: refAuthSessionId,
          stateJson: JSON.stringify(planTask),
          ledgerRevision: 2,
          inputSequence: 2,
          processedWatermark: 2,
          active: false,
          updatedAt: earlierIso,
        })
        .run()

      for (let i = 0; i < 10; i += 1) {
        if (db.searchRepository.runBackfillBatch({ maxRows: 500 }).done) break
      }
    } finally {
      db.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const window = await app.firstWindow()
    const nav = window.getByRole('navigation', { name: 'Projects and Sessions' })
    await nav.getByRole('button', { name: 'Active Mention Session', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Active Mention Session' })).toBeVisible()

    const editor = window.locator('[contenteditable="true"]').first()
    await editor.click()
    await window.keyboard.type('@')

    const filesCategory = window.locator('[data-mention-category="files"]')
    const conversationsCategory = window.locator('[data-mention-category="conversations"]')
    await expect(filesCategory).toBeVisible()
    await expect(conversationsCategory).toBeVisible()
    // Bare `@` must NOT render a flat list of workspace files.
    await expect(window.locator('[data-mention-file]')).toHaveCount(0)

    // Navigate with keyboard to Files and enter Level-2 via Enter.
    const selectCategoryByKeyboard = async (
      category: ReturnType<Page['locator']>,
      remaining: number,
    ): Promise<void> => {
      if (remaining <= 0) return
      if ((await category.getAttribute('aria-selected')) === 'true') return
      await window.keyboard.press('ArrowDown')
      await selectCategoryByKeyboard(category, remaining - 1)
    }
    await selectCategoryByKeyboard(filesCategory, 6)
    await expect(filesCategory).toHaveAttribute('aria-selected', 'true')
    await window.keyboard.press('Enter')

    const filesInput = window.locator('[data-pact-mention-files-input]')
    await expect(filesInput).toBeFocused()
    await expect(window.locator('[data-pact-mention-files-count]')).toHaveText('0/12')
    await expect(window.locator('[data-mention-file="src/oauth-pkce.ts"]')).toBeVisible()
    await expect(window.locator('[data-mention-file="src/stripe-webhook.ts"]')).toBeVisible()

    // Backspace on empty Files search input returns to Level-1 with Files selected.
    await window.keyboard.press('Backspace')
    expect(await editor.evaluate((element) => document.activeElement === element)).toBe(true)
    await expect(filesInput).toBeHidden()
    await expect(filesCategory).toBeVisible()
    await expect(filesCategory).toHaveAttribute('aria-selected', 'true')

    // Re-enter Files Level-2, filter by "oauth", and insert @src/oauth-pkce.ts.
    await window.keyboard.press('Enter')
    await expect(filesInput).toBeFocused()
    await filesInput.fill('oauth')
    await expect(window.locator('[data-mention-file="src/stripe-webhook.ts"]')).toHaveCount(0)
    await expect(window.locator('[data-mention-file="src/oauth-pkce.ts"]')).toBeVisible()
    await window.keyboard.press('Enter')
    await expect(editor).toContainText('@oauth-pkce.ts')

    // Reopen bare `@` to verify 1/12 badge on Files, then type inline `@stripe` quick-hit.
    await window.keyboard.type('@')
    await expect(filesCategory).toContainText('1/12')
    await window.keyboard.type('stripe')
    await expect(window.locator('[data-mention-file="src/stripe-webhook.ts"]')).toBeVisible()

    // Reset editor cleanly before testing @ -> Conversations.
    await editor.click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')
    await window.keyboard.press('Backspace')
    await window.keyboard.type('@')
    await expect(conversationsCategory).toBeVisible()

    // Navigate with keyboard to Conversations and enter Level-2 via Enter.
    await selectCategoryByKeyboard(conversationsCategory, 6)
    await expect(conversationsCategory).toHaveAttribute('aria-selected', 'true')
    await window.keyboard.press('Enter')

    const searchInput = window.locator('[data-pact-mention-conversations-input]')
    await expect(searchInput).toBeFocused()
    await expect(window.locator(`[data-mention-conversation="${refAuthSessionId}"]`)).toBeVisible()
    await expect(
      window.locator(`[data-mention-conversation="${refStripeSessionId}"]`),
    ).toBeVisible()
    // Self, archived session, and Side-Chat must never appear.
    await expect(window.locator(`[data-mention-conversation="${activeSessionId}"]`)).toHaveCount(0)
    await expect(window.locator(`[data-mention-conversation="${archivedSessionId}"]`)).toHaveCount(
      0,
    )
    await expect(window.locator(`[data-mention-conversation="${sideChatSessionId}"]`)).toHaveCount(
      0,
    )

    // Attach current-project session via Enter.
    await window.keyboard.press('Enter')
    await expect(
      window.locator(`[data-pact-conversation-chip="${refAuthSessionId}"]`),
    ).toBeVisible()

    // Reopen @ -> Conversations, search "Stripe", and attach cross-project session.
    await window.keyboard.type('@')
    await expect(conversationsCategory).toBeVisible()
    await conversationsCategory.click()
    await expect(searchInput).toBeFocused()
    await searchInput.fill('Stripe')
    await expect(window.locator(`[data-mention-conversation="${refAuthSessionId}"]`)).toHaveCount(0)
    await expect(
      window.locator(`[data-mention-conversation="${refStripeSessionId}"]`),
    ).toBeVisible()
    await window.keyboard.press('Enter')
    await expect(
      window.locator(`[data-pact-conversation-chip="${refStripeSessionId}"]`),
    ).toBeVisible()

    // Open lazy preview popover for the current-project chip and verify Plan v2 + excerpt.
    await window
      .locator(`[data-pact-conversation-chip="${refAuthSessionId}"] button`)
      .first()
      .click()
    const preview = window.locator('[data-pact-conversation-preview]')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText('Plan v2')
    await expect(preview).toContainText('OAuth PKCE Plan')
    await window.keyboard.press('Escape')
    await expect(preview).toHaveCount(0)

    // Verify outside-click dismiss of Level-2 does NOT steal focus back to ComposerEditor (Finding 3).
    await editor.click()
    await window.keyboard.type('@')
    await conversationsCategory.click()
    await expect(searchInput).toBeFocused()
    await window
      .getByRole('button', { name: /Search/u })
      .first()
      .click()
    await expect(searchInput).not.toBeVisible()
    await expect(editor).not.toBeFocused()
    await window.keyboard.press('Escape')

    // Send a message with both referenced conversations and verify sent cards + cross-project jump.
    await editor.click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')
    await window.keyboard.press('Backspace')
    await window.keyboard.type('Compare both sessions for invariants.')
    await window.getByRole('button', { name: 'Send message', exact: true }).click()

    const sentCards = window.locator('[data-pact-sent-conversation-cards]')
    await expect(sentCards).toBeVisible({ timeout: 15_000 })

    // Hovering the active session row after send reflects the latest user prompt live outside <nav>.
    const activeMentionRow = nav.getByRole('button', {
      name: 'Active Mention Session',
      exact: true,
    })
    await activeMentionRow.hover()
    const hoverCard = window.locator('[data-pact-session-hover-card][data-open="true"]')
    await expect(hoverCard).toBeVisible({ timeout: 5_000 })
    const navBox = await nav.boundingBox()
    const cardBox = await hoverCard.boundingBox()
    expect(navBox).not.toBeNull()
    expect(cardBox).not.toBeNull()
    expect(cardBox!.x).toBeGreaterThanOrEqual(navBox!.x + navBox!.width + 6)
    await expect(hoverCard.locator('[data-pact-session-hover-prompt]')).toContainText(
      'Compare both sessions for invariants.',
    )
    await window.keyboard.press('Escape')
    await expect(hoverCard).toHaveCount(0)

    const sentAuthCard = window.locator(`[data-pact-sent-conversation-card="${refAuthSessionId}"]`)
    const sentStripeCard = window.locator(
      `[data-pact-sent-conversation-card="${refStripeSessionId}"]`,
    )
    await expect(sentAuthCard).toBeVisible()
    await expect(sentStripeCard).toBeVisible()

    // Expand the sent card and verify frozen Plan v2 content.
    await sentAuthCard.locator('button').first().click()
    await expect(
      window.locator(`[data-pact-sent-conversation-body="${refAuthSessionId}"]`),
    ).toContainText('OAuth PKCE Plan')

    // Click the cross-project jump button on the Billing-Mentions card and verify navigation succeeds.
    await sentStripeCard
      .getByRole('button', { name: /Open session: Stripe Webhook Idempotency/u })
      .click()
    await expect(window.getByRole('heading', { name: 'Stripe Webhook Idempotency' })).toBeVisible({
      timeout: 15_000,
    })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
