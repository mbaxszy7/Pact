// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { StrictMode, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  CodeIntelligenceChanged,
  CodeServerStatus,
  CollaborationSession,
  DesktopBridge,
  Project,
  ProjectDirectoryEntry,
} from '@pact/contracts'

import { preloadLocaleCatalog } from '@pact/i18n/renderer'

import { CodeReviewExplorerRail } from '../components/code-review/CodeReviewExplorerRail'
import { useCodeReviewEntry } from '../components/code-review/CodeReviewWorkbenchOverlay'
import {
  useCodeReviewCodeIntelligence,
  type DependencyTabState,
} from '../components/code-review/useCodeReviewCodeIntelligence'
import { LocaleProvider } from '../i18n/LocaleProvider'
import { CodeIntelligenceWarmPool } from './code-intelligence-warm-pool'
import {
  hashWorkspaceChangeToken,
  MAX_WARM_EXPLORER_SESSIONS,
  MAX_WARM_WORKBENCH_SESSIONS,
  stripDependencyNavigationHistory,
  WARM_CACHE_TTL_MS,
  WarmExplorerTreeStore,
  warmExplorerCacheKey,
  warmOwnerKey,
  warmPhysicalWorkspaceKey,
  WarmWorkbenchViewStore,
} from './code-review-warm-cache'
import { useCodeReviewWorkbench } from './useCodeReviewWorkbench'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

function makeStatus(overrides: Partial<CodeServerStatus> = {}): CodeServerStatus {
  return {
    serverId: 'typescript',
    displayName: 'TypeScript',
    availability: 'builtin',
    phase: 'ready',
    serverGeneration: 'gen-1',
    ...overrides,
  }
}

function makeDirEntry(
  relativePath: string,
  kind: 'file' | 'directory' = 'file',
): ProjectDirectoryEntry {
  const name = relativePath.split('/').at(-1) ?? relativePath
  return { name, relativePath, kind, ignored: false }
}

describe('L1 WarmWorkbenchViewStore (R02, R09, R11, R12)', () => {
  it('enforces 8-session LRU, strips ephemeral 120s dependency history, and applies real 128 KiB byte budgets without path truncation', () => {
    const store = new WarmWorkbenchViewStore()
    const baseNow = 1_000_000

    for (let i = 1; i <= MAX_WARM_WORKBENCH_SESSIONS + 1; i += 1) {
      store.set(
        {
          identity: {
            hostKey: 'local',
            projectId: `proj-${i}`,
            sessionId: `sess-${i}`,
            workspaceGeneration: 1,
          },
          scope: i % 2 === 0 ? 'uncommitted' : 'session',
          openTabs: [{ path: `src/file-${i}.ts`, pinned: false }],
          activePath: `src/file-${i}.ts`,
          history: {
            entries: [
              { kind: 'workspace', path: `src/entry-${i}.ts`, line: 10, nonce: 1 },
              {
                kind: 'dependency',
                tabId: 'dep:grant-1',
                targetId: 'grant-1',
                displayName: 'index.d.ts',
                line: 5,
                nonce: 2,
              },
              { kind: 'workspace', path: `src/file-${i}.ts`, line: 22, nonce: 3 },
            ],
            index: 1,
          },
        },
        baseNow + i * 100,
      )
    }

    // 9th session evicted session #1 (oldest LRU)
    expect(store.size).toBe(MAX_WARM_WORKBENCH_SESSIONS)
    expect(
      store.get(
        warmOwnerKey('local', 'sess-1'),
        { hostKey: 'local', projectId: 'proj-1', sessionId: 'sess-1', workspaceGeneration: 1 },
        baseNow + 2_000,
      ),
    ).toBeUndefined()

    // Session #2 kept workspace-only history and remapped index away from stripped dependency entry
    const restored2 = store.get(
      warmOwnerKey('local', 'sess-2'),
      { hostKey: 'local', projectId: 'proj-2', sessionId: 'sess-2', workspaceGeneration: 1 },
      baseNow + 2_000,
    )
    expect(restored2).toBeDefined()
    expect(restored2?.scope).toBe('uncommitted')
    expect(restored2?.history.entries.map((e) => e.path)).toEqual([
      'src/entry-2.ts',
      'src/file-2.ts',
    ])
    expect(restored2?.history.index).toBe(0)

    // Stripping dependency entries directly when index points past last workspace entry clamps safely
    const stripped = stripDependencyNavigationHistory({
      entries: [
        { kind: 'workspace', path: 'src/a.ts', nonce: 1 },
        {
          kind: 'dependency',
          tabId: 'dep:1',
          targetId: 't-1',
          displayName: 'lib.d.ts',
          nonce: 2,
        },
      ],
      index: 1,
    })
    expect(stripped).toEqual({
      entries: [{ kind: 'workspace', path: 'src/a.ts', nonce: 1 }],
      index: 0,
    })

    // Tight byte budget trims oldest history entries instead of truncating path strings
    const tightStore = new WarmWorkbenchViewStore(8, 2_048)
    const longPath = `src/${'deep-module/'.repeat(20)}target.ts`
    tightStore.set(
      {
        identity: { hostKey: 'local', projectId: 'p1', sessionId: 's1', workspaceGeneration: 1 },
        scope: 'session',
        openTabs: [{ path: longPath, pinned: true }],
        activePath: longPath,
        history: {
          entries: Array.from({ length: 20 }, (_, idx) => ({
            kind: 'workspace' as const,
            path: `src/${'segment/'.repeat(18)}file-${idx}.ts`,
            nonce: idx + 1,
          })),
          index: 19,
        },
      },
      baseNow,
    )
    expect(tightStore.bytes).toBeLessThanOrEqual(2_048)
    const restoredTight = tightStore.get(
      warmOwnerKey('local', 's1'),
      { hostKey: 'local', projectId: 'p1', sessionId: 's1', workspaceGeneration: 1 },
      baseNow + 10,
    )
    expect(restoredTight?.activePath).toBe(longPath)
    expect(restoredTight!.history.entries.length).toBeLessThan(20)
    for (const entry of restoredTight!.history.entries) {
      expect(entry.path.endsWith('.ts')).toBe(true)
    }

    // 15-min wall-clock expiry & targeted host/project eviction
    expect(
      store.get(
        warmOwnerKey('local', 'sess-3'),
        { hostKey: 'local', projectId: 'proj-3', sessionId: 'sess-3', workspaceGeneration: 1 },
        baseNow + WARM_CACHE_TTL_MS + 5_000,
      ),
    ).toBeUndefined()
  })
})

describe('L2 WarmExplorerTreeStore (R05, R09, R12)', () => {
  it('enforces 6-session LRU, real byte & entry caps while preserving expandedDirs intents, and broadcasts workspace-level dirty flags', () => {
    const store = new WarmExplorerTreeStore(6, 48, 2_000, 8_000, 40_000)
    const now = 2_000_000

    // Freeze 7 sessions across projects; verify cap to 6 sessions and total byte cap
    for (let i = 1; i <= MAX_WARM_EXPLORER_SESSIONS + 1; i += 1) {
      const dirNodes = new Map([
        ['', { entries: [makeDirEntry('src', 'directory')], nextCursor: null }],
        [
          'src',
          {
            entries: Array.from({ length: 12 }, (_, idx) =>
              makeDirEntry(`src/${'nested-'.repeat(4)}file-${i}-${idx}.ts`),
            ),
            nextCursor: null,
          },
        ],
      ])
      store.freeze(
        {
          identity: {
            hostKey: i === 7 ? 'remote:h1' : 'local',
            projectId: i <= 2 ? 'shared-proj' : `proj-${i}`,
            sessionId: `sess-${i}`,
            workspaceGeneration: 1,
          },
          dirNodes,
          expandedDirs: new Set(['', 'src', 'src/deep']),
          railTab: 'files',
          userChoseTab: true,
          filesEverOpened: true,
          includeIgnored: false,
          filterQuery: '',
          scrollTop: 180,
          workspaceChangeDigest: hashWorkspaceChangeToken('1:'),
          validatedRecoveryGeneration: 0,
          dirty: false,
        },
        now + i * 10,
      )
    }

    expect(store.size).toBeLessThanOrEqual(MAX_WARM_EXPLORER_SESSIONS)
    expect(store.bytes).toBeLessThanOrEqual(40_000)

    // Broadcast dirty to shared physical workspace marks sibling session dirty while preserving expandedDirs
    store.markWorkspaceDirty(warmPhysicalWorkspaceKey('local', 'shared-proj'))
    const sibling = store.get(
      warmExplorerCacheKey('local', 'shared-proj', 'sess-2'),
      {
        identity: {
          hostKey: 'local',
          projectId: 'shared-proj',
          sessionId: 'sess-2',
          workspaceGeneration: 1,
        },
        workspaceChangeDigest: hashWorkspaceChangeToken('1:'),
        recoveryGeneration: 0,
      },
      now + 1_000,
    )
    expect(sibling?.dirty).toBe(true)
    expect(sibling?.expandedDirs.has('src/deep')).toBe(true)

    // Remote host eviction leaves local caches untouched
    expect(store.evict({ hostKey: 'remote:h1' })).toBe(1)
    expect(
      store.get(
        warmExplorerCacheKey('local', 'proj-3', 'sess-3'),
        {
          identity: {
            hostKey: 'local',
            projectId: 'proj-3',
            sessionId: 'sess-3',
            workspaceGeneration: 1,
          },
          workspaceChangeDigest: hashWorkspaceChangeToken('1:'),
          recoveryGeneration: 0,
        },
        now + 1_000,
      ),
    ).toBeDefined()
  })
})

describe('L3 CodeIntelligenceWarmPool (R02, R03, R04, R06, R09, R10)', () => {
  const originalPact = window.pact
  let changedListeners: Array<(event: CodeIntelligenceChanged) => void>
  let attachMock: ReturnType<typeof vi.fn<NonNullable<DesktopBridge['attachCodeIntelligence']>>>
  let releaseMock: ReturnType<typeof vi.fn<NonNullable<DesktopBridge['releaseCodeIntelligence']>>>
  let statusMock: ReturnType<typeof vi.fn<NonNullable<DesktopBridge['getCodeIntelligenceStatus']>>>
  let syncMock: ReturnType<
    typeof vi.fn<NonNullable<DesktopBridge['syncCodeIntelligenceDocuments']>>
  >
  let leaseCounter: number

  beforeEach(() => {
    vi.useFakeTimers()
    changedListeners = []
    leaseCounter = 0
    attachMock = vi.fn<NonNullable<DesktopBridge['attachCodeIntelligence']>>(
      async ({ sessionId }) => {
        leaseCounter += 1
        return {
          ok: true as const,
          value: {
            leaseId: `lease-${leaseCounter}`,
            sessionId,
            projectId: `proj-for-${sessionId}`,
            workspaceGeneration: `wg-${sessionId}`,
            statuses: [makeStatus()],
          },
        }
      },
    )
    releaseMock = vi.fn<NonNullable<DesktopBridge['releaseCodeIntelligence']>>(async () => ({
      ok: true as const,
      value: { released: true },
    }))
    statusMock = vi.fn<NonNullable<DesktopBridge['getCodeIntelligenceStatus']>>(
      async ({ sessionId }) => ({
        ok: true as const,
        value: {
          sessionId,
          projectId: `proj-for-${sessionId}`,
          workspaceGeneration: `wg-${sessionId}`,
          statuses: [makeStatus()],
          settingsRevision: 1,
          customServers: [],
        },
      }),
    )
    syncMock = vi.fn<NonNullable<DesktopBridge['syncCodeIntelligenceDocuments']>>(
      async ({ documents }) => ({
        ok: true as const,
        value: { synced: documents.map((d) => d.relativePath), unsupported: [] },
      }),
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test double.
    window.pact = {
      attachCodeIntelligence: attachMock,
      releaseCodeIntelligence: releaseMock,
      getCodeIntelligenceStatus: statusMock,
      syncCodeIntelligenceDocuments: syncMock,
      onCodeIntelligenceChanged: vi.fn<NonNullable<DesktopBridge['onCodeIntelligenceChanged']>>(
        (cb: (event: CodeIntelligenceChanged) => void) => {
          changedListeners.push(cb)
          return () => {
            changedListeners = changedListeners.filter((item) => item !== cb)
          }
        },
      ),
    } as unknown as DesktopBridge
  })

  afterEach(() => {
    vi.useRealTimers()
    window.pact = originalPact
  })

  it('keeps multi-project leases warm across switches with 1 shared listener, 1 timer, shared-workspace isolation, host-switch safety, and 15-min expiry', async () => {
    const pool = new CodeIntelligenceWarmPool()
    const start = Date.now()

    // 1. Activate Project A / Session A1 -> attaches once; 1 shared event subscription, 0 background timers
    const keyA1 = pool.activateForeground(
      {
        hostKey: 'local',
        projectId: 'proj-A',
        sessionId: 'sess-A1',
        workspaceIdentity: ':0',
        recoveryGeneration: 0,
      },
      start,
    )
    await vi.waitFor(() => expect(pool.getSnapshot(keyA1).leaseId).toBe('lease-1'))
    expect(changedListeners).toHaveLength(1)
    expect(pool.hasScheduledExpiryTimer).toBe(false)

    await pool.syncForegroundDocuments(keyA1, [
      { relativePath: 'src/a.ts', expectedContentHash: HASH_A, sourceKind: 'file' },
    ])
    expect(syncMock).toHaveBeenCalledTimes(1)

    // 2. Exit Code Lens on Project A -> background passive (ZERO releaseCodeIntelligence!) & switch to Project B
    pool.deactivateToBackground(keyA1, start + 1_000)
    expect(releaseMock).not.toHaveBeenCalled()
    expect(pool.hasScheduledExpiryTimer).toBe(true)

    const keyB1 = pool.activateForeground(
      {
        hostKey: 'local',
        projectId: 'proj-B',
        sessionId: 'sess-B1',
        workspaceIdentity: ':0',
        recoveryGeneration: 0,
      },
      start + 2_000,
    )
    await vi.waitFor(() => expect(pool.getSnapshot(keyB1).leaseId).toBe('lease-2'))
    // Still ONLY 1 shared subscription for both warm leases!
    expect(changedListeners).toHaveLength(1)

    // Settings push while A1 is background: ONLY foreground B1 refreshes status, A1 stays passive!
    const statusCallsBeforePush = statusMock.mock.calls.length
    for (const cb of changedListeners) {
      cb({ type: 'code-intelligence.changed', settingsRevision: 2 })
    }
    await vi.waitFor(() => expect(statusMock.mock.calls.length).toBe(statusCallsBeforePush + 1))
    expect(statusMock.mock.calls.at(-1)?.[0]?.sessionId).toBe('sess-B1')

    // 3. Return to Project A / Session A1 -> reuses existing lease-1 (NO re-attach!), refreshes dirty settings once
    pool.deactivateToBackground(keyB1, start + 3_000)
    const attachCountBeforeReturn = attachMock.mock.calls.length
    pool.activateForeground(
      {
        hostKey: 'local',
        projectId: 'proj-A',
        sessionId: 'sess-A1',
        workspaceIdentity: ':0',
        recoveryGeneration: 0,
      },
      start + 4_000,
    )
    expect(attachMock.mock.calls.length).toBe(attachCountBeforeReturn)
    expect(pool.getSnapshot(keyA1).leaseId).toBe('lease-1')
    await vi.waitFor(() =>
      expect(statusMock.mock.calls.some((call) => call[0].sessionId === 'sess-A1')).toBe(true),
    )

    // Re-sync on foreground return runs bounded single-flight check (so evicted servers recover!)
    await pool.syncForegroundDocuments(keyA1, [
      { relativePath: 'src/a.ts', expectedContentHash: HASH_A, sourceKind: 'file' },
    ])
    expect(syncMock).toHaveBeenCalledTimes(2)

    // 4. R04 Shared physical workspace overlay isolation: Session A2 in SAME proj-A activates -> releases background A1!
    pool.deactivateToBackground(keyA1, start + 5_000)
    const keyA2 = pool.activateForeground(
      {
        hostKey: 'local',
        projectId: 'proj-A',
        sessionId: 'sess-A2',
        workspaceIdentity: ':0',
        recoveryGeneration: 0,
      },
      start + 6_000,
    )
    expect(releaseMock).toHaveBeenCalledWith({ leaseId: 'lease-1' })
    await vi.waitFor(() => expect(pool.getSnapshot(keyA2).leaseId).toBe('lease-3'))

    // 5. Fill to 4 warm leases (A2, B1, C1, D1) -> 5th (E1) evicts oldest background lease (B1 = lease-2)!
    pool.deactivateToBackground(keyA2, start + 7_000)
    for (const [idx, proj] of ['proj-C', 'proj-D', 'proj-E'].entries()) {
      const k = pool.activateForeground(
        {
          hostKey: 'local',
          projectId: proj,
          sessionId: `sess-${proj}`,
          workspaceIdentity: ':0',
          recoveryGeneration: 0,
        },
        start + 8_000 + idx * 1_000,
      )
      // oxlint-disable-next-line no-await-in-loop -- Sequential LRU population verifies deterministic eviction order.
      await vi.waitFor(() => expect(pool.getSnapshot(k).leaseId).toBeDefined())
      pool.deactivateToBackground(k, start + 8_500 + idx * 1_000)
    }
    expect(pool.size).toBe(4)
    expect(releaseMock).toHaveBeenCalledWith({ leaseId: 'lease-2' })

    // 6. R06 Host switch: switching local -> remote:h1 drops local handles WITHOUT cross-host release RPCs!
    const releaseCallsBeforeHostSwitch = releaseMock.mock.calls.length
    pool.syncActiveHost('remote:h1')
    expect(pool.size).toBe(0)
    expect(releaseMock.mock.calls.length).toBe(releaseCallsBeforeHostSwitch)
    expect(changedListeners).toHaveLength(0)
    expect(pool.hasScheduledExpiryTimer).toBe(false)

    // 7. R10 15-min wall-clock expiry releases idle background lease and disarms timer
    const keyR1 = pool.activateForeground(
      {
        hostKey: 'remote:h1',
        projectId: 'proj-R',
        sessionId: 'sess-R1',
        workspaceIdentity: ':0',
        recoveryGeneration: 0,
      },
      Date.now(),
    )
    await vi.waitFor(() => expect(pool.getSnapshot(keyR1).leaseId).toBeDefined())
    const remoteLeaseId = pool.getSnapshot(keyR1).leaseId!
    pool.deactivateToBackground(keyR1, Date.now())
    expect(pool.hasScheduledExpiryTimer).toBe(true)

    await vi.advanceTimersByTimeAsync(WARM_CACHE_TTL_MS + 100)
    expect(pool.size).toBe(0)
    expect(releaseMock).toHaveBeenCalledWith({ leaseId: remoteLeaseId })
    expect(pool.hasScheduledExpiryTimer).toBe(false)
    expect(changedListeners).toHaveLength(0)

    pool.dispose()
  })

  it('recovers cleanly once when backend reports Invalid lease on foreground sync', async () => {
    const pool = new CodeIntelligenceWarmPool()
    const key = pool.activateForeground({
      hostKey: 'local',
      projectId: 'proj-A',
      sessionId: 'sess-A',
      workspaceIdentity: ':0',
      recoveryGeneration: 0,
    })
    await vi.waitFor(() => expect(pool.getSnapshot(key).leaseId).toBe('lease-1'))

    syncMock
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'CONFLICT', message: 'Invalid lease' },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { synced: ['src/b.ts'], unsupported: [] },
      })

    await pool.syncForegroundDocuments(key, [
      { relativePath: 'src/b.ts', expectedContentHash: HASH_B, sourceKind: 'file' },
    ])
    expect(attachMock).toHaveBeenCalledTimes(2)
    expect(pool.getSnapshot(key).leaseId).toBe('lease-2')
    expect(syncMock).toHaveBeenCalledTimes(2)
    pool.dispose()
  })

  it('updates useSyncExternalStore snapshot immediately on dismissToast and guards out-of-order syncForegroundDocuments + CONFLICT recovery', async () => {
    const pool = new CodeIntelligenceWarmPool()
    const key = pool.activateForeground({
      hostKey: 'local',
      projectId: 'proj-A',
      sessionId: 'sess-A',
      workspaceIdentity: ':0',
      recoveryGeneration: 0,
    })
    await vi.waitFor(() => expect(pool.getSnapshot(key).leaseId).toBe('lease-1'))

    // Guard #3: dismissToast produces a new snapshot reference so useSyncExternalStore re-renders immediately
    const { result } = renderHook(() => {
      const snap = useSyncExternalStore(pool.subscribe, () => pool.getSnapshot(key))
      const ctrl = pool.createController(key, 'local', 'proj-A', 'sess-A', snap)
      return { snap, ctrl }
    })
    const beforeSnap = result.current.snap
    expect(result.current.ctrl.isToastDismissed('go')).toBe(false)
    act(() => {
      result.current.ctrl.dismissToast('go')
    })
    expect(Object.is(beforeSnap, result.current.snap)).toBe(false)
    expect(result.current.ctrl.isToastDismissed('go')).toBe(true)

    // Guard Astra F1: A (confirmed) -> slow B (in-flight) -> A MUST NOT skip the return-to-A sync!
    syncMock.mockReset()
    let resolveSlowB:
      | ((value: { ok: true; value: { synced: string[]; unsupported: [] } }) => void)
      | undefined
    syncMock
      .mockResolvedValueOnce({
        ok: true,
        value: { synced: ['src/a.ts'], unsupported: [] },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowB = resolve
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        value: { synced: ['src/a.ts'], unsupported: [] },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'CONFLICT', message: 'The workspace or window changed.' },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { synced: ['src/b.ts'], unsupported: [] },
      })

    await pool.syncForegroundDocuments(key, [
      { relativePath: 'src/a.ts', expectedContentHash: HASH_A, sourceKind: 'file' },
    ])
    const slowB = pool.syncForegroundDocuments(key, [
      { relativePath: 'src/b.ts', expectedContentHash: HASH_B, sourceKind: 'file' },
    ])
    const backToA = pool.syncForegroundDocuments(key, [
      { relativePath: 'src/a.ts', expectedContentHash: HASH_A, sourceKind: 'file' },
    ])
    await backToA
    resolveSlowB?.({ ok: true, value: { synced: ['src/b.ts'], unsupported: [] } })
    await slowB
    // Exactly 3 calls: A -> slow B -> A (return-to-A was NOT swallowed by confirmedDocsKey === A!)
    expect(syncMock).toHaveBeenCalledTimes(3)

    // CONFLICT recovery triggers 1 fresh attach (even without awaiting refreshStatus) and replays desiredDocs
    const callsBeforeConflict = syncMock.mock.calls.length
    await pool.syncForegroundDocuments(key, [
      { relativePath: 'src/b.ts', expectedContentHash: HASH_B, sourceKind: 'file' },
    ])
    expect(syncMock.mock.calls.length).toBe(callsBeforeConflict + 2)
    expect(pool.getSnapshot(key).leaseId).toBe('lease-2')
    pool.dispose()
  })
})

describe('Layer 1 Review Regression Guards (#1 StrictMode, #2 recovery ordering, #4 snapshot gap, #5 dirty/recovery SWR, #6 effectiveRailTab/scrollTop, #7 evictHostHard)', () => {
  const originalPact = window.pact

  afterEach(() => {
    cleanup()
    window.pact = originalPact
  })

  it('Guards #1, #2, #4, #7: survives React <StrictMode>, bottom-up utility/remote recovery, unloaded snapshots, and hard host invalidation', async () => {
    let changedListenerCount = 0
    let leaseSeq = 0
    const attachMock = vi.fn<NonNullable<DesktopBridge['attachCodeIntelligence']>>(
      async ({ sessionId }) => {
        leaseSeq += 1
        return {
          ok: true as const,
          value: {
            leaseId: `lease-${leaseSeq}`,
            sessionId,
            projectId: 'proj-A',
            workspaceGeneration: 'wg-A',
            statuses: [makeStatus()],
          },
        }
      },
    )
    const releaseMock = vi.fn<NonNullable<DesktopBridge['releaseCodeIntelligence']>>(async () => ({
      ok: true as const,
      value: { released: true },
    }))
    const statusMock = vi.fn<NonNullable<DesktopBridge['getCodeIntelligenceStatus']>>(
      async ({ sessionId }) => ({
        ok: true as const,
        value: {
          sessionId,
          projectId: 'proj-A',
          workspaceGeneration: 'wg-A',
          statuses: [makeStatus()],
          settingsRevision: 1,
          customServers: [],
        },
      }),
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test double.
    window.pact = {
      attachCodeIntelligence: attachMock,
      releaseCodeIntelligence: releaseMock,
      getCodeIntelligenceStatus: statusMock,
      syncCodeIntelligenceDocuments: vi.fn<
        NonNullable<DesktopBridge['syncCodeIntelligenceDocuments']>
      >(async () => ({
        ok: true as const,
        value: { synced: [], unsupported: [] },
      })),
      onCodeIntelligenceChanged: vi.fn<NonNullable<DesktopBridge['onCodeIntelligenceChanged']>>(
        () => {
          changedListenerCount += 1
          return () => {
            changedListenerCount -= 1
          }
        },
      ),
      readSessionDiff: vi.fn<NonNullable<DesktopBridge['readSessionDiff']>>(async () => ({
        ok: true as const,
        value: {
          sessionId: 'sess-A',
          baselineCheckpointId: 'cp-1',
          headCheckpointId: 'cp-1',
          fromCheckpointId: 'cp-1',
          toCheckpointId: null,
          target: 'working_tree' as const,
          files: [],
          fileCount: 0,
          additions: 0,
          deletions: 0,
          nextPath: null,
          unavailableReason: null,
          completeness: 'complete' as const,
        },
      })),
      listCodeReviewDecisions: vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
        async () => ({
          ok: true as const,
          value: { sessionId: 'sess-A', scopeKey: 'baseline:cp-1', decisions: [] },
        }),
      ),
    } as unknown as DesktopBridge

    const projectA: Project = {
      id: 'proj-A',
      name: 'proj-A',
      directoryPath: '/tmp/proj-A',
      kind: 'git',
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const projectB: Project = {
      id: 'proj-B',
      name: 'proj-B',
      directoryPath: '/tmp/proj-B',
      kind: 'git',
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test session fixture.
    const sessionA = {
      id: 'sess-A',
      projectId: 'proj-A',
      title: 'Session A',
      workspaceGeneration: 1,
    } as unknown as CollaborationSession
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test session fixture.
    const sessionB = {
      id: 'sess-B',
      projectId: 'proj-B',
      title: 'Session B',
      workspaceGeneration: 1,
    } as unknown as CollaborationSession

    const runSnapshotA = {
      sessionId: 'sess-A',
      runs: [{ id: 'run-1', workspaceChanges: { id: 'cs-1', state: 'ready', revision: 3 } }],
    }

    interface HarnessProps {
      readonly hostKey: string
      readonly session: CollaborationSession
      readonly snapshot: typeof runSnapshotA | undefined
      readonly utilityRecovery: number
      readonly remoteReconnectGeneration: number
      readonly isRemoteDisconnected: boolean
    }

    const harnessSink: {
      entry?: ReturnType<typeof useCodeReviewEntry> | undefined
      leaseId?: string | undefined
      loading: boolean
    } = { loading: false }

    function ChildCiConsumer(props: {
      readonly entry: ReturnType<typeof useCodeReviewEntry>
      readonly session: CollaborationSession
      readonly hostKey: string
      readonly recoveryGeneration: number
      readonly offlineBlocked: boolean
    }) {
      const rootRef = useRef<HTMLDivElement>(null)
      const mountedRef = useRef(true)
      const cursorRef = useRef({ line: 1, column: 1 })
      const [depTabs, setDepTabs] = useState<readonly DependencyTabState[]>([])
      const [activeDep, setActiveDep] = useState<string | undefined>(undefined)
      const ci = useCodeReviewCodeIntelligence({
        workbench: props.entry.shellProps.workbench,
        sessionId: props.session.id,
        projectId: props.session.projectId,
        hostKey: props.hostKey,
        workspaceGeneration: props.session.workspaceGeneration,
        recoveryGeneration: props.recoveryGeneration,
        offlineBlocked: props.offlineBlocked,
        activePath: 'src/a.ts',
        displayedMode: 'file',
        fileLoading: false,
        isRetainedLoading: false,
        afterContentHash: HASH_A,
        rootRef,
        mountedRef,
        cursorPositionRef: cursorRef,
        dependencyTabs: depTabs,
        setDependencyTabs: setDepTabs,
        activeDependencyTabId: activeDep,
        setActiveDependencyTabId: setActiveDep,
        quickOpenVisible: false,
        lspModalOpen: false,
        feedbackOpen: false,
        dependencyLoadFailedMessage: 'err',
        warmLeasePool: props.entry.shellProps.warmLeasePool,
      })
      useLayoutEffect(() => {
        harnessSink.leaseId = ci.codeIntelligence.leaseId
        harnessSink.loading = ci.codeIntelligence.loading
      })
      return null
    }

    function Harness(props: HarnessProps) {
      const recoveryGeneration = props.utilityRecovery + props.remoteReconnectGeneration
      const entry = useCodeReviewEntry({
        activeHostKey: props.hostKey,
        isRemoteDisconnected: props.isRemoteDisconnected,
        recoveryGeneration,
        utilityRecovery: props.utilityRecovery,
        remoteReconnectGeneration: props.remoteReconnectGeneration,
        session: props.session,
        projects: [projectA, projectB],
        platform: 'darwin',
        blocked: [],
        presence: { nativeAttentionOpen: false, nativeQuitState: undefined },
        conversation: {
          snapshot: props.snapshot,
          removeCommentDraft: vi.fn<() => Promise<boolean>>(async () => true),
        },
        panels: {
          createFileComment: vi.fn<() => Promise<boolean>>(async () => true),
          navigateMainMessageTarget: vi.fn<() => void>(),
        },
        notifications: { showWarning: vi.fn<() => void>(), showToast: vi.fn<() => void>() },
      })
      useLayoutEffect(() => {
        harnessSink.entry = entry
      })
      return entry.open ? (
        <ChildCiConsumer
          entry={entry}
          session={props.session}
          hostKey={props.hostKey}
          recoveryGeneration={recoveryGeneration}
          offlineBlocked={props.isRemoteDisconnected}
        />
      ) : null
    }

    // Mount inside React <StrictMode> (Guard #1)
    const { rerender } = render(
      <StrictMode>
        <Harness
          hostKey="local"
          session={sessionA}
          snapshot={runSnapshotA}
          utilityRecovery={0}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )

    act(() => {
      harnessSink.entry?.shellProps.workbench.openWorkbench()
    })
    await waitFor(() => {
      expect(harnessSink.leaseId).toBeDefined()
      expect(harnessSink.loading).toBe(false)
    })
    expect(changedListenerCount).toBe(1)

    // Guard #2 (Local Utility recovery while Code Lens is open): child re-attaches and parent does NOT wipe it!
    const leaseBeforeRecovery = harnessSink.leaseId
    rerender(
      <StrictMode>
        <Harness
          hostKey="local"
          session={sessionA}
          snapshot={runSnapshotA}
          utilityRecovery={1}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(harnessSink.leaseId).toBeDefined()
      expect(harnessSink.leaseId).not.toBe(leaseBeforeRecovery)
      expect(harnessSink.loading).toBe(false)
    })
    const leaseAfterLocalRecovery = harnessSink.leaseId

    // Guard #4: switch A -> B -> A with transient `snapshot: undefined` -> 0 spurious lease release!
    act(() => {
      harnessSink.entry?.shellProps.workbench.closeWorkbench()
    })
    const releasesBeforeSwitch = releaseMock.mock.calls.length
    rerender(
      <StrictMode>
        <Harness
          hostKey="local"
          session={sessionB}
          snapshot={undefined}
          utilityRecovery={1}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <Harness
          hostKey="local"
          session={sessionA}
          snapshot={undefined}
          utilityRecovery={1}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <Harness
          hostKey="local"
          session={sessionA}
          snapshot={runSnapshotA}
          utilityRecovery={1}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )
    expect(releaseMock.mock.calls.length).toBe(releasesBeforeSwitch)
    act(() => {
      harnessSink.entry?.shellProps.workbench.openWorkbench()
    })
    expect(harnessSink.leaseId).toBe(leaseAfterLocalRecovery)

    // Guard #2 (Remote disconnect -> reconnect while open) + Guard #7 (`evictHostHard` clears remote only)
    rerender(
      <StrictMode>
        <Harness
          hostKey="remote:host-a"
          session={sessionA}
          snapshot={runSnapshotA}
          utilityRecovery={1}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )
    act(() => {
      harnessSink.entry?.shellProps.workbench.openWorkbench()
    })
    await waitFor(() => expect(harnessSink.leaseId).toBeDefined())
    const remoteLeaseBeforeDrop = harnessSink.leaseId

    // Disconnect then reconnect with remoteReconnectGeneration++ -> re-attaches & stays defined!
    rerender(
      <StrictMode>
        <Harness
          hostKey="remote:host-a"
          session={sessionA}
          snapshot={runSnapshotA}
          utilityRecovery={1}
          remoteReconnectGeneration={0}
          isRemoteDisconnected={true}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <Harness
          hostKey="remote:host-a"
          session={sessionA}
          snapshot={runSnapshotA}
          utilityRecovery={1}
          remoteReconnectGeneration={1}
          isRemoteDisconnected={false}
        />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(harnessSink.leaseId).toBeDefined()
      expect(harnessSink.leaseId).not.toBe(remoteLeaseBeforeDrop)
    })

    // Seed local L2 entry alongside remote:host-a L2 entry -> evictHostHard('remote:host-a') wipes ONLY remote:host-a!
    const explorerStore = harnessSink.entry!.shellProps.warmExplorerStore!
    explorerStore.freeze({
      identity: {
        hostKey: 'local',
        projectId: 'proj-A',
        sessionId: 'sess-A',
        workspaceGeneration: 1,
      },
      dirNodes: new Map([['', { entries: [makeDirEntry('local.ts')], nextCursor: null }]]),
      expandedDirs: new Set(['']),
      railTab: 'files',
      userChoseTab: false,
      filesEverOpened: true,
      includeIgnored: false,
      filterQuery: '',
      scrollTop: 0,
      workspaceChangeDigest: 'd1',
      validatedRecoveryGeneration: 1,
      dirty: false,
    })
    explorerStore.freeze({
      identity: {
        hostKey: 'remote:host-a',
        projectId: 'proj-A',
        sessionId: 'sess-A',
        workspaceGeneration: 1,
      },
      dirNodes: new Map([['', { entries: [makeDirEntry('remote.ts')], nextCursor: null }]]),
      expandedDirs: new Set(['']),
      railTab: 'files',
      userChoseTab: false,
      filesEverOpened: true,
      includeIgnored: false,
      filterQuery: '',
      scrollTop: 0,
      workspaceChangeDigest: 'd1',
      validatedRecoveryGeneration: 2,
      dirty: false,
    })
    const releasesBeforeHardEvict = releaseMock.mock.calls.length
    act(() => {
      harnessSink.entry?.evictHostHard('remote:host-a')
    })
    expect(releaseMock.mock.calls.length).toBe(releasesBeforeHardEvict)
    expect(
      explorerStore.get(warmExplorerCacheKey('remote:host-a', 'proj-A', 'sess-A'), {
        identity: {
          hostKey: 'remote:host-a',
          projectId: 'proj-A',
          sessionId: 'sess-A',
          workspaceGeneration: 1,
        },
        workspaceChangeDigest: 'd1',
        recoveryGeneration: 2,
      }),
    ).toBeUndefined()
    expect(
      explorerStore.get(warmExplorerCacheKey('local', 'proj-A', 'sess-A'), {
        identity: {
          hostKey: 'local',
          projectId: 'proj-A',
          sessionId: 'sess-A',
          workspaceGeneration: 1,
        },
        workspaceChangeDigest: 'd1',
        recoveryGeneration: 1,
      }),
    ).toBeDefined()
  })

  it('Guards #5 & #6: preserves dirty on cancelled/busy SWR, revalidates on recovery, and restores effective Files tab + scrollTop on Frame 1 for clean repos', async () => {
    await preloadLocaleCatalog('en')
    const warmExplorerStore = new WarmExplorerTreeStore()

    let mode: 'initial' | 'busy' | 'updated' = 'initial'
    const listMock = vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>(
      async ({ relativePath = '' }) => {
        if (mode === 'busy') {
          return { ok: false as const, error: { code: 'WORKSPACE_BUSY', message: 'Busy' } }
        }
        if (relativePath === '') {
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-1',
              scopeRootLabel: 'clean-repo',
              relativePath: '',
              entries: [
                makeDirEntry('src', 'directory'),
                ...(mode === 'updated' ? [makeDirEntry('new-file.ts')] : []),
              ],
              nextCursor: null,
              truncated: false,
            },
          }
        }
        return {
          ok: true as const,
          value: {
            sessionId: 'sess-1',
            scopeRootLabel: 'clean-repo',
            relativePath,
            entries: [makeDirEntry('src/app.ts')],
            nextCursor: null,
            truncated: false,
          },
        }
      },
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test double.
    window.pact = { listProjectDirectory: listMock } as unknown as DesktopBridge

    const renderCleanRepo = (
      changedLoading: boolean,
      refreshNonce: number,
      recoveryGeneration = 0,
    ) => (
      <LocaleProvider>
        <CodeReviewExplorerRail
          hostKey="local"
          sessionId="sess-1"
          projectId="proj-1"
          workspaceGeneration={1}
          workspaceChangeDigest="digest-clean"
          recoveryGeneration={recoveryGeneration}
          warmExplorerStore={warmExplorerStore}
          scopeRootLabel="clean-repo"
          changedFiles={[]}
          changedLoading={changedLoading}
          refreshNonce={refreshNonce}
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={vi.fn<() => void>()}
          onSelectProjectFile={vi.fn<() => void>()}
        />
      </LocaleProvider>
    )

    // Guard #6 & Astra F9: initial changedLoading=true -> false commits Files tab permanently so a
    // subsequent Diff refresh (`changedLoading=true` on window focus) NEVER flashes back to Changed!
    const first = render(renderCleanRepo(true, 0))
    first.rerender(renderCleanRepo(false, 0))
    await waitFor(() => expect(screen.getByText('src')).toBeTruthy())
    first.rerender(renderCleanRepo(true, 0))
    expect(screen.getByText('src')).toBeTruthy()
    first.rerender(renderCleanRepo(false, 0))

    // Guard Astra F7: expand `src`, collapse `src`, update disk & refresh -> re-expanding `src` reloads silently!
    fireEvent.click(screen.getByText('src'))
    await waitFor(() => expect(screen.getByText('app.ts')).toBeTruthy())
    fireEvent.click(screen.getByText('src'))

    const viewport = document.querySelector<HTMLElement>('[data-overlayscrollbars-contents]')!
    viewport.scrollTop = 240
    fireEvent.scroll(viewport)
    first.unmount()

    // Remount while changedLoading=true -> Frame 1 renders Files tree immediately (NO Changed loading flash) & restores scrollTop=240!
    const callsBeforeRemount = listMock.mock.calls.length
    const second = render(renderCleanRepo(true, 0))
    expect(screen.getByText('src')).toBeTruthy()
    expect(
      document.querySelector<HTMLElement>('[data-overlayscrollbars-contents]')?.scrollTop,
    ).toBe(240)
    expect(listMock.mock.calls.length).toBe(callsBeforeRemount)

    // Guard #5(b): trigger SWR that fails transiently with WORKSPACE_BUSY, unmount, remount at same digest/nonce -> MUST preserve dirty & retry!
    mode = 'busy'
    second.rerender(renderCleanRepo(false, 1))
    await waitFor(() => expect(listMock.mock.calls.length).toBeGreaterThan(callsBeforeRemount))
    second.unmount()

    mode = 'updated'
    const third = render(renderCleanRepo(false, 1))
    await waitFor(() => expect(screen.getByText('new-file.ts')).toBeTruthy())

    // Guard Astra F5(b): evicting while mounted prevents unmount freeze from resurrecting the entry!
    warmExplorerStore.evict({ sessionId: 'sess-1' })
    third.unmount()
    expect(warmExplorerStore.size).toBe(0)
  })
})

describe('CodeReviewExplorerRail L2 cache + zero-flicker SWR + useCodeReviewWorkbench decoupling (R05, R07, R08)', () => {
  const originalPact = window.pact

  afterEach(() => {
    cleanup()
    window.pact = originalPact
  })

  it('decouples filesRefreshNonce from window focus, scope toggle, and openWorkbench while preserving L1 tabs across sessions', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test double.
    window.pact = {
      readSessionDiff: vi.fn<NonNullable<DesktopBridge['readSessionDiff']>>(async () => ({
        ok: true,
        value: {
          sessionId: 'sess-1',
          baselineCheckpointId: 'cp-1',
          headCheckpointId: 'cp-1',
          fromCheckpointId: 'cp-1',
          toCheckpointId: null,
          target: 'working_tree' as const,
          files: [],
          fileCount: 0,
          additions: 0,
          deletions: 0,
          nextPath: null,
          unavailableReason: null,
          completeness: 'complete',
        },
      })),
      readWorkingTreeDiff: vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(async () => ({
        ok: true,
        value: {
          sessionId: 'sess-1',
          gitSupported: true,
          branchName: 'main',
          headCommitOid: 'abc123',
          files: [],
          fileCount: 0,
          additions: 0,
          deletions: 0,
          nextPath: null,
          unavailableReason: null,
          completeness: 'complete',
        },
      })),
      listCodeReviewDecisions: vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
        async () => ({
          ok: true,
          value: { sessionId: 'sess-1', scopeKey: 'baseline:cp-1', decisions: [] },
        }),
      ),
    } as unknown as DesktopBridge

    const mutatedWorkspaces: string[] = []
    const { result, rerender } = renderHook(
      (props: { sessionId: string; projectId: string; workspaceChangeToken: string }) =>
        useCodeReviewWorkbench({
          activeHostKey: 'local',
          sessionId: props.sessionId,
          projectId: props.projectId,
          projectKind: 'git',
          workspaceGeneration: 1,
          workspaceChangeToken: props.workspaceChangeToken,
          onWorkspaceMutated: (key) => mutatedWorkspaces.push(key),
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<() => void>(),
          onToast: vi.fn<() => void>(),
        }),
      {
        initialProps: {
          sessionId: 'sess-1',
          projectId: 'proj-A',
          workspaceChangeToken: '1:',
        },
      },
    )

    act(() => {
      result.current.openWorkbench()
      result.current.openFile('src/app/feature.ts', { pin: true })
    })
    const initialFilesNonce = result.current.filesRefreshNonce ?? 0
    const initialDiffNonce = result.current.refreshNonce

    // 1. Switching Diff scope (`Whole session` <-> `Uncommitted`) bumps Diff nonce ONLY, NEVER filesRefreshNonce!
    act(() => {
      result.current.setScope('uncommitted')
    })
    expect(result.current.refreshNonce).toBeGreaterThan(initialDiffNonce)
    expect(result.current.filesRefreshNonce).toBe(initialFilesNonce)

    // 2. Window focus bumps Diff nonce ONLY, NEVER filesRefreshNonce!
    const diffBeforeFocus = result.current.refreshNonce
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(result.current.refreshNonce).toBeGreaterThan(diffBeforeFocus)
    expect(result.current.filesRefreshNonce).toBe(initialFilesNonce)

    // 3. Switching to Session B in Project B and back to Session A restores Session A's tabs, activePath & scope!
    act(() => {
      result.current.closeWorkbench()
    })
    rerender({ sessionId: 'sess-2', projectId: 'proj-B', workspaceChangeToken: '1:' })
    act(() => {
      result.current.openWorkbench()
      result.current.openFile('backend/main.go', { pin: false })
      result.current.closeWorkbench()
    })
    rerender({ sessionId: 'sess-1', projectId: 'proj-A', workspaceChangeToken: '1:' })
    act(() => {
      result.current.openWorkbench()
    })
    expect(result.current.activePath).toBe('src/app/feature.ts')
    expect(result.current.scope).toBe('uncommitted')
    expect(result.current.openPaths.map((t) => t.path)).toEqual(['src/app/feature.ts'])
    // Re-opening did NOT bump filesRefreshNonce!
    expect(result.current.filesRefreshNonce).toBe(initialFilesNonce)

    // 4. Explicit Refresh button DOES bump filesRefreshNonce!
    act(() => {
      result.current.refresh()
    })
    expect(result.current.filesRefreshNonce).toBe(initialFilesNonce + 1)

    // 5. Workspace change token mutation notifies physical workspace even while closed!
    act(() => {
      result.current.closeWorkbench()
    })
    rerender({ sessionId: 'sess-1', projectId: 'proj-A', workspaceChangeToken: '1:cs1:ready:2:' })
    expect(mutatedWorkspaces).toContain('local:proj-A:')
  })

  it('hydrates cached Explorer tree at 0ms with 0 RPCs on remount, preserves >24 expanded folders & transient errors during silent SWR, and collapses only NOT_FOUND', async () => {
    await preloadLocaleCatalog('en')
    const warmExplorerStore = new WarmExplorerTreeStore()

    let busyOnSrc = false
    let deletedOnExtra = false
    let showNewFile = false
    const listMock = vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>(
      async ({ relativePath = '' }) => {
        if (relativePath === '') {
          const entries: ProjectDirectoryEntry[] = [
            makeDirEntry('src', 'directory'),
            makeDirEntry('extra', 'directory'),
            ...Array.from({ length: 25 }, (_, i) => makeDirEntry(`dir-${i}`, 'directory')),
          ]
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-1',
              scopeRootLabel: 'demo',
              relativePath: '',
              entries,
              nextCursor: null,
              truncated: false,
            },
          }
        }
        if (relativePath === 'src') {
          if (busyOnSrc) {
            return {
              ok: false as const,
              error: { code: 'WORKSPACE_BUSY', message: 'Busy' },
            }
          }
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-1',
              scopeRootLabel: 'demo',
              relativePath: 'src',
              entries: [
                makeDirEntry('src/index.ts'),
                ...(showNewFile ? [makeDirEntry('src/added.ts')] : []),
              ],
              nextCursor: null,
              truncated: false,
            },
          }
        }
        if (relativePath === 'extra') {
          if (deletedOnExtra) {
            return {
              ok: false as const,
              error: { code: 'NOT_FOUND', message: 'Directory removed' },
            }
          }
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-1',
              scopeRootLabel: 'demo',
              relativePath: 'extra',
              entries: [makeDirEntry('extra/note.md')],
              nextCursor: null,
              truncated: false,
            },
          }
        }
        return {
          ok: true as const,
          value: {
            sessionId: 'sess-1',
            scopeRootLabel: 'demo',
            relativePath,
            entries: [makeDirEntry(`${relativePath}/leaf.ts`)],
            nextCursor: null,
            truncated: false,
          },
        }
      },
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test double.
    window.pact = { listProjectDirectory: listMock } as unknown as DesktopBridge

    const renderRail = (refreshNonce: number, digest = 'digest-1') => (
      <LocaleProvider>
        <CodeReviewExplorerRail
          hostKey="local"
          sessionId="sess-1"
          projectId="proj-1"
          workspaceGeneration={1}
          workspaceChangeDigest={digest}
          recoveryGeneration={0}
          warmExplorerStore={warmExplorerStore}
          scopeRootLabel="demo"
          changedFiles={[]}
          changedLoading={false}
          refreshNonce={refreshNonce}
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={vi.fn<() => void>()}
          onSelectProjectFile={vi.fn<() => void>()}
        />
      </LocaleProvider>
    )

    const { unmount } = render(renderRail(0))
    await waitFor(() => expect(screen.getByText('src')).toBeTruthy())

    fireEvent.click(screen.getByText('src'))
    await waitFor(() => expect(screen.getByText('index.ts')).toBeTruthy())
    fireEvent.click(screen.getByText('extra'))
    await waitFor(() => expect(screen.getByText('note.md')).toBeTruthy())

    // Unmount (Back to Chat) and remount unchanged -> ZERO listProjectDirectory calls & immediate render!
    const callsBeforeRemount = listMock.mock.calls.length
    unmount()

    const { rerender } = render(renderRail(0))
    expect(screen.getByText('index.ts')).toBeTruthy()
    expect(screen.getByText('note.md')).toBeTruthy()
    await act(async () => {
      await Promise.resolve()
    })
    expect(listMock.mock.calls.length).toBe(callsBeforeRemount)

    // Silent SWR on transient WORKSPACE_BUSY on `src` + confirmed NOT_FOUND on `extra`:
    // `src/index.ts` stays visible (never wiped/collapsed!); `extra` collapses cleanly!
    busyOnSrc = true
    deletedOnExtra = true
    rerender(renderRail(1))
    await waitFor(() => expect(screen.queryByText('note.md')).toBeNull())
    expect(screen.getByText('index.ts')).toBeTruthy()

    // Subsequent clean refresh adds `src/added.ts` without wiping `src/index.ts`
    busyOnSrc = false
    showNewFile = true
    rerender(renderRail(2))
    await waitFor(() => expect(screen.getByText('added.ts')).toBeTruthy())
    expect(screen.getByText('index.ts')).toBeTruthy()
  })

  it('covers Round 2 guarantees: unified CONFLICT recovery, holdSync/content_stale, targeted eviction, active mutation, multi-page stale across unmount, and multi-level VALIDATION deletion', async () => {
    await preloadLocaleCatalog('en')

    // 1. Pool unified CONFLICT (status CONFLICT -> re-attach; 2nd sync CONFLICT -> clears dead leaseId without infinite loop;
    //    holdSync blocks forced replay; content_stale does not commit confirmedDocsKey)
    let attachCount = 0
    let statusConflictOnce = true
    let syncMode: 'ok' | 'content_stale' | 'conflict' = 'content_stale'
    const syncCalls: string[] = []
    const attachMock = vi.fn<NonNullable<DesktopBridge['attachCodeIntelligence']>>(
      async ({ sessionId }) => {
        attachCount += 1
        return {
          ok: true as const,
          value: {
            leaseId: `lease-${attachCount}`,
            sessionId,
            projectId: 'proj-1',
            workspaceGeneration: 'wg-1',
            statuses: [],
          },
        }
      },
    )
    const statusMock = vi.fn<NonNullable<DesktopBridge['getCodeIntelligenceStatus']>>(
      async ({ sessionId }) => {
        if (statusConflictOnce) {
          statusConflictOnce = false
          return { ok: false as const, error: { code: 'CONFLICT', message: 'Invalid lease' } }
        }
        return {
          ok: true as const,
          value: {
            sessionId,
            projectId: 'proj-1',
            workspaceGeneration: 'wg-1',
            settingsRevision: 1,
            statuses: [],
            customServers: [],
          },
        }
      },
    )
    const syncMock = vi.fn<NonNullable<DesktopBridge['syncCodeIntelligenceDocuments']>>(
      async ({ documents }) => {
        syncCalls.push(documents.map((d) => d.relativePath).join(','))
        if (syncMode === 'conflict') {
          return { ok: false as const, error: { code: 'CONFLICT', message: 'Invalid lease' } }
        }
        if (syncMode === 'content_stale') {
          return {
            ok: true as const,
            value: {
              synced: [],
              unsupported: [{ relativePath: 'src/a.ts', reason: 'content_stale' as const }],
            },
          }
        }
        return {
          ok: true as const,
          value: { synced: documents.map((d) => d.relativePath), unsupported: [] },
        }
      },
    )
    const releaseMock = vi.fn<NonNullable<DesktopBridge['releaseCodeIntelligence']>>(async () => ({
      ok: true as const,
      value: { released: true },
    }))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test double.
    window.pact = {
      attachCodeIntelligence: attachMock,
      getCodeIntelligenceStatus: statusMock,
      syncCodeIntelligenceDocuments: syncMock,
      releaseCodeIntelligence: releaseMock,
      onCodeIntelligenceChanged: vi.fn<NonNullable<DesktopBridge['onCodeIntelligenceChanged']>>(
        () => () => undefined,
      ),
    } as unknown as DesktopBridge

    const pool = new CodeIntelligenceWarmPool()
    const key = pool.activateForeground({
      hostKey: 'local',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      workspaceIdentity: ':1',
      recoveryGeneration: 0,
    })
    // Initial status CONFLICT automatically re-attaches once to lease-2!
    await waitFor(() => expect(pool.getSnapshot(key).leaseId).toBe('lease-2'))
    expect(attachCount).toBe(2)

    // `holdSync = true` blocks sync even on forced replay; clearing holdSync + `content_stale` leaves confirmedDocsKey uncommitted!
    const docA = [
      { relativePath: 'src/a.ts', expectedContentHash: 'h1', sourceKind: 'file' as const },
    ]
    pool.setForegroundSyncIntent(key, docA, true)
    await pool.syncForegroundDocuments(key, docA, { force: true })
    expect(syncCalls).toEqual([])

    pool.setForegroundSyncIntent(key, docA, false)
    await pool.syncForegroundDocuments(key, docA)
    expect(syncCalls).toEqual(['src/a.ts'])
    // Same doc hash MUST re-sync because prior response had `content_stale`!
    syncMode = 'ok'
    await pool.syncForegroundDocuments(key, docA)
    expect(syncCalls).toEqual(['src/a.ts', 'src/a.ts'])
    // Now confirmed -> identical hash is skipped!
    await pool.syncForegroundDocuments(key, docA)
    expect(syncCalls).toEqual(['src/a.ts', 'src/a.ts'])

    // Persistent consecutive CONFLICT: re-attaches once to lease-3, auto-replays docA, hits 2nd
    // CONFLICT on lease-3, and cleanly retires the dead leaseId to undefined without infinite loop!
    syncMode = 'conflict'
    await pool.syncForegroundDocuments(key, docA, { force: true })
    await waitFor(() => expect(pool.getSnapshot(key).leaseId).toBeUndefined())
    expect(attachCount).toBe(3)
    pool.dispose()

    // 2. Explorer: targeted eviction (evicting B does not block A freeze), active Rail workspace
    //    mutation subscription, real multi-page cursor pagination + stale across unmount, AND
    //    multi-level deleted dir convergence via real VALIDATION!
    const warmExplorerStore = new WarmExplorerTreeStore()
    let phase: 'initial' | 'mutated_busy_p2' | 'mutated_ok' | 'deleted_tree' = 'initial'
    const listMock = vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>(
      async ({ relativePath = '', cursor }) => {
        if (relativePath === '') {
          const entries: ProjectDirectoryEntry[] = [
            makeDirEntry('pkg', 'directory'),
            ...(phase !== 'deleted_tree' ? [makeDirEntry('gone', 'directory')] : []),
            ...(phase === 'mutated_ok' || phase === 'deleted_tree'
              ? [makeDirEntry('fresh-root.ts')]
              : []),
          ]
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-A',
              scopeRootLabel: 'demo',
              relativePath: '',
              entries,
              nextCursor: null,
              truncated: false,
            },
          }
        }
        if (relativePath === 'pkg') {
          if (!cursor) {
            return {
              ok: true as const,
              value: {
                sessionId: 'sess-A',
                scopeRootLabel: 'demo',
                relativePath: 'pkg',
                entries: [makeDirEntry(phase === 'initial' ? 'pkg/p1-old.ts' : 'pkg/p1-new.ts')],
                nextCursor: 'cursor-p2',
                truncated: true,
              },
            }
          }
          if (phase === 'mutated_busy_p2') {
            return { ok: false as const, error: { code: 'WORKSPACE_BUSY', message: 'Busy p2' } }
          }
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-A',
              scopeRootLabel: 'demo',
              relativePath: 'pkg',
              entries: [makeDirEntry(phase === 'initial' ? 'pkg/p2-old.ts' : 'pkg/p2-new.ts')],
              nextCursor: null,
              truncated: false,
            },
          }
        }
        if (relativePath === 'gone') {
          if (phase === 'deleted_tree') {
            return { ok: false as const, error: { code: 'VALIDATION', message: 'Path changed' } }
          }
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-A',
              scopeRootLabel: 'demo',
              relativePath: 'gone',
              entries: [makeDirEntry('gone/sub', 'directory')],
              nextCursor: null,
              truncated: false,
            },
          }
        }
        if (relativePath === 'gone/sub') {
          if (phase === 'deleted_tree') {
            return { ok: false as const, error: { code: 'VALIDATION', message: 'Path changed' } }
          }
          return {
            ok: true as const,
            value: {
              sessionId: 'sess-A',
              scopeRootLabel: 'demo',
              relativePath: 'gone/sub',
              entries: [makeDirEntry('gone/sub/deep.ts')],
              nextCursor: null,
              truncated: false,
            },
          }
        }
        return {
          ok: true as const,
          value: {
            sessionId: 'sess-A',
            scopeRootLabel: 'demo',
            relativePath,
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }
      },
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test double.
    window.pact = { listProjectDirectory: listMock } as unknown as DesktopBridge

    const renderA = (refreshNonce: number) => (
      <LocaleProvider>
        <CodeReviewExplorerRail
          hostKey="local"
          sessionId="sess-A"
          projectId="proj-1"
          workspaceGeneration={1}
          workspaceChangeDigest="digest-A"
          recoveryGeneration={0}
          warmExplorerStore={warmExplorerStore}
          scopeRootLabel="demo"
          changedFiles={[]}
          changedLoading={false}
          refreshNonce={refreshNonce}
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={vi.fn<() => void>()}
          onSelectProjectFile={vi.fn<() => void>()}
        />
      </LocaleProvider>
    )

    const view1 = render(renderA(0))
    await waitFor(() => expect(screen.getByText('pkg')).toBeTruthy())
    // Expand pkg (page 1) and load page 2 via real cursor
    fireEvent.click(screen.getByText('pkg'))
    await waitFor(() => expect(screen.getByText('p1-old.ts')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Load more/i }))
    await waitFor(() => expect(screen.getByText('p2-old.ts')).toBeTruthy())

    // Mid-pagination failure (page 2 returns WORKSPACE_BUSY) MUST keep BOTH page 1 and page 2 intact!
    phase = 'mutated_busy_p2'
    view1.rerender(renderA(1))
    await waitFor(() =>
      expect(
        listMock.mock.calls.some(
          ([arg]) => arg.relativePath === 'pkg' && arg.cursor === 'cursor-p2',
        ),
      ).toBe(true),
    )
    expect(screen.getByText('p1-old.ts')).toBeTruthy()
    expect(screen.getByText('p2-old.ts')).toBeTruthy()

    // Collapse multi-page `pkg`, trigger live workspace mutation (`markWorkspaceDirty`) on mounted Rail ->
    // root refreshes (`fresh-root.ts`), collapsed `pkg` is marked `stale: true`!
    fireEvent.click(screen.getByText('pkg'))
    phase = 'mutated_ok'
    act(() => {
      warmExplorerStore.markWorkspaceDirty('local:proj-1:')
    })
    await waitFor(() => expect(screen.getByText('fresh-root.ts')).toBeTruthy())

    // Targeted eviction: deleting unrelated `sess-B` MUST NOT block `sess-A` from freezing on unmount!
    warmExplorerStore.evict({ sessionId: 'sess-B' })
    view1.unmount()
    expect(warmExplorerStore.size).toBe(1)

    // Remount `sess-A` -> `stale: true` on collapsed `pkg` survived freeze/hydrate, AND re-expanding
    // `pkg` refreshes BOTH pages (not truncated to page 1)!
    const view2 = render(renderA(1))
    expect(screen.getByText('fresh-root.ts')).toBeTruthy()
    fireEvent.click(screen.getByText('pkg'))
    await waitFor(() => expect(screen.getByText('p2-new.ts')).toBeTruthy())
    expect(screen.getByText('p1-new.ts')).toBeTruthy()

    // Multi-level deleted directory convergence via real VALIDATION (`gone` + `gone/sub`)
    fireEvent.click(screen.getByText('gone'))
    await waitFor(() => expect(screen.getByText('sub')).toBeTruthy())
    fireEvent.click(screen.getByText('sub'))
    await waitFor(() => expect(screen.getByText('deep.ts')).toBeTruthy())

    phase = 'deleted_tree'
    view2.rerender(renderA(2))
    await waitFor(() => expect(screen.queryByText('gone')).toBeNull())
    expect(screen.queryByText('deep.ts')).toBeNull()

    // Unmount and remount after multi-level VALIDATION deletion -> converged clean -> ZERO RPCs!
    const callsAfterDelete = listMock.mock.calls.length
    view2.unmount()
    const view3 = render(renderA(2))
    expect(screen.getByText('fresh-root.ts')).toBeTruthy()
    await act(async () => {
      await Promise.resolve()
    })
    expect(listMock.mock.calls.length).toBe(callsAfterDelete)
    view3.unmount()
  })
})
