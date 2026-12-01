// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceArchivePreview, WorkspaceArchiveReceipt } from '@pact/contracts'

import { ArchiveConfirmation } from './ArchiveConfirmation'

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
  for (const [name, descriptor] of [
    ['showModal', showDescriptor],
    ['close', closeDescriptor],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

function props() {
  const projectId = crypto.randomUUID()
  const preview: WorkspaceArchivePreview = {
    operationId: crypto.randomUUID(),
    scope: { kind: 'project', projectId },
    projectId,
    title: 'Current Project',
    expiresAt: '2026-10-14T06:00:00.000Z',
    tasks: ['Reply in progress', 'Preparation in progress'].map((title, index) => ({
      sessionId: crypto.randomUUID(),
      title,
      identity: crypto.randomUUID(),
      state: index ? 'preparing' : 'running',
    })),
  }
  return {
    preview,
    busy: false,
    onCancel: vi.fn<() => void>(),
    onConfirm: vi.fn<() => void>(),
    onCheck: vi.fn<() => void>(),
    onReview: vi.fn<() => void>(),
  }
}

describe('Archive confirmation', () => {
  it('focuses Cancel, requires explicit confirmation, and restores the trigger focus', () => {
    const callbacks = props()
    const trigger = document.createElement('button')
    trigger.textContent = 'Archive Project'
    document.body.append(trigger)
    trigger.focus()
    const view = render(<ArchiveConfirmation {...callbacks} />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    expect(
      screen.getByText('Archiving this project will stop its 2 active sessions first.'),
    ).not.toBeNull()
    expect(callbacks.onConfirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Stop and archive' }))
    expect(callbacks.onConfirm).toHaveBeenCalledOnce()
    view.unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('handles Escape as cancellation only before stopping begins', () => {
    const callbacks = props()
    const view = render(<ArchiveConfirmation {...callbacks} />)
    const dialog = screen.getByRole('dialog')
    const cancel = new Event('cancel', { bubbles: false, cancelable: true })
    fireEvent(dialog, cancel)
    expect(cancel.defaultPrevented).toBe(true)
    expect(callbacks.onCancel).toHaveBeenCalledOnce()
    view.rerender(<ArchiveConfirmation {...callbacks} busy />)
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stopping…' }))
    expect(callbacks.onCancel).toHaveBeenCalledOnce()
    expect(callbacks.onConfirm).not.toHaveBeenCalled()
    expect(dialog.getAttribute('aria-busy')).toBe('true')
    for (const button of within(dialog).getAllByRole<HTMLButtonElement>('button'))
      expect(button.disabled).toBe(true)
  })

  it('offers only a status read when the receipt is absent or unresolved', () => {
    const callbacks = props()
    const view = render(
      <ArchiveConfirmation {...callbacks} uncertain error="The result could not be confirmed." />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }))
    expect(callbacks.onCheck).toHaveBeenCalledOnce()
    expect(callbacks.onReview).not.toHaveBeenCalled()
    expect(callbacks.onConfirm).not.toHaveBeenCalled()
    const receipt: WorkspaceArchiveReceipt = {
      preview: callbacks.preview,
      state: 'unresolved',
      tasks: [],
    }
    view.rerender(<ArchiveConfirmation {...callbacks} receipt={receipt} />)
    expect(screen.getByRole('button', { name: 'Check status' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop and archive' })).toBeNull()
  })

  it('shows partial Stop results and asks to review again after a confirmed failure', () => {
    const callbacks = props()
    const receipt: WorkspaceArchiveReceipt = {
      preview: callbacks.preview,
      state: 'not_archived',
      message: 'Not all tasks could be stopped.',
      tasks: callbacks.preview.tasks.map((task, index) => ({
        sessionId: task.sessionId,
        outcome: index ? 'failed' : 'stopped',
      })),
    }
    render(<ArchiveConfirmation {...callbacks} receipt={receipt} />)
    expect(screen.getByText('Stopped')).not.toBeNull()
    expect(screen.getByText('Needs checking')).not.toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(receipt.message)
    expect(screen.getByText(/Already stopped tasks stay stopped/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Review again' }))
    expect(callbacks.onReview).toHaveBeenCalledOnce()
    expect(callbacks.onConfirm).not.toHaveBeenCalled()
  })

  it('does not offer Stop when preflight finds unsupported native ownership', () => {
    const callbacks = props()
    render(
      <ArchiveConfirmation
        {...callbacks}
        preview={{ ...callbacks.preview, blockedReason: 'Check the detached native task first.' }}
      />,
    )
    expect(screen.getByRole('heading', { name: 'Cannot archive yet' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop and archive' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(callbacks.onCancel).toHaveBeenCalledOnce()
    expect(callbacks.onConfirm).not.toHaveBeenCalled()
  })

  it('defaults to Keep worktree on disk and passes explicit remove disposition when selected', () => {
    const callbacks = props()
    const sessionId = crypto.randomUUID()
    const worktreePreview: WorkspaceArchivePreview = {
      operationId: crypto.randomUUID(),
      scope: { kind: 'session', sessionId },
      projectId: callbacks.preview.projectId,
      title: 'Isolated Session',
      expiresAt: '2026-10-14T06:00:00.000Z',
      tasks: [],
      worktree: {
        id: crypto.randomUUID(),
        branchName: 'feat/dirty-worktree',
        baseRef: 'dev',
        canonicalPath: '/storage/worktrees/demo/wt-1',
        status: 'active',
        dirtyFileCount: 2,
        aheadCommitCount: 1,
      },
    }

    render(<ArchiveConfirmation {...callbacks} preview={worktreePreview} />)
    expect(screen.getByRole('heading', { name: 'Archive worktree session?' })).not.toBeNull()
    expect(screen.getByText('2 uncommitted files · 1 unmerged commit ahead of dev')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Archive Session' }))
    expect(callbacks.onConfirm).toHaveBeenLastCalledWith('keep')

    fireEvent.click(screen.getByText('Archive and remove worktree'))
    fireEvent.click(screen.getByRole('button', { name: 'Archive & delete worktree' }))
    expect(callbacks.onConfirm).toHaveBeenLastCalledWith('remove')
  })

  it('pre-selects Remove worktree for cleanly squash-merged sessions and falls back to Keep if dirty or status unavailable', () => {
    const callbacks = props()
    const sessionId = crypto.randomUUID()
    const cleanMergedPreview: WorkspaceArchivePreview = {
      operationId: crypto.randomUUID(),
      scope: { kind: 'session', sessionId },
      projectId: callbacks.preview.projectId,
      title: 'Merged Session',
      expiresAt: '2026-10-14T06:00:00.000Z',
      tasks: [],
      worktree: {
        id: crypto.randomUUID(),
        branchName: 'feat/squash-done',
        baseRef: 'dev',
        canonicalPath: '/storage/worktrees/demo/wt-merged',
        status: 'active',
        dirtyFileCount: 0,
        aheadCommitCount: 1,
        mergedCommitOid: 'abc1234'.padEnd(40, '0'),
      },
    }

    const view = render(
      <ArchiveConfirmation
        {...callbacks}
        preview={cleanMergedPreview}
        defaultWorktreeDisposition="remove"
      />,
    )
    expect(screen.getByText(/Squash-merged into/)).not.toBeNull()
    expect(screen.getByText('abc1234')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Archive & delete worktree' }))
    expect(callbacks.onConfirm).toHaveBeenLastCalledWith('remove')

    // Dirty session with defaultWorktreeDisposition="remove" must fall back safely to 'keep'
    const dirtyMergedPreview: WorkspaceArchivePreview = {
      ...cleanMergedPreview,
      operationId: crypto.randomUUID(),
      worktree: {
        ...cleanMergedPreview.worktree!,
        dirtyFileCount: 1,
      },
    }
    view.rerender(
      <ArchiveConfirmation
        {...callbacks}
        preview={dirtyMergedPreview}
        defaultWorktreeDisposition="remove"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Archive Session' }))
    expect(callbacks.onConfirm).toHaveBeenLastCalledWith('keep')

    // Status unavailable with defaultWorktreeDisposition="remove" must also fall back safely to 'keep'
    const unavailablePreview: WorkspaceArchivePreview = {
      ...cleanMergedPreview,
      operationId: crypto.randomUUID(),
      worktree: {
        ...cleanMergedPreview.worktree!,
        dirtyFileCount: 0,
        statusUnavailableReason: 'Could not inspect Git status.',
      },
    }
    view.rerender(
      <ArchiveConfirmation
        {...callbacks}
        preview={unavailablePreview}
        defaultWorktreeDisposition="remove"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Archive Session' }))
    expect(callbacks.onConfirm).toHaveBeenLastCalledWith('keep')
  })
})
