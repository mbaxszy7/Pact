export type SwCacheStrategy = 'bypass' | 'network-first' | 'cache-first' | 'stale-while-revalidate'

export interface SwRequestDescriptor {
  readonly method: string
  readonly url: string
  readonly origin: string
  readonly hasRangeHeader: boolean
  readonly mode?: string | undefined
}

/**
 * Strict App-Shell Service Worker allowlist policy.
 * Every control-plane route (`/api/*`, `/__pact_sandbox/*`, `/healthz`), non-GET request,
 * Range request, and cross-origin request is physically bypassed (SW returns without calling respondWith).
 */
export function classifyServiceWorkerRequest(input: SwRequestDescriptor): SwCacheStrategy {
  if (input.method !== 'GET' || input.hasRangeHeader) return 'bypass'
  let parsed: URL
  try {
    parsed = new URL(input.url)
  } catch {
    return 'bypass'
  }
  if (parsed.origin !== input.origin) return 'bypass'
  const path = parsed.pathname
  if (
    path === '/api' ||
    path.startsWith('/api/') ||
    path === '/__pact_sandbox' ||
    path.startsWith('/__pact_sandbox/') ||
    path === '/healthz' ||
    path === '/sw.js'
  ) {
    return 'bypass'
  }
  if (path.startsWith('/assets/')) return 'cache-first'
  if (path.startsWith('/icons/') || path === '/manifest.webmanifest') {
    return 'stale-while-revalidate'
  }
  if (path === '/' || path === '/index.html') return 'network-first'
  return 'bypass'
}
