import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  lstat,
  realpath,
  rename,
  unlink,
  rmdir,
  writeFile,
  opendir,
  mkdir,
  link,
  copyFile,
} from 'node:fs/promises'
import { join } from 'node:path'

import {
  savePactSkillToolInputSchema,
  deletePactSkillToolInputSchema,
  skillChangeProposalToolResultSchema,
  skillChangeProposalDetailSchema,
  skillChangeProposalSummarySchema,
  type SkillChangeProposal,
  type UniversalSkillScope,
  type SessionControlToolError,
  type SkillChangeProposalToolResult,
} from '@pact/contracts'
import { canonicalizeSessionControlCallId } from '@pact/persistence'

import {
  checkedDirectory,
  inspectSkill,
  resolveSkillRoot,
  readDirectory,
  type DiskFile,
  type SkillRoot,
  type SkillWorkspace,
} from './catalog'
import {
  SkillFailure,
  validated,
  approveInstalledSkill,
  proposalStage,
  publishExclusive,
  publishSkillDirectory,
  targetExists,
  verifyRoot,
} from './skill-import'
import { decodeSkillText, validateUniversalSkill } from './validator'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
type Target = Pick<SkillChangeProposal, 'scope' | 'name' | 'expectedHash'>
type Repository = SkillWorkspace['repository']
const drift = 'Skill changed on disk. Review it again.'
const supporting = 'HAS_SUPPORTING_FILES: Delete this Skill manually in Settings.'
function conflict(message = drift): never {
  throw new SkillFailure('CONFLICT', message)
}

async function workspaceIdentity(workspace: SkillWorkspace, scope: UniversalSkillScope) {
  if (scope === 'global') return null
  const project = workspace.project
  if (!project) conflict('Project workspace is unavailable.')
  await checkedDirectory(project.effectiveCwd)
  return realpath(project.effectiveCwd)
}
async function checkWorkspace(workspace: SkillWorkspace, row: SkillChangeProposal) {
  if (
    row.scope === 'project' &&
    (workspace.project?.projectId !== row.projectId ||
      (row.workspaceGeneration !== null &&
        row.workspaceGeneration !== workspace.project?.generation) ||
      row.workspaceIdentity !== (await workspaceIdentity(workspace, row.scope)))
  )
    conflict('The project workspace changed.')
}

async function hasSupportingEntries(dir: string) {
  for await (const entry of await opendir(dir)) {
    if (entry.name !== 'SKILL.md') return true
  }
  return false
}

async function diskState(workspace: SkillWorkspace, { scope, name }: Target, signal: AbortSignal) {
  const root = await resolveSkillRoot(workspace, scope)
  if (!root || !(await targetExists(root, name, signal))) return null
  const inspected = await inspectSkill(workspace, root, name, signal)
  const markdown = inspected.files.find((file) => file.path === 'SKILL.md')!
  const dir = join(root.path, name)
  const hasSupportingFiles = inspected.files.length > 1 || (await hasSupportingEntries(dir))
  signal.throwIfAborted()
  return { ...inspected, root, dir, markdown, hasSupportingFiles }
}
type State = Awaited<ReturnType<typeof diskState>>
function checkTarget(state: State, target: Target, remove: boolean) {
  if (remove && state?.hasSupportingFiles) conflict(supporting)
  if ((state?.skill.contentHash ?? null) !== target.expectedHash) conflict()
}
async function checkExistingEligibility(
  workspace: SkillWorkspace,
  state: State,
  operation: SkillChangeProposal['operation'],
  requireEnabled: boolean,
  signal: AbortSignal,
) {
  if (operation === 'create' || !state) return
  const { skill } = state
  if (!skill.approved) conflict('Skill is no longer approved.')
  if (requireEnabled && !skill.enabled) conflict('Skill is disabled.')
  if (skill.scope === 'global') {
    const root = await resolveSkillRoot(workspace, 'project')
    if (!root) return
    try {
      await inspectSkill(workspace, root, skill.name, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.name === 'AbortError') throw error
      // As in discovery, a rejected package does not shadow a Global Skill.
      return
    }
    conflict('A Project Skill now overrides this Global Skill.')
  }
}

function packageWithContent(state: State, target: Target, content: string) {
  const files = [
    { path: 'SKILL.md', content: Buffer.from(content), updatedAt: new Date().toISOString() },
    ...(state?.files.filter((f) => f.path !== 'SKILL.md') ?? []),
  ]
  return validated(files, target.name, target.scope, 'agent')
}

export async function stageSkillProposal(
  context: {
    workspace: SkillWorkspace
    sessionId: string
    runId: string
    publish: (summary: ReturnType<typeof proposalSummary>) => void
    current: () => boolean
    isAuthorizedExisting: (target: Target) => boolean
  },
  remove: boolean,
  raw: unknown,
  nativeCallId: string,
  signal: AbortSignal,
): Promise<SkillChangeProposalToolResult | SessionControlToolError> {
  const parsed = (remove ? deletePactSkillToolInputSchema : savePactSkillToolInputSchema).safeParse(
    raw,
  )
  if (!parsed.success || typeof nativeCallId !== 'string' || !nativeCallId.trim())
    return { ok: false, code: 'invalid_arguments', message: 'Invalid Skill proposal or call ID.' }
  const { name, scope, expectedHash } = parsed.data
  const proposedContent = 'content' in parsed.data ? parsed.data.content : null
  const operation = remove ? 'delete' : expectedHash === null ? 'create' : 'update'
  if (operation !== 'create' && !context.isAuthorizedExisting(parsed.data))
    return {
      ok: false,
      code: 'PERMISSION_DENIED',
      message: 'This Skill or file is not authorized for this turn.',
    }
  const { workspace, runId, sessionId } = context
  const project = scope === 'project' ? workspace.project : undefined
  const projectId = project?.projectId ?? null
  try {
    const identity = await workspaceIdentity(workspace, scope)
    const state = await diskState(workspace, parsed.data, signal)
    checkTarget(state, parsed.data, remove)
    await checkExistingEligibility(workspace, state, operation, true, signal)
    const proposedHash =
      proposedContent === null
        ? null
        : packageWithContent(state, parsed.data, proposedContent).contentHash
    const requestHash = digest(
      JSON.stringify({ op: operation, scope, projectId, name, expectedHash, proposedHash }),
    )
    if (!context.current() || signal.aborted)
      return { ok: false, code: 'unauthorized_caller', message: 'This turn is no longer active.' }
    if (operation !== 'create' && state) {
      const pref = workspace.repository.get(state.root.scopeKey, state.skill.name)
      if (
        pref?.enabled === false ||
        (scope === 'project' && pref?.approvedContentHash !== state.skill.contentHash)
      )
        conflict('Skill is disabled or no longer approved.')
    }
    const row = workspace.repository.createOrGetIdempotent({
      sessionId,
      runId,
      nativeCallId: canonicalizeSessionControlCallId(nativeCallId),
      operation,
      scope,
      projectId,
      name,
      expectedHash,
      proposedHash,
      requestHash,
      proposedContent,
      workspaceIdentity: identity,
      workspaceGeneration: project?.generation ?? null,
    })
    if (row.status !== 'pending') conflict('This proposal has already been processed.')
    context.publish(proposalSummary(row, state ? decodeSkillText(state.markdown.content) : null))
    return skillChangeProposalToolResultSchema.parse({
      ok: true,
      status: 'pending_user_confirmation',
      proposalId: row.id,
      operation,
      scope,
      name,
      expiresAt: row.expiresAt,
      message: 'Pending user confirmation. No Skill files have changed.',
    })
  } catch (error) {
    if (error instanceof SkillFailure)
      return {
        ok: false,
        code: error.code === 'VALIDATION' ? 'invalid_arguments' : 'conflict',
        message: error.message,
      }
    if (error instanceof Error && error.message === 'Skill proposal capacity reached.')
      return { ok: false, code: 'rate_limited', message: error.message }
    return {
      ok: false,
      code: 'conflict',
      message: 'Skill target is unavailable or conflicts with another proposal.',
    }
  }
}

const summaryFields = skillChangeProposalSummarySchema.strip()
export function proposalSummary(row: SkillChangeProposal, currentContent?: string | null) {
  const summary = summaryFields.parse(row)
  if (currentContent !== undefined && (row.status === 'pending' || row.status === 'applying')) {
    const a = lines(currentContent)
    const b = lines(row.proposedContent)
    let start = 0
    let end = 0
    const common = Math.min(a.length, b.length)
    while (start < common && a[start] === b[start]) start++
    while (end < common - start && a.at(-1 - end) === b.at(-1 - end)) end++
    summary.removedLines = a.length - start - end
    summary.addedLines = b.length - start - end
  }
  return summary
}

export function requireProposal(
  repository: Repository,
  input: { sessionId: string; proposalId: string },
) {
  repository.expireStaleProposals()
  const row = repository.getById(input.proposalId)
  if (!row || row.sessionId !== input.sessionId) conflict('Skill proposal is unavailable.')
  return row
}

const lines = (text: string | null) => text?.replace(/\r?\n$/u, '').split(/\r?\n/u) ?? []
async function pendingSnapshot(
  workspace: SkillWorkspace,
  row: SkillChangeProposal,
  signal: AbortSignal,
) {
  await checkWorkspace(workspace, row)
  const state = await diskState(workspace, row, signal).catch((error: unknown) => {
    signal.throwIfAborted()
    if (error instanceof Error && 'code' in error && error.code !== 'ENOENT') throw error
    conflict()
  })
  if (row.status !== 'pending' && row.status !== 'applying') return { state, snapshot: null }
  checkTarget(state, row, row.operation === 'delete')
  // Users can review and confirm a pending update without re-enabling the Skill.
  await checkExistingEligibility(workspace, state, row.operation, false, signal)
  const snapshot =
    row.proposedContent === null ? null : packageWithContent(state, row, row.proposedContent)
  if (
    (snapshot?.contentHash ?? null) !== row.proposedHash ||
    (snapshot === null) !== (row.operation === 'delete')
  )
    conflict()
  return { state, snapshot }
}

export async function proposalDetail(
  workspace: SkillWorkspace,
  row: SkillChangeProposal,
  signal: AbortSignal,
) {
  const { state, snapshot } = await pendingSnapshot(workspace, row, signal)
  const currentContent = state ? decodeSkillText(state.markdown.content) : null
  const { proposedContent } = row
  const findings = snapshot?.findings ?? state?.findings ?? []
  const proposal = proposalSummary(row, currentContent)
  return skillChangeProposalDetailSchema.parse({
    proposal,
    currentContent,
    proposedContent,
    findings,
    hasSupportingFiles: state?.hasSupportingFiles ?? false,
  })
}

const backupName = 'backup-SKILL.md'
const proposedName = 'proposed-SKILL.md'
const recovery = 'Interrupted during apply; inspect skill directory.'
function uncertain(): never {
  throw new SkillFailure('UNCERTAIN', recovery)
}

async function existing(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function settlePreference(workspace: SkillWorkspace, row: SkillChangeProposal, root?: SkillRoot) {
  if (row.operation === 'delete') {
    workspace.repository.deletePreference(
      row.scope === 'global' ? 'global' : 'project:' + row.projectId,
      row.name,
    )
  } else {
    if (!root || !row.proposedHash) uncertain()
    approveInstalledSkill(
      workspace,
      root,
      row.name,
      row.proposedHash,
      { kind: 'agent', installedAt: new Date().toISOString() },
      row.operation === 'create',
    )
  }
}

// The only staged files we publish are single regular files on this volume.
async function moveExclusive(from: string, to: string) {
  try {
    if (!(await lstat(from)).isFile()) uncertain()
    await link(from, to)
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        'code' in error &&
        ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(String(error.code))
      )
    )
      throw error
    await copyFile(from, to, constants.COPYFILE_EXCL)
  }
  await unlink(from)
}

function withMarkdown(files: DiskFile[], markdown: DiskFile, row: SkillChangeProposal) {
  return validateUniversalSkill(
    [...files.filter((f) => f.path !== 'SKILL.md'), { ...markdown, path: 'SKILL.md' }],
    row.name,
  ).contentHash
}

async function verifyDelete(stage: string, row: SkillChangeProposal, signal: AbortSignal) {
  if (await hasSupportingEntries(stage)) conflict(supporting)
  const files = await readDirectory(stage, signal)
  if (
    files.length !== 1 ||
    validateUniversalSkill(files, row.name).contentHash !== row.expectedHash
  )
    conflict()
}

async function mutateExisting(
  workspace: SkillWorkspace,
  state: NonNullable<State>,
  row: SkillChangeProposal,
  snapshot: ReturnType<typeof packageWithContent> | null,
  signal: AbortSignal,
) {
  const { dir, root } = state
  const parent = await checkedDirectory(root.path)
  const identity = await checkedDirectory(dir)
  const stage = proposalStage(root, row.id)
  const file = join(dir, 'SKILL.md')
  const proposed = join(stage, proposedName)
  const backup = join(stage, backupName)
  if (await existing(stage)) uncertain()
  const verifyDir = async (path: string) => {
    await verifyRoot(workspace, root, parent)
    const current = await checkedDirectory(path)
    if (identity.dev !== current.dev || identity.ino !== current.ino) conflict()
  }
  await verifyDir(dir)
  signal.throwIfAborted()
  if (!snapshot) {
    await publishExclusive(dir, stage, signal)
    try {
      await verifyDir(stage)
      await verifyDelete(stage, row, signal)
      signal.throwIfAborted()
    } catch (error) {
      try {
        await verifyRoot(workspace, root, parent)
        if (await existing(dir)) uncertain()
        await publishExclusive(stage, dir, new AbortController().signal)
      } catch {
        uncertain()
      }
      if (error instanceof SkillFailure) throw error
      if (signal.aborted) throw error
      conflict()
    }
    try {
      await unlink(join(stage, 'SKILL.md'))
      await rmdir(stage)
      settlePreference(workspace, row)
    } catch {
      uncertain()
    }
    return
  }
  await mkdir(stage, { mode: 0o700 })
  const owned = await checkedDirectory(stage)
  const verifyStage = async () => {
    await verifyDir(dir)
    const info = await checkedDirectory(stage)
    if (info.dev !== owned.dev || info.ino !== owned.ino) uncertain()
  }
  let moved = false
  let publishing = false
  try {
    await writeFile(proposed, snapshot.files[0]!.content, { flag: 'wx', mode: 0o600, signal })
    await verifyStage()
    if ((await existing(backup)) || !(await lstat(file)).isFile()) conflict()
    signal.throwIfAborted()
    await rename(file, backup)
    moved = true
    await verifyStage()
    const staged = await readDirectory(stage, signal)
    const original = staged.find((f) => f.path === backupName)
    const replacement = staged.find((f) => f.path === proposedName)
    const files = await readDirectory(dir, signal)
    if (
      !original ||
      !replacement ||
      staged.length !== 2 ||
      withMarkdown(files, original, row) !== row.expectedHash ||
      withMarkdown(files, replacement, row) !== row.proposedHash
    )
      conflict()
    await verifyStage()
    signal.throwIfAborted()
    publishing = true
    await moveExclusive(proposed, file)
    const actual = await inspectSkill(workspace, root, row.name, new AbortController().signal)
    if (actual.skill.contentHash !== row.proposedHash) uncertain()
    await verifyStage()
    await unlink(backup)
    await rmdir(stage)
    settlePreference(workspace, row, root)
  } catch (error) {
    if (publishing) uncertain()
    try {
      await verifyStage()
      if (moved) await moveExclusive(backup, file)
      if (await existing(proposed)) await unlink(proposed)
      await rmdir(stage)
    } catch {
      uncertain()
    }
    if (moved && !signal.aborted) conflict()
    throw error
  }
}

export async function confirmProposal(
  workspace: SkillWorkspace,
  pending: SkillChangeProposal,
  signal: AbortSignal,
) {
  const repo = workspace.repository
  const row = repo.claimApplying(pending.id)
  if (!row) {
    repo.expireStaleProposals()
    conflict('Skill proposal is no longer pending.')
  }
  try {
    const { state, snapshot } = await pendingSnapshot(workspace, row, signal)
    signal.throwIfAborted()
    if (state) await mutateExisting(workspace, state, row, snapshot, signal)
    else if (snapshot) await publishSkillDirectory(workspace, row.scope, snapshot, signal, row.id)
    else conflict()
  } catch (error) {
    if (error instanceof SkillFailure && error.code === 'CONFLICT') {
      repo.settleProposal(row.id, 'conflict', error.message)
      throw error
    }
    const needsRecovery = error instanceof SkillFailure && error.code === 'UNCERTAIN'
    const reason = needsRecovery ? recovery : 'Skill change could not be applied.'
    repo.settleProposal(row.id, needsRecovery ? 'recovery_required' : 'failed', reason)
    throw new SkillFailure(needsRecovery ? 'UNCERTAIN' : 'RUNTIME_UNAVAILABLE', reason)
  }
  const settled = repo.settleProposal(row.id, 'applied')
  if (!settled) conflict('Could not settle the Skill proposal.')
  return { proposal: proposalSummary(settled) }
}

async function recoverUpdate(
  root: SkillRoot,
  stage: string,
  row: SkillChangeProposal,
  signal: AbortSignal,
  verify: () => Promise<void>,
) {
  const dir = join(root.path, row.name)
  const original = await checkedDirectory(dir)
  const target = join(dir, 'SKILL.md')
  const live = await existing(target)
  // A crash between link and unlink can leave exactly two names for one inode.
  const pair = live?.nlink === 2 ? live : undefined
  const dirs: string[] = []
  const staged = await readDirectory(stage, signal, dirs, pair)
  const backup = staged.find((f) => f.path === backupName)
  const proposed = staged.find((f) => f.path === proposedName)
  if (dirs.length || staged.length !== Number(!!backup) + Number(!!proposed)) uncertain()
  if (pair) {
    const source = await existing(join(stage, backupName))
    const temp = await existing(join(stage, proposedName))
    if (![source, temp].some((info) => info?.ino === pair.ino && info.dev === pair.dev)) uncertain()
  }
  const files = await readDirectory(dir, signal, undefined, pair)
  const current = live ? validateUniversalSkill(files, row.name).contentHash : null
  if (backup && withMarkdown(files, backup, row) !== row.expectedHash) uncertain()
  if (proposed && withMarkdown(files, proposed, row) !== row.proposedHash) uncertain()
  if (live && current !== row.expectedHash && current !== row.proposedHash) uncertain()
  await verify()
  const latest = await checkedDirectory(dir)
  if (latest.dev !== original.dev || latest.ino !== original.ino) uncertain()
  signal.throwIfAborted()
  if (!live) {
    if (!backup) uncertain()
    await moveExclusive(join(stage, backupName), target)
  } else if (backup) await unlink(join(stage, backupName))
  if (proposed) await unlink(join(stage, proposedName))
  await rmdir(stage)
}

async function recoverStage(
  workspace: SkillWorkspace,
  root: SkillRoot,
  row: SkillChangeProposal,
  signal: AbortSignal,
) {
  const stage = proposalStage(root, row.id)
  if (!(await existing(stage))) return
  const owned = await checkedDirectory(stage)
  const identity = await checkedDirectory(root.path)
  const verify = async () => {
    await verifyRoot(workspace, root, identity)
    const info = await checkedDirectory(stage)
    if (owned.dev !== info.dev || owned.ino !== info.ino) uncertain()
  }
  if (row.operation === 'update') {
    await recoverUpdate(root, stage, row, signal, verify)
    return
  }
  if (row.operation === 'delete') {
    if (await targetExists(root, row.name, signal)) uncertain()
    await verifyDelete(stage, row, signal)
  } else {
    if (await hasSupportingEntries(stage)) uncertain()
    const staged = await readDirectory(stage, signal)
    if (staged.length && validateUniversalSkill(staged, row.name).contentHash !== row.proposedHash)
      uncertain()
  }
  await verify()
  signal.throwIfAborted()
  if (await existing(join(stage, 'SKILL.md'))) await unlink(join(stage, 'SKILL.md'))
  await rmdir(stage)
}

export async function reconcileProposal(
  workspace: SkillWorkspace,
  row: SkillChangeProposal,
  signal: AbortSignal,
) {
  const repo = workspace.repository
  try {
    await checkWorkspace(workspace, row)
    const root = await resolveSkillRoot(workspace, row.scope)
    const deleteRoot =
      row.operation === 'delete' && root ? await checkedDirectory(root.path) : undefined
    if (root) await recoverStage(workspace, root, row, signal)
    const state = await diskState(workspace, row, signal)
    if (row.operation === 'delete' && !state) {
      // A missing or inaccessible root is not evidence of a completed deletion.
      if (!root || !deleteRoot) uncertain()
      await verifyRoot(workspace, root, deleteRoot)
    }
    signal.throwIfAborted()
    if (
      row.operation === 'delete'
        ? !state
        : state !== null &&
          state.skill.contentHash === row.proposedHash &&
          (row.operation !== 'create' || !state.hasSupportingFiles)
    ) {
      settlePreference(workspace, row, state?.root)
      repo.settleProposal(row.id, 'applied')
    } else if ((state?.skill.contentHash ?? null) === row.expectedHash) {
      repo.settleProposal(row.id, 'failed', 'Interrupted before completion.')
    } else uncertain()
  } catch {
    repo.settleProposal(row.id, 'recovery_required', recovery)
  }
}
