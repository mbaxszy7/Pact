// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, LocatedSessionNavigation } from '@pact/contracts'

import { openCrossSessionTarget, type OpenCrossSessionDeps } from './open-cross-session'

const PROJECT_A = '00000000-0000-4000-8000-000000000301'
const PROJECT_B = '00000000-0000-4000-8000-000000000302'
const SESSION_A = '00000000-0000-4000-8000-000000000311'
const SESSION_B = '00000000-0000-4000-8000-000000000312'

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
})
