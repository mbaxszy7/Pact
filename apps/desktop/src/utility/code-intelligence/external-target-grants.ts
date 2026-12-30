import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  codeRangeSchema,
  readCodeTargetResultSchema,
  type CodeRange,
  type CodeTarget,
} from '@pact/contracts'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'
import {
  identity,
  safePath,
  scopedRelative,
  verifiedRead,
  type WorkspaceScope,
} from './workspace-scope'

export interface GrantOwner {
  ownerKey: string
  connectionId: string
  sessionId: string
  leaseId: string
  workspaceGeneration: string
  serverGeneration: string
}
interface Grant extends GrantOwner {
  path: string
  fileIdentity: string
  packageLabel: string
  expires: number
  languageId: string
  digest?: string | undefined
}
export interface TargetProvider {
  serverId: string
  declarations: ReadonlyMap<string, string>
  toolchainRoots: readonly string[]
}
const languages: Record<string, RegExp> = {
  python: /\.pyi?$/iu,
  go: /\.go$/iu,
  rust: /\.rs$/iu,
  cpp: /\.(?:h|hpp|hh|hxx|inc|tcc)$/iu,
}
const norm = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path)
function dependency(scope: WorkspaceScope, provider: TargetProvider, file: string) {
  const { serverId, declarations, toolchainRoots } = provider
  if (['typescript', 'angular', 'vue'].includes(serverId) && /\.d\.(?:ts|mts|cts)$/iu.test(file)) {
    const languageId = 'typescript'
    if (declarations.has(norm(file))) return { languageId, packageLabel: 'typescript' }
    if (isPathInsideRoot(file, scope.repoRoot)) {
      const parts = relative(scope.repoRoot, file).split(sep)
      const index = parts.map(norm).lastIndexOf('node_modules')
      const pkg = parts[index + 1]
      if (index >= 0 && pkg) {
        const label =
          pkg.startsWith('@') && index + 3 < parts.length ? pkg + '/' + parts[index + 2] : pkg
        return { languageId, packageLabel: label.slice(0, 256) }
      }
    }
  }
  if (
    Object.hasOwn(languages, serverId) &&
    languages[serverId]?.test(file) &&
    toolchainRoots.some((root) => isPathInsideRoot(file, root))
  )
    return { languageId: serverId, packageLabel: serverId }
  return undefined
}

export class ExternalTargetGrants {
  private readonly grants = new Map<string, Grant>()
  revoke(match: (g: GrantOwner) => boolean) {
    for (const [id, g] of this.grants)
      if (g.expires <= Date.now() || match(g)) this.grants.delete(id)
  }
  async classify(
    scope: WorkspaceScope,
    provider: TargetProvider,
    owner: GrantOwner,
    uri: string,
    range: CodeRange,
    selectionRange = range,
    signal?: AbortSignal,
  ): Promise<CodeTarget | undefined> {
    if (
      typeof uri !== 'string' ||
      uri.length > 8192 ||
      !/^file:\/\/\//iu.test(uri) ||
      /[?#]/u.test(uri)
    )
      return undefined
    const bounds = codeRangeSchema.safeParse(range)
    const selection = codeRangeSchema.safeParse(selectionRange)
    if (!bounds.success || !selection.success) return undefined
    const position = { range: bounds.data, selectionRange: selection.data }
    const raw = fileURLToPath(uri)
    if (!safePath(raw)) return undefined
    const path = await realpath(raw)
    if (!safePath(path)) return undefined
    const dep = dependency(scope, provider, path)
    if (!dep) {
      if (
        path.split(sep).some((part) => part.toLowerCase() === 'node_modules') ||
        !scopedRelative(scope, raw)
      )
        return undefined
      const relativePath = scopedRelative(scope, path)
      if (relativePath && (await lstat(path)).isFile())
        return { kind: 'workspace', relativePath, ...position }
      return undefined
    }
    const { languageId, packageLabel } = dep
    const file = await lstat(path, { bigint: true })
    if (!file.isFile() || file.size > 4194304n || basename(path).length > 256) return undefined
    signal?.throwIfAborted()
    const fileIdentity = identity(file)
    this.revoke(() => false)
    let count = 0
    let targetId: string | undefined
    for (const [id, g] of this.grants) {
      if (g.leaseId !== owner.leaseId) continue
      count++
      if (
        g.path === path &&
        g.fileIdentity === fileIdentity &&
        g.serverGeneration === owner.serverGeneration
      ) {
        targetId = id
        g.expires = Date.now() + 120000
      }
    }
    if (!targetId) {
      if (count >= 64 || this.grants.size >= 256) throw new RangeError('Dependency grant limit')
      targetId = randomUUID()
      this.grants.set(targetId, {
        ...owner,
        path,
        fileIdentity,
        languageId,
        packageLabel,
        expires: Date.now() + 120000,
        digest: provider.declarations.get(norm(path)),
      })
    }
    return {
      kind: 'dependency',
      targetId,
      packageLabel,
      languageId,
      displayName: basename(path),
      ...position,
    }
  }

  async read(
    owner: Omit<GrantOwner, 'serverGeneration'>,
    targetId: string,
    active: (generation: string) => boolean,
  ) {
    const grant = this.grants.get(targetId)
    if (
      !grant ||
      grant.expires <= Date.now() ||
      !active(grant.serverGeneration) ||
      grant.leaseId !== owner.leaseId ||
      grant.ownerKey !== owner.ownerKey ||
      grant.connectionId !== owner.connectionId ||
      grant.sessionId !== owner.sessionId ||
      grant.workspaceGeneration !== owner.workspaceGeneration
    )
      throw new Error('Invalid grant')
    const data = await verifiedRead(grant.path, 4194304, grant.fileIdentity)
    if (
      this.grants.get(targetId) !== grant ||
      grant.expires <= Date.now() ||
      !active(grant.serverGeneration) ||
      (grant.digest && data.contentHash !== grant.digest)
    )
      throw new Error('Expired declaration')
    let lineCount = 1
    for (let i = 0; i < data.content.length; i++)
      if (data.content[i] === '\n' || (data.content[i] === '\r' && data.content[i + 1] !== '\n'))
        lineCount++
    return readCodeTargetResultSchema.parse({
      ...data,
      targetId,
      lineCount,
      languageId: grant.languageId,
      packageLabel: grant.packageLabel,
      displayName: basename(grant.path),
    })
  }
}
