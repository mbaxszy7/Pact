import { describe, expect, it } from 'vitest'

import { AgentAnswerAssembler } from './agent-answer-assembler.js'
import { AgentExecutionError } from './agent-execution-error.js'
import { NATIVE_OWNER_WORKING_BYTES } from './native-working-memory.js'

describe('AgentAnswerAssembler', () => {
  it('keeps answer text emitted before and after a peer Tool item with exact UTF-16 finalSegmentOffset', () => {
    using assembler = new AgentAnswerAssembler('run-1')
    assembler.append('assistant-1', 'Before the peer Tool.')
    expect(assembler.complete('assistant-1', 'Before the peer Tool.')).toEqual({
      text: 'Before the peer Tool.',
      finalSegmentOffset: 0,
    })
    expect(assembler.complete('assistant-2', 'After the peer Tool.')).toEqual({
      text: 'Before the peer Tool.\n\nAfter the peer Tool.',
      finalSegmentOffset: 'Before the peer Tool.\n\n'.length,
    })
    expect(assembler.finalize()).toBeUndefined()
  })

  it('does not emit duplicate completion snapshots', () => {
    using assembler = new AgentAnswerAssembler('run-1')
    expect(assembler.complete('assistant-1', 'Answer')).toEqual({
      text: 'Answer',
      finalSegmentOffset: 0,
    })
    expect(assembler.complete('assistant-1', 'Answer')).toBeUndefined()
    expect(assembler.finalize()).toBeUndefined()
  })

  it('rejects an answer that crosses its bounded item budget', () => {
    using assembler = new AgentAnswerAssembler('run-1')
    for (let index = 0; index < 128; index += 1) assembler.append(`assistant-${index}`, 'Text')
    expect(() => assembler.append('assistant-overflow', 'Overflow')).toThrowError(
      AgentExecutionError,
    )
    expect(assembler.text.split('\n\n')).toHaveLength(128)
  })

  it('does not let empty native items consume answer slots or emit an empty response', () => {
    using assembler = new AgentAnswerAssembler('run-1')
    for (let index = 0; index < 256; index += 1) {
      expect(assembler.append(`empty-${index}`, '')).toBe('')
      expect(assembler.complete(`empty-${index}`, '')).toBeUndefined()
    }
    expect(assembler.finalize()).toBeUndefined()
    expect(assembler.append('answer', 'Final answer')).toBe('Final answer')
    expect(assembler.complete('answer', 'Final answer')).toEqual({
      text: 'Final answer',
      finalSegmentOffset: 0,
    })
    expect(assembler.finalize()).toBeUndefined()
  })

  it('tracks UTF-16 finalSegmentOffset across CJK/emoji, skips protocol-only trailing items, and detects boundary-only changes (M2a 06-08)', () => {
    using assembler = new AgentAnswerAssembler('run-m2a')
    const preamble = '先列出目录😀\n\n中间过程'
    const verdict = 'Verdict: no defect needs fixing before push.'
    assembler.complete('item-1', preamble)
    const withVerdict = assembler.complete('item-2', verdict)
    expect(withVerdict).toEqual({
      text: `${preamble}\n\n${verdict}`,
      finalSegmentOffset: `${preamble}\n\n`.length,
    })
    expect(withVerdict!.text.slice(withVerdict!.finalSegmentOffset)).toBe(verdict)

    // Protocol-only trailing item must fall back to the previous visible item's UTF-16 offset.
    const withOutcome = assembler.complete('item-3', '<pact_outcome status="done"/>')
    expect(withOutcome).toEqual({
      text: `${preamble}\n\n${verdict}\n\n<pact_outcome status="done"/>`,
      finalSegmentOffset: `${preamble}\n\n`.length,
    })

    // Pure protocol-only answer yields undefined finalSegmentOffset.
    using tagOnly = new AgentAnswerAssembler('run-m2a-tag-only')
    expect(tagOnly.complete('only', '<pact_outcome status="partial" reason="missing"/>')).toEqual({
      text: '<pact_outcome status="partial" reason="missing"/>',
    })

    // Identical full text with a changed segment boundary must not be suppressed by text-only dedup.
    using boundary = new AgentAnswerAssembler('run-m2a-boundary')
    expect(boundary.complete('a', 'A\n\nB')).toEqual({ text: 'A\n\nB', finalSegmentOffset: 0 })
    boundary.capture('a', 'A')
    expect(boundary.complete('b', 'B')).toEqual({ text: 'A\n\nB', finalSegmentOffset: 3 })
  })
})

describe('AgentAnswerAssembler streamed content', () => {
  it('merges provider items into one logical answer with separators', () => {
    using answer = new AgentAnswerAssembler('run-probe')
    expect(answer.append('a', 'Hello')).toBe('Hello')
    expect(answer.append('b', 'World')).toBe('\n\nWorld')
    expect(answer.append('b', '!')).toBe('!')
    expect(answer.complete('b', 'World!')).toEqual({
      text: 'Hello\n\nWorld!',
      finalSegmentOffset: 7,
    })
    expect(answer.complete('b', 'World!')).toBeUndefined()
    expect(answer.finalize()).toBeUndefined()
  })

  it('accepts an answer above the old content ceiling and refuses working-capacity overflow', () => {
    using answer = new AgentAnswerAssembler('run-probe-2')
    const text = 'x'.repeat(1_100_000)
    expect(answer.append('a', text)).toBe(text)
    expect(answer.text).toBe(text)
    expect(() => answer.append('b', 'x'.repeat(NATIVE_OWNER_WORKING_BYTES / 12))).toThrow(
      /working capacity/,
    )
    expect(answer.text).toBe(text)
  })
})
