import type {
  AnchoredComment,
  AppError,
  CollaborationDecisionQuestions,
  CollaborationSession,
  ConversationAttachmentDraft,
  ConversationGetInput,
  ConversationPage,
  ConversationPatch,
  ConversationSendInput,
  ConversationStopInput,
  NativeInputValues,
  NativePermissionRequest,
  RemoteFailure,
  RevokeDelegationPolicyInput,
  RpcResult,
  RuntimeAgentId,
  SessionCatalogChange,
  SessionRoleDelegationRespondInput,
  ComposerSkillSelection,
  TerminalAttachmentDraft,
  TitlePlaceholderKind,
} from '@pact/contracts'

import {
  CONVERSATION_EXPAND_BYTES,
  CONVERSATION_PAGE_ITEMS,
  NATIVE_PERMISSION_TIMEOUT_MS,
} from '@pact/contracts'

import type { ComposerMention } from './composer-document'
import type { DraftImage } from './image-client'

import { isRemoteConnectionFailure, unwrapRpcResult } from '../../rpc-result'
import {
  activitySegmentKey,
  collectActiveProtectedSegmentKeys,
  collectRetainedActivityRunIds,
  getValidHydratedRunMessage,
  isRunResponseComplete,
  MAX_RESIDENT_ACTIVITY_SEGMENTS,
  mergeSentComments,
  nativeInputRequests,
  pruneResidentActivityState,
  withCommentError,
  type ActivityBodySource,
  type ConversationViewProjection,
  type ConversationWindow,
  type ExpandedActivityBody,
  type LoadMoreActivityBody,
  type ResidentActivitySegment,
} from './conversation-window'

export interface DecisionReplyContext {
  reference: NonNullable<ConversationSendInput['replyToDecision']>
  questions: CollaborationDecisionQuestions
}
export interface DecisionAnswerDraft extends DecisionReplyContext {
  originalReply?: string | undefined
  answers: Record<string, { optionIds: string[]; text: string }>
}
export const sameDecision = (
  left: DecisionReplyContext['reference'] | undefined,
  right: DecisionReplyContext['reference'] | undefined,
): boolean => JSON.stringify(left) === JSON.stringify(right)
export const hasDecisionAnswers = (draft: DecisionAnswerDraft | undefined): boolean =>
  Boolean(
    draft &&
    (draft.originalReply?.trim() ||
      Object.values(draft.answers).some((answer) => answer.optionIds.length || answer.text.trim())),
  )
const decisionAnswerMarkdownText = (text: string) => text.replace(/[\\`*_[\]<>]/gu, '\\$&')

export function formatDecisionAnswers(draft: DecisionAnswerDraft): string {
  if (!draft.questions.length) return draft.originalReply?.trim() ?? ''
  return draft.questions
    .flatMap((question, index) => {
      const answer = draft.answers[question.id]
      if (!answer || (!answer.optionIds.length && !answer.text.trim())) return []
      const choices =
        question.options?.filter((option) => answer.optionIds.includes(option.id)) ?? []
      return [
        [
          `**${index + 1}. ${decisionAnswerMarkdownText(question.prompt)}**`,
          '',
          '**Your answer:**',
          '',
          ...choices.map(
            (option) =>
              `- ${decisionAnswerMarkdownText(option.label)}${option.description ? ` — ${decisionAnswerMarkdownText(option.description)}` : ''}`,
          ),
          ...(answer.text.trim() ? ['', decisionAnswerMarkdownText(answer.text.trim())] : []),
        ].join('\n'),
      ]
    })
    .join('\n\n')
}

export interface ConversationHistoryControls {
  decisionDraft?: DecisionAnswerDraft | undefined
  setDecisionDraft?: ((draft: DecisionAnswerDraft) => boolean) | undefined
  clearDecisionDraft?: ((keepInMessage: boolean) => boolean) | undefined
  queueActions?: {
    pending: boolean
    steer: () => Promise<boolean>
    remove: () => Promise<boolean>
    returnToComposer: () => Promise<boolean>
    restoreReturned: () => Promise<boolean>
    resume: () => Promise<boolean>
    setEnabled: (enabled: boolean) => Promise<boolean>
  }
  admitComposerEdit?: ((nextChars: number) => boolean) | undefined
  restoringInput?: boolean
  restoreReturnedInput?: () => Promise<boolean>
  discardReturnedInput?: () => Promise<boolean>
  protectReading: (messageId: string | undefined) => void
  readingPositionLost: boolean
  readError?: string | undefined
  readErrorRemoteFailure?: RemoteFailure | undefined
  retryRead: () => void
  recoverAfterRemoteReconnect?: (() => void) | undefined
  window?: ConversationWindow | undefined
  loadingPage: boolean
  gapRecoveryPending: boolean
  loadingActivityKey?: string | undefined
  draftLimitExceeded: boolean
  draftPage?: { hasMore: boolean; hasEarlier: boolean } | undefined
  loadMoreDrafts?: (() => void) | undefined
  firstDraftPage?: (() => void) | undefined
  draftsLoading: boolean
  draftError: boolean
  retryDrafts: () => void
  retryComments: () => void
  cachePatch?: ((patch: ConversationPatch) => void) | undefined
  commentPages?: Record<string, { hasMore: boolean; hasEarlier: boolean }> | undefined
  loadingCommentsFor?: string | undefined
  loadCommentPage?: ((messageId: string, first?: boolean) => void) | undefined
  oversizedActivities: ConversationWindow['activityMeta']
  pageError?: string | undefined
  pageErrorKey?: string | undefined
  pageErrorRemoteFailure?: RemoteFailure | undefined
  activityError?:
    | {
        key: string
        runId: string
        segmentOrdinal: number
        message: string
        messageKey?: string | undefined
      }
    | undefined
  loadOlder: () => Promise<void>
  loadNewer?: (() => Promise<void>) | undefined
  loadLatest: () => Promise<void>
  recoverLatest?: (() => Promise<void>) | undefined
  recoverFromGap: (messageId: string) => Promise<void>
  historyResyncToken: number
  removedMessageSequences?: ReadonlyMap<string, number> | undefined
  removedMessagesVersion?: number | undefined
  ensureMessage: (
    messageId: string,
    options?: { readonly historicalSource?: boolean },
  ) => Promise<void>
  explicitAroundTargetId?: string | undefined
  failedExplicitAroundTargetId?: string | undefined
  cancelNavigation?: ((options?: CancelNavigationOptions) => void) | undefined
  loadActivities: (runId: string, segmentOrdinal?: number, automatic?: boolean) => Promise<void>
  setActivityReading?:
    | ((runId: string, reading: boolean, segmentOrdinal?: number) => void)
    | undefined
  loadRunArtifacts: (
    userMessageId: string,
    agentId: RuntimeAgentId,
    before?: { createdAt: string; id: string },
    roleId?: string,
  ) => Promise<void>
  closeRunArtifacts: () => void
  loadingArtifacts?: { userMessageId: string; agentId: RuntimeAgentId; roleId?: string } | undefined
  artifactError?:
    | {
        userMessageId: string
        agentId: RuntimeAgentId
        roleId?: string
        message: string
        before?: { createdAt: string; id: string } | undefined
      }
    | undefined
  expandedActivityBody?: ExpandedActivityBody | undefined
  loadMoreActivityBody: LoadMoreActivityBody
  warmRefreshPending?: boolean | undefined
  warmUnverified?: boolean | undefined
  composerConversations?: readonly ComposerConversationAttachmentDraft[] | undefined
  addComposerConversationAttachment?:
    | ((
        attachment: ComposerConversationAttachmentDraft,
        targetSessionId?: string,
      ) => 'added' | 'updated' | 'limit' | 'locked')
    | undefined
  removeComposerConversationAttachment?:
    | ((referencedSessionId: string, targetSessionId?: string) => void)
    | undefined
}

export interface ComposerConversationAttachmentDraft {
  attachmentId?: string | undefined
  sessionId: string
  projectId: string
  projectName: string
  isCurrentProject: boolean
  title: string
  titlePlaceholderKind?: TitlePlaceholderKind | undefined
  leadAgentId: RuntimeAgentId
  updatedAt: string
}

export function toWireConversationAttachmentDraft(
  draft: ComposerConversationAttachmentDraft,
): ConversationAttachmentDraft {
  return { sessionId: draft.sessionId }
}

export interface ComposerTerminalAttachmentDraft extends TerminalAttachmentDraft {
  attachmentId?: string | undefined
  tailStatus?: 'loading' | 'ready' | 'unavailable' | undefined
}

export function toWireTerminalAttachmentDraft(
  draft: ComposerTerminalAttachmentDraft,
): TerminalAttachmentDraft {
  const { tailStatus: _tailStatus, attachmentId: _attachmentId, ...wire } = draft
  return wire
}

export const EMPTY_ACTIVITY_META: ConversationWindow['activityMeta'] = {}
export const EMPTY_COMPOSER_IMAGES: readonly DraftImage[] = []
export const EMPTY_COMPOSER_SKILLS: ComposerSkillSelection[] = []
export const EMPTY_COMPOSER_TERMINALS: readonly ComposerTerminalAttachmentDraft[] = []
export const EMPTY_COMPOSER_CONVERSATIONS: readonly ComposerConversationAttachmentDraft[] = []
export const bodyTextEncoder = new TextEncoder()
const MAX_SENT_COMMENTS = CONVERSATION_PAGE_ITEMS * 3
const MAX_SENT_COMMENT_PAGES = Math.ceil(MAX_SENT_COMMENTS / CONVERSATION_PAGE_ITEMS)
const MAX_SENT_COMMENT_BYTES = 48 * 1024 * 3
export const INITIAL_SYNC_TIMEOUT_MS = 20_000
export const INLINE_INPUT_BYTES = 64 * 1024
const INPUT_UPLOAD_TIMEOUT_MS = 10_000
const INPUT_UPLOAD_CHARS = 8192
export const MAX_PENDING_SYNC_MAIN_SESSIONS = 32

export interface PendingSyncMain {
  operationId: string
  phase: 'preparing' | 'dispatched'
  content: string
  imageIds: string[]
  commentIds: string[]
  skills: ComposerSkillSelection[]
  userInformation?: import('@pact/contracts').UserInformationDeclaration | undefined
  expectedRevision: number
  expectedCommentsRevision: number
  sourceDocument?: ConversationComposerDraft | undefined
  inputId?: string | undefined
  contentSha256?: string | undefined
  inputPreparation?: AbortController | undefined
}

export function sameSyncMainPayload(
  left: PendingSyncMain,
  right: Omit<
    PendingSyncMain,
    'operationId' | 'phase' | 'inputPreparation' | 'inputId' | 'contentSha256' | 'sourceDocument'
  >,
): boolean {
  return (
    left.content === right.content &&
    left.expectedCommentsRevision === right.expectedCommentsRevision &&
    left.imageIds.length === right.imageIds.length &&
    left.imageIds.every((id, index) => id === right.imageIds[index]) &&
    left.commentIds.length === right.commentIds.length &&
    left.commentIds.every((id, index) => id === right.commentIds[index]) &&
    JSON.stringify(left.skills) === JSON.stringify(right.skills) &&
    JSON.stringify(left.userInformation ?? null) === JSON.stringify(right.userInformation ?? null)
  )
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bodyTextEncoder.encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function releasePreparedInput(targetSessionId: string, targetInputId: string): void {
  if (typeof window === 'undefined' || typeof window.pact?.writeConversationInput !== 'function') {
    return
  }
  try {
    void window.pact
      .writeConversationInput({
        type: 'release',
        sessionId: targetSessionId,
        inputId: targetInputId,
      })
      .catch(() => undefined)
  } catch {
    // Ignore teardown errors when the preload bridge is unavailable.
  }
}

/** Uploads oversized conversation text via bounded UTF-16 chunks before submit/sync-back. */
export async function uploadLargeConversationInput(params: {
  sessionId: string
  clientMessageId: string
  content: string
  controller: AbortController
  cancelErrorMessage: string
  startErrorMessage: string
  appendErrorMessage: string
  sealErrorMessage: string
  cancelledCheckErrorMessage: string
  onInputId?: (inputId: string | undefined) => void
  isCurrent?: () => boolean
  canReleasePreparedInput?: () => boolean
}): Promise<string> {
  const { sessionId, clientMessageId, content, controller } = params
  let preparedInputId: string | undefined
  const timeout = window.setTimeout(() => controller.abort(), INPUT_UPLOAD_TIMEOUT_MS)
  const write = (input: Parameters<typeof window.pact.writeConversationInput>[0]) =>
    new Promise<Awaited<ReturnType<typeof window.pact.writeConversationInput>>>(
      (resolve, reject) => {
        const abort = () => reject(new Error(params.cancelErrorMessage))
        controller.signal.addEventListener('abort', abort, { once: true })
        if (controller.signal.aborted) {
          controller.signal.removeEventListener('abort', abort)
          abort()
          return
        }
        if (
          typeof window === 'undefined' ||
          typeof window.pact?.writeConversationInput !== 'function'
        ) {
          controller.signal.removeEventListener('abort', abort)
          reject(new Error(params.cancelErrorMessage))
          return
        }
        void window.pact.writeConversationInput(input).then(
          (reply) => {
            controller.signal.removeEventListener('abort', abort)
            if (controller.signal.aborted) {
              if (
                reply.ok &&
                (!params.canReleasePreparedInput || params.canReleasePreparedInput())
              ) {
                releasePreparedInput(sessionId, reply.value.inputId)
              }
              return undefined
            }
            resolve(reply)
            return undefined
          },
          (writeError: unknown) => {
            controller.signal.removeEventListener('abort', abort)
            reject(writeError)
            return undefined
          },
        )
      },
    )
  try {
    const initial = unwrapRpcResult(await write({ type: 'begin', sessionId, clientMessageId }))
    preparedInputId = initial.inputId
    params.onInputId?.(preparedInputId)
    if (initial.offset !== 0 || initial.sealed) throw new Error(params.startErrorMessage)
    let offset = 0
    while (offset < content.length) {
      let end = Math.min(content.length, offset + INPUT_UPLOAD_CHARS)
      const high = content.charCodeAt(end - 1),
        low = content.charCodeAt(end)
      if (
        end < content.length &&
        high >= 0xd800 &&
        high <= 0xdbff &&
        low >= 0xdc00 &&
        low <= 0xdfff
      )
        end -= 1
      const part: import('@pact/contracts').ConversationInputState = unwrapRpcResult(
        // oxlint-disable-next-line no-await-in-loop -- Each bounded UTF-16 segment follows the acknowledged offset under one deadline.
        await write({
          type: 'append',
          sessionId,
          inputId: preparedInputId,
          offset,
          text: content.slice(offset, end),
        }),
      )
      if (part.inputId !== preparedInputId || part.offset !== end || part.sealed)
        throw new Error(params.appendErrorMessage)
      offset = end
    }
    const sealed = unwrapRpcResult(
      await write({ type: 'seal', sessionId, inputId: preparedInputId }),
    )
    if (
      !sealed.sealed ||
      sealed.inputId !== preparedInputId ||
      sealed.offset !== content.length ||
      sealed.chars !== content.length
    )
      throw new Error(params.sealErrorMessage)
    if (controller.signal.aborted || (params.isCurrent && !params.isCurrent()))
      throw new Error(params.cancelledCheckErrorMessage)
    return preparedInputId
  } catch (error) {
    if (preparedInputId) {
      params.onInputId?.(undefined)
      if (!params.canReleasePreparedInput || params.canReleasePreparedInput()) {
        releasePreparedInput(sessionId, preparedInputId)
      }
    }
    throw error
  } finally {
    window.clearTimeout(timeout)
  }
}

export async function readActivityBody(
  sessionId: string,
  source: ActivityBodySource,
  isCurrent: () => boolean,
  getConversation: (
    input: import('@pact/contracts').ConversationGetInput,
  ) => Promise<import('@pact/contracts').RpcResult<import('@pact/contracts').ConversationPage>> = (
    input,
  ) => window.pact.getConversation(input),
  now: () => number = () => Date.now(),
): Promise<string> {
  if (source.bodyBytes > CONVERSATION_EXPAND_BYTES) {
    throw new Error('This work log entry is too large to expand here.')
  }
  const chunks = [source.preview]
  let offset = source.previewChars
  let loadedBytes = bodyTextEncoder.encode(source.preview).byteLength
  const deadline = now() + 30_000
  for (let pageCount = 0; pageCount < 256; pageCount += 1) {
    if (!isCurrent()) throw new Error('Loading was cancelled.')
    if (now() > deadline) throw new Error('Loading took too long. Try again.')
    const page = unwrapRpcResult(
      // oxlint-disable-next-line eslint/no-await-in-loop -- The next offset comes from this bounded page.
      await getConversation({
        scope: 'activity-body',
        sessionId,
        activityId: source.activityId,
        detailRevision: source.revision,
        offset,
      }),
    )
    if (
      page.scope !== 'activity-body' ||
      page.activityId !== source.activityId ||
      page.detailRevision !== source.revision ||
      page.offset !== offset
    )
      throw new Error('Work log details changed. Try again.')
    if (!isCurrent()) throw new Error('Loading was cancelled.')
    loadedBytes += bodyTextEncoder.encode(page.text).byteLength
    if (loadedBytes > CONVERSATION_EXPAND_BYTES) {
      throw new Error('This work log entry is too large to expand here.')
    }
    chunks.push(page.text)
    if (page.nextOffset === undefined) {
      if (loadedBytes !== source.bodyBytes) {
        throw new Error('Work log details changed while loading. Try again.')
      }
      return chunks.join('')
    }
    if (page.nextOffset <= offset) throw new Error('Couldn’t load the next part of the work log.')
    offset = page.nextOffset
  }
  throw new Error('This work log entry is too long to display in full.')
}

export async function readSentComments(
  sessionId: string,
  messageIds: string[],
  isCurrent: () => boolean,
  getConversation: (
    input: import('@pact/contracts').ConversationGetInput,
  ) => Promise<import('@pact/contracts').RpcResult<import('@pact/contracts').ConversationPage>> = (
    input,
  ) => window.pact.getConversation(input),
  now: () => number = () => Date.now(),
): Promise<{ comments: AnchoredComment[]; hasMore: boolean; cancelled: boolean }> {
  const requested = new Set(messageIds)
  const comments: AnchoredComment[] = []
  const encoder = new TextEncoder()
  const deadline = now() + 10_000
  let afterPosition: number | undefined
  let bytes = 0
  for (let pageCount = 0; pageCount <= MAX_SENT_COMMENT_PAGES; pageCount += 1) {
    if (!isCurrent()) return { comments: [], hasMore: false, cancelled: true }
    if (now() > deadline) throw new Error('Loading comments took too long. Try again.')
    const page = unwrapRpcResult(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Every bounded page supplies the next cursor.
      await getConversation({
        scope: 'comments',
        sessionId,
        messageIds,
        ...(afterPosition === undefined ? {} : { afterPosition }),
      }),
    )
    if (page.scope !== 'comments' || page.sessionId !== sessionId) {
      throw new Error('Couldn’t load comments for this session.')
    }
    if (!isCurrent()) return { comments: [], hasMore: false, cancelled: true }
    for (const comment of page.comments) {
      if (!comment.sentWithMessageId || !requested.has(comment.sentWithMessageId)) {
        throw new Error('Couldn’t match loaded comments to these messages.')
      }
      if (afterPosition !== undefined && comment.position <= afterPosition) {
        throw new Error('Couldn’t load the next page of comments.')
      }
      bytes += encoder.encode(JSON.stringify(comment)).byteLength
      if (comments.length >= MAX_SENT_COMMENTS || bytes > MAX_SENT_COMMENT_BYTES)
        return { comments, hasMore: true, cancelled: false }
      comments.push(comment)
      afterPosition = comment.position
    }
    if (!page.hasMore) return { comments, hasMore: false, cancelled: false }
    if (pageCount === MAX_SENT_COMMENT_PAGES - 1)
      return { comments, hasMore: true, cancelled: false }
    if (page.comments.length === 0) throw new Error('Couldn’t load the next page of comments.')
  }
  throw new Error('Too many comments to display at once.')
}

export async function readDraftComments(
  sessionId: string,
  expectedRevision: number,
  startAfterPosition: number | undefined,
  isCurrent: () => boolean,
  getConversation: (input: ConversationGetInput) => Promise<RpcResult<ConversationPage>>,
  now: () => number = () => Date.now(),
): Promise<{
  readonly drafts: AnchoredComment[]
  readonly hasMore: boolean
  readonly cancelled: boolean
}> {
  const drafts: AnchoredComment[] = []
  let afterPosition = startAfterPosition
  const deadline = now() + 10_000
  for (let pageCount = 0; pageCount < 3; pageCount += 1) {
    if (!isCurrent()) return { drafts: [], hasMore: false, cancelled: true }
    if (now() > deadline) {
      throw new Error('Comment drafts timed out. Try again.')
    }
    const page = unwrapRpcResult(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Every keyset page depends on the previous position.
      await getConversation({
        scope: 'drafts',
        sessionId,
        expectedRevision,
        ...(afterPosition === undefined ? {} : { afterPosition }),
      }),
    )
    if (page.scope !== 'drafts') throw new Error('Unexpected Comment draft page.')
    drafts.push(...page.comments)
    if (!isCurrent()) return { drafts: [], hasMore: false, cancelled: true }
    if (now() > deadline) {
      throw new Error('Comment drafts timed out. Try again.')
    }
    if (!page.hasMore || pageCount === 2) {
      return { drafts, hasMore: page.hasMore, cancelled: false }
    }
    afterPosition = page.comments.at(-1)?.position
    if (afterPosition === undefined) throw new Error('Comment draft page did not advance.')
  }
  throw new Error('Comment drafts exceeded the page limit.')
}

export async function readRunArtifactsPage(params: {
  readonly sessionId: string
  readonly userMessageId: string
  readonly agentId: RuntimeAgentId
  readonly roleId?: string | undefined
  readonly before?: { readonly createdAt: string; readonly id: string } | undefined
  readonly incarnation: string
  readonly signal: AbortSignal
  readonly getConversation: (input: ConversationGetInput) => Promise<RpcResult<ConversationPage>>
  readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void
}): Promise<Extract<ConversationPage, { scope: 'run-artifacts' }>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectCancelled: (() => void) | undefined
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectCancelled = () => reject(new Error('Saved change history loading was cancelled.'))
      params.signal.addEventListener('abort', rejectCancelled, { once: true })
      timer = params.setTimeoutFn(
        () => reject(new Error('Saved change history took too long. Try again.')),
        30_000,
      )
    })
    const page = unwrapRpcResult(
      await Promise.race([
        params.getConversation({
          scope: 'run-artifacts',
          sessionId: params.sessionId,
          userMessageId: params.userMessageId,
          agentId: params.agentId,
          ...(params.roleId ? { roleId: params.roleId } : {}),
          ...(params.before ? { before: params.before } : {}),
          incarnation: params.incarnation,
        }),
        cancelled,
      ]),
    )
    if (
      page.scope !== 'run-artifacts' ||
      page.userMessageId !== params.userMessageId ||
      page.agentId !== params.agentId
    ) {
      throw new Error('Unexpected saved change history.')
    }
    return page
  } finally {
    if (timer !== undefined) params.clearTimeoutFn(timer)
    if (rejectCancelled) params.signal.removeEventListener('abort', rejectCancelled)
  }
}

export function collectActiveActivityTargets(
  candidateRuns: readonly ConversationViewProjection['runs'][number][],
  latestRun: ConversationViewProjection['runs'][number] | undefined,
): {
  readonly targets: ReadonlyArray<{
    readonly runId: string
    readonly segmentOrdinal: number
    readonly key: string
  }>
  readonly seenKeys: ReadonlySet<string>
} {
  const targets: Array<{ runId: string; segmentOrdinal: number; key: string }> = []
  const seenKeys = new Set<string>()
  const addActiveRun = (
    candidate: ConversationViewProjection['runs'][number] | undefined,
  ): void => {
    if (!candidate || !['starting', 'running', 'recovering'].includes(candidate.status)) return
    const segmentOrdinal = candidate.steerSummary?.activeSegmentOrdinal ?? 0
    const segKey = activitySegmentKey(candidate.id, segmentOrdinal)
    if (seenKeys.has(segKey) || targets.length >= MAX_RESIDENT_ACTIVITY_SEGMENTS) return
    seenKeys.add(segKey)
    targets.push({ runId: candidate.id, segmentOrdinal, key: segKey })
  }
  addActiveRun(latestRun)
  for (const candidate of candidateRuns) addActiveRun(candidate)
  return { targets, seenKeys }
}

export function applyActivityReadingWindowUpdate(params: {
  readonly current: ConversationWindow
  readonly runId: string
  readonly segmentOrdinal: number
  readonly reading: boolean
  readonly automatic: boolean
}): {
  readonly key: string
  readonly nextWindow: ConversationWindow
  readonly clearError: boolean
} {
  const { current, runId, segmentOrdinal, reading, automatic } = params
  const key = activitySegmentKey(runId, segmentOrdinal)
  const existing = current.activitySegments[key]
  const activeKeys = collectActiveProtectedSegmentKeys(current.view.runs, current.latestRun)
  const nextSegments: Record<string, ResidentActivitySegment> = { ...current.activitySegments }
  let clock = current.activitySegmentClock
  let clearError = false
  if (!reading && !automatic) {
    if (activeKeys.has(key) && existing) {
      nextSegments[key] = { ...existing, manual: undefined }
    } else {
      delete nextSegments[key]
    }
    clearError = true
  } else {
    clock += 1
    nextSegments[key] = {
      key,
      runId,
      segmentOrdinal,
      manual: reading || (automatic && existing?.manual) ? true : undefined,
      truncated: existing?.truncated ?? false,
      observation: existing?.observation ?? current.view.observation,
      lastUsedAt: clock,
    }
  }
  const retainedRunIds = collectRetainedActivityRunIds(
    current.view.runs,
    current.view.fanoutBatches,
  )
  const pruned = pruneResidentActivityState({
    activities: current.view.activities,
    activityMeta: current.activityMeta,
    activityBodyResync: current.activityBodyResync,
    activitySegments: nextSegments,
    retainedRunIds,
    protectedSegmentKey: reading ? key : undefined,
    protectedSegmentKeys: activeKeys,
  })
  return {
    key,
    clearError,
    nextWindow: {
      ...current,
      view: { ...current.view, activities: pruned.activities },
      activityMeta: pruned.activityMeta,
      activityBodyResync: pruned.activityBodyResync,
      activitySegments: pruned.activitySegments,
      activitySegmentClock: clock,
    },
  }
}

export function needsRunOrReportHydration(window: ConversationWindow, runId: string): boolean {
  const run = window.view.runs.find((candidate) => candidate.id === runId)
  if (!run)
    return collectRetainedActivityRunIds(window.view.runs, window.view.fanoutBatches).has(runId)
  if (!run.responseMessageId) return false
  return (
    !window.view.messages.some((message) => message.id === run.responseMessageId) &&
    !getValidHydratedRunMessage(window, run)
  )
}

export function prunePendingHydrationSet(
  pending: Set<string>,
  retainedRunIds: ReadonlySet<string>,
): void {
  for (const id of pending) {
    if (!retainedRunIds.has(id)) pending.delete(id)
  }
}

export function reconcilePendingActivityLoads(params: {
  readonly next: ConversationWindow
  readonly pendingHydrationRunIds: Set<string>
  readonly pendingActivityLoads: ReadonlyArray<{
    readonly key: string
    readonly runId: string
    readonly segmentOrdinal: number
    readonly automatic: boolean
  }>
  readonly activityInFlight: string | undefined
  readonly activityError:
    | {
        key: string
        runId: string
        segmentOrdinal: number
        message: string
        messageKey?: string | undefined
      }
    | undefined
}): {
  readonly invalidateInFlight: boolean
  readonly nextPendingLoads: Array<{
    readonly key: string
    readonly runId: string
    readonly segmentOrdinal: number
    readonly automatic: boolean
  }>
  readonly clearError: boolean
} {
  const retained = collectRetainedActivityRunIds(
    params.next.view.runs,
    params.next.view.fanoutBatches,
  )
  prunePendingHydrationSet(params.pendingHydrationRunIds, retained)
  const owned = (key: string, runId: string) =>
    (Boolean(params.next.activitySegments[key]) || params.pendingHydrationRunIds.has(runId)) &&
    retained.has(runId)
  const inFlightRunId = params.activityInFlight?.split(':')[0] ?? ''
  const invalidateInFlight = Boolean(
    params.activityInFlight && !owned(params.activityInFlight, inFlightRunId),
  )
  const nextPendingLoads = params.pendingActivityLoads.filter((entry) =>
    owned(entry.key, entry.runId),
  )
  const clearError = Boolean(
    params.activityError && !owned(params.activityError.key, params.activityError.runId),
  )
  return { invalidateInFlight, nextPendingLoads, clearError }
}

export function updatePendingHydrationOnReadingChange(
  pending: Set<string>,
  window: ConversationWindow,
  runId: string,
  reading: boolean,
  automatic: boolean,
): boolean {
  if (!reading && !automatic) {
    pending.delete(runId)
    return true
  }
  if (reading && !automatic && needsRunOrReportHydration(window, runId)) {
    if (pending.size >= 8 && !pending.has(runId)) {
      const oldest = pending.values().next().value
      if (oldest) pending.delete(oldest)
    }
    pending.add(runId)
  }
  return false
}

export function takeNextPendingActivityLoad(
  queue: Array<{
    readonly key: string
    readonly runId: string
    readonly segmentOrdinal: number
    readonly automatic: boolean
  }>,
  window: ConversationWindow,
  pendingHydrationRunIds: Set<string>,
):
  | { readonly runId: string; readonly segmentOrdinal: number; readonly automatic: boolean }
  | undefined {
  const retained = collectRetainedActivityRunIds(window.view.runs, window.view.fanoutBatches)
  prunePendingHydrationSet(pendingHydrationRunIds, retained)
  while (queue.length > 0) {
    const next = queue.shift()!
    const resident = window.activitySegments[next.key]
    const hydrating = pendingHydrationRunIds.has(next.runId)
    if ((!resident && !hydrating) || !retained.has(next.runId)) continue
    return {
      runId: next.runId,
      segmentOrdinal: next.segmentOrdinal,
      automatic: hydrating ? false : !resident?.manual,
    }
  }
  return undefined
}

export function clearCompletedManualActivitySegments(
  previousWindow: ConversationWindow | undefined,
  next: ConversationWindow,
): { readonly window: ConversationWindow; readonly clearedAny: boolean } {
  if (!previousWindow || previousWindow.view.sessionId !== next.view.sessionId) {
    return { window: next, clearedAny: false }
  }
  let updatedSegments: Record<string, ResidentActivitySegment> | undefined
  for (const [key, seg] of Object.entries(next.activitySegments)) {
    if (!seg.manual) continue
    const previousRun = previousWindow.view.runs.find((run) => run.id === seg.runId)
    const nextRun = next.view.runs.find((run) => run.id === seg.runId)
    if (previousRun && !isRunResponseComplete(previousRun) && isRunResponseComplete(nextRun)) {
      // Completion ends live reading intent once; a later explicit expansion stays pinned.
      updatedSegments ??= { ...next.activitySegments }
      updatedSegments[key] = { ...seg, manual: undefined }
    }
  }
  return updatedSegments
    ? { window: { ...next, activitySegments: updatedSegments }, clearedAny: true }
    : { window: next, clearedAny: false }
}

export function resolveReadablePatchAssistantSequence(
  resident: ConversationWindow | undefined,
  patch: ConversationPatch,
): number | undefined {
  return resident
    ? patch.messages.findLast((change) => {
        if (change.message.role !== 'assistant' || change.message.state !== 'complete') return false
        const visibleMessage = resident.view.messages.find((m) => m.id === change.message.id)
        return Boolean(
          visibleMessage &&
          visibleMessage.role === 'assistant' &&
          visibleMessage.state === 'complete' &&
          !resident.messageMeta[visibleMessage.id]?.bodyResync,
        )
      })?.message.sequence
    : patch.messages.findLast(
        (change) => change.message.role === 'assistant' && change.message.state === 'complete',
      )?.message.sequence
}

export function enqueuePendingActivityLoad(
  queue: Array<{
    readonly key: string
    readonly runId: string
    readonly segmentOrdinal: number
    readonly automatic: boolean
  }>,
  window: ConversationWindow | undefined,
  entry: {
    readonly key: string
    readonly runId: string
    readonly segmentOrdinal: number
    readonly automatic: boolean
  },
): void {
  if (queue.some((item) => item.key === entry.key)) return
  if (queue.length >= 8) {
    const evictIndex = queue.findIndex(
      (item) => !window?.activitySegments[item.key] && item.automatic,
    )
    const fallbackAuto = queue.findIndex((item) => item.automatic)
    queue.splice(evictIndex >= 0 ? evictIndex : fallbackAuto >= 0 ? fallbackAuto : 0, 1)
  }
  if (!entry.automatic) {
    const firstAuto = queue.findIndex((item) => item.automatic)
    if (firstAuto >= 0) {
      queue.splice(firstAuto, 0, entry)
      return
    }
  }
  queue.push(entry)
}

export function pruneExpiredNativeInputDrafts(
  drafts: Record<string, NativeInputDraft>,
  now: number,
): {
  readonly changed: boolean
  readonly next: Record<string, NativeInputDraft>
  readonly nextExpiryMs?: number
} {
  const retained = Object.entries(drafts).filter(([, draft]) => draft.expiresAt > now)
  const next =
    retained.length !== Object.keys(drafts).length ? Object.fromEntries(retained) : drafts
  const expiry = Math.min(...Object.values(next).map((draft) => draft.expiresAt))
  return {
    changed: next !== drafts,
    next,
    ...(Number.isFinite(expiry) ? { nextExpiryMs: Math.max(0, expiry - now) } : {}),
  }
}

export function evaluateConversationPageRecovery(params: {
  readonly preMergeResident: ConversationWindow | undefined
  readonly page: Extract<ConversationPage, { scope: 'messages' }>
  readonly merged: ConversationWindow
  readonly startedResyncGeneration: number
  readonly currentResyncGeneration: number
  readonly resyncHasIncarnationMismatch: boolean
  readonly latestResyncObservation: ObservationFloor | undefined
  readonly warmGapStillUnresolved: boolean
  readonly hadGapRecoveryPending: boolean
  readonly allowWarmGapCovered?: boolean | undefined
}): { readonly recovered: boolean; readonly pageCoversRecovery: boolean } {
  const { preMergeResident, page, merged } = params
  const pageCoversResident =
    !preMergeResident ||
    preMergeResident.view.observation.incarnation !== page.observation.incarnation ||
    page.observation.sequence >= preMergeResident.view.observation.sequence
  const hadBodyResync = preMergeResident
    ? Object.values(preMergeResident.messageMeta).some((meta) => meta.bodyResync)
    : false
  const neededRecovery = hadBodyResync || params.hadGapRecoveryPending
  const pageCoversRecovery = !neededRecovery || pageCoversResident
  const resyncCovered = Boolean(
    !params.resyncHasIncarnationMismatch &&
    params.latestResyncObservation &&
    page.observation.incarnation === params.latestResyncObservation.incarnation &&
    page.observation.sequence >= params.latestResyncObservation.sequence &&
    pageCoversResident,
  )
  const recovered =
    (params.startedResyncGeneration === params.currentResyncGeneration ||
      resyncCovered ||
      Boolean(params.allowWarmGapCovered)) &&
    pageCoversRecovery &&
    !params.warmGapStillUnresolved &&
    !Object.values(merged.messageMeta).some((meta) => meta.bodyResync)
  return { recovered, pageCoversRecovery }
}

export function resolveLatestCompleteAssistantSequence(
  resident: ConversationWindow | undefined,
  gapRecoveryPending: boolean,
  headerSequence?: number,
): number | undefined {
  const windowLatestAssistantSeq = resident?.view.messages.findLast(
    (message) =>
      message.role === 'assistant' &&
      message.state === 'complete' &&
      !resident.messageMeta[message.id]?.bodyResync,
  )?.sequence
  const headerCandidate = gapRecoveryPending
    ? undefined
    : (headerSequence ?? resident?.latestCompleteAssistantSequence)
  if (headerCandidate !== undefined && windowLatestAssistantSeq !== undefined) {
    return Math.max(headerCandidate, windowLatestAssistantSeq)
  }
  return windowLatestAssistantSeq ?? headerCandidate
}

export function retainLiveNativeInputDrafts(
  currentDrafts: Record<string, NativeInputDraft>,
  view: ConversationViewProjection,
  now: number,
): { readonly drafts: Record<string, NativeInputDraft>; readonly changed: boolean } {
  const live = nativeInputRequests(view)
  const entries = Object.entries(currentDrafts)
  const retained = entries.filter(([id, draft]) =>
    live.some(
      (interaction) => interaction.request.id === id && liveNativeDraft(interaction, draft, now),
    ),
  )
  if (retained.length === entries.length) {
    return { drafts: currentDrafts, changed: false }
  }
  return { drafts: Object.fromEntries(retained), changed: true }
}

export interface ConversationFlow {
  snapshot: ConversationViewProjection | undefined
  composer: string
  /** Legacy draft metadata remains available to in-flight receipts, without a Composer control. */
  composerUserInformation: import('@pact/contracts').UserInformationDeclaration | undefined
  setComposerUserInformation(
    value: import('@pact/contracts').UserInformationDeclaration | undefined,
  ): boolean
  choosingImages: boolean
  composerImages: readonly DraftImage[]
  addComposerImages(this: void, files: readonly File[]): Promise<void>
  chooseComposerImages(this: void): Promise<void>
  removeComposerImage(this: void, id: string): void
  composerTerminals: readonly ComposerTerminalAttachmentDraft[]
  addComposerTerminalAttachment(
    this: void,
    attachment: ComposerTerminalAttachmentDraft,
    targetSessionId?: string,
  ): 'added' | 'updated' | 'limit' | 'locked'
  updateComposerTerminalAttachment(
    this: void,
    terminalId: string,
    updater: (current: ComposerTerminalAttachmentDraft) => ComposerTerminalAttachmentDraft,
    targetSessionId?: string,
    expectedAttachmentId?: string,
  ): void
  removeComposerTerminalAttachment(this: void, terminalId: string, targetSessionId?: string): void
  composerConversations: readonly ComposerConversationAttachmentDraft[]
  addComposerConversationAttachment(
    this: void,
    attachment: ComposerConversationAttachmentDraft,
    targetSessionId?: string,
  ): 'added' | 'updated' | 'limit' | 'locked'
  removeComposerConversationAttachment(
    this: void,
    referencedSessionId: string,
    targetSessionId?: string,
  ): void
  setComposer(value: string): void
  setComposerDocument(value: import('./composer-document').ComposerDocument): boolean
  composerRoute: import('./composer-document').ComposerDocument['route']
  composerReturnedInputOperationId: string | undefined
  composerSkills: ComposerSkillSelection[]
  setComposerSkills(value: ComposerSkillSelection[]): void
  composerMention: ConversationComposerMention | undefined
  setComposerMention(value: ConversationComposerMention | undefined): void
  composerRevision: number
  seedComposerDraft(
    targetSessionId: string,
    value: import('./composer-document').ComposerDocument,
    options?: { onConflict?: (() => void) | undefined },
  ): boolean
  evictWarmWindows?:
    | ((scope?: {
        readonly sessionId?: string | undefined
        readonly projectId?: string | undefined
        readonly scopeKey?: string | undefined
      }) => void)
    | undefined
  clearSubmittedComposerDraft(
    targetSessionId: string,
    expectedRevision: number,
    consumedImageIds?: readonly string[],
  ): void
  syncToMain?: (
    content: string,
    commentIds: string[],
    skills?: ComposerSkillSelection[],
  ) => Promise<import('@pact/contracts').SideChatSyncMainReceipt | undefined>
  loading: boolean
  sending: boolean
  stopping: boolean
  error: string | undefined
  clearError?: (() => void) | undefined
  send(
    content: string,
    commentIds: string[],
    route?: NonNullable<ConversationSendInput['route']>,
    skills?: ComposerSkillSelection[],
    decision?: DecisionReplyContext,
    replaceTask?: ConversationSendInput['replaceTask'],
    options?: {
      readonly standalone?: boolean | undefined
      readonly leadHandoffRunId?: string | undefined
      readonly independentReview?: ConversationSendInput['independentReview']
      readonly resumeFromRunId?: string | undefined
      readonly resendFreshFromRunId?: string | undefined
    },
  ): Promise<boolean>
  saveCommentDraft(input: CommentDraftInputWithoutRevision): Promise<CommentDraftSaveOutcome>
  removeCommentDraft(commentId: string): Promise<boolean>
  undoWorkspaceChanges(changeSetId: string, path?: string): Promise<boolean>
  respondNativePermission(
    runId: string,
    permissionId: string,
    decision: import('@pact/contracts').NativePermissionDecision,
  ): Promise<boolean>
  respondNativeInput(input: import('@pact/contracts').NativeInputRespond): Promise<boolean>
  respondRoleDelegation?(input: SessionRoleDelegationRespondInput): Promise<boolean>
  revokeDelegationPolicy?(input: Omit<RevokeDelegationPolicyInput, 'sessionId'>): Promise<boolean>
  nativeInputDrafts: Record<string, NativeInputDraft>
  setNativeInputDraft(
    this: void,
    request: NativePermissionRequest,
    draft: Pick<NativeInputDraft, 'values' | 'page'>,
    initializeOnly?: boolean,
  ): void
  stop(
    background?: import('@pact/contracts').BackgroundStopTarget,
    dispatchQueuedInput?: ConversationStopInput['dispatchQueuedInput'],
  ): Promise<boolean>
  stopSpecialistRun?(runId: string): Promise<boolean>
  evictWarmScope?(scopeKey: string): void
  evictComposerScope?(scopeKey: string): void
  history: ConversationHistoryControls
}

export interface NativeInputDraft {
  operationId: string
  agentId: RuntimeAgentId
  bindingGeneration?: number | undefined
  executorId?: string | undefined
  expiresAt: number
  values: NativeInputValues
  page: number
}

export function liveNativeDraft(
  interaction: ReturnType<typeof nativeInputRequests>[number],
  draft: NativeInputDraft,
  now: number = Date.now(),
): boolean {
  return (
    interaction.request.operationId === draft.operationId &&
    interaction.agentId === draft.agentId &&
    interaction.bindingGeneration === draft.bindingGeneration &&
    interaction.executorId === draft.executorId &&
    Date.parse(interaction.request.createdAt) + NATIVE_PERMISSION_TIMEOUT_MS === draft.expiresAt &&
    draft.expiresAt > now
  )
}

export type ConversationComposerMention = ComposerMention

export interface ConversationComposerDraft {
  userInformation?: import('@pact/contracts').UserInformationDeclaration | undefined
  decisionAnswers?: DecisionAnswerDraft | undefined
  text: string
  images?: DraftImage[] | undefined
  terminalAttachments?: ComposerTerminalAttachmentDraft[] | undefined
  conversationAttachments?: ComposerConversationAttachmentDraft[] | undefined
  revision?: number | undefined
  returnedInputOperationId?: string | undefined
  queueReturnOperationId?: string | undefined
  skills?: ComposerSkillSelection[] | undefined
  mention?: ConversationComposerMention | undefined
  route?: import('./composer-document').ComposerDocument['route']
}

export type CommentDraftInputWithoutRevision =
  | {
      mode: 'create'
      requestId?: string | undefined
      sessionId: string
      commentId: string
      body: string
      anchor: Extract<import('@pact/contracts').CommentDraftSaveInput, { mode: 'create' }>['anchor']
    }
  | {
      mode: 'edit'
      requestId?: string | undefined
      sessionId: string
      commentId: string
      body: string
    }

export type CommentDraftSaveOutcome = boolean | string | { conflict: true }
export const commentDraftSaveSucceeded = (value: CommentDraftSaveOutcome): value is true | string =>
  value === true || (typeof value === 'string' && value.length > 0)

export interface PendingSubmission {
  kind: 'message' | 'decision'
  standalone?: boolean | undefined
  leadHandoffRunId?: string | undefined
  independentReview?: ConversationSendInput['independentReview']
  resumeFromRunId?: string | undefined
  resendFreshFromRunId?: string | undefined
  resendFreshRoleId?: string | undefined
  askOnly?: ConversationSendInput['askOnly']
  replyToDecision?: ConversationSendInput['replyToDecision'] | undefined
  replaceTask?: ConversationSendInput['replaceTask'] | undefined
  userInformation?: import('@pact/contracts').UserInformationDeclaration | undefined
  sourceDocument: ConversationComposerDraft
  imageIds: string[]
  terminalAttachments?: TerminalAttachmentDraft[] | undefined
  conversationAttachments?: ConversationAttachmentDraft[] | undefined
  inputId?: string | undefined
  inputPreparation?: AbortController | undefined
  composerRevision?: number
  routeIntent?: NonNullable<ConversationSendInput['routeIntent']>
  returnedInputOperationId?: string | undefined
  queueReturnOperationId?: string | undefined
  acknowledgementError?: string
  operationId: string
  clientMessageId: string
  content: string
  composerSnapshot: string
  skills?: ComposerSkillSelection[] | undefined
  commentIds: string[]
  expectedCommentsRevision: number
  route?: NonNullable<ConversationSendInput['route']> | undefined
}

export interface ReturnedInputRead {
  sessionId: string
  controller: AbortController
  draft?: ConversationComposerDraft
  commentBytes?: number
}

export function emptyComposerDraft(value: ConversationComposerDraft): boolean {
  return (
    !value.userInformation &&
    !hasDecisionAnswers(value.decisionAnswers) &&
    !value.images?.length &&
    !value.terminalAttachments?.length &&
    !value.conversationAttachments?.length &&
    !value.text &&
    !value.skills?.length &&
    !value.mention &&
    !value.returnedInputOperationId &&
    !value.queueReturnOperationId &&
    (!value.route || (value.route.type === 'primary' && !value.route.agentId))
  )
}

export function shouldClearComposerAfterAck(
  currentComposer: string,
  pending: Pick<PendingSubmission, 'composerSnapshot'>,
): boolean {
  return currentComposer === pending.composerSnapshot
}

export interface SessionOperationState {
  choosingImages?: boolean | undefined
  sendingOperationId?: string | undefined
  stoppingOperationId?: string | undefined
  queueOperationId?: string | undefined
  error?: string | undefined
}

export interface ObservationFloor {
  readonly incarnation: string
  readonly sequence: number
}

export function isBeforeObservationFloor(
  floor: ObservationFloor | undefined,
  obs: ObservationFloor,
): boolean {
  return Boolean(floor && floor.incarnation === obs.incarnation && obs.sequence < floor.sequence)
}

export function advanceObservationFloor(
  current: ObservationFloor | undefined,
  obs: ObservationFloor,
): ObservationFloor {
  return {
    incarnation: obs.incarnation,
    sequence:
      current?.incarnation === obs.incarnation
        ? Math.max(current.sequence, obs.sequence)
        : obs.sequence,
  }
}

export function clearReachedFloor(
  floor: ObservationFloor | undefined,
  obs: ObservationFloor,
): ObservationFloor | undefined {
  return floor && !isBeforeObservationFloor(floor, obs) ? undefined : floor
}

export type HistoryPageDirection = 'older' | 'newer' | 'latest' | 'around'

export interface ActivePageRead {
  readonly direction: HistoryPageDirection
  readonly navigationGeneration: number
  readonly explicit: boolean
  readonly messageId?: string | undefined
}

export interface PendingPageNavigation {
  readonly direction: HistoryPageDirection
  readonly messageId?: string | undefined
  readonly historicalSource: boolean
  readonly exactTarget?: boolean | undefined
  readonly explicit: boolean
}

function isDirectionalPageRead(direction: HistoryPageDirection | undefined): boolean {
  return direction === 'older' || direction === 'newer'
}

export function queuePendingPageNavigation(
  pending: PendingPageNavigation | undefined,
  active: ActivePageRead | undefined,
  navigationGeneration: number,
  next: {
    readonly direction: HistoryPageDirection
    readonly messageId?: string | undefined
    readonly historicalSource: boolean
    readonly exactTarget?: boolean | undefined
    readonly explicit: boolean
  },
): PendingPageNavigation | undefined {
  const activeExplicit = Boolean(
    active && active.navigationGeneration === navigationGeneration && active.explicit,
  )
  if (next.direction === 'around' && next.messageId) {
    return next.explicit || (!pending?.explicit && !activeExplicit)
      ? {
          direction: 'around',
          messageId: next.messageId,
          historicalSource: next.historicalSource,
          exactTarget: next.exactTarget,
          explicit: next.explicit,
        }
      : pending
  }
  if (next.direction === 'latest') {
    return next.explicit ||
      ((!pending || isDirectionalPageRead(pending.direction)) && !activeExplicit)
      ? { direction: 'latest', historicalSource: false, explicit: next.explicit }
      : pending
  }
  if (
    isDirectionalPageRead(next.direction) &&
    !activeExplicit &&
    isDirectionalPageRead(active?.direction) &&
    (!pending || isDirectionalPageRead(pending.direction))
  ) {
    const activeCurrent = Boolean(active && active.navigationGeneration === navigationGeneration)
    // Only deduplicate against the still-current active direction; a cancelled in-flight read
    // or a directional reversal queues the requested direction cleanly.
    return activeCurrent && next.direction === active?.direction
      ? undefined
      : { direction: next.direction, historicalSource: false, explicit: false }
  }
  return pending
}

export function resolveGapRecoveryBudget(
  existing: GapRecoveryBudget | undefined,
  isGapRecoveryRun: boolean,
  internalContinuation: boolean,
  intentKey: string,
  nowMs: number,
): { readonly budget: GapRecoveryBudget; readonly nextStored: GapRecoveryBudget | undefined } {
  if (isGapRecoveryRun && internalContinuation && existing?.intentKey === intentKey) {
    return { budget: existing, nextStored: existing }
  }
  const budget: GapRecoveryBudget = {
    intentKey,
    attemptsUsed: 0,
    deadlineAt: nowMs + 30_000,
  }
  return { budget, nextStored: isGapRecoveryRun ? budget : undefined }
}

export function buildHistoryPageRequest(params: {
  readonly sessionId: string
  readonly direction: HistoryPageDirection
  readonly activeWindow: ConversationWindow
  readonly messageId?: string | undefined
  readonly historicalSource: boolean
  readonly fallbackToLatest: boolean
  readonly startBoundary: import('@pact/contracts').ConversationDisplayOrder | undefined
  readonly endBoundary: import('@pact/contracts').ConversationDisplayOrder | undefined
  readonly conflictAroundAnchor?:
    | { readonly active: true; readonly anchorId?: string | undefined }
    | undefined
}): {
  readonly effectiveDirection: 'older' | 'newer' | 'around'
  readonly attemptIncarnation: string
  readonly request: Extract<ConversationGetInput, { scope: 'messages' }>
} {
  const attemptIncarnation = params.activeWindow.view.observation.incarnation
  if (params.conflictAroundAnchor?.active) {
    const anchorId = params.fallbackToLatest ? undefined : params.conflictAroundAnchor.anchorId
    return {
      effectiveDirection: 'around',
      attemptIncarnation,
      request: {
        scope: 'messages',
        sessionId: params.sessionId,
        incarnation: attemptIncarnation,
        ...(anchorId
          ? { aroundMessageId: anchorId, includeHistoricalSource: params.historicalSource }
          : {}),
      },
    }
  }
  const effectiveDirection: 'older' | 'newer' | 'around' =
    params.direction === 'older' || params.direction === 'newer' ? params.direction : 'around'
  return {
    effectiveDirection,
    attemptIncarnation,
    request: {
      scope: 'messages',
      sessionId: params.sessionId,
      incarnation: attemptIncarnation,
      ...(params.direction === 'older' ? { beforeDisplay: params.startBoundary } : {}),
      ...(params.direction === 'newer' ? { afterDisplay: params.endBoundary } : {}),
      ...(params.direction === 'around' && params.messageId && !params.fallbackToLatest
        ? { aroundMessageId: params.messageId, includeHistoricalSource: params.historicalSource }
        : {}),
    },
  }
}

export function resolveHistoryConflictAnchorId(
  direction: HistoryPageDirection,
  fallbackToLatest: boolean,
  messageId: string | undefined,
  window: ConversationWindow,
): string | undefined {
  if (direction === 'latest' || fallbackToLatest) return undefined
  if (direction === 'newer') return window.view.messages.at(-1)?.id
  return messageId ?? window.view.messages[0]?.id
}

export function canReuseActiveLatestRead(
  pageInFlight: boolean,
  active: ActivePageRead | undefined,
  pending: PendingPageNavigation | undefined,
  navigationGeneration: number,
): boolean {
  return (
    pageInFlight &&
    active?.navigationGeneration === navigationGeneration &&
    active.direction === 'latest' &&
    !pending
  )
}

export interface CancelNavigationOptions {
  readonly clearReading?: boolean | undefined
  readonly expectedGeneration?: number | undefined
  readonly targetMessageId?: string | undefined
}

export function currentExplicitAroundTargetId(
  active: ActivePageRead | undefined,
  pending: PendingPageNavigation | undefined,
  navigationGeneration: number,
): string | undefined {
  if (pending?.explicit && pending.messageId) return pending.messageId
  if (
    active?.navigationGeneration === navigationGeneration &&
    active.direction === 'around' &&
    active.explicit &&
    active.messageId
  ) {
    return active.messageId
  }
  return undefined
}

export function hasExplicitAroundNavigation(
  active: ActivePageRead | undefined,
  pending: PendingPageNavigation | undefined,
  navigationGeneration: number,
  targetMessageId?: string,
): boolean {
  const activeMatches =
    active?.navigationGeneration === navigationGeneration &&
    active.direction === 'around' &&
    active.explicit &&
    (targetMessageId === undefined || active.messageId === targetMessageId)
  const pendingMatches =
    Boolean(pending?.explicit && pending.messageId) &&
    (targetMessageId === undefined || pending?.messageId === targetMessageId)
  return activeMatches || pendingMatches
}

export function applyPatchRemovedMessageSequences(
  current: ReadonlyMap<string, number>,
  patch: ConversationPatch,
  allowVisibleRestore = true,
  limit = 256,
): ReadonlyMap<string, number> {
  const removedIds = patch.removedMessageIds
  const visibleRestores = allowVisibleRestore
    ? patch.messages.filter(
        (change) =>
          change.mode !== 'invalidate' &&
          current.has(change.message.id) &&
          (current.get(change.message.id) ?? 0) < patch.observation.sequence,
      )
    : []
  if (!removedIds?.length && visibleRestores.length === 0) return current
  const next = new Map(current)
  for (const change of visibleRestores) {
    next.delete(change.message.id)
  }
  for (const id of removedIds ?? []) {
    next.delete(id)
    next.set(id, patch.observation.sequence)
  }
  while (next.size > limit) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}

export function pruneRemovedMessageSequences(
  current: ReadonlyMap<string, number>,
  page: Extract<ConversationPage, { scope: 'messages' }>,
): ReadonlyMap<string, number> {
  if (current.size === 0) return current
  let next: Map<string, number> | undefined
  for (const entry of page.messages) {
    const id = entry.message.id
    if (id === page.sourceMessageId) continue
    const removedSeq = current.get(id)
    if (removedSeq !== undefined && removedSeq < page.observation.sequence) {
      next ??= new Map(current)
      next.delete(id)
    }
  }
  return next ?? current
}

export interface SkippedNewerPatchFloor extends ObservationFloor {
  readonly minMessageSeq: number
}

export function advanceSkippedNewerFloor(
  floor: SkippedNewerPatchFloor | undefined,
  patch: ConversationPatch,
  resident: readonly { readonly id: string }[],
): SkippedNewerPatchFloor | undefined {
  const residentIds = new Set(resident.map((message) => message.id))
  let skippedMin: number | undefined
  for (const change of patch.messages) {
    if (residentIds.has(change.message.id)) continue
    skippedMin =
      skippedMin === undefined
        ? change.message.sequence
        : Math.min(skippedMin, change.message.sequence)
  }
  if (skippedMin === undefined) return floor
  if (!floor || floor.incarnation !== patch.observation.incarnation) {
    return {
      incarnation: patch.observation.incarnation,
      sequence: patch.observation.sequence,
      minMessageSeq: skippedMin,
    }
  }
  return {
    incarnation: floor.incarnation,
    sequence: Math.max(floor.sequence, patch.observation.sequence),
    minMessageSeq: Math.min(floor.minMessageSeq, skippedMin),
  }
}

export function pageCoversSkippedSequence(
  page: Extract<ConversationPage, { scope: 'messages' }>,
  floor: SkippedNewerPatchFloor | undefined,
): boolean {
  if (!floor) return false
  if (!page.hasNewer) return true
  const pageMaxSeq = page.messages.reduce((max, entry) => Math.max(max, entry.message.sequence), -1)
  return pageMaxSeq >= floor.minMessageSeq
}

export function canStashWarmWindowEntry(params: {
  readonly sessionId: string | undefined
  readonly window: ConversationWindow | undefined
  readonly forceReset: boolean
  readonly preserveOutgoing: boolean
  readonly suppressStashForSessionId: string | undefined
  readonly hiddenStaleSessionId: string | undefined
  readonly warmWindowVerified: boolean
  readonly gapRecoveryPending: boolean
  readonly readingPositionLost: boolean
  readonly pageError: string | undefined
  readonly warmGapFloor: ObservationFloor | undefined
  readonly warmDestructiveSequence: ObservationFloor | undefined
  readonly skippedNewerPatch: SkippedNewerPatchFloor | undefined
  readonly policy?: ((window: ConversationWindow) => boolean) | undefined
}): boolean {
  const { sessionId, window } = params
  return Boolean(
    !params.forceReset &&
    params.preserveOutgoing &&
    sessionId &&
    sessionId !== params.suppressStashForSessionId &&
    sessionId !== params.hiddenStaleSessionId &&
    params.warmWindowVerified &&
    !params.gapRecoveryPending &&
    !params.readingPositionLost &&
    !params.pageError &&
    !params.warmGapFloor &&
    !params.warmDestructiveSequence &&
    !params.skippedNewerPatch &&
    window &&
    window.view.sessionId === sessionId &&
    !window.hasNewer &&
    !window.sourceMessageId &&
    !Object.values(window.messageMeta).some((meta) => meta.bodyResync) &&
    (params.policy?.(window) ?? true),
  )
}

function isActiveWarmRun(run: ConversationViewProjection['runs'][number] | undefined): boolean {
  return Boolean(
    run &&
    run.controlDisposition !== 'abandoned' &&
    (run.status === 'starting' || run.status === 'running' || run.status === 'recovering'),
  )
}

export function isStableIdleWarmWindow(window: ConversationWindow): boolean {
  if (window.hasNewer || window.sourceMessageId) return false
  if (Object.values(window.messageMeta).some((meta) => meta.bodyResync)) return false
  const { view, latestRun } = window
  if (view.session.status === 'archived') return false
  if (view.session.activity.state !== 'idle' && view.session.activity.state !== 'completed') {
    return false
  }
  if (isActiveWarmRun(latestRun) || view.runs.some(isActiveWarmRun)) return false
  if (
    view.messages.some(
      (message) =>
        message.state === 'streaming' ||
        (message.role === 'user' && Boolean(message.pendingAgentId)),
    )
  ) {
    return false
  }
  if (
    (view.nativeContexts ?? []).some(
      (context) =>
        context.continuationState === 'responding' || context.continuationState === 'waiting_user',
    )
  ) {
    return false
  }
  if (
    (view.delegations ?? []).some(
      (item) =>
        item.capability === 'write' &&
        item.status === 'approved' &&
        !item.specialistRunId &&
        !item.fanoutBatchId,
    )
  ) {
    return false
  }
  const issues = view.sessionIssues
  if (
    issues &&
    (issues.inputGate !== 'open' ||
      Boolean(issues.stoppingAgentId) ||
      issues.agents.some(
        (agent) =>
          agent.phase === 'background_working' ||
          agent.phase === 'background_stopping' ||
          agent.phase === 'background_check' ||
          agent.phase === 'background_checking',
      ))
  ) {
    return false
  }
  if (view.forkOperation && !view.forkOperation.ready) return false
  return true
}

export interface SelectSessionOptions {
  readonly preserveOutgoing?: boolean | undefined
  readonly restoreWarm?: boolean | undefined
  readonly forceReset?: boolean | undefined
  readonly scopeKey?: string | undefined
}

export interface InitialPatchBuffer {
  readonly sessionId: string
  readonly generation: number
  readonly startedIncarnation: string | undefined
  readonly startedNavigationGeneration: number
  readonly aroundMessageId: string | undefined
  patches: ConversationPatch[]
  bytes: number
  overflow: boolean
  readonly deadline: number
  expiryTimer?: ReturnType<typeof setTimeout> | undefined
  receivedAt?: number | undefined
  readonly resyncGeneration: number
}

export interface GapRecoveryBudget {
  readonly intentKey: string
  attemptsUsed: number
  readonly deadlineAt: number
}

export interface ActiveInitialReadOwner {
  readonly generation: number
  readonly cancel: () => void
  timer: ReturnType<typeof setTimeout> | undefined
}

export interface ConversationReadTransport {
  getConversation(input: ConversationGetInput): Promise<RpcResult<ConversationPage>>
  setConversationInterest(
    sessionId: string | string[] | null,
    generation: number,
  ): Promise<RpcResult<{ ready: true }>>
  markSessionRead?(input: {
    sessionId: string
    throughSequence: number
  }): Promise<RpcResult<SessionCatalogChange>>
  onConversationChanged(listener: (patch: ConversationPatch) => void): () => void
}

export interface ConversationProjectionCallbacks {
  onNotice: (message: string) => void
  onErrorNotice: (message: string) => void
  onSessionRead?: ((session: CollaborationSession) => void) | undefined
  onCatalogSessionPatch?: ((session: ConversationPatch['session']) => void) | undefined
  onCatalogSessionRead?: ((change: SessionCatalogChange) => void) | undefined
  onAcknowledgePatch?: ((patch: ConversationPatch) => void) | undefined
  onReceivedInputIds?: ((sessionId: string, ids: readonly string[]) => void) | undefined
  onWindowCommitted?: ((window: ConversationWindow) => void) | undefined
  canStashWarmWindow?: ((window: ConversationWindow) => boolean) | undefined
  disableAutoInterest: boolean
  ensureSessionInterest?: ((sessionId: string) => Promise<boolean>) | undefined
  getInterestFailureCode?: ((sessionId?: string) => AppError['code'] | undefined) | undefined
  getInterestFailure?:
    | ((
        sessionId?: string,
      ) => { readonly code: AppError['code']; readonly remoteFailure?: RemoteFailure } | undefined)
    | undefined
  waitForInterest?: (() => Promise<boolean>) | undefined
}

export const DEFAULT_CONVERSATION_READ_TRANSPORT: ConversationReadTransport = {
  getConversation: (input) => window.pact.getConversation(input),
  setConversationInterest: (sessionId, generation) =>
    typeof window !== 'undefined' && typeof window.pact?.setConversationInterest === 'function'
      ? window.pact.setConversationInterest(sessionId, generation)
      : Promise.resolve({ ok: true, value: { ready: true } }),
  markSessionRead: (input) => window.pact.markSessionRead(input),
  onConversationChanged: (listener) => window.pact.onConversationChanged(listener),
}

export function buildCommentPagesAfterBatch(
  current: ConversationWindow,
  pendingCommentIds: readonly string[],
  page: { readonly hasMore: boolean; readonly comments: readonly AnchoredComment[] },
  existing: Record<string, { hasMore: boolean; hasEarlier: boolean }>,
): Record<string, { hasMore: boolean; hasEarlier: boolean }> {
  return Object.fromEntries(
    current.view.messages
      .filter((message) => current.messageMeta[message.id]?.hasComments)
      .map((message) => [
        message.id,
        pendingCommentIds.includes(message.id)
          ? {
              hasMore:
                page.hasMore ||
                !page.comments.some((comment) => comment.sentWithMessageId === message.id),
              hasEarlier: false,
            }
          : (existing[message.id] ?? { hasMore: true, hasEarlier: false }),
      ]),
  )
}

export interface ConversationProjectionControllerOptions extends ConversationProjectionCallbacks {
  readonly sessionId?: string | undefined
  readonly scopeKey?: string | undefined
  readonly visible?: boolean | undefined
  readonly projectionActive?: boolean | undefined
  readonly transport?: ConversationReadTransport | undefined
  readonly now?: (() => number) | undefined
  readonly perfNow?: (() => number) | undefined
  readonly setTimeoutFn?:
    | ((fn: () => void, ms: number) => ReturnType<typeof setTimeout>)
    | undefined
  readonly clearTimeoutFn?: ((id: ReturnType<typeof setTimeout>) => void) | undefined
  /** Bounded warm-window LRU capacity for instant re-entry (0 disables caching). */
  readonly maxWarmWindows?: number | undefined
  /** Maximum total estimated bytes retained across all warm windows. */
  readonly maxWarmWindowBytes?: number | undefined
}

export interface ConversationProjectionSnapshot {
  readonly scopeKey: string | undefined
  readonly window: ConversationWindow | undefined
  readonly readingPositionLost: boolean
  readonly readPending: boolean
  readonly warmRefreshPending: boolean
  readonly warmUnverified: boolean
  readonly loadingPage: boolean
  readonly explicitAroundTargetId: string | undefined
  readonly failedExplicitAroundTargetId?: string | undefined
  readonly loadingActivityKey: string | undefined
  readonly draftLimitExceeded: boolean
  readonly draftPageAfter: number | undefined
  readonly draftHasMore: boolean
  readonly draftHasEarlier: boolean
  readonly draftError: boolean
  readonly draftsReadyRevision: number | undefined
  readonly expandedActivityBody: ExpandedActivityBody | undefined
  readonly commentPages: Record<string, { hasMore: boolean; hasEarlier: boolean }>
  readonly loadingCommentsFor: string | undefined
  readonly pageError: string | undefined
  readonly pageErrorKey?: string | undefined
  readonly pageErrorRemoteFailure?: RemoteFailure | undefined
  readonly activityError:
    | {
        key: string
        runId: string
        segmentOrdinal: number
        message: string
        messageKey?: string | undefined
      }
    | undefined
  readonly historyResyncToken: number
  readonly gapRecoveryPending: boolean
  readonly loadingArtifacts:
    | { userMessageId: string; agentId: RuntimeAgentId; roleId?: string }
    | undefined
  readonly artifactError:
    | {
        userMessageId: string
        agentId: RuntimeAgentId
        roleId?: string
        message: string
        before?: { createdAt: string; id: string } | undefined
      }
    | undefined
  readonly nativeInputDrafts: Record<string, NativeInputDraft>
  readonly removedMessageSequences: ReadonlyMap<string, number>
  readonly removedMessagesVersion: number
}

export interface ConversationCommentsSyncHost {
  isDisposed(): boolean
  isVisible(): boolean
  isProjectionActive(): boolean
  getSessionId(): string | undefined
  getRequestGeneration(): number
  getWindow(): ConversationWindow | undefined
  getConversation: ConversationReadTransport['getConversation']
  now(): number
  commitWindow(next: ConversationWindow | undefined): void
  emit(): void
}

export interface ConversationCommentsSnapshotFields {
  readonly draftLimitExceeded: boolean
  readonly draftPageAfter: number | undefined
  readonly draftHasMore: boolean
  readonly draftHasEarlier: boolean
  readonly draftError: boolean
  readonly draftsReadyRevision: number | undefined
  readonly commentPages: Record<string, { hasMore: boolean; hasEarlier: boolean }>
  readonly loadingCommentsFor: string | undefined
}

/**
 * Cohesive coordinator owning draft-comment pagination and sent-comment batch/page loading,
 * cancellation tokens, retry state, and snapshot fields for `ConversationProjectionController`.
 */
export class ConversationCommentsSyncOwner {
  private draftLimitExceeded = false
  private draftPageAfter: number | undefined
  private draftHasMore = false
  private draftHasEarlier = false
  private draftError = false
  private draftsReadyRevision: number | undefined
  private draftReloadToken = 0
  private commentReloadToken = 0
  private commentPages: Record<string, { hasMore: boolean; hasEarlier: boolean }> = {}
  private loadingCommentsFor: string | undefined
  private readonly commentReadOwner: {
    pending: boolean
    desired?: { messageId: string; first: boolean } | undefined
  } = { pending: false }
  private activeDraftFetch: { cancelled: boolean } | undefined
  private lastDraftFetchKey: string | undefined
  private activeCommentBatch: { cancelled: boolean } | undefined
  private activeCommentPage: { cancelled: boolean } | undefined
  private failedCommentBatchKey: string | undefined
  private draftRemoteConnectionPending = false
  private commentRemoteConnectionPending = false

  constructor(private readonly host: ConversationCommentsSyncHost) {}

  snapshotFields(): ConversationCommentsSnapshotFields {
    return {
      draftLimitExceeded: this.draftLimitExceeded,
      draftPageAfter: this.draftPageAfter,
      draftHasMore: this.draftHasMore,
      draftHasEarlier: this.draftHasEarlier,
      draftError: this.draftError,
      draftsReadyRevision: this.draftsReadyRevision,
      commentPages: this.commentPages,
      loadingCommentsFor: this.loadingCommentsFor,
    }
  }

  setDraftsReadyRevision(revision: number | undefined): void {
    if (this.draftsReadyRevision === revision) return
    this.draftsReadyRevision = revision
    this.host.emit()
  }

  bumpDraftReloadToken(): void {
    this.draftReloadToken += 1
    this.syncDraftsLoad()
  }

  loadMoreDrafts(): void {
    const cursor = this.host.getWindow()?.view.draftComments.at(-1)?.position
    if (cursor !== undefined && this.draftHasMore) {
      this.draftPageAfter = cursor
      this.host.emit()
      this.syncDraftsLoad()
    }
  }

  firstDraftPage(): void {
    if (this.draftPageAfter === undefined) return
    this.draftPageAfter = undefined
    this.host.emit()
    this.syncDraftsLoad()
  }

  retryDrafts(): void {
    this.draftError = false
    this.draftReloadToken += 1
    this.host.emit()
    this.syncDraftsLoad()
  }

  retryComments(): void {
    this.commentReloadToken += 1
    this.cancelActiveCommentBatch()
    this.commentReadOwner.pending = false
    this.failedCommentBatchKey = undefined
    this.commentRemoteConnectionPending = false
    this.loadingCommentsFor = undefined
    const window = this.host.getWindow()
    if (window) {
      this.host.commitWindow(withCommentError(window, undefined))
    } else {
      this.host.emit()
    }
  }

  recoverFromRemoteReconnect(): void {
    const shouldRetryDrafts = this.draftRemoteConnectionPending || this.draftError
    const shouldRetryComments =
      this.commentRemoteConnectionPending || Boolean(this.failedCommentBatchKey)
    this.draftRemoteConnectionPending = false
    this.commentRemoteConnectionPending = false
    if (shouldRetryDrafts) {
      this.draftError = false
      this.lastDraftFetchKey = undefined
      this.draftReloadToken += 1
      this.syncDraftsLoad()
    }
    if (shouldRetryComments) {
      this.retryComments()
      this.syncCommentsLoad()
    }
  }

  onPatchCommentsApplied(params: {
    readonly priorCommentsRevision: number
    readonly patch: ConversationPatch
    readonly mergedCommentsRevision: number
    readonly resyncMessages: boolean
  }): void {
    const { priorCommentsRevision, patch, mergedCommentsRevision, resyncMessages } = params
    const baselineDraftsReady =
      this.draftsReadyRevision !== undefined && this.draftsReadyRevision === priorCommentsRevision
    if (patch.resync?.drafts) {
      this.draftsReadyRevision = undefined
      this.draftReloadToken += 1
    }
    if (patch.comments) {
      this.draftLimitExceeded = false
      if (patch.resync?.drafts || resyncMessages) {
        this.draftsReadyRevision = undefined
      } else if (baselineDraftsReady && mergedCommentsRevision === patch.comments.revision) {
        // Only advance draftsReadyRevision when the prior baseline was already certified;
        // a single upsert patch cannot prove that earlier unloaded draft comments exist in memory.
        this.draftsReadyRevision = patch.comments.revision
      }
    }
  }

  clearFailedCommentBatch(): void {
    this.failedCommentBatchKey = undefined
  }

  cancelDraftsForHiddenProjection(): void {
    this.cancelActiveDraftFetch()
    this.lastDraftFetchKey = undefined
  }

  cancelCommentsForHiddenView(): void {
    this.cancelActiveCommentBatch()
    this.failedCommentBatchKey = undefined
  }

  cancelForDeactivate(): void {
    this.cancelActiveDraftFetch()
    this.cancelActiveCommentBatch()
    this.lastDraftFetchKey = undefined
    this.failedCommentBatchKey = undefined
  }

  resetForIncarnationChange(): void {
    this.draftsReadyRevision = undefined
    this.draftReloadToken += 1
    this.cancelActiveCommentBatch()
    this.failedCommentBatchKey = undefined
  }

  resetForSessionSwitch(): void {
    this.cancelActiveDraftFetch()
    this.cancelActiveCommentBatch()
    this.lastDraftFetchKey = undefined
    this.failedCommentBatchKey = undefined
    this.commentReadOwner.desired = undefined
    this.draftLimitExceeded = false
    this.draftPageAfter = undefined
    this.draftHasMore = false
    this.draftHasEarlier = false
    this.draftError = false
    this.draftRemoteConnectionPending = false
    this.commentRemoteConnectionPending = false
    this.draftsReadyRevision = undefined
    this.commentPages = {}
    this.loadingCommentsFor = undefined
  }

  resetForDispose(): void {
    this.resetForSessionSwitch()
    this.commentReadOwner.pending = false
  }

  loadCommentPage(messageId: string, first = false): void {
    const targetSessionId = this.host.getSessionId()
    if (!targetSessionId || !this.host.isVisible()) return
    const owner = this.commentReadOwner
    owner.desired = { messageId, first }
    const read = async (): Promise<void> => {
      if (owner.pending || !owner.desired) return
      const requested = owner.desired
      const current = this.host.getWindow()
      if (
        !current ||
        !current.view.messages.some((message) => message.id === requested.messageId)
      ) {
        owner.desired = undefined
        return
      }
      const generation = this.host.getRequestGeneration()
      const afterPosition = requested.first
        ? undefined
        : current.sentCommentsByMessage[requested.messageId]?.at(-1)?.position
      const token = { cancelled: false }
      this.activeCommentPage = token
      owner.pending = true
      this.loadingCommentsFor = requested.messageId
      this.host.emit()
      try {
        const page = unwrapRpcResult(
          await this.host.getConversation({
            scope: 'comments',
            sessionId: targetSessionId,
            messageIds: [requested.messageId],
            ...(afterPosition === undefined ? {} : { afterPosition }),
          }),
        )
        if (
          token.cancelled ||
          this.activeCommentPage !== token ||
          generation !== this.host.getRequestGeneration() ||
          !this.host.isVisible() ||
          owner.desired !== requested
        ) {
          return
        }
        if (page.scope !== 'comments') throw new Error('Unexpected Comment page.')
        const latest = this.host.getWindow()
        if (!latest || latest.view.sessionId !== targetSessionId) return
        this.commentPages = {
          ...this.commentPages,
          [requested.messageId]: {
            hasMore: page.hasMore,
            hasEarlier: afterPosition !== undefined,
          },
        }
        this.host.commitWindow(
          withCommentError(
            mergeSentComments(latest, [requested.messageId], page.comments),
            undefined,
          ),
        )
      } catch (error) {
        const currentWindow = this.host.getWindow()
        if (
          !token.cancelled &&
          this.activeCommentPage === token &&
          generation === this.host.getRequestGeneration() &&
          currentWindow
        ) {
          if (isRemoteConnectionFailure(error)) {
            this.commentRemoteConnectionPending = true
          } else {
            this.host.commitWindow(
              withCommentError(
                currentWindow,
                error instanceof Error ? error.message : 'Comments could not be loaded.',
              ),
            )
          }
        }
      } finally {
        if (this.activeCommentPage === token) {
          this.activeCommentPage = undefined
          owner.pending = false
          if (!token.cancelled && generation === this.host.getRequestGeneration()) {
            this.loadingCommentsFor = undefined
            this.host.emit()
          }
          if (
            !token.cancelled &&
            owner.desired &&
            owner.desired !== requested &&
            generation === this.host.getRequestGeneration()
          ) {
            void read()
          } else {
            if (owner.desired === requested) owner.desired = undefined
            if (
              !token.cancelled &&
              this.host.isVisible() &&
              !this.host.isDisposed() &&
              !this.commentRemoteConnectionPending
            ) {
              this.syncCommentsLoad()
            }
          }
        }
      }
    }
    void read()
  }

  syncDraftsLoad(): void {
    const targetSessionId = this.host.getSessionId()
    const currentWindow = this.host.getWindow()
    const revision =
      currentWindow?.view.sessionId === targetSessionId
        ? currentWindow?.view.commentsRevision
        : undefined
    if (
      this.host.isDisposed() ||
      !this.host.isProjectionActive() ||
      !targetSessionId ||
      revision === undefined
    ) {
      return
    }
    const fetchKey = `${targetSessionId}:${revision}:${this.draftPageAfter ?? ''}:${this.draftReloadToken}`
    if (this.lastDraftFetchKey === fetchKey) return
    this.cancelActiveDraftFetch()
    this.lastDraftFetchKey = fetchKey

    const generation = this.host.getRequestGeneration()
    const reloadToken = this.draftReloadToken
    const startAfterPosition = this.draftPageAfter
    const token = { cancelled: false }
    this.activeDraftFetch = token

    void (async () => {
      try {
        const result = await readDraftComments(
          targetSessionId,
          revision,
          startAfterPosition,
          () =>
            !token.cancelled &&
            !this.host.isDisposed() &&
            generation === this.host.getRequestGeneration() &&
            reloadToken === this.draftReloadToken,
          (input) => this.host.getConversation(input),
          () => this.host.now(),
        )
        if (result.cancelled) return
        const current = this.host.getWindow()
        if (current?.view.commentsRevision !== revision) return
        this.draftLimitExceeded = false
        this.draftHasMore = result.hasMore
        this.draftHasEarlier = startAfterPosition !== undefined
        this.draftsReadyRevision = revision
        this.draftError = false
        this.draftRemoteConnectionPending = false
        this.host.commitWindow({
          ...current,
          view: { ...current.view, draftComments: result.drafts },
        })
      } catch (error) {
        const latestWindow = this.host.getWindow()
        if (
          !token.cancelled &&
          !this.host.isDisposed() &&
          generation === this.host.getRequestGeneration() &&
          latestWindow?.view.sessionId === targetSessionId &&
          latestWindow.view.commentsRevision === revision
        ) {
          if (isRemoteConnectionFailure(error)) {
            this.draftRemoteConnectionPending = true
            this.lastDraftFetchKey = undefined
            this.draftError = false
          } else {
            this.draftError = true
          }
          this.host.emit()
        }
      } finally {
        if (this.activeDraftFetch === token) this.activeDraftFetch = undefined
      }
    })()
  }

  syncCommentsLoad(): void {
    const targetSessionId = this.host.getSessionId()
    const residentWindow = this.host.getWindow()
    const commentWindow =
      residentWindow?.view.sessionId === targetSessionId ? residentWindow : undefined
    if (this.host.isDisposed() || !this.host.isVisible() || !targetSessionId || !commentWindow) {
      return
    }
    const pendingCommentIds = commentWindow.view.messages
      .filter(
        (message) =>
          commentWindow.messageMeta[message.id]?.hasComments &&
          !commentWindow.loadedCommentMessageIds[message.id],
      )
      .map((message) => message.id)
    const pendingCommentKey = pendingCommentIds.join(',')
    if (!pendingCommentKey) {
      this.failedCommentBatchKey = undefined
      return
    }
    const batchKey = `${targetSessionId}:${pendingCommentKey}:${this.commentReloadToken}`
    if (
      this.commentReadOwner.pending ||
      this.commentRemoteConnectionPending ||
      this.failedCommentBatchKey === batchKey
    ) {
      return
    }
    this.commentReadOwner.pending = true
    this.loadingCommentsFor = '*'
    this.host.emit()

    const generation = this.host.getRequestGeneration()
    const reloadToken = this.commentReloadToken
    const incarnation = commentWindow.view.observation.incarnation
    const token = { cancelled: false }
    this.activeCommentBatch = token

    void (async () => {
      try {
        const page = await readSentComments(
          targetSessionId,
          pendingCommentIds,
          () =>
            !token.cancelled &&
            !this.host.isDisposed() &&
            generation === this.host.getRequestGeneration() &&
            reloadToken === this.commentReloadToken,
          (input) => this.host.getConversation(input),
          () => this.host.now(),
        )
        if (
          page.cancelled ||
          token.cancelled ||
          this.host.isDisposed() ||
          generation !== this.host.getRequestGeneration() ||
          reloadToken !== this.commentReloadToken
        ) {
          return
        }
        const current = this.host.getWindow()
        if (
          !current ||
          current.view.sessionId !== targetSessionId ||
          current.view.observation.incarnation !== incarnation
        ) {
          return
        }
        this.failedCommentBatchKey = undefined
        this.commentPages = Object.fromEntries(
          current.view.messages
            .filter((message) => current.messageMeta[message.id]?.hasComments)
            .map((message) => [
              message.id,
              pendingCommentIds.includes(message.id)
                ? {
                    hasMore:
                      page.hasMore ||
                      !page.comments.some((comment) => comment.sentWithMessageId === message.id),
                    hasEarlier: false,
                  }
                : (this.commentPages[message.id] ?? { hasMore: true, hasEarlier: false }),
            ]),
        )
        this.host.commitWindow(
          withCommentError(mergeSentComments(current, pendingCommentIds, page.comments), undefined),
        )
      } catch (error) {
        if (
          token.cancelled ||
          this.host.isDisposed() ||
          generation !== this.host.getRequestGeneration() ||
          reloadToken !== this.commentReloadToken
        ) {
          return
        }
        const current = this.host.getWindow()
        if (
          !current ||
          current.view.sessionId !== targetSessionId ||
          current.view.observation.incarnation !== incarnation
        ) {
          return
        }
        if (isRemoteConnectionFailure(error)) {
          this.commentRemoteConnectionPending = true
          this.failedCommentBatchKey = batchKey
          this.host.emit()
          return
        }
        this.failedCommentBatchKey = batchKey
        this.host.commitWindow(
          withCommentError(
            current,
            error instanceof Error ? error.message : 'Comments could not load.',
          ),
        )
      } finally {
        const isActiveOwner = this.activeCommentBatch === token
        if (isActiveOwner) {
          this.activeCommentBatch = undefined
          this.commentReadOwner.pending = false
          if (
            !token.cancelled &&
            !this.host.isDisposed() &&
            generation === this.host.getRequestGeneration() &&
            reloadToken === this.commentReloadToken
          ) {
            this.loadingCommentsFor = undefined
            this.host.emit()
          }
          const next = this.commentReadOwner.desired
          if (next && this.host.isVisible() && !this.host.isDisposed()) {
            this.loadCommentPage(next.messageId, next.first)
          } else if (
            this.host.isVisible() &&
            !this.host.isDisposed() &&
            !this.commentRemoteConnectionPending
          ) {
            if (generation !== this.host.getRequestGeneration()) this.commentReloadToken += 1
            this.syncCommentsLoad()
          }
        }
      }
    })()
  }

  private cancelActiveDraftFetch(): void {
    if (!this.activeDraftFetch) return
    this.activeDraftFetch.cancelled = true
    this.activeDraftFetch = undefined
  }

  private cancelActiveCommentBatch(): void {
    if (this.activeCommentBatch) {
      this.activeCommentBatch.cancelled = true
      this.activeCommentBatch = undefined
      this.commentReadOwner.pending = false
    }
    if (this.activeCommentPage) {
      this.activeCommentPage.cancelled = true
      this.activeCommentPage = undefined
      this.commentReadOwner.pending = false
    }
  }
}
