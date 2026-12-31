import { createHash, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, sep } from 'node:path'

import type {
  ConversationSendInput,
  PersistedSkillInvocation,
  FrozenUniversalSkillInvocation,
  RpcResult,
  RuntimeAgentId,
  SkillBinding,
  SkillCatalogPage,
  SkillCatalogRead,
  SkillDocument,
  SkillDocumentRead,
  ListUniversalSkillsInput,
  ReadUniversalSkillPreviewInput,
  SetUniversalSkillEnabledInput,
  ApproveUniversalSkillInput,
  DeleteUniversalSkillInput,
  CreateBlankUniversalSkillInput,
  InspectRemoteSkillUrlInput,
  InspectLocalSkillDirectoryInput,
  ReadSkillImportReviewFileInput,
  InstallReviewedSkillInput,
  DiscardSkillImportReviewInput,
  UniversalSkillScope,
  UniversalSkillRef,
  UniversalSkill,
  UniversalSkillDocument,
} from '@pact/contracts'
import type {
  ReadSkillChangeProposalInput,
  ResolveSkillChangeProposalInput,
  SkillChangeProposalDetail,
} from '@pact/contracts'

import {
  agentDisplayName,
  isRemoteSensitivePath,
  isUncOrDevicePath,
  hasWindowsReservedDeviceSegment,
  listUniversalSkillsResultSchema,
  type ListUniversalSkillsResult,
  persistedSkillInvocationSchema,
  SKILL_PAGE_BYTES,
  SKILL_PAGE_ITEMS,
  skillArguments,
  skillCatalogPageSchema,
  skillDocumentSchema,
  universalSkillSchema,
  validateRemoteWorkspaceRelativePath,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { WorkspaceChangeError } from '../../workspace-changes/workspace-changes'
import { CLAUDE_FROZEN_SKILL_MESSAGE } from '../collaboration-prompt'
import { adapterKeyForSlot } from '../conversation-types'
import {
  MAX_AGENT_OPERATIONS,
  AGY_SKILL_DISCOVERY_OPERATION_MS,
  AGY_SKILL_DOCUMENT_OPERATION_MS,
} from '../conversation-types'
import { partitionSkillTokens, freezeUniversalSkills } from '../pact-skills/admission'
import {
  discoverUniversalSkills,
  type SkillWorkspace,
  type SkillReadOwner,
  type UniversalSkillCatalog,
  inspectSkill,
  resolveSkillRoot,
} from '../pact-skills/catalog'
import { readUniversalSkillDocument } from '../pact-skills/document-reader'
import { downloadRemoteSkill } from '../pact-skills/remote-import'
import {
  SkillFailure,
  SkillImports,
  createBlankSkill,
  deleteSkillDirectory,
  publishSkillDirectory,
} from '../pact-skills/skill-import'
import { createPactSkillTurn, type PactSkillTurn } from '../pact-skills/skill-mcp'
import {
  confirmProposal,
  proposalDetail,
  proposalSummary,
  requireProposal,
  reconcileProposal,
} from '../pact-skills/skill-proposals'

export function nativeSkillNames(
  { native, bare }: ReturnType<typeof partitionSkillTokens>,
  frozen: FrozenUniversalSkillInvocation | null | undefined,
  agentId?: RuntimeAgentId,
) {
  return [
    ...new Set(
      [
        ...bare.filter((token) => !frozen?.entries.some((entry) => entry.name === token.name)),
        ...native.filter((selection) => !agentId || selection.agentId === agentId),
      ].map((token) => token.name),
    ),
  ]
}

export interface SkillAccess {
  callerKey?: string | undefined
  remoteRestricted?: boolean | undefined
}
function documentCaller(options?: SkillAccess) {
  return options?.remoteRestricted ? (options.callerKey ?? 'remote:unknown') : 'local'
}
function isRemoteSkillDocumentPath(path: string): boolean {
  return (
    isAbsolute(path) &&
    !isUncOrDevicePath(path) &&
    !(process.platform === 'win32' && hasWindowsReservedDeviceSegment(path)) &&
    basename(path).toLowerCase() === 'skill.md' &&
    !isRemoteSensitivePath(path)
  )
}

type SkillTarget = { sessionId?: string | undefined; projectId?: string | undefined }

export type UniversalDiscovery = SkillReadOwner & { sessionId: string | undefined } & (
    | { reserved: true }
    | { reserved: false; key: string; promise: Promise<UniversalSkillCatalog>; readers: number }
  )

export type SkillProposalRead = SkillReadOwner & {
  sessionId: string
  key: string
  promise: Promise<SkillChangeProposalDetail>
  readers: number
}

// A logical abort cannot release a slot until its physical I/O finishes.
async function awaitSettlement(
  task: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const stop = Promise.withResolvers<boolean>()
  const abort = () => stop.resolve(false)
  const timer = setTimeout(abort, ms)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([
      task.then(
        () => true,
        () => true,
      ),
      stop.promise,
    ])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export class SkillsCoordinator {
  private replacement:
    | {
        callerKey: string
        requestId: string
        sessionId: string | undefined
        controller: AbortController
      }
    | undefined

  private readonly imports = new SkillImports()
  private readonly turns = new Set<PactSkillTurn>()
  private turnDiscovery: (SkillReadOwner & { sessionId: string }) | undefined
  private proposalReadWaiter: { sessionId: string; controller: AbortController } | undefined
  async dispose() {
    const discovery = this.turnDiscovery
    const document = this.core.skillDocumentOwner
    const proposalRead = this.core.skillProposalRead
    discovery?.controller.abort()
    document?.controller.abort()
    this.proposalReadWaiter?.controller.abort()
    proposalRead?.controller.abort()
    this.replacement?.controller.abort()
    const turns = [...this.turns]
    for (const turn of turns) turn.revoke()
    await Promise.all([
      discovery?.task,
      document?.task,
      proposalRead?.task,
      this.imports.dispose(),
      ...turns.map((turn) => turn.settled),
    ])
  }

  constructor(private readonly core: ConversationRuntimeCore) {}

  private availableTarget(input: SkillTarget) {
    const session = input.sessionId ? this.core.sessions.find(input.sessionId) : undefined
    const projectId = session?.projectId ?? input.projectId
    const project = projectId ? this.core.projects.find(projectId) : undefined
    if (
      !project ||
      project.archivedAt ||
      (input.projectId && input.projectId !== project.id) ||
      (input.sessionId && (!session || session.archivedAt || session.status === 'archived'))
    )
      return undefined
    return { session, project }
  }

  private skillWorkspace(scope: UniversalSkillScope | 'all', input: SkillTarget): SkillWorkspace {
    const storage = this.core.pactSkills
    if (!storage) throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Skill storage is unavailable.')
    if (scope === 'global' || (scope === 'all' && !input.sessionId && !input.projectId))
      return storage
    const target = this.availableTarget(input)
    if (!target) throw new SkillFailure('VALIDATION', 'Session or Project is unavailable.')
    const { session, project } = target
    const effectiveCwd = session
      ? this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      : project.directoryPath
    return {
      ...storage,
      project: {
        projectId: project.id,
        effectiveCwd,
        generation: session?.workspaceGeneration ?? 0,
        sessionId: session?.id,
      },
    }
  }

  private async result<T>(work: () => Promise<T>): Promise<RpcResult<T>> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    try {
      return { ok: true, value: await work() }
    } catch (error) {
      if (error instanceof SkillFailure)
        return { ok: false, error: { code: error.code, message: error.message } }
      if (error instanceof WorkspaceChangeError)
        return {
          ok: false,
          error: { code: error.code, message: 'The project is unavailable for Skill changes.' },
        }
      if (
        error instanceof Error &&
        (error.name === 'AbortError' ||
          error.message === 'Skill read cancelled or timed out.' ||
          error.message === 'Skill read timed out.')
      )
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Skill read cancelled or timed out.' },
        }
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'The Skill is unavailable, unsafe or invalid.' },
      }
    }
  }

  private async listCatalog(workspace: SkillWorkspace) {
    const key = JSON.stringify([workspace.globalSkillsDir, workspace.project])
    let active = this.core.universalDiscovery
    if (active && !active.reserved && active.controller.signal.aborted) {
      await awaitSettlement(active.task, 3000)
      if (this.core.disposed || this.core.gate.nativeQuitSealed())
        throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Skill discovery is unavailable.')
      active = this.core.universalDiscovery
    }
    if (active) {
      if (
        active.reserved ||
        active.controller.signal.aborted ||
        active.key !== key ||
        active.readers >= 4
      )
        throw new SkillFailure('WORKSPACE_BUSY', 'Skill discovery is busy.')
      active.readers++
      return active.promise
    }
    return discoverUniversalSkills(workspace, (owner, promise) => {
      this.core.universalDiscovery = {
        ...owner,
        sessionId: workspace.project?.sessionId,
        reserved: false,
        key,
        promise,
        readers: 1,
      }
      void owner.task.finally(() => {
        if (this.core.universalDiscovery?.controller === owner.controller)
          this.core.universalDiscovery = undefined
      })
    })
  }

  async prepareSkillTurn(input: {
    runId: string
    sessionId: string
    cwd: string
    canProposeSkillChange?: boolean
    pins: readonly UniversalSkillRef[]
    signal: AbortSignal
    isCurrent: () => boolean
    onLoaded: (skill: UniversalSkill) => Promise<void>
  }): Promise<PactSkillTurn | undefined> {
    if (!this.core.pactSkills || this.turns.size >= MAX_AGENT_OPERATIONS) return undefined
    const { sessionId, signal } = input
    const workspace = this.skillWorkspace('all', { sessionId })
    const isCurrent = () => {
      if (this.core.disposed || signal.aborted || !input.isCurrent()) return false
      try {
        const current = this.skillWorkspace('all', { sessionId }).project
        return (
          current?.effectiveCwd === input.cwd &&
          current.generation === workspace.project?.generation &&
          current.projectId === workspace.project?.projectId
        )
      } catch {
        return false
      }
    }
    if (!isCurrent()) return undefined
    // Turn admission owns its scan independently of Composer observers and UI cancellation.
    const deadline = performance.now() + 3000
    while (this.turnDiscovery) {
      const remaining = deadline - performance.now()
      // oxlint-disable-next-line no-await-in-loop -- Serialize physical scans within the admission deadline.
      if (remaining <= 0 || !(await awaitSettlement(this.turnDiscovery.task, remaining, signal))) {
        if (!isCurrent()) return undefined
        break
      }
      if (!isCurrent()) return undefined
    }
    const timeout = AbortSignal.timeout(3000)
    const admission = AbortSignal.any([signal, timeout])
    const listing = this.turnDiscovery
      ? Promise.resolve({ skills: [] })
      : discoverUniversalSkills(workspace, (owner) => {
          this.turnDiscovery = { ...owner, sessionId }
          const abort = () => owner.controller.abort()
          admission.addEventListener('abort', abort, { once: true })
          void owner.task.finally(() => {
            admission.removeEventListener('abort', abort)
            if (this.turnDiscovery?.controller === owner.controller) this.turnDiscovery = undefined
          })
        })
    const skills = await listing.then(
      (value) => value.skills,
      () => [],
    )
    if (!isCurrent() || this.turns.size >= MAX_AGENT_OPERATIONS) return undefined
    const turn = createPactSkillTurn({
      ...input,
      skills,
      workspace,
      isCurrent,
      ...(input.canProposeSkillChange
        ? {
            publishProposal: (summary) => this.publishProposals(sessionId, summary),
            proposalAllowed: () =>
              !this.core.gate.nativeQuitSealed() &&
              this.core.conversations.readRunTriggerOriginHopDepth(input.runId) === 0,
          }
        : {}),
    })
    this.turns.add(turn)
    void turn.settled.then(() => this.turns.delete(turn))
    return turn
  }

  listUniversalSkills(input: ListUniversalSkillsInput) {
    return this.result(async () => {
      const workspace = this.skillWorkspace(input.scope, input)
      const { skills } = await this.listCatalog(workspace)
      const generation = createHash('sha256').update(JSON.stringify(skills)).digest('hex')
      if (input.generation && input.generation !== generation)
        throw new SkillFailure('CONFLICT', 'Skill catalog changed. Search again.')
      const query = input.query?.trim().toLowerCase()
      const names = input.names && new Set(input.names)
      const filtered = skills.filter(
        (skill) =>
          (input.scope === 'all' || input.scope === skill.scope) &&
          (!names || names.has(skill.name)) &&
          (!query || (skill.name + ' ' + skill.description).toLowerCase().includes(query)),
      )
      const offset = input.offset ?? 0
      const page: ListUniversalSkillsResult = {
        skills: [],
        generation,
        totalCount: filtered.length,
        nextOffset: null,
      }
      let bytes = Buffer.byteLength(JSON.stringify(page))
      for (const entry of filtered.slice(offset, offset + SKILL_PAGE_ITEMS)) {
        bytes += Buffer.byteLength(JSON.stringify(entry)) + (page.skills.length ? 1 : 0)
        if (bytes > SKILL_PAGE_BYTES) break
        page.skills.push(entry)
      }
      const next = offset + page.skills.length
      if (next < filtered.length) page.nextOffset = next
      return listUniversalSkillsResultSchema.parse(page)
    })
  }

  // Keep only the newest request waiting for the previous physical read.
  private async withDocumentSlot<T>(
    input: SkillTarget & { requestId: string },
    callerKey: string,
    start: () => Promise<RpcResult<T>>,
  ): Promise<RpcResult<T>> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if ((input.sessionId || input.projectId) && !this.availableTarget(input))
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Session or Project is unavailable.' },
      }
    if (
      (this.replacement && this.replacement.callerKey !== callerKey) ||
      (this.core.skillDocumentOwner && this.core.skillDocumentOwner.callerKey !== callerKey)
    )
      return {
        ok: false,
        error: { code: 'WORKSPACE_BUSY', message: 'A Skill document is being read.' },
      }
    this.replacement?.controller.abort()
    const previous = this.core.skillDocumentOwner
    if (previous) {
      const controller = new AbortController()
      this.replacement = {
        callerKey,
        requestId: input.requestId,
        sessionId: input.sessionId,
        controller,
      }
      previous.controller.abort()
      try {
        const settled = await awaitSettlement(previous.task, 2500, controller.signal)
        if (!settled || controller.signal.aborted || this.core.skillDocumentOwner)
          return {
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: 'Skill document reading was cancelled or timed out.',
            },
          }
        if (this.core.disposed || this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
      } finally {
        if (this.replacement?.controller === controller) this.replacement = undefined
      }
    }
    return start()
  }

  readUniversalSkillPreview(
    input: ReadUniversalSkillPreviewInput,
    options?: SkillAccess,
  ): Promise<RpcResult<UniversalSkillDocument>> {
    return this.withDocumentSlot(input, documentCaller(options), () =>
      this.result(async () => {
        const workspace = this.skillWorkspace(input.scope, input)
        return readUniversalSkillDocument(workspace, input, input.activeFile, (owner) => {
          this.core.skillDocumentOwner = {
            callerKey: documentCaller(options),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            requestId: input.requestId,
            ...owner,
          }
          void owner.task.finally(() => {
            if (this.core.skillDocumentOwner?.controller === owner.controller)
              this.core.skillDocumentOwner = undefined
          })
        })
      }),
    )
  }

  private local<T>(
    options: SkillAccess | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<RpcResult<T>> {
    if (options?.remoteRestricted)
      return Promise.resolve({
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Skill management requires the local host.' },
      })
    return this.exclusiveSkillOperation(work)
  }

  private exclusiveSkillOperation<T>(
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<RpcResult<T>> {
    return this.result(async () => {
      const activeRead = this.core.skillProposalRead
      if (activeRead) {
        this.proposalReadWaiter?.controller.abort()
        activeRead.controller.abort()
        const settled = await awaitSettlement(activeRead.task, 3000)
        if (this.core.disposed || this.core.gate.nativeQuitSealed())
          throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Skill storage is closing.')
        if (!settled || this.core.skillProposalRead)
          throw new SkillFailure('WORKSPACE_BUSY', 'A Skill operation is still in progress.')
      }
      return this.imports.exclusive(work)
    })
  }

  private publishProposals(
    sessionId: string,
    summary?: import('@pact/contracts').SkillChangeProposalSummary,
  ) {
    const patch = this.core.conversations.createSkillProposalPatch(sessionId)
    if (summary && patch.skillChangeProposals) {
      patch.skillChangeProposals = patch.skillChangeProposals.map((row) =>
        row.id === summary.id && row.status === summary.status ? summary : row,
      )
    }
    this.core.publish(patch)
  }

  readSkillChangeProposal(input: ReadSkillChangeProposalInput) {
    return this.result(async () => {
      const key = JSON.stringify([input.sessionId, input.proposalId])
      let active = this.core.skillProposalRead
      if (active && !active.controller.signal.aborted && active.key === key) {
        if (active.readers >= 4)
          throw new SkillFailure('WORKSPACE_BUSY', 'Skill proposal details are being loaded.')
        active.readers++
        return active.promise
      }
      if (active) {
        this.proposalReadWaiter?.controller.abort()
        const waiter = new AbortController()
        this.proposalReadWaiter = { sessionId: input.sessionId, controller: waiter }
        try {
          const settled = await awaitSettlement(active.task, 3000, waiter.signal)
          if (!settled || waiter.signal.aborted)
            throw new SkillFailure('TIMEOUT', 'Skill read cancelled or timed out.')
          if (this.core.disposed || this.core.gate.nativeQuitSealed())
            throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Skill storage is closing.')
        } finally {
          if (this.proposalReadWaiter?.controller === waiter) this.proposalReadWaiter = undefined
        }
        active = this.core.skillProposalRead
        if (active) {
          if (active.controller.signal.aborted || active.key !== key || active.readers >= 4)
            throw new SkillFailure('WORKSPACE_BUSY', 'Skill proposal details are being loaded.')
          active.readers++
          return active.promise
        }
      }
      if (this.imports.isBusy())
        throw new SkillFailure('WORKSPACE_BUSY', 'A Skill operation is still in progress.')
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 10_000)
      const promise = this.imports
        .exclusive(async (signal) => {
          const workspace = this.skillWorkspace('all', input)
          const row = requireProposal(workspace.repository, input)
          return proposalDetail(workspace, row, signal)
        }, controller.signal)
        .finally(() => {
          clearTimeout(timeout)
          if (this.core.skillProposalRead?.controller === controller)
            this.core.skillProposalRead = undefined
        })
      const task = promise.then(
        () => undefined,
        () => undefined,
      )
      this.core.skillProposalRead = {
        sessionId: input.sessionId,
        key,
        controller,
        task,
        promise,
        readers: 1,
      }
      return promise
    })
  }

  resolveSkillChangeProposal(input: ResolveSkillChangeProposalInput) {
    return this.exclusiveSkillOperation(async (signal) => {
      const workspace = this.skillWorkspace('all', input)
      const repo = workspace.repository
      const row = requireProposal(repo, input)
      if (row.status !== 'pending') {
        if (row.status === 'expired') this.publishProposals(input.sessionId)
        throw new SkillFailure('CONFLICT', 'Skill proposal is no longer pending.')
      }
      if (input.decision === 'decline') {
        const settled = repo.settleProposal(row.id, 'declined')
        if (!settled) throw new SkillFailure('CONFLICT', 'Skill proposal is no longer pending.')
        this.publishProposals(input.sessionId)
        return { proposal: proposalSummary(settled) }
      }
      const apply = async () => {
        try {
          return await confirmProposal(workspace, row, signal)
        } finally {
          this.publishProposals(input.sessionId)
        }
      }
      if (row.scope === 'global') return apply()
      if (
        this.core.activeExecutions.hasAnyExecution(input.sessionId) ||
        this.core.conversations.findActiveRunId(input.sessionId)
      )
        throw new SkillFailure('WORKSPACE_BUSY', 'Wait for the active Run to finish.')
      // Lock contention (including an archive claim) leaves the proposal pending.
      // Only the protected callback can establish target drift and settle a conflict.
      return this.protectedWrite(workspace, signal, apply)
    })
  }

  async reconcileProposalsOnStartup() {
    const repo = this.core.pactSkills?.repository
    if (!repo) return
    repo.expireStaleProposals()
    const deadline = AbortSignal.timeout(10000)
    for (const row of repo.listApplyingForRecovery()) {
      try {
        deadline.throwIfAborted()
        const workspace = this.skillWorkspace(row.scope, { sessionId: row.sessionId })
        // oxlint-disable-next-line no-await-in-loop -- One protected recovery at a time.
        await this.protectedWrite(workspace, deadline, () =>
          reconcileProposal(workspace, row, deadline),
        )
      } catch {
        repo.settleProposal(
          row.id,
          'recovery_required',
          'Interrupted during apply; inspect skill directory.',
        )
      }
    }
  }

  private changePreference(
    input: SetUniversalSkillEnabledInput | ApproveUniversalSkillInput,
    options?: SkillAccess,
  ) {
    return this.local(options, async (signal) => {
      const workspace = this.skillWorkspace(input.scope, input)
      const root = await resolveSkillRoot(workspace, input.scope)
      if (!root) throw new SkillFailure('CONFLICT', 'Skill directory is unavailable.')
      const { skill } = await inspectSkill(workspace, root, input.name, signal)
      signal.throwIfAborted()
      if ('enabled' in input) {
        const updated = universalSkillSchema.parse({ ...skill, enabled: input.enabled })
        workspace.repository.upsertEnabled(root.scopeKey, input.name, input.enabled)
        return updated
      }
      if (skill.contentHash !== input.expectedContentHash)
        throw new SkillFailure(
          'CONFLICT',
          'Skill changed on disk. Review it again before approving.',
        )
      workspace.repository.upsertApproval(root.scopeKey, input.name, input.expectedContentHash)
      return { ...skill, approved: true }
    })
  }

  setUniversalSkillEnabled(input: SetUniversalSkillEnabledInput, options?: SkillAccess) {
    return this.changePreference(input, options)
  }

  approveUniversalSkill(input: ApproveUniversalSkillInput, options?: SkillAccess) {
    return this.changePreference(input, options)
  }

  private write<T>(
    scope: UniversalSkillScope,
    input: SkillTarget,
    options: SkillAccess | undefined,
    task: (workspace: SkillWorkspace, signal: AbortSignal) => Promise<T>,
  ) {
    return this.local(options, async (signal) => {
      const workspace = this.skillWorkspace(scope, input)
      return this.protectedWrite(workspace, signal, () => task(workspace, signal))
    })
  }

  private protectedWrite<T>(
    workspace: SkillWorkspace,
    signal: AbortSignal,
    task: () => Promise<T>,
  ) {
    const project = workspace.project
    if (!project) return task()
    const changes = workspace.workspaceChanges ?? this.core.workspaceChanges
    if (!changes)
      throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Protected project writes are unavailable.')
    return changes.runProtectedProjectWrite(
      {
        projectId: project.projectId,
        sessionId: project.sessionId,
        expectedCwd: project.effectiveCwd,
        expectedGeneration: project.generation,
      },
      signal,
      task,
    )
  }

  createBlankUniversalSkill(input: CreateBlankUniversalSkillInput, options?: SkillAccess) {
    return this.write(input.scope, input, options, (workspace, signal) =>
      publishSkillDirectory(workspace, input.scope, createBlankSkill(input), signal),
    )
  }

  deleteUniversalSkill(input: DeleteUniversalSkillInput, options?: SkillAccess) {
    return this.write(input.scope, input, options, (workspace, signal) =>
      deleteSkillDirectory(workspace, input, signal),
    )
  }

  inspectRemoteSkillUrl(input: InspectRemoteSkillUrlInput, options?: SkillAccess) {
    return this.local(options, (signal) => {
      const workspace = this.skillWorkspace(input.targetScope, input)
      return this.imports.inspect(workspace, input.targetScope, signal, () =>
        downloadRemoteSkill(input, signal, workspace.fetchImpl),
      )
    })
  }

  inspectLocalSkillDirectory(input: InspectLocalSkillDirectoryInput, options?: SkillAccess) {
    return this.local(options, (signal) =>
      this.imports.inspectLocalSkillDirectory(
        this.skillWorkspace(input.targetScope, input),
        input,
        signal,
      ),
    )
  }

  readSkillImportReviewFile(input: ReadSkillImportReviewFileInput, options?: SkillAccess) {
    return this.local(options, async () => this.imports.readReviewFile(input))
  }

  installReviewedSkill(input: InstallReviewedSkillInput, options?: SkillAccess) {
    return this.write(input.targetScope, input, options, async (workspace, signal) => {
      const snapshot = this.imports.peek(input.reviewId, workspace, input.targetScope)
      const skill = await publishSkillDirectory(workspace, input.targetScope, snapshot, signal)
      this.imports.discard(input.reviewId)
      return skill
    })
  }

  async discardSkillImportReview(
    input: DiscardSkillImportReviewInput,
    options?: SkillAccess,
  ): Promise<RpcResult<{ discarded: true }>> {
    if (options?.remoteRestricted)
      return {
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Skill management requires the local host.' },
      }
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    return { ok: true, value: this.imports.discard(input.reviewId) }
  }

  private cancelTurnDiscovery(sessionId: string) {
    if (this.turnDiscovery?.sessionId === sessionId) this.turnDiscovery.controller.abort()
  }

  cancelUniversalReads(sessionId: string): void {
    this.cancelTurnDiscovery(sessionId)
    for (const turn of this.turns) if (turn.sessionId === sessionId) turn.revoke()
    if (this.replacement?.sessionId === sessionId) this.replacement.controller.abort()
    if (this.core.universalDiscovery?.sessionId === sessionId)
      this.core.universalDiscovery.controller.abort()
    if (this.core.skillDocumentOwner?.sessionId === sessionId)
      this.core.skillDocumentOwner.controller.abort()
    if (this.proposalReadWaiter?.sessionId === sessionId) this.proposalReadWaiter.controller.abort()
    if (this.core.skillProposalRead?.sessionId === sessionId)
      this.core.skillProposalRead.controller.abort()
  }

  cancelUnobservedCatalogs(sessionIds: readonly string[]): void {
    const discovery = this.core.universalDiscovery
    if (discovery?.sessionId && !discovery.reserved && !sessionIds.includes(discovery.sessionId))
      discovery.controller.abort()
    for (const owner of this.core.skillDiscoveries.values()) {
      if (!sessionIds.includes(owner.sessionId)) this.cancelSkillCatalog(owner.sessionId)
    }
  }

  cancelSkillCatalog(sessionId: string): void {
    if (
      this.core.universalDiscovery?.sessionId === sessionId &&
      !this.core.universalDiscovery.reserved
    )
      this.core.universalDiscovery.controller.abort()
    for (const owner of this.core.skillDiscoveries.values()) {
      if (owner.sessionId === sessionId)
        for (const reader of owner.readers)
          if (!reader.reserved && !reader.documentRead) reader.cancel()
    }
  }

  cancelSkillDocument(requestId: string, callerKey = 'local'): void {
    if (this.replacement?.requestId === requestId && this.replacement.callerKey === callerKey)
      this.replacement.controller.abort()
    if (
      this.core.skillDocumentOwner?.requestId === requestId &&
      this.core.skillDocumentOwner.callerKey === callerKey
    )
      this.core.skillDocumentOwner.controller.abort()
  }

  readSkillDocument(
    input: SkillDocumentRead,
    options?: SkillAccess,
  ): Promise<RpcResult<SkillDocument>> {
    return this.withDocumentSlot(input, documentCaller(options), () =>
      this.readNativeDocument(input, options),
    )
  }

  private async readNativeDocument(
    input: SkillDocumentRead,
    options?: SkillAccess,
  ): Promise<RpcResult<SkillDocument>> {
    const controller = new AbortController()
    const cancelled = Promise.withResolvers<RpcResult<SkillDocument>>()
    const abort = (): void =>
      cancelled.resolve({
        ok: false,
        error: { code: 'TIMEOUT', message: 'Skill document reading was cancelled or timed out.' },
      })
    controller.signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(
      () => controller.abort(),
      input.agentId === 'agy' ? AGY_SKILL_DOCUMENT_OPERATION_MS : 10_000,
    )
    const task = (async (): Promise<RpcResult<SkillDocument>> => {
      const catalog = await this.skillBindings(
        input.sessionId,
        input.agentId,
        controller.signal,
        false,
        false,
        true,
      )
      controller.signal.throwIfAborted()
      const binding = catalog.find(
        (entry) => entry.agentId === input.agentId && entry.id === input.skillId,
      )
      if (!binding)
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This Skill changed in its native catalog. Select it again.',
          },
        }
      if (!binding.path)
        return {
          ok: true,
          value: skillDocumentSchema.parse({
            status: 'unavailable',
            agentId: input.agentId,
            skillId: input.skillId,
            name: binding.name,
            reason: 'native_document_not_exposed',
            description: binding.description,
            argumentHint: binding.argumentHint,
          }),
        }
      if (!isAbsolute(binding.path) || basename(binding.path).toLowerCase() !== 'skill.md')
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'The native runtime did not provide a valid SKILL.md path.',
          },
        }
      let readPath = binding.path
      const workspaceOnly = options?.remoteRestricted && binding.source === 'project'
      if (options?.remoteRestricted) {
        const denied = {
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'This Skill document cannot be read remotely.',
          },
        } as const
        const allowed = (path: string) =>
          isRemoteSkillDocumentPath(path) &&
          !this.core.projectFiles.isExternalPreviewPathDenied(input.sessionId, path)
        if (!allowed(binding.path)) return denied
        const canonicalDoc = await realpath(binding.path)
        controller.signal.throwIfAborted()
        if (!allowed(canonicalDoc)) return denied
        readPath = canonicalDoc
        if (workspaceOnly) {
          const target = this.availableTarget(input)
          if (!target?.session) return denied
          const { effectiveCwd } = this.core.resolveSessionWorkspaceRoot(
            target.session,
            target.project,
          )
          const canonicalRoot = await realpath(effectiveCwd)
          controller.signal.throwIfAborted()
          const rel = relative(canonicalRoot, canonicalDoc).replaceAll(sep, '/')
          const checked = validateRemoteWorkspaceRelativePath(rel)
          if (!checked.ok) return denied
          readPath = checked.normalized
        }
      }
      const file = await this.core.projectFiles.read({
        sessionId: input.sessionId,
        path: readPath,
        ...(workspaceOnly ? { workspaceOnly: true } : {}),
      })
      controller.signal.throwIfAborted()
      if (!file.ok) {
        if (!options?.remoteRestricted) return file
        return {
          ok: false,
          error: { code: file.error.code, message: 'The native Skill document could not be read.' },
        }
      }
      // ProjectFileReader resolves the target again during the bounded read. Reject a changed link.
      if (
        options?.remoteRestricted &&
        (workspaceOnly ? file.value.relativePath.replaceAll(sep, '/') : file.value.absolutePath) !==
          readPath
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'The native Skill document changed. Select it again.',
          },
        }
      }
      return {
        ok: true,
        value: skillDocumentSchema.parse({
          status: 'available',
          agentId: input.agentId,
          skillId: input.skillId,
          name: binding.name,
          content: file.value.content,
          contentHash: file.value.contentHash,
          updatedAt: file.value.updatedAt,
        }),
      }
    })()
      .catch((): RpcResult<SkillDocument> => ({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'The native Skill document could not be read.',
        },
      }))
      .finally(() => {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', abort)
        if (this.core.skillDocumentOwner?.controller === controller)
          this.core.skillDocumentOwner = undefined
      })
    // Logical cancellation never releases a still-active filesystem read's physical capacity.
    this.core.skillDocumentOwner = {
      callerKey: documentCaller(options),
      sessionId: input.sessionId,
      requestId: input.requestId,
      controller,
      task,
    }
    return Promise.race([task, cancelled.promise])
  }

  async readSkillCatalog(input: SkillCatalogRead): Promise<RpcResult<SkillCatalogPage>> {
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    try {
      const entries = await this.skillBindings(
        input.sessionId,
        input.agentId,
        undefined,
        input.refresh,
      )
      const snapshot = this.core.skillCatalogs.get(
        adapterKeyForSlot(input.sessionId, input.agentId),
      )!
      if (input.generation && input.generation !== snapshot.generation)
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'The native Skill catalog changed. Search again.' },
        }
      const query = input.query.toLocaleLowerCase()
      const names = input.names ? new Set(input.names) : undefined
      const filtered = entries.filter((entry) =>
        names
          ? names.has(entry.name)
          : `${entry.name} ${entry.description}`.toLocaleLowerCase().includes(query),
      )
      const page: SkillCatalogPage = {
        agentId: input.agentId,
        generation: snapshot.generation,
        checkedAt: snapshot.checkedAt,
        skills: [],
        total: filtered.length,
        nextOffset: null,
      }
      for (const entry of filtered.slice(input.offset, input.offset + SKILL_PAGE_ITEMS)) {
        const { path: _path, ...projection } = entry
        page.skills.push(projection)
        if (Buffer.byteLength(JSON.stringify(page)) > SKILL_PAGE_BYTES - 128) {
          page.skills.pop()
          break
        }
      }
      if (input.offset + page.skills.length < filtered.length)
        page.nextOffset = input.offset + page.skills.length
      return { ok: true, value: skillCatalogPageSchema.parse(page) }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message:
            error instanceof RunOperationConflictError
              ? error.message
              : 'Native Skill discovery is unavailable. Open / again to refresh its catalog.',
        },
      }
    }
  }

  async skillBindings(
    sessionId: string,
    agentId: RuntimeAgentId,
    signal?: AbortSignal,
    refresh = false,
    reserved = false,
    documentRead = false,
  ): Promise<SkillBinding[]> {
    const key = adapterKeyForSlot(sessionId, agentId)
    signal?.throwIfAborted()
    let existing = this.core.skillDiscoveries.get(key)
    if (documentRead && existing?.controller.signal.aborted) {
      if (!(await awaitSettlement(existing.task, 2500, signal)))
        throw new Error('Skill discovery did not settle.')
      signal?.throwIfAborted()
      existing = this.core.skillDiscoveries.get(key)
    }
    if (existing) {
      if (
        !reserved &&
        !existing.independent &&
        !existing.controller.signal.aborted &&
        existing.readers.size < 4
      ) {
        if (this.core.gate.availableSlots('background', sessionId) < 1)
          throw new Error('Native Skill discovery is busy. Try again when current work settles.')
        existing.independent = true
      }
      if (refresh && existing.usedCache) {
        await this.waitForSkillDiscovery(key, existing, signal, reserved, documentRead)
        return this.skillBindings(sessionId, agentId, signal, true, reserved, documentRead)
      }
      if (refresh) existing.refresh = true
      return this.waitForSkillDiscovery(key, existing, signal, reserved, documentRead)
    }
    if (
      this.core.skillDiscoveries.size >= 2 ||
      (!reserved && this.core.gate.availableSlots('background', sessionId) < 1)
    )
      throw new Error('Native Skill discovery is busy. Try again when current work settles.')
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      agentId === 'agy' ? AGY_SKILL_DISCOVERY_OPERATION_MS : 10_000,
    )
    let currentKey = ''
    const task = (async () => {
      const executablePath = await this.core.runtimePreparation.findRecoveryExecutable(
        agentId,
        controller.signal,
      )
      controller.signal.throwIfAborted()
      const executable = executablePath ? await realpath(executablePath) : undefined
      controller.signal.throwIfAborted()
      const executableInfo = executable ? await stat(executable) : undefined
      controller.signal.throwIfAborted()
      const executableGeneration = [executable, executableInfo?.size, executableInfo?.mtimeMs]
      const currentSession = this.core.sessions.find(sessionId)
      const currentProject = currentSession && this.core.projects.find(currentSession.projectId)
      const currentEffectiveCwd =
        currentSession && currentProject
          ? this.core.resolveSessionWorkspaceRoot(currentSession, currentProject).effectiveCwd
          : undefined
      const binding = this.core.conversations.nativeContext(sessionId, agentId)
      const adapterEntry = this.core.adapters.get(key)
      currentKey = JSON.stringify([
        executableGeneration,
        currentSession?.projectId,
        currentEffectiveCwd,
        currentSession?.settingsRevision,
        binding?.bindingGeneration,
        adapterEntry?.executablePath,
        adapterEntry?.cwd,
        adapterEntry?.adapter.executorId,
      ])
      const cached = this.core.skillCatalogs.get(key)
      if (
        !this.core.skillDiscoveries.get(key)?.refresh &&
        cached &&
        cached.key === currentKey &&
        cached.expiresAt > Date.now()
      ) {
        if (cached.failure)
          throw new Error('Native Skill discovery is temporarily unavailable. Try again shortly.')
        const owner = this.core.skillDiscoveries.get(key)
        if (owner) owner.usedCache = true
        return cached.entries
      }

      const context = await this.core.prepareSession(sessionId, controller.signal, [agentId])
      if (!context.ok) throw new Error(context.error.message)
      const adapter = await this.core.adapterFor(
        sessionId,
        agentId,
        context.value.executablePaths[agentId],
        controller.signal,
        context.value.projectDirectory,
        (acquired) => {
          const current = this.core.skillDiscoveries.get(key)
          if (current?.controller !== controller || controller.signal.aborted) {
            throw new RunOperationConflictError('The native Skill discovery is no longer current.')
          }
          current.adapter = acquired
        },
      )
      if (!adapter.discoverSkills) throw new Error('This runtime cannot discover native Skills.')
      const entries = await adapter.discoverSkills(
        context.value.projectDirectory,
        controller.signal,
      )
      controller.signal.throwIfAborted()
      if (this.core.skillDiscoveries.get(key)?.invalidated)
        throw new Error('The native Skill catalog changed during discovery.')
      const refreshedKey = JSON.stringify([
        executableGeneration,
        currentSession?.projectId,
        context.value.projectDirectory,
        currentSession?.settingsRevision,
        binding?.bindingGeneration,
        context.value.executablePaths[agentId],
        context.value.projectDirectory,
        adapter.executorId,
      ])
      // A verified identical refresh must not invalidate an open reader's pagination token.
      // Native invalidation, environment changes or any effective binding change still replace it.
      const unchanged =
        cached &&
        !cached.failure &&
        this.core.skillCatalogs.get(key) === cached &&
        cached.key === refreshedKey &&
        cached.entries.length === entries.length &&
        cached.entries.every((entry, index) => entry.id === entries[index]?.id)
      this.core.skillCatalogs.delete(key)
      while (this.core.skillCatalogs.size >= 4)
        this.core.skillCatalogs.delete(this.core.skillCatalogs.keys().next().value!)
      this.core.skillCatalogs.set(key, {
        key: refreshedKey,
        generation: unchanged ? cached.generation : randomUUID(),
        checkedAt: new Date().toISOString(),
        expiresAt: Date.now() + 30_000,
        entries,
      })
      return entries
    })()
      .catch((error: unknown) => {
        while (this.core.skillCatalogs.size >= 4 && !this.core.skillCatalogs.has(key))
          this.core.skillCatalogs.delete(this.core.skillCatalogs.keys().next().value!)
        if (!controller.signal.aborted && !this.core.disposed)
          this.core.skillCatalogs.set(key, {
            generation: randomUUID(),
            key: currentKey,
            checkedAt: new Date().toISOString(),
            expiresAt: Date.now() + 5_000,
            entries: [],
            failure: true,
          })
        throw error
      })
      .finally(() => {
        clearTimeout(timer)
        this.core.skillDiscoveries.delete(key)
        if (owner.independent && !this.core.disposed)
          this.core.collaboration.schedulePendingRoutedContinuations()
        this.core.trimIdleAdapters()
        this.core.recovery.scheduleDrainPendingSilentChecks()
      })
    const owner = {
      independent: !reserved,
      sessionId,
      agentId,
      controller,
      refresh,
      readers: new Set<{ reserved: boolean; documentRead: boolean; cancel: () => void }>(),
      task,
    }
    this.core.skillDiscoveries.set(key, owner)
    controller.signal.addEventListener(
      'abort',
      () => {
        for (const reader of owner.readers) reader.cancel()
      },
      { once: true },
    )
    return this.waitForSkillDiscovery(key, owner, signal, reserved, documentRead)
  }

  private waitForSkillDiscovery(
    key: string,
    owner: {
      controller: AbortController
      readers: Set<{ reserved: boolean; documentRead: boolean; cancel: () => void }>
      task: Promise<SkillBinding[]>
    },
    signal: AbortSignal | undefined,
    reserved: boolean,
    documentRead = false,
  ): Promise<SkillBinding[]> {
    if (owner.controller.signal.aborted)
      return Promise.reject(
        new Error(
          'The native Skill reader is still releasing its previous actor. Try again after it settles.',
        ),
      )
    if (owner.readers.size >= 4)
      return Promise.reject(
        new Error('Too many readers are waiting for this native Skill catalog.'),
      )
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (error: unknown, value?: SkillBinding[]): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', reader.cancel)
        owner.readers.delete(reader)
        if (!owner.readers.size && this.core.skillDiscoveries.get(key) === owner)
          owner.controller.abort()
        if (error) reject(error)
        else resolve(value!)
      }
      const reader = {
        reserved,
        documentRead,
        cancel: () => finish(new Error('Native Skill reading was cancelled.')),
      }
      owner.readers.add(reader)
      signal?.addEventListener('abort', reader.cancel, { once: true })
      if (signal?.aborted || owner.controller.signal.aborted) reader.cancel()
      void owner.task.then(
        (value) => finish(undefined, value),
        (error: unknown) => finish(error),
      )
    })
  }

  async freezeUniversal(
    input: Pick<ConversationSendInput, 'sessionId' | 'content' | 'skills'>,
    signal?: AbortSignal,
    partition = partitionSkillTokens(input),
  ) {
    const { universal, bare } = partition
    if (!universal.length && !bare.length) return undefined
    if (!this.core.pactSkills) {
      if (universal.length)
        throw new RunOperationConflictError('Universal Skill storage is unavailable.')
      return undefined
    }
    signal?.throwIfAborted()
    const active = this.core.universalDiscovery
    if (active && !active.reserved) {
      active.controller.abort()
      await awaitSettlement(active.task, 3000, signal)
      signal?.throwIfAborted()
    }
    if (this.core.universalDiscovery || this.core.disposed || this.core.gate.nativeQuitSealed())
      throw new RunOperationConflictError('Skill discovery is busy. Your draft was preserved.')
    const workspace = this.skillWorkspace('all', input)
    const frozen = await freezeUniversalSkills(workspace, universal, bare, (owner) => {
      const abort = () => owner.controller.abort()
      this.core.universalDiscovery = { ...owner, sessionId: input.sessionId, reserved: true }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      void owner.task.finally(() => {
        signal?.removeEventListener('abort', abort)
        if (this.core.universalDiscovery?.controller === owner.controller)
          this.core.universalDiscovery = undefined
      })
    })
    signal?.throwIfAborted()
    const current = this.skillWorkspace('all', input)
    if (
      current.project?.effectiveCwd !== workspace.project?.effectiveCwd ||
      current.project?.generation !== workspace.project?.generation
    )
      throw new RunOperationConflictError('The Skill workspace changed. Select the Skill again.')
    return frozen
  }

  async prepareSkillInvocation(
    input: Pick<ConversationSendInput, 'sessionId' | 'content' | 'skills'>,
    targets: RuntimeAgentId[],
    signal: AbortSignal,
    options: {
      frozenUniversal?: FrozenUniversalSkillInvocation | null | undefined
      rejectNativeSkillAgents?: ReadonlySet<RuntimeAgentId> | undefined
    } = {},
  ): Promise<PersistedSkillInvocation | undefined> {
    const partition = partitionSkillTokens(input)
    const { native, universal } = partition
    for (const selection of native) {
      if (!targets.includes(selection.agentId))
        throw new RunOperationConflictError(
          `/${selection.name} belongs to ${agentDisplayName(selection.agentId)}, not the message target.`,
        )
    }
    // null records a completed admission with no Universal match. Queued
    // native commands cannot be rebound by installing a Skill after receipt.
    const frozen =
      options.frozenUniversal === undefined
        ? await this.freezeUniversal(input, signal, partition)
        : options.frozenUniversal
    for (const selected of universal) {
      if (
        !frozen?.entries.some(
          (entry) =>
            entry.scope === selected.scope &&
            entry.name === selected.name &&
            entry.contentHash === selected.id,
        )
      )
        throw new RunOperationConflictError('The frozen Skill selection is unavailable.')
    }
    const names = nativeSkillNames(partition, frozen)
    if (!names.length && !frozen) return undefined
    const selections = input.skills ?? []
    const args = skillArguments(input.content, selections)
    if (!names.length && frozen)
      return persistedSkillInvocationSchema.parse({ ...frozen, arguments: args, selections })
    const blocked = targets.find((target) => options.rejectNativeSkillAgents?.has(target))
    if (blocked)
      throw new RunOperationConflictError(
        blocked === 'claude'
          ? CLAUDE_FROZEN_SKILL_MESSAGE
          : `Native Skills are unavailable for ${agentDisplayName(blocked)} in this stage.`,
      )
    const bindings: SkillBinding[] = []
    for (const target of targets) {
      // Serial cold reads respect the shared finite Native-operation capacity.
      // oxlint-disable-next-line no-await-in-loop -- The routed Send reuses one reservation for serial Native preparation.
      const catalog = await this.skillBindings(input.sessionId, target, signal, true, true)
      for (const name of names) {
        const entry = catalog.find((candidate) => candidate.name === name)
        if (!entry)
          throw new RunOperationConflictError(
            `/${name} is unavailable for ${agentDisplayName(target)}.`,
          )
        if (
          native.some(
            (item) => item.name === name && item.agentId === target && item.id !== entry.id,
          )
        )
          throw new RunOperationConflictError(
            `/${name} changed in its native catalog. Select it again.`,
          )
        bindings.push(entry)
      }
    }
    return persistedSkillInvocationSchema.parse({
      ...(frozen
        ? { version: 'pact-skills-mixed-v1', universalSkillInvocation: frozen }
        : { version: 'pact-skills-v1' }),
      arguments: args,
      selections,
      bindings,
    })
  }
}
