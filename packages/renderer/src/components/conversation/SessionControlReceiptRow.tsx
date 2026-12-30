import {
  ArrowUpRight,
  ChevronRight,
  Clock,
  CornerUpLeft,
  Folder,
  GitBranch,
  MessageSquarePlus,
  SlidersHorizontal,
} from 'lucide-react'
import { useState } from 'react'

import type {
  ConversationMessage,
  SessionControlActionSummary,
  SessionControlOrganizeChange,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { formatMessageDateTime, formatMessageTime } from './conversation-view-helpers'

function formatOrganizeChangesSummary(
  changes: readonly SessionControlOrganizeChange[] | undefined,
  groupName: string | null | undefined,
  t: I18nRuntime['t'],
): string {
  if (!changes || changes.length === 0) return ''
  return changes
    .map((change) => {
      switch (change) {
        case 'renamed':
          return t('conversation.session_control.change.renamed')
        case 'pinned':
          return t('conversation.session_control.change.pinned')
        case 'unpinned':
          return t('conversation.session_control.change.unpinned')
        case 'moved_group':
          return groupName
            ? t('conversation.session_control.change.moved_group', { group: groupName })
            : t('conversation.session_control.change.moved_group_generic')
        case 'removed_from_group':
          return t('conversation.session_control.change.removed_from_group')
        default:
          return ''
      }
    })
    .filter(Boolean)
    .join(' · ')
}

function ActionIcon({ kind }: { kind: SessionControlActionSummary['kind'] }): React.JSX.Element {
  if (kind === 'create_session') {
    return (
      <MessageSquarePlus
        aria-hidden="true"
        className="size-3.5 shrink-0 text-focus"
        strokeWidth={1.85}
      />
    )
  }
  if (kind === 'enter_worktree') {
    return (
      <GitBranch aria-hidden="true" className="size-3.5 shrink-0 text-focus" strokeWidth={1.9} />
    )
  }
  if (kind === 'exit_worktree') {
    return <Folder aria-hidden="true" className="size-3.5 shrink-0 text-focus" strokeWidth={1.9} />
  }
  if (kind === 'organize_session') {
    return (
      <SlidersHorizontal
        aria-hidden="true"
        className="size-3.5 shrink-0 text-secondary"
        strokeWidth={1.85}
      />
    )
  }
  return (
    <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-focus" strokeWidth={1.9} />
  )
}

function resolveLinkedWorktreeBadge(
  action: SessionControlActionSummary,
  t: I18nRuntime['t'],
): {
  readonly label: string
  readonly dotClass: string
  readonly badgeClass: string
} {
  const live = action.liveTarget
  if (live?.status === 'archived') {
    return {
      label: t('conversation.linked_worktree.status.archived'),
      dotClass: 'bg-tertiary',
      badgeClass: 'bg-surface-muted text-secondary',
    }
  }
  if (live?.pendingPermission) {
    return {
      label: t('conversation.linked_worktree.status.needs_approval'),
      dotClass: 'bg-status-warning',
      badgeClass: 'bg-status-warning-muted text-status-warning-foreground',
    }
  }
  if (live?.worktreeMerged) {
    return {
      label: t('conversation.linked_worktree.status.merged'),
      dotClass: 'bg-status-ready',
      badgeClass: 'bg-status-ready-muted text-status-ready-foreground',
    }
  }
  if (live?.activity?.state === 'agent_working' || live?.latestRunStatus === 'running') {
    return {
      label: t('conversation.linked_worktree.status.running'),
      dotClass: 'bg-status-info animate-pulse',
      badgeClass: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (live?.latestRunStatus === 'failed') {
    return {
      label: t('conversation.linked_worktree.status.failed'),
      dotClass: 'bg-status-danger',
      badgeClass: 'bg-status-danger-muted text-status-danger-foreground',
    }
  }
  if (live?.latestRunStatus === 'interrupted') {
    return {
      label: t('conversation.linked_worktree.status.interrupted'),
      dotClass: 'bg-tertiary',
      badgeClass: 'bg-surface-muted text-secondary',
    }
  }
  if (action.status === 'queued_paused' && !live?.latestRunStatus) {
    return {
      label: t('conversation.session_control.status.paused'),
      dotClass: 'bg-status-warning',
      badgeClass: 'bg-status-warning-muted text-status-warning-foreground',
    }
  }
  if (!live?.latestRunStatus) {
    return {
      label: t('conversation.linked_worktree.status.idle'),
      dotClass: 'bg-tertiary',
      badgeClass: 'bg-surface-muted text-secondary',
    }
  }
  return {
    label: t('conversation.linked_worktree.status.done'),
    dotClass: 'bg-status-ready',
    badgeClass: 'bg-status-ready-muted text-status-ready-foreground',
  }
}

function LinkedWorktreeLiveCard({
  action,
  selected,
  onInspectWorktree,
  onOpenSession,
}: {
  action: SessionControlActionSummary
  selected: boolean
  onInspectWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const live = action.liveTarget
  const branchName = live?.worktreeBranch ?? action.summary.worktreeBranch
  const badge = resolveLinkedWorktreeBadge(action, t)
  const targetDisplayLabel =
    action.crossProject && action.targetProjectName
      ? `${action.targetProjectName} / ${action.targetSessionTitle}`
      : action.targetSessionTitle
  const summaryLine = live?.latestSummary ?? action.summary.messagePreview ?? ''
  const additions = live?.diffStats?.additions ?? 0
  const deletions = live?.diffStats?.deletions ?? 0
  const hasDiffStats = additions > 0 || deletions > 0

  const handleClick = (): void => {
    if (onInspectWorktree) {
      onInspectWorktree(action)
      return
    }
    if (action.targetSessionId && !action.targetDeleted) {
      onOpenSession?.(action.targetSessionId, action.targetProjectId)
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-pressed={selected}
      data-pact-session-control-receipt={action.kind}
      data-pact-session-control-action-id={action.id}
      data-pact-linked-worktree-card={action.targetSessionId ?? action.id}
      className={`group flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
        selected
          ? 'border-focus bg-accent-soft/45'
          : 'border-border bg-surface-raised hover:bg-row-hover'
      }`}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${badge.dotClass}`} />
          <span className="truncate text-caption font-semibold text-primary">
            {targetDisplayLabel}
          </span>
          {branchName ? (
            <span className="inline-flex max-w-[20ch] shrink-0 items-center gap-1 rounded-pill border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] text-secondary">
              <GitBranch
                aria-hidden="true"
                className="size-3 shrink-0 text-tertiary"
                strokeWidth={1.85}
              />
              <span className="truncate">{branchName}</span>
            </span>
          ) : null}
        </div>
        {summaryLine ? (
          <p className="truncate pl-4 text-caption text-secondary">{summaryLine}</p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {hasDiffStats ? (
          <span className="inline-flex items-center gap-1 font-mono text-[11.5px] tabular-nums">
            <span className="text-status-ready-foreground">+{additions}</span>
            <span className="text-status-danger-foreground">-{deletions}</span>
          </span>
        ) : null}
        <span
          className={`inline-flex h-5 shrink-0 items-center rounded-pill px-2 text-[11px] font-medium ${badge.badgeClass}`}
        >
          {badge.label}
        </span>
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 text-tertiary transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
          strokeWidth={1.9}
        />
      </div>
    </button>
  )
}

function SessionControlReceiptRow({
  action,
  selected = false,
  onInspectWorktree,
  onOpenSession,
}: {
  action: SessionControlActionSummary
  selected?: boolean | undefined
  onInspectWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const [expanded, setExpanded] = useState(false)

  const isLiveLinkedWorktreeCard = Boolean(
    action.kind === 'create_session' &&
    !action.targetDeleted &&
    action.targetSessionId &&
    (action.summary.worktreeAttached || action.liveTarget?.worktreeBranch),
  )
  if (isLiveLinkedWorktreeCard) {
    return (
      <LinkedWorktreeLiveCard
        action={action}
        selected={selected}
        onInspectWorktree={onInspectWorktree}
        onOpenSession={onOpenSession}
      />
    )
  }

  const isToParentMainChat = Boolean(
    action.kind === 'send_session_message' && action.summary.toParentMainChat,
  )
  const canOpenTarget = Boolean(
    !isToParentMainChat && !action.targetDeleted && action.targetSessionId && onOpenSession,
  )
  const isEnterWorktree = action.kind === 'enter_worktree'
  const isExitWorktree = action.kind === 'exit_worktree'
  const isWorktreeTransition = isEnterWorktree || isExitWorktree
  const verb =
    action.kind === 'enter_worktree'
      ? t('conversation.session_control.verb.enter_worktree')
      : action.kind === 'exit_worktree'
        ? t('conversation.session_control.verb.exit_worktree')
        : action.kind === 'create_session'
          ? t('conversation.session_control.verb.create')
          : action.kind === 'organize_session'
            ? t('conversation.session_control.verb.organize')
            : isToParentMainChat
              ? t('conversation.session_control.verb.send_main_chat')
              : t('conversation.session_control.verb.send')

  const isPaused = action.status === 'queued_paused'
  const targetDisplayLabel = isEnterWorktree
    ? (action.summary.worktreeBranch ?? action.targetSessionTitle)
    : isExitWorktree
      ? (action.summary.mainBranch ?? action.targetSessionTitle)
      : action.crossProject && action.targetProjectName
        ? `${action.targetProjectName} / ${action.targetSessionTitle}`
        : action.targetSessionTitle

  const organizeSummary =
    action.kind === 'organize_session'
      ? formatOrganizeChangesSummary(action.summary.changes, action.summary.groupName, t)
      : ''

  const enterWorktreeBaseSummary = isEnterWorktree
    ? [
        action.summary.worktreeBaseRef
          ? t('conversation.session_control.enter_worktree_base', {
              base: action.summary.worktreeBaseRef,
            })
          : '',
        action.summary.copiedDirtyFileCount && action.summary.copiedDirtyFileCount > 0
          ? t('conversation.session_control.enter_worktree_copied', {
              count: action.summary.copiedDirtyFileCount,
            })
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const exitWorktreeSummary = isExitWorktree
    ? [
        action.summary.worktreeExitDisposition === 'removed'
          ? t('conversation.session_control.exit_worktree_cleaned')
          : action.summary.worktreeExitDisposition === 'kept'
            ? t('conversation.session_control.exit_worktree_preserved')
            : '',
        action.summary.worktreeBranch
          ? t('conversation.session_control.exit_worktree_from', {
              branch: action.summary.worktreeBranch,
            })
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const snippet =
    action.kind === 'enter_worktree'
      ? enterWorktreeBaseSummary
      : action.kind === 'exit_worktree'
        ? exitWorktreeSummary
        : action.kind === 'organize_session'
          ? organizeSummary
          : (action.summary.messagePreview ?? '')

  const fullText = action.summary.messageFull ?? action.summary.messagePreview
  const createdDate = new Date(action.createdAt)
  const fullTimestamp = formatMessageDateTime(createdDate, locale)
  const compactTimestamp = formatMessageTime(createdDate, locale)

  return (
    <div
      className="overflow-hidden rounded-xl border border-border bg-surface-raised"
      data-pact-session-control-receipt={action.kind}
      data-pact-session-control-action-id={action.id}
    >
      <div className="flex w-full min-w-0 items-center justify-between gap-2.5 px-3 py-2 text-caption transition-colors hover:bg-row-hover">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-control py-0.5 text-left text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          >
            <ChevronRight
              aria-hidden="true"
              className={`size-3.5 shrink-0 text-tertiary transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
              strokeWidth={1.9}
            />
            <ActionIcon kind={action.kind} />
            <span className="whitespace-nowrap text-secondary">{verb}</span>
          </button>

          {isToParentMainChat ? null : canOpenTarget ? (
            <button
              type="button"
              onClick={() => onOpenSession?.(action.targetSessionId!, action.targetProjectId)}
              title={t('conversation.cross_session.open_source_title', {
                title: targetDisplayLabel,
              })}
              className="max-w-[34ch] shrink-0 cursor-pointer truncate rounded px-1 py-0.5 font-medium text-focus transition-colors hover:bg-accent-soft hover:underline focus-visible:outline-2 focus-visible:outline-focus"
            >
              {targetDisplayLabel}
            </button>
          ) : (
            <span
              title={
                action.targetDeleted ? t('conversation.cross_session.deleted_title') : undefined
              }
              className={
                isWorktreeTransition
                  ? 'max-w-[34ch] shrink-0 truncate font-mono font-medium text-primary'
                  : 'max-w-[34ch] shrink-0 truncate font-medium text-tertiary'
              }
            >
              {targetDisplayLabel}
            </span>
          )}

          {snippet ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
              className="min-w-0 flex-1 cursor-pointer truncate text-left text-secondary focus-visible:outline-2 focus-visible:outline-focus"
            >
              {snippet}
            </button>
          ) : (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={verb}
              onClick={() => setExpanded((current) => !current)}
              className="min-w-2 flex-1 cursor-pointer py-1 focus-visible:outline-2 focus-visible:outline-focus"
            />
          )}
        </div>

        {isPaused ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium text-status-warning-foreground focus-visible:outline-2 focus-visible:outline-focus"
          >
            <Clock aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
            <span>{t('conversation.session_control.status.paused')}</span>
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="flex flex-col gap-2 border-t border-border bg-surface px-3.5 py-2.5 text-caption text-secondary">
          {action.summary.worktreeAttached ? (
            <div className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-secondary">
              <GitBranch
                aria-hidden="true"
                className="size-3 shrink-0 text-tertiary"
                strokeWidth={1.8}
              />
              <span className="truncate">
                {action.summary.worktreeBranch
                  ? t('conversation.session_control.worktree_branch', {
                      branch: action.summary.worktreeBranch,
                    })
                  : t('conversation.session_control.worktree_attached')}
              </span>
              {isEnterWorktree && action.summary.worktreeBaseRef ? (
                <span className="shrink-0 text-tertiary">
                  ·{' '}
                  {t('conversation.project_menu.base_prefix', {
                    base: action.summary.worktreeBaseRef,
                  })}
                </span>
              ) : null}
              {isEnterWorktree &&
              action.summary.copiedDirtyFileCount &&
              action.summary.copiedDirtyFileCount > 0 ? (
                <span className="shrink-0 text-tertiary">
                  ·{' '}
                  {t('conversation.session_control.enter_worktree_copied', {
                    count: action.summary.copiedDirtyFileCount,
                  })}
                </span>
              ) : null}
            </div>
          ) : null}
          {isEnterWorktree ? (
            <p className="text-caption text-secondary">
              {t('conversation.session_control.detail.enter_worktree_context')}
            </p>
          ) : null}
          {isExitWorktree ? (
            <>
              {action.summary.worktreeBranch ? (
                <div className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-secondary">
                  <GitBranch
                    aria-hidden="true"
                    className="size-3 shrink-0 text-tertiary"
                    strokeWidth={1.8}
                  />
                  <span className="truncate">
                    {t('conversation.session_control.worktree_branch', {
                      branch: action.summary.worktreeBranch,
                    })}
                  </span>
                </div>
              ) : null}
              <p className="text-caption text-secondary">
                {t('conversation.session_control.detail.exit_worktree_context')}
              </p>
            </>
          ) : null}
          {action.kind === 'create_session' && fullText ? (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-tertiary">
                {t('conversation.session_control.detail.starter_prompt')}
              </span>
              <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-primary">
                {fullText}
              </p>
            </div>
          ) : action.kind === 'send_session_message' && fullText ? (
            <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-primary">
              {fullText}
            </p>
          ) : null}

          {action.kind === 'organize_session' ? (
            <div className="flex flex-col gap-1 text-[13px] text-primary">
              {action.summary.previousTitle && action.summary.newTitle ? (
                <p>
                  {t('conversation.session_control.detail.renamed_from_to', {
                    from: action.summary.previousTitle,
                    to: action.summary.newTitle,
                  })}
                </p>
              ) : null}
              {organizeSummary ? <p className="text-secondary">{organizeSummary}</p> : null}
            </div>
          ) : null}

          {isPaused ? (
            <p className="rounded-lg border border-status-warning/30 bg-status-warning-muted px-2.5 py-1.5 text-caption text-status-warning-foreground">
              {t('conversation.session_control.detail.paused_notice')}
            </p>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-0.5 text-caption text-tertiary">
            <time dateTime={action.createdAt} title={fullTimestamp} className="tabular-nums">
              {compactTimestamp}
            </time>
            {canOpenTarget ? (
              <button
                type="button"
                onClick={() => onOpenSession?.(action.targetSessionId!, action.targetProjectId)}
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-medium text-focus transition-colors hover:bg-accent-soft hover:underline focus-visible:outline-2 focus-visible:outline-focus"
              >
                <span>{t('conversation.session_control.open_session')}</span>
                <ArrowUpRight aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function SessionControlReceiptList({
  actions,
  selectedActionId,
  onInspectWorktree,
  onOpenSession,
}: {
  actions: readonly SessionControlActionSummary[]
  selectedActionId?: string | undefined
  onInspectWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (actions.length === 0) return null
  return (
    <section
      className="mt-2 flex max-w-[68ch] flex-col gap-1.5"
      aria-label={t('conversation.session_control.receipts_aria')}
      data-pact-session-control-receipts
    >
      {actions.map((action) => (
        <SessionControlReceiptRow
          key={action.id}
          action={action}
          selected={selectedActionId === action.id}
          onInspectWorktree={onInspectWorktree}
          onOpenSession={onOpenSession}
        />
      ))}
    </section>
  )
}

export function CrossSessionOriginBadge({
  origin,
  onOpenSession,
  onOpenSideChat,
  resolveSideChatTitle,
}: {
  origin: NonNullable<ConversationMessage['originCrossSession']>
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  onOpenSideChat?: ((sideChatId: string) => void) | undefined
  resolveSideChatTitle?: ((sideChatId: string, fallbackTitle: string) => string) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const fallbackTitle = resolveDisplayTitle(
    origin.sourceSessionTitle,
    origin.sourceSessionTitlePlaceholderKind,
    t,
  )
  if (origin.kind === 'side_chat') {
    const disabled = origin.sourceDeleted || !onOpenSideChat
    const resolvedSideChatTitle =
      resolveSideChatTitle?.(origin.sourceSessionId, fallbackTitle) ?? fallbackTitle
    const title = origin.sourceDeleted
      ? t('conversation.cross_session.deleted_title')
      : onOpenSideChat
        ? t('conversation.message.open_side_chat_title', {
            title: resolvedSideChatTitle,
          })
        : resolvedSideChatTitle
    return (
      <button
        type="button"
        disabled={disabled}
        className={`pact-side-chat-from-badge inline-flex items-center gap-1 rounded-pill border border-border bg-surface-raised/90 px-2 py-0.5 text-caption font-medium leading-none transition-colors ${disabled ? 'text-tertiary' : 'pact-pressable cursor-pointer text-secondary hover:border-border-strong hover:text-primary focus-visible:outline-2 focus-visible:outline-focus'}`}
        title={title}
        onClick={() => onOpenSideChat?.(origin.sourceSessionId)}
      >
        <CornerUpLeft aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
        {t('conversation.message.from_side_chat')}
      </button>
    )
  }
  const sourceDisplay =
    origin.crossProject && origin.sourceProjectName
      ? `${origin.sourceProjectName} / ${fallbackTitle}`
      : fallbackTitle
  const label = t('conversation.cross_session.from', { source: sourceDisplay })
  return !origin.sourceDeleted && onOpenSession ? (
    <button
      type="button"
      data-pact-cross-session-chip
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded py-0.5 text-caption font-medium text-xmsg-chip-fg transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-focus"
      title={t('conversation.cross_session.open_source_title', { title: sourceDisplay })}
      onClick={() => onOpenSession(origin.sourceSessionId, origin.sourceProjectId)}
    >
      <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
      <span className="truncate">{label}</span>
    </button>
  ) : (
    <span
      data-pact-cross-session-chip
      title={origin.sourceDeleted ? t('conversation.cross_session.deleted_title') : undefined}
      className="inline-flex max-w-full items-center py-0.5 text-caption font-medium text-tertiary"
    >
      <span className="truncate">{label}</span>
    </span>
  )
}
