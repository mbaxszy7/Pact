export class NativeJsonUnsupportedError extends Error {}

const unsupported = () => new NativeJsonUnsupportedError()

export const MAX_CONTAINER_DEPTH = 64
const CONTAINER_ESTIMATE_BYTES = 96
const PROPERTY_ESTIMATE_BYTES = 64
const ARRAY_SLOT_ESTIMATE_BYTES = 16
const STRING_ESTIMATE_BYTES = 48
const SYMBOL_ESTIMATE_BYTES = 48
const PRIMITIVE_ESTIMATE_BYTES = 16

/** DTO accessors and toJSON hooks are outside the plain-JSON contract and must not run. */
export function descriptorValue(descriptor: PropertyDescriptor): unknown {
  if ('get' in descriptor || 'set' in descriptor) throw unsupported()
  return descriptor.value as unknown
}

function prototypeOf(value: object): object | null {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== null && typeof prototype !== 'object') throw unsupported()
  return prototype
}

export function plainContainer(value: object): void {
  const prototype = prototypeOf(value)
  if (
    Array.isArray(value)
      ? prototype !== Array.prototype && prototype !== null
      : prototype !== Object.prototype && prototype !== null
  )
    throw unsupported()
  let current: object | null = value
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, 'toJSON')
    if (descriptor) {
      if (typeof descriptorValue(descriptor) === 'function') throw unsupported()
      break
    }
    current = prototypeOf(current)
  }
}

export function arrayValue(value: unknown[], index: number): unknown {
  const key = String(index)
  const own = Object.getOwnPropertyDescriptor(value, key)
  if (own) return descriptorValue(own)
  let current = prototypeOf(value)
  while (current !== null) {
    // An inherited index can change after freezing the DTO; it is outside the plain-array contract.
    if (Object.hasOwn(current, key)) throw unsupported()
    current = prototypeOf(current)
  }
  return undefined
}

function checkArrayPrototypeIndices(value: unknown[], length: number): void {
  let current = prototypeOf(value)
  while (current !== null) {
    for (const key of Reflect.ownKeys(current)) {
      if (typeof key !== 'string') continue
      const index = Number(key)
      if (
        Number.isInteger(index) &&
        index >= 0 &&
        index < length &&
        String(index) === key &&
        !Object.hasOwn(value, key)
      )
        throw unsupported()
    }
    current = prototypeOf(current)
  }
}

/**
 * Validates and optionally freezes one strict plain DTO before admission, without scanning string characters.
 * Every own data field, including non-enumerable and symbol-keyed fields omitted from JSON, is
 * validated, counted and optionally frozen through its reachable containers. Accessors, hooks and non-plain
 * values are rejected rather than invoked. Global prototypes are never frozen.
 * The conservative estimate covers held containers, slots and UTF-16 strings; encoded buffers and
 * pipe/worker capacity are accounted separately by the Connection. Shared containers count once.
 */
function validateNativeJsonFrame(value: unknown, freeze: boolean): number {
  const heights = new Map<object, number>()
  const ancestors = new Set<object>()
  let retainedBytes = 0
  const account = (bytes: number): void => {
    retainedBytes += bytes
    if (!Number.isSafeInteger(retainedBytes)) throw unsupported()
  }
  const visit = (item: unknown, depth: number): number => {
    if (item === null) {
      account(PRIMITIVE_ESTIMATE_BYTES)
      return 0
    }
    switch (typeof item) {
      case 'string':
        account(STRING_ESTIMATE_BYTES + item.length * 2)
        return 0
      case 'boolean':
      case 'number':
        account(PRIMITIVE_ESTIMATE_BYTES)
        return 0
      case 'object':
        break
      default:
        throw unsupported()
    }
    if (depth >= MAX_CONTAINER_DEPTH || ancestors.has(item)) throw unsupported()
    const knownHeight = heights.get(item)
    if (knownHeight !== undefined) {
      if (depth + knownHeight > MAX_CONTAINER_DEPTH) throw unsupported()
      return knownHeight
    }
    plainContainer(item)
    account(CONTAINER_ESTIMATE_BYTES)
    ancestors.add(item)
    let childHeight = 0
    try {
      if (Array.isArray(item)) {
        const length = item.length
        account(length * ARRAY_SLOT_ESTIMATE_BYTES)
        checkArrayPrototypeIndices(item, length)
      }
      for (const key of Reflect.ownKeys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)
        if (!descriptor) throw unsupported()
        const child = descriptorValue(descriptor)
        const keyLength = typeof key === 'string' ? key.length : (key.description?.length ?? 0)
        account(
          PROPERTY_ESTIMATE_BYTES +
            STRING_ESTIMATE_BYTES +
            keyLength * 2 +
            (typeof key === 'symbol' ? SYMBOL_ESTIMATE_BYTES : 0),
        )
        if (child === undefined) account(PRIMITIVE_ESTIMATE_BYTES)
        else childHeight = Math.max(childHeight, visit(child, depth + 1))
      }
    } finally {
      ancestors.delete(item)
    }
    const height = childHeight + 1
    heights.set(item, height)
    return height
  }
  try {
    visit(value, 0)
    // All JSON-value validation finishes before freezing starts.
    if (freeze) {
      for (const container of heights.keys()) Object.freeze(container)
    }
    return retainedBytes
  } catch {
    throw unsupported()
  }
}

/** Parser-owned data is immediately cloned across the worker boundary. */
export function measureNativeJsonFrame(value: unknown): number {
  return validateNativeJsonFrame(value, false)
}

export function freezeNativeJsonFrameRaw(value: unknown): number {
  return validateNativeJsonFrame(value, true)
}
