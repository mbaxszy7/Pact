import { createRemoteRelayServer, parseAllowedWebOrigins, parseByteLimit } from '#relay-server'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function isLoopbackBindHost(host: string): boolean {
  return ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host.trim().toLowerCase())
}

export function validateRelayCliBindPolicy(input: {
  readonly host: string
  readonly relayToken: string | undefined
  readonly allowOpenEnv: string | undefined
}): void {
  if (isLoopbackBindHost(input.host) || input.relayToken) return
  const allowOpen = input.allowOpenEnv?.trim().toLowerCase()
  if (allowOpen !== '1' && allowOpen !== 'true') {
    throw new Error(
      'Refusing to bind unauthenticated relay to non-loopback HOST without PACT_RELAY_TOKEN (set PACT_RELAY_ALLOW_OPEN=true to override).',
    )
  }
}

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
  validateRelayCliBindPolicy({ host, relayToken, allowOpenEnv: process.env.PACT_RELAY_ALLOW_OPEN })
  const allowedWebOrigins = parseAllowedWebOrigins(process.env.PACT_RELAY_ALLOWED_WEB_ORIGINS)
  const allowedHostIds = parseAllowedHostIds(process.env.PACT_ALLOWED_HOST_IDS)
  const maxMonthlyBytes = parseByteLimit(process.env.PACT_RELAY_MAX_MONTHLY_BYTES)
  const usageStateFile = process.env.PACT_RELAY_USAGE_STATE_FILE?.trim() || undefined
  const trustProxy = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true'

  const handle = await createRemoteRelayServer({
    host: host === '[::1]' ? '::1' : host,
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

function isDirectExecution(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  const modulePath = fileURLToPath(import.meta.url)
  if (resolve(entry) === modulePath) return true
  try {
    return realpathSync(entry) === modulePath
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  void main().catch((error: unknown) => {
    console.error('[pact-relay] fatal startup error:', error)
    process.exit(1)
  })
}
