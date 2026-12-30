import type { AgentCollaborationSourceReader, AgentRunInput } from '@pact/agent-runtime'
import type {
  CollaborationInputObservation,
  CollaborationTask,
  CollaborationTurnAuthorization,
  DelegateRoleInput,
  PactMcpServerName,
} from '@pact/contracts'

import { presentCodeTrailToolInputSchema, taskInputSchemas } from '@pact/contracts'
import {
  COLLABORATION_PLAN_CHUNK_BYTES,
  COLLABORATION_PUBLISHED_PLAN_MAX_BYTES,
  LEAD_ROLE_ID,
  LEAD_DELEGATION_MCP_INSTRUCTION,
  PACT_MCP_SERVER_NAMES,
  readParentSessionToolInputShape,
  admitCollaborationReviewInput,
  buildDelegateRoleToolDescription,
  collaborationInputOutcomeAllowed,
  collaborationInputResultSchema,
  collaborationPlanRetentionInputSchema,
  collaborationPublishPlanInputSchema,
  collaborationPublishPlanInputShape,
  collaborationReviewClaudeInputSchema,
  collaborationSourceAnyReadSchema,
  enterWorktreeToolInputShape,
  exitWorktreeToolInputShape,
  createSessionToolInputShape,
  delegateRoleInputSchema,
  delegateRoleInputShape,
  formatStagedDelegationRejection,
  listSessionsToolInputShape,
  listTerminalsToolInputShape,
  organizeSessionToolInputShape,
  proposeLeadSessionActionToolInputShape,
  readPactLogsToolInputShape,
  readSessionToolInputShape,
  readTerminalToolInputShape,
  sendParentMessageToolInputSchema,
  sendSessionMessageToolInputShape,
  sessionTitleInputSchema,
  sessionTitleInputShape,
} from '@pact/contracts'

import type { NativePermissionWait } from '../native-permission-wait'

import { codeTrailTool, trailPortFor, trailReceipt } from '../code-trail-mcp'
import {
  collaborationInputResultDescription,
  collaborationInputResultReceiptText,
  collaborationPlanRetentionReceiptText,
  collaborationSourceToolDescription,
} from '../collaboration-prompt'
import {
  canUseWorktree,
  enterWorktreeTool,
  invokeEnterWorktree,
  canUseExitWorktree,
  exitWorktreeTool,
  invokeExitWorktree,
} from '../enter-worktree-mcp'
import {
  readFrozenSourceTool,
  reportSourceFailure,
  sourceFailureFacts,
  sourceToolFailure,
} from '../frozen-source-reader'
import {
  isDelegatedSkillTurn,
  hasPactSkillTools,
  isSkillReviewTier,
  invokePactSkillTool,
  invokeSkillProposal,
  hasPactSkillWriteTools,
  pactSkillWriteToolCatalog,
  pactSkillToolCatalog,
  pactSkillInputs,
} from '../pact-skills/skill-mcp'
import { BoundedSourceReadQueue } from '../source-read-queue'
import { resolveSourceToolResult, SourceResponseDrains } from '../source-tool-result'
import { invokeTaskTool, taskToolCatalog } from '../task-control-mcp'
import { isWakeTaskRead } from './live-session'
import { claudeTurnInstructions } from './permissions-and-settings'
import { claudeMcpTools } from './sdk'

interface ClaudeOpenPlanPublishState {
  chunks: Buffer[]
  byteLength: number
  completedMarkdown?: string
}

export interface ClaudeTurnMcpServerParams {
  readonly successorBarrier?: (signal?: AbortSignal) => Promise<void> | undefined
  readonly serverName: PactMcpServerName
  readonly input: AgentRunInput
  readonly getInput?: (() => AgentRunInput) | undefined
  readonly workflow: CollaborationTask | undefined
  readonly authorization: CollaborationTurnAuthorization | undefined
  readonly hasSourceReader: boolean
  readonly sourceReader: AgentCollaborationSourceReader | undefined
  readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined
  readonly getSourceReader?: (() => AgentCollaborationSourceReader | undefined) | undefined
  readonly getSourceGrant?:
    | (() => { runId: string; grant: string; active: boolean } | undefined)
    | undefined
  readonly queueDisposeSignal?: AbortSignal | undefined
  readonly nativeInputResult: boolean
  readonly nativeReview: boolean
  readonly nativeOpenPlanPublish: boolean
  readonly nativeRetention: boolean
  readonly leadReadOnly?: boolean | undefined
  readonly delegateRoleAllowed: boolean
  readonly sessionControlEnterWorktreeAllowed?: boolean | undefined
  readonly sessionControlExitWorktreeAllowed?: boolean | undefined
  readonly sessionControlReadAllowed?: boolean | undefined
  readonly sessionControlReadParentAllowed?: boolean | undefined
  readonly sessionControlSendParentAllowed?: boolean | undefined
  readonly sessionControlCreateOrMessageAllowed?: boolean | undefined
  readonly sessionControlOrganizeAllowed?: boolean | undefined
  readonly sessionControlProposeLeadHandoffAllowed?: boolean | undefined
  readonly consumeAdmittedSessionControlCall?:
    | ((toolUseId: string | undefined, toolName: string, rawInput: unknown) => string | undefined)
    | undefined
  readonly sessionControlSignal?: AbortSignal | undefined
  readonly getWakeTaskControlSignal?: (() => AbortSignal | undefined) | undefined
  readonly getSessionControlSignal?: (() => AbortSignal | undefined) | undefined
  readonly openPlanPublish: ClaudeOpenPlanPublishState
  readonly permissionWait: NativePermissionWait
  readonly isPermissionWaiting?: (() => boolean) | undefined
  readonly isRetired: () => boolean
  readonly isPostTerminalWakeDelegationAllowed?: (() => boolean) | undefined
  readonly consumeAdmittedWakeDelegationCall?:
    | ((toolUseId: string | undefined, args: DelegateRoleInput) => string | undefined)
    | undefined
  readonly canRetainPlan: () => boolean
  readonly isDelegationSlotTaken?: (capability?: 'read_only' | 'write') => boolean
  readonly stageValidatedDelegation?: (
    args: DelegateRoleInput,
    toolUseId?: string,
    capability?: 'read_only' | 'write',
    resumeNativeSessionId?: string,
  ) => import('./plan-capture-coordinator').StageDelegationResult
  readonly recordRejectedDelegationCall?: (toolUseId?: string, args?: DelegateRoleInput) => void
  readonly recordValidatedInputResult?: (
    outcome: CollaborationInputObservation,
    toolUseId?: string,
  ) => void
  readonly stageOpenPlanChunk?: (
    raw: unknown,
    toolUseId?: string,
  ) =>
    | { readonly ok: true; readonly final: boolean; readonly byteLength: number }
    | { readonly ok: false; readonly error: string }
}

function extractClaudeToolUseId(extra: unknown): string | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const meta = Reflect.get(extra, '_meta')
  if (meta && typeof meta === 'object') {
    const namespacedId = Reflect.get(meta, 'claudecode/toolUseId')
    if (typeof namespacedId === 'string' && namespacedId.trim().length > 0) {
      return namespacedId.length <= 200 ? namespacedId.trim() : undefined
    }
  }
  const toolUseId = Reflect.get(extra, 'toolUseId')
  if (typeof toolUseId === 'string' && toolUseId.trim().length > 0) {
    return toolUseId.length <= 200 ? toolUseId.trim() : undefined
  }
  if (meta && typeof meta === 'object') {
    const metaToolUseId = Reflect.get(meta, 'toolUseId')
    if (typeof metaToolUseId === 'string' && metaToolUseId.trim().length > 0) {
      return metaToolUseId.length <= 200 ? metaToolUseId.trim() : undefined
    }
  }
  return undefined
}

function extractClaudeToolSignal(extra: unknown): AbortSignal | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const rawSignal = Reflect.get(extra, 'signal')
  return rawSignal instanceof AbortSignal ? rawSignal : undefined
}

const trailFailure = (text: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text }],
})

function delegationToolResult(payload: Record<string, unknown>, isError: boolean) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError,
    structuredContent: { pactDelegation: payload },
  }
}

/**
 * Builds the capability-scoped per-run in-process Claude SDK MCP server (`pact_lead` vs
 * `pact_specialist_review` / `pact_specialist_source`).
 * `delegate_role` is physically registered and callable ONLY on `pact_lead` for Lead root turns.
 */
export function createClaudeTurnMcpServer(params: ClaudeTurnMcpServerParams) {
  const { createSdkMcpServer, tool: sdkTool } = claudeMcpTools()
  const tool: typeof sdkTool = (name, description, schema, handler, options) =>
    sdkTool(
      name,
      description,
      schema,
      async (args, extra) => {
        const wait = params.successorBarrier?.(extractClaudeToolSignal(extra))
        if (wait) await wait
        return handler(args, extra)
      },
      options,
    )
  const {
    serverName,
    input,
    workflow,
    authorization,
    hasSourceReader,
    sourceReader,
    sourceGrant,
    getSourceReader,
    getSourceGrant,
    queueDisposeSignal,
    nativeInputResult,
    nativeReview,
    nativeOpenPlanPublish,
    nativeRetention,
    leadReadOnly,
    delegateRoleAllowed,
    sessionControlReadAllowed,
    sessionControlReadParentAllowed,
    sessionControlSendParentAllowed,
    sessionControlCreateOrMessageAllowed,
    sessionControlOrganizeAllowed,
    sessionControlProposeLeadHandoffAllowed,
    consumeAdmittedSessionControlCall,
    sessionControlSignal,
    getSessionControlSignal,
    getWakeTaskControlSignal,
    getInput,
    openPlanPublish,
    permissionWait,
    isPermissionWaiting,
    isRetired,
    isPostTerminalWakeDelegationAllowed,
    consumeAdmittedWakeDelegationCall,
    canRetainPlan,
    stageValidatedDelegation,
    recordRejectedDelegationCall,
    recordValidatedInputResult,
    stageOpenPlanChunk,
  } = params
  const currentInput = (): AgentRunInput => getInput?.() ?? input
  const isWaitingPermission = (): boolean => isPermissionWaiting?.() ?? permissionWait.waiting
  const mergeSessionControlSignal = (
    extra: unknown,
    activeControlSignal = getSessionControlSignal?.() ?? sessionControlSignal,
  ): AbortSignal | undefined => {
    const toolSignal = extractClaudeToolSignal(extra)
    if (toolSignal && activeControlSignal) {
      return AbortSignal.any([toolSignal, activeControlSignal])
    }
    return toolSignal ?? activeControlSignal
  }

  const leadRoot = (turn: AgentRunInput) =>
    serverName === PACT_MCP_SERVER_NAMES.lead &&
    (turn.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    (turn.subagentDepth ?? 0) === 0 &&
    !turn.delegationId
  // A warm server can outlive the turn that registered these tools.
  const taskControlFor = (turn: AgentRunInput) =>
    leadRoot(turn) &&
    !turn.isSideChat &&
    (!turn.runPurpose || turn.runPurpose === 'ordinary') &&
    !turn.promptEnvelope.collaboration &&
    !turn.promptEnvelope.collaborationAuthorization
      ? turn.host?.taskControl
      : undefined
  const isLeadRoot = leadRoot(input)
  const isMainLeadRoot = isLeadRoot && !input.isSideChat
  const isDirectSpecialist =
    serverName === PACT_MCP_SERVER_NAMES.specialistDirect &&
    (input.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID &&
    (input.subagentDepth ?? 0) === 0 &&
    !input.delegationId &&
    !input.isSideChat
  const allowDelegateRole =
    isMainLeadRoot &&
    delegateRoleAllowed &&
    typeof input.host?.workflow?.validateDelegation === 'function' &&
    typeof input.host?.workflow?.enqueueDelegation === 'function' &&
    typeof stageValidatedDelegation === 'function'
  const allowSessionControlRead = Boolean(
    sessionControlReadAllowed &&
    (isDelegatedSkillTurn(serverName, input.host?.sessionControl, input) ||
      isMainLeadRoot ||
      isDirectSpecialist ||
      (!input.isSideChat &&
        !input.delegationId &&
        (input.subagentDepth ?? 0) === 0 &&
        isSkillReviewTier(serverName, input.host?.sessionControl))) &&
    input.host?.sessionControl &&
    typeof consumeAdmittedSessionControlCall === 'function',
  )
  const allowSessionControlReadParent = Boolean(
    sessionControlReadParentAllowed &&
    input.isSideChat &&
    !input.delegationId &&
    (input.subagentDepth ?? 0) === 0 &&
    (serverName === PACT_MCP_SERVER_NAMES.lead ||
      serverName === PACT_MCP_SERVER_NAMES.specialistSource ||
      serverName === PACT_MCP_SERVER_NAMES.specialistDirect) &&
    input.host?.sessionControl?.canReadParentSession === true &&
    typeof input.host?.sessionControl?.readParentSession === 'function' &&
    typeof consumeAdmittedSessionControlCall === 'function',
  )
  const allowSessionControlSendParent = Boolean(
    sessionControlSendParentAllowed &&
    input.isSideChat &&
    !input.delegationId &&
    (input.subagentDepth ?? 0) === 0 &&
    (serverName === PACT_MCP_SERVER_NAMES.lead ||
      serverName === PACT_MCP_SERVER_NAMES.specialistDirect) &&
    input.host?.sessionControl?.canSendParentMessage &&
    input.host.sessionControl.sendParentMessage &&
    consumeAdmittedSessionControlCall,
  )
  const allowSessionControlCreateOrMessage = Boolean(
    sessionControlCreateOrMessageAllowed &&
    isMainLeadRoot &&
    input.host?.sessionControl?.canCreateOrMessage === true &&
    typeof input.host?.sessionControl?.createSession === 'function' &&
    typeof input.host?.sessionControl?.sendSessionMessage === 'function' &&
    typeof consumeAdmittedSessionControlCall === 'function',
  )
  const allowSessionControlOrganize = Boolean(
    sessionControlOrganizeAllowed &&
    isMainLeadRoot &&
    input.host?.sessionControl?.canOrganize === true &&
    typeof input.host?.sessionControl?.organizeSession === 'function' &&
    typeof consumeAdmittedSessionControlCall === 'function',
  )
  const allowSessionControlProposeLeadHandoff = Boolean(
    sessionControlProposeLeadHandoffAllowed &&
    isDirectSpecialist &&
    input.host?.sessionControl?.canProposeLeadHandoff === true &&
    typeof input.host?.sessionControl?.proposeLeadSessionAction === 'function' &&
    typeof consumeAdmittedSessionControlCall === 'function',
  )
  const allowReviewTool =
    nativeReview &&
    (serverName === PACT_MCP_SERVER_NAMES.lead ||
      serverName === PACT_MCP_SERVER_NAMES.specialistReview)
  const allowInputResultTool =
    nativeInputResult && (isLeadRoot || serverName === PACT_MCP_SERVER_NAMES.specialistReview)

  const peerServer = createSdkMcpServer({
    name: serverName,
    version: '1.0.0',
    timeout: 10_000,
    instructions:
      claudeTurnInstructions(
        workflow,
        authorization,
        hasSourceReader,
        Boolean(leadReadOnly),
        allowDelegateRole,
      ) ??
      (allowDelegateRole
        ? LEAD_DELEGATION_MCP_INSTRUCTION
        : 'Complete the current user request directly.'),
    tools: [
      ...(isMainLeadRoot && trailPortFor(input) && consumeAdmittedSessionControlCall
        ? [
            tool(
              codeTrailTool.name,
              codeTrailTool.description,
              presentCodeTrailToolInputSchema.shape,
              async (raw, extra) => {
                const port = trailPortFor(currentInput())
                if (!port || isRetired())
                  return trailFailure('Code Trail requires the active Lead turn.')
                const callId = consumeAdmittedSessionControlCall(
                  extractClaudeToolUseId(extra),
                  codeTrailTool.name,
                  raw,
                )
                if (!callId)
                  return trailFailure('Code Trail was not admitted by the current Claude turn.')
                const signal = mergeSessionControlSignal(extra)
                const staged = await port.stage(callId, raw, signal)
                if (!staged.ok) return trailFailure(staged.error)
                if (isRetired() || signal?.aborted || trailPortFor(currentInput()) !== port) {
                  port.settle(callId, false, staged.token)
                  return trailFailure('Code Trail cancelled.')
                }
                return { content: [{ type: 'text' as const, text: trailReceipt }] }
              },
              { annotations: codeTrailTool.annotations, alwaysLoad: true },
            ),
          ]
        : []),
      ...(!workflow && !authorization && taskControlFor(input) && consumeAdmittedSessionControlCall
        ? taskToolCatalog.map(({ name, description, annotations }) =>
            tool(
              name,
              description,
              taskInputSchemas[name].shape,
              async (raw, extra) => {
                const callId = extractClaudeToolUseId(extra)
                const turn = currentInput()
                const retired = isRetired()
                const wakeSignal =
                  retired && isWakeTaskRead(name) ? getWakeTaskControlSignal?.() : undefined
                const signal = mergeSessionControlSignal(extra, wakeSignal)
                const admitted =
                  callId && (!retired || wakeSignal) && !signal?.aborted
                    ? consumeAdmittedSessionControlCall(callId, name, raw)
                    : undefined
                const denied = () => invokeTaskTool(undefined, name, raw, undefined)
                if (!admitted) return denied()
                const result = await invokeTaskTool(
                  taskControlFor(turn),
                  name,
                  raw,
                  `claude:${admitted}`,
                  signal,
                )
                // This MCP server survives handoff. Never publish a retired owner's result.
                if (
                  signal?.aborted ||
                  currentInput() !== turn ||
                  (retired
                    ? !wakeSignal || getWakeTaskControlSignal?.() !== wakeSignal
                    : isRetired())
                ) {
                  return denied()
                }
                return result
              },
              { annotations, alwaysLoad: true },
            ),
          )
        : []),
      ...(allowInputResultTool
        ? [
            tool(
              'submit_input_result',
              collaborationInputResultDescription,
              collaborationInputResultSchema.shape,
              async (raw, extra) => {
                if (isRetired()) throw new Error('This input result belongs to a retired root.')
                const result = collaborationInputResultSchema.parse(raw)
                if (
                  !workflow ||
                  !collaborationInputOutcomeAllowed(workflow, authorization, result.outcome)
                )
                  throw new Error('This root is not authorized to submit that input result.')
                recordValidatedInputResult?.(result, extractClaudeToolUseId(extra))
                return {
                  content: [
                    {
                      type: 'text' as const,
                      text: collaborationInputResultReceiptText,
                    },
                  ],
                }
              },
              {
                alwaysLoad: true,
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...((input.subagentDepth ?? 0) === 0 && input.promptEnvelope.requestSessionTitle
        ? [
            tool(
              'publish_session_title',
              'Supply a concise title during this same root Turn; never starts another model or edits the project.',
              sessionTitleInputShape,
              async (raw) => {
                const parsed = sessionTitleInputSchema.safeParse(raw)
                return {
                  content: [
                    {
                      type: 'text',
                      text: parsed.success
                        ? 'Title validated. Continue your substantive answer.'
                        : 'Invalid Session title.',
                    },
                  ],
                  isError: !parsed.success,
                }
              },
              {
                alwaysLoad: true,
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(isLeadRoot && nativeOpenPlanPublish
        ? [
            tool(
              'publish_plan',
              'Publish an updated Plan Markdown version in open collaboration mode. Pass text (<= 48 KiB UTF-8 per call), optional byte offset, and complete=true on the final chunk (or omit complete/offset to send a small plan in one call). Only use when revising or updating the Plan itself.',
              collaborationPublishPlanInputShape,
              async (raw, extra) => {
                if (isRetired() || permissionWait.waiting) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: 'Publishing a Plan update is currently unavailable.',
                      },
                    ],
                    isError: true,
                  }
                }
                if (stageOpenPlanChunk) {
                  const staged = stageOpenPlanChunk(raw, extractClaudeToolUseId(extra))
                  if (!staged.ok) {
                    return {
                      content: [{ type: 'text' as const, text: staged.error }],
                      isError: true,
                    }
                  }
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: staged.final
                          ? 'Plan accepted. Finish your root turn normally so Pact records the new Plan version.'
                          : `Plan chunk recorded (${staged.byteLength} bytes). Continue with the next byte offset.`,
                      },
                    ],
                  }
                }
                if (openPlanPublish.completedMarkdown !== undefined) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: 'A published Plan has already been finalized in this root turn.',
                      },
                    ],
                    isError: true,
                  }
                }
                const parsed = collaborationPublishPlanInputSchema.safeParse(raw)
                if (!parsed.success) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: parsed.error.issues[0]?.message ?? 'Invalid publish_plan arguments.',
                      },
                    ],
                    isError: true,
                  }
                }
                const expectedOffset = openPlanPublish.byteLength
                const offset = parsed.data.offset ?? expectedOffset
                if (offset !== expectedOffset) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: `Expected Plan byte offset ${expectedOffset}, got ${offset}.`,
                      },
                    ],
                    isError: true,
                  }
                }
                const chunk = Buffer.from(parsed.data.text, 'utf8')
                const nextByteLength = openPlanPublish.byteLength + chunk.byteLength
                if (chunk.byteLength > COLLABORATION_PLAN_CHUNK_BYTES) {
                  return {
                    content: [{ type: 'text' as const, text: 'Plan chunk exceeds 48 KiB.' }],
                    isError: true,
                  }
                }
                if (nextByteLength > COLLABORATION_PUBLISHED_PLAN_MAX_BYTES) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: 'Published Plan exceeds the 2 MiB size limit.',
                      },
                    ],
                    isError: true,
                  }
                }
                const final = parsed.data.complete ?? true
                openPlanPublish.chunks.push(chunk)
                openPlanPublish.byteLength = nextByteLength
                if (final) {
                  const markdown = Buffer.concat(openPlanPublish.chunks).toString('utf8')
                  if (!markdown.trim()) {
                    openPlanPublish.chunks.pop()
                    openPlanPublish.byteLength = expectedOffset
                    return {
                      content: [{ type: 'text' as const, text: 'Provide non-empty plan text.' }],
                      isError: true,
                    }
                  }
                  openPlanPublish.completedMarkdown = markdown
                  openPlanPublish.chunks = []
                }
                return {
                  content: [
                    {
                      type: 'text' as const,
                      text: final
                        ? 'Plan accepted. Finish your root turn normally so Pact records the new Plan version.'
                        : `Plan chunk recorded (${openPlanPublish.byteLength} bytes). Continue with the next byte offset.`,
                    },
                  ],
                }
              },
              {
                alwaysLoad: true,
                annotations: {
                  readOnlyHint: false,
                  destructiveHint: false,
                  idempotentHint: false,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(allowDelegateRole
        ? [
            tool(
              'delegate_role',
              buildDelegateRoleToolDescription(input.promptEnvelope.compactRoster),
              delegateRoleInputShape,
              async (raw, extra) => {
                if (isRetired()) {
                  const wakeEnqueue = currentInput().host?.workflow?.enqueueWakeDelegation
                  if (
                    isMainLeadRoot &&
                    delegateRoleAllowed &&
                    !isWaitingPermission() &&
                    isPostTerminalWakeDelegationAllowed?.() === true &&
                    typeof wakeEnqueue === 'function' &&
                    typeof consumeAdmittedWakeDelegationCall === 'function'
                  ) {
                    const parsedWake = delegateRoleInputSchema.safeParse(raw)
                    if (!parsedWake.success) {
                      return delegationToolResult(
                        {
                          ok: false,
                          code: 'invalid_arguments',
                          message:
                            parsedWake.error.issues[0]?.message ??
                            'Invalid delegate_role arguments.',
                          nextStep:
                            'Provide a valid active roleSlug, concise goal, and verifiable doneCriteria.',
                        },
                        true,
                      )
                    }
                    const admittedId = consumeAdmittedWakeDelegationCall(
                      extractClaudeToolUseId(extra),
                      parsedWake.data,
                    )
                    if (!admittedId || !isPostTerminalWakeDelegationAllowed?.()) {
                      return delegationToolResult(
                        {
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This background wake delegate_role call was not admitted by the active Lead root turn.',
                          nextStep: 'Finish this wake notification without delegating.',
                        },
                        true,
                      )
                    }
                    const enqueued = await wakeEnqueue({
                      nativeCallId: `claude:wake:${admittedId.slice(0, 190)}`,
                      ...parsedWake.data,
                    })
                    if (!enqueued.ok) {
                      return delegationToolResult({ ...enqueued }, true)
                    }
                    return delegationToolResult(
                      {
                        ok: true,
                        status: 'staged_pending_completion',
                        delegationId: enqueued.delegationId,
                        targetRoleSlug: enqueued.targetRoleSlug,
                        staged: true,
                        ...(enqueued.droppedPaths?.length
                          ? { droppedPaths: enqueued.droppedPaths }
                          : {}),
                      },
                      false,
                    )
                  }
                  return delegationToolResult(
                    {
                      ok: false,
                      code: 'unauthorized_caller',
                      message: 'delegate_role is unavailable for this turn.',
                      nextStep: 'Finish this turn directly without delegating.',
                    },
                    true,
                  )
                }
                const activeWorkflow = currentInput().host?.workflow
                if (
                  !isLeadRoot ||
                  isWaitingPermission() ||
                  typeof activeWorkflow?.validateDelegation !== 'function' ||
                  typeof activeWorkflow?.enqueueDelegation !== 'function' ||
                  typeof stageValidatedDelegation !== 'function'
                ) {
                  return delegationToolResult(
                    {
                      ok: false,
                      code: 'unauthorized_caller',
                      message: 'delegate_role is unavailable for this turn.',
                      nextStep: 'Finish this turn directly without delegating.',
                    },
                    true,
                  )
                }
                const parsed = delegateRoleInputSchema.safeParse(raw)
                if (!parsed.success) {
                  recordRejectedDelegationCall?.(extractClaudeToolUseId(extra))
                  return delegationToolResult(
                    {
                      ok: false,
                      code: 'invalid_arguments',
                      message:
                        parsed.error.issues[0]?.message ?? 'Invalid delegate_role arguments.',
                      nextStep:
                        'Provide a valid active roleSlug, concise goal, and verifiable doneCriteria.',
                    },
                    true,
                  )
                }
                // R6-F2: Validate read-only during MCP execution and stage; only commit to SQLite
                // once Claude emits the matching non-error root `tool_result` frame.
                const precheck = activeWorkflow.validateDelegation(parsed.data)
                const toolUseId = extractClaudeToolUseId(extra)
                if (!precheck.ok) {
                  recordRejectedDelegationCall?.(toolUseId, parsed.data)
                  return delegationToolResult({ ...precheck }, true)
                }
                const roleCapability = precheck.capability ?? 'read_only'
                const staged = stageValidatedDelegation(
                  parsed.data,
                  toolUseId,
                  roleCapability,
                  precheck.resumeNativeSessionId,
                )
                if (!staged.ok) {
                  recordRejectedDelegationCall?.(toolUseId, parsed.data)
                  return delegationToolResult(formatStagedDelegationRejection(staged.reason), true)
                }
                return delegationToolResult(
                  {
                    ok: true,
                    status: 'staged_pending_completion',
                    targetRoleSlug: parsed.data.roleSlug,
                    staged: true,
                    stagingToken: staged.stageToken,
                    ...(precheck.droppedPaths?.length
                      ? { droppedPaths: precheck.droppedPaths }
                      : {}),
                  },
                  false,
                )
              },
              {
                alwaysLoad: true,
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(isMainLeadRoot &&
      allowSessionControlRead &&
      hasPactSkillWriteTools(input.host?.sessionControl)
        ? pactSkillWriteToolCatalog.map(({ name, description, annotations }) =>
            tool(
              name,
              description,
              pactSkillInputs[name].shape,
              async (raw, extra) => {
                const turn = currentInput()
                const port = turn.host?.sessionControl
                const callId = consumeAdmittedSessionControlCall?.(
                  extractClaudeToolUseId(extra),
                  name,
                  raw,
                )
                if (
                  isRetired() ||
                  !leadRoot(turn) ||
                  turn.isSideChat ||
                  !callId ||
                  !hasPactSkillWriteTools(port)
                )
                  return {
                    isError: true,
                    content: [
                      {
                        type: 'text' as const,
                        text: 'Skill proposal was not admitted by the active Lead.',
                      },
                    ],
                  }
                const result = await invokeSkillProposal(
                  port,
                  name,
                  raw,
                  'claude:' + callId,
                  mergeSessionControlSignal(extra),
                )
                return {
                  isError: !result.ok,
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                }
              },
              { alwaysLoad: true, annotations },
            ),
          )
        : []),
      ...((allowSessionControlRead || allowSessionControlReadParent) &&
      hasPactSkillTools(input.host?.sessionControl)
        ? pactSkillToolCatalog.map(({ name, description, annotations }) =>
            tool(
              name,
              description,
              pactSkillInputs[name].shape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const denied = () => ({
                  isError: true,
                  content: [
                    {
                      type: 'text' as const,
                      text: JSON.stringify({
                        ok: false,
                        code: 'unauthorized_caller',
                        message: `This ${name} call was not admitted by the active root turn.`,
                      }),
                    },
                  ],
                })
                if (
                  isRetired() ||
                  !hasPactSkillTools(port) ||
                  !consumeAdmittedSessionControlCall?.(extractClaudeToolUseId(extra), name, raw)
                )
                  return denied()
                const result = await invokePactSkillTool(
                  port,
                  name,
                  raw,
                  mergeSessionControlSignal(extra),
                )
                if (isRetired() || port !== currentInput().host?.sessionControl) return denied()
                return {
                  isError: !result.ok,
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                }
              },
              { alwaysLoad: true, annotations },
            ),
          )
        : []),
      ...(allowSessionControlRead && !input.host?.sessionControl?.skillsOnly
        ? [
            tool(
              'list_sessions',
              'List Pact root sessions with bounded metadata (omits permissionMode). Optional filters: projectId, includeArchived, search, limit (<= 20). Read-only.',
              listSessionsToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                if (
                  isRetired() ||
                  !port ||
                  !consumeAdmittedSessionControlCall?.(toolUseId, 'list_sessions', raw)
                ) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This session listing call was not admitted by the active root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.listSessions(raw, mergeSessionControlSignal(extra))
                if (isRetired()) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'This session listing capability belongs to a retired turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'list pact sessions find other conversations',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
            tool(
              'read_session',
              'Read a bounded excerpt of visible prose messages and optional latest official Plan from a Pact session (<= 64 KiB, tagged as untrusted data). Read-only.',
              readSessionToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                if (
                  isRetired() ||
                  !port ||
                  !consumeAdmittedSessionControlCall?.(toolUseId, 'read_session', raw)
                ) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This session read call was not admitted by the active root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.readSession(raw, mergeSessionControlSignal(extra))
                if (isRetired()) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'This session read capability belongs to a retired turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'read pact session history messages official plan excerpt',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
            tool(
              'read_pact_logs',
              'Read recent bounded structured Pact diagnostic log entries (newest first, <= 100 rows / <= 32 KiB) and sanitized run failure summaries. Read-only.',
              readPactLogsToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                if (
                  isRetired() ||
                  !port ||
                  !consumeAdmittedSessionControlCall?.(toolUseId, 'read_pact_logs', raw)
                ) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This diagnostic log read call was not admitted by the active root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.readPactLogs(raw, mergeSessionControlSignal(extra))
                if (isRetired()) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'This diagnostic log read capability belongs to a retired turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'read pact diagnostic logs run failure summaries',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
            tool(
              'list_terminals',
              'List open terminals in the current Pact project (<= 8) with id, title, cwd, worktreeBranch, state, foregroundCommand, and exitCode. Read-only.',
              listTerminalsToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                if (
                  isRetired() ||
                  !port ||
                  !consumeAdmittedSessionControlCall?.(toolUseId, 'list_terminals', raw)
                ) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This terminal listing call was not admitted by the active root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.listTerminals(raw, mergeSessionControlSignal(extra))
                if (isRetired()) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'This terminal listing capability belongs to a retired turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'list open project terminals command state exit code',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
            tool(
              'read_terminal',
              'Read the latest bounded ANSI-stripped tail output (<= 24 KiB, tagged as untrusted terminal data) of an open terminal in the current Pact project by terminalId. Use when an attached snapshot is truncated or a live terminal has newer output. Strictly read-only.',
              readTerminalToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                if (
                  isRetired() ||
                  !port ||
                  !consumeAdmittedSessionControlCall?.(toolUseId, 'read_terminal', raw)
                ) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This terminal read call was not admitted by the active root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.readTerminal(raw, mergeSessionControlSignal(extra))
                if (isRetired()) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'This terminal read capability belongs to a retired turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'read live open terminal tail output logs',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(allowSessionControlSendParent
        ? [
            tool(
              'send_parent_message',
              'Relay a self-contained message to the parent main chat only when requested by the user.',
              sendParentMessageToolInputSchema.shape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const id = consumeAdmittedSessionControlCall?.(
                  extractClaudeToolUseId(extra),
                  'send_parent_message',
                  raw,
                )
                if (isRetired() || !port?.canSendParentMessage || !port.sendParentMessage || !id)
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'Parent message was not admitted by the active side chat.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                const result = await port.sendParentMessage(raw, {
                  nativeCallId: `claude:${id}`,
                  signal: mergeSessionControlSignal(extra),
                })
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  isError: !result.ok,
                }
              },
              {
                searchHint: 'send notify parent main chat',
                annotations: {
                  readOnlyHint: false,
                  destructiveHint: false,
                  idempotentHint: false,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(allowSessionControlReadParent
        ? [
            tool(
              'read_parent_session',
              'Read bounded incremental visible messages (and optional latest official Plan) from the current side chat’s parent main session (<= 64 KiB, defaults to messages after side-chat creation cutoff, tagged as untrusted data). Read-only.',
              readParentSessionToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                if (
                  isRetired() ||
                  port?.canReadParentSession !== true ||
                  typeof port.readParentSession !== 'function' ||
                  !consumeAdmittedSessionControlCall?.(toolUseId, 'read_parent_session', raw)
                ) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This parent session read call was not admitted by an active side-chat root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.readParentSession(raw, mergeSessionControlSignal(extra))
                if (isRetired()) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message: 'This parent session read capability belongs to a retired turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'read parent main session latest messages incremental updates',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(isMainLeadRoot &&
      !workflow &&
      !authorization &&
      params.sessionControlEnterWorktreeAllowed &&
      !leadReadOnly &&
      canUseWorktree(input.host?.sessionControl) &&
      consumeAdmittedSessionControlCall
        ? [
            tool(
              enterWorktreeTool.name,
              enterWorktreeTool.description,
              enterWorktreeToolInputShape,
              async (raw, extra) => {
                const turn = currentInput()
                const callId = extractClaudeToolUseId(extra)
                const admitted =
                  !isRetired() && leadRoot(turn) && !turn.isSideChat
                    ? consumeAdmittedSessionControlCall(callId, 'enter_worktree', raw)
                    : undefined
                return invokeEnterWorktree(
                  turn.host?.sessionControl,
                  raw,
                  admitted ? `claude:${admitted}` : undefined,
                  mergeSessionControlSignal(extra),
                )
              },
              { annotations: enterWorktreeTool.annotations, alwaysLoad: true },
            ),
          ]
        : []),
      ...(isMainLeadRoot &&
      !workflow &&
      !authorization &&
      params.sessionControlExitWorktreeAllowed &&
      !leadReadOnly &&
      canUseExitWorktree(input.host?.sessionControl) &&
      consumeAdmittedSessionControlCall
        ? [
            tool(
              exitWorktreeTool.name,
              exitWorktreeTool.description,
              exitWorktreeToolInputShape,
              async (raw, extra) => {
                const turn = currentInput()
                const callId = extractClaudeToolUseId(extra)
                const admitted =
                  !isRetired() && leadRoot(turn) && !turn.isSideChat
                    ? consumeAdmittedSessionControlCall(callId, 'exit_worktree', raw)
                    : undefined
                return invokeExitWorktree(
                  turn.host?.sessionControl,
                  raw,
                  admitted ? `claude:${admitted}` : undefined,
                  mergeSessionControlSignal(extra),
                )
              },
              { annotations: exitWorktreeTool.annotations, alwaysLoad: true },
            ),
          ]
        : []),
      ...(allowSessionControlCreateOrMessage
        ? [
            tool(
              'create_session',
              'Create a new Pact root session in the background (create-only, does not steal focus). Optionally specify projectId, initialPrompt, useWorktree/branchName/baseRef, groupId, or replyToCaller (send a read-only completion receipt back when finished). Main Lead only (<= 1/turn).',
              createSessionToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                const admittedCallId = consumeAdmittedSessionControlCall?.(
                  toolUseId,
                  'create_session',
                  raw,
                )
                if (isRetired() || !port?.createSession || !admittedCallId) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This create_session call was not admitted by the active main Lead root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.createSession(raw, {
                  nativeCallId: `claude:${admittedCallId}`,
                  signal: mergeSessionControlSignal(extra),
                })
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'create background pact session git worktree parallel work',
                annotations: {
                  readOnlyHint: false,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
            tool(
              'send_session_message',
              'Deliver a cross-session message to another Pact root session Lead (defaults to delivery "auto": dispatches immediately when idle with per-turn permission clamping, live-steers compatible active turns, or queues for the next turn; coalesces up to 4 queued messages; optional replyToCaller for read-only completion receipt). Main Lead only (<= 3/turn, max hop depth 2).',
              sendSessionMessageToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                const admittedCallId = consumeAdmittedSessionControlCall?.(
                  toolUseId,
                  'send_session_message',
                  raw,
                )
                if (isRetired() || !port?.sendSessionMessage || !admittedCallId) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This send_session_message call was not admitted by the active main Lead root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.sendSessionMessage(raw, {
                  nativeCallId: `claude:${admittedCallId}`,
                  signal: mergeSessionControlSignal(extra),
                })
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'send message steer another pact session cross-session',
                annotations: {
                  readOnlyHint: false,
                  destructiveHint: false,
                  idempotentHint: false,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(allowSessionControlOrganize
        ? [
            tool(
              'organize_session',
              'Organize a Pact root session by renaming it, pinning/unpinning it, or moving it to/from an existing project group (defaults to current session when sessionId is omitted). Main Lead only (<= 3/turn).',
              organizeSessionToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                const admittedCallId = consumeAdmittedSessionControlCall?.(
                  toolUseId,
                  'organize_session',
                  raw,
                )
                if (isRetired() || !port?.organizeSession || !admittedCallId) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This organize_session call was not admitted by the active main Lead root turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.organizeSession(raw, {
                  nativeCallId: `claude:${admittedCallId}`,
                  signal: mergeSessionControlSignal(extra),
                })
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'organize rename pin move pact session sidebar group',
                annotations: {
                  readOnlyHint: false,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
      ...(allowSessionControlProposeLeadHandoff
        ? [
            tool(
              'propose_lead_session_action',
              'Propose a transparent cross-session action (create_session, send_session_message, or organize_session) for the user to hand off to this session Lead with one click. User-direct non-Lead roles only (max 1/turn, <= 4 KiB).',
              proposeLeadSessionActionToolInputShape,
              async (raw, extra) => {
                const port = currentInput().host?.sessionControl
                const toolUseId = extractClaudeToolUseId(extra)
                const admittedCallId = consumeAdmittedSessionControlCall?.(
                  toolUseId,
                  'propose_lead_session_action',
                  raw,
                )
                if (isRetired() || !port?.proposeLeadSessionAction || !admittedCallId) {
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          ok: false,
                          code: 'unauthorized_caller',
                          message:
                            'This propose_lead_session_action call was not admitted by the active user-direct specialist turn.',
                        }),
                      },
                    ],
                    isError: true,
                  }
                }
                const result = await port.proposeLeadSessionAction(raw, {
                  nativeCallId: `claude:${admittedCallId}`,
                  signal: mergeSessionControlSignal(extra),
                })
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
                  ...(result.ok ? {} : { isError: true }),
                }
              },
              {
                searchHint: 'propose cross-session action handoff lead',
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  idempotentHint: true,
                  openWorldHint: false,
                },
              },
            ),
          ]
        : []),
    ],
  })

  if (allowReviewTool) {
    peerServer.instance.registerTool(
      'submit_review',
      {
        description:
          'Submit this root independent review conclusion before writing your final natural-language review report (do not write the report beforehand or repeat it). needs_user requires up to three questions with optional choices; omit questions for other verdicts. Optionally include up to 24 concise prioritized structured findings (omit location for plan/architecture findings; keep total payload well under 64 KiB). Pact binds the reviewed sources and actor; this does not start another turn.',
        inputSchema: collaborationReviewClaudeInputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { 'anthropic/alwaysLoad': true },
      },
      async (raw: unknown) => {
        await params.successorBarrier?.()
        if (isRetired()) throw new Error('This review belongs to a retired root turn.')
        const parsed = admitCollaborationReviewInput(raw)
        if (!parsed.ok) throw new Error(parsed.error)
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Verdict validated. Write your concise natural-language review report once in your final assistant response (do not repeat any report text already written) and end this root turn; Pact will bind it after normal completion.',
            },
          ],
          structuredContent: { pactReview: parsed.data },
        }
      },
    )
  }

  if (isLeadRoot && nativeRetention) {
    peerServer.instance.registerTool(
      'retain_current_plan',
      {
        description:
          'Explicitly retain the current frozen official plan after handling the supplied input without changing that plan. Use an empty object. This does not approve implementation or replace independent review.',
        inputSchema: collaborationPlanRetentionInputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { 'anthropic/alwaysLoad': true },
      },
      async (raw: unknown) => {
        await params.successorBarrier?.()
        collaborationPlanRetentionInputSchema.parse(raw)
        if (!canRetainPlan()) throw new Error('The current root cannot retain an unchanged plan.')
        return {
          content: [
            {
              type: 'text' as const,
              text: collaborationPlanRetentionReceiptText,
            },
          ],
        }
      },
    )
  }

  if (hasSourceReader) {
    const sourceReadQueue = new BoundedSourceReadQueue()
    const drains = new SourceResponseDrains()
    const disposeSignal = queueDisposeSignal ?? sessionControlSignal
    if (disposeSignal) {
      if (disposeSignal.aborted) {
        sourceReadQueue.dispose()
      } else {
        disposeSignal.addEventListener(
          'abort',
          () => {
            sourceReadQueue.dispose()
            drains.close()
          },
          {
            once: true,
          },
        )
      }
    }
    peerServer.instance.registerTool(
      'read_collaboration_source',
      {
        description: collaborationSourceToolDescription,
        inputSchema: collaborationSourceAnyReadSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { 'anthropic/alwaysLoad': true },
      },
      async (raw: unknown, extra?: { signal?: AbortSignal }) => {
        await params.successorBarrier?.(extra?.signal)
        const validatedRunId = currentInput().runId
        const facts = sourceFailureFacts(raw)
        const started = Date.now()
        facts.stage = 'entry_owner'
        try {
          const activeGrant = getSourceGrant ? getSourceGrant() : sourceGrant
          const activeReader = getSourceReader ? getSourceReader() : sourceReader
          if (isRetired() || activeGrant?.active !== true || !activeReader)
            throw new Error('This source reader belongs to a retired root Turn.')
          facts.stage = 'queue'
          const runSignal = mergeSessionControlSignal(extra)
          const deadline = AbortSignal.timeout(10_000)
          const signal = runSignal ? AbortSignal.any([runSignal, deadline]) : deadline
          const current = () => {
            const grant = getSourceGrant ? getSourceGrant() : sourceGrant
            return (
              !isRetired() &&
              grant?.active === true &&
              grant.grant === activeGrant.grant &&
              grant.runId === activeGrant.runId &&
              (getSourceReader ? getSourceReader() : sourceReader) === activeReader
            )
          }
          const read = await sourceReadQueue.run(() => {
            facts.queueWaitMs = Math.max(0, Date.now() - started)
            facts.stage = 'reader_current'
            if (!current()) throw Error('This source reader belongs to a retired root Turn.')
            facts.stage = 'page_read'
            facts.readerEntered = true
            return readFrozenSourceTool(activeGrant, raw, activeReader)
          }, signal)
          return await resolveSourceToolResult(read, {
            drains,
            drainSignal: runSignal,
            agentId: 'claude',
            signal,
            started,
            facts,
            current,
          })
        } catch (error) {
          reportSourceFailure(facts, validatedRunId, 'claude', started, error)
          throw Error(sourceToolFailure(error), { cause: error })
        }
      },
    )
  }

  return peerServer
}
