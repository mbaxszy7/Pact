import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../packages/contracts/src/index.js'
import {
  createQueueFixture,
  queueBodyHash,
} from '../../packages/persistence/src/conversation-queue.test-helper.js'
import { PactDatabase } from '../../packages/persistence/src/index.js'
import { roleDelegations } from '../../packages/persistence/src/schema/index.js'
import { quitPact } from './native-quit.js'
import { createRuntimeFixture, test } from './runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../packages/persistence/drizzle')

test(
  'Segmented Steer keeps chronological bubbles, independent Calm Work Logs, Comment navigation and returned draft across restart',
  { tag: '@ui' },
  async () => {
    const fixture = await createRuntimeFixture({ mode: 'ui' })
    let app: ElectronApplication | undefined
    try {
      const seeded = await createQueueFixture(
        fixture.databaseFile,
        await fixture.createProjectDirectory('steer-segmented', false),
      )
      const run = seeded.root()
      // Segment 0: reasoning + two consecutive reads (grouped) -> Initial response.
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'reasoning.summary.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        activityId: 'seg0-thought',
        text: 'Inspecting workspace boundaries before responding.',
      })
      for (const [id, title] of [
        ['seg0-read-1', 'Read src/a.ts'],
        ['seg0-read-2', 'Read src/b.ts'],
      ] as const) {
        seeded.repo.applyEvent(seeded.sessionId, run.id, {
          type: 'tool.started',
          agentId: 'codex',
          turnId: run.nativeTurnId,
          toolCallId: id,
          toolName: 'read_file',
          title,
        })
        seeded.repo.applyEvent(seeded.sessionId, run.id, {
          type: 'tool.completed',
          agentId: 'codex',
          turnId: run.nativeTurnId,
          toolCallId: id,
          toolName: 'read_file',
          title,
          outcome: 'completed',
        })
      }

      // Steer 1 -> freezes M1, starts segment 1 with a failed command + passing retry
      seeded.consume(run, 'First supplement')
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'tool.started',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 'seg1-cmd-fail',
        toolName: 'run_command',
        title: 'Run pnpm test:auth',
        detail: 'pnpm test:auth',
      })
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'tool.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 'seg1-cmd-fail',
        toolName: 'run_command',
        title: 'Run pnpm test:auth',
        detail: 'AssertionError: token expired',
        outcome: 'failed',
      })
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'tool.started',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 'seg1-cmd-ok',
        toolName: 'run_command',
        title: 'Run pnpm test:auth --fix',
      })
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'tool.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 'seg1-cmd-ok',
        toolName: 'run_command',
        title: 'Run pnpm test:auth --fix',
        outcome: 'completed',
      })
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        outputId: 'answer',
        text: 'Intermediate response.',
      })

      // Steer 2 -> freezes M2, starts segment 2 with one read + final cumulative completion
      seeded.consume(run, 'Second supplement')
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'tool.started',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 'read-scope',
        toolName: 'read',
        title: 'Read the supplied scope',
      })
      seeded.repo.applyEvent(seeded.sessionId, run.id, {
        type: 'tool.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 'read-scope',
        toolName: 'read',
        title: 'Read the supplied scope',
        outcome: 'completed',
      })
      seeded.finish(run)
      seeded.repo.recordNativeEffects(run.id, 'settled')

      const pageData = seeded.page()
      const m1Entry = pageData.messages.find(
        (entry) =>
          entry.kind === 'complete' &&
          entry.message.role === 'assistant' &&
          entry.message.segmentOrdinal === 0,
      )
      if (!m1Entry || m1Entry.kind !== 'complete') throw new Error('Frozen M1 segment missing')
      const sourceMessageId = m1Entry.message.id
      const sessionId = seeded.sessionId
      seeded.repo.saveCommentDraft({
        mode: 'create',
        sessionId,
        commentId: randomUUID(),
        expectedCommentsRevision: seeded.drafts().commentsRevision,
        body: 'Read the frozen source',
        anchor: {
          type: 'message',
          messageId: sourceMessageId,
          contentHash: queueBodyHash(m1Entry.message.content),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 7,
          quote: 'Initial',
        },
      })
      const returned = seeded.queue(run, 'Restore this returned message')
      seeded.repo.returnQueuedConversationMessage({ ...returned, phase: 'return' })
      seeded.repo.saveCommentDraft({
        mode: 'create',
        sessionId,
        commentId: randomUUID(),
        expectedCommentsRevision: seeded.drafts().commentsRevision,
        body: 'Navigate to the frozen source',
        anchor: {
          type: 'message',
          messageId: sourceMessageId,
          contentHash: queueBodyHash(m1Entry.message.content),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 7,
          quote: 'Initial',
        },
      })
      seeded.close()

      app = await fixture.launch()
      let page = await app.firstWindow()
      await page.getByRole('button', { name: 'Queue regression', exact: true }).click()

      // All 6 chronological segments remain visible with zero duplication and zero legacy badges
      const messages = page.locator('[data-pact-message-id]')
      await expect(messages).toHaveCount(6)
      await expect(messages.nth(0)).toContainText('Review scope.')
      await expect(messages.nth(1)).toContainText('Initial response.')
      await expect(messages.nth(2)).toContainText('First supplement')
      await expect(messages.nth(3)).toContainText('Intermediate response.')
      await expect(messages.nth(4)).toContainText('Second supplement')
      await expect(messages.nth(5)).toContainText('Full final response.')
      await expect(messages.nth(5)).not.toContainText('Initial response.')
      await expect(messages.nth(5)).not.toContainText('Intermediate response.')
      await expect(page.getByRole('button', { name: /^Earlier responses/u })).toHaveCount(0)
      await expect(page.getByText(/↳\s*Steer/u)).toHaveCount(0)
      await expect(page.getByText(/\(recovered\)/u)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)

      // Independent per-segment Calm Work Log toggles, all collapsed by default
      const seg0Toggle = page.locator('[data-pact-work-log-segment="0"] > button')
      const seg1Toggle = page.locator('[data-pact-work-log-segment="1"] > button')
      const seg2Toggle = page.locator('[data-pact-work-log-segment="2"] > button')
      await expect(seg0Toggle).toHaveText(/^Worked for \d+[sm].*2 steps$/u)
      await expect(seg1Toggle).toHaveText(/^Continued for \d+[sm].*2 steps$/u)
      await expect(seg1Toggle).not.toContainText(/failed|fixed/iu)
      await expect(seg2Toggle).toHaveText(/^Continued for \d+[sm].*1 step$/u)
      await expect(page.getByText('Read the supplied scope', { exact: true })).toHaveCount(0)

      // Expanding segment 0 groups consecutive reads while segment 2 remains collapsed
      await seg0Toggle.click()
      await expect(seg0Toggle).toHaveAttribute('aria-expanded', 'true')
      const readGroup = page.getByRole('button', { name: 'Read 2 files', exact: true })
      await expect(readGroup).toBeVisible()
      await readGroup.click()
      await expect(page.getByText('Read src/a.ts', { exact: true })).toBeVisible()
      await expect(page.getByText('Read src/b.ts', { exact: true })).toBeVisible()
      await expect(seg2Toggle).toHaveAttribute('aria-expanded', 'false')

      // Expanding segment 1 surfaces the failed command detail inline without any header red pill
      await seg1Toggle.click()
      await expect(page.locator('[data-pact-activity-status="failed"]')).toBeVisible()
      await expect(page.getByText('AssertionError: token expired', { exact: true })).toBeVisible()

      // Expanding and collapsing segment 2 via its footer Collapse button cleanly hides its steps
      await seg2Toggle.click()
      await expect(page.getByText('Read the supplied scope', { exact: true })).toBeVisible()
      const seg2Collapse = page
        .locator('[data-pact-work-log-segment="2"]')
        .getByRole('button', { name: 'Collapse work log', exact: true })
      await expect(seg2Collapse).toBeVisible()
      await seg2Collapse.click()
      await expect(seg2Toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(page.getByText('Read the supplied scope', { exact: true })).toHaveCount(0)

      // Comment navigation targets the live M1 segment directly (no snapshot view)
      await page.getByRole('button', { name: 'Return to Comment source', exact: true }).click()
      await expect(page.locator(`[data-pact-message-id="${sourceMessageId}"]`)).toContainText(
        'Initial response.',
      )
      await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)

      // Restoring returned queued input works and survives cold restart identically
      await page.getByRole('button', { name: 'Restore returned message', exact: true }).click()
      await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toHaveText(
        'Restore this returned message',
      )
      const receipt = await page.evaluate(async (id) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const history = await bridge.getConversation({ scope: 'messages', sessionId: id })
        const drafts = await bridge.getConversation({ scope: 'drafts', sessionId: id })
        if (
          !history.ok ||
          history.value.scope !== 'messages' ||
          !drafts.ok ||
          drafts.value.scope !== 'drafts'
        )
          throw new Error('Receipt read failed')
        return {
          returned: history.value.header.queue?.returnedInput,
          revision: drafts.value.commentsRevision,
          commentIds: drafts.value.comments.map((item) => item.id),
        }
      }, sessionId)
      expect(receipt.returned?.state).toBe('installed')
      expect(receipt.commentIds).toHaveLength(1)

      await quitPact(app, page)
      app = await fixture.launch()
      page = await app.firstWindow()
      await page.getByRole('button', { name: 'Queue regression', exact: true }).click()
      await expect(page.locator('[data-pact-message-id]')).toHaveCount(6)
      await expect(page.locator('[data-pact-work-log-segment="2"] > button')).toBeVisible()
      await page.getByRole('button', { name: 'Restore returned message', exact: true }).click()
      await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toHaveText(
        'Restore this returned message',
      )
      const restored = await page.evaluate(async (id) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const history = await bridge.getConversation({ scope: 'messages', sessionId: id })
        const drafts = await bridge.getConversation({ scope: 'drafts', sessionId: id })
        if (
          !history.ok ||
          history.value.scope !== 'messages' ||
          !drafts.ok ||
          drafts.value.scope !== 'drafts'
        )
          throw new Error('Cold receipt read failed')
        return {
          returned: history.value.header.queue?.returnedInput,
          revision: drafts.value.commentsRevision,
          commentIds: drafts.value.comments.map((item) => item.id),
        }
      }, sessionId)
      expect(restored).toEqual(receipt)
      await expect(
        page.getByRole('button', { name: 'Remove Comment draft', exact: true }),
      ).toHaveCount(1)
      await quitPact(app, page)
      app = undefined
    } finally {
      if (app) await app.evaluate(({ app: nativeApp }) => nativeApp.exit(1))
      await fixture.dispose()
    }
  },
)

test(
  'Post-steer Stop shows neutral Stopped tail with zero recovery warning while crash recovery shows amber Interrupted tail',
  { tag: '@ui' },
  async () => {
    const fixture = await createRuntimeFixture({ mode: 'ui' })
    let app: ElectronApplication | undefined
    try {
      const projectDir = await fixture.createProjectDirectory('steer-recovery', false)
      const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const stopSessionId = randomUUID()
      const crashSessionId = randomUUID()
      try {
        db.projectCatalogRepository.add({
          id: projectId,
          name: 'Steer Recovery',
          directoryPath: projectDir,
          kind: 'directory',
          createdAt: now,
        })
        const settings = {
          lead: { agentId: 'codex' as const, model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        }
        db.sessionRepository.create(
          { id: stopSessionId, projectId, title: 'Post-Steer User Stop', createdAt: now },
          settings,
        )
        db.sessionRepository.create(
          { id: crashSessionId, projectId, title: 'Post-Steer Crash Recovery', createdAt: now },
          settings,
        )

        const seedSteerBeforeM2 = (
          sessionId: string,
          steerText: string,
          mode: 'stop' | 'crash',
        ) => {
          const repo = db.conversationRepository
          const owner = randomUUID()
          const { run } = repo.beginRun({
            sessionId,
            clientMessageId: randomUUID(),
            content: 'Initial task',
            expectedCommentsRevision: 0,
            commentIds: [],
            agentId: 'codex',
            settingsRevision: 1,
            model: null,
            effort: null,
          })
          const executorId = randomUUID()
          const nativeSessionId = `native-${mode}`
          const nativeTurnId = `turn-${mode}`
          const bindingGeneration = run.bindingGeneration ?? 1
          repo.recordExecutor(run.id, executorId)
          repo.recordDispatch(run.id, 'accepted', nativeSessionId, executorId)
          repo.applyEvent(sessionId, run.id, {
            type: 'session.started',
            agentId: 'codex',
            nativeSessionId,
          })
          repo.applyEvent(sessionId, run.id, {
            type: 'turn.started',
            agentId: 'codex',
            turnId: nativeTurnId,
          })
          repo.recordNativeEffects(run.id, 'pending')
          repo.applyEvent(sessionId, run.id, {
            type: 'text.delta',
            agentId: 'codex',
            turnId: nativeTurnId,
            outputId: 'answer',
            text: 'Frozen first segment.',
          })
          const steerClientMessageId = randomUUID()
          const body = repo.writeConversationInput(
            { type: 'begin', sessionId, clientMessageId: steerClientMessageId },
            owner,
          )
          repo.writeConversationInput(
            { type: 'append', sessionId, inputId: body.inputId, offset: 0, text: steerText },
            owner,
          )
          repo.writeConversationInput({ type: 'seal', sessionId, inputId: body.inputId }, owner)
          const draftsPage = repo.readPage({ scope: 'drafts', sessionId })
          if (draftsPage.scope !== 'drafts') throw new Error('Unexpected drafts scope')
          repo.receiveQueuedInput(
            {
              sessionId,
              clientMessageId: steerClientMessageId,
              content: '',
              inputId: body.inputId,
              expectedCommentsRevision: draftsPage.commentsRevision,
              commentIds: [],
              route: { type: 'agent', agentId: 'codex' },
            },
            body.inputId,
            'codex',
            owner,
            run.id,
          )
          const queueState = repo.queueState(sessionId)
          if (!queueState.input) throw new Error(`Failed to queue steer for ${mode}`)
          const operationId = randomUUID()
          repo.prepareQueuedSteer(
            {
              sessionId,
              inputId: queueState.input.id,
              expectedRevision: queueState.revision,
              operationId,
            },
            { runId: run.id, bindingGeneration, nativeTurnId, executorId },
          )
          repo.markQueuedSteerPossiblySent(operationId)
          repo.recordQueuedSteerConsumption(
            {
              sessionId,
              runId: run.id,
              nativeSessionId,
              nativeTurnId,
              bindingGeneration,
              executorId,
            },
            queueState.input.id,
          )
          repo.applyEvent(sessionId, run.id, {
            type: 'tool.started',
            agentId: 'codex',
            turnId: nativeTurnId,
            toolCallId: `tool-${mode}`,
            toolName: 'run_command',
            title: 'Run benchmark',
          })
          if (mode === 'stop') {
            repo.applyEvent(sessionId, run.id, {
              type: 'tool.completed',
              agentId: 'codex',
              turnId: nativeTurnId,
              toolCallId: `tool-${mode}`,
              toolName: 'run_command',
              title: 'Run benchmark',
              outcome: 'interrupted',
            })
            repo.recordNativeEvidence({
              kind: 'ended',
              source: 'live_terminal',
              outcome: 'interrupted',
              identity: {
                sessionId,
                runId: run.id,
                agentId: 'codex',
                nativeSessionId,
                nativeTurnId,
                bindingGeneration,
                executorId,
                requestId: run.id,
              },
            })
            repo.applyEvent(sessionId, run.id, {
              type: 'turn.completed',
              agentId: 'codex',
              turnId: nativeTurnId,
              outcome: 'interrupted',
            })
            repo.failRun(run.id, 'user_stopped', 'Stopped by user.', true, { userStopped: true })
            repo.settleKnownNativeEnding(run.id)
            repo.recordNativeEffects(run.id, 'settled')
          } else {
            repo.recoverInterruptedRuns()
          }
        }

        seedSteerBeforeM2(stopSessionId, 'Switch to fast path', 'stop')
        seedSteerBeforeM2(crashSessionId, 'Check partial index', 'crash')
      } finally {
        db.close()
      }

      app = await fixture.launch()
      const page = await app.firstWindow()

      // Session 1: Pure user stop -> neutral Stopped tail, zero fake empty M2, ZERO recovery warning
      await page.getByRole('button', { name: 'Post-Steer User Stop', exact: true }).click()
      await expect(page.locator('[data-pact-message-id]')).toHaveCount(3)
      await expect(page.getByText('Frozen first segment.', { exact: true })).toBeVisible()
      await expect(page.getByText('Switch to fast path', { exact: true })).toBeVisible()
      const stoppedTail = page.locator('[data-pact-steer-tail-status="stopped"]')
      await expect(stoppedTail).toBeVisible()
      await expect(stoppedTail).toContainText('Stopped before replying to this message.')
      await expect(page.locator('[data-pact-work-log-segment="1"] > button')).toHaveText(
        /^Stopped · \d+[sm].*1 step$/u,
      )
      await expect(page.getByRole('button', { name: 'Check session', exact: true })).toHaveCount(0)
      await expect(page.getByText(/needs attention/u)).toHaveCount(0)
      await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible()

      // Session 2: Crash recovery -> amber Interrupted tail + recovery card, zero (recovered) suffix
      await page.getByRole('button', { name: 'Post-Steer Crash Recovery', exact: true }).click()
      await expect(page.locator('[data-pact-message-id]')).toHaveCount(3)
      await expect(page.getByText('Frozen first segment.', { exact: true })).toBeVisible()
      await expect(page.getByText('Check partial index', { exact: true })).toBeVisible()
      const interruptedTail = page.locator('[data-pact-steer-tail-status="interrupted"]')
      await expect(interruptedTail).toBeVisible()
      await expect(interruptedTail).toContainText('Interrupted before replying to this message.')
      await expect(page.locator('[data-pact-work-log-segment="1"] > button')).toHaveText(
        /^Interrupted · \d+[sm].*1 step$/u,
      )
      await expect(page.getByText(/\(recovered\)/u)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Check session', exact: true })).toBeVisible()

      await quitPact(app, page)
      app = undefined
    } finally {
      if (app) await app.evaluate(({ app: nativeApp }) => nativeApp.exit(1))
      await fixture.dispose()
    }
  },
)

test(
  'LiveActivityBar defaults collapsed with zero Peek/Hide pill, reveals frameless thought prose on one click, and folds into Calm Work Log on completion',
  { tag: '@deterministic' },
  async () => {
    const fixture = await createRuntimeFixture({ codexAppServer: 'background_stream' })
    let app: ElectronApplication | undefined
    try {
      const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      try {
        db.projectCatalogRepository.add({
          id: projectId,
          name: 'Live Bar',
          directoryPath: await fixture.createProjectDirectory('live-bar'),
          kind: 'git',
          createdAt: now,
        })
        db.sessionRepository.create(
          { id: sessionId, projectId, title: 'Live Bar Session', createdAt: now },
          {
            lead: { agentId: 'codex', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('claude')],
          },
        )
      } finally {
        db.close()
      }

      app = await fixture.launch()
      const page = await app.firstWindow()
      await page.getByRole('button', { name: 'Live Bar Session', exact: true }).click()
      const composer = page.getByRole('combobox', { name: 'Message', exact: true })
      await expect(composer).toBeVisible()
      await composer.fill('Stream a live turn with reasoning.')
      await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled()
      await composer.press('Enter')

      // Collapsed single-entry bottom LiveActivityBar with zero Peek/Hide or Following steer pills
      const liveToggle = page.locator('[data-pact-live-activity-toggle]')
      await expect(liveToggle).toBeVisible()
      await expect(liveToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(page.getByRole('button', { name: /Peek thought|Hide thought/u })).toHaveCount(0)
      await expect(page.getByText(/Following steer/u)).toHaveCount(0)
      await expect(page.locator('[data-pact-thought-prose="true"]')).toHaveCount(0)

      // Single click expands frameless editorial thought prose directly without a second click
      await liveToggle.click()
      await expect(liveToggle).toHaveAttribute('aria-expanded', 'true')
      const thoughtProse = page.locator('[data-pact-thought-prose="true"]')
      await expect(thoughtProse).toBeVisible()
      await expect(thoughtProse).toContainText('Reviewing current request.')

      // Completion replaces LiveActivityBar with calm collapsed Work Log summary (pure thinking omits 0 steps)
      await expect(page.getByText('Background result complete.', { exact: true })).toBeVisible()
      await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0)
      const settledToggle = page.locator('[data-pact-work-log-segment="0"] > button')
      await expect(settledToggle).toBeVisible()
      await expect(settledToggle).toHaveText(/^Worked for \d+[sm]$/u)
      await expect(settledToggle).not.toContainText('0 steps')

      await quitPact(app, page)
      app = undefined
    } finally {
      if (app) await app.evaluate(({ app: nativeApp }) => nativeApp.exit(1))
      await fixture.dispose()
    }
  },
)

test(
  'Pre-launch terminal delegations render inline without polluting header.delegations and survive cold restart',
  { tag: '@ui' },
  async () => {
    const fixture = await createRuntimeFixture({ mode: 'ui' })
    let app: ElectronApplication | undefined
    try {
      const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const advisorRole = defaultBuiltInAdvisorRole('claude')
      const failedId = randomUUID()
      const declinedId = randomUUID()
      const cancelledId = randomUUID()
      try {
        db.projectCatalogRepository.add({
          id: projectId,
          name: 'Prestart Delegations',
          directoryPath: await fixture.createProjectDirectory('prestart-delegations', false),
          kind: 'directory',
          createdAt: now,
        })
        db.sessionRepository.create(
          { id: sessionId, projectId, title: 'Pre-Launch Delegations', createdAt: now },
          {
            lead: { agentId: 'codex', model: null, effort: null },
            roles: [advisorRole],
          },
        )
        const repo = db.conversationRepository
        const { run } = repo.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: 'Ask advisor to verify CSP and sandbox',
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        const prestartExecutorId = randomUUID()
        repo.recordExecutor(run.id, prestartExecutorId)
        repo.recordDispatch(run.id, 'accepted', 'native-prestart', prestartExecutorId)
        repo.applyEvent(sessionId, run.id, {
          type: 'text.completed',
          agentId: 'codex',
          turnId: 'turn-prestart',
          outputId: 'answer',
          text: 'Lead finished checking local constraints.',
        })
        repo.applyEvent(sessionId, run.id, {
          type: 'turn.completed',
          agentId: 'codex',
          turnId: 'turn-prestart',
          outcome: 'completed',
        })
        repo.recordNativeEffects(run.id, 'settled')

        db.drizzle
          .insert(roleDelegations)
          .values([
            {
              id: failedId,
              sessionId,
              rootUserMessageId: run.userMessageId,
              parentRunId: run.id,
              nativeCallId: 'call-failed',
              turnSequenceOrdinal: 1,
              targetRoleId: advisorRole.id,
              targetRoleSlug: 'advisor',
              targetRoleDisplayName: 'Advisor',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              rolePersistence: 'persistent',
              contextMode: 'clean_brief',
              goal: 'Audit Electron CSP and preload fuses',
              doneCriteria: 'List any CSP gap',
              status: 'failed',
              specialistRunId: null,
              declineReason: 'Advisor CLI binary was not found on PATH.',
              createdAt: now,
              updatedAt: now,
            },
            {
              id: declinedId,
              sessionId,
              rootUserMessageId: run.userMessageId,
              parentRunId: run.id,
              nativeCallId: 'call-declined',
              turnSequenceOrdinal: 2,
              targetRoleId: advisorRole.id,
              targetRoleSlug: 'advisor',
              targetRoleDisplayName: 'Advisor',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              rolePersistence: 'persistent',
              contextMode: 'clean_brief',
              goal: 'Run full security audit',
              doneCriteria: 'Summary',
              status: 'declined',
              specialistRunId: null,
              declineReason: 'User declined delegation before launch.',
              createdAt: now,
              updatedAt: now,
            },
            {
              id: cancelledId,
              sessionId,
              rootUserMessageId: run.userMessageId,
              parentRunId: run.id,
              nativeCallId: 'call-cancelled',
              turnSequenceOrdinal: 3,
              targetRoleId: advisorRole.id,
              targetRoleSlug: 'advisor',
              targetRoleDisplayName: 'Advisor',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              rolePersistence: 'persistent',
              contextMode: 'clean_brief',
              goal: 'Check Windows launcher edge cases',
              doneCriteria: 'Summary',
              status: 'cancelled',
              specialistRunId: null,
              declineReason: 'Cancelled while waiting for approval.',
              createdAt: now,
              updatedAt: now,
            },
          ])
          .run()
      } finally {
        db.close()
      }

      app = await fixture.launch()
      let page = await app.firstWindow()
      await page.getByRole('button', { name: 'Pre-Launch Delegations', exact: true }).click()

      const rows = page.locator('[data-pact-pre-start-delegation]')
      await expect(rows).toHaveCount(3)
      const failedRow = page.locator(`[data-pact-pre-start-delegation="${failedId}"]`)
      await expect(failedRow).toHaveAttribute('data-pact-pre-start-delegation-status', 'failed')
      await expect(
        page.locator(`[data-pact-pre-start-delegation="${declinedId}"]`),
      ).toHaveAttribute('data-pact-pre-start-delegation-status', 'declined')
      await expect(
        page.locator(`[data-pact-pre-start-delegation="${cancelledId}"]`),
      ).toHaveAttribute('data-pact-pre-start-delegation-status', 'cancelled')

      // Collapsed by default; verbatim diagnostic appears on click
      await expect(
        page.getByText('Advisor CLI binary was not found on PATH.', { exact: true }),
      ).toHaveCount(0)
      await failedRow.getByRole('button').click()
      await expect(
        page.getByText('Advisor CLI binary was not found on PATH.', { exact: true }),
      ).toBeVisible()

      // Verify zero pollution of active header.delegations
      const headerCounts = await page.evaluate(async (id) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const pageResult = await bridge.getConversation({ scope: 'messages', sessionId: id })
        if (!pageResult.ok || pageResult.value.scope !== 'messages')
          throw new Error('Failed to read pre-start delegation page')
        return {
          activeHeaderDelegations: pageResult.value.header.delegations?.length ?? 0,
          terminalPreStart: pageResult.value.terminalPreStartDelegations?.length ?? 0,
        }
      }, sessionId)
      expect(headerCounts).toEqual({ activeHeaderDelegations: 0, terminalPreStart: 3 })

      // Survives cold restart cleanly
      await quitPact(app, page)
      app = await fixture.launch()
      page = await app.firstWindow()
      await page.getByRole('button', { name: 'Pre-Launch Delegations', exact: true }).click()
      await expect(page.locator('[data-pact-pre-start-delegation]')).toHaveCount(3)

      await quitPact(app, page)
      app = undefined
    } finally {
      if (app) await app.evaluate(({ app: nativeApp }) => nativeApp.exit(1))
      await fixture.dispose()
    }
  },
)
