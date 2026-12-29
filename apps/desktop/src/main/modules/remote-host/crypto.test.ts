import { describe, expect, it, vi } from 'vitest'

import {
  buildSasThreeChoices,
  completeSpake2Client,
  completeSpake2Host,
  computePairDecisionMac,
  computePairingTranscriptHash,
  computeSessionTranscriptHash,
  computeSpake2Confirmation,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  createSpake2ClientShare,
  CRYPTO_MAX_FRAME_BYTES,
  CRYPTO_MAX_MESSAGE_BYTES,
  CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS,
  deriveBoundSasCode,
  deriveDeviceId,
  derivePairingSlotId,
  deriveSessionKeys,
  deriveSpake2Keys,
  deriveSpake2PasswordScalar,
  encodeAndEncryptLogicalMessage,
  generateDeviceIdentity,
  generatePairingCode,
  randomNonce32,
  RemoteAeadChannel,
  RemoteMessageReassembler,
  signPairDecision,
  signRelayHostAuth,
  signSessionClientHello,
  signTranscript,
  verifyPairDecision,
  verifyPairDecisionMac,
  verifyRelayHostAuth,
  verifySessionClientHello,
  verifySpake2Confirmation,
  verifyTranscriptSignature,
} from './crypto'

describe('remote control cryptography (Node host & Noble P-256 SPAKE2)', () => {
  it('generates unambiguous pairing codes and derives stable device IDs', () => {
    const id = generateDeviceIdentity()
    expect(id.deviceId).toBe(deriveDeviceId(id.ed25519PublicKey))
    expect(id.deviceId).toMatch(/^[a-f0-9]{32}$/u)

    const generated = generatePairingCode()
    expect(generated.code).toMatch(/^[A-Z2-9]{4}-[0-9]{6}$/u)
    expect(generated.pairingSlotId).toBe(derivePairingSlotId(generated.pairId))

    const allZero = Buffer.alloc(32, 0).toString('base64url')
    expect(() => computeX25519SharedSecret(id.x25519PrivateKeyDer, allZero)).toThrow(
      /derivation|low-order/iu,
    )
  })

  it('runs RFC 9382 SPAKE2 P-256 mutual key confirmation, matches golden scalar vector, binds all keys/identities, and rejects wrong PIN or off-curve points', () => {
    // Parity vector captured from pre-W4.2 baseline implementation
    const goldenW = deriveSpake2PasswordScalar(
      '482913',
      'wss://relay.example.com/v1',
      'abcdefghijklmnopqrstuv',
    )
    expect(goldenW.toString(16).padStart(64, '0')).toBe(
      '410cd5bac5f333c58998e3a7625ad6a8e1fc46d53ef49a759b72fd4830b18502',
    )

    const host = generateDeviceIdentity()
    const client = generateDeviceIdentity()
    const attacker = generateDeviceIdentity()
    const code = generatePairingCode()
    const hostNonce = randomNonce32()
    const clientNonce = randomNonce32()
    const relayOrigin = 'wss://relay.example.com/v1'

    const clientSpake = createSpake2ClientShare(code.pairPin, relayOrigin, code.pairingSlotId)
    const hostSpake = completeSpake2Host({
      pairPin: code.pairPin,
      relayOrigin,
      pairingSlotId: code.pairingSlotId,
      clientShareBase64Url: clientSpake.shareBase64Url,
    })
    const clientExchanged = completeSpake2Client(clientSpake, hostSpake.shareBase64Url)
    expect(clientExchanged.sharedPointBytes.equals(hostSpake.sharedPointBytes)).toBe(true)
    expect(clientExchanged.passwordScalarBytes.equals(hostSpake.passwordScalarBytes)).toBe(true)

    // Wrong PIN on Host MUST derive a different shared point and fail mutual key confirmation!
    const wrongPinHost = completeSpake2Host({
      pairPin: code.pairPin === '000000' ? '000001' : '000000',
      relayOrigin,
      pairingSlotId: code.pairingSlotId,
      clientShareBase64Url: clientSpake.shareBase64Url,
    })
    expect(wrongPinHost.sharedPointBytes.equals(hostSpake.sharedPointBytes)).toBe(false)

    // Invalid off-curve / malformed compressed share MUST throw
    expect(() =>
      completeSpake2Host({
        pairPin: code.pairPin,
        relayOrigin,
        pairingSlotId: code.pairingSlotId,
        clientShareBase64Url: Buffer.alloc(33, 0x05).toString('base64url'),
      }),
    ).toThrow(/prefix|curve|share/iu)

    const baseTranscriptInput = {
      relayOrigin,
      pairingSlotId: code.pairingSlotId,
      hostDeviceId: host.deviceId,
      hostName: 'Mac Studio',
      hostPlatform: 'darwin',
      hostEd25519PublicKey: host.ed25519PublicKey,
      hostX25519PublicKey: host.x25519PublicKey,
      hostSpake2Share: hostSpake.shareBase64Url,
      hostNonce,
      clientDeviceId: client.deviceId,
      clientName: 'MacBook Pro',
      clientPlatform: 'darwin',
      clientEd25519PublicKey: client.ed25519PublicKey,
      clientX25519PublicKey: client.x25519PublicKey,
      clientSpake2Share: clientSpake.shareBase64Url,
      clientNonce,
      sharedPointBytes: hostSpake.sharedPointBytes,
      passwordScalarBytes: hostSpake.passwordScalarBytes,
    }

    const transcript = computePairingTranscriptHash(baseTranscriptInput)
    const tamperedKeyTranscript = computePairingTranscriptHash({
      ...baseTranscriptInput,
      clientX25519PublicKey: attacker.x25519PublicKey,
    })
    const tamperedNameTranscript = computePairingTranscriptHash({
      ...baseTranscriptInput,
      clientName: 'Evil Laptop',
    })
    expect(tamperedKeyTranscript.equals(transcript)).toBe(false)
    expect(tamperedNameTranscript.equals(transcript)).toBe(false)

    const hostKeys = deriveSpake2Keys(transcript, hostSpake.sharedPointBytes)
    const clientKeys = deriveSpake2Keys(transcript, clientExchanged.sharedPointBytes)
    const wrongKeys = deriveSpake2Keys(transcript, wrongPinHost.sharedPointBytes)

    const hostConfirm = computeSpake2Confirmation(hostKeys.confirmKeyHost, transcript)
    const clientConfirm = computeSpake2Confirmation(clientKeys.confirmKeyClient, transcript)
    expect(verifySpake2Confirmation(clientKeys.confirmKeyHost, transcript, hostConfirm)).toBe(true)
    expect(verifySpake2Confirmation(hostKeys.confirmKeyClient, transcript, clientConfirm)).toBe(
      true,
    )
    expect(verifySpake2Confirmation(wrongKeys.confirmKeyHost, transcript, hostConfirm)).toBe(false)

    const sas = deriveBoundSasCode(hostKeys.sasKey, transcript)
    expect(sas).toBe(deriveBoundSasCode(clientKeys.sasKey, transcript))
    expect(sas).toMatch(/^[0-9]{6}$/u)

    const choices = buildSasThreeChoices(sas)
    expect(choices).toHaveLength(3)
    expect(new Set(choices).size).toBe(3)
    expect(choices).toContain(sas)

    const hostSig = signTranscript(host.ed25519PrivateKeyDer, 'pact-pair-host-v1', transcript)
    expect(
      verifyTranscriptSignature(host.ed25519PublicKey, 'pact-pair-host-v1', transcript, hostSig),
    ).toBe(true)
    expect(
      verifyTranscriptSignature(
        host.ed25519PublicKey,
        'pact-pair-host-v1',
        tamperedKeyTranscript,
        hostSig,
      ),
    ).toBe(false)

    const decisionSig = signPairDecision(host.ed25519PrivateKeyDer, transcript, true)
    const decisionMac = computePairDecisionMac(hostKeys.decisionKey, transcript, true)
    expect(verifyPairDecision(host.ed25519PublicKey, transcript, true, decisionSig)).toBe(true)
    expect(verifyPairDecision(host.ed25519PublicKey, transcript, false, decisionSig)).toBe(false)
    expect(verifyPairDecision(attacker.ed25519PublicKey, transcript, true, decisionSig)).toBe(false)
    expect(verifyPairDecisionMac(clientKeys.decisionKey, transcript, true, decisionMac)).toBe(true)
    expect(verifyPairDecisionMac(clientKeys.decisionKey, transcript, false, decisionMac)).toBe(
      false,
    )
    expect(verifyPairDecisionMac(wrongKeys.decisionKey, transcript, true, decisionMac)).toBe(false)
  })

  it('verifies domain-separated relay host auth and session.client_hello signatures', () => {
    const host = generateDeviceIdentity()
    const client = generateDeviceIdentity()
    const clientEph = createEphemeralX25519KeyPair()
    const challenge = randomNonce32()
    const nowMs = 1_750_000_000_000
    const relayOrigin = 'wss://relay.example.com/v1'
    const signature = signRelayHostAuth(host.ed25519PrivateKeyDer, {
      relayOrigin,
      timestampMs: nowMs,
      challenge,
    })

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin,
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs: nowMs + 10_000,
      }),
    ).toBe(true)

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin: 'wss://evil-relay.example.com/v1',
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs,
      }),
    ).toBe(false)

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin,
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs: nowMs + 121_000,
      }),
    ).toBe(false)

    const clientNonce = randomNonce32()
    const helloSig = signSessionClientHello(client.ed25519PrivateKeyDer, {
      relayOrigin,
      hostId: host.deviceId,
      clientId: client.deviceId,
      clientEphemeralPublicKey: clientEph.publicKey,
      clientNonce,
      timestampMs: nowMs,
    })
    expect(
      verifySessionClientHello({
        relayOrigin,
        hostId: host.deviceId,
        clientId: client.deviceId,
        clientEd25519PublicKey: client.ed25519PublicKey,
        clientEphemeralPublicKey: clientEph.publicKey,
        clientNonce,
        timestampMs: nowMs,
        signature: helloSig,
        nowMs: nowMs + 5_000,
      }),
    ).toBe(true)
    expect(
      verifySessionClientHello({
        relayOrigin: 'wss://evil-relay.example.com/v1',
        hostId: host.deviceId,
        clientId: client.deviceId,
        clientEd25519PublicKey: client.ed25519PublicKey,
        clientEphemeralPublicKey: clientEph.publicKey,
        clientNonce,
        timestampMs: nowMs,
        signature: helloSig,
        nowMs,
      }),
    ).toBe(false)
    expect(
      verifySessionClientHello({
        relayOrigin,
        hostId: host.deviceId,
        clientId: client.deviceId,
        clientEd25519PublicKey: client.ed25519PublicKey,
        clientEphemeralPublicKey: clientEph.publicKey,
        clientNonce,
        timestampMs: nowMs,
        signature: helloSig,
        nowMs: nowMs + 125_000,
      }),
    ).toBe(false)
  })

  it('encrypts/decrypts bidirectionally and blocks replay, skipped frames, reflection, tampering, and oversized frames', () => {
    const host = generateDeviceIdentity()
    const client = generateDeviceIdentity()
    const hostEph = createEphemeralX25519KeyPair()
    const clientEph = createEphemeralX25519KeyPair()

    const hostSecret = computeX25519SharedSecret(hostEph.privateKeyDer, clientEph.publicKey)
    const clientSecret = computeX25519SharedSecret(clientEph.privateKeyDer, hostEph.publicKey)
    expect(hostSecret.equals(clientSecret)).toBe(true)

    const transcript = computeSessionTranscriptHash({
      relayOrigin: 'wss://relay.example.com/v1',
      hostId: host.deviceId,
      clientId: client.deviceId,
      hostEphemeralPublicKey: hostEph.publicKey,
      clientEphemeralPublicKey: clientEph.publicKey,
      hostNonce: randomNonce32(),
      clientNonce: randomNonce32(),
      clientTimestampMs: 1_750_000_000_000,
      hostTimestampMs: 1_750_000_000_050,
    })

    const hostChannel = new RemoteAeadChannel('host', deriveSessionKeys(hostSecret, transcript))
    const clientChannel = new RemoteAeadChannel(
      'client',
      deriveSessionKeys(clientSecret, transcript),
    )

    const c2hFrame1 = clientChannel.encryptFrame(Buffer.from('hello host 1', 'utf8'))
    const c2hFrame2 = clientChannel.encryptFrame(Buffer.from('hello host 2', 'utf8'))
    const h2cFrame1 = hostChannel.encryptFrame(Buffer.from('hello client 1', 'utf8'))

    expect(() => hostChannel.decryptFrame(c2hFrame2)).toThrow(/skipped|out-of-order/iu)
    expect(hostChannel.decryptFrame(c2hFrame1).plaintext.toString('utf8')).toBe('hello host 1')
    expect(clientChannel.decryptFrame(h2cFrame1).plaintext.toString('utf8')).toBe('hello client 1')

    expect(() => hostChannel.decryptFrame(c2hFrame1)).toThrow(/replayed|out-of-order/iu)
    expect(() => hostChannel.decryptFrame(h2cFrame1)).toThrow(/reflected|wrong-direction/iu)

    const tampered = Buffer.from(c2hFrame2)
    tampered[10] = (tampered[10]! ^ 0x01) & 0xff
    expect(() => hostChannel.decryptFrame(tampered)).toThrow(/authenticate|unable/iu)

    expect(hostChannel.decryptFrame(c2hFrame2).plaintext.toString('utf8')).toBe('hello host 2')
    expect(() => clientChannel.encryptFrame(Buffer.alloc(CRYPTO_MAX_FRAME_BYTES))).toThrow(
      /budget/iu,
    )
  })

  it('chunks and reassembles large messages while enforcing concurrent stream, 8 MiB, and TTL bounds', () => {
    const hostEph = createEphemeralX25519KeyPair()
    const clientEph = createEphemeralX25519KeyPair()
    const secret = computeX25519SharedSecret(hostEph.privateKeyDer, clientEph.publicKey)
    const keys = deriveSessionKeys(secret, Buffer.alloc(32, 7))
    const sender = new RemoteAeadChannel('client', keys)
    const receiver = new RemoteAeadChannel('host', keys)
    const reassembler = new RemoteMessageReassembler()

    const payload = Buffer.alloc(1_100_000)
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff
    const frames = encodeAndEncryptLogicalMessage(sender, payload, 42)
    expect(frames.length).toBe(3)

    let assembled: Uint8Array | undefined
    for (const frame of frames) {
      assembled = reassembler.admit(receiver.decryptFrame(frame), 1_000)
    }
    expect(assembled && Buffer.from(assembled).equals(payload)).toBe(true)
    expect(reassembler.activeStreamCount).toBe(0)

    const buildFirstChunk = (streamId: number): Buffer => {
      const buf = Buffer.alloc(16 + 128, 1)
      buf.writeUInt32BE(streamId, 0)
      buf.writeUInt32BE(0, 4)
      buf.writeUInt32BE(2, 8)
      buf.writeUInt32BE(256, 12)
      return sender.encryptFrame(buf, 0x01)
    }
    expect(reassembler.admit(receiver.decryptFrame(buildFirstChunk(101)), 2_000)).toBeUndefined()
    expect(reassembler.admit(receiver.decryptFrame(buildFirstChunk(102)), 2_000)).toBeUndefined()
    expect(() => reassembler.admit(receiver.decryptFrame(buildFirstChunk(103)), 2_000)).toThrow(
      /concurrent/iu,
    )

    expect(
      reassembler.admit(
        receiver.decryptFrame(buildFirstChunk(104)),
        2_000 + CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS,
      ),
    ).toBeUndefined()
    expect(reassembler.activeStreamCount).toBe(1)

    expect(() =>
      encodeAndEncryptLogicalMessage(sender, Buffer.alloc(CRYPTO_MAX_MESSAGE_BYTES + 1), 105),
    ).toThrow(/exceeds/iu)
    reassembler.clear()
  })

  it('evicts idle reassembly streams automatically via timer without another frame arriving', () => {
    vi.useFakeTimers()
    try {
      const hostEph = createEphemeralX25519KeyPair()
      const clientEph = createEphemeralX25519KeyPair()
      const secret = computeX25519SharedSecret(hostEph.privateKeyDer, clientEph.publicKey)
      const keys = deriveSessionKeys(secret, Buffer.alloc(32, 9))
      const sender = new RemoteAeadChannel('client', keys)
      const receiver = new RemoteAeadChannel('host', keys)
      const reassembler = new RemoteMessageReassembler()

      const buf = Buffer.alloc(16 + 64, 2)
      buf.writeUInt32BE(77, 0)
      buf.writeUInt32BE(0, 4)
      buf.writeUInt32BE(2, 8)
      buf.writeUInt32BE(128, 12)
      const frame = sender.encryptFrame(buf, 0x01)
      expect(reassembler.admit(receiver.decryptFrame(frame))).toBeUndefined()
      expect(reassembler.activeStreamCount).toBe(1)

      vi.advanceTimersByTime(CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS + 50)
      expect(reassembler.activeStreamCount).toBe(0)

      const lateChunk = Buffer.alloc(16 + 64, 3)
      lateChunk.writeUInt32BE(77, 0)
      lateChunk.writeUInt32BE(1, 4)
      lateChunk.writeUInt32BE(2, 8)
      lateChunk.writeUInt32BE(128, 12)
      const lateFrame = sender.encryptFrame(lateChunk, 0x01)
      expect(() => reassembler.admit(receiver.decryptFrame(lateFrame))).toThrow(/non-initial/iu)
      expect(reassembler.activeStreamCount).toBe(0)
      reassembler.clear()
    } finally {
      vi.useRealTimers()
    }
  })
})
