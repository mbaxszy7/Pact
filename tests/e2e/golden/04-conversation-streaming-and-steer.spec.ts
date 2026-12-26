import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import {
  createQueueFixture,
  queueBodyHash,
} from '../../../packages/persistence/src/conversation-queue.test-helper.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function makeFixtureImage(
  page: Page,
  directory: string,
  name: string,
): Promise<{ path: string; sha256: string }> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 400
    canvas.height = 240
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#d3f6e3'
    ctx.fillRect(0, 0, 400, 240)
    ctx.fillStyle = '#0a0d12'
    ctx.font = '24px sans-serif'
    ctx.fillText('Pact Image 4189', 24, 64)
    return canvas.toDataURL('image/png')
  })
  const bytes = Buffer.from(dataUrl.split(',')[1]!, 'base64')
  await mkdir(directory, { recursive: true })
  const path = join(directory, name)
  await writeFile(path, bytes)
  return { path, sha256: createHash('sha256').update(bytes).digest('hex') }
}

async function recordClaudeImageInputs(fixture: RuntimeFixture): Promise<void> {
  const path = join(fixture.directory, 'claude-sdk-fixture.mjs')
  const source = await readFile(path, 'utf8')
  await writeFile(
    path,
    source
      .replace('import { randomUUID }', 'import { randomUUID, createHash }')
      .replace(
        'const count = facts.count + 1',
        `const content = message.message?.content; (facts.imageInputs ??= []).push(Array.isArray(content) ? content.filter(block => block.type === 'image').map(block => ({ mediaType: block.source.media_type, sha256: createHash('sha256').update(Buffer.from(block.source.data, 'base64')).digest('hex') })) : []); const count = facts.count + 1`,
      ),
  )
}

test('LiveActivityBar reveals frameless thought prose on click and folds into Calm Work Log on completion', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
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
    await composer.fill('Stream a live turn with reasoning.')
    await composer.press('Enter')

    const liveToggle = page.locator('[data-pact-live-activity-toggle]')
    await expect(liveToggle).toBeVisible()
    await expect(liveToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('[data-pact-thought-prose="true"]')).toHaveCount(0)

    await liveToggle.click()
    await expect(liveToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator('[data-pact-thought-prose="true"]')).toContainText(
      'Reviewing current request.',
    )

    await expect(page.getByText('Background result complete.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0)
    const settledToggle = page.locator('[data-pact-work-log-segment="0"] > button')
    await expect(settledToggle).toBeVisible()
    await expect(settledToggle).toHaveText(/^Worked for \d+[sm]$/u)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Segmented Steer keeps chronological bubbles, independent Calm Work Logs, Comment jump, and returned draft across restart', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const seeded = await createQueueFixture(
      fixture.databaseFile,
      await fixture.createProjectDirectory('steer-segmented', false),
    )
    const run = seeded.root()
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
      type: 'text.delta',
      agentId: 'codex',
      turnId: run.nativeTurnId,
      outputId: 'answer',
      text: 'Intermediate response.',
    })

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
    const returned = seeded.queue(run, 'Restore this returned message')
    seeded.repo.returnQueuedConversationMessage({ ...returned, phase: 'return' })
    seeded.repo.saveCommentDraft({
      mode: 'create',
      sessionId,
      commentId: randomUUID(),
      expectedCommentsRevision: seeded.drafts().commentsRevision,
      body: 'Navigate to frozen source',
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

    const messages = page.locator('[data-pact-message-id]')
    await expect(messages).toHaveCount(6)
    await expect(messages.nth(1)).toContainText('Initial response.')
    await expect(messages.nth(2)).toContainText('First supplement')
    await expect(messages.nth(3)).toContainText('Intermediate response.')
    await expect(messages.nth(4)).toContainText('Second supplement')
    await expect(messages.nth(5)).toContainText('Full final response.')

    const seg0Toggle = page.locator('[data-pact-work-log-segment="0"] > button')
    const seg1Toggle = page.locator('[data-pact-work-log-segment="1"] > button')
    const seg2Toggle = page.locator('[data-pact-work-log-segment="2"] > button')
    await seg0Toggle.click()
    await expect(page.getByRole('button', { name: 'Read 2 files', exact: true })).toBeVisible()
    await seg1Toggle.click()
    await expect(page.locator('[data-pact-activity-status="failed"]')).toBeVisible()
    await seg2Toggle.click()
    await expect(page.getByText('Read the supplied scope', { exact: true })).toBeVisible()

    // Comment navigation targets the live M1 segment directly.
    await page.getByRole('button', { name: 'Return to Comment source', exact: true }).click()
    await expect(page.locator(`[data-pact-message-id="${sourceMessageId}"]`)).toContainText(
      'Initial response.',
    )

    // Restoring returned queued input survives cold restart cleanly.
    await page.getByRole('button', { name: 'Restore returned message', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toHaveText(
      'Restore this returned message',
    )
    await quitPact(app, page)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.getByRole('button', { name: 'Queue regression', exact: true }).click()
    await expect(page.locator('[data-pact-message-id]')).toHaveCount(6)
    await page.getByRole('button', { name: 'Restore returned message', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toHaveText(
      'Restore this returned message',
    )
    await quitPact(app, page)
    app = undefined
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('attaches images, delivers exact bytes to Lead, opens Gallery, and persists across cold restart', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'complete',
  })
  await recordClaudeImageInputs(fixture)
  let app: ElectronApplication | undefined
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const createdAt = new Date().toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Image workspace',
        directoryPath: await fixture.createProjectDirectory('golden-images'),
        kind: 'directory',
        createdAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Image Session', createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
    } finally {
      db.close()
    }

    app = await fixture.launch()
    let page = await app.firstWindow()
    await page.locator(`[data-session-menu="${sessionId}"] > button`).first().click()
    const image = await makeFixtureImage(page, join(fixture.directory, 'images'), 'design-1.png')

    await app.evaluate(({ dialog }, filePath) => {
      Reflect.set(dialog, 'showOpenDialog', async () => ({
        canceled: false,
        filePaths: [filePath],
      }))
    }, image.path)
    await page.getByRole('button', { name: 'Add images', exact: true }).click()
    const preview = page.getByLabel('Attached images').locator('img').first()
    await expect(preview).toBeVisible()

    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Inspect this layout screenshot.')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect(page.getByText('Claude fixture response.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })

    const facts = await fixture.readClaudeFacts()
    const imageInputs = Reflect.get(facts, 'imageInputs')
    expect(Array.isArray(imageInputs) ? imageInputs[0] : undefined).toEqual([
      { mediaType: 'image/png', sha256: image.sha256 },
    ])

    // Cold restart preserves sent image thumbnail and Gallery preview.
    await quitPact(app)
    app = await fixture.launch()
    page = await app.firstWindow()
    await page.locator(`[data-session-menu="${sessionId}"] > button`).first().click()
    const sentThumbnail = page
      .getByRole('button', { name: 'Preview design-1.png', exact: true })
      .first()
    await expect(sentThumbnail).toBeVisible()
    await sentThumbnail.click()
    const dialog = page.getByRole('dialog', { name: 'Image preview', exact: true })
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)

    const persisted = await page.evaluate(async (id) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.getConversation({ scope: 'messages', sessionId: id })
      if (!res.ok || res.value.scope !== 'messages') throw new Error('Read failed')
      return res.value.messages[0]?.kind === 'complete'
        ? (res.value.messages[0].message.images?.length ?? 0)
        : 0
    }, sessionId)
    expect(persisted).toBe(1)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Cross-session send_session_message dispatches directly with per-turn clamping on idle full target and live-steers busy ask target via default auto', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'scheduling',
    codexAppServer: 'scheduling',
  })
  let app: ElectronApplication | undefined
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectA = randomUUID()
    const projectB = randomUUID()
    const projectC = randomUUID()
    const sessionA = randomUUID()
    const sessionB = randomUUID()
    const sessionC = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: projectA,
        name: 'Cross Send A',
        directoryPath: await fixture.createProjectDirectory('cross-send-a'),
        kind: 'git',
        createdAt: now,
      })
      db.projectCatalogRepository.add({
        id: projectB,
        name: 'Cross Send B',
        directoryPath: await fixture.createProjectDirectory('cross-send-b'),
        kind: 'git',
        createdAt: now,
      })
      db.projectCatalogRepository.add({
        id: projectC,
        name: 'Cross Send C',
        directoryPath: await fixture.createProjectDirectory('cross-send-c'),
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionA, projectId: projectA, title: 'Sender Ask', createdAt: now },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          permissionMode: 'ask',
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      db.sessionRepository.create(
        { id: sessionB, projectId: projectB, title: 'Idle Target Full', createdAt: now },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          permissionMode: 'full',
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
        null,
        undefined,
        undefined,
        { confirmedFullAccess: true },
      )
      db.sessionRepository.create(
        { id: sessionC, projectId: projectC, title: 'Busy Target Ask', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          permissionMode: 'ask',
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      db.close()
    }

    app = await fixture.launch()
    const page = await app.firstWindow()

    // 1. ask Session A -> idle full Session B: executes directly without pausing in Queue, clamped to 'ask'.
    await page.getByRole('button', { name: 'Sender Ask', exact: true }).click()
    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill(`[pact-test:send-session:${sessionB}]`)
    await composer.press('Enter')
    await expect(page.getByText('Dispatched cross-session ping.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })

    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            const res = await bridge.getConversation({ scope: 'messages', sessionId: id })
            const settingsRes = await bridge.getSessionSettings(id)
            if (!res.ok || res.value.scope !== 'messages') return { text: '', perm: '' }
            const reply = res.value.messages.find(
              (entry) =>
                entry.kind === 'complete' &&
                entry.message.role === 'assistant' &&
                entry.message.content.includes('Cross-session target replied.'),
            )
            return {
              text: reply?.kind === 'complete' ? reply.message.content : '',
              perm: res.value.header.latestRun?.permissionMode ?? '',
              savedPerm: settingsRes.ok
                ? (settingsRes.value.session.settings.lead.permissionMode ?? '')
                : '',
              queueState: res.value.header.queue?.input?.state ?? '',
            }
          }, sessionB),
        { timeout: 30_000 },
      )
      .toMatchObject({
        text: 'Cross-session target replied.',
        perm: 'ask',
        savedPerm: 'full',
        queueState: '',
      })

    // 2. Start held turn on ask Session C, then send from ask Session A omitting delivery (defaults to 'auto').
    await page.locator(`[data-session-menu="${sessionC}"] > button`).first().click()
    await composer.fill('[pact-test:hold:busy-c]')
    await composer.press('Enter')

    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            const res = await bridge.getConversation({ scope: 'messages', sessionId: id })
            if (!res.ok || res.value.scope !== 'messages') return ''
            return res.value.header.latestRun?.dispatchPhase ?? ''
          }, sessionC),
        { timeout: 30_000 },
      )
      .toBe('accepted')

    await page.locator(`[data-session-menu="${sessionA}"] > button`).first().click()
    await composer.fill(`[pact-test:send-session:${sessionC}]`)
    await composer.press('Enter')

    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ senderId, targetId }) => {
              const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
              const res = await bridge.getConversation({ scope: 'messages', sessionId: senderId })
              if (!res.ok || res.value.scope !== 'messages') return ''
              const action = res.value.sessionControlActions?.find(
                (entry) => entry.targetSessionId === targetId,
              )
              return action?.summary.deliveryStatus ?? ''
            },
            { senderId: sessionA, targetId: sessionC },
          ),
        { timeout: 30_000 },
      )
      .toBe('steered')

    await writeFile(join(fixture.directory, 'release-busy-c'), 'ready')
    await page.locator(`[data-session-menu="${sessionC}"] > button`).first().click()
    await expect(page.getByText('Cross-session ping [pact-test:pong]')).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.getByText('Held turn settled busy-c', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
  } finally {
    await writeFile(join(fixture.directory, 'release-busy-c'), 'ready').catch(() => undefined)
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
