import { conversationInterestsSchema, type RpcResult } from '@pact/contracts'

import type { RemoteClientTransport } from '../transport/remote-client-transport.js'

type Ready = RpcResult<{ ready: true }>

/** One latest interest set per active workspace. Reconnect only replays into a new epoch. */
export class RemoteInterestPropagator {
  private ids: string[] | undefined
  private revision = 0
  private workspace = 0
  private deadline = 0
  private applied: string | undefined
  private running: Promise<Ready> | undefined
  private readonly current: () =>
    | {
        transport: Pick<RemoteClientTransport, 'call'>
        epoch: string | undefined
        signal: AbortSignal
        waitForBarrier?: (() => Promise<boolean | void>) | undefined
      }
    | undefined

  constructor(current: RemoteInterestPropagator['current']) {
    this.current = current
  }

  setConversationInterests(sessionIds: string[], timeoutMs = 10_000): Promise<Ready> {
    const parsed = conversationInterestsSchema.safeParse({ sessionIds })
    if (!parsed.success)
      return Promise.resolve({
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid conversation interests.' },
      })
    this.ids = parsed.data.sessionIds
    return this.resync(timeoutMs)
  }

  clear(): void {
    this.workspace++
    this.running = undefined
    this.revision++
    this.deadline = 0
    this.ids = undefined
    this.applied = undefined
  }

  resync(timeoutMs = 10_000): Promise<Ready> {
    this.revision++
    this.deadline = Math.max(
      this.deadline,
      performance.now() + Math.max(1, Math.min(timeoutMs, 10_000)),
    )
    if (this.running) return this.running
    const workspace = this.workspace
    const changed: Ready = {
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote workspace changed.' },
    }
    let settled = false
    const run = async (): Promise<Ready> => {
      try {
        while (this.ids) {
          const ids = this.ids
          const start = this.current()
          const revision = this.revision
          if (!start)
            return {
              ok: false,
              error: { code: 'RUNTIME_UNAVAILABLE', message: 'No active remote workspace.' },
            }
          if (start.waitForBarrier) {
            // oxlint-disable-next-line no-await-in-loop -- A returning workspace must first release its previous leases.
            const ready = await start.waitForBarrier()
            if (workspace !== this.workspace) return changed
            if (revision !== this.revision) continue
            const current = this.current()
            if (
              ready === false ||
              start.signal.aborted ||
              current?.transport !== start.transport ||
              current.epoch !== start.epoch
            )
              return changed
          }
          const key = ids.toSorted().join(',')
          if (start.epoch && this.applied === start.epoch + ':' + key) break
          const remaining = this.deadline - performance.now()
          if (remaining <= 0)
            return {
              ok: false,
              error: { code: 'TIMEOUT', message: 'Session interest update timed out.' },
            }
          // oxlint-disable-next-line no-await-in-loop -- Coalesce superseded updates behind one in-flight request.
          const response = await start.transport.call(
            'conversation.interests.request',
            { input: { sessionIds: ids } },
            remaining,
            start.signal,
          )
          if (workspace !== this.workspace) return changed
          const end = this.current()
          if (
            response.ok &&
            end?.epoch &&
            end.transport === start.transport &&
            !start.signal.aborted &&
            (!start.epoch || end.epoch === start.epoch)
          ) {
            this.applied = end.epoch + ':' + key
          } else {
            this.applied = undefined
          }
          if (revision !== this.revision) continue
          if (!response.ok) return response
          break
        }
        return { ok: true, value: { ready: true } }
      } finally {
        settled = true
        if (this.workspace === workspace) {
          this.deadline = 0
          this.running = undefined
        }
      }
    }
    // The no-op (already applied) path can finish synchronously before run() returns.
    const pending = run()
    if (!settled) this.running = pending
    return pending
  }
}
