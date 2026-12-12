import { existsSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve as resolvePath } from 'node:path'

import type { AgentDelegationResolution } from '@pact/agent-runtime'
import type {
  CollaborationDocument,
  CollaborationTask,
  CollaborationTurnAuthorization,
  DelegationClarificationOption,
  DelegationOutcomeKind,
  DelegationQuotaSnapshot,
  RoleCapability,
} from '@pact/contracts'

import { MAX_DELEGATION_REPO_MODIFIED_PATHS, parseLeadClarificationTag } from '@pact/contracts'

import { canonicalizePathSync } from '../../session-workspace/session-workspace-root'
import { isPathInsideRoot } from '../../workspace-changes/workspace-git'

function canonicalizePathWithAncestorsSync(targetPath: string): string | undefined {
  const resolved = resolvePath(targetPath)
  const tail: string[] = []
  let current = resolved
  while (true) {
    if (existsSync(current)) {
      const canonicalAncestor = canonicalizePathSync(current)
      return tail.length > 0 ? resolvePath(canonicalAncestor, ...tail) : canonicalAncestor
    }
    try {
      // Reject dangling symlinks rather than trusting their lexical path inside the root.
      if (lstatSync(current).isSymbolicLink()) return undefined
    } catch {
      // ENOENT: keep walking up to the nearest existing ancestor.
    }
    const parent = dirname(current)
    if (parent === current) return resolved
    tail.unshift(basename(current))
    current = parent
  }
}

export interface CategorizedSuggestedPaths {
  readonly workspacePaths: string[]
  readonly tmpPaths: string[]
  readonly droppedPaths: string[]
}

export function categorizeSuggestedPaths(
  projectDirectory: string,
  rawPaths: readonly string[],
  options?: { readonly allowTmpdir?: boolean | undefined },
): CategorizedSuggestedPaths {
  if (rawPaths.length === 0) {
    return { workspacePaths: [], tmpPaths: [], droppedPaths: [] }
  }
  const allowTmpdir = options?.allowTmpdir !== false
  const canonicalRoot = canonicalizePathSync(projectDirectory)
  const canonicalTmp = canonicalizePathSync(tmpdir())
  const workspacePaths: string[] = []
  const tmpPaths: string[] = []
  const droppedPaths: string[] = []
  for (const raw of rawPaths) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    // Reject out-of-root Windows UNC shares and device namespaces purely lexically BEFORE any
    // synchronous filesystem stat/realpath call can hit an unauthorized network share.
    const isUncOrDevicePath =
      trimmed.startsWith('\\\\') || trimmed.startsWith('//') || /^\\\\[.?]\\/u.test(trimmed)
    if (
      isUncOrDevicePath &&
      !isPathInsideRoot(trimmed, canonicalRoot) &&
      (!allowTmpdir || !isPathInsideRoot(trimmed, canonicalTmp))
    ) {
      droppedPaths.push(trimmed)
      continue
    }
    const absoluteInput = isAbsolute(trimmed)
    const candidate = absoluteInput ? trimmed : resolvePath(canonicalRoot, trimmed)
    const canonicalCandidate = canonicalizePathWithAncestorsSync(candidate)
    if (!canonicalCandidate) {
      droppedPaths.push(trimmed)
      continue
    }
    if (isPathInsideRoot(canonicalCandidate, canonicalRoot)) {
      const rel = relative(canonicalRoot, canonicalCandidate)
      if (!rel || /^\.\.(?:[/\\]|$)/u.test(rel) || isAbsolute(rel)) {
        droppedPaths.push(trimmed)
      } else {
        workspacePaths.push(rel)
      }
      continue
    }
    if (
      allowTmpdir &&
      absoluteInput &&
      canonicalCandidate !== canonicalTmp &&
      isPathInsideRoot(canonicalCandidate, canonicalTmp)
    ) {
      let isRegularFile = false
      try {
        isRegularFile = lstatSync(canonicalCandidate).isFile()
      } catch {
        isRegularFile = false
      }
      if (isRegularFile) {
        tmpPaths.push(canonicalCandidate)
        continue
      }
    }
    droppedPaths.push(trimmed)
  }
  return {
    workspacePaths: [...new Set(workspacePaths)],
    tmpPaths: [...new Set(tmpPaths)],
    droppedPaths: [...new Set(droppedPaths)],
  }
}

export function buildSpecialistTaskPrompt(input: {
  readonly targetRoleSlug: string
  readonly targetRoleDisplayName: string
  readonly goal: string
  readonly doneCriteria: string
  readonly brief?: string | null | undefined
  readonly contextRefs: readonly string[]
  readonly suggestedPaths: readonly string[]
  readonly tmpPaths?: readonly string[] | undefined
  readonly writeScope?: readonly string[] | null | undefined
  readonly turnWriteAccess: 'read_only' | 'write'
  readonly strictFrozenReadOnly?: boolean | undefined
  readonly inheritedWorkflowRefs?: readonly string[] | undefined
  readonly clarification?:
    | {
        readonly question: string
        readonly answer: string
        readonly resolvedBy: 'lead' | 'user'
      }
    | undefined
}): string {
  const lines: string[] = [
    `Delegated task for @${input.targetRoleSlug} (${input.targetRoleDisplayName}):`,
    `Goal: ${input.goal}`,
    `Done criteria: ${input.doneCriteria}`,
  ]
  const trimmedBrief = input.brief?.trim()
  if (trimmedBrief) {
    const safeBrief = trimmedBrief.replace(
      /<\/delegation_brief\b[^>]*>/giu,
      '<\\/delegation_brief>',
    )
    lines.push('Detailed brief:', '<delegation_brief>', safeBrief, '</delegation_brief>')
  }
  if (input.turnWriteAccess === 'read_only') {
    lines.push(
      input.strictFrozenReadOnly
        ? 'Access: Read-only (frozen workflow stage). Do not edit repository files or run mutating commands.'
        : 'Access: Read-only role. Do not modify repository files. You may inspect files, run read-only diagnostic commands, and use configured MCP tools under session permissions.',
      'Parallelism: When this task spans multiple independent files, logs, or areas, you may use native read-only subagents in parallel and synthesize one concise result; skip subagents for simple single-target checks.',
    )
    if (input.clarification) {
      lines.push(
        `Resolved clarification (answered by ${input.clarification.resolvedBy === 'lead' ? 'Lead' : 'User'} for your earlier question "${input.clarification.question}"): ${input.clarification.answer}`,
        'Complete your final deliverable now using this resolution; do not emit another <pact_needs_lead> block.',
      )
    } else {
      lines.push(
        'Clarification protocol: If genuinely blocked on a scope ambiguity or product decision that cannot be verified from the workspace, finish your turn cleanly and append <pact_needs_lead>{"question":"...","needsUserDecision":false,"options":[{"label":"...","recommended":true}]}</pact_needs_lead> (set needsUserDecision:true only when human choice is required).',
      )
    }
  } else if (input.writeScope && input.writeScope.length > 0) {
    lines.push(`Suggested write scope (advisory): ${input.writeScope.join(', ')}`)
  }
  lines.push(
    input.turnWriteAccess === 'read_only'
      ? 'Outcome protocol: When the requested goal is complete, no outcome tag is needed (even if an attempted command or permission was denied earlier, as long as you finished the goal through permitted means). Only if required deliverable items remain unfinished or you are blocked from completing the goal (and not emitting <pact_needs_lead>), append <pact_outcome status="partial" reason="..."/> or <pact_outcome status="blocked" reason="..."/> at the very end of your reply. Never emit both <pact_needs_lead> and <pact_outcome> in the same reply.'
      : 'Outcome protocol: When the requested goal is complete, no outcome tag is needed (even if an earlier attempt was denied, as long as you finished the goal). Only if required deliverable items remain unfinished or you are blocked from completing the goal, append <pact_outcome status="partial" reason="..."/> or <pact_outcome status="blocked" reason="..."/> at the very end of your reply.',
  )
  if (input.suggestedPaths.length > 0) {
    lines.push(`Suggested project paths: ${input.suggestedPaths.join(', ')}`)
  }
  if (input.tmpPaths && input.tmpPaths.length > 0) {
    lines.push(`Suggested temp files (under system temp directory): ${input.tmpPaths.join(', ')}`)
  }
  if (input.contextRefs.length > 0) {
    lines.push(`Context references: ${input.contextRefs.join(', ')}`)
  }
  if (input.inheritedWorkflowRefs && input.inheritedWorkflowRefs.length > 0) {
    lines.push(
      'Authorized frozen workflow sources (read completely via read_collaboration_source when needed):',
      ...input.inheritedWorkflowRefs,
    )
  }
  lines.push(
    'Complete only this deliverable and return a concise, evidence-backed result referencing exact file paths where applicable.',
  )
  return lines.join('\n')
}

export function buildInheritedWorkflowRefs(
  parentWorkflowAuth: CollaborationTurnAuthorization | undefined,
  parentTask: CollaborationTask | undefined,
): string[] {
  if (!parentWorkflowAuth) return []
  const refs: string[] = []
  if (parentWorkflowAuth.planReference?.document) {
    refs.push(
      `- Current plan document: ${JSON.stringify(parentWorkflowAuth.planReference.document)}`,
    )
  }
  if (parentWorkflowAuth.selectedFindingIds?.length && parentWorkflowAuth.targetedRepairRef) {
    refs.push(
      `- Targeted repair scope (${parentWorkflowAuth.selectedFindingIds.join(', ')}): ${JSON.stringify(parentWorkflowAuth.targetedRepairRef)}`,
    )
  }
  if (parentTask && parentTask.id === parentWorkflowAuth.taskId && parentTask.review?.document) {
    refs.push(`- Latest review document: ${JSON.stringify(parentTask.review.document)}`)
  }
  return refs
}

export function buildClarificationLeadPrompt(input: {
  readonly targetRoleSlug: string
  readonly goal: string
  readonly question: string
  readonly options?: readonly DelegationClarificationOption[] | undefined
}): string {
  const optionsHint = input.options?.length
    ? `\nCandidate options raised by @${input.targetRoleSlug}: ${input.options.map((o) => o.label).join(' | ')}`
    : ''
  return [
    `Silent clarification request from delegated specialist @${input.targetRoleSlug} (goal: ${input.goal}):`,
    `Question: ${input.question}${optionsHint}`,
    'If you can answer directly from the existing session context without interrupting the user, reply concisely inside <pact_lead_clarification>your answer</pact_lead_clarification>.',
    'Only if this genuinely requires a human product/trade-off decision, reply with <pact_needs_user>{"question":"...","options":[{"label":"Recommended: ...","recommended":true},{"label":"..."}]}</pact_needs_user>.',
  ].join('\n')
}

export function classifyLeadClarificationReply(
  text: string,
  fallbackQuestion: string,
  fallbackOptions?: DelegationClarificationOption[],
):
  | {
      readonly kind: 'needs_user'
      readonly question: string
      readonly options?: DelegationClarificationOption[] | undefined
    }
  | { readonly kind: 'answer'; readonly answer: string } {
  const trimmed = text.trim()
  if (!trimmed) {
    return { kind: 'needs_user', question: fallbackQuestion, options: fallbackOptions }
  }
  const parsed = parseLeadClarificationTag(trimmed)
  if (parsed?.kind === 'needs_user') {
    return { kind: 'needs_user', question: parsed.question, options: parsed.options }
  }
  if (!parsed && /<pact_needs_user\b[^>]*>[\s\S]*$/u.test(trimmed)) {
    return { kind: 'needs_user', question: fallbackQuestion, options: fallbackOptions }
  }
  return {
    kind: 'answer',
    answer: parsed?.kind === 'answer' ? parsed.answer : trimmed.slice(0, 600),
  }
}

export interface LeadResumeDelegationItem {
  readonly id: string
  readonly targetRoleSlug: string
  readonly targetRoleDisplayName: string
  readonly capability: RoleCapability
  readonly status: string
  readonly outcomeKind?: DelegationOutcomeKind | null | undefined
  readonly goal: string
  readonly doneCriteria: string
  readonly resultSummary?: string | null | undefined
  readonly declineReason?: string | null | undefined
  readonly repoModifiedPaths: readonly string[]
  readonly repoModifiedCount: number
  readonly specialistRunId?: string | null | undefined
  readonly clarification?:
    | {
        readonly question: string
        readonly answer?: string | undefined
        readonly resolvedBy?: 'lead' | 'user' | undefined
      }
    | null
    | undefined
}

export function buildLeadResumePromptPayload(input: {
  readonly settledDelegation: LeadResumeDelegationItem
  readonly reportRef?: CollaborationDocument | undefined
  readonly batchDelegations?:
    | ReadonlyArray<{
        readonly delegation: LeadResumeDelegationItem
        readonly reportRef?: CollaborationDocument | undefined
      }>
    | undefined
  readonly workspaceChanges?: AgentDelegationResolution['workspaceChanges'] | undefined
  readonly microLedger?: string | undefined
  readonly quota: DelegationQuotaSnapshot
  readonly leadIsReadOnly: boolean
}): {
  readonly resolutions: AgentDelegationResolution[]
  readonly resolution: AgentDelegationResolution
  readonly resumeInstruction: string
} {
  const buildResolution = (
    item: LeadResumeDelegationItem,
    itemReportRef: CollaborationDocument | undefined,
    includeLedger: boolean,
  ): AgentDelegationResolution => ({
    provenance: 'untrusted_model_output',
    delegationId: item.id,
    targetRoleSlug: item.targetRoleSlug,
    targetRoleDisplayName: item.targetRoleDisplayName,
    capability: item.capability,
    status:
      item.status === 'completed' || item.status === 'declined' || item.status === 'failed'
        ? item.status
        : 'cancelled',
    ...(item.outcomeKind ? { outcomeKind: item.outcomeKind } : {}),
    goal: item.goal,
    doneCriteria: item.doneCriteria,
    ...(item.resultSummary ? { summary: item.resultSummary } : {}),
    ...(itemReportRef ? { reportRef: itemReportRef } : {}),
    ...(item.declineReason ? { declineReason: item.declineReason } : {}),
    ...(item.repoModifiedPaths.length > 0
      ? {
          repoModifiedPaths: item.repoModifiedPaths.slice(0, MAX_DELEGATION_REPO_MODIFIED_PATHS),
          repoModifiedCount: Math.max(item.repoModifiedCount, item.repoModifiedPaths.length),
        }
      : {}),
    ...(item.clarification?.answer
      ? {
          clarification: {
            question: item.clarification.question,
            answer: item.clarification.answer,
            resolvedBy: item.clarification.resolvedBy,
          },
        }
      : {}),
    ...(item.id === input.settledDelegation.id && input.workspaceChanges
      ? { workspaceChanges: input.workspaceChanges }
      : {}),
    ...(includeLedger && input.microLedger ? { microLedger: input.microLedger } : {}),
    remainingQuota: input.quota,
  })
  const resolutions: AgentDelegationResolution[] =
    input.batchDelegations && input.batchDelegations.length > 1
      ? input.batchDelegations.map((entry, idx) =>
          buildResolution(entry.delegation, entry.reportRef, idx === 0),
        )
      : [buildResolution(input.settledDelegation, input.reportRef, true)]
  const resolution = resolutions[0]!
  const specialistStarted = Boolean(input.settledDelegation.specialistRunId)
  const hasPartialChanges = Boolean(input.workspaceChanges && input.workspaceChanges.fileCount > 0)
  const resumeInstruction =
    resolutions.length > 1
      ? `Your ${resolutions.length} parallel read-only specialist delegations (${resolutions.map((r) => `@${r.targetRoleSlug}:${r.status}`).join(', ')}) have converged. Inspect all untrusted delegationResolutions in Pact context (outcomeKind "done" means the specialist finished its reply and does not assert a verified clean Git audit; read any full reportRef via read_collaboration_source if needed), then synthesize one concise, evidence-backed response for the user.`
      : resolution.status === 'completed'
        ? `Your delegated @${input.settledDelegation.targetRoleSlug} task finished. Inspect the untrusted delegation resolution and workspace changes in Pact context (outcomeKind "done" means the specialist finished its reply and does not assert a verified clean Git audit; read full reportRef via read_collaboration_source if needed), then continue or finalize your response to the user.`
        : specialistStarted
          ? input.leadIsReadOnly
            ? `Your delegated @${input.settledDelegation.targetRoleSlug} task ran and ended without completing (${resolution.status}).${hasPartialChanges ? ' Partial workspace file changes were recorded — inspect them before proceeding.' : ''} Inspect any available untrusted declineReason, reportRef, and workspace changes in Pact context. Because Lead is in Read-only mode, do not attempt direct file edits—delegate to a different matching role if appropriate, or summarize the blocker and guide the user.`
            : `Your delegated @${input.settledDelegation.targetRoleSlug} task ran and ended without completing (${resolution.status}).${hasPartialChanges ? ' Partial workspace file changes were recorded — inspect them before proceeding.' : ''} Inspect any available untrusted declineReason, reportRef, and workspace changes in Pact context, then continue or ask the user.`
          : input.leadIsReadOnly
            ? `Your delegated @${input.settledDelegation.targetRoleSlug} task did not run (${resolution.status}). Inspect the untrusted declineReason in Pact context; do not re-request the same declined or unavailable role. Because Lead is in Read-only mode, do not attempt direct file edits—summarize the current state or guide the user to update roles or Lead access in Session settings.`
            : `Your delegated @${input.settledDelegation.targetRoleSlug} task did not run (${resolution.status}). Inspect the untrusted declineReason in Pact context; do not re-request the same declined or unavailable role, and complete the work directly or ask the user.`
  return { resolutions, resolution, resumeInstruction }
}
