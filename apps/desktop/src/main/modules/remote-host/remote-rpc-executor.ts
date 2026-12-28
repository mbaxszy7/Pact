import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'

import type {
  AgentModelCatalog,
  ConversationPatch,
  RemoteTerminalAccessMode,
  SessionCatalogChange,
  SessionWorktreeMutationResult,
  RpcResult,
  RuntimePreparation,
  TerminalSummary,
} from '@pact/contracts'

import {
  auditRemoteRpcRequest,
  collaborationActionInputSchema,
  commentDraftRemoveInputSchema,
  commentDraftSaveInputSchema,
  CONVERSATION_INPUT_WRITE_BYTES,
  conversationGetInputSchema,
  conversationInputWriteSchema,
  conversationInterestsSchema,
  conversationMentionPreviewInputSchema,
  conversationMentionSearchInputSchema,
  conversationQueueActionInputSchema,
  conversationQueueEnabledInputSchema,
  conversationQueueReturnInputSchema,
  conversationReturnedInputActionSchema,
  conversationSendInputSchema,
  conversationStopInputSchema,
  recoverOccupiedContextInputSchema,
  createSideChatInputSchema,
  createSessionGroupInputSchema,
  defaultSessionSettingsGetInputSchema,
  discardEmptySideChatInputSchema,
  dissolveSessionGroupInputSchema,
  imageReadInputSchema,
  remoteImageWriteInputSchema,
  listSideChatsInputSchema,
  locateSessionNavigationInputSchema,
  loopBreakerActionInputSchema,
  moveSessionGroupInputSchema,
  nativeInputReadSchema,
  nativeInputRespondSchema,
  nativePermissionRespondInputSchema,
  nativeSessionResolveInputSchema,
  projectArchiveInputSchema,
  projectContextInputSchema,
  projectFileReadInputSchema,
  projectImageReadInputSchema,
  remoteProjectImageChunkInputSchema,
  projectNameChangeSchema,
  projectScriptRunInputSchema,
  projectScriptsListInputSchema,
  projectSessionDefaultsGetInputSchema,
  projectSessionDefaultsResetInputSchema,
  projectSessionDefaultsSaveInputSchema,
  projectWorktreeListInputSchema,
  providerUsageReadInputSchema,
  providerUsageUtilityCancelInputSchema,
  providerUsageUtilityRefreshInputSchema,
  readSideChatReceiptInputSchema,
  REMOTE_HOST_MAX_UPLOAD_BYTES,
  REMOTE_HOST_MAX_UPLOAD_IMAGES,
  resolveLeadHandoffProposalInputSchema,
  revokeDelegationPolicyInputSchema,
  roleDelegationRespondInputSchema,
  runtimePreparationGetInputSchema,
  sessionRestoreInputSchema,
  sessionArchiveInputSchema,
  sessionCatalogPageInputSchema,
  sessionCheckpointRestoreAndForkInputSchema,
  sessionCheckpointRestoreInputSchema,
  sessionCheckpointRestorePreviewInputSchema,
  sessionCheckpointsListInputSchema,
  sessionCreateInputSchema,
  sessionCreationPrepareInputSchema,
  sessionCreationStateInputSchema,
  sessionDeleteConfirmInputSchema,
  sessionDeletePrepareInputSchema,
  sessionDiffFileReadInputSchema,
  sessionDiffReadInputSchema,
  sessionChangeStepsListInputSchema,
  sessionLineOriginsReadInputSchema,
  sessionForkInputSchema,
  sessionGroupDetailInputSchema,
  sessionGroupPageInputSchema,
  sessionMarkReadInputSchema,
  sessionMembershipInputSchema,
  sessionPageInputSchema,
  sessionPermissionSaveInputSchema,
  sessionPinInputSchema,
  sessionRenameInputSchema,
  sessionSettingsInputSchema,
  sessionSettingsSaveInputSchema,
  sessionSidebarHiddenInputSchema,
  sessionSpeedSaveInputSchema,
  sessionLeadModelSaveInputSchema,
  sessionUsageGetInputSchema,
  sessionWorktreeInspectMainInputSchema,
  sessionWorktreeInspectExitInputSchema,
  sessionWorktreeBindInputSchema,
  sessionWorktreeRecreateInputSchema,
  setSessionGroupInputSchema,
  sideChatSyncMainInputSchema,
  listUniversalSkillsInputSchema,
  readUniversalSkillPreviewInputSchema,
  skillCatalogReadSchema,
  skillDocumentReadSchema,
  terminalClaimControlInputSchema,
  terminalCloseInputSchema,
  terminalCreateInputSchema,
  terminalListInputSchema,
  terminalRemoteViewInputSchema,
  terminalResizeInputSchema,
  terminalTailReadInputSchema,
  terminalWriteInputSchema,
  updateSessionGroupInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffReadInputSchema,
  workspaceArchiveOperationInputSchema,
  workspaceArchivePrepareInputSchema,
  workspaceChangeFileReadInputSchema,
  workspaceChangesReadInputSchema,
  workspaceChangesUndoInputSchema,
  workspaceFileSearchInputSchema,
  workspaceSearchInputSchema,
  worktreeCommitInputSchema,
  worktreeDeliveryInspectInputSchema,
  worktreeSquashMergeInputSchema,
  worktreeUndoMergeInputSchema,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'

import { dispatchRemoteCodeReviewRpc, withoutSensitiveCodeTrails } from './remote-code-review-rpc'
import { RemoteProjectImageStreamHost } from './remote-project-image-streams'

const MAX_ACTIVE_BODY_INPUTS = 32
const BODY_INPUT_IDLE_TTL_MS = 10 * 60_000

export interface RemoteConnectionQuotaState {
  readonly connOwnerKey: string
  /** Monotonic epoch incremented on workspace deactivation so late in-flight upload completions cannot re-charge quota. */
  resetEpoch: number
  uploadedBytes: number
  pendingBytes: number
  /** Single authoritative ledger for active/in-flight client images (`clientImageId -> serverImageId? & stagedBytes`). */
  readonly activeClientImages: Map<
    string,
    { serverImageId?: string | undefined; stagedBytes: number; released?: boolean | undefined }
  >
  /** Authoritative byte ledger for chunked composer/sync body inputs until committed or released. */
  readonly activeBodyInputs: Map<string, { stagedBytes: number; updatedAt: number }>
  /** In-flight `conversation.input.request` (`begin`) keys closing concurrent slot-cap races. */
  readonly pendingBodyBegins: Set<string>
  /** Per-image operation serializer preventing concurrent append/release quota races. */
  readonly imageOpChains: Map<string, Promise<void>>
}

export function createRemoteConnectionQuotaState(connOwnerKey: string): RemoteConnectionQuotaState {
  return {
    connOwnerKey,
    resetEpoch: 0,
    uploadedBytes: 0,
    pendingBytes: 0,
    activeClientImages: new Map(),
    activeBodyInputs: new Map(),
    pendingBodyBegins: new Set(),
    imageOpChains: new Map(),
  }
}

/**
 * Resets staged workspace upload ledgers without disturbing in-flight `pendingBytes` / `pendingBodyBegins`
 * reservations (which are owned and released by each executing RPC's `finally` block).
 */
export function resetRemoteConnectionWorkspaceQuota(quota: RemoteConnectionQuotaState): void {
  quota.resetEpoch += 1
  quota.uploadedBytes = 0
  for (const entry of quota.activeClientImages.values()) {
    entry.released = true
  }
  quota.activeClientImages.clear()
  quota.activeBodyInputs.clear()
}

const REMOTE_WORKSPACE_LEASE_OR_TRANSIENT_RPC_METHODS = new Set<string>([
  'project-directory.list.request',
  'code-trail.read.request',
  'code-review-decisions.list.request',
  'workspace-symbol.definitions.request',
  'conversation.interests.request',
  'conversation.image.write.request',
  'conversation.input.request',
  'conversation.image.read.request',
  'project-file.read.request',
  'project-image.read.request',
  'project-image.chunk.request',
  'universal-skill-preview.read.request',
  'skill-document.read.request',
  'provider-usage.refresh.request',
  'project-scripts.run.request',
])

export function isRemoteWorkspaceLeaseOrTransientRpc(method: string): boolean {
  return (
    method.startsWith('terminal.') || REMOTE_WORKSPACE_LEASE_OR_TRANSIENT_RPC_METHODS.has(method)
  )
}

function enqueueImageOp<T>(
  quota: RemoteConnectionQuotaState,
  imageId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = quota.imageOpChains.get(imageId) ?? Promise.resolve()
  let releaseTail!: () => void
  const tail = new Promise<void>((resolve) => {
    releaseTail = resolve
  })
  const nextChain = prev.then(() => tail)
  quota.imageOpChains.set(imageId, nextChain)
  return prev.then(fn).finally(() => {
    releaseTail()
    if (quota.imageOpChains.get(imageId) === nextChain) {
      quota.imageOpChains.delete(imageId)
    }
  })
}

function reclaimUploadedBytes(quota: RemoteConnectionQuotaState, bytes: number): void {
  if (bytes <= 0) return
  quota.uploadedBytes = Math.max(0, quota.uploadedBytes - bytes)
}

function findClientImageKeyByServerId(
  quota: RemoteConnectionQuotaState,
  serverImageId: string,
): string | undefined {
  for (const [clientId, entry] of quota.activeClientImages) {
    if (entry.serverImageId === serverImageId) return clientId
  }
  return undefined
}

function releaseImageQuotaByServerId(
  quota: RemoteConnectionQuotaState,
  serverImageId: string,
): void {
  const clientId = findClientImageKeyByServerId(quota, serverImageId)
  if (!clientId) return
  const entry = quota.activeClientImages.get(clientId)
  if (entry) {
    entry.released = true
    reclaimUploadedBytes(quota, entry.stagedBytes)
  }
  quota.activeClientImages.delete(clientId)
}

function releaseBodyInputQuota(quota: RemoteConnectionQuotaState, inputId: string): void {
  const entry = quota.activeBodyInputs.get(inputId)
  if (!entry) return
  reclaimUploadedBytes(quota, entry.stagedBytes)
  quota.activeBodyInputs.delete(inputId)
}

function sweepStaleBodyInputs(quota: RemoteConnectionQuotaState, nowMs = Date.now()): void {
  for (const [inputId, entry] of quota.activeBodyInputs) {
    if (nowMs - entry.updatedAt > BODY_INPUT_IDLE_TTL_MS) {
      releaseBodyInputQuota(quota, inputId)
    }
  }
}

function reclaimCommittedSendQuota(
  quota: RemoteConnectionQuotaState,
  committed: {
    readonly imageIds?: readonly string[] | undefined
    readonly inputId?: string | undefined
  },
): void {
  for (const imageId of committed.imageIds ?? []) {
    releaseImageQuotaByServerId(quota, imageId)
  }
  if (committed.inputId) {
    releaseBodyInputQuota(quota, committed.inputId)
  }
}

function decodedBase64Bytes(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((len * 3) / 4) - padding)
}

const REMOTE_UNSAFE_PATH_PATTERN =
  /(?:[a-zA-Z]:[/\\]|\\\\[^\s\\]+\\|file:\/\/|~\/|\/(?:Users|home|var|tmp|private|opt|etc|Volumes|usr|bin|sbin|Library|Applications|nix)\/)/u
const REMOTE_SAFE_SEMVER_RE = /\b(\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?)\b/u
const REMOTE_SAFE_ACP_VERSION_RE = /^\d{1,5}(?:\.\d{1,5}){0,2}$/u

function extractSafeRemoteSemver(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const match = REMOTE_SAFE_SEMVER_RE.exec(raw)
  return match?.[1]
}

function sanitizeRemoteDetailParams(
  params: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!params) return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(params)) {
    if (typeof value !== 'string') {
      out[key] = value
    } else if (!REMOTE_UNSAFE_PATH_PATTERN.test(value)) {
      out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function sanitizeRuntimePreparationForRemote(prep: RuntimePreparation): RuntimePreparation {
  return {
    firstUse: prep.firstUse,
    agents: prep.agents.map((agent) => {
      const safeVersion = extractSafeRemoteSemver(agent.version)
      const safeAgentInfoVersion = extractSafeRemoteSemver(agent.agentInfoVersion)
      const safeAcpVersion =
        agent.acpVersion && REMOTE_SAFE_ACP_VERSION_RE.test(agent.acpVersion.trim())
          ? agent.acpVersion.trim()
          : undefined
      const safeDetail =
        agent.detail === undefined
          ? undefined
          : REMOTE_UNSAFE_PATH_PATTERN.test(agent.detail)
            ? 'Runtime verification could not be completed.'
            : agent.detail
      const safeDetailParams = sanitizeRemoteDetailParams(agent.detailParams)
      return {
        agentId: agent.agentId,
        state: agent.state,
        ...(agent.enabled !== undefined ? { enabled: agent.enabled } : {}),
        ...(agent.pathSource ? { pathSource: agent.pathSource } : {}),
        ...(agent.stale !== undefined ? { stale: agent.stale } : {}),
        ...(agent.checking !== undefined ? { checking: agent.checking } : {}),
        checkedAt: agent.checkedAt,
        ...(safeVersion ? { version: safeVersion } : {}),
        ...(safeAgentInfoVersion ? { agentInfoVersion: safeAgentInfoVersion } : {}),
        ...(safeAcpVersion ? { acpVersion: safeAcpVersion } : {}),
        ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
        ...(agent.detailCode ? { detailCode: agent.detailCode } : {}),
        ...(safeDetailParams ? { detailParams: safeDetailParams } : {}),
      }
    }),
    ...(prep.defaultConfiguredAgents
      ? { defaultConfiguredAgents: [...prep.defaultConfiguredAgents] }
      : {}),
  }
}

export function sanitizeModelCatalogsForRemote<
  T extends { readonly modelCatalogs: Readonly<Record<string, AgentModelCatalog | undefined>> },
>(value: T): T {
  const sanitized: Record<string, AgentModelCatalog | undefined> = {}
  for (const [key, catalog] of Object.entries(value.modelCatalogs)) {
    if (!catalog) continue
    const safeCliVersion = extractSafeRemoteSemver(catalog.cliVersion)
    const safeDetail =
      catalog.detail !== undefined && REMOTE_UNSAFE_PATH_PATTERN.test(catalog.detail)
        ? 'Runtime verification could not be completed.'
        : catalog.detail
    const { cliVersion: _omittedCliVersion, detail: _omittedDetail, ...rest } = catalog
    sanitized[key] = {
      ...rest,
      ...(safeCliVersion ? { cliVersion: safeCliVersion } : {}),
      ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
    }
  }
  return { ...value, modelCatalogs: sanitized }
}

export function withoutEnvNames(change: SessionCatalogChange): SessionCatalogChange {
  const { copiedEnvFiles: _copied, skippedEnvSymlinks: _skipped, ...safe } = change
  return safe
}

function remoteWorktreeResult(
  result: RpcResult<SessionWorktreeMutationResult>,
): RpcResult<SessionWorktreeMutationResult> {
  if (!result.ok) return result
  return {
    ok: true,
    value: {
      ...result.value,
      change: withoutEnvNames(result.value.change),
      copiedEnvFiles: [],
      skippedEnvSymlinks: [],
    },
  }
}

function invalid(message: string): RpcResult<never> {
  return { ok: false, error: { code: 'VALIDATION', message } }
}

function forbidden(message: string): RpcResult<never> {
  return { ok: false, error: { code: 'PERMISSION_DENIED', message } }
}

function unavailable(message: string): RpcResult<never> {
  return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message } }
}

function uncertain(message: string): RpcResult<never> {
  return { ok: false, error: { code: 'UNCERTAIN', message } }
}

const MAX_REMOTE_PROJECT_FILE_QUEUE = 3
const REMOTE_SEND_INLINE_PAYLOAD_LIMIT_BYTES = 128 * 1024
const REMOTE_TERMINAL_WIRE_RATE_BYTES_PER_SEC = 256 * 1024
const REMOTE_TERMINAL_WIRE_BURST_BYTES = 512 * 1024
const REMOTE_TERMINAL_READ_HOLD_BYTES = 68 * 1024
const REMOTE_PROJECT_ROOT_CACHE_TTL_MS = 10_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const WINDOWS_ABS_OR_UNC_PATH_RE = /^(?:[a-zA-Z]:[/\\]|\\\\)/u
const REMOTE_TERMINAL_ANY_PATH_PATTERN =
  /(?:^|[\s'"(])(?:\/[^\s'")]+|[a-zA-Z]:[/\\][^\s'")]+|\\\\[^\s'")]+|~\/)/u

function hasRemoteTerminalUnsafePath(text: string): boolean {
  return REMOTE_UNSAFE_PATH_PATTERN.test(text) || REMOTE_TERMINAL_ANY_PATH_PATTERN.test(text)
}

export function sanitizeTerminalAttachmentCwdForRemoteWire(
  cwd: string,
  worktreeBranch?: string | null,
): string {
  if (worktreeBranch) return `worktree:${worktreeBranch}`
  if (
    !cwd ||
    isAbsolute(cwd) ||
    cwd.startsWith('/') ||
    cwd.startsWith('~') ||
    cwd.startsWith('..') ||
    WINDOWS_ABS_OR_UNC_PATH_RE.test(cwd) ||
    REMOTE_UNSAFE_PATH_PATTERN.test(cwd)
  ) {
    return '.'
  }
  return cwd
}

function sanitizeTerminalAttachmentArrayForRemoteWire(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined
  let changed = false
  const mapped = raw.map((item: unknown) => {
    if (!item || typeof item !== 'object') return item
    const cwd = Reflect.get(item, 'cwd')
    if (typeof cwd !== 'string') return item
    const branch = Reflect.get(item, 'worktreeBranch')
    const safeCwd = sanitizeTerminalAttachmentCwdForRemoteWire(
      cwd,
      typeof branch === 'string' ? branch : null,
    )
    if (safeCwd === cwd) return item
    changed = true
    return { ...item, cwd: safeCwd }
  })
  return changed ? mapped : undefined
}

function sanitizeMessageWrapperTerminalAttachments(rawMessages: unknown): unknown[] | undefined {
  if (!Array.isArray(rawMessages)) return undefined
  let changed = false
  const mapped = rawMessages.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return entry
    const msg = Reflect.get(entry, 'message')
    if (!msg || typeof msg !== 'object') return entry
    const nextAttachments = sanitizeTerminalAttachmentArrayForRemoteWire(
      Reflect.get(msg, 'terminalAttachments'),
    )
    if (!nextAttachments) return entry
    changed = true
    return { ...entry, message: { ...msg, terminalAttachments: nextAttachments } }
  })
  return changed ? mapped : undefined
}

function withoutLocalSkillProposals<T extends object>(value: T): T {
  if (!Object.hasOwn(value, 'skillChangeProposals')) return value
  const copy = { ...value }
  Reflect.deleteProperty(copy, 'skillChangeProposals')
  return copy
}

export function sanitizeConversationPatchTerminalAttachmentsForRemoteWire<T>(patch: T): T {
  if (!patch || typeof patch !== 'object') return patch
  const nextMessages = sanitizeMessageWrapperTerminalAttachments(Reflect.get(patch, 'messages'))
  const safe = withoutSensitiveCodeTrails(withoutLocalSkillProposals(patch))
  return nextMessages ? { ...safe, messages: nextMessages } : safe
}

const REMOTE_UNINTERESTED_KEEP_FAILURE_KINDS = new Set([
  'context_limit',
  'authentication_required',
  'runtime_incompatible',
  'agent_process_crash',
])

/**
 * Projects a committed `ConversationPatch` for a peer that is NOT currently subscribed to
 * `patch.sessionId` (including Warm Standby peers viewing a local workspace).
 * Preserves full `session` sidebar metadata (activity, status, hasUnread, title, worktree),
 * sequence monotonicity, durable user-send ACKs, and hard-failure run headers while stripping
 * assistant message bodies and heavy activity payloads before relay transmission.
 */
export function projectUninterestedConversationPatchForRemoteWire(
  patch: ConversationPatch,
): ConversationPatch {
  const strippedProjection =
    patch.skillChangeProposals !== undefined ||
    Boolean(patch.sessionControlActions?.length) ||
    patch.queue !== undefined ||
    Boolean(patch.delegations?.length) ||
    patch.fanoutBatch !== undefined ||
    Boolean(patch.terminalPreStartDelegations?.length) ||
    patch.activities.length > 0 ||
    patch.activityStates.length > 0 ||
    patch.comments !== undefined ||
    patch.nativeContexts !== undefined ||
    patch.rebuildOperations !== undefined ||
    Boolean(patch.removedMessageIds?.length) ||
    patch.rebuildInputRecovery !== undefined ||
    patch.sessionIssues !== undefined ||
    patch.collaborationNotification !== undefined ||
    patch.messages.some((change) => change.message.role !== 'user' || change.mode !== 'metadata') ||
    patch.runs.some(
      (run) =>
        !(
          run.status === 'failed' &&
          run.failureKind !== undefined &&
          REMOTE_UNINTERESTED_KEEP_FAILURE_KINDS.has(run.failureKind)
        ),
    )

  const filteredResync = strippedProjection
    ? {
        messages: true,
        drafts: patch.resync?.drafts ?? false,
        activityRunIds: patch.resync?.activityRunIds ?? [],
      }
    : patch.resync

  return {
    ...(patch.documentProjection ? { documentProjection: patch.documentProjection } : {}),
    version: patch.version,
    sessionId: patch.sessionId,
    observation: patch.observation,
    session: patch.session,
    ...(patch.receivedInputIds ? { receivedInputIds: patch.receivedInputIds } : {}),
    ...(patch.queuedInputIds ? { queuedInputIds: patch.queuedInputIds } : {}),
    messages: patch.messages
      .filter((change) => change.message.role === 'user')
      .map((change) => ({
        mode: 'metadata' as const,
        message: change.message,
        hasComments: change.hasComments,
      })),
    runs: patch.runs
      .filter(
        (run) =>
          run.status === 'failed' &&
          run.failureKind !== undefined &&
          REMOTE_UNINTERESTED_KEEP_FAILURE_KINDS.has(run.failureKind),
      )
      .map(
        ({
          failureMessage: _failureMessage,
          progressSteps: _progressSteps,
          workspaceChanges: _workspaceChanges,
          ...run
        }) => run,
      ),
    activities: [],
    activityStates: [],
    ...(patch.forkOperation ? { forkOperation: patch.forkOperation } : {}),
    ...(patch.forkBlocked !== undefined ? { forkBlocked: patch.forkBlocked } : {}),
    ...(patch.forkOperation && patch.pendingNativeInteractions
      ? { pendingNativeInteractions: patch.pendingNativeInteractions }
      : {}),
    ...(patch.latestRunId ? { latestRunId: patch.latestRunId } : {}),
    ...(patch.loopBreaker ? { loopBreaker: patch.loopBreaker } : {}),
    ...(filteredResync ? { resync: filteredResync } : {}),
  }
}

export function sanitizeConversationPageTerminalAttachmentsForRemoteWire(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  const scope = Reflect.get(value, 'scope')
  if (scope === 'messages') {
    const nextMessages = sanitizeMessageWrapperTerminalAttachments(Reflect.get(value, 'messages'))
    const safe = withoutSensitiveCodeTrails(withoutLocalSkillProposals(value))
    return nextMessages ? { ...safe, messages: nextMessages } : safe
  }
  if (scope === 'queued-input' || scope === 'rebuild-input') {
    const nextAttachments = sanitizeTerminalAttachmentArrayForRemoteWire(
      Reflect.get(value, 'terminalAttachments'),
    )
    return nextAttachments ? { ...value, terminalAttachments: nextAttachments } : value
  }
  return withoutSensitiveCodeTrails(value)
}

function estimateRemoteWireBytes(value: unknown): number {
  const jsonBytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
  return Math.ceil(jsonBytes * 1.38) + 256
}

function projectTerminalSummaryForRemote(
  summary: TerminalSummary,
  projectRoot: string | undefined,
): TerminalSummary {
  let projectedCwd = '.'
  if (summary.worktreeBranch) {
    projectedCwd = `worktree:${summary.worktreeBranch}`
  } else if (projectRoot && summary.cwd) {
    const rel = relative(projectRoot, summary.cwd)
    if (rel === '') {
      projectedCwd = '.'
    } else if (!rel.startsWith('..') && !isAbsolute(rel)) {
      projectedCwd = rel.replaceAll('\\', '/')
    }
  }
  const safeError =
    summary.errorMessage !== undefined && hasRemoteTerminalUnsafePath(summary.errorMessage)
      ? 'Terminal operation failed.'
      : summary.errorMessage
  const { remoteControlled: _omittedLocalFlag, ...restSummary } = summary
  return {
    ...restSummary,
    cwd: projectedCwd,
    ...(safeError !== undefined ? { errorMessage: safeError } : {}),
  }
}

function parseUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_RE.test(value) ? value : undefined
}

function stripTargetHostKey(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('targetHostKey' in raw)) {
    return raw
  }
  const { targetHostKey: _omittedTargetHostKey, ...rest } = raw as Record<string, unknown>
  return rest
}

function extractInputPayload(payload: Record<string, unknown>): unknown {
  if (payload.input !== undefined) return stripTargetHostKey(payload.input)
  if (!('ownerKey' in payload)) return stripTargetHostKey(payload)
  const { ownerKey: _omittedOwnerKey, ...rest } = payload
  return stripTargetHostKey(rest)
}

/**
 * Enforces all RFC 3.1 Host security invariants and dispatches audited whitelisted RPCs
 * to the local `UtilityProcessClient`, plus serialized bounded queuing for `ProjectFileReader`.
 */
export class RemoteRpcExecutor {
  private readonly utilityClient: UtilityProcessClient
  private readonly getTerminalAccess: () => RemoteTerminalAccessMode
  private readonly onRemoteInterestsUpdated?:
    | ((connOwnerKey: string, sessionIds: string[]) => Promise<RpcResult<{ ready: true }>>)
    | undefined
  private activeProjectFileRead:
    | { readonly connOwnerKey: string; readonly previewKey?: string | undefined }
    | undefined
  private readonly pendingProjectFileQueue: Array<{
    readonly connOwnerKey: string
    readonly previewKey?: string | undefined
    readonly run: () => Promise<RpcResult<unknown>>
    readonly resolve: (result: RpcResult<unknown>) => void
  }> = []
  private activeBackgroundProjectFile:
    | {
        readonly connOwnerKey: string
        readonly hostRequestId: string
        readonly previewKey?: string | undefined
      }
    | undefined
  private readonly activeSkillDocReads = new Map<
    string,
    { readonly connOwnerKey: string; readonly hostRequestId: string }
  >()
  private readonly activePreviewReads = new Map<
    string,
    { readonly connOwnerKey: string; readonly hostRequestId: string }
  >()
  private readonly activeTerminalReadsByOwner = new Set<string>()
  private readonly remoteImageStreams = new RemoteProjectImageStreamHost()
  private readonly inFlightProjectImageReads = new Set<{
    readonly connOwnerKey: string
    cancelled: boolean
  }>()
  private disposed = false
  private terminalWireBucketTokens = REMOTE_TERMINAL_WIRE_BURST_BYTES
  private terminalWireBucketRefilledAtMs = Date.now()
  private lastObservedTerminalAccess: RemoteTerminalAccessMode = 'readonly'
  private terminalOffEpoch = 0
  private projectRootCache: { readonly loadedAtMs: number; readonly roots: Map<string, string> } = {
    loadedAtMs: 0,
    roots: new Map(),
  }
  private projectRootInFlight: Promise<Map<string, string> | undefined> | undefined

  constructor(
    utilityClient: UtilityProcessClient,
    options?: {
      readonly getTerminalAccess?: (() => RemoteTerminalAccessMode) | undefined
      readonly onRemoteInterestsUpdated?:
        | ((connOwnerKey: string, sessionIds: string[]) => Promise<RpcResult<{ ready: true }>>)
        | undefined
    },
  ) {
    this.utilityClient = utilityClient
    this.getTerminalAccess = options?.getTerminalAccess ?? (() => 'readonly')
    this.lastObservedTerminalAccess = this.getTerminalAccess()
    this.onRemoteInterestsUpdated = options?.onRemoteInterestsUpdated
  }

  notifyTerminalAccessChanged(): void {
    this.observeTerminalAccess()
  }

  private observeTerminalAccess(): RemoteTerminalAccessMode {
    const current = this.getTerminalAccess()
    if (current === 'off' && this.lastObservedTerminalAccess !== 'off') {
      this.terminalOffEpoch += 1
    }
    this.lastObservedTerminalAccess = current
    return current
  }

  private refillTerminalWireBucket(now = Date.now()): void {
    const elapsedMs = Math.max(0, now - this.terminalWireBucketRefilledAtMs)
    if (elapsedMs > 0) {
      const refill = (elapsedMs / 1000) * REMOTE_TERMINAL_WIRE_RATE_BYTES_PER_SEC
      this.terminalWireBucketTokens = Math.min(
        REMOTE_TERMINAL_WIRE_BURST_BYTES,
        this.terminalWireBucketTokens + refill,
      )
      this.terminalWireBucketRefilledAtMs = now
    }
  }

  private tryReserveTerminalWireRead(): boolean {
    this.refillTerminalWireBucket()
    if (this.terminalWireBucketTokens < REMOTE_TERMINAL_READ_HOLD_BYTES) return false
    this.terminalWireBucketTokens = Math.max(
      -REMOTE_TERMINAL_WIRE_BURST_BYTES,
      this.terminalWireBucketTokens - REMOTE_TERMINAL_READ_HOLD_BYTES,
    )
    return true
  }

  private settleTerminalWireRead(actualValue?: unknown): void {
    this.refillTerminalWireBucket()
    const actualBytes = actualValue !== undefined ? estimateRemoteWireBytes(actualValue) : 0
    this.terminalWireBucketTokens = Math.max(
      -REMOTE_TERMINAL_WIRE_BURST_BYTES,
      Math.min(
        REMOTE_TERMINAL_WIRE_BURST_BYTES,
        this.terminalWireBucketTokens + REMOTE_TERMINAL_READ_HOLD_BYTES - actualBytes,
      ),
    )
  }

  private async resolveProjectRoot(projectId: string): Promise<string | undefined> {
    const now = Date.now()
    if (now - this.projectRootCache.loadedAtMs < REMOTE_PROJECT_ROOT_CACHE_TTL_MS) {
      return this.projectRootCache.roots.get(projectId)
    }
    if (!this.projectRootInFlight) {
      this.projectRootInFlight = this.utilityClient
        .getProjectCatalog()
        .then((catalog) => {
          if (!catalog.ok) return undefined
          const nextRoots = new Map<string, string>()
          for (const project of catalog.value.projects) {
            nextRoots.set(project.id, project.directoryPath)
          }
          this.projectRootCache = { loadedAtMs: Date.now(), roots: nextRoots }
          return nextRoots
        })
        .catch(() => undefined)
        .finally(() => {
          this.projectRootInFlight = undefined
        })
    }
    const roots = await this.projectRootInFlight
    return roots?.get(projectId)
  }

  releaseAllInteractiveControllers(): void {
    void this.utilityClient.releaseRemoteTerminalControl?.({})
  }

  dispose(): void {
    this.disposed = true
    void this.cancelActiveBackgroundProjectFile()
    this.cancelQueuedProjectFileReads(() => true, 'Remote host is shutting down.')
    for (const entry of this.inFlightProjectImageReads) {
      entry.cancelled = true
    }
    this.remoteImageStreams.dispose()
  }

  async releaseWorkspaceLeases(
    connOwnerKey: string,
    options?: { readonly disconnect?: boolean | undefined },
  ): Promise<void> {
    const disconnect = options?.disconnect === true
    if (disconnect) {
      this.activeTerminalReadsByOwner.delete(connOwnerKey)
    }
    this.remoteImageStreams.revokeForConnection(connOwnerKey)
    this.cancelQueuedProjectFileReads(
      (entry) => entry.connOwnerKey === connOwnerKey,
      disconnect
        ? 'Remote connection closed before file preview started.'
        : 'Remote workspace deactivated before file preview started.',
    )
    for (const entry of this.inFlightProjectImageReads) {
      if (entry.connOwnerKey === connOwnerKey) {
        entry.cancelled = true
      }
    }
    const skillCancels: Promise<unknown>[] = []
    for (const [key, entry] of Array.from(this.activeSkillDocReads)) {
      if (entry.connOwnerKey === connOwnerKey) {
        this.activeSkillDocReads.delete(key)
        skillCancels.push(
          this.utilityClient.cancelSkillDocument(entry.hostRequestId, 'remote:' + connOwnerKey),
        )
      }
    }
    const previewCancels: Promise<unknown>[] = []
    if (this.activeBackgroundProjectFile?.connOwnerKey === connOwnerKey) {
      const cancelPromise = this.cancelActiveBackgroundProjectFile()
      if (cancelPromise) previewCancels.push(cancelPromise)
    }
    for (const [key, entry] of Array.from(this.activePreviewReads)) {
      if (entry.connOwnerKey === connOwnerKey) {
        this.activePreviewReads.delete(key)
        if (this.utilityClient.cancelProjectPreviewRead) {
          previewCancels.push(this.utilityClient.cancelProjectPreviewRead(entry.hostRequestId))
        }
      }
    }
    await Promise.allSettled([
      ...skillCancels,
      ...previewCancels,
      this.utilityClient.releaseConversationInputs(connOwnerKey),
      this.utilityClient.releaseProviderUsageOwner(connOwnerKey),
      this.utilityClient.releaseRemoteTerminalControl?.({ ownerKey: connOwnerKey }),
      this.onRemoteInterestsUpdated?.(connOwnerKey, []),
    ])
  }

  async execute(
    method: string,
    rawPayload: Record<string, unknown> | undefined,
    quota: RemoteConnectionQuotaState,
  ): Promise<RpcResult<unknown>> {
    const result = await this.executeInner(method, rawPayload, quota)
    if (
      !result.ok &&
      (method.startsWith('terminal.') || method.startsWith('project-scripts.')) &&
      hasRemoteTerminalUnsafePath(result.error.message)
    ) {
      return {
        ok: false,
        error: {
          code: result.error.code,
          message: 'Terminal operation failed on the host computer.',
        },
      }
    }
    return result
  }

  private async executeInner(
    method: string,
    rawPayload: Record<string, unknown> | undefined,
    quota: RemoteConnectionQuotaState,
  ): Promise<RpcResult<unknown>> {
    if (
      method === 'universal-skill-proposal.read.request' ||
      method === 'universal-skill-proposal.resolve.request'
    )
      return forbidden('Skill proposals require the local host.')
    if (method === 'universal-skill-import.inspect-remote.request')
      return forbidden('Skill imports require the local host.')
    const audited = auditRemoteRpcRequest(method, rawPayload, quota.connOwnerKey)
    if (!audited.ok) {
      return audited.code === 'FORBIDDEN' ? forbidden(audited.message) : invalid(audited.message)
    }
    const payload = audited.payload
    const inputRaw = extractInputPayload(payload)
    const review = dispatchRemoteCodeReviewRpc(
      this.utilityClient,
      method,
      inputRaw,
      'remote:' + quota.connOwnerKey,
    )
    if (review) {
      const result = await review
      if (!result.ok && /[/\\]/u.test(result.error.message)) {
        return {
          ok: false,
          error: { code: result.error.code, message: 'Code review failed on the host computer.' },
        }
      }
      return result
    }

    switch (method) {
      case 'runtime-preparation.get.request': {
        const parsed =
          payload.input === undefined
            ? { success: true as const, data: undefined }
            : runtimePreparationGetInputSchema.safeParse(payload.input)
        if (!parsed.success) return invalid('Invalid runtime preparation input.')
        const sanitizedInput = parsed.data
          ? (() => {
              const {
                targetHostKey: _omittedTarget,
                expectedHostKey: _omittedExpected,
                ...rest
              } = parsed.data
              return Object.keys(rest).length > 0 ? rest : undefined
            })()
          : undefined
        const res = await this.utilityClient.getRuntimePreparation(sanitizedInput)
        return res.ok ? { ok: true, value: sanitizeRuntimePreparationForRemote(res.value) } : res
      }
      case 'default-session-settings.get.request': {
        const parsed =
          payload.input === undefined
            ? { success: true as const, data: undefined }
            : defaultSessionSettingsGetInputSchema.safeParse(payload.input)
        if (!parsed.success) return invalid('Invalid default session settings input.')
        const res = await this.utilityClient.getDefaultSessionSettingsEditorState(
          parsed.data?.requestedAgents,
        )
        return res.ok ? { ok: true, value: sanitizeModelCatalogsForRemote(res.value) } : res
      }
      case 'project-session-defaults.get.request': {
        const parsed = projectSessionDefaultsGetInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project defaults input.')
        const res = await this.utilityClient.getProjectSessionDefaultsEditorState(parsed.data)
        return res.ok ? { ok: true, value: sanitizeModelCatalogsForRemote(res.value) } : res
      }
      case 'project-session-defaults.save.request': {
        const parsed = projectSessionDefaultsSaveInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project defaults save input.')
        return (
          this.utilityClient.saveProjectSessionDefaults?.(parsed.data) ??
          unavailable('Project defaults save is unavailable.')
        )
      }
      case 'project-session-defaults.reset.request': {
        const parsed = projectSessionDefaultsResetInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project defaults reset input.')
        return (
          this.utilityClient.resetProjectSessionDefaults?.(parsed.data) ??
          unavailable('Project defaults reset is unavailable.')
        )
      }
      case 'project-catalog.get.request':
        return this.utilityClient.getProjectCatalog()
      case 'project-context.read.request': {
        const parsed = projectContextInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readProjectContext(parsed.data)
          : invalid('Invalid project context input.')
      }
      case 'project-catalog.rename.request': {
        const parsed = projectNameChangeSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.renameProject(parsed.data)
          : invalid('Invalid project rename input.')
      }
      case 'project-catalog.archive.request': {
        const parsed = projectArchiveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.archiveProject(parsed.data)
          : invalid('Invalid project archive input.')
      }
      case 'project-catalog.restore.request': {
        const parsed = projectArchiveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.restoreProject(parsed.data)
          : invalid('Invalid project restore input.')
      }
      case 'workspace-archive.prepare.request': {
        const parsed = workspaceArchivePrepareInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.prepareWorkspaceArchive(parsed.data)
          : invalid('Invalid workspace archive prepare input.')
      }
      case 'workspace-archive.read.request': {
        const parsed = workspaceArchiveOperationInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readWorkspaceArchive(parsed.data)
          : invalid('Invalid workspace archive read input.')
      }
      case 'workspace-archive.cancel.request': {
        const parsed = workspaceArchiveOperationInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.cancelWorkspaceArchive(parsed.data)
          : invalid('Invalid workspace archive cancel input.')
      }
      case 'native-session.resolve.request': {
        const parsed = nativeSessionResolveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.resolveNativeSession(parsed.data)
          : invalid('Invalid native session resolve input.')
      }
      case 'project-worktrees.list.request': {
        const parsed = projectWorktreeListInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree list input.')
        return (
          this.utilityClient.listProjectWorktrees?.(parsed.data) ??
          unavailable('Project worktrees are unavailable.')
        )
      }
      case 'session-catalog.get.request': {
        const parsed = sessionCatalogPageInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getSessionCatalog(parsed.data)
          : invalid('Invalid session catalog input.')
      }
      case 'session-page.get.request': {
        const parsed = sessionPageInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getSessionPage(parsed.data)
          : invalid('Invalid session page input.')
      }
      case 'session-groups.get.request': {
        const parsed = sessionGroupPageInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getSessionGroups(parsed.data)
          : invalid('Invalid session groups input.')
      }
      case 'session-group.get.request': {
        const parsed = sessionGroupDetailInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getSessionGroup(parsed.data)
          : invalid('Invalid session group input.')
      }
      case 'session-membership.get.request': {
        const parsed = sessionMembershipInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getSessionMembership(parsed.data)
          : invalid('Invalid session membership input.')
      }
      case 'session-navigation.locate.request': {
        const parsed = locateSessionNavigationInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.locateSessionNavigation(parsed.data)
          : invalid('Invalid locate session input.')
      }
      case 'session-creation.state.request': {
        const parsed = sessionCreationStateInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getSessionCreationState(parsed.data)
          : invalid('Invalid session creation state input.')
      }
      case 'session-creation.prepare.request': {
        const parsed = sessionCreationPrepareInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid session creation prepare input.')
        const res = await this.utilityClient.prepareSessionCreation(parsed.data)
        return res.ok ? { ok: true, value: sanitizeModelCatalogsForRemote(res.value) } : res
      }
      case 'session-group.create.request': {
        const parsed = createSessionGroupInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.createSessionGroup(parsed.data)
          : invalid('Invalid create session group input.')
      }
      case 'session-group.update.request': {
        const parsed = updateSessionGroupInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.updateSessionGroup(parsed.data)
          : invalid('Invalid update session group input.')
      }
      case 'session-group.move.request': {
        const parsed = moveSessionGroupInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.moveSessionGroup(parsed.data)
          : invalid('Invalid move session group input.')
      }
      case 'session-group.dissolve.request': {
        const parsed = dissolveSessionGroupInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.dissolveSessionGroup(parsed.data)
          : invalid('Invalid dissolve session group input.')
      }
      case 'session-group.set.request': {
        const parsed = setSessionGroupInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.setSessionGroup(parsed.data)
          : invalid('Invalid set session group input.')
      }
      case 'session.create.request': {
        const parsed = sessionCreateInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid create session input.')
        const result = await this.utilityClient.createSession(parsed.data)
        return result.ok ? { ok: true, value: withoutEnvNames(result.value) } : result
      }
      case 'session.rename.request': {
        const parsed = sessionRenameInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.renameSession(parsed.data)
          : invalid('Invalid rename session input.')
      }
      case 'session.mark-read.request': {
        const parsed = sessionMarkReadInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.markSessionRead(parsed.data)
          : invalid('Invalid mark read input.')
      }
      case 'session.archive.request': {
        const parsed = sessionArchiveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.archiveSession(parsed.data)
          : invalid('Invalid archive session input.')
      }
      case 'session.restore.request': {
        const parsed = sessionRestoreInputSchema.safeParse(inputRaw)
        return parsed.success && !parsed.data.searchCheckout
          ? this.utilityClient.restoreSession(parsed.data)
          : invalid('Invalid restore session input.')
      }
      case 'session.delete.prepare.request': {
        const parsed = sessionDeletePrepareInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid prepare delete session input.')
        return (
          this.utilityClient.prepareDeleteSession?.(parsed.data) ??
          unavailable('Delete session preparation is unavailable.')
        )
      }
      case 'session.delete.confirm.request': {
        const parsed = sessionDeleteConfirmInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid confirm delete session input.')
        return (
          this.utilityClient.confirmDeleteSession?.(parsed.data) ??
          unavailable('Delete session confirmation is unavailable.')
        )
      }
      case 'session-sidebar-hidden.set.request': {
        const parsed = sessionSidebarHiddenInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.setSessionSidebarHidden(parsed.data)
          : invalid('Invalid sidebar hidden input.')
      }
      case 'session-pin.set.request': {
        const parsed = sessionPinInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.setSessionPinned(parsed.data)
          : invalid('Invalid session pin input.')
      }
      case 'session-settings.get.request': {
        const parsed = sessionSettingsInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid session settings input.')
        const res = await this.utilityClient.getSessionSettings(parsed.data)
        return res.ok ? { ok: true, value: sanitizeModelCatalogsForRemote(res.value) } : res
      }
      case 'session-settings.save.request': {
        const parsed = sessionSettingsSaveInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid save session settings input.')
        const res = await this.utilityClient.saveSessionSettings(parsed.data)
        return res.ok ? { ok: true, value: sanitizeModelCatalogsForRemote(res.value) } : res
      }
      case 'session-permission.save.request': {
        const parsed = sessionPermissionSaveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.saveSessionPermission(parsed.data)
          : invalid('Invalid save session permission input.')
      }
      case 'session-speed.save.request': {
        const parsed = sessionSpeedSaveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.saveSessionSpeed(parsed.data)
          : invalid('Invalid save session speed input.')
      }
      case 'session-lead-model.save.request': {
        const parsed = sessionLeadModelSaveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.saveSessionLeadModel(parsed.data)
          : invalid('Invalid save session Lead model input.')
      }
      case 'session.fork.request': {
        const parsed = sessionForkInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid fork session input.')
        return this.utilityClient.forkSession(parsed.data)
      }
      case 'conversation.interests.request': {
        const parsed = conversationInterestsSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation interests input.')
        if (this.onRemoteInterestsUpdated) {
          return this.onRemoteInterestsUpdated(quota.connOwnerKey, parsed.data.sessionIds)
        }
        return this.utilityClient.setConversationInterests(parsed.data.sessionIds)
      }
      case 'conversation.get.request': {
        const parsed = conversationGetInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getConversation(parsed.data, true)
          : invalid('Invalid conversation get input.')
      }
      case 'conversation.send.request': {
        const parsed = conversationSendInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation send input.')
        if (
          parsed.data.terminalAttachments &&
          parsed.data.terminalAttachments.length > 0 &&
          this.getTerminalAccess() === 'off'
        ) {
          return forbidden('Remote terminal access is turned off on the host computer.')
        }
        const inlinePayloadBytes = Buffer.byteLength(JSON.stringify(parsed.data), 'utf8')
        if (
          parsed.data.content.length > CONVERSATION_INPUT_WRITE_BYTES ||
          inlinePayloadBytes > REMOTE_SEND_INLINE_PAYLOAD_LIMIT_BYTES
        ) {
          return invalid('Inline conversation message exceeds size limit; use chunked input.')
        }
        const transientBytes = parsed.data.inputId
          ? 0
          : Buffer.byteLength(parsed.data.content, 'utf8')
        if (
          transientBytes > 0 &&
          quota.uploadedBytes + quota.pendingBytes + transientBytes > REMOTE_HOST_MAX_UPLOAD_BYTES
        ) {
          return forbidden('Remote connection upload quota (64 MiB) exceeded.')
        }
        quota.pendingBytes += transientBytes
        try {
          const res = await this.utilityClient.sendConversationMessage(
            parsed.data,
            quota.connOwnerKey,
            true,
          )
          if (res.ok) {
            reclaimCommittedSendQuota(quota, parsed.data)
          }
          return res
        } finally {
          quota.pendingBytes -= transientBytes
        }
      }
      case 'conversation.input.request': {
        const parsed = conversationInputWriteSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation input write.')
        const data = parsed.data
        const chunkBytes = data.type === 'append' ? Buffer.byteLength(data.text, 'utf8') : 0
        if (
          chunkBytes > 0 &&
          quota.uploadedBytes + quota.pendingBytes + chunkBytes > REMOTE_HOST_MAX_UPLOAD_BYTES
        ) {
          return forbidden('Remote connection upload quota (64 MiB) exceeded.')
        }
        let reservedBeginKey: string | undefined
        if (data.type === 'begin') {
          sweepStaleBodyInputs(quota)
          const beginKey = `${data.sessionId}:${data.clientMessageId}`
          if (!quota.pendingBodyBegins.has(beginKey)) {
            if (
              quota.activeBodyInputs.size + quota.pendingBodyBegins.size >=
              MAX_ACTIVE_BODY_INPUTS
            ) {
              return forbidden('Remote connection active body input quota exceeded.')
            }
            quota.pendingBodyBegins.add(beginKey)
            reservedBeginKey = beginKey
          }
        }
        const startResetEpoch = quota.resetEpoch
        quota.pendingBytes += chunkBytes
        try {
          const res = await this.utilityClient.writeConversationInput(data, quota.connOwnerKey)
          if (quota.resetEpoch !== startResetEpoch) {
            if (res.ok && data.type === 'begin') {
              void this.utilityClient
                .writeConversationInput(
                  { type: 'release', sessionId: data.sessionId, inputId: res.value.inputId },
                  quota.connOwnerKey,
                )
                .catch(() => undefined)
            }
            return res
          }
          if (res.ok) {
            const nowMs = Date.now()
            if (data.type === 'begin') {
              const existing = quota.activeBodyInputs.get(res.value.inputId)
              if (existing) existing.updatedAt = nowMs
              else
                quota.activeBodyInputs.set(res.value.inputId, { stagedBytes: 0, updatedAt: nowMs })
            } else if (data.type === 'append') {
              const existing = quota.activeBodyInputs.get(data.inputId)
              const prevBytes = existing?.stagedBytes ?? 0
              const nextBytes = Math.max(prevBytes, res.value.bytes)
              const delta = nextBytes - prevBytes
              quota.uploadedBytes += delta
              if (existing) {
                existing.stagedBytes = nextBytes
                existing.updatedAt = nowMs
              } else {
                quota.activeBodyInputs.set(data.inputId, {
                  stagedBytes: nextBytes,
                  updatedAt: nowMs,
                })
              }
            } else if (data.type === 'seal') {
              const existing = quota.activeBodyInputs.get(data.inputId)
              if (existing) existing.updatedAt = nowMs
            } else if (data.type === 'release') {
              releaseBodyInputQuota(quota, data.inputId)
            }
          } else if (
            chunkBytes > 0 &&
            (res.error.code === 'UNCERTAIN' || res.error.code === 'TIMEOUT')
          ) {
            const nowMs = Date.now()
            quota.uploadedBytes += chunkBytes
            if (data.type === 'append') {
              const entry = quota.activeBodyInputs.get(data.inputId)
              if (entry) {
                entry.stagedBytes += chunkBytes
                entry.updatedAt = nowMs
              } else {
                quota.activeBodyInputs.set(data.inputId, {
                  stagedBytes: chunkBytes,
                  updatedAt: nowMs,
                })
              }
            }
          }
          return res
        } finally {
          if (reservedBeginKey) quota.pendingBodyBegins.delete(reservedBeginKey)
          quota.pendingBytes -= chunkBytes
        }
      }
      case 'conversation.image.write.request': {
        const parsed = remoteImageWriteInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation image write input.')
        const data = parsed.data
        if (data.type === 'begin') {
          const startResetEpoch = quota.resetEpoch
          const isNewImageBegin = !quota.activeClientImages.has(data.clientImageId)
          if (isNewImageBegin && quota.activeClientImages.size >= REMOTE_HOST_MAX_UPLOAD_IMAGES) {
            return forbidden('Remote connection image count quota (16) exceeded.')
          }
          if (isNewImageBegin) {
            quota.activeClientImages.set(data.clientImageId, { stagedBytes: 0 })
          }
          try {
            const res = await this.utilityClient.writeConversationImage(data, quota.connOwnerKey)
            if (quota.resetEpoch !== startResetEpoch) {
              if (res.ok) {
                void this.utilityClient
                  .writeConversationImage(
                    { type: 'release', sessionId: data.sessionId, imageId: res.value.imageId },
                    quota.connOwnerKey,
                  )
                  .catch(() => undefined)
              }
              return res
            }
            if (res.ok) {
              const existing = quota.activeClientImages.get(data.clientImageId)
              quota.activeClientImages.set(data.clientImageId, {
                serverImageId: res.value.imageId,
                stagedBytes: existing?.stagedBytes ?? 0,
              })
            } else if (res.error.code !== 'UNCERTAIN' && isNewImageBegin) {
              quota.activeClientImages.delete(data.clientImageId)
            }
            return res
          } catch (error) {
            if (isNewImageBegin && quota.resetEpoch === startResetEpoch) {
              quota.activeClientImages.delete(data.clientImageId)
            }
            throw error
          }
        }

        return enqueueImageOp(quota, data.imageId, async () => {
          const startResetEpoch = quota.resetEpoch
          const chunkBytes =
            data.type === 'append'
              ? decodedBase64Bytes(data.data)
              : data.type === 'append_batch'
                ? data.chunks.reduce((sum, chunk) => sum + decodedBase64Bytes(chunk), 0)
                : 0
          if (chunkBytes > 0) sweepStaleBodyInputs(quota)
          if (
            chunkBytes > 0 &&
            quota.uploadedBytes + quota.pendingBytes + chunkBytes > REMOTE_HOST_MAX_UPLOAD_BYTES
          ) {
            return forbidden('Remote connection upload quota (64 MiB) exceeded.')
          }
          let remainingReservedBytes = chunkBytes
          quota.pendingBytes += remainingReservedBytes
          try {
            const settleChunkReservation = (stepBytes: number, chargeToStaged: boolean): void => {
              if (stepBytes <= 0) return
              const deduct = Math.min(remainingReservedBytes, stepBytes)
              remainingReservedBytes -= deduct
              quota.pendingBytes -= deduct
              if (!chargeToStaged) return
              const clientId = findClientImageKeyByServerId(quota, data.imageId)
              const entry = clientId ? quota.activeClientImages.get(clientId) : undefined
              if (!entry || entry.released) return
              quota.uploadedBytes += stepBytes
              entry.stagedBytes += stepBytes
            }

            if (data.type === 'append_batch') {
              let offset = data.offset
              let lastResult: RpcResult<unknown> = {
                ok: false,
                error: { code: 'VALIDATION', message: 'Empty image upload batch.' },
              }
              for (const chunk of data.chunks) {
                if (quota.resetEpoch !== startResetEpoch) {
                  lastResult = unavailable('Remote workspace was deactivated.')
                  break
                }
                const stepBytes = decodedBase64Bytes(chunk)
                // oxlint-disable-next-line no-await-in-loop -- Sequentially commits 32 KiB chunks locally so offset invariants stay strict.
                const stepRes = await this.utilityClient.writeConversationImage(
                  {
                    type: 'append',
                    sessionId: data.sessionId,
                    imageId: data.imageId,
                    offset,
                    data: chunk,
                  },
                  quota.connOwnerKey,
                )
                lastResult = stepRes
                if (stepRes.ok) {
                  settleChunkReservation(stepBytes, true)
                  offset = stepRes.value.offset
                } else {
                  settleChunkReservation(
                    stepBytes,
                    stepRes.error.code === 'UNCERTAIN' || stepRes.error.code === 'TIMEOUT',
                  )
                  break
                }
              }
              return lastResult
            }

            const res = await this.utilityClient.writeConversationImage(data, quota.connOwnerKey)
            if (res.ok) {
              if (data.type === 'append') {
                settleChunkReservation(chunkBytes, true)
              } else if (data.type === 'release') {
                releaseImageQuotaByServerId(quota, data.imageId)
              }
            } else if (res.error.code === 'UNCERTAIN' || res.error.code === 'TIMEOUT') {
              if (data.type === 'append') settleChunkReservation(chunkBytes, true)
            } else if (data.type === 'seal' && res.error.code !== 'CONFLICT') {
              releaseImageQuotaByServerId(quota, data.imageId)
            }
            return res
          } finally {
            if (remainingReservedBytes > 0) {
              quota.pendingBytes -= remainingReservedBytes
            }
          }
        })
      }
      case 'conversation.image.read.request': {
        const parsed = imageReadInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readConversationImage(parsed.data, quota.connOwnerKey)
          : invalid('Invalid conversation image read input.')
      }
      case 'conversation.stop.request': {
        const parsed = conversationStopInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.stopConversation(parsed.data)
          : invalid('Invalid conversation stop input.')
      }
      case 'conversation.recover-occupied-context.request': {
        const parsed = recoverOccupiedContextInputSchema.safeParse(inputRaw)
        return parsed.success && this.utilityClient.recoverOccupiedNativeContext
          ? this.utilityClient.recoverOccupiedNativeContext(parsed.data)
          : invalid('Invalid occupied context recovery input.')
      }
      case 'conversation.returned-input.request': {
        const parsed = conversationReturnedInputActionSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.resolveReturnedInput(parsed.data)
          : invalid('Invalid returned input action.')
      }
      case 'conversation.usage.get.request': {
        const parsed = sessionUsageGetInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation usage input.')
        return (
          this.utilityClient.getSessionUsage?.(parsed.data) ??
          unavailable('Session usage is unavailable.')
        )
      }
      case 'conversation.breaker.respond.request': {
        const parsed = loopBreakerActionInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid loop breaker input.')
        return (
          this.utilityClient.respondLoopBreaker?.(parsed.data) ??
          unavailable('Loop breaker is unavailable.')
        )
      }
      case 'conversation.queue.steer.request': {
        const parsed = conversationQueueActionInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.steerQueuedConversationMessage(parsed.data)
          : invalid('Invalid queue steer input.')
      }
      case 'conversation.queue.return.request': {
        const parsed = conversationQueueReturnInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.returnQueuedConversationMessage(parsed.data)
          : invalid('Invalid queue return input.')
      }
      case 'conversation.queue.remove.request': {
        const parsed = conversationQueueActionInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.removeQueuedConversationMessage(parsed.data)
          : invalid('Invalid queue remove input.')
      }
      case 'conversation.queue.resume.request': {
        const parsed = conversationQueueActionInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.resumeConversationQueue(parsed.data)
          : invalid('Invalid queue resume input.')
      }
      case 'conversation.queue.enabled.request': {
        const parsed = conversationQueueEnabledInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.setConversationQueueEnabled(parsed.data)
          : invalid('Invalid queue enabled input.')
      }
      case 'conversation.resolve-lead-handoff.request': {
        const parsed = resolveLeadHandoffProposalInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.resolveLeadHandoffProposal(parsed.data)
          : invalid('Invalid lead handoff input.')
      }
      case 'collaboration.action.request': {
        const parsed = collaborationActionInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.actOnCollaboration(parsed.data, true)
          : invalid('Invalid collaboration action input.')
      }
      case 'delegation.respond.request': {
        const parsed = roleDelegationRespondInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.respondRoleDelegation(parsed.data)
          : invalid('Invalid delegation respond input.')
      }
      case 'delegation.policy.revoke.request': {
        const parsed = revokeDelegationPolicyInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.revokeDelegationPolicy(parsed.data)
          : invalid('Invalid delegation revoke input.')
      }
      case 'native-permission.respond.request': {
        const parsed = nativePermissionRespondInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.respondNativePermission(parsed.data)
          : invalid('Invalid native permission input.')
      }
      case 'native-input.read.request': {
        const parsed = nativeInputReadSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readNativeInput(parsed.data)
          : invalid('Invalid native input read.')
      }
      case 'native-input.respond.request': {
        const parsed = nativeInputRespondSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.respondNativeInput(parsed.data)
          : invalid('Invalid native input respond.')
      }
      case 'native-input.opened.request': {
        const parsed = nativeInputReadSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.confirmNativeInputURL(parsed.data)
          : invalid('Invalid native input opened.')
      }
      case 'comment-draft.save.request': {
        const parsed = commentDraftSaveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.saveCommentDraft(parsed.data, true)
          : invalid('Invalid comment draft save.')
      }
      case 'comment-draft.remove.request': {
        const parsed = commentDraftRemoveInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.removeCommentDraft(parsed.data)
          : invalid('Invalid comment draft remove.')
      }
      case 'comment-source.resolve.request': {
        const inputObj =
          inputRaw && typeof inputRaw === 'object'
            ? Object.fromEntries(Object.entries(inputRaw))
            : {}
        const sessionId = parseUuid(inputObj.sessionId)
        const commentId = parseUuid(inputObj.commentId)
        return sessionId && commentId
          ? this.utilityClient.resolveCommentSource(sessionId, commentId, true)
          : invalid('Invalid comment source resolve.')
      }
      case 'universal-skills.list.request': {
        const parsed = listUniversalSkillsInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid Skill list input.')
        const { targetHostKey: _target, ...input } = parsed.data
        return this.utilityClient.listUniversalSkills(input, true)
      }
      case 'skills.read.request': {
        const parsed = skillCatalogReadSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readSkillCatalog(parsed.data, true)
          : invalid('Invalid skills read input.')
      }
      case 'skills.cancel.request': {
        const inputObj =
          inputRaw && typeof inputRaw === 'object'
            ? Object.fromEntries(Object.entries(inputRaw))
            : {}
        const sessionId = parseUuid(inputObj.sessionId)
        // Do not cancel shared Host-local session skill readers on behalf of a single remote peer.
        return sessionId
          ? { ok: true, value: { ready: true } }
          : invalid('Invalid skills cancel input.')
      }
      case 'universal-skill-preview.read.request':
      case 'skill-document.read.request': {
        const parsed =
          method === 'skill-document.read.request'
            ? skillDocumentReadSchema.safeParse(inputRaw)
            : readUniversalSkillPreviewInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid skill document read input.')
        const hostRequestId = randomUUID()
        const key = `${quota.connOwnerKey}:${parsed.data.requestId}`
        this.activeSkillDocReads.set(key, { connOwnerKey: quota.connOwnerKey, hostRequestId })
        try {
          if ('scope' in parsed.data) {
            const { targetHostKey: _target, ...input } = parsed.data
            return await this.utilityClient.readUniversalSkillPreview(
              { ...input, requestId: hostRequestId },
              true,
              'remote:' + quota.connOwnerKey,
            )
          }
          return await this.utilityClient.readSkillDocument(
            { ...parsed.data, requestId: hostRequestId },
            true,
            'remote:' + quota.connOwnerKey,
          )
        } finally {
          if (this.activeSkillDocReads.get(key)?.hostRequestId === hostRequestId) {
            this.activeSkillDocReads.delete(key)
          }
        }
      }
      case 'skill-document.cancel.request': {
        const inputObj =
          inputRaw && typeof inputRaw === 'object'
            ? Object.fromEntries(Object.entries(inputRaw))
            : {}
        const requestId = parseUuid(inputObj.requestId)
        if (!requestId) return invalid('Invalid skill document cancel input.')
        const key = `${quota.connOwnerKey}:${requestId}`
        const active = this.activeSkillDocReads.get(key)
        if (!active) return { ok: true, value: { ready: true } }
        this.activeSkillDocReads.delete(key)
        return this.utilityClient.cancelSkillDocument(
          active.hostRequestId,
          'remote:' + quota.connOwnerKey,
        )
      }
      case 'side-chat.create.request': {
        const parsed = createSideChatInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.createSideChat(parsed.data)
          : invalid('Invalid side chat create input.')
      }
      case 'side-chat.create-receipt.request': {
        const parsed = readSideChatReceiptInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readCreateSideChatReceipt(parsed.data)
          : invalid('Invalid side chat receipt input.')
      }
      case 'side-chat.list.request': {
        const parsed = listSideChatsInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.listSideChats(parsed.data)
          : invalid('Invalid side chat list input.')
      }
      case 'side-chat.discard-empty.request': {
        const parsed = discardEmptySideChatInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.discardEmptySideChat(parsed.data)
          : invalid('Invalid side chat discard input.')
      }
      case 'side-chat.sync-main.request': {
        const parsed = sideChatSyncMainInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid side chat sync input.')
        const inlinePayloadBytes = Buffer.byteLength(JSON.stringify(parsed.data), 'utf8')
        if (inlinePayloadBytes > REMOTE_SEND_INLINE_PAYLOAD_LIMIT_BYTES) {
          return invalid('Side chat sync payload exceeds inline size limit.')
        }
        if (
          quota.uploadedBytes + quota.pendingBytes + inlinePayloadBytes >
          REMOTE_HOST_MAX_UPLOAD_BYTES
        ) {
          return forbidden('Remote connection upload quota (64 MiB) exceeded.')
        }
        quota.pendingBytes += inlinePayloadBytes
        try {
          const res = await this.utilityClient.syncSideChatToMain(
            parsed.data,
            quota.connOwnerKey,
            true,
          )
          if (res.ok) {
            reclaimCommittedSendQuota(quota, parsed.data)
          }
          return res
        } finally {
          quota.pendingBytes -= inlinePayloadBytes
        }
      }
      case 'side-chat.sync-main-receipt.request': {
        const parsed = readSideChatReceiptInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readSyncSideChatReceipt(parsed.data)
          : invalid('Invalid side chat sync receipt input.')
      }
      case 'project-file.read.request': {
        const parsed = projectFileReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project file read input.')
        const isBackground = parsed.data.backgroundCheck === true
        if (isBackground) {
          if (
            this.activeProjectFileRead ||
            this.pendingProjectFileQueue.length > 0 ||
            this.activeBackgroundProjectFile
          ) {
            return unavailable('File preview is busy. Try again.')
          }
          const bgHostRequestId = randomUUID()
          const bgPreviewKey = parsed.data.requestId
            ? `${quota.connOwnerKey}:${parsed.data.requestId}`
            : undefined
          const bgEntry = {
            connOwnerKey: quota.connOwnerKey,
            hostRequestId: bgHostRequestId,
            ...(bgPreviewKey ? { previewKey: bgPreviewKey } : {}),
          }
          this.activeBackgroundProjectFile = bgEntry
          if (bgPreviewKey) {
            this.activePreviewReads.set(bgPreviewKey, bgEntry)
          }
          try {
            const res = await this.utilityClient.readProjectFile({
              ...parsed.data,
              requestId: bgHostRequestId,
              workspaceOnly: true,
            })
            if (!res.ok) return res
            const { absolutePath: _hostAbsolutePath, ...sanitized } = res.value
            return { ok: true, value: sanitized }
          } finally {
            if (this.activeBackgroundProjectFile === bgEntry) {
              this.activeBackgroundProjectFile = undefined
            }
            if (
              bgPreviewKey &&
              this.activePreviewReads.get(bgPreviewKey)?.hostRequestId === bgHostRequestId
            ) {
              this.activePreviewReads.delete(bgPreviewKey)
            }
          }
        }
        void this.cancelActiveBackgroundProjectFile()
        const hostRequestId = parsed.data.requestId ? randomUUID() : undefined
        const previewKey = parsed.data.requestId
          ? `${quota.connOwnerKey}:${parsed.data.requestId}`
          : undefined
        return await this.enqueueProjectFileRead(quota.connOwnerKey, previewKey, async () => {
          if (previewKey && hostRequestId) {
            this.activePreviewReads.set(previewKey, {
              connOwnerKey: quota.connOwnerKey,
              hostRequestId,
            })
          }
          try {
            const res = await this.utilityClient.readProjectFile({
              ...parsed.data,
              ...(hostRequestId ? { requestId: hostRequestId } : {}),
              workspaceOnly: true,
            })
            if (!res.ok) return res
            const { absolutePath: _hostAbsolutePath, ...sanitized } = res.value
            return { ok: true, value: sanitized }
          } finally {
            if (
              previewKey &&
              this.activePreviewReads.get(previewKey)?.hostRequestId === hostRequestId
            ) {
              this.activePreviewReads.delete(previewKey)
            }
          }
        })
      }
      case 'project-image.read.request': {
        if (this.disposed) return unavailable('Remote host is shutting down.')
        const parsed = projectImageReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project image read input.')
        const inFlight = { connOwnerKey: quota.connOwnerKey, cancelled: false }
        this.inFlightProjectImageReads.add(inFlight)
        const hostRequestId = parsed.data.requestId ? randomUUID() : undefined
        const previewKey = parsed.data.requestId
          ? `${quota.connOwnerKey}:${parsed.data.requestId}`
          : undefined
        if (previewKey && hostRequestId) {
          this.activePreviewReads.set(previewKey, {
            connOwnerKey: quota.connOwnerKey,
            hostRequestId,
          })
        }
        try {
          const res = await this.utilityClient.readProjectImage(
            {
              ...parsed.data,
              ...(hostRequestId ? { requestId: hostRequestId } : {}),
            },
            true,
            {
              streamGrant: true,
            },
          )
          if (inFlight.cancelled || this.disposed) {
            return unavailable('Remote connection closed before image read completed.')
          }
          if (!res.ok) return res
          const {
            absolutePath: _hostAbsolutePath,
            streamGrantMeta,
            remoteStreamId: _ignoredRemoteStreamId,
            ...sanitized
          } = res.value
          if (streamGrantMeta) {
            const remoteStreamId = this.remoteImageStreams.mint(quota.connOwnerKey, streamGrantMeta)
            if (!remoteStreamId) {
              return {
                ok: false,
                error: {
                  code: 'RUNTIME_UNAVAILABLE',
                  message: 'Remote image streaming is unavailable.',
                },
              }
            }
            return { ok: true, value: { ...sanitized, remoteStreamId } }
          }
          return { ok: true, value: sanitized }
        } finally {
          this.inFlightProjectImageReads.delete(inFlight)
          if (
            previewKey &&
            this.activePreviewReads.get(previewKey)?.hostRequestId === hostRequestId
          ) {
            this.activePreviewReads.delete(previewKey)
          }
        }
      }
      case 'project-preview.cancel.request': {
        const inputObj =
          inputRaw && typeof inputRaw === 'object'
            ? Object.fromEntries(Object.entries(inputRaw))
            : {}
        const requestId = parseUuid(inputObj.requestId)
        if (!requestId) return invalid('Invalid project preview cancel input.')
        const key = `${quota.connOwnerKey}:${requestId}`
        const cancelledQueued = this.cancelQueuedProjectFileReads(
          (entry) => entry.previewKey === key,
          'Remote file preview was cancelled before starting.',
        )
        const active = this.activePreviewReads.get(key)
        if (!active) return { ok: true, value: { ready: true } }
        this.activePreviewReads.delete(key)
        if (this.activeBackgroundProjectFile?.hostRequestId === active.hostRequestId) {
          this.activeBackgroundProjectFile = undefined
        }
        if (cancelledQueued) return { ok: true, value: { ready: true } }
        return (
          this.utilityClient.cancelProjectPreviewRead?.(active.hostRequestId) ?? {
            ok: true,
            value: { ready: true },
          }
        )
      }
      case 'project-image.chunk.request': {
        const parsed = remoteProjectImageChunkInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project image chunk input.')
        return this.remoteImageStreams.readChunk(quota.connOwnerKey, parsed.data)
      }
      case 'workspace-changes.read.request': {
        const parsed = workspaceChangesReadInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readWorkspaceChanges(parsed.data)
          : invalid('Invalid workspace changes read input.')
      }
      case 'workspace-changes.file-read.request': {
        const parsed = workspaceChangeFileReadInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readWorkspaceChangeFile(parsed.data, true)
          : invalid('Invalid workspace change file read input.')
      }
      case 'workspace-changes.undo.request': {
        const parsed = workspaceChangesUndoInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.undoWorkspaceChanges(parsed.data, true)
          : invalid('Invalid workspace undo input.')
      }
      case 'session-checkpoints.list.request': {
        const parsed = sessionCheckpointsListInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid checkpoints list input.')
        return (
          this.utilityClient.listSessionCheckpoints?.(parsed.data) ??
          unavailable('Session checkpoints are unavailable.')
        )
      }
      case 'session-checkpoints.preview-restore.request': {
        const parsed = sessionCheckpointRestorePreviewInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid checkpoint preview input.')
        return (
          this.utilityClient.previewSessionCheckpointRestore?.(parsed.data) ??
          unavailable('Session checkpoints are unavailable.')
        )
      }
      case 'session-checkpoints.restore.request': {
        const parsed = sessionCheckpointRestoreInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid checkpoint restore input.')
        return (
          this.utilityClient.restoreSessionCheckpoint?.(parsed.data, true) ??
          unavailable('Session checkpoints are unavailable.')
        )
      }
      case 'session-checkpoints.restore-and-fork.request': {
        const parsed = sessionCheckpointRestoreAndForkInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid checkpoint restore-and-fork input.')
        return (
          this.utilityClient.restoreAndForkSessionCheckpoint?.(parsed.data, true) ??
          unavailable('Session checkpoints are unavailable.')
        )
      }
      case 'session-change-steps.list.request': {
        const parsed = sessionChangeStepsListInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.listSessionChangeSteps(parsed.data)
          : invalid('Invalid change steps request.')
      }
      case 'workspace-changes.read-line-origins.request': {
        const parsed = sessionLineOriginsReadInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.readSessionLineOrigins(parsed.data, true)
          : invalid('Invalid session line origins request.')
      }
      case 'session-diff.read.request': {
        const parsed = sessionDiffReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid session diff read input.')
        return (
          this.utilityClient.readSessionDiff?.(parsed.data) ??
          unavailable('Session diff is unavailable.')
        )
      }
      case 'session-diff.file-read.request': {
        const parsed = sessionDiffFileReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid session diff file read input.')
        return (
          this.utilityClient.readSessionDiffFile?.(parsed.data, true) ??
          unavailable('Session diff is unavailable.')
        )
      }
      case 'working-tree-diff.read.request': {
        const parsed = workingTreeDiffReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid working tree diff read input.')
        return (
          this.utilityClient.readWorkingTreeDiff?.(parsed.data) ??
          unavailable('Working tree diff is unavailable.')
        )
      }
      case 'working-tree-diff.file-read.request': {
        const parsed = workingTreeDiffFileReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid working tree diff file read input.')
        return (
          this.utilityClient.readWorkingTreeDiffFile?.(parsed.data, true) ??
          unavailable('Working tree diff is unavailable.')
        )
      }
      case 'session-worktree.inspect-main.request': {
        const parsed = sessionWorktreeInspectMainInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid Main inspection input.')
        return (
          this.utilityClient.inspectMainForWorktreePromotion?.(parsed.data) ??
          unavailable('Worktree inspection is unavailable.')
        )
      }
      case 'session-worktree.inspect-exit.request': {
        const parsed = sessionWorktreeInspectExitInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree exit inspection input.')
        return (
          this.utilityClient.inspectWorktreeForExit?.(parsed.data) ??
          unavailable('Worktree inspection is unavailable.')
        )
      }
      case 'session-worktree.bind.request': {
        const parsed = sessionWorktreeBindInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree bind input.')
        return remoteWorktreeResult(
          (await this.utilityClient.bindSessionWorktree?.(parsed.data, true)) ??
            unavailable('Session worktrees are unavailable.'),
        )
      }
      case 'session-worktree.recreate.request': {
        const parsed = sessionWorktreeRecreateInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree recreate input.')
        return remoteWorktreeResult(
          (await this.utilityClient.recreateSessionWorktree?.(parsed.data, true)) ??
            unavailable('Session worktrees are unavailable.'),
        )
      }
      case 'worktree-delivery.inspect.request': {
        const parsed = worktreeDeliveryInspectInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree delivery inspect input.')
        return (
          this.utilityClient.inspectWorktreeDelivery?.(parsed.data) ??
          unavailable('Worktree delivery is unavailable.')
        )
      }
      case 'worktree-delivery.commit.request': {
        const parsed = worktreeCommitInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree commit input.')
        return (
          this.utilityClient.commitWorktree?.(parsed.data, true) ??
          unavailable('Worktree delivery is unavailable.')
        )
      }
      case 'worktree-delivery.squash-merge.request': {
        const parsed = worktreeSquashMergeInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree squash-merge input.')
        return (
          this.utilityClient.squashMergeWorktree?.(parsed.data, true) ??
          unavailable('Worktree delivery is unavailable.')
        )
      }
      case 'worktree-delivery.undo-merge.request': {
        const parsed = worktreeUndoMergeInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid worktree undo-merge input.')
        return (
          this.utilityClient.undoWorktreeMerge?.(parsed.data, true) ??
          unavailable('Worktree delivery is unavailable.')
        )
      }
      case 'workspace-search.query.request': {
        const parsed = workspaceSearchInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.searchWorkspace(parsed.data, true)
          : invalid('Invalid workspace search input.')
      }
      case 'workspace-search.files.request': {
        const parsed = workspaceFileSearchInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid workspace files search input.')
        return (
          this.utilityClient.searchWorkspaceFiles?.(parsed.data, true) ??
          unavailable('Workspace file search is unavailable.')
        )
      }
      case 'workspace-search.conversations.request': {
        const parsed = conversationMentionSearchInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation mention search input.')
        return (
          this.utilityClient.searchConversationMentions?.(parsed.data) ??
          unavailable('Conversation mention search is unavailable.')
        )
      }
      case 'workspace-search.conversation-preview.request': {
        const parsed = conversationMentionPreviewInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid conversation preview input.')
        return (
          this.utilityClient.readConversationMentionPreview?.(parsed.data) ??
          unavailable('Conversation preview is unavailable.')
        )
      }
      case 'provider-usage.get.request': {
        const parsed = providerUsageReadInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.getProviderUsage(parsed.data)
          : invalid('Invalid provider usage input.')
      }
      case 'provider-usage.refresh.request': {
        const parsed = providerUsageUtilityRefreshInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.refreshProviderUsage(parsed.data)
          : invalid('Invalid provider usage refresh input.')
      }
      case 'provider-usage.cancel.request': {
        const parsed = providerUsageUtilityCancelInputSchema.safeParse(inputRaw)
        return parsed.success
          ? this.utilityClient.cancelProviderUsage(parsed.data)
          : invalid('Invalid provider usage cancel input.')
      }
      case 'terminal.capabilities.request': {
        const access = this.observeTerminalAccess()
        return {
          ok: true,
          value: {
            version: 1 as const,
            access,
            canView: access !== 'off',
            canControl: access === 'interactive',
            canRunSavedScripts: access === 'interactive',
          },
        }
      }
      case 'terminal.list.request': {
        if (this.observeTerminalAccess() === 'off') {
          return forbidden('Remote terminal access is turned off on the host computer.')
        }
        const startOffEpoch = this.terminalOffEpoch
        const parsed = terminalListInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal list input.')
        const res = await this.utilityClient.listTerminals(parsed.data, quota.connOwnerKey)
        if (!res.ok) return res
        const root = await this.resolveProjectRoot(res.value.projectId)
        if (this.observeTerminalAccess() === 'off' || this.terminalOffEpoch !== startOffEpoch) {
          return forbidden('Remote terminal access is turned off on the host computer.')
        }
        return {
          ok: true,
          value: {
            ...res.value,
            terminals: res.value.terminals.map((term) =>
              projectTerminalSummaryForRemote(term, root),
            ),
          },
        }
      }
      case 'terminal.remote-view.request': {
        if (this.observeTerminalAccess() === 'off') {
          return forbidden('Remote terminal access is turned off on the host computer.')
        }
        const startOffEpoch = this.terminalOffEpoch
        const parsed = terminalRemoteViewInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid remote terminal view input.')
        if (!this.utilityClient.readRemoteTerminalView) {
          return unavailable('Remote terminal view is unavailable.')
        }
        if (this.activeTerminalReadsByOwner.has(quota.connOwnerKey)) {
          return {
            ok: false,
            error: {
              code: 'AGENT_CAPACITY',
              message: 'A remote terminal read is already in progress.',
            },
          }
        }
        if (!this.tryReserveTerminalWireRead()) {
          return {
            ok: false,
            error: {
              code: 'AGENT_CAPACITY',
              message: 'Remote terminal bandwidth budget reached; retry shortly.',
            },
          }
        }
        this.activeTerminalReadsByOwner.add(quota.connOwnerKey)
        let settledPayload: unknown
        try {
          const res = await this.utilityClient.readRemoteTerminalView(
            parsed.data,
            quota.connOwnerKey,
          )
          if (!res.ok) return res
          const root = await this.resolveProjectRoot(res.value.terminal.projectId)
          if (this.observeTerminalAccess() === 'off' || this.terminalOffEpoch !== startOffEpoch) {
            return forbidden('Remote terminal access is turned off on the host computer.')
          }
          const projected = {
            ...res.value,
            terminal: projectTerminalSummaryForRemote(res.value.terminal, root),
          }
          settledPayload = projected
          return { ok: true, value: projected }
        } finally {
          this.settleTerminalWireRead(settledPayload)
          this.activeTerminalReadsByOwner.delete(quota.connOwnerKey)
        }
      }
      case 'terminal.claim-control.request': {
        if (this.observeTerminalAccess() !== 'interactive') {
          return forbidden(
            'Interactive remote terminal access is not enabled on the host computer.',
          )
        }
        const startOffEpoch = this.terminalOffEpoch
        const parsed = terminalClaimControlInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal control claim input.')
        if (!this.utilityClient.claimTerminalControl) {
          return unavailable('Terminal control claim is unavailable.')
        }
        const res = await this.utilityClient.claimTerminalControl(parsed.data, quota.connOwnerKey)
        if (!res.ok) return res
        const root = await this.resolveProjectRoot(res.value.terminal.projectId)
        if (this.observeTerminalAccess() === 'off' || this.terminalOffEpoch !== startOffEpoch) {
          return uncertain(
            'Remote terminal access was turned off before the result could be returned.',
          )
        }
        return {
          ok: true,
          value: {
            ...res.value,
            terminal: projectTerminalSummaryForRemote(res.value.terminal, root),
          },
        }
      }
      case 'terminal.create.request': {
        if (this.observeTerminalAccess() !== 'interactive') {
          return forbidden(
            'Interactive remote terminal access is not enabled on the host computer.',
          )
        }
        const startOffEpoch = this.terminalOffEpoch
        const parsed = terminalCreateInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal create input.')
        const res = await this.utilityClient.createTerminal(parsed.data, quota.connOwnerKey)
        if (!res.ok) return res
        const root = await this.resolveProjectRoot(res.value.projectId)
        if (this.observeTerminalAccess() === 'off' || this.terminalOffEpoch !== startOffEpoch) {
          return uncertain(
            'Remote terminal access was turned off before the result could be returned.',
          )
        }
        return { ok: true, value: projectTerminalSummaryForRemote(res.value, root) }
      }
      case 'terminal.write.request': {
        if (this.observeTerminalAccess() !== 'interactive') {
          return forbidden(
            'Interactive remote terminal access is not enabled on the host computer.',
          )
        }
        const parsed = terminalWriteInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal write input.')
        const chunkBytes = Buffer.byteLength(parsed.data.data, 'utf8')
        if (
          chunkBytes > 0 &&
          quota.uploadedBytes + quota.pendingBytes + chunkBytes > REMOTE_HOST_MAX_UPLOAD_BYTES
        ) {
          return forbidden('Remote connection upload quota (64 MiB) exceeded.')
        }
        quota.pendingBytes += chunkBytes
        try {
          return await this.utilityClient.writeTerminal(parsed.data, quota.connOwnerKey)
        } finally {
          quota.pendingBytes -= chunkBytes
        }
      }
      case 'terminal.resize.request': {
        if (this.observeTerminalAccess() !== 'interactive') {
          return forbidden(
            'Interactive remote terminal access is not enabled on the host computer.',
          )
        }
        const parsed = terminalResizeInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal resize input.')
        return this.utilityClient.resizeTerminal(parsed.data, quota.connOwnerKey)
      }
      case 'terminal.close.request': {
        if (this.observeTerminalAccess() !== 'interactive') {
          return forbidden(
            'Interactive remote terminal access is not enabled on the host computer.',
          )
        }
        const parsed = terminalCloseInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal close input.')
        return this.utilityClient.closeTerminal(parsed.data)
      }
      case 'terminal.tail.request': {
        if (this.observeTerminalAccess() === 'off') {
          return forbidden('Remote terminal access is turned off on the host computer.')
        }
        const startOffEpoch = this.terminalOffEpoch
        const parsed = terminalTailReadInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid terminal tail input.')
        if (this.activeTerminalReadsByOwner.has(quota.connOwnerKey)) {
          return {
            ok: false,
            error: {
              code: 'AGENT_CAPACITY',
              message: 'A remote terminal read is already in progress.',
            },
          }
        }
        if (!this.tryReserveTerminalWireRead()) {
          return {
            ok: false,
            error: {
              code: 'AGENT_CAPACITY',
              message: 'Remote terminal bandwidth budget reached; retry shortly.',
            },
          }
        }
        this.activeTerminalReadsByOwner.add(quota.connOwnerKey)
        let settledPayload: unknown
        try {
          const res =
            (await this.utilityClient.readTerminalTail?.(parsed.data)) ??
            unavailable('Terminal tail is unavailable.')
          if (!res.ok) return res
          if (this.observeTerminalAccess() === 'off' || this.terminalOffEpoch !== startOffEpoch) {
            return forbidden('Remote terminal access is turned off on the host computer.')
          }
          settledPayload = res.value
          return res
        } finally {
          this.settleTerminalWireRead(settledPayload)
          this.activeTerminalReadsByOwner.delete(quota.connOwnerKey)
        }
      }
      case 'project-scripts.list.request': {
        const parsed = projectScriptsListInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project scripts list input.')
        return (
          this.utilityClient.listProjectScripts?.(parsed.data) ??
          unavailable('Project scripts are unavailable.')
        )
      }
      case 'project-scripts.run.request': {
        if (this.observeTerminalAccess() !== 'interactive') {
          return forbidden(
            'Interactive remote terminal access is not enabled on the host computer.',
          )
        }
        const startOffEpoch = this.terminalOffEpoch
        const parsed = projectScriptRunInputSchema.safeParse(inputRaw)
        if (!parsed.success) return invalid('Invalid project script run input.')
        if (!parsed.data.expectedUpdatedAt) {
          return invalid('Remote project script execution requires expectedUpdatedAt.')
        }
        if (!this.utilityClient.runProjectScript) {
          return unavailable('Project scripts are unavailable.')
        }
        const res = await this.utilityClient.runProjectScript(parsed.data, quota.connOwnerKey)
        if (!res.ok) return res
        const root = await this.resolveProjectRoot(res.value.terminal.projectId)
        if (this.observeTerminalAccess() === 'off' || this.terminalOffEpoch !== startOffEpoch) {
          return uncertain(
            'Remote terminal access was turned off before the result could be returned.',
          )
        }
        return {
          ok: true,
          value: {
            ...res.value,
            terminal: projectTerminalSummaryForRemote(res.value.terminal, root),
          },
        }
      }
      default:
        return forbidden(`Remote RPC method "${method}" is not permitted.`)
    }
  }

  private cancelActiveBackgroundProjectFile(): Promise<unknown> | undefined {
    const bg = this.activeBackgroundProjectFile
    if (!bg) return undefined
    this.activeBackgroundProjectFile = undefined
    if (
      bg.previewKey &&
      this.activePreviewReads.get(bg.previewKey)?.hostRequestId === bg.hostRequestId
    ) {
      this.activePreviewReads.delete(bg.previewKey)
    }
    return this.utilityClient.cancelProjectPreviewRead?.(bg.hostRequestId)
  }

  private cancelQueuedProjectFileReads(
    predicate: (entry: {
      readonly connOwnerKey: string
      readonly previewKey?: string | undefined
    }) => boolean,
    message: string,
  ): boolean {
    let removed = false
    for (let i = this.pendingProjectFileQueue.length - 1; i >= 0; i -= 1) {
      const entry = this.pendingProjectFileQueue[i]!
      if (predicate(entry)) {
        this.pendingProjectFileQueue.splice(i, 1)
        entry.resolve(unavailable(message))
        removed = true
      }
    }
    return removed
  }

  private pumpProjectFileQueue(): void {
    if (this.activeProjectFileRead || this.pendingProjectFileQueue.length === 0) return
    const next = this.pendingProjectFileQueue.shift()!
    this.activeProjectFileRead = {
      connOwnerKey: next.connOwnerKey,
      ...(next.previewKey ? { previewKey: next.previewKey } : {}),
    }
    void next
      .run()
      .then(
        (res) => next.resolve(res),
        () => next.resolve(unavailable('Remote file preview failed.')),
      )
      .finally(() => {
        this.activeProjectFileRead = undefined
        this.pumpProjectFileQueue()
      })
  }

  private enqueueProjectFileRead(
    connOwnerKey: string,
    previewKey: string | undefined,
    run: () => Promise<RpcResult<unknown>>,
  ): Promise<RpcResult<unknown>> {
    if (this.disposed) {
      return Promise.resolve(unavailable('Remote host is shutting down.'))
    }
    const occupancy = (this.activeProjectFileRead ? 1 : 0) + this.pendingProjectFileQueue.length
    if (occupancy >= MAX_REMOTE_PROJECT_FILE_QUEUE) {
      return Promise.resolve(unavailable('Too many concurrent remote file previews. Try again.'))
    }
    return new Promise<RpcResult<unknown>>((resolve) => {
      this.pendingProjectFileQueue.push({
        connOwnerKey,
        ...(previewKey ? { previewKey } : {}),
        run,
        resolve,
      })
      this.pumpProjectFileQueue()
    })
  }
}
