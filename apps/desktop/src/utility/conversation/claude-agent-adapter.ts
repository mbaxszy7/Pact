import type { query } from '@anthropic-ai/claude-agent-sdk'

import { randomUUID } from 'node:crypto'

import type {
  AgentAdapter,
  LiveBackgroundHandoffProjectionState,
  LiveBackgroundTurn,
  PostTerminalSuccessor,
  AgentNativeCheckContext,
  AgentNativeCheckOperation,
  AgentNativeForkBoundary,
  AgentNativeForkInput,
  AgentNativeForkInspection,
  AgentNativeForkResult,
  AgentNativeForkSourceInput,
  AgentNativeProbeInput,
  AgentRunInput,
  AgentSteerInput,
  AgentSteerResult,
  AgentTitleEnrichmentInput,
} from '@pact/agent-runtime'
import type { NativeProbeResult, NormalizedAgentEvent, SkillBinding } from '@pact/contracts'
import type { LogicalIpcWorkerTraffic } from '@pact/shared/logical-ipc-traffic'

import { LEAD_ROLE_ID } from '@pact/contracts'

import type { ClaudeLiveSession } from './claude/live-session'

import { AgentExecutionError } from './agent-execution-error'
import { peekCachedClaudeInChromeEnabled } from './claude/chrome-default'
import { ClaudeLifecycleCoordinator } from './claude/fork-and-rebuild'
import { withDeadline } from './claude/permissions-and-settings'
import { ClaudeTurnSession } from './claude/turn-session'
import {
  CLAUDE_TITLE_TIMEOUT_MS,
  type ClaudeAdapterRuntime,
  type ClaudeAgentDependencies,
  type ClaudeBackgroundRunOwner,
  type ClaudeRecordableEvidence,
} from './claude/types'
import { NativeCheckOperation } from './native-check-operation'
import { NativeForkFiles } from './native-fork-files'
import { freezeNativeJsonFrame } from './native-json-encoder'
import { NativeWorkingMemory } from './native-working-memory'

export { CLAUDE_TITLE_TIMEOUT_MS }

export class ClaudeAgentAdapter implements AgentAdapter {
  readonly id = 'claude' as const
  private readonly runtime: ClaudeAdapterRuntime
  private readonly lifecycle: ClaudeLifecycleCoordinator

  get executorId(): string {
    return this.runtime.latestExecutorId
  }

  constructor(
    executablePath: string,
    dependencies?: ClaudeAgentDependencies,
    ipcTraffic?: LogicalIpcWorkerTraffic,
  ) {
    const evidenceCacheWork = new NativeWorkingMemory().reserve(0)
    const nativeEvidence = new Map<string, NativeProbeResult>()
    const activeControllers = new Set<AbortController>()
    const activeSessions = new Set<ReturnType<typeof query>>()
    const liveSessions = new Map<string, ClaudeLiveSession>()
    const backgroundDrains = new Set<Promise<void>>()
    const backgroundRuns = new Map<string, ClaudeBackgroundRunOwner>()
    const forkInitializing = new Set<string>()

    let disposed = false
    const nativeCheck = new NativeCheckOperation(() => !disposed)
    const nativeForkFiles = new NativeForkFiles(ipcTraffic, (signal, physicalCompletion) =>
      nativeCheck.observeRequest(signal, physicalCompletion),
    )

    const runtime: ClaudeAdapterRuntime = {
      id: 'claude',
      executablePath,
      dependencies,
      evidenceCacheWork,
      nativeEvidence,
      activeControllers,
      activeSessions,
      liveSessions,
      backgroundDrains,
      backgroundRuns,
      coldExits: new Set(),
      nativeForkFiles,
      nativeCheck,
      forkInitializing,
      latestExecutorId: randomUUID(),
      get disposed() {
        return disposed
      },
      set disposed(value: boolean) {
        disposed = value
      },
      hookOnFailureSupported: undefined,
      skillCatalogChanged: undefined,
      hasActiveBackgroundWork: (runId?: string) => this.hasActiveBackgroundWork(runId),
      hasLiveBackgroundWork: (runId?: string) => this.hasLiveBackgroundWork(runId),
      hasActiveResources: () => this.hasActiveResources(),
      admitEvidenceCache: () => this.admitEvidenceCache(),
      evictOldestIdleLiveSession: async () => {
        const idle = [...liveSessions.values()].find((candidate) => candidate.isIdle)
        if (!idle) return false
        return await idle.close()
      },
      recordEvidence: (input, nativeSessionId, fact, options) =>
        this.recordEvidence(input, nativeSessionId, fact, options),
    }

    this.runtime = runtime
    this.lifecycle = new ClaudeLifecycleCoordinator(runtime)
  }

  setSkillCatalogListener(listener: (() => void) | undefined): void {
    this.runtime.skillCatalogChanged = listener
  }

  retireSourceGrant(owner: { runId: string; grant: string }): void {
    const source = this.runtime.backgroundRuns.get(owner.runId)?.sourceGrant
    if (source?.runId === owner.runId && source.grant === owner.grant) {
      source.active = false
      this.runtime.backgroundRuns.get(owner.runId)?.sourceReader?.retire()
    }
  }

  async probe(): Promise<{ id: 'claude'; available: true }> {
    return { id: 'claude', available: true }
  }

  prepareNativeFork(
    input: AgentNativeForkSourceInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkBoundary> {
    return this.lifecycle.prepareNativeFork(input, signal)
  }

  forkNativeContext(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult> {
    return this.lifecycle.forkNativeContext(input, signal)
  }

  inspectNativeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkInspection> {
    return this.lifecycle.inspectNativeFork(input, signal)
  }

  initializeNativeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult> {
    return this.lifecycle.initializeNativeFork(input, signal)
  }

  probeNativeStatus(input: AgentNativeProbeInput, signal: AbortSignal): Promise<NativeProbeResult> {
    return this.lifecycle.probeNativeStatus(input, signal)
  }

  beginNativeStatusCheck(
    input: AgentNativeProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<NativeProbeResult> {
    return this.lifecycle.beginNativeStatusCheck(input, signal, context)
  }

  discoverSkills(cwd: string, signal: AbortSignal): Promise<SkillBinding[]> {
    return this.lifecycle.discoverSkills(cwd, signal)
  }

  async steer(input: AgentSteerInput, signal: AbortSignal): Promise<AgentSteerResult> {
    const owner = this.runtime.backgroundRuns.get(input.runId)
    return owner?.steer
      ? owner.steer(input, signal)
      : { status: 'rejected', reason: 'The target execution is no longer available for steering.' }
  }

  backgroundWork(runId: string, executorId: string): 'working' | 'stoppable' | undefined {
    const owner = this.runtime.backgroundRuns.get(runId)
    return owner?.executorId === executorId ? owner.work?.() : undefined
  }

  projectedBackgroundWork(runId: string, executorId: string): 'working' | 'stoppable' | undefined {
    const owner = this.runtime.backgroundRuns.get(runId)
    return owner?.executorId === executorId ? owner.projectedWork?.() : undefined
  }

  backgroundWorkStartedAt(runId: string, executorId: string): string | undefined {
    if (!executorId || this.runtime.disposed) return undefined
    const owner = this.runtime.backgroundRuns.get(runId)
    if (owner?.executorId !== executorId || owner.observation.signal.aborted) return undefined
    return owner.backgroundStartedAt?.()
  }

  async stopBackgroundWork(runId: string, executorId: string, signal: AbortSignal): Promise<void> {
    const owner = this.runtime.backgroundRuns.get(runId)
    if (owner?.executorId !== executorId || owner.work?.() !== 'stoppable' || !owner.stopWork)
      throw new Error('The original Claude background work is no longer available to stop.')
    await owner.stopWork(signal)
  }

  isBackgroundWakeRunning(runId: string, executorId: string): boolean {
    const owner = this.runtime.backgroundRuns.get(runId)
    return owner?.executorId !== executorId || owner.isWakeRunning()
  }

  isPostTerminalDraining(runId: string, executorId: string): boolean {
    const owner = this.runtime.backgroundRuns.get(runId)
    return owner?.executorId === executorId && owner.isPostTerminalDraining()
  }

  hasExecutor(executorId: string, runId?: string): boolean {
    if (runId) return this.runtime.backgroundRuns.get(runId)?.executorId === executorId
    return [...this.runtime.backgroundRuns.values()].some(
      (owner) => owner.executorId === executorId,
    )
  }

  backgroundWriteCapable(runId: string, executorId: string): boolean | undefined {
    for (const live of this.runtime.liveSessions.values()) {
      if (!live.isClosed && live.executorId === executorId && live.owner?.input.runId === runId)
        return live.startupWriteCapable
    }
    return undefined
  }

  projectTurnWithLiveBackground(input: LiveBackgroundTurn): LiveBackgroundHandoffProjectionState {
    if (this.isBackgroundWakeRunning(input.runId, input.executorId)) return 'unavailable'
    const roleId = input.roleId ?? LEAD_ROLE_ID
    const chromeEnabled = peekCachedClaudeInChromeEnabled({ allowChrome: true, cwd: input.cwd })
    let sawUnconfirmed = false
    for (const live of this.runtime.liveSessions.values()) {
      if (live.signature.sessionId === input.sessionId && live.signature.roleId === roleId) {
        if (
          this.runtime.hookOnFailureSupported === false &&
          input.turnWriteAccess === 'read_only' &&
          roleId === LEAD_ROLE_ID &&
          input.roleCapability === 'write' &&
          !live.owner?.input.isSideChat
        )
          continue
        const state = live.projectHandOffBackground({ ...input, chromeEnabled })
        if (state === 'available') return 'available'
        if (state === 'unconfirmed') sawUnconfirmed = true
      }
    }
    return sawUnconfirmed ? 'unconfirmed' : 'unavailable'
  }

  closeUnattachedSuccessor(runId: string) {
    for (const live of this.runtime.liveSessions.values())
      if (live.successor?.request.runId === runId) void live.close()
  }

  private successorOwner(turn: LiveBackgroundTurn) {
    const chromeEnabled = peekCachedClaudeInChromeEnabled({ allowChrome: true, cwd: turn.cwd })
    for (const live of this.runtime.liveSessions.values()) {
      if (live.projectHandOffBackground({ ...turn, chromeEnabled }, true) === 'available')
        return live.owner
    }
    return undefined
  }

  canAcceptPostTerminalSuccessor(turn: LiveBackgroundTurn): boolean {
    return Boolean(this.successorOwner(turn))
  }

  async submitPostTerminalSuccessor(request: PostTerminalSuccessor): Promise<void> {
    const owner = this.successorOwner(request.turn)
    if (!owner) throw new Error('The post-terminal Claude owner changed.')
    await owner.submitSuccessor(request)
  }

  canAcceptTurnWithLiveBackground(input: LiveBackgroundTurn): boolean {
    return this.projectTurnWithLiveBackground(input) === 'available'
  }

  run(input: AgentRunInput, signal: AbortSignal): AsyncIterable<NormalizedAgentEvent> {
    return new ClaudeTurnSession(this.runtime, input, signal).run()
  }

  async enrichTitle(
    input: AgentTitleEnrichmentInput,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (this.runtime.disposed || signal.aborted) return undefined
    return withDeadline(
      this.lifecycle.sessionTitle(input.nativeSessionId, input.cwd),
      CLAUDE_TITLE_TIMEOUT_MS,
      signal,
    ).catch(() => undefined)
  }

  async dispose(): Promise<void> {
    this.runtime.skillCatalogChanged = undefined
    this.runtime.disposed = true
    this.runtime.nativeCheck.cancel()
    this.runtime.nativeEvidence.clear()
    this.runtime.evidenceCacheWork.release()
    await this.runtime.nativeForkFiles.dispose()
    for (const controller of this.runtime.activeControllers) controller.abort()
    const live = [...this.runtime.liveSessions.values()]
    const sessions = [...this.runtime.activeSessions]
    for (const session of sessions) session.close()
    const liveCloseResults = await Promise.allSettled(live.map((entry) => entry.close()))
    await Promise.allSettled([
      ...sessions.map((session) => session.return(undefined)),
      ...this.runtime.backgroundDrains,
    ])
    for (const owner of this.runtime.backgroundRuns.values()) {
      owner.observation.abort()
    }
    this.runtime.activeControllers.clear()
    this.runtime.forkInitializing.clear()
    this.runtime.backgroundRuns.clear()
    const anyRetiring =
      liveCloseResults.some((result) => result.status === 'fulfilled' && !result.value) ||
      [...this.runtime.liveSessions.values()].some((entry) => entry.isRetiring)
    if (!anyRetiring) {
      this.runtime.liveSessions.clear()
      this.runtime.activeSessions.clear()
    }
    await this.runtime.nativeCheck.join()
    if (anyRetiring) {
      throw new Error('One or more Claude processes did not exit before disposal finished.')
    }
  }

  whenPhysicallyReleased(): Promise<void> | undefined {
    const exits = [...this.runtime.liveSessions.values()].flatMap(
      (session) => session.whenPhysicallyReleased() ?? [],
    )
    exits.push(...this.runtime.coldExits)
    return exits.length ? Promise.all(exits).then(() => undefined) : undefined
  }

  hasLiveBackgroundWork(runId?: string, executorId?: string): boolean {
    if (runId) {
      const owner = this.runtime.backgroundRuns.get(runId)
      return !!owner && (!executorId || owner.executorId === executorId)
    }
    for (const owner of this.runtime.backgroundRuns.values()) {
      if (owner.isDetached()) return true
    }
    return false
  }

  hasActiveResources(): boolean {
    return (
      this.runtime.coldExits.size > 0 ||
      this.runtime.nativeCheck.active ||
      this.runtime.nativeForkFiles.active ||
      this.runtime.forkInitializing.size > 0 ||
      this.hasLiveBackgroundWork() ||
      [...this.runtime.liveSessions.values()].some((entry) => entry.isRetiring)
    )
  }

  hasActiveBackgroundWork(runId?: string, executorId?: string): boolean {
    return runId ? this.hasLiveBackgroundWork(runId, executorId) : this.hasActiveResources()
  }

  diagnostics(): { activeQueries: number; activeSessions: number } {
    return {
      activeQueries: this.runtime.activeControllers.size,
      activeSessions: this.runtime.activeSessions.size,
    }
  }

  private admitEvidenceCache(): void {
    const bytes = (): number =>
      [...this.runtime.nativeEvidence.values()].reduce(
        (sum, entry) => sum + freezeNativeJsonFrame(entry),
        0,
      )
    while (this.runtime.nativeEvidence.size > 8 || bytes() > 16 * 1024 * 1024)
      this.runtime.nativeEvidence.delete(this.runtime.nativeEvidence.keys().next().value!)
    for (;;) {
      try {
        this.runtime.evidenceCacheWork.resize(bytes())
        return
      } catch (error) {
        if (!(error instanceof AgentExecutionError) || !this.runtime.nativeEvidence.size)
          throw error
        // Cache pressure never discards the live durable Native evidence callback.
        this.runtime.nativeEvidence.delete(this.runtime.nativeEvidence.keys().next().value!)
      }
    }
  }

  private recordEvidence(
    input: AgentRunInput,
    nativeSessionId: string,
    fact: ClaudeRecordableEvidence,
    options?: { readonly includeTurnId?: boolean | undefined; readonly executorId?: string },
  ): void {
    const includeTurnId = fact.kind === 'missing' ? false : (options?.includeTurnId ?? false)
    const owner = this.runtime.backgroundRuns.get(input.runId)
    const executorId = options?.executorId ?? owner?.executorId
    if (!executorId || (owner && owner.executorId !== executorId)) return
    const evidence: NativeProbeResult = {
      ...fact,
      identity: {
        sessionId: input.sessionId,
        agentId: this.id,
        runId: input.runId,
        requestId: input.runId,
        nativeSessionId,
        bindingGeneration: input.bindingGeneration ?? 1,
        executorId,
        ...(includeTurnId ? { nativeTurnId: input.runId } : {}),
      },
    }
    if (!this.runtime.disposed) {
      this.runtime.nativeEvidence.delete(input.runId)
      this.runtime.nativeEvidence.set(input.runId, evidence)
      this.admitEvidenceCache()
    }
    input.host?.lifecycle?.recordNativeEvidence?.(evidence)
  }
}
