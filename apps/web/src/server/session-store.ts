import { randomBytes, timingSafeEqual } from 'node:crypto'

export const MAX_SESSIONS = 32
const HOUR_MS = 3600_000
const WEEK_SECONDS = 7 * 86400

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

export class WebSessionStore {
  private readonly sessions = new Map<string, WebAuthSession>()

  createSession({
    rememberDevice,
    now = Date.now(),
  }: {
    rememberDevice: boolean
    now?: number
  }): WebAuthSession {
    if (this.sessions.size >= MAX_SESSIONS) {
      let oldest: WebAuthSession | undefined
      for (const id of this.sessions.keys()) {
        const session = this.readSession(id, now)
        if (session && (!oldest || session.lastActivityAt < oldest.lastActivityAt)) oldest = session
      }
      if (this.sessions.size >= MAX_SESSIONS && oldest) this.sessions.delete(oldest.sessionId)
    }
    const idleTtlMs = (rememberDevice ? 12 : 2) * HOUR_MS
    const session: WebAuthSession = {
      sessionId: randomBytes(32).toString('base64url'),
      csrfToken: randomBytes(32).toString('base64url'),
      temporaryDevice: !rememberDevice,
      cookieMaxAgeSeconds: rememberDevice ? WEEK_SECONDS : undefined,
      createdAt: now,
      lastActivityAt: now,
      idleTtlMs,
      absoluteTtlMs: rememberDevice ? WEEK_SECONDS * 1000 : 12 * HOUR_MS,
      expiresAt: now + idleTtlMs,
    }
    this.sessions.set(session.sessionId, session)
    return session
  }

  readSession(sessionId: string | undefined, now = Date.now()): WebAuthSession | undefined {
    if (!sessionId) return undefined
    const session = this.sessions.get(sessionId)
    if (session && now >= session.expiresAt) {
      this.sessions.delete(sessionId)
      return undefined
    }
    return session
  }

  touchSession(sessionId: string, now = Date.now()): WebAuthSession | undefined {
    const session = this.readSession(sessionId, now)
    if (!session) return undefined
    const updated = {
      ...session,
      lastActivityAt: now,
      expiresAt: Math.min(session.createdAt + session.absoluteTtlMs, now + session.idleTtlMs),
    }
    this.sessions.set(sessionId, updated)
    return updated
  }

  deleteSession(sessionId: string): boolean {
    return this.sessions.delete(sessionId)
  }

  verifyCsrfToken(session: WebAuthSession, candidate: string | undefined): boolean {
    return verifyCsrfToken(session, candidate)
  }
}
