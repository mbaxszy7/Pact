import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  IPC_CHANNELS,
  type DiagnosticPacket,
  type TranscriptScrollDiagnosticInput,
} from '@pact/contracts'

import type { RendererTrust } from '../renderer-trust'

const harness = vi.hoisted(() => ({
  listeners: new Map<string, (...args: unknown[]) => void>(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  posted: [] as DiagnosticPacket[],
  workerEmitter: undefined as EventEmitter | undefined,
  terminate: vi.fn<() => Promise<number>>(async () => 0),
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '1.2.3' },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      harness.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      harness.handlers.delete(channel)
    },
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      harness.listeners.set(channel, listener)
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      if (harness.listeners.get(channel) === listener) harness.listeners.delete(channel)
    },
  },
  Menu: function () {
    return {}
  },
  MenuItem: function () {
    return {}
  },
  shell: { openPath: async () => '' },
}))

vi.mock('node:worker_threads', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    Worker: class MockWorker extends Emitter {
      constructor() {
        super()
        harness.workerEmitter = this
      }
      postMessage(packet: DiagnosticPacket): void {
        harness.posted.push(packet)
        if (packet.type === 'diagnostic.close') {
          queueMicrotask(() => this.emit('message', { type: 'diagnostic.closed' }))
        }
      }
      terminate(): Promise<number> {
        return harness.terminate()
      }
    },
  }
})

import { DiagnosticLogs } from './diagnostics'

const VALID_SCROLL_PAYLOAD: TranscriptScrollDiagnosticInput = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  kind: 'unexplained_upward_scroll',
  mode: 'reading',
  dir: 'older',
  top: 3200,
  prevTop: 4100,
  vOff: 3200,
  sh: 10_000,
  prevSh: 10_000,
  ch: 800,
  listOff: 28,
  msgs: 100,
  rows: 100,
  oldSeq: 0,
  newSeq: 99,
  r0: 14,
  r1: 24,
  aIdx: 16,
  aSeq: 16,
  unmeasAbove: 3,
  dropped: 0,
  trace: [
    {
      dt: 0,
      op: 'scroll',
      m: 'reading',
      d: 'older',
      top: 3200,
      vOff: 3200,
      sh: 10_000,
      ch: 800,
      r0: 14,
      r1: 24,
      dSz: -900,
    },
  ],
}

class FakeSender extends EventEmitter {
  destroyed = false
  constructor(
    readonly id: number,
    public osPid: number,
  ) {
    super()
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  getOSProcessId(): number {
    return this.osPid
  }
}

describe('DiagnosticLogs renderer scroll diagnostics lifecycle', () => {
  const dirs: string[] = []

  afterEach(async () => {
    vi.useRealTimers()
    harness.listeners.clear()
    harness.handlers.clear()
    harness.posted.length = 0
    harness.terminate.mockClear()
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('rejects non-positive PIDs without poisoning sender slot, rotates PID on reload while preserving rate limit, detaches destroyed listener on close, and reports renderer drops', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'))
    const dir = await mkdtemp(join(tmpdir(), 'pact-diag-main-'))
    dirs.push(dir)
    const trust: RendererTrust = {
      loadUrl: 'http://localhost:5173',
      allowsNavigation: () => false,
      registerWindow: () => () => undefined,
      assertTrustedMainFrame: () => undefined,
      trustedWindows: () => [],
    }

    const logs = new DiagnosticLogs(dir, trust)
    const listener = harness.listeners.get(IPC_CHANNELS.transcriptScrollDiagnostic)
    expect(listener).toBeDefined()

    const sender = new FakeSender(42, 0)
    const event = { sender }

    // 1. pid === 0 is silently rejected and must not register/poison the sender slot.
    listener!(event, VALID_SCROLL_PAYLOAD)
    expect(sender.listenerCount('destroyed')).toBe(0)
    const scrollRecords = () =>
      harness.posted.filter(
        (p): p is Extract<DiagnosticPacket, { type: 'diagnostic.record' }> =>
          p.type === 'diagnostic.record' && p.record.scrollJump !== undefined,
      )
    expect(scrollRecords()).toHaveLength(0)

    // 2. Valid PID registers once and emits with pid=5001.
    sender.osPid = 5001
    listener!(event, VALID_SCROLL_PAYLOAD)
    expect(sender.listenerCount('destroyed')).toBe(1)
    expect(scrollRecords()).toHaveLength(1)
    expect(scrollRecords()[0]!.record.identity.pid).toBe(5001)

    // 3. Same senderId reloads with new OS PID within <1000ms: identity rotates, rate limit is preserved.
    sender.osPid = 6002
    vi.advanceTimersByTime(500)
    listener!(event, VALID_SCROLL_PAYLOAD)
    expect(scrollRecords()).toHaveLength(1)

    // After 1000ms cooldown passes, new PID 6002 is recorded on the rotated producer.
    vi.advanceTimersByTime(600)
    listener!(event, VALID_SCROLL_PAYLOAD)
    expect(scrollRecords()).toHaveLength(2)
    expect(scrollRecords()[1]!.record.identity.pid).toBe(6002)

    // 4. Exhaust the 48-credit non-error pending cap on the renderer producer (without acking worker)
    // and verify status().dropped reflects renderer producer drops.
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(61_000)
      for (let j = 0; j < 12; j += 1) {
        vi.advanceTimersByTime(1100)
        listener!(event, VALID_SCROLL_PAYLOAD)
      }
    }
    expect(logs.status().dropped).toBeGreaterThan(0)

    // 5. close() detaches destroyed listeners cleanly so no reference to DiagnosticLogs leaks.
    vi.useRealTimers()
    await logs.close()
    expect(sender.listenerCount('destroyed')).toBe(0)
  })
})
