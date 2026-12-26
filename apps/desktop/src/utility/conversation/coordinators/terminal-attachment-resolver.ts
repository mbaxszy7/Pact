import type { TerminalAttachmentDraft, TerminalAttachmentSnapshot } from '@pact/contracts'

import {
  MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
  MAX_TERMINAL_ATTACHMENTS_JSON_BYTES,
  terminalAttachmentSnapshotsSchema,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { sliceTerminalTailUtf8, stripTerminalAnsiAndControl } from '../conversation-types'

function fitTerminalSnapshotsJsonBudget(
  snapshots: TerminalAttachmentSnapshot[],
): TerminalAttachmentSnapshot[] {
  if (Buffer.byteLength(JSON.stringify(snapshots), 'utf8') <= MAX_TERMINAL_ATTACHMENTS_JSON_BYTES) {
    return terminalAttachmentSnapshotsSchema.parse(snapshots)
  }
  // Shrink excerpts proportionally when heavy JSON escaping inflates serialized payload over 36 KiB.
  const adjusted = snapshots.map((item) => ({ ...item }))
  for (let pass = 0; pass < 8; pass += 1) {
    const currentBytes = Buffer.byteLength(JSON.stringify(adjusted), 'utf8')
    if (currentBytes <= MAX_TERMINAL_ATTACHMENTS_JSON_BYTES) break
    const overage = currentBytes - MAX_TERMINAL_ATTACHMENTS_JSON_BYTES + 256
    const totalExcerptBytes = adjusted.reduce(
      (sum, item) => sum + Buffer.byteLength(item.excerpt, 'utf8'),
      0,
    )
    if (totalExcerptBytes <= 0) break
    for (const item of adjusted) {
      const itemBytes = Buffer.byteLength(item.excerpt, 'utf8')
      if (itemBytes <= 0) continue
      const trim = Math.max(64, Math.ceil((overage * itemBytes) / totalExcerptBytes))
      const sliced = sliceTerminalTailUtf8(item.excerpt, Math.max(0, itemBytes - trim))
      item.excerpt = sliced.text
      if (sliced.clamped) item.truncated = true
    }
  }
  return terminalAttachmentSnapshotsSchema.parse(adjusted)
}

export async function resolveTerminalAttachments(
  core: ConversationRuntimeCore,
  sessionId: string,
  drafts: ReadonlyArray<TerminalAttachmentDraft>,
  returnContext?: {
    returnedInputOperationId?: string | undefined
    queueReturnOperationId?: string | undefined
  },
): Promise<TerminalAttachmentSnapshot[]> {
  const session = core.sessions.find(sessionId)
  if (!session || session.status === 'archived') {
    throw new RunOperationConflictError('The Session is unavailable.')
  }
  const project = core.projects.find(session.projectId)
  const defaultCwd = session.worktree?.canonicalPath ?? project?.directoryPath ?? '/'
  const verifiedReturnedByTerminalId = new Map<string, TerminalAttachmentSnapshot>()
  if (returnContext?.returnedInputOperationId || returnContext?.queueReturnOperationId) {
    const verified = core.conversations.verifiedReturnedTerminalAttachments(
      sessionId,
      returnContext,
    )
    for (const snapshot of verified) {
      if (!verifiedReturnedByTerminalId.has(snapshot.terminalId)) {
        verifiedReturnedByTerminalId.set(snapshot.terminalId, snapshot)
      }
    }
  }
  const snapshots: TerminalAttachmentSnapshot[] = []
  const nowIso = new Date().toISOString()

  for (const draft of drafts) {
    const live = core.terminalCoordinator?.findTerminalSummary?.(draft.terminalId)
    const ownership =
      core.terminalCoordinator?.findTerminalOwnership?.(draft.terminalId) ??
      (live
        ? {
            terminalId: live.id,
            projectId: live.projectId,
            title: live.title,
            ...(live.defaultTitleIndex ? { defaultTitleIndex: live.defaultTitleIndex } : {}),
            cwd: live.cwd,
            ...(live.worktreeBranch !== undefined ? { worktreeBranch: live.worktreeBranch } : {}),
          }
        : undefined)
    if (ownership && ownership.projectId !== session.projectId) {
      throw new RunOperationConflictError(
        'Attached terminal does not belong to the active project. Remove it and try again.',
      )
    }
    const canReadLive = Boolean(
      live &&
      core.terminalCoordinator?.readPlainTailForContext &&
      (draft.inputEpoch === undefined || live.inputEpoch === draft.inputEpoch),
    )

    let liveTail: { text: string; truncated: boolean; exitCode: number | null } | undefined
    let resolvedLive = live
    if (canReadLive && live) {
      // oxlint-disable-next-line no-await-in-loop -- Bounded at <= 3 attached terminals per message.
      const readResult = await core.terminalCoordinator!.readPlainTailForContext!(
        draft.terminalId,
        MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
      )
      const postLive = core.terminalCoordinator?.findTerminalSummary?.(draft.terminalId)
      if (postLive && postLive.projectId !== session.projectId) {
        throw new RunOperationConflictError(
          'Attached terminal does not belong to the active project. Remove it and try again.',
        )
      }
      const epochStillMatches =
        draft.inputEpoch === undefined ||
        (postLive !== undefined && postLive.inputEpoch === draft.inputEpoch)
      if (readResult.ok && epochStillMatches) {
        liveTail = readResult.value
        resolvedLive = postLive ?? live
      }
    }

    if (liveTail && resolvedLive) {
      const sanitized = stripTerminalAnsiAndControl(liveTail.text)
      const sliced = sliceTerminalTailUtf8(sanitized, MAX_TERMINAL_ATTACHMENT_TAIL_BYTES)
      const resolvedFg = resolvedLive.foregroundCommand?.trim()
      const resolvedLast = resolvedLive.lastCommand?.trim()
      const liveCommand =
        resolvedLast && resolvedFg && resolvedLast !== resolvedFg && resolvedLast.includes(' ')
          ? resolvedLast
          : resolvedFg || resolvedLast || undefined
      snapshots.push({
        terminalId: resolvedLive.id,
        title: resolvedLive.title,
        ...(resolvedLive.defaultTitleIndex
          ? { defaultTitleIndex: resolvedLive.defaultTitleIndex }
          : {}),
        cwd: resolvedLive.cwd,
        ...(resolvedLive.worktreeBranch !== undefined
          ? { worktreeBranch: resolvedLive.worktreeBranch }
          : {}),
        ...(liveCommand
          ? { command: liveCommand }
          : draft.command
            ? { command: draft.command }
            : {}),
        state: resolvedLive.state,
        exitCode: liveTail.exitCode ?? resolvedLive.exitCode ?? null,
        truncated: liveTail.truncated || sliced.clamped,
        capturedAt: nowIso,
        excerpt: sliced.text,
      })
      continue
    }

    const verifiedSnapshot = verifiedReturnedByTerminalId.get(draft.terminalId)
    if (!ownership && verifiedSnapshot) {
      snapshots.push({ ...verifiedSnapshot })
      continue
    }

    if (!ownership) {
      throw new RunOperationConflictError(
        `Terminal "${draft.title}" does not belong to this project or is no longer verifiable. Remove the attachment and try again.`,
      )
    }

    if (draft.capturedText !== undefined) {
      const sanitized = stripTerminalAnsiAndControl(draft.capturedText)
      const sliced = sliceTerminalTailUtf8(sanitized, MAX_TERMINAL_ATTACHMENT_TAIL_BYTES)
      const authoritativeCwd = resolvedLive?.cwd ?? ownership.cwd ?? defaultCwd
      const authoritativeWorktreeBranch = resolvedLive
        ? resolvedLive.worktreeBranch
        : ownership.worktreeBranch
      const authoritativeDefaultTitleIndex =
        resolvedLive?.defaultTitleIndex ?? ownership.defaultTitleIndex
      snapshots.push({
        terminalId: draft.terminalId,
        title: resolvedLive?.title ?? ownership.title,
        ...(authoritativeDefaultTitleIndex
          ? { defaultTitleIndex: authoritativeDefaultTitleIndex }
          : {}),
        cwd: authoritativeCwd,
        ...(authoritativeWorktreeBranch !== undefined
          ? { worktreeBranch: authoritativeWorktreeBranch }
          : {}),
        ...(draft.command !== undefined ? { command: draft.command } : {}),
        state: draft.state ?? resolvedLive?.state ?? 'exited',
        exitCode: draft.exitCode ?? null,
        truncated: Boolean(draft.capturedTruncated) || sliced.clamped,
        capturedAt: draft.capturedAt ?? nowIso,
        excerpt: sliced.text,
      })
      continue
    }

    throw new RunOperationConflictError(
      `Terminal "${draft.title}" is no longer available and has no captured output snapshot. Remove the attachment and try again.`,
    )
  }

  return fitTerminalSnapshotsJsonBudget(snapshots)
}
