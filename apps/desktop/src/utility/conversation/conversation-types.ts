import type { AgentAdapter, AgentPromptEnvelope } from '@pact/agent-runtime'
import type {
  AgentRun,
  AgentSpeed,
  AnchoredComment,
  CollaborationTask,
  ConversationMessageRoute,
  ConversationPatch,
  ConversationSendInput,
  ConversationStreamTrace,
  FrozenSkillInvocation,
  NativeInteractionDetails,
  NativePermissionDecision,
  NativePermissionRequest,
  NativeQuitPreparation,
  NativeUserInputResult,
  OriginCrossSession,
  OriginSideChat,
  RoleCapability,
  RolePersistence,
  RpcResult,
  RuntimeAgentId,
  SessionForkResult,
  SessionPermissionMode,
  SessionSettings,
  SkillBinding,
  SkillDocument,
  TerminalAttachmentSnapshot,
  TerminalQuitSummaryRow,
  TerminalSummary,
  TerminalTailReadResult,
} from '@pact/contracts'
import type { SessionRepository } from '@pact/persistence'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultLeadPermissionMode,
  LEAD_ROLE_ID,
  resolveActiveRoles,
  resolveAdvisorRole,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { AgentStreamBuffer } from './agent-stream-buffer'
import type { AgyAcpConnectionPool } from './agy-acp-connection'
import type { FrozenSourceReader } from './frozen-source-reader'
import type { NativeMemoryReservation } from './native-working-memory'
import type { RunOutputArchiver } from './run-output-archiver'

export const DELIVERY_RECONCILIATION_TIMEOUT_MS = 10_000
export const MAX_AGENT_OPERATIONS = 5
export const BACKGROUND_INPUT_REASON = 'Check the background work before sending another message.'
export const MAX_ADAPTER_SLOTS = 5
export const PREPARATION_TIMEOUT_MS = 10_000
export const AGY_PREPARATION_TIMEOUT_MS = 38_000
export const AGY_SKILL_DISCOVERY_OPERATION_MS = 36_000
export const AGY_SKILL_DOCUMENT_OPERATION_MS = 38_000
export const BACKGROUND_STOP_TIMEOUT_MS = 5_000
export const CAPACITY_NOTICE =
  'At most 5 Sessions can run Agents at once. Try again when one finishes.'

export interface ActiveExecution {
  adapter?: AgentAdapter | undefined
  run: AgentRun
  protectedAgentId?: RuntimeAgentId | undefined
  deliveryPossible: boolean
  enteredNativeAdapter?: boolean | undefined
  cancelledByUser?: boolean | undefined
  abortController: AbortController
  continuationAbortController?: AbortController | undefined
  streamBuffer?: AgentStreamBuffer | undefined
  lastArchiver?: RunOutputArchiver | undefined
  completion?: Promise<void> | undefined
  currentRunSettled?: { runId: string; promise: Promise<void> } | undefined
  promptEnvelope?: AgentPromptEnvelope | undefined
  steering?:
    | {
        operationId: string
        inputId: string
        invocation?: FrozenSkillInvocation | undefined
        task: Promise<RpcResult<ConversationPatch>>
      }
    | undefined
}

export interface PreparedSession {
  session: NonNullable<ReturnType<SessionRepository['find']>>
  projectDirectory: string
  executablePaths: Record<RuntimeAgentId, string>
}

export interface ActiveTitleEnrichment {
  runId: string
  agentId: RuntimeAgentId
  abortController: AbortController
  promise: Promise<void>
}

export interface ActiveNativeRebuild {
  adapter?: AgentAdapter | undefined
  agentId: RuntimeAgentId
  roleId?: string | undefined
  rebuildId: string
  abortController: AbortController
  completion?: Promise<void> | undefined
  executorId?: string | undefined
}

export interface CachedAdapter {
  sessionId: string
  agentId: RuntimeAgentId
  executablePath: string
  cwd: string
  adapter: AgentAdapter
  appDataDir?: string | undefined
  poolKey?: string | undefined
  connectionPool?: AgyAcpConnectionPool | undefined
  disposeExtra?: (() => Promise<void>) | undefined
  retireFullAccess?: ((options?: { cwd?: string; sessionId?: string }) => Promise<void>) | undefined
  nativeTitleObserved?: {
    nativeSessionId: string
    bindingGeneration: number
    executorId: string | undefined
  }
}

export interface ActiveNativeTitleSync {
  adapter: AgentAdapter
  executorId: string | undefined
  abortController: AbortController
  desiredKey: string
  dirty: boolean
  cancelled: boolean
  promise: Promise<void>
}

export interface PreparingSend {
  input: ConversationSendInput
  options: SendOptions
  protectedAgentId?: RuntimeAgentId | undefined
  controller: AbortController
  task: Promise<RpcResult<ConversationPatch>>
}

export interface SendOptions {
  collaborationActionReceiptId?: string | undefined
  preparationDeadlineAt?: number | undefined
  imageOwnerKey?: string
  preserveDraftComments?: boolean
  sourceMessageId?: string
  expectedSettingsRevision?: number | undefined
  collaboration?: CollaborationTask | undefined
  expectedCollaborationRevision?: number | undefined
  receivedInputId?: string | undefined
  expectedReceivedQueueRevision?: number | undefined
  expectedReceivedBodyInputId?: string | undefined
  receivedComments?: AnchoredComment[] | undefined
  queuedRoute?: ConversationMessageRoute | undefined
  queuedRoleId?: string | undefined
  queuedRoleCapability?: RoleCapability | undefined
  queuedParallelTargets?:
    | ReadonlyArray<{
        readonly roleId: string
        readonly roleSlug: string
        readonly agentId: RuntimeAgentId
      }>
    | undefined
  queuedPlanReviewerRoleId?: string | undefined
  retryOriginalRoleId?: string | undefined
  retryOriginalTurnWriteAccess?: 'read_only' | 'write' | undefined
  originSideChat?: OriginSideChat | undefined
  originCrossSession?: OriginCrossSession | undefined
  syncMainOperationId?: string | undefined
  resolvedTerminalAttachments?: TerminalAttachmentSnapshot[] | undefined
}

export interface PreparingContinuation {
  sessionId: string
  userMessageId: string
  protectedAgentId: RuntimeAgentId
  controller: AbortController
  completion?: Promise<void> | undefined
}

export interface OwnedStreamTrace {
  data: ConversationStreamTrace
  startedAt: number
  expiresAt: number
  reservation: NativeMemoryReservation
}

export interface NativeObservation {
  shutdown?:
    | {
        deadlineAt: number
        nativeSessionId: string
        nativeTurnId: string
        executorId: string
        bindingGeneration: number
        ended: boolean
        drained: boolean
        failed: boolean
        complete: () => void
      }
    | undefined
  sourceReader?: FrozenSourceReader | undefined
  streamTrace?: OwnedStreamTrace | undefined
  generation: string
  sessionId: string
  adapter: AgentAdapter
  archiver: RunOutputArchiver
  foregroundExited: boolean
  observationController: AbortController
  released: Promise<void>
  markReleased: () => void
  backgroundReportTasks?: Set<Promise<void>> | undefined
  backgroundReportRecordingError?: unknown
  release?: (() => void) | undefined
  backgroundStop?:
    | {
        controller: AbortController
        deadline: ReturnType<typeof setTimeout>
      }
    | undefined
  backgroundStopUnconfirmed?: boolean
}

export interface NativeInteractionOwner {
  id: string
  sessionId: string
  agentId: RuntimeAgentId
  roleId?: string | undefined
  rolePersistence?: RolePersistence | undefined
  bindingGeneration?: number
  executorId?: string | undefined
  valid: () => boolean
}

export interface PendingPermissionEntry {
  operationId: string
  sessionId: string
  agentId: RuntimeAgentId
  roleId?: string | undefined
  rolePersistence?: RolePersistence | undefined
  bindingGeneration: number
  executorId?: string
  visible: boolean
  valid: () => boolean
  request: NativePermissionRequest
  details?: NativeInteractionDetails
  settle: (reply: NativePermissionDecision | NativeUserInputResult) => ConversationPatch
  withdraw: (source: 'expired' | 'aborted') => void
}

export interface ActiveNativeCheck {
  controller: AbortController
  task: Promise<RpcResult<ConversationPatch>>
  physicalCompletion: Promise<void>
  physicalOperations: Set<Promise<void>>
  logicalTimeout: () => void
  phase: 'checking' | 'cleanup_unconfirmed'
  adapter?: AgentAdapter | undefined
  receiptSessionId?: string | undefined
  targetRunId?: string | undefined
}

export interface ActiveNativeFork {
  sourceSessionId: string
  sessionId?: string
  operationId?: string
  controller: AbortController
  completion?: Promise<void>
  activeAdapters?: Set<AgentAdapter>
}

export interface NativeQuitPreparationState {
  operationId: string
  result: RpcResult<NativeQuitPreparation>
  sealed: boolean
  expired: boolean
  timer?: ReturnType<typeof setTimeout> | undefined
}

export interface SkillCatalogEntry {
  generation: string
  expiresAt: number
  key: string
  checkedAt: string
  entries: SkillBinding[]
  failure?: boolean
}

export interface SkillDiscoveryEntry {
  sessionId: string
  agentId: RuntimeAgentId
  controller: AbortController
  readers: Set<{ reserved: boolean; documentRead: boolean; cancel: () => void }>
  invalidated?: boolean
  refresh: boolean
  usedCache?: boolean
  task: Promise<SkillBinding[]>
}

export interface SkillDocumentOwner {
  requestId: string
  controller: AbortController
  task: Promise<RpcResult<SkillDocument>>
}

export interface ForkPreparationEntry {
  messageId: string
  task: Promise<RpcResult<SessionForkResult>>
}

export interface TerminalOwnershipRecord {
  terminalId: string
  projectId: string
  title: string
  defaultTitleIndex?: number | undefined
  cwd: string
  worktreeBranch?: string | null | undefined
}

export interface ConversationTerminalCoordinator {
  listBlockingProjectSummaries(projectId: string): TerminalQuitSummaryRow[]
  acquireProjectArchiveLock(projectId: string): () => void
  releaseIdleProjectTerminals(projectId: string): Promise<void>
  listBlockingWorktreeSummaries?(worktreeId: string): TerminalQuitSummaryRow[]
  acquireWorktreeArchiveLock?(worktreeId: string): () => void
  closeWorktreeTerminals?(worktreeId: string): Promise<{ closedAll: boolean }>
  findTerminalSummary?(terminalId: string): TerminalSummary | undefined
  findTerminalOwnership?(terminalId: string): TerminalOwnershipRecord | undefined
  listProjectTerminalSummaries?(projectId: string): TerminalSummary[]
  readPlainTailForContext?(
    terminalId: string,
    maxBytes: number,
  ): Promise<RpcResult<TerminalTailReadResult>>
}

export function stripTerminalAnsiAndControl(raw: string): string {
  const normalized = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  let cleaned = ''
  let i = 0
  while (i < normalized.length) {
    const code = normalized.charCodeAt(i)
    if (code === 0x1b) {
      const next = normalized.charCodeAt(i + 1)
      if (next === 0x5b) {
        // CSI: ESC [ ... [@-~]
        i += 2
        while (i < normalized.length) {
          const c = normalized.charCodeAt(i)
          i += 1
          if (c >= 0x40 && c <= 0x7e) break
        }
        continue
      }
      if (next === 0x5d || next === 0x50 || next === 0x5e || next === 0x5f) {
        // OSC / DCS / PM / APC: terminated by BEL or ST (ESC \)
        i += 2
        while (i < normalized.length) {
          const c = normalized.charCodeAt(i)
          if (c === 0x07) {
            i += 1
            break
          }
          if (c === 0x1b && normalized.charCodeAt(i + 1) === 0x5c) {
            i += 2
            break
          }
          i += 1
        }
        continue
      }
      i += Math.min(2, normalized.length - i)
      continue
    }
    if (code === 0x09 || code === 0x0a) {
      cleaned += normalized[i]!
      i += 1
      continue
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      i += 1
      continue
    }
    cleaned += normalized[i]!
    i += 1
  }
  return cleaned
}

export function sliceTerminalTailUtf8(
  text: string,
  maxBytes: number,
): { text: string; clamped: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, clamped: false }
  if (maxBytes <= 0) return { text: '', clamped: text.length > 0 }
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) hi = mid
    else lo = mid + 1
  }
  let start = lo
  if (
    start > 0 &&
    start < text.length &&
    text.charCodeAt(start) >= 0xdc00 &&
    text.charCodeAt(start) <= 0xdfff
  ) {
    start += 1
  }
  return { text: text.slice(start), clamped: true }
}

export interface ResolvedSessionRoleConfig {
  readonly roleId: string
  readonly roleSlug: string
  readonly roleDisplayName: string
  readonly roleCapability: RoleCapability
  readonly model: string | null
  readonly effort: string | null
  readonly speed: AgentSpeed
  readonly permissionMode: SessionPermissionMode
  readonly instructions: string
}

export function resolveSessionLeadAndAdvisor(
  settings: SessionSettings,
): [RuntimeAgentId, RuntimeAgentId] {
  const advisor = resolveAdvisorRole(settings.roles)
  return [settings.lead.agentId, advisor?.agentId ?? settings.lead.agentId]
}

export function resolveSessionRoleConfig(
  settings: SessionSettings,
  agentId: RuntimeAgentId,
  roleId?: string,
  options?: { readonly allowLegacyFallback?: boolean | undefined },
): ResolvedSessionRoleConfig {
  if (
    (roleId === LEAD_ROLE_ID && settings.lead.agentId === agentId) ||
    (!roleId && settings.lead.agentId === agentId)
  ) {
    const leadCapability = settings.lead.capability ?? 'write'
    return {
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: leadCapability,
      model: settings.lead.model,
      effort: settings.lead.effort,
      speed: settings.lead.speed ?? 'native',
      permissionMode:
        leadCapability === 'read_only'
          ? 'ask'
          : (settings.lead.permissionMode ?? defaultLeadPermissionMode(settings.lead.agentId)),
      instructions: '',
    }
  }
  const activeRoles = resolveActiveRoles(settings.roles)
  const matchedRole = roleId
    ? (activeRoles.find((role) => role.id === roleId && role.agentId === agentId) ??
      (options?.allowLegacyFallback
        ? settings.roles.find((role) => role.id === roleId && role.agentId === agentId)
        : undefined))
    : (activeRoles.find(
        (role) => role.id === BUILTIN_ADVISOR_ROLE_ID && role.agentId === agentId,
      ) ??
      activeRoles.find((role) => role.agentId === agentId) ??
      (options?.allowLegacyFallback
        ? settings.roles.find((role) => role.agentId === agentId)
        : undefined))
  if (matchedRole) {
    return {
      roleId: matchedRole.id,
      roleSlug: matchedRole.slug,
      roleDisplayName: matchedRole.displayName,
      roleCapability: matchedRole.capability,
      model: matchedRole.model,
      effort: matchedRole.effort,
      speed: matchedRole.speed ?? 'native',
      permissionMode:
        matchedRole.capability === 'write'
          ? (settings.lead.permissionMode ?? defaultLeadPermissionMode(matchedRole.agentId))
          : 'ask',
      instructions: matchedRole.instructions,
    }
  }
  if (options?.allowLegacyFallback) {
    const fallbackRoleId = roleId ?? `legacy:${agentId}`
    return {
      roleId: fallbackRoleId,
      roleSlug: fallbackRoleId,
      roleDisplayName: agentId,
      roleCapability: 'read_only',
      model: null,
      effort: null,
      speed: 'native',
      permissionMode: 'ask',
      instructions: '',
    }
  }
  throw new RunOperationConflictError(
    roleId
      ? 'The target role is no longer configured in this Session.'
      : `Agent ${agentId} is no longer configured for any active role in this Session.`,
  )
}
