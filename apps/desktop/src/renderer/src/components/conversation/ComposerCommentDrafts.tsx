import { CornerUpLeft, MessageSquarePlus, X } from 'lucide-react'

import type { AnchoredComment, CollaborationSession, CommentAnchor } from '@pact/contracts'

import type { ConversationHistoryControls } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { commentSourceLabel } from './conversation-view-helpers'

export interface CommentEditorState {
  commentId?: string
  draftId: string
  anchor: CommentAnchor
  quote: string
  body: string
}

export function CommentEditorCard({
  editor,
  session,
  textareaRef,
  recoveryLocked,
  disabled,
  saving,
  onChange,
  onSave,
  onClose,
}: {
  editor: CommentEditorState
  session: Pick<CollaborationSession, 'id' | 'parentSessionId'>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  recoveryLocked: boolean
  disabled: boolean
  saving: boolean
  onChange: (next: CommentEditorState) => void
  onSave: () => Promise<void>
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <section
      className="rounded-2xl border border-border bg-surface-raised p-3 shadow-sheet"
      aria-labelledby="comment-editor-title"
      data-pact-comment-editor
    >
      <header className="flex items-start justify-between gap-group">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-control bg-status-info-muted text-status-info-foreground">
            <MessageSquarePlus aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <h2 id="comment-editor-title" className="text-caption font-medium text-primary">
              {editor.commentId
                ? t('conversation.comment_editor.edit_title')
                : t('conversation.comment_editor.new_title')}
            </h2>
            <p
              className="mt-0.5 line-clamp-2 text-caption leading-relaxed text-secondary"
              title={editor.quote}
            >
              {commentSourceLabel(editor.anchor, session, t)} · “{editor.quote}”
            </p>
            {editor.anchor.type === 'unavailable' ? (
              <p className="mt-1 text-caption text-secondary">{editor.anchor.reason}</p>
            ) : null}
          </div>
        </div>
        <button
          className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          type="button"
          aria-label={t('conversation.comment_editor.close_aria')}
          title={t('common.close')}
          disabled={recoveryLocked}
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </header>
      <div className="mt-2 flex items-end gap-2 rounded-xl bg-surface-muted p-2 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus">
        <textarea
          ref={textareaRef}
          className="field-sizing-content min-h-12 max-h-40 min-w-0 flex-1 resize-none bg-transparent px-1 py-1 text-composer leading-[1.58] text-primary outline-none placeholder:text-tertiary"
          value={editor.body}
          placeholder={t('file.comment.placeholder')}
          aria-label={t('conversation.comment_editor.comment_aria')}
          disabled={recoveryLocked}
          onChange={(event) => onChange({ ...editor, body: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Escape') onClose()
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void onSave()
            }
          }}
        />
        <button
          className="pact-pressable h-8 shrink-0 cursor-pointer rounded-xl bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-default disabled:opacity-40"
          type="button"
          disabled={!editor.body.trim() || disabled || saving}
          onClick={() => void onSave()}
        >
          {editor.commentId
            ? saving
              ? t('common.saving')
              : t('file.comment.save')
            : saving
              ? t('conversation.comment_editor.adding')
              : t('file.comment.add')}
        </button>
      </div>
      <p className="mt-2.5 px-1 text-caption text-tertiary">
        {editor.commentId
          ? t('file.comment.shortcut_hint')
          : t('conversation.comment_editor.add_shortcut')}
      </p>
    </section>
  )
}

export function CommentDraftChips({
  draftComments,
  session,
  history,
  recoveryLocked,
  disabled,
  onEditComment,
  onOpenComment,
  onRemoveCommentDraft,
}: {
  draftComments: readonly AnchoredComment[]
  session: Pick<CollaborationSession, 'id' | 'parentSessionId'>
  history: ConversationHistoryControls
  recoveryLocked: boolean
  disabled: boolean
  onEditComment: (comment: AnchoredComment) => void
  onOpenComment: (comment: AnchoredComment) => void
  onRemoveCommentDraft: (commentId: string) => Promise<boolean>
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {draftComments.length > 0 ? (
        <ScrollArea
          axis="y"
          inset="compact"
          className="max-h-20 w-full px-2 pt-1"
          viewportClassName="flex flex-wrap gap-1.5"
          aria-label={t('conversation.comment_editor.drafts_aria')}
        >
          {draftComments.map((comment) => {
            const collapsedQuote = comment.anchor.quote.replace(/\s+/gu, ' ').trim()
            const draftLabel =
              comment.body.trim() ||
              (collapsedQuote
                ? `“${collapsedQuote}”`
                : t('conversation.comment_editor.quoted_selection'))
            return (
              <span
                key={comment.id}
                className={`inline-flex max-w-64 items-center gap-1 rounded-pill bg-status-info-muted px-2.5 py-1 text-caption text-status-info-foreground ${recoveryLocked ? 'opacity-55' : ''}`}
              >
                <button
                  className="cursor-pointer truncate text-left"
                  type="button"
                  title={
                    comment.anchor.type === 'unavailable'
                      ? `${comment.anchor.reason}${comment.body ? `\n${comment.body}` : ''}`
                      : comment.body.trim() || comment.anchor.quote
                  }
                  disabled={recoveryLocked}
                  onClick={() => onEditComment(comment)}
                >
                  {commentSourceLabel(comment.anchor, session, t)} · {draftLabel}
                </button>
                {comment.anchor.type !== 'unavailable' ? (
                  <button
                    type="button"
                    aria-label={t('conversation.comment_editor.return_source_aria')}
                    title={t('conversation.comment_editor.return_source_title')}
                    disabled={recoveryLocked}
                    onClick={() => onOpenComment(comment)}
                    className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-control hover:bg-status-info/15 focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <CornerUpLeft aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  </button>
                ) : null}
                <button
                  className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-status-info/15"
                  type="button"
                  aria-label={t('conversation.comment_editor.remove_draft_aria')}
                  disabled={disabled}
                  onClick={() => void onRemoveCommentDraft(comment.id)}
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              </span>
            )
          })}
        </ScrollArea>
      ) : null}
      {history.draftPage?.hasMore || history.draftPage?.hasEarlier ? (
        <div
          aria-label={t('conversation.comment_editor.draft_pages_aria')}
          className="flex gap-2 px-2 text-caption text-secondary"
        >
          {history.draftPage.hasEarlier ? (
            <button
              type="button"
              disabled={history.draftsLoading}
              onClick={history.firstDraftPage}
              className="min-h-7 cursor-pointer rounded-control px-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
            >
              {t('conversation.comment_editor.first_drafts')}
            </button>
          ) : null}
          {history.draftPage.hasMore ? (
            <button
              type="button"
              disabled={history.draftsLoading}
              onClick={history.loadMoreDrafts}
              className="min-h-7 cursor-pointer rounded-control px-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
            >
              {t('conversation.comment_editor.more_drafts')}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
