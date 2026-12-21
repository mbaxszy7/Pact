import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

import { IMAGE_IO_BYTES, IMAGE_ORIGINAL_WORK_BYTES, type VisionImage } from '@pact/contracts/images'

function stamp(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('file_changed')
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

/** True only on Windows when dev/ino/size/mtimeNs match and solely NTFS ChangeTime drifted. */
export function isWindowsCtimeOnlyDrift(left: string, right: string): boolean {
  if (process.platform !== 'win32' || left === right) return false
  const a = left.split(':')
  const b = right.split(':')
  return (
    a.length === 5 &&
    b.length === 5 &&
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3] &&
    a[4] !== b[4]
  )
}

export async function imageStamp(path: string) {
  try {
    return stamp(await lstat(path, { bigint: true }))
  } catch {
    throw Error('file_changed')
  }
}

type VerifyImageSourceAttempt =
  | { readonly kind: 'verified'; readonly bytes: Buffer; readonly stamp: string }
  | { readonly kind: 'retry'; readonly baselineStamp: string }

async function verifyImageSourceOnce(
  path: string,
  image: Pick<VisionImage, 'bytes' | 'sha256'>,
  capture: boolean,
  signal: AbortSignal | undefined,
  allowWindowsCtimeRetry: boolean,
  baselineStamp?: string,
): Promise<VerifyImageSourceAttempt> {
  const named = await imageStamp(path)
  if (
    baselineStamp !== undefined &&
    named !== baselineStamp &&
    !isWindowsCtimeOnlyDrift(baselineStamp, named)
  ) {
    throw Error()
  }
  const fd = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const initial = await fd.stat({ bigint: true })
    const initialStamp = stamp(initial)
    if (initial.size !== BigInt(image.bytes)) throw Error()
    if (named !== initialStamp) {
      if (allowWindowsCtimeRetry && isWindowsCtimeOnlyDrift(named, initialStamp)) {
        return { kind: 'retry', baselineStamp: named }
      }
      throw Error()
    }
    const bytes = Buffer.allocUnsafe(capture ? image.bytes : IMAGE_IO_BYTES)
    const hash = createHash('sha256')
    for (let pos = 0; pos < image.bytes;) {
      signal?.throwIfAborted()
      const start = capture ? pos : 0
      // oxlint-disable-next-line no-await-in-loop -- Hash this exact open file in order.
      const { bytesRead } = await fd.read(
        bytes,
        start,
        Math.min(IMAGE_IO_BYTES, image.bytes - pos),
        pos,
      )
      if (!bytesRead) throw Error()
      hash.update(bytes.subarray(start, start + bytesRead))
      pos += bytesRead
    }
    if (hash.digest('hex') !== image.sha256) throw Error()
    const afterFd = stamp(await fd.stat({ bigint: true }))
    const afterPath = await imageStamp(path)
    if (afterFd !== named || afterPath !== named) {
      if (
        allowWindowsCtimeRetry &&
        (afterFd === named || isWindowsCtimeOnlyDrift(named, afterFd)) &&
        (afterPath === named || isWindowsCtimeOnlyDrift(named, afterPath))
      ) {
        return { kind: 'retry', baselineStamp: named }
      }
      throw Error()
    }
    return { kind: 'verified', bytes, stamp: named }
  } finally {
    await fd.close()
  }
}

/** Codec and direct reads consume verified bytes. Cache hits rehash with one small buffer. */
export async function verifyImageSource(
  path: string,
  image: Pick<VisionImage, 'bytes' | 'sha256'>,
  capture: boolean,
  signal?: AbortSignal,
) {
  if (image.bytes > IMAGE_ORIGINAL_WORK_BYTES) throw Error('too_large')
  try {
    const first = await verifyImageSourceOnce(
      path,
      image,
      capture,
      signal,
      process.platform === 'win32',
    )
    if (first.kind === 'verified') return { bytes: first.bytes, stamp: first.stamp }
    const second = await verifyImageSourceOnce(
      path,
      image,
      capture,
      signal,
      false,
      first.baselineStamp,
    )
    if (second.kind === 'verified') return { bytes: second.bytes, stamp: second.stamp }
    throw Error()
  } catch {
    throw Error(signal?.aborted ? 'cancelled' : 'file_changed')
  }
}
