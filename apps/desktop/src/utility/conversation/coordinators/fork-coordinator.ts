import { randomUUID } from 'node:crypto'

import type {
  AgentAdapter,
  AgentNativeForkBoundary,
  AgentNativeForkInput,
} from '@pact/agent-runtime'
import type {
  RpcResult,
  RuntimeAgentId,
  SessionCheckpointRestoreAndForkInput,
  SessionCheckpointRestoreAndForkResult,
  SessionForkInput,
  SessionForkResult,
  SessionForkOperation,
  WorktreeForkAvailability,
  WorktreeForkUnavailableReason,
} from '@pact/contracts'

import {
  defaultLeadPermissionMode,
  LEAD_ROLE_ID,
  sessionCheckpointRestoreAndForkInputSchema,
  sessionCheckpointRestoreAndForkResultSchema,
} from '@pact/contracts'
import { toPublicSessionCheckpoint } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { ActiveNativeFork, PreparedSession } from '../conversation-types'

import { checkpointBaseCommitExists } from '../../session-worktree/checkpoint-worktree-prepare'
import {
  verifyGitWorktreeRoot,
  verifyCheckpointRef,
} from '../../workspace-changes/git-checkpoint-store'
import { createDeadlineController } from '../../workspace-changes/workspace-checkpoint-ops'
import { CHECKPOINT_RESTORE_NOTICE } from '../../workspace-changes/workspace-restore-engine'
import {
  adapterKeyForSlot,
  MAX_AGENT_OPERATIONS,
  resolveSessionRoleConfig,
} from '../conversation-types'
import { safeNativePermissionText } from '../native-permission-wait'

type ForkSelection = ReturnType<ConversationRuntimeCore['conversations']['selectForkSource']>
type ForkOptions = Parameters<ConversationRuntimeCore['conversations']['commitFork']>[4]

export class ForkCoordinator {
  constructor(private readonly core: ConversationRuntimeCore) {}

  forkSession(input: SessionForkInput): Promise<RpcResult<SessionForkResult>> {
    if (input.action !== 'prepare') return this.executeForkRequest(input)
    const existing = this.core.forkPreparations.get(input.sourceSessionId)
    if (existing)
      return existing.messageId === input.messageId
        ? existing.task
        : Promise.resolve({
            ok: false,
            error: { code: 'CONFLICT', message: 'Another message is being prepared for a fork.' },
          })
    if (this.core.forkPreparations.size >= MAX_AGENT_OPERATIONS)
      return Promise.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Fork preparation capacity is unavailable.' },
      })
    const entry = { messageId: input.messageId, task: this.executeForkRequest(input) }
    this.core.forkPreparations.set(input.sourceSessionId, entry)
    this.core.archiveAndQuit.nativeMetadataChanged()
    const release = (): void => {
      if (this.core.forkPreparations.get(input.sourceSessionId) === entry)
        this.core.forkPreparations.delete(input.sourceSessionId)
      this.core.archiveAndQuit.nativeMetadataChanged()
    }
    void entry.task.then(release, release)
    return entry.task
  }

  private async executeForkRequest(input: SessionForkInput): Promise<RpcResult<SessionForkResult>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (input.action === 'read')
      return {
        ok: true,
        value: {
          kind: 'state',
          operation: this.core.conversations.forkOperation(input.sessionId) ?? null,
        },
      }
    if (input.action === 'create') {
      const existing = this.core.conversations.forkOperationById(input.operationId)
      if (existing) {
        if (
          existing.operation.sourceSessionId !== input.sourceSessionId ||
          existing.operation.sourceMessageId !== input.messageId
        )
          return {
            ok: false,
            error: { code: 'CONFLICT', message: 'This fork operation belongs to another message.' },
          }
        const existingSession = this.core.sessions.find(existing.sessionId)
        if (!existingSession)
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'The forked Session is unavailable.' },
          }
        if (input.workspaceMode !== existing.workspaceMode)
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'This fork operation used a different workspace mode.',
            },
          }
        return {
          ok: true,
          value: {
            kind: 'created',
            change: this.core.sessions.change(existing.sessionId),
            operation: existing.operation,
          },
        }
      }
    }
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    const archiveSessionId = 'sourceSessionId' in input ? input.sourceSessionId : input.sessionId
    if (this.core.conversations.archives.blocksSession(archiveSessionId, input.action === 'check'))
      return this.core.archiveBusy()
    const sourceSessionId =
      input.action === 'prepare' || input.action === 'create'
        ? input.sourceSessionId
        : input.sessionId
    const sourceSession = this.core.sessions.find(sourceSessionId)
    if (!sourceSession || sourceSession.status === 'archived')
      return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
    if (sourceSession.parentSessionId)
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Side chats cannot be forked.' },
      }
    const cleanup =
      input.action === 'prepare' || input.action === 'create'
        ? this.core.recovery.preemptNativeChecks(sourceSessionId, 'silent')
        : undefined
    const drained = !cleanup || (await cleanup)
    this.core.recovery.preemptSilentNativeChecksForCapacity()
    if (
      !drained ||
      this.core.disposed ||
      this.core.gate.nativeQuitSealed() ||
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS ||
      this.core.gate.hasForkConflict(sourceSessionId, {
        includeBackground: input.action !== 'check',
      })
    )
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Wait for this session and its native tasks to finish before forking or confirming native setup.',
        },
      }
    // Shutdown must join any physical rollback before the native phase takes ownership.
    const creating =
      input.action === 'create' && input.workspaceMode === 'worktree'
        ? Promise.withResolvers<void>()
        : undefined
    const owner: ActiveNativeFork = {
      sourceSessionId,
      controller: new AbortController(),
      ...(creating ? { completion: creating.promise } : {}),
      ...(input.action !== 'prepare' && input.action !== 'create'
        ? { sessionId: input.sessionId, operationId: input.operationId }
        : {}),
    }
    this.core.nativeForks.set(sourceSessionId, owner)
    let continued = false
    try {
      this.core.publish(this.core.conversations.metadataPatch(sourceSessionId))
      if (input.action === 'prepare' || input.action === 'create') {
        const prepared = await this.core.prepareSession(sourceSessionId, owner.controller.signal)
        if (!prepared.ok) return prepared
        const session = prepared.value.session
        if (session.worktree) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message:
                'Forking an isolated worktree Session is not supported yet. Start a new Session in a worktree instead.',
            },
          }
        }
        if (
          this.core.conversations.sessionHasNativeWork(sourceSessionId) ||
          this.core.conversations.forkOperation(sourceSessionId)?.ready === false
        )
          throw new Error('Native tasks from the source session have not been confirmed finished.')
        const selection = this.core.conversations.selectForkSource(
          sourceSessionId,
          input.messageId,
          session.settings,
          session.settingsRevision,
        )
        if (
          input.action === 'create' &&
          (selection.prepared.sourceRevision !== input.sourceRevision ||
            selection.prepared.messageRevision !== input.messageRevision ||
            selection.prepared.settingsRevision !== input.settingsRevision)
        )
          throw new Error(
            'The source conversation or settings changed. Review the fork confirmation again.',
          )
        const forkSides: readonly RuntimeAgentId[] = [selection.leadAgentId]
        const boundaries = await this.prepareForkBoundaries(
          owner,
          sourceSessionId,
          prepared.value,
          selection,
          forkSides,
        )
        if (this.core.disposed || owner.controller.signal.aborted)
          throw new Error('Fork preparation was cancelled.')
        const signal = owner.controller.signal
        if (input.action === 'prepare') {
          const worktreeFork = await this.evaluateWorktreeForkAvailability(
            prepared.value,
            selection,
            signal,
          )
          signal.throwIfAborted()
          return {
            ok: true,
            value: { kind: 'prepared', prepared: { ...selection.prepared, worktreeFork } },
          }
        }
        const commitFork = (options: ForkOptions = { mode: 'main' }) => {
          signal.throwIfAborted()
          if (
            this.core.disposed ||
            this.core.gate.nativeQuitSealed() ||
            this.core.conversations.archives.blocksSession(sourceSessionId) ||
            this.core.gate.hasForkConflict(sourceSessionId, {
              includeBackground: true,
              ignoreFork: owner,
            }) ||
            this.core.conversations.sessionHasNativeWork(sourceSessionId)
          )
            throw new Error('The source session started native work. No fork was created.')
          return this.core.conversations.commitFork(
            input.operationId,
            selection,
            boundaries,
            input.confirmedFullAccessAgents,
            options,
          )
        }
        const operation =
          input.workspaceMode === 'worktree'
            ? await this.commitWorktreeFork(prepared.value, selection, signal, commitFork)
            : this.core.workspaceChanges
              ? await this.core.workspaceChanges.runWithCheckoutLock(
                  sourceSessionId,
                  signal,
                  commitFork,
                )
              : commitFork()
        owner.sessionId = operation.sessionId
        owner.operationId = operation.id
        const change = this.core.sessions.change(operation.sessionId)
        try {
          this.core.publishSessionCatalogPush({ kind: 'session-change', change, created: true })
        } catch {
          /* Cosmetic catalog push cannot fail a committed fork. */
        }
        // Commit receipt goes back immediately; progress/real native interactions use bounded Patches.
        continued = true
        this.launchForkSides(owner, sourceSessionId, forkSides)
        return { ok: true, value: { kind: 'created', change, operation } }
      }
      const operation = this.core.conversations.forkOperation(input.sessionId)
      if (!operation || operation.id !== input.operationId)
        throw new Error('The fork operation is unavailable.')
      if (input.action === 'continue') {
        const origin = this.core.sessions.find(operation.sourceSessionId)
        if (!origin || origin.status === 'archived') {
          throw new Error('The source session is archived or unavailable.')
        }
        if (this.core.conversations.archives.blocksSession(operation.sourceSessionId, false)) {
          throw new Error('The source session is being archived or deleted.')
        }
        if (
          this.core.gate.hasForkConflict(operation.sourceSessionId, {
            includeBackground: true,
            ignoreFork: owner,
          }) ||
          this.core.conversations.sessionHasNativeWork(operation.sourceSessionId)
        ) {
          throw new Error(
            'The source session is running. Wait for it to finish before continuing native fork creation.',
          )
        }
        // Continue is admitted under the child first. Transfer ownership only after both gates pass.
        this.core.nativeForks.delete(sourceSessionId)
        owner.sourceSessionId = operation.sourceSessionId
        this.core.nativeForks.set(owner.sourceSessionId, owner)
        this.publishMetadataIfExists(operation.sourceSessionId)
      }
      if (input.action === 'check') {
        await this.checkForkSide(owner, input.agentId)
      } else {
        continued = true
        owner.completion = this.runForkSide(owner, input.agentId, input.action).finally(() => {
          this.releaseFork(owner)
          this.publishMetadataIfExists(input.sessionId)
          if (owner.sourceSessionId !== input.sessionId) {
            this.publishMetadataIfExists(owner.sourceSessionId)
          }
        })
      }
      return {
        ok: true,
        value: {
          kind: 'state',
          operation: this.core.conversations.forkOperation(input.sessionId)!,
        },
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: safeNativePermissionText(
            error instanceof Error ? error.message : 'The fork could not be prepared.',
          ),
        },
      }
    } finally {
      creating?.resolve()
      if (!continued) {
        this.releaseFork(owner)
        this.publishMetadataIfExists(sourceSessionId)
      }
    }
  }

  private async evaluateWorktreeForkAvailability(
    prepared: PreparedSession,
    selection: ForkSelection,
    signal: AbortSignal,
  ): Promise<WorktreeForkAvailability> {
    const { session, projectDirectory } = prepared
    const { workspaceChanges: changes, sessionWorktrees: manager } = this.core
    const project = this.core.projects.find(session.projectId)
    const activeWorktreeCount = manager?.countActiveProjectWorktrees(session.projectId) ?? 0
    const unavailable = (
      unavailableReason: WorktreeForkUnavailableReason,
    ): WorktreeForkAvailability => ({
      available: false,
      unavailableReason,
      checkpointId: null,
      activeWorktreeCount,
    })
    if (project?.kind !== 'git') return unavailable('non_git')
    if (session.worktree) return unavailable('source_in_worktree')
    // selectForkSource already fences visibility, completion and the last steered segment.
    const run = selection.runs[selection.leadAgentId]
    if (!run || run.id !== selection.selectedRunId) return unavailable('no_code_changes')
    const set = changes?.summary(run.id)
    if (!set || !set.fileCount || set.state === 'undone') return unavailable('no_code_changes')
    if (
      set.state === 'recording' ||
      set.state === 'recovery_required' ||
      run.nativeEffectsState === 'unknown'
    )
      return unavailable('snapshot_incomplete')
    const cp = set.postCheckpointId && changes?.findCheckpoint(session.id, set.postCheckpointId)
    if (
      !manager ||
      !cp ||
      cp.kind !== 'turn_settled' ||
      cp.runId !== run.id ||
      cp.sessionId !== session.id ||
      cp.projectId !== project.id ||
      (cp.workspaceGeneration ?? 0) !== (session.workspaceGeneration ?? 0)
    )
      return unavailable('snapshot_expired')
    const deadline = createDeadlineController(5_000, signal)
    try {
      const root = await verifyGitWorktreeRoot(projectDirectory, deadline.signal, {
        allowSubdirectory: true,
        requireCanonicalMatch: true,
      })
      if (
        root.rootDevice !== cp.rootDevice ||
        root.rootInode !== cp.rootInode ||
        !(await verifyCheckpointRef(
          root.topLevel,
          cp.refName,
          cp.treeOid,
          deadline.signal,
          cp.commitOid,
        ))
      )
        return unavailable('snapshot_expired')
      if (cp.incomplete || cp.skippedPaths.length) return unavailable('snapshot_incomplete')
      if (!(await checkpointBaseCommitExists(root, cp, deadline.signal)))
        return unavailable('base_commit_unavailable')
      return { available: true, unavailableReason: null, checkpointId: cp.id, activeWorktreeCount }
    } catch {
      signal.throwIfAborted()
      return unavailable('snapshot_expired')
    } finally {
      deadline.dispose()
    }
  }

  private async commitWorktreeFork(
    prepared: PreparedSession,
    selection: ForkSelection,
    signal: AbortSignal,
    commit: (options: ForkOptions) => SessionForkOperation,
  ) {
    const { workspaceChanges: changes, sessionWorktrees: manager } = this.core
    const availability = await this.evaluateWorktreeForkAvailability(prepared, selection, signal)
    const { checkpointId } = availability
    if (!changes || !manager || !availability.available || !checkpointId)
      throw new Error('The selected reply no longer has a usable worktree checkpoint.')
    const { id: sourceSessionId, projectId } = prepared.session
    return changes.withProtectedCheckpoint(
      sourceSessionId,
      checkpointId,
      async () => {
        const checkpoint = changes.findCheckpoint(sourceSessionId, checkpointId)
        if (!checkpoint) throw new Error('The selected checkpoint is no longer available.')
        const childSessionId = randomUUID()
        const worktree = await manager.prepareCheckpointWorktree({
          projectId,
          sourceSessionId,
          childSessionId,
          checkpoint,
          signal,
        })
        let discardBaseline: (() => Promise<void>) | undefined
        try {
          const staged = await changes.stageCheckpointForkBaseline({
            sessionId: childSessionId,
            projectId,
            scopeRoot: worktree.scopeRoot,
            checkpoint,
            signal,
          })
          discardBaseline = staged.cleanup
          signal.throwIfAborted()
          return commit({
            mode: 'worktree',
            sessionId: childSessionId,
            workspaceGeneration: (prepared.session.workspaceGeneration ?? 0) + 1,
            checkpointId: checkpoint.id,
            sourceWorkspaceRoot: prepared.projectDirectory,
            targetWorkspaceRoot: worktree.scopeRoot,
            branchName: worktree.branchName,
            afterCommitInTx: () => {
              worktree.activate()
              staged.save()
            },
          })
        } catch (error) {
          if (!this.core.sessions.find(childSessionId)) {
            await discardBaseline?.().catch(() => undefined)
            await worktree.rollback().catch(() => undefined)
          }
          throw error
        }
      },
      signal,
    )
  }

  async restoreAndForkCheckpoint(
    rawInput: SessionCheckpointRestoreAndForkInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    const input = sessionCheckpointRestoreAndForkInputSchema.parse(rawInput)
    if (!this.core.workspaceChanges) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Session Checkpoints are unavailable.' },
      }
    }
    if (this.core.conversations.archives.blocksSession(input.sessionId, false)) {
      return this.core.archiveBusy()
    }
    const sourceSession = this.core.sessions.find(input.sessionId)
    if (!sourceSession || sourceSession.status === 'archived') {
      return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
    }
    if (sourceSession.parentSessionId) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Side chats cannot be forked.' },
      }
    }
    const existingFork = this.core.conversations.forkOperationById(input.operationId)
    if (existingFork) {
      if (
        existingFork.operation.sourceSessionId !== input.sessionId ||
        existingFork.operation.sourceMessageId !== input.messageId
      ) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'This fork operation belongs to another message.' },
        }
      }
      const receipt = this.core.conversations.forkRestoreReceipt(
        existingFork.sessionId,
        input.operationId,
      )
      if (!receipt) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This fork operation was created without a checkpoint restore.',
          },
        }
      }
      if (receipt.checkpointId !== input.checkpointId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This restore-and-fork operation belongs to another checkpoint.',
          },
        }
      }
      const checkpoint = this.core.workspaceChanges.findCheckpoint(
        input.sessionId,
        input.checkpointId,
      )
      if (!checkpoint) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'The target Session Checkpoint does not exist.' },
        }
      }
      const protectiveRecord = receipt.protectiveCheckpointId
        ? this.core.workspaceChanges.findCheckpoint(input.sessionId, receipt.protectiveCheckpointId)
        : undefined
      return {
        ok: true,
        value: sessionCheckpointRestoreAndForkResultSchema.parse({
          restoreResult: {
            restoredCheckpoint: toPublicSessionCheckpoint(checkpoint),
            protectiveCheckpoint: protectiveRecord
              ? toPublicSessionCheckpoint(protectiveRecord)
              : null,
            appliedFileCount: receipt.appliedFileCount,
            nativeContextPolicy: 'workspace_files_only',
            notice: CHECKPOINT_RESTORE_NOTICE,
          },
          fork: {
            status: 'created',
            change: this.core.sessions.change(existingFork.sessionId),
            operation: existingFork.operation,
          },
        }),
      }
    }
    const cleanup = this.core.recovery.preemptNativeChecks(input.sessionId, 'silent')
    const drained = !cleanup || (await cleanup)
    this.core.recovery.preemptSilentNativeChecksForCapacity()
    if (
      !drained ||
      this.core.disposed ||
      this.core.gate.nativeQuitSealed() ||
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS ||
      this.core.gate.hasForkConflict(input.sessionId, { includeBackground: true })
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Wait for this session and its native tasks to finish before restoring and forking.',
        },
      }
    }
    const owner: {
      sourceSessionId: string
      sessionId?: string
      operationId?: string
      controller: AbortController
      completion?: Promise<void>
      activeAdapters?: Set<AgentAdapter>
    } = {
      sourceSessionId: input.sessionId,
      controller: new AbortController(),
    }
    this.core.nativeForks.set(input.sessionId, owner)
    this.core.publish(this.core.conversations.metadataPatch(input.sessionId))
    let continued = false
    try {
      // Phase 1 (strictly read-only): Verify checkpoint->reply link, sourceRevision, and native boundaries BEFORE touching disk.
      const checkpoint = this.core.workspaceChanges.findCheckpoint(
        input.sessionId,
        input.checkpointId,
      )
      if (!checkpoint) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'The target Session Checkpoint does not exist.' },
        }
      }
      const prepared = await this.core.prepareSession(input.sessionId, owner.controller.signal)
      if (!prepared.ok) return prepared
      const session = prepared.value.session
      if ((checkpoint.workspaceGeneration ?? 0) !== (session.workspaceGeneration ?? 0))
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Cannot restore and fork a checkpoint from a previous workspace.',
          },
        }
      if (session.worktree) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message:
              'Restore and fork is not supported for isolated worktree Sessions yet. Use Restore without forking instead.',
          },
        }
      }
      if (
        this.core.conversations.sessionHasNativeWork(input.sessionId) ||
        this.core.conversations.forkOperation(input.sessionId)?.ready === false
      ) {
        throw new Error('Native tasks from the source session have not been confirmed finished.')
      }
      const context = this.core.conversations.evaluateCheckpointRestoreContext({
        sessionId: input.sessionId,
        checkpoint,
        settings: session.settings,
        settingsRevision: session.settingsRevision,
      })
      if (!context.forkEligibility.eligible) {
        throw new Error(
          context.forkEligibility.reason ?? 'This checkpoint is not eligible for forking.',
        )
      }
      if (context.forkEligibility.targetMessageId !== input.messageId) {
        throw new Error('The selected fork message does not match this checkpoint.')
      }
      const selection = this.core.conversations.selectForkSource(
        input.sessionId,
        input.messageId,
        session.settings,
        session.settingsRevision,
      )
      if (
        selection.prepared.sourceRevision !== input.sourceRevision ||
        selection.prepared.messageRevision !== input.messageRevision ||
        selection.prepared.settingsRevision !== input.settingsRevision
      ) {
        throw new Error(
          'The source conversation or settings changed. Review the restore confirmation again.',
        )
      }
      const forkSides: readonly RuntimeAgentId[] = [selection.leadAgentId]
      for (const agentId of forkSides) {
        const mode =
          session.settings.lead.permissionMode ??
          defaultLeadPermissionMode(session.settings.lead.agentId)
        if (mode === 'full' && !input.confirmedFullAccessAgents.includes(agentId)) {
          throw new Error(
            `Full access for the new ${agentId} session must be explicitly confirmed.`,
          )
        }
      }
      const boundaries = await this.prepareForkBoundaries(
        owner,
        input.sessionId,
        prepared.value,
        selection,
        forkSides,
      )
      if (this.core.disposed || owner.controller.signal.aborted) {
        throw new Error('Restore and fork preparation was cancelled.')
      }
      if (
        this.core.gate.hasForkConflict(input.sessionId, {
          includeBackground: true,
          ignoreFork: owner,
        }) ||
        this.core.conversations.sessionHasNativeWork(input.sessionId)
      ) {
        throw new Error('The source session started native work. No files were changed.')
      }

      // Phase 2 + Phase 3 under ONE continuous project lock:
      // - Phase 2 restores disk, saves protective_restore, writes Layer 1 journal, and atomically invalidates accepted code_review.
      // - Phase 3 commits the Fork before releasing the project lock (zero lock gap, zero self-collision, never swallows restoreResult).
      const beforeRestoreJournalSeq = this.core.conversations.latestJournalSequence(input.sessionId)
      let invalidatedRunIds: string[] = []
      let forkOutcome:
        | {
            status: 'created'
            change: ReturnType<ConversationRuntimeCore['sessions']['change']>
            operation: ReturnType<ConversationRuntimeCore['conversations']['commitFork']>
          }
        | {
            status: 'failed'
            error: { code: 'CONFLICT'; message: string }
          }
        | undefined
      const restoreResult = await this.core.workspaceChanges.restoreCheckpoint(
        {
          sessionId: input.sessionId,
          checkpointId: input.checkpointId,
          ...(input.expectedLiveTreeOid !== undefined
            ? { expectedLiveTreeOid: input.expectedLiveTreeOid }
            : {}),
        },
        (projectId, canonicalRoot) =>
          this.core.gate.workspaceRootHasNativeWork(projectId, canonicalRoot, owner),
        {
          ...(options?.remoteRestricted ? { remoteRestricted: true } : {}),
          onCommittedInTransaction: (_transaction, outcome) => {
            if (outcome.appliedFileCount > 0) {
              invalidatedRunIds = this.core.conversations.invalidateAcceptedCodeReviewInTx(
                input.sessionId,
                'restore',
              )
            }
          },
          afterCommitLocked: (committedRestore) => {
            const restoreJournalSeq = this.core.conversations.findCheckpointRestoreJournalSequence(
              input.sessionId,
              input.checkpointId,
              beforeRestoreJournalSeq,
            )
            try {
              if (this.core.disposed || owner.controller.signal.aborted) {
                throw new Error('Restore completed, but forking was cancelled.')
              }
              if (
                this.core.gate.hasForkConflict(input.sessionId, {
                  includeBackground: true,
                  afterLockedRestore: true,
                  ignoreFork: owner,
                }) ||
                this.core.conversations.sessionHasNativeWork(input.sessionId)
              ) {
                throw new Error(
                  'The source session started native work before the fork was created.',
                )
              }
              const operation = this.core.conversations.commitFork(
                input.operationId,
                selection,
                boundaries,
                input.confirmedFullAccessAgents,
                {
                  mode: 'restore',
                  ...(restoreJournalSeq !== undefined
                    ? { excludeJournalSequence: restoreJournalSeq }
                    : {}),
                  restoreReceipt: {
                    checkpointId: input.checkpointId,
                    appliedFileCount: committedRestore.appliedFileCount,
                    protectiveCheckpointId: committedRestore.protectiveCheckpoint?.id ?? null,
                  },
                },
              )
              owner.sessionId = operation.sessionId
              owner.operationId = operation.id
              const change = this.core.sessions.change(operation.sessionId)
              try {
                this.core.publishSessionCatalogPush({
                  kind: 'session-change',
                  change,
                  created: true,
                })
              } catch {
                /* Cosmetic catalog push cannot fail a committed fork. */
              }
              forkOutcome = { status: 'created', change, operation }
              if (committedRestore.appliedFileCount > 0 || invalidatedRunIds.length > 0) {
                try {
                  const patch = this.core.conversations.recordWorkspaceRestoreOutcome({
                    sessionId: input.sessionId,
                    targetCheckpointId: committedRestore.restoredCheckpoint.id,
                    protectiveCheckpointId: committedRestore.protectiveCheckpoint?.id ?? null,
                    appliedFileCount: committedRestore.appliedFileCount,
                    forkedSessionId: operation.sessionId,
                    extraInvalidatedRunIds: invalidatedRunIds,
                  })
                  if (patch) this.core.publish(patch)
                } catch {
                  /* Never hide a committed restore and fork behind a divider write failure. */
                }
              }
            } catch (forkError) {
              if (committedRestore.appliedFileCount > 0 || invalidatedRunIds.length > 0) {
                try {
                  const patch = this.core.conversations.recordWorkspaceRestoreOutcome({
                    sessionId: input.sessionId,
                    targetCheckpointId: committedRestore.restoredCheckpoint.id,
                    protectiveCheckpointId: committedRestore.protectiveCheckpoint?.id ?? null,
                    appliedFileCount: committedRestore.appliedFileCount,
                    extraInvalidatedRunIds: invalidatedRunIds,
                  })
                  if (patch) this.core.publish(patch)
                } catch {
                  /* Never swallow restoreResult after Phase 2 already mutated workspace files. */
                }
              }
              forkOutcome = {
                status: 'failed',
                error: {
                  code: 'CONFLICT',
                  message: safeNativePermissionText(
                    forkError instanceof Error
                      ? forkError.message
                      : 'Files were restored, but the forked session could not be created.',
                  ),
                },
              }
            }
          },
        },
      )

      const resolvedFork = forkOutcome ?? {
        status: 'failed' as const,
        error: {
          code: 'CONFLICT' as const,
          message: 'Files were restored, but the forked session could not be created.',
        },
      }
      if (resolvedFork.status === 'created') {
        continued = true
        this.launchForkSides(owner, input.sessionId, forkSides)
      }
      return {
        ok: true,
        value: sessionCheckpointRestoreAndForkResultSchema.parse({
          restoreResult,
          fork: resolvedFork,
        }),
      }
    } catch (error) {
      return this.core.sendFailure(error)
    } finally {
      if (!continued) {
        this.releaseFork(owner)
        this.publishMetadataIfExists(input.sessionId)
      }
    }
  }

  private async prepareForkBoundaries(
    owner: { controller: AbortController; activeAdapters?: Set<AgentAdapter> },
    sourceSessionId: string,
    prepared: PreparedSession,
    selection: ReturnType<ConversationRuntimeCore['conversations']['selectForkSource']>,
    forkSides: readonly RuntimeAgentId[],
  ): Promise<Partial<Record<RuntimeAgentId, AgentNativeForkBoundary>>> {
    const boundaries: Partial<Record<RuntimeAgentId, AgentNativeForkBoundary>> = {}
    const inspected = await Promise.allSettled(
      forkSides.map(async (agentId) => {
        const run = selection.runs[agentId]
        if (!run) throw new Error('The selected Fork boundary is missing its native Agent run.')
        let releaseAdapter: (() => void) | undefined
        const adapter = await this.core.adapterFor(
          sourceSessionId,
          agentId,
          prepared.executablePaths[agentId],
          owner.controller.signal,
          prepared.projectDirectory,
          (acquired) => {
            releaseAdapter = this.holdForkAdapter(owner, acquired)
          },
        )
        try {
          if (!adapter.prepareNativeFork)
            throw new Error(`${agentId} does not support native forking.`)
          const response = this.core.conversations.forkResponse(run.id, selection.prepared.sequence)
          boundaries[agentId] = await adapter.prepareNativeFork(
            {
              cwd: prepared.projectDirectory,
              nativeSessionId: run.nativeSessionId!,
              nativeTurnId: run.nativeTurnId!,
              nativeInputIds: this.core.conversations.nativeInputIdsForRun(run.id),
              runId: run.id,
              bindingGeneration: run.bindingGeneration,
              throughSequence: response.sequence,
              deliveryCursor: response.deliveryCursor,
              responseHash: response.responseHash,
            },
            owner.controller.signal,
          )
        } finally {
          releaseAdapter?.()
        }
      }),
    )
    for (const result of inspected) if (result.status === 'rejected') throw result.reason
    return boundaries
  }

  private releaseFork(owner: ActiveNativeFork): void {
    const owned = this.core.nativeForks.get(owner.sourceSessionId) === owner
    if (owned) this.core.nativeForks.delete(owner.sourceSessionId)
    owner.controller.abort()
    if (owned) this.core.recovery.scheduleDrainPendingSilentChecks()
  }

  private launchForkSides(
    owner: ActiveNativeFork,
    sourceSessionId: string,
    forkSides: readonly RuntimeAgentId[],
  ): void {
    owner.completion = Promise.allSettled(
      forkSides.map((agentId) => this.runForkSide(owner, agentId, 'continue')),
    )
      .then(() => undefined)
      .finally(() => {
        this.releaseFork(owner)
        this.publishMetadataIfExists(sourceSessionId)
      })
  }

  private publishMetadataIfExists(sessionId: string): void {
    if (!this.core.disposed && this.core.sessions.find(sessionId)) {
      this.core.publish(this.core.conversations.metadataPatch(sessionId))
    }
  }

  private async forkAdapter(owner: ActiveNativeFork, agentId: RuntimeAgentId) {
    const prepared = await this.core.prepareSession(owner.sessionId!, owner.controller.signal, [
      agentId,
    ])
    if (!prepared.ok) throw new Error(prepared.error.message)
    const { session, projectDirectory } = prepared.value
    const facts = this.core.conversations.forkOperationById(owner.operationId!)
    if (
      !facts ||
      facts.sessionId !== session.id ||
      facts.workspaceGeneration !== (session.workspaceGeneration ?? 0)
    )
      throw new Error('The native Fork workspace binding changed.')
    let sourceCwd: string
    if (facts.workspaceMode === 'worktree') {
      if (
        !session.worktree ||
        !facts.sourceWorkspaceRoot ||
        !facts.targetWorkspaceRoot ||
        !facts.checkpointId ||
        facts.targetWorkspaceRoot !== projectDirectory ||
        session.worktree.canonicalPath !== projectDirectory ||
        facts.sourceWorkspaceRoot === projectDirectory
      )
        throw new Error('The isolated native Fork workspace could not be verified.')
      sourceCwd = facts.sourceWorkspaceRoot
    } else {
      if (facts.workspaceMode !== 'main' || session.worktree)
        throw new Error('The main Fork workspace binding changed.')
      sourceCwd = projectDirectory
    }
    let releaseAdapter: (() => void) | undefined
    const path = prepared.value.executablePaths[agentId]
    const key = adapterKeyForSlot(owner.sessionId!, agentId)
    const cached = this.core.adapters.get(key)?.adapter
    const reserve = agentId === 'agy' && !(cached && owner.activeAdapters?.has(cached))
    const slot = reserve
      ? this.core.tryReserveAdapterSlot(key, {
          agyExecutable: path,
        })
      : undefined
    if (reserve && !slot) throw new Error('Antigravity fork capacity is occupied.')
    try {
      const adapter = await this.core.adapterFor(
        owner.sessionId!,
        agentId,
        path,
        owner.controller.signal,
        prepared.value.projectDirectory,
        (acquired) => {
          releaseAdapter = this.holdForkAdapter(owner, acquired)
        },
        undefined,
        slot,
      )
      return {
        adapter,
        prepared: { ...prepared.value, sourceCwd },
        releaseAdapter: releaseAdapter ?? (() => undefined),
      }
    } catch (error) {
      releaseAdapter?.()
      throw error
    } finally {
      slot?.release()
    }
  }

  private holdForkAdapter(
    owner: { activeAdapters?: Set<AgentAdapter> },
    adapter: AgentAdapter,
  ): () => void {
    owner.activeAdapters ??= new Set()
    const alreadyHeld = owner.activeAdapters.has(adapter)
    owner.activeAdapters.add(adapter)
    this.core.archiveAndQuit.nativeMetadataChanged()
    return () => {
      if (!alreadyHeld) owner.activeAdapters?.delete(adapter)
      this.core.archiveAndQuit.nativeMetadataChanged()
    }
  }

  private forkAdapterInput(
    owner: ActiveNativeFork,
    agentId: RuntimeAgentId,
    prepared: PreparedSession & { sourceCwd: string },
    phase: 'fork' | 'initialize',
  ): AgentNativeForkInput {
    const sessionId = owner.sessionId!,
      operationId = owner.operationId!
    const intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
    const settingsRevision = prepared.session.settingsRevision
    const current = (): boolean => {
      if (
        this.core.disposed ||
        owner.controller.signal.aborted ||
        this.core.nativeForks.get(owner.sourceSessionId) !== owner
      )
        return false
      const session = this.core.sessions.find(sessionId)
      return (
        session?.settingsRevision === settingsRevision &&
        session.status !== 'archived' &&
        session.worktree?.id === prepared.session.worktree?.id &&
        session.workspaceGeneration === prepared.session.workspaceGeneration &&
        this.core.conversations.forkOperation(sessionId)?.id === operationId
      )
    }
    let dispatchedExecutor: string | undefined
    const actor = () => ({
      id: operationId,
      sessionId,
      agentId,
      bindingGeneration: 1,
      executorId:
        this.core.conversations.forkIntent(sessionId, operationId, agentId).executorId ?? undefined,
      valid: current,
    })
    const roleConfig = resolveSessionRoleConfig(
      prepared.session.settings,
      agentId,
      agentId === prepared.session.settings.lead.agentId ? LEAD_ROLE_ID : undefined,
    )
    return {
      operationId,
      sessionId,
      cwd: prepared.projectDirectory,
      sourceCwd: prepared.sourceCwd,
      model: roleConfig.model,
      effort: roleConfig.effort,
      permissionMode: roleConfig.roleCapability === 'read_only' ? 'ask' : roleConfig.permissionMode,
      ...(roleConfig.roleCapability === 'read_only' ? { readOnly: true } : {}),
      ...(roleConfig.roleId === LEAD_ROLE_ID
        ? { leadInstructions: roleConfig.instructions.trim() }
        : {}),
      source: intent.source,
      lastDispatchedPhase: intent.phase,
      ...(intent.nativeSessionId && !(phase === 'fork' && intent.candidateMissing)
        ? { nativeSessionId: intent.nativeSessionId }
        : {}),
      ...(intent.witness && !(phase === 'fork' && intent.candidateMissing)
        ? { witness: intent.witness }
        : {}),
      onDispatched: async (executorId) => {
        const recordDispatched = async (): Promise<void> => {
          if (!current())
            throw new Error('The fork settings or operation changed before native dispatch.')
          this.core.workspaceChanges?.cancelUndoForNativeSession(sessionId)
          dispatchedExecutor = executorId
          this.core.publish(
            this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
              executorId,
              settingsRevision,
              phase,
              dispatched: true,
              state: phase === 'fork' ? 'forking' : 'initializing',
              nativeWorkState: 'pending',
              reason: null,
            }),
          )
        }
        if (this.core.workspaceChanges) {
          await this.core.workspaceChanges.runWithCheckoutLock(
            sessionId,
            owner.controller.signal,
            recordDispatched,
          )
        } else {
          await recordDispatched()
        }
      },
      onCandidate: async (nativeSessionId, witness) => {
        if (!current()) throw new Error('The fork candidate owner changed.')
        const saved = this.core.conversations.forkIntent(sessionId, operationId, agentId)
        if (
          dispatchedExecutor &&
          (saved.executorId !== dispatchedExecutor || saved.phase !== phase)
        )
          throw new Error('A late native candidate does not own this dispatch.')
        if (
          saved.nativeSessionId &&
          saved.nativeSessionId !== nativeSessionId &&
          !saved.candidateMissing
        )
          throw new Error('A different native candidate cannot replace this fork.')
        this.core.publish(
          this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
            nativeSessionId,
            ...(witness ? { witnessJson: JSON.stringify(witness) } : {}),
            ...(phase === 'fork' ? { state: 'forking' as const, candidateVerified: false } : {}),
            candidateMissing: false,
          }),
        )
      },
      reportNativeWork: (report) => {
        const saved = this.core.conversations.forkIntent(sessionId, operationId, agentId)
        if (saved.executorId !== report.executorId) return
        this.core.publish(
          this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
            nativeWorkState: report.state,
          }),
        )
      },
      ...(roleConfig.permissionMode === 'full' ||
      prepared.session.settings.lead.permissionMode === 'full'
        ? {}
        : {
            requestPermission: (request, signal) =>
              this.core.interactions.requestNativePermission(actor(), request, signal),
          }),
      requestUserInput: (request, signal) =>
        this.core.interactions.requestNativeUserInput(actor(), request, signal),
    }
  }

  private async checkForkSide(owner: ActiveNativeFork, agentId: RuntimeAgentId): Promise<void> {
    const sessionId = owner.sessionId!,
      operationId = owner.operationId!
    const intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
    const alreadyReady = intent.state === 'ready'
    if (alreadyReady && this.core.conversations.latestAgentRun(sessionId, agentId)) return
    if (!intent.dispatched) return // Explicit Continue is the only creation path.
    if (!intent.nativeSessionId) {
      this.core.publish(
        this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
          state: 'unconfirmed',
          reason:
            'Native fork may have been created, but its identity was not acknowledged. It will not be created again.',
        }),
      )
      return
    }
    const { adapter, prepared, releaseAdapter } = await this.forkAdapter(owner, agentId)
    try {
      if (!adapter.inspectNativeFork)
        throw new Error('The native runtime does not support pure fork inspection.')
      const probe = this.forkAdapterInput(owner, agentId, prepared, 'initialize')
      // Later ordinary settings apply to the next task. Inspect the actual completed setup receipt.
      if (alreadyReady && intent.witness) {
        probe.model = intent.witness.model
        probe.effort = intent.witness.effort
        probe.permissionMode = intent.witness.permissionMode
      }
      const result = await adapter.inspectNativeFork(probe, owner.controller.signal)
      if (result.kind === 'verified') {
        if (alreadyReady && result.ready) {
          this.core.publish(this.core.conversations.metadataPatch(sessionId))
          this.core.interactions.scheduleNativeTitleSync(sessionId)
          return
        }
        const saved = this.core.conversations.forkIntent(sessionId, operationId, agentId)
        const maySettle = result.workSettled || saved.nativeWorkState === 'settled'
        this.core.publish(
          this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
            nativeSessionId: result.result.nativeSessionId,
            witnessJson: JSON.stringify(result.result.witness),
            candidateVerified: true,
            candidateMissing: false,
            ...(maySettle ? { nativeWorkState: 'settled' as const } : {}),
            state: result.ready
              ? 'unconfirmed'
              : saved.phase === 'initialize' && !maySettle
                ? 'unconfirmed'
                : 'error',
            reason: result.ready
              ? null
              : maySettle
                ? 'Native fork verified. Continue initialization to make it ready.'
                : 'Native fork verified, but previous startup work has not been confirmed finished.',
          }),
        )
        if (result.ready) {
          this.core.publish(
            this.core.conversations.completeForkSide(
              sessionId,
              operationId,
              agentId,
              result.result.nativeSessionId,
              result.result.witness,
            ),
          )
          this.core.interactions.scheduleNativeTitleSync(sessionId)
        }
      } else
        this.core.publish(
          this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
            state: result.kind === 'missing' ? 'error' : 'unconfirmed',
            candidateVerified: false,
            candidateMissing: result.kind === 'missing',
            reason: safeNativePermissionText(result.reason).slice(0, 1024),
          }),
        )
    } finally {
      releaseAdapter()
    }
  }

  private async runForkSide(
    owner: ActiveNativeFork,
    agentId: RuntimeAgentId,
    action: 'continue' | 'initialize',
  ): Promise<void> {
    const sessionId = owner.sessionId!,
      operationId = owner.operationId!
    let releaseAdapter: (() => void) | undefined
    try {
      let intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
      if (intent.state === 'ready') return
      this.core.publish(
        this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
          state: action === 'continue' ? 'forking' : 'initializing',
          reason: null,
        }),
      )
      const {
        adapter,
        prepared,
        releaseAdapter: holdRelease,
      } = await this.forkAdapter(owner, agentId)
      releaseAdapter = holdRelease
      if (!adapter.forkNativeContext || !adapter.initializeNativeFork || !adapter.inspectNativeFork)
        throw new Error(`${agentId} cannot perform and verify a true native fork.`)
      if (action === 'continue') {
        if (intent.candidateMissing) {
          await this.checkForkSide(owner, agentId)
          intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
          if (intent.state === 'ready') return
        }
        if (intent.dispatched && !intent.candidateMissing)
          throw new Error(
            'Check the original native candidate before continuing. A possibly delivered fork will not be repeated.',
          )
        const operation = this.core.conversations.forkOperation(sessionId)!
        if (
          this.core.gate.hasForkConflict(operation.sourceSessionId, {
            includeBackground: true,
            ignoreFork: owner,
          }) ||
          this.core.conversations.sessionHasNativeWork(operation.sourceSessionId)
        )
          throw new Error(
            'The source session is running. Wait for it to finish before continuing native fork creation.',
          )
        const result = await adapter.forkNativeContext(
          this.forkAdapterInput(owner, agentId, prepared, 'fork'),
          owner.controller.signal,
        )
        this.core.publish(
          this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
            nativeSessionId: result.nativeSessionId,
            witnessJson: JSON.stringify(result.witness),
            candidateVerified: true,
            candidateMissing: false,
          }),
        )
        intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
      } else {
        await this.checkForkSide(owner, agentId)
        intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
        if (intent.state === 'ready') return
      }
      if (
        !intent.candidateVerified ||
        !intent.nativeSessionId ||
        !intent.witness ||
        intent.nativeWorkState !== 'settled'
      )
        throw new Error(
          'The original native candidate or its previous work is not yet confirmed. No new initialization was started.',
        )
      const result = await adapter.initializeNativeFork(
        this.forkAdapterInput(owner, agentId, prepared, 'initialize'),
        owner.controller.signal,
      )
      if (
        this.core.sessions.find(sessionId)?.settingsRevision !== prepared.session.settingsRevision
      )
        throw new Error(
          'Session settings changed during native initialization. Check this candidate again.',
        )
      this.core.publish(
        this.core.conversations.completeForkSide(
          sessionId,
          operationId,
          agentId,
          result.nativeSessionId,
          result.witness,
        ),
      )
      this.core.interactions.scheduleNativeTitleSync(sessionId)
    } catch (error) {
      const intent = this.core.conversations.forkIntent(sessionId, operationId, agentId)
      this.core.publish(
        this.core.conversations.updateForkIntent(sessionId, operationId, agentId, {
          state: intent.dispatched && !intent.nativeSessionId ? 'unconfirmed' : 'error',
          reason: safeNativePermissionText(
            error instanceof Error ? error.message : 'Native fork could not be confirmed.',
          ).slice(0, 1024),
        }),
      )
    } finally {
      releaseAdapter?.()
    }
  }

  /** One physical compiler, bounded waiting identities, durable derived pages and no retained AST. */
}
