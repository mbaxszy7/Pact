// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInSessionAdvisorRole,
  type CollaborationSession,
  type DesktopBridge,
  type LocaleSnapshot,
  type Project,
  type RemoteHostCatalogSnapshot,
  type SessionGroup,
  type SupportedUiLocale,
} from '@pact/contracts'

import type { RemoteControlFlow } from '../../app/useRemoteControl'
import type { SessionWorkspaceFlow } from './useSessionWorkspace'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { ProjectNavigation } from './ProjectNavigation'
import {
  installNavigationPages,
  PINNED,
  UNGROUPED,
  type SessionCatalogCache,
} from './session-catalog-cache'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  cleanup()
})

const LOCAL_PROJECT_ID = '00000000-0000-4000-8000-000000000101'
const LOCAL_GROUP_ID = '00000000-0000-4000-8000-000000000102'
const REMOTE_HOST_ID = '11111111111111111111111111111111'
const REMOTE_PROJECT_ID = '00000000-0000-4000-8000-000000000201'

const localProject: Project = {
  id: LOCAL_PROJECT_ID,
  name: 'Pact',
  directoryPath: '/workspace/Pact',
  kind: 'git',
  createdAt: '2026-12-28T00:00:00.000Z',
}

const localGroup: SessionGroup = {
  id: LOCAL_GROUP_ID,
  projectId: LOCAL_PROJECT_ID,
  name: 'Core',
  color: 'blue',
  creationOrdinal: 1,
  position: 0,
  collapsed: false,
  createdAt: '2026-12-28T00:00:00.000Z',
  updatedAt: '2026-12-28T00:00:00.000Z',
}

const remoteProject: Project = {
  id: REMOTE_PROJECT_ID,
  name: 'remote-web-portal',
  directoryPath: '/remote/web-portal',
  kind: 'git',
  createdAt: '2026-12-28T00:00:00.000Z',
}

function makeSession(
  idSuffix: string,
  overrides: Partial<CollaborationSession> = {},
): CollaborationSession {
  const now = '2026-12-28T04:55:00.000Z'
  return {
    id: `00000000-0000-4000-8000-${idSuffix.padStart(12, '0')}`,
    projectId: LOCAL_PROJECT_ID,
    title: `Session ${idSuffix}`,
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: {
      lead: { agentId: 'codex', model: 'gpt-5.4', effort: 'high' },
      roles: [defaultBuiltInSessionAdvisorRole('claude')],
    },
    settingsRevision: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function installLocaleBridge(locale: SupportedUiLocale): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  const bridge: Partial<DesktopBridge> = {
    getClientEnvironment: () => ({
      kind: 'desktop',
      hasLocalWorkspace: true,
      isStandalonePwa: false,
    }),
    getLocaleSettings: async () => ({ ok: true, value: snapshot }),
    updateLocaleSettings: async () => ({ ok: true, value: snapshot }),
    onLocaleChanged: () => () => undefined,
  }
  Reflect.set(window, 'pact', bridge)
}

function stubEnvironment(options: {
  coarsePointer?: boolean | undefined
  innerWidth?: number | undefined
  innerHeight?: number | undefined
  rowTopByText?: Record<string, number> | undefined
}): void {
  const { coarsePointer = false, innerWidth = 1280, innerHeight = 800, rowTopByText = {} } = options
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight })
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn<(query: string) => MediaQueryList>((query) => ({
      matches:
        query === '(prefers-reduced-motion: reduce)'
          ? true
          : query === '(pointer: coarse)' || query === '(hover: none)'
            ? coarsePointer
            : false,
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
      dispatchEvent: vi.fn<() => boolean>(() => false),
    })),
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      if (this instanceof HTMLElement) {
        if (this.hasAttribute('data-pact-session-hover-card')) return 180
        if (this.hasAttribute('data-pact-surface') || this.tagName === 'NAV') return 700
      }
      return 34
    },
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute('data-pact-surface') || this.tagName === 'NAV') {
        return {
          width: 240,
          height: 700,
          top: 0,
          left: 0,
          bottom: 700,
          right: 240,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }
      }
      if (this.classList.contains('pact-nav-session-row')) {
        const text = this.textContent ?? ''
        for (const [needle, top] of Object.entries(rowTopByText)) {
          if (text.includes(needle)) {
            return {
              width: 220,
              height: 34,
              top,
              left: 10,
              bottom: top + 34,
              right: 230,
              x: 10,
              y: top,
              toJSON: () => ({}),
            }
          }
        }
      }
      return {
        width: 220,
        height: 34,
        top: 120,
        left: 10,
        bottom: 154,
        right: 230,
        x: 10,
        y: 120,
        toJSON: () => ({}),
      }
    },
  )
}

function buildWorkspace(sessions: CollaborationSession[]): SessionWorkspaceFlow {
  const pinnedSessions = sessions.filter((s) => Boolean(s.pinnedAt))
  const ungroupedSessions = sessions.filter((s) => !s.pinnedAt && !s.groupId)
  const groupedSessions = sessions.filter((s) => !s.pinnedAt && s.groupId === LOCAL_GROUP_ID)
  const catalog: SessionCatalogCache = installNavigationPages(
    undefined,
    [
      ...(pinnedSessions.length > 0
        ? [
            {
              page: {
                kind: 'page' as const,
                projectId: LOCAL_PROJECT_ID,
                scope: PINNED,
                revision: 1,
                groupRevision: 1,
                hasPinned: true,
                hasGroups: groupedSessions.length > 0,
                sessions: pinnedSessions,
              },
            },
          ]
        : []),
      {
        page: {
          kind: 'page' as const,
          projectId: LOCAL_PROJECT_ID,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 1,
          hasPinned: pinnedSessions.length > 0,
          hasGroups: groupedSessions.length > 0,
          sessions: ungroupedSessions,
        },
      },
      ...(groupedSessions.length > 0
        ? [
            {
              page: {
                kind: 'page' as const,
                projectId: LOCAL_PROJECT_ID,
                scope: { kind: 'group' as const, groupId: LOCAL_GROUP_ID },
                revision: 1,
                groupRevision: 1,
                hasPinned: pinnedSessions.length > 0,
                hasGroups: true,
                sessions: groupedSessions,
              },
            },
          ]
        : []),
    ],
    groupedSessions.length > 0
      ? { kind: 'groups', projectId: LOCAL_PROJECT_ID, revision: 1, groups: [localGroup] }
      : undefined,
  )

  return {
    catalog,
    loading: false,
    creating: false,
    writingOrganization: false,
    checkingWrite: false,
    savingSettings: false,
    renamingSessionId: undefined,
    archivingSessionId: undefined,
    restoringSessionId: undefined,
    pinningSessionId: undefined,
    error: undefined,
    retry: vi.fn<() => void>(),
    setVisibleWindows: vi.fn<SessionWorkspaceFlow['setVisibleWindows']>(),
    retainSelected: vi.fn<SessionWorkspaceFlow['retainSelected']>(),
    loadPage: vi.fn<SessionWorkspaceFlow['loadPage']>(async () => true),
    loadGroups: vi.fn<SessionWorkspaceFlow['loadGroups']>(async () => true),
    browseGroups: vi.fn<SessionWorkspaceFlow['browseGroups']>(async () => ({
      kind: 'groups',
      projectId: LOCAL_PROJECT_ID,
      revision: 1,
      groups: [localGroup],
    })),
    locate: vi.fn<SessionWorkspaceFlow['locate']>(async () => true),
    createGroup: vi.fn<SessionWorkspaceFlow['createGroup']>(async () => undefined),
    updateGroup: vi.fn<SessionWorkspaceFlow['updateGroup']>(async () => undefined),
    moveGroup: vi.fn<SessionWorkspaceFlow['moveGroup']>(async () => undefined),
    dissolveGroup: vi.fn<SessionWorkspaceFlow['dissolveGroup']>(async () => undefined),
    setGroup: vi.fn<SessionWorkspaceFlow['setGroup']>(async () => undefined),
    prepareCreation: vi.fn<SessionWorkspaceFlow['prepareCreation']>(async () => undefined),
    create: vi.fn<SessionWorkspaceFlow['create']>(async () => undefined),
    createWithProjectDefaults: vi.fn<SessionWorkspaceFlow['createWithProjectDefaults']>(
      async () => ({ ok: false, reason: 'error' }),
    ),
    setPinned: vi.fn<SessionWorkspaceFlow['setPinned']>(async () => undefined),
    rename: vi.fn<SessionWorkspaceFlow['rename']>(async () => true),
    archive: vi.fn<SessionWorkspaceFlow['archive']>(async () => true),
    restore: vi.fn<SessionWorkspaceFlow['restore']>(async () => undefined),
    bindWorktree: vi.fn<SessionWorkspaceFlow['bindWorktree']>(async () => undefined),
    recreateWorktree: vi.fn<SessionWorkspaceFlow['recreateWorktree']>(async () => undefined),
    setSidebarHidden: vi.fn<SessionWorkspaceFlow['setSidebarHidden']>(async () => sessions[0]!),
    loadSettings: vi.fn<SessionWorkspaceFlow['loadSettings']>(async () => undefined),
    saveSettings: vi.fn<SessionWorkspaceFlow['saveSettings']>(async () => undefined),
    savePermission: vi.fn<SessionWorkspaceFlow['savePermission']>(async () => true),
    saveSpeed: vi.fn<SessionWorkspaceFlow['saveSpeed']>(async () => true),
  }
}

function buildRemoteControl(remoteSessions: CollaborationSession[]): RemoteControlFlow {
  const snapshot: RemoteHostCatalogSnapshot = {
    hostId: REMOTE_HOST_ID,
    hostName: 'Workstation-Win',
    hostPlatform: 'win32',
    connectionState: 'connected',
    projects: [remoteProject],
    sessions: remoteSessions,
    groups: [],
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal RemoteControlFlow fixture for sidebar hover & icon regression tests.
  return {
    isRemoteActive: false,
    activeHostKey: 'local',
    activeHost: undefined,
    status: {
      relayConfigured: true,
      relayConnected: true,
      hostEnabled: false,
      addedHosts: [
        {
          hostId: REMOTE_HOST_ID,
          name: 'Workstation-Win',
          platform: 'win32',
          connectionState: 'connected',
          addedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
    },
    expandedRemoteHostIds: [REMOTE_HOST_ID],
    catalogStateByHostId: {
      [REMOTE_HOST_ID]: { snapshot, loading: false, error: undefined },
    },
    toggleRemoteHostExpanded: vi.fn<() => void>(),
    setSidebarOrder: vi.fn<() => Promise<void>>(async () => undefined),
    reconnectHost: vi.fn<() => Promise<void>>(async () => undefined),
    refreshRemoteHostCatalog: vi.fn<() => Promise<void>>(async () => undefined),
    loadRemoteSessionPage: vi.fn<() => Promise<void>>(async () => undefined),
    loadRemoteGroupPage: vi.fn<() => Promise<void>>(async () => undefined),
  } as unknown as RemoteControlFlow
}

async function renderSidebar(options: {
  localSessions: CollaborationSession[]
  remoteSessions?: CollaborationSession[]
  locale?: SupportedUiLocale
  selectedSessionId?: string
  coarsePointer?: boolean
  innerWidth?: number
  innerHeight?: number
  rowTopByText?: Record<string, number>
}) {
  const locale = options.locale ?? 'en'
  installLocaleBridge(locale)
  stubEnvironment({
    coarsePointer: options.coarsePointer,
    innerWidth: options.innerWidth,
    innerHeight: options.innerHeight,
    rowTopByText: options.rowTopByText,
  })
  const workspace = buildWorkspace(options.localSessions)
  const remoteControl = options.remoteSessions
    ? buildRemoteControl(options.remoteSessions)
    : undefined
  const onSelectSession = vi.fn<() => void>()
  const onArchiveSession = vi.fn<() => void>()
  const result = render(
    <LocaleProvider>
      <ProjectNavigation
        projects={[localProject]}
        sessions={options.localSessions}
        workspace={workspace}
        loading={false}
        adding={false}
        selectedSessionId={options.selectedSessionId}
        settingsButtonRef={createRef<HTMLButtonElement>()}
        onAddProject={vi.fn<() => void>()}
        onArchiveProject={vi.fn<() => void>()}
        onRenameProject={vi.fn<
          () => Promise<{ ok: false; error: { code: 'VALIDATION'; message: string } }>
        >()}
        onOpenSettings={vi.fn<() => void>()}
        onStartSession={vi.fn<() => void>()}
        onSelectSession={onSelectSession}
        onArchiveSession={onArchiveSession}
        remoteControl={remoteControl}
        onSelectRemoteSession={vi.fn<() => void>()}
      />
    </LocaleProvider>,
  )
  // Flush LocaleProvider's getLocaleSettings() microtask promise.
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  return { ...result, workspace, remoteControl, onSelectSession, onArchiveSession }
}

describe('Sidebar session leading icons and hover card (R01–R14)', () => {
  it('removes MessageSquare and GitBranch from Local and Remote rows while keeping Pin, aria-label, activity indicator, and .pact-nav-session-row isolation (R01–R05)', async () => {
    const pinnedWorktree = makeSession('1', {
      title: 'Pinned Local Worktree',
      pinnedAt: '2026-12-28T04:50:00.000Z',
      worktree: {
        id: '00000000-0000-4000-8000-000000000301',
        branchName: 'feat/hover-card',
        baseRef: 'dev',
        status: 'active',
        canonicalPath: '/tmp/wt-1',
      },
    })
    const activeLocal = makeSession('2', {
      title: 'Active Local Session',
      activity: { state: 'agent_working', agentId: 'codex' },
      hasUnread: true,
    })
    const remotePinnedWorktree = makeSession('3', {
      projectId: REMOTE_PROJECT_ID,
      title: 'Remote Pinned Worktree',
      pinnedAt: '2026-12-28T04:50:00.000Z',
      worktree: {
        id: '00000000-0000-4000-8000-000000000303',
        branchName: 'fix/remote-fade',
        baseRef: 'main',
        status: 'active',
        canonicalPath: '/remote/wt-3',
      },
    })
    const remoteOrdinary = makeSession('4', {
      projectId: REMOTE_PROJECT_ID,
      title: 'Remote Ordinary Session',
      hasUnread: true,
    })

    const { container } = await renderSidebar({
      localSessions: [pinnedWorktree, activeLocal],
      remoteSessions: [remotePinnedWorktree, remoteOrdinary],
    })

    // R01 & R02: Zero MessageSquare or GitBranch icons anywhere in sidebar rows; only Pin on pinned rows.
    expect(container.querySelectorAll('.lucide-message-square')).toHaveLength(0)
    expect(container.querySelectorAll('.lucide-git-branch')).toHaveLength(0)
    expect(container.querySelectorAll('.lucide-pin')).toHaveLength(2)

    // .pact-nav-session-row applies to both local and actionable remote rows; data-session-menu stays local-only.
    expect(container.querySelectorAll('.pact-nav-session-row')).toHaveLength(4)
    expect(container.querySelectorAll('li[data-session-menu]')).toHaveLength(2)

    // R03: Activity / unread indicators remain present.
    expect(screen.getByLabelText('Codex is working')).toBeTruthy()
    expect(screen.getByLabelText('New reply')).toBeTruthy()

    // R04: Worktree aria-label preserved for screen readers.
    expect(
      screen.getByRole('button', {
        name: 'Pinned Local Worktree · Worktree feat/hover-card',
      }),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', {
        name: 'Remote Pinned Worktree · Worktree fix/remote-fade',
      }),
    ).toBeTruthy()

    // R05: Native title suppressed on fine pointer when hover card is enabled.
    const titleSpans = [...container.querySelectorAll('.pact-nav-fade-title')]
    expect(titleSpans.length).toBeGreaterThanOrEqual(4)
    for (const span of titleSpans) {
      expect(span.getAttribute('title')).toBeNull()
    }
  })

  it('handles cold 180ms delay, warm 0ms glide handoff, viewport clamping, prompt/worktree/remote fields, live updates, ghost dismissal, and zh-Hans localization (R06–R14)', async () => {
    const localWorktree = makeSession('11', {
      title: 'Local Worktree Hover Target',
      latestUserPromptPreview: 'Please inspect the sidebar hover timing and card layout',
      groupId: LOCAL_GROUP_ID,
      activity: { state: 'waiting_for_user' },
      updatedAt: '2026-12-28T04:55:00.000Z',
      worktree: {
        id: '00000000-0000-4000-8000-000000000311',
        branchName: 'feat/hover-card',
        baseRef: 'dev',
        status: 'active',
        mergedAt: '2026-12-28T04:59:00.000Z',
        canonicalPath: '/tmp/wt-11',
      },
    })
    const emptyBottomLocal = makeSession('12', {
      title: 'Empty Bottom Session',
      updatedAt: '2026-12-28T04:59:45.000Z',
      settings: {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInSessionAdvisorRole('codex'),
          { ...defaultBuiltInSessionAdvisorRole('agy'), id: 'role-2', slug: 'reviewer' },
        ],
      },
    })
    const remoteSession = makeSession('13', {
      projectId: REMOTE_PROJECT_ID,
      title: 'Remote Workstation-Win Session',
      latestUserPromptPreview: 'Audit remote workspace state.',
      pinnedAt: '2026-12-28T04:00:00.000Z',
      updatedAt: '2026-12-28T03:00:00.000Z',
      worktree: {
        id: '00000000-0000-4000-8000-000000000313',
        branchName: 'fix/missing-wt',
        baseRef: 'main',
        status: 'missing',
        canonicalPath: '/remote/wt-missing',
      },
    })

    const { rerender, workspace, remoteControl } = await renderSidebar({
      localSessions: [localWorktree, emptyBottomLocal],
      remoteSessions: [remoteSession],
      locale: 'en',
      rowTopByText: {
        'Local Worktree Hover Target': 120,
        'Empty Bottom Session': 760,
        'Remote Workstation-Win Session': 260,
      },
    })
    vi.useFakeTimers({
      now: Date.parse('2026-12-28T05:00:00.000Z'),
      toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
    })
    try {
      const localRow = document.querySelector(`[data-session-menu="${localWorktree.id}"]`)!
      const bottomRow = document.querySelector(`[data-session-menu="${emptyBottomLocal.id}"]`)!
      const remoteBtn = document.querySelector(
        'button[aria-label="Remote Workstation-Win Session · Worktree fix/missing-wt"]',
      )!
      expect(remoteBtn).toBeTruthy()
      const remoteRow = remoteBtn.closest('.pact-nav-session-row')!

      // R06: Passing through (< 180ms) never mounts the hover card.
      fireEvent.pointerEnter(localRow)
      act(() => {
        vi.advanceTimersByTime(100)
      })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()
      fireEvent.pointerLeave(localRow)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()

      // Cold open after 180ms renders single portal outside <nav> right edge (240 + 10 = 250px).
      fireEvent.pointerEnter(localRow)
      act(() => {
        vi.advanceTimersByTime(180)
      })
      const shell = document.querySelector<HTMLElement>('[data-pact-session-hover-shell]')!
      const card = document.querySelector<HTMLElement>('[data-pact-session-hover-card]')!
      expect(shell).toBeTruthy()
      expect(shell.getAttribute('data-glide')).toBe('false')
      expect(shell.style.transform).toContain('translate3d(250px, 112px, 0)')
      expect(card.getAttribute('data-open')).toBe('true')
      expect(card.textContent).toContain('Local Worktree Hover Target')
      expect(card.textContent).toContain('Waiting for your reply')
      expect(card.querySelector('[data-pact-session-hover-prompt]')?.textContent).toBe(
        'Please inspect the sidebar hover timing and card layout',
      )
      expect(card.textContent).toContain('Codex · gpt-5.4 · high')
      expect(card.textContent).toContain('+1 role')
      expect(card.textContent).toContain('feat/hover-card → dev')
      expect(card.textContent).toContain('Merged')
      expect(card.textContent).toContain('Pact')
      expect(card.textContent).toContain('Core')
      expect(card.textContent).toContain('5m ago')

      // R07 & R13: Warm handoff to bottom empty session updates immediately (0ms), sets glide=true,
      // clamps top to viewport bottom margin (800 - 180 - 12 = 608px), and omits prompt well.
      fireEvent.pointerLeave(localRow)
      fireEvent.pointerEnter(bottomRow)
      expect(shell.getAttribute('data-glide')).toBe('true')
      expect(shell.style.transform).toContain('translate3d(250px, 608px, 0)')
      expect(card.textContent).toContain('Empty Bottom Session')
      expect(card.querySelector('[data-pact-session-hover-prompt]')).toBeNull()
      expect(card.textContent).toContain('Claude · Default')
      expect(card.textContent).toContain('+2 roles')
      expect(card.textContent).toContain('Just now')

      // R08 & R11: Warm handoff to remote session shows Host / Project, Pinned, Worktree missing, and remote prompt.
      fireEvent.pointerLeave(bottomRow)
      fireEvent.pointerEnter(remoteRow)
      expect(card.textContent).toContain('Remote Workstation-Win Session')
      expect(card.querySelector('[data-pact-session-hover-prompt]')?.textContent).toBe(
        'Audit remote workspace state.',
      )
      expect(card.textContent).toContain('Workstation-Win / remote-web-portal')
      expect(card.textContent).toContain('Pinned')
      expect(card.textContent).toContain('fix/missing-wt → main')
      expect(card.textContent).toContain('Worktree missing')
      expect(card.textContent).toContain('2h ago')

      // R14: Live session projection update refreshes the open card in place; archiving removes the ghost card.
      fireEvent.pointerLeave(remoteRow)
      fireEvent.pointerEnter(localRow)
      const updatedLocalWorktree: CollaborationSession = {
        ...localWorktree,
        latestUserPromptPreview: 'Updated live prompt from session-change push',
      }
      const updatedWorkspace = buildWorkspace([updatedLocalWorktree, emptyBottomLocal])
      rerender(
        <LocaleProvider>
          <ProjectNavigation
            projects={[localProject]}
            sessions={[updatedLocalWorktree, emptyBottomLocal]}
            workspace={updatedWorkspace}
            loading={false}
            adding={false}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={vi.fn<() => void>()}
            onArchiveProject={vi.fn<() => void>()}
            onRenameProject={vi.fn<
              () => Promise<{ ok: false; error: { code: 'VALIDATION'; message: string } }>
            >()}
            onOpenSettings={vi.fn<() => void>()}
            onStartSession={vi.fn<() => void>()}
            onSelectSession={vi.fn<() => void>()}
            onArchiveSession={vi.fn<() => void>()}
            remoteControl={remoteControl}
            onSelectRemoteSession={vi.fn<() => void>()}
          />
        </LocaleProvider>,
      )
      expect(document.querySelector('[data-pact-session-hover-prompt]')?.textContent).toBe(
        'Updated live prompt from session-change push',
      )

      // Archiving the hovered session immediately removes the hover card (zero stale ghost card).
      const archivedWorkspace = buildWorkspace([emptyBottomLocal])
      rerender(
        <LocaleProvider>
          <ProjectNavigation
            projects={[localProject]}
            sessions={[emptyBottomLocal]}
            workspace={archivedWorkspace}
            loading={false}
            adding={false}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={vi.fn<() => void>()}
            onArchiveProject={vi.fn<() => void>()}
            onRenameProject={vi.fn<
              () => Promise<{ ok: false; error: { code: 'VALIDATION'; message: string } }>
            >()}
            onOpenSettings={vi.fn<() => void>()}
            onStartSession={vi.fn<() => void>()}
            onSelectSession={vi.fn<() => void>()}
            onArchiveSession={vi.fn<() => void>()}
            remoteControl={remoteControl}
            onSelectRemoteSession={vi.fn<() => void>()}
          />
        </LocaleProvider>,
      )
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()

      // Dismissals: Escape, scroll, click, and opening ••• menu all dismiss immediately.
      const bottomRowAfter = document.querySelector(`[data-session-menu="${emptyBottomLocal.id}"]`)!
      fireEvent.pointerEnter(bottomRowAfter)
      act(() => {
        vi.advanceTimersByTime(180)
      })
      expect(
        document.querySelector('[data-pact-session-hover-card][data-open="true"]'),
      ).toBeTruthy()
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()

      fireEvent.pointerEnter(bottomRowAfter)
      act(() => {
        vi.advanceTimersByTime(180)
      })
      expect(
        document.querySelector('[data-pact-session-hover-card][data-open="true"]'),
      ).toBeTruthy()
      fireEvent.scroll(screen.getByRole('navigation', { name: 'Projects and Sessions' }))
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()

      // Escape during the cold-open delay cancels opening, and touch pointerType is ignored on hybrid devices.
      fireEvent.pointerEnter(bottomRowAfter)
      act(() => {
        vi.advanceTimersByTime(100)
      })
      fireEvent.keyDown(window, { key: 'Escape' })
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()

      fireEvent.pointerEnter(bottomRowAfter, { pointerType: 'touch' })
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()

      fireEvent.pointerEnter(bottomRowAfter)
      act(() => {
        vi.advanceTimersByTime(180)
      })
      expect(
        document.querySelector('[data-pact-session-hover-card][data-open="true"]'),
      ).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Session Empty Bottom Session actions' }))
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()
      void workspace
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses hover card on coarse pointer (preserving native title) and narrow viewport, and localizes copy in zh-Hans (R05, R09, R10)', async () => {
    vi.useFakeTimers({
      now: Date.parse('2026-12-28T05:00:00.000Z'),
      toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
    })
    try {
      const session = makeSession('21', {
        title: 'Touch Target Session',
        latestUserPromptPreview: 'Check zh-Hans localization',
        updatedAt: '2026-12-28T04:55:00.000Z',
        settings: {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInSessionAdvisorRole('codex')],
        },
      })

      // Coarse pointer: disabled hover card, native title restored.
      const coarseRender = await renderSidebar({
        localSessions: [session],
        coarsePointer: true,
      })
      const coarseRow = coarseRender.container.querySelector(`[data-session-menu="${session.id}"]`)!
      expect(coarseRow.querySelector('.pact-nav-fade-title')?.getAttribute('title')).toBe(
        'Touch Target Session',
      )
      fireEvent.pointerEnter(coarseRow)
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()
      coarseRender.unmount()

      // Narrow viewport (innerWidth 420 -> availableWidth = 420 - 250 - 12 = 158 < 220): suppressed.
      const narrowRender = await renderSidebar({
        localSessions: [session],
        innerWidth: 420,
      })
      const narrowRow = narrowRender.container.querySelector(`[data-session-menu="${session.id}"]`)!
      fireEvent.pointerEnter(narrowRow)
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(document.querySelector('[data-pact-session-hover-card]')).toBeNull()
      narrowRender.unmount()

      // zh-Hans localization renders translated default model, role count, and relative time.
      const zhRender = await renderSidebar({
        localSessions: [session],
        locale: 'zh-Hans',
      })
      const zhRow = zhRender.container.querySelector(`[data-session-menu="${session.id}"]`)!
      fireEvent.pointerEnter(zhRow)
      act(() => {
        vi.advanceTimersByTime(180)
      })
      const zhCard = document.querySelector('[data-pact-session-hover-card][data-open="true"]')!
      expect(zhCard).toBeTruthy()
      expect(zhCard.textContent).toContain('Claude · 默认模型')
      expect(zhCard.textContent).toContain('+1 角色')
      expect(zhCard.textContent).toContain('5 分钟前')
      expect(zhCard.querySelector('[data-pact-session-hover-prompt]')?.textContent).toBe(
        'Check zh-Hans localization',
      )
    } finally {
      vi.useRealTimers()
    }
  })
})
