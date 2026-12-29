export const WEB_KEYSTORE_DB_NAME = 'pact-web-keystore-v1'
export const PACT_WEB_CACHE_PREFIX = 'pact-web-app-shell-'

export async function forgetBrowserStorage(): Promise<{ readonly ok: boolean }> {
  let dbDeleted = true
  if (typeof indexedDB !== 'undefined') {
    dbDeleted = await new Promise<boolean>((resolve) => {
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(ok)
      }
      // Wait for versionchange to close open handles; timeout/error/blocked must NOT report success.
      const timer = setTimeout(() => done(false), 3_000)
      try {
        const req = indexedDB.deleteDatabase(WEB_KEYSTORE_DB_NAME)
        req.addEventListener('success', () => done(true))
        req.addEventListener('error', () => done(false))
      } catch {
        done(false)
      }
    })
  }
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key?.startsWith('pact-web:')) keys.push(key)
    }
    for (const key of keys) localStorage.removeItem(key)
  } catch {
    // Ignore storage errors in restricted environments.
  }
  try {
    const keys: string[] = []
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i)
      if (key?.startsWith('pact-web:')) keys.push(key)
    }
    for (const key of keys) sessionStorage.removeItem(key)
  } catch {
    // Ignore storage errors.
  }
  try {
    if (typeof caches !== 'undefined') {
      const cacheNames = await caches.keys()
      await Promise.all(
        cacheNames
          .filter((name) => name.startsWith(PACT_WEB_CACHE_PREFIX))
          .map((name) => caches.delete(name)),
      )
    }
  } catch {
    // Ignore Cache Storage errors.
  }
  return { ok: dbDeleted }
}
