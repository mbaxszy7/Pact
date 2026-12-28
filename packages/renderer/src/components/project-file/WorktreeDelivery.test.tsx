// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, RpcResult, WorktreeDeliveryStatus } from '@pact/contracts'

import {
  summarizeWorktreeDeliveryAction,
  WorktreeDeliveryBar,
  type WorktreeDeliveryModalMode,
} from './WorktreeDeliveryBar'
import { useWorktreeDelivery, WorktreeDeliveryModal } from './WorktreeDeliveryModals'

const showDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  for (const [name, descriptor] of [
    ['showModal', showDescriptor],
    ['close', closeDescriptor],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

function makeStatus(overrides: Partial<WorktreeDeliveryStatus> = {}): WorktreeDeliveryStatus {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    worktreeId: '22222222-2222-4222-8222-222222222222',
    branchName: 'feat/delivery',
    baseRef: 'dev',
    worktreePath: '/storage/worktrees/demo/wt-1',
    worktreeStatus: 'active',
    dirtyFileCount: 0,
    modifiedCount: 0,
    addedCount: 0,
    deletedCount: 0,
    aheadCommitCount: 0,
    behindCommitCount: 0,
    worktreeHeadOid: 'a'.repeat(40),
    baseHeadOid: 'b'.repeat(40),
    mainCurrentBranch: 'dev',
    mainDetachedCommit: null,
    mainDirtyFileCount: 0,
    authorConfigured: true,
    authorName: 'Pact Dev',
    authorEmail: 'dev@pact.local',
    mergeState: 'none',
    preMergeBaseOid: null,
    mergedCommitOid: null,
    mergedAt: null,
    canCommit: false,
    commitBlockReason: 'There are no uncommitted changes in this worktree.',
    canSquashMerge: false,
    mergeBlockCode: 'nothing_to_merge',
    mergeBlockReason: 'No new commits ahead of dev.',
    conflictPaths: [],
    canUndoMerge: false,
    undoBlockReason: null,
    defaultCommitMessage: 'Implement delivery loop',
    ...overrides,
  }
}

describe('WorktreeDeliveryBar', () => {
  it('renders loading, hidden missing, dirty, ready (dynamic baseRef), merged, and clean states', () => {
    const onOpenModal = vi.fn<(mode: WorktreeDeliveryModalMode) => void>()
    const onArchiveAndClean = vi.fn<() => void>()

    // Empty when not loading and no status
    const view = render(
      <WorktreeDeliveryBar
        status={undefined}
        loading={false}
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    expect(view.container.firstChild).toBeNull()

    // Loading spinner strip
    view.rerender(
      <WorktreeDeliveryBar
        status={undefined}
        loading
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    expect(screen.getByText('Checking worktree branch status…')).not.toBeNull()

    // Missing worktree returns null
    view.rerender(
      <WorktreeDeliveryBar
        status={makeStatus({ worktreeStatus: 'missing' })}
        loading={false}
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    expect(view.container.firstChild).toBeNull()

    // Dirty state
    const dirtyStatus = makeStatus({
      dirtyFileCount: 3,
      modifiedCount: 2,
      addedCount: 1,
      canCommit: true,
      commitBlockReason: null,
      canUndoMerge: true,
      preMergeBaseOid: 'c'.repeat(40),
      mergedCommitOid: 'd'.repeat(40),
    })
    expect(summarizeWorktreeDeliveryAction(dirtyStatus)).toEqual({
      kind: 'dirty',
      popoverLabel: 'Commit changes…',
      popoverBadge: '3 files',
      popoverAction: 'commit',
    })
    view.rerender(
      <WorktreeDeliveryBar
        status={dirtyStatus}
        loading={false}
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    expect(screen.getByText('3 uncommitted')).not.toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Squash merge' }).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Commit…' }))
    expect(onOpenModal).toHaveBeenLastCalledWith('commit')
    fireEvent.click(screen.getByRole('button', { name: 'Undo merge' }))
    expect(onOpenModal).toHaveBeenLastCalledWith('undo')

    // Ready state with dynamic non-dev baseRef
    const readyStatus = makeStatus({
      baseRef: 'release/v2',
      aheadCommitCount: 2,
      canSquashMerge: true,
      mergeBlockCode: null,
      mergeBlockReason: null,
    })
    expect(summarizeWorktreeDeliveryAction(readyStatus)).toEqual({
      kind: 'ready',
      popoverLabel: 'Squash merge to release/v2…',
      popoverBadge: '2 commits',
      popoverAction: 'merge',
    })
    view.rerender(
      <WorktreeDeliveryBar
        status={readyStatus}
        loading={false}
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Squash merge to release/v2…' }))
    expect(onOpenModal).toHaveBeenLastCalledWith('merge')

    // Merged state
    const mergedStatus = makeStatus({
      baseRef: 'release/v2',
      mergeState: 'merged_undoable',
      preMergeBaseOid: '1'.repeat(40),
      mergedCommitOid: '9abcdef'.padEnd(40, '0'),
      canUndoMerge: true,
    })
    view.rerender(
      <WorktreeDeliveryBar
        status={mergedStatus}
        loading={false}
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    expect(screen.getByText('9abcdef')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Archive & clean' }))
    expect(onArchiveAndClean).toHaveBeenCalledOnce()

    // Clean state
    const cleanStatus = makeStatus()
    expect(summarizeWorktreeDeliveryAction(cleanStatus).kind).toBe('clean')
    view.rerender(
      <WorktreeDeliveryBar
        status={cleanStatus}
        loading={false}
        onOpenModal={onOpenModal}
        onArchiveAndClean={onArchiveAndClean}
      />,
    )
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('WorktreeDeliveryModal & useWorktreeDelivery', () => {
  it('submits expectedWorktreeId/expectedWorktreeHeadOid and disables primary CTA while loading', async () => {
    const dirtyStatus = makeStatus({
      dirtyFileCount: 2,
      modifiedCount: 1,
      addedCount: 1,
      canCommit: true,
      commitBlockReason: null,
    })
    const postCommitStatus = makeStatus({
      worktreeHeadOid: 'f'.repeat(40),
      aheadCommitCount: 1,
      canSquashMerge: true,
      mergeBlockCode: null,
      mergeBlockReason: null,
    })
    const commitWorktree = vi.fn<NonNullable<DesktopBridge['commitWorktree']>>(async () => ({
      ok: true,
      value: {
        commitOid: 'f'.repeat(40),
        branchName: dirtyStatus.branchName,
        status: postCommitStatus,
      },
    }))
    vi.stubGlobal('pact', { commitWorktree })

    const onClose = vi.fn<() => void>()
    const onCompleted = vi.fn<(next: WorktreeDeliveryStatus) => void>()
    const onRefresh = vi.fn<() => Promise<WorktreeDeliveryStatus | undefined>>(
      async () => dirtyStatus,
    )

    // Primary button must be disabled while loading === true
    const view = render(
      <WorktreeDeliveryModal
        sessionId={dirtyStatus.sessionId}
        mode="commit"
        status={dirtyStatus}
        loading
        onClose={onClose}
        onRefresh={onRefresh}
        onCompleted={onCompleted}
      />,
    )
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Commit changes' }).disabled).toBe(
      true,
    )

    view.rerender(
      <WorktreeDeliveryModal
        sessionId={dirtyStatus.sessionId}
        mode="commit"
        status={dirtyStatus}
        loading={false}
        onClose={onClose}
        onRefresh={onRefresh}
        onCompleted={onCompleted}
      />,
    )
    const submitBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Commit changes' })
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(commitWorktree).toHaveBeenCalledWith({
        sessionId: dirtyStatus.sessionId,
        message: 'Implement delivery loop',
        expectedWorktreeId: dirtyStatus.worktreeId,
        expectedWorktreeHeadOid: dirtyStatus.worktreeHeadOid,
      })
    })
    expect(onCompleted).toHaveBeenCalledWith(postCommitStatus)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('renders conflict paths in zero-write conflict mode and submits squash merge & undo with expected OIDs', async () => {
    const conflictStatus = makeStatus({
      baseRef: 'main',
      aheadCommitCount: 1,
      canSquashMerge: false,
      mergeBlockCode: 'conflicts',
      mergeBlockReason: 'Merge conflicts in 1 file. No files were modified.',
      conflictPaths: ['src/shared.ts'],
    })
    const onOpenTerminal = vi.fn<() => void>()
    const onClose = vi.fn<() => void>()
    const onCompleted = vi.fn<(next: WorktreeDeliveryStatus) => void>()
    const onRefresh = vi.fn<() => Promise<WorktreeDeliveryStatus | undefined>>(
      async () => undefined,
    )

    const view = render(
      <WorktreeDeliveryModal
        sessionId={conflictStatus.sessionId}
        mode="merge"
        status={conflictStatus}
        loading={false}
        onClose={onClose}
        onRefresh={onRefresh}
        onCompleted={onCompleted}
        onOpenTerminal={onOpenTerminal}
      />,
    )
    expect(screen.getByText('src/shared.ts')).not.toBeNull()
    expect(screen.getByText(/Conflicts in 1 file \(no files were touched\)/)).not.toBeNull()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Squash merge into main' }).disabled,
    ).toBe(true)

    // Switch to clean ready merge modal and verify squashMergeWorktree call
    const readyStatus = makeStatus({
      baseRef: 'main',
      aheadCommitCount: 1,
      behindCommitCount: 2,
      canSquashMerge: true,
      mergeBlockCode: null,
      mergeBlockReason: null,
    })
    const mergedStatus = makeStatus({
      baseRef: 'main',
      mergeState: 'merged_undoable',
      preMergeBaseOid: readyStatus.baseHeadOid,
      mergedCommitOid: 'e'.repeat(40),
      canUndoMerge: true,
    })
    const squashMergeWorktree = vi.fn<NonNullable<DesktopBridge['squashMergeWorktree']>>(
      async () => ({
        ok: true,
        value: {
          preMergeBaseOid: readyStatus.baseHeadOid!,
          mergedCommitOid: 'e'.repeat(40),
          baseRef: 'main',
          branchName: readyStatus.branchName,
          status: mergedStatus,
        },
      }),
    )
    const undoWorktreeMerge = vi.fn<NonNullable<DesktopBridge['undoWorktreeMerge']>>(async () => ({
      ok: true,
      value: {
        restoredBaseOid: readyStatus.baseHeadOid!,
        baseRef: 'main',
        status: readyStatus,
      },
    }))
    vi.stubGlobal('pact', { squashMergeWorktree, undoWorktreeMerge })

    view.rerender(
      <WorktreeDeliveryModal
        sessionId={readyStatus.sessionId}
        mode="merge"
        status={readyStatus}
        loading={false}
        onClose={onClose}
        onRefresh={onRefresh}
        onCompleted={onCompleted}
      />,
    )
    expect(screen.getByText(/2 commits behind handled cleanly via three-way merge/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Squash merge into main' }))
    await waitFor(() => {
      expect(squashMergeWorktree).toHaveBeenCalledWith({
        sessionId: readyStatus.sessionId,
        message: 'Implement delivery loop',
        expectedWorktreeId: readyStatus.worktreeId,
        expectedWorktreeHeadOid: readyStatus.worktreeHeadOid,
        expectedBaseOid: readyStatus.baseHeadOid,
      })
    })

    // Undo modal
    view.rerender(
      <WorktreeDeliveryModal
        sessionId={mergedStatus.sessionId}
        mode="undo"
        status={mergedStatus}
        loading={false}
        onClose={onClose}
        onRefresh={onRefresh}
        onCompleted={onCompleted}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Undo merge' }))
    await waitFor(() => {
      expect(undoWorktreeMerge).toHaveBeenCalledWith({
        sessionId: mergedStatus.sessionId,
        expectedWorktreeId: mergedStatus.worktreeId,
        expectedMergedCommitOid: mergedStatus.mergedCommitOid,
      })
    })
  })

  it('drops slow in-flight inspectWorktreeDelivery responses that resolve after acceptStatus', async () => {
    let resolveInspect: ((value: RpcResult<WorktreeDeliveryStatus>) => void) | undefined
    const inspectWorktreeDelivery = vi.fn<NonNullable<DesktopBridge['inspectWorktreeDelivery']>>(
      () =>
        new Promise((resolve) => {
          resolveInspect = resolve
        }),
    )
    vi.stubGlobal('pact', { inspectWorktreeDelivery })

    const staleStatus = makeStatus({ dirtyFileCount: 5, canCommit: true })
    const freshStatus = makeStatus({
      dirtyFileCount: 0,
      mergeState: 'merged_undoable',
      mergedCommitOid: 'e'.repeat(40),
      preMergeBaseOid: 'b'.repeat(40),
      canUndoMerge: true,
    })

    function Harness() {
      const controller = useWorktreeDelivery({
        sessionId: freshStatus.sessionId,
        enabled: true,
        refreshKey: 'rev-1',
      })
      return (
        <div>
          <div data-testid="state">
            {controller.status
              ? `${controller.status.mergeState}:${controller.status.dirtyFileCount}`
              : 'none'}
          </div>
          <button type="button" onClick={() => controller.acceptStatus(freshStatus)}>
            Accept fresh
          </button>
        </div>
      )
    }

    render(<Harness />)
    await waitFor(() => {
      expect(inspectWorktreeDelivery).toHaveBeenCalledOnce()
    })

    // Mutation completes and calls acceptStatus while the earlier inspect is still in flight
    fireEvent.click(screen.getByRole('button', { name: 'Accept fresh' }))
    expect(screen.getByTestId('state').textContent).toBe('merged_undoable:0')

    // Now the stale inspect resolves — must NOT overwrite freshStatus!
    await act(async () => {
      resolveInspect?.({ ok: true, value: staleStatus })
      await Promise.resolve()
    })
    expect(screen.getByTestId('state').textContent).toBe('merged_undoable:0')
  })

  it('coalesces concurrent refreshes (single-flight + 1 trailing), clears stale clean status on timeout, and recovers on retry', async () => {
    const cleanStatus = makeStatus({ dirtyFileCount: 0, aheadCommitCount: 0, canCommit: false })
    const dirtyStatus = makeStatus({ dirtyFileCount: 3, canCommit: true })
    const secondInspect = Promise.withResolvers<RpcResult<WorktreeDeliveryStatus>>()
    const inspectWorktreeDelivery = vi
      .fn<NonNullable<DesktopBridge['inspectWorktreeDelivery']>>()
      .mockResolvedValueOnce({ ok: true, value: cleanStatus })
      .mockReturnValueOnce(secondInspect.promise)
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'TIMEOUT', message: 'Git timed out while accessing the repository.' },
      })
      .mockResolvedValueOnce({ ok: true, value: dirtyStatus })
    vi.stubGlobal('pact', { inspectWorktreeDelivery })

    function Harness({ refreshKey, worktreeId }: { refreshKey: string; worktreeId: string }) {
      const controller = useWorktreeDelivery({
        sessionId: cleanStatus.sessionId,
        worktreeId,
        workspaceGeneration: 1,
        enabled: true,
        refreshKey,
      })
      return (
        <div>
          <WorktreeDeliveryBar
            status={controller.status}
            loading={controller.loading}
            error={controller.error}
            onRefresh={() => controller.refresh({ force: true })}
            onOpenModal={controller.openModal}
            onArchiveAndClean={() => undefined}
          />
          <button type="button" onClick={() => void controller.refresh()}>
            Trigger Refresh
          </button>
        </div>
      )
    }

    const view = render(<Harness refreshKey="rev-1" worktreeId={cleanStatus.worktreeId} />)
    await screen.findByText(/Up to date with/i)
    expect(inspectWorktreeDelivery).toHaveBeenCalledTimes(1)

    // Rerender with new refreshKey -> starts 2nd inspect; concurrent refresh() joins same promise (no 3rd RPC yet)
    view.rerender(<Harness refreshKey="rev-2" worktreeId={cleanStatus.worktreeId} />)
    await waitFor(() => expect(inspectWorktreeDelivery).toHaveBeenCalledTimes(2))
    // While clean status is refreshing, bar shows checking instead of claiming Up to date
    expect(screen.getByText('Checking worktree branch status…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Refresh' }))
    expect(inspectWorktreeDelivery).toHaveBeenCalledTimes(2)

    // Rerender with rev-3 while rev-2 is in-flight -> records 1 trailing refresh, executed after rev-2 finishes
    view.rerender(<Harness refreshKey="rev-3" worktreeId={cleanStatus.worktreeId} />)
    expect(inspectWorktreeDelivery).toHaveBeenCalledTimes(2)
    await act(async () => {
      secondInspect.resolve({ ok: true, value: cleanStatus })
      await Promise.resolve()
    })

    // Trailing rev-3 fails with TIMEOUT -> stale clean status MUST be cleared and Retry shown
    await screen.findByText('Git timed out while accessing the repository.')
    expect(screen.queryByText(/Up to date with/i)).toBeNull()

    // Clicking Retry recovers with dirty=3 -> shows Commit button
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('3 uncommitted')
    expect(screen.getByRole('button', { name: 'Commit…' })).toBeTruthy()

    // Switching to another worktreeId immediately invalidates prior status
    view.rerender(<Harness refreshKey="rev-3" worktreeId="99999999-9999-4999-8999-999999999999" />)
    expect(screen.queryByText('3 uncommitted')).toBeNull()
  })
})
