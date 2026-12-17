import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRemoteRelayServer } from '@pact/remote-relay'
import { generateDeviceIdentity } from '@pact/remote-relay/crypto'

import type { UtilityProcessClient } from '../../utility-process/client'

import {
  createLocalFileSecretStorage,
  RemoteControlStore,
  resolveDefaultSecretStorage,
  type SecretStorageAdapter,
} from './remote-control-store'
import { RemoteHostService } from './remote-host-service'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-remote-store-test-'))
  tempDirs.push(dir)
  return dir
}

function stubUtilityClient(overrides: Partial<UtilityProcessClient>): UtilityProcessClient {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test double implements the UtilityProcessClient surface under test.
  return new Proxy(overrides, {
    get(target, prop) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop)
      return () =>
        Promise.resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'stub' } })
    },
  }) as unknown as UtilityProcessClient
}

function readJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object.')
  }
  return Object.fromEntries(Object.entries(parsed))
}

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('RemoteControlStore secret storage', () => {
  it('selects local file storage for macOS unpackaged and ad-hoc packaged builds, and OS safeStorage for Developer ID macOS, Windows, and Linux', async () => {
    const dir = await makeTempDir()
    const osStorage: SecretStorageAdapter = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'keychain',
      encryptString: (text) => Buffer.from(`os:${text}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^os:/u, ''),
    }

    const macDev = resolveDefaultSecretStorage(dir, {
      platform: 'darwin',
      isPackaged: false,
      osStorage,
    })
    expect(macDev.getSelectedStorageBackend?.()).toBe('local_file')
    expect(macDev).not.toBe(osStorage)

    const macPackagedAdHoc = resolveDefaultSecretStorage(dir, {
      platform: 'darwin',
      isPackaged: true,
      macSigning: 'ad-hoc',
      osStorage,
    })
    expect(macPackagedAdHoc.getSelectedStorageBackend?.()).toBe('local_file')
    expect(macPackagedAdHoc).not.toBe(osStorage)

    expect(
      resolveDefaultSecretStorage(dir, {
        platform: 'darwin',
        isPackaged: true,
        macSigning: 'developer-id',
        osStorage,
      }),
    ).toBe(osStorage)
    expect(
      resolveDefaultSecretStorage(dir, { platform: 'darwin', isPackaged: true, osStorage }),
    ).toBe(osStorage)
    expect(
      resolveDefaultSecretStorage(dir, {
        platform: 'win32',
        isPackaged: false,
        macSigning: 'ad-hoc',
        osStorage,
      }),
    ).toBe(osStorage)
    expect(
      resolveDefaultSecretStorage(dir, { platform: 'linux', isPackaged: false, osStorage }),
    ).toBe(osStorage)
  })

  it('encrypts/decrypts lazily with a local AES-256-GCM key file and rejects tampered, truncated, or legacy blobs', async () => {
    const dir = await makeTempDir()
    const keyPath = join(dir, 'remote-control.key')
    const storage = createLocalFileSecretStorage(keyPath)

    expect(storage.isEncryptionAvailable()).toBe(true)
    await expect(lstat(keyPath)).rejects.toThrow(/ENOENT/u)

    const enc1 = storage.encryptString('relay-token-秘密-123')
    const enc2 = storage.encryptString('')
    expect(storage.isCompatibleCiphertext?.(enc1)).toBe(true)
    expect(storage.decryptString(enc1)).toBe('relay-token-秘密-123')
    expect(storage.decryptString(enc2)).toBe('')

    // Tampered ciphertext or legacy safeStorage v10 bytes are rejected cleanly.
    const tampered = Buffer.from(enc1)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
    expect(() => storage.decryptString(tampered)).toThrow(/unable to authenticate/iu)

    const legacyV10 = Buffer.from('v10legacy-keychain-blob', 'utf8')
    expect(storage.isCompatibleCiphertext?.(legacyV10)).toBe(false)
    expect(() => storage.decryptString(legacyV10)).toThrow(/Incompatible local secret/u)

    // Corrupted key file length is rejected.
    await writeFile(keyPath, Buffer.alloc(16, 1), { mode: 0o600 })
    expect(() => storage.decryptString(enc1)).toThrow(/Invalid local secret key/u)
  })

  it.skipIf(process.platform === 'win32')(
    'enforces 0o600 permissions on the local dev key file and refuses symlinks',
    async () => {
      const dir = await makeTempDir()
      const keyPath = join(dir, 'remote-control.key')
      const storage = createLocalFileSecretStorage(keyPath)
      const enc = storage.encryptString('secret-payload')

      const stats = await lstat(keyPath)
      expect(stats.mode & 0o777).toBe(0o600)

      // Loose or non-0600 permissions (0644, 0700, 0400) are tightened to exact 0600 on read.
      await chmod(keyPath, 0o644)
      expect(storage.decryptString(enc)).toBe('secret-payload')
      expect((await lstat(keyPath)).mode & 0o7777).toBe(0o600)

      await chmod(keyPath, 0o700)
      expect(storage.decryptString(enc)).toBe('secret-payload')
      expect((await lstat(keyPath)).mode & 0o7777).toBe(0o600)

      await chmod(keyPath, 0o400)
      expect(storage.decryptString(enc)).toBe('secret-payload')
      expect((await lstat(keyPath)).mode & 0o7777).toBe(0o600)

      // Symlink key files are refused via O_NOFOLLOW.
      const realKey = join(dir, 'outside.key')
      const symlinkKey = join(dir, 'symlink.key')
      await writeFile(realKey, await readFile(keyPath), { mode: 0o600 })
      await symlink(realKey, symlinkKey)
      const symlinkStorage = createLocalFileSecretStorage(symlinkKey)
      expect(() => symlinkStorage.decryptString(enc)).toThrow(/ELOOP/u)
    },
  )

  it('preserves legacy v10 ciphertext verbatim on host disable, blocks unauthenticated connect, and heals unpaired dev profiles on explicit save', async () => {
    const dir = await makeTempDir()
    const keyPath = join(dir, 'remote-control.dev.key')
    const devStorage = createLocalFileSecretStorage(keyPath)

    const legacyIdentity = generateDeviceIdentity()
    const legacyTokenEnc = Buffer.from('v10legacy-token-ciphertext', 'utf8').toString('base64')
    const legacyEdPrivEnc = Buffer.from('v10legacy-ed-priv', 'utf8').toString('base64')
    const legacyXPrivEnc = Buffer.from('v10legacy-x-priv', 'utf8').toString('base64')

    await writeFile(
      join(dir, 'remote-control.json'),
      JSON.stringify({
        version: 1,
        relayUrl: 'ws://127.0.0.1:9/v1',
        relayTokenEnc: legacyTokenEnc,
        hostEnabled: true,
        identity: {
          deviceId: legacyIdentity.deviceId,
          ed25519PublicKey: legacyIdentity.ed25519PublicKey,
          x25519PublicKey: legacyIdentity.x25519PublicKey,
          ed25519PrivateKeyEnc: legacyEdPrivEnc,
          x25519PrivateKeyEnc: legacyXPrivEnc,
        },
        authorizedClients: [],
        addedHosts: [],
        sidebarPeerOrder: [],
      }),
      { mode: 0o600 },
    )

    const stubUtility = stubUtilityClient({
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: () => () => undefined,
    })

    const service = new RemoteHostService({
      userDataDir: dir,
      utilityClient: stubUtility,
      secretStorage: devStorage,
      powerSave: { start: () => 1, stop: () => undefined },
    })
    try {
      const status = service.getStatus()
      // Cold boot keeps deviceId stable, reports token unset for this backend, and refuses fake-identity connect.
      expect(status.hostDeviceId).toBe(legacyIdentity.deviceId)
      expect(status.hasRelayToken).toBe(false)
      expect(status.relayConnected).toBe(false)
      expect(status.relayErrorCode).toBe('unauthorized')
      await expect(lstat(keyPath)).rejects.toThrow(/ENOENT/u)

      // Disabling Host MUST preserve legacy v10 ciphertext and deviceId verbatim on disk!
      const disableRes = service.setHostEnabled(false)
      expect(disableRes.ok).toBe(true)
      const persistedAfterDisable = readJsonRecord(
        await readFile(join(dir, 'remote-control.json'), 'utf8'),
      )
      const persistedIdentity =
        persistedAfterDisable.identity && typeof persistedAfterDisable.identity === 'object'
          ? persistedAfterDisable.identity
          : {}
      expect(persistedAfterDisable.hostEnabled).toBe(false)
      expect(persistedAfterDisable.relayTokenEnc).toBe(legacyTokenEnc)
      expect(Reflect.get(persistedIdentity, 'deviceId')).toBe(legacyIdentity.deviceId)
      expect(Reflect.get(persistedIdentity, 'ed25519PrivateKeyEnc')).toBe(legacyEdPrivEnc)
      expect(Reflect.get(persistedIdentity, 'x25519PrivateKeyEnc')).toBe(legacyXPrivEnc)
    } finally {
      service.dispose()
    }

    // Explicitly saving new Relay credentials on an unpaired profile heals both token and identity into PACTDEV1.
    const store = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(store.setRelayConfig('ws://127.0.0.1:9/v1', 'fresh-dev-token')).toBe(true)
    const healedDeviceId = store.getSnapshot().hostDeviceId

    const reloaded = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(reloaded.ensureSecretsUnlocked()).toBe(true)
    const reloadedSnap = reloaded.getSnapshot()
    expect(reloadedSnap.relayToken).toBe('fresh-dev-token')
    expect(reloadedSnap.hasEncryptedRelayToken).toBe(true)
    expect(reloadedSnap.hostDeviceId).toBe(healedDeviceId)
    expect(reloadedSnap.identity.deviceId).toBe(healedDeviceId)
  })

  it('refuses minting a mismatched key when PACTDEV1 ciphertext exists but remote-control.dev.key is missing', async () => {
    const dir = await makeTempDir()
    const keyPath = join(dir, 'remote-control.dev.key')
    const devStorage = createLocalFileSecretStorage(keyPath)

    const initial = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(initial.setRelayConfig('wss://relay.example.com/v1', 'original-token')).toBe(true)
    const originalDeviceId = initial.getSnapshot().hostDeviceId
    const originalJson = await readFile(join(dir, 'remote-control.json'), 'utf8')
    const backupKey = await readFile(keyPath)

    // Simulate missing .dev.key while PACTDEV1 remote-control.json remains on disk.
    await rm(keyPath)
    const missingKeyStore = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(missingKeyStore.ensureSecretsUnlocked()).toBe(false)

    // Attempting to save a new token MUST NOT mint a second mismatched key or overwrite remote-control.json.
    expect(missingKeyStore.setRelayConfig('wss://relay.example.com/v1', 'new-token')).toBe(false)
    await expect(lstat(keyPath)).rejects.toThrow(/ENOENT/u)
    expect(await readFile(join(dir, 'remote-control.json'), 'utf8')).toBe(originalJson)

    // Restoring the original key recovers the original token and identity cleanly.
    await writeFile(keyPath, backupKey, { mode: 0o600 })
    const recovered = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(recovered.ensureSecretsUnlocked()).toBe(true)
    expect(recovered.getSnapshot().relayToken).toBe('original-token')
    expect(recovered.getSnapshot().identity.deviceId).toBe(originalDeviceId)

    // Mismatched valid 32-byte key B must also refuse mixed-key writes and preserve original JSON.
    await writeFile(keyPath, Buffer.alloc(32, 0x5a), { mode: 0o600 })
    const wrongKeyStore = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(wrongKeyStore.setRelayConfig('wss://relay.example.com/v1', 'mixed-key-token')).toBe(
      false,
    )
    expect(await readFile(join(dir, 'remote-control.json'), 'utf8')).toBe(originalJson)

    // Restoring key A still recovers everything cleanly.
    await writeFile(keyPath, backupKey, { mode: 0o600 })
    const recoveredAgain = new RemoteControlStore({ userDataDir: dir, secretStorage: devStorage })
    expect(recoveredAgain.ensureSecretsUnlocked()).toBe(true)
    expect(recoveredAgain.getSnapshot().relayToken).toBe('original-token')
    expect(recoveredAgain.getSnapshot().identity.deviceId).toBe(originalDeviceId)
  })

  it('preserves legacy v10 credentials on same-origin save with omitted token and rolls back if .dev.key is corrupted during migration', async () => {
    const dir = await makeTempDir()
    const keyPath = join(dir, 'remote-control.dev.key')
    const devStorage = createLocalFileSecretStorage(keyPath)
    const relay = await createRemoteRelayServer({ host: '127.0.0.1', port: 0 })
    const relayUrl = `ws://127.0.0.1:${String(relay.port)}/v1`

    const legacyIdentity = generateDeviceIdentity()
    const legacyTokenEnc = Buffer.from('v10legacy-token-ciphertext', 'utf8').toString('base64')
    const legacyEdPrivEnc = Buffer.from('v10legacy-ed-priv', 'utf8').toString('base64')
    const legacyXPrivEnc = Buffer.from('v10legacy-x-priv', 'utf8').toString('base64')
    const seededJson = JSON.stringify(
      {
        version: 1,
        relayUrl,
        relayTokenEnc: legacyTokenEnc,
        hostEnabled: false,
        identity: {
          deviceId: legacyIdentity.deviceId,
          ed25519PublicKey: legacyIdentity.ed25519PublicKey,
          x25519PublicKey: legacyIdentity.x25519PublicKey,
          ed25519PrivateKeyEnc: legacyEdPrivEnc,
          x25519PrivateKeyEnc: legacyXPrivEnc,
        },
        authorizedClients: [],
        addedHosts: [],
        sidebarPeerOrder: [],
      },
      null,
      2,
    )
    await writeFile(join(dir, 'remote-control.json'), `${seededJson}\n`, { mode: 0o600 })

    const service = new RemoteHostService({
      userDataDir: dir,
      utilityClient: stubUtilityClient({
        subscribeConversation: () => () => undefined,
        subscribeSessionCatalogPush: () => () => undefined,
      }),
      secretStorage: devStorage,
      powerSave: { start: () => 1, stop: () => undefined },
    })
    try {
      // Same-origin save with omitted relayToken must preserve legacy v10 token & identity verbatim.
      const res = await service.saveRelaySettings({ relayUrl })
      expect(res.ok).toBe(true)
      const afterOmittedSave = readJsonRecord(
        await readFile(join(dir, 'remote-control.json'), 'utf8'),
      )
      const afterIdentity =
        afterOmittedSave.identity && typeof afterOmittedSave.identity === 'object'
          ? afterOmittedSave.identity
          : {}
      expect(afterOmittedSave.relayTokenEnc).toBe(legacyTokenEnc)
      expect(Reflect.get(afterIdentity, 'deviceId')).toBe(legacyIdentity.deviceId)
      expect(Reflect.get(afterIdentity, 'ed25519PrivateKeyEnc')).toBe(legacyEdPrivEnc)
      expect(Reflect.get(afterIdentity, 'x25519PrivateKeyEnc')).toBe(legacyXPrivEnc)
      expect(service.getStatus().hasRelayToken).toBe(false)

      // Corrupted .dev.key (wrong length) during explicit migration must fail & leave JSON intact.
      await writeFile(keyPath, Buffer.alloc(16, 0xaa), { mode: 0o600 })
      const beforeCorruptSave = await readFile(join(dir, 'remote-control.json'), 'utf8')
      const corruptRes = await service.saveRelaySettings({ relayUrl, relayToken: 'new-dev-token' })
      expect(corruptRes.ok).toBe(false)
      expect(await readFile(join(dir, 'remote-control.json'), 'utf8')).toBe(beforeCorruptSave)
    } finally {
      service.dispose()
      await relay.close()
    }
  })

  it('skips OS safeStorage calls on cold boot when host is disabled even with paired addedHosts', async () => {
    const dir = await makeTempDir()
    const isEncryptionAvailable = vi.fn<() => boolean>(() => true)
    const encryptString = vi.fn<(text: string) => Buffer>((text) =>
      Buffer.from(`enc:${text}`, 'utf8'),
    )
    const decryptString = vi.fn<(buf: Buffer) => string>((buf) =>
      buf.toString('utf8').replace(/^enc:/u, ''),
    )
    const spyStorage: SecretStorageAdapter = {
      isEncryptionAvailable,
      getSelectedStorageBackend: () => 'keychain',
      encryptString,
      decryptString,
    }

    const peerIdentity = generateDeviceIdentity()
    const writer = new RemoteControlStore({ userDataDir: dir, secretStorage: spyStorage })
    expect(writer.setRelayConfig('wss://relay.example.com/v1', 'saved-token')).toBe(true)
    expect(
      writer.upsertAddedHost({
        hostId: peerIdentity.deviceId,
        name: 'Mac Studio',
        platform: 'darwin',
        ed25519PublicKey: peerIdentity.ed25519PublicKey,
        x25519PublicKey: peerIdentity.x25519PublicKey,
        pairedAt: '2026-12-11T00:00:00.000Z',
      }),
    ).toEqual({ ok: true })
    const deviceId = writer.getSnapshot().hostDeviceId

    isEncryptionAvailable.mockClear()
    encryptString.mockClear()
    decryptString.mockClear()

    // Idle cold boot (hostEnabled=false, addedHosts=[Mac Studio]) must NOT hit Keychain!
    const idleCold = new RemoteControlStore({ userDataDir: dir, secretStorage: spyStorage })
    const idleSnap = idleCold.getSnapshot()
    expect(idleSnap.relayUrl).toBe('wss://relay.example.com/v1')
    expect(idleSnap.hostEnabled).toBe(false)
    expect(idleSnap.addedHosts).toHaveLength(1)
    expect(idleSnap.hasEncryptedRelayToken).toBe(true)
    expect(idleSnap.hostDeviceId).toBe(deviceId)
    expect(isEncryptionAvailable).not.toHaveBeenCalled()
    expect(encryptString).not.toHaveBeenCalled()
    expect(decryptString).not.toHaveBeenCalled()

    // First explicit unlock on demand decrypts original token & identity cleanly.
    expect(idleCold.ensureSecretsUnlocked()).toBe(true)
    expect(idleCold.getSnapshot().relayToken).toBe('saved-token')
    expect(idleCold.getSnapshot().identity.deviceId).toBe(deviceId)
  })

  it('defaults terminalAccess to readonly, persists transitions, fails closed on off write errors, and rolls back failed widening', async () => {
    const dir = await makeTempDir()
    const storage: SecretStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    }

    const store = new RemoteControlStore({ userDataDir: dir, secretStorage: storage })
    expect(store.getSnapshot().terminalAccess).toBe('readonly')

    expect(store.setTerminalAccess('interactive')).toBe(true)
    expect(store.getSnapshot().terminalAccess).toBe('interactive')

    const reloaded = new RemoteControlStore({ userDataDir: dir, secretStorage: storage })
    expect(reloaded.getSnapshot().terminalAccess).toBe('interactive')

    // Force atomic config write failure across platforms:
    // - POSIX: read-only config directory (chmod 0o500)
    // - Windows: directory blocking the atomic temp file path (EISDIR)
    // - tightening interactive -> readonly and readonly -> off STILL take effect in memory (fail-closed)
    // - widening back to 'readonly' / 'interactive' rolls back to 'off'
    const winTempBlocker = join(dir, `remote-control.json.${String(process.pid)}.tmp`)
    if (process.platform === 'win32') {
      await mkdir(winTempBlocker)
    } else {
      await chmod(dir, 0o500)
    }
    try {
      expect(reloaded.setTerminalAccess('readonly')).toBe(false)
      expect(reloaded.getSnapshot().terminalAccess).toBe('readonly')

      expect(reloaded.setTerminalAccess('interactive')).toBe(false)
      expect(reloaded.getSnapshot().terminalAccess).toBe('readonly')

      expect(reloaded.setTerminalAccess('off')).toBe(false)
      expect(reloaded.getSnapshot().terminalAccess).toBe('off')

      expect(reloaded.setTerminalAccess('readonly')).toBe(false)
      expect(reloaded.getSnapshot().terminalAccess).toBe('off')

      expect(reloaded.setTerminalAccess('interactive')).toBe(false)
      expect(reloaded.getSnapshot().terminalAccess).toBe('off')
    } finally {
      if (process.platform === 'win32') {
        await rm(winTempBlocker, { recursive: true, force: true })
      } else {
        await chmod(dir, 0o700)
      }
    }
  })
})
