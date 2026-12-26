import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import type { AnchoredComment } from '@pact/contracts'

import type { PlanTextSelection, ReportTextSelection } from './CollaborationReview'
import type { CommentEditorState } from './ComposerIsland'
import type { ConversationViewProjection } from './conversation-window'
import type { ConversationFlow, ConversationHistoryControls } from './useConversation'

import { MESSAGE_ANCHOR_TEXT_BASIS } from '../../../../shared/message-anchor-text'
import { sha256Hex } from './conversation-view-helpers'
import { commentDraftSaveSucceeded } from './useConversation'

interface CommentMessageInteractionRefValue {
  snapshot: ConversationViewProjection | undefined
  messageMeta: NonNullable<ConversationHistoryControls['window']>['messageMeta'] | undefined
}

export interface UseConversationCommentComposerOptions {
  sessionId: string
  visible: boolean
  planPanelExpanded: boolean
  recoveryLocked: boolean
  disabled: boolean
  messageInteractionRef: React.RefObject<CommentMessageInteractionRefValue>
  onSaveCommentDraft: ConversationFlow['saveCommentDraft']
}

export function useConversationCommentComposer({
  sessionId,
  visible,
  planPanelExpanded,
  recoveryLocked,
  disabled,
  messageInteractionRef,
  onSaveCommentDraft,
}: UseConversationCommentComposerOptions) {
  const [commentEditor, setCommentEditor] = useState<CommentEditorState | undefined>(undefined)
  const [savingComment, setSavingComment] = useState(false)
  const pendingCommentSave = useRef<CommentEditorState | undefined>(undefined)
  const commentTextareaRef = useRef<HTMLTextAreaElement>(null)
  const commentFocusRef = useRef<{ visible: boolean; cancel?: () => void }>({ visible })

  const commentFocusKey = commentEditor
    ? `${commentEditor.draftId}:${planPanelExpanded ? 'expanded' : 'inline'}`
    : undefined

  useLayoutEffect(() => {
    commentFocusRef.current.visible = visible
    if (!visible) commentFocusRef.current.cancel?.()
  }, [visible])

  useLayoutEffect(() => {
    const textarea = commentTextareaRef.current
    if (
      !commentFocusKey ||
      !commentFocusRef.current.visible ||
      !textarea ||
      document.activeElement === textarea
    )
      return undefined
    const origin = document.activeElement
    let active = true
    let frame: number | undefined
    const detach = (): void => {
      document.removeEventListener('focusin', cancel, true)
      window.removeEventListener('blur', cancel)
      if (commentFocusRef.current.cancel === cancel) delete commentFocusRef.current.cancel
    }
    const cancel = (): void => {
      active = false
      detach()
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
    }
    commentFocusRef.current.cancel = cancel
    document.addEventListener('focusin', cancel, true)
    window.addEventListener('blur', cancel)
    frame = requestAnimationFrame(() => {
      if (!active) return
      active = false
      frame = undefined
      detach()
      if (
        commentTextareaRef.current !== textarea ||
        !commentFocusRef.current.visible ||
        !textarea.isConnected ||
        textarea.disabled ||
        textarea.readOnly ||
        document.activeElement !== origin ||
        textarea.closest('[inert], [hidden], [aria-hidden="true"]')
      )
        return
      for (let element: HTMLElement | null = textarea; element; element = element.parentElement) {
        const style = getComputedStyle(element)
        if (style.display === 'none' || style.visibility === 'hidden') return
      }
      textarea.focus()
      if (document.activeElement === textarea)
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
    return cancel
  }, [commentFocusKey])

  const createMessageComment = useCallback(
    async (selection: {
      messageId: string
      startOffset: number
      endOffset: number
      quote: string
    }): Promise<void> => {
      const { snapshot: current, messageMeta } = messageInteractionRef.current
      if (recoveryLocked) return
      const message = current?.messages.find((candidate) => candidate.id === selection.messageId)
      if (!message || messageMeta?.[message.id]?.oversized) return
      const contentHash = await sha256Hex(message.content)
      setCommentEditor({
        draftId: crypto.randomUUID(),
        anchor: {
          type: 'message',
          messageId: selection.messageId,
          contentHash,
          textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
          startOffset: selection.startOffset,
          endOffset: selection.endOffset,
          quote: selection.quote,
        },
        quote: selection.quote,
        body: '',
      })
    },
    [messageInteractionRef, recoveryLocked],
  )

  const handleCreateMessageComment = useCallback(
    (selection: Parameters<typeof createMessageComment>[0]): void => {
      void createMessageComment(selection)
    },
    [createMessageComment],
  )

  const handleCreatePlanComment = useCallback(
    (selection: PlanTextSelection | ReportTextSelection): void => {
      const ownerSessionId = sessionId
      const current = messageInteractionRef.current
      if (recoveryLocked || current.snapshot?.session.id !== ownerSessionId) return
      void (
        selection.contentHash
          ? Promise.resolve(selection.contentHash)
          : sha256Hex(selection.content)
      ).then((contentHash) => {
        if (messageInteractionRef.current.snapshot?.session.id !== ownerSessionId) return undefined
        setCommentEditor({
          draftId: crypto.randomUUID(),
          anchor: {
            type: 'message',
            messageId: selection.messageId,
            ...('plan' in selection ? { plan: selection.plan } : { report: selection.report }),
            contentHash,
            textBasis: selection.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
            startOffset: selection.startOffset,
            endOffset: selection.endOffset,
            quote: selection.quote,
          },
          quote: selection.quote,
          body: '',
        })
        return undefined
      })
    },
    [messageInteractionRef, sessionId, recoveryLocked],
  )

  const saveComment = async (): Promise<void> => {
    if (!commentEditor?.body.trim() || disabled || savingComment) return
    const submitted =
      pendingCommentSave.current?.draftId === commentEditor.draftId
        ? pendingCommentSave.current
        : commentEditor
    pendingCommentSave.current = submitted
    const requestedSessionId = sessionId
    setSavingComment(true)
    try {
      const saveInput = submitted.commentId
        ? {
            mode: 'edit' as const,
            requestId: submitted.draftId,
            sessionId,
            commentId: submitted.commentId,
            body: submitted.body,
          }
        : submitted.anchor.type === 'unavailable' || submitted.anchor.type === 'cutoff_message'
          ? undefined
          : {
              mode: 'create' as const,
              requestId: submitted.draftId,
              sessionId,
              commentId: submitted.draftId,
              body: submitted.body,
              anchor: submitted.anchor,
            }
      if (!saveInput) return
      const saved = await onSaveCommentDraft(saveInput)
      if (
        typeof saved === 'object' &&
        requestedSessionId === messageInteractionRef.current.snapshot?.session.id
      ) {
        pendingCommentSave.current = undefined
        setCommentEditor((current) =>
          current?.draftId === submitted.draftId
            ? { ...current, draftId: crypto.randomUUID() }
            : current,
        )
      } else if (
        commentDraftSaveSucceeded(saved) &&
        requestedSessionId === messageInteractionRef.current.snapshot?.session.id
      ) {
        pendingCommentSave.current = undefined
        setCommentEditor((current) =>
          current?.draftId === submitted.draftId
            ? current.body === submitted.body
              ? undefined
              : {
                  ...current,
                  draftId: crypto.randomUUID(),
                  commentId:
                    typeof saved === 'string' ? saved : (submitted.commentId ?? submitted.draftId),
                }
            : current,
        )
      }
    } finally {
      setSavingComment(false)
    }
  }

  const editDraftComment = (comment: AnchoredComment): void => {
    setCommentEditor({
      commentId: comment.id,
      draftId: crypto.randomUUID(),
      anchor: comment.anchor,
      quote: comment.anchor.quote,
      body: comment.body,
    })
  }

  return {
    commentEditor,
    setCommentEditor,
    savingComment,
    commentTextareaRef,
    handleCreateMessageComment,
    handleCreatePlanComment,
    saveComment,
    editDraftComment,
  }
}
