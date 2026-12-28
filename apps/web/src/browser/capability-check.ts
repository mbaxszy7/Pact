export interface BrowserCapabilities {
  readonly secureContext: boolean
  readonly webCryptoSupported: boolean
  readonly workerSupported: boolean
  readonly persistentCryptoKeySupported: boolean
}

const PROBE_DB_NAME = 'pact-web-cap-probe-v1'
const IDB_PROBE_TIMEOUT_MS = 2_000

async function testWebCryptoSupport(): Promise<boolean> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return false
  try {
    const ed = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
    if (!ed || typeof ed !== 'object' || !('privateKey' in ed)) return false
    const x25519 = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])
    if (!x25519 || typeof x25519 !== 'object' || !('privateKey' in x25519)) return false
    const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    return Boolean(aes)
  } catch {
    return false
  }
}

export async function testIndexedDbCryptoKeyPersistence(
  timeoutMs = IDB_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (typeof indexedDB === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) {
    return false
  }
  try {
    const ed = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
    if (!ed || typeof ed !== 'object' || !('privateKey' in ed)) return false
    const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    const payload = { signingKey: ed.privateKey, tokenWrapKey: aes }
    const ok = await new Promise<boolean>((resolve) => {
      let settled = false
      let openDb: IDBDatabase | undefined
      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          openDb?.close()
        } catch {
          // Ignore close errors.
        }
        resolve(value)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      const openReq = indexedDB.open(PROBE_DB_NAME, 1)
      openReq.addEventListener('upgradeneeded', () => {
        if (!openReq.result.objectStoreNames.contains('probe')) {
          openReq.result.createObjectStore('probe')
        }
      })
      openReq.addEventListener('blocked', () => finish(false))
      openReq.addEventListener('error', () => finish(false))
      openReq.addEventListener('success', () => {
        if (settled) {
          openReq.result.close()
          return
        }
        const db = openReq.result
        openDb = db
        db.addEventListener('versionchange', () => {
          db.close()
          finish(false)
        })
        try {
          const tx = db.transaction('probe', 'readwrite')
          tx.objectStore('probe').put(payload, 'k')
          tx.addEventListener('abort', () => finish(false))
          tx.addEventListener('error', () => finish(false))
          tx.addEventListener('complete', () => {
            if (settled) return
            try {
              const readTx = db.transaction('probe', 'readonly')
              const getReq = readTx.objectStore('probe').get('k')
              readTx.addEventListener('abort', () => finish(false))
              readTx.addEventListener('error', () => finish(false))
              getReq.addEventListener('error', () => finish(false))
              getReq.addEventListener('success', () => {
                const stored: unknown = getReq.result
                const valid = Boolean(
                  stored &&
                  typeof stored === 'object' &&
                  'signingKey' in stored &&
                  'tokenWrapKey' in stored &&
                  stored.signingKey &&
                  stored.tokenWrapKey,
                )
                finish(valid)
              })
            } catch {
              finish(false)
            }
          })
        } catch {
          finish(false)
        }
      })
    })
    try {
      indexedDB.deleteDatabase(PROBE_DB_NAME)
    } catch {
      // Ignore probe cleanup failure.
    }
    return ok
  } catch {
    return false
  }
}

export async function checkBrowserCapabilities(options?: {
  readonly probeIndexedDb?: boolean | undefined
}): Promise<BrowserCapabilities> {
  const secureContext = typeof window !== 'undefined' && window.isSecureContext
  const workerSupported = typeof Worker === 'function'
  if (!secureContext || !workerSupported) {
    return {
      secureContext,
      webCryptoSupported: false,
      workerSupported,
      persistentCryptoKeySupported: false,
    }
  }
  const webCryptoSupported = await testWebCryptoSupport()
  const shouldProbeIdb = options?.probeIndexedDb ?? true
  const persistentCryptoKeySupported =
    webCryptoSupported && shouldProbeIdb ? await testIndexedDbCryptoKeyPersistence() : false
  return {
    secureContext,
    webCryptoSupported,
    workerSupported,
    persistentCryptoKeySupported,
  }
}
