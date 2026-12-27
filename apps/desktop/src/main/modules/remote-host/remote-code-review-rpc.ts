import {
  codeReviewDecisionsClearInputSchema,
  codeReviewDecisionsListInputSchema,
  codeReviewDecisionSetInputSchema,
  projectDirectoryListInputSchema,
  readCodeTrailInputSchema,
  validateRemoteWorkspaceRelativePath,
  workspaceHunkRejectInputSchema,
  workspaceSymbolDefinitionsInputSchema,
  type ReadCodeTrailInput,
  type ReadCodeTrailResult,
  type RpcResult,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'

const invalid: RpcResult<never> = {
  ok: false,
  error: { code: 'VALIDATION', message: 'Invalid code review input.' },
}
const unavailable: RpcResult<never> = {
  ok: false,
  error: { code: 'RUNTIME_UNAVAILABLE', message: 'Code review is unavailable on the host.' },
}

async function readRemoteTrail(
  client: UtilityProcessClient,
  input: ReadCodeTrailInput,
): Promise<RpcResult<ReadCodeTrailResult>> {
  const result = await client.readCodeTrail?.(input, true)
  if (!result) return unavailable
  if (!result.ok) return result
  const { trail, threads } = result.value
  // Step indices are stable navigation targets. Never return a partial trail.
  for (const step of trail.steps) {
    const checked = validateRemoteWorkspaceRelativePath(step.filePath)
    if (!checked.ok) {
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: checked.reason } }
    }
  }
  const visible = threads.filter(
    (thread) => validateRemoteWorkspaceRelativePath(thread.filePath).ok,
  )
  return { ok: true, value: { ...result.value, threads: visible } }
}

export function dispatchRemoteCodeReviewRpc(
  client: UtilityProcessClient,
  method: string,
  input: unknown,
): Promise<RpcResult<unknown>> | RpcResult<never> | undefined {
  switch (method) {
    case 'project-directory.list.request': {
      const parsed = projectDirectoryListInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return client.listProjectDirectory?.(parsed.data, true) ?? unavailable
    }
    case 'code-trail.read.request': {
      const parsed = readCodeTrailInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return readRemoteTrail(client, parsed.data)
    }
    case 'code-review-decisions.list.request': {
      const parsed = codeReviewDecisionsListInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return client.listCodeReviewDecisions?.(parsed.data, true) ?? unavailable
    }
    case 'code-review-decisions.set.request': {
      const parsed = codeReviewDecisionSetInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return client.setCodeReviewDecision?.(parsed.data, true) ?? unavailable
    }
    case 'code-review-decisions.clear.request': {
      const parsed = codeReviewDecisionsClearInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return client.clearCodeReviewDecisions?.(parsed.data, true) ?? unavailable
    }
    case 'workspace-hunk.reject.request': {
      const parsed = workspaceHunkRejectInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return client.rejectWorkspaceHunk?.(parsed.data, true) ?? unavailable
    }
    case 'workspace-symbol.definitions.request': {
      const parsed = workspaceSymbolDefinitionsInputSchema.safeParse(input)
      if (!parsed.success) return invalid
      return client.findWorkspaceSymbolDefinitions?.(parsed.data, true) ?? unavailable
    }
    default:
      return undefined
  }
}
