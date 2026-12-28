export type WebAuthMode = 'password' | 'trusted-proxy' | 'local-only'

export interface WebAuthSessionState {
  readonly authenticated: true
  readonly authMode: WebAuthMode
  readonly csrfToken: string
  readonly temporaryDevice: boolean
  readonly expiresAt?: number | undefined
}

export type SessionCheckResult =
  | { readonly ok: true; readonly session: WebAuthSessionState }
  | { readonly ok: false; readonly authMode: WebAuthMode; readonly status: number }

export type LoginAttemptResult =
  | { readonly ok: true; readonly session: WebAuthSessionState }
  | {
      readonly ok: false
      readonly code: 'INVALID_CREDENTIALS' | 'RATE_LIMITED' | 'AUTH_BUSY' | 'NETWORK_ERROR'
      readonly retryAfterSeconds?: number | undefined
    }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.fromEntries(Object.entries(value))
}

function parseAuthMode(value: unknown): WebAuthMode {
  return value === 'trusted-proxy' || value === 'local-only' ? value : 'password'
}

export async function fetchAuthSession(
  fetchImpl: typeof fetch = fetch,
): Promise<SessionCheckResult> {
  try {
    const res = await fetchImpl('/api/auth/session', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    })
    const body = asRecord(await res.json().catch(() => undefined))
    const authMode = parseAuthMode(body?.authMode)
    if (res.ok && body?.authenticated === true && typeof body.csrfToken === 'string') {
      return {
        ok: true,
        session: {
          authenticated: true,
          authMode,
          csrfToken: body.csrfToken,
          temporaryDevice: body.temporaryDevice === true,
          ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
        },
      }
    }
    return { ok: false, authMode, status: res.status }
  } catch {
    return { ok: false, authMode: 'password', status: 0 }
  }
}

export async function loginWithPassword(
  password: string,
  rememberDevice: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<LoginAttemptResult> {
  try {
    const res = await fetchImpl('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, rememberDevice }),
    })
    const body = asRecord(await res.json().catch(() => undefined))
    if (res.ok && body?.authenticated === true && typeof body.csrfToken === 'string') {
      return {
        ok: true,
        session: {
          authenticated: true,
          authMode: parseAuthMode(body.authMode),
          csrfToken: body.csrfToken,
          temporaryDevice: body.temporaryDevice === true,
          ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
        },
      }
    }
    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('retry-after'))
      const retryBody = typeof body?.retryAfterSeconds === 'number' ? body.retryAfterSeconds : 0
      const retryAfterSeconds = Math.max(
        1,
        Number.isFinite(retryBody) && retryBody > 0
          ? retryBody
          : Number.isFinite(retryHeader) && retryHeader > 0
            ? retryHeader
            : 60,
      )
      return { ok: false, code: 'RATE_LIMITED', retryAfterSeconds }
    }
    if (res.status === 503) {
      return { ok: false, code: 'AUTH_BUSY', retryAfterSeconds: 2 }
    }
    if (res.status === 401) {
      return { ok: false, code: 'INVALID_CREDENTIALS' }
    }
    return { ok: false, code: 'NETWORK_ERROR' }
  } catch {
    return { ok: false, code: 'NETWORK_ERROR' }
  }
}

export async function touchAuthActivity(
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly ok: boolean; readonly unauthorized: boolean }> {
  try {
    const res = await fetchImpl('/api/auth/activity', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Pact-Csrf': csrfToken },
    })
    return { ok: res.ok, unauthorized: res.status === 401 || res.status === 403 }
  } catch {
    return { ok: false, unauthorized: false }
  }
}

export async function logoutAuthSession(
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 8_000,
): Promise<{ readonly revoked: boolean }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Pact-Csrf': csrfToken },
      signal: controller.signal,
    })
    return { revoked: res.ok || res.status === 401 }
  } catch {
    return { revoked: false }
  } finally {
    clearTimeout(timer)
  }
}
