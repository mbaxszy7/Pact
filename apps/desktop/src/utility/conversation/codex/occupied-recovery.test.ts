import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'
import { PactDatabase, projectSessionIssues } from '@pact/persistence'
import { agentRuns, nativeAgentContexts, sessions } from '@pact/persistence/schema'

import type { CodexAppServerConnection } from '../codex-app-server-connection'

import { createCommitOccupiedForkRebind } from '../coordinators/occupied-context-recovery'
import { unsubscribeAndConfirmCodexThreadUnload } from './thread-open'
import { CodexWriterReleaseTracker } from './writer-release-tracker'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface FakeCodexConnection {
  isOpen: boolean
  isPhysicallyReleased: boolean
  listeners: Set<(msg: object) => boolean>
  subscribeBackground: (listener: (msg: object) => boolean) => () => void
  request: ReturnType<typeof vi.fn>
  emit: (msg: object) => void
}

function createFakeCodexConnection(
  requestImpl: (method: string, params: Record<string, unknown>) => Promise<object>,
): FakeCodexConnection {
  const listeners = new Set<(msg: object) => boolean>()
  const conn: FakeCodexConnection = {
    isOpen: true,
    isPhysicallyReleased: false,
    listeners,
    subscribeBackground: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    request: vi.fn<(method: string, params: Record<string, unknown>) => Promise<object>>(
      async (method, params) => requestImpl(method, params),
    ),
    emit: (msg: object) => {
      for (const listener of listeners) {
        if (listener(msg)) listeners.delete(listener)
      }
    },
  }
  return conn
}

function asCodexConnection(conn: FakeCodexConnection): CodexAppServerConnection {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal CodexAppServerConnection test double.
  return conn as unknown as CodexAppServerConnection
}

describe('Codex occupied-writer lock self-healing (Module B)', () => {
  it('CodexWriterReleaseTracker waits on pre-scanned releases, honors recent-release TTL, and reports boolean physical outcomes', async () => {
    const tracker = new CodexWriterReleaseTracker({
      releaseIdleHolder: async () => false,
    })

    // 1. Pre-scan snapshot captures an in-flight release that resolves true
    let finishClose!: (released: boolean) => void
    tracker.trackRelease(
      'thread-1',
      new Promise<boolean>((resolveClose) => {
        finishClose = resolveClose
      }),
    )

    const waitPromise = tracker.waitForRelease('thread-1', 'exec-b', new AbortController().signal)
    finishClose(true)
    expect(await waitPromise).toBe(true)

    // 2. A close tracked & completing DURING the idle-holder scan (after waitForRelease started)
    // is still captured via recentlyReleasedAt even though its in-flight entry already cleared.
    const duringScanTracker = new CodexWriterReleaseTracker({
      releaseIdleHolder: async (threadId) => {
        duringScanTracker.trackRelease(threadId, Promise.resolve(true))
        await new Promise((r) => setTimeout(r, 5))
        return false
      },
    })
    expect(
      await duringScanTracker.waitForRelease('thread-1b', 'exec-c', new AbortController().signal),
    ).toBe(true)
    duringScanTracker.dispose()

    // 3. Uncertain release (resolving false or rejecting) MUST return false and NOT poison recent releases
    tracker.trackRelease('thread-2', Promise.resolve(false))
    expect(await tracker.waitForRelease('thread-2', 'exec-b', new AbortController().signal)).toBe(
      false,
    )
    tracker.trackRelease('thread-3', Promise.reject(new Error('close failed')))
    expect(await tracker.waitForRelease('thread-3', 'exec-b', new AbortController().signal)).toBe(
      false,
    )

    // 4. Cooperative idle holder release returns true
    const idleTracker = new CodexWriterReleaseTracker({
      releaseIdleHolder: async (threadId, excludeExecutorId) =>
        threadId === 'thread-4' && excludeExecutorId === 'exec-new',
    })
    expect(
      await idleTracker.waitForRelease('thread-4', 'exec-new', new AbortController().signal),
    ).toBe(true)

    tracker.dispose()
    idleTracker.dispose()
  })

  it('unsubscribeAndConfirmCodexThreadUnload requires positive unload proof via status, thread/closed, or thread/read', async () => {
    // 1. Immediate status === 'notLoaded'
    const fastConn = createFakeCodexConnection(async () => ({
      result: { status: 'notLoaded' },
    }))
    expect(
      await unsubscribeAndConfirmCodexThreadUnload(asCodexConnection(fastConn), 'thread-a', 1_000),
    ).toBe(true)

    // 2. Delayed thread/closed notification arrives after unsubscribe returns status: 'unsubscribing'
    const closedConn = createFakeCodexConnection(async (method) => {
      if (method === 'thread/unsubscribe') {
        setTimeout(() => {
          closedConn.emit({ method: 'thread/closed', params: { threadId: 'thread-b' } })
        }, 25)
        return { result: { status: 'unsubscribing' } }
      }
      return { result: { thread: { status: { type: 'active' } } } }
    })
    expect(
      await unsubscribeAndConfirmCodexThreadUnload(
        asCodexConnection(closedConn),
        'thread-b',
        1_000,
      ),
    ).toBe(true)

    // 3. No thread/closed event and thread/read still reports active -> returns false (never claims released)
    const activeConn = createFakeCodexConnection(async (method) => {
      if (method === 'thread/unsubscribe') return { result: { status: 'unsubscribing' } }
      return { result: { thread: { status: { type: 'active' } } } }
    })
    expect(
      await unsubscribeAndConfirmCodexThreadUnload(asCodexConnection(activeConn), 'thread-c', 550),
    ).toBe(false)
  })

  it('rebinds only a live pending, unsent Codex owner and detaches only after settlement', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder: resolve(
        import.meta.dirname,
        '../../../../../../packages/persistence/drizzle',
      ),
    })
    try {
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Occupied recovery fixture',
        directoryPath: '/tmp/occupied-recovery',
        kind: 'directory',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Occupied fixture', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )

      const repo = db.conversationRepository
      // First accepted completed turn establishes native thread binding at generation 1
      const firstRun = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'First prompt',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
        route: { type: 'agent', agentId: 'codex' },
      })
      db.drizzle
        .update(agentRuns)
        .set({
          status: 'completed',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'settled',
          nativeSessionId: 'thread-orig',
          nativeTurnId: 'turn-1',
        })
        .where(eq(agentRuns.id, firstRun.run.id))
        .run()
      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId,
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          nativeSessionId: 'thread-orig',
          bindingGeneration: 1,
          state: 'active',
          continuationState: 'ready',
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [nativeAgentContexts.sessionId, nativeAgentContexts.roleId],
          set: {
            nativeSessionId: 'thread-orig',
            bindingGeneration: 1,
            state: 'active',
            continuationState: 'ready',
            updatedAt: now,
          },
        })
        .run()

      // RunExecutor marks effects pending before Codex binds the executor and opens the thread.
      const blockedRun = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Second prompt',
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
        route: { type: 'agent', agentId: 'codex' },
      })

      const run = blockedRun.run
      const executorId = randomUUID()
      repo.recordNativeEffects(run.id, 'pending')
      repo.recordExecutor(run.id, executorId)
      const rebind = {
        sessionId,
        agentId: 'codex',
        expectedGeneration: 1,
        expectedNativeSessionId: 'thread-orig',
        newNativeSessionId: 'thread-fork-1',
        executorId,
        activeRunId: run.id,
        continuationState: 'responding',
      } as const
      const reject = (override: Partial<Parameters<typeof repo.rebindOccupiedThreadToFork>[0]>) =>
        expect(repo.rebindOccupiedThreadToFork({ ...rebind, ...override })).toEqual({
          committed: false,
        })
      reject({ executorId: 'stale' })
      reject({ executorId: undefined })
      const original = db.drizzle.select().from(agentRuns).where(eq(agentRuns.id, run.id)).get()!
      expect(original).toMatchObject({
        dispatchPhase: 'not_sent',
        nativeEffectsState: 'pending',
        executorId,
      })
      for (const override of [
        { dispatchPhase: 'possibly_sent' },
        { dispatchPhase: 'accepted' },
        { nativeTurnId: 'turn-2' },
        { nativeOutcome: 'completed' },
        { controlDisposition: 'abandoned' },
        { executorId: null },
        { status: 'failed' },
        { nativeEffectsState: 'not_dispatched' },
        { nativeEffectsState: 'unknown' },
        { bindingGeneration: 2 },
      ] as const) {
        db.drizzle.update(agentRuns).set(override).where(eq(agentRuns.id, run.id)).run()
        reject({})
        db.drizzle.update(agentRuns).set(original).where(eq(agentRuns.id, run.id)).run()
      }

      const core = { conversations: repo, disposed: false, publish: vi.fn<() => void>() }
      const controller = new AbortController()
      let owned = true
      const commit = createCommitOccupiedForkRebind(core, run, controller.signal, () => owned)!
      const input = {
        oldNativeSessionId: 'thread-orig',
        newNativeSessionId: 'thread-fork-1',
        executorId,
      }
      owned = false
      expect(commit(input)).toEqual({ ok: false })
      owned = true
      controller.abort()
      expect(commit(input)).toEqual({ ok: false })
      expect(core.publish).not.toHaveBeenCalled()
      expect(repo.findRun(run.id)?.bindingGeneration).toBe(1)
      const active = createCommitOccupiedForkRebind(
        core,
        run,
        new AbortController().signal,
        () => true,
      )!
      expect(active(input)).toEqual({ ok: true, bindingGeneration: 2 })
      expect(run).toMatchObject({ bindingGeneration: 2, nativeSessionId: 'thread-fork-1' })
      expect(repo.findRun(run.id)).toMatchObject({
        bindingGeneration: 2,
        nativeSessionId: 'thread-fork-1',
      })

      const updatedCtx = db.drizzle
        .select()
        .from(nativeAgentContexts)
        .where(eq(nativeAgentContexts.sessionId, sessionId))
        .get()
      expect(updatedCtx?.nativeSessionId).toBe('thread-fork-1')
      expect(updatedCtx?.bindingGeneration).toBe(2)
      expect(updatedCtx?.occupiedFromGeneration).toBe(1)
      expect(updatedCtx?.forkThroughSequence).toBe(0)

      // Finish run cleanly, then verify detachNativeContextForCarryover rejects pending/unknown runs and commits when idle
      db.drizzle
        .update(agentRuns)
        .set({
          status: 'completed',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, blockedRun.run.id))
        .run()
      db.drizzle
        .update(nativeAgentContexts)
        .set({ continuationState: 'recovery_required' })
        .where(eq(nativeAgentContexts.sessionId, sessionId))
        .run()

      expect(
        repo.detachNativeContextForCarryover({
          sessionId,
          agentId: 'codex',
          expectedGeneration: 2,
          expectedNativeSessionId: 'thread-fork-1',
        }),
      ).toEqual({ committed: false })

      db.drizzle
        .update(agentRuns)
        .set({ nativeEffectsState: 'settled' })
        .where(eq(agentRuns.id, blockedRun.run.id))
        .run()

      // Terminal ephemeral_cold unknown run on role_id='lead' and prior gen-1 persistent unknown
      // run must NOT block gen-2 fork/detach, whereas an abandoned live-pending run MUST block it.
      const nowIso = new Date().toISOString()
      const coldUnknownId = randomUUID()
      const priorGenUnknownId = randomUUID()
      const abandonedPendingId = randomUUID()
      for (const extra of [
        {
          id: coldUnknownId,
          rolePersistence: 'ephemeral_cold' as const,
          bindingGeneration: 2,
          nativeEffectsState: 'unknown' as const,
          controlDisposition: 'retained' as const,
        },
        {
          id: priorGenUnknownId,
          rolePersistence: 'persistent' as const,
          bindingGeneration: 1,
          nativeEffectsState: 'unknown' as const,
          controlDisposition: 'retained' as const,
        },
        {
          id: abandonedPendingId,
          rolePersistence: 'persistent' as const,
          bindingGeneration: 2,
          nativeEffectsState: 'pending' as const,
          controlDisposition: 'abandoned' as const,
        },
      ]) {
        db.drizzle
          .insert(agentRuns)
          .values({
            id: extra.id,
            sessionId,
            userMessageId: blockedRun.run.userMessageId,
            agentId: 'codex',
            roleId: 'lead',
            rolePersistence: extra.rolePersistence,
            turnWriteAccess: 'read_only',
            contextMode: 'clean_brief',
            status: 'interrupted',
            attemptCount: 1,
            settingsRevision: 1,
            bindingGeneration: extra.bindingGeneration,
            dispatchPhase: 'ended',
            nativeEffectsState: extra.nativeEffectsState,
            controlDisposition: extra.controlDisposition,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .run()
      }
      expect(
        repo.detachNativeContextForCarryover({
          sessionId,
          agentId: 'codex',
          expectedGeneration: 2,
          expectedNativeSessionId: 'thread-fork-1',
        }),
      ).toEqual({ committed: false })
      db.drizzle
        .update(agentRuns)
        .set({ nativeEffectsState: 'settled' })
        .where(eq(agentRuns.id, abandonedPendingId))
        .run()

      const detached = repo.detachNativeContextForCarryover({
        sessionId,
        agentId: 'codex',
        expectedGeneration: 2,
        expectedNativeSessionId: 'thread-fork-1',
        reason: 'Detached after external archive.',
      })
      expect(detached.committed).toBe(true)
      expect(detached.bindingGeneration).toBe(3)

      const afterDetach = db.drizzle
        .select()
        .from(nativeAgentContexts)
        .where(eq(nativeAgentContexts.sessionId, sessionId))
        .get()
      expect(afterDetach?.nativeSessionId).toBeNull()
      expect(afterDetach?.state).toBe('missing')
      expect(afterDetach?.recoveryReason).toBe('context_carryover_pending')
    } finally {
      db.close()
    }
  })

  it('projects non-blocking notice issues and keeps session needsAttention=false for native_session_occupied and Codex archived rejections', async () => {
    const occupied = projectSessionIssues(
      'sess-1',
      [
        {
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          nativeSessionId: 'thread-busy',
          bindingGeneration: 2,
          continuationState: 'recovery_required',
          state: 'active',
          recoveryFailureKind: 'native_session_occupied',
          recoveryAction: 'rebuild',
          recoveryReason: 'occupied',
          recoveryFailureMessage: 'Codex session is busy in another client.',
        },
      ],
      [],
    )
    expect(occupied.agents).toHaveLength(1)
    expect(occupied.agents[0]).toMatchObject({
      phase: 'notice',
      titleKey: 'conversation.notice.session_occupied',
    })

    const archived = projectSessionIssues(
      'sess-2',
      [
        {
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          nativeSessionId: 'thread-arch',
          bindingGeneration: 1,
          continuationState: 'recovery_required',
          state: 'active',
          recoveryFailureKind: 'context_resume_failed',
          recoveryAction: 'rebuild',
          recoveryReason: 'archived',
          recoveryFailureMessage: 'Codex thread/resume rejected: thread thread-arch is archived.',
        },
      ],
      [],
    )
    expect(archived.agents).toHaveLength(1)
    expect(archived.agents[0]).toMatchObject({
      phase: 'notice',
      titleKey: 'conversation.notice.session_archived',
    })

    // Verify durable session needsAttention stays false in SQLite when recording an occupied failure
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder: resolve(
        import.meta.dirname,
        '../../../../../../packages/persistence/drizzle',
      ),
    })
    try {
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Attention check',
        directoryPath: '/tmp/attention-check',
        kind: 'directory',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Attention session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      const repo = db.conversationRepository
      const run = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Check occupied attention',
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
        route: { type: 'agent', agentId: 'codex' },
      })
      repo.recordDispatch(run.run.id, 'rejected')
      repo.recordNativeEffects(run.run.id, 'not_dispatched')
      repo.failRun(
        run.run.id,
        'native_session_occupied',
        'Codex session is busy in another client.',
      )
      const sessionRow = db.drizzle
        .select({ needsAttention: sessions.needsAttention })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
      expect(sessionRow?.needsAttention).toBe(false)
    } finally {
      db.close()
    }
  })

  it('CodexWriterReleaseTracker enforces unified deadline abort on releaseIdleHolder and dedups shared close promises per threadId', async () => {
    // 1. Shared close promise tracked against TWO distinct threadIds notifies BOTH threads
    let settleSharedClose!: (released: boolean) => void
    const sharedClose = new Promise<boolean>((resolveClose) => {
      settleSharedClose = resolveClose
    })
    const multiTracker = new CodexWriterReleaseTracker({
      releaseIdleHolder: async () => false,
    })
    multiTracker.trackRelease('thread-x', sharedClose)
    multiTracker.trackRelease('thread-y', sharedClose)
    const waitX = multiTracker.waitForRelease('thread-x', 'exec-1', new AbortController().signal)
    const waitY = multiTracker.waitForRelease('thread-y', 'exec-2', new AbortController().signal)
    settleSharedClose(true)
    expect(await Promise.all([waitX, waitY])).toEqual([true, true])
    multiTracker.dispose()

    // 2. Unified 5s deadline always aborts a hanging releaseIdleHolder signal
    vi.useFakeTimers()
    let observedSignalAborted = false
    const slowTracker = new CodexWriterReleaseTracker({
      releaseIdleHolder: (_threadId, _exclude, signal) =>
        new Promise<boolean>((resolveIdle) => {
          signal.addEventListener(
            'abort',
            () => {
              observedSignalAborted = true
              resolveIdle(false)
            },
            { once: true },
          )
        }),
    })
    const waitOutcome = slowTracker.waitForRelease(
      'thread-hang',
      'exec-hang',
      new AbortController().signal,
    )
    await vi.advanceTimersByTimeAsync(5_100)
    expect(await waitOutcome).toBe(false)
    expect(observedSignalAborted).toBe(true)
    slowTracker.dispose()
  })
})
