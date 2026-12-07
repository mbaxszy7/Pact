import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type ProviderUsageSnapshot,
  type SessionNotificationEvent,
  utilityRequestSchema,
  defaultBuiltInSessionAdvisorRole,
} from '@pact/contracts'

const harness = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  class FakeUtilityProcess {
    readonly handlers = new Map<string, Listener[]>()
    readonly posted: unknown[] = []
    exitOnKill = true
    on(event: string, listener: Listener): this {
      const listeners = this.handlers.get(event) ?? []
      listeners.push(listener)
      this.handlers.set(event, listeners)
      return this
    }
    postMessage(message: unknown): void {
      this.posted.push(message)
    }
    removeListener(event: string, listener: Listener): this {
      const listeners = this.handlers.get(event)
      if (!listeners) return this
      this.handlers.set(
        event,
        listeners.filter((item) => item !== listener),
      )
      return this
    }
    off(event: string, listener: Listener): this {
      return this.removeListener(event, listener)
    }
    once(event: string, listener: Listener): this {
      const wrap: Listener = (...args) => {
        this.removeListener(event, wrap)
        listener(...args)
      }
      return this.on(event, wrap)
    }
    kill(): boolean {
      if (this.exitOnKill) this.emit('exit', 0)
      return true
    }
    emit(event: string, ...args: unknown[]): void {
      const listeners = this.handlers.get(event)
      if (!listeners) return
      for (const listener of Array.from(listeners)) listener(...args)
    }
  }
  return { FakeUtilityProcess, children: [] as FakeUtilityProcess[], failNextFork: false }
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  utilityProcess: {
    fork: () => {
      if (harness.failNextFork) {
        harness.failNextFork = false
        throw new Error('EAGAIN transient fork failure')
      }
      const child = new harness.FakeUtilityProcess()
      harness.children.push(child)
      return child
    },
  },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn<() => Promise<boolean>>().mockResolvedValue(false),
    encryptStringAsync: vi.fn<() => Promise<Buffer>>(),
    decryptStringAsync: vi.fn<() => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
  },
}))

import { AppUpdates } from '../../utility/app-updates/app-updates.js'
import { dispatchUtilityRpcRequest } from '../../utility/rpc-dispatcher.js'
import { createLocaleController } from '../modules/locale/controller.js'
import { createUtilityProcessClient } from './client.js'
import { TrackedTerminalMirror } from './tracked-terminal-mirror.js'

afterEach(() => {
  harness.children.length = 0
  harness.failNextFork = false
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ElectronUtilityProcessClient Module 1 & 2 transport', () => {
  it('forwards session.notification.event to subscribers and clears listeners on dispose', () => {
    const client = createUtilityProcessClient()
    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const child = harness.children.at(-1)!
    child.emit('message', { type: 'runtime.ready.event' })

    const events: SessionNotificationEvent[] = []
    const unsub = client.subscribeSessionNotifications?.((event) => events.push(event))
    const evt: SessionNotificationEvent = {
      kind: 'raise',
      id: 'evt-1',
      sessionId: randomUUID(),
      sessionTitle: 'Session',
      agentId: 'codex',
      category: 'completed',
      priority: 1,
      createdAt: new Date().toISOString(),
    }
    child.emit('message', { type: 'session.notification.event', event: evt })
    expect(events).toEqual([evt])

    unsub?.()
    child.emit('message', { type: 'session.notification.event', event: { ...evt, id: 'evt-2' } })
    expect(events).toHaveLength(1)

    client.subscribeSessionNotifications?.((event) => events.push(event))
    client.dispose()
    child.emit('message', { type: 'session.notification.event', event: { ...evt, id: 'evt-3' } })
    expect(events).toHaveLength(1)
  })

  it('sends schema-valid provider usage get/refresh/cancel/release-owner requests and correlates responses', async () => {
    const client = createUtilityProcessClient()
    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const child = harness.children.at(-1)!
    child.emit('message', { type: 'runtime.ready.event' })

    const ownerId = randomUUID()
    const requestId = randomUUID()
    const snapshot: ProviderUsageSnapshot = {
      provider: 'codex',
      revision: 1,
      status: 'ready',
      fiveHour: { usedPercent: 25, resetsAt: new Date().toISOString() },
      sevenDay: null,
      checkedAt: new Date().toISOString(),
      cooldownUntil: null,
      identityConfirmed: true,
    }

    const getPromise = client.getProviderUsage({ provider: 'codex' })
    const getPosted = utilityRequestSchema.parse(child.posted.at(-1))
    expect(getPosted.type).toBe('provider-usage.get.request')
    child.emit('message', {
      type: 'provider-usage.snapshot.response',
      requestId: getPosted.requestId,
      result: { ok: true, value: snapshot },
    })
    await expect(getPromise).resolves.toEqual({ ok: true, value: snapshot })

    const refreshPromise = client.refreshProviderUsage({
      ownerId,
      provider: 'codex',
      requestId,
    })
    const refreshPosted = utilityRequestSchema.parse(child.posted.at(-1))
    expect(refreshPosted.type).toBe('provider-usage.refresh.request')
    child.emit('message', {
      type: 'provider-usage.snapshot.response',
      requestId: refreshPosted.requestId,
      result: { ok: true, value: snapshot },
    })
    await expect(refreshPromise).resolves.toEqual({ ok: true, value: snapshot })

    const cancelPromise = client.cancelProviderUsage({
      ownerId,
      provider: 'codex',
      requestId,
    })
    const cancelPosted = utilityRequestSchema.parse(child.posted.at(-1))
    expect(cancelPosted.type).toBe('provider-usage.cancel.request')
    child.emit('message', {
      type: 'provider-usage.cancel.response',
      requestId: cancelPosted.requestId,
      result: { ok: true, value: { cancelled: true, settled: true } },
    })
    await expect(cancelPromise).resolves.toEqual({
      ok: true,
      value: { cancelled: true, settled: true },
    })

    const releasePromise = client.releaseProviderUsageOwner(ownerId)
    const releasePosted = utilityRequestSchema.parse(child.posted.at(-1))
    expect(releasePosted.type).toBe('provider-usage.release-owner.request')
    child.emit('message', {
      type: 'provider-usage.release-owner.response',
      requestId: releasePosted.requestId,
      result: { ok: true, value: { ready: true } },
    })
    await expect(releasePromise).resolves.toEqual({ ok: true, value: { ready: true } })

    client.dispose()
  })

  it('recovers session organization after dispose once old child exits and counts error terminals with active children', async () => {
    const mirror = new TrackedTerminalMirror()
    const baseTerminal = {
      id: randomUUID(),
      projectId: randomUUID(),
      index: 1,
      title: 'zsh',
      shell: '/bin/zsh',
      cwd: '/tmp/repo',
      childCount: 1,
      cols: 80,
      rows: 24,
      seq: 1,
      inputEpoch: 1,
      inputModes: { bracketedPaste: false, applicationCursor: false },
      errorMessage: 'buffer worker lost',
    } as const
    mirror.applyStateEvent({
      kind: 'upsert',
      terminal: { ...baseTerminal, state: 'error', hasActiveChild: true },
    })
    expect(mirror.trackedOpenTerminalCount()).toBe(1)
    mirror.applyStateEvent({
      kind: 'upsert',
      terminal: { ...baseTerminal, state: 'exited', hasActiveChild: false, childCount: 0 },
    })
    expect(mirror.trackedOpenTerminalCount()).toBe(0)
    mirror.applyStateEvent({
      kind: 'removed',
      projectId: baseTerminal.projectId,
      terminalId: baseTerminal.id,
      reason: 'closed',
    })
    expect(mirror.get(baseTerminal.id)).toBeUndefined()

    const client = createUtilityProcessClient()
    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const firstChild = harness.children.at(-1)!
    firstChild.emit('message', { type: 'runtime.ready.event' })

    const createPromise = client.createSession({
      projectId: randomUUID(),
      sessionId: randomUUID(),
      settings: {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('claude')],
      },
    })
    client.dispose()
    const createResult = await createPromise
    expect(createResult).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })

    const recoveryPromise = client.recoverSessionOrganization()
    const replacement = harness.children.at(-1)!
    expect(replacement).not.toBe(firstChild)
    replacement.emit('message', { type: 'runtime.ready.event' })
    await expect(recoveryPromise).resolves.toEqual({ ok: true, value: { ready: true } })
    client.dispose()
  })

  it('evaluates update notice eligibility lazily inside try/catch and short-circuits stale versions', () => {
    let claimed = false
    const nowIso = new Date().toISOString()
    const repo = {
      read: () => ({
        autoCheck: true,
        revision: 1,
        latest: {
          version: '2.0.0',
          publishedAt: nowIso,
          url: 'https://github.com/mbaxszy7/Pact/releases/tag/v2.0.0',
        },
        checkedAt: nowIso,
        retryAt: null,
        noticePending: !claimed,
      }),
      update: () => true,
      claimNotice: () => {
        if (claimed) return false
        claimed = true
        return true
      },
      deferUntil: () => undefined,
      saveRelease: () => undefined,
    }
    const updates = new AppUpdates(repo)
    const canPresent = vi.fn<() => boolean>(() => true)

    // Stale version short-circuits without calling canPresent.
    expect(updates.claimNotice('1.0.0', canPresent)).toEqual({
      ok: true,
      value: { claimed: false },
    })
    expect(canPresent).not.toHaveBeenCalled()

    // Throwing eligibility check returns INTERNAL instead of escaping.
    expect(
      updates.claimNotice('2.0.0', () => {
        throw new Error('SQLITE_BUSY')
      }),
    ).toEqual({
      ok: false,
      error: { code: 'INTERNAL', message: 'Update settings are unavailable. Try again.' },
    })

    // Matching version claims once when eligible.
    expect(updates.claimNotice('2.0.0', () => false)).toEqual({
      ok: true,
      value: { claimed: false },
    })
    expect(updates.claimNotice('2.0.0', canPresent)).toEqual({ ok: true, value: { claimed: true } })
    expect(updates.claimNotice('2.0.0', canPresent)).toEqual({
      ok: true,
      value: { claimed: false },
    })
  })

  it('prevents an unsettled shutdown callback from killing a replacement child started in onExit', async () => {
    const client = createUtilityProcessClient()
    const baseOptions = {
      databaseFile: ':memory:',
      migrationsFolder: '/tmp/migrations',
      onExit: () => {
        client.start(baseOptions)
      },
    }
    client.start(baseOptions)
    const childA = harness.children.at(-1)!
    childA.emit('message', { type: 'runtime.ready.event' })

    const shutdownPromise = client.shutdown()
    // Child A exits before sending shutdown ACK; onExit synchronously attempts client.start().
    childA.emit('exit', 1)
    // Fork is blocked while A's shutdown callback is still unsettled.
    expect(harness.children).toHaveLength(1)

    await expect(shutdownPromise).resolves.toMatchObject({ ok: false })

    // After shutdown settles and A has exited, explicit start spawns B cleanly and serves health.
    client.start(baseOptions)
    expect(harness.children).toHaveLength(2)
    const childB = harness.children.at(-1)!
    childB.emit('message', { type: 'runtime.ready.event' })

    const healthPromise = client.getHealth()
    const healthReq = utilityRequestSchema.parse(childB.posted.at(-1))
    expect(healthReq.type).toBe('runtime.health.request')
    childB.emit('message', {
      type: 'runtime.health.response',
      requestId: healthReq.requestId,
      health: {
        status: 'ready',
        database: 'ready',
        pid: 4242,
        checkedAt: new Date().toISOString(),
      },
    })
    await expect(healthPromise).resolves.toMatchObject({ ok: true, value: { status: 'ready' } })
    client.dispose()
  })

  it('keeps physical settlement pending for flush-phase directory workers started after settlement() was called', async () => {
    vi.useFakeTimers()
    const client = createUtilityProcessClient()
    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const utilityChild = harness.children.at(-1)!
    utilityChild.emit('message', { type: 'runtime.ready.event' })

    const shutdownPromise = client.shutdown()
    let settled = false
    const settlementPromise = client.settlement().then(() => {
      settled = true
      return undefined
    })

    // During flush, Utility emits a directory operation that spawns a worker whose exit is delayed.
    utilityChild.emit('message', {
      type: 'workspace.directory.request',
      requestId: randomUUID(),
      input: {
        operation: 'preview',
        rootPath: '/tmp/repo',
        rootDevice: '1',
        rootInode: '2',
        directories: [],
        name: 'file.txt',
        deadlineAt: Date.now() + 10_000,
      },
    })
    expect(harness.children).toHaveLength(2)
    const dirWorker = harness.children.at(-1)!
    dirWorker.exitOnKill = false

    // Utility exits before flush completes; shutdown times out as UNCERTAIN at 5s while dirWorker stays alive.
    utilityChild.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(shutdownPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN' },
    })
    expect(settled).toBe(false)

    // Physical settlement completes only once the directory worker physically exits.
    dirWorker.emit('exit', 0)
    await settlementPromise
    expect(settled).toBe(true)
    client.dispose()
  })

  it('does not resurrect a closed terminal in the Main mirror on a duplicate create receipt', async () => {
    const client = createUtilityProcessClient()
    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const child = harness.children.at(-1)!
    child.emit('message', { type: 'runtime.ready.event' })

    const terminalId = randomUUID()
    const projectId = randomUUID()
    const requestId = randomUUID()
    const summary = {
      id: terminalId,
      projectId,
      index: 1,
      title: 'Terminal 1',
      shell: 'zsh',
      cwd: '/tmp/repo',
      state: 'running' as const,
      hasActiveChild: false,
      childCount: 0,
      foregroundCommand: null,
      exitCode: null,
      exitSignal: null,
      cols: 80,
      rows: 24,
      seq: 1,
      inputEpoch: 1,
      inputModes: { bracketedPaste: false, applicationCursor: false },
    }

    const firstCreate = client.createTerminal({ projectId, requestId })
    const firstReq = utilityRequestSchema.parse(child.posted.at(-1))
    child.emit('message', {
      type: 'terminal.state.event',
      event: { kind: 'upsert', terminal: summary },
    })
    child.emit('message', {
      type: 'terminal.create.response',
      requestId: firstReq.requestId,
      result: { ok: true, value: summary },
    })
    await expect(firstCreate).resolves.toEqual({ ok: true, value: summary })
    expect(client.getTrackedTerminal?.(terminalId)).toEqual(summary)
    expect(client.trackedOpenTerminalCount?.()).toBe(1)

    child.emit('message', {
      type: 'terminal.state.event',
      event: { kind: 'removed', projectId, terminalId, reason: 'closed' },
    })
    expect(client.getTrackedTerminal?.(terminalId)).toBeUndefined()
    expect(client.trackedOpenTerminalCount?.()).toBe(0)

    // Duplicate business create within the 30s dedupe window returns the cached original summary.
    const dupCreate = client.createTerminal({ projectId, requestId })
    const dupReq = utilityRequestSchema.parse(child.posted.at(-1))
    child.emit('message', {
      type: 'terminal.create.response',
      requestId: dupReq.requestId,
      result: { ok: true, value: summary },
    })
    await expect(dupCreate).resolves.toEqual({ ok: true, value: summary })
    expect(client.getTrackedTerminal?.(terminalId)).toBeUndefined()
    expect(client.trackedOpenTerminalCount?.()).toBe(0)
    client.dispose()
  })

  it('preserves pending organization recovery authorization when restart throws transiently (P2-2)', async () => {
    const client = createUtilityProcessClient()
    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const firstChild = harness.children.at(-1)!
    firstChild.emit('message', { type: 'runtime.ready.event' })

    const createPromise = client.createSession({
      projectId: randomUUID(),
      sessionId: randomUUID(),
      settings: {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('claude')],
      },
    })
    client.dispose()
    await expect(createPromise).resolves.toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })

    // First recovery attempt hits transient fork failure -> must NOT consume pending recovery.
    harness.failNextFork = true
    await expect(client.recoverSessionOrganization()).resolves.toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })

    // Second recovery attempt succeeds because pending recovery authorization was preserved.
    const retryPromise = client.recoverSessionOrganization()
    const replacement = harness.children.at(-1)!
    expect(replacement).not.toBe(firstChild)
    replacement.emit('message', { type: 'runtime.ready.event' })
    await expect(retryPromise).resolves.toEqual({ ok: true, value: { ready: true } })
    client.dispose()
  })

  it('returns immediate INTERNAL fallback when RPC response fails schema validation or throws (P1-4)', async () => {
    const posted: unknown[] = []
    const responseErrors: string[] = []
    const tasks: Promise<void>[] = []

    const listProjectWorktrees = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true,
      value: { invalidSchemaShape: true },
    }))
    const inspectDelivery = vi.fn<() => Promise<unknown>>(async () => {
      throw new Error('Unexpected delivery boom')
    })
    const nativeMetadataChanged = vi.fn<() => void>()

    const ctx: any = {
      sessionWorktrees: { listProjectWorktrees },
      worktreeDelivery: { inspectDelivery },
      conversation: { nativeMetadataChanged },
      postResponse: (response: unknown) => {
        posted.push(response)
      },
      runRequest: (work: () => Promise<void>) => {
        tasks.push(work())
      },
      onResponseError: (type: string) => {
        responseErrors.push(type)
      },
    }

    const req1Id = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'project-worktrees.list.request',
        requestId: req1Id,
        input: { projectId: randomUUID() },
      },
      ctx,
    )
    const req2Id = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'worktree-delivery.inspect.request',
        requestId: req2Id,
        input: { sessionId: randomUUID() },
      },
      ctx,
    )

    await Promise.all(tasks)
    expect(responseErrors).toEqual([
      'project-worktrees.list.response',
      'worktree-delivery.inspect.response',
    ])
    expect(posted).toEqual([
      {
        type: 'project-worktrees.list.response',
        requestId: req1Id,
        result: {
          ok: false,
          error: {
            code: 'INTERNAL',
            message: 'The local runtime could not complete this request.',
          },
        },
      },
      {
        type: 'worktree-delivery.inspect.response',
        requestId: req2Id,
        result: {
          ok: false,
          error: {
            code: 'INTERNAL',
            message: 'The local runtime could not complete this request.',
          },
        },
      },
    ])
  })

  it('fires subscribeUtilityRecovered once after slow replacement recovery past 10s timeout and ignores duplicate ready frames', async () => {
    vi.useFakeTimers()
    const client = createUtilityProcessClient()
    const recoveredSpy = vi.fn<() => void>()
    client.subscribeUtilityRecovered?.(recoveredSpy)

    const locale = createLocaleController(client, {
      isPackaged: false,
      getPreferredSystemLanguages: () => ['en-US'],
    })

    client.start({ databaseFile: ':memory:', migrationsFolder: '/tmp/migrations' })
    const firstChild = harness.children.at(-1)!
    firstChild.emit('message', { type: 'runtime.ready.event' })
    // Initial start must NOT fire subscribeUtilityRecovered.
    expect(recoveredSpy).not.toHaveBeenCalled()

    // Confirm initial zh-Hans locale via read-only refresh.
    const initialRefresh = locale.refresh()
    const initialReq = utilityRequestSchema.parse(firstChild.posted.at(-1))
    expect(initialReq.type).toBe('locale.get.request')
    firstChild.emit('message', {
      type: 'locale.response',
      requestId: initialReq.requestId,
      result: { ok: true, value: { preference: 'zh-Hans', revision: 1 } },
    })
    await expect(initialRefresh).resolves.toMatchObject({
      ok: true,
      value: { effective: { locale: 'zh-Hans' }, reconciliationRequired: false },
    })

    // Trigger an uncertain session mutation so recoverSessionOrganization() is authorized, then crash Utility.
    const createPromise = client.createSession({
      projectId: randomUUID(),
      sessionId: randomUUID(),
      settings: {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('claude')],
      },
    })
    firstChild.emit('exit', 1)
    await expect(createPromise).resolves.toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })
    expect(locale.getSnapshot().reconciliationRequired).toBe(true)
    expect(locale.getEffectiveLocale()).toBe('zh-Hans')

    // Start recovery via restartWithSavedOptions(); let waitUntilReady() hit its 10s startup timeout.
    const recoveryPromise = client.recoverSessionOrganization()
    const replacement = harness.children.at(-1)!
    expect(replacement).not.toBe(firstChild)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(recoveryPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'TIMEOUT' },
    })
    expect(recoveredSpy).not.toHaveBeenCalled()
    expect(locale.getSnapshot().reconciliationRequired).toBe(true)

    // Late runtime.ready.event arrives after timeout -> fires subscribeUtilityRecovered ONCE and triggers ONE locale.get.request.
    replacement.emit('message', { type: 'runtime.ready.event' })
    expect(recoveredSpy).toHaveBeenCalledTimes(1)
    const localeGetRequests = () =>
      replacement.posted
        .map((packet) => utilityRequestSchema.safeParse(packet))
        .filter((parsed) => parsed.success && parsed.data.type === 'locale.get.request')
    expect(localeGetRequests()).toHaveLength(1)

    const recoveryReadReq = utilityRequestSchema.parse(replacement.posted.at(-1))
    replacement.emit('message', {
      type: 'locale.response',
      requestId: recoveryReadReq.requestId,
      result: { ok: true, value: { preference: 'zh-Hans', revision: 1 } },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(locale.getSnapshot().reconciliationRequired).toBe(false)

    // Duplicate runtime.ready.event on the same child must trigger ZERO extra callbacks and ZERO extra DB queries.
    replacement.emit('message', { type: 'runtime.ready.event' })
    expect(recoveredSpy).toHaveBeenCalledTimes(1)
    expect(localeGetRequests()).toHaveLength(1)

    locale.dispose()
    client.dispose()
  })
})
