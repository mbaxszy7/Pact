import { Terminal } from '@xterm/headless'
import { afterAll, describe, expect, it, vi } from 'vitest'

import type { TerminalWorkerMessage, TerminalWorkerRequest } from './terminal-worker.js'

type WorkerRequestPayload = TerminalWorkerRequest extends infer T
  ? T extends { id: number }
    ? Omit<T, 'id'>
    : never
  : never

const workerBus = vi.hoisted(() => {
  const replies = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  const outputs: TerminalWorkerMessage[] = []
  const messageListeners: Array<(msg: TerminalWorkerRequest) => void> = []
  const port = {
    on(event: string, listener: (msg: TerminalWorkerRequest) => void) {
      if (event === 'message') messageListeners.push(listener)
    },
    postMessage(msg: TerminalWorkerMessage) {
      if (msg.type === 'reply') {
        const pending = replies.get(msg.id)
        if (!pending) return
        replies.delete(msg.id)
        if (msg.ok) pending.resolve(msg.value)
        else pending.reject(new Error(msg.error))
        return
      }
      outputs.push(msg)
    },
  }
  let nextId = 0
  return {
    port,
    outputs,
    request(payload: WorkerRequestPayload): Promise<unknown> {
      const id = ++nextId
      return new Promise<unknown>((resolve, reject) => {
        replies.set(id, { resolve, reject })
        const full: TerminalWorkerRequest = { ...payload, id }
        for (const listener of messageListeners) listener(full)
      })
    },
  }
})

vi.mock('node:worker_threads', () => ({
  parentPort: workerBus.port,
}))

await import('./terminal-worker.js')

const TERMINAL_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID = '22222222-2222-4222-8222-222222222222'

function readField(obj: unknown, key: string): unknown {
  return obj && typeof obj === 'object' ? Reflect.get(obj, key) : undefined
}

describe('terminal-worker pure-observer remote-view protocol', () => {
  afterAll(async () => {
    await workerBus.request({ type: 'destroy', terminalId: TERMINAL_ID }).catch(() => undefined)
  })

  it('serves unchanged, contiguous delta prefixes with hasMore, and isolated remoteSnapshot without disturbing local pinnedSnapshot', async () => {
    await workerBus.request({
      type: 'create',
      terminalId: TERMINAL_ID,
      projectId: PROJECT_ID,
      cols: 80,
      rows: 24,
      visible: false,
      rendererRetained: false,
    })

    // Feed 6 chunks of 10 KiB each (> 34 KiB single delta JSON budget, fits well inside 256 KiB delta ring).
    for (let i = 0; i < 6; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Ordered PTY output feed.
      await workerBus.request({
        type: 'feed',
        terminalId: TERMINAL_ID,
        data: `LINE_${i}_${'a'.repeat(10 * 1024)}\r\n`,
      })
    }

    // 1. First remote-view with fromSeq=1 returns contiguous delta prefix (<= 34 KiB) with hasMore=true (NOT full snapshot).
    const page1 = await workerBus.request({
      type: 'remote-view',
      terminalId: TERMINAL_ID,
      fromSeq: 1,
      expectedCols: 80,
      expectedRows: 24,
    })
    expect(page1).toMatchObject({ kind: 'delta', hasMore: true })
    const page1ToSeq = Number(readField(page1, 'toSeq'))
    expect(page1ToSeq).toBeGreaterThan(1)
    expect(Buffer.byteLength(JSON.stringify(page1), 'utf8')).toBeLessThanOrEqual(40 * 1024)

    // 2. Continue from page1.toSeq until hasMore === false.
    let cursor = page1ToSeq
    let guard = 0
    while (guard < 10) {
      guard += 1
      // oxlint-disable-next-line eslint/no-await-in-loop -- Paginated delta catch-up.
      const next = await workerBus.request({
        type: 'remote-view',
        terminalId: TERMINAL_ID,
        fromSeq: cursor,
        expectedCols: 80,
        expectedRows: 24,
      })
      expect(readField(next, 'kind')).toBe('delta')
      const nextToSeq = Number(readField(next, 'toSeq'))
      expect(nextToSeq).toBeGreaterThan(cursor)
      cursor = nextToSeq
      if (readField(next, 'hasMore') === false) break
    }
    expect(guard).toBeLessThan(10)

    // 3. Polling at head with matching geometry returns `unchanged`.
    const unchanged = await workerBus.request({
      type: 'remote-view',
      terminalId: TERMINAL_ID,
      fromSeq: cursor,
      expectedCols: 80,
      expectedRows: 24,
    })
    expect(unchanged).toMatchObject({ kind: 'unchanged', seq: cursor })

    // 4. Local pinnedSnapshot and remoteSnapshot are completely isolated.
    const localSnapPage1 = await workerBus.request({
      type: 'snapshot',
      terminalId: TERMINAL_ID,
    })
    expect(readField(localSnapPage1, 'kind')).toBe('snapshot')
    const localVersion = Number(readField(localSnapPage1, 'snapshotVersion'))
    const localNextOffset = readField(localSnapPage1, 'nextOffset')
    expect(typeof localNextOffset).toBe('number')

    // Trigger remote snapshot (no fromSeq) while local snapshot is active.
    const remoteSnap = await workerBus.request({
      type: 'remote-view',
      terminalId: TERMINAL_ID,
    })
    expect(remoteSnap).toMatchObject({ kind: 'snapshot', seq: cursor })
    const remoteSnapVersion1 = Number(readField(remoteSnap, 'snapshotVersion'))
    expect(remoteSnapVersion1).toBeGreaterThanOrEqual(1)
    const remoteSnapNextOffset = Number(readField(remoteSnap, 'nextOffset'))
    expect(remoteSnapNextOffset).toBeGreaterThan(0)

    // Local snapshot page 2 still honors the original local pinnedVersion without clobbering.
    const localSnapPage2 = await workerBus.request({
      type: 'snapshot',
      terminalId: TERMINAL_ID,
      offset: Number(localNextOffset),
      pinnedVersion: localVersion,
    })
    expect(localSnapPage2).toMatchObject({ kind: 'snapshot', snapshotVersion: localVersion })

    // 5. Same-seq A -> B -> A resize invalidates remoteSnapshot and mints a new monotonic snapshotVersion
    //    so stale page-2 continuation cannot stitch old-layout and new-layout pages.
    await workerBus.request({
      type: 'resize',
      terminalId: TERMINAL_ID,
      cols: 100,
      rows: 30,
    })
    const afterResize = await workerBus.request({
      type: 'remote-view',
      terminalId: TERMINAL_ID,
      fromSeq: cursor,
      expectedCols: 80,
      expectedRows: 24,
    })
    expect(afterResize).toMatchObject({ kind: 'snapshot', seq: cursor, cols: 100, rows: 30 })
    const remoteSnapVersion2 = Number(readField(afterResize, 'snapshotVersion'))
    expect(remoteSnapVersion2).toBeGreaterThan(remoteSnapVersion1)

    await workerBus.request({
      type: 'resize',
      terminalId: TERMINAL_ID,
      cols: 80,
      rows: 24,
    })
    const staleContinuation = await workerBus.request({
      type: 'remote-view',
      terminalId: TERMINAL_ID,
      expectedCols: 80,
      expectedRows: 24,
      snapshotVersion: remoteSnapVersion1,
      offset: remoteSnapNextOffset,
    })
    expect(staleContinuation).toMatchObject({
      kind: 'snapshot',
      seq: cursor,
      offset: 0,
      cols: 80,
      rows: 24,
    })
    expect(Number(readField(staleContinuation, 'snapshotVersion'))).toBeGreaterThan(
      remoteSnapVersion2,
    )

    // 6. Dense 400x120 terminal with rendererRetained=true near 12 MiB cap paginates full viewport
    //    deterministically without truncating tail lines or losing terminal input modes.
    const wideId = '33333333-3333-4333-8333-333333333333'
    try {
      await workerBus.request({
        type: 'create',
        terminalId: wideId,
        projectId: PROJECT_ID,
        cols: 400,
        rows: 120,
        visible: false,
        rendererRetained: true,
      })
      for (let batch = 0; batch < 62; batch += 1) {
        let block = ''
        for (let row = 0; row < 20; row += 1) {
          const lineNo = batch * 20 + row
          const tag = `LINE_${String(lineNo).padStart(4, '0')}_`
          block += `${tag}${'W'.repeat(398 - tag.length)}\r\n`
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Populate dense wide buffer to ~1240 lines.
        await workerBus.request({
          type: 'feed',
          terminalId: wideId,
          data: block,
        })
      }
      // Enable bracketed paste + application cursor modes right on the final line.
      await workerBus.request({
        type: 'feed',
        terminalId: wideId,
        data: '\u001b[?2004h\u001b[?1hTAIL_CURSOR_SENTINEL',
      })

      // Interleave Reader A and Reader B against the same stationary dense 400x120 uncached viewport:
      // both must share the same snapshotVersion and finish full reconstruction cleanly.
      const readerAPage1 = await workerBus.request({
        type: 'remote-view',
        terminalId: wideId,
        expectedCols: 400,
        expectedRows: 120,
      })
      const readerBPage1 = await workerBus.request({
        type: 'remote-view',
        terminalId: wideId,
        expectedCols: 400,
        expectedRows: 120,
      })
      expect(readField(readerAPage1, 'kind')).toBe('snapshot')
      expect(readField(readerBPage1, 'kind')).toBe('snapshot')
      const sharedSnapVersion = Number(readField(readerAPage1, 'snapshotVersion'))
      expect(Number(readField(readerBPage1, 'snapshotVersion'))).toBe(sharedSnapVersion)

      const finishReader = async (firstPage: unknown) => {
        const firstText = readField(firstPage, 'text')
        expect(typeof firstText).toBe('string')
        let acc = typeof firstText === 'string' ? firstText : ''
        let nextOffset = readField(firstPage, 'nextOffset')
        let pages = 1
        let lastReply = firstPage
        while (nextOffset !== null && pages < 16) {
          pages += 1
          // oxlint-disable-next-line eslint/no-await-in-loop -- Paginate full uncached viewport reconstruction.
          const page = await workerBus.request({
            type: 'remote-view',
            terminalId: wideId,
            expectedCols: 400,
            expectedRows: 120,
            offset: Number(nextOffset),
            snapshotVersion: sharedSnapVersion,
          })
          lastReply = page
          expect(readField(page, 'kind')).toBe('snapshot')
          expect(Number(readField(page, 'snapshotVersion'))).toBe(sharedSnapVersion)
          expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(48 * 1024)
          const pageText = readField(page, 'text')
          expect(typeof pageText).toBe('string')
          if (typeof pageText === 'string') acc += pageText
          nextOffset = readField(page, 'nextOffset')
        }
        return { acc, pages, lastReply }
      }

      const [resA, resB] = [await finishReader(readerAPage1), await finishReader(readerBPage1)]
      for (const res of [resA, resB]) {
        expect(res.pages).toBeGreaterThanOrEqual(2)
        expect(res.pages).toBeLessThan(16)
        expect(res.acc).toContain('LINE_1239_')
        expect(res.acc).toContain('TAIL_CURSOR_SENTINEL')
        expect(readField(res.lastReply, 'inputModes')).toEqual({
          bracketedPaste: true,
          applicationCursor: true,
        })
      }
    } finally {
      await workerBus.request({ type: 'destroy', terminalId: wideId }).catch(() => undefined)
    }

    // Pure observer: invisible terminal emitted zero local output events during all remote-view reads.
    expect(workerBus.outputs).toHaveLength(0)
  })

  it('survives concurrent feed and destroy after ring eviction without crashing sibling terminals or emitting post-destroy output', async () => {
    const victimId = '33333333-3333-4333-8333-333333333333'
    const siblingId = '44444444-4444-4444-8444-444444444444'
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)
    try {
      await workerBus.request({
        type: 'create',
        terminalId: victimId,
        projectId: PROJECT_ID,
        cols: 80,
        rows: 24,
        visible: true,
        rendererRetained: false,
      })
      await workerBus.request({
        type: 'create',
        terminalId: siblingId,
        projectId: PROJECT_ID,
        cols: 80,
        rows: 24,
        visible: false,
        rendererRetained: false,
      })

      // Fill victim's delta ring well past the 256 KiB cap so ringHead > 0 and ringUtf8Bytes ≈ 256 KiB.
      const chunk24k = `${'Z'.repeat(24 * 1024)}\r\n`
      for (let i = 0; i < 14; i += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Deterministically advance ring past eviction.
        await workerBus.request({ type: 'feed', terminalId: victimId, data: chunk24k })
      }
      workerBus.outputs.length = 0

      // Spy on Terminal.prototype.write to prove the write enters xterm's async WriteBuffer BEFORE destroy runs.
      const writeSpy = vi.spyOn(Terminal.prototype, 'write')
      try {
        const writeCallsBefore = writeSpy.mock.calls.length
        const feedPromise = workerBus.request({
          type: 'feed',
          terminalId: victimId,
          data: `POST_DESTROY_SENTINEL_${'Q'.repeat(24 * 1024)}\r\n`,
        })
        // Flush microtasks so handleFeed's `instance.pending.then(...)` has synchronously invoked `terminal.write(...)`
        // and queued xterm's async `setTimeout(_innerWrite)` callback BEFORE `destroy` executes.
        for (let tick = 0; tick < 4; tick += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Drain pending promise chain deterministically.
          await new Promise<void>((resolve) => queueMicrotask(resolve))
        }
        expect(writeSpy.mock.calls.length).toBeGreaterThan(writeCallsBefore)

        const destroyPromise = workerBus.request({ type: 'destroy', terminalId: victimId })
        await Promise.all([destroyPromise, feedPromise])

        // Flush xterm WriteBuffer timers to ensure any late write callback has settled cleanly.
        await new Promise((resolve) => setTimeout(resolve, 60))
      } finally {
        writeSpy.mockRestore()
      }

      expect(uncaught).toEqual([])
      const postDestroyVictimOutputs = workerBus.outputs.filter(
        (msg) => msg.type === 'output' && msg.chunks.some((chunk) => chunk.terminalId === victimId),
      )
      expect(postDestroyVictimOutputs).toEqual([])

      // Sibling terminal on the exact same worker continues answering feed and snapshot cleanly.
      await workerBus.request({
        type: 'feed',
        terminalId: siblingId,
        data: 'SIBLING_ALIVE_OK\r\n',
      })
      const snap = await workerBus.request({
        type: 'snapshot',
        terminalId: siblingId,
      })
      expect(readField(snap, 'kind')).toBe('snapshot')
      expect(readField(snap, 'text')).toContain('SIBLING_ALIVE_OK')
    } finally {
      process.off('uncaughtException', onUncaught)
      await workerBus.request({ type: 'destroy', terminalId: victimId }).catch(() => undefined)
      await workerBus.request({ type: 'destroy', terminalId: siblingId }).catch(() => undefined)
    }
  })
})
