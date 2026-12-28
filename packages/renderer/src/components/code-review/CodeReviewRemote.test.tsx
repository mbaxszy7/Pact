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
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  ConversationPatch,
  DesktopBridge,
  SessionDiffPage,
  WorkingTreeDiffPage,
  WorkspaceFileChange,
} from '@pact/contracts'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import { useCodeReviewWorkbench } from '../../app/useCodeReviewWorkbench'
import { useCodeTrail } from '../../app/useCodeTrail'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { CodeReviewWalkthroughBar } from './CodeReviewWalkthroughBar'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeFile(path: string, hashChar = 'a'): WorkspaceFileChange {
  return {
    path,
    previousPath: null,
    kind: 'modified',
    before: { hash: hashChar.repeat(64), bytes: 10, mode: 0o644 },
    after: { hash: hashChar.repeat(64), bytes: 12, mode: 0o644 },
    additions: 1,
    deletions: 0,
    hidden: false,
    reason: null,
  }
}

function makeWorkingTreePage(
  sessionId: string,
  files: WorkspaceFileChange[],
  overrides?: Partial<WorkingTreeDiffPage>,
): WorkingTreeDiffPage {
  return {
    sessionId,
    gitSupported: true,
    branchName: 'main',
    headCommitOid: '1'.repeat(40),
    snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    fileCount: files.length,
    files,
    nextPath: null,
    unavailableReason: null,
    additions: files.length,
    deletions: 0,
    completeness: 'complete',
    ...overrides,
  }
}

function makeSessionPage(
  sessionId: string,
  files: WorkspaceFileChange[],
  overrides?: Partial<SessionDiffPage>,
): SessionDiffPage {
  return {
    sessionId,
    target: 'working_tree',
    baselineCheckpointId: '22222222-2222-4222-8222-222222222222',
    headCheckpointId: null,
    fromCheckpointId: null,
    toCheckpointId: null,
    snapshotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    fileCount: files.length,
    files,
    nextPath: null,
    unavailableReason: null,
    additions: files.length,
    deletions: 0,
    completeness: 'complete',
    ...overrides,
  }
}

function makePatch(sessionId: string): ConversationPatch {
  const now = new Date().toISOString()
  return {
    version: 'conversation-patch-v1',
    sessionId,
    observation: {
      incarnation: '66666666-6666-4666-8666-666666666666',
      sequence: 2,
    },
    session: {
      id: sessionId,
      title: 'Remote Session',
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      updatedAt: now,
    },
    messages: [],
    runs: [],
    activities: [],
    activityStates: [],
  }
}

function wrapperFor(children: React.ReactNode) {
  return <LocaleProvider>{children}</LocaleProvider>
}

describe('Remote Code Lens & Dev reload regression tests (R04–R09)', () => {
  it('R07: hides local-only External Editor actions when mounted inside a remote WorkspaceHostKeyProvider', () => {
    const listInstalledEditors = vi.fn<NonNullable<DesktopBridge['listInstalledEditors']>>(
      async () => ({
        ok: true,
        value: {
          platform: 'darwin',
          editors: [],
          preferredEditor: null,
          preferenceStatus: 'known',
        },
      }),
    )
    vi.stubGlobal('pact', { listInstalledEditors })

    render(
      <LocaleProvider>
        <WorkspaceHostKeyProvider hostKey="remote:host-1">
          <CodeReviewWalkthroughBar
            activePath="src/app.ts"
            changeKind="modified"
            isChangedFile
            fileAccepted={false}
            currentHunkIndex={0}
            totalHunks={1}
            viewMode="diff"
            renderSideBySide={false}
            foldUnchanged={false}
            fileLoading={false}
            rejecting={false}
            projectId="proj-1"
            sessionId="sess-1"
            platform="darwin"
            onPrevHunk={() => undefined}
            onNextHunk={() => undefined}
            onAcceptFile={() => undefined}
            onRejectFile={() => undefined}
            onViewModeChange={() => undefined}
            onToggleSplit={() => undefined}
            onToggleFold={() => undefined}
            onRefresh={() => undefined}
          />
        </WorkspaceHostKeyProvider>
      </LocaleProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Display options/i }))
    expect(listInstalledEditors).not.toHaveBeenCalled()
    expect(document.querySelector('[data-pact-cr-reveal-file]')).toBeNull()
  })

  it('R09: does not trigger lookupPath diff RPCs for unchanged files when a single-page diff is complete', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333333'
    const readSessionDiff = vi.fn<NonNullable<DesktopBridge['readSessionDiff']>>(async () => ({
      ok: true,
      value: makeSessionPage(sessionId, [makeFile('src/changed.ts')]),
    }))
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: 'baseline:22222222-2222-4222-8222-222222222222',
          decisions: [],
        },
      }),
    )
    vi.stubGlobal('pact', { readSessionDiff, listCodeReviewDecisions })

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          activeHostKey: 'local',
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      { wrapper: ({ children }) => wrapperFor(children) },
    )

    act(() => result.current.openWorkbench({ initialScope: 'session' }))
    await waitFor(() => expect(result.current.changedLoading).toBe(false))
    expect(readSessionDiff).toHaveBeenCalledTimes(1)

    act(() => result.current.openFile('src/unchanged.ts'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(readSessionDiff).toHaveBeenCalledTimes(1)
  })

  it('R08: looks up off-page files on >256 truncated diffs and replaces expired snapshotId after CONFLICT retry', async () => {
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const freshSnap = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const expiredSnap = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async (input) => {
        if (!input.lookupPath) {
          return {
            ok: true,
            value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')], {
              snapshotId: expiredSnap,
              completeness: 'truncated',
              unavailableReason:
                'Uncommitted diff exceeded 256 files; inspect full changes in Git.',
            }),
          }
        }
        if (input.snapshotId === expiredSnap) {
          return {
            ok: false,
            error: { code: 'CONFLICT', message: 'Diff snapshot expired. Refresh and try again.' },
          }
        }
        return {
          ok: true,
          value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')], {
            snapshotId: freshSnap,
            completeness: 'truncated',
            lookedUpFile:
              input.lookupPath === 'src/offpage-1.ts' ? makeFile('src/offpage-1.ts', 'b') : null,
          }),
        }
      },
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: `uncommitted:${'1'.repeat(40)}`,
          decisions: [],
        },
      }),
    )
    vi.stubGlobal('pact', { readWorkingTreeDiff, listCodeReviewDecisions })

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-1',
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      { wrapper: ({ children }) => wrapperFor(children) },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.changedLoading).toBe(false))

    act(() => result.current.openFile('src/offpage-1.ts'))
    await waitFor(() =>
      expect(result.current.lookedUpFilesByPath?.has('src/offpage-1.ts')).toBe(true),
    )
    expect(readWorkingTreeDiff).toHaveBeenCalledWith({
      sessionId,
      snapshotId: expiredSnap,
      lookupPath: 'src/offpage-1.ts',
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledWith({
      sessionId,
      lookupPath: 'src/offpage-1.ts',
    })

    readWorkingTreeDiff.mockClear()
    act(() => result.current.openFile('src/offpage-2.ts'))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))
    expect(readWorkingTreeDiff).toHaveBeenCalledWith({
      sessionId,
      snapshotId: freshSnap,
      lookupPath: 'src/offpage-2.ts',
    })
  })

  it('R04/R05/R06: isolates host switches, refreshes on reconnect, caches returned feedback patch, and never blind-retries UNCERTAIN', async () => {
    const sessionId = '55555555-5555-4555-8555-555555555555'
    const onNotice = vi.fn<(msg: string) => void>()
    const onToast = vi.fn<(msg: string) => void>()
    const onCacheConversationPatch = vi.fn<(patch: ConversationPatch) => void>()
    const returnedPatch = makePatch(sessionId)

    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async () => ({
        ok: true,
        value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')]),
      }),
    )
    const sendConversationMessage = vi.fn<NonNullable<DesktopBridge['sendConversationMessage']>>(
      async () => ({ ok: true, value: returnedPatch }),
    )
    const rejectWorkspaceHunk = vi.fn<NonNullable<DesktopBridge['rejectWorkspaceHunk']>>(
      async () => ({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Connection dropped while rejecting.' },
      }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: `uncommitted:${'1'.repeat(40)}`,
          decisions: [],
        },
      }),
    )

    vi.stubGlobal('pact', {
      readWorkingTreeDiff,
      sendConversationMessage,
      rejectWorkspaceHunk,
      listCodeReviewDecisions,
    })

    const { result, rerender } = renderHook(
      (props: { hostKey: string; disconnected: boolean; recovery: number }) => ({
        wb: useCodeReviewWorkbench({
          activeHostKey: props.hostKey,
          remoteDisconnected: props.disconnected,
          recoveryGeneration: props.recovery,
          onCacheConversationPatch,
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice,
          onToast,
        }),
        trail: useCodeTrail({
          activeHostKey: props.hostKey,
          sessionId,
          enabled: true,
          onNotice,
        }),
      }),
      {
        initialProps: { hostKey: 'remote:host-a', disconnected: false, recovery: 0 },
        wrapper: ({ children }) => wrapperFor(children),
      },
    )

    act(() => result.current.wb.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.wb.changedLoading).toBe(false))
    expect(result.current.wb.open).toBe(true)

    // R06: immediate cachePatch on successful sendReviewFeedback.
    await act(async () => {
      const ok = await result.current.wb.sendReviewFeedback({ note: 'Ship it' })
      expect(ok).toBe(true)
    })
    expect(onCacheConversationPatch).toHaveBeenCalledWith(returnedPatch)

    // R05: UNCERTAIN reject refreshes once and never blind-retries.
    const callsBeforeReject = readWorkingTreeDiff.mock.calls.length
    await act(async () => {
      const ok = await result.current.wb.rejectChange({
        sessionId,
        scope: 'uncommitted',
        scopeKey: `uncommitted:${'1'.repeat(40)}`,
        path: 'src/a.ts',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: null,
        expectedLiveSha256: 'a'.repeat(64),
      })
      expect(ok).toBe(false)
    })
    expect(rejectWorkspaceHunk).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(readWorkingTreeDiff.mock.calls.length).toBeGreaterThan(callsBeforeReject),
    )

    // R05: Disconnecting blocks mutations without closing workbench; reconnect refreshes.
    const callsBeforeDisconnect = readWorkingTreeDiff.mock.calls.length
    rerender({ hostKey: 'remote:host-a', disconnected: true, recovery: 0 })
    expect(result.current.wb.open).toBe(true)
    expect(result.current.wb.remoteDisconnected).toBe(true)
    await act(async () => {
      expect(await result.current.wb.sendReviewFeedback({ note: 'Offline note' })).toBe(false)
    })
    expect(sendConversationMessage).toHaveBeenCalledTimes(1)

    rerender({ hostKey: 'remote:host-a', disconnected: false, recovery: 1 })
    await waitFor(() =>
      expect(readWorkingTreeDiff.mock.calls.length).toBeGreaterThan(callsBeforeDisconnect),
    )

    // R04: Switching activeHostKey closes previous host's workbench immediately for the same sessionId.
    rerender({ hostKey: 'remote:host-b', disconnected: false, recovery: 1 })
    expect(result.current.wb.open).toBe(false)
    expect(result.current.trail.activeTrail).toBeUndefined()
  })

  it('S2-F1: CONFLICT lookupPath retry runs exactly twice for null misses and failed retries', async () => {
    const sessionId = '77777777-7777-4777-8777-777777777777'
    const expiredSnap = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const freshSnap = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    let retryMode: 'miss' | 'busy' = 'miss'
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async (input) => {
        if (!input.lookupPath || input.lookupPath === 'src/offpage-after-miss.ts') {
          return {
            ok: true,
            value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')], {
              snapshotId: expiredSnap,
              completeness: 'truncated',
            }),
          }
        }
        if (input.snapshotId === expiredSnap) {
          return {
            ok: false,
            error: { code: 'CONFLICT', message: 'Diff snapshot expired.' },
          }
        }
        if (retryMode === 'busy') {
          return {
            ok: false,
            error: { code: 'WORKSPACE_BUSY', message: 'Busy' },
          }
        }
        return {
          ok: true,
          value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')], {
            snapshotId: freshSnap,
            completeness: 'truncated',
            lookedUpFile: null,
          }),
        }
      },
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: `uncommitted:${'1'.repeat(40)}`,
          decisions: [],
        },
      }),
    )
    vi.stubGlobal('pact', { readWorkingTreeDiff, listCodeReviewDecisions })

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-1',
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      { wrapper: ({ children }) => wrapperFor(children) },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.changedLoading).toBe(false))

    readWorkingTreeDiff.mockClear()
    act(() => result.current.openFile('src/unchanged.ts'))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2))
    await act(async () => {
      await Promise.resolve()
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2)

    readWorkingTreeDiff.mockClear()
    act(() => result.current.openFile('src/offpage-after-miss.ts'))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))
    expect(readWorkingTreeDiff).toHaveBeenCalledWith({
      sessionId,
      snapshotId: freshSnap,
      lookupPath: 'src/offpage-after-miss.ts',
    })

    // Refresh to get expiredSnap again, then return WORKSPACE_BUSY on retry.
    retryMode = 'busy'
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.changedLoading).toBe(false))
    readWorkingTreeDiff.mockClear()
    act(() => result.current.openFile('src/unchanged-busy.ts'))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2))
    await act(async () => {
      await Promise.resolve()
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2)

    readWorkingTreeDiff.mockClear()
    act(() => result.current.openFile('src/offpage-after-busy.ts'))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))
    expect(readWorkingTreeDiff).toHaveBeenCalledWith({
      sessionId,
      lookupPath: 'src/offpage-after-busy.ts',
    })
  })

  it('S2-F2: aborts listCodeReviewDecisions follow-up when host switches mid-readSessionDiff', async () => {
    const sessionId = '88888888-8888-4888-8888-888888888888'
    let resolveHostADiff:
      | ((value: Awaited<ReturnType<NonNullable<DesktopBridge['readSessionDiff']>>>) => void)
      | undefined
    const readSessionDiff = vi.fn<NonNullable<DesktopBridge['readSessionDiff']>>(
      () =>
        new Promise((resolve) => {
          resolveHostADiff = resolve
        }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: 'baseline:22222222-2222-4222-8222-222222222222',
          decisions: [],
        },
      }),
    )
    vi.stubGlobal('pact', { readSessionDiff, listCodeReviewDecisions })

    const { result, rerender } = renderHook(
      (props: { hostKey: string }) =>
        useCodeReviewWorkbench({
          activeHostKey: props.hostKey,
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      {
        initialProps: { hostKey: 'remote:host-a' },
        wrapper: ({ children }) => wrapperFor(children),
      },
    )

    act(() => result.current.openWorkbench({ initialScope: 'session' }))
    await waitFor(() => expect(readSessionDiff).toHaveBeenCalledTimes(1))

    rerender({ hostKey: 'remote:host-b' })
    expect(result.current.open).toBe(false)

    await act(async () => {
      resolveHostADiff?.({
        ok: true,
        value: makeSessionPage(sessionId, [makeFile('src/a.ts')]),
      })
      await Promise.resolve()
    })
    expect(listCodeReviewDecisions).not.toHaveBeenCalled()
  })

  it('S2-F3: two-step remote reconnect triggers exactly +1 diff RPC and +1 readCodeTrail RPC', async () => {
    const sessionId = '99999999-9999-4999-8999-999999999999'
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async () => ({
        ok: true,
        value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')]),
      }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: `uncommitted:${'1'.repeat(40)}`,
          decisions: [],
        },
      }),
    )
    const trailId = '12121212-1212-4212-8212-121212121212'
    const readCodeTrail = vi.fn<NonNullable<DesktopBridge['readCodeTrail']>>(async () => ({
      ok: true,
      value: {
        trail: {
          trailId,
          segmentOrdinal: 0,
          title: 'Trail',
          mode: 'changes',
          scope: 'uncommitted',
          createdAt: new Date().toISOString(),
          steps: [
            {
              stepId: '34343434-3434-4434-8434-343434343434',
              title: 'Step 1',
              body: 'Note',
              filePath: 'src/a.ts',
              startLine: 1,
              endLine: 1,
              viewMode: 'diff',
              contentHash: 'a'.repeat(64),
            },
          ],
        },
        threads: [],
        hasOlder: false,
      },
    }))
    vi.stubGlobal('pact', { readWorkingTreeDiff, listCodeReviewDecisions, readCodeTrail })

    const { result, rerender } = renderHook(
      (props: { disconnected: boolean; recovery: number }) => ({
        wb: useCodeReviewWorkbench({
          activeHostKey: 'remote:host-a',
          remoteDisconnected: props.disconnected,
          recoveryGeneration: props.recovery,
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
        trail: useCodeTrail({
          activeHostKey: 'remote:host-a',
          sessionId,
          enabled: true,
          refreshPaused: props.disconnected,
          refreshSignal: `0::${props.recovery}`,
          onNotice: vi.fn<(msg: string) => void>(),
        }),
      }),
      {
        initialProps: { disconnected: false, recovery: 0 },
        wrapper: ({ children }) => wrapperFor(children),
      },
    )

    act(() => result.current.wb.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.wb.changedLoading).toBe(false))
    await act(async () => {
      await result.current.trail.openTrail({ trailId })
    })
    readWorkingTreeDiff.mockClear()
    readCodeTrail.mockClear()

    rerender({ disconnected: true, recovery: 0 })
    // Commit 1: connectionState flipped to connected, recoveryGeneration not bumped yet.
    rerender({ disconnected: false, recovery: 0 })
    await act(async () => {
      await Promise.resolve()
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(0)
    expect(readCodeTrail).toHaveBeenCalledTimes(0)

    // Commit 2: recoveryGeneration advances 0 -> 1.
    rerender({ disconnected: false, recovery: 1 })
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(readCodeTrail).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1)
    expect(readCodeTrail).toHaveBeenCalledTimes(1)
  })

  it('S2-F4: keeps changedLoading false and preserves files when disconnected actions are invoked', async () => {
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async () => ({
        ok: true,
        value: makeWorkingTreePage(sessionId, [makeFile('src/keep.ts')]),
      }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: `uncommitted:${'1'.repeat(40)}`,
          decisions: [],
        },
      }),
    )
    vi.stubGlobal('pact', { readWorkingTreeDiff, listCodeReviewDecisions })

    const { result, rerender } = renderHook(
      (props: { disconnected: boolean }) =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-a',
          remoteDisconnected: props.disconnected,
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      {
        initialProps: { disconnected: false },
        wrapper: ({ children }) => wrapperFor(children),
      },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.changedLoading).toBe(false))
    expect(result.current.changedFiles.map((f) => f.path)).toEqual(['src/keep.ts'])

    readWorkingTreeDiff.mockClear()
    rerender({ disconnected: true })
    act(() => {
      result.current.refresh()
      result.current.setScope('session')
    })
    expect(result.current.changedLoading).toBe(false)
    expect(result.current.scope).toBe('uncommitted')
    expect(result.current.changedFiles.map((f) => f.path)).toEqual(['src/keep.ts'])
    expect(readWorkingTreeDiff).not.toHaveBeenCalled()
  })

  it('S2-F5: UNCERTAIN sendReviewFeedback on directory project refreshes conversation and draft counts once', async () => {
    const sessionId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
    const onRefreshConversation = vi.fn<() => void>()
    const sendConversationMessage = vi.fn<NonNullable<DesktopBridge['sendConversationMessage']>>(
      async () => ({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Timed out waiting for host ack.' },
      }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeKey: 'uncommitted:unborn',
          decisions: [],
          unqueuedDraftCounts: { total: 1, file: 1, chat: 0 },
        },
      }),
    )
    vi.stubGlobal('pact', { sendConversationMessage, listCodeReviewDecisions })

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-a',
          onRefreshConversation,
          sessionId,
          projectId: 'p1',
          projectKind: 'directory',
          enabled: true,
          draftComments: [],
          commentsRevision: 1,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      { wrapper: ({ children }) => wrapperFor(children) },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(listCodeReviewDecisions).toHaveBeenCalledTimes(1))
    listCodeReviewDecisions.mockClear()

    await act(async () => {
      expect(await result.current.sendReviewFeedback({ note: 'Directory feedback' })).toBe(false)
    })
    expect(sendConversationMessage).toHaveBeenCalledTimes(1)
    expect(onRefreshConversation).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(listCodeReviewDecisions).toHaveBeenCalledTimes(1))
  })

  it('AX-F5: CONFLICT lookupPath retry atomically updates Page-1 snapshot and scopeKey, and failed lookups are not permanently cached', async () => {
    const sessionId = 'cccccccc-1111-4222-8333-444444444444'
    const snap1 = '11111111-2222-4333-8444-555555555555'
    const snap2 = '66666666-7777-4888-8999-000000000000'
    const oldHead = '1'.repeat(40)
    const newHead = '2'.repeat(40)
    let failRetry = false
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async (input) => {
        if (!input.lookupPath) {
          return {
            ok: true,
            value: makeWorkingTreePage(sessionId, [makeFile('src/old.ts')], {
              snapshotId: snap1,
              headCommitOid: oldHead,
              fileCount: 2,
              nextPath: 'src/old.ts',
              completeness: 'complete',
            }),
          }
        }
        if (failRetry) {
          return { ok: false, error: { code: 'WORKSPACE_BUSY', message: 'Busy' } }
        }
        if (input.snapshotId === snap1) {
          return { ok: false, error: { code: 'CONFLICT', message: 'Expired snapshot.' } }
        }
        return {
          ok: true,
          value: makeWorkingTreePage(
            sessionId,
            [makeFile('src/new-first.ts'), makeFile('src/new-second.ts')],
            {
              snapshotId: snap2,
              headCommitOid: newHead,
              fileCount: 3,
              nextPath: 'src/new-second.ts',
              completeness: 'complete',
              lookedUpFile: makeFile(input.lookupPath, 'd'),
            },
          ),
        }
      },
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async ({ scopeKey }) => ({
        ok: true,
        value: { sessionId, scopeKey, decisions: [] },
      }),
    )
    vi.stubGlobal('pact', { readWorkingTreeDiff, listCodeReviewDecisions })

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-a',
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      { wrapper: ({ children }) => wrapperFor(children) },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.changedLoading).toBe(false))
    expect(result.current.scopeKey).toBe(`uncommitted:${oldHead}`)

    // Atomic replacement of files, totalChangedCount, scopeKey, and decisions on CONFLICT retry.
    listCodeReviewDecisions.mockClear()
    act(() => result.current.openFile('src/target.ts'))
    await waitFor(() => expect(result.current.scopeKey).toBe(`uncommitted:${newHead}`))
    expect(result.current.changedFiles.map((f) => f.path)).toEqual([
      'src/new-first.ts',
      'src/new-second.ts',
    ])
    expect(result.current.totalChangedCount).toBe(3)
    expect(result.current.lookedUpFilesByPath?.has('src/target.ts')).toBe(true)
    expect(listCodeReviewDecisions).toHaveBeenCalledWith({
      sessionId,
      scopeKey: `uncommitted:${newHead}`,
    })

    // Failed lookup is not permanently cached -> explicit navigation away and back retries.
    failRetry = true
    readWorkingTreeDiff.mockClear()
    act(() => result.current.openFile('src/busy-retry.ts'))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))
    failRetry = false
    act(() => result.current.openFile('src/new-first.ts'))
    act(() => result.current.openFile('src/busy-retry.ts'))
    await waitFor(() =>
      expect(result.current.lookedUpFilesByPath?.has('src/busy-retry.ts')).toBe(true),
    )
  })

  it('AX-F6: clears pendingOverlapReject and notifies once when rejectChange returns UNCERTAIN after disconnect bumps loadEpoch', async () => {
    const sessionId = 'dddddddd-1111-4222-8333-444444444444'
    const onNotice = vi.fn<(msg: string) => void>()
    let rejectPendingHunk:
      | ((res: Awaited<ReturnType<NonNullable<DesktopBridge['rejectWorkspaceHunk']>>>) => void)
      | undefined
    const rejectWorkspaceHunk = vi.fn<NonNullable<DesktopBridge['rejectWorkspaceHunk']>>(
      async (input) => {
        if (!input.expectedCommentsRevision) {
          return {
            ok: true,
            value: {
              status: 'confirm_comment_discard',
              path: 'src/a.ts',
              commentsRevision: 3,
              overlappingDraftCommentIds: ['99999999-8888-4777-8666-555555555555'],
              overlappingComments: [
                {
                  id: '99999999-8888-4777-8666-555555555555',
                  startLine: 1,
                  endLine: 2,
                  bodyPreview: 'Keep this',
                },
              ],
            },
          }
        }
        return await new Promise((resolve) => {
          rejectPendingHunk = resolve
        })
      },
    )
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      async () => ({
        ok: true,
        value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')]),
      }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: { sessionId, scopeKey: `uncommitted:${'1'.repeat(40)}`, decisions: [] },
      }),
    )
    vi.stubGlobal('pact', { rejectWorkspaceHunk, readWorkingTreeDiff, listCodeReviewDecisions })

    const { result, rerender } = renderHook(
      (props: { disconnected: boolean; recovery: number }) =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-a',
          remoteDisconnected: props.disconnected,
          recoveryGeneration: props.recovery,
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 3,
          onNotice,
          onToast: vi.fn<(msg: string) => void>(),
        }),
      {
        initialProps: { disconnected: false, recovery: 0 },
        wrapper: ({ children }) => wrapperFor(children),
      },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(result.current.changedLoading).toBe(false))

    await act(async () => {
      await result.current.rejectChange({
        sessionId,
        scope: 'uncommitted',
        scopeKey: `uncommitted:${'1'.repeat(40)}`,
        path: 'src/a.ts',
        wholeFile: true,
        origStartLine: 1,
        origLineCount: 0,
        modStartLine: 1,
        modLineCount: 0,
        expectedBeforeSha256: null,
        expectedLiveSha256: 'a'.repeat(64),
      })
    })
    expect(result.current.pendingOverlapReject?.request.path).toBe('src/a.ts')

    let confirmPromise!: Promise<boolean>
    act(() => {
      confirmPromise = result.current.confirmOverlapReject()
    })
    // Disconnect publishes before UNCERTAIN rejects the in-flight RPC.
    rerender({ disconnected: true, recovery: 0 })
    await act(async () => {
      rejectPendingHunk?.({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Host disconnected during reject.' },
      })
      expect(await confirmPromise).toBe(false)
    })
    expect(result.current.pendingOverlapReject).toBeUndefined()
    expect(onNotice).toHaveBeenCalledWith('Host disconnected during reject.')
    expect(rejectWorkspaceHunk).toHaveBeenCalledTimes(2)
  })

  it('AX-F7: latches reconnect recovery across mid-load disconnect so two-stage reconnect performs exactly one read', async () => {
    const sessionId = 'eeeeeeee-1111-4222-8333-444444444444'
    let resolveInitialDiff:
      | ((res: Awaited<ReturnType<NonNullable<DesktopBridge['readWorkingTreeDiff']>>>) => void)
      | undefined
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>(
      () =>
        new Promise((resolve) => {
          resolveInitialDiff = resolve
        }),
    )
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true,
        value: { sessionId, scopeKey: `uncommitted:${'1'.repeat(40)}`, decisions: [] },
      }),
    )
    vi.stubGlobal('pact', { readWorkingTreeDiff, listCodeReviewDecisions })

    const { result, rerender } = renderHook(
      (props: { disconnected: boolean; recovery: number }) =>
        useCodeReviewWorkbench({
          activeHostKey: 'remote:host-a',
          remoteDisconnected: props.disconnected,
          recoveryGeneration: props.recovery,
          sessionId,
          projectId: 'p1',
          projectKind: 'git',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<(msg: string) => void>(),
          onToast: vi.fn<(msg: string) => void>(),
        }),
      {
        initialProps: { disconnected: false, recovery: 0 },
        wrapper: ({ children }) => wrapperFor(children),
      },
    )

    act(() => result.current.openWorkbench({ initialScope: 'uncommitted' }))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))

    // Disconnect while initial Page-1 diff is still in flight.
    rerender({ disconnected: true, recovery: 0 })
    readWorkingTreeDiff.mockClear()

    // Commit 1: connected flips true, recoveryGeneration has not incremented yet -> latched, 0 RPCs.
    rerender({ disconnected: false, recovery: 0 })
    await act(async () => {
      await Promise.resolve()
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(0)
    expect(result.current.remoteDisconnected).toBe(true)

    // Commit 2: recoveryGeneration increments -> exact 1 recovery read.
    rerender({ disconnected: false, recovery: 1 })
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1))
    await act(async () => {
      resolveInitialDiff?.({
        ok: true,
        value: makeWorkingTreePage(sessionId, [makeFile('src/a.ts')]),
      })
      await Promise.resolve()
    })
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1)
    expect(result.current.remoteDisconnected).toBe(false)
  })
})
