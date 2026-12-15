import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'

import type { ProjectCatalogRepository } from '@pact/persistence'

import {
  MAX_PROJECT_SCRIPT_TAIL_BYTES,
  type RpcResult,
  type TerminalCreateInput,
  type TerminalSummary,
  type TerminalTailReadInput,
  type TerminalTailReadResult,
} from '@pact/contracts'

import type { TerminalHelperClient } from './terminal-helper-client'

const SCRIPT_DISPATCH_COOLDOWN_MS = 1_000
const SCRIPT_CWD_CHANGE_RE = /\b(cd|chdir|pushd|popd|set-location|sl|read|read-host)\b/iu

export interface TerminalTargetResolution {
  readonly cwd: string
  readonly worktreeId: string | null
  readonly worktreeBranch: string | null
}

export type ReusableScriptTerminalCandidate = TerminalSummary & {
  readonly interactiveTouched?: boolean | undefined
  readonly cwdPotentiallyChanged?: boolean | undefined
  readonly scriptDispatchBusy?: boolean | undefined
}

/**
 * Pure terminal selection policy for Project Quick Scripts:
 * reuses ONLY a provably clean, idle (`state === 'running' && !hasActiveChild`) terminal whose
 * canonical `cwd` matches `targetCwd` and has no interactive edits, directory change, or in-flight
 * script dispatch (preferring `activeTerminalId`, else lowest `index`). Busy, dirty, exited,
 * closing, or different-CWD (e.g. main vs worktree) terminals are never hijacked.
 */
export function selectReusableScriptTerminal<T extends ReusableScriptTerminalCandidate>(
  terminals: readonly T[],
  targetCwd: string,
  activeTerminalId: string | null,
): T | undefined {
  const eligible = terminals
    .filter(
      (terminal) =>
        terminal.state === 'running' &&
        !terminal.hasActiveChild &&
        !terminal.interactiveTouched &&
        !terminal.cwdPotentiallyChanged &&
        !terminal.scriptDispatchBusy &&
        terminal.cwd === targetCwd,
    )
    .toSorted((a, b) => a.index - b.index)
  if (eligible.length === 0) return undefined
  if (activeTerminalId) {
    const active = eligible.find((terminal) => terminal.id === activeTerminalId)
    if (active) return active
  }
  return eligible[0]
}

export interface RunScriptCommandInput {
  readonly projectId: string
  readonly sessionId?: string | undefined
  readonly target?: 'session_workspace' | 'main_directory' | undefined
  readonly title: string
  readonly cols?: number | undefined
  readonly rows?: number | undefined
  readonly ownerKey?: string | undefined
  /** Invoked synchronously right before PTY write to verify script version & retrieve command. */
  readonly resolveCommand: () => RpcResult<string>
}

export interface RunScriptCommandResult {
  readonly terminal: TerminalSummary
  readonly reusedTerminal: boolean
  readonly executedCommand: string
}

export interface ScriptManagedTerminalEntry {
  summary: TerminalSummary
  controllerOwnerKey?: string | undefined
  controllerGeneration?: number | undefined
  helper: TerminalHelperClient
  closingPromise?: Promise<boolean> | undefined
  enqueuedOutputSeq: number
  ackedOutputSeq: number
  outputFeedGapDetected: boolean
  pendingTailWaiters: Array<{ targetSeq: number; resolve: () => void }>
  outputBufferDegraded: boolean
  interactiveTouched: boolean
  cwdPotentiallyChanged: boolean
  scriptDispatchInFlight: boolean
  scriptDispatchCooldownUntilMs: number
  activeScriptCommand?: string | undefined
  workerCreated: boolean
  workerFaulted: boolean
  memoryExceeded: boolean
}

export interface TerminalScriptExecutionHost<TEntry extends ScriptManagedTerminalEntry> {
  readonly isDisposed: () => boolean
  readonly isQuitSealed: () => boolean
  readonly isCallerAuthorized?: (() => boolean) | undefined
  readonly projectCatalog: ProjectCatalogRepository
  readonly isProjectArchiveLocked: (projectId: string) => boolean
  readonly isWorktreeArchiveLocked: (worktreeId: string) => boolean
  readonly resolveTerminalTarget?: (
    projectId: string,
    sessionId: string | undefined,
    target: 'session_workspace' | 'main_directory' | undefined,
  ) => TerminalTargetResolution
  readonly onMissingWorktree?: (worktreeId: string) => void
  readonly isSessionOrWorktreeBusy?: (
    sessionId: string | undefined,
    worktreeId: string | null,
  ) => boolean
  readonly terminals: Map<string, TEntry>
  readonly activeByProject: Map<string, string>
  readonly workerRequestTimeoutMs: number
  readonly createForScript: (
    input: TerminalCreateInput,
    ownerKey?: string,
  ) => Promise<RpcResult<TerminalSummary>>
  readonly emitStateUpsert?: (summary: TerminalSummary) => void
  readonly shutdownEntry: (
    entry: TEntry,
    options: { force: boolean; graceMs: number; deadlineMs: number; reason: 'closed' },
  ) => Promise<boolean>
  readonly requestWorkerTail: (terminalId: string, maxBytes: number) => Promise<unknown>
}

export function resolveTerminalTailWaiters(
  entry: Pick<ScriptManagedTerminalEntry, 'pendingTailWaiters' | 'ackedOutputSeq'>,
  forceAll = false,
): void {
  if (entry.pendingTailWaiters.length === 0) return
  const remaining: Array<{ targetSeq: number; resolve: () => void }> = []
  for (const waiter of entry.pendingTailWaiters) {
    if (forceAll || entry.ackedOutputSeq >= waiter.targetSeq) {
      waiter.resolve()
    } else {
      remaining.push(waiter)
    }
  }
  entry.pendingTailWaiters = remaining
}

function waitForTerminalOutputAck(
  entry: Pick<ScriptManagedTerminalEntry, 'pendingTailWaiters' | 'ackedOutputSeq'>,
  targetSeq: number,
  timeoutMs: number,
): Promise<boolean> {
  if (entry.ackedOutputSeq >= targetSeq) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      entry.pendingTailWaiters = entry.pendingTailWaiters.filter((item) => item !== waiter)
      resolve(ok)
    }
    const waiter = {
      targetSeq,
      resolve: () => finish(entry.ackedOutputSeq >= targetSeq),
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    entry.pendingTailWaiters.push(waiter)
  })
}

/**
 * Atomically admit, select or reserve-spawn a terminal, and dispatch a Quick Script command.
 * Enforces identical workspace admission checks (archive locks, busy worktrees, explicit
 * session_workspace validation, canonical CWD verification) across BOTH clean-idle terminal
 * reuse and reserved new-terminal spawning, re-validating `resolveCommand()` synchronously
 * immediately before writing to the PTY.
 */
export async function runTerminalScriptCommand<TEntry extends ScriptManagedTerminalEntry>(
  host: TerminalScriptExecutionHost<TEntry>,
  input: RunScriptCommandInput,
): Promise<RpcResult<RunScriptCommandResult>> {
  const checkWorkspaceAdmission = (): RpcResult<TerminalTargetResolution> => {
    if (host.isDisposed() || host.isQuitSealed()) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Pact is preparing to exit. Cancel Exit before running scripts.',
        },
      }
    }
    if (host.isProjectArchiveLocked(input.projectId)) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This Project is being archived. Wait until archiving settles.',
        },
      }
    }
    const project = host.projectCatalog.find(input.projectId)
    if (!project || project.archivedAt) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Select an active Project before running a script.',
        },
      }
    }
    const targetResolution: TerminalTargetResolution = host.resolveTerminalTarget
      ? host.resolveTerminalTarget(input.projectId, input.sessionId, input.target)
      : { cwd: project.directoryPath, worktreeId: null, worktreeBranch: null }
    if (!targetResolution.cwd) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Target Session workspace is unavailable for this Project.',
        },
      }
    }
    if (targetResolution.worktreeId && host.isWorktreeArchiveLocked(targetResolution.worktreeId)) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This worktree is being archived or removed. Wait until archiving settles.',
        },
      }
    }
    if (host.isSessionOrWorktreeBusy?.(input.sessionId, targetResolution.worktreeId)) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This Session’s workspace is being updated. Try again in a moment.',
        },
      }
    }
    return { ok: true, value: targetResolution }
  }

  const initialAdmission = checkWorkspaceAdmission()
  if (!initialAdmission.ok) return initialAdmission

  let canonicalTargetCwd: string
  try {
    canonicalTargetCwd = await realpath(initialAdmission.value.cwd)
    const dirStat = await stat(canonicalTargetCwd)
    if (!dirStat.isDirectory() || canonicalTargetCwd !== initialAdmission.value.cwd) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Target workspace directory is invalid or changed.',
        },
      }
    }
  } catch (dirError) {
    if (
      initialAdmission.value.worktreeId &&
      dirError &&
      typeof dirError === 'object' &&
      'code' in dirError &&
      dirError.code === 'ENOENT'
    ) {
      host.onMissingWorktree?.(initialAdmission.value.worktreeId)
    }
    return {
      ok: false,
      error: {
        code: 'CONTEXT_UNAVAILABLE',
        message: 'Target workspace directory is unavailable on disk.',
      },
    }
  }

  const afterPathAdmission = checkWorkspaceAdmission()
  if (!afterPathAdmission.ok) return afterPathAdmission
  if (host.isCallerAuthorized && !host.isCallerAuthorized()) {
    return {
      ok: false,
      error: {
        code: 'PERMISSION_DENIED',
        message: 'Remote terminal control was revoked before the script started.',
      },
    }
  }
  if (
    afterPathAdmission.value.cwd !== initialAdmission.value.cwd ||
    afterPathAdmission.value.worktreeId !== initialAdmission.value.worktreeId
  ) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'Target workspace changed while preparing to run the script.',
      },
    }
  }

  // Attempt clean, provably idle same-CWD terminal reuse synchronously (zero await before write).
  const callerOwnerKey = input.ownerKey ?? 'local'
  const now = Date.now()
  const candidates: ReusableScriptTerminalCandidate[] = []
  for (const entry of host.terminals.values()) {
    if (entry.summary.projectId !== input.projectId) continue
    if ((entry.controllerOwnerKey ?? 'local') !== callerOwnerKey) continue
    candidates.push({
      ...entry.summary,
      interactiveTouched: entry.interactiveTouched,
      cwdPotentiallyChanged: entry.cwdPotentiallyChanged,
      scriptDispatchBusy:
        entry.scriptDispatchInFlight ||
        now < entry.scriptDispatchCooldownUntilMs ||
        Boolean(entry.closingPromise) ||
        entry.workerFaulted ||
        entry.memoryExceeded,
    })
  }
  const recordedActive = host.activeByProject.get(input.projectId) ?? null
  const reusable = selectReusableScriptTerminal(candidates, canonicalTargetCwd, recordedActive)
  if (reusable) {
    const entry = host.terminals.get(reusable.id)
    if (
      entry &&
      !entry.closingPromise &&
      (entry.controllerOwnerKey ?? 'local') === callerOwnerKey &&
      entry.summary.state === 'running' &&
      !entry.summary.hasActiveChild &&
      !entry.interactiveTouched &&
      !entry.cwdPotentiallyChanged &&
      !entry.scriptDispatchInFlight &&
      now >= entry.scriptDispatchCooldownUntilMs &&
      !entry.workerFaulted &&
      !entry.memoryExceeded
    ) {
      const resolvedCmd = input.resolveCommand()
      if (!resolvedCmd.ok) return resolvedCmd
      const trimmed = resolvedCmd.value.trim()
      if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Script command must be a single line without null or newline characters.',
          },
        }
      }
      entry.scriptDispatchInFlight = true
      entry.scriptDispatchCooldownUntilMs = now + SCRIPT_DISPATCH_COOLDOWN_MS
      const written = entry.helper.writeInput(`${trimmed}\r`)
      entry.scriptDispatchInFlight = false
      if (written) {
        if (SCRIPT_CWD_CHANGE_RE.test(trimmed)) entry.cwdPotentiallyChanged = true
        const boundedCommand = trimmed.slice(0, 128)
        entry.activeScriptCommand = boundedCommand
        entry.summary = {
          ...entry.summary,
          lastCommand: boundedCommand,
        }
        host.emitStateUpsert?.(entry.summary)
        host.activeByProject.set(entry.summary.projectId, entry.summary.id)
        return {
          ok: true,
          value: {
            terminal: entry.summary,
            reusedTerminal: true,
            executedCommand: trimmed,
          },
        }
      }
      entry.scriptDispatchCooldownUntilMs = 0
    }
  }

  // Spawn an exclusively reserved terminal bound to the verified target CWD.
  const created = await host.createForScript(
    {
      projectId: input.projectId,
      requestId: randomUUID(),
      title: input.title,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.target ? { target: input.target } : {}),
      ...(input.cols !== undefined ? { cols: input.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : {}),
    },
    input.ownerKey,
  )
  if (!created.ok) return created

  const entry = host.terminals.get(created.value.id)
  if (!entry) {
    return {
      ok: false,
      error: { code: 'CONFLICT', message: 'Terminal closed before script could start.' },
    }
  }
  let committedWrite = false
  try {
    if (host.isCallerAuthorized && !host.isCallerAuthorized()) {
      return {
        ok: false,
        error: {
          code: 'PERMISSION_DENIED',
          message: 'Remote terminal control was revoked before the script started.',
        },
      }
    }
    if (
      (entry.controllerOwnerKey ?? 'local') !== callerOwnerKey ||
      (entry.controllerGeneration !== undefined && entry.controllerGeneration !== 1)
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Terminal control changed while starting the script.',
        },
      }
    }
    const postCreateAdmission = checkWorkspaceAdmission()
    if (!postCreateAdmission.ok) return postCreateAdmission
    if (
      postCreateAdmission.value.cwd !== initialAdmission.value.cwd ||
      postCreateAdmission.value.worktreeId !== initialAdmission.value.worktreeId ||
      entry.summary.cwd !== canonicalTargetCwd
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Target workspace changed while the terminal was starting.',
        },
      }
    }
    if (
      entry.closingPromise ||
      entry.summary.state !== 'running' ||
      entry.summary.hasActiveChild ||
      entry.workerFaulted ||
      entry.memoryExceeded
    ) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session is not ready to accept input.' },
      }
    }
    const resolvedCmd = input.resolveCommand()
    if (!resolvedCmd.ok) return resolvedCmd
    const trimmed = resolvedCmd.value.trim()
    if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Script command must be a single line without null or newline characters.',
        },
      }
    }
    entry.scriptDispatchCooldownUntilMs = Date.now() + SCRIPT_DISPATCH_COOLDOWN_MS
    const written = entry.helper.writeInput(`${trimmed}\r`)
    if (!written) {
      entry.scriptDispatchCooldownUntilMs = 0
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Terminal process pipe is unavailable; command was not written.',
        },
      }
    }
    committedWrite = true
    if (SCRIPT_CWD_CHANGE_RE.test(trimmed)) entry.cwdPotentiallyChanged = true
    const boundedCommand = trimmed.slice(0, 128)
    entry.activeScriptCommand = boundedCommand
    entry.summary = {
      ...entry.summary,
      lastCommand: boundedCommand,
    }
    host.emitStateUpsert?.(entry.summary)
    host.activeByProject.set(entry.summary.projectId, entry.summary.id)
    return {
      ok: true,
      value: {
        terminal: entry.summary,
        reusedTerminal: false,
        executedCommand: trimmed,
      },
    }
  } finally {
    entry.scriptDispatchInFlight = false
    if (
      !committedWrite &&
      !entry.interactiveTouched &&
      host.terminals.get(entry.summary.id) === entry
    ) {
      // Release exclusively spawned empty terminal if pre-write admission or version check failed.
      void host
        .shutdownEntry(entry, {
          force: true,
          graceMs: 0,
          deadlineMs: 1_000,
          reason: 'closed',
        })
        .catch(() => undefined)
    }
  }
}

export async function readTerminalPlainTail<TEntry extends ScriptManagedTerminalEntry>(
  host: TerminalScriptExecutionHost<TEntry>,
  input: TerminalTailReadInput,
  maxBytesCap: number = MAX_PROJECT_SCRIPT_TAIL_BYTES,
): Promise<RpcResult<TerminalTailReadResult>> {
  const entry = host.terminals.get(input.terminalId)
  if (!entry) {
    return {
      ok: false,
      error: { code: 'CONTEXT_UNAVAILABLE', message: 'Terminal session was not found.' },
    }
  }
  if (entry.workerFaulted || entry.memoryExceeded) {
    return {
      ok: false,
      error: { code: 'CONTEXT_UNAVAILABLE', message: 'Terminal output buffer is unavailable.' },
    }
  }
  if (!entry.workerCreated) {
    if (entry.enqueuedOutputSeq > 0 || entry.outputBufferDegraded) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Terminal output buffer is recovering or unavailable.',
        },
      }
    }
    return {
      ok: true,
      value: {
        terminalId: input.terminalId,
        text: '',
        truncated: false,
        exitCode: entry.summary.exitCode ?? null,
      },
    }
  }

  const startEpoch = entry.summary.inputEpoch
  const targetSeq = entry.enqueuedOutputSeq
  if (entry.ackedOutputSeq < targetSeq) {
    const acked = await waitForTerminalOutputAck(entry, targetSeq, host.workerRequestTimeoutMs)
    if (!acked) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Timed out waiting for terminal output buffer to catch up.',
        },
      }
    }
  }
  if (
    host.isDisposed() ||
    host.terminals.get(input.terminalId) !== entry ||
    entry.summary.inputEpoch !== startEpoch ||
    !entry.workerCreated ||
    entry.workerFaulted ||
    entry.memoryExceeded
  ) {
    return {
      ok: false,
      error: {
        code: 'CONTEXT_UNAVAILABLE',
        message: 'Terminal output buffer changed or became unavailable.',
      },
    }
  }
  const maxBytes = Math.min(maxBytesCap, Math.max(256, Math.trunc(input.maxBytes ?? maxBytesCap)))
  try {
    const rawReply = await host.requestWorkerTail(input.terminalId, maxBytes)
    if (
      host.isDisposed() ||
      host.terminals.get(input.terminalId) !== entry ||
      entry.summary.inputEpoch !== startEpoch ||
      !entry.workerCreated ||
      entry.workerFaulted ||
      entry.memoryExceeded
    ) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Terminal output buffer changed while reading tail output.',
        },
      }
    }
    const replyText: unknown =
      rawReply && typeof rawReply === 'object' ? Reflect.get(rawReply, 'text') : undefined
    const replyTruncated: unknown =
      rawReply && typeof rawReply === 'object' ? Reflect.get(rawReply, 'truncated') : undefined
    if (typeof replyText !== 'string' || typeof replyTruncated !== 'boolean') {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Invalid terminal worker tail response.' },
      }
    }
    const tailDegraded =
      entry.outputBufferDegraded || entry.outputFeedGapDetected || entry.ackedOutputSeq < targetSeq
    return {
      ok: true,
      value: {
        terminalId: input.terminalId,
        text: replyText,
        truncated: replyTruncated || tailDegraded,
        exitCode: entry.summary.exitCode ?? null,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: error instanceof Error ? error.message : 'Could not read terminal tail output.',
      },
    }
  }
}
