import { afterEach, describe, expect, it } from 'vitest'

import {
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RELAY_WIRE_VERSION,
  defaultBuiltInSessionAdvisorRole,
  remotePairHandshakeMessageSchema,
  remoteSessionHandshakeMessageSchema,
  type RemoteAddedHost,
  type RemoteClientPairingState,
} from '@pact/contracts'
import {
  ActiveHostRouter,
  REMOTE_SEND_TIMEOUT_METHODS,
  completeSpake2Client,
  computePairingTranscriptHash,
  computeSessionTranscriptHash,
  computeSpake2Confirmation,
  computeX25519SharedSecret,
  createEphemeralX25519KeyPair,
  createSpake2ClientShare,
  deriveBoundSasCode,
  deriveDeviceId,
  derivePairingSlotId,
  deriveSessionKeys,
  deriveSpake2Keys,
  encodeAndEncryptLogicalMessage,
  generatePortableWebClientIdentity,
  probeRelayConnection,
  randomNonce32,
  RemoteAeadChannel,
  RemoteClientTransport,
  RemoteMessageReassembler,
  restorePortableWebClientIdentity,
  signSessionClientHello,
  signTranscript,
  startClientPairingWithHost,
  verifyPairDecision,
  verifyPairDecisionMac,
  verifySpake2Confirmation,
  verifyTranscriptSignature,
  type RemoteHostDirectory,
} from '@pact/remote-client'
import { createRemoteRelayServer, type RemoteRelayHandle } from '@pact/remote-relay'

import {
  completeSpake2Host,
  computePairDecisionMac,
  computePairingTranscriptHash as nodeComputePairingTranscriptHash,
  computeSessionTranscriptHash as nodeComputeSessionTranscriptHash,
  computeSpake2Confirmation as nodeComputeSpake2Confirmation,
  computeX25519SharedSecret as nodeComputeX25519SharedSecret,
  createEphemeralX25519KeyPair as nodeCreateEphemeralX25519KeyPair,
  decodeBinaryRelayFrame,
  deriveBoundSasCode as nodeDeriveBoundSasCode,
  deriveDeviceId as nodeDeriveDeviceId,
  derivePairingSlotId as nodeDerivePairingSlotId,
  deriveSessionKeys as nodeDeriveSessionKeys,
  deriveSpake2Keys as nodeDeriveSpake2Keys,
  encodeAndEncryptLogicalMessage as nodeEncodeAndEncryptLogicalMessage,
  encodeBinaryRelayFrame,
  generateDeviceIdentity as nodeGenerateDeviceIdentity,
  generatePairingCode as nodeGeneratePairingCode,
  randomNonce32 as nodeRandomNonce32,
  RemoteAeadChannel as NodeRemoteAeadChannel,
  RemoteMessageReassembler as NodeRemoteMessageReassembler,
  signPairDecision as nodeSignPairDecision,
  signRelayHostAuth as nodeSignRelayHostAuth,
  signTranscript as nodeSignTranscript,
  verifySessionClientHello as nodeVerifySessionClientHello,
  verifySpake2Confirmation as nodeVerifySpake2Confirmation,
  verifyTranscriptSignature as nodeVerifyTranscriptSignature,
} from '../remote-host/crypto'

function openNodeWebSocket(url: string, headers?: Record<string, string>): WebSocket {
  const args: unknown[] = headers ? [url, { headers }] : [url]
  const ws: unknown = Reflect.construct(globalThis.WebSocket, args)
  if (!(ws instanceof globalThis.WebSocket)) throw new Error('WebSocket unavailable')
  ws.binaryType = 'arraybuffer'
  return ws
}

interface MockNodeHostHandle {
  readonly identity: ReturnType<typeof nodeGenerateDeviceIdentity>
  readonly relayOrigin: string
  readonly seenSeqs: bigint[]
  startPairing(): Promise<{ code: string; pairingSlotId: string; pairPin: string }>
  sendPush(msg: Record<string, unknown>): boolean
  close(): void
}

async function startMockNodeHost(options: {
  readonly relayUrl: string
  readonly relayToken?: string
  readonly rpcHandler: (req: {
    id: string
    method: string
    payload: Record<string, unknown>
    disconnectNow: () => void
  }) => unknown
}): Promise<MockNodeHostHandle> {
  const identity = nodeGenerateDeviceIdentity()
  const ws = openNodeWebSocket(
    options.relayUrl,
    options.relayToken ? { Authorization: `Bearer ${options.relayToken}` } : undefined,
  )
  const seenSeqs: bigint[] = []
  let relayOrigin = ''
  let activePeerId: string | undefined
  let activeChannel: NodeRemoteAeadChannel | undefined
  let activeReassembler = new NodeRemoteMessageReassembler()
  let activePairing:
    | {
        readonly pairingSlotId: string
        readonly pairPin: string
        transcriptHash?: Buffer
        confirmKeyClient?: Buffer
        decisionKey?: Buffer
      }
    | undefined

  const registered = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host register timed out')), 5_000)
    ws.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('Host WS error'))
    })
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') {
        if (!activeChannel || !activePeerId) return
        const bytes =
          event.data instanceof ArrayBuffer
            ? Buffer.from(event.data)
            : ArrayBuffer.isView(event.data)
              ? Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength)
              : undefined
        if (!bytes) return
        const decodedFrame = decodeBinaryRelayFrame(bytes)
        if (!decodedFrame || decodedFrame.peerId !== activePeerId) return
        const decrypted = activeChannel.decryptFrame(decodedFrame.payload)
        seenSeqs.push(decrypted.seq)
        const logical = activeReassembler.admit(decrypted)
        if (!logical) return
        const appRaw: unknown = JSON.parse(Buffer.from(logical).toString('utf8'))
        if (!appRaw || typeof appRaw !== 'object' || Array.isArray(appRaw)) return
        const app = Object.fromEntries(Object.entries(appRaw))
        if (app.kind === 'rpc.request') {
          const reqId = String(app.requestId)
          const method = String(app.method)
          const payload =
            app.payload && typeof app.payload === 'object' && !Array.isArray(app.payload)
              ? Object.fromEntries(Object.entries(app.payload))
              : {}
          const peerAtCall = activePeerId
          const chanAtCall = activeChannel
          void Promise.resolve(
            options.rpcHandler({
              id: reqId,
              method,
              payload,
              disconnectNow: () => {
                if (activePeerId) {
                  ws.send(
                    JSON.stringify({
                      type: 'relay.disconnect_peer',
                      peerId: activePeerId,
                      reason: 'timeout',
                    }),
                  )
                }
              },
            }),
          ).then((value) => {
            if (value === '__SKIP_REPLY__') return undefined
            if (activePeerId !== peerAtCall || activeChannel !== chanAtCall) return undefined
            const rpcError =
              value &&
              typeof value === 'object' &&
              'mockRpcError' in value &&
              typeof value.mockRpcError === 'object' &&
              value.mockRpcError !== null
                ? value.mockRpcError
                : undefined
            const frames = nodeEncodeAndEncryptLogicalMessage(
              chanAtCall,
              Buffer.from(
                JSON.stringify(
                  rpcError
                    ? { kind: 'rpc.response', requestId: reqId, ok: false, error: rpcError }
                    : { kind: 'rpc.response', requestId: reqId, ok: true, value },
                ),
                'utf8',
              ),
              1,
            )
            for (const f of frames) {
              ws.send(encodeBinaryRelayFrame(peerAtCall, f))
            }
            return undefined
          })
        }
        return
      }
      const raw: unknown = JSON.parse(event.data)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      const msg = Object.fromEntries(Object.entries(raw))
      if (msg.type === 'relay.challenge') {
        relayOrigin = String(msg.relayOrigin)
        const timestampMs = Date.now()
        const signature = nodeSignRelayHostAuth(identity.ed25519PrivateKeyDer, {
          relayOrigin,
          challenge: String(msg.challenge),
          timestampMs,
        })
        ws.send(
          JSON.stringify({
            type: 'relay.host_register',
            version: REMOTE_RELAY_WIRE_VERSION,
            hostId: identity.deviceId,
            ed25519PublicKey: identity.ed25519PublicKey,
            timestampMs,
            signature,
          }),
        )
        return
      }
      if (msg.type === 'relay.host_registered') {
        clearTimeout(timer)
        resolve()
        return
      }
      if (msg.type === 'relay.pair_relay' && activePairing) {
        const inner = remotePairHandshakeMessageSchema.parse(JSON.parse(String(msg.payload)))
        const peerId = String(msg.peerId)
        if (inner.kind === 'pair.client_hello') {
          const hostNonce = nodeRandomNonce32()
          const hostSpake = completeSpake2Host({
            pairPin: activePairing.pairPin,
            relayOrigin,
            pairingSlotId: activePairing.pairingSlotId,
            clientShareBase64Url: inner.clientSpake2Share,
          })
          const transcriptHash = nodeComputePairingTranscriptHash({
            relayOrigin,
            pairingSlotId: activePairing.pairingSlotId,
            clientDeviceId: inner.clientDeviceId,
            clientName: inner.clientName,
            clientPlatform: inner.clientPlatform,
            clientEd25519PublicKey: inner.clientEd25519PublicKey,
            clientX25519PublicKey: inner.clientX25519PublicKey,
            clientSpake2Share: inner.clientSpake2Share,
            clientNonce: inner.clientNonce,
            hostDeviceId: identity.deviceId,
            hostName: 'Mock Host',
            hostPlatform: 'darwin',
            hostEd25519PublicKey: identity.ed25519PublicKey,
            hostX25519PublicKey: identity.x25519PublicKey,
            hostSpake2Share: hostSpake.shareBase64Url,
            hostNonce,
            sharedPointBytes: hostSpake.sharedPointBytes,
            passwordScalarBytes: hostSpake.passwordScalarBytes,
          })
          const keys = nodeDeriveSpake2Keys(transcriptHash, hostSpake.sharedPointBytes)
          activePairing.transcriptHash = transcriptHash
          activePairing.confirmKeyClient = keys.confirmKeyClient
          activePairing.decisionKey = keys.decisionKey
          ws.send(
            JSON.stringify({
              type: 'relay.pair_relay',
              pairingSlotId: activePairing.pairingSlotId,
              peerId,
              payload: JSON.stringify({
                kind: 'pair.host_hello',
                version: REMOTE_PROTOCOL_VERSION,
                hostDeviceId: identity.deviceId,
                hostName: 'Mock Host',
                hostPlatform: 'darwin',
                hostEd25519PublicKey: identity.ed25519PublicKey,
                hostX25519PublicKey: identity.x25519PublicKey,
                hostSpake2Share: hostSpake.shareBase64Url,
                hostNonce,
                hostSignature: nodeSignTranscript(
                  identity.ed25519PrivateKeyDer,
                  'pact-pair-host-v1',
                  transcriptHash,
                ),
                hostConfirm: nodeComputeSpake2Confirmation(keys.confirmKeyHost, transcriptHash),
              }),
            }),
          )
          return
        }
        if (inner.kind === 'pair.client_auth' && activePairing.transcriptHash) {
          if (
            !nodeVerifySpake2Confirmation(
              activePairing.confirmKeyClient!,
              activePairing.transcriptHash,
              inner.clientConfirm,
            )
          ) {
            throw new Error('SPAKE2 client confirmation mismatch')
          }
          ws.send(
            JSON.stringify({
              type: 'relay.pair_relay',
              pairingSlotId: activePairing.pairingSlotId,
              peerId,
              payload: JSON.stringify({
                kind: 'pair.decision',
                version: REMOTE_PROTOCOL_VERSION,
                approved: true,
                hostSignature: nodeSignPairDecision(
                  identity.ed25519PrivateKeyDer,
                  activePairing.transcriptHash,
                  true,
                ),
                decisionMac: computePairDecisionMac(
                  activePairing.decisionKey!,
                  activePairing.transcriptHash,
                  true,
                ),
              }),
            }),
          )
        }
        return
      }
      if (msg.type === 'relay.client_connected') {
        const peerId = String(msg.peerId)
        const hello = remoteSessionHandshakeMessageSchema.parse(JSON.parse(String(msg.payload)))
        if (hello.kind !== 'session.client_hello') return
        const hostEph = nodeCreateEphemeralX25519KeyPair()
        const hostNonce = nodeRandomNonce32()
        const hostTimestampMs = Date.now()
        const transcriptHash = nodeComputeSessionTranscriptHash({
          relayOrigin,
          hostId: identity.deviceId,
          clientId: hello.clientId,
          clientEphemeralPublicKey: hello.clientEphemeralPublicKey,
          hostEphemeralPublicKey: hostEph.publicKey,
          clientNonce: hello.clientNonce,
          hostNonce,
          clientTimestampMs: hello.timestampMs,
          hostTimestampMs,
        })
        const shared = nodeComputeX25519SharedSecret(
          hostEph.privateKeyDer,
          hello.clientEphemeralPublicKey,
        )
        const keys = nodeDeriveSessionKeys(shared, transcriptHash)
        activePeerId = peerId
        activeChannel = new NodeRemoteAeadChannel('host', keys)
        activeReassembler = new NodeRemoteMessageReassembler()
        ws.send(
          JSON.stringify({
            type: 'relay.frame',
            peerId,
            payload: JSON.stringify({
              kind: 'session.host_hello',
              version: REMOTE_PROTOCOL_VERSION,
              hostId: identity.deviceId,
              clientId: hello.clientId,
              hostEphemeralPublicKey: hostEph.publicKey,
              hostNonce,
              timestampMs: hostTimestampMs,
              hostSignature: nodeSignTranscript(
                identity.ed25519PrivateKeyDer,
                'pact-session-host-v1',
                transcriptHash,
              ),
            }),
          }),
        )
        return
      }
    })
  })

  await registered

  return {
    identity,
    relayOrigin,
    seenSeqs,
    async startPairing() {
      const gen = nodeGeneratePairingCode()
      activePairing = { pairingSlotId: gen.pairingSlotId, pairPin: gen.pairPin }
      ws.send(
        JSON.stringify({
          type: 'relay.pair_open',
          pairingSlotId: gen.pairingSlotId,
          ttlMs: 60_000,
        }),
      )
      await new Promise((r) => setTimeout(r, 20))
      return { code: gen.code, pairingSlotId: gen.pairingSlotId, pairPin: gen.pairPin }
    },
    sendPush(msg: Record<string, unknown>) {
      if (!activePeerId || !activeChannel) return false
      const frames = nodeEncodeAndEncryptLogicalMessage(
        activeChannel,
        Buffer.from(JSON.stringify(msg), 'utf8'),
        1,
      )
      for (const f of frames) {
        ws.send(encodeBinaryRelayFrame(activePeerId, f))
      }
      return true
    },
    close() {
      ws.close()
    },
  }
}

describe('@pact/remote-client <-> @pact/remote-relay Node crypto interop (R05)', () => {
  it('matches Node crypto byte-for-byte across SPAKE2, SAS, decision MAC, session handshake, and multi-chunk AEAD', async () => {
    const webIdentity = await generatePortableWebClientIdentity()
    expect(webIdentity.deviceId).toBe(nodeDeriveDeviceId(webIdentity.ed25519PublicKey))
    expect(await deriveDeviceId(webIdentity.ed25519PublicKey)).toBe(webIdentity.deviceId)

    const restored = restorePortableWebClientIdentity({
      deviceId: webIdentity.deviceId,
      ed25519PublicKey: webIdentity.ed25519PublicKey,
      x25519PublicKey: webIdentity.x25519PublicKey,
      signingKey: webIdentity.signingKey,
    })

    const hostIdentity = nodeGenerateDeviceIdentity()
    const relayOrigin = 'wss://relay.example.com/v1'
    const pairCode = nodeGeneratePairingCode()
    expect(await derivePairingSlotId(pairCode.pairId)).toBe(
      nodeDerivePairingSlotId(pairCode.pairId),
    )

    const clientShare = await createSpake2ClientShare(
      pairCode.pairPin,
      relayOrigin,
      pairCode.pairingSlotId,
    )
    const hostSpake = completeSpake2Host({
      pairPin: pairCode.pairPin,
      relayOrigin,
      pairingSlotId: pairCode.pairingSlotId,
      clientShareBase64Url: clientShare.shareBase64Url,
    })
    const clientExchanged = completeSpake2Client(clientShare, hostSpake.shareBase64Url)
    const clientNonce = randomNonce32()
    const hostNonce = nodeRandomNonce32()

    const common = {
      relayOrigin,
      pairingSlotId: pairCode.pairingSlotId,
      clientDeviceId: restored.deviceId,
      clientName: 'Pact Web · Chrome',
      clientPlatform: 'web',
      clientEd25519PublicKey: restored.ed25519PublicKey,
      clientX25519PublicKey: restored.x25519PublicKey,
      clientSpake2Share: clientShare.shareBase64Url,
      clientNonce,
      hostDeviceId: hostIdentity.deviceId,
      hostName: 'Mac Studio',
      hostPlatform: 'darwin',
      hostEd25519PublicKey: hostIdentity.ed25519PublicKey,
      hostX25519PublicKey: hostIdentity.x25519PublicKey,
      hostSpake2Share: hostSpake.shareBase64Url,
      hostNonce,
    }
    const webHash = await computePairingTranscriptHash({ ...common, ...clientExchanged })
    const nodeHash = nodeComputePairingTranscriptHash({
      ...common,
      sharedPointBytes: hostSpake.sharedPointBytes,
      passwordScalarBytes: hostSpake.passwordScalarBytes,
    })
    expect(Buffer.from(webHash).equals(nodeHash)).toBe(true)

    const webKeys = await deriveSpake2Keys(webHash, clientExchanged.sharedPointBytes)
    const nodeKeys = nodeDeriveSpake2Keys(nodeHash, hostSpake.sharedPointBytes)
    expect(await deriveBoundSasCode(webKeys.sasKey, webHash)).toBe(
      nodeDeriveBoundSasCode(nodeKeys.sasKey, nodeHash),
    )

    const hostConfirm = nodeComputeSpake2Confirmation(nodeKeys.confirmKeyHost, nodeHash)
    expect(await verifySpake2Confirmation(webKeys.confirmKeyHost, webHash, hostConfirm)).toBe(true)

    const clientConfirm = await computeSpake2Confirmation(webKeys.confirmKeyClient, webHash)
    expect(nodeVerifySpake2Confirmation(nodeKeys.confirmKeyClient, nodeHash, clientConfirm)).toBe(
      true,
    )

    const clientSig = await signTranscript(restored, 'pact-pair-client-v1', webHash)
    expect(
      nodeVerifyTranscriptSignature(
        restored.ed25519PublicKey,
        'pact-pair-client-v1',
        nodeHash,
        clientSig,
      ),
    ).toBe(true)

    const hostSig = nodeSignTranscript(
      hostIdentity.ed25519PrivateKeyDer,
      'pact-pair-host-v1',
      nodeHash,
    )
    expect(
      await verifyTranscriptSignature(
        hostIdentity.ed25519PublicKey,
        'pact-pair-host-v1',
        webHash,
        hostSig,
      ),
    ).toBe(true)

    const decisionSig = nodeSignPairDecision(hostIdentity.ed25519PrivateKeyDer, nodeHash, true)
    const decisionMac = computePairDecisionMac(nodeKeys.decisionKey, nodeHash, true)
    expect(
      await verifyPairDecision(hostIdentity.ed25519PublicKey, webHash, true, decisionSig),
    ).toBe(true)
    expect(await verifyPairDecisionMac(webKeys.decisionKey, webHash, true, decisionMac)).toBe(true)

    const clientEph = await createEphemeralX25519KeyPair()
    const hostEph = nodeCreateEphemeralX25519KeyPair()
    const ts = Date.now()
    const helloSig = await signSessionClientHello(restored, {
      relayOrigin,
      hostId: hostIdentity.deviceId,
      clientId: restored.deviceId,
      clientEphemeralPublicKey: clientEph.publicKey,
      clientNonce,
      timestampMs: ts,
    })
    expect(
      nodeVerifySessionClientHello({
        relayOrigin,
        hostId: hostIdentity.deviceId,
        clientId: restored.deviceId,
        clientEd25519PublicKey: restored.ed25519PublicKey,
        clientEphemeralPublicKey: clientEph.publicKey,
        clientNonce,
        timestampMs: ts,
        signature: helloSig,
      }),
    ).toBe(true)

    const sessionHashWeb = await computeSessionTranscriptHash({
      relayOrigin,
      hostId: hostIdentity.deviceId,
      clientId: restored.deviceId,
      clientEphemeralPublicKey: clientEph.publicKey,
      hostEphemeralPublicKey: hostEph.publicKey,
      clientNonce,
      hostNonce,
      clientTimestampMs: ts,
      hostTimestampMs: ts,
    })
    const sessionHashNode = nodeComputeSessionTranscriptHash({
      relayOrigin,
      hostId: hostIdentity.deviceId,
      clientId: restored.deviceId,
      clientEphemeralPublicKey: clientEph.publicKey,
      hostEphemeralPublicKey: hostEph.publicKey,
      clientNonce,
      hostNonce,
      clientTimestampMs: ts,
      hostTimestampMs: ts,
    })
    expect(Buffer.from(sessionHashWeb).equals(sessionHashNode)).toBe(true)

    const webShared = await computeX25519SharedSecret(clientEph.privateKey, hostEph.publicKey)
    const nodeShared = nodeComputeX25519SharedSecret(hostEph.privateKeyDer, clientEph.publicKey)
    expect(Buffer.from(webShared).equals(nodeShared)).toBe(true)

    const webSessionKeys = await deriveSessionKeys(webShared, sessionHashWeb)
    const nodeSessionKeys = nodeDeriveSessionKeys(nodeShared, sessionHashNode)
    const webChan = new RemoteAeadChannel('client', webSessionKeys)
    const nodeChan = new NodeRemoteAeadChannel('host', nodeSessionKeys)

    const largePayload = new TextEncoder().encode('X'.repeat(460 * 1024))
    const c2hFrames = await encodeAndEncryptLogicalMessage(webChan, largePayload, 1)
    expect(c2hFrames.length).toBeGreaterThan(1)
    const nodeReassembler = new NodeRemoteMessageReassembler()
    let rebuiltByNode: Uint8Array | undefined
    for (const frame of c2hFrames) {
      rebuiltByNode = nodeReassembler.admit(nodeChan.decryptFrame(Buffer.from(frame)))
    }
    expect(rebuiltByNode?.byteLength).toBe(largePayload.byteLength)

    const h2cFrames = nodeEncodeAndEncryptLogicalMessage(nodeChan, Buffer.from(largePayload), 2)
    const webReassembler = new RemoteMessageReassembler()
    let rebuiltByWeb: Uint8Array | undefined
    for (const frame of h2cFrames) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Decrypt frames in wire order.
      rebuiltByWeb = webReassembler.admit(await webChan.decryptFrame(new Uint8Array(frame)))
    }
    expect(rebuiltByWeb?.byteLength).toBe(largePayload.byteLength)
  })
})

describe('browser first-frame transport, concurrency, UNCERTAIN & local-optional router (R04, R06, R07, R11, R13)', () => {
  const handles: RemoteRelayHandle[] = []
  const hosts: MockNodeHostHandle[] = []
  const cleanups: Array<() => void> = []

  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.()
    while (hosts.length > 0) hosts.pop()?.close()
    await Promise.all(handles.splice(0).map((h) => h.close()))
  })

  it('probes, pairs as web client, preserves contiguous seq under concurrency + aborts, settles mutations UNCERTAIN on disconnect, and routes without localWorkspace', async () => {
    const relayToken = 'stage2-browser-relay-token-0123456789abcdef0123456789abcdef'
    const relay = await createRemoteRelayServer({ relayToken })
    handles.push(relay)

    const webIdentity = await generatePortableWebClientIdentity()

    expect(
      await probeRelayConnection({ relayUrl: relay.url, relayToken, authMode: 'first-frame' }),
    ).toEqual({ ok: true })
    expect(
      await probeRelayConnection({
        relayUrl: relay.url,
        relayToken: 'wrong-token',
        authMode: 'first-frame',
      }),
    ).toMatchObject({ ok: false, code: 'unauthorized' })

    let shouldDropOnSend = false
    const interestCalls: string[][] = []
    const host = await startMockNodeHost({
      relayUrl: relay.url,
      relayToken,
      rpcHandler: ({ method, payload, disconnectNow }) => {
        if (method === 'conversation.interests.request') {
          const input = payload.input
          if (
            input &&
            typeof input === 'object' &&
            'sessionIds' in input &&
            Array.isArray(input.sessionIds)
          ) {
            interestCalls.push(input.sessionIds.map(String))
          }
          return { ready: true }
        }
        if (method === 'conversation.send.request' && shouldDropOnSend) {
          disconnectNow()
          return '__SKIP_REPLY__'
        }
        if (method === 'workspace.deactivate.request') return { ready: true }
        return { projects: [] }
      },
    })
    hosts.push(host)

    const pair = await host.startPairing()
    let pairedHost: RemoteAddedHost | undefined
    const pairingStates: RemoteClientPairingState[] = []
    const pairedDone = new Promise<void>((resolve, reject) => {
      const session = startClientPairingWithHost({
        relayUrl: relay.url,
        relayToken,
        authMode: 'first-frame',
        code: pair.code,
        clientIdentity: webIdentity,
        clientName: 'Pact Web · Chrome',
        clientPlatform: 'web',
        onStateChange: (next) => {
          pairingStates.push(next)
          if (next.phase === 'completed') resolve()
          if (next.phase === 'failed') reject(new Error(`Pairing failed: ${next.failureCode}`))
        },
        onPaired: (added) => {
          pairedHost = added
          return { ok: true }
        },
      })
      cleanups.push(() => session.cancel())
    })
    await pairedDone
    expect(pairedHost?.hostId).toBe(host.identity.deviceId)
    expect(pairingStates.some((s) => s.phase === 'verify_sas' && Boolean(s.sasCode))).toBe(true)

    const relayErrors: Array<string | null> = []
    const badTransport = new RemoteClientTransport({
      host: pairedHost!,
      relayUrl: relay.url,
      relayToken: 'wrong-token',
      authMode: 'first-frame',
      clientIdentity: webIdentity,
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
      onRelayControlError: (err) => relayErrors.push(err),
    })
    cleanups.push(() => badTransport.dispose())
    await new Promise((r) => setTimeout(r, 150))
    expect(relayErrors).toContain('unauthorized')
    badTransport.dispose()

    let activeWorkspaceHostId: string | null = null
    const directory: RemoteHostDirectory = {
      store: {
        ensureSecretsUnlocked: () => true,
        getSnapshot: () => ({
          relayUrl: relay.url,
          relayToken,
          identity: webIdentity,
          addedHosts: [pairedHost!],
        }),
      },
      attachClientController: () => undefined,
      getConfigRevision: () => 1,
      setActiveWorkspaceHostId: (id) => {
        activeWorkspaceHostId = id
      },
      setTransportStatus: () => undefined,
    }

    const router = new ActiveHostRouter({
      hostService: directory,
      authMode: 'first-frame',
    })
    cleanups.push(() => router.dispose())

    const workspaceClient = router.createRoutedWorkspaceClient()
    expect(router.getWorkspaceTarget()).toEqual({ kind: 'none' })
    const noneRead = await workspaceClient.getProjectCatalog()
    expect(noneRead).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })

    expect(await router.activateHost(pairedHost!.hostId)).toBe(true)
    expect(activeWorkspaceHostId).toBe(pairedHost!.hostId)
    expect(router.getWorkspaceTarget()).toEqual({
      kind: 'remote',
      hostId: pairedHost!.hostId,
      hostKey: `remote:${pairedHost!.hostId}`,
    })

    const sessionUuid = '11111111-1111-4111-8111-111111111111'
    const interestRes = await workspaceClient.setConversationInterests([sessionUuid])
    expect(interestRes).toEqual({ ok: true, value: { ready: true } })
    expect(interestCalls).toContainEqual([sessionUuid])

    expect(await router.activateHost(null)).toBe(true)
    expect(router.getWorkspaceTarget()).toEqual({ kind: 'none' })
    router.disconnectAll()

    // Direct RemoteClientTransport test: concurrent RPCs + pre-send abort preserve strictly contiguous seqs,
    // and mid-flight disconnect during state-mutating RPC settles strictly as UNCERTAIN (R06, R07).
    host.seenSeqs.length = 0
    const directTransport = new RemoteClientTransport({
      host: pairedHost!,
      relayUrl: relay.url,
      relayToken,
      authMode: 'first-frame',
      clientIdentity: webIdentity,
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })
    cleanups.push(() => directTransport.dispose())
    expect(await directTransport.waitUntilConnected(5_000)).toBe(true)

    const abortedController = new AbortController()
    abortedController.abort()
    const abortedCall = directTransport.call(
      'project-catalog.get.request',
      {},
      5_000,
      abortedController.signal,
    )
    const concurrentCalls = Array.from({ length: 20 }, (_, i) =>
      directTransport.call('project-catalog.get.request', { seqHint: i }, 5_000),
    )
    const [abortedRes, ...results] = await Promise.all([abortedCall, ...concurrentCalls])
    expect(abortedRes.ok).toBe(false)
    expect(results.every((r) => r.ok)).toBe(true)
    // 1 initial ping from startPingLoop() + 20 concurrent RPC frames; pre-aborted call consumes 0 seqs.
    expect(host.seenSeqs).toHaveLength(21)
    for (let i = 0; i < host.seenSeqs.length; i += 1) {
      expect(host.seenSeqs[i]).toBe(BigInt(i + 1))
    }

    shouldDropOnSend = true
    const sendResult = await directTransport.call('conversation.send.request', {
      input: { sessionId: sessionUuid },
    })
    expect(sendResult).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })
    directTransport.dispose()
  })

  it('F1/F2/F4/F5 regressions: multi-chunk backpressure, mid-encrypt abort, 4029/bad-token halt, unknown-host cleanup, async onPaired', async () => {
    const relayToken = 'stage2-regression-relay-token-0123456789abcdef0123456789abcdef'
    const relay = await createRemoteRelayServer({ relayToken })
    handles.push(relay)
    const webIdentity = await generatePortableWebClientIdentity()

    const host = await startMockNodeHost({
      relayUrl: relay.url,
      relayToken,
      rpcHandler: ({ method }) => {
        if (method === 'conversation.interests.request') return { ready: true }
        return { projects: [] }
      },
    })
    hosts.push(host)

    // F5: async onPaired returning Promise<void> completes cleanly; persist_failed fails; cancel mid-await cancels.
    let pairedHost: RemoteAddedHost | undefined
    const pair1 = await host.startPairing()
    await new Promise<void>((resolve, reject) => {
      const s = startClientPairingWithHost({
        relayUrl: relay.url,
        relayToken,
        authMode: 'first-frame',
        code: pair1.code,
        clientIdentity: webIdentity,
        clientName: 'Pact Web',
        clientPlatform: 'web',
        onStateChange: (next) => {
          if (next.phase === 'completed') resolve()
          if (next.phase === 'failed') reject(new Error(`Unexpected failure: ${next.failureCode}`))
        },
        onPaired: async (added) => {
          await new Promise((r) => setTimeout(r, 15))
          pairedHost = added
        },
      })
      cleanups.push(() => s.cancel())
    })
    expect(pairedHost?.hostId).toBe(host.identity.deviceId)

    const pair2 = await host.startPairing()
    const failedState = await new Promise<RemoteClientPairingState>((resolve) => {
      const s = startClientPairingWithHost({
        relayUrl: relay.url,
        relayToken,
        authMode: 'first-frame',
        code: pair2.code,
        clientIdentity: webIdentity,
        clientName: 'Pact Web',
        clientPlatform: 'web',
        onStateChange: (next) => {
          if (next.phase === 'failed' || next.phase === 'completed') resolve(next)
        },
        onPaired: async () => {
          await new Promise((r) => setTimeout(r, 10))
          return { ok: false as const, reason: 'persist_failed' as const }
        },
      })
      cleanups.push(() => s.cancel())
    })
    expect(failedState).toEqual({ phase: 'failed', failureCode: 'rejected' })

    const pair3 = await host.startPairing()
    const cancelledState = await new Promise<RemoteClientPairingState>((resolve) => {
      let handle: ReturnType<typeof startClientPairingWithHost> | undefined
      handle = startClientPairingWithHost({
        relayUrl: relay.url,
        relayToken,
        authMode: 'first-frame',
        code: pair3.code,
        clientIdentity: webIdentity,
        clientName: 'Pact Web',
        clientPlatform: 'web',
        onStateChange: (next) => {
          if (next.phase === 'cancelled' || next.phase === 'completed' || next.phase === 'failed')
            resolve(next)
        },
        onPaired: async () => {
          setTimeout(() => handle?.cancel(), 5)
          await new Promise((r) => setTimeout(r, 40))
        },
      })
      cleanups.push(() => handle?.cancel())
    })
    // Once onPaired begins committing verified persistence and resolves, terminal state MUST match
    // persisted authorization truth ('completed') rather than emitting a contradicting 'cancelled'.
    expect(cancelledState).toMatchObject({ phase: 'completed' })

    // F2a: invalid first-frame relayToken halts immediately without reconnect storm.
    let wsOpens = 0
    const badTokenErrors: Array<string | null> = []
    const badTokenStates: string[] = []
    const badTokenTransport = new RemoteClientTransport({
      host: pairedHost!,
      relayUrl: relay.url,
      relayToken: 'bad token with whitespace',
      authMode: 'first-frame',
      clientIdentity: webIdentity,
      webSocketFactory: (url, opts) => {
        wsOpens += 1
        return new WebSocket(url, opts?.protocols)
      },
      onStateChange: (s) => badTokenStates.push(s),
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
      onRelayControlError: (e) => badTokenErrors.push(e),
    })
    cleanups.push(() => badTokenTransport.dispose())
    expect(wsOpens).toBe(0)
    expect(badTokenStates.at(-1)).toBe('error')
    expect(badTokenErrors).toContain('unauthorized')
    expect(await badTokenTransport.waitUntilConnected(50)).toBe(false)
    badTokenTransport.dispose()
    expect(
      await probeRelayConnection({
        relayUrl: relay.url,
        relayToken: 'bad token with whitespace',
        authMode: 'first-frame',
      }),
    ).toMatchObject({ ok: false, code: 'unauthorized' })

    // F2b: direct 4029 close (without prior relay.error) reports 'monthly_limit' on transport & post-challenge pairing.
    const monthlyErrors: Array<string | null> = []
    const monthlyTransport = new RemoteClientTransport({
      host: pairedHost!,
      relayUrl: relay.url,
      relayToken,
      authMode: 'first-frame',
      clientIdentity: webIdentity,
      webSocketFactory: (url, opts) => {
        const ws = new WebSocket(url, opts?.protocols)
        const origSend = ws.send.bind(ws)
        ws.send = (data) => {
          origSend(data)
          if (typeof data === 'string' && data.includes('relay.client_connect')) {
            setTimeout(() => {
              ws.dispatchEvent(new CloseEvent('close', { code: 4029, reason: 'quota' }))
            }, 10)
          }
        }
        return ws
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
      onRelayControlError: (e) => monthlyErrors.push(e),
    })
    cleanups.push(() => monthlyTransport.dispose())
    await new Promise((r) => setTimeout(r, 120))
    expect(monthlyErrors).toContain('monthly_limit')
    monthlyTransport.dispose()

    const pair4029Errors: Array<string | null> = []
    const pair4 = await host.startPairing()
    await new Promise<void>((resolve) => {
      const s = startClientPairingWithHost({
        relayUrl: relay.url,
        relayToken,
        authMode: 'first-frame',
        code: pair4.code,
        clientIdentity: webIdentity,
        clientName: 'Pact Web',
        clientPlatform: 'web',
        webSocketFactory: (url, opts) => {
          const ws = new WebSocket(url, opts?.protocols)
          const origSend = ws.send.bind(ws)
          ws.send = (data) => {
            if (typeof data === 'string' && data.includes('relay.pair_join')) {
              queueMicrotask(() => {
                ws.dispatchEvent(new CloseEvent('close', { code: 4029, reason: 'quota' }))
              })
              return
            }
            origSend(data)
          }
          return ws
        },
        onStateChange: (next) => {
          if (next.phase === 'failed') resolve()
        },
        onRelayControlError: (e) => pair4029Errors.push(e),
        onPaired: () => ({ ok: true }),
      })
      cleanups.push(() => s.cancel())
    })
    expect(pair4029Errors).toContain('monthly_limit')

    // F4: local-optional ActiveHostRouter cleans up active transport when activateHost receives unknown hostId.
    const router = new ActiveHostRouter({
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            relayUrl: relay.url,
            relayToken,
            identity: webIdentity,
            addedHosts: [pairedHost!],
          }),
        },
        attachClientController: () => undefined,
        getConfigRevision: () => 1,
        setActiveWorkspaceHostId: () => undefined,
        setTransportStatus: () => undefined,
      },
      authMode: 'first-frame',
    })
    cleanups.push(() => router.dispose())
    expect(await router.activateHost(pairedHost!.hostId)).toBe(true)
    expect(router.hasActiveTransport()).toBe(true)
    expect(await router.activateHost('0'.repeat(32))).toBe(false)
    expect(router.getWorkspaceTarget()).toEqual({ kind: 'none' })
    expect(router.hasActiveTransport()).toBe(false)

    // F1: multi-chunk (>2.2 MiB) under bufferedAmount backpressure + mid-encryptFrame abort never kills socket.
    let fakeBufferedReads = 0
    host.seenSeqs.length = 0
    const f1Transport = new RemoteClientTransport({
      host: pairedHost!,
      relayUrl: relay.url,
      relayToken,
      authMode: 'first-frame',
      clientIdentity: webIdentity,
      webSocketFactory: (url, opts) => {
        const ws = new WebSocket(url, opts?.protocols)
        Object.defineProperty(ws, 'bufferedAmount', {
          configurable: true,
          get: () => (fakeBufferedReads++ < 3 ? 2 * 1024 * 1024 : 0),
        })
        return ws
      },
      onStateChange: () => undefined,
      onConversationPatch: () => undefined,
      onSessionCatalogPush: () => undefined,
    })
    cleanups.push(() => f1Transport.dispose())
    expect(await f1Transport.waitUntilConnected(5_000)).toBe(true)

    const bigRes = await f1Transport.call(
      'project-catalog.get.request',
      { padding: 'A'.repeat(2_300_000) },
      5_000,
    )
    expect(bigRes.ok).toBe(true)
    expect(f1Transport.getState()).toBe('connected')

    const midAbort = new AbortController()
    const origEncrypt = globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle)
    let armed = true
    globalThis.crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      if (armed) {
        armed = false
        midAbort.abort()
      }
      return origEncrypt(...args)
    }
    try {
      const [abortedMid, sibling] = await Promise.all([
        f1Transport.call(
          'project-catalog.get.request',
          { tag: 'abort-mid' },
          5_000,
          midAbort.signal,
        ),
        f1Transport.call('project-catalog.get.request', { tag: 'sibling' }, 5_000),
      ])
      expect(abortedMid.ok).toBe(false)
      expect(sibling.ok).toBe(true)
      expect(f1Transport.getState()).toBe('connected')
      for (let i = 0; i < host.seenSeqs.length; i += 1) {
        expect(host.seenSeqs[i]).toBe(BigInt(i + 1))
      }
    } finally {
      globalThis.crypto.subtle.encrypt = origEncrypt
    }
    f1Transport.dispose()
  })

  it('R1 & R2: validates encrypted remote RPCs from BOTH latest dev hosts (additive fields) and legacy hosts (omitting additive fields)', async () => {
    expect(REMOTE_SEND_TIMEOUT_METHODS.has('session-worktree.bind.request')).toBe(true)
    expect(REMOTE_SEND_TIMEOUT_METHODS.has('session-worktree.recreate.request')).toBe(true)

    const relayToken = 'dev-legacy-compat-relay-token-0123456789abcdef0123456789abcdef'
    const relay = await createRemoteRelayServer({ relayToken })
    handles.push(relay)

    const webIdentity = await generatePortableWebClientIdentity()
    const projectId = '22222222-2222-4222-8222-222222222222'
    const sessionId = '33333333-3333-4333-8333-333333333333'
    const actionId = '44444444-4444-4444-8444-444444444444'
    const worktreeId = '55555555-5555-4555-8555-555555555555'
    const changeSetId = '66666666-6666-4666-8666-666666666666'
    const runId = '77777777-7777-4777-8777-777777777777'
    const checkpointId = '88888888-8888-4888-8888-888888888888'
    const incarnation = '99999999-9999-4999-8999-999999999999'
    const now = '2026-12-26T12:00:00.000Z'
    const headOid = 'a'.repeat(40)

    const buildSessionPayload = (includeDevFields: boolean) => ({
      ...(includeDevFields ? { workspaceGeneration: 1 } : {}),
      id: sessionId,
      projectId,
      title: includeDevFields ? 'Dev Mac Session' : 'Legacy Windows Session',
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('claude')],
      },
      settingsRevision: 1,
      createdAt: now,
      updatedAt: now,
    })

    let includeDevFields = true
    const host = await startMockNodeHost({
      relayUrl: relay.url,
      relayToken,
      rpcHandler: ({ method, payload }) => {
        if (method === 'runtime-preparation.get.request') {
          return { firstUse: false, agents: [] }
        }
        if (method === 'project-catalog.get.request') {
          return {
            projects: [
              {
                id: projectId,
                name: 'Pact',
                directoryPath: '/Users/dev/Pact',
                kind: 'git',
                createdAt: now,
              },
            ],
          }
        }
        if (method === 'session-page.get.request') {
          const input =
            payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
              ? Object.fromEntries(Object.entries(payload.input))
              : {}
          const scope =
            input.scope && typeof input.scope === 'object' && !Array.isArray(input.scope)
              ? Object.fromEntries(Object.entries(input.scope))
              : { kind: 'ungrouped' }
          return {
            kind: 'page',
            projectId,
            scope,
            groupRevision: 1,
            revision: 1,
            sessions: scope.kind === 'ungrouped' ? [buildSessionPayload(includeDevFields)] : [],
            hasGroups: false,
            hasPinned: false,
          }
        }
        if (method === 'session-groups.get.request') {
          return { kind: 'groups', projectId, revision: 1, groups: [] }
        }
        if (method === 'conversation.get.request') {
          return {
            scope: 'messages',
            sessionId,
            observation: { incarnation, sequence: 1 },
            header: {
              session: {
                ...(includeDevFields ? { workspaceGeneration: 1 } : {}),
                id: sessionId,
                title: includeDevFields ? 'Dev Mac Session' : 'Legacy Windows Session',
                titleSource: 'user',
                status: 'idle',
                activity: { state: 'idle' },
                hasUnread: false,
                updatedAt: now,
              },
              commentsRevision: 0,
            },
            messages: [],
            runs: [],
            ...(includeDevFields
              ? {
                  sessionControlActions: [
                    {
                      id: actionId,
                      sourceSessionId: sessionId,
                      sourceRunId: runId,
                      sourceMessageId: null,
                      kind: 'enter_worktree',
                      status: 'completed',
                      targetProjectId: projectId,
                      targetProjectName: 'Pact',
                      targetSessionId: null,
                      targetSessionTitle: 'pact/promote-from-main',
                      crossProject: false,
                      summary: {
                        worktreeAttached: true,
                        worktreeBranch: 'pact/promote-from-main',
                        worktreeId,
                        worktreeBaseRef: 'dev',
                        copiedDirtyFileCount: 2,
                        promotionSource: 'user',
                      },
                      hopDepth: 0,
                      deliveredMessageId: null,
                      createdAt: now,
                    },
                  ],
                }
              : {}),
            hasOlder: false,
            hasNewer: false,
          }
        }
        if (method === 'session-worktree.bind.request') {
          return {
            ...(includeDevFields
              ? {
                  promotionAction: {
                    id: actionId,
                    sourceSessionId: sessionId,
                    sourceRunId: runId,
                    sourceMessageId: null,
                    kind: 'enter_worktree',
                    status: 'completed',
                    targetProjectId: projectId,
                    targetProjectName: 'Pact',
                    targetSessionId: null,
                    targetSessionTitle: 'pact/promote-from-main',
                    crossProject: false,
                    summary: {
                      worktreeAttached: true,
                      worktreeBranch: 'pact/promote-from-main',
                      worktreeId,
                      worktreeBaseRef: 'dev',
                      copiedDirtyFileCount: 2,
                      promotionSource: 'user',
                    },
                    hopDepth: 0,
                    deliveredMessageId: null,
                    createdAt: now,
                  },
                }
              : {}),
            change: {
              kind: 'change',
              revision: 2,
              session: buildSessionPayload(includeDevFields),
            },
            copiedEnvFiles: [],
            skippedEnvSymlinks: [],
          }
        }
        if (method === 'project-worktrees.list.request') {
          return {
            ...(includeDevFields ? { workspaceTransitionAvailability: 'promote_from_main' } : {}),
            projectId,
            isGitRepo: true,
            currentBranch: 'dev',
            detachedCommit: null,
            branches: ['dev'],
            worktrees: [],
          }
        }
        if (method === 'workspace-changes.read.request') {
          return {
            changeSet: {
              ...(includeDevFields ? { workspaceGeneration: 1 } : {}),
              id: changeSetId,
              runId,
              sessionId,
              projectId,
              agentId: 'codex',
              state: 'ready',
              fileCount: 0,
              additions: 0,
              deletions: 0,
              undoUnavailableReason: null,
              createdAt: now,
              finalizedAt: now,
            },
            files: [],
            nextPath: null,
          }
        }
        if (method === 'session-checkpoints.list.request') {
          return {
            sessionId,
            gitSupported: true,
            unavailableReason: null,
            checkpoints: [
              {
                ...(includeDevFields ? { workspaceGeneration: 1 } : {}),
                id: checkpointId,
                sessionId,
                projectId,
                runId,
                sequence: 1,
                kind: 'turn_settled',
                refName: `refs/pact/checkpoints/${sessionId}/1`,
                commitOid: headOid,
                treeOid: headOid,
                headCommitOid: headOid,
                pinned: false,
                sourceCheckpointId: null,
                createdAt: now,
              },
            ],
            nextSequence: null,
          }
        }
        return { ready: true }
      },
    })
    hosts.push(host)

    const pair = await host.startPairing()
    let pairedHost: RemoteAddedHost | undefined
    await new Promise<void>((resolve, reject) => {
      const s = startClientPairingWithHost({
        relayUrl: relay.url,
        relayToken,
        authMode: 'first-frame',
        code: pair.code,
        clientIdentity: webIdentity,
        clientName: 'Pact Web',
        clientPlatform: 'darwin',
        onStateChange: (next) => {
          if (next.phase === 'completed') resolve()
          if (next.phase === 'failed') reject(new Error(`Pairing failed: ${next.failureCode}`))
        },
        onPaired: (added) => {
          pairedHost = added
          return { ok: true }
        },
      })
      cleanups.push(() => s.cancel())
    })
    expect(pairedHost).toBeDefined()

    const router = new ActiveHostRouter({
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            relayUrl: relay.url,
            relayToken,
            identity: webIdentity,
            addedHosts: [pairedHost!],
          }),
        },
        attachClientController: () => undefined,
        getConfigRevision: () => 1,
        setActiveWorkspaceHostId: () => undefined,
        setTransportStatus: () => undefined,
      },
      authMode: 'first-frame',
    })
    cleanups.push(() => router.dispose())

    expect(await router.activateHost(pairedHost!.hostId)).toBe(true)
    const routed = router.createRoutedWorkspaceClient()

    // R1: latest dev host payloads (workspaceGeneration, enter_worktree summary, workspaceTransitionAvailability)
    const devCatalog = await router.readRemoteHostCatalog(pairedHost!.hostId)
    expect(devCatalog).toMatchObject({
      ok: true,
      value: { sessions: [expect.objectContaining({ workspaceGeneration: 1 })] },
    })
    const devConv = await routed.getConversation({ sessionId, scope: 'messages' })
    expect(devConv).toMatchObject({
      ok: true,
      value: {
        scope: 'messages',
        header: { session: expect.objectContaining({ workspaceGeneration: 1 }) },
        sessionControlActions: [expect.objectContaining({ kind: 'enter_worktree' })],
      },
    })
    const devWorktrees = await routed.listProjectWorktrees?.({ projectId, sessionId })
    expect(devWorktrees).toMatchObject({
      ok: true,
      value: { workspaceTransitionAvailability: 'promote_from_main' },
    })
    const devChanges = await routed.readWorkspaceChanges?.({ changeSetId })
    expect(devChanges).toMatchObject({
      ok: true,
      value: { changeSet: expect.objectContaining({ workspaceGeneration: 1 }) },
    })
    const devCheckpoints = await routed.listSessionCheckpoints?.({ sessionId })
    expect(devCheckpoints).toMatchObject({
      ok: true,
      value: { checkpoints: [expect.objectContaining({ workspaceGeneration: 1 })] },
    })
    const devBind = await routed.bindSessionWorktree?.({
      sessionId,
      target: { mode: 'new', baseRef: 'dev' },
      dirtyTransferMode: 'copy',
      expectedMainHeadOid: headOid,
    })
    expect(devBind).toMatchObject({
      ok: true,
      value: {
        promotionAction: expect.objectContaining({
          kind: 'enter_worktree',
          targetSessionId: null,
        }),
      },
    })

    // R2: legacy Windows host omitting all additive fields
    includeDevFields = false
    const legacyCatalog = await router.readRemoteHostCatalog(pairedHost!.hostId)
    expect(legacyCatalog.ok).toBe(true)
    expect(legacyCatalog.ok ? legacyCatalog.value.sessions[0]?.workspaceGeneration : 'err').toBe(
      undefined,
    )
    const legacyConv = await routed.getConversation({ sessionId, scope: 'messages' })
    expect(legacyConv).toMatchObject({
      ok: true,
      value: { scope: 'messages' },
    })
    expect(
      legacyConv.ok && legacyConv.value.scope === 'messages'
        ? legacyConv.value.header.session.workspaceGeneration
        : 'err',
    ).toBe(undefined)
    expect(
      legacyConv.ok && legacyConv.value.scope === 'messages'
        ? legacyConv.value.sessionControlActions
        : 'err',
    ).toBe(undefined)
    const legacyWorktrees = await routed.listProjectWorktrees?.({ projectId })
    expect(legacyWorktrees?.ok).toBe(true)
    expect(
      legacyWorktrees?.ok ? legacyWorktrees.value.workspaceTransitionAvailability : 'err',
    ).toBe(undefined)
    const legacyChanges = await routed.readWorkspaceChanges?.({ changeSetId })
    expect(legacyChanges?.ok).toBe(true)
    const legacyCheckpoints = await routed.listSessionCheckpoints?.({ sessionId })
    expect(legacyCheckpoints?.ok).toBe(true)
  })

  it('Stage 1 Multi-Host Pool (R01, R04, R05, R06): concurrent online peers, standby sidebar RPCs, same-UUID isolation, pendingDeactivation barrier, disconnectHost & LRU cap', async () => {
    const relayToken = 'multi-host-pool-token'
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken,
    })
    handles.push(relay)

    const webIdentity = await generatePortableWebClientIdentity()
    const now = '2026-12-26T12:00:00.000Z'
    const sharedSessionId = '33333333-3333-4333-8333-333333333333'
    const projectAId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const projectBId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const seenMethodsA: string[] = []
    const seenMethodsB: string[] = []
    let releaseDeactivateA: (() => void) | undefined
    let holdDeactivateA = false
    const rpcOrderAfterBounceA: string[] = []

    const makeHost = async (
      name: string,
      projectId: string,
      seenMethods: string[],
      holdDeactivate?: () => boolean,
      onDeactivate?: () => Promise<void>,
      onTrackedRpc?: (method: string) => void,
    ) => {
      const host = await startMockNodeHost({
        relayUrl: relay.url,
        relayToken,
        rpcHandler: async ({ method, payload }) => {
          seenMethods.push(method)
          onTrackedRpc?.(method)
          if (method === 'workspace.deactivate.request') {
            if (holdDeactivate?.() && onDeactivate) await onDeactivate()
            return { ready: true }
          }
          if (method === 'project-catalog.get.request') {
            return {
              projects: [
                {
                  id: projectId,
                  name,
                  directoryPath: `/repo/${name}`,
                  kind: 'git',
                  createdAt: now,
                },
              ],
            }
          }
          if (method === 'runtime-preparation.get.request') {
            return {
              firstUse: false,
              agents: [],
            }
          }
          if (method === 'session-groups.get.request') {
            return { kind: 'groups', projectId, revision: 1, groups: [] }
          }
          if (method === 'session-page.get.request') {
            const input =
              payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
                ? Object.fromEntries(Object.entries(payload.input))
                : {}
            const scope =
              input.scope && typeof input.scope === 'object' && !Array.isArray(input.scope)
                ? Object.fromEntries(Object.entries(input.scope))
                : { kind: 'ungrouped' }
            return {
              kind: 'page',
              projectId,
              scope,
              groupRevision: 1,
              revision: 1,
              sessions:
                scope.kind === 'ungrouped'
                  ? [
                      {
                        id: sharedSessionId,
                        projectId,
                        title: `${name} Shared Session`,
                        titleSource: 'user',
                        status: 'idle',
                        activity: { state: 'idle' },
                        hasUnread: false,
                        settings: {
                          lead: { agentId: 'codex', model: null, effort: null },
                          roles: [defaultBuiltInSessionAdvisorRole('claude')],
                        },
                        settingsRevision: 1,
                        createdAt: now,
                        updatedAt: now,
                      },
                    ]
                  : [],
              hasGroups: false,
              hasPinned: false,
            }
          }
          if (method === 'session.rename.request') {
            return {
              kind: 'change',
              revision: 2,
              session: {
                id: sharedSessionId,
                projectId,
                title: `${name} Renamed`,
                titleSource: 'user',
                status: 'idle',
                activity: { state: 'idle' },
                hasUnread: false,
                settings: {
                  lead: { agentId: 'codex', model: null, effort: null },
                  roles: [defaultBuiltInSessionAdvisorRole('claude')],
                },
                settingsRevision: 1,
                createdAt: now,
                updatedAt: now,
              },
            }
          }
          if (method === 'session-settings.get.request') {
            return {
              sessionId: sharedSessionId,
              permission: 'default',
              speed: 'normal',
              leadAgentId: 'claude',
              leadModel: 'sonnet',
              advisorRoles: [],
              availableAgents: [{ agentId: 'claude', models: ['sonnet'], defaultModel: 'sonnet' }],
              readOnly: false,
            }
          }
          return { ready: true }
        },
      })
      hosts.push(host)
      const pair = await host.startPairing()
      let paired: RemoteAddedHost | undefined
      await new Promise<void>((resolve, reject) => {
        const s = startClientPairingWithHost({
          relayUrl: relay.url,
          relayToken,
          authMode: 'first-frame',
          code: pair.code,
          clientIdentity: webIdentity,
          clientName: 'Pact Web',
          clientPlatform: 'darwin',
          onStateChange: (next) => {
            if (next.phase === 'completed') resolve()
            if (next.phase === 'failed') reject(new Error(`Pairing failed: ${next.failureCode}`))
          },
          onPaired: (added) => {
            paired = added
            return { ok: true }
          },
        })
        cleanups.push(() => s.cancel())
      })
      if (!paired) throw new Error('Expected paired host')
      return { host, paired }
    }

    const hostA = await makeHost(
      'Mac-A',
      projectAId,
      seenMethodsA,
      () => holdDeactivateA,
      () =>
        new Promise<void>((resolve) => {
          releaseDeactivateA = () => {
            rpcOrderAfterBounceA.push('deactivate-finished')
            resolve()
          }
        }),
      (method) => {
        if (holdDeactivateA && method !== 'workspace.deactivate.request') {
          rpcOrderAfterBounceA.push(method)
        }
      },
    )
    const hostB = await makeHost('Win-B', projectBId, seenMethodsB)

    const statuses = new Map<
      string,
      { connectionState: string; relayControlError?: string | null | undefined }
    >()
    let activeWorkspaceHostId: string | null = null
    const addedHosts: RemoteAddedHost[] = [hostA.paired, hostB.paired]
    let mediaInvalidations = 0
    const router = new ActiveHostRouter({
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            relayUrl: relay.url,
            relayToken,
            identity: webIdentity,
            addedHosts,
          }),
        },
        attachClientController: () => undefined,
        getConfigRevision: () => 1,
        setActiveWorkspaceHostId: (id) => {
          activeWorkspaceHostId = id
        },
        setTransportStatus: (next) => {
          if (!next) statuses.clear()
          else if (next.connectionState === 'disconnected') statuses.delete(next.hostId)
          else statuses.set(next.hostId, next)
        },
      },
      authMode: 'first-frame',
      onRemoteMediaInvalidated: () => {
        mediaInvalidations += 1
      },
    })
    cleanups.push(() => router.dispose())

    const routed = router.createRoutedWorkspaceClient()
    const catalogEvents: Array<{ hostId: string; kind: string; eventKind?: string }> = []
    const unsubCatalog = router.subscribeRemoteHostCatalog((ev) => {
      catalogEvents.push({
        hostId: ev.hostId,
        kind: ev.kind,
        ...(ev.kind === 'catalog-push' ? { eventKind: ev.event.kind } : {}),
      })
    })
    cleanups.push(unsubCatalog)

    // R01: Connect A and read B catalog concurrently -> both remain 'connected'
    expect(await router.activateHost(hostA.paired.hostId)).toBe(true)
    const catA = await router.readRemoteHostCatalog(hostA.paired.hostId)
    expect(catA.ok).toBe(true)
    const catB = await router.readRemoteHostCatalog(hostB.paired.hostId)
    expect(catB.ok).toBe(true)
    expect(statuses.get(hostA.paired.hostId)?.connectionState).toBe('connected')
    expect(statuses.get(hostB.paired.hostId)?.connectionState).toBe('connected')
    expect(activeWorkspaceHostId).toBe(hostA.paired.hostId)

    // R04: Sidebar RPC targeting standby Host B routes to B without switching active workspace A
    const renameB = await routed.renameSession({
      sessionId: sharedSessionId,
      title: 'Win-B Renamed',
      targetHostKey: `remote:${hostB.paired.hostId}`,
    } as Parameters<typeof routed.renameSession>[0])
    expect(renameB.ok).toBe(true)
    expect(seenMethodsB).toContain('session.rename.request')
    expect(seenMethodsA).not.toContain('session.rename.request')
    expect(router.getActiveHostId()).toBe(hostA.paired.hostId)

    // R04: Live push.session_catalog from standby Host B arrives tagged with B while A is active
    expect(
      hostB.host.sendPush({
        kind: 'push.session_catalog',
        event: {
          kind: 'session-deleted',
          projectId: projectBId,
          sessionId: sharedSessionId,
          revision: 3,
        },
      }),
    ).toBe(true)
    await new Promise<void>((resolve) => {
      const check = () => {
        if (
          catalogEvents.some(
            (e) =>
              e.hostId === hostB.paired.hostId &&
              e.kind === 'catalog-push' &&
              e.eventKind === 'session-deleted',
          )
        ) {
          resolve()
        } else {
          setTimeout(check, 15)
        }
      }
      check()
    })

    // R01/R03: Switching A -> B -> null keeps BOTH transports warm and sends workspace.deactivate.request
    expect(await router.activateHost(hostB.paired.hostId)).toBe(true)
    expect(statuses.get(hostA.paired.hostId)?.connectionState).toBe('connected')
    expect(statuses.get(hostB.paired.hostId)?.connectionState).toBe('connected')
    expect(await router.activateHost(null)).toBe(true)
    expect(router.getActiveHostId()).toBeNull()
    expect(statuses.get(hostA.paired.hostId)?.connectionState).toBe('connected')
    expect(statuses.get(hostB.paired.hostId)?.connectionState).toBe('connected')

    // Causal pendingDeactivation barrier: A -> B -> A while A's deactivate is in flight holds workspace RPC until deactivate finishes
    expect(await router.activateHost(hostA.paired.hostId)).toBe(true)
    holdDeactivateA = true
    expect(await router.activateHost(hostB.paired.hostId)).toBe(true)
    const bouncePromise = router.activateHost(hostA.paired.hostId)
    expect(router.getActiveHostId()).toBe(hostA.paired.hostId)
    const interestPromise = routed.setConversationInterests([sharedSessionId])
    await new Promise((r) => setTimeout(r, 40))
    expect(rpcOrderAfterBounceA).toEqual([])
    releaseDeactivateA?.()
    expect(await bouncePromise).toBe(true)
    expect((await interestPromise).ok).toBe(true)
    expect(rpcOrderAfterBounceA[0]).toBe('deactivate-finished')
    expect(rpcOrderAfterBounceA).toContain('conversation.interests.request')
    holdDeactivateA = false

    // R05/R06: disconnectHost(B) leaves A connected & active without invalidating A's active media
    const mediaInvalidationsBefore = mediaInvalidations
    router.disconnectHost(hostB.paired.hostId)
    expect(statuses.get(hostB.paired.hostId)).toBeUndefined()
    expect(statuses.get(hostA.paired.hostId)?.connectionState).toBe('connected')
    expect(router.getActiveHostId()).toBe(hostA.paired.hostId)
    expect(mediaInvalidations).toBe(mediaInvalidationsBefore)
  })

  it('Stage 1 Review Findings 2 & 3: preserves Web interests across failed deactivate replacement and shields standby sidebar RPCs on un-upgraded Hosts', async () => {
    const relayToken = 'stage1-review-f2-f3-token'
    const relay = await createRemoteRelayServer({
      host: '127.0.0.1',
      port: 0,
      relayToken,
    })
    handles.push(relay)

    const webIdentity = await generatePortableWebClientIdentity()
    const now = '2026-12-26T12:00:00.000Z'
    const projectAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const sessionAId = '11111111-1111-4111-8111-111111111111'
    let rejectNextDeactivate = false
    const interestBatchesOnA: string[][] = []
    let renameCountOnA = 0

    const hostA = await startMockNodeHost({
      relayUrl: relay.url,
      relayToken,
      rpcHandler: async ({ method, payload }) => {
        if (method === 'workspace.deactivate.request') {
          if (rejectNextDeactivate) {
            await new Promise<void>((resolve) => setTimeout(resolve, 40))
            return {
              mockRpcError: {
                code: 'PERMISSION_DENIED',
                message: 'Legacy host does not support workspace.deactivate.request',
              },
            }
          }
          return { ready: true }
        }
        if (method === 'conversation.interests.request') {
          const input = payload.input
          if (
            input &&
            typeof input === 'object' &&
            'sessionIds' in input &&
            Array.isArray(input.sessionIds)
          ) {
            interestBatchesOnA.push(input.sessionIds.map(String))
          }
          return { ready: true }
        }
        if (method === 'project-catalog.get.request') {
          return {
            projects: [
              {
                id: projectAId,
                name: 'LegacyA',
                directoryPath: '/repo/LegacyA',
                kind: 'git',
                createdAt: now,
              },
            ],
          }
        }
        if (method === 'runtime-preparation.get.request') {
          return { firstUse: false, agents: [] }
        }
        if (method === 'session-groups.get.request') {
          return { kind: 'groups', projectId: projectAId, revision: 1, groups: [] }
        }
        if (method === 'session-page.get.request') {
          const input =
            payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
              ? Object.fromEntries(Object.entries(payload.input))
              : {}
          const scope =
            input.scope && typeof input.scope === 'object' && !Array.isArray(input.scope)
              ? Object.fromEntries(Object.entries(input.scope))
              : { kind: 'ungrouped' }
          return {
            kind: 'page',
            projectId: projectAId,
            scope,
            groupRevision: 1,
            revision: 1,
            sessions: [],
            hasGroups: false,
            hasPinned: false,
          }
        }
        if (method === 'session.rename.request') {
          renameCountOnA += 1
          return {
            kind: 'change',
            revision: renameCountOnA + 1,
            session: {
              id: sessionAId,
              projectId: projectAId,
              title: 'Renamed After Deactivate Fail',
              titleSource: 'user',
              status: 'idle',
              activity: { state: 'idle' },
              hasUnread: false,
              settings: {
                lead: { agentId: 'codex', model: null, effort: null },
                roles: [defaultBuiltInSessionAdvisorRole('claude')],
              },
              settingsRevision: 1,
              createdAt: now,
              updatedAt: now,
            },
          }
        }
        return { ready: true }
      },
    })
    hosts.push(hostA)
    const hostB = await startMockNodeHost({
      relayUrl: relay.url,
      relayToken,
      rpcHandler: () => ({ ready: true }),
    })
    hosts.push(hostB)

    const pairOne = async (host: MockNodeHostHandle): Promise<RemoteAddedHost> => {
      const pair = await host.startPairing()
      let added: RemoteAddedHost | undefined
      await new Promise<void>((resolve, reject) => {
        const s = startClientPairingWithHost({
          relayUrl: relay.url,
          relayToken,
          authMode: 'first-frame',
          code: pair.code,
          clientIdentity: webIdentity,
          clientName: 'Pact Web',
          clientPlatform: 'darwin',
          onStateChange: (next) => {
            if (next.phase === 'completed') resolve()
            if (next.phase === 'failed') reject(new Error(`Pairing failed: ${next.failureCode}`))
          },
          onPaired: (h) => {
            added = h
            return { ok: true }
          },
        })
        cleanups.push(() => s.cancel())
      })
      if (!added) throw new Error('Expected paired host')
      return added
    }

    const pairedA = await pairOne(hostA)
    const pairedB = await pairOne(hostB)
    const router = new ActiveHostRouter({
      hostService: {
        store: {
          ensureSecretsUnlocked: () => true,
          getSnapshot: () => ({
            relayUrl: relay.url,
            relayToken,
            identity: webIdentity,
            addedHosts: [pairedA, pairedB],
          }),
        },
        attachClientController: () => undefined,
        getConfigRevision: () => 1,
        setActiveWorkspaceHostId: () => undefined,
        setTransportStatus: () => undefined,
      },
      authMode: 'first-frame',
    })
    cleanups.push(() => router.dispose())
    const routed = router.createRoutedWorkspaceClient()

    expect(await router.activateHost(pairedA.hostId)).toBe(true)
    expect(await router.activateHost(pairedB.hostId)).toBe(true)
    expect(await router.activateHost(pairedA.hostId)).toBe(true)

    // Finding 2: A -> B -> A while A rejects workspace.deactivate.request must preserve Web interests across replacement
    rejectNextDeactivate = true
    expect(await router.activateHost(pairedB.hostId)).toBe(true)
    const reactivateA = router.activateHost(pairedA.hostId)
    void routed.setConversationInterests([sessionAId])
    expect(await reactivateA).toBe(true)
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3_000
      const check = () => {
        if (interestBatchesOnA.some((batch) => batch.includes(sessionAId))) resolve()
        else if (Date.now() > deadline)
          reject(new Error('Expected Web interests resync on replacement'))
        else setTimeout(check, 20)
      }
      check()
    })

    // Finding 3: A -> B while A rejects workspace.deactivate.request + immediate standby catalog & sidebar rename on A
    expect(await router.activateHost(pairedB.hostId)).toBe(true)
    const catalogPromise = router.readRemoteHostCatalog(pairedA.hostId)
    const renamePromise = routed.renameSession({
      sessionId: sessionAId,
      title: 'Renamed After Deactivate Fail',
      targetHostKey: `remote:${pairedA.hostId}`,
    } as Parameters<typeof routed.renameSession>[0])
    const [catalogRes, renameRes] = await Promise.all([catalogPromise, renamePromise])
    expect(catalogRes).toMatchObject({ ok: true })
    expect(renameRes).toMatchObject({ ok: true })
    expect(renameCountOnA).toBe(1)
  })
})
