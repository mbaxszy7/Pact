import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  CodeBuiltinServerId,
  CodeServerStatus,
  CustomCodeServer,
  ReprobeCodeIntelligenceServerResult,
} from '@pact/contracts'

import type { ConfigureCodeServerDraft } from '../../app/useCodeIntelligence'

import { useI18n } from '../../i18n/LocaleProvider'
import { resolveCodeServerPresentation } from './CodeReviewStatusBar'

export interface CodeLensLanguageServicesModalProps {
  readonly open: boolean
  readonly sessionId: string
  readonly projectId: string
  readonly isRemote: boolean
  readonly platform?: string | undefined
  readonly focusServerId?: string | undefined
  readonly statuses: readonly CodeServerStatus[]
  readonly customServers: readonly CustomCodeServer[]
  readonly reprobing: boolean
  readonly onClose: () => void
  readonly onReprobe: (options?: {
    readonly serverId?: string | undefined
    readonly refreshPath?: boolean | undefined
    readonly restart?: boolean | undefined
    readonly testHandshake?: boolean | undefined
  }) => Promise<ReprobeCodeIntelligenceServerResult | undefined>
  readonly onConfigure: (
    input: ConfigureCodeServerDraft,
  ) => Promise<{ ok: boolean; message?: string | undefined }>
}

const BUILTIN_IDS = new Set<string>([
  'typescript',
  'angular',
  'vue',
  'python',
  'java',
  'go',
  'rust',
  'cpp',
])

function isBuiltinServerId(id: string | undefined): id is CodeBuiltinServerId {
  return id !== undefined && BUILTIN_IDS.has(id)
}

async function browseExecutablePath(
  titleKind: 'server' | 'node',
  onPicked: (path: string) => void,
): Promise<void> {
  const res = await window.pact.selectCodeIntelligenceExecutable?.({ titleKind })
  if (res?.ok && res.value.path) {
    onPicked(res.value.path)
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

function getInstallCommand(serverId: CodeBuiltinServerId, isWindows: boolean): string | undefined {
  switch (serverId) {
    case 'angular':
      return 'npm install -g @angular/language-server'
    case 'vue':
      return 'npm install -g @vue/language-server@2.2.12'
    case 'python':
      return 'npm install -g pyright'
    case 'java':
      return isWindows ? 'scoop install jdtls' : 'brew install jdtls'
    case 'go':
      return 'go install golang.org/x/tools/gopls@latest'
    case 'rust':
      return 'rustup component add rust-analyzer'
    case 'cpp':
      return isWindows ? 'winget install LLVM.LLVM' : 'brew install llvm'
    default:
      return undefined
  }
}

const TRUST_REQUIRED_BUILTINS = new Set<string>(['angular', 'vue', 'rust', 'java'])
const NODE_BASED_BUILTINS = new Set<string>(['angular', 'vue', 'python'])

const AUTO_REPROBE_THROTTLE_MS = 1500

interface CustomDraft {
  id: string
  displayName: string
  languageIds: string
  fileExtensions: string
  executablePath: string
  nodeExecutablePath: string
  args: string
  initializationOptions: string
  scope: 'global' | 'project'
  trustedWorkspace: boolean
}

const EMPTY_CUSTOM_DRAFT: CustomDraft = {
  id: '',
  displayName: '',
  languageIds: '',
  fileExtensions: '',
  executablePath: '',
  nodeExecutablePath: '',
  args: '',
  initializationOptions: '',
  scope: 'global',
  trustedWorkspace: true,
}

export function CodeLensLanguageServicesModal({
  open,
  sessionId,
  projectId,
  isRemote,
  platform,
  focusServerId,
  statuses,
  customServers,
  reprobing,
  onClose,
  onReprobe,
  onConfigure,
}: CodeLensLanguageServicesModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const isWindows = platform
    ? platform === 'win32'
    : typeof navigator !== 'undefined' && /win/iu.test(navigator.platform)
  const [tab, setTab] = useState<'builtin' | 'custom'>(() =>
    focusServerId && !isBuiltinServerId(focusServerId) ? 'custom' : 'builtin',
  )
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const [savingId, setSavingId] = useState<string | undefined>(undefined)
  const [handshakeState, setHandshakeState] = useState<Record<string, 'testing' | 'ok' | 'failed'>>(
    {},
  )
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined)
  const [builtinDrafts, setBuiltinDrafts] = useState<
    Record<
      string,
      {
        executablePath: string
        nodeExecutablePath: string
        projectOnly: boolean
        execDirty?: boolean | undefined
        nodeDirty?: boolean | undefined
      }
    >
  >({})
  const [addingCustom, setAddingCustom] = useState(false)
  const [customDraft, setCustomDraft] = useState<CustomDraft>(EMPTY_CUSTOM_DRAFT)
  const lastAutoReprobeAtRef = useRef(0)
  const reprobingRef = useRef(reprobing)
  const onReprobeRef = useRef(onReprobe)
  useEffect(() => {
    reprobingRef.current = reprobing
    onReprobeRef.current = onReprobe
  }, [onReprobe, reprobing])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, open])

  // Auto-detect newly installed language servers when opening modal or returning from Terminal
  useEffect(() => {
    if (!open || isRemote) return undefined
    const triggerAutoReprobe = (force: boolean): void => {
      if (reprobingRef.current) return
      const now = Date.now()
      if (!force && now - lastAutoReprobeAtRef.current < AUTO_REPROBE_THROTTLE_MS) return
      lastAutoReprobeAtRef.current = now
      void onReprobeRef.current({ refreshPath: true })
    }
    triggerAutoReprobe(true)
    const onWindowFocus = (): void => {
      triggerAutoReprobe(false)
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        triggerAutoReprobe(false)
      }
    }
    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [isRemote, open])

  const handleRedetectServer = useCallback(
    async (serverId: string): Promise<void> => {
      setBuiltinDrafts((prev) => {
        if (!(serverId in prev)) return prev
        const next = { ...prev }
        delete next[serverId]
        return next
      })
      lastAutoReprobeAtRef.current = Date.now()
      await onReprobe({ serverId, refreshPath: true })
    },
    [onReprobe],
  )

  const handleTestHandshake = useCallback(
    async (serverId: string): Promise<void> => {
      setHandshakeState((prev) => ({ ...prev, [serverId]: 'testing' }))
      lastAutoReprobeAtRef.current = Date.now()
      const res = await onReprobe({ serverId, refreshPath: true, testHandshake: true })
      setHandshakeState((prev) => ({
        ...prev,
        [serverId]: res?.handshake?.ok ? 'ok' : 'failed',
      }))
    },
    [onReprobe],
  )

  if (!open) return null

  const builtinStatuses = statuses.filter((s) => isBuiltinServerId(s.serverId))

  const handleCopyCommand = (serverId: string, cmd: string): void => {
    void navigator.clipboard?.writeText(cmd).catch(() => undefined)
    setCopiedId(serverId)
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === serverId ? undefined : prev))
    }, 1600)
  }

  const handleSaveBuiltin = async (status: CodeServerStatus): Promise<void> => {
    const rawDraft = builtinDrafts[status.serverId]
    const draft = {
      executablePath:
        rawDraft?.execDirty === true ? rawDraft.executablePath : (status.executablePath ?? ''),
      nodeExecutablePath:
        rawDraft?.nodeDirty === true
          ? rawDraft.nodeExecutablePath
          : (status.nodeExecutablePath ?? ''),
      projectOnly: rawDraft?.projectOnly ?? false,
      execDirty: rawDraft?.execDirty ?? false,
      nodeDirty: rawDraft?.nodeDirty ?? false,
    }
    setSavingId(status.serverId)
    setErrorMessage(undefined)
    try {
      const isBundledTs = status.serverId === 'typescript'
      const execPath = isBundledTs ? '' : draft.executablePath.trim()
      const nodePath = draft.nodeExecutablePath.trim()
      const outcome = draft.projectOnly
        ? await onConfigure({
            action: 'set_project_override',
            projectId,
            sessionId,
            serverId: status.serverId,
            ...(execPath && (draft.execDirty || !isBundledTs) ? { executablePath: execPath } : {}),
            ...(nodePath ? { nodeExecutablePath: nodePath } : {}),
            ...(!execPath && !nodePath ? { clear: true } : {}),
            ...(TRUST_REQUIRED_BUILTINS.has(status.serverId) ? { trustedWorkspace: true } : {}),
          })
        : isBuiltinServerId(status.serverId)
          ? await onConfigure({
              action: 'set_builtin_override',
              serverId: status.serverId,
              ...(isBundledTs
                ? {}
                : execPath
                  ? { executablePath: execPath }
                  : { clearExecutablePath: true }),
              ...(nodePath ? { nodeExecutablePath: nodePath } : { clearNodeExecutablePath: true }),
            })
          : { ok: false, message: t('code_review.lsp_modal.save_failed') }
      if (outcome.ok) {
        setBuiltinDrafts((prev) => {
          if (!(status.serverId in prev)) return prev
          const next = { ...prev }
          delete next[status.serverId]
          return next
        })
      } else {
        setErrorMessage(outcome.message ?? t('code_review.lsp_modal.save_failed'))
      }
    } finally {
      setSavingId(undefined)
    }
  }

  const handleSaveCustom = async (): Promise<void> => {
    setErrorMessage(undefined)
    const id = customDraft.id.trim()
    const displayName = customDraft.displayName.trim() || id
    const languageIds = customDraft.languageIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const fileExtensions = customDraft.fileExtensions
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const executablePath = customDraft.executablePath.trim()
    const nodeExecutablePath = customDraft.nodeExecutablePath.trim() || undefined
    const args = customDraft.args.trim().split(/\s+/u).filter(Boolean)
    let initializationOptions: Record<string, unknown> | undefined
    if (customDraft.initializationOptions.trim()) {
      try {
        const parsed: unknown = JSON.parse(customDraft.initializationOptions)
        if (!isPlainRecord(parsed)) {
          setErrorMessage(t('code_review.lsp_modal.invalid_json'))
          return
        }
        initializationOptions = parsed
      } catch {
        setErrorMessage(t('code_review.lsp_modal.invalid_json'))
        return
      }
    }

    setSavingId(id || 'new-custom')
    try {
      const outcome = await onConfigure({
        action: 'upsert_custom_server',
        sessionId,
        server: {
          id,
          displayName,
          languageIds,
          fileExtensions,
          executablePath,
          ...(nodeExecutablePath ? { nodeExecutablePath } : {}),
          args,
          ...(initializationOptions ? { initializationOptions } : {}),
          enabled: true,
          scope: customDraft.scope,
          ...(customDraft.scope === 'project' ? { projectId } : {}),
          trustedWorkspace: customDraft.trustedWorkspace,
        },
      })
      if (outcome.ok) {
        setAddingCustom(false)
        setCustomDraft(EMPTY_CUSTOM_DRAFT)
      } else {
        setErrorMessage(outcome.message ?? t('code_review.lsp_modal.save_failed'))
      }
    } finally {
      setSavingId(undefined)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        className="fixed inset-0 bg-black/40"
        onClick={onClose}
      />
      <dialog
        open
        aria-modal="true"
        aria-label={t('code_review.lsp_modal.title')}
        data-pact-code-lsp-modal
        className="relative z-10 m-0 flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border-strong bg-surface-raised p-0 text-primary shadow-popover"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-section font-semibold text-primary">
              {t('code_review.lsp_modal.title')}
            </h2>
            <p className="mt-0.5 text-caption text-secondary">
              {t('code_review.lsp_modal.subtitle')}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {!isRemote ? (
              <button
                type="button"
                data-pact-lsp-recheck-all
                disabled={reprobing}
                onClick={() => void onReprobe({ refreshPath: true })}
                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-caption font-medium text-primary hover:bg-row-hover disabled:opacity-50"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={`size-3.5 ${reprobing ? 'animate-spin' : ''}`}
                  strokeWidth={1.8}
                />
                <span>
                  {reprobing
                    ? t('code_review.lsp_modal.rechecking')
                    : t('code_review.lsp_modal.recheck_all')}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              aria-label={t('common.close')}
              data-pact-lsp-modal-close
              onClick={onClose}
              className="grid size-7 cursor-pointer place-items-center rounded-lg text-tertiary hover:bg-row-hover hover:text-primary"
            >
              <X aria-hidden="true" className="size-4" strokeWidth={1.8} />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 border-b border-border px-5 py-2">
          <button
            type="button"
            data-pact-lsp-tab="builtin"
            onClick={() => setTab('builtin')}
            className={`cursor-pointer rounded-lg px-2.5 py-1 text-caption font-medium transition-colors ${
              tab === 'builtin'
                ? 'bg-accent-soft text-primary'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
          >
            {t('code_review.lsp_modal.tab_builtin')}
          </button>
          <button
            type="button"
            data-pact-lsp-tab="custom"
            onClick={() => setTab('custom')}
            className={`cursor-pointer rounded-lg px-2.5 py-1 text-caption font-medium transition-colors ${
              tab === 'custom'
                ? 'bg-accent-soft text-primary'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
          >
            {t('code_review.lsp_modal.tab_custom')} ({customServers.length})
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3.5">
          {isRemote ? (
            <div className="mb-3 rounded-xl border border-border bg-surface-muted px-3 py-2 text-caption text-secondary">
              {t('code_review.lsp_modal.remote_notice')}
            </div>
          ) : null}
          {errorMessage ? (
            <div className="mb-3 rounded-xl border border-status-danger/40 bg-status-danger-muted px-3 py-2 text-caption text-status-danger-foreground">
              {errorMessage}
            </div>
          ) : null}

          {tab === 'builtin' ? (
            <div className="space-y-2.5">
              {builtinStatuses.map((status) => {
                const isBundled = status.serverId === 'typescript'
                const installCmd = isBuiltinServerId(status.serverId)
                  ? getInstallCommand(status.serverId, isWindows)
                  : undefined
                const rawDraft = builtinDrafts[status.serverId]
                const draft = {
                  executablePath:
                    rawDraft?.execDirty === true
                      ? rawDraft.executablePath
                      : (status.executablePath ?? ''),
                  nodeExecutablePath:
                    rawDraft?.nodeDirty === true
                      ? rawDraft.nodeExecutablePath
                      : (status.nodeExecutablePath ?? ''),
                  projectOnly: rawDraft?.projectOnly ?? false,
                  execDirty: rawDraft?.execDirty ?? false,
                  nodeDirty: rawDraft?.nodeDirty ?? false,
                }
                const hs = handshakeState[status.serverId]
                const presentation = resolveCodeServerPresentation(status, t)
                const isProblem = presentation.kind === 'warning' || presentation.kind === 'failed'
                const showInstallBanner =
                  Boolean(installCmd) &&
                  !isRemote &&
                  status.availability === 'missing' &&
                  !status.executablePath
                const compatHint =
                  status.compatibilityIssue === 'node_missing'
                    ? t('code_review.lsp_modal.compat_node_missing')
                    : status.compatibilityIssue === 'node_incompatible'
                      ? t('code_review.lsp_modal.compat_node_incompatible')
                      : status.compatibilityIssue === 'jdk_missing'
                        ? t('code_review.lsp_modal.compat_jdk_missing')
                        : status.compatibilityIssue === 'jdk_incompatible'
                          ? t('code_review.lsp_modal.compat_jdk_incompatible')
                          : status.availability === 'dependencies_missing' && status.executablePath
                            ? t('code_review.lsp_modal.deps_missing_hint')
                            : undefined
                const showTsNodeConfig =
                  isBundled &&
                  !isRemote &&
                  (status.compatibilityIssue === 'node_missing' ||
                    status.compatibilityIssue === 'node_incompatible' ||
                    (status.availability !== 'builtin' && status.availability !== 'disabled'))
                const bundledBadgeLabel =
                  status.engineKind === 'ts-legacy'
                    ? t('code_review.lsp_modal.bundled_ts_legacy_badge')
                    : status.engineKind === 'tsgo'
                      ? t('code_review.lsp_modal.bundled_tsgo_badge')
                      : t('code_review.lsp_modal.bundled_badge')
                return (
                  <div
                    key={status.serverId}
                    data-pact-lsp-server-row={status.serverId}
                    className={`rounded-xl border p-3 ${
                      focusServerId === status.serverId
                        ? 'border-focus bg-surface'
                        : 'border-border bg-surface'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-primary">{status.displayName}</span>
                        {isBundled ? (
                          <span
                            data-pact-lsp-engine-badge={status.engineKind ?? 'tsgo'}
                            className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-secondary"
                          >
                            {bundledBadgeLabel}
                          </span>
                        ) : null}
                        <span
                          data-pact-lsp-server-availability={status.availability}
                          data-pact-lsp-server-phase={status.phase}
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            isProblem
                              ? 'bg-status-warning-muted text-status-warning-foreground'
                              : 'bg-surface-muted text-secondary'
                          }`}
                        >
                          {presentation.kind === 'initializing' ? (
                            <Loader2
                              aria-hidden="true"
                              className="size-3 animate-spin text-accent"
                              strokeWidth={2}
                            />
                          ) : presentation.kind === 'ready' ? (
                            <CheckCircle2
                              aria-hidden="true"
                              className="size-3 text-status-ready"
                              strokeWidth={2}
                            />
                          ) : isProblem ? (
                            <AlertTriangle aria-hidden="true" className="size-3" strokeWidth={2} />
                          ) : null}
                          {presentation.label}
                        </span>
                      </div>
                      {!isRemote ? (
                        <div className="flex items-center gap-1.5">
                          {TRUST_REQUIRED_BUILTINS.has(status.serverId) &&
                          !status.trustedWorkspace ? (
                            <button
                              type="button"
                              data-pact-lsp-trust={status.serverId}
                              onClick={() =>
                                void onConfigure({
                                  action: 'set_project_override',
                                  projectId,
                                  sessionId,
                                  serverId: status.serverId,
                                  trustedWorkspace: true,
                                  enabled: true,
                                })
                              }
                              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-surface-inverse px-2 text-[11px] font-medium text-inverse hover:opacity-90"
                            >
                              <ShieldCheck
                                aria-hidden="true"
                                className="size-3"
                                strokeWidth={1.9}
                              />
                              <span>{t('code_review.lsp_modal.trust_workspace')}</span>
                            </button>
                          ) : null}
                          <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-secondary">
                            <input
                              type="checkbox"
                              data-pact-lsp-enabled={status.serverId}
                              checked={status.availability !== 'disabled'}
                              onChange={(e) => {
                                if (!isBuiltinServerId(status.serverId)) return
                                void onConfigure({
                                  action: 'set_builtin_override',
                                  serverId: status.serverId,
                                  enabled: e.target.checked,
                                })
                              }}
                            />
                            <span>{t('code_review.lsp_modal.enabled_label')}</span>
                          </label>
                          {status.availability === 'builtin' ||
                          status.availability === 'available' ? (
                            <button
                              type="button"
                              data-pact-lsp-restart={status.serverId}
                              disabled={reprobing}
                              onClick={() =>
                                void onReprobe({ serverId: status.serverId, restart: true })
                              }
                              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border px-2 text-[11px] text-secondary hover:bg-row-hover hover:text-primary"
                            >
                              <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.8} />
                              <span>{t('code_review.lsp_modal.restart')}</span>
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    {showInstallBanner && installCmd ? (
                      <div
                        data-pact-lsp-install-banner={status.serverId}
                        className="mt-2 flex items-center gap-2 rounded-lg bg-surface-muted px-2.5 py-1.5 font-mono text-[11px] text-secondary"
                      >
                        <span className="shrink-0 font-sans text-tertiary">
                          {t('code_review.lsp_modal.install_hint')}
                        </span>
                        <code className="min-w-0 flex-1 truncate text-primary">{installCmd}</code>
                        <button
                          type="button"
                          onClick={() => handleCopyCommand(status.serverId, installCmd)}
                          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-sans text-[11px] text-secondary hover:bg-row-hover hover:text-primary"
                        >
                          {copiedId === status.serverId ? (
                            <>
                              <Check aria-hidden="true" className="size-3 text-status-ready" />
                              <span>{t('code_review.lsp_modal.copied')}</span>
                            </>
                          ) : (
                            <>
                              <Copy aria-hidden="true" className="size-3" />
                              <span>{t('code_review.lsp_modal.copy_command')}</span>
                            </>
                          )}
                        </button>
                      </div>
                    ) : null}

                    {compatHint && !isRemote ? (
                      <p
                        data-pact-lsp-compat-hint={status.serverId}
                        className="mt-2 rounded-lg bg-surface-muted/70 px-2.5 py-1.5 text-[11px] leading-relaxed text-secondary"
                      >
                        {compatHint}
                      </p>
                    ) : null}

                    {(!isBundled || showTsNodeConfig) && !isRemote ? (
                      <div className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5">
                        {!isBundled ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              data-pact-lsp-exec-input={status.serverId}
                              value={draft.executablePath}
                              placeholder={t('code_review.lsp_modal.executable_placeholder')}
                              onChange={(e) =>
                                setBuiltinDrafts((prev) => ({
                                  ...prev,
                                  [status.serverId]: {
                                    ...draft,
                                    executablePath: e.target.value,
                                    execDirty: true,
                                  },
                                }))
                              }
                              className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface-muted/50 px-2 font-mono text-[11px] text-primary outline-none focus:border-focus"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                void browseExecutablePath('server', (picked) =>
                                  setBuiltinDrafts((prev) => {
                                    const cur = prev[status.serverId] ?? {
                                      executablePath: status.executablePath ?? '',
                                      nodeExecutablePath: status.nodeExecutablePath ?? '',
                                      projectOnly: false,
                                    }
                                    return {
                                      ...prev,
                                      [status.serverId]: {
                                        ...cur,
                                        executablePath: picked,
                                        execDirty: true,
                                      },
                                    }
                                  }),
                                )
                              }
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border px-2 text-[11px] text-secondary hover:bg-row-hover hover:text-primary"
                            >
                              <FolderOpen aria-hidden="true" className="size-3" />
                              <span>{t('code_review.lsp_modal.browse')}</span>
                            </button>
                          </div>
                        ) : null}
                        {NODE_BASED_BUILTINS.has(status.serverId) || showTsNodeConfig ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              data-pact-lsp-node-input={status.serverId}
                              value={draft.nodeExecutablePath}
                              placeholder={t('code_review.lsp_modal.node_placeholder')}
                              onChange={(e) =>
                                setBuiltinDrafts((prev) => ({
                                  ...prev,
                                  [status.serverId]: {
                                    ...draft,
                                    nodeExecutablePath: e.target.value,
                                    nodeDirty: true,
                                  },
                                }))
                              }
                              className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface-muted/50 px-2 font-mono text-[11px] text-primary outline-none focus:border-focus"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                void browseExecutablePath('node', (picked) =>
                                  setBuiltinDrafts((prev) => {
                                    const cur = prev[status.serverId] ?? {
                                      executablePath: status.executablePath ?? '',
                                      nodeExecutablePath: status.nodeExecutablePath ?? '',
                                      projectOnly: false,
                                    }
                                    return {
                                      ...prev,
                                      [status.serverId]: {
                                        ...cur,
                                        nodeExecutablePath: picked,
                                        nodeDirty: true,
                                      },
                                    }
                                  }),
                                )
                              }
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border px-2 text-[11px] text-secondary hover:bg-row-hover hover:text-primary"
                            >
                              <FolderOpen aria-hidden="true" className="size-3" />
                              <span>{t('code_review.lsp_modal.browse')}</span>
                            </button>
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-secondary">
                            <input
                              type="checkbox"
                              checked={draft.projectOnly}
                              onChange={(e) =>
                                setBuiltinDrafts((prev) => ({
                                  ...prev,
                                  [status.serverId]: { ...draft, projectOnly: e.target.checked },
                                }))
                              }
                            />
                            <span>{t('code_review.lsp_modal.project_override')}</span>
                          </label>
                          <div className="flex items-center gap-1.5">
                            {hs ? (
                              <span
                                className={`text-[11px] ${
                                  hs === 'ok'
                                    ? 'text-status-ready'
                                    : hs === 'failed'
                                      ? 'text-status-danger-foreground'
                                      : 'text-tertiary'
                                }`}
                              >
                                {hs === 'ok'
                                  ? t('code_review.lsp_modal.handshake_ok')
                                  : hs === 'failed'
                                    ? t('code_review.lsp_modal.handshake_failed')
                                    : t('code_review.lsp_modal.rechecking')}
                              </span>
                            ) : null}
                            <button
                              type="button"
                              data-pact-lsp-redetect={status.serverId}
                              disabled={reprobing}
                              onClick={() => void handleRedetectServer(status.serverId)}
                              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border px-2 text-[11px] text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-50"
                            >
                              <RefreshCw
                                aria-hidden="true"
                                className={`size-3 ${reprobing ? 'animate-spin' : ''}`}
                                strokeWidth={1.8}
                              />
                              <span>{t('code_review.lsp_modal.redetect')}</span>
                            </button>
                            {!isBundled ? (
                              <button
                                type="button"
                                data-pact-lsp-handshake={status.serverId}
                                disabled={reprobing}
                                onClick={() => void handleTestHandshake(status.serverId)}
                                className="inline-flex h-6 cursor-pointer items-center rounded-md border border-border px-2 text-[11px] text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-50"
                              >
                                {t('code_review.lsp_modal.test_handshake')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              data-pact-lsp-save={status.serverId}
                              disabled={savingId === status.serverId}
                              onClick={() => void handleSaveBuiltin(status)}
                              className="inline-flex h-6 cursor-pointer items-center rounded-md bg-surface-inverse px-2.5 text-[11px] font-medium text-inverse hover:opacity-90 disabled:opacity-50"
                            >
                              {t('code_review.lsp_modal.save')}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="space-y-3">
              {!isRemote && !addingCustom ? (
                <button
                  type="button"
                  data-pact-lsp-add-custom
                  onClick={() => setAddingCustom(true)}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90"
                >
                  <Plus aria-hidden="true" className="size-3.5" strokeWidth={2} />
                  <span>{t('code_review.lsp_modal.add_custom')}</span>
                </button>
              ) : null}

              {addingCustom && !isRemote ? (
                <div
                  data-pact-lsp-custom-form
                  className="space-y-2.5 rounded-xl border border-focus bg-surface p-3.5"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      data-pact-lsp-custom-id
                      value={customDraft.id}
                      placeholder={t('code_review.lsp_modal.custom_id')}
                      onChange={(e) => setCustomDraft((d) => ({ ...d, id: e.target.value }))}
                      className="h-8 rounded-lg border border-border bg-surface-muted/50 px-2.5 text-caption text-primary outline-none focus:border-focus"
                    />
                    <input
                      type="text"
                      data-pact-lsp-custom-name
                      value={customDraft.displayName}
                      placeholder={t('code_review.lsp_modal.custom_name')}
                      onChange={(e) =>
                        setCustomDraft((d) => ({ ...d, displayName: e.target.value }))
                      }
                      className="h-8 rounded-lg border border-border bg-surface-muted/50 px-2.5 text-caption text-primary outline-none focus:border-focus"
                    />
                    <input
                      type="text"
                      data-pact-lsp-custom-languages
                      value={customDraft.languageIds}
                      placeholder={t('code_review.lsp_modal.custom_languages')}
                      onChange={(e) =>
                        setCustomDraft((d) => ({ ...d, languageIds: e.target.value }))
                      }
                      className="h-8 rounded-lg border border-border bg-surface-muted/50 px-2.5 text-caption text-primary outline-none focus:border-focus"
                    />
                    <input
                      type="text"
                      data-pact-lsp-custom-extensions
                      value={customDraft.fileExtensions}
                      placeholder={t('code_review.lsp_modal.custom_extensions')}
                      onChange={(e) =>
                        setCustomDraft((d) => ({ ...d, fileExtensions: e.target.value }))
                      }
                      className="h-8 rounded-lg border border-border bg-surface-muted/50 px-2.5 text-caption text-primary outline-none focus:border-focus"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      data-pact-lsp-custom-exec
                      value={customDraft.executablePath}
                      placeholder={t('code_review.lsp_modal.executable_label')}
                      onChange={(e) =>
                        setCustomDraft((d) => ({ ...d, executablePath: e.target.value }))
                      }
                      className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-surface-muted/50 px-2.5 font-mono text-[11px] text-primary outline-none focus:border-focus"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        void browseExecutablePath('server', (picked) =>
                          setCustomDraft((d) => ({ ...d, executablePath: picked })),
                        )
                      }
                      className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-border px-2.5 text-caption text-secondary hover:bg-row-hover hover:text-primary"
                    >
                      <FolderOpen aria-hidden="true" className="size-3.5" />
                      <span>{t('code_review.lsp_modal.browse')}</span>
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      data-pact-lsp-custom-args
                      value={customDraft.args}
                      placeholder={t('code_review.lsp_modal.custom_args')}
                      onChange={(e) => setCustomDraft((d) => ({ ...d, args: e.target.value }))}
                      className="h-8 rounded-lg border border-border bg-surface-muted/50 px-2.5 font-mono text-[11px] text-primary outline-none focus:border-focus"
                    />
                    <input
                      type="text"
                      data-pact-lsp-custom-node
                      value={customDraft.nodeExecutablePath}
                      placeholder={t('code_review.lsp_modal.node_placeholder')}
                      onChange={(e) =>
                        setCustomDraft((d) => ({ ...d, nodeExecutablePath: e.target.value }))
                      }
                      className="h-8 rounded-lg border border-border bg-surface-muted/50 px-2.5 font-mono text-[11px] text-primary outline-none focus:border-focus"
                    />
                  </div>
                  <textarea
                    rows={2}
                    value={customDraft.initializationOptions}
                    placeholder={t('code_review.lsp_modal.custom_init_options')}
                    onChange={(e) =>
                      setCustomDraft((d) => ({ ...d, initializationOptions: e.target.value }))
                    }
                    className="w-full rounded-lg border border-border bg-surface-muted/50 px-2.5 py-1.5 font-mono text-[11px] text-primary outline-none focus:border-focus"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3 text-[11px] text-secondary">
                      <select
                        value={customDraft.scope}
                        onChange={(e) =>
                          setCustomDraft((d) => ({
                            ...d,
                            scope: e.target.value === 'project' ? 'project' : 'global',
                          }))
                        }
                        className="h-7 rounded-md border border-border bg-surface px-2 text-[11px] text-primary"
                      >
                        <option value="global">
                          {t('code_review.lsp_modal.custom_scope_global')}
                        </option>
                        <option value="project">
                          {t('code_review.lsp_modal.custom_scope_project')}
                        </option>
                      </select>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={customDraft.trustedWorkspace}
                          onChange={(e) =>
                            setCustomDraft((d) => ({ ...d, trustedWorkspace: e.target.checked }))
                          }
                        />
                        <span>{t('code_review.lsp_modal.trust_workspace')}</span>
                      </label>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setAddingCustom(false)
                          setCustomDraft(EMPTY_CUSTOM_DRAFT)
                        }}
                        className="inline-flex h-7 cursor-pointer items-center rounded-md border border-border px-2.5 text-caption text-secondary hover:bg-row-hover"
                      >
                        {t('code_review.comment.cancel')}
                      </button>
                      <button
                        type="button"
                        data-pact-lsp-custom-save
                        disabled={Boolean(savingId)}
                        onClick={() => void handleSaveCustom()}
                        className="inline-flex h-7 cursor-pointer items-center rounded-md bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:opacity-50"
                      >
                        {t('code_review.lsp_modal.save')}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {customServers.length === 0 ? (
                <p className="rounded-xl border border-border bg-surface px-4 py-6 text-center text-caption text-tertiary">
                  {t('code_review.lsp_modal.custom_empty')}
                </p>
              ) : (
                customServers.map((server) => {
                  const status = statuses.find((s) => s.serverId === server.id)
                  const hs = handshakeState[server.id]
                  return (
                    <div
                      key={server.id}
                      data-pact-lsp-custom-row={server.id}
                      className="rounded-xl border border-border bg-surface p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-primary">{server.displayName}</span>
                            <span className="font-mono text-[11px] text-tertiary">
                              {server.fileExtensions.join(', ')}
                            </span>
                            {status
                              ? (() => {
                                  const customPres = resolveCodeServerPresentation(status, t)
                                  const customProblem =
                                    customPres.kind === 'warning' || customPres.kind === 'failed'
                                  return (
                                    <span
                                      data-pact-lsp-server-phase={status.phase}
                                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                        customProblem
                                          ? 'bg-status-warning-muted text-status-warning-foreground'
                                          : 'bg-surface-muted text-secondary'
                                      }`}
                                    >
                                      {customPres.kind === 'initializing' ? (
                                        <Loader2
                                          aria-hidden="true"
                                          className="size-2.5 animate-spin text-accent"
                                          strokeWidth={2}
                                        />
                                      ) : customPres.kind === 'ready' ? (
                                        <CheckCircle2
                                          aria-hidden="true"
                                          className="size-2.5 text-status-ready"
                                          strokeWidth={2}
                                        />
                                      ) : customProblem ? (
                                        <AlertTriangle
                                          aria-hidden="true"
                                          className="size-2.5"
                                          strokeWidth={2}
                                        />
                                      ) : null}
                                      {customPres.label}
                                    </span>
                                  )
                                })()
                              : null}
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-tertiary">
                            {server.executablePath}
                            {server.args.length ? ` ${server.args.join(' ')}` : ''}
                          </p>
                        </div>
                        {!isRemote ? (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {hs ? (
                              <span
                                data-pact-lsp-handshake-result={hs}
                                className={`text-[11px] ${
                                  hs === 'ok'
                                    ? 'text-status-ready'
                                    : hs === 'failed'
                                      ? 'text-status-danger-foreground'
                                      : 'text-tertiary'
                                }`}
                              >
                                {hs === 'ok'
                                  ? t('code_review.lsp_modal.handshake_ok')
                                  : hs === 'failed'
                                    ? t('code_review.lsp_modal.handshake_failed')
                                    : t('code_review.lsp_modal.rechecking')}
                              </span>
                            ) : null}
                            <button
                              type="button"
                              data-pact-lsp-handshake={server.id}
                              disabled={reprobing}
                              onClick={() => void handleTestHandshake(server.id)}
                              className="inline-flex h-6 cursor-pointer items-center rounded-md border border-border px-2 text-[11px] text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-50"
                            >
                              {t('code_review.lsp_modal.test_handshake')}
                            </button>
                            <button
                              type="button"
                              aria-label={t('code_review.lsp_modal.delete')}
                              data-pact-lsp-delete={server.id}
                              onClick={() =>
                                void onConfigure({
                                  action: 'delete_custom_server',
                                  serverId: server.id,
                                })
                              }
                              className="grid size-6 cursor-pointer place-items-center rounded-md text-tertiary hover:bg-row-hover hover:text-status-danger-foreground"
                            >
                              <Trash2 aria-hidden="true" className="size-3.5" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}
        </div>
      </dialog>
    </div>
  )
}
