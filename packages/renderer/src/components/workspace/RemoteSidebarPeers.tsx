import {
  Archive,
  ChevronDown,
  FolderClosed,
  FolderOpen,
  Globe,
  LoaderCircle,
  MoreHorizontal,
  Pin,
  Plus,
  RefreshCw,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import type {
  CollaborationSession,
  Project,
  ProjectNameChange,
  RemoteAddedHost,
  RpcResult,
  SessionGroup,
  SessionGroupColor,
  SessionGroupPageCursor,
  SessionPageCursor,
  SessionPageScope,
} from '@pact/contracts'

import { MAX_PINNED_SESSIONS_PER_PROJECT, sessionGroupNameSchema } from '@pact/contracts'

import type { RemoteControlFlow } from '../../app/useRemoteControl'
import type { SidebarSessionHoverHandlers } from './SidebarSessionHoverCard'
import type { QuickCreatingTarget } from './useSessionWorkspace'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import {
  ProjectInlineRenameForm,
  SessionActivityIndicator,
  SIDEBAR_ACTION_CLASS,
  SidebarDissolveGroupDialog,
  SidebarGroupEditorPortal,
  SidebarGroupMenuItems,
  SidebarMenuPortal,
  SidebarProjectMenuItems,
  SidebarSessionMenuItems,
} from './sidebar-row-primitives'

export type TopLevelSidebarPeer =
  | { readonly kind: 'local'; readonly peerKey: string; readonly project: Project }
  | { readonly kind: 'remote'; readonly peerKey: string; readonly host: RemoteAddedHost }

export function localPeerKey(projectId: string): string {
  return `local:${projectId}`
}

export function remotePeerKey(hostId: string): string {
  return `remote:${hostId}`
}

export function remoteProjectCollapseKey(hostId: string, projectId: string): string {
  return `remote:${hostId}:${projectId}`
}

/**
 * Interleaves local projects and added remote hosts as completely flat top-level peers,
 * respecting the locally persisted `sidebarPeerOrder` (zero SQLite migration).
 */
export function orderTopLevelPeers(
  projects: readonly Project[],
  addedHosts: readonly RemoteAddedHost[],
  savedOrder: readonly string[] | undefined,
): TopLevelSidebarPeer[] {
  const byKey = new Map<string, TopLevelSidebarPeer>()
  const defaultKeys: string[] = []

  for (const project of projects) {
    const key = localPeerKey(project.id)
    byKey.set(key, { kind: 'local', peerKey: key, project })
    defaultKeys.push(key)
  }
  for (const host of addedHosts) {
    const key = remotePeerKey(host.hostId)
    byKey.set(key, { kind: 'remote', peerKey: key, host })
    defaultKeys.push(key)
  }

  const ordered: TopLevelSidebarPeer[] = []
  const seen = new Set<string>()
  for (const key of savedOrder ?? []) {
    const peer = byKey.get(key)
    if (peer && !seen.has(key)) {
      ordered.push(peer)
      seen.add(key)
    }
  }
  for (const key of defaultKeys) {
    if (!seen.has(key)) {
      const peer = byKey.get(key)
      if (peer) ordered.push(peer)
    }
  }
  return ordered
}

export function reorderPeerKeys(
  currentKeys: readonly string[],
  sourceKey: string,
  targetKey: string,
  placement: 'before' | 'after',
): string[] | undefined {
  if (sourceKey === targetKey) return undefined
  const filtered = currentKeys.filter((k) => k !== sourceKey)
  if (filtered.length === currentKeys.length) return undefined
  const targetIdx = filtered.indexOf(targetKey)
  if (targetIdx < 0) return undefined
  const insertAt = placement === 'before' ? targetIdx : targetIdx + 1
  filtered.splice(insertAt, 0, sourceKey)
  const unchanged =
    filtered.length === currentKeys.length && filtered.every((k, i) => k === currentKeys[i])
  return unchanged ? undefined : filtered
}

interface RemoteHostSidebarRowProps {
  readonly host: RemoteAddedHost
  readonly expanded: boolean
  readonly draggableEnabled: boolean
  readonly dropIndicator?: 'before' | 'after' | undefined
  readonly onToggle: () => void
  readonly onReconnect?: (() => void) | undefined
  readonly onDragStart: (event: React.DragEvent) => void
  readonly onDragOver: (event: React.DragEvent) => void
  readonly onDrop: (event: React.DragEvent) => void
  readonly onDragEnd: () => void
}

export function RemoteHostSidebarRow({
  host,
  expanded,
  draggableEnabled,
  dropIndicator,
  onToggle,
  onReconnect,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: RemoteHostSidebarRowProps): React.JSX.Element {
  const { t } = useI18n()
  const label = t('remote_control.devices.remote_prefix', { name: host.name })
  const online = host.connectionState === 'connected'
  const reconnecting =
    !online &&
    (host.autoReconnecting === true ||
      host.connectionState === 'reconnecting' ||
      host.connectionState === 'connecting')
  const disconnected = !online && !reconnecting

  const statusText = online
    ? t('remote_control.sidebar.status_online')
    : reconnecting
      ? t('remote_control.sidebar.status_reconnecting')
      : t('remote_control.sidebar.status_disconnected')

  return (
    <div
      className={`group/peer relative flex h-9 w-full items-center gap-1 rounded-xl pl-0.5 pr-1 transition-colors duration-150 hover:bg-row-hover ${
        dropIndicator === 'before'
          ? 'border-t-2 border-focus'
          : dropIndicator === 'after'
            ? 'border-b-2 border-focus'
            : ''
      }`}
      data-peer-key={remotePeerKey(host.hostId)}
      data-remote-host-id={host.hostId}
      data-remote-connection-state={host.connectionState ?? 'disconnected'}
      draggable={draggableEnabled}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <button
        type="button"
        data-nav-primary
        aria-expanded={expanded}
        aria-label={`${label} · ${statusText}`}
        title={`${label} · ${statusText}`}
        onClick={onToggle}
        className="flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-1 text-left"
      >
        <span
          className={`grid size-7 shrink-0 place-items-center rounded-lg transition-colors ${
            online || reconnecting ? 'text-focus' : 'text-tertiary opacity-65'
          }`}
          aria-hidden="true"
        >
          <Globe
            className={`size-4 ${reconnecting ? 'pact-globe-breathe' : ''}`}
            strokeWidth={1.8}
          />
        </span>
        <span
          className={`min-w-0 flex-1 truncate text-body font-medium ${
            disconnected ? 'text-secondary' : 'text-primary'
          }`}
        >
          {host.name}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        {disconnected && onReconnect ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              onReconnect()
            }}
            aria-label={t('remote_control.sidebar.reconnect')}
            title={t('remote_control.sidebar.reconnect')}
            data-testid="sidebar-remote-reconnect"
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary transition-colors hover:bg-surface-muted hover:text-focus focus-visible:outline-2 focus-visible:outline-focus"
          >
            <RefreshCw aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
          </button>
        ) : null}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={onToggle}
          className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-lg text-tertiary"
        >
          <ChevronDown
            className={`size-3.5 shrink-0 motion-safe:transition-transform ${
              expanded ? '' : '-rotate-90'
            }`}
            strokeWidth={1.85}
          />
        </button>
      </div>
    </div>
  )
}

function RemoteProjectRow(props: {
  readonly row: Extract<RemoteSidebarNavRow, { kind: 'remote-project' }>
  readonly creatingSession: boolean
  readonly actionsPending: boolean
  readonly controller: RemoteSidebarController | undefined
  readonly onStartRemoteSession: StartRemoteSessionFn | undefined
  readonly menuButton: React.ReactNode
}): React.JSX.Element {
  const { row, controller } = props
  const { t } = useI18n()
  const { project, collapsed, host } = row
  const pKey = remoteProjectCollapseKey(host.hostId, project.id)
  const editing = controller?.editingProjectKey === pKey
  const saving = controller?.savingProjectKey === pKey
  const menuOpen = controller?.openMenuKey === row.key
  const rowButtonRef = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)

  useLayoutEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false
      rowButtonRef.current?.focus({ preventScroll: true })
    }
  }, [editing])

  const toggleLabel = collapsed
    ? t('nav.project.expand_aria', { name: project.name })
    : t('nav.project.collapse_aria', { name: project.name })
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

  const target: RemoteMenuTarget = { kind: 'project', host, project }
  return (
    <div
      className={`${editing && controller ? '' : 'pact-nav-project-header transition-colors duration-150 hover:bg-row-hover data-[menu-open=true]:bg-row-hover '}group/project-header relative flex h-8.5 items-center gap-1 rounded-xl pl-0.5 pr-1`}
      data-menu-open={!editing && menuOpen ? true : undefined}
      data-creating={!editing && props.creatingSession ? true : undefined}
    >
      {editing && controller ? (
        <>
          <button
            className="grid size-7 shrink-0 place-items-center rounded-lg text-secondary transition-colors duration-150 hover:bg-row-hover hover:text-primary"
            aria-label={toggleLabel}
            aria-expanded={!collapsed}
            title={collapsed ? t('nav.project.expand_title') : t('nav.project.collapse_title')}
            type="button"
            onClick={() => controller.toggleCollapse(host.hostId, project.id)}
          >
            {folderIcons}
          </button>
          <ProjectInlineRenameForm
            key={project.id}
            project={project}
            saving={saving}
            actionsPending={props.actionsPending}
            onRename={(name) => controller.renameProject(host.hostId, project.id, name)}
            onCancel={() => {
              returnFocus.current = true
              controller.finishEditingProject()
            }}
          />
        </>
      ) : (
        <>
          <button
            ref={rowButtonRef}
            type="button"
            data-nav-primary
            aria-expanded={!collapsed}
            aria-label={toggleLabel}
            title={project.directoryPath}
            onContextMenu={controller?.bindContextMenu(row.key, target)}
            onClick={() => controller?.toggleCollapse(host.hostId, project.id)}
            className="flex h-8.5 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-xl text-left text-ui font-medium text-primary [@media(hover:none)]:pr-16 [@media(pointer:coarse)]:pr-16"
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
            {props.onStartRemoteSession ? (
              <button
                type="button"
                disabled={props.actionsPending}
                data-busy={props.creatingSession || undefined}
                aria-busy={props.creatingSession || undefined}
                onClick={() => props.onStartRemoteSession?.(host.hostId, project.id)}
                aria-label={t('nav.project.new_session_aria', { name: project.name })}
                title={t('nav.project.new_session_title')}
                className="grid size-7 cursor-pointer place-items-center rounded-lg text-tertiary transition-colors duration-150 hover:bg-row-hover hover:text-primary disabled:cursor-wait disabled:opacity-55"
              >
                {props.creatingSession ? (
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-4 animate-spin"
                    strokeWidth={1.75}
                  />
                ) : (
                  <Plus aria-hidden="true" className="size-4" strokeWidth={1.75} />
                )}
              </button>
            ) : null}
            {props.menuButton}
          </div>
        </>
      )}
    </div>
  )
}

function RemoteSessionRow(props: {
  readonly row: Extract<RemoteSidebarNavRow, { kind: 'remote-session' }>
  readonly selected: boolean
  readonly archiving: boolean
  readonly controller: RemoteSidebarController | undefined
  readonly onSelectRemoteSession:
    | ((hostId: string, projectId: string, sessionId: string) => void)
    | undefined
  readonly onArchiveSession:
    | ((sessionId: string, options?: { targetHostKey?: string }) => void)
    | undefined
  readonly menuButton: React.ReactNode
  readonly sessionHover?: SidebarSessionHoverHandlers | undefined
}): React.JSX.Element {
  const { row, selected, controller, sessionHover } = props
  const { t } = useI18n()
  const { session, group, host, project } = row
  const sessionTitle = resolveDisplayTitle(session.title, session.titlePlaceholderKind, t)
  const isPinned = Boolean(row.pinned || session.pinnedAt)
  const hasIndicator = session.activity.state !== 'idle' || (!selected && session.hasUnread)
  const hasHoverActions = Boolean(props.onArchiveSession || props.menuButton)
  const menuOpen = controller?.openMenuKey === row.key
  const target: RemoteMenuTarget = { kind: 'session', host, project, session }
  const targetHostKey = `remote:${host.hostId}`

  return (
    <div
      className={`${hasHoverActions ? 'pact-nav-session-row ' : ''}group/session relative ml-3 ${group ? 'pact-nav-group-body h-8 pl-2' : 'h-[34px] rounded-xl'}`}
      data-menu-open={menuOpen || undefined}
      data-session-pinned={isPinned || undefined}
      data-group-color={group?.color}
      data-group-head={row.bodyHead || undefined}
      data-group-tail={row.bodyTail || undefined}
      onPointerEnter={(event) =>
        sessionHover?.onRowPointerEnter(
          event.currentTarget,
          {
            key: row.key,
            session,
            projectName: project.name,
            hostName: host.name,
            group,
            isPinned,
            selected,
          },
          event.pointerType,
        )
      }
      onPointerLeave={() => sessionHover?.onRowPointerLeave(row.key)}
    >
      <button
        type="button"
        data-nav-primary
        data-selected={selected}
        aria-current={selected ? 'page' : undefined}
        aria-label={
          session.worktree
            ? t('nav.session.worktree_aria', {
                title: sessionTitle,
                branch: session.worktree.branchName,
              })
            : sessionTitle
        }
        onContextMenu={(event) => {
          sessionHover?.dismissImmediate()
          controller?.bindContextMenu(row.key, target)(event)
        }}
        onClick={() => {
          sessionHover?.dismissImmediate()
          props.onSelectRemoteSession?.(host.hostId, project.id, session.id)
        }}
        className={`relative flex h-8 w-full cursor-pointer select-none items-center gap-2 rounded-xl px-2 text-left text-session text-secondary transition-colors duration-150 hover:bg-row-hover hover:text-primary group-data-[menu-open=true]/session:bg-row-hover group-data-[menu-open=true]/session:text-primary data-[selected=true]:bg-navigation-selected data-[selected=true]:font-medium data-[selected=true]:text-primary ${hasIndicator ? 'pr-9 [@media(hover:none)]:pr-[5.5rem] [@media(pointer:coarse)]:pr-[5.5rem]' : '[@media(hover:none)]:pr-[4rem] [@media(pointer:coarse)]:pr-[4rem]'}`}
      >
        {isPinned ? (
          <Pin aria-hidden="true" className="size-3.5 shrink-0 text-focus" strokeWidth={1.85} />
        ) : null}
        <span
          className="pact-nav-fade-title min-w-0 flex-1 truncate"
          data-has-indicator={hasIndicator || undefined}
          title={
            sessionHover?.enabled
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
      {props.onArchiveSession || props.menuButton ? (
        <div className="pointer-events-none absolute right-0.5 top-0.5 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-hover/session:pointer-events-auto group-hover/session:opacity-100 group-focus-within/session:pointer-events-auto group-focus-within/session:opacity-100 group-data-[menu-open=true]/session:pointer-events-auto group-data-[menu-open=true]/session:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100">
          {props.onArchiveSession ? (
            <button
              type="button"
              className={SIDEBAR_ACTION_CLASS}
              aria-label={t('nav.session.archive_aria', { title: sessionTitle })}
              title={t('nav.session.archive_title')}
              disabled={props.archiving}
              onClick={() => props.onArchiveSession?.(session.id, { targetHostKey })}
            >
              {props.archiving ? (
                <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              ) : (
                <Archive aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              )}
            </button>
          ) : null}
          {props.menuButton}
        </div>
      ) : null}
    </div>
  )
}

type RemoteRowBase<K extends string, Extra = object> = {
  readonly key: string
  readonly kind: K
  readonly host: RemoteAddedHost
} & Extra

export type RemoteSidebarNavRow =
  | RemoteRowBase<'remote-host', { readonly expanded: boolean }>
  | RemoteRowBase<'remote-project', { readonly project: Project; readonly collapsed: boolean }>
  | RemoteRowBase<'remote-pin-divider', { readonly projectId: string }>
  | RemoteRowBase<
      'remote-group',
      {
        readonly project: Project
        readonly group: SessionGroup
        readonly collapsed: boolean
        readonly isFirst: boolean
        readonly isLast: boolean
      }
    >
  | RemoteRowBase<
      'remote-session',
      {
        readonly project: Project
        readonly session: CollaborationSession
        readonly pinned?: boolean | undefined
        readonly group?: SessionGroup | undefined
        readonly bodyHead?: boolean | undefined
        readonly bodyTail?: boolean | undefined
      }
    >
  | RemoteRowBase<
      'remote-page',
      {
        readonly projectId: string
        readonly target:
          | {
              readonly pageKind: 'sessions'
              readonly scope: SessionPageScope
              readonly cursor?: SessionPageCursor | undefined
            }
          | { readonly pageKind: 'groups'; readonly cursor?: SessionGroupPageCursor | undefined }
        readonly group?: SessionGroup | undefined
        readonly bodyHead?: boolean | undefined
        readonly bodyTail?: boolean | undefined
      }
    >
  | RemoteRowBase<'remote-status'>

function sortProjectGroups(
  groups: readonly SessionGroup[] | undefined,
  projectId: string,
): SessionGroup[] {
  return (groups ?? [])
    .filter((g) => g.projectId === projectId)
    .toSorted((a, b) => a.position - b.position || a.creationOrdinal - b.creationOrdinal)
}

function findRemoteScopePage(
  catalog: NonNullable<RemoteControlFlow['remoteCatalog']>,
  projectId: string,
  scope: SessionPageScope,
): { readonly hasMore: boolean; readonly cursor?: SessionPageCursor | undefined } {
  const matchScope = (s: SessionPageScope): boolean =>
    s.kind === scope.kind &&
    (s.kind !== 'group' || (scope.kind === 'group' && s.groupId === scope.groupId))
  const cursor = catalog.nextSessionCursors?.find(
    (c) => c.projectId === projectId && matchScope(c.scope),
  )
  if (cursor) return { hasMore: true, cursor }
  const unloaded = catalog.unloadedSessionScopes?.some(
    (u) => u.projectId === projectId && matchScope(u.scope),
  )
  return unloaded ? { hasMore: true } : { hasMore: false }
}

function isRemoteCatalogSnapshot(
  value:
    | RemoteControlFlow['catalogStateByHostId']
    | NonNullable<RemoteControlFlow['remoteCatalog']>,
): value is NonNullable<RemoteControlFlow['remoteCatalog']> {
  return 'hostId' in value && typeof value.hostId === 'string' && Array.isArray(value.projects)
}

function resolveRemoteCatalogForHost(
  catalogSource:
    | RemoteControlFlow['catalogStateByHostId']
    | RemoteControlFlow['remoteCatalog']
    | undefined,
  hostId: string,
): RemoteControlFlow['remoteCatalog'] {
  if (!catalogSource) return undefined
  if (isRemoteCatalogSnapshot(catalogSource)) {
    return catalogSource.hostId === hostId ? catalogSource : undefined
  }
  return catalogSource[hostId]?.snapshot
}

export function appendRemoteHostRows(
  out: RemoteSidebarNavRow[],
  host: RemoteAddedHost,
  expandedRemoteHostIds: readonly string[] | string | undefined,
  catalogSource:
    | RemoteControlFlow['catalogStateByHostId']
    | RemoteControlFlow['remoteCatalog']
    | undefined,
  collapsedProjects?: ReadonlySet<string>,
): void {
  const expanded = Array.isArray(expandedRemoteHostIds)
    ? expandedRemoteHostIds.includes(host.hostId)
    : expandedRemoteHostIds === host.hostId
  out.push({ key: `remote-host:${host.hostId}`, kind: 'remote-host', host, expanded })
  if (!expanded) return
  const catalog = resolveRemoteCatalogForHost(catalogSource, host.hostId)
  if (!catalog || catalog.projects.length === 0) {
    out.push({ key: `remote-status:${host.hostId}`, kind: 'remote-status', host })
    return
  }
  const allGroups = catalog.groups ?? []
  for (const rProject of catalog.projects) {
    if (rProject.archivedAt) continue
    const collapseKey = remoteProjectCollapseKey(host.hostId, rProject.id)
    const collapsed = Boolean(collapsedProjects?.has(collapseKey))
    out.push({
      key: `remote-project:${host.hostId}:${rProject.id}`,
      kind: 'remote-project',
      host,
      project: rProject,
      collapsed,
    })
    if (collapsed) continue

    const projectSessions = catalog.sessions.filter(
      (s) => s.projectId === rProject.id && s.status !== 'archived' && !s.sidebarHidden,
    )
    const projectGroups = sortProjectGroups(allGroups, rProject.id)
    const validGroupIds = new Set(projectGroups.map((g) => g.id))

    const pinnedSessions = projectSessions
      .filter((s) => Boolean(s.pinnedAt))
      .toSorted(
        (a, b) => (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? '') || b.id.localeCompare(a.id),
      )
    const ungroupedSessions = projectSessions
      .filter((s) => !s.pinnedAt && (!s.groupId || !validGroupIds.has(s.groupId)))
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    const pinnedMore = findRemoteScopePage(catalog, rProject.id, { kind: 'pinned' })
    const ungroupedMore = findRemoteScopePage(catalog, rProject.id, { kind: 'ungrouped' })
    const nextGroupCursor = catalog.nextGroupCursors?.find((c) => c.projectId === rProject.id)

    const pushSession = (
      session: CollaborationSession,
      extra?: {
        readonly pinned?: boolean
        readonly group?: SessionGroup
        readonly bodyHead?: boolean
        readonly bodyTail?: boolean
      },
    ): void => {
      out.push({
        key: `remote-session:${host.hostId}:${session.id}`,
        kind: 'remote-session',
        host,
        project: rProject,
        session,
        ...extra,
      })
    }

    const pushPage = (
      suffix: string,
      target: Extract<RemoteSidebarNavRow, { kind: 'remote-page' }>['target'],
      extra?: {
        readonly group?: SessionGroup
        readonly bodyHead?: boolean
        readonly bodyTail?: boolean
      },
    ): void => {
      out.push({
        key: `remote-page:${host.hostId}:${rProject.id}:${suffix}`,
        kind: 'remote-page',
        host,
        projectId: rProject.id,
        target,
        ...extra,
      })
    }

    for (const s of pinnedSessions) pushSession(s, { pinned: true })
    if (pinnedMore.hasMore) {
      pushPage('pinned', {
        pageKind: 'sessions',
        scope: { kind: 'pinned' },
        cursor: pinnedMore.cursor,
      })
    }

    const hasBody =
      ungroupedSessions.length > 0 ||
      ungroupedMore.hasMore ||
      projectGroups.length > 0 ||
      Boolean(nextGroupCursor)
    if ((pinnedSessions.length > 0 || pinnedMore.hasMore) && hasBody) {
      out.push({
        key: `remote-pin-divider:${host.hostId}:${rProject.id}`,
        kind: 'remote-pin-divider',
        host,
        projectId: rProject.id,
      })
    }

    for (const s of ungroupedSessions) pushSession(s)
    if (ungroupedMore.hasMore) {
      pushPage('ungrouped', {
        pageKind: 'sessions',
        scope: { kind: 'ungrouped' },
        cursor: ungroupedMore.cursor,
      })
    }

    for (let gIdx = 0; gIdx < projectGroups.length; gIdx += 1) {
      const group = projectGroups[gIdx]!
      out.push({
        key: `remote-group:${host.hostId}:${group.id}`,
        kind: 'remote-group',
        host,
        project: rProject,
        group,
        collapsed: group.collapsed,
        isFirst: gIdx === 0,
        isLast: gIdx === projectGroups.length - 1 && !nextGroupCursor,
      })
      if (group.collapsed) continue
      const members = projectSessions.filter((s) => !s.pinnedAt && s.groupId === group.id)
      const groupMore = findRemoteScopePage(catalog, rProject.id, {
        kind: 'group',
        groupId: group.id,
      })
      for (let mIdx = 0; mIdx < members.length; mIdx += 1) {
        pushSession(members[mIdx]!, {
          group,
          bodyHead: mIdx === 0,
          bodyTail: mIdx === members.length - 1 && !groupMore.hasMore,
        })
      }
      if (groupMore.hasMore) {
        pushPage(
          `group:${group.id}`,
          {
            pageKind: 'sessions',
            scope: { kind: 'group', groupId: group.id },
            cursor: groupMore.cursor,
          },
          { group, bodyHead: members.length === 0, bodyTail: true },
        )
      }
    }
    if (nextGroupCursor) {
      pushPage('groups', { pageKind: 'groups', cursor: nextGroupCursor })
    }
  }
}

export interface PeerDragHandlers {
  readonly enabled: boolean
  readonly dropTargetKey: string | undefined
  readonly dropPlacement: 'before' | 'after' | undefined
  readonly bindDrag: (peerKey: string) => {
    readonly draggable: boolean
    readonly onDragStart: (event: React.DragEvent) => void
    readonly onDragOver: (event: React.DragEvent) => void
    readonly onDrop: (event: React.DragEvent) => void
    readonly onDragEnd: () => void
  }
}

export function usePeerReorderDrag(
  orderedPeerKeys: readonly string[],
  enabled: boolean,
  onPersistOrder: ((order: string[]) => void) | undefined,
): PeerDragHandlers {
  const [sourceKey, setSourceKey] = useState<string | undefined>(undefined)
  const [target, setTarget] = useState<
    { readonly peerKey: string; readonly placement: 'before' | 'after' } | undefined
  >(undefined)

  const commitDrop = (targetKey: string, placement: 'before' | 'after'): void => {
    const src = sourceKey
    setSourceKey(undefined)
    setTarget(undefined)
    if (!src || !onPersistOrder) return
    const next = reorderPeerKeys(orderedPeerKeys, src, targetKey, placement)
    if (next) onPersistOrder(next)
  }

  return {
    enabled,
    dropTargetKey: target?.peerKey,
    dropPlacement: target?.placement,
    bindDrag: (peerKey: string) => ({
      draggable: enabled,
      onDragStart: (event: React.DragEvent) => {
        if (!enabled) return
        setSourceKey(peerKey)
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', peerKey)
      },
      onDragOver: (event: React.DragEvent) => {
        if (!sourceKey || sourceKey === peerKey) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        const placement = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
        setTarget({ peerKey, placement })
      },
      onDrop: (event: React.DragEvent) => {
        if (!sourceKey) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        const placement = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
        commitDrop(peerKey, placement)
      },
      onDragEnd: () => {
        setSourceKey(undefined)
        setTarget(undefined)
      },
    }),
  }
}

type RemoteMenuTarget = { readonly host: RemoteAddedHost; readonly project: Project } & (
  | { readonly kind: 'project' }
  | {
      readonly kind: 'group'
      readonly group: SessionGroup
      readonly isFirst: boolean
      readonly isLast: boolean
    }
  | { readonly kind: 'session'; readonly session: CollaborationSession }
)

interface RemoteMenuState {
  readonly key: string
  readonly target: RemoteMenuTarget
  readonly anchor: HTMLElement
  readonly point?: { x: number; y: number } | undefined
  readonly picker?: boolean | undefined
  readonly openedRevision?: number | undefined
}

interface RemoteGroupEditorState {
  readonly anchor: HTMLElement
  readonly hostId: string
  readonly projectId: string
  readonly openedRevision?: number | undefined
  readonly id?: string | undefined
  readonly newGroupId?: string | undefined
  readonly initialName?: string | undefined
  readonly initialColor?: SessionGroupColor | undefined
  readonly sessionId?: string | undefined
  readonly name: string
  readonly color: SessionGroupColor
  readonly error?: string | undefined
}

type PendingRemoteVerification = {
  readonly opKey: string
  readonly verify: () => Promise<'applied' | 'not_applied' | 'unknown'>
}

const pendingRemoteVerifications = new Map<string, PendingRemoteVerification>()

type StartRemoteSessionFn = (
  hostId: string,
  projectId: string,
  groupId?: string,
  options?: { forceForm?: boolean },
) => void

async function checkRemoteRead<T>(
  req: Promise<RpcResult<T>>,
  predicate: (value: T) => boolean,
): Promise<'applied' | 'not_applied' | 'unknown'> {
  const res = await req
  return !res.ok ? 'unknown' : predicate(res.value) ? 'applied' : 'not_applied'
}

export type RemoteSidebarController = ReturnType<typeof useRemoteSidebarController>

export function useRemoteSidebarController(opts: {
  readonly remoteControl: RemoteControlFlow | undefined
  readonly quickCreating?: QuickCreatingTarget | undefined
  readonly creating?: boolean | undefined
  readonly archivingProjectId?: string | undefined
  readonly archivingSessionId?: string | undefined
  readonly onToggleCollapseKey: (collapseKey: string) => void
  readonly onStartRemoteSession?: StartRemoteSessionFn | undefined
  readonly onOpenProjectDefaults?:
    | ((projectId: string, options?: { targetHostKey?: string }) => void)
    | undefined
  readonly onArchiveProject: (projectId: string, targetHostKey?: string) => void
  readonly onDeleteSession?: ((sessionId: string, targetHostKey?: string) => void) | undefined
  readonly onCopyNotice?: ((message: string) => void) | undefined
  readonly onNotice?: ((message: string) => void) | undefined
  readonly onWillOpenOverlay?: (() => void) | undefined
}) {
  const { remoteControl, onNotice, onToggleCollapseKey } = opts
  const { t } = useI18n()
  const [menu, setMenu] = useState<RemoteMenuState | undefined>()
  const [editor, setEditor] = useState<RemoteGroupEditorState | undefined>()
  const [dissolveTarget, setDissolveTarget] = useState<
    | {
        readonly hostId: string
        readonly group: SessionGroup
        readonly openedRevision?: number | undefined
      }
    | undefined
  >()
  const [editingProjectKey, setEditingProjectKey] = useState<string | undefined>()
  const [savingProjectKey, setSavingProjectKey] = useState<string | undefined>()
  const [loadingPageKey, setLoadingPageKey] = useState<string | undefined>()
  const [failedPageKey, setFailedPageKey] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)

  const remoteControlRef = useRef(remoteControl)
  useLayoutEffect(() => {
    remoteControlRef.current = remoteControl
  }, [remoteControl])

  const menuRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLFormElement>(null)
  const menuId = useId()

  const closeMenu = (restore: boolean): void => {
    if (restore && menu?.anchor.isConnected) menu.anchor.focus({ preventScroll: true })
    setMenu(undefined)
  }
  const closeEditor = (restore: boolean): void => {
    if (busy) return
    if (restore && editor?.anchor.isConnected) editor.anchor.focus({ preventScroll: true })
    setEditor(undefined)
  }

  useLayoutEffect(() => {
    if (menu?.anchor.isConnected) {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
    }
  }, [menu])

  useEffect(() => {
    if (!menu && !editor) return undefined
    const onPointerDown = (e: PointerEvent): void => {
      const node = e.target instanceof Node ? e.target : null
      if (menu && !menuRef.current?.contains(node) && !menu.anchor.contains(node)) {
        setMenu(undefined)
      }
      if (editor && !editorRef.current?.contains(node) && !editor.anchor.contains(node)) {
        setEditor(undefined)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (menu) {
        e.stopPropagation()
        closeMenu(true)
      } else if (editor && !busy) {
        e.stopPropagation()
        closeEditor(true)
      }
    }
    const onResize = (): void => {
      setMenu(undefined)
      if (!busy) setEditor(undefined)
    }
    const bind = (fn: typeof window.addEventListener): void => {
      fn('pointerdown', onPointerDown, true)
      fn('keydown', onKeyDown, true)
      fn('resize', onResize)
    }
    bind(window.addEventListener)
    return () => bind(window.removeEventListener)
  })

  const closeOverlays = (): void => {
    if (menu) setMenu(undefined)
    if (editor) setEditor(undefined)
  }

  const GROUP_ERROR_KEYS: Record<
    string,
    'nav.group_conflict' | 'nav.save_pending' | 'nav.group_editor.name_error'
  > = {
    CONFLICT: 'nav.group_conflict',
    UNCERTAIN: 'nav.save_pending',
    VALIDATION: 'nav.group_editor.name_error',
  }
  const localizeGroupError = (code: string): string =>
    t(GROUP_ERROR_KEYS[code] ?? 'nav.group_write_failed')

  const canBackgroundReadHost = (hostId: string): boolean => {
    const rc = remoteControlRef.current
    if (!rc) return false
    const viewing = rc.isRemoteHostExpanded(hostId) || rc.activeHost?.hostId === hostId
    const connected = rc.status?.addedHosts.some(
      (h) => h.hostId === hostId && h.connectionState === 'connected',
    )
    return viewing && Boolean(connected)
  }

  const readCachedGroupRevision = (hostId: string, projectId: string): number | undefined =>
    remoteControlRef.current?.getRemoteCatalog(hostId)?.groupRevisions?.[projectId]

  const settlePendingVerification = async (
    hostId: string,
    opKey: string,
  ): Promise<'clear' | 'already_applied' | 'blocked'> => {
    const pending = pendingRemoteVerifications.get(hostId)
    if (!pending) return 'clear'
    const outcome = await pending.verify().catch(() => 'unknown' as const)
    if (outcome === 'unknown') return 'blocked'
    if (pendingRemoteVerifications.get(hostId) === pending) {
      pendingRemoteVerifications.delete(hostId)
    }
    return outcome === 'applied' && pending.opKey === opKey ? 'already_applied' : 'clear'
  }

  const recordUnverifiedIfUnknown = async (
    hostId: string,
    opKey: string,
    verify: () => Promise<'applied' | 'not_applied' | 'unknown'>,
  ): Promise<'applied' | 'not_applied' | 'unknown'> => {
    const out = canBackgroundReadHost(hostId)
      ? await verify().catch(() => 'unknown' as const)
      : 'unknown'
    if (out === 'unknown') {
      if (!pendingRemoteVerifications.has(hostId) && pendingRemoteVerifications.size >= 32) {
        const oldest = pendingRemoteVerifications.keys().next().value
        if (oldest !== undefined) pendingRemoteVerifications.delete(oldest)
      }
      pendingRemoteVerifications.set(hostId, { opKey, verify })
    }
    return out
  }

  const getExpectedGroupRevision = async (
    hostId: string,
    projectId: string,
    openedRevision?: number,
  ): Promise<number | undefined> => {
    if (openedRevision !== undefined) return openedRevision
    const cached = readCachedGroupRevision(hostId, projectId)
    if (cached !== undefined) return cached
    const page = await window.pact.getSessionGroups({
      projectId,
      targetHostKey: `remote:${hostId}`,
    })
    return page.ok ? page.value.revision : undefined
  }

  const runRemoteGroupWrite = async (
    hostId: string,
    projectId: string,
    call: (
      expectedRevision: number,
    ) => Promise<RpcResult<Parameters<RemoteControlFlow['applyRemoteGroupMutation']>[2]>>,
    options?: {
      readonly opKey?: string | undefined
      readonly openedRevision?: number | undefined
      readonly canReplayAfterConflict?: (
        snapshot: NonNullable<RemoteControlFlow['remoteCatalog']>,
      ) => boolean
      readonly reconcileOnUncertain?: () => Promise<'applied' | 'not_applied' | 'unknown'>
      readonly onErrorMessage?: (message: string) => void
    },
  ): Promise<boolean> => {
    const rc = remoteControlRef.current
    if (busy || !rc) return false
    setBusy(true)
    const opKey = options?.opKey ?? `group:${projectId}:${crypto.randomUUID()}`
    const reportError = (msg: string): void =>
      options?.onErrorMessage ? options.onErrorMessage(msg) : onNotice?.(msg)
    const verifyAndRefresh = async (): Promise<'applied' | 'not_applied' | 'unknown'> => {
      if (!canBackgroundReadHost(hostId)) return 'unknown'
      if (!options?.reconcileOnUncertain) {
        return (await rc.refreshRemoteHostCatalog(hostId)) ? 'not_applied' : 'unknown'
      }
      const outcome = await options.reconcileOnUncertain()
      if (outcome !== 'unknown' && canBackgroundReadHost(hostId)) {
        await rc.refreshRemoteHostCatalog(hostId)
      }
      return outcome
    }
    const safeCall = (r: number) =>
      call(r).catch(
        (): RpcResult<Parameters<RemoteControlFlow['applyRemoteGroupMutation']>[2]> => ({
          ok: false,
          error: { code: 'UNCERTAIN', message: '' },
        }),
      )
    try {
      const settled = await settlePendingVerification(hostId, opKey)
      if (settled === 'already_applied') return true
      if (settled === 'blocked') {
        reportError(t('nav.save_pending'))
        return false
      }
      const rev = await getExpectedGroupRevision(hostId, projectId, options?.openedRevision).catch(
        () => undefined,
      )
      if (rev === undefined) {
        reportError(t('nav.load_error_default'))
        return false
      }
      let res = await safeCall(rev)
      if (!res.ok && res.error.code === 'CONFLICT') {
        const freshSnap = await rc.refreshRemoteHostCatalog(hostId).catch(() => undefined)
        const freshRev = freshSnap?.groupRevisions?.[projectId]
        if (
          !freshSnap ||
          freshRev === undefined ||
          !freshSnap.projects.some((p) => p.id === projectId) ||
          !options?.canReplayAfterConflict?.(freshSnap)
        ) {
          reportError(t('nav.group_conflict'))
          return false
        }
        res = await safeCall(freshRev)
      }
      if (!res.ok) {
        if (res.error.code === 'UNCERTAIN') {
          const outcome = await recordUnverifiedIfUnknown(hostId, opKey, verifyAndRefresh)
          if (outcome === 'applied') return true
          reportError(t('nav.save_pending'))
          return false
        }
        reportError(localizeGroupError(res.error.code))
        return false
      }
      remoteControlRef.current?.applyRemoteGroupMutation(hostId, projectId, res.value)
      return true
    } finally {
      setBusy(false)
    }
  }

  const renameProject = async (
    hostId: string,
    projectId: string,
    name: string,
  ): Promise<RpcResult<ProjectNameChange>> => {
    const rc = remoteControlRef.current
    const opKey = `rename:${projectId}:${name}`
    setSavingProjectKey(remoteProjectCollapseKey(hostId, projectId))
    const verifyRename = async (): Promise<'applied' | 'not_applied' | 'unknown'> => {
      if (!canBackgroundReadHost(hostId)) return 'unknown'
      const snap = await rc?.refreshRemoteHostCatalog(hostId)
      if (!snap) return 'unknown'
      return snap.projects.find((p) => p.id === projectId)?.name === name
        ? 'applied'
        : 'not_applied'
    }
    try {
      const settled = await settlePendingVerification(hostId, opKey)
      if (settled === 'already_applied') return { ok: true, value: { projectId, name } }
      if (settled === 'blocked') {
        return { ok: false, error: { code: 'UNCERTAIN', message: t('nav.save_pending') } }
      }
      const res = await window.pact
        .renameProject({ projectId, name, targetHostKey: `remote:${hostId}` })
        .catch((): RpcResult<ProjectNameChange> => ({
          ok: false,
          error: { code: 'UNCERTAIN', message: t('nav.project.name_save_failed') },
        }))
      if (res.ok) {
        remoteControl?.renameRemoteProject(hostId, projectId, res.value.name)
        return res
      }
      if (
        res.error.code === 'UNCERTAIN' &&
        (await recordUnverifiedIfUnknown(hostId, opKey, verifyRename)) === 'applied'
      ) {
        return { ok: true, value: { projectId, name } }
      }
      return res
    } finally {
      setSavingProjectKey(undefined)
    }
  }

  const toggleGroupCollapse = async (hostId: string, group: SessionGroup): Promise<void> => {
    const nextCollapsed = !group.collapsed
    const targetHostKey = `remote:${hostId}`
    await runRemoteGroupWrite(
      hostId,
      group.projectId,
      (expectedRevision) =>
        window.pact.updateSessionGroup({
          projectId: group.projectId,
          groupId: group.id,
          expectedRevision,
          collapsed: nextCollapsed,
          targetHostKey,
        }),
      {
        canReplayAfterConflict: (snap) =>
          Boolean(snap.groups?.some((g) => g.id === group.id && g.collapsed === group.collapsed)),
        reconcileOnUncertain: () =>
          checkRemoteRead(
            window.pact.getSessionGroup({
              projectId: group.projectId,
              groupId: group.id,
              targetHostKey,
            }),
            (d) => d.exists && d.group.collapsed === nextCollapsed,
          ),
      },
    )
  }

  const togglePin = async (hostId: string, session: CollaborationSession): Promise<void> => {
    if (busy || typeof window.pact.setSessionPinned !== 'function') return
    const nextPinned = !session.pinnedAt
    const targetHostKey = `remote:${hostId}`
    const opKey = `pin:${session.id}:${String(nextPinned)}`
    const verifyPin = async (): Promise<'applied' | 'not_applied' | 'unknown'> => {
      if (!canBackgroundReadHost(hostId)) return 'unknown'
      const outcome = await checkRemoteRead(
        window.pact.getSessionMembership({
          projectId: session.projectId,
          sessionId: session.id,
          targetHostKey,
        }),
        (m) => m.exists && Boolean(m.pinnedAt) === nextPinned,
      )
      if (outcome !== 'unknown' && canBackgroundReadHost(hostId)) {
        await remoteControlRef.current?.refreshRemoteHostCatalog(hostId)
      }
      return outcome
    }
    setBusy(true)
    try {
      const settled = await settlePendingVerification(hostId, opKey)
      if (settled === 'already_applied') return
      if (settled === 'blocked') {
        onNotice?.(t('nav.save_pending'))
        return
      }
      const res = await window.pact
        .setSessionPinned({ sessionId: session.id, pinned: nextPinned, targetHostKey })
        .catch(() => ({ ok: false, error: { code: 'UNCERTAIN' as const, message: '' } }) as const)
      if (res.ok) {
        remoteControlRef.current?.applyRemoteSessionCatalogChange(res.value, hostId)
        return
      }
      if (res.error.code === 'UNCERTAIN') {
        if ((await recordUnverifiedIfUnknown(hostId, opKey, verifyPin)) !== 'applied') {
          onNotice?.(t('nav.save_pending'))
        }
        return
      }
      onNotice?.(
        res.error.code === 'VALIDATION' && nextPinned
          ? t('nav.pin_limit_reached', { max: MAX_PINNED_SESSIONS_PER_PROJECT })
          : t('nav.group_write_failed'),
      )
    } finally {
      setBusy(false)
    }
  }

  const copySessionId = async (session: CollaborationSession): Promise<void> => {
    const ok = await navigator.clipboard.writeText(session.id).then(
      () => true,
      () => false,
    )
    if (!ok) onNotice?.(t('nav.session_id_copy_failed'))
  }

  const saveGroupEditor = async (): Promise<void> => {
    if (!editor || busy) return
    const parsedName = sessionGroupNameSchema.safeParse(editor.name)
    if (!parsedName.success) {
      setEditor({ ...editor, error: t('nav.group_editor.name_error') })
      return
    }
    const { hostId, projectId } = editor
    const targetHostKey = `remote:${hostId}`
    const onErrorMessage = (errMsg: string): void =>
      setEditor((cur) => (cur ? { ...cur, error: errMsg } : cur))
    if (editor.id) {
      const groupId = editor.id
      const nameChanged = parsedName.data !== editor.initialName
      const colorChanged = editor.color !== editor.initialColor
      if (!nameChanged && !colorChanged) {
        setEditor(undefined)
        return
      }
      const ok = await runRemoteGroupWrite(
        hostId,
        projectId,
        (expectedRevision) =>
          window.pact.updateSessionGroup({
            projectId,
            groupId,
            expectedRevision,
            ...(nameChanged ? { name: parsedName.data } : {}),
            ...(colorChanged ? { color: editor.color } : {}),
            targetHostKey,
          }),
        {
          opKey: `update:${groupId}:${parsedName.data}:${editor.color}`,
          openedRevision: editor.openedRevision,
          canReplayAfterConflict: (snap) => {
            const fresh = snap.groups?.find((g) => g.id === groupId)
            return Boolean(
              fresh &&
              (!nameChanged || fresh.name === editor.initialName) &&
              (!colorChanged || fresh.color === editor.initialColor),
            )
          },
          reconcileOnUncertain: () =>
            checkRemoteRead(
              window.pact.getSessionGroup({ projectId, groupId, targetHostKey }),
              (d) =>
                d.exists &&
                (!nameChanged || d.group.name === parsedName.data) &&
                (!colorChanged || d.group.color === editor.color),
            ),
          onErrorMessage,
        },
      )
      if (ok) setEditor(undefined)
      return
    }

    const stableGroupId = editor.newGroupId ?? crypto.randomUUID()
    if (!editor.newGroupId) setEditor({ ...editor, newGroupId: stableGroupId })
    const ok = await runRemoteGroupWrite(
      hostId,
      projectId,
      (expectedRevision) =>
        window.pact.createSessionGroup({
          projectId,
          groupId: stableGroupId,
          name: parsedName.data,
          color: editor.color,
          expectedRevision,
          ...(editor.sessionId ? { sessionId: editor.sessionId } : {}),
          targetHostKey,
        }),
      {
        opKey: `create:${stableGroupId}`,
        openedRevision: editor.openedRevision,
        canReplayAfterConflict: (snap) =>
          !snap.groups?.some((g) => g.id === stableGroupId) &&
          (!editor.sessionId ||
            snap.sessions.some((s) => s.id === editor.sessionId && s.status !== 'archived')),
        reconcileOnUncertain: async () => {
          const grp = await checkRemoteRead(
            window.pact.getSessionGroup({ projectId, groupId: stableGroupId, targetHostKey }),
            (d) => d.exists,
          )
          return grp !== 'applied' || !editor.sessionId
            ? grp
            : checkRemoteRead(
                window.pact.getSessionMembership({
                  projectId,
                  sessionId: editor.sessionId,
                  targetHostKey,
                }),
                (m) => m.exists && m.groupId === stableGroupId,
              )
        },
        onErrorMessage,
      },
    )
    if (ok) setEditor(undefined)
  }

  const confirmDissolve = async (): Promise<void> => {
    if (!dissolveTarget || busy) return
    const { hostId, group } = dissolveTarget
    const targetHostKey = `remote:${hostId}`
    const ok = await runRemoteGroupWrite(
      hostId,
      group.projectId,
      (expectedRevision) =>
        window.pact.dissolveSessionGroup({
          projectId: group.projectId,
          groupId: group.id,
          expectedRevision,
          targetHostKey,
        }),
      {
        opKey: `dissolve:${group.id}`,
        openedRevision: dissolveTarget.openedRevision,
        reconcileOnUncertain: () =>
          checkRemoteRead(
            window.pact.getSessionGroup({
              projectId: group.projectId,
              groupId: group.id,
              targetHostKey,
            }),
            (d) => !d.exists,
          ),
      },
    )
    if (
      ok ||
      !remoteControlRef.current?.getRemoteCatalog(hostId)?.groups?.some((g) => g.id === group.id)
    ) {
      setDissolveTarget(undefined)
    }
  }

  const loadPageRow = async (
    row: Extract<RemoteSidebarNavRow, { kind: 'remote-page' }>,
  ): Promise<void> => {
    const rc = remoteControlRef.current
    if (!rc || loadingPageKey) return
    setLoadingPageKey(row.key)
    setFailedPageKey((cur) => (cur === row.key ? undefined : cur))
    const req =
      row.target.pageKind === 'sessions'
        ? rc.loadRemoteSessionPage(row.host.hostId, {
            projectId: row.projectId,
            scope: row.target.scope,
            cursor: row.target.cursor,
          })
        : rc.loadRemoteGroupPage(row.host.hostId, {
            projectId: row.projectId,
            cursor: row.target.cursor,
          })
    if (!(await req.catch(() => false))) setFailedPageKey(row.key)
    setLoadingPageKey(undefined)
  }

  const openMenu = (
    key: string,
    target: RemoteMenuTarget,
    anchor: HTMLElement,
    point?: { x: number; y: number },
  ): void => {
    opts.onWillOpenOverlay?.()
    setEditor(undefined)
    const openedRevision = readCachedGroupRevision(target.host.hostId, target.project.id)
    setMenu((prev) =>
      prev?.key === key && !point ? undefined : { key, target, anchor, point, openedRevision },
    )
  }

  const renderMenuPortal = (): React.ReactNode => {
    if (!menu || !menu.anchor.isConnected) return null
    const { target, anchor } = menu
    const hostId = target.host.hostId
    const targetHostKey = `remote:${hostId}`
    const projectActionsPending = Boolean(
      savingProjectKey || opts.archivingProjectId || opts.quickCreating || opts.creating || busy,
    )
    const act = (fn: () => void): void => {
      closeMenu(false)
      fn()
    }
    const openNewGroup = (projectId: string, sessionId?: string): void =>
      act(() =>
        setEditor({
          anchor,
          hostId,
          projectId,
          openedRevision: menu.openedRevision ?? readCachedGroupRevision(hostId, projectId),
          newGroupId: crypto.randomUUID(),
          sessionId,
          name: '',
          color: 'gray',
        }),
      )

    let content: React.ReactNode
    if (target.kind === 'project') {
      content = (
        <SidebarProjectMenuItems
          project={target.project}
          busy={busy}
          actionsPending={projectActionsPending}
          archiving={opts.archivingProjectId === target.project.id}
          showCustomNewSession={Boolean(opts.onStartRemoteSession)}
          disableNewSessionCustom={Boolean(opts.quickCreating || opts.creating)}
          onNewSessionCustom={
            opts.onStartRemoteSession
              ? () =>
                  act(() =>
                    opts.onStartRemoteSession?.(hostId, target.project.id, undefined, {
                      forceForm: true,
                    }),
                  )
              : undefined
          }
          onNewGroup={() => openNewGroup(target.project.id)}
          onOpenProjectDefaults={
            opts.onOpenProjectDefaults
              ? () => act(() => opts.onOpenProjectDefaults?.(target.project.id, { targetHostKey }))
              : undefined
          }
          onRename={() =>
            act(() => setEditingProjectKey(remoteProjectCollapseKey(hostId, target.project.id)))
          }
          onArchive={() => act(() => opts.onArchiveProject(target.project.id, targetHostKey))}
        />
      )
    } else if (target.kind === 'group') {
      const { group } = target
      const ordered = sortProjectGroups(
        remoteControl?.getRemoteCatalog(hostId)?.groups,
        group.projectId,
      )
      const gPosIdx = ordered.findIndex((g) => g.id === group.id)
      const moveRemoteGroup = (direction: 'up' | 'down'): void => {
        const neighborId =
          direction === 'up'
            ? gPosIdx > 0
              ? ordered[gPosIdx - 1]?.id
              : undefined
            : gPosIdx >= 0 && gPosIdx < ordered.length - 1
              ? ordered[gPosIdx + 1]?.id
              : undefined
        closeMenu(false)
        void runRemoteGroupWrite(
          hostId,
          group.projectId,
          (expectedRevision) =>
            window.pact.moveSessionGroup({
              projectId: group.projectId,
              groupId: group.id,
              expectedRevision,
              direction,
              targetHostKey,
            }),
          {
            opKey: `move:${group.id}:${direction}:${neighborId ?? ''}`,
            openedRevision: menu.openedRevision,
            canReplayAfterConflict: (snap) => {
              const fresh = sortProjectGroups(snap.groups, group.projectId)
              const idx = fresh.findIndex((g) => g.id === group.id)
              return direction === 'up'
                ? idx > 0 && fresh[idx - 1]?.id === neighborId
                : idx >= 0 && idx < fresh.length - 1 && fresh[idx + 1]?.id === neighborId
            },
            reconcileOnUncertain: () =>
              checkRemoteRead(
                window.pact.getSessionGroup({
                  projectId: group.projectId,
                  groupId: group.id,
                  targetHostKey,
                }),
                (d) =>
                  neighborId !== undefined &&
                  d.exists &&
                  (direction === 'up' ? d.nextGroupId : d.previousGroupId) === neighborId,
              ),
          },
        )
      }
      content = (
        <SidebarGroupMenuItems
          busy={busy || Boolean(opts.quickCreating || opts.creating)}
          canMoveUp={!target.isFirst}
          canMoveDown={!target.isLast}
          onEdit={() =>
            act(() =>
              setEditor({
                anchor,
                hostId,
                projectId: group.projectId,
                openedRevision: menu.openedRevision,
                id: group.id,
                initialName: group.name,
                initialColor: group.color,
                name: group.name,
                color: group.color,
              }),
            )
          }
          onNewSessionInGroup={
            opts.onStartRemoteSession
              ? () => act(() => opts.onStartRemoteSession?.(hostId, group.projectId, group.id))
              : undefined
          }
          onMoveUp={() => moveRemoteGroup('up')}
          onMoveDown={() => moveRemoteGroup('down')}
          onDissolve={() =>
            act(() => setDissolveTarget({ hostId, group, openedRevision: menu.openedRevision }))
          }
        />
      )
    } else {
      const { session } = target
      const originalGroupId = session.groupId ?? null
      const projectGroups = sortProjectGroups(
        remoteControl?.getRemoteCatalog(hostId)?.groups,
        session.projectId,
      )
      const assignSessionGroup = (nextGroupId: string | null): void => {
        closeMenu(false)
        void runRemoteGroupWrite(
          hostId,
          session.projectId,
          (expectedRevision) =>
            window.pact.setSessionGroup({
              projectId: session.projectId,
              sessionId: session.id,
              groupId: nextGroupId,
              expectedRevision,
              targetHostKey,
            }),
          {
            opKey: `set-group:${session.id}:${nextGroupId ?? 'none'}`,
            openedRevision: menu.openedRevision,
            canReplayAfterConflict: (snap) =>
              snap.sessions.some(
                (s) =>
                  s.id === session.id &&
                  s.status !== 'archived' &&
                  (s.groupId ?? null) === originalGroupId,
              ) &&
              (nextGroupId === null || Boolean(snap.groups?.some((g) => g.id === nextGroupId))),
            reconcileOnUncertain: () =>
              checkRemoteRead(
                window.pact.getSessionMembership({
                  projectId: session.projectId,
                  sessionId: session.id,
                  targetHostKey,
                }),
                (m) => m.exists && m.groupId === nextGroupId,
              ),
          },
        )
      }
      content = (
        <SidebarSessionMenuItems
          session={session}
          busy={busy}
          picker={Boolean(menu.picker)}
          groups={projectGroups}
          deleteDisabled={opts.archivingSessionId === session.id}
          onTogglePin={() => act(() => void togglePin(hostId, session))}
          onOpenPicker={() => setMenu({ ...menu, picker: true })}
          onMoveOutOfGroup={() => assignSessionGroup(null)}
          onNewGroupWithSession={() => openNewGroup(session.projectId, session.id)}
          onSelectGroup={(groupId) => assignSessionGroup(groupId)}
          onCopySessionId={() => act(() => void copySessionId(session))}
          onDeletePermanently={
            opts.onDeleteSession
              ? () => act(() => opts.onDeleteSession?.(session.id, targetHostKey))
              : undefined
          }
        />
      )
    }

    return (
      <SidebarMenuPortal
        id={menuId}
        menuRef={menuRef}
        anchor={anchor}
        point={menu.point}
        picker={menu.picker}
        onClose={closeMenu}
      >
        {content}
      </SidebarMenuPortal>
    )
  }

  const overlays = (
    <>
      {renderMenuPortal()}
      {editor && editor.anchor.isConnected ? (
        <SidebarGroupEditorPortal
          editorRef={editorRef}
          anchor={editor.anchor}
          isEdit={Boolean(editor.id)}
          name={editor.name}
          color={editor.color}
          error={editor.error}
          busy={busy}
          onNameChange={(name) => setEditor({ ...editor, name, error: undefined })}
          onColorChange={(color) => setEditor({ ...editor, color })}
          onSubmit={() => void saveGroupEditor()}
          onCancel={closeEditor}
        />
      ) : null}
      {dissolveTarget ? (
        <SidebarDissolveGroupDialog
          groupName={dissolveTarget.group.name}
          busy={busy}
          onCancel={() => setDissolveTarget(undefined)}
          onConfirm={() => void confirmDissolve()}
        />
      ) : null}
    </>
  )

  return {
    openMenuKey: menu?.key,
    editingProjectKey,
    savingProjectKey,
    loadingPageKey,
    failedPageKey,
    busy,
    closeOverlays,
    openMenu,
    bindContextMenu:
      (key: string, target: RemoteMenuTarget) => (event: React.MouseEvent<HTMLElement>) => {
        event.preventDefault()
        openMenu(key, target, event.currentTarget, { x: event.clientX, y: event.clientY })
      },
    toggleCollapse: (hostId: string, projectId: string) =>
      onToggleCollapseKey(remoteProjectCollapseKey(hostId, projectId)),
    renameProject,
    finishEditingProject: () => setEditingProjectKey(undefined),
    toggleGroupCollapse,
    loadPageRow,
    overlays,
  }
}

export function RemoteSidebarListItem(props: {
  readonly row: RemoteSidebarNavRow
  readonly attributes: { readonly 'data-nav-index': number; readonly 'data-nav-key': string }
  readonly remoteControl: RemoteControlFlow | undefined
  readonly selectedSessionId: string | undefined
  readonly quickCreating?: QuickCreatingTarget | undefined
  readonly creating?: boolean | undefined
  readonly archivingProjectId?: string | undefined
  readonly archivingSessionId?: string | undefined
  readonly peerDrag: PeerDragHandlers
  readonly controller?: RemoteSidebarController | undefined
  readonly onSelectRemoteSession?:
    | ((hostId: string, projectId: string, sessionId: string) => void)
    | undefined
  readonly onStartRemoteSession?: StartRemoteSessionFn | undefined
  readonly onArchiveSession?:
    | ((sessionId: string, options?: { targetHostKey?: string }) => void)
    | undefined
  readonly sessionHover?: SidebarSessionHoverHandlers | undefined
}): React.JSX.Element {
  const {
    row,
    attributes,
    remoteControl,
    selectedSessionId,
    quickCreating,
    creating,
    archivingProjectId,
    archivingSessionId,
    peerDrag,
    controller,
    onSelectRemoteSession,
    onStartRemoteSession,
    onArchiveSession,
    sessionHover,
  } = props
  const { t } = useI18n()

  const renderMoreButton = (
    key: string,
    target: RemoteMenuTarget,
    ariaLabel: string,
  ): React.ReactNode =>
    controller ? (
      <button
        type="button"
        className={SIDEBAR_ACTION_CLASS}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={controller.openMenuKey === key}
        title={ariaLabel}
        onClick={(event) => controller.openMenu(key, target, event.currentTarget)}
      >
        <MoreHorizontal aria-hidden="true" className="size-4" strokeWidth={1.75} />
      </button>
    ) : null

  const renderIndentedItem = (child: React.ReactNode, hidden?: boolean): React.JSX.Element => (
    <li {...attributes} aria-hidden={hidden}>
      <div className="ml-[15px] border-l border-border-strong pl-2">{child}</div>
    </li>
  )

  if (row.kind === 'remote-host') {
    const peerKey = remotePeerKey(row.host.hostId)
    const dragProps = peerDrag.bindDrag(peerKey)
    return (
      <li {...attributes} className="pb-1">
        <RemoteHostSidebarRow
          host={row.host}
          expanded={row.expanded}
          draggableEnabled={peerDrag.enabled}
          dropIndicator={peerDrag.dropTargetKey === peerKey ? peerDrag.dropPlacement : undefined}
          onToggle={() => void remoteControl?.toggleRemoteHost(row.host.hostId)}
          onReconnect={
            remoteControl ? () => void remoteControl.reconnectHost(row.host.hostId) : undefined
          }
          onDragStart={dragProps.onDragStart}
          onDragOver={dragProps.onDragOver}
          onDrop={dragProps.onDrop}
          onDragEnd={dragProps.onDragEnd}
        />
      </li>
    )
  }
  if (row.kind === 'remote-project') {
    const target: RemoteMenuTarget = { kind: 'project', host: row.host, project: row.project }
    const rowHostKey = `remote:${row.host.hostId}`
    return renderIndentedItem(
      <RemoteProjectRow
        row={row}
        creatingSession={Boolean(
          quickCreating &&
          quickCreating.hostKey === rowHostKey &&
          quickCreating.projectId === row.project.id &&
          !quickCreating.groupId,
        )}
        actionsPending={Boolean(
          controller?.savingProjectKey ||
          archivingProjectId ||
          quickCreating ||
          creating ||
          controller?.busy,
        )}
        controller={controller}
        onStartRemoteSession={onStartRemoteSession}
        menuButton={renderMoreButton(
          row.key,
          target,
          t('nav.project_actions_aria', { name: row.project.name }),
        )}
      />,
    )
  }
  if (row.kind === 'remote-pin-divider') {
    return renderIndentedItem(
      <div className="ml-3 px-2 py-1">
        <div className="h-px bg-border" />
      </div>,
      true,
    )
  }
  if (row.kind === 'remote-group') {
    const { group, collapsed } = row
    const rowHostKey = `remote:${row.host.hostId}`
    const creatingInGroup = Boolean(
      quickCreating &&
      quickCreating.hostKey === rowHostKey &&
      quickCreating.projectId === group.projectId &&
      quickCreating.groupId === group.id,
    )
    const isRemoteHostActive =
      Boolean(remoteControl?.isRemoteActive) &&
      remoteControl?.activeHost?.hostId === row.host.hostId
    const current =
      collapsed &&
      isRemoteHostActive &&
      Boolean(
        remoteControl?.remoteCatalog?.sessions.some(
          (s) => s.id === selectedSessionId && s.groupId === group.id,
        ),
      )
    const target: RemoteMenuTarget = {
      kind: 'group',
      host: row.host,
      project: row.project,
      group,
      isFirst: row.isFirst,
      isLast: row.isLast,
    }
    return renderIndentedItem(
      <div
        className="pact-nav-group-heading group/group relative ml-3 h-11 pt-2"
        data-menu-open={controller?.openMenuKey === row.key || undefined}
        data-creating={creatingInGroup || undefined}
        aria-busy={creatingInGroup || undefined}
        data-group-color={group.color}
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
          onContextMenu={controller?.bindContextMenu(row.key, target)}
          onClick={() => void controller?.toggleGroupCollapse(row.host.hostId, group)}
          className="flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-1.5 rounded-xl px-2 pr-8 text-left text-caption font-medium transition-colors duration-150"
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
                <span className="text-caption opacity-80">{t('nav.group.current_badge')}</span>
              ) : null}
              <LoaderCircle
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-spin text-focus"
                strokeWidth={2}
              />
            </span>
          ) : current ? (
            <span className="ml-auto shrink-0 text-caption opacity-80">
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
          {renderMoreButton(row.key, target, t('nav.group_actions_aria', { name: group.name }))}
        </div>
      </div>,
    )
  }
  if (row.kind === 'remote-session') {
    const target: RemoteMenuTarget = {
      kind: 'session',
      host: row.host,
      project: row.project,
      session: row.session,
    }
    const sessionTitle = resolveDisplayTitle(row.session.title, row.session.titlePlaceholderKind, t)
    return renderIndentedItem(
      <RemoteSessionRow
        row={row}
        selected={
          Boolean(remoteControl?.isRemoteActive) &&
          remoteControl?.activeHost?.hostId === row.host.hostId &&
          selectedSessionId === row.session.id
        }
        archiving={archivingSessionId === row.session.id}
        controller={controller}
        onSelectRemoteSession={onSelectRemoteSession}
        onArchiveSession={onArchiveSession}
        sessionHover={sessionHover}
        menuButton={renderMoreButton(
          row.key,
          target,
          t('nav.session_actions_aria', { title: sessionTitle }),
        )}
      />,
    )
  }
  if (row.kind === 'remote-page') {
    const reading = controller?.loadingPageKey === row.key
    const failed = controller?.failedPageKey === row.key
    const label =
      row.target.pageKind === 'groups'
        ? t('nav.load_more_groups')
        : row.target.scope.kind === 'pinned'
          ? t('nav.load_more_pinned_sessions')
          : row.group
            ? t('nav.load_more_sessions_in', { name: row.group.name })
            : row.target.cursor
              ? t('nav.load_more_sessions')
              : t('nav.load_sessions')
    const shortLabel =
      row.target.pageKind === 'sessions' && row.group ? t('nav.load_more_sessions') : label
    return renderIndentedItem(
      <div
        className={`relative ml-3 ${row.group ? 'pact-nav-group-body h-8 pl-2' : 'h-[34px]'}`}
        data-group-color={row.group?.color}
        data-group-head={row.bodyHead || undefined}
        data-group-tail={row.bodyTail || undefined}
      >
        <button
          type="button"
          data-nav-primary
          aria-busy={reading}
          aria-label={failed ? t('nav.retry_action_aria', { label }) : label}
          onClick={() => void controller?.loadPageRow(row)}
          className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-control px-2 text-left text-caption text-secondary hover:bg-surface-muted"
        >
          {reading ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3.5" />
          )}
          <span className="min-w-0 truncate">
            {reading ? t('nav.loading') : failed ? t('nav.could_not_load_retry') : shortLabel}
          </span>
        </button>
      </div>,
    )
  }
  const hostCatalogState = remoteControl?.catalogStateByHostId[row.host.hostId]
  const statusLoading = Boolean(hostCatalogState?.loading)
  const statusError = hostCatalogState?.error
  const hostDisconnected =
    row.host.connectionState === 'offline' ||
    row.host.connectionState === 'disconnected' ||
    Boolean(hostCatalogState?.errorIsConnection)
  return (
    <li {...attributes}>
      <div className="ml-[15px] flex h-8 items-center justify-between gap-2 border-l border-border-strong pl-3 pr-2 text-caption text-tertiary">
        {statusLoading ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <LoaderCircle aria-hidden="true" className="size-3 shrink-0 animate-spin" />
            <span className="truncate">
              {t('remote_control.sidebar.loading', { name: row.host.name })}
            </span>
          </span>
        ) : statusError ? (
          <>
            <span className="min-w-0 truncate text-secondary">
              {hostDisconnected
                ? t('remote_control.sidebar.offline', { name: row.host.name })
                : t('remote_control.sidebar.load_failed', { name: row.host.name })}
            </span>
            <button
              type="button"
              onClick={() => void remoteControl?.refreshRemoteHostCatalog(row.host.hostId)}
              className="shrink-0 cursor-pointer font-medium text-focus hover:underline"
            >
              {t('remote_control.sidebar.retry')}
            </button>
          </>
        ) : (
          <span className="truncate">{t('remote_control.sidebar.empty')}</span>
        )}
      </div>
    </li>
  )
}
