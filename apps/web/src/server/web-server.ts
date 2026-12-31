import { randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import {
  HTML_SANDBOX_BOOTSTRAP_HTML,
  WEB_HTML_SANDBOX_CSP,
  WEB_HTML_SANDBOX_FRAME_URL,
} from '@pact/shared/html-sandbox-bootstrap'

import { isLoopbackHost, type WebServerConfig } from './config.js'
import { createPasswordVerifier, type PasswordVerifier } from './password.js'
import {
  extractClientIp,
  isLoopbackIp,
  LoginRateLimiter,
  normalizeIpAddress,
} from './rate-limit.js'
import { verifyCsrfToken, type WebAuthSession, WebSessionStore } from './session-store.js'
import { requestPath, serveStatic } from './static-files.js'

export interface PactWebServerHandle {
  readonly url: string
  readonly host: string
  readonly port: number
  close(): Promise<void>
}

const MAX_LOGIN_BYTES = 4096
const AUTH = '/api/auth/'
const HEALTH_BODY = JSON.stringify({ ok: true })
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']

function isDirectLoopback(req: IncomingMessage, remoteIp: string): boolean {
  if (!isLoopbackIp(remoteIp) || FORWARDING_HEADERS.some((key) => key in req.headers)) return false
  const hosts = req.headersDistinct.host
  if (hosts?.length !== 1) return false
  const match = /^(\[::1\]|[a-z0-9.]+)(?::(\d{1,5}))?$/u.exec(hosts[0]!.toLowerCase())
  if (!match || (match[2] && Number(match[2]) > 65535)) return false
  return match[1] === '[::1]' || isLoopbackHost(match[1]!)
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function readSingleIdentityHeader(rawHeaders: readonly string[], name: string): string | undefined {
  const key = name.toLowerCase()
  let identity: string | undefined
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() !== key) continue
    const value = rawHeaders[i + 1]
    if (
      identity !== undefined ||
      !value?.trim() ||
      value.includes(',') ||
      // oxlint-disable-next-line eslint/no-control-regex -- Reject ASCII controls, including tabs, before trimming.
      /[\x00-\x1f\x7f]/u.test(value)
    )
      return undefined
    identity = value.trim()
  }
  return identity
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const prefix = name + '='
  for (const part of req.headers.cookie?.split(';') ?? []) {
    const cookie = part.trim()
    if (cookie.startsWith(prefix)) return cookie.slice(prefix.length)
  }
  return undefined
}

function sessionResponse(session: WebAuthSession) {
  return {
    authenticated: true,
    authMode: 'password',
    csrfToken: session.csrfToken,
    temporaryDevice: session.temporaryDevice,
    expiresAt: session.expiresAt,
  }
}

async function readLogin(
  req: IncomingMessage,
): Promise<{ password: string; rememberDevice: boolean } | 400 | 413> {
  if (Number(req.headers['content-length']) > MAX_LOGIN_BYTES) return 413
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) return 400
    bytes += chunk.length
    if (bytes > MAX_LOGIN_BYTES) return 413
    chunks.push(chunk)
  }
  try {
    const body: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)),
    )
    if (
      !body ||
      typeof body !== 'object' ||
      !('password' in body) ||
      typeof body.password !== 'string'
    )
      return 400
    if ('rememberDevice' in body && typeof body.rememberDevice !== 'boolean') return 400
    return {
      password: body.password,
      rememberDevice: 'rememberDevice' in body && body.rememberDevice === true,
    }
  } catch {
    return 400
  }
}

export async function createPactWebServer(
  config: WebServerConfig,
  options: { readonly now?: () => number; readonly passwordVerifier?: PasswordVerifier } = {},
): Promise<PactWebServerHandle> {
  const { authMode, host, publicOrigin, trustedProxyIps, trustedProxyHeader } = config
  const now = options.now ?? Date.now
  const verifier =
    authMode === 'password'
      ? (options.passwordVerifier ?? createPasswordVerifier(config.passwordHash ?? ''))
      : undefined
  const sessions = new WebSessionStore(
    authMode === 'password'
      ? { sessionFile: config.sessionFile, passwordHash: config.passwordHash }
      : undefined,
  )
  await sessions.init(now())
  const limiter = new LoginRateLimiter()
  const boot = { csrfToken: randomBytes(32).toString('base64url') }
  const secure = publicOrigin?.startsWith('https://')
  const cookieName = secure ? '__Host-pact_session' : 'pact_session'
  const cookie = (value: string, maxAge?: number) =>
    cookieName +
    '=' +
    value +
    '; HttpOnly; ' +
    (secure ? 'Secure; ' : '') +
    'SameSite=Strict; Path=/' +
    (maxAge === undefined ? '' : '; Max-Age=' + String(maxAge))
  const allowedOrigins = new Set<string>()
  // Pin one canonical directory per server, retrying only failed resolutions.
  let staticRoot: Promise<string> | undefined

  const login = async (
    req: IncomingMessage,
    res: ServerResponse,
    remoteIp: string,
  ): Promise<void> => {
    if (!verifier) {
      res.writeHead(404).end()
      return
    }
    if (!/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) {
      res.writeHead(415).end()
      return
    }
    const clientIp = extractClientIp(req, trustedProxyIps, remoteIp)
    const input = await readLogin(req)
    if (res.destroyed) return
    if (typeof input === 'number') {
      if (input === 413) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      res.writeHead(input).end()
      return
    }
    const lease = limiter.tryAcquire(clientIp, now())
    if (!lease.allowed) {
      res.setHeader('Retry-After', lease.retryAfterSeconds)
      return json(res, 429, {
        ok: false,
        code: 'RATE_LIMITED',
        retryAfterSeconds: lease.retryAfterSeconds,
      })
    }
    let failed = false
    try {
      const { outcome } = await verifier.verify(input.password)
      failed = outcome === 'invalid'
      if (outcome === 'busy' || outcome === 'timeout') {
        res.setHeader('Retry-After', 2)
        return json(res, 503, { ok: false, code: 'AUTH_BUSY' })
      }
      if (outcome !== 'valid') {
        return json(res, 401, { ok: false, code: 'INVALID_CREDENTIALS' })
      }
    } finally {
      lease.release(failed, now())
    }
    if (res.destroyed) return
    const session = await sessions.issueSession({
      rememberDevice: input.rememberDevice,
      now: now(),
    })
    res.setHeader('Set-Cookie', cookie(session.sessionId, session.cookieMaxAgeSeconds))
    json(res, 200, sessionResponse(session))
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    const remoteIp = normalizeIpAddress(req.socket.remoteAddress)
    if (authMode === 'local-only' && !isDirectLoopback(req, remoteIp)) {
      res.writeHead(403).end()
      return
    }
    const path = requestPath(req.url)
    if (!path) {
      res.writeHead(400).end()
      return
    }
    if (path === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }).end()
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(HEALTH_BODY),
      })
      res.end(req.method === 'HEAD' ? undefined : HEALTH_BODY)
      return
    }
    if (req.method === 'POST' && path.startsWith(AUTH)) {
      if (!req.headers.origin || !allowedOrigins.has(req.headers.origin)) {
        res.writeHead(403).end()
        return
      }
    }
    if (path === AUTH + 'login') {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end()
        return
      }
      return login(req, res, remoteIp)
    }

    if (path.startsWith(AUTH) || path === WEB_HTML_SANDBOX_FRAME_URL) {
      const isSession = path === AUTH + 'session'
      const isFrame = path === WEB_HTML_SANDBOX_FRAME_URL
      if (!isSession && !isFrame && path !== AUTH + 'activity' && path !== AUTH + 'logout') {
        res.writeHead(404).end()
        return
      }
      const method = isSession || isFrame ? 'GET' : 'POST'
      if (req.method !== method) {
        res.writeHead(405, { Allow: method }).end()
        return
      }
      const timestamp = now()
      const session =
        authMode === 'password'
          ? sessions.readSession(readCookie(req, cookieName), timestamp)
          : undefined
      const authenticated =
        authMode === 'local-only' ||
        Boolean(session) ||
        (authMode === 'trusted-proxy' &&
          trustedProxyIps.has(remoteIp) &&
          trustedProxyHeader !== undefined &&
          readSingleIdentityHeader(req.rawHeaders, trustedProxyHeader) !== undefined)
      if (!authenticated) {
        // Logout treats 401 as revoked. A concurrent or retried logout must also
        // wait for a pending deletion to reach disk before confirming that.
        if (path === AUTH + 'logout' && authMode === 'password' && readCookie(req, cookieName)) {
          await sessions.flush()
        }
        return json(res, 401, { authenticated: false, authMode })
      }
      if (isFrame) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': WEB_HTML_SANDBOX_CSP,
          'Connection-Allowlist': '()',
          'Cross-Origin-Resource-Policy': 'same-origin',
        })
        res.end(HTML_SANDBOX_BOOTSTRAP_HTML)
        return
      }
      if (isSession) {
        return json(
          res,
          200,
          session
            ? sessionResponse(session)
            : { authenticated: true, authMode, csrfToken: boot.csrfToken, temporaryDevice: false },
        )
      }
      const csrf = req.headers['x-pact-csrf']
      if (typeof csrf !== 'string' || !verifyCsrfToken(session ?? boot, csrf)) {
        res.writeHead(403).end()
        return
      }
      if (path === AUTH + 'activity') {
        const updated = session ? sessions.touchSession(session.sessionId, timestamp) : undefined
        return json(res, 200, { ok: true, expiresAt: updated?.expiresAt })
      }
      if (session && sessions.deleteSession(session.sessionId) && !session.temporaryDevice) {
        await sessions.flush()
      }
      res.setHeader('Set-Cookie', cookie('', 0))
      return json(res, 200, { ok: true })
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    if (
      path === '/api' ||
      path.startsWith('/api/') ||
      path === '/__pact_sandbox' ||
      path.startsWith('/__pact_sandbox/')
    ) {
      res.writeHead(404).end()
      return
    }
    staticRoot ??= realpath(config.staticDir).catch((error: unknown) => {
      staticRoot = undefined
      throw error
    })
    await serveStatic(req, res, staticRoot, path)
  }

  const server = createServer(
    { headersTimeout: 10_000, requestTimeout: 15_000, keepAliveTimeout: 5000 },
    (req, res) => {
      void handle(req, res).catch(() => {
        if (res.headersSent) res.destroy()
        else res.writeHead(500).end()
      })
    },
  )
  server.maxConnections = 512
  server.setTimeout(30_000)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not resolve listening port.')
  const port = address.port
  const origin = (name: string) =>
    new URL('http://' + (name.includes(':') ? '[' + name + ']' : name) + ':' + String(port)).origin
  if (publicOrigin) allowedOrigins.add(publicOrigin)
  else for (const name of ['127.0.0.1', 'localhost', '::1']) allowedOrigins.add(origin(name))
  let closing: Promise<void> | undefined
  return {
    host,
    port,
    url: origin(host),
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => server.closeAllConnections(), 2000)
        timer.unref()
        server.close((error) => {
          clearTimeout(timer)
          if (error) reject(error)
          else resolve(sessions.drain())
        })
      })
      return closing
    },
  }
}
