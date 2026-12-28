import {
  remoteRelayVersionMismatch,
  remoteRelayServerMessageSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'

import {
  openRelayWebSocket,
  RelayTokenConfigError,
  relayUpgradeStatus,
  type RelayConnectionOptions,
} from '../transport/relay-socket.js'

const failures = {
  invalid_url: 'Invalid relay URL.',
  unauthorized: 'Relay authentication failed. Check the access token.',
  monthly_limit: 'Relay server reached its monthly bandwidth limit.',
  incompatible_version: 'Incompatible relay server version. Update Pact or your relay server.',
  origin_mismatch: 'Relay server reported a mismatched origin. Check RELAY_ORIGIN and URL.',
  timeout: 'Timed out connecting to relay server. Check URL, TLS certificate, and token.',
  connection_failed: 'Could not reach relay server. Check URL and access token.',
  protocol_error: 'Relay server returned an invalid handshake response.',
  cancelled: 'Relay verification cancelled.',
}

export type RelayProbeFailureCode = keyof typeof failures | 'unreachable'

export function relayProbeErrorMessageKey(code: RelayProbeFailureCode): string {
  switch (code) {
    case 'unauthorized':
    case 'incompatible_version':
    case 'timeout':
    case 'invalid_url':
    case 'monthly_limit':
      return `remote_control.relay.error.${code}`
    case 'origin_mismatch':
      return 'remote_control.relay.error.invalid_url'
    default:
      return 'remote_control.relay.error.connection_failed'
  }
}

export type RelayProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: keyof typeof failures; readonly message: string }
export function probeRelayConnection(
  options: RelayConnectionOptions & {
    readonly expectedOrigin?: string
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  },
): Promise<RelayProbeResult> {
  return new Promise((resolve) => {
    const { signal } = options
    const validated = validateRemoteRelayUrl(options.relayUrl)
    let ws: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const cancel = () => finish('cancelled')
    const finish = (code?: keyof typeof failures) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      resolve(code ? { ok: false, code, message: failures[code] } : { ok: true })
      ws?.close()
    }
    if (signal?.aborted) return cancel()
    if (!validated.ok) return finish('invalid_url')
    if (options.expectedOrigin && validated.value.relayOrigin !== options.expectedOrigin)
      return finish('origin_mismatch')
    try {
      ws = openRelayWebSocket(options)
    } catch (error) {
      return finish(error instanceof RelayTokenConfigError ? 'unauthorized' : 'connection_failed')
    }
    signal?.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => finish('timeout'), options.timeoutMs ?? 8000)
    ws.addEventListener('error', (event) => {
      const status = relayUpgradeStatus(event, options.webSocketFactory)
      finish(
        status === 401 ? 'unauthorized' : status === 503 ? 'monthly_limit' : 'connection_failed',
      )
    })
    ws.addEventListener('close', (event) =>
      finish(
        event.code === 4001
          ? 'unauthorized'
          : event.code === 4002
            ? 'incompatible_version'
            : event.code === 4029
              ? 'monthly_limit'
              : 'connection_failed',
      ),
    )
    ws.addEventListener('message', (event) => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 4096)
          return finish('protocol_error')
        const raw: unknown = JSON.parse(event.data)
        if (remoteRelayVersionMismatch(raw)) return finish('incompatible_version')
        const msg = remoteRelayServerMessageSchema.parse(raw)
        if (msg.type === 'relay.challenge')
          return finish(
            msg.relayOrigin === validated.value.relayOrigin ? undefined : 'origin_mismatch',
          )
        if (msg.type === 'relay.error' && msg.code === 'UNAUTHORIZED') return finish('unauthorized')
        if (msg.type === 'relay.error' && msg.code === 'MONTHLY_LIMIT_EXCEEDED')
          return finish('monthly_limit')
        finish('protocol_error')
      } catch {
        finish('protocol_error')
      }
    })
  })
}
