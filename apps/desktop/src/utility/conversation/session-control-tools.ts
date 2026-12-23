import { randomUUID } from 'node:crypto'

import type { RunSessionControlPort } from '@pact/agent-runtime'
import type {
  ConversationRepository,
  DefaultSessionSettingsRepository,
  ProjectCatalogRepository,
  SessionRepository,
} from '@pact/persistence'

import {
  DIAGNOSTIC_LOG_READ_TIMEOUT_MS,
  LEAD_HANDOFF_PROPOSAL_MAX_BYTES,
  LEAD_ROLE_ID,
  MAX_MCP_TERMINAL_TAIL_BYTES,
  MAX_TERMINALS_PER_PROJECT,
  SESSION_CONTROL_CREATE_MAX_PER_TURN,
  SESSION_CONTROL_INBOX_MAX_ITEMS,
  SESSION_CONTROL_LOGS_MAX_BYTES,
  SESSION_CONTROL_LOGS_MAX_ROWS,
  SESSION_CONTROL_MAX_HOP_DEPTH,
  SESSION_CONTROL_ORGANIZE_MAX_PER_TURN,
  SESSION_CONTROL_PAIR_MAX_SENDS,
  SESSION_CONTROL_PAIR_WINDOW_MS,
  SESSION_CONTROL_REPLY_SUMMARY_MAX_CHARS,
  SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS,
  SESSION_CONTROL_SEND_MAX_PER_TURN,
  SESSION_CONTROL_UNTRUSTED_RECEIPT_NOTICE,
  SESSION_CONTROL_UNTRUSTED_TERMINAL_NOTICE,
  clampCreatedSessionPermissionMode,
  createSessionToolInputSchema,
  crossSessionTargetExceedsSourcePrivilege,
  defaultLeadPermissionMode,
  isActiveRunEffectivelyReadOnly,
  listSessionsToolInputSchema,
  listTerminalsToolInputSchema,
  organizeSessionToolInputSchema,
  projectAssistantDisplayText,
  proposeLeadSessionActionToolInputSchema,
  readPactLogsToolInputSchema,
  readParentSessionToolInputSchema,
  readSessionToolInputSchema,
  readTerminalToolInputSchema,
  sanitizeDiagnosticFailureText,
  sendSessionMessageToolInputSchema,
  type AgentRun,
  type ContextMode,
  type ConversationPatch,
  type CreateSessionToolResult,
  type DefaultSessionSettings,
  type ListSessionsToolResult,
  type ListTerminalsToolResult,
  type OrganizeSessionToolResult,
  type OriginCrossSession,
  type ProposeLeadSessionActionToolResult,
  type ReadPactLogsToolResult,
  type ReadParentSessionToolResult,
  type ReadSessionToolResult,
  type ReadTerminalToolResult,
  type SendSessionMessageToolResult,
  type SessionCatalogPushEvent,
  type SessionControlActionSummary,
  type SessionControlOrganizeChange,
  type SessionControlTerminalSummary,
  type SessionControlToolError,
  type SessionPermissionMode,
} from '@pact/contracts'

import type {
  PreparedNewWorktree,
  SessionWorktreeManager,
} from '../session-worktree/session-worktree-manager'
import type { ConversationTerminalCoordinator } from './conversation-types'
import type { DiagnosticLogReaderFn } from './diagnostic-log-client'

import { createSideChatParentReadPort, isSessionEffectivelyReadOnly } from './collaboration-prompt'
import { sliceTerminalTailUtf8, stripTerminalAnsiAndControl } from './conversation-types'

const CREATE_WORKTREE_MCP_TIMEOUT_MS = 6_000
const TERMINAL_MCP_READ_TIMEOUT_MS = 6_000
const CROSS_SESSION_BODY_OWNER = 'pact:session-control'
const PAUSED_PRIVILEGE_REASON =
  'Received from a lower-permission session. Resume in this session when ready.'
const PAUSED_WORKFLOW_REASON =
  'This session has an active planning or review workflow. Finish or cancel it before resuming this cross-session message.'

export interface SessionControlCallerContext {
  readonly sessionId: string
  readonly runId: string
  readonly roleId: string
  readonly subagentDepth: number
  readonly isSideChat: boolean
  readonly delegationId?: string | undefined
  readonly sameSessionThroughSequence?: number | undefined
  readonly hasReviewTool: boolean
  readonly canCreateOrMessage?: boolean | undefined
  readonly canOrganize?: boolean | undefined
  readonly sourcePermissionMode?: SessionPermissionMode | undefined
  readonly sourceReadOnly?: boolean | undefined
  readonly contextMode?: ContextMode | undefined
  readonly runSignal?: AbortSignal | undefined
  readonly isTurnActive: () => boolean
}

export interface SessionControlToolBrokerDeps {
  readonly sessions: SessionRepository
  readonly conversations: ConversationRepository
  readonly projects?: ProjectCatalogRepository | undefined
  readonly defaultSettings?: DefaultSessionSettingsRepository | undefined
  readonly sessionWorktrees?: SessionWorktreeManager | undefined
  readonly terminals?: ConversationTerminalCoordinator | undefined
  readonly readDiagnosticLogs?: DiagnosticLogReaderFn | undefined
  readonly publishPatch?: ((patch: ConversationPatch) => void) | undefined
  readonly publishCatalogPush?: ((event: SessionCatalogPushEvent) => void) | undefined
  readonly scheduleTargetContinuations?: (() => void) | undefined
  readonly hasActiveSessionWork?: ((sessionId: string) => boolean) | undefined
  readonly canSteerTarget?: ((sessionId: string) => boolean) | undefined
  readonly steerQueuedTarget?:
    | ((params: {
        readonly sessionId: string
        readonly inputId: string
        readonly expectedQueueRevision: number
      }) => Promise<boolean | { readonly outcome: 'steered' | 'refused' | 'unknown' | 'conflict' }>)
    | undefined
  readonly onTitleChanged?: ((sessionId: string) => void) | undefined
  readonly onNativeMetadataChanged?: (() => void) | undefined
}

function makeToolError(
  code: SessionControlToolError['code'],
  message: string,
): SessionControlToolError {
  return { ok: false, code, message: message.slice(0, 512) }
}

function normalizeNullableBoundedText(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : null
}

function summarizeMessagePreview(text: string): string {
  const singleLine = text.replaceAll(/\s+/gu, ' ').trim()
  if (singleLine.length <= 160) return singleLine
  return `${singleLine.slice(0, 157)}…`
}

function writeSealedCrossSessionBody(
  conversations: ConversationRepository,
  sessionId: string,
  clientMessageId: string,
  content: string,
): string {
  const chunkSize = 8_192
  const started = conversations.writeConversationInput(
    { type: 'begin', sessionId, clientMessageId },
    CROSS_SESSION_BODY_OWNER,
  )
  let offset = 0
  while (offset < content.length) {
    let end = Math.min(content.length, offset + chunkSize)
    if (end < content.length) {
      const code = content.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    conversations.writeConversationInput(
      {
        type: 'append',
        sessionId,
        inputId: started.inputId,
        offset,
        text: content.slice(offset, end),
      },
      CROSS_SESSION_BODY_OWNER,
    )
    offset = end
  }
  conversations.writeConversationInput(
    { type: 'seal', sessionId, inputId: started.inputId },
    CROSS_SESSION_BODY_OWNER,
  )
  return started.inputId
}

function toDeduplicatedCreateResult(
  action: SessionControlActionSummary,
  sessions: SessionRepository,
): CreateSessionToolResult | SessionControlToolError {
  if (action.kind !== 'create_session') {
    return makeToolError('conflict', 'This native tool call ID belongs to another session action.')
  }
  const targetSession = action.targetSessionId ? sessions.find(action.targetSessionId) : undefined
  const starterDeliveryStatus: CreateSessionToolResult['starterDeliveryStatus'] =
    action.summary.deliveryStatus === 'none' ||
    action.summary.deliveryStatus === 'dispatched' ||
    action.summary.deliveryStatus === 'queued_paused'
      ? action.summary.deliveryStatus
      : action.status === 'queued_paused'
        ? 'queued_paused'
        : action.deliveredMessageId
          ? 'dispatched'
          : 'none'
  return {
    ok: true,
    actionId: action.id,
    sessionId: action.targetSessionId ?? action.id,
    projectId: action.targetProjectId,
    projectName: action.targetProjectName,
    title: action.targetSessionTitle,
    crossProject: action.crossProject,
    worktreeAttached: Boolean(action.summary.worktreeAttached),
    ...(action.summary.worktreeBranch !== undefined
      ? { worktreeBranch: action.summary.worktreeBranch }
      : {}),
    permissionMode:
      action.summary.permissionMode ?? targetSession?.settings.lead.permissionMode ?? 'ask',
    starterDeliveryStatus,
    deliveredMessageId: action.deliveredMessageId,
    ...(action.replyToCaller ? { replyToCaller: true } : {}),
    ...(action.summary.pausedReason ? { pausedReason: action.summary.pausedReason } : {}),
    deduplicated: true,
  }
}

function toDeduplicatedSendResult(
  action: SessionControlActionSummary,
): SendSessionMessageToolResult | SessionControlToolError {
  if (action.kind !== 'send_session_message') {
    return makeToolError('conflict', 'This native tool call ID belongs to another session action.')
  }
  const deliveryStatus: SendSessionMessageToolResult['deliveryStatus'] =
    action.summary.deliveryStatus === 'dispatched' ||
    action.summary.deliveryStatus === 'queued' ||
    action.summary.deliveryStatus === 'queued_paused' ||
    action.summary.deliveryStatus === 'steered' ||
    action.summary.deliveryStatus === 'coalesced'
      ? action.summary.deliveryStatus
      : action.status === 'queued_paused'
        ? 'queued_paused'
        : 'dispatched'
  return {
    ok: true,
    actionId: action.id,
    targetSessionId: action.targetSessionId ?? action.id,
    targetProjectId: action.targetProjectId,
    targetSessionTitle: action.targetSessionTitle,
    crossProject: action.crossProject,
    deliveryStatus,
    deliveredMessageId: action.deliveredMessageId,
    hopDepth: Math.max(1, Math.min(SESSION_CONTROL_MAX_HOP_DEPTH, action.hopDepth)),
    ...(action.summary.coalescedCount !== undefined
      ? { coalescedCount: action.summary.coalescedCount }
      : {}),
    ...(action.replyToCaller ? { replyToCaller: true } : {}),
    ...(action.summary.pausedReason ? { pausedReason: action.summary.pausedReason } : {}),
    deduplicated: true,
  }
}

function toDeduplicatedOrganizeResult(
  action: SessionControlActionSummary,
): OrganizeSessionToolResult | SessionControlToolError {
  if (action.kind !== 'organize_session') {
    return makeToolError('conflict', 'This native tool call ID belongs to another session action.')
  }
  return {
    ok: true,
    actionId: action.id,
    sessionId: action.targetSessionId ?? action.sourceSessionId,
    projectId: action.targetProjectId,
    title: action.summary.newTitle ?? action.targetSessionTitle,
    pinned: action.summary.pinned ?? false,
    groupId: action.summary.groupId ?? null,
    groupName: action.summary.groupName ?? null,
    changes: action.summary.changes ?? [],
    deduplicated: true,
  }
}

/**
 * Single deep owner for Pact's cross-session inspection, diagnostics, and direct Lead controls.
 *
 * Enforces caller tier isolation, read-only workflow stage lockout, monotonic permission lattice
 * clamping, per-turn & sliding-window loop guards, `(source_run_id, native_call_id)` idempotency,
 * 10-second MCP budget compliance (synchronous SQLite commit + non-blocking async target dispatch),
 * receipt persistence, and live sidebar catalog push emission.
 */
export class SessionControlToolBroker {
  private disposed = false
  private readonly activeControllers = new Set<AbortController>()
  private readonly runWriteTails = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: SessionControlToolBrokerDeps) {}

  private withRunWriteLock<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.runWriteTails.get(runId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    const tracked = next.finally(() => {
      if (this.runWriteTails.get(runId) === tracked) {
        this.runWriteTails.delete(runId)
      }
    })
    this.runWriteTails.set(runId, tracked)
    return next
  }

  static isReadAuthorized(context: SessionControlCallerContext): boolean {
    if (context.contextMode === 'clean_brief') return false
    if (context.isSideChat) return false
    if (context.delegationId) return false
    if (context.subagentDepth !== 0) return false
    if (context.hasReviewTool) return false
    const isMainLeadRoot = context.roleId === LEAD_ROLE_ID
    const isUserDirectSpecialist = context.roleId !== LEAD_ROLE_ID
    return isMainLeadRoot || isUserDirectSpecialist
  }

  static isMainLeadRoot(context: SessionControlCallerContext): boolean {
    return SessionControlToolBroker.isReadAuthorized(context) && context.roleId === LEAD_ROLE_ID
  }

  static isSideChatParentReadAuthorized(context: SessionControlCallerContext): boolean {
    if (!context.isSideChat) return false
    if (context.contextMode === 'clean_brief') return false
    if (context.delegationId) return false
    if (context.subagentDepth !== 0) return false
    if (context.hasReviewTool) return false
    return true
  }

  private resolveProjectName(projectId: string): string {
    return this.deps.projects?.find(projectId)?.name.slice(0, 200) ?? 'Project'
  }

  private resolveTargetProject(projectId: string): {
    readonly id: string
    readonly name: string
    readonly kind: 'git' | 'directory'
  } | null {
    const project = this.deps.projects?.find(projectId)
    if (!project || project.archivedAt) return null
    return { id: project.id, name: project.name.slice(0, 200), kind: project.kind }
  }

  private resolveActiveAnchorRunId(sessionId: string): string | undefined {
    const activeRunId = this.deps.conversations.findActiveRunId(sessionId)
    if (activeRunId) return activeRunId
    const activeTask = this.deps.conversations.collaboration(sessionId)
    if (
      activeTask &&
      activeTask.status === 'running' &&
      this.deps.conversations.findRun(activeTask.runId)
    ) {
      return activeTask.runId
    }
    return undefined
  }

  private enqueueCrossSessionInputTx(params: {
    readonly targetSessionId: string
    readonly targetLeadAgentId: 'claude' | 'codex' | 'agy'
    readonly content: string
    readonly originCrossSession: OriginCrossSession
    readonly pauseForPrivilege: boolean
    readonly pauseReason?: string | undefined
    readonly allowCoalesce?: boolean | undefined
  }): {
    readonly clientMessageId: string
    readonly deliveryStatus: 'dispatched' | 'queued' | 'queued_paused' | 'coalesced'
    readonly coalescedCount?: number | undefined
    readonly queueRevision: number
    readonly targetPatch: ConversationPatch
  } {
    const shouldPause = params.pauseForPrivilege || Boolean(params.pauseReason)
    if (params.allowCoalesce !== false) {
      const coalesced = this.deps.conversations.coalesceCrossSessionQueuedInput({
        targetSessionId: params.targetSessionId,
        content: params.content,
        originCrossSession: params.originCrossSession,
        initialQueueState: shouldPause ? 'paused' : 'queued',
        ...(shouldPause
          ? {
              initialQueueReason: params.pauseReason ?? PAUSED_PRIVILEGE_REASON,
              ...(params.pauseForPrivilege
                ? { initialQueueReasonCode: 'cross_session_permission' as const }
                : {}),
            }
          : {}),
      })
      if (coalesced.kind === 'coalesced') {
        return {
          clientMessageId: coalesced.clientMessageId,
          deliveryStatus: coalesced.deliveryStatus,
          coalescedCount: coalesced.coalescedCount,
          queueRevision: coalesced.targetPatch.queue?.revision ?? 0,
          targetPatch: coalesced.targetPatch,
        }
      }
    }

    const clientMessageId = randomUUID()
    const bodyInputId = writeSealedCrossSessionBody(
      this.deps.conversations,
      params.targetSessionId,
      clientMessageId,
      params.content,
    )
    const activeAnchorRunId = this.resolveActiveAnchorRunId(params.targetSessionId)
    const targetBusy =
      Boolean(activeAnchorRunId) ||
      Boolean(this.deps.hasActiveSessionWork?.(params.targetSessionId)) ||
      this.deps.conversations.collaboration(params.targetSessionId)?.status === 'running'
    const anchorRunId = targetBusy ? activeAnchorRunId : undefined
    const targetPatch = this.deps.conversations.receiveQueuedInput(
      {
        sessionId: params.targetSessionId,
        clientMessageId,
        content: params.content,
        expectedCommentsRevision: 0,
        commentIds: [],
        freezeDrafts: false,
        route: { type: 'agent', agentId: params.targetLeadAgentId },
      },
      bodyInputId,
      params.targetLeadAgentId,
      CROSS_SESSION_BODY_OWNER,
      anchorRunId,
      targetBusy || shouldPause,
      {
        originCrossSession: params.originCrossSession,
        initialQueueState: shouldPause ? 'paused' : 'queued',
        ...(shouldPause
          ? {
              initialQueueReason: params.pauseReason ?? PAUSED_PRIVILEGE_REASON,
              ...(params.pauseForPrivilege
                ? { initialQueueReasonCode: 'cross_session_permission' as const }
                : {}),
            }
          : {}),
        targetRoleId: LEAD_ROLE_ID,
        targetRoleSlug: LEAD_ROLE_ID,
      },
    )
    return {
      clientMessageId,
      targetPatch,
      queueRevision: targetPatch.queue?.revision ?? 0,
      deliveryStatus: shouldPause ? 'queued_paused' : targetBusy ? 'queued' : 'dispatched',
    }
  }

  private async prepareWorktreeWithinMcpBudget(
    projectId: string,
    options: { readonly baseRef?: string | undefined; readonly branchName?: string | undefined },
    signal: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly prepared: PreparedNewWorktree }
    | { readonly ok: false; readonly error: SessionControlToolError }
  > {
    const manager = this.deps.sessionWorktrees
    if (!manager) {
      return {
        ok: false,
        error: makeToolError('unavailable', 'Isolated worktrees are unavailable in this runtime.'),
      }
    }
    let timedOutOrAborted = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const preparePromise = manager.prepareNewWorktree(projectId, options)
    // Always rollback an orphaned worktree if preparation resolves after our MCP budget elapsed.
    const safePrepare = preparePromise.then(
      async (prepared) => {
        if (timedOutOrAborted || signal.aborted || this.disposed) {
          await prepared.rollback().catch(() => undefined)
          return undefined
        }
        return prepared
      },
      (error: unknown) => {
        if (timedOutOrAborted || signal.aborted || this.disposed) return undefined
        throw error
      },
    )
    try {
      const prepared = await new Promise<PreparedNewWorktree | undefined>((resolve, reject) => {
        const onAbort = (): void => {
          timedOutOrAborted = true
          reject(new Error('Worktree creation was cancelled before completion.'))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          timedOutOrAborted = true
          signal.removeEventListener('abort', onAbort)
          reject(new Error('Worktree creation exceeded the interactive tool time budget.'))
        }, CREATE_WORKTREE_MCP_TIMEOUT_MS)
        safePrepare.then(
          (result) => {
            if (timer) clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve(result)
            return undefined
          },
          (error: unknown) => {
            if (timer) clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            reject(error)
            return undefined
          },
        )
      })
      if (!prepared) {
        return {
          ok: false,
          error: makeToolError('unavailable', 'Worktree creation was cancelled before completion.'),
        }
      }
      return { ok: true, prepared }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Isolated worktree could not be created.'
      return { ok: false, error: makeToolError('unavailable', message) }
    }
  }

  createPortForRun(context: SessionControlCallerContext): RunSessionControlPort | undefined {
    if (this.disposed) {
      return undefined
    }
    if (!SessionControlToolBroker.isReadAuthorized(context)) {
      if (!SessionControlToolBroker.isSideChatParentReadAuthorized(context)) {
        return undefined
      }
      return createSideChatParentReadPort(
        async (
          rawInput: unknown,
          signal?: AbortSignal,
        ): Promise<ReadParentSessionToolResult | SessionControlToolError> => {
          if (this.disposed) {
            return makeToolError('unavailable', 'Pact session control service is shutting down.')
          }
          if (
            !SessionControlToolBroker.isSideChatParentReadAuthorized(context) ||
            !context.isTurnActive() ||
            context.runSignal?.aborted ||
            signal?.aborted
          ) {
            return makeToolError(
              'unauthorized_caller',
              'This side-chat parent read capability is unavailable or belongs to a retired turn.',
            )
          }
          const parsed = readParentSessionToolInputSchema.safeParse(rawInput ?? {})
          if (!parsed.success) {
            return makeToolError(
              'invalid_arguments',
              parsed.error.issues[0]?.message ?? 'Invalid read_parent_session arguments.',
            )
          }
          try {
            return (
              this.deps.sessions.readParentForSideChat({
                sideChatSessionId: context.sessionId,
                ...parsed.data,
              }) ?? makeToolError('not_found', 'Parent session is unavailable or archived.')
            )
          } catch {
            return makeToolError('internal_error', 'Failed to read parent session updates.')
          }
        },
      )
    }

    const isMainLead = SessionControlToolBroker.isMainLeadRoot(context)
    const canOrganize = isMainLead && context.canOrganize !== false
    const canCreateOrMessage = isMainLead && context.canCreateOrMessage === true
    const canProposeLeadHandoff = !isMainLead && SessionControlToolBroker.isReadAuthorized(context)

    const assertActive = (): SessionControlToolError | undefined => {
      if (this.disposed) {
        return makeToolError('unavailable', 'Pact session control service is shutting down.')
      }
      if (!SessionControlToolBroker.isReadAuthorized(context)) {
        return makeToolError(
          'unauthorized_caller',
          'This turn is not authorized to invoke Pact session inspection tools.',
        )
      }
      if (!context.isTurnActive()) {
        return makeToolError(
          'unauthorized_caller',
          'This Pact session capability belongs to a retired root turn.',
        )
      }
      return undefined
    }

    const assertMainLeadWrite = (
      requireCreateOrMessage: boolean,
    ): SessionControlToolError | undefined => {
      const denied = assertActive()
      if (denied) return denied
      if (!isMainLead) {
        return makeToolError(
          'unauthorized_caller',
          'Only the main session Lead may create, message, or organize sessions.',
        )
      }
      if (requireCreateOrMessage && !canCreateOrMessage) {
        return makeToolError(
          'unauthorized_caller',
          'Creating or messaging other sessions is disabled during read-only workflow stages.',
        )
      }
      if (!requireCreateOrMessage && !canOrganize) {
        return makeToolError(
          'unauthorized_caller',
          'Session organization is not enabled for this turn.',
        )
      }
      return undefined
    }

    const validateCreateSession = (
      rawInput: unknown,
    ): { readonly ok: true; readonly plannedSessionId: string } | SessionControlToolError => {
      const denied = assertMainLeadWrite(true)
      if (denied) return denied
      const parsed = createSessionToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid create_session arguments.',
        )
      }
      const sourceSession = this.deps.sessions.find(context.sessionId)
      if (!sourceSession || sourceSession.status === 'archived') {
        return makeToolError('unavailable', 'The source session is unavailable.')
      }
      const targetProjectId = parsed.data.projectId ?? sourceSession.projectId
      const targetProject = this.resolveTargetProject(targetProjectId)
      if (!targetProject) {
        return makeToolError('not_found', 'Target project does not exist or is archived.')
      }
      if (parsed.data.useWorktree && targetProject.kind !== 'git') {
        return makeToolError('invalid_arguments', 'Isolated worktrees require a Git project.')
      }
      if (parsed.data.useWorktree && !this.deps.sessionWorktrees) {
        return makeToolError('unavailable', 'Isolated worktrees are unavailable in this runtime.')
      }
      if (parsed.data.groupId) {
        const group = this.deps.sessions.readSessionGroup({
          projectId: targetProjectId,
          groupId: parsed.data.groupId,
        })
        if (!group.exists) {
          return makeToolError('not_found', 'Target session group does not exist in this project.')
        }
      }
      if (
        this.deps.conversations.countSessionControlActionsForRun(context.runId, 'create_session') >=
        SESSION_CONTROL_CREATE_MAX_PER_TURN
      ) {
        return makeToolError(
          'rate_limited',
          `At most ${SESSION_CONTROL_CREATE_MAX_PER_TURN} session may be created per Lead turn.`,
        )
      }
      if (parsed.data.replyToCaller && !parsed.data.initialPrompt) {
        return makeToolError(
          'invalid_arguments',
          'replyToCaller requires initialPrompt so the new session has a run to report back from.',
        )
      }
      if (parsed.data.initialPrompt) {
        const incomingHop = this.deps.conversations.readRunTriggerOriginHopDepth(context.runId)
        const nextHop = incomingHop + 1
        if (nextHop > SESSION_CONTROL_MAX_HOP_DEPTH) {
          return makeToolError(
            'hop_limit_exceeded',
            `Cross-session starter delivery exceeded the maximum chain depth (${SESSION_CONTROL_MAX_HOP_DEPTH}).`,
          )
        }
        if (parsed.data.replyToCaller && nextHop >= SESSION_CONTROL_MAX_HOP_DEPTH) {
          return makeToolError(
            'hop_limit_exceeded',
            `replyToCaller cannot be enabled at maximum cross-session chain depth (${SESSION_CONTROL_MAX_HOP_DEPTH}).`,
          )
        }
      }
      return { ok: true, plannedSessionId: randomUUID() }
    }

    const validateSendSessionMessage = (
      rawInput: unknown,
    ): { readonly ok: true } | SessionControlToolError => {
      const denied = assertMainLeadWrite(true)
      if (denied) return denied
      const parsed = sendSessionMessageToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid send_session_message arguments.',
        )
      }
      if (parsed.data.targetSessionId === context.sessionId) {
        return makeToolError(
          'invalid_arguments',
          'Cannot send a cross-session message to the current session.',
        )
      }
      const sourceSession = this.deps.sessions.find(context.sessionId)
      const targetSession = this.deps.sessions.find(parsed.data.targetSessionId)
      if (!sourceSession || sourceSession.status === 'archived') {
        return makeToolError('unavailable', 'The source session is unavailable.')
      }
      if (
        !targetSession ||
        targetSession.status === 'archived' ||
        Boolean(targetSession.parentSessionId) ||
        !this.resolveTargetProject(targetSession.projectId)
      ) {
        return makeToolError('not_found', 'Target session does not exist or is archived.')
      }
      const targetProject = this.resolveTargetProject(targetSession.projectId)
      if (!targetProject) {
        return makeToolError('not_found', 'Target session project is unavailable or archived.')
      }
      if (
        this.deps.conversations.archives.blocksSession(targetSession.id) ||
        this.deps.conversations.nativeRecoveryBlocksInput(targetSession.id, 'interactive_send')
      ) {
        return makeToolError(
          'conflict',
          'Target session is currently blocked by archival or recovery.',
        )
      }
      if (
        this.deps.conversations.countSessionControlActionsForRun(
          context.runId,
          'send_session_message',
        ) >= SESSION_CONTROL_SEND_MAX_PER_TURN
      ) {
        return makeToolError(
          'rate_limited',
          `At most ${SESSION_CONTROL_SEND_MAX_PER_TURN} cross-session messages may be sent per Lead turn.`,
        )
      }
      const incomingHop = this.deps.conversations.readRunTriggerOriginHopDepth(context.runId)
      const nextHop = incomingHop + 1
      if (nextHop > SESSION_CONTROL_MAX_HOP_DEPTH) {
        return makeToolError(
          'hop_limit_exceeded',
          `Cross-session messaging exceeded the maximum chain depth (${SESSION_CONTROL_MAX_HOP_DEPTH}).`,
        )
      }
      if (parsed.data.replyToCaller && nextHop >= SESSION_CONTROL_MAX_HOP_DEPTH) {
        return makeToolError(
          'hop_limit_exceeded',
          `replyToCaller cannot be enabled at maximum cross-session chain depth (${SESSION_CONTROL_MAX_HOP_DEPTH}).`,
        )
      }
      const windowSince = new Date(Date.now() - SESSION_CONTROL_PAIR_WINDOW_MS).toISOString()
      if (
        this.deps.conversations.countRecentCrossSessionSends(
          context.sessionId,
          targetSession.id,
          windowSince,
        ) >= SESSION_CONTROL_PAIR_MAX_SENDS
      ) {
        return makeToolError(
          'rate_limited',
          'Too many recent messages were sent to this target session. Wait before sending again.',
        )
      }
      const existingReceived = this.deps.conversations.readReceivedInput(targetSession.id)
      if (existingReceived) {
        const existingOrigin = existingReceived.metadata.originCrossSession
        if (!existingOrigin) {
          return makeToolError(
            'conflict',
            'Target session already has a pending queued user message waiting to be delivered.',
          )
        }
        if (parsed.data.delivery === 'steer') {
          return makeToolError(
            'conflict',
            'Target session already has a waiting message; use delivery "auto" or "queue" to coalesce.',
          )
        }
        if ((existingOrigin.coalescedCount ?? 1) >= SESSION_CONTROL_INBOX_MAX_ITEMS) {
          return makeToolError(
            'conflict',
            `Target session cross-session inbox is full (max ${SESSION_CONTROL_INBOX_MAX_ITEMS} pending messages).`,
          )
        }
      }
      return { ok: true }
    }

    const validateOrganizeSession = (
      rawInput: unknown,
    ): { readonly ok: true } | SessionControlToolError => {
      const denied = assertMainLeadWrite(false)
      if (denied) return denied
      const parsed = organizeSessionToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid organize_session arguments.',
        )
      }
      const targetSessionId = parsed.data.sessionId ?? context.sessionId
      const targetSession = this.deps.sessions.find(targetSessionId)
      if (
        !targetSession ||
        targetSession.status === 'archived' ||
        Boolean(targetSession.parentSessionId) ||
        !this.resolveTargetProject(targetSession.projectId)
      ) {
        return makeToolError('not_found', 'Target session does not exist or is archived.')
      }
      if (parsed.data.groupId !== undefined && parsed.data.groupId !== null) {
        const group = this.deps.sessions.readSessionGroup({
          projectId: targetSession.projectId,
          groupId: parsed.data.groupId,
        })
        if (!group.exists) {
          return makeToolError('not_found', 'Target session group does not exist in this project.')
        }
      }
      if (
        this.deps.conversations.countSessionControlActionsForRun(
          context.runId,
          'organize_session',
        ) >= SESSION_CONTROL_ORGANIZE_MAX_PER_TURN
      ) {
        return makeToolError(
          'rate_limited',
          `At most ${SESSION_CONTROL_ORGANIZE_MAX_PER_TURN} session organization updates are allowed per Lead turn.`,
        )
      }
      return { ok: true }
    }

    return {
      canCreateOrMessage,
      canOrganize,
      canProposeLeadHandoff,

      listSessions: async (
        rawInput: unknown,
      ): Promise<ListSessionsToolResult | SessionControlToolError> => {
        const denied = assertActive()
        if (denied) return denied
        const parsed = listSessionsToolInputSchema.safeParse(rawInput ?? {})
        if (!parsed.success) {
          return makeToolError(
            'invalid_arguments',
            parsed.error.issues[0]?.message ?? 'Invalid list_sessions arguments.',
          )
        }
        try {
          return this.deps.sessions.listForSessionControl(parsed.data)
        } catch {
          return makeToolError('internal_error', 'Failed to list Pact sessions.')
        }
      },

      readSession: async (
        rawInput: unknown,
      ): Promise<ReadSessionToolResult | SessionControlToolError> => {
        const denied = assertActive()
        if (denied) return denied
        const parsed = readSessionToolInputSchema.safeParse(rawInput ?? {})
        if (!parsed.success) {
          return makeToolError(
            'invalid_arguments',
            parsed.error.issues[0]?.message ?? 'Invalid read_session arguments.',
          )
        }
        try {
          const same = parsed.data.sessionId === context.sessionId
          if (same && !Number.isSafeInteger(context.sameSessionThroughSequence)) {
            return makeToolError(
              'unauthorized_caller',
              'This Turn has no current-session history grant.',
            )
          }
          const result = this.deps.sessions.readForSessionControl(
            parsed.data,
            same ? context.sameSessionThroughSequence : undefined,
          )
          if (!result) {
            return makeToolError('not_found', 'Session not found.')
          }
          return result
        } catch {
          return makeToolError('internal_error', 'Failed to read session excerpt.')
        }
      },

      readPactLogs: async (
        rawInput: unknown,
        signal?: AbortSignal,
      ): Promise<ReadPactLogsToolResult | SessionControlToolError> => {
        const denied = assertActive()
        if (denied) return denied
        const parsed = readPactLogsToolInputSchema.safeParse(rawInput ?? {})
        if (!parsed.success) {
          return makeToolError(
            'invalid_arguments',
            parsed.error.issues[0]?.message ?? 'Invalid read_pact_logs arguments.',
          )
        }

        const input = parsed.data
        const includeRunFailures = input.includeRunFailures !== false
        const warnings: string[] = []
        let runFailures: ReadPactLogsToolResult['runFailures'] = []
        let failuresTruncated = false

        const MAX_RUN_FAILURES_BYTES = 12 * 1024
        const ENVELOPE_RESERVE_BYTES = 1024
        let failuresBytes = 2

        if (includeRunFailures) {
          try {
            const failureResult = this.deps.conversations.listSanitizedRunFailures(
              {
                ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
                ...(input.runId !== undefined ? { runId: input.runId } : {}),
                ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
                ...(input.since !== undefined ? { since: input.since } : {}),
              },
              SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS,
            )
            failuresTruncated = failureResult.truncated
            const boundedFailures: ReadPactLogsToolResult['runFailures'] = []
            for (const failure of failureResult.failures) {
              const itemBytes =
                Buffer.byteLength(JSON.stringify(failure), 'utf8') +
                (boundedFailures.length > 0 ? 1 : 0)
              if (failuresBytes + itemBytes > MAX_RUN_FAILURES_BYTES) {
                failuresTruncated = true
                break
              }
              boundedFailures.push(failure)
              failuresBytes += itemBytes
            }
            runFailures = boundedFailures
          } catch {
            warnings.push('Sanitized run failure summaries could not be queried.')
          }
        }

        let logDirectoryAvailable = false
        let entries: ReadPactLogsToolResult['entries'] = []
        let entriesTruncated = false

        if (this.deps.readDiagnosticLogs) {
          const localController = new AbortController()
          this.activeControllers.add(localController)
          const signals = [
            localController.signal,
            ...(context.runSignal ? [context.runSignal] : []),
            ...(signal ? [signal] : []),
          ]
          const mergedSignal =
            signals.length === 1 ? localController.signal : AbortSignal.any(signals)
          try {
            const entriesByteBudget = Math.max(
              1024,
              SESSION_CONTROL_LOGS_MAX_BYTES - ENVELOPE_RESERVE_BYTES - failuresBytes,
            )
            const logResult = await this.deps.readDiagnosticLogs(
              {
                ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
                ...(input.runId !== undefined ? { runId: input.runId } : {}),
                ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
                ...(input.level !== undefined ? { level: input.level } : {}),
                ...(input.operation !== undefined ? { operation: input.operation } : {}),
                ...(input.since !== undefined ? { since: input.since } : {}),
                limit: input.limit ?? SESSION_CONTROL_LOGS_MAX_ROWS,
                maxBytes: entriesByteBudget,
                deadlineAt: Date.now() + DIAGNOSTIC_LOG_READ_TIMEOUT_MS,
              },
              mergedSignal,
            )
            if (logResult.ok) {
              logDirectoryAvailable = true
              entries = logResult.entries
              entriesTruncated = logResult.truncated
              if (logResult.warnings) {
                for (const warning of logResult.warnings) {
                  if (warnings.length < 8) warnings.push(warning)
                }
              }
            } else {
              logDirectoryAvailable = logResult.code !== 'UNAVAILABLE'
              warnings.push(logResult.message.slice(0, 240))
            }
          } catch {
            warnings.push('Diagnostic log reader failed unexpectedly.')
          } finally {
            this.activeControllers.delete(localController)
          }
        } else {
          warnings.push('Diagnostic log reader is not connected in this runtime.')
        }

        const postReadDenied = assertActive()
        if (postReadDenied) return postReadDenied

        const boundedEntries = [...entries]
        const boundedFailures = [...runFailures]
        const boundedWarnings = warnings.slice(0, 8)
        let truncated = entriesTruncated || failuresTruncated

        const buildResult = (): ReadPactLogsToolResult => ({
          ok: true,
          order: 'newest_first',
          logDirectoryAvailable,
          entries: boundedEntries,
          runFailures: boundedFailures,
          truncated,
          ...(boundedWarnings.length > 0 ? { warnings: boundedWarnings } : {}),
        })

        let finalResult = buildResult()
        while (
          Buffer.byteLength(JSON.stringify(finalResult), 'utf8') > SESSION_CONTROL_LOGS_MAX_BYTES
        ) {
          truncated = true
          if (boundedEntries.length > 0) {
            boundedEntries.pop()
          } else if (boundedFailures.length > 0) {
            boundedFailures.pop()
          } else if (boundedWarnings.length > 0) {
            boundedWarnings.pop()
          } else {
            break
          }
          finalResult = buildResult()
        }

        return finalResult
      },

      listTerminals: async (
        rawInput: unknown,
        signal?: AbortSignal,
      ): Promise<ListTerminalsToolResult | SessionControlToolError> => {
        const denied = assertActive()
        if (denied) return denied
        if (signal?.aborted || context.runSignal?.aborted) {
          return makeToolError('unavailable', 'Terminal listing was cancelled.')
        }
        const parsed = listTerminalsToolInputSchema.safeParse(rawInput ?? {})
        if (!parsed.success) {
          return makeToolError(
            'invalid_arguments',
            parsed.error.issues[0]?.message ?? 'Invalid list_terminals arguments.',
          )
        }
        const callerSession = this.deps.sessions.find(context.sessionId)
        if (!callerSession || callerSession.status === 'archived') {
          return makeToolError('not_found', 'Current session does not exist or is archived.')
        }
        const terminalCoordinator = this.deps.terminals
        if (!terminalCoordinator?.listProjectTerminalSummaries) {
          return makeToolError('unavailable', 'Terminal inspection is unavailable in this runtime.')
        }
        try {
          const projectSummaries = terminalCoordinator
            .listProjectTerminalSummaries(callerSession.projectId)
            .filter((entry) => entry.projectId === callerSession.projectId)
            .slice(0, MAX_TERMINALS_PER_PROJECT)
          const terminals: SessionControlTerminalSummary[] = projectSummaries.map((entry) => ({
            terminalId: entry.id,
            index: entry.index,
            title: entry.title,
            cwd: entry.cwd,
            worktreeBranch: normalizeNullableBoundedText(entry.worktreeBranch, 255),
            state: entry.state,
            hasActiveChild: entry.hasActiveChild,
            foregroundCommand: normalizeNullableBoundedText(entry.foregroundCommand, 128),
            exitCode: entry.exitCode ?? null,
            exitSignal: normalizeNullableBoundedText(entry.exitSignal, 32),
            cols: entry.cols,
            rows: entry.rows,
          }))
          return {
            ok: true,
            projectId: callerSession.projectId,
            terminals,
            total: terminals.length,
          }
        } catch {
          return makeToolError('internal_error', 'Failed to list project terminals.')
        }
      },

      readTerminal: async (
        rawInput: unknown,
        signal?: AbortSignal,
      ): Promise<ReadTerminalToolResult | SessionControlToolError> => {
        const denied = assertActive()
        if (denied) return denied
        const parsed = readTerminalToolInputSchema.safeParse(rawInput ?? {})
        if (!parsed.success) {
          return makeToolError(
            'invalid_arguments',
            parsed.error.issues[0]?.message ?? 'Invalid read_terminal arguments.',
          )
        }
        const callerSession = this.deps.sessions.find(context.sessionId)
        if (!callerSession || callerSession.status === 'archived') {
          return makeToolError('not_found', 'Current session does not exist or is archived.')
        }
        const terminalCoordinator = this.deps.terminals
        if (
          !terminalCoordinator?.findTerminalSummary ||
          !terminalCoordinator.readPlainTailForContext
        ) {
          return makeToolError('unavailable', 'Terminal inspection is unavailable in this runtime.')
        }
        const preSummary = terminalCoordinator.findTerminalSummary(parsed.data.terminalId)
        if (!preSummary || preSummary.projectId !== callerSession.projectId) {
          return makeToolError('not_found', 'Terminal not found in this project.')
        }

        const clampedMaxBytes = Math.min(
          MAX_MCP_TERMINAL_TAIL_BYTES,
          Math.max(256, parsed.data.maxBytes ?? MAX_MCP_TERMINAL_TAIL_BYTES),
        )
        const localController = new AbortController()
        this.activeControllers.add(localController)
        const timeout = setTimeout(() => localController.abort(), TERMINAL_MCP_READ_TIMEOUT_MS)
        const signals = [
          localController.signal,
          ...(context.runSignal ? [context.runSignal] : []),
          ...(signal ? [signal] : []),
        ]
        const mergedSignal =
          signals.length === 1 ? localController.signal : AbortSignal.any(signals)

        let tailResult:
          | Awaited<
              ReturnType<NonNullable<ConversationTerminalCoordinator['readPlainTailForContext']>>
            >
          | undefined
        try {
          if (mergedSignal.aborted) {
            return assertActive() ?? makeToolError('unavailable', 'Terminal read was cancelled.')
          }
          const readPromise = terminalCoordinator.readPlainTailForContext(
            parsed.data.terminalId,
            clampedMaxBytes,
          )
          // Suppress unhandled rejection if abort wins the race.
          void readPromise.catch(() => undefined)
          let onAbort: (() => void) | undefined
          const abortPromise = new Promise<undefined>((resolve) => {
            onAbort = () => resolve(undefined)
            mergedSignal.addEventListener('abort', onAbort, { once: true })
          })
          try {
            tailResult = await Promise.race([readPromise, abortPromise])
          } finally {
            if (onAbort) mergedSignal.removeEventListener('abort', onAbort)
          }
        } catch {
          return makeToolError('internal_error', 'Failed to read terminal output.')
        } finally {
          clearTimeout(timeout)
          this.activeControllers.delete(localController)
        }

        const postDenied = assertActive()
        if (postDenied) return postDenied
        if (mergedSignal.aborted || !tailResult) {
          return makeToolError('unavailable', 'Terminal read timed out or was cancelled.')
        }
        const postCallerSession = this.deps.sessions.find(context.sessionId)
        if (
          !postCallerSession ||
          postCallerSession.status === 'archived' ||
          postCallerSession.projectId !== callerSession.projectId
        ) {
          return makeToolError('not_found', 'Current session does not exist or is archived.')
        }
        const postSummary = terminalCoordinator.findTerminalSummary(parsed.data.terminalId)
        if (!postSummary || postSummary.projectId !== callerSession.projectId) {
          return makeToolError('not_found', 'Terminal not found in this project.')
        }
        if (!tailResult.ok) {
          return makeToolError(
            tailResult.error.code === 'INTERNAL' ? 'internal_error' : 'unavailable',
            tailResult.error.message,
          )
        }

        const cleaned = stripTerminalAnsiAndControl(tailResult.value.text)
        const sliced = sliceTerminalTailUtf8(cleaned, clampedMaxBytes)
        const bytes = Buffer.byteLength(sliced.text, 'utf8')
        return {
          ok: true,
          untrustedTerminalOutput: true,
          untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_TERMINAL_NOTICE,
          terminalId: postSummary.id,
          projectId: postSummary.projectId,
          title: postSummary.title,
          cwd: postSummary.cwd,
          worktreeBranch: normalizeNullableBoundedText(postSummary.worktreeBranch, 255),
          state: postSummary.state,
          hasActiveChild: postSummary.hasActiveChild,
          foregroundCommand: normalizeNullableBoundedText(postSummary.foregroundCommand, 128),
          exitCode: tailResult.value.exitCode ?? postSummary.exitCode ?? null,
          truncated: tailResult.value.truncated || sliced.clamped,
          bytes,
          text: sliced.text,
        }
      },

      createSession: (
        rawInput: unknown,
        options,
      ): Promise<CreateSessionToolResult | SessionControlToolError> =>
        this.withRunWriteLock(context.runId, async () => {
          if (options.signal?.aborted) {
            return makeToolError(
              'unavailable',
              'This session control call was cancelled before execution.',
            )
          }
          const denied = assertMainLeadWrite(true)
          if (denied) return denied
          const existingAction = this.deps.conversations.findSessionControlActionByCall(
            context.runId,
            options.nativeCallId,
          )
          if (existingAction) {
            return toDeduplicatedCreateResult(existingAction, this.deps.sessions)
          }
          const precheck = validateCreateSession(rawInput)
          if (!precheck.ok) return precheck
          const input = createSessionToolInputSchema.parse(rawInput ?? {})
          const sourceSession = this.deps.sessions.find(context.sessionId)
          if (!sourceSession) {
            return makeToolError('unavailable', 'The source session is unavailable.')
          }
          const targetProjectId = input.projectId ?? sourceSession.projectId
          const targetProject = this.resolveTargetProject(targetProjectId)
          if (!targetProject) {
            return makeToolError('not_found', 'Target project does not exist or is archived.')
          }
          const sourcePermission: SessionPermissionMode =
            context.sourcePermissionMode ?? sourceSession.settings.lead.permissionMode ?? 'ask'
          const sourceReadOnly =
            context.sourceReadOnly ?? isSessionEffectivelyReadOnly(sourceSession)

          const resolveClampedSettings = (): {
            readonly clampedPermission: SessionPermissionMode
            readonly clampedSettings: DefaultSessionSettings
          } => {
            const defaultsState =
              this.deps.defaultSettings?.readProjectDefaultsState(targetProjectId)
            const effectiveDefaults = defaultsState?.effective?.settings
            const baseDefaults: DefaultSessionSettings = effectiveDefaults
              ? {
                  lead: { ...effectiveDefaults.lead },
                  roles: effectiveDefaults.roles.map((r) => ({ ...r })),
                  ...(effectiveDefaults.permissionMode
                    ? { permissionMode: effectiveDefaults.permissionMode }
                    : {}),
                }
              : {
                  lead: {
                    agentId: sourceSession.settings.lead.agentId,
                    model: sourceSession.settings.lead.model,
                    effort: sourceSession.settings.lead.effort,
                    speed: sourceSession.settings.lead.speed,
                    ...(sourceSession.settings.lead.capability
                      ? { capability: sourceSession.settings.lead.capability }
                      : {}),
                    instructions: sourceSession.settings.lead.instructions ?? '',
                  },
                  roles: sourceSession.settings.roles
                    .filter((r) => !r.retiredAt)
                    .map((r, index) => {
                      const role: DefaultSessionSettings['roles'][number] = {
                        id: r.id,
                        slug: r.slug,
                        isBuiltin: r.isBuiltin,
                        displayName: r.displayName,
                        specialty: r.specialty,
                        capability: r.capability,
                        agentId: r.agentId,
                        model: r.model,
                        effort: r.effort,
                        speed: r.speed,
                        instructions: r.instructions,
                        position: r.position ?? index,
                      }
                      if (r.writeScope) role.writeScope = [...r.writeScope]
                      return role
                    }),
                  // Never inherit source session's explicit Full consent when target lacks saved defaults.
                  permissionMode: defaultLeadPermissionMode(sourceSession.settings.lead.agentId),
                }
            const targetDefaultPermission: SessionPermissionMode =
              baseDefaults.permissionMode ?? defaultLeadPermissionMode(baseDefaults.lead.agentId)
            const clampedPermission = clampCreatedSessionPermissionMode(
              targetDefaultPermission,
              sourcePermission,
              sourceReadOnly,
            )
            const clampedSettings: DefaultSessionSettings = {
              ...baseDefaults,
              lead: {
                ...baseDefaults.lead,
                ...(sourceReadOnly ? { capability: 'read_only' as const } : {}),
              },
              roles: sourceReadOnly
                ? baseDefaults.roles.map(({ writeScope: _ws, ...role }) => ({
                    ...role,
                    capability: 'read_only' as const,
                  }))
                : baseDefaults.roles,
              permissionMode: clampedPermission,
            }
            return { clampedPermission, clampedSettings }
          }

          let preparedWorktree: PreparedNewWorktree | undefined
          if (input.useWorktree) {
            const localController = new AbortController()
            this.activeControllers.add(localController)
            const signals = [
              localController.signal,
              ...(context.runSignal ? [context.runSignal] : []),
              ...(options.signal ? [options.signal] : []),
            ]
            const mergedSignal =
              signals.length === 1 ? localController.signal : AbortSignal.any(signals)
            try {
              const wtResult = await this.prepareWorktreeWithinMcpBudget(
                targetProjectId,
                { baseRef: input.baseRef, branchName: input.branchName },
                mergedSignal,
              )
              if (!wtResult.ok) return wtResult.error
              preparedWorktree = wtResult.prepared
            } finally {
              this.activeControllers.delete(localController)
            }
            const postWtDenied = assertMainLeadWrite(true)
            if (postWtDenied) {
              await preparedWorktree.rollback().catch(() => undefined)
              return postWtDenied
            }
          }

          const newSessionId = precheck.plannedSessionId
          const actionId = randomUUID()
          const createdAt = new Date().toISOString()
          const crossProject = targetProjectId !== sourceSession.projectId
          let sessionCommitted = false

          try {
            const txResult = this.deps.conversations.runAtomic(() => {
              const raceExisting = this.deps.conversations.findSessionControlActionByCall(
                context.runId,
                options.nativeCallId,
              )
              if (raceExisting) {
                return { kind: 'deduplicated' as const, existing: raceExisting }
              }
              const createCount = this.deps.conversations.countSessionControlActionsForRun(
                context.runId,
                'create_session',
              )
              if (createCount >= SESSION_CONTROL_CREATE_MAX_PER_TURN) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'rate_limited',
                    `create_session is limited to ${SESSION_CONTROL_CREATE_MAX_PER_TURN} session per turn.`,
                  ),
                }
              }
              if (input.replyToCaller && !input.initialPrompt) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'invalid_arguments',
                    'replyToCaller requires initialPrompt so the new session has a run to report back from.',
                  ),
                }
              }
              const hopDepth = input.initialPrompt
                ? this.deps.conversations.readRunTriggerOriginHopDepth(context.runId) + 1
                : 0
              if (input.initialPrompt && hopDepth > SESSION_CONTROL_MAX_HOP_DEPTH) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'hop_limit_exceeded',
                    `Cross-session starter hop depth limit (${SESSION_CONTROL_MAX_HOP_DEPTH}) reached.`,
                  ),
                }
              }
              if (input.replyToCaller && hopDepth >= SESSION_CONTROL_MAX_HOP_DEPTH) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'hop_limit_exceeded',
                    `replyToCaller cannot be enabled at maximum cross-session hop depth (${SESSION_CONTROL_MAX_HOP_DEPTH}).`,
                  ),
                }
              }
              // Re-read effective target defaults atomically right before creating so any revocation
              // of target Full defaults during async worktree prep takes effect immediately.
              const { clampedPermission, clampedSettings } = resolveClampedSettings()
              const expectedGroupRevision = input.groupId
                ? this.deps.sessions.readSessionGroups({ projectId: targetProjectId }).revision
                : undefined
              const createdChange = this.deps.sessions.create(
                {
                  id: newSessionId,
                  projectId: targetProjectId,
                  title: input.title,
                  createdAt,
                },
                clampedSettings,
                input.groupId ?? null,
                expectedGroupRevision,
                preparedWorktree
                  ? {
                      mode: 'new',
                      worktreeId: preparedWorktree.worktreeId,
                      canonicalPath: preparedWorktree.canonicalPath,
                      branchName: preparedWorktree.branchName,
                      baseCommitOid: preparedWorktree.baseCommitOid,
                    }
                  : undefined,
                {
                  titleSource: 'user',
                },
              )

              let starterDeliveryStatus: CreateSessionToolResult['starterDeliveryStatus'] = 'none'
              let deliveredMessageId: string | null = null
              let pausedReason: string | undefined
              let targetPatch: ConversationPatch | undefined
              let shouldSchedule = false

              if (input.initialPrompt) {
                const pauseForPrivilege = crossSessionTargetExceedsSourcePrivilege({
                  sourceMode: sourcePermission,
                  sourceReadOnly,
                  targetMode: clampedPermission,
                  targetReadOnly: clampedSettings.lead.capability === 'read_only',
                })
                const originCrossSession: OriginCrossSession = {
                  kind: 'created_starter',
                  sourceSessionId: sourceSession.id,
                  sourceProjectId: sourceSession.projectId,
                  sourceProjectName: this.resolveProjectName(sourceSession.projectId),
                  sourceSessionTitle: sourceSession.title.slice(0, 240),
                  sourceRunId: context.runId,
                  actionId,
                  crossProject,
                  hopDepth,
                  sourcePermissionMode: sourcePermission,
                  ...(sourceReadOnly ? { sourceReadOnly: true } : {}),
                  ...(input.replyToCaller ? { replyToCaller: true } : {}),
                }
                const enqueued = this.enqueueCrossSessionInputTx({
                  targetSessionId: newSessionId,
                  targetLeadAgentId: clampedSettings.lead.agentId,
                  content: input.initialPrompt,
                  originCrossSession,
                  pauseForPrivilege,
                })
                deliveredMessageId = enqueued.clientMessageId
                targetPatch = enqueued.targetPatch
                shouldSchedule = !pauseForPrivilege
                starterDeliveryStatus = pauseForPrivilege ? 'queued_paused' : 'dispatched'
                if (pauseForPrivilege) pausedReason = PAUSED_PRIVILEGE_REASON
              }

              const action = this.deps.conversations.recordSessionControlAction({
                id: actionId,
                sourceSessionId: context.sessionId,
                sourceRunId: context.runId,
                nativeCallId: options.nativeCallId,
                kind: 'create_session',
                status: starterDeliveryStatus === 'queued_paused' ? 'queued_paused' : 'completed',
                targetProjectId,
                targetSessionId: newSessionId,
                targetSessionTitle: input.title,
                crossProject,
                summary: {
                  ...(input.initialPrompt
                    ? {
                        messagePreview: summarizeMessagePreview(input.initialPrompt),
                        messageFull: input.initialPrompt.slice(0, 4_000),
                      }
                    : {}),
                  worktreeAttached: Boolean(preparedWorktree),
                  ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branchName } : {}),
                  permissionMode: clampedPermission,
                  deliveryStatus: starterDeliveryStatus,
                  ...(input.replyToCaller ? { replyToCaller: true } : {}),
                  ...(pausedReason ? { pausedReason } : {}),
                },
                hopDepth,
                deliveredMessageId,
                replyToCaller: Boolean(input.replyToCaller),
                createdAt,
              })

              return {
                kind: 'committed' as const,
                createdChange,
                targetPatch,
                shouldSchedule,
                action,
                result: {
                  ok: true as const,
                  actionId,
                  sessionId: newSessionId,
                  projectId: targetProjectId,
                  projectName: targetProject.name,
                  title: createdChange.session.title,
                  crossProject,
                  worktreeAttached: Boolean(preparedWorktree),
                  ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branchName } : {}),
                  permissionMode: clampedPermission,
                  starterDeliveryStatus,
                  deliveredMessageId,
                  ...(input.replyToCaller ? { replyToCaller: true } : {}),
                  ...(pausedReason ? { pausedReason } : {}),
                },
              }
            })

            if (txResult.kind === 'deduplicated') {
              if (preparedWorktree) {
                await preparedWorktree.rollback().catch(() => undefined)
              }
              return toDeduplicatedCreateResult(txResult.existing, this.deps.sessions)
            }
            if (txResult.kind === 'error') {
              if (preparedWorktree) {
                await preparedWorktree.rollback().catch(() => undefined)
              }
              return txResult.error
            }

            // Ownership of preparedWorktree has permanently transferred to the committed session.
            sessionCommitted = true
            try {
              this.deps.publishCatalogPush?.({
                kind: 'session-change',
                change: txResult.createdChange,
                created: true,
              })
              this.deps.onNativeMetadataChanged?.()
              if (txResult.targetPatch) {
                this.deps.publishPatch?.(txResult.targetPatch)
              }
              if (txResult.shouldSchedule) {
                this.deps.scheduleTargetContinuations?.()
              }
              this.deps.publishPatch?.(
                this.deps.conversations.createSessionControlPatch(context.sessionId, [
                  txResult.action,
                ]),
              )
            } catch {
              /* Best-effort live notifications; committed session & receipt remain durable. */
            }

            return txResult.result
          } catch (error) {
            if (preparedWorktree && !sessionCommitted) {
              await preparedWorktree.rollback().catch(() => undefined)
            }
            const message =
              error instanceof Error ? error.message : 'Failed to create the requested session.'
            return makeToolError('internal_error', message)
          }
        }),

      sendSessionMessage: (
        rawInput: unknown,
        options,
      ): Promise<SendSessionMessageToolResult | SessionControlToolError> =>
        this.withRunWriteLock(context.runId, async () => {
          if (options.signal?.aborted) {
            return makeToolError(
              'unavailable',
              'This session control call was cancelled before execution.',
            )
          }
          const denied = assertMainLeadWrite(true)
          if (denied) return denied
          const existingAction = this.deps.conversations.findSessionControlActionByCall(
            context.runId,
            options.nativeCallId,
          )
          if (existingAction) {
            return toDeduplicatedSendResult(existingAction)
          }
          const precheck = validateSendSessionMessage(rawInput)
          if (!precheck.ok) return precheck
          const input = sendSessionMessageToolInputSchema.parse(rawInput ?? {})

          try {
            const txResult = this.deps.conversations.runAtomic(() => {
              const raceExisting = this.deps.conversations.findSessionControlActionByCall(
                context.runId,
                options.nativeCallId,
              )
              if (raceExisting) {
                return { kind: 'deduplicated' as const, existing: raceExisting }
              }
              const sourceSession = this.deps.sessions.find(context.sessionId)
              const targetSession = this.deps.sessions.find(input.targetSessionId)
              if (!sourceSession || !targetSession) {
                return {
                  kind: 'error' as const,
                  error: makeToolError('not_found', 'Source or target session could not be found.'),
                }
              }
              const sendCount = this.deps.conversations.countSessionControlActionsForRun(
                context.runId,
                'send_session_message',
              )
              if (sendCount >= SESSION_CONTROL_SEND_MAX_PER_TURN) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'rate_limited',
                    `send_session_message is limited to ${SESSION_CONTROL_SEND_MAX_PER_TURN} messages per turn.`,
                  ),
                }
              }
              const pairWindowStart = new Date(
                Date.now() - SESSION_CONTROL_PAIR_WINDOW_MS,
              ).toISOString()
              const recentPairSends = this.deps.conversations.countRecentCrossSessionSends(
                context.sessionId,
                targetSession.id,
                pairWindowStart,
              )
              if (recentPairSends >= SESSION_CONTROL_PAIR_MAX_SENDS) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'rate_limited',
                    `Cross-session messages to this target are limited to ${SESSION_CONTROL_PAIR_MAX_SENDS} per 5 minutes.`,
                  ),
                }
              }
              const hopDepth =
                this.deps.conversations.readRunTriggerOriginHopDepth(context.runId) + 1
              if (hopDepth > SESSION_CONTROL_MAX_HOP_DEPTH) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'hop_limit_exceeded',
                    `Cross-session message hop depth limit (${SESSION_CONTROL_MAX_HOP_DEPTH}) reached.`,
                  ),
                }
              }
              if (input.replyToCaller && hopDepth >= SESSION_CONTROL_MAX_HOP_DEPTH) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'hop_limit_exceeded',
                    `replyToCaller cannot be enabled at maximum cross-session hop depth (${SESSION_CONTROL_MAX_HOP_DEPTH}).`,
                  ),
                }
              }
              const sourcePermission: SessionPermissionMode =
                context.sourcePermissionMode ?? sourceSession.settings.lead.permissionMode ?? 'ask'
              const sourceReadOnly =
                context.sourceReadOnly ?? isSessionEffectivelyReadOnly(sourceSession)
              const targetPermission = targetSession.settings.lead.permissionMode ?? 'ask'
              const targetReadOnly = isSessionEffectivelyReadOnly(targetSession)
              const pauseForPrivilege = crossSessionTargetExceedsSourcePrivilege({
                sourceMode: sourcePermission,
                sourceReadOnly,
                targetMode: targetPermission,
                targetReadOnly,
              })
              const targetTask = this.deps.conversations.collaboration(targetSession.id)
              const pauseForWorkflow = Boolean(
                targetTask &&
                targetTask.status !== 'complete' &&
                targetTask.status !== 'running' &&
                !targetTask.ending,
              )
              const pauseReason = pauseForPrivilege
                ? PAUSED_PRIVILEGE_REASON
                : pauseForWorkflow
                  ? PAUSED_WORKFLOW_REASON
                  : undefined
              const shouldPause = pauseForPrivilege || pauseForWorkflow
              const deliveryMode = input.delivery ?? 'queue'
              const targetHasActiveWorkflow = Boolean(
                targetTask && targetTask.status !== 'complete' && !targetTask.ending,
              )
              const activeTargetRunId = this.deps.conversations.findActiveRunId(targetSession.id)
              const activeTargetRun = activeTargetRunId
                ? this.deps.conversations.findRun(activeTargetRunId)
                : undefined
              const activeRunExceedsSourcePrivilege = activeTargetRun
                ? crossSessionTargetExceedsSourcePrivilege({
                    sourceMode: sourcePermission,
                    sourceReadOnly,
                    targetMode: activeTargetRun.permissionMode ?? targetPermission,
                    targetReadOnly: isActiveRunEffectivelyReadOnly({
                      turnWriteAccess: activeTargetRun.turnWriteAccess,
                      roleId: activeTargetRun.roleId,
                      delegationId: activeTargetRun.delegationId,
                      collaborationStage: activeTargetRun.collaboration?.stage,
                      sessionReadOnly: targetReadOnly,
                    }),
                  })
                : pauseForPrivilege
              const runAcceptsLiveSteer = Boolean(
                activeTargetRun &&
                activeTargetRun.status === 'running' &&
                activeTargetRun.dispatchPhase === 'accepted' &&
                activeTargetRun.nativeSessionId &&
                activeTargetRun.nativeTurnId &&
                activeTargetRun.agentId === targetSession.settings.lead.agentId &&
                (activeTargetRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
                !activeTargetRun.delegationId &&
                !activeRunExceedsSourcePrivilege,
              )
              const adapterAllowsSteer = this.deps.canSteerTarget
                ? this.deps.canSteerTarget(targetSession.id)
                : runAcceptsLiveSteer
              const targetCanLiveSteer =
                !shouldPause &&
                !activeRunExceedsSourcePrivilege &&
                !targetHasActiveWorkflow &&
                runAcceptsLiveSteer &&
                adapterAllowsSteer &&
                Boolean(this.deps.steerQueuedTarget)
              if (deliveryMode === 'steer') {
                if (!targetCanLiveSteer) {
                  return {
                    kind: 'error' as const,
                    error: makeToolError(
                      'conflict',
                      'Target session cannot accept live steering (requires an active non-workflow Lead turn at equal or lower privilege).',
                    ),
                  }
                }
                if (this.deps.conversations.receivedCollaborationInput(targetSession.id)) {
                  return {
                    kind: 'error' as const,
                    error: makeToolError(
                      'conflict',
                      'Target session already has a waiting message; use delivery "auto" or "queue" to coalesce.',
                    ),
                  }
                }
              }

              const crossProject = sourceSession.projectId !== targetSession.projectId
              const actionId = randomUUID()
              const originCrossSession: OriginCrossSession = {
                kind: 'sent',
                sourceSessionId: sourceSession.id,
                sourceProjectId: sourceSession.projectId,
                sourceProjectName: this.resolveProjectName(sourceSession.projectId),
                sourceSessionTitle: sourceSession.title.slice(0, 240),
                sourceRunId: context.runId,
                actionId,
                crossProject,
                hopDepth,
                sourcePermissionMode: sourcePermission,
                ...(sourceReadOnly ? { sourceReadOnly: true } : {}),
                ...(input.replyToCaller ? { replyToCaller: true } : {}),
              }

              const enqueued = this.enqueueCrossSessionInputTx({
                targetSessionId: targetSession.id,
                targetLeadAgentId: targetSession.settings.lead.agentId,
                content: input.message,
                originCrossSession,
                pauseForPrivilege,
                pauseReason,
                allowCoalesce: deliveryMode !== 'steer',
              })
              const attemptSteer =
                (deliveryMode === 'steer' || deliveryMode === 'auto') &&
                targetCanLiveSteer &&
                enqueued.deliveryStatus === 'queued'
              const action = this.deps.conversations.recordSessionControlAction({
                id: actionId,
                sourceSessionId: context.sessionId,
                sourceRunId: context.runId,
                nativeCallId: options.nativeCallId,
                kind: 'send_session_message',
                status: shouldPause ? 'queued_paused' : 'completed',
                targetProjectId: targetSession.projectId,
                targetSessionId: targetSession.id,
                targetSessionTitle: targetSession.title.slice(0, 240),
                crossProject,
                summary: {
                  messagePreview: summarizeMessagePreview(input.message),
                  messageFull: input.message.slice(0, 4_000),
                  deliveryStatus: enqueued.deliveryStatus,
                  ...(enqueued.coalescedCount !== undefined
                    ? { coalescedCount: enqueued.coalescedCount }
                    : {}),
                  ...(input.replyToCaller ? { replyToCaller: true } : {}),
                  ...(pauseReason ? { pausedReason: pauseReason } : {}),
                },
                hopDepth,
                deliveredMessageId: enqueued.clientMessageId,
                replyToCaller: Boolean(input.replyToCaller),
              })
              return {
                kind: 'committed' as const,
                targetSessionId: targetSession.id,
                queueRevision: enqueued.queueRevision,
                attemptSteer,
                targetPatch: enqueued.targetPatch,
                shouldSchedule: !shouldPause,
                action,
                result: {
                  ok: true as const,
                  actionId,
                  targetSessionId: targetSession.id,
                  targetProjectId: targetSession.projectId,
                  targetSessionTitle: targetSession.title.slice(0, 240),
                  crossProject,
                  deliveryStatus: enqueued.deliveryStatus,
                  deliveredMessageId: enqueued.clientMessageId,
                  hopDepth,
                  ...(enqueued.coalescedCount !== undefined
                    ? { coalescedCount: enqueued.coalescedCount }
                    : {}),
                  ...(input.replyToCaller ? { replyToCaller: true } : {}),
                  ...(pauseReason ? { pausedReason: pauseReason } : {}),
                },
              }
            })

            if (txResult.kind === 'deduplicated') {
              return toDeduplicatedSendResult(txResult.existing)
            }
            if (txResult.kind === 'error') {
              return txResult.error
            }

            let finalResult: SendSessionMessageToolResult = txResult.result
            let finalAction = txResult.action
            if (
              txResult.attemptSteer &&
              txResult.result.deliveredMessageId &&
              this.deps.steerQueuedTarget
            ) {
              const rawSteer = await this.deps
                .steerQueuedTarget({
                  sessionId: txResult.targetSessionId,
                  inputId: txResult.result.deliveredMessageId,
                  expectedQueueRevision: txResult.queueRevision,
                })
                .catch(() => ({ outcome: 'conflict' as const }))
              const steerOutcome =
                typeof rawSteer === 'boolean'
                  ? rawSteer
                    ? 'steered'
                    : 'refused'
                  : rawSteer.outcome
              if (steerOutcome === 'steered') {
                finalResult = { ...finalResult, deliveryStatus: 'steered' }
                finalAction =
                  this.deps.conversations.updateSessionControlActionDeliveryStatus(
                    txResult.action.id,
                    'steered',
                  ) ?? finalAction
              } else if (steerOutcome === 'unknown') {
                // Uncertain native delivery must stay queued/unknown for recovery; never delete or claim steered.
                finalResult = { ...finalResult, deliveryStatus: 'queued_paused' }
                finalAction =
                  this.deps.conversations.updateSessionControlActionDeliveryStatus(
                    txResult.action.id,
                    'queued_paused',
                  ) ?? finalAction
              } else if (input.delivery === 'steer') {
                // Explicit delivery:'steer' refused/conflicted before delivery: roll back ONLY if
                // this queued item was not coalesced with another caller's message, using the live
                // session queue revision (prepareQueuedSteer / markQueuedSteerRefused advance it).
                try {
                  const liveQueued = this.deps.conversations.receivedCollaborationInput(
                    txResult.targetSessionId,
                  )
                  const liveQueueState = this.deps.conversations.queueState(
                    txResult.targetSessionId,
                  )
                  const liveCoalescedCount = (() => {
                    if (!liveQueued?.metadataJson) return 1
                    try {
                      const parsed: unknown = JSON.parse(liveQueued.metadataJson)
                      const origin: unknown =
                        parsed && typeof parsed === 'object'
                          ? Reflect.get(parsed, 'originCrossSession')
                          : undefined
                      const count: unknown =
                        origin && typeof origin === 'object'
                          ? Reflect.get(origin, 'coalescedCount')
                          : undefined
                      return typeof count === 'number' ? count : 1
                    } catch {
                      return 1
                    }
                  })()
                  if (
                    liveQueued &&
                    liveQueued.id === txResult.result.deliveredMessageId &&
                    liveQueued.queueState !== 'unknown' &&
                    liveCoalescedCount <= 1
                  ) {
                    const removedPatch = this.deps.conversations.removeQueuedConversationMessage({
                      sessionId: txResult.targetSessionId,
                      inputId: liveQueued.id,
                      expectedRevision: liveQueueState.revision,
                      operationId: randomUUID(),
                    })
                    this.deps.conversations.deleteSessionControlAction(txResult.action.id)
                    this.deps.publishPatch?.(removedPatch)
                  }
                } catch {
                  /* Best-effort cleanup if the queued item already transitioned. */
                }
                return makeToolError(
                  'conflict',
                  'Live steer could not be delivered to the target session right now.',
                )
              } else {
                const liveQueueState = this.deps.conversations.queueState(txResult.targetSessionId)
                if (
                  liveQueueState.input?.id === txResult.result.deliveredMessageId &&
                  liveQueueState.input.state === 'paused'
                ) {
                  finalResult = { ...finalResult, deliveryStatus: 'queued_paused' }
                  finalAction =
                    this.deps.conversations.updateSessionControlActionDeliveryStatus(
                      txResult.action.id,
                      'queued_paused',
                    ) ?? finalAction
                }
              }
            }
            try {
              if (finalResult.deliveryStatus !== 'steered') {
                this.deps.publishPatch?.(txResult.targetPatch)
              }
              if (txResult.shouldSchedule && finalResult.deliveryStatus !== 'steered') {
                this.deps.scheduleTargetContinuations?.()
              }
              this.deps.publishPatch?.(
                this.deps.conversations.createSessionControlPatch(context.sessionId, [finalAction]),
              )
            } catch {
              /* Best-effort live notifications; committed input & receipt remain durable. */
            }
            return finalResult
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Failed to deliver cross-session message.'
            return makeToolError('conflict', message)
          }
        }),

      organizeSession: (
        rawInput: unknown,
        options,
      ): Promise<OrganizeSessionToolResult | SessionControlToolError> =>
        this.withRunWriteLock(context.runId, async () => {
          const denied = assertMainLeadWrite(false)
          if (denied) return denied
          const existingAction = this.deps.conversations.findSessionControlActionByCall(
            context.runId,
            options.nativeCallId,
          )
          if (existingAction) {
            return toDeduplicatedOrganizeResult(existingAction)
          }
          const precheck = validateOrganizeSession(rawInput)
          if (!precheck.ok) return precheck
          const input = organizeSessionToolInputSchema.parse(rawInput ?? {})

          try {
            const txResult = this.deps.conversations.runAtomic(() => {
              const raceExisting = this.deps.conversations.findSessionControlActionByCall(
                context.runId,
                options.nativeCallId,
              )
              if (raceExisting) {
                return { kind: 'deduplicated' as const, existing: raceExisting }
              }
              const organizeCount = this.deps.conversations.countSessionControlActionsForRun(
                context.runId,
                'organize_session',
              )
              if (organizeCount >= SESSION_CONTROL_ORGANIZE_MAX_PER_TURN) {
                return {
                  kind: 'error' as const,
                  error: makeToolError(
                    'rate_limited',
                    `organize_session is limited to ${SESSION_CONTROL_ORGANIZE_MAX_PER_TURN} updates per turn.`,
                  ),
                }
              }
              const sourceSession = this.deps.sessions.find(context.sessionId)
              const targetSessionId = input.sessionId ?? context.sessionId
              const targetBefore = this.deps.sessions.find(targetSessionId)
              if (!sourceSession || !targetBefore) {
                return {
                  kind: 'error' as const,
                  error: makeToolError('not_found', 'Target session does not exist.'),
                }
              }

              const changes: SessionControlOrganizeChange[] = []
              const pendingPushes: SessionCatalogPushEvent[] = []
              let titleChanged = false
              let latestTitle = targetBefore.title
              let latestPinned = Boolean(targetBefore.pinnedAt)
              let latestGroupId: string | null = targetBefore.groupId ?? null
              let latestGroupName: string | null = null

              if (input.title !== undefined && input.title !== targetBefore.title) {
                const renamed = this.deps.sessions.rename(targetSessionId, input.title)
                latestTitle = renamed.session.title
                changes.push('renamed')
                pendingPushes.push({ kind: 'session-change', change: renamed })
                titleChanged = true
              }
              if (input.pinned !== undefined && input.pinned !== latestPinned) {
                const pinnedChange = this.deps.sessions.setPinned({
                  sessionId: targetSessionId,
                  pinned: input.pinned,
                })
                latestPinned = Boolean(pinnedChange.session.pinnedAt)
                changes.push(latestPinned ? 'pinned' : 'unpinned')
                pendingPushes.push({ kind: 'session-change', change: pinnedChange })
              }
              if (input.groupId !== undefined && input.groupId !== latestGroupId) {
                const expectedRevision = this.deps.sessions.readSessionGroups({
                  projectId: targetBefore.projectId,
                }).revision
                const mutation = this.deps.sessions.setSessionGroup({
                  projectId: targetBefore.projectId,
                  sessionId: targetSessionId,
                  groupId: input.groupId,
                  expectedRevision,
                })
                latestGroupId = input.groupId
                changes.push(input.groupId ? 'moved_group' : 'removed_from_group')
                pendingPushes.push({
                  kind: 'group-mutation',
                  projectId: targetBefore.projectId,
                  mutation,
                })
              }
              if (latestGroupId) {
                const readGroup = this.deps.sessions.readSessionGroup({
                  projectId: targetBefore.projectId,
                  groupId: latestGroupId,
                })
                latestGroupName = readGroup.exists ? readGroup.group.name : null
              }

              const actionId = randomUUID()
              const crossProject = sourceSession.projectId !== targetBefore.projectId
              const action = this.deps.conversations.recordSessionControlAction({
                id: actionId,
                sourceSessionId: context.sessionId,
                sourceRunId: context.runId,
                nativeCallId: options.nativeCallId,
                kind: 'organize_session',
                status: 'completed',
                targetProjectId: targetBefore.projectId,
                targetSessionId,
                targetSessionTitle: latestTitle,
                crossProject,
                summary: {
                  changes,
                  pinned: latestPinned,
                  groupId: latestGroupId,
                  groupName: latestGroupName,
                  ...(input.title !== undefined && input.title !== targetBefore.title
                    ? { previousTitle: targetBefore.title.slice(0, 240), newTitle: latestTitle }
                    : {}),
                },
                hopDepth: 0,
                deliveredMessageId: null,
              })
              return {
                kind: 'committed' as const,
                targetSessionId,
                titleChanged,
                pendingPushes,
                action,
                result: {
                  ok: true as const,
                  actionId,
                  sessionId: targetSessionId,
                  projectId: targetBefore.projectId,
                  title: latestTitle,
                  pinned: latestPinned,
                  groupId: latestGroupId,
                  groupName: latestGroupName,
                  changes,
                },
              }
            })

            if (txResult.kind === 'deduplicated') {
              return toDeduplicatedOrganizeResult(txResult.existing)
            }
            if (txResult.kind === 'error') {
              return txResult.error
            }

            try {
              for (const push of txResult.pendingPushes) {
                this.deps.publishCatalogPush?.(push)
              }
              if (txResult.titleChanged) {
                this.deps.onTitleChanged?.(txResult.targetSessionId)
              }
              this.deps.onNativeMetadataChanged?.()
              this.deps.publishPatch?.(
                this.deps.conversations.createSessionControlPatch(context.sessionId, [
                  txResult.action,
                ]),
              )
            } catch {
              /* Best-effort live notifications; committed organization & receipt remain durable. */
            }
            return txResult.result
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Failed to organize the target session.'
            return makeToolError('conflict', message)
          }
        }),

      proposeLeadSessionAction: async (
        rawInput: unknown,
        options,
      ): Promise<ProposeLeadSessionActionToolResult | SessionControlToolError> => {
        const denied = assertActive()
        if (denied) return denied
        if (!canProposeLeadHandoff) {
          return makeToolError(
            'unauthorized_caller',
            'propose_lead_session_action is restricted to user-direct non-Lead roles.',
          )
        }
        const parsed = proposeLeadSessionActionToolInputSchema.safeParse(rawInput ?? {})
        if (!parsed.success) {
          return makeToolError(
            'invalid_arguments',
            parsed.error.issues[0]?.message ?? 'Invalid propose_lead_session_action arguments.',
          )
        }
        const sourceSession = this.deps.sessions.find(context.sessionId)
        if (!sourceSession || sourceSession.status === 'archived') {
          return makeToolError('unavailable', 'The current session is unavailable.')
        }
        const input = parsed.data
        let resolvedTargetProjectId = input.targetProjectId
        if (input.targetSessionId) {
          const targetSession = this.deps.sessions.find(input.targetSessionId)
          if (!targetSession || targetSession.status === 'archived') {
            return makeToolError('not_found', 'Target session does not exist or is archived.')
          }
          if (targetSession.parentSessionId) {
            return makeToolError(
              'invalid_arguments',
              'Target session must be a root session, not a side chat.',
            )
          }
          if (!this.resolveTargetProject(targetSession.projectId)) {
            return makeToolError('not_found', 'Target project does not exist or is archived.')
          }
          if (
            input.actionKind === 'send_session_message' &&
            targetSession.id === context.sessionId
          ) {
            return makeToolError(
              'invalid_arguments',
              'Cannot propose send_session_message targeting the current session.',
            )
          }
          if (input.targetProjectId && input.targetProjectId !== targetSession.projectId) {
            return makeToolError(
              'invalid_arguments',
              'targetProjectId does not match the target session project.',
            )
          }
          resolvedTargetProjectId = targetSession.projectId
        } else if (resolvedTargetProjectId) {
          const targetProject = this.resolveTargetProject(resolvedTargetProjectId)
          if (!targetProject) {
            return makeToolError('not_found', 'Target project does not exist or is archived.')
          }
        }
        const resolvedCrossProject = Boolean(
          resolvedTargetProjectId && resolvedTargetProjectId !== sourceSession.projectId,
        )
        const resolvedTargetProjectName =
          resolvedCrossProject && resolvedTargetProjectId
            ? this.resolveProjectName(resolvedTargetProjectId).slice(0, 120)
            : undefined
        const callerRole = sourceSession.settings.roles.find((role) => role.id === context.roleId)
        const baseProposal = {
          id: randomUUID(),
          actionKind: input.actionKind,
          targetLabel: input.targetLabel,
          draftInstruction: input.draftInstruction,
          ...(input.targetSessionId ? { targetSessionId: input.targetSessionId } : {}),
          ...(resolvedTargetProjectId ? { targetProjectId: resolvedTargetProjectId } : {}),
          crossProject: resolvedCrossProject,
          ...(callerRole?.displayName
            ? { roleDisplayName: callerRole.displayName.slice(0, 64) }
            : {}),
          ...(callerRole?.slug ? { roleSlug: callerRole.slug.slice(0, 32) } : {}),
          createdAt: new Date().toISOString(),
        }
        const proposalWithProject =
          resolvedTargetProjectName &&
          Buffer.byteLength(
            JSON.stringify({ ...baseProposal, targetProjectName: resolvedTargetProjectName }),
            'utf8',
          ) <= LEAD_HANDOFF_PROPOSAL_MAX_BYTES
            ? { ...baseProposal, targetProjectName: resolvedTargetProjectName }
            : baseProposal
        const saved = this.deps.conversations.saveLeadHandoffProposal({
          sessionId: context.sessionId,
          runId: context.runId,
          nativeCallId: options.nativeCallId,
          proposal: proposalWithProject,
        })
        if (!saved.result.ok) {
          return makeToolError(saved.result.code, saved.result.message)
        }
        if (saved.patch) {
          this.deps.publishPatch?.(saved.patch)
        }
        return {
          ok: true,
          proposalId: saved.result.proposalId,
          status: 'pending',
          ...(saved.result.deduplicated ? { deduplicated: true } : {}),
        }
      },
    }
  }

  /** Publishes refreshed linked-target live state patches to any live parent sessions. */
  notifyParentSessionsOfChildUpdate(childSessionId: string): void {
    if (this.disposed || !this.deps.publishPatch) return
    try {
      const parentIds = this.deps.conversations.listParentSessionsTargetingChild(childSessionId)
      for (const parentId of parentIds) {
        const actions = this.deps.conversations.listSessionControlActionsTargetingChild(
          parentId,
          childSessionId,
        )
        if (actions.length > 0) {
          this.deps.publishPatch(
            this.deps.conversations.createSessionControlPatch(parentId, actions),
          )
        }
      }
    } catch {
      /* Best-effort live projection refresh. */
    }
  }

  /**
   * Called after a child session run settles (and workspace changes finalize):
   * 1. Refreshes linked child live cards in any parent session(s).
   * 2. Atomically claims pending `replyToCaller` actions and delivers a strictly permission-clamped
   *    read-only untrusted receipt envelope back to the caller session (coalescing up to 4).
   */
  onChildRunSettled(run: AgentRun): void {
    if (this.disposed) return
    this.notifyParentSessionsOfChildUpdate(run.sessionId)
    if ((run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || run.delegationId || run.forkSourceRunId) {
      return
    }
    // User-stopped or interrupted child runs (including Stop followed by a real native failure)
    // must stay silent AND close their causally bound replyToCaller actions so an unrelated future
    // run can never steal/leak its reply to the caller.
    if (
      run.status === 'interrupted' ||
      (run.status === 'failed' && run.failureKind === 'user_stopped') ||
      this.deps.conversations.hasCommittedUserStop(run.id)
    ) {
      this.deps.conversations.closeStoppedCallerReplyActions({
        childSessionId: run.sessionId,
        settledRunId: run.id,
        settledUserMessageId: run.userMessageId,
      })
      return
    }
    if (run.status !== 'completed' && run.status !== 'failed') {
      return
    }
    // If the child Lead just queued/delegated work to specialists in this turn, wait for the final
    // resumed Lead run (which shares the same root userMessageId) to deliver the synthesized reply.
    if (
      run.status === 'completed' &&
      this.deps.conversations.hasPendingDelegationForSession(run.sessionId)
    ) {
      return
    }
    const childSession = this.deps.sessions.find(run.sessionId)
    if (!childSession || childSession.status === 'archived') return

    const eligibleActions = this.deps.conversations.listEligibleCallerReplyActions({
      childSessionId: run.sessionId,
      settledRunId: run.id,
      settledUserMessageId: run.userMessageId,
    })
    if (eligibleActions.length === 0) return

    const childPerm: SessionPermissionMode =
      run.permissionMode ?? childSession.settings.lead.permissionMode ?? 'ask'
    const childSessionReadOnly = isSessionEffectivelyReadOnly(childSession)
    const childReadOnly =
      childSessionReadOnly ||
      isActiveRunEffectivelyReadOnly({
        turnWriteAccess: run.turnWriteAccess,
        roleId: run.roleId,
        delegationId: run.delegationId,
        collaborationStage: run.collaboration?.stage,
        sessionReadOnly: childSessionReadOnly,
      })

    const diffSummary =
      run.workspaceChanges &&
      (run.workspaceChanges.fileCount > 0 ||
        run.workspaceChanges.additions > 0 ||
        run.workspaceChanges.deletions > 0)
        ? `Changes: +${run.workspaceChanges.additions} -${run.workspaceChanges.deletions} across ${run.workspaceChanges.fileCount} file(s)`
        : 'Changes: none recorded'
    const branchLine = childSession.worktree?.branchName
      ? `Worktree branch: ${childSession.worktree.branchName}`
      : undefined
    const rawExcerpt =
      run.status === 'completed' && run.responseMessageId
        ? projectAssistantDisplayText(
            this.deps.conversations.messageTail(run.responseMessageId, run.sessionId, 8192) ?? '',
            { phase: 'preview' },
          )
            .slice(-SESSION_CONTROL_REPLY_SUMMARY_MAX_CHARS)
            .replace(/^[\uDC00-\uDFFF]/u, '')
        : sanitizeDiagnosticFailureText(
            run.failureMessage ?? `Run failed (${run.failureKind ?? 'unknown'}).`,
            SESSION_CONTROL_REPLY_SUMMARY_MAX_CHARS,
            '[REDACTED]',
          )
    const trimmedExcerpt = rawExcerpt.trim()
    let boundedExcerpt =
      trimmedExcerpt.length <= SESSION_CONTROL_REPLY_SUMMARY_MAX_CHARS
        ? trimmedExcerpt
        : trimmedExcerpt.slice(0, SESSION_CONTROL_REPLY_SUMMARY_MAX_CHARS)
    if (boundedExcerpt.length > 0 && /[\uD800-\uDBFF]/u.test(boundedExcerpt.at(-1)!)) {
      boundedExcerpt = boundedExcerpt.slice(0, -1)
    }
    const receiptBody = [
      SESSION_CONTROL_UNTRUSTED_RECEIPT_NOTICE,
      `Child session: ${childSession.title.slice(0, 240)} (${childSession.id})`,
      ...(branchLine ? [branchLine] : []),
      `Outcome: ${run.status}`,
      diffSummary,
      ...(boundedExcerpt ? ['', 'Summary:', boundedExcerpt] : []),
    ].join('\n')

    const effectiveRunOriginHopDepth =
      this.deps.conversations.readRunTriggerOriginHopDepth?.(run.id) ?? 0
    for (const action of eligibleActions) {
      try {
        const effectiveHopDepth = Math.max(action.hopDepth, effectiveRunOriginHopDepth)
        if (effectiveHopDepth >= SESSION_CONTROL_MAX_HOP_DEPTH) {
          this.deps.conversations.runAtomic(() =>
            this.deps.conversations.claimCallerReplyActionTx(action.actionId),
          )
          continue
        }
        const parentSession = this.deps.sessions.find(action.sourceSessionId)
        if (!parentSession || parentSession.status === 'archived') continue
        const parentPerm: SessionPermissionMode =
          parentSession.settings.lead.permissionMode ?? 'ask'
        const parentReadOnly = isSessionEffectivelyReadOnly(parentSession)
        const pauseForPrivilege = crossSessionTargetExceedsSourcePrivilege({
          sourceMode: childPerm,
          sourceReadOnly: childReadOnly,
          targetMode: parentPerm,
          targetReadOnly: parentReadOnly,
        })
        const parentTask = this.deps.conversations.collaboration(parentSession.id)
        const pauseForWorkflow = Boolean(
          parentTask &&
          parentTask.status !== 'complete' &&
          parentTask.status !== 'running' &&
          !parentTask.ending,
        )
        const pauseReason = pauseForPrivilege
          ? PAUSED_PRIVILEGE_REASON
          : pauseForWorkflow
            ? PAUSED_WORKFLOW_REASON
            : undefined
        const nextHopDepth = effectiveHopDepth + 1
        const originCrossSession: OriginCrossSession = {
          kind: 'caller_reply',
          sourceSessionId: childSession.id,
          sourceProjectId: childSession.projectId,
          sourceProjectName: this.resolveProjectName(childSession.projectId),
          sourceSessionTitle: childSession.title.slice(0, 240),
          sourceRunId: run.id,
          actionId: action.actionId,
          crossProject: childSession.projectId !== parentSession.projectId,
          hopDepth: nextHopDepth,
          sourcePermissionMode: childPerm,
          ...(childReadOnly ? { sourceReadOnly: true } : {}),
        }
        const delivered = this.deps.conversations.runAtomic(() => {
          if (!this.deps.conversations.claimCallerReplyActionTx(action.actionId)) {
            return undefined
          }
          return this.enqueueCrossSessionInputTx({
            targetSessionId: parentSession.id,
            targetLeadAgentId: parentSession.settings.lead.agentId,
            content: receiptBody,
            originCrossSession,
            pauseForPrivilege,
            pauseReason,
            allowCoalesce: true,
          })
        })
        if (!delivered) continue
        this.deps.publishPatch?.(delivered.targetPatch)
        if (!pauseForPrivilege && !pauseForWorkflow) {
          this.deps.scheduleTargetContinuations?.()
        }
        this.notifyParentSessionsOfChildUpdate(childSession.id)
      } catch {
        /* Keep reply delivery non-fatal; atomic rollback preserves pending reply_delivered_at. */
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const controller of this.activeControllers) {
      controller.abort()
    }
    this.activeControllers.clear()
  }
}
