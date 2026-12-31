import type {
  CanUseTool,
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  OnElicitation,
  query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { ChildProcess } from 'node:child_process'

import { createHash, randomUUID } from 'node:crypto'

import type {
  LiveBackgroundHandoffProjectionState,
  LiveBackgroundTurn,
  PostTerminalSuccessor,
  AgentCollaborationSourceReader,
  AgentRunInput,
  RunLifecycleSink,
} from '@pact/agent-runtime'
import type { RunEffectiveExecutionSettings, SessionPermissionMode } from '@pact/contracts'

import { LEAD_ROLE_ID } from '@pact/contracts'

import type { ClaudeNativeWorkHandoffState } from './wake-lease'

import { AgentExecutionError, ClaudeHandoffUnavailableError } from '../agent-execution-error'
import { buildClaudeChromeProcessEnv, resolveClaudeInChromeLaunch } from './chrome-default'
import {
  claudeLiveHandoffToolDenialReason,
  isClaudeLiveHandoffToolAllowed,
  resolveClaudeTurnPolicy,
  withDeadline,
  type ClaudeTurnPolicy,
} from './permissions-and-settings'

export const CLAUDE_IDLE_SESSION_TTL_MS = 180_000

/**
 * Immutable process-launch fingerprint for a persistent `ClaudeLiveSession`.
 * Any change to `cwd`, `nativeSessionId`, `configHash`, `effort`, `permissionMode`,
 * or `speed` forces a clean `restart_and_resume` instead of reusing the process.
 */
export interface ClaudeSessionReuseSignature {
  readonly startupWriteCapable?: boolean
  readonly key: string
  readonly sessionId: string
  readonly roleId: string
  readonly cwd: string
  readonly nativeSessionId: string
  readonly configHash: string
  readonly codeTrail?: boolean
  readonly taskControls?: boolean
  readonly skillProposals?: boolean
  readonly enterWorktree?: boolean
  readonly exitWorktree?: boolean
  readonly model: string | undefined
  readonly effort: string | undefined
  readonly permissionMode: SessionPermissionMode | undefined
  readonly speed: 'standard' | 'fast' | 'native' | undefined
  readonly chromeEnabled: boolean
  readonly requestSessionTitle: boolean
}

export type ClaudeSessionTransition =
  | { readonly type: 'reuse' }
  | { readonly type: 'update_model_in_session'; readonly model: string }
  | { readonly type: 'restart_and_resume' }

/**
 * Decide whether to reuse the session, switch models in place, or restart and resume.
 * Workflow, `/plan`, frozen-source, and settings-verified recovery runs always
 * execute in isolated single-use sessions (`isPersistentSessionEligible === false`).
 */
export function decideClaudeSessionTransition(
  current: ClaudeSessionReuseSignature | undefined,
  target: ClaudeSessionReuseSignature,
  supportsDynamicModel: boolean,
): ClaudeSessionTransition {
  if (!current) return { type: 'restart_and_resume' }
  if (
    current.key !== target.key ||
    current.cwd !== target.cwd ||
    current.nativeSessionId !== target.nativeSessionId ||
    current.configHash !== target.configHash ||
    (target.codeTrail && !current.codeTrail) ||
    (target.taskControls && !current.taskControls) ||
    (target.skillProposals && !current.skillProposals) ||
    (target.enterWorktree && !current.enterWorktree) ||
    (target.exitWorktree && !current.exitWorktree) ||
    current.effort !== target.effort ||
    current.permissionMode !== target.permissionMode ||
    current.speed !== target.speed ||
    current.chromeEnabled !== target.chromeEnabled ||
    (!current.requestSessionTitle && target.requestSessionTitle)
  ) {
    return { type: 'restart_and_resume' }
  }
  if (current.model === target.model) {
    return { type: 'reuse' }
  }
  if (
    supportsDynamicModel &&
    target.model &&
    current.permissionMode !== 'auto' &&
    target.permissionMode !== 'auto' &&
    current.speed !== 'fast' &&
    target.speed !== 'fast'
  ) {
    return { type: 'update_model_in_session', model: target.model }
  }
  return { type: 'restart_and_resume' }
}

export function computeClaudeSessionConfigHash(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/**
 * Keep Claude Code's `stdin` open across turns and background wakes.
 * Pull input only when the SDK requests it so cancelling an unread message
 * cannot mark it as `possibly_sent`.
 */
export class ClaudePromptInbox {
  private current:
    | {
        readonly iterator: AsyncIterator<SDKUserMessage>
        readonly onSourceError?: ((error: unknown) => void) | undefined
      }
    | undefined
  private wakeTurn: (() => void) | undefined
  private closed = false

  get isOpen(): boolean {
    return !this.closed
  }

  attachTurn(
    iterable: AsyncIterable<SDKUserMessage>,
    onSourceError?: (error: unknown) => void,
  ): boolean {
    if (this.closed) return false
    this.current = { iterator: iterable[Symbol.asyncIterator](), onSourceError }
    const wake = this.wakeTurn
    this.wakeTurn = undefined
    wake?.()
    return true
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const active = this.current
    this.current = undefined
    void active?.iterator.return?.(undefined)?.catch(() => undefined)
    const wake = this.wakeTurn
    this.wakeTurn = undefined
    wake?.()
  }

  readonly messages: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: (): AsyncIterator<SDKUserMessage> => ({
      next: async (): Promise<IteratorResult<SDKUserMessage>> => {
        while (true) {
          if (this.closed) return { done: true, value: undefined }
          const source = this.current
          if (!source) {
            // oxlint-disable-next-line no-await-in-loop -- Park until next turn attaches or inbox closes.
            await new Promise<void>((resolve) => {
              this.wakeTurn = resolve
            })
            continue
          }
          try {
            // oxlint-disable-next-line no-await-in-loop -- Pull strictly on SDK demand.
            const result = await source.iterator.next()
            if (!result.done) return result
            if (this.current === source) {
              this.current = undefined
            }
          } catch (error) {
            if (this.current === source) {
              this.current = undefined
            }
            void source.iterator.return?.(undefined)?.catch(() => undefined)
            try {
              source.onSourceError?.(error)
            } catch {
              // Never let a turn-level error callback abort the shared Query inbox.
            }
          }
        }
      },
      return: async (): Promise<IteratorResult<SDKUserMessage>> => {
        this.close()
        return { done: true, value: undefined }
      },
    }),
  }
}

export function wrapClaudeLiveSessionHooks(
  live: ClaudeLiveSession,
  enableBlockOnFailure: boolean,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  live.blockingHooks = enableBlockOnFailure
  return {
    PreToolUse: [
      {
        ...(enableBlockOnFailure ? { onFailure: 'block' as const } : {}),
        hooks: [
          async (hook, toolUseId, options) => {
            try {
              if (hook.hook_event_name !== 'PreToolUse') return {}
              if (live.successor) await live.awaitSuccessorMaterializationIfConsumed(options.signal)
              const turn = live.owner?.input
              if (
                !live.owner ||
                live.owner.isControlRevoked() ||
                (turn?.expectedBackgroundHandoff &&
                  turn.turnWriteAccess === 'read_only' &&
                  (live.startupWriteCapable ||
                    turn.strictFrozenReadOnly !== false ||
                    turn.roleCapability !== 'read_only') &&
                  (!enableBlockOnFailure ||
                    !isClaudeLiveHandoffToolAllowed(hook.tool_name, hook.agent_id)))
              ) {
                void Reflect.get(hook, 'tool_name')
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse' as const,
                    permissionDecision: 'deny' as const,
                    permissionDecisionReason: claudeLiveHandoffToolDenialReason({
                      hasOwner: Boolean(live.owner),
                      enableBlockOnFailure,
                      agentId: hook.agent_id,
                    }),
                  },
                }
              }
              return await live.owner.handleHook('PreToolUse', hook, toolUseId, options)
            } catch {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse' as const,
                  permissionDecision: 'deny' as const,
                  permissionDecisionReason:
                    'Pact PreToolUse guard failed closed due to an unexpected internal error.',
                },
              }
            }
          },
        ],
      },
    ],
    PostToolUse: [
      {
        hooks: [
          async (hook, toolUseId, options) =>
            live.owner ? live.owner.handleHook('PostToolUse', hook, toolUseId, options) : {},
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          async (hook, toolUseId, options) =>
            live.owner ? live.owner.handleHook('PostToolUseFailure', hook, toolUseId, options) : {},
        ],
      },
    ],
  }
}

/**
 * Dynamic per-turn callback surface delegated from a persistent `ClaudeLiveSession`.
 * When `owner === undefined` (idle between turns), all permissions/hooks fail closed.
 */
export interface ClaudeBackgroundHandoff {
  readonly workState: ClaudeNativeWorkHandoffState
  readonly pendingRead?: Promise<IteratorResult<SDKMessage>> | undefined
}

export function isWakeTaskRead(name: string): boolean {
  return name === 'list_active_tasks' || name === 'list_task_results' || name === 'read_task_result'
}

export interface ClaudePendingSuccessor {
  readonly request: PostTerminalSuccessor
  readonly ready: PromiseWithResolvers<boolean>
  readonly result: PromiseWithResolvers<void>
  readonly controller: AbortController
  recalled?: boolean
  yielded: boolean
  consumed: boolean
  stopRequested: boolean
  cancel(): Promise<void>
  handoff?: ClaudeBackgroundHandoff
}

export interface ClaudeLiveSessionOwner {
  readonly policy: Pick<ClaudeTurnPolicy, 'nativePlanning'>
  isControlRevoked(): boolean
  canSubmitSuccessor(): boolean
  submitSuccessor(request: PostTerminalSuccessor): Promise<void>
  readonly input: AgentRunInput
  readonly sessionControlSignal: AbortSignal
  readonly backgroundControlSignal: AbortSignal
  readonly sourceReader: AgentCollaborationSourceReader | undefined
  readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined
  readonly canUseTool: CanUseTool
  readonly onElicitation: OnElicitation
  readonly handleHook: (
    event: HookEvent,
    input: HookInput,
    toolUseId: string | undefined,
    options: { signal: AbortSignal },
  ) => Promise<HookJSONOutput>
  readonly isRetired: () => boolean
  readonly isPermissionWaiting: () => boolean
  readonly isPostTerminalWakeDelegationAllowed: () => boolean
  readonly isPostTerminalWakeTaskControlAllowed: () => boolean
  readonly consumeAdmittedSessionControlCall: (
    toolUseId: string | undefined,
    toolName: string,
    rawInput: unknown,
  ) => string | undefined
  readonly consumeAdmittedWakeDelegationCall: (
    toolUseId: string | undefined,
    args: import('@pact/contracts').DelegateRoleInput,
  ) => string | undefined
  readonly isDelegationSlotTaken: (capability?: 'read_only' | 'write') => boolean
  readonly stageValidatedDelegation: (
    args: import('@pact/contracts').DelegateRoleInput,
    toolUseId?: string,
    capability?: 'read_only' | 'write',
    resumeNativeSessionId?: string,
  ) => import('./plan-capture-coordinator').StageDelegationResult
  readonly recordRejectedDelegationCall: (
    toolUseId?: string,
    args?: import('@pact/contracts').DelegateRoleInput,
  ) => void
}

/**
 * Session-scoped persistent Claude Code Query connection.
 * Lives across turns for the same `(sessionId, roleId)` until idle TTL, config change,
 * error/abort teardown, `evictIdleAdaptersForCwd`, or `ClaudeAgentAdapter.dispose()`.
 */
export class ClaudeLiveSession {
  readonly executorId: string
  readonly inbox = new ClaudePromptInbox()
  readonly abortController = new AbortController()
  signature: ClaudeSessionReuseSignature
  readonly startupWriteCapable: boolean
  blockingHooks = false
  // A new Query receives the system append. A compacted Query needs a fresh
  // copy in its next input. A late ACK for an earlier input cannot restore it.
  private rosterState: 'new' | 'sent' | 'accepted' | 'invalidated' = 'new'

  get rosterAccepted(): boolean {
    return this.rosterState === 'accepted'
  }

  get canOmitRoster(): boolean {
    return this.rosterState === 'new' || this.rosterAccepted
  }

  private pendingRosterInputId?: string | undefined

  markRosterSent(inputId?: string): void {
    if (this.rosterAccepted) return
    this.rosterState = 'sent'
    this.pendingRosterInputId = inputId
  }

  acknowledgeRoster(inputId?: string): void {
    if (this.rosterState === 'sent' && this.pendingRosterInputId === inputId) {
      this.rosterState = 'accepted'
      this.pendingRosterInputId = undefined
    }
  }

  observeCompaction(message: SDKMessage): void {
    if (
      message.type === 'system' &&
      (message.subtype === 'compact_boundary' ||
        (message.subtype === 'status' && message.status === 'compacting'))
    ) {
      this.rosterState = 'invalidated'
      this.pendingRosterInputId = undefined
    }
  }

  query: ReturnType<typeof query> | undefined
  iterator: AsyncIterator<SDKMessage> | undefined
  child: ChildProcess | undefined
  actorObserved = false
  actorExited = false
  actorExitCode: number | null = null
  actorExitSignal: NodeJS.Signals | null = null
  successor: ClaudePendingSuccessor | undefined
  sealingReport: Promise<void> | undefined

  async awaitSuccessorMaterializationIfConsumed(signal?: AbortSignal): Promise<void> {
    const pending = this.successor
    if (!pending?.yielded) return
    if (!pending.consumed) {
      // An AsyncGenerator and its reader race can take several microtasks to expose
      // a frame already on stdout. Never wait on the pending iterator itself.
      await Promise.resolve()
      while (!pending.consumed && this.successor === pending) {
        signal?.throwIfAborted()
        if (this.sealingReport) {
          // oxlint-disable-next-line no-await-in-loop -- Only the current bounded report may precede the echo.
          await withDeadline(this.sealingReport, 10_000, signal ?? this.abortController.signal)
        }
        // oxlint-disable-next-line no-await-in-loop -- Drain already queued frames, including a following report.
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (!this.sealingReport) break
      }
    }
    if (
      pending.consumed &&
      !(await withDeadline(pending.ready.promise, 30_000, signal ?? this.abortController.signal))
    )
      throw new Error('The Claude successor lost its owner.')
    signal?.throwIfAborted()
    if (this.closed || pending.stopRequested || pending.controller.signal.aborted)
      throw new Error('The Claude Query was stopped or closed.')
  }

  nativeQueueCancellationSupported = false
  skillCatalogVersion = 0
  cachedSpeedDetail: string | undefined
  cachedEffectiveSettings: RunEffectiveExecutionSettings | undefined
  pendingRead: Promise<IteratorResult<SDKMessage>> | undefined
  owner: ClaudeLiveSessionOwner | undefined
  lastOwnerRunId: string | undefined
  backgroundHandoffHandler:
    | ((
        callerSignal?: AbortSignal,
        prepare?: RunLifecycleSink['prepareBackgroundHandoff'],
        canCommit?: () => boolean,
      ) => Promise<ClaudeBackgroundHandoff | undefined>)
    | undefined
  private closed = false
  private closingTask: Promise<boolean> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private idleDeadlineMs: number | undefined
  private readonly actorExitDeferred = Promise.withResolvers<void>()
  private readonly exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >()
  private readonly exitWaiters = new Set<() => void>()

  constructor(
    signature: ClaudeSessionReuseSignature,
    private readonly onClosed: (
      session: ClaudeLiveSession,
      closedQuery: ReturnType<typeof query> | undefined,
    ) => void,
    private readonly idleTtlMs = CLAUDE_IDLE_SESSION_TTL_MS,
    executorId: string = randomUUID(),
  ) {
    this.signature = signature
    this.startupWriteCapable = signature.startupWriteCapable === true
    this.executorId = executorId
  }

  get key(): string {
    return this.signature.key
  }

  get isClosed(): boolean {
    return this.closed
  }

  whenPhysicallyReleased(): Promise<void> | undefined {
    return this.isRetiring ? this.actorExitDeferred.promise : undefined
  }

  get isRetiring(): boolean {
    return this.closed && this.actorObserved && !this.actorExited
  }

  get isIdle(): boolean {
    return (
      !this.closed &&
      !this.successor &&
      this.owner === undefined &&
      this.backgroundHandoffHandler === undefined
    )
  }

  // The resident Query keeps its launch flags even across multiple read-only owners.
  handoffSignature(
    input: AgentRunInput,
    policy: ClaudeTurnPolicy,
    nativeId: string,
    chrome: boolean,
    taskControls = Boolean(policy.taskControlToolNames?.length),
    codeTrail = Boolean(policy.codeTrailToolName),
    skillProposals = Boolean(policy.skillProposalToolNames?.length),
  ): ClaudeSessionReuseSignature | undefined {
    if (this.owner?.policy?.nativePlanning || policy.nativePlanning) return undefined
    if (!policy.persistentEligible || (!this.startupWriteCapable && !policy.effectiveReadOnly))
      return undefined
    if (policy.requireBlockingReadOnlyHook && !this.blockingHooks) return undefined
    if (this.startupWriteCapable && policy.effectiveReadOnly) {
      if (
        !this.blockingHooks ||
        !policy.requireBlockingReadOnlyHook ||
        !policy.strictFrozenReadOnly ||
        input.roleCapability !== 'write' ||
        input.turnWriteAccess !== 'read_only' ||
        !policy.isLeadRoot ||
        input.isSideChat
      )
        return undefined
      input = {
        ...input,
        turnWriteAccess: 'write',
        strictFrozenReadOnly: false,
        requireBlockingReadOnlyHook: false,
      }
      policy = resolveClaudeTurnPolicy(input, Boolean(input.host?.workflow?.sourceReader))
    } else if (
      !this.startupWriteCapable &&
      policy.strictFrozenReadOnly &&
      input.roleCapability === 'write' &&
      input.turnWriteAccess === 'read_only' &&
      policy.isLeadRoot &&
      !input.isSideChat
    ) {
      if (!this.blockingHooks || !policy.requireBlockingReadOnlyHook) return undefined
      // Reuse a parked `roleReadOnly` Query (originally launched under a checkout write lock)
      // while `wrapClaudeLiveSessionHooks` enforces the 9-tool handoff ceiling on this turn.
      const roleCandidate = {
        ...input,
        strictFrozenReadOnly: false,
        requireBlockingReadOnlyHook: false,
      }
      const rolePolicy = resolveClaudeTurnPolicy(
        roleCandidate,
        Boolean(input.host?.workflow?.sourceReader),
      )
      const roleSignature = {
        ...buildClaudeSessionReuseSignature(roleCandidate, rolePolicy, nativeId, chrome),
        taskControls,
        codeTrail,
        skillProposals,
      }
      if (decideClaudeSessionTransition(this.signature, roleSignature, false).type === 'reuse') {
        return roleSignature
      }
    }
    const signature = {
      ...buildClaudeSessionReuseSignature(input, policy, nativeId, chrome),
      taskControls,
      codeTrail,
      skillProposals,
    }
    return decideClaudeSessionTransition(this.signature, signature, false).type === 'reuse'
      ? signature
      : undefined
  }

  projectHandOffBackground(
    target: LiveBackgroundTurn & {
      readonly chromeEnabled: boolean | undefined
    },
    successor = false,
  ): LiveBackgroundHandoffProjectionState {
    const current = this.owner?.input
    if (
      this.closed ||
      (successor ? !this.owner?.canSubmitSuccessor() : !this.backgroundHandoffHandler) ||
      !!this.successor ||
      !this.query ||
      !this.iterator ||
      !current ||
      current.runId !== target.runId ||
      current.sessionId !== target.sessionId ||
      (current.roleId ?? LEAD_ROLE_ID) !== (target.roleId ?? LEAD_ROLE_ID) ||
      this.executorId !== target.executorId ||
      !target.nativeSessionId ||
      Boolean(current.host?.workflow?.sourceReader) !== target.hasSourceReader
    )
      return 'unavailable'
    // Retain the live host ports, but derive the access policy from the next turn.
    const downgradedLead =
      (target.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
      target.roleCapability === 'write' &&
      target.turnWriteAccess === 'read_only'
    const candidate: AgentRunInput = {
      ...current,
      runPurpose: target.taskControls ? 'ordinary' : current.runPurpose,
      cwd: target.cwd,
      bindingGeneration: target.bindingGeneration,
      nativeSessionId: target.nativeSessionId,
      roleCapability: target.roleCapability,
      turnWriteAccess: target.turnWriteAccess,
      strictFrozenReadOnly: downgradedLead,
      requireBlockingReadOnlyHook:
        target.requireBlockingReadOnlyHook ?? (downgradedLead && !current.isSideChat),
      roleInstructions: target.roleInstructions,
      model: target.model ?? null,
      effort: target.effort ?? null,
      permissionMode: target.permissionMode,
      ...(target.speed ? { speed: target.speed } : {}),
      promptEnvelope: { ...current.promptEnvelope, compactRoster: target.compactRoster },
    }
    if (target.requestSessionTitle) candidate.promptEnvelope.requestSessionTitle = true
    else delete candidate.promptEnvelope.requestSessionTitle
    if (!target.speed) delete candidate.speed
    const policy = resolveClaudeTurnPolicy(candidate, target.hasSourceReader)
    const effectiveChrome = target.chromeEnabled ?? this.signature.chromeEnabled
    if (
      !this.handoffSignature(
        candidate,
        policy,
        target.nativeSessionId,
        effectiveChrome,
        target.taskControls,
        target.codeTrail,
        target.skillProposals,
      )
    ) {
      return 'unavailable'
    }
    return target.chromeEnabled === undefined ? 'unconfirmed' : 'available'
  }

  canHandOffBackground(
    target: LiveBackgroundTurn & {
      readonly chromeEnabled: boolean | undefined
    },
  ): boolean {
    return this.projectHandOffBackground(target) === 'available'
  }

  addExitListener(
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): () => void {
    if (this.actorExited) {
      listener(this.actorExitCode, this.actorExitSignal)
      return () => undefined
    }
    this.exitListeners.add(listener)
    return () => {
      this.exitListeners.delete(listener)
    }
  }

  markActorExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.actorExitCode = code
    this.actorExitSignal = signal
    this.actorExited = true
    this.actorExitDeferred.resolve()
    for (const wake of this.exitWaiters) wake()
    this.exitWaiters.clear()
    for (const listener of Array.from(this.exitListeners)) {
      try {
        listener(code, signal)
      } catch {
        // Exit notifications are best-effort across listeners.
      }
    }
    if (this.owner === undefined) {
      void this.close()
    }
  }

  waitForActorExit(timeoutMs: number): Promise<boolean> {
    if (!this.actorObserved || this.actorExited) return Promise.resolve(true)
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.exitWaiters.delete(done)
        resolve(this.actorExited)
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      this.exitWaiters.add(done)
      if (this.actorExited) done()
    })
  }

  attachOwner(owner: ClaudeLiveSessionOwner): Promise<IteratorResult<SDKMessage>> | undefined {
    this.clearIdleTimer()
    this.idleDeadlineMs = undefined
    this.backgroundHandoffHandler = undefined
    this.owner = owner
    this.lastOwnerRunId = owner.input.runId
    const pending = this.pendingRead
    this.pendingRead = undefined
    return pending
  }

  parkIdle(pendingRead?: Promise<IteratorResult<SDKMessage>>, resetDeadline = true): void {
    if (this.closed) return
    this.owner = undefined
    this.backgroundHandoffHandler = undefined
    this.clearIdleTimer()
    if (resetDeadline || this.idleDeadlineMs === undefined) {
      this.idleDeadlineMs = Date.now() + this.idleTtlMs
    }
    const remainingMs = Math.max(0, this.idleDeadlineMs - Date.now())
    if (remainingMs === 0) {
      void this.close()
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.isIdle) void this.close()
    }, remainingMs)
    this.idleTimer.unref?.()

    if (!this.iterator) return
    const nextRead = pendingRead ?? this.pendingRead ?? this.iterator.next()
    this.pendingRead = nextRead
    void nextRead.then(
      (result) => {
        if (this.pendingRead !== nextRead || this.owner !== undefined || this.closed) {
          return undefined
        }
        this.pendingRead = undefined
        if (result.done) {
          void this.close()
          return undefined
        }
        const msg = result.value
        // Harmless idle heartbeat while parked -> keep watching without resetting idle deadline.
        if (
          msg.type === 'system' &&
          msg.subtype === 'session_state_changed' &&
          msg.state === 'idle'
        ) {
          this.parkIdle(undefined, false)
          return undefined
        }
        void this.close()
        return undefined
      },
      () => {
        if (this.pendingRead === nextRead && this.owner === undefined) {
          this.pendingRead = undefined
          void this.close()
        }
      },
    )
  }

  close(): Promise<boolean> {
    if (this.closingTask) return this.closingTask
    this.closed = true
    const pending = this.successor
    if (pending) {
      pending.controller.abort()
      pending.ready.resolve(false)
      pending.result.reject(new Error('The Claude Query closed during successor delivery.'))
      this.successor = undefined
    }
    this.owner = undefined
    this.backgroundHandoffHandler = undefined
    this.clearIdleTimer()
    this.idleDeadlineMs = undefined
    this.inbox.close()
    if (!this.abortController.signal.aborted) {
      this.abortController.abort()
    }
    const activeQuery = this.query
    this.query = undefined
    this.iterator = undefined
    this.pendingRead = undefined
    this.closingTask = (async (): Promise<boolean> => {
      let exited = true
      try {
        activeQuery?.close()
        if (activeQuery) {
          await Promise.resolve(activeQuery.return(undefined)).catch(() => undefined)
        }
        if (this.actorObserved && !this.actorExited) {
          exited = await this.waitForActorExit(2_000)
        }
      } finally {
        if (exited || !this.actorObserved || this.actorExited) {
          this.onClosed(this, activeQuery)
        } else {
          // Keep retiring process registered until OS exit is actually confirmed.
          void this.actorExitDeferred.promise.then(() => {
            this.onClosed(this, activeQuery)
            return undefined
          })
        }
      }
      return exited || !this.actorObserved || this.actorExited
    })()
    return this.closingTask
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }
}

export function buildClaudeSessionReuseSignature(
  input: AgentRunInput,
  policy: ClaudeTurnPolicy,
  resolvedSessionId: string,
  chromePreference = false,
): ClaudeSessionReuseSignature {
  // Strict Queries launch without Chrome, even when the user's default is enabled.
  const chromeEnabled = !policy.strictFrozenReadOnly && chromePreference
  const roleId = input.roleId ?? LEAD_ROLE_ID
  const key = `${input.sessionId}:${roleId}:${input.isSideChat ? 'side' : 'main'}:${input.delegationId ?? ''}:${input.subagentDepth ?? 0}`
  return {
    key,
    startupWriteCapable: !policy.effectiveReadOnly,
    sessionId: input.sessionId,
    roleId,
    cwd: input.cwd,
    nativeSessionId: resolvedSessionId,
    model: input.model ?? undefined,
    effort: input.effort ?? undefined,
    permissionMode: policy.effectivePermissionMode,
    speed: input.speed,
    chromeEnabled,
    requestSessionTitle: Boolean(input.promptEnvelope.requestSessionTitle),
    // A synthesis can reuse an ordinary Query. Its current owner still has to
    // authorize each call. Never reuse a Query missing newly required tools.
    taskControls: Boolean(policy.taskControlToolNames?.length),
    skillProposals: Boolean(policy.skillProposalToolNames?.length),
    codeTrail: Boolean(policy.codeTrailToolName),
    enterWorktree: Boolean(policy.sessionControlEnterWorktreeAllowed),
    exitWorktree: Boolean(policy.sessionControlExitWorktreeAllowed),
    configHash: computeClaudeSessionConfigHash({
      bindingGeneration: input.bindingGeneration ?? 1,
      cwd: input.cwd,
      roleId,
      isSideChat: Boolean(input.isSideChat),
      delegationId: input.delegationId ?? null,
      subagentDepth: input.subagentDepth ?? 0,
      hasSourceReader: Boolean(input.host?.workflow?.sourceReader),
      policy: {
        ...policy,
        taskControlToolNames: undefined,
        skillProposalToolNames: undefined,
        codeTrailToolName: undefined,
        sessionControlEnterWorktreeAllowed: undefined,
        sessionControlExitWorktreeAllowed: undefined,
      },
      chromeEnabled,
      roleInstructions: input.roleInstructions ?? null,
      compactRoster:
        policy.isLeadRoot && policy.delegateRoleAllowed
          ? (input.promptEnvelope.compactRoster ?? null)
          : null,
      inputPermissionMode: input.permissionMode ?? null,
    }),
  }
}

export async function awaitDrainOrAbort(
  drainTask: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    await drainTask
    return
  }
  if (signal.aborted) return
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      drainTask,
      new Promise<void>((resolve) => {
        onAbort = () => resolve()
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export async function waitForDrainFrameOrWake<T>(params: {
  readonly next: Promise<T>
  readonly shouldBreak: () => boolean
  readonly isLiveOpen: () => boolean
  readonly setWakeCallback: (cb: (() => void) | undefined) => void
  readonly clearWakeCallback: (cb: () => void) => void
}): Promise<{ readonly kind: 'break' } | { readonly kind: 'frame'; readonly value: T }> {
  const state: {
    settled?:
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly error: unknown }
  } = {}
  let wakeWaiter: (() => void) | undefined
  void (async () => {
    try {
      state.settled = { ok: true, value: await params.next }
    } catch (error) {
      state.settled = { ok: false, error }
    }
    wakeWaiter?.()
  })()
  for (;;) {
    if (state.settled) {
      if (!state.settled.ok) throw state.settled.error
      return { kind: 'frame', value: state.settled.value }
    }
    if (params.shouldBreak()) return { kind: 'break' }
    if (!params.isLiveOpen()) {
      // oxlint-disable-next-line no-await-in-loop -- Live session closed while awaiting frame.
      return { kind: 'frame', value: await params.next }
    }
    // oxlint-disable-next-line no-await-in-loop -- Re-armable single-listener wake wait per SDK read.
    await new Promise<void>((resolve) => {
      const done = (): void => {
        params.clearWakeCallback(done)
        if (wakeWaiter === done) wakeWaiter = undefined
        resolve()
      }
      wakeWaiter = done
      params.setWakeCallback(done)
      if (state.settled) done()
    })
  }
}

export interface ClaudeLiveSessionSelection {
  readonly reuseLive?: ClaudeLiveSession | undefined
  readonly reuseModelUpdate?: string | undefined
  readonly persistentSignature?: ClaudeSessionReuseSignature | undefined
  readonly handoff?: ClaudeBackgroundHandoff | undefined
  readonly chromeProcessEnv?: NodeJS.ProcessEnv | undefined
}

/**
 * Unified live-session admission before `bindExecutor`:
 * - Persistent turns: hand off live background tasks, reuse idle session, update model in-session
 *   (falling back cleanly before executor binding if `setModel` fails), or close & restart.
 * - Isolated turns (`/plan`, workflow, `ephemeral_cold`, `recovery.expected`): close any idle
 *   persistent session sharing the key or `nativeSessionId` before resuming independently.
 */
export async function acquireClaudeLiveSession(params: {
  readonly liveSessions: ReadonlyMap<string, ClaudeLiveSession>
  readonly input: AgentRunInput
  readonly policy: ClaudeTurnPolicy
  readonly resolvedSessionId: string
  readonly startupDeadline: number
  readonly signal: AbortSignal
  readonly isDisposed?: (() => boolean) | undefined
  readonly verifyHandoff?: (
    session: ReturnType<typeof query>,
    catalogVersion: number,
  ) => Promise<void>
}): Promise<ClaudeLiveSessionSelection> {
  const { liveSessions, input, policy, resolvedSessionId, startupDeadline, signal, isDisposed } =
    params
  const throwIfCancelled = (): void => {
    if (signal.aborted || isDisposed?.()) {
      throw new AgentExecutionError('user_stopped', 'Claude turn was cancelled.', false)
    }
  }
  throwIfCancelled()
  const chrome = await resolveClaudeInChromeLaunch({
    allowChrome:
      (!policy.strictFrozenReadOnly || !!input.expectedBackgroundHandoff) && !policy.nativePlanning,
    cwd: input.cwd,
    signal,
  })
  throwIfCancelled()
  if (input.expectedBackgroundHandoff && !chrome.confirmed) {
    throw new ClaudeHandoffUnavailableError(
      'Claude Chrome settings could not be confirmed before handoff. Your message was not sent.',
    )
  }
  const chromeProcessEnv = buildClaudeChromeProcessEnv(process.env, chrome)
  const candidateSignature = buildClaudeSessionReuseSignature(
    input,
    policy,
    resolvedSessionId,
    chrome.enabled,
  )
  if (
    input.expectedBackgroundHandoff &&
    (!policy.persistentEligible ||
      input.expectedBackgroundHandoff.bindingGeneration !== (input.bindingGeneration ?? 1))
  ) {
    throw new ClaudeHandoffUnavailableError(
      'The original Claude binding is no longer eligible for handoff.',
    )
  }
  if (!policy.persistentEligible) {
    for (const existing of Array.from(liveSessions.values())) {
      const sameTarget =
        existing.key === candidateSignature.key ||
        (Boolean(input.nativeSessionId) &&
          existing.signature.nativeSessionId === input.nativeSessionId)
      if (!sameTarget) continue
      if (existing.isRetiring || existing.isIdle) {
        // oxlint-disable-next-line no-await-in-loop -- Bounded at most one matching live session per target.
        const exited = await existing.close()
        throwIfCancelled()
        if (!exited) {
          throw new ClaudeHandoffUnavailableError(
            'Previous Claude session did not exit before starting an isolated turn. Your message was not sent.',
          )
        }
      } else if (!existing.isClosed) {
        throw new ClaudeHandoffUnavailableError(
          'This Claude session is currently busy. Your message was not sent.',
        )
      }
    }
    return { chromeProcessEnv }
  }

  for (const other of Array.from(liveSessions.values())) {
    if (other.key === candidateSignature.key) continue
    if (other.signature.nativeSessionId !== resolvedSessionId) continue
    if (other.isRetiring || other.isIdle) {
      // oxlint-disable-next-line no-await-in-loop -- Bounded at most one matching live session per nativeSessionId.
      const exited = await other.close()
      throwIfCancelled()
      if (!exited) {
        throw new ClaudeHandoffUnavailableError(
          'Previous Claude session did not exit before restarting. Your message was not sent.',
        )
      }
    } else if (!other.isClosed) {
      throw new ClaudeHandoffUnavailableError(
        'This Claude session is currently busy. Your message was not sent.',
      )
    }
  }

  let reuseLive: ClaudeLiveSession | undefined
  let reuseModelUpdate: string | undefined
  let persistentSignature: ClaudeSessionReuseSignature | undefined
  let handoff: ClaudeBackgroundHandoff | undefined
  const expectedHandoff = input.expectedBackgroundHandoff
  let existing = liveSessions.get(candidateSignature.key)
  if (existing?.isRetiring) {
    if (expectedHandoff) {
      throw new ClaudeHandoffUnavailableError(
        'The original Claude background session is closing and could not hand off this Turn. Your message was not sent.',
      )
    }
    const exited = await existing.close()
    throwIfCancelled()
    if (!exited) {
      throw new ClaudeHandoffUnavailableError(
        'Previous Claude session did not exit before restarting. Your message was not sent.',
      )
    }
    existing = liveSessions.get(candidateSignature.key)
    if (existing?.isRetiring) {
      throw new ClaudeHandoffUnavailableError(
        'Previous Claude session did not exit before restarting. Your message was not sent.',
      )
    }
  }

  const matchesExpectedHandoff = (session: ClaudeLiveSession | undefined): boolean =>
    Boolean(
      !expectedHandoff ||
      (session &&
        !session.isClosed &&
        session.executorId === expectedHandoff.executorId &&
        session.signature.nativeSessionId === expectedHandoff.nativeSessionId &&
        (session.owner?.input.runId === expectedHandoff.runId ||
          (session.isIdle && session.lastOwnerRunId === expectedHandoff.runId))),
    )

  if (expectedHandoff && !matchesExpectedHandoff(existing)) {
    throw new ClaudeHandoffUnavailableError(
      'The original Claude background session is no longer available for handoff. Your message was not sent.',
    )
  }

  if (existing && !existing.isClosed) {
    throwIfCancelled()
    if (expectedHandoff && existing.backgroundHandoffHandler) {
      const launch = existing.handoffSignature(input, policy, resolvedSessionId, chrome.enabled)
      if (launch) {
        throwIfCancelled()
        let received
        try {
          const hasSkills = Boolean(input.promptEnvelope.skillInvocation)
          const verifiedCatalogVersion = existing.skillCatalogVersion
          if (hasSkills && existing.query) {
            await params.verifyHandoff?.(existing.query, verifiedCatalogVersion)
            if (existing.skillCatalogVersion !== verifiedCatalogVersion) {
              throw new ClaudeHandoffUnavailableError(
                'The native Skill catalog changed before handoff. Your message was not sent.',
              )
            }
          }
          throwIfCancelled()
          if (matchesExpectedHandoff(existing))
            received = await existing.backgroundHandoffHandler?.(
              signal,
              input.host?.lifecycle?.prepareBackgroundHandoff,
              hasSkills ? () => existing.skillCatalogVersion === verifiedCatalogVersion : undefined,
            )
        } catch (error) {
          if (error instanceof AgentExecutionError && error.kind === 'permission_blocked')
            throw error
          throwIfCancelled()
          throw new ClaudeHandoffUnavailableError(
            'Claude background handoff could not be committed. Your message was not sent.',
          )
        }
        if (received) {
          handoff = received
          reuseLive = existing
          persistentSignature = launch
        } else throwIfCancelled()
      }
    }
    // A prepared writer cannot reuse a parked Query after losing its lease predecessor.
    if (
      !reuseLive &&
      input.host?.lifecycle?.prepareBackgroundHandoff &&
      input.turnWriteAccess === 'write'
    )
      throw new ClaudeHandoffUnavailableError(
        'The Claude background owner changed. Your message was not sent.',
      )
    if (!reuseLive && !existing.isClosed) {
      throwIfCancelled()
      if (existing.isIdle) {
        const transition = decideClaudeSessionTransition(
          existing.signature,
          candidateSignature,
          typeof existing.query?.setModel === 'function',
        )
        if (transition.type === 'reuse') {
          reuseLive = existing
          persistentSignature = candidateSignature
        } else if (transition.type === 'update_model_in_session') {
          reuseLive = existing
          reuseModelUpdate = transition.model
          // Updating the model does not replace the Query's startup tool catalog.
          persistentSignature = {
            ...candidateSignature,
            taskControls: Boolean(existing.signature.taskControls),
            requestSessionTitle: existing.signature.requestSessionTitle,
            codeTrail: Boolean(existing.signature.codeTrail),
            skillProposals: Boolean(existing.signature.skillProposals),
            enterWorktree: Boolean(existing.signature.enterWorktree),
            exitWorktree: Boolean(existing.signature.exitWorktree),
          }
        } else if (expectedHandoff) {
          throw new ClaudeHandoffUnavailableError(
            'The original Claude background session settings changed before handoff. Your message was not sent.',
          )
        } else {
          throwIfCancelled()
          const exited = await existing.close()
          throwIfCancelled()
          if (!exited) {
            throw new ClaudeHandoffUnavailableError(
              'Previous Claude session did not exit before restarting. Your message was not sent.',
            )
          }
          persistentSignature = candidateSignature
        }
      } else {
        throw new ClaudeHandoffUnavailableError(
          'This Claude session is currently busy. Your message was not sent.',
        )
      }
    } else if (!reuseLive && expectedHandoff) {
      throw new ClaudeHandoffUnavailableError(
        'The original Claude background session closed before handoff. Your message was not sent.',
      )
    } else if (!reuseLive) {
      if (existing.isRetiring) {
        const exited = await existing.close()
        throwIfCancelled()
        if (!exited) {
          throw new ClaudeHandoffUnavailableError(
            'Previous Claude session did not exit before restarting. Your message was not sent.',
          )
        }
      }
      persistentSignature = candidateSignature
    }
  } else {
    persistentSignature = candidateSignature
  }

  if (reuseLive && reuseModelUpdate && reuseLive.query) {
    throwIfCancelled()
    try {
      await withDeadline(
        reuseLive.query.setModel(reuseModelUpdate),
        Math.max(1, Math.min(10_000, startupDeadline - Date.now())),
        signal,
      )
    } catch (error) {
      if (signal.aborted) throw error
      const exited = await reuseLive.close()
      if (!exited) throw error
      reuseLive = undefined
      reuseModelUpdate = undefined
      persistentSignature = candidateSignature
    }
  }

  return { reuseLive, reuseModelUpdate, persistentSignature, handoff, chromeProcessEnv }
}
