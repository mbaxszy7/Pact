import { expect, type Page, type ElectronApplication } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { markdownVisibleProjection } from '../../../apps/desktop/src/shared/message-anchor-text.js'
import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import {
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_PAGE_BYTES,
  CONVERSATION_PATCH_TEXT_BYTES,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRunActivities,
  agentRuns,
  anchoredComments,
  conversationMessages,
  roleDelegations,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { test } from '../runtime-fixture.js'
import { createRuntimeFixture, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const messageCount = 10_000
const pageItems = 25

test('opens a 10,000-Message Session through bounded pages and keeps large bodies bounded', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  const seeded = await seedLongConversation(fixture)
  const app = await fixture.launch()

  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()

    expect(seeded.firstPageBytes).toBeLessThanOrEqual(CONVERSATION_PAGE_BYTES)
    expect(seeded.fullSnapshotBytes).toBeGreaterThan(seeded.firstPageBytes * 10)
    expect(seeded.fullReadMs).toBeGreaterThan(0)
    expect(seeded.pageReadMs).toBeGreaterThan(0)
    expect(seeded.streamCompleteReadDelta).toBe(0)
    expect(seeded.streamPatchMaxBytes).toBeLessThanOrEqual(CONVERSATION_PATCH_TEXT_BYTES)
    expect(seeded.streamTotalMs).toBeGreaterThan(0)

    const transcriptRows = window.locator('[data-pact-message-id]')
    await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
      'data-pact-resident-message-count',
      String(pageItems),
    )
    expect(await transcriptRows.count()).toBeLessThan(pageItems)
    await expect(
      window.getByText('Long message · Plain-text preview for performance'),
    ).toBeVisible()
    await expect(window.getByText('Comment 30', { exact: true })).toBeVisible()
    await expect(window.getByText('View all comments')).toHaveCount(0)

    const firstPage = await readMessagePage(window, seeded.sessionId)
    expect(firstPage.count).toBe(pageItems)
    expect(firstPage.bytes).toBeLessThanOrEqual(CONVERSATION_PAGE_BYTES)
    expect(firstPage.hasOlder).toBe(true)

    await window.locator('[data-pact-work-log-segment="0"] > button').click()
    await expect(window.getByText('Showing the latest 50 steps.')).toBeVisible()
    await expect(window.getByText('Step 10', { exact: true })).toBeVisible()
    await expect(window.getByText('Step 9', { exact: true })).toHaveCount(0)

    await expect(window.getByRole('button', { name: 'Load earlier messages' })).toHaveCount(0)
    const transcriptLocator = window.locator('[data-pact-transcript]')
    for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each user scroll starts after the preceding bounded page settles.
      await transcriptLocator.evaluate((element) => {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
        element.scrollTop = 0
        element.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the next page, not a guessed Renderer delay.
      await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
        'data-pact-oldest-sequence',
        String(messageCount - pageItems * (pageIndex + 2)),
      )
      // oxlint-disable-next-line eslint/no-await-in-loop -- Do not send the next user scroll while the previous page still owns its request.
      await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
        'aria-busy',
        'false',
      )
    }
    await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
      'data-pact-resident-message-count',
      '100',
    )
    expect(await transcriptRows.count()).toBeLessThanOrEqual(100)
    const jumpToLatest = window.getByRole('button', { name: 'Jump to latest' })
    await expect(jumpToLatest).toBeVisible()
    await expect(window.getByText('Long message · Plain-text preview for performance')).toHaveCount(
      0,
    )

    // Deliver a valid transport gap while the reader is in older history. No
    // provider or timing assumption is needed to test pixel/Selection recovery.
    await expect
      .poll(() =>
        window.evaluate(() => {
          const viewport = document.querySelector('[data-pact-transcript]')!.getBoundingClientRect()
          return [...document.querySelectorAll('[data-pact-message-id]')].some((row) => {
            const rect = row.getBoundingClientRect()
            return rect.top >= viewport.top && rect.bottom <= viewport.bottom
          })
        }),
      )
      .toBe(true)
    const anchor = await window.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const rows = [...transcript.querySelectorAll<HTMLElement>('[data-pact-message-id]')]
      const row = rows.find(
        (item) => item.getBoundingClientRect().top >= transcript.getBoundingClientRect().top,
      )!
      const content = row.querySelector('[data-pact-message-content]')!
      const range = document.createRange()
      range.selectNodeContents(content)
      const selection = globalThis.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return {
        id: row.dataset.pactMessageId!,
        top: row.getBoundingClientRect().top,
        quote: selection.toString(),
      }
    })
    await publishRealGap(app, window, seeded.sessionId, anchor.id)
    await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
      'data-pact-resident-message-count',
      String(pageItems),
    )
    await expect
      .poll(() =>
        window.evaluate(
          (id) => {
            const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id.id}"]`)
            return row
              ? Math.abs(row.getBoundingClientRect().top - id.top)
              : Number.POSITIVE_INFINITY
          },
          { id: anchor.id, top: anchor.top },
        ),
      )
      .toBeLessThanOrEqual(2)
    const restored = await window.evaluate(
      (id) => ({
        top: document.querySelector(`[data-pact-message-id="${id}"]`)!.getBoundingClientRect().top,
        quote: globalThis.getSelection()?.toString(),
      }),
      anchor.id,
    )
    expect(Math.abs(restored.top - anchor.top)).toBeLessThanOrEqual(2)
    await expect
      .poll(() => window.evaluate(() => globalThis.getSelection()?.toString()))
      .toBe(anchor.quote)
    await transcriptLocator.evaluate(async () => {
      // The gap restoration clears its protected scroll anchor on the next
      // committed animation frame. Let that finish before a new user scroll.
      await new Promise<void>((finish) => requestAnimationFrame(() => finish()))
      await new Promise<void>((finish) => requestAnimationFrame(() => finish()))
    })

    // A normal Selection is disposable once its completed source leaves the
    // viewport. A later gap must keep B's reading position, not wait for A.
    await transcriptLocator.evaluate((element, messageId) => {
      const source = element.querySelector<HTMLElement>(`[data-pact-message-id="${messageId}"]`)
      if (!source) throw new Error('Selection source is not mounted')
      // A Message can be taller than the viewport; one viewport of scrolling
      // does not necessarily move the selected source out of view.
      const distance = source.getBoundingClientRect().bottom - element.getBoundingClientRect().top
      element.scrollTop += Math.max(element.clientHeight, distance) + 200
      element.dispatchEvent(new Event('scroll', { bubbles: true }))
    }, anchor.id)
    await expect.poll(() => window.evaluate(() => globalThis.getSelection()?.toString())).toBe('')
    await expect.poll(() => messageIntersectsViewport(window, anchor.id)).toBe(false)
    const laterAnchor = await window.evaluate(() => {
      const viewport = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const bounds = viewport.getBoundingClientRect()
      const row = [...viewport.querySelectorAll<HTMLElement>('[data-pact-message-id]')].find(
        (candidate) => {
          const rect = candidate.getBoundingClientRect()
          return (
            rect.bottom > bounds.top &&
            rect.top < bounds.bottom &&
            candidate.querySelector('[data-pact-message-content]')
          )
        },
      )!
      return { id: row.dataset.pactMessageId!, top: row.getBoundingClientRect().top }
    })
    expect(laterAnchor.id).not.toBe(anchor.id)
    await publishRealGap(app, window, seeded.sessionId, laterAnchor.id)
    await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
      'data-pact-resident-message-count',
      String(pageItems),
    )
    await expect
      .poll(() =>
        window.evaluate(({ id, top }) => {
          const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
          return row ? Math.abs(row.getBoundingClientRect().top - top) : Number.POSITIVE_INFINITY
        }, laterAnchor),
      )
      .toBeLessThanOrEqual(2)
    await expect.poll(() => messageIntersectsViewport(window, anchor.id)).toBe(false)

    // An explicit latest intent also clears a still-visible ordinary Selection.
    await window.evaluate((id) => {
      const content = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)!
      const range = document.createRange()
      range.selectNodeContents(content)
      const selection = getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    }, laterAnchor.id)
    await expect
      .poll(() => window.evaluate(() => globalThis.getSelection()?.toString().length ?? 0))
      .toBeGreaterThan(0)

    await jumpToLatest.click()
    await expect.poll(() => window.evaluate(() => globalThis.getSelection()?.toString())).toBe('')
    await expect(
      window.getByText('Long message · Plain-text preview for performance'),
    ).toBeVisible()
    await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
      'data-pact-resident-message-count',
      String(pageItems),
    )
    expect(await transcriptRows.count()).toBeLessThan(pageItems)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

async function messageIntersectsViewport(page: Page, messageId: string): Promise<boolean> {
  return page.evaluate((id) => {
    const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
    if (!row) return false
    const viewport = document.querySelector<HTMLElement>('[data-pact-transcript]')!
    const rowBounds = row.getBoundingClientRect()
    const viewportBounds = viewport.getBoundingClientRect()
    return rowBounds.bottom > viewportBounds.top && rowBounds.top < viewportBounds.bottom
  }, messageId)
}

test('Comment navigation mounts the exact offscreen source and preserves its selection while scrolling', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  const seeded = await seedLongConversation(fixture)
  const app = await fixture.launch()
  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()
    await window
      .getByRole('button', { name: '“History message 50” Comment 21', exact: true })
      .click()
    await expect
      .poll(() => window.evaluate(() => globalThis.getSelection()?.toString()))
      .toBe('History message 50')
    const source = window.locator(`[data-pact-message-id="${seeded.sourceMessageId}"]`)
    await expect(source).toHaveCount(1)
    await expect
      .poll(() =>
        window.evaluate(() => {
          const range = globalThis.getSelection()?.getRangeAt(0)
          const target = range?.getBoundingClientRect()
          const viewport = document.querySelector('[data-pact-transcript]')?.getBoundingClientRect()
          return Boolean(
            target && viewport && target.bottom >= viewport.top && target.top <= viewport.bottom,
          )
        }),
      )
      .toBe(true)
    await expect(source).toHaveAttribute('data-pact-comment-pulse', 'true')
    await expect(window.locator('[data-pact-virtual-transcript]')).toHaveAttribute(
      'data-pact-oldest-sequence',
      '50',
    )
    await window.locator('[data-pact-transcript]').evaluate((el) => {
      el.scrollTop = el.scrollHeight
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(source).toHaveCount(1)
    expect(await window.evaluate(() => globalThis.getSelection()?.toString())).toBe(
      'History message 50',
    )
    expect(await window.locator('[data-index]').count()).toBeLessThanOrEqual(100)
    await window.evaluate(() => globalThis.getSelection()?.removeAllRanges())
    await window.getByRole('button', { name: 'Jump to latest', exact: true }).click()
    await expect(
      window.getByText('Long message · Plain-text preview for performance'),
    ).toBeVisible()
    for (const target of [
      { name: '“History message 9990” Comment 22', quote: 'History message 9990' },
      {
        name: '“Middle quote for precise navigation” Comment 23',
        quote: 'Middle quote for precise navigation',
      },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each navigation owns the current Selection before the next explicit intent.
      await window.getByRole('button', { name: target.name, exact: true }).click()
      // oxlint-disable-next-line eslint/no-await-in-loop -- Geometry must settle before checking the next navigation case.
      await expect
        .poll(() =>
          window.evaluate((quote) => {
            const selection = getSelection(),
              range = selection?.rangeCount
                ? selection.getRangeAt(0).getBoundingClientRect()
                : undefined,
              viewport = document.querySelector('[data-pact-transcript]')?.getBoundingClientRect()
            return (
              selection?.toString() === quote &&
              Boolean(
                range && viewport && range.bottom >= viewport.top && range.top <= viewport.bottom,
              )
            )
          }, target.quote),
        )
        .toBe(true)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Clearing the current Selection is a deliberate user interaction, not retry policy.
      await window.evaluate(() => getSelection()?.removeAllRanges())
      // oxlint-disable-next-line eslint/no-await-in-loop -- Restore latest before testing another source on that Message.
      if (await window.getByRole('button', { name: 'Jump to latest', exact: true }).count()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- This source replaced the page, so its explicit latest action is necessary.
        await window.getByRole('button', { name: 'Jump to latest', exact: true }).click()
      } else {
        // oxlint-disable-next-line eslint/no-await-in-loop -- A resident source requires only normal keyboard scrolling, not another read.
        await window.locator('[data-pact-transcript]').focus()
        // oxlint-disable-next-line eslint/no-await-in-loop -- Native End tests the scroll region's keyboard access.
        await window.locator('[data-pact-transcript]').press('End')
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the bounded latest page, not a fixed timeout.
      await expect(
        window.getByText('Long message · Plain-text preview for performance'),
      ).toBeVisible()
    }
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('bidirectional scrolling preserves anchor across loadOlder/loadNewer, floating bottom pill works, and settled historical fanout never pins at tail', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  const seeded = await seedLongConversation(fixture)
  await seedHistoricalSettledFanout(fixture.databaseFile, seeded.sessionId, 9860)
  const app = await fixture.launch()

  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute(
      'data-pact-resident-message-count',
      String(pageItems),
    )

    // R15: settled historical fan-out batch outside the resident window must never pin at tail.
    await expect(window.locator('[data-pact-fanout-card]')).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'Scroll to bottom', exact: true })).toHaveCount(
      0,
    )
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)

    // Floating 'Scroll to bottom' pill appears when scrolled away within the latest window and returns cleanly to bottom.
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      const awayDistance = Math.max(420, Math.ceil(el.clientHeight))
      el.scrollTop = Math.max(400, el.scrollHeight - el.clientHeight - awayDistance)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    const scrollToBottom = window.getByRole('button', { name: 'Scroll to bottom', exact: true })
    await expect(scrollToBottom).toBeVisible()
    await scrollToBottom.click()
    await expect(scrollToBottom).toHaveCount(0)
    await expect
      .poll(() =>
        transcript.evaluate(
          (el) => Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) <= 24,
        ),
      )
      .toBe(true)

    // R02: Multi-step upward scrolling through 6 pages keeps resident count <= 100 and anchors
    // reading position without teleporting to top (every page must verify a mounted anchor non-vacuously).
    for (let pageIndex = 0; pageIndex < 6; pageIndex += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Park just outside top prefetch with an upward wheel gesture so stickToBottom detaches cleanly and rows mount before crossing into loadOlder.
      await transcript.evaluate((el) => {
        const ch = el.clientHeight || 600
        const threshold = Math.max(240, Math.min(Math.max(720, ch * 1.5), el.scrollHeight * 0.45))
        const parkTop = Math.min(Math.max(0, el.scrollHeight - ch), Math.ceil(threshold + 140))
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
        el.scrollTop = parkTop
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for mounted rows intersecting viewport before triggering upward loadOlder.
      await expect
        .poll(() =>
          window.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
            const bounds = scroller.getBoundingClientRect()
            return [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].some(
              (candidate) => {
                const rect = candidate.getBoundingClientRect()
                return rect.bottom > bounds.top && rect.top < bounds.bottom
              },
            )
          }),
        )
        .toBe(true)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Ensure previous load settled before stepping into top prefetch.
      await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
      // oxlint-disable-next-line eslint/no-await-in-loop -- Step upward across top prefetch and synchronously capture the mounted anchor.
      const beforeAnchor = await window.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
        const ch = scroller.clientHeight || 600
        const threshold = Math.max(
          240,
          Math.min(Math.max(720, ch * 1.5), scroller.scrollHeight * 0.45),
        )
        const targetTop = Math.max(
          40,
          Math.min(scroller.scrollTop - 200, Math.floor(threshold - 120)),
        )
        scroller.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: Math.min(-120, targetTop - scroller.scrollTop),
            bubbles: true,
          }),
        )
        scroller.scrollTop = targetTop
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
        const bounds = scroller.getBoundingClientRect()
        const row = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].find(
          (candidate) => {
            const rect = candidate.getBoundingClientRect()
            return rect.bottom > bounds.top && rect.top < bounds.bottom
          },
        )
        return row ? { id: row.dataset.pactMessageId!, top: row.getBoundingClientRect().top } : null
      })
      expect(beforeAnchor).not.toBeNull()
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for each older page commit.
      await expect(virtualTranscript).toHaveAttribute(
        'data-pact-oldest-sequence',
        String(messageCount - pageItems * (pageIndex + 2)),
      )
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for busy flag to clear.
      await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
      // oxlint-disable-next-line eslint/no-await-in-loop -- Verify anchor stayed anchored after prepend (no jump to scrollTop 0).
      const afterTop = await window.evaluate((id) => {
        const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
        return row ? row.getBoundingClientRect().top : null
      }, beforeAnchor!.id)
      expect(afterTop).not.toBeNull()
      expect(Math.abs(afterTop! - beforeAnchor!.top)).toBeLessThanOrEqual(4)
    }

    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '100')
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()

    // R15 positive hydration check: seq 9860 is inside the current 9825..9924 resident window,
    // so scrolling to ~35% of the window must positively render the seeded historical fan-out card.
    await transcript.evaluate((el) => {
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.35)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(window.locator('[data-pact-fanout-card]')).toHaveCount(1)

    // R03: Scroll downward across page boundaries to trigger loadNewer (afterDisplay) and verify head eviction preserves visible anchor <= 2px.
    // Start in the middle of the 100-message window (far from both edges), then step downward naturally.
    await transcript.evaluate((el) => {
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.5)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect
      .poll(() =>
        window.evaluate(() => {
          const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
          const bounds = scroller.getBoundingClientRect()
          return [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].some(
            (candidate) => {
              const rect = candidate.getBoundingClientRect()
              return rect.top >= bounds.top && rect.bottom <= bounds.bottom
            },
          )
        }),
      )
      .toBe(true)
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    const oldestBeforeNewer = Number(
      await virtualTranscript.getAttribute('data-pact-oldest-sequence'),
    )
    let downwardAnchor: { id: string; top: number } | null = null
    for (let step = 0; step < 30; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Step downward naturally until crossing the bottom prefetch zone.
      const stepResult = await window.evaluate((baselineOldest) => {
        const vt = document.querySelector<HTMLElement>('[data-pact-virtual-transcript]')!
        const oldestBeforeStep = Number(vt.getAttribute('data-pact-oldest-sequence'))
        if (oldestBeforeStep > baselineOldest) {
          return {
            alreadyAdvanced: true,
            anchor: null,
            busy: false,
            oldest: oldestBeforeStep,
            distanceFromBottom: 0,
          }
        }
        const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 260, bubbles: true }))
        scroller.scrollTop = Math.min(
          Math.max(0, scroller.scrollHeight - scroller.clientHeight),
          scroller.scrollTop + 260,
        )
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
        const bounds = scroller.getBoundingClientRect()
        const row = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')].find(
          (candidate) => {
            const rect = candidate.getBoundingClientRect()
            return rect.top >= bounds.top && rect.bottom <= bounds.bottom
          },
        )
        const busy = vt.getAttribute('aria-busy') === 'true'
        const oldestAfterStep = Number(vt.getAttribute('data-pact-oldest-sequence'))
        const distanceFromBottom = Math.max(
          0,
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        )
        return {
          alreadyAdvanced: false,
          anchor: row
            ? { id: row.dataset.pactMessageId!, top: row.getBoundingClientRect().top }
            : null,
          busy,
          oldest: oldestAfterStep,
          distanceFromBottom,
        }
      }, oldestBeforeNewer)
      if (stepResult.alreadyAdvanced || stepResult.oldest > oldestBeforeNewer) {
        // Head eviction already committed; preserve the pre-eviction downwardAnchor!
        break
      }
      if (stepResult.anchor) downwardAnchor = stepResult.anchor
      if (stepResult.busy || stepResult.distanceFromBottom < 240) {
        break
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Allow virtualizer to mount next overscan rows between steps.
      await window.evaluate(
        () => new Promise<void>((resolveFrame) => requestAnimationFrame(() => resolveFrame())),
      )
    }
    expect(downwardAnchor).not.toBeNull()
    await expect
      .poll(async () => Number(await virtualTranscript.getAttribute('data-pact-oldest-sequence')))
      .toBeGreaterThan(oldestBeforeNewer)
    await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '100')
    await expect
      .poll(() =>
        window.evaluate(({ id, top }) => {
          const row = document.querySelector<HTMLElement>(`[data-pact-message-id="${id}"]`)
          return row ? Math.abs(row.getBoundingClientRect().top - top) : Number.POSITIVE_INFINITY
        }, downwardAnchor!),
      )
      .toBeLessThanOrEqual(2)

    // Continue scrolling downward until reconnected to the live tail.
    for (let step = 0; step < 12; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check whether live tail is already reached before scrolling further.
      const hasJump = await window
        .getByRole('button', { name: 'Jump to latest', exact: true })
        .count()
      if (hasJump === 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for each downward page commit before advancing.
      const prevOldest = Number(await virtualTranscript.getAttribute('data-pact-oldest-sequence'))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Scroll to bottom of resident window to trigger next loadNewer page.
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true }))
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Let loadNewer settle and advance window.
      await expect
        .poll(async () => {
          const busy = await virtualTranscript.getAttribute('aria-busy')
          const oldest = Number(await virtualTranscript.getAttribute('data-pact-oldest-sequence'))
          const jumpCount = await window
            .getByRole('button', { name: 'Jump to latest', exact: true })
            .count()
          return busy === 'false' && (oldest > prevOldest || jumpCount === 0)
        })
        .toBe(true)
    }

    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)
    // Head-eviction anchor preservation keeps reading position above the newly appended final page;
    // scroll to the bottom of the live tail to bring the latest message into view.
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true }))
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(
      window.getByText('Long message · Plain-text preview for performance'),
    ).toBeVisible()
    // R15: Settled historical fan-out batch remains evicted after reconnecting to live tail.
    await expect(window.locator('[data-pact-fanout-card]')).toHaveCount(0)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

test('downward scrolling across overestimated rows/loadNewer never jumps backward and live streaming never teleports to historical reading anchors', async () => {
  test.setTimeout(180_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'retry_progress',
  })
  const seeded = await seedOverestimatedStreamingConversation(fixture)
  const app = await fixture.launch()

  const readViewportState = async (window: Page) =>
    window.evaluate((seqMap) => {
      const scroller = document.querySelector<HTMLElement>('[data-pact-transcript]')!
      const bounds = scroller.getBoundingClientRect()
      const mounted = [...scroller.querySelectorAll<HTMLElement>('[data-pact-message-id]')]
      const visibleSeqs: number[] = []
      for (const row of mounted) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom > bounds.top + 1 && rect.top < bounds.bottom - 1) {
          const seq = seqMap[row.dataset.pactMessageId ?? '']
          if (typeof seq === 'number') visibleSeqs.push(seq)
        }
      }
      visibleSeqs.sort((a, b) => a - b)
      return {
        firstVisibleSeq: visibleSeqs[0] ?? null,
        lastVisibleSeq: visibleSeqs.at(-1) ?? null,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        distanceFromBottom: Math.max(
          0,
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        ),
      }
    }, seeded.sequenceByMessageId)

  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()

    const transcript = window.locator('[data-pact-transcript]')
    const virtualTranscript = window.locator('[data-pact-virtual-transcript]')
    await expect(virtualTranscript).toHaveAttribute(
      'data-pact-resident-message-count',
      String(pageItems),
    )

    // Sub-scenario A: Load 4 older pages so resident window is 25..124 (100 msgs, hasNewer = true).
    for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for each older page commit sequentially.
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
        el.scrollTop = 0
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Confirm bounded window shifted by one page.
      await expect(virtualTranscript).toHaveAttribute(
        'data-pact-oldest-sequence',
        String(150 - pageItems * (pageIndex + 2)),
      )
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for page request to settle.
      await expect(virtualTranscript).toHaveAttribute('aria-busy', 'false')
    }
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '25')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '100')
    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()

    // Park near the top of 25..124, then simulate fast downward trackpad swipes (+1400px)
    // across unmeasured overestimated rows and loadNewer so unmeasured overestimated rows land
    // spanning the top fold (item.start < scrollTop < item.end) on first measurement.
    await transcript.evaluate((el) => {
      el.scrollTop = 120
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect.poll(async () => (await readViewportState(window)).firstVisibleSeq).not.toBeNull()
    await window.evaluate(
      () =>
        new Promise<void>((resolveFrame) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())),
        ),
    )

    let maxFirstVisibleSeq = (await readViewportState(window)).firstVisibleSeq!
    const history: Array<{
      step: number
      beforeSeq: number | null
      afterSeq: number | null
      beforeTop: number
      afterTop: number
      oldestBefore: string | null
      oldestAfter: string | null
      busy: string | null
    }> = []
    let midFlightNudged = false
    let worstBackwardJump = 0
    let backwardJumpDetail = ''

    for (let step = 0; step < 60; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Capture oldest sequence before this downward step.
      const oldestBefore = await virtualTranscript.getAttribute('data-pact-oldest-sequence')
      // oxlint-disable-next-line eslint/no-await-in-loop -- Simulate continuous downward wheel momentum (two ticks back-to-back, with a second advance before ResizeObserver settles).
      const stepInfo = await transcript.evaluate((el) => {
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 2
        if (atBottom) return { atBottom: true, busy: false, topAfterScroll: el.scrollTop }
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 520, bubbles: true }))
        el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), el.scrollTop + 520)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
        const vt = document.querySelector<HTMLElement>('[data-pact-virtual-transcript]')
        return {
          atBottom: false,
          busy: vt?.getAttribute('aria-busy') === 'true',
          topAfterScroll: el.scrollTop,
        }
      })

      // oxlint-disable-next-line eslint/no-await-in-loop -- Capture sequence right after scroll before/during measurement settle.
      const beforeSettle = await readViewportState(window)

      if (stepInfo.busy && !midFlightNudged) {
        midFlightNudged = true
        // oxlint-disable-next-line eslint/no-await-in-loop -- Advance +260px mid-flight while loadNewer IPC is pending.
        await transcript.evaluate((el) => {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: 260, bubbles: true }))
          el.scrollTop = Math.min(
            Math.max(0, el.scrollHeight - el.clientHeight),
            el.scrollTop + 260,
          )
          el.dispatchEvent(new Event('scroll', { bubbles: true }))
        })
      } else if (!stepInfo.atBottom && step % 3 === 0) {
        // Simulate real trackpad momentum: advance scrollTop +220px without firing an immediate
        // synchronous scroll event first so any ResizeObserver / resizeItem sees live DOM scrollTop
        // ahead of TanStack's cached instance.scrollOffset.
        // oxlint-disable-next-line eslint/no-await-in-loop -- Exercise stale virtualizer.scrollOffset vs live DOM scrollTop race.
        await transcript.evaluate((el) => {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: 220, bubbles: true }))
          el.scrollTop = Math.min(
            Math.max(0, el.scrollHeight - el.clientHeight),
            el.scrollTop + 220,
          )
        })
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait 2 frames for virtualizer measurement & ResizeObserver reactions.
      await window.evaluate(
        () =>
          new Promise<void>((resolveFrame) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())),
          ),
      )

      // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect viewport progress after every downward swipe settles.
      const state = await readViewportState(window)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect busy and oldest sequence after settle.
      const [busy, oldestAfter] = await Promise.all([
        virtualTranscript.getAttribute('aria-busy'),
        virtualTranscript.getAttribute('data-pact-oldest-sequence'),
      ])
      history.push({
        step,
        beforeSeq: beforeSettle.firstVisibleSeq,
        afterSeq: state.firstVisibleSeq,
        beforeTop: Math.round(stepInfo.topAfterScroll),
        afterTop: Math.round(state.scrollTop),
        oldestBefore,
        oldestAfter,
        busy,
      })
      const stepBaseline =
        beforeSettle.firstVisibleSeq !== null
          ? Math.max(maxFirstVisibleSeq, beforeSettle.firstVisibleSeq)
          : maxFirstVisibleSeq
      if (state.firstVisibleSeq !== null) {
        const drop = stepBaseline - state.firstVisibleSeq
        if (drop > worstBackwardJump) {
          worstBackwardJump = drop
          backwardJumpDetail = `step=${step}, baseline=${stepBaseline}, after=${state.firstVisibleSeq}, trail=${JSON.stringify(history.slice(-6))}`
        }
        maxFirstVisibleSeq = Math.max(maxFirstVisibleSeq, state.firstVisibleSeq)
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- Check whether we reconnected to the live tail and reached bottom.
      const hasJump = await window
        .getByRole('button', { name: 'Jump to latest', exact: true })
        .count()
      if (hasJump === 0 && state.distanceFromBottom <= 4 && busy === 'false') {
        break
      }
    }

    expect
      .soft(
        worstBackwardJump,
        `Downward scroll jumped backward by ${worstBackwardJump} messages! ${backwardJumpDetail}`,
      )
      .toBe(0)

    await expect(window.getByRole('button', { name: 'Jump to latest', exact: true })).toHaveCount(0)
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '50')
    await expect(virtualTranscript).toHaveAttribute('data-pact-resident-message-count', '100')

    // Sub-scenario B: Scroll up inside 50..149 so sequence 62 is visible (captures liveAnchorRef),
    // return via 'Scroll to bottom' (making msg-62 unmounted), start a live turn, detach from bottom
    // via a small wheel tick / text selection before the reply commits (head eviction 51 -> 52),
    // and assert the viewport NEVER teleports back to sequence 62!
    for (let attempt = 0; attempt < 25; attempt += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Scroll upward smoothly until sequence 62 is visible near viewport top.
      const state = await readViewportState(window)
      if (
        state.firstVisibleSeq !== null &&
        state.firstVisibleSeq <= 64 &&
        state.firstVisibleSeq >= 58
      ) {
        break
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Move toward sequence 62 (~12% from top of 50..149).
      await transcript.evaluate((el, seq) => {
        const direction = seq !== null && seq < 60 ? 180 : -600
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: direction, bubbles: true }))
        el.scrollTop = Math.max(
          0,
          Math.min(
            el.scrollHeight - el.clientHeight,
            seq === null || seq > 70
              ? Math.floor((el.scrollHeight - el.clientHeight) * 0.12)
              : el.scrollTop + direction,
          ),
        )
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      }, state.firstVisibleSeq)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Wait 2 frames for layout and live anchor capture.
      await window.evaluate(
        () =>
          new Promise<void>((resolveFrame) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())),
          ),
      )
    }
    const anchorState = await readViewportState(window)
    expect(anchorState.firstVisibleSeq).not.toBeNull()
    expect(anchorState.firstVisibleSeq!).toBeLessThanOrEqual(66)

    const scrollToBottom = window.getByRole('button', { name: 'Scroll to bottom', exact: true })
    await expect(scrollToBottom).toBeVisible()
    await scrollToBottom.click()
    await expect(scrollToBottom).toHaveCount(0)
    await expect
      .poll(async () => (await readViewportState(window)).distanceFromBottom)
      .toBeLessThanOrEqual(24)

    const composer = window.getByRole('combobox', { name: 'Message', exact: true })
    await composer.fill('Stream a live turn with reasoning.')
    await composer.press('Enter')

    // Wait for the user message (seq 150) and LiveActivityBar to commit, then detach stickToBottom
    // via a small upward wheel tick (e.g. hovering a nested <pre> or initial trackpad tick) while
    // reasoning is active and BEFORE the assistant reply commits (head eviction 51 -> 52).
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '51', {
      timeout: 10_000,
    })
    const liveToggle = window.locator('[data-pact-live-activity-toggle]')
    await expect(liveToggle).toBeVisible({ timeout: 10_000 })
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
    })

    // Wait for assistant reply commit (which slides oldestSequence 51 -> 52 via head eviction).
    await expect(virtualTranscript).toHaveAttribute('data-pact-oldest-sequence', '52', {
      timeout: 15_000,
    })
    await window.evaluate(
      () =>
        new Promise<void>((resolveFrame) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())),
        ),
    )

    const afterTurn1 = await readViewportState(window)
    expect
      .soft(
        afterTurn1.firstVisibleSeq ?? -1,
        `Live streaming teleported back to historical anchor! state=${JSON.stringify(afterTurn1)}`,
      )
      .toBeGreaterThanOrEqual(140)

    // Toggle Settings open/closed while slightly off bottom, return to bottom, send a second live turn,
    // and assert live bottom follow stays pinned through completion (no leaked gapRestoreRef / _clampedAdjustment).
    await transcript.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }))
      el.scrollTop = Math.max(0, el.scrollTop - 200)
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await window.getByRole('button', { name: /^Settings(?:\b|$)/u }).click()
    await expect(window.getByRole('heading', { name: 'Default session settings' })).toBeVisible()
    await window.getByRole('button', { name: 'Back to app', exact: true }).click()

    if (await scrollToBottom.count()) {
      await scrollToBottom.click()
    } else {
      await transcript.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true }))
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
    }
    await expect
      .poll(async () => (await readViewportState(window)).distanceFromBottom)
      .toBeLessThanOrEqual(24)

    await composer.fill('Second live turn.')
    await composer.press('Enter')
    await expect(window.getByText('Bounded lifecycle response.', { exact: true })).toHaveCount(2, {
      timeout: 15_000,
    })
    const afterTurn2 = await readViewportState(window)
    expect.soft(afterTurn2.distanceFromBottom).toBeLessThan(400)
  } finally {
    await quitPact(app)
    await fixture.dispose()
  }
})

async function seedOverestimatedStreamingConversation(fixture: RuntimeFixture): Promise<{
  sessionId: string
  sessionTitle: string
  sequenceByMessageId: Record<string, number>
}> {
  const database = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const sessionTitle = 'Overestimated Scroll & Live Stream fixture'
  const createdAt = '2026-09-26T00:00:00.000Z'
  const directoryPath = await fixture.createProjectDirectory('overestimated-scroll-project')
  const totalSeeded = 150
  const sequenceByMessageId: Record<string, number> = {}
  try {
    database.projectCatalogRepository.add({
      id: projectId,
      name: 'Overestimated Scroll project',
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
    const rows = Array.from({ length: totalSeeded }, (_, sequence) => {
      const id = randomUUID()
      sequenceByMessageId[id] = sequence
      const role = sequence % 2 === 0 ? ('user' as const) : ('assistant' as const)
      const overestimatedLink =
        role === 'assistant' && sequence >= 40 && sequence <= 145 && sequence % 6 === 1
      return {
        id,
        sessionId,
        role,
        ...(role === 'assistant' ? { agentId: 'codex' as const } : {}),
        content: overestimatedLink
          ? `[Summary step ${sequence}](https://example.com/${'segment/'.repeat(450)})`
          : `Scroll fixture message ${sequence}`,
        contentRevision: 0,
        state: 'complete' as const,
        sequence,
        createdAt,
        updatedAt: createdAt,
      }
    })
    database.drizzle.transaction((transaction) => {
      for (let offset = 0; offset < rows.length; offset += 50) {
        transaction
          .insert(conversationMessages)
          .values(rows.slice(offset, offset + 50))
          .run()
      }
    })
  } finally {
    database.close()
  }
  return { sessionId, sessionTitle, sequenceByMessageId }
}

async function seedHistoricalSettledFanout(
  databaseFile: string,
  sessionId: string,
  targetUserSequence: number,
): Promise<void> {
  const database = await PactDatabase.open({ filePath: databaseFile, migrationsFolder })
  try {
    const allMessages = database.drizzle
      .select({ id: conversationMessages.id, sequence: conversationMessages.sequence })
      .from(conversationMessages)
      .all()
      .filter(
        (row) => row.sequence === targetUserSequence || row.sequence === targetUserSequence + 1,
      )
    const rootUser = allMessages.find((row) => row.sequence === targetUserSequence)
    if (!rootUser) throw new Error('Missing target user message for historical fan-out fixture.')
    const createdAt = '2026-09-25T12:00:00.000Z'
    const advisorRoleId = randomUUID()
    const parentRunId = randomUUID()
    const batchId = randomUUID()
    const specRunA = randomUUID()
    const specRunB = randomUUID()
    const delA = randomUUID()
    const delB = randomUUID()
    database.drizzle
      .insert(agentRuns)
      .values([
        {
          id: parentRunId,
          sessionId,
          userMessageId: rootUser.id,
          agentId: 'codex',
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: 'gpt-5.6-sol',
          effort: 'high',
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: specRunA,
          sessionId,
          userMessageId: rootUser.id,
          agentId: 'claude',
          roleId: advisorRoleId,
          roleSlug: 'advisor',
          roleDisplayName: 'Advisor',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          runPurpose: 'delegated_specialist',
          delegationId: delA,
          fanoutBatchId: batchId,
          contextMode: 'clean_brief',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: 'claude-opus-4-6',
          effort: 'high',
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: specRunB,
          sessionId,
          userMessageId: rootUser.id,
          agentId: 'claude',
          roleId: advisorRoleId,
          roleSlug: 'advisor',
          roleDisplayName: 'Advisor',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          runPurpose: 'delegated_specialist',
          delegationId: delB,
          fanoutBatchId: batchId,
          contextMode: 'clean_brief',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: 'claude-opus-4-6',
          effort: 'high',
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()
    database.drizzle
      .insert(roleDelegations)
      .values([
        {
          id: delA,
          sessionId,
          rootUserMessageId: rootUser.id,
          parentRunId,
          fanoutBatchId: batchId,
          nativeCallId: `hist-fanout-${delA}`,
          turnSequenceOrdinal: 1,
          targetRoleId: advisorRoleId,
          targetRoleSlug: 'advisor',
          targetRoleDisplayName: 'Advisor',
          targetRoleRevision: 1,
          targetAgentId: 'claude',
          capability: 'read_only',
          turnWriteAccess: 'read_only',
          rolePersistence: 'ephemeral_cold',
          contextMode: 'clean_brief',
          goal: 'Historical fanout member A',
          doneCriteria: 'Done',
          status: 'completed',
          outcomeKind: 'done',
          specialistRunId: specRunA,
          resumeClaimedAt: createdAt,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: delB,
          sessionId,
          rootUserMessageId: rootUser.id,
          parentRunId,
          fanoutBatchId: batchId,
          nativeCallId: `hist-fanout-${delB}`,
          turnSequenceOrdinal: 2,
          targetRoleId: advisorRoleId,
          targetRoleSlug: 'advisor',
          targetRoleDisplayName: 'Advisor',
          targetRoleRevision: 1,
          targetAgentId: 'claude',
          capability: 'read_only',
          turnWriteAccess: 'read_only',
          rolePersistence: 'ephemeral_cold',
          contextMode: 'clean_brief',
          goal: 'Historical fanout member B',
          doneCriteria: 'Done',
          status: 'completed',
          outcomeKind: 'done',
          specialistRunId: specRunB,
          resumeClaimedAt: createdAt,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()
  } finally {
    database.close()
  }
}

async function readMessagePage(
  window: Page,
  sessionId: string,
): Promise<{ bytes: number; count: number; hasOlder: boolean }> {
  return window.evaluate(async (requestedSessionId) => {
    const pact: unknown = Reflect.get(globalThis, 'pact')
    if (
      !pact ||
      typeof pact !== 'object' ||
      !('getConversation' in pact) ||
      typeof pact.getConversation !== 'function'
    ) {
      throw new Error('Pact bridge is unavailable.')
    }
    const reply = await pact.getConversation({
      scope: 'messages',
      sessionId: requestedSessionId,
    })
    if (!reply.ok || reply.value.scope !== 'messages') {
      throw new Error('Conversation page is unavailable.')
    }
    return {
      bytes: new TextEncoder().encode(JSON.stringify(reply)).byteLength,
      count: reply.value.messages.length,
      hasOlder: reply.value.hasOlder,
    }
  }, sessionId)
}

// The authoritative snapshot must have reached the missed sequence. Drop real
// committed notifications, not invent future sequence numbers with no durable readback.
async function publishRealGap(
  app: ElectronApplication,
  window: Page,
  sessionId: string,
  aroundMessageId: string,
): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents
    const original = contents.send.bind(contents)
    Reflect.set(contents, 'historyGapOriginalSend', original)
    contents.send = (channel, ...args) => {
      if (channel !== 'pact:conversation:changed') original(channel, ...args)
    }
  })
  try {
    const patch = await window.evaluate(
      async ({ sessionId: requestedSessionId, aroundMessageId: requestedMessageId }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const page = await bridge.getConversation({
          scope: 'messages',
          sessionId: requestedSessionId,
          aroundMessageId: requestedMessageId,
        })
        const drafts = await bridge.getConversation({
          scope: 'drafts',
          sessionId: requestedSessionId,
        })
        if (
          !page.ok ||
          page.value.scope !== 'messages' ||
          !drafts.ok ||
          drafts.value.scope !== 'drafts'
        )
          throw Error('Gap fixture unavailable')
        const source = page.value.messages.find(
          (item) => item.kind === 'complete' && /^History message \d+$/u.test(item.message.content),
        )
        if (!source || source.kind !== 'complete') throw Error('Missing complete gap source')
        const text = source.message.content
        const hash = [
          ...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
        ]
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('')
        const commentId = crypto.randomUUID()
        const created = await bridge.saveCommentDraft({
          mode: 'create',
          sessionId: requestedSessionId,
          commentId,
          expectedCommentsRevision: drafts.value.commentsRevision,
          body: 'Synthetic gap fixture',
          anchor: {
            type: 'message',
            messageId: source.message.id,
            contentHash: hash,
            textBasis: 'markdown-visible-v2',
            startOffset: 0,
            endOffset: text.length,
            quote: text,
          },
        })
        if (!created.ok || !created.value.comments) throw Error('Gap source mutation failed')
        const removed = await bridge.removeCommentDraft({
          sessionId: requestedSessionId,
          commentId,
          expectedCommentsRevision: created.value.comments.revision,
        })
        if (!removed.ok) throw Error('Gap source cleanup failed')
        return removed.value
      },
      { sessionId, aroundMessageId },
    )
    await app.evaluate(({ BrowserWindow }, committedPatch) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents
      const original: typeof contents.send = Reflect.get(contents, 'historyGapOriginalSend')
      original('pact:conversation:changed', committedPatch)
    }, patch)
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents
      contents.send = Reflect.get(contents, 'historyGapOriginalSend')
      Reflect.deleteProperty(contents, 'historyGapOriginalSend')
    })
  }
}

async function seedLongConversation(fixture: RuntimeFixture): Promise<{
  sessionId: string
  sessionTitle: string
  sourceMessageId: string
  fullSnapshotBytes: number
  firstPageBytes: number
  fullReadMs: number
  pageReadMs: number
  streamCompleteReadDelta: number
  streamPatchMaxBytes: number
  streamTotalMs: number
}> {
  const database = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const sessionTitle = 'Long Conversation fixture'
  const createdAt = '2026-09-26T00:00:00.000Z'
  const directoryPath = await fixture.createProjectDirectory('long-conversation-project')
  database.projectCatalogRepository.add({
    id: projectId,
    name: 'Long Conversation project',
    directoryPath,
    kind: 'git',
    createdAt,
  })
  database.sessionRepository.create(
    { id: sessionId, projectId, title: sessionTitle, createdAt },
    {
      lead: { agentId: 'codex', model: 'gpt-5.6-sol', effort: 'high' },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )

  const messageIds = Array.from({ length: messageCount }, () => randomUUID())
  const runId = randomUUID()
  database.drizzle
    .insert(agentRuns)
    .values({
      id: runId,
      sessionId,
      userMessageId: messageIds[messageCount - 2]!,
      agentId: 'codex',
      contextMode: 'incremental_handoff',
      status: 'running',
      nativeTurnId: 'fixture-stream-turn',
      attemptCount: 1,
      settingsRevision: 1,
      model: 'gpt-5.6-sol',
      effort: 'high',
      createdAt,
      updatedAt: createdAt,
    })
    .run()

  const rows = messageIds.map((id, sequence) => {
    const role = sequence % 2 === 0 ? ('user' as const) : ('assistant' as const)
    const latest = sequence === messageCount - 1
    return {
      id,
      sessionId,
      ...(sequence >= messageCount - 2 ? { runId } : {}),
      role,
      ...(role === 'assistant' ? { agentId: 'codex' as const } : {}),
      content: latest
        ? `Large response\n\n${'x'.repeat(CONVERSATION_MARKDOWN_BYTES + 1)}`
        : sequence === 100
          ? `Intro.\n\n${'A paragraph before the quote.\n\n'.repeat(150)}Middle quote for precise navigation\n\n${'A paragraph after the quote.\n\n'.repeat(150)}`
          : sequence >= 9980 && sequence < 9990
            ? `History message ${sequence}\n\n${'A variable-height **paragraph** with inline code.\n\n'.repeat((sequence % 5) + 1)}`
            : `History message ${sequence}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence,
      createdAt,
      updatedAt: createdAt,
    }
  })
  database.drizzle.transaction((transaction) => {
    for (let offset = 0; offset < rows.length; offset += 50) {
      transaction
        .insert(conversationMessages)
        .values(rows.slice(offset, offset + 50))
        .run()
    }
  })

  database.drizzle
    .insert(agentRunActivities)
    .values(
      Array.from({ length: 60 }, (_, sequence) => ({
        id: randomUUID(),
        sessionId,
        runId,
        agentId: 'codex' as const,
        nativeId: `work-log-${sequence}`,
        kind: 'reasoning' as const,
        title: `Step ${sequence}`,
        detail: `Durable detail ${sequence}`,
        detailRevision: 0,
        status: 'completed' as const,
        sequence,
        createdAt,
        updatedAt: createdAt,
      })),
    )
    .run()

  const commentMessageIds = messageIds.slice(-3)
  database.drizzle
    .insert(anchoredComments)
    .values(
      Array.from({ length: 30 }, (_, position) => {
        const messageId = commentMessageIds[Math.floor(position / 10)]!
        const sourceIndex =
          position === 20 ? 50 : position === 21 ? 9990 : position === 22 ? 100 : undefined
        const sourceMessageId = sourceIndex === undefined ? messageId : messageIds[sourceIndex]!
        const quote =
          position === 20
            ? 'History message 50'
            : position === 21
              ? 'History message 9990'
              : position === 22
                ? 'Middle quote for precise navigation'
                : 'History'
        const startOffset =
          sourceIndex === undefined
            ? 0
            : markdownVisibleProjection(rows[sourceIndex]!.content).indexOf(quote)
        return {
          id: randomUUID(),
          sessionId,
          body: `Comment ${position + 1}`,
          anchorJson: JSON.stringify({
            type: 'message',
            messageId: sourceMessageId,
            contentHash:
              sourceIndex !== undefined
                ? createHash('sha256').update(rows[sourceIndex]!.content).digest('hex')
                : 'a'.repeat(64),
            textBasis: 'markdown-visible-v2',
            startOffset,
            endOffset: startOffset + quote.length,
            quote,
          }),
          createdAt,
          updatedAt: createdAt,
          sentWithMessageId: messageId,
          position,
        }
      }),
    )
    .run()

  const fullReadStartedAt = performance.now()
  const fullSnapshot = database.conversationRepository.read(sessionId)
  const fullReadMs = performance.now() - fullReadStartedAt
  const pageReadStartedAt = performance.now()
  const firstPage = database.conversationRepository.readPage({ scope: 'messages', sessionId })
  const pageReadMs = performance.now() - pageReadStartedAt
  const fullSnapshotBytes = Buffer.byteLength(JSON.stringify(fullSnapshot), 'utf8')
  const firstPageBytes = Buffer.byteLength(JSON.stringify(firstPage), 'utf8')
  const completeReadsBeforeStream = database.conversationRepository.diagnostics().completeReads
  const streamStartedAt = performance.now()
  const streamPatches = Array.from({ length: 100 }, (_, index) =>
    database.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'text.delta',
      turnId: 'fixture-stream-turn',
      outputId: 'fixture-stream-output',
      text: `-${index}`,
    }),
  )
  database.conversationRepository.applyEvent(sessionId, runId, {
    agentId: 'codex',
    type: 'text.completed',
    turnId: 'fixture-stream-turn',
    outputId: 'fixture-stream-output',
    text: rows.at(-1)?.content ?? '',
  })
  database.conversationRepository.applyEvent(sessionId, runId, {
    agentId: 'codex',
    type: 'turn.completed',
    turnId: 'fixture-stream-turn',
    outcome: 'completed',
  })
  const streamTotalMs = performance.now() - streamStartedAt
  const streamCompleteReadDelta =
    database.conversationRepository.diagnostics().completeReads - completeReadsBeforeStream
  const streamPatchMaxBytes = Math.max(
    ...streamPatches.map((patch) => Buffer.byteLength(JSON.stringify(patch), 'utf8')),
  )
  database.close()
  return {
    sessionId,
    sessionTitle,
    sourceMessageId: messageIds[50]!,
    fullSnapshotBytes,
    firstPageBytes,
    fullReadMs,
    pageReadMs,
    streamCompleteReadDelta,
    streamPatchMaxBytes,
    streamTotalMs,
  }
}
