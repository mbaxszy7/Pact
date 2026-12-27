// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useImperativeHandle } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  workingTreeDiffReadInputSchema,
  type DesktopBridge,
  type SessionDiffPage,
  type WorkingTreeDiffPage,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'

import type {
  CodeCommentSelection,
  DiffHunkState,
  ProjectDiffViewerHandle,
} from './ProjectCodeViewer'

import { CodeReviewEntryContext } from '../code-review/CodeReviewEntryContext'
import { WorkspaceChangesPanel, type WorkspaceChangesPanelState } from './WorkspaceChangesPanel'

const viewerMockState = vi.hoisted(() => ({
  throwInDiff: false,
  mountCount: 0,
  goToHunkCalls: [] as Array<-1 | 1>,
  lastProps: undefined as
    | {
        renderSideBySide?: boolean | undefined
        wordWrap?: boolean | undefined
        ignoreWhitespace?: boolean | undefined
      }
    | undefined,
}))

vi.mock('./ProjectCodeViewer', () => ({
  ProjectCodeViewer: ({ content }: { content: string }) => <pre>{content}</pre>,
  ProjectDiffViewer: ({
    before,
    after,
    renderSideBySide,
    wordWrap,
    ignoreWhitespace,
    viewerRef,
    onHunkStateChange,
    onCreateComment,
  }: {
    before: string
    after: string
    renderSideBySide?: boolean | undefined
    wordWrap?: boolean | undefined
    ignoreWhitespace?: boolean | undefined
    viewerRef?: React.RefObject<ProjectDiffViewerHandle | null> | undefined
    onHunkStateChange?: ((state: DiffHunkState) => void) | undefined
    onCreateComment?: ((selection: CodeCommentSelection) => void) | undefined
  }) => {
    if (viewerMockState.throwInDiff) {
      throw new Error('Simulated Monaco load crash')
    }
    viewerMockState.lastProps = { renderSideBySide, wordWrap, ignoreWhitespace }
    useEffect(() => {
      viewerMockState.mountCount += 1
    }, [])
    useImperativeHandle(
      viewerRef,
      () => ({
        goToHunk: (direction: -1 | 1) => {
          viewerMockState.goToHunkCalls.push(direction)
        },
      }),
      [],
    )
    useEffect(() => {
      onHunkStateChange?.({ currentIndex: 0, total: ignoreWhitespace ? 2 : 3 })
    }, [ignoreWhitespace, onHunkStateChange])
    return (
      <div className="monaco-editor" data-testid="mock-monaco-diff">
        <textarea aria-label="Monaco hidden input" defaultValue="" />
        {onCreateComment ? (
          <button
            type="button"
            data-testid="mock-comment-trigger"
            onClick={() =>
              onCreateComment({
                startLine: 1,
                startColumn: 1,
                endLine: 1,
                endColumn: 8,
                quote: after.split('\n')[0] ?? after,
              })
            }
          >
            Trigger comment
          </button>
        ) : null}
        <pre>
          {before} → {after}
        </pre>
      </div>
    )
  },
}))

vi.mock('./RecordedPatchViewer', () => ({
  RecordedPatchViewer: ({ contents }: { contents: string[] }) => <pre>{contents.join('\n')}</pre>,
}))

beforeEach(() => {
  viewerMockState.throwInDiff = false
  viewerMockState.mountCount = 0
  viewerMockState.goToHunkCalls = []
  viewerMockState.lastProps = undefined
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makeFileChange(path: string, additions = 5, deletions = 2): WorkspaceFileChange {
  return {
    path,
    previousPath: null,
    kind: 'modified',
    before: { hash: 'a'.repeat(64), bytes: 100, mode: 0o100644 },
    after: { hash: 'b'.repeat(64), bytes: 120, mode: 0o100644 },
    additions,
    deletions,
    hidden: false,
    reason: null,
    beforeAvailable: true,
    afterAvailable: true,
    undoStrategy: 'three_way',
  }
}

function makePreview(
  sessionId: string,
  changeSetId: string,
  path: string,
  side: 'before' | 'after',
  content: string,
): WorkspaceChangeFilePreview {
  return {
    status: 'available',
    changeSetId,
    side,
    patchCount: 0,
    file: {
      sessionId,
      relativePath: path,
      absolutePath: `/repo/${path}`,
      content,
      contentHash: (side === 'before' ? 'a' : 'b').repeat(64),
      lineCount: 1,
      updatedAt: '2026-11-30T00:00:00.000Z',
    },
  }
}

function makeSessionDiffFixture() {
  const sessionId = crypto.randomUUID()
  const changeSetId = crypto.randomUUID()
  const baselineCheckpointId = crypto.randomUUID()
  const state: WorkspaceChangesPanelState = {
    sessionId,
    changeSetId,
    path: 'src/a.ts',
    revision: 1,
  }
  const files = [makeFileChange('src/a.ts'), makeFileChange('src/b.ts')]
  const page = (overrides: Partial<SessionDiffPage> = {}): SessionDiffPage => ({
    sessionId,
    baselineCheckpointId,
    headCheckpointId: crypto.randomUUID(),
    target: 'working_tree',
    fileCount: files.length,
    additions: 10,
    deletions: 4,
    files,
    nextPath: null,
    unavailableReason: null,
    ...overrides,
  })
  return { sessionId, changeSetId, baselineCheckpointId, state, files, page }
}

type ReadSessionDiffFn = NonNullable<DesktopBridge['readSessionDiff']>
type ReadSessionDiffFileFn = NonNullable<DesktopBridge['readSessionDiffFile']>

function wrapEntry(
  value: React.ComponentProps<typeof CodeReviewEntryContext.Provider>['value'],
  children: React.ReactNode,
): React.JSX.Element {
  return <CodeReviewEntryContext.Provider value={value}>{children}</CodeReviewEntryContext.Provider>
}

describe('WholeSessionDiffView & WorkspaceChangesPanel Route A guards (High #4, Medium #5/#8, Low #9)', () => {
  it('supports roving tabIndex, arrow key scope switching, ignoreWhitespace count sync, and changesNavigationToken reset (Medium #5, Low #9)', async () => {
    const f = makeSessionDiffFixture()
    const readSessionDiff = vi.fn<ReadSessionDiffFn>(async (input) => ({
      ok: true,
      value: f.page({
        fileCount: input.ignoreWhitespace ? 1 : 2,
        files: input.ignoreWhitespace ? [f.files[0]!] : f.files,
      }),
    }))
    const readSessionDiffFile = vi.fn<ReadSessionDiffFileFn>(async (input) => ({
      ok: true,
      value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
    }))
    const readWorkspaceChangeFile = vi.fn<DesktopBridge['readWorkspaceChangeFile']>(
      async (input) => ({
        ok: true,
        value: makePreview(
          f.sessionId,
          f.changeSetId,
          input.path,
          input.side === 'patch' ? 'after' : input.side,
          `${input.side}-reply`,
        ),
      }),
    )
    const readWorkspaceChanges = vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
      ok: true,
      value: {
        changeSet: {
          id: f.changeSetId,
          runId: crypto.randomUUID(),
          sessionId: f.sessionId,
          projectId: crypto.randomUUID(),
          agentId: 'claude',
          state: 'ready',
          revision: 1,
          fileCount: 2,
          undoableFileCount: 2,
          additions: 10,
          deletions: 4,
          countsAvailable: true,
          undoUnavailableReason: null,
          createdAt: '2026-11-30T00:00:00.000Z',
          finalizedAt: '2026-11-30T00:00:05.000Z',
        },
        files: f.files,
        nextPath: null,
      },
    }))

    vi.stubGlobal('pact', {
      readSessionDiff,
      readSessionDiffFile,
      readWorkspaceChangeFile,
      readWorkspaceChanges,
    })

    const onSelectFile = vi.fn<(path: string) => void>()
    const rendered = render(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onSelectFile={onSelectFile}
        changesNavigationToken={1}
        sessionDiffRefreshToken="0:sig1"
      />,
    )

    await screen.findByText('before-reply → after-reply')
    const replyTab = screen.getByRole('tab', { name: 'This reply' })
    const sessionTab = screen.getByRole('tab', { name: /Whole session/u })

    await waitFor(() => expect(sessionTab.textContent).toContain('2'))
    expect(replyTab.tabIndex).toBe(0)
    expect(sessionTab.tabIndex).toBe(-1)
    expect(replyTab.getAttribute('aria-controls')).toBeTruthy()
    expect(screen.getByRole('tabpanel')).toBeDefined()

    // Toggling Ignore Whitespace passes ignoreWhitespace: true to readSessionDiff count fetch.
    fireEvent.click(screen.getByRole('button', { name: 'Ignore whitespace changes' }))
    await waitFor(() => expect(sessionTab.textContent).toContain('1'))
    expect(readSessionDiff).toHaveBeenLastCalledWith({
      sessionId: f.sessionId,
      target: 'working_tree',
      ignoreWhitespace: true,
    })

    // ArrowRight on This reply tab switches to Whole session and moves focus.
    replyTab.focus()
    fireEvent.keyDown(replyTab, { key: 'ArrowRight' })
    await screen.findByText('before-ws → after-ws')
    expect(sessionTab.getAttribute('aria-selected')).toBe('true')
    expect(sessionTab.tabIndex).toBe(0)
    expect(document.activeElement).toBe(sessionTab)

    // Bumping sessionDiffRefreshToken (e.g., after Undo or new Run) refetches Whole session.
    const callsBeforeRefresh = readSessionDiff.mock.calls.length
    rendered.rerender(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onSelectFile={onSelectFile}
        changesNavigationToken={1}
        sessionDiffRefreshToken="1:sig2"
      />,
    )
    await waitFor(() =>
      expect(readSessionDiff.mock.calls.length).toBeGreaterThan(callsBeforeRefresh),
    )

    // Re-clicking same card / same file increments changesNavigationToken -> resets back to This reply.
    rendered.rerender(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onSelectFile={onSelectFile}
        changesNavigationToken={2}
        sessionDiffRefreshToken="1:sig2"
      />,
    )
    await screen.findByText('before-reply → after-reply')
    expect(replyTab.getAttribute('aria-selected')).toBe('true')
  })

  it('guards shortcuts against [hidden]/[inert]/modal dialog, allows Monaco readonly textarea, prevents double-step, and consumes Escape on drawer (High #4)', async () => {
    const f = makeSessionDiffFixture()
    vi.stubGlobal('pact', {
      readSessionDiff: vi.fn<ReadSessionDiffFn>(async () => ({
        ok: true,
        value: f.page(),
      })),
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(
          f.sessionId,
          f.changeSetId,
          input.path,
          input.side,
          `${input.path}-${input.side}`,
        ),
      })),
      readWorkspaceChangeFile: vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', input.path),
      })),
      readWorkspaceChanges: vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
        ok: true,
        value: {
          changeSet: {
            id: f.changeSetId,
            runId: crypto.randomUUID(),
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'claude',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-11-30T00:00:00.000Z',
            finalizedAt: '2026-11-30T00:00:05.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const { container } = render(
      <div>
        <dialog className="workspace-context-dialog" open>
          <div data-testid="panel-host">
            <WorkspaceChangesPanel
              state={f.state}
              expanded={false}
              onClose={() => undefined}
              onExpandedChange={() => undefined}
            />
          </div>
        </dialog>
        <dialog aria-modal="true" data-testid="modal-dialog" />
        <input aria-label="External input" />
      </div>,
    )

    fireEvent.click(await screen.findByRole('tab', { name: /Whole session/u }))
    await screen.findByText('src/a.ts-before → src/a.ts-after')

    // 1. Inside Monaco readonly textarea: Alt+] switches to src/b.ts and Alt+Down steps hunk once.
    const monacoTextarea = screen.getByLabelText('Monaco hidden input')
    fireEvent.keyDown(monacoTextarea, { key: 'ArrowDown', altKey: true })
    expect(viewerMockState.goToHunkCalls).toEqual([1])

    // 2. If event is already defaultPrevented (e.g., Monaco addAction handled it), window listener skips (no double-step).
    const prevented = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    prevented.preventDefault()
    act(() => {
      monacoTextarea.dispatchEvent(prevented)
    })
    expect(viewerMockState.goToHunkCalls).toEqual([1])

    // 3. Alt+] inside Monaco switches file to src/b.ts.
    fireEvent.keyDown(monacoTextarea, { key: ']', code: 'BracketRight', altKey: true })
    await screen.findByText('src/b.ts-before → src/b.ts-after')

    // 4. Inside regular external <input>: Alt+[ is blocked.
    const externalInput = screen.getByLabelText('External input')
    fireEvent.keyDown(externalInput, { key: '[', code: 'BracketLeft', altKey: true })
    expect(screen.getByText('src/b.ts-before → src/b.ts-after')).toBeDefined()

    // 5. When host is [inert] or an open modal <dialog> exists outside panel: Alt+[ is blocked.
    const host = screen.getByTestId('panel-host')
    host.setAttribute('inert', '')
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', altKey: true })
    expect(screen.getByText('src/b.ts-before → src/b.ts-after')).toBeDefined()
    host.removeAttribute('inert')

    const modalDialog = container.querySelector('[data-testid="modal-dialog"]')
    if (!(modalDialog instanceof HTMLDialogElement)) {
      throw new Error('Expected modal dialog element')
    }
    modalDialog.open = true
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', altKey: true })
    expect(screen.getByText('src/b.ts-before → src/b.ts-after')).toBeDefined()
    modalDialog.open = false

    // 6. Opening file drawer and pressing Escape closes drawer AND marks event.defaultPrevented = true.
    const titleButton = screen.getByRole('button', { name: /b\.ts/u })
    fireEvent.click(titleButton)
    expect(titleButton.getAttribute('aria-expanded')).toBe('true')
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      window.dispatchEvent(escapeEvent)
    })
    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(titleButton.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps page 1 viewport on loadMore failure, shows Retry on temporary_io, and catches Monaco errors with SavedCodeBoundary (Medium #8)', async () => {
    const f = makeSessionDiffFixture()
    let sessionFileCalls = 0
    const readSessionDiff = vi.fn<ReadSessionDiffFn>(async (input) => {
      if (input.afterPath) {
        throw new Error('Network hiccup loading page 2')
      }
      return {
        ok: true,
        value: f.page({ files: [f.files[0]!], nextPath: 'src/a.ts', fileCount: 2 }),
      }
    })
    const readSessionDiffFile = vi.fn<ReadSessionDiffFileFn>(async (input) => {
      sessionFileCalls += 1
      if (sessionFileCalls <= 2) {
        return {
          ok: true,
          value: {
            status: 'unavailable',
            changeSetId: f.changeSetId,
            sessionId: f.sessionId,
            relativePath: input.path,
            side: input.side,
            patchCount: 0,
            reason: 'temporary_io',
          },
        }
      }
      return {
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `ok-${input.side}`),
      }
    })

    vi.stubGlobal('pact', {
      readSessionDiff,
      readSessionDiffFile,
      readWorkspaceChangeFile: vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', 'reply'),
      })),
      readWorkspaceChanges: vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
        ok: true,
        value: {
          changeSet: {
            id: f.changeSetId,
            runId: crypto.randomUUID(),
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'claude',
            state: 'ready',
            revision: 1,
            fileCount: 1,
            undoableFileCount: 1,
            additions: 5,
            deletions: 2,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-11-30T00:00:00.000Z',
            finalizedAt: '2026-11-30T00:00:05.000Z',
          },
          files: [f.files[0]!],
          nextPath: null,
        },
      })),
    })

    const view = render(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
      />,
    )

    fireEvent.click(await screen.findByRole('tab', { name: /Whole session/u }))

    // 1. temporary_io renders Try again button and recovers on click.
    const retryPreviewButton = await screen.findByRole('button', { name: 'Try again' })
    fireEvent.click(retryPreviewButton)
    await screen.findByText('ok-before → ok-after')

    // 2. loadMore() throwing an exception does NOT wipe page 1 viewport and renders Retry in drawer.
    fireEvent.click(screen.getByRole('button', { name: /a\.ts/u }))
    fireEvent.click(await screen.findByRole('button', { name: 'Load more files' }))
    await screen.findByText(/Couldn’t load more files/u)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined()
    expect(screen.getByText('ok-before → ok-after')).toBeDefined()

    // 3. SavedCodeBoundary catches Monaco crash inside WholeSessionDiffView without crashing app.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    viewerMockState.throwInDiff = true
    view.rerender(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        sessionDiffRefreshToken="crash-check"
      />,
    )
    await screen.findByText('Code viewer unavailable')
    consoleErrorSpy.mockRestore()
  })
})

type ReadWorkingTreeDiffFn = NonNullable<DesktopBridge['readWorkingTreeDiff']>
type ReadWorkingTreeDiffFileFn = NonNullable<DesktopBridge['readWorkingTreeDiffFile']>

describe('Uncommitted working tree diff (M3-2 3B guards)', () => {
  it('renders pre-Round-1 Uncommitted panel with HEAD branch and clean working tree state', async () => {
    const sessionId = crypto.randomUUID()
    const projectId = crypto.randomUUID()
    const readWorkingTreeDiff = vi.fn<ReadWorkingTreeDiffFn>(async (input) => {
      workingTreeDiffReadInputSchema.parse(input)
      const page: WorkingTreeDiffPage = {
        sessionId,
        gitSupported: true,
        branchName: 'main',
        headCommitOid: 'a'.repeat(40),
        fileCount: 0,
        additions: 0,
        deletions: 0,
        files: [],
        nextPath: null,
        unavailableReason: null,
      }
      return { ok: true, value: page }
    })
    vi.stubGlobal('pact', { readWorkingTreeDiff })

    render(
      <WorkspaceChangesPanel
        state={undefined}
        sessionId={sessionId}
        projectId={projectId}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
      />,
    )

    const uncommittedTab = screen.getByRole('tab', { name: 'Uncommitted' })
    expect(uncommittedTab.getAttribute('aria-selected')).toBe('true')
    await screen.findByText('Clean working tree')
    expect(screen.getByText('No uncommitted changes on main.')).toBeDefined()
    expect(screen.getByText('HEAD (main)')).toBeDefined()
  })

  it('keeps ProjectDiffViewer mounted across same-hash focus refresh and dismisses stale comment drafts on contentHash change', async () => {
    const sessionId = crypto.randomUUID()
    const projectId = crypto.randomUUID()
    const changeSetId = crypto.randomUUID()
    let nowMs = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)

    let afterHash = 'b'.repeat(64)
    let afterBody = 'after-v1'
    const readWorkingTreeDiff = vi.fn<ReadWorkingTreeDiffFn>(async (input) => {
      workingTreeDiffReadInputSchema.parse(input)
      return {
        ok: true,
        value: {
          sessionId,
          gitSupported: true,
          branchName: 'feat/m3',
          headCommitOid: 'd'.repeat(40),
          fileCount: 1,
          additions: 3,
          deletions: 1,
          files: [
            {
              ...makeFileChange('src/a.ts', 3, 1),
              before: { hash: 'a'.repeat(64), bytes: 100, mode: 0o100644 },
              after: { hash: afterHash, bytes: 120, mode: 0o100644 },
            },
          ],
          nextPath: null,
          unavailableReason: null,
        },
      }
    })
    const readWorkingTreeDiffFile = vi.fn<ReadWorkingTreeDiffFileFn>(async (input) => ({
      ok: true,
      value: {
        ...makePreview(
          sessionId,
          changeSetId,
          input.path,
          input.side,
          input.side === 'before' ? 'before-v1' : afterBody,
        ),
        file: {
          sessionId,
          relativePath: input.path,
          absolutePath: `/repo/${input.path}`,
          content: input.side === 'before' ? 'before-v1' : afterBody,
          contentHash: input.side === 'before' ? 'a'.repeat(64) : afterHash,
          lineCount: 1,
          updatedAt: '2026-12-07T00:00:00.000Z',
        },
      },
    }))
    vi.stubGlobal('pact', { readWorkingTreeDiff, readWorkingTreeDiffFile })

    const { container } = render(
      <WorkspaceChangesPanel
        state={undefined}
        sessionId={sessionId}
        projectId={projectId}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onCreateComment={async () => true}
      />,
    )

    await screen.findByText('before-v1 → after-v1')
    expect(viewerMockState.mountCount).toBe(1)

    // Open an inline Anchored Comment on the Uncommitted diff and type a draft.
    fireEvent.click(screen.getByTestId('mock-comment-trigger'))
    const commentInput = screen.getByLabelText<HTMLTextAreaElement>('Comment')
    fireEvent.change(commentInput, { target: { value: 'Check edge case' } })
    expect(container.querySelector('[data-pact-uncommitted-comment-editor]')).not.toBeNull()

    // Focus refresh after >1.5s throttle with identical hashes keeps Monaco mounted & comment intact.
    nowMs += 2_000
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2))
    expect(viewerMockState.mountCount).toBe(1)
    expect(screen.getByText('before-v1 → after-v1')).toBeDefined()
    expect(screen.getByLabelText<HTMLTextAreaElement>('Comment').value).toBe('Check edge case')

    // Updating after.hash and manually refreshing updates diff and dismisses the stale comment draft.
    afterHash = 'c'.repeat(64)
    afterBody = 'after-v2'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh uncommitted changes' }))
    await screen.findByText('before-v1 → after-v2')
    expect(container.querySelector('[data-pact-uncommitted-comment-editor]')).toBeNull()
  })

  it('skips background readWorkingTreeDiff count fetches while the Uncommitted tab is active', async () => {
    const f = makeSessionDiffFixture()
    const readWorkingTreeDiff = vi.fn<ReadWorkingTreeDiffFn>(async () => ({
      ok: true,
      value: {
        sessionId: f.sessionId,
        gitSupported: true,
        branchName: 'main',
        headCommitOid: 'e'.repeat(40),
        fileCount: 1,
        additions: 5,
        deletions: 2,
        files: [f.files[0]!],
        nextPath: null,
        unavailableReason: null,
      },
    }))
    const readWorkingTreeDiffFile = vi.fn<ReadWorkingTreeDiffFileFn>(async (input) => ({
      ok: true,
      value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-wt`),
    }))
    vi.stubGlobal('pact', {
      readSessionDiff: vi.fn<ReadSessionDiffFn>(async () => ({ ok: true, value: f.page() })),
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
      })),
      readWorkingTreeDiff,
      readWorkingTreeDiffFile,
      readWorkspaceChangeFile: vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', 'reply-after'),
      })),
      readWorkspaceChanges: vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
        ok: true,
        value: {
          changeSet: {
            id: f.changeSetId,
            runId: crypto.randomUUID(),
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'claude',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-11-30T00:00:00.000Z',
            finalizedAt: '2026-11-30T00:00:05.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    render(
      <WorkspaceChangesPanel
        state={f.state}
        canShowUncommitted
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
      />,
    )

    const uncommittedTab = screen.getByRole('tab', { name: /Uncommitted/u })
    await waitFor(() => expect(uncommittedTab.textContent).toContain('1'))
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1)

    // Switching to Uncommitted mounts WholeSessionDiffView (1 fetch) without a duplicate background count fetch.
    fireEvent.click(uncommittedTab)
    await screen.findByText('before-wt → after-wt')
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh uncommitted changes' }))
    await waitFor(() => expect(readWorkingTreeDiff).toHaveBeenCalledTimes(3))
  })

  it('R12: isolates Whole-session vs Uncommitted active path when jumping to Code Lens and hides Lens button in side-chat preview', async () => {
    const f = makeSessionDiffFixture()
    const openCodeReview =
      vi.fn<
        NonNullable<
          Parameters<typeof CodeReviewEntryContext.Provider>[0]['value']['openCodeReview']
        >
      >()
    const entryValue = { canOpenCodeReview: true, openCodeReview }
    const uncommittedFiles = [makeFileChange('src/uncommitted-only.ts')]

    vi.stubGlobal('pact', {
      readSessionDiff: vi.fn<ReadSessionDiffFn>(async () => ({ ok: true, value: f.page() })),
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
      })),
      readWorkingTreeDiff: vi.fn<ReadWorkingTreeDiffFn>(async () => ({
        ok: true,
        value: {
          sessionId: f.sessionId,
          gitSupported: true,
          branchName: 'main',
          headCommitOid: 'e'.repeat(40),
          fileCount: uncommittedFiles.length,
          additions: 5,
          deletions: 2,
          files: uncommittedFiles,
          nextPath: null,
          unavailableReason: null,
        },
      })),
      readWorkingTreeDiffFile: vi.fn<ReadWorkingTreeDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-wt`),
      })),
      readWorkspaceChangeFile: vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', 'reply-after'),
      })),
      readWorkspaceChanges: vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
        ok: true,
        value: {
          changeSet: {
            id: f.changeSetId,
            runId: crypto.randomUUID(),
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'claude',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-11-30T00:00:00.000Z',
            finalizedAt: '2026-11-30T00:00:05.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const { container, rerender } = render(
      wrapEntry(
        entryValue,
        <WorkspaceChangesPanel
          state={f.state}
          canShowUncommitted
          expanded={false}
          onClose={() => undefined}
          onExpandedChange={() => undefined}
        />,
      ),
    )

    // Switch to Whole session tab -> active path is src/a.ts
    fireEvent.click(screen.getByRole('tab', { name: /Whole session/u }))
    await screen.findByText('before-ws → after-ws')
    const lensBtn = container.querySelector<HTMLButtonElement>('[data-pact-open-code-review-btn]')
    expect(lensBtn).not.toBeNull()
    fireEvent.click(lensBtn!)
    expect(openCodeReview).toHaveBeenLastCalledWith({
      initialScope: 'session',
      initialPath: 'src/a.ts',
    })

    // Switch to Uncommitted tab -> must NOT leak src/a.ts from Whole session; uses src/uncommitted-only.ts
    fireEvent.click(screen.getByRole('tab', { name: /Uncommitted/u }))
    await screen.findByText('before-wt → after-wt')
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-pact-open-code-review-btn]')!)
    expect(openCodeReview).toHaveBeenLastCalledWith({
      initialScope: 'uncommitted',
      initialPath: 'src/uncommitted-only.ts',
    })

    // Side-chat preview hides the Lens jump button completely
    rerender(
      wrapEntry(
        entryValue,
        <WorkspaceChangesPanel
          state={f.state}
          canShowUncommitted
          isSideChatPreview
          expanded={false}
          onClose={() => undefined}
          onExpandedChange={() => undefined}
        />,
      ),
    )
    expect(container.querySelector('[data-pact-open-code-review-btn]')).toBeNull()
  })
})
