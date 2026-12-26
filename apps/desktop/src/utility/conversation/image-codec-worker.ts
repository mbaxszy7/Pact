import { stat } from 'node:fs/promises'
import { parentPort, workerData } from 'node:worker_threads'
import sharp from 'sharp'

import {
  IMAGE_ORIGINAL_WORK_BYTES,
  IMAGE_PREVIEW_PIXELS,
  IMAGE_PREVIEW_WORK_BYTES,
  VISION_IMAGE_BYTES,
  imageCodecInputSchema,
  visionCodecInputSchema,
  visionFailureSchema,
  visionRegion,
} from '@pact/contracts/images'

import { verifyImageSource } from './verified-image-source'

async function run(): Promise<void> {
  const vision = visionCodecInputSchema.safeParse(workerData).data
  const { source } = vision ?? imageCodecInputSchema.parse(workerData)
  sharp.cache(false)
  sharp.concurrency(1)
  const verified = vision ? await verifyImageSource(source, vision.image, true) : undefined
  const sourceInfo = verified ? undefined : await stat(source)
  if (sourceInfo && !sourceInfo.isFile()) throw Error('decode_failed')
  const size = verified?.bytes.length ?? sourceInfo?.size
  if (!size || size > IMAGE_ORIGINAL_WORK_BYTES) throw Error('too_large')
  const image = sharp(verified?.bytes ?? source, {
    limitInputPixels: IMAGE_PREVIEW_PIXELS,
    failOn: 'warning',
    pages: 1,
  })
  const metadata = await image.metadata()
  const { format, width, height } = metadata
  if (
    !width ||
    !height ||
    (metadata.pages ?? 1) > 1 ||
    (format !== 'png' && format !== 'jpeg' && format !== 'webp')
  )
    throw Error('decode_failed')
  const rotated = [5, 6, 7, 8].includes(metadata.orientation ?? 1)
  const original = {
    mediaType: 'image/' + format,
    width: rotated ? height : width,
    height: rotated ? width : height,
  }
  const work = width * height * (metadata.depth === 'ushort' ? 8 : 4) + size
  if (work > IMAGE_PREVIEW_WORK_BYTES) throw Error('too_large')
  image.autoOrient().timeout({ seconds: 8 })
  if (!vision || !verified) {
    const { thumbnail } = imageCodecInputSchema.parse(workerData)
    const output = await image
      .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(thumbnail)
    parentPort?.postMessage({ ...original, thumbnailBytes: output.size })
    return
  }

  if (
    original.width !== vision.image.width ||
    original.height !== vision.image.height ||
    original.mediaType !== vision.image.mediaType
  )
    throw Error('file_changed')
  const { region } = visionRegion(original.width, original.height, vision.offset)
  if (vision.offset)
    image.extract({ left: region.x, top: region.y, width: region.width, height: region.height })
  // Decode once. Subsequent encodes use only this bounded, auto-oriented sRGB surface.
  const edge = vision.offset ? 2048 : 1600
  const pixels = await image
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true })
  const { channels } = pixels.info
  for (const [limit, quality] of [
    [edge, 82],
    [edge, 70],
    [1280, 65],
    [896, 58],
    [640, 52],
  ] as const) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- At most one encoded candidate is live.
      const { data, info } = await sharp(pixels.data, {
        raw: { width: pixels.info.width, height: pixels.info.height, channels },
      })
        .resize(limit, limit, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality, alphaQuality: 100, effort: 3 })
        .timeout({ seconds: 8 })
        .toBuffer({ resolveWithObject: true })
      if (data.length > VISION_IMAGE_BYTES) continue
      const transferred = Uint8Array.from(data)
      parentPort?.postMessage(
        { data: transferred, width: info.width, height: info.height, stamp: verified.stamp },
        [transferred.buffer],
      )
      return
    } catch {
      throw Error('encode_failed')
    }
  }
  throw Error('too_large')
}
void run().catch((error: unknown) => {
  const code = visionFailureSchema.safeParse(
    error instanceof Error ? error.message : undefined,
  ).data
  parentPort?.postMessage({ error: code ?? 'decode_failed' })
})
