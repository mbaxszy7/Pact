/* oxlint-disable typescript/no-unsafe-type-assertion, vitest/require-mock-type-parameters -- Protocol stubs intentionally supply only fields consumed by the adapter. */
import type { query as sdkQuery, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

import { sql } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import * as utilityLog from '../../../diagnostics/utility-log'
import { ProjectFileReader } from '../../project-file/project-file-reader'
import { RuntimePreparation } from '../../runtime-preparation/runtime-preparation'
import { runDirectoryWorker } from '../../workspace-changes/directory-worker.test-support'
import { WorkspaceChanges } from '../../workspace-changes/workspace-changes'
import {
  ClaudeHandoffUnavailableError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import { ClaudeAgentAdapter } from '../claude-agent-adapter'
import { Conversation } from '../conversation'
import { writeChunkedConversationInput } from '../conversation-types'
import { nativeSkillCatalog } from '../native-skill-catalog'
import { resetClaudeInChromeExtensionCacheForTests } from './chrome-default'
import {
  acquireClaudeLiveSession,
  buildClaudeSessionReuseSignature,
  CLAUDE_IDLE_SESSION_TTL_MS,
  ClaudeLiveSession,
  decideClaudeSessionTransition,
  type ClaudeSessionReuseSignature,
} from './live-session'
import {
  CLAUDE_LIVE_HANDOFF_READ_ONLY_TURN_NOTICE,
  promptMessages,
  resolveClaudeTurnPolicy,
} from './permissions-and-settings'
import { CLAUDE_WAKE_LEASE_MS, ClaudeNativeWork } from './wake-lease'

function makeRunInput(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  const runId = overrides.runId ?? randomUUID()
  const sessionId = overrides.sessionId ?? randomUUID()
  const nativeSessionId = overrides.nativeSessionId ?? randomUUID()
  return {
    sessionId,
    runId,
    cwd: '/tmp/pact-claude-live-test',
    model: 'claude-sonnet-5-5',
    effort: null,
    permissionMode: 'ask',
    nativeSessionId,
    nativeGeneration: randomUUID(),
    bindingGeneration: 1,
    roleId: 'lead',
    promptEnvelope: {
      message: {
        id: runId,
        content: 'Run turn task',
      },
      handoff: [],
      comments: [],
      sessionSettings: {
        projectName: 'Pact',
        projectDirectory: '/tmp/pact-claude-live-test',
        sessionTitle: 'Live session test',
      },
    } as unknown as AgentRunInput['promptEnvelope'],
    ...overrides,
  }
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode: number | null = null
  kill = vi.fn(() => true)
}

interface ControlledLiveHarness {
  readonly receivedPrompts: SDKUserMessage[]
  readonly isPromptClosed: () => boolean
  readonly promptClosed: Promise<void>
  readonly push: (message: SDKMessage) => void
  readonly closeStream: () => void
  readonly interrupt: ReturnType<typeof vi.fn<() => Promise<void>>>
  readonly cancelAsyncMessage: ReturnType<typeof vi.fn<(uuid: string) => Promise<boolean>>>
  readonly stopTask: ReturnType<typeof vi.fn<(taskId: string) => Promise<void>>>
  readonly setModel: ReturnType<typeof vi.fn<(model?: string) => Promise<void>>>
  readonly close: ReturnType<typeof vi.fn<() => void>>
  readonly child: FakeChild
  readonly spawn: ReturnType<typeof vi.fn>
  readonly spawnCount: () => number
  readonly getPreToolUseHook: () =>
    | ((
        hook: Record<string, unknown>,
        toolUseId: string | undefined,
        options: { signal: AbortSignal },
      ) => Promise<unknown>)
    | undefined
  readonly query: typeof sdkQuery
}

function createControlledLiveHarness(): ControlledLiveHarness {
  const receivedPrompts: SDKUserMessage[] = []
  let promptClosed = Promise.withResolvers<void>()
  let promptDone = false
  let queue: Array<SDKMessage | Error | null> = []
  let waiter: ((item: SDKMessage | Error | null) => void) | undefined
  let spawns = 0
  let child = new FakeChild()
  const interrupt = vi.fn(async () => undefined)
  const cancelAsyncMessage = vi.fn(async (_uuid: string) => true)
  const stopTask = vi.fn(async () => undefined)
  const setModel = vi.fn(async (_model?: string) => undefined)
  const close = vi.fn(() => {
    closeStream()
    if (child.exitCode === null) {
      child.exitCode = 0
      child.emit('close', 0, null)
    }
  })
  let capturedPreToolUseHook:
    | ((
        hook: Record<string, unknown>,
        toolUseId: string | undefined,
        options: { signal: AbortSignal },
      ) => Promise<unknown>)
    | undefined

  const push = (message: SDKMessage): void => {
    if (waiter) {
      const resolve = waiter
      waiter = undefined
      resolve(message)
    } else {
      queue.push(message)
    }
  }

  const closeStream = (): void => {
    if (waiter) {
      const resolve = waiter
      waiter = undefined
      resolve(null)
    } else {
      queue.push(null)
    }
  }

  const query = ((params: {
    prompt: AsyncIterable<SDKUserMessage>
    options?: {
      spawnClaudeCodeProcess?: (opts: unknown) => FakeChild
      hooks?: {
        PreToolUse?: Array<{ hooks?: Array<NonNullable<typeof capturedPreToolUseHook>> }>
      }
    }
  }) => {
    spawns += 1
    promptDone = false
    promptClosed = Promise.withResolvers<void>()
    queue = []
    waiter = undefined
    child = new FakeChild()
    capturedPreToolUseHook = params.options?.hooks?.PreToolUse?.[0]?.hooks?.[0]
    params.options?.spawnClaudeCodeProcess?.({
      command: '/fake/claude',
      args: [],
      cwd: '/tmp/pact-claude-live-test',
      env: process.env,
    })

    void (async () => {
      try {
        for await (const msg of params.prompt) {
          receivedPrompts.push(msg)
        }
      } finally {
        promptDone = true
        promptClosed.resolve()
      }
    })()

    const gen = (async function* (): AsyncGenerator<SDKMessage> {
      while (true) {
        const next =
          queue.length > 0
            ? queue.shift()!
            : // oxlint-disable-next-line no-await-in-loop -- Controlled test stream reader
              await new Promise<SDKMessage | Error | null>((resolve) => {
                waiter = resolve
              })
        if (next === null) break
        if (next instanceof Error) throw next
        yield next
      }
    })()

    return Object.assign(gen, {
      interrupt,
      cancelAsyncMessage,
      stopTask,
      setModel,
      close,
      initializationResult: vi.fn(async () => ({
        current_permission_mode: 'default',
        models: [],
      })),
      setPermissionMode: vi.fn(async () => undefined),
      supportedCommands: vi.fn(async () => []),
    }) as unknown as ReturnType<typeof sdkQuery>
  }) as unknown as typeof sdkQuery

  const spawn = vi.fn(() => child as never)

  return {
    receivedPrompts,
    isPromptClosed: () => promptDone,
    get promptClosed() {
      return promptClosed.promise
    },
    push,
    closeStream,
    interrupt,
    cancelAsyncMessage,
    stopTask,
    setModel,
    close,
    get child() {
      return child
    },
    spawn,
    spawnCount: () => spawns,
    getPreToolUseHook: () => capturedPreToolUseHook,
    query,
  }
}

async function disposeControlledLiveContext(ctx: {
  harness: ControlledLiveHarness
  adapter: ClaudeAgentAdapter
}): Promise<void> {
  ctx.harness.closeStream()
  ctx.harness.child.emit('close', 0, null)
  await ctx.adapter.dispose()
}

async function finishChild(child: ControlledLiveHarness, answer: string) {
  await vi.waitFor(() => expect(child.receivedPrompts).toHaveLength(1))
  const msg = child.receivedPrompts[0]!
  child.push({ type: 'system', subtype: 'init', session_id: msg.session_id } as SDKMessage)
  child.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: msg.session_id,
    user_message_uuid: msg.uuid,
    result: answer,
  } as SDKMessage)
  child.closeStream()
  await vi.waitFor(() => expect(child.isPromptClosed()).toBe(true))
  child.close()
}

describe('Claude persistent live session & slim wake lease', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('accepts only the matching roster echo after steering and invalidates late acknowledgements', async () => {
    const input = makeRunInput()
    const live = new ClaudeLiveSession(
      {
        key: 's:lead',
        sessionId: input.sessionId,
        roleId: 'lead',
        cwd: input.cwd,
        nativeSessionId: input.nativeSessionId!,
        configHash: 'same',
        model: input.model!,
        effort: 'medium',
        speed: 'native',
        permissionMode: 'ask',
        requestSessionTitle: true,
        chromeEnabled: false,
      },
      () => undefined,
    )
    try {
      live.markRosterSent()
      live.acknowledgeRoster()
      expect(live.canOmitRoster).toBe(true)
      const boundary = { type: 'system', subtype: 'compact_boundary' } as SDKMessage
      live.observeCompaction(boundary)
      live.markRosterSent('first')
      live.acknowledgeRoster('foreign')
      expect(live.canOmitRoster).toBe(false)
      live.observeCompaction(boundary)
      live.acknowledgeRoster('first')
      expect(live.canOmitRoster).toBe(false)
      live.markRosterSent('second')
      live.acknowledgeRoster('second')
      expect(live.canOmitRoster).toBe(true)
    } finally {
      await live.close()
    }
  })

  it('decides reuse, in-session model update, or restart_and_resume purely from session signature', () => {
    const base: ClaudeSessionReuseSignature = {
      key: 's1:lead:main::0',
      sessionId: 's1',
      roleId: 'lead',
      cwd: '/repo',
      nativeSessionId: 'ns-1',
      configHash: 'hash-a',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      permissionMode: 'ask',
      speed: 'standard',
      requestSessionTitle: true,
      chromeEnabled: false,
    }
    expect(decideClaudeSessionTransition(undefined, base, true)).toEqual({
      type: 'restart_and_resume',
    })
    expect(
      decideClaudeSessionTransition(base, { ...base, requestSessionTitle: false }, true),
    ).toEqual({ type: 'reuse' })
    expect(
      decideClaudeSessionTransition(
        { ...base, requestSessionTitle: false },
        { ...base, requestSessionTitle: true },
        true,
      ),
    ).toEqual({ type: 'restart_and_resume' })
    expect(
      decideClaudeSessionTransition(base, { ...base, model: 'claude-opus-5-5' }, true),
    ).toEqual({ type: 'update_model_in_session', model: 'claude-opus-5-5' })
    expect(
      decideClaudeSessionTransition(base, { ...base, model: 'claude-opus-5-5' }, false),
    ).toEqual({ type: 'restart_and_resume' })
    expect(decideClaudeSessionTransition(base, { ...base, permissionMode: 'full' }, true)).toEqual({
      type: 'restart_and_resume',
    })
    expect(decideClaudeSessionTransition(base, { ...base, cwd: '/other' }, true)).toEqual({
      type: 'restart_and_resume',
    })
    expect(decideClaudeSessionTransition(base, { ...base, chromeEnabled: true }, true)).toEqual({
      type: 'restart_and_resume',
    })
    expect(
      decideClaudeSessionTransition(
        { ...base, skillProposals: true },
        { ...base, skillProposals: false },
        true,
      ),
    ).toEqual({ type: 'reuse' })
    expect(
      decideClaudeSessionTransition(
        { ...base, skillProposals: false },
        { ...base, skillProposals: true },
        true,
      ),
    ).toEqual({ type: 'restart_and_resume' })
  })

  it('guards target.skillProposals on projectHandOffBackground/successor and preserves monotonic flags across update_model_in_session', async () => {
    vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    resetClaudeInChromeExtensionCacheForTests()
    onTestFinished(() => {
      vi.unstubAllEnvs()
      resetClaudeInChromeExtensionCacheForTests()
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const runId = randomUUID()
    const cwd = '/tmp/pact-claude-live-test'
    const baseInput = makeRunInput({
      sessionId,
      nativeSessionId,
      runId,
      cwd,
      roleId: LEAD_ROLE_ID,
      roleCapability: 'write',
      turnWriteAccess: 'write',
      rolePersistence: 'persistent',
      promptEnvelope: {
        ...makeRunInput({ sessionId, nativeSessionId, runId }).promptEnvelope,
        requestSessionTitle: true,
      },
      host: {
        taskControl: { listTasks: vi.fn(), getTask: vi.fn(), cancelTask: vi.fn() } as never,
      },
    })
    const basePolicy = resolveClaudeTurnPolicy(baseInput, false)
    const noSkillsSig = buildClaudeSessionReuseSignature(
      baseInput,
      basePolicy,
      nativeSessionId,
      false,
    )
    expect(noSkillsSig.skillProposals).toBe(false)
    expect(noSkillsSig.taskControls).toBe(true)

    // 1. Query started with skillProposals=false (e.g. cross-session hopDepth>=1) must reject
    //    incoming handoff & post-terminal successor turns requiring skillProposals=true.
    const liveNoSkills = new ClaudeLiveSession(noSkillsSig, () => undefined, undefined, 'exec-1')
    try {
      liveNoSkills.blockingHooks = true
      liveNoSkills.query = {
        setModel: vi.fn(async () => undefined),
        close: vi.fn(),
        return: vi.fn(async () => ({ done: true, value: undefined })),
      } as never
      liveNoSkills.iterator = { next: vi.fn() } as never
      liveNoSkills.backgroundHandoffHandler = vi.fn() as never
      liveNoSkills.owner = {
        input: baseInput,
        isControlRevoked: () => false,
        handleHook: async () => ({}),
        canSubmitSuccessor: () => true,
        submitSuccessor: async () => undefined,
        isPostTerminalWakeDelegationAllowed: () => false,
        isPostTerminalWakeTaskControlAllowed: () => false,
      } as never
      const turnBase = {
        runId,
        nativeSessionId,
        bindingGeneration: 1,
        executorId: 'exec-1',
        sessionId,
        roleId: LEAD_ROLE_ID,
        cwd,
        hasSourceReader: false,
        requestSessionTitle: false,
        roleCapability: 'write' as const,
        turnWriteAccess: 'write' as const,
        taskControls: true,
        codeTrail: false,
        model: 'claude-sonnet-5-5',
        effort: undefined,
        permissionMode: 'ask' as const,
        chromeEnabled: false,
      }
      expect(
        liveNoSkills.projectHandOffBackground({ ...turnBase, skillProposals: true }, false),
      ).toBe('unavailable')
      expect(
        liveNoSkills.projectHandOffBackground({ ...turnBase, skillProposals: true }, true),
      ).toBe('unavailable')
      expect(
        liveNoSkills.projectHandOffBackground({ ...turnBase, skillProposals: false }, false),
      ).toBe('available')
      expect(
        liveNoSkills.projectHandOffBackground({ ...turnBase, skillProposals: false }, true),
      ).toBe('available')
    } finally {
      await liveNoSkills.close()
    }

    // 2. Idle Query with skillProposals=true, taskControls=true, requestSessionTitle=true reused
    //    by delegation_synthesis with a new model preserves all monotonic startup flags on update_model_in_session.
    const withSkillsSig: ClaudeSessionReuseSignature = {
      ...noSkillsSig,
      skillProposals: true,
      taskControls: true,
      requestSessionTitle: true,
    }
    const liveWithSkills = new ClaudeLiveSession(
      withSkillsSig,
      () => undefined,
      undefined,
      'exec-2',
    )
    try {
      liveWithSkills.blockingHooks = true
      liveWithSkills.query = {
        setModel: vi.fn(async () => undefined),
        close: vi.fn(),
        return: vi.fn(async () => ({ done: true, value: undefined })),
      } as never
      liveWithSkills.iterator = { next: () => new Promise(() => undefined) } as never
      liveWithSkills.parkIdle()
      const liveSessions = new Map([[withSkillsSig.key, liveWithSkills]])
      const synthInput = makeRunInput({
        ...baseInput,
        runId: randomUUID(),
        runPurpose: 'delegation_synthesis',
        model: 'claude-opus-5-5',
        promptEnvelope: makeRunInput({ sessionId, nativeSessionId }).promptEnvelope,
        host: {},
      })
      const synthPolicy = resolveClaudeTurnPolicy(synthInput, false)
      const selection = await acquireClaudeLiveSession({
        liveSessions,
        input: synthInput,
        policy: synthPolicy,
        resolvedSessionId: nativeSessionId,
        startupDeadline: Date.now() + 10_000,
        signal: new AbortController().signal,
      })
      expect(selection.reuseLive).toBe(liveWithSkills)
      expect(selection.reuseModelUpdate).toBe('claude-opus-5-5')
      expect(selection.persistentSignature?.taskControls).toBe(true)
      expect(selection.persistentSignature?.skillProposals).toBe(true)
      expect(selection.persistentSignature?.requestSessionTitle).toBe(true)
      // Subsequent ordinary turn at the new model reuses the same Query without restart.
      expect(
        decideClaudeSessionTransition(
          selection.persistentSignature,
          { ...withSkillsSig, model: 'claude-opus-5-5' },
          true,
        ),
      ).toEqual({ type: 'reuse' })
    } finally {
      await liveWithSkills.close()
    }
  })

  it('tracks monotonic wake candidates, observed run IDs, and bounded capacity in ClaudeNativeWork', () => {
    const work = new ClaudeNativeWork()
    const obsStart = work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-1',
      session_id: 'ns-1',
      run_id: 'run-1',
    } as unknown as SDKMessage)
    expect(obsStart.nonAmbientTaskStarted).toBe(true)
    expect(work.active).toBe(true)
    expect(work.hasObservedRunId('run-1')).toBe(true)
    expect(work.activeTaskInstances().map((t) => t.taskId)).toEqual(['bg-1'])

    const obsDone = work.observe({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-1',
      status: 'completed',
      session_id: 'ns-1',
      user_message_uuid: 'run-1',
    } as unknown as SDKMessage)
    expect(obsDone.tasksBecameEmpty).toBe(true)
    expect(obsDone.wakeNotification).toBe('eligible')
    expect(work.active).toBe(false)
    expect(work.hasWakeCandidate).toBe(true)

    work.armWakeLease(CLAUDE_WAKE_LEASE_MS)
    work.consumeWake()
    expect(work.hasWakeCandidate).toBe(false)

    // Ambient tasks do not make native work active or stoppable.
    work.observe({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'ambient-1', ambient: true }],
    } as unknown as SDKMessage)
    expect(work.active).toBe(false)
    expect(work.activeTaskInstances()).toEqual([])
  })

  it('reuses a single persistent Claude live session across Turn 1 and Turn 2 without respawning', async () => {
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const run2Id = randomUUID()

    try {
      const turn1 = (async () => {
        const events: NormalizedAgentEvent[] = []
        for await (const ev of adapter.run(
          makeRunInput({ sessionId, nativeSessionId, runId: run1Id }),
          new AbortController().signal,
        )) {
          events.push(ev)
        }
        return events
      })()

      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Turn 1 done',
      } as SDKMessage)
      const events1 = await turn1
      expect(events1.some((e) => e.type === 'turn.completed')).toBe(true)
      expect(harness.spawnCount()).toBe(1)
      expect(harness.isPromptClosed()).toBe(false)
      expect(adapter.hasActiveResources()).toBe(false)
      expect(adapter.diagnostics()).toEqual({ activeQueries: 0, activeSessions: 1 })
      const exec1 = adapter.executorId

      // Turn 2 reuses the exact same parked ClaudeLiveSession!
      const turn2 = (async () => {
        const events: NormalizedAgentEvent[] = []
        for await (const ev of adapter.run(
          makeRunInput({ sessionId, nativeSessionId, runId: run2Id }),
          new AbortController().signal,
        )) {
          events.push(ev)
        }
        return events
      })()

      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run2Id,
        result: 'Turn 2 done',
      } as SDKMessage)
      const events2 = await turn2
      expect(events2.some((e) => e.type === 'turn.completed')).toBe(true)
      expect(harness.spawnCount()).toBe(1)
      expect(adapter.executorId).toBe(exec1)
    } finally {
      await adapter.dispose()
      expect(adapter.diagnostics()).toEqual({ activeQueries: 0, activeSessions: 0 })
    }
  })

  it('rebuilds once before delivery when roster retention expires during encoding', async () => {
    const input = makeRunInput()
    input.promptEnvelope.compactRoster = 'Available session roles: @researcher'
    const gate = Promise.withResolvers<boolean>()
    const dispatch = vi.fn<() => boolean>(() => true)
    let retained = true
    const frames = promptMessages(
      input,
      input.nativeSessionId!,
      dispatch,
      gate.promise,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        omitCompactRoster: () => {
          const snapshot = retained
          queueMicrotask(() => {
            retained = false
          })
          return snapshot
        },
      },
    )
    const messages: SDKUserMessage[] = []
    const read = (async () => {
      for await (const message of frames) messages.push(message)
    })()
    expect(dispatch).not.toHaveBeenCalled()
    gate.resolve(true)
    await read
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages[0]).split('@researcher')).toHaveLength(2)
  })

  it.each(['before ACK', 'after ACK'] as const)(
    'reuses an accepted Claude roster and resends after compaction %s',
    async (order) => {
      const harness = createControlledLiveHarness()
      const adapter = new ClaudeAgentAdapter('/fake/claude', {
        query: harness.query,
        spawn: harness.spawn as never,
        getSessionInfo: vi.fn() as never,
      })
      const sessionId = randomUUID(),
        nativeSessionId = randomUUID()
      const run = async (compactRoster: string, compact = false) => {
        const input = makeRunInput({
          sessionId,
          nativeSessionId,
          host: {
            workflow: {
              validateDelegation: (req) => ({
                ok: true,
                targetRoleSlug: req.roleSlug,
                capability: 'read_only',
              }),
              enqueueDelegation: (req) => ({
                ok: true,
                targetRoleSlug: req.roleSlug,
                delegationId: randomUUID(),
                status: 'queued_on_turn',
                idempotentReplay: false,
              }),
            },
          },
        })
        input.promptEnvelope.compactRoster = compactRoster
        const index = harness.receivedPrompts.length
        const work = (async () => {
          for await (const ev of adapter.run(input, new AbortController().signal)) void ev
        })()
        await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(index + 1))
        const root = { session_id: nativeSessionId, user_message_uuid: input.runId }
        if (compact) {
          if (order === 'after ACK')
            harness.push({
              ...root,
              uuid: randomUUID(),
              type: 'assistant',
              parent_tool_use_id: null,
              message: {
                id: randomUUID(),
                role: 'assistant',
                content: [{ type: 'text', text: 'Done' }],
              },
            } as unknown as SDKMessage)
          harness.push({
            ...root,
            uuid: randomUUID(),
            type: 'system',
            subtype: 'compact_boundary',
          } as unknown as SDKMessage)
        }
        harness.push({
          ...root,
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Done',
        } as SDKMessage)
        await work
        return JSON.stringify(harness.receivedPrompts[index])
      }
      try {
        const roster = 'Available session roles: @researcher'
        expect(await run(roster)).not.toContain(roster)
        expect(await run(roster, true)).not.toContain(roster)
        expect(await run(roster)).toContain(roster)
        expect(await run(roster)).not.toContain(roster)
        expect(harness.spawnCount()).toBe(1)
        await run('Available session roles: @editor')
        expect(harness.spawnCount()).toBe(2)
      } finally {
        await adapter.dispose()
      }
    },
  )

  it('updates model in-session on Turn 2 and restarts cleanly when permissionMode changes', async () => {
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()

    try {
      const runTurn = async (overrides: Partial<AgentRunInput>) => {
        const runId = randomUUID()
        const task = (async () => {
          for await (const ev of adapter.run(
            makeRunInput({ sessionId, nativeSessionId, runId, ...overrides }),
            new AbortController().signal,
          )) {
            void ev
          }
        })()
        const expectedCount = harness.receivedPrompts.length + 1
        await vi.waitFor(() =>
          expect(harness.receivedPrompts.length).toBeGreaterThanOrEqual(expectedCount),
        )
        harness.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: nativeSessionId,
          user_message_uuid: runId,
          result: 'ok',
        } as SDKMessage)
        await task
      }

      await runTurn({ model: 'claude-sonnet-5-5', permissionMode: 'ask' })
      expect(harness.spawnCount()).toBe(1)

      // Model switch uses setModel in-session without respawning.
      await runTurn({ model: 'claude-opus-5-5', permissionMode: 'ask' })
      expect(harness.spawnCount()).toBe(1)
      expect(harness.setModel).toHaveBeenCalledWith('claude-opus-5-5')

      // Permission mode switch forces clean restart_and_resume.
      await runTurn({ model: 'claude-opus-5-5', permissionMode: 'full' })
      expect(harness.spawnCount()).toBe(2)
      // A new binding must reconstruct the native system append, even with
      // identical CLI, session, permissions, model and role configuration.
      await runTurn({ model: 'claude-opus-5-5', permissionMode: 'full', bindingGeneration: 2 })
      expect(harness.spawnCount()).toBe(3)
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps stdin open through background Bash wake, archives wake report, and reuses the same live session on Turn 2', async () => {
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const run2Id = randomUUID()
    const reports: string[] = []
    const effects: string[] = []

    try {
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({
            sessionId,
            nativeSessionId,
            runId: run1Id,
            host: {
              effects: {
                recordBackgroundReport: async (report) => {
                  reports.push(report.text)
                },
                reportNativeEffects: (effect) => {
                  effects.push(effect.state)
                },
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()

      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bash-bg-1',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Started background check',
      } as SDKMessage)
      await turn1

      // Background task is active and stoppable; stdin remains open.
      expect(adapter.backgroundWork(run1Id, adapter.executorId)).toBe('stoppable')
      expect(harness.isPromptClosed()).toBe(false)

      // Background Bash finishes -> wake turn runs -> wake report archived -> wake result settles to idle!
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bash-bg-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'wake-msg-1',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Background check passed cleanly.' }],
        },
      } as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        result: 'Background check passed cleanly.',
      } as SDKMessage)

      await vi.waitFor(() => expect(effects).toContain('settled'))
      expect(reports).toContain('Background check passed cleanly.')
      expect(adapter.hasActiveBackgroundWork(run1Id)).toBe(false)
      expect(harness.isPromptClosed()).toBe(false)

      // Turn 2 immediately reuses the exact same persistent process!
      const turn2 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({ sessionId, nativeSessionId, runId: run2Id }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run2Id,
        result: 'Turn 2 after wake ok',
      } as SDKMessage)
      await turn2
      expect(harness.spawnCount()).toBe(1)
    } finally {
      await adapter.dispose()
    }
  })

  it('parks the persistent session cleanly when the 30s wake lease expires and closes it after the 3m idle TTL', async () => {
    vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    vi.useFakeTimers()
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const effects: string[] = []

    try {
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({
            sessionId,
            nativeSessionId,
            runId: run1Id,
            host: {
              effects: {
                reportNativeEffects: (effect) => {
                  effects.push(effect.state)
                },
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()

      await vi.advanceTimersByTimeAsync(0)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-silent',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Started silent task',
      } as SDKMessage)
      await turn1

      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-silent',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.backgroundWork(run1Id, adapter.executorId)).toBe('stoppable')

      // Advance past the 30s wake lease -> settles cleanly while keeping live session parked.
      await vi.advanceTimersByTimeAsync(CLAUDE_WAKE_LEASE_MS + 10)
      expect(effects).toContain('settled')
      expect(adapter.hasActiveBackgroundWork(run1Id)).toBe(false)
      expect(adapter.diagnostics()).toEqual({ activeQueries: 0, activeSessions: 1 })
      expect(harness.isPromptClosed()).toBe(false)

      // Advance past the 3-minute idle TTL -> parked live session closes automatically.
      await vi.advanceTimersByTimeAsync(CLAUDE_IDLE_SESSION_TTL_MS + 10)
      harness.child.emit('close', 0, null)
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.diagnostics()).toEqual({ activeQueries: 0, activeSessions: 0 })
    } finally {
      await adapter.dispose()
    }
  })

  it('fail-closes with unknown and closes live session if stopBackgroundWork control ACK rejects', async () => {
    const harness = createControlledLiveHarness()
    harness.stopTask.mockRejectedValueOnce(new Error('stopTask failed'))
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const effects: string[] = []

    try {
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({
            sessionId,
            nativeSessionId,
            runId: run1Id,
            host: {
              effects: {
                reportNativeEffects: (effect) => {
                  effects.push(effect.state)
                },
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()

      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-stuck',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Started stuck task',
      } as SDKMessage)
      await turn1

      await expect(
        adapter.stopBackgroundWork(run1Id, adapter.executorId, new AbortController().signal),
      ).rejects.toThrow('stopTask failed')

      expect(effects).toContain('unknown')
      await vi.waitFor(() => expect(harness.isPromptClosed()).toBe(true))
      harness.closeStream()
      harness.child.emit('close', 1, null)
      await vi.waitFor(() =>
        expect(adapter.diagnostics()).toEqual({ activeQueries: 0, activeSessions: 0 }),
      )
    } finally {
      await adapter.dispose()
    }
  })

  async function startParkedSession(
    ordinaryAdvisors = 0,
    readOnlyBackground = false,
    leadCapability: 'write' | 'read_only' = 'write',
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'pact-claude-e2e-live-'))
    const realDir = realpathSync(dir)
    const migrationsFolder = resolvePath(
      import.meta.dirname,
      '../../../../../../packages/persistence/drizzle',
    )
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const now = '2026-12-13T00:00:00.000Z'
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Claude Live Integration',
      directoryPath: realDir,
      kind: 'directory',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Live Integration Session', createdAt: now },
      {
        lead: {
          agentId: 'claude',
          capability: leadCapability,
          model: 'claude-sonnet-5-5',
          effort: null,
        },
        roles: [
          defaultBuiltInAdvisorRole(ordinaryAdvisors ? 'claude' : 'codex'),
          {
            id: randomUUID(),
            slug: 'implementer',
            isBuiltin: false,
            displayName: 'Implementer',
            specialty: 'Implement edits',
            capability: 'write',
            writeScope: null,
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
          },
        ],
      },
    )
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    if (process.env['CLAUDE_CODE_ENABLE_CFC'] === undefined) {
      vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    }
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'claude', state: 'ready', executablePath: '/fake/claude', checkedAt: now },
          { agentId: 'codex', state: 'ready', executablePath: '/fake/codex', checkedAt: now },
          { agentId: 'agy', state: 'ready', executablePath: '/fake/agy', checkedAt: now },
        ],
      },
    })
    const harness = createControlledLiveHarness()
    const children: ControlledLiveHarness[] = []
    let spawning = harness
    const makeAdapter = () =>
      new ClaudeAgentAdapter('/fake/claude', {
        query: (params) => {
          spawning = harness.spawnCount() === 0 ? harness : createControlledLiveHarness()
          if (spawning !== harness) children.push(spawning)
          return spawning.query(params)
        },
        spawn: (() => spawning.child) as never,
        getSessionInfo: vi.fn() as never,
      })
    const adapter = makeAdapter()
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
      undefined,
      undefined,
      undefined,
      {
        listBlockingProjectSummaries: () => [],
        acquireProjectArchiveLock: () => () => undefined,
        releaseIdleProjectTerminals: async () => undefined,
        findTerminalOwnership: (terminalId) => ({
          terminalId,
          projectId,
          title: 'Output',
          cwd: realDir,
        }),
      },
    )
    onTestFinished(async () => {
      await flow.dispose()
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const coreObj = Reflect.get(flow, 'core') as ConversationRuntimeCore
    coreObj.adapters.set(`${sessionId}:claude`, {
      sessionId,
      agentId: 'claude',
      executablePath: '/fake/claude',
      cwd: realDir,
      adapter,
    })

    const sendMsg = async (content: string) => {
      const rev = db.conversationRepository.read(sessionId).commentsRevision
      return flow.send({
        sessionId,
        clientMessageId: randomUUID(),
        content,
        expectedCommentsRevision: rev,
        commentIds: [],
      })
    }

    // A single cold advisor and its clarification each use their own Adapter too.
    if (ordinaryAdvisors > 0) {
      const acquire = coreObj.adapterFor.bind(coreObj)
      vi.spyOn(coreObj, 'adapterFor').mockImplementation((...args) => {
        const suffix = args[6]
        if (suffix)
          coreObj.adapters.set(`${sessionId}:claude:${suffix}`, {
            sessionId,
            agentId: 'claude',
            executablePath: '/fake/claude',
            cwd: realDir,
            adapter: makeAdapter(),
          })
        return acquire(...args)
      })
    }
    let otherLease
    if (readOnlyBackground) {
      otherLease = coreObj.writes.reserveSend(sessionId, 'write', false)
    }
    // Turn 1: real Conversation.send (freezes inputBatchRef + FrozenSourceReader)
    const send1 = await sendMsg('First real persistent turn')
    expect(send1.ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
    const nativeSessionId = harness.receivedPrompts[0]!.session_id
    const run1 = db.conversationRepository.latestAgentRun(
      sessionId,
      'claude',
      undefined,
      LEAD_ROLE_ID,
    )!
    harness.push({
      type: 'system',
      subtype: 'init',
      session_id: nativeSessionId,
      model: 'claude-sonnet-5-5',
    } as unknown as SDKMessage)
    if (readOnlyBackground)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-live-1',
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
      } as unknown as SDKMessage)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run1.id,
      result: 'Turn 1 complete',
    } as SDKMessage)
    await vi.waitFor(() => expect(flow.diagnostics().activeExecutions).toBe(0))
    otherLease?.release()
    expect(harness.spawnCount()).toBe(1)

    return {
      db,
      coreObj,
      flow,
      adapter,
      harness,
      sessionId,
      nativeSessionId,
      run1,
      sendMsg,
      children,
      realDir,
    }
  }

  it('quarantines a timed-out Claude eviction until the late process exit and admits a fresh adapter', async () => {
    const { coreObj: core, adapter, harness, sessionId, realDir } = await startParkedSession()
    const key = `${sessionId}:claude`
    const acquire = () => core.adapterFor(sessionId, 'claude', '/fake/claude', undefined, realDir)
    vi.useFakeTimers()
    try {
      harness.close.mockImplementation(() => harness.closeStream())
      const evict = core.evictIdleAdaptersForSessions(new Set([sessionId]))
      await vi.advanceTimersByTimeAsync(2100)
      await evict
      expect(core.adapters.get(key)?.disposalState?.status).toBe('unconfirmed')
      expect(core.pinnedAdapterSlotCount()).toBe(1)
      await expect(acquire()).rejects.toThrow(/still closing/u)
      const exit = adapter.whenPhysicallyReleased()
      expect(exit).toBeDefined()
      harness.child.emit('close', 0, null)
      await exit
      await vi.advanceTimersByTimeAsync(0)
      expect(core.adapters.has(key)).toBe(false)
      expect(core.pinnedAdapterSlotCount()).toBe(0)
      expect(await acquire()).not.toBe(adapter)
    } finally {
      harness.closeStream()
      harness.child.emit('close', 0, null)
      vi.useRealTimers()
    }
  })

  async function startLiveBackground(
    ordinaryAdvisors = 0,
    leadCapability: 'write' | 'read_only' = 'write',
  ) {
    const {
      db,
      coreObj,
      flow,
      adapter,
      harness,
      sessionId,
      nativeSessionId,
      run1,
      sendMsg,
      children,
    } = await startParkedSession(ordinaryAdvisors, false, leadCapability)
    // Turn 2: real Conversation.send reuses the SAME ClaudeLiveSession and starts a live background task
    const send2 = await sendMsg('Second turn starts background watcher')
    expect(send2.ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
    expect(harness.spawnCount()).toBe(1)
    const run2 = db.conversationRepository.latestAgentRun(
      sessionId,
      'claude',
      undefined,
      LEAD_ROLE_ID,
    )!
    expect(run2.executorId).toBe(run1.executorId)
    for (let index = 0; index < ordinaryAdvisors; index++) {
      const request = db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: run2.id,
        rootUserMessageId: run2.userMessageId,
        roleSlug: 'advisor',
        nativeCallId: 'foreground-' + index,
        goal: 'Review section ' + index,
        doneCriteria: 'List the findings',
      })
      expect(request.ok).toBe(true)
    }
    harness.push({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-live-1',
      session_id: nativeSessionId,
      user_message_uuid: run2.id,
    } as unknown as SDKMessage)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run2.id,
      result: 'Background task started',
    } as SDKMessage)
    await vi.waitFor(() => expect(coreObj.activeExecutions.getByRunId(run2.id)).toBeUndefined())

    const pageAfterT2 = await flow.load({ scope: 'messages', sessionId })
    if (!pageAfterT2.ok || pageAfterT2.value.scope !== 'messages') {
      throw new Error('Expected messages page')
    }
    const bgIssueAfterT2 = pageAfterT2.value.header.sessionIssues?.agents.find(
      (issue) => issue.phase === 'background_working',
    )
    expect(bgIssueAfterT2?.backgroundStop?.runId).toBe(run2.id)
    // Live background work projects `agent_working` onto session activity so Sidebar & Header stay active.
    const expectedActivity = ordinaryAdvisors
      ? pageAfterT2.value.header.session.activity
      : { state: 'agent_working', agentId: 'claude' }
    expect(pageAfterT2.value.header.session.activity).toEqual(expectedActivity)

    const repo = db.conversationRepository
    const stageDelegation = () => {
      const result = repo.enqueueWakeRoleDelegation({
        sessionId,
        rootUserMessageId: run2.userMessageId,
        parentRunId: run2.id,
        nativeCallId: 'claude:wake:review',
        roleSlug: 'advisor',
        goal: 'Review wake output',
        doneCriteria: 'Return findings',
      })
      expect(result).toMatchObject({ ok: true, status: 'queued_on_turn' })
    }
    const stageBlockingDelegation = () => {
      const result = repo.enqueueWakeRoleDelegation({
        sessionId,
        rootUserMessageId: run2.userMessageId,
        parentRunId: run2.id,
        nativeCallId: 'claude:wake:implement',
        roleSlug: 'implementer',
        goal: 'Apply follow-up edits',
        doneCriteria: 'Update target files',
      })
      expect(result).toMatchObject({ ok: true, status: 'queued_on_turn' })
    }
    return {
      db,
      repo,
      core: coreObj,
      flow,
      adapter,
      harness,
      sessionId,
      nativeSessionId,
      run1,
      run2,
      sendMsg,
      stageDelegation,
      stageBlockingDelegation,
      children,
    }
  }

  it.each([1, 2])(
    '384f0aa3 hands the same live Query to Lead after %i same-CLI advisors and silent clarification',
    async (count) => {
      const { repo, adapter, run2, harness, children, nativeSessionId } =
        await startLiveBackground(count)
      const dispatch = vi.spyOn(adapter, 'run')
      const rows = () => repo.listDelegationsForParentRun(run2.id)
      await vi.waitFor(() => expect(children.length).toBe(count))
      expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('pending')
      expect(adapter.hasLiveBackgroundWork(run2.id, randomUUID())).toBe(false)
      expect(adapter.backgroundWork(run2.id, run2.executorId!)).toBe('stoppable')
      const done = 'Review complete.\n<pact_outcome status="done"/>'
      await Promise.all(
        children.map((child, i) =>
          finishChild(
            child,
            i === 0 ? '<pact_needs_lead>{"question":"Which edition?"}</pact_needs_lead>' : done,
          ),
        ),
      )
      await vi.waitFor(() => expect(children.length).toBe(count + 1))
      await finishChild(
        children[count]!,
        '<pact_lead_clarification>Latest.</pact_lead_clarification>',
      )
      await vi.waitFor(() => expect(children.length).toBe(count + 2))
      expect(
        children.every((child) => child.receivedPrompts[0]?.session_id !== nativeSessionId),
      ).toBe(true)
      expect(harness.close).not.toHaveBeenCalled()
      await finishChild(children[count + 1]!, done)
      await vi.waitFor(() => expect(harness.receivedPrompts.length).toBe(3))
      const resume = dispatch.mock.calls.at(-1)![0]
      expect(resume.expectedBackgroundHandoff).toEqual({
        runId: run2.id,
        executorId: run2.executorId,
        nativeSessionId,
        bindingGeneration: run2.bindingGeneration,
      })
      expect(resume.promptEnvelope.delegationResolution?.workspaceChangedDuringReview).toBe(true)
      expect(
        count > 1
          ? resume.promptEnvelope.delegationResolutions?.map((r) => r.workspaceChangedDuringReview)
          : [true],
      ).toEqual(Array.from({ length: count }, () => true))
      expect(rows().every((r) => r.resumeLeadRunId === resume.runId)).toBe(true)
      expect(harness.spawnCount()).toBe(1)
      expect(adapter.backgroundWork(resume.runId, run2.executorId!)).toBe('stoppable')
      expect(adapter.backgroundWork(run2.id, run2.executorId!)).toBeUndefined()
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: resume.runId,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: resume.runId,
        result: 'Reviewed.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(resume.runId)?.status).toBe('completed'))
    },
    20_000,
  )

  it('defers write Lead handoff resume when an older Lead run is unknown, then auto-resumes on normal path once live background settles', async () => {
    const { db, repo, core, sessionId, adapter, run1, run2, harness, children, nativeSessionId } =
      await startLiveBackground(1)
    const dispatch = vi.spyOn(adapter, 'run')
    const rows = () => repo.listDelegationsForParentRun(run2.id)
    await vi.waitFor(() => expect(children.length).toBe(1))
    // Mark older persistent Lead run P0 as unknown while P1 is still pending.
    db.drizzle.run(sql`
      UPDATE agent_runs SET native_effects_state = 'unknown' WHERE id = ${run1.id}
    `)
    await finishChild(children[0]!, 'Review complete.\n<pact_outcome status="done"/>')
    await vi.waitFor(() => expect(rows()[0]?.status).toBe('completed'))
    await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
    await new Promise<void>((done) => setImmediate(done))
    // Must neither start a handoff resume while P0 is unconfirmed nor hard-fail with resumeFailedAt.
    expect(rows()[0]?.resumeFailedAt).toBeUndefined()
    expect(rows()[0]?.resumeLeadRunId).toBeUndefined()
    expect(harness.receivedPrompts).toHaveLength(2)

    // Once P1 settles cleanly, P1 supersedes P0 and normal cold Lead Resume starts automatically.
    harness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-live-1',
      status: 'completed',
      session_id: nativeSessionId,
      user_message_uuid: run2.id,
    } as unknown as SDKMessage)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      result: 'Background finished.',
    } as SDKMessage)
    await vi.waitFor(() => expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('settled'))
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
    const resume = dispatch.mock.calls.at(-1)![0]
    expect(resume.expectedBackgroundHandoff).toBeUndefined()
    expect(repo.findRun(resume.runId)?.turnWriteAccess).toBe('write')
    expect(rows()[0]?.resumeLeadRunId).toBe(resume.runId)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: resume.runId,
      result: 'Summarized.',
    } as SDKMessage)
    await vi.waitFor(() => expect(repo.findRun(resume.runId)?.status).toBe('completed'))
  })

  it.each(['0', '1'])(
    'keeps the live Query read-only after checkout release (Chrome default %s)',
    async (chrome) => {
      vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', chrome)
      const {
        db,
        coreObj: core,
        adapter,
        harness,
        sessionId,
        run1,
        sendMsg,
        nativeSessionId,
        children,
      } = await startParkedSession(0, true)
      const repo = db.conversationRepository
      expect(repo.findRun(run1.id)).toMatchObject({
        turnWriteAccess: 'read_only',
        nativeEffectsState: 'pending',
      })
      expect(core.writes.sessionWriteBlocked(sessionId)).toBe(false)
      const check = vi.spyOn(adapter, 'canAcceptTurnWithLiveBackground')
      expect(core.gate.projectImmediateSendWithLiveBackground(sessionId)).toBe('available')
      const [target] = check.mock.calls.at(-1)!
      expect(adapter.projectTurnWithLiveBackground({ ...target, turnWriteAccess: 'write' })).toBe(
        'unavailable',
      )
      expect(target.turnWriteAccess).toBe('read_only')
      const dispatch = vi.spyOn(adapter, 'run')
      expect(await sendMsg('Coordinate while the watcher runs')).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      const next = dispatch.mock.calls[0]![0]
      expect(next).toMatchObject({
        expectedBackgroundHandoff: { runId: run1.id, executorId: run1.executorId },
        turnWriteAccess: 'read_only',
        strictFrozenReadOnly: true,
        requireBlockingReadOnlyHook: true,
      })
      expect(next.roleInstructions).toBe(target.roleInstructions)
      expect(repo.writes.owner(next.runId)).toBeUndefined()
      expect(repo.readReceivedInput(sessionId)).toBeUndefined()
      expect(children).toHaveLength(0)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: next.runId,
        result: 'Still watching.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(next.runId)?.status).toBe('completed'))
    },
  )

  it('compares the live Claude config, including the source reader, policy, role instructions and roster', async () => {
    const { core, adapter, sessionId } = await startLiveBackground()
    const check = vi.spyOn(adapter, 'canAcceptTurnWithLiveBackground')
    expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(true)
    const [target] = check.mock.calls.at(-1)!
    for (const change of [
      { hasSourceReader: false },
      { bindingGeneration: target.bindingGeneration + 1 },
      { roleInstructions: 'New instructions' },
      { compactRoster: 'New roster' },
      { turnWriteAccess: 'read_only' as const },
      { executorId: randomUUID() },
      { runId: randomUUID() },
    ]) {
      expect(adapter.canAcceptTurnWithLiveBackground({ ...target, ...change })).toBe(false)
      expect(adapter.projectTurnWithLiveBackground({ ...target, ...change })).toBe('unavailable')
    }
    // Expired Chrome preference cache projects `unconfirmed` (neutral UI) instead of false `unavailable`.
    resetClaudeInChromeExtensionCacheForTests()
    const prevEnv = process.env['CLAUDE_CODE_ENABLE_CFC']
    delete process.env['CLAUDE_CODE_ENABLE_CFC']
    try {
      expect(adapter.canAcceptTurnWithLiveBackground(target)).toBe(false)
      expect(adapter.projectTurnWithLiveBackground(target)).toBe('unconfirmed')
      expect(core.gate.projectImmediateSendWithLiveBackground(sessionId)).toBe('unconfirmed')
      expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(true)
    } finally {
      if (prevEnv !== undefined) process.env['CLAUDE_CODE_ENABLE_CFC'] = prevEnv
    }
  })

  it('admits sixteen concurrent reviews in bounded waves and skips a queued sibling under live background', async () => {
    const { repo, run2, harness, children, sessionId, nativeSessionId } =
      await startLiveBackground(16)
    await vi.waitFor(() => expect(children).toHaveLength(6), { timeout: 6000 })
    const batch = repo.metadataPatch(sessionId).fanoutBatch!
    const queued = batch.members.filter((member) => member.canSkip)
    expect(queued).toHaveLength(10)
    expect(
      repo.skipQueuedReadOnlyDelegation({
        sessionId,
        delegationId: queued[0]!.delegationId,
      }).action,
    ).toBe('skipped')
    for (const start of [0, 6, 12]) {
      const end = Math.min(start + 6, 15)
      // oxlint-disable-next-line no-await-in-loop -- Each wave holds its six real slots.
      await vi.waitFor(() => expect(children).toHaveLength(end), { timeout: 6000 })
      // oxlint-disable-next-line no-await-in-loop -- Releasing the wave admits the next set.
      await Promise.all(children.slice(start, end).map((child) => finishChild(child, 'Reviewed.')))
    }
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
    const all = repo.listDelegationsForParentRun(run2.id)
    const resumeId = all[0]!.resumeLeadRunId
    expect(resumeId).toBeTruthy()
    expect(all.every((row) => row.resumeLeadRunId === resumeId)).toBe(true)
    expect(harness.spawnCount()).toBe(1)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: resumeId,
      result: 'Reviewed all.',
    } as SDKMessage)
    await vi.waitFor(() => expect(repo.findRun(resumeId!)?.status).toBe('completed'))
  }, 30_000)

  it('defers exactly one unavailable handoff and never returns Lead resume input', async () => {
    const { repo, adapter, run2, children, sendMsg, sessionId } = await startLiveBackground(1)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    expect((await sendMsg('@advisor Keep queued follow-up')).ok).toBe(true)
    const queued = repo.queueState(sessionId).input
    expect(queued?.state).toBe('queued')
    const returned = vi.spyOn(repo, 'returnUnsentRunInput')
    const original = adapter.run.bind(adapter)
    const dispatch = vi.spyOn(adapter, 'run').mockImplementation((input, signal) => {
      // Make the real native acquire lose the admitted executor, before reading input.
      if (!input.expectedBackgroundHandoff) return original(input, signal)
      return original(
        {
          ...input,
          expectedBackgroundHandoff: {
            ...input.expectedBackgroundHandoff,
            executorId: randomUUID(),
          },
        },
        signal,
      )
    })
    await finishChild(children[0]!, 'Findings.\n<pact_outcome status="done"/>')
    const row = () => repo.listDelegationsForParentRun(run2.id)[0]!
    await vi.waitFor(() => expect(row().resumeFailedAt).toBeTruthy())
    expect(dispatch.mock.calls.filter(([i]) => i.expectedBackgroundHandoff)).toHaveLength(2)
    expect(returned).not.toHaveBeenCalled()
    expect(repo.queueState(sessionId).input).toEqual(queued)
    for (const [attempt] of dispatch.mock.calls) {
      expect(repo.findRun(attempt.runId)).toMatchObject({
        status: 'failed',
        dispatchPhase: 'not_sent',
        nativeEffectsState: 'not_dispatched',
      })
    }
    expect(repo.getRoleDelegation(row().id)?.resumeLeadRunId).toBeNull()
    expect(adapter.backgroundWork(run2.id, run2.executorId!)).toBe('stoppable')
  })

  it('reuses one real ClaudeLiveSession across Conversation.send turns, hands off live background work immediately without queuing, and lets Stop background run independently during Turn 3', async () => {
    const { db, flow, adapter, harness, sessionId, nativeSessionId, run1, run2, sendMsg } =
      await startLiveBackground()
    // Turn 3: user sends immediately while bg-live-1 is STILL running -> NO queue, immediate execution on SAME live session!
    const dispatch = vi.spyOn(adapter, 'run')
    const send3 = await sendMsg('Follow-up while background task keeps running')
    expect(send3.ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
    expect(harness.spawnCount()).toBe(1)
    const run3 = db.conversationRepository.latestAgentRun(
      sessionId,
      'claude',
      undefined,
      LEAD_ROLE_ID,
    )!
    expect(dispatch.mock.calls[0]?.[0].expectedBackgroundHandoff).toEqual({
      runId: run2.id,
      executorId: run2.executorId,
      nativeSessionId,
      bindingGeneration: run2.bindingGeneration ?? 1,
    })
    expect(run3.id).not.toBe(run2.id)
    expect(run3.executorId).toBe(run1.executorId)
    expect(run3.turnWriteAccess).toBe('write')
    expect(db.conversationRepository.writes.owner(run3.id)?.runId).toBe(run3.id)
    expect(db.conversationRepository.writes.owner(run3.id)?.effectRunId).toBeNull()
    const allowed = await harness.getPreToolUseHook()!(
      {
        hook_event_name: 'PreToolUse',
        session_id: nativeSessionId,
        tool_name: 'Write',
        tool_use_id: 'guard',
        tool_input: {},
      },
      'guard',
      { signal: new AbortController().signal },
    )
    expect(allowed).not.toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })

    const pageDuringT3 = await flow.load({ scope: 'messages', sessionId })
    if (!pageDuringT3.ok || pageDuringT3.value.scope !== 'messages') {
      throw new Error('Expected messages page')
    }
    expect(pageDuringT3.value.header.queue?.input ?? null).toBeNull()
    const bgIssueDuringT3 = pageDuringT3.value.header.sessionIssues?.agents.find(
      (issue) => issue.phase === 'background_working',
    )
    expect(bgIssueDuringT3?.backgroundStop?.runId).toBe(run3.id)
    // While Turn 3 foreground is actively streaming, the banner must honestly indicate queued send.
    expect(bgIssueDuringT3?.reasonKey).toBe('conversation.background.strip_hint_queued')

    // User independently clicks Stop background WHILE Turn 3 is streaming -> stops ONLY bg-live-1 without aborting Turn 3!
    const stopResult = flow.stop({
      sessionId,
      background: bgIssueDuringT3!.backgroundStop!,
    })
    expect(stopResult.ok).toBe(true)
    await vi.waitFor(() => expect(harness.stopTask).toHaveBeenCalledWith('bg-live-1'))
    expect(harness.interrupt).not.toHaveBeenCalled()
    expect(harness.isPromptClosed()).toBe(false)
    harness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-live-1',
      status: 'stopped',
      session_id: nativeSessionId,
      user_message_uuid: run3.id,
    } as unknown as SDKMessage)

    // Turn 3 finishes normally with its reply!
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run3.id,
      result: 'Turn 3 completed without interruption',
    } as SDKMessage)
    await vi.waitFor(() => expect(flow.diagnostics().activeExecutions).toBe(0))
    expect(db.conversationRepository.findRun(run3.id)?.status).toBe('completed')
    expect(db.conversationRepository.findRun(run3.id)?.nativeEffectsState).toBe('settled')
    const pageAfterT3 = await flow.load({ scope: 'messages', sessionId })
    if (!pageAfterT3.ok || pageAfterT3.value.scope !== 'messages') {
      throw new Error('Expected messages page after Turn 3')
    }
    expect(pageAfterT3.value.header.session.activity.state).toBe('idle')
  })

  it('384f0aa3 queues Send behind a queued_on_turn writable wake delegation and projects the same decision', async () => {
    const { core, repo, sessionId, stageBlockingDelegation, sendMsg, harness } =
      await startLiveBackground()
    expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(true)
    stageBlockingDelegation()
    expect(core.gate.hasSessionOperation(sessionId, { allowUnresolvedArchive: true })).toBe(true)
    expect(core.gate.hasSessionOperation(sessionId, { delegationScope: 'in_flight_only' })).toBe(
      false,
    )
    expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(false)
    const result = await sendMsg('Wait for the delegation')
    expect(result).toMatchObject({ ok: true })
    expect(repo.readReceivedInput(sessionId)?.content).toBe('Wait for the delegation')
    expect(harness.receivedPrompts).toHaveLength(2)
  })

  it('falls back before reserving preparation when a blocking delegation arrives at enqueue', async () => {
    const { core, repo, sessionId, stageBlockingDelegation, sendMsg } = await startLiveBackground()
    const enqueue = core.sendAndSteer.enqueueSend.bind(core.sendAndSteer)
    const prepare = vi.spyOn(core, 'prepareSession')
    vi.spyOn(core.sendAndSteer, 'enqueueSend').mockImplementationOnce((...args) => {
      expect(args[1].expectedBackgroundHandoff).toBeDefined()
      stageBlockingDelegation()
      return enqueue(...args)
    })
    const result = await sendMsg('Queue at admission')
    expect(result).toMatchObject({ ok: true })
    expect(prepare).not.toHaveBeenCalled()
    expect(repo.readReceivedInput(sessionId)?.content).toBe('Queue at admission')
  })

  it.each(['delegation', 'replacement'] as const)(
    'queues the original body and attachment once if a %s appears during preparation',
    async (race) => {
      const { core, flow, repo, sessionId, stageBlockingDelegation, run1, run2, harness } =
        await startLiveBackground()
      const collect = core.collectHandoff.bind(core)
      const preparation = vi
        .spyOn(core, 'collectHandoff')
        .mockImplementationOnce(async (...args) => {
          const context = await collect(...args)
          if (race === 'delegation') stageBlockingDelegation()
          else {
            // Same adapter, executor, native session and generation, different Run.
            const owner = core.gate.activeBackgroundOwner(sessionId)!
            vi.spyOn(core.gate, 'listLiveBackgroundOwners').mockReturnValue([
              { ...owner, run: { ...owner.run, id: run1.id } },
            ])
          }
          return context
        })
      const clientMessageId = randomUUID()
      const content = 'preserve this chunked message '.repeat(350).trim()
      const inputId = writeChunkedConversationInput(
        repo,
        sessionId,
        clientMessageId,
        content,
        'sender',
      )
      const terminalId = randomUUID()
      const consume = vi.spyOn(repo, 'consumeConversationInput')
      const receive = vi.spyOn(repo, 'receiveQueuedInput')
      const input = {
        sessionId,
        clientMessageId,
        inputId,
        content: '',
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
        commentIds: [],
        terminalAttachments: [
          { terminalId, title: 'Output', capturedText: 'frozen terminal output' },
        ],
      }
      const result = await flow.send(input, 'sender')
      expect(await flow.send(input, 'sender')).toMatchObject({
        ok: true,
        value: { receivedInputIds: [clientMessageId] },
      })
      expect(preparation).toHaveBeenCalledOnce()
      expect(result).toMatchObject({ ok: true, value: { queuedInputIds: [clientMessageId] } })
      expect(receive).toHaveBeenCalledOnce()
      expect(consume).not.toHaveBeenCalled()
      expect(repo.readReceivedInput(sessionId)).toMatchObject({
        id: clientMessageId,
        inputId,
        content,
        anchorRunId: race === 'replacement' ? run1.id : run2.id,
        metadata: { terminalAttachments: [{ terminalId, excerpt: 'frozen terminal output' }] },
      })
      expect(harness.receivedPrompts).toHaveLength(2)
    },
  )

  it.each(['write', 'read_only'] as const)(
    'starts directly when the admitted %s background naturally drains during preparation',
    async (access) => {
      vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
      const ctx =
        access === 'write' ? await startLiveBackground() : await startParkedSession(0, true)
      const { db, harness, sessionId, adapter, nativeSessionId, sendMsg, children } = ctx
      const core = 'core' in ctx ? ctx.core : ctx.coreObj
      const background = 'run2' in ctx ? ctx.run2 : ctx.run1
      const repo = db.conversationRepository
      expect(background.turnWriteAccess).toBe(access)
      const reserve = vi.spyOn(core.writes, 'reserveSend')
      const dispatch = vi.spyOn(adapter, 'run')
      const collect = core.collectHandoff.bind(core)
      vi.spyOn(core, 'collectHandoff').mockImplementationOnce(async (...args) => {
        const context = await collect(...args)
        expect(reserve).not.toHaveBeenCalled()
        harness.push({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'bg-live-1',
          status: 'completed',
          session_id: nativeSessionId,
          user_message_uuid: background.id,
        } as unknown as SDKMessage)
        harness.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: nativeSessionId,
          result: 'Background work finished.',
        } as SDKMessage)
        await vi.waitFor(() =>
          expect(repo.findRun(background.id)?.nativeEffectsState).toBe('settled'),
        )
        return context
      })
      expect(await sendMsg('After natural drain')).toMatchObject({ ok: true })
      // A drained isolated Query must restart to regain write access.
      const active = () => (access === 'write' ? harness : children[0])
      await vi.waitFor(() =>
        expect(active()?.receivedPrompts).toHaveLength(access === 'write' ? 3 : 1),
      )
      expect(dispatch.mock.calls[0]?.[0].turnWriteAccess).toBe('write')
      expect(repo.writes.owner(dispatch.mock.calls[0]![0].runId)).toBeDefined()
      expect(dispatch.mock.calls[0]?.[0].expectedBackgroundHandoff).toBeUndefined()
      expect(repo.readReceivedInput(sessionId)).toBeUndefined()
      active()!.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: dispatch.mock.calls[0]![0].runId,
        result: 'Done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
    },
  )

  it('never starts immediately after natural background drain when strict sendBlock would fail', async () => {
    const { db, core, repo, harness, sessionId, adapter, run2, nativeSessionId, sendMsg } =
      await startLiveBackground()
    const dispatch = vi.spyOn(adapter, 'run')
    const collect = core.collectHandoff.bind(core)
    vi.spyOn(core, 'collectHandoff').mockImplementationOnce(async (...args) => {
      const context = await collect(...args)
      const now = new Date().toISOString()
      db.drizzle.run(sql`
        INSERT INTO agent_runs (
          id, session_id, user_message_id, agent_id, role_id, role_persistence, turn_write_access,
          context_mode, status, attempt_count, settings_revision,
          dispatch_phase, native_effects_state, control_disposition, created_at, updated_at
        ) VALUES (
          ${randomUUID()}, ${sessionId}, ${run2.userMessageId}, 'codex', 'builtin:advisor', 'ephemeral_cold', 'read_only',
          'clean_brief', 'completed', 1, 1,
          'ended', 'pending', 'retained', ${now}, ${now}
        )
      `)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        result: 'Background work finished.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('settled'))
      return context
    })
    const result = await sendMsg('Should not bypass strict sendBlock after drain')
    expect(dispatch).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true })
    expect(repo.readReceivedInput(sessionId)?.content).toBe(
      'Should not bypass strict sendBlock after drain',
    )

    // Also verify the drain -> immediate branch explicitly re-runs the interactive send gate.
    const strictSpy = vi
      .spyOn(repo, 'nativeRecoveryBlocksInput')
      .mockImplementation((_sid, mode) => mode !== 'live_background_queue')
    try {
      const admission = core.gate.resolveSendAdmission(sessionId, {
        expectedBackgroundHandoff: {
          runId: run2.id,
          executorId: run2.executorId!,
          nativeSessionId: run2.nativeSessionId!,
          bindingGeneration: run2.bindingGeneration ?? 1,
        },
      })
      // Clear the cold pending row so canStartAfterBackgroundDrain reaches the strict sendBlock check.
      db.drizzle.run(sql`
        UPDATE agent_runs
        SET native_effects_state = 'settled'
        WHERE session_id = ${sessionId} AND role_persistence = 'ephemeral_cold'
      `)
      expect(admission).toEqual({ kind: 'queue', reason: 'live_background' })
      expect(
        core.gate.resolveSendAdmission(sessionId, {
          expectedBackgroundHandoff: {
            runId: run2.id,
            executorId: run2.executorId!,
            nativeSessionId: run2.nativeSessionId!,
            bindingGeneration: run2.bindingGeneration ?? 1,
          },
        }),
      ).toEqual({ kind: 'blocked', reason: 'native_recovery_required' })
    } finally {
      strictSpy.mockRestore()
    }
  })

  it('publishes only the final visible handoff change when delegation advances drain', async () => {
    const { core, flow, repo, sessionId, stageBlockingDelegation, run2, adapter } =
      await startLiveBackground()
    // The wake still owns the Query during staging. Its release and cancellation coalesce.
    const wake = vi.spyOn(adapter, 'isBackgroundWakeRunning').mockReturnValue(true)
    const listener = vi.fn<Parameters<Conversation['subscribe']>[0]>()
    const unsubscribe = flow.subscribe(listener)
    try {
      stageBlockingDelegation()
      core.publish(repo.metadataPatch(sessionId))
      expect(
        listener.mock.calls[0]?.[0].sessionIssues?.agents.find((item) => item.runId === run2.id)
          ?.reasonKey,
      ).toBe('conversation.background.strip_hint_waiting_write_queued')
      listener.mockClear()
      core.delegations.onRunSettled(run2)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      expect(repo.listDelegationsForParentRun(run2.id)[0]?.status).toBe('queued_on_turn')
      // Once waitingForWriteLease is marked, further wake-blocked advances emit no redundant patch.
      listener.mockClear()
      core.delegations.onRunSettled(run2)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      expect(listener).not.toHaveBeenCalled()
      wake.mockRestore()
      core.delegations.onRunSettled(run2)
      core.delegations.onRunSettled(run2)
      repo.cancelUnstartedDelegationsForParentRun(run2.id, 'user_skipped_queued')
      expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(false)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(true)
      expect(listener).toHaveBeenCalledOnce()
      const issue = listener.mock.calls[0]?.[0].sessionIssues?.agents.find(
        (item) => item.runId === run2.id,
      )
      expect(issue?.phase).toBe('background_working')
      expect(issue?.reasonKey).toBeUndefined()
      expect(core.delegations.isAdvancingOrPreparing(sessionId)).toBe(false)
    } finally {
      unsubscribe()
    }
  })

  it('re-publishes live background projection when workspace finalization barrier clears after Turn 2', async () => {
    const { core, flow, repo, sessionId, run1, run2 } = await startLiveBackground()
    const listener = vi.fn<Parameters<Conversation['subscribe']>[0]>()
    const unsubscribe = flow.subscribe(listener)
    const originalWorkspaceChanges = core.workspaceChanges
    const finishGate = Promise.withResolvers<void>()
    Object.defineProperty(core, 'workspaceChanges', {
      configurable: true,
      writable: true,
      value: {
        finish: async () => {
          await finishGate.promise
          return undefined
        },
        pendingSessionIds: () => [],
      },
    })
    try {
      // Start finalizeWorkspaceChanges on completed non-background run1 so RunExecutor holds
      // finalizingWorkspaceChanges for sessionId while run2 keeps live background active.
      const finalizePromise = core.executor.finalizeWorkspaceChanges(run1.id)
      // While the workspace finalization barrier is held, live background strip must warn messages will queue.
      core.publish(repo.metadataPatch(sessionId))
      expect(
        listener.mock.calls.at(-1)?.[0].sessionIssues?.agents.find((item) => item.runId === run2.id)
          ?.reasonKey,
      ).toBe('conversation.background.strip_hint_queued')
      listener.mockClear()

      // Resolving finalizeWorkspaceChanges clears the barrier and must emit a fresh metadataPatch dropping reasonKey.
      finishGate.resolve()
      await finalizePromise
      expect(listener).toHaveBeenCalledOnce()
      const issue = listener.mock.calls[0]?.[0].sessionIssues?.agents.find(
        (item) => item.runId === run2.id,
      )
      expect(issue?.phase).toBe('background_working')
      expect(issue?.reasonKey).toBeUndefined()
    } finally {
      unsubscribe()
      Object.defineProperty(core, 'workspaceChanges', {
        configurable: true,
        writable: true,
        value: originalWorkspaceChanges,
      })
    }
  })

  it('does not publish metadata or self-requeue when no-progress advances drain without visible handoff changes', async () => {
    const { db, core, flow, repo, sessionId, run2 } = await startLiveBackground()
    const enqueued = repo.enqueueWakeRoleDelegation({
      sessionId,
      rootUserMessageId: run2.userMessageId,
      parentRunId: run2.id,
      nativeCallId: 'claude:wake:settled-specialist',
      roleSlug: 'advisor',
      goal: 'Check diff',
      doneCriteria: 'Report issues',
    })
    if (!enqueued.ok) throw new Error('expected wake delegation')
    const specialistRunId = randomUUID()
    const now = new Date().toISOString()
    db.drizzle.run(sql`
      INSERT INTO agent_runs (
        id, session_id, user_message_id, agent_id, role_id, role_persistence, turn_write_access,
        context_mode, delegation_id, status, attempt_count, settings_revision,
        dispatch_phase, native_effects_state, control_disposition, created_at, updated_at
      ) VALUES (
        ${specialistRunId}, ${sessionId}, ${run2.userMessageId}, 'codex', 'advisor', 'ephemeral_cold', 'read_only',
        'clean_brief', ${enqueued.delegationId}, 'failed', 1, 1,
        'ended', 'unknown', 'retained', ${now}, ${now}
      )
    `)
    db.drizzle.run(sql`
      UPDATE role_delegations
      SET status = 'cancelled', specialist_run_id = ${specialistRunId}
      WHERE id = ${enqueued.delegationId}
    `)
    const specialistRun = repo.findRun(specialistRunId)!
    const listener = vi.fn<Parameters<Conversation['subscribe']>[0]>()
    const scheduleSpy = vi.spyOn(core.collaboration, 'schedulePendingRoutedContinuations')
    const unsubscribe = flow.subscribe(listener)
    try {
      core.delegations.onRunSettled(run2)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      core.delegations.onRunSettled(specialistRun)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      core.delegations.onRunSettled(specialistRun)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(listener).not.toHaveBeenCalled()
      expect(scheduleSpy).not.toHaveBeenCalled()
      expect(core.delegations.isAdvancingOrPreparing(sessionId)).toBe(false)
    } finally {
      unsubscribe()
      scheduleSpy.mockRestore()
    }
  })

  it('returns a bounded conflict reason when an internal send cannot queue', async () => {
    const { core, repo, sessionId, stageBlockingDelegation, run2 } = await startLiveBackground()
    const diagnostic = vi.spyOn(utilityLog, 'recordDiagnostic')
    try {
      stageBlockingDelegation()
      const result = await core.sendAndSteer.enqueueSend(
        {
          sessionId,
          clientMessageId: randomUUID(),
          content: 'private message',
          expectedCommentsRevision: repo.read(sessionId).commentsRevision,
          commentIds: [],
        },
        {
          sourceMessageId: run2.userMessageId,
          expectedBackgroundHandoff: {
            runId: run2.id,
            executorId: run2.executorId!,
            nativeSessionId: run2.nativeSessionId!,
            bindingGeneration: run2.bindingGeneration ?? 1,
          },
        },
      )
      expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(diagnostic).toHaveBeenCalledWith({
        operation: 'send',
        phase: 'blocked',
        level: 'warn',
        scope: 'request',
        sessionId,
        code: 'CONFLICT',
        conflictReason: 'pending_delegation',
        admissionDecision: 'queue',
        blockingReason: 'pending_delegation',
        blockingRunId: run2.id,
      })
      expect(repo.readReceivedInput(sessionId)).toBeUndefined()
    } finally {
      diagnostic.mockRestore()
    }
  })

  it('never spawns a second Claude Query when live background handoff eligibility drops before acquireClaudeLiveSession', async () => {
    const harness = createControlledLiveHarness()
    const querySpy = vi.fn(harness.query)
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: querySpy,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const run2Id = randomUUID()
    try {
      // Turn 1 spawns a background task, completes its root reply, then transitions to awaiting_wake
      // (which revokes `backgroundHandoffHandler` while the live Query remains alive and busy).
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          {
            ...makeRunInput({
              runId: run1Id,
              sessionId,
              nativeSessionId,
              permissionMode: 'full',
            }),
            runPurpose: 'delegation_synthesis',
          },
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      expect(querySpy).toHaveBeenCalledTimes(1)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-race-1',
        description: 'background check',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Turn 1 done',
      } as SDKMessage)
      await turn1
      await vi.waitFor(() =>
        expect(
          adapter.canAcceptTurnWithLiveBackground({
            runId: run1Id,
            executorId: adapter.executorId,
            bindingGeneration: 1,
            roleCapability: 'write',
            turnWriteAccess: 'write',
            hasSourceReader: false,
            requestSessionTitle: false,
            sessionId,
            cwd: '/tmp/pact-claude-live-test',
            nativeSessionId,
            model: 'claude-sonnet-5-5',
            permissionMode: 'full',
          }),
        ).toBe(true),
      )
      expect(
        adapter.canAcceptTurnWithLiveBackground({
          runId: run1Id,
          executorId: adapter.executorId,
          bindingGeneration: 1,
          roleCapability: 'write',
          turnWriteAccess: 'write',
          hasSourceReader: false,
          requestSessionTitle: false,
          sessionId,
          cwd: '/tmp/pact-claude-live-test',
          nativeSessionId,
          model: 'claude-sonnet-5-5',
          permissionMode: 'full',
          taskControls: true,
        }),
      ).toBe(false)
      const blocked = async () => {
        const input = makeRunInput({
          runId: randomUUID(),
          sessionId,
          nativeSessionId,
          permissionMode: 'full',
        })
        for await (const event of adapter.run(
          {
            ...input,
            roleCapability: 'write',
            turnWriteAccess: 'read_only',
            requireBlockingReadOnlyHook: true,
            strictFrozenReadOnly: true,
            host: {
              ...input.host,
              taskControl: {
                listActiveTasks: () => ({ ok: true, tasks: [], hasMore: false }),
                listTaskResults: () => ({ ok: true, results: [], hasMore: false }),
                readTaskResult: async () => ({ ok: false, code: 'not_ready' }),
                cancelTask: () => {
                  throw Error('Unexpected task call')
                },
              },
            },
            expectedBackgroundHandoff: {
              runId: run1Id,
              executorId: adapter.executorId,
              nativeSessionId,
              bindingGeneration: 1,
            },
          },
          new AbortController().signal,
        ))
          void event
      }
      await expect(blocked()).rejects.toMatchObject({ name: 'ClaudeHandoffUnavailableError' })
      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(harness.receivedPrompts).toHaveLength(1)
      // Background task completes and enters awaiting_wake -> revokes handoff eligibility while Query stays alive.
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-race-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      await vi.waitFor(() =>
        expect(
          adapter.canAcceptTurnWithLiveBackground({
            runId: run1Id,
            executorId: adapter.executorId,
            bindingGeneration: 1,
            roleCapability: 'write',
            turnWriteAccess: 'write',
            hasSourceReader: false,
            requestSessionTitle: false,
            sessionId,
            cwd: '/tmp/pact-claude-live-test',
            nativeSessionId,
            model: 'claude-sonnet-5-5',
            permissionMode: 'full',
          }),
        ).toBe(false),
      )

      // Turn 2 arriving with expectedBackgroundHandoff MUST fail cleanly as confirmed unsent
      // via ClaudeHandoffUnavailableError (zero second Query, zero unknown side effects, zero no_evidence).
      const turn2Effects: string[] = []
      const turn2Evidence: string[] = []
      await expect(
        (async () => {
          for await (const ev of adapter.run(
            {
              ...makeRunInput({
                runId: run2Id,
                sessionId,
                nativeSessionId,
                permissionMode: 'full',
                host: {
                  effects: {
                    reportNativeEffects: (effect) => {
                      turn2Effects.push(effect.state)
                    },
                  },
                  lifecycle: {
                    recordNativeEvidence: (evidence) => {
                      turn2Evidence.push(evidence.kind)
                    },
                  },
                },
              }),
              expectedBackgroundHandoff: {
                runId: run1Id,
                executorId: adapter.executorId,
                nativeSessionId,
                bindingGeneration: 1,
              },
            },
            new AbortController().signal,
          )) {
            void ev
          }
        })(),
      ).rejects.toMatchObject({
        name: 'ClaudeHandoffUnavailableError',
        kind: 'transient_transport',
      })
      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(turn2Effects).not.toContain('unknown')
      expect(turn2Evidence).not.toContain('no_evidence')
    } finally {
      harness.closeStream()
      harness.child.emit('close', 0, null)
      await adapter.dispose()
    }
  })

  it('refuses to overwrite a retiring ClaudeLiveSession whose OS process has not exited yet', async () => {
    vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    vi.useFakeTimers()
    const harness = createControlledLiveHarness()
    const querySpy = vi.fn(harness.query)
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: querySpy,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const run2Id = randomUUID()
    try {
      // Turn 1 completes cleanly and parks idle; idle TTL expires so session begins closing,
      // but OS child process delays exit past the 2s grace -> session stays `isRetiring`.
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({ runId: run1Id, sessionId, nativeSessionId }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.advanceTimersByTimeAsync(0)
      expect(harness.receivedPrompts).toHaveLength(1)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Turn 1 complete',
      } as SDKMessage)
      await turn1

      // Close the SDK stream on TTL close without emitting OS child exit so the session stays `isRetiring`.
      harness.close.mockImplementationOnce(() => {
        harness.closeStream()
      })
      // Expire idle TTL + 2s close wait without emitting child close -> enters isRetiring.
      await vi.advanceTimersByTimeAsync(180_000 + 2_100)
      expect(adapter.hasActiveResources()).toBe(true)

      // Turn 2 must NOT overwrite the retiring live session or launch a second Query.
      await expect(
        (async () => {
          for await (const ev of adapter.run(
            makeRunInput({ runId: run2Id, sessionId, nativeSessionId }),
            new AbortController().signal,
          )) {
            void ev
          }
        })(),
      ).rejects.toMatchObject({
        name: 'ClaudeHandoffUnavailableError',
        kind: 'transient_transport',
      })
      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(adapter.hasActiveResources()).toBe(true)

      // Once late OS close arrives, retiring ownership releases cleanly.
      harness.closeStream()
      harness.child.emit('close', 0, null)
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.hasActiveResources()).toBe(false)
    } finally {
      harness.closeStream()
      harness.child.emit('close', 0, null)
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  it('clears stale hasWakeCandidate once a new foreground assistant round consumes a foreground task_notification (no 30s wake wait)', async () => {
    vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    vi.useFakeTimers()
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const effects: string[] = []
    try {
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({
            runId: run1Id,
            sessionId,
            nativeSessionId,
            host: {
              effects: {
                reportNativeEffects: (report) => {
                  effects.push(report.state)
                },
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.advanceTimersByTimeAsync(0)
      expect(harness.receivedPrompts).toHaveLength(1)

      // Foreground assistant round 1, then a background task starts and completes mid-turn.
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-round-1',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Checking status...' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-mid-1',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-mid-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      // New foreground assistant round 2 folds and consumes that task_notification before result!
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-round-2',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'All checks finished, delegating next.' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'All checks finished, delegating next.',
      } as SDKMessage)

      await turn1
      await vi.advanceTimersByTimeAsync(0)
      // Must settle immediately without entering the 30s wake lease!
      expect(effects).toContain('settled')
      expect(adapter.hasActiveBackgroundWork(run1Id)).toBe(false)
    } finally {
      harness.closeStream()
      harness.child.emit('close', 0, null)
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  it('skips root wake lease after a foreground delegation commits, while preserving real post-terminal background wakes', async () => {
    vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    vi.useFakeTimers()
    const setupCommittedDelegation = async (withPostTerminalBgTask: boolean) => {
      const harness = createControlledLiveHarness()
      let capturedDelegateHandler: ((raw: unknown, extra: unknown) => Promise<unknown>) | undefined
      const wrappedQuery: typeof sdkQuery = (params) => {
        const leadServer = params.options?.mcpServers?.pact_lead as
          | { instance?: object | undefined }
          | undefined
        const tools = leadServer?.instance
          ? Reflect.get(leadServer.instance, '_registeredTools')
          : undefined
        const tool =
          tools && typeof tools === 'object' ? Reflect.get(tools, 'delegate_role') : undefined
        capturedDelegateHandler =
          tool && typeof tool === 'object'
            ? (Reflect.get(tool, 'handler') as typeof capturedDelegateHandler)
            : undefined
        return harness.query(params)
      }

      const adapter = new ClaudeAgentAdapter('/fake/claude', {
        query: wrappedQuery,
        spawn: harness.spawn as never,
        getSessionInfo: vi.fn() as never,
      })
      const sessionId = randomUUID()
      const nativeSessionId = randomUUID()
      const runId = randomUUID()
      const effects: string[] = []
      const enqueued: string[] = []
      const bgReports: string[] = []
      const turn = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({
            runId,
            sessionId,
            nativeSessionId,
            roleId: 'lead',
            subagentDepth: 0,
            host: {
              effects: {
                reportNativeEffects: (report) => {
                  effects.push(report.state)
                },
                recordBackgroundReport: async (report) => {
                  bgReports.push(report.text)
                },
              },
              workflow: {
                validateDelegation: (req) => ({
                  ok: true,
                  targetRoleSlug: req.roleSlug,
                  capability: 'read_only',
                }),
                enqueueDelegation: (req) => {
                  enqueued.push(req.roleSlug)
                  return {
                    ok: true,
                    delegationId: randomUUID(),
                    targetRoleSlug: req.roleSlug,
                    status: 'queued_on_turn',
                    idempotentReplay: false,
                  }
                },
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.advanceTimersByTimeAsync(0)
      expect(harness.receivedPrompts).toHaveLength(1)
      const preHook = harness.getPreToolUseHook()
      expect(preHook).toBeDefined()
      expect(capturedDelegateHandler).toBeDefined()

      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: nativeSessionId,
      } as unknown as SDKMessage)
      await vi.advanceTimersByTimeAsync(0)

      const toolUseId = 'tu-delegate-1'
      const delegateInput = {
        roleSlug: 'aide',
        goal: 'Inspect auth handlers',
        doneCriteria: 'Return file paths',
      }
      await preHook!(
        {
          hook_event_name: 'PreToolUse',
          session_id: nativeSessionId,
          tool_name: 'mcp__pact_lead__delegate_role',
          tool_use_id: toolUseId,
          tool_input: delegateInput,
        },
        toolUseId,
        { signal: new AbortController().signal },
      )
      const toolResult = (await capturedDelegateHandler!(delegateInput, {
        _meta: { 'claudecode/toolUseId': toolUseId },
      })) as {
        content: Array<{ text: string }>
      }
      // Commit the foreground delegation via tool_use + tool_result so validatedDelegations empties
      // while committedDelegationCount becomes 1.
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        user_message_uuid: runId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-del-1',
          model: 'claude-sonnet-5-5',
          content: [
            {
              type: 'tool_use',
              id: toolUseId,
              name: 'mcp__pact_lead__delegate_role',
              input: delegateInput,
            },
          ],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'user',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        user_message_uuid: runId,
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: toolUseId,
              content: toolResult.content[0]!.text,
            },
          ],
        },
      } as unknown as SDKMessage)
      if (withPostTerminalBgTask) {
        harness.push({
          type: 'system',
          subtype: 'task_started',
          task_id: 'bg-live-real',
          session_id: nativeSessionId,
          user_message_uuid: runId,
        } as unknown as SDKMessage)
      } else {
        // A stale task_notification arrives right before root result (no subsequent assistant round).
        harness.push({
          type: 'system',
          subtype: 'task_started',
          task_id: 'bg-stale',
          session_id: nativeSessionId,
          user_message_uuid: runId,
        } as unknown as SDKMessage)
        harness.push({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'bg-stale',
          status: 'completed',
          session_id: nativeSessionId,
          user_message_uuid: runId,
        } as unknown as SDKMessage)
      }
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: runId,
        result: 'Delegated to @aide.',
      } as SDKMessage)
      await turn
      await vi.advanceTimersByTimeAsync(0)
      return { harness, adapter, nativeSessionId, runId, effects, enqueued, bgReports }
    }

    try {
      // Case 1: Zero active background work + committed foreground delegation => immediate settle (no 30s wake!).
      const noBg = await setupCommittedDelegation(false)
      try {
        expect(noBg.enqueued).toEqual(['aide'])
        expect(noBg.effects).toContain('settled')
        expect(noBg.adapter.hasActiveBackgroundWork(noBg.runId)).toBe(false)
      } finally {
        await disposeControlledLiveContext(noBg)
      }

      // Case 2: Real active background work still keeps drain alive and enters post-terminal wake!
      const withBg = await setupCommittedDelegation(true)
      try {
        expect(withBg.enqueued).toEqual(['aide'])
        expect(withBg.adapter.hasActiveBackgroundWork(withBg.runId)).toBe(true)
        withBg.harness.push({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'bg-live-real',
          status: 'completed',
          session_id: withBg.nativeSessionId,
          user_message_uuid: withBg.runId,
        } as unknown as SDKMessage)
        await vi.advanceTimersByTimeAsync(0)
        expect(withBg.effects).not.toContain('settled')
        withBg.harness.push({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: withBg.nativeSessionId,
          parent_tool_use_id: null,
          message: {
            id: 'msg-real-wake',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'Real background task finished.' }],
          },
        } as unknown as SDKMessage)
        withBg.harness.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: withBg.nativeSessionId,
          result: 'Real background task finished.',
        } as SDKMessage)
        for (let tick = 0; tick < 5; tick += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Flush chained async reportBackgroundReport -> settle microtasks under fake timers.
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(withBg.bgReports).toEqual(['Real background task finished.'])
        expect(withBg.effects).toContain('settled')
      } finally {
        await disposeControlledLiveContext(withBg)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves existing live background Claude Query untouched when Turn 2 is cancelled during async pre-acquire/Chrome probe', async () => {
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const run1Id = randomUUID()
    const run2Id = randomUUID()
    const turn1Effects: string[] = []
    const turn1Reasons: Array<string | undefined> = []
    const turn1Reports: string[] = []
    try {
      const turn1 = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({
            runId: run1Id,
            sessionId,
            nativeSessionId,
            permissionMode: 'full',
            host: {
              effects: {
                reportNativeEffects: (r) => {
                  turn1Effects.push(r.state)
                  turn1Reasons.push(r.reason)
                },
                recordBackgroundReport: async (r) => {
                  turn1Reports.push(r.text)
                },
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-protect-1',
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1Id,
        result: 'Turn 1 foreground done.',
      } as SDKMessage)
      await turn1
      expect(adapter.hasLiveBackgroundWork(run1Id)).toBe(true)

      // Start Turn 2 and cancel immediately during async pre-acquire/Chrome probe!
      const turn2Abort = new AbortController()
      const turn2Task = (async () => {
        for await (const ev of adapter.run(
          {
            ...makeRunInput({
              runId: run2Id,
              sessionId,
              nativeSessionId,
              permissionMode: 'full',
            }),
            expectedBackgroundHandoff: {
              runId: run1Id,
              executorId: adapter.executorId,
              nativeSessionId,
              bindingGeneration: 1,
            },
          },
          turn2Abort.signal,
        )) {
          void ev
        }
      })()
      turn2Abort.abort()
      await expect(turn2Task).rejects.toMatchObject({ kind: 'user_stopped' })

      // Turn 1's live Query MUST remain open, unhanded-off, and still observing bg-protect-1!
      expect(harness.close).not.toHaveBeenCalled()
      expect(harness.isPromptClosed()).toBe(false)
      expect(adapter.hasLiveBackgroundWork(run1Id)).toBe(true)
      expect(turn1Effects).toEqual([])

      // R3-4: Even if a caller wakes Turn 1's drain loop via backgroundHandoffHandler and aborts
      // before handoff commits, Turn 1 re-arms its wake waiter so Turn 3 can still hand off
      // immediately with ZERO new SDK frames!
      const runtimeObj = Reflect.get(adapter, 'runtime') as {
        liveSessions: Map<
          string,
          {
            executorId: string
            backgroundHandoffHandler?: (s?: AbortSignal) => Promise<unknown>
          }
        >
      }
      const liveEntry = [...runtimeObj.liveSessions.values()][0]
      expect(liveEntry?.backgroundHandoffHandler).toBeDefined()
      const midHandoffAbort = new AbortController()
      const cancelledHandoff = liveEntry!.backgroundHandoffHandler!(midHandoffAbort.signal)
      midHandoffAbort.abort()
      expect(await cancelledHandoff).toBeUndefined()
      expect(adapter.hasLiveBackgroundWork(run1Id)).toBe(true)

      const run3Id = randomUUID()
      const turn3Task = (async () => {
        for await (const ev of adapter.run(
          {
            ...makeRunInput({
              runId: run3Id,
              sessionId,
              nativeSessionId,
              permissionMode: 'full',
            }),
            expectedBackgroundHandoff: {
              runId: run1Id,
              executorId: liveEntry!.executorId,
              nativeSessionId,
              bindingGeneration: 1,
            },
          },
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      expect(harness.spawnCount()).toBe(1)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3Id,
        result: 'Turn 3 handed off cleanly after cancelled Turn 2 wake.',
      } as SDKMessage)
      await turn3Task
      expect(turn1Effects).toContain('settled')
      expect(turn1Reasons).toContain('background_handed_off')
      expect(turn1Reports).toEqual([])

      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-protect-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run3Id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-bg-protect-done',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Protected background task completed.' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        result: 'Protected background task completed.',
      } as SDKMessage)
      await vi.waitFor(() => expect(adapter.hasLiveBackgroundWork(run3Id)).toBe(false))
    } finally {
      await disposeControlledLiveContext({ harness, adapter })
    }
  })

  it('projects a real pending background side chat as isRunning=true, needsAttention=false, activeCount=1, attentionCount=0 across pages while keeping SQLite recovery flags intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-sidechat-bg-live-'))
    const realDir = realpathSync(dir)
    const migrationsFolder = resolvePath(
      import.meta.dirname,
      '../../../../../../packages/persistence/drizzle',
    )
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const harness = createControlledLiveHarness()
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            executablePath: '/fake/claude',
            state: 'ready',
            checkedAt: new Date().toISOString(),
          },
          {
            agentId: 'codex',
            executablePath: '/fake/codex',
            state: 'ready',
            checkedAt: new Date().toISOString(),
          },
          {
            agentId: 'agy',
            executablePath: '/fake/agy',
            state: 'ready',
            checkedAt: new Date().toISOString(),
          },
        ],
      },
    })
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )

    try {
      const projectId = randomUUID()
      const parentSessionId = randomUUID()
      const baseTime = '2026-12-14T01:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'SideChat BG Repo',
        directoryPath: realDir,
        kind: 'directory',
        createdAt: baseTime,
      })
      db.sessionRepository.create(
        { id: parentSessionId, projectId, title: 'Main Session', createdAt: baseTime },
        {
          lead: { agentId: 'claude', model: 'claude-sonnet-5-5', effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )

      // Create 6 side chats with deterministic strictly-increasing timestamps so sc0 lives on page 2.
      const sideChatIds: string[] = []
      for (let i = 0; i < 6; i += 1) {
        const created = db.conversationRepository.createSideChat({
          operationId: randomUUID(),
          parentSessionId,
          origin: 'btw',
        }).sideChat
        const ts = new Date(Date.parse(baseTime) + (i + 1) * 1_000).toISOString()
        db.drizzle.run(
          sql`UPDATE sessions SET created_at = ${ts}, updated_at = ${ts} WHERE id = ${created.id}`,
        )
        sideChatIds.push(created.id)
      }
      const bgSideChatId = sideChatIds[0]!
      const claudeAdapter = new ClaudeAgentAdapter('/fake/claude', {
        query: harness.query,
        spawn: harness.spawn as never,
        getSessionInfo: vi.fn() as never,
      })
      const coreObj = Reflect.get(flow, 'core') as { adapters: Map<string, unknown> }
      coreObj.adapters.set(`${bgSideChatId}:claude`, {
        sessionId: bgSideChatId,
        agentId: 'claude',
        executablePath: '/fake/claude',
        cwd: realDir,
        adapter: claudeAdapter,
      })
      const drafts = db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: bgSideChatId,
      })
      if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')

      const sendRes = await flow.send({
        sessionId: bgSideChatId,
        clientMessageId: randomUUID(),
        content: 'Start side chat background job',
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
        freezeDrafts: false,
      })
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      const nativeSessionId = harness.receivedPrompts[0]!.session_id
      const run = db.conversationRepository.read(bgSideChatId).runs[0]!

      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: nativeSessionId,
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-sidechat-1',
        session_id: nativeSessionId,
        user_message_uuid: run.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        user_message_uuid: run.id,
        parent_tool_use_id: null,
        message: {
          id: 'msg-sc-fg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Running check in background.' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run.id,
        result: 'Running check in background.',
      } as SDKMessage)

      // Wait for foreground completion while background task remains live & pending.
      await vi.waitFor(() => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.findRun(run.id)?.nativeEffectsState).toBe('pending')
      })

      // Persisted SQLite needs_attention IS 1 (background_check recovery evidence preserved),
      // yet live listSideChats projects Running with attentionCount=0 across both pages!
      const persistedFlag = db.drizzle.get<{ needs_attention: number }>(
        sql`SELECT needs_attention FROM sessions WHERE id = ${bgSideChatId}`,
      )
      expect(persistedFlag?.needs_attention).toBe(1)

      const page1 = await flow.listSideChats({ parentSessionId, direction: 'older', limit: 5 })
      expect(page1.ok).toBe(true)
      if (!page1.ok) throw new Error(page1.error.message)
      expect(page1.value.activeCount).toBe(1)
      expect(page1.value.attentionCount).toBe(0)
      expect(page1.value.nextCursor).toBeTruthy()

      const page2 = await flow.listSideChats({
        parentSessionId,
        direction: 'older',
        limit: 5,
        cursor: page1.value.nextCursor!,
      })
      expect(page2.ok).toBe(true)
      if (!page2.ok) throw new Error(page2.error.message)
      expect(page2.value.activeCount).toBe(1)
      expect(page2.value.attentionCount).toBe(0)
      const bgEntry = page2.value.items.find((item) => item.id === bgSideChatId)
      expect(bgEntry).toMatchObject({ isRunning: true, needsAttention: false })

      // Complete background task -> wake -> settles cleanly to activeCount=0, attentionCount=0!
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-sidechat-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-sc-bg-done',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Side chat background finished.' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        result: 'Side chat background finished.',
      } as SDKMessage)
      await vi.waitFor(() => {
        expect(db.conversationRepository.findRun(run.id)?.nativeEffectsState).toBe('settled')
      })
      const afterSettle = await flow.listSideChats({
        parentSessionId,
        direction: 'older',
        limit: 5,
        cursor: page1.value.nextCursor!,
      })
      expect(afterSettle.ok).toBe(true)
      if (!afterSettle.ok) throw new Error(afterSettle.error.message)
      expect(afterSettle.value.activeCount).toBe(0)
      expect(afterSettle.value.attentionCount).toBe(0)
      expect(afterSettle.value.items.find((item) => item.id === bgSideChatId)).toMatchObject({
        isRunning: false,
        needsAttention: false,
      })

      // R3-5: If a side chat's foreground root turn fails (activity='error') while a background
      // task remains live, listSideChats MUST preserve needsAttention=true (never mask as Running).
      const errSideChatId = sideChatIds[5]!
      const errHarness = createControlledLiveHarness()
      coreObj.adapters.set(`${errSideChatId}:claude`, {
        sessionId: errSideChatId,
        agentId: 'claude',
        executablePath: '/fake/claude',
        cwd: realDir,
        adapter: new ClaudeAgentAdapter('/fake/claude', {
          query: errHarness.query,
          spawn: errHarness.spawn as never,
          getSessionInfo: vi.fn() as never,
        }),
      })
      const errDrafts = db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: errSideChatId,
      })
      if (errDrafts.scope !== 'drafts') throw new Error('Expected drafts page')
      const errSend = await flow.send({
        sessionId: errSideChatId,
        clientMessageId: randomUUID(),
        content: 'Start side chat whose foreground fails while bg task stays alive',
        expectedCommentsRevision: errDrafts.commentsRevision,
        commentIds: [],
        freezeDrafts: false,
      })
      expect(errSend.ok).toBe(true)
      await vi.waitFor(() => expect(errHarness.receivedPrompts).toHaveLength(1))
      const errNativeId = errHarness.receivedPrompts[0]!.session_id
      const errRun = db.conversationRepository.read(errSideChatId).runs[0]!
      errHarness.push({
        type: 'system',
        subtype: 'init',
        session_id: errNativeId,
      } as unknown as SDKMessage)
      errHarness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-sidechat-err-1',
        session_id: errNativeId,
        user_message_uuid: errRun.id,
      } as unknown as SDKMessage)
      errHarness.push({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: errNativeId,
        user_message_uuid: errRun.id,
        result: 'Foreground turn errored while background task stays alive.',
      } as unknown as SDKMessage)
      await vi.waitFor(() => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.findRun(errRun.id)?.nativeEffectsState).toBe('pending')
      })
      const errPage1 = await flow.listSideChats({ parentSessionId, direction: 'older', limit: 5 })
      expect(errPage1.ok).toBe(true)
      if (!errPage1.ok) throw new Error(errPage1.error.message)
      expect(errPage1.value.attentionCount).toBe(1)
      expect(errPage1.value.activeCount).toBe(1)
      expect(errPage1.value.items.find((item) => item.id === errSideChatId)).toMatchObject({
        isRunning: false,
        needsAttention: true,
      })
      errHarness.closeStream()
      errHarness.child.emit('close', 0, null)
    } finally {
      harness.closeStream()
      harness.child.emit('close', 0, null)
      await flow.dispose()
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('normalizes skip_transcript and ambient across task_started, background_tasks_changed, task_updated, and foreground promotion (M1 S1-4)', () => {
    const work = new ClaudeNativeWork()

    // 1. Foreground & background task_started with skip_transcript: true -> zero activeTaskCount, zero wake candidate.
    const fgSkip = work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'housekeeping-fg',
      is_backgrounded: false,
      skip_transcript: true,
    } as unknown as SDKMessage)
    expect(fgSkip.nonAmbientTaskStarted).toBe(false)
    expect(work.activeTaskCount).toBe(0)

    const bgSkip = work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'housekeeping-bg',
      skip_transcript: true,
    } as unknown as SDKMessage)
    expect(bgSkip.nonAmbientTaskStarted).toBe(false)
    expect(bgSkip.reportableBackgroundObserved).toBe(false)
    expect(work.activeTaskCount).toBe(0)

    // 2. Real foreground task promoted via is_backgrounded: true counts as active non-ambient background work.
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'real-promoted',
      is_backgrounded: false,
    } as unknown as SDKMessage)
    expect(work.activeTaskCount).toBe(0)
    const promoted = work.observe({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'real-promoted',
      run_id: 'run-current',
      patch: { status: 'running', is_backgrounded: true, run_id: 'run-current' },
    } as unknown as SDKMessage)
    expect(promoted.nonAmbientTaskStarted).toBe(true)
    expect(promoted.reportableBackgroundObserved).toBe(true)
    expect(work.activeTaskCount).toBe(1)

    // 3. Stale ambient task_updated for a different runId must NOT hide the active task.
    work.observe({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'real-promoted',
      run_id: 'run-old',
      patch: { status: 'running', skip_transcript: true },
    } as unknown as SDKMessage)
    expect(work.activeTaskCount).toBe(1)

    // Matching ambient task_updated reclassifies to ambient -> tasksBecameEmpty=true, zero wake candidate.
    const reclassified = work.observe({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'real-promoted',
      run_id: 'run-current',
      patch: { status: 'running', skip_transcript: true },
    } as unknown as SDKMessage)
    expect(reclassified.tasksBecameEmpty).toBe(true)
    expect(work.activeTaskCount).toBe(0)
    expect(work.hasWakeCandidate).toBe(false)

    // 4. background_tasks_changed treats skip_transcript tasks as ambient while tracking real tasks.
    const level = work.observe({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'ambient-1', skip_transcript: true },
        { task_id: 'real-bg-2', run_id: 'run-current' },
      ],
    } as unknown as SDKMessage)
    expect(level.nonAmbientTaskStarted).toBe(true)
    expect(work.activeTaskCount).toBe(1)
  })

  it('emits zero background_working or background_check flashes across 5 cold Claude specialists with subagents, awaiting_wake, and delayed exit drain while keeping 30s wake lease and real wake promotion (M1 01, 03, N05, N06)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-m1-cold-deflicker-'))
    const realDir = realpathSync(dir)
    const migrationsFolder = resolvePath(
      import.meta.dirname,
      '../../../../../../packages/persistence/drizzle',
    )
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            executablePath: '/fake/claude',
            state: 'ready',
            checkedAt: new Date().toISOString(),
          },
        ],
      },
    })

    const harness = createControlledLiveHarness()
    const createdAdapters: ClaudeAgentAdapter[] = []
    let currentAdapter: ClaudeAgentAdapter | undefined
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const baseTime = '2026-12-21T11:00:00.000Z'
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'M1 Cold Repo',
      directoryPath: realDir,
      kind: 'directory',
      createdAt: baseTime,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'M1 Cold Specialists', createdAt: baseTime },
      {
        lead: { agentId: 'claude', model: 'claude-sonnet-5-5', effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    const coreObj = Reflect.get(flow, 'core') as ConversationRuntimeCore & {
      adapters: Map<string, unknown>
    }
    vi.spyOn(coreObj, 'adapterFor').mockImplementation(
      async (sid, aid, exe, _sig, cwd, onAcquired, slotSuffix, reservation) => {
        const adapter = new ClaudeAgentAdapter('/fake/claude', {
          query: harness.query,
          spawn: harness.spawn as never,
          getSessionInfo: vi.fn() as never,
        })
        createdAdapters.push(adapter)
        currentAdapter = adapter
        const key = slotSuffix ? `${sid}:${aid}:${slotSuffix}` : `${sid}:${aid}`
        coreObj.adapters.set(key, {
          sessionId: sid,
          agentId: aid,
          executablePath: exe ?? '/fake/claude',
          cwd: cwd ?? realDir,
          adapter,
        })
        onAcquired?.(adapter)
        reservation?.release()
        return adapter
      },
    )

    const observedSpuriousPhases: string[] = []
    let allowVisibleWakePromotion = false
    const unsubscribe = flow.subscribe((patch) => {
      if (patch.sessionId !== sessionId) return
      for (const issue of patch.sessionIssues?.agents ?? []) {
        if (
          !allowVisibleWakePromotion &&
          (issue.phase === 'background_working' || issue.phase === 'background_check')
        ) {
          observedSpuriousPhases.push(`${issue.runId}:${issue.phase}`)
        }
      }
    })

    try {
      const runColdSpecialist = async (index: number, triggerRealWake: boolean) => {
        const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
        if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')
        const sendRes = await flow.send({
          sessionId,
          clientMessageId: randomUUID(),
          content: `@advisor inspect cold target ${index}`,
          expectedCommentsRevision: drafts.commentsRevision,
          commentIds: [],
          freezeDrafts: false,
        })
        expect(sendRes.ok).toBe(true)
        await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(index + 1))
        const nativeSessionId = harness.receivedPrompts[index]!.session_id
        const run = db.conversationRepository
          .read(sessionId)
          .runs.find((r) => r.roleId === 'builtin:advisor' && r.status === 'running')!

        harness.push({
          type: 'system',
          subtype: 'init',
          session_id: nativeSessionId,
        } as unknown as SDKMessage)
        // Mid-run internal subagent started & completed -> creates wake candidate!
        harness.push({
          type: 'system',
          subtype: 'task_started',
          task_id: `sub-${index}`,
          session_id: nativeSessionId,
          user_message_uuid: run.id,
        } as unknown as SDKMessage)
        // During foreground run, cold specialist must NOT project global background_working or sidebar indicator.
        expect(coreObj.liveProjection.liveBackgroundAgentForSession(sessionId)).toBeUndefined()
        const midIssues = coreObj.liveProjection.sessionIssues(
          sessionId,
          db.conversationRepository.nativeContexts(sessionId),
        )
        expect(midIssues.agents).toEqual([])

        harness.push({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: nativeSessionId,
          user_message_uuid: run.id,
          parent_tool_use_id: null,
          message: {
            id: `msg-cold-${index}`,
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: `Advisor check ${index} done.` }],
          },
        } as unknown as SDKMessage)
        harness.push({
          type: 'system',
          subtype: 'task_notification',
          task_id: `sub-${index}`,
          status: 'completed',
          session_id: nativeSessionId,
          user_message_uuid: run.id,
        } as unknown as SDKMessage)
        harness.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: nativeSessionId,
          user_message_uuid: run.id,
          result: `Advisor check ${index} done.`,
        } as SDKMessage)

        // Foreground execution exits into 30s awaiting_wake while nativeEffectsState stays 'pending'.
        await vi.waitFor(() => {
          expect(flow.diagnostics().activeExecutions).toBe(0)
          expect(db.conversationRepository.findRun(run.id)?.nativeEffectsState).toBe('pending')
        })
        const refreshedRun = db.conversationRepository.findRun(run.id)!
        // Physical 30s wake lease stays alive ('stoppable'), while UI projection hides idle awaiting_wake!
        expect(currentAdapter!.backgroundWork(run.id, refreshedRun.executorId!)).toBe('stoppable')
        expect(
          currentAdapter!.projectedBackgroundWork(run.id, refreshedRun.executorId!),
        ).toBeUndefined()
        expect(coreObj.liveProjection.liveBackgroundAgentForSession(sessionId)).toBeUndefined()
        expect(
          coreObj.liveProjection.sessionIssues(
            sessionId,
            db.conversationRepository.nativeContexts(sessionId),
          ).agents,
        ).toEqual([])

        if (triggerRealWake) {
          allowVisibleWakePromotion = true
          harness.push({
            type: 'system',
            subtype: 'task_started',
            task_id: 'wake-real-task',
            session_id: nativeSessionId,
            user_message_uuid: run.id,
          } as unknown as SDKMessage)
          await vi.waitFor(() => {
            if (
              currentAdapter!.projectedBackgroundWork(run.id, refreshedRun.executorId!) !==
                'stoppable' ||
              coreObj.liveProjection.liveBackgroundAgentForSession(sessionId) !== 'claude'
            ) {
              throw new Error('Waiting for wake visibility promotion')
            }
          })
          const wakePhases = coreObj.liveProjection
            .sessionIssues(sessionId, db.conversationRepository.nativeContexts(sessionId))
            .agents.map((a) => `${a.runId}:${a.phase}`)
          harness.push({
            type: 'system',
            subtype: 'task_notification',
            task_id: 'wake-real-task',
            status: 'completed',
            session_id: nativeSessionId,
            user_message_uuid: run.id,
          } as unknown as SDKMessage)
          harness.push({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: nativeSessionId,
            result: 'Wake completed.',
          } as SDKMessage)
          await vi.waitFor(() => {
            if (
              currentAdapter!.projectedBackgroundWork(run.id, refreshedRun.executorId!) !==
              undefined
            ) {
              throw new Error('Waiting for wake drain')
            }
          })
          allowVisibleWakePromotion = false
          harness.closeStream()
          const duringDrainBg = coreObj.liveProjection.liveBackgroundAgentForSession(sessionId)
          harness.child.exitCode = 0
          harness.child.emit('close', 0, null)
          await vi.waitFor(() => {
            if (db.conversationRepository.findRun(run.id)?.nativeEffectsState !== 'settled') {
              throw new Error('Waiting for settled')
            }
          })
          return { runId: run.id, wakePhases, duringDrainBg }
        }

        // Delay OS child exit after closing stream -> zero background_check flash during final drain!
        harness.closeStream()
        const duringDrainBg = coreObj.liveProjection.liveBackgroundAgentForSession(sessionId)
        harness.child.exitCode = 0
        harness.child.emit('close', 0, null)
        await vi.waitFor(() => {
          if (db.conversationRepository.findRun(run.id)?.nativeEffectsState !== 'settled') {
            throw new Error('Waiting for settled')
          }
        })
        return { runId: run.id, wakePhases: [] as string[], duringDrainBg }
      }

      const r0 = await runColdSpecialist(0, false)
      const r1 = await runColdSpecialist(1, false)
      const r2 = await runColdSpecialist(2, false)
      const r3 = await runColdSpecialist(3, false)
      const r4 = await runColdSpecialist(4, true)
      expect([r0, r1, r2, r3, r4].map((r) => r.duringDrainBg)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ])
      expect(r4.wakePhases).toContain(`${r4.runId}:background_working`)
      expect(observedSpuriousPhases).toEqual([])
    } finally {
      unsubscribe()
      harness.closeStream()
      if (harness.child.exitCode === null) {
        harness.child.exitCode = 0
        harness.child.emit('close', 0, null)
      }
      await flow.dispose()
      await Promise.all(createdAdapters.map((adapter) => adapter.dispose()))
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves real post-terminal background strip + Stop for detached cold tasks and persistent Lead foreground/cross-turn work (M1 02, R4)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-m1-real-bg-keep-'))
    const realDir = realpathSync(dir)
    const migrationsFolder = resolvePath(
      import.meta.dirname,
      '../../../../../../packages/persistence/drizzle',
    )
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            executablePath: '/fake/claude',
            state: 'ready',
            checkedAt: new Date().toISOString(),
          },
        ],
      },
    })
    const harness = createControlledLiveHarness()
    const createdAdapters: ClaudeAgentAdapter[] = []
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const baseTime = '2026-12-21T11:30:00.000Z'
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'M1 Real BG Repo',
      directoryPath: realDir,
      kind: 'directory',
      createdAt: baseTime,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'M1 Real BG Session', createdAt: baseTime },
      {
        lead: { agentId: 'claude', model: 'claude-sonnet-5-5', effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    const coreObj = Reflect.get(flow, 'core') as ConversationRuntimeCore & {
      adapters: Map<string, unknown>
    }
    vi.spyOn(coreObj, 'adapterFor').mockImplementation(
      async (sid, aid, exe, _sig, cwd, onAcquired, slotSuffix, reservation) => {
        const key = slotSuffix ? `${sid}:${aid}:${slotSuffix}` : `${sid}:${aid}`
        const existing = coreObj.adapters.get(key) as { adapter: ClaudeAgentAdapter } | undefined
        const adapter =
          existing?.adapter ??
          (() => {
            const next = new ClaudeAgentAdapter('/fake/claude', {
              query: harness.query,
              spawn: harness.spawn as never,
              getSessionInfo: vi.fn() as never,
            })
            createdAdapters.push(next)
            return next
          })()
        coreObj.adapters.set(key, {
          sessionId: sid,
          agentId: aid,
          executablePath: exe ?? '/fake/claude',
          cwd: cwd ?? realDir,
          adapter,
        })
        onAcquired?.(adapter)
        reservation?.release()
        return adapter
      },
    )

    try {
      // 1. Cold @advisor leaves a REAL detached background task running after foreground result -> MUST show strip & allow Stop!
      const drafts1 = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts1.scope !== 'drafts') throw new Error('Expected drafts page')
      expect(
        (
          await flow.send({
            sessionId,
            clientMessageId: randomUUID(),
            content: '@advisor run detached scan',
            expectedCommentsRevision: drafts1.commentsRevision,
            commentIds: [],
            freezeDrafts: false,
          })
        ).ok,
      ).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      const coldNativeId = harness.receivedPrompts[0]!.session_id
      const coldRun = db.conversationRepository.read(sessionId).runs[0]!

      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: coldNativeId,
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'detached-cold-bg',
        session_id: coldNativeId,
        user_message_uuid: coldRun.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: coldNativeId,
        user_message_uuid: coldRun.id,
        parent_tool_use_id: null,
        message: {
          id: 'msg-detached-cold',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Foreground finished, bg task still running.' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: coldNativeId,
        user_message_uuid: coldRun.id,
        result: 'Foreground finished, bg task still running.',
      } as SDKMessage)

      await vi.waitFor(() => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.findRun(coldRun.id)?.nativeEffectsState).toBe('pending')
      })
      expect(coreObj.liveProjection.liveBackgroundAgentForSession(sessionId)).toBe('claude')
      const coldDetachedIssues = coreObj.liveProjection.sessionIssues(
        sessionId,
        db.conversationRepository.nativeContexts(sessionId),
      )
      expect(coldDetachedIssues.agents).toContainEqual(
        expect.objectContaining({
          runId: coldRun.id,
          phase: 'background_working',
          backgroundStop: expect.objectContaining({ runId: coldRun.id }),
        }),
      )

      // Stop detached cold background work via public stopBackgroundRun API.
      const stopTarget = coldDetachedIssues.agents[0]!.backgroundStop!
      harness.stopTask.mockImplementationOnce(async (taskId: string) => {
        harness.push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'stopped',
          session_id: coldNativeId,
          user_message_uuid: coldRun.id,
        } as unknown as SDKMessage)
      })
      const stopResult = flow.stop({
        sessionId,
        background: stopTarget,
      })
      expect(stopResult.ok).toBe(true)
      await vi.waitFor(() => expect(harness.stopTask).toHaveBeenCalledWith('detached-cold-bg'))
      harness.closeStream()
      harness.child.exitCode = 0
      harness.child.emit('close', 0, null)
      await vi.waitFor(() => {
        expect(db.conversationRepository.findRun(coldRun.id)?.nativeEffectsState).toBe('settled')
      })

      // 2. Persistent Lead starting background work during foreground streaming MUST still project background_working!
      const drafts2 = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts2.scope !== 'drafts') throw new Error('Expected drafts page')
      expect(
        (
          await flow.send({
            sessionId,
            clientMessageId: randomUUID(),
            content: 'Lead foreground turn with background task',
            expectedCommentsRevision: drafts2.commentsRevision,
            commentIds: [],
            freezeDrafts: false,
          })
        ).ok,
      ).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      const leadNativeId = harness.receivedPrompts[1]!.session_id
      const leadRun = db.conversationRepository
        .read(sessionId)
        .runs.find((r) => r.roleId === LEAD_ROLE_ID && r.status === 'running')!
      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: leadNativeId,
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'lead-fg-bg',
        session_id: leadNativeId,
        user_message_uuid: leadRun.id,
      } as unknown as SDKMessage)
      await vi.waitFor(() => {
        const leadFgIssues = coreObj.liveProjection.sessionIssues(
          sessionId,
          db.conversationRepository.nativeContexts(sessionId),
        )
        expect(leadFgIssues.agents).toContainEqual(
          expect.objectContaining({
            runId: leadRun.id,
            phase: 'background_working',
            backgroundStop: expect.objectContaining({ runId: leadRun.id }),
          }),
        )
      })
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'lead-fg-bg',
        status: 'stopped',
        session_id: leadNativeId,
        user_message_uuid: leadRun.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: leadNativeId,
        user_message_uuid: leadRun.id,
        result: 'Lead finished.',
      } as SDKMessage)
      await vi.waitFor(() => expect(flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      harness.closeStream()
      harness.child.exitCode = 0
      harness.child.emit('close', 0, null)
      await flow.dispose()
      await Promise.all(createdAdapters.map((adapter) => adapter.dispose()))
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('M2 (R57, R60-R62): ClaudeNativeWork records wall-clock batch start on first non-ambient task, ignores ambient/hooks/duplicates/level snapshots, survives handoff, and resets after idle', () => {
    let monoMs = 10_000
    const wallTimes = [
      '2026-12-22T10:00:00.000Z',
      '2026-12-22T10:15:00.000Z',
      '2026-12-22T10:30:00.000Z',
      '2026-12-22T10:40:00.000Z',
    ]
    let wallIdx = 0
    const wallNow = vi.fn(() => wallTimes[Math.min(wallIdx++, wallTimes.length - 1)]!)
    const work = new ClaudeNativeWork(() => (monoMs += 500), wallNow)

    // Ambient, hook, and non-backgrounded foreground tasks must NOT start batch timing.
    work.observe({
      type: 'system',
      subtype: 'hook_started',
      hook_id: 'hook-1',
    } as unknown as SDKMessage)
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'ambient-1',
      skip_transcript: true,
    } as unknown as SDKMessage)
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'fg-1',
      is_backgrounded: false,
    } as unknown as SDKMessage)
    expect(work.backgroundStartedAt).toBeUndefined()
    expect(wallNow).not.toHaveBeenCalled()

    // First non-ambient background task records ISO wall clock (not monotonic performance.now).
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-ci-1',
    } as unknown as SDKMessage)
    expect(work.backgroundStartedAt).toBe('2026-12-22T10:00:00.000Z')
    expect(wallNow).toHaveBeenCalledTimes(1)

    // Duplicate task_started, second task, level snapshot, and partial completion preserve the batch start.
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-ci-1',
    } as unknown as SDKMessage)
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-ci-2',
    } as unknown as SDKMessage)
    work.observe({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'bg-ci-1' }, { task_id: 'bg-ci-2' }],
    } as unknown as SDKMessage)
    work.observe({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-ci-1',
      status: 'completed',
    } as unknown as SDKMessage)
    expect(work.backgroundStartedAt).toBe('2026-12-22T10:00:00.000Z')

    // Handoff preserves original batch start even when successor has a later wall clock.
    const exported = work.exportHandoffState()
    expect(exported.backgroundStartedAt).toBe('2026-12-22T10:00:00.000Z')
    const successor = new ClaudeNativeWork(() => (monoMs += 500), wallNow)
    successor.importHandoffState(exported)
    expect(successor.backgroundStartedAt).toBe('2026-12-22T10:00:00.000Z')

    // Finishing the last task while awaiting wake preserves the batch start until true idle reset.
    successor.observe({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [],
    } as unknown as SDKMessage)
    successor.armWakeLease()
    expect(successor.backgroundStartedAt).toBe('2026-12-22T10:00:00.000Z')

    // True idle clears the start; a new batch gets a fresh timestamp.
    successor.resetForNextTurn()
    expect(successor.backgroundStartedAt).toBeUndefined()
    successor.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-batch-2',
    } as unknown as SDKMessage)
    expect(successor.backgroundStartedAt).toBe('2026-12-22T10:15:00.000Z')

    // Finding 1: ambient reclassification via task_updated clears stale start when not stopping,
    // preserves it when stopPending=true, and also clears via background_tasks_changed.
    const amb1 = new ClaudeNativeWork(() => (monoMs += 500), wallNow)
    amb1.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'amb-reclass-1',
    } as unknown as SDKMessage)
    expect(amb1.backgroundStartedAt).toBe('2026-12-22T10:30:00.000Z')
    // stopPending=true keeps start intact while Stop is in flight.
    amb1.observe(
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'amb-reclass-1',
        patch: { status: 'running', skip_transcript: true },
      } as unknown as SDKMessage,
      true,
    )
    expect(amb1.backgroundStartedAt).toBe('2026-12-22T10:30:00.000Z')
    // Re-test with stopPending=false: reclassification clears batchStartedAt so next real task gets fresh T.
    const amb2 = new ClaudeNativeWork(
      () => (monoMs += 500),
      vi
        .fn()
        .mockReturnValueOnce('2026-12-22T11:00:00.000Z')
        .mockReturnValueOnce('2026-12-22T11:05:00.000Z'),
    )
    amb2.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'amb-reclass-2',
    } as unknown as SDKMessage)
    expect(amb2.backgroundStartedAt).toBe('2026-12-22T11:00:00.000Z')
    amb2.observe({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'amb-reclass-2',
      patch: { status: 'running', skip_transcript: true },
    } as unknown as SDKMessage)
    expect(amb2.backgroundStartedAt).toBeUndefined()
    amb2.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'real-after-amb',
    } as unknown as SDKMessage)
    expect(amb2.backgroundStartedAt).toBe('2026-12-22T11:05:00.000Z')

    // Ambient reclassification via background_tasks_changed moving all tasks into ambient clears start.
    const amb3 = new ClaudeNativeWork(
      () => (monoMs += 500),
      vi
        .fn()
        .mockReturnValueOnce('2026-12-22T12:00:00.000Z')
        .mockReturnValueOnce('2026-12-22T12:05:00.000Z'),
    )
    amb3.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'amb-level-1',
    } as unknown as SDKMessage)
    expect(amb3.backgroundStartedAt).toBe('2026-12-22T12:00:00.000Z')
    amb3.observe({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'amb-level-1', skip_transcript: true }],
    } as unknown as SDKMessage)
    expect(amb3.backgroundStartedAt).toBeUndefined()
    amb3.observe({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'real-level-2' }],
    } as unknown as SDKMessage)
    expect(amb3.backgroundStartedAt).toBe('2026-12-22T12:05:00.000Z')

    // Finding 4(1): armWakeLease latches wallNow when hasWakeCandidate is true and batchStartedAt is unset,
    // and leaves batchStartedAt undefined when hasWakeCandidate is false.
    const wakeOnlyWall = vi.fn(() => '2026-12-22T13:00:00.000Z')
    const wakeOnly = new ClaudeNativeWork(() => (monoMs += 500), wakeOnlyWall)
    wakeOnly.armWakeLease()
    expect(wakeOnly.backgroundStartedAt).toBeUndefined()
    expect(wakeOnlyWall).not.toHaveBeenCalled()
    wakeOnly.observe({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'unobserved-start-task',
      status: 'completed',
    } as unknown as SDKMessage)
    expect(wakeOnly.backgroundStartedAt).toBeUndefined()
    wakeOnly.armWakeLease()
    expect(wakeOnly.backgroundStartedAt).toBe('2026-12-22T13:00:00.000Z')
    expect(wakeOnlyWall).toHaveBeenCalledTimes(1)
  })

  it('M2 (R58-R59, R61, R64): preserves continuous backgroundStartedAt across live handoff and all 4 projection states while enforcing runId/executorId identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-m2-bg-timer-'))
    const realDir = realpathSync(dir)
    const migrationsFolder = resolvePath(
      import.meta.dirname,
      '../../../../../../packages/persistence/drizzle',
    )
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            executablePath: '/fake/claude',
            state: 'ready',
            checkedAt: new Date().toISOString(),
          },
        ],
      },
    })
    const harness = createControlledLiveHarness()
    const createdAdapters: ClaudeAgentAdapter[] = []
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const baseTime = '2026-12-21T11:30:00.000Z'
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Timer Repo',
      directoryPath: realDir,
      kind: 'directory',
      createdAt: baseTime,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'M2 Continuous Timer Session', createdAt: baseTime },
      {
        lead: { agentId: 'claude', model: 'claude-sonnet-5-5', effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const coreObj: ConversationRuntimeCore = Reflect.get(flow, 'core')
    vi.spyOn(coreObj, 'adapterFor').mockImplementation(
      async (sid, aid, exe, _sig, cwd, onAcquired, slotSuffix, reservation) => {
        const key = slotSuffix ? `${sid}:${aid}:${slotSuffix}` : `${sid}:${aid}`
        const existing = coreObj.adapters.get(key)
        const adapter =
          existing?.adapter instanceof ClaudeAgentAdapter
            ? existing.adapter
            : (() => {
                const next = new ClaudeAgentAdapter('/fake/claude', {
                  query: harness.query,
                  spawn: harness.spawn as never,
                  getSessionInfo: vi.fn() as never,
                })
                createdAdapters.push(next)
                return next
              })()
        coreObj.adapters.set(key, {
          sessionId: sid,
          agentId: aid,
          executablePath: exe ?? '/fake/claude',
          cwd: cwd ?? realDir,
          adapter,
        })
        onAcquired?.(adapter)
        reservation?.release()
        return adapter
      },
    )

    const patches: Parameters<Parameters<Conversation['subscribe']>[0]>[0][] = []
    const unsubscribe = flow.subscribe((patch) => {
      patches.push(patch)
    })

    try {
      // Turn 1: intra-turn foreground batch drain + reset (Finding 2) AND real flow.subscribe Path 4 refresh (Finding 3).
      const drafts1 = db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId,
      })
      if (drafts1.scope !== 'drafts') throw new Error('Expected drafts page')
      expect(
        (
          await flow.send({
            sessionId,
            clientMessageId: randomUUID(),
            content: 'Start intra-turn batch then long CI monitor',
            expectedCommentsRevision: drafts1.commentsRevision,
            commentIds: [],
            freezeDrafts: false,
          })
        ).ok,
      ).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      const nativeSessionId = harness.receivedPrompts[0]!.session_id
      const run1 = db.conversationRepository.read(sessionId).runs[0]!
      const run1ExecutorId = run1.executorId!
      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: nativeSessionId,
      } as unknown as SDKMessage)
      await new Promise((resolve) => setTimeout(resolve, 20))
      patches.length = 0
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-intra-1',
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
      } as unknown as SDKMessage)

      // Path 4 (L566) must arrive via published ConversationPatch without manually querying liveProjection.
      let intra1StartedAt: string | undefined
      await vi.waitFor(() => {
        const published = patches
          .flatMap((p) => p.sessionIssues?.agents ?? [])
          .find((a) => a.runId === run1.id && a.phase === 'background_working')
        expect(published?.backgroundStartedAt).toBeTruthy()
        expect(published?.backgroundStartedAt).not.toBe(run1.createdAt)
        intra1StartedAt = published?.backgroundStartedAt
      })
      const adapter = createdAdapters[0]!
      expect(adapter.backgroundWorkStartedAt(run1.id, run1ExecutorId)).toBe(intra1StartedAt)
      expect(adapter.backgroundWorkStartedAt(run1.id, 'wrong-executor')).toBeUndefined()

      // Complete bg-intra-1 inside the SAME foreground turn + consume wake candidate via root assistant message -> clears batch start!
      patches.length = 0
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-intra-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-intra-1-consumed',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'First intra-turn background batch finished.' }],
        },
      } as unknown as SDKMessage)
      await vi.waitFor(() => {
        expect(adapter.backgroundWorkStartedAt(run1.id, run1ExecutorId)).toBeUndefined()
        expect(
          patches.some(
            (p) =>
              p.sessionIssues &&
              !p.sessionIssues.agents.some(
                (a) => a.runId === run1.id && a.phase === 'background_working',
              ),
          ),
        ).toBe(true)
      })

      // Start a second independent background batch within the SAME foreground turn -> must latch a strictly newer timestamp!
      await new Promise((resolve) => setTimeout(resolve, 25))
      patches.length = 0
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-ci-watch',
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
      } as unknown as SDKMessage)

      let batchStartedAt: string | undefined
      await vi.waitFor(() => {
        const published = patches
          .flatMap((p) => p.sessionIssues?.agents ?? [])
          .find((a) => a.runId === run1.id && a.phase === 'background_working')
        expect(published?.backgroundStartedAt).toBeTruthy()
        expect(published!.backgroundStartedAt! > intra1StartedAt!).toBe(true)
        batchStartedAt = published?.backgroundStartedAt
      })

      // End Turn 1 foreground while bg-ci-watch stays live -> Path 3 (L463).
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
        result: 'Started CI watch.',
      } as SDKMessage)
      await vi.waitFor(() => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.findRun(run1.id)?.nativeEffectsState).toBe('pending')
      })
      const afterR1Issues = coreObj.liveProjection.sessionIssues(
        sessionId,
        db.conversationRepository.nativeContexts(sessionId),
      )
      expect(
        afterR1Issues.agents.find((a) => a.runId === run1.id && a.phase === 'background_working')
          ?.backgroundStartedAt,
      ).toBe(batchStartedAt)

      // Delay before Turn 2 so run2.createdAt is strictly later than batchStartedAt.
      await new Promise((resolve) => setTimeout(resolve, 25))
      patches.length = 0
      const drafts2 = db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId,
      })
      if (drafts2.scope !== 'drafts') throw new Error('Expected drafts page')
      expect(
        (
          await flow.send({
            sessionId,
            clientMessageId: randomUUID(),
            content: 'Follow-up while CI watch runs',
            expectedCommentsRevision: drafts2.commentsRevision,
            commentIds: [],
            freezeDrafts: false,
          })
        ).ok,
      ).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      const run2 = db.conversationRepository.read(sessionId).runs.find((r) => r.id !== run1.id)!
      const run2ExecutorId = run2.executorId!
      expect(run2.createdAt).not.toBe(batchStartedAt)

      // Old run1 identity is rejected; new run2 publishes Path 4 with inherited batchStartedAt via runReusedLiveSession.
      expect(adapter.backgroundWorkStartedAt(run1.id, run1ExecutorId)).toBeUndefined()
      expect(adapter.backgroundWorkStartedAt(run2.id, run2ExecutorId)).toBe(batchStartedAt)
      let fgStopTarget: NonNullable<
        ReturnType<typeof coreObj.liveProjection.sessionIssues>['agents'][number]['backgroundStop']
      >
      await vi.waitFor(() => {
        const publishedR2 = patches
          .flatMap((p) => p.sessionIssues?.agents ?? [])
          .find((a) => a.runId === run2.id && a.phase === 'background_working')
        expect(publishedR2?.backgroundStartedAt).toBe(batchStartedAt)
        expect(publishedR2?.backgroundStop).toBeDefined()
        fgStopTarget = publishedR2!.backgroundStop!
      })

      // Path 2 (L451 background_stop_unconfirmed) driven through REAL flow.stop() with rejected foreground stopTask!
      harness.stopTask.mockRejectedValueOnce(new Error('foreground stop control ACK failed'))
      expect(flow.stop({ sessionId, background: fgStopTarget! }).ok).toBe(true)
      await vi.waitFor(() => expect(harness.stopTask).toHaveBeenCalledWith('bg-ci-watch'))
      // End Turn 2 foreground while bg-ci-watch stays live -> Path 2 preserves batchStartedAt!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
        result: 'Handled follow-up.',
      } as SDKMessage)
      await vi.waitFor(() => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.findRun(run2.id)?.nativeEffectsState).toBe('pending')
        const issues = coreObj.liveProjection.sessionIssues(
          sessionId,
          db.conversationRepository.nativeContexts(sessionId),
        )
        const unconfirmed = issues.agents.find(
          (a) =>
            a.runId === run2.id &&
            a.titleKey === 'conversation.issue.background_stop_unconfirmed.title',
        )
        expect(unconfirmed?.backgroundStartedAt).toBe(batchStartedAt)
      })

      // Complete bg-ci-watch -> settles cleanly.
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-ci-watch',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'msg-bg-ci-done',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'CI watch finished.' }],
        },
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        result: 'CI watch finished.',
      } as SDKMessage)
      await vi.waitFor(() => {
        expect(db.conversationRepository.findRun(run2.id)?.nativeEffectsState).toBe('settled')
      })

      // Turn 3: post-terminal hook-only -> task_started key transition (turn-session.ts:514)
      // AND Path 1 (L444 background_stopping) via REAL flow.stop() with pending stopTask ACK!
      await new Promise((resolve) => setTimeout(resolve, 25))
      const drafts3 = db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId,
      })
      if (drafts3.scope !== 'drafts') throw new Error('Expected drafts page')
      expect(
        (
          await flow.send({
            sessionId,
            clientMessageId: randomUUID(),
            content: 'Start hook then post-terminal batch',
            expectedCommentsRevision: drafts3.commentsRevision,
            commentIds: [],
            freezeDrafts: false,
          })
        ).ok,
      ).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      const run3 = db.conversationRepository
        .read(sessionId)
        .runs.find((r) => r.id !== run1.id && r.id !== run2.id)!
      const run3ExecutorId = run3.executorId!
      harness.push({
        type: 'system',
        subtype: 'hook_started',
        hook_id: 'post-hook-1',
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'Turn 3 foreground done while hook active.',
      } as SDKMessage)
      await vi.waitFor(() => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.findRun(run3.id)?.nativeEffectsState).toBe('pending')
      })
      expect(adapter.backgroundWorkStartedAt(run3.id, run3ExecutorId)).toBeUndefined()

      await new Promise((resolve) => setTimeout(resolve, 20))
      patches.length = 0
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-second-batch',
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
      } as unknown as SDKMessage)
      let batch3StartedAt: string | undefined
      let postStopTarget: NonNullable<
        ReturnType<typeof coreObj.liveProjection.sessionIssues>['agents'][number]['backgroundStop']
      >
      await vi.waitFor(() => {
        const published = patches
          .flatMap((p) => p.sessionIssues?.agents ?? [])
          .find(
            (a) =>
              a.runId === run3.id &&
              a.phase === 'background_working' &&
              a.backgroundStartedAt !== run3.createdAt,
          )
        expect(published?.backgroundStartedAt).toBeTruthy()
        expect(published!.backgroundStartedAt! > batchStartedAt!).toBe(true)
        expect(published?.backgroundStop).toBeDefined()
        batch3StartedAt = published?.backgroundStartedAt
        postStopTarget = published!.backgroundStop!
      })
      harness.push({
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'post-hook-1',
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
      } as unknown as SDKMessage)

      // Path 1 (L444 background_stopping) driven through REAL flow.stop() with pending stopTask ACK!
      const pendingStopAck = Promise.withResolvers<void>()
      harness.stopTask.mockImplementationOnce(() => pendingStopAck.promise)
      patches.length = 0
      expect(flow.stop({ sessionId, background: postStopTarget! }).ok).toBe(true)
      await vi.waitFor(() => {
        const stopping = patches
          .flatMap((p) => p.sessionIssues?.agents ?? [])
          .find((a) => a.runId === run3.id && a.phase === 'background_stopping')
        expect(stopping?.backgroundStartedAt).toBe(batch3StartedAt)
      })
      pendingStopAck.resolve()
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-second-batch',
        status: 'stopped',
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
      } as unknown as SDKMessage)
      await vi.waitFor(() => expect(harness.isPromptClosed()).toBe(true))
      harness.closeStream()
      harness.child.exitCode = 0
      harness.child.emit('close', 0, null)
      await vi.waitFor(() => {
        expect(db.conversationRepository.findRun(run3.id)?.nativeEffectsState).toBe('settled')
      })

      // Non-Claude fallback check (resolveBackgroundStartedAt uses run.createdAt when agentId !== 'claude')
      // and post-dispose check (adapter.backgroundWorkStartedAt returns undefined after dispose).
      const codexSessionId = randomUUID()
      db.sessionRepository.create(
        { id: codexSessionId, projectId, title: 'M2 Codex Fallback Session', createdAt: baseTime },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      const fakeCodexRun = db.conversationRepository.beginRun({
        sessionId: codexSessionId,
        clientMessageId: randomUUID(),
        content: 'Codex fallback check',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: db.sessionRepository.find(codexSessionId)!.settingsRevision,
        model: null,
        effort: null,
        route: { type: 'primary', agentId: 'codex' },
      })
      const codexTurnId = `turn-${fakeCodexRun.run.id.slice(0, 8)}`
      const codexExecId = randomUUID()
      const codexNativeId = `codex-native-${fakeCodexRun.run.id.slice(0, 8)}`
      db.conversationRepository.recordExecutor(fakeCodexRun.run.id, codexExecId)
      db.conversationRepository.recordDispatch(
        fakeCodexRun.run.id,
        'accepted',
        codexNativeId,
        codexExecId,
      )
      db.conversationRepository.applyEvent(codexSessionId, fakeCodexRun.run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: codexNativeId,
      })
      db.conversationRepository.applyEvent(codexSessionId, fakeCodexRun.run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: codexTurnId,
      })
      db.conversationRepository.applyEvent(codexSessionId, fakeCodexRun.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: codexTurnId,
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(fakeCodexRun.run.id, 'pending')
      const codexBgStartedAt = vi.fn(() => '2099-01-01T00:00:00.000Z')
      const codexAdapter = {
        hasActiveBackgroundWork: () => true,
        backgroundWork: () => 'stoppable' as const,
        projectedBackgroundWork: () => 'stoppable' as const,
        backgroundWorkStartedAt: codexBgStartedAt,
      } as unknown as ClaudeAgentAdapter
      coreObj.nativeObservations.set(fakeCodexRun.run.id, {
        generation: randomUUID(),
        sessionId: codexSessionId,
        adapter: codexAdapter,
        observationController: new AbortController(),
        foregroundExited: true,
        archiver: { flush: () => undefined } as never,
        released: Promise.resolve(),
        markReleased: () => undefined,
      })
      try {
        const codexIssues = coreObj.liveProjection.sessionIssues(
          codexSessionId,
          db.conversationRepository.nativeContexts(codexSessionId),
        )
        const codexBg = codexIssues.agents.find((a) => a.runId === fakeCodexRun.run.id)
        expect(codexBg?.backgroundStartedAt).toBe(fakeCodexRun.run.createdAt)
        expect(codexBgStartedAt).not.toHaveBeenCalled()
      } finally {
        coreObj.nativeObservations.delete(fakeCodexRun.run.id)
      }

      await adapter.dispose()
      expect(adapter.backgroundWorkStartedAt(run3.id, run3ExecutorId)).toBeUndefined()
    } finally {
      unsubscribe()
      harness.closeStream()
      harness.child.exitCode = 0
      harness.child.emit('close', 0, null)
      await flow.dispose()
      await Promise.all(createdAdapters.map((adapter) => adapter.dispose()))
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('M3 R01-R12 R25-R38 R98 R130: continuous same-binding writable Claude handoff R1->R2->R3->R4 shares one Git snapshot boundary, blocks Undo while live, and keeps zero approval calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-m3-git-handoff-'))
    const repoDir = join(dir, 'repo')
    const storageDir = join(dir, 'storage')
    await mkdir(repoDir, { recursive: true })
    await mkdir(storageDir, { recursive: true })
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'gc.autoDetach=false', ...args], {
        cwd: repoDir,
        env: gitEnv,
        encoding: 'utf8',
      })
    git(['init', '--quiet'])
    await writeFile(join(repoDir, 'base.txt'), 'initial\n')
    git(['add', '-A'])
    git(['commit', '-m', 'init', '--quiet'])
    const realRepoDir = realpathSync(repoDir)

    const dbPath = join(dir, 'pact.sqlite')
    const db = await PactDatabase.open({
      filePath: dbPath,
      migrationsFolder: resolvePath(
        import.meta.dirname,
        '../../../../../../packages/persistence/drizzle',
      ),
    })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'M3 Git Handoff Repo',
      directoryPath: realRepoDir,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'M3 Full Access Handoff', createdAt: now },
      {
        permissionMode: 'full',
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      null,
      undefined,
      undefined,
      { confirmedFullAccess: true },
    )
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    if (process.env['CLAUDE_CODE_ENABLE_CFC'] === undefined) {
      vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    }
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'claude', state: 'ready', executablePath: '/fake/claude', checkedAt: now },
          { agentId: 'codex', state: 'ready', executablePath: '/fake/codex', checkedAt: now },
          { agentId: 'agy', state: 'ready', executablePath: '/fake/agy', checkedAt: now },
        ],
      },
    })
    const workspaceChanges = new WorkspaceChanges(
      db.workspaceChangesRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      storageDir,
      dbPath,
    )
    await workspaceChanges.initialize()

    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
      workspaceChanges,
    )
    const coreObj = Reflect.get(flow, 'core') as ConversationRuntimeCore
    coreObj.adapters.set(`${sessionId}:claude`, {
      sessionId,
      agentId: 'claude',
      executablePath: '/fake/claude',
      cwd: realRepoDir,
      adapter,
    })
    const permissionSpy = vi.spyOn(coreObj.interactions, 'requestNativePermission')
    const captureSpy = vi.spyOn(
      workspaceChanges as unknown as { captureCheckpointTree: (...args: unknown[]) => unknown },
      'captureCheckpointTree',
    )

    const sendMsg = async (content: string) => {
      const rev = db.conversationRepository.read(sessionId).commentsRevision
      return flow.send({
        sessionId,
        clientMessageId: randomUUID(),
        content,
        expectedCommentsRevision: rev,
        commentIds: [],
      })
    }

    try {
      // R1: starts live background watcher + edits a.txt
      const send1 = await sendMsg('Turn 1 start CI watch and edit a.txt')
      if (!send1.ok) throw new Error(JSON.stringify(send1.error))
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
      const nativeSessionId = harness.receivedPrompts[0]!.session_id
      const run1 = db.conversationRepository.latestAgentRun(
        sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      const lease1 = db.conversationRepository.writes.owner(run1.id)!
      expect(lease1).toBeDefined()
      expect(lease1.recording).toBe(true)
      await writeFile(join(realRepoDir, 'a.txt'), 'from-run-1\n')
      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: nativeSessionId,
        model: 'claude-sonnet-5-5',
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-ci-watch',
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run1.id,
        result: 'R1 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(coreObj.activeExecutions.getByRunId(run1.id)).toBeUndefined())

      // R2: immediate writable handoff while bg-ci-watch is live -> R98 single captureCheckpointTree call!
      captureSpy.mockClear()
      const handoffStartMs = Date.now()
      expect((await sendMsg('Turn 2 edit b.txt while CI runs')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      const handoffElapsedMs = Date.now() - handoffStartMs
      expect(handoffElapsedMs).toBeLessThan(15_000)
      expect(captureSpy).toHaveBeenCalledTimes(1)
      expect(harness.spawnCount()).toBe(1)

      const run2 = db.conversationRepository.latestAgentRun(
        sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect(run2.id).not.toBe(run1.id)
      expect(run2.executorId).toBe(run1.executorId)
      expect(run2.turnWriteAccess).toBe('write')
      expect(run2.permissionMode).toBe('full')
      // Single physical lease row transferred in-place (same token, effectRunId cleared)
      const lease2 = db.conversationRepository.writes.owner(run2.id)!
      expect(lease2.token).toBe(lease1.token)
      expect(lease2.effectRunId).toBeNull()
      expect(db.conversationRepository.writes.owner(run1.id)).toBeUndefined()
      // Shared Git boundary: R1.postTreeOid === R2.preTreeOid
      const r1Change = db.workspaceChangesRepository.find(run1.id)!
      const r2Change = db.workspaceChangesRepository.find(run2.id)!
      expect(r1Change.postTreeOid).toBeTruthy()
      expect(r1Change.postTreeOid).toBe(r2Change.preTreeOid)
      // Zero read-only notice injected on writable handoff, and Bash/Skill/Write/Edit allowed
      expect(JSON.stringify(harness.receivedPrompts[1]!.message.content)).not.toContain(
        CLAUDE_LIVE_HANDOFF_READ_ONLY_TURN_NOTICE,
      )
      const decisions = await Promise.all(
        ['Bash', 'Skill', 'Write', 'Edit'].map((toolName) =>
          harness.getPreToolUseHook()!(
            {
              hook_event_name: 'PreToolUse',
              session_id: nativeSessionId,
              tool_name: toolName,
              tool_use_id: `allow-${toolName}`,
              tool_input: {},
            },
            `allow-${toolName}`,
            { signal: new AbortController().signal },
          ),
        ),
      )
      for (const decision of decisions) {
        expect(decision).not.toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      }

      await writeFile(join(realRepoDir, 'b.txt'), 'from-run-2\n')
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
        result: 'R2 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(coreObj.activeExecutions.getByRunId(run2.id)).toBeUndefined())

      // R3: third consecutive writable handoff (edits c.txt)
      captureSpy.mockClear()
      expect((await sendMsg('Turn 3 edit c.txt while CI runs')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      expect(captureSpy).toHaveBeenCalledTimes(1)
      const run3 = db.conversationRepository.latestAgentRun(
        sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect(run3.turnWriteAccess).toBe('write')
      expect(db.conversationRepository.writes.owner(run3.id)?.token).toBe(lease1.token)
      expect(db.workspaceChangesRepository.find(run2.id)?.postTreeOid).toBe(
        db.workspaceChangesRepository.find(run3.id)?.preTreeOid,
      )
      await writeFile(join(realRepoDir, 'c.txt'), 'from-run-3\n')
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(coreObj.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      // R4: fourth consecutive writable handoff with NO file edits (pure CI status check)
      expect((await sendMsg('Turn 4 check status with no edits')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4))
      expect(harness.spawnCount()).toBe(1)
      const run4 = db.conversationRepository.latestAgentRun(
        sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect(run4.turnWriteAccess).toBe('write')
      expect(db.conversationRepository.writes.owner(run4.id)?.token).toBe(lease1.token)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run4.id,
        result: 'R4 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(coreObj.activeExecutions.getByRunId(run4.id)).toBeUndefined())

      // Verify per-turn file isolation across R1, R2, R3
      const filesFor = (runId: string) =>
        db.workspaceChangesRepository.files(runId).map((f) => f.path)
      expect(filesFor(run1.id)).toEqual(['a.txt'])
      expect(filesFor(run2.id)).toEqual(['b.txt'])
      expect(filesFor(run3.id)).toEqual(['c.txt'])

      // R35: Undo MUST fail with WORKSPACE_BUSY while bg-ci-watch is still active
      await expect(workspaceChanges.undo(run3.id)).rejects.toMatchObject({
        code: 'WORKSPACE_BUSY',
      })

      // Background completes on R4 and delivers its final wake summary -> zero empty Changes card for R4, lease retired, Undo now works (R32, R36)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-ci-watch',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run4.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'wake-msg-ci',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'CI workflow passed.' }],
        },
      } as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        result: 'CI workflow passed.',
      } as SDKMessage)
      await vi.waitFor(() => {
        expect(db.conversationRepository.findRun(run4.id)?.nativeEffectsState).toBe('settled')
        expect(db.conversationRepository.writes.owner(run4.id)).toBeUndefined()
      })
      expect(workspaceChanges.summary(run4.id)?.fileCount ?? 0).toBe(0)

      const undoResult = await workspaceChanges.undo(run3.id)
      expect(undoResult.state).toBe('undone')
      await expect(readFile(join(realRepoDir, 'c.txt'), 'utf8')).rejects.toThrow(/ENOENT/u)
      expect(await readFile(join(realRepoDir, 'b.txt'), 'utf8')).toBe('from-run-2\n')
      expect(permissionSpy).not.toHaveBeenCalled()
    } finally {
      harness.closeStream()
      harness.child.exitCode = 0
      harness.child.emit('close', 0, null)
      await flow.dispose()
      await workspaceChanges.dispose()
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('M3 R13-R24 R113-R118 R129-R130: external checkout conflict narrows to read-only 9-tool ceiling + dynamic notice, queues if hookOnFailure unsupported, and restores write after read-only handoff on writable Query', async () => {
    // Part A: external checkout writer forces read-only background -> R13-R24 9-tool ceiling, dynamic notice, hookOnFailureSupported=false queue
    const ext = await startParkedSession(0, true)
    const runtimeObj = Reflect.get(ext.adapter, 'runtime') as {
      hookOnFailureSupported?: boolean
      liveSessions: Map<string, ClaudeLiveSession>
    }
    const liveSession = [...runtimeObj.liveSessions.values()][0]!
    // R24: when hookOnFailureSupported/blockingHooks is false, read-only handoff is unavailable -> queued instead of unguarded send
    runtimeObj.hookOnFailureSupported = false
    liveSession.blockingHooks = false
    expect(ext.coreObj.gate.canProjectImmediateSendWithLiveBackground(ext.sessionId)).toBe(false)
    const queuedSend = await ext.sendMsg('Should queue when hookOnFailure unsupported')
    expect(queuedSend.ok).toBe(true)
    const queued = ext.db.conversationRepository.queueState(ext.sessionId)
    expect(ext.db.conversationRepository.readReceivedInput(ext.sessionId)?.content).toBe(
      'Should queue when hookOnFailure unsupported',
    )
    expect(queued.input?.id).toBeTruthy()
    expect(ext.harness.receivedPrompts).toHaveLength(1)
    expect(
      ext.flow.removeQueuedConversationMessage({
        sessionId: ext.sessionId,
        operationId: randomUUID(),
        expectedRevision: queued.revision,
        inputId: queued.input!.id,
      }).ok,
    ).toBe(true)
    runtimeObj.hookOnFailureSupported = true
    liveSession.blockingHooks = true
    expect(ext.coreObj.gate.canProjectImmediateSendWithLiveBackground(ext.sessionId)).toBe(true)

    // With blocking hooks supported, Turn 2 runs as coordinate_read_only + 9-tool ceiling + dynamic notice
    const send2 = await ext.sendMsg('Inspect while external session writes')
    expect(send2.ok).toBe(true)
    await vi.waitFor(() => expect(ext.harness.receivedPrompts).toHaveLength(2))
    expect(ext.harness.spawnCount()).toBe(1)
    const run2 = ext.db.conversationRepository.latestAgentRun(
      ext.sessionId,
      'claude',
      undefined,
      LEAD_ROLE_ID,
    )!
    expect(run2.turnWriteAccess).toBe('read_only')
    // Dynamic read-only notice injected in SDK message ONLY (NOT persisted in SQLite conversation_messages)
    expect(JSON.stringify(ext.harness.receivedPrompts[1]!.message.content)).toContain(
      CLAUDE_LIVE_HANDOFF_READ_ONLY_TURN_NOTICE,
    )
    const persistedUserMsg = ext.db.conversationRepository
      .read(ext.sessionId)
      .messages.find((m) => m.id === run2.userMessageId)
    expect(persistedUserMsg?.content).toBe('Inspect while external session writes')

    // 9-tool ceiling: Read/Grep/Glob/mcp__pact_lead__delegate_role allowed; Write/Bash/Skill & agent_id denied
    const hook = ext.harness.getPreToolUseHook()!
    const allowedResults = await Promise.all(
      ['Read', 'Grep', 'Glob', 'mcp__pact_lead__delegate_role'].map((allowedTool) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            session_id: ext.nativeSessionId,
            tool_name: allowedTool,
            tool_use_id: `ok-${allowedTool}`,
            tool_input: {},
          },
          `ok-${allowedTool}`,
          { signal: new AbortController().signal },
        ),
      ),
    )
    for (const res of allowedResults) {
      expect(res).not.toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    }
    const deniedResults = await Promise.all(
      ['Write', 'Bash', 'Skill', 'Edit'].map((deniedTool) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            session_id: ext.nativeSessionId,
            tool_name: deniedTool,
            tool_use_id: `no-${deniedTool}`,
            tool_input: {},
          },
          `no-${deniedTool}`,
          { signal: new AbortController().signal },
        ),
      ),
    )
    for (const res of deniedResults) {
      expect(res).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    }
    const subagentDenied = await hook(
      {
        hook_event_name: 'PreToolUse',
        session_id: ext.nativeSessionId,
        tool_name: 'Read',
        agent_id: 'subagent-1',
        tool_use_id: 'no-subagent',
        tool_input: {},
      },
      'no-subagent',
      { signal: new AbortController().signal },
    )
    expect(subagentDenied).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    ext.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: ext.nativeSessionId,
      user_message_uuid: run2.id,
      result: 'Turn 2 read-only done',
    } as SDKMessage)
    await vi.waitFor(() => expect(ext.coreObj.activeExecutions.getByRunId(run2.id)).toBeUndefined())

    // Part B (R113): Writable Query (startupWriteCapable=true) -> temporary read-only delegation synthesis -> next user turn restores write!
    const live = await startLiveBackground(1)
    await vi.waitFor(() => expect(live.children.length).toBe(1))
    await finishChild(live.children[0]!, 'Advisor findings.\n<pact_outcome status="done"/>')
    // Turn 3 is read-only delegation synthesis on the SAME writable live Query
    await vi.waitFor(() => expect(live.harness.receivedPrompts).toHaveLength(3))
    expect(live.harness.spawnCount()).toBe(1)
    const synthRun = live.repo.latestAgentRun(live.sessionId, 'claude', undefined, LEAD_ROLE_ID)!
    expect(synthRun.runPurpose).toBe('delegation_synthesis')
    expect(synthRun.turnWriteAccess).toBe('read_only')
    // Lease recorder is still run2, effectRunId points to synthRun
    expect(live.repo.writes.owner(live.run2.id)?.effectRunId).toBe(synthRun.id)
    const synthWriteDenied = await live.harness.getPreToolUseHook()!(
      {
        hook_event_name: 'PreToolUse',
        session_id: live.nativeSessionId,
        tool_name: 'Write',
        tool_use_id: 'synth-no-write',
        tool_input: {},
      },
      'synth-no-write',
      { signal: new AbortController().signal },
    )
    expect(synthWriteDenied).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    live.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: live.nativeSessionId,
      user_message_uuid: synthRun.id,
      result: 'Synthesis done',
    } as SDKMessage)
    await vi.waitFor(() =>
      expect(live.core.activeExecutions.getByRunId(synthRun.id)).toBeUndefined(),
    )

    // Turn 4 (ordinary user turn after temporary read-only synthesis) restores write via effectRunId match!
    expect((await live.sendMsg('Restore writable mode after synthesis')).ok).toBe(true)
    await vi.waitFor(() => expect(live.harness.receivedPrompts).toHaveLength(4))
    expect(live.harness.spawnCount()).toBe(1)
    const run4 = live.repo.latestAgentRun(live.sessionId, 'claude', undefined, LEAD_ROLE_ID)!
    expect(run4.turnWriteAccess).toBe('write')
    expect(live.repo.writes.owner(run4.id)?.runId).toBe(run4.id)
    expect(live.repo.writes.owner(run4.id)?.effectRunId).toBeNull()
    expect(JSON.stringify(live.harness.receivedPrompts[3]!.message.content)).not.toContain(
      CLAUDE_LIVE_HANDOFF_READ_ONLY_TURN_NOTICE,
    )
    const writeAllowedAgain = await live.harness.getPreToolUseHook()!(
      {
        hook_event_name: 'PreToolUse',
        session_id: live.nativeSessionId,
        tool_name: 'Write',
        tool_use_id: 'ok-write-again',
        tool_input: {},
      },
      'ok-write-again',
      { signal: new AbortController().signal },
    )
    expect(writeAllowedAgain).not.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
    live.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: live.nativeSessionId,
      user_message_uuid: run4.id,
      result: 'Turn 4 write done',
    } as SDKMessage)
    await vi.waitFor(() => expect(live.core.activeExecutions.getByRunId(run4.id)).toBeUndefined())
  })

  it('M3 R40-R48 R54: failed handoff commit keeps old lease intact and returns unsent input; non-Git project hands off write->write with recording=false', async () => {
    const {
      db,
      core: coreObj,
      harness,
      sessionId,
      nativeSessionId,
      run2,
      sendMsg,
    } = await startLiveBackground()
    // startLiveBackground uses a non-Git temp dir -> verify R54 lease has recording=false
    const leaseBefore = db.conversationRepository.writes.owner(run2.id)!
    expect(leaseBefore.recording).toBe(false)

    // Inject a CAS/commit failure during prepareHandoff -> R2 retains lease, R3 unsent input is returned (R45/R46)
    const prepareSpy = vi
      .spyOn(coreObj.writes, 'prepareHandoff')
      .mockImplementationOnce(async () => ({
        commit: () => {
          throw new Error('Simulated CAS mismatch')
        },
      }))
    const returnedSpy = vi.spyOn(db.conversationRepository, 'returnUnsentRunInput')
    expect((await sendMsg('Turn 3 with simulated CAS failure')).ok).toBe(true)
    await vi.waitFor(() => expect(returnedSpy).toHaveBeenCalledTimes(1))
    expect(prepareSpy).toHaveBeenCalledTimes(1)
    expect(harness.receivedPrompts).toHaveLength(2)
    expect(db.conversationRepository.writes.owner(run2.id)?.token).toBe(leaseBefore.token)

    // Subsequent Turn 4 succeeds cleanly on the non-Git project with recording=false (R54)
    expect((await sendMsg('Turn 4 non-Git write handoff')).ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
    const run4 = db.conversationRepository.latestAgentRun(
      sessionId,
      'claude',
      undefined,
      LEAD_ROLE_ID,
    )!
    expect(run4.turnWriteAccess).toBe('write')
    const leaseAfter = db.conversationRepository.writes.owner(run4.id)!
    expect(leaseAfter.token).toBe(leaseBefore.token)
    expect(leaseAfter.recording).toBe(false)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run4.id,
      result: 'R4 non-Git done',
    } as SDKMessage)
    await vi.waitFor(() => expect(coreObj.activeExecutions.getByRunId(run4.id)).toBeUndefined())
  })

  it('M3 R111-R112: Full access blocks first SDK prompt until bypassPermissions ACK and rejects without sending when CLI refuses Full access', async () => {
    const initGate = Promise.withResolvers<{ current_permission_mode: string; models: unknown[] }>()
    const setPermGate = Promise.withResolvers<void>()
    const received: SDKUserMessage[] = []
    const baseHarness = createControlledLiveHarness()
    const customQuery: typeof sdkQuery = (params) => {
      const q = baseHarness.query(params)
      q.initializationResult = vi.fn(() => initGate.promise) as never
      q.setPermissionMode = vi.fn(() => setPermGate.promise)
      return q
    }
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: customQuery,
      spawn: baseHarness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const sessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const runId = randomUUID()
    try {
      const runTask = (async () => {
        for await (const ev of adapter.run(
          makeRunInput({ sessionId, nativeSessionId, runId, permissionMode: 'full' }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      // Wait a tick: prompt must NOT be delivered before initializationResult + setPermissionMode resolve (R111)
      await new Promise((r) => setTimeout(r, 40))
      expect(baseHarness.receivedPrompts).toHaveLength(0)

      initGate.resolve({ current_permission_mode: 'default', models: [] })
      await new Promise((r) => setTimeout(r, 40))
      expect(baseHarness.receivedPrompts).toHaveLength(0)

      // Reject setPermissionMode -> must throw PermissionModeRejectedError with 0 sent prompts (R112)
      setPermGate.reject(new Error('Managed policy forbids bypassPermissions'))
      await expect(runTask).rejects.toBeInstanceOf(PermissionModeRejectedError)
      expect(baseHarness.receivedPrompts).toHaveLength(0)
      expect(received).toHaveLength(0)
    } finally {
      baseHarness.closeStream()
      baseHarness.child.exitCode = 0
      baseHarness.child.emit('close', 0, null)
      await adapter.dispose()
    }
  })

  it('M3 Review Blocker 1-3 guards: async OS exit on Full rejection never latches unknown; post-commit unsent R2 remains stoppable; read-only handoff validates skills pre-commit', async () => {
    // --- Guard 1: Blocker 1 (async OS child exit on Full-access PermissionModeRejectedError) ---
    const dir = await mkdtemp(join(tmpdir(), 'pact-m3-b1-'))
    const repoDir = join(dir, 'repo')
    const storageDir = join(dir, 'storage')
    await mkdir(repoDir, { recursive: true })
    await mkdir(storageDir, { recursive: true })
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'gc.autoDetach=false', ...args], {
        cwd: repoDir,
        env: gitEnv,
        encoding: 'utf8',
      })
    git(['init', '--quiet'])
    await writeFile(join(repoDir, 'base.txt'), 'init\n')
    git(['add', '-A'])
    git(['commit', '-m', 'init', '--quiet'])
    const realRepoDir = realpathSync(repoDir)
    const dbPath = join(dir, 'pact.sqlite')
    const db = await PactDatabase.open({
      filePath: dbPath,
      migrationsFolder: resolvePath(
        import.meta.dirname,
        '../../../../../../packages/persistence/drizzle',
      ),
    })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'M3 B1 Repo',
      directoryPath: realRepoDir,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'M3 B1 Full Reject', createdAt: now },
      {
        permissionMode: 'full',
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      null,
      undefined,
      undefined,
      { confirmedFullAccess: true },
    )
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    if (process.env['CLAUDE_CODE_ENABLE_CFC'] === undefined) {
      vi.stubEnv('CLAUDE_CODE_ENABLE_CFC', '0')
    }
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'claude', state: 'ready', executablePath: '/fake/claude', checkedAt: now },
        ],
      },
    })
    const workspaceChanges = new WorkspaceChanges(
      db.workspaceChangesRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      storageDir,
      dbPath,
    )
    await workspaceChanges.initialize()
    const b1Harness = createControlledLiveHarness()
    const b1Query: typeof sdkQuery = (params) => {
      const q = b1Harness.query(params)
      q.initializationResult = vi.fn(async () => ({
        current_permission_mode: 'default',
        models: [],
      })) as never
      q.setPermissionMode = vi.fn(async () => {
        throw new Error('Policy denied bypassPermissions')
      })
      q.close = vi.fn(() => {
        b1Harness.closeStream()
        const closingChild = b1Harness.child
        setTimeout(() => {
          if (closingChild.exitCode === null) {
            closingChild.exitCode = 0
            closingChild.emit('close', 0, null)
          }
        }, 25)
      })
      return q
    }
    const b1Adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: b1Query,
      spawn: b1Harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const b1Flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
      workspaceChanges,
    )
    const b1Core = Reflect.get(b1Flow, 'core') as ConversationRuntimeCore
    b1Core.adapters.set(`${sessionId}:claude`, {
      sessionId,
      agentId: 'claude',
      executablePath: '/fake/claude',
      cwd: realRepoDir,
      adapter: b1Adapter,
    })
    const b1ReturnSpy = vi.spyOn(db.conversationRepository, 'returnUnsentRunInput')
    try {
      const sent = await b1Flow.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Should not latch unknown when Full is refused',
        expectedCommentsRevision: 0,
        commentIds: [],
      })
      expect(sent.ok).toBe(true)
      await vi.waitFor(() => expect(b1ReturnSpy).toHaveBeenCalled())
      await vi.waitFor(() => {
        const latest = db.conversationRepository.latestAgentRun(
          sessionId,
          'claude',
          undefined,
          LEAD_ROLE_ID,
        )!
        expect(['settled', 'not_dispatched']).toContain(latest.nativeEffectsState)
      })
      const latest = db.conversationRepository.latestAgentRun(
        sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect(latest.nativeEffectsState).not.toBe('unknown')
      expect(b1Harness.receivedPrompts).toHaveLength(0)
      await vi.waitFor(() => {
        expect(db.workspaceChangesRepository.find(latest.id)).toBeUndefined()
        expect(db.conversationRepository.writes.owner(latest.id)).toBeUndefined()
      })
      expect(db.conversationRepository.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(false)
    } finally {
      await b1Flow.dispose()
      await workspaceChanges.dispose()
      db.close()
      await rm(dir, { recursive: true, force: true })
    }

    // --- Guard 2: Blocker 2 (post-commit pre-dispatch failure on inheritedWrite keeps R2 stoppable) ---
    const b2 = await startLiveBackground()
    const leaseBefore = b2.repo.writes.owner(b2.run2.id)!
    // Fail right after inheritClaudeWrite commits and live.attachOwner attaches, BEFORE prompt delivery
    const b2Runtime = Reflect.get(b2.adapter, 'runtime') as {
      liveSessions: Map<string, ClaudeLiveSession>
    }
    const b2Live = [...b2Runtime.liveSessions.values()][0]!
    vi.spyOn(b2Live.inbox, 'attachTurn').mockImplementationOnce(() => {
      throw new Error('Simulated post-commit pre-delivery failure')
    })
    const b2ReturnSpy = vi.spyOn(b2.repo, 'returnUnsentRunInput')
    expect((await b2.sendMsg('Turn 3 fails post-commit before SDK delivery')).ok).toBe(true)
    await vi.waitFor(() => expect(b2ReturnSpy).toHaveBeenCalledTimes(1))
    const b2Run3 = b2.repo.latestAgentRun(b2.sessionId, 'claude', undefined, LEAD_ROLE_ID)!
    expect(b2Run3.id).not.toBe(b2.run2.id)
    expect(b2Run3.nativeEffectsState).toBe('pending')
    expect(b2Run3.nativeEffectsReason).toBe('background_inherited')
    expect(b2.repo.writes.owner(b2Run3.id)?.token).toBe(leaseBefore.token)
    expect(b2.harness.receivedPrompts).toHaveLength(2)

    // R2 (b2Run3) MUST project as background_working with a working Stop target!
    const pageAfterFail = await b2.flow.load({ scope: 'messages', sessionId: b2.sessionId })
    if (!pageAfterFail.ok || pageAfterFail.value.scope !== 'messages') {
      throw new Error('Expected messages page')
    }
    const stoppableIssue = pageAfterFail.value.header.sessionIssues?.agents.find(
      (issue) => issue.runId === b2Run3.id && issue.phase === 'background_working',
    )
    expect(stoppableIssue?.backgroundStop?.runId).toBe(b2Run3.id)
    expect(
      b2.flow.stop({ sessionId: b2.sessionId, background: stoppableIssue!.backgroundStop! }).ok,
    ).toBe(true)
    await vi.waitFor(() => expect(b2.harness.stopTask).toHaveBeenCalledWith('bg-live-1'))
    b2.harness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-live-1',
      status: 'stopped',
      session_id: b2.nativeSessionId,
      user_message_uuid: b2Run3.id,
    } as unknown as SDKMessage)
    await vi.waitFor(() => expect(b2.harness.isPromptClosed()).toBe(true))
    b2.harness.closeStream()
    b2.harness.child.exitCode = 0
    b2.harness.child.emit('close', 0, null)
    await vi.waitFor(() => {
      const settled = b2.repo.findRun(b2Run3.id)!
      expect(settled.nativeEffectsState).toBe('settled')
      expect(settled.nativeEffectsReason).toBe('inherited_background_released')
      expect(b2.repo.writes.owner(b2Run3.id)).toBeUndefined()
    })

    // --- Guard 3: Blocker 3 (coordinate_read_only validates skills BEFORE committing handoff) ---
    const b3 = await startParkedSession(0, true)
    const b3ReturnSpy = vi.spyOn(b3.db.conversationRepository, 'returnUnsentRunInput')
    const origBuildEnvelope = b3.coreObj.contextBroker.buildPromptEnvelope.bind(
      b3.coreObj.contextBroker,
    )
    vi.spyOn(b3.coreObj.contextBroker, 'buildPromptEnvelope').mockImplementationOnce((input) => ({
      ...origBuildEnvelope(input),
      skillInvocation: {
        requestedName: 'stale-skill',
        bindings: [
          {
            agentId: 'claude',
            skillName: 'stale-skill',
            source: 'project',
            invocationName: 'stale-skill',
            contentSha256: '0'.repeat(64),
          },
        ],
      } as never,
    }))
    const send3 = await b3.sendMsg('Inspect with stale skill binding')
    expect(send3.ok).toBe(true)
    await vi.waitFor(() => expect(b3ReturnSpy).toHaveBeenCalled())
    // R1 must STILL own live background work (NOT settled with background_handed_off!)
    expect(b3.db.conversationRepository.findRun(b3.run1.id)?.nativeEffectsState).toBe('pending')
    expect(b3.db.conversationRepository.findRun(b3.run1.id)?.nativeEffectsReason).not.toBe(
      'background_handed_off',
    )
    expect(b3.adapter.backgroundWork(b3.run1.id, b3.run1.executorId!)).toBe('stoppable')
    expect(b3.harness.receivedPrompts).toHaveLength(1)

    // --- Guard 4: R2-Blocker 1 (expectedBackgroundHandoff falling back to idle reuse still verifies skills & resolves skillInput) ---
    const b4Dir = await mkdtemp(join(tmpdir(), 'pact-m3-b4-'))
    const b4Cwd = realpathSync(b4Dir)
    const b4Harness = createControlledLiveHarness()
    const b4SupportedCommands = vi.fn(async () => [{ name: 'review-pr', description: 'Review PR' }])
    const b4Query: typeof sdkQuery = (params) => {
      const q = b4Harness.query(params)
      q.supportedCommands = b4SupportedCommands as never
      return q
    }
    const b4Adapter = new ClaudeAgentAdapter(process.execPath, {
      query: b4Query,
      spawn: b4Harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    const b4SessionId = randomUUID()
    const b4NativeId = randomUUID()
    const b4Run1Id = randomUUID()
    const b4Run2Id = randomUUID()
    const b4SkillBinding = nativeSkillCatalog('claude', b4Cwd, process.execPath, [
      { name: 'review-pr', description: 'Review PR' },
    ])[0]!
    try {
      // Turn 1 completes cleanly and parks idle (no active background)
      const t1 = (async () => {
        for await (const ev of b4Adapter.run(
          makeRunInput({
            cwd: b4Cwd,
            sessionId: b4SessionId,
            nativeSessionId: b4NativeId,
            runId: b4Run1Id,
            roleCapability: 'read_only',
            turnWriteAccess: 'read_only',
          }),
          new AbortController().signal,
        ))
          void ev
      })()
      await vi.waitFor(() => expect(b4Harness.receivedPrompts).toHaveLength(1))
      b4Harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: b4NativeId,
        user_message_uuid: b4Run1Id,
        result: 'Turn 1 parked idle',
      } as SDKMessage)
      await t1

      // Turn 2 arrives with expectedBackgroundHandoff pointing at R1 (now idle) + valid skillInvocation
      const t2Input = makeRunInput({
        cwd: b4Cwd,
        sessionId: b4SessionId,
        nativeSessionId: b4NativeId,
        runId: b4Run2Id,
        roleCapability: 'read_only',
        turnWriteAccess: 'read_only',
        expectedBackgroundHandoff: {
          runId: b4Run1Id,
          executorId: b4Adapter.executorId,
          nativeSessionId: b4NativeId,
          bindingGeneration: 1,
        },
      })
      ;(t2Input.promptEnvelope as unknown as Record<string, unknown>).skillInvocation = {
        requestedName: 'review-pr',
        bindings: [b4SkillBinding],
      }
      const t2 = (async () => {
        for await (const ev of b4Adapter.run(t2Input, new AbortController().signal)) void ev
      })()
      // Must invoke supportedCommands() and deliver prompt (no deadlock on skillInput!)
      await vi.waitFor(() => expect(b4Harness.receivedPrompts).toHaveLength(2))
      expect(b4SupportedCommands).toHaveBeenCalledTimes(1)
      b4Harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: b4NativeId,
        user_message_uuid: b4Run2Id,
        result: 'Turn 2 delivered cleanly',
      } as SDKMessage)
      await t2
    } finally {
      b4Harness.closeStream()
      b4Harness.child.exitCode = 0
      b4Harness.child.emit('close', 0, null)
      await b4Adapter.dispose()
      await rm(b4Dir, { recursive: true, force: true })
    }

    // --- Guard 5: R2-Blocker 2 (writable Side Chat with active Claude background queues cleanly with 0 failed Runs) ---
    const b5 = await startLiveBackground()
    const b5ProjectId = b5.db.sessionRepository.find(b5.sessionId)!.projectId
    const sideChatId = b5.repo.createSideChat({
      operationId: randomUUID(),
      parentSessionId: b5.sessionId,
      origin: 'btw',
    }).sideChat.id
    const sideHarness = createControlledLiveHarness()
    const sideAdapter = new ClaudeAgentAdapter('/fake/claude', {
      query: sideHarness.query,
      spawn: sideHarness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    b5.core.adapters.set(`${sideChatId}:claude`, {
      sessionId: sideChatId,
      agentId: 'claude',
      executablePath: '/fake/claude',
      cwd: b5.db.projectCatalogRepository.find(b5ProjectId)!.directoryPath,
      adapter: sideAdapter,
    })
    // Release parent's lease first so Side Chat Turn 1 can acquire write + start background
    b5.db.drizzle.run(sql`DELETE FROM workspace_write_leases WHERE run_id=${b5.run2.id}`)
    const sideSend1 = await b5.flow.send({
      sessionId: sideChatId,
      clientMessageId: randomUUID(),
      content: 'Side chat turn 1 starts background',
      expectedCommentsRevision: 0,
      commentIds: [],
    })
    expect(sideSend1.ok).toBe(true)
    await vi.waitFor(() => expect(sideHarness.receivedPrompts).toHaveLength(1))
    const sideNativeId = sideHarness.receivedPrompts[0]!.session_id
    const sideRun1 = b5.repo.latestAgentRun(sideChatId, 'claude', undefined, LEAD_ROLE_ID)!
    sideHarness.push({
      type: 'system',
      subtype: 'task_started',
      task_id: 'side-bg-1',
      session_id: sideNativeId,
      user_message_uuid: sideRun1.id,
    } as unknown as SDKMessage)
    sideHarness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sideNativeId,
      user_message_uuid: sideRun1.id,
      result: 'Side chat turn 1 done',
    } as SDKMessage)
    await vi.waitFor(() => expect(b5.core.activeExecutions.getByRunId(sideRun1.id)).toBeUndefined())
    expect(b5.core.gate.canProjectImmediateSendWithLiveBackground(sideChatId)).toBe(false)
    const sideSend2 = await b5.flow.send({
      sessionId: sideChatId,
      clientMessageId: randomUUID(),
      content: 'Side chat follow-up must queue cleanly',
      expectedCommentsRevision: b5.repo.read(sideChatId).commentsRevision,
      commentIds: [],
    })
    expect(sideSend2.ok).toBe(true)
    expect(b5.repo.readReceivedInput(sideChatId)?.content).toBe(
      'Side chat follow-up must queue cleanly',
    )
    expect(b5.repo.read(sideChatId).runs).toHaveLength(1)
    sideHarness.closeStream()
    sideHarness.child.exitCode = 0
    sideHarness.child.emit('close', 0, null)
  }, 30_000)

  it.each(['before_start', 'partial_start', 'all_started'] as const)(
    'M4 (R76-R79, R82): R3 hands off in write mode beside 4 read-only fan-out specialists (%s) while keeping write delegations deferred',
    async (timing) => {
      const {
        db,
        coreObj: core,
        adapter,
        harness,
        sessionId,
        sendMsg,
        children,
        nativeSessionId,
      } = await startParkedSession(4)
      const repo = db.conversationRepository
      const dispatch = vi.spyOn(adapter, 'run')

      // Hold specialist dispatch deterministically to test R3 arriving at 0, 2, or 4 started.
      const gate = Promise.withResolvers<void>()
      const releaseCount = timing === 'before_start' ? 0 : timing === 'partial_start' ? 2 : 4
      let heldSpies: { mockRestore(): void } | undefined
      if (timing !== 'all_started') {
        const exec = Reflect.get(core.delegations, 'execution') as {
          dispatchApprovedSpecialist: (...args: unknown[]) => Promise<unknown>
        }
        const origDispatch = exec.dispatchApprovedSpecialist.bind(exec)
        let started = 0
        heldSpies = vi
          .spyOn(exec, 'dispatchApprovedSpecialist')
          .mockImplementation(async (...args: unknown[]) => {
            if (started >= releaseCount) await gate.promise
            started += 1
            return origDispatch(...args)
          })
      }

      // Turn 2 starts live background AND delegates 4 read-only fan-out specialists during foreground.
      expect((await sendMsg('Turn 2 starts background and 4 readers')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      const run2 = repo.latestAgentRun(sessionId, 'claude', undefined, LEAD_ROLE_ID)!
      const enqueuedIds: string[] = []
      for (let i = 0; i < 4; i++) {
        const res = repo.enqueueRoleDelegation({
          sessionId,
          parentRunId: run2.id,
          rootUserMessageId: run2.userMessageId,
          roleSlug: 'advisor',
          nativeCallId: `m4-fanout-${timing}-${i}`,
          goal: `Read-only check ${i}`,
          doneCriteria: 'Report findings',
        })
        expect(res.ok).toBe(true)
        if (res.ok) enqueuedIds.push(res.delegationId)
      }
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-live-1',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
        result: 'Turn 2 delegated 4 readers with background active',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run2.id)).toBeUndefined())

      if (timing === 'before_start') {
        await new Promise<void>((r) => setTimeout(r, 30))
      }
      await vi.waitFor(() => expect(children.length).toBe(releaseCount), { timeout: 5000 })

      // Verify live-background send projection and immediate handoff both agree across all 3 timings!
      expect(core.gate.projectImmediateSendWithLiveBackground(sessionId)).toBe('available')
      const send3 = await sendMsg(`R3 arrives at ${timing}`)
      expect(send3.ok).toBe(true)
      expect(repo.readReceivedInput(sessionId)).toBeUndefined()
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 5000 })
      const r3Dispatch = dispatch.mock.calls.at(-1)![0]
      expect(r3Dispatch.turnWriteAccess).toBe('write')
      expect(r3Dispatch.expectedBackgroundHandoff?.runId).toBe(run2.id)
      const run3 = repo.findRun(r3Dispatch.runId)!
      expect(run3.turnWriteAccess).toBe('write')
      expect(repo.findRun(run2.id)).toMatchObject({
        nativeEffectsState: 'settled',
        nativeEffectsReason: 'background_handed_off',
      })
      // Complete R3 foreground while live background stays active on R3.
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 completed in write mode',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())
      expect(repo.findRun(run3.id)?.nativeEffectsState).toBe('pending')

      // R82: a write delegation on R2 stays deferred under R3's handed-off live background.
      const handoffTarget = {
        runId: run3.id,
        executorId: run3.executorId!,
        nativeSessionId: nativeSessionId!,
        bindingGeneration: run3.bindingGeneration ?? 1,
      }
      expect(repo.ordinaryHandedOffLiveOwner(sessionId, run2.id, handoffTarget)).toBe(true)
      const writeMember = {
        ...repo.getRoleDelegation(enqueuedIds[0]!)!,
        capability: 'write' as const,
        turnWriteAccess: 'write' as const,
        rolePersistence: 'persistent' as const,
      }
      expect(core.gate.delegationBackgroundAdmission(writeMember, 'read')).toEqual({
        kind: 'deferred',
        reason: 'background_work_active',
      })

      // Release any held dispatchers and verify all 4 read-only specialists launch and complete cleanly (0 cancellations).
      gate.resolve()
      heldSpies?.mockRestore()
      core.collaboration.schedulePendingRoutedContinuations()
      await vi.waitFor(() => expect(children.length).toBe(4), { timeout: 8000 })
      const done = 'Audit complete.\n<pact_outcome status="done"/>'
      await Promise.all(children.map((child) => finishChild(child, done)))
      await vi.waitFor(
        () =>
          expect(
            enqueuedIds.every((id) => repo.getRoleDelegation(id)?.status === 'completed'),
          ).toBe(true),
        { timeout: 8000 },
      )
      expect(enqueuedIds.every((id) => repo.getRoleDelegation(id)?.declineCode === undefined)).toBe(
        true,
      )
    },
    30_000,
  )

  it('M4 (R84-R87): auto-synthesizes handed-off R3 read-only with intentChanged=true & strictFrozenResume=false, restores write on R4, defers during active wake (preserving R85/R86 claimReady rollback), and upgrades to write post-drain (R87)', async () => {
    // --- Part A (R01/R05): R2 -> 4 specialists -> R3 hands off live bg -> specialists finish -> immediate S1 read-only synthesis -> R4 recovers full write ---
    const {
      db,
      repo,
      core,
      adapter,
      harness,
      sessionId,
      run2,
      sendMsg,
      children,
      nativeSessionId,
    } = await startLiveBackground(4)
    const dispatch = vi.spyOn(adapter, 'run')
    await vi.waitFor(
      () => {
        expect(children.length).toBe(4)
        expect(core.delegations.isAdvancingOrPreparing(sessionId)).toBe(false)
      },
      { timeout: 15_000 },
    )

    // User sends R3 (advances intentRevision, takes over live background from R2).
    expect((await sendMsg('R3 new direction')).ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
    const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run3.id,
      result: 'R3 done',
    } as SDKMessage)
    await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())
    expect(repo.findRun(run3.id)?.nativeEffectsState).toBe('pending')

    // All 4 specialists from R2 complete while R3 still holds idle live background.
    const done = 'Specialist verified.\n<pact_outcome status="done"/>'
    await Promise.all(children.map((child) => finishChild(child, done)))
    const rows = () => repo.listDelegationsForParentRun(run2.id)
    await vi.waitFor(() => expect(rows().every((r) => r.status === 'completed')).toBe(true), {
      timeout: 8000,
    })

    // R01: Auto-synthesis S1 fires immediately on R3's warm live session without waiting for R4 or bg drain!
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
    const s1Call = dispatch.mock.calls.at(-1)![0]
    expect(s1Call.turnWriteAccess).toBe('read_only')
    expect(s1Call.strictFrozenReadOnly).toBe(true)
    expect(s1Call.expectedBackgroundHandoff).toEqual({
      runId: run3.id,
      executorId: run3.executorId,
      nativeSessionId,
      bindingGeneration: run3.bindingGeneration,
    })
    expect(s1Call.promptEnvelope.delegationResolutions).toHaveLength(4)
    expect(s1Call.promptEnvelope.message.content).toContain(
      'These results were requested earlier. Reconcile them with all intervening user messages and your replies.',
    )
    const s1Run = repo.findRun(s1Call.runId)!
    expect(s1Run.runPurpose).toBe('delegation_synthesis')
    const s1Facts = repo.delegationResumeFacts(s1Run.id)
    expect(s1Facts.intentChanged).toBe(true)
    expect(s1Facts.strictFrozenResume).toBe(false)
    expect(s1Facts.freezeReason).toBeUndefined()
    expect(rows().every((r) => r.resumeLeadRunId === s1Run.id)).toBe(true)

    // S1 completes foreground while retaining the live background (R3 -> background_handed_off -> S1).
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: s1Run.id,
      result: 'S1 synthesized all 4 results while monitoring background',
    } as SDKMessage)
    await vi.waitFor(() => expect(core.activeExecutions.getByRunId(s1Run.id)).toBeUndefined())
    expect(repo.findRun(s1Run.id)?.nativeEffectsState).toBe('pending')
    expect(repo.findRun(run3.id)?.nativeEffectsReason).toBe('background_handed_off')
    const leaseAfterS1 = db.drizzle.get<{ runId: string | null; effectRunId: string | null }>(
      sql`SELECT run_id runId, effect_run_id effectRunId FROM workspace_write_leases WHERE session_id=${sessionId}`,
    )
    expect(leaseAfterS1?.effectRunId).toBe(s1Run.id)

    // R05: Subsequent user message R4 seamlessly recovers full write access from S1 while bg is still live!
    const r4Res = await sendMsg('R4 apply edits now')
    if (!r4Res.ok) throw new Error(`R4 send failed: ${JSON.stringify(r4Res.error)}`)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(5), { timeout: 15_000 })
    const r4Call = dispatch.mock.calls.at(-1)![0]
    expect(r4Call.turnWriteAccess).toBe('write')
    expect(r4Call.strictFrozenReadOnly).toBe(false)
    expect(r4Call.expectedBackgroundHandoff?.runId).toBe(s1Run.id)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: r4Call.runId,
      result: 'R4 applied edits in full write mode',
    } as SDKMessage)
    await vi.waitFor(() => expect(repo.findRun(r4Call.runId)?.status).toBe('completed'))
    expect(harness.spawnCount()).toBe(1)

    // --- Part B (R03 + R87): Active wake short barrier defers synthesis without injecting into wake;
    //     when wake ends with a NEW long background task (bg-live-2), S1 auto-synthesizes immediately;
    //     and when wake ends with complete background drain (R87), auto-synthesis upgrades to full write mode! ---
    const w = await startLiveBackground(2)
    const wDispatch = vi.spyOn(w.adapter, 'run')
    await vi.waitFor(
      () => {
        expect(w.children.length).toBe(2)
        expect(w.core.delegations.isAdvancingOrPreparing(w.sessionId)).toBe(false)
      },
      { timeout: 15_000 },
    )
    expect((await w.sendMsg('R3 takes background before wake')).ok).toBe(true)
    await vi.waitFor(() => expect(w.harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
    const wRun3 = w.repo.findRun(wDispatch.mock.calls.at(-1)![0].runId)!
    w.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: w.nativeSessionId,
      user_message_uuid: wRun3.id,
      result: 'R3 finished foreground',
    } as SDKMessage)
    await vi.waitFor(() => expect(w.core.activeExecutions.getByRunId(wRun3.id)).toBeUndefined())

    // Enter active wake on R3 (wake_running) before specialists settle.
    w.harness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-live-1',
      status: 'completed',
      session_id: w.nativeSessionId,
      user_message_uuid: wRun3.id,
    } as unknown as SDKMessage)
    w.harness.push({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: w.nativeSessionId,
      parent_tool_use_id: null,
      message: {
        id: 'r3-active-wake-msg',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'r3-wake-tool', name: 'Read', input: {} }],
      },
    } as SDKMessage)
    await vi.waitFor(
      () => expect(w.adapter.isBackgroundWakeRunning(wRun3.id, wRun3.executorId!)).toBe(true),
      { timeout: 5_000 },
    )

    // Both specialists finish while R3 is actively waking -> must stay deferred (no injection into active wake).
    await Promise.all(w.children.map((child) => finishChild(child, done)))
    await vi.waitFor(
      () =>
        expect(
          w.repo.listDelegationsForParentRun(w.run2.id).every((r) => r.status === 'completed'),
        ).toBe(true),
      { timeout: 8000 },
    )
    await Promise.all(w.core.delegations.preparationCompletionsForSession(w.sessionId))
    await new Promise<void>((r) => setTimeout(r, 40))
    expect(w.harness.receivedPrompts).toHaveLength(3)
    expect(
      w.repo
        .listDelegationsForParentRun(w.run2.id)
        .every((r) => !w.repo.getRoleDelegation(r.id)?.resumeClaimedAt && !r.resumeLeadRunId),
    ).toBe(true)

    // Wake finishes AND spawns a NEW long background task (bg-live-2) -> R3 stays pending,
    // yet notifyBackgroundWorkIfChanged immediately wakes reconciler and dispatches S1!
    w.harness.push({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-live-2',
      session_id: w.nativeSessionId,
      user_message_uuid: wRun3.id,
    } as unknown as SDKMessage)
    w.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: w.nativeSessionId,
      result: 'Wake update done; started long Jenkins watcher bg-live-2.',
    } as SDKMessage)
    await vi.waitFor(() => expect(w.harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
    const postWakeSynth = wDispatch.mock.calls.at(-1)![0]
    expect(w.repo.findRun(postWakeSynth.runId)?.runPurpose).toBe('delegation_synthesis')
    expect(postWakeSynth.turnWriteAccess).toBe('read_only')
    expect(postWakeSynth.expectedBackgroundHandoff?.runId).toBe(wRun3.id)
    w.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: w.nativeSessionId,
      user_message_uuid: postWakeSynth.runId,
      result: 'Post-wake auto-synthesis delivered while bg-live-2 keeps running.',
    } as SDKMessage)
    await vi.waitFor(() => expect(w.repo.findRun(postWakeSynth.runId)?.status).toBe('completed'))

    // --- Part C (R85/R86): When S1 hits a transient pre-dispatch handoff error (defer_handoff) and R4 competes via claimReady(),
    //     an unsent R4 failure restores deliveries & resumeClaimedAt=null, and R4 retry consumes all results in full write mode ---
    const c = await startLiveBackground(2)
    const cDispatch = vi.spyOn(c.adapter, 'run')
    await vi.waitFor(() => expect(c.children.length).toBe(2), { timeout: 15_000 })
    expect((await c.sendMsg('R3 takes background for R85/R86')).ok).toBe(true)
    await vi.waitFor(() => expect(c.harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
    const cRun3 = c.repo.findRun(cDispatch.mock.calls.at(-1)![0].runId)!
    c.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: c.nativeSessionId,
      user_message_uuid: cRun3.id,
      result: 'R3 done',
    } as SDKMessage)
    await vi.waitFor(() => expect(c.core.activeExecutions.getByRunId(cRun3.id)).toBeUndefined())

    // Fail S1's first auto-synthesis attempt pre-dispatch with ClaudeHandoffUnavailableError (defer_handoff),
    // pause reconciler auto-retry during the R86->R85 race window so R4 claims deliveries via claimReady(),
    // fails pre-dispatch (R86 rollback), and then R4 retry consumes both results in full write mode (R85).
    const rejectHandoffOnce = () => {
      void c.sessionId
      return {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.reject(new ClaudeHandoffUnavailableError('Live handoff briefly busy')),
        }),
      } as never
    }
    const reconcileSpy = vi
      .spyOn(c.core.delegations, 'reconcilePendingSessions')
      .mockResolvedValue(undefined)
    try {
      cDispatch.mockImplementationOnce(rejectHandoffOnce)
      await Promise.all(c.children.map((child) => finishChild(child, done)))
      await vi.waitFor(
        () =>
          expect(
            c.repo.listDelegationsForParentRun(c.run2.id).every((r) => r.status === 'completed'),
          ).toBe(true),
        { timeout: 8000 },
      )
      // Wait for S1's single defer_handoff revert so deliveries are back to pending.
      await vi.waitFor(
        () => {
          const deliveries = c.db.drizzle.all<{ state: string }>(
            sql`SELECT lead_delivery_state state FROM result_deliveries WHERE session_id=${c.sessionId}`,
          )
          const reverted = c.db.drizzle.get<{ c: number }>(
            sql`SELECT count(*) c FROM agent_event_journal WHERE session_id=${c.sessionId} AND event_type='delegation.handoff_deferred'`,
          )
          expect(reverted?.c).toBe(1)
          expect(deliveries).toHaveLength(2)
          expect(deliveries.every((d) => d.state === 'pending')).toBe(true)
        },
        { timeout: 15_000 },
      )
      cDispatch.mockImplementationOnce(rejectHandoffOnce)
      expect((await c.sendMsg('R4 merge results')).ok).toBe(true)
      await vi.waitFor(
        () => expect(c.core.activeExecutions.forSession(c.sessionId)).toHaveLength(0),
        {
          timeout: 15_000,
        },
      )
      await vi.waitFor(
        () =>
          expect(
            c.repo
              .listDelegationsForParentRun(c.run2.id)
              .every((r) => !c.repo.getRoleDelegation(r.id)?.resumeClaimedAt && !r.resumeLeadRunId),
          ).toBe(true),
        { timeout: 15_000 },
      )
      const cDeliveriesAfterFail = c.db.drizzle.all<{ state: string }>(
        sql`SELECT lead_delivery_state state FROM result_deliveries WHERE session_id=${c.sessionId}`,
      )
      expect(cDeliveriesAfterFail).toHaveLength(2)
      expect(cDeliveriesAfterFail.every((d) => d.state === 'pending')).toBe(true)
      const cR4MsgRow = c.db.drizzle.get<{ isVisible: number }>(
        sql`SELECT is_visible isVisible FROM conversation_messages WHERE session_id=${c.sessionId} AND content='R4 merge results'`,
      )
      expect(cR4MsgRow?.isVisible).toBe(0)
      expect(c.repo.rebuildInputRecovery(c.sessionId)?.state).toBe('pending')

      // R85: R4 retry succeeds in full write mode and receives both delegationResolutions!
      const retryRes = await c.sendMsg('R4 merge results retry')
      if (!retryRes.ok) throw new Error(`R4 retry failed: ${JSON.stringify(retryRes.error)}`)
      expect(retryRes.ok).toBe(true)
      await vi.waitFor(() => expect(c.harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const cR4Call = cDispatch.mock.calls.at(-1)![0]
      expect(cR4Call.turnWriteAccess).toBe('write')
      expect(cR4Call.promptEnvelope.delegationResolutions).toHaveLength(2)
      c.harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: c.nativeSessionId,
        user_message_uuid: cR4Call.runId,
        result: 'R4 synthesized both results in write mode',
      } as SDKMessage)
      await vi.waitFor(() => expect(c.repo.findRun(cR4Call.runId)?.status).toBe('completed'))
    } finally {
      reconcileSpy.mockRestore()
    }

    // --- Part D (R87): When deferred by active wake and R3's background then drains cleanly,
    //     auto-synthesis restores write mode on the warm persistent session ---
    const b = await startLiveBackground(2)
    const bDispatch = vi.spyOn(b.adapter, 'run')
    await vi.waitFor(
      () => {
        expect(b.children.length).toBe(2)
        expect(b.core.delegations.isAdvancingOrPreparing(b.sessionId)).toBe(false)
      },
      { timeout: 15_000 },
    )
    expect((await b.sendMsg('R3 takes background')).ok).toBe(true)
    await vi.waitFor(() => expect(b.harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
    const bRun3 = b.repo.findRun(bDispatch.mock.calls.at(-1)![0].runId)!
    b.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: b.nativeSessionId,
      user_message_uuid: bRun3.id,
      result: 'R3 finished',
    } as SDKMessage)
    await vi.waitFor(() => expect(b.core.activeExecutions.getByRunId(bRun3.id)).toBeUndefined())
    // Hold R3 inside an active wake so synthesis defers until the wake drains bg-live-1 completely.
    b.harness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-live-1',
      status: 'completed',
      session_id: b.nativeSessionId,
      user_message_uuid: bRun3.id,
    } as unknown as SDKMessage)
    b.harness.push({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: b.nativeSessionId,
      parent_tool_use_id: null,
      message: {
        id: 'b-r3-wake-msg',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'b-r3-wake-tool', name: 'Read', input: {} }],
      },
    } as SDKMessage)
    await vi.waitFor(
      () => expect(b.adapter.isBackgroundWakeRunning(bRun3.id, bRun3.executorId!)).toBe(true),
      { timeout: 5_000 },
    )
    await Promise.all(b.children.map((child) => finishChild(child, done)))
    await vi.waitFor(
      () =>
        expect(
          b.repo.listDelegationsForParentRun(b.run2.id).every((r) => r.status === 'completed'),
        ).toBe(true),
      { timeout: 8000 },
    )
    expect(b.harness.receivedPrompts).toHaveLength(3)
    // Drain R3's live background without sending R4 -> auto-synthesis fires with restored write access and reuses the warm Query!
    const callsBeforeDrain = bDispatch.mock.calls.length
    b.harness.push({
      type: 'user',
      uuid: randomUUID(),
      session_id: b.nativeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'b-r3-wake-tool', content: 'ok' }],
      },
    } as unknown as SDKMessage)
    b.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: b.nativeSessionId,
      result: 'Background drained.',
    } as SDKMessage)
    await vi.waitFor(() => expect(b.repo.findRun(bRun3.id)?.nativeEffectsState).toBe('settled'), {
      timeout: 15_000,
    })
    await vi.waitFor(() => expect(bDispatch.mock.calls.length).toBeGreaterThan(callsBeforeDrain), {
      timeout: 15_000,
    })
    const synthCall = bDispatch.mock.calls.at(-1)![0]
    expect(synthCall.turnWriteAccess).toBe('write')
    expect(synthCall.strictFrozenReadOnly).toBe(false)
    expect(b.repo.findRun(synthCall.runId)?.runPurpose).toBe('delegation_synthesis')
    // Restored writable synthesis reuses the warm persistent ClaudeLiveSession in-place (prompt #4 on b.harness, no respawn).
    await vi.waitFor(() => expect(b.harness.receivedPrompts.length).toBeGreaterThanOrEqual(4), {
      timeout: 15_000,
    })
    expect(b.children.length).toBe(2)
    b.harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: b.nativeSessionId,
      user_message_uuid: synthCall.runId,
      result: 'Post-drain auto-synthesis complete.',
    } as SDKMessage)
    await vi.waitFor(() => expect(b.repo.findRun(synthCall.runId)?.status).toBe('completed'))
  }, 60_000)

  it('R02/R06/R10/R11: supports multi-hop handed-off auto-synthesis, S1 wake -> ordinary R4 post-terminal successor, handed-off silent Lead clarification, and read-only Lead compatibility', async () => {
    const done = 'Specialist verified.\n<pact_outcome status="done"/>'

    // --- 1. R02 & R06: Multi-hop R2 -> R3 -> R3b -> S1 auto-synthesis, then S1 enters wake_running -> queued user R4 delivers as ordinary write successor ---
    {
      const { repo, core, adapter, harness, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      // Hop 1: R2 -> R3
      expect((await sendMsg('R3 hop 1')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      // Hop 2: R3 -> R3b
      expect((await sendMsg('R3b hop 2')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const run3b = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3b.id,
        result: 'R3b done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3b.id)).toBeUndefined())

      // Specialists finish -> S1 auto-synthesizes against latest chain owner R3b!
      await Promise.all(children.map((child) => finishChild(child, done)))
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(5), { timeout: 15_000 })
      const s1Call = dispatch.mock.calls.at(-1)![0]
      const s1Run = repo.findRun(s1Call.runId)!
      expect(s1Run.runPurpose).toBe('delegation_synthesis')
      expect(s1Call.expectedBackgroundHandoff?.runId).toBe(run3b.id)
      expect(repo.delegationResumeFacts(s1Run.id).strictFrozenResume).toBe(false)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: s1Run.id,
        result: 'S1 multi-hop synthesis complete',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(s1Run.id)).toBeUndefined())
      expect(repo.findRun(s1Run.id)?.nativeEffectsState).toBe('pending')

      // R06: S1 enters wake_running -> queued user R4 submits as post-terminal successor with clean ordinary + write semantics!
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: s1Run.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 's1-wake-msg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 's1-wake-tool', name: 'Read', input: {} }],
        },
      } as SDKMessage)
      await vi.waitFor(
        () => expect(adapter.isBackgroundWakeRunning(s1Run.id, s1Run.executorId!)).toBe(true),
        { timeout: 5_000 },
      )

      expect((await sendMsg('R4 queued during S1 wake')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(6), { timeout: 15_000 })
      const r4Frame = harness.receivedPrompts[5]!
      const r4Id = r4Frame.uuid!
      const frameText =
        typeof r4Frame.message.content === 'string'
          ? r4Frame.message.content
          : JSON.stringify(r4Frame.message.content)
      expect(frameText).not.toContain('This synthesis turn is restricted to read-only inspection.')
      expect(frameText).not.toContain('This turn is temporarily read-only')
      expect(frameText).toContain('R4 queued during S1 wake')

      // CLI echoes R4 consumption -> materializes ordinary writable R4 on the same warm session!
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        user_message_uuids: [r4Id],
        message: {
          id: 'r4-echo-msg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'R4 running in write mode.' }],
        },
      } as unknown as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Id)?.status).toBe('running'), {
        timeout: 15_000,
      })
      const r4Run = repo.findRun(r4Id)!
      expect(r4Run.runPurpose ?? 'ordinary').toBe('ordinary')
      expect(r4Run.turnWriteAccess).toBe('write')
      expect(r4Run.roleCapability).toBe('write')
      expect(repo.findRun(s1Run.id)?.nativeEffectsReason).toBe('background_handed_off')
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Id,
        result: 'R4 finished cleanly',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
    }

    // --- 2. R10: Silent Lead clarification (pending_lead) launches on first settlement under handed-off R3 ---
    {
      const { repo, core, adapter, harness, run2, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 takes background before clarify')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      // Specialist 0 asks Lead for silent clarification while R3 holds live background.
      await finishChild(
        children[0]!,
        '<pact_needs_lead>{"question":"Which target branch?"}</pact_needs_lead>',
      )
      // Cold Lead clarification micro-turn must launch immediately without waiting for background drain!
      await vi.waitFor(() => expect(children.length).toBe(3), { timeout: 15_000 })
      await finishChild(children[2]!, '<pact_lead_clarification>dev</pact_lead_clarification>')
      // Specialist 0 re-launches with answer, then both finish -> S1 auto-synthesizes on R3!
      await vi.waitFor(() => expect(children.length).toBe(4), { timeout: 15_000 })
      await Promise.all([finishChild(children[1]!, done), finishChild(children[3]!, done)])
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const s1Call = dispatch.mock.calls.at(-1)![0]
      expect(repo.findRun(s1Call.runId)?.runPurpose).toBe('delegation_synthesis')
      expect(s1Call.expectedBackgroundHandoff?.runId).toBe(run3.id)
      expect(
        repo.listDelegationsForParentRun(run2.id).every((r) => r.resumeLeadRunId === s1Call.runId),
      ).toBe(true)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: s1Call.runId,
        result: 'Clarified synthesis complete.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(s1Call.runId)?.status).toBe('completed'))
    }

    // --- 3. R11: read_only-configured Lead session with handed-off R3 auto-synthesizes cleanly without L1004 conflict ---
    {
      const { repo, core, adapter, harness, run2, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2, 'read_only')
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 takes background')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      expect(run3.roleCapability).toBe('read_only')
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      await Promise.all(children.map((child) => finishChild(child, done)))
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const s1Call = dispatch.mock.calls.at(-1)![0]
      const s1Run = repo.findRun(s1Call.runId)!
      expect(s1Run.runPurpose).toBe('delegation_synthesis')
      expect(s1Run.roleCapability).toBe('read_only')
      expect(s1Call.expectedBackgroundHandoff?.runId).toBe(run3.id)
      expect(repo.delegationResumeFacts(s1Run.id).strictFrozenResume).toBe(false)
      expect(
        repo.listDelegationsForParentRun(run2.id).every((r) => r.resumeLeadRunId === s1Run.id),
      ).toBe(true)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: s1Run.id,
        result: 'Read-only Lead synthesis complete.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(s1Run.id)?.status).toBe('completed'))
    }
  }, 60_000)

  it('Astra XHigh R1 guards: shields dispatching Claude successor from pending_lead & reader-audit finalization, prioritizes live queued R4 over S1, and migrates paused/disabled anchor across R3->S1', async () => {
    const done = 'Specialist verified.\n<pact_outcome status="done"/>'

    // --- 1. Finding 1a: R3 in wake_running with dispatching successor R4 (echo withheld) blocks pending_lead preemption until R4 settles ---
    {
      const { repo, core, adapter, harness, sessionId, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 enters wake for successor race')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'r3-wake-clarify-race',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'r3-wake-tool-c', name: 'Read', input: {} }],
        },
      } as SDKMessage)
      await vi.waitFor(
        () => expect(adapter.isBackgroundWakeRunning(run3.id, run3.executorId!)).toBe(true),
        { timeout: 5_000 },
      )

      // Submit R4 via post-terminal successor and hold CLI echo so queue stays dispatching/possibly_sent.
      expect((await sendMsg('R4 successor during wake')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const r4Id = harness.receivedPrompts[3]!.uuid!
      expect(repo.queueState(sessionId).input?.state).toBe('dispatching')

      // Specialist 0 requests silent Lead clarification while R4 is dispatching -> must NOT launch cold Lead!
      await finishChild(
        children[0]!,
        '<pact_needs_lead>{"question":"Target branch during successor?"}</pact_needs_lead>',
      )
      await new Promise((r) => setTimeout(r, 80))
      expect(children.length).toBe(2)

      // Now CLI echoes R4 -> R4 materializes cleanly as ordinary/write (not unknown)!
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        user_message_uuids: [r4Id],
        message: {
          id: 'r4-clarify-echo',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'R4 materialized cleanly.' }],
        },
      } as unknown as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Id)?.status).toBe('running'), {
        timeout: 15_000,
      })
      expect(repo.findRun(r4Id)?.turnWriteAccess).toBe('write')
      expect(repo.queueState(sessionId).input).toBeNull()

      // Finish R4 foreground (preserving live bg or draining) -> silent clarification Lead launches exactly once!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Id,
        result: 'R4 finished',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
      await vi.waitFor(() => expect(children.length).toBe(3), { timeout: 15_000 })
      await finishChild(children[2]!, '<pact_lead_clarification>dev</pact_lead_clarification>')
      await vi.waitFor(() => expect(children.length).toBe(4), { timeout: 15_000 })
      await Promise.all([finishChild(children[1]!, done), finishChild(children[3]!, done)])
    }

    // --- 2. Finding 1b: Concurrent healthy delegated reader audit finalization does not abort consumed successor ---
    {
      const { repo, core, adapter, harness, sessionId, run2, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 enters wake for reader-audit race')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'r3-wake-audit-race',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'r3-wake-tool-a', name: 'Read', input: {} }],
        },
      } as SDKMessage)
      await vi.waitFor(
        () => expect(adapter.isBackgroundWakeRunning(run3.id, run3.executorId!)).toBe(true),
        { timeout: 5_000 },
      )

      expect((await sendMsg('R4 successor during reader audit')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const r4Id = harness.receivedPrompts[3]!.uuid!

      // Simulate an in-flight read-only specialist audit finalization while R4 echoes!
      const readerRunId = repo.listDelegationsForParentRun(run2.id)[0]!.specialistRunId!
      const readerAuditGate = Promise.withResolvers<void>()
      const finalizingMap = Reflect.get(core.executor, 'finalizingWorkspaceChanges') as Map<
        string,
        { sessionId: string; readOnlyAudit: boolean; promise: Promise<void> }
      >
      finalizingMap.set(readerRunId, {
        sessionId,
        readOnlyAudit: true,
        promise: readerAuditGate.promise,
      })
      try {
        harness.push({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          user_message_uuids: [r4Id],
          message: {
            id: 'r4-audit-echo',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'R4 materialized despite concurrent reader audit.' }],
          },
        } as unknown as SDKMessage)
        await vi.waitFor(() => expect(repo.findRun(r4Id)?.status).toBe('running'), {
          timeout: 15_000,
        })
        expect(repo.queueState(sessionId).input).toBeNull()
        expect(repo.findRun(r4Id)?.turnWriteAccess).toBe('write')
      } finally {
        finalizingMap.delete(readerRunId)
        readerAuditGate.resolve()
      }
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Id,
        result: 'R4 finished cleanly',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
      await Promise.all(children.map((child) => finishChild(child, done)))
    }

    // --- 3a. Finding 2a: Enabled queued R4 on R3 takes priority over S1 and consumes results once via claimReady() ---
    {
      const { repo, adapter, harness, sessionId, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 foreground active')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!

      // Queue R4 while R3 foreground is still running (anchorRunId = run3.id), then settle R2 specialists.
      expect((await sendMsg('R4 queued on active R3')).ok).toBe(true)
      expect(repo.receivedCollaborationInput(sessionId)?.anchorRunId).toBe(run3.id)
      await Promise.all(children.map((child) => finishChild(child, done)))

      // Finish R3 foreground while bg-live-1 stays live -> R4 dispatches directly on R3 in write mode with both results!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const r4Call = dispatch.mock.calls.at(-1)![0]
      const r4Run = repo.findRun(r4Call.runId)!
      expect(r4Run.runPurpose ?? 'ordinary').toBe('ordinary')
      expect(r4Call.turnWriteAccess).toBe('write')
      expect(r4Call.expectedBackgroundHandoff?.runId).toBe(run3.id)
      expect(r4Call.promptEnvelope.delegationResolutions).toHaveLength(2)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Run.id,
        result: 'R4 consumed results in write mode',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Run.id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
    }

    // --- 3b. Finding 2b: Disabled queue on R3 lets S1 synthesize & atomically migrate anchor_run_id to S1; re-enabling delivers R4 immediately without drain or double delivery ---
    {
      const { flow, repo, core, adapter, harness, sessionId, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 foreground active for disabled queue')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!

      expect((await sendMsg('R4 queued then disabled')).ok).toBe(true)
      expect(repo.receivedCollaborationInput(sessionId)?.anchorRunId).toBe(run3.id)
      expect(
        flow.setConversationQueueEnabled({
          sessionId,
          enabled: false,
          expectedRevision: repo.queueState(sessionId).revision,
          operationId: randomUUID(),
        }).ok,
      ).toBe(true)

      await Promise.all(children.map((child) => finishChild(child, done)))
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)

      // S1 auto-synthesizes on R3 and atomically migrates queued R4's anchorRunId from R3 to S1!
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const s1Call = dispatch.mock.calls.at(-1)![0]
      const s1Run = repo.findRun(s1Call.runId)!
      expect(s1Run.runPurpose).toBe('delegation_synthesis')
      expect(s1Call.turnWriteAccess).toBe('read_only')
      expect(repo.receivedCollaborationInput(sessionId)?.anchorRunId).toBe(s1Run.id)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: s1Run.id,
        result: 'S1 synthesized while queue disabled',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(s1Run.id)).toBeUndefined())
      expect(repo.findRun(s1Run.id)?.nativeEffectsState).toBe('pending')

      // Re-enabling queue delivers R4 immediately on S1's live background in write mode (no drain needed, no double delivery)!
      expect(
        flow.setConversationQueueEnabled({
          sessionId,
          enabled: true,
          expectedRevision: repo.queueState(sessionId).revision,
          operationId: randomUUID(),
        }).ok,
      ).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(5), { timeout: 15_000 })
      const r4Call = dispatch.mock.calls.at(-1)![0]
      const r4Run = repo.findRun(r4Call.runId)!
      expect(r4Run.runPurpose ?? 'ordinary').toBe('ordinary')
      expect(r4Call.turnWriteAccess).toBe('write')
      expect(r4Call.expectedBackgroundHandoff?.runId).toBe(s1Run.id)
      expect(r4Call.promptEnvelope.delegationResolutions ?? []).toHaveLength(0)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Run.id,
        result: 'R4 delivered on S1 live background',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Run.id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
    }

    // --- 4. Round 2 Finding 1: Single read-only specialist (fanoutBatchId=null) with queued R4 on R3 does not deadlock; S1 runs & migrates anchor to S1, then R4 delivers ---
    {
      const { repo, core, adapter, harness, sessionId, sendMsg, children, nativeSessionId } =
        await startLiveBackground(1)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(1), { timeout: 15_000 })

      expect((await sendMsg('R3 foreground active for single specialist')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!

      expect((await sendMsg('R4 queued on R3 beside single specialist')).ok).toBe(true)
      expect(repo.receivedCollaborationInput(sessionId)?.anchorRunId).toBe(run3.id)
      await finishChild(children[0]!, done)

      // Finish R3 foreground keeping live background -> S1 synthesizes single NULL-batch delegation & migrates R4 anchor to S1!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const s1Call = dispatch.mock.calls.at(-1)![0]
      const s1Run = repo.findRun(s1Call.runId)!
      expect(s1Run.runPurpose).toBe('delegation_synthesis')
      expect(repo.receivedCollaborationInput(sessionId)?.anchorRunId).toBe(s1Run.id)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: s1Run.id,
        result: 'S1 synthesized single specialist',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(s1Run.id)).toBeUndefined())

      // R4 delivers immediately on S1's live background in write mode without waiting for drain!
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(5), { timeout: 15_000 })
      const r4Call = dispatch.mock.calls.at(-1)![0]
      const r4Run = repo.findRun(r4Call.runId)!
      expect(r4Run.runPurpose ?? 'ordinary').toBe('ordinary')
      expect(r4Call.turnWriteAccess).toBe('write')
      expect(r4Call.expectedBackgroundHandoff?.runId).toBe(s1Run.id)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Run.id,
        result: 'R4 done on S1',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Run.id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
    }

    // --- 5. Round 2 Finding 2: User sending R4 while ephemeral_cold silent Lead clarification & sibling specialist are running anchors on persistent R3 and delivers once settled ---
    {
      const { repo, core, adapter, harness, sessionId, sendMsg, children, nativeSessionId } =
        await startLiveBackground(2)
      const dispatch = vi.spyOn(adapter, 'run')
      await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 15_000 })

      expect((await sendMsg('R3 takes background before clarify+R4')).ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 15_000 })
      const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'R3 done',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

      // Specialist 0 triggers ephemeral_cold Lead clarification while Specialist 1 is still active.
      await finishChild(
        children[0]!,
        '<pact_needs_lead>{"question":"Target branch?"}</pact_needs_lead>',
      )
      await vi.waitFor(() => expect(children.length).toBe(3), { timeout: 15_000 })

      // User sends R4 during active cold clarification -> must anchor on persistent R3 (not cold clarify/specialist)!
      expect((await sendMsg('R4 sent during cold clarification')).ok).toBe(true)
      expect(repo.receivedCollaborationInput(sessionId)?.anchorRunId).toBe(run3.id)

      // Finish clarification -> Specialist 0 re-launches & completes alongside Specialist 1 -> R4 delivers on R3 while bg stays live!
      await finishChild(children[2]!, '<pact_lead_clarification>dev</pact_lead_clarification>')
      await vi.waitFor(() => expect(children.length).toBe(4), { timeout: 15_000 })
      await Promise.all([finishChild(children[1]!, done), finishChild(children[3]!, done)])
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(4), { timeout: 15_000 })
      const r4Call = dispatch.mock.calls.at(-1)![0]
      const r4Run = repo.findRun(r4Call.runId)!
      expect(r4Run.runPurpose ?? 'ordinary').toBe('ordinary')
      expect(r4Call.turnWriteAccess).toBe('write')
      expect(r4Call.expectedBackgroundHandoff?.runId).toBe(run3.id)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r4Run.id,
        result: 'R4 delivered after cold clarification',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r4Run.id)?.status).toBe('completed'), {
        timeout: 15_000,
      })
    }
  }, 60_000)

  it('M4 (R97): verifies indexed EXPLAIN QUERY PLAN for hot handoff and delegation SQL queries', async () => {
    const { db, sessionId, run1, run2, nativeSessionId } = await startLiveBackground(0)
    const explain = (query: ReturnType<typeof sql>) =>
      db.drizzle
        .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
        .map((r) => r.detail)
        .join(' | ')

    const preparingPlan = explain(sql`
      SELECT 1 FROM agent_runs r JOIN agent_runs next_r ON next_r.id=${run2.id}
      WHERE r.id=${run1.id} AND r.session_id=${sessionId}
        AND next_r.session_id=${sessionId}
        AND r.executor_id=${run2.executorId}
        AND r.native_session_id=${nativeSessionId}
    `)
    expect(preparingPlan).not.toContain('SCAN agent_runs')
    expect(preparingPlan).toContain('SEARCH r USING INDEX sqlite_autoindex_agent_runs_1')

    const handedOffPlan = explain(sql`
      SELECT 1 FROM agent_runs p
      JOIN sessions s ON s.id=p.session_id
      JOIN agent_runs o ON o.id=${run2.id} AND o.session_id=p.session_id
      WHERE p.id=${run1.id} AND p.session_id=${sessionId}
        AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id IN (p.id, o.id))
        AND NOT EXISTS(
          SELECT 1 FROM agent_runs x INDEXED BY agent_runs_native_role_latest_idx
          WHERE x.session_id=p.session_id AND x.role_id='lead'
            AND x.role_persistence='persistent' AND x.rowid>p.rowid AND x.rowid<o.rowid
        )
    `)
    expect(handedOffPlan).not.toContain('SCAN agent_runs')
    expect(handedOffPlan).not.toContain('SCAN sessions')
    expect(handedOffPlan).toContain('SEARCH p USING INDEX sqlite_autoindex_agent_runs_1')
    expect(handedOffPlan).toContain('SEARCH x USING INDEX agent_runs_native_role_latest_idx')

    const admitsPlan = explain(sql`
      SELECT 1 FROM agent_runs INDEXED BY agent_runs_session_unsettled_work_idx
      WHERE session_id=${sessionId} AND id<>${run2.id}
        AND native_effects_state IN ('pending', 'unknown')
        AND fork_source_run_id IS NULL
      LIMIT 1
    `)
    expect(admitsPlan).toContain(
      'SEARCH agent_runs USING INDEX agent_runs_session_unsettled_work_idx',
    )

    const wakePlan = explain(sql`
      SELECT 1 FROM role_delegations d
      WHERE d.session_id=${sessionId}
        AND d.status IN ('queued_on_turn','approved','awaiting_approval','running')
        AND d.specialist_run_id IS NULL AND d.native_call_id LIKE 'claude:wake:%'
      LIMIT 1
    `)
    expect(wakePlan).not.toContain('SCAN role_delegations')
    expect(wakePlan).toContain('SEARCH d USING INDEX role_delegations_session_status_created_idx')
  })

  it('M4 Review Findings 1-4 guards: unbroken handoff chain, draining inherited rejection deferral, non-reader pending gate, and draft-independent claimReady restoration', async () => {
    const {
      db,
      repo,
      core,
      adapter,
      harness,
      sessionId,
      run2,
      sendMsg,
      children,
      nativeSessionId,
    } = await startLiveBackground(2)
    const dispatch = vi.spyOn(adapter, 'run')
    await vi.waitFor(() => expect(children.length).toBe(2), { timeout: 8000 })

    // Hand off R2 -> R3 (live background BG1).
    expect((await sendMsg('R3 takes BG1')).ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3), { timeout: 5000 })
    const run3 = repo.findRun(dispatch.mock.calls.at(-1)![0].runId)!
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run3.id,
      result: 'R3 done',
    } as SDKMessage)
    await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())

    const r2Rows = repo.listDelegationsForParentRun(run2.id)
    const d0 = repo.getRoleDelegation(r2Rows[0]!.id)!

    // Guard 2: When R3 is draining after rejected+background_inherited, delegationBackgroundAdmission returns 'deferred' (never 'blocked').
    db.drizzle.run(sql`
      UPDATE agent_runs
      SET status='failed', dispatch_phase='rejected', native_effects_state='pending', native_effects_reason='background_inherited'
      WHERE id=${run3.id}
    `)
    expect(core.gate.delegationBackgroundAdmission(d0, 'read')).toEqual({
      kind: 'deferred',
      reason: 'background_work_active',
    })
    // Restore R3 to normal completed+pending for subsequent guards.
    db.drizzle.run(sql`
      UPDATE agent_runs
      SET status='completed', dispatch_phase='ended', native_effects_state='pending', native_effects_reason=NULL
      WHERE id=${run3.id}
    `)

    // Hold R3 in an active wake while finishing R2's 2 specialists so auto-synthesis stays legitimately
    // deferred and triage.ready(sessionId) remains unclaimed/pending for Guards 3 & 4.
    harness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-live-1',
      status: 'completed',
      session_id: nativeSessionId,
      user_message_uuid: run3.id,
    } as unknown as SDKMessage)
    harness.push({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: nativeSessionId,
      parent_tool_use_id: null,
      message: {
        id: 'guard-wake-msg',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'guard-wake-tool', name: 'Read', input: {} }],
      },
    } as SDKMessage)
    await vi.waitFor(
      () => expect(adapter.isBackgroundWakeRunning(run3.id, run3.executorId!)).toBe(true),
      { timeout: 5_000 },
    )
    const done = 'Verified.\n<pact_outcome status="done"/>'
    await Promise.all(children.map((child) => finishChild(child, done)))
    await vi.waitFor(
      () =>
        expect(
          repo.listDelegationsForParentRun(run2.id).every((r) => r.status === 'completed'),
        ).toBe(true),
      { timeout: 8000 },
    )
    await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))

    // Guard 3: An unstarted write delegation blocks resolveImmediateLiveBackgroundHandoff when allowSupersedeUnstartedWrite=false and blocks projection.
    const writeDelegationId = randomUUID()
    const now = new Date().toISOString()
    db.drizzle.run(sql`
      INSERT INTO role_delegations (
        id, intent_revision, session_id, root_user_message_id, parent_run_id, native_call_id,
        turn_sequence_ordinal, target_role_id, target_role_slug, target_role_display_name,
        target_role_revision, target_agent_id, capability, turn_write_access, role_persistence,
        context_mode, goal, done_criteria, status, delivery_mode, created_at, updated_at
      ) VALUES (
        ${writeDelegationId}, 1, ${sessionId}, ${run3.userMessageId}, ${run3.id}, 'guard3-write',
        99, ${randomUUID()}, 'frontend', 'Frontend', 1, 'codex', 'write', 'write', 'persistent',
        'incremental_handoff', 'Write edit', 'Done', 'awaiting_approval', 'with_batch', ${now}, ${now}
      )
    `)
    expect(
      core.gate.resolveImmediateLiveBackgroundHandoff({
        sessionId,
        targetAgentId: 'claude',
        targetRoleId: LEAD_ROLE_ID,
        allowSupersedeUnstartedWrite: false,
      }),
    ).toBeUndefined()
    expect(core.gate.projectImmediateSendWithLiveBackground(sessionId)).toBe('unavailable')
    // Completed unclaimed write delegation also blocks even if allowSupersedeUnstartedWrite=true.
    db.drizzle.run(sql`
      UPDATE role_delegations SET status='completed', resume_claimed_at=NULL, resume_failed_at=NULL
      WHERE id=${writeDelegationId}
    `)
    expect(
      core.gate.resolveImmediateLiveBackgroundHandoff({
        sessionId,
        targetAgentId: 'claude',
        targetRoleId: LEAD_ROLE_ID,
        allowSupersedeUnstartedWrite: true,
      }),
    ).toBeUndefined()
    db.drizzle.run(sql`DELETE FROM role_delegations WHERE id=${writeDelegationId}`)

    // Guard 4: Even when freezeReturnedInput returns null (existing rebuildInputRecovery receipt), returnUnsentRunInput still restores claimed/unknown result_deliveries and emits a patch!
    const r4MsgId = randomUUID()
    const r4Id = randomUUID()
    const existingReceiptId = randomUUID()
    db.drizzle.run(sql`
      INSERT INTO native_rebuild_operations (
        id, session_id, role_id, agent_id, old_generation, old_native_session_id, old_run_id,
        returned_input_json, abandon, stage, native_work_state, created_at, updated_at
      ) VALUES (
        ${existingReceiptId}, ${sessionId}, 'lead', 'claude', 1, ${nativeSessionId}, ${run3.id},
        ${JSON.stringify({ version: 'rebuild-return-v1', state: 'pending', messageId: run3.userMessageId, runId: run3.id, revision: 1, hash: '0'.repeat(64), route: { type: 'agent', agentId: 'claude' }, comments: [] })},
        0, 'completed', 'settled', ${now}, ${now}
      )
    `)
    db.drizzle.run(sql`
      INSERT INTO conversation_messages (
        id, session_id, run_id, role, content, state, sequence, is_visible, content_revision, created_at, updated_at
      ) VALUES (
        ${r4MsgId}, ${sessionId}, NULL, 'user', 'R4 draft-ineligible', 'complete', 999, 1, 1, ${now}, ${now}
      )
    `)
    db.drizzle.run(sql`
      INSERT INTO agent_runs (
        id, session_id, user_message_id, agent_id, role_id, role_slug, role_display_name,
        run_purpose, role_capability, role_persistence, context_mode, turn_write_access,
        status, dispatch_phase, native_effects_state, native_effects_reason,
        attempt_count, settings_revision, binding_generation, created_at, updated_at
      ) VALUES (
        ${r4Id}, ${sessionId}, ${r4MsgId}, 'claude', 'lead', 'lead', 'Lead',
        'ordinary', 'write', 'persistent', 'incremental_handoff', 'write',
        'failed', 'rejected', 'pending', 'background_inherited',
        1, 1, ${run3.bindingGeneration ?? 1}, ${now}, ${now}
      )
    `)
    db.drizzle.run(sql`
      UPDATE result_deliveries SET lead_delivery_state='unknown', delivery_run_id=${r4Id}, delivery_intent_revision=1
      WHERE session_id=${sessionId}
    `)
    db.drizzle.run(sql`
      UPDATE role_delegations SET resume_claimed_at=${now} WHERE parent_run_id=${run2.id}
    `)
    const restoredPatch = repo.returnUnsentRunInput(sessionId, r4Id)
    expect(restoredPatch).toBeDefined()
    const restoredDeliveries = db.drizzle.all<{ state: string }>(
      sql`SELECT lead_delivery_state state FROM result_deliveries WHERE session_id=${sessionId}`,
    )
    expect(restoredDeliveries.every((d) => d.state === 'pending')).toBe(true)
    expect(
      repo
        .listDelegationsForParentRun(run2.id)
        .every((r) => !repo.getRoleDelegation(r.id)?.resumeClaimedAt),
    ).toBe(true)
    // Clean up Guard 4 rows before Guard 1.
    db.drizzle.run(sql`DELETE FROM native_rebuild_operations WHERE id=${existingReceiptId}`)
    db.drizzle.run(sql`DELETE FROM agent_runs WHERE id=${r4Id}`)
    db.drizzle.run(sql`DELETE FROM conversation_messages WHERE id=${r4MsgId}`)

    // Guard 1: If R3 settles to native_observation_released and R4 starts a new unrelated BG2 on the same (E1, NS1, gen=1), ordinaryHandedOffLiveOwner(R2 -> R4) MUST be false!
    db.drizzle.run(sql`
      UPDATE agent_runs SET native_effects_state='settled', native_effects_reason='native_observation_released'
      WHERE id=${run3.id}
    `)
    const r5MsgId = randomUUID()
    const r5Id = randomUUID()
    db.drizzle.run(sql`
      INSERT INTO conversation_messages (
        id, session_id, run_id, role, content, state, sequence, is_visible, content_revision, created_at, updated_at
      ) VALUES (
        ${r5MsgId}, ${sessionId}, NULL, 'user', 'R5 unrelated BG2', 'complete', 1000, 1, 1, ${now}, ${now}
      )
    `)
    db.drizzle.run(sql`
      INSERT INTO agent_runs (
        id, session_id, user_message_id, agent_id, role_id, role_slug, role_display_name,
        run_purpose, role_capability, role_persistence, context_mode, turn_write_access,
        status, dispatch_phase, native_outcome, native_effects_state, control_disposition,
        executor_id, native_session_id, binding_generation, attempt_count, settings_revision,
        created_at, updated_at
      ) VALUES (
        ${r5Id}, ${sessionId}, ${r5MsgId}, 'claude', 'lead', 'lead', 'Lead',
        'ordinary', 'write', 'persistent', 'incremental_handoff', 'write',
        'completed', 'ended', 'completed', 'pending', 'retained',
        ${run3.executorId!}, ${nativeSessionId!}, ${run3.bindingGeneration ?? 1}, 1, 1, ${now}, ${now}
      )
    `)
    db.drizzle.run(sql`
      UPDATE native_agent_contexts SET last_run_id=${r5Id} WHERE session_id=${sessionId} AND role_id='lead'
    `)
    expect(
      repo.ordinaryHandedOffLiveOwner(sessionId, run2.id, {
        runId: r5Id,
        executorId: run3.executorId!,
        nativeSessionId: nativeSessionId!,
        bindingGeneration: run3.bindingGeneration ?? 1,
      }),
    ).toBe(false)
  }, 30_000)

  it('Astra R1 (A3, A4/B4, A6, B7): protects shared Query from post-handoff prompt errors/early returns, commits read-only handoff ownership, vetoes stale skills on commands_changed, and blocks wake write bypass', async () => {
    // --- A3 (Sub-case 1): Prompt production error keeps R1 background alive on shared Query ---
    const a3Harness = createControlledLiveHarness()
    const a3Adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: a3Harness.query,
      spawn: a3Harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    try {
      const a3SessionId = randomUUID()
      const a3NativeId = randomUUID()
      const r1Id = randomUUID()
      const t1 = (async () => {
        for await (const event of a3Adapter.run(
          makeRunInput({
            runId: r1Id,
            sessionId: a3SessionId,
            nativeSessionId: a3NativeId,
            roleCapability: 'write',
            turnWriteAccess: 'write',
          }),
          new AbortController().signal,
        ))
          void event
      })()
      await vi.waitFor(() => expect(a3Harness.receivedPrompts).toHaveLength(1))
      a3Harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'a3-bg-1',
        session_id: a3NativeId,
        user_message_uuid: r1Id,
      } as unknown as SDKMessage)
      a3Harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: a3NativeId,
        user_message_uuid: r1Id,
        result: 'R1 foreground complete',
      } as SDKMessage)
      await t1
      expect(a3Adapter.hasActiveBackgroundWork(r1Id)).toBe(true)

      // Turn 2 hands off, then its prompt fails before yielding (unreadable image file).
      const r2Effects: Array<{ state: string; reason?: string }> = []
      const r2Id = randomUUID()
      const r2Input = makeRunInput({
        runId: r2Id,
        sessionId: a3SessionId,
        nativeSessionId: a3NativeId,
        roleCapability: 'write',
        turnWriteAccess: 'write',
        expectedBackgroundHandoff: {
          runId: r1Id,
          executorId: a3Adapter.executorId,
          nativeSessionId: a3NativeId,
          bindingGeneration: 1,
        },
        host: {
          effects: {
            reportNativeEffects: (report) => {
              r2Effects.push({
                state: report.state,
                ...(report.reason ? { reason: report.reason } : {}),
              })
            },
          },
        },
      })
      r2Input.promptEnvelope.message.images = [
        {
          id: 'missing-img',
          sessionId: a3SessionId,
          messageId: r2Input.promptEnvelope.message.id,
          storageObjectId: 'missing-obj',
          filePath: '/nonexistent/pact-missing-image-a3.png',
          mimeType: 'image/png',
          bytes: 128,
          width: 10,
          height: 10,
          sha256: '0'.repeat(64),
          createdAt: new Date().toISOString(),
        } as never,
      ]
      await expect(async () => {
        for await (const event of a3Adapter.run(r2Input, new AbortController().signal)) void event
      }).rejects.toThrow(/image|ENOENT|no such file|read/iu)
      // Shared Query must still be alive and draining R1's background under R2!
      expect(a3Adapter.hasActiveBackgroundWork(r2Id)).toBe(true)
      expect(a3Harness.receivedPrompts).toHaveLength(1)
      a3Harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a3-bg-1',
        status: 'completed',
        summary: 'Background finished cleanly',
        session_id: a3NativeId,
      } as unknown as SDKMessage)
      a3Harness.closeStream()
      a3Harness.child.exitCode = 0
      a3Harness.child.emit('close', 0, null)
      await vi.waitFor(() =>
        expect(r2Effects).toContainEqual({
          state: 'settled',
          reason: 'inherited_background_released',
        }),
      )
    } finally {
      await a3Adapter.dispose()
    }

    // --- A3 (Sub-case 2): Early generator .return() after session.started keeps shared Query draining ---
    const a3RetHarness = createControlledLiveHarness()
    const a3RetAdapter = new ClaudeAgentAdapter('/fake/claude', {
      query: a3RetHarness.query,
      spawn: a3RetHarness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    try {
      const retSessionId = randomUUID()
      const retNativeId = randomUUID()
      const r1Id = randomUUID()
      const t1 = (async () => {
        for await (const event of a3RetAdapter.run(
          makeRunInput({
            runId: r1Id,
            sessionId: retSessionId,
            nativeSessionId: retNativeId,
            roleCapability: 'write',
            turnWriteAccess: 'write',
          }),
          new AbortController().signal,
        ))
          void event
      })()
      await vi.waitFor(() => expect(a3RetHarness.receivedPrompts).toHaveLength(1))
      a3RetHarness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'a3-ret-bg',
        session_id: retNativeId,
        user_message_uuid: r1Id,
      } as unknown as SDKMessage)
      a3RetHarness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: retNativeId,
        user_message_uuid: r1Id,
        result: 'R1 done',
      } as SDKMessage)
      await t1

      const r2Effects: Array<{ state: string; reason?: string }> = []
      const r2Id = randomUUID()
      const gen = a3RetAdapter.run(
        makeRunInput({
          runId: r2Id,
          sessionId: retSessionId,
          nativeSessionId: retNativeId,
          roleCapability: 'write',
          turnWriteAccess: 'write',
          expectedBackgroundHandoff: {
            runId: r1Id,
            executorId: a3RetAdapter.executorId,
            nativeSessionId: retNativeId,
            bindingGeneration: 1,
          },
          host: {
            effects: {
              reportNativeEffects: (report) => {
                r2Effects.push({
                  state: report.state,
                  ...(report.reason ? { reason: report.reason } : {}),
                })
              },
            },
          },
        }),
        new AbortController().signal,
      )
      for await (const event of gen) {
        if (event.type === 'session.started') break
      }
      expect(a3RetAdapter.hasActiveBackgroundWork(r2Id)).toBe(true)
      a3RetHarness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a3-ret-bg',
        status: 'completed',
        summary: 'Background finished after early consumer break',
        session_id: retNativeId,
      } as unknown as SDKMessage)
      a3RetHarness.closeStream()
      a3RetHarness.child.exitCode = 0
      a3RetHarness.child.emit('close', 0, null)
      await vi.waitFor(() =>
        expect(r2Effects).toContainEqual({
          state: 'settled',
          reason: 'inherited_background_released',
        }),
      )
    } finally {
      await a3RetAdapter.dispose()
    }

    // --- A6: commands_changed during async prepareBackgroundHandoff vetoes skill-bearing handoff ---
    const a6Dir = await mkdtemp(join(tmpdir(), 'pact-a6-skills-'))
    const a6Cwd = realpathSync(a6Dir)
    const a6Harness = createControlledLiveHarness()
    const a6SupportedCommands = vi.fn(async () => [
      { name: 'review-code', description: 'Review code' },
    ])
    const a6Query: typeof sdkQuery = (params) => {
      const q = a6Harness.query(params)
      q.supportedCommands = a6SupportedCommands as never
      return q
    }
    const a6Adapter = new ClaudeAgentAdapter(process.execPath, {
      query: a6Query,
      spawn: a6Harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    try {
      const a6SessionId = randomUUID()
      const a6NativeId = randomUUID()
      const r1Id = randomUUID()
      const t1 = (async () => {
        for await (const event of a6Adapter.run(
          makeRunInput({
            cwd: a6Cwd,
            runId: r1Id,
            sessionId: a6SessionId,
            nativeSessionId: a6NativeId,
            roleCapability: 'write',
            turnWriteAccess: 'write',
          }),
          new AbortController().signal,
        ))
          void event
      })()
      await vi.waitFor(() => expect(a6Harness.receivedPrompts).toHaveLength(1))
      a6Harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'a6-bg-1',
        session_id: a6NativeId,
        user_message_uuid: r1Id,
      } as unknown as SDKMessage)
      a6Harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: a6NativeId,
        user_message_uuid: r1Id,
        result: 'R1 done',
      } as SDKMessage)
      await t1

      const a6SkillBinding = nativeSkillCatalog('claude', a6Cwd, process.execPath, [
        { name: 'review-code', description: 'Review code' },
      ])[0]!
      const holdPrepare = Promise.withResolvers<void>()
      const prepareEntered = Promise.withResolvers<void>()
      const commitSpy = vi.fn()
      const t2Input = makeRunInput({
        cwd: a6Cwd,
        runId: randomUUID(),
        sessionId: a6SessionId,
        nativeSessionId: a6NativeId,
        roleCapability: 'write',
        turnWriteAccess: 'write',
        expectedBackgroundHandoff: {
          runId: r1Id,
          executorId: a6Adapter.executorId,
          nativeSessionId: a6NativeId,
          bindingGeneration: 1,
        },
        host: {
          lifecycle: {
            prepareBackgroundHandoff: async () => {
              prepareEntered.resolve()
              await holdPrepare.promise
              return { commit: commitSpy }
            },
          },
        },
      })
      ;(t2Input.promptEnvelope as unknown as Record<string, unknown>).skillInvocation = {
        requestedName: 'review-code',
        bindings: [a6SkillBinding],
      }
      const t2 = (async () => {
        for await (const event of a6Adapter.run(t2Input, new AbortController().signal)) void event
      })()
      await prepareEntered.promise
      // commands_changed arrives during async prepareBackgroundHandoff!
      a6Harness.push({
        type: 'system',
        subtype: 'commands_changed',
        session_id: a6NativeId,
      } as unknown as SDKMessage)
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      holdPrepare.resolve()
      await expect(t2).rejects.toThrow(/handoff|changed|not sent/iu)
      expect(commitSpy).not.toHaveBeenCalled()
      expect(a6Harness.receivedPrompts).toHaveLength(1)
    } finally {
      a6Harness.closeStream()
      a6Harness.child.exitCode = 0
      a6Harness.child.emit('close', 0, null)
      await a6Adapter.dispose()
      await rm(a6Dir, { recursive: true, force: true })
    }

    // --- A4/B4 + B7: Read-only handoff durable ownership commit + wake write delegation block ---
    const { db, core, flow, harness, sessionId, nativeSessionId, run2 } =
      await startLiveBackground()
    const repo = db.conversationRepository
    const now = new Date().toISOString()

    // B7: Unstarted claude:wake:* write delegation MUST block immediate live-background handoff & projection.
    const wakeWriteId = randomUUID()
    db.drizzle.run(sql`
      INSERT INTO role_delegations (
        id, intent_revision, session_id, root_user_message_id, parent_run_id, native_call_id,
        turn_sequence_ordinal, target_role_id, target_role_slug, target_role_display_name,
        target_role_revision, target_agent_id, capability, turn_write_access, role_persistence,
        context_mode, goal, done_criteria, status, delivery_mode, created_at, updated_at
      ) VALUES (
        ${wakeWriteId}, 1, ${sessionId}, ${run2.userMessageId}, ${run2.id}, 'claude:wake:tu-write-1',
        98, ${randomUUID()}, 'frontend', 'Frontend', 1, 'codex', 'write', 'write', 'persistent',
        'incremental_handoff', 'Wake write edit', 'Done', 'queued_on_turn', 'with_batch', ${now}, ${now}
      )
    `)
    expect(
      core.gate.resolveImmediateLiveBackgroundHandoff({
        sessionId,
        targetAgentId: 'claude',
        targetRoleId: LEAD_ROLE_ID,
        allowSupersedeUnstartedWrite: true,
      }),
    ).toBeUndefined()
    expect(core.gate.projectImmediateSendWithLiveBackground(sessionId)).toBe('unavailable')
    db.drizzle.run(sql`DELETE FROM role_delegations WHERE id=${wakeWriteId}`)

    // A4/B4: External checkout writer forces R3 into coordinate_read_only handoff -> commits inheritClaudeBackground durably.
    const extLease = db.drizzle.get<{ checkoutId: string; canonicalRoot: string }>(
      sql`SELECT checkout_id checkoutId, canonical_root canonicalRoot FROM workspace_write_leases WHERE session_id=${sessionId} LIMIT 1`,
    )
    const specRunId = randomUUID()
    db.drizzle.run(sql`DELETE FROM workspace_write_leases WHERE session_id=${sessionId}`)
    db.drizzle.run(sql`
      INSERT INTO workspace_write_leases (token, session_id, run_id, canonical_root, checkout_id, recording, created_at)
      VALUES (${randomUUID()}, ${sessionId}, ${specRunId}, ${extLease.canonicalRoot}, ${extLease.checkoutId}, 0, ${now})
    `)
    const send3 = await flow.send({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Read-only coordinate handoff during same-session writer',
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      commentIds: [],
    })
    expect(send3.ok).toBe(true)
    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
    const run3 = repo.latestAgentRun(sessionId, 'claude', undefined, LEAD_ROLE_ID)!
    expect(run3.turnWriteAccess).toBe('read_only')
    expect(run3.nativeEffectsState).toBe('pending')
    expect(run3.nativeEffectsReason).toBe('background_inherited')
    expect(repo.nativeContext(sessionId, 'claude', LEAD_ROLE_ID)?.lastRunId).toBe(run3.id)
    expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('settled')
    expect(repo.findRun(run2.id)?.nativeEffectsReason).toBe('background_handed_off')
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: nativeSessionId,
      user_message_uuid: run3.id,
      result: 'Read-only handoff completed',
    } as SDKMessage)
    await vi.waitFor(() => expect(core.activeExecutions.getByRunId(run3.id)).toBeUndefined())
    db.drizzle.run(sql`DELETE FROM workspace_write_leases WHERE run_id=${specRunId}`)
  }, 30_000)

  it('reports isPostTerminalDraining across all cold-exit drain sub-windows and rejects active/wake/unconfirmed states', async () => {
    const harness = createControlledLiveHarness()
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: harness.query,
      spawn: harness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    onTestFinished(async () => {
      await adapter.dispose()
    })

    // 1. Cold specialist exits foreground with no background work -> enters post-terminal drain.
    const coldRunId = randomUUID()
    const coldNativeId = randomUUID()
    let coldExecutorId = ''
    let settledState: string | undefined
    const coldInput = makeRunInput({
      runId: coldRunId,
      roleId: 'role-triage',
      roleSlug: 'triage',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      persistNativeThread: false,
      turnWriteAccess: 'read_only',
      nativeSessionId: coldNativeId,
      host: {
        lifecycle: {
          recordExecutor: (id) => {
            coldExecutorId = id
          },
          recordDispatch: () => undefined,
        },
        effects: {
          reportNativeEffects: (report) => {
            settledState = report.state
          },
        },
      },
    })
    const coldEvents: NormalizedAgentEvent[] = []
    const coldConsumer = (async () => {
      for await (const event of adapter.run(coldInput, new AbortController().signal)) {
        coldEvents.push(event)
      }
    })()

    await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(1))
    expect(coldExecutorId).toBeTruthy()
    // While foreground is still running, NOT post-terminal draining.
    expect(adapter.isPostTerminalDraining(coldRunId, coldExecutorId)).toBe(false)

    harness.push({
      type: 'system',
      subtype: 'init',
      session_id: coldNativeId,
    } as SDKMessage)
    harness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: coldNativeId,
      user_message_uuid: coldRunId,
      result: 'Cold triage done',
    } as SDKMessage)
    await coldConsumer
    expect(coldEvents.some((ev) => ev.type === 'turn.completed')).toBe(true)

    // Sub-window A: foreground released, waiting for SDK EOF (readerSettled=false, actorExited=false).
    expect(adapter.backgroundWork(coldRunId, coldExecutorId)).toBeUndefined()
    expect(adapter.isPostTerminalDraining(coldRunId, coldExecutorId)).toBe(true)
    expect(adapter.isPostTerminalDraining(coldRunId, 'wrong-executor')).toBe(false)

    // Sub-window B: SDK stream hits EOF (readerSettled=true) while child process has not closed yet (actorExited=false).
    harness.closeStream()
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(settledState).toBeUndefined()
    expect(adapter.isPostTerminalDraining(coldRunId, coldExecutorId)).toBe(true)

    // Sub-window C -> settled: child exits -> releaseExitedQuery finishes and releases transport.
    harness.child.exitCode = 0
    harness.child.emit('close', 0, null)
    await vi.waitFor(() => expect(settledState).toBe('settled'))
    expect(adapter.isPostTerminalDraining(coldRunId, coldExecutorId)).toBe(false)

    // 2. Cold run with real active background task stays false during background_active,
    //    awaiting_wake, and stopBackgroundWork, and flips true only once cleanly draining.
    const bgHarness = createControlledLiveHarness()
    const bgAdapter = new ClaudeAgentAdapter('/fake/claude', {
      query: bgHarness.query,
      spawn: bgHarness.spawn as never,
      getSessionInfo: vi.fn() as never,
    })
    onTestFinished(async () => {
      await bgAdapter.dispose()
    })
    const bgRunId = randomUUID()
    const bgNativeId = randomUUID()
    let bgExecutorId = ''
    let bgSettled: string | undefined
    const bgInput = makeRunInput({
      runId: bgRunId,
      roleId: 'role-triage',
      roleSlug: 'triage',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      persistNativeThread: false,
      turnWriteAccess: 'read_only',
      nativeSessionId: bgNativeId,
      host: {
        lifecycle: {
          recordExecutor: (id) => {
            bgExecutorId = id
          },
          recordDispatch: () => undefined,
        },
        effects: {
          reportNativeEffects: (report) => {
            bgSettled = report.state
          },
        },
      },
    })
    const bgConsumer = (async () => {
      for await (const ev of bgAdapter.run(bgInput, new AbortController().signal)) {
        void ev
      }
    })()
    await vi.waitFor(() => expect(bgHarness.receivedPrompts).toHaveLength(1))
    bgHarness.push({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-task-1',
      session_id: bgNativeId,
    } as SDKMessage)
    bgHarness.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: bgNativeId,
      user_message_uuid: bgRunId,
      result: 'Started background monitor',
    } as SDKMessage)
    await bgConsumer
    expect(bgAdapter.backgroundWork(bgRunId, bgExecutorId)).toBe('stoppable')
    expect(bgAdapter.isPostTerminalDraining(bgRunId, bgExecutorId)).toBe(false)

    // Task completes via notification -> enters awaiting_wake (must stay false!).
    bgHarness.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-task-1',
      status: 'completed',
      summary: 'Monitor finished',
      session_id: bgNativeId,
    } as SDKMessage)
    await vi.waitFor(() =>
      expect(bgAdapter.backgroundWork(bgRunId, bgExecutorId)).toBe('stoppable'),
    )
    expect(bgAdapter.isPostTerminalDraining(bgRunId, bgExecutorId)).toBe(false)

    // Explicit stopBackgroundWork enters draining with backgroundStopRequested=true -> F3 guard MUST stay false!
    await bgAdapter.stopBackgroundWork(bgRunId, bgExecutorId, new AbortController().signal)
    expect(bgAdapter.isPostTerminalDraining(bgRunId, bgExecutorId)).toBe(false)

    bgHarness.closeStream()
    bgHarness.child.exitCode = 0
    bgHarness.child.emit('close', 0, null)
    await vi.waitFor(() => expect(bgSettled).toBe('settled'))
    expect(bgAdapter.isPostTerminalDraining(bgRunId, bgExecutorId)).toBe(false)

    // 3. F3 guards: active ambient task (nativeWork.pending=true), unclosed tool_use, and foreign background
    //    attribution contradiction must all keep isPostTerminalDraining === false!
    const runF3Case = async (
      setup: (h: ControlledLiveHarness, nativeId: string, runId: string) => void,
    ) => {
      const h = createControlledLiveHarness()
      const a = new ClaudeAgentAdapter('/fake/claude', {
        query: h.query,
        spawn: h.spawn as never,
        getSessionInfo: vi.fn() as never,
      })
      onTestFinished(async () => {
        await a.dispose()
      })
      const rId = randomUUID()
      const nId = randomUUID()
      let eId = ''
      const events: NormalizedAgentEvent[] = []
      const consumer = (async () => {
        for await (const ev of a.run(
          makeRunInput({
            runId: rId,
            roleId: 'role-triage',
            roleSlug: 'triage',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            persistNativeThread: false,
            turnWriteAccess: 'read_only',
            nativeSessionId: nId,
            host: {
              lifecycle: {
                recordExecutor: (id) => {
                  eId = id
                },
                recordDispatch: () => undefined,
              },
            },
          }),
          new AbortController().signal,
        )) {
          events.push(ev)
        }
      })()
      await vi.waitFor(() => expect(h.receivedPrompts).toHaveLength(1))
      h.push({ type: 'system', subtype: 'init', session_id: nId } as SDKMessage)
      setup(h, nId, rId)
      h.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nId,
        user_message_uuid: rId,
        result: 'Ended with non-clean state',
      } as SDKMessage)
      await consumer
      const draining = a.isPostTerminalDraining(rId, eId)
      h.closeStream()
      h.child.exitCode = 0
      h.child.emit('close', 0, null)
      return { draining, events }
    }

    // 3a. Ambient task still active -> nativeWork.pending === true -> false.
    expect(
      (
        await runF3Case((h, nId) => {
          h.push({
            type: 'system',
            subtype: 'task_started',
            task_id: 'ambient-1',
            ambient: true,
            session_id: nId,
          } as SDKMessage)
        })
      ).draining,
    ).toBe(false)

    // 3b. Unclosed tool_use -> outstandingToolCount > 0 -> false.
    const f3ToolCase = await runF3Case((h, nId, rId) => {
      h.push({
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: nId,
        user_message_uuid: rId,
        message: {
          id: 'msg-tool-open',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-open-1', name: 'Read', input: { file_path: 'a' } }],
        },
      } as unknown as SDKMessage)
    })
    expect(f3ToolCase.events.some((ev) => ev.type === 'tool.started')).toBe(true)
    expect(f3ToolCase.draining).toBe(false)

    // 3c. Foreign background attribution contradiction during awaiting_wake -> enters draining('abort') -> false.
    {
      const h = createControlledLiveHarness()
      const a = new ClaudeAgentAdapter('/fake/claude', {
        query: h.query,
        spawn: h.spawn as never,
        getSessionInfo: vi.fn() as never,
      })
      onTestFinished(async () => {
        await a.dispose()
      })
      const rId = randomUUID()
      const nId = randomUUID()
      let eId = ''
      const consumer = (async () => {
        for await (const ev of a.run(
          makeRunInput({
            runId: rId,
            roleId: 'role-triage',
            roleSlug: 'triage',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            persistNativeThread: false,
            turnWriteAccess: 'read_only',
            nativeSessionId: nId,
            host: {
              lifecycle: {
                recordExecutor: (id) => {
                  eId = id
                },
                recordDispatch: () => undefined,
              },
            },
          }),
          new AbortController().signal,
        )) {
          void ev
        }
      })()
      await vi.waitFor(() => expect(h.receivedPrompts).toHaveLength(1))
      h.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-foreign-1',
        session_id: nId,
      } as SDKMessage)
      h.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nId,
        user_message_uuid: rId,
        result: 'Wait for wake',
      } as SDKMessage)
      await consumer
      h.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-foreign-1',
        status: 'completed',
        summary: 'Done',
        session_id: nId,
      } as SDKMessage)
      // Inject post-terminal foreign assistant echo to trigger onWakeAttributionContradicted -> enterDraining('abort').
      h.push({
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: nId,
        user_message_uuid: randomUUID(),
        message: {
          id: 'msg-foreign-echo',
          role: 'assistant',
          content: [{ type: 'text', text: 'External reply' }],
        },
      } as unknown as SDKMessage)
      // Prompt closure proves enterDraining('abort') ran (postTerminalPhase === 'draining'), yet
      // isPostTerminalDraining MUST stay false due to hasForeignBackgroundInput().
      await vi.waitFor(() => expect(h.isPromptClosed()).toBe(true))
      expect(a.isPostTerminalDraining(rId, eId)).toBe(false)
      h.closeStream()
      h.child.exitCode = 0
      h.child.emit('close', 0, null)
    }

    // 4. F4 guard: Detached persistent Claude run settling via settlePersistentTurnToIdle MUST commit
    //    SQLite settlement synchronously with backgroundRuns.delete — NEVER exposing a blocked window across microtasks!
    {
      const {
        db,
        core,
        repo,
        harness: liveH,
        run1,
        run2,
        nativeSessionId,
        sessionId,
      } = await startLiveBackground(0)
      const advisorRole = core.sessions
        .find(sessionId)!
        .settings.roles.find((r) => r.slug === 'advisor')!
      // Stage a queued_on_turn delegation under already-settled run1 so admission inspects run2's
      // persistent binding.lastRunId cleanly without altering binding state.
      const probeDelegationId = randomUUID()
      const now = new Date().toISOString()
      db.drizzle.run(sql`
        INSERT INTO role_delegations (
          id, intent_revision, session_id, root_user_message_id, parent_run_id, native_call_id,
          turn_sequence_ordinal, target_role_id, target_role_slug, target_role_display_name,
          target_role_revision, target_agent_id, capability, turn_write_access, role_persistence,
          context_mode, goal, done_criteria, status, delivery_mode, created_at, updated_at
        ) VALUES (
          ${probeDelegationId}, 1, ${sessionId}, ${run1.userMessageId}, ${run1.id}, 'f4-monotonic-probe',
          1, ${advisorRole.id}, 'advisor', 'Advisor', 1, 'codex', 'read_only', 'read_only', 'ephemeral_cold',
          'clean_brief', 'Monotonic admission check', 'Never blocked', 'queued_on_turn', 'with_batch', ${now}, ${now}
        )
      `)
      const probeRow = repo.getRoleDelegation(probeDelegationId)!

      // Transition run2 from background_active -> awaiting_wake first, then start sampling right
      // before the wake result triggers enterDraining('result') -> settlePersistentTurnToIdle().
      liveH.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      await new Promise((done) => setTimeout(done, 15))

      // Schedule microtask sampling on every publish (including enterDraining + finalizeCommonOwnership's
      // notifyBackgroundWorkIfChanged): without F4, the 2-microtask gap before emitEffectsSettlement
      // exposes backgroundRuns=empty with sqlite=pending -> 'blocked'. With F4, SQLite settles
      // synchronously before any microtask runs, so admission stays strictly deferred -> clear.
      const observedKinds: string[] = []
      const obs = core.nativeObservations.get(run2.id)!
      const origPublish = core.publish.bind(core)
      const publishSpy = vi.spyOn(core, 'publish').mockImplementation((patch) => {
        origPublish(patch)
        queueMicrotask(() => {
          observedKinds.push(core.gate.delegationBackgroundAdmission(probeRow, 'read').kind)
        })
      })
      try {
        liveH.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: nativeSessionId,
          result: 'Background finished.',
        } as SDKMessage)
        // Also sample across consecutive microtasks right after the wake result frame is pushed.
        for (let i = 0; i < 8; i += 1) {
          // oxlint-disable-next-line no-await-in-loop -- Intentional microtask boundary sampling for F4 race guard.
          await Promise.resolve()
          observedKinds.push(core.gate.delegationBackgroundAdmission(probeRow, 'read').kind)
        }
        await vi.waitFor(() => expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('settled'))
        observedKinds.push(core.gate.delegationBackgroundAdmission(probeRow, 'read').kind)
        expect(obs).toBeDefined()
        // Before enterDraining runs, awaiting_wake is 'blocked'; once draining begins ('deferred'),
        // admission must transition monotonically deferred -> clear without ever falling back to 'blocked'.
        const drainingStart = observedKinds.indexOf('deferred')
        expect(drainingStart).toBeGreaterThanOrEqual(0)
        expect(observedKinds.slice(drainingStart)).not.toContain('blocked')
        expect(observedKinds.at(-1)).toBe('clear')
      } finally {
        publishSpy.mockRestore()
      }
    }
  }, 30_000)

  it('M2: preserves run_id across foreground task_updated promotion, retains >64 observedRunIds with pinning across handoff, and fails closed above 256 pinned IDs', () => {
    const work = new ClaudeNativeWork()
    // Foreground task_started with run_id -> promoted to background via task_updated without run_id -> completed via task_notification without run_id
    work.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'fg-promoted-1',
      run_id: 'run-fg-promoted-1',
      is_backgrounded: false,
      session_id: 'sess-m2',
    } as unknown as SDKMessage)
    work.observe({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'fg-promoted-1',
      patch: { is_backgrounded: true, status: 'running' },
      session_id: 'sess-m2',
    } as unknown as SDKMessage)
    expect(work.activeTaskCount).toBe(1)
    expect(work.hasObservedRunId('run-fg-promoted-1')).toBe(true)

    // Add 80 additional background tasks (> old 64 cap), completing & consuming their wake candidates so LRU retains >64 entries without tripping the 64-candidate cap
    for (let i = 0; i < 80; i += 1) {
      const taskId = `bg-lru-${i}`
      const runId = `run-lru-${i}`
      work.observe({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        run_id: runId,
        session_id: 'sess-m2',
      } as unknown as SDKMessage)
      work.observe({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        run_id: runId,
        status: 'completed',
        session_id: 'sess-m2',
      } as unknown as SDKMessage)
      work.consumeAbsorbedWake(runId)
    }
    expect(work.isUnconfirmed).toBe(false)
    // Pinned active task run_id AND recent 80 completed runIds must all remain retained across handoff export/import.
    const exported = work.exportHandoffState()
    const imported = new ClaudeNativeWork()
    imported.importHandoffState(exported)
    expect(imported.hasObservedRunId('run-fg-promoted-1')).toBe(true)
    expect(imported.hasObservedRunId('run-lru-0')).toBe(true)
    expect(imported.hasObservedRunId('run-lru-79')).toBe(true)

    // Completing the promoted task without run_id on task_notification still preserves attribution and arms wake candidate.
    const notifObs = imported.observe({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'fg-promoted-1',
      status: 'completed',
      session_id: 'sess-m2',
    } as unknown as SDKMessage)
    expect(notifObs.wakeNotification).toBe('eligible')
    expect(imported.hasWakeCandidate).toBe(true)
    expect(imported.hasObservedRunId('run-fg-promoted-1')).toBe(true)

    // Exceeding 256 simultaneously pinned live task runIds fails closed to unconfirmed.
    const overflowWork = new ClaudeNativeWork()
    for (let i = 0; i < 257; i += 1) {
      overflowWork.observe({
        type: 'system',
        subtype: 'task_started',
        task_id: `pin-task-${i}`,
        run_id: `pin-run-${i}`,
        session_id: 'sess-m2-overflow',
      } as unknown as SDKMessage)
    }
    expect(overflowWork.isUnconfirmed).toBe(true)
  })

  it('M3: launches isolated @advisor wake delegations concurrently during wake_running and admits post-terminal read-only TaskControl with live write-lease freshness while denying cancel_task', async () => {
    const { db, core, repo, sessionId, run2, adapter, stageDelegation } =
      await startLiveBackground(0)
    // Isolated ephemeral_cold + read_only @advisor wake delegation must NOT block Lead handoff projection.
    stageDelegation()
    expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(true)
    // Simulate post-terminal wake_running while run2 retains its live background write lease.
    const wakeSpy = vi.spyOn(adapter, 'isBackgroundWakeRunning').mockReturnValue(true)
    try {
      const staged = repo.listDelegationsForParentRun(run2.id)[0]!
      const stagedRow = repo.getRoleDelegation(staged.id)!
      expect(staged.status).toBe('queued_on_turn')
      expect(core.gate.delegationBackgroundAdmission(stagedRow, 'read')).toMatchObject({
        kind: 'concurrent_read',
        parentRunId: run2.id,
      })
      expect(core.gate.delegationBackgroundAdmission(stagedRow, 'resume_prep')).toEqual({
        kind: 'deferred',
        reason: 'background_work_active',
      })

      // Post-terminal Lead TaskControl admits read-only list_active_tasks / list_task_results / read_task_result
      // while rejecting cancel_task, and FreshnessEvidenceCoordinator reports writerActive=true, verified=false.
      const { buildTaskControl } = await import('../task-control-tools')
      const ownerObs = core.nativeObservations.get(run2.id)!
      expect(ownerObs.foregroundExited).toBe(true)
      const taskControl = buildTaskControl(core, run2, ownerObs, () => false)!
      expect(taskControl).toBeDefined()

      const activeList = taskControl.listActiveTasks({})
      expect(activeList.tasks.some((t) => t.taskId === staged.id)).toBe(true)

      const resultsBefore = taskControl.listTaskResults({})
      expect(resultsBefore.results).toEqual([])

      expect(() =>
        taskControl.cancelTask(
          { taskId: staged.id, reason: 'Cancel from wake' },
          { nativeCallId: 'wake-cancel-1', signal: new AbortController().signal },
        ),
      ).toThrow(/Lead turn has ended/u)

      // Mark the wake @advisor delegation completed with an answer so readTaskResult exercises freshness.inspect.
      const completedAdvisorRunId = randomUUID()
      const advisorMsgId = randomUUID()
      const now = new Date().toISOString()
      db.drizzle.run(sql`
        INSERT INTO agent_runs (
          id, session_id, user_message_id, agent_id, role_id, role_persistence, turn_write_access,
          context_mode, delegation_id, status, attempt_count, settings_revision,
          dispatch_phase, native_effects_state, control_disposition, created_at, updated_at
        ) VALUES (
          ${completedAdvisorRunId}, ${sessionId}, ${run2.userMessageId}, 'codex', ${staged.targetRoleId},
          'ephemeral_cold', 'read_only', 'clean_brief', ${staged.id}, 'completed', 1, 1,
          'ended', 'settled', 'retained', ${now}, ${now}
        )
      `)
      db.drizzle.run(sql`
        INSERT INTO conversation_messages (
          id, session_id, run_id, role, content, content_revision, state, is_visible, sequence, created_at, updated_at
        ) VALUES (
          ${advisorMsgId}, ${sessionId}, ${completedAdvisorRunId}, 'assistant', 'Advisor findings ready.', 1, 'complete', 1, 99, ${now}, ${now}
        )
      `)
      db.drizzle.run(sql`
        UPDATE role_delegations
        SET status = 'completed',
            specialist_run_id = ${completedAdvisorRunId},
            result_summary = 'Advisor findings ready.'
        WHERE id = ${staged.id}
      `)

      const resultsAfter = taskControl.listTaskResults({})
      expect(resultsAfter.results.some((r) => r.taskId === staged.id)).toBe(true)

      const readResult = await taskControl.readTaskResult(
        { taskId: staged.id, section: 'full' },
        new AbortController().signal,
      )
      expect(readResult).toMatchObject({
        ok: true,
        taskId: staged.id,
        excerpt: expect.stringContaining('Advisor findings ready.'),
        freshness: {
          writerActive: true,
        },
      })
      expect(readResult.ok ? readResult.freshness : undefined).not.toHaveProperty('verified', true)

      // Review Finding #2 guard: during archiverForRun.drain() (owner.foregroundExited === false and stale
      // closure run.status === 'starting'), buildTaskControl must still use live SQLite status so
      // FreshnessEvidenceCoordinator never self-excludes the completed Lead's own live write lease.
      ownerObs.foregroundExited = false
      try {
        const drainingTaskControl = buildTaskControl(
          core,
          { ...run2, status: 'starting' },
          ownerObs,
          () => true,
        )!
        const drainingRead = await drainingTaskControl.readTaskResult(
          { taskId: staged.id, section: 'full' },
          new AbortController().signal,
        )
        expect(drainingRead).toMatchObject({
          ok: true,
          taskId: staged.id,
          freshness: {
            writerActive: true,
          },
        })
        expect(drainingRead.ok ? drainingRead.freshness : undefined).not.toHaveProperty(
          'verified',
          true,
        )
      } finally {
        ownerObs.foregroundExited = true
      }

      // Review Finding #3 guard: a 2nd parallel read-only wake delegation after the 1st has already
      // launched/advanced must succeed without turn_superseded and without mutating the 1st row's fanoutBatchId.
      const firstRowBeforeSecond = repo.getRoleDelegation(staged.id)!
      expect(firstRowBeforeSecond.fanoutBatchId).toBeUndefined()
      const secondWake = repo.enqueueWakeRoleDelegation({
        sessionId,
        rootUserMessageId: run2.userMessageId,
        parentRunId: run2.id,
        nativeCallId: 'claude:wake:review-second',
        roleSlug: 'advisor',
        goal: 'Review second aspect',
        doneCriteria: 'Return second findings',
      })
      expect(secondWake).toMatchObject({ ok: true, status: 'queued_on_turn' })
      expect(repo.getRoleDelegation(staged.id)?.fanoutBatchId).toBeUndefined()

      // Review Finding #1 guard: projectLeadDelivery must report 'blocked' for inputGate='read_only'
      // and 'queue' when a blocking unstarted writable wake delegation exists.
      expect(
        core.gate.projectLeadDelivery(sessionId, {
          inputGate: 'read_only',
          agents: [],
        }),
      ).toBe('blocked')
    } finally {
      wakeSpy.mockRestore()
    }
  })

  it('M5: auto-dispatches a queued Lead message on a live Claude background_active gap and supports manual Resume queue on a live background anchor', async () => {
    // (a) Automatic dispatch when queue is re-enabled while background_active is live
    {
      const { core, flow, repo, sessionId, run2, harness, nativeSessionId, sendMsg } =
        await startLiveBackground(0)
      // Stage a blocking implementer delegation so sendMsg queues cleanly while background_active is live.
      const staged = repo.enqueueWakeRoleDelegation({
        sessionId,
        rootUserMessageId: run2.userMessageId,
        parentRunId: run2.id,
        nativeCallId: 'claude:wake:m5a-block',
        roleSlug: 'implementer',
        goal: 'Hold queue temporarily',
        doneCriteria: 'Done',
      })
      expect(staged).toMatchObject({ ok: true })
      const qSend = await sendMsg('Auto-dispatch over background_active')
      expect(qSend.ok).toBe(true)
      expect(repo.readReceivedInput(sessionId)?.content).toBe(
        'Auto-dispatch over background_active',
      )
      expect(harness.receivedPrompts).toHaveLength(2)

      // Disable queue, clear the blocking delegation -> stays queued while disabled.
      const disableRes = flow.setConversationQueueEnabled({
        sessionId,
        enabled: false,
        expectedRevision: repo.queueState(sessionId).revision,
        operationId: randomUUID(),
      })
      expect(disableRes.ok).toBe(true)
      repo.cancelUnstartedDelegationsForParentRun(run2.id, 'user_skipped_queued')
      await new Promise((r) => setTimeout(r, 25))
      expect(harness.receivedPrompts).toHaveLength(2)

      // Re-enabling queue immediately auto-dispatches over the live background_active gap!
      const enableRes = flow.setConversationQueueEnabled({
        sessionId,
        enabled: true,
        expectedRevision: repo.queueState(sessionId).revision,
        operationId: randomUUID(),
      })
      expect(enableRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      expect(harness.spawnCount()).toBe(1)
      const run3 = repo.latestAgentRun(sessionId, 'claude', undefined, LEAD_ROLE_ID)!
      expect(run3.id).not.toBe(run2.id)
      expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('settled')
      expect(repo.findRun(run2.id)?.nativeEffectsReason).toBe('background_handed_off')
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'Dispatched cleanly over live background.',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
    }

    // (b) Manual Resume queue on a paused item anchored to a live pending Claude background owner
    {
      const { core, flow, repo, sessionId, run2, harness, nativeSessionId, sendMsg } =
        await startLiveBackground(0)
      const staged = repo.enqueueWakeRoleDelegation({
        sessionId,
        rootUserMessageId: run2.userMessageId,
        parentRunId: run2.id,
        nativeCallId: 'claude:wake:m5b-block',
        roleSlug: 'implementer',
        goal: 'Hold queue temporarily',
        doneCriteria: 'Done',
      })
      expect(staged).toMatchObject({ ok: true })
      const qSend = await sendMsg('Manually resumed over live background')
      expect(qSend.ok).toBe(true)
      expect(harness.receivedPrompts).toHaveLength(2)
      repo.pauseConversationQueue(sessionId, 'Paused by test')
      repo.cancelUnstartedDelegationsForParentRun(run2.id, 'user_skipped_queued')
      const pausedQueue = repo.queueState(sessionId)
      expect(pausedQueue.input?.state).toBe('paused')
      const resumeRes = flow.resumeConversationQueue({
        sessionId,
        inputId: pausedQueue.input!.id,
        expectedRevision: pausedQueue.revision,
        operationId: randomUUID(),
      })
      expect(resumeRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      expect(harness.spawnCount()).toBe(1)
      const run3 = repo.latestAgentRun(sessionId, 'claude', undefined, LEAD_ROLE_ID)!
      expect(run3.id).not.toBe(run2.id)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'Resumed cleanly over live background.',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
    }
  })

  it('M6B: delivers a user message seamlessly during continuous wake_running without interrupt, preserves chronological Background updates, holds PreToolUse across handoff, and supports awaiting_wake rollover', async () => {
    // (a) Continuous wake_running absorption: R6 stays sole run until echo:R7, pre-R7 Background update seals first, PreToolUse waits for handoff
    {
      const { core, repo, sessionId, run2, harness, nativeSessionId, sendMsg } =
        await startLiveBackground(0)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'wake-tool-msg-1',
          model: 'claude-sonnet-5-5',
          content: [
            { type: 'text', text: 'Pre-successor wake update.' },
            { type: 'tool_use', id: 'wake-tool-1', name: 'Read', input: { file_path: 'a.ts' } },
          ],
        },
      } as SDKMessage)
      await vi.waitFor(() =>
        expect(
          repo
            .read(sessionId)
            .messages.some((m) => m.content.includes('Pre-successor wake update.')),
        ).toBe(true),
      )

      const sendRes = await sendMsg('Interrupt-free follow-up during wake')
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      expect(harness.interrupt).not.toHaveBeenCalled()
      expect(harness.spawnCount()).toBe(1)
      const r7Id = harness.receivedPrompts[2]!.uuid!
      expect(r7Id).toBeDefined()
      expect(repo.findRun(r7Id)).toBeUndefined()
      expect(repo.queueState(sessionId).input?.state).toBe('dispatching')

      const handoffGate = Promise.withResolvers<void>()
      const origPrepare = core.writes.prepareHandoff.bind(core.writes)
      const prepareSpy = vi
        .spyOn(core.writes, 'prepareHandoff')
        .mockImplementationOnce(async (...args) => {
          const prepared = await origPrepare(...args)
          await handoffGate.promise
          return prepared
        })

      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        user_message_uuids: [r7Id],
        message: {
          id: 'r7-msg-1',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'R7 absorbed and responding.' }],
        },
      } as unknown as SDKMessage)
      await vi.waitFor(() => expect(prepareSpy).toHaveBeenCalledOnce())
      const preToolHook = harness.getPreToolUseHook()!
      let hookResolved = false
      const hookPromise = preToolHook(
        { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'b.ts' } },
        'r7-tool-1',
        { signal: new AbortController().signal },
      ).then((res) => {
        hookResolved = true
        return res
      })
      await new Promise((r) => setTimeout(r, 25))
      expect(hookResolved).toBe(false)

      handoffGate.resolve()
      await hookPromise
      expect(hookResolved).toBe(true)
      await vi.waitFor(() => expect(repo.findRun(r7Id)?.status).toBe('running'))
      expect(repo.findRun(run2.id)?.nativeEffectsState).toBe('settled')
      expect(repo.findRun(run2.id)?.nativeEffectsReason).toBe('background_handed_off')
      expect(repo.queueState(sessionId).input).toBeNull()

      const msgs = repo.read(sessionId).messages
      const bgUpdateIdx = msgs.findIndex((m) => m.content.includes('Pre-successor wake update.'))
      const r7UserIdx = msgs.findIndex((m) => m.content.includes('Interrupt-free follow-up'))
      expect(bgUpdateIdx).toBeGreaterThanOrEqual(0)
      expect(r7UserIdx).toBeGreaterThan(bgUpdateIdx)

      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r7Id,
        user_message_uuids: [r7Id],
        result: 'R7 absorbed and responding.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r7Id)?.status).toBe('completed'))
      await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
    }

    // (b) awaiting_wake rollover cleanly starts R7 on the same persistent Query
    {
      const { repo, run2, harness, nativeSessionId, sendMsg } = await startLiveBackground(0)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      await new Promise((r) => setTimeout(r, 20))
      const sendRes = await sendMsg('Follow-up during awaiting_wake')
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      const r7Id = harness.receivedPrompts[2]!.uuid!
      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: nativeSessionId,
        user_message_uuids: [r7Id],
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        user_message_uuid: r7Id,
        message: {
          id: 'r7-await-msg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Awaiting wake rollover ok.' }],
        },
      } as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: r7Id,
        result: 'Awaiting wake rollover ok.',
      } as SDKMessage)
      await vi.waitFor(() => expect(repo.findRun(r7Id)?.status).toBe('completed'))
      expect(repo.findRun(run2.id)?.nativeEffectsReason).toBe('background_handed_off')
    }

    // (c) Pre-echo Stop recalls unconsumed R7 via cancelAsyncMessage back to paused with zero ghost Run
    {
      const { flow, repo, sessionId, run2, harness, nativeSessionId, sendMsg } =
        await startLiveBackground(0)
      harness.push({
        type: 'system',
        subtype: 'init',
        session_id: nativeSessionId,
        capabilities: ['interrupt_cancel_queued_v1'],
      } as unknown as SDKMessage)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'wake-cancel-msg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'wake-cancel-tool', name: 'Read', input: {} }],
        },
      } as SDKMessage)
      await new Promise((r) => setTimeout(r, 20))
      const sendRes = await sendMsg('Cancel me before echo')
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      const r7Id = harness.receivedPrompts[2]!.uuid!
      expect(repo.findRun(r7Id)).toBeUndefined()

      // Stop background work before Claude echoes R7 -> cancelAsyncMessage(R7) recalls R7 back to paused!
      const stopTarget = {
        runId: run2.id,
        nativeSessionId: nativeSessionId!,
        bindingGeneration: run2.bindingGeneration ?? 1,
        executorId: run2.executorId!,
      }
      const stopRes = flow.stop({ sessionId, background: stopTarget })
      expect(stopRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.cancelAsyncMessage).toHaveBeenCalledWith(r7Id))
      harness.push({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: nativeSessionId,
        result: 'Interrupted',
      } as unknown as SDKMessage)
      await vi.waitFor(() => expect(repo.queueState(sessionId).input?.state).toBe('paused'))
      expect(repo.findRun(r7Id)).toBeUndefined()
    }
  })

  it('M5/M6B Stage 2 Review Findings 1-4 guards: fail-closes consumed pre-attach errors without leaking leases, dispatches zero-text live background queue, and closes post-attach Stop & root-output fences', async () => {
    // Finding 3 guard: zero-foreground-text persistent Claude Lead run in live background_active
    // auto-dispatches a queued Lead message instead of pausing as paused_execution_incomplete.
    {
      const {
        db,
        coreObj: core,
        sessionId,
        run1,
        harness,
        nativeSessionId,
        sendMsg,
      } = await startParkedSession(0)
      const repo = db.conversationRepository
      const send2 = await sendMsg('Start silent background job')
      expect(send2.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(2))
      const run2 = repo.latestAgentRun(sessionId, 'claude', undefined, LEAD_ROLE_ID)!
      expect(run2.id).not.toBe(run1.id)

      // Queue a follow-up while run2 is still foreground running.
      const queuedSend = await sendMsg('Follow-up after silent background launch')
      expect(queuedSend.ok).toBe(true)
      expect(repo.readReceivedInput(sessionId)?.content).toBe(
        'Follow-up after silent background launch',
      )

      // Complete run2 with ONLY a background task and empty foreground text (zero complete assistant response).
      harness.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-silent-1',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
        result: '',
      } as SDKMessage)

      // Queued message must auto-dispatch over live background_active (NOT pause as paused_execution_incomplete).
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      expect(harness.spawnCount()).toBe(1)
      const run3 = repo.latestAgentRun(sessionId, 'claude', undefined, LEAD_ROLE_ID)!
      expect(run3.id).not.toBe(run2.id)
      expect(repo.queueState(sessionId).input).toBeNull()
      harness.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: nativeSessionId,
        user_message_uuid: run3.id,
        result: 'Answered after silent background launch.',
      } as SDKMessage)
      await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
    }

    // Finding 1 guard: consumed post-terminal successor failing before adapter.run() closes
    // unattached successor, records nativeEffectsState='unknown' (never 'not_dispatched' or 'pending'),
    // and leaves zero leaked workspace write leases.
    {
      const { core, adapter, repo, run2, harness, nativeSessionId, sendMsg } =
        await startLiveBackground(0)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'wake-preattach-msg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'wake-preattach-tool', name: 'Read', input: {} }],
        },
      } as SDKMessage)
      await new Promise((r) => setTimeout(r, 20))

      const closeSpy = vi.spyOn(adapter, 'closeUnattachedSuccessor')
      const freshnessSpy = vi
        .spyOn(core.freshness, 'prepare')
        .mockRejectedValueOnce(new Error('Injected pre-attach freshness failure'))
      try {
        const sendRes = await sendMsg('Trigger pre-attach failure after echo')
        expect(sendRes.ok).toBe(true)
        await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
        const r7Id = harness.receivedPrompts[2]!.uuid!

        harness.push({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          user_message_uuids: [r7Id],
          message: {
            id: 'r7-preattach-echo',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'Consumed before attach failure.' }],
          },
        } as unknown as SDKMessage)

        await vi.waitFor(() => expect(repo.findRun(r7Id)?.nativeEffectsState).toBe('unknown'))
        expect(closeSpy).toHaveBeenCalledWith(r7Id)
        expect(repo.findRun(r7Id)?.nativeEffectsReason).toBe('successor_attach_failed')
        await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
      } finally {
        freshnessSpy.mockRestore()
        closeSpy.mockRestore()
      }
    }

    // Finding 4 guard: when cancelAsyncMessage returns false (CLI won the race), Stop triggers
    // before live.successor clears & startEvent yields: a PreToolUse waiting on the handoff fence
    // is denied via ready.resolve(false), and R7 is immediately interrupted via stopAfterAttach().
    {
      const { core, flow, repo, sessionId, run2, harness, nativeSessionId, sendMsg } =
        await startLiveBackground(0)
      harness.cancelAsyncMessage.mockResolvedValueOnce(false)
      harness.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-live-1',
        status: 'completed',
        session_id: nativeSessionId,
        user_message_uuid: run2.id,
      } as unknown as SDKMessage)
      harness.push({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: nativeSessionId,
        parent_tool_use_id: null,
        message: {
          id: 'wake-race-msg',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'wake-race-tool', name: 'Read', input: {} }],
        },
      } as SDKMessage)
      await new Promise((r) => setTimeout(r, 20))
      const sendRes = await sendMsg('Race with CLI consumption')
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(harness.receivedPrompts).toHaveLength(3))
      const r7Id = harness.receivedPrompts[2]!.uuid!

      const handoffGate = Promise.withResolvers<void>()
      const origPrepare = core.writes.prepareHandoff.bind(core.writes)
      const prepareSpy = vi
        .spyOn(core.writes, 'prepareHandoff')
        .mockImplementationOnce(async (...args) => {
          const prepared = await origPrepare(...args)
          await handoffGate.promise
          return prepared
        })
      try {
        const stopTarget = {
          runId: run2.id,
          nativeSessionId: nativeSessionId!,
          bindingGeneration: run2.bindingGeneration ?? 1,
          executorId: run2.executorId!,
        }
        expect(flow.stop({ sessionId, background: stopTarget }).ok).toBe(true)
        await vi.waitFor(() => expect(harness.cancelAsyncMessage).toHaveBeenCalledWith(r7Id))

        // CLI echoes R7 after cancelAsyncMessage returned false.
        harness.push({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          user_message_uuids: [r7Id],
          message: {
            id: 'r7-race-echo',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'CLI won the race.' }],
          },
        } as unknown as SDKMessage)
        await vi.waitFor(() => expect(prepareSpy).toHaveBeenCalledOnce())

        // PreToolUse arrives while handoff is in flight under stopRequested -> must be denied when fence resolves false.
        const preToolHook = harness.getPreToolUseHook()!
        const hookPromise = preToolHook(
          { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'c.ts' } },
          'r7-race-tool',
          { signal: new AbortController().signal },
        )
        handoffGate.resolve()
        const hookResult = await hookPromise
        expect(hookResult).toMatchObject({
          hookSpecificOutput: { permissionDecision: 'deny' },
        })
        await vi.waitFor(() => expect(repo.findRun(r7Id)?.status).toBe('interrupted'))
        expect(harness.interrupt).toHaveBeenCalled()
      } finally {
        handoffGate.resolve()
        prepareSpy.mockRestore()
      }
    }
  })
})
