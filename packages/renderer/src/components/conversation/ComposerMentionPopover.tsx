/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Two-level @ mention popover uses ARIA combobox/listbox/option with structured rich rows. */
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  LoaderCircle,
  MessageSquareText,
  RotateCw,
  Search,
  SquareTerminal,
} from 'lucide-react'
import { useLayoutEffect, useRef, type RefObject } from 'react'

import type {
  ConversationMentionHit,
  TerminalSummary,
  WorkspaceFileSearchHit,
} from '@pact/contracts'

import { MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE } from '@pact/contracts'

import type {
  ComposerConversationAttachmentDraft,
  ComposerTerminalAttachmentDraft,
} from './conversation-draft-helpers'
import type { MentionOption, MentionQuery } from './conversation-view-helpers'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { MAX_COMPOSER_FILE_MENTIONS, normalizeWorkspaceFilePath } from './composer-document'
import { formatConversationRelativeTime } from './ConversationAttachments'
import {
  resolveTerminalDisplayTitle,
  resolveTerminalMentionSubtitle,
  TerminalStatusBadge,
} from './TerminalAttachments'

export type ComposerMentionMode = 'root' | 'files' | 'conversations'

export interface ComposerMentionPopoverProps {
  readonly mentionMenuRef: RefObject<HTMLDivElement | null>
  readonly onPopoverOpenChange: (open: boolean) => void
  readonly composerMenuAnchor: string
  readonly mentionListId: string
  readonly mentionListOpen: boolean
  readonly mentionMode: ComposerMentionMode
  readonly mentionQuery: MentionQuery | undefined
  readonly filteredMentionOptions: readonly MentionOption[]
  readonly showFilesEntry: boolean
  readonly showConversationsEntry: boolean
  readonly filteredTerminalMentions: readonly TerminalSummary[]
  readonly fileMentionHits: readonly WorkspaceFileSearchHit[]
  readonly fileMentionsLoading: boolean
  readonly fileMentionsStale: boolean
  readonly fileMentionsSettled: boolean
  readonly fileMentionsFailed: boolean
  readonly fileSearchQuery: string
  readonly activeFileIndex: number
  readonly mentionedFilePaths: ReadonlySet<string>
  readonly activeMentionIndex: number
  readonly composerTerminals: readonly ComposerTerminalAttachmentDraft[]
  readonly composerConversations: readonly ComposerConversationAttachmentDraft[]
  readonly conversationSearchQuery: string
  readonly conversationCurrentProjectHits: readonly ConversationMentionHit[]
  readonly conversationOtherProjectHits: readonly ConversationMentionHit[]
  readonly conversationSearchLoading: boolean
  readonly conversationSearchStale: boolean
  readonly conversationSearchSettled: boolean
  readonly conversationSearchFailed: boolean
  readonly activeConversationIndex: number
  readonly onActiveMentionIndexChange: (value: number | ((current: number) => number)) => void
  readonly onActiveFileIndexChange: (value: number | ((current: number) => number)) => void
  readonly onFileSearchQueryChange: (value: string) => void
  readonly onActiveConversationIndexChange: (value: number | ((current: number) => number)) => void
  readonly onConversationSearchQueryChange: (value: string) => void
  readonly onEnterFilesMode: () => void
  readonly onExitFilesMode: () => void
  readonly onEnterConversationsMode: () => void
  readonly onExitConversationsMode: () => void
  readonly onRetryFileSearch: () => void
  readonly onRetryConversationSearch: () => void
  readonly onDismissMentionMenu: (options?: { readonly restoreFocus?: boolean }) => void
  readonly onChooseMention: (option: MentionOption) => void
  readonly onChooseTerminalMention?: ((terminal: TerminalSummary) => void) | undefined
  readonly onChooseFileMention?: ((hit: WorkspaceFileSearchHit) => void) | undefined
  readonly onChooseConversationMention?: ((hit: ConversationMentionHit) => void) | undefined
}

function renderHighlightedText(
  text: string,
  matchStart: number | undefined,
  matchLength: number | undefined,
): React.ReactNode {
  if (
    matchStart === undefined ||
    matchLength === undefined ||
    matchLength <= 0 ||
    matchStart < 0 ||
    matchStart + matchLength > text.length
  ) {
    return text
  }
  return (
    <>
      {text.slice(0, matchStart)}
      <strong className="font-semibold text-focus">
        {text.slice(matchStart, matchStart + matchLength)}
      </strong>
      {text.slice(matchStart + matchLength)}
    </>
  )
}

export function ComposerMentionPopover(props: ComposerMentionPopoverProps): React.JSX.Element {
  const {
    mentionMenuRef,
    onPopoverOpenChange,
    composerMenuAnchor,
    mentionListId,
    mentionListOpen,
    mentionMode,
    mentionQuery,
    filteredMentionOptions,
    showFilesEntry,
    showConversationsEntry,
    filteredTerminalMentions,
    fileMentionHits,
    fileMentionsLoading,
    fileMentionsStale,
    fileMentionsSettled,
    fileMentionsFailed,
    fileSearchQuery,
    activeFileIndex,
    mentionedFilePaths,
    activeMentionIndex,
    composerTerminals,
    composerConversations,
    conversationSearchQuery,
    conversationCurrentProjectHits,
    conversationOtherProjectHits,
    conversationSearchLoading,
    conversationSearchStale,
    conversationSearchSettled,
    conversationSearchFailed,
    activeConversationIndex,
    onActiveMentionIndexChange,
    onActiveFileIndexChange,
    onFileSearchQueryChange,
    onActiveConversationIndexChange,
    onConversationSearchQueryChange,
    onEnterFilesMode,
    onExitFilesMode,
    onEnterConversationsMode,
    onExitConversationsMode,
    onRetryFileSearch,
    onRetryConversationSearch,
    onDismissMentionMenu,
    onChooseMention,
    onChooseTerminalMention,
    onChooseFileMention,
    onChooseConversationMention,
  } = props

  const { t, formatters } = useI18n()
  const searchInputRef = useRef<HTMLInputElement>(null)

  const allConversationHits = [...conversationCurrentProjectHits, ...conversationOtherProjectHits]
  const clampedConvIndex =
    allConversationHits.length > 0
      ? Math.min(activeConversationIndex, allConversationHits.length - 1)
      : 0
  const convListId = `${mentionListId}-conversations-list`
  const activeConvId =
    mentionMode === 'conversations' && allConversationHits.length > 0
      ? `${mentionListId}-conv-${clampedConvIndex}`
      : undefined

  const clampedFileIndex =
    fileMentionHits.length > 0 ? Math.min(activeFileIndex, fileMentionHits.length - 1) : 0
  const filesListId = `${mentionListId}-files-list`
  const activeFileId =
    mentionMode === 'files' && fileMentionHits.length > 0
      ? `${mentionListId}-subfile-${clampedFileIndex}`
      : undefined

  useLayoutEffect(() => {
    if (mentionListOpen && (mentionMode === 'conversations' || mentionMode === 'files')) {
      searchInputRef.current?.focus({ preventScroll: true })
    }
  }, [mentionListOpen, mentionMode])

  const inlineQueryNonEmpty = Boolean(mentionQuery?.query.trim())
  const filesEntryOffset = filteredMentionOptions.length
  const conversationEntryOffset = filesEntryOffset + (showFilesEntry ? 1 : 0)
  const terminalStart = conversationEntryOffset + (showConversationsEntry ? 1 : 0)
  const fileStart = terminalStart + filteredTerminalMentions.length

  const renderFileRow = (
    hit: WorkspaceFileSearchHit,
    fileIndex: number,
    options: { readonly subview: boolean },
  ) => {
    const rowIndex = options.subview ? fileIndex : fileStart + fileIndex
    const active = options.subview
      ? fileIndex === clampedFileIndex
      : rowIndex === activeMentionIndex
    const alreadyMentioned = mentionedFilePaths.has(normalizeWorkspaceFilePath(hit.path))
    const shortDir = hit.parentDir
      ? hit.parentDir.split('/').length > 2
        ? `…/${hit.parentDir.split('/').slice(-2).join('/')}/`
        : `${hit.parentDir}/`
      : ''
    const statusBadgeClass =
      hit.gitStatus === 'A'
        ? 'bg-diff-added-muted text-diff-added-foreground'
        : hit.gitStatus === 'D'
          ? 'bg-diff-removed-muted text-diff-removed-foreground'
          : 'bg-status-warning-muted text-status-warning-foreground'
    const statusLabel =
      hit.gitStatus === 'A'
        ? t('conversation.mention.status_added')
        : hit.gitStatus === 'R'
          ? t('conversation.mention.status_renamed')
          : hit.gitStatus === 'D'
            ? t('conversation.mention.status_deleted')
            : t('conversation.mention.status_modified')
    return (
      <button
        id={
          options.subview
            ? `${mentionListId}-subfile-${fileIndex}`
            : `${mentionListId}-file-${fileIndex}`
        }
        key={hit.path}
        type="button"
        role="option"
        {...(options.subview
          ? { 'data-file-subview-index': fileIndex }
          : { 'data-mention-index': rowIndex })}
        data-mention-file={hit.path}
        aria-selected={active}
        title={hit.path}
        className={`flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'}`}
        onMouseEnter={() =>
          options.subview
            ? onActiveFileIndexChange(fileIndex)
            : onActiveMentionIndexChange(rowIndex)
        }
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (!fileMentionsStale) onChooseFileMention?.(hit)
        }}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <FileCode2
            aria-hidden="true"
            className="size-3.5 shrink-0 text-focus"
            strokeWidth={1.8}
          />
          <span className="shrink-0 font-mono font-medium text-primary">
            {renderHighlightedText(hit.name, hit.matchStart, hit.matchLength)}
          </span>
          {shortDir ? (
            <span className="min-w-0 truncate font-mono text-[11px] text-tertiary">{shortDir}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {hit.gitStatus ? (
            <span
              aria-label={statusLabel}
              title={statusLabel}
              className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeClass}`}
            >
              {hit.gitStatus}
            </span>
          ) : null}
          {alreadyMentioned ? (
            <span
              className="inline-flex text-focus"
              title={t('conversation.mention.file_mentioned')}
            >
              <Check aria-hidden="true" className="size-3.5" strokeWidth={2.2} />
            </span>
          ) : null}
        </span>
      </button>
    )
  }

  const renderConversationRow = (hit: ConversationMentionHit, flatIndex: number) => {
    const active = flatIndex === clampedConvIndex
    const displayTitle = resolveDisplayTitle(hit.title, hit.titlePlaceholderKind, t)
    const alreadyAttached = composerConversations.some((item) => item.sessionId === hit.sessionId)
    const relTime = formatConversationRelativeTime(hit.updatedAt, formatters, t)
    const msgCountLabel = t('conversation.mention.conversations_messages_count', {
      count: hit.messageCount,
    })

    return (
      <button
        id={`${mentionListId}-conv-${flatIndex}`}
        key={hit.sessionId}
        type="button"
        role="option"
        data-conv-index={flatIndex}
        data-mention-conversation={hit.sessionId}
        aria-selected={active}
        className={`flex min-h-9 w-full cursor-pointer items-start justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-left text-caption ${
          active
            ? 'bg-surface-muted text-primary'
            : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'
        }`}
        onMouseEnter={() => onActiveConversationIndexChange(flatIndex)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (!conversationSearchStale) onChooseConversationMention?.(hit)
        }}
      >
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <MessageSquareText
              aria-hidden="true"
              className="size-3.5 shrink-0 text-focus"
              strokeWidth={1.85}
            />
            <span className="min-w-0 truncate font-medium text-primary">
              {hit.titlePlaceholderKind
                ? displayTitle
                : renderHighlightedText(displayTitle, hit.titleMatchStart, hit.titleMatchLength)}
            </span>
            {!hit.isCurrentProject ? (
              <span className="max-w-28 shrink-0 truncate rounded-[5px] border border-border bg-surface-raised px-1.5 py-0.5 text-[10px] font-medium leading-none text-secondary">
                {hit.projectName}
              </span>
            ) : null}
          </span>
          {hit.snippet ? (
            <span className="mt-0.5 block truncate pl-5 text-[11.5px] text-tertiary">
              {renderHighlightedText(hit.snippet, hit.matchStart, hit.matchLength)}
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 flex shrink-0 items-center gap-1.5 text-[11px] text-tertiary tabular-nums">
          <span>{msgCountLabel}</span>
          {relTime ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{relTime}</span>
            </>
          ) : null}
          {alreadyAttached ? (
            <span
              className="inline-flex text-focus"
              title={t('conversation.conversation_attachment.attached')}
            >
              <Check aria-hidden="true" className="size-3.5" strokeWidth={2.2} />
            </span>
          ) : null}
        </span>
      </button>
    )
  }

  return (
    <div
      ref={mentionMenuRef}
      id={mentionListId}
      popover="auto"
      style={{ positionAnchor: composerMenuAnchor }}
      data-open={mentionListOpen}
      data-mention-mode={mentionMode}
      aria-hidden={!mentionListOpen}
      inert={!mentionListOpen}
      onBeforeToggle={(event) => {
        onPopoverOpenChange(event.newState === 'open')
        if (event.newState === 'closed' && mentionQuery) {
          onDismissMentionMenu({ restoreFocus: false })
        }
      }}
      className="pact-mention-menu rounded-panel border border-border bg-menu-surface shadow-popover"
      role={mentionMode === 'root' ? 'listbox' : 'dialog'}
      aria-label={
        mentionMode === 'conversations'
          ? t('conversation.mention.conversations_label')
          : mentionMode === 'files'
            ? t('conversation.mention.files_label')
            : t('conversation.composer.mention_menu_aria')
      }
      aria-busy={mentionMode === 'conversations' ? conversationSearchLoading : fileMentionsLoading}
    >
      {mentionMode === 'files' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5 border-b border-border px-2 py-1.5">
            <button
              type="button"
              aria-label={t('conversation.mention.conversations_back_aria')}
              title={t('conversation.mention.conversations_back_aria')}
              data-pact-mention-files-back
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              onMouseDown={(event) => event.preventDefault()}
              onClick={onExitFilesMode}
            >
              <ChevronLeft aria-hidden="true" className="size-3.5" strokeWidth={2} />
            </button>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-control bg-surface-muted/70 px-2 py-1">
              <Search
                aria-hidden="true"
                className="size-3.5 shrink-0 text-tertiary"
                strokeWidth={1.85}
              />
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded="true"
                aria-autocomplete="list"
                aria-controls={filesListId}
                aria-activedescendant={activeFileId}
                aria-label={t('conversation.mention.files_search_aria')}
                data-pact-mention-files-input
                value={fileSearchQuery}
                placeholder={t('conversation.mention.files_search_placeholder')}
                className="w-full min-w-0 bg-transparent text-caption text-primary placeholder:text-tertiary focus:outline-none"
                onChange={(event) => {
                  onFileSearchQueryChange(event.target.value)
                  onActiveFileIndexChange(0)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    onDismissMentionMenu({ restoreFocus: true })
                    return
                  }
                  if (
                    (event.key === 'Backspace' || event.key === 'ArrowLeft') &&
                    fileSearchQuery.length === 0 &&
                    event.currentTarget.selectionStart === 0 &&
                    event.currentTarget.selectionEnd === 0
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    onExitFilesMode()
                    return
                  }
                  if (
                    (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                    fileMentionHits.length > 0
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    const dir = event.key === 'ArrowDown' ? 1 : -1
                    onActiveFileIndexChange((current) => {
                      const base = Math.min(current, fileMentionHits.length - 1)
                      const next = (base + dir + fileMentionHits.length) % fileMentionHits.length
                      window.requestAnimationFrame(() => {
                        mentionMenuRef.current
                          ?.querySelector<HTMLElement>(`[data-file-subview-index="${next}"]`)
                          ?.scrollIntoView?.({ block: 'nearest' })
                      })
                      return next
                    })
                    return
                  }
                  if (
                    (event.key === 'Enter' || event.key === 'Tab') &&
                    !event.shiftKey &&
                    fileMentionHits.length > 0
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    if (!fileMentionsStale) {
                      const chosen = fileMentionHits[clampedFileIndex]
                      if (chosen) onChooseFileMention?.(chosen)
                    }
                  }
                }}
              />
              {fileMentionsLoading ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="size-3 shrink-0 animate-spin text-tertiary"
                />
              ) : null}
            </div>
            <span
              data-pact-mention-files-count
              className="shrink-0 rounded-pill border border-border bg-surface-muted px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-secondary tabular-nums"
            >
              {mentionedFilePaths.size}/{MAX_COMPOSER_FILE_MENTIONS}
            </span>
          </div>

          <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-1.5">
            <div
              id={filesListId}
              role="listbox"
              aria-label={t('conversation.mention.files_label')}
              className={fileMentionsStale ? 'pointer-events-none opacity-45' : ''}
            >
              {fileMentionHits.map((hit, idx) => renderFileRow(hit, idx, { subview: true }))}

              {fileMentionsFailed && !fileMentionsLoading && fileMentionHits.length === 0 ? (
                <div
                  role="alert"
                  data-pact-mention-files-error
                  className="flex items-center justify-between gap-2 px-2.5 py-3 text-caption text-secondary"
                >
                  <span>{t('conversation.mention.files_error')}</span>
                  <button
                    type="button"
                    data-pact-mention-files-retry
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface-raised px-2 py-1 text-[11.5px] font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      onRetryFileSearch()
                      searchInputRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    <RotateCw aria-hidden="true" className="size-3" strokeWidth={2} />
                    {t('conversation.mention.retry')}
                  </button>
                </div>
              ) : null}

              {!fileMentionsFailed &&
              fileMentionHits.length === 0 &&
              !fileMentionsLoading &&
              fileMentionsSettled ? (
                <p className="px-2.5 py-4 text-center text-caption text-tertiary">
                  {t('conversation.mention.files_empty')}
                </p>
              ) : null}
            </div>
          </ScrollArea>

          <div className="border-t border-border px-2.5 py-1 text-[10.5px] text-tertiary">
            {t('conversation.mention.files_hint')}
          </div>
        </div>
      ) : mentionMode === 'conversations' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5 border-b border-border px-2 py-1.5">
            <button
              type="button"
              aria-label={t('conversation.mention.conversations_back_aria')}
              title={t('conversation.mention.conversations_back_aria')}
              data-pact-mention-conversations-back
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              onMouseDown={(event) => event.preventDefault()}
              onClick={onExitConversationsMode}
            >
              <ChevronLeft aria-hidden="true" className="size-3.5" strokeWidth={2} />
            </button>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-control bg-surface-muted/70 px-2 py-1">
              <Search
                aria-hidden="true"
                className="size-3.5 shrink-0 text-tertiary"
                strokeWidth={1.85}
              />
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded="true"
                aria-autocomplete="list"
                aria-controls={convListId}
                aria-activedescendant={activeConvId}
                aria-label={t('conversation.mention.conversations_search_aria')}
                data-pact-mention-conversations-input
                value={conversationSearchQuery}
                placeholder={t('conversation.mention.conversations_search_placeholder')}
                className="w-full min-w-0 bg-transparent text-caption text-primary placeholder:text-tertiary focus:outline-none"
                onChange={(event) => {
                  onConversationSearchQueryChange(event.target.value)
                  onActiveConversationIndexChange(0)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    onDismissMentionMenu({ restoreFocus: true })
                    return
                  }
                  if (
                    (event.key === 'Backspace' || event.key === 'ArrowLeft') &&
                    conversationSearchQuery.length === 0 &&
                    event.currentTarget.selectionStart === 0 &&
                    event.currentTarget.selectionEnd === 0
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    onExitConversationsMode()
                    return
                  }
                  if (
                    (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                    allConversationHits.length > 0
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    const dir = event.key === 'ArrowDown' ? 1 : -1
                    onActiveConversationIndexChange((current) => {
                      const base = Math.min(current, allConversationHits.length - 1)
                      const next =
                        (base + dir + allConversationHits.length) % allConversationHits.length
                      window.requestAnimationFrame(() => {
                        mentionMenuRef.current
                          ?.querySelector<HTMLElement>(`[data-conv-index="${next}"]`)
                          ?.scrollIntoView?.({ block: 'nearest' })
                      })
                      return next
                    })
                    return
                  }
                  if (
                    (event.key === 'Enter' || event.key === 'Tab') &&
                    !event.shiftKey &&
                    allConversationHits.length > 0
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    if (!conversationSearchStale) {
                      const chosen = allConversationHits[clampedConvIndex]
                      if (chosen) onChooseConversationMention?.(chosen)
                    }
                  }
                }}
              />
              {conversationSearchLoading ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="size-3 shrink-0 animate-spin text-tertiary"
                />
              ) : null}
            </div>
            <span
              data-pact-mention-conversations-count
              className="shrink-0 rounded-pill border border-border bg-surface-muted px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-secondary tabular-nums"
            >
              {composerConversations.length}/{MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE}
            </span>
          </div>

          <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-1.5">
            <div
              id={convListId}
              role="listbox"
              aria-label={t('conversation.mention.conversations_label')}
              className={conversationSearchStale ? 'pointer-events-none opacity-45' : ''}
            >
              {conversationCurrentProjectHits.length > 0 ? (
                <div>
                  <p className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                    {t('conversation.mention.conversations_current_project')}
                  </p>
                  {conversationCurrentProjectHits.map((hit, idx) =>
                    renderConversationRow(hit, idx),
                  )}
                </div>
              ) : null}

              {conversationOtherProjectHits.length > 0 ? (
                <div
                  className={
                    conversationCurrentProjectHits.length > 0
                      ? 'mt-1 border-t border-border pt-1'
                      : undefined
                  }
                >
                  <p className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                    {t('conversation.mention.conversations_other_projects')}
                  </p>
                  {conversationOtherProjectHits.map((hit, idx) =>
                    renderConversationRow(hit, conversationCurrentProjectHits.length + idx),
                  )}
                </div>
              ) : null}

              {conversationSearchFailed &&
              !conversationSearchLoading &&
              allConversationHits.length === 0 ? (
                <div
                  role="alert"
                  data-pact-mention-conversations-error
                  className="flex items-center justify-between gap-2 px-2.5 py-3 text-caption text-secondary"
                >
                  <span>{t('conversation.mention.conversations_error')}</span>
                  <button
                    type="button"
                    data-pact-mention-conversations-retry
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface-raised px-2 py-1 text-[11.5px] font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      onRetryConversationSearch()
                      searchInputRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    <RotateCw aria-hidden="true" className="size-3" strokeWidth={2} />
                    {t('conversation.mention.retry')}
                  </button>
                </div>
              ) : null}

              {!conversationSearchFailed &&
              allConversationHits.length === 0 &&
              !conversationSearchLoading &&
              conversationSearchSettled ? (
                <p className="px-2.5 py-4 text-center text-caption text-tertiary">
                  {conversationSearchQuery.trim()
                    ? t('conversation.mention.conversations_empty')
                    : t('conversation.mention.conversations_empty_initial')}
                </p>
              ) : null}
            </div>
          </ScrollArea>

          <div className="border-t border-border px-2.5 py-1 text-[10.5px] text-tertiary">
            {t('conversation.mention.conversations_hint')}
          </div>
        </div>
      ) : (
        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-1.5">
          {filteredMentionOptions.length > 0 ? (
            <div>
              {showFilesEntry ||
              showConversationsEntry ||
              filteredTerminalMentions.length > 0 ||
              (inlineQueryNonEmpty &&
                (fileMentionHits.length > 0 || fileMentionsLoading || fileMentionsFailed)) ? (
                <p className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                  {t('conversation.mention.roles_group')}
                </p>
              ) : null}
              {filteredMentionOptions.map((option, index) => {
                const Icon = option.icon
                const active = index === activeMentionIndex
                const isRoleOption = option.capability !== undefined
                return (
                  <button
                    id={`${mentionListId}-${option.token.slice(1)}`}
                    key={option.token}
                    type="button"
                    role="option"
                    data-mention-index={index}
                    aria-selected={active}
                    className={`flex min-h-9 w-full cursor-pointer items-start justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-left text-caption ${active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'}`}
                    onMouseEnter={() => onActiveMentionIndexChange(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onChooseMention(option)}
                  >
                    {isRoleOption ? (
                      <>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-medium text-primary">
                              {option.token}
                            </span>
                            <span className="text-caption text-tertiary">{option.label}</span>
                          </span>
                          <span className="mt-0.5 block truncate text-caption text-secondary">
                            {option.description}
                          </span>
                        </span>
                        <span
                          className={`mt-0.5 shrink-0 rounded-pill px-2 py-0.5 text-[11px] font-medium ${
                            option.capability === 'write'
                              ? 'bg-status-ready-muted text-status-ready-foreground'
                              : 'bg-status-info-muted text-status-info-foreground'
                          }`}
                        >
                          {option.capability === 'write'
                            ? t('conversation.composer.capability_edit')
                            : t('conversation.expert.read_only')}
                        </span>
                      </>
                    ) : (
                      <span className="flex min-w-0 flex-1 items-start gap-2">
                        <Icon
                          aria-hidden="true"
                          className="mt-0.5 size-3.5 shrink-0 text-focus"
                          strokeWidth={1.85}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-medium text-primary">
                              {option.token}
                            </span>
                            <span className="whitespace-nowrap text-caption text-tertiary">
                              {option.label}
                            </span>
                          </span>
                          <span className="mt-0.5 block truncate text-caption text-secondary">
                            {option.description}
                          </span>
                        </span>
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          ) : null}

          {showFilesEntry || showConversationsEntry ? (
            <div
              className={
                filteredMentionOptions.length > 0 ? 'mt-1 border-t border-border pt-1' : undefined
              }
            >
              <p className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                {t('conversation.mention.conversations_group')}
              </p>
              {showFilesEntry ? (
                <button
                  id={`${mentionListId}-category-files`}
                  type="button"
                  role="option"
                  data-mention-index={filesEntryOffset}
                  data-mention-category="files"
                  aria-selected={activeMentionIndex === filesEntryOffset}
                  className={`flex min-h-9 w-full cursor-pointer items-center justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-left text-caption ${
                    activeMentionIndex === filesEntryOffset
                      ? 'bg-surface-muted text-primary'
                      : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'
                  }`}
                  onMouseEnter={() => onActiveMentionIndexChange(filesEntryOffset)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onEnterFilesMode}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <FileCode2
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-focus"
                      strokeWidth={1.85}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-primary">
                        {t('conversation.mention.files_label')}
                      </span>
                      <span className="block truncate text-[11.5px] text-tertiary">
                        {t('conversation.mention.files_desc')}
                      </span>
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-tertiary">
                    {mentionedFilePaths.size > 0 ? (
                      <span className="rounded-pill border border-border bg-surface-raised px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-secondary tabular-nums">
                        {mentionedFilePaths.size}/{MAX_COMPOSER_FILE_MENTIONS}
                      </span>
                    ) : null}
                    <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={2} />
                  </span>
                </button>
              ) : null}
              {showConversationsEntry ? (
                <button
                  id={`${mentionListId}-category-conversations`}
                  type="button"
                  role="option"
                  data-mention-index={conversationEntryOffset}
                  data-mention-category="conversations"
                  aria-selected={activeMentionIndex === conversationEntryOffset}
                  className={`flex min-h-9 w-full cursor-pointer items-center justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-left text-caption ${
                    activeMentionIndex === conversationEntryOffset
                      ? 'bg-surface-muted text-primary'
                      : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'
                  }`}
                  onMouseEnter={() => onActiveMentionIndexChange(conversationEntryOffset)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onEnterConversationsMode}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <MessageSquareText
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-focus"
                      strokeWidth={1.85}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-primary">
                        {t('conversation.mention.conversations_label')}
                      </span>
                      <span className="block truncate text-[11.5px] text-tertiary">
                        {t('conversation.mention.conversations_desc')}
                      </span>
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-tertiary">
                    {composerConversations.length > 0 ? (
                      <span className="rounded-pill border border-border bg-surface-raised px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-secondary tabular-nums">
                        {composerConversations.length}/{MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE}
                      </span>
                    ) : null}
                    <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={2} />
                  </span>
                </button>
              ) : null}
            </div>
          ) : null}

          {filteredTerminalMentions.length > 0 ? (
            <div
              className={
                filteredMentionOptions.length > 0 || showFilesEntry || showConversationsEntry
                  ? 'mt-1 border-t border-border pt-1'
                  : undefined
              }
            >
              <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                <span>{t('conversation.mention.terminals_group')}</span>
                <span className="tabular-nums">{filteredTerminalMentions.length}</span>
              </div>
              {filteredTerminalMentions.map((terminal, termIndex) => {
                const index = terminalStart + termIndex
                const active = index === activeMentionIndex
                const displayTitle = resolveTerminalDisplayTitle(terminal, t)
                const subtitle = resolveTerminalMentionSubtitle(terminal)
                const alreadyAttached = composerTerminals.some(
                  (item) => item.terminalId === terminal.id,
                )
                return (
                  <button
                    id={`${mentionListId}-terminal-${termIndex}`}
                    key={terminal.id}
                    type="button"
                    role="option"
                    data-mention-index={index}
                    data-mention-terminal={terminal.id}
                    aria-selected={active}
                    className={`flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'}`}
                    onMouseEnter={() => onActiveMentionIndexChange(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onChooseTerminalMention?.(terminal)}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <SquareTerminal
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-focus"
                        strokeWidth={1.85}
                      />
                      <span className="shrink-0 font-medium whitespace-nowrap text-primary">
                        {displayTitle}
                      </span>
                      {subtitle ? (
                        <span className="min-w-0 truncate font-mono text-[11px] text-tertiary">
                          {subtitle}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {terminal.worktreeBranch ? (
                        <span className="max-w-28 truncate rounded-[5px] border border-border bg-surface-raised px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-secondary">
                          {terminal.worktreeBranch}
                        </span>
                      ) : null}
                      <TerminalStatusBadge
                        state={terminal.state}
                        exitCode={terminal.exitCode}
                        hasActiveChild={terminal.hasActiveChild}
                      />
                      {alreadyAttached ? (
                        <span
                          className="inline-flex text-focus"
                          title={t('conversation.terminal.attached')}
                        >
                          <Check aria-hidden="true" className="size-3.5" strokeWidth={2.2} />
                        </span>
                      ) : null}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : null}

          {inlineQueryNonEmpty &&
          (fileMentionHits.length > 0 || fileMentionsLoading || fileMentionsFailed) ? (
            <div
              className={
                filteredMentionOptions.length > 0 ||
                showFilesEntry ||
                showConversationsEntry ||
                filteredTerminalMentions.length > 0
                  ? 'mt-1 border-t border-border pt-1'
                  : undefined
              }
            >
              <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                <span>{t('conversation.mention.matching_files_group')}</span>
                {fileMentionsLoading ? (
                  <span className="inline-flex items-center gap-1">
                    <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                    {t('conversation.mention.searching')}
                  </span>
                ) : null}
              </div>
              {fileMentionsFailed && !fileMentionsLoading && fileMentionHits.length === 0 ? (
                <div
                  role="alert"
                  data-pact-mention-inline-files-error
                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-caption text-secondary"
                >
                  <span>{t('conversation.mention.files_error')}</span>
                  <button
                    type="button"
                    data-pact-mention-inline-files-retry
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface-raised px-2 py-1 text-[11.5px] font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={onRetryFileSearch}
                  >
                    <RotateCw aria-hidden="true" className="size-3" strokeWidth={2} />
                    {t('conversation.mention.retry')}
                  </button>
                </div>
              ) : (
                <div className={fileMentionsStale ? 'pointer-events-none opacity-45' : ''}>
                  {fileMentionHits.map((hit, fileIndex) =>
                    renderFileRow(hit, fileIndex, { subview: false }),
                  )}
                </div>
              )}
            </div>
          ) : null}

          {filteredMentionOptions.length === 0 &&
          !showFilesEntry &&
          !showConversationsEntry &&
          filteredTerminalMentions.length === 0 &&
          (!inlineQueryNonEmpty ||
            (!fileMentionsFailed &&
              fileMentionHits.length === 0 &&
              !fileMentionsLoading &&
              fileMentionsSettled)) ? (
            <p className="px-2.5 py-3 text-center text-caption text-tertiary">
              {t('conversation.mention.empty')}
            </p>
          ) : null}
        </ScrollArea>
      )}
    </div>
  )
}
