import { setImmediate } from 'node:timers/promises'

import { AgentExecutionError } from './agent-execution-error'
import { NATIVE_FRAME_WRITE_CHUNK_BYTES } from './native-frame-writer'
import {
  arrayValue,
  descriptorValue,
  freezeNativeJsonFrameRaw,
  MAX_CONTAINER_DEPTH,
  NativeJsonUnsupportedError,
  plainContainer,
} from './native-json-frame'

const STRING_SLICE_CHARACTERS = 4_096
const WORK_TOKENS_BEFORE_YIELD = 256

const unsupported = (): AgentExecutionError =>
  new AgentExecutionError('protocol_error', 'The native request contains unsupported JSON.', false)

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new AgentExecutionError('user_stopped', 'Native request encoding was cancelled.', false)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** One <=4096-character slice; fragments and escaped bytes never grow with the full string. */
function escapeStringSlice(slice: string): string {
  const fragments: string[] = []
  let spanStart = 0
  for (let index = 0; index < slice.length; index += 1) {
    const code = slice.charCodeAt(index)
    let escaped: string | undefined
    switch (code) {
      case 0x22:
        escaped = '\\"'
        break
      case 0x5c:
        escaped = '\\\\'
        break
      case 0x08:
        escaped = '\\b'
        break
      case 0x09:
        escaped = '\\t'
        break
      case 0x0a:
        escaped = '\\n'
        break
      case 0x0c:
        escaped = '\\f'
        break
      case 0x0d:
        escaped = '\\r'
        break
      default:
        if (isHighSurrogate(code) && isLowSurrogate(slice.charCodeAt(index + 1))) {
          index += 1
        } else if (code < 0x20 || isHighSurrogate(code) || isLowSurrogate(code)) {
          escaped = `\\u${code.toString(16).padStart(4, '0')}`
        }
    }
    if (escaped !== undefined) {
      if (spanStart < index) fragments.push(slice.slice(spanStart, index))
      fragments.push(escaped)
      spanStart = index + 1
    }
  }
  if (spanStart < slice.length) fragments.push(slice.slice(spanStart))
  return fragments.join('')
}

function* stringTokens(value: string): Generator<string, void> {
  yield '"'
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + STRING_SLICE_CHARACTERS)
    if (
      end < value.length &&
      isHighSurrogate(value.charCodeAt(end - 1)) &&
      isLowSurrogate(value.charCodeAt(end))
    )
      end -= 1
    yield escapeStringSlice(value.slice(offset, end))
    offset = end
  }
  yield '"'
}

export function freezeNativeJsonFrame(value: unknown): number {
  try {
    return freezeNativeJsonFrameRaw(value)
  } catch (error) {
    if (error instanceof NativeJsonUnsupportedError) throw unsupported()
    throw error
  }
}

function* valueTokens(
  value: unknown,
  ancestors: Set<object>,
  depth: number,
): Generator<string, void> {
  if (value === null) {
    yield 'null'
    return
  }
  switch (typeof value) {
    case 'string':
      yield* stringTokens(value)
      return
    case 'boolean':
      yield value ? 'true' : 'false'
      return
    case 'number':
      yield Number.isFinite(value) ? String(value) : 'null'
      return
    case 'object':
      break
    default:
      throw unsupported()
  }
  if (depth >= MAX_CONTAINER_DEPTH || ancestors.has(value)) throw unsupported()
  plainContainer(value)
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      yield '['
      const length = value.length
      for (let index = 0; index < length; index += 1) {
        if (index > 0) yield ','
        const item = arrayValue(value, index)
        yield* valueTokens(item === undefined ? null : item, ancestors, depth + 1)
      }
      yield ']'
    } else {
      yield '{'
      let first = true
      for (const key in value) {
        if (!Object.hasOwn(value, key)) {
          yield ''
          continue
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (!descriptor?.enumerable) {
          yield ''
          continue
        }
        const item = descriptorValue(descriptor)
        if (item === undefined) {
          // Omitted fields still advance the cooperative work budget.
          yield ''
          continue
        }
        if (!first) yield ','
        first = false
        yield* stringTokens(key)
        yield ':'
        yield* valueTokens(item, ancestors, depth + 1)
      }
      yield '}'
    }
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Encodes one stable, validated Native RPC DTO as a single JSONL frame.
 * The iterator owns one <=64 KiB output chunk, bounded escaped slices and at most 64 ancestors.
 * It never materializes the complete encoded frame; the Connection owns the exclusive pipe writer.
 */
export async function* encodeNativeJsonFrame(
  value: unknown,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder()
  let output = new Uint8Array(NATIVE_FRAME_WRITE_CHUNK_BYTES)
  let used = 0
  let workBytes = 0
  let workTokens = 0
  try {
    checkCancelled(signal)
    const tokens = (function* (): Generator<string, void> {
      yield* valueTokens(value, new Set<object>(), 0)
      yield '\n'
    })()
    for (const token of tokens) {
      checkCancelled(signal)
      workTokens += 1
      let offset = 0
      while (offset < token.length) {
        const encoded = encoder.encodeInto(token.slice(offset), output.subarray(used))
        offset += encoded.read
        used += encoded.written
        workBytes += encoded.written
        if (used === output.length || encoded.read === 0) {
          yield output.subarray(0, used)
          checkCancelled(signal)
          output = new Uint8Array(NATIVE_FRAME_WRITE_CHUNK_BYTES)
          used = 0
        }
      }
      if (workBytes >= NATIVE_FRAME_WRITE_CHUNK_BYTES || workTokens >= WORK_TOKENS_BEFORE_YIELD) {
        // oxlint-disable-next-line no-await-in-loop -- Encoding yields regularly without advancing a second frame.
        await setImmediate()
        checkCancelled(signal)
        workBytes = 0
        workTokens = 0
      }
    }
    if (used > 0) yield output.subarray(0, used)
  } catch {
    checkCancelled(signal)
    throw unsupported()
  }
}
