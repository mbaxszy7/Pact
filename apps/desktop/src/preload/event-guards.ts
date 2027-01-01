import type {
  CodeIntelligenceChanged,
  CodeServerStatus,
  NativeQuitState,
  ComposerEditCommand,
  ConversationPatch,
  UpdateState,
  KeybindingsSettings,
  OpenSettingsRequest,
  LocaleSnapshot,
  RemoteControlStatus,
  SessionCatalogPushEvent,
  RemoteHostCatalogEvent,
  NativePresenceVersion,
  NativeNavigationIntent,
  LocalTelemetryCapturePrompt,
  LocalTelemetryAnalysisEvent,
  TerminalStateEvent,
  AppearanceSnapshot,
  DiagnosticStatus,
  MonacoIpcObservation,
  RuntimePreparationInvalidatedEvent,
  SessionReminderState,
} from '@pact/contracts'

import { IPC_TRAFFIC_UNIT } from '@pact/contracts/channels'
import {
  isValidKeybindingChord,
  KEYBINDING_ACTION_IDS,
  type KeybindingActionId,
} from '@pact/contracts/keybindings-chord'
import { isIpcTrafficMeasurement } from '@pact/shared/logical-ipc-traffic'

import {
  booleanValue,
  count,
  fields,
  integer,
  nullable,
  oneOf,
  optional,
  record,
  uuid,
  type Check,
} from './guards'
import { terminalSummary } from './terminal-port-guards'

const unit: Check = (value) => value === IPC_TRAFFIC_UNIT
const monacoMessage = fields<Extract<MonacoIpcObservation, { type: 'message' }>>({
  type: oneOf('message'),
  unit,
  category: oneOf('renderer-monaco.request', 'monaco-renderer.reply'),
  measurement: isIpcTrafficMeasurement,
})
const monacoLifecycle = fields<Exclude<MonacoIpcObservation, { type: 'message' }>>({
  type: oneOf('created', 'termination-requested', 'transport-error'),
  unit,
})
export function monacoObservation(value: unknown): value is MonacoIpcObservation {
  return record(value) && (value.type === 'message' ? monacoMessage(value) : monacoLifecycle(value))
}

export const diagnosticStatus = fields<DiagnosticStatus>({
  state: oneOf('starting', 'ready', 'unavailable', 'closed'),
  dropped: count,
  debugUntil: count,
})
const keybindingActionIds = new Set<string>(KEYBINDING_ACTION_IDS)
function isKeybindingActionId(id: string): id is KeybindingActionId {
  return keybindingActionIds.has(id)
}

export function keybindingsSettings(v: unknown): v is KeybindingsSettings {
  return (
    record(v) &&
    count(v.revision) &&
    (v.terminalShortcutPolicy === 'pact-first' || v.terminalShortcutPolicy === 'terminal-first') &&
    record(v.overrides) &&
    Object.entries(v.overrides).every(
      ([id, value]) =>
        isKeybindingActionId(id) &&
        (value === null || (typeof value === 'string' && isValidKeybindingChord(value, id))),
    )
  )
}

export function openSettingsRequest(v: unknown): v is OpenSettingsRequest {
  return record(v) && (v.page === undefined || v.page === 'appearance' || v.page === 'shortcuts')
}

export const appearanceSnapshot = fields<AppearanceSnapshot>(
  {
    requested: fields<AppearanceSnapshot['requested']>(
      {
        theme: oneOf('system', 'light', 'dark'),
        windowMaterial: oneOf('system', 'solid', 'translucent'),
        materialOpacity: integer(70, 100),
        textSize: oneOf('small', 'default', 'large', 'xl'),
        conversationWidth: oneOf('standard', 'wide'),
        revision: count,
      },
      false,
    ),
    effective: fields<AppearanceSnapshot['effective']>(
      {
        theme: oneOf('light', 'dark'),
        windowMaterial: oneOf('solid', 'translucent'),
        revision: count,
        fallbackReason: optional(
          oneOf(
            'native_material_not_supported',
            'reduced_transparency',
            'high_contrast',
            'forced_colors',
            'native_material_initialization_failed',
          ),
        ),
        restartRequired: optional(booleanValue),
      },
      false,
    ),
    projectionVersion: count,
  },
  false,
)

// Appearance permits extra clone fields for observation. Only expose its public projection.
export function projectAppearance({
  requested,
  effective,
  projectionVersion,
}: AppearanceSnapshot): AppearanceSnapshot {
  const { theme, windowMaterial, materialOpacity, textSize, conversationWidth, revision } =
    requested
  const { fallbackReason, restartRequired } = effective
  return {
    requested: { theme, windowMaterial, materialOpacity, textSize, conversationWidth, revision },
    effective: {
      theme: effective.theme,
      windowMaterial: effective.windowMaterial,
      revision: effective.revision,
      ...(fallbackReason !== undefined && { fallbackReason }),
      ...(restartRequired !== undefined && { restartRequired }),
    },
    projectionVersion,
  }
}

// Deep business DTOs have already crossed the validated Main transport. Check the
// discriminants and fields needed by the bridge without cloning transcript content.
export const composerEditCommand = (v: unknown): v is ComposerEditCommand =>
  record(v) &&
  uuid(v.ownerId) &&
  uuid(v.requestId) &&
  (v.action === 'undo' || v.action === 'redo') &&
  count(v.expiresAt) &&
  v.expiresAt !== 0
export const conversationPatch = (v: unknown): v is ConversationPatch =>
  record(v) &&
  v.version === 'conversation-patch-v1' &&
  uuid(v.sessionId) &&
  record(v.session) &&
  record(v.observation) &&
  Array.isArray(v.messages) &&
  Array.isArray(v.runs) &&
  Array.isArray(v.activities) &&
  Array.isArray(v.activityStates)
export const updateState = (v: unknown): v is UpdateState =>
  record(v) &&
  count(v.stateVersion) &&
  typeof v.currentVersion === 'string' &&
  booleanValue(v.enabled) &&
  booleanValue(v.checking) &&
  booleanValue(v.updateAvailable)
export const localeSnapshot = (v: unknown): v is LocaleSnapshot =>
  record(v) &&
  record(v.requested) &&
  record(v.effective) &&
  typeof v.requested.preference === 'string' &&
  count(v.requested.revision) &&
  count(v.effective.revision) &&
  (v.effective.locale === 'en' || v.effective.locale === 'zh-Hans')
export const remoteControlStatus = (v: unknown): v is RemoteControlStatus =>
  record(v) &&
  booleanValue(v.relayConfigured) &&
  booleanValue(v.relayConnected) &&
  booleanValue(v.hostEnabled) &&
  Array.isArray(v.addedHosts) &&
  Array.isArray(v.authorizedClients)
export const sessionCatalogPushEvent = (v: unknown): v is SessionCatalogPushEvent =>
  record(v) &&
  ((v.kind === 'session-change' && record(v.change)) ||
    (v.kind === 'group-mutation' && uuid(v.projectId) && record(v.mutation)) ||
    (v.kind === 'session-deleted' && uuid(v.projectId) && uuid(v.sessionId) && count(v.revision)))
export const remoteHostCatalogEvent = (v: unknown): v is RemoteHostCatalogEvent =>
  record(v) &&
  typeof v.hostId === 'string' &&
  ((v.kind === 'session-patch' && record(v.session)) ||
    (v.kind === 'catalog-push' && sessionCatalogPushEvent(v.event)))
export const nativePresenceVersion = (v: unknown): v is NativePresenceVersion =>
  record(v) && uuid(v.incarnation) && count(v.revision)
export const nativeNavigationIntent = (v: unknown): v is NativeNavigationIntent =>
  record(v) &&
  uuid(v.navigationId) &&
  (v.kind === 'workspace' || v.kind === 'attention' || (v.kind === 'session' && uuid(v.sessionId)))
const quitPhase = oneOf('confirming', 'cancelling', 'closing', 'unconfirmed')
export const nativeQuitState = (v: unknown): v is NativeQuitState | null =>
  v === null ||
  (record(v) &&
    uuid(v.operationId) &&
    quitPhase(v.phase) &&
    booleanValue(v.unknown) &&
    count(v.activeCount) &&
    Array.isArray(v.sessions))
export const sessionReminderState = fields<SessionReminderState>({
  revision: count,
  pending: integer(0, 32),
  current: nullable((v) => record(v) && typeof v.id === 'string' && uuid(v.sessionId)),
})
const codeText: Check = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 256
const codeStatus = fields<CodeServerStatus>({
  serverId: codeText,
  displayName: codeText,
  phase: oneOf(
    'idle',
    'probing',
    'starting',
    'initializing',
    'ready',
    'degraded',
    'stopping',
    'failed',
  ),
  availability: oneOf(
    'builtin',
    'available',
    'missing',
    'disabled',
    'untrusted_workspace',
    'dependencies_missing',
    'incompatible_version',
    'invalid_executable',
    'approval_invalidated',
    'blocked_by_policy',
  ),
  engineKind: optional(oneOf('tsgo', 'ts-legacy')),
  compatibilityIssue: optional(
    oneOf('node_missing', 'node_incompatible', 'jdk_missing', 'jdk_incompatible'),
  ),
  trustedWorkspace: optional(booleanValue),
  serverGeneration: optional(codeText),
  executablePath: (v) => v === undefined,
  nodeExecutablePath: (v) => v === undefined,
})
export const codeIntelligenceChanged = fields<CodeIntelligenceChanged>({
  type: oneOf('code-intelligence.changed'),
  sessionId: optional(codeText),
  projectId: optional(codeText),
  workspaceGeneration: optional(codeText),
  settingsRevision: optional(count),
  statuses: optional(
    (value) => Array.isArray(value) && value.length <= 24 && value.every(codeStatus),
  ),
})
export const runtimePreparationInvalidatedEvent = fields<RuntimePreparationInvalidatedEvent>({
  agentId: optional(oneOf('claude', 'codex', 'agy')),
})
export const localTelemetryCapturePrompt = (v: unknown): v is LocalTelemetryCapturePrompt =>
  record(v) &&
  uuid(v.captureId) &&
  typeof v.capturedAt === 'string' &&
  count(v.windowWidth) &&
  count(v.windowHeight) &&
  booleanValue(v.analysisEnabled)
const analysisStatus = oneOf('queued', 'started', 'completed', 'failed', 'timeout')
export const localTelemetryAnalysisEvent = (v: unknown): v is LocalTelemetryAnalysisEvent =>
  record(v) &&
  typeof v.snapshotId === 'string' &&
  typeof v.snapshotDir === 'string' &&
  analysisStatus(v.status)
export const terminalStateEvent = (v: unknown): v is TerminalStateEvent =>
  record(v) &&
  (v.kind === 'upsert'
    ? terminalSummary(v.terminal)
    : uuid(v.terminalId) &&
      uuid(v.projectId) &&
      ((v.kind === 'removed' && (v.reason === 'closed' || v.reason === 'exited_cleaned')) ||
        (v.kind === 'resync' &&
          (v.subscriptionId === undefined || uuid(v.subscriptionId)) &&
          (v.reason === 'stalled' ||
            v.reason === 'worker_fault' ||
            v.reason === 'navigation_aborted'))))
