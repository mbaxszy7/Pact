import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'

import type {
  AppError,
  ErrorMessageParams,
  RuntimeAgentId,
  RuntimeAgentPathSource,
  RuntimeAgentReadiness,
} from '@pact/contracts'
import type {
  PersistedRuntimeReadinessCacheRow,
  RuntimePreparationRepository,
} from '@pact/persistence'

import { errorMessageKeySchema, errorMessageParamsSchema } from '@pact/contracts'

import {
  PreSpawnBudgetExhaustedError,
  PreSpawnUnverifiableError,
  runtimeAgentDisplayName,
  type ExecutableDiscoverySource,
  type ExecutableFingerprint,
  type PriorityLookupResult,
} from './cli-probe-engine'

export const ALL_RUNTIME_AGENTS: readonly RuntimeAgentId[] = ['claude', 'codex', 'agy']

const MAX_PERSISTED_JSON_BYTES = 2 * 1024
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u
export const WINDOWS_FINGERPRINT_HASH_MAX_BYTES = 256 * 1024
const FINGERPRINT_HASH_CHUNK_BYTES = 32 * 1024

export type WindowsExecutableHashOutcome =
  | { readonly kind: 'hashed'; readonly sha256: string; readonly ctimeMs: number }
  | { readonly kind: 'unhashed' }
  | { readonly kind: 'changed' }

function isUnreadablePermissionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EINVAL'
}

type WindowsExecutableHashAttempt = WindowsExecutableHashOutcome | { readonly kind: 'retry' }

async function readSmallWindowsExecutableSha256Once(
  executablePath: string,
  expected: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs'>,
  allowUnhashedFallback: boolean,
  allowCtimeRetry: boolean,
  checkBudget: () => void,
): Promise<WindowsExecutableHashAttempt> {
  checkBudget()
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(executablePath, constants.O_RDONLY)
  } catch (error) {
    // Only an initial unreadable permission error (e.g. AppExecLink reparse point) may fall back
    // to stat-only matching; once ChangeTime drift was observed, any retry open failure fails closed.
    if (allowUnhashedFallback && isUnreadablePermissionError(error)) return { kind: 'unhashed' }
    return { kind: 'changed' }
  }
  try {
    const opened = await handle.stat()
    if (
      !opened.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      opened.size !== expected.size ||
      opened.mtimeMs !== expected.mtimeMs
    ) {
      return { kind: 'changed' }
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(FINGERPRINT_HASH_CHUNK_BYTES)
    let totalRead = 0
    while (totalRead <= expected.size) {
      checkBudget()
      const toRead = Math.min(FINGERPRINT_HASH_CHUNK_BYTES, expected.size - totalRead + 1)
      // oxlint-disable-next-line no-await-in-loop -- Ordered bounded streaming hash.
      const { bytesRead } = await handle.read(buffer, 0, toRead, totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > expected.size) return { kind: 'changed' }
      hash.update(buffer.subarray(0, bytesRead))
    }
    if (totalRead !== expected.size) return { kind: 'changed' }
    const after = await handle.stat()
    if (
      !after.isFile() ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs
    ) {
      return { kind: 'changed' }
    }
    if (after.ctimeMs !== opened.ctimeMs) {
      return allowCtimeRetry ? { kind: 'retry' } : { kind: 'changed' }
    }
    return { kind: 'hashed', sha256: hash.digest('hex'), ctimeMs: after.ctimeMs }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * Computes a bounded SHA-256 digest for small Windows executables/shims so NTFS ChangeTime-only
 * metadata drift can be distinguished from same-size, same-mtime in-place swaps.
 */
export async function readSmallWindowsExecutableSha256(
  executablePath: string,
  expected: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs'>,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<WindowsExecutableHashOutcome> {
  if (
    process.platform !== 'win32' ||
    expected.size <= 0 ||
    expected.size > WINDOWS_FINGERPRINT_HASH_MAX_BYTES
  ) {
    return { kind: 'unhashed' }
  }
  const checkBudget = (): void => {
    signal?.throwIfAborted()
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new PreSpawnBudgetExhaustedError()
    }
  }
  const first = await readSmallWindowsExecutableSha256Once(
    executablePath,
    expected,
    true,
    true,
    checkBudget,
  )
  if (first.kind !== 'retry') return first
  const second = await readSmallWindowsExecutableSha256Once(
    executablePath,
    expected,
    false,
    false,
    checkBudget,
  )
  return second.kind === 'retry' ? { kind: 'changed' } : second
}

export function executableFingerprintsMatch(
  left: ExecutableFingerprint,
  right: ExecutableFingerprint,
): boolean {
  if (
    left.executablePath !== right.executablePath ||
    left.size !== right.size ||
    left.mtimeMs !== right.mtimeMs ||
    left.ino !== right.ino
  ) {
    return false
  }
  if (left.ctimeMs === right.ctimeMs) {
    return !left.contentSha256 || !right.contentSha256 || left.contentSha256 === right.contentSha256
  }
  // On Windows NTFS, ChangeTime (ctimeMs) can drift asynchronously via OS filter drivers
  // without modifying file content. Permit ctimeMs-only drift ONLY when both observations
  // carry a verified matching SHA-256 digest; unhashed/legacy entries fail closed.
  return (
    process.platform === 'win32' &&
    Boolean(left.contentSha256) &&
    left.contentSha256 === right.contentSha256
  )
}

export interface PersistedFingerprintRecord {
  readonly fingerprint: ExecutableFingerprint
  readonly discoverySource: ExecutableDiscoverySource
}

export function derivePathSource(selectedPath: string | undefined): RuntimeAgentPathSource {
  return selectedPath ? 'custom' : 'auto'
}

export function readEnabledAgentsMap(
  repository: RuntimePreparationRepository,
): Record<RuntimeAgentId, boolean> {
  const fromRepo = repository.readEnabledAgents?.()
  return {
    claude: fromRepo?.claude !== false,
    codex: fromRepo?.codex !== false,
    agy: fromRepo?.agy !== false,
  }
}

export function serializePersistedFingerprint(
  fingerprint: ExecutableFingerprint,
  discoverySource: ExecutableDiscoverySource,
): string | undefined {
  const encoded = JSON.stringify({
    executablePath: fingerprint.executablePath,
    size: fingerprint.size,
    mtimeMs: fingerprint.mtimeMs,
    ctimeMs: fingerprint.ctimeMs,
    ino: fingerprint.ino,
    ...(fingerprint.contentSha256 ? { contentSha256: fingerprint.contentSha256 } : {}),
    discoverySource,
  })
  return Buffer.byteLength(encoded, 'utf8') <= MAX_PERSISTED_JSON_BYTES ? encoded : undefined
}

export function parsePersistedFingerprint(
  raw: string | undefined,
): PersistedFingerprintRecord | undefined {
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_PERSISTED_JSON_BYTES) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return undefined
    const executablePath = Reflect.get(parsed, 'executablePath')
    const size = Reflect.get(parsed, 'size')
    const mtimeMs = Reflect.get(parsed, 'mtimeMs')
    const ctimeMs = Reflect.get(parsed, 'ctimeMs')
    const ino = Reflect.get(parsed, 'ino')
    const rawSha256 = Reflect.get(parsed, 'contentSha256')
    const rawSource = Reflect.get(parsed, 'discoverySource')
    if (
      typeof executablePath !== 'string' ||
      executablePath.length === 0 ||
      typeof size !== 'number' ||
      !Number.isFinite(size) ||
      typeof mtimeMs !== 'number' ||
      !Number.isFinite(mtimeMs) ||
      typeof ctimeMs !== 'number' ||
      !Number.isFinite(ctimeMs) ||
      typeof ino !== 'number' ||
      !Number.isFinite(ino) ||
      (rawSha256 !== undefined &&
        (typeof rawSha256 !== 'string' || !SHA256_HEX_PATTERN.test(rawSha256)))
    ) {
      return undefined
    }
    const discoverySource: ExecutableDiscoverySource =
      rawSource === 'selected' || rawSource === 'windows_desktop' || rawSource === 'discovered'
        ? rawSource
        : 'discovered'
    return {
      fingerprint: {
        executablePath,
        size,
        mtimeMs,
        ctimeMs,
        ino,
        ...(typeof rawSha256 === 'string' ? { contentSha256: rawSha256 } : {}),
      },
      discoverySource,
    }
  } catch {
    return undefined
  }
}

export function serializeDetailParams(params: ErrorMessageParams | undefined): string | undefined {
  if (!params || Object.keys(params).length === 0) return undefined
  const encoded = JSON.stringify(params)
  return Buffer.byteLength(encoded, 'utf8') <= MAX_PERSISTED_JSON_BYTES ? encoded : undefined
}

export function parseDetailParams(raw: string | undefined): ErrorMessageParams | undefined {
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_PERSISTED_JSON_BYTES) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    const validated = errorMessageParamsSchema.safeParse(parsed)
    return validated.success ? validated.data : undefined
  } catch {
    return undefined
  }
}

export function parseDetailCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const validated = errorMessageKeySchema.safeParse(raw)
  return validated.success ? validated.data : undefined
}

export function shouldPersistReadinessState(state: RuntimeAgentReadiness['state']): boolean {
  return state !== 'cannot_verify'
}

export function toPersistedReadinessCacheRow(
  readiness: RuntimeAgentReadiness,
  fingerprint?: ExecutableFingerprint,
  discoverySource?: ExecutableDiscoverySource,
): PersistedRuntimeReadinessCacheRow {
  const fingerprintJson =
    readiness.state === 'ready' && readiness.executablePath && fingerprint
      ? serializePersistedFingerprint(fingerprint, discoverySource ?? 'discovered')
      : undefined
  const detailCode = parseDetailCode(readiness.detailCode)
  const detailParamsJson = serializeDetailParams(readiness.detailParams)
  return {
    agentId: readiness.agentId,
    state: readiness.state,
    ...(readiness.executablePath ? { executablePath: readiness.executablePath } : {}),
    ...(readiness.version ? { version: readiness.version } : {}),
    ...(readiness.agentInfoVersion ? { agentInfoVersion: readiness.agentInfoVersion } : {}),
    ...(readiness.acpVersion ? { acpVersion: readiness.acpVersion } : {}),
    ...(fingerprintJson ? { fingerprintJson } : {}),
    ...(detailCode ? { detailCode } : {}),
    ...(detailParamsJson ? { detailParamsJson } : {}),
    checkedAt: readiness.checkedAt,
  }
}

export function enrichAgentReadiness(
  readiness: RuntimeAgentReadiness,
  options: {
    readonly enabled: boolean
    readonly selectedPath: string | undefined
    readonly stale?: boolean | undefined
    readonly checking?: boolean | undefined
  },
): RuntimeAgentReadiness {
  const next: RuntimeAgentReadiness = {
    ...readiness,
    enabled: options.enabled,
    pathSource: derivePathSource(options.selectedPath),
  }
  if (options.stale !== undefined) {
    next.stale = options.stale
  } else {
    delete next.stale
  }
  if (options.checking !== undefined) {
    next.checking = options.checking
  } else {
    delete next.checking
  }
  return next
}

export function buildDisabledAgentReadiness(
  agentId: RuntimeAgentId,
  selectedPath: string | undefined,
  cachedRow?: PersistedRuntimeReadinessCacheRow,
  nowIso = new Date().toISOString(),
): RuntimeAgentReadiness {
  const executablePath = selectedPath ?? cachedRow?.executablePath
  return {
    agentId,
    state: 'cannot_verify',
    enabled: false,
    pathSource: derivePathSource(selectedPath),
    checking: false,
    ...(executablePath ? { executablePath } : {}),
    ...(cachedRow?.version ? { version: cachedRow.version } : {}),
    ...(cachedRow?.agentInfoVersion ? { agentInfoVersion: cachedRow.agentInfoVersion } : {}),
    ...(cachedRow?.acpVersion ? { acpVersion: cachedRow.acpVersion } : {}),
    detailCode: 'runtime.cli.detail.disabled',
    checkedAt: cachedRow?.checkedAt ?? nowIso,
  }
}

export function hydrateAgentFromPersistedCache(
  agentId: RuntimeAgentId,
  options: {
    readonly selectedPath: string | undefined
    readonly cachedRow: PersistedRuntimeReadinessCacheRow | undefined
    readonly checking: boolean
    readonly nowIso: string
  },
): RuntimeAgentReadiness {
  const { selectedPath, cachedRow, checking, nowIso } = options
  const pathSource = derivePathSource(selectedPath)
  const selectedPathMismatch = Boolean(
    selectedPath && cachedRow?.executablePath && cachedRow.executablePath !== selectedPath,
  )
  if (!cachedRow || selectedPathMismatch) {
    return {
      agentId,
      state: 'cannot_verify',
      enabled: true,
      pathSource,
      stale: true,
      ...(checking ? { checking: true } : {}),
      ...(selectedPath ? { executablePath: selectedPath } : {}),
      checkedAt: nowIso,
    }
  }
  const detailCode = parseDetailCode(cachedRow.detailCode)
  const detailParams = parseDetailParams(cachedRow.detailParamsJson)
  return {
    agentId,
    state: cachedRow.state,
    enabled: true,
    pathSource,
    stale: true,
    ...(checking ? { checking: true } : {}),
    ...(cachedRow.executablePath ? { executablePath: cachedRow.executablePath } : {}),
    ...(cachedRow.version ? { version: cachedRow.version } : {}),
    ...(cachedRow.agentInfoVersion ? { agentInfoVersion: cachedRow.agentInfoVersion } : {}),
    ...(cachedRow.acpVersion ? { acpVersion: cachedRow.acpVersion } : {}),
    ...(detailCode ? { detailCode } : {}),
    ...(detailParams ? { detailParams } : {}),
    checkedAt: cachedRow.checkedAt,
  }
}

export function readinessVerdictSignature(agent: RuntimeAgentReadiness): string {
  return JSON.stringify([
    agent.enabled !== false,
    agent.state,
    agent.pathSource ?? 'auto',
    agent.executablePath ?? null,
    agent.version ?? null,
    agent.agentInfoVersion ?? null,
    agent.acpVersion ?? null,
    agent.detailCode ?? null,
    agent.detailParams ?? null,
  ])
}

export function validateDisableAgentGuardrails(input: {
  readonly agentId: RuntimeAgentId
  readonly enabledMap: Readonly<Record<RuntimeAgentId, boolean>>
  readonly defaultLeadAgentId: RuntimeAgentId | undefined
}): AppError | undefined {
  if (input.defaultLeadAgentId === input.agentId) {
    const agentName = runtimeAgentDisplayName(input.agentId)
    return {
      code: 'VALIDATION',
      message: `${agentName} is currently the default Lead Agent. Change the default Lead Agent before disabling it.`,
      messageKey: 'runtime.cli.error.cannot_disable_default_lead',
      messageParams: { agent: agentName },
    }
  }
  const enabledCount = ALL_RUNTIME_AGENTS.filter((id) => input.enabledMap[id]).length
  if (input.enabledMap[input.agentId] && enabledCount <= 1) {
    return {
      code: 'VALIDATION',
      message: 'At least one Agent CLI must remain enabled.',
      messageKey: 'runtime.cli.error.cannot_disable_last',
    }
  }
  return undefined
}

export interface PersistedReadyCandidate {
  readonly discoverySource: ExecutableDiscoverySource
  readonly fingerprint: ExecutableFingerprint
  readonly readiness: RuntimeAgentReadiness
}

export function buildPersistedReadyCandidate(
  agentId: RuntimeAgentId,
  selectedPath: string | undefined,
  cachedRow: PersistedRuntimeReadinessCacheRow | undefined,
): PersistedReadyCandidate | undefined {
  if (!cachedRow || cachedRow.state !== 'ready' || !cachedRow.executablePath) return undefined
  const parsedFp = parsePersistedFingerprint(cachedRow.fingerprintJson)
  if (!parsedFp || parsedFp.fingerprint.executablePath !== cachedRow.executablePath) {
    return undefined
  }
  if (
    selectedPath &&
    parsedFp.discoverySource === 'selected' &&
    selectedPath !== cachedRow.executablePath
  ) {
    return undefined
  }
  if (!selectedPath && parsedFp.discoverySource === 'selected') {
    return undefined
  }
  return {
    discoverySource: parsedFp.discoverySource,
    fingerprint: parsedFp.fingerprint,
    readiness: {
      agentId,
      state: 'ready',
      enabled: true,
      pathSource: derivePathSource(selectedPath),
      stale: false,
      executablePath: cachedRow.executablePath,
      ...(cachedRow.version ? { version: cachedRow.version } : {}),
      ...(cachedRow.agentInfoVersion ? { agentInfoVersion: cachedRow.agentInfoVersion } : {}),
      ...(cachedRow.acpVersion ? { acpVersion: cachedRow.acpVersion } : {}),
      checkedAt: cachedRow.checkedAt,
    },
  }
}

export function assembleCachedReadinessSnapshot(input: {
  readonly repository: RuntimePreparationRepository
  readonly requestedAgents: readonly RuntimeAgentId[]
  readonly liveObserved: (
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
  ) => RuntimeAgentReadiness | undefined
  readonly isChecking: (agentId: RuntimeAgentId) => boolean
  readonly forceCheckingAgents?: ReadonlySet<RuntimeAgentId> | undefined
}): {
  readonly firstUse: boolean
  readonly defaultConfiguredAgents: RuntimeAgentId[] | undefined
  readonly agents: RuntimeAgentReadiness[]
  readonly unverifiedEnabledAgents: RuntimeAgentId[]
} {
  const firstUse = !input.repository.hasCompletedFirstUseSetup()
  const defaultConfiguredAgents = firstUse
    ? undefined
    : input.repository.readDefaultConfiguredAgents?.()
  const enabledMap = readEnabledAgentsMap(input.repository)
  const cachedRows = input.repository.readCachedReadiness?.() ?? {}
  const nowIso = new Date().toISOString()
  const unverifiedEnabledAgents: RuntimeAgentId[] = []
  const agents = input.requestedAgents.map((agentId) => {
    const selectedPath = input.repository.readSelectedExecutablePath(agentId)
    const cachedRow = cachedRows[agentId]
    if (!enabledMap[agentId]) {
      return buildDisabledAgentReadiness(agentId, selectedPath, cachedRow, nowIso)
    }
    const checking = input.isChecking(agentId) || Boolean(input.forceCheckingAgents?.has(agentId))
    const observed = input.liveObserved(agentId, selectedPath)
    if (observed) {
      return enrichAgentReadiness(observed, {
        enabled: true,
        selectedPath,
        stale: false,
        ...(checking ? { checking: true } : {}),
      })
    }
    unverifiedEnabledAgents.push(agentId)
    return hydrateAgentFromPersistedCache(agentId, {
      selectedPath,
      cachedRow,
      checking,
      nowIso,
    })
  })
  return { firstUse, defaultConfiguredAgents, agents, unverifiedEnabledAgents }
}

export function buildPreSpawnCannotVerifySnapshotData(
  repository: RuntimePreparationRepository,
  requestedAgents: readonly RuntimeAgentId[],
): {
  readonly firstUse: boolean
  readonly agents: RuntimeAgentReadiness[]
  readonly defaultConfiguredAgents?: RuntimeAgentId[]
} {
  const checkedAt = new Date().toISOString()
  const firstUse = !repository.hasCompletedFirstUseSetup()
  const enabledMap = readEnabledAgentsMap(repository)
  const cachedRows = repository.readCachedReadiness?.() ?? {}
  const defaultConfiguredAgents = firstUse ? undefined : repository.readDefaultConfiguredAgents?.()
  return {
    firstUse,
    agents: requestedAgents.map((agentId) => {
      const selectedPath = repository.readSelectedExecutablePath(agentId)
      if (!enabledMap[agentId]) {
        return buildDisabledAgentReadiness(agentId, selectedPath, cachedRows[agentId], checkedAt)
      }
      return {
        agentId,
        state: 'cannot_verify',
        enabled: true,
        pathSource: derivePathSource(selectedPath),
        detailCode: 'runtime.cli.detail.budget_exhausted',
        checkedAt,
      }
    }),
    ...(defaultConfiguredAgents && defaultConfiguredAgents.length > 0
      ? { defaultConfiguredAgents }
      : {}),
  }
}

export async function verifyReadyCandidateOnDisk(input: {
  readonly agentId: RuntimeAgentId
  readonly selectedPath: string | undefined
  readonly candidate: PersistedReadyCandidate
  readonly signal?: AbortSignal | undefined
  readonly deadlineAt?: number | undefined
  readonly isExecutable: (
    path: string,
    signal?: AbortSignal,
    deadlineAt?: number,
  ) => Promise<boolean>
  readonly checkWindowsDesktopClaudePrioritized: (
    signal?: AbortSignal,
    deadlineAt?: number,
  ) => Promise<PriorityLookupResult>
  readonly findOnInheritedPathPrioritized: (
    agentId: RuntimeAgentId,
    options?: {
      readonly stopAtPath?: string | undefined
      readonly signal?: AbortSignal | undefined
      readonly deadlineAt?: number | undefined
    },
  ) => Promise<PriorityLookupResult>
  readonly fingerprintExecutable: (
    path: string,
    signal?: AbortSignal,
    deadlineAt?: number,
  ) => Promise<ExecutableFingerprint | undefined>
}): Promise<
  { readonly ok: true; readonly currentFingerprint: ExecutableFingerprint } | { readonly ok: false }
> {
  const { agentId, selectedPath, candidate, signal, deadlineAt } = input
  if (
    candidate.discoverySource !== 'selected' &&
    selectedPath &&
    (await input.isExecutable(selectedPath, signal, deadlineAt))
  ) {
    return { ok: false }
  }
  signal?.throwIfAborted()
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new PreSpawnBudgetExhaustedError()
  }
  let windowsDesktopClaudeWon = false
  if (
    agentId === 'claude' &&
    process.platform === 'win32' &&
    candidate.discoverySource !== 'selected'
  ) {
    const desktopCheck = await input.checkWindowsDesktopClaudePrioritized(signal, deadlineAt)
    signal?.throwIfAborted()
    if (desktopCheck.kind === 'unverifiable') {
      throw new PreSpawnUnverifiableError(desktopCheck.reason)
    }
    if (desktopCheck.kind === 'found') {
      if (desktopCheck.executablePath !== candidate.fingerprint.executablePath) {
        return { ok: false }
      }
      windowsDesktopClaudeWon = true
    }
  }
  if (candidate.discoverySource !== 'selected' && !windowsDesktopClaudeWon) {
    const pathCheck = await input.findOnInheritedPathPrioritized(agentId, {
      stopAtPath: candidate.fingerprint.executablePath,
      signal,
      deadlineAt,
    })
    signal?.throwIfAborted()
    if (pathCheck.kind === 'unverifiable') {
      throw new PreSpawnBudgetExhaustedError(pathCheck.reason)
    }
    if (
      pathCheck.kind === 'found' &&
      pathCheck.executablePath !== candidate.fingerprint.executablePath
    ) {
      return { ok: false }
    }
  }
  const currentFingerprint = await input.fingerprintExecutable(
    candidate.fingerprint.executablePath,
    signal,
    deadlineAt,
  )
  signal?.throwIfAborted()
  if (!currentFingerprint) return { ok: false }
  return { ok: true, currentFingerprint }
}

export function buildAgentDisabledError(
  agentId: RuntimeAgentId,
  code: 'VALIDATION' | 'RUNTIME_UNAVAILABLE' = 'RUNTIME_UNAVAILABLE',
): AppError {
  const name = runtimeAgentDisplayName(agentId)
  return {
    code,
    message: `${name} is disabled in Settings → Agent CLIs.`,
    messageKey: 'runtime.cli.error.agent_disabled',
    messageParams: { agent: name },
  }
}

export function buildUnavailableRequiredAgentError(
  agentId: RuntimeAgentId,
  agent: RuntimeAgentReadiness | undefined,
): AppError {
  const name = runtimeAgentDisplayName(agentId)
  if (agent?.enabled === false) {
    return buildAgentDisabledError(agentId, 'RUNTIME_UNAVAILABLE')
  }
  const detail = agent?.detail?.trim()
  return {
    code: 'RUNTIME_UNAVAILABLE',
    message: detail ? `${name}: ${detail}` : `${name} must be ready.`,
    ...(agent?.detailCode
      ? {
          messageKey: agent.detailCode,
          messageParams: { agent: name, ...agent.detailParams },
        }
      : {}),
  }
}

export class BackgroundReadinessVerifier {
  private readonly active = new Map<
    RuntimeAgentId,
    { readonly key: string; readonly controller: AbortController; readonly task: Promise<void> }
  >()
  private readonly servedChecking = new Set<RuntimeAgentId>()
  private readonly servedSignatures = new Map<RuntimeAgentId, string>()

  constructor(
    private readonly host: {
      readonly isDisposed: () => boolean
      readonly isEnabled: (agentId: RuntimeAgentId) => boolean
      readonly readSelectedPath: (agentId: RuntimeAgentId) => string | undefined
      readonly readLiveObserved: (
        agentId: RuntimeAgentId,
        selectedPath: string | undefined,
      ) => RuntimeAgentReadiness | undefined
      readonly generationKey: (agentId: RuntimeAgentId) => string
      readonly lookupReadyCache: (
        agentId: RuntimeAgentId,
        selectedPath: string | undefined,
        signal: AbortSignal,
        deadlineAt: number,
      ) => Promise<unknown>
      readonly needsEnvironmentPreparation?: () => boolean
      readonly prepareEnvironment: (signal: AbortSignal, deadlineAt: number) => Promise<void>
      readonly probeAgent: (
        agentId: RuntimeAgentId,
        selectedPath: string | undefined,
        signal: AbortSignal,
        deadlineAt: number,
      ) => Promise<unknown>
      readonly emitInvalidated: (agentId: RuntimeAgentId) => void
      readonly budgetMs: number
    },
  ) {}

  recordServedSnapshot(agents: readonly RuntimeAgentReadiness[]): void {
    for (const agent of agents) {
      this.servedSignatures.set(agent.agentId, readinessVerdictSignature(agent))
      if (agent.checking) this.servedChecking.add(agent.agentId)
      else this.servedChecking.delete(agent.agentId)
    }
  }

  recordCommittedVerdict(
    agentId: RuntimeAgentId,
    readiness: RuntimeAgentReadiness,
  ): {
    readonly wasChecking: boolean
    readonly signatureChanged: boolean
  } {
    const prevSig = this.servedSignatures.get(agentId)
    const nextSig = readinessVerdictSignature(readiness)
    this.servedSignatures.set(agentId, nextSig)
    const wasChecking = this.servedChecking.delete(agentId)
    return {
      wasChecking,
      signatureChanged: prevSig !== undefined && prevSig !== nextSig,
    }
  }

  clearAgent(agentId?: RuntimeAgentId): void {
    if (agentId) {
      this.servedSignatures.delete(agentId)
      this.servedChecking.delete(agentId)
      const bg = this.active.get(agentId)
      if (bg) {
        bg.controller.abort()
        this.active.delete(agentId)
      }
      return
    }
    this.servedSignatures.clear()
    this.servedChecking.clear()
    for (const bg of this.active.values()) {
      bg.controller.abort()
    }
    this.active.clear()
  }

  abortAllAndCollectTasks(): Promise<void>[] {
    this.servedSignatures.clear()
    this.servedChecking.clear()
    const tasks: Promise<void>[] = []
    for (const bg of this.active.values()) {
      bg.controller.abort()
      tasks.push(bg.task)
    }
    this.active.clear()
    return tasks
  }

  schedule(targets: readonly RuntimeAgentId[]): void {
    if (this.host.isDisposed() || targets.length === 0) return
    for (const agentId of targets) {
      const key = this.host.generationKey(agentId)
      const existing = this.active.get(agentId)
      if (existing && existing.key === key) continue
      existing?.controller.abort()
      const controller = new AbortController()
      const bgDeadlineAt = Date.now() + this.host.budgetMs
      let entry!: {
        readonly key: string
        readonly controller: AbortController
        readonly task: Promise<void>
      }
      const task = (async () => {
        if (this.host.isDisposed() || controller.signal.aborted) return
        if (!this.host.isEnabled(agentId)) return
        let environmentPrepared = false
        if (this.host.needsEnvironmentPreparation?.()) {
          await this.host.prepareEnvironment(controller.signal, bgDeadlineAt)
          environmentPrepared = true
          if (this.host.isDisposed() || controller.signal.aborted) return
          if (!this.host.isEnabled(agentId)) return
        }
        const selectedPath = this.host.readSelectedPath(agentId)
        if (this.host.readLiveObserved(agentId, selectedPath)) return
        const hit = await this.host.lookupReadyCache(
          agentId,
          selectedPath,
          controller.signal,
          bgDeadlineAt,
        )
        if (hit || this.host.isDisposed() || controller.signal.aborted) return
        if (!environmentPrepared) {
          await this.host.prepareEnvironment(controller.signal, bgDeadlineAt)
          if (this.host.isDisposed() || controller.signal.aborted) return
          if (!this.host.isEnabled(agentId)) return
        }
        await this.host.probeAgent(
          agentId,
          this.host.readSelectedPath(agentId),
          controller.signal,
          bgDeadlineAt,
        )
      })()
        .catch(() => undefined)
        .finally(() => {
          if (this.active.get(agentId) === entry) {
            this.active.delete(agentId)
          }
          if (!this.host.isDisposed() && this.servedChecking.delete(agentId)) {
            this.host.emitInvalidated(agentId)
          }
        })
      entry = { key, controller, task }
      this.active.set(agentId, entry)
    }
  }
}
