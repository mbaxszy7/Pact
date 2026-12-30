import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { conversationCutoffs, sessions } from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const seededAssistantText =
  'The typed IPC boundary keeps the Renderer isolated from privileged code.'

async function seedParentSession(
  fixture: RuntimeFixture,
  options: { projectName?: string; sessionTitle?: string; lockTitle?: boolean } = {},
): Promise<{
  projectId: string
  projectName: string
  sessionId: string
  sessionTitle: string
}> {
  const database = await PactDatabase.open({
    filePath: fixture.databaseFile,
    migrationsFolder,
  })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const projectName = options.projectName ?? 'side-chats-project'
  const sessionTitle = options.sessionTitle ?? 'Side chat parent session'
  const createdAt = new Date().toISOString()
  try {
    const directoryPath = await fixture.createProjectDirectory(projectName)
    database.projectCatalogRepository.add({
      id: projectId,
      name: projectName,
      directoryPath,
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
    if (options.lockTitle) {
      database.sessionRepository.rename(sessionId, sessionTitle)
    }
    const started = database.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Explain the boundary.',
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
      turnId: 'fixture-turn',
      outputId: 'fixture-output',
      text: seededAssistantText,
    })
    database.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'fixture-turn',
      outcome: 'completed',
    })
  } finally {
    database.close()
  }
  return { projectId, projectName, sessionId, sessionTitle }
}

async function ensureWideWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    const bounds = win.getBounds()
    win.setSize(Math.max(bounds.width, 1360), Math.max(bounds.height, 860))
  })
}

async function openSeededSession(window: Page, sessionTitle: string): Promise<void> {
  const session = window.getByRole('button', { name: sessionTitle, exact: true })
  await expect(session).toBeVisible()
  await session.click()
  const mainWorkspace = window.getByRole('region', { name: 'Workspace', exact: true })
  await expect(mainWorkspace.getByText(seededAssistantText)).toBeVisible()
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
  await expect(window.getByRole('button', { name: 'Comment on selected text' })).toBeVisible()
  await expect(window.getByRole('button', { name: 'Ask in side chat', exact: true })).toBeVisible()
}

function readSideChatRows(fixture: RuntimeFixture, parentSessionId: string) {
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

function readCutoffRows(fixture: RuntimeFixture) {
  const db = ReadonlyFixtureDatabase.open(fixture)
  try {
    return db.drizzle.select().from(conversationCutoffs).all()
  } finally {
    db.close()
  }
}

async function recentDockLabels(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(({ app: nativeApp }) => {
    const items = nativeApp.dock?.getMenu()?.items ?? []
    const heading = items.findIndex((item) => item.label === 'Recent sessions')
    return heading < 0
      ? []
      : items
          .slice(heading + 1)
          .filter(
            (item) =>
              item.type !== 'separator' &&
              item.enabled &&
              !item.label.startsWith('Show ') &&
              item.label !== 'Exit',
          )
          .map((item) => item.label)
  })
}

test('Ask in side chat opens a locked draft with a pre-attached quote chip and discards it when left untouched', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedParentSession(fixture)
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()
    await openSeededSession(window, seeded.sessionTitle)

    await selectAssistantPhrase(window, 'typed IPC')
    await window.getByRole('button', { name: 'Ask in side chat', exact: true }).click()

    const sideChatsPanel = window.getByRole('region', { name: 'Side chats', exact: true })
    const activeStage = sideChatsPanel.locator('[data-stage-state="active"]')

    await expect(
      activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
    ).toBeVisible()
    await expect(activeStage.getByRole('heading', { name: 'Ask Codex', exact: true })).toBeVisible()
    await expect(
      activeStage.getByText(
        'Ask about the main chat, or mention @Main anywhere to ask the agent to send a takeaway back.',
        { exact: true },
      ),
    ).toBeVisible()
    await expect(activeStage.getByLabel('Attached Comment drafts')).toContainText(
      'Main chat · “typed IPC”',
    )
    await expect(activeStage.getByRole('combobox', { name: 'Message' })).toBeVisible()

    // Locked composer and side-chat chrome omit settings, permission/speed/project controls, and Fork.
    await expect(activeStage.locator('.pact-composer-controls')).toHaveCount(0)
    await expect(activeStage.getByRole('group', { name: 'Codex settings' })).toHaveCount(0)
    await expect(activeStage.getByRole('group', { name: 'Claude Code settings' })).toHaveCount(0)
    await expect(
      activeStage.getByRole('button', {
        name: /Permission|Speed|Project context|Open project/iu,
      }),
    ).toHaveCount(0)
    await expect(
      activeStage.getByRole('button', { name: 'Session settings', exact: true }),
    ).toHaveCount(0)
    await expect(activeStage.getByRole('button', { name: /Fork/iu })).toHaveCount(0)

    await expect.poll(() => readSideChatRows(fixture, seeded.sessionId).length).toBe(1)
    await expect.poll(() => readCutoffRows(fixture).length).toBe(1)

    // Leaving an untouched empty side chat discards both the side chat and its cutoff row.
    await activeStage.getByRole('button', { name: 'Back to side chats', exact: true }).click()
    await expect(activeStage.getByText('No side chats yet', { exact: true })).toBeVisible()
    await expect.poll(() => readSideChatRows(fixture, seeded.sessionId).length).toBe(0)
    await expect.poll(() => readCutoffRows(fixture).length).toBe(0)
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('preserves a drafted New side chat across navigation and restart, and hands off /btw without auto-sending', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedParentSession(fixture)
    app = await fixture.launch()
    await ensureWideWindow(app)
    let window = await app.firstWindow()
    await openSeededSession(window, seeded.sessionTitle)

    await window.getByRole('button', { name: 'Side chats', exact: true }).click()
    let sideChatsPanel = window.getByRole('region', { name: 'Side chats', exact: true })
    let activeStage = sideChatsPanel.locator('[data-stage-state="active"]')

    await activeStage.getByRole('button', { name: 'New side chat', exact: true }).click()
    await expect(
      activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
    ).toBeVisible()
    const sideComposer = activeStage.getByRole('combobox', { name: 'Message' })
    await sideComposer.click()
    await sideComposer.fill('Draft preserved across navigation')
    await expect(sideComposer).toHaveText('Draft preserved across navigation')

    await activeStage.getByRole('button', { name: 'Back to side chats', exact: true }).click()
    await expect(activeStage.locator('[data-side-chat-row]')).toHaveCount(1)
    await expect(activeStage.locator('[data-side-chat-row]').first()).toContainText('New side chat')
    await expect(activeStage.locator('[data-side-chat-row]').first()).toContainText('/btw')

    // Reopening within the same session keeps the typed draft in the side-chat composer.
    await activeStage.locator('[data-side-chat-row] button').first().click()
    await expect(activeStage.getByRole('combobox', { name: 'Message' })).toHaveText(
      'Draft preserved across navigation',
    )
    await activeStage.getByRole('button', { name: 'Back to side chats', exact: true }).click()
    await expect(activeStage.locator('[data-side-chat-row]')).toHaveCount(1)

    // Cold restart preserves the drafted side chat row in SQLite and the Side chats list.
    await quitPact(app, window)
    app = undefined
    app = await fixture.launch()
    await ensureWideWindow(app)
    window = await app.firstWindow()
    await openSeededSession(window, seeded.sessionTitle)

    await window.getByRole('button', { name: 'Side chats', exact: true }).click()
    sideChatsPanel = window.getByRole('region', { name: 'Side chats', exact: true })
    activeStage = sideChatsPanel.locator('[data-stage-state="active"]')
    await expect(activeStage.locator('[data-side-chat-row]')).toHaveCount(1)

    // `/btw` in the main composer renders the `pact:btw` chip, strips the command, opens a new
    // `btw` side chat without auto-sending, and clears the main composer.
    const mainWorkspace = window.getByRole('region', { name: 'Workspace', exact: true })
    const mainComposer = mainWorkspace.getByRole('combobox', { name: 'Message' })
    await mainComposer.click()
    await mainComposer.fill('/btw')
    const skillMenu = window.getByRole('listbox', { name: 'Native Skills' })
    await expect(skillMenu).toBeVisible()
    await window.locator('#skill-pact-btw').click()
    await expect(mainComposer.locator('[data-pact-command="btw"]')).toHaveText('pact:btw')
    await window.keyboard.insertText('Does this retry safely?')
    await expect(mainComposer).toHaveText('pact:btw Does this retry safely?')
    await mainComposer.press('Enter')

    await expect(
      activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
    ).toBeVisible()
    await expect(activeStage.getByText('Context from main chat', { exact: true })).toBeVisible()
    await expect(activeStage.getByRole('combobox', { name: 'Message' })).toHaveText(
      'Does this retry safely?',
    )
    await expect(mainComposer).toBeEmpty()

    const sideChatsAfterBtw = readSideChatRows(fixture, seeded.sessionId)
    expect(sideChatsAfterBtw).toHaveLength(2)
    const db = ReadonlyFixtureDatabase.open(fixture)
    try {
      expect(db.conversationRepository.read(seeded.sessionId).runs).toHaveLength(1)
      for (const sideChat of sideChatsAfterBtw) {
        expect(sideChat.sideChatOrigin).toBe('btw')
        const convo = db.conversationRepository.read(sideChat.id)
        expect(convo.runs).toHaveLength(0)
        expect(convo.messages).toHaveLength(0)
      }
    } finally {
      db.close()
    }
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('updates side chat unread state, live preview, From side chat tooltip, and cascades parent archive/restore off sidebar and MRU', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
    sessionTitles: true,
  })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedParentSession(fixture, {
      projectName: 'side-chat-lifecycle',
      sessionTitle: 'Parent lifecycle session',
      lockTitle: true,
    })
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()
    await openSeededSession(window, seeded.sessionTitle)

    const mainWorkspace = window.getByRole('region', { name: 'Workspace', exact: true })
    const sideChatsPanel = window.getByRole('region', { name: 'Side chats', exact: true })
    const activeStage = sideChatsPanel.locator('[data-stage-state="active"]')

    // Start a side chat and send a natural @Main request while its title is still "New side chat".
    await window.getByRole('button', { name: 'Side chats', exact: true }).click()
    await activeStage.getByRole('button', { name: 'New side chat', exact: true }).click()
    await expect(
      activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
    ).toBeVisible()

    const sideComposer = activeStage.getByRole('combobox', { name: 'Message' })
    await sideComposer.click()
    await sideComposer.fill(
      'Summarize and let @Main know [pact-test:send-parent] [pact-test:no-title]',
    )
    await activeStage.getByRole('button', { name: 'Send message', exact: true }).click()

    await expect(activeStage.getByText('Sent to main chat', { exact: true })).toBeVisible({
      timeout: 20_000,
    })
    const fromBadge = mainWorkspace.getByRole('button', { name: 'From side chat', exact: true })
    await expect(fromBadge).toBeVisible({ timeout: 20_000 })
    await expect(fromBadge).toHaveAttribute('title', /^Open side chat: Summarize and let @Main/u)
    await expect(mainWorkspace.getByText('Background result complete.')).toBeVisible({
      timeout: 20_000,
    })

    const [sideChatRow] = readSideChatRows(fixture, seeded.sessionId)
    expect(sideChatRow).toBeDefined()
    const sideChatId = sideChatRow!.id

    // Send a side-chat prompt so publish_session_title updates the title live, then return to the
    // list before the assistant reply completes so the reply lands unread with live previewText.
    await sideComposer.click()
    await sideComposer.fill('Check unread reply and live preview')
    await sideComposer.press('Enter')

    await expect(
      activeStage.getByRole('heading', { name: 'Title from the authorized Turn', exact: true }),
    ).toBeVisible({ timeout: 15_000 })
    await activeStage.getByRole('button', { name: 'Back to side chats', exact: true }).click()

    const listRow = activeStage.locator(`[data-side-chat-row="${sideChatId}"]`)
    await expect(listRow).toBeVisible()
    await expect(listRow.getByLabel('New reply')).toBeVisible({ timeout: 20_000 })
    await expect(listRow).toContainText('Title from the authorized Turn')
    await expect(listRow).toContainText('Part 1 saved.')
    await expect(
      window.getByRole('button', { name: /Side chats/u }).getByLabel('1 unread side chat'),
    ).toBeVisible()

    // The main-chat "From side chat" badge reflects the live side-chat title and reopens it.
    await expect(fromBadge).toHaveAttribute(
      'title',
      'Open side chat: Title from the authorized Turn',
    )
    await activeStage.getByRole('button', { name: 'Close side chats', exact: true }).click()
    await expect(sideChatsPanel).toHaveCount(0)

    await fromBadge.click()
    await expect(
      activeStage.getByRole('heading', { name: 'Title from the authorized Turn', exact: true }),
    ).toBeVisible()
    await expect(activeStage.getByText('Background result complete.')).toBeVisible()
    // Side chats never offer Fork even on completed assistant messages.
    await expect(activeStage.getByRole('button', { name: /Fork/iu })).toHaveCount(0)

    // Opening the unread side chat triggers markSessionRead and clears unread indicators.
    await expect
      .poll(() => readSideChatRows(fixture, seeded.sessionId)[0]?.lastSeenMessageSequence ?? -1)
      .toBeGreaterThanOrEqual(1)
    await expect(
      window.getByRole('button', { name: /Side chats/u }).getByLabel(/unread side chat/u),
    ).toHaveCount(0)
    await activeStage.getByRole('button', { name: 'Back to side chats', exact: true }).click()
    await expect(listRow.getByLabel('New reply')).toHaveCount(0)

    // Side chats stay off the left sidebar and Recent MRU.
    const navigation = window.getByRole('navigation')
    await expect(
      navigation.getByRole('button', { name: 'Title from the authorized Turn', exact: true }),
    ).toHaveCount(0)
    expect(readSideChatRows(fixture, seeded.sessionId)[0]).toMatchObject({
      sidebarHidden: true,
      lastOpenedOrdinal: null,
    })
    if (process.platform === 'darwin') {
      await expect
        .poll(() => recentDockLabels(app!))
        .toContain(`${seeded.sessionTitle} — ${seeded.projectName}`)
      expect(await recentDockLabels(app)).not.toContain(
        `Title from the authorized Turn — ${seeded.projectName}`,
      )
    }

    // Archiving the parent Session cascades to its side chats; Undo archive restores both.
    const parentSidebarButton = window.getByRole('button', {
      name: seeded.sessionTitle,
      exact: true,
    })
    await parentSidebarButton.hover()
    const archiveParentButton = window.getByRole('button', {
      name: `Archive Session ${seeded.sessionTitle}`,
      exact: true,
    })
    await archiveParentButton.focus()
    await archiveParentButton.click()
    await expect(parentSidebarButton).toHaveCount(0)
    await expect(sideChatsPanel).toHaveCount(0)

    await expect
      .poll(() => {
        const db = ReadonlyFixtureDatabase.open(fixture)
        try {
          const parent = db.drizzle
            .select()
            .from(sessions)
            .all()
            .find((row) => row.id === seeded.sessionId)
          const child = db.drizzle
            .select()
            .from(sessions)
            .all()
            .find((row) => row.id === sideChatId)
          return {
            parentStatus: parent?.status,
            parentArchived: Boolean(parent?.archivedAt),
            childStatus: child?.status,
            childArchived: Boolean(child?.archivedAt),
          }
        } finally {
          db.close()
        }
      })
      .toEqual({
        parentStatus: 'archived',
        parentArchived: true,
        childStatus: 'archived',
        childArchived: true,
      })

    const archiveNotice = window.getByRole('region', { name: 'Archive results', exact: true })
    await expect(archiveNotice).toBeVisible()
    await archiveNotice.getByRole('button', { name: 'View', exact: true }).click()
    await archiveNotice
      .getByRole('button', { name: `Undo archive of ${seeded.sessionTitle}`, exact: true })
      .click()
    await expect(parentSidebarButton).toBeVisible()

    await expect
      .poll(() => {
        const db = ReadonlyFixtureDatabase.open(fixture)
        try {
          const parent = db.drizzle
            .select()
            .from(sessions)
            .all()
            .find((row) => row.id === seeded.sessionId)
          const child = db.drizzle
            .select()
            .from(sessions)
            .all()
            .find((row) => row.id === sideChatId)
          return {
            parentArchived: Boolean(parent?.archivedAt),
            childArchived: Boolean(child?.archivedAt),
            childLastOpenedOrdinal: child?.lastOpenedOrdinal ?? null,
          }
        } finally {
          db.close()
        }
      })
      .toEqual({
        parentArchived: false,
        childArchived: false,
        childLastOpenedOrdinal: null,
      })

    await expect(
      navigation.getByRole('button', { name: 'Title from the authorized Turn', exact: true }),
    ).toHaveCount(0)
    await parentSidebarButton.click()
    await window.getByRole('button', { name: 'Side chats', exact: true }).click()
    await expect(listRow).toContainText('Title from the authorized Turn')
    await expect(listRow).toContainText('Part 1 saved.')
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('offers inline @Main anywhere (including CJK), sends via send_parent_message with receipts and live parent permission inheritance', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'scheduling',
  })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedParentSession(fixture, {
      projectName: 'side-chat-main-sync',
      sessionTitle: 'Main sync target session',
      lockTitle: true,
    })
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()
    await openSeededSession(window, seeded.sessionTitle)

    const mainWorkspace = window.getByRole('region', { name: 'Workspace', exact: true })
    const sideChatsPanel = window.getByRole('region', { name: 'Side chats', exact: true })
    const activeStage = sideChatsPanel.locator('[data-stage-state="active"]')

    // Negative check in Main Chat: "@" does not offer @Main and "@Main" stays plain text.
    const mainComposer = mainWorkspace.getByRole('combobox', { name: 'Message' })
    await mainComposer.click()
    await window.keyboard.type('@')
    const mainRecipients = mainWorkspace.getByRole('listbox', {
      name: 'Roles, terminals, and files',
    })
    await expect(mainRecipients).toBeVisible()
    const mainOptionTexts = await mainRecipients.getByRole('option').allInnerTexts()
    expect(mainOptionTexts.some((text) => text.includes('@Main'))).toBe(false)
    await window.keyboard.type('Main ')
    await expect(mainComposer.locator('[data-pact-main-mention="true"]')).toHaveCount(0)
    await mainComposer.fill('')

    await window.getByRole('button', { name: 'Side chats', exact: true }).click()
    await activeStage.getByRole('button', { name: 'New side chat', exact: true }).click()
    await expect(
      activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
    ).toBeVisible()

    // Mid-sentence spaceless CJK ("总结一下结论，让|知晓") opens mention popover with @Main first,
    // inserts @Main without forcing a space, and stays closed while continuing spaceless CJK typing.
    const sideComposer = activeStage.getByRole('combobox', { name: 'Message' })
    await sideComposer.click()
    await window.keyboard.type('总结一下结论，让知晓')
    await window.keyboard.press('ArrowLeft')
    await window.keyboard.press('ArrowLeft')
    await window.keyboard.type('@')

    const recipients = activeStage.getByRole('listbox', { name: 'Roles, terminals, and files' })
    await expect(recipients).toBeVisible()
    const optionTexts = await recipients.getByRole('option').allInnerTexts()
    const mainIndex = optionTexts.findIndex((text) => text.includes('@Main'))
    const advisorIndex = optionTexts.findIndex((text) => text.includes('@advisor'))
    expect(mainIndex).toBe(0)
    expect(advisorIndex).toBe(1)
    expect(optionTexts.some((text) => text.includes('@all'))).toBe(false)

    await recipients.getByRole('option', { name: /@Main/u }).click()
    await expect(recipients).toBeHidden()
    await expect(sideComposer.locator('[data-pact-main-mention="true"]')).toHaveText('@Main')

    // Continue typing spaceless CJK right after @Main -> mention listbox must remain closed.
    await window.keyboard.type('最新进展')
    await expect(recipients).toBeHidden()

    // Send button stays normal "Send message" (never hijacked into "Send to main").
    await expect(
      activeStage.getByRole('button', { name: 'Send to main', exact: true }),
    ).toHaveCount(0)
    const sendButton = activeStage.getByRole('button', { name: 'Send message', exact: true })
    await expect(sendButton).toBeVisible()
    await expect(sendButton).toBeEnabled()

    await window.keyboard.press('End')
    await window.keyboard.type(' [pact-test:send-parent]')
    await sendButton.click()

    await expect(sideComposer).toBeEmpty()
    // Side chat renders the Sent to main chat receipt card (and no legacy sync bar).
    await expect(activeStage.locator('.pact-side-chat-sync-bar')).toHaveCount(0)
    const receipt = activeStage.locator(
      '[data-pact-session-control-receipt="send_session_message"]',
    )
    await expect(receipt).toBeVisible({ timeout: 20_000 })
    await expect(receipt).toContainText('Sent to main chat')

    // Main chat receives the delivered takeaway tagged From side chat (originCrossSession.kind='side_chat').
    await expect(mainWorkspace.getByText('Keep the IPC boundary strict.')).toBeVisible({
      timeout: 20_000,
    })
    const fromBadge = mainWorkspace.getByRole('button', { name: 'From side chat', exact: true })
    await expect(fromBadge).toBeVisible()

    // Clicking From side chat reopens the closed side chat drawer.
    await activeStage.getByRole('button', { name: 'Close side chats', exact: true }).click()
    await expect(sideChatsPanel).toHaveCount(0)
    await fromBadge.click()
    await expect(
      sideChatsPanel
        .locator('[data-stage-state="active"]')
        .getByRole('heading', { name: /总结一下结论/u }),
    ).toBeVisible()

    const [sideChat] = readSideChatRows(fixture, seeded.sessionId)
    expect(sideChat).toBeDefined()
    const db = ReadonlyFixtureDatabase.open(fixture)
    try {
      const mainConversation = db.conversationRepository.read(seeded.sessionId)
      const syncedMessage = mainConversation.messages.find(
        (message) => message.role === 'user' && message.content === 'Keep the IPC boundary strict.',
      )
      expect(syncedMessage?.originCrossSession).toMatchObject({
        kind: 'side_chat',
        sourceSessionId: sideChat!.id,
      })
      expect(syncedMessage?.originCrossSession?.sourceSessionTitle).toContain('总结一下结论')
      expect(syncedMessage?.originCrossSession?.cutoffId).toBeTruthy()
    } finally {
      db.close()
    }
    expect(
      readCutoffRows(fixture).some(
        (cutoff) => cutoff.ownerKind === 'sync_main' && cutoff.sourceSessionId === sideChat!.id,
      ),
    ).toBe(true)

    // Live parent permission inheritance: toggling Main Chat to Full access updates side chat live!
    const permTrigger = mainWorkspace.getByRole('button', {
      name: /permissions for the next task/iu,
    })
    await permTrigger.click()
    await window.getByRole('button', { name: /^Full access/u }).click()
    await expect(window.getByText(/this session and its side chats/iu)).toBeVisible()
    await window.getByRole('button', { name: 'Enable Full access', exact: true }).click()
    await expect
      .poll(() => {
        const checkDb = ReadonlyFixtureDatabase.open(fixture)
        try {
          return checkDb.sessionRepository.find(sideChat!.id)?.settings.lead.permissionMode
        } finally {
          checkDb.close()
        }
      })
      .toBe('full')

    await permTrigger.click()
    await window.getByRole('button', { name: /^Native settings/u }).click()
    await expect
      .poll(() => {
        const checkDb = ReadonlyFixtureDatabase.open(fixture)
        try {
          return checkDb.sessionRepository.find(sideChat!.id)?.settings.lead.permissionMode
        } finally {
          checkDb.close()
        }
      })
      .toBe('native')
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})
