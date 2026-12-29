const PACT_CACHE_PREFIX = 'pact-web-app-shell-'
const BUILD_VERSION = '__PACT_WEB_BUILD_ID__'
const CACHE_NAME = `${PACT_CACHE_PREFIX}${BUILD_VERSION}`
const MAX_CACHED_ASSETS = 384
const PRECACHE_URLS = [
  '/',
  '/manifest.webmanifest',
  '/icons/favicon.svg',
  '/icons/apple-touch-icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
]
const BUILD_ASSETS = /* __PACT_WEB_BUILD_ASSETS__ */ []
const PINNED_URLS = new Set(
  [...PRECACHE_URLS, ...BUILD_ASSETS].map((path) => new URL(path, self.location.origin).href),
)

function classifyRequest(request) {
  if (request.method !== 'GET' || request.headers.has('range')) return 'bypass'
  let parsed
  try {
    parsed = new URL(request.url)
  } catch {
    return 'bypass'
  }
  if (parsed.origin !== self.location.origin) return 'bypass'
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

function isCacheableResponse(response, expectedPathPrefix) {
  if (!response || !response.ok || response.type !== 'basic' || response.redirected) return false
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase()
  if (cacheControl.includes('no-store')) return false
  if (response.url) {
    try {
      const finalUrl = new URL(response.url)
      if (finalUrl.origin !== self.location.origin) return false
      if (expectedPathPrefix && !finalUrl.pathname.startsWith(expectedPathPrefix)) return false
    } catch {
      return false
    }
  }
  return true
}

async function boundedCachePut(cache, key, response) {
  try {
    await cache.put(key, response)
    const keys = await cache.keys()
    if (keys.length > MAX_CACHED_ASSETS) {
      const needed = keys.length - MAX_CACHED_ASSETS
      const evictable = keys.filter((entry) => !PINNED_URLS.has(entry.url))
      const excess = evictable.slice(0, needed)
      await Promise.all(excess.map((entry) => cache.delete(entry)))
    }
  } catch {
    // Ignore storage quota or Cache Storage errors; network response still succeeds.
  }
}

async function fetchAndCacheIfAllowed(cache, url, expectedPathPrefix) {
  const response = await fetch(new Request(url, { cache: 'reload' }))
  if (!isCacheableResponse(response, expectedPathPrefix)) {
    throw new Error(`Uncacheable precache response for ${url}`)
  }
  await boundedCachePut(cache, url, response)
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Required entry JS/CSS assets must succeed and pass response validation so a broken or
      // auth-redirected deploy never activates and deletes the previous working generation.
      await Promise.all(BUILD_ASSETS.map((url) => fetchAndCacheIfAllowed(cache, url, '/assets/')))
      await Promise.all(
        PRECACHE_URLS.map((url) =>
          fetchAndCacheIfAllowed(cache, url, '/').catch(() => {
            // Optional icon/manifest misses do not block activation.
          }),
        ),
      )
      return undefined
    }),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(PACT_CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .catch(() => undefined)
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'PACT_SW_SKIP_WAITING') {
    self.skipWaiting()
  }
})

self.addEventListener('fetch', (event) => {
  const strategy = classifyRequest(event.request)
  if (strategy === 'bypass') return

  if (strategy === 'cache-first') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME).catch(() => undefined)
        if (cache) {
          const cached = await cache
            .match(event.request, { ignoreSearch: true })
            .catch(() => undefined)
          if (cached) return cached
        }
        const fresh = await fetch(event.request)
        if (cache && isCacheableResponse(fresh, '/assets/')) {
          const canonicalPath = new URL(event.request.url).pathname
          event.waitUntil(boundedCachePut(cache, canonicalPath, fresh.clone()))
        }
        return fresh
      })(),
    )
    return
  }

  if (strategy === 'stale-while-revalidate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME).catch(() => undefined)
        const cached = cache
          ? await cache.match(event.request, { ignoreSearch: true }).catch(() => undefined)
          : undefined
        const networkPromise = fetch(event.request)
          .then(async (fresh) => {
            if (cache && isCacheableResponse(fresh, '/')) {
              const canonicalPath = new URL(event.request.url).pathname
              await boundedCachePut(cache, canonicalPath, fresh.clone())
            }
            return fresh
          })
          .catch(() => undefined)
        event.waitUntil(networkPromise)
        return cached ?? (await networkPromise) ?? Response.error()
      })(),
    )
    return
  }

  // network-first for '/' and '/index.html' so fresh auth/CSP headers always win online
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME).catch(() => undefined)
      try {
        const fresh = await fetch(event.request)
        if (cache && isCacheableResponse(fresh, '/')) {
          event.waitUntil(boundedCachePut(cache, '/', fresh.clone()))
        }
        return fresh
      } catch {
        const cached = cache
          ? ((await cache.match(event.request).catch(() => undefined)) ??
            (await cache.match('/').catch(() => undefined)))
          : undefined
        return cached ?? Response.error()
      }
    })(),
  )
})
