/// <reference lib="webworker" />
import type {
  ConversationImage,
  ProjectImageMimeType,
  ProjectImageReadInput,
  RemoteAddedHost,
  RemoteClientPairingState,
  RemoteControlActivateHostInput,
  RemoteControlDeviceIdInput,
  RemoteControlPairWithHostInput,
  RemoteControlSidebarOrderInput,
  RemoteControlStatus,
  RemoteRelayErrorCode,
  RemoteRelaySettingsInput,
  RpcResult,
} from '@pact/contracts'
import type {
  TransportStatusSnapshot,
  RemoteClientController,
  RemoteClientPairingSession,
  RemoteHostDirectory,
  WorkspaceRpcClient,
} from '@pact/remote-client'

import {
  parsePairingCode,
  PROJECT_IMAGE_STREAM_BYTES,
  REMOTE_MAX_PAIRED_DEVICES,
  REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
  remoteControlActivateHostInputSchema,
  remoteControlDeviceIdInputSchema,
  remoteControlPairWithHostInputSchema,
  remoteControlSidebarOrderInputSchema,
  remoteRelaySettingsInputSchema,
  validateRemoteRelayUrl,
} from '@pact/contracts'
import { IMAGE_IO_BYTES } from '@pact/contracts/images'
import {
  ActiveHostRouter,
  probeRelayConnection,
  relayProbeErrorMessageKey,
  startClientPairingWithHost,
  validateSealedImageWriteReply,
} from '@pact/remote-client'

import type {
  BrowserImageUploadItem,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './worker-protocol.js'

import { openWebDeviceKeystore, type WebDeviceKeystore } from './device-keystore.js'

declare const self: DedicatedWorkerGlobalScope

const IMAGE_STREAM_MAX_CONCURRENT_CHUNKS = 2

function post(message: WorkerOutboundMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    self.postMessage(message, transfer)
  } else {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes no targetOrigin.
    self.postMessage(message)
  }
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunk))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

class WebHostDirectory implements RemoteHostDirectory {
  private readonly keystore: WebDeviceKeystore
  private controller: RemoteClientController | undefined
  private configRevision = 0
  private activeWorkspaceHostId: string | null = null
  private readonly transportStatuses = new Map<string, TransportStatusSnapshot>()
  private relayErrorCode: RemoteRelayErrorCode | undefined
  private clientPairing: RemoteClientPairingState | undefined
  private pairingSession: RemoteClientPairingSession | undefined
  private pairingSeq = 0
  private readonly removingHostIds = new Set<string>()
  private statusEmitSuppressed = false

  readonly store: RemoteHostDirectory['store']

  constructor(keystore: WebDeviceKeystore) {
    this.keystore = keystore
    this.store = {
      ensureSecretsUnlocked: () => true,
      getSnapshot: () => {
        const snap = this.keystore.getSnapshot()
        return {
          ...(snap.relayUrl ? { relayUrl: snap.relayUrl } : {}),
          ...(snap.relayToken ? { relayToken: snap.relayToken } : {}),
          identity: snap.identity,
          addedHosts:
            this.removingHostIds.size === 0
              ? snap.addedHosts
              : snap.addedHosts.filter((host) => !this.removingHostIds.has(host.hostId)),
        }
      },
    }
  }

  attachClientController(controller: RemoteClientController | undefined): void {
    this.controller = controller
  }

  getConfigRevision(): number {
    return this.configRevision
  }

  bumpConfigRevision(): number {
    this.configRevision += 1
    return this.configRevision
  }

  setActiveWorkspaceHostId(
    hostId: string | null,
    options?: { readonly suppressEmit?: boolean | undefined },
  ): void {
    this.activeWorkspaceHostId = hostId
    void this.keystore.setActiveHostId(hostId).catch(() => undefined)
    if (!options?.suppressEmit) this.emitStatus()
  }

  setTransportStatus(
    next: TransportStatusSnapshot | undefined,
    options?: { readonly suppressEmit?: boolean | undefined },
  ): void {
    if (!next) {
      this.transportStatuses.clear()
    } else {
      if (next.configRevision !== undefined && next.configRevision !== this.configRevision) return
      const previous = this.transportStatuses.get(next.hostId)
      if (next.connectionState === 'disconnected') this.transportStatuses.delete(next.hostId)
      else this.transportStatuses.set(next.hostId, next)
      if (next.configRevision === this.configRevision && this.keystore.getSnapshot().relayUrl) {
        if (next.relayControlError !== undefined) {
          this.relayErrorCode = next.relayControlError ?? undefined
        } else if (
          next.connectionState === 'connected' &&
          previous?.connectionState !== 'connected'
        ) {
          this.relayErrorCode = undefined
        }
      }
    }
    if (!options?.suppressEmit) this.emitStatus()
  }

  setRelayError(code: RemoteRelayErrorCode | undefined): void {
    this.relayErrorCode = code
    this.emitStatus()
  }

  setClientPairingState(next: RemoteClientPairingState | undefined): void {
    this.clientPairing = next
    this.emitStatus()
  }

  getPairingSession(): RemoteClientPairingSession | undefined {
    return this.pairingSession
  }

  setPairingSession(session: RemoteClientPairingSession | undefined): void {
    this.pairingSession = session
  }

  markHostRemoving(hostId: string, removing: boolean): void {
    if (removing) {
      this.removingHostIds.add(hostId)
      this.transportStatuses.delete(hostId)
    } else this.removingHostIds.delete(hostId)
  }

  nextPairingSeq(): number {
    this.pairingSeq += 1
    return this.pairingSeq
  }

  isCurrentPairingSeq(seq: number): boolean {
    return this.pairingSeq === seq
  }

  cancelPairing(): void {
    this.pairingSeq += 1
    const existing = this.pairingSession
    this.pairingSession = undefined
    existing?.cancel()
    this.clientPairing = undefined
    this.emitStatus()
  }

  getKeystore(): WebDeviceKeystore {
    return this.keystore
  }

  getController(): RemoteClientController | undefined {
    return this.controller
  }

  getActiveWorkspaceHostId(): string | null {
    return this.activeWorkspaceHostId
  }

  getStatus(): RemoteControlStatus {
    const snap = this.keystore.getSnapshot()
    const addedHosts: RemoteAddedHost[] = []
    for (const entry of snap.addedHosts) {
      const { failureReason: _reason, latencyMs: _latency, ...host } = entry
      const matched = this.removingHostIds.has(host.hostId)
        ? undefined
        : this.transportStatuses.get(host.hostId)
      addedHosts.push({
        ...host,
        connectionState: matched ? matched.connectionState : 'disconnected',
        autoReconnecting: matched?.autoReconnecting ?? false,
        ...(matched?.failureReason ? { failureReason: matched.failureReason } : {}),
        ...(matched?.latencyMs !== undefined ? { latencyMs: matched.latencyMs } : {}),
      })
    }

    const activeTarget = this.activeWorkspaceHostId
      ? addedHosts.find((host) => host.hostId === this.activeWorkspaceHostId)
      : undefined
    const activeHost: RemoteControlStatus['activeHost'] = activeTarget
      ? {
          hostKey: `remote:${activeTarget.hostId}`,
          kind: 'remote',
          hostId: activeTarget.hostId,
          hostName: activeTarget.name,
          hostPlatform: activeTarget.platform,
          connectionState: activeTarget.connectionState ?? 'disconnected',
          autoReconnecting: activeTarget.autoReconnecting ?? false,
          ...(activeTarget.failureReason ? { failureReason: activeTarget.failureReason } : {}),
          ...(activeTarget.latencyMs !== undefined ? { latencyMs: activeTarget.latencyMs } : {}),
        }
      : {
          hostKey: 'none',
          kind: 'local',
          hostPlatform: 'linux',
          connectionState: 'disconnected',
        }

    return {
      relayConfigured: Boolean(snap.relayUrl),
      ...(snap.relayUrl ? { relayUrl: snap.relayUrl } : {}),
      hasRelayToken: Boolean(snap.relayToken),
      relayConnected: addedHosts.some((host) => host.connectionState === 'connected'),
      ...(this.relayErrorCode ? { relayErrorCode: this.relayErrorCode } : {}),
      hostEnabled: false,
      hostDeviceId: snap.identity.deviceId,
      hostDeviceName: snap.deviceName,
      hostPlatform: 'linux',
      ...(this.clientPairing ? { clientPairing: this.clientPairing } : {}),
      authorizedClients: [],
      addedHosts,
      activeHost,
      ...(snap.sidebarPeerOrder.length > 0 ? { sidebarPeerOrder: [...snap.sidebarPeerOrder] } : {}),
    }
  }

  setStatusEmitSuppressed(suppressed: boolean): void {
    this.statusEmitSuppressed = suppressed
  }

  emitStatus(): void {
    if (this.statusEmitSuppressed) return
    post({ type: 'remote-control-changed', status: this.getStatus() })
  }
}

let directory: WebHostDirectory | undefined
let router: ActiveHostRouter | undefined
let workspaceClient: WorkspaceRpcClient | undefined
let unsubConversation: (() => void) | undefined
let unsubCatalog: (() => void) | undefined
let unsubRemoteCatalog: (() => void) | undefined
let unsubCode: (() => void) | undefined
let unsubPrep: (() => void) | undefined
const activeImageStreamAborts = new Map<string, AbortController>()
let saveProbeSeq = 0
let activeSaveProbeAbort: AbortController | undefined
let relayConfigCommitChain = Promise.resolve()

function serializeRelayConfigCommit<T>(task: () => Promise<T>): Promise<T> {
  const run = relayConfigCommitChain.then(task)
  relayConfigCommitChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function abortActiveRelayProbe(): void {
  saveProbeSeq += 1
  activeSaveProbeAbort?.abort()
  activeSaveProbeAbort = undefined
}

function cleanupWorkerRuntime(): void {
  abortActiveRelayProbe()
  for (const controller of activeImageStreamAborts.values()) {
    controller.abort()
  }
  activeImageStreamAborts.clear()
  directory?.cancelPairing()
  unsubConversation?.()
  unsubCatalog?.()
  unsubRemoteCatalog?.()
  unsubCode?.()
  unsubCode = undefined
  unsubPrep?.()
  unsubConversation = undefined
  unsubCatalog = undefined
  unsubRemoteCatalog = undefined
  unsubPrep = undefined
  router?.dispose()
  router = undefined
  workspaceClient = undefined
  directory?.getKeystore().close()
  directory = undefined
}

async function handleInit(
  message: Extract<WorkerInboundMessage, { type: 'init' }>,
): Promise<RpcResult<{ status: RemoteControlStatus }>> {
  cleanupWorkerRuntime()
  const keystore = await openWebDeviceKeystore({
    temporaryDevice: message.temporaryDevice,
    deviceName: message.deviceName,
  })
  directory = new WebHostDirectory(keystore)
  directory.setStatusEmitSuppressed(true)
  router = new ActiveHostRouter({
    hostService: directory,
    authMode: 'first-frame',
    onRemoteMediaInvalidated: () => {
      for (const controller of activeImageStreamAborts.values()) {
        controller.abort()
      }
      activeImageStreamAborts.clear()
      post({ type: 'remote-media-invalidated' })
    },
  })
  workspaceClient = router.createRoutedWorkspaceClient()
  unsubConversation = workspaceClient.subscribeConversation((patch, progress) => {
    post({ type: 'conversation-changed', patch, progress })
  })
  unsubCatalog = workspaceClient.subscribeSessionCatalogPush?.((event) => {
    post({ type: 'session-catalog-changed', event })
  })
  unsubRemoteCatalog = router.subscribeRemoteHostCatalog((event) => {
    post({ type: 'remote-host-catalog-changed', event })
  })
  unsubCode = workspaceClient.subscribeCodeIntelligenceChanged?.((event) =>
    post({ type: 'code-intelligence.changed', event }),
  )
  unsubPrep = workspaceClient.subscribeRuntimePreparationInvalidated?.((event) => {
    post({ type: 'runtime-preparation-invalidated', event })
  })

  const snap = keystore.getSnapshot()
  const desiredHostId =
    message.preferredActiveHostId &&
    snap.addedHosts.some((host) => host.hostId === message.preferredActiveHostId)
      ? message.preferredActiveHostId
      : snap.activeHostId && snap.addedHosts.some((host) => host.hostId === snap.activeHostId)
        ? snap.activeHostId
        : null

  if (desiredHostId && snap.relayUrl) {
    void router.activateHost(desiredHostId)
  }

  directory.setStatusEmitSuppressed(false)
  directory.emitStatus()
  return { ok: true, value: { status: directory.getStatus() } }
}

async function streamRemoteProjectImage(input: ProjectImageReadInput): Promise<{
  result: RpcResult<unknown>
  imageBytes?: ArrayBuffer
  imageMimeType?: ProjectImageMimeType
}> {
  if (!router || !workspaceClient) {
    return {
      result: {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host is not connected.' },
      },
    }
  }
  const activeRouter = router
  const activeHostId = activeRouter.getActiveHostId()
  const syncEpoch = activeRouter.getRemoteInterestSyncEpoch()
  const stillCurrent = () =>
    router === activeRouter &&
    activeRouter.getActiveHostId() === activeHostId &&
    activeRouter.getRemoteInterestSyncEpoch() === syncEpoch
  if (!activeHostId || !syncEpoch) {
    return {
      result: {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host is not connected.' },
      },
    }
  }

  const abortController = new AbortController()
  let abortKey: string | undefined = input.requestId
  if (abortKey) {
    activeImageStreamAborts.get(abortKey)?.abort()
    activeImageStreamAborts.set(abortKey, abortController)
  }

  try {
    const rawRes = await workspaceClient.readProjectImage(input)
    if (abortController.signal.aborted || !stillCurrent()) {
      return {
        result: {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Image preview load was cancelled.' },
        },
      }
    }
    if (!rawRes.ok) return { result: rawRes }

    // `RemoteClientTransport` already validated `project-image.read.request` against
    // `remoteProjectImageWireSchema`; strip host-internal stream fields before exposing to the UI.
    const image = rawRes.value as {
      readonly remoteStreamId?: string | undefined
      readonly streamGrantMeta?: unknown
      readonly mediaUrl?: unknown
      readonly metadataOnly?: boolean | undefined
      readonly dataUrl?: string | undefined
      readonly byteLength: number
      readonly mimeType: ProjectImageMimeType
      readonly [key: string]: unknown
    }
    const {
      remoteStreamId,
      streamGrantMeta: _ignoredGrant,
      mediaUrl: _ignoredMediaUrl,
      ...baseImage
    } = image
    if (!remoteStreamId) {
      if (!image.metadataOnly && !baseImage.dataUrl) {
        return {
          result: {
            ok: false,
            error: {
              code: 'INTERNAL',
              message: 'Remote host returned an image preview without media data.',
            },
          },
        }
      }
      return {
        result: {
          ok: true,
          value: {
            ...baseImage,
            ...(baseImage.dataUrl
              ? {
                  mediaLease: {
                    kind: 'inline' as const,
                    residentBytes: baseImage.dataUrl.length,
                    connectionBound: false,
                  },
                }
              : {}),
          },
        },
      }
    }

    if (image.byteLength > PROJECT_IMAGE_STREAM_BYTES) {
      return {
        result: {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Remote image stream cannot be fetched on the current connection.',
          },
        },
      }
    }

    if (!abortKey) {
      abortKey = remoteStreamId
      activeImageStreamAborts.get(abortKey)?.abort()
      activeImageStreamAborts.set(abortKey, abortController)
    }

    const totalBytes = image.byteLength
    const assembled = new Uint8Array(new ArrayBuffer(totalBytes))
    const offsets: number[] = []
    for (let offset = 0; offset < totalBytes; offset += REMOTE_PROJECT_IMAGE_CHUNK_BYTES) {
      offsets.push(offset)
    }

    let nextIndex = 0
    let failedResult: RpcResult<never> | undefined
    const runWorker = async (): Promise<void> => {
      while (!failedResult && !abortController.signal.aborted && stillCurrent()) {
        const current = nextIndex
        if (current >= offsets.length) return
        nextIndex += 1
        const offset = offsets[current]!
        const length = Math.min(REMOTE_PROJECT_IMAGE_CHUNK_BYTES, totalBytes - offset)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded 2-slot chunk pipeline.
        const chunkRes = await activeRouter.readRemoteProjectImageChunk(
          activeHostId,
          syncEpoch,
          { streamId: remoteStreamId, offset, length },
          abortController.signal,
        )
        if (!chunkRes.ok) {
          failedResult = chunkRes
          abortController.abort()
          return
        }
        const chunk = chunkRes.value
        let decoded: Uint8Array
        try {
          decoded = decodeBase64(chunk.dataBase64)
        } catch {
          failedResult = {
            ok: false,
            error: { code: 'INTERNAL', message: 'Remote image chunk contained invalid base64.' },
          }
          abortController.abort()
          return
        }
        const expectedEof = offset + decoded.byteLength === totalBytes
        if (
          chunk.streamId !== remoteStreamId ||
          chunk.offset !== offset ||
          chunk.totalBytes !== totalBytes ||
          decoded.byteLength !== length ||
          chunk.eof !== expectedEof
        ) {
          failedResult = {
            ok: false,
            error: { code: 'INTERNAL', message: 'Remote image chunk failed integrity validation.' },
          }
          abortController.abort()
          return
        }
        assembled.set(decoded, offset)
      }
    }

    await Promise.all(
      Array.from(
        { length: Math.min(IMAGE_STREAM_MAX_CONCURRENT_CHUNKS, Math.max(1, offsets.length)) },
        () => runWorker(),
      ),
    )

    if (failedResult) return { result: failedResult }
    if (abortController.signal.aborted || !stillCurrent()) {
      return {
        result: {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Image preview load was cancelled.' },
        },
      }
    }
    return {
      result: { ok: true, value: baseImage },
      imageBytes: assembled.buffer,
      imageMimeType: image.mimeType,
    }
  } finally {
    if (abortKey && activeImageStreamAborts.get(abortKey) === abortController) {
      activeImageStreamAborts.delete(abortKey)
    }
  }
}

function sanitizeUploadFileName(raw: string): string {
  const trimmed = raw.trim().replaceAll(/[\0/\\]/gu, '_')
  return (trimmed || 'image.png').slice(0, 255)
}

function switchedHostError(): RpcResult<never> {
  return {
    ok: false,
    error: {
      code: 'CONFLICT',
      message: 'Switched away from the remote computer before confirming the upload.',
      messageKey: 'remote_control.error.switched_host',
    },
  }
}

async function handleUploadBrowserImages(
  sessionId: string,
  expectedHostId: string,
  expectedConfigRevision: number,
  expectedConnectionEpoch: string,
  files: readonly BrowserImageUploadItem[],
): Promise<RpcResult<ConversationImage[]>> {
  if (!workspaceClient || !directory || !router) {
    return {
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host is not connected.' },
    }
  }
  const dir = directory
  const activeRouter = router
  const client = workspaceClient
  const targetMatches = () =>
    directory === dir &&
    router === activeRouter &&
    workspaceClient === client &&
    dir.getActiveWorkspaceHostId() === expectedHostId &&
    dir.getConfigRevision() === expectedConfigRevision &&
    activeRouter.getRemoteInterestSyncEpoch() === expectedConnectionEpoch

  if (!targetMatches()) {
    return switchedHostError()
  }

  const uploaded: ConversationImage[] = []
  const stagedIds: string[] = []
  const releaseAllStaged = async () => {
    if (!targetMatches()) return
    await Promise.all(
      stagedIds.map((id) =>
        client
          .writeConversationImage({ type: 'release', sessionId, imageId: id }, 'web')
          .catch(() => undefined),
      ),
    )
  }

  for (const file of files) {
    if (!targetMatches()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Release only when target still matches.
      await releaseAllStaged()
      return switchedHostError()
    }
    const bytes = new Uint8Array(file.bytes)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential per-image begin/append/seal upload protocol.
    const begin = await client.writeConversationImage(
      {
        type: 'begin',
        sessionId,
        clientImageId: crypto.randomUUID(),
        name: sanitizeUploadFileName(file.name),
      },
      'web',
    )
    if (!begin.ok) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Cleanup previously sealed batch images on partial failure.
      await releaseAllStaged()
      return begin
    }
    if (begin.value.offset !== 0 || begin.value.ready) {
      stagedIds.push(begin.value.imageId)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Cleanup staged batch on invalid begin ack.
      await releaseAllStaged()
      return {
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Remote host returned an invalid image begin state.' },
      }
    }
    const imageId = begin.value.imageId
    stagedIds.push(imageId)
    let offset = begin.value.offset
    let failed: RpcResult<never> | undefined
    while (offset < bytes.byteLength) {
      if (!targetMatches()) {
        failed = switchedHostError()
        break
      }
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + IMAGE_IO_BYTES))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential ordered chunk append.
      const append = await client.writeConversationImage(
        {
          type: 'append',
          sessionId,
          imageId,
          offset,
          data: encodeBase64(slice),
        },
        'web',
      )
      if (!append.ok) {
        failed = append
        break
      }
      if (
        append.value.imageId !== imageId ||
        append.value.offset !== offset + slice.byteLength ||
        append.value.ready
      ) {
        failed = {
          ok: false,
          error: { code: 'UNCERTAIN', message: 'Remote image upload acknowledgment mismatch.' },
        }
        break
      }
      offset = append.value.offset
    }
    if (failed) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Release entire staged batch on failure.
      await releaseAllStaged()
      return failed
    }
    if (!targetMatches()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Cleanup only if still on same host.
      await releaseAllStaged()
      return switchedHostError()
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Finalize uploaded image.
    const seal = await client.writeConversationImage(
      {
        type: 'seal',
        sessionId,
        imageId,
      },
      'web',
    )
    const checkedSeal = validateSealedImageWriteReply(
      seal,
      imageId,
      bytes.byteLength,
      'Remote host did not confirm sealed image metadata.',
    )
    if (!checkedSeal.ok) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Release entire staged batch on seal failure.
      await releaseAllStaged()
      return checkedSeal
    }
    uploaded.push(checkedSeal.value.image)
  }
  if (!targetMatches()) {
    return switchedHostError()
  }
  return { ok: true, value: uploaded }
}

async function handleRemoteControlRpc(
  method: string,
  args: readonly unknown[],
): Promise<RpcResult<unknown> | undefined> {
  if (!directory || !router) {
    return {
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote transport is not initialized.' },
    }
  }
  const dir = directory
  const activeRouter = router

  if (method === 'getRemoteControlStatus') {
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'getUploadTarget') {
    return {
      ok: true,
      value: {
        hostId: dir.getActiveWorkspaceHostId(),
        configRevision: dir.getConfigRevision(),
        connectionEpoch: activeRouter.getRemoteInterestSyncEpoch() ?? null,
      },
    }
  }

  if (method === 'saveRemoteRelaySettings') {
    const parsed = remoteRelaySettingsInputSchema.safeParse(args[0])
    if (!parsed.success) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid relay settings.' } }
    }
    const input: RemoteRelaySettingsInput = parsed.data
    const validatedUrl = validateRemoteRelayUrl(input.relayUrl)
    if (!validatedUrl.ok) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: validatedUrl.reason,
          messageKey: relayProbeErrorMessageKey('invalid_url'),
        },
      }
    }
    const currentSnap = dir.getKeystore().getSnapshot()
    const currentValidated = currentSnap.relayUrl
      ? validateRemoteRelayUrl(currentSnap.relayUrl)
      : undefined
    const sameOrigin = Boolean(
      currentValidated?.ok && currentValidated.value.relayOrigin === validatedUrl.value.relayOrigin,
    )
    // Never reuse or re-wrap a saved Relay Token for a different Relay origin.
    const effectiveToken = input.clearRelayToken
      ? undefined
      : input.relayToken !== undefined
        ? input.relayToken || undefined
        : sameOrigin
          ? currentSnap.relayToken
          : undefined

    abortActiveRelayProbe()
    const mySeq = saveProbeSeq
    const myConfigRev = dir.getConfigRevision()
    const probeAbort = new AbortController()
    activeSaveProbeAbort = probeAbort

    const probe = await probeRelayConnection({
      relayUrl: validatedUrl.value.normalizedUrl,
      relayToken: effectiveToken,
      expectedOrigin: validatedUrl.value.relayOrigin,
      authMode: 'first-frame',
      signal: probeAbort.signal,
    })
    if (activeSaveProbeAbort === probeAbort) activeSaveProbeAbort = undefined
    if (!probe.ok) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: probe.message,
          messageKey: relayProbeErrorMessageKey(probe.code),
        },
      }
    }
    return serializeRelayConfigCommit(async () => {
      if (mySeq !== saveProbeSeq || dir.getConfigRevision() !== myConfigRev || directory !== dir) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'Relay settings update was superseded.' },
        }
      }
      const latestSnap = dir.getKeystore().getSnapshot()
      const unchanged =
        latestSnap.relayUrl === validatedUrl.value.normalizedUrl &&
        (latestSnap.relayToken ?? undefined) === (effectiveToken ?? undefined)
      if (unchanged) {
        dir.setRelayError(undefined)
        dir.emitStatus()
        return { ok: true, value: dir.getStatus() }
      }
      await dir
        .getKeystore()
        .saveRelaySettings(validatedUrl.value.normalizedUrl, effectiveToken ?? '')
      dir.cancelPairing()
      activeRouter.disconnectAll()
      dir.bumpConfigRevision()
      dir.setRelayError(undefined)
      dir.emitStatus()
      return { ok: true, value: dir.getStatus() }
    })
  }

  if (method === 'clearRemoteRelaySettings') {
    abortActiveRelayProbe()
    return serializeRelayConfigCommit(async () => {
      if (directory !== dir) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote transport is not initialized.' },
        }
      }
      await dir.getKeystore().clearRelaySettings()
      dir.cancelPairing()
      activeRouter.disconnectAll()
      dir.bumpConfigRevision()
      dir.setRelayError(undefined)
      dir.emitStatus()
      return { ok: true, value: dir.getStatus() }
    })
  }

  if (method === 'pairWithRemoteHost') {
    const parsed = remoteControlPairWithHostInputSchema.safeParse(args[0])
    if (!parsed.success || !parsePairingCode(parsed.data.code)) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid pairing code.' } }
    }
    const input: RemoteControlPairWithHostInput = parsed.data
    const snap = dir.getKeystore().getSnapshot()
    if (!snap.relayUrl) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Configure your relay server first.' },
      }
    }
    dir.cancelPairing()
    const pairingConfigRev = dir.getConfigRevision()
    const myPairingSeq = dir.nextPairingSeq()
    const session = startClientPairingWithHost({
      relayUrl: snap.relayUrl,
      relayToken: snap.relayToken,
      authMode: 'first-frame',
      code: input.code,
      clientIdentity: snap.identity,
      clientName: snap.deviceName,
      clientPlatform: 'web',
      onStateChange: (next) => {
        if (
          directory !== dir ||
          !dir.isCurrentPairingSeq(myPairingSeq) ||
          dir.getConfigRevision() !== pairingConfigRev
        ) {
          return
        }
        dir.setClientPairingState(next)
        if (next.phase === 'completed' || next.phase === 'cancelled' || next.phase === 'failed') {
          if (dir.getPairingSession() === session) {
            dir.setPairingSession(undefined)
          }
        }
      },
      onRelayControlError: (err) => {
        if (
          directory !== dir ||
          !dir.isCurrentPairingSeq(myPairingSeq) ||
          dir.getConfigRevision() !== pairingConfigRev
        ) {
          return
        }
        dir.setRelayError(err ?? undefined)
      },
      onPaired: async (host) => {
        if (directory !== dir || dir.getConfigRevision() !== pairingConfigRev) {
          return { ok: false, reason: 'persist_failed' }
        }
        const latest = dir.getKeystore().getSnapshot()
        const alreadyExists = latest.addedHosts.some((entry) => entry.hostId === host.hostId)
        if (!alreadyExists && latest.addedHosts.length >= REMOTE_MAX_PAIRED_DEVICES) {
          return { ok: false, reason: 'device_limit' }
        }
        await dir.getKeystore().upsertAddedHost(host)
        if (directory === dir) dir.emitStatus()
        return { ok: true }
      },
    })
    dir.setPairingSession(session)
    dir.setClientPairingState(session.getState())
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'cancelRemoteClientPairing') {
    dir.cancelPairing()
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'disconnectRemoteHost') {
    const parsed = remoteControlDeviceIdInputSchema.safeParse(args[0])
    if (!parsed.success) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid device ID.' } }
    }
    const input: RemoteControlDeviceIdInput = parsed.data
    activeRouter.disconnectHost(input.deviceId)
    dir.emitStatus()
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'removeRemoteHost') {
    const parsed = remoteControlDeviceIdInputSchema.safeParse(args[0])
    if (!parsed.success) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid device ID.' } }
    }
    const input: RemoteControlDeviceIdInput = parsed.data
    dir.markHostRemoving(input.deviceId, true)
    activeRouter.disconnectHost(input.deviceId)
    try {
      await dir.getKeystore().removeAddedHost(input.deviceId)
      activeRouter.disconnectHost(input.deviceId)
    } finally {
      dir.markHostRemoving(input.deviceId, false)
      dir.emitStatus()
    }
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'activateRemoteHost') {
    const parsed = remoteControlActivateHostInputSchema.safeParse(args[0])
    if (!parsed.success) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid host activation input.' } }
    }
    const input: RemoteControlActivateHostInput = parsed.data
    const accepted = await activeRouter.activateHost(input.hostId)
    if (!accepted) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Host activation was superseded or the host was not found.',
        },
      }
    }
    dir.emitStatus()
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'setRemoteSidebarOrder') {
    const parsed = remoteControlSidebarOrderInputSchema.safeParse(args[0])
    if (!parsed.success) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid sidebar order.' } }
    }
    const input: RemoteControlSidebarOrderInput = parsed.data
    await dir.getKeystore().setSidebarPeerOrder(input.order)
    dir.emitStatus()
    return { ok: true, value: dir.getStatus() }
  }

  if (method === 'readRemoteHostCatalog') {
    const parsed = remoteControlDeviceIdInputSchema.safeParse(args[0])
    if (!parsed.success) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Invalid device ID.' } }
    }
    return activeRouter.readRemoteHostCatalog(parsed.data.deviceId)
  }

  return undefined
}

async function handleRpc(
  method: string,
  args: readonly unknown[],
): Promise<{
  result: RpcResult<unknown>
  imageBytes?: ArrayBuffer
  imageMimeType?: ProjectImageMimeType
}> {
  const remoteControl = await handleRemoteControlRpc(method, args)
  if (remoteControl !== undefined) return { result: remoteControl }

  if (!workspaceClient || !router) {
    return {
      result: {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host is not connected.' },
      },
    }
  }

  if (method === 'readProjectImage' && isObjectRecord(args[0])) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Forwarded ProjectImageReadInput from WebBridge.
    return streamRemoteProjectImage(args[0] as ProjectImageReadInput)
  }

  if (method === 'cancelProjectPreviewRead' && typeof args[0] === 'string') {
    const controller = activeImageStreamAborts.get(args[0])
    if (controller) {
      activeImageStreamAborts.delete(args[0])
      controller.abort()
    }
    return {
      result: workspaceClient.cancelProjectPreviewRead
        ? await workspaceClient.cancelProjectPreviewRead(args[0])
        : { ok: true, value: { ready: true } },
    }
  }

  const fn: unknown = Reflect.get(workspaceClient, method)
  if (typeof fn !== 'function') {
    return {
      result: {
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: `Method ${method} is not supported on Web.` },
      },
    }
  }
  const rawResult: unknown = await Reflect.apply(fn, workspaceClient, [...args])
  if (isObjectRecord(rawResult) && typeof rawResult.ok === 'boolean') {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Validated RpcResult envelope from WorkspaceRpcClient proxy.
    return { result: rawResult as RpcResult<unknown> }
  }
  return {
    result: {
      ok: false,
      error: { code: 'INTERNAL', message: `Unexpected RPC reply shape for ${method}.` },
    },
  }
}

self.addEventListener('message', (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data
  if (msg.type === 'dispose') {
    cleanupWorkerRuntime()
    post({ type: 'disposed' })
    return
  }
  if (msg.type === 'poke-reconnect') {
    // Only wake an already-authorized reconnect backoff timer (reconnecting/offline).
    // Never call activateHost() automatically, which would override explicit 4003/4002/4029 halts.
    router?.pokeReconnect()
    return
  }
  if (msg.type === 'init') {
    void handleInit(msg)
      .then((result) => post({ type: 'reply', id: msg.id, result }))
      .catch((error: unknown) => {
        post({
          type: 'reply',
          id: msg.id,
          result: {
            ok: false,
            error: {
              code: 'INTERNAL',
              message:
                error instanceof Error ? error.message : 'Failed to initialize browser worker.',
            },
          },
        })
      })
    return
  }
  if (msg.type === 'upload-images') {
    void handleUploadBrowserImages(
      msg.sessionId,
      msg.expectedHostId,
      msg.expectedConfigRevision,
      msg.expectedConnectionEpoch,
      msg.files,
    )
      .then((result) => post({ type: 'reply', id: msg.id, result }))
      .catch((error: unknown) => {
        post({
          type: 'reply',
          id: msg.id,
          result: {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message: error instanceof Error ? error.message : 'Image upload interrupted.',
            },
          },
        })
      })
    return
  }
  if (msg.type === 'rpc') {
    void handleRpc(msg.method, msg.args)
      .then(({ result, imageBytes, imageMimeType }) => {
        post(
          {
            type: 'reply',
            id: msg.id,
            result,
            ...(imageBytes ? { imageBytes, imageMimeType } : {}),
          },
          imageBytes ? [imageBytes] : undefined,
        )
        return undefined
      })
      .catch((error: unknown) => {
        post({
          type: 'reply',
          id: msg.id,
          result: {
            ok: false,
            error: {
              code: 'INTERNAL',
              message: error instanceof Error ? error.message : 'Worker RPC failed.',
            },
          },
        })
      })
  }
})
