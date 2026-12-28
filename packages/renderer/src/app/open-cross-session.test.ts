// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInSessionAdvisorRole,
  type CollaborationSession,
  type DesktopBridge,
  type LocatedSessionNavigation,
  type SessionCatalogChange,
} from '@pact/contracts'

import {
  openCrossSessionFromWorkspace,
  openCrossSessionTarget,
  type OpenCrossSessionDeps,
  type WorkspaceCrossSessionBridge,
} from './open-cross-session'

const PROJECT_A = '00000000-0000-4000-8000-000000000301'
const PROJECT_B = '00000000-0000-4000-8000-000000000302'
const SESSION_A = '00000000-0000-4000-8000-000000000311'
const SESSION_B = '00000000-0000-4000-8000-000000000312'
const SIDE_CHAT_B = '00000000-0000-4000-8000-000000000313'

function makeSession(
  id: string,
  projectId: string,
  overrides: Partial<CollaborationSession> = {},
): CollaborationSession {
  const now = '2026-12-20T10:00:00.000Z'
  return {
    id,
    projectId,
    title: 'Remote Session',
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: {
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        capability: 'write',
        speed: 'native',
        permissionMode: 'ask',
        instructions: '',
      },
      roles: [defaultBuiltInSessionAdvisorRole('codex')],
    },
    settingsRevision: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function makeDeps(overrides: Partial<OpenCrossSessionDeps> = {}): OpenCrossSessionDeps {
  return {
    isRemoteActive: false,
    activeSessions: [],
    selectSession: vi.fn<OpenCrossSessionDeps['selectSession']>(),
    openAttentionSession: vi.fn<OpenCrossSessionDeps['openAttentionSession']>(
      async () => undefined,
    ),
    showWarning: vi.fn<OpenCrossSessionDeps['showWarning']>(),
    unavailableMessage: 'Session unavailable',
    ...overrides,
  }
}

describe('openCrossSessionTarget', () => {
  it('selects directly when the target session is already in activeSessions', () => {
    const deps = makeDeps({
      activeSessions: [{ id: SESSION_A, projectId: PROJECT_A, status: 'idle' }],
    })

    openCrossSessionTarget(deps, SESSION_A, PROJECT_A)
    expect(deps.selectSession).toHaveBeenCalledWith(SESSION_A, { projectId: PROJECT_A })
  })

  it('locates a cross-project session asynchronously and ignores stale responses after epoch/host changes', async () => {
    let resolveLocate: ((value: { ok: true; value: LocatedSessionNavigation }) => void) | undefined
    const locateSessionNavigation = vi.fn<DesktopBridge['locateSessionNavigation']>(
      () =>
        new Promise<{ ok: true; value: LocatedSessionNavigation }>((resolve) => {
          resolveLocate = resolve
        }),
    )
    vi.stubGlobal('pact', { locateSessionNavigation })

    let currentEpoch = 1
    const deps = makeDeps({
      captureNavigationGuard: () => {
        const captured = currentEpoch
        return () => currentEpoch === captured
      },
    })

    openCrossSessionTarget(deps, SESSION_B, PROJECT_B)
    expect(locateSessionNavigation).toHaveBeenCalledWith({
      projectId: PROJECT_B,
      sessionId: SESSION_B,
    })

    // User switches session/host before locate returns -> stale response must be dropped.
    currentEpoch = 2
    resolveLocate!({
      ok: true,
      value: {
        membership: {
          exists: true,
          sessionId: SESSION_B,
          projectId: PROJECT_B,
          groupId: null,
          archived: false,
          revision: 1,
        },
        catalogRevision: 1,
        sessions: [],
        groups: [],
        hasGroups: false,
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(deps.selectSession).not.toHaveBeenCalled()
    expect(deps.showWarning).not.toHaveBeenCalled()

    // Fresh navigation while epoch remains unchanged succeeds.
    openCrossSessionTarget(deps, SESSION_B, PROJECT_B)
    resolveLocate!({
      ok: true,
      value: {
        membership: {
          exists: true,
          sessionId: SESSION_B,
          projectId: PROJECT_B,
          groupId: null,
          archived: false,
          revision: 1,
        },
        catalogRevision: 1,
        sessions: [],
        groups: [],
        hasGroups: false,
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(deps.selectSession).toHaveBeenCalledWith(SESSION_B, { projectId: PROJECT_B })
  })

  it('resolves an unpaged remote cross-project session, refreshes catalog when project is missing, upserts, and selects', async () => {
    const resolvedSession = makeSession(SESSION_B, PROJECT_B, { title: 'Remote Billing' })
    const resolveNativeSession = vi.fn<DesktopBridge['resolveNativeSession']>(async () => ({
      ok: true as const,
      value: {
        kind: 'change' as const,
        revision: 3,
        session: resolvedSession,
      } satisfies SessionCatalogChange,
    }))
    vi.stubGlobal('pact', { resolveNativeSession })

    const refreshRemoteCatalog = vi.fn<NonNullable<OpenCrossSessionDeps['refreshRemoteCatalog']>>(
      async () => ({
        projects: [{ id: PROJECT_A }, { id: PROJECT_B }],
      }),
    )
    const upsertRemoteSession = vi.fn<NonNullable<OpenCrossSessionDeps['upsertRemoteSession']>>()
    const deps = makeDeps({
      isRemoteActive: true,
      activeHostKey: 'remote:host-1',
      activeSessions: [],
      activeProjects: [{ id: PROJECT_A }],
      refreshRemoteCatalog,
      upsertRemoteSession,
    })

    openCrossSessionTarget(deps, SESSION_B, PROJECT_B)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(resolveNativeSession).toHaveBeenCalledWith({
      sessionId: SESSION_B,
      targetHostKey: 'remote:host-1',
    })
    expect(refreshRemoteCatalog).toHaveBeenCalledTimes(1)
    expect(upsertRemoteSession).toHaveBeenCalledWith(resolvedSession)
    expect(deps.selectSession).toHaveBeenCalledWith(SESSION_B, {
      projectId: PROJECT_B,
      skipOpenedRecord: true,
    })
    expect(deps.showWarning).not.toHaveBeenCalled()
  })

  it('rejects archived sessions, side-chats, and archived/missing remote projects with warning', async () => {
    const cases: Array<{
      readonly name: string
      readonly change: SessionCatalogChange
      readonly refreshedProjects: readonly { id: string; archivedAt?: string | undefined }[]
    }> = [
      {
        name: 'archived session',
        change: {
          kind: 'change',
          revision: 1,
          session: makeSession(SESSION_B, PROJECT_B, { status: 'archived' }),
        },
        refreshedProjects: [{ id: PROJECT_B }],
      },
      {
        name: 'side-chat resolution',
        change: {
          kind: 'change',
          revision: 1,
          session: makeSession(SESSION_B, PROJECT_B),
          resolvedSideChat: makeSession(SIDE_CHAT_B, PROJECT_B, { parentSessionId: SESSION_B }),
        },
        refreshedProjects: [{ id: PROJECT_B }],
      },
      {
        name: 'archived owning project after catalog refresh',
        change: {
          kind: 'change',
          revision: 1,
          session: makeSession(SESSION_B, PROJECT_B),
        },
        refreshedProjects: [{ id: PROJECT_B, archivedAt: '2026-12-20T00:00:00.000Z' }],
      },
      {
        name: 'missing owning project after catalog refresh',
        change: {
          kind: 'change',
          revision: 1,
          session: makeSession(SESSION_B, PROJECT_B),
        },
        refreshedProjects: [{ id: PROJECT_A }],
      },
    ]

    for (const testCase of cases) {
      const resolveNativeSession = vi.fn<DesktopBridge['resolveNativeSession']>(async () => ({
        ok: true as const,
        value: testCase.change,
      }))
      vi.stubGlobal('pact', { resolveNativeSession })
      const upsertRemoteSession = vi.fn<NonNullable<OpenCrossSessionDeps['upsertRemoteSession']>>()
      const deps = makeDeps({
        isRemoteActive: true,
        activeHostKey: 'remote:host-1',
        activeSessions: [],
        activeProjects: [],
        refreshRemoteCatalog: vi.fn<NonNullable<OpenCrossSessionDeps['refreshRemoteCatalog']>>(
          async () => ({ projects: testCase.refreshedProjects }),
        ),
        upsertRemoteSession,
      })

      openCrossSessionTarget(deps, SESSION_B, PROJECT_B)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential sub-cases share window.pact stub.
      await Promise.resolve()
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential sub-cases share window.pact stub.
      await Promise.resolve()
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential sub-cases share window.pact stub.
      await Promise.resolve()

      expect(deps.showWarning).toHaveBeenCalledWith('Session unavailable')
      expect(upsertRemoteSession).not.toHaveBeenCalled()
      expect(deps.selectSession).not.toHaveBeenCalled()
    }
  })

  it('scopes remote catalog lookup, refresh, and upsert by active hostId in openCrossSessionFromWorkspace', async () => {
    const resolvedSession = makeSession(SESSION_B, PROJECT_B, { title: 'Host-New Session' })
    const resolveNativeSession = vi.fn<DesktopBridge['resolveNativeSession']>(async () => ({
      ok: true as const,
      value: {
        kind: 'change' as const,
        revision: 4,
        session: resolvedSession,
      } satisfies SessionCatalogChange,
    }))
    vi.stubGlobal('pact', { resolveNativeSession })

    const refreshRemoteHostCatalog = vi.fn<
      WorkspaceCrossSessionBridge['remoteControl']['refreshRemoteHostCatalog']
    >(async () => ({
      projects: [{ id: PROJECT_B }],
    }))
    const upsertRemoteSession =
      vi.fn<WorkspaceCrossSessionBridge['remoteControl']['upsertRemoteSession']>()
    const selectSession = vi.fn<WorkspaceCrossSessionBridge['selectSession']>()
    const bridge: WorkspaceCrossSessionBridge = {
      remoteControl: {
        isRemoteActive: true,
        activeHostKey: 'remote:host-new',
        getActiveHostKey: () => 'remote:host-new',
        // Stale catalog from a previously connected host must be ignored.
        remoteCatalog: {
          hostId: 'host-old',
          sessions: [{ id: SESSION_B, projectId: PROJECT_A, status: 'idle' }],
          projects: [{ id: PROJECT_A }],
        },
        refreshRemoteHostCatalog,
        upsertRemoteSession,
      },
      userSelectionEpochRef: { current: 1 },
      selectSession,
      openAttentionSession: vi.fn<WorkspaceCrossSessionBridge['openAttentionSession']>(
        async () => undefined,
      ),
      showWarning: vi.fn<WorkspaceCrossSessionBridge['showWarning']>(),
      unavailableMessage: 'Session unavailable',
    }

    openCrossSessionFromWorkspace(bridge, SESSION_B, PROJECT_B)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(resolveNativeSession).toHaveBeenCalledWith({
      sessionId: SESSION_B,
      targetHostKey: 'remote:host-new',
    })
    expect(refreshRemoteHostCatalog).toHaveBeenCalledWith('host-new')
    expect(upsertRemoteSession).toHaveBeenCalledWith(resolvedSession, 'host-new')
    expect(selectSession).toHaveBeenCalledWith(SESSION_B, {
      projectId: PROJECT_B,
      skipOpenedRecord: true,
    })
  })
})
