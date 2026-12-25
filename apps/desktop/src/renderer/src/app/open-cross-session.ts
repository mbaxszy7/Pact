import type { CollaborationSession } from '@pact/contracts'

export interface OpenCrossSessionDeps {
  readonly isRemoteActive: boolean
  readonly activeSessions:
    | readonly Pick<CollaborationSession, 'id' | 'projectId' | 'status'>[]
    | undefined
  readonly selectSession: (
    sessionId: string,
    options?: {
      readonly projectId?: string
      readonly skipOpenedRecord?: boolean
    },
  ) => void
  readonly openAttentionSession: (sessionId: string) => Promise<void>
  readonly showWarning: (message: string) => void
  readonly unavailableMessage: string
  readonly captureNavigationGuard?: (() => () => boolean) | undefined
}

/**
 * Navigates to a referenced root Session across the current or another Project.
 * Falls back to `window.pact.locateSessionNavigation` when the target Project's
 * session list has not been loaded into the local or remote catalog yet.
 */
export function openCrossSessionTarget(
  deps: OpenCrossSessionDeps,
  sessionId: string,
  hintedProjectId?: string,
): void {
  const existing = deps.activeSessions?.find(
    (session) => session.id === sessionId && session.status !== 'archived',
  )
  if (existing) {
    deps.selectSession(existing.id, {
      projectId: existing.projectId,
      ...(deps.isRemoteActive ? { skipOpenedRecord: true } : {}),
    })
    return
  }

  if (
    hintedProjectId &&
    typeof window !== 'undefined' &&
    typeof window.pact?.locateSessionNavigation === 'function'
  ) {
    const isStillCurrent = deps.captureNavigationGuard?.() ?? (() => true)
    const locate = async (): Promise<void> => {
      try {
        const result = await window.pact.locateSessionNavigation({
          projectId: hintedProjectId,
          sessionId,
        })
        if (!isStillCurrent()) return
        if (!result.ok) {
          if (!deps.isRemoteActive) {
            void deps.openAttentionSession(sessionId)
            return
          }
          deps.showWarning(deps.unavailableMessage)
          return
        }
        const { membership } = result.value
        if (!membership.exists || membership.archived) {
          deps.showWarning(deps.unavailableMessage)
          return
        }
        deps.selectSession(membership.sessionId, {
          projectId: membership.projectId,
          ...(deps.isRemoteActive ? { skipOpenedRecord: true } : {}),
        })
      } catch {
        if (!isStillCurrent()) return
        if (!deps.isRemoteActive) {
          void deps.openAttentionSession(sessionId)
          return
        }
        deps.showWarning(deps.unavailableMessage)
      }
    }
    void locate()
    return
  }

  if (deps.isRemoteActive) {
    deps.showWarning(deps.unavailableMessage)
    return
  }
  void deps.openAttentionSession(sessionId)
}
