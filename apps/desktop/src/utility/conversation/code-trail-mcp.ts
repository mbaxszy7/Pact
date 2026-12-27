import { randomUUID } from 'node:crypto'

import type { AgentRunInput, PreparedCodeTrail, RunCodeTrailPort } from '@pact/agent-runtime'

import {
  CODE_TRAIL_MAX_INPUT_BYTES,
  LEAD_ROLE_ID,
  collaborationPlanMode,
  codeTrailSchema,
  presentCodeTrailToolInputSchema,
  type AgentRun,
  type CodeTrail,
  type CodeTrailStep,
  type PresentCodeTrailToolInput,
  type ProjectFile,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from './conversation-runtime-core'

export const PRESENT_CODE_TRAIL_TOOL_NAME = 'present_code_trail'
export const codeTrailTool = {
  name: PRESENT_CODE_TRAIL_TOOL_NAME,
  description:
    'Present one Code Trail in Code Lens when explaining source, tracing a bug or walking through changes. Use explore for reading source, changes for diffs with optional file steps for unchanged callers. Use real workspace-relative paths and 1-based inclusive current-file lines. Supply an exact anchorSnippet to correct line drift. Keep the chat answer a concise high-level summary without repeating code blocks. Up to 12 steps and 32 KiB total.',
  inputSchema: presentCodeTrailToolInputSchema.toJSONSchema({ io: 'input' }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}
export const trailReceipt = 'Code Trail validated for this turn. Continue with a concise summary.'

export function canPresentCodeTrail(
  input: Pick<
    AgentRunInput,
    'roleId' | 'subagentDepth' | 'isSideChat' | 'delegationId' | 'runPurpose'
  > & {
    hasReviewTool?: boolean
    stage?: string | undefined
  },
): boolean {
  return (
    (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    (input.subagentDepth ?? 0) === 0 &&
    !input.isSideChat &&
    !input.delegationId &&
    !input.hasReviewTool &&
    (input.runPurpose ?? 'ordinary') === 'ordinary' &&
    (!input.stage || ['implement', 'repair', 'collaborate', 'reply'].includes(input.stage))
  )
}

export function trailPortFor(input: AgentRunInput) {
  const { collaboration, collaborationAuthorization } = input.promptEnvelope
  if (collaborationPlanMode(collaboration, collaborationAuthorization)) return undefined
  return canPresentCodeTrail({
    ...input,
    stage: collaborationAuthorization?.stage ?? collaboration?.stage,
  })
    ? input.host?.codeTrail
    : undefined
}

type Step = PresentCodeTrailToolInput['steps'][number]
type Workspace = Pick<
  ConversationRuntimeCore,
  'sessions' | 'projects' | 'resolveSessionWorkspaceRoot' | 'sessionWorktrees' | 'projectFiles'
>
type Owner = Pick<AgentRun, 'sessionId' | 'id'>

function workspace(core: Workspace, sessionId: string) {
  const session = core.sessions.find(sessionId)
  const project = session && core.projects.find(session.projectId)
  if (
    !session ||
    session.status === 'archived' ||
    session.parentSessionId ||
    !project ||
    project.archivedAt
  )
    throw new Error('The Code Trail workspace is unavailable.')
  core.sessionWorktrees?.assertSessionWorkspaceAdmissibleSync(sessionId, true)
  const root = core.resolveSessionWorkspaceRoot(session, project)
  return { cwd: root.effectiveCwd, worktreeId: root.worktreeId, git: project.kind === 'git' }
}

// Bound the search by lines before falling back to an unambiguous whole-file match.
function locate(step: Step, index: number, file: ProjectFile, content: string, offsets: number[]) {
  const { startLine, endLine } = step
  const count = file.lineCount
  const fail = (reason: string): never => {
    throw new Error(
      `stepIndex=${index} filePath=${step.filePath} actualLineCount=${count}: ${reason}`,
    )
  }
  if (!count || startLine > count) return fail('Choose a startLine inside this non-empty file.')
  if (endLine > count + 40) return fail('Choose an endLine inside the file.')
  if (step.anchorSnippet === undefined) {
    return { startLine, endLine: Math.min(endLine, count) }
  }
  const snippet = step.anchorSnippet.replace(/\r\n?/gu, '\n')
  if (!snippet.trim()) return fail('Supply a non-blank anchorSnippet.')
  const lineAt = (offset: number) => {
    let low = 0,
      high = offsets.length
    while (low + 1 < high) {
      const mid = (low + high) >>> 1
      if (offsets[mid]! <= offset) low = mid
      else high = mid
    }
    return low + 1
  }
  const find = (first: number, last: number) => {
    const from = offsets[Math.max(1, first) - 1] ?? 0
    const until = offsets[Math.min(count, last)] ?? content.length
    const match = content.indexOf(snippet, from)
    if (match < 0 || match + snippet.length > until) return undefined
    const other = content.indexOf(snippet, match + 1)
    if (other >= 0 && other + snippet.length <= until)
      return fail('Ambiguous anchorSnippet. Include more surrounding context.')
    return {
      startLine: lineAt(match),
      endLine: Math.min(count, lineAt(match + snippet.length - 1)),
    }
  }
  if (find(startLine, endLine)) return { startLine, endLine: Math.min(count, endLine) }
  return (
    find(startLine - 40, endLine + 40) ??
    find(1, count) ??
    fail('anchorSnippet not found. Check the current file.')
  )
}

export async function prepareAndValidateCodeTrail(
  core: Workspace,
  sessionId: string,
  raw: unknown,
  signal: AbortSignal,
): Promise<CodeTrail> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  deadline.throwIfAborted()
  if (Buffer.byteLength(JSON.stringify(raw) ?? '') > CODE_TRAIL_MAX_INPUT_BYTES)
    throw new Error('Code Trail exceeds 32 KiB.')
  const parsed = presentCodeTrailToolInputSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    throw new Error(`${issue.path.join('.')}: ${issue.message}`)
  }
  const input = parsed.data
  const root = workspace(core, sessionId)
  const mode = !root.git || input.scope === 'files' ? 'explore' : (input.mode ?? 'changes')
  const scope = mode === 'explore' ? 'files' : (input.scope ?? 'session')
  const steps: CodeTrailStep[] = []
  // The preview reader owns a single slot. Keep only one source file resident at a time.
  for (const path of new Set(input.steps.map((s) => s.filePath))) {
    deadline.throwIfAborted()
    const requestId = randomUUID()
    // A slow filesystem may not return control immediately after cancellation.
    const stopped = Promise.withResolvers<never>()
    const cancel = () => {
      stopped.reject(new Error('Code Trail file read timed out or was cancelled.'))
      core.projectFiles.cancel(requestId)
    }
    deadline.addEventListener('abort', cancel, { once: true })
    let file: ProjectFile
    try {
      // oxlint-disable-next-line no-await-in-loop -- ProjectFileReader admits one foreground read.
      const result = await Promise.race([
        stopped.promise,
        core.projectFiles.read(
          {
            sessionId,
            path,
            requestId,
            workspaceOnly: true,
            allowBinaryFallback: false,
          },
          'code-trail',
        ),
      ])
      deadline.throwIfAborted()
      if (!result.ok) throw new Error(`${path}: ${result.error.message}`)
      file = result.value
    } finally {
      deadline.removeEventListener('abort', cancel)
    }
    if (file.sourceKind !== 'current' || file.isExternal || file.binaryFallback || !file.anchorPath)
      throw new Error(`${path}: Expected a text file inside the current workspace.`)
    const content = file.content.replace(/\r\n?/gu, '\n')
    const offsets = [0]
    for (let i = content.indexOf('\n'); i >= 0; i = content.indexOf('\n', i + 1))
      offsets.push(i + 1)
    for (const [index, step] of input.steps.entries()) {
      if (step.filePath !== path) continue
      steps[index] = {
        stepId: randomUUID(),
        title: step.title,
        body: step.body,
        filePath: file.anchorPath,
        viewMode: mode === 'explore' ? 'file' : (step.viewMode ?? 'diff'),
        contentHash: file.contentHash,
        ...locate(step, index, file, content, offsets),
      }
    }
  }
  deadline.throwIfAborted()
  const current = workspace(core, sessionId)
  if (current.cwd !== root.cwd || current.worktreeId !== root.worktreeId)
    throw new Error('The workspace changed. Retry the Code Trail.')
  return codeTrailSchema.parse({
    trailId: randomUUID(),
    segmentOrdinal: 0,
    title: input.title,
    mode,
    scope,
    createdAt: new Date().toISOString(),
    steps,
  })
}

export function commitCodeTrail(core: ConversationRuntimeCore, run: Owner, trail: CodeTrail) {
  const result = core.conversations.recordRunCodeTrail({
    sessionId: run.sessionId,
    runId: run.id,
    trail,
  })
  if (!result.ok) return false
  core.publish(core.conversations.runPatch(run.id))
  return true
}

export function createCodeTrailPort(
  core: ConversationRuntimeCore,
  run: AgentRun,
  signal: AbortSignal,
  current: () => boolean,
): RunCodeTrailPort {
  let published = !!run.codeTrail
  let preparing = false
  let inFlight: { callId: string; aborted: boolean; abort: AbortController } | undefined
  let pending: { callId: string; trail: CodeTrail } | undefined
  const active = () => !signal.aborted && !core.disposed && current()
  const prepare = async (raw: unknown, request?: AbortSignal): Promise<PreparedCodeTrail> => {
    if (!active() || published || preparing || pending)
      return { ok: false, error: 'This turn is closed or already has a Code Trail.' }
    preparing = true
    try {
      const trail = await prepareAndValidateCodeTrail(
        core,
        run.sessionId,
        raw,
        request ? AbortSignal.any([signal, request]) : signal,
      )
      if (!active() || request?.aborted) return { ok: false, error: 'Code Trail cancelled.' }
      return { ok: true, trail }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to prepare Code Trail.',
      }
    } finally {
      preparing = false
    }
  }
  const commit = (trail: CodeTrail) => {
    if (!active() || published) return false
    published = commitCodeTrail(core, run, trail)
    return published
  }
  return {
    prepare,
    commit,
    async stage(callId, raw, request) {
      if (inFlight) return { ok: false, error: 'A Code Trail is being prepared.' }
      const entry = { callId, aborted: false, abort: new AbortController() }
      inFlight = entry
      try {
        const attempt = request
          ? AbortSignal.any([request, entry.abort.signal])
          : entry.abort.signal
        const result = await prepare(raw, attempt)
        if (entry.aborted || attempt.aborted || !active())
          return { ok: false, error: 'Code Trail cancelled.' }
        if (!result.ok) return result
        pending = { callId, trail: result.trail }
        return { ok: true, token: result.trail.trailId }
      } finally {
        inFlight = undefined
      }
    },
    abortTurn() {
      pending = undefined
      inFlight?.abort.abort()
    },
    settle(callId, success, token) {
      if (!success && inFlight?.callId === callId) {
        inFlight.aborted = true
        inFlight.abort.abort()
      }
      // Older Codex requests can lack a call ID. The stage token identifies the exact slot.
      if (!pending || (token ? token !== pending.trail.trailId : pending.callId !== callId))
        return false
      const { trail } = pending
      pending = undefined
      return success && commit(trail)
    },
  }
}
