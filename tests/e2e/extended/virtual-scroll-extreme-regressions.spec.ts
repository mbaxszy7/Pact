import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import {
  diagnosticRecordSchema,
  type DiagnosticRecord,
} from '../../../packages/contracts/src/diagnostics.js'
import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRunActivities,
  agentRuns,
  anchoredComments,
  conversationMessages,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const createdAt = '2026-09-26T00:00:00.000Z'

async function setContentSize(
  electronApp: ElectronApplication,
  window: Page,
  width: number,
  height: number,
): Promise<void> {
  await electronApp.evaluate(
    ({ BrowserWindow }, size) => {
      const mainWindow = BrowserWindow.getAllWindows().at(0)
      if (!mainWindow) throw new Error('Main Electron window was not available.')
      mainWindow.setContentSize(size.width, size.height)
    },
    { width, height },
  )
  await expect
    .poll(() => window.evaluate(() => [globalThis.innerWidth, globalThis.innerHeight]))
    .toEqual([width, height])
}

async function waitFrames(window: Page, count = 2): Promise<void> {
  await window.evaluate(
    (frames) =>
      new Promise<void>((resolveFrames) => {
        let remaining = frames
        const step = () => {
          remaining -= 1
          if (remaining <= 0) resolveFrames()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
    count,
  )
}

async function readScrollMetrics(window: Page): Promise<{
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  distanceFromBottom: number
}> {
  return window.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-pact-transcript]')!
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      distanceFromBottom: Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
    }
  })
}

async function readScrollJumpDiagnostics(
  fixture: RuntimeFixture,
  window: Page,
): Promise<DiagnosticRecord[]> {
  await window.evaluate(async () => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    await bridge.getDiagnosticStatus?.()
  })
  const logPath = join(dirname(fixture.databaseFile), 'logs/development/pact-0.jsonl')
  let text = ''
  try {
    text = await readFile(logPath, 'utf8')
  } catch {
    return []
  }
  const lines = text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
  const records: DiagnosticRecord[] = []
  for (const line of lines) {
    const parsed = diagnosticRecordSchema.safeParse(JSON.parse(line))
    if (parsed.success && parsed.data.scrollJump) {
      records.push(parsed.data)
    }
  }
  return records
}

async function seedMessagesSession(
  fixture: RuntimeFixture,
  options: {
    readonly projectName: string
    readonly projectDirName: string
    readonly sessions: ReadonlyArray<{
      readonly title: string
      readonly count: number
      readonly contentFor: (sequence: number) => string
      readonly commentOnSequence?: number | undefined
      readonly workLogSequence?: number | undefined
    }>
  },
): Promise<{
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string
    readonly title: string
    readonly messageIds: readonly string[]
  }>
}> {
  const database = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const directoryPath = await fixture.createProjectDirectory(options.projectDirName)
  const seededSessions: Array<{
    readonly sessionId: string
    readonly title: string
    readonly messageIds: readonly string[]
  }> = []
  try {
    database.projectCatalogRepository.add({
      id: projectId,
      name: options.projectName,
      directoryPath,
      kind: 'git',
      createdAt,
    })
    for (const spec of options.sessions) {
      const sessionId = randomUUID()
      database.sessionRepository.create(
        { id: sessionId, projectId, title: spec.title, createdAt },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      const messageIds = Array.from({ length: spec.count }, () => randomUUID())
      const workLogRunId = spec.workLogSequence !== undefined ? randomUUID() : undefined
      if (workLogRunId && spec.workLogSequence !== undefined) {
        const userIdx = Math.max(0, spec.workLogSequence - 1)
        database.drizzle
          .insert(agentRuns)
          .values({
            id: workLogRunId,
            sessionId,
            userMessageId: messageIds[userIdx]!,
            agentId: 'codex',
            contextMode: 'incremental_handoff',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            model: 'gpt-5.6-sol',
            effort: 'high',
            createdAt,
            updatedAt: createdAt,
          })
          .run()
      }
      const rows = messageIds.map((id, sequence) => {
        const role = sequence % 2 === 0 ? ('user' as const) : ('assistant' as const)
        const attachWorkLog =
          workLogRunId !== undefined &&
          spec.workLogSequence !== undefined &&
          (sequence === spec.workLogSequence || sequence === Math.max(0, spec.workLogSequence - 1))
        return {
          id,
          sessionId,
          ...(attachWorkLog ? { runId: workLogRunId } : {}),
          role,
          ...(role === 'assistant' ? { agentId: 'codex' as const } : {}),
          content: spec.contentFor(sequence),
          contentRevision: 0,
          state: 'complete' as const,
          sequence,
          createdAt,
          updatedAt: createdAt,
        }
      })
      database.drizzle.transaction((tx) => {
        for (let offset = 0; offset < rows.length; offset += 50) {
          tx.insert(conversationMessages)
            .values(rows.slice(offset, offset + 50))
            .run()
        }
      })
      if (workLogRunId) {
        database.drizzle
          .insert(agentRunActivities)
          .values(
            Array.from({ length: 50 }, (_, sequence) => ({
              id: randomUUID(),
              sessionId,
              runId: workLogRunId,
              agentId: 'codex' as const,
              nativeId: `extreme-step-${sequence}`,
              kind: 'reasoning' as const,
              title: `Step ${sequence + 1}`,
              detail: `Expanded reasoning detail for step ${sequence + 1}.\n`.repeat(3),
              detailRevision: 0,
              status: 'completed' as const,
              sequence,
              createdAt,
              updatedAt: createdAt,
            })),
          )
          .run()
      }
      if (spec.commentOnSequence !== undefined) {
        const sourceId = messageIds[spec.commentOnSequence]!
        const sourceContent = rows[spec.commentOnSequence]!.content
        const sentWithId = messageIds[spec.count - 2]!
        database.drizzle
          .insert(anchoredComments)
          .values({
            id: randomUUID(),
            sessionId,
            body: `Comment on ${spec.commentOnSequence}`,
            anchorJson: JSON.stringify({
              type: 'message',
              messageId: sourceId,
              contentHash: createHash('sha256').update(sourceContent).digest('hex'),
              textBasis: 'markdown-visible-v2',
              startOffset: 0,
              endOffset: sourceContent.length,
              quote: sourceContent,
            }),
            createdAt,
            updatedAt: createdAt,
            sentWithMessageId: sentWithId,
            position: 0,
          })
          .run()
      }
      seededSessions.push({ sessionId, title: spec.title, messageIds })
    }
  } finally {
    database.close()
  }
  return { sessions: seededSessions }
}

test('E1 + E7: Turn Timeline cross-page convergence, mid-convergence wheel cancellation, pinned Comment A3 guard, and submit from deep history', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'retry_progress',
  })
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'Timeline Extreme Project',
    projectDirName: 'timeline-extreme-project',
    sessions: [
      {
        title: 'Timeline & Deep History Session',
        count: 300,
        commentOnSequence: 50,
        contentFor: (seq) => {
          if (seq === 50) return 'History message 50'
          if (seq % 2 === 0) return `Timeline turn prompt ${seq / 2}`
          if (seq >= 153 && seq <= 167 && seq % 2 === 1) {
            return `[Overestimated summary ${seq}](https://example.com/${'segment/'.repeat(450)})`
          }
          return `Assistant answer for turn ${(seq - 1) / 2}`
        },
      },
    ],
  })
  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await setContentSize(app, window, 1440, 920)
    await window.getByRole('button', { name: seeded.sessions[0]!.title, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    const timeline = window.locator('[data-pact-turn-timeline]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')
    await expect(timeline).toHaveAttribute('data-fits', 'true')

    // Jump to pinned historical Comment source at seq 50.
    await window
      .getByRole('button', { name: '“History message 50” Comment on 50', exact: true })
      .click()
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '50')
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()

    // E7: Clear selection and scroll to bottom of the pinned source window; A3 guard prevents runaway loadNewer loops.
    await window.evaluate(() => globalThis.getSelection()?.removeAllRanges())
    const readsBefore = await window.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.getRuntimeHealth()
      return res.ok && res.value.conversation ? res.value.conversation.completeReads : 0
    })
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: 600, bubbles: true }))
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    await window.waitForTimeout(450)
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    const readsAfter = await window.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.getRuntimeHealth()
      return res.ok && res.value.conversation ? res.value.conversation.completeReads : 0
    })
    expect(readsAfter - readsBefore).toBeLessThanOrEqual(2)

    // E1: Click Turn Timeline dot for turn 80 (seq 160, surrounded by overestimated unmeasured rows).
    const targetMessageId = seeded.sessions[0]!.messageIds[160]!
    const targetDot = window.getByRole('button', { name: /Timeline turn prompt 80/u })
    await expect(targetDot).toBeVisible()
    await targetDot.click()

    const targetRow = window.locator(`[data-pact-message-id="${targetMessageId}"]`)
    await expect(targetRow).toHaveCount(1)
    await expect(targetRow).toHaveAttribute('data-pact-comment-pulse', 'true')
    await expect
      .poll(() =>
        window.evaluate((id) => {
          const vp = document.querySelector<HTMLElement>('[data-pact-transcript]')
          const el = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
          if (!vp || !el) return Number.POSITIVE_INFINITY
          return Math.abs(el.getBoundingClientRect().top - vp.getBoundingClientRect().top - 28)
        }, targetMessageId),
      )
      .toBeLessThanOrEqual(6)
    await expect(targetDot).toHaveAttribute('data-active', 'true')

    // E1: Mid-convergence user wheel immediately cancels target convergence (does not yank back).
    const earlierDot = window.getByRole('button', { name: /Timeline turn prompt 75/u })
    await earlierDot.click()
    await waitFrames(window, 1)
    const userTargetTop = await transcript.evaluate((el) => {
      const next = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + 420)
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: 420, bubbles: true }))
      el.scrollTop = next
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
      return el.scrollTop
    })
    await waitFrames(window, 6)
    const afterWheelMetrics = await readScrollMetrics(window)
    expect(Math.abs(afterWheelMetrics.scrollTop - userTargetTop)).toBeLessThanOrEqual(80)

    // E7: Submitting a prompt directly from a deep historical window retires history and lands at live tail.
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()
    const composer = window.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Submit from deep history.')
    await composer.press('Enter')
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)
    await expect(window.getByText('Submit from deep history.', { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    await expect(window.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    const finalMetrics = await readScrollMetrics(window)
    expect(finalMetrics.distanceFromBottom).toBeLessThan(400)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E2 + E6: Active pointer-drag offscreen selection pinning, 100-message protected-selection eviction lock, and rapid Session A <-> Session B switching during live streaming', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
  })
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'Selection & Switch Project',
    projectDirName: 'selection-switch-project',
    sessions: [
      {
        title: 'Session A History',
        count: 150,
        contentFor: (seq) => `Session A record ${seq} selectable body text`,
      },
      {
        title: 'Session B Live',
        count: 120,
        contentFor: (seq) => `Session B record ${seq} baseline text`,
      },
    ],
  })
  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: 'Session A History', exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')

    // Load 4 older pages in Session A so resident window is 25..124 (100 messages).
    for (let page = 0; page < 4; page += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait sequentially for each bounded page commit.
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
        el.scrollTop = 0
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Confirm oldest sequence shifted by 25.
      await expect(virtualTranscript).toHaveAttribute(
        'data-pact-oldest-sequence',
        String(150 - 25 * (page + 2)),
      )
      // oxlint-disable-next-line eslint/no-await-in-loop -- Confirm page settled before next request.
      await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    }
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '100')

    // Park near seq 45 and start an active pointer-drag selection (pointerdown without pointerup).
    await transcript.evaluate((el) => {
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.2)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 2)
    const selected = await window.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const vp = scroller.getBoundingClientRect()
      const row = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].find(
        (candidate) => {
          const rect = candidate.getBoundingClientRect()
          return rect.top >= vp.top && rect.bottom <= vp.bottom
        },
      )!
      const content = row.querySelector<HTMLElement>('[data-pact-message-content]')!
      content.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))
      const range = document.createRange()
      range.selectNodeContents(content)
      const selection = globalThis.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      return {
        id: row.dataset.pactMessageId!,
        quote: selection.toString(),
        startTop: scroller.scrollTop,
      }
    })
    expect(selected.quote.length).toBeGreaterThan(5)
    await waitFrames(window, 2)

    // E2: Scroll downward 2.5x viewport WHILE pointer is still down -> row stays pinned and selection intact!
    await transcript.evaluate((el) => {
      const delta = Math.max(1500, Math.ceil(el.clientHeight * 2.5))
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: delta, bubbles: true }))
      el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + delta)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 2)
    await expect(window.locator(`[data-pact-message-id="${selected.id}"]`)).toHaveCount(1)
    expect(await window.evaluate(() => globalThis.getSelection()?.toString())).toBe(selected.quote)

    // Scroll near the top of the 25..124 window, release pointer, then select a top visible row
    // (which remains visible in viewport at scrollTop = 0) and verify 100-message protected selection
    // blocks loadOlder eviction while visible!
    await transcript.evaluate((el) => {
      globalThis.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }))
      el.scrollTop = 120
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 2)
    const topSelected = await window.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const vp = scroller.getBoundingClientRect()
      const row = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].find(
        (candidate) => {
          const rect = candidate.getBoundingClientRect()
          return rect.top >= vp.top && rect.bottom <= vp.top + Math.min(360, vp.height * 0.5)
        },
      )!
      const content = row.querySelector<HTMLElement>('[data-pact-message-content]')!
      const range = document.createRange()
      range.selectNodeContents(content)
      const selection = globalThis.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      return { id: row.dataset.pactMessageId!, quote: selection.toString() }
    })
    expect(topSelected.quote.length).toBeGreaterThan(5)
    await waitFrames(window, 2)
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await window.waitForTimeout(350)
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '25')
    expect(await window.evaluate(() => globalThis.getSelection()?.toString())).toBe(
      topSelected.quote,
    )

    // After pointerup, scrolling the ordinary selection completely offscreen disposes it cleanly.
    await transcript.evaluate((el) => {
      const delta = Math.max(1800, Math.ceil(el.clientHeight * 3))
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: delta, bubbles: true }))
      el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + delta)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect.poll(() => window.evaluate(() => globalThis.getSelection()?.toString())).toBe('')

    // E6: Session A stays in older history; switch to Session B, start live stream, rapidly bounce A <-> B.
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()
    await window.getByRole('button', { name: 'Session B Live', exact: true }).click()
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')
    await expect
      .poll(async () => (await readScrollMetrics(window)).distanceFromBottom)
      .toBeLessThanOrEqual(48)

    const composer = window.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Stream in Session B.')
    await composer.press('Enter')
    await expect(window.locator('[data-pact-live-activity-toggle]')).toBeVisible({
      timeout: 10_000,
    })

    // Rapid bounce Session B -> Session A -> Session B while streaming continues.
    const sessionAButton = window.locator(
      `[data-session-menu="${seeded.sessions[0]!.sessionId}"] button[data-nav-primary]`,
    )
    const sessionBButton = window.locator(
      `[data-session-menu="${seeded.sessions[1]!.sessionId}"] button[data-nav-primary]`,
    )
    await sessionAButton.click()
    await waitFrames(window, 2)
    await sessionBButton.click()
    await expect(window.getByText('Background result complete.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'Scroll to bottom', exact: true })).toHaveCount(
      0,
    )
    const sessionBMetrics = await readScrollMetrics(window)
    expect(sessionBMetrics.distanceFromBottom).toBeLessThanOrEqual(48)
    expect(seeded.sessions[1]!.sessionId).toBeTruthy()
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E3 + E4 + E5: Nested <pre> wheel isolation during streaming, width resize + Composer growth + Work Log non-overlap, and scrollbar track-click / Home / button Space isolation', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
  })
  const wideCodeBlock = [
    '```ts',
    ...Array.from(
      { length: 45 },
      (_, idx) =>
        `export const line_${idx} = "${'wide_nested_scrollable_segment_'.repeat(8)}${idx}"`,
    ),
    '```',
  ].join('\n')
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'Nested Resize Input Project',
    projectDirName: 'nested-resize-input-project',
    sessions: [
      {
        title: 'Nested & Resize Session',
        count: 40,
        workLogSequence: 25,
        contentFor: (seq) => {
          if (seq <= 2) {
            return `[Top overestimated link ${seq}](https://example.com/${'segment/'.repeat(450)})`
          }
          if (seq === 39) return `Inspect this code block:\n\n${wideCodeBlock}`
          return `Resize fixture message ${seq}\n\n${'Paragraph detail line.\n\n'.repeat((seq % 3) + 1)}`
        },
      },
    ],
  })
  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await setContentSize(app, window, 1080, 900)
    await window.getByRole('button', { name: seeded.sessions[0]!.title, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')
    await expect
      .poll(async () => (await readScrollMetrics(window)).distanceFromBottom)
      .toBeLessThanOrEqual(28)

    // E4 (follow_tail): Multi-line Composer growth + dynamic window width resize keep bottom pinned.
    const composer = window.getByRole('combobox', { name: 'Message', exact: true })
    await composer.click()
    for (let line = 0; line < 6; line += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Type multi-line draft sequentially to grow Composer height.
      await window.keyboard.type(`Draft growth line ${line}`)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Insert newline without submitting.
      await window.keyboard.press('Shift+Enter')
    }
    await setContentSize(app, window, 940, 900)
    await waitFrames(window, 3)
    expect((await readScrollMetrics(window)).distanceFromBottom).toBeLessThanOrEqual(28)
    await setContentSize(app, window, 1280, 900)
    await waitFrames(window, 3)
    expect((await readScrollMetrics(window)).distanceFromBottom).toBeLessThanOrEqual(28)
    await composer.fill('')

    // E3: Nested scrollable <pre> consumes internal vertical & horizontal wheel during live streaming without detaching follow_tail.
    await composer.fill('Stream below code block.')
    await composer.press('Enter')
    await expect(window.locator('[data-pact-live-activity-toggle]')).toBeVisible({
      timeout: 10_000,
    })

    const nestedHandled = await window.evaluate(() => {
      const pre = document.querySelector<HTMLElement>('[data-pact-transcript] pre')
      const code = pre?.querySelector<HTMLElement>('code') ?? pre
      if (!pre || !code) return false
      pre.style.maxHeight = '160px'
      pre.style.overflowY = 'auto'
      pre.style.overflowX = 'auto'
      pre.scrollTop = 80
      pre.scrollLeft = 0
      code.dispatchEvent(new WheelEvent('wheel', { deltaY: -30, bubbles: true }))
      code.dispatchEvent(new WheelEvent('wheel', { deltaX: 60, deltaY: -2, bubbles: true }))
      return pre.scrollHeight > pre.clientHeight && pre.scrollWidth > pre.clientWidth
    })
    expect(nestedHandled).toBe(true)
    await waitFrames(window, 3)
    await expect(window.getByRole('button', { name: 'Scroll to bottom', exact: true })).toHaveCount(
      0,
    )

    // At <pre> top boundary (scrollTop === 0), upward wheel bubbles and detaches cleanly.
    await window.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const pre = scroller.querySelector<HTMLElement>('pre')!
      const code = pre.querySelector<HTMLElement>('code') ?? pre
      pre.scrollTop = 0
      code.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, bubbles: true }))
      scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.max(850, scroller.clientHeight))
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    const scrollToBottom = window.getByRole('button', { name: 'Scroll to bottom', exact: true })
    await expect(scrollToBottom).toBeVisible()
    await scrollToBottom.click()
    await expect(window.getByText('Background result complete.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })

    // E5: OverlayScrollbars track click (pointerdown + immediate pointerup) detaches and stays detached.
    const beforeTrackTop = (await readScrollMetrics(window)).scrollTop
    const trackClickPoint = await window.evaluate(() => {
      const host = document.querySelector<HTMLElement>(
        '[data-pact-transcript-scroll]',
      )!.parentElement!
      const bar = host.querySelector<HTMLElement>(':scope > .os-scrollbar-vertical')!
      const track = bar.querySelector<HTMLElement>('.os-scrollbar-track')!
      const handle = bar.querySelector<HTMLElement>('.os-scrollbar-handle')!
      const trackRect = track.getBoundingClientRect()
      const handleRect = handle.getBoundingClientRect()
      return {
        x: trackRect.left + trackRect.width / 2,
        y: Math.max(trackRect.top + 12, handleRect.top - 140),
      }
    })
    await window.mouse.click(trackClickPoint.x, trackClickPoint.y)
    await window.waitForTimeout(350)
    expect((await readScrollMetrics(window)).scrollTop).toBeLessThan(beforeTrackTop - 80)

    // Load the first page so seq 0..2 (overestimated links) are resident, then press Home.
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '0')
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')

    // Scroll partway down, then press Home -> must settle at scrollTop <= 4 even across overestimated top rows.
    await transcript.evaluate((el) => {
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.5)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 2)
    await transcript.focus()
    await transcript.press('Home')
    await expect
      .poll(async () => (await readScrollMetrics(window)).scrollTop)
      .toBeLessThanOrEqual(4)

    // E5: Focusing a <button> inside the transcript and pressing Space must not page-scroll the transcript.
    await transcript.evaluate((el) => {
      el.scrollTop = 400
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 2)
    const buttonTopBefore = await window.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const vp = scroller.getBoundingClientRect()
      const btn = [...scroller.querySelectorAll<HTMLButtonElement>('article button')].find(
        (candidate) => {
          const rect = candidate.getBoundingClientRect()
          return rect.height > 0 && rect.top >= vp.top + 80 && rect.bottom <= vp.bottom - 80
        },
      )
      if (!btn) throw new Error('Expected centered visible button inside mounted transcript row.')
      btn.focus({ preventScroll: true })
      return scroller.scrollTop
    })
    await window.keyboard.press('Space')
    await waitFrames(window, 2)
    expect(
      Math.abs((await readScrollMetrics(window)).scrollTop - buttonTopBefore),
    ).toBeLessThanOrEqual(16)

    // E4 (reading): Expand 50-step Work Log at seq 25 + narrow window width -> zero sibling row overlap.
    const workLogMessageId = seeded.sessions[0]!.messageIds[25]!
    const workLogRow = window.locator(`[data-pact-message-id="${workLogMessageId}"]`)
    for (let step = 0; step < 20; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Scroll until workLogRow mounts.
      if ((await workLogRow.count()) > 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Step downward to mount seq 25.
      await transcript.evaluate((el) => {
        el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + 420)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for virtualizer mount.
      await waitFrames(window, 2)
    }
    await expect(workLogRow).toHaveCount(1)
    const workLogToggle = workLogRow.locator('[data-pact-work-log-segment="0"] > button')
    await workLogToggle.scrollIntoViewIfNeeded()
    await workLogToggle.click()
    await expect(workLogToggle).toHaveAttribute('aria-expanded', 'true')
    await setContentSize(app, window, 920, 900)
    await waitFrames(window, 3)

    const overlapCheck = await window.evaluate(() => {
      const items = [
        ...document.querySelectorAll<HTMLElement>(
          '[data-pact-virtual-transcript] > li[data-pact-row-key]',
        ),
      ]
      let maxOverlap = 0
      for (let i = 1; i < items.length; i += 1) {
        const prev = items[i - 1]!.getBoundingClientRect()
        const curr = items[i]!.getBoundingClientRect()
        if (prev.height > 0 && curr.height > 0) {
          maxOverlap = Math.max(maxOverlap, prev.bottom - curr.top)
        }
      }
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      return { mounted: items.length, maxOverlap, scrollTop: scroller.scrollTop }
    })
    expect(overlapCheck.mounted).toBeGreaterThan(2)
    expect(overlapCheck.maxOverlap).toBeLessThanOrEqual(1)
    expect(overlapCheck.scrollTop).toBeGreaterThan(100)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E8: >1.6s Settings visit during active background stream restores pixel + selection, and tall-head eviction near bottom never double-subtracts clamp', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
  })
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'Long Settings & Clamp Project',
    projectDirName: 'long-settings-clamp-project',
    sessions: [
      {
        title: 'Long Settings & Eviction Session',
        count: 110,
        contentFor: (seq) => {
          if (seq < 10) {
            return `Tall head message ${seq}\n\n${'Tall historical paragraph content for eviction clamp.\n\n'.repeat(18)}`
          }
          if (seq === 40)
            return 'Anchor message 40 keeps its selected phrase intact across Settings.'
          return `Short body message ${seq}`
        },
      },
    ],
  })
  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: seeded.sessions[0]!.title, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')

    // Load 4 older pages so 0..99 (100 resident, with tall 0..9 and hasNewer = true) are loaded.
    for (let page = 0; page < 4; page += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait sequentially for each bounded page commit.
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
        el.scrollTop = 0
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for busy to clear.
      await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    }
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '0')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '100')

    // Scroll to seq 40, select text, spend >1.6s in Settings, and return -> must restore within <= 2px.
    const msg40Id = seeded.sessions[0]!.messageIds[40]!
    const msg40 = window.locator(`[data-pact-message-id="${msg40Id}"]`)
    for (let step = 0; step < 30; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Step downward until seq 40 mounts.
      if ((await msg40.count()) > 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Advance downward into middle of 0..99.
      await transcript.evaluate((el) => {
        el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + 600)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Allow virtualizer mount.
      await waitFrames(window, 2)
    }
    await expect(msg40).toHaveCount(1)
    await msg40.scrollIntoViewIfNeeded()
    await waitFrames(window, 2)
    const beforeSettings = await window.evaluate((id) => {
      const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)!
      const content = row.querySelector<HTMLElement>('[data-pact-message-content]')!
      const range = document.createRange()
      range.selectNodeContents(content)
      const selection = globalThis.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      return { top: row.getBoundingClientRect().top, quote: selection.toString() }
    }, msg40Id)
    expect(beforeSettings.quote).toContain('selected phrase intact')

    await window.getByRole('button', { name: /^Settings(?:\b|$)/u }).click()
    await expect(window.getByRole('heading', { name: 'Default session settings' })).toBeVisible()
    // Stay in Settings well beyond the 350ms active restoration deadline!
    await window.waitForTimeout(1_650)
    await window.getByRole('button', { name: 'Back to app', exact: true }).click()

    await expect
      .poll(() =>
        window.evaluate(
          ({ id, top }) => {
            const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
            return row ? Math.abs(row.getBoundingClientRect().top - top) : Number.POSITIVE_INFINITY
          },
          { id: msg40Id, top: beforeSettings.top },
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect
      .poll(() => window.evaluate(() => globalThis.getSelection()?.toString()))
      .toBe(beforeSettings.quote)

    // Clear selection and scroll to bottom of 0..99 so loadNewer evicts tall 0..9 while appending short 100..109
    // (shrinking scrollHeight and clamping scrollTop) -> anchor must NOT double-subtract backward!
    await window.evaluate(() => globalThis.getSelection()?.removeAllRanges())
    await waitFrames(window, 2)
    const seqById: Record<string, number> = {}
    for (let i = 0; i < seeded.sessions[0]!.messageIds.length; i += 1) {
      seqById[seeded.sessions[0]!.messageIds[i]!] = i
    }
    let preEvictionFirstSeq = 40
    for (let step = 0; step < 35; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check whether tall head 0..9 already evicted.
      const oldest = Number(await virtualTranscript.getAttribute('data-pact-oldest-sequence'))
      if (oldest > 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Step downward toward bottom prefetch zone.
      const visibleSeq = await window.evaluate((map) => {
        const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 500, bubbles: true }))
        scroller.scrollTop = Math.min(
          Math.max(0, scroller.scrollHeight - scroller.clientHeight),
          scroller.scrollTop + 500,
        )
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
        const bounds = scroller.getBoundingClientRect()
        const seqs = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')]
          .filter((row) => {
            const rect = row.getBoundingClientRect()
            return rect.bottom > bounds.top + 1 && rect.top < bounds.bottom - 1
          })
          .map((row) => map[row.dataset.pactMessageId ?? ''])
          .filter((seq): seq is number => typeof seq === 'number')
        return seqs.length ? Math.min(...seqs) : null
      }, seqById)
      if (visibleSeq !== null) preEvictionFirstSeq = Math.max(preEvictionFirstSeq, visibleSeq)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Allow measurement between steps.
      await waitFrames(window, 2)
    }

    await expect
      .poll(async () => Number(await virtualTranscript.getAttribute('data-pact-oldest-sequence')))
      .toBeGreaterThan(0)
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    await waitFrames(window, 2)

    const postEvictionFirstSeq = await window.evaluate((map) => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const bounds = scroller.getBoundingClientRect()
      const seqs = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')]
        .filter((row) => {
          const rect = row.getBoundingClientRect()
          return rect.bottom > bounds.top + 1 && rect.top < bounds.bottom - 1
        })
        .map((row) => map[row.dataset.pactMessageId ?? ''])
        .filter((seq): seq is number => typeof seq === 'number')
      return seqs.length ? Math.min(...seqs) : null
    }, seqById)
    expect(postEvictionFirstSeq).not.toBeNull()
    expect(postEvictionFirstSeq!).toBeGreaterThanOrEqual(preEvictionFirstSeq - 1)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E9: switching to a super-long session and scrolling up slightly near the bottom never double-subtracts or jumps across earlier messages', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'retry_progress',
  })
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'Session Switch Upward Scroll Project',
    projectDirName: 'session-switch-upward-scroll-project',
    sessions: [
      {
        title: 'Short Switch Origin',
        count: 4,
        contentFor: (seq) => `[SEQ:${seq}] Short origin message ${seq}`,
      },
      {
        title: 'Super Long Upward Scroll Session',
        count: 180,
        contentFor: (seq) => {
          if (seq % 2 === 0) return `[SEQ:${seq}] User question for turn ${seq}`
          if (seq >= 168) {
            return `[SEQ:${seq}] Confirmed turn ${seq}.\nAll invariants hold.`
          }
          if (seq % 4 === 3) {
            return `[SEQ:${seq}] [Overestimated summary ${seq}](https://example.com/${'segment/'.repeat(450)})`
          }
          return (
            `[SEQ:${seq}] Config dump:\n\`\`\`json\n` +
            Array.from(
              { length: 10 },
              (_, i) =>
                `  "entry_${seq}_${i}": "${'https://api.internal.example.org/v2/workspaces/projects/sessions/events/'.repeat(2)}${i}",`,
            ).join('\n') +
            `\n\`\`\``
          )
        },
      },
    ],
  })

  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await setContentSize(app, window, 1440, 900)

    const shortSession = seeded.sessions[0]!
    const longSession = seeded.sessions[1]!

    const readRowsSnapshot = async () =>
      window.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
        const list = document.querySelector<HTMLElement>('[data-pact-virtual-transcript]')!
        const vp = scroller.getBoundingClientRect()
        const mounted: Array<{ seq: number; relTop: number; relBottom: number }> = []
        const visible: Array<{ seq: number; relTop: number; relBottom: number }> = []
        for (const li of list.querySelectorAll<HTMLElement>('li[data-index]')) {
          const rect = li.getBoundingClientRect()
          const match = /\[SEQ:(\d+)\]/u.exec(li.textContent ?? '')
          if (!match) continue
          const entry = {
            seq: Number(match[1]),
            relTop: Math.round(rect.top - vp.top),
            relBottom: Math.round(rect.bottom - vp.top),
          }
          mounted.push(entry)
          if (rect.bottom > vp.top + 1 && rect.top < vp.bottom - 1) {
            visible.push(entry)
          }
        }
        return {
          scrollTop: Math.round(scroller.scrollTop),
          scrollHeight: Math.round(scroller.scrollHeight),
          clientHeight: Math.round(scroller.clientHeight),
          distanceFromBottom: Math.round(
            Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
          ),
          residentCount: Number(list.getAttribute('data-pact-resident-message-count') ?? 0),
          oldestSeq: Number(list.getAttribute('data-pact-oldest-sequence') ?? -1),
          topVisible: visible[0] ?? null,
          mountedBySeq: Object.fromEntries(mounted.map((item) => [item.seq, item.relTop])),
        }
      })

    const clickSession = async (sessionId: string): Promise<void> => {
      await window.locator(`[data-session-menu="${sessionId}"] button[data-nav-primary]`).click()
    }

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')

    // Start on short session, then cold-switch to the super-long session.
    await clickSession(shortSession.sessionId)
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '4')
    await waitFrames(window, 2)

    await clickSession(longSession.sessionId)
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '155')
    await waitFrames(window, 3)

    const initialMetrics = await readScrollMetrics(window)
    expect(initialMetrics.distanceFromBottom).toBeLessThanOrEqual(2)

    const box = await transcript.boundingBox()
    expect(box).not.toBeNull()
    await window.mouse.move(box!.x + 40, box!.y + 120)

    let prev = await readRowsSnapshot()
    expect(prev.topVisible).not.toBeNull()

    for (let step = 1; step <= 12; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect frame-by-frame smooth upward wheel travel.
      await window.mouse.wheel(0, -120)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for layout/measurement commit.
      await waitFrames(window, 3)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read DOM geometry after each wheel tick.
      const cur = await readRowsSnapshot()
      expect(cur.topVisible).not.toBeNull()

      const seqDelta = prev.topVisible!.seq - cur.topVisible!.seq
      expect(
        seqDelta,
        `Cold switch tick ${step}: jumped from seq ${prev.topVisible!.seq} to ${cur.topVisible!.seq} (scrollTop ${prev.scrollTop}->${cur.scrollTop}, resident ${cur.residentCount})`,
      ).toBeGreaterThanOrEqual(0)
      expect(
        seqDelta,
        `Cold switch tick ${step}: jumped ${seqDelta} messages backward (${prev.topVisible!.seq} -> ${cur.topVisible!.seq})`,
      ).toBeLessThanOrEqual(3)

      const trackedRelTopAfter = cur.mountedBySeq[prev.topVisible!.seq]
      expect(
        trackedRelTopAfter,
        `Cold switch tick ${step}: prev top seq ${prev.topVisible!.seq} unexpectedly unmounted`,
      ).toBeDefined()
      const visualTravel = trackedRelTopAfter! - prev.topVisible!.relTop
      expect(
        visualTravel,
        `Cold switch tick ${step}: prev top seq ${prev.topVisible!.seq} moved ${visualTravel}px (expected ~120px)`,
      ).toBeGreaterThanOrEqual(92)
      expect(
        visualTravel,
        `Cold switch tick ${step}: prev top seq ${prev.topVisible!.seq} moved ${visualTravel}px (expected ~120px)`,
      ).toBeLessThanOrEqual(148)

      if (step <= 3) {
        expect(cur.residentCount).toBe(25)
      }
      prev = cur
    }

    // Load older pages until residentCount >= 50, return to bottom, switch away and warm-switch back.
    for (let i = 0; i < 20; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Advance upward until older page commits.
      const snap = await readRowsSnapshot()
      if (snap.residentCount >= 50) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Scroll upward to trigger loadOlder.
      await window.mouse.wheel(0, -700)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Allow IPC and layout commit.
      await waitFrames(window, 4)
    }
    await expect
      .poll(async () => (await readRowsSnapshot()).residentCount)
      .toBeGreaterThanOrEqual(50)

    await transcript.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await window.mouse.wheel(0, 120)
    await waitFrames(window, 3)

    await clickSession(shortSession.sessionId)
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '4')
    await waitFrames(window, 2)

    // Warm-switch back to the super-long session and scroll up slightly near the bottom.
    await clickSession(longSession.sessionId)
    await expect(virtualTranscript).toBeVisible()
    await waitFrames(window, 3)
    await expect
      .poll(async () => (await readScrollMetrics(window)).distanceFromBottom)
      .toBeLessThanOrEqual(2)

    await window.mouse.move(box!.x + 40, box!.y + 120)
    prev = await readRowsSnapshot()
    expect(prev.topVisible).not.toBeNull()

    for (let step = 1; step <= 8; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect each warm-switch upward wheel step.
      await window.mouse.wheel(0, -120)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for layout/measurement commit.
      await waitFrames(window, 3)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read DOM geometry after tick.
      const cur = await readRowsSnapshot()
      expect(cur.topVisible).not.toBeNull()

      const seqDelta = prev.topVisible!.seq - cur.topVisible!.seq
      expect(
        seqDelta,
        `Warm switch tick ${step}: jumped from seq ${prev.topVisible!.seq} to ${cur.topVisible!.seq}`,
      ).toBeGreaterThanOrEqual(0)
      expect(
        seqDelta,
        `Warm switch tick ${step}: jumped ${seqDelta} messages backward (${prev.topVisible!.seq} -> ${cur.topVisible!.seq})`,
      ).toBeLessThanOrEqual(3)

      const trackedRelTopAfter = cur.mountedBySeq[prev.topVisible!.seq]
      expect(
        trackedRelTopAfter,
        `Warm switch tick ${step}: prev top seq ${prev.topVisible!.seq} unexpectedly unmounted`,
      ).toBeDefined()
      const visualTravel = trackedRelTopAfter! - prev.topVisible!.relTop
      expect(
        visualTravel,
        `Warm switch tick ${step}: prev top seq ${prev.topVisible!.seq} moved ${visualTravel}px (expected ~120px)`,
      ).toBeGreaterThanOrEqual(92)
      expect(
        visualTravel,
        `Warm switch tick ${step}: prev top seq ${prev.topVisible!.seq} moved ${visualTravel}px (expected ~120px)`,
      ).toBeLessThanOrEqual(148)
      prev = cur
    }
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E10 (R03): bidirectional continuous scroll across unmeasured rows + Markdown tables/code blocks near maxScroll has monotonic scrollTop and zero scrollJump anomalies', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'retry_progress',
  })
  const markdownTable = [
    '| Column | Metric | Notes |',
    '| --- | --- | --- |',
    '| Row A | 1024 | First wide table row with long narrative text |',
    '| Row B | 2048 | Second wide table row with long narrative text |',
    '| Row C | 4096 | Third wide table row with long narrative text |',
  ].join('\n')
  const codeBlock = [
    '```ts',
    ...Array.from(
      { length: 14 },
      (_, idx) => `export const entry_${idx} = "${'scrollable_code_segment_'.repeat(3)}${idx}"`,
    ),
    '```',
  ].join('\n')
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'E10 Monotonic Scroll Project',
    projectDirName: 'e10-monotonic-scroll-project',
    sessions: [
      {
        title: 'E10 Monotonic Scroll Session',
        count: 65,
        contentFor: (seq) => {
          if (seq % 2 === 0) return `[SEQ:${seq}] User turn ${seq} with concise prompt`
          if (seq % 6 === 1) return `[SEQ:${seq}] Table analysis:\n\n${markdownTable}`
          if (seq % 6 === 3) return `[SEQ:${seq}] Code walkthrough:\n\n${codeBlock}`
          return `[SEQ:${seq}] Detailed response ${seq}\n\n${'Structured paragraph line for variable row heights.\n\n'.repeat(4)}`
        },
      },
    ],
  })

  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await setContentSize(app, window, 1080, 900)
    await window.getByRole('button', { name: seeded.sessions[0]!.title, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')

    // Load older pages until >= 50 messages are resident while leaving top rows unmeasured.
    for (let page = 0; page < 2; page += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Load older pages sequentially.
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
        el.scrollTop = 0
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for bounded page commit.
      await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    }
    await expect
      .poll(async () =>
        Number(await virtualTranscript.getAttribute('data-pact-resident-message-count')),
      )
      .toBeGreaterThanOrEqual(50)

    const box = await transcript.boundingBox()
    expect(box).not.toBeNull()
    // Keep cursor in left padding of transcript so nested tables/pre don't capture wheel.
    await window.mouse.move(box!.x + 24, box!.y + 160)

    // Scroll to top, settle, then sweep continuously downward all the way to bottom (Record A guard).
    await transcript.evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 3)
    const setupAnomalies = await readScrollJumpDiagnostics(fixture, window)

    let prevTop = (await readScrollMetrics(window)).scrollTop
    let reachedBottom = false
    for (let step = 0; step < 140; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Drive real downward wheel ticks.
      await window.mouse.wheel(0, 220)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for pre-paint measurement commit.
      await waitFrames(window, 2)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect scrollTop monotonicity.
      const metrics = await readScrollMetrics(window)
      expect(
        metrics.scrollTop,
        `E10 downward step ${step}: backward rubber-band jump (${prevTop} -> ${metrics.scrollTop}, sh=${metrics.scrollHeight})`,
      ).toBeGreaterThanOrEqual(prevTop - 2)
      prevTop = metrics.scrollTop
      if (metrics.distanceFromBottom <= 4) {
        reachedBottom = true
        break
      }
    }
    expect(reachedBottom).toBe(true)

    // Sweep continuously upward from bottom for 25 ticks -> monotonic non-increasing scrollTop.
    prevTop = (await readScrollMetrics(window)).scrollTop
    for (let step = 0; step < 25; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Drive real upward wheel ticks.
      await window.mouse.wheel(0, -140)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for measurement commit.
      await waitFrames(window, 2)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Verify smooth upward progress.
      const metrics = await readScrollMetrics(window)
      expect(
        metrics.scrollTop,
        `E10 upward step ${step}: unexpected forward jump (${prevTop} -> ${metrics.scrollTop})`,
      ).toBeLessThanOrEqual(prevTop + 2)
      prevTop = metrics.scrollTop
      if (metrics.scrollTop <= 2) break
    }

    const scrollAnomalies = (await readScrollJumpDiagnostics(fixture, window)).slice(
      setupAnomalies.length,
    )
    expect(scrollAnomalies).toEqual([])
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E11 (R04): offscreen height growth of a previously measured row above viewport re-mounts without anchor visual jump', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'retry_progress',
  })
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'E11 Stale Cache Growth Project',
    projectDirName: 'e11-stale-cache-growth-project',
    sessions: [
      {
        title: 'E11 Stale Cache Growth Session',
        count: 55,
        contentFor: (seq) =>
          `[SEQ:${seq}] ${seq % 2 === 0 ? 'User prompt' : 'Assistant reply'} body line 1.\n\nSecond paragraph for row ${seq}.`,
      },
    ],
  })

  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await setContentSize(app, window, 1080, 900)
    await window.getByRole('button', { name: seeded.sessions[0]!.title, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')

    // Load 1 older page so seq 5..54 (50 messages) are resident.
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '50')
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')

    const targetId = seeded.sessions[0]!.messageIds[22]!
    const targetLocator = window.locator(`[data-pact-message-id="${targetId}"]`)

    // 1. Start from top of resident 5..54 window (after prepend_older settles), then step down to mount seq 22.
    await waitFrames(window, 4)
    await transcript.evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFrames(window, 3)
    for (let step = 0; step < 30; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Advance until target seq 22 mounts.
      if ((await targetLocator.count()) > 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Step downward toward seq 22.
      await transcript.evaluate((el) => {
        el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + 450)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Allow virtualizer commit.
      await waitFrames(window, 2)
    }
    await expect(targetLocator).toHaveCount(1)
    const originalHeight = await targetLocator.evaluate((el) => el.getBoundingClientRect().height)
    expect(originalHeight).toBeGreaterThan(40)
    expect(originalHeight).toBeLessThan(220)

    // 2. Scroll downward past seq 22 until seq 22 unmounts completely above the viewport.
    for (let step = 0; step < 30; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Stop once target row unmounts above viewport.
      if ((await targetLocator.count()) === 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Scroll downward past target row.
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 500, bubbles: true }))
        el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + 500)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for unmount commit.
      await waitFrames(window, 2)
    }
    await expect(targetLocator).toHaveCount(0)

    // 3. Grow target seq 22's rendered height offscreen (+160px over its stale cached height).
    const grownHeight = Math.round(originalHeight + 160)
    await window.addStyleTag({
      content: `[data-pact-message-id="${targetId}"] { min-height: ${grownHeight}px !important; }`,
    })

    const box = await transcript.boundingBox()
    expect(box).not.toBeNull()
    await window.mouse.move(box!.x + 24, box!.y + 160)

    const readAnchor = async () =>
      window.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
        const vp = scroller.getBoundingClientRect()
        const rows = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].map(
          (row) => ({
            id: row.dataset.pactMessageId!,
            relTop: row.getBoundingClientRect().top - vp.top,
            relBottom: row.getBoundingClientRect().bottom - vp.top,
          }),
        )
        const visible = rows.find((r) => r.relBottom > 2 && r.relTop < vp.height - 2) ?? null
        return {
          visible,
          byId: Object.fromEntries(rows.map((r) => [r.id, r.relTop])),
        }
      })

    // 4. Wheel upward smoothly in 120px ticks until target seq 22 re-mounts above viewport.
    let targetRemounted = false
    let prev = await readAnchor()
    for (let step = 0; step < 30; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Smooth upward wheel step.
      await window.mouse.wheel(0, -120)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Allow pre-paint measurement & compensation.
      await waitFrames(window, 3)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Compare visible anchor travel.
      const cur = await readAnchor()
      if (prev.visible && cur.byId[prev.visible.id] !== undefined) {
        const travel = cur.byId[prev.visible.id]! - prev.visible.relTop
        // Exact wheel delta is +120px; any uncompensated +160px stale-cache jump would yield ~280px!
        expect(
          travel,
          `E11 upward step ${step}: anchor visual travel ${travel}px (expected ~120px, stale growth was +160px)`,
        ).toBeGreaterThanOrEqual(95)
        expect(
          travel,
          `E11 upward step ${step}: anchor visual travel ${travel}px (expected ~120px, stale growth was +160px)`,
        ).toBeLessThanOrEqual(145)
      }
      prev = cur
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check whether target seq 22 has re-mounted.
      if ((await targetLocator.count()) > 0) {
        targetRemounted = true
        break
      }
    }
    expect(targetRemounted).toBe(true)

    const scrollAnomalies = await readScrollJumpDiagnostics(fixture, window)
    expect(scrollAnomalies.filter((r) => r.scrollJump?.kind === 'anchor_visual_jump')).toEqual([])
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('E12 (R06 + R12): width resize preserves mid-transcript reading anchor, WorkLog collapse leaves zero phantom whitespace, and smooth Scroll to bottom converges cleanly', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'retry_progress',
  })
  const seeded = await seedMessagesSession(fixture, {
    projectName: 'E12 Resize Collapse Smooth Project',
    projectDirName: 'e12-resize-collapse-smooth-project',
    sessions: [
      {
        title: 'E12 Resize & Collapse Session',
        count: 50,
        workLogSequence: 47,
        contentFor: (seq) =>
          `[SEQ:${seq}] Narrative paragraph for responsive wrapping test. `.repeat(6) +
          `\n\nSecond paragraph for seq ${seq}.`,
      },
    ],
  })

  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await setContentSize(app, window, 1080, 900)
    await window.getByRole('button', { name: seeded.sessions[0]!.title, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '25')

    // Load 1 older page so 50 messages are resident.
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '50')
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')

    // 1. R06: Let prepend_older settle, then park in mid-transcript reading mode via real upward wheel steps.
    await waitFrames(window, 6)
    const box = await transcript.boundingBox()
    expect(box).not.toBeNull()
    await window.mouse.move(box!.x + 24, box!.y + 160)
    for (let step = 0; step < 6; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Settle mid-transcript reading position organically.
      await window.mouse.wheel(0, -160)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for scroll & anchor commit.
      await waitFrames(window, 2)
    }
    await waitFrames(window, 4)

    const anchorBefore = await window.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const vp = scroller.getBoundingClientRect()
      const row = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].find(
        (candidate) => {
          const rect = candidate.getBoundingClientRect()
          return rect.height > 0 && rect.bottom > vp.top && rect.top < vp.bottom
        },
      )
      if (!row) throw new Error('Expected visible mid-transcript anchor row before resize.')
      return {
        id: row.dataset.pactMessageId!,
        offsetFromTop: row.getBoundingClientRect().top - vp.top,
      }
    })

    // Resize 1080 -> 720 -> 1080 (within WorkspaceShell's constrained tree) and assert sub-2px anchor lock!
    await setContentSize(app, window, 720, 900)
    await waitFrames(window, 6)
    await expect
      .poll(() =>
        window.evaluate(
          ({ id, expected }) => {
            const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')
            const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
            if (!scroller || !row) return Number.POSITIVE_INFINITY
            const actual = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
            return Math.abs(actual - expected)
          },
          { id: anchorBefore.id, expected: anchorBefore.offsetFromTop },
        ),
      )
      .toBeLessThanOrEqual(2)

    await setContentSize(app, window, 1080, 900)
    await waitFrames(window, 6)
    await expect
      .poll(() =>
        window.evaluate(
          ({ id, expected }) => {
            const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')
            const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
            if (!scroller || !row) return Number.POSITIVE_INFINITY
            const actual = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
            return Math.abs(actual - expected)
          },
          { id: anchorBefore.id, expected: anchorBefore.offsetFromTop },
        ),
      )
      .toBeLessThanOrEqual(2)

    // 2. R12 (smooth scroll-to-bottom): Floating Scroll to bottom pill converges cleanly to bottom.
    const scrollToBottomBtn = window.getByRole('button', { name: 'Scroll to bottom', exact: true })
    await expect(scrollToBottomBtn).toBeVisible()
    await scrollToBottomBtn.click()
    await expect
      .poll(async () => (await readScrollMetrics(window)).distanceFromBottom, { timeout: 10_000 })
      .toBeLessThanOrEqual(2)
    await expect(scrollToBottomBtn).toHaveCount(0)

    // 3. R12 (WorkLog collapse): Expand then collapse 50-step WorkLog near bottom -> zero phantom whitespace.
    const workLogMessageId = seeded.sessions[0]!.messageIds[47]!
    const workLogToggle = window.locator(
      `[data-pact-message-id="${workLogMessageId}"] [data-pact-work-log-segment="0"] > button`,
    )
    await expect(workLogToggle).toBeVisible()
    await workLogToggle.click()
    await expect(workLogToggle).toHaveAttribute('aria-expanded', 'true')
    await waitFrames(window, 4)

    await workLogToggle.click()
    await expect(workLogToggle).toHaveAttribute('aria-expanded', 'false')
    await waitFrames(window, 4)

    const afterCollapse = await window.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const list = document.querySelector<HTMLElement>('[data-pact-virtual-transcript]')!
      const lastRow = [...list.querySelectorAll<HTMLElement>('li[data-pact-row-key]')].at(-1)
      if (!lastRow) throw new Error('Expected mounted last row after collapse.')
      const listRect = list.getBoundingClientRect()
      const lastRowRect = lastRow.getBoundingClientRect()
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      return {
        scrollTop: scroller.scrollTop,
        maxScroll,
        trailingWhitespacePx: Math.max(0, listRect.bottom - lastRowRect.bottom),
      }
    })
    expect(afterCollapse.trailingWhitespacePx).toBeLessThanOrEqual(64)
    expect(afterCollapse.scrollTop).toBeLessThanOrEqual(afterCollapse.maxScroll + 1)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})
