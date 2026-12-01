import { randomUUID } from 'node:crypto'

import type { PactDatabase } from '@pact/persistence'

import {
  relayCiphertextSchema,
  relayCredentialStoredSchema,
  relayCryptoMessageSchema,
  RELAY_CIPHERTEXT_BYTES,
  RELAY_CREDENTIAL_TIMEOUT_MS,
  RELAY_CRYPTO_PACKET_BYTES,
  type RelayCredentialReceipt,
  type RelayCredentialStored,
  type RpcResult,
} from '@pact/contracts'

type Opened = { key: string; replacementCiphertext?: string }
type Pending = {
  requestId: string
  deadlineAt: number
  signal: AbortSignal
  abort: () => void
  timer: ReturnType<typeof setTimeout> | undefined
  abandoned: boolean
  cancelSent: boolean
  resolve: (value: Opened | null) => void
}

export class UtilityRelayCredentialClient {
  private pending: Pending | undefined
  private disposed = false
  constructor(private readonly parent: { postMessage(message: unknown): void }) {}

  readReceipt(
    conversations: PactDatabase['conversationRepository'],
    nonce: string,
  ): RpcResult<RelayCredentialReceipt | null> {
    try {
      return {
        ok: true,
        value: conversations.readRelayCredentialReceipt(nonce) ?? null,
      }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The credential receipt could not be read.' },
      }
    }
  }

  readStored(
    conversations: PactDatabase['conversationRepository'],
    input: { readonly expectedRevision: number; readonly deadlineAt: number },
  ): RpcResult<RelayCredentialStored> {
    try {
      if (Date.now() >= input.deadlineAt) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'The credential read is no longer current.' },
        }
      }
      const stored = conversations.readRelayCredential()
      return stored.revision !== input.expectedRevision
        ? {
            ok: false,
            error: { code: 'CONFLICT', message: 'The saved credential changed.' },
          }
        : { ok: true, value: relayCredentialStoredSchema.parse(stored) }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The stored credential could not be read.' },
      }
    }
  }

  async openActiveKey(
    conversations: PactDatabase['conversationRepository'],
    context: { signal: AbortSignal; deadlineAt: number },
  ): Promise<string | null> {
    const stored = conversations.readRelayCredential()
    const generation = conversations.schedulingConfigurationGeneration()
    if (!stored.ciphertext || context.signal.aborted || Date.now() >= context.deadlineAt)
      return null
    const opened = await this.decrypt(stored.ciphertext, context)
    if (!opened || context.signal.aborted || Date.now() >= context.deadlineAt) return null
    const after = conversations.readRelayCredential()
    // Any credential, revision or configuration-generation change while decrypting
    // means this key is not current.
    if (
      after.ciphertext !== stored.ciphertext ||
      after.revision !== stored.revision ||
      conversations.schedulingConfigurationGeneration() !== generation
    )
      return null
    // Rotation is authority-neutral but must land on the exact prior ciphertext.
    if (
      opened.replacementCiphertext &&
      !conversations.rotateRelayCredentialCiphertext(
        stored.revision,
        stored.ciphertext,
        opened.replacementCiphertext,
      )
    )
      return null
    return opened.key
  }

  decrypt(
    ciphertext: string,
    context: { signal: AbortSignal; deadlineAt: number },
  ): Promise<Opened | null> {
    if (this.disposed || this.pending || context.signal.aborted) return Promise.resolve(null)
    const parsed = relayCiphertextSchema.safeParse(ciphertext)
    if (!parsed.success) return Promise.resolve(null)
    const decoded = Buffer.from(parsed.data, 'base64')
    if (
      decoded.length === 0 ||
      decoded.length > RELAY_CIPHERTEXT_BYTES ||
      decoded.toString('base64') !== parsed.data
    )
      return Promise.resolve(null)
    const deadlineAt = Math.min(context.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS)
    if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) return Promise.resolve(null)
    const requestId = randomUUID()
    return new Promise<Opened | null>((resolve) => {
      const pending: Pending = {
        requestId,
        deadlineAt,
        signal: context.signal,
        abort: () => this.abandon(pending),
        timer: undefined,
        abandoned: false,
        cancelSent: false,
        resolve,
      }
      this.pending = pending
      pending.timer = setTimeout(pending.abort, Math.max(0, deadlineAt - Date.now()))
      pending.timer.unref?.()
      context.signal.addEventListener('abort', pending.abort, { once: true })
      try {
        this.parent.postMessage(
          relayCryptoMessageSchema.parse({
            type: 'relay.credential.decrypt.request',
            requestId,
            deadlineAt,
            ciphertext: parsed.data,
          }),
        )
      } catch {
        // Transport failure is not evidence of OS completion after possibly escaped delivery.
        this.abandon(pending)
      }
    })
  }

  private abandon(pending: Pending): void {
    if (this.pending !== pending) return
    pending.abandoned = true
    this.removeLogicalWaits(pending)
    if (pending.cancelSent) return
    pending.cancelSent = true
    try {
      this.parent.postMessage({
        type: 'relay.credential.decrypt.cancel',
        requestId: pending.requestId,
      })
    } catch {
      // Physical ownership stays unresolved; never create a second decrypt or retry.
    }
  }

  private removeLogicalWaits(pending: Pending): void {
    clearTimeout(pending.timer)
    pending.timer = undefined
    pending.signal.removeEventListener('abort', pending.abort)
  }

  consume(message: unknown): boolean {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('type' in message) ||
      typeof message.type !== 'string' ||
      !message.type.startsWith('relay.credential.decrypt.')
    )
      return false
    const parsed = relayCryptoMessageSchema.safeParse(message)
    if (!parsed.success || parsed.data.type !== 'relay.credential.decrypt.response') return true
    if (Buffer.byteLength(JSON.stringify(parsed.data)) > RELAY_CRYPTO_PACKET_BYTES) return true
    const pending = this.pending,
      response = parsed.data
    if (!pending || pending.requestId !== response.requestId) return true
    const current =
      !this.disposed &&
      !pending.abandoned &&
      !pending.signal.aborted &&
      Date.now() < pending.deadlineAt
    this.pending = undefined
    this.removeLogicalWaits(pending)
    pending.resolve(
      current && response.result.ok
        ? {
            key: response.result.key,
            ...(response.result.replacementCiphertext
              ? { replacementCiphertext: response.result.replacementCiphertext }
              : {}),
          }
        : null,
    )
    return true
  }

  dispose(): void {
    this.disposed = true
    if (this.pending) this.abandon(this.pending)
  }
}
