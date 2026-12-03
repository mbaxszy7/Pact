// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationSession,
  RpcResult,
  SessionCatalogCursor,
  SessionCatalogPage,
  WorkspaceSearchHit,
  WorkspaceSearchInput,
  WorkspaceSearchResult,
} from '@pact/contracts'

import { WORKSPACE_SEARCH_QUERY_MAX_CHARS, workspaceSearchInputSchema } from '@pact/contracts'

import { WorkspaceSearchModal } from './WorkspaceSearchModal'

type SearchMock = ReturnType<
  typeof vi.fn<(input: WorkspaceSearchInput) => Promise<RpcResult<WorkspaceSearchResult>>>
>

function makeSession(overrides: Partial<CollaborationSession> = {}): CollaborationSession {
  return {
    id: crypto.randomUUID(),
    projectId: 'proj-1',
    title: 'Default Session',
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: {
      primaryAgentId: 'codex',
      secondaryAgentId: 'claude',
      agents: {
        claude: { model: null, effort: null },
        codex: { model: null, effort: null },
        agy: { model: null, effort: null, speed: 'native' },
      },
      maxDiscussionRounds: 6,
      maxReviewCycles: 3,
      maxRepairAttempts: 3,
    },
    settingsRevision: 1,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T12:00:00.000Z',
    ...overrides,
  }
}

describe('WorkspaceSearchModal', () => {
  let searchWorkspaceMock: SearchMock
  const originalPact = window.pact

  beforeEach(() => {
    vi.useFakeTimers()
    // jsdom does not implement scrollIntoView
    Element.prototype.scrollIntoView = vi.fn<() => void>()
    searchWorkspaceMock =
      vi.fn<(input: WorkspaceSearchInput) => Promise<RpcResult<WorkspaceSearchResult>>>()
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        searchWorkspace: searchWorkspaceMock,
      },
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: originalPact,
    })
  })

  it('shows recent active root sessions for the current project and hides clear button when empty', () => {
    const older = makeSession({
      id: 'sess-older',
      title: 'Older Session',
      updatedAt: '2026-12-03T09:00:00.000Z',
    })
    const newer = makeSession({
      id: 'sess-newer',
      title: 'Newer Session',
      updatedAt: '2026-12-03T12:00:00.000Z',
    })
    const archived = makeSession({ id: 'sess-arch', title: 'Archived Session', status: 'archived' })
    const sideChat = makeSession({
      id: 'sess-side',
      title: 'Side Chat',
      parentSessionId: 'sess-newer',
    })
    const otherProject = makeSession({
      id: 'sess-other',
      projectId: 'proj-2',
      title: 'Other Project Session',
    })

    render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        activeSessionId="sess-newer"
        sessions={[older, archived, sideChat, otherProject, newer]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    const dialog = screen.getByTestId('workspace-search-dialog')
    expect(within(dialog).getByText('Recent')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Clear search' })).toBeNull()

    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(2)
    expect(options[0]?.textContent).toContain('Newer Session')
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    expect(options[1]?.textContent).toContain('Older Session')
    expect(within(dialog).queryByText('Archived Session')).toBeNull()
    expect(within(dialog).queryByText('Side Chat')).toBeNull()
    expect(within(dialog).queryByText('Other Project Session')).toBeNull()
    expect(searchWorkspaceMock).not.toHaveBeenCalled()
  })

  it('defers search and keyboard actions during Chinese Pinyin IME composition until compositionend', async () => {
    const onClose = vi.fn<() => void>()
    const onSelectHit = vi.fn<(hit: WorkspaceSearchHit) => void>()
    const sessionHit: WorkspaceSearchHit = {
      id: 'session:s1',
      kind: 'session',
      projectId: 'proj-1',
      sessionId: 's1',
      title: '终端直连性能排查',
      snippet: '终端直连性能排查',
      updatedAt: '2026-12-03T12:00:00.000Z',
    }
    const sideChatMsgHit: WorkspaceSearchHit = {
      id: 'message:m2',
      kind: 'message',
      projectId: 'proj-1',
      sessionId: 'side-1',
      parentSessionId: 's1',
      messageId: 'm2',
      title: '背压水印讨论',
      snippet: '高吞吐终端流控水印建议',
      matchStart: 3,
      matchLength: 2,
      updatedAt: '2026-12-03T11:50:00.000Z',
    }
    searchWorkspaceMock.mockResolvedValue({
      ok: true,
      value: { query: '终端', hits: [sessionHit, sideChatMsgHit], truncated: false },
    })

    render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        activeSessionId="s1"
        sessions={[makeSession({ id: 's1', title: '终端直连性能排查' })]}
        onClose={onClose}
        onSelectHit={onSelectHit}
      />,
    )

    const input = screen.getByRole('combobox')
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'zhongd' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Escape' })
    await act(async () => {
      vi.advanceTimersByTime(300)
    })

    expect(searchWorkspaceMock).not.toHaveBeenCalled()
    expect(onSelectHit).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.compositionEnd(input, { target: { value: '终端' } })
    await act(async () => {
      vi.advanceTimersByTime(120)
    })

    expect(searchWorkspaceMock).toHaveBeenCalledExactlyOnceWith({
      projectId: 'proj-1',
      activeSessionId: 's1',
      query: '终端',
    })

    const dialog = screen.getByTestId('workspace-search-dialog')
    expect(within(dialog).getByText('Sessions')).toBeTruthy()
    expect(within(dialog).getByText('Messages')).toBeTruthy()
    expect(within(dialog).getByText('Side chat')).toBeTruthy()
    // Session hit should not duplicate title as a second snippet line
    const sessionOption = within(dialog).getAllByRole('option')[0]!
    expect(sessionOption.querySelectorAll('mark')).toHaveLength(1)
  })

  it('discards stale out-of-order search responses and renders worktree subtitle & centered snippets cleanly', async () => {
    let resolveFirst!: (value: RpcResult<WorkspaceSearchResult>) => void
    let resolveSecond!: (value: RpcResult<WorkspaceSearchResult>) => void
    searchWorkspaceMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          }),
      )

    render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'old' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })

    fireEvent.change(input, { target: { value: 'terminal' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })

    // Resolve the second (latest) query first
    await act(async () => {
      resolveSecond({
        ok: true,
        value: {
          query: 'terminal',
          truncated: false,
          hits: [
            {
              id: 'worktree:wt-1',
              kind: 'worktree',
              projectId: 'proj-1',
              sessionId: 's1',
              worktreeId: 'wt-1',
              title: 'feat/terminal-direct-port',
              subtitle: 'HEAD · 终端直连优化',
              snippet: 'feat/terminal-direct-port /private/var/folders/raw/secret-path',
              updatedAt: '2026-12-03T12:00:00.000Z',
            },
            {
              id: 'message:m-long',
              kind: 'message',
              projectId: 'proj-1',
              sessionId: 's1',
              messageId: 'm-long',
              title: 'Long Output',
              snippet:
                'Prefix text that is intentionally quite long before reaching the matched terminal keyword near the end.',
              matchStart: 73,
              matchLength: 8,
              updatedAt: '2026-12-03T11:55:00.000Z',
            },
            {
              id: 'file:src/terminal/bridge.ts',
              kind: 'file',
              projectId: 'proj-1',
              filePath: 'src/terminal/bridge.ts',
              title: 'bridge.ts',
              subtitle: 'src/terminal',
              snippet: 'src/terminal/bridge.ts',
            },
          ],
        },
      })
    })

    // Resolve the stale first query afterwards — must be ignored
    await act(async () => {
      resolveFirst({
        ok: true,
        value: {
          query: 'old',
          truncated: false,
          hits: [
            {
              id: 'session:stale',
              kind: 'session',
              projectId: 'proj-1',
              sessionId: 'stale',
              title: 'STALE_RESULT',
              snippet: '',
            },
          ],
        },
      })
    })

    const dialog = screen.getByTestId('workspace-search-dialog')
    expect(within(dialog).queryByText('STALE_RESULT')).toBeNull()
    expect(within(dialog).getByText('HEAD · 终端直连优化')).toBeTruthy()
    expect(dialog.textContent).not.toContain('/private/var/folders/raw/secret-path')
    expect(dialog.textContent).toContain('…')
    expect(within(dialog).getByText('bridge.ts')).toBeTruthy()
  })

  it('supports keyboard wrap navigation, Enter selection without focus steal, Escape focus restore, and Clear button', () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'Trigger'
    document.body.appendChild(trigger)
    trigger.focus()

    const onClose = vi.fn<() => void>()
    const onSelectHit = vi.fn<(hit: WorkspaceSearchHit) => void>()
    const s1 = makeSession({ id: 's1', title: 'First', updatedAt: '2026-12-03T12:00:00.000Z' })
    const s2 = makeSession({ id: 's2', title: 'Second', updatedAt: '2026-12-03T11:00:00.000Z' })

    const { rerender } = render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[s1, s2]}
        onClose={onClose}
        onSelectHit={onSelectHit}
      />,
    )

    const input = screen.getByRole<HTMLInputElement>('combobox')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')

    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(input.value).toBe('')
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()

    // Escape closes and restores focus to trigger on unmount
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(
      <WorkspaceSearchModal
        open={false}
        projectId="proj-1"
        sessions={[s1, s2]}
        onClose={onClose}
        onSelectHit={onSelectHit}
      />,
    )
    expect(document.activeElement).toBe(trigger)

    // Reopen and select via Enter — focus must not jump back to trigger
    rerender(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[s1, s2]}
        onClose={onClose}
        onSelectHit={onSelectHit}
      />,
    )
    const reopenedInput = screen.getByRole('combobox')
    reopenedInput.focus()
    expect(document.activeElement).toBe(reopenedInput)
    fireEvent.keyDown(reopenedInput, { key: 'ArrowDown' })
    fireEvent.keyDown(reopenedInput, { key: 'Enter' })
    expect(onSelectHit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2' }))
    expect(onClose).toHaveBeenCalledTimes(2)

    rerender(
      <WorkspaceSearchModal
        open={false}
        projectId="proj-1"
        sessions={[s1, s2]}
        onClose={onClose}
        onSelectHit={onSelectHit}
      />,
    )
    expect(document.activeElement).not.toBe(trigger)
    trigger.remove()
  })

  it('shows clean empty and RPC error messages', async () => {
    searchWorkspaceMock
      .mockResolvedValueOnce({
        ok: true,
        value: { query: 'missing', hits: [], truncated: false },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'INTERNAL', message: 'Index busy' },
      })

    render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'missing' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })
    expect(screen.getByText('No results for “missing”')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'boom' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })
    expect(screen.getByText('Index busy')).toBeTruthy()
  })

  it('traps Tab and Shift+Tab focus inside the modal for both empty and non-empty queries', () => {
    const outsideButton = document.createElement('button')
    outsideButton.textContent = 'Outside'
    document.body.appendChild(outsideButton)

    render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    const input = screen.getByRole<HTMLInputElement>('combobox')
    input.focus()

    // Empty query: no Clear button, Tab keeps focus on input
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(input)

    // Non-empty query: Tab cycles strictly between input and Clear button
    fireEvent.change(input, { target: { value: 'hello' } })
    const clearButton = screen.getByRole('button', { name: 'Clear search' })
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(clearButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(clearButton)

    outsideButton.remove()
  })

  it('preserves UTF-16 surrogate pairs in centered snippets and displays Side Chat session anchorQuote snippets', async () => {
    const emojiPrefix = '012345678901234567😀😀' // emoji spans UTF-16 code units 18..19 and 20..21
    const snippet = `${emojiPrefix}01234567890123456789terminal match`
    const matchStart = snippet.indexOf('terminal')
    searchWorkspaceMock.mockResolvedValue({
      ok: true,
      value: {
        query: 'terminal',
        truncated: false,
        hits: [
          {
            id: 'session:side-quote',
            kind: 'session',
            projectId: 'proj-1',
            sessionId: 'side-quote',
            parentSessionId: 'root-1',
            title: 'Backpressure check',
            snippet: 'Quoted terminal backpressure threshold from main reply',
            updatedAt: '2026-12-03T12:00:00.000Z',
          },
          {
            id: 'message:emoji-msg',
            kind: 'message',
            projectId: 'proj-1',
            sessionId: 'root-1',
            messageId: 'emoji-msg',
            title: 'Emoji Context',
            snippet,
            matchStart,
            matchLength: 'terminal'.length,
            updatedAt: '2026-12-03T12:00:00.000Z',
          },
        ],
      },
    })

    render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'terminal' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })

    const dialog = screen.getByTestId('workspace-search-dialog')
    // Side chat session hit shows distinct anchorQuote snippet
    expect(dialog.textContent).toContain('Quoted ')
    expect(dialog.textContent).toContain('backpressure threshold from main reply')

    // Centered emoji snippet has no lone UTF-16 surrogates and highlights the exact token
    const marks = dialog.querySelectorAll('mark')
    expect([...marks].some((mark) => mark.textContent === 'terminal')).toBe(true)
    const msgOptionText = screen.getAllByRole('option')[1]?.textContent ?? ''
    expect(msgOptionText).toBe(msgOptionText.toWellFormed())
  })

  it('hydrates collapsed-group/sidebarHidden recent sessions via getSessionCatalog, resets state on projectId change, and guards surrogate/case-fold highlight offsets', async () => {
    const collapsedSession = makeSession({
      id: 'sess-collapsed',
      projectId: 'proj-1',
      title: 'Collapsed Group Session',
      sidebarHidden: true,
      updatedAt: '2026-12-03T13:00:00.000Z',
    })
    const getSessionCatalogMock = vi.fn<
      (projectId: string) => Promise<RpcResult<SessionCatalogPage>>
    >(async (projectId) => ({
      ok: true,
      value: {
        kind: 'page',
        projectId,
        revision: 1,
        sessions: projectId === 'proj-1' ? [collapsedSession] : [],
      },
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        searchWorkspace: searchWorkspaceMock,
        getSessionCatalog: getSessionCatalogMock,
      },
    })

    searchWorkspaceMock.mockResolvedValue({
      ok: true,
      value: {
        query: 'terminal',
        truncated: false,
        hits: [
          {
            id: 'message:casefold',
            kind: 'message',
            projectId: 'proj-1',
            sessionId: 'sess-collapsed',
            messageId: 'casefold',
            title: 'İstanbul terminal check',
            snippet: '🚀abc',
            matchStart: 1, // deliberately inside UTF-16 surrogate pair
            matchLength: 2,
          },
        ],
      },
    })

    const { rerender } = render(
      <WorkspaceSearchModal
        open
        projectId="proj-1"
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    await act(async () => {
      await Promise.resolve()
    })
    const dialog = screen.getByTestId('workspace-search-dialog')
    expect(getSessionCatalogMock).toHaveBeenCalledWith('proj-1')
    expect(within(dialog).getByText('Collapsed Group Session')).toBeTruthy()

    const input = screen.getByRole<HTMLInputElement>('combobox')
    fireEvent.change(input, { target: { value: 'terminal' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })
    const option = within(dialog).getByRole('option')
    const marks = option.querySelectorAll('mark')
    expect(marks[0]?.textContent).toBe('terminal')
    expect(option.textContent).toBe(option.textContent.toWellFormed())

    // Switching projectId remounts WorkspaceSearchDialog via key={projectId} and clears draft/results
    rerender(
      <WorkspaceSearchModal
        open
        projectId="proj-2"
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole<HTMLInputElement>('combobox').value).toBe('')
    expect(screen.getByTestId('workspace-search-dialog').textContent).toContain(
      'No recent sessions in this project',
    )
  })

  it('follows nextCursor across 5-item SessionCatalogPage pages (with CONFLICT retry) so page-2 collapsed sessions rank #1 in 8-item Recent', async () => {
    const projectId = '00000000-0000-4000-8000-000000000001'
    const page1Sessions = Array.from({ length: 5 }, (_, index) =>
      makeSession({
        id: `00000000-0000-4000-8000-00000000010${index}`,
        projectId,
        title: `Newer Created ${index + 1}`,
        createdAt: `2026-12-03T10:0${5 - index}:00.000Z`,
        updatedAt: `2026-12-03T11:0${5 - index}:00.000Z`,
      }),
    )
    const hottestCollapsed = makeSession({
      id: '00000000-0000-4000-8000-000000000199',
      projectId,
      title: 'Hottest Collapsed Session',
      sidebarHidden: true,
      createdAt: '2026-12-03T08:00:00.000Z',
      updatedAt: '2026-12-03T15:00:00.000Z',
    })
    const page2Rest = Array.from({ length: 3 }, (_, index) =>
      makeSession({
        id: `00000000-0000-4000-8000-00000000020${index}`,
        projectId,
        title: `Page 2 Session ${index + 1}`,
        createdAt: `2026-12-03T07:0${3 - index}:00.000Z`,
        updatedAt: `2026-12-03T10:0${3 - index}:00.000Z`,
      }),
    )
    const cursor1: SessionCatalogCursor = {
      projectId,
      revision: 1,
      createdAt: page1Sessions[4]!.createdAt,
      id: page1Sessions[4]!.id,
    }
    const cursor2: SessionCatalogCursor = {
      projectId,
      revision: 2,
      createdAt: page1Sessions[4]!.createdAt,
      id: page1Sessions[4]!.id,
    }
    let page2ConflictInjected = false
    const getSessionCatalogMock = vi.fn<
      (pid: string, cursor?: SessionCatalogCursor) => Promise<RpcResult<SessionCatalogPage>>
    >(async (pid, cursor) => {
      if (!cursor) {
        return {
          ok: true,
          value: {
            kind: 'page',
            projectId: pid,
            revision: page2ConflictInjected ? 2 : 1,
            sessions: page1Sessions,
            nextCursor: page2ConflictInjected ? cursor2 : cursor1,
          },
        }
      }
      if (!page2ConflictInjected) {
        page2ConflictInjected = true
        return { ok: false, error: { code: 'CONFLICT', message: 'Stale cursor' } }
      }
      return {
        ok: true,
        value: {
          kind: 'page',
          projectId: pid,
          revision: 2,
          sessions: [hottestCollapsed, ...page2Rest],
        },
      }
    })
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        searchWorkspace: searchWorkspaceMock,
        getSessionCatalog: getSessionCatalogMock,
      },
    })

    render(
      <WorkspaceSearchModal
        open
        projectId={projectId}
        sessions={page1Sessions}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    await act(async () => {
      for (let i = 0; i < 6; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Drain sequential cursor microtasks deterministically.
        await Promise.resolve()
      }
    })

    const dialog = screen.getByTestId('workspace-search-dialog')
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(8)
    expect(options[0]?.textContent).toContain('Hottest Collapsed Session')
  })

  it('preserves fresher updatedAt from getSessionCatalog over stale props.sessions while still letting archived props.sessions evict entries', async () => {
    const projectId = '00000000-0000-4000-8000-000000000001'
    const staleVisible = makeSession({
      id: '00000000-0000-4000-8000-000000000301',
      projectId,
      title: 'Recently Active Visible Session',
      updatedAt: '2026-12-03T09:00:00.000Z',
    })
    const fresherAuthoritative = {
      ...staleVisible,
      updatedAt: '2026-12-03T16:00:00.000Z',
    }
    const archivedLocally = makeSession({
      id: '00000000-0000-4000-8000-000000000302',
      projectId,
      title: 'Optimistically Archived Session',
      status: 'archived',
      updatedAt: '2026-12-03T15:00:00.000Z',
    })
    const otherVisible = makeSession({
      id: '00000000-0000-4000-8000-000000000303',
      projectId,
      title: 'Other Visible Session',
      updatedAt: '2026-12-03T11:00:00.000Z',
    })
    const getSessionCatalogMock = vi.fn<
      (pid: string, cursor?: SessionCatalogCursor) => Promise<RpcResult<SessionCatalogPage>>
    >(async (pid) => ({
      ok: true,
      value: {
        kind: 'page',
        projectId: pid,
        revision: 1,
        sessions: [
          otherVisible,
          { ...archivedLocally, status: 'idle' as const },
          fresherAuthoritative,
        ],
      },
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        searchWorkspace: searchWorkspaceMock,
        getSessionCatalog: getSessionCatalogMock,
      },
    })

    render(
      <WorkspaceSearchModal
        open
        projectId={projectId}
        sessions={[otherVisible, staleVisible, archivedLocally]}
        onClose={vi.fn<() => void>()}
        onSelectHit={vi.fn<(hit: WorkspaceSearchHit) => void>()}
      />,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const dialog = screen.getByTestId('workspace-search-dialog')
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(2)
    expect(options[0]?.textContent).toContain('Recently Active Visible Session')
    expect(options[1]?.textContent).toContain('Other Visible Session')
    expect(within(dialog).queryByText('Optimistically Archived Session')).toBeNull()
  })

  it('clears stale searchResult on keyboard clear and clamps >200-char pastes cleanly without splitting UTF-16 surrogates', async () => {
    const projectId = '00000000-0000-4000-8000-000000000001'
    const onSelectHit = vi.fn<(hit: WorkspaceSearchHit) => void>()
    const oldHit: WorkspaceSearchHit = {
      id: 'session:old-1',
      kind: 'session',
      projectId,
      sessionId: 'old-1',
      title: 'OLD_STALE_SESSION',
      snippet: '',
    }
    searchWorkspaceMock.mockImplementation(async (input) => {
      const parsed = workspaceSearchInputSchema.parse(input)
      return {
        ok: true,
        value: {
          query: parsed.query,
          truncated: false,
          hits: parsed.query === 'old' ? [oldHit] : [],
        },
      }
    })

    render(
      <WorkspaceSearchModal
        open
        projectId={projectId}
        sessions={[]}
        onClose={vi.fn<() => void>()}
        onSelectHit={onSelectHit}
      />,
    )

    const input = screen.getByRole<HTMLInputElement>('combobox')
    expect(input.maxLength).toBe(WORKSPACE_SEARCH_QUERY_MAX_CHARS)

    // Load results for "old"
    fireEvent.change(input, { target: { value: 'old' } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })
    expect(screen.getByTestId('workspace-search-dialog').textContent).toContain('OLD_STALE_SESSION')

    // Clear via keyboard Backspace/Delete, then immediately type "new"
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.change(input, { target: { value: 'new' } })
    // Before debounce finishes, OLD_STALE_SESSION must NOT reappear and Enter must NOT select it
    expect(screen.getByTestId('workspace-search-dialog').textContent).not.toContain(
      'OLD_STALE_SESSION',
    )
    expect(screen.getByTestId('workspace-search-dialog').textContent).toContain('Searching…')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelectHit).not.toHaveBeenCalled()

    // Paste 250-char string with emoji straddling UTF-16 index 199..200
    const oversizedWithEmoji = `${'a'.repeat(199)}🚀${'b'.repeat(49)}`
    fireEvent.change(input, { target: { value: oversizedWithEmoji } })
    await act(async () => {
      vi.advanceTimersByTime(110)
    })

    const lastCall = searchWorkspaceMock.mock.calls.at(-1)?.[0]
    expect(lastCall?.query.length).toBeLessThanOrEqual(WORKSPACE_SEARCH_QUERY_MAX_CHARS)
    expect(lastCall?.query).toBe(lastCall?.query.toWellFormed())
    expect(lastCall?.query).toBe('a'.repeat(199))
    expect(screen.getByTestId('workspace-search-dialog').textContent).not.toContain(
      'Search is temporarily unavailable.',
    )
  })
})
