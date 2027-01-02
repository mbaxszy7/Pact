import type { Socket as NetSocket } from 'node:net'

import { randomUUID } from 'node:crypto'
import { createServer, type Server as HttpServer, type ServerResponse } from 'node:http'

import {
  resolveAgentCollaborationSourceCapability,
  type AgentCollaborationSourceCapability,
  type AgentCollaborationSourceReader,
  type AgentOpenPlanFinalIntent,
  type RunSessionControlPort,
  type RunWorkflowSink,
} from '@pact/agent-runtime'
import { isTaskTool, taskToolNames } from '@pact/contracts'
import {
  COLLABORATION_PLAN_CHUNK_BYTES,
  COLLABORATION_PUBLISHED_PLAN_MAX_BYTES,
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  type PactMcpServerName,
  createSessionToolInputSchema,
  listSessionsToolInputSchema,
  PACT_SKILL_READ_TOOL_NAMES,
  isPactSkillWriteTool,
  PACT_SKILL_WRITE_TOOL_NAMES,
  isPactSkillReadTool,
  listTerminalsToolInputSchema,
  organizeSessionToolInputSchema,
  proposeLeadSessionActionToolInputSchema,
  readPactLogsToolInputSchema,
  readParentSessionToolInputSchema,
  readSessionToolInputSchema,
  readTerminalToolInputSchema,
  sendSessionMessageToolInputSchema,
  sendParentMessageToolInputSchema,
  buildBoundedNativePlanId,
  buildDelegateRoleToolDescription,
  formatStagedDelegationRejection,
  collaborationInputOutcomeAllowed,
  collaborationInputResultSchema,
  collaborationOpenPlanPublishAllowed,
  collaborationPlanRetentionAllowed,
  collaborationPlanRetentionInputSchema,
  collaborationPublishPlanInputSchema,
  collaborationReviewWireInputSchema,
  admitCollaborationReviewInput,
  collaborationSourceAnyReadSchema,
  collaborationSourceNativeReadSchema,
  collaborationSourceWireReadSchema,
  codexCollaborationSourceWireReadSchema,
  delegateRoleInputSchema,
  encodeBoundedOpenPlanCallKey,
  encodeBoundedOpenPlanProgressToken,
  resolvePactMcpServerName,
  sessionTitleInputSchema,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
} from '@pact/contracts'

import { AgentExecutionError } from '../agent-execution-error'
import { codeTrailTool, trailReceipt } from '../code-trail-mcp'
import {
  buildCollaborationSourceToolDescription,
  collaborationInputResultAllowed,
  collaborationInputResultDescription,
  collaborationInputResultReceiptText,
  collaborationPlanRetentionReceiptText,
  collaborationReviewMode,
} from '../collaboration-prompt'
import {
  canUseWorktree,
  enterWorktreeTool,
  canUseExitWorktree,
  exitWorktreeTool,
} from '../enter-worktree-mcp'
import {
  sourceToolFailure,
  reportSourceFailure,
  sourceFailureFacts,
  readFrozenSourceTool,
} from '../frozen-source-reader'
import { endEmptyResponse, McpLoopbackHttp } from '../mcp-loopback-http'
import { safeNativePermissionText } from '../native-permission-wait'
import {
  isDelegatedSkillTurn,
  hasPactSkillTools,
  isSkillReviewTier,
  invokePactSkillTool,
  invokeSkillProposal,
  hasPactSkillWriteTools,
  pactSkillWriteToolCatalog,
  pactSkillToolCatalog,
} from '../pact-skills/skill-mcp'
import { BoundedSourceReadQueue } from '../source-read-queue'
import { resolveSourceToolResult, SourceResponseDrains } from '../source-tool-result'
import { invokeTaskTool, taskToolCatalog } from '../task-control-mcp'
import {
  buildCompactArgsFingerprint,
  canonicalizeProgressToken,
  parseRootProgressToken,
  type AcpToolCallAdmissionResult,
  type PromotedMcpOutcome,
  type RootProofCheckResult,
} from './frame-validator'
import { McpCallCorrelator } from './mcp-correlator'
import {
  AGY_MCP_CLOSE_TIMEOUT_MS,
  AGY_MCP_CORRELATION_WAIT_MS,
  AGY_MCP_HEADERS_TIMEOUT_MS,
  AGY_MCP_MAX_CONCURRENT_REQUESTS,
  AGY_MCP_MAX_CONCURRENT_SOCKETS,
  AGY_MCP_REQUEST_BYTES,
  AGY_MCP_REQUEST_TIMEOUT_MS,
  asString,
  buildAgyTieredMcpServerName,
  isPlainObject,
  type CompactArgsFingerprint,
  type McpJsonRpcRequest,
} from './types'

export function isSameVerifiedToolIdentity(
  a: string,
  b: string,
  mcpServer: AgyRunMcpServer,
): boolean {
  if (a === b) return true
  const authA = mcpServer.isAuthorizedMcpToolCallName(a)
  const authB = mcpServer.isAuthorizedMcpToolCallName(b)
  return authA !== undefined && authB !== undefined && authA.tool === authB.tool
}

export interface AgyMcpServerConfig {
  runId: string
  isSideChat?: boolean | undefined
  roleId?: string | undefined
  subagentDepth?: number | undefined
  delegationId?: string | undefined
  codeTrail?: import('@pact/agent-runtime').RunCodeTrailPort | undefined
  taskControl?: import('@pact/agent-runtime').RunTaskControlPort | undefined
  sessionControl?: RunSessionControlPort | undefined
  getNativeSessionId: () => string | undefined
  getExecutorId: () => string
  getExecutionId?: () => string | undefined
  getRootStepIdx: () => number | undefined
  hasZeroTurnStepBoundary: () => boolean
  tryLoadHostTrajectoryId?: (
    remainingMs?: number,
  ) => Promise<{ readonly trajectoryId: string; readonly stepCount: number } | undefined>
  bindingGeneration: number
  isRootCurrent: () => boolean
  isSourceCurrent: () => boolean
  workflow: CollaborationTask | undefined
  authorization: CollaborationTurnAuthorization | undefined
  requestSessionTitle: boolean
  sourceGrant: { runId: string; grant: string } | undefined
  sourceReader: AgentCollaborationSourceReader | undefined
  isPlanRetentionCurrent: () => boolean
  recordOpenPlanFinalIntent?: ((intent: AgentOpenPlanFinalIntent) => boolean | void) | undefined
  validateDelegation?: RunWorkflowSink['validateDelegation'] | undefined
  enqueueDelegation?: RunWorkflowSink['enqueueDelegation'] | undefined
  compactRoster?: string | undefined
  reserveCorrelationBytes?: (nextBytes: number) => boolean
}

/**
 * Capability-scoped per-Run loopback Streamable HTTP MCP server (`pact_lead` vs
 * `pact_specialist_review` / `pact_specialist_source`) enforcing Antigravity's four-tuple
 * root verification:
 * 1. `_meta['antigravity.google/root_conversation_id'] === activeRoot.nativeSessionId` AND
 *    `_meta['antigravity.google/conversation_id'] === activeRoot.nativeSessionId`
 * 2. Valid monotonic one-shot `_meta.progressToken` strictly owned 1-to-1 by one root trajectory/step & call
 * 3. Active `(executorId, bindingGeneration, runId)` after root prompt start and before root settlement
 * 4. Exact owner-keyed `tool_call` completion in `session/update` with matching args before promoting state.
 */
export class AgyRunMcpServer {
  readonly serverTier: PactMcpServerName
  readonly serverName: string
  private readonly isLeadRoot: boolean
  private readonly token = randomUUID().replaceAll('-', '')
  private http: HttpServer | undefined
  private readonly activeSockets = new Set<NetSocket>()
  private readonly activeHttpRequests = new Map<string, AbortController>()
  private httpClosed = false
  private readonly requests = new McpLoopbackHttp({
    requestBytes: AGY_MCP_REQUEST_BYTES,
    maxRequests: AGY_MCP_MAX_CONCURRENT_REQUESTS,
    timeoutMs: AGY_MCP_REQUEST_TIMEOUT_MS,
    decode: (body) => new TextDecoder('utf-8', { fatal: true }).decode(body),
    reply: (response, body) => this.replyJson(response, body),
  })
  private readonly drains = new SourceResponseDrains()
  private readonly sourceReadQueue = new BoundedSourceReadQueue()
  private readonly correlator: McpCallCorrelator
  readonly sourceCapability: AgentCollaborationSourceCapability
  readonly allowedToolNames = new Set<string>()

  constructor(private readonly config: AgyMcpServerConfig) {
    const roleId = config.roleId ?? LEAD_ROLE_ID
    const subagentDepth = config.subagentDepth ?? 0
    const isReviewMode = collaborationReviewMode(config.workflow, config.authorization)
    const isInputResultMode = collaborationInputResultAllowed(config.workflow, config.authorization)
    this.serverTier = resolvePactMcpServerName({
      roleId,
      subagentDepth,
      hasReviewTool: isReviewMode || isInputResultMode,
      isSideChat: config.isSideChat,
      delegationId: config.delegationId,
    })
    this.serverName = buildAgyTieredMcpServerName(this.serverTier, config.runId)
    this.isLeadRoot =
      this.serverTier === PACT_MCP_SERVER_NAMES.lead &&
      roleId === LEAD_ROLE_ID &&
      subagentDepth === 0 &&
      !config.delegationId
    const isMainLeadRoot = this.isLeadRoot && !config.isSideChat
    const sideChatRoot =
      config.isSideChat &&
      subagentDepth === 0 &&
      !config.delegationId &&
      (this.serverTier === PACT_MCP_SERVER_NAMES.lead ||
        this.serverTier === PACT_MCP_SERVER_NAMES.specialistDirect)
    const isDirectSpecialist =
      this.serverTier === PACT_MCP_SERVER_NAMES.specialistDirect &&
      roleId !== LEAD_ROLE_ID &&
      subagentDepth === 0 &&
      !config.delegationId &&
      !config.isSideChat
    this.correlator = new McpCallCorrelator(
      config.reserveCorrelationBytes,
      () => config.getRootStepIdx() ?? (config.hasZeroTurnStepBoundary() ? 0 : undefined),
    )
    this.sourceCapability = resolveAgentCollaborationSourceCapability({
      sourceReader: config.sourceReader,
    })
    if (this.sourceCapability.tier !== 'none') {
      this.allowedToolNames.add('read_collaboration_source')
    }
    if (subagentDepth === 0 && config.requestSessionTitle) {
      this.allowedToolNames.add('publish_session_title')
    }
    if (
      isReviewMode &&
      (this.isLeadRoot || this.serverTier === PACT_MCP_SERVER_NAMES.specialistReview)
    ) {
      this.allowedToolNames.add('submit_review')
    }
    if (
      isInputResultMode &&
      (this.isLeadRoot || this.serverTier === PACT_MCP_SERVER_NAMES.specialistReview)
    ) {
      this.allowedToolNames.add('submit_input_result')
    }
    if (
      this.isLeadRoot &&
      collaborationPlanRetentionAllowed(config.workflow, config.authorization)
    ) {
      this.allowedToolNames.add('retain_current_plan')
    }
    if (
      this.isLeadRoot &&
      collaborationOpenPlanPublishAllowed(config.workflow, config.authorization) &&
      typeof config.recordOpenPlanFinalIntent === 'function'
    ) {
      this.allowedToolNames.add('publish_plan')
    }
    if (
      isMainLeadRoot &&
      typeof config.validateDelegation === 'function' &&
      typeof config.enqueueDelegation === 'function'
    ) {
      this.allowedToolNames.add('delegate_role')
    }
    if (isMainLeadRoot && !isReviewMode && !isInputResultMode && config.codeTrail)
      this.allowedToolNames.add(codeTrailTool.name)
    if (isMainLeadRoot && !config.workflow && !config.authorization && config.taskControl)
      for (const name of taskToolNames) this.allowedToolNames.add(name)
    if (
      (isMainLeadRoot ||
        isDelegatedSkillTurn(this.serverTier, config.sessionControl, config) ||
        isDirectSpecialist ||
        (!config.isSideChat &&
          !config.delegationId &&
          subagentDepth === 0 &&
          isSkillReviewTier(this.serverTier, config.sessionControl)) ||
        (sideChatRoot && config.sessionControl?.canReadParentSession === true)) &&
      hasPactSkillTools(config.sessionControl)
    )
      for (const name of PACT_SKILL_READ_TOOL_NAMES) this.allowedToolNames.add(name)
    if (isMainLeadRoot && !config.delegationId && hasPactSkillWriteTools(config.sessionControl))
      for (const name of PACT_SKILL_WRITE_TOOL_NAMES) this.allowedToolNames.add(name)
    if (
      (isMainLeadRoot || isDirectSpecialist) &&
      config.sessionControl != null &&
      !config.sessionControl.skillsOnly
    ) {
      this.allowedToolNames.add('list_sessions')
      this.allowedToolNames.add('read_session')
      this.allowedToolNames.add('read_pact_logs')
      this.allowedToolNames.add('list_terminals')
      this.allowedToolNames.add('read_terminal')
    }
    if (sideChatRoot) {
      if (config.sessionControl?.canReadParentSession)
        this.allowedToolNames.add('read_parent_session')
      if (config.sessionControl?.canSendParentMessage && config.sessionControl.sendParentMessage)
        this.allowedToolNames.add('send_parent_message')
    }
    if (isMainLeadRoot && !config.workflow && !config.authorization) {
      if (canUseWorktree(config.sessionControl)) this.allowedToolNames.add('enter_worktree')
      else if (canUseExitWorktree(config.sessionControl)) this.allowedToolNames.add('exit_worktree')
    }
    if (isMainLeadRoot && config.sessionControl?.canCreateOrMessage === true) {
      this.allowedToolNames.add('create_session')
      this.allowedToolNames.add('send_session_message')
    }
    if (isMainLeadRoot && config.sessionControl?.canOrganize === true) {
      this.allowedToolNames.add('organize_session')
    }
    if (
      isDirectSpecialist &&
      config.sessionControl?.canProposeLeadHandoff === true &&
      typeof config.sessionControl.proposeLeadSessionAction === 'function'
    ) {
      this.allowedToolNames.add('propose_lead_session_action')
    }
  }

  get hasTools(): boolean {
    return this.allowedToolNames.size > 0
  }

  get hasAcknowledgedFinalOpenPlan(): boolean {
    return this.correlator.hasAcknowledgedFinalOpenPlan
  }

  get pinnedTrajectory(): string | undefined {
    return this.correlator.pinnedTrajectory
  }

  get minStepIdx(): number | undefined {
    return (
      this.config.getRootStepIdx() ??
      this.correlator.minHostStepIdx ??
      (this.config.hasZeroTurnStepBoundary() ? 0 : undefined)
    )
  }

  isRootActive(): boolean {
    return !this.correlator.isClosed && !this.correlator.isRevoked && this.config.isRootCurrent()
  }

  disallowLazyStorageDbPin(): void {
    this.correlator.disallowLazyStorageDbPin()
  }

  beginWakeBatch(): void {
    this.correlator.beginWakeBatch()
  }

  endWakeBatch(): void {
    this.correlator.endWakeBatch()
  }

  notifyRootProofUpdated(): void {
    this.correlator.notifyRootProofUpdated()
  }

  clearPendingTransferredPlanBytes(): void {
    this.correlator.clearPendingTransferredPlanBytes()
  }

  notifyRootStateChanged(): void {
    this.correlator.notifyWaiters()
  }

  revokeRun(): void {
    this.correlator.revokeRun()
  }

  observeNonMcpProgressToken(token: unknown): void {
    this.correlator.observeNonMcpProgressToken(token)
  }

  pinHostTrajectoryId(trajectoryId: string, stepCount?: number): void {
    this.correlator.pinHostTrajectoryId(trajectoryId, stepCount)
  }

  pinRootTrajectoryId(trajectoryId: string): void {
    this.correlator.pinRootTrajectoryId(trajectoryId)
  }

  lookupVerifiedCallToolName(toolCallId: string): string | undefined {
    const tool = this.correlator.lookupVerifiedCallToolName(toolCallId)
    return tool !== undefined ? `mcp_${this.serverName}_${tool}` : undefined
  }

  isCallAuthorizedOpen(toolCallId: string, rawToolName: string): boolean {
    const authorized = this.isAuthorizedMcpToolCallName(rawToolName)
    return (
      authorized !== undefined && this.correlator.isCallAuthorizedOpen(toolCallId, authorized.tool)
    )
  }

  observeNonPactCall(toolCallId: string | undefined, allCanonicalTokens: readonly string[]): void {
    this.correlator.observeNonPactCall(toolCallId, allCanonicalTokens)
  }

  revokeDisputedTokens(
    toolCallId: string | undefined,
    allCanonicalTokens: readonly string[],
  ): void {
    this.correlator.revokeDisputedTokens(toolCallId, allCanonicalTokens)
  }

  revokeAcpToolCall(toolCallId?: string, rawProgressToken?: unknown): void {
    this.correlator.revokeAcpToolCall(toolCallId, rawProgressToken)
  }

  revokeIfKnownMcpCall(toolCallId: string, rawProgressToken?: unknown): void {
    this.correlator.revokeIfKnownMcpCall(toolCallId, rawProgressToken)
  }

  settleDelegationCommit(nativeCallId: string, outcome: 'committed' | 'rollback'): void {
    this.correlator.settleDelegationCommit(nativeCallId, outcome)
  }

  observeAcpToolCall(entry: {
    toolCallId: string
    rawToolName: string
    status: string
    invalidStatus?: boolean | undefined
    args?: Record<string, unknown> | undefined
    argsFingerprint?: CompactArgsFingerprint | undefined
    invalidArgs?: boolean | undefined
    progressToken?: unknown
    disputedTokens?: readonly string[] | undefined
    invalidProgressToken?: boolean | undefined
    trajectoryId?: string | undefined
    stepIdx?: number | undefined
    rootEvidenceContradicted?: boolean | undefined
  }): AcpToolCallAdmissionResult {
    const authorized = this.isAuthorizedMcpToolCallName(entry.rawToolName)
    if (!authorized) {
      const tokens: string[] = [...(entry.disputedTokens ?? [])]
      if (entry.progressToken !== undefined) {
        const parsed = canonicalizeProgressToken(entry.progressToken)
        if (parsed && !tokens.includes(parsed.canonical)) {
          tokens.push(parsed.canonical)
        }
      }
      this.correlator.observeNonPactCall(entry.toolCallId, tokens)
      return 'already_retired'
    }
    return this.correlator.observeAcpToolCall({
      toolCallId: entry.toolCallId,
      toolName: authorized.tool,
      status: entry.status,
      ...(entry.invalidStatus !== undefined ? { invalidStatus: entry.invalidStatus } : {}),
      ...(entry.args !== undefined ? { args: entry.args } : {}),
      ...(entry.argsFingerprint !== undefined ? { argsFingerprint: entry.argsFingerprint } : {}),
      ...(entry.invalidArgs !== undefined ? { invalidArgs: entry.invalidArgs } : {}),
      ...(entry.progressToken !== undefined ? { progressToken: entry.progressToken } : {}),
      ...(entry.disputedTokens !== undefined ? { disputedTokens: entry.disputedTokens } : {}),
      ...(entry.invalidProgressToken !== undefined
        ? { invalidProgressToken: entry.invalidProgressToken }
        : {}),
      ...(entry.trajectoryId !== undefined ? { trajectoryId: entry.trajectoryId } : {}),
      ...(entry.stepIdx !== undefined ? { stepIdx: entry.stepIdx } : {}),
      ...(entry.rootEvidenceContradicted !== undefined
        ? { rootEvidenceContradicted: entry.rootEvidenceContradicted }
        : {}),
    })
  }

  promoteCompletedAcpToolCall(info: {
    toolCallId: string
    rawToolName: string
    progressToken?: unknown
    invalidProgressToken?: boolean | undefined
    args?: Record<string, unknown> | undefined
    argsFingerprint?: CompactArgsFingerprint | undefined
    trajectoryId?: string | undefined
    stepIdx?: number | undefined
    rootEvidenceContradicted?: boolean | undefined
    receivedAfterPromptReply?: boolean | undefined
  }): PromotedMcpOutcome | undefined {
    const authorized = this.isAuthorizedMcpToolCallName(info.rawToolName)
    if (!authorized) return undefined
    return this.correlator.promoteCompletedAcpToolCall({
      toolCallId: info.toolCallId,
      toolName: authorized.tool,
      ...(info.progressToken !== undefined ? { progressToken: info.progressToken } : {}),
      ...(info.invalidProgressToken !== undefined
        ? { invalidProgressToken: info.invalidProgressToken }
        : {}),
      ...(info.args !== undefined ? { args: info.args } : {}),
      ...(info.argsFingerprint !== undefined ? { argsFingerprint: info.argsFingerprint } : {}),
      ...(info.trajectoryId !== undefined ? { trajectoryId: info.trajectoryId } : {}),
      ...(info.stepIdx !== undefined ? { stepIdx: info.stepIdx } : {}),
      ...(info.rootEvidenceContradicted !== undefined
        ? { rootEvidenceContradicted: info.rootEvidenceContradicted }
        : {}),
      ...(info.receivedAfterPromptReply !== undefined
        ? { receivedAfterPromptReply: info.receivedAfterPromptReply }
        : {}),
    })
  }

  failAcpToolCall(info: {
    toolCallId: string
    rawToolName: string
    progressToken?: unknown
  }): void {
    const authorized = this.isAuthorizedMcpToolCallName(info.rawToolName)
    if (!authorized) return
    this.correlator.failAcpToolCall({
      toolCallId: info.toolCallId,
      toolName: authorized.tool,
      ...(info.progressToken !== undefined ? { progressToken: info.progressToken } : {}),
    })
  }

  formatToolUsageInstructions(): string {
    const contracts: string[] = []
    const prefix = `mcp_${this.serverName}_`
    if (this.allowedToolNames.has('read_collaboration_source')) {
      const sourceRefForm = '{ sourceReference: string, offset: integer }'
      const nativeRootForm =
        '{ context: "native-root-v1", source: "document"|"batch"|"root_batch"|"root_document"|"inputs"|"handoff_sources"|"cutoff"|"search"|"session_history", offset: integer, part?: "body"|"clarification_answer"|"comment"|"catalog"|"message"|"comments"|"terminal"|"conversation"|"images"|"image", ordinal?: integer, document?: object, batchId?: uuid, cutoffId?: uuid, originMessageId?: uuid, imageId?: uuid, revision?: integer, messageId?: uuid, commentId?: uuid, query?: string, limit?: integer }'
      const supportedForms: string[] = []
      if (this.sourceCapability.sourceReference) supportedForms.push(sourceRefForm)
      if (this.sourceCapability.nativeRoot) supportedForms.push(nativeRootForm)
      if (this.sourceCapability.explicitGrant)
        supportedForms.push(
          '{ runId: uuid, grant: uuid, source: "document"|"batch"|"inputs"|"handoff_sources"|"cutoff"|"search"|"session_history", offset: integer, document?: object, batchId?: uuid, cutoffId?: uuid, originMessageId?: uuid, imageId?: uuid, revision?: integer, ordinal?: integer, part?: "catalog"|"message"|"comments"|"terminal"|"conversation"|"images"|"image"|"comment", messageId?: uuid, commentId?: uuid, query?: string, limit?: integer }',
        )
      contracts.push(`${prefix}read_collaboration_source(${supportedForms.join(' | ')})`)
    }
    if (this.allowedToolNames.has(codeTrailTool.name))
      contracts.push(
        prefix +
          codeTrailTool.name +
          '({title, mode?: "explore"|"changes", scope?: "session"|"uncommitted"|"files", steps: [{title, body, filePath, startLine, endLine, viewMode?: "file"|"diff", anchorSnippet?}]})',
      )
    if (this.allowedToolNames.has('publish_session_title')) {
      contracts.push(`${prefix}publish_session_title({ title: string(1..120) })`)
    }
    if (this.allowedToolNames.has('submit_review')) {
      contracts.push(
        `${prefix}submit_review({ verdict: "accepted"|"changes_requested"|"needs_user"|"incomplete", questions?: [{ prompt: string, selection: "single"|"multiple", options?: [{ label: string, description?: string }] }], findings?: [{ severity: "critical"|"high"|"medium"|"low", blocking: boolean, title: string, body: string, recommendation?: string, confidence?: number, location?: { file: string, startLine: integer, endLine?: integer } }] })`,
      )
    }
    if (this.allowedToolNames.has('submit_input_result')) {
      contracts.push(
        `${prefix}submit_input_result({ outcome: "processed"|"needs_user"|"explanation_only", questions?: [{ prompt: string, selection: "single"|"multiple", options?: [{ label: string, description?: string }] }] })`,
      )
    }
    if (this.allowedToolNames.has('retain_current_plan')) {
      contracts.push(`${prefix}retain_current_plan({})`)
    }
    if (this.allowedToolNames.has('publish_plan')) {
      contracts.push(
        `${prefix}publish_plan({ text: string, offset?: integer, complete?: boolean })`,
      )
    }
    if (this.allowedToolNames.has('delegate_role')) {
      contracts.push(
        `${prefix}delegate_role({ roleSlug: string, goal: string, doneCriteria: string, brief?: string, deliveryMode?: "on_result" | "with_batch", resumeDelegationId?: uuid, contextRefs?: string[], suggestedPaths?: string[] })`,
      )
    }
    if (this.allowedToolNames.has('cancel_task'))
      contracts.push(
        `${prefix}list_active_tasks({cursor?})`,
        `${prefix}list_task_results({cursor?})`,
        `${prefix}read_task_result({taskId, resultRevision?, section?, offset?})`,
        `${prefix}cancel_task({taskId, executionVersion, reason})`,
      )
    if (this.allowedToolNames.has('save_pact_skill'))
      contracts.push(
        prefix + 'save_pact_skill({scope,name,content,expectedHash})',
        prefix + 'delete_pact_skill({scope,name,expectedHash})',
      )
    if (this.allowedToolNames.has('list_pact_skills'))
      contracts.push(
        prefix + 'list_pact_skills({scope?, offset?})',
        prefix + 'read_pact_skill({name, scope?, relativePath?})',
        prefix + 'check_pact_skill({name?, scope?, content?})',
      )
    if (this.allowedToolNames.has('list_sessions')) {
      contracts.push(
        `${prefix}list_sessions({ projectId?: uuid, includeArchived?: boolean, search?: string, limit?: integer(1..20) })`,
      )
    }
    if (this.allowedToolNames.has('read_session')) {
      contracts.push(
        `${prefix}read_session({ sessionId: uuid, limit?: integer(1..30), includePlan?: boolean })`,
      )
    }
    if (this.allowedToolNames.has('send_parent_message')) {
      contracts.push(
        prefix +
          'send_parent_message({ message: string(1..8000) }) — Relay a self-contained message to @Main only when the user requests it.',
      )
    }
    if (this.allowedToolNames.has('read_parent_session')) {
      contracts.push(
        `${prefix}read_parent_session({ afterSequence?: integer, limit?: integer(1..30), includePlan?: boolean })`,
      )
    }
    if (this.allowedToolNames.has('read_pact_logs')) {
      contracts.push(
        `${prefix}read_pact_logs({ sessionId?: uuid, runId?: uuid, agentId?: "claude"|"codex"|"agy", level?: "debug"|"info"|"warn"|"error", operation?: string, since?: iso8601, limit?: integer(1..100), includeRunFailures?: boolean })`,
      )
    }
    if (this.allowedToolNames.has('list_terminals')) {
      contracts.push(`${prefix}list_terminals({})`)
    }
    if (this.allowedToolNames.has('read_terminal')) {
      contracts.push(`${prefix}read_terminal({ terminalId: uuid, maxBytes?: integer(256..24576) })`)
    }
    if (this.allowedToolNames.has('enter_worktree'))
      contracts.push(
        `${prefix}enter_worktree({ branch_slug: string, base_ref?: string, dirty_mode?: "auto"|"copy"|"clean", summary?: string }) — ${enterWorktreeTool.description}`,
      )
    if (this.allowedToolNames.has('exit_worktree'))
      contracts.push(
        `${prefix}exit_worktree({ action?: "auto"|"keep"|"remove", discard_changes?: boolean, summary?: string }) — ${exitWorktreeTool.description}`,
      )
    if (this.allowedToolNames.has('create_session')) {
      contracts.push(
        `${prefix}create_session({ projectId?: uuid, title: string(1..160), initialPrompt?: string, useWorktree?: boolean, branchName?: string, baseRef?: string, groupId?: uuid, replyToCaller?: boolean })`,
      )
    }
    if (this.allowedToolNames.has('send_session_message')) {
      contracts.push(
        `${prefix}send_session_message({ targetSessionId: uuid, message: string(1..8000), delivery?: "auto"|"queue"|"steer", replyToCaller?: boolean })`,
      )
    }
    if (this.allowedToolNames.has('organize_session')) {
      contracts.push(
        `${prefix}organize_session({ sessionId?: uuid, title?: string(1..160), pinned?: boolean, groupId?: uuid|null })`,
      )
    }
    if (this.allowedToolNames.has('propose_lead_session_action')) {
      contracts.push(
        `${prefix}propose_lead_session_action({ actionKind: "create_session"|"send_session_message"|"organize_session", targetLabel: string(1..200), draftInstruction: string(1..2400), targetSessionId?: uuid, targetProjectId?: uuid, crossProject?: boolean })`,
      )
    }
    return `Registered Pact MCP tools on "${this.serverName}": ${contracts.join('; ')}. Call ONLY this turn's "${this.serverName}" MCP tools directly (either "${prefix}<tool>" or via call_mcp_tool with ServerName="${this.serverName}", ToolName="<tool>", and Arguments={...} using {} for zero-arg tools) using the contracts above (ignore any closed mcp_pact_* or pact_* tools from earlier turns); never call read_file on <appDataDir>/mcp paths or run shell commands to inspect MCP directories.`
  }

  isAuthorizedMcpToolCallName(rawToolName: string): { tool: string } | undefined {
    const underscorePrefix = `mcp_${this.serverName}_`
    const slashPrefix = `${this.serverName}/`
    const doubleUnderscorePrefix = `mcp__${this.serverName}__`
    const suffix = rawToolName.startsWith(underscorePrefix)
      ? rawToolName.slice(underscorePrefix.length)
      : rawToolName.startsWith(doubleUnderscorePrefix)
        ? rawToolName.slice(doubleUnderscorePrefix.length)
        : rawToolName.startsWith(slashPrefix)
          ? rawToolName.slice(slashPrefix.length)
          : undefined
    if (!suffix || !this.allowedToolNames.has(suffix)) return undefined
    return { tool: suffix }
  }

  async start(): Promise<{ type: 'http'; name: string; url: string; headers: never[] }> {
    const server = createServer((req, res) => {
      this.handleHttp(req, res)
    })
    server.headersTimeout = AGY_MCP_HEADERS_TIMEOUT_MS
    server.requestTimeout = AGY_MCP_REQUEST_TIMEOUT_MS
    server.keepAliveTimeout = 2_000
    server.on('connection', (socket) => {
      if (this.httpClosed || this.activeSockets.size >= AGY_MCP_MAX_CONCURRENT_SOCKETS) {
        socket.destroy()
        return
      }
      this.activeSockets.add(socket)
      socket.setTimeout(AGY_MCP_REQUEST_TIMEOUT_MS, () => {
        socket.destroy()
      })
      socket.once('close', () => {
        this.activeSockets.delete(socket)
      })
    })
    this.http = server
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      await this.close()
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Could not bind loopback Pact MCP server for Antigravity.',
        false,
      )
    }
    return {
      type: 'http',
      name: this.serverName,
      url: `http://127.0.0.1:${address.port}/${this.token}`,
      headers: [],
    }
  }

  async close(deadlineMs = AGY_MCP_CLOSE_TIMEOUT_MS): Promise<void> {
    this.httpClosed = true
    this.drains.close()
    this.sourceReadQueue.dispose('This Antigravity MCP server was closed.')
    for (const controller of this.activeHttpRequests.values()) {
      controller.abort()
    }
    this.activeHttpRequests.clear()
    this.correlator.close()
    const server = this.http
    this.http = undefined
    if (!server) return
    server.closeIdleConnections?.()
    for (const socket of this.activeSockets) {
      socket.destroy()
    }
    this.activeSockets.clear()
    server.closeAllConnections?.()
    await new Promise<void>((resolveClose) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolveClose()
      }
      const timer = setTimeout(
        () => {
          for (const socket of this.activeSockets) {
            socket.destroy()
          }
          this.activeSockets.clear()
          server.closeAllConnections?.()
          finish()
        },
        Math.max(50, deadlineMs),
      )
      timer.unref?.()
      server.close(() => finish())
    })
  }

  private handleHttp(request: import('node:http').IncomingMessage, response: ServerResponse): void {
    if (request.url !== `/${this.token}`) {
      response.writeHead(404).end()
      return
    }
    this.requests.handle(request, response, (rpc, settle) => {
      if (rpc.id === undefined) {
        try {
          if (rpc.method === 'notifications/cancelled' && isPlainObject(rpc.params)) {
            const rawCancelId = Reflect.get(rpc.params, 'requestId')
            if (typeof rawCancelId === 'string' || typeof rawCancelId === 'number') {
              const key = `${typeof rawCancelId}:${String(rawCancelId)}`
              this.activeHttpRequests.get(key)?.abort()
            }
          }
          endEmptyResponse(response, 202)
        } finally {
          settle()
        }
        return
      }
      void (async () => {
        const requestAbort = new AbortController()
        const requestKey = `${typeof rpc.id}:${String(rpc.id)}`
        this.activeHttpRequests.set(requestKey, requestAbort)
        const onResponseClose = (): void => {
          if (!response.writableEnded) requestAbort.abort()
        }
        response.once('close', onResponseClose)
        try {
          const result = await this.dispatchRpc(rpc, response, requestAbort.signal)
          this.replyJson(response, { jsonrpc: '2.0', id: rpc.id, result })
        } catch (error) {
          this.replyJson(response, {
            jsonrpc: '2.0',
            id: rpc.id,
            error: {
              code: -32_602,
              message: safeNativePermissionText(
                isPlainObject(rpc.params) && rpc.params.name === 'read_collaboration_source'
                  ? sourceToolFailure(error)
                  : error instanceof Error
                    ? error.message
                    : 'MCP tool invocation failed.',
                512,
              ),
            },
          })
        } finally {
          if (this.activeHttpRequests.get(requestKey) === requestAbort) {
            this.activeHttpRequests.delete(requestKey)
          }
          response.off('close', onResponseClose)
          settle()
        }
      })()
    })
  }

  private replyJson(response: ServerResponse, body: object): void {
    if (response.destroyed || response.writableEnded) return
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    response
      .writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(payload.byteLength),
      })
      .end(payload)
  }

  private async dispatchRpc(
    rpc: McpJsonRpcRequest,
    response: ServerResponse,
    requestSignal?: AbortSignal,
  ): Promise<object> {
    if (rpc.method === 'initialize') {
      return {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: this.serverName, version: '1.0.0' },
        instructions: this.formatToolUsageInstructions(),
      }
    }
    if (rpc.method === 'ping') {
      return {}
    }
    if (rpc.method === 'tools/list') {
      return { tools: this.describeTools() }
    }
    if (rpc.method === 'tools/call') {
      return this.callTool(rpc.params, rpc.id, response, requestSignal)
    }
    throw new Error(`Unsupported MCP method: ${rpc.method}`)
  }

  private buildSourceToolInputSchema(): object {
    const cap = this.sourceCapability
    if (cap.explicitGrant && cap.sourceReference)
      return (
        cap.nativeRoot ? codexCollaborationSourceWireReadSchema : collaborationSourceWireReadSchema
      ).toJSONSchema()
    if (cap.explicitGrant && !cap.nativeRoot) return collaborationSourceAnyReadSchema.toJSONSchema()
    const sourceRefOnlySchema: Record<string, unknown> = {
      type: 'object',
      properties: {
        sourceReference: { type: 'string', minLength: 1, maxLength: 2048 },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['sourceReference', 'offset'],
      additionalProperties: false,
    }
    if (cap.sourceReference && !cap.nativeRoot) {
      return sourceRefOnlySchema
    }
    if (cap.nativeRoot && !cap.sourceReference && !cap.explicitGrant) {
      return collaborationSourceNativeReadSchema.toJSONSchema()
    }
    const variants: object[] = []
    if (cap.sourceReference) variants.push(sourceRefOnlySchema)
    if (cap.nativeRoot) {
      const { $schema: _ignoredNativeSchema, ...nativeVariant } =
        collaborationSourceNativeReadSchema.toJSONSchema() as Record<string, unknown>
      variants.push(nativeVariant)
    }
    if (cap.explicitGrant) {
      const { $schema: _schema, ...grantVariant } = collaborationSourceAnyReadSchema.toJSONSchema()
      variants.push(grantVariant)
    }
    return { anyOf: variants }
  }

  private describeTools(): object[] {
    const tools: object[] = [
      codeTrailTool,
      ...taskToolCatalog,
      ...pactSkillToolCatalog,
      ...pactSkillWriteToolCatalog,
    ].filter((tool) => this.allowedToolNames.has(tool.name))
    if (this.allowedToolNames.has('read_collaboration_source')) {
      const inputSchema = this.buildSourceToolInputSchema()
      tools.push({
        name: 'read_collaboration_source',
        description: buildCollaborationSourceToolDescription(this.sourceCapability),
        inputSchema,
      })
    }
    if (this.allowedToolNames.has('publish_session_title')) {
      tools.push({
        name: 'publish_session_title',
        description:
          'Supply a concise title during this same root Turn; never starts another model or edits the project.',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string', minLength: 1, maxLength: 120 } },
          required: ['title'],
          additionalProperties: false,
        },
      })
    }
    if (this.allowedToolNames.has('submit_review')) {
      tools.push({
        name: 'submit_review',
        description:
          'Submit the current independent review conclusion before writing your final natural-language review report (do not write the report beforehand or repeat it). needs_user requires 1 to 3 explicit questions with selection ("single"|"multiple") and optional options ([{ label, description? }]); other verdicts must omit questions. Optionally include up to 24 concise prioritized structured findings (omit location for plan/architecture findings; keep total payload well under 64 KiB). Only the current root reviewer can submit; this never starts another turn or permits project edits.',
        inputSchema: collaborationReviewWireInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('submit_input_result')) {
      tools.push({
        name: 'submit_input_result',
        description: collaborationInputResultDescription,
        inputSchema: collaborationInputResultSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('retain_current_plan')) {
      tools.push({
        name: 'retain_current_plan',
        description:
          'Explicitly retain the existing frozen official plan when no plan text change is needed.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      })
    }
    if (this.allowedToolNames.has('publish_plan')) {
      tools.push({
        name: 'publish_plan',
        description:
          'Publish an updated Plan Markdown version in open collaboration mode (<= 48 KiB UTF-8 per chunk).',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            offset: { type: 'integer', minimum: 0 },
            complete: { type: 'boolean' },
          },
          required: ['text'],
          additionalProperties: false,
        },
      })
    }
    if (this.allowedToolNames.has('delegate_role')) {
      tools.push({
        name: 'delegate_role',
        description: buildDelegateRoleToolDescription(this.config.compactRoster),
        inputSchema: delegateRoleInputSchema.toJSONSchema({ io: 'input' }),
      })
    }
    if (this.allowedToolNames.has('list_sessions')) {
      tools.push({
        name: 'list_sessions',
        description:
          'List Pact root sessions with bounded metadata (omits permissionMode). Optional filters: projectId, includeArchived, search, limit (<= 20). Read-only.',
        inputSchema: listSessionsToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('read_session')) {
      tools.push({
        name: 'read_session',
        description:
          'Read a bounded excerpt of visible prose messages and optional latest official Plan from a Pact session (<= 64 KiB, tagged as untrusted data). Read-only.',
        inputSchema: readSessionToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('send_parent_message'))
      tools.push({
        name: 'send_parent_message',
        description: 'Send a self-contained message to the parent main chat only on user request.',
        inputSchema: sendParentMessageToolInputSchema.toJSONSchema(),
      })
    if (this.allowedToolNames.has('read_parent_session')) {
      tools.push({
        name: 'read_parent_session',
        description:
          'Read bounded incremental visible messages (and optional latest official Plan) from the current side chat’s parent main session (<= 64 KiB, defaults to messages after side-chat creation cutoff, tagged as untrusted data). Read-only.',
        inputSchema: readParentSessionToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('read_pact_logs')) {
      tools.push({
        name: 'read_pact_logs',
        description:
          'Read recent bounded structured Pact diagnostic log entries (newest first, <= 100 rows / <= 32 KiB) and sanitized run failure summaries. Read-only.',
        inputSchema: readPactLogsToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('list_terminals')) {
      tools.push({
        name: 'list_terminals',
        description:
          'List open terminals in the current Pact project (<= 8) with id, title, cwd, worktreeBranch, state, foregroundCommand, and exitCode. Read-only.',
        inputSchema: listTerminalsToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('read_terminal')) {
      tools.push({
        name: 'read_terminal',
        description:
          'Read the latest bounded ANSI-stripped tail output (<= 24 KiB, tagged as untrusted terminal data) of an open terminal in the current Pact project by terminalId. Use when an attached snapshot is truncated or a live terminal has newer output. Strictly read-only.',
        inputSchema: readTerminalToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('enter_worktree')) tools.push(enterWorktreeTool)
    if (this.allowedToolNames.has('exit_worktree')) tools.push(exitWorktreeTool)
    if (this.allowedToolNames.has('create_session')) {
      tools.push({
        name: 'create_session',
        description:
          'Create a new root Pact session in the background (optionally in another project, inside a Git worktree, with an initial starter prompt, or with replyToCaller for a read-only completion receipt). Permission mode is strictly clamped to no higher than the current session.',
        inputSchema: createSessionToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('send_session_message')) {
      tools.push({
        name: 'send_session_message',
        description:
          'Deliver a cross-session message to another existing active root Pact session Lead (defaults to delivery "auto": dispatches immediately when idle with per-turn permission clamping, live-steers compatible active turns, or queues for the next turn; coalesces up to 4 queued messages; optional replyToCaller for a read-only completion receipt; queued for user review only for pure read-only sources targeting writable sessions or active workflows). Max 3 sends per turn.',
        inputSchema: sendSessionMessageToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('organize_session')) {
      tools.push({
        name: 'organize_session',
        description:
          'Organize a root Pact session by updating its title, pinned state, or sidebar group membership. Max 3 calls per turn.',
        inputSchema: organizeSessionToolInputSchema.toJSONSchema(),
      })
    }
    if (this.allowedToolNames.has('propose_lead_session_action')) {
      tools.push({
        name: 'propose_lead_session_action',
        description:
          'Propose a transparent cross-session action (create_session, send_session_message, or organize_session) for the user to hand off to this session Lead with one click. Non-Lead user-direct roles only (max 1 per turn, <= 4 KiB).',
        inputSchema: proposeLeadSessionActionToolInputSchema.toJSONSchema(),
      })
    }
    return tools
  }

  private async loadHostIdentityWithinDeadline(deadlineAt: number, requestSignal?: AbortSignal) {
    if (!this.config.tryLoadHostTrajectoryId || requestSignal?.aborted || Date.now() >= deadlineAt)
      return undefined
    const limit = Promise.withResolvers<undefined>()
    const onAbort = () => limit.resolve(undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const armDeadline = (): void => {
      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) return limit.resolve(undefined)
      timer = setTimeout(armDeadline, remaining)
      timer.unref?.()
    }
    try {
      requestSignal?.addEventListener('abort', onAbort, { once: true })
      armDeadline()
      const lookup = Promise.resolve()
        .then(() => {
          const remainingMs = deadlineAt - Date.now()
          if (remainingMs <= 0 || requestSignal?.aborted) return undefined
          return this.config.tryLoadHostTrajectoryId?.(remainingMs)
        })
        .catch(() => undefined)
      return await Promise.race([lookup, limit.promise])
    } finally {
      clearTimeout(timer)
      requestSignal?.removeEventListener('abort', onAbort)
    }
  }

  private async verifyFourTupleRoot(
    toolName: string,
    rawArgs: unknown,
    meta: unknown,
    requestSignal?: AbortSignal,
  ): Promise<
    | {
        ok: true
        nativeSessionId: string
        progressToken: string
        ownerKey: string
        httpFingerprint: CompactArgsFingerprint
        checkRootProof: () => RootProofCheckResult
      }
    | { ok: false; error: string }
  > {
    const expectedSessionId = this.config.getNativeSessionId()
    const executorId = this.config.getExecutorId()
    const isCurrent = (): boolean =>
      toolName === 'read_collaboration_source'
        ? this.config.isSourceCurrent()
        : this.config.isRootCurrent()
    if (
      this.correlator.isClosed ||
      this.correlator.isRevoked ||
      !isCurrent() ||
      !expectedSessionId ||
      !executorId ||
      this.config.bindingGeneration <= 0 ||
      !this.config.runId
    ) {
      return { ok: false, error: 'This Pact tool capability belongs to a retired root turn.' }
    }
    if (!isPlainObject(meta)) {
      return { ok: false, error: 'Missing Antigravity MCP _meta root authentication.' }
    }
    const rootConvId = asString(meta['antigravity.google/root_conversation_id'])
    const rawLegacyRootConvId = Object.hasOwn(meta, 'root_conversation_id')
      ? meta.root_conversation_id
      : undefined
    const agyConvId = asString(meta['antigravity.google/conversation_id'])
    const rawLegacyConvId = Object.hasOwn(meta, 'conversation_id')
      ? meta.conversation_id
      : undefined
    if (
      !rootConvId ||
      rootConvId !== expectedSessionId ||
      (rawLegacyRootConvId !== undefined && rawLegacyRootConvId !== expectedSessionId)
    ) {
      return {
        ok: false,
        error: 'The MCP call root_conversation_id does not match the active Antigravity session.',
      }
    }
    if (
      !agyConvId ||
      agyConvId !== expectedSessionId ||
      (rawLegacyConvId !== undefined && rawLegacyConvId !== expectedSessionId)
    ) {
      return {
        ok: false,
        error: 'Delegated subagent conversations cannot invoke root-scoped Pact tools.',
      }
    }
    const parsedPt = parseRootProgressToken(meta.progressToken)
    if (!parsedPt) {
      return {
        ok: false,
        error:
          'Missing or invalid structured <trajectoryId>:<stepIdx> Antigravity MCP progressToken.',
      }
    }
    const canonicalPt = parsedPt.canonical
    const { trajectoryId, stepIdx } = parsedPt.structured

    const httpFingerprint = buildCompactArgsFingerprint(
      isPlainObject(rawArgs) ? rawArgs : {},
      false,
    )
    if (!httpFingerprint) {
      return {
        ok: false,
        error: 'Antigravity MCP arguments exceed structured correlation limits.',
      }
    }

    const inFlightAdmission = this.correlator.beginInFlightToken(canonicalPt, httpFingerprint)
    if (!inFlightAdmission.ok) {
      return inFlightAdmission
    }
    try {
      const deadlineAt = Date.now() + AGY_MCP_CORRELATION_WAIT_MS
      const hasProvenBoundary =
        this.config.getRootStepIdx() !== undefined ||
        this.correlator.minHostStepIdx !== undefined ||
        this.config.hasZeroTurnStepBoundary()
      if (
        this.correlator.pinnedTrajectory === undefined &&
        hasProvenBoundary &&
        this.correlator.canLazyPinStorageDb
      ) {
        const hostIdentity = await this.loadHostIdentityWithinDeadline(deadlineAt, requestSignal)
        if (this.correlator.isClosed || this.correlator.isRevoked || !isCurrent()) {
          return { ok: false, error: 'This Pact tool capability belongs to a retired root turn.' }
        }
        if (requestSignal?.aborted) return { ok: false, error: 'This MCP tool call was cancelled.' }
        if (hostIdentity && Date.now() < deadlineAt) {
          this.correlator.pinHostTrajectoryId(hostIdentity.trajectoryId, undefined)
        }
      }

      const checkRootProof = (): RootProofCheckResult => {
        const minStepIdx =
          this.config.getRootStepIdx() ??
          this.correlator.minHostStepIdx ??
          (this.config.hasZeroTurnStepBoundary() ? 0 : undefined)
        if (minStepIdx !== undefined && (!Number.isSafeInteger(stepIdx) || stepIdx < minStepIdx)) {
          return {
            kind: 'reject',
            error: 'Antigravity MCP progressToken precedes the active root Turn step boundary.',
          }
        }
        if (
          this.correlator.pinnedTrajectory !== undefined &&
          trajectoryId !== this.correlator.pinnedTrajectory
        ) {
          return {
            kind: 'reject',
            error:
              'Antigravity MCP progressToken does not match an ACP-authenticated root trajectory.',
          }
        }
        if (minStepIdx === undefined || this.correlator.pinnedTrajectory === undefined) {
          return 'wait'
        }
        return 'ok'
      }

      const claimed = await this.correlator.claimOrWaitForHttp(
        toolName,
        httpFingerprint,
        canonicalPt,
        isCurrent,
        checkRootProof,
        Math.max(0, deadlineAt - Date.now()),
      )
      if (!claimed.ok) {
        return claimed
      }
      return {
        ok: true,
        nativeSessionId: expectedSessionId,
        progressToken: canonicalPt,
        ownerKey: claimed.ownerKey,
        checkRootProof,
        httpFingerprint,
      }
    } finally {
      this.correlator.releaseInFlightToken(canonicalPt)
    }
  }

  private async callTool(
    params: unknown,
    id: McpJsonRpcRequest['id'],
    response: ServerResponse,
    requestSignal?: AbortSignal,
  ): Promise<object> {
    if (!isPlainObject(params) || typeof params.name !== 'string') {
      return this.toolError('Invalid MCP tool call parameters.')
    }
    const toolName = params.name
    if (!this.allowedToolNames.has(toolName)) {
      return this.toolError(`Tool ${toolName} is not authorized for this turn.`)
    }
    const rawArgs = params.arguments ?? {}
    const started = Date.now()
    const facts = toolName === 'read_collaboration_source' ? sourceFailureFacts(rawArgs) : undefined
    if (facts) facts.stage = 'native_root'
    if (requestSignal?.aborted) {
      return this.toolError('This MCP tool call was cancelled.')
    }
    const auth = await this.verifyFourTupleRoot(
      toolName,
      rawArgs,
      Reflect.get(params, '_meta'),
      requestSignal,
    )
    if (!auth.ok) {
      if (facts) reportSourceFailure(facts, this.config.runId, 'agy', started)
      return this.toolError(auth.error)
    }
    const rejectClaimedTool = (message: string, error?: unknown): object => {
      if (facts) reportSourceFailure(facts, this.config.runId, 'agy', started, error)
      this.correlator.consumeRejectedClaim(auth.progressToken)
      return this.toolError(message)
    }
    if (requestSignal?.aborted) {
      return rejectClaimedTool('This MCP tool call was cancelled before execution.')
    }
    const isCurrent = (): boolean =>
      toolName === 'read_collaboration_source'
        ? this.config.isSourceCurrent() && auth.checkRootProof() === 'ok'
        : this.config.isRootCurrent()
    const liveClaim = this.correlator.revalidateLiveClaim(
      auth.progressToken,
      toolName,
      auth.httpFingerprint,
      isCurrent,
    )
    if (!liveClaim.ok) {
      return rejectClaimedTool(liveClaim.error)
    }

    if (isTaskTool(toolName)) {
      if (
        !this.config.taskControl ||
        !this.isLeadRoot ||
        this.config.isSideChat ||
        !liveClaim.ownerKey.startsWith('call:') ||
        auth.checkRootProof() !== 'ok'
      )
        return rejectClaimedTool('Task control requires a verified main Lead call.')
      const callAbort = new AbortController()
      const signal = requestSignal
        ? AbortSignal.any([requestSignal, callAbort.signal])
        : callAbort.signal
      try {
        this.correlator.markTokenConsumedKeepCallAlive(auth.progressToken, liveClaim.ownerKey, () =>
          callAbort.abort(),
        )
        const result = await invokeTaskTool(
          this.config.taskControl,
          toolName,
          rawArgs,
          `agy:${liveClaim.ownerKey.slice(5)}`,
          signal,
        )
        if (
          signal.aborted ||
          !this.correlator.isOwnerCallAlive(liveClaim.ownerKey) ||
          auth.checkRootProof() !== 'ok' ||
          !isCurrent()
        )
          return this.toolError('Task control call is no longer current.')
        return result
      } finally {
        this.correlator.retireLiveCallOwner(liveClaim.ownerKey)
      }
    }
    if (facts) {
      if (!this.config.sourceGrant) {
        return rejectClaimedTool('No source capability is bound to this root.')
      }
      let releaseSourceSlot: (() => void) | undefined
      try {
        facts.stage = 'queue'
        const queued = Date.now()
        releaseSourceSlot = await this.sourceReadQueue.acquire(requestSignal)
        facts.queueWaitMs = Math.max(0, Date.now() - queued)
        facts.stage = 'native_current'
      } catch (error) {
        return rejectClaimedTool(sourceToolFailure(error), error)
      }
      try {
        if (requestSignal?.aborted || this.httpClosed || !this.config.isSourceCurrent()) {
          return rejectClaimedTool('This MCP tool call was cancelled before execution.')
        }
        const postWaitClaim = this.correlator.revalidateLiveClaim(
          auth.progressToken,
          toolName,
          auth.httpFingerprint,
          isCurrent,
        )
        if (!postWaitClaim.ok) {
          return rejectClaimedTool(postWaitClaim.error)
        }
        facts.stage = 'request_parse'
        const nativeReq = collaborationSourceNativeReadSchema.safeParse(rawArgs)
        if (nativeReq.success && !this.sourceCapability.nativeRoot) {
          return rejectClaimedTool(
            'Native-root source reads are not supported by this source reader.',
          )
        }
        const hasSourceRefArg = isPlainObject(rawArgs) && 'sourceReference' in rawArgs
        if (!nativeReq.success && hasSourceRefArg && !this.sourceCapability.sourceReference) {
          return rejectClaimedTool(
            'Source-reference reads are not supported by this source reader.',
          )
        }
        if (!nativeReq.success && !hasSourceRefArg && !this.sourceCapability.explicitGrant) {
          return rejectClaimedTool(
            'Explicit-grant source reads are not supported by this source reader.',
          )
        }
        if (!this.config.sourceReader)
          return rejectClaimedTool('No source reader is bound to this root.')
        facts.stage = 'page_read'
        facts.readerEntered = true
        const grant = this.config.sourceGrant,
          reader = this.config.sourceReader
        const executor = this.config.getExecutorId(),
          generation = this.config.bindingGeneration
        const read = readFrozenSourceTool(
          grant,
          rawArgs,
          reader,
          nativeReq.success
            ? { threadId: auth.nativeSessionId, turnId: this.config.runId }
            : undefined,
        )
        if (read.kind === 'image') releaseSourceSlot()
        return await resolveSourceToolResult(read, {
          drains: this.drains,
          id,
          agentId: 'agy',
          signal: requestSignal,
          response,
          started,
          facts,
          current: () =>
            !this.httpClosed &&
            grant === this.config.sourceGrant &&
            reader === this.config.sourceReader &&
            this.config.getNativeSessionId() === auth.nativeSessionId &&
            this.config.getExecutorId() === executor &&
            generation === this.config.bindingGeneration &&
            isCurrent() &&
            this.correlator.revalidateLiveClaim(
              auth.progressToken,
              toolName,
              auth.httpFingerprint,
              isCurrent,
            ).ok,
        })
      } catch (error) {
        return rejectClaimedTool(sourceToolFailure(error), error)
      } finally {
        releaseSourceSlot()
      }
    }

    if (toolName === codeTrailTool.name && this.config.codeTrail) {
      const prepared = await this.config.codeTrail.prepare(rawArgs, requestSignal)
      if (!prepared.ok) return rejectClaimedTool(prepared.error)
      if (requestSignal?.aborted || !isCurrent()) return rejectClaimedTool('Code Trail cancelled.')
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        { type: 'code_trail', trail: prepared.trail },
        isCurrent,
      )
      if (!staged.ok) return rejectClaimedTool(staged.error)
      return { content: [{ type: 'text', text: trailReceipt }] }
    }

    if (toolName === 'publish_session_title') {
      if (this.correlator.isTitleSlotTaken) {
        return rejectClaimedTool('A session title was already submitted in this turn.')
      }
      const parsed = sessionTitleInputSchema.safeParse(rawArgs)
      if (!parsed.success) {
        return rejectClaimedTool('Invalid Session title.')
      }
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        { type: 'title', title: parsed.data.title },
        isCurrent,
      )
      if (!staged.ok) {
        return rejectClaimedTool(staged.error)
      }
      return {
        content: [{ type: 'text', text: 'Title validated. Continue your substantive answer.' }],
      }
    }

    if (toolName === 'submit_review') {
      const task = this.config.workflow
      const authorization = this.config.authorization
      if (!task || !collaborationReviewMode(task, authorization)) {
        return rejectClaimedTool('This turn is not authorized to submit a review verdict.')
      }
      const parsed = admitCollaborationReviewInput(rawArgs)
      if (!parsed.ok) {
        return rejectClaimedTool(parsed.error)
      }
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        { type: 'review', observation: parsed.data },
        isCurrent,
      )
      if (!staged.ok) {
        return rejectClaimedTool(staged.error)
      }
      return {
        content: [
          {
            type: 'text',
            text: 'Verdict validated. Write your concise natural-language review report once in your final assistant response (do not repeat any report text already written) and end this root turn; Pact will bind it after normal completion.',
          },
        ],
      }
    }

    if (toolName === 'submit_input_result') {
      const task = this.config.workflow
      const authorization = this.config.authorization
      const parsed = collaborationInputResultSchema.safeParse(rawArgs)
      if (
        !task ||
        !parsed.success ||
        !collaborationInputOutcomeAllowed(task, authorization, parsed.data.outcome)
      ) {
        return rejectClaimedTool('This root is not authorized to submit that input result.')
      }
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        { type: 'input_result', observation: parsed.data },
        isCurrent,
      )
      if (!staged.ok) {
        return rejectClaimedTool(staged.error)
      }
      return { content: [{ type: 'text', text: collaborationInputResultReceiptText }] }
    }

    if (toolName === 'retain_current_plan') {
      if (
        !this.config.isPlanRetentionCurrent() ||
        !collaborationPlanRetentionInputSchema.safeParse(rawArgs).success
      ) {
        return rejectClaimedTool(
          'Plan retention is unavailable because the plan was modified or retention arguments were invalid.',
        )
      }
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        { type: 'retain_plan' },
        isCurrent,
      )
      if (!staged.ok) {
        return rejectClaimedTool(staged.error)
      }
      return { content: [{ type: 'text', text: collaborationPlanRetentionReceiptText }] }
    }

    if (toolName === 'publish_plan') {
      if (this.correlator.isOpenPlanFinalizedOrPendingFinal) {
        return rejectClaimedTool('A published Plan has already been finalized in this root turn.')
      }
      const parsed = collaborationPublishPlanInputSchema.safeParse(rawArgs)
      if (!parsed.success) {
        return rejectClaimedTool('Invalid publish_plan payload.')
      }
      const chunkBytes = Buffer.from(parsed.data.text, 'utf8')
      if (chunkBytes.byteLength > COLLABORATION_PLAN_CHUNK_BYTES) {
        return rejectClaimedTool('Plan chunk exceeds 48 KiB UTF-8 limit.')
      }
      const expectedOffset =
        this.correlator.confirmedPlanByteCount + this.correlator.pendingPlanBufferBytes()
      const offset = parsed.data.offset ?? 0
      if (offset !== expectedOffset) {
        return rejectClaimedTool(`Expected byte offset ${expectedOffset}, received ${offset}.`)
      }
      const nextTotalBytes = expectedOffset + chunkBytes.byteLength
      if (nextTotalBytes > COLLABORATION_PUBLISHED_PLAN_MAX_BYTES) {
        return rejectClaimedTool('Published Plan exceeds maximum byte capacity.')
      }
      const complete = parsed.data.complete ?? parsed.data.offset === undefined
      if (!complete && chunkBytes.byteLength === 0) {
        return rejectClaimedTool('Non-final Plan chunk cannot be empty.')
      }
      if (this.correlator.pendingPlanChunkCount >= 64) {
        return rejectClaimedTool('Too many pending Plan chunks in this turn.')
      }
      const chunkHasNonWhitespace = /\S/u.test(parsed.data.text)
      if (complete && !this.correlator.hasNonWhitespacePlanContent(chunkHasNonWhitespace)) {
        return rejectClaimedTool('Published Plan Markdown cannot be empty.')
      }
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        {
          type: 'publish_plan_chunk',
          offset,
          byteLength: chunkBytes.byteLength,
          complete,
        },
        isCurrent,
        { offset, bytes: chunkBytes, hasNonWhitespace: chunkHasNonWhitespace, complete },
      )
      if (!staged.ok) {
        return rejectClaimedTool(staged.error)
      }
      if (complete) {
        const candidateMarkdown = this.correlator.assembleCandidateOpenPlanMarkdown(staged.ownerKey)
        if (!candidateMarkdown) {
          this.correlator.rollbackFailedFinalOpenPlanIntent(staged.ownerKey, auth.progressToken)
          return this.toolError(
            'All preceding Plan chunks must complete before finalizing publish_plan.',
          )
        }
        if (typeof this.config.recordOpenPlanFinalIntent !== 'function') {
          this.correlator.rollbackFailedFinalOpenPlanIntent(staged.ownerKey, auth.progressToken)
          return this.toolError(
            'Open-mode plan publication requires a configured durable intent persistence callback.',
          )
        }
        const executionId = this.config.getExecutionId?.()
        const boundedCallKey = encodeBoundedOpenPlanCallKey(staged.ownerKey)
        const boundedProgressToken = encodeBoundedOpenPlanProgressToken(auth.progressToken)
        const nativePlanId = staged.ownerKey.startsWith('call:')
          ? buildBoundedNativePlanId(auth.nativeSessionId, staged.ownerKey.slice('call:'.length))
          : undefined
        try {
          const persisted = this.config.recordOpenPlanFinalIntent({
            ...(executionId ? { executionId } : {}),
            callKey: boundedCallKey,
            progressToken: boundedProgressToken,
            ...(nativePlanId ? { nativePlanId } : {}),
            candidateMarkdown,
          })
          if (persisted !== true) {
            throw new Error('Open-mode plan publish intent persistence was rejected.')
          }
        } catch (error) {
          this.correlator.rollbackFailedFinalOpenPlanIntent(staged.ownerKey, auth.progressToken)
          return this.toolError(
            safeNativePermissionText(
              error instanceof Error
                ? error.message
                : 'Failed to persist open-mode plan publish intent.',
              512,
            ),
          )
        }
      }
      return {
        content: [
          {
            type: 'text',
            text: complete
              ? 'Updated Plan staged. Pact will publish it once this root turn completes.'
              : `Accepted Plan chunk (${nextTotalBytes} bytes).`,
          },
        ],
      }
    }

    if (toolName === 'delegate_role') {
      if (
        !this.isLeadRoot ||
        this.config.isSideChat ||
        typeof this.config.validateDelegation !== 'function' ||
        typeof this.config.enqueueDelegation !== 'function'
      ) {
        return rejectClaimedTool('delegate_role is restricted to the active Lead root turn.')
      }
      const parsed = delegateRoleInputSchema.safeParse(rawArgs)
      if (!parsed.success) {
        return rejectClaimedTool(
          parsed.error.issues[0]?.message ?? 'Invalid delegate_role arguments.',
        )
      }
      const precheck = this.config.validateDelegation(parsed.data)
      if (!precheck.ok) {
        this.correlator.consumeRejectedClaim(auth.progressToken)
        return {
          content: [{ type: 'text', text: JSON.stringify(precheck) }],
          isError: true,
          structuredContent: { pactDelegation: precheck },
        }
      }
      // S3-F1: Never commit a SQLite delegation row during HTTP callTool. Stage the validated
      // payload in the correlator and enqueue ONLY when the matching ACP tool_call transitions
      // to `completed` with verified args/progressToken.
      const staged = this.correlator.stageOutcome(
        auth,
        toolName,
        {
          type: 'delegate_role',
          args: parsed.data,
          ...(precheck.capability ? { capability: precheck.capability } : {}),
          ...(precheck.resumeNativeSessionId
            ? { resumeNativeSessionId: precheck.resumeNativeSessionId }
            : {}),
        },
        isCurrent,
      )
      if (!staged.ok) {
        if (staged.delegationStageReason) {
          this.correlator.consumeRejectedClaim(auth.progressToken)
          const payload = formatStagedDelegationRejection(staged.delegationStageReason)
          return {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            isError: true,
            structuredContent: { pactDelegation: payload },
          }
        }
        return rejectClaimedTool(staged.error)
      }
      const receipt = {
        ok: true as const,
        status: 'staged_pending_completion' as const,
        targetRoleSlug: parsed.data.roleSlug,
        staged: true,
        ...(precheck.droppedPaths?.length ? { droppedPaths: precheck.droppedPaths } : {}),
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(receipt) }],
        isError: false,
        structuredContent: { pactDelegation: receipt },
      }
    }

    const skillRead = isPactSkillReadTool(toolName)
    if (
      skillRead ||
      toolName === 'read_parent_session' ||
      toolName === 'list_sessions' ||
      toolName === 'read_session' ||
      toolName === 'read_pact_logs' ||
      toolName === 'list_terminals' ||
      toolName === 'read_terminal'
    ) {
      const port = this.config.sessionControl
      const isParentRead = toolName === 'read_parent_session'
      if (skillRead) {
        if (
          !hasPactSkillTools(port) ||
          ((this.config.delegationId || (this.config.subagentDepth ?? 0) !== 0) &&
            !isDelegatedSkillTurn(this.serverTier, port, this.config))
        )
          return rejectClaimedTool('Skill tools require an authorized turn.')
      } else if (isParentRead) {
        if (
          !this.config.isSideChat ||
          (this.config.subagentDepth ?? 0) !== 0 ||
          Boolean(this.config.delegationId) ||
          port?.canReadParentSession !== true ||
          typeof port.readParentSession !== 'function'
        ) {
          return rejectClaimedTool(
            'read_parent_session is restricted to active side-chat root turns.',
          )
        }
      } else if (!port || this.config.isSideChat || Boolean(this.config.delegationId)) {
        return rejectClaimedTool(`${toolName} is restricted to the active main-session root turn.`)
      }
      const callAbort = new AbortController()
      const onReqAbort = (): void => callAbort.abort()
      if (requestSignal?.aborted) {
        return rejectClaimedTool(
          isParentRead
            ? 'This Pact parent session read call was cancelled.'
            : 'This Pact session inspection call was cancelled.',
        )
      }
      requestSignal?.addEventListener('abort', onReqAbort, { once: true })
      this.correlator.markTokenConsumedKeepCallAlive(auth.progressToken, liveClaim.ownerKey, () => {
        callAbort.abort()
      })
      try {
        const result = skillRead
          ? await invokePactSkillTool(port, toolName, rawArgs, callAbort.signal)
          : isParentRead
            ? await port.readParentSession!(rawArgs, callAbort.signal)
            : toolName === 'list_sessions'
              ? await port.listSessions(rawArgs, callAbort.signal)
              : toolName === 'read_session'
                ? await port.readSession(rawArgs, callAbort.signal)
                : toolName === 'read_pact_logs'
                  ? await port.readPactLogs(rawArgs, callAbort.signal)
                  : toolName === 'list_terminals'
                    ? await port.listTerminals(rawArgs, callAbort.signal)
                    : await port.readTerminal(rawArgs, callAbort.signal)
        if (
          callAbort.signal.aborted ||
          !this.correlator.isOwnerCallAlive(liveClaim.ownerKey) ||
          !isCurrent()
        ) {
          return this.toolError(
            isParentRead
              ? 'This Pact parent session read capability belongs to a cancelled or retired root turn.'
              : 'This Pact session inspection capability belongs to a cancelled or retired root turn.',
          )
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(result.ok ? {} : { isError: true }),
        }
      } finally {
        requestSignal?.removeEventListener('abort', onReqAbort)
        this.correlator.retireLiveCallOwner(liveClaim.ownerKey)
      }
    }

    if (
      isPactSkillWriteTool(toolName) ||
      toolName === 'enter_worktree' ||
      toolName === 'exit_worktree' ||
      toolName === 'create_session' ||
      toolName === 'send_session_message' ||
      toolName === 'send_parent_message' ||
      toolName === 'organize_session'
    ) {
      const port = this.config.sessionControl
      const parentSend = toolName === 'send_parent_message'
      const allowed = parentSend
        ? port?.canSendParentMessage && !!port.sendParentMessage
        : isPactSkillWriteTool(toolName)
          ? hasPactSkillWriteTools(port)
          : toolName === 'enter_worktree'
            ? canUseWorktree(port)
            : toolName === 'exit_worktree'
              ? canUseExitWorktree(port)
              : toolName === 'organize_session'
                ? Boolean(port?.canOrganize && typeof port.organizeSession === 'function')
                : Boolean(
                    port?.canCreateOrMessage &&
                    (toolName === 'create_session'
                      ? typeof port.createSession === 'function'
                      : typeof port.sendSessionMessage === 'function'),
                  )
      if (
        !port ||
        !allowed ||
        (parentSend
          ? !this.config.isSideChat || (this.config.subagentDepth ?? 0) !== 0
          : !this.isLeadRoot || this.config.isSideChat) ||
        Boolean(this.config.delegationId)
      ) {
        return rejectClaimedTool(`${toolName} is restricted to the active Lead root turn.`)
      }
      if (!liveClaim.ownerKey.startsWith('call:')) {
        return rejectClaimedTool(`${toolName} requires an ACP-authenticated root tool call.`)
      }
      const callAbort = new AbortController()
      const onReqAbort = (): void => callAbort.abort()
      if (requestSignal?.aborted) {
        return rejectClaimedTool(`This ${toolName} call was cancelled before execution.`)
      }
      requestSignal?.addEventListener('abort', onReqAbort, { once: true })
      const nativeCallId = `agy:${liveClaim.ownerKey.slice('call:'.length)}`
      this.correlator.markTokenConsumedKeepCallAlive(auth.progressToken, liveClaim.ownerKey, () => {
        callAbort.abort()
      })
      try {
        const result =
          toolName === 'send_parent_message'
            ? await port.sendParentMessage!(rawArgs, { nativeCallId, signal: callAbort.signal })
            : isPactSkillWriteTool(toolName)
              ? await invokeSkillProposal(port, toolName, rawArgs, nativeCallId, callAbort.signal)
              : toolName === 'enter_worktree'
                ? await port.enterWorktree!(rawArgs, { nativeCallId, signal: callAbort.signal })
                : toolName === 'exit_worktree'
                  ? await port.exitWorktree!(rawArgs, { nativeCallId, signal: callAbort.signal })
                  : toolName === 'create_session'
                    ? await port.createSession!(rawArgs, { nativeCallId, signal: callAbort.signal })
                    : toolName === 'send_session_message'
                      ? await port.sendSessionMessage!(rawArgs, {
                          nativeCallId,
                          signal: callAbort.signal,
                        })
                      : await port.organizeSession!(rawArgs, {
                          nativeCallId,
                          signal: callAbort.signal,
                        })
        if (
          callAbort.signal.aborted ||
          !this.correlator.isOwnerCallAlive(liveClaim.ownerKey) ||
          !isCurrent()
        ) {
          return this.toolError(
            'This Pact session control capability belongs to a cancelled or retired root turn.',
          )
        }
        if (!result.ok) {
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            isError: true,
          }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        }
      } finally {
        requestSignal?.removeEventListener('abort', onReqAbort)
        this.correlator.retireLiveCallOwner(liveClaim.ownerKey)
      }
    }

    if (toolName === 'propose_lead_session_action') {
      const port = this.config.sessionControl
      if (
        !port ||
        !port.canProposeLeadHandoff ||
        typeof port.proposeLeadSessionAction !== 'function' ||
        this.isLeadRoot ||
        this.config.isSideChat ||
        Boolean(this.config.delegationId)
      ) {
        return rejectClaimedTool(
          'propose_lead_session_action is restricted to user-direct non-Lead roles.',
        )
      }
      if (!liveClaim.ownerKey.startsWith('call:')) {
        return rejectClaimedTool(
          'propose_lead_session_action requires an ACP-authenticated root tool call.',
        )
      }
      const callAbort = new AbortController()
      const onReqAbort = (): void => callAbort.abort()
      if (requestSignal?.aborted) {
        return rejectClaimedTool('This propose_lead_session_action call was cancelled.')
      }
      requestSignal?.addEventListener('abort', onReqAbort, { once: true })
      const nativeCallId = `agy:${liveClaim.ownerKey.slice('call:'.length)}`
      this.correlator.markTokenConsumedKeepCallAlive(auth.progressToken, liveClaim.ownerKey, () => {
        callAbort.abort()
      })
      try {
        const result = await port.proposeLeadSessionAction(rawArgs, {
          nativeCallId,
          signal: callAbort.signal,
        })
        if (
          callAbort.signal.aborted ||
          !this.correlator.isOwnerCallAlive(liveClaim.ownerKey) ||
          !isCurrent()
        ) {
          return this.toolError(
            'This Pact session handoff capability belongs to a cancelled or retired root turn.',
          )
        }
        if (!result.ok) {
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            isError: true,
          }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        }
      } finally {
        requestSignal?.removeEventListener('abort', onReqAbort)
        this.correlator.retireLiveCallOwner(liveClaim.ownerKey)
      }
    }

    return rejectClaimedTool('Unsupported Pact MCP tool.')
  }

  private toolError(message: string): object {
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    }
  }
}
