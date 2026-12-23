import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRuns,
  nativeAgentContexts,
  sessions,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function ensureWideWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    const bounds = win.getBounds()
    win.setSize(Math.max(bounds.width, 1360), Math.max(bounds.height, 860))
  })
}

async function selectAssistantPhrase(window: Page, phrase: string): Promise<void> {
  await window.evaluate((selectedPhrase) => {
    const workspace = document.querySelector<HTMLElement>('section[aria-label="Workspace"]')
    const hosts = [
      ...(workspace ?? document).querySelectorAll<HTMLElement>('[data-pact-message-content]'),
    ]
    const host = hosts.find((candidate) => candidate.textContent?.includes(selectedPhrase))
    const span = host?.querySelector<HTMLElement>('[data-pact-projection-start]')
    const text = span?.firstChild
    if (!host || !span || !(text instanceof Text)) {
      throw new Error('Fixture Message projection is missing.')
    }
    const start = text.data.indexOf(selectedPhrase)
    if (start < 0) throw new Error('Fixture phrase is missing.')
    host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    const range = document.createRange()
    range.setStart(text, start)
    range.setEnd(text, start + selectedPhrase.length)
    const selection = document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    span.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  }, phrase)
  await expect(window.getByRole('button', { name: 'Ask in side chat', exact: true })).toBeVisible()
}

function readSideChatSettings(fixture: RuntimeFixture, parentSessionId: string) {
  const db = ReadonlyFixtureDatabase.open(fixture)
  try {
    return db.drizzle
      .select()
      .from(sessions)
      .all()
      .filter((row) => row.parentSessionId === parentSessionId)
  } finally {
    db.close()
  }
}

test('inline Composer Lead picker during active run preserves open Session Settings drafts, dynamically unlocks Lead CLI on Stop, keeps per-CLI drafts, and saves cleanly', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'controlled_stop',
    claudeConversation: 'fork_complete',
    codexModels: [
      { id: 'gpt-fixture', displayName: 'GPT Fixture' },
      { id: 'gpt-alt', displayName: 'GPT Alt' },
    ],
  })
  let app: ElectronApplication | undefined
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'MidSession UI',
        directoryPath: await fixture.createProjectDirectory('mid-session-ui'),
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'MidSession Live Session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      db.close()
    }

    app = await fixture.launch()
    await ensureWideWindow(app)
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'MidSession Live Session', exact: true }).click()

    // 1. Start a live controlled_stop turn on Codex Lead.
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Hold streaming until stopped.')
    await composer.press('Enter')
    await expect(page.getByText('Controlled partial response remains visible.')).toBeVisible({
      timeout: 20_000,
    })

    // 2. Open Session Settings drawer while the run is actively streaming.
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    const settingsDrawer = page.getByTestId('workspace-context')
    const leadCliSelect = settingsDrawer.getByRole('combobox', {
      name: 'Lead Agent CLI',
      exact: true,
    })
    await expect(leadCliSelect).toBeVisible({ timeout: 20_000 })
    await expect(leadCliSelect).toBeDisabled()
    await expect(
      settingsDrawer.getByText(
        'Wait for Codex’s current reply to finish or stop it before switching the Lead agent.',
      ),
    ).toBeVisible()

    // Add an unsaved custom role draft inside the open Session Settings drawer.
    await settingsDrawer.getByRole('button', { name: 'Add role', exact: true }).click()
    await settingsDrawer.getByLabel('Display name').fill('Security')
    await settingsDrawer.getByLabel('@slug').fill('security')
    await settingsDrawer.getByLabel('Specialty').fill('Reviews security boundaries')
    await settingsDrawer.getByRole('button', { name: 'Save role', exact: true }).click()
    await expect(settingsDrawer.getByText('Unsaved changes', { exact: true })).toBeVisible()
    await expect(settingsDrawer.getByText('@security')).toBeVisible()

    // 3. While the drawer remains OPEN with the unsaved @security draft AND the run is active,
    //    change Lead Model via the inline Composer quick-picker.
    await page.locator('[data-pact-role-strip-trigger]').click()
    await expect(page.locator('[data-pact-composer-lead-next-turn-note]')).toContainText(
      'Current reply keeps its settings. New settings apply next turn.',
    )
    const composerModelSelect = page.locator('[data-pact-composer-lead-model]')
    await expect(composerModelSelect).toBeEnabled({ timeout: 20_000 })
    await composerModelSelect.selectOption('gpt-alt')

    // Verify open Session Settings drawer synced the narrow Lead model bump WITHOUT remounting or losing @security!
    const drawerModelSelect = settingsDrawer.getByRole('combobox', {
      name: 'Lead Agent Model',
      exact: true,
    })
    await expect(drawerModelSelect).toHaveValue('gpt-alt', { timeout: 20_000 })
    await expect(settingsDrawer.getByText('@security')).toBeVisible()
    await expect(settingsDrawer.getByText('Unsaved changes', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')

    // 4. Stop the active run while Session Settings drawer stays open -> Lead CLI selector MUST dynamically unlock!
    await page.getByRole('button', { name: 'Stop Lead response', exact: true }).click()
    await expect(leadCliSelect).toBeEnabled({ timeout: 20_000 })
    await expect(
      settingsDrawer.getByText(
        'Wait for Codex’s current reply to finish or stop it before switching the Lead agent.',
      ),
    ).toHaveCount(0)

    // 5. Verify per-CLI draft memory (Codex -> Claude -> Codex -> Claude) and carryover notice before Save.
    await leadCliSelect.selectOption('claude')
    await expect(
      settingsDrawer.getByText(
        'Switching Lead CLI starts a fresh session and carries recent context automatically.',
      ),
    ).toBeVisible()
    await expect(drawerModelSelect).toHaveValue('')
    await expect(drawerModelSelect).toBeEnabled({ timeout: 20_000 })
    await drawerModelSelect.selectOption('opus')
    await expect(drawerModelSelect).toHaveValue('opus')

    await leadCliSelect.selectOption('codex')
    await expect(drawerModelSelect).toHaveValue('gpt-alt')
    await leadCliSelect.selectOption('claude')
    await expect(drawerModelSelect).toHaveValue('opus')

    // 6. Save changes without stale expectedRevision error and run Turn 2 on the new Claude Lead.
    const saveButton = settingsDrawer.getByRole('button', { name: 'Save changes', exact: true })
    await expect(saveButton).toBeEnabled({ timeout: 20_000 })
    await saveButton.click()
    await expect(settingsDrawer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await settingsDrawer
      .getByRole('button', { name: 'Close Session settings', exact: true })
      .click()

    await composer.fill('Continue after Lead CLI switch.')
    await composer.press('Enter')
    await expect(page.getByText('Claude fixture response.')).toBeVisible({ timeout: 25_000 })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('>8 MiB long-session Lead CLI switch completes Turn N+1 via bounded reverse incremental handoff and preserves early history for L2 session_history', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'complete',
    claudeConversation: 'complete',
  })
  let app: ElectronApplication | undefined
  const earlyMarker = 'EARLY_ANCHOR_MARKER_7391'
  const recentMarker = 'RECENT_ANCHOR_MARKER_9921'
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    let earlyMessageId = ''
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Oversized Handoff',
        directoryPath: await fixture.createProjectDirectory('oversized-handoff'),
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Long History Switch', createdAt: now },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )

      // Turn 1: early marker that will fall outside the bounded 8 MiB reverse handoff window.
      let commentsRevision = 0
      const t1 = db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: `Establish early token ${earlyMarker}.`,
        expectedCommentsRevision: commentsRevision,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      commentsRevision += 1
      db.conversationRepository.applyEvent(sessionId, t1.run.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: 'turn-early',
        outputId: 'out-early',
        text: `Recorded early token ${earlyMarker}.`,
      })
      db.conversationRepository.applyEvent(sessionId, t1.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'turn-early',
        outcome: 'completed',
      })
      earlyMessageId = t1.run.userMessageId

      // Seed 16 large ~600 KiB completed turns (~9.6 MiB total > 8 MiB HANDOFF_SOURCE_IDS_BYTES limit).
      const largeChunk = 'X'.repeat(600 * 1024)
      for (let i = 0; i < 16; i += 1) {
        const started = db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: `Bulk turn ${i + 1}`,
          expectedCommentsRevision: commentsRevision,
          commentIds: [],
          agentId: 'claude',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        commentsRevision += 1
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId: 'claude',
          type: 'text.completed',
          turnId: `turn-bulk-${i + 1}`,
          outputId: `out-bulk-${i + 1}`,
          text: `Bulk output ${i + 1}: ${largeChunk}`,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId: 'claude',
          type: 'turn.completed',
          turnId: `turn-bulk-${i + 1}`,
          outcome: 'completed',
        })
      }

      // Final recent turn right before Lead CLI switch: MUST survive inside the bounded reverse handoff window.
      const recent = db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: `Establish recent token ${recentMarker}.`,
        expectedCommentsRevision: commentsRevision,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      db.conversationRepository.applyEvent(sessionId, recent.run.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: 'turn-recent',
        outputId: 'out-recent',
        text: `Recorded recent token ${recentMarker}.`,
      })
      db.conversationRepository.applyEvent(sessionId, recent.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'turn-recent',
        outcome: 'completed',
      })
      // Mark all seeded Claude turns as accepted/settled on a real native Claude binding so handoff includes them.
      db.drizzle
        .update(agentRuns)
        .set({
          dispatchPhase: 'accepted',
          nativeEffectsState: 'settled',
          nativeSessionId: 'claude-seed-long-1',
          bindingGeneration: 1,
        })
        .run()
      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId,
          roleId: 'lead',
          agentId: 'claude',
          nativeSessionId: 'claude-seed-long-1',
          state: 'active',
          bindingGeneration: 1,
          continuationState: 'ready',
          updatedAt: now,
        })
        .run()
    } finally {
      db.close()
    }
    expect(earlyMessageId).not.toBe('')

    app = await fixture.launch()
    await ensureWideWindow(app)
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Long History Switch', exact: true }).click()

    // Switch Lead CLI from Claude -> Codex in Session Settings.
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    const leadCliSelect = page.getByRole('combobox', { name: 'Lead Agent CLI', exact: true })
    await expect(leadCliSelect).toBeEnabled({ timeout: 20_000 })
    await leadCliSelect.selectOption('codex')
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

    // Send Turn N+1 on Codex -> MUST succeed without HANDOFF_SOURCE_IDS_BYTES or unsealed-body error!
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Continue on Codex after 9.6 MiB history.')
    await composer.press('Enter')

    await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })

    // Quit Electron cleanly before opening the database in read-write mode to inspect frozen handoff & L2 search.
    await quitPact(app)
    app = undefined

    // Verify via PactDatabase that Codex Turn N+1 stored bounded handoffSourceIds with bounded_preview_v1,
    // retained RECENT_ANCHOR_MARKER_9921 in frozen handoff, omitted Turn 1 from handoff,
    // and kept Turn 1 searchable via L2 session_history.
    const verifyDb = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      const codexRuns = verifyDb.drizzle
        .select()
        .from(agentRuns)
        .all()
        .filter((run) => run.sessionId === sessionId && run.agentId === 'codex')
      expect(codexRuns).toHaveLength(1)
      expect(Buffer.byteLength(codexRuns[0]!.handoffSourceIds, 'utf8')).toBeLessThan(
        8 * 1024 * 1024,
      )
      expect(codexRuns[0]!.handoffSourceIds).toContain('bounded_preview_v1')
      const frozenHandoff = await verifyDb.conversationRepository.readRunHandoff(
        codexRuns[0]!.id,
        new AbortController().signal,
      )
      expect(frozenHandoff.some((entry) => entry.content.includes(recentMarker))).toBe(true)
      expect(frozenHandoff.some((entry) => entry.contextVersion === 'bounded_preview_v1')).toBe(
        true,
      )
      expect(frozenHandoff.some((entry) => entry.messageId === earlyMessageId)).toBe(false)
      const searched = verifyDb.conversationRepository.searchSessionMessages(
        sessionId,
        earlyMarker,
        { limit: 5 },
      )
      expect(searched.hits.some((hit) => hit.messageId === earlyMessageId)).toBe(true)
    } finally {
      verifyDb.close()
    }
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Side Chat hides inline Lead model picker and stays immutable when parent session switches Lead CLI and model', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'complete',
    claudeConversation: 'complete',
    codexModels: [
      { id: 'gpt-fixture', displayName: 'GPT Fixture' },
      { id: 'gpt-alt', displayName: 'GPT Alt' },
    ],
  })
  let app: ElectronApplication | undefined
  const seededAssistantText = 'Parent session boundary answer for side chat isolation.'
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'SideChat Immutability',
        directoryPath: await fixture.createProjectDirectory('side-chat-immutable'),
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Parent Lead Switch', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      const started = db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Seed parent answer.',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: 'seed-turn',
        outputId: 'seed-out',
        text: seededAssistantText,
      })
      db.conversationRepository.applyEvent(sessionId, started.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'seed-turn',
        outcome: 'completed',
      })
    } finally {
      db.close()
    }

    app = await fixture.launch()
    await ensureWideWindow(app)
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Parent Lead Switch', exact: true }).click()
    await expect(page.getByText(seededAssistantText)).toBeVisible({ timeout: 20_000 })

    // 1. Open a Side Chat from the parent answer and verify it has NO inline Composer Lead picker.
    await selectAssistantPhrase(page, 'boundary answer')
    await page.getByRole('button', { name: 'Ask in side chat', exact: true }).click()
    const sideChatDrawer = page.getByRole('region', { name: 'Side chats', exact: true })
    await expect(sideChatDrawer).toBeVisible({ timeout: 20_000 })
    const activeStage = sideChatDrawer.locator('[data-stage-state="active"]')
    const sideChatComposer = activeStage.getByRole('combobox', { name: 'Message' })
    await sideChatComposer.fill('Side chat question on Codex.')
    await sideChatComposer.press('Enter')
    await expect(activeStage.getByText('Bounded lifecycle response.')).toBeVisible({
      timeout: 20_000,
    })
    await expect(activeStage.locator('[data-pact-composer-lead-picker]')).toHaveCount(0)

    const sideChatsBefore = readSideChatSettings(fixture, sessionId)
    expect(sideChatsBefore).toHaveLength(1)
    const sideChatId = sideChatsBefore[0]!.id
    const sideChatLeadBefore = await page.evaluate(async (id) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.getSessionSettings(id)
      return res.ok ? res.value.session.settings.lead : null
    }, sideChatId)
    expect(sideChatLeadBefore?.agentId).toBe('codex')
    expect(sideChatLeadBefore?.model).toBeNull()

    // 2. Mutate parent Lead model via Composer AND switch parent Lead CLI to Claude.
    await page.locator('[data-pact-role-strip-trigger]').click()
    const composerModelSelect = page.locator('[data-pact-composer-lead-model]')
    await expect(composerModelSelect).toBeEnabled({ timeout: 20_000 })
    await composerModelSelect.selectOption('gpt-alt')
    await page.locator('[data-pact-composer-switch-cli]').click()
    const settingsDrawer = page.getByTestId('workspace-context')
    const leadCliSelect = settingsDrawer.getByRole('combobox', {
      name: 'Lead Agent CLI',
      exact: true,
    })
    await expect(leadCliSelect).toBeEnabled({ timeout: 20_000 })
    await leadCliSelect.selectOption('claude')
    await settingsDrawer.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(settingsDrawer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await settingsDrawer
      .getByRole('button', { name: 'Close Session settings', exact: true })
      .click()

    // 3. Verify backend rejects saveSessionLeadModel on Side Chat and Side Chat settings remained untouched.
    const sideChatReject = await page.evaluate(async (id) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.saveSessionLeadModel({ sessionId: id, model: 'gpt-alt', effort: null })
    }, sideChatId)
    expect(sideChatReject.ok).toBe(false)
    const sideChatLeadAfter = await page.evaluate(async (id) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.getSessionSettings(id)
      return res.ok ? res.value.session.settings.lead : null
    }, sideChatId)
    expect(sideChatLeadAfter).toEqual(sideChatLeadBefore)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
