import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type {
  AgentNativeCheckContext,
  AgentNativeCheckOperation,
  AgentNativeProbeInput,
  AgentRunInput,
  AgentShutdownSettlement,
  AgentSourceReadForm,
  NativePermissionRequester,
  NativeUserInputRequester,
} from '@pact/agent-runtime'
import type {
  CollaborationInputObservation,
  CollaborationReviewObservation,
  DelegateRoleInput,
  NativeEvidenceIdentity,
  NativeProbeResult,
  NormalizedAgentEvent,
  PactMcpServerName,
  RunEffectiveExecutionSettings,
  SessionPermissionMode,
} from '@pact/contracts'
import type { LogicalIpcWorkerTraffic } from '@pact/shared/logical-ipc-traffic'

import {
  containsPactPromptEnvelopeMarker,
  NATIVE_TERMINAL_FAILURE_MAX_CHARS,
  resolveReadOnlyModeFlags,
  sanitizeNativeTerminalFailure,
} from '@pact/agent-runtime'
import {
  collaborationAskMode,
  delegateRoleInputSchema,
  LEAD_ROLE_ID,
  type NativePermissionRequest,
} from '@pact/contracts'

import type {
  CodexAppServerConnection,
  CodexConnectionDiagnostics,
} from '../codex-app-server-connection'
import type { NativeCheckOperation } from '../native-check-operation'
import type { NativeForkFiles } from '../native-fork-files'
import type { NativeMemoryReservation } from '../native-working-memory'
import type { PactPeerToolServer } from '../pact-peer-tool-server'
import type { CodexConnectionCapabilities } from './connection-capabilities'
import type { CodexWriterReleaseTracker } from './writer-release-tracker'

import { AgentActivityDetail } from '../agent-activity-detail'
import { AgentAnswerAssembler, type AnswerSnapshot } from '../agent-answer-assembler'
import {
  AgentExecutionError,
  classifyAgentError,
  isCodexArchivedSessionRejection,
  NativeThreadArchivedError,
  NativeThreadOccupiedError,
} from '../agent-execution-error'
import {
  collaborationInstructions,
  collaborationPlanMode,
  collaborationReadOnly,
  collaborationReviewMode,
  frozenSourceInstructions,
} from '../collaboration-prompt'
import { cutoffSourceNavigator } from '../frozen-source-reader'
import { codexPromptInput } from '../native-image-content'
import { freezeNativeJsonFrame } from '../native-json-encoder'
import {
  formatCodexStickyLeadDeveloperInstructions,
  isPersistentCodexLead,
} from './lead-instructions'

export interface CodexLoadedThreadOwner {
  readonly sessionId: string
  readonly roleId: string
  readonly mcpServerName: PactMcpServerName
  readonly externalMcpDisabled: boolean
  readonly loadedWithExternalMcpServers: boolean
  readonly sideChat: boolean
  readonly codeTrail?: boolean
  readonly taskControls: boolean
  readonly sessionControlMask?: string | undefined
  readonly delegateRoleDescription?: string | undefined
}

export interface CodexSettingsBarrier {
  readonly executorId: string
  readonly threadId: string
  readonly done: Promise<void>
}

export interface CodexRelayPermissionInput {
  readonly host?: never
  readonly requestPermission?: NativePermissionRequester | undefined
  readonly requestUserInput?: NativeUserInputRequester | undefined
  readonly permissionMode?: SessionPermissionMode | undefined
  readonly readOnly?: boolean | undefined
  readonly strictFrozenReadOnly?: boolean | undefined
  readonly roleReadOnly?: boolean | undefined
  readonly allowInteractiveQuestions?: boolean | undefined
  readonly promptEnvelope?: AgentRunInput['promptEnvelope'] | undefined
}

export interface CodexAdapterRuntime {
  readonly id: 'codex'
  readonly executablePath: string
  readonly processFactory?: CodexProcessFactory | undefined
  readonly nativeReadOptions: { storageRoot?: string }
  readonly ipcTraffic?: LogicalIpcWorkerTraffic | undefined
  readonly shouldDeferIdleDisconnect?: (() => boolean) | undefined
  readonly writerReleaseTracker?: CodexWriterReleaseTracker | undefined
  latestExecutorId: string
  readonly evidenceCacheWork: NativeMemoryReservation
  readonly terminalEvidence: Map<string, Extract<NativeProbeResult, { kind: 'ended' }>>
  readonly ephemeralTerminalRunIds: Set<string>
  connection: CodexAppServerConnection | undefined
  connectionStarting:
    | {
        key: string
        task: Promise<CodexAppServerConnection>
        waiters: Set<symbol>
        controller: AbortController
      }
    | undefined
  featureProbe: { stop: () => void; task: Promise<CodexFeatureInventory> } | undefined
  processCwd: string | undefined
  processStorageRoot: string | undefined
  processEnvironmentKey: string | undefined
  connectionProcess: ChildProcessWithoutNullStreams | undefined
  nativeInspection:
    | {
        signal: AbortSignal
        controller: AbortController
        connection: CodexAppServerConnection | undefined
        closing?: Promise<void>
        task: Promise<unknown>
      }
    | undefined
  initialized: boolean
  capabilities: CodexConnectionCapabilities | undefined
  running: boolean
  disposed: boolean
  disposal: Promise<void> | undefined
  shutdownDeadlineAt: number | undefined
  readonly loadedThreadIds: Set<string>
  readonly loadedThreadConfigurations: Map<string, CodexRunConfiguration>
  readonly loadedThreadOwners: Map<string, CodexLoadedThreadOwner>
  loadedThreadOwnersEvicted: boolean
  skillCatalogChanged: (() => void) | undefined
  readonly peerToolServer: PactPeerToolServer
  readonly nativeBackground: Set<NativeBackground>
  readonly pendingSettingsBarriers: Map<string, CodexSettingsBarrier>
  readonly retiredNativeTurns: Set<string>
  readonly retiredNativeChildren: Set<string>
  idleTimer: ReturnType<typeof setTimeout> | undefined
  uncertainTitleExecutor: string | undefined
  readonly nativeForkFiles: NativeForkFiles
  readonly nativeCheck: NativeCheckOperation
  readonly nativeForkOwners: Map<string, CodexNativeForkOwner>
  readonly executorId: string
  withSourceCallable(instructions: string, serverName?: PactMcpServerName): string
  beginNativeCheck<T>(
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<T>
  hasActiveBackgroundWork(runId?: string): boolean
  describeBackgroundWork(owner: NativeBackground): 'working' | 'stoppable' | undefined
  trackNativeBackground(
    background: NativeBackground,
    item: object,
    ownerThreadId?: string,
    ownerTurnId?: string,
  ): void
  settleNativeBackground(background: NativeBackground): void
  preflightPrompt(input: AgentRunInput): void
  discoverSkills(
    cwd: string,
    signal: AbortSignal,
  ): Promise<import('@pact/contracts').SkillBinding[]>
  runIdentity(
    input: Pick<AgentRunInput, 'sessionId' | 'runId' | 'bindingGeneration'>,
    nativeSessionId: string,
    nativeTurnId?: string,
  ): NativeEvidenceIdentity
  admitEvidenceCache(): void
  recordTerminal(
    input: AgentRunInput,
    nativeSessionId: string,
    nativeTurnId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    answer: { outputId: string } & AnswerSnapshot,
    workflow?: {
      plan?: { nativeId: string; text: string } | undefined
      reviewResult?: CollaborationReviewObservation | undefined
      inputResult?: CollaborationInputObservation | undefined
    },
  ): void
  readonly connections: CodexConnectionManagerPort
  readonly lifecycle: CodexLifecycleCoordinatorPort
}

export interface CodexNativePermissionBaseline {
  readonly approvalPolicy: string | object
  readonly approvalsReviewer: 'user' | 'auto_review'
  readonly sandboxPolicy: object
  readonly permissionProfile: string | null
}

export interface CodexToolConfig {
  resolveStartupPolicy?: ((message: object) => object) | undefined
  rememberNative?: ((baseline: CodexNativePermissionBaseline) => void) | undefined
  config: object
  nativePolicy: object
  settingsPolicy?: object | undefined
  hasExternalMcpServers: boolean
  nativeDefaults: { model: string | null; effort: string | null } | undefined
}

export interface CodexConnectionManagerPort {
  rememberThread(threadId: string, configuration?: CodexRunConfiguration): void
  rememberThreadOwner(threadId: string, owner: CodexLoadedThreadOwner): void
  diagnostics(): CodexConnectionDiagnostics
  closeAdapter(shutdown?: AgentShutdownSettlement): Promise<void>
  relayPermission(
    connection: CodexAppServerConnection,
    request: object,
    method: string,
    params: object,
    input: CodexRelayPermissionInput,
    threadId: string | undefined,
    turnId: string | undefined,
    signal: AbortSignal,
    handled: Set<string>,
    items: Map<string, ApprovalItem>,
  ): Promise<void>
  ensureConnection(cwd: string, signal?: AbortSignal): Promise<CodexAppServerConnection>
  resolveTurnSpeed(
    connection: CodexAppServerConnection,
    requested: AgentRunInput['speed'],
    model: string | null | undefined,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<{ serviceTier?: 'priority' | 'default'; detail?: string }>
  initializeConnection(connection: CodexAppServerConnection, signal: AbortSignal): Promise<void>
  detachConnection(connection: CodexAppServerConnection): void
  closeConnection(connection: CodexAppServerConnection, error: Error): Promise<void>
  releaseIdleLoadedThread(threadId: string, signal: AbortSignal): Promise<boolean>
  scheduleIdleDisconnect(): void
  interruptForegroundCommands(
    background: NativeBackground,
    connection: CodexAppServerConnection,
    threadId: string,
    turnId: string,
    commands: Map<string, string | undefined>,
    signal?: AbortSignal,
    backgroundOnly?: boolean,
    options?: {
      deadlineAt?: number
      onCommandTerminated?: (id: string) => void
    },
  ): Promise<ReadonlySet<string>>
  pactToolConfig(
    connection: CodexAppServerConnection,
    peerToolUrl: string,
    cwd: string,
    signal: AbortSignal,
    permissionMode?: SessionPermissionMode,
    options?: {
      readonly freshThread?: boolean | undefined
      readonly targetThreadId?: string | undefined
      readonly serverName?: PactMcpServerName | undefined
      readonly readOnly?: boolean | undefined
      readonly strictFrozenReadOnly?: boolean | undefined
      readonly roleReadOnly?: boolean | undefined
    },
  ): Promise<CodexToolConfig>
  injectedProcess(cwd: string): Promise<{
    child: ChildProcessWithoutNullStreams
    close: ((deadlineAt?: number) => Promise<void>) | undefined
    physicalWitness?: (
      ownerId: string,
    ) => Promise<import('@pact/contracts').DecisionPhysicalWitness>
    isReleased?: (() => boolean) | undefined
    whenReleased?: (() => Promise<void>) | undefined
    needsReleaseProbe?: boolean | undefined
  }>
  startProcess(
    cwd: string,
    storageRoot?: string,
    env?: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    options?: {
      readonly ephemeral?: boolean | undefined
      readonly disableProbeFeatures?: boolean | undefined
    },
  ): Promise<{
    child: ChildProcessWithoutNullStreams
    close: (deadlineAt?: number) => Promise<void>
    disabledProbeFeatures: readonly string[]
    physicalWitness: (ownerId: string) => Promise<import('@pact/contracts').DecisionPhysicalWitness>
    isReleased?: (() => boolean) | undefined
    whenReleased?: (() => Promise<void>) | undefined
    needsReleaseProbe?: boolean | undefined
  }>
  awaitSettingsBarrier(
    connection: CodexAppServerConnection,
    threadId: string,
    signal: AbortSignal,
  ): Promise<boolean>
  applyPermissionSettings(
    connection: CodexAppServerConnection,
    threadId: string,
    policy: object | undefined,
    signal: AbortSignal,
    baselineMessage?: object,
    background?: NativeBackground,
    onBarrierSettled?: () => void,
    freshReadOnlyNative?: boolean,
  ): Promise<object>
}

export function extractCodexRpcErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') return error
  if (!error || typeof error !== 'object' || Array.isArray(error)) return undefined
  const message = Reflect.get(error, 'message')
  return typeof message === 'string' ? message : undefined
}

function formatCodexRpcErrorMessage(error: unknown, fallback: string, prefix = ''): string {
  const rawMessage = extractCodexRpcErrorMessage(error)
  let detail = rawMessage ? sanitizeNativeTerminalFailure(rawMessage) : ''
  if (!detail && error && typeof error === 'object' && !Array.isArray(error)) {
    const code = Reflect.get(error, 'code')
    if (typeof code === 'number' && Number.isSafeInteger(code)) {
      detail = `RPC error ${code}`
    }
  }
  const body = detail || sanitizeNativeTerminalFailure(fallback) || 'Codex request failed.'
  if (!prefix) return body
  return sanitizeNativeTerminalFailure(`${prefix}${body}`, NATIVE_TERMINAL_FAILURE_MAX_CHARS)
}

export function classifyCodexRpcError(
  error: unknown,
  fallback: string,
  prefix = '',
): AgentExecutionError {
  const rawMessage = extractCodexRpcErrorMessage(error)
  const sanitized = formatCodexRpcErrorMessage(error, fallback, prefix)
  const classified = classifyAgentError(new Error(rawMessage ?? sanitized))
  if (classified.kind !== 'agent_process_crash') {
    return new AgentExecutionError(classified.kind, sanitized, classified.retryable)
  }
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const info = Reflect.get(error, 'codexErrorInfo')
    const infoText =
      typeof info === 'string'
        ? info
        : info && typeof info === 'object' && !Array.isArray(info)
          ? Object.keys(info).join(' ')
          : ''
    if (infoText) {
      const lower = infoText.toLowerCase()
      if (lower.includes('contextwindow') || lower.includes('context_window')) {
        return new AgentExecutionError('context_limit', sanitized, false)
      }
      if (
        lower.includes('usagelimit') ||
        lower.includes('usage_limit') ||
        lower.includes('ratelimit')
      ) {
        return new AgentExecutionError('quota_or_rate_limit', sanitized, false)
      }
      if (lower.includes('unauth')) {
        return new AgentExecutionError('authentication_required', sanitized, false)
      }
    }
  }
  return new AgentExecutionError(classified.kind, sanitized, classified.retryable)
}

export interface CodexPermissionProbe {
  readonly baseline: CodexNativePermissionBaseline
  readonly probeThreadId: string
}

export interface CodexLifecycleCoordinatorPort {
  readNativeDefaultPermissionSettings(
    live: CodexAppServerConnection,
    signal: AbortSignal,
    configDigest: string,
    options?: { readOnly: boolean },
  ): Promise<CodexPermissionProbe>
}

export function relayPermissionInputFromRun(input: AgentRunInput): CodexRelayPermissionInput {
  const isLeadRoot =
    (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && (input.subagentDepth ?? 0) === 0
  const workflow = input.promptEnvelope.collaboration
  const authorization = input.promptEnvelope.collaborationAuthorization
  const { strictFrozenReadOnly, roleReadOnly, effectiveReadOnly } = resolveReadOnlyModeFlags({
    strictFrozenReadOnly: input.strictFrozenReadOnly,
    readOnlyStage: collaborationReadOnly(workflow, authorization),
    isSideChat: input.isSideChat,
    turnWriteAccess: input.turnWriteAccess,
    roleCapability: input.roleCapability,
  })
  const askOnlyStage = Boolean(workflow && collaborationAskMode(workflow, authorization))
  const isReviewStage = collaborationReviewMode(workflow, authorization)
  return {
    requestPermission: input.host?.interactions?.requestPermission,
    requestUserInput: input.host?.interactions?.requestUserInput,
    permissionMode: strictFrozenReadOnly ? 'ask' : input.permissionMode,
    readOnly: effectiveReadOnly,
    strictFrozenReadOnly,
    roleReadOnly,
    allowInteractiveQuestions: isLeadRoot && !askOnlyStage && !isReviewStage,
    promptEnvelope: input.promptEnvelope,
  }
}

export const IDLE_CONNECTION_TIMEOUT_MS = 5 * 60 * 1000
export const MAX_LOADED_THREADS = 8
export const MAX_LOADED_THREAD_BYTES = 64 * 1024
export const CODEX_INJECT_TARGET_BYTES = 768 * 1024
export const CODEX_FEATURE_PROBE_TIMEOUT_MS = process.platform === 'win32' ? 8_000 : 5_000
export const CODEX_FEATURE_PROBE_RETRY_DELAY_MS = 250
export const CODEX_FEATURE_PROBE_CACHE_TTL_MS = 10 * 60 * 1000
export const CODEX_FEATURE_PROBE_CACHE_MAX_ENTRIES = 16
export const CODEX_FEATURE_PROBE_EXIT_MS = 1_000
export const CODEX_FEATURE_PROBE_BYTES = 256 * 1024
const CODEX_FEATURE_PROBE_LINES = 2048
export const CODEX_STOP_TIMEOUT_MS = 5_000
export const CODEX_STOP_COMMANDS = 64
export const CODEX_STOP_IDENTITY_BYTES = 64 * 1024
export const CODEX_STOP_DISCOVERY_BYTES = 256 * 1024
export const CODEX_INITIALIZATION_TIMEOUT_MS = 10_000
export const CODEX_THREAD_RPC_TIMEOUT_MS = 15_000
export const CODEX_TURN_ACCEPT_TIMEOUT_MS = 30_000
export const CODEX_TITLE_TIMEOUT_MS = 2_000

export function codexCapabilityError(message: string): AgentExecutionError {
  return new AgentExecutionError('runtime_incompatible', message, false)
}

export function codexCapabilityTimeoutError(message: string): AgentExecutionError {
  return new AgentExecutionError('transient_transport', message, true)
}

export const WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE =
  'Windows blocked Codex read-only sandbox (error 1260). Set [windows] sandbox = "unelevated" in ~/.codex/config.toml or use Claude/Agy.'

const WINDOWS_CODEX_SANDBOX_POLICY_RE =
  /CreateProcessWithLogonW[\s\S]{0,120}(?:\b1260\b|blocked by group policy)|codex-command-runner[^\r\n]{0,120}\b1260\b/iu

export function isWindowsCodexSandboxPolicyMessage(message: string | undefined): boolean {
  return Boolean(
    message &&
    (message.startsWith(WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE) ||
      WINDOWS_CODEX_SANDBOX_POLICY_RE.test(message)),
  )
}

export function isWindowsCodexSandboxPolicyError(item: object): boolean {
  if (Reflect.get(item, 'type') !== 'commandExecution' || !toolFailed(item)) return false
  const rawError = Reflect.get(item, 'error')
  const candidates = [
    Reflect.get(item, 'aggregatedOutput'),
    Reflect.get(item, 'output'),
    Reflect.get(item, 'stderr'),
    rawError,
    rawError && typeof rawError === 'object' ? Reflect.get(rawError, 'message') : undefined,
  ]
  return candidates.some(
    (value) => typeof value === 'string' && WINDOWS_CODEX_SANDBOX_POLICY_RE.test(value),
  )
}

export interface CodexRunConfiguration {
  readonly defaultModel?: string
  readonly defaultEffort?: string | null | undefined
  model: string
  effort: string | null
  sessionId?: string | undefined
  roleId?: string | undefined
  mcpServerName?: PactMcpServerName | undefined
}

type OwnedCodexProcess = {
  child: ChildProcessWithoutNullStreams
  close: (deadlineAt?: number) => Promise<void>
  isReleased?: (() => boolean) | undefined
  whenReleased?: (() => Promise<void>) | undefined
  needsReleaseProbe?: boolean | undefined
}
export type CodexProcessFactory = (
  cwd: string,
) => ChildProcessWithoutNullStreams | OwnedCodexProcess | Promise<OwnedCodexProcess>

export interface EarlyNativeFact {
  event: object
  bytes: number
  heldBytes: number
  reservation: NativeMemoryReservation
  candidateKind?: 'root_turn' | 'startup_hook' | 'child' | undefined
}

const CODEX_MAX_REASONING_ITEMS = 64
export const CODEX_MAX_REASONING_PREFIX_BYTES = 2 * 1024 * 1024

/** Connection-level notifications carry no thread/turn/child context and must never enter per-Run early buffers (S3-F1). */
export function isCodexConnectionScopedNotification(method: unknown, params: object): boolean {
  if (method === 'skills/changed') return true
  if (method === 'thread/started') return false
  const hasThread =
    Reflect.get(params, 'threadId') != null || Reflect.get(params, 'conversationId') != null
  const hasTurn = Reflect.get(params, 'turnId') != null || Reflect.get(params, 'turn') != null
  return !hasThread && !hasTurn
}

const CODEX_MISSING_SUBJECT =
  '(?:the\\s+)?(?:saved\\s+)?(?:native\\s+)?(?:thread|rollout|session|conversation)'
const CODEX_MISSING_PREDICATE =
  '(?:was\\s+|has\\s+been\\s+|is\\s+)?(?:not\\s+found|does\\s+not\\s+exist|no\\s+longer\\s+exists|cannot\\s+be\\s+found)'
const CODEX_MISSING_ID_TOKEN = '["\'`]?([A-Za-z0-9._:-]{1,128})["\'`]?'
const CODEX_IDLESS_MISSING_PATTERNS = [
  new RegExp(`^${CODEX_MISSING_SUBJECT}\\s+${CODEX_MISSING_PREDICATE}[.!]?$`, 'iu'),
  new RegExp(
    `^(?:no\\s+rollout\\s+found|unknown\\s+thread(?:\\s*:\\s*(?:(?:the\\s+)?(?:saved\\s+)?(?:native\\s+)?(?:thread|session|rollout)\\s+)?${CODEX_MISSING_PREDICATE})?)[.!]?$`,
    'iu',
  ),
] as const
const CODEX_ID_BEARING_MISSING_PATTERNS = [
  new RegExp(
    `^no\\s+rollout\\s+found\\s+(?:for\\s+(?:(?:thread|rollout|session|conversation)\\s+)?(?:id\\s*[:=]?\\s*)?|[:=]\\s*)${CODEX_MISSING_ID_TOKEN}[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^${CODEX_MISSING_SUBJECT}\\s+(?:id\\s*[:=]?\\s*)?${CODEX_MISSING_ID_TOKEN}\\s+${CODEX_MISSING_PREDICATE}[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^${CODEX_MISSING_SUBJECT}\\s+${CODEX_MISSING_PREDICATE}\\s*(?:[:=]\\s*(?:(?:thread|rollout|session|conversation)?\\s*id\\s*[:=]\\s*)?|for\\s+(?:(?:thread|rollout|session|conversation)\\s+)?(?:id\\s*[:=]?\\s*)?)${CODEX_MISSING_ID_TOKEN}[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^${CODEX_MISSING_SUBJECT}\\s+${CODEX_MISSING_PREDICATE}\\s*\\(\\s*(?:(?:thread|rollout|session|conversation)?\\s*id\\s*[:=]\\s*)?${CODEX_MISSING_ID_TOKEN}\\s*\\)[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^unknown\\s+thread(?:\\s+id)?(?:\\s*[:=]\\s*|\\s+)${CODEX_MISSING_ID_TOKEN}[.!]?$`,
    'iu',
  ),
] as const

/** Strict classifier for confirmed missing Codex thread/rollout on `thread/resume` or `thread/read` (S3-F7 / A-F8). */
export function isCodexMissingThreadError(
  rawMessage: string,
  rpcCode?: unknown,
  expectedThreadId?: string,
): boolean {
  if (
    rpcCode === -32_601 ||
    rpcCode === -32_602 ||
    /\bmethod\s+not\s+found\b/iu.test(rawMessage) ||
    /\binvalid\s+params?\b/iu.test(rawMessage) ||
    /\b(?:missing|required)\b[^\n]*\b(?:param(?:eter)?|field|argument|(?:thread|rollout|session|conversation)[\s_-]*id|config(?:uration)?|credential|token|key|option|setting|model|env(?:ironment)?|tool|file|path|schema|provider)\b|\b(?:thread|rollout|session|conversation)[\s_-]*id\b[^\n]*\b(?:missing|required)\b/iu.test(
      rawMessage,
    ) ||
    /\b(?:thread|rollout|session|conversation)\s+(?:file|path|dir(?:ectory)?|folder|config(?:uration)?|metadata|index)\b/iu.test(
      rawMessage,
    ) ||
    /\b(?:mcp|oauth|auth|http|cookie|login|browser)\b[^\n]*\bsession\b/iu.test(rawMessage)
  ) {
    return false
  }
  const trimmed = rawMessage.trim()
  if (!trimmed || /[\r\n]/u.test(trimmed)) return false
  const body = trimmed
    .replace(/^(?:thread\/(?:resume|read)\s*(?:failed|error)?\s*[:\-–—]\s*)+/iu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!body) return false
  if (CODEX_IDLESS_MISSING_PATTERNS.some((pattern) => pattern.test(body))) {
    return true
  }
  if (!expectedThreadId) return false
  for (const pattern of CODEX_ID_BEARING_MISSING_PATTERNS) {
    const match = pattern.exec(body)
    const rawCandidate = match?.[1]
    if (!rawCandidate) continue
    if (
      rawCandidate === expectedThreadId ||
      (rawCandidate.endsWith('.') &&
        !expectedThreadId.endsWith('.') &&
        rawCandidate.slice(0, -1) === expectedThreadId)
    ) {
      return true
    }
    return false
  }
  return false
}

/** Convenience wrapper for JSON-RPC error objects returned by `thread/read` or `thread/resume`. */
export function isCodexMissingThreadRpcError(
  rpcError: unknown,
  expectedThreadId?: string,
): boolean {
  const rawMessage = extractCodexRpcErrorMessage(rpcError) ?? ''
  const rpcCode =
    rpcError && typeof rpcError === 'object' && !Array.isArray(rpcError)
      ? Reflect.get(rpcError, 'code')
      : undefined
  return isCodexMissingThreadError(rawMessage, rpcCode, expectedThreadId)
}

const CODEX_CLOSING_THREAD_STOPWORDS = new Set([
  'id',
  'is',
  'currently',
  'closing',
  'unloading',
  'shutting',
  'down',
  'thread',
  'session',
])

/** Transient rejection when Codex is still unloading/closing a thread from an adjacent process or turn. */
export function isCodexClosingThreadError(rpcError: unknown, expectedThreadId?: string): boolean {
  const rawMessage = extractCodexRpcErrorMessage(rpcError) ?? ''
  if (!rawMessage) return false
  const rpcCode =
    rpcError && typeof rpcError === 'object' && !Array.isArray(rpcError)
      ? Reflect.get(rpcError, 'code')
      : undefined
  if (rpcCode === -32_601 || rpcCode === -32_602) return false
  if (
    !/\b(?:thread|session)\b[^\n]*\b(?:is\s+closing|currently\s+closing|closing|unloading|shutting\s+down)\b/iu.test(
      rawMessage,
    )
  ) {
    return false
  }
  if (expectedThreadId) {
    const match = rawMessage.match(
      /(?:thread|session)(?:\s+id)?\s*[:=]?\s*["'`]?([A-Za-z0-9._:-]+)["'`]?/iu,
    )
    const candidate = match?.[1]?.replace(/[.,;!?]+$/u, '')
    if (
      candidate &&
      !CODEX_CLOSING_THREAD_STOPWORDS.has(candidate.toLowerCase()) &&
      candidate !== expectedThreadId
    ) {
      return false
    }
  }
  return true
}

export interface NativeBackground {
  input: AgentRunInput
  sourceGrant?: { runId: string; grant: string } | undefined
  sourceReadForm?: AgentSourceReadForm
  /** Proven ancestry survives a child Turn ending: that child may have spawned grandchildren. */
  parents: Map<string, string>
  threads: Set<string>
  operations: Set<string>
  spawns: Set<string>
  interactions: Set<Promise<void>>
  early: EarlyNativeFact[]
  earlyBytes: number
  earlyTimer?: ReturnType<typeof setTimeout> | undefined
  observation: AbortController
  foregroundReleased: boolean
  rootTerminal: boolean
  rootNotStarted: boolean
  /** A host admission fence proved that this root input reached no native byte. */
  rootInputWithheld?: boolean
  reportedUnknown: boolean
  untrackedWork: boolean
  /** An observation gap, not merely a foreground consumer ending before the native root. */
  unknown: boolean
  closed: boolean
  release?: (() => void) | undefined
  primaryThreadId?: string | undefined
  primaryTurnId?: string | undefined
  turns: Map<string, string>
  turnIds: Set<string>
  // Current foreground Root only, <=64 identities / 64 KiB. Abort transfers
  // this selection to one bounded cancellation, never adding later work.
  foregroundCommands: Map<string, string | undefined>
  foregroundCommandBytes: number
  cancellationPending: boolean
  stopRequested?: boolean | undefined
  rootInterruptAttempted?: boolean | undefined
  /** One exact child Stop in flight; the native observer owns its terminal fact. */
  interruptingChild?: { threadId: string; turnId: string; terminal: boolean } | undefined
  connection?: CodexAppServerConnection
  steering?: boolean
  steeringDone?: Promise<void>
  waitForBufferedStreamDrain?:
    | ((signal?: AbortSignal, inputId?: string) => Promise<boolean>)
    | undefined
  foregroundHandedOffCleanly?: boolean | undefined
  receivedRootForegroundSeq: number
  processedRootForegroundSeq: number
  observedSteerConsumptions: Map<
    string,
    { threadId: string; turnId: string; executorId: string; afterSeq: number }
  >
  steerInputIds: Set<string>
  steeringInput?: { id: string; consumed: boolean } | undefined
}

export interface ApprovalItem {
  paths: string[]
  complete: boolean
  command?: string | undefined
  cwd?: string | undefined
}

export interface CodexNativeForkOwner {
  executorId: string
  nativeSessionId?: string
  pending: boolean
  release: () => void
  observation: AbortController
  settle: () => Promise<boolean>
}

export function nativeProfileLines(value: unknown): string[] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const lines: string[] = []
  if (Object.keys(value).some((key) => key !== 'fileSystem' && key !== 'network')) return undefined
  const network = Reflect.get(value, 'network')
  if (network != null) {
    if (
      typeof network !== 'object' ||
      (Reflect.get(network, 'enabled') != null &&
        typeof Reflect.get(network, 'enabled') !== 'boolean') ||
      Object.keys(network).some((key) => key !== 'enabled')
    )
      return undefined
    if (Reflect.get(network, 'enabled') != null)
      lines.push(`Network enabled: ${Reflect.get(network, 'enabled')}`)
  }
  const files = Reflect.get(value, 'fileSystem')
  if (files != null) {
    if (
      typeof files !== 'object' ||
      Object.keys(files).some(
        (key) => !['read', 'write', 'entries', 'globScanMaxDepth'].includes(key),
      )
    )
      return undefined
    for (const access of ['read', 'write']) {
      const paths = Reflect.get(files, access)
      if (paths == null) continue
      if (
        !Array.isArray(paths) ||
        paths.length > 32 ||
        !paths.every((path) => typeof path === 'string')
      )
        return undefined
      for (const path of paths) lines.push(`Filesystem ${access}: ${path}`)
    }
    const entries = Reflect.get(files, 'entries')
    if (entries != null) {
      if (!Array.isArray(entries) || entries.length > 32) return undefined
      for (const entry of entries) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          Object.keys(entry).some((key) => !['access', 'path'].includes(key))
        )
          return undefined
        const access = Reflect.get(entry, 'access'),
          path = Reflect.get(entry, 'path')
        if (
          !['read', 'write', 'deny'].includes(String(access)) ||
          !path ||
          typeof path !== 'object'
        )
          return undefined
        const type = Reflect.get(path, 'type')
        if (
          Object.keys(path).some(
            (key) =>
              ![
                'type',
                type === 'path' ? 'path' : type === 'glob_pattern' ? 'pattern' : 'value',
              ].includes(key),
          )
        )
          return undefined
        const raw =
          type === 'path'
            ? Reflect.get(path, 'path')
            : type === 'glob_pattern'
              ? Reflect.get(path, 'pattern')
              : undefined
        if (typeof raw === 'string') lines.push(`Filesystem ${access} ${type}: ${raw}`)
        else if (type === 'special') {
          const special = Reflect.get(path, 'value')
          if (!special || typeof special !== 'object') return undefined
          const kind = Reflect.get(special, 'kind')
          if (
            typeof kind !== 'string' ||
            !['root', 'minimal', 'project_roots', 'tmpdir', 'slash_tmp', 'unknown'].includes(kind)
          )
            return undefined
          lines.push(`Filesystem ${access} special scope: ${kind}`)
          const selected = Reflect.get(special, 'path')
          if (selected != null && typeof selected !== 'string') return undefined
          if (typeof selected === 'string') lines.push(`Scope path: ${selected}`)
          const subpath = Reflect.get(special, 'subpath')
          if (subpath != null && typeof subpath !== 'string') return undefined
          if (typeof subpath === 'string') lines.push(`Scope subpath: ${subpath}`)
          if (Object.keys(special).some((key) => !['kind', 'path', 'subpath'].includes(key)))
            return undefined
        } else return undefined
      }
    }
    const depth = Reflect.get(files, 'globScanMaxDepth')
    if (depth != null) {
      if (typeof depth !== 'number' || !Number.isSafeInteger(depth)) return undefined
      lines.push(`Glob scan maximum depth: ${depth}`)
    }
  }
  return lines
}

/** Native response templates never cross IPC; each displayed action maps to this request's exact value. */
export function codexApprovalActions(
  params: object,
  mode: 'command' | 'file' | 'permissions',
  legacy: boolean,
  completeScope: string | undefined,
  targetComplete = true,
): { actions: NonNullable<NativePermissionRequest['actions']>; responses: Map<string, object> } {
  const actions: NonNullable<NativePermissionRequest['actions']> = []
  const responses = new Map<string, object>()
  const add = (
    action: Omit<NonNullable<NativePermissionRequest['actions']>[number], 'id'>,
    response: object,
  ): void => {
    if (actions.length >= 8) throw new Error('Native approval action budget exceeded.')
    const id = `native-${actions.length}`
    actions.push({ id, ...action })
    responses.set(id, response)
  }
  if (mode === 'permissions') {
    const profile = Reflect.get(params, 'permissions')
    add({ label: 'Deny permissions', kind: 'decline' }, { permissions: {}, scope: 'turn' })
    if (!targetComplete) return { actions, responses }
    add(
      {
        label: 'Allow for this turn',
        kind: 'allow',
        ...(completeScope ? { scope: completeScope } : {}),
      },
      { permissions: profile, scope: 'turn' },
    )
    if (completeScope) {
      add(
        {
          label: 'Allow for this session…',
          kind: 'rule',
          scope: completeScope,
          confirmation: 'Grant exactly these permissions for later turns in this native session.',
        },
        { permissions: profile, scope: 'session' },
      )
    }
    return { actions, responses }
  }
  const grantRoot = Reflect.get(params, 'grantRoot')
  const reason = Reflect.get(params, 'reason')
  const network = Reflect.get(params, 'networkApprovalContext')
  let decisions: unknown[]
  const available = Reflect.get(params, 'availableDecisions')
  if (!targetComplete) decisions = ['decline', 'cancel']
  else if (mode === 'file')
    decisions = [
      'accept',
      ...(grantRoot == null && reason == null && completeScope ? ['acceptForSession'] : []),
      'decline',
      'cancel',
    ]
  else if (available != null) {
    if (!Array.isArray(available) || available.length > 8)
      throw new Error('Invalid native available decisions.')
    decisions = available
  } else if (network != null) decisions = ['accept', 'acceptForSession', 'cancel']
  else decisions = ['accept', 'cancel']
  // Persistent command/network amendments are not offered by Pact. An unknown
  // native decision is never relabelled as a one-call or Session approval.
  for (const decision of decisions) {
    if (decision === 'accept') {
      // grantRoot has unstable native semantics: never relabel a broad root grant as a one-time file approval.
      if (mode === 'file' && grantRoot != null) continue
      if (
        Reflect.get(params, 'kind') === 'writeStdin' &&
        typeof Reflect.get(params, 'command') !== 'string'
      )
        continue
      add(
        {
          label:
            mode === 'file'
              ? 'Allow these file changes'
              : network
                ? 'Allow this network request'
                : Reflect.get(params, 'kind') === 'writeStdin'
                  ? 'Allow terminal input'
                  : 'Allow this command',
          kind: 'allow',
        },
        { decision: legacy ? 'approved' : decision },
      )
    } else if (decision === 'acceptForSession') {
      if (!completeScope || (mode === 'file' && (grantRoot != null || reason != null))) continue
      add(
        {
          label: 'Allow for this session…',
          kind: 'rule',
          scope: completeScope,
          confirmation:
            'Codex may reuse this approval for the displayed scope in this native session.',
        },
        { decision: legacy ? 'approved_for_session' : decision },
      )
    } else if (decision === 'decline') {
      add(
        { label: 'Decline and continue', kind: 'decline' },
        {
          decision: legacy
            ? { denied: { rejection: 'The user declined this request.' } }
            : decision,
        },
      )
    } else if (decision === 'cancel') {
      add({ label: 'Cancel this turn', kind: 'cancel' }, { decision: legacy ? 'abort' : decision })
    }
  }
  return { actions, responses }
}

export function cacheApprovalItem(
  items: Map<string, ApprovalItem>,
  item: object,
  threadId: unknown,
  turnId: unknown,
): void {
  const id = Reflect.get(item, 'id')
  if (
    typeof id !== 'string' ||
    id.length > 1024 ||
    typeof threadId !== 'string' ||
    threadId.length > 1024 ||
    typeof turnId !== 'string' ||
    turnId.length > 1024
  )
    return
  const key = JSON.stringify([threadId, turnId, id])
  if (!items.has(key) && items.size >= 128) return
  const changes = Reflect.get(item, 'changes')
  const paths: string[] = []
  let complete = Array.isArray(changes) && changes.length <= 256
  if (complete && Array.isArray(changes)) {
    for (const entry of changes) {
      if (!entry || typeof entry !== 'object') {
        complete = false
        break
      }
      const path = Reflect.get(entry, 'path'),
        kind = Reflect.get(entry, 'kind')
      if (
        !kind ||
        typeof kind !== 'object' ||
        !['add', 'delete', 'update'].includes(String(Reflect.get(kind, 'type')))
      ) {
        complete = false
        break
      }
      const destination =
        kind && typeof kind === 'object' ? Reflect.get(kind, 'move_path') : undefined
      if (
        typeof path !== 'string' ||
        !path ||
        path.length > 4096 ||
        (destination != null &&
          (typeof destination !== 'string' || !destination || destination.length > 4096))
      ) {
        complete = false
        break
      }
      paths.push(path)
      if (typeof destination === 'string') paths.push(destination)
    }
  }
  const command = Reflect.get(item, 'command'),
    cwd = Reflect.get(item, 'cwd')
  const next: ApprovalItem = {
    paths: complete ? [...new Set(paths)] : [],
    complete,
    ...(typeof command === 'string' && command.length <= 4096 ? { command } : {}),
    ...(typeof cwd === 'string' && cwd.length <= 4096 ? { cwd } : {}),
  }
  // One Run owns <=128 entries / 1 MiB; an incomplete target is never approvable.
  const bytes = Buffer.byteLength(JSON.stringify(next))
  const total = [...items].reduce(
    (sum, [entryKey, value]) =>
      sum +
      (entryKey === key
        ? 0
        : Buffer.byteLength(entryKey) + Buffer.byteLength(JSON.stringify(value))),
    0,
  )
  if (total + Buffer.byteLength(key) + 32 > 1024 * 1024) {
    items.delete(key)
    return
  }
  items.set(
    key,
    bytes > 32 * 1024 || total + bytes + Buffer.byteLength(key) > 1024 * 1024
      ? { paths: [], complete: false }
      : next,
  )
}

export function resolveCodexThreadConfiguration(
  input: Pick<AgentRunInput, 'model' | 'effort'>,
  response: { model: string; reasoningEffort?: string | null | undefined },
): CodexRunConfiguration {
  const model = input.model ?? response.model
  return {
    model,
    effort: input.effort ?? (model === response.model ? (response.reasoningEffort ?? null) : null),
  }
}

export function resolveLoadedCodexConfiguration(
  input: Pick<AgentRunInput, 'model' | 'effort'>,
  cached: CodexRunConfiguration,
): CodexRunConfiguration {
  return resolveCodexThreadConfiguration(input, {
    model: cached.defaultModel ?? cached.model,
    reasoningEffort: cached.defaultModel ? cached.defaultEffort : undefined,
  })
}

export function acceptsCodexReroute(
  threadId: string | undefined,
  turnId: string | undefined,
  eventThreadId: unknown,
  eventTurnId: unknown,
): eventThreadId is string {
  return (
    typeof eventThreadId === 'string' &&
    eventThreadId === threadId &&
    typeof eventTurnId === 'string' &&
    (!turnId || eventTurnId === turnId)
  )
}

export function* resolvedModelEvent(configuration: {
  model: string
  effort: string | null
}): Generator<NormalizedAgentEvent> {
  yield {
    agentId: 'codex',
    type: 'run.model.resolved',
    model: configuration.model,
    effort: configuration.effort,
  }
}

type ProbeFeature = 'hooks' | 'plugins' | 'remote_plugin'
export interface CodexFeatureInventory {
  readonly args: readonly string[]
  readonly probeDisableFeatures: readonly ProbeFeature[]
}

export function parseCodexFeatures(inventory: string): CodexFeatureInventory {
  const disabled = new Set<ProbeFeature>()
  let offset = 0,
    count = 0,
    entries = 0,
    host: { enabled: boolean; stage: string } | undefined,
    interruption: { enabled: boolean; stage: string } | undefined
  while (offset < inventory.length) {
    if (++count > CODEX_FEATURE_PROBE_LINES) throw new Error('Too many native features.')
    const end = inventory.indexOf('\n', offset)
    const line = inventory.slice(offset, end < 0 ? undefined : end).trim()
    offset = end < 0 ? inventory.length : end + 1
    if (!line) continue
    const entry =
      /^([a-z0-9][a-z0-9_.-]{0,127})\s+(stable|experimental|under development|removed|deprecated)\s+(true|false)$/u.exec(
        line,
      )
    if (!entry) throw new Error('Invalid native feature.')
    entries += 1
    const name = entry[1]
    if (
      entry[2] !== 'removed' &&
      (name === 'hooks' || name === 'plugins' || name === 'remote_plugin')
    )
      disabled.add(name)
    const feature = { enabled: entry[3] === 'true', stage: entry[2]! }
    if (entry[1] === 'code_mode_host') {
      if (host) throw new Error('Duplicate native host feature.')
      host = feature
    } else if (entry[1] === 'code_mode_interrupt') {
      if (interruption) throw new Error('Duplicate native interruption feature.')
      interruption = feature
    }
  }
  if (!entries) throw new Error('Empty native feature inventory.')
  if (
    host?.enabled &&
    (host.stage === 'removed' || !interruption || interruption.stage === 'removed')
  )
    throw new Error('Native host interruption is unavailable.')
  return Object.freeze({
    args: Object.freeze(
      host?.enabled ? ['--enable', 'code_mode_interrupt', 'app-server'] : ['app-server'],
    ),
    probeDisableFeatures: Object.freeze([...disabled]),
  })
}

export function codexSettingsDigest(value: object): string {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, entry: unknown) =>
        entry && typeof entry === 'object' && !Array.isArray(entry)
          ? Object.fromEntries(
              Object.entries(entry).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            )
          : entry,
      ),
    )
    .digest('hex')
}

function validApprovalPolicy(value: unknown): value is string | object {
  if (typeof value === 'string')
    return ['untrusted', 'on-failure', 'on-request', 'never'].includes(value)
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1
  )
    return false
  const granular: unknown = Reflect.get(value, 'granular')
  return (
    !!granular &&
    typeof granular === 'object' &&
    !Array.isArray(granular) &&
    Object.keys(granular).length > 0 &&
    Object.values(granular).every((flag) => typeof flag === 'boolean')
  )
}

export function nativeBaselineAllowsNetwork(sandbox: object): boolean {
  const type = Reflect.get(sandbox, 'type')
  const network = Reflect.get(sandbox, 'networkAccess')
  return (
    type === 'dangerFullAccess' ||
    (type === 'externalSandbox' ? network === 'enabled' : network === true)
  )
}

function validNativeSandbox(sandbox: object): boolean {
  const network = Reflect.get(sandbox, 'networkAccess')
  switch (Reflect.get(sandbox, 'type')) {
    case 'dangerFullAccess':
      return true
    case 'externalSandbox':
      return network === 'enabled' || network === 'restricted'
    case 'readOnly':
      return typeof network === 'boolean'
    case 'workspaceWrite': {
      const roots = Reflect.get(sandbox, 'writableRoots')
      return (
        typeof network === 'boolean' &&
        Array.isArray(roots) &&
        roots.every((root) => typeof root === 'string' && root.length > 0) &&
        ['excludeTmpdirEnvVar', 'excludeSlashTmp'].every(
          (key) => !Object.hasOwn(sandbox, key) || typeof Reflect.get(sandbox, key) === 'boolean',
        )
      )
    }
    default:
      return false
  }
}

export function validatedNativeBaseline(
  approvalPolicy: unknown,
  approvalsReviewer: unknown,
  sandbox: unknown,
  permissionProfile: unknown,
): CodexNativePermissionBaseline | undefined {
  if (
    !validApprovalPolicy(approvalPolicy) ||
    (approvalsReviewer !== 'user' && approvalsReviewer !== 'auto_review') ||
    !sandbox ||
    typeof sandbox !== 'object' ||
    Array.isArray(sandbox) ||
    !validNativeSandbox(sandbox) ||
    (permissionProfile !== null &&
      (typeof permissionProfile !== 'string' || !permissionProfile.trim())) ||
    !profileMatchesSandbox(permissionProfile, sandbox)
  )
    return undefined
  const baseline = {
    approvalPolicy,
    approvalsReviewer,
    sandboxPolicy: sandbox,
    permissionProfile,
  } satisfies CodexNativePermissionBaseline
  return Buffer.byteLength(JSON.stringify(baseline)) <= 64 * 1024 ? baseline : undefined
}

export function profileMatchesSandbox(id: unknown, sandbox: unknown): boolean {
  if (!sandbox || typeof sandbox !== 'object') return id == null
  const type = Reflect.get(sandbox, 'type')
  if (id === ':workspace') return type === 'workspaceWrite'
  if (id === ':read-only') return type === 'readOnly'
  if (id === ':danger-full-access') return type === 'dangerFullAccess'
  return true
}

export function permissionReadback(message: object): CodexNativePermissionBaseline {
  const result = Reflect.get(message, 'result')
  const profile = result?.activePermissionProfile
  const baseline = validatedNativeBaseline(
    result?.approvalPolicy,
    result?.approvalsReviewer,
    normalizeSandboxPolicy(result?.sandbox),
    profile == null ? null : (profile.id ?? undefined),
  )
  if (!baseline || Reflect.get(message, 'error'))
    throw new AgentExecutionError(
      'runtime_incompatible',
      'Codex did not return its actual native permissions. No task was submitted.',
      false,
    )
  return baseline
}

export function confirmPermissionMode(
  message: object,
  mode?: SessionPermissionMode,
  readOnly = false,
): CodexNativePermissionBaseline {
  const actual = permissionReadback(message)
  const type = Reflect.get(actual.sandboxPolicy, 'type')
  if (readOnly) {
    if (
      actual.approvalPolicy !== 'never' ||
      actual.approvalsReviewer !== 'user' ||
      type !== 'readOnly' ||
      nativeBaselineAllowsNetwork(actual.sandboxPolicy)
    )
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Codex did not confirm read-only sandbox permissions. No task was submitted.',
        false,
      )
  } else if (
    mode &&
    mode !== 'native' &&
    (actual.approvalPolicy !== (mode === 'full' ? 'never' : 'on-request') ||
      actual.approvalsReviewer !== (mode === 'auto' ? 'auto_review' : 'user') ||
      (mode === 'full'
        ? type !== 'dangerFullAccess'
        : actual.permissionProfile !== ':workspace' || type !== 'workspaceWrite'))
  )
    throw new AgentExecutionError(
      'runtime_incompatible',
      'Codex did not confirm the selected permission mode. No task was submitted; check native policy or choose another mode.',
      false,
    )
  return actual
}

// Keep the comparison-only sandbox off both settings/update and turn/start.
export function permissionParams(policy: object | undefined): object | undefined {
  if (!policy || !Object.hasOwn(policy, 'expectedSandboxPolicy')) return policy
  return {
    approvalPolicy: Reflect.get(policy, 'approvalPolicy'),
    approvalsReviewer: Reflect.get(policy, 'approvalsReviewer'),
    ...(Reflect.get(policy, 'permissions') == null
      ? { sandboxPolicy: Reflect.get(policy, 'expectedSandboxPolicy') }
      : { permissions: Reflect.get(policy, 'permissions') }),
  }
}

export function samePermissionPolicy(actual: unknown, expected: object): boolean {
  if (
    !actual ||
    typeof actual !== 'object' ||
    Array.isArray(actual) ||
    !validApprovalPolicy(Reflect.get(expected, 'approvalPolicy')) ||
    !['user', 'auto_review'].includes(Reflect.get(expected, 'approvalsReviewer')) ||
    !isDeepStrictEqual(
      Reflect.get(actual, 'approvalPolicy'),
      Reflect.get(expected, 'approvalPolicy'),
    ) ||
    Reflect.get(actual, 'approvalsReviewer') !== Reflect.get(expected, 'approvalsReviewer')
  )
    return false
  const sandbox = Reflect.get(actual, 'sandboxPolicy')
  const active = Reflect.get(actual, 'activePermissionProfile')
  if (
    !sandbox ||
    typeof sandbox !== 'object' ||
    Array.isArray(sandbox) ||
    !validNativeSandbox(sandbox) ||
    !profileMatchesSandbox(active?.id, sandbox) ||
    (active != null && (typeof active.id !== 'string' || !active.id.trim()))
  )
    return false
  const profile = Reflect.get(expected, 'permissions')
  const expectedSandbox = Reflect.get(expected, 'expectedSandboxPolicy')
  if (expectedSandbox !== undefined)
    return (active?.id ?? null) === (profile ?? null) && sameSandboxPolicy(sandbox, expectedSandbox)
  if (typeof profile === 'string') return profile === ':workspace' && active?.id === profile
  return (
    active?.id == null &&
    Reflect.get(expected, 'sandboxPolicy') != null &&
    Reflect.get(actual, 'sandboxPolicy') != null &&
    sameSandboxPolicy(Reflect.get(actual, 'sandboxPolicy'), Reflect.get(expected, 'sandboxPolicy'))
  )
}

function sameSandboxPolicy(actual: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(normalizeSandboxPolicy(actual), normalizeSandboxPolicy(expected))
}

export function normalizeSandboxPolicy(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Reflect.get(value, 'type') !== 'workspaceWrite')
    return value
  const roots = Reflect.get(value, 'writableRoots')
  if (!Array.isArray(roots) || !roots.every((root) => typeof root === 'string')) return value
  return { ...value, writableRoots: [...new Set(roots)].toSorted() }
}

export function probeIdentity(input: AgentNativeProbeInput): NativeEvidenceIdentity {
  const {
    sessionId,
    agentId,
    runId,
    requestId,
    nativeSessionId,
    nativeTurnId,
    bindingGeneration,
    executorId,
  } = input
  return {
    sessionId,
    agentId,
    requestId,
    nativeSessionId,
    bindingGeneration,
    ...(runId ? { runId } : {}),
    ...(nativeTurnId ? { nativeTurnId } : {}),
    ...(executorId ? { executorId } : {}),
  }
}

export function readConfirmedTerminalEvidence(
  terminalEvidence: Map<string, Extract<NativeProbeResult, { kind: 'ended' }>>,
  input: AgentNativeProbeInput,
  identity: NativeEvidenceIdentity,
  connectionExecutorId: string,
): Extract<NativeProbeResult, { kind: 'ended' }> | undefined {
  const entry = terminalEvidence.get(input.requestId)
  if (!entry) return undefined
  terminalEvidence.delete(input.requestId)
  terminalEvidence.set(input.requestId, entry)
  if (
    entry.identity.nativeSessionId !== input.nativeSessionId ||
    entry.identity.bindingGeneration !== input.bindingGeneration ||
    (input.nativeTurnId && entry.identity.nativeTurnId !== input.nativeTurnId)
  )
    return undefined
  return {
    ...entry,
    source:
      entry.identity.executorId === connectionExecutorId ? 'live_terminal' : 'stored_terminal',
    identity: {
      ...entry.identity,
      ...identity,
      ...(entry.identity.executorId ? { executorId: entry.identity.executorId } : {}),
    },
  }
}

export function resolveEphemeralCodexProbe(
  runtime: Pick<CodexAdapterRuntime, 'terminalEvidence' | 'executorId'>,
  connection: CodexAppServerConnection,
  owner: NativeBackground | undefined,
  thread: unknown,
  input: AgentNativeProbeInput,
  identity: NativeEvidenceIdentity,
): NativeProbeResult {
  const status = thread && typeof thread === 'object' ? Reflect.get(thread, 'status') : null
  const active =
    Boolean(status) && typeof status === 'object' && Reflect.get(status, 'type') === 'active'
  if (owner?.connection === connection && input.executorId === owner.connection.executorId) {
    connection.replayBackgroundNotifications()
    const replayed = readConfirmedTerminalEvidence(
      runtime.terminalEvidence,
      input,
      identity,
      connection.executorId,
    )
    if (replayed) return replayed
    if (
      active &&
      owner.primaryTurnId &&
      (!input.nativeTurnId || owner.primaryTurnId === input.nativeTurnId)
    ) {
      return {
        kind: owner.interactions.size ? 'waiting_user' : 'running',
        identity: {
          ...identity,
          nativeTurnId: owner.primaryTurnId,
          executorId: runtime.executorId,
        },
        source: 'live_runtime',
      }
    }
  }
  return {
    kind: 'no_evidence',
    identity,
    reason: active
      ? 'The ephemeral native thread still reports active work.'
      : 'Ephemeral native threads do not retain persisted turn history.',
  }
}

export function matchingTurn(turns: unknown, input: AgentNativeProbeInput): object | undefined {
  if (!Array.isArray(turns) || turns.length > 1000) return undefined
  const matches = turns.filter(
    (turn) =>
      turn &&
      typeof turn === 'object' &&
      (input.nativeTurnId
        ? Reflect.get(turn, 'id') === input.nativeTurnId
        : Array.isArray(Reflect.get(turn, 'items')) &&
          Reflect.get(turn, 'items').some(
            (item: unknown) =>
              item &&
              typeof item === 'object' &&
              Reflect.get(item, 'type') === 'userMessage' &&
              Reflect.get(item, 'clientId') === input.requestId,
          )),
  )
  if (matches.length !== 1) return undefined
  return matches[0]
}

export function historicalOutput(
  turns: unknown,
  input: AgentNativeProbeInput,
  terminalComplete = false,
): Extract<NativeProbeResult, { kind: 'no_evidence' }>['output'] {
  const turn = matchingTurn(turns, input)
  if (!turn) return undefined
  const items = Reflect.get(turn, 'items')
  if (!Array.isArray(items)) return undefined
  using answer = new AgentAnswerAssembler(input.requestId)
  let full = terminalComplete && Reflect.get(turn, 'itemsView') === 'full'
  const ids = new Set<string>()
  let plan: { nativeId: string; text: string } | undefined
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof Reflect.get(item, 'type') !== 'string') {
      full = false
      continue
    }
    const type = Reflect.get(item, 'type'),
      id = Reflect.get(item, 'id'),
      text = Reflect.get(item, 'text')
    if (type === 'agentMessage' || type === 'plan') {
      if (typeof id !== 'string' || !id || typeof text !== 'string' || ids.has(id)) {
        full = false
        continue
      }
      ids.add(id)
      if (type === 'agentMessage') answer.complete(id, text)
      else if (text.trim()) plan = { nativeId: id, text }
    }
  }
  const snapshot = answer.snapshot
  return snapshot.text || plan
    ? {
        outputId: answer.outputId,
        ...snapshot,
        completeness: full ? 'complete' : 'partial',
        ...(plan ? { plan } : {}),
      }
    : undefined
}

export function storedTurnOutcome(
  turn: object,
): 'completed' | 'failed' | 'interrupted' | undefined {
  const id = Reflect.get(turn, 'id')
  const status = Reflect.get(turn, 'status')
  const completedAt = Reflect.get(turn, 'completedAt')
  const startedAt = Reflect.get(turn, 'startedAt')
  const durationMs = Reflect.get(turn, 'durationMs')
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 1024 ||
    !['completed', 'failed', 'interrupted'].includes(status) ||
    !Number.isSafeInteger(completedAt) ||
    completedAt < 0 ||
    (startedAt != null &&
      (!Number.isSafeInteger(startedAt) || startedAt < 0 || startedAt > completedAt)) ||
    (durationMs != null && (!Number.isSafeInteger(durationMs) || durationMs < 0)) ||
    (status === 'completed' && Reflect.get(turn, 'error') != null)
  )
    return undefined
  return status
}

export function describeTool(
  item: object,
  cwd: string,
  completed: boolean,
):
  | { toolCallId: string; toolName: string; title: string; detail?: string | undefined }
  | undefined {
  const toolCallId = Reflect.get(item, 'id')
  const type = Reflect.get(item, 'type')
  if (typeof toolCallId !== 'string' || typeof type !== 'string') return undefined

  switch (type) {
    case 'commandExecution': {
      const command = stringValue(Reflect.get(item, 'command'))
      return {
        toolCallId,
        toolName: 'command',
        title: completed ? 'Ran a command' : 'Running a command',
        ...(command ? { detail: AgentActivityDetail.redact(command) } : {}),
      }
    }
    case 'fileChange': {
      const changes = Reflect.get(item, 'changes')
      const count = Array.isArray(changes) ? changes.length : 0
      return {
        toolCallId,
        toolName: 'fileChange',
        title: completed ? 'Reviewed file changes' : 'Reviewing file changes',
        ...(count > 0 ? { detail: `${count} ${count === 1 ? 'file' : 'files'}` } : {}),
      }
    }
    case 'mcpToolCall': {
      const tool = stringValue(Reflect.get(item, 'tool')) || 'MCP tool'
      const server = stringValue(Reflect.get(item, 'server'))
      return {
        toolCallId,
        toolName: tool.slice(0, 120),
        title: completed ? `Used ${tool}` : `Using ${tool}`,
        ...(server ? { detail: AgentActivityDetail.redact(server) } : {}),
      }
    }
    case 'dynamicToolCall': {
      const tool = stringValue(Reflect.get(item, 'tool')) || 'tool'
      return {
        toolCallId,
        toolName: tool.slice(0, 120),
        title: completed ? `Used ${tool}` : `Using ${tool}`,
      }
    }
    case 'collabToolCall': {
      const tool = stringValue(Reflect.get(item, 'tool')) || 'collaboration'
      return {
        toolCallId,
        toolName: tool.slice(0, 120),
        title: completed ? 'Finished collaboration step' : 'Coordinating with an Agent',
      }
    }
    case 'webSearch': {
      const query = stringValue(Reflect.get(item, 'query'))
      return {
        toolCallId,
        toolName: 'webSearch',
        title: completed ? 'Searched the web' : 'Searching the web',
        ...(query ? { detail: AgentActivityDetail.redact(query) } : {}),
      }
    }
    case 'imageView': {
      const rawPath = stringValue(Reflect.get(item, 'path'))
      const path = rawPath ? AgentActivityDetail.projectPath(rawPath, cwd) : ''
      return {
        toolCallId,
        toolName: 'imageView',
        title: path ? `Viewing ${basename(path)}` : 'Viewing an image',
        ...(path ? { detail: path } : {}),
      }
    }
    default:
      return undefined
  }
}

export function reasoningSummary(item: object): string {
  const summary = Reflect.get(item, 'summary')
  if (typeof summary === 'string') return summary.trim()
  if (!Array.isArray(summary)) return ''
  return summary
    .map((part) => {
      if (typeof part === 'string') return part
      if (!part || typeof part !== 'object') return ''
      const text = Reflect.get(part, 'text')
      return typeof text === 'string' ? text : ''
    })
    .filter(Boolean)
    .join('\n\n')
    .trim()
}

export function toolFailed(item: object): boolean {
  const status = Reflect.get(item, 'status')
  const success = Reflect.get(item, 'success')
  const exitCode = Reflect.get(item, 'exitCode')
  return (
    status === 'failed' ||
    status === 'declined' ||
    success === false ||
    Boolean(Reflect.get(item, 'error')) ||
    (typeof exitCode === 'number' && exitCode !== 0)
  )
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
    return value.join(' ')
  }
  return ''
}

export function observeThreadTitle(
  thread: unknown,
  observe: ((nativeSessionId: string, logicalTitle?: string) => void) | undefined,
): void {
  if (!thread || typeof thread !== 'object') return
  const name = Reflect.get(thread, 'name'),
    id = Reflect.get(thread, 'id')
  if (typeof id === 'string' && typeof name === 'string' && name.trim())
    observe?.(id, cleanTitle(name))
}

export function threadTitle(thread: unknown): string | undefined {
  return thread && typeof thread === 'object' ? cleanTitle(Reflect.get(thread, 'name')) : undefined
}

export function cleanTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const plain = value.trim()
  // Derived Native names and raw Pact prompt envelopes are not Agent-generated
  // Pact titles. Check before the 120-character logical-title projection.
  if (plain.startsWith('[Pact] ') || containsPactPromptEnvelopeMarker(plain)) return undefined
  let end = Math.min(plain.length, 120)
  if (end > 0 && end < plain.length) {
    const last = plain.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
  }
  const title = plain.slice(0, end).trim()
  return title || undefined
}

/**
 * Bounded per-Turn reasoning summary prefix tracker (S3-Advisory).
 * Clears `pendingPrefix` immediately on first non-empty emission and bounds
 * incomplete reasoning items (`CODEX_MAX_REASONING_ITEMS`) and cumulative
 * buffered prefix bytes (`CODEX_MAX_REASONING_PREFIX_BYTES`).
 */
export class CodexReasoningSummaryTracker {
  private readonly states = new Map<string, { pendingPrefix: string; emitted: boolean }>()
  private prefixBytes = 0

  pushDelta(
    itemId: string,
    delta: string,
  ): { kind: 'emit'; text: string } | { kind: 'buffered' } | { kind: 'overflow'; error: Error } {
    const existing = this.states.get(itemId)
    const state = existing ?? { pendingPrefix: '', emitted: false }
    if (!state.emitted && !delta.trim()) {
      const deltaBytes = Buffer.byteLength(delta, 'utf8')
      if (
        (!existing && this.states.size >= CODEX_MAX_REASONING_ITEMS) ||
        this.prefixBytes + deltaBytes > CODEX_MAX_REASONING_PREFIX_BYTES
      ) {
        return {
          kind: 'overflow',
          error: new AgentExecutionError(
            'response_too_large',
            'Codex reasoning summary exceeded its working-memory budget.',
            false,
          ),
        }
      }
      state.pendingPrefix += delta
      this.prefixBytes += deltaBytes
      this.states.set(itemId, state)
      return { kind: 'buffered' }
    }
    if (!state.emitted) {
      const combined = `${state.pendingPrefix}${delta}`
      if (state.pendingPrefix.length > 0) {
        this.prefixBytes = Math.max(
          0,
          this.prefixBytes - Buffer.byteLength(state.pendingPrefix, 'utf8'),
        )
        state.pendingPrefix = ''
      }
      state.emitted = true
      if (existing || this.states.size < CODEX_MAX_REASONING_ITEMS) {
        this.states.set(itemId, state)
      }
      return { kind: 'emit', text: combined }
    }
    return delta ? { kind: 'emit', text: delta } : { kind: 'buffered' }
  }

  complete(itemId: string): void {
    const prev = this.states.get(itemId)
    if (prev?.pendingPrefix) {
      this.prefixBytes = Math.max(
        0,
        this.prefixBytes - Buffer.byteLength(prev.pendingPrefix, 'utf8'),
      )
    }
    this.states.delete(itemId)
  }
}

export function buildCodexStartupRequest(
  input: AgentRunInput,
  toolConfig: { config: object; nativePolicy: object },
  readOnly = false,
): { method: 'thread/resume' | 'thread/start'; params: Record<string, unknown> } {
  const developerInstructions = isPersistentCodexLead(input)
    ? formatCodexStickyLeadDeveloperInstructions(input.leadInstructions)
    : undefined
  // Capture the native defaults before applying model overrides on turn/start.
  if (input.nativeSessionId) {
    return {
      method: 'thread/resume',
      params: {
        threadId: input.nativeSessionId,
        excludeTurns: true,
        cwd: input.cwd,
        config: toolConfig.config,
        ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        ...(readOnly ? toolConfig.nativePolicy : {}),
      },
    }
  }
  const ephemeral = input.rolePersistence === 'ephemeral_cold' && !input.persistNativeThread
  return {
    method: 'thread/start',
    params: {
      cwd: input.cwd,
      ephemeral,
      allowProviderModelFallback: false,
      config: toolConfig.config,
      ...(developerInstructions !== undefined ? { developerInstructions } : {}),
      ...(readOnly || (input.permissionMode && input.permissionMode !== 'native')
        ? toolConfig.nativePolicy
        : {}),
    },
  }
}

/**
 * Classify `thread/resume` RPC rejection (S3-F7): map ONLY confirmed missing
 * thread/rollout rejections to `context_resume_failed`; JSON-RPC `Method not found`
 * (-32601) and other RPC errors preserve the original binding.
 */
export function isCodexOccupiedThreadError(
  rpcError: unknown,
  nativeSessionId: string | undefined,
): boolean {
  if (!nativeSessionId || !rpcError || typeof rpcError !== 'object' || Array.isArray(rpcError)) {
    return false
  }
  const rpcCode = Reflect.get(rpcError, 'code')
  const message = Reflect.get(rpcError, 'message')
  return (
    rpcCode === -32_600 &&
    typeof message === 'string' &&
    message === `thread ${nativeSessionId} already has an active writer`
  )
}

export function classifyCodexStartupRejection(
  rpcError: unknown,
  nativeSessionId: string | undefined,
): Error {
  if (!nativeSessionId) return classifyCodexRpcError(rpcError, 'Codex rejected thread/start.')
  const rpcCode =
    rpcError && typeof rpcError === 'object' && !Array.isArray(rpcError)
      ? Reflect.get(rpcError, 'code')
      : undefined
  if (isCodexOccupiedThreadError(rpcError, nativeSessionId)) return new NativeThreadOccupiedError()
  if (isCodexArchivedSessionRejection(rpcError, nativeSessionId))
    return new NativeThreadArchivedError(
      formatCodexRpcErrorMessage(
        rpcError,
        `thread ${nativeSessionId} is archived`,
        'Codex thread/resume rejected: ',
      ),
    )
  if (isCodexClosingThreadError(rpcError, nativeSessionId))
    return new AgentExecutionError(
      'transient_transport',
      formatCodexRpcErrorMessage(
        rpcError,
        `thread ${nativeSessionId} is closing; try again.`,
        'Codex thread/resume rejected: ',
      ),
      true,
    )
  const rawRpcMessage = extractCodexRpcErrorMessage(rpcError) ?? ''
  if (
    rpcCode === -32_601 ||
    rpcCode === -32_602 ||
    /\bmethod\s+not\s+found\b/iu.test(rawRpcMessage)
  ) {
    return new AgentExecutionError(
      'protocol_error',
      formatCodexRpcErrorMessage(
        rpcError,
        'Codex rejected thread/resume with a protocol error.',
        'Codex thread/resume rejected: ',
      ),
      false,
    )
  }
  if (!isCodexMissingThreadError(rawRpcMessage, rpcCode, nativeSessionId))
    return classifyCodexRpcError(
      rpcError,
      'Codex rejected thread/resume.',
      'Codex thread/resume rejected: ',
    )
  return new AgentExecutionError(
    'context_resume_failed',
    formatCodexRpcErrorMessage(
      rpcError,
      'Saved native session was not found.',
      'Codex thread/resume could not find the saved native session: ',
    ),
    false,
  )
}

export function buildCodexRecoveryConfiguration(
  input: AgentRunInput,
  resolvedModel: unknown,
  resolvedEffort: unknown,
  appliedPolicy: object,
): { model: string; effort: string | null; policy: object } | undefined {
  // Absent reasoningEffort is unknown. It must not become a known-null
  // default merely because the display configuration accepts null.
  const effectiveEffort = input.effort ?? resolvedEffort
  if (
    input.host?.recovery &&
    typeof resolvedModel === 'string' &&
    resolvedModel.length > 0 &&
    resolvedModel.length <= 160 &&
    (effectiveEffort === null ||
      (typeof effectiveEffort === 'string' &&
        effectiveEffort.length > 0 &&
        effectiveEffort.length <= 80)) &&
    freezeNativeJsonFrame(appliedPolicy) <= 64 * 1024
  ) {
    return { model: resolvedModel, effort: effectiveEffort, policy: appliedPolicy }
  }
  return undefined
}

export function buildCodexRecoverySettings(
  input: AgentRunInput,
  recoveryConfiguration: { model: string; effort: string | null; policy: object },
  modeModel: string,
  serviceTier: 'fast' | 'priority' | 'default' | undefined,
  workflow: AgentRunInput['promptEnvelope']['collaboration'],
): RunEffectiveExecutionSettings | undefined {
  if (!serviceTier) return undefined
  const applied = {
    model: recoveryConfiguration.model,
    modelSelection: modeModel,
    effort: input.effort ?? recoveryConfiguration.effort,
    speed: serviceTier === 'priority' ? ('fast' as const) : ('standard' as const),
    policy: recoveryConfiguration.policy,
    collaborationMode: collaborationPlanMode(
      workflow,
      input.promptEnvelope.collaborationAuthorization,
    )
      ? 'plan'
      : 'default',
  }
  return {
    version: 1,
    provider: 'codex',
    model: applied.model,
    effort: { known: true, value: applied.effort },
    speed: applied.speed,
    permissionMode: input.permissionMode ?? 'native',
    configurationSha256: codexSettingsDigest(applied),
    provenance: 'codex_thread_configuration',
  }
}

export function buildCodexTurnStartParams(params: {
  threadId: string
  input: AgentRunInput
  workflow: AgentRunInput['promptEnvelope']['collaboration']
  authorization: AgentRunInput['promptEnvelope']['collaborationAuthorization']
  sourceReader: NonNullable<NonNullable<AgentRunInput['host']>['workflow']>['sourceReader']
  sourceReadForm: AgentSourceReadForm
  withSourceCallable: (text: string) => string
  phasePolicy: object | undefined
  readOnly?: boolean | undefined
  modeModel: string
  modeEffort: string | null | undefined
  serviceTier: 'fast' | 'priority' | 'default' | undefined
  omitCompactRoster?: boolean | undefined
  leadInstructionFallbackText?: string | undefined
}): Record<string, unknown> {
  const {
    threadId,
    input,
    workflow,
    authorization,
    sourceReader,
    sourceReadForm,
    withSourceCallable,
    phasePolicy,
    readOnly = false,
    modeModel,
    modeEffort,
    serviceTier,
    omitCompactRoster = false,
    leadInstructionFallbackText,
  } = params
  const leadReadOnly =
    readOnly && (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && (input.subagentDepth ?? 0) === 0
  const isTriage = input.runPurpose === 'incremental_triage'
  const roleInstructions = isTriage ? undefined : input.roleInstructions?.trim()
  const fallbackLeadText = isTriage ? undefined : leadInstructionFallbackText?.trim()
  return {
    threadId,
    clientUserMessageId: input.runId,
    input: [
      ...(workflow || sourceReader
        ? [
            {
              type: 'text',
              text: withSourceCallable(
                workflow
                  ? collaborationInstructions(workflow, authorization, undefined, {
                      leadReadOnly,
                      delegationAvailable: !omitCompactRoster,
                    })
                  : frozenSourceInstructions,
              ),
            },
          ]
        : []),
      ...(fallbackLeadText
        ? [
            {
              type: 'text',
              text: fallbackLeadText,
            },
          ]
        : []),
      ...(roleInstructions
        ? [
            {
              type: 'text',
              text: `Role instructions:\n${roleInstructions}`,
            },
          ]
        : []),
      ...codexPromptInput(
        input.promptEnvelope,
        sourceReader ? (target) => sourceReader.navigation(target, sourceReadForm) : undefined,
        cutoffSourceNavigator(sourceReader, sourceReadForm),
        omitCompactRoster ? { omitCompactRoster: true } : undefined,
      ),
    ],
    ...(readOnly || (workflow && (input.permissionMode ?? 'native') !== 'native')
      ? permissionParams(phasePolicy)
      : {}),
    model: modeModel,
    effort: input.effort ?? modeEffort ?? null,
    collaborationMode: {
      mode: collaborationPlanMode(workflow, authorization) ? 'plan' : 'default',
      settings: {
        model: modeModel,
        reasoning_effort: input.effort ?? modeEffort ?? null,
        developer_instructions: null,
      },
    },
    ...(serviceTier ? { serviceTierForTurn: serviceTier } : {}),
  }
}

export function extractCodexToolInvocationArgs(item: object): unknown {
  const type = Reflect.get(item, 'type')
  switch (type) {
    case 'commandExecution': {
      const command = Reflect.get(item, 'command')
      if (typeof command !== 'string' || !command) return undefined
      const cwd = Reflect.get(item, 'cwd')
      return typeof cwd === 'string' && cwd ? { command, cwd } : { command }
    }
    case 'fileChange': {
      const changes = Reflect.get(item, 'changes')
      return Array.isArray(changes) && changes.length > 0 ? { changes } : undefined
    }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const args = Reflect.get(item, 'arguments') ?? Reflect.get(item, 'input')
      if (args === undefined) return undefined
      const server = Reflect.get(item, 'server')
      return typeof server === 'string' && server ? { server, args } : { args }
    }
    case 'webSearch': {
      const query = Reflect.get(item, 'query')
      return typeof query === 'string' && query ? { query } : undefined
    }
    case 'imageView': {
      const path = Reflect.get(item, 'path')
      return typeof path === 'string' && path ? { path } : undefined
    }
    default:
      return undefined
  }
}
export function applyCodexWorkflowMcpToolCall(params: {
  item: object
  runId: string
  peerServerName: string
  peerToolServer: PactPeerToolServer
  peerReceipt: string | undefined
  capturePlan: (nativeId: string, text: string) => void
  captureRetainedPlan: (nativeId: unknown) => void
  captureInputResult: (outcome: CollaborationInputObservation) => void
  captureReview: (verdict: CollaborationReviewObservation) => void
  captureDelegation?: ((nativeCallId: string, args: DelegateRoleInput) => void) | undefined
}): void {
  const {
    item,
    runId,
    peerServerName,
    peerToolServer,
    peerReceipt,
    capturePlan,
    captureRetainedPlan,
    captureInputResult,
    captureReview,
    captureDelegation,
  } = params
  if (
    Reflect.get(item, 'type') !== 'mcpToolCall' ||
    Reflect.get(item, 'server') !== peerServerName
  ) {
    return
  }
  const tool = String(Reflect.get(item, 'tool'))
  if (
    ![
      'submit_review',
      'submit_input_result',
      'retain_current_plan',
      'present_code_trail',
      'publish_plan',
      'delegate_role',
    ].includes(tool)
  ) {
    return
  }
  const status = Reflect.get(item, 'status')
  const callError = Reflect.get(item, 'error')
  const result = Reflect.get(item, 'result')
  const structured =
    result && typeof result === 'object' ? Reflect.get(result, 'structuredContent') : undefined
  const isErrorResult =
    result && typeof result === 'object' && Reflect.get(result, 'isError') === true
  const codeTrailCall = tool === 'present_code_trail'
  const rawCallId = Reflect.get(item, 'id')
  const callId = typeof rawCallId === 'string' ? rawCallId : ''
  const inputResultCall = tool === 'submit_input_result'
  const retentionCall = tool === 'retain_current_plan'
  const publishPlanCall = tool === 'publish_plan'
  const delegateRoleCall = tool === 'delegate_role'
  const receipt =
    structured && typeof structured === 'object'
      ? Reflect.get(
          structured,
          codeTrailCall
            ? 'pactCodeTrail'
            : delegateRoleCall
              ? 'pactDelegation'
              : publishPlanCall
                ? 'pactPublishedPlan'
                : retentionCall
                  ? 'pactPlanRetention'
                  : inputResultCall
                    ? 'pactInputResult'
                    : 'pactReview',
        )
      : undefined
  const rawStageToken: unknown =
    receipt && typeof receipt === 'object' ? Reflect.get(receipt, 'stageToken') : undefined
  const stageToken = typeof rawStageToken === 'string' ? rawStageToken : undefined
  const transportFailed = status === 'failed' || status === 'cancelled' || callError !== null
  const failedTerminal = transportFailed || (status === 'completed' && isErrorResult)
  if (failedTerminal) {
    if (peerReceipt) {
      if (codeTrailCall) {
        // A concurrent tool rejection without a token does not own the turn's staged trail.
        const token = stageToken?.trim() ? stageToken : undefined
        if (token || transportFailed)
          peerToolServer.settleCodeTrail(peerReceipt, callId, token, false)
      } else if (delegateRoleCall) {
        const transportLevelFailure =
          callError !== null && (result === null || result === undefined)
        peerToolServer.releaseStagedDelegation(peerReceipt, stageToken, transportLevelFailure)
      } else if (publishPlanCall && stageToken !== undefined) {
        peerToolServer.discardStagedPlanChunk(peerReceipt, stageToken)
      }
    }
    return
  }
  if (status !== 'completed') {
    return
  }
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    Reflect.get(receipt, 'receipt') !== peerToolServer.capabilityReceipt ||
    !peerReceipt
  ) {
    return
  }
  if (codeTrailCall) {
    if (stageToken?.trim()) peerToolServer.settleCodeTrail(peerReceipt, callId, stageToken, true)
  } else if (delegateRoleCall) {
    const rawId = Reflect.get(item, 'id')
    if (
      captureDelegation &&
      typeof rawId === 'string' &&
      rawId.trim().length > 0 &&
      Reflect.get(receipt, 'ok') === true &&
      Reflect.get(receipt, 'staged') === true
    ) {
      const nativeCallId = `codex:${rawId.trim().slice(0, 200)}`
      const committedArgs = peerToolServer.commitStagedDelegation(
        peerReceipt,
        stageToken,
        nativeCallId,
      )
      if (committedArgs) {
        captureDelegation(nativeCallId, committedArgs)
      } else if (stageToken === undefined) {
        const parsed = delegateRoleInputSchema.safeParse(Reflect.get(item, 'arguments'))
        if (parsed.success) {
          captureDelegation(nativeCallId, parsed.data)
        }
      }
    }
  } else if (publishPlanCall) {
    if (
      peerToolServer.commitPublishedPlanChunk(
        Reflect.get(item, 'arguments'),
        peerReceipt,
        stageToken,
      )
    ) {
      const markdown = peerToolServer.acceptPublishedPlan(peerReceipt)
      if (markdown) capturePlan(`pact-plan-${runId}`, markdown)
    }
  } else if (retentionCall) {
    if (
      result &&
      typeof result === 'object' &&
      Reflect.get(result, 'isError') !== true &&
      Reflect.get(receipt, 'accepted') === true &&
      peerToolServer.acceptPlanRetention(Reflect.get(item, 'arguments'), peerReceipt)
    ) {
      captureRetainedPlan(Reflect.get(item, 'id'))
    }
  } else if (inputResultCall) {
    const outcome = peerToolServer.acceptInputResult(Reflect.get(item, 'arguments'), peerReceipt)
    if (
      outcome &&
      result &&
      typeof result === 'object' &&
      Reflect.get(result, 'isError') !== true &&
      Reflect.get(receipt, 'outcome') === outcome.outcome &&
      JSON.stringify(Reflect.get(receipt, 'questions')) === JSON.stringify(outcome.questions)
    ) {
      captureInputResult(outcome)
    }
  } else {
    const verdict = peerToolServer.acceptReview(Reflect.get(item, 'arguments'), peerReceipt)
    if (
      verdict &&
      result &&
      typeof result === 'object' &&
      Reflect.get(result, 'isError') !== true
    ) {
      if (isDeepStrictEqual(receipt, { ...verdict, receipt: peerToolServer.capabilityReceipt })) {
        captureReview(verdict)
      }
    }
  }
}
