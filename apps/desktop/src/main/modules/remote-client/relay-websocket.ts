import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'

import type { RelayWebSocketFactory } from '@pact/remote-client'

// Node's WebSocket error event hides the upgrade status. Observe only the numeric
// status in this upgrade's async context, without retaining requests or headers.
const upgradeScope = new AsyncLocalStorage<symbol>()
const responses = channel('undici:request:headers')
const statusByError = new WeakMap<Event, number>()

const connect: RelayWebSocketFactory = (url, options) => {
  const scope = Symbol()
  let status: number | undefined
  const onResponse = (message: unknown) => {
    if (
      upgradeScope.getStore() !== scope ||
      !message ||
      typeof message !== 'object' ||
      !('response' in message)
    )
      return
    const response = message.response
    if (
      response &&
      typeof response === 'object' &&
      'statusCode' in response &&
      typeof response.statusCode === 'number'
    )
      status = response.statusCode
  }
  responses.subscribe(onResponse)
  try {
    const socket = upgradeScope.run(scope, (): WebSocket =>
      options.headers
        ? Reflect.construct(globalThis.WebSocket, [url, { headers: options.headers }])
        : new WebSocket(url, options.protocols),
    )
    const release = (event: Event) => {
      responses.unsubscribe(onResponse)
      socket.removeEventListener('error', release)
      socket.removeEventListener('close', release)
      socket.removeEventListener('open', release)
      if (event.type === 'error' && status !== undefined) statusByError.set(event, status)
    }
    socket.addEventListener('open', release)
    socket.addEventListener('error', release)
    socket.addEventListener('close', release)
    return socket
  } catch (error) {
    responses.unsubscribe(onResponse)
    throw error
  }
}
export const desktopRelayWebSocket: RelayWebSocketFactory = Object.assign(connect, {
  upgradeStatus: (event: Event) => statusByError.get(event),
})
