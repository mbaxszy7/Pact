import {
  parsePairingCode,
  remotePairHandshakeMessageSchema,
  remoteRelayServerMessageSchema,
  remoteRelayVersionMismatch,
  validateRemoteRelayUrl,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_PAIRING_TTL_MS,
  type RemoteClientPairingState,
  type RemoteClientPlatform,
  type RemotePairingFailureCode,
  type RemoteAddedHost,
} from '@pact/contracts'

import type { RelayControlError } from '../transport/remote-client-transport.js'

import {
  completeSpake2Client,
  computePairingTranscriptHash,
  computeSpake2Confirmation,
  createSpake2ClientShare,
  deriveBoundSasCode,
  deriveDeviceId,
  derivePairingSlotId,
  deriveSpake2Keys,
  randomNonce32,
  signTranscript,
  verifyPairDecision,
  verifyPairDecisionMac,
  verifySpake2Confirmation,
  verifyTranscriptSignature,
  type RemoteClientIdentity,
  type Spake2ClientSession,
} from '../crypto/index.js'
import {
  openRelayWebSocket,
  RelayTokenConfigError,
  relayUpgradeStatus,
  type RelayConnectionOptions,
} from '../transport/relay-socket.js'

type SaveHostResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'device_limit' | 'persist_failed' }
  | void

export interface ClientPairingOptions extends RelayConnectionOptions {
  readonly code: string
  readonly clientIdentity: RemoteClientIdentity
  readonly clientName: string
  readonly clientPlatform: RemoteClientPlatform
  readonly onStateChange: (state: RemoteClientPairingState) => void
  readonly onRelayControlError?: (error: RelayControlError | null) => void
  readonly onPaired: (host: RemoteAddedHost) => SaveHostResult | Promise<SaveHostResult>
}

export interface RemoteClientPairingSession {
  cancel(): void
  getState(): RemoteClientPairingState
}

export function startClientPairingWithHost(
  options: ClientPairingOptions,
): RemoteClientPairingSession {
  const { clientIdentity: identity, clientName, clientPlatform } = options
  const code = parsePairingCode(options.code)
  const validated = validateRemoteRelayUrl(options.relayUrl)
  if (!code || !validated.ok) throw new Error('Invalid pairing code or relay URL.')
  const relayOrigin = validated.value.relayOrigin
  const clientNonce = randomNonce32()
  let state: RemoteClientPairingState = { phase: 'connecting' }
  let finished = false
  let committing = false
  let receivedChallenge = false
  let spakeClient: Spake2ClientSession | undefined
  let pairingSlotId: string | undefined
  let pending:
    | {
        host: Omit<RemoteAddedHost, 'pairedAt'>
        transcriptHash: Uint8Array
        decisionKey: Uint8Array
      }
    | undefined
  let ws: WebSocket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const update = (next: RemoteClientPairingState) => {
    state = next
    options.onStateChange(next)
  }
  const finish = (next: RemoteClientPairingState) => {
    if (finished || committing) return
    finished = true
    clearTimeout(timer)
    spakeClient = undefined
    pending = undefined
    ws?.close()
    update(next)
  }
  const fail = (failureCode: RemotePairingFailureCode) => finish({ phase: 'failed', failureCode })
  const session: RemoteClientPairingSession = {
    cancel: () => finish({ phase: 'cancelled' }),
    getState: () => state,
  }
  try {
    ws = openRelayWebSocket(options)
  } catch (error) {
    // Let the owner install the session before publishing a terminal state.
    queueMicrotask(() => {
      if (finished) return
      if (error instanceof RelayTokenConfigError) options.onRelayControlError?.('unauthorized')
      fail('connection_failed')
    })
    return session
  }
  timer = setTimeout(() => fail('timeout'), REMOTE_PAIRING_TTL_MS)
  const clientFields = {
    clientDeviceId: identity.deviceId,
    clientName,
    clientPlatform,
    clientEd25519PublicKey: identity.ed25519PublicKey,
    clientX25519PublicKey: identity.x25519PublicKey,
    clientNonce,
  }
  const handle = async (text: string) => {
    if (finished) return
    const raw: unknown = JSON.parse(text)
    if (remoteRelayVersionMismatch(raw)) {
      options.onRelayControlError?.('incompatible_version')
      return fail('protocol_error')
    }
    const msg = remoteRelayServerMessageSchema.parse(raw)
    if (msg.type === 'relay.error') {
      if (msg.code === 'UNAUTHORIZED') options.onRelayControlError?.('unauthorized')
      if (msg.code === 'MONTHLY_LIMIT_EXCEEDED') options.onRelayControlError?.('monthly_limit')
      return fail(
        msg.code === 'PAIR_SLOT_NOT_FOUND'
          ? 'expired'
          : msg.code === 'UNAUTHORIZED'
            ? 'connection_failed'
            : 'rejected',
      )
    }
    if (msg.type === 'relay.challenge') {
      if (receivedChallenge || msg.relayOrigin !== relayOrigin) return fail('protocol_error')
      receivedChallenge = true
      options.onRelayControlError?.(null)
      pairingSlotId = await derivePairingSlotId(code.pairId)
      const share = await createSpake2ClientShare(code.pairPin, relayOrigin, pairingSlotId)
      if (finished) return
      spakeClient = share
      ws.send(
        JSON.stringify({
          type: 'relay.pair_join',
          pairingSlotId,
          payload: JSON.stringify({
            kind: 'pair.client_hello',
            version: REMOTE_PROTOCOL_VERSION,
            ...clientFields,
            clientSpake2Share: share.shareBase64Url,
          }),
        }),
      )
      return
    }
    if (msg.type !== 'relay.pair_relay' || !pairingSlotId || msg.pairingSlotId !== pairingSlotId)
      return fail('protocol_error')
    const inner = remotePairHandshakeMessageSchema.parse(JSON.parse(msg.payload))
    if (inner.kind === 'pair.host_hello' && spakeClient && !pending) {
      if (inner.hostDeviceId === identity.deviceId) return fail('self_pairing')
      if ((await deriveDeviceId(inner.hostEd25519PublicKey)) !== inner.hostDeviceId)
        return fail('signature_failed')
      if (finished || !spakeClient) return
      const exchanged = completeSpake2Client(spakeClient, inner.hostSpake2Share)
      const transcriptHash = await computePairingTranscriptHash({
        ...inner,
        relayOrigin,
        pairingSlotId,
        ...clientFields,
        clientSpake2Share: spakeClient.shareBase64Url,
        ...exchanged,
      })
      spakeClient = undefined
      const keys = await deriveSpake2Keys(transcriptHash, exchanged.sharedPointBytes)
      if (!(await verifySpake2Confirmation(keys.confirmKeyHost, transcriptHash, inner.hostConfirm)))
        return fail('invalid_code')
      if (
        !(await verifyTranscriptSignature(
          inner.hostEd25519PublicKey,
          'pact-pair-host-v1',
          transcriptHash,
          inner.hostSignature,
        ))
      )
        return fail('signature_failed')
      if (finished) return
      const [sasCode, clientConfirm, clientSignature] = await Promise.all([
        deriveBoundSasCode(keys.sasKey, transcriptHash),
        computeSpake2Confirmation(keys.confirmKeyClient, transcriptHash),
        signTranscript(identity, 'pact-pair-client-v1', transcriptHash),
      ])
      if (finished) return
      pending = {
        transcriptHash,
        decisionKey: keys.decisionKey,
        host: {
          hostId: inner.hostDeviceId,
          name: inner.hostName,
          platform: inner.hostPlatform,
          ed25519PublicKey: inner.hostEd25519PublicKey,
          x25519PublicKey: inner.hostX25519PublicKey,
        },
      }
      ws.send(
        JSON.stringify({
          type: 'relay.pair_relay',
          pairingSlotId,
          payload: JSON.stringify({
            kind: 'pair.client_auth',
            version: REMOTE_PROTOCOL_VERSION,
            clientSignature,
            clientConfirm,
          }),
        }),
      )
      update({
        phase: 'verify_sas',
        hostDeviceId: inner.hostDeviceId,
        hostName: inner.hostName,
        hostPlatform: inner.hostPlatform,
        sasCode,
      })
      return
    }
    if (inner.kind !== 'pair.decision' || !pending) return fail('protocol_error')
    const { host, decisionKey, transcriptHash } = pending
    const [mac, sig] = await Promise.all([
      verifyPairDecisionMac(decisionKey, transcriptHash, inner.approved, inner.decisionMac),
      verifyPairDecision(
        host.ed25519PublicKey,
        transcriptHash,
        inner.approved,
        inner.hostSignature,
      ),
    ])
    if (finished) return
    if (!mac || !sig) return fail('signature_failed')
    if (!inner.approved) return fail('mismatch')
    // Once persistence starts, only its result can determine the terminal state.
    committing = true
    clearTimeout(timer)
    let saved: SaveHostResult
    try {
      saved = await options.onPaired({ ...host, pairedAt: new Date().toISOString() })
    } catch {
      saved = { ok: false, reason: 'persist_failed' }
    } finally {
      committing = false
    }
    if (saved && !saved.ok)
      return fail(saved.reason === 'device_limit' ? 'device_limit' : 'rejected')
    finish({
      phase: 'completed',
      hostDeviceId: host.hostId,
      hostName: host.name,
      hostPlatform: host.platform,
    })
  }

  // A relay may close the pairing slot immediately after forwarding the signed decision.
  // Settle prior messages in wire order before interpreting that close.
  let chain = Promise.resolve()
  let messages = 0
  ws.addEventListener('message', (event) => {
    if (finished || committing) return
    const text: unknown = event.data
    if (++messages > 8 || typeof text !== 'string' || text.length > 32 * 1024)
      return fail('protocol_error')
    chain = chain.then(() => handle(text)).catch(() => fail('protocol_error'))
  })
  ws.addEventListener('error', (event) => {
    if (finished) return
    const status = relayUpgradeStatus(event, options.webSocketFactory)
    const failConnection = () => {
      if (finished) return
      if (status === 401) options.onRelayControlError?.('unauthorized')
      if (status === 503) options.onRelayControlError?.('monthly_limit')
      fail('connection_failed')
    }
    if (receivedChallenge) void chain.then(failConnection)
    else failConnection()
  })
  ws.addEventListener('close', (event) => {
    void chain.then(() => {
      if (finished) return
      if (!receivedChallenge) {
        if (event.code === 4002) options.onRelayControlError?.('incompatible_version')
        if (event.code === 4001) options.onRelayControlError?.('unauthorized')
      }
      if (event.code === 4029) options.onRelayControlError?.('monthly_limit')
      return fail(event.code === 4002 ? 'protocol_error' : 'relay_disconnected')
    })
  })
  update(state)
  return session
}
