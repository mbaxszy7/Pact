import { spawn } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'

import {
  HTML_SANDBOX_BOOTSTRAP_HTML,
  WEB_HTML_SANDBOX_CSP,
  WEB_HTML_SANDBOX_FRAME_URL,
} from '@pact/shared/html-sandbox-bootstrap'

import { stampPactServiceWorker } from '../../vite.config.js'
import {
  createPactWebServer,
  createPasswordVerifier,
  extractClientIp,
  hashWebPassword,
  LoginRateLimiter,
  MAX_SESSION_FILE_BYTES,
  MAX_SESSIONS,
  normalizeIpAddress,
  parseScryptPasswordHash,
  resolveWebServerConfig,
  WebSessionStore,
  type PactWebServerHandle,
} from './index.js'

const CLI_BUNDLE = resolve(import.meta.dirname, '../../dist/server/cli.js')

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodeRgbaPng(buf: Buffer): { width: number; height: number; pixels: Uint8Array } {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature')
  }
  let width = 0
  let height = 0
  let sawIhdr = false
  const idatChunks: Buffer[] = []
  let offset = 8
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === 'IHDR') {
      sawIhdr = true
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      if (data[8] !== 8 || data[9] !== 6 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error(
          `Expected 8-bit non-interlaced RGBA PNG, got bitDepth=${String(data[8])} colorType=${String(data[9])} compression=${String(data[10])} filter=${String(data[11])} interlace=${String(data[12])}`,
        )
      }
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (!sawIhdr || width === 0 || height === 0) {
    throw new Error('Missing or empty PNG IHDR chunk')
  }
  const raw = inflateSync(Buffer.concat(idatChunks))
  const rowBytes = width * 4
  const stride = rowBytes + 1
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[y * stride]
    const rowStart = y * rowBytes
    const prevRowStart = (y - 1) * rowBytes
    for (let i = 0; i < rowBytes; i += 1) {
      const rawByte = raw[y * stride + 1 + i]!
      const left = i >= 4 ? pixels[rowStart + i - 4]! : 0
      const up = y > 0 ? pixels[prevRowStart + i]! : 0
      const upLeft = y > 0 && i >= 4 ? pixels[prevRowStart + i - 4]! : 0
      let value = rawByte
      if (filterType === 1) value = (rawByte + left) & 0xff
      else if (filterType === 2) value = (rawByte + up) & 0xff
      else if (filterType === 3) value = (rawByte + ((left + up) >> 1)) & 0xff
      else if (filterType === 4) value = (rawByte + paethPredictor(left, up, upLeft)) & 0xff
      else if (filterType !== 0)
        throw new Error(`Unsupported PNG filter type: ${String(filterType)}`)
      pixels[rowStart + i] = value
    }
  }
  return { width, height, pixels }
}

function pixelAt(
  png: { width: number; pixels: Uint8Array },
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * png.width + x) * 4
  return [png.pixels[idx]!, png.pixels[idx + 1]!, png.pixels[idx + 2]!, png.pixels[idx + 3]!]
}

function hasExpectedPactStrokes(png: {
  width: number
  height: number
  pixels: Uint8Array
}): boolean {
  let hasIceStroke = false
  let hasMintStroke = false
  for (let i = 0; i < png.pixels.length; i += 4) {
    const r = png.pixels[i]!
    const g = png.pixels[i + 1]!
    const b = png.pixels[i + 2]!
    const a = png.pixels[i + 3]!
    if (a === 255 && r === 235 && g === 245 && b === 255) hasIceStroke = true
    if (a === 255 && r === 169 && g === 223 && b === 195) hasMintStroke = true
  }
  return hasIceStroke && hasMintStroke
}

function extractSwBuildVersion(stamped: string): string {
  const match = /const BUILD_VERSION = '([0-9a-f]{12})'/u.exec(stamped)
  if (!match) throw new Error(`Missing 12-hex BUILD_VERSION in stamped sw.js: ${stamped}`)
  return match[1]!
}

const activeServers: PactWebServerHandle[] = []
const tempDirs: string[] = []

async function makeTempStaticDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-web-static-'))
  tempDirs.push(dir)
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><body>Pact Web</body></html>')
  await writeFile(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {});')
  await writeFile(join(dir, 'manifest.webmanifest'), '{"name":"Pact Web"}')
  await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log("pact");')
  await writeFile(join(dir, '.secret'), 'top-secret')
  return dir
}

function rawRequest(
  port: number,
  options: {
    method: string
    path: string
    headers?: Record<string, string | string[]>
  },
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolveResponse({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function rawGetStatus(port: number, path: string): Promise<number> {
  return rawRequest(port, { method: 'GET', path }).then((res) => res.status)
}

function cookiePair(setCookie: string | null): string {
  if (!setCookie) return ''
  return setCookie.split(';', 1)[0] ?? ''
}

function runCli(
  args: readonly string[],
  options: { stdin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_BUNDLE, ...args], {
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolvePromise({ code, stdout, stderr })
    })
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin)
    } else {
      child.stdin.end()
    }
  })
}

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map((server) => server.close()))
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function mockRequest(
  remoteAddress: string,
  headers: IncomingMessage['headers'],
): Pick<IncomingMessage, 'socket' | 'headers'> {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress })
  return { socket, headers }
}

async function readJsonRecord(res: Response): Promise<Record<string, unknown>> {
  const data: unknown = await res.json()
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Expected JSON object response')
  }
  return Object.fromEntries(Object.entries(data))
}

describe('@pact/web server config & primitives', () => {
  it('fails closed in password mode without PACT_WEB_PASSWORD_HASH even on 127.0.0.1', () => {
    expect(() => resolveWebServerConfig({ PACT_WEB_HOST: '127.0.0.1' })).toThrow(
      /PACT_WEB_PASSWORD_HASH/u,
    )
    expect(() =>
      resolveWebServerConfig({
        PACT_WEB_HOST: '127.0.0.1',
        PACT_WEB_PASSWORD_HASH: ['scrypt', '16384', '8', '1', 'bad', 'hash'].join('$'),
      }),
    ).toThrow(/Invalid PACT_WEB_PASSWORD_HASH/u)
  })

  it('requires PACT_WEB_PUBLIC_ORIGIN on non-loopback hosts and rejects local-only on 0.0.0.0', async () => {
    const hash = await hashWebPassword('correct-horse-battery-staple')
    expect(() =>
      resolveWebServerConfig({
        PACT_WEB_HOST: '0.0.0.0',
        PACT_WEB_PASSWORD_HASH: hash,
      }),
    ).toThrow(/PACT_WEB_PUBLIC_ORIGIN/u)

    expect(() =>
      resolveWebServerConfig({
        PACT_WEB_HOST: '0.0.0.0',
        PACT_WEB_AUTH_MODE: 'local-only',
      }),
    ).toThrow(/loopback/u)

    expect(() =>
      resolveWebServerConfig({
        PACT_WEB_HOST: '127.0.0.1',
        PACT_WEB_AUTH_MODE: 'trusted-proxy',
        PACT_WEB_PUBLIC_ORIGIN: 'https://pact.example.com',
      }),
    ).toThrow(/PACT_WEB_TRUSTED_PROXY_IPS/u)

    const validProxy = resolveWebServerConfig({
      PACT_WEB_HOST: '127.0.0.1',
      PACT_WEB_AUTH_MODE: 'trusted-proxy',
      PACT_WEB_PUBLIC_ORIGIN: 'https://pact.example.com/',
      PACT_WEB_TRUSTED_PROXY_IPS: '::ffff:127.0.0.1, 10.0.0.2',
      PACT_WEB_TRUSTED_PROXY_HEADER: 'X-Forwarded-User',
    })
    expect(validProxy.publicOrigin).toBe('https://pact.example.com')
    expect(validProxy.trustedProxyIps.has('127.0.0.1')).toBe(true)
    expect(validProxy.trustedProxyIps.has('10.0.0.2')).toBe(true)
    expect(validProxy.trustedProxyHeader).toBe('x-forwarded-user')
  })

  it('hashes and verifies passwords with bounded concurrency, queue cap, and overlong rejection', async () => {
    const hash = await hashWebPassword('my-secret-pass')
    expect(parseScryptPasswordHash(hash).salt.length).toBe(16)
    expect(parseScryptPasswordHash(hash).key.length).toBe(32)
    await expect(hashWebPassword('')).rejects.toThrow(/1 to 256/u)
    await expect(hashWebPassword('a'.repeat(257))).rejects.toThrow(/1 to 256/u)

    const realVerifier = createPasswordVerifier(hash)
    expect(await realVerifier.verify('my-secret-pass')).toEqual({ outcome: 'valid' })
    expect(await realVerifier.verify('wrong-pass')).toEqual({ outcome: 'invalid' })
    expect(await realVerifier.verify('a'.repeat(300))).toEqual({ outcome: 'invalid' })

    // Verify bounded concurrency=2, queueLimit=2 -> 5th call immediately returns busy,
    // and timed-out active slot stays held until the underlying scrypt callback settles.
    const callbacks: Array<() => void> = []
    let started = 0
    const fakeKey = parseScryptPasswordHash(hash).key
    const slowVerifier = createPasswordVerifier(hash, {
      maxConcurrency: 2,
      queueLimit: 2,
      deadlineMs: 60,
      scryptFn: (_pw, _salt, _len, _opts, cb) => {
        started += 1
        callbacks.push(() => cb(null, fakeKey))
      },
    })
    const p1 = slowVerifier.verify('my-secret-pass')
    const p2 = slowVerifier.verify('my-secret-pass')
    const p3 = slowVerifier.verify('my-secret-pass')
    const p4 = slowVerifier.verify('my-secret-pass')
    const p5 = slowVerifier.verify('my-secret-pass')

    expect(await p5).toEqual({ outcome: 'busy' })
    expect(started).toBe(2)

    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4])
    expect([r1, r2, r3, r4]).toEqual([
      { outcome: 'timeout' },
      { outcome: 'timeout' },
      { outcome: 'timeout' },
      { outcome: 'timeout' },
    ])

    // Even after p1 and p2 timed out, their 2 physical slots are still occupied until callbacks finish!
    const p6 = slowVerifier.verify('my-secret-pass')
    expect(started).toBe(2)
    while (callbacks.length > 0) callbacks.shift()?.()
    // Now slot freed, p6 starts and completes when we flush its callback.
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toBe(3)
    while (callbacks.length > 0) callbacks.shift()?.()
    expect(await p6).toEqual({ outcome: 'valid' })
  })

  it('enforces 3-tier rate limits and ignores spoofed X-Forwarded-For from untrusted peers', () => {
    const trusted = new Set(['10.0.0.1'])
    expect(
      extractClientIp(
        mockRequest('::ffff:192.0.2.5', { 'x-forwarded-for': '203.0.113.9' }),
        trusted,
      ),
    ).toBe('192.0.2.5')
    expect(
      extractClientIp(
        mockRequest('::ffff:10.0.0.1', { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' }),
        trusted,
      ),
    ).toBe('198.51.100.7')
    expect(normalizeIpAddress('[::1]')).toBe('::1')

    const limiter = new LoginRateLimiter()
    const t0 = 1_000_000
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.checkAllowed('203.0.113.10', t0)).toEqual({ allowed: true })
      limiter.recordFailure('203.0.113.10', t0 + i * 1000)
    }
    const ipBlocked = limiter.checkAllowed('203.0.113.10', t0 + 10_000)
    expect(ipBlocked).toEqual({ allowed: false, retryAfterSeconds: expect.any(Number) })
    expect('retryAfterSeconds' in ipBlocked ? ipBlocked.retryAfterSeconds : 0).toBeGreaterThan(800)

    // Subnet /24 limit (15 failures across different IPs in 203.0.113.0/24).
    for (let i = 0; i < 10; i += 1) {
      limiter.recordFailure(`203.0.113.${20 + i}`, t0 + 10_000)
    }
    expect(limiter.checkAllowed('203.0.113.99', t0 + 10_000).allowed).toBe(false)

    // Global limit (40 failures across distinct subnets).
    for (let i = 0; i < 25; i += 1) {
      limiter.recordFailure(`198.51.${i}.1`, t0 + 10_000)
    }
    expect(limiter.checkAllowed('192.0.2.77', t0 + 10_000).allowed).toBe(false)

    // IPv6 /64 subnet limit (15 failures across distinct hosts in 2001:db8:abcd:1::/64).
    const v6Limiter = new LoginRateLimiter()
    for (let i = 1; i <= 15; i += 1) {
      v6Limiter.recordFailure(`2001:db8:abcd:1::${i.toString(16)}`, t0)
    }
    expect(v6Limiter.checkAllowed('2001:db8:abcd:1::ffff', t0 + 1000).allowed).toBe(false)
    expect(v6Limiter.checkAllowed('2001:db8:abcd:2::1', t0 + 1000).allowed).toBe(true)
  })

  it('evicts oldest-active session above MAX_SESSIONS and never touches lastActivityAt on readSession', () => {
    const store = new WebSessionStore()
    const t0 = 10_000_000
    const created = []
    for (let i = 0; i < MAX_SESSIONS; i += 1) {
      created.push(store.createSession({ rememberDevice: true, now: t0 + i * 1000 }))
    }
    // Touch the oldest session so created[1] becomes the least recently active.
    store.touchSession(created[0]!.sessionId, t0 + 100_000)
    const extra = store.createSession({ rememberDevice: false, now: t0 + 101_000 })
    expect(store.readSession(created[0]!.sessionId, t0 + 101_000)).toBeDefined()
    expect(store.readSession(created[1]!.sessionId, t0 + 101_000)).toBeUndefined()
    expect(store.readSession(extra.sessionId, t0 + 101_000)).toBeDefined()

    // Polling readSession before 2h idle expiry MUST NOT extend idle TTL.
    const halfIdle = t0 + 101_000 + 60 * 60_000
    expect(store.readSession(extra.sessionId, halfIdle)?.lastActivityAt).toBe(t0 + 101_000)
    const afterIdle = t0 + 101_000 + 2 * 60 * 60_000
    expect(store.readSession(extra.sessionId, afterIdle)).toBeUndefined()
  })

  it('persists 7-day trusted sessions with hashed IDs, CSRF continuity, durable logout/eviction/rotation, temporary isolation, and fail-closed recovery (R01-R05)', async () => {
    const staticDir = await makeTempStaticDir()
    const stateDir = await mkdtemp(join(tmpdir(), 'pact-web-state-'))
    tempDirs.push(stateDir)
    const sessionFile = join(stateDir, 'sessions.json')

    const hashA = await hashWebPassword('persist-pass-a')
    const hashB = await hashWebPassword('persist-pass-b')
    let clock = 1_750_000_000_000
    const HOUR_MS = 3600_000
    const DAY_MS = 24 * HOUR_MS

    const startServer = async (passwordHash: string, file: string | undefined = sessionFile) => {
      const cfg = resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: 0,
          authMode: 'password',
          passwordHash,
          sessionFile: file,
          staticDir,
        },
      )
      const handle = await createPactWebServer(cfg, { now: () => clock })
      activeServers.push(handle)
      return handle
    }

    // R01 + R04: Trusted 7-day session vs temporary session on initial server
    const server1 = await startServer(hashA)
    const trustedLogin = await fetch(`${server1.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server1.url },
      body: JSON.stringify({ password: 'persist-pass-a', rememberDevice: true }),
    })
    expect(trustedLogin.status).toBe(200)
    const trustedSetCookie = trustedLogin.headers.get('set-cookie')
    expect(trustedSetCookie).toContain('Max-Age=604800')
    const trustedCookie = cookiePair(trustedSetCookie)
    const rawTrustedToken = trustedCookie.split('=')[1] ?? ''
    expect(rawTrustedToken.length).toBeGreaterThan(20)
    const trustedBody = await readJsonRecord(trustedLogin)
    const trustedCsrf = String(trustedBody.csrfToken)
    expect(trustedBody.temporaryDevice).toBe(false)
    expect(trustedBody.expiresAt).toBe(clock + 7 * DAY_MS)

    const tempLogin = await fetch(`${server1.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server1.url },
      body: JSON.stringify({ password: 'persist-pass-a', rememberDevice: false }),
    })
    expect(tempLogin.status).toBe(200)
    expect(tempLogin.headers.get('set-cookie')).not.toContain('Max-Age=')
    const tempCookie = cookiePair(tempLogin.headers.get('set-cookie'))
    const rawTempToken = tempCookie.split('=')[1] ?? ''

    // R03 + R04: Session file has 0o600 permissions, omits plaintext tokens, and excludes temporary sessions
    const fileStat = await stat(sessionFile)
    expect(fileStat.mode & 0o777).toBe(0o600)
    const persistedRaw = await readFile(sessionFile, 'utf8')
    expect(persistedRaw).not.toContain(rawTrustedToken)
    expect(persistedRaw).not.toContain(rawTempToken)
    expect(persistedRaw).not.toContain(hashA)
    const parsedFile: unknown = JSON.parse(persistedRaw)
    expect(parsedFile).toMatchObject({
      version: 1,
      sessions: [{ csrfToken: trustedCsrf }],
    })

    // R01: Idle +13h (past old 12h timeout) stays valid with zero /activity calls
    clock += 13 * HOUR_MS
    const after13h = await fetch(`${server1.url}/api/auth/session`, {
      headers: { Cookie: trustedCookie },
    })
    expect(after13h.status).toBe(200)

    // R02 + R04: Restart server -> trusted cookie & pre-restart CSRF still work; temporary cookie is 401
    await server1.close()
    const server2 = await startServer(hashA)
    const afterRestartSession = await fetch(`${server2.url}/api/auth/session`, {
      headers: { Cookie: trustedCookie },
    })
    expect(afterRestartSession.status).toBe(200)
    const afterRestartJson = await readJsonRecord(afterRestartSession)
    expect(afterRestartJson.csrfToken).toBe(trustedCsrf)

    const afterRestartActivity = await fetch(`${server2.url}/api/auth/activity`, {
      method: 'POST',
      headers: {
        Cookie: trustedCookie,
        Origin: server2.url,
        'X-Pact-Csrf': trustedCsrf,
      },
    })
    expect(afterRestartActivity.status).toBe(200)

    const tempAfterRestart = await fetch(`${server2.url}/api/auth/session`, {
      headers: { Cookie: tempCookie },
    })
    expect(tempAfterRestart.status).toBe(401)

    // R01: Still valid at +6d 23h, expires accurately at +7d
    clock = 1_750_000_000_000 + 6 * DAY_MS + 23 * HOUR_MS
    expect(
      (await fetch(`${server2.url}/api/auth/session`, { headers: { Cookie: trustedCookie } }))
        .status,
    ).toBe(200)

    clock = 1_750_000_000_000 + 7 * DAY_MS
    expect(
      (await fetch(`${server2.url}/api/auth/session`, { headers: { Cookie: trustedCookie } }))
        .status,
    ).toBe(401)

    // R03: Logout durability across restart
    const logoutLogin = await fetch(`${server2.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server2.url },
      body: JSON.stringify({ password: 'persist-pass-a', rememberDevice: true }),
    })
    const logoutCookie = cookiePair(logoutLogin.headers.get('set-cookie'))
    const logoutCsrf = String((await readJsonRecord(logoutLogin)).csrfToken)
    const logoutRes = await fetch(`${server2.url}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: logoutCookie,
        Origin: server2.url,
        'X-Pact-Csrf': logoutCsrf,
      },
    })
    expect(logoutRes.status).toBe(200)
    await server2.close()

    const server3 = await startServer(hashA)
    expect(
      (await fetch(`${server3.url}/api/auth/session`, { headers: { Cookie: logoutCookie } }))
        .status,
    ).toBe(401)
    await server3.close()

    // R03: Eviction at MAX_SESSIONS (including via a temporary session) persists across restart
    const evictFile = join(stateDir, 'evict-sessions.json')
    const storeA = new WebSessionStore({ sessionFile: evictFile, passwordHash: hashA })
    await storeA.init(clock)
    const createdTrusted = []
    for (let i = 0; i < MAX_SESSIONS; i += 1) {
      createdTrusted.push(storeA.createSession({ rememberDevice: true, now: clock + i * 1000 }))
    }
    await storeA.flush()
    // 33rd session is temporary -> evicts createdTrusted[0] and must persist that eviction
    storeA.createSession({ rememberDevice: false, now: clock + 100_000 })
    await storeA.flush()

    const storeB = new WebSessionStore({ sessionFile: evictFile, passwordHash: hashA })
    await storeB.init(clock + 101_000)
    expect(storeB.readSession(createdTrusted[0]!.sessionId, clock + 101_000)).toBeUndefined()
    expect(storeB.readSession(createdTrusted[1]!.sessionId, clock + 101_000)).toBeDefined()

    // R03: Password hash rotation invalidates all persisted sessions
    const storeRotated = new WebSessionStore({ sessionFile: evictFile, passwordHash: hashB })
    await storeRotated.init(clock + 102_000)
    expect(storeRotated.readSession(createdTrusted[1]!.sessionId, clock + 102_000)).toBeUndefined()

    // R05: Corrupt JSON and oversized (> 32 KiB) session files fail closed to empty and recover cleanly
    const corruptFile = join(stateDir, 'corrupt.json')
    await writeFile(corruptFile, '{not valid json', { mode: 0o600 })
    const serverCorrupt = await startServer(hashA, corruptFile)
    expect(
      (await fetch(`${serverCorrupt.url}/api/auth/session`, { headers: { Cookie: trustedCookie } }))
        .status,
    ).toBe(401)
    const recoveredLogin = await fetch(`${serverCorrupt.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: serverCorrupt.url },
      body: JSON.stringify({ password: 'persist-pass-a', rememberDevice: true }),
    })
    expect(recoveredLogin.status).toBe(200)
    await serverCorrupt.close()

    const oversizedFile = join(stateDir, 'oversized.json')
    await writeFile(oversizedFile, ' '.repeat(MAX_SESSION_FILE_BYTES + 64), { mode: 0o600 })
    const serverOversized = await startServer(hashA, oversizedFile)
    expect(
      (
        await fetch(`${serverOversized.url}/api/auth/session`, {
          headers: { Cookie: trustedCookie },
        })
      ).status,
    ).toBe(401)
    await serverOversized.close()

    // R05: Symlink sessionFile and non-directory/unwritable parent fail startup fast
    const symlinkTarget = join(stateDir, 'target.json')
    const symlinkPath = join(stateDir, 'link.json')
    await writeFile(symlinkTarget, '{}', { mode: 0o600 })
    await symlink(symlinkTarget, symlinkPath)
    await expect(startServer(hashA, symlinkPath)).rejects.toThrow(/regular file/iu)

    const blockedParentFile = join(stateDir, 'not-a-dir')
    await writeFile(blockedParentFile, 'x')
    await expect(startServer(hashA, join(blockedParentFile, 'sessions.json'))).rejects.toThrow(
      /ENOTDIR|EEXIST|not a directory/iu,
    )

    const readonlyDir = join(stateDir, 'ro-dir')
    await mkdir(readonlyDir, { mode: 0o500 })
    let readonlyError: unknown
    try {
      await startServer(hashA, join(readonlyDir, 'sessions.json'))
    } catch (error) {
      readonlyError = error
    } finally {
      await chmod(readonlyDir, 0o700).catch(() => undefined)
    }
    expect(readonlyError !== undefined || process.getuid?.() === 0).toBe(true)

    // Directory path as sessionFile fails startup explicitly
    const dirAsFile = join(stateDir, 'dir-as-session-file')
    await mkdir(dirAsFile)
    await expect(startServer(hashA, dirAsFile)).rejects.toThrow(/regular file/iu)

    // Round-1 Finding 1: Clock rollback during POST /api/auth/activity must NOT shrink expiresAt or drop session on restart
    const rollbackFile = join(stateDir, 'rollback-sessions.json')
    clock = 1_760_000_000_000
    const rollbackServer1 = await startServer(hashA, rollbackFile)
    const rbLogin = await fetch(`${rollbackServer1.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: rollbackServer1.url },
      body: JSON.stringify({ password: 'persist-pass-a', rememberDevice: true }),
    })
    expect(rbLogin.status).toBe(200)
    const rbCookie = cookiePair(rbLogin.headers.get('set-cookie'))
    const rbCsrf = String((await readJsonRecord(rbLogin)).csrfToken)

    // Step wall clock backward by 5s and trigger activity + flush via a second login
    clock -= 5_000
    const rbActivity = await fetch(`${rollbackServer1.url}/api/auth/activity`, {
      method: 'POST',
      headers: { Cookie: rbCookie, Origin: rollbackServer1.url, 'X-Pact-Csrf': rbCsrf },
    })
    expect(rbActivity.status).toBe(200)
    expect(Number((await readJsonRecord(rbActivity)).expiresAt)).toBe(
      1_760_000_000_000 + 7 * DAY_MS,
    )
    const rbTriggerFlush = await fetch(`${rollbackServer1.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: rollbackServer1.url },
      body: JSON.stringify({ password: 'persist-pass-a', rememberDevice: true }),
    })
    expect(rbTriggerFlush.status).toBe(200)
    await rollbackServer1.close()

    clock = 1_760_000_001_000
    const rollbackServer2 = await startServer(hashA, rollbackFile)
    const rbAfterRestart = await fetch(`${rollbackServer2.url}/api/auth/session`, {
      headers: { Cookie: rbCookie },
    })
    expect(rbAfterRestart.status).toBe(200)
    expect(Number((await readJsonRecord(rbAfterRestart)).expiresAt)).toBe(
      1_760_000_000_000 + 7 * DAY_MS,
    )
    await rollbackServer2.close()

    // Round-1 Finding 2: Failed issueSession() at MAX_SESSIONS must NOT evict T0 in memory or leak ghost session on disk
    const atomicDir = join(stateDir, 'atomic-dir')
    await mkdir(atomicDir, { mode: 0o700 })
    const atomicFile = join(atomicDir, 'sessions.json')
    const atomicStore = new WebSessionStore({ sessionFile: atomicFile, passwordHash: hashA })
    await atomicStore.init(clock)
    const fullTrusted = await Promise.all(
      Array.from({ length: MAX_SESSIONS }, (_, i) =>
        atomicStore.issueSession({ rememberDevice: true, now: clock + i * 1000 }),
      ),
    )
    let failedIssue: unknown
    let t0AliveAfterFailure = false
    let reloadedHasB = false
    let reloadedDroppedT0 = false
    let reloadedKeptT1 = false
    let persistedCountAfterAtomic = 0
    if (process.getuid?.() !== 0) {
      await chmod(atomicDir, 0o500)
      try {
        // Queue pA while directory is unwritable; pA must fail without mutating T0 or leaking A
        await atomicStore.issueSession({ rememberDevice: true, now: clock + 50_000 }).catch((e) => {
          failedIssue = e
        })
        t0AliveAfterFailure =
          atomicStore.readSession(fullTrusted[0]!.sessionId, clock + 51_000) !== undefined
        await chmod(atomicDir, 0o700)
        const issuedB = await atomicStore.issueSession({
          rememberDevice: true,
          now: clock + 52_000,
        })
        const reloadedAtomic = new WebSessionStore({
          sessionFile: atomicFile,
          passwordHash: hashA,
        })
        await reloadedAtomic.init(clock + 53_000)
        reloadedHasB = reloadedAtomic.readSession(issuedB.sessionId, clock + 53_000) !== undefined
        reloadedDroppedT0 =
          reloadedAtomic.readSession(fullTrusted[0]!.sessionId, clock + 53_000) === undefined
        reloadedKeptT1 =
          reloadedAtomic.readSession(fullTrusted[1]!.sessionId, clock + 53_000) !== undefined
        const parsedAtomic: unknown = JSON.parse(await readFile(atomicFile, 'utf8'))
        persistedCountAfterAtomic =
          parsedAtomic &&
          typeof parsedAtomic === 'object' &&
          'sessions' in parsedAtomic &&
          Array.isArray(parsedAtomic.sessions)
            ? parsedAtomic.sessions.length
            : 0
      } finally {
        await chmod(atomicDir, 0o700).catch(() => undefined)
      }
    }
    const isRoot = process.getuid?.() === 0
    expect(isRoot || failedIssue !== undefined).toBe(true)
    expect(isRoot || t0AliveAfterFailure).toBe(true)
    expect(isRoot || reloadedHasB).toBe(true)
    expect(isRoot || reloadedDroppedT0).toBe(true)
    expect(isRoot || reloadedKeptT1).toBe(true)
    expect(isRoot || persistedCountAfterAtomic === MAX_SESSIONS).toBe(true)
  })
})

describe('@pact/web HTTP server & auth routes', () => {
  it('enforces password login, cookie flags, non-extending session polls, CSRF, sandbox gate, and static security', async () => {
    const staticDir = await makeTempStaticDir()
    const outsideDir = await mkdtemp(join(tmpdir(), 'pact-web-outside-'))
    tempDirs.push(outsideDir)
    await writeFile(join(outsideDir, 'escape.txt'), 'nope')
    await symlink(join(outsideDir, 'escape.txt'), join(staticDir, 'escape-link.txt'))

    const hash = await hashWebPassword('demo-pass')
    let clock = 1_700_000_000_000
    const config = resolveWebServerConfig(
      {},
      {
        host: '127.0.0.1',
        port: 0,
        authMode: 'password',
        passwordHash: hash,
        staticDir,
      },
    )
    const server = await createPactWebServer(config, { now: () => clock })
    activeServers.push(server)

    // 1. Unauthenticated checks
    const health = await fetch(`${server.url}/healthz`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })

    const unauthSession = await fetch(`${server.url}/api/auth/session`)
    expect(unauthSession.status).toBe(401)
    expect(await unauthSession.json()).toEqual({ authenticated: false, authMode: 'password' })

    const unauthSandbox = await fetch(`${server.url}${WEB_HTML_SANDBOX_FRAME_URL}`)
    expect(unauthSandbox.status).toBe(401)

    // 2. Origin check on POST /api/auth/login
    const badOrigin = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ password: 'demo-pass' }),
    })
    expect(badOrigin.status).toBe(403)

    // 3. Invalid password -> 401
    const badLogin = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server.url },
      body: JSON.stringify({ password: 'wrong' }),
    })
    expect(badLogin.status).toBe(401)

    // 4. Valid login (temporary mode: no Max-Age; loopback HTTP -> pact_session)
    const loginRes = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server.url },
      body: JSON.stringify({ password: 'demo-pass', rememberDevice: false }),
    })
    expect(loginRes.status).toBe(200)
    const setCookie = loginRes.headers.get('set-cookie')
    expect(setCookie).toContain('pact_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).not.toContain('Max-Age=')
    const sessionBody = await readJsonRecord(loginRes)
    expect(sessionBody.authenticated).toBe(true)
    expect(sessionBody.temporaryDevice).toBe(true)
    const csrfToken = String(sessionBody.csrfToken)
    const initialExpiresAt = Number(sessionBody.expiresAt)
    const cookie = cookiePair(setCookie)

    // 5. Authenticated /__pact_sandbox/frame returns bootstrap HTML + strict CSP + Connection-Allowlist: ()
    const sandboxRes = await fetch(`${server.url}${WEB_HTML_SANDBOX_FRAME_URL}`, {
      headers: { Cookie: cookie },
    })
    expect(sandboxRes.status).toBe(200)
    expect(sandboxRes.headers.get('content-security-policy')).toBe(WEB_HTML_SANDBOX_CSP)
    expect(sandboxRes.headers.get('connection-allowlist')).toBe('()')
    expect(sandboxRes.headers.get('cache-control')).toBe('no-store')
    expect(await sandboxRes.text()).toBe(HTML_SANDBOX_BOOTSTRAP_HTML)

    // 6. GET /api/auth/session does NOT extend idle TTL, while POST /api/auth/activity DOES.
    clock += 60 * 60_000 // +1h
    const polled = await fetch(`${server.url}/api/auth/session`, { headers: { Cookie: cookie } })
    expect(polled.status).toBe(200)
    const polledJson = await readJsonRecord(polled)
    expect(polledJson.expiresAt).toBe(initialExpiresAt)

    // Activity without CSRF -> 403
    const noCsrfActivity = await fetch(`${server.url}/api/auth/activity`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: server.url },
    })
    expect(noCsrfActivity.status).toBe(403)

    // Activity with CSRF -> extends expiresAt by +1h
    const okActivity = await fetch(`${server.url}/api/auth/activity`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: server.url,
        'X-Pact-Csrf': csrfToken,
      },
    })
    expect(okActivity.status).toBe(200)
    const actJson = await readJsonRecord(okActivity)
    expect(actJson.expiresAt).toBe(initialExpiresAt + 60 * 60_000)

    // Advance past original 2h mark (now +2h15m) -> still valid because activity extended it!
    clock += 75 * 60_000
    const stillValid = await fetch(`${server.url}/api/auth/session`, {
      headers: { Cookie: cookie },
    })
    expect(stillValid.status).toBe(200)

    // 7. Logout requires CSRF and clears session
    const badLogout = await fetch(`${server.url}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: server.url, 'X-Pact-Csrf': 'bad' },
    })
    expect(badLogout.status).toBe(403)

    const okLogout = await fetch(`${server.url}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: server.url, 'X-Pact-Csrf': csrfToken },
    })
    expect(okLogout.status).toBe(200)
    expect(okLogout.headers.get('set-cookie')).toContain('Max-Age=0')

    const afterLogout = await fetch(`${server.url}/api/auth/session`, {
      headers: { Cookie: cookie },
    })
    expect(afterLogout.status).toBe(401)

    // 8. Static file headers, SPA fallback, and traversal/dotfile/symlink blocking
    const rootHtml = await fetch(`${server.url}/`, { headers: { Accept: 'text/html' } })
    expect(rootHtml.status).toBe(200)
    expect(rootHtml.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(rootHtml.headers.get('cache-control')).toBe('no-cache')

    const spaRoute = await fetch(`${server.url}/remote/session`, {
      headers: { Accept: 'text/html' },
    })
    expect(spaRoute.status).toBe(200)
    expect(await spaRoute.text()).toContain('Pact Web')

    const swRes = await fetch(`${server.url}/sw.js`)
    expect(swRes.status).toBe(200)
    expect(swRes.headers.get('service-worker-allowed')).toBe('/')
    expect(swRes.headers.get('cache-control')).toContain('no-cache')

    const assetRes = await fetch(`${server.url}/assets/app-abc123.js`)
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('cache-control')).toContain('immutable')

    expect((await fetch(`${server.url}/.secret`)).status).toBe(400)
    expect(await rawGetStatus(server.port, '/%2e%2e/package.json')).toBe(400)
    expect(await rawGetStatus(server.port, '/../package.json')).toBe(400)
    expect((await fetch(`${server.url}/escape-link.txt`)).status).toBe(403)
  })

  it('returns 503 on verifier busy/timeout and 429 after 5 failed HTTP logins', async () => {
    const staticDir = await makeTempStaticDir()
    const hash = await hashWebPassword('rate-limit-pass')
    const busyServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        { host: '127.0.0.1', port: 0, authMode: 'password', passwordHash: hash, staticDir },
      ),
      {
        passwordVerifier: {
          verify: async () => ({ outcome: 'busy' }),
        },
      },
    )
    activeServers.push(busyServer)
    const busyRes = await fetch(`${busyServer.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: busyServer.url },
      body: JSON.stringify({ password: 'any' }),
    })
    expect(busyRes.status).toBe(503)
    expect(busyRes.headers.get('retry-after')).toBe('2')

    const rateServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        { host: '127.0.0.1', port: 0, authMode: 'password', passwordHash: hash, staticDir },
      ),
      {
        passwordVerifier: {
          verify: async () => ({ outcome: 'invalid' }),
        },
      },
    )
    activeServers.push(rateServer)
    const failedAttempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${rateServer.url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: rateServer.url },
          body: JSON.stringify({ password: 'wrong' }),
        }),
      ),
    )
    expect(failedAttempts.map((res) => res.status)).toEqual([401, 401, 401, 401, 401])
    const blocked = await fetch(`${rateServer.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: rateServer.url },
      body: JSON.stringify({ password: 'wrong' }),
    })
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)

    // F2 concurrent TOCTOU guard: 10 concurrent wrong logins -> strictly <= 5 enter verifier.
    let verifierCalls = 0
    const asyncRateServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        { host: '127.0.0.1', port: 0, authMode: 'password', passwordHash: hash, staticDir },
      ),
      {
        passwordVerifier: {
          verify: async (pw) => {
            verifierCalls += 1
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 40))
            return { outcome: pw === 'ok' ? 'valid' : 'invalid' }
          },
        },
      },
    )
    activeServers.push(asyncRateServer)

    // First verify valid login releases reservation without recording a failure.
    const validFirst = await fetch(`${asyncRateServer.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: asyncRateServer.url },
      body: JSON.stringify({ password: 'ok' }),
    })
    expect(validFirst.status).toBe(200)
    verifierCalls = 0

    const burst = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${asyncRateServer.url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: asyncRateServer.url },
          body: JSON.stringify({ password: 'wrong' }),
        }),
      ),
    )
    const statuses = burst.map((res) => res.status).toSorted((a, b) => a - b)
    expect(verifierCalls).toBe(5)
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429, 429, 429])
  })

  it('rejects duplicate/empty trusted-proxy raw headers, handles /healthz HEAD/POST, and serves local-only loopback', async () => {
    const staticDir = await makeTempStaticDir()
    const proxyServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: 0,
          authMode: 'trusted-proxy',
          publicOrigin: 'https://pact.example.com',
          trustedProxyIps: '127.0.0.1',
          trustedProxyHeader: 'X-Forwarded-User',
          staticDir,
        },
      ),
    )
    activeServers.push(proxyServer)

    // F1 raw header smuggling & duplicate empty header checks
    const dupEmpty = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'X-Forwarded-User': ['', ''] },
    })
    expect(dupEmpty.status).toBe(401)

    const dupConflict = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'X-Forwarded-User': ['attacker', 'alice'] },
    })
    expect(dupConflict.status).toBe(401)

    const dupTrailingEmpty = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'X-Forwarded-User': ['attacker', ''] },
    })
    expect(dupTrailingEmpty.status).toBe(401)

    const whitespaceOnly = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'X-Forwarded-User': '   ' },
    })
    expect(whitespaceOnly.status).toBe(401)

    const commaMerged = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'X-Forwarded-User': 'alice, bob' },
    })
    expect(commaMerged.status).toBe(401)

    const mixedCaseValid = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'x-FoRwArDeD-uSeR': 'alice@example.com' },
    })
    expect(mixedCaseValid.status).toBe(200)

    // F3 /healthz method dispatch + control-plane non-fallback
    const headHealth = await rawRequest(proxyServer.port, {
      method: 'HEAD',
      path: '/healthz',
      headers: { Accept: 'text/html' },
    })
    expect(headHealth.status).toBe(200)
    expect(headHealth.headers['content-type']).toContain('application/json')
    expect(headHealth.body).toBe('')

    const postHealth = await rawRequest(proxyServer.port, {
      method: 'POST',
      path: '/healthz',
    })
    expect(postHealth.status).toBe(405)
    expect(postHealth.headers.allow).toBe('GET, HEAD')

    const missingApi = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/api/nonexistent',
      headers: { Accept: 'text/html' },
    })
    expect(missingApi.status).toBe(404)

    const missingSandbox = await rawRequest(proxyServer.port, {
      method: 'GET',
      path: '/__pact_sandbox/nonexistent',
      headers: { Accept: 'text/html' },
    })
    expect(missingSandbox.status).toBe(404)

    // local-only mode rejects non-loopback publicOrigin, non-loopback Host, and forwarding headers
    expect(() =>
      resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: 0,
          authMode: 'local-only',
          publicOrigin: 'https://public.example.com',
          staticDir,
        },
      ),
    ).toThrow(/loopback/iu)

    const localServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: 0,
          authMode: 'local-only',
          staticDir,
        },
      ),
    )
    activeServers.push(localServer)
    const localSession = await fetch(`${localServer.url}/api/auth/session`)
    expect(localSession.status).toBe(200)
    expect(await localSession.json()).toMatchObject({
      authenticated: true,
      authMode: 'local-only',
      temporaryDevice: false,
    })
    const forwardedLocal = await rawRequest(localServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { 'X-Forwarded-For': '203.0.113.5' },
    })
    expect(forwardedLocal.status).toBe(403)
    const publicHostLocal = await rawRequest(localServer.port, {
      method: 'GET',
      path: '/api/auth/session',
      headers: { Host: 'public.example.com' },
    })
    expect(publicHostLocal.status).toBe(403)
    const localLogin = await fetch(`${localServer.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: localServer.url },
      body: JSON.stringify({ password: 'any' }),
    })
    expect(localLogin.status).toBe(404)
  })

  it('issues __Host-pact_session with Secure & Max-Age when publicOrigin is HTTPS and supports trusted-proxy mode', async () => {
    const staticDir = await makeTempStaticDir()
    const hash = await hashWebPassword('https-demo')
    const httpsConfig = resolveWebServerConfig(
      {},
      {
        host: '127.0.0.1',
        port: 0,
        authMode: 'password',
        publicOrigin: 'https://pact.example.com',
        passwordHash: hash,
        staticDir,
      },
    )
    const httpsServer = await createPactWebServer(httpsConfig)
    activeServers.push(httpsServer)

    const login = await fetch(`${httpsServer.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://pact.example.com' },
      body: JSON.stringify({ password: 'https-demo', rememberDevice: true }),
    })
    expect(login.status).toBe(200)
    const setCookie = login.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('__Host-pact_session=')
    expect(setCookie).toContain('Secure')
    expect(setCookie).toContain('Max-Age=604800')

    // Trusted-proxy mode rejects missing identity header and untrusted peer IP.
    const proxyConfig = resolveWebServerConfig(
      {},
      {
        host: '127.0.0.1',
        port: 0,
        authMode: 'trusted-proxy',
        publicOrigin: 'https://pact.example.com',
        trustedProxyIps: '127.0.0.1',
        trustedProxyHeader: 'X-Forwarded-User',
        staticDir,
      },
    )
    const proxyServer = await createPactWebServer(proxyConfig)
    activeServers.push(proxyServer)

    expect((await fetch(`${proxyServer.url}/api/auth/session`)).status).toBe(401)
    const okProxy = await fetch(`${proxyServer.url}/api/auth/session`, {
      headers: { 'X-Forwarded-User': 'alice@example.com' },
    })
    expect(okProxy.status).toBe(200)
    expect(await okProxy.json()).toMatchObject({
      authenticated: true,
      authMode: 'trusted-proxy',
      temporaryDevice: false,
    })

    // Untrusted proxy IP config must reject loopback caller even if header is present.
    const strictProxyConfig = resolveWebServerConfig(
      {},
      {
        host: '127.0.0.1',
        port: 0,
        authMode: 'trusted-proxy',
        publicOrigin: 'https://pact.example.com',
        trustedProxyIps: '10.99.0.1',
        trustedProxyHeader: 'X-Forwarded-User',
        staticDir,
      },
    )
    const strictProxyServer = await createPactWebServer(strictProxyConfig)
    activeServers.push(strictProxyServer)
    expect(
      (
        await fetch(`${strictProxyServer.url}/api/auth/session`, {
          headers: { 'X-Forwarded-User': 'spoofed' },
        })
      ).status,
    ).toBe(401)
  })

  it('CLI hash-password --password-stdin produces valid scrypt hash and rejects --password argv', async () => {
    const ok = await runCli(['hash-password', '--password-stdin'], {
      stdin: 'cli-secret-pass\n',
    })
    expect(ok.code).toBe(0)
    const hash = ok.stdout.trim()
    expect(parseScryptPasswordHash(hash).key.length).toBe(32)
    expect(await createPasswordVerifier(hash).verify('cli-secret-pass')).toEqual({
      outcome: 'valid',
    })

    const rejected = await runCli(['hash-password', '--password', 'leak-in-ps'])
    expect(rejected.code).toBe(2)
    expect(rejected.stdout).toBe('')
  })

  it('ships transparent-corner any icons, full-bleed #0f1720 maskable/apple-touch icons inside the W3C 80% safe zone, and aligned manifest/HTML/SW config (R01-R04)', async () => {
    const webRoot = resolve(import.meta.dirname, '../..')
    const publicDir = resolve(webRoot, 'public')
    const canvasRgba: [number, number, number, number] = [15, 23, 32, 255]

    // R01: Full-bleed #0f1720 maskable & Apple Touch icons with zero transparency, zero white bleed,
    // and strict W3C 80% safe-circle containment on maskable icons.
    const fullBleedSpecs = [
      { file: 'icons/icon-maskable-512.png', size: 512, maskable: true },
      { file: 'icons/icon-maskable-192.png', size: 192, maskable: true },
      { file: 'icons/apple-touch-icon-180.png', size: 180, maskable: false },
    ] as const
    const fullBleedPngs = await Promise.all(
      fullBleedSpecs.map(async (spec) => ({
        spec,
        png: decodeRgbaPng(await readFile(resolve(publicDir, spec.file))),
      })),
    )
    for (const { spec, png } of fullBleedPngs) {
      expect([png.width, png.height]).toEqual([spec.size, spec.size])
      for (const [x, y] of [
        [0, 0],
        [spec.size - 1, 0],
        [0, spec.size - 1],
        [spec.size - 1, spec.size - 1],
      ] as const) {
        expect(pixelAt(png, x, y)).toEqual(canvasRgba)
      }
      expect(hasExpectedPactStrokes(png)).toBe(true)

      const center = (spec.size - 1) / 2
      const safeRadius = 0.4 * spec.size
      let nonOpaquePixels = 0
      let outsideSafeMismatch = 0
      for (let y = 0; y < spec.size; y += 1) {
        for (let x = 0; x < spec.size; x += 1) {
          const [r, g, b, a] = pixelAt(png, x, y)
          if (a !== 255) nonOpaquePixels += 1
          if (spec.maskable && Math.hypot(x - center, y - center) > safeRadius) {
            if (r !== 15 || g !== 23 || b !== 32 || a !== 255) outsideSafeMismatch += 1
          }
        }
      }
      expect(nonOpaquePixels).toBe(0)
      expect(outsideSafeMismatch).toBe(0)
    }

    // R02: Standard "any" icons have true transparent outer corners (alpha=0) and #0f1720 body.
    const anySpecs = [
      { file: 'icons/icon-512.png', size: 512 },
      { file: 'icons/icon-192.png', size: 192 },
    ] as const
    const anyPngs = await Promise.all(
      anySpecs.map(async (spec) => ({
        spec,
        png: decodeRgbaPng(await readFile(resolve(publicDir, spec.file))),
      })),
    )
    for (const { spec, png } of anyPngs) {
      expect([png.width, png.height]).toEqual([spec.size, spec.size])
      for (const [x, y] of [
        [0, 0],
        [spec.size - 1, 0],
        [0, spec.size - 1],
        [spec.size - 1, spec.size - 1],
      ] as const) {
        expect(pixelAt(png, x, y)[3]).toBe(0)
      }
      expect(pixelAt(png, Math.round(spec.size * 0.15), Math.round(spec.size * 0.5))).toEqual(
        canvasRgba,
      )
      // Ensure zero light/white halo pixels anywhere in transparent or anti-aliased edge pixels.
      let brightAlphaEdgePixels = 0
      for (let i = 0; i < png.pixels.length; i += 4) {
        const a = png.pixels[i + 3]!
        if (a < 255 && Math.max(png.pixels[i]!, png.pixels[i + 1]!, png.pixels[i + 2]!) > 64) {
          brightAlphaEdgePixels += 1
        }
      }
      expect(brightAlphaEdgePixels).toBe(0)
      expect(hasExpectedPactStrokes(png)).toBe(true)
    }

    // R03 & R04: Manifest, index.html, and sw.js stay aligned on #0f1720 and separate any/maskable icons.
    const manifest: unknown = JSON.parse(
      await readFile(resolve(publicDir, 'manifest.webmanifest'), 'utf8'),
    )
    expect(manifest).toMatchObject({
      background_color: '#0f1720',
      theme_color: '#0f1720',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        {
          src: '/icons/icon-maskable-192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'maskable',
        },
        {
          src: '/icons/icon-maskable-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ],
    })

    const indexHtml = await readFile(resolve(webRoot, 'index.html'), 'utf8')
    expect(indexHtml).toContain('<meta name="theme-color" content="#0f1720" />')
    expect(indexHtml).toContain(
      '<link rel="apple-touch-icon" href="/icons/apple-touch-icon-180.png" />',
    )

    const swSource = await readFile(resolve(publicDir, 'sw.js'), 'utf8')
    expect(swSource).toContain("'/icons/apple-touch-icon-180.png'")
    expect(swSource).toContain("'/icons/icon-192.png'")
    expect(swSource).toContain("'/icons/icon-512.png'")
    expect(swSource).toContain("'/icons/icon-maskable-192.png'")
    expect(swSource).toContain("'/icons/icon-maskable-512.png'")
  })

  it('stampPactServiceWorker rotates BUILD_VERSION on public icon, manifest, HTML, or sw.js template changes and tolerates nested directories (R03)', async () => {
    const templateBase =
      "const BUILD_VERSION = '__PACT_WEB_BUILD_ID__'\nconst BUILD_ASSETS = /* __PACT_WEB_BUILD_ASSETS__ */ []\n"
    const runStamp = async (files: {
      swTemplate?: string
      indexHtml?: string
      manifest?: string
      iconBytes?: Buffer
      nestedDir?: boolean
      extraIconBytes?: Buffer
    }) => {
      const rootDir = await mkdtemp(join(tmpdir(), 'pact-web-sw-stamp-'))
      tempDirs.push(rootDir)
      const outDir = join(rootDir, 'dist', 'client')
      await mkdir(join(outDir, 'icons'), { recursive: true })
      await mkdir(join(outDir, 'assets'), { recursive: true })
      if (files.nestedDir) {
        await mkdir(join(outDir, 'icons', 'a-nested-dir'), { recursive: true })
        await writeFile(join(outDir, 'icons', 'a-nested-dir', 'sub.png'), Buffer.from([1, 2, 3]))
      }
      await writeFile(join(outDir, 'sw.js'), files.swTemplate ?? templateBase, 'utf8')
      await writeFile(join(outDir, 'index.html'), files.indexHtml ?? '<html>v1</html>', 'utf8')
      await writeFile(
        join(outDir, 'manifest.webmanifest'),
        files.manifest ?? '{"theme_color":"#0f1720"}',
        'utf8',
      )
      await writeFile(join(outDir, 'icons', 'icon-512.png'), files.iconBytes ?? Buffer.from([9, 8]))
      await writeFile(
        join(outDir, 'icons', 'z-maskable.png'),
        files.extraIconBytes ?? Buffer.from([4, 5]),
      )
      await writeFile(join(outDir, 'assets', 'index-same.js'), 'console.log(1)', 'utf8')

      const plugin = stampPactServiceWorker()
      plugin.configResolved({ root: rootDir, build: { outDir: 'dist/client' } })
      plugin.generateBundle(
        {},
        {
          'assets/index-same.js': {
            type: 'chunk',
            isEntry: true,
            viteMetadata: { importedCss: new Set(['assets/index-same.css']) },
          },
        },
      )
      await plugin.closeBundle()
      return readFile(join(outDir, 'sw.js'), 'utf8')
    }

    const baseline = await runStamp({})
    const baselineId = extractSwBuildVersion(baseline)
    expect(baseline).toContain('["/assets/index-same.css","/assets/index-same.js"]')
    expect(extractSwBuildVersion(await runStamp({}))).toBe(baselineId)

    // Each single-input change with identical JS/CSS bundle names must rotate BUILD_VERSION.
    expect(extractSwBuildVersion(await runStamp({ iconBytes: Buffer.from([9, 9]) }))).not.toBe(
      baselineId,
    )
    expect(
      extractSwBuildVersion(await runStamp({ manifest: '{"theme_color":"#112233"}' })),
    ).not.toBe(baselineId)
    expect(extractSwBuildVersion(await runStamp({ indexHtml: '<html>v2</html>' }))).not.toBe(
      baselineId,
    )
    expect(
      extractSwBuildVersion(await runStamp({ swTemplate: `${templateBase}// strategy-v2\n` })),
    ).not.toBe(baselineId)

    // Nested subdirectory inside icons/ must not throw EISDIR or drop subsequent files (z-maskable.png).
    const withNested = extractSwBuildVersion(await runStamp({ nestedDir: true }))
    const withNestedAndZChanged = extractSwBuildVersion(
      await runStamp({ nestedDir: true, extraIconBytes: Buffer.from([4, 6]) }),
    )
    expect(withNestedAndZChanged).not.toBe(withNested)
  })

  it('sw.js enforces 384 cache cap, protects canonical PINNED_URLS, canonicalizes SWR/cache-first writes, and honors R03 bypasses', async () => {
    const webRoot = resolve(import.meta.dirname, '../..')
    const swTemplate = await readFile(resolve(webRoot, 'public/sw.js'), 'utf8')
    const capMatch = /const MAX_CACHED_ASSETS = (\d+)/u.exec(swTemplate)
    expect(capMatch).not.toBeNull()
    const maxCachedAssets = Number(capMatch![1])
    expect(maxCachedAssets).toBe(384)

    // Verify dist/client fits comfortably within the SW cache cap (0 when clean before build).
    const distEntries = await readdir(resolve(webRoot, 'dist/client'), {
      withFileTypes: true,
      recursive: true,
    }).catch(() => [])
    const distFileCount = distEntries.filter((entry) => entry.isFile()).length
    expect(maxCachedAssets).toBeGreaterThanOrEqual(distFileCount)

    const origin = 'https://pact.example.com'
    const buildAssets = ['/assets/index-entry.css', '/assets/index-entry.js']
    const stamped = swTemplate
      .replace('__PACT_WEB_BUILD_ID__', 'deadbeef1234')
      .replace('/* __PACT_WEB_BUILD_ASSETS__ */ []', JSON.stringify(buildAssets))

    type MockRes = {
      ok: boolean
      type: string
      redirected: boolean
      url: string
      tag?: string
      headers: Map<string, string>
      clone: () => MockRes
    }
    const stored = new Map<string, { url: string; response: MockRes }>()
    const mockCache = {
      async put(key: string | { url: string }, res: MockRes) {
        const rawUrl = typeof key === 'string' ? new URL(key, origin).href : key.url
        // W3C Cache Storage put deletes any existing match and appends the new entry to the tail.
        stored.delete(rawUrl)
        stored.set(rawUrl, { url: rawUrl, response: res })
      },
      async keys() {
        return Array.from(stored.values(), (entry) => ({ url: entry.url }))
      },
      async delete(entry: { url: string }) {
        return stored.delete(entry.url)
      },
      async match(key: string | { url: string }, options?: { ignoreSearch?: boolean }) {
        const rawUrl = typeof key === 'string' ? new URL(key, origin).href : key.url
        const exact = stored.get(rawUrl)
        if (exact) return exact.response
        if (options?.ignoreSearch) {
          const targetPath = new URL(rawUrl).pathname
          for (const entry of stored.values()) {
            if (new URL(entry.url).pathname === targetPath) return entry.response
          }
        }
        return undefined
      },
    }

    let fetchSeq = 0
    const fetchOverrides = new Map<string, Partial<MockRes>>()
    const listeners = new Map<string, (event: unknown) => void>()
    const sandbox = {
      URL,
      Request: class MockRequest {
        readonly url: string
        readonly method = 'GET'
        readonly headers = new Map<string, string>()
        constructor(url: string) {
          this.url = new URL(url, origin).href
        }
      },
      Response: { error: () => ({ ok: false }) },
      caches: {
        async open() {
          return mockCache
        },
        async keys() {
          return []
        },
      },
      fetch: async (input: string | { url: string }) => {
        const url = typeof input === 'string' ? new URL(input, origin).href : input.url
        const override = fetchOverrides.get(url) ?? {}
        const res: MockRes = {
          ok: override.ok ?? true,
          type: override.type ?? 'basic',
          redirected: override.redirected ?? false,
          url: override.url ?? url,
          tag: override.tag ?? `v${String(++fetchSeq)}`,
          headers: override.headers ?? new Map<string, string>(),
          clone() {
            return { ...this, clone: this.clone }
          },
        }
        return res
      },
      self: {
        location: { origin },
        clients: { claim: async () => undefined },
        skipWaiting: () => undefined,
        addEventListener(type: string, fn: (event: unknown) => void) {
          listeners.set(type, fn)
        },
      },
    }

    runInNewContext(`${stamped}\nglobalThis.__boundedCachePut = boundedCachePut;`, sandbox)
    const installPromises: Promise<unknown>[] = []
    listeners.get('install')?.({
      waitUntil(promise: Promise<unknown>) {
        installPromises.push(promise)
      },
    })
    await Promise.all(installPromises)

    const pinnedPaths = [
      '/',
      '/manifest.webmanifest',
      '/icons/favicon.svg',
      '/icons/apple-touch-icon-180.png',
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      '/icons/icon-maskable-192.png',
      '/icons/icon-maskable-512.png',
      ...buildAssets,
    ]
    for (const path of pinnedPaths) {
      expect(stored.has(`${origin}${path}`)).toBe(true)
    }

    const dispatchFetch = async (url: string, method = 'GET') => {
      let responded: Promise<unknown> | undefined
      const background: Promise<unknown>[] = []
      listeners.get('fetch')?.({
        request: { url, method, headers: new Map<string, string>() },
        respondWith(promise: Promise<unknown>) {
          responded = promise
        },
        waitUntil(promise: Promise<unknown>) {
          background.push(promise)
        },
      })
      const response = responded ? await responded : undefined
      await Promise.all(background)
      return { intercepted: responded !== undefined, response }
    }

    // R03 physical bypasses never call respondWith.
    const bypassResults = await Promise.all(
      [
        `${origin}/api/auth/session`,
        `${origin}/__pact_sandbox/frame`,
        `${origin}/healthz`,
        `${origin}/sw.js`,
        'https://other.example.com/assets/x.js',
      ].map((bypassedUrl) => dispatchFetch(bypassedUrl)),
    )
    expect(bypassResults.every((result) => !result.intercepted)).toBe(true)

    // R03 non-cacheable responses (no-store / redirected) are never written to cache.
    fetchOverrides.set(`${origin}/assets/no-store.js`, {
      headers: new Map([['cache-control', 'no-store']]),
    })
    fetchOverrides.set(`${origin}/assets/redirected.js`, { redirected: true })
    await dispatchFetch(`${origin}/assets/no-store.js`)
    await dispatchFetch(`${origin}/assets/redirected.js`)
    expect(stored.has(`${origin}/assets/no-store.js`)).toBe(false)
    expect(stored.has(`${origin}/assets/redirected.js`)).toBe(false)

    // SWR & cache-first query variants canonicalize writes to the pathname (refreshing canonical key).
    const beforeIconTag = stored.get(`${origin}/icons/icon-192.png`)?.response.tag
    fetchOverrides.set(`${origin}/icons/icon-192.png?v=99`, { tag: 'refreshed-icon' })
    await dispatchFetch(`${origin}/icons/icon-192.png?v=99`)
    expect(stored.has(`${origin}/icons/icon-192.png?v=99`)).toBe(false)
    expect(stored.get(`${origin}/icons/icon-192.png`)?.response.tag).toBe('refreshed-icon')
    expect(beforeIconTag).not.toBe('refreshed-icon')

    await dispatchFetch(`${origin}/assets/lazy-a.js?bust=1`)
    expect(stored.has(`${origin}/assets/lazy-a.js`)).toBe(true)
    expect(stored.has(`${origin}/assets/lazy-a.js?bust=1`)).toBe(false)

    await dispatchFetch(`${origin}/?action=new-session`)
    expect(stored.has(`${origin}/?action=new-session`)).toBe(false)

    // Direct boundedCachePut defense-in-depth: query-string variants of pinned paths are NOT pinned
    // and cannot grow the cache past MAX_CACHED_ASSETS or evict canonical PINNED_URLS.
    const boundedCachePut = Reflect.get(sandbox, '__boundedCachePut')
    expect(typeof boundedCachePut).toBe('function')
    const queryFloodCount = maxCachedAssets + 12
    await Array.from({ length: queryFloodCount }, (_, i) => i).reduce<Promise<void>>(
      (chain, idx) =>
        chain.then(async () => {
          const url = `${origin}/icons/icon-192.png?q=${String(idx)}`
          if (typeof boundedCachePut === 'function') {
            await boundedCachePut(mockCache, { url }, { ok: true })
          }
          return undefined
        }),
      Promise.resolve(),
    )

    expect(stored.size).toBe(maxCachedAssets)
    for (const path of pinnedPaths) {
      expect(stored.has(`${origin}${path}`)).toBe(true)
    }
    expect(stored.has(`${origin}/icons/icon-192.png?q=0`)).toBe(false)
    expect(stored.has(`${origin}/icons/icon-192.png?q=${String(queryFloodCount - 1)}`)).toBe(true)
  })

  it('rejects non-loopback HTTP publicOrigin and emits Referrer-Policy, COOP, HTTPS-only HSTS, and SVG sandbox CSP', async () => {
    const passwordHash = await hashWebPassword('hardening-test-password')

    expect(() =>
      resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: 0,
          authMode: 'password',
          passwordHash,
          publicOrigin: 'http://pact.example.com',
        },
      ),
    ).toThrow(/PACT_WEB_PUBLIC_ORIGIN must use HTTPS for non-loopback hosts\./u)

    for (const validOrigin of [
      'https://pact.example.com',
      'http://127.0.0.1:8790',
      'http://localhost:8790',
      'http://[::1]:8790',
    ]) {
      const cfg = resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: 0,
          authMode: 'password',
          passwordHash,
          publicOrigin: validOrigin,
        },
      )
      expect(cfg.publicOrigin).toBe(validOrigin)
    }

    const staticDir = await mkdtemp(join(tmpdir(), 'pact-web-headers-'))
    let httpServer: PactWebServerHandle | undefined
    let httpsServer: PactWebServerHandle | undefined
    try {
      await writeFile(join(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
      await writeFile(
        join(staticDir, 'logo.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>',
      )

      httpServer = await createPactWebServer(
        resolveWebServerConfig(
          {},
          {
            host: '127.0.0.1',
            port: 0,
            authMode: 'password',
            passwordHash,
            staticDir,
          },
        ),
      )
      const [httpHealth, httpSession, httpSvg] = await Promise.all([
        fetch(`${httpServer.url}/healthz`),
        fetch(`${httpServer.url}/api/auth/session`),
        fetch(`${httpServer.url}/logo.svg`),
      ])
      for (const res of [httpHealth, httpSession, httpSvg]) {
        expect(res.headers.get('referrer-policy')).toBe('no-referrer')
        expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin')
        expect(res.headers.get('strict-transport-security')).toBeNull()
      }
      expect(httpSvg.headers.get('content-security-policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      )

      httpsServer = await createPactWebServer(
        resolveWebServerConfig(
          {},
          {
            host: '127.0.0.1',
            port: 0,
            authMode: 'password',
            passwordHash,
            publicOrigin: 'https://pact.example.com',
            staticDir,
          },
        ),
      )
      const [httpsHealth, httpsSession, httpsIndex] = await Promise.all([
        fetch(`${httpsServer.url}/healthz`),
        fetch(`${httpsServer.url}/api/auth/session`),
        fetch(`${httpsServer.url}/`),
      ])
      for (const res of [httpsHealth, httpsSession, httpsIndex]) {
        expect(res.headers.get('referrer-policy')).toBe('no-referrer')
        expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin')
        expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000')
      }
    } finally {
      await httpServer?.close()
      await httpsServer?.close()
      await rm(staticDir, { recursive: true, force: true })
    }
  })
})
