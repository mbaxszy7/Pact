import { app, shell, BrowserWindow, ipcMain, dialog, type WebContents } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'

import type { ConversationPatch, RpcResult, SupportedUiLocale } from '@pact/contracts'

import {
  collaborationActionInputSchema,
  resolveLeadHandoffProposalInputSchema,
  revokeDelegationPolicyInputSchema,
  roleDelegationRespondInputSchema,
} from '@pact/contracts'
import {
  imageWriteInputSchema,
  imageReadInputSchema,
  imageChooseInputSchema,
  listUniversalSkillsInputSchema,
  readUniversalSkillPreviewInputSchema,
  setUniversalSkillEnabledInputSchema,
  approveUniversalSkillInputSchema,
  readSkillChangeProposalInputSchema,
  resolveSkillChangeProposalInputSchema,
  deleteUniversalSkillInputSchema,
  createBlankUniversalSkillInputSchema,
  inspectRemoteSkillUrlInputSchema,
  pickAndInspectLocalSkillDirectoryInputSchema,
  readSkillImportReviewFileInputSchema,
  installReviewedSkillInputSchema,
  discardSkillImportReviewInputSchema,
  skillCatalogReadSchema,
  skillDocumentReadSchema,
} from '@pact/contracts'
import {
  commentDraftRemoveInputSchema,
  commentDraftSaveInputSchema,
  CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER,
  conversationGetInputSchema,
  conversationInterestSchema,
  CONVERSATION_INTEREST_ITEMS,
  conversationReturnedInputActionSchema,
  conversationSendInputSchema,
  conversationInputWriteSchema,
  CONVERSATION_INPUT_WRITE_BYTES,
  conversationStopInputSchema,
  recoverOccupiedContextInputSchema,
  conversationQueueActionInputSchema,
  conversationQueueReturnInputSchema,
  conversationQueueEnabledInputSchema,
  createSideChatInputSchema,
  discardEmptySideChatInputSchema,
  listSideChatsInputSchema,
  loopBreakerActionInputSchema,
  readSideChatReceiptInputSchema,
  sessionForkInputSchema,
  sessionUsageGetInputSchema,
  IPC_CHANNELS,
} from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'

import { overlapsNativeSkills } from '../../../utility/conversation/pact-skills/native-roots'

export type ConversationIpcRegistration = (() => void) & {
  isSessionVisible: (sessionId: string) => boolean
  subscribeVisibilityChanges: (listener: () => void) => () => void
  setRemoteInterests: (sessionIds: string[]) => Promise<RpcResult<{ ready: true }>>
  clearWindowInterests: () => void
  resyncInterests: () => Promise<RpcResult<{ ready: true }>>
}

const BACKGROUND_SESSION_LIMIT = 256
const BACKGROUND_SIGNATURE_TTL_MS = 30_000

function backgroundSignature(raw: ConversationPatch, projected: ConversationPatch): string | null {
  // Receipts, interactions and explicit invalidations must survive identical header state.
  if (
    projected.receivedInputIds?.length ||
    projected.queuedInputIds?.length ||
    projected.messages.length ||
    projected.runs.length ||
    projected.documentProjection ||
    projected.forkOperation ||
    projected.loopBreaker ||
    raw.pendingNativeInteractions?.length ||
    raw.sessionControlActions?.length ||
    raw.skillChangeProposals !== undefined ||
    raw.resync ||
    raw.delegations?.length ||
    raw.terminalPreStartDelegations?.length ||
    raw.fanoutBatch
  )
    return null

  // Ordinary metadata includes the queue even when empty. Compare it before stripping,
  // retaining only a fixed-size digest. Send the original timestamps on every state change.
  const { observation, session, ...facts } = projected
  const { updatedAt: _updatedAt, ...header } = session
  return createHash('sha256')
    .update(JSON.stringify([observation.incarnation, header, facts, raw.queue]))
    .digest('hex')
}

function projectBackgroundPatch(payload: ConversationPatch): ConversationPatch {
  const strippedProjection =
    payload.skillChangeProposals !== undefined ||
    Boolean(payload.sessionControlActions?.length) ||
    payload.queue !== undefined ||
    Boolean(payload.delegations?.length) ||
    payload.fanoutBatch !== undefined ||
    Boolean(payload.terminalPreStartDelegations?.length) ||
    payload.messages.some((change) => change.message.role !== 'user') ||
    payload.runs.some((run) => !(run.status === 'failed' && run.failureKind === 'context_limit'))
  const filteredResync = strippedProjection
    ? {
        ...payload.resync,
        messages: true,
        drafts: payload.resync?.drafts ?? false,
        activityRunIds: payload.resync?.activityRunIds ?? [],
      }
    : payload.resync
  return {
    ...(payload.documentProjection ? { documentProjection: payload.documentProjection } : {}),
    version: payload.version,
    sessionId: payload.sessionId,
    observation: payload.observation,
    session: payload.session,
    ...(payload.receivedInputIds ? { receivedInputIds: payload.receivedInputIds } : {}),
    ...(payload.queuedInputIds ? { queuedInputIds: payload.queuedInputIds } : {}),
    // Message identity is a durable send ACK even when its document is
    // reading another Session. Retain it without transmitting the body.
    messages: payload.messages
      .filter((change) => change.message.role === 'user')
      .map((change) => ({
        mode: 'metadata' as const,
        message: change.message,
        hasComments: change.hasComments,
      })),
    // A terminal context rejection is a body-free fact. Keep its
    // identity for the App-level Error Toast even while another
    // Session owns the visible Transcript.
    runs: payload.runs
      .filter((run) => run.status === 'failed' && run.failureKind === 'context_limit')
      .map(({ failureMessage: _failureMessage, ...run }) => run),
    activities: [],
    activityStates: [],
    ...(payload.forkOperation ? { forkOperation: payload.forkOperation } : {}),
    ...(payload.forkBlocked !== undefined ? { forkBlocked: payload.forkBlocked } : {}),
    ...(payload.forkOperation && payload.pendingNativeInteractions
      ? { pendingNativeInteractions: payload.pendingNativeInteractions }
      : {}),
    ...(payload.latestRunId ? { latestRunId: payload.latestRunId } : {}),
    ...(payload.loopBreaker ? { loopBreaker: payload.loopBreaker } : {}),
    ...(filteredResync ? { resync: filteredResync } : {}),
  }
}

export function registerConversationIpcHandlers(
  trust: RendererTrust,
  utilityClient: UtilityProcessClient,
  getLocale: () => SupportedUiLocale = () => 'en',
  routing?: {
    readonly skillDataDir?: string | undefined
    readonly localUtilityClient?: UtilityProcessClient | undefined
    readonly isRemoteActive?: (() => boolean) | undefined
    readonly getRemoteSyncEpoch?: (() => string | undefined) | undefined
  },
): ConversationIpcRegistration {
  const localUtilityClient = routing?.localUtilityClient ?? utilityClient
  // Each trusted renderer document owns only its unsubmitted input parts.
  // A new UUID on navigation/restart prevents recycled WebContents IDs from taking ownership.
  const inputOwners = new Map<WebContents, { key: string; release: () => void }>()
  const inputOwner = (sender: WebContents): string | undefined => {
    const existing = inputOwners.get(sender)
    if (existing) return existing.key
    if (inputOwners.size >= CONVERSATION_INTEREST_ITEMS || sender.isDestroyed()) return undefined
    const key = randomUUID()
    const release = (): void => {
      sender.removeListener('destroyed', release)
      sender.removeListener('render-process-gone', release)
      sender.removeListener('did-start-navigation', navigate)
      inputOwners.delete(sender)
      void localUtilityClient.releaseConversationInputs(key)
    }
    const navigate = (
      _event: unknown,
      _url: string,
      inPlace: boolean,
      mainFrame: boolean,
    ): void => {
      if (mainFrame && !inPlace) release()
    }
    inputOwners.set(sender, { key, release })
    sender.once('destroyed', release)
    sender.once('render-process-gone', release)
    sender.on('did-start-navigation', navigate)
    return key
  }
  ipcMain.handle(IPC_CHANNELS.conversationImageWrite, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = imageWriteInputSchema.safeParse(raw),
      owner = input.success ? inputOwner(event.sender) : undefined
    return input.success && owner
      ? utilityClient.writeConversationImage(input.data, owner)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid image input.' } }
  })
  ipcMain.handle(IPC_CHANNELS.conversationImageRead, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = imageReadInputSchema.safeParse(raw),
      owner = input.success ? inputOwner(event.sender) : undefined
    return input.success && owner
      ? utilityClient.readConversationImage(input.data, owner)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose an image in this Session.' } }
  })
  ipcMain.handle(IPC_CHANNELS.conversationImageChoose, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = imageChooseInputSchema.safeParse(raw),
      owner = input.success ? inputOwner(event.sender) : undefined
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!input.success || !owner || !window)
      return { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid image window.' } }
    const { t } = createNativeTranslator(getLocale())
    const result = await dialog.showOpenDialog(window, {
      title: t('native.dialog.choose_images'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: t('native.dialog.choose_images.filter'),
          extensions: ['png', 'jpg', 'jpeg', 'webp'],
        },
      ],
    })
    if (result.canceled) return { ok: true, value: [] }
    if (inputOwners.get(event.sender)?.key !== owner)
      return { ok: false, error: { code: 'CONFLICT', message: 'The image input window changed.' } }
    return utilityClient.chooseConversationImages(input.data.sessionId, result.filePaths, owner)
  })
  ipcMain.handle(IPC_CHANNELS.conversationInput, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationInputWriteSchema.safeParse(rawInput)
    const ownerKey = input.success ? inputOwner(event.sender) : undefined
    return input.success && ownerKey
      ? utilityClient.writeConversationInput(input.data, ownerKey)
      : {
          ok: false,
          error: { code: 'VALIDATION', message: 'Choose a valid input part and window.' },
        }
  })
  const localOnly = {
    ok: false,
    error: { code: 'PERMISSION_DENIED', message: 'Skill management requires the local host.' },
  } as const
  const invalidSkill = {
    ok: false,
    error: { code: 'VALIDATION', message: 'Invalid Skill input.' },
  } as const
  ipcMain.handle(IPC_CHANNELS.universalSkillsList, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = listUniversalSkillsInputSchema.safeParse(raw)
    return input.success ? utilityClient.listUniversalSkills(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillPreviewRead, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = readUniversalSkillPreviewInputSchema.safeParse(raw)
    return input.success ? utilityClient.readUniversalSkillPreview(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillSetEnabled, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = setUniversalSkillEnabledInputSchema.safeParse(raw)
    return input.success ? utilityClient.setUniversalSkillEnabled(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillApprove, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = approveUniversalSkillInputSchema.safeParse(raw)
    return input.success ? utilityClient.approveUniversalSkill(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillProposalRead, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = readSkillChangeProposalInputSchema.safeParse(raw)
    return input.success ? utilityClient.readSkillChangeProposal(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillProposalResolve, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = resolveSkillChangeProposalInputSchema.safeParse(raw)
    return input.success ? utilityClient.resolveSkillChangeProposal(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillDelete, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = deleteUniversalSkillInputSchema.safeParse(raw)
    return input.success ? utilityClient.deleteUniversalSkill(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillCreateBlank, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = createBlankUniversalSkillInputSchema.safeParse(raw)
    return input.success ? utilityClient.createBlankUniversalSkill(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillImportReadFile, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = readSkillImportReviewFileInputSchema.safeParse(raw)
    return input.success ? utilityClient.readSkillImportReviewFile(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillImportInstall, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = installReviewedSkillInputSchema.safeParse(raw)
    return input.success ? utilityClient.installReviewedSkill(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillImportDiscard, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = discardSkillImportReviewInputSchema.safeParse(raw)
    return input.success ? utilityClient.discardSkillImportReview(input.data) : invalidSkill
  })
  ipcMain.handle(IPC_CHANNELS.universalSkillImportInspectRemote, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = inspectRemoteSkillUrlInputSchema.safeParse(raw)
    return input.success ? utilityClient.inspectRemoteSkillUrl(input.data) : invalidSkill
  })
  let picking = false
  ipcMain.handle(IPC_CHANNELS.universalSkillImportPickLocal, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    const input = pickAndInspectLocalSkillDirectoryInputSchema.safeParse(raw)
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!input.success || !window) return invalidSkill
    if (picking)
      return { ok: false, error: { code: 'CONFLICT', message: 'A folder picker is already open.' } }
    picking = true
    try {
      const { t } = createNativeTranslator(getLocale())
      const result = await dialog.showOpenDialog(window, {
        title: t('native.dialog.choose_skill_folder.title'),
        buttonLabel: t('native.dialog.choose_skill_folder.button'),
        properties: ['openDirectory'],
      })
      if (result.canceled) return { ok: true, value: { canceled: true } }
      trust.assertTrustedMainFrame(event)
      if (routing?.isRemoteActive?.()) return localOnly
      const directoryPath = result.filePaths[0]
      if (!directoryPath) return invalidSkill
      return await utilityClient.inspectLocalSkillDirectory({ ...input.data, directoryPath })
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not inspect the selected Skill folder.' },
      }
    } finally {
      picking = false
    }
  })
  let opening = false
  ipcMain.handle(IPC_CHANNELS.globalSkillsFolderOpen, async (event) => {
    trust.assertTrustedMainFrame(event)
    if (routing?.isRemoteActive?.()) return localOnly
    if (opening)
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'The Skills folder is already opening.' },
      }
    opening = true
    try {
      const data = routing?.skillDataDir ?? app.getPath('userData')
      if (!(await lstat(data)).isDirectory()) return localOnly
      if (await overlapsNativeSkills(join(data, 'skills'))) return localOnly
      const root = join(await realpath(data), 'skills')
      if (routing?.isRemoteActive?.()) return localOnly
      try {
        await mkdir(root, { mode: 0o700 })
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      }
      if (
        !(await lstat(root)).isDirectory() ||
        relative(root, await realpath(root)) !== '' ||
        (await overlapsNativeSkills(root)) ||
        routing?.isRemoteActive?.()
      )
        return localOnly
      trust.assertTrustedMainFrame(event)
      if (await shell.openPath(root)) throw new Error('Skill folder unavailable.')
      return { ok: true, value: { opened: true } }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not open the Skills folder.' },
      }
    } finally {
      opening = false
    }
  })
  ipcMain.handle(IPC_CHANNELS.skillDocumentRead, (event, input: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = skillDocumentReadSchema.safeParse(input)
    return parsed.success
      ? utilityClient.readSkillDocument(parsed.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid Skill document.' } }
  })
  ipcMain.handle(IPC_CHANNELS.skillDocumentCancel, (event, requestId: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = skillDocumentReadSchema.shape.requestId.safeParse(requestId)
    return parsed.success
      ? utilityClient.cancelSkillDocument(parsed.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid document request.' } }
  })
  ipcMain.handle(IPC_CHANNELS.skillCatalogCancel, (event, sessionId: unknown) => {
    trust.assertTrustedMainFrame(event)
    return typeof sessionId === 'string' && /^[a-f0-9-]{36}$/iu.test(sessionId)
      ? utilityClient.cancelSkillCatalog(sessionId)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid Skill owner.' } }
  })
  ipcMain.handle(IPC_CHANNELS.collaborationAction, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = collaborationActionInputSchema.safeParse(raw)
    return parsed.success
      ? utilityClient.actOnCollaboration(parsed.data)
      : {
          ok: false,
          error: { code: 'VALIDATION', message: 'Choose a current collaboration action.' },
        }
  })
  ipcMain.handle(IPC_CHANNELS.delegationRespond, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = roleDelegationRespondInputSchema.safeParse(raw)
    return parsed.success
      ? utilityClient.respondRoleDelegation(parsed.data)
      : {
          ok: false,
          error: { code: 'VALIDATION', message: 'Choose a valid delegation decision.' },
        }
  })
  ipcMain.handle(IPC_CHANNELS.delegationPolicyRevoke, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = revokeDelegationPolicyInputSchema.safeParse(raw)
    return parsed.success
      ? utilityClient.revokeDelegationPolicy(parsed.data)
      : {
          ok: false,
          error: { code: 'VALIDATION', message: 'Choose a valid delegation policy to revoke.' },
        }
  })
  ipcMain.handle(IPC_CHANNELS.conversationResolveLeadHandoff, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = resolveLeadHandoffProposalInputSchema.safeParse(raw)
    return parsed.success
      ? utilityClient.resolveLeadHandoffProposal(parsed.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Choose a valid Lead handoff action.',
          },
        })
  })
  ipcMain.handle(IPC_CHANNELS.conversationUsageGet, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = sessionUsageGetInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid Session to inspect usage.' },
      }
    }
    return (
      utilityClient.getSessionUsage?.(parsed.data) ?? {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Session usage is unavailable.' },
      }
    )
  })
  ipcMain.handle(IPC_CHANNELS.conversationBreakerRespond, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = loopBreakerActionInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid loop breaker action.' },
      }
    }
    return (
      utilityClient.respondLoopBreaker?.(parsed.data) ?? {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Loop breaker is unavailable.' },
      }
    )
  })
  ipcMain.handle(IPC_CHANNELS.skillCatalogRead, (event, input: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = skillCatalogReadSchema.safeParse(input)
    return parsed.success
      ? utilityClient.readSkillCatalog(parsed.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid Skill catalog.' } }
  })
  // Each trusted document owns one replacement interest. Propagation has one
  // in-flight operation and one latest state, never a queue of UI transitions.
  const interests = new Map<
    object,
    {
      sessionIds: string[]
      generation: number
      visible: () => boolean
      release: () => void
      background: Map<string, { signature: string; expiresAt: number }>
    }
  >()
  const visibilityListeners = new Set<() => void>()
  const notifyVisibility = (): void => {
    if (disposed) return
    for (const listener of visibilityListeners) listener()
  }
  ipcMain.handle(IPC_CHANNELS.sessionFork, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionForkInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.forkSession(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid fork action.' },
        })
  })
  let localRevision = 0,
    localAppliedRevision = 0,
    localForceGen = 0,
    remoteRevision = 0,
    remoteAppliedRevision = 0,
    remoteForceGen = 0,
    disposed = false
  let remoteSessionIds: string[] = []
  let lastSyncedRemote: { epoch: string; forceGen: number; idsKey: string } | undefined
  let lastSyncedLocal: { forceGen: number; idsKey: string } | undefined
  let localInFlightIdsKey: string | undefined
  let localSyncing: Promise<RpcResult<{ ready: true }>> | undefined
  let remoteSyncing: Promise<RpcResult<{ ready: true }>> | undefined
  const currentWindowIds = (): string[] => [
    ...new Set(
      [...interests.values()].flatMap((entry) => (entry.visible() ? entry.sessionIds : [])),
    ),
  ]
  const syncLocalInterests = (): Promise<RpcResult<{ ready: true }>> => {
    if (localSyncing) return localSyncing
    let run: Promise<RpcResult<{ ready: true }>> | undefined
    let settled = false
    run = (async (): Promise<RpcResult<{ ready: true }>> => {
      try {
        const deadline = performance.now() + 10_000
        while (localAppliedRevision !== localRevision) {
          if (performance.now() >= deadline)
            return {
              ok: false as const,
              error: { code: 'TIMEOUT' as const, message: 'Session interest update timed out.' },
            }
          const target = localRevision
          const startForceGen = localForceGen
          const remoteMode = Boolean(routing?.isRemoteActive?.())
          const sessionIds: string[] = []
          if (remoteMode) {
            // Local window is viewing a remote host: keep only inbound remote-host peer interests on local Utility.
            sessionIds.push(...remoteSessionIds)
          } else {
            lastSyncedRemote = undefined
            // Local visible sessions ALWAYS take priority inside CONVERSATION_INTEREST_ITEMS = 8.
            sessionIds.push(...currentWindowIds())
            for (const remoteId of remoteSessionIds) {
              if (sessionIds.length >= CONVERSATION_INTEREST_ITEMS) break
              if (!sessionIds.includes(remoteId)) sessionIds.push(remoteId)
            }
          }
          const localIdsKey = sessionIds.toSorted().join(',')
          if (
            remoteMode &&
            localUtilityClient !== utilityClient &&
            lastSyncedLocal?.forceGen === startForceGen &&
            lastSyncedLocal.idsKey === localIdsKey
          ) {
            localInFlightIdsKey = undefined
            localAppliedRevision = target
            continue
          }
          localInFlightIdsKey = localIdsKey
          // oxlint-disable-next-line no-await-in-loop -- One ordered latest-state propagation owner for local Utility.
          const result = await localUtilityClient.setConversationInterests(
            sessionIds,
            deadline - performance.now(),
          )
          localInFlightIdsKey = undefined
          if (result.ok && !disposed && localForceGen === startForceGen) {
            lastSyncedLocal = { forceGen: startForceGen, idsKey: localIdsKey }
          } else {
            lastSyncedLocal = undefined
          }
          if (!result.ok) {
            // A failed obsolete update must not swallow replacement or release.
            // Send the latest state within this deadline; never retry unchanged state.
            if (target === localRevision) return result
            continue
          }
          localAppliedRevision = target
        }
        return { ok: true as const, value: { ready: true as const } }
      } finally {
        settled = true
        localInFlightIdsKey = undefined
        if (run && localSyncing === run) localSyncing = undefined
      }
    })()
    if (!settled) localSyncing = run
    return run
  }
  const syncRemoteInterests = (): Promise<RpcResult<{ ready: true }>> => {
    if (remoteSyncing) return remoteSyncing
    let run: Promise<RpcResult<{ ready: true }>> | undefined
    let settled = false
    run = (async (): Promise<RpcResult<{ ready: true }>> => {
      try {
        const deadline = performance.now() + 10_000
        while (remoteAppliedRevision !== remoteRevision) {
          if (performance.now() >= deadline)
            return {
              ok: false as const,
              error: { code: 'TIMEOUT' as const, message: 'Session interest update timed out.' },
            }
          const target = remoteRevision
          if (!routing?.isRemoteActive?.()) {
            lastSyncedRemote = undefined
            remoteAppliedRevision = target
            continue
          }
          const epochBefore = routing.getRemoteSyncEpoch?.()
          const startForceGen = remoteForceGen
          const windowIds = currentWindowIds()
          const windowIdsKey = windowIds.toSorted().join(',')
          if (
            epochBefore !== undefined &&
            lastSyncedRemote?.epoch === epochBefore &&
            lastSyncedRemote.forceGen === startForceGen &&
            lastSyncedRemote.idsKey === windowIdsKey
          ) {
            remoteAppliedRevision = target
            continue
          }
          // oxlint-disable-next-line no-await-in-loop -- One ordered latest-state propagation owner for active remote host.
          const result = await utilityClient.setConversationInterests(
            windowIds,
            deadline - performance.now(),
          )
          const epochAfter = routing.getRemoteSyncEpoch?.()
          const forceBoundaryValid =
            !disposed &&
            (epochBefore === undefined
              ? remoteForceGen <= startForceGen + 1
              : epochAfter === epochBefore && remoteForceGen === startForceGen)
          if (result.ok && epochAfter !== undefined && forceBoundaryValid) {
            lastSyncedRemote = {
              epoch: epochAfter,
              forceGen: remoteForceGen,
              idsKey: windowIdsKey,
            }
          } else {
            lastSyncedRemote = undefined
          }
          if (!result.ok) {
            // A failed obsolete update must not swallow replacement or release.
            // Send the latest state within this deadline; never retry unchanged state.
            if (target === remoteRevision) return result
            continue
          }
          remoteAppliedRevision = target
        }
        return { ok: true as const, value: { ready: true as const } }
      } finally {
        settled = true
        if (run && remoteSyncing === run) remoteSyncing = undefined
      }
    })()
    if (!settled) remoteSyncing = run
    return run
  }
  const ensureLocalRemoteModeSync = (): void => {
    if (localUtilityClient === utilityClient) return
    const remotePeersKey = remoteSessionIds.toSorted().join(',')
    const localTargetMatches = localSyncing
      ? localInFlightIdsKey === remotePeersKey
      : lastSyncedLocal?.idsKey === remotePeersKey
    if (!localTargetMatches) {
      if (localSyncing) {
        lastSyncedLocal = undefined
        localForceGen += 1
      }
      localRevision += 1
      void syncLocalInterests()
    }
  }
  const syncWindowInterests = (advance: boolean): Promise<RpcResult<{ ready: true }>> => {
    if (routing?.isRemoteActive?.()) {
      if (advance) remoteRevision += 1
      ensureLocalRemoteModeSync()
      return syncRemoteInterests()
    }
    if (advance) localRevision += 1
    return syncLocalInterests()
  }
  ipcMain.handle(IPC_CHANNELS.conversationInterest, async (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationInterestSchema.safeParse(rawInput)
    if (!input.success)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid Session interest.' },
      }
    const nextSessionIds =
      input.data.sessionIds !== undefined
        ? [...new Set(input.data.sessionIds)]
        : input.data.sessionId
          ? [input.data.sessionId]
          : []
    if (nextSessionIds.length > CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose at most two active Sessions per viewer.' },
      }
    const sender = event.sender
    let entry = interests.get(sender)
    if (entry && input.data.generation <= entry.generation) return syncWindowInterests(false)
    const totalUniqueSessionIds = new Set(nextSessionIds)
    for (const [owner, existing] of interests) {
      if (owner === sender) continue
      for (const id of existing.sessionIds) totalUniqueSessionIds.add(id)
    }
    if (totalUniqueSessionIds.size > CONVERSATION_INTEREST_ITEMS)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Too many active Conversation sessions.' },
      }
    if (!entry) {
      const ownerWindow = BrowserWindow.fromWebContents(sender)
      if (!ownerWindow)
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Conversation window is unavailable.' },
        }
      if (interests.size === CONVERSATION_INTEREST_ITEMS)
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Too many Conversation viewers.' },
        }
      const background = new Map<string, { signature: string; expiresAt: number }>()
      const release = (): void => {
        background.clear()
        sender.removeListener('destroyed', release)
        sender.removeListener('did-start-navigation', navigate)
        sender.removeListener('render-process-gone', release)
        ownerWindow.removeListener('hide', visibilityChanged)
        ownerWindow.removeListener('show', visibilityChanged)
        ownerWindow.removeListener('minimize', visibilityChanged)
        ownerWindow.removeListener('restore', visibilityChanged)
        ownerWindow.removeListener('focus', focusChanged)
        ownerWindow.removeListener('blur', focusChanged)
        interests.delete(sender)
        if (!disposed) {
          void syncWindowInterests(true)
          notifyVisibility()
        }
      }
      const focusChanged = (): void => {
        notifyVisibility()
      }
      const visibilityChanged = (): void => {
        background.clear()
        void syncWindowInterests(true)
        notifyVisibility()
      }
      const navigate = (
        _event: unknown,
        _url: string,
        inPlace: boolean,
        mainFrame: boolean,
      ): void => {
        if (mainFrame && !inPlace) release()
      }
      entry = {
        background,
        sessionIds: [],
        generation: input.data.generation,
        release,
        visible: () =>
          !ownerWindow.isDestroyed() && ownerWindow.isVisible() && !ownerWindow.isMinimized(),
      }
      interests.set(sender, entry)
      sender.once('destroyed', release)
      sender.on('did-start-navigation', navigate)
      sender.once('render-process-gone', release)
      ownerWindow.on('hide', visibilityChanged)
      ownerWindow.on('show', visibilityChanged)
      ownerWindow.on('minimize', visibilityChanged)
      ownerWindow.on('restore', visibilityChanged)
      ownerWindow.on('focus', focusChanged)
      ownerWindow.on('blur', focusChanged)
    }
    entry.background.clear()
    entry.sessionIds = nextSessionIds
    entry.generation = input.data.generation
    notifyVisibility()
    return syncWindowInterests(true)
  })
  ipcMain.handle(IPC_CHANNELS.conversationGet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationGetInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getConversation(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.conversationSend, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationSendInputSchema.safeParse(rawInput)
    const withinBudget =
      input.success &&
      input.data.content.length <= CONVERSATION_INPUT_WRITE_BYTES &&
      Buffer.byteLength(JSON.stringify(input.data), 'utf8') <= 128 * 1024
    const ownerKey = withinBudget ? inputOwner(event.sender) : undefined
    return input.success && withinBudget && ownerKey
      ? utilityClient.sendConversationMessage(input.data, ownerKey)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Enter a message to send.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.steerQueuedConversationMessage, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationQueueActionInputSchema.safeParse(raw)
    return input.success
      ? utilityClient.steerQueuedConversationMessage(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a current queued message.' } }
  })
  ipcMain.handle(IPC_CHANNELS.returnQueuedConversationMessage, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationQueueReturnInputSchema.safeParse(raw)
    return input.success
      ? utilityClient.returnQueuedConversationMessage(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a current queued message.' } }
  })
  ipcMain.handle(IPC_CHANNELS.removeQueuedConversationMessage, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationQueueActionInputSchema.safeParse(raw)
    return input.success
      ? utilityClient.removeQueuedConversationMessage(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a current queued message.' } }
  })
  ipcMain.handle(IPC_CHANNELS.resumeConversationQueue, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationQueueActionInputSchema.safeParse(raw)
    return input.success
      ? utilityClient.resumeConversationQueue(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a current paused message.' } }
  })
  ipcMain.handle(IPC_CHANNELS.setConversationQueueEnabled, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationQueueEnabledInputSchema.safeParse(raw)
    return input.success
      ? utilityClient.setConversationQueueEnabled(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a current Session queue.' } }
  })

  ipcMain.handle(IPC_CHANNELS.conversationStop, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationStopInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.stopConversation(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a Session to stop.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.conversationRecoverOccupiedContext, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = recoverOccupiedContextInputSchema.safeParse(rawInput)
    return input.success && utilityClient.recoverOccupiedNativeContext
      ? utilityClient.recoverOccupiedNativeContext(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid thread to recover.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.conversationReturnedInput, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = conversationReturnedInputActionSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.resolveReturnedInput(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a returned input action.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.commentDraftSave, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = commentDraftSaveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.saveCommentDraft(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Enter a valid Comment draft.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.commentDraftRemove, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = commentDraftRemoveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.removeCommentDraft(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Comment draft.' },
        })
  })

  ipcMain.handle(
    IPC_CHANNELS.commentSourceResolve,
    (event, sessionId: unknown, commentId: unknown) => {
      trust.assertTrustedMainFrame(event)
      return typeof sessionId === 'string' && typeof commentId === 'string'
        ? utilityClient.resolveCommentSource(sessionId, commentId)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Comment.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.sideChatCreate, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = createSideChatInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.createSideChat(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid side chat request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sideChatCreateReceipt, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = readSideChatReceiptInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.readCreateSideChatReceipt(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid side chat operation.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sideChatList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = listSideChatsInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.listSideChats(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid side chat page.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sideChatDiscardEmpty, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = discardEmptySideChatInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.discardEmptySideChat(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid side chat.' },
        })
  })

  // The local and remote transports validate patch DTOs before notifying subscribers.
  const unsubscribe = utilityClient.subscribeConversation((payload, progress) => {
    let backgroundPayload: ConversationPatch | undefined
    let signature: string | null | undefined
    for (const window of trust.trustedWindows()) {
      const entry = interests.get(window.webContents)
      const interested = Boolean(entry?.sessionIds.includes(payload.sessionId) && entry.visible())
      if (progress && !interested) continue
      const routed = interested ? payload : (backgroundPayload ??= projectBackgroundPatch(payload))
      const cache = entry?.background
      if (interested || !cache) {
        cache?.delete(payload.sessionId)
        window.webContents.send(IPC_CHANNELS.conversationChanged, routed)
        continue
      }
      if (signature === undefined) signature = backgroundSignature(payload, routed)
      const previous = cache.get(payload.sessionId)
      const now = performance.now()
      if (previous && previous.signature === signature && previous.expiresAt > now) {
        cache.delete(payload.sessionId)
        cache.set(payload.sessionId, previous)
        continue
      }
      window.webContents.send(IPC_CHANNELS.conversationChanged, routed)
      cache.delete(payload.sessionId)
      if (signature !== null) {
        if (cache.size >= BACKGROUND_SESSION_LIMIT) cache.delete(cache.keys().next().value!)
        cache.set(payload.sessionId, { signature, expiresAt: now + BACKGROUND_SIGNATURE_TTL_MS })
      }
    }
  })

  const unsubscribeCatalogPush =
    utilityClient.subscribeSessionCatalogPush?.((payload) => {
      for (const window of trust.trustedWindows()) {
        window.webContents.send(IPC_CHANNELS.sessionCatalogChanged, payload)
      }
    }) ?? (() => undefined)

  const unsubscribeRuntimePreparationInvalidated =
    utilityClient.subscribeRuntimePreparationInvalidated?.((payload) => {
      for (const window of trust.trustedWindows()) {
        window.webContents.send(IPC_CHANNELS.runtimePreparationInvalidated, payload)
      }
    }) ?? (() => undefined)

  const dispose = (): void => {
    disposed = true
    for (const entry of interests.values()) entry.release()
    for (const owner of inputOwners.values()) owner.release()
    inputOwners.clear()
    ipcMain.removeHandler(IPC_CHANNELS.conversationImageWrite)
    ipcMain.removeHandler(IPC_CHANNELS.conversationImageRead)
    ipcMain.removeHandler(IPC_CHANNELS.conversationImageChoose)
    ipcMain.removeHandler(IPC_CHANNELS.conversationInput)
    interests.clear()
    remoteSessionIds = []
    lastSyncedRemote = undefined
    lastSyncedLocal = undefined
    localForceGen += 1
    remoteForceGen += 1
    localRevision += 1
    void syncLocalInterests()
    if (routing?.isRemoteActive?.()) {
      remoteRevision += 1
      void syncRemoteInterests()
    }
    ipcMain.removeHandler(IPC_CHANNELS.conversationInterest)
    ipcMain.removeHandler(IPC_CHANNELS.sessionFork)
    ipcMain.removeHandler(IPC_CHANNELS.skillCatalogCancel)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillsList)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillPreviewRead)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillSetEnabled)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillApprove)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillProposalRead)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillProposalResolve)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillDelete)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillCreateBlank)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillImportInspectRemote)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillImportPickLocal)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillImportReadFile)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillImportInstall)
    ipcMain.removeHandler(IPC_CHANNELS.universalSkillImportDiscard)
    ipcMain.removeHandler(IPC_CHANNELS.globalSkillsFolderOpen)
    ipcMain.removeHandler(IPC_CHANNELS.skillCatalogRead)
    ipcMain.removeHandler(IPC_CHANNELS.skillDocumentRead)
    ipcMain.removeHandler(IPC_CHANNELS.skillDocumentCancel)
    ipcMain.removeHandler(IPC_CHANNELS.collaborationAction)
    ipcMain.removeHandler(IPC_CHANNELS.delegationRespond)
    ipcMain.removeHandler(IPC_CHANNELS.delegationPolicyRevoke)
    ipcMain.removeHandler(IPC_CHANNELS.conversationResolveLeadHandoff)
    ipcMain.removeHandler(IPC_CHANNELS.conversationUsageGet)
    ipcMain.removeHandler(IPC_CHANNELS.conversationBreakerRespond)
    ipcMain.removeHandler(IPC_CHANNELS.conversationGet)
    ipcMain.removeHandler(IPC_CHANNELS.conversationSend)
    ipcMain.removeHandler(IPC_CHANNELS.steerQueuedConversationMessage)
    ipcMain.removeHandler(IPC_CHANNELS.returnQueuedConversationMessage)
    ipcMain.removeHandler(IPC_CHANNELS.removeQueuedConversationMessage)
    ipcMain.removeHandler(IPC_CHANNELS.resumeConversationQueue)
    ipcMain.removeHandler(IPC_CHANNELS.setConversationQueueEnabled)
    ipcMain.removeHandler(IPC_CHANNELS.conversationStop)
    ipcMain.removeHandler(IPC_CHANNELS.conversationRecoverOccupiedContext)
    ipcMain.removeHandler(IPC_CHANNELS.conversationReturnedInput)
    ipcMain.removeHandler(IPC_CHANNELS.commentDraftSave)
    ipcMain.removeHandler(IPC_CHANNELS.commentDraftRemove)
    ipcMain.removeHandler(IPC_CHANNELS.commentSourceResolve)
    ipcMain.removeHandler(IPC_CHANNELS.sideChatCreate)
    ipcMain.removeHandler(IPC_CHANNELS.sideChatCreateReceipt)
    ipcMain.removeHandler(IPC_CHANNELS.sideChatList)
    ipcMain.removeHandler(IPC_CHANNELS.sideChatDiscardEmpty)
    unsubscribe()
    unsubscribeCatalogPush()
    unsubscribeRuntimePreparationInvalidated()
    visibilityListeners.clear()
  }
  const isSessionVisible = (sessionId: string): boolean =>
    [...interests.values()].some((entry) => entry.sessionIds.includes(sessionId) && entry.visible())
  const subscribeVisibilityChanges = (listener: () => void): (() => void) => {
    visibilityListeners.add(listener)
    return () => {
      visibilityListeners.delete(listener)
    }
  }
  const setRemoteInterests = (nextIds: string[]): Promise<RpcResult<{ ready: true }>> => {
    remoteSessionIds = [...new Set(nextIds)].slice(0, CONVERSATION_INTEREST_ITEMS)
    localRevision += 1
    return syncLocalInterests()
  }
  const clearWindowInterests = (): void => {
    if (disposed) return
    for (const entry of interests.values()) {
      entry.background.clear()
      entry.sessionIds = []
    }
    localRevision += 1
    remoteRevision += 1
    void syncLocalInterests()
    void syncRemoteInterests()
  }
  const resyncInterests = (): Promise<RpcResult<{ ready: true }>> => {
    if (disposed) return Promise.resolve({ ok: true, value: { ready: true } })
    for (const entry of interests.values()) entry.background.clear()
    lastSyncedRemote = undefined
    remoteForceGen += 1
    if (routing?.isRemoteActive?.()) {
      ensureLocalRemoteModeSync()
      remoteRevision += 1
      return syncRemoteInterests()
    }
    lastSyncedLocal = undefined
    localForceGen += 1
    localRevision += 1
    return syncLocalInterests()
  }
  return Object.assign(dispose, {
    isSessionVisible,
    subscribeVisibilityChanges,
    setRemoteInterests,
    clearWindowInterests,
    resyncInterests,
  })
}
