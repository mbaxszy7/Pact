/* oxlint-disable typescript/no-unsafe-type-assertion -- The SDK event fixtures supply the consumed protocol fields. */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { AgentAnswerAssembler } from './agent-answer-assembler'
import { ClaudeAnswerAssembler } from './claude-answer-assembler'
import { nativeWorkingMemoryDiagnostics } from './native-working-memory'

type Event = Parameters<ClaudeAnswerAssembler['stream']>[0]
const start = (id: string) => ({ type: 'message_start', message: { id } }) as Event
const block = (index: number, text = '') =>
  ({ type: 'content_block_start', index, content_block: { type: 'text', text } }) as Event
const delta = (index: number, text: string) =>
  ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }) as Event
const stop = (index: number) => ({ type: 'content_block_stop', index }) as Event
const end = { type: 'message_stop' } as Event
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('Claude native text frames', () => {
  it('streams both text blocks before message_stop and joins only different API items with paragraphs', () => {
    using answer = new ClaudeAnswerAssembler('run')
    answer.stream(start('api-1'))
    answer.stream(block(0))
    expect(answer.stream(delta(0, 'First.')).delta).toBe('First.')
    expect(answer.frame('api-1', 'frame-1', 'First.')).toEqual({
      completed: undefined,
      delta: undefined,
    })
    answer.stream(stop(0))
    answer.stream(block(1))
    expect(answer.stream(delta(1, ' Second.')).delta).toBe(' Second.')
    expect(answer.text).toBe('First. Second.')
    answer.frame('api-1', 'frame-2', ' Second.')
    answer.stream(stop(1))
    answer.frame('api-1', 'tool-frame', undefined, 0)
    expect(answer.stream(end).completed).toEqual({
      text: 'First. Second.',
      finalSegmentOffset: 0,
    })
    answer.stream(start('api-2'))
    answer.stream(block(0))
    expect(answer.stream(delta(0, 'Final.')).delta).toBe('\n\nFinal.')
    answer.frame('api-2', 'frame-3', 'Final.')
    answer.stream(stop(0))
    expect(answer.stream(end).completed).toEqual({
      text: 'First. Second.\n\nFinal.',
      finalSegmentOffset: 'First. Second.\n\n'.length,
    })
  })

  it('preserves the same complete bytes without partial events and at tool/result boundaries', () => {
    using answer = new ClaudeAnswerAssembler('run')
    expect(answer.frame('api-1', 'frame-1', 'First.').delta).toBe('First.')
    expect(answer.frame('api-1', 'frame-2', ' Second.').delta).toBe(' Second.')
    expect(answer.frame('tool-api', 'tool-frame', undefined, 0).completed).toEqual({
      text: 'First. Second.',
      finalSegmentOffset: 0,
    })
    answer.frame('api-2', 'frame-3', 'Final.')
    expect(answer.finish(false)).toEqual({
      text: 'First. Second.\n\nFinal.',
      finalSegmentOffset: 'First. Second.\n\n'.length,
    })
    expect(sha(answer.text)).toBe(sha('First. Second.\n\nFinal.'))
  })

  it('is idempotent for an exact frame replay, including after closure, while preserving repeated text in distinct frames', () => {
    using answer = new ClaudeAnswerAssembler('run')
    answer.frame('api', 'one', 'Repeat.')
    expect(answer.frame('api', 'one', 'Repeat.')).toEqual({})
    answer.frame('api', 'two', 'Repeat.')
    answer.finish(false)
    expect(answer.frame('api', 'one', 'Repeat.')).toEqual({})
    expect(answer.text).toBe('Repeat.Repeat.')
    expect(() => answer.frame('api', 'one', 'Changed.')).toThrow('identity or ordering')
    expect(() => answer.frame('another-api', 'one', 'Repeat.')).toThrow('identity or ordering')
  })

  it('keeps received text through Stop between blocks or during an unfinished block', () => {
    using answer = new ClaudeAnswerAssembler('run')
    answer.stream(start('api'))
    answer.stream(block(0))
    answer.stream(delta(0, 'First.'))
    answer.frame('api', 'one', 'First.')
    answer.stream(stop(0))
    answer.stream(block(1))
    answer.stream(delta(1, ' Partial second.'))
    answer.finish(true)
    expect(answer.finalize()).toEqual({
      text: 'First. Partial second.',
      finalSegmentOffset: 0,
    })
  })

  it('requires a successful streaming API boundary and completed block identities', () => {
    using answer = new ClaudeAnswerAssembler('run')
    answer.stream(start('api'))
    answer.stream(block(0))
    answer.stream(delta(0, 'Text'))
    expect(() => answer.stream(stop(0))).toThrow('identity or ordering')
    answer.frame('api', 'one', 'Text')
    answer.stream(stop(0))
    expect(() => answer.finish(false)).toThrow('identity or ordering')
    expect(() => answer.stream(start('next-api'))).toThrow('identity or ordering')
  })

  it('preserves UTF-16 seams and does not confuse a surrogate with a replacement character on replay', () => {
    using answer = new ClaudeAnswerAssembler('run')
    answer.stream(start('api'))
    answer.stream(block(0))
    answer.stream(delta(0, '\ud83d'))
    answer.stream(delta(0, '\ude00'))
    answer.frame('api', 'emoji', '😀')
    answer.stream(stop(0))
    answer.stream(end)
    expect(answer.text).toBe('😀')
    using parts = new ClaudeAnswerAssembler('parts')
    parts.frame('api', 'high', '\ud83d')
    parts.frame('api', 'low', '\ude00')
    expect(parts.finalize()).toEqual({ text: '😀', finalSegmentOffset: 0 })
    expect(() => parts.frame('api', 'high', '�')).toThrow('identity or ordering')
  })

  it('leaves whole-item replacement semantics intact for result-only output and Codex', () => {
    using answer = new ClaudeAnswerAssembler('run')
    answer.complete('result', 'Old')
    expect(answer.complete('result', 'New')).toEqual({ text: 'New', finalSegmentOffset: 0 })
    using codex = new AgentAnswerAssembler('codex')
    codex.complete('same-item', 'Old')
    expect(codex.complete('same-item', 'New')).toEqual({ text: 'New', finalSegmentOffset: 0 })
  })

  it('charges and releases shared Native working capacity on success and resource refusal', () => {
    const before = nativeWorkingMemoryDiagnostics().chargedBytes
    if (before === null) throw new Error('Native working observations are unavailable')
    const answer = new ClaudeAnswerAssembler('run')
    try {
      answer.frame('api', 'one', 'Retained text')
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBeGreaterThan(before)
      expect(() => answer.frame('api', 'large', 'x'.repeat(16 * 1024 * 1024))).toThrow('capacity')
    } finally {
      answer.dispose()
    }
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(before)
    answer.dispose()
  })

  it('keeps bounded native identities after dropping failed projection and releases them at owner disposal', () => {
    const before = nativeWorkingMemoryDiagnostics().chargedBytes
    if (before === null) throw new Error('Native working observations are unavailable')
    const answer = new ClaudeAnswerAssembler('run')
    try {
      answer.frame('root-api', 'frame', 'x'.repeat(64 * 1024))
      const withBody = nativeWorkingMemoryDiagnostics().chargedBytes
      if (withBody === null) throw new Error('Native working observations are unavailable')
      answer.discardProjection()
      expect(answer.text).toBe('')
      expect(answer.hasNativeMessage('root-api')).toBe(true)
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBeLessThan(withBody)
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBeGreaterThan(before)
      answer.observeNativeMessage('unprojected-root-api')
      expect(answer.hasNativeMessage('unprojected-root-api')).toBe(true)
      expect(() => answer.frame('other', 'frame-other', 'Not a new projection')).toThrow(
        'identity or ordering',
      )
      expect(() => answer.observeNativeMessage('x'.repeat(513))).toThrow('budget')
      for (let index = 2; index < 10_000; index++) answer.observeNativeMessage(`root-${index}`)
      expect(() => answer.observeNativeMessage('beyond-record-bound')).toThrow('budget')
    } finally {
      answer.dispose()
    }
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(before)
    expect(answer.hasNativeMessage('root-api')).toBe(false)
    expect(() => answer.observeNativeMessage('after-disposal')).toThrow('identity or ordering')
  })

  it('tracks UTF-16 finalSegmentOffset across CJK, emoji, and protocol-only trailing items', () => {
    using answer = new ClaudeAnswerAssembler('run-offset')
    answer.frame('api-1', 'f-1', '检查进度 😀')
    answer.frame('tool-1', 't-1', undefined, 0)
    answer.frame('api-2', 'f-2', '最终结论 ✅')
    answer.frame('api-3', 'f-3', '<pact_outcome status="done" />')
    expect(answer.finish(false)).toEqual({
      text: '检查进度 😀\n\n最终结论 ✅\n\n<pact_outcome status="done" />',
      finalSegmentOffset: '检查进度 😀\n\n'.length,
    })
  })
})
