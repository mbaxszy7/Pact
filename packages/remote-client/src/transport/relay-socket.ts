import {
  RELAY_BROWSER_AUTH_SUBPROTOCOL,
  REMOTE_RELAY_WIRE_VERSION,
  remoteRelayClientAuthMessageSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'

export type RelayAuthMode = 'header' | 'first-frame'

export class RelayTokenConfigError extends Error {}
export interface RelayWebSocketFactory {
  (
    url: string,
    options: { readonly protocols?: string[]; readonly headers?: Record<string, string> },
  ): WebSocket
  upgradeStatus?(event: Event): number | undefined
}

export interface RelayConnectionOptions {
  readonly relayUrl: string
  readonly relayToken?: string | undefined
  readonly authMode?: RelayAuthMode | undefined
  readonly webSocketFactory?: RelayWebSocketFactory | undefined
}

const createSocket: RelayWebSocketFactory = (url, options) => {
  if (options.protocols) return new WebSocket(url, options.protocols)
  if (!options.headers) return new WebSocket(url)
  // The WebSocket implementation on desktop supports headers in its second argument.
  return Reflect.construct(globalThis.WebSocket, [url, { headers: options.headers }])
}

export function openRelayWebSocket(options: RelayConnectionOptions): WebSocket {
  const {
    relayUrl,
    relayToken,
    authMode = 'first-frame',
    webSocketFactory = createSocket,
  } = options
  const validated = validateRemoteRelayUrl(relayUrl)
  if (!validated.ok) throw new Error('Invalid relay URL.')
  if (authMode === 'header') {
    const ws = webSocketFactory(
      validated.value.normalizedUrl,
      relayToken ? { headers: { Authorization: 'Bearer ' + relayToken } } : {},
    )
    ws.binaryType = 'arraybuffer'
    return ws
  }
  const auth = remoteRelayClientAuthMessageSchema.safeParse({
    type: 'relay.auth',
    version: REMOTE_RELAY_WIRE_VERSION,
    token: relayToken ?? '',
  })
  if (!auth.success) throw new RelayTokenConfigError('Invalid relay token configuration.')
  const ws = webSocketFactory(validated.value.normalizedUrl, {
    protocols: [RELAY_BROWSER_AUTH_SUBPROTOCOL],
  })
  ws.binaryType = 'arraybuffer'
  ws.addEventListener(
    'open',
    () => {
      if (ws.protocol !== RELAY_BROWSER_AUTH_SUBPROTOCOL) {
        ws.close(4002, 'Relay did not negotiate browser authentication')
        return
      }
      try {
        ws.send(JSON.stringify(auth.data))
      } catch {
        ws.close()
      }
    },
    { once: true },
  )
  return ws
}

export function relayUpgradeStatus(
  event: Event,
  factory?: RelayWebSocketFactory,
): number | undefined {
  const reported = factory?.upgradeStatus?.(event)
  if (reported !== undefined) return reported
  const cause: unknown = Reflect.get(event, 'error')
  for (const item of [event, cause]) {
    if (!item || typeof item !== 'object') continue
    const status: unknown = Reflect.get(item, 'statusCode') ?? Reflect.get(item, 'status')
    if (typeof status === 'number') return status
    const msg: unknown = Reflect.get(item, 'message')
    if (typeof msg === 'string') {
      const match = /\b(401|503)\b/u.exec(msg)
      if (match) return Number(match[1])
    }
  }
  return undefined
}
