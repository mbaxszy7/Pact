import type {
  AppearanceSettings,
  AppearanceSettingsReset,
  AppearanceSettingsUpdate,
  AppearanceSnapshot,
  ClientEnvironment,
  ConversationImage,
  DesktopBridge,
  KeybindingActionId,
  KeybindingsOverrides,
  KeybindingsSettings,
  KeybindingsSettingsUpdate,
  LocalePreference,
  LocaleSnapshot,
  LocaleUpdateInput,
  NativeInteractionDetails,
  RpcResult,
  UpdateState,
} from '@pact/contracts'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  isValidKeybindingChord,
  KEYBINDING_ACTION_IDS,
  MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES,
  utf8ByteLength,
} from '@pact/contracts/keybindings-chord'
import { createI18n, resolveLocale } from '@pact/i18n/renderer'

import type { WebMediaResourcePool } from './media-pool.js'
import type { WorkerTransportClient } from './worker-client.js'
import type { BrowserImageUploadItem } from './worker-protocol.js'

const APPEARANCE_STORAGE_KEY = 'pact-web:appearance'
const KEYBINDINGS_STORAGE_KEY = 'pact-web:keybindings'
const LOCALE_STORAGE_KEY = 'pact-web:locale'
const MAX_KEYBINDINGS_WEB_STORAGE_BYTES = MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES + 128
const WEB_KEYBINDING_ACTION_SET = new Set<string>(KEYBINDING_ACTION_IDS)

function isWebKeybindingActionId(value: string): value is KeybindingActionId {
  return WEB_KEYBINDING_ACTION_SET.has(value)
}
const MAX_UPLOAD_IMAGES_PER_PICK = 16
// Matches IMAGE_ORIGINAL_WORK_BYTES in @pact/contracts/images without pulling Zod into the Web Sign-In bundle.
const MAX_UPLOAD_BATCH_BYTES = 64 * 1024 * 1024
const SUPPORTED_UPLOAD_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export type WebSessionBridgeApi = NonNullable<DesktopBridge['webSession']>

const noopUnsub = () => () => undefined

function unavailable(message: string): Promise<RpcResult<never>> {
  return Promise.resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message } })
}

function unsupportedOnWeb(
  message = 'This action is only available in Pact Desktop.',
): Promise<RpcResult<never>> {
  return Promise.resolve({ ok: false, error: { code: 'PERMISSION_DENIED', message } })
}

function getSystemLocaleCandidates(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  return Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : []
}

function detectSystemTheme(): 'light' | 'dark' {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark'
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

function isAppleClientPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Mac|iPhone|iPad|iPod/iu.test(navigator.userAgent)
}

export function isBlockedLocalhostUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '[::1]' ||
    host === '::' ||
    host === '[::]' ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    /^\[?::ffff:(?:127\.|7f[0-9a-f]{2}:)/iu.test(host)
  )
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return true
  } catch {
    return false
  }
}

export function loadStoredLocalePreference(): LocalePreference {
  try {
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY)
    if (raw === 'en' || raw === 'zh-Hans' || raw === 'system') return raw
  } catch {
    // Ignore storage read errors.
  }
  return 'system'
}

export function saveStoredLocalePreference(preference: LocalePreference): boolean {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, preference)
    return true
  } catch {
    return false
  }
}

export function buildLocaleSnapshot(
  preference: LocalePreference,
  revision: number,
): LocaleSnapshot {
  const resolved = resolveLocale(preference, getSystemLocaleCandidates())
  return {
    requested: { preference, revision },
    effective: {
      locale: resolved.locale,
      systemLocale: resolved.systemLocale,
      direction: resolved.direction,
      revision,
    },
  }
}

const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: 'system',
  windowMaterial: 'solid',
  materialOpacity: 100,
  textSize: 'default',
  conversationWidth: 'standard',
  revision: 0,
}

function parseStoredAppearance(raw: unknown): AppearanceSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const theme = Reflect.get(raw, 'theme')
  const textSize = Reflect.get(raw, 'textSize')
  const conversationWidth = Reflect.get(raw, 'conversationWidth')
  const revision = Reflect.get(raw, 'revision')
  if (theme !== 'system' && theme !== 'light' && theme !== 'dark') return null
  if (textSize !== 'small' && textSize !== 'default' && textSize !== 'large' && textSize !== 'xl') {
    return null
  }
  if (conversationWidth !== 'standard' && conversationWidth !== 'wide') {
    return null
  }
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return null
  return {
    theme,
    windowMaterial: 'solid',
    materialOpacity: 100,
    textSize,
    conversationWidth,
    revision,
  }
}

export function loadStoredAppearance(): AppearanceSettings {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY)
    if (!raw) return DEFAULT_APPEARANCE
    return parseStoredAppearance(JSON.parse(raw)) ?? DEFAULT_APPEARANCE
  } catch {
    return DEFAULT_APPEARANCE
  }
}

const DEFAULT_WEB_KEYBINDINGS: KeybindingsSettings = DEFAULT_KEYBINDINGS_SETTINGS

type StoredWebKeybindings =
  | { readonly kind: 'current'; readonly settings: KeybindingsSettings }
  | { readonly kind: 'unsupported_version'; readonly formatVersion: number }

function readStoredWebKeybindings(rawText?: string | null): StoredWebKeybindings {
  try {
    const text = rawText !== undefined ? rawText : localStorage.getItem(KEYBINDINGS_STORAGE_KEY)
    if (!text) {
      return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
    }
    if (utf8ByteLength(text) > MAX_KEYBINDINGS_WEB_STORAGE_BYTES) {
      return { kind: 'unsupported_version', formatVersion: 0 }
    }
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
    }
    const formatVersion = Reflect.get(parsed, 'formatVersion')
    if (typeof formatVersion === 'number' && Number.isInteger(formatVersion) && formatVersion > 1) {
      return { kind: 'unsupported_version', formatVersion }
    }
    if (formatVersion !== 1) {
      return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
    }
    const revision = Reflect.get(parsed, 'revision')
    const policy = Reflect.get(parsed, 'terminalShortcutPolicy')
    const rawOverrides = Reflect.get(parsed, 'overrides')
    if (
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      revision >= Number.MAX_SAFE_INTEGER ||
      (policy !== 'pact-first' && policy !== 'terminal-first') ||
      !rawOverrides ||
      typeof rawOverrides !== 'object' ||
      Array.isArray(rawOverrides)
    ) {
      return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
    }
    const overrides: KeybindingsOverrides = {}
    for (const [key, val] of Object.entries(rawOverrides)) {
      if (!isWebKeybindingActionId(key)) {
        return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
      }
      if (val !== null && (typeof val !== 'string' || !isValidKeybindingChord(val, key))) {
        return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
      }
      overrides[key] = val
    }
    return {
      kind: 'current',
      settings: {
        revision,
        terminalShortcutPolicy: policy,
        overrides,
      },
    }
  } catch {
    return { kind: 'current', settings: { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} } }
  }
}

export function loadStoredKeybindings(): KeybindingsSettings {
  const stored = readStoredWebKeybindings()
  return stored.kind === 'current' ? stored.settings : { ...DEFAULT_WEB_KEYBINDINGS, overrides: {} }
}

export function resolveEffectiveThemeFromStorage(): 'light' | 'dark' {
  const settings = loadStoredAppearance()
  return settings.theme === 'system' ? detectSystemTheme() : settings.theme
}

function buildAppearanceSnapshot(requested: AppearanceSettings): AppearanceSnapshot {
  const effectiveTheme = requested.theme === 'system' ? detectSystemTheme() : requested.theme
  return {
    requested: {
      ...requested,
      windowMaterial: 'solid',
      materialOpacity: 100,
    },
    effective: {
      theme: effectiveTheme,
      windowMaterial: 'solid',
      restartRequired: false,
      revision: requested.revision,
    },
    projectionVersion: 1,
  }
}

function pickBrowserImageFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/png,image/jpeg,image/webp'
    input.multiple = true
    input.style.display = 'none'
    let settled = false
    let focusFallbackTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (files: File[]) => {
      if (settled) return
      settled = true
      if (focusFallbackTimer !== undefined) {
        clearTimeout(focusFallbackTimer)
        focusFallbackTimer = undefined
      }
      window.removeEventListener('focus', onWindowFocus)
      input.removeEventListener('change', onChange)
      input.removeEventListener('cancel', onCancel)
      input.remove()
      resolve(files)
    }
    const onChange = () => {
      finish(Array.from(input.files ?? []))
    }
    const onCancel = () => {
      finish([])
    }
    // Fallback for browsers (e.g. older WebKit/Safari) where dismissing the native file dialog
    // restores window focus without dispatching a `cancel` event on the detached input.
    const onWindowFocus = () => {
      if (focusFallbackTimer !== undefined) clearTimeout(focusFallbackTimer)
      focusFallbackTimer = setTimeout(() => {
        focusFallbackTimer = undefined
        finish(Array.from(input.files ?? []))
      }, 300)
    }
    input.addEventListener('change', onChange)
    input.addEventListener('cancel', onCancel)
    window.addEventListener('focus', onWindowFocus)
    document.body.append(input)
    input.click()
  })
}

function openIsolatedExternalWindow(url: string): Window | null {
  const popup = window.open('about:blank', '_blank')
  if (!popup) return null
  try {
    popup.opener = null
    if (popup.document) {
      const meta = popup.document.createElement('meta')
      meta.name = 'referrer'
      meta.content = 'no-referrer'
      popup.document.head?.append(meta)
    }
    popup.location.replace(url)
    return popup
  } catch {
    try {
      popup.close()
    } catch {
      // Ignore close error on cross-origin window.
    }
    return null
  }
}

export function createWebBridge(options: {
  readonly worker: WorkerTransportClient
  readonly mediaPool: WebMediaResourcePool
  readonly webSession: WebSessionBridgeApi
  readonly isStandalonePwa: () => boolean
  readonly onLocaleUpdated?: (snapshot: LocaleSnapshot) => void
  readonly openExternalWindow?: (url: string) => Window | boolean | null | undefined
  readonly pickFiles?: () => Promise<File[]>
}): DesktopBridge {
  const { worker, mediaPool, webSession } = options
  const openExternal = options.openExternalWindow ?? openIsolatedExternalWindow

  let appearanceState = loadStoredAppearance()
  let keybindingsState = loadStoredKeybindings()
  let localePreference = loadStoredLocalePreference()
  let localeRevision = 0
  const appearanceListeners = new Set<(snapshot: AppearanceSnapshot) => void>()
  const keybindingsListeners = new Set<(settings: KeybindingsSettings) => void>()
  const localeListeners = new Set<(snapshot: LocaleSnapshot) => void>()
  let keybindingsStorageWatchAttached = false

  const handleKeybindingsStorageEvent = (event: StorageEvent): void => {
    if (event.key !== KEYBINDINGS_STORAGE_KEY && event.key !== null) return
    const next = loadStoredKeybindings()
    keybindingsState = next
    for (const listener of keybindingsListeners) listener(next)
  }

  const syncKeybindingsStorageListener = (): void => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    if (keybindingsListeners.size > 0 && !keybindingsStorageWatchAttached) {
      window.addEventListener('storage', handleKeybindingsStorageEvent)
      keybindingsStorageWatchAttached = true
    } else if (keybindingsListeners.size === 0 && keybindingsStorageWatchAttached) {
      window.removeEventListener('storage', handleKeybindingsStorageEvent)
      keybindingsStorageWatchAttached = false
    }
  }

  const getCurrentLocaleSnapshot = (): LocaleSnapshot =>
    buildLocaleSnapshot(localePreference, localeRevision)

  const commitAppearance = (next: AppearanceSettings): RpcResult<AppearanceSnapshot> => {
    try {
      localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next))
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not save appearance settings to storage.' },
      }
    }
    appearanceState = next
    const snapshot = buildAppearanceSnapshot(next)
    for (const listener of appearanceListeners) listener(snapshot)
    return { ok: true, value: snapshot }
  }

  const idleUpdateState: UpdateState = {
    autoCheck: false,
    revision: 0,
    latest: null,
    checkedAt: null,
    retryAt: null,
    noticePending: false,
    enabled: false,
    preferencesReady: true,
    currentVersion: '0.4.0',
    checking: false,
    error: null,
    updateAvailable: false,
    stateVersion: 0,
    settingsRequest: 0,
  }

  return {
    getClientEnvironment(): ClientEnvironment {
      return {
        kind: 'web',
        hasLocalWorkspace: false,
        isStandalonePwa: options.isStandalonePwa(),
      }
    },
    releaseProjectImageLease(leaseId: string): void {
      mediaPool.release(leaseId)
    },
    onProjectImageLeaseRevoked(listener: (leaseId: string) => void): () => void {
      return mediaPool.onLeaseRevoked(listener)
    },
    webSession,

    // Desktop-only updater / native lifecycle / local telemetry stubs
    getUpdateState: async () => ({ ok: true, value: idleUpdateState }),
    checkForUpdates: async () => ({ ok: true, value: idleUpdateState }),
    setUpdatePreferences: async () => ({ ok: true, value: idleUpdateState }),
    claimUpdateNotice: async () => ({ ok: true, value: { claimed: false } }),
    onUpdateStateChanged: noopUnsub,
    resolveNativeSession: (input) => worker.call('resolveNativeSession', input),
    recordNativeSessionOpened: async () => ({ ok: true, value: { recorded: true } }),
    readNativeAttention: async () => ({
      ok: true,
      value: {
        version: { incarnation: '00000000-0000-4000-8000-000000000000', revision: 0 },
        sessions: [],
        total: 0,
      },
    }),
    onNativePresenceChanged: noopUnsub,
    onSessionReminderChanged: noopUnsub,
    viewSessionReminder: async () => ({ ok: true, value: { accepted: true } }),
    dismissSessionReminder: async () => ({ ok: true, value: { accepted: true } }),
    getNativeNavigation: async () => ({ ok: true, value: null }),
    acknowledgeNativeNavigation: async () => ({ ok: true, value: { acknowledged: true } }),
    onNativeNavigationChanged: noopUnsub,
    getNativeQuitState: async () => ({ ok: true, value: null }),
    onNativeQuitStateChanged: noopUnsub,
    respondNativeQuit: async () => ({ ok: true, value: { accepted: true } }),

    // App & runtime info
    getAppInfo: async () => ({
      ok: true,
      value: {
        name: 'Pact Web',
        version: '0.4.0',
        platform: isAppleClientPlatform() ? 'darwin' : 'win32',
        arch: 'web',
        packaged: true,
      },
    }),
    getRuntimeHealth: async () => ({
      ok: true,
      value: {
        status: 'ready',
        database: 'ready',
        pid: 1,
        checkedAt: new Date().toISOString(),
      },
    }),
    getRuntimePreparation: (input) => worker.call('getRuntimePreparation', input),
    onRuntimePreparationInvalidated: (listener) => worker.onRuntimePreparationInvalidated(listener),
    chooseRuntimeExecutable: () => unsupportedOnWeb(),
    setRuntimeAgentEnabled: () => unsupportedOnWeb(),
    resetRuntimeExecutablePath: () => unsupportedOnWeb(),
    getDefaultSessionSettingsEditorState: (requestedAgents) =>
      worker.call('getDefaultSessionSettingsEditorState', requestedAgents),
    saveDefaultSessionSettings: () => unsupportedOnWeb(),
    getProviderUsage: (input) => worker.call('getProviderUsage', input),
    refreshProviderUsage: (input) => worker.call('refreshProviderUsage', input),
    cancelProviderUsage: (input) => worker.call('cancelProviderUsage', input),

    // Projects & Sessions (routed through ActiveHostRouter)
    getProjectCatalog: () => worker.call('getProjectCatalog'),
    readProjectContext: (input) => worker.call('readProjectContext', input),
    openProjectDirectory: () => unsupportedOnWeb(),
    chooseAndAddProject: () => unsupportedOnWeb(),
    archiveProject: (projectId, operationId, targetHostKey) =>
      worker.call('archiveProject', {
        projectId,
        ...(operationId ? { operationId } : {}),
        ...(targetHostKey ? { targetHostKey } : {}),
      }),
    restoreProject: (projectId, targetHostKey) =>
      worker.call('restoreProject', {
        projectId,
        ...(targetHostKey ? { targetHostKey } : {}),
      }),
    renameProject: (input) => worker.call('renameProject', input),
    getSessionCatalog: (projectId, cursor) =>
      worker.call('getSessionCatalog', { projectId, ...(cursor ? { cursor } : {}) }),
    getSessionPage: (input) => worker.call('getSessionPage', input),
    getSessionGroups: (input) => worker.call('getSessionGroups', input),
    getSessionGroup: (input) => worker.call('getSessionGroup', input),
    getSessionMembership: (input) => worker.call('getSessionMembership', input),
    locateSessionNavigation: (input) => worker.call('locateSessionNavigation', input),
    recoverSessionOrganization: async () => ({ ok: true, value: { ready: true } }),
    getSessionCreationState: (input) => worker.call('getSessionCreationState', input),
    createSessionGroup: (input) => worker.call('createSessionGroup', input),
    updateSessionGroup: (input) => worker.call('updateSessionGroup', input),
    moveSessionGroup: (input) => worker.call('moveSessionGroup', input),
    dissolveSessionGroup: (input) => worker.call('dissolveSessionGroup', input),
    setSessionGroup: (input) => worker.call('setSessionGroup', input),
    prepareSessionCreation: (projectId, requestedAgents, targetHostKey) =>
      worker.call('prepareSessionCreation', {
        projectId,
        ...(requestedAgents ? { requestedAgents } : {}),
        ...(targetHostKey ? { targetHostKey } : {}),
      }),
    createSession: (input) => worker.call('createSession', input),
    renameSession: (input) => worker.call('renameSession', input),
    markSessionRead: (input) => worker.call('markSessionRead', input),
    archiveSession: (sessionId, operationId, worktreeDisposition, targetHostKey) =>
      worker.call('archiveSession', {
        sessionId,
        ...(operationId ? { operationId } : {}),
        ...(worktreeDisposition ? { worktreeDisposition } : {}),
        ...(targetHostKey ? { targetHostKey } : {}),
      }),
    restoreSession: (sessionId, targetHostKey, searchCheckout) =>
      worker.call('restoreSession', {
        sessionId,
        ...(targetHostKey ? { targetHostKey } : {}),
        ...(searchCheckout ? { searchCheckout } : {}),
      }),
    prepareDeleteSession: (input) => worker.call('prepareDeleteSession', input),
    confirmDeleteSession: (input) => worker.call('confirmDeleteSession', input),
    prepareWorkspaceArchive: (input) => worker.call('prepareWorkspaceArchive', input),
    readWorkspaceArchive: (input) => worker.call('readWorkspaceArchive', input),
    cancelWorkspaceArchive: (input) => worker.call('cancelWorkspaceArchive', input),
    listProjectWorktrees: (input) => worker.call('listProjectWorktrees', input),
    inspectMainForWorktreePromotion: (input) =>
      worker.call('inspectMainForWorktreePromotion', input),
    inspectWorktreeForExit: (input) => worker.call('inspectWorktreeForExit', input),
    bindSessionWorktree: (input) => worker.call('bindSessionWorktree', input),
    recreateSessionWorktree: (input) => worker.call('recreateSessionWorktree', input),
    inspectWorktreeDelivery: (input) => worker.call('inspectWorktreeDelivery', input),
    commitWorktree: (input) => worker.call('commitWorktree', input),
    squashMergeWorktree: (input) => worker.call('squashMergeWorktree', input),
    undoWorktreeMerge: (input) => worker.call('undoWorktreeMerge', input),
    setSessionSidebarHidden: (input) => worker.call('setSessionSidebarHidden', input),
    setSessionPinned: (input) => worker.call('setSessionPinned', input),
    onSessionCatalogChanged: (listener) => worker.onSessionCatalogChanged(listener),
    getProjectSessionDefaultsEditorState: (input) =>
      worker.call('getProjectSessionDefaultsEditorState', input),
    saveProjectSessionDefaults: (input) => worker.call('saveProjectSessionDefaults', input),
    resetProjectSessionDefaults: (input) => worker.call('resetProjectSessionDefaults', input),
    getSessionSettings: (sessionId, requestedAgents) =>
      worker.call('getSessionSettings', {
        sessionId,
        ...(requestedAgents ? { requestedAgents } : {}),
      }),
    saveSessionSettings: (input) => worker.call('saveSessionSettings', input),
    forkSession: (input) => worker.call('forkSession', input),
    saveSessionPermission: (input) => worker.call('saveSessionPermission', input),
    saveSessionSpeed: (input) => worker.call('saveSessionSpeed', input),
    saveSessionLeadModel: (input) => worker.call('saveSessionLeadModel', input),

    // Native input & localhost OAuth guard
    readNativeInput: (input) => worker.call('readNativeInput', input),
    respondNativeInput: (input) => worker.call('respondNativeInput', input),
    async openNativeInputURL(input) {
      const details = await worker.call<NativeInteractionDetails>('readNativeInput', input)
      if (!details.ok) return details
      const targetUrl = details.value.kind === 'url' ? details.value.url : undefined
      const { t } = createI18n(getCurrentLocaleSnapshot().effective.locale)
      if (!targetUrl) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: t('web.external_url.unsafe_scheme') },
        }
      }
      if (isBlockedLocalhostUrl(targetUrl)) {
        return {
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: t('web.external_url.localhost_blocked', { url: targetUrl }),
          },
        }
      }
      if (!isSafeExternalUrl(targetUrl)) {
        return {
          ok: false,
          error: { code: 'PERMISSION_DENIED', message: t('web.external_url.unsafe_scheme') },
        }
      }
      const opened = openExternal(targetUrl)
      if (opened === null || opened === false) {
        return {
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: t('web.external_url.popup_blocked'),
          },
        }
      }
      const confirmed = await worker.call('confirmNativeInputURL', input)
      if (!confirmed.ok) return confirmed
      return { ok: true, value: { opened: true } }
    },
    respondNativePermission: (input) => worker.call('respondNativePermission', input),

    // Skills, Collaboration & Conversation
    cancelSkillCatalog: (sessionId) => worker.call('cancelSkillCatalog', sessionId),
    setComposerEditingState: async () => ({ ok: true, value: { ready: true } }),
    onComposerEditCommand: noopUnsub,
    settleComposerEdit: async () => ({ ok: true, value: { ready: true } }),
    listUniversalSkills: (input) => worker.call('listUniversalSkills', input),
    readUniversalSkillPreview: (input) => worker.call('readUniversalSkillPreview', input),
    setUniversalSkillEnabled: () => unsupportedOnWeb(),
    approveUniversalSkill: () => unsupportedOnWeb(),
    readSkillChangeProposal: (input) => worker.call('readSkillChangeProposal', input),
    resolveSkillChangeProposal: (input) => worker.call('resolveSkillChangeProposal', input),
    deleteUniversalSkill: () => unsupportedOnWeb(),
    createBlankUniversalSkill: () => unsupportedOnWeb(),
    inspectRemoteSkillUrl: () => unsupportedOnWeb(),
    pickAndInspectLocalSkillDirectory: () => unsupportedOnWeb(),
    readSkillImportReviewFile: () => unsupportedOnWeb(),
    installReviewedSkill: () => unsupportedOnWeb(),
    discardSkillImportReview: () => unsupportedOnWeb(),
    openGlobalSkillsFolder: () => unsupportedOnWeb(),
    readSkillDocument: (input) => worker.call('readSkillDocument', input),
    cancelSkillDocument: (requestId) => worker.call('cancelSkillDocument', requestId),
    readSkillCatalog: (input) => worker.call('readSkillCatalog', input),
    actOnCollaboration: (input) => worker.call('actOnCollaboration', input),
    respondRoleDelegation: (input) => worker.call('respondRoleDelegation', input),
    revokeDelegationPolicy: (input) => worker.call('revokeDelegationPolicy', input),
    resolveLeadHandoffProposal: (input) => worker.call('resolveLeadHandoffProposal', input),
    getConversation: (input) => worker.call('getConversation', input),
    setConversationInterest: (sessionId) => {
      const ids =
        sessionId === null ? [] : typeof sessionId === 'string' ? [sessionId] : [...sessionId]
      return worker.call('setConversationInterests', ids)
    },
    createSideChat: (input) => worker.call('createSideChat', input),
    readCreateSideChatReceipt: (input) => worker.call('readCreateSideChatReceipt', input),
    listSideChats: (input) => worker.call('listSideChats', input),
    discardEmptySideChat: (input) => worker.call('discardEmptySideChat', input),
    writeConversationImage: (input) => worker.call('writeConversationImage', input),
    async chooseConversationImages(input): Promise<RpcResult<ConversationImage[]>> {
      // Open file picker synchronously within user gesture in parallel with target capture.
      const [targetRes, files] = await Promise.all([
        worker.call<{
          hostId: string | null
          configRevision: number
          connectionEpoch: string | null
        }>('getUploadTarget'),
        (options.pickFiles ?? pickBrowserImageFiles)(),
      ])
      if (files.length === 0) return { ok: true, value: [] }
      if (!targetRes.ok) return targetRes
      const expectedHostId = targetRes.value.hostId
      const expectedConfigRevision = targetRes.value.configRevision
      const expectedConnectionEpoch = targetRes.value.connectionEpoch
      if (!expectedHostId || !expectedConnectionEpoch) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host is not connected.' },
        }
      }

      const { t } = createI18n(getCurrentLocaleSnapshot().effective.locale)
      if (files.length > MAX_UPLOAD_IMAGES_PER_PICK) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: t('web.upload.too_many', { max: MAX_UPLOAD_IMAGES_PER_PICK }),
          },
        }
      }
      let totalBytes = 0
      for (const file of files) {
        if (!SUPPORTED_UPLOAD_MIMES.has(file.type)) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: t('web.upload.unsupported_type'),
            },
          }
        }
        if (file.size <= 0 || file.size > MAX_UPLOAD_BATCH_BYTES) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: t('web.upload.too_large') },
          }
        }
        totalBytes += file.size
        if (totalBytes > MAX_UPLOAD_BATCH_BYTES) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: t('web.upload.batch_too_large'),
            },
          }
        }
      }
      const items: BrowserImageUploadItem[] = []
      for (const file of files) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded user-selected image read.
        const bytes = await file.arrayBuffer()
        items.push({
          name: file.name,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Validated against SUPPORTED_UPLOAD_MIMES above.
          mimeType: file.type as BrowserImageUploadItem['mimeType'],
          bytes,
        })
      }
      const uploaded = await worker.uploadBrowserImages(
        input.sessionId,
        expectedHostId,
        expectedConfigRevision,
        expectedConnectionEpoch,
        items,
      )
      if (!uploaded.ok && uploaded.error.messageKey === 'remote_control.error.switched_host') {
        return {
          ok: false,
          error: {
            ...uploaded.error,
            message: t('remote_control.error.switched_host'),
          },
        }
      }
      return uploaded
    },
    readConversationImage: (input) => worker.call('readConversationImage', input),
    writeConversationInput: (input) => worker.call('writeConversationInput', input),
    steerQueuedConversationMessage: (input) => worker.call('steerQueuedConversationMessage', input),
    returnQueuedConversationMessage: (input) =>
      worker.call('returnQueuedConversationMessage', input),
    removeQueuedConversationMessage: (input) =>
      worker.call('removeQueuedConversationMessage', input),
    resumeConversationQueue: (input) => worker.call('resumeConversationQueue', input),
    setConversationQueueEnabled: (input) => worker.call('setConversationQueueEnabled', input),
    sendConversationMessage: (input) => worker.call('sendConversationMessage', input),
    saveCommentDraft: (input) => worker.call('saveCommentDraft', input),
    removeCommentDraft: (input) => worker.call('removeCommentDraft', input),
    resolveCommentSource: (sessionId, commentId) =>
      worker.call('resolveCommentSource', sessionId, commentId),
    stopConversation: (input) => worker.call('stopConversation', input),
    recoverOccupiedNativeContext: (input) => worker.call('recoverOccupiedNativeContext', input),
    resolveReturnedInput: (input) => worker.call('resolveReturnedInput', input),
    onConversationChanged: (listener) => worker.onConversationChanged(listener),

    // Files, Images, Diffs & Checkpoints
    readProjectFile: (input) => worker.call('readProjectFile', input),
    readProjectImage: (input) => worker.call('readProjectImage', input),
    cancelProjectPreviewRead: (requestId) => worker.call('cancelProjectPreviewRead', requestId),
    revealLocalFile: () => unsupportedOnWeb(),
    openLocalHtmlInBrowser: () => unsupportedOnWeb(),
    readWorkspaceChanges: (input) => worker.call('readWorkspaceChanges', input),
    readWorkspaceChangeFile: (input) => worker.call('readWorkspaceChangeFile', input),
    undoWorkspaceChanges: (input) => worker.call('undoWorkspaceChanges', input),
    listSessionCheckpoints: (input) => worker.call('listSessionCheckpoints', input),
    previewSessionCheckpointRestore: (input) =>
      worker.call('previewSessionCheckpointRestore', input),
    restoreSessionCheckpoint: (input) => worker.call('restoreSessionCheckpoint', input),
    restoreAndForkSessionCheckpoint: (input) =>
      worker.call('restoreAndForkSessionCheckpoint', input),
    listSessionChangeSteps: (input) => worker.call('listSessionChangeSteps', input),
    readSessionLineOrigins: (input) => worker.call('readSessionLineOrigins', input),
    readSessionDiff: (input) => worker.call('readSessionDiff', input),
    readSessionDiffFile: (input) => worker.call('readSessionDiffFile', input),
    readWorkingTreeDiff: (input) => worker.call('readWorkingTreeDiff', input),
    readWorkingTreeDiffFile: (input) => worker.call('readWorkingTreeDiffFile', input),
    listProjectDirectory: (input) => worker.call('listProjectDirectory', input),
    readCodeTrail: (input) => worker.call('readCodeTrail', input),
    listCodeReviewDecisions: (input) => worker.call('listCodeReviewDecisions', input),
    setCodeReviewDecision: (input) => worker.call('setCodeReviewDecision', input),
    clearCodeReviewDecisions: (input) => worker.call('clearCodeReviewDecisions', input),
    rejectWorkspaceHunk: (input) => worker.call('rejectWorkspaceHunk', input),
    attachCodeIntelligence: (input) => worker.call('attachCodeIntelligence', input),
    releaseCodeIntelligence: (input) => worker.call('releaseCodeIntelligence', input),
    getCodeIntelligenceStatus: (input) => worker.call('getCodeIntelligenceStatus', input),
    reprobeCodeIntelligenceServer: (input) => worker.call('reprobeCodeIntelligenceServer', input),
    syncCodeIntelligenceDocuments: (input) => worker.call('syncCodeIntelligenceDocuments', input),
    queryCodeLocations: (input) => worker.call('queryCodeLocations', input),
    readCodeHover: (input) => worker.call('readCodeHover', input),
    readCodeSymbols: (input) => worker.call('readCodeSymbols', input),
    searchWorkspaceText: (input) => worker.call('searchWorkspaceText', input),
    readCodeTarget: (input) => worker.call('readCodeTarget', input),
    cancelCodeIntelligenceRequest: (input) => worker.call('cancelCodeIntelligenceRequest', input),
    configureCodeIntelligenceServer: () => unsupportedOnWeb(),
    selectCodeIntelligenceExecutable: () => unsupportedOnWeb(),
    onCodeIntelligenceChanged: (listener) => worker.onCodeIntelligenceChanged(listener),
    listInstalledEditors: () => unsupportedOnWeb(),
    openInEditor: () => unsupportedOnWeb(),

    // Appearance & Locale (browser-local, windowMaterial locked to 'solid')
    getAppearanceSettings: async () => {
      appearanceState = loadStoredAppearance()
      return {
        ok: true,
        value: buildAppearanceSnapshot(appearanceState),
      }
    },
    updateAppearanceSettings: async (input: AppearanceSettingsUpdate) => {
      const latest = loadStoredAppearance()
      if (input.expectedRevision !== undefined && input.expectedRevision !== latest.revision) {
        appearanceState = latest
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Appearance settings were updated in another tab.',
          },
        }
      }
      return commitAppearance({
        ...latest,
        ...(input.theme !== undefined ? { theme: input.theme } : {}),
        ...(input.textSize !== undefined ? { textSize: input.textSize } : {}),
        ...(input.conversationWidth !== undefined
          ? { conversationWidth: input.conversationWidth }
          : {}),
        windowMaterial: 'solid',
        materialOpacity: 100,
        revision: latest.revision + 1,
      })
    },
    resetAppearanceSettings: async (input: AppearanceSettingsReset) => {
      const latest = loadStoredAppearance()
      if (input.expectedRevision !== undefined && input.expectedRevision !== latest.revision) {
        appearanceState = latest
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Appearance settings were updated in another tab.',
          },
        }
      }
      return commitAppearance({
        ...DEFAULT_APPEARANCE,
        revision: latest.revision + 1,
      })
    },
    onAppearanceSettingsChanged(listener) {
      appearanceListeners.add(listener)
      return () => {
        appearanceListeners.delete(listener)
      }
    },
    getKeybindingsSettings: async () => {
      keybindingsState = loadStoredKeybindings()
      return { ok: true, value: keybindingsState }
    },
    updateKeybindingsSettings: async (input: KeybindingsSettingsUpdate) => {
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        !Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision < 0 ||
        input.expectedRevision >= Number.MAX_SAFE_INTEGER ||
        (input.terminalShortcutPolicy === undefined && input.overrides === undefined) ||
        (input.terminalShortcutPolicy !== undefined &&
          input.terminalShortcutPolicy !== 'pact-first' &&
          input.terminalShortcutPolicy !== 'terminal-first') ||
        (input.overrides !== undefined &&
          (input.overrides === null ||
            typeof input.overrides !== 'object' ||
            Array.isArray(input.overrides)))
      ) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid keyboard shortcut settings.' },
        }
      }
      if (utf8ByteLength(JSON.stringify(input)) > MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Keybindings settings update exceeds wire budget.',
          },
        }
      }
      const stored = readStoredWebKeybindings()
      if (stored.kind === 'unsupported_version') {
        return {
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'Keyboard shortcut settings were saved by a newer version of Pact.',
          },
        }
      }
      const latest = stored.settings
      if (input.expectedRevision !== latest.revision) {
        keybindingsState = latest
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Keyboard shortcut settings changed in another tab. Reloaded latest settings.',
          },
        }
      }
      const nextOverrides: KeybindingsOverrides = {}
      const sourceOverrides = input.overrides ?? latest.overrides
      for (const [key, val] of Object.entries(sourceOverrides)) {
        if (val === undefined) continue
        if (
          !isWebKeybindingActionId(key) ||
          (val !== null && (typeof val !== 'string' || !isValidKeybindingChord(val, key)))
        ) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'Invalid keyboard shortcut settings.' },
          }
        }
        nextOverrides[key] = val
      }
      const next: KeybindingsSettings = {
        revision: latest.revision + 1,
        terminalShortcutPolicy: input.terminalShortcutPolicy ?? latest.terminalShortcutPolicy,
        overrides: nextOverrides,
      }
      if (utf8ByteLength(JSON.stringify(next)) > MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Keybindings settings exceed wire budget.' },
        }
      }
      const serialized = JSON.stringify({ formatVersion: 1, ...next })
      if (utf8ByteLength(serialized) > MAX_KEYBINDINGS_WEB_STORAGE_BYTES) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Keybindings settings exceed wire budget.' },
        }
      }
      try {
        localStorage.setItem(KEYBINDINGS_STORAGE_KEY, serialized)
      } catch {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: 'Could not save keyboard shortcuts to storage.' },
        }
      }
      keybindingsState = next
      for (const listener of keybindingsListeners) listener(next)
      return { ok: true, value: next }
    },
    onKeybindingsSettingsChanged(listener) {
      keybindingsListeners.add(listener)
      syncKeybindingsStorageListener()
      return () => {
        keybindingsListeners.delete(listener)
        syncKeybindingsStorageListener()
      }
    },
    initialLocale: getCurrentLocaleSnapshot().effective.locale,
    getLocaleSettings: async () => ({ ok: true, value: getCurrentLocaleSnapshot() }),
    updateLocaleSettings: async (input: LocaleUpdateInput) => {
      if (!saveStoredLocalePreference(input.preference)) {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: 'Could not save language preference to storage.' },
        }
      }
      localePreference = input.preference
      localeRevision += 1
      const snap = getCurrentLocaleSnapshot()
      for (const listener of localeListeners) listener(snap)
      options.onLocaleUpdated?.(snap)
      return { ok: true, value: snap }
    },
    onLocaleChanged(listener) {
      localeListeners.add(listener)
      return () => {
        localeListeners.delete(listener)
      }
    },

    // Terminals (remote polling / view / interactive write)
    listTerminals: (input) => worker.call('listTerminals', input),
    createTerminal: (input) => worker.call('createTerminal', input),
    subscribeTerminal: () => unavailable('Use remote terminal view polling on Web.'),
    unsubscribeTerminal: async () => ({ ok: true, value: { unsubscribed: true } }),
    ackTerminalOutput: async () => ({ ok: true, value: { acknowledged: true } }),
    releaseProjectTerminalViews: async () => ({ ok: true, value: { released: true } }),
    writeTerminal: (input) => worker.call('writeTerminal', input),
    resizeTerminal: (input) => worker.call('resizeTerminal', input),
    closeTerminal: (input) => worker.call('closeTerminal', input),
    readTerminalSnapshot: () => unavailable('Use remote terminal view on Web.'),
    readRemoteTerminalView: (input) => worker.call('readRemoteTerminalView', input),
    getRemoteTerminalCapabilities: () => worker.call('getRemoteTerminalCapabilities'),
    claimTerminalControl: (input) => worker.call('claimTerminalControl', input),
    consumeTerminalLastExitNotice: async () => ({ ok: true, value: null }),
    onTerminalOutput: noopUnsub,
    onTerminalState: noopUnsub,

    // Search, Mentions, Observability & Scripts
    resolveWorkspaceSearchHit: () => unsupportedOnWeb(),
    searchWorkspace: (input) => worker.call('searchWorkspace', input),
    searchWorkspaceFiles: (input) => worker.call('searchWorkspaceFiles', input),
    searchConversationMentions: (input) => worker.call('searchConversationMentions', input),
    readConversationMentionPreview: (input) => worker.call('readConversationMentionPreview', input),
    getSessionUsage: (input) => worker.call('getSessionUsage', input),
    respondLoopBreaker: (input) => worker.call('respondLoopBreaker', input),
    readTerminalTail: (input) => worker.call('readTerminalTail', input),
    listProjectScripts: (input) => worker.call('listProjectScripts', input),
    saveProjectScript: () => unsupportedOnWeb(),
    deleteProjectScript: () => unsupportedOnWeb(),
    reorderProjectScripts: () => unsupportedOnWeb(),
    previewPackageJsonScripts: () => unsupportedOnWeb(),
    runProjectScript: (input) => worker.call('runProjectScript', input),

    // Remote Control
    getRemoteControlStatus: () => worker.call('getRemoteControlStatus'),
    onRemoteControlChanged: (listener) => worker.onRemoteControlChanged(listener),
    onRemoteHostCatalogChanged: (listener) => worker.onRemoteHostCatalogChanged(listener),
    saveRemoteRelaySettings: (input) => worker.call('saveRemoteRelaySettings', input),
    clearRemoteRelaySettings: () => worker.call('clearRemoteRelaySettings'),
    setRemoteHostEnabled: () => unsupportedOnWeb(),
    setRemoteTerminalAccess: () => unsupportedOnWeb(),
    startRemotePairing: () => unsupportedOnWeb(),
    cancelRemotePairing: () => unsupportedOnWeb(),
    confirmRemotePairingSas: () => unsupportedOnWeb(),
    disconnectRemoteClient: () => unsupportedOnWeb(),
    revokeRemoteClient: () => unsupportedOnWeb(),
    pairWithRemoteHost: (input) => worker.call('pairWithRemoteHost', input),
    cancelRemoteClientPairing: () => worker.call('cancelRemoteClientPairing'),
    disconnectRemoteHost: (input) => worker.call('disconnectRemoteHost', input),
    removeRemoteHost: (input) => worker.call('removeRemoteHost', input),
    activateRemoteHost: (input) => worker.call('activateRemoteHost', input),
    setRemoteSidebarOrder: (input) => worker.call('setRemoteSidebarOrder', input),
    readRemoteHostCatalog: (input) => worker.call('readRemoteHostCatalog', input),
  }
}
