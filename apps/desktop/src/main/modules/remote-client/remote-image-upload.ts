import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import type { ConversationImage, ImageWriteState, RpcResult } from '@pact/contracts'

import { REMOTE_HOST_MAX_UPLOAD_IMAGES } from '@pact/contracts'
import {
  IMAGE_IO_BYTES,
  IMAGE_ORIGINAL_WORK_BYTES,
  imageWriteStateSchema,
  REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS,
} from '@pact/contracts/images'

import type { RemoteClientTransport } from './remote-client-transport'

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
export const IMAGE_UPLOAD_BUFFER_TTL_MS = 60_000
export const IMAGE_UPLOAD_STEP_TIMEOUT_MS = 35_000
const IMAGE_UPLOAD_TOTAL_CEILING_MS = 180_000
export const MAX_REMOTE_IMAGE_SESSIONS = 64
const REMOTE_IMAGE_UPLOAD_PROBE_CHUNKS = 2

export interface RemoteImageSession {
  readonly transport: RemoteClientTransport
  readonly connectionEpoch: number
  readonly sessionId: string
  readonly imageId: string
  phase: 'uploading' | 'failed' | 'sealed'
  startOffset: number
  nextOffset: number
  readonly chunks: string[]
  timer?: ReturnType<typeof setTimeout> | undefined
}

export interface RemoteBatchProbeState {
  singleChunk: boolean
  batchConfirmed: boolean
}

export function remoteBatchLimitFor(state: RemoteBatchProbeState): number {
  if (state.singleChunk) return 1
  return state.batchConfirmed
    ? REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS
    : REMOTE_IMAGE_UPLOAD_PROBE_CHUNKS
}

export function parseImageWriteStateReply(
  res: RpcResult<unknown>,
  fallbackMessage: string,
): RpcResult<ImageWriteState> {
  if (!res.ok) return res
  const checked = imageWriteStateSchema.safeParse(res.value)
  return checked.success
    ? { ok: true, value: checked.data }
    : { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: fallbackMessage } }
}

export function decodedBase64ByteLength(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((len * 3) / 4) - padding)
}

async function flushSingleImageChunksSequentially(
  transport: RemoteClientTransport,
  sessionId: string,
  imageId: string,
  startOffset: number,
  chunks: readonly string[],
  stepTimeoutMs: number | (() => number),
): Promise<RpcResult<ImageWriteState>> {
  let cursor = startOffset
  let lastState: ImageWriteState | undefined
  const step = async (index: number): Promise<RpcResult<ImageWriteState>> => {
    if (index >= chunks.length) {
      return lastState
        ? { ok: true, value: lastState }
        : {
            ok: false,
            error: { code: 'VALIDATION', message: 'Empty image upload batch.' },
          }
    }
    const timeoutMs = typeof stepTimeoutMs === 'function' ? stepTimeoutMs() : stepTimeoutMs
    if (timeoutMs <= 0) {
      return {
        ok: false,
        error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
      }
    }
    const chunk = chunks[index]!
    const res = await transport.call(
      'conversation.image.write.request',
      { input: { type: 'append', sessionId, imageId, offset: cursor, data: chunk } },
      timeoutMs,
    )
    const checked = parseImageWriteStateReply(res, 'Couldn’t finish uploading this image.')
    if (!checked.ok) return checked
    const stepBytes = decodedBase64ByteLength(chunk)
    if (checked.value.offset !== cursor + stepBytes || checked.value.ready) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
      }
    }
    cursor = checked.value.offset
    lastState = checked.value
    return step(index + 1)
  }
  return step(0)
}

export async function flushImageChunks(
  transport: RemoteClientTransport,
  sessionId: string,
  imageId: string,
  startOffset: number,
  chunks: readonly string[],
  batchState: RemoteBatchProbeState,
  stepTimeoutMs: number | (() => number),
  onLegacyFallback?: () => void,
  onBatchConfirmed?: () => void,
): Promise<RpcResult<ImageWriteState>> {
  if (chunks.length === 0) {
    return { ok: false, error: { code: 'VALIDATION', message: 'Empty image upload batch.' } }
  }
  if (chunks.length === 1 || batchState.singleChunk) {
    return flushSingleImageChunksSequentially(
      transport,
      sessionId,
      imageId,
      startOffset,
      chunks,
      stepTimeoutMs,
    )
  }
  const timeoutMs = typeof stepTimeoutMs === 'function' ? stepTimeoutMs() : stepTimeoutMs
  if (timeoutMs <= 0) {
    return {
      ok: false,
      error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
    }
  }
  const res = await transport.call(
    'conversation.image.write.request',
    { input: { type: 'append_batch', sessionId, imageId, offset: startOffset, chunks } },
    timeoutMs,
  )
  if (!res.ok && res.error.code === 'VALIDATION') {
    batchState.singleChunk = true
    onLegacyFallback?.()
    return flushSingleImageChunksSequentially(
      transport,
      sessionId,
      imageId,
      startOffset,
      chunks,
      stepTimeoutMs,
    )
  }
  const checked = parseImageWriteStateReply(res, 'Couldn’t finish uploading this image.')
  if (!checked.ok) return checked
  const expectedBytes = chunks.reduce((sum, chunk) => sum + decodedBase64ByteLength(chunk), 0)
  if (checked.value.offset !== startOffset + expectedBytes || checked.value.ready) {
    return {
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
    }
  }
  batchState.batchConfirmed = true
  onBatchConfirmed?.()
  return checked
}

async function uploadSingleLocalImage(
  transport: RemoteClientTransport,
  sessionId: string,
  filePath: string,
  batchState: RemoteBatchProbeState,
  isEpochAlive: () => boolean,
  onLegacyFallback: () => void,
  onBatchConfirmed: () => void,
  onSealedImage: (imageId: string) => void,
): Promise<RpcResult<ConversationImage>> {
  const ext = extname(filePath).toLowerCase()
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    return { ok: false, error: { code: 'VALIDATION', message: 'Use a PNG, JPEG, or WebP image.' } }
  }
  const deadlineAt = performance.now() + IMAGE_UPLOAD_TOTAL_CEILING_MS
  const nextStepTimeout = (): number =>
    Math.min(IMAGE_UPLOAD_STEP_TIMEOUT_MS, Math.ceil(deadlineAt - performance.now()))
  let timedOut = false
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let activeFileOp: Promise<unknown> | undefined
  let imageId: string | undefined

  const raceFileOp = async <T>(op: Promise<T>): Promise<RpcResult<T>> => {
    const remaining = nextStepTimeout()
    if (timedOut || remaining <= 0) {
      timedOut = true
      void op.catch(() => undefined)
      return {
        ok: false,
        error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    activeFileOp = op.catch(() => undefined)
    try {
      const winner = await Promise.race([
        op.then((value) => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remaining)
          timer.unref()
        }),
      ])
      if (winner.timedOut) {
        timedOut = true
        void op.catch(() => undefined)
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
        }
      }
      activeFileOp = undefined
      return { ok: true, value: winner.value }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const releaseIfStarted = async (): Promise<void> => {
    if (!imageId) return
    const id = imageId
    imageId = undefined
    if (!isEpochAlive()) return
    await transport
      .call(
        'conversation.image.write.request',
        { input: { type: 'release', sessionId, imageId: id } },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
      )
      .catch(() => undefined)
  }
  try {
    const openPromise = open(filePath, 'r')
    void openPromise.then(
      (opened) => {
        if (timedOut) {
          void opened.close().catch(() => undefined)
        }
        return undefined
      },
      () => undefined,
    )
    const opened = await raceFileOp(openPromise)
    if (!opened.ok) return opened
    handle = opened.value
    const statRes = await raceFileOp(handle.stat())
    if (!statRes.ok) return statRes
    const stat = statRes.value
    if (!stat.isFile() || stat.size <= 0) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Selected image file is empty or unreadable.' },
      }
    }
    if (stat.size > IMAGE_ORIGINAL_WORK_BYTES) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'This image is too large to add. Choose a smaller image.',
        },
      }
    }
    const beginTimeout = nextStepTimeout()
    if (timedOut || beginTimeout <= 0 || !isEpochAlive()) {
      return {
        ok: false,
        error: {
          code: !isEpochAlive() ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
          message: !isEpochAlive()
            ? 'Remote host connection changed.'
            : 'Image upload took too long. Try again.',
        },
      }
    }
    const beginRes = await transport.call(
      'conversation.image.write.request',
      {
        input: {
          type: 'begin',
          sessionId,
          clientImageId: randomUUID(),
          name: basename(filePath) || 'image.png',
        },
      },
      beginTimeout,
    )
    const begun = parseImageWriteStateReply(beginRes, 'Couldn’t start adding this image.')
    if (!begun.ok) return begun
    if (begun.value.offset !== 0 || begun.value.ready) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t start adding this image.' },
      }
    }
    imageId = begun.value.imageId
    const buf = Buffer.allocUnsafe(Math.min(IMAGE_IO_BYTES, stat.size))
    const readBatchChunks = async (
      cursor: number,
      chunks: string[],
    ): Promise<RpcResult<{ readonly chunks: string[]; readonly nextOffset: number }>> => {
      const batchLimit = remoteBatchLimitFor(batchState)
      if (cursor >= stat.size || chunks.length >= batchLimit) {
        return { ok: true, value: { chunks, nextOffset: cursor } }
      }
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const toRead = Math.min(buf.length, stat.size - cursor)
      const readRes = await raceFileOp(handle!.read(buf, 0, toRead, cursor))
      if (!readRes.ok) return readRes
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const { bytesRead } = readRes.value
      if (bytesRead <= 0) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Image file changed while uploading.' },
        }
      }
      chunks.push(buf.subarray(0, bytesRead).toString('base64'))
      return readBatchChunks(cursor + bytesRead, chunks)
    }

    const sendNextBatch = async (offset: number): Promise<RpcResult<true>> => {
      if (offset >= stat.size) return { ok: true, value: true }
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const batchRead = await readBatchChunks(offset, [])
      if (!batchRead.ok) return batchRead
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const { chunks, nextOffset } = batchRead.value
      const appendRes = await flushImageChunks(
        transport,
        sessionId,
        imageId!,
        offset,
        chunks,
        batchState,
        nextStepTimeout,
        onLegacyFallback,
        onBatchConfirmed,
      )
      if (!appendRes.ok) return appendRes
      if (appendRes.value.offset !== nextOffset || appendRes.value.ready) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
        }
      }
      return sendNextBatch(nextOffset)
    }

    const appendedAll = await sendNextBatch(0)
    if (!appendedAll.ok) {
      await releaseIfStarted()
      return appendedAll
    }

    const sealTimeout = nextStepTimeout()
    if (timedOut || sealTimeout <= 0 || !isEpochAlive()) {
      await releaseIfStarted()
      return {
        ok: false,
        error: {
          code: !isEpochAlive() ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
          message: !isEpochAlive()
            ? 'Remote host connection changed.'
            : 'Image upload took too long. Try again.',
        },
      }
    }
    const sealRes = await transport.call(
      'conversation.image.write.request',
      { input: { type: 'seal', sessionId, imageId } },
      sealTimeout,
    )
    const sealed = parseImageWriteStateReply(sealRes, 'Couldn’t attach this image.')
    if (!sealed.ok) {
      await releaseIfStarted()
      return sealed
    }
    if (!sealed.value.ready || !sealed.value.image || sealed.value.image.id !== imageId) {
      await releaseIfStarted()
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t attach this image.' },
      }
    }
    const sealedImage = sealed.value.image
    imageId = undefined
    onSealedImage(sealedImage.id)
    return { ok: true, value: sealedImage }
  } catch (error) {
    await releaseIfStarted()
    return {
      ok: false,
      error: {
        code: 'VALIDATION',
        message: error instanceof Error ? error.message : 'Couldn’t read the selected image.',
      },
    }
  } finally {
    if (handle) {
      const closeHandle = () => handle!.close().catch(() => undefined)
      if (activeFileOp) {
        void activeFileOp.then(closeHandle, closeHandle)
      } else {
        await closeHandle()
      }
    }
  }
}

export async function uploadLocalImageFiles(
  transport: RemoteClientTransport,
  sessionId: string,
  filePaths: readonly string[],
  batchState: RemoteBatchProbeState,
  isEpochAlive: () => boolean,
  onLegacyFallback: () => void,
  onBatchConfirmed: () => void,
  onSealedImage: (imageId: string) => void,
  onReleasedImage: (imageId: string) => void,
): Promise<RpcResult<ConversationImage[]>> {
  if (filePaths.length === 0) return { ok: true, value: [] }
  if (filePaths.length > REMOTE_HOST_MAX_UPLOAD_IMAGES) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION',
        message: `You can add at most ${String(REMOTE_HOST_MAX_UPLOAD_IMAGES)} images at once.`,
      },
    }
  }
  const uploaded: ConversationImage[] = []
  const runAt = async (index: number): Promise<RpcResult<ConversationImage[]>> => {
    if (index >= filePaths.length) return { ok: true, value: uploaded }
    const res = await uploadSingleLocalImage(
      transport,
      sessionId,
      filePaths[index]!,
      batchState,
      isEpochAlive,
      onLegacyFallback,
      onBatchConfirmed,
      onSealedImage,
    )
    if (!res.ok) {
      if (isEpochAlive()) {
        await Promise.all(
          uploaded.map(async (img) => {
            const rel = await transport
              .call(
                'conversation.image.write.request',
                { input: { type: 'release', sessionId, imageId: img.id } },
                IMAGE_UPLOAD_STEP_TIMEOUT_MS,
              )
              .catch(() => undefined)
            if (rel?.ok || !isEpochAlive()) {
              onReleasedImage(img.id)
            }
          }),
        )
      }
      return res
    }
    uploaded.push(res.value)
    return runAt(index + 1)
  }
  return runAt(0)
}
