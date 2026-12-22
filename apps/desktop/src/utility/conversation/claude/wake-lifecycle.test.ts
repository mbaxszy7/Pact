/* oxlint-disable typescript/no-unsafe-type-assertion, vitest/require-mock-type-parameters -- Protocol stubs intentionally supply only fields consumed by the adapter. */
import type { query as sdkQuery, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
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
import { ClaudeAgentAdapter } from '../claude-agent-adapter'
import { Conversation } from '../conversation'
import { writeChunkedConversationInput } from '../conversation-types'
import { resetClaudeInChromeExtensionCacheForTests } from './chrome-default'
import {
  CLAUDE_IDLE_SESSION_TTL_MS,
  ClaudeLiveSession,
  decideClaudeSessionTransition,
  type ClaudeSessionReuseSignature,
} from './live-session'
import { promptMessages } from './permissions-and-settings'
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

  async function startParkedSession(ordinaryAdvisors = 0, readOnlyBackground = false) {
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
        lead: { agentId: 'claude', model: 'claude-sonnet-5-5', effort: null },
        roles: [defaultBuiltInAdvisorRole(ordinaryAdvisors ? 'claude' : 'codex')],
      },
    )
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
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
      const otherId = randomUUID()
      db.sessionRepository.create(
        { id: otherId, projectId, title: 'Checkout writer', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      otherLease = coreObj.writes.reserveSend(otherId, 'write', false)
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

  async function startLiveBackground(ordinaryAdvisors = 0) {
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
    } = await startParkedSession(ordinaryAdvisors)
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
      expect(core.writes.occupied(sessionId)).toBe(false)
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
    await vi.waitFor(() => expect(children).toHaveLength(6), { timeout: 3000 })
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
      await vi.waitFor(() => expect(children).toHaveLength(end), { timeout: 3000 })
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
  }, 12000)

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
    expect(run3.turnWriteAccess).toBe('read_only')
    expect(db.conversationRepository.writes.owner(run2.id)?.effectRunId).toBe(run3.id)
    const denied = await harness.getPreToolUseHook()!(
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
    expect(denied).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })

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

  it('384f0aa3 queues Send behind a queued_on_turn wake delegation and projects the same decision', async () => {
    const { core, repo, sessionId, stageDelegation, sendMsg, harness } = await startLiveBackground()
    expect(core.gate.canProjectImmediateSendWithLiveBackground(sessionId)).toBe(true)
    stageDelegation()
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

  it('falls back before reserving preparation when a delegation arrives at enqueue', async () => {
    const { core, repo, sessionId, stageDelegation, sendMsg } = await startLiveBackground()
    const enqueue = core.sendAndSteer.enqueueSend.bind(core.sendAndSteer)
    const prepare = vi.spyOn(core, 'prepareSession')
    vi.spyOn(core.sendAndSteer, 'enqueueSend').mockImplementationOnce((...args) => {
      expect(args[1].expectedBackgroundHandoff).toBeDefined()
      stageDelegation()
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
      const { core, flow, repo, sessionId, stageDelegation, run1, run2, harness } =
        await startLiveBackground()
      const collect = core.collectHandoff.bind(core)
      const preparation = vi
        .spyOn(core, 'collectHandoff')
        .mockImplementationOnce(async (...args) => {
          const context = await collect(...args)
          if (race === 'delegation') stageDelegation()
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
    const { core, flow, repo, sessionId, stageDelegation, run2, adapter } =
      await startLiveBackground()
    // The wake still owns the Query during staging. Its release and cancellation coalesce.
    const wake = vi.spyOn(adapter, 'isBackgroundWakeRunning').mockReturnValue(true)
    const listener = vi.fn<Parameters<Conversation['subscribe']>[0]>()
    const unsubscribe = flow.subscribe(listener)
    try {
      stageDelegation()
      core.publish(repo.metadataPatch(sessionId))
      expect(
        listener.mock.calls[0]?.[0].sessionIssues?.agents.find((item) => item.runId === run2.id)
          ?.reasonKey,
      ).toBe('conversation.background.strip_hint_queued')
      listener.mockClear()
      core.delegations.onRunSettled(run2)
      await Promise.all(core.delegations.preparationCompletionsForSession(sessionId))
      expect(listener).not.toHaveBeenCalled()
      expect(repo.listDelegationsForParentRun(run2.id)[0]?.status).toBe('queued_on_turn')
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
    const { core, repo, sessionId, stageDelegation, run2 } = await startLiveBackground()
    const diagnostic = vi.spyOn(utilityLog, 'recordDiagnostic')
    try {
      stageDelegation()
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
})
