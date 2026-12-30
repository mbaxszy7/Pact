import { randomUUID } from 'node:crypto'
import { setImmediate as yieldImmediate } from 'node:timers/promises'

import type { AgentAdapter } from '@pact/agent-runtime'
import type {
  ConversationPatch,
  NativeAttentionPage,
  NativeAttentionReadInput,
  NativePresenceSnapshot,
  NativePresenceVersion,
  NativeQuitOperationInput,
  NativeQuitPreparation,
  NativeQuitSessionRow,
  NativeSessionRow,
  RpcResult,
  SessionDeleteConfirmInput,
  SessionDeletePrepareInput,
  SessionDeletePreview,
  SessionDeleteReceipt,
  SessionWorktreeArchiveDisposition,
  WorkspaceArchivePrepareInput,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
  WorkspaceArchiveScope,
  WorkspaceArchiveTask,
  WorkspaceArchiveWorktreeInfo,
} from '@pact/contracts'

import {
  classifyWorkspaceArchiveMessage,
  NATIVE_MENU_ITEMS,
  NATIVE_QUIT_PREPARATION_MS,
  sessionDeletePreviewSchema,
  WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES,
  WORKSPACE_ARCHIVE_PREVIEW_MS,
  WORKSPACE_ARCHIVE_STOP_MS,
  WORKSPACE_ARCHIVE_TASK_LIMIT,
} from '@pact/contracts'
import {
  SessionDeleteScopeChangedError,
  WorkspaceArchiveConflictError,
  type DeleteSessionPermanentlyResult,
} from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { NativeObservation } from '../conversation-types'

import { canonicalizePathSync } from '../../session-workspace/session-workspace-root'
import { AgyAgentAdapter } from '../agy-agent-adapter'
import { MAX_AGENT_OPERATIONS } from '../conversation-types'
import { disposeDefaultAgySkillProbes } from '../native-skill-catalog'

const COMPLETED_DELETE_RECEIPT_MAX_ITEMS = 16
const COMPLETED_DELETE_RECEIPT_TTL_MS = 5 * 60_000
const PENDING_DELETE_SCOPE_MAX_ITEMS = 16

const ARCHIVE_TO_DELETE_BLOCKED_KEY: Readonly<Record<string, string>> = {
  'archive.blocked.too_many_active_tasks': 'delete_session.blocked.too_many_active_tasks',
  'archive.blocked.unsupported_active_work': 'delete_session.blocked.unsupported_active_work',
  'archive.blocked.worktree_busy': 'delete_session.blocked.worktree_busy',
}

interface PendingDeleteScope {
  readonly sessionId: string
  readonly worktreeId: string | null
  readonly sideChatIds: readonly string[]
  readonly expiresAt: number
}

export class ArchiveAndQuitCoordinator {
  private readonly completedDeleteReceipts = new Map<
    string,
    { receipt: SessionDeleteReceipt; expiresAt: number }
  >()
  private readonly pendingDeleteScopes = new Map<string, PendingDeleteScope>()

  constructor(private readonly core: ConversationRuntimeCore) {}

  sessionTitleChanged(sessionId: string): void {
    this.core.interactions.scheduleNativeTitleSync(sessionId)
  }

  subscribeNativePresence(listener: (version: NativePresenceVersion) => void): () => void {
    if (this.core.nativeListeners.size >= 1)
      throw new Error('Native metadata already has its Utility subscriber.')
    this.core.nativeListeners.add(listener)
    return () => {
      this.core.nativeListeners.delete(listener)
    }
  }

  nativeMetadataChanged(): void {
    if (this.core.disposed) return
    this.core.trimIdleAdapters()
    this.core.nativeRevision += 1
    const version = this.nativePresenceVersion()
    for (const listener of this.core.nativeListeners) {
      try {
        listener(version)
      } catch {
        // Presence listener errors are non-authoritative and must never disrupt lifecycle cleanup.
      }
    }
  }

  nativePresenceVersion(): NativePresenceVersion {
    return { incarnation: this.core.nativeIncarnation, revision: this.core.nativeRevision }
  }

  initializeNativePresence(): Promise<void> {
    this.core.nativeInitialization ??= (async () => {
      let initialize = !this.core.sessions.nativeInitialized()
      let after: string | undefined
      while (!this.core.disposed) {
        const ids = initialize
          ? this.core.sessions.nativeInitializationPage(after)
          : this.core.sessions.nativeAttentionRefreshPage(after)
        if (!ids.length) {
          if (!initialize) {
            if (after) this.nativeMetadataChanged()
            break
          }
          this.core.sessions.finishNativeInitialization()
          this.nativeMetadataChanged()
          initialize = false
          after = undefined
          continue
        }
        this.core.conversations.initializeNativeAttention(ids)
        after = ids.at(-1)
        // oxlint-disable-next-line no-await-in-loop -- Project at most 25 sessions before yielding.
        await yieldImmediate()
      }
    })()
    return this.core.nativeInitialization
  }

  liveNativeRows(): { running: NativeSessionRow[]; attention: NativeSessionRow[] } {
    const states = new Map<string, NativeSessionRow['state']>()
    const add = (id: string, state: NativeSessionRow['state']): void => {
      if (!states.has(id) || state === 'recovering') states.set(id, state)
    }
    for (const id of this.core.triage.activeSessions())
      if (this.core.triage.isWaking(id)) add(id, 'preparing')
    const referenced = new Set<AgentAdapter>()
    for (const owner of this.core.activeExecutions.values())
      if (owner.adapter) referenced.add(owner.adapter)
    for (const owner of this.core.nativeChecks.values())
      if (owner.adapter) referenced.add(owner.adapter)
    for (const owner of this.core.nativeForks.values())
      for (const adapter of owner.activeAdapters ?? []) referenced.add(adapter)
    const cached = new Set([...this.core.adapters.values()].map((entry) => entry.adapter))
    if ([...referenced].some((adapter) => !cached.has(adapter)))
      throw new Error('An active native Adapter is absent from its physical owner.')
    for (const entry of this.core.adapters.values()) {
      if (
        this.core.triage.owns(entry.adapter) ||
        (!referenced.has(entry.adapter) && !entry.adapter.hasActiveBackgroundWork?.())
      )
        continue
      const recovering =
        [...this.core.nativeChecks.values()].some((owner) => owner.adapter === entry.adapter) ||
        [...this.core.nativeForks.values()].some((owner) =>
          owner.activeAdapters?.has(entry.adapter),
        ) ||
        [...this.core.activeExecutions.values()].some(
          (owner) =>
            owner.adapter === entry.adapter &&
            this.core.conversations.nativeRunStatus(owner.run.id) === 'recovering',
        )
      add(entry.sessionId, recovering ? 'recovering' : 'running')
    }
    const attention = new Map<string, NativeSessionRow>()
    for (const pending of this.core.permissions.values()) {
      if (!this.core.interactions.interactionCurrent(pending)) continue
      const row = this.core.sessions.findNativeRow(pending.sessionId)
      if (!row) continue
      const prior = attention.get(row.sessionId)
      if (!prior || pending.request.kind === 'approval')
        attention.set(row.sessionId, {
          ...row,
          state:
            pending.request.kind === 'approval' || pending.request.kind === undefined
              ? 'approval'
              : 'input',
        })
    }
    if (attention.size > MAX_AGENT_OPERATIONS || states.size > MAX_AGENT_OPERATIONS)
      throw new Error('Native owner metadata exceeds its item budget.')
    const running = [...states].flatMap(([id, state]) => {
      const row = this.core.sessions.findNativeRow(id)
      return row ? [{ ...row, state }] : []
    })
    return { running, attention: [...attention.values()] }
  }

  getNativePresence(): RpcResult<NativePresenceSnapshot> {
    if (!this.core.sessions.nativeInitialized())
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Session metadata is starting.' },
      }
    try {
      const live = this.liveNativeRows()
      const liveIds = new Set(live.attention.map((row) => row.sessionId))
      const durable = this.core.sessions
        .nativeAttention()
        .filter((item) => !liveIds.has(item.row.sessionId))
      const attention = [...live.attention, ...durable.map((item) => item.row)].slice(0, 5)
      const attentionIds = new Set(attention.map((row) => row.sessionId))
      const running = live.running
        .filter((row) => !attentionIds.has(row.sessionId) && !liveIds.has(row.sessionId))
        .slice(0, NATIVE_MENU_ITEMS)
      const grouped = new Set([
        ...liveIds,
        ...attentionIds,
        ...live.running.map((row) => row.sessionId),
      ])
      const recent = this.core.sessions
        .nativeRecent()
        .filter((row) => !grouped.has(row.sessionId))
        .slice(0, 5)
        .map((row) => {
          if (this.core.gate.nativeLogicalPreparation(row.sessionId)) row.state = 'preparing'
          return row
        })
      const attentionTotal =
        this.core.sessions.nativeAttentionTotal() +
        live.attention.filter((row) => !this.core.sessions.nativeNeedsAttention(row.sessionId))
          .length
      return {
        ok: true,
        value: {
          version: this.nativePresenceVersion(),
          running,
          attention,
          recent,
          attentionTotal,
        },
      }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Native Session metadata could not be loaded.' },
      }
    }
  }

  readNativeAttention(input: NativeAttentionReadInput): RpcResult<NativeAttentionPage> {
    if (!this.core.sessions.nativeInitialized())
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Session metadata is starting.' },
      }
    const version = this.nativePresenceVersion()
    if (
      input.cursor &&
      (input.cursor.incarnation !== version.incarnation ||
        input.cursor.revision !== version.revision)
    )
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Session attention changed. Reload its first page.' },
      }
    try {
      const live = this.liveNativeRows().attention
      const liveIds = new Set(live.map((row) => row.sessionId))
      let liveOffset = input.cursor?.liveOffset ?? 0
      const rows = live.slice(liveOffset, liveOffset + 5)
      liveOffset += rows.length
      let after = input.cursor?.after
      const candidates = this.core.sessions.nativeAttention(after)
      for (const item of candidates) {
        if (rows.length === 5) break
        after = { ordinal: item.ordinal, id: item.row.sessionId }
        if (!liveIds.has(item.row.sessionId)) rows.push(item.row)
      }
      const remainingDurable = candidates.some(
        (item) =>
          !liveIds.has(item.row.sessionId) &&
          !rows.some((row) => row.sessionId === item.row.sessionId) &&
          (!after ||
            item.ordinal < after.ordinal ||
            (item.ordinal === after.ordinal && item.row.sessionId < after.id)),
      )
      const total =
        this.core.sessions.nativeAttentionTotal() +
        live.filter((row) => !this.core.sessions.nativeNeedsAttention(row.sessionId)).length
      return {
        ok: true,
        value: {
          version,
          sessions: rows,
          total,
          ...(liveOffset < live.length || remainingDurable
            ? { nextCursor: { ...version, liveOffset, ...(after ? { after } : {}) } }
            : {}),
        },
      }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Sessions needing attention could not be loaded.' },
      }
    }
  }

  prepareNativeQuit(
    input: NativeQuitOperationInput,
    otherPreparationActive = false,
  ): RpcResult<NativeQuitPreparation> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.nativeQuitPreparation?.operationId === input.operationId)
      return this.core.nativeQuitPreparation.expired
        ? this.core.quitPrepared()
        : this.core.nativeQuitPreparation.result
    if (this.core.nativeQuitPreparation?.sealed) return this.core.quitPrepared()
    clearTimeout(this.core.nativeQuitPreparation?.timer)
    // Even a failed metadata query must leave this accepted operation
    // cancellable. Keep the failure itself, never an invented idle result.
    const quitOwner = {
      operationId: input.operationId,
      result: {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'Running work could not be confirmed. Review before exiting.',
        },
      } as RpcResult<NativeQuitPreparation>,
      sealed: false,
      expired: false,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    }
    this.core.nativeQuitPreparation = quitOwner
    quitOwner.timer = setTimeout(() => {
      if (this.core.nativeQuitPreparation === quitOwner) {
        quitOwner.sealed = false
        quitOwner.expired = true
        this.core.collaboration.schedulePendingRoutedContinuations()
        this.core.delegations.reconcilePendingSessions()
      }
    }, NATIVE_QUIT_PREPARATION_MS)
    quitOwner.timer.unref()
    try {
      const rows = this.liveNativeRows()
      const identities = new Set([...rows.running, ...rows.attention].map((row) => row.sessionId))
      for (const id of this.core.triage.activeSessions()) identities.add(id)
      for (const owner of this.core.preparingSends.values()) identities.add(owner.input.sessionId)
      for (const owner of this.core.sendAndSteer.directFanoutSnapshots())
        identities.add(owner.sessionId)
      for (const owner of this.core.executor.finalizingAuditSnapshots())
        identities.add(owner.sessionId)
      for (const id of this.core.executor.failedWorkspaceFinalizationSessionIds())
        identities.add(id)
      for (const owner of this.core.preparingContinuations.values()) identities.add(owner.sessionId)
      for (const id of this.core.delegations.activeSessionIds()) identities.add(id)
      for (const sessionId of this.core.routingOpenInputs.keys()) identities.add(sessionId)
      for (const key of this.core.nativeChecks.keys()) identities.add(key.split(':')[0]!)
      for (const id of this.core.forkPreparations.keys()) identities.add(id)
      for (const owner of this.core.nativeForks.values())
        identities.add(owner.sessionId ?? owner.sourceSessionId)
      for (const id of this.core.workspaceChanges?.pendingSessionIds() ?? []) identities.add(id)
      for (const id of this.core.sessionWorktrees?.busySessionIds() ?? []) identities.add(id)
      for (const id of this.core.titleEnrichments.keys()) identities.add(id)
      for (const id of this.core.nativeTitleSyncs.keys()) identities.add(id)
      if (this.core.universalDiscovery?.sessionId)
        identities.add(this.core.universalDiscovery.sessionId)
      if (this.core.skillDocumentOwner?.sessionId)
        identities.add(this.core.skillDocumentOwner.sessionId)
      if (this.core.skillProposalRead?.sessionId)
        identities.add(this.core.skillProposalRead.sessionId)
      for (const owner of this.core.skillDiscoveries.values()) identities.add(owner.sessionId)
      for (const owner of this.core.conversations.pendingRoutedContinuations())
        identities.add(owner.sessionId)
      for (const owner of this.core.conversations.pendingCollaborationInputs(undefined, 64))
        identities.add(owner.sessionId)
      for (const entry of this.core.unrecordedArchiveFailures.values())
        identities.add(entry.sessionId)
      for (const owner of this.core.nativeObservations.values()) {
        if (
          owner.archiver.failureRecordingError !== undefined ||
          owner.backgroundReportRecordingError !== undefined
        ) {
          identities.add(owner.archiver.sessionId)
        }
      }
      const unsettled = this.core.conversations.nativeQuitUnsettled([...identities])
      const activeCount =
        identities.size +
        unsettled.count +
        Number(
          (otherPreparationActive ||
            this.core.unrecordedArchiveFailureOverflow ||
            this.core.gate.hasActiveWorkspaceWrites()) &&
            identities.size === 0 &&
            unsettled.count === 0,
        )
      const listed = [...new Set([...identities, ...unsettled.sessionIds])]
        .slice(0, 5)
        .flatMap<NativeQuitSessionRow>((id) => {
          const row = this.core.sessions.findNativeRow(id)
          return row
            ? [
                {
                  ...row,
                  state:
                    rows.attention.find((item) => item.sessionId === id)?.state ??
                    rows.running.find((item) => item.sessionId === id)?.state ??
                    (this.core.gate.nativeLogicalPreparation(id) ? 'preparing' : 'unsettled'),
                },
              ]
            : []
        })
      const result: NativeQuitPreparation = {
        operationId: input.operationId,
        state: activeCount ? 'confirmation_required' : 'idle_prepared',
        activeCount,
        sessions: listed,
      }
      quitOwner.result = { ok: true, value: result }
      quitOwner.sealed = activeCount === 0
    } catch {
      // The bounded owner retains the uncertain result for cancellation/readback.
    }
    return quitOwner.result
  }

  cancelNativeQuit(
    input: NativeQuitOperationInput,
  ): RpcResult<{ operationId: string; cancelled: true }> {
    const owner = this.core.nativeQuitPreparation
    if (!owner || owner.operationId !== input.operationId)
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'This exit preparation is no longer current.' },
      }
    clearTimeout(owner.timer)
    owner.sealed = false
    owner.expired = true
    this.core.collaboration.schedulePendingRoutedContinuations()
    this.core.delegations.reconcilePendingSessions()
    return { ok: true, value: { operationId: input.operationId, cancelled: true } }
  }

  async prepareWorkspaceArchiveWithWorktreeStatus(
    input: WorkspaceArchivePrepareInput,
    options?: { readonly destructive?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceArchivePreview>> {
    if (this.core.disposed) return this.core.shuttingDown()
    // Only the asynchronous user path may inspect a possibly half-removed checkout.
    try {
      const archives = this.core.conversations.archives
      for (const id of archives.unresolvedOperations(input.scope)) {
        const snapshot = archives.readUnresolvedScopeOptions(id)
        if (snapshot.removeWorktreeId || snapshot.legacy) {
          // oxlint-disable-next-line no-await-in-loop -- Serialize bounded physical identity inspections.
          await this.reconcileArchive(id, options?.destructive ? input.scope : undefined)
        }
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
    let worktreeInfo: WorkspaceArchiveWorktreeInfo | undefined
    if (input.scope.kind === 'session' && this.core.sessionWorktrees) {
      worktreeInfo = await this.core.sessionWorktrees.inspectWorktreeForArchive(
        input.scope.sessionId,
      )
    }
    return this.prepareWorkspaceArchive(input, worktreeInfo, options)
  }

  prepareWorkspaceArchive(
    input: WorkspaceArchivePrepareInput,
    inspectedWorktree?: WorkspaceArchiveWorktreeInfo,
    options?: { readonly destructive?: boolean | undefined },
  ): RpcResult<WorkspaceArchivePreview> {
    if (this.core.disposed) return this.core.shuttingDown()
    try {
      const archives = this.core.conversations.archives
      for (const operationId of archives.unresolvedOperations(input.scope)) {
        const prior = this.readWorkspaceArchive(operationId)
        if (prior.ok && prior.value.state === 'unresolved') {
          const snapshot = archives.readUnresolvedScopeOptions(operationId)
          if (!snapshot.removeWorktreeId && !snapshot.legacy)
            this.releaseInactiveArchive(
              prior.value,
              snapshot,
              options?.destructive ? input.scope : undefined,
            )
        }
      }
      const context = archives.context(input.scope)
      const work = this.archiveWork(input.scope, {
        destructive: Boolean(options?.destructive),
        deleteKeep: Boolean(options?.destructive),
      })
      if (archives.unresolvedOperations(input.scope).length)
        work.blockedReason =
          'Wait for active agent work (recovery, fork, rebuild, background tasks, or unconfirmed endings) to finish before archiving. Nothing was stopped.'
      let worktree: WorkspaceArchiveWorktreeInfo | undefined = inspectedWorktree
      if (!worktree && input.scope.kind === 'session') {
        const targetSession = this.core.sessions.find(input.scope.sessionId)
        if (targetSession && !targetSession.parentSessionId && targetSession.worktree) {
          worktree = {
            ...targetSession.worktree,
            dirtyFileCount: null,
            aheadCommitCount: null,
          }
        }
      }
      const terminals =
        input.scope.kind === 'project'
          ? (this.core.terminalCoordinator?.listBlockingProjectSummaries(input.scope.projectId) ??
            [])
          : worktree
            ? (this.core.terminalCoordinator?.listBlockingWorktreeSummaries?.(worktree.id) ?? [])
            : []
      return {
        ok: true,
        value: this.core.conversations.archives.prepare(
          {
            operationId: input.operationId,
            scope: input.scope,
            ...context,
            tasks: work.tasks,
            ...(terminals.length > 0 ? { terminals } : {}),
            ...(worktree ? { worktree } : {}),
            ...(work.blockedReason ? { blockedReason: work.blockedReason } : {}),
            expiresAt: new Date(Date.now() + WORKSPACE_ARCHIVE_PREVIEW_MS).toISOString(),
          },
          this.core.archiveOwnerId,
        ),
      }
    } catch (error) {
      if (error instanceof SessionDeleteScopeChangedError) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: error.message,
            messageKey: 'delete_session.error.scope_changed',
          },
        }
      }
      return this.core.sendFailure(error)
    }
  }

  async prepareDeleteSession(
    input: SessionDeletePrepareInput,
  ): Promise<RpcResult<SessionDeletePreview>> {
    if (this.core.disposed) return this.core.shuttingDown()
    const target = this.core.sessions.find(input.sessionId)
    if (target?.parentSessionId) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Side chats cannot be permanently deleted directly.',
        },
      }
    }
    const prepared = await this.prepareWorkspaceArchiveWithWorktreeStatus(
      {
        operationId: input.operationId,
        scope: { kind: 'session', sessionId: input.sessionId },
      },
      { destructive: true },
    )
    if (!prepared.ok) return prepared
    const activeFork =
      this.core.sessions.hasActiveForkOperation(input.sessionId) ||
      this.core.forkPreparations.has(input.sessionId)
    const activeRecovery = this.core.sessions.hasActiveWorkspaceRecovery(input.sessionId)
    const baseArchiveKey =
      prepared.value.blockedReasonKey ??
      classifyWorkspaceArchiveMessage(prepared.value.blockedReason)?.messageKey
    let blockedReason = prepared.value.blockedReason
    let blockedReasonKey =
      baseArchiveKey !== undefined
        ? (ARCHIVE_TO_DELETE_BLOCKED_KEY[baseArchiveKey] ?? baseArchiveKey)
        : undefined
    if (!blockedReason && activeFork) {
      blockedReason =
        'Wait for active agent work (recovery, fork, rebuild, background tasks, or unconfirmed endings) to finish before permanently deleting this Session. Nothing was stopped.'
      blockedReasonKey = 'delete_session.blocked.unsupported_active_work'
    } else if (!blockedReason && activeRecovery) {
      blockedReason =
        'Finish resolving the incomplete workspace restore before permanently deleting this Session. Nothing was stopped.'
      blockedReasonKey = 'delete_session.blocked.recovery_required'
    }
    const sideChatIds = this.core.sessions.listAllChildSideChatIds(input.sessionId)
    const liveWorktreeId =
      prepared.value.worktree?.id ?? this.core.sessions.find(input.sessionId)?.worktree?.id ?? null
    const existingScope = this.pendingDeleteScopes.get(prepared.value.operationId)
    if (existingScope) {
      const unchanged =
        existingScope.sessionId === input.sessionId &&
        existingScope.worktreeId === liveWorktreeId &&
        existingScope.sideChatIds.length === sideChatIds.length &&
        existingScope.sideChatIds.every((id, index) => id === sideChatIds[index])
      if (!unchanged) {
        this.pendingDeleteScopes.delete(prepared.value.operationId)
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message:
              'This Session’s side chats or worktree changed since the preview. Review the confirmation again.',
            messageKey: 'delete_session.error.scope_changed',
          },
        }
      }
    } else if (!blockedReason) {
      this.rememberPendingDeleteScope(prepared.value.operationId, {
        sessionId: input.sessionId,
        worktreeId: liveWorktreeId,
        sideChatIds,
        expiresAt: Date.parse(prepared.value.expiresAt),
      })
    }
    return {
      ok: true,
      value: sessionDeletePreviewSchema.parse({
        operationId: prepared.value.operationId,
        sessionId: input.sessionId,
        projectId: prepared.value.projectId,
        title: prepared.value.title,
        ...(prepared.value.titlePlaceholderKind
          ? { titlePlaceholderKind: prepared.value.titlePlaceholderKind }
          : {}),
        sideChatCount: sideChatIds.length,
        tasks: prepared.value.tasks,
        ...(prepared.value.terminals ? { terminals: prepared.value.terminals } : {}),
        ...(prepared.value.worktree ? { worktree: prepared.value.worktree } : {}),
        ...(blockedReason ? { blockedReason } : {}),
        ...(blockedReasonKey ? { blockedReasonKey } : {}),
        ...(prepared.value.blockedReasonParams
          ? { blockedReasonParams: prepared.value.blockedReasonParams }
          : {}),
        expiresAt: prepared.value.expiresAt,
      }),
    }
  }

  async confirmDeleteSession(
    input: SessionDeleteConfirmInput,
  ): Promise<RpcResult<SessionDeleteReceipt>> {
    if (this.core.disposed) return this.core.shuttingDown()
    const cached = this.readCompletedDeleteReceipt(input.operationId)
    if (cached) {
      if (cached.sessionId !== input.sessionId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This confirmation belongs to another item.',
          },
        }
      }
      return { ok: true, value: cached }
    }
    const target = this.core.sessions.find(input.sessionId)
    if (target?.parentSessionId) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Side chats cannot be permanently deleted directly.',
        },
      }
    }
    const pendingScope = this.readPendingDeleteScope(input.operationId)
    if (!pendingScope || pendingScope.sessionId !== input.sessionId) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Review the permanent deletion confirmation again before deleting this Session.',
          messageKey: 'delete_session.error.scope_changed',
        },
      }
    }
    const currentWorktreeId = target?.worktree?.id ?? null
    const currentSideChatIds = this.core.sessions.listAllChildSideChatIds(input.sessionId)
    const sideChatsUnchanged =
      currentSideChatIds.length === pendingScope.sideChatIds.length &&
      currentSideChatIds.every((id, index) => id === pendingScope.sideChatIds[index])
    if (currentWorktreeId !== pendingScope.worktreeId || !sideChatsUnchanged) {
      this.pendingDeleteScopes.delete(input.operationId)
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'This Session’s side chats or worktree changed since the preview. Review the confirmation again.',
          messageKey: 'delete_session.error.scope_changed',
        },
      }
    }
    if (
      this.core.sessions.hasActiveForkOperation(input.sessionId) ||
      this.core.forkPreparations.has(input.sessionId)
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Wait for the active Session Fork to finish before permanently deleting this Session.',
          messageKey: 'delete_session.error.active_fork',
        },
      }
    }
    if (this.core.sessions.hasActiveWorkspaceRecovery(input.sessionId)) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Finish resolving the incomplete workspace restore before permanently deleting this Session.',
          messageKey: 'delete_session.blocked.recovery_required',
        },
      }
    }

    let deletedPayload: DeleteSessionPermanentlyResult | undefined
    let publishedCommitted = false
    const removeWorktree = (input.worktreeDisposition ?? 'keep') === 'remove'
    const publishCommittedDelete = (receipt: SessionDeleteReceipt): void => {
      if (publishedCommitted) return
      publishedCommitted = true
      this.pendingDeleteScopes.delete(input.operationId)
      this.rememberCompletedDeleteReceipt(receipt)
      try {
        this.core.publishSessionCatalogPush({
          kind: 'session-deleted',
          sessionId: receipt.sessionId,
          projectId: receipt.projectId,
          ...(receipt.groupId !== undefined ? { groupId: receipt.groupId } : {}),
          ...(receipt.dissolvedGroupId !== undefined
            ? { dissolvedGroupId: receipt.dissolvedGroupId }
            : {}),
          ...(receipt.groupRevision !== undefined ? { groupRevision: receipt.groupRevision } : {}),
          revision: receipt.revision,
        })
      } catch {
        /* best-effort */
      }
    }
    const assertDeleteScopeUnchanged = (): void => {
      const latestTarget = this.core.sessions.find(input.sessionId)
      const latestWorktreeId = latestTarget?.worktree?.id ?? null
      const latestSideChatIds = this.core.sessions.listAllChildSideChatIds(input.sessionId)
      const unchanged =
        latestWorktreeId === pendingScope.worktreeId &&
        latestSideChatIds.length === pendingScope.sideChatIds.length &&
        latestSideChatIds.every((id, index) => id === pendingScope.sideChatIds[index])
      if (!unchanged) {
        this.pendingDeleteScopes.delete(input.operationId)
        throw new SessionDeleteScopeChangedError(
          'This Session’s side chats or worktree changed since the preview. Review the confirmation again.',
        )
      }
    }
    const outcome = await this.archiveWorkspace<SessionDeleteReceipt>(
      { kind: 'session', sessionId: input.sessionId },
      input.operationId,
      (opId) => {
        deletedPayload = this.core.sessions.deletePermanently({
          sessionId: input.sessionId,
          operationId: opId,
          removeWorktree,
          heldImageIds: this.core.images?.heldImageIds(),
          expectedWorktreeId: pendingScope.worktreeId,
          expectedSideChatIds: pendingScope.sideChatIds,
        })
        return { ok: true, value: deletedPayload.receipt }
      },
      () => {
        const replay = this.readCompletedDeleteReceipt(input.operationId)
        if (replay && replay.sessionId === input.sessionId) {
          return { ok: true, value: replay }
        }
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'This Session was already deleted.' },
        }
      },
      {
        worktreeDisposition: input.worktreeDisposition,
        destructive: true,
        onCommitted: publishCommittedDelete,
        beforeClaim: assertDeleteScopeUnchanged,
        visionSessions: [input.sessionId, ...pendingScope.sideChatIds],
      },
    )
    if (!outcome.ok) {
      if (outcome.error.messageKey === 'delete_session.error.scope_changed') {
        this.pendingDeleteScopes.delete(input.operationId)
      }
      return outcome
    }

    publishCommittedDelete(outcome.value)

    // Phase 4: Best-effort post-commit cleanup; never reverts or fails the committed delete.
    if (deletedPayload) {
      await this.runPostDeleteCleanup(deletedPayload).catch(() => undefined)
    }
    return outcome
  }

  private readPendingDeleteScope(operationId: string): PendingDeleteScope | undefined {
    const now = Date.now()
    for (const [key, entry] of this.pendingDeleteScopes) {
      if (entry.expiresAt <= now) this.pendingDeleteScopes.delete(key)
    }
    return this.pendingDeleteScopes.get(operationId)
  }

  private rememberPendingDeleteScope(operationId: string, scope: PendingDeleteScope): void {
    const now = Date.now()
    for (const [key, entry] of this.pendingDeleteScopes) {
      if (entry.expiresAt <= now) this.pendingDeleteScopes.delete(key)
    }
    this.pendingDeleteScopes.delete(operationId)
    this.pendingDeleteScopes.set(operationId, scope)
    while (this.pendingDeleteScopes.size > PENDING_DELETE_SCOPE_MAX_ITEMS) {
      const oldest = this.pendingDeleteScopes.keys().next().value
      if (oldest === undefined) break
      this.pendingDeleteScopes.delete(oldest)
    }
  }

  private readCompletedDeleteReceipt(operationId: string): SessionDeleteReceipt | undefined {
    const now = Date.now()
    for (const [key, entry] of this.completedDeleteReceipts) {
      if (entry.expiresAt <= now) this.completedDeleteReceipts.delete(key)
    }
    return this.completedDeleteReceipts.get(operationId)?.receipt
  }

  private rememberCompletedDeleteReceipt(receipt: SessionDeleteReceipt): void {
    const now = Date.now()
    for (const [key, entry] of this.completedDeleteReceipts) {
      if (entry.expiresAt <= now) this.completedDeleteReceipts.delete(key)
    }
    this.completedDeleteReceipts.delete(receipt.operationId)
    this.completedDeleteReceipts.set(receipt.operationId, {
      receipt,
      expiresAt: now + COMPLETED_DELETE_RECEIPT_TTL_MS,
    })
    while (this.completedDeleteReceipts.size > COMPLETED_DELETE_RECEIPT_MAX_ITEMS) {
      const oldest = this.completedDeleteReceipts.keys().next().value
      if (oldest === undefined) break
      this.completedDeleteReceipts.delete(oldest)
    }
  }

  private async runPostDeleteCleanup(payload: DeleteSessionPermanentlyResult): Promise<void> {
    const deletedSet = new Set(payload.deletedSessionIds)
    try {
      this.nativeMetadataChanged()
    } catch {
      /* best-effort */
    }
    for (const sid of payload.deletedSessionIds) {
      this.core.skills.cancelUniversalReads(sid)
      this.core.interestedSessionIds.delete(sid)
      this.core.clearSessionBreaker(sid)
      const prefix = `${sid}:`
      for (const key of this.core.skillCatalogs.keys()) {
        if (key === sid || key.startsWith(prefix)) this.core.skillCatalogs.delete(key)
      }
      for (const [key, discovery] of this.core.skillDiscoveries.entries()) {
        if (discovery.sessionId === sid || key.startsWith(prefix)) {
          // Mark invalidated and abort; SkillsCoordinator's own finally removes the slot once settled.
          discovery.invalidated = true
          discovery.controller.abort()
        }
      }
      for (const [permKey, pending] of this.core.permissions.entries()) {
        if (pending.sessionId === sid) {
          pending.withdraw('aborted')
          this.core.permissions.delete(permKey)
        }
      }
      const enrichment = this.core.titleEnrichments.get(sid)
      if (enrichment) {
        enrichment.abortController.abort()
        this.core.titleEnrichments.delete(sid)
      }
      const revokes = this.core.notificationProjector.forgetSession(sid)
      this.core.sendAndSteer.clearDirectFanoutHistory(sid)
      for (const event of revokes) {
        for (const listener of this.core.notificationListeners) {
          try {
            listener(event)
          } catch {
            /* best-effort */
          }
        }
      }
    }
    const cleanupTasks: Promise<unknown>[] = [
      this.core.evictIdleAdaptersForSessions(deletedSet),
      ...payload.deletedSessionIds.map((sid) =>
        this.core.interactions.cancelNativeTitleSync(sid).catch(() => undefined),
      ),
      ...payload.deletedSessionIds.flatMap((sid) =>
        [...new Set([...this.core.agyConnectionPools.values(), ...this.core.retiringAgyPools])].map(
          (pool) => pool.retireFullAccess({ sessionId: sid }).catch(() => undefined),
        ),
      ),
    ]
    if (payload.prunedStorageObjectIds.length > 0 && this.core.images) {
      cleanupTasks.push(
        this.core.images
          .unlinkUnreferencedStorageObjects(payload.prunedStorageObjectIds)
          .catch(() => undefined),
      )
    }
    if (payload.checkpointRefs.length > 0 && this.core.workspaceChanges) {
      cleanupTasks.push(
        this.core.workspaceChanges
          .deleteSessionCheckpointRefs(payload.projectDirectory, payload.checkpointRefs)
          .catch(() => undefined),
      )
    }
    await Promise.allSettled(cleanupTasks)
    for (const sourceId of payload.affectedForkSourceSessionIds) {
      try {
        if (!this.core.disposed && this.core.sessions.find(sourceId)) {
          this.core.publish(this.core.conversations.metadataPatch(sourceId))
        }
      } catch {
        /* best-effort */
      }
    }
  }

  private releaseInactiveArchive(
    receipt: WorkspaceArchiveReceipt,
    snapshot: { resultsJson: string; removeWorktreeId?: string | undefined },
    deleteScope?: WorkspaceArchiveScope,
  ) {
    const { scope, operationId } = receipt.preview
    // The receipt owns the checks. Only deletion of its own family may abandon a prior writer.
    const deleteKeep =
      deleteScope?.kind === 'session' &&
      scope.kind === 'session' &&
      this.scopeMatchesSession(deleteScope, scope.sessionId)
    const work = this.archiveWork(scope, {
      destructive: false,
      deleteKeep,
      ignoreProvenUndeliveredPausedInputs: true,
    })
    if (
      this.core.disposed ||
      work.tasks.length ||
      work.blockedReason ||
      this.scopeHasPendingWorkspaceFinalization(scope) ||
      this.core.archiveOperations.has(operationId)
    )
      return
    this.core.conversations.archives.releaseInactiveFailure(operationId, receipt, {
      ...snapshot,
      deleteKeep,
    })
  }

  private async reconcileArchive(
    operationId: string,
    deleteScope?: WorkspaceArchiveScope,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>> {
    const prior = this.readWorkspaceArchive(operationId)
    if (!prior.ok || prior.value.state !== 'unresolved') return prior
    try {
      const archives = this.core.conversations.archives
      const snapshot = archives.readUnresolvedScopeOptions(operationId)
      const { scope, worktree } = prior.value.preview
      const legacyMain = snapshot.legacy && scope.kind === 'session' && !worktree
      if ((snapshot.legacy && !legacyMain) || snapshot.removeWorktreeId) {
        // A legacy receipt cannot distinguish Keep from Remove. Verify its original
        // checkout before considering even a same-family Delete-Keep request.
        const active = this.core.archiveOperations
        if (
          scope.kind !== 'session' ||
          !worktree ||
          !this.core.sessionWorktrees ||
          active.has(operationId) ||
          active.size >= WORKSPACE_ARCHIVE_TASK_LIMIT ||
          this.core.sessionWorktrees.isArchiveScopeBusy(scope)
        )
          return prior
        active.add(operationId)
        try {
          if (
            !(await this.core.sessionWorktrees.archiveRemovalTargetIntact(
              scope.sessionId,
              worktree,
            ))
          )
            return prior
        } finally {
          active.delete(operationId)
        }
      }
      if (this.core.disposed) return prior
      this.releaseInactiveArchive(
        prior.value,
        {
          resultsJson: snapshot.resultsJson,
          removeWorktreeId: snapshot.legacy ? worktree?.id : snapshot.removeWorktreeId,
        },
        deleteScope,
      )
      return { ok: true, value: archives.read(operationId)! }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  readWorkspaceArchive(operationId: string): RpcResult<WorkspaceArchiveReceipt>
  readWorkspaceArchive(
    operationId: string,
    options: { reconcile?: boolean },
  ): RpcResult<WorkspaceArchiveReceipt> | Promise<RpcResult<WorkspaceArchiveReceipt>>
  readWorkspaceArchive(
    operationId: string,
    options?: { reconcile?: boolean },
  ): RpcResult<WorkspaceArchiveReceipt> | Promise<RpcResult<WorkspaceArchiveReceipt>> {
    if (options?.reconcile === true) return this.reconcileArchive(operationId)
    try {
      const receipt = this.core.conversations.archives.read(operationId)
      if (!receipt)
        throw new WorkspaceArchiveConflictError('This archive operation no longer exists.')
      if (receipt.state === 'unresolved') {
        const scopeOptions =
          this.core.conversations.archives.readUnresolvedScopeOptions(operationId)
        const work = this.archiveWork(receipt.preview.scope, scopeOptions)
        if (
          !work.tasks.length &&
          !work.blockedReason &&
          !this.scopeHasPendingWorkspaceFinalization(receipt.preview.scope)
        )
          this.core.conversations.archives.releaseResolved(operationId)
      }
      return { ok: true, value: this.core.conversations.archives.read(operationId)! }
    } catch (error) {
      if (error instanceof SessionDeleteScopeChangedError) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: error.message,
            messageKey: 'delete_session.error.scope_changed',
          },
        }
      }
      return this.core.sendFailure(error)
    }
  }

  cancelWorkspaceArchive(operationId: string): RpcResult<WorkspaceArchiveReceipt> {
    this.pendingDeleteScopes.delete(operationId)
    try {
      return { ok: true, value: this.core.conversations.archives.cancel(operationId) }
    } catch (error) {
      if (error instanceof SessionDeleteScopeChangedError) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: error.message,
            messageKey: 'delete_session.error.scope_changed',
          },
        }
      }
      return this.core.sendFailure(error)
    }
  }

  private scopeMatchesSession(scope: WorkspaceArchiveScope, sessionId: string): boolean {
    if (scope.kind === 'session') {
      return (
        sessionId === scope.sessionId ||
        this.core.sessions.find(sessionId)?.parentSessionId === scope.sessionId
      )
    }
    return (
      this.core.conversations.archives.sessionMetadata(sessionId)?.projectId === scope.projectId
    )
  }

  private scopeHasPendingWorkspaceFinalization(scope: WorkspaceArchiveScope): boolean {
    if (
      this.core.executor
        .finalizingAuditSnapshots()
        .some((entry) => this.scopeMatchesSession(scope, entry.sessionId)) ||
      this.core.executor.firstFailedWorkspaceFinalization((sid) =>
        this.scopeMatchesSession(scope, sid),
      ) !== undefined
    ) {
      return true
    }
    if (!this.core.workspaceChanges) return false
    if (
      this.core.workspaceChanges.hasPendingFinalization(scope) ||
      (scope.kind === 'session' && this.core.workspaceChanges.hasSessionWork?.(scope.sessionId))
    )
      return true
    if (scope.kind !== 'session') return false
    return this.core.workspaceChanges
      .pendingSessionIds()
      .some((id) => this.core.sessions.find(id)?.parentSessionId === scope.sessionId)
  }

  private async awaitScopeWorkspaceFinalization(scope: WorkspaceArchiveScope): Promise<void> {
    const tasks: Promise<void>[] = this.core.executor
      .finalizingAuditSnapshots()
      .filter((entry) => this.scopeMatchesSession(scope, entry.sessionId))
      .map((entry) => entry.promise)
    if (scope.kind !== 'session') {
      const project = this.core.projects.find(scope.projectId)
      if (this.core.workspaceChanges) {
        tasks.push(this.core.workspaceChanges.awaitFinalization(scope))
      }
      if (project) {
        tasks.push(
          this.core.executor.awaitOverlappingReadOnlyAudits(
            canonicalizePathSync(project.directoryPath),
          ),
        )
      }
      await Promise.all(tasks)
      const failed = this.core.executor.firstFailedWorkspaceFinalization((sid) =>
        this.scopeMatchesSession(scope, sid),
      )
      if (failed !== undefined) throw failed
      return
    }
    const targets = new Set<string>([
      scope.sessionId,
      ...(this.core.workspaceChanges
        ?.pendingSessionIds()
        .filter((id) => this.core.sessions.find(id)?.parentSessionId === scope.sessionId) ?? []),
    ])
    if (this.core.workspaceChanges) {
      for (const sessionId of targets) {
        tasks.push(this.core.workspaceChanges.awaitFinalization({ kind: 'session', sessionId }))
      }
    }
    await Promise.all(tasks)
    const failed = this.core.executor.firstFailedWorkspaceFinalization((sid) =>
      this.scopeMatchesSession(scope, sid),
    )
    if (failed !== undefined) throw failed
  }

  private scopeHasUnrecordedArchiveFailure(scope: WorkspaceArchiveScope): boolean {
    if (this.core.unrecordedArchiveFailureOverflow) return true
    const projectId = this.core.conversations.archives.context(scope).projectId
    const belongs = (sessionId: string): boolean => {
      if (scope.kind === 'session') {
        return (
          sessionId === scope.sessionId ||
          this.core.sessions.find(sessionId)?.parentSessionId === scope.sessionId
        )
      }
      return this.core.conversations.archives.sessionMetadata(sessionId)?.projectId === projectId
    }
    for (const entry of this.core.unrecordedArchiveFailures.values()) {
      if (belongs(entry.sessionId)) return true
    }
    for (const owner of this.core.nativeObservations.values()) {
      if (
        (owner.archiver.failureRecordingError !== undefined ||
          owner.backgroundReportRecordingError !== undefined) &&
        belongs(owner.archiver.sessionId)
      ) {
        return true
      }
    }
    return false
  }

  private archiveWork(
    scope: WorkspaceArchiveScope,
    options?: {
      readonly destructive?: boolean | undefined
      readonly strictRunIds?: readonly string[] | undefined
      readonly raw?: boolean | undefined
      readonly deleteKeep?: boolean | undefined
      readonly ignoreProvenUndeliveredPausedInputs?: boolean
      readonly excludeFailedWorkspaceFinalization?: boolean | undefined
    },
  ): {
    tasks: WorkspaceArchiveTask[]
    blockedReason?: string
  } {
    const destructive = options?.destructive ?? false
    const projectId = this.core.conversations.archives.context(scope).projectId
    const belongs = (sessionId: string): boolean => {
      if (scope.kind === 'session') {
        return (
          sessionId === scope.sessionId ||
          this.core.sessions.find(sessionId)?.parentSessionId === scope.sessionId
        )
      }
      return this.core.conversations.archives.sessionMetadata(sessionId)?.projectId === projectId
    }
    const identities = new Map<string, { ids: string[]; state: WorkspaceArchiveTask['state'] }>()
    const add = (
      sessionId: string,
      identity: string,
      state: WorkspaceArchiveTask['state'],
    ): void => {
      if (!belongs(sessionId)) return
      const prior = identities.get(sessionId)
      if (prior) prior.ids.push(identity)
      else identities.set(sessionId, { ids: [identity], state })
    }
    const runs: string[] = []
    for (const id of this.core.triage.activeSessions()) {
      const owner = this.core.triage.ownerId(id)
      if (owner && belongs(id)) {
        add(id, `run:${owner}:triage`, 'running')
        runs.push(owner)
      }
    }
    for (const entry of this.core.activeExecutions.values()) {
      add(entry.run.sessionId, `run:${entry.run.id}:${entry.run.bindingGeneration}`, 'running')
      if (belongs(entry.run.sessionId)) runs.push(entry.run.id)
    }
    for (const entry of this.core.preparingSends.values())
      add(entry.input.sessionId, `send:${entry.input.clientMessageId}`, 'preparing')
    for (const entry of this.core.sendAndSteer.directFanoutSnapshots())
      add(entry.sessionId, `fanout:${entry.batchId}`, 'continuing')
    for (const entry of this.core.preparingContinuations.values())
      add(entry.sessionId, `route:${entry.userMessageId}:${entry.protectedAgentId}`, 'continuing')
    for (const { sessionId, identity } of this.core.delegations.activeSessionIdentities())
      add(sessionId, identity, 'continuing')
    for (const entry of this.core.conversations.archives.pendingDelegations(scope))
      add(entry.sessionId, entry.identity, 'continuing')
    for (const entry of this.core.conversations.pendingRoutedContinuations(scope))
      add(entry.sessionId, `pending:${entry.userMessageId}:${entry.agentId}`, 'continuing')
    const inputs = this.core.conversations.archives.pendingInputs(
      scope,
      false,
      options?.ignoreProvenUndeliveredPausedInputs,
    )
    for (const entry of inputs) add(entry.sessionId, `input:${entry.id}`, 'continuing')
    const allTasks = [...identities].map(([sessionId, entry]) => {
      const meta = this.core.conversations.archives.sessionMetadata(sessionId)!
      const identity = [...new Set(entry.ids)].toSorted().join('|')
      if (Buffer.byteLength(identity, 'utf8') > WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES) {
        throw new WorkspaceArchiveConflictError(
          'Too many tasks changed at once. Nothing was stopped; try again.',
        )
      }
      const task: WorkspaceArchiveTask = {
        sessionId,
        title: meta.title,
        state: entry.state,
        identity,
      }
      if (meta.titlePlaceholderKind) {
        task.titlePlaceholderKind = meta.titlePlaceholderKind
      }
      return task
    })
    const exceedsTaskLimit = allTasks.length > WORKSPACE_ARCHIVE_TASK_LIMIT
    if (exceedsTaskLimit && scope.kind !== 'session')
      throw new WorkspaceArchiveConflictError(
        'Too many tasks changed at once. Nothing was stopped; try again.',
      )
    const tasks = exceedsTaskLimit ? allTasks.slice(0, WORKSPACE_ARCHIVE_TASK_LIMIT) : allTasks
    const unsupported =
      inputs.some((input) => input.queueState === 'dispatching') ||
      [...this.core.nativeObservations.entries()].some(
        ([id, owner]) => belongs(owner.sessionId) && !runs.includes(id),
      ) ||
      this.core.triage
        .activeSessions()
        .some((id) => belongs(id) && !this.core.triage.ownerId(id)) ||
      [...this.core.routingOpenInputs.keys()].some(belongs) ||
      [...this.core.forkPreparations.keys()].some(belongs) ||
      [...this.core.nativeForks.values()].some(
        (entry) =>
          belongs(entry.sourceSessionId) || Boolean(entry.sessionId && belongs(entry.sessionId)),
      ) ||
      [...this.core.nativeChecks.keys()].some((key) => belongs(key.split(':')[0]!)) ||
      [...this.core.adapters.values()].some((entry) => {
        if (
          !belongs(entry.sessionId) ||
          this.core.triage.owns(entry.adapter) ||
          !entry.adapter.hasActiveBackgroundWork?.()
        )
          return false
        const foregrounds = this.core.activeExecutions.forSession(entry.sessionId)
        return foregrounds.every((fg) =>
          Boolean(this.core.conversations.findRun(fg.run.id)?.nativeOutcome),
        )
      }) ||
      this.scopeHasUnrecordedArchiveFailure(scope) ||
      this.core.executor
        .finalizingAuditSnapshots()
        .some((entry) => entry.readOnlyAudit && belongs(entry.sessionId)) ||
      (!options?.excludeFailedWorkspaceFinalization &&
        this.core.executor.firstFailedWorkspaceFinalization(belongs) !== undefined) ||
      this.core.conversations.archives.hasNativeWork(scope, runs, {
        destructive,
        raw: options?.raw,
        deleteKeep: options?.deleteKeep,
        ...(options?.strictRunIds?.length ? { strictRunIds: options.strictRunIds } : {}),
      })
    const projectWrite =
      scope.kind === 'project' && this.core.gate.hasActiveWorkspaceWrites(projectId)
    const worktreeBusy = Boolean(this.core.sessionWorktrees?.isArchiveScopeBusy(scope))
    const blockingTerminals =
      scope.kind === 'project'
        ? (this.core.terminalCoordinator?.listBlockingProjectSummaries(scope.projectId) ?? [])
        : []
    const blockedReason = exceedsTaskLimit
      ? 'More than 5 tasks are active across this Session and its side chats. Wait for tasks to finish before archiving. Nothing was stopped.'
      : unsupported
        ? 'Wait for active agent work (recovery, fork, rebuild, background tasks, or unconfirmed endings) to finish before archiving. Nothing was stopped.'
        : projectWrite
          ? 'Wait for workspace writes to finish before archiving. Nothing was stopped.'
          : worktreeBusy
            ? 'Wait for active worktree Git operations to finish before archiving. Nothing was stopped.'
            : blockingTerminals.length > 0
              ? 'Close running project terminals before archiving this project. Nothing was stopped.'
              : undefined
    return {
      tasks,
      ...(blockedReason ? { blockedReason } : {}),
    }
  }

  async archiveWorkspace<T>(
    scope: WorkspaceArchiveScope,
    operationId: string | undefined,
    commit: (operationId: string) => RpcResult<T>,
    readCommitted: () => RpcResult<T>,
    options?: {
      worktreeDisposition?: SessionWorktreeArchiveDisposition | undefined
      destructive?: boolean | undefined
      onCommitted?: ((value: T) => void) | undefined
      beforeClaim?: (() => void) | undefined
      visionSessions?: readonly string[]
    },
  ): Promise<RpcResult<T>> {
    if (this.core.disposed) return this.core.shuttingDown()
    const id = operationId ?? randomUUID()
    const outcomes: WorkspaceArchiveReceipt['tasks'] = []
    let confirmedTasks: WorkspaceArchiveTask[] = []
    let claimed = false
    let releaseTerminalLock: (() => void) | undefined
    const worktreeDisposition = options?.worktreeDisposition ?? 'keep'
    const targetSession =
      scope.kind === 'session' ? this.core.sessions.find(scope.sessionId) : undefined
    let sessionWorktree =
      targetSession && !targetSession.parentSessionId ? targetSession.worktree : undefined
    let removingWorktree = Boolean(sessionWorktree && worktreeDisposition === 'remove')
    const destructive = (options?.destructive ?? false) || worktreeDisposition === 'remove'
    const policy = {
      destructive,
      deleteKeep: options?.destructive === true && worktreeDisposition === 'keep',
    }
    let removalStarted = false
    const strictRunIds = new Set<string>()
    try {
      const previous = this.core.conversations.archives.read(id)
      if (previous && JSON.stringify(previous.preview.scope) !== JSON.stringify(scope))
        throw new WorkspaceArchiveConflictError('This confirmation belongs to another item.')
      if (previous?.state === 'archived') {
        if (JSON.stringify(previous.preview.scope) !== JSON.stringify(scope))
          throw new WorkspaceArchiveConflictError('This receipt belongs to another item.')
        return readCommitted()
      }
      const assertPreviewWorktreeUnchanged = (): void => {
        if (scope.kind !== 'session' || !operationId) return
        const expectedWorktreeId = previous?.preview.worktree?.id ?? null
        const latestSession = this.core.sessions.find(scope.sessionId)
        const latestWorktree =
          latestSession && !latestSession.parentSessionId ? latestSession.worktree : undefined
        const latestWorktreeId = latestWorktree?.id ?? null
        if (
          latestWorktreeId !== expectedWorktreeId ||
          (worktreeDisposition === 'remove' && !expectedWorktreeId)
        ) {
          const message =
            'This Session’s worktree changed since the preview. Review the confirmation again.'
          if (options?.beforeClaim) {
            throw new SessionDeleteScopeChangedError(message)
          }
          throw new WorkspaceArchiveConflictError(message)
        }
        sessionWorktree = latestWorktree
        removingWorktree = Boolean(latestWorktree && worktreeDisposition === 'remove')
      }
      if (operationId && previous) {
        assertPreviewWorktreeUnchanged()
      }
      if (scope.kind === 'project' && this.core.terminalCoordinator) {
        releaseTerminalLock = this.core.terminalCoordinator.acquireProjectArchiveLock(
          scope.projectId,
        )
      } else if (
        removingWorktree &&
        sessionWorktree &&
        this.core.terminalCoordinator?.acquireWorktreeArchiveLock
      ) {
        releaseTerminalLock = this.core.terminalCoordinator.acquireWorktreeArchiveLock(
          sessionWorktree.id,
        )
      }
      if (!operationId) {
        const preview = this.prepareWorkspaceArchive({ operationId: id, scope }, undefined, {
          destructive: policy.deleteKeep,
        })
        if (!preview.ok) return preview
        if (
          preview.value.tasks.length ||
          (preview.value.terminals?.length ?? 0) > 0 ||
          preview.value.worktree ||
          preview.value.blockedReason
        )
          throw new WorkspaceArchiveConflictError(
            preview.value.blockedReason ??
              (preview.value.worktree
                ? 'Confirm whether to keep or remove the worktree before archiving this Session.'
                : 'Review the running tasks before archiving this item.'),
          )
      }
      const work = this.archiveWork(scope, policy)
      if (work.blockedReason) throw new WorkspaceArchiveConflictError(work.blockedReason)
      if (this.core.archiveOperations.size >= WORKSPACE_ARCHIVE_TASK_LIMIT)
        throw new WorkspaceArchiveConflictError(
          'Archive operations are busy. Nothing new was stopped; try again shortly.',
        )
      if (
        scope.kind === 'project' &&
        (this.core.terminalCoordinator?.listBlockingProjectSummaries(scope.projectId).length ?? 0) >
          0
      ) {
        throw new WorkspaceArchiveConflictError(
          'Close running project terminals before archiving this project. Nothing was stopped.',
        )
      }
      const ownedRunIds = [...this.core.activeExecutions.values()]
        .filter((entry) => work.tasks.some((task) => task.sessionId === entry.run.sessionId))
        .map((entry) => entry.run.id)
      for (const task of work.tasks) {
        const owner = this.core.triage.ownerId(task.sessionId)
        if (owner) ownedRunIds.push(owner)
      }
      const retiredPatches: ConversationPatch[] = []
      const cancelledFanoutBatches: {
        readonly sessionId: string
        readonly batchIds: readonly string[]
      }[] = []
      for (const [runId, owner] of this.core.nativeObservations) {
        if (this.scopeMatchesSession(scope, owner.sessionId)) strictRunIds.add(runId)
      }
      const receipt = this.core.conversations.archives.claim(
        id,
        this.core.archiveOwnerId,
        work.tasks,
        ownedRunIds,
        () => {
          assertPreviewWorktreeUnchanged()
          options?.beforeClaim?.()
          for (const task of work.tasks) {
            this.core.conversations.setReceivedInputState(task.sessionId, 'cancelled')
            this.core.conversations.pauseCollaboration(task.sessionId, 'user')
            const cancelledDelegations = this.core.conversations.cancelDelegationsForStop(
              task.sessionId,
              { scope: 'session', reason: 'workspace_archived' },
            )
            retiredPatches.push(
              this.core.conversations.cancelPendingRoutedContinuation(task.sessionId),
            )
            if (cancelledDelegations.affectedFanoutBatchIds.length > 0) {
              cancelledFanoutBatches.push({
                sessionId: task.sessionId,
                batchIds: cancelledDelegations.affectedFanoutBatchIds,
              })
            }
            if (cancelledDelegations.cancelledIds.length > 0) {
              retiredPatches.push(
                this.core.conversations.metadataPatch(task.sessionId, {
                  fanoutBatchId: cancelledDelegations.affectedFanoutBatchIds[0],
                }),
              )
            }
          }
        },
        {
          ...policy,
          strictRunIds: [...strictRunIds],
        },
      )
      if (JSON.stringify(receipt.preview.scope) !== JSON.stringify(scope))
        throw new WorkspaceArchiveConflictError('This confirmation belongs to another item.')
      claimed = true
      for (const batch of cancelledFanoutBatches) {
        this.core.delegations.emitLocalTelemetryForSettledBatches(batch.sessionId, batch.batchIds)
      }
      this.core.archiveOperations.add(id)
      confirmedTasks = receipt.preview.tasks
      for (const runId of this.core.conversations.archives.resolvePreviewStrictRunIds(
        scope,
        confirmedTasks,
        ownedRunIds,
      )) {
        strictRunIds.add(runId)
      }
      for (const task of confirmedTasks) {
        if (!work.tasks.some((current) => current.sessionId === task.sessionId)) {
          const taskStrictRunIds = this.core.conversations.archives.resolvePreviewStrictRunIds(
            { kind: 'session', sessionId: task.sessionId },
            [task],
          )
          for (const runId of taskStrictRunIds) strictRunIds.add(runId)
          const disappearedUnresolved =
            taskStrictRunIds.length > 0 &&
            this.core.conversations.archives.hasNativeWork(
              { kind: 'session', sessionId: task.sessionId },
              [],
              { ...policy, strictRunIds: taskStrictRunIds },
            )
          outcomes.push({
            sessionId: task.sessionId,
            outcome: disappearedUnresolved ? 'unresolved' : 'finished',
          })
        }
      }
      const deadline = performance.now() + WORKSPACE_ARCHIVE_STOP_MS
      const pending = new Set<string>()
      const failures = new Set<string>()
      for (const patch of retiredPatches) {
        try {
          this.core.publish(patch)
        } catch {
          /* Durable retirement remains authoritative; the Renderer resyncs. */
        }
      }
      const scopeSessionIds = new Set(work.tasks.map((task) => task.sessionId))
      for (const entry of this.core.adapters.values()) {
        if (
          scope.kind === 'session'
            ? entry.sessionId === scope.sessionId ||
              this.core.sessions.find(entry.sessionId)?.parentSessionId === scope.sessionId
            : this.core.conversations.archives.sessionMetadata(entry.sessionId)?.projectId ===
              receipt.preview.projectId
        )
          scopeSessionIds.add(entry.sessionId)
      }
      const proposalReadSessionId = this.core.skillProposalRead?.sessionId
      if (
        proposalReadSessionId &&
        (scope.kind === 'session'
          ? proposalReadSessionId === scope.sessionId ||
            this.core.sessions.find(proposalReadSessionId)?.parentSessionId === scope.sessionId
          : this.core.conversations.archives.sessionMetadata(proposalReadSessionId)?.projectId ===
            receipt.preview.projectId)
      )
        scopeSessionIds.add(proposalReadSessionId)
      for (const sessionId of scopeSessionIds) this.core.skills.cancelUniversalReads(sessionId)
      for (const [obsRunId, owner] of this.core.nativeObservations.entries()) {
        if (scopeSessionIds.has(owner.sessionId)) strictRunIds.add(obsRunId)
      }
      for (const task of work.tasks) {
        const sessionId = task.sessionId
        const executions = this.core.activeExecutions.forSession(sessionId)
        const preparations = [...this.core.preparingSends.values()].filter(
          (entry) => entry.input.sessionId === sessionId,
        )
        const fanouts = this.core.sendAndSteer
          .directFanoutSnapshots()
          .filter((owner) => owner.sessionId === sessionId)
        const continuation = this.core.preparingContinuations.get(sessionId)
        const delegationPreparations =
          this.core.delegations.preparationCompletionsForSession(sessionId)
        const promises = [
          this.core.triage.awaitSettled(sessionId),
          ...executions.map((entry) => entry.completion),
          ...fanouts.map((entry) => entry.completion),
          continuation?.completion,
          ...delegationPreparations,
          ...preparations.map((entry) => entry.task),
        ].filter((promise): promise is Promise<void> | Promise<RpcResult<ConversationPatch>> =>
          Boolean(promise),
        )
        for (const execution of executions) {
          strictRunIds.add(execution.run.id)
        }
        this.core.sendAndSteer.cancelDirectFanout(sessionId)
        const stop = this.core.stopSession(sessionId)
        if (!stop.ok) failures.add(sessionId)
        pending.add(sessionId)
        void Promise.allSettled(promises).then((results) => {
          if (results.some((result) => result.status === 'rejected')) failures.add(sessionId)
          pending.delete(sessionId)
          return undefined
        })
      }
      for (const sessionId of scopeSessionIds) {
        // Pending stages retired in the claim transaction cannot resume after a crash.
        const enrichment = this.core.titleEnrichments.get(sessionId)
        enrichment?.abortController.abort()
        // oxlint-disable-next-line no-await-in-loop -- The existing title owners have bounded native I/O and share the archive deadline.
        await ArchiveAndQuitCoordinator.awaitArchiveFinalization(
          Promise.all([
            this.core.interactions.cancelNativeTitleSync(sessionId),
            enrichment?.promise,
          ]).then(() => undefined),
          deadline,
        )
      }
      // One bounded wait chain per admitted archive (no Run queue, no provider replay).
      while (!this.core.disposed && performance.now() < deadline) {
        const current = [...scopeSessionIds].some(
          (sessionId) =>
            this.core.triage.hasActive(sessionId) ||
            this.core.activeExecutions.hasAnyExecution(sessionId) ||
            this.core.sendAndSteer.hasDirectFanout(sessionId) ||
            this.core.preparingContinuations.has(sessionId) ||
            this.core.delegations.isAdvancingOrPreparing(sessionId) ||
            this.core.routingOpenInputs.has(sessionId) ||
            [...this.core.preparingSends.values()].some(
              (entry) => entry.input.sessionId === sessionId,
            ),
        )
        const background = [...this.core.adapters.values()].some(
          (entry) =>
            scopeSessionIds.has(entry.sessionId) && entry.adapter.hasActiveBackgroundWork?.(),
        )
        if (!pending.size && !current && !background) break
        // oxlint-disable-next-line no-await-in-loop -- One absolute 15-second settlement chain, at most one timer.
        await new Promise<void>((resolve) => setTimeout(resolve, 100))
      }
      for (const batch of cancelledFanoutBatches) {
        this.core.delegations.emitLocalTelemetryForSettledBatches(batch.sessionId, batch.batchIds)
      }
      for (const runId of this.core.conversations.archives.resolvePreviewStrictRunIds(
        scope,
        confirmedTasks,
        [...strictRunIds],
      )) {
        strictRunIds.add(runId)
      }
      const archiveStrictRunIds = [...strictRunIds]
      for (const task of work.tasks) {
        const unresolved =
          pending.has(task.sessionId) ||
          this.core.conversations.archives.hasNativeWork(
            {
              kind: 'session',
              sessionId: task.sessionId,
            },
            [],
            { ...policy, strictRunIds: archiveStrictRunIds },
          ) ||
          this.core.triage.hasActive(task.sessionId) ||
          this.core.activeExecutions.hasAnyExecution(task.sessionId) ||
          [...this.core.adapters.values()].some(
            (entry) =>
              entry.sessionId === task.sessionId && entry.adapter.hasActiveBackgroundWork?.(),
          )
        outcomes.push({
          sessionId: task.sessionId,
          outcome: unresolved ? 'unresolved' : failures.has(task.sessionId) ? 'failed' : 'stopped',
        })
      }
      const scopeArchiveFailure = this.scopeHasUnrecordedArchiveFailure(scope)
      const remainingAfterStop = this.archiveWork(scope, {
        ...policy,
        strictRunIds: archiveStrictRunIds,
      })
      if (
        this.core.disposed ||
        performance.now() >= deadline ||
        failures.size ||
        scopeArchiveFailure ||
        this.core.conversations.archives.hasNativeWork(scope, [], {
          ...policy,
          strictRunIds: archiveStrictRunIds,
        }) ||
        remainingAfterStop.tasks.length > 0 ||
        Boolean(remainingAfterStop.blockedReason)
      )
        throw new WorkspaceArchiveConflictError(
          'Not archived. Some tasks stopped, but active work couldn’t be confirmed finished. Stopped tasks will not restart automatically.',
        )
      await ArchiveAndQuitCoordinator.awaitArchiveFinalization(
        Promise.all([
          this.awaitScopeWorkspaceFinalization(scope),
          ...(options?.visionSessions ?? []).map((sid) =>
            this.core.images?.cancelSessionVision(sid),
          ),
        ]).then(() => undefined),
        deadline,
      )
      if (
        this.scopeHasUnrecordedArchiveFailure(scope) ||
        this.core.executor.firstFailedWorkspaceFinalization((sid) =>
          this.scopeMatchesSession(scope, sid),
        ) !== undefined
      ) {
        throw new WorkspaceArchiveConflictError(
          'Saving workspace changes failed for a recent task. Nothing was archived.',
        )
      }
      if (this.core.disposed || performance.now() >= deadline)
        throw new WorkspaceArchiveConflictError(
          'Pact closed or timed out before archiving finished. Nothing was archived.',
        )
      if (scope.kind === 'project' && this.core.terminalCoordinator) {
        if (
          this.core.terminalCoordinator.listBlockingProjectSummaries(scope.projectId).length > 0
        ) {
          throw new WorkspaceArchiveConflictError(
            'Close running project terminals before archiving this project. Nothing was stopped.',
          )
        }
        await this.core.terminalCoordinator.releaseIdleProjectTerminals(scope.projectId)
      }
      let worktreeRemovedInFlight = false
      if (removingWorktree && sessionWorktree) {
        if (this.core.terminalCoordinator?.closeWorktreeTerminals) {
          const closed = await this.core.terminalCoordinator.closeWorktreeTerminals(
            sessionWorktree.id,
          )
          if (!closed.closedAll) {
            throw new WorkspaceArchiveConflictError(
              'Open terminals in this worktree could not be confirmed closed. Nothing was archived or deleted.',
            )
          }
        }
        const eviction = await this.core.evictIdleAdaptersForCwd(sessionWorktree.canonicalPath)
        if (!eviction.drained) {
          throw new WorkspaceArchiveConflictError(
            'An active or unconfirmed agent process is still using this worktree. Wait for it to finish, or choose Keep worktree on disk.',
          )
        }
        if (
          !this.core.sessionWorktrees ||
          this.core.conversations.archives.hasWorkspaceOwners(scope) ||
          this.core.conversations.archives.hasNativeWork(scope, [], {
            ...policy,
            strictRunIds: archiveStrictRunIds,
          })
        )
          throw new WorkspaceArchiveConflictError(
            'Native work has not been confirmed ended. Nothing was archived.',
          )
        this.core.conversations.archives.markWorktreeRemovalStarted(id, sessionWorktree.id)
        removalStarted = true
        await this.core.sessionWorktrees.removeWorktreeForArchive(sessionWorktree.id)
        worktreeRemovedInFlight = true
      }
      let archivedResult: RpcResult<T>
      try {
        archivedResult = this.core.conversations.archives.finish(
          id,
          outcomes,
          () => {
            const result = commit(id)
            if (!result.ok) throw new WorkspaceArchiveConflictError(result.error.message)
            return result
          },
          { ...policy, strictRunIds: archiveStrictRunIds },
        )
      } catch (finishError) {
        if (worktreeRemovedInFlight && sessionWorktree) {
          this.core.sessionWorktrees?.reconcileFailedArchiveRemoval(sessionWorktree.id)
        }
        throw finishError
      }
      if (archivedResult.ok) {
        options?.onCommitted?.(archivedResult.value)
      }
      releaseTerminalLock?.()
      releaseTerminalLock = undefined
      const archivedSessionIds = new Set<string>(scopeSessionIds)
      if (scope.kind === 'session') {
        archivedSessionIds.add(scope.sessionId)
      }
      for (const archivedId of archivedSessionIds) {
        this.core.clearSessionBreaker(archivedId)
        this.core.liveProjection.clearSession(archivedId)
        this.core.recovery.clearSession(archivedId)
        this.core.sessionControlTools.notifyParentSessionsOfChildUpdate(archivedId)
      }
      if (scope.kind === 'project') {
        for (const candidateSessionId of this.core.loopBreakers.keys()) {
          if (this.core.sessions.find(candidateSessionId)?.projectId === scope.projectId) {
            this.core.clearSessionBreaker(candidateSessionId)
          }
        }
      }
      const retireTasks: Promise<unknown>[] = [...archivedSessionIds].map((archivedId) =>
        this.core.reconcileSessionSettingsChanged(archivedId),
      )
      if (scope.kind === 'project') {
        const project = this.core.projects.find(scope.projectId)
        const worktreePaths =
          this.core.sessionWorktrees?.listWorktreePathsForProject(scope.projectId) ?? []
        for (const wtPath of worktreePaths) {
          retireTasks.push(this.core.evictIdleAdaptersForCwd(wtPath))
        }
        for (const pool of new Set([
          ...this.core.agyConnectionPools.values(),
          ...this.core.retiringAgyPools,
        ])) {
          if (project) {
            retireTasks.push(pool.retireFullAccess({ cwd: project.directoryPath }))
          }
          for (const wtPath of worktreePaths) {
            retireTasks.push(pool.retireFullAccess({ cwd: wtPath }))
          }
          retireTasks.push(
            pool.retireFullAccess({
              matchesSession: (sid) => this.core.sessions.find(sid)?.projectId === scope.projectId,
            }),
          )
        }
      }
      await Promise.allSettled(retireTasks)
      return archivedResult
    } catch (error) {
      if (claimed) {
        for (const runId of this.core.conversations.archives.resolvePreviewStrictRunIds(
          scope,
          confirmedTasks,
          [...strictRunIds],
        )) {
          strictRunIds.add(runId)
        }
        const strictList = [...strictRunIds]
        for (const task of confirmedTasks)
          if (!outcomes.some((result) => result.sessionId === task.sessionId)) {
            const taskStrictRunIds = this.core.conversations.archives.resolvePreviewStrictRunIds(
              { kind: 'session', sessionId: task.sessionId },
              [task],
              strictList,
            )
            const remaining =
              this.core.conversations.archives.hasNativeWork(
                {
                  kind: 'session',
                  sessionId: task.sessionId,
                },
                [],
                { ...policy, strictRunIds: taskStrictRunIds },
              ) ||
              this.core.triage.hasActive(task.sessionId) ||
              this.core.activeExecutions.hasAnyExecution(task.sessionId) ||
              this.core.sendAndSteer.hasDirectFanout(task.sessionId) ||
              [...this.core.preparingSends.values()].some(
                (entry) => entry.input.sessionId === task.sessionId,
              ) ||
              this.core.preparingContinuations.has(task.sessionId) ||
              this.core.delegations.isAdvancingOrPreparing(task.sessionId) ||
              this.core.routingOpenInputs.has(task.sessionId) ||
              this.core.workspaceChanges?.hasPendingFinalization({
                kind: 'session',
                sessionId: task.sessionId,
              })
            outcomes.push({
              sessionId: task.sessionId,
              outcome: remaining ? 'unresolved' : 'finished',
            })
          }
        try {
          const remainingWithoutFailedFinalization = this.archiveWork(scope, {
            ...policy,
            strictRunIds: strictList,
            excludeFailedWorkspaceFinalization: true,
          })
          const unresolved =
            removalStarted ||
            this.core.conversations.archives.hasNativeWork(scope, [], {
              ...policy,
              strictRunIds: strictList,
            }) ||
            remainingWithoutFailedFinalization.tasks.length > 0 ||
            Boolean(remainingWithoutFailedFinalization.blockedReason) ||
            this.scopeHasPendingWorkspaceFinalization(scope)
          this.core.conversations.archives.fail(
            id,
            outcomes,
            error instanceof Error ? error.message : 'Nothing was archived.',
            unresolved,
            { ...policy, strictRunIds: strictList },
          )
        } catch {
          return {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message:
                'The archive result could not be saved. Check this operation after restarting Pact; it will not automatically repeat.',
            },
          }
        }
      }
      if (error instanceof SessionDeleteScopeChangedError) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: error.message,
            messageKey: 'delete_session.error.scope_changed',
          },
        }
      }
      return this.core.sendFailure(error)
    } finally {
      if (claimed) this.core.archiveOperations.delete(id)
      releaseTerminalLock?.()
    }
  }

  private static async awaitArchiveFinalization(
    work: Promise<void>,
    deadline: number,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new WorkspaceArchiveConflictError(
                  'Saving the stopped task took too long. Nothing was archived.',
                ),
              ),
            Math.max(1, deadline - performance.now()),
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  resolveShutdownDeadlineAt(shutdown?: { flushDeadlineAt?: number }): number | undefined {
    const raw = shutdown?.flushDeadlineAt
    if (raw !== undefined && Number.isFinite(raw) && raw > 0) {
      const candidate = Math.min(Math.trunc(raw), Date.now() + 4000)
      this.core.shutdownDeadlineAt =
        this.core.shutdownDeadlineAt !== undefined
          ? Math.min(this.core.shutdownDeadlineAt, candidate)
          : candidate
    }
    return this.core.shutdownDeadlineAt
  }

  dispose(shutdown?: { flushDeadlineAt?: number }): Promise<void> {
    this.completedDeleteReceipts.clear()
    this.core.sessionControlTools.dispose()
    clearTimeout(this.core.nativeQuitPreparation?.timer)
    this.core.nativeQuitPreparation = undefined
    this.core.nativeListeners.clear()
    this.core.universalDiscovery?.controller.abort()
    this.core.skillDocumentOwner?.controller.abort()
    this.core.skillProposalRead?.controller.abort()
    for (const owner of this.core.skillDiscoveries.values()) owner.controller.abort()
    this.core.skillCatalogs.clear()
    if (this.core.disposal) return this.core.disposal
    const attempt = (
      this.core.baseShutdownDone ? this.retryPendingCleanup(shutdown) : this.close(shutdown)
    ).catch((error: unknown) => {
      if (this.core.disposal === attempt) {
        this.core.disposal = undefined
      }
      throw error
    })
    this.core.disposal = attempt
    return attempt
  }

  private async retryPendingCleanup(shutdown?: { flushDeadlineAt?: number }): Promise<void> {
    const flushDeadlineAt = this.resolveShutdownDeadlineAt(shutdown)
    if (flushDeadlineAt !== undefined) {
      for (const pool of this.core.agyConnectionPools.values()) {
        pool.capShutdownDeadline(flushDeadlineAt)
      }
    }
    const agyPoolEntries = [...this.core.agyConnectionPools.entries()]
    const agyForkFiles = this.core.agyForkFiles
    const poolResults = await Promise.allSettled([
      ...agyPoolEntries.map(async ([poolKey, pool]) => {
        await pool.dispose(flushDeadlineAt)
        if (pool.occupiedProcessSlotCount === 0) {
          if (this.core.agyConnectionPools.get(poolKey) === pool) {
            this.core.agyConnectionPools.delete(poolKey)
          }
          this.core.retiringAgyPools.delete(pool)
        } else {
          throw new Error('Antigravity connection pool still has unconfirmed process slots.')
        }
      }),
      ...(agyForkFiles
        ? [
            (async () => {
              await agyForkFiles.dispose(flushDeadlineAt)
              if (this.core.agyForkFiles === agyForkFiles) {
                this.core.agyForkFiles = undefined
              }
            })(),
          ]
        : []),
    ])
    if (this.core.permanentShutdownFailure) {
      throw this.core.permanentShutdownFailure
    }
    const rejected = poolResults.find((item) => item.status === 'rejected')
    if (rejected?.status === 'rejected') {
      throw new Error(
        'Pact could not finish all output commits and resource cleanup before shutdown.',
        { cause: rejected.reason },
      )
    }
  }

  private async close(shutdown?: { flushDeadlineAt?: number }): Promise<void> {
    this.core.sessionControlTools.dispose()
    this.core.codexWriterReleaseTracker.dispose()
    this.core.disposed = true
    this.core.triage.dispose()
    this.core.drainingForClose = true
    if (this.core.pendingContinuationImmediate)
      clearImmediate(this.core.pendingContinuationImmediate)
    this.core.pendingContinuationImmediate = undefined
    this.core.workflowCandidateCursor = undefined
    this.core.workflowCandidateRescan = false
    const markdownCleanup: Promise<unknown>[] = [this.core.markdownTail]
    if (this.core.markdownWorker) markdownCleanup.push(this.core.markdownWorker.terminate())
    const forkOwners = [...this.core.nativeForks.values()]
    const forkPreparations = [...this.core.forkPreparations.values()]
    for (const owner of forkOwners) owner.controller.abort()
    const nativeChecks = [...this.core.nativeChecks.values()]
    for (const check of nativeChecks) check.controller.abort()
    this.core.interestedSessionIds.clear()
    this.core.steerReceiptChecks.clear()
    this.core.probedSteerReceiptRuns.clear()
    const executions = [...this.core.activeExecutions.values()]
    const preparing = [...this.core.preparingSends.values()]
    const preparingContinuations = [...this.core.preparingContinuations.values()]
    const directFanoutOwners = this.core.sendAndSteer.directFanoutSnapshots()
    const initialFinalizingAuditTasks = this.core.executor
      .finalizingAuditSnapshots()
      .map((entry) => entry.promise)
    const titleEnrichments = [...this.core.titleEnrichments.values()]
    const nativeTitleSyncs = [...this.core.nativeTitleSyncs.values()]
    for (const owner of nativeTitleSyncs) {
      owner.cancelled = true
      owner.abortController.abort()
    }
    let flushed = true
    for (const execution of executions) {
      try {
        if (execution.streamBuffer && !execution.streamBuffer.dispose()) flushed = false
      } catch {
        flushed = false
      }
    }
    // Reuse the accepted restart classification, but save the interruption now.
    for (const execution of executions) {
      try {
        this.core.conversations.interruptRun(execution.run.id, execution.deliveryPossible)
      } catch {
        flushed = false
      }
    }
    // This is the first part of Main's existing four-second flush, not a new
    // Stop deadline. One cutoff covers at most the existing execution slots.
    const flushDeadlineAt = this.resolveShutdownDeadlineAt(shutdown)
    const drainUntil = flushDeadlineAt !== undefined ? flushDeadlineAt - 3000 : undefined
    const cutoff = Promise.withResolvers<void>()
    const shutdownOwners: NativeObservation[] = []
    const foregroundDisposals = new Map<AgentAdapter, Promise<void>>()
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined
    if (drainUntil !== undefined && drainUntil > Date.now() && flushDeadlineAt !== undefined) {
      for (const execution of executions) {
        try {
          const saved = this.core.conversations.findRun(execution.run.id)
          const owner = this.core.nativeObservations.get(execution.run.id)
          if (
            (saved?.agentId !== 'codex' && saved?.agentId !== 'agy') ||
            saved.dispatchPhase !== 'accepted' ||
            !saved.nativeSessionId ||
            !saved.nativeTurnId ||
            !saved.executorId ||
            !owner ||
            !this.core.adapterOwnsExecutor(owner.adapter, saved.executorId) ||
            this.core.adapters.get(this.core.adapterSlotKeyForRun(saved))?.adapter !==
              owner.adapter ||
            !this.core.conversations.isCurrentBackgroundCursor(saved.id)
          )
            continue
          const proof = Promise.withResolvers<void>()
          owner.shutdown = {
            deadlineAt: drainUntil,
            nativeSessionId: saved.nativeSessionId,
            nativeTurnId: saved.nativeTurnId,
            executorId: saved.executorId,
            bindingGeneration: saved.bindingGeneration ?? 1,
            ended: false,
            drained: false,
            failed: false,
            complete: () => proof.resolve(),
          }
          shutdownOwners.push(owner)
          // dispose pins the connection cap before abort can enter its existing
          // native interruption path. Actual physical close waits for this proof/cutoff.
          let disposal: Promise<void>
          try {
            disposal = owner.adapter.dispose({
              flushDeadlineAt,
              foregroundSettlement: Promise.race([proof.promise, cutoff.promise]),
            })
          } catch (error) {
            disposal = Promise.reject(error)
          }
          void disposal.catch(() => undefined)
          foregroundDisposals.set(owner.adapter, disposal)
        } catch {
          // Lost metadata cannot skip abort, physical join, or arm another owner forever.
          flushed = false
        }
      }
      if (shutdownOwners.length)
        shutdownTimer = setTimeout(() => cutoff.resolve(), Math.max(0, drainUntil - Date.now()))
    }
    // Even late shutdown delivery retains Main's original physical cleanup cap.
    if (flushDeadlineAt !== undefined) {
      for (const pool of this.core.agyConnectionPools.values()) {
        pool.capShutdownDeadline(flushDeadlineAt)
      }
      for (const { adapter } of this.core.adapters.values()) {
        if (this.core.triage.owns(adapter)) continue
        if ((adapter.id !== 'codex' && adapter.id !== 'agy') || foregroundDisposals.has(adapter))
          continue
        let disposal: Promise<void>
        try {
          disposal = adapter.dispose({ flushDeadlineAt })
        } catch (error) {
          disposal = Promise.reject(error)
        }
        void disposal.catch(() => undefined)
        foregroundDisposals.set(adapter, disposal)
      }
    }
    this.core.titleEnrichments.clear()
    for (const execution of executions) execution.abortController.abort()
    this.core.executor.abortReadOnlyBaselineFlights()
    for (const admission of preparing) admission.controller.abort()
    for (const continuation of preparingContinuations) continuation.controller.abort()
    this.core.sendAndSteer.cancelDirectFanout()
    const delegationShutdownTasks = this.core.delegations.abortPreparationsForShutdown()
    for (const controller of this.core.routingOpenInputs.values()) controller.abort()
    for (const enrichment of titleEnrichments) enrichment.abortController.abort()
    // Actual App shutdown releases our waits. Abandon/Rebuild never enters
    // this path and never fabricates a user cancellation for old requests.
    for (const pending of this.core.permissions.values()) pending.withdraw('aborted')
    await Promise.allSettled([...this.core.skillDiscoveries.values()].map((owner) => owner.task))
    if (this.core.universalDiscovery) await this.core.universalDiscovery.task
    if (this.core.skillDocumentOwner) await this.core.skillDocumentOwner.task
    if (this.core.skillProposalRead) await this.core.skillProposalRead.task
    if (!(await this.core.triage.settleShutdown(flushDeadlineAt))) flushed = false
    await this.core.adapterSlotTail
    const adapters = [...this.core.adapters.values()].filter(
      (entry) => !this.core.triage.owns(entry.adapter),
    )
    this.core.adapters.clear()
    const agyPoolEntries = [...this.core.agyConnectionPools.entries()]
    const agyForkFiles = this.core.agyForkFiles
    // A-3: Sequentially drain already-queued root archive tails, background report tasks,
    // and in-flight workspace/read-only audits BEFORE aborting observation/archive controllers.
    const finalizingAuditTasks = [
      ...new Set([
        ...initialFinalizingAuditTasks,
        ...this.core.executor.finalizingAuditSnapshots().map((entry) => entry.promise),
      ]),
    ]
    const preAbortDrains: Promise<unknown>[] = [...finalizingAuditTasks]
    for (const owner of this.core.nativeObservations.values()) {
      if (owner.archiver.archiveTail) preAbortDrains.push(owner.archiver.archiveTail)
      if (owner.backgroundReportTasks) {
        for (const task of owner.backgroundReportTasks) preAbortDrains.push(task)
      }
    }
    if (preAbortDrains.length > 0) {
      let drainResults: PromiseSettledResult<unknown>[] | undefined
      if (flushDeadlineAt !== undefined) {
        const remainingMs = Math.max(0, flushDeadlineAt - Date.now())
        if (remainingMs <= 0) {
          flushed = false
        } else {
          let reportTimer: ReturnType<typeof setTimeout> | undefined
          let timedOut = false
          try {
            drainResults = await Promise.race([
              Promise.allSettled(preAbortDrains),
              new Promise<undefined>((resolve) => {
                reportTimer = setTimeout(() => {
                  timedOut = true
                  resolve(undefined)
                }, remainingMs)
              }),
            ])
          } finally {
            clearTimeout(reportTimer)
          }
          if (timedOut) flushed = false
        }
      } else {
        drainResults = await Promise.allSettled(preAbortDrains)
      }
      if (
        drainResults &&
        finalizingAuditTasks.length > 0 &&
        drainResults
          .slice(0, finalizingAuditTasks.length)
          .some((result) => result.status === 'rejected')
      ) {
        flushed = false
      }
    }
    this.core.drainingForClose = false
    for (const owner of this.core.nativeObservations.values()) {
      owner.sourceReader?.retire()
      this.core.recovery.clearBackgroundStop(owner)
      owner.observationController.abort()
      owner.archiver.archiveController.abort()
    }
    const observationDrains: Promise<unknown>[] = []
    for (const owner of this.core.nativeObservations.values()) {
      if (owner.archiver.archiveTail) observationDrains.push(owner.archiver.archiveTail)
      if (owner.backgroundReportTasks) {
        for (const task of owner.backgroundReportTasks) observationDrains.push(task)
      }
    }
    await Promise.allSettled(observationDrains)
    if (
      this.core.unrecordedArchiveFailures.size > 0 ||
      this.core.unrecordedArchiveFailureOverflow
    ) {
      flushed = false
    }
    for (const owner of this.core.nativeObservations.values()) {
      try {
        if (
          owner.archiver.failureRecordingError !== undefined ||
          owner.backgroundReportRecordingError !== undefined
        ) {
          flushed = false
        }
        if (owner.archiver.archiveBuffer && !owner.archiver.archiveBuffer.dispose()) flushed = false
      } catch {
        flushed = false
      }
    }
    for (const owner of this.core.nativeObservations.values()) {
      owner.streamTrace?.reservation.release()
      owner.streamTrace = undefined
    }
    this.core.lastSettledStreamTrace?.reservation.release()
    this.core.lastSettledStreamTrace = undefined

    // Give zero-input registered Agy sessions one bounded close chance before tearing down
    // their shared ACP pools, then concurrently await adapters, pools, shared agyForkFiles,
    // and all remaining tasks so no join deadlocks and no promise can reject unhandled.
    const zeroInputCloseTasks = adapters.flatMap(({ adapter }) =>
      adapter instanceof AgyAgentAdapter && typeof adapter.closeZeroInputSessions === 'function'
        ? [adapter.closeZeroInputSessions(flushDeadlineAt).catch(() => undefined)]
        : [],
    )
    if (zeroInputCloseTasks.length > 0) {
      await Promise.allSettled(zeroInputCloseTasks)
    }

    const agyForkDisposal = agyForkFiles
      ? (async () => {
          await agyForkFiles.dispose(flushDeadlineAt)
          if (this.core.agyForkFiles === agyForkFiles) {
            this.core.agyForkFiles = undefined
          }
        })()
      : undefined

    const remainingAuditTasks =
      flushDeadlineAt === undefined
        ? this.core.executor.finalizingAuditSnapshots().map((entry) => entry.promise)
        : []
    const baseCleanupTasks: Promise<unknown>[] = [
      ...markdownCleanup,
      ...directFanoutOwners.map((owner) => owner.completion),
      ...remainingAuditTasks,
      ...[...this.core.collaborationActions.values()].map((owner) => owner.task),
      ...adapters.map(async ({ adapter, disposeExtra }) => {
        await Promise.all([
          foregroundDisposals.get(adapter) ??
            adapter.dispose(flushDeadlineAt !== undefined ? { flushDeadlineAt } : undefined),
          disposeExtra ? disposeExtra() : Promise.resolve(),
        ])
      }),
      disposeDefaultAgySkillProbes(flushDeadlineAt),
      ...forkOwners.flatMap((owner) => (owner.completion ? [owner.completion] : [])),
      ...forkPreparations.map((owner) => owner.task),
      ...nativeChecks.map((owner) => owner.physicalCompletion),
      ...titleEnrichments.map(({ promise }) => promise),
      ...nativeTitleSyncs.map(({ promise }) => promise),
      ...executions.flatMap((execution) => (execution.completion ? [execution.completion] : [])),
      ...preparing.map((admission) => admission.task),
      ...preparingContinuations.flatMap((continuation) =>
        continuation.completion ? [continuation.completion] : [],
      ),
      ...delegationShutdownTasks,
    ]
    const retryablePhysicalTasks: Promise<unknown>[] = [
      ...agyPoolEntries.map(async ([poolKey, pool]) => {
        await pool.dispose(flushDeadlineAt)
        if (pool.occupiedProcessSlotCount === 0) {
          if (this.core.agyConnectionPools.get(poolKey) === pool) {
            this.core.agyConnectionPools.delete(poolKey)
          }
          this.core.retiringAgyPools.delete(pool)
        } else {
          throw new Error('Antigravity connection pool still has unconfirmed process slots.')
        }
      }),
      ...(agyForkDisposal ? [agyForkDisposal] : []),
    ]
    const [baseCleanupResults, retryablePhysicalResults] = await Promise.all([
      Promise.allSettled(baseCleanupTasks),
      Promise.allSettled(retryablePhysicalTasks),
    ])
    clearTimeout(shutdownTimer)
    // A-4: Re-check failures latched during `baseCleanupTasks` BEFORE clearing runtime maps.
    if (
      this.core.unrecordedArchiveFailures.size > 0 ||
      this.core.unrecordedArchiveFailureOverflow ||
      this.core.executor.hasAnyFailedWorkspaceFinalization()
    ) {
      flushed = false
    }
    for (const owner of this.core.nativeObservations.values()) {
      if (
        owner.archiver.failureRecordingError !== undefined ||
        owner.backgroundReportRecordingError !== undefined
      ) {
        flushed = false
      }
      owner.markReleased()
    }
    if (shutdownOwners.some((owner) => owner.shutdown?.failed)) flushed = false
    for (const owner of shutdownOwners) delete owner.shutdown
    this.core.nativeObservations.clear()
    this.core.unrecordedArchiveFailures.clear()
    this.core.unrecordedArchiveFailureOverflow = false
    this.core.activeExecutions.clear()
    this.core.preparingSends.clear()
    this.core.preparingContinuations.clear()
    this.core.routingOpenInputs.clear()
    this.core.nativeForks.clear()
    this.core.forkPreparations.clear()
    this.core.listeners.clear()
    this.core.loopBreakers.clear()
    this.core.recentCompactions.clear()
    this.core.settledDelegationBreakerIds.clear()
    this.core.seenBreakerToolStarts.clear()
    this.core.seenBreakerToolEnds.clear()
    this.core.notificationProjector.dispose()
    this.core.sendAndSteer.clearDirectFanoutHistory()
    this.core.liveProjection.dispose()
    this.core.gate.dispose()
    this.core.recovery.dispose()
    this.core.notificationListeners.clear()
    await this.core.images?.dispose()
    const baseRejected = baseCleanupResults.find((result) => result.status === 'rejected')
    if (!flushed || baseRejected?.status === 'rejected') {
      this.core.permanentShutdownFailure = new Error(
        'Pact could not finish all output commits and resource cleanup before shutdown.',
        ...(baseRejected?.status === 'rejected' ? [{ cause: baseRejected.reason }] : []),
      )
    }
    this.core.baseShutdownDone = true
    if (this.core.permanentShutdownFailure) {
      throw this.core.permanentShutdownFailure
    }
    const physicalRejected = retryablePhysicalResults.find((result) => result.status === 'rejected')
    if (physicalRejected?.status === 'rejected') {
      throw new Error(
        'Pact could not finish all output commits and resource cleanup before shutdown.',
        { cause: physicalRejected.reason },
      )
    }
  }
}
