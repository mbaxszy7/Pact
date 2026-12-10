import {
  ChevronDown,
  FolderOpen,
  Globe,
  LoaderCircle,
  MessageSquare,
  Plus,
  RefreshCw,
} from 'lucide-react'
import { useState } from 'react'

import type { CollaborationSession, Project, RemoteAddedHost } from '@pact/contracts'

import type { RemoteControlFlow } from '../../app/useRemoteControl'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'

export type TopLevelSidebarPeer =
  | { readonly kind: 'local'; readonly peerKey: string; readonly project: Project }
  | { readonly kind: 'remote'; readonly peerKey: string; readonly host: RemoteAddedHost }

export function localPeerKey(projectId: string): string {
  return `local:${projectId}`
}

export function remotePeerKey(hostId: string): string {
  return `remote:${hostId}`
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

interface RemoteAddHeaderButtonProps {
  readonly relayConfigured: boolean
  readonly onClick: () => void
  readonly className: string
}

/** Strictly hidden when no relay server is configured (zero visual noise for local-only users). */
export function RemoteAddHeaderButton({
  relayConfigured,
  onClick,
  className,
}: RemoteAddHeaderButtonProps): React.JSX.Element | null {
  const { t } = useI18n()
  if (!relayConfigured) return null
  return (
    <button
      type="button"
      className={className}
      aria-label={t('remote_control.devices.add_button')}
      title={t('remote_control.devices.add_button')}
      data-testid="sidebar-add-remote-device"
      onClick={onClick}
    >
      <Globe aria-hidden="true" className="size-3.5 text-focus" strokeWidth={1.85} />
    </button>
  )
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
    host.connectionState === 'reconnecting' || host.connectionState === 'connecting'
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
          {label}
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

interface RemoteProjectSidebarRowProps {
  readonly project: Project
  readonly onStartSession?: (() => void) | undefined
}

export function RemoteProjectSidebarRow({
  project,
  onStartSession,
}: RemoteProjectSidebarRowProps): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="ml-[15px] border-l border-border-strong pl-2">
      <div className="group/rproj flex h-7.5 items-center justify-between gap-1.5 rounded-lg px-1.5 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary">
        <div className="flex min-w-0 items-center gap-1.5">
          <FolderOpen
            aria-hidden="true"
            className="size-3.5 shrink-0 text-tertiary"
            strokeWidth={1.75}
          />
          <span className="min-w-0 truncate" title={project.name}>
            {project.name}
          </span>
        </div>
        {onStartSession ? (
          <button
            type="button"
            onClick={onStartSession}
            aria-label={t('nav.project.new_session_aria', { name: project.name })}
            title={t('nav.project.new_session_title')}
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-tertiary opacity-0 transition-opacity hover:bg-row-hover hover:text-primary group-hover/rproj:opacity-100 focus-visible:opacity-100"
          >
            <Plus aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
          </button>
        ) : null}
      </div>
    </div>
  )
}

interface RemoteSessionSidebarRowProps {
  readonly session: CollaborationSession
  readonly selected: boolean
  readonly onSelect: () => void
}

export function RemoteSessionSidebarRow({
  session,
  selected,
  onSelect,
}: RemoteSessionSidebarRowProps): React.JSX.Element {
  const { t } = useI18n()
  const title = resolveDisplayTitle(session.title, session.titlePlaceholderKind, t)
  const needsAttention = session.activity.state === 'waiting_for_user'
  const working = session.activity.state === 'agent_working'

  return (
    <div className="ml-[15px] border-l border-border-strong pl-2">
      <div className="ml-3">
        <button
          type="button"
          data-nav-primary
          onClick={onSelect}
          aria-current={selected ? 'page' : undefined}
          className={`flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2 text-left text-caption transition-colors ${
            selected
              ? 'bg-navigation-selected font-medium text-primary'
              : 'text-secondary hover:bg-row-hover hover:text-primary'
          }`}
        >
          <MessageSquare
            aria-hidden="true"
            className={`size-3.5 shrink-0 ${selected ? 'text-focus' : 'text-tertiary'}`}
            strokeWidth={1.75}
          />
          <span className="min-w-0 flex-1 truncate" title={title}>
            {title}
          </span>
          {working ? (
            <LoaderCircle
              aria-hidden="true"
              className="size-3 shrink-0 animate-spin text-focus"
              strokeWidth={2}
            />
          ) : needsAttention ? (
            <span className="size-1.5 shrink-0 rounded-full bg-status-warning" aria-hidden="true" />
          ) : null}
        </button>
      </div>
    </div>
  )
}

interface RemoteHostStatusRowProps {
  readonly hostName: string
  readonly loading: boolean
  readonly error?: string | undefined
  readonly onRetry: () => void
}

export type RemoteSidebarNavRow =
  | {
      readonly key: string
      readonly kind: 'remote-host'
      readonly host: RemoteAddedHost
      readonly expanded: boolean
    }
  | {
      readonly key: string
      readonly kind: 'remote-project'
      readonly host: RemoteAddedHost
      readonly project: Project
    }
  | {
      readonly key: string
      readonly kind: 'remote-session'
      readonly host: RemoteAddedHost
      readonly project: Project
      readonly session: CollaborationSession
    }
  | { readonly key: string; readonly kind: 'remote-status'; readonly host: RemoteAddedHost }

export function appendRemoteHostRows(
  out: RemoteSidebarNavRow[],
  host: RemoteAddedHost,
  expandedRemoteHostId: string | undefined,
  remoteCatalog: RemoteControlFlow['remoteCatalog'],
): void {
  const expanded = expandedRemoteHostId === host.hostId
  out.push({ key: `remote-host:${host.hostId}`, kind: 'remote-host', host, expanded })
  if (!expanded) return
  const catalog = remoteCatalog?.hostId === host.hostId ? remoteCatalog : undefined
  if (!catalog || catalog.projects.length === 0) {
    out.push({ key: `remote-status:${host.hostId}`, kind: 'remote-status', host })
    return
  }
  for (const rProject of catalog.projects) {
    out.push({
      key: `remote-project:${host.hostId}:${rProject.id}`,
      kind: 'remote-project',
      host,
      project: rProject,
    })
    for (const rSession of catalog.sessions) {
      if (
        rSession.projectId !== rProject.id ||
        rSession.status === 'archived' ||
        rSession.sidebarHidden
      ) {
        continue
      }
      out.push({
        key: `remote-session:${host.hostId}:${rSession.id}`,
        kind: 'remote-session',
        host,
        project: rProject,
        session: rSession,
      })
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

interface RemoteSidebarListItemProps {
  readonly row: RemoteSidebarNavRow
  readonly attributes: { readonly 'data-nav-index': number; readonly 'data-nav-key': string }
  readonly remoteControl: RemoteControlFlow | undefined
  readonly selectedSessionId: string | undefined
  readonly peerDrag: PeerDragHandlers
  readonly onSelectRemoteSession?:
    | ((hostId: string, projectId: string, sessionId: string) => void)
    | undefined
  readonly onStartRemoteSession?: ((hostId: string, projectId: string) => void) | undefined
}

export function RemoteSidebarListItem({
  row,
  attributes,
  remoteControl,
  selectedSessionId,
  peerDrag,
  onSelectRemoteSession,
  onStartRemoteSession,
}: RemoteSidebarListItemProps): React.JSX.Element {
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
    return (
      <li {...attributes}>
        <RemoteProjectSidebarRow
          project={row.project}
          onStartSession={
            onStartRemoteSession
              ? () => onStartRemoteSession(row.host.hostId, row.project.id)
              : undefined
          }
        />
      </li>
    )
  }
  if (row.kind === 'remote-session') {
    return (
      <li {...attributes}>
        <RemoteSessionSidebarRow
          session={row.session}
          selected={
            Boolean(remoteControl?.isRemoteActive) &&
            remoteControl?.activeHost?.hostId === row.host.hostId &&
            selectedSessionId === row.session.id
          }
          onSelect={() => onSelectRemoteSession?.(row.host.hostId, row.project.id, row.session.id)}
        />
      </li>
    )
  }
  return (
    <li {...attributes}>
      <RemoteHostStatusRow
        hostName={row.host.name}
        loading={Boolean(remoteControl?.remoteCatalogLoading)}
        error={remoteControl?.remoteCatalogError}
        onRetry={() => void remoteControl?.refreshRemoteHostCatalog(row.host.hostId)}
      />
    </li>
  )
}

export function RemoteHostStatusRow({
  hostName,
  loading,
  error,
  onRetry,
}: RemoteHostStatusRowProps): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="ml-[15px] flex h-8 items-center justify-between gap-2 border-l border-border-strong pl-3 pr-2 text-[12px] text-tertiary">
      {loading ? (
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          <LoaderCircle aria-hidden="true" className="size-3 shrink-0 animate-spin" />
          <span className="truncate">
            {t('remote_control.sidebar.loading', { name: hostName })}
          </span>
        </span>
      ) : error ? (
        <>
          <span className="min-w-0 truncate text-secondary">
            {t('remote_control.sidebar.offline', { name: hostName })}
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="shrink-0 cursor-pointer font-medium text-focus hover:underline"
          >
            {t('remote_control.sidebar.retry')}
          </button>
        </>
      ) : (
        <span className="truncate">{t('remote_control.sidebar.empty')}</span>
      )}
    </div>
  )
}
