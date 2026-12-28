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

function withoutSensitiveCodeTrailOnRun(run: unknown): unknown {
  if (!run || typeof run !== 'object' || !('codeTrail' in run)) return run
  const trail = run.codeTrail
  const steps: unknown[] =
    trail && typeof trail === 'object' && 'steps' in trail && Array.isArray(trail.steps)
      ? trail.steps
      : []
  // A clipped summary path has lost its prefix and cannot be audited.
  let safe = steps.length > 0
  for (const step of steps) {
    if (
      !step ||
      typeof step !== 'object' ||
      !('filePath' in step) ||
      typeof step.filePath !== 'string' ||
      step.filePath.startsWith('…') ||
      !validateRemoteWorkspaceRelativePath(step.filePath).ok
    ) {
      safe = false
      break
    }
  }
  if (safe) return run
  const { codeTrail: _privateTrail, ...visible } = run
  return visible
}

/** Preserve local projections and share all untouched runs with the remote view. */
export function withoutSensitiveCodeTrails<T extends object>(value: T): T {
  let result = value
  if ('runs' in value && Array.isArray(value.runs)) {
    const runs: unknown[] = value.runs
    let sanitized: unknown[] | undefined
    for (const [index, run] of runs.entries()) {
      const visible = withoutSensitiveCodeTrailOnRun(run)
      if (visible === run) continue
      sanitized ??= runs.slice()
      sanitized[index] = visible
    }
    if (sanitized) result = { ...result, runs: sanitized }
  }
  if ('run' in value) {
    const run = withoutSensitiveCodeTrailOnRun(value.run)
    if (run !== value.run) result = { ...result, run }
  }
  if (
    'header' in value &&
    value.header &&
    typeof value.header === 'object' &&
    'latestRun' in value.header
  ) {
    const latestRun = withoutSensitiveCodeTrailOnRun(value.header.latestRun)
    if (latestRun !== value.header.latestRun)
      result = { ...result, header: { ...value.header, latestRun } }
  }
  return result
}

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
  callerKey: string,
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
      return client.findWorkspaceSymbolDefinitions?.(parsed.data, true, callerKey) ?? unavailable
    }
    default:
      return undefined
  }
}
