import { basename, dirname, resolve } from 'node:path'

import { parseScryptPasswordHash } from './password.js'
import { normalizeIpAddress } from './rate-limit.js'

export type WebAuthMode = 'password' | 'trusted-proxy' | 'local-only'

export interface WebServerConfigInput {
  readonly host: string
  readonly port: number
  readonly staticDir: string
  readonly authMode: WebAuthMode
  readonly publicOrigin?: string | undefined
  readonly passwordHash?: string | undefined
  readonly sessionFile?: string | undefined
  readonly trustedProxyIps?: string | readonly string[] | ReadonlySet<string> | undefined
  readonly trustedProxyHeader?: string | undefined
}

export interface WebServerConfig extends WebServerConfigInput {
  readonly trustedProxyIps: ReadonlySet<string>
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

function parseOrigin(value: string | undefined): string | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  const url = URL.parse(raw)
  // Validate the raw authority too, before URL normalization can discard a path.
  if (!url || !/^https?:\/\/[^\s/?#@\\]+\/?$/iu.test(raw) || url.port === '0') {
    throw new Error('PACT_WEB_PUBLIC_ORIGIN must be a bare HTTP or HTTPS origin.')
  }
  if (
    url.protocol === 'http:' &&
    url.hostname !== '[::1]' &&
    !isLoopbackHost(url.hostname.toLowerCase())
  ) {
    throw new Error('PACT_WEB_PUBLIC_ORIGIN must use HTTPS for non-loopback hosts.')
  }
  return url.origin
}

function proxyAddresses(input: WebServerConfigInput['trustedProxyIps']): Set<string> {
  const addresses = new Set<string>()
  if (input === undefined || (typeof input === 'string' && !input.trim())) return addresses
  for (const entry of typeof input === 'string' ? input.split(',') : input) {
    const ip = normalizeIpAddress(entry)
    if (!ip) throw new Error('Invalid address in PACT_WEB_TRUSTED_PROXY_IPS.')
    addresses.add(ip)
  }
  return addresses
}

export function resolveWebServerConfig(
  env: NodeJS.ProcessEnv,
  overrides: Partial<WebServerConfigInput> = {},
): WebServerConfig {
  const host = (overrides.host ?? env.PACT_WEB_HOST ?? '127.0.0.1').trim().toLowerCase()
  if (!host) throw new Error('PACT_WEB_HOST cannot be empty.')
  const rawPort = env.PACT_WEB_PORT?.trim() ?? '8790'
  const port = overrides.port ?? (/^\d+$/u.test(rawPort) ? Number(rawPort) : NaN)
  if (!Number.isInteger(port) || port < (overrides.port === undefined ? 1 : 0) || port > 65535) {
    throw new Error('PACT_WEB_PORT must be an integer from 1 to 65535.')
  }
  const authMode = overrides.authMode ?? env.PACT_WEB_AUTH_MODE ?? 'password'
  if (authMode !== 'password' && authMode !== 'trusted-proxy' && authMode !== 'local-only') {
    throw new Error('Invalid PACT_WEB_AUTH_MODE.')
  }
  if (authMode === 'local-only' && !isLoopbackHost(host)) {
    throw new Error('Local-only mode requires a loopback PACT_WEB_HOST.')
  }
  const publicOrigin = parseOrigin(overrides.publicOrigin ?? env.PACT_WEB_PUBLIC_ORIGIN)
  if (authMode === 'local-only' && publicOrigin) {
    const { hostname } = new URL(publicOrigin)
    if (hostname !== '[::1]' && !isLoopbackHost(hostname)) {
      throw new Error('Local-only mode requires a loopback PACT_WEB_PUBLIC_ORIGIN.')
    }
  }
  if (!publicOrigin && (!isLoopbackHost(host) || authMode === 'trusted-proxy')) {
    throw new Error('PACT_WEB_PUBLIC_ORIGIN is required for this configuration.')
  }
  const passwordHash =
    authMode === 'password' ? (overrides.passwordHash ?? env.PACT_WEB_PASSWORD_HASH) : undefined
  if (authMode === 'password') {
    if (!passwordHash) throw new Error('PACT_WEB_PASSWORD_HASH is required in password mode.')
    parseScryptPasswordHash(passwordHash)
  }
  const rawSessionFile = overrides.sessionFile ?? env.PACT_WEB_SESSION_FILE
  const sessionFile =
    authMode === 'password' && rawSessionFile?.trim() ? resolve(rawSessionFile.trim()) : undefined
  const trustedProxyIps = proxyAddresses(
    overrides.trustedProxyIps ?? env.PACT_WEB_TRUSTED_PROXY_IPS,
  )
  const header = overrides.trustedProxyHeader ?? env.PACT_WEB_TRUSTED_PROXY_HEADER
  if (authMode === 'trusted-proxy') {
    if (!trustedProxyIps.size) throw new Error('PACT_WEB_TRUSTED_PROXY_IPS is required.')
    if (!header || !/^[A-Za-z0-9-]+$/u.test(header)) {
      throw new Error('A valid PACT_WEB_TRUSTED_PROXY_HEADER is required.')
    }
  }
  const dir = overrides.staticDir ?? env.PACT_WEB_STATIC_DIR
  const serverDir = import.meta.dirname
  const bundled = basename(serverDir) === 'server' && basename(dirname(serverDir)) === 'dist'
  const staticDir = dir?.trim()
    ? resolve(dir)
    : resolve(serverDir, bundled ? '../client' : '../../dist/client')
  return {
    host,
    port,
    authMode,
    publicOrigin,
    staticDir,
    passwordHash,
    sessionFile,
    trustedProxyIps,
    trustedProxyHeader: header?.toLowerCase(),
  }
}
