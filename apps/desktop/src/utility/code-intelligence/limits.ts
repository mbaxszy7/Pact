import type { CodePartialReason } from '@pact/contracts'

export class BoundedItems<T> {
  readonly items: T[] = []
  private bytes = 256 // Reserve the response envelope, including scope or provider.
  partialReason: CodePartialReason | undefined
  add(value: T) {
    if (this.items.length >= 500) this.partialReason = 'item_limit'
    else if ((this.bytes += Buffer.byteLength(JSON.stringify(value)) + 1) > 256 * 1024)
      this.partialReason = 'byte_limit'
    else {
      this.items.push(value)
      return true
    }
    return false
  }
  get summary() {
    return this.partialReason
      ? { truncated: true, partialReason: this.partialReason }
      : { truncated: false }
  }
}

// Race logical deadlines without transferring physical ownership to the waiter.
export async function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}
export function deadline(at: number) {
  return AbortSignal.timeout(Math.max(0, at - Date.now()))
}
