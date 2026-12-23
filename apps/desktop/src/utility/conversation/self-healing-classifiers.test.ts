/* oxlint-disable typescript/no-unsafe-type-assertion -- Minimal fake native process exercises real CodexAgentAdapter and AGY classification seams. */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import { NativeThreadArchivedError, NativeThreadOccupiedError } from './agent-execution-error'
import {
  classifyAgySessionLoadError,
  isAgyMissingSessionLoadError,
  validateAgyResponseSessionIdentity,
} from './agy/frame-validator'
import { CodexAgentAdapter } from './codex-agent-adapter'
import {
  classifyCodexStartupRejection,
  isCodexClosingThreadError,
  isCodexMissingThreadRpcError,
} from './codex/types'

type Send = (message: object) => void

function createFakeCodexProcess(
  onRequest: (request: Record<string, unknown>, respond: Send) => void,
): { child: ChildProcessWithoutNullStreams; sent: Record<string, unknown>[] } {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const sent: Record<string, unknown>[] = []
  const sendToAdapter: Send = (message) => {
    queueMicrotask(() => {
      if (!stdout.destroyed) stdout.write(`${JSON.stringify(message)}\n`)
    })
  }
  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    kill: () => {
      queueMicrotask(() => {
        Object.assign(child, { exitCode: 0 })
        child.emit('exit', 0, null)
        stdout.end()
        stderr.end()
        child.emit('close', 0, null)
      })
      return true
    },
  })

  let buffer = ''
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    while (buffer.includes('\n')) {
      const idx = buffer.indexOf('\n')
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (!line.trim()) continue
      const request = JSON.parse(line) as Record<string, unknown>
      sent.push(request)
      const method = request.method
      const id = request.id
      if (method === 'initialize') {
        sendToAdapter({ id, result: {} })
      } else if (method === 'config/read') {
        sendToAdapter({
          id,
          result: {
            config: {
              approval_policy: 'on-request',
              approvals_reviewer: 'user',
              sandbox_mode: 'danger-full-access',
            },
          },
        })
      } else if (method === 'model/list') {
        sendToAdapter({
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
      } else {
        onRequest(request, sendToAdapter)
      }
    }
  })

  return { child, sent }
}

function threadResumeResult(threadId: string) {
  return {
    model: 'gpt-test',
    reasoningEffort: 'medium',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: { type: 'dangerFullAccess' },
    thread: { id: threadId },
  }
}

function makeCodexInput(nativeSessionId: string): AgentRunInput {
  const runId = randomUUID()
  const sessionId = randomUUID()
  return {
    runId,
    sessionId,
    cwd: '/tmp/pact-codex-self-heal',
    model: 'gpt-test',
    effort: null,
    nativeSessionId,
    bindingGeneration: 1,
    permissionMode: 'native',
    promptEnvelope: {
      version: 'pact-agent-prompt-v1',
      sessionId,
      message: { id: runId, content: 'Continue work' },
      comments: [],
    },
  }
}

describe('Module 1C: Codex & AGY narrowed classification and auto-recovery', () => {
  it('retries Codex thread/resume with bounded backoff when the thread is temporarily closing', async () => {
    const threadId = 'thread-closing-1'
    let resumeAttempts = 0
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        resumeAttempts += 1
        if (resumeAttempts < 3) {
          send({
            id: request.id,
            error: { code: -32_000, message: `thread ${threadId} is closing` },
          })
          return
        }
        send({ id: request.id, result: threadResumeResult(threadId) })
      } else if (request.method === 'turn/start') {
        const turnId = 'turn-after-closing'
        send({ id: request.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        send({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: 'msg-1', delta: 'Recovered cleanly.' },
        })
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const events: NormalizedAgentEvent[] = []
      for await (const event of adapter.run(
        makeCodexInput(threadId),
        new AbortController().signal,
      )) {
        events.push(event)
      }
      expect(resumeAttempts).toBe(3)
      expect(
        events.some((event) => event.type === 'turn.completed' && event.outcome === 'completed'),
      ).toBe(true)
    } finally {
      await adapter.dispose()
    }
  })

  it('automatically calls Codex thread/unarchive once on archived thread/resume rejection and succeeds', async () => {
    const threadId = 'thread-archived-1'
    let unarchived = false
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        if (!unarchived) {
          send({
            id: request.id,
            error: { code: -32_600, message: `thread ${threadId} is archived` },
          })
          return
        }
        send({ id: request.id, result: threadResumeResult(threadId) })
      } else if (request.method === 'thread/unarchive') {
        unarchived = true
        send({ id: request.id, result: {} })
      } else if (request.method === 'turn/start') {
        const turnId = 'turn-after-unarchive'
        send({ id: request.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const events: NormalizedAgentEvent[] = []
      for await (const event of adapter.run(
        makeCodexInput(threadId),
        new AbortController().signal,
      )) {
        events.push(event)
      }
      expect(unarchived).toBe(true)
      const unarchiveRequests = harness.sent.filter((frame) => frame.method === 'thread/unarchive')
      expect(unarchiveRequests).toHaveLength(1)
      expect(unarchiveRequests[0]?.params).toEqual({ threadId })
      expect(harness.sent.filter((frame) => frame.method === 'thread/resume')).toHaveLength(2)
      expect(
        events.some((event) => event.type === 'turn.completed' && event.outcome === 'completed'),
      ).toBe(true)
    } finally {
      await adapter.dispose()
    }
  })

  it('preserves NativeThreadArchivedError when Codex thread/unarchive is unsupported (-32601)', async () => {
    const threadId = 'thread-archived-old-cli'
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        send({
          id: request.id,
          error: { code: -32_600, message: `thread ${threadId} is archived` },
        })
      } else if (request.method === 'thread/unarchive') {
        send({ id: request.id, error: { code: -32_601, message: 'Method not found' } })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const consume = (async () => {
        for await (const event of adapter.run(
          makeCodexInput(threadId),
          new AbortController().signal,
        )) {
          void event
        }
      })()
      await expect(consume).rejects.toBeInstanceOf(NativeThreadArchivedError)
      const unarchiveRequests = harness.sent.filter((frame) => frame.method === 'thread/unarchive')
      expect(unarchiveRequests).toHaveLength(1)
      expect(unarchiveRequests[0]?.params).toEqual({ threadId })
      expect(harness.sent.filter((frame) => frame.method === 'thread/resume')).toHaveLength(1)
    } finally {
      await adapter.dispose()
    }
  })

  it('does not emit missing evidence when a post-unarchive second thread/resume is aborted and replies late with no rollout', async () => {
    const threadId = 'thread-archived-abort-race'
    let resumeCount = 0
    let deliverLateNoRollout: (() => void) | undefined
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        resumeCount += 1
        if (resumeCount === 1) {
          send({
            id: request.id,
            error: { code: -32_600, message: `thread ${threadId} is archived` },
          })
          return
        }
        deliverLateNoRollout = () => {
          send({
            id: request.id,
            error: { code: -32_000, message: `no rollout found for thread ${threadId}` },
          })
        }
      } else if (request.method === 'thread/unarchive') {
        send({ id: request.id, result: {} })
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    const recordedEvidence: Array<{ kind: string }> = []
    const controller = new AbortController()
    try {
      const consume = (async () => {
        for await (const event of adapter.run(
          {
            ...makeCodexInput(threadId),
            host: {
              lifecycle: {
                recordNativeEvidence: (ev) => {
                  recordedEvidence.push({ kind: ev.kind })
                },
              },
            },
          },
          controller.signal,
        )) {
          void event
        }
      })()
      await vi.waitFor(() => expect(deliverLateNoRollout).toBeDefined())
      controller.abort()
      await expect(consume).rejects.toThrow(/.+/u)
      deliverLateNoRollout?.()
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(recordedEvidence.some((ev) => ev.kind === 'missing')).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('tightens Codex thread/read & startup classification across missing, closing, occupied, and protocol errors', () => {
    const threadId = 'thread-exact-42'
    expect(
      isCodexMissingThreadRpcError(
        { code: -32_000, message: `no rollout found for thread ${threadId}` },
        threadId,
      ),
    ).toBe(true)
    expect(
      isCodexMissingThreadRpcError(
        { code: -32_000, message: 'thread other-id not found' },
        threadId,
      ),
    ).toBe(false)
    expect(
      isCodexMissingThreadRpcError({ code: -32_601, message: 'Method not found' }, threadId),
    ).toBe(false)
    expect(
      isCodexClosingThreadError(
        { code: -32_000, message: `thread ${threadId} is closing` },
        threadId,
      ),
    ).toBe(true)
    expect(
      classifyCodexStartupRejection(
        { code: -32_600, message: `thread ${threadId} already has an active writer` },
        threadId,
      ),
    ).toBeInstanceOf(NativeThreadOccupiedError)
    expect(
      classifyCodexStartupRejection(
        { code: -32_000, message: `thread ${threadId} is closing` },
        threadId,
      ),
    ).toMatchObject({ kind: 'transient_transport', retryable: true })
  })

  it('strips non-missing AGY session/load errors from context_resume_failed while keeping exact missing classification', () => {
    const sessionId = 'agy-sess-77'
    expect(
      classifyAgySessionLoadError({ code: -32_601, message: 'Method not found' }, sessionId).kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError(
        { code: -32_602, message: 'Invalid params: sessionId missing' },
        sessionId,
      ).kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError({ code: 401, message: 'Unauthorized login required' }, sessionId)
        .kind,
    ).toBe('authentication_required')
    expect(
      classifyAgySessionLoadError({ code: 429, message: 'Quota rate limit exceeded' }, sessionId)
        .kind,
    ).toBe('quota_or_rate_limit')
    expect(
      classifyAgySessionLoadError({ code: 403, message: 'Permission denied' }, sessionId).kind,
    ).toBe('permission_blocked')
    expect(
      classifyAgySessionLoadError({ code: -32_000, message: 'Network stream timeout' }, sessionId)
        .kind,
    ).toBe('transient_transport')
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: 'Session other-id not found' },
        sessionId,
      ).kind,
    ).toBe('protocol_error')
    expect(classifyAgySessionLoadError(undefined, sessionId).kind).toBe('protocol_error')
    expect(
      isAgyMissingSessionLoadError(
        `Session ${sessionId} is missing required configuration`,
        -32_000,
        sessionId,
      ),
    ).toBe(false)
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: `Session ${sessionId} is missing required configuration` },
        sessionId,
      ).kind,
    ).toBe('protocol_error')
    expect(isAgyMissingSessionLoadError(`Session ${sessionId} not found`, -32_000, sessionId)).toBe(
      true,
    )
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: `Session ${sessionId} not found` },
        sessionId,
      ).kind,
    ).toBe('context_resume_failed')
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: 'session/load failed: model not found' },
        sessionId,
      ).kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: 'Session not found (id=other-id)' },
        sessionId,
      ).kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError({ code: -32_000, message: 'Missing session ID' }, sessionId).kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: 'No session found for other-id' },
        sessionId,
      ).kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError({ code: -32_000, message: 'Session file not found' }, sessionId)
        .kind,
    ).toBe('protocol_error')
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: `No session found for ${sessionId}` },
        sessionId,
      ).kind,
    ).toBe('context_resume_failed')
    expect(
      classifyAgySessionLoadError(
        { code: -32_000, message: `session/load failed: Session not found: ${sessionId}.` },
        sessionId,
      ).kind,
    ).toBe('context_resume_failed')
    expect(
      classifyAgySessionLoadError({ code: -32_000, message: 'Session not found' }, sessionId).kind,
    ).toBe('context_resume_failed')
  })

  it('releases Codex observer with zero turn/start when stopped during closing backoff or thread/unarchive', async () => {
    const threadId = 'thread-stop-during-backoff'
    const abort = new AbortController()
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        send({
          id: request.id,
          error: { code: -32_000, message: `thread ${threadId} is closing` },
        })
        // Abort during the 150ms closing backoff window.
        setTimeout(() => abort.abort(new Error('user_stop')), 30)
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const consume = (async () => {
        for await (const event of adapter.run(makeCodexInput(threadId), abort.signal)) void event
      })()
      await expect(consume).rejects.toThrow(/stop|abort|interrupt|cancel/iu)
      expect(harness.sent.filter((frame) => frame.method === 'turn/start')).toHaveLength(0)
      expect(adapter.hasActiveBackgroundWork()).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('does not publish missing evidence when Codex late thread/resume reply returns archived', async () => {
    const threadId = 'thread-late-archived'
    const abort = new AbortController()
    const evidence = vi.fn<(fact: { readonly kind: string }) => void>()
    const effects: Array<{ state: string; reason?: string | undefined }> = []
    let releaseLateReply: (() => void) | undefined
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        releaseLateReply = () => {
          send({
            id: request.id,
            error: { code: -32_600, message: `thread ${threadId} is archived` },
          })
        }
        setTimeout(() => abort.abort(new Error('foreground_aborted')), 25)
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const input = makeCodexInput(threadId)
      const consume = (async () => {
        for await (const event of adapter.run(
          {
            ...input,
            host: {
              lifecycle: { recordNativeEvidence: evidence },
              effects: {
                reportNativeEffects: (fact) =>
                  effects.push({ state: fact.state, reason: fact.reason }),
              },
            },
          },
          abort.signal,
        ))
          void event
      })()
      await expect(consume).rejects.toThrow(/stop|abort|interrupt|cancel/iu)
      releaseLateReply?.()
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(evidence.mock.calls.some(([fact]) => fact.kind === 'missing')).toBe(false)
      expect(adapter.hasActiveBackgroundWork()).toBe(false)
      expect(effects.at(-1)?.state).toBe('settled')
      expect(effects.some((fact) => fact.reason === 'native_work_unconfirmed')).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })

  it('holds per-thread physical barrier when Codex Stop aborts during in-flight thread/unarchive', async () => {
    const threadId = 'thread-unarchive-barrier'
    const abort1 = new AbortController()
    let releaseUnarchive: (() => void) | undefined
    let resumeCount = 0
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        resumeCount += 1
        if (resumeCount === 1) {
          send({
            id: request.id,
            error: { code: -32_600, message: `thread ${threadId} is archived` },
          })
        } else {
          send({ id: request.id, result: { thread: { id: threadId } } })
        }
      } else if (request.method === 'thread/unarchive') {
        releaseUnarchive = () => {
          send({ id: request.id, result: {} })
        }
        setTimeout(() => abort1.abort(new Error('user_stop')), 25)
      }
    })
    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const firstRun = (async () => {
        for await (const event of adapter.run(makeCodexInput(threadId), abort1.signal)) void event
      })()
      await expect(firstRun).rejects.toThrow(/stop|abort|interrupt|cancel/iu)
      expect(harness.sent.filter((frame) => frame.method === 'thread/unarchive')).toHaveLength(1)
      expect(harness.sent.filter((frame) => frame.method === 'turn/start')).toHaveLength(0)

      // Second attempt on the same thread MUST wait on the physical unarchive barrier before issuing resume!
      const abort2 = new AbortController()
      const secondRun = (async () => {
        for await (const event of adapter.run(makeCodexInput(threadId), abort2.signal)) void event
      })()
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(resumeCount).toBe(1)

      // Releasing the late unarchive reply unblocks the barrier so resume #2 proceeds cleanly.
      releaseUnarchive?.()
      await vi.waitFor(() => expect(resumeCount).toBe(2), { timeout: 2_000 })
      abort2.abort(new Error('user_stop'))
      await expect(secondRun).rejects.toThrow(/stop|abort|interrupt|cancel/iu)
    } finally {
      releaseUnarchive?.()
      await adapter.dispose()
    }
  })

  it('R4-C1 & R4-C6: strict Codex missing-thread whitelist and AGY session/load response identity validation', () => {
    const threadId = 'thread-r4-77'
    expect(
      isCodexMissingThreadRpcError({ code: -32_000, message: 'Missing thread ID' }, threadId),
    ).toBe(false)
    expect(
      isCodexMissingThreadRpcError(
        { code: -32_000, message: 'Thread not found (id=other-id)' },
        threadId,
      ),
    ).toBe(false)
    expect(
      isCodexMissingThreadRpcError(
        { code: -32_000, message: `Thread not found (id=${threadId})` },
        threadId,
      ),
    ).toBe(true)
    expect(
      isCodexMissingThreadRpcError(
        { code: -32_000, message: `no rollout found for thread id ${threadId}` },
        threadId,
      ),
    ).toBe(true)
    expect(
      isCodexMissingThreadRpcError(
        { code: -32_000, message: 'Unknown thread: native session not found' },
        threadId,
      ),
    ).toBe(true)

    const agySid = 'agy-r4-sess-1'
    expect(validateAgyResponseSessionIdentity({}, agySid, 'session/load').ok).toBe(true)
    expect(
      validateAgyResponseSessionIdentity(
        { sessionId: agySid, _meta: { conversation_id: agySid } },
        agySid,
        'session/load',
      ).ok,
    ).toBe(true)
    expect(validateAgyResponseSessionIdentity({ sessionId: 123 }, agySid, 'session/load').ok).toBe(
      false,
    )
    expect(validateAgyResponseSessionIdentity({ sessionId: null }, agySid, 'session/load').ok).toBe(
      false,
    )
    expect(
      validateAgyResponseSessionIdentity({ sessionId: '   ' }, agySid, 'session/load').ok,
    ).toBe(false)
    expect(
      validateAgyResponseSessionIdentity(
        { sessionId: agySid, _meta: { conversation_id: 'agy-other' } },
        agySid,
        'session/load',
      ).ok,
    ).toBe(false)
    expect(
      validateAgyResponseSessionIdentity({ _meta: 'bad-meta' }, agySid, 'session/load').ok,
    ).toBe(false)
    expect(
      isAgyMissingSessionLoadError('session/prompt failed: session not found', -32_000, agySid),
    ).toBe(false)
    expect(isAgyMissingSessionLoadError('session unavailable locally', -32_000, agySid)).toBe(false)
  })

  it('retries on thread/closed and preserves the archived Codex binding when unarchive finds no rollout', async () => {
    const threadId = 'thread-open-1'
    let resumeAttempts = 0
    const harness = createFakeCodexProcess((request, send) => {
      if (request.method === 'thread/resume') {
        resumeAttempts += 1
        if (resumeAttempts === 1) {
          send({
            id: request.id,
            error: { code: -32_600, message: `thread ${threadId} is closing` },
          })
          // Emit thread/closed notification immediately -> wakes waitForCodexThreadClosed without sleeping full backoff.
          setTimeout(() => {
            send({ method: 'thread/closed', params: { threadId } })
          }, 5)
        } else if (resumeAttempts === 2) {
          send({
            id: request.id,
            error: { code: -32_600, message: `thread ${threadId} is archived` },
          })
        } else {
          // Even if a transient "no rollout found" arrives after archived was proven, do not drop binding as missing!
          send({
            id: request.id,
            error: { code: -32_600, message: `no rollout found for thread id ${threadId}` },
          })
        }
      } else if (request.method === 'thread/unarchive') {
        // Concurrent unarchive race ("no archived rollout found") is tolerated and retries resume once.
        send({
          id: request.id,
          error: { code: -32_600, message: `no archived rollout found for thread id ${threadId}` },
        })
      }
    })

    const adapter = new CodexAgentAdapter('/fake/codex', () => harness.child)
    try {
      const runTask = (async () => {
        for await (const event of adapter.run(
          makeCodexInput(threadId),
          new AbortController().signal,
        ))
          void event
      })()
      await expect(runTask).rejects.toBeInstanceOf(NativeThreadArchivedError)
      expect(resumeAttempts).toBe(3)
      expect(harness.sent.filter((frame) => frame.method === 'thread/unarchive')).toHaveLength(1)
      expect(harness.sent.filter((frame) => frame.method === 'turn/start')).toHaveLength(0)
    } finally {
      await adapter.dispose()
    }
  })
})
