import type { AgentNativeCheckOperation, AgentNativeCheckContext } from '@pact/agent-runtime'
import type { AgentRun, NativeCheckPhysicalOwner } from '@pact/contracts'

import { AgentExecutionError } from './agent-execution-error'

/** One read-only check per Adapter; the Conversation retains the shared operation slot. */
export class NativeCheckOperation {
  private owner:
    | {
        signal: AbortSignal
        controller: AbortController
        requests: Set<Promise<unknown>>
        completion: Promise<void>
        context?: AgentNativeCheckContext | undefined
      }
    | undefined

  constructor(private readonly isCurrent: () => boolean) {}

  get active(): boolean {
    return this.owner !== undefined
  }

  observeRequest(signal: AbortSignal | undefined, physicalCompletion: Promise<unknown>): void {
    const owner = this.owner
    if (!owner || owner.signal !== signal) return
    owner.requests.add(physicalCompletion)
    // Transport completion resolves only on a real reply/not-sent result or physical close.
    void physicalCompletion.then(
      () => owner.requests.delete(physicalCompletion),
      () => undefined,
    )
  }

  contextFor(signal: AbortSignal): AgentNativeCheckContext | undefined {
    return this.owner?.signal === signal ? this.owner.context : undefined
  }

  recordPhysicalOwner(signal: AbortSignal, owner: NativeCheckPhysicalOwner): void {
    this.contextFor(signal)?.recordPhysicalOwner(owner)
  }

  begin<T>(
    inputSignal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<T> {
    if (this.owner)
      return {
        result: Promise.reject(
          new AgentExecutionError(
            'runtime_incompatible',
            'The previous native check still owns physical resources.',
            false,
          ),
        ),
        physicalCompletion: Promise.resolve(),
      }
    const controller = new AbortController()
    const signal = AbortSignal.any([inputSignal, controller.signal])
    const owner = {
      signal,
      controller,
      requests: new Set<Promise<unknown>>(),
      completion: Promise.resolve(),
      context,
    }
    this.owner = owner
    // Register ownership before any asynchronous preparation can start.
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted()
      if (!this.isCurrent())
        throw new AgentExecutionError(
          'agent_process_crash',
          'The native Adapter is shutting down.',
          false,
        )
      return operation(signal)
    })
    const physicalCompletion = result
      .then(
        () => undefined,
        () => undefined,
      )
      .then(async () => {
        await Promise.all(owner.requests)
        if (this.owner === owner) this.owner = undefined
        return undefined
      })
    owner.completion = physicalCompletion
    return { result, physicalCompletion }
  }

  async join(): Promise<void> {
    await this.owner?.completion
  }

  cancel(): void {
    this.owner?.controller.abort()
  }
}

export function waitForSilentPreemption(
  sameAdapterCompletions: ReadonlyArray<Promise<unknown>>,
  otherCompletions: ReadonlyArray<Promise<unknown>>,
  hasCapacity: () => boolean,
  timeoutMs: number,
  subscribeCapacityWake?: (wake: () => void) => () => void,
): Promise<boolean> {
  if (timeoutMs <= 0) return Promise.resolve(false)
  let sameSettled = 0
  return new Promise<boolean>((resolve) => {
    let settled = false
    let unsubscribeWake: (() => void) | undefined
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribeWake?.()
      unsubscribeWake = undefined
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    const check = (): void => {
      if (!settled && sameSettled >= sameAdapterCompletions.length && hasCapacity()) finish(true)
    }
    unsubscribeWake = subscribeCapacityWake?.(check)
    check()
    for (const completion of sameAdapterCompletions) {
      void completion.then(
        () => {
          sameSettled += 1
          check()
          return undefined
        },
        () => undefined,
      )
    }
    for (const completion of otherCompletions) {
      void completion.then(check, check)
    }
  })
}

export function buildClaudeConfirmedTerminal(
  run: AgentRun | undefined,
  targetNativeSessionId: string,
  generation: number,
) {
  if (
    !run ||
    run.agentId !== 'claude' ||
    run.dispatchPhase !== 'ended' ||
    run.controlDisposition === 'abandoned' ||
    run.nativeSessionId !== targetNativeSessionId ||
    (run.bindingGeneration ?? 1) !== generation ||
    !run.nativeTurnId
  ) {
    return undefined
  }
  return {
    confirmedTerminal: {
      kind: 'ended' as const,
      source: 'stored_terminal' as const,
      identity: {
        sessionId: run.sessionId,
        agentId: run.agentId,
        requestId: run.id,
        runId: run.id,
        nativeSessionId: targetNativeSessionId,
        nativeTurnId: run.nativeTurnId,
        bindingGeneration: generation,
        ...(run.executorId ? { executorId: run.executorId } : {}),
      },
      ...(run.nativeOutcome ? { outcome: run.nativeOutcome } : {}),
    },
  }
}
