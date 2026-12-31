import { isDeepStrictEqual } from 'node:util'

import type {
  AgentNativeCheckContext,
  AgentNativeCheckOperation,
  AgentNativeForkBoundary,
  AgentNativeForkInput,
  AgentNativeForkInspection,
  AgentNativeForkResult,
  AgentNativeForkSourceInput,
  AgentNativeForkWitness,
  AgentNativeInputProbeInput,
  AgentNativeProbeInput,
  AgentTitleEnrichmentInput,
} from '@pact/agent-runtime'
import type { NativeProbeResult } from '@pact/contracts'

import {
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  buildDelegateRoleToolDescription,
  nativeCodexSkillListSchema,
} from '@pact/contracts'

import { CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS } from '../../native-info-probe'
import {
  AgentExecutionError,
  classifyAgentError,
  NativeCapacityError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import { CodexAppServerConnection } from '../codex-app-server-connection'
import { codexProcessEnvironment } from '../codex-process-environment'
import { type NativeForkFileResult } from '../native-fork-files'
import { safeNativePermissionText } from '../native-permission-wait'
import { nativeSkillCatalog } from '../native-skill-catalog'
import {
  codexEnvironmentKey,
  disableCodexMcpServers,
  resolveCodexModelDefaults,
} from './connection-and-settings'
import { formatCodexStickyLeadDeveloperInstructions } from './lead-instructions'
import {
  CODEX_THREAD_RPC_TIMEOUT_MS,
  CODEX_TITLE_TIMEOUT_MS,
  MAX_LOADED_THREADS,
  classifyCodexRpcError,
  codexSettingsDigest,
  permissionReadback,
  type CodexPermissionProbe,
  historicalOutput,
  isCodexMissingThreadRpcError,
  matchingTurn,
  observeThreadTitle,
  probeIdentity,
  readConfirmedTerminalEvidence,
  resolveEphemeralCodexProbe,
  storedTurnOutcome,
  threadTitle,
  type ApprovalItem,
  type CodexAdapterRuntime,
  type CodexLifecycleCoordinatorPort,
  type CodexNativeForkOwner,
  type CodexRunConfiguration,
} from './types'

/**
 * Deep lifecycle coordinator for Codex native Fork, Context Rebuild,
 * rollout verification, cold status/input probing, skills, and title sync.
 */
export class CodexLifecycleCoordinator implements CodexLifecycleCoordinatorPort {
  constructor(private readonly runtime: CodexAdapterRuntime) {}

  async prepareNativeFork(
    input: AgentNativeForkSourceInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkBoundary> {
    const live = await this.runtime.connections.ensureConnection(input.cwd, signal)
    await this.runtime.connections.initializeConnection(live, signal)
    return this.withNativeInspectionConnection(
      live,
      input.cwd,
      signal,
      async (reader, readSignal) => {
        const prefix = await this.readForkRollout(
          reader,
          input.nativeSessionId,
          input.nativeTurnId,
          input.cwd,
          readSignal,
          undefined,
          input.responseHash,
        )
        const turns = await this.readNativeTurns(
          reader,
          input.nativeSessionId,
          readSignal,
          input.nativeTurnId,
        )
        const turn = turns.find((value) => Reflect.get(value, 'id') === input.nativeTurnId)
        if (
          !turn ||
          Reflect.get(turn, 'status') !== 'completed' ||
          Reflect.get(turn, 'error') != null
        )
          throw new AgentExecutionError(
            'runtime_incompatible',
            'Codex Fork requires the exact completed native Turn.',
            false,
          )
        return {
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId,
          nativeCutId: input.nativeTurnId,
          bindingGeneration: input.bindingGeneration,
          throughSequence: input.throughSequence,
          deliveryCursor: input.deliveryCursor,
          prefixHash: prefix.prefixHash,
          prefixRecords: prefix.prefixRecords,
          prefixBytes: prefix.prefixBytes,
        }
      },
    )
  }

  private async readForkRollout(
    connection: CodexAppServerConnection,
    nativeSessionId: string,
    nativeTurnId: string,
    cwd: string,
    signal: AbortSignal,
    witness?: AgentNativeForkWitness,
    responseHash?: string,
  ): Promise<NativeForkFileResult> {
    const read = await connection.request(
      'thread/read',
      { threadId: nativeSessionId, includeTurns: false },
      { timeoutMs: 10_000, signal },
    )
    const thread = Reflect.get(Reflect.get(read, 'result') ?? {}, 'thread')
    if (
      Reflect.get(read, 'error') ||
      thread?.id !== nativeSessionId ||
      typeof thread.path !== 'string' ||
      !this.runtime.processStorageRoot
    )
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Codex did not provide the exact native Fork rollout identity.',
        false,
      )
    // The omitted fixed-wire default is legacy. Paginated forks retain an exact
    // parent byte/ordinal prefix; the Worker resolves it through this reader.
    if (
      thread.historyMode !== undefined &&
      thread.historyMode !== 'legacy' &&
      thread.historyMode !== 'paginated'
    )
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Codex returned an unknown native history format for Fork.',
        false,
      )
    if (witness && thread.forkedFromId !== witness.sourceNativeSessionId)
      throw new Error('Codex native Fork thread lineage mismatch.')
    return this.runtime.nativeForkFiles.execute(
      {
        provider: 'codex',
        action: 'read',
        cwd,
        nativeSessionId,
        nativeTurnId,
        path: thread.path,
        storageRoot: this.runtime.processStorageRoot,
        historyMode: thread.historyMode ?? 'legacy',
        ...(witness ? { witness } : {}),
        ...(responseHash ? { responseHash } : {}),
      },
      signal,
      undefined,
      async (id, referenceSignal) => {
        const response = await connection.request(
          'thread/read',
          { threadId: id, includeTurns: false },
          { timeoutMs: 10_000, signal: referenceSignal },
        )
        const parent = Reflect.get(Reflect.get(response, 'result') ?? {}, 'thread')
        if (
          Reflect.get(response, 'error') ||
          parent?.id !== id ||
          typeof parent.path !== 'string' ||
          (parent.historyMode !== 'legacy' && parent.historyMode !== 'paginated')
        )
          throw new Error('Codex could not resolve the exact native history parent.')
        return { nativeSessionId: id, path: parent.path, historyMode: parent.historyMode }
      },
    )
  }

  async inspectNativeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkInspection> {
    if (!input.nativeSessionId || !input.witness)
      return {
        kind: 'unconfirmed',
        reason: 'Codex Fork candidate identity or native witness is unconfirmed.',
      }
    const witness = input.witness
    if (
      witness.nativeSessionId !== input.nativeSessionId ||
      witness.sourceNativeSessionId !== input.source.nativeSessionId ||
      witness.sourceCutId !== input.source.nativeCutId ||
      witness.sourcePrefixHash !== input.source.prefixHash
    )
      return {
        kind: 'unconfirmed',
        reason: 'Codex Fork witness belongs to another source or settings revision.',
      }
    try {
      const live = await this.runtime.connections.ensureConnection(input.cwd, signal)
      await this.runtime.connections.initializeConnection(live, signal)
      const prefix = await this.withNativeInspectionConnection(
        live,
        input.cwd,
        signal,
        (reader, readSignal) =>
          this.readForkRollout(
            reader,
            input.nativeSessionId!,
            input.source.nativeTurnId,
            input.cwd,
            readSignal,
            witness,
          ),
      )
      const owner = this.runtime.nativeForkOwners.get(input.operationId)
      const ownerSettled =
        owner?.nativeSessionId === input.nativeSessionId ? await owner.settle() : false
      return {
        kind: 'verified',
        ready:
          Boolean(prefix.initializedVerified) &&
          witness.model === input.model &&
          witness.effort === input.effort &&
          witness.permissionMode === input.permissionMode,
        workSettled: Boolean(prefix.initializedVerified) || ownerSettled,
        result: { nativeSessionId: input.nativeSessionId, witness },
      }
    } catch (error) {
      // RPC access failures and non-authoritative discovery are never absence proof.
      return {
        kind: 'unconfirmed',
        reason: error instanceof Error ? error.message : 'Codex Fork inspection failed.',
      }
    }
  }

  async forkNativeContext(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult> {
    if (input.nativeSessionId) return this.initializeNativeFork(input, signal)
    return this.createOrInitializeFork(input, signal, false)
  }

  async initializeNativeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult> {
    const inspected = await this.inspectNativeFork(input, signal)
    if (inspected.kind !== 'verified')
      throw new AgentExecutionError('runtime_incompatible', inspected.reason, false)
    if (inspected.ready) return inspected.result
    return this.createOrInitializeFork(input, signal, true)
  }

  private async applyForkModelSettings(
    connection: CodexAppServerConnection,
    threadId: string,
    configuration: CodexRunConfiguration,
    signal: AbortSignal,
  ): Promise<void> {
    const read = await connection.request(
      'thread/read',
      { threadId, includeTurns: false },
      { timeoutMs: 10_000, signal },
    )
    const thread = Reflect.get(Reflect.get(read, 'result') ?? {}, 'thread')
    if (Reflect.get(read, 'error') || thread?.id !== threadId)
      throw new Error('Native Fork model settings could not be read.')
    if (thread.model === configuration.model && thread.reasoningEffort === configuration.effort)
      return
    const controller = new AbortController(),
      observed = AbortSignal.any([signal, controller.signal])
    const deadline = setTimeout(() => controller.abort(), 10_000)
    let resolve: ((settings: unknown) => void) | undefined
    const acknowledged = new Promise<unknown>((settle) => {
      resolve = settle
    })
    const aborted = () => resolve?.(undefined)
    observed.addEventListener('abort', aborted, { once: true })
    const release = connection.subscribeBackground((event) => {
      const params = Reflect.get(event, 'params')
      if (
        Reflect.get(event, 'method') !== 'thread/settings/updated' ||
        !params ||
        typeof params !== 'object' ||
        Reflect.get(params, 'threadId') !== threadId
      )
        return false
      resolve?.(Reflect.get(params, 'threadSettings'))
      return true
    })
    try {
      const updated = await connection.request(
        'thread/settings/update',
        { threadId, model: configuration.model, effort: configuration.effort },
        { timeoutMs: 10_000, signal: observed },
      )
      if (Reflect.get(updated, 'error'))
        throw new Error('Native Fork model/effort settings update was rejected.')
      const actual = await acknowledged
      if (
        observed.aborted ||
        !actual ||
        typeof actual !== 'object' ||
        Reflect.get(actual, 'model') !== configuration.model ||
        Reflect.get(actual, 'effort') !== configuration.effort
      )
        throw new Error('Native Fork did not acknowledge the requested model/effort defaults.')
      const after = await connection.request(
        'thread/read',
        { threadId, includeTurns: false },
        { timeoutMs: 10_000, signal: observed },
      )
      const current = Reflect.get(Reflect.get(after, 'result') ?? {}, 'thread')
      if (
        Reflect.get(after, 'error') ||
        current?.id !== threadId ||
        current.model !== configuration.model ||
        current.reasoningEffort !== configuration.effort
      )
        throw new Error('Native Fork model/effort settings readback changed after acknowledgement.')
    } finally {
      release()
      clearTimeout(deadline)
      observed.removeEventListener('abort', aborted)
      controller.abort()
      resolve?.(undefined)
    }
  }

  private async createOrInitializeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
    resume: boolean,
  ): Promise<AgentNativeForkResult> {
    if (
      this.runtime.running ||
      this.runtime.nativeForkOwners.has(input.operationId) ||
      this.runtime.nativeBackground.size + this.runtime.nativeForkOwners.size >= MAX_LOADED_THREADS
    )
      throw new NativeCapacityError(
        'Codex native context capacity is unavailable; no new Fork work was dispatched.',
      )
    this.runtime.running = true
    let owner: CodexNativeForkOwner | undefined
    let threadId = input.nativeSessionId,
      provisional: string | undefined,
      dispatched = false
    const observation = new AbortController(),
      interactions = new Set<Promise<void>>(),
      hooks = new Set<string>(),
      handled = new Set<string>(),
      approvalItems = new Map<string, ApprovalItem>()
    let unconfirmed = false,
      settling = false,
      foregroundFinished = false
    try {
      const connection = await this.runtime.connections.ensureConnection(input.cwd, signal)
      await this.runtime.connections.initializeConnection(connection, signal)
      const effectiveForkPermission = input.readOnly ? 'ask' : input.permissionMode
      const toolConfig = await this.runtime.connections.pactToolConfig(
        connection,
        await this.runtime.peerToolServer.start(PACT_MCP_SERVER_NAMES.lead),
        input.cwd,
        signal,
        effectiveForkPermission,
        {
          serverName: PACT_MCP_SERVER_NAMES.lead,
          readOnly: input.readOnly === true,
          targetThreadId: input.nativeSessionId ?? input.source.nativeSessionId,
        },
      )
      const selected =
        input.model && input.effort
          ? { model: input.model, effort: input.effort }
          : await resolveCodexModelDefaults(
              connection,
              toolConfig.nativeDefaults,
              input.model,
              signal,
            )
      if (selected.effort === undefined)
        throw new Error(
          'The effective native model/effort defaults could not be resolved for this Fork.',
        )
      const forkConfiguration = { model: selected.model, effort: selected.effort }
      if (resume && input.witness && input.nativeSessionId) {
        const {
          initializedAt: _initializedAt,
          initializedPrefixHash: _initializedPrefixHash,
          initializedPrefixBytes: _initializedPrefixBytes,
          initializedPrefixRecords: _initializedPrefixRecords,
          ...originalWitness
        } = input.witness
        const freshWitness = {
          ...originalWitness,
          model: input.model,
          effort: input.effort,
          permissionMode: input.permissionMode,
        }
        await input.onCandidate(input.nativeSessionId, freshWitness)
        input = { ...input, witness: freshWitness }
      }
      const sourcePrefix = !resume
        ? await this.withNativeInspectionConnection(
            connection,
            input.cwd,
            signal,
            (reader, readSignal) =>
              this.readForkRollout(
                reader,
                input.source.nativeSessionId,
                input.source.nativeTurnId,
                input.cwd,
                readSignal,
                undefined,
                undefined,
              ),
          )
        : undefined
      if (sourcePrefix && sourcePrefix.prefixHash !== input.source.prefixHash)
        throw new Error('The complete native source context changed before Fork dispatch.')
      // Native config/read serializes an absent legacy workspace policy as null.
      // Forward only its actual structured value, preserving all other native config.
      const forkConfig = Object.fromEntries(
        Object.entries(toolConfig.config).filter(
          ([key, value]) =>
            key !== 'sandbox_workspace_write' ||
            (value !== null && typeof value === 'object' && !Array.isArray(value)),
        ),
      )
      const releaseEvents = connection.subscribeBackground((event) => {
        const params = Reflect.get(event, 'params'),
          method = Reflect.get(event, 'method')
        if (
          !dispatched ||
          !params ||
          typeof params !== 'object' ||
          !['hook/started', 'hook/completed'].includes(String(method))
        )
          return false
        const nativeThread = Reflect.get(params, 'threadId')
        if (
          typeof nativeThread !== 'string' ||
          ((threadId ?? provisional) && nativeThread !== (threadId ?? provisional))
        )
          return false
        provisional ??= nativeThread
        const run = Reflect.get(params, 'run'),
          hookId = run && typeof run === 'object' ? Reflect.get(run, 'id') : undefined
        if (typeof hookId !== 'string' || hookId.length > 1024) unconfirmed = true
        else if (method === 'hook/started') {
          if (hooks.size >= 64) unconfirmed = true
          else hooks.add(hookId)
        } else if (
          ['completed', 'failed', 'blocked', 'stopped'].includes(String(Reflect.get(run, 'status')))
        )
          hooks.delete(hookId)
        if (foregroundFinished) void owner?.settle().catch(() => undefined)
        return true
      })
      const releaseRequests = connection.subscribeServerRequests((request) => {
        const params = Reflect.get(request, 'params'),
          method = Reflect.get(request, 'method')
        if (!dispatched || typeof method !== 'string' || !params || typeof params !== 'object')
          return false
        const nativeThread = Reflect.get(params, 'threadId'),
          turnId = Reflect.get(params, 'turnId')
        if (
          typeof nativeThread !== 'string' ||
          ((threadId ?? provisional) && nativeThread !== (threadId ?? provisional))
        )
          return false
        provisional ??= nativeThread
        if (interactions.size >= 8) {
          unconfirmed = true
          return false
        }
        const work = this.runtime.connections
          .relayPermission(
            connection,
            request,
            method,
            params,
            input,
            nativeThread,
            typeof turnId === 'string' ? turnId : undefined,
            observation.signal,
            handled,
            approvalItems,
          )
          .catch(() => {
            unconfirmed = true
          })
        interactions.add(work)
        void work.finally(() => {
          interactions.delete(work)
          if (foregroundFinished) void owner?.settle().catch(() => undefined)
        })
        return true
      })
      owner = {
        executorId: connection.executorId,
        ...(threadId ? { nativeSessionId: threadId } : {}),
        pending: true,
        observation,
        settle: async () => {
          if (
            !foregroundFinished ||
            !threadId ||
            settling ||
            hooks.size ||
            interactions.size ||
            unconfirmed ||
            observation.signal.aborted ||
            !owner?.pending
          )
            return false
          settling = true
          try {
            const read = await connection.request(
              'thread/read',
              { threadId, includeTurns: false },
              { timeoutMs: 10_000, signal: observation.signal },
            )
            const thread = Reflect.get(Reflect.get(read, 'result') ?? {}, 'thread')
            if (
              Reflect.get(read, 'error') ||
              thread?.id !== threadId ||
              thread.status?.type !== 'idle' ||
              hooks.size ||
              interactions.size ||
              unconfirmed
            )
              return false
            input.reportNativeWork({ executorId: connection.executorId, state: 'settled' })
            owner.pending = false
            owner.release()
            if (this.runtime.nativeForkOwners.get(input.operationId) === owner)
              this.runtime.nativeForkOwners.delete(input.operationId)
            this.runtime.connections.scheduleIdleDisconnect()
            return true
          } finally {
            settling = false
          }
        },
        release: () => {
          releaseEvents()
          releaseRequests()
          observation.abort()
        },
      }
      this.runtime.nativeForkOwners.set(input.operationId, owner)
      await input.onDispatched(connection.executorId)
      const response = await connection.request(
        resume ? 'thread/resume' : 'thread/fork',
        {
          threadId: resume ? threadId : input.source.nativeSessionId,
          ...(!resume ? { lastTurnId: input.source.nativeCutId, deferGoalContinuation: true } : {}),
          cwd: input.cwd,
          excludeTurns: true,
          config: {
            ...forkConfig,
            ...(forkConfiguration.effort
              ? { model_reasoning_effort: forkConfiguration.effort }
              : {}),
          },
          ...toolConfig.nativePolicy,
          model: forkConfiguration.model,
          ...(input.leadInstructions !== undefined
            ? {
                developerInstructions: formatCodexStickyLeadDeveloperInstructions(
                  input.leadInstructions,
                ),
              }
            : {}),
        },
        {
          timeoutMs: 10_000,
          signal,
          onDispatch: () => {
            dispatched = true
            input.reportNativeWork({ executorId: connection.executorId, state: 'unknown' })
          },
        },
      )
      if (Reflect.get(response, 'error'))
        throw classifyAgentError(new Error(JSON.stringify(Reflect.get(response, 'error'))))
      const result = Reflect.get(response, 'result'),
        thread = result && Reflect.get(result, 'thread')
      if (
        !thread ||
        typeof thread.id !== 'string' ||
        (resume && thread.id !== input.nativeSessionId) ||
        thread.forkedFromId !== input.source.nativeSessionId ||
        (provisional && provisional !== thread.id)
      )
        throw new Error('Codex Fork acknowledgement did not match its exact lineage.')
      threadId = thread.id
      owner.nativeSessionId = threadId!
      if (!this.runtime.loadedThreadOwners.has(threadId!)) {
        this.runtime.connections.rememberThreadOwner(threadId!, {
          sessionId: input.sessionId,
          roleId: LEAD_ROLE_ID,
          mcpServerName: PACT_MCP_SERVER_NAMES.lead,
          externalMcpDisabled: input.readOnly === true,
          loadedWithExternalMcpServers: input.readOnly !== true && toolConfig.hasExternalMcpServers,
          sideChat: false,
          taskControls: false,
          delegateRoleDescription: buildDelegateRoleToolDescription(undefined),
        })
      }
      let witness: AgentNativeForkWitness = input.witness ?? {
        version: 'pact-native-fork-v1',
        nativeSessionId: threadId!,
        sourceNativeSessionId: input.source.nativeSessionId,
        sourceCutId: input.source.nativeCutId,
        sourcePrefixHash: input.source.prefixHash,
        candidatePrefixHash: input.source.prefixHash,
        idMap: sourcePrefix?.idMap ?? [],
        model: input.model,
        effort: input.effort,
        permissionMode: input.permissionMode,
      }
      await input.onCandidate(threadId!, witness)
      await this.runtime.connections.applyPermissionSettings(
        connection,
        threadId!,
        toolConfig.settingsPolicy,
        signal,
        response,
      )
      await this.applyForkModelSettings(connection, threadId!, forkConfiguration, signal)
      if (thread.status?.type !== 'idle' || hooks.size || interactions.size || unconfirmed)
        throw new Error(
          'Codex Fork startup work is not confirmed settled; the candidate was preserved.',
        )
      const prefix = await this.withNativeInspectionConnection(
        connection,
        input.cwd,
        signal,
        (reader, readSignal) =>
          this.readForkRollout(
            reader,
            threadId!,
            input.source.nativeTurnId,
            input.cwd,
            readSignal,
            witness,
          ),
      )
      const finalRead = await connection.request(
        'thread/read',
        { threadId, includeTurns: false },
        { timeoutMs: 10_000, signal },
      )
      const finalThread = Reflect.get(Reflect.get(finalRead, 'result') ?? {}, 'thread')
      if (
        Reflect.get(finalRead, 'error') ||
        finalThread?.id !== threadId ||
        finalThread.status?.type !== 'idle' ||
        hooks.size ||
        interactions.size ||
        unconfirmed
      )
        throw new Error('Codex Fork startup work changed during native readback.')
      witness = {
        ...witness,
        idMap: prefix.idMap,
        ...(prefix.nativeStorageRoot ? { nativeStorageRoot: prefix.nativeStorageRoot } : {}),
        ...(prefix.nativePath ? { nativePath: prefix.nativePath } : {}),
        initializedAt: new Date().toISOString(),
        initializedPrefixHash: prefix.rawHash,
        initializedPrefixBytes: prefix.rawBytes,
        initializedPrefixRecords: prefix.rawRecords,
      }
      await input.onCandidate(threadId!, witness)
      input.reportNativeWork({ executorId: connection.executorId, state: 'settled' })
      owner.pending = false
      const existingForkOwner = this.runtime.loadedThreadOwners.get(threadId!)
      this.runtime.connections.rememberThreadOwner(
        threadId!,
        existingForkOwner ?? {
          sessionId: input.sessionId,
          roleId: LEAD_ROLE_ID,
          mcpServerName: PACT_MCP_SERVER_NAMES.lead,
          externalMcpDisabled: input.readOnly === true,
          loadedWithExternalMcpServers: input.readOnly !== true && toolConfig.hasExternalMcpServers,
          sideChat: false,
          taskControls: false,
          delegateRoleDescription: buildDelegateRoleToolDescription(undefined),
        },
      )
      // Explicit fork settings are not evidence of the CLI defaults.
      this.runtime.connections.rememberThread(threadId!, {
        ...(input.model === null
          ? { defaultModel: forkConfiguration.model, defaultEffort: forkConfiguration.effort }
          : {}),
        ...forkConfiguration,
      })
      return { nativeSessionId: threadId!, witness }
    } finally {
      foregroundFinished = true
      this.runtime.running = false
      if (owner?.pending && dispatched) void owner.settle().catch(() => undefined)
      if (owner && (!dispatched || !owner.pending)) {
        owner.release()
        this.runtime.nativeForkOwners.delete(input.operationId)
      }
      this.runtime.connections.scheduleIdleDisconnect()
    }
  }

  probeNativeInputs(input: AgentNativeInputProbeInput, signal: AbortSignal): Promise<void> {
    return this.beginNativeInputsCheck(input, signal).result
  }

  beginNativeInputsCheck(
    input: AgentNativeInputProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<void> {
    return this.runtime.beginNativeCheck(
      signal,
      (checkSignal) => this.readNativeInputs(input, checkSignal),
      context,
    )
  }

  private async readNativeInputs(
    input: AgentNativeInputProbeInput,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      !input.nativeTurnId ||
      input.unresolvedInputIds.length > 64 ||
      input.unresolvedInputIds.some((id) => !/^[a-f\d-]{36}$/iu.test(id))
    )
      throw new AgentExecutionError('protocol_error', 'Invalid native input receipt scope.', false)
    const pending = new Set(input.unresolvedInputIds)
    if (!pending.size) return
    clearTimeout(this.runtime.idleTimer)
    this.runtime.idleTimer = undefined
    try {
      const connection = await this.runtime.connections.ensureConnection(input.cwd, signal)
      this.runtime.nativeCheck.recordPhysicalOwner(signal, { kind: 'shared_rpc' })
      await this.runtime.connections.initializeConnection(connection, signal)
      await this.withNativeInspectionConnection(
        connection,
        input.cwd,
        signal,
        async (reader, readSignal) => {
          for await (const entry of this.readNativeItems(
            reader,
            input.nativeSessionId,
            input.nativeTurnId,
            readSignal,
            10_000,
            8 * 1024 * 1024,
          )) {
            const item = Reflect.get(entry, 'item')
            if (
              Reflect.get(entry, 'turnId') !== input.nativeTurnId ||
              !item ||
              typeof item !== 'object' ||
              Reflect.get(item, 'type') !== 'userMessage'
            )
              continue
            const id = Reflect.get(item, 'clientId')
            if (typeof id !== 'string' || !pending.has(id)) continue
            input.recordConsumption(id)
            pending.delete(id)
            if (!pending.size) break
          }
        },
      )
    } finally {
      this.runtime.connections.scheduleIdleDisconnect()
    }
  }

  probeNativeStatus(input: AgentNativeProbeInput, signal: AbortSignal): Promise<NativeProbeResult> {
    return this.beginNativeStatusCheck(input, signal).result
  }

  beginNativeStatusCheck(
    input: AgentNativeProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<NativeProbeResult> {
    return this.runtime.beginNativeCheck(
      signal,
      (checkSignal) => this.readNativeStatus(input, checkSignal),
      context,
    )
  }

  private async readNativeStatus(
    input: AgentNativeProbeInput,
    signal: AbortSignal,
  ): Promise<NativeProbeResult> {
    const identity = probeIdentity(input)
    const readCachedEphemeralTerminal = () =>
      this.runtime.ephemeralTerminalRunIds.has(input.requestId)
        ? readConfirmedTerminalEvidence(
            this.runtime.terminalEvidence,
            input,
            identity,
            this.runtime.connection?.executorId ?? '',
          )
        : undefined
    const cachedEphemeral = readCachedEphemeralTerminal()
    if (cachedEphemeral) return cachedEphemeral
    const owner = [...this.runtime.nativeBackground].find(
      (candidate) =>
        candidate.input.runId === input.requestId &&
        candidate.primaryThreadId === input.nativeSessionId &&
        (candidate.input.bindingGeneration ?? 1) === input.bindingGeneration,
    )
    clearTimeout(this.runtime.idleTimer)
    this.runtime.idleTimer = undefined
    try {
      const connection = await this.runtime.connections.ensureConnection(input.cwd, signal)
      this.runtime.nativeCheck.recordPhysicalOwner(signal, { kind: 'shared_rpc' })
      await this.runtime.connections.initializeConnection(connection, signal)
      const response = await connection.request(
        'thread/read',
        { threadId: input.nativeSessionId, includeTurns: false },
        { timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS, signal },
      )
      const error = Reflect.get(response, 'error')
      if (error) {
        const latestEphemeral = readCachedEphemeralTerminal()
        if (latestEphemeral) return latestEphemeral
        if (isCodexMissingThreadRpcError(error, input.nativeSessionId))
          return { kind: 'missing', identity, source: 'native_error' }
        throw classifyCodexRpcError(error, 'Codex rejected thread/read.')
      }
      const result = Reflect.get(response, 'result')
      const thread =
        result && typeof result === 'object' ? Reflect.get(result, 'thread') : undefined
      const threadId = thread && typeof thread === 'object' ? Reflect.get(thread, 'id') : undefined
      if (threadId !== input.nativeSessionId)
        throw new AgentExecutionError(
          'protocol_error',
          'Codex returned an unexpected Native Session.',
          false,
        )
      observeThreadTitle(thread, input.observeNativeTitle)
      const ephemeralThread =
        thread && typeof thread === 'object' && Reflect.get(thread, 'ephemeral') === true
      const confirmed = readConfirmedTerminalEvidence(
        this.runtime.terminalEvidence,
        input,
        identity,
        connection.executorId,
      )
      if (confirmed) {
        if (
          confirmed.output?.completeness === 'complete' ||
          !confirmed.identity.nativeTurnId ||
          ephemeralThread
        )
          return confirmed
        try {
          const output = await this.readNativeOutput(
            connection,
            input.nativeSessionId,
            confirmed.identity.nativeTurnId,
            { ...input, nativeTurnId: confirmed.identity.nativeTurnId },
            signal,
            confirmed.outcome === 'completed',
          )
          return { ...confirmed, ...(output ? { output } : {}) }
        } catch {
          return confirmed
        }
      }
      if (ephemeralThread) {
        return resolveEphemeralCodexProbe(this.runtime, connection, owner, thread, input, identity)
      }
      // A fresh App Server's historical interrupted/notLoaded projection is not
      // evidence that another executor stopped. Preserve text independently.
      // The unknown-delivery case may have no Turn ACK. Match the original
      // client request through bounded item pages, never a guessed latest Turn.
      let matchedNativeTurnId = input.nativeTurnId
      if (!matchedNativeTurnId) {
        matchedNativeTurnId = await this.withNativeInspectionConnection(
          connection,
          input.cwd,
          signal,
          async (reader, readSignal) => {
            const matches = new Set<string>()
            for await (const entry of this.readNativeItems(
              reader,
              input.nativeSessionId,
              undefined,
              readSignal,
              10_000,
              8 * 1024 * 1024,
            )) {
              const item = Reflect.get(entry, 'item')
              if (
                item &&
                typeof item === 'object' &&
                Reflect.get(item, 'type') === 'userMessage' &&
                Reflect.get(item, 'clientId') === input.requestId &&
                typeof Reflect.get(entry, 'turnId') === 'string'
              )
                matches.add(Reflect.get(entry, 'turnId'))
            }
            return matches.size === 1 ? [...matches][0] : undefined
          },
        )
      }
      const matchedInput = { ...input, nativeTurnId: matchedNativeTurnId }
      const turns = await this.readNativeTurns(
        connection,
        input.nativeSessionId,
        signal,
        matchedNativeTurnId,
      )
      if (
        owner?.connection === connection &&
        input.executorId === owner.connection.executorId &&
        Array.isArray(turns)
      ) {
        const matched = matchingTurn(turns, matchedInput)
        const matchedId = matched ? Reflect.get(matched, 'id') : undefined
        if (
          typeof matchedId === 'string' &&
          (!owner.primaryTurnId || owner.primaryTurnId === matchedId)
        ) {
          owner.primaryTurnId = matchedId
          connection.replayBackgroundNotifications()
          const observedTerminal = this.runtime.terminalEvidence.get(input.requestId)
          if (observedTerminal) {
            this.runtime.terminalEvidence.delete(input.requestId)
            this.runtime.terminalEvidence.set(input.requestId, observedTerminal)
          }
          if (observedTerminal) return observedTerminal
        }
        if (
          matched &&
          typeof matchedId === 'string' &&
          Reflect.get(matched, 'status') === 'inProgress'
        )
          return {
            kind: owner.interactions.size ? 'waiting_user' : 'running',
            identity: {
              ...identity,
              nativeTurnId: matchedId,
              executorId: this.runtime.executorId,
            },
            source: 'live_runtime',
          }
      }
      const matched = Array.isArray(turns) ? matchingTurn(turns, matchedInput) : undefined
      const matchedId = matched ? Reflect.get(matched, 'id') : undefined
      const outcome = matched ? storedTurnOutcome(matched) : undefined
      const matchedIndex = Array.isArray(turns) && matched ? turns.indexOf(matched) : -1
      const threadStatus =
        thread && typeof thread === 'object' ? Reflect.get(thread, 'status') : undefined
      const active =
        threadStatus &&
        typeof threadStatus === 'object' &&
        Reflect.get(threadStatus, 'type') === 'active'
      const historyReady =
        threadStatus &&
        typeof threadStatus === 'object' &&
        !Array.isArray(threadStatus) &&
        ['idle', 'notLoaded'].includes(Reflect.get(threadStatus, 'type'))
      if (
        outcome &&
        typeof matchedId === 'string' &&
        matchedIndex >= 0 &&
        historyReady &&
        Array.isArray(turns) &&
        turns
          .slice(matchedIndex + 1)
          .every(
            (turn) => turn && typeof turn === 'object' && storedTurnOutcome(turn) !== undefined,
          )
      ) {
        // Completion metadata is projected from a persisted native terminal
        // event, unlike default Completed/Interrupted or this process's notLoaded.
        // Body recovery has its own limits and cannot undo known termination.
        let recovered: Extract<NativeProbeResult, { kind: 'ended' }>['output']
        try {
          recovered = await this.readNativeOutput(
            connection,
            input.nativeSessionId,
            matchedId,
            matchedInput,
            signal,
            outcome === 'completed',
          )
        } catch {
          /* Known ending remains usable if its body cannot be read safely. */
        }
        return {
          kind: 'ended',
          source: 'stored_terminal',
          outcome,
          identity: { ...identity, nativeTurnId: matchedId },
          ...(recovered ? { output: recovered } : {}),
        }
      }
      let output: Extract<NativeProbeResult, { kind: 'no_evidence' }>['output']
      try {
        if (typeof matchedId === 'string')
          output = await this.readNativeOutput(
            connection,
            input.nativeSessionId,
            matchedId,
            matchedInput,
            signal,
          )
      } catch {
        // An unavailable answer does not change the native-state evidence.
      }
      return {
        kind: 'no_evidence',
        identity:
          typeof matchedId === 'string' ? { ...identity, nativeTurnId: matchedId } : identity,
        reason: active
          ? 'The native session still reports active work.'
          : !historyReady
            ? 'The native check returned an unsupported Thread status.'
            : outcome
              ? 'The native session has a later Turn without reliable terminal metadata.'
              : 'Native history has no explicit terminal metadata for this Turn.',
        ...(output ? { output } : {}),
      }
    } catch (error) {
      const latestEphemeral = readCachedEphemeralTerminal()
      if (latestEphemeral) return latestEphemeral
      return {
        kind: 'no_evidence',
        identity,
        reason: safeNativePermissionText(
          `Native status check failed: ${error instanceof Error ? error.message : 'No reliable response was received.'}`,
          240,
        ),
      }
    } finally {
      this.runtime.connections.scheduleIdleDisconnect()
    }
  }

  /** Cold native reads retain their complete-history work budget and never hydrate a full Thread. */
  private async *nativePages(
    connection: CodexAppServerConnection,
    method: 'thread/turns/list' | 'thread/items/list',
    params: object,
    signal: AbortSignal,
    maxItems: number,
    maxBytes: number,
  ): AsyncGenerator<object> {
    let cursor: string | undefined
    let count = 0
    let bytes = 0
    do {
      // oxlint-disable-next-line no-await-in-loop -- Native opaque cursor pages are ordered.
      const response = await connection.request(
        method,
        { limit: 25, sortDirection: 'asc', ...params, ...(cursor ? { cursor } : {}) },
        { timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS, signal },
      )
      const result = Reflect.get(response, 'result')
      const data = result && typeof result === 'object' ? Reflect.get(result, 'data') : undefined
      const next =
        result && typeof result === 'object' ? Reflect.get(result, 'nextCursor') : undefined
      if (
        Reflect.get(response, 'error') ||
        !Array.isArray(data) ||
        data.length > (Reflect.get(params, 'limit') ?? 25) ||
        (next != null && (typeof next !== 'string' || !next || next.length > 8192)) ||
        (next != null && (next === cursor || !data.length))
      )
        throw new AgentExecutionError('protocol_error', 'Invalid native history page.', false)
      for (const entry of data) {
        bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8')
        if (++count > maxItems || bytes > maxBytes)
          throw new AgentExecutionError(
            'response_too_large',
            'The complete native read exceeded its technical budget; it was not truncated.',
            false,
          )
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
          throw new AgentExecutionError('protocol_error', 'Invalid native history entry.', false)
        yield entry
      }
      cursor = next ?? undefined
    } while (cursor)
  }

  private async readNativeTurns(
    connection: CodexAppServerConnection,
    threadId: string,
    signal: AbortSignal,
    targetTurnId?: string,
  ): Promise<object[]> {
    const turns: object[] = []
    const identities = new Set<string>()
    for await (const turn of this.nativePages(
      connection,
      'thread/turns/list',
      { threadId, itemsView: 'notLoaded', sortDirection: 'desc' },
      signal,
      1000,
      1024 * 1024,
    )) {
      const id = Reflect.get(turn, 'id')
      if (typeof id !== 'string' || !id || id.length > 1024 || identities.has(id))
        throw new AgentExecutionError('protocol_error', 'Invalid native Turn identity.', false)
      identities.add(id)
      turns.push(turn)
      // Older Turns cannot affect this request's terminal safety. Long native
      // histories therefore do not force Rebuild just to check a recent Turn.
      if (id === targetTurnId) break
    }
    return turns.toReversed()
  }

  private readNativeItems(
    connection: CodexAppServerConnection,
    threadId: string,
    turnId: string | undefined,
    signal: AbortSignal,
    maxItems: number,
    maxBytes: number,
  ): AsyncGenerator<object> {
    return this.nativePages(
      connection,
      'thread/items/list',
      { threadId, limit: 1, ...(turnId ? { turnId } : {}) },
      signal,
      maxItems,
      maxBytes,
    )
  }

  private async readNativeOutput(
    connection: CodexAppServerConnection,
    threadId: string,
    turnId: string,
    input: AgentNativeProbeInput,
    signal: AbortSignal,
    complete = false,
  ): Promise<Extract<NativeProbeResult, { kind: 'no_evidence' }>['output']> {
    return this.withNativeInspectionConnection(
      connection,
      input.cwd,
      signal,
      async (reader, readSignal) => {
        const items: object[] = []
        for await (const entry of this.readNativeItems(
          reader,
          threadId,
          turnId,
          readSignal,
          128,
          8 * 1024 * 1024,
        )) {
          const item = Reflect.get(entry, 'item')
          if (Reflect.get(entry, 'turnId') !== turnId || !item || typeof item !== 'object')
            throw new AgentExecutionError(
              'protocol_error',
              'Native answer ownership mismatch.',
              false,
            )
          items.push(item)
        }
        return historicalOutput([{ id: turnId, items, itemsView: 'full' }], input, complete)
      },
    )
  }

  private async withNativeInspectionConnection<T>(
    live: CodexAppServerConnection,
    cwd: string,
    signal: AbortSignal,
    read: (
      reader: CodexAppServerConnection,
      readSignal: AbortSignal,
      disabledProbeFeatures: readonly string[],
    ) => Promise<T>,
    options: {
      disableProbeFeatures?: boolean
      nativeIdentity?: boolean
      beforeInitialize?: (reader: CodexAppServerConnection) => void
    } = {},
  ): Promise<T> {
    if (
      this.runtime.nativeInspection?.connection &&
      !this.runtime.nativeInspection.connection.isOpen
    ) {
      const staleConnection = this.runtime.nativeInspection.connection
      if (staleConnection.isPhysicallyReleased || staleConnection.recheckPhysicalRelease()) {
        await staleConnection.whenPhysicallyReleased()
      }
    }
    if (
      this.runtime.nativeInspection ||
      this.runtime.disposed ||
      !this.runtime.processStorageRoot ||
      this.runtime.connection !== live
    )
      throw new AgentExecutionError(
        'runtime_incompatible',
        'The bounded native history reader is unavailable.',
        false,
      )
    const controller = new AbortController()
    const readSignal = AbortSignal.any([signal, controller.signal])
    const deadline = setTimeout(() => controller.abort(), 10_000)
    this.runtime.nativeCheck.recordPhysicalOwner(signal, { kind: 'inspection_pending' })
    const owner: NonNullable<CodexAdapterRuntime['nativeInspection']> = {
      signal: readSignal,
      controller,
      connection: undefined,
      task: Promise.resolve(undefined),
    }
    const physical = Promise.withResolvers<void>()
    this.runtime.nativeCheck.observeRequest(signal, physical.promise)
    this.runtime.nativeInspection = owner
    let inspectionFinalized = false
    const finalizeInspectionOwner = (): void => {
      if (inspectionFinalized) return
      inspectionFinalized = true
      if (this.runtime.nativeInspection === owner) {
        this.runtime.nativeInspection = undefined
        this.runtime.connections.scheduleIdleDisconnect()
      }
      this.runtime.nativeCheck.recordPhysicalOwner(signal, { kind: 'shared_rpc' })
      physical.resolve()
    }
    const closeInspectionConnection = async (): Promise<void> => {
      const conn = owner.connection
      if (!conn) {
        finalizeInspectionOwner()
        return
      }
      try {
        // A failed physical close keeps this same inspection owner reserved until late release confirms.
        owner.closing = this.runtime.connections.closeConnection(
          conn,
          new Error('Read-only native history inspection finished.'),
        )
        await owner.closing
        finalizeInspectionOwner()
      } catch (closeError) {
        if (conn.isPhysicallyReleased) {
          finalizeInspectionOwner()
        } else {
          void conn.whenPhysicallyReleased().then(finalizeInspectionOwner)
        }
        throw closeError
      }
    }
    // Install the entire lifecycle task before invoking a possibly asynchronous factory.
    const task = Promise.resolve().then(async () => {
      try {
        if (readSignal.aborted || this.runtime.disposed || this.runtime.connection !== live)
          throw new AgentExecutionError(
            'agent_process_crash',
            'The native history reader was cancelled before preparation.',
            false,
          )
        const checkContext = this.runtime.nativeCheck.contextFor(signal)
        const owned = this.runtime.processFactory
          ? { ...(await this.runtime.connections.injectedProcess(cwd)), disabledProbeFeatures: [] }
          : await this.runtime.connections.startProcess(
              cwd,
              this.runtime.processStorageRoot,
              undefined,
              readSignal,
              { ephemeral: !checkContext, disableProbeFeatures: options.disableProbeFeatures },
            )
        if (owned.child === this.runtime.connectionProcess)
          throw new AgentExecutionError(
            'protocol_error',
            'The read-only process factory reused the live executor.',
            false,
          )
        const connection = new CodexAppServerConnection(
          owned.child,
          undefined,
          owned.close,
          this.runtime.ipcTraffic,
          () =>
            !this.runtime.disposed &&
            !readSignal.aborted &&
            this.runtime.nativeInspection === owner &&
            this.runtime.connection === live,
          undefined,
          undefined,
          owned.isReleased || owned.whenReleased
            ? {
                isReleased: owned.isReleased,
                whenReleased: owned.whenReleased,
                needsReleaseProbe: owned.needsReleaseProbe,
              }
            : undefined,
        )
        if (this.runtime.shutdownDeadlineAt !== undefined)
          connection.capShutdownDeadline(this.runtime.shutdownDeadlineAt)
        owner.connection = connection
        if (checkContext && owned.physicalWitness) {
          try {
            const witness = await owned.physicalWitness(checkContext.operationId)
            checkContext.recordPhysicalOwner({ kind: 'inspection_group', witness })
          } catch {
            // Missing/oversized identity proof stays pending across restart; normal close is still required.
          }
        }
        if (readSignal.aborted || this.runtime.disposed || this.runtime.connection !== live)
          throw new AgentExecutionError(
            'agent_process_crash',
            'The native history reader was cancelled before initialization.',
            false,
          )
        options.beforeInitialize?.(connection)
        const initialized = await connection.request(
          'initialize',
          {
            clientInfo: options.nativeIdentity
              ? { name: 'pact', title: 'Pact', version: '0.0.0' }
              : {
                  name: 'pact-native-reader',
                  title: 'Pact native history reader',
                  version: '0.0.0',
                },
            capabilities: {
              experimentalApi: true,
              optOutNotificationMethods: [...CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS],
            },
          },
          { timeoutMs: 10_000, signal: readSignal },
        )
        if (!Reflect.has(initialized, 'result') || Reflect.get(initialized, 'error'))
          throw new AgentExecutionError(
            'protocol_error',
            'The native history reader did not initialize.',
            false,
          )
        if (readSignal.aborted || this.runtime.disposed || this.runtime.connection !== live)
          throw new AgentExecutionError(
            'agent_process_crash',
            'The native history reader was cancelled before its initialization acknowledgement.',
            false,
          )
        await connection.notify('initialized', {}, { signal: readSignal })
        return await read(connection, readSignal, owned.disabledProbeFeatures)
      } finally {
        clearTimeout(deadline)
        controller.abort()
        await closeInspectionConnection()
      }
    })
    owner.task = task
    return await task
  }

  /** Resolve Native defaults on an isolated reader. Windows accepts only its exact read-only receipt. */
  async readNativeDefaultPermissionSettings(
    live: CodexAppServerConnection,
    signal: AbortSignal,
    configDigest: string,
    options?: { readOnly: boolean },
  ): Promise<CodexPermissionProbe> {
    const windows = process.platform === 'win32'
    const cwd = this.runtime.processCwd,
      storageRoot = this.runtime.processStorageRoot,
      environmentKey = this.runtime.processEnvironmentKey
    const refusal = new PermissionModeRejectedError(
      'Native default permissions could not be safely resolved. Choose Ask for approval or configure a native permissions profile; no task was submitted.',
    )
    if (!cwd || !storageRoot || !environmentKey || this.runtime.connection !== live) throw refusal
    const current = (): boolean =>
      !signal.aborted &&
      !this.runtime.disposed &&
      live.isOpen &&
      this.runtime.connection === live &&
      this.runtime.processCwd === cwd &&
      this.runtime.processStorageRoot === storageRoot &&
      this.runtime.processEnvironmentKey === environmentKey &&
      codexEnvironmentKey(
        this.runtime.executablePath,
        cwd,
        codexProcessEnvironment(storageRoot),
      ) === environmentKey
    let unexpected = false,
      releaseEvents: (() => void) | undefined,
      releaseRequests: (() => void) | undefined
    try {
      // A stopped probe can still own the sole reader until physical close completes.
      const retiring = this.runtime.nativeInspection
      if (retiring?.signal.aborted) await retiring.task.catch(() => undefined)
      if (!current()) throw refusal
      const policy = await this.withNativeInspectionConnection(
        live,
        cwd,
        signal,
        async (reader, readSignal, disabledProbeFeatures) => {
          const readConfig = async (connection: CodexAppServerConnection): Promise<object> => {
            if (!current() || unexpected) throw refusal
            const response = await connection.request(
              'config/read',
              { cwd, includeLayers: false },
              { timeoutMs: 10_000, signal: readSignal },
            )
            const result = Reflect.get(response, 'result')
            if (
              Reflect.get(response, 'error') ||
              !result ||
              typeof result !== 'object' ||
              Array.isArray(result) ||
              Buffer.byteLength(JSON.stringify(result)) > 64 * 1024
            )
              throw refusal
            return result
          }
          const before = await readConfig(reader)
          const liveBefore = await readConfig(live)
          const config = Reflect.get(liveBefore, 'config')
          if (!matchesPermissionReaderConfig(before, liveBefore, disabledProbeFeatures))
            throw refusal
          if (!config || typeof config !== 'object' || Array.isArray(config)) throw refusal
          if (codexSettingsDigest(config) !== configDigest) throw refusal
          const servers = Reflect.get(config, 'mcp_servers')
          if (servers != null && (typeof servers !== 'object' || Array.isArray(servers)))
            throw refusal
          // Probes must never start configured MCPs. The actual role Thread retains them.
          const disabled = disableCodexMcpServers(Object.keys(servers ?? {}))
          for (const key of ['hooks', 'mcp_servers', 'plugins']) {
            const value = Reflect.get(config, key)
            if (
              !windows &&
              (value == null || key === 'mcp_servers' || disabledProbeFeatures.includes(key))
            )
              continue
            if (key === 'hooks') {
              if (!Object.hasOwn(config, key)) throw refusal
              if (value === null) continue
            }
            if (
              !value ||
              typeof value !== 'object' ||
              Array.isArray(value) ||
              Object.keys(value).length
            )
              throw refusal
          }
          const hookReply = await reader.request(
            'hooks/list',
            { cwds: [cwd] },
            { timeoutMs: 10_000, signal: readSignal },
          )
          const hooks = Reflect.get(Reflect.get(hookReply, 'result') ?? {}, 'data')
          if (
            Reflect.get(hookReply, 'error') ||
            !Array.isArray(hooks) ||
            hooks.length !== 1 ||
            hooks[0]?.cwd !== cwd ||
            !['hooks', 'warnings', 'errors'].every(
              (key) => Array.isArray(hooks[0][key]) && hooks[0][key].length === 0,
            )
          )
            throw refusal
          if (!current() || unexpected) throw refusal
          const response = await reader.request(
            'thread/start',
            {
              cwd,
              ephemeral: true,
              allowProviderModelFallback: false,
              ...(options?.readOnly ? { sandbox: 'read-only' } : {}),
              ...(Object.keys(disabled).length ? { config: disabled } : {}),
            },
            { timeoutMs: 10_000, signal: readSignal },
          )
          const result = Reflect.get(response, 'result'),
            thread = result && typeof result === 'object' && Reflect.get(result, 'thread'),
            sandbox = result && Reflect.get(result, 'sandbox'),
            profile = result && Reflect.get(result, 'activePermissionProfile')
          if (
            Reflect.get(response, 'error') ||
            !thread ||
            typeof thread.id !== 'string' ||
            !thread.id ||
            thread.id.length > 1024 ||
            this.runtime.loadedThreadIds.has(thread.id) ||
            thread.ephemeral !== true ||
            thread.cwd !== cwd ||
            (options?.readOnly && sandbox?.type !== 'readOnly') ||
            (windows &&
              (!['untrusted', 'on-failure', 'on-request', 'never'].includes(
                result.approvalPolicy,
              ) ||
                !['user', 'auto_review'].includes(result.approvalsReviewer) ||
                sandbox?.type !== 'readOnly' ||
                sandbox.networkAccess !== false ||
                Object.keys(sandbox).length !== 2 ||
                profile?.id !== ':read-only' ||
                profile.extends !== null)) ||
            !isDeepStrictEqual(before, await readConfig(reader)) ||
            !isDeepStrictEqual(liveBefore, await readConfig(live)) ||
            !current() ||
            unexpected
          )
            throw refusal
          return { baseline: permissionReadback(response), probeThreadId: thread.id }
        },
        {
          disableProbeFeatures: true,
          nativeIdentity: true,
          beforeInitialize: (reader) => {
            const retire = (): void => {
              unexpected = true
              void reader.close(refusal).catch(() => undefined)
            }
            releaseEvents = reader.subscribeBackground((message) => {
              if (/^(?:(?:hook|turn|item)\/|error$)/u.test(String(Reflect.get(message, 'method'))))
                retire()
              return false
            })
            releaseRequests = reader.subscribeServerRequests(() => {
              retire()
              return true
            })
          },
        },
      )
      // The inspection's finally has already physically closed its independent process.
      if (!current() || unexpected) throw refusal
      return policy
    } catch {
      if (signal.aborted)
        throw new AgentExecutionError(
          'user_stopped',
          'Permission update was cancelled. No task was submitted.',
          false,
        )
      throw refusal
    } finally {
      releaseEvents?.()
      releaseRequests?.()
    }
  }

  async discoverSkills(
    cwd: string,
    signal: AbortSignal,
  ): Promise<import('@pact/contracts').SkillBinding[]> {
    signal.throwIfAborted()
    const connection = await this.runtime.connections.ensureConnection(cwd, signal)
    await this.runtime.connections.initializeConnection(connection, signal)
    const reply = await connection.request(
      'skills/list',
      { cwds: [cwd], forceReload: true },
      { timeoutMs: 10_000, signal },
    )
    const error = Reflect.get(reply, 'error')
    if (error) throw new Error('Codex could not provide its native Skill catalog.')
    const result = nativeCodexSkillListSchema.parse(Reflect.get(reply, 'result'))
    const entry = result?.data?.find((value) => value.cwd === cwd)
    if (!entry || entry.errors.length)
      throw new Error(
        'Codex reported incomplete Skill discovery. Refresh after correcting its native configuration.',
      )
    return nativeSkillCatalog('codex', cwd, this.runtime.executablePath, entry.skills)
  }

  async enrichTitle(
    input: AgentTitleEnrichmentInput,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (this.runtime.disposed || signal.aborted) return undefined
    try {
      const connection = this.runtime.connection
      if (!connection?.isOpen || this.runtime.processCwd !== input.cwd) return undefined
      const response = await connection.request(
        'thread/read',
        { threadId: input.nativeSessionId, includeTurns: false },
        { timeoutMs: CODEX_TITLE_TIMEOUT_MS, signal },
      )
      const result = Reflect.get(response, 'result')
      const thread = result && typeof result === 'object' ? Reflect.get(result, 'thread') : null
      if (
        Reflect.get(response, 'error') ||
        !thread ||
        Reflect.get(thread, 'id') !== input.nativeSessionId ||
        this.runtime.connection !== connection ||
        signal.aborted
      )
        return undefined
      observeThreadTitle(thread, input.observeNativeTitle)
      return threadTitle(thread)
    } catch {
      return undefined
    }
  }

  async setNativeTitle(
    input: import('@pact/agent-runtime').AgentNativeTitleInput,
    signal: AbortSignal,
  ): Promise<'synchronized' | 'unavailable' | 'unknown_delivery'> {
    const connection = this.runtime.connection
    if (
      this.runtime.disposed ||
      signal.aborted ||
      !this.runtime.initialized ||
      !connection?.isOpen ||
      this.runtime.processCwd !== input.cwd ||
      !input.isCurrent() ||
      Buffer.byteLength(JSON.stringify({ threadId: input.nativeSessionId, name: input.title })) >
        8192
    )
      return 'unavailable'
    // A lost metadata ACK may still finish in this executor. Do not race it with
    // another write; the next normal connection reconciles the latest Pact value.
    if (this.runtime.uncertainTitleExecutor === connection.executorId) return 'unknown_delivery'
    let dispatched = false
    const request = async (method: string, params: object, write = false): Promise<object> => {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), CODEX_TITLE_TIMEOUT_MS)
      try {
        return await connection.request(method, params, {
          timeoutMs: CODEX_TITLE_TIMEOUT_MS,
          signal: AbortSignal.any([signal, deadline.signal]),
          ...(write
            ? {
                canDispatch: () =>
                  this.runtime.connection === connection &&
                  connection.isOpen &&
                  !signal.aborted &&
                  input.isCurrent(),
                onDispatch: () => {
                  dispatched = true
                },
              }
            : {}),
        })
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      const read = await request('thread/read', {
        threadId: input.nativeSessionId,
        includeTurns: false,
      })
      const thread = Reflect.get(Reflect.get(read, 'result') ?? {}, 'thread')
      if (
        Reflect.get(read, 'error') ||
        !thread ||
        Reflect.get(thread, 'id') !== input.nativeSessionId ||
        this.runtime.connection !== connection ||
        !connection.isOpen ||
        signal.aborted ||
        !input.isCurrent()
      )
        return 'unavailable'
      if (Reflect.get(thread, 'name') === input.title) return 'synchronized'
      const response = await request(
        'thread/name/set',
        { threadId: input.nativeSessionId, name: input.title },
        true,
      )
      if (Reflect.get(response, 'error')) return 'unavailable'
      if (!Reflect.has(response, 'result')) {
        this.runtime.uncertainTitleExecutor = connection.executorId
        return 'unknown_delivery'
      }
      return 'synchronized'
    } catch {
      if (dispatched) {
        this.runtime.uncertainTitleExecutor = connection.executorId
        return 'unknown_delivery'
      }
      return 'unavailable'
    }
  }
}

// Compare only after verifying every actual reader override. Preserve both raw
// snapshots for independent drift checks after the ephemeral thread starts.
function matchesPermissionReaderConfig(
  reader: object,
  live: object,
  disabled: readonly string[],
): boolean {
  if (!disabled.length) return isDeepStrictEqual(reader, live)
  const copy = structuredClone(reader)
  const config = Reflect.get(copy, 'config')
  const liveConfig = Reflect.get(live, 'config')
  const features = config?.features
  if (!features || typeof features !== 'object' || Array.isArray(features) || !liveConfig)
    return false
  const origins = Reflect.get(copy, 'origins')
  const liveOrigins = Reflect.get(live, 'origins')
  let readerFlagsVersion: string | undefined
  for (const name of disabled) {
    if (name === 'code_mode_interrupt' || features[name] !== false) return false
    if (Object.hasOwn(liveConfig.features ?? {}, name)) features[name] = liveConfig.features[name]
    else delete features[name]
    const key = 'features.' + name
    if (origins && typeof origins === 'object' && !Array.isArray(origins)) {
      if (Object.hasOwn(origins, key)) {
        const origin = origins[key]
        if (origin?.name?.type !== 'sessionFlags' || typeof origin.version !== 'string')
          return false
        readerFlagsVersion ??= origin.version
        if (origin.version !== readerFlagsVersion) return false
      }
      if (Object.hasOwn(liveOrigins ?? {}, key)) origins[key] = liveOrigins[key]
      else delete origins[key]
    }
  }
  // The reader overrides change the hash of the entire sessionFlags layer.
  const key = 'features.code_mode_interrupt'
  const liveVersion = liveOrigins?.[key]?.version
  if (
    readerFlagsVersion !== undefined &&
    typeof liveVersion === 'string' &&
    isDeepStrictEqual(origins?.[key], {
      name: { type: 'sessionFlags' },
      version: readerFlagsVersion,
    }) &&
    isDeepStrictEqual(liveOrigins[key], { name: { type: 'sessionFlags' }, version: liveVersion })
  )
    origins[key].version = liveVersion
  if (Object.keys(features).length === 0 && liveConfig.features == null) {
    if (Object.hasOwn(liveConfig, 'features')) config.features = liveConfig.features
    else delete config.features
  }
  return isDeepStrictEqual(copy, live)
}
