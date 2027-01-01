import type { RefObject } from 'react'

import type { CollaborationSession, Project, ProjectScript } from '@pact/contracts'

import type { useWorkspaceTerminals } from '../../components/terminal/useWorkspaceTerminals'
import type { SettingsPage } from '../../components/workspace/SettingsNavigation'
import type { SessionWorkspaceFlow } from '../../components/workspace/useSessionWorkspace'

import { useKeybinding } from './KeybindingsProvider'

export interface UseWorkspaceKeybindingsInput {
  readonly platform?: string | undefined
  readonly workspaceRootRef?: RefObject<HTMLElement | null> | undefined
  readonly settingsPage: SettingsPage
  readonly creatingProject: boolean
  readonly projectDefaultsOpen: boolean
  readonly nativePresentationSuspended: boolean
  readonly remoteActive: boolean
  readonly activeRemoteHostId?: string | undefined
  readonly activeProject?: Project | undefined
  readonly selectedSession?: CollaborationSession | undefined
  readonly archivedSession: boolean
  readonly visibleSessions: readonly CollaborationSession[]
  readonly sessionWorkspace: SessionWorkspaceFlow
  readonly searchOpen: boolean
  readonly onToggleSearch: () => void
  readonly activeTerminalProjectId?: string | undefined
  readonly activeTerminalOpen: boolean
  readonly terminalReadOnly: boolean
  readonly isContextExpanded: boolean
  readonly workspaceTerminals: ReturnType<typeof useWorkspaceTerminals>
  readonly onToggleTerminal: () => void
  readonly scriptsAvailable: boolean
  readonly primaryScript?: ProjectScript | undefined
  readonly runningScriptId?: string | undefined
  readonly onRunPrimaryScript?: ((script: ProjectScript) => void) | undefined
  readonly onOpenManageScripts?: (() => void) | undefined
  readonly isInspectorOpen: boolean
  readonly effectiveActiveTab: string
  readonly isPlanActive: boolean
  readonly planAvailable: boolean
  readonly changesAvailable: boolean
  readonly fileAvailable: boolean
  readonly sideChatsAvailable: boolean
  readonly sessionSettingsAvailable: boolean
  readonly activePreviewFilePath?: string | undefined
  readonly showingHtmlFilePreview: boolean
  readonly onTogglePlan: () => void
  readonly onToggleChanges: () => void
  readonly onToggleFile: () => void
  readonly onToggleSideChats?: (() => void) | undefined
  readonly onNewSideChat?: (() => void) | undefined
  readonly onToggleSessionSettings?: (() => void) | undefined
  readonly onToggleExpandInspector: () => void
  readonly onCloseActivePreview: () => void
  readonly onCloseInspector: () => void
  readonly onStartSession: (
    projectId: string,
    groupId?: string,
    options?: { forceForm?: boolean },
  ) => void
  readonly onStartRemoteSession?:
    | ((
        hostId: string,
        projectId: string,
        groupId?: string,
        options?: { forceForm?: boolean },
      ) => void)
    | undefined
  readonly onSelectSession: (sessionId: string, options?: { targetHostKey?: string }) => void
  readonly onSelectRemoteSession?:
    | ((hostId: string, projectId: string, sessionId: string) => void)
    | undefined
  readonly onArchiveSession: (
    sessionId: string,
    options?: { defaultWorktreeDisposition?: 'keep' | 'remove'; targetHostKey?: string },
  ) => void
  readonly onNotice?: ((message: string) => void) | undefined
}

function isNarrowOverlayBlocking(): boolean {
  if (typeof document === 'undefined') return false
  return Boolean(
    document.querySelector(
      '[data-workspace-viewport="mobile"] #workspace-navigation[data-open="true"]',
    ) || document.querySelector('.workspace-context-overlay[data-open="true"]'),
  )
}

function collectOrderedNavigableSessions(
  visibleSessions: readonly CollaborationSession[],
  activeProjectId: string | undefined,
): readonly CollaborationSession[] {
  const eligible = visibleSessions.filter(
    (s) => !s.parentSessionId && s.status !== 'archived' && !s.sidebarHidden,
  )
  if (eligible.length <= 1) return eligible

  if (typeof document !== 'undefined') {
    const byId = new Map(eligible.map((s) => [s.id, s]))
    const orderedFromDom: CollaborationSession[] = []
    const seen = new Set<string>()
    const nodes = document.querySelectorAll<HTMLElement>(
      '#workspace-navigation [data-shortcut-session-id]',
    )
    for (const node of nodes) {
      const id = node.dataset.shortcutSessionId
      if (id && !seen.has(id) && byId.has(id)) {
        seen.add(id)
        orderedFromDom.push(byId.get(id)!)
      }
    }
    if (orderedFromDom.length > 0) {
      for (const s of eligible) {
        if (!seen.has(s.id) && (!activeProjectId || s.projectId === activeProjectId)) {
          seen.add(s.id)
          orderedFromDom.push(s)
        }
      }
      return orderedFromDom
    }
  }

  const scoped = activeProjectId
    ? eligible.filter((s) => s.projectId === activeProjectId)
    : eligible
  const list = scoped.length > 0 ? scoped : eligible
  return [...list].toSorted((a, b) => {
    const aPinned = Boolean(a.pinnedAt)
    const bPinned = Boolean(b.pinnedAt)
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

export function useWorkspaceKeybindings(input: UseWorkspaceKeybindingsInput): void {
  const workspaceActive =
    !input.settingsPage &&
    !input.creatingProject &&
    !input.projectDefaultsOpen &&
    !input.nativePresentationSuspended
  const scopeRef = input.workspaceRootRef

  // 1. Workspace Search (`Mod+K`, secondary `Mod+Shift+K`)
  useKeybinding(
    'search.toggle',
    () => {
      input.onToggleSearch()
    },
    {
      enabled: Boolean(
        input.activeProject && !input.settingsPage && !input.nativePresentationSuspended,
      ),
      modalPolicy: input.searchOpen ? 'always' : 'search-exceptions',
      scopeRef,
      platformHint: input.platform,
    },
  )

  // 2. Terminal Toggle (`Ctrl+` `) & Terminal New (`Ctrl+Shift+` `)
  useKeybinding(
    'terminal.toggle',
    () => {
      if (isNarrowOverlayBlocking()) return false
      input.onToggleTerminal()
      return true
    },
    {
      enabled: Boolean(
        workspaceActive && input.activeTerminalProjectId && !input.isContextExpanded,
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'terminal.new',
    () => {
      if (!input.activeTerminalProjectId || input.terminalReadOnly || isNarrowOverlayBlocking()) {
        return false
      }
      const sessionId =
        input.selectedSession?.projectId === input.activeTerminalProjectId
          ? input.selectedSession.id
          : undefined
      void input.workspaceTerminals.createTab(input.activeTerminalProjectId, { sessionId })
      return true
    },
    {
      enabled: Boolean(
        workspaceActive &&
        input.activeTerminalProjectId &&
        !input.terminalReadOnly &&
        !input.isContextExpanded,
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )

  // 3. Project Scripts Menu & Primary Script
  useKeybinding(
    'terminal.openScriptsMenu',
    () => {
      if (typeof document !== 'undefined') {
        const dockMenuBtn = document.querySelector<HTMLButtonElement>(
          '[data-project-scripts-menu-trigger]',
        )
        if (dockMenuBtn && !dockMenuBtn.disabled && !dockMenuBtn.closest('[hidden], [inert]')) {
          dockMenuBtn.click()
          return true
        }
        const quickPopover = document.querySelector<HTMLElement>(
          '[data-pact-quick-scripts-popover]',
        )
        if (quickPopover && typeof quickPopover.showPopover === 'function') {
          try {
            if (quickPopover.matches(':popover-open')) quickPopover.hidePopover()
            else quickPopover.showPopover()
            return true
          } catch {
            // Fall through to manage modal when Popover API is unavailable.
          }
        }
      }
      if (input.onOpenManageScripts) {
        input.onOpenManageScripts()
        return true
      }
      return false
    },
    {
      enabled: workspaceActive && (input.scriptsAvailable || Boolean(input.onOpenManageScripts)),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'terminal.runPrimaryScript',
    () => {
      if (!input.primaryScript || !input.onRunPrimaryScript || input.runningScriptId) {
        return false
      }
      input.onRunPrimaryScript(input.primaryScript)
      return true
    },
    {
      enabled: Boolean(
        workspaceActive &&
        input.scriptsAvailable &&
        input.primaryScript &&
        input.onRunPrimaryScript &&
        !input.runningScriptId,
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )

  // 4. Sessions: New, New with Options, Prev, Next, 1-9, Pin, Rename, Archive
  const triggerCreateSession = (forceForm: boolean): void => {
    if (!input.activeProject) return
    if (input.remoteActive && input.activeRemoteHostId && input.onStartRemoteSession) {
      input.onStartRemoteSession(
        input.activeRemoteHostId,
        input.activeProject.id,
        undefined,
        forceForm ? { forceForm: true } : undefined,
      )
    } else {
      input.onStartSession(
        input.activeProject.id,
        undefined,
        forceForm ? { forceForm: true } : undefined,
      )
    }
  }

  useKeybinding('session.new', () => triggerCreateSession(false), {
    enabled: Boolean(workspaceActive && input.activeProject),
    scopeRef,
    platformHint: input.platform,
  })

  useKeybinding('session.newWithOptions', () => triggerCreateSession(true), {
    enabled: Boolean(workspaceActive && input.activeProject),
    scopeRef,
    platformHint: input.platform,
  })

  const selectResolvedSession = (target: CollaborationSession): void => {
    if (target.id === input.selectedSession?.id) return
    if (input.remoteActive && input.activeRemoteHostId && input.onSelectRemoteSession) {
      input.onSelectRemoteSession(input.activeRemoteHostId, target.projectId, target.id)
    } else {
      input.onSelectSession(target.id, { targetHostKey: 'local' })
    }
  }

  useKeybinding(
    'session.previous',
    () => {
      const list = collectOrderedNavigableSessions(input.visibleSessions, input.activeProject?.id)
      if (list.length === 0) return false
      const currentIdx = list.findIndex((s) => s.id === input.selectedSession?.id)
      const target =
        currentIdx <= 0 ? list[list.length - 1]! : list[(currentIdx - 1) % list.length]!
      selectResolvedSession(target)
      return true
    },
    {
      enabled: workspaceActive && input.visibleSessions.length > 0,
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'session.next',
    () => {
      const list = collectOrderedNavigableSessions(input.visibleSessions, input.activeProject?.id)
      if (list.length === 0) return false
      const currentIdx = list.findIndex((s) => s.id === input.selectedSession?.id)
      const target = currentIdx < 0 ? list[0]! : list[(currentIdx + 1) % list.length]!
      selectResolvedSession(target)
      return true
    },
    {
      enabled: workspaceActive && input.visibleSessions.length > 0,
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'session.selectByIndex',
    ({ digitIndex }) => {
      if (digitIndex === undefined) return false
      const list = collectOrderedNavigableSessions(input.visibleSessions, input.activeProject?.id)
      const target = list[digitIndex]
      if (!target) return false
      selectResolvedSession(target)
      return true
    },
    {
      enabled: workspaceActive && input.visibleSessions.length > 0,
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'session.togglePin',
    () => {
      const current = input.selectedSession
      if (!current || input.archivedSession) return false
      const nextPinned = !current.pinnedAt
      if (input.remoteActive && input.activeRemoteHostId) {
        void window.pact?.setSessionPinned?.({
          sessionId: current.id,
          pinned: nextPinned,
          targetHostKey: `remote:${input.activeRemoteHostId}`,
        })
      } else {
        void input.sessionWorkspace.setPinned(current.id, nextPinned)
      }
      return true
    },
    {
      enabled: Boolean(workspaceActive && input.selectedSession && !input.archivedSession),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'session.rename',
    () => {
      const renameBtn =
        typeof document !== 'undefined'
          ? document.querySelector<HTMLButtonElement>('[data-pact-session-rename-trigger]')
          : null
      if (!renameBtn || renameBtn.disabled) return false
      renameBtn.click()
      return true
    },
    {
      enabled: Boolean(workspaceActive && input.selectedSession && !input.archivedSession),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'session.archive',
    () => {
      const current = input.selectedSession
      if (!current || input.archivedSession) return false
      input.onArchiveSession(current.id, {
        targetHostKey:
          input.remoteActive && input.activeRemoteHostId
            ? `remote:${input.activeRemoteHostId}`
            : 'local',
      })
      return true
    },
    {
      enabled: Boolean(workspaceActive && input.selectedSession && !input.archivedSession),
      scopeRef,
      platformHint: input.platform,
    },
  )

  // 5. Panels, Expand, Close Preview & Preferred External Editor
  useKeybinding('inspector.plan', () => input.onTogglePlan(), {
    enabled: Boolean(workspaceActive && input.selectedSession && input.planAvailable),
    scopeRef,
    platformHint: input.platform,
  })

  useKeybinding('inspector.changes', () => input.onToggleChanges(), {
    enabled: Boolean(workspaceActive && input.selectedSession && input.changesAvailable),
    scopeRef,
    platformHint: input.platform,
  })

  useKeybinding('inspector.file', () => input.onToggleFile(), {
    enabled: Boolean(workspaceActive && input.selectedSession && input.fileAvailable),
    scopeRef,
    platformHint: input.platform,
  })

  useKeybinding(
    'inspector.sideChats',
    () => {
      input.onToggleSideChats?.()
    },
    {
      enabled: Boolean(
        workspaceActive &&
        input.selectedSession &&
        input.sideChatsAvailable &&
        input.onToggleSideChats,
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'sideChat.new',
    () => {
      input.onNewSideChat?.()
    },
    {
      enabled: Boolean(
        workspaceActive && input.selectedSession && !input.archivedSession && input.onNewSideChat,
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'inspector.sessionSettings',
    () => {
      input.onToggleSessionSettings?.()
    },
    {
      enabled: Boolean(
        workspaceActive &&
        input.selectedSession &&
        !input.archivedSession &&
        input.sessionSettingsAvailable &&
        input.onToggleSessionSettings,
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'inspector.toggleExpand',
    () => {
      input.onToggleExpandInspector()
    },
    {
      enabled:
        workspaceActive &&
        input.isInspectorOpen &&
        (input.isPlanActive ||
          input.effectiveActiveTab === 'file' ||
          input.effectiveActiveTab === 'changes'),
      modalPolicy: 'search-exceptions',
      scopeRef,
      platformHint: input.platform,
    },
  )

  // Close active file/rich/skill preview tab (`Mod+W` outside terminal). Never closes main window or wipes background pinned preview tabs when viewing Plan/Changes!
  useKeybinding(
    'preview.closeTab',
    () => {
      input.onCloseActivePreview()
    },
    {
      enabled:
        workspaceActive &&
        input.isInspectorOpen &&
        input.effectiveActiveTab === 'file' &&
        input.fileAvailable,
      modalPolicy: 'search-exceptions',
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'preview.toggleHtmlExpand',
    () => {
      input.onToggleExpandInspector()
    },
    {
      enabled:
        workspaceActive &&
        input.isInspectorOpen &&
        input.effectiveActiveTab === 'file' &&
        input.showingHtmlFilePreview,
      modalPolicy: 'search-exceptions',
      scopeRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'editor.openPreferred',
    () => {
      const project = input.activeProject
      if (
        input.remoteActive ||
        !project ||
        typeof window === 'undefined' ||
        typeof window.pact?.openInEditor !== 'function'
      ) {
        return false
      }
      const relativePath = input.activePreviewFilePath
      const sessionId = input.selectedSession?.id
      void (async () => {
        let editorId: import('@pact/contracts').ExternalEditorId = 'file-manager'
        if (typeof window.pact?.listInstalledEditors === 'function') {
          const listed = await window.pact.listInstalledEditors()
          if (listed.ok) {
            const preferred = listed.value.preferredEditor
            const firstAvailable = listed.value.editors.find(
              (entry) => entry.available && entry.id !== 'file-manager',
            )
            editorId = preferred ?? firstAvailable?.id ?? 'file-manager'
          }
        }
        if (typeof window.pact?.openInEditor !== 'function') return
        const res = await window.pact.openInEditor({
          editorId,
          projectId: project.id,
          ...(sessionId ? { sessionId } : {}),
          ...(relativePath
            ? { targetKind: 'file' as const, relativePath }
            : { targetKind: 'directory' as const }),
        })
        if (!res.ok && input.onNotice) input.onNotice(res.error.message)
      })().catch(() => undefined)
      return true
    },
    {
      enabled: Boolean(
        workspaceActive &&
        !input.remoteActive &&
        input.activeProject &&
        typeof window !== 'undefined' &&
        typeof window.pact?.openInEditor === 'function',
      ),
      scopeRef,
      platformHint: input.platform,
    },
  )
}
