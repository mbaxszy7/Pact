import type {
  AgentNativeForkBoundary,
  AgentNativeForkWitness,
  AgentSpeed,
  ExpectedBackgroundHandoff,
  ClaudePlanCheckpoint,
  CollaborationInputObservation,
  CollaborationRetainedPlan,
  CollaborationReviewObservation,
  ConfirmedUnsentBoundary,
  CreateSessionToolResult,
  DelegateRoleResult,
  ListSessionsToolResult,
  ListTerminalsToolResult,
  NativeBackgroundReport,
  NativeBackgroundReportIdentity,
  NativeEvidenceIdentity,
  NativeLoopDeltaObservation,
  NativePermissionDecision,
  NativePermissionRequest,
  NativeProbeResult,
  NativeUserInputRequest,
  NativeUserInputResult,
  NormalizedAgentEvent,
  NativeCheckPhysicalOwner,
  OrganizeSessionToolResult,
  ProposeLeadSessionActionToolResult,
  ReadPactLogsToolResult,
  ReadParentSessionToolResult,
  ReadSessionToolResult,
  ReadTerminalToolResult,
  RoleCapability,
  RolePersistence,
  RunEffectiveExecutionSettings,
  SendSessionMessageToolResult,
  SendParentMessageToolResult,
  SessionControlToolError,
  EnterWorktreeToolResult,
  ExitWorktreeToolResult,
  SessionPermissionMode,
  SkillBinding,
  TurnWriteAccess,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import type { AgentPromptEnvelope } from './prompt-envelope.js'
import type { AgentCollaborationSourceReader } from './source-capability.js'

export type AgentId = 'claude' | 'codex' | 'agy'

export type NativePermissionRequester = (
  request: Omit<NativePermissionRequest, 'id' | 'createdAt'>,
  signal: AbortSignal,
) => Promise<NativePermissionDecision>

export type NativeUserInputRequester = (
  request: NativeUserInputRequest,
  signal: AbortSignal,
) => Promise<NativeUserInputResult>

export type NativeTitleObserver = (nativeSessionId: string, logicalTitle?: string) => void

export interface AgentProbeResult {
  id: AgentId
  available: boolean
  version?: string
  reason?: string
}

export interface AgentNativeCheckOperation<T> {
  result: Promise<T>
  /** Resolves only after owned RPCs, readers, and their cleanup have physically joined. */
  physicalCompletion: Promise<void>
}

export interface AgentNativeCheckContext {
  operationId: string
  recordPhysicalOwner: (owner: NativeCheckPhysicalOwner) => void
}

export interface LiveBackgroundTurn extends ExpectedBackgroundHandoff {
  readonly requireBlockingReadOnlyHook?: boolean
  readonly codeTrail?: boolean
  readonly taskControls?: boolean
  readonly skillProposals?: boolean
  readonly sessionId: string
  readonly roleId?: string | undefined
  readonly cwd: string
  readonly hasSourceReader: boolean
  readonly requestSessionTitle: boolean
  readonly roleCapability: RoleCapability
  readonly turnWriteAccess: TurnWriteAccess
  readonly roleInstructions?: string | undefined
  readonly compactRoster?: string | undefined
  readonly model?: string | undefined
  readonly effort?: string | undefined
  readonly permissionMode?: SessionPermissionMode | undefined
  readonly speed?: AgentSpeed | undefined
}

export type LiveBackgroundHandoffProjectionState = 'available' | 'unavailable' | 'unconfirmed'

/** One queued root on an already running Claude Query. Consumption precedes materialization. */
export interface PostTerminalSuccessor {
  turn: LiveBackgroundTurn
  runId: string
  promptEnvelope: AgentPromptEnvelope
  sourceReader?: AgentCollaborationSourceReader | undefined
  signal: AbortSignal
  recalled(): void
  beforeYield(): void
  materialize(signal: AbortSignal): Promise<void>
  stopAfterAttach(): void
}

export interface AgentAdapter {
  closeUnattachedSuccessor?(runId: string): void
  canAcceptPostTerminalSuccessor?(turn: LiveBackgroundTurn): boolean
  submitPostTerminalSuccessor?(request: PostTerminalSuccessor): Promise<void>
  readonly id: AgentId
  readonly executorId?: string
  hasActiveBackgroundWork?(runId?: string, executorId?: string): boolean
  /** True only while a physically unexited background run owner still exists. */
  hasLiveBackgroundWork?(runId?: string, executorId?: string): boolean
  /** True while this adapter still holds any active run, check, fork, or settings resource. */
  hasActiveResources?(): boolean
  /** Resolves once any unconfirmed closing native processes owned by this adapter exit. */
  whenPhysicallyReleased?(): Promise<void> | undefined
  isBackgroundWakeRunning?(runId: string, executorId: string): boolean
  /**
   * True only while this exact live executor has already observed its foreground terminal
   * outcome, has no active/unconfirmed background work, wake, or pending permission wait,
   * and is only draining process exit / cleanup before releasing ownership.
   */
  isPostTerminalDraining?(runId: string, executorId: string): boolean
  backgroundWriteCapable?(runId: string, executorId: string): boolean | undefined
  /** Observable work retained by this exact executor after its root reply ends. */
  backgroundWork?(runId: string, executorId: string): 'working' | 'stoppable' | undefined
  /** Presentation only. An executor may retain a wake lease without visible work. */
  projectedBackgroundWork?(runId: string, executorId: string): 'working' | 'stoppable' | undefined
  /** Wall-clock start of the background batch held by this exact run and executor. */
  backgroundWorkStartedAt?(runId: string, executorId: string): string | undefined
  /** Send native cancellation to that owner. The observation still proves settlement. */
  stopBackgroundWork?(runId: string, executorId: string, signal: AbortSignal): Promise<void>
  /**
   * Returns true when a live persistent session can immediately accept a new foreground Turn
   * in the same process while keeping existing background tasks alive untouched.
   */
  canCoordinateWithLiveBackground?(input: LiveBackgroundTurn): boolean
  canAcceptTurnWithLiveBackground?(input: LiveBackgroundTurn): boolean
  /**
   * Tri-state projection for UI hints while background work runs: distinguishes confirmed
   * compatibility (`available`), incompatibility (`unavailable`), and an expired/unconfirmed
   * local launch preference cache (`unconfirmed`).
   */
  projectTurnWithLiveBackground?(input: LiveBackgroundTurn): LiveBackgroundHandoffProjectionState
  probe(signal?: AbortSignal): Promise<AgentProbeResult>
  discoverSkills?(cwd: string, signal: AbortSignal): Promise<SkillBinding[]>
  setSkillCatalogListener?(listener: (() => void) | undefined): void
  preflightPrompt?(input: AgentRunInput): void
  /** Withdraw only the matching frozen-source capability; native work observation remains owned. */
  retireSourceGrant?(owner: { runId: string; grant: string }): void
  probeNativeStatus?(input: AgentNativeProbeInput, signal: AbortSignal): Promise<NativeProbeResult>
  beginNativeStatusCheck?(
    input: AgentNativeProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<NativeProbeResult>
  /** Read-only exact native-prefix preparation; never forks, resumes or submits a prompt. */
  prepareNativeFork?(
    input: AgentNativeForkSourceInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkBoundary>
  forkNativeContext?(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult>
  /** Pure readback. A persisted initialization witness is required to confirm cold readiness. */
  inspectNativeFork?(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkInspection>
  /** Initialize the same already-verified candidate, with zero Pact model input. */
  initializeNativeFork?(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult>
  run(input: AgentRunInput, signal: AbortSignal): AsyncIterable<NormalizedAgentEvent>
  /** Append only to the exact live owner; never interrupts, resumes, or starts a replacement Run. */
  steer?(input: AgentSteerInput, signal: AbortSignal): Promise<AgentSteerResult>
  /** Read-only receipt checking, separate from root outcome/continuation evidence. */
  probeNativeInputs?(input: AgentNativeInputProbeInput, signal: AbortSignal): Promise<void>
  beginNativeInputsCheck?(
    input: AgentNativeInputProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<void>
  enrichTitle?(input: AgentTitleEnrichmentInput, signal: AbortSignal): Promise<string | undefined>
  /** Cosmetic metadata only; never starts/resumes a Native context or submits model input. */
  setNativeTitle?(
    input: AgentNativeTitleInput,
    signal: AbortSignal,
  ): Promise<'synchronized' | 'unavailable' | 'unknown_delivery'>
  dispose(shutdown?: AgentShutdownSettlement): Promise<void>
}

/** App quit only: the existing foreground owner may settle before the same flush deadline. */
export interface AgentShutdownSettlement {
  flushDeadlineAt: number
  foregroundSettlement?: Promise<void> | undefined
}

export interface AgentSteerInput {
  runId: string
  inputId: string
  nativeSessionId: string
  nativeTurnId: string
  bindingGeneration: number
  nativeGeneration: string
  promptEnvelope: AgentPromptEnvelope
  recordDispatch: (phase: 'possibly_sent' | 'accepted' | 'rejected') => void
  /** A matched native input UUID, not merely SDK write completion. */
  recordConsumption: (inputId: string) => void
}

export type AgentSteerResult =
  | { status: 'accepted' | 'submitted' }
  | { status: 'unsupported' | 'rejected'; reason: string }

export interface AgentNativeForkSourceInput {
  cwd: string
  nativeSessionId: string
  nativeTurnId: string
  /** Exact ordered native User UUIDs consumed by this logical Run, including its root. */
  nativeInputIds?: readonly string[]
  runId: string
  bindingGeneration: number
  throughSequence: number
  /** Last Pact peer-context cursor accepted into this particular native prefix. */
  deliveryCursor: number
  /** Exact complete logical Pact answer, hashed with SHA-256; never a guessed final text fragment. */
  responseHash: string
}

export type {
  AgentNativeForkBoundary,
  AgentNativeForkWitness,
  AgyNativeForkCutMetadata,
  AgyRebuildInitializationWitness,
  CodexInitializationWitness,
  NativeInitializationWitness,
} from '@pact/contracts'

export interface AgentNativeForkInput {
  readonly sourceCwd: string
  operationId: string
  sessionId: string
  cwd: string
  model: string | null
  effort: string | null
  permissionMode: SessionPermissionMode
  readOnly?: boolean | undefined
  /** Pure trimmed user Lead instructions to persist onto forked native threads (e.g. Codex `thread/fork`). */
  leadInstructions?: string | undefined
  source: AgentNativeForkBoundary
  lastDispatchedPhase?: 'fork' | 'initialize'
  nativeSessionId?: string
  witness?: AgentNativeForkWitness
  requestPermission?: NativePermissionRequester
  requestUserInput?: NativeUserInputRequester
  /** Must commit possible dispatch before any native write/start. */
  onDispatched: (executorId: string) => Promise<void>
  onCandidate: (nativeSessionId: string, witness?: AgentNativeForkWitness) => Promise<void>
  reportNativeWork: (report: { executorId: string; state: 'unknown' | 'settled' }) => void
}

export interface AgentNativeForkResult {
  nativeSessionId: string
  witness: AgentNativeForkWitness
}

export type AgentNativeForkInspection =
  | { kind: 'verified'; result: AgentNativeForkResult; ready: boolean; workSettled: boolean }
  | { kind: 'missing'; reason: string }
  | { kind: 'unconfirmed'; reason: string }

export interface AgentNativeRunProbeInput extends NativeEvidenceIdentity {
  target?: 'run'
  cwd: string
  model: string | null
  effort: string | null
  observeNativeTitle?: NativeTitleObserver
  /** Root plus accurately consumed native inputs; absence preserves legacy single-Turn probing. */
  nativeInputIds?: readonly string[]
  /** Validated native terminal already persisted by Repository, never a legacy Completed label. */
  confirmedTerminal?: Extract<NativeProbeResult, { kind: 'ended' }>
  /** Explicit readback of a missing artifact, even when the natural answer is complete. */
  inspectMissingPlan?: boolean
  /** Host-frozen planner scope; ordinary/review roots do not recover plan metadata. */
  planSource?: boolean
  planCheckpoint?: ClaudePlanCheckpointSource | undefined
}

/** Borrowed host capability; only read after the native owner admits its working memory. */
export interface ClaudePlanCheckpointSource {
  checkpoint: ClaudePlanCheckpoint
  read(signal: AbortSignal): Promise<string>
}

export type AgentNativeProbeInput = AgentNativeRunProbeInput

export interface AgentNativeInputProbeInput extends AgentNativeRunProbeInput {
  /** At most 64 unresolved candidates; these are not the consumed native input history. */
  unresolvedInputIds: readonly string[]
  recordConsumption: (inputId: string) => void
}

export interface AgentTitleEnrichmentInput {
  runId: string
  sessionId: string
  nativeSessionId: string
  cwd: string
  observeNativeTitle?: NativeTitleObserver
}

export interface AgentNativeTitleInput {
  nativeSessionId: string
  cwd: string
  title: string
  /** Re-read the current Pact title, binding and Adapter ownership before dispatch. */
  isCurrent: () => boolean
}

export interface RunRecoveryPort {
  inputSha256: string
  expected?:
    | { settings: RunEffectiveExecutionSettings; executorId: string; nativeSessionId: string }
    | undefined
  recordEffectiveSettings: (
    settings: RunEffectiveExecutionSettings,
    identity: { executorId: string; nativeSessionId: string },
  ) => void
  recordConfirmedUnsent: (
    boundary: ConfirmedUnsentBoundary,
    identity: { executorId: string; nativeSessionId: string },
  ) => void
  /** Present only on an admitted replacement; checked at the real root delivery boundary. */
  canDispatch?: (() => boolean) | undefined
}

export interface RunLifecycleSink {
  readonly assertPermissionCurrent?: (() => void) | undefined
  /** The old reader keeps control through preparation. Commit synchronously at its transfer point. */
  prepareBackgroundHandoff?: (signal: AbortSignal) => Promise<{
    readonly commit: () => void
    discard?(): Promise<void>
  }>
  recordExecutor?: ((executorId: string) => void) | undefined
  /** Signals transient pre-launch internal wait state (e.g. lock wait) for calm generic UI feedback. */
  onPreparationWait?: ((active: boolean) => void) | undefined
  recordDispatch?:
    | ((
        phase: 'possibly_sent' | 'accepted' | 'rejected',
        nativeSessionId?: string,
        executorId?: string,
      ) => void)
    | undefined
  recordNativeEvidence?: ((evidence: NativeProbeResult) => void) | undefined
  commitOccupiedForkRebind?:
    | ((input: {
        readonly oldNativeSessionId: string
        readonly newNativeSessionId: string
        readonly executorId: string
      }) => { readonly ok: true; readonly bindingGeneration: number } | { readonly ok: false })
    | undefined
  recordInputConsumption?:
    | ((
        inputId: string,
        identity: Pick<NativeEvidenceIdentity, 'nativeSessionId' | 'nativeTurnId' | 'executorId'>,
      ) => void)
    | undefined
  recordOutputFailure?: ((error: Error) => void) | undefined
  waitForRootOutput?: (() => Promise<void>) | undefined
  /** Same root's latest append-only input scope; frozen duty/settings remain unchanged. */
  currentPromptEnvelope?: (() => AgentPromptEnvelope) | undefined
  observeNativeTitle?: NativeTitleObserver
  observeNativeDelta?: ((observation: NativeLoopDeltaObservation) => void) | undefined
  /** Read the confirmed Lead instructions SHA-256 recorded for this native thread binding. */
  readDeliveredInstructionsSha256?:
    | ((nativeSessionId: string, bindingGeneration?: number) => string | null)
    | undefined
  /** Record the confirmed Lead instructions SHA-256 for this native thread binding (CAS by generation & thread ID). */
  recordDeliveredInstructionsSha256?:
    | ((nativeSessionId: string, sha256: string, bindingGeneration?: number) => void)
    | undefined
}

export interface RunEffectsSink {
  recordArchivedEvent?: ((event: NormalizedAgentEvent) => void) | undefined
  recordBackgroundReport?: ((report: NativeBackgroundReport) => Promise<void>) | undefined
  recordBackgroundReportUnavailable?:
    | ((identity: NativeBackgroundReportIdentity) => void)
    | undefined
  recordUncertainEffects?:
    | ((reason: string, scope?: 'unlisted' | 'recorded_files') => void)
    | undefined
  backgroundWorkChanged?: (() => void) | undefined
  reportNativeEffects?:
    | ((report: {
        runId: string
        generation: string
        state: 'pending' | 'settled' | 'unknown'
        reason?: string
      }) => void)
    | undefined
}

export interface AgentDelegationEnqueueInput {
  readonly deliveryMode?: import('@pact/contracts').DelegationDeliveryMode | undefined
  readonly nativeCallId: string
  readonly roleSlug: string
  readonly goal: string
  readonly doneCriteria: string
  readonly brief?: string | undefined
  readonly contextRefs?: readonly string[] | undefined
  readonly suggestedPaths?: readonly string[] | undefined
  readonly resumeDelegationId?: string | undefined
}

export type AgentDelegationEnqueueResult = DelegateRoleResult
export type AgentDelegationValidationResult =
  | {
      readonly ok: true
      readonly targetRoleSlug: string
      readonly capability?: 'read_only' | 'write' | undefined
      readonly droppedPaths?: readonly string[] | undefined
      readonly resumeNativeSessionId?: string | undefined
    }
  | Extract<DelegateRoleResult, { readonly ok: false }>

export interface RunWorkflowSink {
  recordPlan?: ((plan: { nativeId: string; text: string }) => void) | undefined
  recordPlanUnavailable?: (() => void) | undefined
  recordOpenPlanFinalIntent?: ((intent: AgentOpenPlanFinalIntent) => boolean | void) | undefined
  recordPlanRetained?: ((plan: CollaborationRetainedPlan) => void) | undefined
  recordReview?: ((result: CollaborationReviewObservation) => void) | undefined
  recordInputResult?: ((result: CollaborationInputObservation) => void) | undefined
  validateDelegation?:
    | ((
        input: Omit<AgentDelegationEnqueueInput, 'nativeCallId'>,
      ) => AgentDelegationValidationResult)
    | undefined
  enqueueDelegation?:
    | ((
        input: AgentDelegationEnqueueInput,
      ) => Promise<AgentDelegationEnqueueResult> | AgentDelegationEnqueueResult)
    | undefined
  hasEnqueuedDelegation?: ((nativeCallId: string) => boolean) | undefined
  enqueueWakeDelegation?:
    | ((
        input: AgentDelegationEnqueueInput,
      ) => Promise<AgentDelegationEnqueueResult> | AgentDelegationEnqueueResult)
    | undefined
  sourceReader?: AgentCollaborationSourceReader | undefined
  getPlanCheckpoint?:
    | ((nativeSessionId: string) => ClaudePlanCheckpointSource | undefined)
    | undefined
}

export interface RunInteractionPort {
  requestPermission?: NativePermissionRequester
  requestUserInput?: NativeUserInputRequester
}

export type PreparedCodeTrail =
  | { ok: true; trail: import('@pact/contracts').CodeTrail }
  | { ok: false; error: string }
export interface RunCodeTrailPort {
  abortTurn(): void
  prepare(raw: unknown, signal?: AbortSignal): Promise<PreparedCodeTrail>
  commit(trail: import('@pact/contracts').CodeTrail): boolean
  stage(
    callId: string,
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: true; token: string } | { ok: false; error: string }>
  settle(callId: string, success: boolean, token?: string): boolean
}

export interface RunTaskControlPort {
  listTaskResults(
    input: unknown,
    signal?: AbortSignal,
  ): import('@pact/contracts').ListTaskResultsResult
  readTaskResult(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<import('@pact/contracts').ReadTaskResultOutput>
  listActiveTasks(
    input: unknown,
    signal?: AbortSignal,
  ): import('@pact/contracts').ListActiveTasksResult
  cancelTask(
    input: unknown,
    options: { nativeCallId: string; signal?: AbortSignal | undefined },
  ): import('@pact/contracts').CancelTaskResult
}

export type ProposeSkillChange = (
  input: unknown,
  options: { readonly nativeCallId: string; readonly signal?: AbortSignal | undefined },
) => Promise<import('@pact/contracts').SkillChangeProposalToolResult | SessionControlToolError>
export interface RunPactSkillPort {
  readonly canProposeSkillChange?: boolean
  readonly savePactSkill?: ProposeSkillChange
  readonly deletePactSkill?: ProposeSkillChange

  readonly listPactSkills: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<import('@pact/contracts').ListPactSkillsToolResult | SessionControlToolError>
  readonly readPactSkill: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<import('@pact/contracts').ReadPactSkillToolResult | SessionControlToolError>
  readonly checkPactSkill: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<import('@pact/contracts').CheckPactSkillToolResult | SessionControlToolError>
}
export interface RunSessionControlPort extends Partial<RunPactSkillPort> {
  /** Independent direct readers have no session history or management grant. */
  readonly skillsOnly?: true
  readonly canEnterWorktree?: boolean | undefined
  readonly enterWorktree?:
    | ((
        input: unknown,
        options: { readonly nativeCallId: string; readonly signal?: AbortSignal | undefined },
      ) => Promise<EnterWorktreeToolResult | SessionControlToolError>)
    | undefined
  readonly canExitWorktree?: boolean | undefined
  readonly exitWorktree?:
    | ((
        input: unknown,
        options: { readonly nativeCallId: string; readonly signal?: AbortSignal | undefined },
      ) => Promise<ExitWorktreeToolResult | SessionControlToolError>)
    | undefined
  readonly canCreateOrMessage?: boolean | undefined
  readonly canOrganize?: boolean | undefined
  readonly canProposeLeadHandoff?: boolean | undefined
  readonly canReadParentSession?: boolean | undefined
  readonly canSendParentMessage?: boolean | undefined
  readonly sendParentMessage?: (
    input: unknown,
    options: { readonly nativeCallId: string; readonly signal?: AbortSignal | undefined },
  ) => Promise<SendParentMessageToolResult | SessionControlToolError>
  readonly listSessions: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<ListSessionsToolResult | SessionControlToolError>
  readonly readSession: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<ReadSessionToolResult | SessionControlToolError>
  readonly readParentSession?: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<ReadParentSessionToolResult | SessionControlToolError>
  readonly readPactLogs: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<ReadPactLogsToolResult | SessionControlToolError>
  readonly listTerminals: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<ListTerminalsToolResult | SessionControlToolError>
  readonly readTerminal: (
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<ReadTerminalToolResult | SessionControlToolError>
  readonly createSession?: (
    input: unknown,
    options: {
      readonly nativeCallId: string
      readonly signal?: AbortSignal | undefined
    },
  ) => Promise<CreateSessionToolResult | SessionControlToolError>
  readonly sendSessionMessage?: (
    input: unknown,
    options: {
      readonly nativeCallId: string
      readonly signal?: AbortSignal | undefined
    },
  ) => Promise<SendSessionMessageToolResult | SessionControlToolError>
  readonly organizeSession?: (
    input: unknown,
    options: {
      readonly nativeCallId: string
      readonly signal?: AbortSignal | undefined
    },
  ) => Promise<OrganizeSessionToolResult | SessionControlToolError>
  readonly proposeLeadSessionAction?: (
    input: unknown,
    options: {
      readonly nativeCallId: string
      readonly signal?: AbortSignal | undefined
    },
  ) => Promise<ProposeLeadSessionActionToolResult | SessionControlToolError>
}

/**
 * Grouped host ports replacing the former flat 30+ callback bag on `AgentRunInput`.
 * Zero legacy flat callback properties remain on `AgentRunInput`.
 */
export interface RunExecutionHost {
  readonly lifecycle?: RunLifecycleSink | undefined
  readonly effects?: RunEffectsSink | undefined
  readonly workflow?: RunWorkflowSink | undefined
  readonly interactions?: RunInteractionPort | undefined
  readonly recovery?: RunRecoveryPort | undefined
  readonly codeTrail?: RunCodeTrailPort | undefined
  readonly taskControl?: RunTaskControlPort | undefined
  readonly sessionControl?: RunSessionControlPort | undefined
}

export type { ExpectedBackgroundHandoff } from '@pact/contracts'

export interface AgentRunInput {
  /** A host-imposed write fence must never use legacy non-blocking hook compatibility. */
  requireBlockingReadOnlyHook?: boolean
  readonly runPurpose?: import('@pact/contracts').RunPurpose | undefined
  readonly backgroundOperation?: boolean | undefined
  /** Grouped host ports (lifecycle, effects, workflow, interactions, recovery). */
  host?: RunExecutionHost | undefined
  runId: string
  sessionId: string
  /** True when executing inside a Side Chat (`sessions.parent_session_id IS NOT NULL`). */
  isSideChat?: boolean | undefined
  /**
   * Required when this Turn was admitted while live background work was active on the same
   * persistent executor: native execution must acquire this exact live session (handoff or
   * confirmed-idle transition) and must never spawn a second concurrent Query for the session.
   */
  consumedSuccessor?: boolean
  expectedBackgroundHandoff?: ExpectedBackgroundHandoff | undefined
  /** Frozen Pact role identity for this Run (defaults to `'lead'` when omitted). */
  roleId?: string | undefined
  roleSlug?: string | undefined
  roleCapability?: RoleCapability | undefined
  rolePersistence?: RolePersistence | undefined
  persistNativeThread?: boolean | undefined
  /** Frozen effective write authority for this exact Turn (`'read_only'` locks out repository file edits). */
  turnWriteAccess?: TurnWriteAccess | undefined
  /**
   * True strictly for frozen collaboration stages (`/plan` draft, formal reviews, `reply`/`askOnly`),
   * specialists delegated from a frozen workflow stage, and silent Lead clarification
   * micro-turns. When false while `turnWriteAccess === 'read_only'`, adapters apply `roleReadOnly`
   * (inheriting session permission mode & external MCPs while denying repository file-edit tools).
   */
  strictFrozenReadOnly?: boolean | undefined
  /** Nesting depth (`0` for Lead root turns, `1` for delegated specialists). */
  subagentDepth?: number | undefined
  delegationId?: string | undefined
  /** Bounded Markdown role instructions injected only when this role executes (<= 16 KiB UTF-8). */
  roleInstructions?: string | undefined
  /** Pure trimmed user Lead instructions for sticky developer-layer channels (Codex persistent Lead only, excluding ephemeral read-only turn suffixes). */
  leadInstructions?: string | undefined
  permissionMode?: SessionPermissionMode | undefined
  nativeSessionId?: string
  nativeGeneration?: string
  bindingGeneration?: number
  /** Conversation supplies this frozen route policy; defaults to allowed when omitted. */
  peerAssistanceAllowed?: boolean
  cwd: string
  promptEnvelope: AgentPromptEnvelope
  model: string | null
  effort: string | null
  speed?: AgentSpeed
}

export interface AgentOpenPlanFinalIntent {
  executionId?: string | undefined
  callKey: string
  progressToken?: string | undefined
  nativePlanId?: string | undefined
  candidateMarkdown: string
}

/** An immutable Pact image resolved inside Utility, never a Renderer-supplied path. */
export interface AgentPromptImage extends ConversationImage {
  path: string
}

export interface ReadOnlyModeFlags {
  readonly strictFrozenReadOnly: boolean
  readonly roleReadOnly: boolean
  readonly effectiveReadOnly: boolean
}

/**
 * Single authoritative two-tier read-only mode classifier shared across Claude, AGY, and Codex.
 * Preserves fail-closed strict frozen isolation whenever a caller supplies legacy `readOnly: true`
 * without opting into `roleReadOnly: true`, or when `readOnlyStage` is active.
 */
export function resolveReadOnlyModeFlags(input: {
  readonly strictFrozenReadOnly?: boolean | undefined
  readonly roleReadOnly?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly readOnlyStage?: boolean | undefined
  readonly isSideChat?: boolean | undefined
  readonly turnWriteAccess?: TurnWriteAccess | undefined
  readonly roleCapability?: RoleCapability | undefined
}): ReadOnlyModeFlags {
  const isReadOnlyTurn =
    input.roleReadOnly === true ||
    input.readOnly === true ||
    input.turnWriteAccess === 'read_only' ||
    input.roleCapability === 'read_only'
  const strictFrozenReadOnly =
    input.strictFrozenReadOnly === true ||
    input.readOnlyStage === true ||
    (input.strictFrozenReadOnly === undefined &&
      input.readOnly === true &&
      input.roleReadOnly !== true)
  const roleReadOnly = !strictFrozenReadOnly && isReadOnlyTurn
  return {
    strictFrozenReadOnly,
    roleReadOnly,
    effectiveReadOnly: strictFrozenReadOnly || roleReadOnly,
  }
}

export function createUnavailableAgentAdapter(id: AgentId, reason: string): AgentAdapter {
  return {
    id,
    probe: async () => ({ id, available: false, reason }),
    probeNativeStatus: async ({ cwd: _cwd, model: _model, effort: _effort, ...identity }) => ({
      kind: 'no_evidence',
      identity,
      reason: 'Native runtime unavailable.',
    }),
    run: async function* () {
      yield* [] as NormalizedAgentEvent[]
      throw new Error(reason)
    },
    dispose: async () => undefined,
  }
}
