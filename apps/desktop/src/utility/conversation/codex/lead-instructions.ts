import { createHash } from 'node:crypto'

import type { AgentRunInput } from '@pact/agent-runtime'

import { LEAD_ROLE_ID } from '@pact/contracts'

import type { CodexAppServerConnection } from '../codex-app-server-connection'

const CLOSING_LEAD_INSTRUCTIONS_TAG = /<\/lead_instructions\b[^>]*>/giu

export function isPersistentCodexLead(
  input: Pick<AgentRunInput, 'roleId' | 'rolePersistence' | 'runPurpose'>,
): boolean {
  return (
    input.runPurpose !== 'incremental_triage' &&
    (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    input.rolePersistence === 'persistent'
  )
}

export function sha256LeadInstructions(raw: string | undefined): string {
  return createHash('sha256')
    .update((raw ?? '').trim(), 'utf8')
    .digest('hex')
}

function sanitizeLeadInstructionsBody(trimmed: string): string {
  return trimmed.replace(CLOSING_LEAD_INSTRUCTIONS_TAG, '<\\/lead_instructions>')
}

/**
 * Formats sticky `developerInstructions` for Codex `thread/start`, `thread/resume`, and `thread/fork`.
 * Always returns `""` (never `null`/`undefined`) when empty so Codex clears prior `turn_context`
 * instructions before any future `contextCompaction`.
 */
export function formatCodexStickyLeadDeveloperInstructions(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return ''
  return [
    'Lead instructions (appended after Pact host, workflow, and read-only rules, which always take precedence):',
    '<lead_instructions>',
    sanitizeLeadInstructionsBody(trimmed),
    '</lead_instructions>',
  ].join('\n')
}

export function buildCodexLeadDeveloperInstructionsField(
  input: Pick<AgentRunInput, 'roleId' | 'rolePersistence' | 'runPurpose' | 'leadInstructions'>,
): { readonly developerInstructions?: string } {
  return isPersistentCodexLead(input)
    ? { developerInstructions: formatCodexStickyLeadDeveloperInstructions(input.leadInstructions) }
    : {}
}

export function createDeferredCodexLeadInstructionsRecorder(
  input: Pick<AgentRunInput, 'host' | 'bindingGeneration'>,
  threadId: string,
  leadSync: SyncCodexLeadInstructionsResult,
): () => void {
  return () => {
    if (leadSync.deferredSha256) {
      input.host?.lifecycle?.recordDeliveredInstructionsSha256?.(
        threadId,
        leadSync.deferredSha256,
        input.bindingGeneration ?? 1,
      )
    }
  }
}

export function formatCodexInjectedLeadDeveloperUpdate(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) {
    return 'Lead instructions update: User-configured Lead instructions have been cleared. Disregard any earlier <lead_instructions> in this thread while continuing to follow all Pact host, workflow, and repository rules.'
  }
  return [
    'Lead instructions update (supersedes any earlier <lead_instructions> in this thread; Pact host, workflow, and read-only rules take precedence):',
    '<lead_instructions>',
    sanitizeLeadInstructionsBody(trimmed),
    '</lead_instructions>',
  ].join('\n')
}

function isUnsupportedInjectItemsError(rpcError: unknown): boolean {
  if (!rpcError || typeof rpcError !== 'object') return false
  const code = Reflect.get(rpcError, 'code')
  return code === -32601 || code === -32602
}

export interface SyncCodexLeadInstructionsResult {
  readonly fallbackInputText?: string | undefined
  readonly deferredSha256?: string | undefined
}

/**
 * Synchronizes mid-session Lead instruction changes onto an existing Codex persistent Lead thread.
 * - Fresh `thread/start`: records initial SHA-256 immediately without calling `thread/inject_items`.
 * - Existing / auto-forked thread with unchanged hash: records baseline without injection.
 * - Existing thread with changed/cleared hash: calls `thread/inject_items` (`role: "developer"`) and
 *   immediately advances the persisted cursor on `{}` ACK; falls back to single-turn `turn/start.input`
 *   with post-ACK cursor advancement when older Codex CLIs return `-32601`/`-32602`.
 */
export async function syncCodexLeadDeveloperInstructions(params: {
  readonly connection: CodexAppServerConnection
  readonly input: AgentRunInput
  readonly threadId: string
  readonly bindingGeneration: number
  readonly wasExistingThread: boolean
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly classifyRpcError: (error: unknown, fallback: string, prefix?: string) => Error
}): Promise<SyncCodexLeadInstructionsResult> {
  const {
    connection,
    input,
    threadId,
    bindingGeneration,
    wasExistingThread,
    timeoutMs,
    signal,
    classifyRpcError,
  } = params
  if (!isPersistentCodexLead(input)) return {}
  const trimmed = (input.leadInstructions ?? '').trim()
  const targetSha256 = sha256LeadInstructions(trimmed)
  const lifecycle = input.host?.lifecycle

  if (!wasExistingThread) {
    lifecycle?.recordDeliveredInstructionsSha256?.(threadId, targetSha256, bindingGeneration)
    return {}
  }

  const priorSha256 =
    lifecycle?.readDeliveredInstructionsSha256?.(threadId, bindingGeneration) ?? null
  if (priorSha256 === targetSha256) return {}
  if (priorSha256 === null && trimmed === '') {
    lifecycle?.recordDeliveredInstructionsSha256?.(threadId, targetSha256, bindingGeneration)
    return {}
  }

  const updateText = formatCodexInjectedLeadDeveloperUpdate(trimmed)
  const response = await connection.request(
    'thread/inject_items',
    {
      threadId,
      items: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: updateText }],
        },
      ],
    },
    { timeoutMs, signal },
  )
  const rpcError =
    response && typeof response === 'object' ? Reflect.get(response, 'error') : undefined
  if (!rpcError) {
    lifecycle?.recordDeliveredInstructionsSha256?.(threadId, targetSha256, bindingGeneration)
    return {}
  }
  if (isUnsupportedInjectItemsError(rpcError)) {
    return { fallbackInputText: updateText, deferredSha256: targetSha256 }
  }
  throw classifyRpcError(
    rpcError,
    'Codex rejected thread/inject_items.',
    'Codex thread/inject_items rejected: ',
  )
}
