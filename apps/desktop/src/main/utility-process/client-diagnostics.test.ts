import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { diagnosticEventSchema, type DiagnosticEvent } from '@pact/contracts/diagnostics'

const harness = vi.hoisted(() => {
  class Child {
    readonly pid = 123
    readonly posted: Record<string, unknown>[] = []
    private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>()
    on(event: string, listener: (...args: unknown[]) => void): this {
      const listeners = this.listeners.get(event) ?? []
      listeners.push(listener)
      this.listeners.set(event, listeners)
      return this
    }
    postMessage(message: Record<string, unknown>): void {
      this.posted.push(message)
    }
    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args)
    }
    kill(): void {}
  }
  return { Child, children: [] as Child[] }
})
vi.mock('electron', () => ({
  app: { isPackaged: false },
  utilityProcess: {
    fork: () => {
      const child = new harness.Child()
      harness.children.push(child)
      return child
    },
  },
}))

import { createUtilityProcessClient } from './client'

afterEach(() => {
  vi.useRealTimers()
  harness.children.length = 0
})

function start(options?: { debugEnabled?: boolean }) {
  const events: DiagnosticEvent[] = []
  const diagnostics = {
    identity: {
      process: 'main' as const,
      pid: process.pid,
      launchId: randomUUID(),
      appVersion: '0.0.0',
    },
    ...(options?.debugEnabled !== undefined ? { isDebugEnabled: () => options.debugEnabled! } : {}),
    record: (event: DiagnosticEvent) => {
      events.push(diagnosticEventSchema.parse(event))
    },
    attachUtility: () => undefined,
    acceptUtility: () => false,
  }
  const client = createUtilityProcessClient()
  client.start({
    databaseFile: ':memory:',
    migrationsFolder: '/private/fixture/migrations',
    diagnostics,
  })
  return { client, events, child: harness.children.at(-1)! }
}

describe('Main request diagnostic names', () => {
  it('pairs a named successful request using the existing transport ID', async () => {
    const { client, child, events } = start()
    try {
      const result = client.request(
        { type: 'runtime.shutdown.request' },
        'runtime.shutdown.response',
      )
      const requestId = child.posted[0]!.requestId
      child.emit('message', {
        type: 'runtime.shutdown.response',
        requestId,
        result: { ok: true, value: { flushed: true } },
      })
      await expect(result).resolves.toMatchObject({ kind: 'response' })
      const requestEvents = events.filter((event) => event.operationId === requestId)
      expect(requestEvents.map((event) => event.phase)).toEqual(['started', 'completed'])
      expect(
        requestEvents.every(
          (event) => event.requestType === 'runtime.shutdown.request' && event.scope === 'request',
        ),
      ).toBe(true)
    } finally {
      client.dispose()
    }
  })

  it('identifies the exact timed-out operation without copying its payload', async () => {
    vi.useFakeTimers()
    const { client, child, events } = start()
    try {
      const sessionId = randomUUID(),
        runId = randomUUID()
      const pending = client.request(
        { type: 'conversation.stop.request', input: { sessionId, runId } },
        'conversation.patch.response',
        20,
      )
      await vi.advanceTimersByTimeAsync(20)
      await expect(pending).resolves.toMatchObject({
        kind: 'unknown-delivery',
        error: { code: 'TIMEOUT' },
      })
      expect(events.at(-1)).toMatchObject({
        requestType: 'conversation.stop.request',
        phase: 'unknown_delivery',
        code: 'TIMEOUT',
        sessionId,
        runId,
        operationId: child.posted[0]!.requestId,
        durationMs: 20,
      })
      expect(events.at(-1)).not.toHaveProperty('input')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      client.dispose()
    }
  })

  it('rejects private unrecognized fields on conversation.patch.event at the Utility->Main trust seam', () => {
    const { client, child } = start()
    try {
      const received: unknown[] = []
      client.subscribeConversation((patch) => received.push(patch))
      const sessionId = randomUUID()
      const now = new Date().toISOString()
      const validPatch = {
        version: 'conversation-patch-v1' as const,
        sessionId,
        observation: { incarnation: randomUUID(), sequence: 1 },
        session: {
          id: sessionId,
          title: 'Session',
          titleSource: 'local' as const,
          status: 'idle' as const,
          activity: { state: 'idle' as const },
          hasUnread: false,
          updatedAt: now,
        },
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      }

      // Unrecognized private `witness` field must be dropped at the Utility->Main seam.
      child.emit('message', {
        type: 'conversation.patch.event',
        progress: false,
        patch: { ...validPatch, witness: { prefix: 'private-native-history' } },
      })
      expect(received).toHaveLength(0)

      // Valid patch passes cleanly through the same O(1) discriminator path.
      child.emit('message', {
        type: 'conversation.patch.event',
        progress: false,
        patch: validPatch,
      })
      expect(received).toHaveLength(1)
    } finally {
      client.dispose()
    }
  })

  it('rejects unknown top-level fields on strict Utility responses while preserving debug-off skip and failure warnings', async () => {
    vi.useFakeTimers()
    const { client, child, events } = start({ debugEnabled: false })
    try {
      // Successful debug-level `ipc` request emits ZERO diagnostics when debug is disabled.
      const okReq = client.request(
        { type: 'runtime.health.request' },
        'runtime.health.response',
        50,
      )
      const okId = child.posted.at(-1)!.requestId
      const healthValue = {
        status: 'ready' as const,
        database: 'ready' as const,
        pid: 123,
        checkedAt: new Date().toISOString(),
      }
      // Extra unrecognized field on strict response envelope must be rejected (ignored).
      child.emit('message', {
        type: 'runtime.health.response',
        requestId: okId,
        health: healthValue,
        leakedSecret: true,
      })
      // Valid response resolves cleanly.
      child.emit('message', {
        type: 'runtime.health.response',
        requestId: okId,
        health: healthValue,
      })
      await expect(okReq).resolves.toMatchObject({ kind: 'response' })
      expect(events.filter((e) => e.operationId === okId)).toHaveLength(0)

      // Timed-out debug-level `ipc` request STILL records a warn diagnostic with full correlation.
      const sessionId = randomUUID()
      const timedOutReq = client.request(
        { type: 'conversation.get.request', input: { scope: 'messages', sessionId } },
        'conversation.page.response',
        30,
      )
      const timedOutId = child.posted.at(-1)!.requestId
      await vi.advanceTimersByTimeAsync(30)
      await expect(timedOutReq).resolves.toMatchObject({
        kind: 'unknown-delivery',
        error: { code: 'TIMEOUT' },
      })
      expect(events.filter((e) => e.operationId === timedOutId)).toEqual([
        expect.objectContaining({
          operation: 'ipc',
          operationId: timedOutId,
          requestType: 'conversation.get.request',
          phase: 'unknown_delivery',
          level: 'warn',
          code: 'TIMEOUT',
          sessionId,
          durationMs: 30,
        }),
      ])
    } finally {
      client.dispose()
    }
  })
})
