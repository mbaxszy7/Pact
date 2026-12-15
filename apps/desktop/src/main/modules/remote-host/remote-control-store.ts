import { app, safeStorage } from 'electron'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  chmodSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'

import type {
  RemoteAddedHost,
  RemoteAuthorizedClient,
  RemoteDevicePlatform,
  RemoteSafeStorageWarning,
  RemoteTerminalAccessMode,
} from '@pact/contracts'
import type { RemoteDeviceIdentityMaterial } from '@pact/remote-relay/crypto'

import {
  REMOTE_MAX_PAIRED_DEVICES,
  remoteAddedHostSchema,
  remoteAuthorizedClientSchema,
  remoteDeviceIdSchema,
  remoteTerminalAccessModeSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'
import { deriveDeviceId, generateDeviceIdentity } from '@pact/remote-relay/crypto'

import type { MacSigningKind } from '../../application-identity'

export interface SecretStorageEncryptOptions {
  readonly allowCreateKey?: boolean | undefined
}

export interface SecretStorageAdapter {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  isCompatibleCiphertext?(encrypted: Buffer): boolean
  encryptString(plainText: string, options?: SecretStorageEncryptOptions): Buffer
  decryptString(encrypted: Buffer): string
}

const LOCAL_SECRET_KEY_FILENAME = 'remote-control.key'
const LOCAL_SECRET_CIPHER_MAGIC = Buffer.from('PACTLOC1', 'ascii')
const LOCAL_SECRET_KEY_BYTES = 32
const LOCAL_SECRET_IV_BYTES = 12
const LOCAL_SECRET_TAG_BYTES = 16
const LOCAL_SECRET_HEADER_BYTES =
  LOCAL_SECRET_CIPHER_MAGIC.length + LOCAL_SECRET_IV_BYTES + LOCAL_SECRET_TAG_BYTES

function isCompatibleLocalCiphertext(encrypted: Buffer): boolean {
  return (
    encrypted.length >= LOCAL_SECRET_HEADER_BYTES &&
    encrypted.subarray(0, LOCAL_SECRET_CIPHER_MAGIC.length).equals(LOCAL_SECRET_CIPHER_MAGIC)
  )
}

function verifyPrivateKeyFd(fd: number): void {
  const stats = fstatSync(fd)
  if (!stats.isFile()) {
    throw new Error('Refusing non-regular local secret key file.')
  }
  if (stats.size !== LOCAL_SECRET_KEY_BYTES) {
    throw new Error('Invalid local secret key length.')
  }
  if (typeof process.getuid === 'function') {
    if (stats.uid !== process.getuid()) {
      throw new Error('Refusing local secret key owned by another user.')
    }
    if ((stats.mode & 0o7777) !== 0o600) {
      fchmodSync(fd, 0o600)
      const tightened = fstatSync(fd)
      if ((tightened.mode & 0o7777) !== 0o600) {
        throw new Error('Refusing local secret key with non-0600 permissions.')
      }
    }
  }
}

function readExistingLocalKey(keyFilePath: string): Buffer {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0
  const nonBlock = fsConstants.O_NONBLOCK ?? 0
  const fd = openSync(keyFilePath, fsConstants.O_RDONLY | noFollow | nonBlock)
  try {
    verifyPrivateKeyFd(fd)
    const existing = readFileSync(fd)
    if (existing.length !== LOCAL_SECRET_KEY_BYTES) {
      throw new Error('Invalid local secret key length.')
    }
    return existing
  } finally {
    closeSync(fd)
  }
}

function loadLocalKey(keyFilePath: string, createIfMissing: boolean): Buffer {
  try {
    return readExistingLocalKey(keyFilePath)
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined
    if (code !== 'ENOENT' || !createIfMissing) {
      throw error
    }
  }

  const key = randomBytes(LOCAL_SECRET_KEY_BYTES)
  const tmpPath = `${keyFilePath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  try {
    mkdirSync(dirname(keyFilePath), { recursive: true, mode: 0o700 })
    const noFollow = fsConstants.O_NOFOLLOW ?? 0
    const fd = openSync(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | noFollow,
      0o600,
    )
    try {
      let written = 0
      while (written < key.length) {
        written += writeSync(fd, key, written, key.length - written, written)
      }
      verifyPrivateKeyFd(fd)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(tmpPath, keyFilePath)
    } catch (linkError) {
      const code =
        linkError && typeof linkError === 'object' && 'code' in linkError
          ? String(linkError.code)
          : undefined
      if (code === 'EEXIST') {
        return readExistingLocalKey(keyFilePath)
      }
      throw linkError
    }
    return key
  } finally {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore if tmp was already cleaned up.
    }
  }
}

/**
 * Per-profile 0o600 AES-256-GCM secret adapter used on macOS for unpackaged dev (`pnpm dev`)
 * and ad-hoc signed (`identity: '-'`) builds, where changing ad-hoc CDHashes otherwise break
 * macOS Keychain ACLs and trigger blocking password prompts on every rebuild or update.
 * Same-user protection relies on POSIX 0o600 permissions + FileVault; Apple Developer ID signed
 * macOS builds, Windows (DPAPI), and Linux (Secret Service) use OS `safeStorage`.
 */
export function createLocalFileSecretStorage(keyFilePath: string): SecretStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'local_file',
    isCompatibleCiphertext: isCompatibleLocalCiphertext,
    encryptString: (plainText: string, options?: SecretStorageEncryptOptions) => {
      const key = loadLocalKey(keyFilePath, options?.allowCreateKey ?? true)
      const iv = randomBytes(LOCAL_SECRET_IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(LOCAL_SECRET_CIPHER_MAGIC)
      const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return Buffer.concat([LOCAL_SECRET_CIPHER_MAGIC, iv, tag, ciphertext])
    },
    decryptString: (encrypted: Buffer) => {
      if (!isCompatibleLocalCiphertext(encrypted)) {
        throw new Error('Incompatible local secret ciphertext format.')
      }
      const key = loadLocalKey(keyFilePath, false)
      const ivStart = LOCAL_SECRET_CIPHER_MAGIC.length
      const tagStart = ivStart + LOCAL_SECRET_IV_BYTES
      const bodyStart = tagStart + LOCAL_SECRET_TAG_BYTES
      const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(ivStart, tagStart))
      decipher.setAAD(LOCAL_SECRET_CIPHER_MAGIC)
      decipher.setAuthTag(encrypted.subarray(tagStart, bodyStart))
      return Buffer.concat([
        decipher.update(encrypted.subarray(bodyStart)),
        decipher.final(),
      ]).toString('utf8')
    },
  }
}

function shouldUseMacAdHocLocalSecretStorage(
  platform: NodeJS.Platform = process.platform,
  macSigning?: MacSigningKind,
  isPackaged?: boolean,
): boolean {
  if (platform !== 'darwin') return false
  if (macSigning === 'ad-hoc') return true
  if (macSigning === 'developer-id') return false
  if (typeof isPackaged === 'boolean') return !isPackaged
  try {
    const electronApp: unknown = app
    return (
      typeof electronApp === 'object' &&
      electronApp !== null &&
      Reflect.get(electronApp, 'isPackaged') === false
    )
  } catch {
    return false
  }
}

export function resolveDefaultSecretStorage(
  userDataDir: string,
  env?: {
    readonly platform?: NodeJS.Platform | undefined
    readonly macSigning?: MacSigningKind | undefined
    readonly isPackaged?: boolean | undefined
    readonly osStorage?: SecretStorageAdapter | undefined
  },
): SecretStorageAdapter {
  if (shouldUseMacAdHocLocalSecretStorage(env?.platform, env?.macSigning, env?.isPackaged)) {
    return createLocalFileSecretStorage(join(userDataDir, LOCAL_SECRET_KEY_FILENAME))
  }
  return env?.osStorage ?? defaultSecretStorage
}

const defaultSecretStorage: SecretStorageAdapter = {
  isEncryptionAvailable: () => {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  },
  getSelectedStorageBackend: () => {
    try {
      const fn: unknown = Reflect.get(safeStorage, 'getSelectedStorageBackend')
      if (typeof fn === 'function') {
        const result: unknown = Reflect.apply(fn, safeStorage, [])
        return typeof result === 'string' ? result : 'unknown'
      }
      return 'unknown'
    } catch {
      return 'unknown'
    }
  },
  encryptString: (plainText: string) => safeStorage.encryptString(plainText),
  decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
}

interface PersistedEncryptedIdentity {
  readonly deviceId: string
  readonly ed25519PublicKey: string
  readonly x25519PublicKey: string
  readonly ed25519PrivateKeyEnc: string
  readonly x25519PrivateKeyEnc: string
}

interface PersistedRemoteControlFile {
  readonly version: 1
  readonly relayUrl?: string | undefined
  readonly relayTokenEnc?: string | undefined
  readonly hostEnabled: boolean
  readonly terminalAccess?: RemoteTerminalAccessMode | undefined
  readonly identity?: PersistedEncryptedIdentity | undefined
  readonly authorizedClients: RemoteAuthorizedClient[]
  readonly addedHosts: RemoteAddedHost[]
  readonly sidebarPeerOrder: string[]
}

export interface RemoteControlStoreSnapshot {
  readonly relayUrl: string | undefined
  readonly relayOrigin: string | undefined
  readonly relayToken: string | undefined
  readonly hasEncryptedRelayToken: boolean
  readonly hasPersistedRelayToken: boolean
  readonly hostEnabled: boolean
  readonly terminalAccess: RemoteTerminalAccessMode
  readonly hostDeviceName: string
  readonly hostPlatform: RemoteDevicePlatform
  readonly safeStorageWarning: RemoteSafeStorageWarning | undefined
  readonly hostDeviceId: string
  readonly identity: RemoteDeviceIdentityMaterial
  readonly authorizedClients: readonly RemoteAuthorizedClient[]
  readonly addedHosts: readonly RemoteAddedHost[]
  readonly sidebarPeerOrder: readonly string[]
}

function resolvePlatform(): RemoteDevicePlatform {
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'win32') return 'win32'
  return 'linux'
}

function resolveHostDeviceName(): string {
  const cleaned = hostname()
    .replace(/\.local$/iu, '')
    .replace(/[\r\n\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, 80)
  return cleaned || 'Pact Desktop'
}

function canSafelyPersistSecrets(adapter: SecretStorageAdapter): {
  readonly safe: boolean
  readonly warning: RemoteSafeStorageWarning | undefined
} {
  if (!adapter.isEncryptionAvailable()) {
    return {
      safe: false,
      warning: 'unavailable',
    }
  }
  const backend = adapter.getSelectedStorageBackend?.()
  if (process.platform === 'linux' && backend === 'basic_text') {
    return {
      safe: false,
      warning: 'insecure_keychain',
    }
  }
  return { safe: true, warning: undefined }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseOpaqueIdentity(raw: unknown): PersistedEncryptedIdentity | undefined {
  if (!isPlainRecord(raw)) return undefined
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId : ''
  const edPub = typeof raw.ed25519PublicKey === 'string' ? raw.ed25519PublicKey : ''
  const xPub = typeof raw.x25519PublicKey === 'string' ? raw.x25519PublicKey : ''
  const edPrivEnc = typeof raw.ed25519PrivateKeyEnc === 'string' ? raw.ed25519PrivateKeyEnc : ''
  const xPrivEnc = typeof raw.x25519PrivateKeyEnc === 'string' ? raw.x25519PrivateKeyEnc : ''
  if (
    !remoteDeviceIdSchema.safeParse(deviceId).success ||
    !edPub ||
    !xPub ||
    !edPrivEnc ||
    !xPrivEnc
  ) {
    return undefined
  }
  try {
    if (deriveDeviceId(edPub) !== deviceId) return undefined
  } catch {
    return undefined
  }
  return {
    deviceId,
    ed25519PublicKey: edPub,
    x25519PublicKey: xPub,
    ed25519PrivateKeyEnc: edPrivEnc,
    x25519PrivateKeyEnc: xPrivEnc,
  }
}

/**
 * Owns atomic 0o600 persistence of Remote Control config, paired devices, and OS-encrypted keys
 * in `<userData>/remote-control.json` (zero SQLite migration, lazy Keychain unlock).
 *
 * Key invariants:
 * - Cold boot with no configured Relay makes ZERO `safeStorage`/Keychain calls and zero writes.
 * - Opaque persisted ciphertext (`cachedIdentityEnc`, `cachedRelayTokenEnc`) is preserved verbatim
 *   across metadata saves even if OS decryption/encryption temporarily fails.
 * - `persist()` returns an explicit boolean; revocation retries cleanly after disk failure.
 */
export class RemoteControlStore {
  private readonly filePath: string
  private readonly secretStorage: SecretStorageAdapter
  private readonly hostDeviceName: string
  private readonly hostPlatform: RemoteDevicePlatform
  private secretSafety:
    | { readonly safe: boolean; readonly warning: RemoteSafeStorageWarning | undefined }
    | undefined

  private relayUrl: string | undefined
  private relayOrigin: string | undefined
  private relayToken: string | undefined
  private cachedRelayTokenEnc: string | undefined
  private relayTokenUnlocked = false
  private hostEnabled = false
  private terminalAccess: RemoteTerminalAccessMode = 'readonly'
  private identity: RemoteDeviceIdentityMaterial | undefined
  private ephemeralIdentity: RemoteDeviceIdentityMaterial | undefined
  private cachedIdentityEnc: PersistedEncryptedIdentity | undefined
  private authorizedClients: RemoteAuthorizedClient[] = []
  private readonly pendingRevokedClientIds = new Set<string>()
  private addedHosts: RemoteAddedHost[] = []
  private sidebarPeerOrder: string[] = []

  constructor(options: {
    readonly userDataDir: string
    readonly macSigning?: MacSigningKind | undefined
    readonly secretStorage?: SecretStorageAdapter | undefined
    readonly hostDeviceName?: string | undefined
    readonly hostPlatform?: RemoteDevicePlatform | undefined
  }) {
    this.filePath = join(options.userDataDir, 'remote-control.json')
    this.secretStorage =
      options.secretStorage ??
      resolveDefaultSecretStorage(options.userDataDir, { macSigning: options.macSigning })
    this.hostDeviceName = options.hostDeviceName ?? resolveHostDeviceName()
    this.hostPlatform = options.hostPlatform ?? resolvePlatform()
    this.loadInitialState()
  }

  private shouldAutoUnlockSecrets(): boolean {
    return Boolean(this.relayUrl && this.hostEnabled)
  }

  private isStoredCiphertextCompatible(encoded: string | undefined): boolean {
    if (!encoded) return false
    if (!this.secretStorage.isCompatibleCiphertext) return true
    try {
      return this.secretStorage.isCompatibleCiphertext(Buffer.from(encoded, 'base64'))
    } catch {
      return false
    }
  }

  private hasAnyCompatibleCachedIdentityField(): boolean {
    return Boolean(
      this.cachedIdentityEnc &&
      (this.isStoredCiphertextCompatible(this.cachedIdentityEnc.ed25519PrivateKeyEnc) ||
        this.isStoredCiphertextCompatible(this.cachedIdentityEnc.x25519PrivateKeyEnc)),
    )
  }

  private resolveSecretSafety(): {
    readonly safe: boolean
    readonly warning: RemoteSafeStorageWarning | undefined
  } {
    if (!this.secretSafety || this.secretSafety.warning === 'encryption_failed') {
      this.secretSafety = canSafelyPersistSecrets(this.secretStorage)
    }
    return this.secretSafety
  }

  /**
   * Unlocks persisted identity and relay token via OS Keychain on demand.
   * Never overwrites existing opaque ciphertext if OS decryption fails temporarily.
   */
  ensureSecretsUnlocked(): boolean {
    let ok = true
    if (this.cachedRelayTokenEnc && !this.relayTokenUnlocked) {
      if (this.resolveSecretSafety().safe) {
        try {
          const decrypted = this.secretStorage.decryptString(
            Buffer.from(this.cachedRelayTokenEnc, 'base64'),
          )
          this.relayToken = decrypted.trim() || undefined
          this.relayTokenUnlocked = true
        } catch {
          ok = false
        }
      } else {
        ok = false
      }
    }

    if (!this.identity && this.cachedIdentityEnc) {
      if (this.resolveSecretSafety().safe) {
        try {
          const edPrivDer = this.secretStorage.decryptString(
            Buffer.from(this.cachedIdentityEnc.ed25519PrivateKeyEnc, 'base64'),
          )
          const xPrivDer = this.secretStorage.decryptString(
            Buffer.from(this.cachedIdentityEnc.x25519PrivateKeyEnc, 'base64'),
          )
          this.identity = {
            deviceId: this.cachedIdentityEnc.deviceId,
            ed25519PublicKey: this.cachedIdentityEnc.ed25519PublicKey,
            ed25519PrivateKeyDer: edPrivDer,
            x25519PublicKey: this.cachedIdentityEnc.x25519PublicKey,
            x25519PrivateKeyDer: xPrivDer,
          }
          this.ephemeralIdentity = undefined
        } catch {
          ok = false
        }
      } else {
        ok = false
      }
    }

    if (!this.identity && !this.cachedIdentityEnc) {
      this.identity = generateDeviceIdentity()
    } else if (!this.identity && !this.ephemeralIdentity) {
      // Ephemeral in-memory fallback while persisted ciphertext is temporarily undecryptable.
      // Preserves `this.identity = undefined` and `cachedIdentityEnc` untouched so future unlock succeeds.
      this.ephemeralIdentity = generateDeviceIdentity()
    }
    return ok
  }

  getSnapshot(): RemoteControlStoreSnapshot {
    if (!this.identity && !this.cachedIdentityEnc) {
      this.identity = generateDeviceIdentity()
    }
    const hostDeviceId = this.cachedIdentityEnc?.deviceId ?? this.identity!.deviceId
    return {
      relayUrl: this.relayUrl,
      relayOrigin: this.relayOrigin,
      relayToken: this.relayToken,
      hasEncryptedRelayToken: Boolean(
        this.relayToken || this.isStoredCiphertextCompatible(this.cachedRelayTokenEnc),
      ),
      hasPersistedRelayToken: Boolean(this.relayToken || this.cachedRelayTokenEnc),
      hostEnabled: this.hostEnabled,
      terminalAccess: this.terminalAccess,
      hostDeviceName: this.hostDeviceName,
      hostPlatform: this.hostPlatform,
      safeStorageWarning: this.secretSafety?.warning,
      hostDeviceId,
      identity: this.identity ?? this.resolveSnapshotIdentity(),
      authorizedClients: [...this.authorizedClients],
      addedHosts: [...this.addedHosts],
      sidebarPeerOrder: [...this.sidebarPeerOrder],
    }
  }

  private resolveSnapshotIdentity(): RemoteDeviceIdentityMaterial {
    if (this.identity) return this.identity
    if (this.shouldAutoUnlockSecrets()) {
      this.ensureSecretsUnlocked()
      if (this.identity) return this.identity
    }
    if (!this.ephemeralIdentity) {
      this.ephemeralIdentity = generateDeviceIdentity()
    }
    return this.ephemeralIdentity
  }

  setRelayConfig(
    relayUrl: string,
    relayToken: string | undefined,
    options?: { readonly keepExistingEncryptedToken?: boolean | undefined },
  ): boolean {
    const validated = validateRemoteRelayUrl(relayUrl)
    if (!validated.ok) throw new Error(validated.reason)
    const keepEncrypted = options?.keepExistingEncryptedToken === true
    const normalizedToken = keepEncrypted ? this.relayToken : relayToken?.trim() || undefined
    const prev = {
      relayUrl: this.relayUrl,
      relayOrigin: this.relayOrigin,
      relayToken: this.relayToken,
      cachedRelayTokenEnc: this.cachedRelayTokenEnc,
      relayTokenUnlocked: this.relayTokenUnlocked,
      identity: this.identity,
      ephemeralIdentity: this.ephemeralIdentity,
      cachedIdentityEnc: this.cachedIdentityEnc,
    }
    if (!keepEncrypted && (normalizedToken !== this.relayToken || !normalizedToken)) {
      this.cachedRelayTokenEnc = undefined
    }
    // Explicitly saving new Relay credentials on an unpaired profile whose persisted identity
    // belongs to an incompatible legacy backend (e.g. old macOS Keychain v10 under dev file store)
    // rotates cleanly to a fresh identity encrypted by the active backend.
    if (
      !keepEncrypted &&
      !this.identity &&
      this.cachedIdentityEnc &&
      !this.hasAnyCompatibleCachedIdentityField() &&
      this.authorizedClients.length === 0 &&
      this.addedHosts.length === 0
    ) {
      this.cachedIdentityEnc = undefined
      this.identity = generateDeviceIdentity()
      this.ephemeralIdentity = undefined
    }
    this.relayUrl = validated.value.normalizedUrl
    this.relayOrigin = validated.value.relayOrigin
    this.relayToken = normalizedToken
    if (!keepEncrypted) {
      this.relayTokenUnlocked = true
    }
    if (!this.persist()) {
      this.relayUrl = prev.relayUrl
      this.relayOrigin = prev.relayOrigin
      this.relayToken = prev.relayToken
      this.cachedRelayTokenEnc = prev.cachedRelayTokenEnc
      this.relayTokenUnlocked = prev.relayTokenUnlocked
      this.identity = prev.identity
      this.ephemeralIdentity = prev.ephemeralIdentity
      this.cachedIdentityEnc = prev.cachedIdentityEnc
      return false
    }
    return true
  }

  clearRelayConfig(): boolean {
    this.relayUrl = undefined
    this.relayOrigin = undefined
    this.relayToken = undefined
    this.cachedRelayTokenEnc = undefined
    this.relayTokenUnlocked = true
    this.hostEnabled = false
    return this.persist()
  }

  setHostEnabled(enabled: boolean): boolean {
    const prev = this.hostEnabled
    this.hostEnabled = enabled
    const committed = this.persist()
    if (!committed && enabled) {
      // Never enable Host if persisting state failed; disabling stays enforced in memory.
      this.hostEnabled = prev
    }
    return committed
  }

  setTerminalAccess(access: RemoteTerminalAccessMode): boolean {
    const rank: Record<RemoteTerminalAccessMode, number> = { off: 0, readonly: 1, interactive: 2 }
    const prev = this.terminalAccess
    this.terminalAccess = access
    const committed = this.persist()
    if (!committed && rank[access] > rank[prev]) {
      // Never widen terminal access if disk persist failed; narrowing stays enforced in memory.
      this.terminalAccess = prev
    }
    return committed
  }

  upsertAuthorizedClient(
    client: RemoteAuthorizedClient,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: 'device_limit' | 'persist_failed' } {
    const parsed = remoteAuthorizedClientSchema.parse(client)
    const prev = [...this.authorizedClients]
    const idx = this.authorizedClients.findIndex((item) => item.deviceId === parsed.deviceId)
    if (idx >= 0) {
      this.authorizedClients[idx] = parsed
    } else {
      if (this.authorizedClients.length >= REMOTE_MAX_PAIRED_DEVICES) {
        return { ok: false, reason: 'device_limit' }
      }
      this.authorizedClients.push(parsed)
    }
    if (!this.persist()) {
      this.authorizedClients = prev
      return { ok: false, reason: 'persist_failed' }
    }
    this.pendingRevokedClientIds.delete(parsed.deviceId)
    return { ok: true }
  }

  touchAuthorizedClient(deviceId: string, lastSeenAt: string): void {
    const target = this.authorizedClients.find((item) => item.deviceId === deviceId)
    if (!target) return
    target.lastSeenAt = lastSeenAt
    this.persist()
  }

  removeAuthorizedClient(deviceId: string): {
    readonly removed: boolean
    readonly persisted: boolean
  } {
    const before = this.authorizedClients.length
    this.authorizedClients = this.authorizedClients.filter((item) => item.deviceId !== deviceId)
    const removedNow = this.authorizedClients.length !== before
    const retryingPending = this.pendingRevokedClientIds.has(deviceId)
    if (!removedNow && !retryingPending) {
      return { removed: false, persisted: true }
    }
    // Always block access in memory immediately; track pending revocation if disk persist fails.
    this.pendingRevokedClientIds.add(deviceId)
    const persisted = this.persist()
    if (persisted) {
      this.pendingRevokedClientIds.clear()
    }
    return { removed: true, persisted }
  }

  upsertAddedHost(
    host: RemoteAddedHost,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: 'device_limit' | 'persist_failed' } {
    const parsed = remoteAddedHostSchema.parse(host)
    const prev = [...this.addedHosts]
    const idx = this.addedHosts.findIndex((item) => item.hostId === parsed.hostId)
    if (idx >= 0) {
      this.addedHosts[idx] = parsed
    } else {
      if (this.addedHosts.length >= REMOTE_MAX_PAIRED_DEVICES) {
        return { ok: false, reason: 'device_limit' }
      }
      this.addedHosts.push(parsed)
    }
    if (!this.persist()) {
      this.addedHosts = prev
      return { ok: false, reason: 'persist_failed' }
    }
    return { ok: true }
  }

  removeAddedHost(hostId: string): { readonly removed: boolean; readonly persisted: boolean } {
    const before = this.addedHosts.length
    this.addedHosts = this.addedHosts.filter((item) => item.hostId !== hostId)
    if (this.addedHosts.length === before) return { removed: false, persisted: true }
    this.sidebarPeerOrder = this.sidebarPeerOrder.filter((entry) => entry !== `remote:${hostId}`)
    const persisted = this.persist()
    return { removed: true, persisted }
  }

  setSidebarPeerOrder(order: readonly string[]): boolean {
    this.sidebarPeerOrder = [...new Set(order)].slice(0, 256)
    return this.persist()
  }

  private loadInitialState(): void {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isPlainRecord(parsed) || parsed.version !== 1) {
        return
      }

      if (typeof parsed.relayUrl === 'string') {
        const validated = validateRemoteRelayUrl(parsed.relayUrl)
        if (validated.ok) {
          this.relayUrl = validated.value.normalizedUrl
          this.relayOrigin = validated.value.relayOrigin
        }
      }
      if (typeof parsed.relayTokenEnc === 'string' && parsed.relayTokenEnc.length > 0) {
        this.cachedRelayTokenEnc = parsed.relayTokenEnc
      }
      this.hostEnabled = parsed.hostEnabled === true && Boolean(this.relayUrl)
      const parsedAccess = remoteTerminalAccessModeSchema.safeParse(parsed.terminalAccess)
      this.terminalAccess = parsedAccess.success ? parsedAccess.data : 'readonly'

      if (Array.isArray(parsed.authorizedClients)) {
        for (const item of parsed.authorizedClients.slice(0, REMOTE_MAX_PAIRED_DEVICES)) {
          const checked = remoteAuthorizedClientSchema.safeParse(item)
          if (checked.success) this.authorizedClients.push(checked.data)
        }
      }
      if (Array.isArray(parsed.addedHosts)) {
        for (const item of parsed.addedHosts.slice(0, REMOTE_MAX_PAIRED_DEVICES)) {
          const checked = remoteAddedHostSchema.safeParse(item)
          if (checked.success) this.addedHosts.push(checked.data)
        }
      }
      if (Array.isArray(parsed.sidebarPeerOrder)) {
        this.sidebarPeerOrder = parsed.sidebarPeerOrder
          .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
          .slice(0, 256)
      }

      this.cachedIdentityEnc = parseOpaqueIdentity(parsed.identity)

      // Zero Keychain / safeStorage calls when Remote Control is unconfigured or host is disabled.
      if (this.shouldAutoUnlockSecrets()) {
        this.ensureSecretsUnlocked()
      }
    } catch {
      // Unconfigured local-only startup: zero Keychain calls and zero disk writes.
    }
  }

  private collectPreservedCompatibleCiphertexts(): Buffer[] {
    if (!this.secretStorage.isCompatibleCiphertext) return []
    const candidates = [
      this.cachedRelayTokenEnc,
      this.cachedIdentityEnc?.ed25519PrivateKeyEnc,
      this.cachedIdentityEnc?.x25519PrivateKeyEnc,
    ]
    const preserved: Buffer[] = []
    for (const encoded of candidates) {
      if (!encoded) continue
      try {
        const buf = Buffer.from(encoded, 'base64')
        if (this.secretStorage.isCompatibleCiphertext(buf)) {
          preserved.push(buf)
        }
      } catch {
        // Ignore malformed base64; handled by compatibility checks.
      }
    }
    return preserved
  }

  private ensureEncryptedSecrets(): boolean {
    if (!this.cachedIdentityEnc && !this.identity && (this.relayUrl || this.hostEnabled)) {
      this.identity = generateDeviceIdentity()
    }
    const needTokenEncrypt = Boolean(this.relayToken && !this.cachedRelayTokenEnc)
    const needIdentityEncrypt = Boolean(!this.cachedIdentityEnc && this.identity)
    if (!needTokenEncrypt && !needIdentityEncrypt) return true

    const safety = this.resolveSecretSafety()
    if (!safety.safe) return true

    // Never silently mint a new profile key or mix two keys when any preserved field already uses this backend.
    const preservedCompatible = this.collectPreservedCompatibleCiphertexts()
    const preservesExisting =
      preservedCompatible.length > 0 ||
      this.isStoredCiphertextCompatible(this.cachedRelayTokenEnc) ||
      this.hasAnyCompatibleCachedIdentityField()
    const allowCreateKey = !preservesExisting

    for (const preservedBlob of preservedCompatible) {
      try {
        this.secretStorage.decryptString(preservedBlob)
      } catch {
        this.secretSafety = { safe: false, warning: 'encryption_failed' }
        return false
      }
    }

    let nextRelayTokenEnc = this.cachedRelayTokenEnc
    let nextIdentityEnc = this.cachedIdentityEnc

    if (needTokenEncrypt && this.relayToken) {
      try {
        nextRelayTokenEnc = this.secretStorage
          .encryptString(this.relayToken, { allowCreateKey })
          .toString('base64')
      } catch {
        this.secretSafety = { safe: false, warning: 'encryption_failed' }
        return false
      }
    }

    if (needIdentityEncrypt && this.identity) {
      try {
        nextIdentityEnc = {
          deviceId: this.identity.deviceId,
          ed25519PublicKey: this.identity.ed25519PublicKey,
          x25519PublicKey: this.identity.x25519PublicKey,
          ed25519PrivateKeyEnc: this.secretStorage
            .encryptString(this.identity.ed25519PrivateKeyDer, { allowCreateKey })
            .toString('base64'),
          x25519PrivateKeyEnc: this.secretStorage
            .encryptString(this.identity.x25519PrivateKeyDer, { allowCreateKey })
            .toString('base64'),
        }
      } catch {
        this.secretSafety = { safe: false, warning: 'encryption_failed' }
        return false
      }
    }

    this.cachedRelayTokenEnc = nextRelayTokenEnc
    this.cachedIdentityEnc = nextIdentityEnc
    return true
  }

  private persist(): boolean {
    if (!this.ensureEncryptedSecrets()) {
      return false
    }
    const payload: PersistedRemoteControlFile = {
      version: 1,
      ...(this.relayUrl ? { relayUrl: this.relayUrl } : {}),
      ...(this.cachedRelayTokenEnc ? { relayTokenEnc: this.cachedRelayTokenEnc } : {}),
      hostEnabled: this.hostEnabled,
      terminalAccess: this.terminalAccess,
      ...(this.cachedIdentityEnc ? { identity: this.cachedIdentityEnc } : {}),
      authorizedClients: this.authorizedClients,
      addedHosts: this.addedHosts,
      sidebarPeerOrder: this.sidebarPeerOrder,
    }

    const tmpPath = `${this.filePath}.${String(process.pid)}.tmp`
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      try {
        chmodSync(tmpPath, 0o600)
      } catch {
        // Ignore on filesystems without POSIX mode bits (Windows)
      }
      renameSync(tmpPath, this.filePath)
      return true
    } catch {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Ignore cleanup failure
      }
      return false
    }
  }
}
