import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { resolve as resolvePath } from 'node:path'

import type { PactMcpServerName, SessionPermissionMode } from '@pact/contracts'

import { resolveReadOnlyModeFlags, type AgentShutdownSettlement } from '@pact/agent-runtime'
import {
  MAX_AGENT_OPERATIONS,
  PACT_MCP_SERVER_NAMES,
  nativePermissionRequestSchema,
} from '@pact/contracts'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { OwnedProcessGroup } from '../../owned-process-group'
import { AgentExecutionError, PermissionModeRejectedError } from '../agent-execution-error'
import {
  CodexAppServerConnection,
  type CodexConnectionDiagnostics,
} from '../codex-app-server-connection'
import { codexProcessEnvironment } from '../codex-process-environment'
import {
  exactNativeSessionScope,
  nativeApprovalDisplayFits,
  NativePermissionWait,
  safeNativePermissionText,
} from '../native-permission-wait'
import { codexQuestions, nativeElicitation } from '../native-user-input'
import { codexConnectionCapabilities } from './connection-capabilities'
import {
  awaitAbortable,
  codexFeatureProbeCacheKey,
  CodexFeatureProbeOwner,
  codexFeatureProbeOwners,
  readCachedCodexFeatureProbe,
  resetCodexFeatureProbeCacheForTests,
} from './feature-probe'
import { unsubscribeAndConfirmCodexThreadUnload } from './thread-open'
import {
  CODEX_INITIALIZATION_TIMEOUT_MS,
  CODEX_STOP_COMMANDS,
  CODEX_STOP_DISCOVERY_BYTES,
  CODEX_STOP_IDENTITY_BYTES,
  CODEX_STOP_TIMEOUT_MS,
  CODEX_THREAD_RPC_TIMEOUT_MS,
  IDLE_CONNECTION_TIMEOUT_MS,
  MAX_LOADED_THREAD_BYTES,
  MAX_LOADED_THREADS,
  classifyCodexRpcError,
  codexApprovalActions,
  nativeProfileLines,
  normalizeSandboxPolicy,
  codexSettingsDigest,
  nativeBaselineAllowsNetwork,
  permissionParams,
  profileMatchesSandbox,
  validatedNativeBaseline,
  type CodexNativePermissionBaseline,
  type CodexPermissionProbe,
  type CodexFeatureInventory,
  permissionReadback,
  samePermissionPolicy,
  type ApprovalItem,
  type CodexAdapterRuntime,
  type CodexConnectionManagerPort,
  type CodexLoadedThreadOwner,
  type CodexRelayPermissionInput,
  type CodexRunConfiguration,
  type CodexSettingsBarrier,
  type CodexToolConfig,
  type NativeBackground,
} from './types'

export { resetCodexFeatureProbeCacheForTests }

const MAX_LOADED_THREAD_OWNERS = 512

const MAX_UNCONFIRMED_CLOSING_CONNECTIONS = 2
const CODEX_GRACEFUL_UNSUBSCRIBE_TIMEOUT_MS = 1_000

// Missing config values require a bounded, uncached catalog read. A configured
// effort belongs to the native model only, never to another explicit selection.
export async function resolveCodexModelDefaults(
  connection: CodexAppServerConnection,
  configured: CodexToolConfig['nativeDefaults'],
  requestedModel: string | null,
  signal: AbortSignal,
  timeoutMs = 10_000,
): Promise<{ model: string; effort: string | null | undefined }> {
  signal.throwIfAborted()
  const model = requestedModel ?? configured?.model
  const effort = !requestedModel || requestedModel === configured?.model ? configured?.effort : null
  if (model && effort) return { model, effort }

  let cursor: string | undefined
  let items = 0
  let bytes = 0
  const controller = new AbortController()
  const observed = AbortSignal.any([signal, controller.signal])
  const deadline = setTimeout(() => controller.abort(), Math.min(timeoutMs, 10_000))
  try {
    do {
      observed.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Native catalog cursor pages are ordered.
      const page = await connection.request(
        'model/list',
        { limit: 25, includeHidden: true, ...(cursor ? { cursor } : {}) },
        { timeoutMs, signal: observed },
      )
      observed.throwIfAborted()
      const result = Reflect.get(page, 'result')
      const data = result && typeof result === 'object' ? Reflect.get(result, 'data') : undefined
      const next =
        result && typeof result === 'object' ? Reflect.get(result, 'nextCursor') : undefined
      if (
        Reflect.get(page, 'error') ||
        !Array.isArray(data) ||
        data.length > 25 ||
        (next && !data.length) ||
        (next != null && (typeof next !== 'string' || next.length > 8192 || next === cursor))
      )
        throw new Error('Invalid native defaults catalog page.')
      items += data.length
      bytes += Buffer.byteLength(JSON.stringify(result))
      if (items > 200 || bytes > 256 * 1024)
        throw new Error('Native defaults catalog exceeded its bounded read.')
      for (const entry of data) {
        if (!entry || typeof entry !== 'object') throw new Error('Invalid native model entry.')
        const name = Reflect.get(entry, 'model')
        const id = Reflect.get(entry, 'id')
        if (model ? name !== model && id !== model : Reflect.get(entry, 'isDefault') !== true)
          continue
        const selected = model ?? (typeof name === 'string' && name ? name : id)
        if (typeof selected !== 'string' || !selected)
          throw new Error('Invalid native default model.')
        const listed = Reflect.get(entry, 'defaultReasoningEffort')
        return {
          model: selected,
          effort:
            effort ??
            (typeof listed === 'string' && listed ? listed : listed === null ? null : undefined),
        }
      }
      if (next && items === 200)
        throw new Error('Native defaults catalog exceeded its bounded read.')
      cursor = next ?? undefined
    } while (cursor)
    if (model) return { model, effort: undefined }
    throw new Error('The native default model is unavailable.')
  } finally {
    clearTimeout(deadline)
    controller.abort()
  }
}

export function codexEnvironmentKey(
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  return (
    codexFeatureProbeCacheKey(executable, cwd, env) ??
    createHash('sha256').update(JSON.stringify({ executable, cwd, env })).digest('hex')
  )
}

function configuredReadOnlyNativeNetwork(config: object): boolean | undefined {
  if (Reflect.get(config, 'default_permissions') != null) return undefined
  const mode = Reflect.get(config, 'sandbox_mode')
  if (mode == null || mode === 'read-only') return false
  if (mode === 'danger-full-access') return true
  if (mode !== 'workspace-write') return undefined
  const table = Reflect.get(config, 'sandbox_workspace_write')
  if (table == null) return false
  if (typeof table !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(table)))
    return undefined
  return Reflect.get(table, 'network_access') === true
}

function configuredBaseline(config: object, cwd: string) {
  if (typeof Reflect.get(config, 'approval_policy') !== 'string') return undefined
  const profile: unknown = Reflect.get(config, 'default_permissions') ?? null
  let mode: unknown = Reflect.get(config, 'sandbox_mode')
  if (profile !== null) {
    const builtin =
      profile === ':workspace'
        ? 'workspace-write'
        : profile === ':read-only'
          ? 'read-only'
          : profile === ':danger-full-access'
            ? 'danger-full-access'
            : undefined
    if (!builtin || (mode != null && mode !== builtin)) return undefined
    mode = builtin
  }
  let sandbox: object
  if (mode === 'danger-full-access') sandbox = { type: 'dangerFullAccess' }
  else if (mode === 'read-only') sandbox = { type: 'readOnly', networkAccess: false }
  else if (mode === 'workspace-write') {
    const table = Reflect.get(config, 'sandbox_workspace_write') ?? {}
    if (typeof table !== 'object' || Array.isArray(table)) return undefined
    const roots = Reflect.get(table, 'writable_roots') ?? []
    if (
      !Array.isArray(roots) ||
      !roots.every((root) => typeof root === 'string' && root.length > 0)
    )
      return undefined
    sandbox = {
      type: 'workspaceWrite',
      writableRoots: [...new Set(roots.map((root) => resolvePath(cwd, root)))]
        .filter((root) => root !== resolvePath(cwd))
        .toSorted(),
      networkAccess: Reflect.get(table, 'network_access') ?? false,
      excludeTmpdirEnvVar: Reflect.get(table, 'exclude_tmpdir_env_var') ?? false,
      excludeSlashTmp: Reflect.get(table, 'exclude_slash_tmp') ?? false,
    }
  } else return undefined
  return validatedNativeBaseline(
    Reflect.get(config, 'approval_policy'),
    Reflect.get(config, 'approvals_reviewer'),
    sandbox,
    profile,
  )
}

export function disableCodexMcpServers(names: readonly string[]): Record<string, boolean> {
  const overrides: Record<string, boolean> = {}
  for (const name of names) {
    const key = /^[A-Za-z0-9_-]+$/u.test(name) ? name : JSON.stringify(name)
    overrides[`mcp_servers.${key}.enabled`] = false
  }
  return overrides
}

function checkPermissionDiscovery(signal: AbortSignal): void {
  if (signal.aborted)
    throw new AgentExecutionError(
      'user_stopped',
      'Codex Native permission discovery was cancelled.',
      false,
    )
}

interface NativeDefaultsEntry {
  key: string
  expires: number
  baseline?: CodexNativePermissionBaseline
  readOnlyPolicy?: Pick<CodexNativePermissionBaseline, 'approvalPolicy' | 'approvalsReviewer'> & {
    sandboxPolicy: { type: 'readOnly'; networkAccess: boolean }
  }
  readOnlyProbeThreadId?: string
  probeThreadId?: string
  pending?: {
    readOnly: boolean
    controller: AbortController
    waiters: number
    task: Promise<CodexPermissionProbe>
  }
}

/**
 * Deep connection, process-group, permission-relay, and settings manager for Codex app-server.
 */
export class CodexConnectionManager implements CodexConnectionManagerPort {
  // One active executor/CWD per manager. Never retain the raw configuration.
  private nativeDefaults: NativeDefaultsEntry | undefined
  private readonly closingConnections = new Map<CodexAppServerConnection, Promise<void>>()
  private readonly unconfirmedClosingConnections = new Map<CodexAppServerConnection, Error>()
  private readonly closingOrphanedClosings = new Set<Promise<void>>()
  private readonly connectionLoadedThreads = new WeakMap<
    CodexAppServerConnection,
    readonly string[]
  >()
  private readonly unconfirmedOrphanedClosings = new Map<
    symbol,
    { readonly error: Error; readonly isReleased?: (() => boolean) | undefined }
  >()
  private readonly physicalReleaseWaiters = new Set<() => void>()
  private boundedUnconfirmedProbeTimer?: ReturnType<typeof setInterval> | undefined
  private unconfirmedProbeInFlight = false

  hasPendingPhysicalClosings(): boolean {
    return (
      this.closingConnections.size > 0 ||
      this.unconfirmedClosingConnections.size > 0 ||
      this.closingOrphanedClosings.size > 0 ||
      this.unconfirmedOrphanedClosings.size > 0 ||
      this.runtime.featureProbe !== undefined
    )
  }

  private hasProbeableUnconfirmedClosings(): boolean {
    for (const connection of this.unconfirmedClosingConnections.keys()) {
      if (
        typeof connection.supportsReleaseProbe === 'function'
          ? connection.supportsReleaseProbe()
          : typeof connection.recheckPhysicalRelease === 'function'
      ) {
        return true
      }
    }
    for (const orphan of this.unconfirmedOrphanedClosings.values()) {
      if (typeof orphan.isReleased === 'function') return true
    }
    return false
  }

  private stopBoundedUnconfirmedProbe(): void {
    if (this.boundedUnconfirmedProbeTimer) {
      clearInterval(this.boundedUnconfirmedProbeTimer)
      this.boundedUnconfirmedProbeTimer = undefined
    }
  }

  private updateBoundedUnconfirmedProbe(): void {
    // A failed inspection still owns its reader slot even without a disposal waiter.
    const reader = this.runtime.nativeInspection?.connection
    const shouldProbe =
      (this.physicalReleaseWaiters.size > 0 ||
        (reader && this.unconfirmedClosingConnections.has(reader))) &&
      this.hasProbeableUnconfirmedClosings()
    if (!shouldProbe) {
      this.stopBoundedUnconfirmedProbe()
      return
    }
    if (this.boundedUnconfirmedProbeTimer) return
    this.boundedUnconfirmedProbeTimer = setInterval(() => {
      if (this.unconfirmedProbeInFlight) return
      this.unconfirmedProbeInFlight = true
      void this.reconcileUnconfirmedClosingConnections().finally(() => {
        this.unconfirmedProbeInFlight = false
        this.updateBoundedUnconfirmedProbe()
      })
    }, 50)
    this.boundedUnconfirmedProbeTimer.unref?.()
  }

  private notifyPhysicalReleaseWaiters(): void {
    if (this.hasPendingPhysicalClosings()) {
      this.updateBoundedUnconfirmedProbe()
      return
    }
    this.stopBoundedUnconfirmedProbe()
    for (const wake of this.physicalReleaseWaiters) {
      this.physicalReleaseWaiters.delete(wake)
      wake()
    }
  }

  private sweepUnconfirmedClosings(settling?: Promise<void>[]): void {
    for (const connection of this.unconfirmedClosingConnections.keys()) {
      if (connection.isPhysicallyReleased) {
        this.unconfirmedClosingConnections.delete(connection)
      } else if (
        typeof connection.recheckPhysicalRelease === 'function' &&
        connection.recheckPhysicalRelease()
      ) {
        if (settling && typeof connection.whenPhysicallyReleased === 'function') {
          settling.push(
            connection.whenPhysicallyReleased().then(() => {
              this.unconfirmedClosingConnections.delete(connection)
              return undefined
            }),
          )
        } else if (
          connection.isPhysicallyReleased ||
          typeof connection.whenPhysicallyReleased !== 'function'
        ) {
          this.unconfirmedClosingConnections.delete(connection)
        }
      }
    }
    for (const [key, orphan] of this.unconfirmedOrphanedClosings.entries()) {
      try {
        if (orphan.isReleased?.()) this.unconfirmedOrphanedClosings.delete(key)
      } catch {
        // Keep unconfirmed until release can be positively observed.
      }
    }
  }

  whenUnconfirmedClosingsReleased(): Promise<void> | undefined {
    this.sweepUnconfirmedClosings()
    if (!this.hasPendingPhysicalClosings()) {
      this.stopBoundedUnconfirmedProbe()
      return undefined
    }
    return new Promise<void>((resolve) => {
      this.physicalReleaseWaiters.add(resolve)
      this.updateBoundedUnconfirmedProbe()
    })
  }
  private handshake?:
    | {
        connection: CodexAppServerConnection
        task: Promise<void>
        controller: AbortController
        physicalCompletion: Promise<unknown>
        waiters: Set<PromiseWithResolvers<void>>
      }
    | undefined

  constructor(private readonly runtime: CodexAdapterRuntime) {}

  rememberThreadOwner(threadId: string, owner: CodexLoadedThreadOwner): void {
    this.runtime.loadedThreadOwners.delete(threadId)
    this.runtime.loadedThreadOwners.set(threadId, owner)
    while (this.runtime.loadedThreadOwners.size > MAX_LOADED_THREAD_OWNERS) {
      const oldest = this.runtime.loadedThreadOwners.keys().next().value
      if (!oldest) break
      this.runtime.loadedThreadOwners.delete(oldest)
      this.runtime.loadedThreadOwnersEvicted = true
    }
  }

  rememberThread(threadId: string, configuration?: CodexRunConfiguration): void {
    const value = configuration ?? this.runtime.loadedThreadConfigurations.get(threadId)
    this.runtime.loadedThreadIds.delete(threadId)
    this.runtime.loadedThreadConfigurations.delete(threadId)
    if (
      Buffer.byteLength(JSON.stringify({ threadId, configuration: value }), 'utf8') >
      MAX_LOADED_THREAD_BYTES
    )
      return
    this.runtime.loadedThreadIds.add(threadId)
    if (value) this.runtime.loadedThreadConfigurations.set(threadId, value)
    while (this.runtime.loadedThreadIds.size > MAX_LOADED_THREADS) {
      const oldest = this.runtime.loadedThreadIds.values().next().value
      if (!oldest) break
      this.runtime.loadedThreadIds.delete(oldest)
      this.runtime.loadedThreadConfigurations.delete(oldest)
    }
  }

  diagnostics(): CodexConnectionDiagnostics {
    return (
      this.runtime.connection?.diagnostics() ?? {
        pendingRequests: 0,
        pendingPhysicalRequests: 0,
        queuedMessages: 0,
        queuedInboundBytes: 0,
        queuedOutboundFrames: 0,
        queuedOutboundBytes: 0,
        waitingForNotification: false,
        stdoutPaused: false,
        open: false,
      }
    )
  }

  async closeAdapter(shutdown?: AgentShutdownSettlement): Promise<void> {
    let failure: { error: unknown } | undefined
    const attempt = async (work: () => void | Promise<unknown>): Promise<void> => {
      try {
        await work()
      } catch (error) {
        failure ??= { error }
      }
    }
    this.runtime.skillCatalogChanged = undefined
    this.runtime.nativeCheck.cancel()
    const reader = this.runtime.nativeInspection
    reader?.controller.abort()
    const probe = this.runtime.featureProbe
    probe?.stop()
    this.runtime.connectionStarting?.controller.abort()
    this.handshake?.controller.abort()
    let foregroundClosing: Promise<void> | undefined
    if (shutdown) {
      if (shutdown.foregroundSettlement) await attempt(() => shutdown.foregroundSettlement!)
      this.runtime.disposed = true
      const foreground = this.runtime.connection
      if (foreground) {
        this.detachConnection(foreground)
        foregroundClosing = this.closeConnection(foreground, new Error('Codex connection closed.'))
        // Physical closing starts at proof/cutoff, independently of reader/probe cleanup.
        void foregroundClosing.catch(() => undefined)
      }
    } else this.runtime.disposed = true
    await probe?.task.catch(() => undefined)
    await this.runtime.connectionStarting?.task.catch(() => undefined)
    await this.handshake?.task.catch(() => undefined)
    if (reader) {
      await reader.task.catch(() => undefined)
      await attempt(async () => {
        if (
          reader.connection &&
          !reader.connection.isPhysicallyReleased &&
          reader.connection.recheckPhysicalRelease()
        ) {
          await reader.connection.whenPhysicallyReleased()
        }
        if (!reader.connection?.isPhysicallyReleased) await reader.closing
      })
    }
    this.runtime.terminalEvidence.clear()
    this.runtime.ephemeralTerminalRunIds.clear()
    this.runtime.evidenceCacheWork.release()
    await attempt(() => this.runtime.nativeForkFiles.dispose())
    for (const owner of this.runtime.nativeForkOwners.values()) owner.release()
    this.runtime.nativeForkOwners.clear()
    clearTimeout(this.runtime.idleTimer)
    this.runtime.idleTimer = undefined
    const connection = this.runtime.connection
    if (connection) this.detachConnection(connection)
    const closings = new Set<Promise<void>>([
      ...this.closingConnections.values(),
      ...this.closingOrphanedClosings,
    ])
    if (connection) {
      closings.add(this.closeConnection(connection, new Error('Codex connection closed.')))
    } else if (foregroundClosing) {
      closings.add(foregroundClosing)
    }
    for (const closing of closings) {
      // oxlint-disable-next-line no-await-in-loop -- Drain every closing process owner while preserving the first failure.
      await attempt(() => closing)
    }
    await this.reconcileUnconfirmedClosingConnections()
    if (!failure) {
      const remainingConnectionError = this.unconfirmedClosingConnections.values().next().value
      if (remainingConnectionError) failure = { error: remainingConnectionError }
      else {
        const remainingOrphan = this.unconfirmedOrphanedClosings.values().next().value
        if (remainingOrphan) failure = { error: remainingOrphan.error }
      }
    }
    for (const background of this.runtime.nativeBackground) {
      background.unknown = true
      this.runtime.settleNativeBackground(background)
    }
    await attempt(() => this.runtime.peerToolServer.dispose())
    if (this.runtime.featureProbe)
      failure ??= {
        error: new AgentExecutionError(
          'runtime_incompatible',
          'The Codex capability probe did not confirm process exit.',
          false,
        ),
      }
    if (!failure) await attempt(() => this.runtime.nativeCheck.join())
    if (failure) throw failure.error
  }

  async relayPermission(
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
  ): Promise<void> {
    const id = Reflect.get(request, 'id')
    if (
      (typeof id !== 'string' && typeof id !== 'number') ||
      String(id).length > 1024 ||
      method.length > 256
    )
      return
    const nativeThread = Reflect.get(params, 'threadId') ?? Reflect.get(params, 'conversationId')
    const nativeTurn = Reflect.get(params, 'turnId')
    if (nativeThread !== threadId || (nativeTurn != null && nativeTurn !== turnId)) {
      await connection.respondError(id, 'This native request does not belong to the bound Turn.')
      return
    }
    const key = `${method}:${id}`
    if (handled.has(key)) return
    if (handled.size >= 1024) {
      await connection.respondError(id, 'The native request identity budget was exceeded.')
      return
    }
    handled.add(key)
    if (method === 'item/tool/requestUserInput' || method === 'mcpServer/elicitation/request') {
      if (
        input.readOnly &&
        (input.allowInteractiveQuestions === false ||
          (input.allowInteractiveQuestions !== true && !input.promptEnvelope?.collaboration))
      ) {
        await connection.respondError(
          id,
          'Interactive user questions and MCP elicitations are disabled during read-only specialist turns.',
        )
        return
      }
      const endWait = connection.beginPermissionWait()
      try {
        const question =
          method === 'item/tool/requestUserInput' ? codexQuestions({ ...params }) : undefined
        const userRequest = question?.request ?? nativeElicitation({ ...params }, 'Codex')
        const result = input.requestUserInput
          ? await NativePermissionWait.decision(
              input.requestUserInput(
                { ...userRequest, ...(threadId ? { nativeSessionId: threadId } : {}) },
                signal,
              ),
              signal,
            )
          : await Promise.reject(
              new Error('The native input request has no current user response handler.'),
            )
        if (signal.aborted) return
        if (question) {
          await connection.respond(id, {
            answers:
              result.action === 'accept' && result.values ? question.answers(result.values) : {},
          })
        } else {
          if (result.action === 'accept' && userRequest.kind === 'form' && !result.values)
            throw new Error('No submitted native form values were supplied.')
          await connection.respond(id, {
            action: result.action,
            ...(result.action === 'accept' && userRequest.kind === 'form'
              ? { content: result.values ?? {} }
              : {}),
          })
        }
      } catch (error) {
        await connection.respondError(
          id,
          error instanceof Error
            ? error.message
            : 'This native input request could not be displayed safely.',
        )
      } finally {
        endWait()
      }
      return
    }
    const modern = [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
    ].includes(method)
    const legacy = ['execCommandApproval', 'applyPatchApproval'].includes(method)
    const permissions = method === 'item/permissions/requestApproval'
    if (!modern && !legacy && !permissions) {
      await connection.respondError(
        id,
        'Pact does not yet have the native interaction UI required for this request. Native configuration was not changed.',
      )
      return
    }
    const { strictFrozenReadOnly, roleReadOnly } = resolveReadOnlyModeFlags(input)
    if (strictFrozenReadOnly) {
      await connection.respondError(
        id,
        'This turn is physically read-only. Workspace edits, shell commands, and permission escalations are denied.',
      )
      return
    }
    const fileApproval = method.includes('fileChange') || method === 'applyPatchApproval'
    if (roleReadOnly && fileApproval) {
      await connection.respondError(
        id,
        'Direct repository file edits are disabled for this read-only role.',
      )
      return
    }
    if (roleReadOnly) {
      const context = Reflect.get(params, 'networkApprovalContext')
      if (
        !permissions &&
        (method !== 'item/commandExecution/requestApproval' ||
          !context ||
          typeof context !== 'object' ||
          Array.isArray(context) ||
          typeof context.host !== 'string' ||
          !context.host.trim() ||
          Reflect.get(params, 'kind') === 'writeStdin' ||
          ['additionalPermissions', 'permissions', 'fileSystem', 'grantRoot', 'fileChanges'].some(
            (field) => Reflect.get(params, field) != null,
          ))
      ) {
        await connection.respondError(
          id,
          'Command escalations outside the read-only sandbox are disabled for this read-only role.',
        )
        return
      }
      const requestedProfile = Reflect.get(
        params,
        permissions ? 'permissions' : 'additionalPermissions',
      )
      if (permissions || requestedProfile != null) {
        const parsedLines =
          requestedProfile != null ? nativeProfileLines(requestedProfile) : undefined
        const files: unknown =
          requestedProfile && typeof requestedProfile === 'object'
            ? Reflect.get(requestedProfile, 'fileSystem')
            : undefined
        const writeList: unknown =
          files && typeof files === 'object' ? Reflect.get(files, 'write') : undefined
        const fileEntries: unknown =
          files && typeof files === 'object' ? Reflect.get(files, 'entries') : undefined
        const requestsFileWrite =
          !parsedLines ||
          (Array.isArray(writeList) && writeList.length > 0) ||
          (Array.isArray(fileEntries) &&
            fileEntries.some((entry) => {
              if (!entry || typeof entry !== 'object') return true
              const access = String(Reflect.get(entry, 'access') ?? '').toLowerCase()
              return access !== 'read' && access !== 'deny'
            }))
        if (requestsFileWrite) {
          await connection.respondError(
            id,
            'Filesystem write permission escalations are disabled for this read-only role.',
          )
          return
        }
      }
    }
    if (input.permissionMode === 'full') {
      await connection.respondError(
        id,
        'This operation was blocked by native policy or this task’s scope. Full access does not grant additional permissions, and no tool approval was requested.',
      )
      return
    }
    const network = Reflect.get(params, 'networkApprovalContext')
    const stdin = Reflect.get(params, 'kind') === 'writeStdin'
    const title = fileApproval
      ? 'Codex wants to apply file changes'
      : permissions
        ? 'Codex requests additional native permissions'
        : network
          ? 'Codex requests network access'
          : stdin
            ? 'Codex wants to send terminal input'
            : 'Codex wants to run a command'
    const reason = Reflect.get(params, 'reason')
    const command = Reflect.get(params, 'command')
    const itemId = Reflect.get(params, 'itemId') ?? Reflect.get(params, 'callId')
    if (typeof itemId !== 'string' || !itemId || itemId.length > 1024) {
      await connection.respondError(id, 'The native request did not provide its tool identity.')
      return
    }
    const item = items.get(JSON.stringify([threadId, turnId, itemId]))
    const nativeCommand =
      typeof command === 'string'
        ? command
        : Array.isArray(command) && command.every((part) => typeof part === 'string')
          ? command.map((part) => JSON.stringify(part)).join(' ')
          : stdin
            ? undefined
            : item?.command
    const cwd = Reflect.get(params, 'cwd')
    const legacyFiles = Reflect.get(params, 'fileChanges')
    let paths = item?.paths ?? []
    let targetsComplete = item?.complete === true
    if (legacyFiles && typeof legacyFiles === 'object') {
      const entries = Object.entries(legacyFiles)
      targetsComplete = entries.length > 0 && entries.length <= 256
      paths = []
      if (targetsComplete)
        for (const [path, value] of entries) {
          if (
            !value ||
            typeof value !== 'object' ||
            !['add', 'delete', 'update'].includes(String(Reflect.get(value, 'type')))
          ) {
            targetsComplete = false
            break
          }
          const destination =
            value && typeof value === 'object' ? Reflect.get(value, 'move_path') : undefined
          if (
            !path ||
            path.length > 4096 ||
            (destination != null &&
              (typeof destination !== 'string' || !destination || destination.length > 4096))
          ) {
            targetsComplete = false
            break
          }
          paths.push(path)
          if (typeof destination === 'string') paths.push(destination)
        }
      paths = targetsComplete ? [...new Set(paths)] : []
    }
    const profile = Reflect.get(params, permissions ? 'permissions' : 'additionalPermissions')
    const profileLines = profile != null ? nativeProfileLines(profile) : []
    if (!profileLines) {
      await connection.respondError(
        id,
        'The native permission profile could not be displayed completely. It was not approved.',
      )
      return
    }
    if (
      network != null &&
      (typeof network !== 'object' ||
        typeof Reflect.get(network, 'host') !== 'string' ||
        !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(Reflect.get(network, 'protocol')) ||
        Object.keys(network).some((field) => !['host', 'protocol'].includes(field)))
    ) {
      await connection.respondError(
        id,
        'The native network target or protocol cannot be displayed completely. No approval response was sent.',
      )
      return
    }
    const scope = permissions
      ? profileLines && exactNativeSessionScope(profileLines)
      : fileApproval && targetsComplete
        ? exactNativeSessionScope(paths.map((path) => `File changes: ${path}`))
        : network && typeof network === 'object'
          ? exactNativeSessionScope([
              `Host: ${Reflect.get(network, 'host')}`,
              `Protocol: ${Reflect.get(network, 'protocol')}`,
            ])
          : nativeCommand
            ? exactNativeSessionScope([
                `${stdin ? 'Terminal input' : 'Command'}: ${nativeCommand}`,
                ...(profileLines ?? []),
              ])
            : undefined
    const grantRoot = Reflect.get(params, 'grantRoot')
    let detailSource = [
      nativeCommand
        ? `${stdin ? 'Terminal input (native preview)' : 'Command'}: ${nativeCommand}`
        : undefined,
      network && typeof network === 'object'
        ? `Network host: ${Reflect.get(network, 'host')}\nProtocol: ${Reflect.get(network, 'protocol')}`
        : undefined,
      typeof cwd === 'string'
        ? `Working directory: ${cwd}`
        : item?.cwd
          ? `Working directory: ${item.cwd}`
          : undefined,
      ...paths.map((path) => `File: ${path}`),
      ...(profileLines ?? ['Native permission profile could not be displayed completely.']),
      typeof reason === 'string' ? `Reason: ${reason}` : undefined,
      typeof grantRoot === 'string'
        ? `Requested write root: ${grantRoot}\nThis native root grant has unconfirmed scope semantics. Pact cannot safely offer an approval for it.`
        : undefined,
      fileApproval && !paths.length
        ? 'The complete native file target list is unavailable. Approval is disabled.'
        : undefined,
      stdin && !nativeCommand
        ? 'The native request did not provide the terminal input to approve.'
        : undefined,
    ]
      .filter(Boolean)
      .join('\n')
    const displayComplete = nativeApprovalDisplayFits(detailSource)
    if (!displayComplete)
      detailSource =
        'The complete native approval targets exceed the display budget. Approval is disabled; you may decline or cancel this native request.'
    const detail = safeNativePermissionText(detailSource)
    let offered: ReturnType<typeof codexApprovalActions>
    try {
      offered = codexApprovalActions(
        params,
        permissions ? 'permissions' : fileApproval ? 'file' : 'command',
        legacy,
        scope,
        displayComplete &&
          (fileApproval
            ? targetsComplete
            : permissions ||
              Boolean(network) ||
              (nativeCommand != null && (typeof cwd === 'string' || item?.cwd != null))),
      )
      nativePermissionRequestSchema.parse({
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        title,
        detail,
        actions: offered.actions,
      })
    } catch {
      await connection.respondError(
        id,
        'This native approval action or its complete scope cannot be displayed safely. No approval response was sent.',
      )
      return
    }
    const endWait = connection.beginPermissionWait()
    let decision: string
    try {
      decision = input.requestPermission
        ? await NativePermissionWait.decision(
            input.requestPermission({ title, detail, actions: offered.actions }, signal),
            signal,
          )
        : await Promise.reject(
            new Error('The native permission request has no current user response handler.'),
          )
    } catch {
      await connection.respondError(
        id,
        'The native permission request did not receive a current user decision.',
      )
      return
    } finally {
      endWait()
    }
    if (signal.aborted) return
    const response = offered.responses.get(decision)
    if (!response) {
      await connection.respondError(id, 'No current native approval action was selected.')
      return
    }
    await connection.respond(id, response)
  }

  async ensureConnection(cwd: string, signal?: AbortSignal): Promise<CodexAppServerConnection> {
    if (this.runtime.disposed || this.runtime.disposal)
      throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
    if (signal?.aborted)
      throw new AgentExecutionError('user_stopped', 'Codex startup was cancelled.', false)
    if (this.handshake?.controller.signal.aborted) {
      await awaitAbortable(
        this.handshake.task.catch(() => undefined),
        signal,
      )
      if (this.runtime.disposed || this.runtime.disposal)
        throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
    }
    const storageRoot = resolvePath(
      cwd,
      this.runtime.nativeReadOptions.storageRoot ??
        process.env['CODEX_HOME'] ??
        resolvePath(homedir(), '.codex'),
    )
    const env = codexProcessEnvironment(storageRoot)
    // A bounded digest is retained, never the environment or its credential values.
    const key = codexEnvironmentKey(this.runtime.executablePath, cwd, env)
    if (
      this.runtime.connection?.isOpen &&
      this.runtime.processCwd === cwd &&
      this.runtime.processEnvironmentKey === key
    ) {
      return this.runtime.connection
    }
    let starting = this.runtime.connectionStarting
    if (starting?.controller.signal.aborted) {
      // Never attach a fresh independent request to an already-cancelled startup generation.
      await awaitAbortable(
        starting.task.catch(() => undefined),
        signal,
      )
      if (this.runtime.disposed || this.runtime.disposal)
        throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
      if (signal?.aborted)
        throw new AgentExecutionError('user_stopped', 'Codex startup was cancelled.', false)
      if (
        this.runtime.connection?.isOpen &&
        this.runtime.processCwd === cwd &&
        this.runtime.processEnvironmentKey === key
      ) {
        return this.runtime.connection
      }
      starting = this.runtime.connectionStarting
    }
    if (starting) {
      if (starting.controller.signal.aborted) {
        throw new AgentExecutionError(
          'runtime_incompatible',
          'Previous Codex startup is still shutting down. Try again.',
          true,
        )
      }
      if (starting.key !== key) {
        throw new AgentExecutionError(
          'runtime_incompatible',
          'Codex is already starting with another native configuration. No new process was started.',
          false,
        )
      }
    } else {
      const controller = new AbortController()
      const waiters = new Set<symbol>()
      const created = {
        key,
        waiters,
        controller,
        task: this.openConnection(cwd, storageRoot, env, key, controller.signal).finally(() => {
          if (this.runtime.connectionStarting === created)
            this.runtime.connectionStarting = undefined
        }),
      }
      void created.task.catch(() => undefined)
      this.runtime.connectionStarting = created
      starting = created
    }
    const waiter = Symbol('codex-connection-waiter')
    starting.waiters.add(waiter)
    if (!signal) {
      try {
        return await starting.task
      } finally {
        starting.waiters.delete(waiter)
      }
    }
    return await new Promise<CodexAppServerConnection>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort)
        starting.waiters.delete(waiter)
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        if (starting.waiters.size === 0) starting.controller.abort()
        reject(new AgentExecutionError('user_stopped', 'Codex startup was cancelled.', false))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void starting.task.then(
        (connection) => {
          if (settled) return undefined
          settled = true
          cleanup()
          resolve(connection)
          return undefined
        },
        (error) => {
          if (settled) return undefined
          settled = true
          cleanup()
          reject(error)
          return undefined
        },
      )
    })
  }

  private async openConnection(
    cwd: string,
    storageRoot: string,
    env: NodeJS.ProcessEnv,
    environmentKey: string,
    signal: AbortSignal,
  ): Promise<CodexAppServerConnection> {
    if (this.runtime.connection?.isOpen && this.runtime.hasActiveBackgroundWork())
      throw new AgentExecutionError(
        'runtime_incompatible',
        'The native Codex connection still owns background work in its current directory.',
        false,
      )
    const previous = this.runtime.connection
    if (previous) {
      this.detachConnection(previous)
      try {
        await this.closeConnection(previous, new Error('Codex connection replaced.'))
      } catch {
        // Quarantined in unconfirmedClosingConnections when physical release is still pending.
      }
    }
    if (this.closingConnections.size > 0) {
      // A draining reader owns its own slot and must not stall a replacement executor.
      const readerClose = this.runtime.nativeInspection?.closing
      await Promise.allSettled(
        [...this.closingConnections.values()].filter((task) => task !== readerClose),
      )
    }
    await this.reconcileUnconfirmedClosingConnections()
    if (this.unconfirmedClosingConnections.size >= MAX_UNCONFIRMED_CLOSING_CONNECTIONS) {
      throw new AgentExecutionError(
        'agent_process_crash',
        'Previous Codex processes are still shutting down. Try again shortly.',
        true,
      )
    }
    if (this.runtime.disposed)
      throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
    if (signal?.aborted)
      throw new AgentExecutionError('user_stopped', 'Codex startup was cancelled.', false)
    this.runtime.processStorageRoot = storageRoot
    const owned = this.runtime.processFactory
      ? await this.injectedProcess(cwd)
      : await this.startProcess(cwd, this.runtime.processStorageRoot, env, signal)
    if (this.runtime.disposed) {
      if (!owned.close) {
        const tempConnection = new CodexAppServerConnection(
          owned.child,
          undefined,
          undefined,
          this.runtime.ipcTraffic,
        )
        if (this.runtime.shutdownDeadlineAt !== undefined)
          tempConnection.capShutdownDeadline(this.runtime.shutdownDeadlineAt)
        await this.closeConnection(
          tempConnection,
          new Error('Injected Codex process arrived during disposal.'),
        )
        throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
      }
      const orphanKey = Symbol('codex-disposed-process')
      let closing!: Promise<void>
      closing = Promise.resolve()
        .then(() => owned.close!(this.runtime.shutdownDeadlineAt))
        .catch((closeFailure: unknown) => {
          const err = closeFailure instanceof Error ? closeFailure : new Error(String(closeFailure))
          if (!owned.isReleased?.()) {
            this.unconfirmedOrphanedClosings.set(orphanKey, {
              error: err,
              isReleased: owned.isReleased,
            })
            if (owned.whenReleased) {
              void Promise.resolve(owned.whenReleased()).then(
                () => {
                  this.unconfirmedOrphanedClosings.delete(orphanKey)
                  this.notifyPhysicalReleaseWaiters()
                  return undefined
                },
                () => undefined,
              )
            }
            this.updateBoundedUnconfirmedProbe()
          }
          throw err
        })
        .finally(() => {
          this.closingOrphanedClosings.delete(closing)
          this.notifyPhysicalReleaseWaiters()
        })
      this.closingOrphanedClosings.add(closing)
      void closing.catch(() => undefined)
      await closing
      throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
    }
    const child = owned.child
    this.runtime.connectionProcess = child
    const connection = new CodexAppServerConnection(
      child,
      () => {
        this.detachConnection(connection)
        void this.closeConnection(connection, new Error('Codex connection closed.')).catch(
          () => undefined,
        )
      },
      owned.close,
      this.runtime.ipcTraffic,
      () => !this.runtime.disposed,
      undefined,
      (requestSignal, physicalCompletion) =>
        this.runtime.nativeCheck.observeRequest(requestSignal, physicalCompletion),
      owned.isReleased || owned.whenReleased
        ? {
            isReleased: owned.isReleased,
            whenReleased: owned.whenReleased,
            needsReleaseProbe: owned.needsReleaseProbe,
          }
        : undefined,
    )
    connection.setSkillChangeListener(() => this.runtime.skillCatalogChanged?.())
    this.runtime.connection = connection
    this.runtime.latestExecutorId = connection.executorId
    this.runtime.processCwd = cwd
    this.runtime.processEnvironmentKey = environmentKey
    this.runtime.initialized = false
    this.runtime.capabilities = undefined
    this.runtime.peerToolServer.setCodexNativeTurnRootSupported(false)
    this.runtime.retiredNativeTurns.clear()
    this.runtime.retiredNativeChildren.clear()
    this.nativeDefaults = undefined
    this.runtime.loadedThreadIds.clear()
    this.runtime.loadedThreadConfigurations.clear()
    this.runtime.loadedThreadOwners.clear()
    this.runtime.loadedThreadOwnersEvicted = false
    return connection
  }

  async resolveTurnSpeed(
    connection: CodexAppServerConnection,
    speed: 'native' | 'standard' | 'fast',
    model: string | undefined,
    signal: AbortSignal,
    acceptanceDeadline: number,
  ): Promise<{ serviceTier?: 'default' | 'priority'; detail?: string }> {
    if (speed === 'native') return {}
    if (this.runtime.capabilities?.turnSpeedOverride !== 'supported')
      return {
        detail:
          'This Codex version cannot safely override speed for one execution. Native speed is unchanged; update Codex to select Standard or Fast.',
      }
    if (speed === 'standard') return { serviceTier: 'default' }
    if (!model)
      return {
        serviceTier: 'default',
        detail:
          'The native model could not be confirmed for Fast. Continuing at standard speed with the same model and effort.',
      }
    const controller = new AbortController()
    const observed = AbortSignal.any([signal, controller.signal])
    const timeout = setTimeout(
      () => controller.abort(),
      Math.max(1, Math.min(10_000, acceptanceDeadline - Date.now())),
    )
    let cursor: string | undefined
    let items = 0
    let bytes = 0
    try {
      do {
        // Uncached ordered pages, owned by this Run's existing connection. The
        // catalog is capability evidence, never proof of provider entitlement.
        // oxlint-disable-next-line no-await-in-loop
        const page = await connection.request(
          'model/list',
          { limit: 25, includeHidden: true, ...(cursor ? { cursor } : {}) },
          { timeoutMs: Math.max(1, acceptanceDeadline - Date.now()), signal: observed },
        )
        const result = Reflect.get(page, 'result')
        const data = result && typeof result === 'object' ? Reflect.get(result, 'data') : null
        const next = result && typeof result === 'object' ? Reflect.get(result, 'nextCursor') : null
        if (
          Reflect.get(page, 'error') ||
          !Array.isArray(data) ||
          data.length > 25 ||
          (next != null && (typeof next !== 'string' || next.length > 8192 || next === cursor))
        )
          throw new Error('Codex did not provide a bounded service-tier catalog.')
        for (const entry of data) {
          bytes += Buffer.byteLength(JSON.stringify(entry))
          if (++items > 200 || bytes > 256 * 1024 || !entry || typeof entry !== 'object')
            throw new Error('Codex service-tier catalog exceeded its bounded read.')
          if (Reflect.get(entry, 'model') !== model && Reflect.get(entry, 'id') !== model) continue
          const tiers = Reflect.get(entry, 'serviceTiers')
          const supported =
            Array.isArray(tiers) &&
            tiers.length <= 16 &&
            tiers.some(
              (tier) =>
                tier &&
                typeof tier === 'object' &&
                Reflect.get(tier, 'id') === 'priority' &&
                Reflect.get(tier, 'name') === 'Fast',
            )
          return supported
            ? { serviceTier: 'priority' }
            : {
                serviceTier: 'default',
                detail:
                  'This model does not advertise a native Fast service tier. Continuing at standard speed with the same model and effort.',
              }
        }
        cursor = next ?? undefined
      } while (cursor)
      return {
        serviceTier: 'default',
        detail:
          'The native model catalog could not confirm Fast compatibility. Continuing at standard speed.',
      }
    } catch {
      signal.throwIfAborted()
      return {
        serviceTier: 'default',
        detail:
          'Native Fast availability could not be checked before dispatch. Continuing at standard speed.',
      }
    } finally {
      clearTimeout(timeout)
      controller.abort()
    }
  }

  async initializeConnection(
    connection: CodexAppServerConnection,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.runtime.connection !== connection || !connection.isOpen)
      throw new AgentExecutionError(
        'agent_process_crash',
        'Codex connection retired before initialization.',
        false,
      )
    if (this.runtime.initialized) return
    signal.throwIfAborted()
    // Bind the Run executor before starting initialization. Skill discovery and
    // other callers join only the handshake belonging to this physical actor.
    let pending = this.handshake
    if (!pending || pending.connection !== connection) {
      const controller = new AbortController()
      const request = connection.requestOwned(
        'initialize',
        {
          clientInfo: { name: 'pact', title: 'Pact', version: '0.0.0' },
          capabilities: { experimentalApi: true },
        },
        { timeoutMs: CODEX_INITIALIZATION_TIMEOUT_MS, signal: controller.signal },
      )
      const waiters = new Set<PromiseWithResolvers<void>>()
      const task = this.performHandshake(connection, controller.signal, request.result).finally(
        () => {
          if (this.handshake?.connection === connection) this.handshake = undefined
        },
      )
      pending = {
        connection,
        task,
        controller,
        waiters,
        physicalCompletion: request.physicalCompletion,
      }
      this.handshake = pending
      // One completion handler per connection. Cancelled callers can leave the
      // set immediately instead of accumulating reactions until the RPC ends.
      void task.then(
        () => {
          for (const waiter of waiters) waiter.resolve()
          return undefined
        },
        (error: unknown) => {
          for (const waiter of waiters) waiter.reject(error)
          return undefined
        },
      )
    }
    if (pending.waiters.size >= MAX_AGENT_OPERATIONS)
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Codex initialization capacity is full. Nothing was sent.',
        true,
      )
    // Native checks retain ownership through physical settlement, including
    // when the logical RPC deadline expires and actor shutdown is unconfirmed.
    this.runtime.nativeCheck.observeRequest(signal, pending.physicalCompletion)
    const waiter = Promise.withResolvers<void>()
    pending.waiters.add(waiter)
    const cancel = () =>
      waiter.reject(
        new AgentExecutionError('user_stopped', 'Codex initialization was cancelled.', false),
      )
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    try {
      await waiter.promise
    } finally {
      signal.removeEventListener('abort', cancel)
      pending.waiters.delete(waiter)
      if (pending.waiters.size === 0 && signal.aborted && !this.runtime.initialized)
        pending.controller.abort()
    }
  }

  private async performHandshake(
    connection: CodexAppServerConnection,
    signal: AbortSignal,
    reply: Promise<object>,
  ): Promise<void> {
    try {
      const response = await reply
      const result: unknown = Reflect.get(response, 'result')
      if (
        Reflect.has(response, 'error') ||
        !result ||
        typeof result !== 'object' ||
        Array.isArray(result)
      ) {
        throw new AgentExecutionError('runtime_incompatible', 'Codex initialization failed.', false)
      }
      if (signal.aborted || this.runtime.disposed || this.runtime.connection !== connection)
        throw new AgentExecutionError(
          'agent_process_crash',
          'Codex initialization was cancelled before acknowledgement.',
          false,
        )
      await connection.notify('initialized', {}, { signal })
      if (
        signal.aborted ||
        this.runtime.disposed ||
        this.runtime.connection !== connection ||
        !connection.isOpen
      )
        throw new AgentExecutionError(
          'agent_process_crash',
          'Codex connection retired during initialization.',
          false,
        )
      const features = codexConnectionCapabilities(Reflect.get(result, 'userAgent'))
      this.runtime.capabilities = features
      this.runtime.peerToolServer.setCodexNativeTurnRootSupported(
        features.nativeTurnIdentity === 'supported',
      )
      this.runtime.initialized = true
      if (features.identityEvidence !== 'verified_version') {
        recordDiagnostic({
          operation: 'readiness',
          phase: 'ready',
          level: 'info',
          agentId: 'codex',
          nativeMethod: 'initialize',
          delegationStage: 'admit',
          delegationReason:
            features.identityEvidence === 'unverified_version'
              ? 'codex_unverified_version'
              : 'codex_unrecognized_actor',
          ...(features.version ? { cliVersion: features.version } : {}),
        })
      }
    } catch (error) {
      // A cancelled acknowledgement cannot leave a half-initialized actor reusable.
      await this.closeConnection(
        connection,
        error instanceof Error ? error : new Error('Codex initialization acknowledgement failed.'),
      )
      throw error
    }
  }

  detachConnection(connection: CodexAppServerConnection): void {
    if (this.runtime.connection !== connection) return
    if (this.runtime.loadedThreadIds.size > 0) {
      this.connectionLoadedThreads.set(connection, [...this.runtime.loadedThreadIds])
    }
    if (this.handshake?.connection === connection) this.handshake.controller.abort()
    this.runtime.connection = undefined
    this.runtime.connectionProcess = undefined
    this.runtime.processStorageRoot = undefined
    this.runtime.processCwd = undefined
    this.runtime.processEnvironmentKey = undefined
    this.runtime.initialized = false
    this.runtime.capabilities = undefined
    this.runtime.peerToolServer.setCodexNativeTurnRootSupported(false)
    this.nativeDefaults = undefined
    this.runtime.loadedThreadIds.clear()
    this.runtime.loadedThreadConfigurations.clear()
    this.runtime.loadedThreadOwners.clear()
    this.runtime.loadedThreadOwnersEvicted = false
    for (const background of this.runtime.nativeBackground) {
      if (background.connection !== connection) continue
      background.unknown = true
      if (!background.rootTerminal && !background.rootNotStarted && background.primaryThreadId)
        background.input.host?.lifecycle?.recordNativeEvidence?.({
          kind: 'no_evidence',
          identity: this.runtime.runIdentity(
            background.input,
            background.primaryThreadId,
            background.primaryTurnId,
          ),
          reason: 'The native executor connection closed without a matching terminal receipt.',
        })
      background.release?.()
      this.runtime.settleNativeBackground(background)
    }
  }

  private async reconcileUnconfirmedClosingConnections(): Promise<void> {
    const settling: Promise<void>[] = []
    this.sweepUnconfirmedClosings(settling)
    if (settling.length > 0) await Promise.allSettled(settling)
    this.notifyPhysicalReleaseWaiters()
  }

  async releaseIdleLoadedThread(threadId: string, signal: AbortSignal): Promise<boolean> {
    if (
      this.runtime.disposed ||
      this.runtime.running ||
      this.runtime.hasActiveBackgroundWork() ||
      !this.runtime.connection?.isOpen ||
      !this.runtime.loadedThreadIds.has(threadId) ||
      signal.aborted
    ) {
      return false
    }
    const released = await unsubscribeAndConfirmCodexThreadUnload(
      this.runtime.connection,
      threadId,
      CODEX_GRACEFUL_UNSUBSCRIBE_TIMEOUT_MS,
      signal,
    )
    if (!released) return false
    this.runtime.loadedThreadIds.delete(threadId)
    this.runtime.loadedThreadConfigurations.delete(threadId)
    this.runtime.loadedThreadOwners.delete(threadId)
    return true
  }

  closeConnection(connection: CodexAppServerConnection, error: Error): Promise<void> {
    const existing = this.closingConnections.get(connection)
    if (existing) return existing
    const threadsToRelease =
      this.connectionLoadedThreads.get(connection) ??
      (this.runtime.connection === connection ? [...(this.runtime.loadedThreadIds ?? [])] : [])
    this.connectionLoadedThreads.delete(connection)
    if (connection.isPhysicallyReleased) {
      this.unconfirmedClosingConnections.delete(connection)
      return Promise.resolve()
    }
    // Defer close by one microtask: an internally initiated close invokes onClosed
    // before its shutdown Promise is installed.
    const closing = Promise.resolve()
      .then(() => connection.close(error))
      .then(
        () => {
          this.unconfirmedClosingConnections.delete(connection)
          return undefined
        },
        (closeFailure: unknown) => {
          const err = closeFailure instanceof Error ? closeFailure : new Error(String(closeFailure))
          if (!connection.isPhysicallyReleased) {
            this.unconfirmedClosingConnections.set(connection, err)
            if (typeof connection.whenPhysicallyReleased === 'function') {
              void connection.whenPhysicallyReleased().then(() => {
                this.unconfirmedClosingConnections.delete(connection)
                this.notifyPhysicalReleaseWaiters()
                return undefined
              })
            }
            if (typeof connection.recheckPhysicalRelease === 'function') {
              connection.recheckPhysicalRelease()
            }
            this.updateBoundedUnconfirmedProbe()
          }
          throw err
        },
      )
      .finally(() => {
        if (this.closingConnections.get(connection) === closing) {
          this.closingConnections.delete(connection)
        }
        this.notifyPhysicalReleaseWaiters()
      })
    this.closingConnections.set(connection, closing)
    for (const threadId of threadsToRelease) {
      this.runtime.writerReleaseTracker?.trackRelease(
        threadId,
        closing.then(
          () => true,
          () => connection.isPhysicallyReleased,
        ),
      )
    }
    void closing.catch(() => undefined)
    return closing
  }

  scheduleIdleDisconnect(): void {
    const connection = this.runtime.connection
    const busy = () =>
      this.runtime.running ||
      this.runtime.hasActiveBackgroundWork() ||
      this.runtime.pendingSettingsBarriers.size > 0 ||
      Boolean(this.nativeDefaults?.pending?.waiters)
    if (!connection || this.runtime.disposed || busy()) return
    clearTimeout(this.runtime.idleTimer)
    this.runtime.idleTimer = setTimeout(() => {
      this.runtime.idleTimer = undefined
      if (this.runtime.connection !== connection || this.runtime.disposed || busy()) return
      if (this.runtime.shouldDeferIdleDisconnect?.()) {
        this.scheduleIdleDisconnect()
        return
      }
      this.detachConnection(connection)
      void this.closeConnection(
        connection,
        new Error('Codex connection closed after being idle.'),
      ).catch(() => undefined)
    }, IDLE_CONNECTION_TIMEOUT_MS)
  }

  async interruptForegroundCommands(
    background: NativeBackground,
    connection: CodexAppServerConnection,
    threadId: string,
    turnId: string,
    commands: Map<string, string | undefined>,
    stopSignal?: AbortSignal,
    terminalsOnly = false,
    options?: {
      deadlineAt?: number
      onCommandTerminated?: (id: string) => void
    },
  ): Promise<ReadonlySet<string>> {
    const interruptingChild =
      threadId !== background.primaryThreadId ? { threadId, turnId, terminal: false } : undefined
    if (interruptingChild && background.interruptingChild)
      throw new Error('An exact Codex child interruption is already pending.')
    if (interruptingChild) background.interruptingChild = interruptingChild
    const deadline = new AbortController()
    const externalDeadlineAt = options?.deadlineAt
    const remainingBudgetMs = (): number =>
      externalDeadlineAt !== undefined
        ? Math.max(0, Math.ceil(externalDeadlineAt - performance.now()))
        : Math.max(0, expiresAt - Date.now())
    const expiresAt = Date.now() + CODEX_STOP_TIMEOUT_MS
    const initialBudgetMs =
      externalDeadlineAt !== undefined ? Math.max(1, remainingBudgetMs()) : CODEX_STOP_TIMEOUT_MS
    const timer = setTimeout(() => deadline.abort(), initialBudgetMs)
    const signal = AbortSignal.any([
      deadline.signal,
      background.observation.signal,
      ...(stopSignal ? [stopSignal] : []),
    ])
    const current = (): boolean =>
      !signal.aborted &&
      !this.runtime.disposed &&
      !background.closed &&
      this.runtime.connection === connection &&
      background.connection === connection &&
      connection.isOpen &&
      ((background.primaryThreadId === threadId && background.primaryTurnId === turnId) ||
        (background.threads.has(threadId) && background.turns.get(threadId) === turnId))
    const childEnded = (): boolean =>
      Boolean(interruptingChild?.terminal) &&
      background.interruptingChild === interruptingChild &&
      background.turns.get(threadId) === turnId &&
      !deadline.signal.aborted &&
      !stopSignal?.aborted &&
      !this.runtime.disposed &&
      this.runtime.connection === connection &&
      background.connection === connection &&
      connection.isOpen
    const request = async (method: string, params: object): Promise<object | undefined> => {
      if (!current()) throw new Error('Native interruption ownership is no longer current.')
      const rpcTimeoutMs =
        externalDeadlineAt !== undefined
          ? Math.max(1, remainingBudgetMs())
          : Math.max(1, Math.min(2_000, remainingBudgetMs()))
      let response: object
      try {
        response = await connection.request(method, params, {
          timeoutMs: rpcTimeoutMs,
          signal,
          canDispatch: current,
        })
      } catch (error) {
        // The last exact child terminal closes its observation before the ACK.
        // This is independent ending evidence, not a fabricated acknowledgement.
        if (method === 'turn/interrupt' && background.observation.signal.aborted && childEnded())
          return undefined
        throw error
      }
      if (
        Object.hasOwn(response, 'error') ||
        (!current() && !(method === 'turn/interrupt' && childEnded()))
      )
        throw new Error('Native interruption could not be confirmed.')
      return response
    }
    // Read all bounded pages before writes; termination must not shift cursors.
    const handles = new Map<string, string>()
    const processes = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | undefined,
      bytes = 0,
      handleBytes = 0,
      cursorBytes = 0
    try {
      if (!terminalsOnly) await request('turn/interrupt', { threadId, turnId })
      if (!commands.size) return new Set<string>()
      for (let page = 0; ; page += 1) {
        if (page >= CODEX_STOP_COMMANDS)
          throw new Error('Native terminal discovery exceeded its page limit.')
        // oxlint-disable-next-line no-await-in-loop -- Native cursor pages are sequential and share one overall cancellation deadline.
        const response = await request('thread/backgroundTerminals/list', {
          threadId,
          limit: 1,
          ...(cursor ? { cursor } : {}),
        })
        if (!response) throw new Error('Native terminal discovery returned no acknowledgement.')
        const pageBytes = Buffer.byteLength(JSON.stringify(response))
        bytes += pageBytes
        if (pageBytes > CODEX_STOP_IDENTITY_BYTES || bytes > CODEX_STOP_DISCOVERY_BYTES)
          throw new Error('Native terminal discovery exceeded its byte limit.')
        const result = Reflect.get(response, 'result')
        const data = result && typeof result === 'object' ? Reflect.get(result, 'data') : undefined
        const next =
          result && typeof result === 'object' ? Reflect.get(result, 'nextCursor') : undefined
        if (!Array.isArray(data) || data.length > 1 || (next !== null && typeof next !== 'string'))
          throw new Error('Native terminal discovery returned an invalid page.')
        for (const entry of data) {
          const id = entry && typeof entry === 'object' ? Reflect.get(entry, 'itemId') : undefined
          const handle =
            entry && typeof entry === 'object' ? Reflect.get(entry, 'processId') : undefined
          if (
            typeof id !== 'string' ||
            !id ||
            Buffer.byteLength(id) > 1024 ||
            typeof handle !== 'string' ||
            !handle ||
            Buffer.byteLength(handle) > 1024
          )
            throw new Error('Native terminal discovery returned an invalid identity.')
          if (!commands.has(id)) continue
          if (
            handles.has(id) ||
            processes.has(handle) ||
            (commands.get(id) !== undefined && commands.get(id) !== handle)
          )
            throw new Error('Native terminal ownership did not match the stopped command.')
          handleBytes += Buffer.byteLength(JSON.stringify([id, handle]))
          if (handleBytes > CODEX_STOP_IDENTITY_BYTES)
            throw new Error('Native terminal handles exceeded their identity limit.')
          handles.set(id, handle)
          processes.add(handle)
        }
        if (next === null) break
        if (!next || Buffer.byteLength(next) > 1024 || cursors.has(next))
          throw new Error('Native terminal discovery returned an invalid cursor.')
        cursorBytes += Buffer.byteLength(next)
        if (cursorBytes > CODEX_STOP_IDENTITY_BYTES)
          throw new Error('Native terminal cursors exceeded their byte limit.')
        cursors.add(next)
        cursor = next
      }
      for (const id of commands.keys())
        if (!handles.has(id) && background.operations.has(JSON.stringify([threadId, turnId, id])))
          throw new Error('A stopped native command has no authoritative terminal handle.')
      const confirmedTerminatedIds = new Set<string>()
      let firstTerminateError: unknown
      for (const [id, handle] of handles.entries()) {
        // One write per authoritative handle, no retries after unknown delivery.
        // Record each positive `{ terminated: true }` proof immediately so a later sibling
        // RPC failure cannot erase already-confirmed command terminations.
        try {
          // oxlint-disable-next-line no-await-in-loop -- Native writes are deliberately serial, owned, and never retried after unknown delivery.
          const response = await request('thread/backgroundTerminals/terminate', {
            threadId,
            processId: handle,
          })
          const result = response && Reflect.get(response, 'result')
          if (
            !result ||
            typeof result !== 'object' ||
            typeof Reflect.get(result, 'terminated') !== 'boolean'
          )
            throw new Error('Native command termination returned an invalid acknowledgement.')
          if (Reflect.get(result, 'terminated') === true) {
            confirmedTerminatedIds.add(id)
            options?.onCommandTerminated?.(id)
          }
        } catch (error) {
          firstTerminateError ??= error
        }
        // Only real item/turn receipts can release effects and record an ending.
      }
      if (firstTerminateError !== undefined) throw firstTerminateError
      return confirmedTerminatedIds
    } finally {
      if (background.interruptingChild === interruptingChild)
        background.interruptingChild = undefined
      clearTimeout(timer)
      deadline.abort()
      handles.clear()
      processes.clear()
      cursors.clear()
    }
  }

  async injectedProcess(cwd: string): Promise<{
    child: ChildProcessWithoutNullStreams
    close: ((deadlineAt?: number) => Promise<void>) | undefined
    physicalWitness?: (
      ownerId: string,
    ) => Promise<import('@pact/contracts').DecisionPhysicalWitness>
    isReleased?: (() => boolean) | undefined
    whenReleased?: (() => Promise<void>) | undefined
    needsReleaseProbe?: boolean | undefined
  }> {
    const supplied = await this.runtime.processFactory!(cwd)
    return 'child' in supplied ? supplied : { child: supplied, close: undefined }
  }

  async startProcess(
    cwd: string,
    storageRoot?: string,
    env = codexProcessEnvironment(storageRoot),
    signal?: AbortSignal,
    startOptions?: {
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
  }> {
    if (signal?.aborted)
      throw new AgentExecutionError('user_stopped', 'Codex startup was cancelled.', false)
    const isWindowsCommand =
      process.platform === 'win32' && /\.cmd$/iu.test(this.runtime.executablePath)
    if (isWindowsCommand && /[&|<>^%!"\r\n]/u.test(this.runtime.executablePath)) {
      throw new AgentExecutionError('runtime_incompatible', 'Unsafe Codex executable path.', false)
    }
    const target = isWindowsCommand
      ? (process.env.ComSpec ?? 'cmd.exe')
      : this.runtime.executablePath
    // The probe and its actor see exactly the same executable, directory and env.
    const options = {
      cwd,
      shell: false as const,
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: isWindowsCommand,
      env,
    }
    const launch = (runtimeArgs: string[]): ChildProcessWithoutNullStreams =>
      spawn(
        target,
        isWindowsCommand
          ? ['/d', '/s', '/c', `""${this.runtime.executablePath}" ${runtimeArgs.join(' ')}"`]
          : runtimeArgs,
        options,
      )
    const cacheKey = codexFeatureProbeCacheKey(this.runtime.executablePath, cwd, env)
    const inventory = await this.discoverFeatures(launch, cacheKey, signal)
    const disabledProbeFeatures = startOptions?.disableProbeFeatures
      ? inventory.probeDisableFeatures
      : []
    const runtimeArgs = [
      ...disabledProbeFeatures.flatMap((name) => ['--disable', name]),
      ...inventory.args,
    ]
    if (this.runtime.disposed)
      throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
    if (signal?.aborted)
      throw new AgentExecutionError('user_stopped', 'Codex startup was cancelled.', false)
    const processGroup = new OwnedProcessGroup({
      startupObservationMs: 2_000,
      ephemeral: startOptions?.ephemeral ?? true,
    })
    const child = processGroup.spawn(
      target,
      isWindowsCommand
        ? ['/d', '/s', '/c', `""${this.runtime.executablePath}" ${runtimeArgs.join(' ')}"`]
        : runtimeArgs,
      { cwd, env, windowsHide: true, windowsVerbatimArguments: isWindowsCommand },
    )
    const supportsReleaseHooks =
      'released' in processGroup &&
      typeof processGroup.whenReleased === 'function' &&
      typeof processGroup.settledAfterCloseTimeout === 'function'
    return {
      child,
      close: (deadlineAt) => processGroup.close(deadlineAt),
      disabledProbeFeatures,
      physicalWitness: (ownerId) => processGroup.physicalWitness(ownerId),
      ...(supportsReleaseHooks
        ? {
            isReleased:
              process.platform === 'win32'
                ? () => processGroup.released
                : () => processGroup.released || processGroup.settledAfterCloseTimeout(),
            whenReleased: () => processGroup.whenReleased(),
            needsReleaseProbe: process.platform !== 'win32',
          }
        : {}),
    }
  }

  private async discoverFeatures(
    launch: (args: string[]) => ChildProcessWithoutNullStreams,
    cacheKey?: string,
    signal?: AbortSignal,
  ): Promise<CodexFeatureInventory> {
    if (this.runtime.featureProbe) {
      throw new AgentExecutionError(
        'runtime_incompatible',
        'The previous Codex capability probe has not confirmed process exit.',
        false,
      )
    }
    if (signal?.aborted) {
      throw new AgentExecutionError(
        'user_stopped',
        'Codex capability discovery was cancelled.',
        false,
      )
    }
    let owner: CodexFeatureProbeOwner
    if (cacheKey) {
      const cached = readCachedCodexFeatureProbe(cacheKey)
      if (cached) return cached
      let existing = codexFeatureProbeOwners.get(cacheKey)
      if (existing?.state === 'closing') {
        if (existing.unconfirmedExit) {
          throw new AgentExecutionError(
            'runtime_incompatible',
            'The previous Codex capability probe has not confirmed process exit.',
            false,
          )
        }
        const closingResult = await awaitAbortable(existing.closingOutcome, signal)
        if (this.runtime.disposed)
          throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
        if (signal?.aborted) {
          throw new AgentExecutionError(
            'user_stopped',
            'Codex capability discovery was cancelled.',
            false,
          )
        }
        if (closingResult === 'unconfirmed' || this.runtime.featureProbe) {
          throw new AgentExecutionError(
            'runtime_incompatible',
            'The previous Codex capability probe has not confirmed process exit.',
            false,
          )
        }
        const refreshedCache = readCachedCodexFeatureProbe(cacheKey)
        if (refreshedCache) return refreshedCache
        existing = codexFeatureProbeOwners.get(cacheKey)
        if (existing?.state === 'closing') {
          throw new AgentExecutionError(
            'runtime_incompatible',
            'The previous Codex capability probe has not confirmed process exit.',
            false,
          )
        }
      }
      if (!existing) {
        const created = new CodexFeatureProbeOwner(launch, cacheKey)
        codexFeatureProbeOwners.set(cacheKey, created)
        created.start()
        owner = created
      } else {
        owner = existing
      }
    } else {
      owner = new CodexFeatureProbeOwner(launch)
      owner.start()
    }

    let sub: ReturnType<CodexFeatureProbeOwner['subscribe']> | undefined
    const releaseOwnership = (): void => {
      if (sub && this.runtime.featureProbe?.task === sub.task) {
        this.runtime.featureProbe = undefined
        this.notifyPhysicalReleaseWaiters()
      }
    }
    sub = owner.subscribe(signal, (detachedEarly) => {
      if (!detachedEarly && owner.unconfirmedExit && owner.state !== 'settled') {
        void owner.physicalReleased.finally(releaseOwnership)
      } else {
        releaseOwnership()
      }
    })
    this.runtime.featureProbe = { stop: sub.stop, task: sub.task }
    return await sub.task
  }

  private async probeNativeDefaults(
    entry: NativeDefaultsEntry,
    connection: CodexAppServerConnection,
    digest: string,
    signal: AbortSignal,
    readOnly = false,
  ): Promise<CodexPermissionProbe> {
    // The sole inspection process may serve only callers requesting the same sandbox.
    if (entry.pending && entry.pending.readOnly !== readOnly) {
      await awaitAbortable(
        entry.pending.task.catch(() => undefined),
        signal,
      )
      checkPermissionDiscovery(signal)
      if (
        entry !== this.nativeDefaults ||
        !connection.isOpen ||
        (entry.pending && entry.pending.readOnly !== readOnly)
      )
        throw new PermissionModeRejectedError('Codex Native permission discovery was superseded.')
    }
    if (!entry.pending) {
      const controller = new AbortController()
      const task = this.runtime.lifecycle
        .readNativeDefaultPermissionSettings(connection, controller.signal, digest, { readOnly })
        .finally(() => {
          if (entry.pending?.controller === controller) delete entry.pending
        })
      entry.pending = { readOnly, controller, task, waiters: 0 }
    }
    const pending = entry.pending
    pending.waiters++
    const withdraw = () => {
      if (--pending.waiters === 0 && entry.pending === pending) {
        delete entry.pending
        pending.controller.abort()
      }
    }
    signal.addEventListener('abort', withdraw, { once: true })
    try {
      return await awaitAbortable(pending.task, signal)
    } catch (error) {
      checkPermissionDiscovery(signal)
      throw error
    } finally {
      signal.removeEventListener('abort', withdraw)
      if (!signal.aborted) pending.waiters--
      if (!pending.waiters && connection === this.runtime.connection) this.scheduleIdleDisconnect()
    }
  }

  async pactToolConfig(
    connection: CodexAppServerConnection,
    url: string,
    cwd: string,
    signal: AbortSignal,
    mode: SessionPermissionMode = 'native',
    options: {
      readonly freshThread?: boolean | undefined
      readonly targetThreadId?: string | undefined
      readonly serverName?: PactMcpServerName | undefined
      readonly readOnly?: boolean | undefined
      readonly strictFrozenReadOnly?: boolean | undefined
      readonly roleReadOnly?: boolean | undefined
    } = {},
  ): Promise<CodexToolConfig> {
    const serverName = options.serverName ?? PACT_MCP_SERVER_NAMES.lead
    const { strictFrozenReadOnly, roleReadOnly } = resolveReadOnlyModeFlags(options)
    const response = await connection.request(
      'config/read',
      { cwd, includeLayers: false },
      { timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS, signal },
    )
    const result = Reflect.get(response, 'result')
    const config = result && typeof result === 'object' ? Reflect.get(result, 'config') : undefined
    if (
      !config ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      Reflect.get(response, 'error')
    )
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Codex could not read its effective native configuration.',
        false,
      )
    const servers = Reflect.get(config, 'mcp_servers') ?? {}
    const externalMcpNames =
      servers && typeof servers === 'object' && !Array.isArray(servers)
        ? Object.keys(servers).filter((existingName) => existingName !== serverName)
        : []
    const workspace = Reflect.get(config, 'sandbox_workspace_write')
    const digest = codexSettingsDigest(config)
    const canonicalCwd = resolvePath(cwd)
    checkPermissionDiscovery(signal)
    if (
      this.runtime.connection !== connection ||
      !connection.isOpen ||
      this.runtime.processCwd !== cwd
    )
      throw new PermissionModeRejectedError(
        'Codex changed connections during permission discovery.',
      )
    const key = codexSettingsDigest([connection.executorId, canonicalCwd, digest])
    if (this.nativeDefaults?.key !== key || this.nativeDefaults.expires <= Date.now())
      this.nativeDefaults = { key, expires: Date.now() + IDLE_CONNECTION_TIMEOUT_MS }
    const entry = this.nativeDefaults
    let settingsPolicy: object | undefined
    let nativePolicy: object = {}
    let rememberNative: CodexToolConfig['rememberNative']
    let resolveStartupPolicy: CodexToolConfig['resolveStartupPolicy']
    const networkAccess =
      mode === 'native' && roleReadOnly ? configuredReadOnlyNativeNetwork(config) : undefined
    if (strictFrozenReadOnly) {
      const fixed = { approvalPolicy: 'never', approvalsReviewer: 'user' }
      nativePolicy = { ...fixed, sandbox: 'read-only' }
      settingsPolicy = { ...fixed, sandboxPolicy: { type: 'readOnly', networkAccess: false } }
    } else if (networkAccess !== undefined) {
      const resolveReadOnly = (readback: CodexNativePermissionBaseline, probeThreadId?: string) => {
        if (entry !== this.nativeDefaults || !connection.isOpen || signal.aborted)
          throw new PermissionModeRejectedError('Codex Native permission discovery was superseded.')
        const resolved = {
          approvalPolicy: readback.approvalPolicy,
          approvalsReviewer: readback.approvalsReviewer,
          sandboxPolicy: { type: 'readOnly' as const, networkAccess },
        }
        if (probeThreadId) entry.readOnlyProbeThreadId = probeThreadId
        else delete entry.readOnlyProbeThreadId
        entry.readOnlyPolicy = resolved
        entry.expires = Date.now() + IDLE_CONNECTION_TIMEOUT_MS
        return resolved
      }
      if (options.freshThread) {
        nativePolicy = { sandbox: 'read-only' }
        resolveStartupPolicy = (message) => {
          const readback = permissionReadback(message)
          if (Reflect.get(readback.sandboxPolicy, 'type') !== 'readOnly')
            throw new AgentExecutionError(
              'runtime_incompatible',
              'Codex did not start a read-only thread. No task was submitted.',
              false,
            )
          return resolveReadOnly(readback)
        }
      } else {
        const cached = entry.readOnlyPolicy
        const configured = cached ? undefined : configuredBaseline(config, cwd)
        const probe =
          cached || configured
            ? undefined
            : await this.probeNativeDefaults(entry, connection, digest, signal, true)
        checkPermissionDiscovery(signal)
        const probeThreadId = probe?.probeThreadId ?? entry.readOnlyProbeThreadId
        if (probeThreadId && probeThreadId === options.targetThreadId)
          throw new PermissionModeRejectedError(
            'Codex reused the target thread for Native permission discovery.',
          )
        const policy = cached ?? resolveReadOnly(configured ?? probe!.baseline, probeThreadId)
        nativePolicy = {
          sandbox: 'read-only',
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
        }
        settingsPolicy = policy
      }
    } else if (mode === 'native' && options.freshThread && !roleReadOnly) {
      // Only a real, unmodified thread/start can establish defaults without a separate probe.
      rememberNative = (baseline) => {
        if (entry !== this.nativeDefaults || !connection.isOpen || signal.aborted)
          throw new PermissionModeRejectedError('Codex Native permission discovery was superseded.')
        delete entry.probeThreadId
        entry.baseline = baseline
        entry.expires = Date.now() + IDLE_CONNECTION_TIMEOUT_MS
      }
    } else {
      let baseline: CodexNativePermissionBaseline | undefined
      if (mode === 'native') {
        baseline = entry.baseline ?? configuredBaseline(config, cwd)
        let probeThreadId = entry.probeThreadId
        if (!baseline) {
          const probe = await this.probeNativeDefaults(entry, connection, digest, signal)
          checkPermissionDiscovery(signal)
          if (entry !== this.nativeDefaults || !connection.isOpen)
            throw new PermissionModeRejectedError(
              'Codex Native permission discovery was superseded.',
            )
          probeThreadId = probe.probeThreadId
          baseline = probe.baseline
        }
        if (probeThreadId && probeThreadId === options.targetThreadId)
          throw new PermissionModeRejectedError(
            'Codex reused the target thread for Native permission discovery.',
          )
        if (probeThreadId && !entry.baseline) {
          entry.probeThreadId = probeThreadId
          entry.baseline = baseline
          entry.expires = Date.now() + IDLE_CONNECTION_TIMEOUT_MS
        }
      }
      const approvals = baseline
        ? { approvalPolicy: baseline.approvalPolicy, approvalsReviewer: baseline.approvalsReviewer }
        : {
            approvalPolicy: mode === 'full' ? 'never' : 'on-request',
            approvalsReviewer: mode === 'auto' ? 'auto_review' : 'user',
          }
      if (roleReadOnly) {
        nativePolicy = { ...approvals, sandbox: 'read-only' }
        settingsPolicy = {
          ...approvals,
          sandboxPolicy: {
            type: 'readOnly',
            networkAccess: baseline ? nativeBaselineAllowsNetwork(baseline.sandboxPolicy) : true,
          },
        }
      } else if (baseline) {
        if (baseline.permissionProfile) {
          nativePolicy = { ...approvals, permissions: baseline.permissionProfile }
          settingsPolicy = { ...nativePolicy, expectedSandboxPolicy: baseline.sandboxPolicy }
        } else {
          const type = Reflect.get(baseline.sandboxPolicy, 'type')
          const sandbox =
            type === 'workspaceWrite'
              ? 'workspace-write'
              : type === 'readOnly'
                ? 'read-only'
                : type === 'dangerFullAccess'
                  ? 'danger-full-access'
                  : undefined
          nativePolicy = { ...approvals, ...(sandbox ? { sandbox } : {}) }
          // A measured null profile must not silently retain a sticky named profile.
          settingsPolicy = { ...approvals, expectedSandboxPolicy: baseline.sandboxPolicy }
        }
      } else if (mode === 'full') {
        nativePolicy = { ...approvals, sandbox: 'danger-full-access' }
        settingsPolicy = { ...approvals, sandboxPolicy: { type: 'dangerFullAccess' } }
      } else {
        nativePolicy = settingsPolicy = { ...approvals, permissions: ':workspace' }
      }
    }
    // Reuse this connection's CWD-scoped config/read. Never forward the native settings block.
    const model = Reflect.get(config, 'model')
    const effort = Reflect.get(config, 'model_reasoning_effort')
    return {
      nativeDefaults:
        model === undefined && effort === undefined
          ? undefined
          : {
              model: typeof model === 'string' && model ? model : null,
              effort: typeof effort === 'string' && effort ? effort : null,
            },
      // Capability-scoped Pact endpoint; strict frozen read-only turns also disable user MCP servers.
      config: {
        ...(mode !== 'native' &&
        !strictFrozenReadOnly &&
        !roleReadOnly &&
        Object.hasOwn(config, 'sandbox_workspace_write') &&
        workspace != null
          ? { sandbox_workspace_write: workspace }
          : {}),
        ...(strictFrozenReadOnly ? disableCodexMcpServers(externalMcpNames) : {}),
        [`mcp_servers.${serverName}`]: {
          url,
          startup_timeout_sec: 10,
          tool_timeout_sec: 10,
        },
      },
      nativePolicy,
      rememberNative,
      resolveStartupPolicy,
      settingsPolicy,
      hasExternalMcpServers: externalMcpNames.length > 0,
    }
  }

  async awaitSettingsBarrier(
    connection: CodexAppServerConnection,
    threadId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    let waited = false
    for (;;) {
      const barrierKey = `${connection.executorId}:${threadId}`
      const barrier = this.runtime.pendingSettingsBarriers.get(barrierKey)
      if (!barrier) return waited
      waited = true
      if (signal.aborted) {
        throw new AgentExecutionError(
          'user_stopped',
          'A previous permission update for this native Thread has not finished yet. No task was submitted.',
          false,
        )
      }
      // oxlint-disable-next-line no-await-in-loop -- Re-check barrier map after awaiting so sequential updates stay serialized.
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const cleanup = (): void => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(
            new AgentExecutionError(
              'user_stopped',
              'A previous permission update for this native Thread has not finished yet. No task was submitted.',
              false,
            ),
          )
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          reject(
            new AgentExecutionError(
              'unknown_delivery',
              'A previous native Thread update did not finish in time. No task was submitted.',
              false,
            ),
          )
        }, CODEX_THREAD_RPC_TIMEOUT_MS)
        timer.unref?.()
        signal.addEventListener('abort', onAbort, { once: true })
        void barrier.done.finally(() => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        })
      })
    }
  }

  async applyPermissionSettings(
    connection: CodexAppServerConnection,
    threadId: string,
    policy: object | undefined,
    signal: AbortSignal,
    resumed?: object,
    background?: NativeBackground,
    onBarrierSettled?: () => void,
    freshReadOnlyNative = false,
  ): Promise<object> {
    if (signal.aborted)
      throw new AgentExecutionError(
        'user_stopped',
        'Permission update was cancelled. No task was submitted.',
        false,
      )
    const waitedPriorBarrier = await this.awaitSettingsBarrier(connection, threadId, signal)
    if (!policy)
      throw new PermissionModeRejectedError(
        'Native permission configuration is incomplete. Choose Ask for approval or configure a native permissions profile; no task was submitted.',
      )
    const current = !waitedPriorBarrier && resumed ? Reflect.get(resumed, 'result') : undefined
    const currentThread =
      current && typeof current === 'object' ? Reflect.get(current, 'thread') : undefined
    if (current && !profileMatchesSandbox(current.activePermissionProfile?.id, current.sandbox))
      throw new PermissionModeRejectedError(
        'Codex returned a permission profile that contradicts its sandbox. No task was submitted.',
      )
    if (
      current &&
      typeof current === 'object' &&
      !Array.isArray(current) &&
      currentThread &&
      typeof currentThread === 'object' &&
      !Array.isArray(currentThread) &&
      Reflect.get(currentThread, 'id') === threadId &&
      samePermissionPolicy(
        {
          approvalPolicy: Reflect.get(current, 'approvalPolicy'),
          approvalsReviewer: Reflect.get(current, 'approvalsReviewer'),
          sandboxPolicy: Reflect.get(current, 'sandbox'),
          activePermissionProfile:
            freshReadOnlyNative &&
            current.activePermissionProfile?.id === ':read-only' &&
            current.sandbox?.type === 'readOnly' &&
            current.sandbox.networkAccess === false
              ? null
              : current.activePermissionProfile,
        },
        policy,
      )
    )
      // This fresh native readback already proves the requested policy is in
      // force. Codex does not emit a settings notification for a no-op update.
      return permissionReadback(resumed!)
    const controller = new AbortController()
    const observedSignal = AbortSignal.any([signal, controller.signal])
    let settle!: (settings: object | undefined) => void
    const observed = new Promise<object | undefined>((resolve) => {
      settle = resolve
    })
    const aborted = () => settle(undefined)
    observedSignal.addEventListener('abort', aborted, { once: true })
    const deadline = setTimeout(() => controller.abort(), CODEX_THREAD_RPC_TIMEOUT_MS)
    let release: (() => void) | undefined
    try {
      release = connection.subscribeBackground((message) => {
        const params = Reflect.get(message, 'params')
        if (
          Reflect.get(message, 'method') !== 'thread/settings/updated' ||
          !params ||
          typeof params !== 'object' ||
          Array.isArray(params) ||
          Reflect.get(params, 'threadId') !== threadId
        )
          return false
        settle(Reflect.get(params, 'threadSettings'))
        return true
      })
      const operation = connection.requestOwned(
        'thread/settings/update',
        { threadId, ...permissionParams(policy) },
        { timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS, signal: observedSignal },
      )
      const barrierKey = `${connection.executorId}:${threadId}`
      const barrierDone = operation.physicalCompletion.then(
        () => undefined,
        () => undefined,
      )
      const barrierEntry: CodexSettingsBarrier = {
        executorId: connection.executorId,
        threadId,
        done: barrierDone,
      }
      this.runtime.pendingSettingsBarriers.set(barrierKey, barrierEntry)
      void barrierDone.finally(() => {
        if (this.runtime.pendingSettingsBarriers.get(barrierKey) === barrierEntry) {
          this.runtime.pendingSettingsBarriers.delete(barrierKey)
        }
        this.scheduleIdleDisconnect()
      })
      if (background) {
        background.interactions.add(barrierDone)
        void barrierDone.finally(() => {
          background.interactions.delete(barrierDone)
          onBarrierSettled?.()
        })
      }
      const response = await operation.result
      await barrierDone
      if (Reflect.get(response, 'error'))
        throw classifyCodexRpcError(
          Reflect.get(response, 'error'),
          'Codex rejected the permission update.',
        )
      const actual = await observed
      if (observedSignal.aborted || !samePermissionPolicy(actual, policy))
        throw new PermissionModeRejectedError(
          observedSignal.aborted
            ? 'Codex did not return a permission confirmation before the check ended. No task was submitted; the original native session was kept.'
            : 'Codex returned permissions that did not match the requested policy. No task was submitted; the original native session was kept.',
        )
      return {
        approvalPolicy: Reflect.get(actual!, 'approvalPolicy'),
        approvalsReviewer: Reflect.get(actual!, 'approvalsReviewer'),
        sandboxPolicy: normalizeSandboxPolicy(Reflect.get(actual!, 'sandboxPolicy')),
        permissionProfile:
          Reflect.get(Reflect.get(actual!, 'activePermissionProfile') ?? {}, 'id') ?? null,
      }
    } finally {
      release?.()
      clearTimeout(deadline)
      observedSignal.removeEventListener('abort', aborted)
      settle(undefined)
    }
  }
}
