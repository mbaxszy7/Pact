import { createRemoteRelayServer, parseAllowedWebOrigins, parseByteLimit } from '#relay-server'

function parseAllowedHostIds(raw: string | undefined): Set<string> | undefined {
  if (!raw) return undefined
  const ids = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  return ids.length > 0 ? new Set(ids) : undefined
}

async function main(): Promise<void> {
  const host = process.env.HOST?.trim() || '127.0.0.1'
  const port = Number(process.env.PORT ?? '8787')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${String(process.env.PORT)}`)
  }
  const relayOrigin = process.env.RELAY_ORIGIN?.trim() || undefined
  const relayToken = process.env.PACT_RELAY_TOKEN?.trim() || undefined
  const allowedWebOrigins = parseAllowedWebOrigins(process.env.PACT_RELAY_ALLOWED_WEB_ORIGINS)
  const allowedHostIds = parseAllowedHostIds(process.env.PACT_ALLOWED_HOST_IDS)
  const maxMonthlyBytes = parseByteLimit(process.env.PACT_RELAY_MAX_MONTHLY_BYTES)
  const usageStateFile = process.env.PACT_RELAY_USAGE_STATE_FILE?.trim() || undefined
  const trustProxy = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true'

  const handle = await createRemoteRelayServer({
    host,
    port,
    relayOrigin,
    relayToken,
    allowedWebOrigins,
    allowedHostIds,
    maxMonthlyBytes,
    usageStateFile,
    trustProxy,
  })

  console.log(
    `[pact-relay] listening on ${handle.host}:${String(handle.port)} (token=${relayToken ? 'required' : 'open'}, allowedHosts=${allowedHostIds ? String(allowedHostIds.size) : 'any'}, monthlyCap=${maxMonthlyBytes ? String(maxMonthlyBytes) : 'unlimited'})`,
  )

  const shutdown = (signal: string): void => {
    console.log(`[pact-relay] received ${signal}, shutting down...`)
    void handle.close().then(
      () => process.exit(0),
      () => {
        console.error(
          '[pact-relay] shutdown failed while closing relay or persisting monthly usage.',
        )
        process.exit(1)
      },
    )
  }
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
}

void main().catch((error: unknown) => {
  console.error('[pact-relay] fatal startup error:', error)
  process.exit(1)
})
