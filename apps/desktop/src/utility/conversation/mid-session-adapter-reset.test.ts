/* oxlint-disable typescript/no-unsafe-type-assertion -- Minimal ACP connection double exercising real AgySessionBootstrapper reset-to-default logic. */
import { describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'

import type { AgyAcpConnection } from './agy-acp-connection.js'
import type { AcpSessionDescriptor } from './agy/types.js'
import type { CodexAppServerConnection } from './codex-app-server-connection.js'

import { AgySessionBootstrapper } from './agy/session-bootstrap.js'
import { resolveCodexModelDefaults } from './codex/connection-and-settings.js'
import {
  buildCodexStartupRequest,
  buildCodexTurnStartParams,
  resolveCodexThreadConfiguration,
  resolveLoadedCodexConfiguration,
} from './codex/types.js'

describe('Batch 3A adapter reset-to-default regressions (Codex & Antigravity)', () => {
  it('Codex: preserves initial thread defaultModel/defaultEffort and restores them when explicit overrides reset to null', () => {
    const baseInput = {
      runId: 'run-codex-reset-1',
      cwd: '/tmp/pact-codex-reset',
      model: 'gpt-6.3-astra',
      effort: 'high',
      permissionMode: 'native',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId: 'session-1',
        message: { id: 'msg-1', content: 'Next turn with CLI default' },
        comments: [],
      },
    } as unknown as AgentRunInput

    // Startup request omits input.model so thread/start reports the true native CLI default first.
    const startReq = buildCodexStartupRequest(baseInput, { config: {}, nativePolicy: {} }, false)
    expect(startReq.method).toBe('thread/start')
    expect(startReq.params.model).toBeUndefined()

    const cachedAfterTurn1 = {
      defaultModel: 'gpt-6.2-astra',
      defaultEffort: 'medium',
      model: 'gpt-6.3-astra',
      effort: 'high',
    }

    // Turn 2 resets model & effort back to null (CLI default) on the already-loaded thread.
    const resolved = resolveLoadedCodexConfiguration(
      { model: null, effort: null },
      cachedAfterTurn1,
    )
    expect(resolved).toEqual({ model: 'gpt-6.2-astra', effort: 'medium' })

    const turnParams = buildCodexTurnStartParams({
      threadId: 'thread-1',
      input: { ...baseInput, model: null, effort: null },
      workflow: undefined,
      authorization: undefined,
      sourceReader: undefined,
      sourceReadForm: 'explicitGrant',
      withSourceCallable: (text) => text,
      phasePolicy: undefined,
      readOnly: false,
      modeModel: resolved.model,
      modeEffort: resolved.effort,
      serviceTier: undefined,
    })
    expect(turnParams.model).toBe('gpt-6.2-astra')
    expect(turnParams.effort).toBe('medium')

    // Explicit Turn 3 override still overrides cleanly without losing defaultModel/defaultEffort.
    const resolvedOverride = resolveLoadedCodexConfiguration(
      { model: 'gpt-6.3-astra', effort: 'xhigh' },
      cachedAfterTurn1,
    )
    expect(resolvedOverride).toEqual({ model: 'gpt-6.3-astra', effort: 'xhigh' })
  })

  it('Antigravity: restores initial non-plan mode on Auto -> Native and restores initial default model & thought_level on explicit -> null', async () => {
    const modeCalls: Array<{ sessionId: string; modeId: string }> = []
    const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const modelCalls: Array<{ sessionId: string; modelId: string }> = []

    const runtime = {
      sessionModes: new Map(),
      appDataDirs: [],
      disposed: false,
    } as unknown as ConstructorParameters<typeof AgySessionBootstrapper>[0]
    const bootstrapper = new AgySessionBootstrapper(runtime)

    let nextReqId = 1
    let currentLiveModel = 'gemini-4-neon'
    let currentLiveEffort = 'medium'
    const handleRpc = async (method: string, params: Record<string, unknown>) => {
      if (method === 'session/set_mode') {
        modeCalls.push({
          sessionId: String(params.sessionId),
          modeId: String(params.modeId),
        })
        return { result: {} }
      }
      if (method === 'session/set_config_option') {
        configCalls.push({
          sessionId: String(params.sessionId),
          configId: String(params.configId),
          value: String(params.value),
        })
        if (params.configId === 'model') currentLiveModel = String(params.value)
        if (params.configId === 'thought_level') currentLiveEffort = String(params.value)
        return {
          result: {
            configOptions: [
              {
                id: 'model',
                currentValue: currentLiveModel,
                options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
              },
              {
                id: 'thought_level',
                currentValue: currentLiveEffort,
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
            ],
          },
        }
      }
      if (method === 'session/set_model') {
        modelCalls.push({
          sessionId: String(params.sessionId),
          modelId: String(params.modelId),
        })
        currentLiveModel = String(params.modelId)
        return { result: {} }
      }
      return { result: {} }
    }
    const connection = {
      request:
        vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(handleRpc),
      requestOwned: vi.fn<
        (
          method: string,
          params: Record<string, unknown>,
        ) => { requestId: number; result: Promise<unknown> }
      >((method: string, params: Record<string, unknown>) => ({
        requestId: nextReqId++,
        result: handleRpc(method, params),
      })),
    } as unknown as AgyAcpConnection

    const initialDescriptor: AcpSessionDescriptor = {
      sessionId: 'agy-sess-1',
      currentModeId: 'default',
      currentModelId: 'gemini-4-neon',
      availableModes: ['default', 'auto', 'plan'],
      configOptions: [
        {
          id: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
        },
        {
          id: 'thought_level',
          currentValue: 'medium',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
        },
      ],
    }

    const sessionState = bootstrapper.rememberSessionModeState(initialDescriptor)
    expect(sessionState.defaultModel).toBe('gemini-4-neon')
    expect(sessionState.defaultEffort).toBe('medium')

    const signal = new AbortController().signal
    // 1. Permission mode Auto -> Native must restore 'default' via enteredAutoModeByPact.
    await bootstrapper.configureSessionModeBeforePrompt({
      connection,
      sessionId: 'agy-sess-1',
      descriptor: initialDescriptor,
      sessionState,
      sessionStream: undefined,
      readOnlyStage: false,
      permissionMode: 'auto',
      signal,
    })
    expect(sessionState.enteredAutoModeByPact).toBe(true)
    expect(modeCalls.at(-1)).toEqual({ sessionId: 'agy-sess-1', modeId: 'auto' })

    await bootstrapper.configureSessionModeBeforePrompt({
      connection,
      sessionId: 'agy-sess-1',
      descriptor: initialDescriptor,
      sessionState,
      sessionStream: undefined,
      readOnlyStage: false,
      permissionMode: 'native',
      signal,
    })
    expect(sessionState.enteredAutoModeByPact).toBe(false)
    expect(modeCalls.at(-1)).toEqual({ sessionId: 'agy-sess-1', modeId: 'default' })

    // 2. Apply explicit model + thought_level override on Turn 1.
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-sess-1',
      descriptor: initialDescriptor,
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: 'gemini-4-carbon',
      requestedEffort: 'high',
      signal,
    })
    expect(sessionState.modelOverriddenByPact).toBe(true)
    expect(sessionState.effortOverriddenByPact).toBe(true)

    // 3. Reset both to null (CLI default) on Turn 2 on the reused live ACP session.
    configCalls.length = 0
    modelCalls.length = 0
    const reusedDescriptor: AcpSessionDescriptor = {
      sessionId: 'agy-sess-1',
      currentModeId: 'default',
      currentModelId: 'gemini-4-carbon',
      availableModes: ['default', 'auto', 'plan'],
      configOptions: [
        {
          id: 'model',
          currentValue: 'gemini-4-carbon',
          options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
        },
        {
          id: 'thought_level',
          currentValue: 'high',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
        },
      ],
    }
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-sess-1',
      descriptor: reusedDescriptor,
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: null,
      requestedEffort: null,
      signal,
    })
    expect(sessionState.modelOverriddenByPact).toBe(false)
    expect(sessionState.effortOverriddenByPact).toBe(false)
    expect(
      configCalls.some((c) => c.configId === 'model' && c.value === 'gemini-4-neon') ||
        modelCalls.some((c) => c.modelId === 'gemini-4-neon'),
    ).toBe(true)
    expect(configCalls.some((c) => c.configId === 'thought_level' && c.value === 'medium')).toBe(
      true,
    )
  })

  it('Codex: isolates cross-model defaultEffort and recovers true CLI defaults from model/list after reconnect/fork', async () => {
    // 1. Selecting explicit Model B with effort: null never inherits Model A's defaultEffort ('xhigh').
    expect(
      resolveCodexThreadConfiguration(
        { model: 'gpt-6.2-mini', effort: null },
        { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
      ),
    ).toEqual({ model: 'gpt-6.2-mini', effort: null })

    const modelListRequests: Array<Record<string, unknown>> = []
    const connection = {
      request: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(
        async (method, params) => {
          if (method === 'model/list') {
            modelListRequests.push(params)
            return {
              result: {
                data: [
                  {
                    id: 'gpt-6.3-astra',
                    model: 'gpt-6.3-astra',
                    isDefault: true,
                    defaultReasoningEffort: 'xhigh',
                  },
                  {
                    id: 'gpt-6.2-mini',
                    model: 'gpt-6.2-mini',
                    isDefault: false,
                    defaultReasoningEffort: 'medium',
                  },
                ],
                nextCursor: null,
              },
            }
          }
          return { result: {} }
        },
      ),
    } as unknown as CodexAppServerConnection

    const signal = new AbortController().signal
    // Explicit Model B with effort: null resolves Model B's own default ('medium'), never Model A's 'xhigh'.
    const explicitModelDefaults = await resolveCodexModelDefaults(
      connection,
      { model: 'gpt-6.3-astra', effort: 'xhigh' },
      'gpt-6.2-mini',
      signal,
    )
    expect(explicitModelDefaults).toEqual({ model: 'gpt-6.2-mini', effort: 'medium' })
    expect(modelListRequests.length).toBeGreaterThanOrEqual(1)

    const turnParams = buildCodexTurnStartParams({
      threadId: 'thread-cross-model',
      input: {
        runId: 'run-cross-model',
        cwd: '/tmp/pact-codex-reset',
        model: 'gpt-6.2-mini',
        effort: null,
        permissionMode: 'native',
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: 'session-1',
          message: { id: 'msg-2', content: 'Explicit Model B with model default effort' },
          comments: [],
        },
      } as unknown as AgentRunInput,
      workflow: undefined,
      authorization: undefined,
      sourceReader: undefined,
      sourceReadForm: 'explicitGrant',
      withSourceCallable: (text) => text,
      phasePolicy: undefined,
      readOnly: false,
      modeModel: explicitModelDefaults.model,
      modeEffort: explicitModelDefaults.effort,
      serviceTier: undefined,
    })
    expect(turnParams.model).toBe('gpt-6.2-mini')
    expect(turnParams.effort).toBe('medium')

    // 2. After idle disconnect / fork (no priorConfig.defaultModel), requestedModel: null resolves true CLI default via model/list.
    const recoveredCliDefaults = await resolveCodexModelDefaults(
      connection,
      undefined,
      null,
      signal,
    )
    expect(recoveredCliDefaults).toEqual({ model: 'gpt-6.3-astra', effort: 'xhigh' })
  })

  it('Antigravity: does not contaminate explicit cross-model switch with defaultModel effort and tolerates empty configOptions on reset', async () => {
    const configCalls: Array<{ configId: string; value: string }> = []
    let currentLiveModel = 'gemini-4-neon'
    let currentLiveEffort = 'medium'
    let emptyConfigOnSetModel = false

    const runtime = {
      sessionModes: new Map(),
      appDataDirs: [],
      disposed: false,
    } as unknown as ConstructorParameters<typeof AgySessionBootstrapper>[0]
    const bootstrapper = new AgySessionBootstrapper(runtime)

    let nextReqId = 1
    const handleRpc = async (method: string, params: Record<string, unknown>) => {
      if (method === 'session/set_config_option') {
        configCalls.push({
          configId: String(params.configId),
          value: String(params.value),
        })
        if (params.configId === 'model') {
          currentLiveModel = String(params.value)
          // Switching to gemini-4-carbon resets server-side effort to carbon's own default ('low')
          if (currentLiveModel === 'gemini-4-carbon') currentLiveEffort = 'low'
        }
        if (params.configId === 'thought_level') {
          currentLiveEffort = String(params.value)
        }
        return {
          result: {
            configOptions: [
              {
                id: 'model',
                currentValue: currentLiveModel,
                options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
              },
              {
                id: 'thought_level',
                currentValue: currentLiveEffort,
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
            ],
          },
        }
      }
      if (method === 'session/set_model') {
        currentLiveModel = String(params.modelId)
        return emptyConfigOnSetModel ? { result: {} } : { result: {} }
      }
      return { result: {} }
    }
    const connection = {
      request:
        vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(handleRpc),
      requestOwned: vi.fn<
        (
          method: string,
          params: Record<string, unknown>,
        ) => { requestId: number; result: Promise<unknown> }
      >((method: string, params: Record<string, unknown>) => ({
        requestId: nextReqId++,
        result: handleRpc(method, params),
      })),
    } as unknown as AgyAcpConnection

    const initialDescriptor: AcpSessionDescriptor = {
      sessionId: 'agy-sess-cross',
      currentModeId: 'default',
      currentModelId: 'gemini-4-neon',
      availableModes: ['default', 'auto'],
      configOptions: [
        {
          id: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
        },
        {
          id: 'thought_level',
          currentValue: 'medium',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
        },
      ],
    }
    const sessionState = bootstrapper.rememberSessionModeState(initialDescriptor)
    const signal = new AbortController().signal

    // Turn 1: override effort to 'high' on defaultModel (gemini-4-neon)
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-sess-cross',
      descriptor: initialDescriptor,
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: null,
      requestedEffort: 'high',
      signal,
    })
    expect(sessionState.effortOverriddenByPact).toBe(true)

    // Turn 2: switch to explicit different model gemini-4-carbon with requestedEffort: null
    // Must NOT overwrite carbon's effort with defaultModel's defaultEffort ('medium').
    configCalls.length = 0
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-sess-cross',
      descriptor: {
        ...initialDescriptor,
        currentModelId: 'gemini-4-neon',
        configOptions: [
          {
            id: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
          },
          {
            id: 'thought_level',
            currentValue: 'high',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          },
        ],
      },
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: 'gemini-4-carbon',
      requestedEffort: null,
      signal,
    })
    expect(configCalls.some((c) => c.configId === 'thought_level')).toBe(false)
    expect(sessionState.effortOverriddenByPact).toBe(false)

    // Turn 3: empty configOptions after session/set_model with requestedEffort: null must not throw runtime_incompatible.
    emptyConfigOnSetModel = true
    sessionState.effortOverriddenByPact = true
    configCalls.length = 0
    await expect(
      bootstrapper.configureModelAndEffortBeforePrompt({
        connection,
        sessionId: 'agy-sess-cross',
        descriptor: {
          sessionId: 'agy-sess-cross',
          currentModeId: 'default',
          currentModelId: 'gemini-4-carbon',
          availableModes: ['default', 'auto'],
          availableModels: ['gemini-4-neon', 'gemini-4-carbon'],
          configOptions: [],
        },
        sessionStream: undefined,
        onMetadataNotification: () => undefined,
        sessionState,
        requestedModel: null,
        requestedEffort: null,
        signal,
      }),
    ).resolves.toBeDefined()
    expect(configCalls.some((c) => c.configId === 'thought_level')).toBe(false)
    // Empty configOptions cannot confirm baseline restore, so effortOverriddenByPact stays true truthfully.
    expect(sessionState.effortOverriddenByPact).toBe(true)
  })

  it('Astra XHigh #7 & #8: AGY restores per-model baseline (A/medium -> B/high -> B/null -> A/null) and Codex preserves unknown omitted defaultReasoningEffort', async () => {
    // 1. AGY: A (gemini-4-neon, native medium) -> B (gemini-4-carbon, native low) overridden to high -> B/null restores low -> A/null restores medium!
    const configCalls: Array<{ configId: string; value: string }> = []
    let liveModel = 'gemini-4-neon'
    let liveEffort = 'medium'

    const runtime = {
      sessionModes: new Map(),
      appDataDirs: [],
      disposed: false,
    } as unknown as ConstructorParameters<typeof AgySessionBootstrapper>[0]
    const bootstrapper = new AgySessionBootstrapper(runtime)

    const makeOptions = () => [
      {
        id: 'model',
        currentValue: liveModel,
        options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }],
      },
      {
        id: 'thought_level',
        currentValue: liveEffort,
        options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    ]

    let nextReqId = 1
    const handleRpc = async (method: string, params: Record<string, unknown>) => {
      if (method === 'session/set_config_option') {
        configCalls.push({ configId: String(params.configId), value: String(params.value) })
        if (params.configId === 'model') {
          liveModel = String(params.value)
          liveEffort = liveModel === 'gemini-4-carbon' ? 'low' : 'medium'
        } else if (params.configId === 'thought_level') {
          liveEffort = String(params.value)
        }
        return { result: { configOptions: makeOptions() } }
      }
      return { result: {} }
    }
    const connection = {
      request:
        vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(handleRpc),
      requestOwned: vi.fn<
        (
          method: string,
          params: Record<string, unknown>,
        ) => { requestId: number; result: Promise<unknown> }
      >((method, params) => ({ requestId: nextReqId++, result: handleRpc(method, params) })),
    } as unknown as AgyAcpConnection

    const makeDescriptor = (): AcpSessionDescriptor => ({
      sessionId: 'agy-per-model',
      currentModeId: 'default',
      currentModelId: liveModel,
      availableModes: ['default', 'auto'],
      configOptions: makeOptions(),
    })

    const sessionState = bootstrapper.rememberSessionModeState(makeDescriptor())
    const signal = new AbortController().signal

    // Turn 1: switch A -> B with effort: 'high' (captures B's observed native baseline 'low' before applying 'high')
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-per-model',
      descriptor: makeDescriptor(),
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: 'gemini-4-carbon',
      requestedEffort: 'high',
      signal,
    })
    expect(liveModel).toBe('gemini-4-carbon')
    expect(liveEffort).toBe('high')
    expect(sessionState.effortOverriddenByPact).toBe(true)

    // Turn 2: stay on B, reset effort to null -> MUST actively restore B's baseline 'low'!
    configCalls.length = 0
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-per-model',
      descriptor: makeDescriptor(),
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: 'gemini-4-carbon',
      requestedEffort: null,
      signal,
    })
    expect(configCalls).toContainEqual({ configId: 'thought_level', value: 'low' })
    expect(liveEffort).toBe('low')
    expect(sessionState.effortOverriddenByPact).toBe(false)

    // Turn 3: reset model to null -> restores A ('gemini-4-neon') with A's native 'medium'!
    configCalls.length = 0
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-per-model',
      descriptor: makeDescriptor(),
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: null,
      requestedEffort: null,
      signal,
    })
    expect(liveModel).toBe('gemini-4-neon')
    expect(liveEffort).toBe('medium')

    // 2. Codex: omitted defaultReasoningEffort in model/list preserves `undefined` (unknown), distinct from explicit `null`.
    const codexConn = {
      request: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(
        async (method) => {
          if (method === 'model/list') {
            return {
              result: {
                data: [
                  { id: 'gpt-no-default-effort', model: 'gpt-no-default-effort', isDefault: true },
                  {
                    id: 'gpt-explicit-null',
                    model: 'gpt-explicit-null',
                    defaultReasoningEffort: null,
                  },
                ],
                nextCursor: null,
              },
            }
          }
          return { result: {} }
        },
      ),
    } as unknown as CodexAppServerConnection
    const omittedRes = await resolveCodexModelDefaults(codexConn, undefined, null, signal)
    expect(omittedRes).toEqual({ model: 'gpt-no-default-effort', effort: undefined })
    const explicitNullRes = await resolveCodexModelDefaults(
      codexConn,
      undefined,
      'gpt-explicit-null',
      signal,
    )
    expect(explicitNullRes).toEqual({ model: 'gpt-explicit-null', effort: null })
  })

  it('Targeted closure #7: AGY concrete currentModelId (gemini-4-carbon-medium) shares native baseline with configurable family (gemini-4-carbon) and session/load cache miss does not register sticky override as baseline', async () => {
    const configCalls: Array<{ configId: string; value: string }> = []
    let liveFamily = 'gemini-4-carbon'
    let liveEffort = 'medium'

    const makeOptions = () => [
      {
        id: 'model',
        currentValue: liveFamily,
        options: [
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ],
      },
      {
        id: 'thought_level',
        currentValue: liveEffort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const makeDescriptor = (): AcpSessionDescriptor => ({
      sessionId: 'agy-family-variant',
      currentModeId: 'default',
      currentModelId: `${liveFamily}-${liveEffort}`,
      availableModes: ['default', 'auto'],
      configOptions: makeOptions(),
    })

    const runtime = {
      sessionModes: new Map(),
      modelCatalogs: new Map(),
      findRecentModelCatalog: () => undefined,
      recordModelCatalog: () => undefined,
    }
    const bootstrapper = new AgySessionBootstrapper(runtime as never)
    let nextReqId = 1
    const handleRpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (method === 'session/set_config_option') {
        configCalls.push({ configId: String(params.configId), value: String(params.value) })
        if (params.configId === 'model') {
          liveFamily = String(params.value)
          liveEffort = liveFamily === 'gemini-4-neon' ? 'low' : 'medium'
        } else if (params.configId === 'thought_level') {
          liveEffort = String(params.value)
        }
        return { result: { configOptions: makeOptions() } }
      }
      return { result: {} }
    }
    const connection = {
      request:
        vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(handleRpc),
      requestOwned: vi.fn<
        (
          method: string,
          params: Record<string, unknown>,
        ) => { requestId: number; result: Promise<unknown> }
      >((method, params) => ({ requestId: nextReqId++, result: handleRpc(method, params) })),
    } as unknown as AgyAcpConnection

    // Fresh session/new descriptor reports concrete variant 'gemini-4-carbon-medium' + family 'gemini-4-carbon' + effort 'medium'.
    const sessionState = bootstrapper.rememberSessionModeState(makeDescriptor(), true)
    const signal = new AbortController().signal

    // Turn 1: user picks configurable family 'gemini-4-carbon' and overrides effort to 'high'
    // (modelOption.currentValue is already 'gemini-4-carbon', so set_config_option('model') is skipped).
    await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-family-variant',
      descriptor: makeDescriptor(),
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: 'gemini-4-carbon',
      requestedEffort: 'high',
      signal,
    })
    expect(liveEffort).toBe('high')
    expect(sessionState.effortOverriddenByPact).toBe(true)

    // Turn 2: keep family 'gemini-4-carbon', clear effort to null -> MUST restore thought_level='medium'!
    configCalls.length = 0
    const restored = await bootstrapper.configureModelAndEffortBeforePrompt({
      connection,
      sessionId: 'agy-family-variant',
      descriptor: makeDescriptor(),
      sessionStream: undefined,
      onMetadataNotification: () => undefined,
      sessionState,
      requestedModel: 'gemini-4-carbon',
      requestedEffort: null,
      signal,
    })
    expect(configCalls).toContainEqual({ configId: 'thought_level', value: 'medium' })
    expect(liveEffort).toBe('medium')
    expect(restored.effort).toBe('medium')
    expect(sessionState.effortOverriddenByPact).toBe(false)

    // Cache eviction + session/load (isFreshSession=false) echoing sticky 'high' must NOT register 'high' as native baseline.
    runtime.sessionModes.clear()
    liveEffort = 'high'
    const evictedState = bootstrapper.rememberSessionModeState(makeDescriptor(), false)
    expect(evictedState.defaultModel).toBeUndefined()
    expect(evictedState.defaultEffort).toBeUndefined()
    expect(evictedState.modelDefaultEfforts.size).toBe(0)
  })
})
