import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { randomUUID } from 'node:crypto'
/* oxlint-disable typescript/no-unsafe-type-assertion -- The fake process is a deliberately minimal protocol boundary stub. */
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { NativeCheckOperation } from './native-check-operation'

const nativeLaunch = vi.hoisted(() => ({
  spawn: vi.fn<typeof import('node:child_process').spawn>(),
  waitForHelpers: undefined as
    | ((child: ChildProcessWithoutNullStreams) => Promise<void>)
    | undefined,
}))
const parserWorker = vi.hoisted(() => ({ path: '' }))
vi.mock('node:worker_threads', async (original) => {
  const actual = await original<typeof import('node:worker_threads')>()
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(
        filename: ConstructorParameters<typeof actual.Worker>[0],
        options?: ConstructorParameters<typeof actual.Worker>[1],
      ) {
        super(
          String(filename).endsWith('native-json-parser-worker.js') ? parserWorker.path : filename,
          options,
        )
      }
    },
  }
})
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: nativeLaunch.spawn,
}))
// These protocol actors have no OS PID/group. Real Adapter tree release is
// exercised through production spawn in codex-process-tree.test.ts.
vi.mock('../owned-process-group', () => ({
  OwnedProcessGroup: class {
    private child: ChildProcessWithoutNullStreams | undefined
    spawn(command: string, args: string[], options: object): ChildProcessWithoutNullStreams {
      this.child = nativeLaunch.spawn(command, args, {
        ...options,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      }) as ChildProcessWithoutNullStreams
      return this.child
    }
    async close(): Promise<void> {
      const child = this.child
      if (!child) return
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve())
          child.kill()
        })
      }
      await nativeLaunch.waitForHelpers?.(child)
    }
  },
}))

import type {
  NormalizedAgentEvent,
  NativeProbeResult,
  CollaborationRetainedPlan,
} from '@pact/contracts'

import {
  createRunStopAbortReason,
  type AgentNativeInputProbeInput,
  type AgentRunInput,
  type AgentSteerInput,
} from '@pact/agent-runtime'

import {
  CODEX_TURN_ACCEPT_TIMEOUT_MS,
  CODEX_THREAD_RPC_TIMEOUT_MS,
  CODEX_TITLE_TIMEOUT_MS,
  CodexAgentAdapter,
  acceptsCodexReroute,
  resolveCodexThreadConfiguration,
  resolveLoadedCodexConfiguration,
} from './codex-agent-adapter.js'
import { CODEX_MAX_FRAME_BYTES } from './codex-app-server-connection.js'
import { codexProcessEnvironment } from './codex-process-environment.js'
import {
  CodexConnectionManager,
  resetCodexFeatureProbeCacheForTests,
} from './codex/connection-and-settings'
import { codexConnectionCapabilities } from './codex/connection-capabilities'
import {
  CODEX_FEATURE_PROBE_EXIT_MS,
  CODEX_FEATURE_PROBE_RETRY_DELAY_MS,
  CODEX_FEATURE_PROBE_TIMEOUT_MS,
  WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
  cleanTitle,
} from './codex/types'
import { phase1ReplyInput, planRunInput } from './collaboration-fixture.test-support.js'
import { nativeWorkerFixture } from './native-workers-fixture.test-support.js'
import { planRevisionFixture } from './plan-revision-fixture.test-support.js'

describe('owned Codex loopback environment', () => {
  it('adds only local hosts while preserving external proxy configuration and its source', () => {
    const source = Object.freeze({
      HTTP_PROXY: 'http://proxy.invalid:8080',
      HTTPS_PROXY: 'http://secure-proxy.invalid:8080',
      SOURCE_MARKER: 'retained',
    })
    const environment = codexProcessEnvironment('/owned/native', source, 'darwin')
    expect(environment).toEqual({
      ...source,
      CODEX_HOME: '/owned/native',
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'pact',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    })
    expect(source).not.toHaveProperty('NO_PROXY')
  })
  it.each(['NO_PROXY', 'no_proxy'] as const)(
    'preserves a single %s value for both Unix spellings',
    (key) => {
      const source = Object.freeze({ [key]: ' internal.invalid ,127.0.0.1' })
      const environment = codexProcessEnvironment(undefined, source, 'darwin')
      expect(environment.NO_PROXY).toBe(' internal.invalid ,127.0.0.1,localhost')
      expect(environment.no_proxy).toBe(environment.NO_PROXY)
      expect(source[key]).toBe(' internal.invalid ,127.0.0.1')
    },
  )
  it('preserves distinct Unix values without union and does not duplicate existing hosts', () => {
    const source = Object.freeze({
      NO_PROXY: 'upper.invalid, LOCALHOST ',
      no_proxy: 'lower.invalid,127.0.0.1',
    })
    const environment = codexProcessEnvironment(undefined, source, 'darwin')
    expect(environment.NO_PROXY).toBe('upper.invalid, LOCALHOST ,127.0.0.1')
    expect(environment.no_proxy).toBe('lower.invalid,127.0.0.1,localhost')
    expect(codexProcessEnvironment(undefined, environment, 'darwin')).toEqual(environment)
  })
  it('retains the effective mixed-case Windows value and emits one native variable', () => {
    expect(
      codexProcessEnvironment(undefined, { No_Proxy: 'mixed.invalid' }, 'win32').NO_PROXY,
    ).toBe('mixed.invalid,127.0.0.1,localhost')
    const environment = codexProcessEnvironment(
      undefined,
      {
        NO_PROXY: 'first.invalid',
        No_Proxy: 'shadowed.invalid',
        no_proxy: 'also-shadowed.invalid',
      },
      'win32',
    )
    expect(environment.NO_PROXY).toBe('first.invalid,127.0.0.1,localhost')
    expect(Object.keys(environment).filter((key) => key.toUpperCase() === 'NO_PROXY')).toEqual([
      'NO_PROXY',
    ])
    // Node deduplicates Windows key spellings before dropping undefined values.
    expect(
      codexProcessEnvironment(
        undefined,
        { NO_PROXY: undefined, no_proxy: 'shadowed.invalid' },
        'win32',
      ).NO_PROXY,
    ).toBe('127.0.0.1,localhost')
  })
  it('fails before launch instead of truncating exclusions at byte or item capacity', () => {
    const allowed = 'a'.repeat(8192 - ',127.0.0.1,localhost'.length)
    expect(
      Buffer.byteLength(
        codexProcessEnvironment(undefined, { NO_PROXY: allowed }, 'darwin').NO_PROXY!,
      ),
    ).toBe(8192)
    expect(() => codexProcessEnvironment(undefined, { NO_PROXY: allowed + 'a' }, 'darwin')).toThrow(
      /capacity/u,
    )
    expect(
      codexProcessEnvironment(
        undefined,
        { NO_PROXY: Array.from({ length: 254 }, () => 'a').join(',') },
        'darwin',
      ).NO_PROXY?.split(','),
    ).toHaveLength(256)
    expect(() =>
      codexProcessEnvironment(
        undefined,
        { NO_PROXY: Array.from({ length: 255 }, () => 'a').join(',') },
        'darwin',
      ),
    ).toThrow(/capacity/u)
    expect(() =>
      codexProcessEnvironment(undefined, { NO_PROXY: 'a'.repeat(8193) }, 'darwin'),
    ).toThrow(/8 KiB/u)
    expect(() => codexProcessEnvironment(undefined, { NO_PROXY: 'bad\0entry' }, 'darwin')).toThrow(
      /Invalid/u,
    )
  })
})

let workerFixture: Awaited<ReturnType<typeof nativeWorkerFixture>>
beforeAll(async () => {
  workerFixture = await nativeWorkerFixture(['native-json-parser-worker'])
  parserWorker.path = workerFixture.paths['native-json-parser-worker']!
}, 20_000)
afterAll(async () => {
  await workerFixture?.dispose()
})
import { NATIVE_OWNER_WORKING_BYTES } from './native-working-memory.js'

const nativeHomes: string[] = []

it.each([
  'needs_user_first',
  'processed_first',
  'failed_tool',
  'foreign_root',
  'wrong_receipt',
  'uncompleted',
] as const)(
  'passes raw successful Codex input observations from the exact root (%s)',
  async (mode) => {
    const input = phase1ReplyInput('codex')
    const questions = [
      {
        prompt: 'Which cancellation scope should apply?',
        selection: 'single' as const,
        options: [{ label: 'Current request' }, { label: 'All pending requests' }],
      },
    ]
    const record =
      vi.fn<
        NonNullable<
          NonNullable<NonNullable<AgentRunInput['host']>['workflow']>['recordInputResult']
        >
      >()
    const calls = Promise.withResolvers<void>()
    const evidence =
      vi.fn<
        NonNullable<
          NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordNativeEvidence']
        >
      >()
    let url = '',
      server = ''
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') {
        const config = Reflect.get(Reflect.get(request, 'params'), 'config') as object
        const [key, value] = Object.entries(config).find(([name]) =>
          name.startsWith('mcp_servers.'),
        )!
        server = key.slice('mcp_servers.'.length)
        url = Reflect.get(value, 'url') as string
        respond({ id, result: { thread: { id: 'revision-thread' } } })
      } else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'revision-turn' } } })
        const call = async (outcome: 'processed' | 'needs_user') => {
          const needsUser = outcome === 'needs_user'
          const args = needsUser ? { outcome, questions } : { outcome }
          const rpc = (await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', connection: 'close' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'submit_input_result', arguments: args },
            }),
          }).then((response) => response.json())) as object
          const result = Reflect.get(rpc, 'result') as object
          if (Reflect.get(result, 'isError') !== false)
            throw Error('MCP rejected the input result.')
          if (needsUser && mode === 'failed_tool') Reflect.set(result, 'isError', true)
          if (needsUser && mode === 'wrong_receipt')
            Reflect.set(
              Reflect.get(Reflect.get(result, 'structuredContent'), 'pactInputResult'),
              'receipt',
              'foreign-receipt',
            )
          notify({
            method: needsUser && mode === 'uncompleted' ? 'item/started' : 'item/completed',
            params: {
              threadId: needsUser && mode === 'foreign_root' ? 'foreign-thread' : 'revision-thread',
              turnId: 'revision-turn',
              item: {
                id: outcome,
                type: 'mcpToolCall',
                server,
                tool: 'submit_input_result',
                arguments: args,
                status: 'completed',
                error: null,
                result,
              },
            },
          })
        }
        void (async () => {
          try {
            if (mode === 'processed_first') {
              await call('processed')
              await call('needs_user')
            } else {
              await call('needs_user')
              await call('processed')
            }
            calls.resolve()
          } catch (error) {
            calls.reject(error)
          } finally {
            notify({
              method: 'item/completed',
              params: {
                threadId: 'revision-thread',
                turnId: 'revision-turn',
                item: { id: 'answer', type: 'agentMessage', text: 'The scope was checked.' },
              },
            })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'revision-thread',
                turn: { id: 'revision-turn', status: 'completed' },
              },
            })
          }
        })()
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await collectRun(adapter, {
        ...input,
        host: {
          ...input.host,
          lifecycle: {
            ...input.host?.lifecycle,
            recordNativeEvidence: evidence,
          },
          workflow: {
            ...input.host?.workflow,
            recordInputResult: record,
          },
        },
      })
      await calls.promise
      expect(record.mock.calls.map(([result]) => result.outcome)).toEqual(
        mode === 'needs_user_first'
          ? ['needs_user', 'processed']
          : mode === 'processed_first'
            ? ['processed', 'needs_user']
            : ['processed'],
      )
      const ending = evidence.mock.calls.findLast(([event]) => event.kind === 'ended')?.[0]
      expect(ending?.kind === 'ended' && ending.output?.inputResult?.outcome).toBe(
        mode === 'processed_first' || mode === 'needs_user_first' ? 'incomplete' : 'processed',
      )
    } finally {
      await adapter.dispose()
    }
  },
)

it.each([
  'valid',
  'duplicate',
  'held-hook',
  'save-failure',
  'foreign-root',
  'wrong-receipt',
  'failed-tool',
  'failed-result',
  'nonempty-input',
  'plan-before',
  'plan-after',
  'pending-plan-after',
  'plain-text',
  'interrupted',
] as const)(
  'authenticates Codex frozen-plan retention at the native tool boundary: %s',
  async (mode) => {
    const input = planRunInput('codex')
    const workflow = input.promptEnvelope.collaboration!
    const authorization = input.promptEnvelope.collaborationAuthorization!
    const reference = {
      version: 2,
      sourceRunId: randomUUID(),
      sourceMessageId: randomUUID(),
      document: { id: randomUUID(), sha256: 'a'.repeat(64), bytes: 4, chars: 4 },
    }
    workflow.stage = authorization.stage = 'reply'
    workflow.inputSequence = authorization.inputSequence = 1
    workflow.planReference = authorization.planReference = reference
    workflow.planVersion = 2
    const retained: CollaborationRetainedPlan[] = []
    const evidence: NativeProbeResult[] = []
    let invalidated = 0,
      peerUrl = '',
      peerServer = ''
    let completeHook: (() => void) | undefined
    const effects: string[] = []
    const order: string[] = []
    const protocol = Promise.withResolvers<void>()
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') {
        const config = Reflect.get(Reflect.get(request, 'params'), 'config') as object
        const [key, value] = Object.entries(config).find(([name]) =>
          name.startsWith('mcp_servers.'),
        )!
        peerServer = key.slice('mcp_servers.'.length)
        peerUrl = Reflect.get(value, 'url') as string
        respond({ id, result: { thread: { id: 'retention-thread' } } })
      } else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'retention-turn' } } })
        const emit = (
          item: object,
          eventMethod = 'item/completed',
          threadId = 'retention-thread',
        ) => notify({ method: eventMethod, params: { threadId, turnId: 'retention-turn', item } })
        void (async () => {
          try {
            if (mode === 'plan-before') emit({ id: 'new-plan', type: 'plan', text: 'Changed plan' })
            if (mode !== 'plain-text') {
              const args = mode === 'nonempty-input' ? { version: 2 } : {}
              const rpc = (await fetch(peerUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json', connection: 'close' },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/call',
                  params: { name: 'retain_current_plan', arguments: args },
                }),
              }).then((response) => response.json())) as object
              const result = Reflect.get(rpc, 'result') as object
              if (mode === 'wrong-receipt')
                Reflect.set(
                  Reflect.get(Reflect.get(result, 'structuredContent'), 'pactPlanRetention'),
                  'receipt',
                  'foreign-receipt',
                )
              if (mode === 'failed-result') Reflect.set(result, 'isError', true)
              const item = {
                id: 'retain-call',
                type: 'mcpToolCall',
                server: peerServer,
                tool: 'retain_current_plan',
                arguments: args,
                status: mode === 'failed-tool' ? 'failed' : 'completed',
                result,
                error: mode === 'failed-tool' ? { message: 'failed' } : null,
              }
              emit(
                item,
                'item/completed',
                mode === 'foreign-root' ? 'other-thread' : 'retention-thread',
              )
              if (mode === 'duplicate') emit(item)
              if (mode === 'plan-after' || mode === 'pending-plan-after') {
                emit({ id: 'new-plan', type: 'plan', text: '' }, 'item/started')
                if (mode === 'plan-after')
                  emit({ id: 'new-plan', type: 'plan', text: 'Changed plan' })
              }
            }
            emit({ id: 'answer', type: 'agentMessage', text: 'The current plan is unchanged.' })
            if (mode === 'held-hook') {
              const hook = (hookMethod: string, status: string) =>
                notify({
                  method: hookMethod,
                  params: {
                    threadId: 'retention-thread',
                    turnId: 'retention-turn',
                    run: { id: 'retention-hook', status },
                  },
                })
              hook('hook/started', 'running')
              completeHook = () => hook('hook/completed', 'completed')
            }
            protocol.resolve()
          } catch (error) {
            protocol.reject(error)
          } finally {
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'retention-thread',
                turn: {
                  id: 'retention-turn',
                  status: mode === 'interrupted' ? 'interrupted' : 'completed',
                },
              },
            })
          }
        })()
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await collectRun(adapter, {
        ...input,
        host: {
          ...input.host,
          lifecycle: {
            ...input.host?.lifecycle,
            recordNativeEvidence: (value) => evidence.push(value),
          },
          effects: {
            ...input.host?.effects,
            reportNativeEffects: (report) => {
              effects.push(report.state)
              if (report.state === 'settled') order.push('settled')
            },
          },
          workflow: {
            ...input.host?.workflow,
            recordPlanRetained: (candidate) => {
              if (mode === 'save-failure') throw new Error('Final confirmation write failed')
              order.push('confirmed')
              retained.push(candidate)
            },
            recordPlanUnavailable: () => {
              invalidated++
            },
          },
        },
      })
      await protocol.promise
      const held =
        mode === 'held-hook'
          ? {
              retained: [...retained],
              effectsSettled: effects.includes('settled'),
              active: adapter.hasActiveBackgroundWork(),
            }
          : undefined
      expect(held).toEqual(
        mode === 'held-hook' ? { retained: [], effectsSettled: false, active: true } : undefined,
      )
      completeHook?.()
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork()).toBe(false))
      const captured = ['valid', 'duplicate', 'held-hook'].includes(mode)
      expect(retained).toEqual(
        captured
          ? [
              {
                nativeId: 'retain-call',
                confirmation: 'native_root_settled_v1',
                sha256: reference.document.sha256,
                bytes: 4,
                chars: 4,
              },
            ]
          : [],
      )
      expect(order).toEqual(captured ? ['confirmed', 'settled'] : ['settled'])
      const terminal = evidence.findLast((value) => value.kind === 'ended')
      expect(terminal?.kind === 'ended' ? terminal.output?.retainedPlan : undefined).toEqual(
        undefined,
      )
      expect(invalidated).toBe(mode === 'plan-after' || mode === 'pending-plan-after' ? 1 : 0)
      expect(adapter.diagnostics().pendingRequests).toBe(0)
    } finally {
      await adapter.dispose()
    }
  },
)

it('does not settle an early retention after its invalidation write fails with an already sealed answer', async () => {
  const f = await planRevisionFixture()
  const clientMessageId = randomUUID(),
    bodyOwner = randomUUID()
  const drafts = f.repo.readPage({ scope: 'drafts', sessionId: f.sessionId })
  if (drafts.scope !== 'drafts') throw new Error('Missing drafts')
  const content = 'Recheck the unchanged current plan.'
  const body = f.repo.writeConversationInput(
    { type: 'begin', sessionId: f.sessionId, clientMessageId },
    bodyOwner,
  )
  f.repo.writeConversationInput(
    { type: 'append', sessionId: f.sessionId, inputId: body.inputId, offset: 0, text: content },
    bodyOwner,
  )
  f.repo.writeConversationInput(
    { type: 'seal', sessionId: f.sessionId, inputId: body.inputId },
    bodyOwner,
  )
  f.repo.receiveCollaborationInput(
    {
      sessionId: f.sessionId,
      clientMessageId,
      content,
      commentIds: [],
      expectedCommentsRevision: drafts.commentsRevision,
    },
    body.inputId,
    'codex',
    'immediate_safe_point',
    bodyOwner,
  )
  const received = f.repo.readReceivedInput(f.sessionId)!,
    task = f.repo.collaboration(f.sessionId)!
  const next = f.repo.workflowReply(task, 'codex')
  next.latestUserMessageId = received.id
  const admitted = f.repo.beginRun({
    sessionId: f.sessionId,
    clientMessageId: received.id,
    content: received.content,
    commentIds: [],
    expectedCommentsRevision: drafts.commentsRevision,
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
    preserveDraftComments: true,
    receivedInputId: received.id,
    expectedCollaborationRevision: task.revision,
    collaboration: next,
  })
  const run = admitted.run
  const frozen = f.repo.collaborationPromptState(f.repo.collaboration(f.sessionId)!)
  const authorization = f.repo.collaborationTurnAuthorization(run.id)!
  let url = '',
    server = '',
    outputFailed = false,
    invalidations = 0,
    retainedCandidates = 0
  const done = Promise.withResolvers<void>()
  let earlyRetainedCandidates: number | undefined
  const waitForAnswer = () =>
    vi.waitFor(() =>
      expect(
        f.repo
          .read(f.sessionId)
          .messages.some(
            (message) =>
              message.runId === run.id &&
              message.role === 'assistant' &&
              message.state === 'complete',
          ),
      ).toBe(true),
    )
  const waitForInvalidation = () => vi.waitFor(() => expect(invalidations).toBeGreaterThan(0))

  const child = fakeCodexProcess(
    (request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: `turn-${run.id}` } } })
        const emit = (item: object, methodName = 'item/completed') =>
          notify({
            method: methodName,
            params: { threadId: 'fixture-codex', turnId: `turn-${run.id}`, item },
          })
        void (async () => {
          try {
            emit({
              id: 'sealed-answer',
              type: 'agentMessage',
              text: 'The plan still meets the requirements.',
            })
            const rpc = (await fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', connection: 'close' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'retain_current_plan', arguments: {} },
              }),
            }).then((response) => response.json())) as object
            emit({
              id: 'retention',
              type: 'mcpToolCall',
              server,
              tool: 'retain_current_plan',
              arguments: {},
              status: 'completed',
              result: Reflect.get(rpc, 'result'),
              error: null,
            })
            notify({
              method: 'hook/started',
              params: {
                threadId: 'fixture-codex',
                turnId: `turn-${run.id}`,
                run: { id: 'held-hook', status: 'running' },
              },
            })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'fixture-codex',
                turn: { id: `turn-${run.id}`, status: 'completed' },
              },
            })
            await waitForAnswer()
            earlyRetainedCandidates = retainedCandidates
            emit({ id: 'later-plan', type: 'plan', text: '' }, 'item/started')
            await waitForInvalidation()
            notify({
              method: 'hook/completed',
              params: {
                threadId: 'fixture-codex',
                turnId: `turn-${run.id}`,
                run: { id: 'held-hook', status: 'completed' },
              },
            })
            done.resolve()
          } catch (error) {
            done.reject(error)
          } finally {
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'fixture-codex',
                turn: { id: `turn-${run.id}`, status: 'completed' },
              },
            })
          }
        })()
      }
    },
    (request, respond) => {
      if (Reflect.get(request, 'method') !== 'thread/resume') return false
      const config = Reflect.get(Reflect.get(request, 'params'), 'config') as object
      const [key, value] = Object.entries(config).find(([name]) => name.startsWith('mcp_servers.'))!
      server = key.slice('mcp_servers.'.length)
      url = Reflect.get(value, 'url') as string
      respond({
        id: Reflect.get(request, 'id'),
        result: { thread: { id: 'fixture-codex' }, model: 'gpt-test', reasoningEffort: 'medium' },
      })
      return true
    },
  )
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  try {
    const outcome = collectRun(
      adapter,
      {
        sessionId: f.sessionId,
        runId: run.id,
        cwd: '/fixture',
        nativeSessionId: 'fixture-codex',
        bindingGeneration: run.bindingGeneration ?? 1,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: f.sessionId,
          message: { id: run.userMessageId, content },
          comments: [],
          collaboration: frozen,
          collaborationAuthorization: authorization,
        },
        host: {
          lifecycle: {
            recordExecutor: (id) => {
              f.repo.recordExecutor(run.id, id)
            },
            recordDispatch: (phase, nativeSessionId, executorId) => {
              f.repo.recordDispatch(run.id, phase, nativeSessionId, executorId)
            },
            recordOutputFailure: () => {
              outputFailed = true
              f.repo.recordOutputFailure(run.id, {
                kind: 'protocol_error',
                message: 'Plan invalidation failed.',
              })
            },
            recordNativeEvidence: (evidence) => {
              const metadata =
                evidence.kind === 'ended'
                  ? {
                      kind: evidence.kind,
                      source: evidence.source,
                      identity: evidence.identity,
                      outcome: evidence.outcome,
                      ...(evidence.planUnavailable || evidence.output?.planUnavailable
                        ? { planUnavailable: true as const }
                        : {}),
                    }
                  : evidence
              f.repo.recordNativeEvidence(metadata, 'retry')
              if (!outputFailed && evidence.kind === 'ended' && evidence.output?.retainedPlan)
                f.repo.recordNativeEvidence(evidence, 'retry')
            },
          },
          effects: {
            reportNativeEffects: (report) => {
              f.repo.recordNativeEffects(run.id, report.state, report.reason)
              if (report.state === 'settled') f.repo.reconcileCompletedCollaboration(run.id)
            },
          },
          workflow: {
            recordPlanRetained: (plan) => {
              f.repo.recordWorkflowPlanRetained(run.id, plan)
              retainedCandidates++
            },
            recordPlanUnavailable: () => {
              invalidations++
              throw new Error('Unavailable candidate write failed')
            },
          },
        },
      },
      new AbortController().signal,
      (event) => {
        if (!outputFailed) f.repo.applyEvent(f.sessionId, run.id, event)
      },
    ).catch(() => undefined)
    await outcome
    await done.promise
    await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork()).toBe(false))
    f.repo.settleKnownNativeEnding(run.id)
    f.repo.reconcileCompletedCollaboration(run.id)
    expect(outputFailed).toBe(false)
    expect(retainedCandidates).toBe(0)
    expect(earlyRetainedCandidates).toBe(0)
    const current = f.repo.collaboration(f.sessionId)!
    const savedRun = f.repo.findRun(run.id)!
    expect(savedRun.nativeOutcome).toBe('completed')
    expect(savedRun.nativeEffectsState).toBe('settled')
    expect(
      f.repo
        .read(f.sessionId)
        .messages.find((message) => message.runId === run.id && message.role === 'assistant')
        ?.state,
    ).toBe('complete')
    expect(current.inputProcessing?.pending).toBeDefined()
    expect(current.planInputSequence).toBe(task.planInputSequence)
    expect(f.repo.workflowPlanSettled(run.id)).toBe(false)
  } finally {
    await adapter.dispose()
    f.db.close()
  }
})

it('preserves a 12 MiB native plan independently of natural text and ignores foreign roots', async () => {
  const plan = 'Plan evidence\n' + 'x'.repeat(12 * 1024 * 1024),
    input = planRunInput('codex'),
    methods: string[] = [],
    recorded: string[] = [],
    events: NormalizedAgentEvent[] = []
  const child = fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    methods.push(method)
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start') respond({ id, result: { thread: { id: 'large-thread' } } })
    else if (method === 'turn/start') {
      respond({ id, result: { turn: { id: 'large-turn' } } })
      notify({
        method: 'item/completed',
        params: {
          threadId: 'unrelated-thread',
          turnId: 'large-turn',
          item: {
            id: 'foreign',
            type: 'agentMessage',
            phase: 'final_answer',
            text: 'Wrong plan',
          },
        },
      })
      notify({
        method: 'item/completed',
        params: {
          threadId: 'large-thread',
          turnId: 'large-turn',
          item: { id: 'root-plan', type: 'plan', text: plan },
        },
      })
      notify({
        method: 'item/completed',
        params: {
          threadId: 'large-thread',
          turnId: 'large-turn',
          item: { id: 'natural', type: 'agentMessage', text: 'Plan ready.' },
        },
      })
      notify({
        method: 'turn/completed',
        params: { threadId: 'large-thread', turn: { id: 'large-turn', status: 'completed' } },
      })
    }
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  try {
    await collectRun(
      adapter,
      {
        ...input,
        host: {
          ...input.host,
          workflow: {
            ...input.host?.workflow,
            recordPlan: (value) => {
              expect(value).toEqual({ nativeId: 'root-plan', text: plan })
              recorded.push('plan')
            },
          },
        },
      },
      new AbortController().signal,
      (event) => events.push(event),
    )
    const results = events.filter((event) => event.type === 'collaboration.plan')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ nativeId: 'root-plan', text: plan })
    expect(
      events.filter((event) => event.type === 'text.completed').map((event) => event.text),
    ).toEqual(['Plan ready.'])
    expect(methods.filter((method) => method === 'turn/start')).toHaveLength(1)
    expect(adapter.diagnostics().pendingRequests).toBe(0)
    expect(recorded).toEqual(['plan'])
  } finally {
    await adapter.dispose()
  }
}, 10_000)

it('rejects missing native model configuration before submitting a planning Turn', async () => {
  const methods: string[] = []
  const child = fakeCodexProcess((request, respond) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    methods.push(method)
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start')
      respond({ id, result: { thread: { id: 'no-model' }, model: null } })
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  try {
    await expect(collectRun(adapter, planRunInput('codex'))).rejects.toMatchObject({
      kind: 'runtime_incompatible',
    })
    expect(methods).not.toContain('turn/start')
  } finally {
    await adapter.dispose()
  }
})

it('recovers native plan and natural answer without a Model Turn', async () => {
  const methods: string[] = [],
    plan = 'Unique cold plan.',
    answer = 'Natural argument.'
  const child = fakeCodexProcess((request, respond) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    methods.push(method)
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/read')
      respond({ id, result: { thread: { id: 'cold-thread', status: { type: 'idle' } } } })
    else if (method === 'thread/turns/list')
      respond({
        id,
        result: {
          data: [
            {
              id: 'cold-turn',
              status: 'completed',
              completedAt: 1000,
              startedAt: 900,
              durationMs: 100,
              error: null,
              itemsView: 'none',
              items: [],
            },
          ],
          nextCursor: null,
        },
      })
    else if (method === 'thread/items/list') {
      const cursor = Reflect.get(Reflect.get(request, 'params'), 'cursor')
      respond({
        id,
        result: {
          data: [
            {
              turnId: 'cold-turn',
              item: cursor
                ? { id: 'root-final', type: 'agentMessage', phase: 'final', text: answer }
                : { id: 'cold-plan', type: 'plan', text: plan },
            },
          ],
          nextCursor: cursor ? null : 'answer-page',
        },
      })
    }
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  try {
    const result = await adapter.probeNativeStatus(
      {
        sessionId: randomUUID(),
        agentId: 'codex',
        requestId: randomUUID(),
        runId: randomUUID(),
        nativeSessionId: 'cold-thread',
        nativeTurnId: 'cold-turn',
        bindingGeneration: 1,
        planSource: true,
        cwd: '/project',
        model: null,
        effort: null,
      },
      new AbortController().signal,
    )
    expect(result).toMatchObject({
      kind: 'ended',
      outcome: 'completed',
      output: {
        text: answer,
        completeness: 'complete',
        plan: { nativeId: 'cold-plan', text: plan },
      },
    })
    expect(methods).not.toContain('turn/start')
    expect(methods).not.toContain('thread/resume')
    expect(adapter.diagnostics().pendingRequests).toBe(0)
  } finally {
    await adapter.dispose()
  }
})

afterEach(async () => {
  vi.useRealTimers()
  nativeLaunch.spawn.mockReset()
  nativeLaunch.waitForHelpers = undefined
  vi.unstubAllEnvs()
  await Promise.all(
    nativeHomes.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('Codex foreground command cancellation ownership', () => {
  it.each(['late-completion', 'provisional-handle'] as const)(
    'terminates only the frozen current command despite %s and unrelated native terminals',
    async (mode) => {
      const f = foregroundCommandFixture({ mode })
      try {
        await f.ready()
        f.complete('already-completed')
        await vi.waitFor(() =>
          expect(
            f.events.some(
              (event) =>
                event.type === 'tool.completed' && event.toolCallId === 'already-completed',
            ),
          ).toBe(true),
        )
        f.controller.abort()
        await f.outcome
        expect(f.terminated).toEqual(['own-handle'])
        expect(f.methods.filter((method) => method === 'turn/interrupt')).toHaveLength(1)
        expect(f.pages).toEqual([undefined, '1', '2'])
        expect(f.listLimits).toEqual([1, 1, 1])
        expect(
          f.evidence.mock.calls.some(
            ([entry]) => entry.kind === 'ended' && entry.outcome === 'interrupted',
          ),
        ).toBe(true)
        await vi.waitFor(() => expect(f.adapter.hasActiveBackgroundWork()).toBe(false))
        expect(f.adapter.diagnostics().pendingRequests).toBe(0)
      } finally {
        await f.adapter.dispose()
      }
    },
  )
  it.each(['handle-mismatch', 'oversized-page', 'repeated-cursor', 'missing-handle'] as const)(
    'keeps uncertainty without a broader termination after %s',
    async (mode) => {
      const f = foregroundCommandFixture({ mode })
      try {
        await f.ready()
        f.controller.abort()
        await f.outcome
        expect(f.terminated).toEqual([])
        expect(f.adapter.hasActiveBackgroundWork()).toBe(true)
        expect(f.settled.mock.calls.some(([entry]) => entry.state === 'unknown')).toBe(true)
        expect(f.adapter.diagnostics().pendingRequests).toBe(0)
      } finally {
        await f.adapter.dispose()
      }
    },
  )
  it('never retries a lost termination ACK or uses that write as command completion', async () => {
    vi.useFakeTimers()
    const f = foregroundCommandFixture({ mode: 'lost-ack' })
    try {
      await vi.advanceTimersByTimeAsync(0)
      f.controller.abort()
      await vi.advanceTimersByTimeAsync(2001)
      await f.outcome
      expect(f.terminated).toEqual(['own-handle'])
      expect(f.adapter.hasActiveBackgroundWork()).toBe(true)
      expect(f.adapter.diagnostics().pendingRequests).toBe(0)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(f.terminated).toEqual(['own-handle'])
    } finally {
      const disposed = f.adapter.dispose()
      await vi.runAllTimersAsync()
      await disposed
    }
  })
  it('aborts discovery during disposal and sends no termination into a retired connection', async () => {
    const f = foregroundCommandFixture({ mode: 'silent-list' })
    try {
      await f.ready()
      f.controller.abort()
      await vi.waitFor(() => expect(f.pages).toHaveLength(1))
      await f.adapter.dispose()
      await f.outcome
      expect(f.terminated).toEqual([])
      expect(f.adapter.diagnostics().pendingRequests).toBe(0)
    } finally {
      await f.adapter.dispose()
    }
  })
  it('does not terminate work that completed or interacted with an old terminal before Stop', async () => {
    const f = foregroundCommandFixture({ mode: 'completed-before-stop' })
    try {
      await f.ready()
      f.complete('own-command')
      f.complete('already-completed')
      await vi.waitFor(() =>
        expect(
          f.events.some(
            (event) => event.type === 'tool.completed' && event.toolCallId === 'own-command',
          ),
        ).toBe(true),
      )
      f.controller.abort()
      await f.outcome
      expect(f.pages).toEqual([])
      expect(f.terminated).toEqual([])
    } finally {
      await f.adapter.dispose()
    }
  })
})

describe('Codex native launch capabilities', () => {
  it('applies and confirms readonly sandbox, preserves native tool config, reports only root results, and restores normal permission on the same Thread', async () => {
    let peerUrl = '',
      peerServer = '',
      turnCount = 0
    let policy: object = {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'dangerFullAccess' },
    }
    const policies: object[] = [],
      turns: object[] = [],
      configs: object[] = [],
      declinedPublications: unknown[] = []
    const report = {
      submission: 'plan_submission',
      inputResponses: [],
      outcome: 'complete',
      summary: 'Source inspected.',
      plan: 'An observable plan.',
      todoDeltas: [],
    }
    const child = fakeCodexProcess(
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id'),
          method = Reflect.get(request, 'method'),
          params = Reflect.get(request, 'params') as object
        if (method === 'initialize') respond({ id, result: {} })
        else if (method === 'thread/start') {
          const config = Reflect.get(params, 'config') as object
          configs.push(config)
          const [key, entry] = Object.entries(config).find(([name]) =>
            name.startsWith('mcp_servers.'),
          )!
          peerServer = key.slice('mcp_servers.'.length)
          peerUrl = Reflect.get(entry, 'url') as string
          respond({
            id,
            result: {
              thread: { id: 'readonly-thread' },
              ...policy,
              sandbox: Reflect.get(policy, 'sandboxPolicy'),
            },
          })
        } else if (method === 'turn/start') {
          turns.push(params)
          const turnId = `turn-${++turnCount}`
          respond({ id, result: { turn: { id: turnId } } })
          void (async () => {
            if (turnCount === 1) {
              const rpc = (await fetch(peerUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json', connection: 'close' },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/call',
                  params: { name: 'publish_collaboration_result', arguments: report },
                }),
              }).then((response) => response.json())) as object
              declinedPublications.push(Reflect.get(Reflect.get(rpc, 'result'), 'isError'))
              const item = {
                id: 'report-root',
                type: 'mcpToolCall',
                server: peerServer,
                tool: 'publish_collaboration_result',
                arguments: report,
                status: 'completed',
                result: Reflect.get(rpc, 'result'),
                error: null,
              }
              notify({
                method: 'item/completed',
                params: { threadId: 'unrelated-thread', turnId, item },
              })
              notify({
                method: 'item/completed',
                params: { threadId: 'readonly-thread', turnId, item },
              })
            }
            if (turnCount === 1)
              notify({
                method: 'item/completed',
                params: {
                  threadId: 'readonly-thread',
                  turnId,
                  item: {
                    id: 'final-root',
                    type: 'agentMessage',
                    phase: 'final_answer',
                    text: JSON.stringify({
                      version: 'pact-collaboration-envelope-v5',
                      answer: 'Source checked.',
                      result: report,
                    }),
                  },
                },
              })
            notify({
              method: 'turn/completed',
              params: { threadId: 'readonly-thread', turn: { id: turnId, status: 'completed' } },
            })
          })()
        }
      },
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id'),
          method = Reflect.get(request, 'method'),
          params = Reflect.get(request, 'params') as object
        if (method === 'thread/settings/update') {
          policy = {
            approvalPolicy: Reflect.get(params, 'approvalPolicy'),
            approvalsReviewer: Reflect.get(params, 'approvalsReviewer'),
            sandboxPolicy: Reflect.get(params, 'sandboxPolicy'),
          }
          policies.push(policy)
          respond({ id, result: {} })
          notify({
            method: 'thread/settings/updated',
            params: { threadId: 'readonly-thread', threadSettings: policy },
          })
          return true
        }
        if (method === 'thread/resume') {
          configs.push(Reflect.get(params, 'config') as object)
          respond({
            id,
            result: {
              thread: { id: 'readonly-thread' },
              ...policy,
              sandbox: Reflect.get(policy, 'sandboxPolicy'),
            },
          })
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const input = planRunInput('codex')
    try {
      const first: NormalizedAgentEvent[] = []
      await collectRun(adapter, input, new AbortController().signal, (event) => first.push(event))
      expect(first.filter((event) => event.type === 'collaboration.plan')).toHaveLength(0)
      expect(first.filter((event) => event.type === 'text.completed')).toEqual([
        expect.objectContaining({
          text: JSON.stringify({
            version: 'pact-collaboration-envelope-v5',
            answer: 'Source checked.',
            result: report,
          }),
        }),
      ])
      expect(declinedPublications).toEqual([true])
      expect(policies[0]).toEqual({
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      })
      expect(turns[0]).toMatchObject({
        sandboxPolicy: { type: 'readOnly' },
        approvalPolicy: 'never',
      })
      expect(Reflect.get(turns[0]!, 'collaborationMode')).toEqual({
        mode: 'plan',
        settings: { model: 'gpt-test', reasoning_effort: 'medium', developer_instructions: null },
      })
      const firstTurn = turns[0],
        firstConfig = configs[0]
      if (!firstTurn || !firstConfig) throw new Error('No admitted native Turn.')
      expect(Reflect.get(firstTurn, 'permissions')).toBeUndefined()
      expect(Object.keys(firstConfig)).toEqual([`mcp_servers.${peerServer}`])
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork()).toBe(false))
      const { collaboration: _workflow, ...ordinaryPrompt } = input.promptEnvelope
      await collectRun(adapter, {
        ...input,
        runId: randomUUID(),
        nativeSessionId: 'readonly-thread',
        promptEnvelope: {
          ...ordinaryPrompt,
          message: { id: randomUUID(), content: 'Ordinary task' },
        },
      })
      expect(policies.at(-1)).toEqual({
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'dangerFullAccess' },
      })
      expect(turns).toHaveLength(2)
      expect(turns.every((turn) => Reflect.get(turn, 'threadId') === 'readonly-thread')).toBe(true)
      expect(adapter.diagnostics().pendingRequests).toBe(0)
    } finally {
      await adapter.dispose()
    }
  })
  it.each([
    [
      'host enabled',
      'code_mode_host stable true\ncode_mode_interrupt under development false\n',
      ['--enable', 'code_mode_interrupt', 'app-server'],
    ],
    ['older CLI', 'shell_tool stable true\n', ['app-server']],
    ['host disabled', 'code_mode_host stable false\n', ['app-server']],
    [
      '152-row inventory',
      `${Array.from({ length: 150 }, (_value, index) => `other_${index} stable false\n`).join('')}code_mode_host stable true\ncode_mode_interrupt under development false\n`,
      ['--enable', 'code_mode_interrupt', 'app-server'],
    ],
  ] as const)(
    'uses process-scoped launch arguments for %s and preserves its environment',
    async (_name, inventory, args) => {
      vi.stubEnv('PACT_LAUNCH_WITNESS', 'untouched')
      vi.stubEnv('CODEX_HOME', '/original/codex')
      vi.stubEnv('CODEX_INTERNAL_ORIGINATOR_OVERRIDE', 'Codex Desktop')
      const child = completedCapabilityActor()
      nativeLaunch.spawn
        .mockImplementationOnce(() => featureProcess(inventory))
        .mockImplementationOnce(() => child)
      const adapter = new CodexAgentAdapter('/owned/codex', undefined, {
        storageRoot: '/owned/native',
      })
      try {
        await collectRun(adapter)
        expect(nativeLaunch.spawn).toHaveBeenCalledTimes(2)
        expect(nativeLaunch.spawn.mock.calls.map((call) => call[1])).toEqual([
          ['features', 'list'],
          args,
        ])
        const probeOptions = nativeLaunch.spawn.mock.calls[0]![2]
        expect(nativeLaunch.spawn.mock.calls[1]![2]).toMatchObject({
          ...probeOptions,
          detached: process.platform !== 'win32',
        })
        expect(nativeLaunch.spawn.mock.calls[1]![2].env).toBe(probeOptions.env)
        expect(probeOptions).toMatchObject({
          cwd: '/project',
          shell: false,
          windowsHide: true,
          env: {
            CODEX_HOME: resolvePath('/owned/native'),
            CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'pact',
            PACT_LAUNCH_WITNESS: 'untouched',
          },
        })
        expect(process.env['CODEX_HOME']).toBe('/original/codex')
        expect(process.env['CODEX_INTERNAL_ORIGINATOR_OVERRIDE']).toBe('Codex Desktop')
        expect(process.env['PACT_LAUNCH_WITNESS']).toBe('untouched')
      } finally {
        await adapter.dispose()
      }
    },
  )

  it.each([
    ['missing interruption', 'code_mode_host stable true\n'],
    ['removed interruption', 'code_mode_host stable true\ncode_mode_interrupt removed false\n'],
    [
      'duplicate host',
      'code_mode_host stable true\ncode_mode_host stable false\ncode_mode_interrupt under development false\n',
    ],
    [
      'duplicate interruption',
      'code_mode_host stable true\ncode_mode_interrupt stable true\ncode_mode_interrupt stable false\n',
    ],
    ['invalid Boolean', 'code_mode_host stable yes\n'],
    ['unknown stage', 'code_mode_host available true\n'],
    ['empty inventory', ' \n'],
    ['row overflow', 'shell_tool stable true\n'.repeat(2049)],
  ])('refuses %s before starting an execution actor', async (_name, inventory) => {
    nativeLaunch.spawn.mockImplementationOnce(() => featureProcess(inventory))
    const adapter = new CodexAgentAdapter('/owned/codex')
    try {
      await expect(collectRun(adapter)).rejects.toMatchObject({ kind: 'runtime_incompatible' })
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
      expect(adapter.diagnostics().open).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('bounds the discovery deadline, retries once on confirmed exit, and closes only its zero-input probes', async () => {
    vi.useFakeTimers()
    const probe1 = featureProcess()
    const probe2 = featureProcess()
    nativeLaunch.spawn.mockImplementationOnce(() => probe1).mockImplementationOnce(() => probe2)
    const adapter = new CodexAgentAdapter('/owned/codex')
    const outcome = collectRun(adapter).catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(CODEX_FEATURE_PROBE_TIMEOUT_MS)
      expect(probe1.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
      await vi.advanceTimersByTimeAsync(
        CODEX_FEATURE_PROBE_RETRY_DELAY_MS + CODEX_FEATURE_PROBE_TIMEOUT_MS,
      )
      expect(await outcome).toMatchObject({
        kind: 'transient_transport',
        retryable: true,
        message: expect.stringContaining('deadline'),
      })
      expect(probe2.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
      expect(nativeLaunch.spawn).toHaveBeenCalledTimes(2)
      expect(probe1.stdout.listenerCount('data')).toBe(0)
      expect(probe2.stdout.listenerCount('data')).toBe(0)
      expect(probe2.listenerCount('close')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await adapter.dispose()
    }
  })

  it('recovers automatically when the second capability discovery attempt succeeds after a deadline timeout', async () => {
    vi.useFakeTimers()
    const slowProbe = featureProcess()
    nativeLaunch.spawn
      .mockImplementationOnce(() => slowProbe)
      .mockImplementationOnce(() =>
        featureProcess('code_mode_host stable true\ncode_mode_interrupt under development false\n'),
      )
      .mockImplementationOnce(() => completedCapabilityActor())
    const adapter = new CodexAgentAdapter('/owned/codex')
    const runPromise = collectRun(adapter)
    try {
      await vi.advanceTimersByTimeAsync(CODEX_FEATURE_PROBE_TIMEOUT_MS)
      await vi.advanceTimersByTimeAsync(CODEX_FEATURE_PROBE_RETRY_DELAY_MS)
      vi.useRealTimers()
      await runPromise
      expect(slowProbe.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
      expect(nativeLaunch.spawn).toHaveBeenCalledTimes(3)
      expect(nativeLaunch.spawn.mock.calls.map((call) => call[1])).toEqual([
        ['features', 'list'],
        ['features', 'list'],
        ['--enable', 'code_mode_interrupt', 'app-server'],
      ])
    } finally {
      vi.useRealTimers()
      await adapter.dispose()
    }
  })

  it('shares in-flight discovery across concurrent adapters and caches by executable fingerprint', async () => {
    resetCodexFeatureProbeCacheForTests()
    const dir = await mkdtemp(join(tmpdir(), 'pact-codex-probe-'))
    const fakeBin = join(dir, 'codex-bin')
    await writeFile(fakeBin, '#!/bin/sh\n')
    const sharedProbe = featureProcess()
    nativeLaunch.spawn
      .mockImplementationOnce(() => sharedProbe)
      .mockImplementationOnce(() => completedCapabilityActor())
      .mockImplementationOnce(() => completedCapabilityActor())
      .mockImplementationOnce(() => completedCapabilityActor())
    const adapterA = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/shared' })
    const adapterB = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/shared' })
    const adapterC = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/shared' })
    try {
      const runA = collectRun(adapterA)
      const runB = collectRun(adapterB)
      await vi.waitFor(() => expect(nativeLaunch.spawn).toHaveBeenCalledTimes(1))
      sharedProbe.stdout.write(
        'code_mode_host stable true\ncode_mode_interrupt under development false\n',
      )
      Object.assign(sharedProbe, { exitCode: 0 })
      sharedProbe.emit('exit', 0, null)
      sharedProbe.emit('close', 0, null)
      await Promise.all([runA, runB])
      // Third adapter hits the process-scoped cache without spawning `features list` again.
      await collectRun(adapterC)
      const featureSpawns = nativeLaunch.spawn.mock.calls.filter(
        (call) => Array.isArray(call[1]) && call[1][0] === 'features',
      )
      expect(featureSpawns).toHaveLength(1)

      // Modifying the executable invalidates the fingerprint cache.
      await writeFile(fakeBin, '#!/bin/sh\n# upgraded binary\n')
      const largeFeatureOutput = [
        ...Array.from({ length: 299 }, (_, index) => `feature_${index} stable true`),
        'code_mode_interrupt under development false',
      ].join('\n')
      nativeLaunch.spawn
        .mockImplementationOnce(() => featureProcess(`${largeFeatureOutput}\n`))
        .mockImplementationOnce(() => completedCapabilityActor())
      const adapterD = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/shared' })
      try {
        await collectRun(adapterD)
        const featureSpawnsAfterUpgrade = nativeLaunch.spawn.mock.calls.filter(
          (call) => Array.isArray(call[1]) && call[1][0] === 'features',
        )
        expect(featureSpawnsAfterUpgrade).toHaveLength(2)
      } finally {
        await adapterD.dispose()
      }
    } finally {
      await Promise.all([adapterA.dispose(), adapterB.dispose(), adapterC.dispose()])
      resetCodexFeatureProbeCacheForTests()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('retains the shared probe key until physical close across adapters and honours caller AbortSignal during retry backoff', async () => {
    vi.useFakeTimers()
    resetCodexFeatureProbeCacheForTests()
    const dir = await mkdtemp(join(tmpdir(), 'pact-codex-owner-barrier-'))
    const fakeBin = join(dir, 'codex-bin')
    await writeFile(fakeBin, '#!/bin/sh\n')
    const hungProbe = featureProcess()
    Object.assign(hungProbe, { kill: vi.fn<() => boolean>(() => false) })
    nativeLaunch.spawn.mockImplementationOnce(() => hungProbe)
    const adapterA = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/barrier' })
    const adapterB = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/barrier' })
    try {
      // 1. Adapter A times out and fails exit confirmation -> shared key stays pinned across adapters.
      const runA = collectRun(adapterA).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(
        CODEX_FEATURE_PROBE_TIMEOUT_MS + CODEX_FEATURE_PROBE_EXIT_MS,
      )
      expect(await runA).toMatchObject({ kind: 'runtime_incompatible' })
      // Adapter B with the exact same stat-fingerprinted key MUST NOT spawn a second physical probe.
      await expect(collectRun(adapterB)).rejects.toMatchObject({
        kind: 'runtime_incompatible',
        message: expect.stringContaining('process exit'),
      })
      expect(nativeLaunch.spawn).toHaveBeenCalledTimes(1)

      // 2. Late physical close releases the key -> subsequent probes recover cleanly.
      hungProbe.emit('close', 0, null)
      await vi.advanceTimersByTimeAsync(0)
      await adapterA.dispose()

      // 3. Caller AbortSignal during 250ms retry backoff cancels cleanly without spawning Attempt 2 or app-server.
      const slowAttempt1 = featureProcess()
      nativeLaunch.spawn.mockImplementationOnce(() => slowAttempt1)
      const controller = new AbortController()
      const abortedRun = collectRun(adapterB, {}, controller.signal).catch(
        (error: unknown) => error,
      )
      await vi.advanceTimersByTimeAsync(CODEX_FEATURE_PROBE_TIMEOUT_MS)
      expect(slowAttempt1.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
      slowAttempt1.emit('close', null, 'SIGKILL')
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()
      await vi.advanceTimersByTimeAsync(CODEX_FEATURE_PROBE_RETRY_DELAY_MS + 100)
      expect(await abortedRun).toMatchObject({ kind: 'user_stopped' })
      // Still only 2 spawns total (hungProbe + slowAttempt1); Attempt 2 and app-server were never launched.
      expect(nativeLaunch.spawn).toHaveBeenCalledTimes(2)

      // 4. Adapter B joins during the 1s closing window of Adapter A's last-waiter cancel while
      // the child hangs (never closes) -> Adapter B and dispose() both settle boundedly (no hang),
      // and the key stays pinned until late physical close fires.
      const stuckClosingProbe = featureProcess()
      Object.assign(stuckClosingProbe, { kill: vi.fn<() => boolean>(() => false) })
      nativeLaunch.spawn.mockImplementationOnce(() => stuckClosingProbe)
      const adapterC = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/barrier' })
      const adapterD = new CodexAgentAdapter(fakeBin, undefined, { storageRoot: '/owned/barrier' })
      try {
        const cancelC = new AbortController()
        const runC = collectRun(adapterC, {}, cancelC.signal).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(0)
        cancelC.abort() // enters closing (1s exit confirmation window)
        await vi.advanceTimersByTimeAsync(0)
        const runD = collectRun(adapterD).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(CODEX_FEATURE_PROBE_EXIT_MS)
        expect(await runC).toMatchObject({ kind: 'user_stopped' })
        expect(await runD).toMatchObject({
          kind: 'runtime_incompatible',
          message: expect.stringContaining('process exit'),
        })
        // Adapter D dispose must not hang even while stuckClosingProbe has not closed.
        await adapterD.dispose()
        expect(nativeLaunch.spawn).toHaveBeenCalledTimes(3)
      } finally {
        stuckClosingProbe.emit('close', 0, null)
        await vi.advanceTimersByTimeAsync(0)
        await adapterC.dispose()
      }
    } finally {
      hungProbe.emit('close', 0, null)
      await Promise.all([adapterA.dispose().catch(() => undefined), adapterB.dispose()])
      resetCodexFeatureProbeCacheForTests()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['stdout', 'stderr'] as const)(
    'refuses oversized %s and confirms probe exit before release',
    async (stream) => {
      vi.useFakeTimers()
      const probe = featureProcess()
      nativeLaunch.spawn.mockImplementationOnce(() => probe)
      const adapter = new CodexAgentAdapter('/owned/codex')
      const outcome = collectRun(adapter).catch((error: unknown) => error)
      try {
        await vi.advanceTimersByTimeAsync(0)
        probe[stream].write(Buffer.alloc(256 * 1024 + 1, 'a'))
        await vi.advanceTimersByTimeAsync(0)
        expect(await outcome).toMatchObject({
          kind: 'runtime_incompatible',
          message: expect.stringContaining('output limit'),
        })
        expect(probe.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
        expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
        expect(probe.stdout.listenerCount('data')).toBe(0)
        expect(probe.stderr.listenerCount('data')).toBe(0)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        await adapter.dispose()
      }
    },
  )

  it('retains an unconfirmed probe and refuses another actor until its actual close', async () => {
    vi.useFakeTimers()
    const probe = featureProcess()
    Object.assign(probe, { kill: vi.fn<() => boolean>(() => false) })
    nativeLaunch.spawn.mockImplementationOnce(() => probe)
    const adapter = new CodexAgentAdapter('/owned/codex')
    const outcome = collectRun(adapter).catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(
        CODEX_FEATURE_PROBE_TIMEOUT_MS + CODEX_FEATURE_PROBE_EXIT_MS,
      )
      expect(await outcome).toMatchObject({
        kind: 'runtime_incompatible',
        message: expect.stringContaining('process exit'),
      })
      await expect(collectRun(adapter)).rejects.toMatchObject({ kind: 'runtime_incompatible' })
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
      expect(probe.kill).toHaveBeenCalledOnce()
      await expect(adapter.dispose()).rejects.toThrow('process exit')
      expect(probe.stdout.listenerCount('data')).toBe(0)
      expect(probe.stderr.listenerCount('data')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      probe.emit('close', 0, null)
      await adapter.dispose()
    }
  })

  it('settles concurrent disposal only after the capability actor closes', async () => {
    vi.useFakeTimers()
    const probe = featureProcess()
    Object.assign(probe, { kill: vi.fn<() => boolean>(() => false) })
    nativeLaunch.spawn.mockImplementationOnce(() => probe)
    const adapter = new CodexAgentAdapter('/owned/codex')
    const outcome = collectRun(adapter).catch((error: unknown) => error)
    let disposed = false
    try {
      await vi.advanceTimersByTimeAsync(0)
      const disposal = adapter.dispose().then(() => {
        disposed = true
        return undefined
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(disposed).toBe(false)
      expect(probe.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
      probe.emit('close', 0, null)
      await disposal
      expect(await outcome).toMatchObject({ kind: 'runtime_incompatible' })
      expect(disposed).toBe(true)
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      probe.emit('close', 0, null)
      await adapter.dispose()
    }
  })

  it('shares only an identical in-flight native startup generation', async () => {
    vi.useFakeTimers()
    const probe = featureProcess()
    nativeLaunch.spawn.mockImplementationOnce(() => probe)
    const adapter = new CodexAgentAdapter('/owned/codex')
    const input = nativeLaunchForkSource()
    const first = adapter
      .prepareNativeFork(input, new AbortController().signal)
      .catch((error: unknown) => error)
    const second = adapter
      .prepareNativeFork(input, new AbortController().signal)
      .catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
      await adapter.dispose()
      expect(await first).toMatchObject({ kind: 'runtime_incompatible' })
      expect(await second).toBe(await first)
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await adapter.dispose()
    }
  })

  it('refuses to share pending startup after its effective environment changes', async () => {
    vi.useFakeTimers()
    vi.stubEnv('PACT_LAUNCH_WITNESS', 'generation-one')
    const probe = featureProcess()
    nativeLaunch.spawn.mockImplementationOnce(() => probe)
    const adapter = new CodexAgentAdapter('/owned/codex')
    const first = adapter
      .prepareNativeFork(nativeLaunchForkSource(), new AbortController().signal)
      .catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(0)
      vi.stubEnv('PACT_LAUNCH_WITNESS', 'generation-two')
      await expect(
        adapter.prepareNativeFork(nativeLaunchForkSource(), new AbortController().signal),
      ).rejects.toMatchObject({
        kind: 'runtime_incompatible',
        message: expect.stringContaining('another native configuration'),
      })
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
      expect(nativeLaunch.spawn.mock.calls[0]![2].env!['PACT_LAUNCH_WITNESS']).toBe(
        'generation-one',
      )
      await adapter.dispose()
      expect(await first).toMatchObject({ kind: 'runtime_incompatible' })
      expect(nativeLaunch.spawn).toHaveBeenCalledOnce()
    } finally {
      await adapter.dispose()
    }
  })

  it('discovers the same process-scoped capability for the separate native history actor', async () => {
    const inventory = 'code_mode_host stable true\ncode_mode_interrupt under development false\n'
    nativeLaunch.spawn
      .mockImplementationOnce(() => featureProcess(inventory))
      .mockImplementationOnce(() => completedCapabilityActor())
      .mockImplementationOnce(() => featureProcess(inventory))
      .mockImplementationOnce(() => completedCapabilityActor())
    const adapter = new CodexAgentAdapter('/owned/codex', undefined, {
      storageRoot: '/owned/native',
    })
    try {
      await expect(
        adapter.prepareNativeFork(
          {
            cwd: '/project',
            nativeSessionId: 'thread-1',
            nativeTurnId: 'turn-1',
            runId: 'run-1',
            bindingGeneration: 1,
            throughSequence: 1,
            deliveryCursor: 0,
            responseHash: 'a'.repeat(64),
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('rollout identity')
      expect(nativeLaunch.spawn.mock.calls.map((call) => call[1])).toEqual([
        ['features', 'list'],
        ['--enable', 'code_mode_interrupt', 'app-server'],
        ['features', 'list'],
        ['--enable', 'code_mode_interrupt', 'app-server'],
      ])
      expect(nativeLaunch.spawn.mock.calls[0]![2].env).toEqual(
        nativeLaunch.spawn.mock.calls[2]![2].env,
      )
      expect(nativeLaunch.spawn.mock.calls.every((call) => call[2].cwd === '/project')).toBe(true)
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps the history-reader slot until its helper group has physically closed', async () => {
    const inventory = 'code_mode_host stable false\n'
    const reader = completedCapabilityActor()
    let helperReleased!: () => void
    let reached!: () => void
    const helpers = new Promise<void>((resolve) => {
      helperReleased = resolve
    })
    const rootExited = new Promise<void>((resolve) => {
      reached = resolve
    })
    nativeLaunch.waitForHelpers = async (child) => {
      if (child !== reader) return
      reached()
      await helpers
    }
    nativeLaunch.spawn
      .mockImplementationOnce(() => featureProcess(inventory))
      .mockImplementationOnce(() => completedCapabilityActor())
      .mockImplementationOnce(() => featureProcess(inventory))
      .mockImplementationOnce(() => reader)
      .mockImplementationOnce(() => featureProcess(inventory))
      .mockImplementationOnce(() => completedCapabilityActor())
    const adapter = new CodexAgentAdapter('/owned/codex', undefined, {
      storageRoot: '/owned/native',
    })
    const input = nativeLaunchForkSource()
    const first = adapter
      .prepareNativeFork(input, new AbortController().signal)
      .catch((error: unknown) => error)
    try {
      await rootExited
      await expect(adapter.prepareNativeFork(input, new AbortController().signal)).rejects.toThrow(
        'bounded native history reader is unavailable',
      )
      expect(nativeLaunch.spawn).toHaveBeenCalledTimes(4)
    } finally {
      helperReleased()
      await first
      await adapter.dispose()
    }
  })
})

describe('Codex Agent model metadata', () => {
  it('admits a handoff above the old frame ceiling and refuses working overflow before opening a process', () => {
    const startProcess = vi.fn<() => void>()
    const adapter = new CodexAgentAdapter('/fake/codex', startProcess as never)
    const input: AgentRunInput = {
      runId: 'run-1',
      sessionId: 'session-1',
      cwd: '/project',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId: 'session-1',
        message: { id: 'message-1', content: 'Review the peer answer' },
        comments: [],
        handoffContext: [
          { messageId: 'source-1', speaker: 'user', content: 'a'.repeat(600_000), comments: [] },
          {
            messageId: 'source-2',
            speaker: 'claude',
            content: 'b'.repeat(600_000),
            comments: [],
          },
        ],
      },
      model: null,
      effort: null,
    }
    expect(() => adapter.preflightPrompt(input)).not.toThrow()
    input.promptEnvelope.handoffContext![1]!.content = 'b'.repeat(NATIVE_OWNER_WORKING_BYTES / 2)
    expect(() => adapter.preflightPrompt(input)).toThrow(
      'Native request preparation capacity is full',
    )
    expect(startProcess).not.toHaveBeenCalled()
  })

  it('uses app-server defaults while retaining an explicit effort', () => {
    expect(
      resolveCodexThreadConfiguration(
        { model: null, effort: 'high' },
        { model: 'gpt-5.6', reasoningEffort: 'medium' },
      ),
    ).toEqual({ model: 'gpt-5.6', effort: 'high' })
  })

  it('uses explicit overrides when reusing a loaded thread', () => {
    expect(
      resolveLoadedCodexConfiguration(
        { model: 'gpt-5.7', effort: 'xhigh' },
        { model: 'gpt-5.6', effort: 'medium' },
      ),
    ).toEqual({ model: 'gpt-5.7', effort: 'xhigh' })
  })

  it('rejects reroutes from a different thread or known turn', () => {
    expect(acceptsCodexReroute('thread-1', 'turn-1', 'thread-2', 'turn-1')).toBe(false)
    expect(acceptsCodexReroute('thread-1', 'turn-1', 'thread-1', 'turn-2')).toBe(false)
    expect(acceptsCodexReroute('thread-1', 'turn-1', 'thread-1', undefined)).toBe(false)
  })
})

describe('Codex Agent lifecycle', () => {
  it
    .skipIf(process.platform !== 'win32')
    .each([
      'valid',
      'null-hooks',
      'missing-hooks',
      'wrong-cwd',
      'target-id',
      'persistent-thread',
      'incomplete-sandbox',
      'contradictory-sandbox',
      'custom-profile',
      'native-mcp',
      'native-plugin',
      'hook',
      'hook-error',
      'changed-config',
      'changed-environment',
      'server-request',
      'unexpected-hook',
      'cancelled',
      'partial-target-ack',
      'probe-deadline',
      'initialization-hook',
      'initialization-request',
    ] as const)(
    'restores unresolved Windows Native defaults only through an isolated verified receipt: %s',
    async (variant) => {
      const home = await mkdtemp(join(tmpdir(), 'pact-windows-default-policy-'))
      nativeHomes.push(home)
      const rawConfig = {
        approval_policy: null,
        approvals_reviewer: null,
        sandbox_mode: null,
        default_permissions: null,
        mcp_servers: {},
        plugins: {},
        hooks: {},
      }
      const succeeds = variant === 'valid' || variant === 'null-hooks'
      if (variant === 'probe-deadline') vi.useFakeTimers()
      if (variant === 'null-hooks') Reflect.set(rawConfig, 'hooks', null)
      if (variant === 'missing-hooks') Reflect.deleteProperty(rawConfig, 'hooks')
      const nativeSandbox = { type: 'readOnly', networkAccess: false }
      if (variant === 'native-mcp')
        Object.assign(rawConfig.mcp_servers, { custom: { command: 'owned-test-only' } })
      if (variant === 'native-plugin')
        Object.assign(rawConfig.plugins, { custom: { enabled: true } })
      const updates: object[] = [],
        probeRequests: object[] = [],
        modelRequests: object[] = []
      let probeReleased = false,
        releasedAtModelStart: boolean | undefined,
        modelTurns = 0,
        configReads = 0
      const controller = new AbortController()
      const live = fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id'),
            method = Reflect.get(request, 'method')
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') {
            modelRequests.push(Reflect.get(request, 'params'))
            releasedAtModelStart = probeReleased
            modelTurns += 1
            respond({ id, result: { turn: { id: 'turn-1' } } })
            notify({
              method: 'turn/completed',
              params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
            })
          }
        },
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id'),
            method = Reflect.get(request, 'method')
          if (method === 'config/read') {
            respond({ id, result: { config: rawConfig } })
            return true
          }
          if (method === 'thread/resume') {
            respond({
              id,
              result: {
                thread: { id: 'thread-1', cwd: '/project' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'never',
                approvalsReviewer: 'user',
                sandbox: { type: 'dangerFullAccess' },
              },
            })
            return true
          }
          if (method === 'thread/settings/update') {
            updates.push(Reflect.get(request, 'params'))
            if (variant === 'partial-target-ack') {
              respond({ id, result: {} })
              notify({
                method: 'thread/settings/updated',
                params: {
                  threadId: 'thread-1',
                  threadSettings: {
                    approvalPolicy: 'on-request',
                    approvalsReviewer: 'user',
                    sandboxPolicy: { type: 'readOnly' },
                  },
                },
              })
              return true
            }
          }
          return false
        },
      )
      const inspection = fakeCodexProcess(
        (request, respond, notify) => {
          probeRequests.push(request)
          const id = Reflect.get(request, 'id'),
            method = Reflect.get(request, 'method')
          if (method === 'initialize') {
            if (variant === 'initialization-hook') notify({ method: 'hook/started', params: {} })
            if (variant === 'initialization-request')
              notify({ id: 'early-owned-request', method: 'tool/requestUserInput', params: {} })
            respond({ id, result: {} })
          } else if (method === 'hooks/list')
            respond({
              id,
              result: {
                data: [
                  {
                    cwd: '/project',
                    hooks: variant === 'hook' ? [{ eventName: 'SessionStart', enabled: true }] : [],
                    errors: variant === 'hook-error' ? ['invalid-owned-test-hook'] : [],
                    warnings: [],
                  },
                ],
              },
            })
          else if (method === 'thread/start') {
            if (variant === 'probe-deadline') {
              void vi.advanceTimersByTimeAsync(10_001)
              return
            }
            if (variant === 'server-request') {
              notify({
                id: 'unexpected-owned-request',
                method: 'tool/requestUserInput',
                params: {},
              })
              return
            }
            if (variant === 'unexpected-hook') notify({ method: 'hook/started', params: {} })
            if (variant === 'changed-environment')
              vi.stubEnv('PACT_WINDOWS_DEFAULTS_TEST', 'changed')
            if (variant === 'cancelled') controller.abort()
            respond({
              id,
              result: {
                thread: {
                  id: variant === 'target-id' ? 'thread-1' : 'ephemeral-defaults',
                  cwd: variant === 'wrong-cwd' ? '/elsewhere' : '/project',
                  ephemeral: variant !== 'persistent-thread',
                },
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox:
                  variant === 'incomplete-sandbox'
                    ? { type: 'readOnly' }
                    : variant === 'contradictory-sandbox'
                      ? { type: 'dangerFullAccess' }
                      : nativeSandbox,
                activePermissionProfile: {
                  id: variant === 'custom-profile' ? 'unproven-custom-profile' : ':read-only',
                  extends: null,
                },
              },
            })
          }
        },
        (request, respond) => {
          if (Reflect.get(request, 'method') !== 'config/read') return false
          probeRequests.push(request)
          configReads += 1
          respond({
            id: Reflect.get(request, 'id'),
            result: {
              config:
                variant === 'changed-config' && configReads > 1
                  ? { ...rawConfig, model: 'configuration-changed' }
                  : rawConfig,
            },
          })
          return true
        },
      )
      inspection.once('exit', () => {
        probeReleased = true
      })
      let spawned = 0
      const adapter = new CodexAgentAdapter(
        '/fake/codex',
        () => (++spawned === 1 ? live : inspection),
        {
          storageRoot: home,
        },
      )
      try {
        const task = collectRun(
          adapter,
          { nativeSessionId: 'thread-1', permissionMode: 'native' },
          controller.signal,
        )
        const outcome = await task.then(
          () => ({ ok: true, kind: undefined }),
          (error: unknown) => ({ ok: false, kind: Reflect.get(error as object, 'kind') }),
        )
        expect(outcome.ok).toBe(succeeds)
        expect(outcome.kind).toBe(
          succeeds ? undefined : variant === 'cancelled' ? 'user_stopped' : 'runtime_incompatible',
        )
        expect(modelTurns).toBe(succeeds ? 1 : 0)
        expect(probeReleased).toBe(true)
        expect(releasedAtModelStart).toBe(succeeds ? true : undefined)
        expect(updates).toEqual(
          succeeds || variant === 'partial-target-ack'
            ? [
                {
                  threadId: 'thread-1',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  permissions: ':read-only',
                },
              ]
            : [],
        )
        expect(modelRequests.map((request) => Reflect.get(request, 'threadId'))).toEqual(
          succeeds ? ['thread-1'] : [],
        )
        expect(modelRequests.map((request) => Reflect.get(request, 'collaborationMode'))).toEqual(
          succeeds
            ? [
                {
                  mode: 'default',
                  settings: {
                    model: 'gpt-test',
                    reasoning_effort: 'medium',
                    developer_instructions: null,
                  },
                },
              ]
            : [],
        )
        expect(spawned).toBe(2)
        expect(
          probeRequests.filter((request) => Reflect.get(request, 'method') === 'turn/start'),
        ).toEqual([])
        if (!succeeds) return
        const start = probeRequests.find(
          (request) => Reflect.get(request, 'method') === 'thread/start',
        )!
        expect(Reflect.get(start, 'params')).toEqual({
          cwd: '/project',
          ephemeral: true,
          allowProviderModelFallback: false,
        })
      } finally {
        await adapter.dispose()
      }
    },
  )

  for (const table of ['omitted', 'null', 'custom'] as const) {
    it(`continues Native workspace defaults with ${table} table through a complete same-thread readback`, async () => {
      const methods: string[] = []
      const requests: object[] = []
      const sandbox = {
        type: 'workspaceWrite',
        writableRoots: table === 'custom' ? [resolvePath('/extra')] : [],
        networkAccess: table === 'custom',
        excludeTmpdirEnvVar: table === 'custom',
        excludeSlashTmp: false,
      }
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          if (Reflect.get(request, 'method') === 'initialize') respond({ id, result: {} })
          else if (Reflect.get(request, 'method') === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-1' } } })
            notify({
              method: 'turn/completed',
              params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
            })
          }
        },
        (request, respond) => {
          const method = Reflect.get(request, 'method')
          if (typeof method === 'string') methods.push(method)
          requests.push(request)
          const id = Reflect.get(request, 'id')
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  approval_policy: 'on-request',
                  approvals_reviewer: 'user',
                  sandbox_mode: 'workspace-write',
                  ...(table === 'null'
                    ? { sandbox_workspace_write: null }
                    : table === 'custom'
                      ? {
                          sandbox_workspace_write: {
                            writable_roots: [resolvePath('/project'), resolvePath('/extra')],
                            network_access: true,
                            exclude_tmpdir_env_var: true,
                            exclude_slash_tmp: false,
                          },
                        }
                      : {}),
                },
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            respond({
              id,
              result: {
                thread: { id: 'thread-1' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox,
              },
            })
            return true
          }
          return false
        },
      )
      const adapter = new CodexAgentAdapter('/fake/codex', () => child)
      try {
        await collectRun(adapter, { nativeSessionId: 'thread-1', permissionMode: 'native' })
        expect(methods.filter((method) => method === 'turn/start')).toHaveLength(1)
        expect(methods).not.toContain('thread/settings/update')
        const resume = requests.find(
          (request) => Reflect.get(request, 'method') === 'thread/resume',
        )!
        const params = Reflect.get(resume, 'params') as object
        expect(Reflect.get(params, 'threadId')).toBe('thread-1')
        expect(
          Reflect.get(Reflect.get(params, 'config') as object, 'sandbox_workspace_write'),
        ).toBeUndefined()
      } finally {
        await adapter.dispose()
      }
    })
  }

  it('requires a matching acknowledgement when a Native workspace readback differs from defaults', async () => {
    const methods: string[] = []
    const child = fakeCodexProcess(
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        if (Reflect.get(request, 'method') === 'initialize') respond({ id, result: {} })
        else if (Reflect.get(request, 'method') === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-1' } } })
          notify({
            method: 'turn/completed',
            params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
          })
        }
      },
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id'),
          method = Reflect.get(request, 'method')
        if (typeof method === 'string') methods.push(method)
        if (method === 'config/read') {
          respond({
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                approvals_reviewer: 'user',
                sandbox_mode: 'workspace-write',
                sandbox_workspace_write: null,
              },
            },
          })
          return true
        }
        if (method === 'thread/resume') {
          respond({
            id,
            result: {
              thread: { id: 'thread-1' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: {
                type: 'workspaceWrite',
                writableRoots: [],
                networkAccess: true,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              },
            },
          })
          return true
        }
        if (method === 'thread/settings/update') {
          // oxlint-disable-next-line vitest/no-conditional-expect -- Assertion observes the actual request boundary before an ACK is emitted.
          expect(methods).not.toContain('turn/start')
          const params = Reflect.get(request, 'params') as object
          const requested = Reflect.get(params, 'sandboxPolicy')
          // oxlint-disable-next-line vitest/no-conditional-expect -- Verify the actual permission update request before returning its native notification.
          expect(requested).toMatchObject({
            type: 'workspaceWrite',
            networkAccess: false,
            writableRoots: [],
          })
          respond({ id, result: {} })
          notify({
            method: 'thread/settings/updated',
            params: {
              threadId: 'thread-1',
              threadSettings: {
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandboxPolicy: requested,
              },
            },
          })
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      await collectRun(adapter, { nativeSessionId: 'thread-1', permissionMode: 'native' })
      expect(methods.filter((method) => method === 'thread/settings/update')).toHaveLength(1)
      expect(methods.filter((method) => method === 'turn/start')).toHaveLength(1)
      expect(methods.indexOf('turn/start')).toBeGreaterThan(
        methods.indexOf('thread/settings/update'),
      )
    } finally {
      await adapter.dispose()
    }
  })

  it('Targeted closure #8: fails closed before turn/start on resumed thread when config/read omits model and model/list fails instead of sending sticky resume echo', async () => {
    const methods: string[] = []
    const child = fakeCodexProcess(
      (request, respond) => {
        const id = Reflect.get(request, 'id')
        const method = Reflect.get(request, 'method')
        if (method === 'initialize') respond({ id, result: {} })
      },
      (request, respond) => {
        const id = Reflect.get(request, 'id')
        const method = Reflect.get(request, 'method')
        if (typeof method === 'string') methods.push(method)
        if (method === 'thread/resume') {
          respond({
            id,
            result: {
              thread: { id: 'thread-sticky' },
              model: 'gpt-sticky-b',
              reasoningEffort: 'high',
            },
          })
          return true
        }
        if (method === 'model/list') {
          respond({ id, error: { code: -32000, message: 'Catalog temporarily unavailable' } })
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      const outcome = await collectRun(adapter, {
        nativeSessionId: 'thread-sticky',
        model: null,
        effort: null,
      }).then(
        () => ({ ok: true as const, kind: undefined }),
        (error: unknown) => ({ ok: false as const, kind: Reflect.get(error as object, 'kind') }),
      )
      expect(outcome.ok).toBe(false)
      expect(outcome.kind).toBe('runtime_incompatible')
      expect(methods).not.toContain('turn/start')
    } finally {
      await adapter.dispose()
    }
  })

  it('refuses an incomplete Native readback and a mismatching confirmation before model dispatch', async () => {
    const methods: string[] = []
    const child = fakeCodexProcess(
      (request, respond) => {
        if (Reflect.get(request, 'method') === 'initialize')
          respond({ id: Reflect.get(request, 'id'), result: {} })
      },
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id'),
          method = Reflect.get(request, 'method')
        if (typeof method === 'string') methods.push(method)
        if (method === 'config/read') {
          respond({
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                approvals_reviewer: 'user',
                sandbox_mode: 'workspace-write',
              },
            },
          })
          return true
        }
        if (method === 'thread/resume') {
          respond({
            id,
            result: {
              thread: { id: 'thread-1' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: { type: 'workspaceWrite' },
            },
          })
          return true
        }
        if (method === 'thread/settings/update') {
          respond({ id, result: {} })
          notify({
            method: 'thread/settings/updated',
            params: {
              threadId: 'thread-1',
              threadSettings: {
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandboxPolicy: { type: 'dangerFullAccess' },
              },
            },
          })
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      await expect(
        collectRun(adapter, { nativeSessionId: 'thread-1', permissionMode: 'native' }),
      ).rejects.toThrow(/did not match/)
      expect(methods).not.toContain('turn/start')
      expect(methods).toContain('thread/settings/update')
    } finally {
      await adapter.dispose()
    }
  })

  it('checks a missing Native Session without starting a model Turn', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'pact-codex-legacy-home-'))
    nativeHomes.push(storageRoot)
    const methods: string[] = []
    const child = fakeCodexProcess((request, respond) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method') as string
      methods.push(method)
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/read') {
        respond({ id, error: { code: -32_001, message: 'Unknown thread: not found' } })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => child, { storageRoot })
    try {
      await expect(
        adapter.probeNativeStatus(
          {
            sessionId: 'session-1',
            agentId: 'codex',
            requestId: 'run-1',
            runId: 'run-1',
            bindingGeneration: 1,
            nativeSessionId: 'missing-thread',
            cwd: '/project',
            model: null,
            effort: null,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ kind: 'missing', source: 'native_error' })
      expect(methods).toContain('thread/read')
      expect(methods).not.toContain('turn/start')
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps an observed Hook owned across a terminal and settles only its matching completion', async () => {
    const report =
      vi.fn<
        NonNullable<
          NonNullable<NonNullable<AgentRunInput['host']>['effects']>['reportNativeEffects']
        >
      >()
    let notify: ((value: object) => void) | undefined
    const child = fakeCodexProcess((request, respond, send) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notify = send
        respond({ id, result: { turn: { id: 'turn-1' } } })
        send({
          method: 'hook/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            run: { id: 'hook-1', status: 'running' },
          },
        })
        send({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      for await (const event of adapter.run(
        {
          runId: 'run-1',
          sessionId: 'session-1',
          cwd: '/project',
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: 'session-1',
            message: { id: 'message-1', content: 'Hello' },
            comments: [],
          },
          host: {
            effects: {
              reportNativeEffects: report,
            },
          },
        },
        new AbortController().signal,
      ))
        void event
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      notify!({
        method: 'hook/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'other-turn',
          run: { id: 'hook-1', status: 'completed' },
        },
      })
      await new Promise<void>((resolve) => queueMicrotask(resolve))
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      notify!({
        method: 'hook/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          run: { id: 'hook-1', status: 'completed' },
        },
      })
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork('run-1')).toBe(false))
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'settled' }))
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps old and new Hook completions with their exact Run owners', async () => {
    const reports = [
      vi.fn<
        NonNullable<
          NonNullable<NonNullable<AgentRunInput['host']>['effects']>['reportNativeEffects']
        >
      >(),
      vi.fn<
        NonNullable<
          NonNullable<NonNullable<AgentRunInput['host']>['effects']>['reportNativeEffects']
        >
      >(),
    ]
    let count = 0
    let notify: ((value: object) => void) | undefined
    const child = fakeCodexProcess((request, respond, send) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notify = send
        count += 1
        const turnId = `turn-${count}`
        respond({ id, result: { turn: { id: turnId } } })
        send({
          method: 'hook/started',
          params: {
            threadId: 'thread-1',
            turnId: count === 1 ? turnId : null,
            run: { id: `hook-${count}`, status: 'running' },
          },
        })
        send({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: turnId, status: 'completed' } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      for (let i = 0; i < 2; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- The same Adapter must finish each foreground before starting the next Run.
        for await (const event of adapter.run(
          {
            runId: `run-${i + 1}`,
            sessionId: 'session-1',
            ...(i ? { nativeSessionId: 'thread-1' } : {}),
            cwd: '/project',
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: 'session-1',
              message: { id: `message-${i}`, content: 'Hello' },
              comments: [],
            },
            host: {
              effects: {
                reportNativeEffects: reports[i]!,
              },
            },
          },
          new AbortController().signal,
        ))
          void event
      }
      notify!({
        method: 'hook/completed',
        params: { threadId: 'thread-1', turnId: null, run: { id: 'hook-2', status: 'completed' } },
      })
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork('run-2')).toBe(false))
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      expect(reports[0]).not.toHaveBeenCalled()
      notify!({
        method: 'hook/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          run: { id: 'hook-1', status: 'completed' },
        },
      })
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork()).toBe(false))
      expect(reports[0]).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'settled' }))
      expect(reports[1]).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'settled' }))
    } finally {
      await adapter.dispose()
    }
  })

  it('releases every owned child across 100 open/close cycles', async () => {
    let liveChildren = 0
    let highWater = 0
    for (let index = 0; index < 100; index += 1) {
      const child = fakeCodexProcess((request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = Reflect.get(request, 'method')
        if (method === 'initialize') respond({ id, result: {} })
        else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
        else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-1' } } })
          notify({
            method: 'turn/completed',
            params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
          })
        }
      })
      const adapter = new CodexAgentAdapter('/fake/codex', () => {
        liveChildren += 1
        highWater = Math.max(highWater, liveChildren)
        child.once('exit', () => {
          liveChildren -= 1
        })
        return child
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each process must exit before the next cycle starts.
      await collectRun(adapter)
      // oxlint-disable-next-line eslint/no-await-in-loop -- The lifecycle boundary is an awaited child exit.
      await adapter.dispose()
      expect(adapter.diagnostics()).toMatchObject({ open: false, pendingRequests: 0 })
      expect(liveChildren).toBe(0)
    }
    expect(highWater).toBe(1)
  })

  it('waits for an idle child to exit before disposal releases its process slot', async () => {
    vi.useFakeTimers()
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      }
    })
    Object.assign(child, { kill: () => true })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      const completed = collectRun(adapter)
      await vi.advanceTimersByTimeAsync(0)
      await completed
      await vi.advanceTimersByTimeAsync(5 * 60 * 1_000)
      let disposed = false
      const disposal = adapter.dispose().then(() => {
        disposed = true
        return undefined
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(disposed).toBe(false)
      child.emit('exit', 0, null)
      await Promise.resolve()
      expect(disposed).toBe(false)
      child.emit('close', 0, null)
      await disposal
      expect(disposed).toBe(true)
    } finally {
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
      await adapter.dispose()
    }
  })

  it('waits for stdio close after a child already exited by signal before disposal', async () => {
    vi.useFakeTimers()
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const completed = collectRun(adapter)
    await vi.advanceTimersByTimeAsync(0)
    await completed
    Object.assign(child, { signalCode: 'SIGTERM' })
    child.emit('exit', null, 'SIGTERM')
    const disposal = adapter.dispose()
    let settled = false
    void disposal.then(() => {
      settled = true
      return undefined
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    child.emit('close', null, 'SIGTERM')
    await disposal
    expect(settled).toBe(true)
  })

  it.each([false, true])(
    'ignores earlier Turn and foreign Thread notifications with observer failure=%s',
    async (observerFails) => {
      const observed: import('@pact/contracts').NativeLoopDeltaObservation[] = []
      const observer = (value: import('@pact/contracts').NativeLoopDeltaObservation) => {
        observed.push(value)
        if (observerFails) throw new Error('Optional diagnostic failed')
      }
      let starts = 0
      const child = fakeCodexProcess((request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = Reflect.get(request, 'method')
        if (method === 'initialize') respond({ id, result: {} })
        else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
        else if (method === 'turn/start') {
          starts += 1
          respond({ id, result: { turn: { id: 'T2' } } })
          notify({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread-1', turnId: 'T1', itemId: 'old', delta: 'Wrong old text' },
          })
          notify({
            method: 'turn/completed',
            params: {
              threadId: 'thread-1',
              turn: { id: 'T1', status: 'failed', error: 'temporary failure' },
            },
          })
          notify({
            method: 'item/completed',
            params: {
              threadId: 'foreign',
              turnId: 'T2',
              item: { id: 'foreign', type: 'agentMessage', text: 'Wrong foreign text' },
            },
          })
          notify({
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'foreign',
              turnId: 'T2',
              itemId: 'foreign-delta',
              delta: 'Foreign delta',
            },
          })
          notify({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread-1', itemId: 'missing-turn', delta: 'Missing identity' },
          })
          notify({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread-1', turnId: 'T2', itemId: 'new', delta: 'Current text' },
          })
          notify({
            method: 'turn/completed',
            params: { threadId: 'thread-1', turn: { id: 'T2', status: 'completed' } },
          })
        }
      })
      const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
      const events = []
      try {
        for await (const event of adapter.run(
          {
            runId: 'run-2',
            sessionId: 'session-1',
            cwd: '/project',
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: 'session-1',
              message: { id: 'message-1', content: 'Hello' },
              comments: [],
            },
            host: {
              lifecycle: {
                observeNativeDelta: observer,
              },
            },
          },
          new AbortController().signal,
        )) {
          events.push(event)
          if (event.type === 'turn.completed') break
        }
        expect(events.filter((event) => event.type === 'text.delta')).toEqual([
          {
            agentId: 'codex',
            type: 'text.delta',
            turnId: 'T2',
            outputId: 'run-2:assistant',
            text: 'Current text',
          },
        ])
        expect(observed.map((value) => value.identity)).toEqual(
          observerFails
            ? ['foreign_turn']
            : ['foreign_turn', 'foreign_thread', 'missing_identity', 'matched'],
        )
        expect(observed.at(-1)).toEqual(
          observerFails
            ? { kind: 'text', identity: 'foreign_turn', bytes: Buffer.byteLength('Wrong old text') }
            : { kind: 'text', identity: 'matched', bytes: Buffer.byteLength('Current text') },
        )
        expect(starts).toBe(1)
        expect(events.at(-1)).toMatchObject({
          type: 'turn.completed',
          turnId: 'T2',
          outcome: 'completed',
        })
      } finally {
        await adapter.dispose()
      }
    },
  )

  it('publishes terminal completion without waiting for title enrichment', async () => {
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') {
        respond({
          id,
          result: { thread: { id: 'thread-1' }, model: 'gpt-test', reasoningEffort: 'medium' },
        })
      } else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      }
      // Deliberately leave thread/read unanswered.
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const events: string[] = []
    const consume = (async () => {
      for await (const event of adapter.run(
        {
          runId: 'run-1',
          sessionId: 'session-1',
          cwd: '/project',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: 'session-1',
            message: { id: 'message-1', content: 'Hello' },
            comments: [],
          },
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )) {
        events.push(event.type)
        if (event.type === 'turn.completed') return
      }
    })()

    await expect(
      Promise.race([
        consume.then(() => 'completed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 50)),
      ]),
    ).resolves.toBe('completed')
    expect(events).toContain('turn.completed')
    await adapter.dispose()
  })

  it('classifies a silent Turn acknowledgement as unknown delivery', async () => {
    vi.useFakeTimers()
    let turnDispatched = false
    const child = fakeCodexProcess((request, respond) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') {
        respond({ id, result: { thread: { id: 'thread-1' }, model: 'gpt-test' } })
      } else if (method === 'turn/start') turnDispatched = true
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const consume = collectRun(adapter)
    const outcome = consume.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(0)
    expect(turnDispatched).toBe(true)
    await vi.advanceTimersByTimeAsync(CODEX_TURN_ACCEPT_TIMEOUT_MS)
    expect(await outcome).toMatchObject({ kind: 'unknown_delivery' })
    expect(adapter.diagnostics().pendingRequests).toBe(0)
    await adapter.dispose()
  })

  it('retains unknown delivery without killing or duplicating its live executor', async () => {
    vi.useFakeTimers()
    let turnStarts = 0
    let children = 0
    let kills = 0
    const child = fakeCodexProcess((request, respond) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') turnStarts += 1
    })
    Object.assign(child, {
      kill: () => {
        kills += 1
        return true
      },
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      children += 1
      return child
    })
    const outcome = collectRun(adapter).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(turnStarts).toBe(1)
    await vi.advanceTimersByTimeAsync(CODEX_TURN_ACCEPT_TIMEOUT_MS)
    expect(await outcome).toMatchObject({ kind: 'unknown_delivery' })
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(adapter.hasActiveBackgroundWork()).toBe(true)
    expect(adapter.diagnostics()).toMatchObject({ open: true, pendingRequests: 0 })
    expect(kills).toBe(0)
    expect(children).toBe(1)
    expect(turnStarts).toBe(1)
    const disposal = adapter.dispose().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await disposal).toMatchObject({ message: 'Codex process did not exit after SIGKILL.' })
    await expect(adapter.dispose()).rejects.toThrow('did not exit after SIGKILL')
    Object.assign(child, { exitCode: 0 })
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  })

  it('does not classify accepted native work as ended because it is silent', async () => {
    vi.useFakeTimers()
    let notifyNative: ((notification: object) => void) | undefined
    let settled = false
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notifyNative = notify
        respond({ id, result: { turn: { id: 'turn-1' } } })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const consume = collectRun(adapter).then(() => {
      settled = true
      return undefined
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      expect(settled).toBe(false)
      expect(adapter.hasActiveBackgroundWork()).toBe(true)
      expect(adapter.diagnostics().waitingForNotification).toBe(true)
      notifyNative!({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null } },
      })
      await vi.advanceTimersByTimeAsync(0)
      await consume
      expect(settled).toBe(true)
      expect(adapter.hasActiveBackgroundWork()).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('a native check deadline cannot end the underlying accepted task or its owner', async () => {
    vi.useFakeTimers()
    const methods: string[] = []
    let notifyNative: ((notification: object) => void) | undefined
    let completeCheck: (() => void) | undefined
    let settled = false
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      methods.push(String(method))
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notifyNative = notify
        respond({ id, result: { turn: { id: 'turn-1' } } })
      } else if (method === 'thread/read')
        completeCheck = () => respond({ id, result: { thread: { id: 'thread-1' } } })
      // Pure metadata check intentionally does not ACK; it cannot cancel the Turn.
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const task = collectRun(adapter).then(() => {
      settled = true
      return undefined
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      const check = adapter.beginNativeStatusCheck(
        {
          agentId: 'codex',
          runId: 'run-1',
          requestId: 'run-1',
          sessionId: 'session-1',
          bindingGeneration: 1,
          nativeSessionId: 'thread-1',
          nativeTurnId: 'turn-1',
          cwd: '/project',
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )
      await vi.advanceTimersByTimeAsync(CODEX_THREAD_RPC_TIMEOUT_MS)
      await expect(check.result).resolves.toMatchObject({ kind: 'no_evidence' })
      expect(settled).toBe(false)
      expect(adapter.hasActiveBackgroundWork()).toBe(true)
      expect(methods).not.toContain('turn/interrupt')
      notifyNative!({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null } },
      })
      await vi.advanceTimersByTimeAsync(0)
      await task
      expect(adapter.hasActiveBackgroundWork()).toBe(true)
      completeCheck!()
      await vi.advanceTimersByTimeAsync(0)
      await check.physicalCompletion
      expect(adapter.hasActiveBackgroundWork()).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('an explicit observation cancellation leaves native work owned until matching terminal evidence', async () => {
    vi.useFakeTimers()
    let notifyNative: ((notification: object) => void) | undefined
    const reports: string[] = []
    const releases: Array<string | undefined> = []
    const evidence: string[] = []
    const controller = new AbortController()
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notifyNative = notify
        respond({ id, result: { turn: { id: 'turn-1' } } })
      } else if (method === 'turn/interrupt') respond({ id, result: {} })
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const consume = (async () => {
      for await (const event of adapter.run(
        {
          runId: 'run-1',
          sessionId: 'session-1',
          cwd: '/project',
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: 'session-1',
            message: { id: 'message-1', content: 'Hello' },
            comments: [],
          },
          host: {
            lifecycle: {
              recordNativeEvidence: (fact) => evidence.push(fact.kind),
            },
            effects: {
              reportNativeEffects: (report) => {
                reports.push(report.state)
                releases.push(report.reason)
              },
            },
          },
        },
        controller.signal,
      ))
        void event
    })().catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(await consume).toMatchObject({ kind: 'unknown_delivery' })
      expect(adapter.hasActiveBackgroundWork()).toBe(true)
      expect(reports).toContain('unknown')
      notifyNative!({
        method: 'turn/completed',
        params: {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'interrupted', error: null },
        },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.hasActiveBackgroundWork()).toBe(false)
      expect(reports.at(-1)).toBe('settled')
      expect(releases.at(-1)).toBe('native_work_drained')
      expect(evidence.at(-1)).toBe('ended')
    } finally {
      await adapter.dispose()
    }
  })

  for (const kind of ['permission', 'question'] as const) {
    it(`withdraws the foreground ${kind} on Stop while retaining its native owner until a terminal receipt`, async () => {
      vi.useFakeTimers()
      const controller = new AbortController()
      const responses: object[] = []
      const interruptions: object[] = []
      const evidence: string[] = []
      let notifyNative: ((notification: object) => void) | undefined
      let interactionSignal: AbortSignal | undefined
      const child = fakeCodexProcess((request, respond, notify) => {
        const id = Reflect.get(request, 'id'),
          method = Reflect.get(request, 'method')
        if (method === 'initialize') respond({ id, result: {} })
        else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
        else if (method === 'turn/start') {
          notifyNative = notify
          respond({ id, result: { turn: { id: 'turn-1' } } })
          notify({
            id: 'foreground-interaction',
            method:
              kind === 'permission'
                ? 'item/commandExecution/requestApproval'
                : 'item/tool/requestUserInput',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              itemId: 'tool-1',
              command: ['pwd'],
              cwd: '/project',
              availableDecisions: ['accept', 'cancel'],
              questions: [{ id: 'choice', question: 'Which target?', options: [{ label: 'A' }] }],
            },
          })
        } else if (method === 'turn/interrupt') {
          interruptions.push(Reflect.get(request, 'params') as object)
          respond({ id, result: {} })
        } else if (id === 'foreground-interaction') responses.push(request)
      })
      const waitForUser = <T>(signal: AbortSignal): Promise<T> => {
        interactionSignal = signal
        return new Promise<T>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Interaction withdrawn.')), {
            once: true,
          })
        })
      }
      const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
      const consume = collectRun(
        adapter,
        {
          host: {
            lifecycle: {
              recordNativeEvidence: (fact) => evidence.push(fact.kind),
            },
            interactions: {
              requestPermission: (_request, signal) => waitForUser<string>(signal),
              requestUserInput: (_request, signal) => waitForUser(signal),
            },
          },
        },
        controller.signal,
      ).catch((error: unknown) => error)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(interactionSignal).toBeDefined()
        expect(interactionSignal?.aborted).toBe(false)
        controller.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(await consume).toMatchObject({ kind: 'unknown_delivery' })
        expect(interactionSignal?.aborted).toBe(true)
        expect(interruptions).toEqual([{ threadId: 'thread-1', turnId: 'turn-1' }])
        expect(responses).toHaveLength(1)
        expect(responses[0]).toMatchObject({
          id: 'foreground-interaction',
          error: { code: -32_601 },
        })
        expect(responses[0]).not.toHaveProperty('result')
        expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
        expect(evidence).not.toContain('ended')
        notifyNative!({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } },
        })
        await vi.advanceTimersByTimeAsync(0)
        expect(adapter.hasActiveBackgroundWork('run-1')).toBe(false)
        expect(evidence.at(-1)).toBe('ended')
      } finally {
        await adapter.dispose()
      }
    })
  }

  it('retains a live foreground approval after observation failure without cancelling or replaying its native task', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const methods: string[] = []
    const responses: object[] = []
    let notifyNative: ((notification: object) => void) | undefined
    let interactionSignal: AbortSignal | undefined
    let allow: (() => void) | undefined
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (typeof method === 'string') methods.push(method)
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notifyNative = notify
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          id: 'retained-approval',
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'command-1',
            command: ['pwd'],
            cwd: '/project',
            availableDecisions: ['accept', 'cancel'],
          },
        })
      } else if (id === 'retained-approval') responses.push(request)
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const consume = collectRun(
      adapter,
      {
        host: {
          interactions: {
            requestPermission: (request, signal) => {
              interactionSignal = signal
              const action = request.actions?.find((candidate) => candidate.kind === 'allow')
              if (!action) throw new Error('Missing current-call action')
              return new Promise<string>((resolve) => {
                allow = () => resolve(action.id)
              })
            },
          },
        },
      },
      controller.signal,
    ).catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(allow).toBeDefined()
      notifyNative!({
        method: 'error',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          message: 'Native stream observation failed.',
        },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(await consume).toMatchObject({ kind: 'unknown_delivery' })
      expect(controller.signal.aborted).toBe(false)
      expect(interactionSignal?.aborted).toBe(false)
      expect(responses).toEqual([])
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      expect(methods.filter((method) => method === 'turn/start')).toHaveLength(1)
      expect(methods).not.toContain('turn/interrupt')
      allow!()
      await vi.advanceTimersByTimeAsync(0)
      expect(responses).toHaveLength(1)
      expect(responses[0]).toMatchObject({
        id: 'retained-approval',
        result: { decision: 'accept' },
      })
      notifyNative!({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps a child approval and Hook independently owned when its foreground Run is stopped', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const interruptions: object[] = []
    const responses: object[] = []
    let notifyNative: ((notification: object) => void) | undefined
    let childSignal: AbortSignal | undefined
    let allow: (() => void) | undefined
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        notifyNative = notify
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          method: 'hook/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            run: { id: 'hook-1', status: 'running' },
          },
        })
        notify({
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'spawn-1',
              type: 'collabAgentToolCall',
              tool: 'spawnAgent',
              senderThreadId: 'thread-1',
              receiverThreadIds: ['child-1'],
              agentsStates: { 'child-1': { status: 'running' } },
            },
          },
        })
        notify({
          method: 'turn/started',
          params: { threadId: 'child-1', turn: { id: 'child-turn-1' } },
        })
        notify({
          id: 'child-approval',
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId: 'child-1',
            turnId: 'child-turn-1',
            itemId: 'child-command',
            command: ['pwd'],
            cwd: '/project',
            availableDecisions: ['accept', 'cancel'],
          },
        })
      } else if (method === 'turn/interrupt') {
        interruptions.push(Reflect.get(request, 'params') as object)
        respond({ id, result: {} })
      } else if (id === 'child-approval') responses.push(request)
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const consume = collectRun(
      adapter,
      {
        host: {
          interactions: {
            requestPermission: (request, signal) => {
              childSignal = signal
              const action = request.actions?.find((candidate) => candidate.kind === 'allow')
              if (!action) throw new Error('Missing current-call action')
              return new Promise<string>((resolve) => {
                allow = () => resolve(action.id)
              })
            },
          },
        },
      },
      controller.signal,
    ).catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(allow).toBeDefined()
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(await consume).toMatchObject({ kind: 'unknown_delivery' })
      expect(childSignal?.aborted).toBe(false)
      expect(responses).toEqual([])
      expect(interruptions).toEqual([{ threadId: 'thread-1', turnId: 'turn-1' }])
      notifyNative!({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      expect(childSignal?.aborted).toBe(false)
      allow!()
      await vi.advanceTimersByTimeAsync(0)
      expect(responses).toHaveLength(1)
      expect(responses[0]).toMatchObject({ id: 'child-approval', result: { decision: 'accept' } })
      notifyNative!({
        method: 'turn/completed',
        params: { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      notifyNative!({
        method: 'hook/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          run: { id: 'hook-1', status: 'completed' },
        },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.hasActiveBackgroundWork('run-1')).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('publishes 100 terminal facts within the 100 ms critical-path budget', async () => {
    let turnCount = 0
    let terminalSentAt = 0
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id')
      const method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') {
        respond({ id, result: { thread: { id: 'thread-1' }, model: 'gpt-test' } })
      } else if (method === 'turn/start') {
        turnCount += 1
        const turnId = `turn-${turnCount}`
        respond({ id, result: { turn: { id: turnId } } })
        terminalSentAt = performance.now()
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: turnId, status: 'completed' } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const latencies: number[] = []

    for (let index = 0; index < 100; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- The lifecycle fixture is intentionally sequential.
      for await (const event of adapter.run(
        {
          runId: `run-${index}`,
          sessionId: 'session-1',
          ...(index > 0 ? { nativeSessionId: 'thread-1' } : {}),
          cwd: '/project',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: 'session-1',
            message: { id: `message-${index}`, content: 'Hello' },
            comments: [],
          },
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )) {
        if (event.type === 'turn.completed') {
          latencies.push(performance.now() - terminalSentAt)
        }
      }
    }

    const p95 = latencies.toSorted((left, right) => left - right)[94] ?? Number.POSITIVE_INFINITY
    expect(latencies).toHaveLength(100)
    expect(p95).toBeLessThan(100)
    await adapter.dispose()
    expect(adapter.diagnostics()).toMatchObject({
      pendingRequests: 0,
      queuedMessages: 0,
      queuedOutboundFrames: 0,
      open: false,
    })
  })

  it('recovers a reliable completed native Turn by the original client request without sending a task', async () => {
    const methods: string[] = []
    const child = fakeCodexProcess((request, respond) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      methods.push(String(method))
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/read') {
        respond({ id, result: { thread: { id: 'thread-1', status: { type: 'notLoaded' } } } })
      } else if (method === 'thread/turns/list') {
        respond({
          id,
          result: {
            data: [
              {
                id: 'turn-recovered',
                status: 'completed',
                startedAt: 1,
                completedAt: 2,
                durationMs: 1,
                error: null,
              },
            ],
            nextCursor: null,
          },
        })
      } else if (method === 'thread/items/list') {
        const params = Reflect.get(request, 'params') as { cursor?: string; limit: number }
        const offset = Number(params.cursor ?? 0)
        respond({
          id,
          result: {
            data: [
              {
                turnId: 'turn-recovered',
                item: { type: 'userMessage', id: 'user-1', clientId: 'run-1', content: [] },
              },
              {
                turnId: 'turn-recovered',
                item: { type: 'agentMessage', id: 'assistant-1', text: 'Recovered response' },
              },
            ].slice(offset, offset + params.limit),
            nextCursor: offset + params.limit < 2 ? String(offset + params.limit) : null,
          },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await expect(
        adapter.probeNativeStatus(
          {
            agentId: 'codex',
            runId: 'run-1',
            requestId: 'run-1',
            sessionId: 'session-1',
            bindingGeneration: 1,
            nativeSessionId: 'thread-1',
            cwd: '/project',
            model: null,
            effort: null,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: { nativeTurnId: 'turn-recovered', requestId: 'run-1' },
        output: {
          outputId: 'run-1:assistant',
          text: 'Recovered response',
          completeness: 'complete',
        },
      })
      expect(methods).not.toContain('thread/resume')
      expect(methods).not.toContain('turn/start')
    } finally {
      await adapter.dispose()
    }
  })

  it('refuses oversized native status evidence without declaring the request ended', async () => {
    let child: ChildProcessWithoutNullStreams
    child = fakeCodexProcess((request, respond) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/read')
        respond({ id, result: { thread: { id: 'thread-1', status: { type: 'notLoaded' } } } })
      else if (method === 'thread/turns/list') {
        ;(child.stdout as PassThrough).write(Buffer.alloc(CODEX_MAX_FRAME_BYTES + 1, 0x61))
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await expect(
        adapter.probeNativeStatus(
          {
            agentId: 'codex',
            runId: 'run-1',
            requestId: 'run-1',
            sessionId: 'session-1',
            bindingGeneration: 1,
            nativeSessionId: 'thread-1',
            nativeTurnId: 'turn-1',
            cwd: '/project',
            model: null,
            effort: null,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ kind: 'no_evidence' })
      expect(adapter.diagnostics()).toMatchObject({ open: false, pendingRequests: 0 })
    } finally {
      await adapter.dispose()
    }
  })
})

describe('Codex native Steer receipts', () => {
  it.each([
    [-32601, 'unsupported', 'unsupported'],
    [-32000, 'rejected', 'unknown'],
  ] as const)(
    'isolates steering evidence for RPC error %i without replay',
    async (code, status, evidence) => {
      const fixture = codexSteerFixture((request, respond) =>
        respond({ id: Reflect.get(request, 'id'), error: { code, message: 'declined' } }),
      )
      try {
        await fixture.ready()
        expect(await fixture.steer()).toMatchObject({ status })
        expect(fixture.adapter.diagnostics().capabilities?.steering).toBe(evidence)
        expect(fixture.methods.filter((method) => method === 'turn/steer')).toHaveLength(1)
        expect(fixture.phases).toEqual(['possibly_sent', 'rejected'])
        await fixture.finish()
      } finally {
        await fixture.dispose()
      }
    },
  )

  it('keeps an ACK accepted until the exact root Turn and clientId are incorporated once', async () => {
    const fixture = codexSteerFixture((request, respond) =>
      respond({ id: Reflect.get(request, 'id'), result: { turnId: 'turn-1' } }),
    )
    try {
      await fixture.ready()
      await expect(fixture.steer()).resolves.toEqual({ status: 'accepted' })
      expect(fixture.phases).toEqual(['possibly_sent', 'accepted'])
      expect(fixture.consumed).not.toHaveBeenCalled()
      for (const event of [
        fixture.inputEvent({ method: 'item/started' }),
        fixture.inputEvent({ threadId: 'another-thread' }),
        fixture.inputEvent({ turnId: 'another-turn' }),
        fixture.inputEvent({ type: 'agentMessage' }),
        fixture.inputEvent({ clientId: randomUUID() }),
      ])
        fixture.notify(event)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(fixture.consumed).not.toHaveBeenCalled()
      fixture.notify(fixture.inputEvent())
      fixture.notify(fixture.inputEvent())
      await vi.waitFor(() => expect(fixture.consumed).toHaveBeenCalledTimes(1))
      expect(fixture.consumed).toHaveBeenCalledWith(fixture.inputId, {
        nativeSessionId: 'thread-1',
        nativeTurnId: 'turn-1',
        executorId: expect.any(String),
      })
      // Codex's long-lived root observer owns this proof, not the RPC callback.
      expect(fixture.rpcConsumption).not.toHaveBeenCalled()
      await fixture.finish()
    } finally {
      await fixture.dispose()
    }
  })

  it.each(['negative', 'lost'] as const)(
    'retains incorporation observed before a %s ACK without resending',
    async (ack) => {
      const requestAbort = new AbortController()
      const fixture = codexSteerFixture((request, respond, notify) => {
        notify(fixture.inputEvent())
        if (ack === 'negative')
          respond({
            id: Reflect.get(request, 'id'),
            error: { code: -32000, message: 'Late error' },
          })
      })
      try {
        await fixture.ready()
        const delivery = fixture.steer(requestAbort.signal)
        await vi.waitFor(() => expect(fixture.consumed).toHaveBeenCalledTimes(1))
        if (ack === 'lost') requestAbort.abort()
        await expect(delivery).resolves.toEqual({ status: 'accepted' })
        expect(fixture.phases).toEqual(['possibly_sent'])
        expect(fixture.methods.filter((method) => method === 'turn/steer')).toHaveLength(1)
        await fixture.finish()
      } finally {
        requestAbort.abort()
        await fixture.dispose()
      }
    },
  )

  it('keeps observing exact incorporation after foreground cancellation', async () => {
    const fixture = codexSteerFixture((request, respond) =>
      respond({ id: Reflect.get(request, 'id'), result: { turnId: 'turn-1' } }),
    )
    try {
      await fixture.ready()
      await fixture.steer()
      fixture.controller.abort()
      expect(await fixture.outcome).toMatchObject({ kind: 'unknown_delivery' })
      expect(fixture.adapter.hasActiveBackgroundWork('run-1')).toBe(true)
      fixture.notify(fixture.inputEvent())
      await vi.waitFor(() => expect(fixture.consumed).toHaveBeenCalledTimes(1))
      await fixture.finish('interrupted')
      expect(fixture.evidence).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'ended', outcome: 'interrupted' }),
      )
    } finally {
      await fixture.dispose()
    }
  })

  it('does not allocate answer slots for empty native items and still records the ending', async () => {
    const fixture = codexSteerFixture()
    try {
      await fixture.ready()
      for (let index = 0; index < 256; index += 1)
        fixture.notify({
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: { type: 'agentMessage', id: `empty-${index}`, text: '' },
          },
        })
      fixture.notify({
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { type: 'agentMessage', id: 'actual-answer', text: 'Complete answer' },
        },
      })
      await fixture.finish()
      expect(fixture.failure).not.toHaveBeenCalled()
      expect(fixture.events).toContainEqual(
        expect.objectContaining({
          type: 'text.completed',
          text: 'Complete answer',
        }),
      )
      expect(fixture.evidence).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ended',
          outcome: 'completed',
          output: expect.objectContaining({ text: 'Complete answer', completeness: 'complete' }),
        }),
      )
    } finally {
      await fixture.dispose()
    }
  })

  it('preserves control receipts when a real answer-item limit fails projection', async () => {
    const fixture = codexSteerFixture((request, respond) =>
      respond({ id: Reflect.get(request, 'id'), result: { turnId: 'turn-1' } }),
    )
    try {
      await fixture.ready()
      await fixture.steer()
      for (let index = 0; index < 129; index += 1)
        fixture.notify({
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: { type: 'agentMessage', id: `answer-${index}`, text: 'Nonempty' },
          },
        })
      await vi.waitFor(() => expect(fixture.failure).toHaveBeenCalledTimes(1))
      fixture.notify(fixture.inputEvent())
      await fixture.finish()
      expect(fixture.consumed).toHaveBeenCalledTimes(1)
      expect(fixture.evidence).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ended',
          source: 'live_terminal',
          outcome: 'completed',
        }),
      )
      expect(fixture.events).not.toContainEqual(expect.objectContaining({ type: 'turn.completed' }))
    } finally {
      await fixture.dispose()
    }
  })

  it('cold-reads only exact input identities and leaves the independent root check unproven', async () => {
    const matched = randomUUID(),
      absent = randomUUID(),
      wrongTurn = randomUUID()
    const methods: string[] = []
    const entries = [
      { turnId: 'other-turn', item: { type: 'userMessage', clientId: wrongTurn } },
      { turnId: 'turn-1', item: { type: 'agentMessage', clientId: absent } },
      { turnId: 'turn-1', item: { type: 'userMessage', clientId: matched } },
      { turnId: 'turn-1', item: { type: 'userMessage', clientId: matched } },
    ]
    const child = fakeCodexProcess((request, respond) => {
      const id = Reflect.get(request, 'id'),
        method = String(Reflect.get(request, 'method'))
      methods.push(method)
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/read')
        respond({ id, result: { thread: { id: 'thread-1', status: { type: 'notLoaded' } } } })
      else if (method === 'thread/turns/list')
        respond({ id, result: { data: [], nextCursor: null } })
      else if (method === 'thread/items/list') {
        const params = Reflect.get(request, 'params') as {
          threadId: string
          turnId: string
          cursor?: string
          limit: number
        }
        if (params.threadId !== 'thread-1' || params.turnId !== 'turn-1')
          throw new Error('Receipt reader escaped its exact native Turn')
        const offset = Number(params.cursor ?? 0)
        respond({
          id,
          result: {
            data: entries.slice(offset, offset + params.limit),
            nextCursor:
              offset + params.limit < entries.length ? String(offset + params.limit) : null,
          },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const consumption = vi.fn<AgentNativeInputProbeInput['recordConsumption']>()
    const probe: AgentNativeInputProbeInput = {
      agentId: 'codex',
      runId: 'run-1',
      requestId: 'run-1',
      sessionId: 'session-1',
      bindingGeneration: 1,
      nativeSessionId: 'thread-1',
      nativeTurnId: 'turn-1',
      cwd: '/project',
      model: null,
      effort: null,
      unresolvedInputIds: [matched, absent, wrongTurn],
      recordConsumption: consumption,
    }
    try {
      const checking = adapter.beginNativeInputsCheck(probe, new AbortController().signal)
      await checking.result
      await checking.physicalCompletion
      expect(consumption.mock.calls).toEqual([[matched]])
      await expect(
        adapter.probeNativeStatus(probe, new AbortController().signal),
      ).resolves.toMatchObject({ kind: 'no_evidence' })
      expect(methods).not.toContain('turn/start')
      expect(methods).not.toContain('turn/steer')
      expect(methods).not.toContain('thread/resume')
      expect(adapter.hasActiveBackgroundWork()).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })
})

function codexSteerFixture(onSteer?: Parameters<typeof fakeCodexProcess>[0]) {
  const inputId = randomUUID(),
    controller = new AbortController(),
    methods: string[] = []
  const consumed =
    vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordInputConsumption']
      >
    >()
  const rpcConsumption = vi.fn<AgentSteerInput['recordConsumption']>()
  const dispatch =
    vi.fn<
      NonNullable<NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordDispatch']>
    >()
  const evidence =
    vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordNativeEvidence']
      >
    >()
  const failure =
    vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordOutputFailure']
      >
    >()
  const phases: string[] = [],
    events: NormalizedAgentEvent[] = []
  let notifyNative: ((event: object) => void) | undefined
  const child = fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    methods.push(method)
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
    else if (method === 'turn/start') {
      notifyNative = notify
      respond({ id, result: { turn: { id: 'turn-1' } } })
    } else if (method === 'turn/steer') {
      const params: object = Reflect.get(request, 'params')
      if (
        Reflect.get(params, 'threadId') !== 'thread-1' ||
        Reflect.get(params, 'expectedTurnId') !== 'turn-1' ||
        Reflect.get(params, 'clientUserMessageId') !== inputId
      )
        throw new Error('Steer escaped its exact native input scope')
      onSteer?.(request, respond, notify)
    } else if (method === 'turn/interrupt') respond({ id, result: {} })
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  const outcome = collectRun(
    adapter,
    {
      nativeGeneration: 'generation-1',
      bindingGeneration: 1,
      host: {
        lifecycle: {
          recordDispatch: dispatch,
          recordInputConsumption: consumed,
          recordNativeEvidence: evidence,
          recordOutputFailure: failure,
        },
      },
    },
    controller.signal,
    (event) => events.push(event),
  ).catch((error: unknown) => error)
  const notify = (event: object) => {
    if (!notifyNative) throw new Error('Native fixture has not started')
    notifyNative(event)
  }
  return {
    adapter,
    inputId,
    controller,
    methods,
    consumed,
    rpcConsumption,
    evidence,
    failure,
    phases,
    events,
    outcome,
    notify,
    inputEvent: (
      overrides: {
        method?: string
        threadId?: string
        turnId?: string
        type?: string
        clientId?: string
      } = {},
    ) => ({
      method: overrides.method ?? 'item/completed',
      params: {
        threadId: overrides.threadId ?? 'thread-1',
        turnId: overrides.turnId ?? 'turn-1',
        item: {
          id: 'steered-user',
          type: overrides.type ?? 'userMessage',
          clientId: overrides.clientId ?? inputId,
          content: [],
        },
      },
    }),
    ready: () =>
      vi.waitFor(() =>
        expect(dispatch).toHaveBeenCalledWith('accepted', 'thread-1', expect.any(String)),
      ),
    steer: (signal = new AbortController().signal) =>
      adapter.steer(
        {
          runId: 'run-1',
          inputId,
          nativeSessionId: 'thread-1',
          nativeTurnId: 'turn-1',
          nativeGeneration: 'generation-1',
          bindingGeneration: 1,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: 'session-1',
            message: { id: inputId, content: 'Additional instruction' },
            comments: [],
          },
          recordDispatch: (phase) => phases.push(phase),
          recordConsumption: rpcConsumption,
        },
        signal,
      ),
    finish: async (status: 'completed' | 'interrupted' = 'completed') => {
      notify({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status } },
      })
      await outcome
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork('run-1')).toBe(false))
    },
    dispose: async () => {
      controller.abort()
      await adapter.dispose()
      await outcome
    },
  }
}

describe('Codex Native display metadata', () => {
  it('keeps the metadata deadline absolute while a real native approval is waiting', async () => {
    let release: (() => void) | undefined
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          id: 'waiting-approval',
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'command-1',
            command: ['pwd'],
            cwd: '/project',
            availableDecisions: ['accept', 'cancel'],
          },
        })
      } else if (id === 'waiting-approval')
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      // thread/read is silent while the independent permission remains pending.
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    const run = collectRun(adapter, {
      host: {
        interactions: {
          requestPermission: (request) =>
            new Promise((settle) => {
              const action = request.actions?.find((candidate) => candidate.kind === 'allow')
              if (!action) throw new Error('Missing current-call action')
              release = () => settle(action.id)
            }),
        },
      },
    })
    try {
      await vi.waitFor(() => expect(release).toBeDefined())
      vi.useFakeTimers()
      const name = adapter.setNativeTitle(
        {
          nativeSessionId: 'thread-1',
          cwd: '/project',
          title: '[Pact] Project · Saved',
          isCurrent: () => true,
        },
        new AbortController().signal,
      )
      await vi.advanceTimersByTimeAsync(CODEX_TITLE_TIMEOUT_MS)
      expect(await name).toBe('unavailable')
      expect(adapter.diagnostics().pendingRequests).toBe(0)
      release!()
      await run
    } finally {
      release?.()
      const disposed = adapter.dispose()
      await vi.runAllTimersAsync()
      await disposed
    }
  })

  it('never creates a process just to name an unavailable Native context', async () => {
    const create = vi.fn<() => ChildProcessWithoutNullStreams>()
    const adapter = new CodexAgentAdapter('/fake/codex', create)
    try {
      expect(
        await adapter.setNativeTitle(
          {
            nativeSessionId: 'thread-1',
            cwd: '/project',
            title: '[Pact] Project · Title',
            isCurrent: () => true,
          },
          new AbortController().signal,
        ),
      ).toBe('unavailable')
      expect(create).not.toHaveBeenCalled()
    } finally {
      await adapter.dispose()
    }
  })

  it('changes only metadata, skips an identical name, and never imports long prefixed names', async () => {
    const methods: string[] = []
    let name = 'Native first title'
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = String(Reflect.get(request, 'method'))
      methods.push(method)
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start')
        respond({ id, result: { thread: { id: 'thread-1', name } } })
      else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      } else if (method === 'thread/read')
        respond({ id, result: { thread: { id: 'thread-1', name } } })
      else if (method === 'thread/name/set') {
        name = Reflect.get(Reflect.get(request, 'params'), 'name')
        respond({ id, result: {} })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await collectRun(adapter)
      const signal = new AbortController().signal
      const observation =
        vi.fn<
          NonNullable<
            NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['observeNativeTitle']
          >
        >()
      expect(
        await adapter.enrichTitle(
          {
            runId: 'run-1',
            sessionId: 'session-1',
            nativeSessionId: 'thread-1',
            cwd: '/project',
            observeNativeTitle: observation,
          },
          signal,
        ),
      ).toBe('Native first title')
      expect(observation).toHaveBeenLastCalledWith('thread-1', 'Native first title')
      const input = {
        nativeSessionId: 'thread-1',
        cwd: '/project',
        title: `[Pact] ${'Project'.repeat(30)} · Saved title`,
        isCurrent: () => true,
      }
      expect(await adapter.setNativeTitle(input, signal)).toBe('synchronized')
      expect(await adapter.setNativeTitle(input, signal)).toBe('synchronized')
      expect(
        await adapter.enrichTitle(
          {
            runId: 'run-1',
            sessionId: 'session-1',
            nativeSessionId: 'thread-1',
            cwd: '/project',
            observeNativeTitle: observation,
          },
          signal,
        ),
      ).toBeUndefined()
      expect(observation).toHaveBeenLastCalledWith('thread-1', undefined)
      expect(methods.filter((method) => method === 'thread/name/set')).toHaveLength(1)
      expect(methods.filter((method) => method === 'turn/start')).toHaveLength(1)
      expect(methods.filter((method) => method === 'thread/start')).toHaveLength(1)
      expect(methods).not.toContain('thread/resume')
      expect(adapter.diagnostics().pendingRequests).toBe(0)
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps an unacknowledged write unknown and blocks another write in that executor', async () => {
    let names = 0
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
      else if (method === 'turn/start') {
        respond({ id, result: { turn: { id: 'turn-1' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        })
      } else if (method === 'thread/read')
        respond({ id, result: { thread: { id: 'thread-1', name: 'Native title' } } })
      else if (method === 'thread/name/set') names += 1 // Delivered; intentionally lose its ACK.
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await collectRun(adapter)
      vi.useFakeTimers()
      const input = {
        nativeSessionId: 'thread-1',
        cwd: '/project',
        title: '[Pact] Project · First',
        isCurrent: () => true,
      }
      const outcome = adapter.setNativeTitle(input, new AbortController().signal)
      await vi.advanceTimersByTimeAsync(CODEX_TITLE_TIMEOUT_MS)
      expect(await outcome).toBe('unknown_delivery')
      expect(
        await adapter.setNativeTitle(
          { ...input, title: '[Pact] Project · Latest' },
          new AbortController().signal,
        ),
      ).toBe('unknown_delivery')
      expect(names).toBe(1)
      expect(adapter.diagnostics().pendingRequests).toBe(0)
    } finally {
      const disposed = adapter.dispose()
      await vi.runAllTimersAsync()
      await disposed
    }
  })
})

it.each([false, true])(
  'caps physical disposal without a settlement window, late startup: %s',
  async (late) => {
    const child = completedCapabilityActor()
    const close = vi.fn<(deadlineAt?: number) => Promise<void>>(async () => {
      child.kill()
    })
    const starting = Promise.withResolvers<{
      child: ChildProcessWithoutNullStreams
      close: typeof close
    }>()
    const factory = vi.fn<
      () => Promise<{ child: ChildProcessWithoutNullStreams; close: typeof close }>
    >(async () => (late ? starting.promise : { child, close }))
    const adapter = new CodexAgentAdapter('/owned/codex', factory, { storageRoot: '/owned/native' })
    const run = collectRun(adapter).catch((error: unknown) => error)
    try {
      await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce())
      if (!late) await run
      const deadlineAt = Date.now() + 2900
      const disposal = adapter.dispose({ flushDeadlineAt: deadlineAt })
      starting.resolve({ child, close })
      await disposal
      expect(close).toHaveBeenCalledExactlyOnceWith(deadlineAt)
      await run
    } finally {
      starting.resolve({ child, close })
      child.kill()
      await adapter.dispose()
      await run
    }
  },
)

it('keeps injected live and history process owners in control before EOF or root signals', async () => {
  const owners: Array<{ child: ChildProcessWithoutNullStreams; close: ReturnType<typeof vi.fn> }> =
    []
  const factory = () => {
    const child = completedCapabilityActor()
    const close = vi.fn<() => Promise<void>>(async () => {
      expect(child.stdin.writableEnded).toBe(false)
      const exited = new Promise<void>((done) => child.once('exit', () => done()))
      child.kill()
      await exited
    })
    const owned = { child, close }
    owners.push(owned)
    return owned
  }
  const adapter = new CodexAgentAdapter('/owned/codex', factory, { storageRoot: '/owned/native' })
  try {
    await collectRun(adapter)
    await expect(
      adapter.prepareNativeFork(nativeLaunchForkSource(), new AbortController().signal),
    ).rejects.toThrow(/Native|native|Codex/u)
    expect(owners).toHaveLength(2)
    expect(owners[0]!.close).not.toHaveBeenCalled()
    expect(owners[1]!.close).toHaveBeenCalledOnce()
    await adapter.dispose()
    expect(owners[0]!.close).toHaveBeenCalledOnce()
    expect(owners[1]!.close).toHaveBeenCalledOnce()
  } finally {
    await adapter.dispose()
  }
})

it.each([false, true])(
  'waits for a late owned startup and preserves cleanup failure: %s',
  async (rejectClose) => {
    type Owned = { child: ChildProcessWithoutNullStreams; close: () => Promise<void> }
    let provide: ((value: Owned) => void) | undefined
    let settleClose: (() => void) | undefined
    const pending = new Promise<Owned>((done) => {
      provide = done
    })
    const closeGate = new Promise<void>((done) => {
      settleClose = done
    })
    const factory = vi.fn<() => Promise<Owned>>(() => pending)
    const child = completedCapabilityActor()
    const failure = new Error('Owned fixture physical cleanup is unconfirmed')
    let rpc = false
    child.stdin.on('data', () => {
      rpc = true
    })
    const close = vi.fn<() => Promise<void>>(async () => {
      await closeGate
      if (rejectClose) throw failure
      child.kill()
    })
    const adapter = new CodexAgentAdapter('/owned/codex', factory, { storageRoot: '/owned/native' })
    const run = collectRun(adapter).catch((error: unknown) => error)
    await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce())
    let disposed = false
    const disposal = adapter.dispose().then(
      () => {
        disposed = true
        return null
      },
      (error: unknown) => error,
    )
    try {
      provide!({ child, close })
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
      expect(disposed).toBe(false)
      expect(rpc).toBe(false)
      settleClose!()
      expect(await disposal).toBe(rejectClose ? failure : null)
      expect(disposed).toBe(!rejectClose)
      await run
      expect(rpc).toBe(false)
    } finally {
      settleClose!()
      child.kill()
      await run
      await adapter.dispose().catch(() => undefined)
    }
  },
)

it.each([false, true])(
  'reserves pending inspection and still closes its independent live owner: %s',
  async (rejectReaderClose) => {
    type Owned = { child: ChildProcessWithoutNullStreams; close: () => Promise<void> }
    const live = completedCapabilityActor(),
      reader = completedCapabilityActor()
    let provide: ((value: Owned) => void) | undefined
    let settleClose: (() => void) | undefined
    const pending = new Promise<Owned>((done) => {
      provide = done
    })
    const closeGate = new Promise<void>((done) => {
      settleClose = done
    })
    let calls = 0,
      readerRpc = false,
      liveReads = 0
    live.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').trim().split('\n'))
        if (JSON.parse(line).method === 'thread/read') liveReads++
    })
    reader.stdin.on('data', () => {
      readerRpc = true
    })
    const readerClose = vi.fn<() => Promise<void>>(async () => {
      await closeGate
      if (rejectReaderClose) throw new Error('Owned reader physical cleanup is unconfirmed')
      reader.kill()
    })
    const liveClose = vi.fn<() => Promise<void>>(async () => {
      live.kill()
    })
    const factory = (): Owned | Promise<Owned> => {
      calls++
      return calls === 1
        ? {
            child: live,
            close: liveClose,
          }
        : pending
    }
    const adapter = new CodexAgentAdapter('/owned/codex', factory, { storageRoot: '/owned/native' })
    await collectRun(adapter)
    const inspecting = adapter
      .prepareNativeFork(nativeLaunchForkSource(), new AbortController().signal)
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(calls).toBe(2))
    await expect(
      adapter.prepareNativeFork(nativeLaunchForkSource(), new AbortController().signal),
    ).rejects.toThrow('native history reader is unavailable')
    expect(calls).toBe(2)
    let disposed = false
    const beforeDisposalReads = liveReads
    const probing = rejectReaderClose
      ? Promise.resolve(undefined)
      : adapter.probeNativeStatus(
          {
            sessionId: 'session-1',
            agentId: 'codex',
            requestId: 'run-1',
            runId: 'run-1',
            nativeSessionId: 'thread-1',
            nativeTurnId: 'turn-1',
            bindingGeneration: 1,
            cwd: '/project',
            model: null,
            effort: null,
          },
          new AbortController().signal,
        )
    // The already-started probe crosses its cached-connection await before disposal.
    const disposal = Promise.resolve()
      .then(() => adapter.dispose())
      .then(
        () => {
          disposed = true
          return null
        },
        (error: unknown) => error,
      )
    try {
      provide!({ child: reader, close: readerClose })
      await vi.waitFor(() => expect(readerClose).toHaveBeenCalledOnce())
      expect(disposed).toBe(false)
      expect(readerRpc).toBe(false)
      await probing
      expect(liveReads).toBe(beforeDisposalReads)
      const beforeReads = liveReads
      if (!rejectReaderClose) {
        // oxlint-disable-next-line vitest/no-conditional-expect -- Only the non-rejected cleanup variant starts this second check after disposal.
        await expect(
          adapter.probeNativeStatus(
            {
              sessionId: 'session-1',
              agentId: 'codex',
              requestId: 'run-1',
              runId: 'run-1',
              nativeSessionId: 'thread-1',
              nativeTurnId: 'turn-1',
              bindingGeneration: 1,
              cwd: '/project',
              model: null,
              effort: null,
            },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ kind: 'agent_process_crash' })
      }
      expect(liveReads).toBe(beforeReads)
      settleClose!()
      await inspecting
      const outcome = await disposal
      expect(outcome).toEqual(
        rejectReaderClose ? new Error('Owned reader physical cleanup is unconfirmed') : null,
      )
      expect(liveClose).toHaveBeenCalledOnce()
      expect(disposed).toBe(!rejectReaderClose)
      expect(readerRpc).toBe(false)
    } finally {
      settleClose!()
      live.kill()
      reader.kill()
      await inspecting
      await disposal
      await adapter.dispose().catch(() => undefined)
    }
  },
)

describe('Codex background Stop', () => {
  it.each(['invalid-child-status', 'missing-child-status'] as const)(
    'retains children after %s notifications and a failed interrupt',
    async (mode) => {
      const fixture = backgroundStopFixture(mode)
      try {
        await fixture.ready()
        await expect(
          fixture.adapter.stopBackgroundWork(
            'run-1',
            fixture.adapter.executorId,
            fixture.controller.signal,
          ),
        ).rejects.toThrow('Native interruption could not be confirmed.')
        expect(fixture.adapter.hasActiveBackgroundWork('run-1')).toBe(true)
        await expect(
          fixture.adapter.stopBackgroundWork(
            'run-1',
            fixture.adapter.executorId,
            fixture.controller.signal,
          ),
        ).resolves.toBeUndefined()
        expect(fixture.interruptions).toEqual([
          { threadId: 'child-1', turnId: 'child-turn-1' },
          { threadId: 'child-1', turnId: 'child-turn-1' },
          { threadId: 'child-2', turnId: 'child-turn-2' },
        ])
        expect(fixture.adapter.hasActiveBackgroundWork('run-1')).toBe(false)
      } finally {
        await fixture.dispose()
      }
    },
  )

  it('stops every exact child when terminal notifications precede interrupt acknowledgements', async () => {
    const fixture = backgroundStopFixture('terminal-before-ack')
    try {
      await fixture.ready()
      await expect(
        fixture.adapter.stopBackgroundWork(
          'run-1',
          fixture.adapter.executorId,
          fixture.controller.signal,
        ),
      ).resolves.toBeUndefined()
      expect(fixture.interruptions).toEqual([
        { threadId: 'child-1', turnId: 'child-turn-1' },
        { threadId: 'child-2', turnId: 'child-turn-2' },
      ])
      expect(fixture.adapter.hasActiveBackgroundWork('run-1')).toBe(false)
    } finally {
      await fixture.dispose()
    }
  })

  it.each(['wrong-run', 'wrong-executor'] as const)(
    'does not write a background Stop for a %s identity',
    async (identity) => {
      const fixture = backgroundStopFixture('terminal-before-ack')
      try {
        await fixture.ready()
        await expect(
          fixture.adapter.stopBackgroundWork(
            identity === 'wrong-run' ? 'another-run' : 'run-1',
            identity === 'wrong-executor' ? 'another-executor' : fixture.adapter.executorId,
            fixture.controller.signal,
          ),
        ).rejects.toThrow(/no longer available/u)
        expect(fixture.interruptions).toEqual([])
      } finally {
        await fixture.dispose()
      }
    },
  )

  it('admits no overlapping child Stop and releases its witness before the next child', async () => {
    const fixture = backgroundStopFixture('held-first-ack')
    try {
      await fixture.ready()
      const stopping = fixture.adapter
        .stopBackgroundWork('run-1', fixture.adapter.executorId, fixture.controller.signal)
        .then(
          () => 'stopped',
          (error: unknown) => error,
        )
      await vi.waitFor(() => expect(fixture.interruptions).toHaveLength(1))
      await expect(
        fixture.adapter.stopBackgroundWork(
          'run-1',
          fixture.adapter.executorId,
          fixture.controller.signal,
        ),
      ).rejects.toThrow('An exact Codex child interruption is already pending.')
      expect(fixture.interruptions).toEqual([{ threadId: 'child-1', turnId: 'child-turn-1' }])
      fixture.release()
      expect(await stopping).toBe('stopped')
      expect(fixture.interruptions).toEqual([
        { threadId: 'child-1', turnId: 'child-turn-1' },
        { threadId: 'child-2', turnId: 'child-turn-2' },
      ])
      expect(fixture.adapter.hasActiveBackgroundWork('run-1')).toBe(false)
    } finally {
      await fixture.dispose()
    }
  })

  it('releases a failed child Stop witness for a new explicit Stop of remaining work', async () => {
    const fixture = backgroundStopFixture('error-ack')
    try {
      await fixture.ready()
      await expect(
        fixture.adapter.stopBackgroundWork(
          'run-1',
          fixture.adapter.executorId,
          fixture.controller.signal,
        ),
      ).rejects.toThrow('Native interruption could not be confirmed.')
      expect(fixture.interruptions).toEqual([{ threadId: 'child-1', turnId: 'child-turn-1' }])
      await expect(
        fixture.adapter.stopBackgroundWork(
          'run-1',
          fixture.adapter.executorId,
          fixture.controller.signal,
        ),
      ).resolves.toBeUndefined()
      expect(fixture.interruptions).toEqual([
        { threadId: 'child-1', turnId: 'child-turn-1' },
        { threadId: 'child-2', turnId: 'child-turn-2' },
      ])
      expect(fixture.adapter.hasActiveBackgroundWork('run-1')).toBe(false)
    } finally {
      await fixture.dispose()
    }
  })

  it.each(['error-ack', 'replaced-turn', 'closed-connection', 'cancelled', 'unconfirmed'] as const)(
    'retains a %s failure after a child terminal without stopping later children',
    async (mode) => {
      const fixture = backgroundStopFixture(mode)
      try {
        await fixture.ready()
        await expect(
          fixture.adapter.stopBackgroundWork(
            'run-1',
            fixture.adapter.executorId,
            fixture.controller.signal,
          ),
        ).rejects.toThrow(/interrupt|exited|closed|deadline/u)
        expect(fixture.interruptions).toEqual([{ threadId: 'child-1', turnId: 'child-turn-1' }])
      } finally {
        await fixture.dispose()
      }
    },
  )
})

function backgroundStopFixture(
  mode:
    | 'terminal-before-ack'
    | 'invalid-child-status'
    | 'missing-child-status'
    | 'error-ack'
    | 'replaced-turn'
    | 'closed-connection'
    | 'cancelled'
    | 'unconfirmed'
    | 'held-first-ack',
) {
  const controller = new AbortController()
  const interruptions: object[] = []
  let release: (() => void) | undefined
  let child: ChildProcessWithoutNullStreams
  child = fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = Reflect.get(request, 'method')
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start') respond({ id, result: { thread: { id: 'thread-1' } } })
    else if (method === 'turn/start') {
      respond({ id, result: { turn: { id: 'turn-1' } } })
      notify({
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            id: 'spawn-children',
            type: 'collabAgentToolCall',
            tool: 'spawnAgent',
            senderThreadId: 'thread-1',
            receiverThreadIds: ['child-1', 'child-2'],
            agentsStates: { 'child-1': { status: 'running' }, 'child-2': { status: 'running' } },
          },
        },
      })
      for (const index of [1, 2])
        notify({
          method: 'turn/started',
          params: { threadId: `child-${index}`, turn: { id: `child-turn-${index}` } },
        })
      notify({
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { id: 'answer', type: 'agentMessage', text: 'The root reply is complete.' },
        },
      })
      notify({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
      })
    } else if (method === 'turn/interrupt') {
      const params = Reflect.get(request, 'params') as { threadId: string; turnId: string }
      interruptions.push(params)
      if (
        (mode === 'invalid-child-status' || mode === 'missing-child-status') &&
        interruptions.length === 1
      ) {
        for (const index of [1, 2])
          notify({
            method: 'turn/completed',
            params: {
              threadId: `child-${index}`,
              turn: {
                id: `child-turn-${index}`,
                ...(mode === 'invalid-child-status' ? { status: 'inProgress' } : {}),
              },
            },
          })
        respond({ id, error: { code: -32000, message: 'The native Stop was refused.' } })
        return
      }
      if (mode === 'unconfirmed') {
        notify({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: { id: 'another-turn', status: 'interrupted' },
          },
        })
        return
      }
      notify({
        method: 'turn/completed',
        params: {
          threadId: params.threadId,
          turn: { id: params.turnId, status: 'interrupted' },
        },
      })
      if (mode === 'replaced-turn')
        notify({
          method: 'turn/started',
          params: { threadId: params.threadId, turn: { id: 'replacement-turn' } },
        })
      if (mode === 'closed-connection') {
        child.kill()
        return
      }
      if (mode === 'cancelled') controller.abort()
      if (mode === 'held-first-ack' && interruptions.length === 1) {
        release = () => respond({ id, result: {} })
        return
      }
      respond(
        mode === 'error-ack' && interruptions.length === 1
          ? { id, error: { code: -32000, message: 'The native Stop was refused.' } }
          : { id, result: {} },
      )
    }
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  const outcome = collectRun(adapter)
  return {
    adapter,
    controller,
    interruptions,
    release: () => {
      if (!release) throw new Error('The child interrupt has not been dispatched')
      release()
    },
    ready: async () => {
      await outcome
      expect(adapter.backgroundWork('run-1', adapter.executorId)).toBe('stoppable')
    },
    dispose: async () => {
      controller.abort()
      await adapter.dispose()
      await outcome
    },
  }
}

it('keeps the exact foreground cancellation observable until the App shutdown proof is complete', async () => {
  const methods: string[] = []
  const controller = new AbortController()
  const proof = Promise.withResolvers<void>()
  let liveEnding = false,
    workDrained = false
  const child = fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    methods.push(method)
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start')
      respond({ id, result: { thread: { id: 'thread-1' }, model: 'gpt-test' } })
    else if (method === 'turn/start') {
      respond({ id, result: { turn: { id: 'turn-1' } } })
      notify({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'answer',
          delta: 'Saved prefix.',
        },
      })
    } else if (method === 'turn/interrupt') {
      respond({ id, result: {} })
      notify({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } },
      })
    }
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  const outcome = collectRun(
    adapter,
    {
      nativeGeneration: 'generation-1',
      bindingGeneration: 1,
      host: {
        lifecycle: {
          recordNativeEvidence: (evidence) => {
            if (
              evidence.kind === 'ended' &&
              evidence.source === 'live_terminal' &&
              evidence.identity.nativeTurnId === 'turn-1'
            )
              liveEnding = true
            if (liveEnding && workDrained) proof.resolve()
          },
        },
        effects: {
          reportNativeEffects: (report) => {
            if (report.state === 'settled' && report.reason === 'native_work_drained')
              workDrained = true
            if (liveEnding && workDrained) proof.resolve()
          },
        },
      },
    },
    controller.signal,
  ).catch((error: unknown) => error)
  try {
    await vi.waitFor(() => expect(methods).toContain('turn/start'))
    const disposal = adapter.dispose({
      flushDeadlineAt: Date.now() + 4000,
      foregroundSettlement: proof.promise,
    })
    controller.abort()
    await vi.waitFor(() =>
      expect({ liveEnding, workDrained }).toEqual({ liveEnding: true, workDrained: true }),
    )
    await disposal
    expect(methods.filter((method) => method === 'turn/interrupt')).toHaveLength(1)
    expect(methods.filter((method) => method === 'turn/start')).toHaveLength(1)
    expect(child.exitCode).not.toBeNull()
  } finally {
    proof.resolve()
    controller.abort()
    await adapter.dispose()
    await outcome
  }
})

async function collectRun(
  adapter: CodexAgentAdapter,
  extra: Partial<AgentRunInput> = {},
  signal: AbortSignal = new AbortController().signal,
  observe?: (event: NormalizedAgentEvent) => void,
): Promise<void> {
  for await (const event of adapter.run(
    {
      runId: 'run-1',
      sessionId: 'session-1',
      cwd: '/project',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId: 'session-1',
        message: { id: 'message-1', content: 'Hello' },
        comments: [],
      },
      model: null,
      effort: null,
      ...extra,
    },
    signal,
  )) {
    // Consume until the Adapter settles.
    observe?.(event)
  }
}

function commandStopItem(id: string, processId = 'own-handle', source = 'unifiedExecStartup') {
  return {
    id,
    processId,
    source,
    type: 'commandExecution',
    command: 'identical-command',
    cwd: '/project',
    status: 'inProgress',
  }
}

function commandStopPacket(
  method: string,
  command: object,
  turnId = 'turn-1',
  threadId = 'thread-1',
) {
  return { method, params: { threadId, turnId, item: command } }
}

function foregroundCommandFixture(options: {
  mode:
    | 'late-completion'
    | 'provisional-handle'
    | 'handle-mismatch'
    | 'oversized-page'
    | 'repeated-cursor'
    | 'missing-handle'
    | 'lost-ack'
    | 'silent-list'
    | 'completed-before-stop'
}) {
  const controller = new AbortController()
  const evidence =
    vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordNativeEvidence']
      >
    >()
  const settled =
    vi.fn<
      NonNullable<NonNullable<NonNullable<AgentRunInput['host']>['effects']>['reportNativeEffects']>
    >()
  const events: NormalizedAgentEvent[] = []
  const methods: string[] = [],
    terminated: string[] = []
  const pages: Array<string | undefined> = [],
    listLimits: number[] = []
  let notifyNative: ((notification: object) => void) | undefined
  const item = commandStopItem,
    packet = commandStopPacket
  const complete = (id: string): void =>
    notifyNative?.(packet('item/completed', { ...item(id), status: 'completed' }))
  const child = fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    const params: object = Reflect.get(request, 'params') ?? {}
    methods.push(method)
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start')
      respond({ id, result: { thread: { id: 'thread-1' }, model: 'gpt-test' } })
    else if (method === 'turn/start') {
      notifyNative = notify
      respond({ id, result: { turn: { id: 'turn-1' } } })
      notify(packet('item/started', item('old-command', 'old-handle'), 'older-turn'))
      notify(
        packet('item/started', item('child-command', 'child-handle'), 'child-turn', 'child-thread'),
      )
      notify(
        packet('item/started', item('old-interaction', 'old-handle', 'unifiedExecInteraction')),
      )
      notify(
        packet('item/completed', {
          ...item('old-interaction', 'old-handle', 'unifiedExecInteraction'),
          status: 'completed',
        }),
      )
      notify(packet('item/started', item('already-completed', 'completed-handle')))
      complete('already-completed')
      notify(
        packet(
          'item/started',
          options.mode === 'provisional-handle'
            ? { ...item('own-command'), processId: null }
            : item('own-command'),
        ),
      )
    } else if (method === 'turn/interrupt') {
      if (options.mode === 'late-completion') complete('own-command')
      complete('already-completed')
      respond({ id, result: {} })
      notify({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } },
      })
    } else if (method === 'thread/backgroundTerminals/list') {
      const cursor = Reflect.get(params, 'cursor')
      pages.push(typeof cursor === 'string' ? cursor : undefined)
      listLimits.push(Reflect.get(params, 'limit'))
      if (options.mode === 'silent-list') return
      const rows = [
        {
          itemId: 'old-command',
          processId: 'old-handle',
          command: 'identical-command',
          cwd: '/project',
        },
        {
          itemId: 'already-completed',
          processId: 'completed-handle',
          command: 'identical-command',
          cwd: '/project',
        },
        {
          itemId: 'own-command',
          processId: options.mode === 'handle-mismatch' ? 'wrong-handle' : 'own-handle',
          command: 'identical-command',
          cwd: '/project',
        },
      ]
      const index = typeof cursor === 'string' ? Number(cursor) : 0
      const result =
        options.mode === 'oversized-page'
          ? { data: [{ ...rows[0], command: 'x'.repeat(64 * 1024) }], nextCursor: null }
          : options.mode === 'missing-handle'
            ? { data: [], nextCursor: null }
            : {
                data: [rows[index]],
                nextCursor:
                  options.mode === 'repeated-cursor' ? '1' : index < 2 ? String(index + 1) : null,
              }
      respond({ id, result })
    } else if (method === 'thread/backgroundTerminals/terminate') {
      terminated.push(Reflect.get(params, 'processId'))
      if (options.mode === 'lost-ack') return
      respond({ id, result: { terminated: true } })
      complete('own-command')
    }
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
  const outcome = collectRun(
    adapter,
    {
      host: {
        lifecycle: {
          recordNativeEvidence: evidence,
        },
        effects: {
          reportNativeEffects: settled,
        },
      },
    },
    controller.signal,
    (event) => events.push(event),
  ).catch((error: unknown) => error)
  return {
    adapter,
    controller,
    evidence,
    settled,
    events,
    methods,
    terminated,
    pages,
    listLimits,
    outcome,
    complete,
    ready: () =>
      vi.waitFor(() =>
        expect(
          events.some(
            (event) => event.type === 'tool.started' && event.toolCallId === 'own-command',
          ),
        ).toBe(true),
      ),
  }
}

function nativeLaunchForkSource() {
  return {
    cwd: '/project',
    nativeSessionId: 'thread-1',
    nativeTurnId: 'turn-1',
    runId: 'run-1',
    bindingGeneration: 1,
    throughSequence: 1,
    deliveryCursor: 0,
    responseHash: 'a'.repeat(64),
  }
}

function featureProcess(inventory?: string): ChildProcessWithoutNullStreams & {
  stdout: PassThrough
  stderr: PassThrough
  kill: (this: void, signal?: NodeJS.Signals | number) => boolean
} {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    kill: vi.fn<(signal?: NodeJS.Signals | number) => boolean>((_signal) => {
      queueMicrotask(() => {
        child.exitCode = 1
        child.emit('exit', 1, 'SIGKILL')
        child.emit('close', 1, 'SIGKILL')
      })
      return true
    }),
  })
  if (inventory !== undefined)
    queueMicrotask(() => {
      child.stdout.write(inventory)
      child.exitCode = 0
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
    })
  return child as unknown as ChildProcessWithoutNullStreams & {
    stdout: PassThrough
    stderr: PassThrough
    kill: (this: void, signal?: NodeJS.Signals | number) => boolean
  }
}

function completedCapabilityActor(): ChildProcessWithoutNullStreams {
  return fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = Reflect.get(request, 'method')
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start')
      respond({
        id,
        result: { thread: { id: 'thread-1' }, model: 'gpt-test', reasoningEffort: 'medium' },
      })
    else if (method === 'turn/start') {
      respond({ id, result: { turn: { id: 'turn-1' } } })
      notify({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
      })
    } else if (method === 'thread/read') respond({ id, result: { thread: { id: 'thread-1' } } })
  })
}

function fakeCodexProcess(
  onRequest: (
    request: object,
    respond: (response: object) => void,
    notify: (notification: object) => void,
  ) => void,
  intercept?: (
    request: object,
    respond: (response: object) => void,
    notify: (notification: object) => void,
  ) => boolean,
): ChildProcessWithoutNullStreams {
  const process = new EventEmitter() as ChildProcessWithoutNullStreams
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.assign(process, {
    spawnReader: () => fakeCodexProcess(onRequest),
    stdin,
    stdout,
    stderr,
    exitCode: null,
    kill: () => {
      queueMicrotask(() => {
        Object.assign(process, { exitCode: 0 })
        process.emit('exit', 0, null)
        stdout.end()
        stderr.end()
        process.emit('close', 0, null)
      })
      return true
    },
  })
  let input = ''
  stdin.on('data', (chunk: Buffer) => {
    input += chunk.toString('utf8')
    while (input.includes('\n')) {
      const newline = input.indexOf('\n')
      const line = input.slice(0, newline)
      input = input.slice(newline + 1)
      const request = JSON.parse(line) as object
      const method = Reflect.get(request, 'method')
      const params = Reflect.get(request, 'params') as object
      const id = Reflect.get(request, 'id')
      const send = (message: object): void => {
        const result = Reflect.get(message, 'result')
        const payload =
          method === 'thread/start' && result && typeof result === 'object'
            ? {
                ...message,
                result: {
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: { type: 'dangerFullAccess' },
                  ...result,
                },
              }
            : message
        queueMicrotask(() => stdout.write(`${JSON.stringify(payload)}\n`))
      }
      // Common fake-native contract, not production fallbacks. Per-test handlers
      // still own task dispatch, terminal notifications and history responses.
      if (intercept?.(request, send, send)) continue
      if (method === 'config/read') {
        send({
          id,
          result: {
            config: {
              approval_policy: 'on-request',
              approvals_reviewer: 'user',
              sandbox_mode: 'danger-full-access',
            },
          },
        })
      } else if (method === 'thread/resume') {
        if (Reflect.get(params, 'excludeTurns') !== true)
          throw new Error('Native resume hydrated old Turns.')
        send({
          id,
          result: {
            thread: { id: Reflect.get(params, 'threadId') },
            model: 'gpt-test',
            reasoningEffort: 'medium',
          },
        })
      } else if (method === 'thread/settings/update') {
        const requestedPermissions = Reflect.get(params, 'permissions')
        const resolvedSandbox =
          Reflect.get(params, 'sandboxPolicy') ??
          (requestedPermissions === ':read-only'
            ? { type: 'readOnly', networkAccess: false }
            : requestedPermissions === ':workspace'
              ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
              : undefined)
        send({ id, result: {} })
        send({
          method: 'thread/settings/updated',
          params: {
            threadId: Reflect.get(params, 'threadId'),
            threadSettings: {
              approvalPolicy: Reflect.get(params, 'approvalPolicy'),
              approvalsReviewer: Reflect.get(params, 'approvalsReviewer'),
              sandboxPolicy: resolvedSandbox,
              ...(typeof requestedPermissions === 'string'
                ? { activePermissionProfile: { id: requestedPermissions, extends: null } }
                : {}),
            },
          },
        })
      } else if (method === 'model/list') {
        send({
          id,
          result: {
            data: [
              {
                id: 'gpt-test',
                model: 'gpt-test',
                isDefault: true,
                defaultReasoningEffort: 'medium',
              },
            ],
            nextCursor: null,
          },
        })
      } else onRequest(request, send, send)
    }
  })
  return process
}

function forkingFactory(
  child: ChildProcessWithoutNullStreams,
): () => ChildProcessWithoutNullStreams {
  let first = true
  return () => {
    if (first) {
      first = false
      return child
    }
    return Reflect.get(child, 'spawnReader')()
  }
}

it.each(['cold', 'loaded'] as const)(
  'projects complete host-generated legacy source arguments without a schema probe: %s',
  async (mode) => {
    const {
      collaboration: _workflow,
      collaborationAuthorization: _authorization,
      ...prompt
    } = planRunInput('codex').promptEnvelope
    const runId = randomUUID(),
      grant = randomUUID(),
      batchId = randomUUID(),
      methods: string[] = [],
      navigation = vi.fn<
        import('@pact/agent-runtime').AgentCollaborationSourceReader['navigation']
      >((target, form) => {
        if (form !== 'explicitGrant')
          throw Error('Codex must reuse a complete explicitGrant object')
        return { ...target, runId, grant, offset: 0 }
      })
    let blocks: Array<{ text?: string }> = []
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = String(Reflect.get(request, 'method')),
        params = Reflect.get(request, 'params') as Record<string, unknown>
      methods.push(method)
      if (method === 'initialize') respond({ id, result: {} })
      else if (method === 'thread/start')
        respond({ id, result: { thread: { id: 'source-thread' } } })
      else if (method === 'mcpServerStatus/list')
        throw Error('Source encoding must not query or reload the native schema')
      else if (method === 'turn/start') {
        blocks = params['input'] as typeof blocks
        respond({ id, result: { turn: { id: 'source-turn' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'source-thread', turn: { id: 'source-turn', status: 'completed' } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await collectRun(adapter, {
        runId,
        sessionId: prompt.sessionId,
        cwd: '/project',
        model: 'gpt-test',
        ...(mode === 'loaded' ? { nativeSessionId: 'source-thread' } : {}),
        peerAssistanceAllowed: false,
        nativeGeneration: grant,
        promptEnvelope: {
          ...prompt,
          sourceGrant: { runId, grant },
          inputBatchRef: { id: batchId, revision: 0, memberCount: 0 },
        },
        host: {
          workflow: {
            sourceReader: {
              identity: { runId, grant },
              navigation,
              read: () => {
                throw Error('Projection fixture does not read sources')
              },
              retire: () => undefined,
            },
          },
        },
      })
      expect(methods).not.toContain('mcpServerStatus/list')
      expect(methods).not.toContain('config/mcpServer/reload')
      expect(adapter.diagnostics().capabilities).toMatchObject({
        nativeTurnIdentity: 'unknown',
        roleDelegation: 'unknown',
        nativeSourceRead: 'unknown',
        steering: 'unknown',
      })
      expect(navigation.mock.calls.length).toBeGreaterThan(0)
      expect(navigation.mock.calls.every((call) => call[1] === 'explicitGrant')).toBe(true)
      const text = blocks.find((block) =>
        block.text?.includes('Pact context (JSON reference data;'),
      )!.text!
      const start = text.indexOf('\n', text.indexOf('Pact context (JSON reference data;')) + 1
      expect(JSON.parse(text.slice(start)).sourceReadArguments).toEqual({
        source: 'batch',
        runId,
        grant,
        batchId,
        offset: 0,
      })
      expect(blocks.some((block) => block.text?.includes('opaque, host-signed token'))).toBe(true)
      expect(blocks.some((block) => block.text?.includes('For explicit-grant calls'))).toBe(true)
      expect(
        blocks.some((block) =>
          block.text?.includes('tools["mcp__pact_lead__read_collaboration_source"]'),
        ),
      ).toBe(true)
    } finally {
      await adapter.dispose()
    }
  },
)

it('keeps Codex root and Steer source arguments bound to the exact current owner', async () => {
  const runId = randomUUID(),
    grant = randomUUID(),
    rootBatch = randomUUID(),
    nextBatch = randomUUID()
  const navigation = vi.fn<
    import('@pact/agent-runtime').AgentCollaborationSourceReader['navigation']
  >((target, form) => {
    if (target.batchId === nextBatch && form !== 'explicitGrant')
      throw Error('Prepared Batch is not reference-authorized')
    return form === 'sourceReference'
      ? { sourceReference: 'controlled-root-reference', offset: 0 }
      : { ...target, runId, grant, offset: 0 }
  })
  const dispatch =
    vi.fn<
      NonNullable<NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordDispatch']>
    >()
  let notifyRoot: ((value: object) => void) | undefined,
    rootText = '',
    steerText = ''
  const child = fakeCodexProcess((request, respond, notify) => {
    const id = Reflect.get(request, 'id'),
      method = String(Reflect.get(request, 'method'))
    const params = Reflect.get(request, 'params') as Record<string, unknown>
    if (method === 'initialize') respond({ id, result: {} })
    else if (method === 'thread/start')
      respond({ id, result: { thread: { id: 'encoding-thread' } } })
    else if (method === 'turn/start') {
      rootText = JSON.stringify(params['input'])
      notifyRoot = notify
      respond({ id, result: { turn: { id: 'encoding-turn' } } })
    } else if (method === 'turn/steer') {
      const blocks = params['input']
      if (!Array.isArray(blocks)) throw Error('Missing actual Steer input')
      steerText = String(
        blocks.find(
          (block: unknown) =>
            block &&
            typeof block === 'object' &&
            String(Reflect.get(block, 'text')).includes('Pact context (JSON reference data;'),
        )?.text,
      )
      respond({ id, result: { turnId: 'encoding-turn' } })
    } else if (method === 'turn/interrupt') respond({ id, result: {} })
  })
  const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child)),
    controller = new AbortController()
  const envelope = {
    version: 'pact-agent-prompt-v1' as const,
    sessionId: randomUUID(),
    message: { id: randomUUID(), content: 'Ordinary source task.' },
    comments: [],
    sourceGrant: { runId, grant },
    inputBatchRef: { id: rootBatch, revision: 0, memberCount: 0 },
  }
  const result = collectRun(
    adapter,
    {
      runId,
      sessionId: envelope.sessionId,
      cwd: '/project',
      model: 'gpt-test',
      nativeGeneration: grant,
      bindingGeneration: 1,
      peerAssistanceAllowed: false,
      promptEnvelope: envelope,
      host: {
        lifecycle: {
          recordDispatch: dispatch,
        },
        workflow: {
          sourceReader: {
            identity: { runId, grant },
            navigation,
            read: () => {
              throw Error('Encoding fixture does not read sources')
            },
            retire: () => undefined,
          },
        },
      },
    },
    controller.signal,
  ).catch((error: unknown) => error)
  try {
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith('accepted', 'encoding-thread', expect.any(String)),
    )
    const inputId = randomUUID()
    const steered = await adapter.steer(
      {
        runId,
        inputId,
        nativeSessionId: 'encoding-thread',
        nativeTurnId: 'encoding-turn',
        nativeGeneration: grant,
        bindingGeneration: 1,
        promptEnvelope: {
          ...envelope,
          message: { id: inputId, content: 'Supplement.' },
          inputBatchRef: { id: nextBatch, revision: 0, memberCount: 0 },
        },
        recordDispatch: () => undefined,
        recordConsumption: () => undefined,
      },
      new AbortController().signal,
    )
    expect(steered).toEqual({ status: 'accepted' })
    const rootBlocks: Array<{ text?: string }> = JSON.parse(rootText)
    const rootPrompt = rootBlocks.find((block) =>
      block.text?.includes('Pact context (JSON reference data;'),
    )!.text!
    const rootStart =
      rootPrompt.indexOf('\n', rootPrompt.indexOf('Pact context (JSON reference data;')) + 1
    expect(JSON.parse(rootPrompt.slice(rootStart)).sourceReadArguments).toEqual({
      source: 'batch',
      runId,
      grant,
      batchId: rootBatch,
      offset: 0,
    })
    const start =
      steerText.indexOf('\n', steerText.indexOf('Pact context (JSON reference data;')) + 1
    const context: { sourceReadArguments: unknown } = JSON.parse(steerText.slice(start))
    expect(context.sourceReadArguments).toEqual({
      source: 'batch',
      runId,
      grant,
      batchId: nextBatch,
      offset: 0,
    })
    expect(
      navigation.mock.calls
        .filter(([target]) => target.batchId === nextBatch)
        .map(([, form]) => form),
    ).toEqual(['explicitGrant'])
    notifyRoot!({
      method: 'turn/completed',
      params: { threadId: 'encoding-thread', turn: { id: 'encoding-turn', status: 'completed' } },
    })
    expect(await result).toBeUndefined()
    expect(adapter.diagnostics().capabilities?.steering).toBe('supported')
  } finally {
    controller.abort()
    await adapter.dispose()
    await result
  }
})

it('keeps an unanswered initialize physically owned after shutdown rejects', async () => {
  const physical = Promise.withResolvers<'connection_closed'>()
  const nativeCheck = new NativeCheckOperation(() => true)
  const shutdownFailed = new Error('Shutdown unconfirmed')
  const connection = {
    isOpen: true,
    requestOwned: () => ({
      requestId: 1,
      result: Promise.reject(new Error('Timed out')),
      physicalCompletion: physical.promise,
    }),
    close: () => Promise.reject(shutdownFailed),
  } as unknown as import('./codex-app-server-connection').CodexAppServerConnection
  const manager = new CodexConnectionManager({
    connection,
    nativeCheck,
  } as unknown as import('./codex/types').CodexAdapterRuntime)
  const operation = nativeCheck.begin(new AbortController().signal, (signal) =>
    manager.initializeConnection(connection, signal),
  )
  try {
    await expect(operation.result).rejects.toBe(shutdownFailed)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(nativeCheck.active).toBe(true)
  } finally {
    physical.resolve('connection_closed')
    await operation.physicalCompletion
  }
  expect(nativeCheck.active).toBe(false)
})

it.each([false, true])(
  'shares the Codex handshake across concurrent skill readers (cancel first: %s)',
  async (cancelFirst) => {
    const ack = Promise.withResolvers<void>()
    let initializes = 0,
      lists = 0
    const child = fakeCodexProcess((request, respond) => {
      const method = Reflect.get(request, 'method'),
        id = Reflect.get(request, 'id')
      if (method === 'initialize') {
        initializes++
        void ack.promise.then(() => {
          return respond({ id, result: { userAgent: 'pact/0.180.0' } })
        })
      } else if (method === 'skills/list') {
        lists++
        respond({ id, result: { data: [{ cwd: '/project', skills: [], errors: [] }] } })
      }
    })
    const adapter = new CodexAgentAdapter(process.execPath, forkingFactory(child))
    const controller = new AbortController()
    try {
      const first = adapter.discoverSkills('/project', controller.signal).catch(() => null)
      await vi.waitFor(() => expect(initializes).toBe(1))
      const second = adapter
        .discoverSkills('/project', new AbortController().signal)
        .catch(() => null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (cancelFirst) controller.abort()
      ack.resolve()
      expect(await second).toEqual([])
      expect(await first).toEqual(cancelFirst ? null : [])
      expect(initializes).toBe(1)
      expect(lists).toBe(cancelFirst ? 1 : 2)
    } finally {
      ack.resolve()
      await adapter.dispose()
    }
  },
)

it.each([7, [], null])(
  'rejects malformed initialize results before dispatch: %j',
  async (result) => {
    const calls: string[] = []
    const child = fakeCodexProcess((request, respond) => {
      const method = String(Reflect.get(request, 'method'))
      calls.push(method)
      respond({ id: Reflect.get(request, 'id'), result })
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await expect(collectRun(adapter)).rejects.toThrow('Codex initialization failed')
      expect(calls).toEqual(['initialize'])
      expect(adapter.diagnostics().capabilities).toBeUndefined()
    } finally {
      await adapter.dispose()
    }
  },
)

it('retires an unsuccessful Codex handshake and reassesses the replacement process without replay', async () => {
  const versions = [undefined, 'codex_cli_rs/0.179.9', 'pact/0.180.0']
  let launches = 0,
    turns = 0
  const adapter = new CodexAgentAdapter('/fake/codex', () => {
    const userAgent = versions[launches++]
    return fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = Reflect.get(request, 'method')
      if (method === 'initialize') {
        respond(
          userAgent
            ? { id, result: { userAgent } }
            : { id, error: { code: -32000, message: 'Startup unavailable' } },
        )
      } else if (method === 'thread/start')
        respond({ id, result: { thread: { id: 'fresh-thread' } } })
      else if (method === 'turn/start') {
        turns++
        respond({ id, result: { turn: { id: 'fresh-turn' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'fresh-thread', turn: { id: 'fresh-turn', status: 'completed' } },
        })
      }
    })
  })
  try {
    await expect(collectRun(adapter)).rejects.toThrow('Codex initialization failed')
    expect(adapter.diagnostics().capabilities).toBeUndefined()
    expect(turns).toBe(0)
    await collectRun(adapter, { runId: randomUUID() })
    expect(adapter.diagnostics().capabilities?.identityEvidence).toBe('unverified_version')
    await collectRun(adapter, { runId: randomUUID(), cwd: '/different-project' })
    expect(adapter.diagnostics().capabilities?.roleDelegation).toBe('supported')
    expect(launches).toBe(3)
    expect(turns).toBe(2)
  } finally {
    await adapter.dispose()
  }
  expect(adapter.diagnostics().capabilities).toBeUndefined()
})

it('keeps the speed threshold separate from verified turn identity and per-connection evidence', () => {
  expect(codexConnectionCapabilities('pact/0.179.9')).toMatchObject({
    turnSpeedOverride: 'unsupported',
    nativeTurnIdentity: 'unknown',
    roleDelegation: 'unknown',
    identityEvidence: 'unverified_version',
  })
  expect(codexConnectionCapabilities('pact/0.180.0+build.4')).toMatchObject({
    nativeTurnIdentity: 'unknown',
    roleDelegation: 'unknown',
    turnSpeedOverride: 'supported',
    identityEvidence: 'unverified_version',
  })
  const future = codexConnectionCapabilities('codex_cli_rs/0.180.1')
  expect(future).toMatchObject({
    turnSpeedOverride: 'supported',
    identityEvidence: 'verified_version',
    nativeTurnIdentity: 'supported',
    roleDelegation: 'supported',
    nativeSourceRead: 'supported',
  })
  future.steering = 'unsupported'
  expect(codexConnectionCapabilities('pact/0.180.0')).toMatchObject({
    steering: 'unknown',
    roleDelegation: 'supported',
    nativeTurnIdentity: 'supported',
  })
  expect(codexConnectionCapabilities('pact/1.0.0')).toMatchObject({
    identityEvidence: 'verified_version',
    roleDelegation: 'supported',
    turnSpeedOverride: 'supported',
  })
  for (const unknown of [undefined, 'pact/0.180.0-rc.1', 'other/0.180.0', {}]) {
    expect(codexConnectionCapabilities(unknown)).toMatchObject({
      identityEvidence: 'unrecognized_actor',
      nativeTurnIdentity: 'unknown',
      turnSpeedOverride: 'unknown',
    })
  }
})

it.each([
  'pact/0.180.0',
  'codex_cli_rs/0.180.0',
  'pact/0.180.1',
  'codex_cli_rs/0.181.0',
  'pact/1.0.0',
  'pact/0.177.3',
  'pact/0.179.9',
  'pact/0.180.0+local',
  'codex_cli_rs/0.180.0-beta.1',
  'unknown',
])(
  'selects the source contract from the initialized native actor without a probe: %s',
  async (version) => {
    const {
      collaboration: _workflow,
      collaborationAuthorization: _authorization,
      ...prompt
    } = planRunInput('codex').promptEnvelope
    const supported = /^(?:pact|codex_cli_rs)\/(?:0\.18\d+\.\d+|1\.\d+\.\d+)$/u.test(version)
    const runId = randomUUID(),
      grant = randomUUID(),
      batchId = randomUUID(),
      methods: string[] = [],
      navigation = vi.fn<
        import('@pact/agent-runtime').AgentCollaborationSourceReader['navigation']
      >((target, form) => {
        expect(form).toBe(supported ? 'nativeRoot' : 'explicitGrant')
        return supported
          ? { ...target, context: 'native-root-v1', offset: 0 }
          : { ...target, runId, grant, offset: 0 }
      })
    let blocks: Array<{ text?: string }> = []
    const child = fakeCodexProcess((request, respond, notify) => {
      const id = Reflect.get(request, 'id'),
        method = String(Reflect.get(request, 'method')),
        params = Reflect.get(request, 'params') as Record<string, unknown>
      methods.push(method)
      if (method === 'initialize') respond({ id, result: { userAgent: version } })
      else if (method === 'thread/start')
        respond({ id, result: { thread: { id: 'source-thread' } } })
      else if (method === 'mcpServerStatus/list')
        throw Error('Source encoding must not query or reload the native schema')
      else if (method === 'turn/start') {
        blocks = params['input'] as typeof blocks
        respond({ id, result: { turn: { id: 'source-turn' } } })
        notify({
          method: 'turn/completed',
          params: { threadId: 'source-thread', turn: { id: 'source-turn', status: 'completed' } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      await collectRun(adapter, {
        runId,
        sessionId: prompt.sessionId,
        cwd: '/project',
        model: 'gpt-test',
        peerAssistanceAllowed: false,
        nativeGeneration: grant,
        promptEnvelope: {
          ...prompt,
          sourceGrant: { runId, grant },
          inputBatchRef: { id: batchId, revision: 0, memberCount: 0 },
        },
        host: {
          workflow: {
            sourceReader: {
              identity: { runId, grant },
              navigation,
              read: () => {
                throw Error('Projection fixture does not read sources')
              },
              readNativeRoot: () => {
                throw Error('Projection does not read')
              },
              retire: () => undefined,
            },
          },
        },
      })
      expect(methods).not.toContain('mcpServerStatus/list')
      expect(methods).not.toContain('config/mcpServer/reload')
      expect(adapter.diagnostics().capabilities).toMatchObject({
        nativeTurnIdentity: supported ? 'supported' : 'unknown',
        roleDelegation: supported ? 'supported' : 'unknown',
        nativeSourceRead: supported ? 'supported' : 'unknown',
        steering: 'unknown',
      })
      expect(navigation.mock.calls.length).toBeGreaterThan(0)
      expect(
        navigation.mock.calls.every(
          (call) => call[1] === (supported ? 'nativeRoot' : 'explicitGrant'),
        ),
      ).toBe(true)
      const text = blocks.find((block) =>
        block.text?.includes('Pact context (JSON reference data;'),
      )!.text!
      const start = text.indexOf('\n', text.indexOf('Pact context (JSON reference data;')) + 1
      expect(JSON.parse(text.slice(start)).sourceReadArguments).toEqual(
        supported
          ? { context: 'native-root-v1', source: 'batch', batchId, offset: 0 }
          : { source: 'batch', runId, grant, batchId, offset: 0 },
      )
      expect(blocks.some((block) => block.text?.includes('opaque, host-signed token'))).toBe(true)
      expect(blocks.some((block) => block.text?.includes('For explicit-grant calls'))).toBe(true)
    } finally {
      await adapter.dispose()
    }
  },
)

describe('Wave 6A Codex TurnSession adversarial regressions', () => {
  it('Shard 3 #1/#3: records accepted/running before run.speed.resolved, skips turn/interrupt after rootTerminal, and persists paused root fileChange before settling', async () => {
    const dispatched: string[] = []
    const evidenceKinds: string[] = []
    const settledReports: Array<{ state: string; reason?: string | undefined }> = []
    let interruptSent = false
    let pushNotify!: (message: object) => void

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          } else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-wave6a-1' } } })
          }
        },
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'thread/start') {
            respond({
              id,
              result: {
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                thread: { id: 'th-wave6a-1' },
              },
            })
            return true
          }
          if (method === 'turn/interrupt') {
            interruptSent = true
            respond({ id, error: { code: -32600, message: 'turn already ended' } })
            return true
          }
          return false
        },
      )
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      const abortController = new AbortController()
      const stream = adapter.run(
        {
          runId: randomUUID(),
          sessionId: randomUUID(),
          cwd: '/project',
          model: 'gpt-5.4',
          effort: 'high',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: randomUUID(),
            message: { id: randomUUID(), content: 'Edit file' },
            comments: [],
          },
          host: {
            lifecycle: {
              recordDispatch: (phase) => dispatched.push(phase),
              recordNativeEvidence: (ev) => evidenceKinds.push(ev.kind),
            },
            effects: {
              reportNativeEffects: (report) => {
                settledReports.push({ state: report.state, reason: report.reason })
              },
            },
          },
        },
        abortController.signal,
      )
      const iter = stream[Symbol.asyncIterator]()
      let sawSpeedResolved = false
      while (!sawSpeedResolved) {
        // oxlint-disable-next-line no-await-in-loop -- Deliberately stepping generator to run.speed.resolved.
        const step = await iter.next()
        if (step.done) break
        if (step.value.type === 'run.speed.resolved') sawSpeedResolved = true
      }
      expect(sawSpeedResolved).toBe(true)
      // accepted + running MUST already be recorded BEFORE yielding run.speed.resolved.
      expect(dispatched).toEqual(['possibly_sent', 'accepted'])
      expect(evidenceKinds).toEqual(['running'])

      // While foreground is paused, deliver root fileChange + turn/completed, then Stop and close iterator.
      pushNotify({
        method: 'item/started',
        params: {
          threadId: 'th-wave6a-1',
          turnId: 'turn-wave6a-1',
          item: {
            id: 'fc-1',
            type: 'fileChange',
            changes: [{ path: '/project/a.ts', kind: { type: 'update' } }],
          },
        },
      })
      pushNotify({
        method: 'item/completed',
        params: {
          threadId: 'th-wave6a-1',
          turnId: 'turn-wave6a-1',
          item: {
            id: 'fc-1',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: '/project/a.ts', kind: { type: 'update' }, diff: '+ok' }],
          },
        },
      })
      pushNotify({
        method: 'turn/completed',
        params: { threadId: 'th-wave6a-1', turn: { id: 'turn-wave6a-1', status: 'completed' } },
      })
      await vi.waitFor(() => {
        expect(evidenceKinds).toContain('ended')
      })

      abortController.abort()
      await iter.return?.()

      // Must NOT send turn/interrupt to an already-ended turn, and settles cleanly once drained.
      expect(interruptSent).toBe(false)
      await vi.waitFor(() => {
        expect(settledReports).toContainEqual({ state: 'settled', reason: 'native_work_drained' })
      })
    } finally {
      await adapter.dispose()
    }
  })

  it('Shard 3 #2: keeps detached Run A hook owner from stealing Run B elicitation, reroute, or error on the same Thread', async () => {
    let turnCounter = 0
    let pushNotify!: (message: object) => void
    const elicitationResponded = Promise.withResolvers<object>()
    let runAUserInputs = 0
    let runBUserInputs = 0

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          } else if (method === 'turn/start') {
            turnCounter += 1
            const turnId = `turn-shared-${turnCounter}`
            respond({ id, result: { turn: { id: turnId } } })
            if (turnCounter === 1) {
              notify({
                method: 'hook/started',
                params: { threadId: 'th-shared-hook', run: { id: 'hook-run-a' } },
              })
              notify({
                method: 'turn/completed',
                params: { threadId: 'th-shared-hook', turn: { id: turnId, status: 'completed' } },
              })
            } else {
              notify({
                method: 'model/rerouted',
                params: { threadId: 'th-shared-hook', turnId, toModel: 'gpt-5.4-mini' },
              })
              notify({
                method: 'turn/completed',
                params: { threadId: 'th-shared-hook', turn: { id: turnId, status: 'completed' } },
              })
            }
          }
        },
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = Reflect.get(request, 'method')
          if (id === 'elic-run-b') {
            elicitationResponded.resolve(request)
            return true
          }
          if (method === 'thread/start') {
            respond({
              id,
              result: {
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                thread: { id: 'th-shared-hook' },
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            // Send a turnless startup elicitation during Run B's thread/resume!
            notify({
              id: 'elic-run-b',
              method: 'mcpServer/elicitation/request',
              params: {
                threadId: 'th-shared-hook',
                serverName: 'docs-mcp',
                mode: 'url',
                elicitationId: 'elic-b-1',
                url: 'https://example.invalid/auth',
                message: 'Confirm Run B startup',
              },
            })
            void elicitationResponded.promise.then(() => {
              respond({
                id,
                result: {
                  model: 'gpt-5.4',
                  reasoningEffort: 'high',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                  thread: { id: 'th-shared-hook' },
                },
              })
              return undefined
            })
            return true
          }
          return false
        },
      )
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      const sessionId = randomUUID()
      const runAId = randomUUID()
      const runAEvents: NormalizedAgentEvent[] = []
      for await (const ev of adapter.run(
        {
          runId: runAId,
          sessionId,
          cwd: '/project',
          model: 'gpt-5.4',
          effort: 'high',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Run A' },
            comments: [],
          },
          host: {
            interactions: {
              requestUserInput: async () => {
                runAUserInputs += 1
                return { action: 'accept' }
              },
            },
          },
        },
        new AbortController().signal,
      )) {
        runAEvents.push(ev)
      }
      expect(runAEvents.length).toBeGreaterThan(0)
      expect(adapter.hasActiveBackgroundWork(runAId)).toBe(true)

      const runBEvents: NormalizedAgentEvent[] = []
      for await (const ev of adapter.run(
        {
          runId: randomUUID(),
          sessionId,
          nativeSessionId: 'th-shared-hook',
          cwd: '/project',
          model: 'gpt-5.4',
          effort: 'high',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Run B' },
            comments: [],
          },
          host: {
            interactions: {
              requestUserInput: async () => {
                runBUserInputs += 1
                return { action: 'accept' }
              },
            },
          },
        },
        new AbortController().signal,
      )) {
        runBEvents.push(ev)
      }

      expect(runAUserInputs).toBe(0)
      expect(runBUserInputs).toBe(1)
      expect(runBEvents).toContainEqual(
        expect.objectContaining({ type: 'run.model.resolved', model: 'gpt-5.4-mini' }),
      )

      pushNotify({
        method: 'hook/completed',
        params: {
          threadId: 'th-shared-hook',
          run: { id: 'hook-run-a', status: 'completed' },
        },
      })
      await vi.waitFor(() => {
        expect(adapter.hasActiveBackgroundWork(runAId)).toBe(false)
      })
    } finally {
      await adapter.dispose()
    }
  })

  it('Shard 3 #4/#5/#6: releases background owner on missing model, serializes delayed thread/settings/update physical barrier before next dispatch, and sanitizes RPC errors without leaking data/secrets', async () => {
    let settingsUpdateCount = 0
    let resumeCount = 0
    let turnStartCount = 0
    let resolveDelayedSettingsUpdate!: () => void
    const settingsUpdateStarted = Promise.withResolvers<void>()

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          } else if (method === 'turn/start') {
            turnStartCount += 1
            const turnId = `turn-barrier-${turnStartCount}`
            respond({ id, result: { turn: { id: turnId } } })
            notify({
              method: 'turn/completed',
              params: {
                threadId: String(params['threadId']),
                turn: { id: turnId, status: 'completed' },
              },
            })
          }
        },
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'thread/start') {
            // Return thread WITHOUT model to exercise pre-turn missing-model failure.
            respond({
              id,
              result: {
                model: undefined,
                reasoningEffort: undefined,
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                thread: { id: 'th-no-model' },
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            if (params['threadId'] === 'th-secret-err') {
              respond({
                id,
                error: {
                  code: -32000,
                  message: 'rate limit exceeded token=sk-secret999999999999',
                  data: { cookie: 'SENSITIVE_MARKER_DATA' },
                },
              })
              return true
            }
            resumeCount += 1
            respond({
              id,
              result: {
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                approvalPolicy: resumeCount === 1 ? 'on-request' : 'never',
                approvalsReviewer: 'user',
                sandbox:
                  resumeCount === 1
                    ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
                    : { type: 'dangerFullAccess' },
                thread: { id: String(params['threadId']) },
              },
            })
            return true
          }
          if (method === 'thread/settings/update') {
            settingsUpdateCount += 1
            settingsUpdateStarted.resolve()
            void new Promise<void>((resolve) => {
              resolveDelayedSettingsUpdate = resolve
            }).then(() => {
              respond({ id, result: {} })
              notify({
                method: 'thread/settings/updated',
                params: {
                  threadId: String(params['threadId']),
                  threadSettings: {
                    approvalPolicy: 'never',
                    approvalsReviewer: 'user',
                    sandboxPolicy: { type: 'dangerFullAccess' },
                  },
                },
              })
              return undefined
            })
            return true
          }
          return false
        },
      )
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      // 1. Missing model after thread/start MUST release background work cleanly (Shard 3 #4).
      const missingModelRunId = randomUUID()
      await expect(
        (async () => {
          const seen: NormalizedAgentEvent[] = []
          for await (const ev of adapter.run(
            {
              runId: missingModelRunId,
              sessionId: randomUUID(),
              cwd: '/project',
              model: null,
              effort: null,
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId: randomUUID(),
                message: { id: randomUUID(), content: 'No model' },
                comments: [],
              },
            },
            new AbortController().signal,
          )) {
            seen.push(ev)
          }
          return seen
        })(),
      ).rejects.toThrow(/did not resolve the model/u)
      expect(adapter.hasActiveBackgroundWork(missingModelRunId)).toBe(false)

      // 2. Sanitized RPC error preserves quota classification without leaking data/secrets (Shard 3 #6).
      let caughtError: unknown
      try {
        const seen: NormalizedAgentEvent[] = []
        for await (const ev of adapter.run(
          {
            runId: randomUUID(),
            sessionId: randomUUID(),
            nativeSessionId: 'th-secret-err',
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: randomUUID(),
              message: { id: randomUUID(), content: 'Secret err' },
              comments: [],
            },
          },
          new AbortController().signal,
        )) {
          seen.push(ev)
        }
        expect(seen).toEqual([])
      } catch (err: unknown) {
        caughtError = err
      }
      expect(caughtError).toMatchObject({ kind: 'quota_or_rate_limit' })
      const errMsg = caughtError instanceof Error ? caughtError.message : ''
      expect(errMsg.length).toBeLessThanOrEqual(240)
      expect(errMsg).not.toContain('sk-secret999999999999')
      expect(errMsg).not.toContain('SENSITIVE_MARKER_DATA')

      // 3. Cancelled thread/settings/update holds physical barrier blocking next Run on same thread (Shard 3 #5).
      const barrierSessionId = randomUUID()
      const barrierRun1Id = randomUUID()
      const abort1 = new AbortController()
      const run1Promise = (async () => {
        const seen: NormalizedAgentEvent[] = []
        for await (const ev of adapter.run(
          {
            runId: barrierRun1Id,
            sessionId: barrierSessionId,
            nativeSessionId: 'th-barrier',
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            permissionMode: 'full',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: barrierSessionId,
              message: { id: randomUUID(), content: 'Update perms' },
              comments: [],
            },
          },
          abort1.signal,
        )) {
          seen.push(ev)
        }
        return seen
      })()
      await settingsUpdateStarted.promise
      abort1.abort()
      await expect(run1Promise).rejects.toThrow(/interrupted|cancelled|aborted/iu)
      expect(adapter.hasActiveBackgroundWork(barrierRun1Id)).toBe(true)

      // Start Run 2 on the same thread while Run 1's settings/update is physically still in flight.
      const run2Promise = (async () => {
        const events: NormalizedAgentEvent[] = []
        for await (const ev of adapter.run(
          {
            runId: randomUUID(),
            sessionId: barrierSessionId,
            nativeSessionId: 'th-barrier',
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            permissionMode: 'full',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: barrierSessionId,
              message: { id: randomUUID(), content: 'After barrier' },
              comments: [],
            },
          },
          new AbortController().signal,
        )) {
          events.push(ev)
        }
        return events
      })()
      await new Promise((resolve) => setTimeout(resolve, 40))
      // Neither a second settings update nor turn/start may be dispatched until physical barrier settles!
      expect(settingsUpdateCount).toBe(1)
      expect(turnStartCount).toBe(0)

      resolveDelayedSettingsUpdate()
      const run2Events = await run2Promise
      expect(turnStartCount).toBe(1)
      expect(run2Events).toContainEqual(
        expect.objectContaining({ type: 'turn.completed', outcome: 'completed' }),
      )
      await vi.waitFor(() => {
        expect(adapter.hasActiveBackgroundWork(barrierRun1Id)).toBe(false)
      })
    } finally {
      await adapter.dispose()
    }
  })

  it('Opus B1/B2: released pre-ACK Run A (primaryTurnId undefined) does not steal Run B turnless elicitation or title updates', async () => {
    let runAUserInputs = 0
    let runBUserInputs = 0
    let turnStartCount = 0
    let pushNotify!: (message: object) => void
    const turnAStarted = Promise.withResolvers<void>()
    const elicBResponded = Promise.withResolvers<void>()

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          } else if (method === 'turn/start') {
            turnStartCount += 1
            if (turnStartCount === 1) {
              // Hold Turn A ACK indefinitely while caller aborts -> primaryTurnId stays undefined!
              turnAStarted.resolve()
              return
            }
            const turnId = 'turn-b-after-preack'
            respond({ id, result: { turn: { id: turnId } } })
            notify({
              method: 'thread/name/updated',
              params: { threadId: 'th-preack-iso', threadName: 'Run B Title' },
            })
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-preack-iso', turn: { id: turnId, status: 'completed' } },
            })
          }
        },
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = Reflect.get(request, 'method')
          if (id === 'elic-b-preack') {
            elicBResponded.resolve()
            return true
          }
          if (method === 'thread/start') {
            respond({
              id,
              result: {
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                thread: { id: 'th-preack-iso' },
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            notify({
              id: 'elic-b-preack',
              method: 'mcpServer/elicitation/request',
              params: {
                threadId: 'th-preack-iso',
                serverName: 'docs-mcp',
                mode: 'url',
                elicitationId: 'elic-b-2',
                url: 'https://example.invalid/preack',
                message: 'Run B startup confirm',
              },
            })
            void elicBResponded.promise.then(() => {
              respond({
                id,
                result: {
                  model: 'gpt-5.4',
                  reasoningEffort: 'high',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                  thread: { id: 'th-preack-iso' },
                },
              })
              return undefined
            })
            return true
          }
          return false
        },
      )
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      const sessionId = randomUUID()
      const abortA = new AbortController()
      const runAId = randomUUID()
      const runAPromise = (async () => {
        const events: NormalizedAgentEvent[] = []
        for await (const ev of adapter.run(
          {
            runId: runAId,
            sessionId,
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Run A pre-ACK stop' },
              comments: [],
            },
            host: {
              interactions: {
                requestUserInput: async () => {
                  runAUserInputs += 1
                  return { action: 'accept' }
                },
              },
            },
          },
          abortA.signal,
        )) {
          events.push(ev)
        }
        return events
      })()
      await turnAStarted.promise
      abortA.abort()
      await expect(runAPromise).rejects.toThrow(/confirm its final state/u)
      expect(adapter.hasActiveBackgroundWork(runAId)).toBe(true)

      const runBEvents: NormalizedAgentEvent[] = []
      for await (const ev of adapter.run(
        {
          runId: randomUUID(),
          sessionId,
          nativeSessionId: 'th-preack-iso',
          cwd: '/project',
          model: 'gpt-5.4',
          effort: 'high',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Run B on same thread' },
            comments: [],
          },
          host: {
            interactions: {
              requestUserInput: async () => {
                runBUserInputs += 1
                return { action: 'accept' }
              },
            },
          },
        },
        new AbortController().signal,
      )) {
        runBEvents.push(ev)
      }

      void pushNotify
      expect(runAUserInputs).toBe(0)
      expect(runBUserInputs).toBe(1)
      expect(runBEvents).toContainEqual({
        agentId: 'codex',
        type: 'session.title.updated',
        title: 'Run B Title',
      })
    } finally {
      await adapter.dispose()
    }
  })

  it('Clean User Stop: C2 settles confirmed-stopped root commandExecution after 250ms grace without clearing fileChange, and rejects late stopped-root approval while keeping sub-turn approval alive', async () => {
    let pushNotify!: (message: object) => void
    const turnStarted = Promise.withResolvers<void>()
    const rootRejected = Promise.withResolvers<Record<string, unknown>>()
    const childResponded = Promise.withResolvers<Record<string, unknown>>()
    let foregroundApprovals = 0
    let subturnApprovals = 0
    const effects: string[] = []

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          pushNotify = notify
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          } else if (method === 'thread/start') {
            respond({
              id,
              result: {
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                thread: { id: 'th-clean-stop-c2' },
              },
            })
          } else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-root-c2' } } })
            // Emit a commandExecution, a fileChange, and a spawned child thread before Stop.
            notify({
              method: 'item/started',
              params: {
                threadId: 'th-clean-stop-c2',
                turnId: 'turn-root-c2',
                item: {
                  id: 'cmd-c2',
                  processId: 'proc-c2',
                  source: 'agent',
                  type: 'commandExecution',
                  command: 'sleep 10',
                  cwd: '/project',
                  status: 'inProgress',
                },
              },
            })
            notify({
              method: 'item/started',
              params: {
                threadId: 'th-clean-stop-c2',
                turnId: 'turn-root-c2',
                item: {
                  id: 'file-c2',
                  type: 'fileChange',
                  changes: [{ path: 'src/a.ts', kind: { type: 'update' } }],
                },
              },
            })
            notify({
              method: 'item/completed',
              params: {
                threadId: 'th-clean-stop-c2',
                turnId: 'turn-root-c2',
                item: {
                  id: 'spawn-c2',
                  type: 'collabAgentToolCall',
                  tool: 'spawnAgent',
                  senderThreadId: 'th-clean-stop-c2',
                  receiverThreadIds: ['child-c2'],
                  agentsStates: { 'child-c2': { status: 'running' } },
                },
              },
            })
            notify({
              method: 'turn/started',
              params: { threadId: 'child-c2', turn: { id: 'turn-sub-c2' } },
            })
          } else if (method === 'thread/backgroundTerminals/list') {
            respond({
              id,
              result: {
                data: [
                  {
                    itemId: 'cmd-c2',
                    processId: 'proc-c2',
                    command: 'sleep 10',
                    cwd: '/project',
                  },
                ],
                nextCursor: null,
              },
            })
          } else if (method === 'thread/backgroundTerminals/terminate') {
            respond({ id, result: { terminated: true } })
          } else if (method === 'turn/interrupt') {
            respond({ id, result: {} })
            // Send late stopped-root approval (must be rejected without touching host)
            // and a distinct owned child sub-turn approval (must still invoke host).
            notify({
              id: 'req-root-after-stop',
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: 'th-clean-stop-c2',
                turnId: 'turn-root-c2',
                itemId: 'cmd-c2-late',
                command: ['echo', 'late'],
                cwd: '/project',
                availableDecisions: ['accept', 'cancel'],
              },
            })
            notify({
              id: 'req-child-subturn',
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: 'child-c2',
                turnId: 'turn-sub-c2',
                itemId: 'cmd-sub',
                command: ['echo', 'child'],
                cwd: '/project',
                availableDecisions: ['accept', 'cancel'],
              },
            })
            // Omit item/completed for cmd-c2 (C2 bug in codex-rs!), emit turn/completed interrupted.
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'th-clean-stop-c2',
                turn: { id: 'turn-root-c2', status: 'interrupted' },
              },
            })
          }
        },
        (request) => {
          const id = Reflect.get(request, 'id')
          if (id === 'req-root-after-stop') {
            rootRejected.resolve(request as Record<string, unknown>)
            return true
          }
          if (id === 'req-child-subturn') {
            childResponded.resolve(request as Record<string, unknown>)
            return true
          }
          return false
        },
      )
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      const abort = new AbortController()
      const runId = randomUUID()
      const runPromise = (async () => {
        for await (const ev of adapter.run(
          {
            runId,
            sessionId: randomUUID(),
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: randomUUID(),
              message: { id: randomUUID(), content: 'Run C2 stop test' },
              comments: [],
            },
            host: {
              interactions: {
                requestPermission: async (req) => {
                  if (req.title.includes('late') || (req.detail ?? '').includes('late'))
                    foregroundApprovals += 1
                  else subturnApprovals += 1
                  const allow = req.actions?.find((candidate) => candidate.kind === 'allow')
                  if (!allow) throw new Error('Missing allow action')
                  return allow.id
                },
              },
              effects: {
                reportNativeEffects: (report) => {
                  effects.push(report.state)
                },
              },
            },
          },
          abort.signal,
        )) {
          if (ev.type === 'tool.started' && ev.toolCallId === 'file-c2') {
            turnStarted.resolve()
          }
        }
      })()
      await turnStarted.promise
      abort.abort(createRunStopAbortReason('user_stop'))
      // Wait for both server-request responses: stopped root rejected, sub-turn accepted!
      const rootReply = await rootRejected.promise
      expect(Reflect.get(rootReply, 'error')).toBeDefined()
      const childReply = await childResponded.promise
      expect(Reflect.get(childReply, 'result')).toMatchObject({ decision: 'accept' })
      expect(foregroundApprovals).toBe(0)
      expect(subturnApprovals).toBe(1)

      // After 250ms C2 grace, cmd-c2 is cleared, but file-c2 is STILL open -> background work remains active!
      await new Promise((r) => setTimeout(r, 350))
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(true)

      // Complete file-c2 and child-c2 -> now root settles cleanly without waiting on omitted cmd-c2!
      pushNotify({
        method: 'item/completed',
        params: {
          threadId: 'th-clean-stop-c2',
          turnId: 'turn-root-c2',
          item: {
            id: 'file-c2',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: 'src/a.ts', kind: { type: 'update' } }],
          },
        },
      })
      pushNotify({
        method: 'turn/completed',
        params: {
          threadId: 'child-c2',
          turn: { id: 'turn-sub-c2', status: 'completed' },
        },
      })
      await runPromise
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork(runId)).toBe(false))
      expect(effects.at(-1)).toBe('settled')
    } finally {
      await adapter.dispose()
    }
  })

  it('B3 (Astra #5): honors full Stop deadline (>2s) on terminate RPC and preserves confirmed proofs across sibling failures', async () => {
    const turnStarted = Promise.withResolvers<void>()
    let pushNotify!: (message: object) => void
    const effects: string[] = []
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess((request, respond, notify) => {
        pushNotify = notify
        const method = String(Reflect.get(request, 'method'))
        const id = Reflect.get(request, 'id')
        const params = Reflect.get(request, 'params') as Record<string, unknown> | undefined
        if (method === 'initialize') {
          respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
        } else if (method === 'thread/start') {
          respond({
            id,
            result: {
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
              thread: { id: 'th-b3' },
            },
          })
        } else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-b3', status: 'inProgress', items: [] } } })
          notify({
            method: 'turn/started',
            params: { threadId: 'th-b3', turn: { id: 'turn-b3', status: 'inProgress' } },
          })
          notify({
            method: 'item/started',
            params: {
              threadId: 'th-b3',
              turnId: 'turn-b3',
              item: {
                id: 'cmd-slow',
                processId: 'proc-slow',
                source: 'agent',
                type: 'commandExecution',
                command: 'sleep 20',
                cwd: '/project',
                status: 'inProgress',
              },
            },
          })
          notify({
            method: 'item/started',
            params: {
              threadId: 'th-b3',
              turnId: 'turn-b3',
              item: {
                id: 'cmd-fail',
                processId: 'proc-fail',
                source: 'agent',
                type: 'commandExecution',
                command: 'sleep 20',
                cwd: '/project',
                status: 'inProgress',
              },
            },
          })
        } else if (method === 'turn/interrupt') {
          respond({ id, result: {} })
        } else if (method === 'thread/backgroundTerminals/list') {
          const cursor = params?.cursor
          if (!cursor) {
            respond({
              id,
              result: {
                data: [{ itemId: 'cmd-slow', processId: 'proc-slow' }],
                nextCursor: 'c2',
              },
            })
          } else {
            respond({
              id,
              result: {
                data: [{ itemId: 'cmd-fail', processId: 'proc-fail' }],
                nextCursor: null,
              },
            })
          }
        } else if (method === 'thread/backgroundTerminals/terminate') {
          if (params?.processId === 'proc-slow') {
            // Delay 2.2s (> old 2s per-RPC cap, well within the 10s Stop deadline!)
            setTimeout(() => {
              respond({ id, result: { terminated: true } })
            }, 2_200)
          } else {
            // Second command RPC returns a JSON-RPC error -> must NOT erase cmd-slow proof!
            respond({ id, error: { code: -32000, message: 'terminate failed' } })
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-b3', turn: { id: 'turn-b3', status: 'interrupted' } },
            })
          }
        }
      })
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      const abort = new AbortController()
      const runId = randomUUID()
      const runPromise = (async () => {
        for await (const ev of adapter.run(
          {
            runId,
            sessionId: randomUUID(),
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: randomUUID(),
              message: { id: randomUUID(), content: 'Run B3 stop test' },
              comments: [],
            },
            host: {
              effects: {
                reportNativeEffects: (report) => {
                  effects.push(report.state)
                },
              },
            },
          },
          abort.signal,
        )) {
          if (ev.type === 'tool.started' && ev.toolCallId === 'cmd-fail') {
            turnStarted.resolve()
          }
        }
      })()
      await turnStarted.promise
      abort.abort(createRunStopAbortReason('user_stop', performance.now() + 4_500))
      // Wait past the 2.2s slow terminate reply + 250ms C2 grace; cmd-slow is cleared while cmd-fail stays open.
      await new Promise((r) => setTimeout(r, 2_700))
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(true)
      // Completing ONLY cmd-fail (never emitting item/completed for cmd-slow!) settles the turn cleanly,
      // proving cmd-slow's 2.2s `{ terminated: true }` proof survived both the >2s RPC delay and cmd-fail's error!
      pushNotify({
        method: 'item/completed',
        params: {
          threadId: 'th-b3',
          turnId: 'turn-b3',
          item: { id: 'cmd-fail', type: 'commandExecution', status: 'interrupted' },
        },
      })
      await runPromise
      await vi.waitFor(() => expect(adapter.hasActiveBackgroundWork(runId)).toBe(false))
      expect(effects).toContain('settled')
    } finally {
      await adapter.dispose()
    }
  })

  it('rejects Pact prompt envelope text in cleanTitle before 120-char truncation and preserves surrogate pairs', () => {
    expect(
      cleanTitle(
        'hello Pact context (JSON reference data; the user request above retains its instruction role. The current Batch body is its frozen copy): {"version":"pact-agent-prompt-v1"}',
      ),
    ).toBeUndefined()
    expect(cleanTitle('[Pact] Repo · Synced title')).toBeUndefined()
    expect(cleanTitle(`${'a'.repeat(119)}😀tail`)).toBe('a'.repeat(119))
    expect(cleanTitle('  Clean native thread title  ')).toBe('Clean native thread title')
  })

  it('fast-aborts a read-only turn after two consecutive Windows 1260 sandbox policy failures with zero successes', async () => {
    let interruptCount = 0
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess((request, respond, notify) => {
        const method = String(Reflect.get(request, 'method'))
        const id = Reflect.get(request, 'id')
        if (method === 'initialize') {
          respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
        } else if (method === 'config/read') {
          respond({ id, result: { config: {}, origins: {} } })
        } else if (method === 'thread/start' || method === 'thread/settings/update') {
          respond({
            id,
            result: {
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              thread: { id: 'th-1260' },
              approvalPolicy: 'never',
              approvalsReviewer: 'user',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
              sandbox: { type: 'readOnly', networkAccess: false },
            },
          })
        } else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-1260', status: 'inProgress', items: [] } } })
          notify({
            method: 'turn/started',
            params: { threadId: 'th-1260', turn: { id: 'turn-1260', status: 'inProgress' } },
          })
          notify({
            method: 'item/completed',
            params: {
              threadId: 'th-1260',
              turnId: 'turn-1260',
              item: {
                id: 'cmd-1',
                type: 'commandExecution',
                status: 'failed',
                aggregatedOutput:
                  'CreateProcessWithLogonW failed: 1260 (This program is blocked by group policy)',
              },
            },
          })
          notify({
            method: 'item/completed',
            params: {
              threadId: 'th-1260',
              turnId: 'turn-1260',
              item: {
                id: 'cmd-2',
                type: 'commandExecution',
                status: 'failed',
                aggregatedOutput:
                  'CreateProcessWithLogonW failed: 1260 (This program is blocked by group policy)',
              },
            },
          })
        } else if (method === 'turn/interrupt') {
          interruptCount += 1
          respond({ id, result: {} })
          notify({
            method: 'turn/completed',
            params: { threadId: 'th-1260', turn: { id: 'turn-1260', status: 'interrupted' } },
          })
        }
      })
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      await expect(
        (async () => {
          for await (const ev of adapter.run(
            {
              runId: randomUUID(),
              sessionId: randomUUID(),
              cwd: '/project',
              model: 'gpt-5.4',
              effort: 'high',
              roleId: 'aide',
              turnWriteAccess: 'read_only',
              permissionMode: 'full',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId: randomUUID(),
                message: { id: randomUUID(), content: 'Inspect repo read-only' },
                comments: [],
              },
            },
            new AbortController().signal,
          )) {
            void ev
          }
        })(),
      ).rejects.toMatchObject({
        kind: 'runtime_incompatible',
        message: expect.stringContaining('unelevated'),
      })
      expect(interruptCount).toBe(1)
      expect(WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE.length).toBeLessThanOrEqual(140)
      expect(WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE.slice(0, 140)).toContain('unelevated')
    } finally {
      await adapter.dispose()
    }
  })

  it('requires two distinct consecutive Windows 1260 sandbox errors with zero prior successes before fast-aborting', async () => {
    const runCommandSequence = async (
      items: ReadonlyArray<{
        readonly id: string
        readonly status: string
        readonly aggregatedOutput?: string
      }>,
    ): Promise<{ interrupted: boolean; completed: boolean }> => {
      let interrupted = false
      let completed = false
      const adapter = new CodexAgentAdapter('/fake/codex', () => {
        const child = fakeCodexProcess((request, respond, notify) => {
          const method = String(Reflect.get(request, 'method'))
          const id = Reflect.get(request, 'id')
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          } else if (method === 'config/read') {
            respond({ id, result: { config: {}, origins: {} } })
          } else if (method === 'thread/start' || method === 'thread/settings/update') {
            respond({
              id,
              result: {
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                thread: { id: 'th-1260-seq' },
                approvalPolicy: 'never',
                approvalsReviewer: 'user',
                sandboxPolicy: { type: 'readOnly', networkAccess: false },
                sandbox: { type: 'readOnly', networkAccess: false },
              },
            })
          } else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-seq', status: 'inProgress', items: [] } } })
            notify({
              method: 'turn/started',
              params: { threadId: 'th-1260-seq', turn: { id: 'turn-seq', status: 'inProgress' } },
            })
            for (const item of items) {
              notify({
                method: 'item/completed',
                params: {
                  threadId: 'th-1260-seq',
                  turnId: 'turn-seq',
                  item: { type: 'commandExecution', ...item },
                },
              })
            }
            notify({
              method: 'item/completed',
              params: {
                threadId: 'th-1260-seq',
                turnId: 'turn-seq',
                item: { id: 'ans', type: 'agentMessage', text: 'Done inspecting.' },
              },
            })
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-1260-seq', turn: { id: 'turn-seq', status: 'completed' } },
            })
          } else if (method === 'turn/interrupt') {
            interrupted = true
            respond({ id, result: {} })
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-1260-seq', turn: { id: 'turn-seq', status: 'interrupted' } },
            })
          }
        })
        return {
          child,
          close: async () => {
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          },
        }
      })
      try {
        for await (const ev of adapter.run(
          {
            runId: randomUUID(),
            sessionId: randomUUID(),
            cwd: '/project',
            model: 'gpt-5.4',
            effort: 'high',
            roleId: 'aide',
            turnWriteAccess: 'read_only',
            permissionMode: 'full',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId: randomUUID(),
              message: { id: randomUUID(), content: 'Inspect repo' },
              comments: [],
            },
          },
          new AbortController().signal,
        )) {
          if (ev.type === 'turn.completed') completed = true
        }
      } finally {
        await adapter.dispose()
      }
      return { interrupted, completed }
    }

    const err1260 = 'CreateProcessWithLogonW failed: 1260 (This program is blocked by group policy)'

    // Non-consecutive 1260 (ordinary failure in between) does NOT abort.
    expect(
      await runCommandSequence([
        { id: 'c1', status: 'failed', aggregatedOutput: err1260 },
        { id: 'c2', status: 'failed', aggregatedOutput: 'rg: exit code 1 (no matches)' },
        { id: 'c3', status: 'failed', aggregatedOutput: err1260 },
      ]),
    ).toEqual({ interrupted: false, completed: true })

    // Duplicate item.id frame does NOT double-count.
    expect(
      await runCommandSequence([
        { id: 'c-dup', status: 'failed', aggregatedOutput: err1260 },
        { id: 'c-dup', status: 'failed', aggregatedOutput: err1260 },
      ]),
    ).toEqual({ interrupted: false, completed: true })

    // Any prior success disables 1260 fast-abort for the turn.
    expect(
      await runCommandSequence([
        { id: 'c-ok', status: 'completed', aggregatedOutput: 'git status clean' },
        { id: 'c-f1', status: 'failed', aggregatedOutput: err1260 },
        { id: 'c-f2', status: 'failed', aggregatedOutput: err1260 },
      ]),
    ).toEqual({ interrupted: false, completed: true })

    // Bare "blocked by group policy" without CreateProcessWithLogonW / codex-command-runner does NOT abort.
    expect(
      await runCommandSequence([
        {
          id: 'c-g1',
          status: 'failed',
          aggregatedOutput: 'This program is blocked by group policy',
        },
        {
          id: 'c-g2',
          status: 'failed',
          aggregatedOutput: 'This program is blocked by group policy',
        },
      ]),
    ).toEqual({ interrupted: false, completed: true })

    // Missing/empty item.id frames cannot prove distinct commands and do NOT abort.
    expect(
      await runCommandSequence([
        { id: '', status: 'failed', aggregatedOutput: err1260 },
        { id: '', status: 'failed', aggregatedOutput: err1260 },
      ]),
    ).toEqual({ interrupted: false, completed: true })

    // Two 1260 frames racing with a natural turn/completed(completed) MUST NOT throw runtime_incompatible:
    // the adapter settles cleanly and delivers the completed answer via archived terminal snapshot.
    let archivedCompleted = false
    const raceAdapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess((request, respond, notify) => {
        const method = String(Reflect.get(request, 'method'))
        const id = Reflect.get(request, 'id')
        if (method === 'initialize') {
          respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
        } else if (method === 'config/read') {
          respond({ id, result: { config: {}, origins: {} } })
        } else if (method === 'thread/start' || method === 'thread/settings/update') {
          respond({
            id,
            result: {
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              thread: { id: 'th-1260-race' },
              approvalPolicy: 'never',
              approvalsReviewer: 'user',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
              sandbox: { type: 'readOnly', networkAccess: false },
            },
          })
        } else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-race', status: 'inProgress', items: [] } } })
          notify({
            method: 'turn/started',
            params: { threadId: 'th-1260-race', turn: { id: 'turn-race', status: 'inProgress' } },
          })
          for (const cmdId of ['c-done-1', 'c-done-2']) {
            notify({
              method: 'item/completed',
              params: {
                threadId: 'th-1260-race',
                turnId: 'turn-race',
                item: {
                  id: cmdId,
                  type: 'commandExecution',
                  status: 'failed',
                  aggregatedOutput: err1260,
                },
              },
            })
          }
          notify({
            method: 'item/completed',
            params: {
              threadId: 'th-1260-race',
              turnId: 'turn-race',
              item: { id: 'ans-race', type: 'agentMessage', text: 'Answer still succeeded.' },
            },
          })
          notify({
            method: 'turn/completed',
            params: { threadId: 'th-1260-race', turn: { id: 'turn-race', status: 'completed' } },
          })
        } else if (method === 'turn/interrupt') {
          respond({ id, result: {} })
        }
      })
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })
    try {
      let fgCompleted = false
      for await (const ev of raceAdapter.run(
        {
          runId: randomUUID(),
          sessionId: randomUUID(),
          cwd: '/project',
          model: 'gpt-5.4',
          effort: 'high',
          roleId: 'aide',
          turnWriteAccess: 'read_only',
          permissionMode: 'full',
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: randomUUID(),
            message: { id: randomUUID(), content: 'Inspect repo' },
            comments: [],
          },
          host: {
            effects: {
              recordArchivedEvent: (archivedEv) => {
                if (archivedEv.type === 'turn.completed' && archivedEv.outcome === 'completed') {
                  archivedCompleted = true
                }
              },
            },
          },
        },
        new AbortController().signal,
      )) {
        if (ev.type === 'turn.completed' && ev.outcome === 'completed') fgCompleted = true
      }
      expect(fgCompleted || archivedCompleted).toBe(true)
    } finally {
      await raceAdapter.dispose()
    }
  })

  it('bounds foreground wait with awaiting_terminal unknown_delivery when 1260 turn/interrupt fails and settles on late exact turn/completed', async () => {
    let interruptCount = 0
    let emitLateNotify: ((msg: object) => void) | undefined
    const effects: string[] = []
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess((request, respond, notify) => {
        emitLateNotify = notify
        const method = String(Reflect.get(request, 'method'))
        const id = Reflect.get(request, 'id')
        if (method === 'initialize') {
          respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
        } else if (method === 'config/read') {
          respond({ id, result: { config: {}, origins: {} } })
        } else if (method === 'thread/start' || method === 'thread/settings/update') {
          respond({
            id,
            result: {
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              thread: { id: 'th-1260-stuck' },
              approvalPolicy: 'never',
              approvalsReviewer: 'user',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
              sandbox: { type: 'readOnly', networkAccess: false },
            },
          })
        } else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-stuck', status: 'inProgress', items: [] } } })
          notify({
            method: 'turn/started',
            params: { threadId: 'th-1260-stuck', turn: { id: 'turn-stuck', status: 'inProgress' } },
          })
          for (const cmdId of ['cmd-1', 'cmd-2']) {
            notify({
              method: 'item/completed',
              params: {
                threadId: 'th-1260-stuck',
                turnId: 'turn-stuck',
                item: {
                  id: cmdId,
                  type: 'commandExecution',
                  status: 'failed',
                  aggregatedOutput:
                    'codex-command-runner-0.177.3.exe failed with code 1260 (blocked by group policy)',
                },
              },
            })
          }
        } else if (method === 'turn/interrupt') {
          interruptCount += 1
          // Refuse interrupt and hold turn/completed until after foreground yields unknown_delivery.
          respond({ id, error: { code: -32000, message: 'Interrupt refused' } })
        }
      })
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    const runId = randomUUID()
    try {
      await expect(
        (async () => {
          for await (const ev of adapter.run(
            {
              runId,
              sessionId: randomUUID(),
              cwd: '/project',
              model: 'gpt-5.4',
              effort: 'high',
              roleId: 'aide',
              turnWriteAccess: 'read_only',
              permissionMode: 'full',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId: randomUUID(),
                message: { id: randomUUID(), content: 'Inspect repo' },
                comments: [],
              },
              host: {
                effects: {
                  reportNativeEffects: (report) => {
                    effects.push(report.state)
                  },
                },
              },
            },
            new AbortController().signal,
          )) {
            void ev
          }
        })(),
      ).rejects.toMatchObject({
        kind: 'unknown_delivery',
        message: expect.stringContaining('sandbox abort could not be confirmed'),
      })
      expect(interruptCount).toBe(1)
      expect(effects).toContain('unknown')
      expect(effects).not.toContain('settled')
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(true)

      // Late exact turn/completed(interrupted) with zero remaining operations settles cleanly.
      emitLateNotify?.({
        method: 'turn/completed',
        params: {
          threadId: 'th-1260-stuck',
          turn: { id: 'turn-stuck', status: 'interrupted' },
        },
      })
      await vi.waitFor(() => {
        expect(effects).toContain('settled')
        expect(adapter.hasActiveBackgroundWork(runId)).toBe(false)
      })
    } finally {
      await adapter.dispose()
    }
  })

  it('clears confirmed-terminated parallel root command via C2 grace when 1260 policy abort triggers and CLI omits item/completed', async () => {
    let interruptCount = 0
    let terminateCount = 0
    const effects: string[] = []
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const child = fakeCodexProcess((request, respond, notify) => {
        const method = String(Reflect.get(request, 'method'))
        const id = Reflect.get(request, 'id')
        if (method === 'initialize') {
          respond({ id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
        } else if (method === 'config/read') {
          respond({ id, result: { config: {}, origins: {} } })
        } else if (method === 'thread/start' || method === 'thread/settings/update') {
          respond({
            id,
            result: {
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              thread: { id: 'th-1260-c2' },
              approvalPolicy: 'never',
              approvalsReviewer: 'user',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
              sandbox: { type: 'readOnly', networkAccess: false },
            },
          })
        } else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-c2', status: 'inProgress', items: [] } } })
          notify({
            method: 'turn/started',
            params: { threadId: 'th-1260-c2', turn: { id: 'turn-c2', status: 'inProgress' } },
          })
          // Parallel root command stays open (CLI will omit its item/completed after terminate).
          notify({
            method: 'item/started',
            params: {
              threadId: 'th-1260-c2',
              turnId: 'turn-c2',
              item: {
                id: 'cmd-parallel',
                type: 'commandExecution',
                source: 'agent',
                processId: 'proc-parallel',
                command: 'rg foo',
              },
            },
          })
          for (const cmdId of ['cmd-1260-1', 'cmd-1260-2']) {
            notify({
              method: 'item/completed',
              params: {
                threadId: 'th-1260-c2',
                turnId: 'turn-c2',
                item: {
                  id: cmdId,
                  type: 'commandExecution',
                  status: 'failed',
                  aggregatedOutput:
                    'CreateProcessWithLogonW failed: 1260 (This program is blocked by group policy)',
                },
              },
            })
          }
        } else if (method === 'thread/backgroundTerminals/list') {
          respond({
            id,
            result: {
              data: [
                {
                  itemId: 'cmd-parallel',
                  processId: 'proc-parallel',
                  command: 'rg foo',
                  cwd: '/project',
                },
              ],
              nextCursor: null,
            },
          })
        } else if (method === 'turn/interrupt') {
          interruptCount += 1
          respond({ id, result: {} })
          notify({
            method: 'turn/completed',
            params: { threadId: 'th-1260-c2', turn: { id: 'turn-c2', status: 'interrupted' } },
          })
        } else if (method === 'thread/backgroundTerminals/terminate') {
          terminateCount += 1
          respond({ id, result: { terminated: true } })
        }
      })
      return {
        child,
        close: async () => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    const runId = randomUUID()
    try {
      await expect(
        (async () => {
          for await (const ev of adapter.run(
            {
              runId,
              sessionId: randomUUID(),
              cwd: '/project',
              model: 'gpt-5.4',
              effort: 'high',
              roleId: 'aide',
              turnWriteAccess: 'read_only',
              permissionMode: 'full',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId: randomUUID(),
                message: { id: randomUUID(), content: 'Inspect repo' },
                comments: [],
              },
              host: {
                effects: {
                  reportNativeEffects: (report) => {
                    effects.push(report.state)
                  },
                },
              },
            },
            new AbortController().signal,
          )) {
            void ev
          }
        })(),
      ).rejects.toMatchObject({
        kind: 'runtime_incompatible',
        message: expect.stringContaining('unelevated'),
      })
      expect(interruptCount).toBe(1)
      expect(terminateCount).toBeGreaterThanOrEqual(1)
      expect(effects).toContain('settled')
      expect(effects).not.toContain('unknown')
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('quarantines an unconfirmed idle-disconnect close without poisoning the next turn, enforces cap, and converges on late release', async () => {
    vi.useFakeTimers()
    let spawnCount = 0
    const releaseGates: Array<{
      released: boolean
      gate: PromiseWithResolvers<void>
      child: ChildProcessWithoutNullStreams
    }> = []

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      spawnCount += 1
      const idx = spawnCount
      const gate = Promise.withResolvers<void>()
      const entry = {
        released: false,
        gate,
        child: undefined as unknown as ChildProcessWithoutNullStreams,
      }
      const child = fakeCodexProcess((request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = Reflect.get(request, 'method')
        if (method === 'initialize') respond({ id, result: { userAgent: 'pact/0.180.0' } })
        else if (method === 'thread/start')
          respond({ id, result: { thread: { id: `th-q-${idx}` } } })
        else if (method === 'thread/resume')
          respond({ id, result: { thread: { id: `th-q-${idx}` } } })
        else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: `turn-q-${idx}` } } })
          notify({
            method: 'item/agentMessage/delta',
            params: {
              threadId: `th-q-${idx}`,
              turnId: `turn-q-${idx}`,
              itemId: 'm1',
              delta: `ok-${idx}`,
            },
          })
          notify({
            method: 'turn/completed',
            params: { threadId: `th-q-${idx}`, turn: { id: `turn-q-${idx}`, status: 'completed' } },
          })
        }
      })
      entry.child = child
      releaseGates.push(entry)
      return {
        child,
        close: async () => {
          throw Object.assign(new Error('Windows process ownership could not be confirmed.'), {
            code: 'unconfirmed_process',
            retryable: true,
          })
        },
        isReleased: () => entry.released,
        whenReleased: () => entry.gate.promise,
      }
    })

    try {
      // Turn 1 succeeds and schedules the 5-minute idle disconnect.
      const events1: NormalizedAgentEvent[] = []
      await collectRun(adapter, {}, undefined, (e) => events1.push(e))
      expect(events1.some((e) => e.type === 'turn.completed' && e.outcome === 'completed')).toBe(
        true,
      )
      expect(spawnCount).toBe(1)

      // 5m idle disconnect fires and fails with unconfirmed_process -> quarantined (1/2).
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 10)
      expect(adapter.diagnostics().open).toBe(false)

      // Turn 2 MUST succeed on a fresh connection instead of replaying the stale rejected close promise.
      const events2: NormalizedAgentEvent[] = []
      await collectRun(adapter, {}, undefined, (e) => events2.push(e))
      expect(events2.some((e) => e.type === 'turn.completed' && e.outcome === 'completed')).toBe(
        true,
      )
      expect(spawnCount).toBe(2)

      // 2nd idle disconnect fails -> quarantined reaches cap (2/2).
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 10)
      await expect(collectRun(adapter)).rejects.toMatchObject({
        kind: 'agent_process_crash',
        retryable: true,
        message: expect.stringContaining('still shutting down'),
      })
      expect(spawnCount).toBe(2)

      // Late physical release of both quarantined processes clears the quarantine -> Turn 3 & dispose succeed!
      for (const entry of releaseGates) {
        Object.assign(entry.child, { exitCode: 0 })
        entry.child.emit('exit', 0, null)
        entry.child.emit('close', 0, null)
        entry.released = true
        entry.gate.resolve()
      }
      await Promise.resolve()
      await Promise.resolve()

      const events3: NormalizedAgentEvent[] = []
      await collectRun(adapter, {}, undefined, (e) => events3.push(e))
      expect(events3.some((e) => e.type === 'turn.completed' && e.outcome === 'completed')).toBe(
        true,
      )
      expect(spawnCount).toBe(3)

      // Release process 3 on dispose so disposal converges cleanly.
      const p3 = releaseGates[2]!
      const disposal = adapter.dispose().catch((err: unknown) => err)
      await Promise.resolve()
      await Promise.resolve()
      expect(await disposal).toMatchObject({
        message: 'Windows process ownership could not be confirmed.',
      })
      Object.assign(p3.child, { exitCode: 0 })
      p3.child.emit('exit', 0, null)
      p3.child.emit('close', 0, null)
      p3.released = true
      p3.gate.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await expect(adapter.dispose()).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('defers 5-minute Lead idle disconnect while a session delegation is active, then disconnects once settled', async () => {
    vi.useFakeTimers()
    let delegationActive = true
    let closedCount = 0
    const adapter = new CodexAgentAdapter(
      '/fake/codex',
      () => {
        const child = fakeCodexProcess((request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = Reflect.get(request, 'method')
          if (method === 'initialize') respond({ id, result: { userAgent: 'pact/0.180.0' } })
          else if (method === 'thread/start') respond({ id, result: { thread: { id: 'th-ka-1' } } })
          else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-ka-1' } } })
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-ka-1', turn: { id: 'turn-ka-1', status: 'completed' } },
            })
          }
        })
        return {
          child,
          close: async () => {
            closedCount += 1
            Object.assign(child, { exitCode: 0 })
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          },
        }
      },
      {},
      undefined,
      () => delegationActive,
    )

    try {
      await collectRun(adapter)
      expect(adapter.diagnostics().open).toBe(true)

      // Advance 11 minutes while delegation is running: connection stays warm (0 idle closes).
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
      expect(closedCount).toBe(0)
      expect(adapter.diagnostics().open).toBe(true)

      // Delegation finishes -> next idle interval cleanly closes the idle connection.
      delegationActive = false
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 10)
      expect(closedCount).toBe(1)
      expect(adapter.diagnostics().open).toBe(false)
    } finally {
      vi.useRealTimers()
      await adapter.dispose()
    }
  })
})

describe('Phase 2 Codex Native baseline, :workspace validation & readOnly escalation guards (R08-R12)', () => {
  it('R08/R09: clean empty-config Native runs 3 turns without no-op updates, restores baseline across Full->Native, and invalidates cache on config drift', async () => {
    const startParams: object[] = []
    const settingsUpdates: object[] = []
    let turnCount = 0
    let currentConfig: Record<string, unknown> = {
      approval_policy: null,
      approvals_reviewer: null,
      sandbox_mode: null,
      default_permissions: null,
      hooks: null,
      mcp_servers: {},
      plugins: {},
    }
    let threadPolicy: {
      approvalPolicy: string
      approvalsReviewer: 'user' | 'auto_review'
      sandbox: object
      activePermissionProfile: { id: string; extends: null } | null
    } = {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: { type: 'readOnly', networkAccess: false },
      activePermissionProfile: { id: ':read-only', extends: null },
    }
    let probeCount = 0
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      const isProbe = probeCount > 0
      probeCount += 1
      return fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') {
            turnCount += 1
            const turnId = `turn-r08-${turnCount}`
            respond({ id, result: { turn: { id: turnId } } })
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-r08', turn: { id: turnId, status: 'completed' } },
            })
          }
        },
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'config/read') {
            respond({ id, result: { config: currentConfig } })
            return true
          }
          if (method === 'hooks/list') {
            respond({
              id,
              result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
            })
            return true
          }
          if (method === 'thread/start') {
            if (!isProbe) startParams.push(params)
            const tid = isProbe ? 'th-r08-probe' : 'th-r08'
            respond({
              id,
              result: {
                thread: {
                  id: tid,
                  ephemeral: Boolean(params['ephemeral']),
                  cwd: String(params['cwd']),
                },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: threadPolicy.approvalPolicy,
                approvalsReviewer: threadPolicy.approvalsReviewer,
                sandbox: threadPolicy.sandbox,
                activePermissionProfile: threadPolicy.activePermissionProfile,
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            respond({
              id,
              result: {
                thread: { id: String(params['threadId']) },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: threadPolicy.approvalPolicy,
                approvalsReviewer: threadPolicy.approvalsReviewer,
                sandbox: threadPolicy.sandbox,
                activePermissionProfile: threadPolicy.activePermissionProfile,
              },
            })
            return true
          }
          if (method === 'thread/settings/update') {
            settingsUpdates.push(params)
            const nextProfile =
              typeof params['permissions'] === 'string'
                ? { id: params['permissions'], extends: null }
                : null
            const nextSandbox =
              params['permissions'] === ':read-only'
                ? { type: 'readOnly', networkAccess: false }
                : (params['sandboxPolicy'] ?? { type: 'dangerFullAccess' })
            threadPolicy = {
              approvalPolicy: String(params['approvalPolicy']),
              approvalsReviewer: params['approvalsReviewer'] as 'user' | 'auto_review',
              sandbox: nextSandbox,
              activePermissionProfile: nextProfile,
            }
            respond({ id, result: {} })
            notify({
              method: 'thread/settings/updated',
              params: {
                threadId: String(params['threadId']),
                threadSettings: {
                  approvalPolicy: threadPolicy.approvalPolicy,
                  approvalsReviewer: threadPolicy.approvalsReviewer,
                  sandboxPolicy: threadPolicy.sandbox,
                  activePermissionProfile: threadPolicy.activePermissionProfile,
                },
              },
            })
            return true
          }
          return false
        },
      )
    })

    try {
      // Turn 1 (fresh Native): omits permission overrides and records baseline (:read-only + auto_review).
      await collectRun(adapter, { permissionMode: 'native' })
      expect(startParams).toHaveLength(1)
      expect(Reflect.get(startParams[0]!, 'approvalPolicy')).toBeUndefined()
      expect(Reflect.get(startParams[0]!, 'approvalsReviewer')).toBeUndefined()
      expect(Reflect.get(startParams[0]!, 'sandbox')).toBeUndefined()
      expect(Reflect.get(startParams[0]!, 'permissions')).toBeUndefined()
      expect(settingsUpdates).toHaveLength(0)

      // Turns 2 & 3 (resumed Native): match remembered baseline without no-op thread/settings/update.
      await collectRun(adapter, { nativeSessionId: 'th-r08', permissionMode: 'native' })
      await collectRun(adapter, { nativeSessionId: 'th-r08', permissionMode: 'native' })
      expect(settingsUpdates).toHaveLength(0)
      expect(probeCount).toBe(1)

      // Turn 4 (Full): updates thread to dangerFullAccess + never + user.
      await collectRun(adapter, { nativeSessionId: 'th-r08', permissionMode: 'full' })
      expect(settingsUpdates).toHaveLength(1)
      expect(settingsUpdates[0]).toMatchObject({
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'dangerFullAccess' },
      })

      // Turn 5 (back to Native): restores measured :read-only + auto_review baseline via update.
      await collectRun(adapter, { nativeSessionId: 'th-r08', permissionMode: 'native' })
      expect(settingsUpdates).toHaveLength(2)
      expect(settingsUpdates[1]).toMatchObject({
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        permissions: ':read-only',
      })
      expect(Reflect.get(settingsUpdates[1]!, 'expectedSandboxPolicy')).toBeUndefined()

      // Turn 6 (config drift): changing config/read invalidates cached baseline and forces fresh probe.
      // Keep :read-only profile on win32 (strict Windows probe contract) while verifying drift on every OS.
      currentConfig = {
        ...currentConfig,
        approval_policy: 'untrusted',
      }
      threadPolicy =
        process.platform === 'win32'
          ? {
              approvalPolicy: 'untrusted',
              approvalsReviewer: 'user',
              sandbox: { type: 'readOnly', networkAccess: false },
              activePermissionProfile: { id: ':read-only', extends: null },
            }
          : {
              approvalPolicy: 'untrusted',
              approvalsReviewer: 'auto_review',
              sandbox: { type: 'dangerFullAccess' },
              activePermissionProfile: null,
            }
      await collectRun(adapter, { nativeSessionId: 'th-r08', permissionMode: 'native' })
      expect(probeCount).toBe(2)
      expect(turnCount).toBe(6)
    } finally {
      await adapter.dispose()
    }
  })

  it('R10: rejects contradictory :workspace + dangerFullAccess receipts across start, resume, settings/updated, custom profile mismatch, and occupied fork', async () => {
    // 1. Fresh Ask thread returning :workspace + dangerFullAccess must fail before turn/start.
    {
      let turns = 0
      const child = fakeCodexProcess(
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') turns += 1
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          if (Reflect.get(request, 'method') === 'thread/start') {
            respond({
              id,
              result: {
                thread: { id: 'th-bad-start' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'dangerFullAccess' },
                activePermissionProfile: { id: ':workspace', extends: null },
              },
            })
            return true
          }
          return false
        },
      )
      const adapter = new CodexAgentAdapter('/fake/codex', () => child)
      try {
        await expect(collectRun(adapter, { permissionMode: 'ask' })).rejects.toThrow(
          /actual native permissions|selected permission mode/u,
        )
        expect(turns).toBe(0)
      } finally {
        await adapter.dispose()
      }
    }

    // 2. Resumed thread returning :workspace + dangerFullAccess is rejected in applyPermissionSettings.
    {
      let turns = 0
      const child = fakeCodexProcess(
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') turns += 1
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          if (Reflect.get(request, 'method') === 'thread/resume') {
            respond({
              id,
              result: {
                thread: { id: 'th-bad-resume' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'dangerFullAccess' },
                activePermissionProfile: { id: ':workspace', extends: null },
              },
            })
            return true
          }
          return false
        },
      )
      const adapter = new CodexAgentAdapter('/fake/codex', () => child)
      try {
        await expect(
          collectRun(adapter, { nativeSessionId: 'th-bad-resume', permissionMode: 'ask' }),
        ).rejects.toThrow(/contradicts its sandbox/u)
        expect(turns).toBe(0)
      } finally {
        await adapter.dispose()
      }
    }

    // 3. Custom named profile with same id ('corp-profile') but drifted sandbox is rejected.
    {
      let turnCount = 0
      let resumeSandbox: object = {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
      }
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') {
            turnCount += 1
            respond({ id, result: { turn: { id: `turn-corp-${turnCount}` } } })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'th-corp',
                turn: { id: `turn-corp-${turnCount}`, status: 'completed' },
              },
            })
          }
        },
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  default_permissions: 'corp-profile',
                  approval_policy: 'on-request',
                  approvals_reviewer: 'user',
                },
              },
            })
            return true
          }
          if (method === 'thread/start') {
            respond({
              id,
              result: {
                thread: { id: 'th-corp' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                activePermissionProfile: { id: 'corp-profile', extends: null },
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            respond({
              id,
              result: {
                thread: { id: 'th-corp' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: resumeSandbox,
                activePermissionProfile: { id: 'corp-profile', extends: null },
              },
            })
            return true
          }
          if (method === 'thread/settings/update') {
            respond({ id, result: {} })
            notify({
              method: 'thread/settings/updated',
              params: {
                threadId: 'th-corp',
                threadSettings: {
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandboxPolicy: { type: 'dangerFullAccess' },
                  activePermissionProfile: { id: 'corp-profile', extends: null },
                },
              },
            })
            return true
          }
          return false
        },
      )
      const adapter = new CodexAgentAdapter('/fake/codex', () => child)
      try {
        await collectRun(adapter, { permissionMode: 'native' })
        resumeSandbox = { type: 'dangerFullAccess' }
        await expect(
          collectRun(adapter, { nativeSessionId: 'th-corp', permissionMode: 'native' }),
        ).rejects.toThrow(/did not match/u)
        expect(turnCount).toBe(1)
      } finally {
        await adapter.dispose()
      }
    }

    // 4. Occupied fork enforces applyPermissionSettings and still unloads forked thread on rejection.
    {
      let unsubscribedThread: string | undefined
      const child = fakeCodexProcess(
        (request, respond) => {
          if (Reflect.get(request, 'method') === 'initialize')
            respond({ id: Reflect.get(request, 'id'), result: {} })
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'thread/fork') {
            respond({
              id,
              result: {
                thread: { id: 'th-forked-bad' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'dangerFullAccess' },
                activePermissionProfile: { id: ':workspace', extends: null },
              },
            })
            return true
          }
          if (method === 'thread/unsubscribe') {
            unsubscribedThread = String(params['threadId'])
            respond({ id, result: { status: 'notLoaded' } })
            return true
          }
          return false
        },
      )
      const adapter = new CodexAgentAdapter('/fake/codex', () => child)
      try {
        await expect(
          adapter.forkOccupiedThread(
            {
              nativeSessionId: 'th-occupied',
              cwd: '/project',
              permissionMode: 'ask',
            },
            new AbortController().signal,
          ),
        ).rejects.toThrow(/contradicts its sandbox/u)
        expect(unsubscribedThread).toBe('th-forked-bad')
      } finally {
        await adapter.dispose()
      }
    }
  })

  it.skipIf(process.platform === 'win32')(
    'R11: fresh roleReadOnly + Native starts directly without a probe, caches readOnlyPolicy separately from writable baseline, preserves external MCP, and handles exact :read-only no-op',
    async () => {
      const liveStarts: Array<Record<string, unknown>> = []
      const liveResumes: Array<Record<string, unknown>> = []
      const probeStarts: Array<Record<string, unknown>> = []
      const roleSettingsUpdates: Array<Record<string, unknown>> = []
      let spawns = 0
      let turnSeq = 0
      const adapter = new CodexAgentAdapter('/fake/codex', () => {
        spawns += 1
        const isProbe = spawns === 2
        return fakeCodexProcess(
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'initialize') respond({ id, result: {} })
            else if (method === 'turn/start') {
              const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
              const tid = String(params['threadId'])
              const turnId = `turn-${tid}-${++turnSeq}`
              respond({ id, result: { turn: { id: turnId } } })
              notify({
                method: 'turn/completed',
                params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
              })
            }
          },
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
            if (method === 'config/read') {
              respond({
                id,
                result: {
                  config: {
                    approval_policy: 'on-request',
                    approvals_reviewer: null,
                    sandbox_mode: 'workspace-write',
                    sandbox_workspace_write: { network_access: true },
                    hooks: null,
                    mcp_servers: { user_ext: { url: 'http://127.0.0.1:9999' } },
                    plugins: {},
                  },
                },
              })
              return true
            }
            if (method === 'hooks/list') {
              respond({
                id,
                result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
              })
              return true
            }
            if (method === 'thread/start') {
              if (isProbe) {
                probeStarts.push(params)
                respond({
                  id,
                  result: {
                    thread: {
                      id: 'th-probe-writable',
                      ephemeral: true,
                      cwd: String(params['cwd']),
                    },
                    model: 'gpt-test',
                    reasoningEffort: 'medium',
                    approvalPolicy: 'on-request',
                    approvalsReviewer: 'auto_review',
                    sandbox: {
                      type: 'workspaceWrite',
                      writableRoots: [],
                      networkAccess: true,
                      excludeTmpdirEnvVar: false,
                      excludeSlashTmp: false,
                    },
                    activePermissionProfile: null,
                  },
                })
                return true
              }
              liveStarts.push(params)
              const isRo = params['sandbox'] === 'read-only'
              respond({
                id,
                result: {
                  thread: { id: isRo ? 'th-role-ro' : 'th-writable-after' },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: isRo ? 'user' : 'auto_review',
                  sandbox: isRo
                    ? { type: 'readOnly', networkAccess: false }
                    : {
                        type: 'workspaceWrite',
                        writableRoots: [],
                        networkAccess: true,
                        excludeTmpdirEnvVar: false,
                        excludeSlashTmp: false,
                      },
                  activePermissionProfile: null,
                },
              })
              return true
            }
            if (method === 'thread/resume') {
              liveResumes.push(params)
              const tid = String(params['threadId'])
              respond({
                id,
                result: {
                  thread: { id: tid },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: tid === 'th-role-ro' ? 'user' : 'auto_review',
                  sandbox: { type: 'readOnly', networkAccess: true },
                  activePermissionProfile: null,
                },
              })
              return true
            }
            if (method === 'thread/settings/update') {
              roleSettingsUpdates.push(params)
              respond({ id, result: {} })
              notify({
                method: 'thread/settings/updated',
                params: {
                  threadId: String(params['threadId']),
                  threadSettings: {
                    approvalPolicy: params['approvalPolicy'],
                    approvalsReviewer: params['approvalsReviewer'],
                    sandboxPolicy: params['sandboxPolicy'],
                  },
                },
              })
              return true
            }
            return false
          },
        )
      })

      try {
        // Turn 1: fresh roleReadOnly + Native starts directly with ONLY sandbox:'read-only' (0 probes!),
        // preserves external MCP on role thread, inherits approvalPolicy/approvalsReviewer from readback,
        // and updates networkAccess:true from sandbox_workspace_write.network_access.
        await collectRun(adapter, {
          permissionMode: 'native',
          roleCapability: 'read_only',
          turnWriteAccess: 'read_only',
          strictFrozenReadOnly: false,
        })
        expect(probeStarts).toHaveLength(0)
        expect(spawns).toBe(1)
        expect(liveStarts).toHaveLength(1)
        expect(liveStarts[0]).toMatchObject({ sandbox: 'read-only' })
        expect(liveStarts[0]!['approvalPolicy']).toBeUndefined()
        expect(liveStarts[0]!['approvalsReviewer']).toBeUndefined()
        expect(
          Reflect.get(liveStarts[0]!['config'] as object, 'mcp_servers.user_ext.enabled'),
        ).toBeUndefined()
        expect(roleSettingsUpdates).toHaveLength(1)
        expect(roleSettingsUpdates[0]).toMatchObject({
          threadId: 'th-role-ro',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandboxPolicy: { type: 'readOnly', networkAccess: true },
        })

        // Turn 2: persistent read-only Lead 2nd turn reuses cached readOnlyPolicy (0 probes, 0 updates).
        await collectRun(adapter, {
          nativeSessionId: 'th-role-ro',
          permissionMode: 'native',
          roleCapability: 'read_only',
          turnWriteAccess: 'read_only',
          strictFrozenReadOnly: false,
        })
        expect(probeStarts).toHaveLength(0)
        expect(spawns).toBe(1)
        expect(roleSettingsUpdates).toHaveLength(1)

        // Turn 3: RESUMED writable Native turn must NOT reuse Turn 1's readOnlyPolicy; it runs the
        // writable probe (disabling external MCPs in probe only) and restores workspaceWrite + auto_review!
        await collectRun(adapter, {
          nativeSessionId: 'th-writable-existing',
          permissionMode: 'native',
        })
        expect(probeStarts).toHaveLength(1)
        expect(
          Reflect.get(probeStarts[0]!['config'] as object, 'mcp_servers.user_ext.enabled'),
        ).toBe(false)
        expect(spawns).toBe(2)
        expect(liveResumes).toHaveLength(2)
        expect(roleSettingsUpdates).toHaveLength(2)
        expect(roleSettingsUpdates[1]).toMatchObject({
          threadId: 'th-writable-existing',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'auto_review',
          sandboxPolicy: {
            type: 'workspaceWrite',
            writableRoots: [],
            networkAccess: true,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
        })

        // Turn 4: fresh writable Native turn omits overrides cleanly.
        await collectRun(adapter, { permissionMode: 'native' })
        expect(liveStarts).toHaveLength(2)
        expect(liveStarts[1]!['sandbox']).toBeUndefined()
        expect(liveStarts[1]!['approvalPolicy']).toBeUndefined()
      } finally {
        await adapter.dispose()
      }

      // Part B: fresh roleReadOnly + Native returning activePermissionProfile ':read-only' with
      // sandbox_mode: null (networkAccess: false) must treat the readback as an exact no-op
      // (0 thread/settings/update calls, zero notification timeout).
      let noOpUpdates = 0
      const noOpAdapter = new CodexAgentAdapter('/fake/codex', () =>
        fakeCodexProcess(
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'initialize') respond({ id, result: {} })
            else if (method === 'turn/start') {
              respond({ id, result: { turn: { id: 'turn-ro-noop' } } })
              notify({
                method: 'turn/completed',
                params: {
                  threadId: 'th-ro-noop',
                  turn: { id: 'turn-ro-noop', status: 'completed' },
                },
              })
            }
          },
          (request, respond) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'config/read') {
              respond({
                id,
                result: {
                  config: {
                    approval_policy: null,
                    approvals_reviewer: null,
                    sandbox_mode: null,
                    hooks: null,
                    mcp_servers: {},
                    plugins: {},
                  },
                },
              })
              return true
            }
            if (method === 'thread/start') {
              respond({
                id,
                result: {
                  thread: { id: 'th-ro-noop' },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: { type: 'readOnly', networkAccess: false },
                  activePermissionProfile: { id: ':read-only', extends: null },
                },
              })
              return true
            }
            if (method === 'thread/settings/update') {
              noOpUpdates += 1
              respond({ id, result: {} })
              return true
            }
            return false
          },
        ),
      )
      try {
        await collectRun(noOpAdapter, {
          permissionMode: 'native',
          roleCapability: 'read_only',
          turnWriteAccess: 'read_only',
          strictFrozenReadOnly: false,
        })
        expect(noOpUpdates).toBe(0)
      } finally {
        await noOpAdapter.dispose()
      }
    },
  )

  it('R12: roleReadOnly rejects modern & legacy escalations (including writeStdin and combined network+additionalPermissions) while Windows probe rejects non-:read-only receipts', async () => {
    const replies: Array<{ id: unknown; error?: unknown; result?: unknown }> = []
    const permSpy = vi
      .fn<
        (req: {
          readonly actions?:
            | ReadonlyArray<{ readonly id: string; readonly kind: string }>
            | undefined
        }) => Promise<string>
      >()
      .mockImplementation((req) =>
        Promise.resolve(req.actions?.find((action) => action.kind === 'allow')?.id ?? 'allow_once'),
      )
    const child = fakeCodexProcess(
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = String(Reflect.get(request, 'method'))
        if (method === 'initialize') respond({ id, result: {} })
        else if (method === 'turn/start') {
          respond({ id, result: { turn: { id: 'turn-r12' } } })
          // 1. writeStdin command approval -> denied
          notify({
            id: 901,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'th-r12',
              turnId: 'turn-r12',
              itemId: 'stdin-1',
              kind: 'writeStdin',
              networkApprovalContext: { host: 'api.example.com', protocol: 'https' },
            },
          })
          // 2. networkApprovalContext combined with additionalPermissions -> denied
          notify({
            id: 902,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'th-r12',
              turnId: 'turn-r12',
              itemId: 'combo-1',
              networkApprovalContext: { host: 'api.example.com', protocol: 'https' },
              additionalPermissions: { fileSystem: { read: ['/tmp'] } },
            },
          })
          // 3. legacy applyPatchApproval -> denied
          notify({
            id: 903,
            method: 'applyPatchApproval',
            params: {
              conversationId: 'th-r12',
              callId: 'patch-1',
              fileChanges: { '/project/a.ts': { type: 'update' } },
            },
          })
          // 4. pure read-only item/permissions/requestApproval -> allowed to bubble
          notify({
            id: 904,
            method: 'item/permissions/requestApproval',
            params: {
              threadId: 'th-r12',
              turnId: 'turn-r12',
              itemId: 'perm-ro-1',
              permissions: { fileSystem: { read: ['/project/README.md'] } },
            },
          })
          setTimeout(() => {
            notify({
              method: 'turn/completed',
              params: { threadId: 'th-r12', turn: { id: 'turn-r12', status: 'completed' } },
            })
          }, 30)
        }
      },
      (request, respond) => {
        const id = Reflect.get(request, 'id')
        const method = Reflect.get(request, 'method')
        if (!method) {
          replies.push({
            id,
            error: Reflect.get(request, 'error'),
            result: Reflect.get(request, 'result'),
          })
          return true
        }
        if (method === 'thread/start') {
          respond({
            id,
            result: {
              thread: { id: 'th-r12' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: { type: 'readOnly', networkAccess: true },
            },
          })
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      await collectRun(adapter, {
        permissionMode: 'ask',
        roleCapability: 'read_only',
        turnWriteAccess: 'read_only',
        strictFrozenReadOnly: false,
        host: { interactions: { requestPermission: permSpy } },
      })
      expect(replies.find((entry) => entry.id === 901)?.error).toBeDefined()
      expect(replies.find((entry) => entry.id === 902)?.error).toBeDefined()
      expect(replies.find((entry) => entry.id === 903)?.error).toBeDefined()
      expect(replies.find((entry) => entry.id === 904)?.error).toBeUndefined()
      expect(permSpy).toHaveBeenCalledTimes(1)
    } finally {
      await adapter.dispose()
    }

    // Windows strict probe: refuses non-:read-only receipt AND succeeds cleanly on exact :read-only recovery.
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let winSpawns = 0
    let winProbeStarts = 0
    const winAdapter = new CodexAgentAdapter('/fake/codex', () => {
      winSpawns += 1
      return fakeCodexProcess(
        (request, respond) => {
          if (Reflect.get(request, 'method') === 'initialize')
            respond({ id: Reflect.get(request, 'id'), result: {} })
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  approval_policy: null,
                  approvals_reviewer: null,
                  sandbox_mode: null,
                  hooks: null,
                  mcp_servers: {},
                  plugins: {},
                },
              },
            })
            return true
          }
          if (method === 'hooks/list') {
            respond({
              id,
              result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
            })
            return true
          }
          if (method === 'thread/start') {
            winProbeStarts += 1
            respond({
              id,
              result: {
                thread: { id: 'th-win-probe', ephemeral: true, cwd: String(params['cwd']) },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                activePermissionProfile: { id: ':workspace', extends: null },
              },
            })
            return true
          }
          return false
        },
      )
    })
    let winOkSpawns = 0
    const winOkUpdates: object[] = []
    const winOkAdapter = new CodexAgentAdapter('/fake/codex', () => {
      winOkSpawns += 1
      return fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-win-ok' } } })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'th-win-ok',
                turn: { id: 'turn-win-ok', status: 'completed' },
              },
            })
          }
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  approval_policy: null,
                  approvals_reviewer: null,
                  sandbox_mode: null,
                  hooks: null,
                  mcp_servers: {},
                  plugins: {},
                },
              },
            })
            return true
          }
          if (method === 'hooks/list') {
            respond({
              id,
              result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
            })
            return true
          }
          if (method === 'thread/start') {
            respond({
              id,
              result: {
                thread: { id: 'th-win-probe-ok', ephemeral: true, cwd: String(params['cwd']) },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'readOnly', networkAccess: false },
                activePermissionProfile: { id: ':read-only', extends: null },
              },
            })
            return true
          }
          if (method === 'thread/settings/update') {
            winOkUpdates.push(params)
            return false
          }
          return false
        },
      )
    })
    try {
      await expect(
        collectRun(winAdapter, { nativeSessionId: 'th-win-existing', permissionMode: 'native' }),
      ).rejects.toThrow(/Native default permissions could not be safely resolved/u)
      expect(winSpawns).toBe(2)
      expect(winProbeStarts).toBe(1)

      await collectRun(winOkAdapter, { nativeSessionId: 'th-win-ok', permissionMode: 'native' })
      expect(winOkSpawns).toBe(2)
      expect(winOkUpdates).toEqual([
        {
          threadId: 'th-win-ok',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          permissions: ':read-only',
        },
      ])
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
      await winAdapter.dispose()
      await winOkAdapter.dispose()
    }
  })

  it('F2: Stop-then-Retry during slow inspection close and concurrent waiter abort never poison sibling turns', async () => {
    // Part A: Turn 1 aborts while inspection process delays physical close; Turn 2 immediately retries and succeeds.
    let spawns = 0
    let releaseFirstClose!: () => void
    const firstProbeEntered = Promise.withResolvers<void>()
    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      spawns += 1
      const currentSpawn = spawns
      const child = fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-f2-retry' } } })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'th-f2-retry',
                turn: { id: 'turn-f2-retry', status: 'completed' },
              },
            })
          }
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  approval_policy: null,
                  approvals_reviewer: null,
                  sandbox_mode: null,
                  hooks: null,
                  mcp_servers: {},
                  plugins: {},
                },
              },
            })
            return true
          }
          if (method === 'hooks/list') {
            respond({
              id,
              result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
            })
            return true
          }
          if (method === 'thread/start') {
            if (currentSpawn === 2) {
              firstProbeEntered.resolve()
              return true // hang first probe until cancelled
            }
            respond({
              id,
              result: {
                thread: {
                  id: `th-f2-probe-${currentSpawn}`,
                  ephemeral: true,
                  cwd: String(params['cwd']),
                },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'readOnly', networkAccess: false },
                activePermissionProfile: { id: ':read-only', extends: null },
              },
            })
            return true
          }
          return false
        },
      )
      return {
        child,
        close: async () => {
          if (currentSpawn === 2) {
            await new Promise<void>((resolve) => {
              releaseFirstClose = resolve
            })
          }
          Object.assign(child, { exitCode: 0 })
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        },
      }
    })

    try {
      const c1 = new AbortController()
      const turn1 = collectRun(
        adapter,
        { nativeSessionId: 'th-f2-retry', permissionMode: 'native' },
        c1.signal,
      )
      await firstProbeEntered.promise
      c1.abort()
      await expect(turn1).rejects.toMatchObject({ kind: 'user_stopped' })

      // Launch Turn 2 immediately while Turn 1's inspection close is still pending.
      const turn2 = collectRun(adapter, {
        nativeSessionId: 'th-f2-retry',
        permissionMode: 'native',
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      releaseFirstClose()
      await turn2
      expect(spawns).toBe(3)
    } finally {
      await adapter.dispose()
    }

    // Part B: Two concurrent callers share entry.pending; Caller 1 aborts while Caller 2 succeeds.
    let sharedSpawns = 0
    let respondSharedProbe!: () => void
    const sharedProbeStarted = Promise.withResolvers<void>()
    const sharedAdapter = new CodexAgentAdapter('/fake/codex', () => {
      sharedSpawns += 1
      const currentSpawn = sharedSpawns
      return fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') respond({ id, result: {} })
          else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-f2-shared' } } })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'th-f2-b',
                turn: { id: 'turn-f2-shared', status: 'completed' },
              },
            })
          }
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  approval_policy: null,
                  approvals_reviewer: null,
                  sandbox_mode: null,
                  hooks: null,
                  mcp_servers: {},
                  plugins: {},
                },
              },
            })
            return true
          }
          if (method === 'hooks/list') {
            respond({
              id,
              result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
            })
            return true
          }
          if (method === 'thread/start' && currentSpawn === 2) {
            sharedProbeStarted.resolve()
            respondSharedProbe = () => {
              respond({
                id,
                result: {
                  thread: { id: 'th-f2-shared-probe', ephemeral: true, cwd: String(params['cwd']) },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: { type: 'readOnly', networkAccess: false },
                  activePermissionProfile: { id: ':read-only', extends: null },
                },
              })
            }
            return true
          }
          if (method === 'thread/fork') {
            respond({
              id,
              result: {
                thread: { id: 'th-f2-forked' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: { type: 'readOnly', networkAccess: false },
                activePermissionProfile: { id: ':read-only', extends: null },
              },
            })
            return true
          }
          if (method === 'thread/unsubscribe') {
            respond({ id, result: { status: 'notLoaded' } })
            return true
          }
          return false
        },
      )
    })

    try {
      const caller1Abort = new AbortController()
      const caller1 = sharedAdapter.forkOccupiedThread(
        { nativeSessionId: 'th-f2-a', cwd: '/project', permissionMode: 'native' },
        caller1Abort.signal,
      )
      await sharedProbeStarted.promise
      const caller2 = collectRun(sharedAdapter, {
        nativeSessionId: 'th-f2-b',
        permissionMode: 'native',
      })
      await new Promise((resolve) => setTimeout(resolve, 15))
      caller1Abort.abort()
      await expect(caller1).rejects.toMatchObject({ kind: 'user_stopped' })
      respondSharedProbe()
      await caller2
      expect(sharedSpawns).toBe(2)
    } finally {
      await sharedAdapter.dispose()
    }
  })

  it('F3: cold Ask->Native clears sticky :workspace profile and snake_case granular approval_policy falls through to probe', async () => {
    // Part A: Cold Ask first turn -> switch to Native with explicit sandbox_mode=workspace-write
    // where thread/resume still carries activePermissionProfile: ':workspace'. Must send thread/settings/update!
    const updates: Array<Record<string, unknown>> = []
    let turnNum = 0
    const child = fakeCodexProcess(
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = String(Reflect.get(request, 'method'))
        if (method === 'initialize') respond({ id, result: {} })
        else if (method === 'turn/start') {
          turnNum += 1
          respond({ id, result: { turn: { id: `turn-f3-${turnNum}` } } })
          notify({
            method: 'turn/completed',
            params: {
              threadId: 'th-f3-sticky',
              turn: { id: `turn-f3-${turnNum}`, status: 'completed' },
            },
          })
        }
      },
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = String(Reflect.get(request, 'method'))
        const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
        if (method === 'config/read') {
          respond({
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                approvals_reviewer: 'user',
                sandbox_mode: 'workspace-write',
              },
            },
          })
          return true
        }
        if (method === 'thread/start') {
          respond({
            id,
            result: {
              thread: { id: 'th-f3-sticky' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
              activePermissionProfile: { id: ':workspace', extends: null },
            },
          })
          return true
        }
        if (method === 'thread/resume') {
          respond({
            id,
            result: {
              thread: { id: 'th-f3-sticky' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
              activePermissionProfile: { id: ':workspace', extends: null },
            },
          })
          return true
        }
        if (method === 'thread/settings/update') {
          updates.push(params)
          respond({ id, result: {} })
          notify({
            method: 'thread/settings/updated',
            params: {
              threadId: 'th-f3-sticky',
              threadSettings: {
                approvalPolicy: params['approvalPolicy'],
                approvalsReviewer: params['approvalsReviewer'],
                sandboxPolicy: params['sandboxPolicy'],
                activePermissionProfile: null,
              },
            },
          })
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      await collectRun(adapter, { permissionMode: 'ask' })
      await collectRun(adapter, { nativeSessionId: 'th-f3-sticky', permissionMode: 'native' })
      expect(updates).toHaveLength(1)
      expect(updates[0]).toMatchObject({
        threadId: 'th-f3-sticky',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
      })
      expect(updates[0]!['permissions']).toBeUndefined()
      expect(updates[0]!['expectedSandboxPolicy']).toBeUndefined()
    } finally {
      await adapter.dispose()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'F3 Part B: TOML snake_case granular approval_policy bypasses configuredBaseline and probes canonical camelCase approvalPolicy',
    async () => {
      let granSpawns = 0
      const granUpdates: Array<Record<string, unknown>> = []
      const granAdapter = new CodexAgentAdapter('/fake/codex', () => {
        granSpawns += 1
        return fakeCodexProcess(
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'initialize') respond({ id, result: {} })
            else if (method === 'turn/start') {
              respond({ id, result: { turn: { id: 'turn-gran' } } })
              notify({
                method: 'turn/completed',
                params: {
                  threadId: 'th-gran',
                  turn: { id: 'turn-gran', status: 'completed' },
                },
              })
            }
          },
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
            if (method === 'config/read') {
              respond({
                id,
                result: {
                  config: {
                    approval_policy: { granular: { sandbox_approval: true } },
                    approvals_reviewer: 'user',
                    sandbox_mode: 'workspace-write',
                    hooks: null,
                    mcp_servers: {},
                    plugins: {},
                  },
                },
              })
              return true
            }
            if (method === 'hooks/list') {
              respond({
                id,
                result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
              })
              return true
            }
            if (method === 'thread/start') {
              respond({
                id,
                result: {
                  thread: { id: 'th-gran-probe', ephemeral: true, cwd: String(params['cwd']) },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: { granular: { sandboxApproval: true } },
                  approvalsReviewer: 'user',
                  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                  activePermissionProfile: null,
                },
              })
              return true
            }
            if (method === 'thread/settings/update') {
              granUpdates.push(params)
              respond({ id, result: {} })
              notify({
                method: 'thread/settings/updated',
                params: {
                  threadId: 'th-gran',
                  threadSettings: {
                    approvalPolicy: params['approvalPolicy'],
                    approvalsReviewer: params['approvalsReviewer'],
                    sandboxPolicy: params['sandboxPolicy'],
                    activePermissionProfile: null,
                  },
                },
              })
              return true
            }
            return false
          },
        )
      })
      try {
        await collectRun(granAdapter, { nativeSessionId: 'th-gran', permissionMode: 'native' })
        expect(granSpawns).toBe(2)
        expect(granUpdates).toHaveLength(1)
        expect(granUpdates[0]!['approvalPolicy']).toEqual({ granular: { sandboxApproval: true } })
      } finally {
        await granAdapter.dispose()
      }
    },
  )

  it('F4: auto-fork rejects contradictory :workspace + dangerFullAccess before commit and awaits thread/unsubscribe before run() rejects', async () => {
    const order: string[] = []
    const commitSpy = vi
      .fn<() => { readonly ok: true; readonly bindingGeneration: number }>()
      .mockReturnValue({ ok: true, bindingGeneration: 1 })
    const child = fakeCodexProcess(
      (request, respond) => {
        if (Reflect.get(request, 'method') === 'initialize')
          respond({ id: Reflect.get(request, 'id'), result: {} })
      },
      (request, respond) => {
        const id = Reflect.get(request, 'id')
        const method = String(Reflect.get(request, 'method'))
        const params = (Reflect.get(request, 'params') ?? {}) as Record<string, unknown>
        if (method === 'thread/read') {
          respond({
            id,
            result: {
              thread: { id: String(params['threadId']), status: { type: 'idle' } },
            },
          })
          return true
        }
        if (method === 'thread/resume') {
          respond({
            id,
            error: {
              code: -32600,
              message: 'thread th-occupied-f4 already has an active writer',
            },
          })
          return true
        }
        if (method === 'thread/fork') {
          respond({
            id,
            result: {
              thread: { id: 'th-autofork-bad' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: { type: 'dangerFullAccess' },
              activePermissionProfile: { id: ':workspace', extends: null },
            },
          })
          return true
        }
        if (method === 'thread/unsubscribe') {
          setTimeout(() => {
            order.push(`unsubscribe:${String(params['threadId'])}`)
            respond({ id, result: { status: 'notLoaded' } })
          }, 25)
          return true
        }
        return false
      },
    )
    const adapter = new CodexAgentAdapter('/fake/codex', () => child)
    try {
      await expect(
        collectRun(adapter, {
          nativeSessionId: 'th-occupied-f4',
          permissionMode: 'ask',
          host: {
            lifecycle: {
              commitOccupiedForkRebind: commitSpy,
            },
          },
        }),
      ).rejects.toThrow(/contradicts its sandbox/u)
      order.push('run_rejected')
      expect(commitSpy).not.toHaveBeenCalled()
      expect(order).toEqual(['unsubscribe:th-autofork-bad', 'run_rejected'])
    } finally {
      await adapter.dispose()
    }
  })

  it('Final Gate S1-2: reschedules 5-minute idle disconnect after delayed inspection release and early forkOccupiedThread failure', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      // Part 1: Delayed native inspection reader release after abort (with NO retry) MUST close idle main connection after 5 min.
      let spawns = 0
      let mainClosed = false
      let releaseInspectionClose!: () => void
      const inspectionStarted = Promise.withResolvers<void>()
      const adapter = new CodexAgentAdapter('/fake/codex', () => {
        spawns += 1
        const currentSpawn = spawns
        const child = fakeCodexProcess(
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'initialize') respond({ id, result: {} })
            else if (method === 'turn/start') {
              respond({ id, result: { turn: { id: 'turn-s1-2' } } })
              notify({
                method: 'turn/completed',
                params: { threadId: 'th-s1-2', turn: { id: 'turn-s1-2', status: 'completed' } },
              })
            }
          },
          (request, respond) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'config/read') {
              respond({
                id,
                result: {
                  config: {
                    approval_policy: null,
                    approvals_reviewer: null,
                    sandbox_mode: null,
                    hooks: null,
                    mcp_servers: {},
                    plugins: {},
                  },
                },
              })
              return true
            }
            if (method === 'hooks/list') {
              respond({
                id,
                result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
              })
              return true
            }
            if (method === 'thread/resume') {
              respond({
                id,
                result: {
                  thread: { id: 'th-s1-2' },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: {
                    type: 'workspaceWrite',
                    writableRoots: ['/project'],
                    networkAccess: false,
                  },
                  activePermissionProfile: { id: ':workspace', extends: null },
                },
              })
              return true
            }
            if (method === 'thread/start' && currentSpawn === 2) {
              inspectionStarted.resolve()
              return true
            }
            return false
          },
        )
        return {
          child,
          close: async () => {
            if (currentSpawn === 1) mainClosed = true
            if (currentSpawn === 2) {
              await new Promise<void>((resolve) => {
                releaseInspectionClose = resolve
              })
            }
            Object.assign(child, { exitCode: 0 })
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          },
        }
      })

      try {
        // Warm main connection first via Ask turn so main connection exists before Native probe aborts.
        await collectRun(adapter, { nativeSessionId: 'th-s1-2', permissionMode: 'ask' })
        const ac = new AbortController()
        const abortedRun = collectRun(
          adapter,
          { nativeSessionId: 'th-s1-2', permissionMode: 'native' },
          ac.signal,
        )
        await inspectionStarted.promise
        ac.abort()
        await expect(abortedRun).rejects.toMatchObject({ kind: 'user_stopped' })
        // Before inspection finishes closing, main connection must stay open even past 5 minutes.
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
        expect(mainClosed).toBe(false)
        // Once delayed inspection physically releases, idle disconnect MUST be rescheduled and close after 5 min!
        releaseInspectionClose()
        await vi.advanceTimersByTimeAsync(50)
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
        expect(mainClosed).toBe(true)
      } finally {
        await adapter.dispose()
      }

      // Part 2: Early forkOccupiedThread failure (before candidate thread creation) MUST still schedule 5-min idle disconnect.
      let forkConnClosed = false
      const forkAdapter = new CodexAgentAdapter('/fake/codex', () => {
        const child = fakeCodexProcess(
          (request, respond) => {
            if (String(Reflect.get(request, 'method')) === 'initialize') {
              respond({ id: Reflect.get(request, 'id'), result: {} })
            }
          },
          (request, respond) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'thread/fork') {
              respond({ id, error: { code: -32_000, message: 'fork rejected early' } })
              return true
            }
            return false
          },
        )
        return {
          child,
          close: async () => {
            forkConnClosed = true
            Object.assign(child, { exitCode: 0 })
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          },
        }
      })
      try {
        await expect(
          forkAdapter.forkOccupiedThread(
            {
              cwd: '/tmp/pact-s1-2-fork',
              nativeSessionId: 'th-src',
              model: null,
              effort: null,
              permissionMode: 'ask',
            },
            new AbortController().signal,
          ),
        ).rejects.toThrow(/fork rejected early/u)
        expect(forkConnClosed).toBe(false)
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
        expect(forkConnClosed).toBe(true)
      } finally {
        await forkAdapter.dispose()
      }

      // Part 3 (S1-R2-2): If connection A detaches while delayed inspection is still closing and
      // replacement connection B completes an Ask run, releasing the delayed inspection MUST still
      // schedule 5-minute idle disconnect on connection B.
      let crossSpawns = 0
      let connAChild!: ReturnType<typeof fakeCodexProcess>
      let connBClosed = false
      let releaseCrossInspection!: () => void
      const crossInspectionStarted = Promise.withResolvers<void>()
      const crossAdapter = new CodexAgentAdapter('/fake/codex', () => {
        crossSpawns += 1
        const currentSpawn = crossSpawns
        const child = fakeCodexProcess(
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'initialize') respond({ id, result: {} })
            else if (method === 'turn/start') {
              respond({ id, result: { turn: { id: `turn-cross-${currentSpawn}` } } })
              notify({
                method: 'turn/completed',
                params: {
                  threadId: 'th-cross',
                  turn: { id: `turn-cross-${currentSpawn}`, status: 'completed' },
                },
              })
            }
          },
          (request, respond) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'config/read') {
              respond({
                id,
                result: {
                  config: {
                    approval_policy: null,
                    approvals_reviewer: null,
                    sandbox_mode: null,
                    hooks: null,
                    mcp_servers: {},
                    plugins: {},
                  },
                },
              })
              return true
            }
            if (method === 'hooks/list') {
              respond({
                id,
                result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
              })
              return true
            }
            if (method === 'thread/resume') {
              respond({
                id,
                result: {
                  thread: { id: 'th-cross' },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: {
                    type: 'workspaceWrite',
                    writableRoots: ['/project'],
                    networkAccess: false,
                  },
                  activePermissionProfile: { id: ':workspace', extends: null },
                },
              })
              return true
            }
            if (method === 'thread/start' && currentSpawn === 2) {
              crossInspectionStarted.resolve()
              return true
            }
            return false
          },
        )
        if (currentSpawn === 1) connAChild = child
        return {
          child,
          close: async () => {
            if (currentSpawn === 3) connBClosed = true
            if (currentSpawn === 2) {
              await new Promise<void>((resolve) => {
                releaseCrossInspection = resolve
              })
            }
            Object.assign(child, { exitCode: 0 })
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          },
        }
      })
      try {
        // Spawn 1 (connA): warm Ask turn
        await collectRun(crossAdapter, { nativeSessionId: 'th-cross', permissionMode: 'ask' })
        // Spawn 2 (inspection): start Native probe and abort while inspection close is held
        const acCross = new AbortController()
        const abortedCross = collectRun(
          crossAdapter,
          { nativeSessionId: 'th-cross', permissionMode: 'native' },
          acCross.signal,
        )
        await crossInspectionStarted.promise
        acCross.abort()
        await expect(abortedCross).rejects.toMatchObject({ kind: 'user_stopped' })
        // Drop connA while inspection is still open, then run Ask on replacement connB (Spawn 3)
        Object.assign(connAChild, { exitCode: 1 })
        connAChild.emit('exit', 1, null)
        connAChild.emit('close', 1, null)
        await vi.advanceTimersByTimeAsync(10)
        await collectRun(crossAdapter, { nativeSessionId: 'th-cross', permissionMode: 'ask' })
        expect(crossSpawns).toBe(3)
        // While inspection is held, connB must stay open past 5 min (hasActiveBackgroundWork is true)
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
        expect(connBClosed).toBe(false)
        // Releasing delayed inspection MUST reschedule idle disconnect on connB (not only connA)
        releaseCrossInspection()
        await vi.advanceTimersByTimeAsync(50)
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
        expect(connBClosed).toBe(true)
      } finally {
        await crossAdapter.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits turn-level permission overrides on writable Native workflows, preserves explicit Windows :workspace cold resume, and releases POSIX late-exit nativeInspection via active recheck', async () => {
    // 1. Writable Native workflow (`implement`) sends zero settings/update and zero turn/start permission overrides.
    const seenMethods: string[] = []
    let capturedTurnParams: Record<string, unknown> | undefined
    const child = fakeCodexProcess(
      (request, respond, notify) => {
        const id = Reflect.get(request, 'id')
        const method = String(Reflect.get(request, 'method'))
        seenMethods.push(method)
        if (method === 'initialize') {
          respond({ id, result: { userAgent: 'pact/0.180.0' } })
        } else if (method === 'turn/start') {
          capturedTurnParams = Reflect.get(request, 'params') as Record<string, unknown>
          respond({ id, result: { turn: { id: 'turn-native-wf' } } })
          notify({
            method: 'turn/completed',
            params: {
              threadId: 'th-native-wf',
              turn: { id: 'turn-native-wf', status: 'completed' },
            },
          })
        }
      },
      (request, respond) => {
        const id = Reflect.get(request, 'id')
        const method = String(Reflect.get(request, 'method'))
        seenMethods.push(method)
        if (method === 'config/read') {
          respond({
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                approvals_reviewer: 'user',
                sandbox_mode: 'workspace-write',
                sandbox_workspace_write: { writable_roots: [], network_access: false },
              },
            },
          })
          return true
        }
        if (method === 'thread/resume') {
          respond({
            id,
            result: {
              thread: { id: 'th-native-wf' },
              model: 'gpt-test',
              reasoningEffort: 'medium',
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: {
                type: 'workspaceWrite',
                writableRoots: [],
                networkAccess: false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              },
            },
          })
          return true
        }
        return false
      },
    )
    const wfAdapter = new CodexAgentAdapter('/fake/codex', forkingFactory(child))
    try {
      const wfInput = planRunInput('codex')
      const { sourceGrant: _sg, ...wfEnvelope } = wfInput.promptEnvelope
      const implAuth = {
        ...wfEnvelope.collaborationAuthorization!,
        stage: 'implement' as const,
      }
      await collectRun(wfAdapter, {
        ...wfInput,
        nativeSessionId: 'th-native-wf',
        permissionMode: 'native',
        promptEnvelope: {
          ...wfEnvelope,
          collaborationAuthorization: implAuth,
          collaboration: {
            ...wfEnvelope.collaboration!,
            stage: 'implement',
            authorization: implAuth,
          },
        },
      })
      expect(seenMethods).not.toContain('thread/settings/update')
      expect(capturedTurnParams).toBeDefined()
      expect(Reflect.has(capturedTurnParams!, 'approvalPolicy')).toBe(false)
      expect(Reflect.has(capturedTurnParams!, 'approvalsReviewer')).toBe(false)
      expect(Reflect.has(capturedTurnParams!, 'sandboxPolicy')).toBe(false)
      expect(Reflect.has(capturedTurnParams!, 'permissions')).toBe(false)
    } finally {
      await wfAdapter.dispose()
    }

    // 2. Explicit Windows default_permissions=':workspace' cold resume resolves via configuredBaseline without failing probe.
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let winSpawns = 0
    const winAdapter = new CodexAgentAdapter('/fake/codex', () => {
      winSpawns++
      return fakeCodexProcess(
        (request, respond, notify) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'initialize') {
            respond({ id, result: { userAgent: 'pact/0.180.0' } })
          } else if (method === 'turn/start') {
            respond({ id, result: { turn: { id: 'turn-win-ws' } } })
            notify({
              method: 'turn/completed',
              params: {
                threadId: 'th-win-ws',
                turn: { id: 'turn-win-ws', status: 'completed' },
              },
            })
          }
        },
        (request, respond) => {
          const id = Reflect.get(request, 'id')
          const method = String(Reflect.get(request, 'method'))
          if (method === 'config/read') {
            respond({
              id,
              result: {
                config: {
                  approval_policy: 'on-request',
                  approvals_reviewer: 'user',
                  default_permissions: ':workspace',
                  sandbox_workspace_write: { writable_roots: [], network_access: false },
                },
              },
            })
            return true
          }
          if (method === 'thread/resume') {
            respond({
              id,
              result: {
                thread: { id: 'th-win-ws' },
                model: 'gpt-test',
                reasoningEffort: 'medium',
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandbox: {
                  type: 'workspaceWrite',
                  writableRoots: [],
                  networkAccess: false,
                  excludeTmpdirEnvVar: false,
                  excludeSlashTmp: false,
                },
                activePermissionProfile: { id: ':workspace', extends: null },
              },
            })
            return true
          }
          return false
        },
      )
    })
    try {
      await collectRun(winAdapter, {
        nativeSessionId: 'th-win-ws',
        permissionMode: 'native',
      })
      expect(winSpawns).toBe(1)
    } finally {
      await winAdapter.dispose()
      Object.defineProperty(process, 'platform', originalPlatform)
    }

    // 3. POSIX late helper exit on nativeInspection settles via active recheck without new work and restores idle disconnect.
    vi.useFakeTimers()
    try {
      let spawns = 0
      let helperGone = false
      let releasedResolver: (() => void) | undefined
      const whenHelperReleased = new Promise<void>((resolve) => {
        releasedResolver = resolve
      })
      let mainClosed = false
      const inspectionStarted = Promise.withResolvers<void>()
      const lateAdapter = new CodexAgentAdapter('/fake/codex', () => {
        const current = ++spawns
        const proc = fakeCodexProcess(
          (request, respond, notify) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'initialize') {
              respond({ id, result: { userAgent: 'pact/0.180.0' } })
            } else if (method === 'turn/start') {
              respond({ id, result: { turn: { id: `turn-late-${current}` } } })
              notify({
                method: 'turn/completed',
                params: {
                  threadId: 'th-late',
                  turn: { id: `turn-late-${current}`, status: 'completed' },
                },
              })
            }
          },
          (request, respond) => {
            const id = Reflect.get(request, 'id')
            const method = String(Reflect.get(request, 'method'))
            if (method === 'config/read') {
              respond({
                id,
                result: {
                  config: {
                    approval_policy: null,
                    approvals_reviewer: null,
                    sandbox_mode: null,
                    hooks: null,
                    mcp_servers: {},
                    plugins: {},
                  },
                },
              })
              return true
            }
            if (method === 'hooks/list') {
              respond({
                id,
                result: { data: [{ cwd: '/project', hooks: [], warnings: [], errors: [] }] },
              })
              return true
            }
            if (method === 'thread/resume') {
              respond({
                id,
                result: {
                  thread: { id: 'th-late' },
                  model: 'gpt-test',
                  reasoningEffort: 'medium',
                  approvalPolicy: 'on-request',
                  approvalsReviewer: 'user',
                  sandbox: {
                    type: 'workspaceWrite',
                    writableRoots: ['/project'],
                    networkAccess: false,
                  },
                  activePermissionProfile: { id: ':workspace', extends: null },
                },
              })
              return true
            }
            if (method === 'thread/start' && current === 2) {
              inspectionStarted.resolve()
              return true
            }
            return false
          },
        )
        if (current === 2) {
          return {
            child: proc,
            close: async () => {
              Object.assign(proc, { exitCode: 0 })
              proc.emit('exit', 0, null)
              proc.emit('close', 0, null)
              throw new Error('POSIX helper still alive at close deadline')
            },
            isReleased: () => {
              if (helperGone) releasedResolver?.()
              return helperGone
            },
            whenReleased: () => whenHelperReleased,
            needsReleaseProbe: true,
          }
        }
        return {
          child: proc,
          close: async () => {
            if (current === 1) mainClosed = true
            Object.assign(proc, { exitCode: 0 })
            proc.emit('exit', 0, null)
            proc.emit('close', 0, null)
          },
        }
      })
      try {
        await collectRun(lateAdapter, { nativeSessionId: 'th-late', permissionMode: 'ask' })
        const ac = new AbortController()
        const aborted = collectRun(
          lateAdapter,
          { nativeSessionId: 'th-late', permissionMode: 'native' },
          ac.signal,
        )
        await inspectionStarted.promise
        ac.abort()
        await expect(aborted).rejects.toMatchObject({ kind: 'user_stopped' })
        await vi.advanceTimersByTimeAsync(20)
        // Helper still alive -> adapter cannot evict or idle-close main connection yet.
        expect(lateAdapter.hasActiveBackgroundWork()).toBe(true)
        // Helper exits later with zero new events or new work -> active recheck clears nativeInspection!
        helperGone = true
        await vi.advanceTimersByTimeAsync(2_000)
        expect(lateAdapter.hasActiveBackgroundWork()).toBe(false)
        // Idle timer was rescheduled on main connection once inspection finalized.
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
        expect(mainClosed).toBe(true)
      } finally {
        helperGone = true
        releasedResolver?.()
        await lateAdapter.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
