import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

import { IMAGE_IO_BYTES, IMAGE_ORIGINAL_WORK_BYTES, type VisionImage } from '@pact/contracts/images'

function stamp(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('file_changed')
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

export async function imageStamp(path: string) {
  try {
    return stamp(await lstat(path, { bigint: true }))
  } catch {
    throw Error('file_changed')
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
    const named = await imageStamp(path)
    const fd = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      const initial = await fd.stat({ bigint: true })
      if (named !== stamp(initial) || initial.size !== BigInt(image.bytes)) throw Error()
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
      if (
        hash.digest('hex') !== image.sha256 ||
        stamp(await fd.stat({ bigint: true })) !== named ||
        (await imageStamp(path)) !== named
      )
        throw Error()
      return { bytes, stamp: named }
    } finally {
      await fd.close()
    }
  } catch {
    throw Error(signal?.aborted ? 'cancelled' : 'file_changed')
  }
}
