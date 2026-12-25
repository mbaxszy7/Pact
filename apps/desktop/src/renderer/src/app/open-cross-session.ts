import type { CollaborationSession, Project } from '@pact/contracts'

export interface OpenCrossSessionDeps {
  readonly isRemoteActive: boolean
  readonly activeHostKey?: string | undefined
  readonly activeSessions:
    | readonly Pick<CollaborationSession, 'id' | 'projectId' | 'status'>[]
    | undefined
  readonly activeProjects?: readonly Pick<Project, 'id' | 'archivedAt'>[] | undefined
  readonly refreshRemoteCatalog?:
    | (() => Promise<
        { readonly projects: readonly Pick<Project, 'id' | 'archivedAt'>[] } | undefined
      >)
    | undefined
  readonly upsertRemoteSession?: ((session: CollaborationSession) => void) | undefined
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

export interface WorkspaceCrossSessionBridge {
  readonly remoteControl: {
    readonly isRemoteActive: boolean
    readonly activeHostKey: string
    readonly getActiveHostKey: () => string
    readonly remoteCatalog?:
      | {
          readonly hostId: string
          readonly sessions: readonly Pick<CollaborationSession, 'id' | 'projectId' | 'status'>[]
          readonly projects: readonly Pick<Project, 'id' | 'archivedAt'>[]
        }
      | undefined
    readonly refreshRemoteHostCatalog: (
      hostId: string,
    ) => Promise<{ readonly projects: readonly Pick<Project, 'id' | 'archivedAt'>[] } | undefined>
    readonly upsertRemoteSession: (session: CollaborationSession, hostId?: string) => void
  }
  readonly localSessions?:
    | readonly Pick<CollaborationSession, 'id' | 'projectId' | 'status'>[]
    | undefined
  readonly localProjects?: readonly Pick<Project, 'id' | 'archivedAt'>[] | undefined
  readonly userSelectionEpochRef: { readonly current: number }
  readonly selectSession: OpenCrossSessionDeps['selectSession']
  readonly openAttentionSession: OpenCrossSessionDeps['openAttentionSession']
  readonly showWarning: OpenCrossSessionDeps['showWarning']
  readonly unavailableMessage: string
}

export function openCrossSessionFromWorkspace(
  bridge: WorkspaceCrossSessionBridge,
  sessionId: string,
  projectId?: string,
): void {
  const { remoteControl, userSelectionEpochRef } = bridge
  const activeRemoteHostId =
    remoteControl.isRemoteActive && remoteControl.activeHostKey.startsWith('remote:')
      ? remoteControl.activeHostKey.slice('remote:'.length)
      : undefined
  const matchingRemoteCatalog =
    activeRemoteHostId && remoteControl.remoteCatalog?.hostId === activeRemoteHostId
      ? remoteControl.remoteCatalog
      : undefined
  openCrossSessionTarget(
    {
      isRemoteActive: remoteControl.isRemoteActive,
      activeHostKey: remoteControl.activeHostKey,
      activeSessions: remoteControl.isRemoteActive
        ? matchingRemoteCatalog?.sessions
        : bridge.localSessions,
      activeProjects: remoteControl.isRemoteActive
        ? matchingRemoteCatalog?.projects
        : bridge.localProjects,
      refreshRemoteCatalog: activeRemoteHostId
        ? () => remoteControl.refreshRemoteHostCatalog(activeRemoteHostId)
        : undefined,
      upsertRemoteSession: activeRemoteHostId
        ? (session) => remoteControl.upsertRemoteSession(session, activeRemoteHostId)
        : undefined,
      selectSession: bridge.selectSession,
      openAttentionSession: bridge.openAttentionSession,
      showWarning: bridge.showWarning,
      unavailableMessage: bridge.unavailableMessage,
      captureNavigationGuard: () => {
        const epoch = userSelectionEpochRef.current
        const hostKey = remoteControl.getActiveHostKey()
        return () =>
          userSelectionEpochRef.current === epoch && remoteControl.getActiveHostKey() === hostKey
      },
    },
    sessionId,
    projectId,
  )
}

/**
 * Navigates to a referenced root Session across the current or another Project.
 * - Local: falls back to `window.pact.locateSessionNavigation` / `openAttentionSession`.
 * - Remote: falls back to `window.pact.resolveNativeSession({ sessionId, targetHostKey })`,
 *   ensures the owning project is present and unarchived in the active remote catalog
 *   (refreshing once if missing), and upserts the session before selecting it.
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

  if (deps.isRemoteActive) {
    if (
      deps.activeHostKey?.startsWith('remote:') &&
      typeof window !== 'undefined' &&
      typeof window.pact?.resolveNativeSession === 'function'
    ) {
      const targetHostKey = deps.activeHostKey
      const isStillCurrent = deps.captureNavigationGuard?.() ?? (() => true)
      const resolveRemote = async (): Promise<void> => {
        try {
          const result = await window.pact.resolveNativeSession({
            sessionId,
            targetHostKey,
          })
          if (!isStillCurrent()) return
          if (!result.ok) {
            deps.showWarning(deps.unavailableMessage)
            return
          }
          const resolved = result.value.session
          if (
            resolved.status === 'archived' ||
            resolved.parentSessionId ||
            result.value.resolvedSideChat
          ) {
            deps.showWarning(deps.unavailableMessage)
            return
          }
          let projectEntry = deps.activeProjects?.find(
            (project) => project.id === resolved.projectId,
          )
          if (!projectEntry && deps.refreshRemoteCatalog) {
            const refreshed = await deps.refreshRemoteCatalog()
            if (!isStillCurrent()) return
            projectEntry = refreshed?.projects.find((project) => project.id === resolved.projectId)
          }
          if (!projectEntry || Boolean(projectEntry.archivedAt)) {
            deps.showWarning(deps.unavailableMessage)
            return
          }
          deps.upsertRemoteSession?.(resolved)
          deps.selectSession(resolved.id, {
            projectId: resolved.projectId,
            skipOpenedRecord: true,
          })
        } catch {
          if (!isStillCurrent()) return
          deps.showWarning(deps.unavailableMessage)
        }
      }
      void resolveRemote()
      return
    }
    deps.showWarning(deps.unavailableMessage)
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
          void deps.openAttentionSession(sessionId)
          return
        }
        const { membership } = result.value
        if (!membership.exists || membership.archived) {
          deps.showWarning(deps.unavailableMessage)
          return
        }
        deps.selectSession(membership.sessionId, {
          projectId: membership.projectId,
        })
      } catch {
        if (!isStillCurrent()) return
        void deps.openAttentionSession(sessionId)
      }
    }
    void locate()
    return
  }

  void deps.openAttentionSession(sessionId)
}
