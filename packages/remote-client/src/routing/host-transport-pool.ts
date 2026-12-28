import type { RuntimePreparationInvalidatedEvent } from '@pact/contracts'

import type { RemoteClientTransport } from '../transport/remote-client-transport.js'

export const MAX_CONCURRENT_REMOTE_TRANSPORTS = 8

export interface HostTransportEntry {
  readonly hostId: string
  readonly transport: RemoteClientTransport
  connectionEpoch: number
  connecting?: Promise<boolean> | undefined
  pendingDeactivation?: Promise<void> | undefined
  lastUsedAt: number
  inFlightCount: number
  pendingStandbyReadinessInvalidation?:
    | RuntimePreparationInvalidatedEvent['agentId']
    | 'all'
    | undefined
}

export function oldestIdleStandby(
  entries: Iterable<HostTransportEntry>,
  activeHostId: string | null,
): HostTransportEntry | undefined {
  let oldest: HostTransportEntry | undefined
  for (const entry of entries) {
    if (
      entry.hostId === activeHostId ||
      entry.inFlightCount ||
      entry.connecting ||
      entry.transport.getState() === 'connecting' ||
      entry.pendingDeactivation
    )
      continue
    if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry
  }
  return oldest
}

export function waitForConnection(entry: HostTransportEntry): Promise<boolean> {
  if (!entry.connecting) {
    const connecting = entry.transport.waitUntilConnected(8_000).finally(() => {
      if (entry.connecting === connecting) entry.connecting = undefined
    })
    entry.connecting = connecting
  }
  return entry.connecting
}

export function recordStandbyReadinessInvalidation(
  entry: HostTransportEntry,
  agentId?: RuntimePreparationInvalidatedEvent['agentId'] | 'all',
): void {
  const pending = entry.pendingStandbyReadinessInvalidation
  const incoming = agentId ?? 'all'
  entry.pendingStandbyReadinessInvalidation =
    pending === undefined || pending === incoming ? incoming : 'all'
}
