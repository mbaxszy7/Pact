import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'

import type { AgentCollaborationSourceReader, AgentRunInput } from '@pact/agent-runtime'
import type {
  CollaborationInputObservation,
  CollaborationTask,
  CollaborationTurnAuthorization,
  DelegateRoleInput,
  PactMcpServerName,
} from '@pact/contracts'

import {
  COLLABORATION_PLAN_CHUNK_BYTES,
  COLLABORATION_PUBLISHED_PLAN_MAX_BYTES,
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  admitCollaborationReviewInput,
  collaborationInputOutcomeAllowed,
  collaborationInputResultSchema,
  collaborationPlanRetentionInputSchema,
  collaborationPublishPlanInputSchema,
  collaborationPublishPlanInputShape,
  collaborationReviewClaudeInputSchema,
  collaborationSourceAnyReadSchema,
  delegateRoleInputSchema,
  delegateRoleInputShape,
  sessionTitleInputSchema,
  sessionTitleInputShape,
} from '@pact/contracts'

import type { NativePermissionWait } from '../native-permission-wait'

import {
  collaborationInputResultDescription,
  collaborationInputResultReceiptText,
  collaborationInstructions,
  collaborationPlanRetentionReceiptText,
  collaborationSourceToolDescription,
  frozenSourceInstructions,
} from '../collaboration-prompt'
import { readFrozenSourceTool } from '../frozen-source-reader'

export interface ClaudeOpenPlanPublishState {
  chunks: Buffer[]
  byteLength: number
  completedMarkdown?: string
}

export interface ClaudeTurnMcpServerParams {
  readonly serverName: PactMcpServerName
  readonly input: AgentRunInput
  readonly workflow: CollaborationTask | undefined
  readonly authorization: CollaborationTurnAuthorization | undefined
  readonly hasSourceReader: boolean
  readonly sourceReader: AgentCollaborationSourceReader | undefined
  readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined
  readonly nativeInputResult: boolean
  readonly nativeReview: boolean
  readonly nativeOpenPlanPublish: boolean
  readonly nativeRetention: boolean
  readonly leadReadOnly?: boolean | undefined
  readonly delegateRoleAllowed: boolean
  readonly openPlanPublish: ClaudeOpenPlanPublishState
  readonly permissionWait: NativePermissionWait
  readonly isRetired: () => boolean
  readonly canRetainPlan: () => boolean
  readonly isDelegationSlotTaken?: () => boolean
  readonly recordValidatedDelegation?: (args: DelegateRoleInput, toolUseId?: string) => boolean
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
      return namespacedId.trim().slice(0, 200)
    }
  }
  const toolUseId = Reflect.get(extra, 'toolUseId')
  if (typeof toolUseId === 'string' && toolUseId.trim().length > 0) {
    return toolUseId.trim().slice(0, 200)
  }
  if (meta && typeof meta === 'object') {
    const metaToolUseId = Reflect.get(meta, 'toolUseId')
    if (typeof metaToolUseId === 'string' && metaToolUseId.trim().length > 0) {
      return metaToolUseId.trim().slice(0, 200)
    }
  }
  return undefined
}

/**
 * Builds the capability-scoped per-run in-process Claude SDK MCP server (`pact_lead` vs
 * `pact_specialist_review` / `pact_specialist_source`).
 * `delegate_role` is physically registered and callable ONLY on `pact_lead` for Lead root turns.
 */
export function createClaudeTurnMcpServer(params: ClaudeTurnMcpServerParams) {
  const {
    serverName,
    input,
    workflow,
    authorization,
    hasSourceReader,
    sourceReader,
    sourceGrant,
    nativeInputResult,
    nativeReview,
    nativeOpenPlanPublish,
    nativeRetention,
    leadReadOnly,
    delegateRoleAllowed,
    openPlanPublish,
    permissionWait,
    isRetired,
    canRetainPlan,
    isDelegationSlotTaken,
    recordValidatedDelegation,
    recordValidatedInputResult,
    stageOpenPlanChunk,
  } = params

  const isLeadRoot =
    serverName === PACT_MCP_SERVER_NAMES.lead &&
    (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    (input.subagentDepth ?? 0) === 0
  const allowDelegateRole =
    isLeadRoot &&
    delegateRoleAllowed &&
    typeof input.host?.workflow?.validateDelegation === 'function' &&
    typeof input.host?.workflow?.enqueueDelegation === 'function' &&
    typeof recordValidatedDelegation === 'function'
  const allowReviewTool =
    nativeReview &&
    (serverName === PACT_MCP_SERVER_NAMES.lead ||
      serverName === PACT_MCP_SERVER_NAMES.specialistReview)
  const allowInputResultTool =
    nativeInputResult && (isLeadRoot || serverName === PACT_MCP_SERVER_NAMES.specialistReview)

  const peerServer = createSdkMcpServer({
    name: serverName,
    version: '1.0.0',
    alwaysLoad: true,
    timeout: 10_000,
    instructions: workflow
      ? collaborationInstructions(workflow, authorization, undefined, { leadReadOnly })
      : hasSourceReader
        ? frozenSourceInstructions
        : 'Complete the current user request directly.',
    tools: [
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
              'Delegate a focused deliverable to one configured custom role (for example @advisor or a specialist role). Provide roleSlug, goal, and verifiable doneCriteria, then end this short Lead turn so Pact can enforce policy/approval, run the specialist, and resume you with the result.',
              delegateRoleInputShape,
              async (raw, extra) => {
                if (
                  !isLeadRoot ||
                  isRetired() ||
                  permissionWait.waiting ||
                  typeof input.host?.workflow?.validateDelegation !== 'function' ||
                  typeof input.host?.workflow?.enqueueDelegation !== 'function' ||
                  typeof recordValidatedDelegation !== 'function'
                ) {
                  const err = {
                    ok: false as const,
                    code: 'unauthorized_caller' as const,
                    message: 'delegate_role is unavailable for this turn.',
                    nextStep: 'Finish this turn directly without delegating.',
                  }
                  return {
                    content: [{ type: 'text' as const, text: JSON.stringify(err) }],
                    isError: true,
                    structuredContent: { pactDelegation: err },
                  }
                }
                if (isDelegationSlotTaken?.()) {
                  const err = {
                    ok: false as const,
                    code: 'delegation_already_queued' as const,
                    message: 'Only one delegation may be queued per Lead turn.',
                    nextStep: 'Finish this Lead turn so Pact can run the queued delegation.',
                  }
                  return {
                    content: [{ type: 'text' as const, text: JSON.stringify(err) }],
                    isError: true,
                    structuredContent: { pactDelegation: err },
                  }
                }
                const parsed = delegateRoleInputSchema.safeParse(raw)
                if (!parsed.success) {
                  const err = {
                    ok: false as const,
                    code: 'invalid_arguments' as const,
                    message: parsed.error.issues[0]?.message ?? 'Invalid delegate_role arguments.',
                    nextStep:
                      'Provide a valid active roleSlug, concise goal, and verifiable doneCriteria.',
                  }
                  return {
                    content: [{ type: 'text' as const, text: JSON.stringify(err) }],
                    isError: true,
                    structuredContent: { pactDelegation: err },
                  }
                }
                // R6-F2: Validate read-only during MCP execution and stage; only commit to SQLite
                // once Claude emits the matching non-error root `tool_result` frame.
                const precheck = input.host.workflow.validateDelegation({
                  roleSlug: parsed.data.roleSlug,
                  goal: parsed.data.goal,
                  doneCriteria: parsed.data.doneCriteria,
                  ...(parsed.data.contextRefs !== undefined
                    ? { contextRefs: parsed.data.contextRefs }
                    : {}),
                  ...(parsed.data.suggestedPaths !== undefined
                    ? { suggestedPaths: parsed.data.suggestedPaths }
                    : {}),
                })
                if (!precheck.ok) {
                  return {
                    content: [{ type: 'text' as const, text: JSON.stringify(precheck) }],
                    isError: true,
                    structuredContent: { pactDelegation: precheck },
                  }
                }
                const toolUseId = extractClaudeToolUseId(extra)
                if (!recordValidatedDelegation(parsed.data, toolUseId)) {
                  const err = {
                    ok: false as const,
                    code: 'delegation_already_queued' as const,
                    message: 'Only one delegation may be queued per Lead turn.',
                    nextStep: 'Finish this Lead turn so Pact can run the queued delegation.',
                  }
                  return {
                    content: [{ type: 'text' as const, text: JSON.stringify(err) }],
                    isError: true,
                    structuredContent: { pactDelegation: err },
                  }
                }
                const receipt = {
                  ok: true as const,
                  status: 'staged_pending_completion' as const,
                  targetRoleSlug: parsed.data.roleSlug,
                  staged: true,
                }
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(receipt) }],
                  isError: false,
                  structuredContent: { pactDelegation: { ...receipt, args: parsed.data } },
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
      async (raw: unknown) => {
        if (isRetired() || sourceGrant?.active !== true)
          throw new Error('This source reader belongs to a retired root Turn.')
        const page = readFrozenSourceTool(sourceGrant, raw, sourceReader, undefined)
        return { content: [{ type: 'text' as const, text: JSON.stringify(page) }] }
      },
    )
  }

  return peerServer
}
