import { isDeepStrictEqual } from 'node:util'

import type {
  AgentAdapter,
  AgentPromptEnvelope,
  ExpectedBackgroundHandoff,
} from '@pact/agent-runtime'
import type {
  AgentRun,
  AgentSpeed,
  AnchoredComment,
  CollaborationTask,
  ConversationAttachmentSnapshot,
  ConversationMessageRoute,
  ConversationPatch,
  ConversationSendInput,
  ConversationStreamTrace,
  PersistedSkillInvocation,
  FrozenUniversalSkillInvocation,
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
  SessionRole,
  SessionSettings,
  SkillBinding,
  SkillDocument,
  TerminalAttachmentSnapshot,
  TerminalQuitSummaryRow,
  TerminalSummary,
  TerminalTailReadResult,
} from '@pact/contracts'
import type { ConversationRepository, SessionRepository } from '@pact/persistence'

import {
  collaborationReceivedMetadataSchema,
  BUILTIN_ADVISOR_ROLE_ID,
  defaultLeadPermissionMode,
  LEAD_ROLE_ID,
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  parseComposerCommandPrefix,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveRoleBySlug,
  resolveRoleExecutionPolicy,
  ROLE_SLUG_PATTERN,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { AgentStreamBuffer } from './agent-stream-buffer'
import type { AgyAcpConnectionPool } from './agy-acp-connection'
import type { SessionOperationOptions } from './conversation-admission-gate'
import type { FrozenSourceReader } from './frozen-source-reader'
import type { NativeMemoryReservation } from './native-working-memory'
import type { RunOutputArchiver } from './run-output-archiver'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { classifyAgentError } from './agent-execution-error'

export const DELIVERY_RECONCILIATION_TIMEOUT_MS = 10_000
export { MAX_AGENT_OPERATIONS, MAX_BACKGROUND_READ_ONLY_OPERATIONS }
export const BACKGROUND_INPUT_REASON = 'Check the background work before sending another message.'
export const MAX_ADAPTER_SLOTS = MAX_AGENT_OPERATIONS

export type AdmissionClass = 'foreground' | 'background'

export interface AdapterSlotReservation {
  readonly token: symbol
  readonly adapterKey: string
  readonly admissionClass: AdmissionClass
  readonly release: (mode?: 'rollback') => void
}

export const MAX_IDLE_CACHED_ADAPTERS = 4
export interface AdapterSlotIdentity {
  sessionId: string
  agentId: RuntimeAgentId
  roleId: string
  lifetime: 'persistent' | 'ephemeral'
  runId?: string
}

export type AdapterSlotRunRef = Pick<
  AgentRun,
  | 'id'
  | 'sessionId'
  | 'agentId'
  | 'fanoutBatchId'
  | 'delegationId'
  | 'roleId'
  | 'roleCapability'
  | 'turnWriteAccess'
  | 'rolePersistence'
>

export function resolveAdapterSlotIdentity(run: AdapterSlotRunRef): AdapterSlotIdentity {
  const ephemeral = run.rolePersistence === 'ephemeral_cold' || Boolean(run.fanoutBatchId)
  return {
    sessionId: run.sessionId,
    agentId: run.agentId,
    roleId: run.roleId ?? LEAD_ROLE_ID,
    lifetime: ephemeral ? 'ephemeral' : 'persistent',
    ...(ephemeral ? { runId: run.id } : {}),
  }
}

export function persistentRoleSuffix(roleId?: string | null): string | undefined {
  return roleId && roleId !== LEAD_ROLE_ID ? `role:${roleId}` : undefined
}

export function adapterKeyForSlot(
  sessionId: string,
  agentId: RuntimeAgentId,
  suffix?: string,
): string {
  return suffix ? `${sessionId}:${agentId}:${suffix}` : `${sessionId}:${agentId}`
}

export function runAdapterSlotSuffix(run: AdapterSlotRunRef): string | undefined {
  const identity = resolveAdapterSlotIdentity(run)
  if (identity.lifetime === 'persistent') return persistentRoleSuffix(identity.roleId)
  return `run:${identity.runId}`
}

export function adapterKeyForRun(run: AdapterSlotRunRef): string {
  return adapterKeyForSlot(run.sessionId, run.agentId, runAdapterSlotSuffix(run))
}

export function resolveIsolatedPreSendSlotPrefix(params: {
  readonly isPreDirectFanout: boolean
  readonly agentId: RuntimeAgentId
  readonly roleId: string
  readonly roleCapability: RoleCapability
  readonly turnWriteAccess: 'read_only' | 'write'
  readonly rolePersistence: RolePersistence
}): 'fanout-init' | 'readonly-init' | undefined {
  if (params.isPreDirectFanout) return 'fanout-init'
  return params.rolePersistence === 'ephemeral_cold' ? 'readonly-init' : undefined
}

export function canRebindIsolatedAdapterSlot(
  liveReservationEntry:
    | { readonly key: string; readonly allowFanoutRebind?: boolean | undefined }
    | undefined,
  sessionId: string,
  agentId: RuntimeAgentId,
  key: string,
): boolean {
  if (!liveReservationEntry?.allowFanoutRebind) return false
  const prefix = adapterKeyForSlot(sessionId, agentId)
  return (
    (liveReservationEntry.key.startsWith(`${prefix}:fanout-`) ||
      liveReservationEntry.key.startsWith(`${prefix}:readonly-`)) &&
    key.startsWith(`${prefix}:run:`)
  )
}

export function runAdapterKey(
  sessionId: string,
  agentId: RuntimeAgentId,
  fanoutBatchId: string | null | undefined,
  runId: string,
  delegationScope?: Pick<
    AgentRun,
    'delegationId' | 'roleId' | 'roleCapability' | 'turnWriteAccess' | 'rolePersistence'
  >,
): string {
  return adapterKeyForRun({
    sessionId,
    id: runId,
    agentId,
    ...(fanoutBatchId ? { fanoutBatchId } : {}),
    delegationId: delegationScope?.delegationId,
    roleId: delegationScope?.roleId ?? LEAD_ROLE_ID,
    roleCapability: delegationScope?.roleCapability,
    turnWriteAccess: delegationScope?.turnWriteAccess ?? 'write',
    rolePersistence: delegationScope?.rolePersistence ?? 'persistent',
  })
}

export function countOtherAdapterReservations(
  reservations: ReadonlyMap<symbol, { readonly key: string }>,
  adapters: ReadonlyMap<string, CachedAdapter>,
  targetKey: string,
  allocToken: symbol | undefined,
  reservationToken: symbol | undefined,
): number {
  const otherReservedKeys = new Set<string>()
  for (const [token, reserved] of reservations.entries()) {
    if (
      token === allocToken ||
      token === reservationToken ||
      reserved.key === targetKey ||
      adapters.has(reserved.key)
    )
      continue
    otherReservedKeys.add(reserved.key)
  }
  return otherReservedKeys.size
}

export function computeAdapterEvictionPriority(
  candidateSessionId: string,
  acquiringSessionId: string | undefined,
  acquiringParentId: string | null | undefined,
  interestedSessionIds: ReadonlySet<string>,
  findParentSessionId: (sessionId: string) => string | null | undefined,
): number {
  const isSideChat = Boolean(findParentSessionId(candidateSessionId))
  const isProtected =
    interestedSessionIds.has(candidateSessionId) ||
    candidateSessionId === acquiringSessionId ||
    (!isSideChat && candidateSessionId === acquiringParentId)
  return (isProtected ? 2 : 0) + (isSideChat ? 0 : 1)
}

export function selectIdleAdapterForEviction(
  adapters: ReadonlyMap<string, CachedAdapter>,
  failedEvictionKeys: ReadonlySet<string>,
  isIdleEligible: (candidate: CachedAdapter, key: string) => boolean,
  evictionPriority: (candidateSessionId: string, key: string) => number,
): [string, CachedAdapter] | undefined {
  let idle: [string, CachedAdapter] | undefined
  let idleScore = Number.POSITIVE_INFINITY
  for (const entry of adapters) {
    const [entryKey, candidate] = entry
    if (failedEvictionKeys.has(entryKey) || !isIdleEligible(candidate, entryKey)) continue
    const score = evictionPriority(candidate.sessionId, entryKey)
    if (score < idleScore) {
      idle = entry
      idleScore = score
      if (score === 0) break
    }
  }
  return idle
}

export async function evictSubtreeIdleAdapters(input: {
  readonly adapters: ReadonlyMap<string, CachedAdapter>
  readonly isInsideSubtree: (cwd: string) => boolean
  readonly isIdleEligible: (candidate: CachedAdapter, key: string) => boolean
  readonly disposeIdle: (key: string, candidate: CachedAdapter) => Promise<void>
}): Promise<{
  readonly evictedAdapters: number
  readonly hasBusyOrFailed: boolean
}> {
  const idleEntries: Array<[string, CachedAdapter]> = []
  let hasBusyOrFailed = false
  for (const entry of input.adapters.entries()) {
    const [key, candidate] = entry
    if (!input.isInsideSubtree(candidate.cwd)) continue
    if (input.isIdleEligible(candidate, key)) idleEntries.push(entry)
    else hasBusyOrFailed = true
  }
  let evictedAdapters = 0
  for (const [key, candidate] of idleEntries) {
    if (input.adapters.get(key) !== candidate) continue
    if (!input.isIdleEligible(candidate, key)) {
      hasBusyOrFailed = true
      continue
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Dispose each idle adapter cleanly under the adapter slot gate.
      await input.disposeIdle(key, candidate)
      evictedAdapters += 1
    } catch {
      hasBusyOrFailed = true
    }
  }
  return { evictedAdapters, hasBusyOrFailed }
}
export const PREPARATION_TIMEOUT_MS = 20_000
export const AGY_PREPARATION_TIMEOUT_MS = 38_000
export const AGY_SKILL_DISCOVERY_OPERATION_MS = 36_000
export const AGY_SKILL_DOCUMENT_OPERATION_MS = 38_000
export const BACKGROUND_STOP_TIMEOUT_MS = 5_000

export interface ActiveExecution {
  readonly synthesisFanoutBatchId?: string | undefined
  readonly strictFrozenResume?: boolean | undefined
  readonly intentChanged?: boolean | undefined
  readonly freezeReason?: string | undefined
  readonly workflowOrSideChatFrozenResume?: boolean | undefined
  readonly isSideChat?: boolean | undefined
  allowCrossSessionRead?: boolean | undefined
  background?: boolean | undefined
  adapter?: AgentAdapter | undefined
  run: AgentRun
  protectedAgentId?: RuntimeAgentId | undefined
  deliveryPossible: boolean
  enteredNativeAdapter?: boolean | undefined
  stopRequested?: boolean | undefined
  autoPausedByBreaker?: boolean | undefined
  abortController: AbortController
  continuationAbortController?: AbortController | undefined
  streamBuffer?: AgentStreamBuffer | undefined
  lastArchiver?: RunOutputArchiver | undefined
  completion?: Promise<void> | undefined
  currentRunSettled?: { runId: string; promise: Promise<void> } | undefined
  promptEnvelope?: AgentPromptEnvelope | undefined
  deferredWorkspaceFinalizeError?: unknown
  steering?:
    | {
        operationId: string
        inputId: string
        invocation?: PersistedSkillInvocation | undefined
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

export function markIsolatedAdapterPendingEviction(input: {
  readonly adapters: Map<string, CachedAdapter>
  readonly run: AdapterSlotRunRef
  readonly nativeSessionId?: string | undefined
  readonly isIdleEligible: (candidate: CachedAdapter, key: string) => boolean
}): boolean {
  const { adapters, run, nativeSessionId, isIdleEligible } = input
  if (resolveAdapterSlotIdentity(run).lifetime !== 'ephemeral') return false
  const targetKey = adapterKeyForRun(run)
  const candidate = adapters.get(targetKey)
  if (!candidate || candidate.disposalState || !isIdleEligible(candidate, targetKey)) return false
  const admissionClass: AdmissionClass = run.delegationId ? 'background' : 'foreground'
  candidate.disposalState = {
    status: 'evicting',
    admissionClass,
    ...(nativeSessionId ? { nativeSessionId } : {}),
  }
  return true
}

export function hasPendingIsolatedAdapterForNativeSession(
  adapters: ReadonlyMap<string, CachedAdapter>,
  sessionId: string,
  agentId: RuntimeAgentId,
  nativeSessionId: string | undefined,
): boolean {
  if (!nativeSessionId) return false
  for (const candidate of adapters.values()) {
    if (
      candidate.sessionId === sessionId &&
      candidate.agentId === agentId &&
      candidate.disposalState?.nativeSessionId === nativeSessionId
    ) {
      return true
    }
  }
  return false
}

export function resolveDirectFanoutRolesOrThrow(params: {
  readonly isCrossSession: boolean
  readonly hasCollaboration: boolean
  readonly isSideChat: boolean
  readonly settings: SessionSettings
  readonly commandPrefix: import('@pact/contracts').ComposerCommandPrefix
  readonly queuedParallelTargets?:
    | ReadonlyArray<{
        readonly roleId: string
        readonly roleSlug: string
        readonly agentId: RuntimeAgentId
      }>
    | undefined
}): SessionRole[] {
  if (params.isCrossSession || params.hasCollaboration || params.isSideChat) return []
  if (params.queuedParallelTargets && params.queuedParallelTargets.length >= 2) {
    const liveActiveRoles = resolveActiveRoles(params.settings.roles)
    const resolved: SessionRole[] = []
    for (const frozen of params.queuedParallelTargets) {
      const liveRole = liveActiveRoles.find((r) => r.id === frozen.roleId)
      if (!liveRole || liveRole.capability !== 'read_only' || liveRole.agentId !== frozen.agentId) {
        throw new RunOperationConflictError(
          `Target role @${frozen.roleSlug} changed or was retired while queued. Resume or edit it to retry.`,
        )
      }
      resolved.push(liveRole)
    }
    return resolved
  }
  if (params.commandPrefix.roleSlugs && params.commandPrefix.roleSlugs.length >= 2) {
    return resolveParallelReadOnlyRolesOrThrow(params.settings, params.commandPrefix)
  }
  return []
}

export function validateDirectReadOnlySendContextOrThrow(params: {
  readonly independentReview?: true | undefined
  readonly resumeFromRunId?: string | undefined
  readonly isSideChat: boolean
  readonly isCrossSession?: boolean | undefined
  readonly hasCollaboration: boolean
  readonly hasPactCommand: boolean
  readonly isAskOnly: boolean
  readonly isReplyToDecision: boolean
  readonly isParallelFanout: boolean
  readonly targetRoleId: string
  readonly targetRoleCapability: RoleCapability
}) {
  const isDirectReadOnlyRole =
    !params.isSideChat &&
    !params.isCrossSession &&
    !params.hasCollaboration &&
    !params.hasPactCommand &&
    !params.isAskOnly &&
    !params.isReplyToDecision &&
    params.targetRoleId !== LEAD_ROLE_ID &&
    params.targetRoleCapability === 'read_only'
  if (params.independentReview && !isDirectReadOnlyRole) {
    throw new RunOperationConflictError(
      'Independent review is only available for direct messages to read-only roles. Your draft was preserved.',
    )
  }
  if (params.resumeFromRunId) {
    if (!isDirectReadOnlyRole || params.isParallelFanout) {
      throw new RunOperationConflictError(
        'Resuming a read-only review thread is only available for direct single-role follow-ups. Your draft was preserved.',
      )
    }
  }
  const policy = resolveRoleExecutionPolicy({
    roleId: params.targetRoleId,
    capability: params.targetRoleCapability,
    turnWriteAccess: params.targetRoleCapability,
    invocation:
      params.targetRoleId === LEAD_ROLE_ID
        ? { kind: 'lead' }
        : {
            kind: 'direct',
            independentReview: params.independentReview,
            resumeFromRunId: params.resumeFromRunId,
          },
    isSideChat: params.isSideChat,
  })
  if (!policy.ok) throw new RunOperationConflictError(policy.message)
  return policy
}

/**
 * Resolves a `resendFreshFromRunId` send request against the authoritative persisted message,
 * skill selections, images, and frozen terminal snapshots of the failed direct resumed run,
 * preserving exact input fidelity (including >128 KiB bodies and native skills) without
 * mutating the failed message or active Composer drafts.
 */
export function resolveResendFreshDirectInputOrThrow(
  conversations: ConversationRepository,
  rawInput: ConversationSendInput,
): {
  readonly input: ConversationSendInput
  readonly resendFreshFromRunId: string
  readonly resendSourceMessageId: string
  readonly frozenUniversal: FrozenUniversalSkillInvocation | null
  readonly terminalAttachments: TerminalAttachmentSnapshot[]
  readonly conversationAttachments: ConversationAttachmentSnapshot[]
} {
  if (!rawInput.resendFreshFromRunId) {
    throw new RunOperationConflictError('Missing failed run to resend.')
  }
  const source = conversations.readFailedDirectResumeSource(
    rawInput.sessionId,
    rawInput.resendFreshFromRunId,
  )
  if (!source) {
    throw new RunOperationConflictError(
      'This failed review cannot be resent in a fresh thread because its original input or active read-only role is no longer available.',
    )
  }
  let content = source.content
  let skills = source.skills.map((entry) => ({ ...entry }))
  const initialPrefix = parseComposerCommandPrefix(content, skills)
  const targetSlug = source.role.slug.toLowerCase()
  const alreadyRoutesToTarget =
    !initialPrefix.error &&
    !initialPrefix.pact &&
    !initialPrefix.btw &&
    initialPrefix.roleSlug === targetSlug &&
    (initialPrefix.roleSlugs?.length ?? 1) === 1
  if (!alreadyRoutesToTarget) {
    // Locate the first leading @role token span (skipping any leading skill selections) so we
    // rewrite ONLY the role slug when a role was renamed, preserving skills and whitespace.
    const atomByStart = new Map(skills.map((entry) => [entry.start, entry]))
    let offset = 0
    let roleSpan: { readonly start: number; readonly end: number } | undefined
    while (offset < content.length) {
      offset += /^\s*/u.exec(content.slice(offset))![0].length
      const atom = atomByStart.get(offset)
      if (atom) {
        offset = atom.end
        if (offset < content.length && !/\s/u.test(content[offset]!) && !atomByStart.has(offset))
          break
        continue
      }
      const token = /^(?:@([a-z0-9][a-z0-9-]{0,31})|\/([\p{L}\p{N}_.:-]+))(?=\s|$)/iu.exec(
        content.slice(offset),
      )
      if (!token) break
      if (token[1] && ROLE_SLUG_PATTERN.test(token[1].toLowerCase())) {
        roleSpan = { start: offset, end: offset + token[0].length }
        break
      }
      offset += token[0].length
    }
    const replacement = roleSpan ? `@${source.role.slug}` : `@${source.role.slug} `
    const replaceStart = roleSpan ? roleSpan.start : 0
    const replaceEnd = roleSpan ? roleSpan.end : 0
    const delta = replacement.length - (replaceEnd - replaceStart)
    content = `${content.slice(0, replaceStart)}${replacement}${content.slice(replaceEnd)}`
    skills = skills.map((entry) =>
      entry.start >= replaceEnd
        ? { ...entry, start: entry.start + delta, end: entry.end + delta }
        : entry,
    )
    const verified = parseComposerCommandPrefix(content, skills)
    if (
      verified.error ||
      verified.pact ||
      verified.btw ||
      verified.roleSlug !== targetSlug ||
      (verified.roleSlugs?.length ?? 1) !== 1
    ) {
      throw new RunOperationConflictError(
        'The original review request could not be routed to the active read-only role.',
      )
    }
  }
  const resolvedInput: ConversationSendInput = {
    ...rawInput,
    content,
    route: { type: 'agent', agentId: source.role.agentId },
    commentIds: [],
    freezeDrafts: false,
    ...(skills.length ? { skills } : {}),
    ...(source.imageIds.length ? { imageIds: source.imageIds } : {}),
    ...(source.userInformation ? { userInformation: source.userInformation } : {}),
    resumeFromRunId: undefined,
    resendFreshFromRunId: undefined,
  }
  return {
    input: resolvedInput,
    resendFreshFromRunId: rawInput.resendFreshFromRunId,
    resendSourceMessageId: source.userMessageId,
    frozenUniversal: source.frozenUniversal,
    terminalAttachments: source.terminalAttachments,
    conversationAttachments: source.conversationAttachments,
  }
}

export function preparingSendMatchesRawResend(
  preparing: PreparingSend,
  rawInput: ConversationSendInput,
): boolean {
  return (
    preparing.input.sessionId === rawInput.sessionId &&
    Boolean(rawInput.resendFreshFromRunId) &&
    preparing.options.resendFreshFromRunId === rawInput.resendFreshFromRunId &&
    (preparing.input.batchId ?? preparing.input.clientMessageId) ===
      (rawInput.batchId ?? rawInput.clientMessageId) &&
    !rawInput.resumeFromRunId &&
    !rawInput.freezeDrafts
  )
}

export function resolvePendingOrCommittedResend(
  preparingSends: ReadonlyMap<string, PreparingSend>,
  conversations: ConversationRepository,
  publish: (patch: ConversationPatch) => void,
  rawInput: ConversationSendInput,
): Promise<RpcResult<ConversationPatch>> | RpcResult<ConversationPatch> | undefined {
  if (!rawInput.resendFreshFromRunId) return undefined
  const preparing = preparingSends.get(rawInput.clientMessageId)
  if (preparing) {
    if (preparingSendMatchesRawResend(preparing, rawInput)) return preparing.task
    throw new RunOperationConflictError('This message ID already has different content.')
  }
  const queued = conversations.receivedCollaborationInput(rawInput.sessionId)
  if (queued?.id === rawInput.clientMessageId) {
    throw new RunOperationConflictError(
      'This message ID is already associated with a queued message.',
    )
  }
  const committed = conversations.submittedRunReceipt(rawInput)
  if (!committed) return undefined
  publish(committed.patch)
  return { ok: true, value: committed.patch }
}

export function preparingSendMatchesInput(
  preparing: PreparingSend,
  input: ConversationSendInput,
  options: SendOptions,
): boolean {
  const prior = preparing.input
  return (
    prior.sessionId === input.sessionId &&
    prior.content === input.content &&
    JSON.stringify(prior.imageIds ?? []) === JSON.stringify(input.imageIds ?? []) &&
    JSON.stringify(prior.skills ?? []) === JSON.stringify(input.skills ?? []) &&
    isDeepStrictEqual(prior.terminalAttachments ?? [], input.terminalAttachments ?? []) &&
    isDeepStrictEqual(prior.conversationAttachments ?? [], input.conversationAttachments ?? []) &&
    JSON.stringify(prior.route) === JSON.stringify(input.route) &&
    prior.inputId === input.inputId &&
    prior.routeIntent === input.routeIntent &&
    prior.composerRevision === input.composerRevision &&
    JSON.stringify(prior.userInformation) === JSON.stringify(input.userInformation) &&
    JSON.stringify(prior.replyToDecision) === JSON.stringify(input.replyToDecision) &&
    (prior.batchId ?? prior.clientMessageId) === (input.batchId ?? input.clientMessageId) &&
    (prior.freezeDrafts ?? !preparing.options.preserveDraftComments) ===
      (input.freezeDrafts ?? !options.preserveDraftComments) &&
    prior.returnedInputOperationId === input.returnedInputOperationId &&
    prior.queueReturnOperationId === input.queueReturnOperationId &&
    prior.independentReview === input.independentReview &&
    (prior.resumeFromRunId ?? null) === (input.resumeFromRunId ?? null) &&
    (preparing.options.resendFreshFromRunId ?? null) === (options.resendFreshFromRunId ?? null) &&
    isDeepStrictEqual(prior.replaceTask, input.replaceTask) &&
    prior.commentIds.length === input.commentIds.length &&
    prior.commentIds.every((id, index) => id === input.commentIds[index])
  )
}

export function resolveConcurrentSendOwner(
  preparingSends: ReadonlyMap<string, PreparingSend>,
  conversations: ConversationRepository,
  publish: (patch: ConversationPatch) => void,
  input: ConversationSendInput,
  options: SendOptions,
  ownEntry?: PreparingSend,
): Promise<RpcResult<ConversationPatch>> | undefined {
  if (!options.receivedInputId && !options.resendFreshFromRunId) {
    const queued = conversations.receivedInputReceipt(
      input.sessionId,
      input.clientMessageId,
      input,
      true,
    )
    if (queued) {
      if (input.userInformation) {
        throw new RunOperationConflictError(
          'A queued message cannot acquire a user declaration. Your draft was kept.',
        )
      }
      return Promise.resolve({ ok: true, value: queued })
    }
  }
  const preparing = preparingSends.get(input.clientMessageId)
  if (preparing && preparing !== ownEntry) {
    return preparingSendMatchesInput(preparing, input, options)
      ? preparing.task
      : Promise.resolve({
          ok: false,
          error: { code: 'CONFLICT', message: 'This message ID already has different content.' },
        })
  }
  const existing = conversations.submittedRunReceipt({
    ...input,
    ...(options.resolvedTerminalAttachments?.length
      ? { terminalAttachmentSnapshots: options.resolvedTerminalAttachments }
      : {}),
    ...(options.resolvedConversationAttachments?.length
      ? { conversationAttachmentSnapshots: options.resolvedConversationAttachments }
      : {}),
    ...(options.resendFreshFromRunId ? { resendFreshFromRunId: options.resendFreshFromRunId } : {}),
  })
  if (!existing) return undefined
  publish(existing.patch)
  return Promise.resolve({ ok: true, value: existing.patch })
}

export function recordResumeRejection(
  input: { sessionId: string; agentId: RuntimeAgentId; id?: string },
  invocation: 'direct' | 'delegated',
  failure: import('@pact/contracts').ResumeFailure,
) {
  recordDiagnostic({
    operation: 'context_delivery',
    phase: 'failed',
    level: 'warn',
    scope: input.id ? 'run' : 'request',
    sessionId: input.sessionId,
    runId: input.id,
    agentId: input.agentId,
    contextDelivery: { invocation, threadMode: 'resume_delegation', failure },
  })
}

export async function resolveDirectSendContextAndResumeOrThrow(params: {
  readonly conversations: ConversationRepository
  readonly adapters: ReadonlyMap<string, CachedAdapter>
  readonly sessionId: string
  readonly agentId: RuntimeAgentId
  readonly signal: AbortSignal
  readonly independentReview?: true | undefined
  readonly resumeFromRunId?: string | undefined
  readonly receivedInputId?: string | undefined
  readonly isSideChat: boolean
  readonly isCrossSession: boolean
  readonly hasCollaboration: boolean
  readonly hasPactCommand: boolean
  readonly isAskOnly: boolean
  readonly isReplyToDecision: boolean
  readonly isParallelFanout: boolean
  readonly roleId: string
  readonly roleSlug: string
  readonly roleCapability: RoleCapability
}) {
  const policy = validateDirectReadOnlySendContextOrThrow({
    independentReview: params.independentReview,
    resumeFromRunId: params.resumeFromRunId,
    isSideChat: params.isSideChat,
    isCrossSession: params.isCrossSession,
    hasCollaboration: params.hasCollaboration,
    hasPactCommand: params.hasPactCommand,
    isAskOnly: params.isAskOnly,
    isReplyToDecision: params.isReplyToDecision,
    isParallelFanout: params.isParallelFanout,
    targetRoleId: params.roleId,
    targetRoleCapability: params.roleCapability,
  })
  const delivery = {
    handoffContextMode: policy.contextMode,
    omitFoldedImages:
      policy.historyAccess === 'session_history' &&
      !params.hasCollaboration &&
      !params.hasPactCommand,
  }
  if (!params.resumeFromRunId) return delivery
  const resolved = params.conversations.resolveReadOnlyResumeTarget({
    sessionId: params.sessionId,
    resumeFromRunId: params.resumeFromRunId,
    targetRole: {
      id: params.roleId,
      slug: params.roleSlug,
      agentId: params.agentId,
      capability: params.roleCapability,
    },
    ...(params.receivedInputId ? { excludeQueuedInputId: params.receivedInputId } : {}),
    checkActiveCollision: true,
  })
  if (!resolved.ok) {
    recordResumeRejection(params, 'direct', resolved.resumeFailure ?? 'native_resume_rejected')
    throw new RunOperationConflictError(resolved.message)
  }
  const deadline = Date.now() + 2_500
  while (
    hasPendingIsolatedAdapterForNativeSession(
      params.adapters,
      params.sessionId,
      params.agentId,
      resolved.nativeSessionId,
    )
  ) {
    if (params.signal.aborted || Date.now() >= deadline) {
      if (!params.signal.aborted) recordResumeRejection(params, 'direct', 'adapter_cleanup_pending')
      throw new RunOperationConflictError(
        'The previous review thread is still finishing cleanup. Try again in a moment.',
      )
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded poll while prior isolated adapter flushes rollout.
    await sleepWithAbortSignal(50, params.signal)
  }
  return delivery
}

export async function disposeIsolatedCachedAdapter(input: {
  readonly adapters: Map<string, CachedAdapter>
  readonly run: AdapterSlotRunRef
  readonly allowRetry: boolean
  readonly nativeSessionId?: string | undefined
  readonly onLateReleaseReady: () => void
}): Promise<boolean> {
  const { adapters, run, allowRetry, nativeSessionId, onLateReleaseReady } = input
  if (resolveAdapterSlotIdentity(run).lifetime !== 'ephemeral') return false
  const targetKey = adapterKeyForRun(run)
  const candidate = adapters.get(targetKey)
  if (!candidate) return false
  const expectedStatus = allowRetry ? 'unconfirmed' : 'evicting'
  if (candidate.disposalState?.status !== expectedStatus) return false
  const admissionClass = candidate.disposalState.admissionClass
  const trackedNativeSessionId = candidate.disposalState.nativeSessionId ?? nativeSessionId
  candidate.disposalState = {
    status: 'evicting',
    admissionClass,
    ...(trackedNativeSessionId ? { nativeSessionId: trackedNativeSessionId } : {}),
    releaseHookAttached: candidate.disposalState.releaseHookAttached,
  }
  try {
    await Promise.all([
      candidate.adapter.dispose(),
      candidate.disposeExtra ? candidate.disposeExtra() : Promise.resolve(),
    ])
    if (adapters.get(targetKey) === candidate) {
      adapters.delete(targetKey)
      candidate.disposalState = undefined
      return true
    }
    return false
  } catch {
    const alreadyHooked = Boolean(candidate.disposalState?.releaseHookAttached)
    const releasePromise = !alreadyHooked ? candidate.adapter.whenPhysicallyReleased?.() : undefined
    if (releasePromise === undefined && !alreadyHooked) {
      // No physical process release is pending; remove dead cache entry without spinning.
      if (adapters.get(targetKey) === candidate) {
        adapters.delete(targetKey)
        candidate.disposalState = undefined
        return true
      }
      return false
    }
    candidate.disposalState = {
      status: 'unconfirmed',
      admissionClass,
      ...(trackedNativeSessionId ? { nativeSessionId: trackedNativeSessionId } : {}),
      releaseHookAttached: true,
    }
    if (releasePromise) {
      void releasePromise.then(() => {
        if (adapters.get(targetKey) === candidate && candidate.disposalState) {
          candidate.disposalState = {
            ...candidate.disposalState,
            releaseHookAttached: false,
          }
          onLateReleaseReady()
        }
        return undefined
      })
    }
    return false
  }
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
  disposalState?:
    | {
        readonly status: 'evicting' | 'unconfirmed'
        readonly admissionClass: AdmissionClass
        readonly nativeSessionId?: string | undefined
        readonly releaseHookAttached?: boolean | undefined
      }
    | undefined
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
  transferredToRun?: boolean
  input: ConversationSendInput
  options: SendOptions
  adapter?: AgentAdapter | undefined
  protectedAgentId?: RuntimeAgentId | undefined
  controller: AbortController
  task: Promise<RpcResult<ConversationPatch>>
}

export interface DirectFanoutOwner {
  readonly sessionId: string
  readonly batchId: string
  readonly controller: AbortController
  pendingUnlaunchedCount: number
  completion: Promise<void>
}

export interface SendSyncOptions {
  remoteRestricted?: boolean | undefined
  frozenUniversal?: FrozenUniversalSkillInvocation | null | undefined
  originSideChat?: OriginSideChat | undefined
  syncMainOperationId?: string | undefined
  initialWaitContext?: {
    readonly anchorRunId?: string | undefined
    readonly stopEpoch: number
    readonly stopObserved: boolean
  }
}

export interface DirectWriter {
  sessionId: string
  roleId: string
  agentId: RuntimeAgentId
  wait: { checkoutId: string; definitionRevision: number }
}
export interface SendOptions {
  remoteRestricted?: boolean | undefined
  frozenUniversal?: FrozenUniversalSkillInvocation | null | undefined
  writerTarget?: DirectWriter | undefined
  allowDelegatedReaders?: boolean | undefined
  collaborationActionReceiptId?: string | undefined
  preparationDeadlineAt?: number | undefined
  imageOwnerKey?: string
  preserveDraftComments?: boolean
  sourceMessageId?: string
  expectedBackgroundHandoff?: ExpectedBackgroundHandoff | undefined
  baselineStopEpoch?: number | undefined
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
  resolvedConversationAttachments?: ConversationAttachmentSnapshot[] | undefined
  resendFreshFromRunId?: string | undefined
  resendSourceMessageId?: string | undefined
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
  delegationId?: string | null | undefined
  adapter: AgentAdapter
  background?: boolean | undefined
  archiver: RunOutputArchiver
  foregroundExited: boolean
  handoffToRunId?: string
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
  strictFrozenReadOnly?: boolean | undefined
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
  silent?: boolean | undefined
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
  independent: boolean
  sessionId: string
  agentId: RuntimeAgentId
  adapter?: AgentAdapter | undefined
  controller: AbortController
  readers: Set<{ reserved: boolean; documentRead: boolean; cancel: () => void }>
  invalidated?: boolean
  refresh: boolean
  usedCache?: boolean
  task: Promise<SkillBinding[]>
}

export interface SkillDocumentOwner {
  callerKey: string
  sessionId?: string
  requestId: string
  controller: AbortController
  task: Promise<RpcResult<SkillDocument> | void>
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
        settings.lead.permissionMode ?? defaultLeadPermissionMode(settings.lead.agentId),
      instructions: settings.lead.instructions ?? '',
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
        settings.lead.permissionMode ?? defaultLeadPermissionMode(matchedRole.agentId),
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

export function resolveParallelReadOnlyRolesOrThrow(
  settings: SessionSettings,
  prefix: ReturnType<typeof parseComposerCommandPrefix>,
): SessionRole[] {
  const slugs = prefix.roleSlugs
  if (!slugs || slugs.length < 2) return []
  const activeRoles = resolveActiveRoles(settings.roles)
  const resolved: SessionRole[] = []
  for (const slug of slugs) {
    const role = resolveRoleBySlug(activeRoles, slug)
    if (!role) {
      const retiredRole = settings.roles.find((r) => r.slug === slug && Boolean(r.retiredAt))
      throw new RunOperationConflictError(
        retiredRole
          ? `@${slug} has been retired in this Session. Choose active read-only @roles; your draft was preserved.`
          : `No active role named @${slug} is configured in this Session. Your draft was preserved.`,
      )
    }
    if (role.capability !== 'read_only') {
      throw new RunOperationConflictError(
        `Parallel @ mentions support read-only roles only (@${role.slug} can edit files). Your draft was preserved.`,
      )
    }
    resolved.push(role)
  }
  return resolved
}

export function resolveComposerRoleOrThrow(
  settings: SessionSettings,
  prefix: ReturnType<typeof parseComposerCommandPrefix>,
): SessionRole | undefined {
  if (!prefix.roleSlug) return undefined
  const activeRoles = resolveActiveRoles(settings.roles)
  const explicitRole = resolveRoleBySlug(activeRoles, prefix.roleSlug)
  if (!explicitRole) {
    const retiredRole = settings.roles.find(
      (role) => role.slug === prefix.roleSlug && Boolean(role.retiredAt),
    )
    throw new RunOperationConflictError(
      retiredRole
        ? `@${prefix.roleSlug} has been retired in this Session. Choose an active @role; your draft was preserved.`
        : `No active role named @${prefix.roleSlug} is configured in this Session. Your draft was preserved.`,
    )
  }
  if (prefix.pact === 'plan' && explicitRole.capability !== 'read_only') {
    throw new RunOperationConflictError(
      `Plan reviewer @${explicitRole.slug} must be a read-only role. Choose @advisor or another read-only role; your draft was preserved.`,
    )
  }
  return explicitRole
}

// A cancelled delegation only explains a silent Lead for the particular input
// that revoked its authorization. Never infer completion from cancellation alone.
export function supersededWriteExplainsAnchor(
  conversations: ConversationRepository,
  run: AgentRun,
  ids?: readonly string[],
): boolean {
  if (
    (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID ||
    run.status !== 'completed' ||
    run.dispatchPhase !== 'ended' ||
    run.nativeOutcome !== 'completed'
  )
    return false
  if (!ids) {
    const receipt = conversations.receivedCollaborationInput(run.sessionId)
    if (!receipt) return false
    try {
      ids = collaborationReceivedMetadataSchema.parse(
        JSON.parse(receipt.metadataJson),
      ).supersededWriteDelegationIds
    } catch {
      // An invalid receipt cannot turn an incomplete response into a successful one.
      return false
    }
  }
  if (!ids?.length) return false
  const entries = conversations.listDelegationsForParentRun(run.id)
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        entry.capability === 'write' &&
        !entry.specialistRunId &&
        entry.status === 'cancelled' &&
        entry.declineCode === 'superseded_by_user_input' &&
        ids.includes(entry.id),
    )
  )
}

export function hasQueuedDelegationHandoff(
  conversations: ConversationRepository,
  run: AgentRun | undefined,
) {
  return (
    run?.status === 'completed' &&
    run.dispatchPhase === 'ended' &&
    run.nativeOutcome === 'completed' &&
    (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    (conversations
      .listDelegationsForParentRun(run.id)
      .some((entry) => entry.status === 'queued_on_turn') ||
      supersededWriteExplainsAnchor(conversations, run))
  )
}

export function classifyWaitAnchorRun(
  conversations: ConversationRepository,
  run: AgentRun | undefined,
): 'pending' | 'completed' | 'abnormal' {
  if (!run) return 'completed'
  if (['starting', 'running', 'recovering'].includes(run.status)) return 'pending'
  if (
    run.nativeEffectsState === 'unknown' ||
    run.status === 'failed' ||
    run.status === 'interrupted' ||
    (run.dispatchPhase === 'ended' && run.nativeOutcome !== 'completed')
  ) {
    return 'abnormal'
  }
  if (run.nativeEffectsState === 'pending') return 'pending'
  if (
    run.status === 'completed' &&
    run.dispatchPhase === 'ended' &&
    run.nativeOutcome === 'completed'
  ) {
    if (
      conversations.hasCompleteResponse(run.id) ||
      conversations.hasCompleteBackgroundReport(run.id)
    ) {
      return 'completed'
    }
    let cursor = run
    for (let hop = 0; hop < 32; hop += 1) {
      const delegations = conversations.listDelegationsForParentRun(cursor.id)
      if (delegations.length === 0) return 'abnormal'
      if (
        delegations.some(
          (delegation) =>
            delegation.status === 'queued_on_turn' ||
            delegation.status === 'awaiting_approval' ||
            delegation.status === 'approved' ||
            delegation.status === 'running',
        )
      ) {
        return 'pending'
      }
      const resumed = delegations.find((delegation) => Boolean(delegation.resumeLeadRunId))
      if (!resumed?.resumeLeadRunId) {
        if (supersededWriteExplainsAnchor(conversations, cursor)) return 'completed'
        if (
          delegations.some(
            (delegation) =>
              delegation.status === 'completed' ||
              delegation.status === 'declined' ||
              delegation.status === 'failed',
          )
        ) {
          return 'pending'
        }
        return 'abnormal'
      }
      const nextLead = conversations.findRun(resumed.resumeLeadRunId)
      if (!nextLead) return 'abnormal'
      if (['starting', 'running', 'recovering'].includes(nextLead.status)) return 'pending'
      if (nextLead.nativeEffectsState === 'pending') return 'pending'
      if (
        nextLead.nativeEffectsState === 'unknown' ||
        nextLead.status === 'failed' ||
        nextLead.status === 'interrupted' ||
        (nextLead.dispatchPhase === 'ended' && nextLead.nativeOutcome !== 'completed')
      ) {
        return 'abnormal'
      }
      if (
        nextLead.status === 'completed' &&
        nextLead.nativeOutcome === 'completed' &&
        (conversations.hasCompleteResponse(nextLead.id) ||
          conversations.hasCompleteBackgroundReport(nextLead.id))
      ) {
        return 'completed'
      }
      cursor = nextLead
    }
    return 'abnormal'
  }
  return 'abnormal'
}

export function writeChunkedConversationInput(
  conversations: ConversationRepository,
  sessionId: string,
  clientMessageId: string,
  content: string,
  bodyOwner: string,
): string {
  const initial = conversations.writeConversationInput(
    { type: 'begin', sessionId, clientMessageId },
    bodyOwner,
  )
  let offset = initial.offset
  while (offset < content.length) {
    let end = Math.min(content.length, offset + 8192)
    if (
      end < content.length &&
      content.charCodeAt(end - 1) >= 0xd800 &&
      content.charCodeAt(end - 1) <= 0xdbff
    ) {
      end--
    }
    conversations.writeConversationInput(
      {
        type: 'append',
        sessionId,
        inputId: initial.inputId,
        offset,
        text: content.slice(offset, end),
      },
      bodyOwner,
    )
    offset = end
  }
  conversations.writeConversationInput(
    { type: 'seal', sessionId, inputId: initial.inputId },
    bodyOwner,
  )
  return initial.inputId
}

export function sleepWithAbortSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function failUnstartedRunBestEffort(
  core: {
    readonly disposed: boolean
    readonly conversations: ConversationRepository
    readonly sessionControlTools?: { onChildRunSettled(run: AgentRun): void } | undefined
    publish(patch: ConversationPatch | undefined): void
  },
  runId: string,
  error: unknown,
  fallbackMessage: string,
  effectsReason: string,
): void {
  const message = error instanceof Error ? error.message.slice(0, 240) : fallbackMessage
  try {
    core.publish(core.conversations.failRun(runId, 'protocol_error', message, false))
  } catch {
    // Continue independent best-effort settlement steps even if one write fails.
  }
  try {
    core.publish(core.conversations.recordNativeEffects(runId, 'not_dispatched', effectsReason))
  } catch {
    // Continue independent best-effort workflow/child settlement using committed DB state.
  }
  try {
    core.conversations.finishCollaboration(runId, false, message)
    core.publish(core.conversations.reconcileCompletedCollaboration(runId))
  } catch {
    // Best-effort workflow settlement for runs that failed before entering native execution.
  }
  try {
    const settled = core.conversations.findRun(runId)
    if (
      settled &&
      settled.status === 'failed' &&
      settled.nativeEffectsState === 'not_dispatched' &&
      !core.disposed
    ) {
      core.sessionControlTools?.onChildRunSettled(settled)
    }
  } catch {
    // Best-effort parent receipt delivery (deduplicated by receipt CAS).
  }
}

export const RETURNABLE_PRE_DISPATCH_FAILURE_KINDS = new Set<
  import('@pact/contracts').RunFailureKind
>(['authentication_required', 'quota_or_rate_limit', 'runtime_incompatible', 'agent_process_crash'])

export function settleRunPreDispatchFailure(input: {
  readonly core: {
    readonly disposed: boolean
    readonly conversations: ConversationRepository
    readonly interactions: { pendingNativeInteractions(sessionId: string): readonly unknown[] }
    publish(patch: ConversationPatch | undefined): void
  }
  readonly adapter: { hasActiveBackgroundWork?(runId?: string, executorId?: string): boolean }
  readonly run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId' | 'roleId' | 'bindingGeneration'>
  readonly isEphemeralCold: boolean
  readonly savedRun: AgentRun
  readonly info: {
    readonly kind: import('@pact/contracts').RunFailureKind
    readonly message: string
    readonly nativeRejectionKind?: 'occupied' | 'archived' | undefined
  }
  readonly formatMessage: (text: string, maxChars: number) => string
  readonly options?:
    | {
        readonly provenUnsent?: boolean
        readonly unchangedReadyBinding?: boolean
        readonly confirmedUnsentBinding?: boolean
      }
    | undefined
}): void {
  const { core, adapter, run, isEphemeralCold, savedRun, info, formatMessage, options } = input
  const provenUnsent =
    options?.provenUnsent ??
    (!savedRun.nativeTurnId &&
      !savedRun.nativeOutcome &&
      ['not_sent', 'rejected'].includes(savedRun.dispatchPhase ?? '') &&
      !adapter.hasActiveBackgroundWork?.(run.id, savedRun.executorId) &&
      core.interactions.pendingNativeInteractions(run.sessionId).length === 0)
  const maybeReturnInput = () => {
    if (core.conversations.hasDelegationsForResumeLeadRun(savedRun.id)) return
    core.publish(core.conversations.returnUnsentRunInput(run.sessionId, savedRun.id))
  }
  const returnablePreDispatchKind = RETURNABLE_PRE_DISPATCH_FAILURE_KINDS.has(info.kind)
  if (isEphemeralCold) {
    if (provenUnsent && returnablePreDispatchKind) maybeReturnInput()
    return
  }
  const currentContext = core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
  const publishContinuation = (kind: import('@pact/contracts').RunFailureKind) => {
    core.publish(
      core.conversations.setContinuation(
        run.sessionId,
        run.agentId,
        'ready',
        formatMessage(info.message, 240),
        run.bindingGeneration,
        { kind, message: formatMessage(info.message, 1024), action: 'none' },
        run.roleId,
      ),
    )
  }
  if (options?.confirmedUnsentBinding) {
    publishContinuation(info.kind)
    maybeReturnInput()
    return
  }
  if (info.nativeRejectionKind === 'occupied' || info.nativeRejectionKind === 'archived') {
    publishContinuation(
      info.nativeRejectionKind === 'occupied' ? 'native_session_occupied' : 'context_resume_failed',
    )
    if (provenUnsent) maybeReturnInput()
    return
  }
  if (info.kind === 'context_resume_failed') {
    if (provenUnsent && currentContext?.nativeSessionId) {
      core.publish(
        core.conversations.invalidateMissingNativeContext({
          sessionId: run.sessionId,
          agentId: run.agentId,
          roleId: run.roleId ?? LEAD_ROLE_ID,
          expectedGeneration: currentContext.bindingGeneration ?? 1,
          expectedNativeSessionId: currentContext.nativeSessionId,
          failedRunId: savedRun.id,
          reason: formatMessage(info.message, 1024),
        }),
      )
    } else {
      publishContinuation(info.kind)
      if (provenUnsent) maybeReturnInput()
    }
    return
  }
  if (!options?.unchangedReadyBinding) {
    publishContinuation(info.kind)
    if (provenUnsent && returnablePreDispatchKind) {
      maybeReturnInput()
    }
  }
}

export function enqueueDelegationAndSettle(params: {
  readonly agentId: RuntimeAgentId
  readonly sessionId: string
  readonly runId: string
  readonly nativeCallId: string
  readonly args: import('@pact/contracts').DelegateRoleInput
  readonly enqueue: NonNullable<import('@pact/agent-runtime').RunWorkflowSink['enqueueDelegation']>
  readonly hasEnqueued?:
    | import('@pact/agent-runtime').RunWorkflowSink['hasEnqueuedDelegation']
    | undefined
  readonly settle: (outcome: 'committed' | 'rollback') => void
}): Promise<void> {
  const { agentId, sessionId, runId, nativeCallId, args, enqueue, hasEnqueued, settle } = params
  return Promise.resolve()
    .then(() =>
      enqueue({
        ...args,
        nativeCallId,
        deliveryMode: args.deliveryMode ?? 'with_batch',
      }),
    )
    .then((result) => {
      if (result.ok) {
        settle('committed')
        return undefined
      }
      settle('rollback')
      recordDiagnostic({
        operation: 'native_check',
        phase: 'blocked',
        level: 'warn',
        scope: 'run',
        sessionId,
        runId,
        agentId,
        runtimeBoundary: 'workflow_reconcile',
        code: 'CONFLICT',
      })
      return undefined
    })
    .catch((error: unknown) => {
      let persisted: boolean | undefined
      if (typeof hasEnqueued === 'function') {
        try {
          persisted = hasEnqueued(nativeCallId)
        } catch {
          persisted = undefined
        }
      }
      if (persisted === true) settle('committed')
      else if (persisted === false) settle('rollback')
      const classified = classifyAgentError(error)
      recordDiagnostic({
        operation: 'native_check',
        phase: 'failed',
        level: 'error',
        scope: 'run',
        sessionId,
        runId,
        agentId,
        runtimeBoundary: 'workflow_reconcile',
        code: classified.kind,
      })
    })
}

export async function retryFailedFinalizationsBeforeSend(
  core: {
    readonly disposed: boolean
    readonly conversations: ConversationRepository
    readonly executor: {
      hasFailedWorkspaceFinalization(sessionId: string): boolean
      retryFailedWorkspaceFinalizations(sessionId: string): Promise<void>
      finalizingWorkspaceRunForSession(sessionId: string): unknown
    }
    readonly gate: {
      nativeQuitSealed(): boolean
      hasSessionOperation(sessionId: string, options?: SessionOperationOptions): boolean
      activeBackgroundOwner(
        sessionId: string,
        options?: { includeEndingForeground?: boolean },
      ): unknown
    }
    readonly archiveAndQuit: { readWorkspaceArchive(operationId: string): unknown }
    shuttingDown(): RpcResult<never>
    quitPrepared(): RpcResult<never>
  },
  sessionId: string,
): Promise<{ readonly blocked?: RpcResult<never>; readonly waitingForWork: boolean }> {
  try {
    await core.executor.retryFailedWorkspaceFinalizations(sessionId)
  } catch {
    throw new RunOperationConflictError(
      'Previous workspace changes or read-only audit could not be recorded. Try again when the workspace is ready.',
    )
  }
  if (core.disposed) return { blocked: core.shuttingDown(), waitingForWork: false }
  if (core.gate.nativeQuitSealed()) return { blocked: core.quitPrepared(), waitingForWork: false }
  for (const opId of core.conversations.archives.unresolvedOperations({
    kind: 'session',
    sessionId,
  })) {
    core.archiveAndQuit.readWorkspaceArchive(opId)
  }
  const waitingForWork =
    core.conversations.collaboration(sessionId)?.status === 'running' ||
    core.gate.hasSessionOperation(sessionId) ||
    Boolean(core.gate.activeBackgroundOwner(sessionId, { includeEndingForeground: true })) ||
    Boolean(core.executor.finalizingWorkspaceRunForSession(sessionId))
  return { waitingForWork }
}

export function applyUnknownNativeEffectsCleanup(
  core: {
    readonly disposed: boolean
    readonly conversations: ConversationRepository
    readonly workspaceChanges?: { observeUncertainEffects(runId: string): void } | undefined
    readonly recovery: {
      safeRevokeCompoundStop(sessionId: string, targetRunId: string, reason: string): void
    }
    readonly gate: { isCurrentBackground(run: AgentRun): boolean }
    publish(patch: ConversationPatch | undefined): void
  },
  run: Pick<AgentRun, 'id' | 'sessionId'>,
): Array<ConversationPatch | undefined> {
  const patches: Array<ConversationPatch | undefined> = []
  core.workspaceChanges?.observeUncertainEffects(run.id)
  const cancelPatch = core.conversations.cancelUnstartedDelegationsForParentRun(
    run.id,
    'background_effects_uncertain',
  )
  const queuedInput = core.conversations.readReceivedInput(run.sessionId)
  if (queuedInput?.metadata.dispatchAfterStop?.runId === run.id) {
    // Publish delegation cancellation BEFORE safeRevokeCompoundStop so observation sequences stay monotonic.
    core.publish(cancelPatch)
    core.recovery.safeRevokeCompoundStop(
      run.sessionId,
      run.id,
      'Background work could not be confirmed. Resume when ready, or edit or remove the queued message.',
    )
    return patches
  }
  if (cancelPatch) patches.push(cancelPatch)
  const latestRun = core.conversations.findRun(run.id)
  if (
    queuedInput &&
    latestRun &&
    (queuedInput.anchorRunId === run.id || core.gate.isCurrentBackground(latestRun)) &&
    !queuedInput.taskId &&
    queuedInput.queueState === 'queued'
  ) {
    patches.push(
      core.conversations.pauseConversationQueue(
        run.sessionId,
        'Background work could not be confirmed. Check its state before resuming, or edit or remove the queued message.',
        undefined,
        'conversation.queue.paused_background_unconfirmed',
      ),
    )
  }
  return patches
}

export function recordClosingNativeEvidence(
  conversations: ConversationRepository,
  run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId'>,
  owner: NativeObservation,
  shutdown: NonNullable<NativeObservation['shutdown']> | undefined,
  evidence: import('@pact/contracts').NativeProbeResult,
): void {
  try {
    if (
      !shutdown ||
      evidence.kind !== 'ended' ||
      evidence.source !== 'live_terminal' ||
      evidence.identity.agentId !== run.agentId ||
      evidence.identity.sessionId !== run.sessionId ||
      evidence.identity.runId !== run.id ||
      evidence.identity.requestId !== run.id ||
      evidence.identity.nativeSessionId !== shutdown.nativeSessionId ||
      evidence.identity.nativeTurnId !== shutdown.nativeTurnId ||
      evidence.identity.executorId !== shutdown.executorId ||
      evidence.identity.bindingGeneration !== shutdown.bindingGeneration
    ) {
      return
    }
    conversations.recordNativeEvidence({
      kind: evidence.kind,
      identity: evidence.identity,
      source: evidence.source,
      outcome: evidence.outcome,
    })
    shutdown.ended = true
    if (shutdown.drained) {
      conversations.recordNativeEffects(run.id, 'settled', 'native_work_drained')
      shutdown.complete()
    }
  } catch {
    if (owner.shutdown) {
      owner.shutdown.failed = true
      owner.shutdown.complete()
    }
  }
}

export function silentCandidateKey(
  sessionId: string,
  agentId: RuntimeAgentId,
  roleId: string | undefined,
  runId: string,
): string {
  return `${sessionId}:${agentId}:${roleId ?? LEAD_ROLE_ID}:${runId}`
}
