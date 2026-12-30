import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

export const MAX_SESSIONS = 32
const HOUR_MS = 3600_000
const WEEK_SECONDS = 7 * 86400
const WEEK_MS = WEEK_SECONDS * 1000
export const MAX_SESSION_FILE_BYTES = 32 * 1024

export interface WebSessionStoreOptions {
  readonly sessionFile?: string | undefined
  readonly passwordHash?: string | undefined
}

export interface WebAuthSession {
  readonly sessionId: string
  readonly csrfToken: string
  readonly temporaryDevice: boolean
  readonly cookieMaxAgeSeconds: number | undefined
  readonly createdAt: number
  readonly lastActivityAt: number
  readonly idleTtlMs: number
  readonly absoluteTtlMs: number
  readonly expiresAt: number
}

export function verifyCsrfToken(
  session: Pick<WebAuthSession, 'csrfToken'>,
  candidate: string | undefined,
): boolean {
  if (typeof candidate !== 'string' || candidate.length !== session.csrfToken.length) return false
  const supplied = Buffer.from(candidate)
  const expected = Buffer.from(session.csrfToken)
  return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}

type SessionInput = { rememberDevice: boolean; now?: number }
type StoredSession = Omit<WebAuthSession, 'sessionId'>
type SavedSession = Pick<StoredSession, 'csrfToken' | 'createdAt' | 'lastActivityAt'> & {
  readonly sessionIdHash: string
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function sessionState(
  rememberDevice: boolean,
  csrfToken: string,
  createdAt: number,
  lastActivityAt: number,
): StoredSession {
  const effectiveLastActivityAt = Math.max(createdAt, lastActivityAt)
  const idleTtlMs = rememberDevice ? WEEK_MS : 2 * HOUR_MS
  const absoluteTtlMs = rememberDevice ? WEEK_MS : 12 * HOUR_MS
  return {
    csrfToken,
    temporaryDevice: !rememberDevice,
    cookieMaxAgeSeconds: rememberDevice ? WEEK_SECONDS : undefined,
    createdAt,
    lastActivityAt: effectiveLastActivityAt,
    idleTtlMs,
    absoluteTtlMs,
    expiresAt: Math.min(createdAt + absoluteTtlMs, effectiveLastActivityAt + idleTtlMs),
  }
}

function validRecord(value: unknown, now: number): value is SavedSession {
  if (!value || typeof value !== 'object') return false
  return (
    'sessionIdHash' in value &&
    typeof value.sessionIdHash === 'string' &&
    /^[a-f0-9]{64}$/u.test(value.sessionIdHash) &&
    'csrfToken' in value &&
    typeof value.csrfToken === 'string' &&
    /^[A-Za-z0-9_-]{43}$/u.test(value.csrfToken) &&
    'createdAt' in value &&
    typeof value.createdAt === 'number' &&
    Number.isSafeInteger(value.createdAt) &&
    'lastActivityAt' in value &&
    typeof value.lastActivityAt === 'number' &&
    Number.isSafeInteger(value.lastActivityAt) &&
    value.createdAt <= value.lastActivityAt &&
    Number.isSafeInteger(value.createdAt + WEEK_MS) &&
    value.createdAt + WEEK_MS > now
  )
}

async function loadSessions(
  path: string,
  fingerprint: string,
  now: number,
): Promise<SavedSession[]> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!stat) return []
  if (!stat.isFile()) throw new Error('PACT_WEB_SESSION_FILE must be a regular file.')
  if (stat.size > MAX_SESSION_FILE_BYTES) return []
  const bytes = await readFile(path)
  if (bytes.length > MAX_SESSION_FILE_BYTES) return []
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return []
  }
  if (
    !data ||
    typeof data !== 'object' ||
    !('version' in data) ||
    data.version !== 1 ||
    !('passwordHashFingerprint' in data) ||
    data.passwordHashFingerprint !== fingerprint ||
    !('sessions' in data) ||
    !Array.isArray(data.sessions)
  )
    return []
  const rows: unknown[] = data.sessions
  return rows
    .filter((row): row is SavedSession => validRecord(row, now))
    .toSorted((a, b) => b.lastActivityAt - a.lastActivityAt)
}

export class WebSessionStore {
  private readonly sessions = new Map<string, StoredSession>()
  private readonly sessionFile: string | undefined
  private readonly fingerprint: string
  private dirty = false
  private writes = Promise.resolve()

  constructor(options: WebSessionStoreOptions = {}) {
    this.sessionFile = options.sessionFile
    this.fingerprint = digest(options.passwordHash ?? '')
  }

  async init(now = Date.now()): Promise<void> {
    if (!this.sessionFile) return
    await mkdir(dirname(this.sessionFile), { recursive: true, mode: 0o700 })
    const saved = await loadSessions(this.sessionFile, this.fingerprint, now)
    this.sessions.clear()
    for (const { sessionIdHash, csrfToken, createdAt, lastActivityAt } of saved) {
      if (this.sessions.has(sessionIdHash)) continue
      this.sessions.set(sessionIdHash, sessionState(true, csrfToken, createdAt, lastActivityAt))
      if (this.sessions.size === MAX_SESSIONS) break
    }
    this.dirty = true
    await this.flush()
  }

  private async enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation, () => {
      // A queued temporary login must also retry any outstanding revocation.
      this.dirty = true
      return operation()
    })
    // Keep the queue tail free of raw session IDs.
    const write = result.then(() => undefined)
    this.writes = write
    try {
      await write
    } catch (error) {
      if (this.writes === write) this.dirty = true
      throw error
    }
    return result
  }

  async drain(): Promise<void> {
    return this.writes.catch(() => undefined)
  }

  async flush(): Promise<void> {
    const path = this.sessionFile
    if (!path || !this.dirty) return this.writes
    return this.enqueue(async () => {
      if (!this.dirty) return
      this.dirty = false
      await this.save(path, this.snapshot())
    })
  }

  private snapshot(excluded?: ReadonlySet<string>): SavedSession[] {
    const sessions: SavedSession[] = []
    for (const [sessionIdHash, session] of this.sessions) {
      if (session.temporaryDevice || excluded?.has(sessionIdHash)) continue
      const { csrfToken, createdAt, lastActivityAt } = session
      sessions.push({ sessionIdHash, csrfToken, createdAt, lastActivityAt })
    }
    return sessions
  }

  private async save(path: string, sessions: SavedSession[]): Promise<void> {
    const json = JSON.stringify({ version: 1, passwordHashFingerprint: this.fingerprint, sessions })
    if (Buffer.byteLength(json) > MAX_SESSION_FILE_BYTES) throw new Error('Session file too large.')
    const tmp = path + '.' + randomBytes(16).toString('hex') + '.tmp'
    const handle = await open(tmp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(json)
      } finally {
        await handle.close()
      }
      await chmod(tmp, 0o600)
      await rename(tmp, path)
    } catch (error) {
      await unlink(tmp).catch(() => undefined)
      throw error
    }
  }

  private prepareSession(rememberDevice: boolean, now: number) {
    const removed = new Set<string>()
    let oldest: string | undefined
    let oldestTime = Infinity
    for (const [key, session] of this.sessions) {
      if (now >= session.expiresAt) removed.add(key)
      else if (session.lastActivityAt < oldestTime) {
        oldest = key
        oldestTime = session.lastActivityAt
      }
    }
    const evicted = this.sessions.size - removed.size >= MAX_SESSIONS ? oldest : undefined
    if (evicted) removed.add(evicted)
    const persistentChange =
      rememberDevice ||
      (evicted !== undefined && this.sessions.get(evicted)?.temporaryDevice === false)
    const sessionId = randomBytes(32).toString('base64url')
    const sessionIdHash = digest(sessionId)
    const state = sessionState(rememberDevice, randomBytes(32).toString('base64url'), now, now)
    const commit = (): WebAuthSession => {
      // Apply only this issuance's changes, preserving concurrent touches and deletions.
      for (const key of removed) this.sessions.delete(key)
      this.sessions.set(sessionIdHash, state)
      return { ...state, sessionId }
    }
    return { removed, persistentChange, sessionIdHash, state, commit }
  }

  createSession({ rememberDevice, now = Date.now() }: SessionInput): WebAuthSession {
    const pending = this.prepareSession(rememberDevice, now)
    if (pending.persistentChange) this.dirty = true
    return pending.commit()
  }

  async issueSession({ rememberDevice, now = Date.now() }: SessionInput): Promise<WebAuthSession> {
    const path = this.sessionFile
    if (!path) return this.createSession({ rememberDevice, now })
    return this.enqueue(async () => {
      const pending = this.prepareSession(rememberDevice, now)
      if (this.dirty || pending.persistentChange) {
        const candidate = this.snapshot(pending.removed)
        if (rememberDevice) {
          const { csrfToken, createdAt, lastActivityAt } = pending.state
          candidate.push({
            sessionIdHash: pending.sessionIdHash,
            csrfToken,
            createdAt,
            lastActivityAt,
          })
        }
        this.dirty = false
        await this.save(path, candidate)
      }
      return pending.commit()
    })
  }

  readSession(sessionId: string | undefined, now = Date.now()): WebAuthSession | undefined {
    if (!sessionId) return undefined
    const key = digest(sessionId)
    const session = this.sessions.get(key)
    if (!session) return undefined
    if (now >= session.expiresAt) {
      this.sessions.delete(key)
      return undefined
    }
    return { ...session, sessionId }
  }

  touchSession(sessionId: string, now = Date.now()): WebAuthSession | undefined {
    const session = this.readSession(sessionId, now)
    if (!session) return undefined
    const nextLastActivityAt = Math.max(session.lastActivityAt, now)
    const updated = sessionState(
      !session.temporaryDevice,
      session.csrfToken,
      session.createdAt,
      nextLastActivityAt,
    )
    this.sessions.set(digest(sessionId), updated)
    return { ...updated, sessionId }
  }

  deleteSession(sessionId: string): boolean {
    const key = digest(sessionId)
    const session = this.sessions.get(key)
    if (!session) return false
    if (!session.temporaryDevice) this.dirty = true
    return this.sessions.delete(key)
  }

  verifyCsrfToken(session: WebAuthSession, candidate: string | undefined): boolean {
    return verifyCsrfToken(session, candidate)
  }
}
