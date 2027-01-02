// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { useEffect, useImperativeHandle } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  workingTreeDiffReadInputSchema,
  type DesktopBridge,
  type SessionChangeStep,
  type SessionDiffPage,
  type WorkingTreeDiffPage,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'
import { createI18n } from '@pact/i18n'

import type {
  CodeCommentSelection,
  DiffHunkState,
  ProjectDiffViewerHandle,
} from './ProjectCodeViewer'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { CodeReviewEntryContext } from '../code-review/CodeReviewEntryContext'
import {
  formatLineOriginGutterNumber,
  HOVER_CLOSE_DELAY_MS,
  LineOriginPopoverCard,
  MONACO_GUTTER_LINE_NUMBERS_TARGET,
  useMonacoLineOrigins,
} from './WholeSessionLineOrigins'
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

function makeMonacoMouseEvent(type: number, lineNumber: number): monaco.editor.IEditorMouseEvent {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal mock mouse event for Monaco gutter tests.
  return { target: { type, position: { lineNumber } } } as monaco.editor.IEditorMouseEvent
}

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
    fromCheckpointId: null,
    toCheckpointId: null,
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

  it('supports lazy step range filtering, hides Revert all on filtered ranges, disables pruned steps, and remains enabled on remote hosts (M1-A R01, R05, R12, R13, R19)', async () => {
    const f = makeSessionDiffFixture()
    const pre1 = crypto.randomUUID()
    const post1 = crypto.randomUUID()
    const post2 = crypto.randomUUID()
    const post3 = crypto.randomUUID()
    const step2: SessionChangeStep = {
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      userMessageId: crypto.randomUUID(),
      agentId: 'codex',
      roleId: 'lead',
      roleSlug: null,
      roleDisplayName: null,
      promptSummary: 'Add OAuth callback validation',
      promptKind: 'text',
      preCheckpointId: post1,
      postCheckpointId: post2,
      preCheckpointState: 'available',
      postCheckpointState: 'available',
      fileCount: 1,
      additions: 12,
      deletions: 3,
      state: 'ready',
      createdAt: '2026-12-28T03:00:00.000Z',
      finalizedAt: '2026-12-28T03:01:00.000Z',
    }
    const step3: SessionChangeStep = {
      ...step2,
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      userMessageId: crypto.randomUUID(),
      promptSummary: 'Newer follow-up step',
      preCheckpointId: post2,
      postCheckpointId: post3,
      createdAt: '2026-12-28T03:05:00.000Z',
      finalizedAt: '2026-12-28T03:06:00.000Z',
    }
    const step1: SessionChangeStep = {
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      userMessageId: crypto.randomUUID(),
      agentId: 'codex',
      roleId: 'lead',
      roleSlug: null,
      roleDisplayName: null,
      promptSummary: 'Initial auth scaffolding',
      promptKind: 'text',
      preCheckpointId: pre1,
      postCheckpointId: post1,
      preCheckpointState: 'available',
      postCheckpointState: 'available',
      fileCount: 1,
      additions: 20,
      deletions: 0,
      state: 'ready',
      createdAt: '2026-12-28T02:50:00.000Z',
      finalizedAt: '2026-12-28T02:51:00.000Z',
    }
    const incompleteStep: SessionChangeStep = {
      ...step1,
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      promptSummary: 'Incomplete snapshot step',
      postCheckpointId: crypto.randomUUID(),
      postCheckpointState: 'incomplete',
    }
    const prunedStep: SessionChangeStep = {
      ...step1,
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      promptSummary: 'Old pruned step',
      postCheckpointId: crypto.randomUUID(),
      postCheckpointState: 'pruned',
    }

    let currentSteps: SessionChangeStep[] = [step2, step1, incompleteStep, prunedStep]
    const listSessionChangeSteps = vi.fn<NonNullable<DesktopBridge['listSessionChangeSteps']>>(
      async () => ({
        ok: true,
        value: { sessionId: f.sessionId, steps: currentSteps, nextCursor: null },
      }),
    )
    const readSessionDiff = vi.fn<ReadSessionDiffFn>(async (input) => {
      if (input.target === 'checkpoint_range') {
        return {
          ok: true,
          value: f.page({
            target: 'checkpoint_range',
            fromCheckpointId: input.fromCheckpointId,
            toCheckpointId: input.toCheckpointId ?? null,
            fileCount: 1,
            files: [f.files[1]!],
          }),
        }
      }
      return { ok: true, value: f.page() }
    })
    const readSessionDiffFile = vi.fn<ReadSessionDiffFileFn>(async (input) => ({
      ok: true,
      value: makePreview(
        f.sessionId,
        f.changeSetId,
        input.path,
        input.side,
        `${input.side}-${input.target ?? 'wt'}`,
      ),
    }))
    const readWorkspaceChangeFile = vi.fn<DesktopBridge['readWorkspaceChangeFile']>(
      async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', 'reply-after'),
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
          agentId: 'codex',
          state: 'ready',
          revision: 1,
          fileCount: 2,
          undoableFileCount: 2,
          additions: 10,
          deletions: 4,
          countsAvailable: true,
          undoUnavailableReason: null,
          createdAt: '2026-12-28T03:00:00.000Z',
          finalizedAt: '2026-12-28T03:01:00.000Z',
        },
        files: f.files,
        nextPath: null,
      },
    }))

    vi.stubGlobal('pact', {
      listSessionChangeSteps,
      readSessionDiff,
      readSessionDiffFile,
      readWorkspaceChangeFile,
      readWorkspaceChanges,
    })

    const onRequestRevertAll = vi.fn<(baselineCheckpointId: string) => void>()
    const { container, rerender } = render(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRequestRevertAll={onRequestRevertAll}
      />,
    )

    // Switch to Whole session tab.
    fireEvent.click(screen.getByRole('tab', { name: /Whole session/u }))
    await screen.findByText('before-working_tree → after-working_tree')

    // Lazy-loading guard: listSessionChangeSteps MUST NOT have been called before opening the menu.
    expect(listSessionChangeSteps).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Revert all/u })).toBeTruthy()

    // Open range menu -> fetches steps lazily.
    const trigger = container.querySelector<HTMLButtonElement>('[data-pact-session-range-trigger]')
    expect(trigger).not.toBeNull()
    fireEvent.click(trigger!)
    await waitFor(() => expect(listSessionChangeSteps).toHaveBeenCalledTimes(1))

    // Incomplete and pruned steps are honestly distinguished (both disabled, distinct labels).
    const incompleteButton = container.querySelector<HTMLButtonElement>(
      `[data-pact-range-step="${incompleteStep.runId}"]`,
    )
    expect(incompleteButton?.disabled).toBe(true)
    expect(incompleteButton?.textContent).toContain('Snapshot incomplete')

    const prunedButton = container.querySelector<HTMLButtonElement>(
      `[data-pact-range-step="${prunedStep.runId}"]`,
    )
    expect(prunedButton?.disabled).toBe(true)
    expect(prunedButton?.textContent).toContain('Snapshot cleaned up')

    // Select "Latest step" -> triggers checkpoint_range read and hides "Revert all".
    const latestBtn = container.querySelector<HTMLButtonElement>(
      '[data-pact-range-option="latest_step"]',
    )
    expect(latestBtn).not.toBeNull()
    fireEvent.click(latestBtn!)

    await waitFor(() =>
      expect(readSessionDiff).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: f.sessionId,
          target: 'checkpoint_range',
          fromCheckpointId: post1,
          toCheckpointId: post2,
        }),
      ),
    )
    await screen.findByText('before-checkpoint_range → after-checkpoint_range')
    expect(screen.queryByRole('button', { name: /Revert all/u })).toBeNull()
    expect(
      container.querySelector<HTMLButtonElement>('[data-pact-session-range-trigger]')?.textContent,
    ).toContain('Latest step')

    // Finding #1 regression guard: when a newer run bumps refreshToken, the frozen range trigger
    // stops claiming "Latest step" and reopening the menu does NOT mark the newer Latest step checked.
    currentSteps = [step3, step2, step1, incompleteStep, prunedStep]
    rerender(
      <WorkspaceChangesPanel
        state={f.state}
        sessionDiffRefreshToken={2}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRequestRevertAll={onRequestRevertAll}
      />,
    )
    const staleTrigger = container.querySelector<HTMLButtonElement>(
      '[data-pact-session-range-trigger]',
    )
    expect(staleTrigger?.textContent).not.toContain('Latest step')
    expect(staleTrigger?.textContent).toContain('Step ')
    fireEvent.click(staleTrigger!)
    await waitFor(() => expect(listSessionChangeSteps).toHaveBeenCalledTimes(2))
    const newLatestOption = container.querySelector<HTMLButtonElement>(
      '[data-pact-range-option="latest_step"]',
    )
    expect(newLatestOption?.getAttribute('aria-checked')).toBe('false')

    // Click Reset -> restores working_tree scope and brings back "Revert all".
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-pact-session-range-reset]')
    expect(resetBtn).not.toBeNull()
    fireEvent.click(resetBtn!)
    await waitFor(() => expect(screen.getByRole('button', { name: /Revert all/u })).toBeTruthy())

    // Remote host scope keeps the range selector enabled (v5 Remote/Web parity, R19).
    rerender(
      <WorkspaceHostKeyProvider hostKey="remote:host-1">
        <WorkspaceChangesPanel
          state={f.state}
          expanded={false}
          onClose={() => undefined}
          onExpandedChange={() => undefined}
          onRequestRevertAll={onRequestRevertAll}
        />
      </WorkspaceHostKeyProvider>,
    )
    fireEvent.click(screen.getByRole('tab', { name: /Whole session/u }))
    await waitFor(() =>
      expect(container.querySelector('[data-pact-session-range-trigger]')).not.toBeNull(),
    )
  })

  it('keeps Line origins off by default, fetches lazily on toggle, renders Line-1-only HH:mm formatting, supports popover jump-to-message, and remains enabled on remote host (M1-B R03, R19)', async () => {
    const f = makeSessionDiffFixture()
    const runId = crypto.randomUUID()
    const userMessageId = crypto.randomUUID()
    const readSessionLineOrigins = vi.fn<NonNullable<DesktopBridge['readSessionLineOrigins']>>(
      async (input) => ({
        ok: true,
        value: {
          sessionId: f.sessionId,
          path: input.path,
          contentHash: 'b'.repeat(64),
          lineCount: 4,
          completeness: 'complete',
          unavailableReason: null,
          unavailableReasonCode: null,
          inspectedSteps: 1,
          blocks: [
            {
              startLine: 1,
              endLine: 4,
              sourceKey: `run:${runId}`,
              origin: {
                kind: 'recorded_step',
                runId,
                changeSetId: f.changeSetId,
                userMessageId,
                agentId: 'codex',
                roleId: 'lead',
                roleSlug: null,
                roleDisplayName: null,
                promptSummary: 'Create auth middleware',
                promptKind: 'text',
                timestampIso: '2026-12-28T06:26:00.000Z',
              },
            },
          ],
        },
      }),
    )

    vi.stubGlobal('pact', {
      readSessionDiff: vi.fn<ReadSessionDiffFn>(async () => ({ ok: true, value: f.page() })),
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
      })),
      readSessionLineOrigins,
      readWorkspaceChangeFile: vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', 'reply-after'),
      })),
      readWorkspaceChanges: vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
        ok: true,
        value: {
          changeSet: {
            id: f.changeSetId,
            runId,
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'codex',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-12-28T06:25:00.000Z',
            finalizedAt: '2026-12-28T06:26:00.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const { container, rerender } = render(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
      />,
    )

    // Switch to Whole session tab: Line origins is OFF by default -> zero RPC calls!
    fireEvent.click(screen.getByRole('tab', { name: /Whole session/u }))
    await screen.findByText('before-ws → after-ws')
    expect(readSessionLineOrigins).not.toHaveBeenCalled()

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-pact-line-origins-toggle]')
    expect(toggleBtn).not.toBeNull()
    expect(toggleBtn?.getAttribute('aria-pressed')).toBe('false')

    // Toggle ON -> fetches line origins for active path.
    fireEvent.click(toggleBtn!)
    await waitFor(() =>
      expect(readSessionLineOrigins).toHaveBeenCalledWith({
        sessionId: f.sessionId,
        path: 'src/a.ts',
        target: 'working_tree',
      }),
    )
    expect(toggleBtn?.getAttribute('aria-pressed')).toBe('true')

    // Remote host keeps Line origins toggle enabled (v5 Remote/Web parity, R19).
    rerender(
      <WorkspaceHostKeyProvider hostKey="remote:host-1">
        <WorkspaceChangesPanel
          state={f.state}
          expanded={false}
          onClose={() => undefined}
          onExpandedChange={() => undefined}
        />
      </WorkspaceHostKeyProvider>,
    )
    fireEvent.click(screen.getByRole('tab', { name: /Whole session/u }))
    await waitFor(() =>
      expect(container.querySelector('[data-pact-line-origins-toggle]')).not.toBeNull(),
    )

    // Pure gutter formatting check: single-step brand-new file renders HH:mm ONLY on Line 1.
    const i18n = createI18n('en')
    const singleBlock = {
      startLine: 1,
      endLine: 4,
      sourceKey: `run:${runId}`,
      origin: {
        kind: 'recorded_step' as const,
        runId,
        changeSetId: f.changeSetId,
        userMessageId,
        agentId: 'codex' as const,
        roleId: 'lead',
        roleSlug: null,
        roleDisplayName: null,
        promptSummary: 'Create auth middleware',
        promptKind: 'text' as const,
        timestampIso: '2026-12-28T06:26:00.000Z',
      },
    }
    expect(formatLineOriginGutterNumber(1, singleBlock, false, i18n.formatters)).toMatch(
      /^\d{2}:\d{2} 1$/u,
    )
    expect(formatLineOriginGutterNumber(2, undefined, false, i18n.formatters)).toBe('2')
    expect(formatLineOriginGutterNumber(1, singleBlock, true, i18n.formatters)).toBe('· 1')

    // Popover card displays prompt summary and wires Jump to message cleanly.
    const onJumpToMessage = vi.fn<(id: string) => void>()
    const onClose = vi.fn<() => void>()
    const popoverRender = render(
      <LineOriginPopoverCard
        popover={{ block: singleBlock, top: 24, pinned: true }}
        completeness="partial"
        onClose={onClose}
        onJumpToMessage={onJumpToMessage}
      />,
    )
    expect(popoverRender.container.textContent).toContain('Create auth middleware')
    expect(popoverRender.container.textContent).toContain('Partial history')
    const jumpBtn = popoverRender.container.querySelector<HTMLButtonElement>(
      '[data-pact-line-origin-jump]',
    )
    expect(jumpBtn).not.toBeNull()
    fireEvent.click(jumpBtn!)
    expect(onJumpToMessage).toHaveBeenCalledWith(userMessageId)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('pins MONACO_GUTTER_LINE_NUMBERS_TARGET, keeps hover popover alive across gap/card enter/focus, prevents multi-line jump, dismisses cleanly, and preserves Monaco options (R01-R07)', () => {
    expect(MONACO_GUTTER_LINE_NUMBERS_TARGET).toBe(
      monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS,
    )

    vi.useFakeTimers()
    try {
      let mouseDownCb: ((event: monaco.editor.IEditorMouseEvent) => void) | undefined
      let mouseMoveCb: ((event: monaco.editor.IEditorMouseEvent) => void) | undefined
      let mouseLeaveCb: (() => void) | undefined
      let scrollCb: (() => void) | undefined
      let layoutChangeCb: (() => void) | undefined
      const updateOptions = vi.fn<(opts: monaco.editor.IEditorOptions) => void>()
      const setPosition = vi.fn<(pos: { lineNumber: number; column: number }) => void>()
      const onJumpToMessage = vi.fn<(userMessageId: string) => void>()
      const relativeHost = document.createElement('div')
      relativeHost.className = 'relative'
      let hostWidth = 1200
      let editorLeft = 600
      let scrollTop = 0
      Object.defineProperty(relativeHost, 'clientWidth', { get: () => hostWidth })
      relativeHost.getBoundingClientRect = () =>
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal DOMRect mock for split-diff offset test.
        ({ left: 0, top: 0, width: hostWidth, height: 480 }) as DOMRect
      const editorDom = document.createElement('div')
      editorDom.getBoundingClientRect = () =>
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal DOMRect mock for split-diff modified pane offset test.
        ({ left: editorLeft, top: 0, width: hostWidth - editorLeft, height: 480 }) as DOMRect
      relativeHost.appendChild(editorDom)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal mock Monaco editor for hook behavior verification.
      const mockEditor = {
        getRawOptions: () => ({
          lineNumbers: 'on' as const,
          lineNumbersMinChars: 3,
          selectOnLineNumbers: true,
        }),
        getLayoutInfo: () => ({ width: hostWidth - editorLeft, height: 480 }),
        getTopForLineNumber: (line: number) => line * 20,
        getScrollTop: () => scrollTop,
        getDomNode: () => editorDom,
        getSelection: () => ({ isEmpty: () => false }),
        setPosition,
        updateOptions,
        onMouseDown: (cb: (event: monaco.editor.IEditorMouseEvent) => void) => {
          mouseDownCb = cb
          return { dispose: () => undefined }
        },
        onMouseMove: (cb: (event: monaco.editor.IEditorMouseEvent) => void) => {
          mouseMoveCb = cb
          return { dispose: () => undefined }
        },
        onMouseLeave: (cb: () => void) => {
          mouseLeaveCb = cb
          return { dispose: () => undefined }
        },
        onDidScrollChange: (cb: () => void) => {
          scrollCb = cb
          return { dispose: () => undefined }
        },
        onDidLayoutChange: (cb: () => void) => {
          layoutChangeCb = cb
          return { dispose: () => undefined }
        },
      } as unknown as monaco.editor.ICodeEditor

      const msg1 = crypto.randomUUID()
      const msg2 = crypto.randomUUID()
      const origins = {
        sessionId: crypto.randomUUID(),
        path: 'src/a.ts',
        contentHash: 'b'.repeat(64),
        lineCount: 10,
        completeness: 'complete' as const,
        unavailableReason: null,
        unavailableReasonCode: null,
        inspectedSteps: 2,
        blocks: [
          {
            startLine: 1,
            endLine: 5,
            sourceKey: 'run:1',
            origin: {
              kind: 'recorded_step' as const,
              runId: crypto.randomUUID(),
              changeSetId: crypto.randomUUID(),
              userMessageId: msg1,
              agentId: 'codex' as const,
              roleId: 'lead',
              roleSlug: null,
              roleDisplayName: null,
              promptSummary: 'First block step',
              promptKind: 'text' as const,
              timestampIso: '2026-12-28T06:26:00.000Z',
            },
          },
          {
            startLine: 6,
            endLine: 10,
            sourceKey: 'run:2',
            origin: {
              kind: 'recorded_step' as const,
              runId: crypto.randomUUID(),
              changeSetId: crypto.randomUUID(),
              userMessageId: msg2,
              agentId: 'codex' as const,
              roleId: 'lead',
              roleSlug: null,
              roleDisplayName: null,
              promptSummary: 'Second block step',
              promptKind: 'text' as const,
              timestampIso: '2026-12-28T06:30:00.000Z',
            },
          },
        ],
      }

      function Harness({
        active,
        scopeKey = 'scope-1',
        hasEditor = true,
      }: {
        active: boolean
        scopeKey?: string
        hasEditor?: boolean
      }) {
        const { popover, closePopover, cardInteractionProps } = useMonacoLineOrigins({
          editor: hasEditor ? mockEditor : undefined,
          origins,
          active,
          scopeKey,
        })
        return popover ? (
          <LineOriginPopoverCard
            popover={popover}
            completeness={origins.completeness}
            onClose={closePopover}
            onJumpToMessage={onJumpToMessage}
            interactionProps={cardInteractionProps}
          />
        ) : null
      }

      // Inactive: MUST NOT touch Monaco options (preserves after-mode lineNumbersMinChars=3).
      const { container, rerender } = render(<Harness active={false} />)
      const getCard = () => container.querySelector<HTMLElement>('[data-pact-line-origin-popover]')
      expect(updateOptions).not.toHaveBeenCalled()

      // Activate: widens gutter (including 2-char left breathing room), disables selectOnLineNumbers, & attaches listeners.
      rerender(<Harness active />)
      expect(updateOptions).toHaveBeenCalledTimes(1)
      expect(updateOptions.mock.calls[0]?.[0]).toMatchObject({
        lineNumbersMinChars: 12,
        selectOnLineNumbers: false,
      })

      // R01: Hover over GUTTER_LINE_NUMBERS (type 3) opens unpinned popover anchored to right split pane after 140ms.
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
        vi.advanceTimersByTime(150)
      })
      let card = getCard()
      expect(card).not.toBeNull()
      expect(card?.style.top).toBe('66px')
      expect(card?.style.left).toBe('612px')
      expect(card?.textContent).toContain('First block step')

      // Moving across CONTENT_TEXT (type 6) MUST NOT dismiss synchronously at 0ms or 100ms (hover-bridge grace).
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.CONTENT_TEXT, 2))
        vi.advanceTimersByTime(100)
      })
      card = getCard()
      expect(card).not.toBeNull()

      // Entering card DOM triggers Monaco onMouseLeave; card MUST stay open indefinitely while hovered, and Jump to message works!
      act(() => {
        fireEvent.mouseEnter(card!)
        mouseLeaveCb?.()
        vi.advanceTimersByTime(1000)
      })
      card = getCard()
      expect(card).not.toBeNull()
      const jumpBtn = card!.querySelector<HTMLButtonElement>('[data-pact-line-origin-jump]')
      expect(jumpBtn).not.toBeNull()
      act(() => {
        fireEvent.click(jumpBtn!)
      })
      expect(onJumpToMessage).toHaveBeenCalledWith(msg1)
      expect(getCard()).toBeNull()

      // R02: Re-open hover popover on line 2 (block 1); moving down across line 4 (same block) keeps top=66px stable.
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
        vi.advanceTimersByTime(150)
      })
      expect(getCard()?.style.top).toBe('66px')
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 4))
        vi.advanceTimersByTime(200)
      })
      expect(getCard()?.style.top).toBe('66px')
      expect(getCard()?.textContent).toContain('First block step')

      // Briefly crossing block 2 (<140ms) on the way into block 1's card MUST NOT hijack the card.
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 6))
        vi.advanceTimersByTime(40)
        fireEvent.mouseEnter(getCard()!)
        vi.advanceTimersByTime(500)
      })
      expect(getCard()?.textContent).toContain('First block step')

      // Leaving the card and hovering block 2 for >=140ms switches cleanly to block 2.
      act(() => {
        fireEvent.mouseLeave(getCard()!)
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 6))
        vi.advanceTimersByTime(150)
      })
      expect(getCard()?.textContent).toContain('Second block step')

      // R03: Leaving card to code dismisses after HOVER_CLOSE_DELAY_MS; continuous CONTENT_TEXT moves do NOT extend deadline.
      act(() => {
        fireEvent.mouseEnter(getCard()!)
        fireEvent.mouseLeave(getCard()!)
        vi.advanceTimersByTime(100)
      })
      expect(getCard()).not.toBeNull()
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.CONTENT_TEXT, 6))
        vi.advanceTimersByTime(100)
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.CONTENT_TEXT, 7))
        vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS - 190)
      })
      expect(getCard()).toBeNull()

      // R04: Editor scroll and non-gutter mouseDown dismiss unpinned hover popover immediately (0ms).
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
        vi.advanceTimersByTime(150)
      })
      expect(getCard()).not.toBeNull()
      act(() => {
        scrollCb?.()
      })
      expect(getCard()).toBeNull()

      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
        vi.advanceTimersByTime(150)
      })
      expect(getCard()).not.toBeNull()
      act(() => {
        mouseDownCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.CONTENT_TEXT, 2))
      })
      expect(getCard()).toBeNull()

      // R07: Keyboard focus inside card retains unpinned hover popover until blur leaves card + grace delay.
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
        vi.advanceTimersByTime(150)
      })
      const focusedJump = getCard()!.querySelector<HTMLButtonElement>(
        '[data-pact-line-origin-jump]',
      )!
      act(() => {
        fireEvent.focus(focusedJump)
        mouseLeaveCb?.()
        vi.advanceTimersByTime(500)
      })
      expect(getCard()).not.toBeNull()
      act(() => {
        fireEvent.blur(focusedJump, { relatedTarget: document.body })
        vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS + 10)
      })
      expect(getCard()).toBeNull()

      // R05: Click on GUTTER_LINE_DECORATIONS (type 4) MUST NOT open popover; type 3 MUST pin it and collapse prior selection.
      setPosition.mockClear()
      act(() => {
        mouseDownCb?.(
          makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS, 2),
        )
      })
      expect(getCard()).toBeNull()
      expect(setPosition).not.toHaveBeenCalled()

      act(() => {
        mouseDownCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
      })
      expect(setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 1 })
      expect(getCard()?.style.top).toBe('66px')
      expect(getCard()?.style.left).toBe('612px')

      // Pinned popover survives mouseLeave & editor scroll.
      act(() => {
        mouseLeaveCb?.()
        scrollCb?.()
        vi.advanceTimersByTime(1000)
      })
      expect(getCard()).not.toBeNull()

      // Scrolled long block: clicking line 10 while line 1 is scrolled above viewport anchors to line 10.
      scrollTop = 160 // line 10 top = 200 - 160 = 40; below line 10 = 66
      act(() => {
        mouseDownCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 10))
      })
      expect(getCard()?.style.top).toBe('66px')
      expect(getCard()?.style.left).toBe('612px')
      expect(getCard()?.textContent).toContain('Second block step')

      // Resize container from 1200->800 and 800->500: layout change repositions pinned popover inside bounds.
      hostWidth = 800
      editorLeft = 400
      act(() => {
        layoutChangeCb?.()
      })
      expect(getCard()?.style.top).toBe('66px')
      expect(getCard()?.style.left).toBe('412px')

      hostWidth = 500
      editorLeft = 0
      act(() => {
        layoutChangeCb?.()
      })
      expect(getCard()?.style.top).toBe('66px')
      expect(getCard()?.style.left).toBe('12px')

      // R06: Scope round-trip (scope-1 -> scope-2 -> scope-1) MUST NOT resurrect pinned or unpinned popovers,
      // detaching editor clears popover cleanly, and deactivating restores exact snapshotted Monaco options.
      rerender(<Harness active scopeKey="scope-2" />)
      expect(getCard()).toBeNull()
      rerender(<Harness active scopeKey="scope-1" />)
      expect(getCard()).toBeNull()

      // Same round-trip check for an unpinned hover popover.
      act(() => {
        mouseMoveCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
        vi.advanceTimersByTime(150)
      })
      expect(getCard()).not.toBeNull()
      rerender(<Harness active scopeKey="scope-2" />)
      expect(getCard()).toBeNull()
      rerender(<Harness active scopeKey="scope-1" />)
      expect(getCard()).toBeNull()

      // Detaching editor while active clears open popover and does not resurrect on re-attach.
      act(() => {
        mouseDownCb?.(makeMonacoMouseEvent(monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS, 2))
      })
      expect(getCard()).not.toBeNull()
      rerender(<Harness active scopeKey="scope-1" hasEditor={false} />)
      expect(getCard()).toBeNull()
      rerender(<Harness active scopeKey="scope-1" hasEditor />)
      expect(getCard()).toBeNull()

      rerender(<Harness active={false} scopeKey="scope-2" />)
      expect(updateOptions).toHaveBeenLastCalledWith({
        lineNumbers: 'on',
        lineNumbersMinChars: 3,
        selectOnLineNumbers: true,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('localizes unavailableReasonCode via i18n in zh-Hans instead of rendering raw English unavailableReason', async () => {
    const f = makeSessionDiffFixture()
    const readSessionLineOrigins = vi.fn<NonNullable<DesktopBridge['readSessionLineOrigins']>>(
      async (input) => ({
        ok: true,
        value: {
          sessionId: f.sessionId,
          path: input.path,
          contentHash: null,
          lineCount: 0,
          completeness: 'unavailable',
          unavailableReason: 'Binary files do not support line origins.',
          unavailableReasonCode: 'binary_file',
          inspectedSteps: 0,
          blocks: [],
        },
      }),
    )

    vi.stubGlobal('pact', {
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
        },
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(),
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      readSessionDiff: vi.fn<ReadSessionDiffFn>(async () => ({ ok: true, value: f.page() })),
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
      })),
      readSessionLineOrigins,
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
            agentId: 'codex',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-12-28T06:25:00.000Z',
            finalizedAt: '2026-12-28T06:26:00.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const { container } = render(
      <LocaleProvider>
        <WorkspaceChangesPanel
          state={f.state}
          expanded={false}
          onClose={() => undefined}
          onExpandedChange={() => undefined}
        />
      </LocaleProvider>,
    )

    const sessionTab = await screen.findByRole('tab', { name: /整个会话/u })
    fireEvent.click(sessionTab)
    await screen.findByText('before-ws → after-ws')

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-pact-line-origins-toggle]')
    expect(toggleBtn).not.toBeNull()
    fireEvent.click(toggleBtn!)

    await waitFor(() => {
      const notice = container.querySelector('[data-pact-line-origins-notice]')
      expect(notice?.textContent).toContain('二进制文件暂不支持行溯源。')
      expect(notice?.textContent).not.toContain('Binary files')
    })
  })

  it('blocks Revert all while Reset working_tree diff is pending so stale filtered range baselineCheckpointId can never be restored (Astra XHigh R2 HIGH #1)', async () => {
    const f = makeSessionDiffFixture()
    const initialBaselineId = f.baselineCheckpointId
    const taskBaselineId = crypto.randomUUID()
    const post2 = crypto.randomUUID()
    const step: SessionChangeStep = {
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      userMessageId: crypto.randomUUID(),
      agentId: 'codex',
      roleId: 'lead',
      roleSlug: null,
      roleDisplayName: null,
      promptSummary: 'Step B with diverged task baseline',
      promptKind: 'text',
      preCheckpointId: taskBaselineId,
      postCheckpointId: post2,
      preCheckpointState: 'available',
      postCheckpointState: 'available',
      fileCount: 1,
      additions: 3,
      deletions: 1,
      state: 'ready',
      createdAt: '2026-12-28T04:00:00.000Z',
      finalizedAt: '2026-12-28T04:01:00.000Z',
    }

    let deferNextWorkingTree = false
    let resolveDeferredReset: ((value: Awaited<ReturnType<ReadSessionDiffFn>>) => void) | undefined
    const readSessionDiff = vi.fn<ReadSessionDiffFn>(async (input) => {
      if (input.target === 'checkpoint_range') {
        return {
          ok: true,
          value: f.page({
            target: 'checkpoint_range',
            baselineCheckpointId: taskBaselineId,
            fromCheckpointId: taskBaselineId,
            toCheckpointId: post2,
            fileCount: 1,
            files: [f.files[0]!],
          }),
        }
      }
      if (deferNextWorkingTree) {
        deferNextWorkingTree = false
        return new Promise((resolve) => {
          resolveDeferredReset = resolve
        })
      }
      return { ok: true, value: f.page({ baselineCheckpointId: initialBaselineId }) }
    })

    vi.stubGlobal('pact', {
      listSessionChangeSteps: vi.fn<NonNullable<DesktopBridge['listSessionChangeSteps']>>(
        async () => ({
          ok: true,
          value: { sessionId: f.sessionId, steps: [step], nextCursor: null },
        }),
      ),
      readSessionDiff,
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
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
            runId: step.runId,
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'codex',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-12-28T04:00:00.000Z',
            finalizedAt: '2026-12-28T04:01:00.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const onRequestRevertAll = vi.fn<(baselineCheckpointId: string) => void>()
    const { container } = render(
      <WorkspaceChangesPanel
        state={f.state}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRequestRevertAll={onRequestRevertAll}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: /Whole session/u }))
    await screen.findByText('before-ws → after-ws')

    // Filter to Latest step (returns taskBaselineId as baselineCheckpointId).
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-pact-session-range-trigger]')!,
    )
    await waitFor(() =>
      expect(container.querySelector('[data-pact-range-option="latest_step"]')).not.toBeNull(),
    )
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-pact-range-option="latest_step"]')!,
    )
    await waitFor(() =>
      expect(readSessionDiff).toHaveBeenCalledWith(
        expect.objectContaining({ target: 'checkpoint_range', fromCheckpointId: taskBaselineId }),
      ),
    )
    expect(screen.queryByRole('button', { name: /Revert all/u })).toBeNull()

    // Reset back to All changes -> working_tree RPC is deferred/in-flight.
    deferNextWorkingTree = true
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-pact-session-range-trigger]')!,
    )
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-pact-range-option="all"]')!)
    await waitFor(() => expect(resolveDeferredReset).toBeDefined())

    // CRITICAL: Revert all MUST stay hidden while working_tree is unsettled!
    expect(screen.queryByRole('button', { name: /Revert all/u })).toBeNull()

    // Resolve working_tree -> Revert all now appears and passes ONLY initialBaselineId (never taskBaselineId).
    act(() => {
      resolveDeferredReset?.({
        ok: true,
        value: f.page({ baselineCheckpointId: initialBaselineId }),
      })
    })
    const revertBtn = await screen.findByRole('button', { name: /Revert all/u })
    fireEvent.click(revertBtn)
    expect(onRequestRevertAll).toHaveBeenCalledTimes(1)
    expect(onRequestRevertAll).toHaveBeenCalledWith(initialBaselineId)
  })

  it('localizes readSessionLineOrigins PERMISSION_DENIED RPC errors and pruned range unavailableReason in zh-Hans (Astra XHigh R2 MEDIUM #3)', async () => {
    const f = makeSessionDiffFixture()
    const preId = crypto.randomUUID()
    const postId = crypto.randomUUID()
    const step: SessionChangeStep = {
      changeSetId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      userMessageId: crypto.randomUUID(),
      agentId: 'codex',
      roleId: 'lead',
      roleSlug: null,
      roleDisplayName: null,
      promptSummary: 'Step to prune',
      promptKind: 'text',
      preCheckpointId: preId,
      postCheckpointId: postId,
      preCheckpointState: 'available',
      postCheckpointState: 'available',
      fileCount: 1,
      additions: 2,
      deletions: 0,
      state: 'ready',
      createdAt: '2026-12-28T04:00:00.000Z',
      finalizedAt: '2026-12-28T04:01:00.000Z',
    }

    vi.stubGlobal('pact', {
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
        },
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(),
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      listSessionChangeSteps: vi.fn<NonNullable<DesktopBridge['listSessionChangeSteps']>>(
        async () => ({
          ok: true,
          value: { sessionId: f.sessionId, steps: [step], nextCursor: null },
        }),
      ),
      readSessionDiff: vi.fn<ReadSessionDiffFn>(async (input) => {
        if (input.target === 'checkpoint_range') {
          return {
            ok: true,
            value: f.page({
              target: 'checkpoint_range',
              fromCheckpointId: input.fromCheckpointId,
              toCheckpointId: input.toCheckpointId ?? null,
              fileCount: 0,
              files: [],
              unavailableReason: 'The selected start checkpoint is no longer available.',
            }),
          }
        }
        return { ok: true, value: f.page() }
      }),
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, `${input.side}-ws`),
      })),
      readSessionLineOrigins: vi.fn<NonNullable<DesktopBridge['readSessionLineOrigins']>>(
        async () => ({
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'Line origins for restricted paths are not available over Remote Control.',
          },
        }),
      ),
      readWorkspaceChangeFile: vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, 'after', 'reply-after'),
      })),
      readWorkspaceChanges: vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
        ok: true,
        value: {
          changeSet: {
            id: f.changeSetId,
            runId: step.runId,
            sessionId: f.sessionId,
            projectId: crypto.randomUUID(),
            agentId: 'codex',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-12-28T04:00:00.000Z',
            finalizedAt: '2026-12-28T04:01:00.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const { container } = render(
      <LocaleProvider>
        <WorkspaceChangesPanel
          state={f.state}
          expanded={false}
          onClose={() => undefined}
          onExpandedChange={() => undefined}
        />
      </LocaleProvider>,
    )

    const sessionTab = await screen.findByRole('tab', { name: /整个会话/u })
    fireEvent.click(sessionTab)
    await screen.findByText('before-ws → after-ws')

    // Toggle line origins -> PERMISSION_DENIED RPC error renders localized Chinese message.
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-pact-line-origins-toggle]')!)
    await waitFor(() => {
      const notice = container.querySelector('[data-pact-line-origins-notice]')
      expect(notice?.textContent).toContain('远程控制模式下暂不支持查看此文件的行溯源。')
      expect(notice?.textContent).not.toContain('Remote Control')
    })

    // Select a pruned range -> renders localized Chinese range-unavailable description.
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-pact-session-range-trigger]')!,
    )
    await waitFor(() =>
      expect(container.querySelector('[data-pact-range-option="latest_step"]')).not.toBeNull(),
    )
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-pact-range-option="latest_step"]')!,
    )
    await waitFor(() => {
      expect(container.textContent).toContain('所选范围中的检查点已不可用')
      expect(container.textContent).not.toContain('selected start checkpoint')
    })
  })

  it('refreshes live Whole session diff on window focus and clears Revert all when external checkout yields null baselineCheckpointId (R11, R14)', async () => {
    const f = makeSessionDiffFixture()
    let externalBranchSwitched = false
    const readSessionDiff = vi.fn<ReadSessionDiffFn>(async () => ({
      ok: true,
      value: externalBranchSwitched
        ? f.page({
            baselineCheckpointId: null,
            headCheckpointId: null,
            fileCount: 1,
            files: [f.files[1]!],
          })
        : f.page(),
    }))
    const readSessionLineOrigins = vi.fn<NonNullable<DesktopBridge['readSessionLineOrigins']>>(
      async () => ({
        ok: true,
        value: {
          sessionId: f.sessionId,
          path: f.files[1]!.path,
          contentHash: 'h'.repeat(64),
          lineCount: 1,
          completeness: 'complete',
          unavailableReason: null,
          unavailableReasonCode: null,
          inspectedSteps: 0,
          blocks: [
            {
              startLine: 1,
              endLine: 1,
              sourceKey: 'external:baseline',
              origin: { kind: 'external_or_unrecorded' },
            },
          ],
        },
      }),
    )
    vi.stubGlobal('pact', {
      readSessionDiff,
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(
          f.sessionId,
          f.changeSetId,
          input.path,
          input.side,
          `${input.side}-focus`,
        ),
      })),
      readSessionLineOrigins,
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
            agentId: 'codex',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-12-28T04:00:00.000Z',
            finalizedAt: '2026-12-28T04:01:00.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    const { container } = render(
      <WorkspaceChangesPanel
        state={f.state}
        onRequestRevertAll={() => undefined}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
      />,
    )

    const sessionTab = await screen.findByRole('tab', { name: /Whole session/u })
    fireEvent.click(sessionTab)
    await screen.findByRole('button', { name: /Revert all/u })
    await screen.findByText('before-focus → after-focus')
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-pact-line-origins-toggle]')!)
    await waitFor(() => expect(readSessionLineOrigins).toHaveBeenCalledTimes(1))
    const callsBeforeFocus = readSessionDiff.mock.calls.length

    // Simulate external `git checkout` in terminal followed by window focus (past 1.5s throttle)
    // with identical file contentHash (Stage 2 R1 Finding 4 guard)!
    externalBranchSwitched = true
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000)
    fireEvent.focus(window)

    await waitFor(() => expect(readSessionDiff.mock.calls.length).toBeGreaterThan(callsBeforeFocus))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Revert all/u })).toBeNull())
    await waitFor(() => expect(readSessionLineOrigins.mock.calls.length).toBeGreaterThan(1))
  })

  it('passes snapshotId on Whole session loadMore and reloads page 1 without stale Revert all on branch-drift CONFLICT', async () => {
    const f = makeSessionDiffFixture()
    const snap1 = crypto.randomUUID()
    const snap2 = crypto.randomUUID()
    let branchDrifted = false
    const readSessionDiff = vi.fn<ReadSessionDiffFn>(async (input) => {
      if (input.afterPath && branchDrifted) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Diff snapshot expired because Git HEAD changed.',
            retryable: true,
          },
        }
      }
      return {
        ok: true,
        value: branchDrifted
          ? f.page({
              snapshotId: snap2,
              baselineCheckpointId: null,
              headCheckpointId: null,
              fileCount: 1,
              files: [f.files[1]!],
              nextPath: null,
            })
          : f.page({
              snapshotId: snap1,
              fileCount: 2,
              files: [f.files[0]!],
              nextPath: f.files[0]!.path,
            }),
      }
    })
    vi.stubGlobal('pact', {
      readSessionDiff,
      readSessionDiffFile: vi.fn<ReadSessionDiffFileFn>(async (input) => ({
        ok: true,
        value: makePreview(f.sessionId, f.changeSetId, input.path, input.side, 'snap-body'),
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
            agentId: 'codex',
            state: 'ready',
            revision: 1,
            fileCount: 2,
            undoableFileCount: 2,
            additions: 10,
            deletions: 4,
            countsAvailable: true,
            undoUnavailableReason: null,
            createdAt: '2026-12-28T04:00:00.000Z',
            finalizedAt: '2026-12-28T04:01:00.000Z',
          },
          files: f.files,
          nextPath: null,
        },
      })),
    })

    render(
      <WorkspaceChangesPanel
        state={f.state}
        onRequestRevertAll={() => undefined}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
      />,
    )

    fireEvent.click(await screen.findByRole('tab', { name: /Whole session/u }))
    await screen.findByRole('button', { name: /Revert all/u })
    fireEvent.click(screen.getByRole('button', { name: /a\.ts/u }))
    const showMore = await screen.findByRole('button', { name: 'Load more files' })

    // External branch switch happens while app retains focus, then user clicks Load more files:
    branchDrifted = true
    fireEvent.click(showMore)

    await waitFor(() => expect(screen.queryByRole('button', { name: /Revert all/u })).toBeNull())
    expect(readSessionDiff).toHaveBeenCalledWith(
      expect.objectContaining({ afterPath: f.files[0]!.path, snapshotId: snap1 }),
    )
    await waitFor(() => expect(screen.getAllByText('b.ts').length).toBeGreaterThan(0))
  })
})
