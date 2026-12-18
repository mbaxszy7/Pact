import { z } from 'zod'

export const IMAGE_IO_BYTES = 32 * 1024
export const IMAGE_REQUEST_BYTES = 64 * 1024
export const IMAGE_REFERENCE_ITEMS = 128
export const IMAGE_ORIGINAL_WORK_BYTES = 64 * 1024 * 1024
export const IMAGE_PREVIEW_PIXELS = 48 * 1024 * 1024
export const IMAGE_PREVIEW_WORK_BYTES = 256 * 1024 * 1024
export const REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS = 8
export const imageMediaTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp'])
export const conversationImageSchema = z.strictObject({
  id: z.string().uuid(),
  name: z.string().min(1).max(255),
  mediaType: imageMediaTypeSchema,
  bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})
export type ConversationImage = z.infer<typeof conversationImageSchema>
export const conversationImagesSchema = z.array(conversationImageSchema).max(IMAGE_REFERENCE_ITEMS)

const imageChunkDataSchema = z
  .string()
  .min(1)
  .max(Math.ceil(IMAGE_IO_BYTES / 3) * 4)

const imageWriteBeginSchema = z.strictObject({
  type: z.literal('begin'),
  sessionId: z.string().uuid(),
  clientImageId: z.string().uuid(),
  name: z.string().min(1).max(255),
})

const imageWriteAppendSchema = z.strictObject({
  type: z.literal('append'),
  sessionId: z.string().uuid(),
  imageId: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  data: imageChunkDataSchema,
})

const imageWriteAppendBatchSchema = z.strictObject({
  type: z.literal('append_batch'),
  sessionId: z.string().uuid(),
  imageId: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  chunks: z.array(imageChunkDataSchema).min(1).max(REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS),
})

const imageWriteSealSchema = z.strictObject({
  type: z.literal('seal'),
  sessionId: z.string().uuid(),
  imageId: z.string().uuid(),
})

const imageWriteReleaseSchema = z.strictObject({
  type: z.literal('release'),
  sessionId: z.string().uuid(),
  imageId: z.string().uuid(),
})

export const imageWriteInputSchema = z.discriminatedUnion('type', [
  imageWriteBeginSchema,
  imageWriteAppendSchema,
  imageWriteSealSchema,
  imageWriteReleaseSchema,
])
export type ImageWriteInput = z.infer<typeof imageWriteInputSchema>
export const remoteImageWriteInputSchema = z.discriminatedUnion('type', [
  imageWriteBeginSchema,
  imageWriteAppendSchema,
  imageWriteAppendBatchSchema,
  imageWriteSealSchema,
  imageWriteReleaseSchema,
])
export type RemoteImageWriteInput = z.infer<typeof remoteImageWriteInputSchema>
export const imageWriteStateSchema = z.strictObject({
  imageId: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  ready: z.boolean(),
  image: conversationImageSchema.optional(),
})
export type ImageWriteState = z.infer<typeof imageWriteStateSchema>
export const imageReadInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  imageId: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  variant: z.enum(['original', 'thumbnail']).default('original'),
})
export type ImageReadInput = z.infer<typeof imageReadInputSchema>
export const imageReadPartSchema = z.strictObject({
  imageId: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  mediaType: imageMediaTypeSchema,
  data: z.string().max(Math.ceil(IMAGE_IO_BYTES / 3) * 4),
  hasMore: z.boolean(),
})
export type ImageReadPart = z.infer<typeof imageReadPartSchema>
export const imageChooseInputSchema = z.strictObject({ sessionId: z.string().uuid() })
export type ImageChooseInput = z.infer<typeof imageChooseInputSchema>

/** Private codec Worker trust seam, never exposed as a Renderer image path API. */
export const imageCodecInputSchema = z.strictObject({
  source: z.string().min(1).max(4096),
  thumbnail: z.string().min(1).max(4096),
})
export const imageCodecResultSchema = conversationImageSchema
  .pick({ mediaType: true, width: true, height: true })
  .extend({
    thumbnailBytes: z
      .number()
      .int()
      .positive()
      .max(2 * 1024 * 1024),
  })

export const VISION_IMAGE_BYTES = 512 * 1024
export const VISION_RESPONSE_BYTES = 768 * 1024
export const VISION_RUN_ITEMS = 12
export const VISION_RUN_BYTES = VISION_RUN_ITEMS * VISION_IMAGE_BYTES
export const VISION_DEADLINE_MS = 8000
export const visionFailureSchema = z.enum([
  'busy',
  'file_changed',
  'too_large',
  'decode_failed',
  'encode_failed',
  'invalid_offset',
  'cap_exceeded',
  'timeout',
  'cancelled',
  'unauthorized',
  'source_missing',
  'expired_grant',
  'revision_changed',
  'page_budget',
])
export type VisionFailure = z.infer<typeof visionFailureSchema>
export const visionImageSchema = conversationImageSchema.omit({ name: true }).extend({
  storageObjectId: z.string().uuid(),
})
export type VisionImage = z.infer<typeof visionImageSchema>
export const visionCodecInputSchema = imageCodecInputSchema.pick({ source: true }).extend({
  image: visionImageSchema,
  offset: z.number().int().nonnegative(),
})
export const visionCodecResultSchema = z.strictObject({
  stamp: z.string().min(1).max(256),
  data: z
    .instanceof(Uint8Array)
    .refine((value) => value.byteLength > 0 && value.byteLength <= VISION_IMAGE_BYTES),
  width: z.number().int().positive().max(2048),
  height: z.number().int().positive().max(2048),
})
export type VisionResult = z.infer<typeof visionCodecResultSchema>

/** Coordinates in auto-oriented pixels. Offset zero is always the overview. */
export function visionRegion(width: number, height: number, offset: number) {
  const length = Math.max(width, height)
  const window = 2048
  const stride = Math.floor(window * 0.9)
  const detailCount =
    length > window && length >= 3 * Math.min(width, height)
      ? Math.ceil((length - window) / stride) + 1
      : 0
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > detailCount)
    throw Error('invalid_offset')
  const start = offset ? (offset - 1) * stride : 0
  const extent = offset ? Math.min(window, length - start) : length
  const region =
    height > width
      ? { x: 0, y: start, width, height: extent }
      : { x: start, y: 0, width: extent, height }
  return { detailCount, region }
}
