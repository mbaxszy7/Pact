import { expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import type { DesktopBridge } from '../../packages/contracts/src/index.js'

import { defaultBuiltInAdvisorRole } from '../../packages/contracts/src/index.js'
import { PactDatabase } from '../../packages/persistence/src/index.js'
import {
  agentRuns,
  anchoredComments,
  conversationMessages,
} from '../../packages/persistence/src/schema/index.js'
import { quitPact } from './native-quit.js'
import { test } from './runtime-fixture.js'
import { createRuntimeFixture, type RuntimeFixture } from './runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../packages/persistence/drizzle')

async function seed(fixture: RuntimeFixture) {
  const directory = await fixture.createProjectDirectory('input-return', false)
  const database = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const sessionId = randomUUID(),
    projectId = randomUUID(),
    createdAt = new Date().toISOString()
  try {
    database.projectCatalogRepository.add({
      id: projectId,
      name: 'Input return',
      directoryPath: directory,
      kind: 'directory',
      createdAt,
    })
    database.sessionRepository.create(
      { id: sessionId, projectId, title: 'Input return Session', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: randomUUID(),
            slug: 'worker',
            isBuiltin: false,
            displayName: 'Worker',
            specialty: 'Persistent Codex worker role',
            capability: 'write',
            writeScope: null,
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
  } finally {
    database.close()
  }
  return { sessionId, projectId }
}

for (const keepNewDraft of [false, true]) {
  test(
    `Rebuild returns rejected Codex input and Comments with frozen routing; new draft ${keepNewDraft ? 'preserved' : 'empty'}`,
    { tag: '@deterministic' },
    async () => {
      test.setTimeout(120_000)
      const fixture = await createRuntimeFixture({ codexAppServer: 'writer_rejected_once' })
      let app: Awaited<ReturnType<typeof fixture.launch>> | undefined
      try {
        const { sessionId, projectId } = await seed(fixture)
        app = await fixture.launch()
        let page = await app.firstWindow()
        await page.getByRole('button', { name: 'Input return Session', exact: true }).click()
        let composer = page.getByRole('combobox', { name: 'Message', exact: true })
        await composer.fill('@worker First native request')
        await composer.press('Enter')
        await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()
        await expect(composer).toBeEnabled()
        const comment = await page.evaluate(async (id) => {
          const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
          const history = await bridge.getConversation({ scope: 'messages', sessionId: id })
          if (!history.ok || history.value.scope !== 'messages')
            throw new Error('History unavailable')
          const answer = history.value.messages.find(
            (entry) => entry.kind === 'complete' && entry.message.role === 'assistant',
          )
          if (!answer || answer.kind !== 'complete') throw new Error('Answer unavailable')
          const text = answer.message.content
          const hash = [
            ...new Uint8Array(
              await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
            ),
          ]
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('')
          const commentId = crypto.randomUUID()
          const saved = await bridge.saveCommentDraft({
            mode: 'create',
            sessionId: id,
            commentId,
            expectedCommentsRevision: history.value.header.commentsRevision,
            body: 'Retain this anchored instruction',
            anchor: {
              type: 'message',
              messageId: answer.message.id,
              contentHash: hash,
              textBasis: 'markdown-visible-v2',
              startOffset: 0,
              endOffset: text.length,
              quote: text,
            },
          })
          if (!saved.ok) throw new Error(saved.error.message)
          return commentId
        }, sessionId)
        await expect(
          page.getByRole('button', { name: 'Remove Comment draft', exact: true }),
        ).toHaveCount(1)
        await composer.fill('@worker Previous rejected request')
        await composer.press('Enter')
        if (keepNewDraft) {
          await expect.poll(() => composer.textContent()).toBe('')
          await composer.fill('Keep my newer draft')
        }
        await expect(page.getByRole('button', { name: 'Rebuild…', exact: true })).toBeVisible()
        expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(1)
        await page.getByRole('button', { name: 'Rebuild…', exact: true }).click()
        await page.getByRole('button', { name: 'Confirm rebuild', exact: true }).click()
        await expect(page.getByText('Codex native session rebuilt', { exact: true })).toBeVisible({
          timeout: 15_000,
        })
        if (keepNewDraft) {
          await expect.poll(() => composer.textContent()).toBe('Keep my newer draft')
          await expect(
            page.getByText('Previous unsent message is available', { exact: true }),
          ).toBeVisible()
          await expect(
            page.getByRole('button', { name: 'Restore to input', exact: true }),
          ).toBeDisabled()
          await composer.fill('')
        }
        await expect.poll(() => composer.textContent()).toBe('@worker Previous rejected request')
        await expect(
          page.getByRole('button', { name: 'Remove Comment draft', exact: true }),
        ).toHaveCount(1)
        await expect(page.getByText('Unsent message restored', { exact: true })).toBeVisible()
        expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(1)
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
            throw new Error('Recovery unavailable')
          return {
            recovery: history.value.header.rebuildInputRecovery,
            commentIds: drafts.value.comments.map((entry) => entry.id),
            bodies: drafts.value.comments.map((entry) => entry.body),
          }
        }, sessionId)
        expect(restored.recovery?.route).toEqual({ type: 'agent', agentId: 'codex' })
        expect(restored.recovery?.state).toBe('installed')
        expect(restored.commentIds).not.toContain(comment)
        expect(restored.bodies).toEqual(['Retain this anchored instruction'])
        if (!keepNewDraft) {
          // The catalog owns the title; opening Settings also probes native models,
          // which is unrelated to returning the original input across restart.
          const title = await page.evaluate(
            async ({ projectId: projectKey, sessionId: sessionKey }) => {
              const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
              const catalog = await bridge.getSessionCatalog(projectKey)
              if (!catalog.ok) throw new Error(`Session catalog unavailable: ${catalog.error.code}`)
              const session = catalog.value.sessions.find((entry) => entry.id === sessionKey)
              if (!session) throw new Error('Restored Session missing from its catalog')
              return session.title
            },
            { projectId, sessionId },
          )
          await quitPact(app)
          app = await fixture.launch()
          page = await app.firstWindow()
          await page.getByRole('button', { name: title, exact: true }).click()
          composer = page.getByRole('combobox', { name: 'Message', exact: true })
          await expect.poll(() => composer.textContent()).toBe('@worker Previous rejected request')
          await expect(
            page.getByRole('button', { name: 'Remove Comment draft', exact: true }),
          ).toHaveCount(1)
          expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(1)
        }
        await composer.press('Enter')
        await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toHaveCount(2)
        expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(2)
        await expect.poll(() => composer.textContent()).toBe('')
        await quitPact(app)
        app = undefined
        const database = await PactDatabase.open({
          filePath: fixture.databaseFile,
          migrationsFolder,
        })
        try {
          const runs = database.drizzle.select().from(agentRuns).all()
          expect(runs.filter((run) => run.failureKind === 'native_session_occupied')).toHaveLength(
            1,
          )
          expect(
            runs.filter((run) => run.status === 'completed' && run.agentId === 'codex'),
          ).toHaveLength(2)
          const original = database.drizzle
            .select()
            .from(conversationMessages)
            .all()
            .find((message) => message.id === restored.recovery?.messageId)
          expect(original?.isVisible).toBe(false)
          expect(original?.content).toBe('@worker Previous rejected request')
          const comments = database.drizzle.select().from(anchoredComments).all()
          expect(comments.find((entry) => entry.id === comment)?.sentWithMessageId).toBe(
            original?.id,
          )
          expect(comments).toHaveLength(2)
        } finally {
          database.close()
        }
      } finally {
        if (app) await quitPact(app)
        await fixture.dispose()
      }
    },
  )
}

test(
  'native question replaces Message and restores its unsent draft without an extra Stop footer',
  { tag: '@deterministic' },
  async () => {
    const fixture = await createRuntimeFixture({ codexAppServer: 'native_question' })
    let app: Awaited<ReturnType<typeof fixture.launch>> | undefined
    try {
      await seed(fixture)
      app = await fixture.launch()
      const page = await app.firstWindow()
      await page.getByRole('button', { name: 'Input return Session', exact: true }).click()
      const composer = page.getByRole('combobox', { name: 'Message', exact: true })
      await composer.fill('@worker Ask for a cancellation scope')
      await composer.press('Enter')
      await expect.poll(() => composer.textContent()).toBe('')
      await composer.fill('Keep this ordinary message draft')
      await expect(page.getByText('Worker needs your input', { exact: true })).toBeVisible()
      await expect(composer).toHaveCount(0)
      await expect(
        page.getByText('Your message draft is kept while you answer.', { exact: true }),
      ).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
      await page.getByRole('radio', { name: /Current request/ }).check()
      await page.getByRole('button', { name: 'Submit answers', exact: true }).click()
      await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()
      await expect(composer).toBeVisible()
      await expect.poll(() => composer.textContent()).toBe('Keep this ordinary message draft')
      expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(1)
    } finally {
      if (app) await quitPact(app)
      await fixture.dispose()
    }
  },
)

test(
  'asks for missing information without a manual Composer setup',
  { tag: '@deterministic' },
  async ({ runtimeOwnership: _owned }, testInfo) => {
    const fixture = await createRuntimeFixture({ codexAppServer: 'native_question' })
    let app: Awaited<ReturnType<typeof fixture.launch>> | undefined
    try {
      await seed(fixture)
      app = await fixture.launch()
      const page = await app.firstWindow()
      await page.getByRole('button', { name: 'Input return Session', exact: true }).click()
      const composer = page.getByRole('combobox', { name: 'Message', exact: true })
      await expect(composer).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('composer.png') })
      await expect(page.getByRole('button', { name: 'Reserve a detail', exact: true })).toHaveCount(
        0,
      )
      await expect(
        page.getByRole('textbox', { name: 'Question to ask me', exact: true }),
      ).toHaveCount(0)
      const appearance = await page.evaluate(async () => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const current = await bridge.getAppearanceSettings()
        if (!current.ok) return current
        return bridge.updateAppearanceSettings({
          expectedRevision: current.value.requested.revision,
          theme: 'dark',
        })
      })
      expect(appearance.ok).toBe(true)
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
      await page.screenshot({
        path: testInfo.outputPath('composer-dark.png'),
        animations: 'disabled',
      })
      await composer.fill('@worker Ask for a cancellation scope')
      await composer.press('Enter')
      await expect(page.getByText('Worker needs your input', { exact: true })).toBeVisible()
      await expect(composer).toHaveCount(0)
      await expect(page.locator('.input-replacement[data-transitioning="true"]')).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('question.png') })
      await page.getByRole('radio', { name: /Current request/ }).check()
      await page.getByRole('button', { name: 'Submit answers', exact: true }).click()
      await expect(page.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()
      await expect(page.getByText('Worker needs your input', { exact: true })).toHaveCount(0)
      await expect(composer).toBeVisible()
      await expect(page.getByRole('button', { name: 'Reserve a detail', exact: true })).toHaveCount(
        0,
      )
      expect((await fixture.readCodexFacts()).modelStarts).toHaveLength(1)
      await page.screenshot({ path: testInfo.outputPath('continued.png') })
    } finally {
      if (app) await quitPact(app)
      await fixture.dispose()
    }
  },
)
