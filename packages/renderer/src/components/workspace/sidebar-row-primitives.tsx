import {
  Archive,
  Check,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Copy,
  FolderClosed,
  FolderPlus,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Reply,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type {
  CollaborationSession,
  Project,
  ProjectNameChange,
  RpcResult,
  SessionActivity,
  SessionGroup,
  SessionGroupColor,
} from '@pact/contracts'

import {
  MAX_AGENT_RUN_ATTEMPTS,
  PROJECT_NAME_LIMIT,
  projectNameChangeSchema,
  SESSION_GROUP_COLORS,
  SESSION_GROUP_NAME_LIMIT,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export const SIDEBAR_ACTION_CLASS =
  'grid size-7 shrink-0 place-items-center rounded-lg text-tertiary transition-colors duration-150 hover:bg-row-hover hover:text-primary disabled:opacity-55'

function isCoarsePointerQuery(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return (
    window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(hover: none)').matches
  )
}

export function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState<boolean>(isCoarsePointerQuery)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const queries = [window.matchMedia('(pointer: coarse)'), window.matchMedia('(hover: none)')]
    const update = (): void => setCoarse(isCoarsePointerQuery())
    queries.forEach((query) => query.addEventListener('change', update))
    return () => queries.forEach((query) => query.removeEventListener('change', update))
  }, [])
  return coarse
}

function isCompactMobileViewportQuery(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    !window.matchMedia('(min-width: 700px)').matches &&
    window.matchMedia('(max-width: 699px)').matches
  )
}

export function useIsCompactMobile(): boolean {
  const [compact, setCompact] = useState<boolean>(isCompactMobileViewportQuery)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const queries = [
      window.matchMedia('(min-width: 700px)'),
      window.matchMedia('(max-width: 699px)'),
    ]
    const update = (): void => setCompact(isCompactMobileViewportQuery())
    queries.forEach((query) => query.addEventListener('change', update))
    return () => queries.forEach((query) => query.removeEventListener('change', update))
  }, [])
  return compact
}
export const SIDEBAR_MENU_ITEM_CLASS =
  'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-primary transition-colors duration-150 hover:bg-surface-muted focus:bg-surface-muted disabled:opacity-50'
export const SIDEBAR_MENU_ITEM_DANGER_CLASS =
  'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-danger transition-colors duration-150 hover:bg-danger-muted focus:bg-danger-muted disabled:opacity-50'

export function anchoredOverlayStyle(
  anchor: HTMLElement,
  preferredWidth: number,
  preferredHeight: number,
  point?: { x: number; y: number },
): React.CSSProperties {
  const width = Math.min(preferredWidth, window.innerWidth - 16)
  const rect = point ? undefined : anchor.getBoundingClientRect()
  const top = point ? point.y : rect!.top
  const bottom = point ? point.y : rect!.bottom
  const leftEdge = point ? point.x : rect!.right - width
  const below = window.innerHeight - bottom - 12
  const above = top - 12
  const openAbove = below < preferredHeight && above > below
  return {
    width,
    maxHeight: Math.max(0, openAbove ? above : below),
    left: Math.max(8, Math.min(leftEdge, window.innerWidth - width - 8)),
    ...(openAbove ? { bottom: window.innerHeight - top + 4 } : { top: bottom + 4 }),
  }
}

export function ProjectInlineRenameForm(props: {
  readonly project: Project
  readonly saving: boolean
  readonly actionsPending: boolean
  readonly onRename: (name: string) => Promise<RpcResult<ProjectNameChange>>
  readonly onCancel: () => void
}): React.JSX.Element {
  const { project, saving, actionsPending, onRename, onCancel } = props
  const { t } = useI18n()
  const [draft, setDraft] = useState(project.name)
  const [error, setError] = useState<string>()
  const inputRef = useRef<HTMLInputElement>(null)
  const savePending = useRef(false)
  const errorId = useId()

  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
    inputRef.current?.select()
  }, [])

  const handleEditorKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement | HTMLButtonElement>,
  ): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!saving && !savePending.current) onCancel()
    }
    if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
  }

  const save = async (): Promise<void> => {
    if (actionsPending || savePending.current) return
    const parsed = projectNameChangeSchema.safeParse({ projectId: project.id, name: draft })
    if (!parsed.success) {
      setError(
        draft.trim()
          ? t('nav.project.name_too_long', { limit: PROJECT_NAME_LIMIT })
          : t('nav.project.name_empty'),
      )
      inputRef.current?.focus()
      return
    }
    if (parsed.data.name === project.name) {
      onCancel()
      return
    }
    savePending.current = true
    setError(undefined)
    try {
      const res = await onRename(parsed.data.name).catch((): RpcResult<ProjectNameChange> => ({
        ok: false,
        error: { code: 'UNCERTAIN', message: t('nav.project.name_save_failed') },
      }))
      if (res.ok) {
        onCancel()
        return
      }
      setError(res.error.message)
      inputRef.current?.focus()
    } finally {
      savePending.current = false
    }
  }

  return (
    <form
      className="relative flex h-8 min-w-0 flex-1 items-center gap-0.5 rounded-control border border-focus bg-surface-raised p-px focus-within:outline-2 focus-within:outline-focus focus-within:outline-offset-1"
      aria-label={t('nav.project.rename_aria', { name: project.name })}
      aria-busy={saving}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <input
        ref={inputRef}
        className="h-full min-w-0 flex-1 rounded-control bg-transparent px-1.5 text-ui text-primary caret-focus focus-visible:outline-none"
        aria-label={t('nav.project.name_aria')}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        autoComplete="off"
        spellCheck={false}
        maxLength={PROJECT_NAME_LIMIT}
        readOnly={saving}
        value={draft}
        onKeyDown={handleEditorKeyDown}
        onChange={(event) => {
          setDraft(event.target.value)
          setError(undefined)
        }}
      />
      <button
        className="grid size-7 shrink-0 place-items-center rounded-control bg-focus/10 text-focus transition-colors duration-150 hover:bg-focus/20 disabled:cursor-wait disabled:opacity-55"
        type="submit"
        aria-label={t('nav.project.save_name_aria')}
        title={t('nav.project.save_name_title')}
        disabled={actionsPending}
        onKeyDown={handleEditorKeyDown}
      >
        {saving ? (
          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" strokeWidth={1.75} />
        ) : (
          <Check aria-hidden="true" className="size-4" strokeWidth={1.75} />
        )}
      </button>
      <button
        className="grid size-7 shrink-0 place-items-center rounded-control text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary disabled:cursor-wait disabled:opacity-55"
        type="button"
        aria-label={t('nav.project.cancel_rename_aria')}
        title={t('nav.project.cancel_rename_title')}
        disabled={saving}
        onKeyDown={handleEditorKeyDown}
        onClick={onCancel}
      >
        <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
      </button>
      {error ? (
        <p
          id={errorId}
          role="alert"
          className="absolute left-0 right-0 top-full z-20 mt-1 flex items-start gap-1.5 rounded-control border border-border bg-surface-raised px-2 py-1.5 text-caption text-danger"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{error}</span>
        </p>
      ) : null}
    </form>
  )
}

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
}
const ACTIVITY_ICONS = {
  agent_working: LoaderCircle,
  recovering: RefreshCw,
  waiting_for_user: Reply,
  error: CircleAlert,
  interrupted: CirclePause,
  paused: CirclePause,
  completed: CircleCheck,
} as const
const ACTIVITY_SPIN: Partial<Record<SessionActivity['state'], string>> = {
  agent_working: ' animate-spin',
  recovering: ' session-activity-spin',
}
const ACTIVITY_TONES = {
  agent_working: 'text-status-ready-foreground',
  completed: 'text-status-ready-foreground',
  waiting_for_user: 'text-status-info-foreground',
  error: 'text-status-danger-foreground',
  recovering: 'text-status-warning-foreground',
  interrupted: 'text-status-warning-foreground',
  paused: 'text-status-warning-foreground',
} as const

export function SessionActivityIndicator(props: {
  readonly activity: SessionActivity
  readonly hasUnread: boolean
  readonly selected: boolean
}): React.JSX.Element | null {
  const { activity, hasUnread, selected } = props
  const { t } = useI18n()
  const layoutClass =
    'pointer-events-none absolute right-2 top-1/2 grid size-6 shrink-0 -translate-y-1/2 place-items-center transition-opacity duration-150 group-hover/session:opacity-0 group-focus-within/session:opacity-0 group-data-[menu-open=true]/session:opacity-0 [@media(hover:none)]:right-[3.75rem] [@media(hover:none)]:opacity-100 [@media(hover:none)]:group-hover/session:opacity-100 [@media(hover:none)]:group-focus-within/session:opacity-100 [@media(pointer:coarse)]:right-[3.75rem] [@media(pointer:coarse)]:opacity-100 [@media(pointer:coarse)]:group-hover/session:opacity-100 [@media(pointer:coarse)]:group-focus-within/session:opacity-100'
  const state = activity.state
  if (state === 'idle') {
    if (selected || !hasUnread) return null
    const newReply = t('nav.activity.new_reply')
    return (
      <output className={layoutClass} aria-label={newReply} title={newReply}>
        <span aria-hidden="true" className="size-1.5 rounded-pill bg-focus" />
      </output>
    )
  }
  const agent =
    (activity.agentId ? AGENT_NAMES[activity.agentId] : undefined) ??
    t('nav.activity.agent_generic')
  const labelByState: Record<Exclude<SessionActivity['state'], 'idle'>, string> = {
    agent_working: t('nav.activity.working', { agent }),
    recovering: activity.attemptCount
      ? t('nav.activity.recovering_attempt', {
          agent,
          attempt: activity.attemptCount,
          max: MAX_AGENT_RUN_ATTEMPTS,
        })
      : t('nav.activity.recovering', { agent }),
    waiting_for_user: t('nav.activity.waiting_for_user'),
    error: t('nav.activity.error', { agent }),
    interrupted: t('nav.activity.interrupted', { agent }),
    paused: t('nav.activity.paused'),
    completed: t('nav.activity.completed'),
  }
  const label = labelByState[state]
  const Icon = ACTIVITY_ICONS[state]
  return (
    <output className={`${layoutClass} ${ACTIVITY_TONES[state]}`} aria-label={label} title={label}>
      <Icon
        aria-hidden="true"
        className={`size-3.5${ACTIVITY_SPIN[state] ?? ''}`}
        strokeWidth={1.8}
      />
    </output>
  )
}

function MenuItem(props: {
  readonly Icon?: typeof Plus | undefined
  readonly icon?: React.ReactNode
  readonly label: React.ReactNode
  readonly badge?: React.ReactNode
  readonly hidden?: boolean | undefined
  readonly danger?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly title?: string | undefined
  readonly onClick?: ((event: React.MouseEvent<HTMLButtonElement>) => void) | undefined
}): React.JSX.Element | null {
  if (props.hidden || !props.onClick) return null
  const RenderedIcon = props.Icon
  return (
    <button
      type="button"
      role="menuitem"
      className={props.danger ? SIDEBAR_MENU_ITEM_DANGER_CLASS : SIDEBAR_MENU_ITEM_CLASS}
      disabled={Boolean(props.disabled)}
      title={props.title}
      onClick={props.onClick}
    >
      {RenderedIcon ? (
        <RenderedIcon
          aria-hidden="true"
          className={`size-3.5 shrink-0 ${props.danger ? '' : 'text-tertiary'}`}
          strokeWidth={1.75}
        />
      ) : (
        props.icon
      )}
      <span className="min-w-0 flex-1 truncate">{props.label}</span>
      {props.badge}
    </button>
  )
}

export function SidebarProjectMenuItems(props: {
  readonly project: Project
  readonly busy: boolean
  readonly actionsPending: boolean
  readonly archiving: boolean
  readonly showCustomNewSession: boolean
  readonly disableNewSessionCustom?: boolean | undefined
  readonly onNewSessionCustom?: (() => void) | undefined
  readonly onNewGroup: () => void
  readonly onOpenProjectDefaults?: (() => void) | undefined
  readonly onRename: () => void
  readonly onArchive: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      <MenuItem
        hidden={!props.showCustomNewSession}
        Icon={Plus}
        label={t('nav.menu.new_session_custom')}
        disabled={props.busy || Boolean(props.disableNewSessionCustom)}
        onClick={props.onNewSessionCustom}
      />
      <MenuItem
        Icon={FolderPlus}
        label={t('nav.menu.new_session_group')}
        disabled={props.busy}
        onClick={props.onNewGroup}
      />
      <MenuItem
        Icon={SlidersHorizontal}
        label={t('nav.menu.project_defaults')}
        badge={
          props.project.hasCustomSessionDefaults ? (
            <span className="shrink-0 rounded-full bg-status-info-muted px-1.5 py-0.5 text-caption font-medium text-status-info-foreground">
              {t('nav.menu.project_defaults_customized')}
            </span>
          ) : null
        }
        disabled={props.busy}
        onClick={props.onOpenProjectDefaults}
      />
      <MenuItem
        Icon={Pencil}
        label={t('nav.project.edit_title')}
        disabled={props.actionsPending}
        onClick={props.onRename}
      />
      <hr className="my-1 border-0 border-t border-border" />
      <MenuItem
        danger
        Icon={props.archiving ? undefined : Archive}
        icon={
          props.archiving ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
          ) : undefined
        }
        label={props.archiving ? t('nav.project.archiving_title') : t('nav.project.archive_title')}
        disabled={props.actionsPending}
        onClick={props.onArchive}
      />
    </>
  )
}

export function SidebarGroupMenuItems(props: {
  readonly busy: boolean
  readonly canMoveUp: boolean
  readonly canMoveDown: boolean
  readonly onEdit: () => void
  readonly onNewSessionInGroup?: (() => void) | undefined
  readonly onMoveUp: () => void
  readonly onMoveDown: () => void
  readonly onDissolve: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      <MenuItem
        label={t('nav.menu.rename_or_color')}
        disabled={props.busy}
        onClick={props.onEdit}
      />
      <MenuItem
        label={t('nav.menu.new_session_in_group')}
        disabled={props.busy}
        onClick={props.onNewSessionInGroup}
      />
      <MenuItem
        label={t('nav.menu.move_up')}
        disabled={props.busy || !props.canMoveUp}
        onClick={props.onMoveUp}
      />
      <MenuItem
        label={t('nav.menu.move_down')}
        disabled={props.busy || !props.canMoveDown}
        onClick={props.onMoveDown}
      />
      <MenuItem
        label={t('nav.menu.dissolve_group')}
        disabled={props.busy}
        onClick={props.onDissolve}
      />
    </>
  )
}

export function SidebarSessionMenuItems(props: {
  readonly session: CollaborationSession
  readonly busy: boolean
  readonly picker: boolean
  readonly groups: readonly SessionGroup[]
  readonly pickerPending?: boolean | undefined
  readonly pickerError?: boolean | undefined
  readonly hasPreviousGroups?: boolean | undefined
  readonly hasNextGroups?: boolean | undefined
  readonly deleteDisabled?: boolean | undefined
  readonly onTogglePin: () => void
  readonly onOpenPicker: () => void
  readonly onMoveOutOfGroup: () => void
  readonly onNewGroupWithSession: () => void
  readonly onSelectGroup: (groupId: string, fromKeyboard: boolean) => void
  readonly onLoadPreviousGroups?: (() => void) | undefined
  readonly onLoadNextGroups?: (() => void) | undefined
  readonly onRetryGroups?: (() => void) | undefined
  readonly onCopySessionId: () => void
  readonly onDeletePermanently?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const { session, busy, groups } = props
  if (props.picker) {
    return (
      <>
        <MenuItem
          label={
            session.groupId ? t('nav.menu.move_out_of_group') : t('nav.menu.new_group_with_session')
          }
          disabled={busy}
          onClick={session.groupId ? props.onMoveOutOfGroup : props.onNewGroupWithSession}
        />
        {props.pickerPending ? (
          <p className="px-2 py-1 text-caption text-secondary">{t('nav.loading_groups')}</p>
        ) : null}
        <MenuItem
          hidden={!props.pickerError}
          label={t('nav.could_not_load_groups_retry')}
          onClick={props.onRetryGroups}
        />
        <MenuItem
          hidden={!props.hasPreviousGroups}
          label={t('nav.load_earlier_groups')}
          disabled={Boolean(props.pickerPending)}
          onClick={props.onLoadPreviousGroups}
        />
        {groups.map((group) => (
          <MenuItem
            key={group.id}
            icon={
              <span
                className="pact-nav-group-dot size-2 shrink-0 rounded-pill"
                data-group-color={group.color}
              />
            }
            label={group.name}
            title={group.name}
            disabled={busy || group.id === session.groupId}
            onClick={(event) => props.onSelectGroup(group.id, event.detail === 0)}
          />
        ))}
        <MenuItem
          hidden={!props.hasNextGroups}
          label={t('nav.load_more_groups')}
          disabled={Boolean(props.pickerPending)}
          onClick={props.onLoadNextGroups}
        />
      </>
    )
  }

  return (
    <>
      <MenuItem
        Icon={session.pinnedAt ? PinOff : Pin}
        label={session.pinnedAt ? t('nav.menu.unpin_session') : t('nav.menu.pin_session')}
        disabled={busy}
        onClick={props.onTogglePin}
      />
      <MenuItem
        Icon={FolderClosed}
        label={t('nav.menu.move_to_group')}
        disabled={busy}
        onClick={props.onOpenPicker}
      />
      <MenuItem
        Icon={Copy}
        label={t('nav.menu.copy_session_id')}
        disabled={busy}
        onClick={props.onCopySessionId}
      />
      {props.onDeletePermanently ? <hr className="my-1 border-0 border-t border-border" /> : null}
      <MenuItem
        danger
        Icon={Trash2}
        label={t('nav.menu.delete_permanently')}
        disabled={busy || Boolean(props.deleteDisabled)}
        onClick={props.onDeletePermanently}
      />
    </>
  )
}

export function SidebarMenuPortal({
  id,
  menuRef,
  anchor,
  point,
  picker,
  onClose,
  children,
}: {
  readonly id: string
  readonly menuRef: React.RefObject<HTMLDivElement | null>
  readonly anchor: HTMLElement
  readonly point?: { x: number; y: number } | undefined
  readonly picker?: boolean | undefined
  readonly onClose: (restoreFocus: boolean) => void
  readonly children: React.ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  return createPortal(
    <ScrollArea
      inset="compact"
      hostRef={menuRef}
      id={id}
      role="menu"
      tabIndex={-1}
      aria-label={t('nav.actions_aria')}
      className="fixed z-50 max-h-60 rounded-panel border border-border bg-menu-surface p-1 shadow-popover"
      viewportClassName={picker ? 'space-y-1' : undefined}
      hostProps={{ style: anchoredOverlayStyle(anchor, 242, 240, point) }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') event.preventDefault()
          onClose(true)
          return
        }
        const buttons = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'),
        ]
        if (!buttons.length) return
        const idx = buttons.findIndex((button) => button === document.activeElement)
        const keys: Record<string, number> = {
          ArrowDown: (idx + 1) % buttons.length,
          ArrowUp: (idx - 1 + buttons.length) % buttons.length,
          Home: 0,
          End: buttons.length - 1,
        }
        const next = keys[event.key]
        if (next !== undefined) {
          event.preventDefault()
          buttons[next]?.focus()
        }
      }}
    >
      {children}
    </ScrollArea>,
    document.body,
  )
}

export function SidebarGroupEditorPortal({
  editorRef,
  inputRef,
  anchor,
  isEdit,
  name,
  color,
  error,
  busy,
  onNameChange,
  onColorChange,
  onSubmit,
  onCancel,
}: {
  readonly editorRef: React.RefObject<HTMLFormElement | null>
  readonly inputRef?: React.RefObject<HTMLInputElement | null> | undefined
  readonly anchor: HTMLElement
  readonly isEdit: boolean
  readonly name: string
  readonly color: SessionGroupColor
  readonly error?: string | undefined
  readonly busy: boolean
  readonly onNameChange: (name: string) => void
  readonly onColorChange: (color: SessionGroupColor) => void
  readonly onSubmit: () => void
  readonly onCancel: (restoreFocus: boolean) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const fallbackInputRef = useRef<HTMLInputElement>(null)
  const resolvedInputRef = inputRef ?? fallbackInputRef

  useLayoutEffect(() => {
    if (anchor.isConnected) {
      resolvedInputRef.current?.focus({ preventScroll: true })
    }
  }, [anchor, resolvedInputRef])

  return createPortal(
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes the editor from any form control.
    <form
      ref={editorRef}
      className="fixed z-50 flex flex-col overflow-hidden rounded-panel border border-border bg-menu-surface shadow-popover"
      style={anchoredOverlayStyle(anchor, 262, 168)}
      aria-label={isEdit ? t('nav.group_editor.edit_aria') : t('nav.group_editor.new_aria')}
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          event.preventDefault()
          event.stopPropagation()
          onCancel(true)
        }
      }}
    >
      <ScrollArea inset="compact" className="min-h-0 flex-1 px-3 pt-3">
        <input
          ref={resolvedInputRef}
          className="h-9 w-full min-w-0 rounded-control border border-border bg-surface px-2.5 text-body text-primary caret-focus placeholder:text-secondary focus-visible:border-focus focus-visible:outline-offset-0"
          aria-label={t('nav.group_editor.name_aria')}
          aria-invalid={Boolean(error)}
          maxLength={SESSION_GROUP_NAME_LIMIT}
          placeholder={t('nav.group_editor.name_placeholder')}
          value={name}
          disabled={busy}
          onChange={(event) => onNameChange(event.target.value)}
        />
        {error ? (
          <p className="mt-1 text-caption text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <fieldset
          className="my-2 grid min-w-0 grid-cols-9"
          aria-label={t('nav.group_editor.color_aria')}
        >
          {SESSION_GROUP_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              className="pact-group-color-choice hover:bg-surface-muted disabled:opacity-55"
              data-group-color={swatch}
              aria-label={t(`nav.color.${swatch}`)}
              title={t(`nav.color.${swatch}`)}
              aria-pressed={color === swatch}
              disabled={busy}
              onClick={() => onColorChange(swatch)}
            >
              <span aria-hidden="true" />
            </button>
          ))}
        </fieldset>
        <div className="-mx-3 flex items-center justify-end gap-2 border-t border-border px-3 py-2">
          <button
            type="button"
            className="rounded-control px-2.5 py-1.5 text-caption text-secondary hover:bg-surface-muted"
            disabled={busy}
            onClick={() => onCancel(true)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-control bg-surface-inverse px-2.5 py-1.5 text-caption font-medium text-inverse disabled:opacity-55"
            disabled={busy}
          >
            {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {isEdit ? t('nav.group_editor.save_changes') : t('nav.group_editor.create_group')}
          </button>
        </div>
      </ScrollArea>
    </form>,
    document.body,
  )
}

export function SidebarDissolveGroupDialog(props: {
  readonly groupName: string
  readonly busy?: boolean | undefined
  readonly onCancel: () => void
  readonly onConfirm: () => void
}): React.JSX.Element {
  const { groupName, busy, onCancel, onConfirm } = props
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const headingId = useId()
  const descId = useId()

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    cancelRef.current?.focus()
    return () => dialog?.close()
  }, [])

  return createPortal(
    <dialog
      ref={dialogRef}
      className="pact-dissolve-confirmation max-w-[26rem] bg-surface-raised text-primary shadow-dialog"
      aria-labelledby={headingId}
      aria-describedby={descId}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
    >
      <ScrollArea axis="y" inset="compact" className="min-h-0 p-section">
        <h2 id={headingId} className="text-subtitle font-medium [overflow-wrap:anywhere]">
          {t('nav.dissolve.title', { name: groupName })}
        </h2>
        <p id={descId} className="mt-2 text-body text-secondary">
          {t('nav.dissolve.desc')}
        </p>
      </ScrollArea>
      <div className="flex shrink-0 justify-end gap-group border-t border-border px-section py-group">
        <button
          ref={cancelRef}
          type="button"
          className="h-9 rounded-control px-panel text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-55"
          disabled={Boolean(busy)}
          onClick={onCancel}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="h-9 rounded-control bg-danger-muted px-panel text-body font-medium text-danger hover:brightness-95"
          disabled={Boolean(busy)}
          onClick={onConfirm}
        >
          {t('nav.dissolve.confirm')}
        </button>
      </div>
    </dialog>,
    document.body,
  )
}
