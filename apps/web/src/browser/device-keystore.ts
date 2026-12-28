import type { RemoteAddedHost } from '@pact/contracts'
import type { RemoteClientIdentity } from '@pact/remote-client'

import {
  generatePortableWebClientIdentity,
  restorePortableWebClientIdentity,
} from '@pact/remote-client'

export const WEB_KEYSTORE_DB_NAME = 'pact-web-keystore-v1'
export const PACT_WEB_CACHE_PREFIX = 'pact-web-app-shell-'
const STORE_NAME = 'state'
const RECORD_KEY = 'device'

export interface WrappedRelayToken {
  readonly iv: Uint8Array
  readonly ciphertext: Uint8Array
}

export interface WebKeystoreSnapshot {
  readonly temporaryDevice: boolean
  readonly deviceName: string
  readonly identity: RemoteClientIdentity
  readonly relayUrl?: string | undefined
  readonly relayToken?: string | undefined
  readonly addedHosts: readonly RemoteAddedHost[]
  readonly sidebarPeerOrder: readonly string[]
  readonly activeHostId: string | null
}

interface PersistedKeystoreRecord {
  readonly deviceId: string
  readonly ed25519PublicKey: string
  readonly x25519PublicKey: string
  readonly signingKey: CryptoKey
  readonly tokenWrapKey: CryptoKey
  readonly relayUrl?: string | undefined
  readonly wrappedRelayToken?: WrappedRelayToken | undefined
  readonly addedHosts: RemoteAddedHost[]
  readonly sidebarPeerOrder: string[]
  readonly activeHostId: string | null
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function detectBrowserDeviceLabel(temporaryDevice: boolean): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  let browser = 'Browser'
  if (/Edg\//u.test(ua)) browser = 'Edge'
  else if (/Chrome\//u.test(ua) && !/Chromium/u.test(ua)) browser = 'Chrome'
  else if (/Safari\//u.test(ua) && !/Chrome\//u.test(ua)) browser = 'Safari'
  else if (/Firefox\//u.test(ua)) browser = 'Firefox'
  const base = `Pact Web · ${browser}`
  return temporaryDevice ? `${base} [Temporary]` : base
}

function relayOriginAad(relayUrl: string): Uint8Array<ArrayBuffer> {
  const origin = new URL(relayUrl).origin
  const encoded = textEncoder.encode(origin)
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength))
  copy.set(encoded)
  return copy
}

export async function wrapRelayTokenForOrigin(
  wrapKey: CryptoKey,
  relayUrl: string,
  relayToken: string,
): Promise<WrappedRelayToken> {
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const plaintext = textEncoder.encode(relayToken)
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: relayOriginAad(relayUrl) },
    wrapKey,
    plaintext,
  )
  return { iv, ciphertext: new Uint8Array(encrypted) }
}

export async function unwrapRelayTokenForOrigin(
  wrapKey: CryptoKey,
  relayUrl: string,
  wrapped: WrappedRelayToken,
): Promise<string | undefined> {
  try {
    const iv = new Uint8Array(new ArrayBuffer(wrapped.iv.byteLength))
    iv.set(wrapped.iv)
    const ciphertext = new Uint8Array(new ArrayBuffer(wrapped.ciphertext.byteLength))
    ciphertext.set(wrapped.ciphertext)
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: relayOriginAad(relayUrl) },
      wrapKey,
      ciphertext,
    )
    return textDecoder.decode(decrypted)
  } catch {
    return undefined
  }
}

function sameRelayOrigin(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  try {
    return new URL(left).origin === new URL(right).origin
  } catch {
    return false
  }
}

function openKeystoreDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(WEB_KEYSTORE_DB_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME)
      }
    }
    request.addEventListener('blocked', () =>
      reject(new Error('Pact Web keystore upgrade was blocked by another tab.')),
    )
    request.addEventListener('error', () =>
      reject(request.error ?? new Error('Failed to open Pact Web keystore.')),
    )
    request.addEventListener('success', () => {
      const db = request.result
      db.addEventListener('versionchange', () => {
        db.close()
      })
      resolve(db)
    })
  })
}

function readPersistedRecord(db: IDBDatabase): Promise<PersistedKeystoreRecord | undefined> {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY)
      req.addEventListener('error', () =>
        reject(req.error ?? new Error('Failed to read Pact Web keystore.')),
      )
      tx.addEventListener('abort', () =>
        reject(tx.error ?? new Error('Pact Web keystore read transaction aborted.')),
      )
      req.addEventListener('success', () => {
        const value: unknown = req.result
        if (
          value &&
          typeof value === 'object' &&
          'deviceId' in value &&
          typeof value.deviceId === 'string' &&
          'signingKey' in value &&
          'tokenWrapKey' in value
        ) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Validated persisted IndexedDB record shape.
          resolve(value as PersistedKeystoreRecord)
        } else {
          resolve(undefined)
        }
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Failed to read Pact Web keystore.'))
    }
  })
}

function writePersistedRecord(db: IDBDatabase, record: PersistedKeystoreRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      reject(err instanceof Error ? err : new Error('Failed to write Pact Web keystore.'))
    }
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const req = tx.objectStore(STORE_NAME).put(record, RECORD_KEY)
      req.addEventListener('error', () => fail(req.error))
      tx.addEventListener('error', () => fail(tx.error))
      tx.addEventListener('abort', () =>
        fail(tx.error ?? new Error('Pact Web keystore write transaction aborted.')),
      )
      tx.addEventListener('complete', () => {
        if (settled) return
        settled = true
        resolve()
      })
    } catch (error) {
      fail(error)
    }
  })
}

export interface WebDeviceKeystore {
  readonly temporaryDevice: boolean
  getSnapshot(): WebKeystoreSnapshot
  saveRelaySettings(relayUrl: string, relayToken?: string): Promise<WebKeystoreSnapshot>
  clearRelaySettings(): Promise<WebKeystoreSnapshot>
  upsertAddedHost(host: RemoteAddedHost): Promise<WebKeystoreSnapshot>
  removeAddedHost(hostId: string): Promise<WebKeystoreSnapshot>
  setSidebarPeerOrder(order: readonly string[]): Promise<WebKeystoreSnapshot>
  setActiveHostId(hostId: string | null): Promise<WebKeystoreSnapshot>
  close(): void
}

export async function openWebDeviceKeystore(options: {
  readonly temporaryDevice: boolean
  readonly deviceName?: string | undefined
}): Promise<WebDeviceKeystore> {
  const deviceName = options.deviceName ?? detectBrowserDeviceLabel(options.temporaryDevice)

  if (options.temporaryDevice) {
    const portable = await generatePortableWebClientIdentity()
    let relayUrl: string | undefined
    let relayToken: string | undefined
    let addedHosts: RemoteAddedHost[] = []
    let sidebarPeerOrder: string[] = []
    let activeHostId: string | null = null

    const snapshot = (): WebKeystoreSnapshot => ({
      temporaryDevice: true,
      deviceName,
      identity: portable,
      ...(relayUrl ? { relayUrl } : {}),
      ...(relayToken ? { relayToken } : {}),
      addedHosts: [...addedHosts],
      sidebarPeerOrder: [...sidebarPeerOrder],
      activeHostId,
    })

    return {
      temporaryDevice: true,
      getSnapshot: snapshot,
      async saveRelaySettings(nextUrl, nextToken) {
        const keepToken = nextToken === undefined && sameRelayOrigin(relayUrl, nextUrl)
        relayUrl = nextUrl
        relayToken = keepToken ? relayToken : nextToken || undefined
        return snapshot()
      },
      async clearRelaySettings() {
        relayUrl = undefined
        relayToken = undefined
        return snapshot()
      },
      async upsertAddedHost(host) {
        addedHosts = [...addedHosts.filter((entry) => entry.hostId !== host.hostId), host]
        return snapshot()
      },
      async removeAddedHost(hostId) {
        addedHosts = addedHosts.filter((entry) => entry.hostId !== hostId)
        sidebarPeerOrder = sidebarPeerOrder.filter((key) => key !== `remote:${hostId}`)
        if (activeHostId === hostId) activeHostId = null
        return snapshot()
      },
      async setSidebarPeerOrder(order) {
        sidebarPeerOrder = [...order]
        return snapshot()
      },
      async setActiveHostId(hostId) {
        activeHostId = hostId
        return snapshot()
      },
      close() {
        relayToken = undefined
      },
    }
  }

  const db = await openKeystoreDb()
  let record: PersistedKeystoreRecord
  let decryptedRelayToken: string | undefined
  try {
    const existingRecord = await readPersistedRecord(db)
    if (existingRecord) {
      record = existingRecord
    } else {
      const portable = await generatePortableWebClientIdentity()
      const tokenWrapKey = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      )
      record = {
        deviceId: portable.deviceId,
        ed25519PublicKey: portable.ed25519PublicKey,
        x25519PublicKey: portable.x25519PublicKey,
        signingKey: portable.signingKey,
        tokenWrapKey,
        addedHosts: [],
        sidebarPeerOrder: [],
        activeHostId: null,
      }
      await writePersistedRecord(db, record)
    }

    if (record.relayUrl && record.wrappedRelayToken) {
      decryptedRelayToken = await unwrapRelayTokenForOrigin(
        record.tokenWrapKey,
        record.relayUrl,
        record.wrappedRelayToken,
      )
    }
  } catch (error) {
    db.close()
    throw error
  }

  const persistentIdentity = restorePortableWebClientIdentity({
    deviceId: record.deviceId,
    ed25519PublicKey: record.ed25519PublicKey,
    x25519PublicKey: record.x25519PublicKey,
    signingKey: record.signingKey,
  })

  let closed = false
  let writeChain = Promise.resolve()

  const snapshot = (): WebKeystoreSnapshot => ({
    temporaryDevice: false,
    deviceName,
    identity: persistentIdentity,
    ...(record.relayUrl ? { relayUrl: record.relayUrl } : {}),
    ...(decryptedRelayToken ? { relayToken: decryptedRelayToken } : {}),
    addedHosts: [...record.addedHosts],
    sidebarPeerOrder: [...record.sidebarPeerOrder],
    activeHostId: record.activeHostId,
  })

  const commit = (
    buildNext: () => Promise<{
      readonly nextRecord: PersistedKeystoreRecord
      readonly nextToken: string | undefined
    }>,
  ): Promise<WebKeystoreSnapshot> => {
    const run = writeChain.then(async () => {
      if (closed) throw new Error('Pact Web keystore is closed.')
      const { nextRecord, nextToken } = await buildNext()
      if (closed) throw new Error('Pact Web keystore is closed.')
      await writePersistedRecord(db, nextRecord)
      record = nextRecord
      decryptedRelayToken = nextToken
      return snapshot()
    })
    writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  return {
    temporaryDevice: false,
    getSnapshot: snapshot,
    saveRelaySettings(nextUrl, nextToken) {
      return commit(async () => {
        const keepToken = nextToken === undefined && sameRelayOrigin(record.relayUrl, nextUrl)
        const effectiveToken = keepToken ? decryptedRelayToken : nextToken || undefined
        const wrappedRelayToken = effectiveToken
          ? await wrapRelayTokenForOrigin(record.tokenWrapKey, nextUrl, effectiveToken)
          : undefined
        return {
          nextRecord: {
            ...record,
            relayUrl: nextUrl,
            ...(wrappedRelayToken ? { wrappedRelayToken } : { wrappedRelayToken: undefined }),
          },
          nextToken: effectiveToken,
        }
      })
    },
    clearRelaySettings() {
      return commit(async () => ({
        nextRecord: { ...record, relayUrl: undefined, wrappedRelayToken: undefined },
        nextToken: undefined,
      }))
    },
    upsertAddedHost(host) {
      return commit(async () => ({
        nextRecord: {
          ...record,
          addedHosts: [...record.addedHosts.filter((entry) => entry.hostId !== host.hostId), host],
        },
        nextToken: decryptedRelayToken,
      }))
    },
    removeAddedHost(hostId) {
      return commit(async () => ({
        nextRecord: {
          ...record,
          addedHosts: record.addedHosts.filter((entry) => entry.hostId !== hostId),
          sidebarPeerOrder: record.sidebarPeerOrder.filter((key) => key !== `remote:${hostId}`),
          activeHostId: record.activeHostId === hostId ? null : record.activeHostId,
        },
        nextToken: decryptedRelayToken,
      }))
    },
    setSidebarPeerOrder(order) {
      return commit(async () => ({
        nextRecord: { ...record, sidebarPeerOrder: [...order] },
        nextToken: decryptedRelayToken,
      }))
    },
    setActiveHostId(hostId) {
      return commit(async () => ({
        nextRecord: { ...record, activeHostId: hostId },
        nextToken: decryptedRelayToken,
      }))
    },
    close() {
      closed = true
      decryptedRelayToken = undefined
      db.close()
    },
  }
}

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
