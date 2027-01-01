import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { PactDatabase } from '@pact/persistence'

import {
  hasWindowsReservedDeviceSegment,
  isRemoteSensitivePath,
  isUncOrDevicePath,
  validateRemoteWorkspaceRelativePath,
} from '@pact/contracts'

import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'

import {
  validateRemoteScopedRelativePath,
  verifyGitWorktreeRoot,
} from '../workspace-changes/git-checkpoint-store'
import { isPathInsideRoot } from '../workspace-changes/workspace-git'

export function safePath(file: string) {
  if (
    !isAbsolute(file) ||
    isUncOrDevicePath(file) ||
    hasWindowsReservedDeviceSegment(file) ||
    /[\0\r\n]/u.test(file) ||
    file.replace(/^[a-z]:/iu, '').includes(':')
  )
    return false
  return !isRemoteSensitivePath(file)
}
export function validateWorkspaceRootAdmission(effectiveCwd: string, repoPrefix: string) {
  for (let p = effectiveCwd; ; p = dirname(p)) {
    if (isRemoteSensitivePath(p) || isRemoteSensitivePath(basename(p)))
      throw new Error('Unsafe workspace ancestor')
    if (dirname(p) === p) break
  }
  const prefix = repoPrefix.replace(/\/+$/u, '')
  if (
    !safePath(effectiveCwd) ||
    effectiveCwd.split(sep).some((part) => part.toLowerCase() === '.git') ||
    resolve(effectiveCwd) !== effectiveCwd ||
    dirname(effectiveCwd) === effectiveCwd
  )
    throw new Error('Unsafe workspace')
  if (prefix) {
    if (
      !validateRemoteWorkspaceRelativePath(prefix).ok ||
      prefix.includes('\\') ||
      isRemoteSensitivePath(prefix)
    )
      throw new Error('Unsafe project prefix')
    let projected = ''
    for (const part of prefix.split('/')) {
      projected += part
      if (isRemoteSensitivePath(projected) || isRemoteSensitivePath(part))
        throw new Error('Unsafe project ancestor')
      projected += '/'
    }
  }
  return prefix ? prefix + '/' : ''
}

export async function workspaceScope(
  db: PactDatabase,
  manager: SessionWorktreeManager,
  sessionId: string,
  signal: AbortSignal,
) {
  await manager.assertSessionWorkspacePresent(sessionId)
  const session = db.sessionRepository.find(sessionId)
  const project = session && db.projectCatalogRepository.find(session.projectId)
  if (!session || !project || project.archivedAt || session.archivedAt)
    throw new Error('Workspace unavailable')
  const root = manager.resolveSessionWorkspaceRoot(session, project)
  const cwd = root.effectiveCwd
  validateWorkspaceRootAdmission(cwd, '')
  if ((await realpath(cwd)) !== cwd) throw new Error('Workspace redirected')
  const git =
    project.kind === 'git' || root.isIsolatedWorktree
      ? await verifyGitWorktreeRoot(cwd, signal, {
          allowSubdirectory: true,
          requireCanonicalMatch: true,
        })
      : undefined
  const repoPrefix = validateWorkspaceRootAdmission(cwd, git?.repoPrefix ?? '')
  const repoRoot = git?.topLevel ?? cwd
  const info = await lstat(cwd, { bigint: true })
  if (!info.isDirectory() || dirname(repoRoot) === repoRoot || repoRoot === homedir())
    throw new Error('Invalid workspace')
  const assertPresent = async () => {
    await manager.assertSessionWorkspacePresent(sessionId)
    const live = db.sessionRepository.find(sessionId)
    const catalog = live && db.projectCatalogRepository.find(live.projectId)
    if (!live || live.archivedAt || !catalog || catalog.archivedAt || catalog.id !== project.id)
      throw new Error('Workspace unavailable')
    const binding = manager.resolveSessionWorkspaceRoot(live, catalog)
    if (binding.effectiveCwd !== cwd || binding.worktreeId !== root.worktreeId)
      throw new Error('Workspace changed')
    await assertDirectoryPresent()
  }
  const assertDirectoryPresent = async () => {
    const current = await lstat(cwd, { bigint: true })
    if (
      !current.isDirectory() ||
      current.ino !== info.ino ||
      current.dev !== info.dev ||
      current.birthtimeNs !== info.birthtimeNs ||
      (await realpath(cwd)) !== cwd
    )
      throw new Error('Workspace replaced')
  }
  const workspaceGeneration = createHash('sha256')
    .update(
      JSON.stringify([
        project.id,
        cwd,
        repoRoot,
        root.worktreeId,
        String(info.dev),
        String(info.ino),
        String(info.birthtimeNs),
      ]),
    )
    .digest('hex')
  signal.throwIfAborted()
  return {
    sessionId,
    projectId: project.id,
    cwd,
    repoRoot,
    repoPrefix,
    workspaceGeneration,
    assertPresent,
    assertDirectoryPresent,
    blockedRoots: [
      repoRoot,
      project.directoryPath,
      ...manager.listWorktreePathsForProject(project.id),
    ],
  }
}

export type ServerWorkspaceScope = Awaited<ReturnType<typeof workspaceScope>>
export type WorkspaceScope = Omit<ServerWorkspaceScope, 'assertDirectoryPresent'>
export function scopedRelative(scope: WorkspaceScope, file: string) {
  const path = relative(scope.cwd, file).split(sep).join('/')
  if (
    !safePath(file) ||
    !isPathInsideRoot(file, scope.cwd) ||
    !validateRemoteScopedRelativePath(path, scope.repoPrefix).ok ||
    path.includes('\\') ||
    path.split('/').some((v) => v.toLowerCase() === '.git')
  )
    return undefined
  return path
}

export function identity(s: BigIntStats) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
}
export async function verifiedBytes(
  file: string,
  limit: number,
  expected?: string,
  consume?: (chunk: Buffer) => void,
) {
  if (!safePath(file) || (await realpath(file)) !== file) throw new Error('Unsafe file')
  const before = await lstat(file, { bigint: true })
  if (!before.isFile() || before.size > limit || (expected && identity(before) !== expected))
    throw new Error('Invalid file')
  const fd = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const info = await fd.stat({ bigint: true })
    if (!info.isFile() || info.size > limit || identity(info) !== identity(before))
      throw new Error('File changed')
    const size = Number(info.size)
    const data = Buffer.alloc(consume ? Math.min(size, 65536) : size)
    let offset = 0
    while (offset < size) {
      // oxlint-disable-next-line no-await-in-loop -- A short read determines the offset for the next read on the same descriptor.
      const { bytesRead } = await fd.read(
        data,
        consume ? 0 : offset,
        Math.min(data.length, size - offset),
        offset,
      )
      if (!bytesRead) throw new Error('Unexpected end of file')
      consume?.(data.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (
      identity(await fd.stat({ bigint: true })) !== identity(info) ||
      (await realpath(file)) !== file
    )
      throw new Error('File changed')
    return data
  } finally {
    await fd.close()
  }
}

export async function verifiedRead(file: string, limit: number, expected?: string) {
  const data = await verifiedBytes(file, limit, expected)
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data)
  if (content.includes('\0')) throw new Error('Binary file')
  return {
    content,
    byteLength: data.length,
    contentHash: createHash('sha256').update(data).digest('hex'),
  }
}
export function workspaceFileUri(scope: Pick<WorkspaceScope, 'cwd'>, relativePath: string) {
  return pathToFileURL(join(scope.cwd, relativePath)).href
}

export async function readWorkspaceDocument(scope: WorkspaceScope, path: string) {
  const file = join(scope.cwd, path)
  if (scopedRelative(scope, file) !== path || /(^|\/)node_modules\//iu.test(path))
    throw new Error('Outside workspace')
  return {
    relativePath: path,
    file,
    uri: workspaceFileUri(scope, path),
    ...(await verifiedRead(file, 1024 * 1024)),
  }
}
