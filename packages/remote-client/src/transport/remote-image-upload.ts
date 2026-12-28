import type { ConversationImage, ImageWriteState, RpcResult } from '@pact/contracts'

import { imageWriteStateSchema } from '@pact/contracts/images'

import type { RemoteClientTransport } from './remote-client-transport.js'
export const IMAGE_UPLOAD_BUFFER_TTL_MS = 60_000
export const IMAGE_UPLOAD_STEP_TIMEOUT_MS = 35_000
export const MAX_REMOTE_IMAGE_SESSIONS = 64

export interface RemoteImageSession {
  readonly transport: RemoteClientTransport
  readonly connectionEpoch: number
  readonly workspaceEpoch: number
  readonly sessionId: string
  readonly imageId: string
  phase: 'uploading' | 'failed' | 'sealed'
  startOffset: number
  nextOffset: number
  readonly chunks: string[]
  timer?: ReturnType<typeof setTimeout> | undefined
}

export function invalidImageWriteReply(message: string): RpcResult<never> {
  return { ok: false, error: { code: 'UNCERTAIN', message, remoteFailure: 'invalid_response' } }
}

export function parseImageWriteStateReply(
  res: RpcResult<unknown>,
  fallbackMessage: string,
): RpcResult<ImageWriteState> {
  if (!res.ok) return res
  const checked = imageWriteStateSchema.safeParse(res.value)
  return checked.success
    ? { ok: true, value: checked.data }
    : invalidImageWriteReply(fallbackMessage)
}

export function validateSealedImageWriteReply(
  res: RpcResult<unknown>,
  expectedImageId: string,
  expectedByteLength: number | undefined,
  fallbackMessage: string,
): RpcResult<ImageWriteState & { ready: true; image: ConversationImage }> {
  const checked = parseImageWriteStateReply(res, fallbackMessage)
  if (!checked.ok) return checked
  const { imageId, ready, image, offset } = checked.value
  if (
    imageId !== expectedImageId ||
    !ready ||
    !image ||
    image.id !== expectedImageId ||
    image.bytes !== offset ||
    (expectedByteLength !== undefined && offset !== expectedByteLength)
  ) {
    return invalidImageWriteReply(fallbackMessage)
  }
  return { ok: true, value: { imageId, ready, image, offset } }
}

export function decodedBase64ByteLength(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((len * 3) / 4) - padding)
}

export async function flushImageChunks(
  transport: RemoteClientTransport,
  sessionId: string,
  imageId: string,
  startOffset: number,
  chunks: readonly string[],
  stepTimeoutMs: number | (() => number),
  signal?: AbortSignal,
): Promise<RpcResult<ImageWriteState>> {
  if (chunks.length === 0) {
    return { ok: false, error: { code: 'VALIDATION', message: 'Empty image upload batch.' } }
  }
  const timeoutMs = typeof stepTimeoutMs === 'function' ? stepTimeoutMs() : stepTimeoutMs
  if (timeoutMs <= 0) {
    return {
      ok: false,
      error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
    }
  }
  const res =
    chunks.length === 1
      ? await transport.call(
          'conversation.image.write.request',
          { input: { type: 'append', sessionId, imageId, offset: startOffset, data: chunks[0]! } },
          timeoutMs,
          signal,
        )
      : await transport.call(
          'conversation.image.write.request',
          { input: { type: 'append_batch', sessionId, imageId, offset: startOffset, chunks } },
          timeoutMs,
          signal,
        )
  const checked = parseImageWriteStateReply(res, 'Couldn’t finish uploading this image.')
  if (!checked.ok) return checked
  const expectedBytes = chunks.reduce((sum, chunk) => sum + decodedBase64ByteLength(chunk), 0)
  if (
    checked.value.imageId !== imageId ||
    checked.value.offset !== startOffset + expectedBytes ||
    checked.value.ready
  ) {
    return invalidImageWriteReply('Couldn’t finish uploading this image.')
  }
  return checked
}
