import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import { MAX_SESSION_OPERATIONS } from '@pact/agent-runtime'
import { agentCapacityMessageKeys, MAX_AGENT_OPERATIONS, type RpcResult } from '@pact/contracts'

import type { ConversationRuntimeCore } from './conversation-runtime-core'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { AGY_MAX_CONTEXTS, AGY_BACKGROUND_CONTEXTS } from './agy-acp/protocol'
import { resolveEffectiveAgyAppDataDir } from './agy/native-storage-client'
import {
  adapterKeyForSlot,
  MAX_ADAPTER_SLOTS,
  MAX_IDLE_CACHED_ADAPTERS,
  selectIdleAdapterForEviction,
  computeAdapterEvictionPriority,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  type AdapterSlotReservation,
  type AdmissionClass,
  type CachedAdapter,
} from './conversation-types'

type CapacitySnapshot = NonNullable<DiagnosticEvent['capacity']>
type Resource = CapacitySnapshot['resource']

export class SlotCapacityError extends Error {
  constructor(readonly resource: Resource) {
    super(
      resource === 'provider'
        ? 'No Antigravity context is available.'
        : 'No idle Agent Adapter slot is available.',
    )
  }
}

export function executionCapacityFailure(core: ConversationRuntimeCore) {
  return capacityFailure(
    core,
    'execution',
    core.gate.operationCount() >= MAX_AGENT_OPERATIONS
      ? MAX_AGENT_OPERATIONS
      : MAX_SESSION_OPERATIONS,
  )
}
export function capacityFailure(
  core: ConversationRuntimeCore,
  resource: Resource,
  limit?: number,
): RpcResult<never> {
  const maximum =
    limit ??
    (resource === 'provider'
      ? AGY_MAX_CONTEXTS
      : resource === 'adapter'
        ? MAX_ADAPTER_SLOTS
        : MAX_AGENT_OPERATIONS)
  const pinned = pinnedAdapterSlotBreakdown(core)
  const active = core.activeExecutions.size
  const adapters = [...core.adapters.entries()]
  const capacity: CapacitySnapshot = {
    resource,
    active,
    preparing: Math.max(0, core.gate.operationCount() - active),
    background: core.gate.backgroundOperationCount(),
    pinned: pinned.size,
    idle: adapters.filter(([key]) => !pinned.has(key)).length,
    retiring: adapters.filter(([, entry]) => entry.disposalState).length,
    limit: maximum,
  }
  recordDiagnostic({
    operation: 'send',
    phase: 'blocked',
    level: 'warn',
    code: 'AGENT_CAPACITY',
    capacity,
  })
  const message = {
    execution: `All ${maximum} Agent operation slots are busy. Try again when an operation finishes.`,
    adapter: `All ${maximum} Agent Adapter slots are in use or closing. Try again when a slot is released.`,
    provider: `Antigravity capacity is unavailable (limit: ${maximum}). Try again when a slot is released.`,
  }[resource]
  return {
    ok: false,
    error: {
      code: 'AGENT_CAPACITY',
      message,
      messageKey: agentCapacityMessageKeys[resource],
      messageParams: { limit: maximum },
    },
  }
}

export function agyPoolKey(
  executablePath: string,
  config = resolveEffectiveAgyAppDataDir(),
): string {
  return JSON.stringify([executablePath, config])
}

// An adapter can own multiple turns. Count physical leases and not-yet-leased
// operations separately. Only the exact token / execution may transfer a slot.
export function agyCapacityLimit(
  core: ConversationRuntimeCore,
  poolKey: string,
  admission: AdmissionClass,
  adapterKey?: string,
  ignoreToken?: symbol,
  ownSignal?: AbortSignal,
) {
  const pool = core.agyConnectionPools.get(poolKey)
  let total = pool?.activeLeaseCount ?? 0
  let background = pool?.backgroundLeaseCount ?? 0
  function add(bg: boolean) {
    total++
    if (bg) background++
  }
  for (const [token, slot] of core.adapterSlotReservations) {
    if (slot.poolKey === poolKey && !(token === ignoreToken && slot.key === adapterKey))
      add(slot.admissionClass === 'background')
  }
  for (const [key, entry] of core.adapters) {
    if (entry.poolKey !== poolKey) continue
    for (const prep of core.preparingSends.values()) {
      if (
        !prep.transferredToRun &&
        prep.adapter === entry.adapter &&
        !(key === adapterKey && ownSignal === prep.controller.signal)
      )
        add(false)
    }
    for (const exec of core.activeExecutions.values()) {
      if (
        exec.adapter !== entry.adapter ||
        pool?.holdsRun?.(exec.run.id) ||
        (key === adapterKey && ownSignal === exec.abortController.signal)
      )
        continue
      add(exec.background ?? !!exec.run.delegationId)
    }
    // Fork holds its adapter across inspection. Transfer its reservation to
    // the native lease by operation ID, including any nested candidate probe.
    for (const fork of core.nativeForks.values()) {
      if (
        fork.activeAdapters?.has(entry.adapter) &&
        fork.controller.signal !== ownSignal &&
        !(fork.operationId && pool?.holdsRun?.(fork.operationId))
      )
        add(false)
    }
    const analytical = core.triage?.ownerId(entry.sessionId)
    if (analytical && core.triage.owns(entry.adapter) && !pool?.holdsRun?.(analytical)) add(true)
  }
  if (total >= AGY_MAX_CONTEXTS) return AGY_MAX_CONTEXTS
  if (admission === 'background' && background >= AGY_BACKGROUND_CONTEXTS)
    return AGY_BACKGROUND_CONTEXTS
  return undefined
}

// Between the first probe and SQLite commit, a physical check may also take a lease.
export function assertAgySendCapacity(
  core: ConversationRuntimeCore,
  path: string,
  adapter: CachedAdapter['adapter'] | undefined,
  slot: AdapterSlotReservation | undefined,
  signal: AbortSignal,
) {
  const key =
    slot?.adapterKey ?? [...core.adapters].find(([, entry]) => entry.adapter === adapter)?.[0]
  if (agyCapacityLimit(core, agyPoolKey(path), 'foreground', key, slot?.token, signal))
    throw new SlotCapacityError('provider')
}

export function pinnedAdapterSlotBreakdown(
  core: ConversationRuntimeCore,
  ignoreToken?: symbol,
): Map<string, AdmissionClass> {
  const pinned = new Map<string, AdmissionClass>()
  const mark = (key: string, admissionClass: AdmissionClass): void => {
    const prior = pinned.get(key)
    if (!prior || admissionClass === 'foreground') {
      pinned.set(key, admissionClass)
    }
  }
  for (const [token, reserved] of core.adapterSlotReservations.entries()) {
    if (token !== ignoreToken) mark(reserved.key, reserved.admissionClass)
  }
  for (const [key, candidate] of core.adapters.entries()) {
    if (candidate.disposalState) {
      mark(key, candidate.disposalState.admissionClass)
      continue
    }
    if (
      isCachedAdapterIdleEligible(core, candidate, key, ignoreToken ? [ignoreToken] : undefined)
    ) {
      continue
    }
    const hasBackgroundReservation = pinned.get(key) === 'background'
    const a = candidate.adapter
    const hasForegroundOwner =
      core.occupiedRecoveryAdapters.has(a) ||
      [...core.skillDiscoveries.values()].some((owner) => owner.adapter === a) ||
      [...core.preparingSends.values()].some((preparing) => preparing.adapter === a) ||
      (key === adapterKeyForSlot(candidate.sessionId, candidate.agentId) &&
        [...core.preparingContinuations.values()].some(
          (preparing) =>
            preparing.sessionId === candidate.sessionId &&
            preparing.protectedAgentId === candidate.agentId,
        )) ||
      [...core.nativeForks.values()].some((owner) => Boolean(owner.activeAdapters?.has(a))) ||
      [...core.nativeChecks.values()].some((owner) => owner.adapter === a && !owner.silent) ||
      [...core.activeExecutions.values()].some(
        (execution) =>
          execution.adapter === a && !(execution.background ?? execution.run.delegationId),
      ) ||
      [...core.nativeObservations.values()].some(
        (owner) => owner.adapter === a && !owner.background,
      )
    const hasBackgroundOwner =
      core.triage?.owns(a) ||
      [...core.nativeChecks.values()].some((owner) => owner.adapter === a && owner.silent) ||
      [...core.activeExecutions.values()].some(
        (execution) =>
          execution.adapter === a && Boolean(execution.background ?? execution.run.delegationId),
      ) ||
      [...core.nativeObservations.values()].some(
        (owner) => owner.adapter === a && Boolean(owner.background),
      )
    mark(
      key,
      hasForegroundOwner || (!hasBackgroundOwner && !hasBackgroundReservation)
        ? 'foreground'
        : 'background',
    )
  }
  return pinned
}

export function isCachedAdapterIdleEligible(
  core: ConversationRuntimeCore,
  candidate: CachedAdapter,
  adapterKey?: string,
  ignoreTokens?: readonly (symbol | undefined)[],
): boolean {
  if (candidate.disposalState) return false
  if (
    adapterKey &&
    [...core.adapterSlotReservations.entries()].some(
      ([token, reserved]) => reserved.key === adapterKey && !ignoreTokens?.includes(token),
    )
  )
    return false
  const a = candidate.adapter
  return (
    !core.triage?.owns(a) &&
    !core.occupiedRecoveryAdapters.has(a) &&
    !(a.hasActiveResources?.() ?? a.hasActiveBackgroundWork?.()) &&
    [...core.nativeObservations.values()].every((owner) => owner.adapter !== a) &&
    [...core.nativeChecks.values()].every((owner) => owner.adapter !== a) &&
    [...core.skillDiscoveries.values()].every((owner) => owner.adapter !== a) &&
    [...core.activeExecutions.values()].every((execution) => execution.adapter !== a) &&
    [...core.preparingSends.values()].every((preparing) => preparing.adapter !== a) &&
    ((adapterKey !== undefined &&
      adapterKey !== adapterKeyForSlot(candidate.sessionId, candidate.agentId)) ||
      [...core.preparingContinuations.values()].every(
        (preparing) =>
          preparing.sessionId !== candidate.sessionId ||
          preparing.protectedAgentId !== candidate.agentId,
      )) &&
    [...core.nativeForks.values()].every((owner) => !owner.activeAdapters?.has(a))
  )
}

export function exceedsIdleLimit(core: ConversationRuntimeCore): boolean {
  if (core.adapters.size <= MAX_IDLE_CACHED_ADAPTERS) return false
  let idle = 0
  for (const [key, entry] of core.adapters) {
    if (isCachedAdapterIdleEligible(core, entry, key) && ++idle > MAX_IDLE_CACHED_ADAPTERS)
      return true
  }
  return false
}

export function selectIdleVictim(
  core: ConversationRuntimeCore,
  failed: ReadonlySet<string>,
  acquiringSessionId?: string,
) {
  const parent = acquiringSessionId
    ? core.sessions.find(acquiringSessionId)?.parentSessionId
    : undefined
  return selectIdleAdapterForEviction(
    core.adapters,
    failed,
    (candidate, key) => isCachedAdapterIdleEligible(core, candidate, key),
    (sessionId, key) => {
      const warmLead =
        !acquiringSessionId &&
        key === adapterKeyForSlot(sessionId, 'codex') &&
        core.delegations.hasActiveSessionDelegation(sessionId)
      return warmLead
        ? 4
        : computeAdapterEvictionPriority(
            sessionId,
            acquiringSessionId,
            parent,
            core.interestedSessionIds,
            (id) => core.sessions.find(id)?.parentSessionId,
          )
    },
  )
}

export function hasAgySibling(core: ConversationRuntimeCore, candidate: CachedAdapter): boolean {
  for (const entry of core.adapters.values()) {
    if (
      entry !== candidate &&
      !entry.disposalState &&
      entry.agentId === 'agy' &&
      entry.sessionId === candidate.sessionId &&
      entry.cwd === candidate.cwd
    )
      return true
  }
  return false
}

export interface SlotOptions {
  admissionClass?: AdmissionClass
  agyExecutable?: string | undefined
  allowFanoutRebind?: boolean
  rejectProviderBusy?: boolean
}

export function reserveAdapterSlot(
  core: ConversationRuntimeCore,
  adapterKey: string,
  options: SlotOptions,
): AdapterSlotReservation | undefined {
  const admissionClass = options.admissionClass ?? 'foreground'
  const poolKey = options.agyExecutable ? agyPoolKey(options.agyExecutable) : undefined
  if (poolKey) {
    const limit = agyCapacityLimit(core, poolKey, admissionClass, adapterKey)
    if (limit) {
      if (options.rejectProviderBusy) throw new SlotCapacityError('provider')
      return undefined
    }
  }
  const pinned = pinnedAdapterSlotBreakdown(core)
  if (
    core.adapters.get(adapterKey)?.disposalState ||
    (!pinned.has(adapterKey) && pinned.size >= MAX_ADAPTER_SLOTS)
  ) {
    return undefined
  }
  if (admissionClass === 'background' && !pinned.has(adapterKey)) {
    let backgroundPinned = 0
    for (const cls of pinned.values()) {
      if (cls === 'background') backgroundPinned += 1
    }
    if (backgroundPinned >= MAX_BACKGROUND_READ_ONLY_OPERATIONS) {
      return undefined
    }
  }
  const token = Symbol(adapterKey)
  core.adapterSlotReservations.set(token, {
    key: adapterKey,
    poolKey,
    admissionClass,
    allowFanoutRebind: options.allowFanoutRebind,
  })
  return {
    token,
    adapterKey,
    admissionClass,
    release: (mode) => {
      if (core.adapterSlotReservations.delete(token) && mode !== 'rollback') {
        core.recovery.scheduleDrainPendingSilentChecks()
        core.collaboration.schedulePendingRoutedContinuations()
      }
    },
  }
}

export function independentDiscoveries(core: ConversationRuntimeCore, sessionId?: string) {
  return [...core.skillDiscoveries.values()].filter(
    (owner) => owner.independent && (!sessionId || owner.sessionId === sessionId),
  ).length
}
export function countOperations(core: ConversationRuntimeCore, sessionId?: string) {
  return (
    (sessionId ? core.activeExecutions.forSession(sessionId).length : core.activeExecutions.size) +
    (sessionId ? Number(core.triage.hasActive(sessionId)) : (core.triage?.size ?? 0)) +
    [...core.preparingSends.values()].filter(
      (owner) => !owner.transferredToRun && (!sessionId || owner.input.sessionId === sessionId),
    ).length +
    (sessionId
      ? Number(core.preparingContinuations.has(sessionId)) +
        Number(core.routingOpenInputs.has(sessionId)) +
        Number(core.directFanoutPreps.has(sessionId)) +
        [...core.nativeChecks.keys()].filter((key) => key.startsWith(sessionId + ':')).length +
        [...core.nativeForks.values()].filter(
          (owner) => (owner.sessionId ?? owner.sourceSessionId) === sessionId,
        ).length
      : core.preparingContinuations.size +
        core.routingOpenInputs.size +
        core.directFanoutPrepCount +
        core.nativeChecks.size +
        core.nativeForks.size) +
    (core.delegations?.activePreparationCount(sessionId) ?? 0) +
    independentDiscoveries(core, sessionId)
  )
}
