import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  LoaderCircle,
  MessageSquareText,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { ConversationAttachmentSnapshot } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import type { ComposerConversationAttachmentDraft } from './conversation-draft-helpers'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

const CONVERSATION_CATEGORY_KEYWORDS = [
  'conversation',
  'conversations',
  'conv',
  'chat',
  'session',
  'sessions',
  '历史会话',
  '会话',
  '对话',
] as const

export function matchesConversationCategoryQuery(rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return true
  return CONVERSATION_CATEGORY_KEYWORDS.some(
    (keyword) => keyword.startsWith(query) || (query.length >= 2 && keyword.includes(query)),
  )
}

export function formatConversationRelativeTime(
  iso: string | undefined,
  formatters: I18nRuntime['formatters'],
  t: I18nRuntime['t'],
): string {
  if (!iso) return ''
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - parsed) / 60_000))
  if (diffMin < 1) return t('conversation.context_mode.just_now')
  if (diffMin < 60) return formatters.formatRelativeTime(-diffMin, 'minute', { style: 'short' })
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return formatters.formatRelativeTime(-diffHours, 'hour', { style: 'short' })
  const diffDays = Math.floor(diffHours / 24)
  return formatters.formatRelativeTime(-diffDays, 'day', { style: 'short' })
}

function restoreConversationChipFocus(container: HTMLElement | null, sessionId: string): void {
  window.requestAnimationFrame(() => {
    const chip = Array.from(
      container?.querySelectorAll<HTMLElement>('[data-pact-conversation-chip]') ?? [],
    ).find((el) => el.dataset.pactConversationChip === sessionId)
    const trigger = chip?.querySelector<HTMLButtonElement>('button')
    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  })
}

function ConversationSnapshotExcerptBody({
  snapshot,
}: {
  snapshot: ConversationAttachmentSnapshot
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex flex-col gap-2">
      {snapshot.plan ? (
        <div className="rounded-lg border border-border bg-surface-raised/80 px-2.5 py-2">
          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-primary">
            <FileText aria-hidden="true" className="size-3 shrink-0 text-focus" strokeWidth={1.9} />
            <span>
              {t('conversation.conversation_attachment.plan_badge', {
                version: snapshot.plan.version,
              })}
            </span>
            {snapshot.plan.truncated ? (
              <span className="rounded border border-border bg-surface-muted px-1 py-0.5 font-mono text-[10px] text-tertiary">
                {t('conversation.conversation_attachment.truncated_badge')}
              </span>
            ) : null}
          </div>
          <p className="m-0 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-secondary">
            {snapshot.plan.excerpt}
          </p>
        </div>
      ) : null}
      {snapshot.omittedMessageCount > 0 ? (
        <p className="m-0 text-[11px] text-tertiary">
          {t('conversation.conversation_attachment.omitted_earlier', {
            count: snapshot.omittedMessageCount,
          })}
        </p>
      ) : null}
      {snapshot.messages.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {snapshot.messages.map((msg) => (
            <div key={msg.sequence} className="text-[12px] leading-relaxed">
              <span className="mr-1.5 font-mono text-[11px] font-medium text-tertiary">
                {msg.authorLabel}:
              </span>
              <span className="whitespace-pre-wrap break-words text-primary">{msg.content}</span>
            </div>
          ))}
        </div>
      ) : !snapshot.plan ? (
        <span className="text-caption text-tertiary">
          {t('conversation.conversation_attachment.empty_excerpt')}
        </span>
      ) : null}
    </div>
  )
}

type LazyPreviewEntry =
  | { readonly status: 'loading' }
  | { readonly status: 'available'; readonly snapshot: ConversationAttachmentSnapshot }
  | { readonly status: 'unavailable' }

export function ComposerConversationChips({
  activeProjectId,
  activeSessionId,
  attachments,
  disabled,
  embedded = false,
  onRemove,
  onOpenSession,
}: {
  activeProjectId: string
  activeSessionId: string
  attachments: readonly ComposerConversationAttachmentDraft[]
  disabled: boolean
  embedded?: boolean | undefined
  onRemove: (sessionId: string) => void
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [previewSessionId, setPreviewSessionId] = useState<string | undefined>()
  const [previewEntry, setPreviewEntry] = useState<
    { readonly targetSessionId: string; readonly state: LazyPreviewEntry } | undefined
  >()
  const containerRef = useRef<HTMLDivElement>(null)
  const previewSeqRef = useRef(0)

  const activePreviewId = attachments.some((item) => item.sessionId === previewSessionId)
    ? previewSessionId
    : undefined
  const previewBridgeAvailable =
    typeof window !== 'undefined' &&
    typeof window.pact?.readConversationMentionPreview === 'function'

  useEffect(() => {
    if (!activePreviewId || !previewBridgeAvailable) return undefined
    let cancelled = false
    const seq = ++previewSeqRef.current
    const loadPreview = async (): Promise<void> => {
      try {
        const result = await window.pact.readConversationMentionPreview?.({
          projectId: activeProjectId,
          activeSessionId,
          targetSessionId: activePreviewId,
        })
        if (cancelled || previewSeqRef.current !== seq) return
        if (result?.ok && result.value.status === 'available') {
          setPreviewEntry({
            targetSessionId: activePreviewId,
            state: { status: 'available', snapshot: result.value.snapshot },
          })
        } else {
          setPreviewEntry({
            targetSessionId: activePreviewId,
            state: { status: 'unavailable' },
          })
        }
      } catch {
        if (cancelled || previewSeqRef.current !== seq) return
        setPreviewEntry({
          targetSessionId: activePreviewId,
          state: { status: 'unavailable' },
        })
      }
    }
    void loadPreview()
    return () => {
      cancelled = true
    }
  }, [activePreviewId, activeProjectId, activeSessionId, previewBridgeAvailable])

  useEffect(() => {
    if (!activePreviewId) return undefined
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setPreviewSessionId(undefined)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (
        document.querySelector(
          'dialog[open], [role="listbox"]:not([inert]):not([aria-hidden="true"]):not([hidden]), [aria-haspopup="menu"][aria-expanded="true"]',
        )
      ) {
        return
      }
      const focusInside = Boolean(
        document.activeElement && containerRef.current?.contains(document.activeElement),
      )
      event.preventDefault()
      event.stopPropagation()
      setPreviewSessionId(undefined)
      if (focusInside) {
        restoreConversationChipFocus(containerRef.current, activePreviewId)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [activePreviewId])

  if (!attachments.length) return null

  const previewItem = activePreviewId
    ? attachments.find((item) => item.sessionId === activePreviewId)
    : undefined
  const previewTitle = previewItem
    ? resolveDisplayTitle(previewItem.title, previewItem.titlePlaceholderKind, t)
    : ''
  const resolvedPreviewState = !previewBridgeAvailable
    ? { status: 'unavailable' as const }
    : previewItem && previewEntry?.targetSessionId === previewItem.sessionId
      ? previewEntry.state
      : { status: 'loading' as const }

  return (
    <div ref={containerRef} className={embedded ? 'relative contents' : 'relative w-full'}>
      {previewItem ? (
        <section
          aria-label={t('conversation.conversation_attachment.preview_aria', {
            title: previewTitle,
          })}
          data-pact-conversation-preview
          className="absolute bottom-[calc(100%+0.5rem)] left-2 z-40 w-[min(34rem,calc(100%-1rem))] overflow-hidden rounded-xl border border-border-strong bg-menu-surface text-primary shadow-popover"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-caption">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-primary">
              <MessageSquareText
                aria-hidden="true"
                className="size-3.5 shrink-0 text-focus"
                strokeWidth={1.85}
              />
              <span className="truncate">
                {t('conversation.conversation_attachment.preview_title', { title: previewTitle })}
              </span>
              {!previewItem.isCurrentProject ? (
                <span className="max-w-28 shrink-0 truncate rounded-[5px] border border-border bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-secondary">
                  {previewItem.projectName}
                </span>
              ) : null}
              {resolvedPreviewState.status === 'available' &&
              resolvedPreviewState.snapshot.truncated ? (
                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-border bg-surface-muted px-1.5 font-mono text-[10px] font-semibold text-tertiary">
                  {t('conversation.conversation_attachment.truncated_badge')}
                </span>
              ) : null}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {onOpenSession ? (
                <button
                  type="button"
                  className="inline-flex cursor-pointer items-center gap-1 text-caption font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  onClick={() => {
                    setPreviewSessionId(undefined)
                    onOpenSession(previewItem.sessionId, previewItem.projectId)
                  }}
                >
                  <span>{t('conversation.conversation_attachment.open_session')}</span>
                  <ExternalLink aria-hidden="true" className="size-3" strokeWidth={1.85} />
                </button>
              ) : null}
              <button
                type="button"
                aria-label={t('common.close')}
                className="grid size-5 cursor-pointer place-items-center rounded text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                onClick={() => {
                  const closingId = previewItem.sessionId
                  setPreviewSessionId(undefined)
                  restoreConversationChipFocus(containerRef.current, closingId)
                }}
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={2} />
              </button>
            </span>
          </div>
          <ScrollArea
            axis="y"
            inset="compact"
            className="max-h-48 bg-surface px-3 py-2.5"
            viewportClassName="text-caption"
          >
            {resolvedPreviewState.status === 'loading' ? (
              <span className="inline-flex items-center gap-1.5 text-tertiary">
                <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                {t('conversation.conversation_attachment.preview_loading')}
              </span>
            ) : resolvedPreviewState.status === 'unavailable' ? (
              <span className="text-tertiary">
                {t('conversation.conversation_attachment.preview_unavailable')}
              </span>
            ) : (
              <ConversationSnapshotExcerptBody snapshot={resolvedPreviewState.snapshot} />
            )}
          </ScrollArea>
        </section>
      ) : null}

      <div
        className={embedded ? 'contents' : 'flex w-full flex-wrap items-center gap-1.5 px-2 pt-1'}
        aria-label={t('conversation.conversation_attachment.chips_aria')}
        data-pact-conversation-chips
      >
        {attachments.map((item) => {
          const title = resolveDisplayTitle(item.title, item.titlePlaceholderKind, t)
          const isPreviewActive = activePreviewId === item.sessionId
          return (
            <div
              key={item.sessionId}
              data-pact-conversation-chip={item.sessionId}
              className={`inline-flex h-[26px] max-w-full items-center gap-1 rounded-lg border pl-2 pr-1 text-caption transition-colors ${
                isPreviewActive
                  ? 'border-focus bg-surface-muted ring-2 ring-focus/20'
                  : 'border-border-strong bg-surface-muted text-primary'
              }`}
            >
              <button
                type="button"
                className="inline-flex h-full min-w-0 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-focus"
                aria-expanded={isPreviewActive}
                aria-label={t('conversation.conversation_attachment.preview_aria', { title })}
                title={title}
                onClick={() =>
                  setPreviewSessionId((curr) =>
                    curr === item.sessionId ? undefined : item.sessionId,
                  )
                }
              >
                <MessageSquareText
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-focus"
                  strokeWidth={1.85}
                />
                <span className="max-w-[180px] truncate font-medium text-primary">{title}</span>
                {!item.isCurrentProject ? (
                  <span className="max-w-[110px] shrink-0 truncate rounded-[5px] border border-border bg-surface-raised px-1.5 py-0.5 text-[10px] font-medium leading-none text-secondary">
                    {item.projectName}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                disabled={disabled}
                aria-label={t('conversation.conversation_attachment.remove_aria', { title })}
                className="grid size-[18px] shrink-0 cursor-pointer place-items-center rounded text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
                onClick={(event) => {
                  event.stopPropagation()
                  if (previewSessionId === item.sessionId) setPreviewSessionId(undefined)
                  onRemove(item.sessionId)
                }}
              >
                <X aria-hidden="true" className="size-3" strokeWidth={2} />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function SentConversationAttachmentCards({
  attachments,
  hasBodyText,
  onOpenSession,
}: {
  attachments: readonly ConversationAttachmentSnapshot[]
  hasBodyText: boolean
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())

  if (!attachments.length) return null

  const toggle = (key: string): void => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div
      className={`flex flex-col gap-1.5 ${hasBodyText ? 'mb-2' : ''}`}
      data-pact-sent-conversation-cards
    >
      {attachments.map((snap, index) => {
        const key = `${snap.sessionId}:${index}`
        const open = expandedIds.has(key)
        const displayTitle = resolveDisplayTitle(snap.title, snap.titlePlaceholderKind, t)
        const countLabel = t('conversation.conversation_attachment.included_of_total', {
          included: snap.includedMessageCount,
          total: snap.messageCount,
        })

        return (
          <div
            key={key}
            data-pact-sent-conversation-card={snap.sessionId}
            className="overflow-hidden rounded-[10px] border border-border-strong bg-surface-raised/65"
          >
            <div className="flex items-center gap-1 pr-1.5">
              <button
                type="button"
                aria-expanded={open}
                aria-label={t('conversation.conversation_attachment.toggle_aria', {
                  title: displayTitle,
                })}
                className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus"
                onClick={() => toggle(key)}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span aria-hidden="true" className="inline-flex shrink-0 text-tertiary">
                    {open ? (
                      <ChevronDown className="size-3.5" strokeWidth={1.9} />
                    ) : (
                      <ChevronRight className="size-3.5" strokeWidth={1.9} />
                    )}
                  </span>
                  <MessageSquareText
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-focus"
                    strokeWidth={1.85}
                  />
                  <span className="min-w-0 truncate font-medium text-primary">{displayTitle}</span>
                  {!snap.isCurrentProject ? (
                    <span className="hidden max-w-28 shrink-0 truncate rounded border border-border bg-surface-muted px-1.5 py-0.5 text-[10px] text-secondary sm:inline-block">
                      {snap.projectName}
                    </span>
                  ) : null}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5">
                  {snap.plan ? (
                    <span className="rounded border border-border bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                      {t('conversation.conversation_attachment.plan_badge', {
                        version: snap.plan.version,
                      })}
                    </span>
                  ) : null}
                  {snap.truncated ? (
                    <span className="rounded border border-border bg-surface-muted px-1 py-0.5 font-mono text-[10px] text-tertiary">
                      {t('conversation.conversation_attachment.truncated_badge')}
                    </span>
                  ) : null}
                  <span className="font-mono text-[11px] text-tertiary tabular-nums">
                    {countLabel}
                  </span>
                </span>
              </button>
              {onOpenSession ? (
                <button
                  type="button"
                  aria-label={`${t('conversation.conversation_attachment.open_session')}: ${displayTitle}`}
                  title={t('conversation.conversation_attachment.open_session')}
                  className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-secondary hover:bg-row-hover hover:text-focus focus-visible:outline-2 focus-visible:outline-focus"
                  onClick={(event) => {
                    event.stopPropagation()
                    onOpenSession(snap.sessionId, snap.projectId)
                  }}
                >
                  <ExternalLink aria-hidden="true" className="size-3" strokeWidth={1.9} />
                </button>
              ) : null}
            </div>
            {open ? (
              <ScrollArea
                axis="y"
                inset="compact"
                data-pact-sent-conversation-body={snap.sessionId}
                className="max-h-48 border-t border-border bg-surface px-2.5 py-2"
                viewportClassName="text-caption"
              >
                <ConversationSnapshotExcerptBody snapshot={snap} />
              </ScrollArea>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
