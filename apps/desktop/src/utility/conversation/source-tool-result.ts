import type { ServerResponse } from 'node:http'

import { createHash } from 'node:crypto'

import {
  COLLABORATION_PAGE_BYTES,
  collaborationSourceNativeProofSchema,
  collaborationSourceNativeReadSchema,
  collaborationSourceWireResultSchema,
  type CollaborationSourceWireResult,
  type SourceReadDiagnostic,
  type RuntimeAgentId,
} from '@pact/contracts'
import {
  VISION_DEADLINE_MS,
  VISION_IMAGE_BYTES,
  VISION_RUN_ITEMS,
  VISION_RESPONSE_BYTES,
  visionFailureSchema,
} from '@pact/contracts/images'

import type { ConversationImages } from './conversation-images'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { NativeWorkingMemory } from './native-working-memory'

/** Only closures cross this internal seam. The source, storage identity and path never enter a page. */
export class AuthorizedImageTarget {
  constructor(
    readonly region: { width: number; height: number },
    readonly prepare: (
      signal: AbortSignal | undefined,
      respondBy: number,
    ) => ReturnType<ConversationImages['prepareVision']>,
    readonly commit: (bytes: number) => void,
    readonly describe: (facts: SourceReadDiagnostic) => void,
  ) {}
}
export type AuthorizedSource =
  | { kind: 'text'; page: CollaborationSourceWireResult }
  | { kind: 'image'; page: CollaborationSourceWireResult; target: AuthorizedImageTarget }

const responses = new NativeWorkingMemory()
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

// The transport still owns the encoded frame after the tool returns.
export class SourceResponseDrains {
  private readonly pending = new Set<() => void>()
  hold(release: () => void, response?: ServerResponse, signal?: AbortSignal) {
    const finish = () => {
      if (!this.pending.delete(cancel)) return
      clearTimeout(timer)
      response?.off('close', finish)
      response?.off('finish', finish)
      signal?.removeEventListener('abort', cancel)
      release()
    }
    const cancel = () => {
      response?.destroy()
      finish()
    }
    const timer = setTimeout(cancel, 10_000)
    timer.unref()
    this.pending.add(cancel)
    response?.once('close', finish)
    response?.once('finish', finish)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted || response?.destroyed || response?.writableFinished) cancel()
  }
  close() {
    for (const cancel of this.pending) cancel()
  }
  get full() {
    return this.pending.size >= VISION_RUN_ITEMS
  }
}

export async function resolveSourceToolResult(
  read: AuthorizedSource,
  options: {
    id?: string | number | undefined
    agentId: RuntimeAgentId
    started: number
    signal?: AbortSignal | undefined
    response?: ServerResponse | undefined
    drains?: SourceResponseDrains
    drainSignal?: AbortSignal | undefined
    current: () => boolean
    facts?: SourceReadDiagnostic | undefined
    nativeArgs?: unknown
  },
) {
  const { facts, signal, response, id } = options
  let page = read.page
  let image: { type: 'image'; data: string; mimeType: 'image/webp' } | undefined
  let reservation: ReturnType<NativeWorkingMemory['reserve']> | undefined
  let delivered = 0
  try {
    if (read.kind === 'image') {
      if (facts) {
        read.target.describe(facts)
        facts.stage = 'vision_prepare'
      }
      const { value, cache } = await read.target.prepare(
        signal,
        options.started + VISION_DEADLINE_MS,
      )
      if (facts) facts.stage = 'revalidate'
      if (signal?.aborted || response?.destroyed) throw Error('cancelled')
      if (!options.current()) throw Error('expired_grant')
      const meta: Record<string, unknown> = JSON.parse(page.text)
      if (facts) facts.cache = cache
      if (value) {
        delivered = value.data.byteLength
        if (!delivered || delivered > VISION_IMAGE_BYTES) throw Error('too_large')
        if (facts) facts.stage = 'encode'
        // Buffer, base64 string, nested JSON and transport copies coexist during encoding.
        if (options.drains?.full) throw Error('busy')
        reservation = responses.reserve(VISION_RESPONSE_BYTES * 8)
        const bytes = Buffer.from(value.data.buffer, value.data.byteOffset, delivered)
        const sha256 = hash(bytes)
        image = { type: 'image', data: bytes.toString('base64'), mimeType: 'image/webp' }
        if (hash(Buffer.from(image.data, 'base64')) !== sha256) throw Error('encode_failed')
        Object.assign(meta, {
          state: 'ready',
          sha256,
          mimeType: image.mimeType,
          bytes: delivered,
          deliveredWidth: value.width,
          deliveredHeight: value.height,
        })
        if (facts)
          Object.assign(facts, {
            imageDeliveredBytes: delivered,
            deliveredWidth: value.width,
            deliveredHeight: value.height,
            downscaled:
              value.width !== read.target.region.width ||
              value.height !== read.target.region.height,
          })
      } else {
        Object.assign(meta, { state: 'preparing', retryAfterMs: 1000 })
        if (facts) facts.delivery = 'preparing'
        page = { ...page, nextOffset: null, nextRead: undefined }
      }
      page = collaborationSourceWireResultSchema.parse({ ...page, text: JSON.stringify(meta) })
    }
    if (facts) {
      facts.stage = 'page_validation'
      facts.source = page.source
    }
    const text = JSON.stringify(page)
    const root = page.binding.nativeRoot
    const proof =
      options.nativeArgs && root
        ? collaborationSourceNativeProofSchema.parse({
            version: 'pact-native-source-root-v1',
            root,
            callerRunId: page.binding.callerRunId,
            grantSha256: page.binding.grantSha256,
            requestSha256: hash(
              JSON.stringify(collaborationSourceNativeReadSchema.parse(options.nativeArgs)),
            ),
            pageSha256: hash(text),
          })
        : undefined
    const result = {
      content: [{ type: 'text' as const, text }, ...(image ? [image] : [])],
      ...(proof ? { _meta: { pactSourceRoot: proof } } : {}),
    }
    const wireBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (
      Buffer.byteLength(JSON.stringify(proof ? { page, proof } : page)) >
        COLLABORATION_PAGE_BYTES ||
      wireBytes > (image ? VISION_RESPONSE_BYTES : COLLABORATION_PAGE_BYTES)
    ) {
      if (facts) facts.stage = 'page_budget'
      throw Error('page_budget')
    }
    if (read.kind === 'image') {
      if (signal?.aborted || response?.destroyed) throw Error('cancelled')
      if (!options.current()) throw Error('expired_grant')
      read.target.commit(delivered)
      if (reservation) {
        reservation.resize(wireBytes * 8)
        const drains = options.drains ?? (response ? new SourceResponseDrains() : undefined)
        if (drains) drains.hold(reservation.release, response, options.drainSignal)
        else reservation.release()
        reservation = undefined
      }
      if (facts) {
        try {
          recordDiagnostic({
            operation: 'source_read',
            phase: 'completed',
            level: 'debug',
            scope: 'run',
            runId: page.binding.callerRunId,
            agentId: options.agentId,
            sourceRead: {
              ...facts,
              version: 'source-read-vision-v1',
              stage: 'response',
              durationMs: Math.max(0, Date.now() - options.started),
            },
          })
        } catch {
          /* No diagnostic can veto a delivery. */
        }
      }
    }
    return result
  } catch (error) {
    if (read.kind === 'text') throw error
    const reason =
      visionFailureSchema.safeParse(error instanceof Error ? error.message : null).data ?? 'busy'
    if (facts) {
      facts.reason = reason
      if (reason === 'file_changed') facts.stage = 'file_verify'
      if (reason === 'decode_failed') facts.stage = 'decode'
      if (reason === 'encode_failed') facts.stage = 'encode'
    }
    throw Error(reason, { cause: error })
  } finally {
    reservation?.release()
  }
}
