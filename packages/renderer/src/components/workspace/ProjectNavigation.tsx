import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive,
  ChevronDown,
  ChevronUp,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Settings,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import type {
  CollaborationSession,
  Project,
  ProjectNameChange,
  RpcResult,
  SessionGroup,
  SessionGroupPlacement,
  SessionGroupColor,
  SessionGroupPage,
  SessionGroupPageInput,
  SessionPageInput,
} from '@pact/contracts'

import { sessionGroupNameSchema } from '@pact/contracts'

import type { RemoteControlFlow } from '../../app/useRemoteControl'
import type { SettingsPage } from './SettingsNavigation'
import type { QuickCreatingTarget, SessionWorkspaceFlow } from './useSessionWorkspace'

import { isWebClientEnvironment } from '../../app/client-environment'
import {
  appendShortcutToTooltip,
  useShortcutAria,
  useShortcutLabel,
} from '../../app/keybindings/KeybindingsProvider'
import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { ProviderUsagePanel } from './ProviderUsagePanel'
import {
  appendRemoteHostRows,
  localPeerKey,
  orderTopLevelPeers,
  RemoteSidebarListItem,
  usePeerReorderDrag,
  useRemoteSidebarController,
  type RemoteSidebarNavRow,
} from './RemoteSidebarPeers'
import { PINNED, scopeKey, UNGROUPED } from './session-catalog-cache'
import {
  useNavigationRowMotion,
  useSessionNavigationDrag,
  type DragSource,
  type DropTarget,
  type NavigationDropRow,
} from './session-navigation-drag'
import {
  ProjectInlineRenameForm,
  SessionActivityIndicator,
  SIDEBAR_ACTION_CLASS as ACTION,
  SidebarDissolveGroupDialog,
  SidebarGroupEditorPortal,
  SidebarGroupMenuItems,
  SidebarMenuPortal,
  SidebarProjectMenuItems,
  SidebarSessionMenuItems,
  useCoarsePointer,
} from './sidebar-row-primitives'
import {
  SidebarSessionHoverCardPortal,
  useSidebarSessionHoverCard,
  type SidebarHoverSessionTarget,
} from './SidebarSessionHoverCard'
// oxlint-disable-next-line import/no-unassigned-import -- Scoped navigation styles.
import './session-navigation.css'

export interface NavigationIntent {
  projectId: string
  sessionId: string
  focus: boolean
}

interface ProjectNavigationProps {
  projects: Project[]
  sessions: CollaborationSession[]
  workspace: SessionWorkspaceFlow
  navigationIntent?: NavigationIntent | undefined
  loading: boolean
  adding: boolean
  archivingProjectId?: string | undefined
  renamingProjectId?: string | undefined
  quickCreating?: QuickCreatingTarget | undefined
  archivingSessionId?: string | undefined
  selectedSessionId?: string | undefined
  updateAvailable?: boolean
  agentClisAttention?: boolean
  navigationVisible?: boolean
  platform?: string | undefined
  searchButtonRef?: React.RefObject<HTMLButtonElement | null> | undefined
  settingsButtonRef: React.RefObject<HTMLButtonElement | null>
  onOpenSearch?: (() => void) | undefined
  onAddProject: () => void
  onArchiveProject: (projectId: string, targetHostKey?: string) => void
  onRenameProject: (projectId: string, name: string) => Promise<RpcResult<ProjectNameChange>>
  onOpenSettings: (page: Exclude<SettingsPage, null>) => void
  onOpenProjectDefaults?:
    | ((projectId: string, options?: { targetHostKey?: string }) => void)
    | undefined
  onPinNotice?: ((message: string) => void) | undefined
  onCopyNotice?: ((message: string) => void) | undefined
  onStartSession: (
    projectId: string,
    groupId?: string,
    options?: { forceForm?: boolean | undefined },
  ) => void
  onSelectSession: (sessionId: string, options?: { targetHostKey?: string }) => void
  onArchiveSession: (sessionId: string, options?: { targetHostKey?: string }) => void
  onDeleteSession?: ((sessionId: string, targetHostKey?: string) => void) | undefined
  remoteControl?: RemoteControlFlow | undefined
  onSelectRemoteSession?:
    | ((hostId: string, projectId: string, sessionId: string) => void)
    | undefined
  onStartRemoteSession?:
    | ((
        hostId: string,
        projectId: string,
        groupId?: string,
        options?: { forceForm?: boolean },
      ) => void)
    | undefined
}

type ReadRow =
  | {
      kind: 'session-page'
      input: SessionPageInput
      label: string
      shortLabel?: string
      group?: SessionGroup | undefined
      bodyHead?: boolean
      bodyTail?: boolean
    }
  | { kind: 'group-page'; input: SessionGroupPageInput; label: string; shortLabel?: string }

type NavigationRow =
  | ({ key: string } & ReadRow)
  | { key: string; kind: 'project'; project: Project; afterGroups: boolean }
  | {
      key: string
      kind: 'session'
      session: CollaborationSession
      group?: SessionGroup | undefined
      pinned?: boolean
      bodyHead?: boolean
      bodyTail?: boolean
      pending?: boolean
    }
  | { key: string; kind: 'pin-divider'; projectId: string }
  | {
      key: string
      kind: 'drop-slot'
      projectId: string
      placement?: SessionGroupPlacement | undefined
      group?: SessionGroup | undefined
      bodyHead?: boolean
      bodyTail?: boolean
    }
  | { key: string; kind: 'group'; group: SessionGroup; collapsed: boolean }
  | RemoteSidebarNavRow

interface GroupEditorState {
  anchor: HTMLElement
  error?: string | undefined
  projectId: string
  id?: string
  sessionId?: string
  name: string
  color: SessionGroupColor
}

type MenuTarget =
  | { kind: 'project'; project: Project }
  | { kind: 'group'; group: SessionGroup }
  | { kind: 'session'; session: CollaborationSession }

interface MenuState {
  target: MenuTarget
  key: string
  anchor: HTMLElement
  point?: { x: number; y: number } | undefined
  picker?: boolean
  page?: SessionGroupPage
  pending?: boolean
  error?: string
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

export function ProjectNavigation({
  projects,
  sessions,
  workspace,
  navigationIntent,
  loading,
  adding,
  archivingProjectId,
  renamingProjectId,
  quickCreating,
  archivingSessionId,
  selectedSessionId,
  platform,
  searchButtonRef,
  settingsButtonRef,
  updateAvailable,
  agentClisAttention,
  navigationVisible = true,
  onOpenSearch,
  onAddProject,
  onArchiveProject,
  onRenameProject,
  onOpenSettings,
  onOpenProjectDefaults,
  onPinNotice,
  onCopyNotice,
  onStartSession,
  onSelectSession,
  onArchiveSession,
  onDeleteSession,
  remoteControl,
  onSelectRemoteSession,
  onStartRemoteSession,
}: ProjectNavigationProps): React.JSX.Element {
  const { t, tKey } = useI18n()
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set())
  const [editingProjectId, setEditingProjectId] = useState<string>()
  const [revealedGroupId, setRevealedGroupId] = useState<string>()
  const [editor, setEditor] = useState<GroupEditorState>()
  const [menu, setMenu] = useState<MenuState>()
  const [readState, setReadState] = useState<{ key: string; error?: string }>()
  const [notice, setNotice] = useState<{ message: string; visible?: boolean }>()
  const [moving, setMoving] = useState<{
    session: CollaborationSession
    groupId: string | null
    placement?: SessionGroupPlacement | undefined
  }>()
  const [dissolve, setDissolve] = useState<
    { phase: 'confirming'; group: SessionGroup } | { phase: 'refreshing' }
  >()
  const dissolving = dissolve?.phase === 'confirming' ? dissolve.group : undefined
  const [highlight, setHighlight] = useState<string>()
  const [jump, setJump] = useState<{ key: string; focus: boolean }>()
  const navContainerRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLElement>(null)
  const dropRows = useRef<NavigationDropRow[]>([])
  const updateDropRows = useCallback((mounted: NavigationDropRow[]) => {
    dropRows.current = mounted
  }, [])
  const menuRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLFormElement>(null)
  const editorInput = useRef<HTMLInputElement>(null)
  const editorAnchor = editor?.anchor
  const highlightTimer = useRef<number | undefined>(undefined)
  const pendingFocus = useRef<string | undefined>(undefined)
  const scrollFocusIndex = useRef<number | undefined>(undefined)
  const readInFlight = useRef<string | null>(null)
  const intentGeneration = useRef(0)
  const lastExternalIntent = useRef<NavigationIntent | undefined>(undefined)
  const menuButtonId = useId()
  const navigation = workspace.catalog?.navigation
  // The explicit post-dissolve read owns navigation until the saved layout is ready.
  const busy =
    workspace.writingOrganization ||
    workspace.creating ||
    Boolean(workspace.pinningSessionId) ||
    dissolve?.phase === 'refreshing'

  const copySessionId = async (session: CollaborationSession): Promise<void> => {
    try {
      await navigator.clipboard.writeText(session.id)
      const message = t('nav.session_id_copied')
      setNotice({ message, visible: false })
    } catch {
      const message = t('nav.session_id_copy_failed')
      setNotice({ message, visible: !onPinNotice })
      onPinNotice?.(message)
    }
  }

  const togglePinSession = async (session: CollaborationSession): Promise<void> => {
    if (busy) return
    const nextPinned = !session.pinnedAt
    const outcome = await workspace.setPinned(session.id, nextPinned)
    if (!outcome) return
    if (outcome.ok) {
      setNotice({ message: nextPinned ? t('nav.session_pinned') : t('nav.session_unpinned') })
      if (!nextPinned && outcome.session.groupId) {
        setRevealedGroupId(outcome.session.groupId)
      }
      setHighlight(outcome.session.id)
      window.clearTimeout(highlightTimer.current)
      highlightTimer.current = window.setTimeout(() => setHighlight(undefined), 1500)
      return
    }
    const localized =
      (outcome.error.messageKey
        ? tKey(outcome.error.messageKey, outcome.error.messageParams)
        : undefined) ?? outcome.error.message
    if (onPinNotice) {
      onPinNotice(localized)
    } else {
      setNotice({ message: localized, visible: true })
    }
  }

  const expandProject = (projectId: string): void => {
    setCollapsedProjects((current) => {
      if (!current.has(projectId)) return current
      const next = new Set(current)
      next.delete(projectId)
      return next
    })
  }

  const locate = async (
    intent: NavigationIntent,
    generation = ++intentGeneration.current,
    saved = false,
  ): Promise<void> => {
    const current = () => generation === intentGeneration.current
    if (!current()) return
    try {
      const located = await workspace.locate(
        {
          projectId: intent.projectId,
          sessionId: intent.sessionId,
        },
        current,
      )
      if (!located || !current()) return
      expandProject(intent.projectId)
      setJump({ key: `session:${intent.sessionId}`, focus: intent.focus })
      setHighlight(intent.sessionId)
      window.clearTimeout(highlightTimer.current)
      highlightTimer.current = window.setTimeout(() => setHighlight(undefined), 1500)
    } catch (failure) {
      if (current()) {
        const message = saved
          ? t('nav.saved_locate_failed')
          : errorMessage(failure, t('nav.load_error_default'))
        if (onPinNotice) onPinNotice(message)
        else setNotice({ message, visible: true })
      }
    }
  }

  const locateExternal = useEffectEvent((intent: NavigationIntent | undefined): void => {
    const previous = lastExternalIntent.current
    lastExternalIntent.current = intent
    if (!intent) {
      if (previous) {
        intentGeneration.current++
      }
      return
    }
    void locate(intent)
  })
  useEffect(() => {
    locateExternal(navigationIntent)
  }, [navigationIntent])

  useEffect(
    () => () => {
      intentGeneration.current++
      window.clearTimeout(highlightTimer.current)
    },
    [],
  )

  const moveSession = async (
    session: CollaborationSession,
    groupId: string | null,
    focus: boolean,
    placement?: SessionGroupPlacement,
  ): Promise<void> => {
    if (busy || ((session.groupId ?? null) === groupId && !placement)) return
    const generation = ++intentGeneration.current
    const target = navigation?.projects[session.projectId]?.groups?.groups.find(
      (group) => group.id === groupId,
    )
    setMoving({ session, groupId, placement })
    setNotice({
      message: target ? t('nav.moving_to_group', { name: target.name }) : t('nav.moving_session'),
    })
    const saved = await workspace.setGroup({
      projectId: session.projectId,
      sessionId: session.id,
      groupId,
      placement,
    })
    setNotice(
      saved
        ? {
            message: target
              ? t('nav.moved_to_group', { name: target.name })
              : t('nav.session_moved'),
          }
        : undefined,
    )
    try {
      if (saved)
        await locate(
          { projectId: session.projectId, sessionId: session.id, focus },
          generation,
          true,
        )
    } finally {
      setMoving(undefined)
    }
  }

  const moveGroup = async (
    group: SessionGroup,
    movement:
      | { direction: 'up' | 'down' }
      | { targetGroupId: string; placement: 'before' | 'after' },
    focus: boolean,
  ): Promise<void> => {
    const generation = ++intentGeneration.current
    const saved = await workspace.moveGroup({
      projectId: group.projectId,
      groupId: group.id,
      ...movement,
    })
    if (!saved) return
    setNotice({ message: t('nav.moved_group', { name: group.name }) })
    await loadGroupWindow(group.projectId, group.id, focus, generation)
  }

  const drop = (source: DragSource, target: DropTarget, origin: { x: number; y: number }): void => {
    recordDrop(`${source.kind}:${source.id}`, origin)
    if (source.kind === 'session' && target.kind === 'membership') {
      const session = sessions.find((item) => item.id === source.id)
      if (session) void moveSession(session, target.groupId, false, target.placement)
    }
    if (source.kind === 'group' && target.kind === 'order') {
      const group = navigation?.projects[source.projectId]?.groups?.groups.find(
        (item) => item.id === source.id,
      )
      if (group)
        void moveGroup(group, { targetGroupId: target.groupId, placement: target.placement }, false)
    }
  }
  const drag = useSessionNavigationDrag(scrollRef, dropRows, drop, (sessionId, origin) => {
    recordDrop(`session:${sessionId}`, origin)
  })

  const relayConfigured = Boolean(remoteControl?.status?.relayConfigured)
  const visibleRemoteHosts = useMemo(
    () => (relayConfigured ? (remoteControl?.status?.addedHosts ?? []) : []),
    [relayConfigured, remoteControl?.status?.addedHosts],
  )
  const orderedPeers = useMemo(
    () => orderTopLevelPeers(projects, visibleRemoteHosts, remoteControl?.status?.sidebarPeerOrder),
    [projects, visibleRemoteHosts, remoteControl?.status?.sidebarPeerOrder],
  )
  const coarsePointer = useCoarsePointer()
  const peerDrag = usePeerReorderDrag(
    useMemo(() => orderedPeers.map((p) => p.peerKey), [orderedPeers]),
    !coarsePointer && orderedPeers.length > 1 && visibleRemoteHosts.length > 0,
    remoteControl ? (next) => void remoteControl.setSidebarOrder(next) : undefined,
  )

  const expandedRemoteHostIds = remoteControl?.expandedRemoteHostIds
  const catalogStateByHostId = remoteControl?.catalogStateByHostId
  const remoteSidebar = useRemoteSidebarController({
    remoteControl,
    quickCreating,
    creating: workspace.creating,
    archivingProjectId,
    archivingSessionId,
    onToggleCollapseKey: (collapseKey) => {
      setCollapsedProjects((current) => {
        const next = new Set(current)
        if (next.has(collapseKey)) next.delete(collapseKey)
        else next.add(collapseKey)
        return next
      })
    },
    onStartRemoteSession,
    onOpenProjectDefaults,
    onArchiveProject,
    onDeleteSession,
    onCopyNotice,
    onNotice: onPinNotice,
    onWillOpenOverlay: () => {
      setMenu(undefined)
      setEditor(undefined)
    },
  })

  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  )

  const rows = useMemo(() => {
    const entities = new Map(sessions.map((session) => [session.id, session]))
    const result: NavigationRow[] = []
    for (const peer of orderedPeers) {
      if (peer.kind === 'remote') {
        const remoteRows: RemoteSidebarNavRow[] = []
        appendRemoteHostRows(
          remoteRows,
          peer.host,
          expandedRemoteHostIds,
          catalogStateByHostId,
          collapsedProjects,
        )
        result.push(...remoteRows)
        continue
      }
      const project = peer.project
      const id = project.id
      const state = navigation?.projects[id]
      const previous = result.at(-1)
      const afterGroups = Boolean(
        previous && (previous.kind === 'group-page' || ('group' in previous && previous.group)),
      )
      result.push({ key: `project:${id}`, kind: 'project', project, afterGroups })
      if (collapsedProjects.has(id)) continue
      const afterProjectIndex = result.length
      const pinnedWindow = state?.windows.pinned
      if (pinnedWindow?.previousCursor && !pinnedWindow.refresh) {
        result.push({
          kind: 'session-page',
          key: `sessions:${id}:pinned:newer`,
          input: { projectId: id, scope: PINNED, cursor: pinnedWindow.previousCursor },
          label: t('nav.load_newer_sessions'),
        })
      }
      for (const sessionId of pinnedWindow?.ids ?? []) {
        const session = entities.get(sessionId)
        if (!session || session.status === 'archived' || session.sidebarHidden || !session.pinnedAt)
          continue
        result.push({ key: `session:${session.id}`, kind: 'session', session, pinned: true })
      }
      if (
        pinnedWindow?.refresh ||
        pinnedWindow?.nextCursor ||
        (!pinnedWindow && state?.hasPinned)
      ) {
        const cursor = pinnedWindow?.refresh ? undefined : pinnedWindow?.nextCursor
        result.push({
          kind: 'session-page',
          key: `sessions:${id}:pinned:older`,
          input: { projectId: id, scope: PINNED, cursor },
          label: pinnedWindow?.refresh
            ? t('nav.refresh_sessions')
            : pinnedWindow
              ? t('nav.load_more_pinned_sessions')
              : t('nav.load_pinned_sessions'),
        })
      }
      const pinnedEndIndex = result.length
      const hasPinnedRows = pinnedEndIndex > afterProjectIndex
      const movingSession =
        moving?.session.projectId === id && !moving.session.pinnedAt ? moving.session : undefined
      const targetGroupId =
        movingSession &&
        moving &&
        (!moving.groupId || state?.groups?.groups.some((group) => group.id === moving.groupId))
          ? moving.groupId
          : (movingSession?.groupId ?? null)
      const dragged =
        drag.source?.kind === 'session' && drag.source.projectId === id
          ? entities.get(drag.source.id)
          : undefined
      const slotFor = (group?: SessionGroup): CollaborationSession | undefined =>
        drag.membershipTarget?.groupId === (group?.id ?? null) ? dragged : undefined
      const dropSlot = (session: CollaborationSession, group?: SessionGroup) => {
        const placement = drag.membershipTarget?.placement
        const anchorId = placement && placement.kind !== 'first' ? placement.sessionId : ''
        return {
          key: `drop-slot:${session.id}:${group?.id ?? ''}:${placement?.kind ?? ''}:${anchorId}`,
          kind: 'drop-slot' as const,
          projectId: id,
          placement,
          group,
          bodyHead: true,
          bodyTail: true,
        }
      }
      const addScope = (group?: SessionGroup): void => {
        const start = result.length
        const scope = group ? ({ kind: 'group', groupId: group.id } as const) : UNGROUPED
        const window = state?.windows[scopeKey(scope)]
        const base = { projectId: id, scope }
        const addPage = (direction: 'newer' | 'older'): void => {
          const cursor = window?.refresh
            ? undefined
            : direction === 'older'
              ? window?.nextCursor
              : window?.previousCursor
          if (window && !window.refresh && !cursor) return
          const loadMoreIn = window && !window.refresh && direction === 'older'
          result.push({
            kind: 'session-page',
            key: `sessions:${id}:${scopeKey(scope)}:${direction}`,
            input: { ...base, cursor },
            group,
            label: window?.refresh
              ? t('nav.refresh_sessions')
              : window
                ? direction === 'older'
                  ? t('nav.load_more_sessions_in', { name: group?.name ?? project.name })
                  : t('nav.load_newer_sessions')
                : t('nav.load_sessions'),
            ...(loadMoreIn ? { shortLabel: t('nav.load_more_sessions') } : {}),
          })
        }
        if (window?.previousCursor && !window.refresh) addPage('newer')
        const pending = targetGroupId === (group?.id ?? null) ? movingSession : undefined
        const slot = pending ? undefined : slotFor(group)
        const arrival = pending ?? slot
        let placed = false
        const placeArrival = (): void => {
          if (!arrival || placed) return
          placed = true
          result.push(
            pending
              ? {
                  key: `session:${pending.id}`,
                  kind: 'session',
                  session: pending,
                  group,
                  pending: true,
                }
              : { ...dropSlot(arrival, group), bodyHead: false, bodyTail: false },
          )
        }
        const placement = group
          ? pending
            ? moving?.placement
            : drag.membershipTarget?.placement
          : undefined
        if (group && (!placement || placement.kind === 'first')) placeArrival()
        for (const sessionId of window?.ids ?? []) {
          if (sessionId === dragged?.id || sessionId === movingSession?.id) continue
          const session = entities.get(sessionId)
          if (
            !session ||
            session.status === 'archived' ||
            session.sidebarHidden ||
            session.pinnedAt ||
            (session.groupId ?? null) !== (group?.id ?? null)
          )
            continue
          if (
            (placement?.kind === 'before' && placement.sessionId === sessionId) ||
            (!group &&
              arrival &&
              (arrival.createdAt > session.createdAt ||
                (arrival.createdAt === session.createdAt && arrival.id > session.id)))
          )
            placeArrival()
          result.push({ key: `session:${session.id}`, kind: 'session', session, group })
          if (placement?.kind === 'after' && placement.sessionId === sessionId) placeArrival()
        }
        placeArrival()
        if (window?.refresh || window?.nextCursor || (!window && (group || !loading || state)))
          addPage('older')
        if (group && result.length > start) {
          const first = result[start]
          const last = result.at(-1)
          if (
            first?.kind === 'session' ||
            first?.kind === 'session-page' ||
            first?.kind === 'drop-slot'
          )
            first.bodyHead = true
          if (
            last?.kind === 'session' ||
            last?.kind === 'session-page' ||
            last?.kind === 'drop-slot'
          )
            last.bodyTail = true
        }
      }
      addScope()
      if (state?.hasGroups) {
        const groupPage = state.groups
        const refreshGroups = groupPage && groupPage.revision < state.revision
        if (groupPage?.previousCursor && !refreshGroups)
          result.push({
            kind: 'group-page',
            key: `groups:${id}:newer`,
            label: t('nav.load_earlier_groups'),
            input: { projectId: id, cursor: groupPage.previousCursor },
          })
        for (const group of groupPage?.groups ?? []) {
          const highlighted = highlight ? entities.get(highlight) : undefined
          const revealing = highlighted && !highlighted.pinnedAt && highlighted.groupId === group.id
          const collapsed =
            group.collapsed &&
            group.id !== drag.hoverGroup &&
            group.id !== revealedGroupId &&
            group.id !== moving?.groupId &&
            !revealing
          const header = {
            key: `group:${group.id}`,
            kind: 'group' as const,
            group,
            collapsed,
          }
          result.push(header)
          if (!collapsed) addScope(group)
          else {
            const slot = slotFor(group)
            if (slot) result.push(dropSlot(slot, group))
          }
        }
        if (!groupPage || refreshGroups || groupPage.nextCursor)
          result.push({
            kind: 'group-page',
            key: `groups:${id}:older`,
            label: refreshGroups
              ? t('nav.refresh_groups')
              : groupPage
                ? t('nav.load_more_groups')
                : t('nav.load_groups'),
            input: { projectId: id, cursor: refreshGroups ? undefined : groupPage?.nextCursor },
          })
      }
      if (hasPinnedRows && result.length > pinnedEndIndex) {
        result.splice(pinnedEndIndex, 0, {
          key: `pin-divider:${id}`,
          kind: 'pin-divider',
          projectId: id,
        })
      }
    }
    return result
  }, [
    sessions,
    orderedPeers,
    expandedRemoteHostIds,
    catalogStateByHostId,
    navigation,
    loading,
    collapsedProjects,
    drag.hoverGroup,
    drag.source,
    drag.membershipTarget,
    revealedGroupId,
    highlight,
    moving,
    t,
  ])

  const hoverTargetsByKey = useMemo(() => {
    const map = new Map<string, SidebarHoverSessionTarget>()
    for (const row of rows) {
      if (row.kind === 'session') {
        map.set(row.key, {
          key: row.key,
          session: row.session,
          projectName: projectNameById.get(row.session.projectId) ?? '',
          group: row.group,
          isPinned: Boolean(row.pinned || row.session.pinnedAt),
          selected: !remoteControl?.isRemoteActive && selectedSessionId === row.session.id,
        })
      } else if (row.kind === 'remote-session') {
        map.set(row.key, {
          key: row.key,
          session: row.session,
          projectName: row.project.name,
          hostName: row.host.name,
          group: row.group,
          isPinned: Boolean(row.pinned || row.session.pinnedAt),
          selected:
            Boolean(remoteControl?.isRemoteActive) &&
            remoteControl?.activeHost?.hostId === row.host.hostId &&
            selectedSessionId === row.session.id,
        })
      }
    }
    return map
  }, [
    projectNameById,
    remoteControl?.activeHost?.hostId,
    remoteControl?.isRemoteActive,
    rows,
    selectedSessionId,
  ])

  const resolveLatestHoverTarget = useCallback(
    (target: SidebarHoverSessionTarget): SidebarHoverSessionTarget | undefined =>
      hoverTargetsByKey.get(target.key),
    [hoverTargetsByKey],
  )

  const hoverCard = useSidebarSessionHoverCard({
    navContainerRef,
    suppressed:
      !navigationVisible ||
      Boolean(
        menu ||
        editor ||
        dissolve ||
        editingProjectId ||
        drag.source ||
        peerDrag.dropTargetKey ||
        remoteSidebar.openMenuKey ||
        remoteSidebar.editingProjectKey,
      ),
    resolveLatestTarget: resolveLatestHoverTarget,
  })

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: (index) => {
      const row = rows[index]
      if (row?.kind === 'project') return row.afterGroups ? 48 : 40
      if (row?.kind === 'remote-host') return 40
      if (row?.kind === 'remote-project') return 34
      if (row?.kind === 'group' || row?.kind === 'remote-group') return 44
      if (row?.kind === 'pin-divider' || row?.kind === 'remote-pin-divider') return 9
      if (row?.kind === 'remote-session') return row.group ? 32 : 34
      if (row?.kind === 'remote-status') return 34
      return row && 'group' in row && row.group ? 32 : 34
    },
    overscan: 6,
    useFlushSync: false,
  })
  const visibleRows = virtualizer.getVirtualItems()
  const firstVirtualIndex = visibleRows[0]?.index
  const lastVirtualIndex = visibleRows.at(-1)?.index
  const mountedRows = visibleRows.flatMap((item) => rows[item.index] ?? [])
  const viewKey = mountedRows.map((row) => row.key).join(',')
  const recordDrop = useNavigationRowMotion(scrollRef, rows, viewKey, updateDropRows)
  const top = visibleRows[0]?.start ?? 0
  const bottom = virtualizer.getTotalSize() - (visibleRows.at(-1)?.end ?? 0)

  const primary = (key: string): HTMLButtonElement | null | undefined =>
    scrollRef.current?.querySelector<HTMLButtonElement>(
      `[data-nav-key="${CSS.escape(key)}"] [data-nav-primary]`,
    )

  useLayoutEffect(() => {
    if (!jump) return
    const index = rows.findIndex((row) => row.key === jump.key)
    if (index < 0) return
    if (jump.focus) pendingFocus.current = jump.key
    virtualizer.scrollToIndex(index, { align: 'auto' })
    setJump(undefined)
  }, [jump, rows, virtualizer])

  useLayoutEffect(() => {
    const key = pendingFocus.current
    if (!key) return
    const button = primary(key)
    if (button) {
      button.focus({ preventScroll: true })
      pendingFocus.current = undefined
    }
  }, [viewKey, jump])

  useLayoutEffect(() => {
    const index = scrollFocusIndex.current
    if (
      index === undefined ||
      firstVirtualIndex === undefined ||
      lastVirtualIndex === undefined ||
      document.activeElement !== document.body
    )
      return
    const nearest = Math.max(firstVirtualIndex, Math.min(index, lastVirtualIndex))
    const button = scrollRef.current?.querySelector<HTMLElement>(
      `[data-nav-index="${nearest}"] [data-nav-primary]`,
    )
    if (button) {
      button.focus({ preventScroll: true })
      scrollFocusIndex.current = undefined
    }
  }, [firstVirtualIndex, lastVirtualIndex])

  useEffect(() => {
    if (!highlight) return
    const groupId = sessions.find((session) => session.id === highlight)?.groupId
    if (groupId) setRevealedGroupId(groupId)
  }, [highlight, sessions])

  const read = async (row: ReadRow & { key: string }, automatic: boolean): Promise<void> => {
    if (readInFlight.current && (automatic || readInFlight.current === row.key)) return
    readInFlight.current = row.key
    setReadState({ key: row.key })
    try {
      const loaded =
        row.kind === 'session-page'
          ? await workspace.loadPage(row.input, automatic)
          : await workspace.loadGroups(row.input, automatic)
      setReadState(loaded ? undefined : { key: row.key, error: t('nav.reading_busy') })
      if (!automatic && loaded) {
        const index = rows.findIndex((item) => item.key === row.key)
        const next = rows[row.input.cursor?.direction === 'newer' ? index + 1 : index - 1]
        if (next && document.activeElement === document.body)
          setJump({ key: next.key, focus: true })
      }
    } catch (failure) {
      setReadState({ key: row.key, error: errorMessage(failure, t('nav.load_error_default')) })
    } finally {
      if (readInFlight.current === row.key) readInFlight.current = null
    }
  }

  const readVisible = useEffectEvent((): void => {
    const keys = new Set<string>()
    for (const row of mountedRows) {
      if (row.kind === 'project') keys.add(row.project.id)
      if (row.kind === 'group') {
        keys.add(row.group.id)
        keys.add(row.group.projectId)
      }
      if (row.kind === 'session') {
        keys.add(row.group?.id ?? row.session.projectId)
        keys.add(row.session.projectId)
      }
      if (row.kind === 'session-page' || row.kind === 'group-page') keys.add(row.input.projectId)
    }
    if (drag.source) keys.add(drag.source.projectId)
    workspace.setVisibleWindows(keys)
    if (loading || busy || moving || readInFlight.current || menu || editorAnchor) return
    const row = mountedRows.find(
      (item): item is NavigationRow & ReadRow =>
        (item.kind === 'session-page' || item.kind === 'group-page') &&
        !item.input.cursor &&
        (!drag.source ||
          (item.kind === 'session-page' &&
            drag.hoverGroup !== undefined &&
            item.group?.id === drag.hoverGroup)) &&
        item.key !== readState?.key,
    )
    if (row) void read(row, true)
  })
  useEffect(() => {
    readVisible()
  }, [viewKey, loading, busy, moving, readState, menu, editorAnchor, drag.source, drag.hoverGroup])

  const closeMenu = (focus: boolean): void => {
    if (focus && menu?.anchor.isConnected) menu.anchor.focus({ preventScroll: true })
    setMenu(undefined)
  }
  const closeEditor = (focus: boolean): void => {
    if (busy) return
    if (focus && editorAnchor?.isConnected) editorAnchor.focus({ preventScroll: true })
    setEditor(undefined)
  }

  const overlayAnchor = menu?.anchor ?? editorAnchor
  const closeOverlay = useEffectEvent(() => {
    if (menu) closeMenu(false)
    else closeEditor(false)
  })
  useEffect(() => {
    if (!overlayAnchor) return undefined
    const outside = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !menuRef.current?.contains(event.target) &&
        !editorRef.current?.contains(event.target) &&
        !overlayAnchor.contains(event.target)
      )
        closeOverlay()
    }
    const close = (): void => closeOverlay()
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', close)
    }
  }, [overlayAnchor])
  useLayoutEffect(() => {
    if (menu && !menu.anchor.isConnected) setMenu(undefined)
    else if (menu)
      menuRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
    if (editorAnchor && !editorAnchor.isConnected && !busy) setEditor(undefined)
  }, [menu, editorAnchor, busy, viewKey])

  const openContextMenu = (
    event: React.MouseEvent<HTMLElement>,
    key: string,
    target: MenuTarget,
  ): void => {
    event.preventDefault()
    drag.cancel()
    if (editorAnchor) {
      if (busy) return
      closeEditor(false)
    }
    const trigger =
      event.currentTarget.closest('li')?.querySelector<HTMLButtonElement>('[data-menu-trigger]') ??
      event.currentTarget
    setMenu({
      key,
      target,
      anchor: trigger,
      point: { x: event.clientX, y: event.clientY },
    })
  }

  const menuButton = (key: string, target: MenuTarget, label: string) => (
    <button
      type="button"
      data-menu-trigger
      className={ACTION}
      aria-label={label}
      title={label}
      aria-haspopup="menu"
      aria-expanded={menu?.key === key}
      aria-controls={menu?.key === key ? menuButtonId : undefined}
      onClick={(event) => {
        drag.cancel()
        if (editorAnchor) {
          if (busy) return
          closeEditor(false)
          if (editorAnchor === event.currentTarget) return
        }
        if (menu?.key === key) closeMenu(true)
        else setMenu({ key, target, anchor: event.currentTarget })
      }}
    >
      <MoreHorizontal aria-hidden="true" className="size-4" strokeWidth={1.8} />
    </button>
  )

  const loadGroupWindow = async (
    projectId: string,
    groupId: string | undefined,
    focus: boolean,
    generation: number,
  ): Promise<void> => {
    try {
      const loaded = await workspace.loadGroups({ projectId, aroundGroupId: groupId })
      if (loaded && generation === intentGeneration.current) {
        expandProject(projectId)
        if (groupId) setJump({ key: `group:${groupId}`, focus })
      }
    } catch (failure) {
      setNotice({
        message: t('nav.saved_prefix', {
          message: errorMessage(failure, t('nav.load_error_default')),
        }),
        visible: true,
      })
    }
  }

  const saveEditor = async (): Promise<void> => {
    if (!editor || busy) return
    const name = sessionGroupNameSchema.safeParse(editor.name)
    if (!name.success) {
      setEditor({ ...editor, error: t('nav.group_editor.name_error') })
      editorInput.current?.focus()
      return
    }
    const generation = ++intentGeneration.current
    const { projectId, color, sessionId } = editor
    const groupId = editor.id ?? crypto.randomUUID()
    const member = sessionId ? sessions.find((session) => session.id === sessionId) : undefined
    if (member) setMoving({ session: member, groupId })
    try {
      const group = editor.id
        ? await workspace.updateGroup({ projectId, groupId, name: name.data, color })
        : await workspace.createGroup({ projectId, groupId, name: name.data, color, sessionId })
      if (!group) return
      setEditor(undefined)
      setNotice({ message: editor.id ? t('nav.group_updated') : t('nav.group_created') })
      if (sessionId) {
        if (!editor.id && member?.pinnedAt) {
          await loadGroupWindow(projectId, groupId, false, generation)
        }
        await locate({ projectId, sessionId, focus: true }, generation, true)
      } else if (editor.id) setJump({ key: `group:${groupId}`, focus: true })
      else await loadGroupWindow(projectId, groupId, true, generation)
    } finally {
      if (member) setMoving(undefined)
    }
  }

  const closeDissolve = (): void => {
    if (!dissolving) return
    setDissolve(undefined)
    setJump({ key: `group:${dissolving.id}`, focus: true })
  }

  const confirmDissolve = async (group: SessionGroup): Promise<void> => {
    const generation = ++intentGeneration.current
    const selected = sessions.find(
      (session) => session.id === selectedSessionId && session.groupId === group.id,
    )
    setDissolve({ phase: 'refreshing' })
    try {
      const saved = await workspace.dissolveGroup({ projectId: group.projectId, groupId: group.id })
      if (!saved) return
      setNotice({ message: t('nav.dissolved_group', { name: group.name }) })
      if (selected)
        await locate(
          { projectId: group.projectId, sessionId: selected.id, focus: true },
          generation,
          true,
        )
      else {
        await loadGroupWindow(group.projectId, undefined, false, generation)
        if (generation === intentGeneration.current)
          setJump({ key: `project:${group.projectId}`, focus: true })
      }
    } finally {
      setDissolve(undefined)
    }
  }

  const pickGroups = async (state: MenuState, input: SessionGroupPageInput): Promise<void> => {
    setMenu({ ...state, picker: true, pending: true })
    try {
      const loaded = await workspace.browseGroups(input)
      setMenu((current) =>
        current?.anchor === state.anchor && current.picker
          ? { ...current, page: loaded, pending: false }
          : current,
      )
    } catch (failure) {
      setMenu((current) =>
        current?.anchor === state.anchor && current.picker
          ? {
              ...current,
              error: errorMessage(failure, t('nav.load_error_default')),
              pending: false,
            }
          : current,
      )
    }
  }

  const renderMenu = (state: MenuState) => {
    const { target, anchor } = state
    let content: React.ReactNode
    if (target.kind === 'project') {
      const projectActionsPending = Boolean(
        renamingProjectId || archivingProjectId || quickCreating || workspace.creating,
      )
      content = (
        <SidebarProjectMenuItems
          project={target.project}
          busy={busy}
          actionsPending={projectActionsPending}
          archiving={archivingProjectId === target.project.id}
          showCustomNewSession={Boolean(target.project.hasCustomSessionDefaults)}
          disableNewSessionCustom={Boolean(quickCreating || workspace.creating)}
          onNewSessionCustom={() => {
            closeMenu(false)
            onStartSession(target.project.id, undefined, { forceForm: true })
          }}
          onNewGroup={() => {
            closeMenu(false)
            setEditor({ anchor, projectId: target.project.id, name: '', color: 'gray' })
          }}
          onOpenProjectDefaults={
            onOpenProjectDefaults
              ? () => {
                  closeMenu(false)
                  if (remoteControl) {
                    onOpenProjectDefaults(target.project.id, { targetHostKey: 'local' })
                  } else {
                    onOpenProjectDefaults(target.project.id)
                  }
                }
              : undefined
          }
          onRename={() => {
            closeMenu(false)
            setEditingProjectId(target.project.id)
          }}
          onArchive={() => {
            closeMenu(false)
            if (remoteControl) {
              onArchiveProject(target.project.id, 'local')
            } else {
              onArchiveProject(target.project.id)
            }
          }}
        />
      )
    } else if (target.kind === 'group') {
      const group = target.group
      const page = navigation?.projects[group.projectId]?.groups
      content = (
        <SidebarGroupMenuItems
          busy={busy || Boolean(quickCreating || workspace.creating)}
          canMoveUp={group.position > 0}
          canMoveDown={Boolean(page?.nextCursor || page?.groups.at(-1)?.id !== group.id)}
          onEdit={() => {
            closeMenu(false)
            setEditor({
              anchor,
              projectId: group.projectId,
              id: group.id,
              name: group.name,
              color: group.color,
            })
          }}
          onNewSessionInGroup={() => {
            closeMenu(false)
            onStartSession(group.projectId, group.id)
          }}
          onMoveUp={() => {
            closeMenu(false)
            void moveGroup(group, { direction: 'up' }, true)
          }}
          onMoveDown={() => {
            closeMenu(false)
            void moveGroup(group, { direction: 'down' }, true)
          }}
          onDissolve={() => {
            closeMenu(false)
            setDissolve({ phase: 'confirming', group })
          }}
        />
      )
    } else {
      const session = target.session
      const input = { projectId: session.projectId }
      content = (
        <SidebarSessionMenuItems
          session={session}
          busy={busy}
          picker={Boolean(state.picker)}
          groups={state.page?.groups ?? []}
          pickerPending={state.pending}
          pickerError={Boolean(state.error)}
          hasPreviousGroups={Boolean(state.page?.previousCursor)}
          hasNextGroups={Boolean(state.page?.nextCursor)}
          onTogglePin={() => {
            closeMenu(false)
            void togglePinSession(session)
          }}
          onOpenPicker={() => void pickGroups(state, input)}
          onMoveOutOfGroup={() => {
            closeMenu(false)
            void moveSession(session, null, true)
          }}
          onNewGroupWithSession={() => {
            closeMenu(false)
            setEditor({
              anchor,
              projectId: session.projectId,
              sessionId: session.id,
              name: '',
              color: 'gray',
            })
          }}
          onSelectGroup={(groupId, fromKeyboard) => {
            closeMenu(false)
            void moveSession(session, groupId, fromKeyboard)
          }}
          onLoadPreviousGroups={
            state.page?.previousCursor
              ? () => void pickGroups(state, { ...input, cursor: state.page?.previousCursor })
              : undefined
          }
          onLoadNextGroups={
            state.page?.nextCursor
              ? () => void pickGroups(state, { ...input, cursor: state.page?.nextCursor })
              : undefined
          }
          onRetryGroups={() => void pickGroups(state, input)}
          onCopySessionId={() => {
            closeMenu(false)
            void copySessionId(session)
          }}
          onDeletePermanently={
            onDeleteSession
              ? () => {
                  closeMenu(false)
                  if (remoteControl) {
                    onDeleteSession(session.id, 'local')
                  } else {
                    onDeleteSession(session.id)
                  }
                }
              : undefined
          }
        />
      )
    }
    return (
      <SidebarMenuPortal
        id={menuButtonId}
        menuRef={menuRef}
        anchor={anchor}
        point={state.point}
        picker={state.picker}
        onClose={closeMenu}
      >
        {content}
      </SidebarMenuPortal>
    )
  }

  const renderEditor = (state: GroupEditorState) => (
    <SidebarGroupEditorPortal
      editorRef={editorRef}
      inputRef={editorInput}
      anchor={state.anchor}
      isEdit={Boolean(state.id)}
      name={state.name}
      color={state.color}
      error={state.error}
      busy={busy}
      onNameChange={(name) => setEditor({ ...state, name, error: undefined })}
      onColorChange={(color) => setEditor({ ...state, color })}
      onSubmit={() => void saveEditor()}
      onCancel={closeEditor}
    />
  )

  const searchShortcutLabel = useShortcutLabel('search.toggle', platform)
  const searchShortcutAria = useShortcutAria('search.toggle', platform)
  const openSettingsShortcutLabel = useShortcutLabel('app.openSettings', platform)

  return (
    <div
      ref={navContainerRef}
      className="flex h-full min-h-72 flex-col py-2"
      data-pact-surface
      onDragStart={() => hoverCard.dismissImmediate()}
    >
      <div className="shrink-0 px-2">
        {onOpenSearch && (projects.length > 0 || visibleRemoteHosts.length > 0) && (
          <button
            ref={searchButtonRef}
            type="button"
            className="mb-1.5 flex h-8 w-full items-center gap-2 rounded-control border border-border bg-row-hover px-2.5 text-caption text-secondary transition-colors duration-100 hover:border-border-strong hover:bg-navigation-selected hover:text-primary"
            aria-label={t('nav.search_aria')}
            aria-keyshortcuts={searchShortcutAria}
            data-testid="sidebar-search-trigger"
            onClick={onOpenSearch}
          >
            <Search
              className="size-3.5 shrink-0 opacity-75"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate text-left">{t('nav.search_placeholder')}</span>
            {searchShortcutLabel ? (
              <span
                className="shrink-0 rounded-[5px] border border-border px-1.5 py-0.5 font-sans text-[11px] leading-none font-medium text-tertiary"
                aria-hidden="true"
              >
                {searchShortcutLabel}
              </span>
            ) : null}
          </button>
        )}
        <div className="flex h-8 items-center justify-between gap-group px-1">
          <h2 className="text-caption font-medium text-secondary">
            {isWebClientEnvironment()
              ? t('remote_control.devices.title')
              : t('nav.projects_heading')}
          </h2>
          {!isWebClientEnvironment() ? (
            <div className="flex items-center gap-0.5">
              <button
                className={ACTION}
                type="button"
                aria-label={t('nav.add_project')}
                title={t('nav.add_project')}
                disabled={adding}
                onClick={onAddProject}
              >
                {adding ? (
                  <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                ) : (
                  <FolderPlus aria-hidden="true" className="size-4" strokeWidth={1.75} />
                )}
              </button>
            </div>
          ) : null}
        </div>
      </div>
      {dissolving && (
        <SidebarDissolveGroupDialog
          groupName={dissolving.name}
          busy={busy}
          onCancel={closeDissolve}
          onConfirm={() => void confirmDissolve(dissolving)}
        />
      )}
      {/* Events delegate to the real navigation buttons. */}
      <ScrollArea
        as="nav"
        axis="y"
        inset="sidebar"
        viewportRef={scrollRef}
        className="mt-1.5 min-h-0 flex-1 px-2"
        viewportClassName="relative"
        aria-label={t('nav.tree_aria')}
        onScroll={() => {
          const focused = document.activeElement
          if (focused instanceof HTMLElement && scrollRef.current?.contains(focused)) {
            const index = Number(
              focused.closest('[data-nav-index]')?.getAttribute('data-nav-index'),
            )
            scrollFocusIndex.current = Number.isInteger(index) ? index : undefined
          } else if (focused !== document.body) {
            scrollFocusIndex.current = undefined
          }
          if (menu) closeMenu(false)
          if (editorAnchor) closeEditor(false)
          remoteSidebar.closeOverlays()
          hoverCard.dismissImmediate()
        }}
        onClickCapture={(event) => {
          if (drag.suppressClick()) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        onKeyDown={(event) => {
          if (!(event.target instanceof HTMLElement) || !event.target.matches('[data-nav-primary]'))
            return
          const index = Number(
            event.target.closest('[data-nav-index]')?.getAttribute('data-nav-index'),
          )
          const findFocusable = (start: number, step: 1 | -1): number | undefined => {
            for (let i = start; i >= 0 && i < rows.length; i += step) {
              const r = rows[i]
              if (
                r &&
                r.kind !== 'pin-divider' &&
                r.kind !== 'remote-pin-divider' &&
                r.kind !== 'remote-status'
              ) {
                return i
              }
            }
            return undefined
          }
          const next =
            event.key === 'ArrowDown'
              ? findFocusable(index + 1, 1)
              : event.key === 'ArrowUp'
                ? findFocusable(index - 1, -1)
                : event.key === 'Home'
                  ? findFocusable(0, 1)
                  : event.key === 'End'
                    ? findFocusable(rows.length - 1, -1)
                    : undefined
          if (next === undefined || !rows[next]) return
          event.preventDefault()
          setJump({ key: rows[next].key, focus: true })
        }}
      >
        <ul className="m-0 list-none p-0">
          {top > 0 && <li aria-hidden="true" style={{ height: top }} />}
          {visibleRows.map(({ index }) => {
            const row = rows[index]
            if (!row) return null
            const attributes = { 'data-nav-index': index, 'data-nav-key': row.key }
            if (
              row.kind === 'remote-host' ||
              row.kind === 'remote-project' ||
              row.kind === 'remote-pin-divider' ||
              row.kind === 'remote-group' ||
              row.kind === 'remote-session' ||
              row.kind === 'remote-page' ||
              row.kind === 'remote-status'
            ) {
              return (
                <RemoteSidebarListItem
                  key={row.key}
                  row={row}
                  attributes={attributes}
                  remoteControl={remoteControl}
                  selectedSessionId={selectedSessionId}
                  quickCreating={quickCreating}
                  creating={workspace.creating}
                  archivingProjectId={archivingProjectId}
                  archivingSessionId={archivingSessionId}
                  peerDrag={peerDrag}
                  controller={remoteSidebar}
                  onSelectRemoteSession={onSelectRemoteSession}
                  onStartRemoteSession={onStartRemoteSession}
                  onArchiveSession={onArchiveSession}
                  sessionHover={hoverCard}
                />
              )
            }
            if (row.kind === 'project') {
              const { project } = row
              const collapsed = collapsedProjects.has(project.id)
              const peerKey = localPeerKey(project.id)
              const peerDragProps = peerDrag.bindDrag(peerKey)
              return (
                <li
                  key={row.key}
                  {...attributes}
                  className={`pb-1 ${row.afterGroups ? 'pt-2' : ''} ${
                    peerDrag.dropTargetKey === peerKey
                      ? peerDrag.dropPlacement === 'before'
                        ? 'border-t-2 border-focus'
                        : 'border-b-2 border-focus'
                      : ''
                  }`}
                  data-peer-key={peerKey}
                  data-project-menu={project.id}
                  data-drop-project={project.id}
                  data-drop-group=""
                  {...peerDragProps}
                >
                  <ProjectNavigationHeader
                    project={project}
                    collapsed={collapsed}
                    editing={editingProjectId === project.id}
                    menuOpen={menu?.key === row.key}
                    saving={renamingProjectId === project.id}
                    creatingSession={Boolean(
                      quickCreating &&
                      quickCreating.hostKey === 'local' &&
                      quickCreating.projectId === project.id &&
                      !quickCreating.groupId,
                    )}
                    actionsPending={Boolean(
                      renamingProjectId ||
                      archivingProjectId ||
                      quickCreating ||
                      workspace.creating,
                    )}
                    onToggle={() => {
                      if (collapsed) expandProject(project.id)
                      else setCollapsedProjects((current) => new Set([...current, project.id]))
                    }}
                    onContextMenu={(event) =>
                      openContextMenu(event, row.key, { kind: 'project', project })
                    }
                    onRename={(name) => onRenameProject(project.id, name)}
                    onFinishEditing={() =>
                      setEditingProjectId((current) =>
                        current === project.id ? undefined : current,
                      )
                    }
                    onStartSession={() => onStartSession(project.id)}
                    menuButton={menuButton(
                      row.key,
                      { kind: 'project', project },
                      t('nav.project_actions_aria', { name: project.name }),
                    )}
                  />
                </li>
              )
            }
            if (row.kind === 'group') {
              const { group, collapsed } = row
              const creatingInGroup = Boolean(
                quickCreating &&
                quickCreating.hostKey === 'local' &&
                quickCreating.projectId === group.projectId &&
                quickCreating.groupId === group.id,
              )
              const current =
                collapsed &&
                sessions.some(
                  (session) => session.id === selectedSessionId && session.groupId === group.id,
                )
              return (
                <li
                  key={row.key}
                  {...attributes}
                  className="pact-nav-group-heading group/group relative ml-2 h-11 pt-2"
                  data-group-menu={group.id}
                  data-menu-open={menu?.key === row.key || undefined}
                  data-creating={creatingInGroup || undefined}
                  aria-busy={creatingInGroup || undefined}
                  data-drop-project={group.projectId}
                  data-drop-group={group.id}
                  data-drop-collapsed={collapsed}
                  data-group-dragging={
                    (drag.source?.kind === 'group' && drag.source.id === group.id) || undefined
                  }
                  data-group-color={group.color}
                  onPointerDown={(event) => {
                    if (!busy)
                      drag.start(event, { kind: 'group', id: group.id, projectId: group.projectId })
                  }}
                >
                  <button
                    type="button"
                    data-nav-primary
                    aria-expanded={!collapsed}
                    aria-busy={creatingInGroup || undefined}
                    aria-label={
                      creatingInGroup
                        ? t('nav.group.creating_session_aria', { name: group.name })
                        : collapsed
                          ? current
                            ? t('nav.group.expand_current_aria', { name: group.name })
                            : t('nav.group.expand_aria', { name: group.name })
                          : current
                            ? t('nav.group.collapse_current_aria', { name: group.name })
                            : t('nav.group.collapse_aria', { name: group.name })
                    }
                    className="flex h-8 w-full min-w-0 touch-pan-y select-none items-center gap-1.5 rounded-xl px-2 text-left text-caption font-medium transition-colors duration-150 pr-8"
                    onContextMenu={(event) =>
                      openContextMenu(event, row.key, { kind: 'group', group })
                    }
                    onClick={() => {
                      setHighlight(undefined)
                      setRevealedGroupId(undefined)
                      if (group.collapsed && !collapsed) return
                      void workspace.updateGroup({
                        projectId: group.projectId,
                        groupId: group.id,
                        collapsed: !collapsed,
                      })
                    }}
                  >
                    <ChevronDown
                      aria-hidden="true"
                      className={`size-3.5 shrink-0 motion-safe:transition-transform ${collapsed ? '-rotate-90' : ''}`}
                    />
                    <span className="min-w-0 truncate" title={group.name}>
                      {group.name}
                    </span>
                    {creatingInGroup ? (
                      <span
                        className="ml-auto flex shrink-0 items-center gap-1.5"
                        data-testid="group-creating-indicator"
                      >
                        {current ? (
                          <span className="text-[10px] opacity-80">
                            {t('nav.group.current_badge')}
                          </span>
                        ) : null}
                        <LoaderCircle
                          aria-hidden="true"
                          className="size-3.5 shrink-0 animate-spin text-focus"
                          strokeWidth={2}
                        />
                      </span>
                    ) : current ? (
                      <span className="ml-auto shrink-0 text-[10px] opacity-80">
                        {t('nav.group.current_badge')}
                      </span>
                    ) : null}
                  </button>
                  {creatingInGroup ? (
                    <output className="sr-only">
                      {t('nav.group.creating_session_aria', { name: group.name })}
                    </output>
                  ) : null}
                  <div className="pointer-events-none absolute right-0.5 top-2.5 opacity-0 transition-opacity duration-150 ease-out group-hover/group:pointer-events-auto group-hover/group:opacity-100 group-focus-within/group:pointer-events-auto group-focus-within/group:opacity-100 group-data-[menu-open=true]/group:pointer-events-auto group-data-[menu-open=true]/group:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100">
                    {menuButton(
                      row.key,
                      { kind: 'group', group },
                      t('nav.group_actions_aria', { name: group.name }),
                    )}
                  </div>
                </li>
              )
            }
            if (row.kind === 'pin-divider') {
              return (
                <li
                  key={row.key}
                  {...attributes}
                  aria-hidden="true"
                  data-pin-divider={row.projectId}
                  data-drop-project={row.projectId}
                  data-drop-group=""
                  className="ml-2 px-2 py-1"
                >
                  <div className="h-px bg-border" />
                </li>
              )
            }
            if (row.kind === 'session') {
              const { session, group } = row
              const isPinned = Boolean(row.pinned || session.pinnedAt)
              const sessionTitle = resolveDisplayTitle(
                session.title,
                session.titlePlaceholderKind,
                t,
              )
              const selected = !remoteControl?.isRemoteActive && selectedSessionId === session.id
              const hasIndicator =
                session.activity.state !== 'idle' || (!selected && session.hasUnread)
              return (
                <li
                  key={row.key}
                  {...attributes}
                  className={`pact-nav-session-row group/session relative ml-2 ${group ? 'pact-nav-group-body h-8 pl-2' : 'h-[34px] rounded-xl'}`}
                  data-session-menu={session.id}
                  data-menu-open={menu?.key === row.key || undefined}
                  data-session-pinned={isPinned || undefined}
                  data-session-located={highlight === session.id}
                  data-drop-project={session.projectId}
                  data-drop-group={group?.id ?? ''}
                  data-group-color={group?.color}
                  data-group-head={row.bodyHead || undefined}
                  data-group-tail={row.bodyTail || undefined}
                  data-shortcut-session-id={session.id}
                  aria-busy={row.pending || undefined}
                  onPointerDown={(event) => {
                    hoverCard.dismissImmediate()
                    if (!busy && !row.pending && !isPinned)
                      drag.start(event, {
                        kind: 'session',
                        id: session.id,
                        projectId: session.projectId,
                        groupId: session.groupId ?? null,
                      })
                  }}
                  onPointerEnter={(event) =>
                    hoverCard.onRowPointerEnter(
                      event.currentTarget,
                      {
                        key: row.key,
                        session,
                        projectName: projectNameById.get(session.projectId) ?? '',
                        group,
                        isPinned,
                        selected,
                      },
                      event.pointerType,
                    )
                  }
                  onPointerLeave={() => hoverCard.onRowPointerLeave(row.key)}
                >
                  <button
                    className={`relative flex h-8 w-full touch-pan-y select-none items-center gap-2 rounded-xl px-2 text-left text-session text-secondary transition-colors duration-150 hover:bg-row-hover hover:text-primary group-data-[menu-open=true]/session:bg-row-hover group-data-[menu-open=true]/session:text-primary data-[selected=true]:bg-navigation-selected data-[selected=true]:font-medium data-[selected=true]:text-primary ${hasIndicator ? 'pr-9 [@media(hover:none)]:pr-[5.5rem] [@media(pointer:coarse)]:pr-[5.5rem]' : '[@media(hover:none)]:pr-[4rem] [@media(pointer:coarse)]:pr-[4rem]'}`}
                    data-selected={selected}
                    aria-disabled={row.pending || undefined}
                    aria-current={selected ? 'page' : undefined}
                    aria-label={
                      session.worktree
                        ? t('nav.session.worktree_aria', {
                            title: sessionTitle,
                            branch: session.worktree.branchName,
                          })
                        : sessionTitle
                    }
                    data-nav-primary
                    type="button"
                    onContextMenu={(event) => {
                      hoverCard.dismissImmediate()
                      openContextMenu(event, row.key, { kind: 'session', session })
                    }}
                    onClick={() => {
                      hoverCard.dismissImmediate()
                      if (row.pending) return
                      intentGeneration.current++
                      onSelectSession(session.id, { targetHostKey: 'local' })
                    }}
                  >
                    {isPinned ? (
                      <Pin
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-focus"
                        strokeWidth={1.85}
                      />
                    ) : null}
                    <span
                      className="pact-nav-fade-title min-w-0 flex-1 truncate"
                      data-has-indicator={hasIndicator || undefined}
                      title={
                        hoverCard.enabled
                          ? undefined
                          : session.worktree
                            ? t('nav.session.worktree_title', {
                                title: sessionTitle,
                                branch: session.worktree.branchName,
                              })
                            : sessionTitle
                      }
                    >
                      {sessionTitle}
                    </span>
                    <SessionActivityIndicator
                      activity={session.activity}
                      hasUnread={session.hasUnread}
                      selected={selected}
                    />
                  </button>
                  <div className="pointer-events-none absolute right-0.5 top-0.5 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-hover/session:pointer-events-auto group-hover/session:opacity-100 group-focus-within/session:pointer-events-auto group-focus-within/session:opacity-100 group-data-[menu-open=true]/session:pointer-events-auto group-data-[menu-open=true]/session:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100">
                    <button
                      className={ACTION}
                      type="button"
                      aria-label={t('nav.session.archive_aria', { title: sessionTitle })}
                      title={t('nav.session.archive_title')}
                      disabled={archivingSessionId === session.id}
                      onClick={() => onArchiveSession(session.id, { targetHostKey: 'local' })}
                    >
                      {archivingSessionId === session.id ? (
                        <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                      ) : (
                        <Archive aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                      )}
                    </button>
                    {menuButton(
                      row.key,
                      { kind: 'session', session },
                      t('nav.session_actions_aria', { title: sessionTitle }),
                    )}
                  </div>
                </li>
              )
            }
            if (row.kind === 'drop-slot')
              return (
                <li
                  key={row.key}
                  {...attributes}
                  aria-hidden="true"
                  className={`pact-nav-drop-slot relative ml-2 ${row.group ? 'pact-nav-group-body h-8' : 'h-[34px] rounded-control'}`}
                  data-drop-project={row.projectId}
                  data-drop-group={row.group?.id ?? ''}
                  data-drop-placement={row.placement?.kind}
                  data-drop-anchor={
                    row.placement && row.placement.kind !== 'first'
                      ? row.placement.sessionId
                      : undefined
                  }
                  data-group-color={row.group?.color}
                  data-group-head={row.bodyHead || undefined}
                  data-group-tail={row.bodyTail || undefined}
                />
              )
            const reading = readState?.key === row.key && !readState.error
            const failure = readState?.key === row.key ? readState.error : undefined
            const newer = row.input.cursor?.direction === 'newer'
            return (
              <li
                key={row.key}
                {...attributes}
                className={`relative ml-2 ${row.kind === 'session-page' && row.group ? 'pact-nav-group-body h-8 pl-2' : 'h-[34px]'}`}
                data-drop-project={row.input.projectId}
                data-drop-group={row.kind === 'session-page' ? (row.group?.id ?? '') : undefined}
                data-group-color={row.kind === 'session-page' ? row.group?.color : undefined}
                data-group-head={(row.kind === 'session-page' && row.bodyHead) || undefined}
                data-group-tail={(row.kind === 'session-page' && row.bodyTail) || undefined}
              >
                <button
                  className="flex h-8 w-full items-center gap-2 rounded-control px-2 text-left text-caption text-secondary hover:bg-surface-muted"
                  data-nav-primary
                  type="button"
                  aria-label={
                    failure ? t('nav.retry_action_aria', { label: row.label }) : row.label
                  }
                  title={failure}
                  aria-busy={reading}
                  onClick={() => void read(row, false)}
                >
                  {reading ? (
                    <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                  ) : newer ? (
                    <ChevronUp aria-hidden="true" className="size-3.5" />
                  ) : (
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                  )}
                  <span className="min-w-0 truncate">
                    {reading
                      ? t('nav.loading')
                      : failure
                        ? t('nav.could_not_load_retry')
                        : (row.shortLabel ?? row.label)}
                  </span>
                </button>
              </li>
            )
          })}
          {bottom > 0 && <li aria-hidden="true" style={{ height: bottom }} />}
        </ul>
      </ScrollArea>

      {menu && renderMenu(menu)}
      {editor && renderEditor(editor)}
      {remoteSidebar.overlays}
      <SidebarSessionHoverCardPortal controller={hoverCard} />
      <div className="min-w-0 px-2 text-caption">
        {loading && projects.length > 0 && (
          <output className="block px-2 text-tertiary">{t('nav.loading_sessions')}</output>
        )}
        <output className={notice?.visible ? 'block px-2 text-secondary' : 'sr-only'}>
          {notice?.message}
        </output>
      </div>
      <div className="mt-auto flex flex-col items-start gap-0.5 px-2 pt-1">
        {!isWebClientEnvironment() || remoteControl?.isRemoteActive ? (
          <ProviderUsagePanel
            visible={navigationVisible}
            activeHost={(() => {
              const active = remoteControl?.status?.activeHost
              if (!active || active.kind !== 'remote' || active.hostName) return active
              const matched = remoteControl?.status?.addedHosts.find(
                (host) => host.hostId === active.hostId,
              )
              return matched ? { ...active, hostName: matched.name } : active
            })()}
            onInteract={() => drag.cancel()}
          />
        ) : null}
        <button
          ref={settingsButtonRef}
          className="flex min-h-9 w-full items-center gap-group rounded-xl px-group py-2 text-left text-ui font-medium text-primary transition-colors duration-150 hover:bg-row-hover"
          type="button"
          title={appendShortcutToTooltip(t('nav.settings'), openSettingsShortcutLabel)}
          onClick={() => {
            drag.cancel()
            onOpenSettings(isWebClientEnvironment() ? 'remote-control' : 'session-defaults')
          }}
        >
          <Settings aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
          <span className="truncate">{t('nav.settings')}</span>
          {updateAvailable ? (
            <span className="ml-auto shrink-0 text-caption font-medium text-focus">
              {t('settings.nav.update_badge')}
            </span>
          ) : agentClisAttention ? (
            <span
              aria-label={t('settings.nav.agent_clis_attention_aria')}
              className="ml-auto size-1.5 shrink-0 rounded-full bg-status-warning-foreground"
            />
          ) : null}
        </button>
      </div>
    </div>
  )
}

interface ProjectNavigationHeaderProps {
  project: Project
  collapsed: boolean
  editing: boolean
  menuOpen: boolean
  saving: boolean
  creatingSession: boolean
  actionsPending: boolean
  onToggle: () => void
  onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) => void
  onRename: (name: string) => Promise<RpcResult<ProjectNameChange>>
  onFinishEditing: () => void
  onStartSession: () => void
  menuButton: React.ReactNode
}

function ProjectNavigationHeader({
  project,
  collapsed,
  editing,
  menuOpen,
  saving,
  creatingSession,
  actionsPending,
  onToggle,
  onContextMenu,
  onRename,
  onFinishEditing,
  onStartSession,
  menuButton,
}: ProjectNavigationHeaderProps): React.JSX.Element {
  const { t } = useI18n()
  const newSessionShortcutLabel = useShortcutLabel('session.new')
  const rowButtonRef = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)

  useLayoutEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false
      rowButtonRef.current?.focus({ preventScroll: true })
    }
  }, [editing])

  const folderIcons = (
    <span className="relative size-4" aria-hidden="true">
      <FolderOpen
        className={`absolute inset-0 size-4 transition-[opacity,transform] duration-150 ease-out ${collapsed ? 'scale-90 opacity-0' : 'scale-100 opacity-100'}`}
        strokeWidth={1.75}
      />
      <FolderClosed
        className={`absolute inset-0 size-4 transition-[opacity,transform] duration-150 ease-out ${collapsed ? 'scale-100 opacity-100' : 'scale-90 opacity-0'}`}
        strokeWidth={1.75}
      />
    </span>
  )

  if (editing) {
    return (
      <div className="group/project-header relative flex h-9 items-center gap-1 rounded-xl pl-0.5 pr-1">
        <button
          className="grid size-7 shrink-0 place-items-center rounded-lg text-secondary transition-colors duration-150 hover:bg-row-hover hover:text-primary"
          aria-label={
            collapsed
              ? t('nav.project.expand_aria', { name: project.name })
              : t('nav.project.collapse_aria', { name: project.name })
          }
          aria-expanded={!collapsed}
          title={collapsed ? t('nav.project.expand_title') : t('nav.project.collapse_title')}
          type="button"
          onClick={onToggle}
        >
          {folderIcons}
        </button>
        <ProjectInlineRenameForm
          key={project.id}
          project={project}
          saving={saving}
          actionsPending={actionsPending}
          onRename={onRename}
          onCancel={() => {
            returnFocus.current = true
            onFinishEditing()
          }}
        />
      </div>
    )
  }

  return (
    <div
      className="pact-nav-project-header group/project-header relative flex h-9 items-center gap-1 rounded-xl pl-0.5 pr-1 transition-colors duration-150 hover:bg-row-hover data-[menu-open=true]:bg-row-hover"
      data-menu-open={menuOpen || undefined}
      data-creating={creatingSession || undefined}
    >
      <button
        ref={rowButtonRef}
        className="flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-xl text-left text-ui font-medium text-primary [@media(hover:none)]:pr-16 [@media(pointer:coarse)]:pr-16"
        aria-label={
          collapsed
            ? t('nav.project.expand_aria', { name: project.name })
            : t('nav.project.collapse_aria', { name: project.name })
        }
        aria-expanded={!collapsed}
        title={project.directoryPath}
        data-nav-primary
        type="button"
        onContextMenu={onContextMenu}
        onClick={onToggle}
      >
        <span
          className="grid size-7 shrink-0 place-items-center rounded-lg text-secondary"
          aria-hidden="true"
        >
          {folderIcons}
        </span>
        <span className="pact-nav-fade-title min-w-0 flex-1 truncate pr-1">{project.name}</span>
      </button>
      <div className="pointer-events-none absolute right-1 top-1 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-hover/project-header:pointer-events-auto group-hover/project-header:opacity-100 group-focus-within/project-header:pointer-events-auto group-focus-within/project-header:opacity-100 group-data-[menu-open=true]/project-header:pointer-events-auto group-data-[menu-open=true]/project-header:opacity-100 group-data-[creating=true]/project-header:pointer-events-auto group-data-[creating=true]/project-header:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100">
        <button
          className="grid size-7 place-items-center rounded-lg text-tertiary transition-colors duration-150 hover:bg-row-hover hover:text-primary disabled:cursor-wait disabled:opacity-55"
          type="button"
          aria-label={t('nav.project.new_session_aria', { name: project.name })}
          title={appendShortcutToTooltip(
            t('nav.project.new_session_title'),
            newSessionShortcutLabel,
          )}
          disabled={actionsPending}
          data-busy={creatingSession || undefined}
          aria-busy={creatingSession || undefined}
          onClick={onStartSession}
        >
          {creatingSession ? (
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" strokeWidth={1.75} />
          ) : (
            <Plus aria-hidden="true" className="size-4" strokeWidth={1.75} />
          )}
        </button>
        {menuButton}
      </div>
    </div>
  )
}
