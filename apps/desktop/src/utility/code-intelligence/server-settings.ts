import type {
  CodeIntelligenceSettings,
  ConfigureCodeIntelligenceServerInput,
  CustomCodeServer,
} from '@pact/contracts'
import type { PactDatabase } from '@pact/persistence'

import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'
import type { ServerDiscovery } from './server-discovery'

import { descriptors } from './server-descriptors'
import { workspaceScope } from './workspace-scope'

export function publicServers(
  settings: CodeIntelligenceSettings,
  projectId?: string,
): CustomCodeServer[] {
  return settings.customServers
    .filter((s) => !projectId || !s.projectId || s.projectId === projectId)
    .map(
      ({ approvedSha256Fingerprint: _hash, trustedWorkspaceCanonicalPath: _path, ...server }) =>
        server,
    )
}

// Only the local configure operation can bind a canonical path or mint an approval.
export async function configure(
  db: PactDatabase,
  manager: SessionWorktreeManager,
  discovery: ServerDiscovery,
  input: ConfigureCodeIntelligenceServerInput,
  signal: AbortSignal,
) {
  const repo = db.codeIntelligenceSettingsRepository
  const settings = repo.get()
  if (settings.revision !== input.expectedRevision) return null
  const scope =
    'sessionId' in input && input.sessionId
      ? await workspaceScope(db, manager, input.sessionId, signal)
      : undefined
  const projectId =
    input.action === 'set_project_override'
      ? input.projectId
      : input.action === 'upsert_custom_server'
        ? input.server.projectId
        : undefined
  const project = projectId && db.projectCatalogRepository.find(projectId)
  if (projectId && (!project || (scope && scope.projectId !== projectId)))
    throw new Error('Invalid project')
  const context = scope ?? {
    projectId: projectId ?? '',
    cwd: '',
    repoRoot: '',
    blockedRoots: project
      ? [project.directoryPath, ...manager.listWorktreePathsForProject(project.id)]
      : [],
  }
  const approve = async (id: string) => {
    const descriptor = descriptors(settings, projectId).find((d) => d.id === id)
    if (!descriptor) throw new Error('Unknown server')
    const effective =
      input.action === 'upsert_custom_server' ? { ...settings, projectOverrides: [] } : settings
    const { launch } = await discovery.discover(descriptor, context, effective, signal, true)
    if (!launch || manager.isManagedWorktreePath(launch.executablePath))
      throw new Error('Invalid executable')
    return launch.fingerprint
  }
  const bind = (trusted?: boolean) => {
    if (trusted && !scope) throw new Error('Workspace trust requires a session')
    return trusted ? scope?.cwd : undefined
  }
  let replacementId: string | undefined
  switch (input.action) {
    case 'delete_custom_server':
      if (!settings.customServers.some((v) => v.id === input.serverId))
        throw new Error('Unknown custom server')
      settings.customServers = settings.customServers.filter((v) => v.id !== input.serverId)
      settings.projectOverrides = settings.projectOverrides.filter(
        (v) => v.serverId !== input.serverId,
      )
      break
    case 'upsert_custom_server': {
      const server = {
        ...input.server,
        trustedWorkspaceCanonicalPath: bind(input.server.trustedWorkspace),
        approvedSha256Fingerprint: undefined as string | undefined,
      }
      settings.customServers = settings.customServers.filter((v) => v.id !== server.id)
      settings.customServers.push(server)
      server.approvedSha256Fingerprint = await approve(server.id)
      replacementId = server.id
      break
    }
    case 'set_builtin_override': {
      const { serverId, enabled, executablePath, nodeExecutablePath } = input
      const value = settings.servers.find((v) => v.serverId === serverId) ?? { serverId }
      const oldExecutable = value.executablePath
      const oldNode = value.nodeExecutablePath
      if (!settings.servers.includes(value)) settings.servers.push(value)
      if (enabled !== undefined) value.enabled = enabled
      if (input.clearExecutablePath) value.executablePath = undefined
      else if (executablePath) value.executablePath = executablePath
      if (input.clearNodeExecutablePath) value.nodeExecutablePath = undefined
      else if (nodeExecutablePath) value.nodeExecutablePath = nodeExecutablePath
      if (
        executablePath ||
        nodeExecutablePath ||
        input.clearExecutablePath ||
        input.clearNodeExecutablePath
      )
        value.approvedSha256Fingerprint =
          value.executablePath || value.nodeExecutablePath ? await approve(serverId) : undefined
      if (
        value.approvedSha256Fingerprint &&
        (oldExecutable !== value.executablePath || oldNode !== value.nodeExecutablePath)
      )
        replacementId = serverId
      break
    }
    case 'set_project_override': {
      const { serverId, enabled, trustedWorkspace, executablePath, nodeExecutablePath } = input
      const previous = settings.projectOverrides.find(
        (v) => v.projectId === projectId && v.serverId === serverId,
      )
      settings.projectOverrides = settings.projectOverrides.filter((v) => v !== previous)
      if (input.clear) break
      if (!descriptors(settings, projectId).some((d) => d.id === serverId))
        throw new Error('Unknown server')
      const value = { ...previous, serverId, projectId: input.projectId }
      if (enabled !== undefined) value.enabled = enabled
      if (executablePath) value.executablePath = executablePath
      if (nodeExecutablePath) value.nodeExecutablePath = nodeExecutablePath
      if (trustedWorkspace !== undefined) {
        value.trustedWorkspace = trustedWorkspace
        value.trustedWorkspaceCanonicalPath = bind(trustedWorkspace)
      }
      settings.projectOverrides.push(value)
      if (executablePath || nodeExecutablePath || trustedWorkspace !== undefined)
        value.approvedSha256Fingerprint =
          value.enabled !== false &&
          (value.executablePath ||
            value.nodeExecutablePath ||
            (serverId !== 'typescript' && value.trustedWorkspace))
            ? await approve(serverId)
            : undefined
      break
    }
  }
  if (replacementId) {
    for (const projectOverride of settings.projectOverrides) {
      if (
        projectOverride.serverId === replacementId &&
        !projectOverride.executablePath &&
        !projectOverride.nodeExecutablePath
      )
        delete projectOverride.approvedSha256Fingerprint
    }
  }
  signal.throwIfAborted()
  const saved = repo.set(input.expectedRevision, settings)
  return saved ? { saved, scope } : null
}
