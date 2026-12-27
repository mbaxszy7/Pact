import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'

import type { PactSkillsRepository } from '@pact/persistence'

import {
  SKILL_CATALOG_BYTES,
  SKILL_CATALOG_ITEMS,
  UNIVERSAL_SKILL_MAX_DEPTH,
  UNIVERSAL_SKILL_MAX_FILES,
  UNIVERSAL_SKILL_MAX_FILE_BYTES,
  UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES,
  UNIVERSAL_SKILL_MAX_TOTAL_BYTES,
  universalSkillNameSchema,
  universalSkillSchema,
  type UniversalSkill,
  type UniversalSkillScope,
} from '@pact/contracts'

import type { WorkspaceChanges } from '../../workspace-changes/workspace-changes'

import { overlapsNativeSkills } from './native-roots'
import { isSkillPath, portableSkillPath, validateUniversalSkill } from './validator'

export interface PactSkillStorage {
  readonly fetchImpl?: typeof fetch
  readonly globalSkillsDir: string
  readonly repository: Pick<
    PactSkillsRepository,
    | 'get'
    | 'upsertApproval'
    | 'upsertEnabled'
    | 'deletePreference'
    | 'getById'
    | 'claimApplying'
    | 'settleProposal'
    | 'expireStaleProposals'
    | 'listApplyingForRecovery'
    | 'createOrGetIdempotent'
  >
  readonly workspaceChanges?: Pick<
    WorkspaceChanges,
    'runProtectedProjectWrite' | 'hasActiveWriteOps'
  >
}

export interface SkillWorkspace extends PactSkillStorage {
  readonly project?: {
    readonly projectId: string
    readonly effectiveCwd: string
    readonly generation?: number
    readonly sessionId?: string | undefined
  }
}

export interface SkillReadOwner {
  controller: AbortController
  task: Promise<void>
}

// Cancellation settles the caller immediately. The coordinator retains the physical
// owner until all handles have been closed, including on a stalled filesystem.
export function runSkillRead<T>(
  milliseconds: number,
  read: (signal: AbortSignal) => Promise<T>,
  track?: (owner: SkillReadOwner, result: Promise<T>) => void,
): Promise<T> {
  const controller = new AbortController()
  const { signal } = controller
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(new Error('Skill read cancelled or timed out.'))
  signal.addEventListener('abort', abort, { once: true })
  const deadline = performance.now() + milliseconds
  const timer = setTimeout(() => controller.abort(), milliseconds)
  const result = read(signal)
    .then((value) => {
      signal.throwIfAborted()
      if (performance.now() >= deadline) throw new Error('Skill read timed out.')
      return value
    })
    .finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    })
  const response = Promise.race([result, cancelled.promise])
  track?.(
    {
      controller,
      task: result.then(
        () => undefined,
        () => undefined,
      ),
    },
    response,
  )
  return response
}

export interface SkillRoot {
  scope: UniversalSkillScope
  scopeKey: string
  path: string
}

export async function isSameCanonicalFile(pathA: string, pathB: string): Promise<boolean> {
  if (!isAbsolute(pathA) || !isAbsolute(pathB)) return false
  try {
    if ((await overlapsNativeSkills(pathA, false)) || (await overlapsNativeSkills(pathB, false)))
      return false
    const a = await realpath(pathA)
    const b = await realpath(pathB)
    if (relative(a, b) !== '') return false
    const left = await stat(a)
    const right = await stat(b)
    return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino
  } catch {
    return false
  }
}

async function checkedEntry(path: string): Promise<Stats> {
  const info = await lstat(path)
  if (
    info.isSymbolicLink() ||
    (!info.isFile() && !info.isDirectory()) ||
    relative(path, await realpath(path)) !== ''
  )
    throw new Error('Unsafe Skill directory entry.')
  return info
}

export async function checkedDirectory(path: string, create = false): Promise<Stats> {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
  }
  const info = await checkedEntry(path)
  if (!info.isDirectory()) throw new Error('Expected a Skill directory.')
  return info
}

export async function resolveSkillRoot(
  workspace: SkillWorkspace,
  scope: UniversalSkillScope,
  create = false,
): Promise<SkillRoot | undefined> {
  const { project, globalSkillsDir } = workspace
  if (scope === 'project' && !project) return undefined
  const base = scope === 'global' ? dirname(globalSkillsDir) : project!.effectiveCwd
  if (!isAbsolute(base) || (scope === 'global' && !isSkillPath(basename(globalSkillsDir))))
    throw new Error('Invalid Skill root.')
  if (
    await overlapsNativeSkills(
      scope === 'project' ? join(base, '.agents', 'skills') : globalSkillsDir,
      true,
      project?.effectiveCwd,
    )
  )
    return undefined
  try {
    const canonical = await realpath(base)
    if (
      (await lstat(base)).isSymbolicLink() ||
      (scope === 'project' && relative(canonical, base) !== '')
    )
      throw new Error('Skill root changed.')
    const parent = scope === 'project' ? join(canonical, '.agents') : canonical
    const path = join(parent, scope === 'global' ? basename(globalSkillsDir) : 'skills')
    await checkedDirectory(parent, create && scope === 'project')
    await checkedDirectory(path, create)
    return {
      scope,
      scopeKey: scope === 'global' ? 'global' : `project:${project!.projectId}`,
      path,
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function assertStable(before: Stats, after: Stats): void {
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.ctimeMs !== after.ctimeMs ||
    before.mtimeMs !== after.mtimeMs
  )
    throw new Error('Skill changed during read.')
}

async function readFileBytes(path: string, info: Stats, signal: AbortSignal): Promise<Buffer> {
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    assertStable(info, await file.stat())
    assertStable(info, await checkedEntry(path))
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Each read advances the same bounded descriptor.
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('Skill file size changed.')
    assertStable(info, await file.stat())
    assertStable(info, await checkedEntry(path))
    return bytes.subarray(0, offset)
  } finally {
    await file.close()
  }
}

export interface DiskFile {
  path: string
  content: Buffer
  updatedAt: string
}

export async function readLocalSkillFiles(directory: string, signal: AbortSignal, cwd?: string) {
  if (
    !isAbsolute(directory) ||
    (await overlapsNativeSkills(directory, true, cwd)) ||
    !isSkillPath(basename(directory))
  )
    throw new Error('Unsafe Skill source.')
  signal.throwIfAborted()
  const root = await realpath(directory)
  if ((await lstat(directory)).isSymbolicLink() || relative(root, directory) !== '')
    throw new Error('Unsafe Skill source.')
  return readDirectory(root, signal)
}

export async function readDirectory(
  root: string,
  signal: AbortSignal,
  directories?: string[],
  paired?: Stats,
): Promise<DiskFile[]> {
  const files: DiskFile[] = []
  const observed = new Map<string, Stats>()
  const paths = new Set<string>()
  let total = 0
  async function visit(prefix: string, dir: Stats): Promise<void> {
    const path = join(root, prefix)
    observed.set(path, dir)
    for await (const entry of await opendir(path)) {
      signal.throwIfAborted()
      const name = prefix ? prefix + '/' + entry.name : entry.name
      const key = portableSkillPath(name)
      if (
        !isSkillPath(name) ||
        paths.has(key) ||
        paths.size >= UNIVERSAL_SKILL_MAX_FILES * UNIVERSAL_SKILL_MAX_DEPTH
      )
        throw new Error('Unsafe, conflicting or excessive Skill paths.')
      paths.add(key)
      const absolute = join(root, name)
      const info = await checkedEntry(absolute)
      if (info.isDirectory()) {
        await visit(name, info)
        directories?.push(name)
        continue
      }
      observed.set(absolute, info)
      total += info.size
      if (
        (info.nlink !== 1 &&
          !(
            paired &&
            info.nlink === 2 &&
            info.ino === paired.ino &&
            info.dev === paired.dev &&
            (name === 'SKILL.md' || name === 'proposed-SKILL.md' || name === 'backup-SKILL.md')
          )) ||
        files.length >= UNIVERSAL_SKILL_MAX_FILES ||
        info.size > UNIVERSAL_SKILL_MAX_FILE_BYTES ||
        (name === 'SKILL.md' && info.size > UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES) ||
        total > UNIVERSAL_SKILL_MAX_TOTAL_BYTES
      )
        throw new Error('Unsafe or oversized Skill file.')
      files.push({
        path: name,
        content: await readFileBytes(absolute, info, signal),
        updatedAt: info.mtime.toISOString(),
      })
    }
  }
  await visit('', await checkedDirectory(root))
  // An earlier file can change while a later sibling is being read. Check the
  // complete tree again before using its manifest for approval or preview.
  for (const [path, info] of observed) {
    signal.throwIfAborted()
    // oxlint-disable-next-line no-await-in-loop -- Keep a single filesystem operation in flight.
    assertStable(info, await checkedEntry(path))
  }
  return files
}

export async function inspectSkill(
  workspace: SkillWorkspace,
  root: SkillRoot,
  name: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  universalSkillNameSchema.parse(name)
  // A case-insensitive lookup alone cannot prove the on-disk spelling. Stream
  // the bounded directory instead of allocating every entry for one preview.
  let visited = 0
  let found = false
  for await (const entry of await opendir(root.path)) {
    signal.throwIfAborted()
    if (++visited > SKILL_CATALOG_ITEMS) throw new Error('Skill catalog item limit exceeded.')
    if (entry.name === name && entry.isDirectory()) {
      found = true
      break
    }
  }
  if (!found) throw new Error('Skill changed. Refresh the catalog.')
  return inspectListedSkill(workspace, root, name, signal)
}

async function inspectListedSkill(
  workspace: SkillWorkspace,
  root: SkillRoot,
  name: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  universalSkillNameSchema.parse(name)
  if (!isSkillPath(name)) throw new Error('Invalid Skill name.')
  const files = await readDirectory(join(root.path, name), signal)
  signal.throwIfAborted()
  const check = validateUniversalSkill(files, name)
  if (!check.valid || !check.contentHash) throw new Error('Invalid Skill package.')
  const pref = workspace.repository.get(root.scopeKey, name)
  const skill = universalSkillSchema.parse({
    origin: 'universal',
    // A selection names the reviewed revision. Scope and name identify the source.
    id: check.contentHash,
    scope: root.scope,
    name,
    description: check.description,
    contentHash: check.contentHash,
    files: check.files,
    hasScripts: check.hasScripts,
    enabled: pref?.enabled ?? true,
    approved: root.scope === 'global' || pref?.approvedContentHash === check.contentHash,
    ...(pref?.source ? { source: pref.source } : {}),
  })
  return { skill, files, findings: check.findings }
}

export function isUniversalSkillEligible(skill: UniversalSkill): boolean {
  return skill.enabled && skill.approved && !skill.shadowedByProject
}

export interface UniversalSkillCatalog {
  skills: UniversalSkill[]
  rejected: number
}

// Either flag can push its item over the byte limit. Keep the surviving
// projection unchanged if the other one is rejected.
function markOverrides(project: UniversalSkill, global: UniversalSkill) {
  const overriding = universalSkillSchema.safeParse({ ...project, overridesGlobal: true })
  if (!overriding.success) return { project: undefined, global }
  const shadowed = universalSkillSchema.safeParse({ ...global, shadowedByProject: true })
  if (!shadowed.success) return { project, global: undefined }
  return { project: overriding.data, global: shadowed.data }
}

export function discoverUniversalSkills(
  workspace: SkillWorkspace,
  track?: (owner: SkillReadOwner, result: Promise<UniversalSkillCatalog>) => void,
  projectOnly = false,
  admission?: {
    names: ReadonlySet<string>
    capture: (skill: UniversalSkill, markdown: Buffer) => void
  },
): Promise<UniversalSkillCatalog> {
  return runSkillRead(
    10_000,
    async (signal) => {
      const projects = new Map<string, UniversalSkill>()
      const globals: UniversalSkill[] = []
      let rejected = 0
      let visited = 0
      let bytes = 0
      for (const scope of ['project', 'global'] as const) {
        if (projectOnly && scope === 'global') continue
        let root: SkillRoot | undefined
        try {
          // oxlint-disable-next-line no-await-in-loop -- Project precedence and a single scan budget.
          root = await resolveSkillRoot(workspace, scope)
        } catch (error) {
          signal.throwIfAborted()
          if (scope === 'global') throw error
          rejected++
          continue
        }
        if (!root) continue
        const names = new Map<string, string | null>()
        // oxlint-disable-next-line no-await-in-loop -- Only one root is enumerated at a time.
        for await (const entry of await opendir(root.path)) {
          signal.throwIfAborted()
          if (++visited > SKILL_CATALOG_ITEMS) throw new Error('Skill catalog item limit exceeded.')
          if (entry.name.startsWith('.pact-staging-')) continue
          if (!entry.isDirectory()) {
            if (entry.isSymbolicLink()) rejected++
            continue
          }
          const key = portableSkillPath(entry.name)
          if (admission && !admission.names.has(key)) continue
          if (names.has(key)) {
            rejected += names.get(key) === null ? 1 : 2
            names.set(key, null)
          } else names.set(key, entry.name)
        }
        const ordered = [...names.values()]
          .filter((name) => name !== null)
          .toSorted((a, b) => (a < b ? -1 : a === b ? 0 : 1))
        for (const name of ordered) {
          let inspected: Awaited<ReturnType<typeof inspectListedSkill>>
          try {
            // oxlint-disable-next-line no-await-in-loop -- Retain at most one package of file bytes.
            inspected = await inspectListedSkill(workspace, root, name, signal)
          } catch {
            signal.throwIfAborted()
            rejected++
            continue
          }
          let { skill } = inspected
          if (projectOnly && !skill.approved) continue
          if (admission && skill.enabled && skill.approved)
            admission.capture(
              skill,
              inspected.files.find((file) => file.path === 'SKILL.md')!.content,
            )
          const key = portableSkillPath(name)
          const project = projects.get(key)
          if (scope === 'project') projects.set(key, skill)
          else if (!project) globals.push(skill)
          else {
            const pair = markOverrides(project, skill)
            if (!pair.global) {
              rejected++
              continue
            }
            bytes -= Buffer.byteLength(JSON.stringify(project))
            if (pair.project) {
              projects.set(key, pair.project)
              bytes += Buffer.byteLength(JSON.stringify(pair.project))
            } else {
              projects.delete(key)
              rejected++
            }
            skill = pair.global
            globals.push(skill)
          }
          bytes += Buffer.byteLength(JSON.stringify(skill))
          if (bytes > SKILL_CATALOG_BYTES) throw new Error('Skill catalog byte limit exceeded.')
        }
      }
      const result = { skills: [...projects.values(), ...globals], rejected }
      if (Buffer.byteLength(JSON.stringify(result)) > SKILL_CATALOG_BYTES)
        throw new Error('Skill catalog byte limit exceeded.')
      return result
    },
    track,
  )
}
