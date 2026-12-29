// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { DesktopBridge, LocaleSnapshot, ProjectContext } from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { ProjectContextMenu } from './ProjectContextMenu'

const hide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidePopover')
beforeEach(() =>
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value: vi.fn<() => void>(),
  }),
)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  if (hide) Object.defineProperty(HTMLElement.prototype, 'hidePopover', hide)
  else Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover')
})

function fixture() {
  const projectId = crypto.randomUUID()
  const context: ProjectContext = {
    projectId,
    directoryPath: '/workspace/real-folder',
    folderName: 'real-folder',
    git: { state: 'branch', name: 'old-branch' },
  }
  const read = vi
    .fn<DesktopBridge['readProjectContext']>()
    .mockResolvedValue({ ok: true, value: context })
  vi.stubGlobal('pact', { readProjectContext: read })
  const props = {
    projectId,
    visible: true,
    refreshKey: 'initial',
    onNotice: vi.fn<(message: string) => void>(),
  }
  return { context, read, props }
}

it('retains a newer focus refresh behind an in-flight read without publishing the old branch', async () => {
  const f = fixture()
  const old = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readProjectContext']>>>()
  const fresh = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readProjectContext']>>>()
  f.read.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  render(<ProjectContextMenu {...f.props} />)
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  act(() => {
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('focus'))
  })
  expect(f.read).toHaveBeenCalledOnce()
  await act(async () => {
    old.resolve({ ok: true, value: f.context })
  })
  await waitFor(() => expect(f.read).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('button', { name: 'Git branch: old-branch' })).toBeNull()
  await act(async () => {
    fresh.resolve({
      ok: true,
      value: { ...f.context, git: { state: 'branch', name: 'new-branch' } },
    })
  })
  expect(screen.getByRole('button', { name: 'Git branch: new-branch' })).not.toBeNull()
})

it('discards a hidden read and reads current facts once on return', async () => {
  const f = fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readProjectContext']>>>()
  f.read.mockReturnValueOnce(pending.promise)
  const view = render(<ProjectContextMenu {...f.props} />)
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  view.rerender(<ProjectContextMenu {...f.props} visible={false} />)
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await act(async () => pending.resolve({ ok: true, value: f.context }))
  expect(f.read).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: 'Git branch: old-branch' })).toBeNull()
  view.rerender(<ProjectContextMenu {...f.props} />)
  await waitFor(() => expect(f.read).toHaveBeenCalledTimes(2))
  expect(screen.getByRole('button', { name: 'Git branch: old-branch' })).not.toBeNull()
})

it('retains a Run completion refresh while reading and does not retry an unchanged failure', async () => {
  const f = fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readProjectContext']>>>()
  f.read.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('Unavailable'))
  const view = render(<ProjectContextMenu {...f.props} />)
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  view.rerender(<ProjectContextMenu {...f.props} refreshKey="run:completed" />)
  await act(async () => pending.resolve({ ok: true, value: f.context }))
  await waitFor(() => expect(f.read).toHaveBeenCalledTimes(2))
  expect(screen.getByRole('button', { name: 'Git branch: Branch unavailable' })).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Git branch: old-branch' })).toBeNull()
  await act(async () => Promise.resolve())
  expect(f.read).toHaveBeenCalledTimes(2)
})

it('fences the previous keyed Project after a Session switch', async () => {
  const f = fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readProjectContext']>>>()
  const next = { ...f.context, projectId: crypto.randomUUID(), folderName: 'next-folder' }
  f.read.mockReturnValueOnce(pending.promise).mockResolvedValue({ ok: true, value: next })
  const view = render(<ProjectContextMenu key={f.props.projectId} {...f.props} />)
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  view.rerender(<ProjectContextMenu {...f.props} key={next.projectId} projectId={next.projectId} />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Project folder: next-folder' })).not.toBeNull(),
  )
  await act(async () => pending.resolve({ ok: true, value: f.context }))
  expect(screen.getByRole('button', { name: 'Project folder: next-folder' })).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Project folder: real-folder' })).toBeNull()
})

it('does not flicker the worktree switcher open when git state is unavailable before overview loads', async () => {
  const f = fixture()
  f.read.mockResolvedValue({
    ok: true,
    value: { ...f.context, git: { state: 'unavailable' } },
  })
  const listProjectWorktrees = vi
    .fn<() => Promise<unknown>>()
    .mockReturnValue(new Promise(() => undefined))
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })
  render(
    <ProjectContextMenu
      {...f.props}
      canSwitchWorkspace
      onBindWorktree={vi.fn<() => Promise<boolean>>(async () => true)}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  expect(screen.queryByText('Session workspace')).toBeNull()
})

it('renders one-way Main -> Worktree promotion UI (Context carries over, no Main radio) and blocked collaboration state', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const listProjectWorktrees = vi.fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
  listProjectWorktrees.mockResolvedValueOnce({
    ok: true,
    value: {
      projectId: f.props.projectId,
      isGitRepo: true,
      currentBranch: 'dev',
      detachedCommit: null,
      branches: ['dev', 'main'],
      worktrees: [
        {
          id: crypto.randomUUID(),
          projectId: f.props.projectId,
          branchName: 'feat/preserved-branch',
          baseRef: 'dev',
          canonicalPath: '/tmp/wt-preserved',
          status: 'preserved',
          activeSessionId: null,
          activeSessionTitle: null,
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
      ],
      workspaceTransitionAvailability: 'promote_from_main',
    },
  })
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())

  // Open folder popover to trigger listProjectWorktrees with sessionId
  const folderMenu = view.container.querySelector(`#project-folder-${sessionId}`)!
  // Close and re-open popover to fetch updated blocked_collaboration_task state
  await act(async () => {
    const closeEv = new Event('beforetoggle')
    Object.defineProperty(closeEv, 'newState', { value: 'closed' })
    folderMenu.dispatchEvent(closeEv)
  })
  await act(async () => {
    const openEv = new Event('beforetoggle')
    Object.defineProperty(openEv, 'newState', { value: 'open' })
    folderMenu.dispatchEvent(openEv)
  })
  await waitFor(() =>
    expect(listProjectWorktrees).toHaveBeenCalledWith({
      projectId: f.props.projectId,
      sessionId,
    }),
  )
  expect(screen.getByText('Context carries over')).toBeTruthy()
  expect(screen.queryByText('Main checkout')).toBeNull()
  expect(screen.getByText('Create & switch worktree')).toBeTruthy()
  expect(screen.getByText('feat/preserved-branch')).toBeTruthy()

  // Blocked by active Plan/Review collaboration task keeps creation UI visible with disabled CTA and info tooltip
  listProjectWorktrees.mockResolvedValueOnce({
    ok: true,
    value: {
      projectId: f.props.projectId,
      isGitRepo: true,
      currentBranch: 'dev',
      detachedCommit: null,
      branches: ['dev'],
      worktrees: [],
      workspaceTransitionAvailability: 'blocked_collaboration_task',
    },
  })
  // Close and re-open popover to fetch updated blocked_collaboration_task state
  await act(async () => {
    const closeEv = new Event('beforetoggle')
    Object.defineProperty(closeEv, 'newState', { value: 'closed' })
    folderMenu.dispatchEvent(closeEv)
  })
  await act(async () => {
    const openEv = new Event('beforetoggle')
    Object.defineProperty(openEv, 'newState', { value: 'open' })
    folderMenu.dispatchEvent(openEv)
  })
  await waitFor(() =>
    expect(
      screen.getByText(
        'Finish or cancel the active Plan/Review task before switching to an isolated worktree.',
      ),
    ).toBeTruthy(),
  )
  expect(screen.queryByText('Main checkout')).toBeNull()
  const blockedCreateBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Create & switch worktree',
    hidden: true,
  })
  expect(blockedCreateBtn.disabled).toBe(true)
  fireEvent.click(blockedCreateBtn)
  expect(onBindWorktree).not.toHaveBeenCalled()
  const blockedHint = view.container.querySelector(
    '[data-pact-worktree-transition-blocked="blocked_collaboration_task"]',
  )
  expect(blockedHint?.querySelector('[role="tooltip"]')?.textContent).toBe(
    'Finish or cancel the active Plan/Review task before switching to an isolated worktree.',
  )
})

it('guards stale overview across refreshKey/sessionId changes and renders locked worktree UI when locked_in_worktree', async () => {
  const f = fixture()
  const sessionA = crypto.randomUUID()
  const sessionB = crypto.randomUUID()
  const pendingA =
    Promise.withResolvers<Awaited<ReturnType<NonNullable<DesktopBridge['listProjectWorktrees']>>>>()
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockReturnValueOnce(pendingA.promise)
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'locked_in_worktree',
      },
    })
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionA}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())

  // Open popover on sessionA while listProjectWorktrees is still pending -> no switcher rendered prematurely
  const menuA = view.container.querySelector(`#project-folder-${sessionA}`)!
  await act(async () => {
    const ev = new Event('beforetoggle')
    Object.defineProperty(ev, 'newState', { value: 'open' })
    menuA.dispatchEvent(ev)
  })
  expect(screen.queryByText('Create & switch worktree')).toBeNull()

  // Switch to sessionB with an active worktree -> late resolution from sessionA must be ignored
  const worktree = {
    id: crypto.randomUUID(),
    branchName: 'feat/commented-wt',
    baseRef: 'dev',
    canonicalPath: '/tmp/wt-commented',
    status: 'active' as const,
  }
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionB}
      worktree={worktree}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await act(async () => {
    pendingA.resolve({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
  })
  expect(screen.getByText('Locked')).toBeTruthy()
  expect(screen.getAllByText('Copy branch name').length).toBeGreaterThanOrEqual(1)
  expect(screen.queryByText('Create & switch worktree')).toBeNull()
})

it('opens 2-choice Dirty-Main confirmation modal on dirty promote (no checkbox/snapshot text) and handles different_base cleanly', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const headOid = 'a'.repeat(40)
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockResolvedValue({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev', 'main'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
  const inspectMainForWorktreePromotion = vi
    .fn<NonNullable<DesktopBridge['inspectMainForWorktreePromotion']>>()
    .mockResolvedValueOnce({
      ok: true,
      value: {
        isDirty: true,
        dirtyFileCount: 3,
        stagedCount: 1,
        unstagedCount: 1,
        untrackedCount: 1,
        mainHeadOid: headOid,
        targetBaseOid: headOid,
        canCopyLosslessly: true,
        copyBlockedReason: null,
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      value: {
        isDirty: true,
        dirtyFileCount: 2,
        stagedCount: 0,
        unstagedCount: 2,
        untrackedCount: 0,
        mainHeadOid: headOid,
        targetBaseOid: 'b'.repeat(40),
        canCopyLosslessly: false,
        copyBlockedReason: 'different_base',
      },
    })
  vi.stubGlobal('pact', {
    readProjectContext: f.read,
    listProjectWorktrees,
    inspectMainForWorktreePromotion,
  })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())

  // Open folder popover
  const folderMenu = view.container.querySelector(`#project-folder-${sessionId}`)!
  await act(async () => {
    const ev = new Event('beforetoggle')
    Object.defineProperty(ev, 'newState', { value: 'open' })
    folderMenu.dispatchEvent(ev)
  })
  const createBtn = await screen.findByText('Create & switch worktree')

  // 1. Same-HEAD dirty Main -> opens 2-choice modal with 'copy' recommended, ZERO checkbox/snapshot copy
  fireEvent.click(createBtn)
  await screen.findByText('Main directory has uncommitted changes')
  expect(screen.getByText('Bring current changes over')).toBeTruthy()
  expect(screen.getByText('Recommended')).toBeTruthy()
  expect(screen.getByText('Start clean from HEAD')).toBeTruthy()
  expect(document.querySelectorAll('input[type="checkbox"]').length).toBe(0)
  expect(screen.queryByText(/protective snapshot|保护快照/i)).toBeNull()

  fireEvent.click(screen.getByText('Switch to worktree'))
  await waitFor(() =>
    expect(onBindWorktree).toHaveBeenCalledWith(
      { mode: 'new', baseRef: 'dev' },
      { dirtyTransferMode: 'copy', expectedMainHeadOid: headOid },
    ),
  )

  // 2. Different-base dirty Main -> 'copy' disabled, defaults to 'clean'
  fireEvent.click(createBtn)
  await screen.findByText(
    'Unavailable because the target base branch differs from the main directory HEAD.',
  )
  const copyRadio = document.querySelector<HTMLInputElement>('input[value="copy"]')!
  const cleanRadio = document.querySelector<HTMLInputElement>('input[value="clean"]')!
  expect(copyRadio.disabled).toBe(true)
  expect(cleanRadio.checked).toBe(true)

  fireEvent.click(screen.getByText('Switch to worktree'))
  await waitFor(() =>
    expect(onBindWorktree).toHaveBeenLastCalledWith(
      { mode: 'new', baseRef: 'dev' },
      { dirtyTransferMode: 'clean' },
    ),
  )
})

it('fences stale Main-inspection, closes modal on visibility/session change, blocks synchronous double-submit, and preserves branch input on failed bind', async () => {
  const f = fixture()
  const sessionA = crypto.randomUUID()
  const sessionB = crypto.randomUUID()
  const headOid = 'c'.repeat(40)
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockResolvedValue({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
  const deferredInspect =
    Promise.withResolvers<
      Awaited<ReturnType<NonNullable<DesktopBridge['inspectMainForWorktreePromotion']>>>
    >()
  const inspectMainForWorktreePromotion = vi
    .fn<NonNullable<DesktopBridge['inspectMainForWorktreePromotion']>>()
    .mockReturnValueOnce(deferredInspect.promise)
    .mockResolvedValueOnce({
      ok: true,
      value: {
        isDirty: true,
        dirtyFileCount: 1,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        mainHeadOid: headOid,
        targetBaseOid: headOid,
        canCopyLosslessly: true,
        copyBlockedReason: null,
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      value: {
        isDirty: false,
        dirtyFileCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        mainHeadOid: headOid,
        targetBaseOid: headOid,
        canCopyLosslessly: true,
        copyBlockedReason: null,
      },
    })
  vi.stubGlobal('pact', {
    readProjectContext: f.read,
    listProjectWorktrees,
    inspectMainForWorktreePromotion,
  })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => false)
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionA}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())

  const folderMenuA = view.container.querySelector(`#project-folder-${sessionA}`)!
  await act(async () => {
    const ev = new Event('beforetoggle')
    Object.defineProperty(ev, 'newState', { value: 'open' })
    folderMenuA.dispatchEvent(ev)
  })
  const createBtn = await screen.findByText('Create & switch worktree')

  // (c) Synchronous double-click dispatches only ONE inspect RPC
  fireEvent.click(createBtn)
  fireEvent.click(createBtn)
  expect(inspectMainForWorktreePromotion).toHaveBeenCalledTimes(1)

  // (a) Switch session before slow inspect resolves -> stale dirty result must NOT open modal or bind
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionB}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await act(async () => {
    deferredInspect.resolve({
      ok: true,
      value: {
        isDirty: true,
        dirtyFileCount: 1,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        mainHeadOid: headOid,
        targetBaseOid: headOid,
        canCopyLosslessly: true,
        copyBlockedReason: null,
      },
    })
  })
  expect(screen.queryByText('Main directory has uncommitted changes')).toBeNull()
  expect(onBindWorktree).not.toHaveBeenCalled()

  // (b) Open modal on sessionB, then hide (visible=false) -> modal closes immediately
  const folderMenuB = view.container.querySelector(`#project-folder-${sessionB}`)!
  await act(async () => {
    const ev = new Event('beforetoggle')
    Object.defineProperty(ev, 'newState', { value: 'open' })
    folderMenuB.dispatchEvent(ev)
  })
  const createBtnB = await screen.findByText('Create & switch worktree')
  fireEvent.click(createBtnB)
  await screen.findByText('Main directory has uncommitted changes')

  view.rerender(
    <ProjectContextMenu
      {...f.props}
      visible={false}
      sessionId={sessionB}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  expect(screen.queryByText('Main directory has uncommitted changes')).toBeNull()

  // (d) Failed bind (returns false) preserves typed branch name
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      visible
      sessionId={sessionB}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  const branchInput = view.container.querySelector<HTMLInputElement>('input[type="text"]')!
  fireEvent.change(branchInput, { target: { value: 'feat/keep-my-name' } })
  const createBtnB2 = await screen.findByText('Create & switch worktree')
  fireEvent.click(createBtnB2)
  await waitFor(() => expect(onBindWorktree).toHaveBeenCalledOnce())
  expect(branchInput.value).toBe('feat/keep-my-name')
})

it('single-flight prefetches overview on mount, surfaces timeout error with Retry, and joins in-flight request on popover open', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const pending =
    Promise.withResolvers<Awaited<ReturnType<NonNullable<DesktopBridge['listProjectWorktrees']>>>>()
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'main',
        detachedCommit: null,
        branches: ['main', 'dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={vi.fn<() => Promise<boolean>>(async () => true)}
    />,
  )
  await waitFor(() => expect(listProjectWorktrees).toHaveBeenCalledTimes(1))

  // Opening popover while prefetch is still in-flight joins the same Promise (no duplicate RPC)
  const folderMenu = view.container.querySelector(`#project-folder-${sessionId}`)!
  await act(async () => {
    const ev = new Event('beforetoggle')
    Object.defineProperty(ev, 'newState', { value: 'open' })
    folderMenu.dispatchEvent(ev)
  })
  expect(listProjectWorktrees).toHaveBeenCalledTimes(1)
  expect(view.container.querySelector('[data-pact-worktree-overview-loading]')).not.toBeNull()

  // Failure surfaces Retry instead of disappearing silently
  await act(async () => {
    pending.resolve({
      ok: false,
      error: { code: 'TIMEOUT', message: 'Worktree operation exceeded its time limit.' },
    })
  })
  const errorRetryBtn = view.container.querySelector<HTMLButtonElement>(
    '[data-pact-worktree-overview-error] button',
  )
  expect(errorRetryBtn).not.toBeNull()
  fireEvent.click(errorRetryBtn!)
  await screen.findByText('Create & switch worktree')
  expect(listProjectWorktrees).toHaveBeenCalledTimes(2)
})

it('renders decoupled Delivery CTA + Switch back to Main in active worktree popover, auto-cleans untouched in 1 click, and opens 2-choice exit modal when dirty', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const worktreeId = crypto.randomUUID()
  const worktree = {
    id: worktreeId,
    branchName: 'pact/wt-20261226-8fe2f4',
    baseRef: 'feature/worktree-handoff',
    canonicalPath: '/tmp/wt-8fe2f4',
    status: 'active' as const,
  }
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockResolvedValue({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'feature/worktree-handoff',
        detachedCommit: null,
        branches: ['feature/worktree-handoff'],
        worktrees: [],
        workspaceTransitionAvailability: 'exit_to_main',
      },
    })
  const inspectWorktreeForExit = vi
    .fn<NonNullable<DesktopBridge['inspectWorktreeForExit']>>()
    .mockResolvedValueOnce({
      ok: true,
      value: {
        worktreeId,
        branchName: worktree.branchName,
        baseRef: worktree.baseRef,
        mainBranch: 'feature/worktree-handoff',
        mainDetachedCommit: null,
        dirtyFileCount: 0,
        aheadCommitCount: 0,
        mergedIntoBase: false,
        canAutoClean: true,
        hasUnverifiedIgnoredFiles: false,
        statusUnavailableReason: null,
        inspectionFingerprint: 'fp-clean',
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      value: {
        worktreeId,
        branchName: worktree.branchName,
        baseRef: worktree.baseRef,
        mainBranch: 'feature/worktree-handoff',
        mainDetachedCommit: null,
        dirtyFileCount: 2,
        aheadCommitCount: 1,
        mergedIntoBase: false,
        canAutoClean: false,
        hasUnverifiedIgnoredFiles: true,
        statusUnavailableReason: null,
        inspectionFingerprint: 'fp-dirty',
      },
    })
  vi.stubGlobal('pact', {
    readProjectContext: f.read,
    listProjectWorktrees,
    inspectWorktreeForExit,
  })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)
  const onOpenModal = vi.fn<() => void>()
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      worktree={worktree}
      workspaceGeneration={1}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
      worktreeDelivery={{
        status: {
          sessionId,
          worktreeId,
          branchName: worktree.branchName,
          baseRef: worktree.baseRef,
          worktreePath: worktree.canonicalPath,
          worktreeStatus: 'active',
          dirtyFileCount: 3,
          modifiedCount: 3,
          addedCount: 0,
          deletedCount: 0,
          aheadCommitCount: 0,
          behindCommitCount: 0,
          worktreeHeadOid: 'a'.repeat(40),
          baseHeadOid: 'a'.repeat(40),
          mainCurrentBranch: worktree.baseRef,
          mainDetachedCommit: null,
          mainDirtyFileCount: 0,
          authorConfigured: true,
          authorName: 'Dev',
          authorEmail: 'dev@example.com',
          mergeState: 'none',
          preMergeBaseOid: null,
          mergedCommitOid: null,
          mergedAt: null,
          canCommit: true,
          commitBlockReason: null,
          canSquashMerge: false,
          mergeBlockCode: 'worktree_dirty',
          mergeBlockReason: 'Commit first',
          canUndoMerge: false,
          undoBlockReason: null,
          conflictPaths: [],
          defaultCommitMessage: 'fix',
        },
        loading: false,
        error: undefined,
        onOpenModal,
        onArchiveAndClean: vi.fn<() => void>(),
      }}
    />,
  )

  // Wait for prefetched exit_to_main availability
  const exitTrigger = await waitFor(() => {
    const btn = view.container.querySelector<HTMLButtonElement>('[data-pact-worktree-exit-trigger]')
    expect(btn).not.toBeNull()
    return btn!
  })
  // Delivery CTA remains visible alongside Switch back to Main, and Locked badge is hidden
  expect(screen.getByText('Commit changes…')).toBeTruthy()
  expect(screen.queryByText('Locked')).toBeNull()

  // 1. Untouched worktree -> 1-click auto-clean switch without modal
  fireEvent.click(exitTrigger)
  await waitFor(() =>
    expect(onBindWorktree).toHaveBeenCalledWith(
      {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: false,
        expectedWorktreeId: worktreeId,
        expectedWorkspaceGeneration: 1,
        inspectionFingerprint: 'fp-clean',
      },
      undefined,
    ),
  )
  expect(document.querySelector('[data-pact-worktree-exit-modal]')).toBeNull()

  // 2. Dirty/ahead + unverified ignored files worktree -> opens 2-choice modal with localized ignored note and remove radio enabled
  fireEvent.click(exitTrigger)
  await screen.findByText('Worktree has unmerged changes')
  expect(
    screen.getByText(/Contains local ignored files \(e\.g\. build output or modified \.env\)/i),
  ).toBeTruthy()
  expect(document.querySelectorAll('input[type="checkbox"]').length).toBe(0)
  expect(screen.queryByText(/protective snapshot|保护快照/i)).toBeNull()
  fireEvent.click(screen.getByText('Discard uncommitted changes & remove worktree folder'))
  fireEvent.click(screen.getByText('Remove & switch to Main'))
  await waitFor(() =>
    expect(onBindWorktree).toHaveBeenLastCalledWith(
      {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: true,
        expectedWorktreeId: worktreeId,
        expectedWorkspaceGeneration: 1,
        inspectionFingerprint: 'fp-dirty',
      },
      undefined,
    ),
  )
})

it('clears stale overview on refreshKey failure with Retry and avoids false Locked badge on active worktree overview error', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const worktreeId = crypto.randomUUID()
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: 'TIMEOUT', message: 'Timed out refreshing worktrees.' },
    })
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      refreshKey="r1"
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={vi.fn<() => Promise<boolean>>(async () => true)}
    />,
  )
  await screen.findByText('Create & switch worktree')

  // Refresh key advances to r2 and fails -> stale overview cleared, Retry shown (not deadlocked disabled buttons)
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      refreshKey="r2"
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={vi.fn<() => Promise<boolean>>(async () => true)}
    />,
  )
  await waitFor(() =>
    expect(view.container.querySelector('[data-pact-worktree-overview-error]')).not.toBeNull(),
  )
  fireEvent.click(
    view.container.querySelector<HTMLButtonElement>('[data-pact-worktree-overview-error] button')!,
  )
  await screen.findByText('Create & switch worktree')

  // Active non-empty worktree whose overview fails -> must NOT show Locked, must show Retry and recover Switch back to Main
  listProjectWorktrees
    .mockResolvedValueOnce({
      ok: false,
      error: { code: 'TIMEOUT', message: 'Timed out on worktree.' },
    })
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'dev',
        detachedCommit: null,
        branches: ['dev'],
        worktrees: [],
        workspaceTransitionAvailability: 'exit_to_main',
      },
    })
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      refreshKey="r3"
      worktree={{
        id: worktreeId,
        branchName: 'feat/active',
        baseRef: 'dev',
        canonicalPath: '/tmp/wt-active',
        status: 'active',
      }}
      canSwitchWorkspace
      isEmptySession={false}
      onBindWorktree={vi.fn<() => Promise<boolean>>(async () => true)}
    />,
  )
  await waitFor(() =>
    expect(view.container.querySelector('[data-pact-worktree-overview-error]')).not.toBeNull(),
  )
  expect(screen.queryByText('Locked')).toBeNull()
  fireEvent.click(
    view.container.querySelector<HTMLButtonElement>('[data-pact-worktree-overview-error] button')!,
  )
  await waitFor(() =>
    expect(view.container.querySelector('[data-pact-worktree-exit-trigger]')).not.toBeNull(),
  )
})

it('keeps New isolated worktree visible with disabled CTA and active-work info tooltip during foreground runs, skips worktree RPC, and stays hidden on non-Git projects', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  f.read.mockResolvedValueOnce({
    ok: true,
    value: {
      ...f.context,
      folderName: 'web-portal',
      git: { state: 'branch', name: 'feature/ui/demo' },
    },
  })
  const listProjectWorktrees = vi.fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })

  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      canSwitchWorkspace={false}
      workspaceSwitchBlockedByActiveWork
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )

  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  expect(listProjectWorktrees).not.toHaveBeenCalled()
  expect(screen.getByText('New isolated worktree')).toBeTruthy()
  expect(screen.getByText('Context carries over')).toBeTruthy()
  expect(screen.queryByText('Main checkout')).toBeNull()
  expect(screen.getByText('Base: feature/ui/demo')).toBeTruthy()

  const createBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Create & switch worktree',
    hidden: true,
  })
  expect(createBtn.disabled).toBe(true)
  fireEvent.click(createBtn)
  expect(onBindWorktree).not.toHaveBeenCalled()

  const blockedHint = view.container.querySelector(
    '[data-pact-worktree-transition-blocked="blocked_active_work"]',
  )!
  expect(blockedHint).not.toBeNull()
  const infoButton = blockedHint.querySelector<HTMLButtonElement>('button')!
  expect(infoButton.getAttribute('aria-label')).toBe(
    'Finish active work before switching to an isolated worktree.',
  )
  expect(blockedHint.querySelector('[role="tooltip"]')?.textContent).toBe(
    'Finish active work before switching to an isolated worktree.',
  )

  // Escape dismisses tooltip cleanly (preventing popover light-dismiss) and mouse enter restores it
  const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  act(() => {
    infoButton.dispatchEvent(escEvent)
  })
  expect(escEvent.defaultPrevented).toBe(true)
  expect(blockedHint.querySelector('[role="tooltip"]')).toBeNull()
  fireEvent.mouseEnter(blockedHint)
  expect(blockedHint.querySelector('[role="tooltip"]')?.textContent).toBe(
    'Finish active work before switching to an isolated worktree.',
  )

  // Tab navigation stays open inside folderMenu so keyboard users can reach infoButton, and closes at boundaries
  const folderMenu = view.container.querySelector<HTMLDivElement>(`#project-folder-${sessionId}`)!
  const hidePopoverSpy = vi.spyOn(folderMenu, 'hidePopover')
  infoButton.focus()
  fireEvent.keyDown(infoButton, { key: 'Tab' })
  expect(hidePopoverSpy).not.toHaveBeenCalled()
  fireEvent.keyDown(infoButton, { key: 'Tab', shiftKey: true })
  expect(hidePopoverSpy).toHaveBeenCalledTimes(1)

  // Non-Git project stays plain folder menu even when active work is running
  const nonGitProjectId = crypto.randomUUID()
  f.read.mockResolvedValueOnce({
    ok: true,
    value: {
      projectId: nonGitProjectId,
      directoryPath: '/workspace/plain-dir',
      folderName: 'plain-dir',
      git: { state: 'none' },
    },
  })
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      key={nonGitProjectId}
      projectId={nonGitProjectId}
      sessionId={sessionId}
      refreshKey="non-git"
      canSwitchWorkspace={false}
      workspaceSwitchBlockedByActiveWork
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledTimes(2))
  expect(screen.queryByText('New isolated worktree')).toBeNull()
  expect(view.container.querySelector('[data-pact-worktree-transition-blocked]')).toBeNull()
})

it('renders disabled Switch back to Main with exit tooltip during active worktree runs in en and zh-Hans without a false Locked badge', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const worktree = {
    id: crypto.randomUUID(),
    branchName: 'feat/active-wt',
    baseRef: 'dev',
    canonicalPath: '/tmp/wt-active',
    status: 'active' as const,
  }
  const listProjectWorktrees = vi.fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
  let onLocaleChangedListener: ((snapshot: LocaleSnapshot) => void) | undefined
  vi.stubGlobal('pact', {
    readProjectContext: f.read,
    listProjectWorktrees,
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true as const,
      value: {
        requested: { preference: 'en' as const, revision: 1 },
        effective: {
          locale: 'en' as const,
          systemLocale: 'en' as const,
          direction: 'ltr' as const,
          revision: 1,
        },
      },
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(),
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>((listener) => {
      onLocaleChangedListener = listener
      return () => undefined
    }),
  })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)

  const view = render(
    <LocaleProvider>
      <ProjectContextMenu
        {...f.props}
        sessionId={sessionId}
        worktree={worktree}
        canSwitchWorkspace={false}
        workspaceSwitchBlockedByActiveWork
        isEmptySession={false}
        onBindWorktree={onBindWorktree}
      />
    </LocaleProvider>,
  )

  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  expect(listProjectWorktrees).not.toHaveBeenCalled()
  expect(screen.queryByText('Locked')).toBeNull()

  const exitTrigger = view.container.querySelector<HTMLButtonElement>(
    '[data-pact-worktree-exit-trigger]',
  )!
  expect(exitTrigger).not.toBeNull()
  expect(exitTrigger.disabled).toBe(true)

  const blockedHint = view.container.querySelector(
    '[data-pact-worktree-transition-blocked="blocked_active_work"]',
  )!
  expect(blockedHint.querySelector('[role="tooltip"]')?.textContent).toBe(
    'Finish active work before switching back to Main.',
  )

  await act(async () => {
    onLocaleChangedListener?.({
      requested: { preference: 'zh-Hans', revision: 2 },
      effective: { locale: 'zh-Hans', systemLocale: 'en', direction: 'ltr', revision: 2 },
    })
  })
  expect(blockedHint.querySelector('[role="tooltip"]')?.textContent).toBe(
    '请等待当前任务完成后再切回主目录。',
  )

  // Archived or side-chat worktree (workspaceSwitchBlockedByActiveWork=false) stays Locked with no blocked hint
  view.rerender(
    <LocaleProvider>
      <ProjectContextMenu
        {...f.props}
        sessionId={sessionId}
        worktree={worktree}
        canSwitchWorkspace={false}
        workspaceSwitchBlockedByActiveWork={false}
        isEmptySession={false}
        onBindWorktree={onBindWorktree}
      />
    </LocaleProvider>,
  )
  expect(screen.getByText('已锁定')).toBeTruthy()
  expect(view.container.querySelector('[data-pact-worktree-transition-blocked]')).toBeNull()
})

it('handles empty bound worktree copy/branch isolation, authoritative isGitRepo=false, and idle -> running -> idle roundtrip', async () => {
  const f = fixture()
  const sessionId = crypto.randomUUID()
  const worktree = {
    id: crypto.randomUUID(),
    branchName: 'pact/wt-empty-branch',
    baseRef: 'main',
    canonicalPath: '/tmp/wt-empty',
    status: 'active' as const,
  }
  f.read.mockResolvedValue({
    ok: true,
    value: {
      ...f.context,
      folderName: 'web-portal',
      git: { state: 'branch', name: 'pact/wt-empty-branch' },
    },
  })
  const listProjectWorktrees = vi
    .fn<NonNullable<DesktopBridge['listProjectWorktrees']>>()
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: false,
        currentBranch: null,
        detachedCommit: null,
        branches: [],
        worktrees: [],
        workspaceTransitionAvailability: 'not_git',
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      value: {
        projectId: f.props.projectId,
        isGitRepo: true,
        currentBranch: 'main',
        detachedCommit: null,
        branches: ['main'],
        worktrees: [],
        workspaceTransitionAvailability: 'promote_from_main',
      },
    })
  const onBindWorktree = vi.fn<() => Promise<boolean>>(async () => true)
  vi.stubGlobal('pact', { readProjectContext: f.read, listProjectWorktrees })

  // 1. Empty session already bound to a worktree during first-send active work:
  // must NOT leak worktree branch into Main checkout / Base selector and must use enter copy on New isolated worktree card
  const view = render(
    <ProjectContextMenu
      {...f.props}
      sessionId={sessionId}
      worktree={worktree}
      canSwitchWorkspace={false}
      workspaceSwitchBlockedByActiveWork
      isEmptySession
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  expect(screen.getByText('Base: HEAD')).toBeTruthy()
  expect(screen.queryByText('Base: pact/wt-empty-branch')).toBeNull()
  expect(
    view.container.querySelector(
      '[data-pact-worktree-transition-blocked="blocked_active_work"] [role="tooltip"]',
    )?.textContent,
  ).toBe('Finish active work before switching to an isolated worktree.')

  // 2. Authoritative isGitRepo=false from listProjectWorktrees is NOT overridden when a run starts
  const mainSessionId = crypto.randomUUID()
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={mainSessionId}
      refreshKey="r-notgit"
      canSwitchWorkspace
      workspaceSwitchBlockedByActiveWork={false}
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(listProjectWorktrees).toHaveBeenCalledTimes(1))
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={mainSessionId}
      refreshKey="r-notgit-running"
      canSwitchWorkspace={false}
      workspaceSwitchBlockedByActiveWork
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  expect(screen.queryByText('New isolated worktree')).toBeNull()

  // 3. Idle -> running -> idle roundtrip re-fetches listProjectWorktrees and re-enables Create & switch worktree
  view.rerender(
    <ProjectContextMenu
      {...f.props}
      sessionId={mainSessionId}
      refreshKey="r-idle-again"
      canSwitchWorkspace
      workspaceSwitchBlockedByActiveWork={false}
      isEmptySession={false}
      onBindWorktree={onBindWorktree}
    />,
  )
  await waitFor(() => expect(listProjectWorktrees).toHaveBeenCalledTimes(2))
  const createBtn = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Create & switch worktree',
    hidden: true,
  })
  expect(createBtn.disabled).toBe(false)
})
