import type {
  AgentRun,
  CollaborationSession,
  CollaborationTask,
  ComposerSkillSelection,
  RuntimeAgentId,
  RuntimePreparation,
  SessionIssue,
  SessionIssues,
} from '@pact/contracts'

import {
  isConfirmedHardRuntimeFailure,
  isRuntimeAgentEnabled,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveRoleById,
  resolveRoleBySlug,
} from '@pact/contracts'

import type { ConversationComposerMention } from '../components/conversation/useConversation'

function isBlockingSessionIssuePhase(phase: SessionIssue['phase']): boolean {
  return phase !== 'resolved' && phase !== 'warning' && phase !== 'notice'
}

function isRequiredSessionIssue(issue: SessionIssue): boolean {
  return isBlockingSessionIssuePhase(issue.phase)
}

export function resolveComposerTargetAgents(
  session: CollaborationSession,
  composerMention?: ConversationComposerMention,
  composerText?: string,
  composerSkills?: readonly ComposerSkillSelection[],
): RuntimeAgentId[] {
  const agents = new Set<RuntimeAgentId>()
  const activeRoles = resolveActiveRoles(session.settings.roles)
  if (composerMention?.route.type === 'agent') {
    agents.add(composerMention.route.agentId)
  } else if (composerMention?.route.type === 'role') {
    const resolved =
      resolveRoleBySlug(activeRoles, composerMention.route.roleSlug)?.agentId ??
      composerMention.route.agentId
    if (resolved) agents.add(resolved)
  }
  if (composerText) {
    const prefix = parseComposerCommandPrefix(composerText, composerSkills ?? [])
    if (prefix.roleSlugs && prefix.roleSlugs.length > 0) {
      for (const slug of prefix.roleSlugs) {
        const matched = resolveRoleBySlug(activeRoles, slug)
        if (matched) agents.add(matched.agentId)
      }
    } else if (prefix.roleSlug) {
      const matched = resolveRoleBySlug(activeRoles, prefix.roleSlug)
      if (matched) agents.add(matched.agentId)
    }
  }
  return [...agents]
}

export function requiredAgentsForSession(
  session: CollaborationSession,
  issues?: SessionIssues,
  options?: {
    readonly collaborationTask?: CollaborationTask | null | undefined
    readonly mentionAgentIds?: readonly RuntimeAgentId[] | undefined
  },
): RuntimeAgentId[] {
  const required = new Set<RuntimeAgentId>([session.settings.lead.agentId])
  for (const agentId of options?.mentionAgentIds ?? []) {
    required.add(agentId)
  }
  const task = options?.collaborationTask
  if (task && task.status !== 'complete' && !task.ending) {
    const reviewerRole = task.reviewerRoleId
      ? resolveRoleById(session.settings.roles, task.reviewerRoleId)
      : resolveAdvisorRole(session.settings.roles)
    if (reviewerRole && !reviewerRole.retiredAt) {
      required.add(reviewerRole.agentId)
    }
  }
  for (const agentIssue of issues?.agents ?? []) {
    if (isRequiredSessionIssue(agentIssue)) {
      required.add(agentIssue.agentId)
    }
  }
  return [...required]
}

export function deriveRuntimeRecoveryState(input: {
  readonly preparation: RuntimePreparation | undefined
  readonly relevantAgentIds: readonly RuntimeAgentId[] | undefined
  readonly selectedSession: CollaborationSession | undefined
  readonly runs: readonly AgentRun[] | undefined
  readonly archived: boolean
  readonly suppressedBySettings: boolean
  readonly remoteBlocked: boolean
}): {
  readonly showBar: boolean
  readonly authAgentIds: ReadonlySet<RuntimeAgentId> | undefined
} {
  const { preparation, relevantAgentIds, selectedSession, runs } = input
  if (!preparation || input.archived || input.suppressedBySettings || input.remoteBlocked) {
    return { showBar: false, authAgentIds: undefined }
  }
  const matchesRelevant = (agentId: RuntimeAgentId): boolean =>
    !relevantAgentIds || relevantAgentIds.includes(agentId)
  const hardFailed = preparation.agents.filter(
    (agent) => isConfirmedHardRuntimeFailure(agent) && matchesRelevant(agent.agentId),
  )
  const failingLeadRunning = Boolean(
    selectedSession &&
    hardFailed.some((agent) => agent.agentId === selectedSession.settings.lead.agentId) &&
    runs?.some(
      (run) =>
        run.status === 'running' &&
        run.agentId === selectedSession.settings.lead.agentId &&
        (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
    ),
  )
  if (failingLeadRunning) return { showBar: false, authAgentIds: undefined }
  const disabledRelevant = selectedSession
    ? preparation.agents.filter(
        (agent) => !isRuntimeAgentEnabled(agent) && matchesRelevant(agent.agentId),
      )
    : []
  const showBar = disabledRelevant.length > 0 || hardFailed.length > 0
  const authIds = showBar
    ? hardFailed
        .filter((agent) => agent.state === 'authentication_required')
        .map((agent) => agent.agentId)
    : []
  return {
    showBar,
    authAgentIds: authIds.length > 0 ? new Set<RuntimeAgentId>(authIds) : undefined,
  }
}
