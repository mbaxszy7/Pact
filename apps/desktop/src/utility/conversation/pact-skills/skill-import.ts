import { randomUUID } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  rename,
  rm,
  rmdir,
  writeFile,
  unlink,
} from 'node:fs/promises'
import { basename, join } from 'node:path'

import {
  SKILL_CATALOG_ITEMS,
  universalSkillNameSchema,
  universalSkillSchema,
  type AppError,
  type CreateBlankUniversalSkillInput,
  type DeleteUniversalSkillInput,
  type InspectLocalSkillDirectoryInput,
  type ReadSkillImportReviewFileInput,
  type UniversalSkill,
  type UniversalSkillImportReview,
  type UniversalSkillScope,
} from '@pact/contracts'

import {
  checkedDirectory,
  inspectSkill,
  readDirectory,
  readLocalSkillFiles,
  resolveSkillRoot,
  type DiskFile,
  type SkillRoot,
  type SkillWorkspace,
} from './catalog'
import {
  decodeSkillText,
  isSkillPath,
  portableSkillPath,
  validateUniversalSkill,
} from './validator'

const REVIEW_TTL_MS = 5 * 60_000
export class SkillFailure extends Error {
  constructor(
    readonly code: AppError['code'],
    message: string,
  ) {
    super(message)
  }
}

function conflict(): never {
  throw new SkillFailure('CONFLICT', 'A Skill already exists at this target.')
}

export async function targetExists(root: SkillRoot, name: string, signal: AbortSignal) {
  const key = portableSkillPath(name)
  let visited = 0
  for await (const entry of await opendir(root.path)) {
    signal.throwIfAborted()
    if (++visited > SKILL_CATALOG_ITEMS)
      throw new SkillFailure('VALIDATION', 'Skill catalog item limit exceeded.')
    if (portableSkillPath(entry.name) === key) return true
  }
  return false
}

export function validated(
  files: DiskFile[],
  name: string | undefined,
  scope: UniversalSkillScope,
  origin:
    | 'local'
    | 'blank'
    | 'agent'
    | { kind: 'github' | 'skills_sh'; repo: string; commit: string },
) {
  const result = validateUniversalSkill(files, name)
  if (
    !result.valid ||
    !result.contentHash ||
    !result.name ||
    !result.description ||
    result.findings.some((f) => f.severity === 'blocking')
  )
    throw new SkillFailure(
      'VALIDATION',
      result.findings.find((f) => f.severity === 'blocking')?.message ?? 'Invalid Skill package.',
    )
  const { description, contentHash, hasScripts } = result
  const source = typeof origin === 'string' ? { kind: origin } : origin
  const metadata = universalSkillSchema.safeParse({
    origin: 'universal',
    id: contentHash,
    scope,
    name: result.name,
    description,
    contentHash,
    hasScripts,
    enabled: true,
    approved: true,
    files: result.files,
    source: { ...source, installedAt: new Date().toISOString() },
  })
  if (!metadata.success)
    throw new SkillFailure('VALIDATION', 'Skill metadata exceeds the 8 KiB catalog limit.')
  return {
    files,
    name: result.name,
    contentHash,
    description,
    hasScripts,
    findings: result.findings,
    paths: result.files,
    source,
  }
}
type Snapshot = ReturnType<typeof validated>

function targetKey(workspace: SkillWorkspace, scope: UniversalSkillScope) {
  const target = workspace.project
  return scope === 'global'
    ? 'global'
    : JSON.stringify([
        target?.projectId,
        target?.sessionId,
        target?.effectiveCwd,
        target?.generation,
      ])
}

export class SkillImports {
  private review?:
    | { id: string; target: string; snapshot: Snapshot; expires: number; timer: NodeJS.Timeout }
    | undefined
  private operation?: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false

  isBusy(): boolean {
    return this.operation !== undefined
  }

  async exclusive<T>(
    work: (signal: AbortSignal) => Promise<T>,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    if (this.disposed) throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Skill storage is closing.')
    if (this.operation)
      throw new SkillFailure('WORKSPACE_BUSY', 'A Skill operation is still in progress.')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    const onExternalAbort = () => controller.abort()
    if (externalSignal?.aborted) controller.abort()
    else externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    const done = Promise.withResolvers<void>()
    this.operation = { controller, done: done.promise }
    try {
      return await work(controller.signal)
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof SkillFailure))
        throw new SkillFailure('TIMEOUT', 'Skill operation cancelled or timed out.')
      throw error
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
      this.operation = undefined
      done.resolve()
    }
  }

  async inspectLocalSkillDirectory(
    workspace: SkillWorkspace,
    input: InspectLocalSkillDirectoryInput,
    signal: AbortSignal,
  ): Promise<UniversalSkillImportReview> {
    return this.inspect(workspace, input.targetScope, signal, async () => {
      const files = await readLocalSkillFiles(
        input.directoryPath,
        signal,
        workspace.project?.effectiveCwd,
      )
      return validated(files, basename(input.directoryPath), input.targetScope, 'local')
    })
  }

  async inspect(
    workspace: SkillWorkspace,
    scope: UniversalSkillScope,
    signal: AbortSignal,
    load: () => Promise<Snapshot>,
  ): Promise<UniversalSkillImportReview> {
    if (this.review && this.review.expires > Date.now())
      throw new SkillFailure('CONFLICT', 'Discard the current Skill review first.')
    this.discard()
    const snapshot = await load()
    const { files, source } = snapshot
    const root = await resolveSkillRoot(workspace, scope)
    const conflictExists = root ? await targetExists(root, snapshot.name, signal) : false
    const skillMarkdown = decodeSkillText(files.find((file) => file.path === 'SKILL.md')!.content)
    signal.throwIfAborted()
    const id = randomUUID()
    const expires = Date.now() + REVIEW_TTL_MS
    const timer = setTimeout(() => this.discard(id), REVIEW_TTL_MS)
    timer.unref()
    this.review = { id, expires, timer, target: targetKey(workspace, scope), snapshot }
    return {
      canceled: false,
      reviewId: id,
      ...('repo' in source
        ? { sourceKind: source.kind, sourceRepo: source.repo, sourceCommit: source.commit }
        : { sourceKind: 'local' as const }),
      name: snapshot.name,
      description: snapshot.description,
      contentHash: snapshot.contentHash,
      hasScripts: snapshot.hasScripts,
      files: [...snapshot.paths],
      skillMarkdown,
      findings: structuredClone(snapshot.findings),
      conflictExists,
      expiresAt: new Date(expires).toISOString(),
    }
  }

  private lookup(id: string) {
    if (this.review && this.review.expires <= Date.now()) this.discard()
    if (!this.review || this.review.id !== id)
      throw new SkillFailure('CONFLICT', 'Skill review expired or unavailable.')
    return this.review
  }

  readReviewFile({ reviewId, relativePath }: ReadSkillImportReviewFileInput) {
    const file = this.lookup(reviewId).snapshot.files.find((entry) => entry.path === relativePath)
    if (!file) throw new SkillFailure('VALIDATION', 'File is not part of this Skill review.')
    const info = { reviewId, relativePath, sizeBytes: file.content.byteLength }
    try {
      return { ...info, isText: true, content: decodeSkillText(file.content) }
    } catch {
      return { ...info, isText: false, content: '' }
    }
  }

  peek(id: string, workspace: SkillWorkspace, scope: UniversalSkillScope) {
    const review = this.lookup(id)
    if (review.target !== targetKey(workspace, scope))
      throw new SkillFailure('CONFLICT', 'Skill installation target changed.')
    return review.snapshot
  }

  discard(id?: string) {
    if (this.review && (!id || this.review.id === id)) {
      clearTimeout(this.review.timer)
      this.review = undefined
    }
    return { discarded: true as const }
  }

  async dispose() {
    this.disposed = true
    this.operation?.controller.abort()
    this.discard()
    await this.operation?.done
  }
}

export function createBlankSkill(input: CreateBlankUniversalSkillInput) {
  const content = Buffer.from(
    [
      '---',
      'name: ' + JSON.stringify(input.name),
      'description: ' + JSON.stringify(input.description),
      '---',
      input.body,
    ].join('\n'),
  )
  return validated(
    [{ path: 'SKILL.md', content, updatedAt: new Date().toISOString() }],
    input.name,
    input.scope,
    'blank',
  )
}

export async function verifyRoot(
  workspace: SkillWorkspace,
  root: SkillRoot,
  identity: Awaited<ReturnType<typeof checkedDirectory>>,
) {
  const latest = await resolveSkillRoot(workspace, root.scope)
  if (!latest || latest.path !== root.path)
    throw new SkillFailure('CONFLICT', 'Skill root changed.')
  const info = await checkedDirectory(root.path)
  if (info.dev !== identity.dev || info.ino !== identity.ino)
    throw new SkillFailure('CONFLICT', 'Skill root changed.')
}

// POSIX rename may replace an existing empty directory. Reserve the exact name
// with mkdir first. Windows directory rename already refuses an occupied target.
export async function publishExclusive(stage: string, target: string, signal: AbortSignal) {
  if (process.platform === 'win32') {
    await rename(stage, target)
    return
  }
  await mkdir(target, { mode: 0o700 })
  const reserved = await checkedDirectory(target)
  try {
    signal.throwIfAborted()
    await rename(stage, target)
  } catch (error) {
    const current = await lstat(target).catch(() => undefined)
    if (current?.dev === reserved.dev && current.ino === reserved.ino)
      await rmdir(target).catch(() => undefined)
    throw error
  }
}

export function proposalStage(root: SkillRoot, id: string) {
  const name = '.pact-staging-proposal-' + id
  if (!isSkillPath(name) || name.includes('/'))
    throw new SkillFailure('VALIDATION', 'Invalid proposal identity.')
  return join(root.path, name)
}

export function approveInstalledSkill(
  workspace: SkillWorkspace,
  root: SkillRoot,
  name: string,
  hash: string,
  source: NonNullable<UniversalSkill['source']>,
  create: boolean,
) {
  workspace.repository.upsertApproval(root.scopeKey, name, hash, source)
  if (create) workspace.repository.upsertEnabled(root.scopeKey, name, true)
}

export async function publishSkillDirectory(
  workspace: SkillWorkspace,
  scope: UniversalSkillScope,
  snapshot: Snapshot,
  signal: AbortSignal,
  proposalId?: string,
): Promise<UniversalSkill> {
  signal.throwIfAborted()
  const name = universalSkillNameSchema.parse(snapshot.name)
  if (snapshot.findings.some((f) => f.severity === 'blocking'))
    throw new SkillFailure('VALIDATION', 'Skill review contains blocking findings.')
  const root = await resolveSkillRoot(workspace, scope, true)
  if (!root) throw new SkillFailure('PERMISSION_DENIED', 'Skill target is unavailable.')
  const identity = await checkedDirectory(root.path)
  if (await targetExists(root, name, signal)) conflict()
  signal.throwIfAborted()
  const stage = proposalId
    ? proposalStage(root, proposalId)
    : await mkdtemp(join(root.path, '.pact-staging-'))
  if (proposalId) await mkdir(stage, { mode: 0o700 })
  let published = false
  const staged = await checkedDirectory(stage)
  const assertStaged = async () => {
    const current = await checkedDirectory(stage)
    if (current.ino !== staged.ino || current.dev !== staged.dev)
      throw new SkillFailure('CONFLICT', 'Skill staging directory changed.')
  }
  try {
    for (const file of snapshot.files) {
      signal.throwIfAborted()
      if (!isSkillPath(file.path)) throw new SkillFailure('VALIDATION', 'Unsafe Skill path.')
      // oxlint-disable-next-line no-await-in-loop -- Recheck the owned staging root for each file.
      await assertStaged()
      const parts = file.path.split('/')
      let parent = stage
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part)
        // oxlint-disable-next-line no-await-in-loop -- Never create through an unchecked intermediate directory.
        await checkedDirectory(parent, true)
      }
      const path = join(stage, file.path)
      // oxlint-disable-next-line no-await-in-loop -- Only one file handle is active.
      await writeFile(path, file.content, { flag: 'wx', mode: 0o600, signal })
    }
    if (await targetExists(root, name, signal)) conflict()
    await verifyRoot(workspace, root, identity)
    await assertStaged()
    signal.throwIfAborted()
    await publishExclusive(stage, join(root.path, name), signal)
    published = true
    // After publication, finish verification and persistence even if shutdown was requested.
    const { skill } = await inspectSkill(workspace, root, name, new AbortController().signal)
    if (skill.contentHash !== snapshot.contentHash)
      throw new SkillFailure('CONFLICT', 'Published Skill changed on disk.')
    const source = { ...snapshot.source, installedAt: new Date().toISOString() }
    approveInstalledSkill(workspace, root, name, skill.contentHash, source, true)
    return universalSkillSchema.parse({ ...skill, enabled: true, approved: true, source })
  } catch (error) {
    if (published)
      throw new SkillFailure(
        'UNCERTAIN',
        'The Skill was published. Refresh before making further changes.',
      )
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') conflict()
      if (
        process.platform === 'win32' &&
        (error.code === 'EPERM' || error.code === 'EACCES') &&
        (await targetExists(root, name, new AbortController().signal).catch(() => false))
      )
        conflict()
    }
    throw error
  } finally {
    if (!published) {
      try {
        await verifyRoot(workspace, root, identity)
        await assertStaged()
        if (proposalId) {
          await unlink(join(stage, 'SKILL.md')).catch(() => undefined)
          await rmdir(stage)
        } else await rm(stage, { recursive: true, force: true })
      } catch {
        // Preserve the publication error. Never remove an unverified staging directory.
      }
    }
  }
}

export async function deleteSkillDirectory(
  workspace: SkillWorkspace,
  input: DeleteUniversalSkillInput,
  signal: AbortSignal,
) {
  const root = await resolveSkillRoot(workspace, input.scope)
  if (!root) throw new SkillFailure('CONFLICT', 'Skill directory is unavailable.')
  const identity = await checkedDirectory(root.path)
  const target = join(root.path, universalSkillNameSchema.parse(input.name))
  const original = await checkedDirectory(target)
  const { skill } = await inspectSkill(workspace, root, input.name, signal)
  if (input.expectedContentHash && input.expectedContentHash !== skill.contentHash)
    throw new SkillFailure('CONFLICT', 'Skill changed on disk. Review it again before deleting.')
  await verifyRoot(workspace, root, identity)
  const current = await checkedDirectory(target)
  if (current.ino !== original.ino || current.dev !== original.dev)
    throw new SkillFailure('CONFLICT', 'Skill directory changed.')
  signal.throwIfAborted()
  const stage = join(root.path, '.pact-staging-delete-' + randomUUID())
  await rename(target, stage)
  let deleting = false
  try {
    await verifyRoot(workspace, root, identity)
    const moved = await checkedDirectory(stage)
    if (moved.dev !== original.dev || moved.ino !== original.ino) conflict()
    const directories: string[] = []
    const files = await readDirectory(stage, signal, directories)
    const manifest = validateUniversalSkill(files, input.name)
    if (manifest.contentHash !== skill.contentHash || !manifest.valid) conflict()
    signal.throwIfAborted()
    deleting = true
    // Only remove the verified manifest. Unexpected additions keep the staging directory alive.
    for (const path of manifest.files) {
      // oxlint-disable-next-line no-await-in-loop -- Serialize removal inside the isolated directory.
      await unlink(join(stage, path))
    }
    for (const path of directories) {
      // oxlint-disable-next-line no-await-in-loop -- Children must be removed before their parents.
      await rmdir(join(stage, path))
    }
    await rmdir(stage)
    workspace.repository.deletePreference(root.scopeKey, input.name)
  } catch {
    if (!deleting) {
      try {
        await verifyRoot(workspace, root, identity)
        await publishExclusive(stage, target, new AbortController().signal)
      } catch {
        throw new SkillFailure(
          'UNCERTAIN',
          'Skill deletion requires inspection of the staged directory.',
        )
      }
      throw new SkillFailure('CONFLICT', 'Skill changed before deletion. Review it again.')
    }
    throw new SkillFailure(
      'UNCERTAIN',
      'Skill deletion could not be confirmed. Refresh before making further changes.',
    )
  }
  return { deleted: true as const }
}
