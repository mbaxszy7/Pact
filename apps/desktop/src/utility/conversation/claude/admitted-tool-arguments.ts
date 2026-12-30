import { createHash } from 'node:crypto'

import {
  exitWorktreeToolInputSchema,
  taskInputSchemas,
  CODE_TRAIL_MAX_INPUT_BYTES,
  presentCodeTrailToolInputSchema,
  enterWorktreeToolInputSchema,
  createSessionToolInputSchema,
  listSessionsToolInputSchema,
  listTerminalsToolInputSchema,
  organizeSessionToolInputSchema,
  proposeLeadSessionActionToolInputSchema,
  readPactLogsToolInputSchema,
  readParentSessionToolInputSchema,
  readSessionToolInputSchema,
  readTerminalToolInputSchema,
  sendSessionMessageToolInputSchema,
  sendParentMessageToolInputSchema,
} from '@pact/contracts'

import { pactSkillInputs } from '../pact-skills/skill-mcp'

export function normalizeSessionControlArgs(toolName: string, raw: unknown): unknown {
  const candidate = raw ?? {}
  if (toolName === 'present_code_trail') {
    const parsed = presentCodeTrailToolInputSchema.safeParse(candidate)
    return createHash('sha256')
      .update(JSON.stringify(parsed.data ?? candidate))
      .digest('hex')
  }
  const schemas = {
    ...taskInputSchemas,
    ...pactSkillInputs,
    list_sessions: listSessionsToolInputSchema,
    read_session: readSessionToolInputSchema,
    read_parent_session: readParentSessionToolInputSchema,
    read_pact_logs: readPactLogsToolInputSchema,
    list_terminals: listTerminalsToolInputSchema,
    read_terminal: readTerminalToolInputSchema,
    enter_worktree: enterWorktreeToolInputSchema,
    exit_worktree: exitWorktreeToolInputSchema,
    create_session: createSessionToolInputSchema,
    send_session_message: sendSessionMessageToolInputSchema,
    send_parent_message: sendParentMessageToolInputSchema,
    organize_session: organizeSessionToolInputSchema,
    propose_lead_session_action: proposeLeadSessionActionToolInputSchema,
  }
  for (const [name, schema] of Object.entries(schemas))
    if (name === toolName) return schema.safeParse(candidate).data ?? candidate
  return candidate
}

export function parseCodeTrailAdmission(input: unknown) {
  const overBudget = Buffer.byteLength(JSON.stringify(input ?? {})) > CODE_TRAIL_MAX_INPUT_BYTES
  const parsed = overBudget ? undefined : presentCodeTrailToolInputSchema.safeParse(input)
  if (parsed?.success) return parsed
  const issue = parsed?.error.issues[0]
  const field = issue?.path.join('.') || 'input'
  return {
    success: false,
    denial: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'Code Trail ' + field + ': ' + (issue?.message ?? 'Payload exceeds 32 KiB.'),
      },
    },
  } as const
}
