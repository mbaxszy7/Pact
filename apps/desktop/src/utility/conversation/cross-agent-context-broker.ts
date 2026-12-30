import type {
  AgentPromptEnvelope,
  AgentPromptPlanSummary,
  HandoffSpineEntry,
  InitialUserRequestSummary,
  PeerWorkspaceChangeFile,
  PeerWorkspaceChangeLedgerEntry,
  RecentActivityPromptEntry,
} from '@pact/agent-runtime'
import type {
  AgentRun,
  SessionRole,
  FanoutDispatchFailure,
  ContextDeliveryDiagnostic,
  RoleInvocation,
  AnchoredComment,
  ContextMode,
  ConversationAttachmentSnapshot,
  ConversationSnapshot,
  RolePersistence,
  RuntimeAgentId,
  TerminalAttachmentSnapshot,
  WorkspaceStateSyncEvent,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'
import type {
  ConversationRepository,
  HandoffBundle,
  HandoffSourceRef,
  RoleContextUsageMetrics,
} from '@pact/persistence'

import { agentPromptImageGroups, serializeAgentPromptEnvelope } from '@pact/agent-runtime'
import {
  nativeInvocationPart,
  universalInvocationPart,
  type PersistedSkillInvocation,
} from '@pact/contracts'
import {
  CUTOFF_INLINE_TAIL_MAX_BYTES,
  FROZEN_EXECUTION_INPUT_ITEMS,
  isCollaborationOpenMode,
  LEAD_ROLE_ID,
  projectAssistantDisplayText,
  resolveRoleExecutionPolicy,
  WORKSPACE_STATE_SYNC_MAX_BYTES,
} from '@pact/contracts'
import {
  HANDOFF_READ_DEADLINE_MS,
  HANDOFF_SAFETY_BYTES,
  HandoffSourceUnavailableError,
  HandoffTooLargeError,
  RunOperationConflictError,
} from '@pact/persistence'

import type { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import type { ConversationImages } from './conversation-images'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { collaborationReviewOrInputCommand } from './collaboration-prompt'
import {
  codexPromptInput,
  nativeImagePreparationBytes,
  setPromptCutoffSupplement,
} from './native-image-content'
import { freezeNativeJsonFrame } from './native-json-encoder'
import { NATIVE_OWNER_WORKING_BYTES } from './native-working-memory'

const CONTEXT_BROKER_L0_MAX_BYTES = 24 * 1024
export const CONTEXT_BROKER_L1_MAX_BYTES = 32 * 1024
export const CONTEXT_BROKER_L1_TIGHT_BYTES = 12 * 1024
export const CONTEXT_BROKER_L1_MODERATE_BYTES = 20 * 1024
export const CONTEXT_BROKER_L1_EXPANDED_BYTES = 48 * 1024
const CONTEXT_BROKER_ASSISTANT_INLINE_SOFT_CAP_BYTES = 8 * 1024
const CONTEXT_BROKER_RECENT_TURNS = 6
const CONTEXT_BROKER_SPINE_PREVIEW_CHARS = 160
const CONTEXT_BROKER_MAX_SPINE_ENTRIES = 128
const CONTEXT_BROKER_MAX_LEDGER_RUNS = 8
const CONTEXT_BROKER_MAX_LEDGER_BYTES = 8 * 1024
const CONTEXT_BROKER_PLAN_EXCERPT_MAX_CHARS = 2000
const CONTEXT_BROKER_PLAN_EXCERPT_MAX_BYTES = 4 * 1024
const MAX_CHANGE_SET_PAGES = 64

/** Computes a bounded dynamic L1 handoff byte budget from reported role context window usage. */
export function computeDynamicL1BudgetBytes(
  usage?: RoleContextUsageMetrics,
  persistence: RolePersistence = 'persistent',
): number {
  if (persistence === 'ephemeral_cold' || !usage || usage.contextWindowTokens <= 0) {
    return CONTEXT_BROKER_L1_MAX_BYTES
  }
  const utilization = usage.contextUsedTokens / usage.contextWindowTokens
  if (utilization >= 0.8) return CONTEXT_BROKER_L1_TIGHT_BYTES
  if (utilization >= 0.65) return CONTEXT_BROKER_L1_MODERATE_BYTES
  if (utilization <= 0.35 && usage.contextWindowTokens >= 180_000) {
    return CONTEXT_BROKER_L1_EXPANDED_BYTES
  }
  return CONTEXT_BROKER_L1_MAX_BYTES
}

type InlineBundle = HandoffBundle & { historyHintOffset?: number }
const HISTORY_HINT = '. Read the full text via read_collaboration_source / session_history'

export interface CollectedHandoff {
  targetAgentId: RuntimeAgentId
  contextMode?: ContextMode | undefined
  includeResumableHints?: boolean | undefined
  historySelections?: number | undefined
  l1BudgetBytes?: number | undefined
  initialUserRequest?: InitialUserRequestSummary | undefined
  recentActivitySummary?: RecentActivityPromptEntry[] | undefined
  earlierOmittedCount?: number | undefined
  inlineBundles: InlineBundle[]
  foldedImageGroups: Array<{
    messageId: string
    sequence: number
    images: ConversationImage[]
  }>
  spine: HandoffSpineEntry[]
  sourceRefs: HandoffSourceRef[]
  foldedImageOmittedCount?: number | undefined
  afterSequence?: number | undefined
  throughSequence?: number | undefined
}

export interface CrossAgentContextBrokerDeps {
  conversations: ConversationRepository
  workspaceChanges?: WorkspaceChanges | undefined
  images?: ConversationImages | undefined
}

function toHandoffSourceRef(bundle: HandoffBundle): HandoffSourceRef {
  return Object.assign(
    {
      id: bundle.messageId,
      revision: bundle.contentRevision,
      digest: bundle.digest,
    },
    bundle.contextVersion ? { contextVersion: bundle.contextVersion } : {},
  )
}

function normalizePreview(text: string, maxChars: number): string {
  const collapsed = text.replaceAll(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  let slice = collapsed.slice(0, maxChars)
  if (slice.length > 0 && /[\uD800-\uDBFF]/u.test(slice.at(-1)!)) {
    slice = slice.slice(0, -1)
  }
  return `${slice.trimEnd()}...`
}

function summarizeTerminalAttachmentsForSpine(
  attachments: ReadonlyArray<TerminalAttachmentSnapshot> | undefined,
): string {
  if (!attachments?.length) return ''
  return attachments
    .map((attachment) => {
      const status =
        attachment.exitCode !== null
          ? `exit ${attachment.exitCode}`
          : attachment.state === 'running'
            ? 'running'
            : attachment.state
      return `[Terminal ${attachment.title}${attachment.command ? ` (${attachment.command})` : ''}: ${status}]`
    })
    .join(' ')
}

function summarizeConversationAttachmentsForSpine(
  attachments: ReadonlyArray<ConversationAttachmentSnapshot> | undefined,
): string {
  if (!attachments?.length) return ''
  return attachments.map((attachment) => `[Referenced conversation: ${attachment.title}]`).join(' ')
}

function handoffText(speaker: HandoffBundle['speaker'], content: string): string {
  return speaker === 'user' || speaker === 'cross_session_peer'
    ? content
    : projectAssistantDisplayText(content, { phase: 'preview' })
}

function inlineHistoryBundle(bundle: HandoffBundle): InlineBundle {
  if (bundle.speaker === 'user' || bundle.speaker === 'cross_session_peer') return bundle
  const text = projectAssistantDisplayText(bundle.content, { phase: 'preview' })
  if (Buffer.byteLength(text) <= CONTEXT_BROKER_ASSISTANT_INLINE_SOFT_CAP_BYTES) {
    return Buffer.byteLength(bundle.content) <= CONTEXT_BROKER_ASSISTANT_INLINE_SOFT_CAP_BYTES
      ? bundle
      : { ...bundle, content: text }
  }
  const marker = `\n\n[… middle omitted for messageId="${bundle.messageId}" (revision ${bundle.contentRevision})`
  const suffix = ' …]\n\n'
  const edge = Math.min(
    3900,
    Math.floor(
      (CONTEXT_BROKER_ASSISTANT_INLINE_SOFT_CAP_BYTES -
        Buffer.byteLength(marker + HISTORY_HINT + suffix)) /
        2,
    ),
  )
  const bytes = Buffer.from(text)
  let end = edge
  let start = bytes.length - edge
  // Neither boundary may fall inside a UTF-8 continuation sequence.
  while ((bytes[end]! & 0xc0) === 0x80) end--
  while ((bytes[start]! & 0xc0) === 0x80) start++
  const head = bytes.toString('utf8', 0, end) + marker
  return {
    ...bundle,
    content: head + suffix + bytes.toString('utf8', start),
    historyHintOffset: head.length,
  }
}

function toSpineEntry(bundle: HandoffBundle, includeResumableHints = false): HandoffSpineEntry {
  const terminalPrefix = summarizeTerminalAttachmentsForSpine(bundle.terminalAttachments)
  const conversationPrefix = summarizeConversationAttachmentsForSpine(
    bundle.conversationAttachments,
  )
  const baseText = [terminalPrefix, conversationPrefix, handoffText(bundle.speaker, bundle.content)]
    .filter(Boolean)
    .join(' ')
  const previewSource =
    !bundle.inputBatchRef && bundle.comments.length > 0
      ? `[${bundle.comments.length} comment(s)] ${baseText}`
      : baseText
  return {
    messageId: bundle.messageId,
    sequence: bundle.sequence,
    speaker: bundle.speaker,
    ...(bundle.originCrossSession ? { originCrossSession: bundle.originCrossSession } : {}),
    ...(includeResumableHints && bundle.resumableRoleSlug && bundle.resumableRunId
      ? {
          resumableRoleSlug: bundle.resumableRoleSlug,
          resumableRunId: bundle.resumableRunId,
        }
      : {}),
    chars: bundle.content.length,
    preview: normalizePreview(previewSource, CONTEXT_BROKER_SPINE_PREVIEW_CHARS),
  }
}

function encodedJsonBytes(items: readonly unknown[]): number {
  return items.length > 0 ? Buffer.byteLength(JSON.stringify(items), 'utf8') : 0
}

function boundUtf8Text(text: string, maxChars: number, maxBytes: number): string {
  if (maxChars <= 0 || maxBytes <= 0) return ''
  if (text.length <= maxChars && Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const ellipsis = '...'
  const contentByteLimit = Math.max(0, maxBytes - 3)
  const contentCharLimit = Math.max(0, maxChars - 3)
  let bounded = text.length > contentCharLimit ? text.slice(0, contentCharLimit) : text
  if (bounded.length > 0 && /[\uD800-\uDBFF]/u.test(bounded.at(-1)!)) {
    bounded = bounded.slice(0, -1)
  }
  while (bounded.length > 0 && Buffer.byteLength(bounded, 'utf8') > contentByteLimit) {
    bounded = bounded.slice(0, Math.floor(bounded.length * 0.85))
    if (bounded.length > 0 && /[\uD800-\uDBFF]/u.test(bounded.at(-1)!)) {
      bounded = bounded.slice(0, -1)
    }
  }
  const trimmed = bounded.trimEnd()
  return trimmed.length > 0 ? `${trimmed}${ellipsis}` : ''
}

/**
 * Single owner of L0/L1/L2 cross-agent prompt context compilation across Claude,
 * Codex, Antigravity, and Side Chat Cutoff sources.
 */
export class CrossAgentContextBroker {
  private readonly ranges = new WeakMap<
    AgentPromptEnvelope,
    {
      afterSequence?: number | undefined
      throughSequence?: number | undefined
      targetOrdinal?: number
    }
  >()
  private readonly envelopeTargets = new WeakMap<AgentPromptEnvelope, RuntimeAgentId>()
  private readonly inlineMetadata = new WeakMap<
    AgentPromptEnvelope,
    ReadonlyMap<
      string,
      {
        sequence: number
        excerpt?: { text: string; offset: number }
      }
    >
  >()
  private readonly envelopeL1Budgets = new WeakMap<AgentPromptEnvelope, number>()

  constructor(private readonly deps: CrossAgentContextBrokerDeps) {}

  async collectHandoff(input: {
    sessionId: string
    targetAgentId: RuntimeAgentId
    signal: AbortSignal
    excludeMessageId?: string | undefined
    throughSequence?: number | undefined
    workflow?: boolean | undefined
    targetRoleId?: string | undefined
    targetRolePersistence?: RolePersistence | undefined
    contextMode?: ContextMode | undefined
    activityThroughSequence?: number | undefined
    resumeParentRunId?: string | undefined
    omitFoldedImages?: boolean | undefined
  }): Promise<CollectedHandoff> {
    const {
      sessionId,
      targetAgentId,
      signal,
      excludeMessageId,
      throughSequence,
      workflow = false,
      targetRoleId,
      targetRolePersistence = 'persistent',
      contextMode,
      activityThroughSequence,
    } = input
    if (contextMode && contextMode !== 'incremental_handoff') {
      return {
        targetAgentId,
        contextMode,
        l1BudgetBytes: CONTEXT_BROKER_L1_MAX_BYTES,
        earlierOmittedCount: 0,
        inlineBundles: [],
        foldedImageGroups: [],
        spine: [],
        sourceRefs: [],
      }
    }
    const roleUsage =
      targetRolePersistence !== 'ephemeral_cold' &&
      typeof this.deps.conversations.readLatestRoleContextUsage === 'function'
        ? this.deps.conversations.readLatestRoleContextUsage(sessionId, targetRoleId)
        : undefined
    const l1BudgetBytes = computeDynamicL1BudgetBytes(roleUsage, targetRolePersistence)
    const deadline = Date.now() + HANDOFF_READ_DEADLINE_MS
    const checkDeadline = (): void => {
      if (signal.aborted || Date.now() >= deadline) {
        throw new HandoffSourceUnavailableError('Reading the Agent handoff timed out.')
      }
    }
    checkDeadline()
    const range = this.deps.conversations.handoffRange(
      sessionId,
      targetAgentId,
      targetRoleId,
      targetRolePersistence,
    )
    const effectiveThrough = Math.min(
      range.throughSequence,
      throughSequence ?? range.throughSequence,
    )
    let earlierOmittedCount = 0,
      historySelections = 0
    const inlineBundles: InlineBundle[] = []
    const foldedImageGroups: CollectedHandoff['foldedImageGroups'] = []
    const spine: HandoffSpineEntry[] = []
    const sourceRefs: HandoffSourceRef[] = []
    let foldedImageOmittedCount = 0
    const seenMessageIds = new Set<string>()
    let spineBytes = 0

    const includeResumableHints = targetRoleId === LEAD_ROLE_ID
    const pushSpine = (bundle: HandoffBundle, maxSpineBytes: number): void => {
      if (input.omitFoldedImages) foldedImageOmittedCount += bundle.images?.length ?? 0
      else if (bundle.images?.length) {
        foldedImageGroups.push({
          messageId: bundle.messageId,
          sequence: bundle.sequence,
          images: bundle.images,
        })
      }
      const entry = toSpineEntry(bundle, includeResumableHints)
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
      const baseOverhead = spine.length === 0 ? 2 : 1
      if (entryBytes + 2 > maxSpineBytes) return
      while (
        spine.length > 0 &&
        (spine.length >= CONTEXT_BROKER_MAX_SPINE_ENTRIES ||
          spineBytes + baseOverhead + entryBytes > maxSpineBytes)
      ) {
        spine.shift()
        spineBytes = encodedJsonBytes(spine)
      }
      const nextOverhead = spine.length === 0 ? 2 : 1
      if (
        spine.length < CONTEXT_BROKER_MAX_SPINE_ENTRIES &&
        spineBytes + nextOverhead + entryBytes <= maxSpineBytes
      ) {
        spine.push(entry)
        spineBytes += nextOverhead + entryBytes
      }
    }

    const ingestBundle = (bundle: HandoffBundle): void => {
      if (excludeMessageId && bundle.messageId === excludeMessageId) return
      if (seenMessageIds.has(bundle.messageId)) return
      seenMessageIds.add(bundle.messageId)
      sourceRefs.push(toHandoffSourceRef(bundle))
      inlineBundles.push(bundle)
      while (inlineBundles.length > CONTEXT_BROKER_RECENT_TURNS) {
        const folded = inlineBundles.shift()
        if (folded) pushSpine(folded, l1BudgetBytes)
      }
    }

    // Only the repository selects sources. Folding changes the inline view, never the grants.
    for await (const message of this.deps.conversations.readHandoffSources(
      sessionId,
      targetAgentId,
      range.afterSequence,
      effectiveThrough,
      signal,
      excludeMessageId,
      workflow,
      targetRoleId,
      targetRolePersistence,
      input.resumeParentRunId,
      (omitted) => {
        earlierOmittedCount = omitted
        historySelections++
      },
    )) {
      checkDeadline()
      ingestBundle(message)
    }

    const hasPriorHistory = inlineBundles.length > 0 || spine.length > 0 || earlierOmittedCount > 0
    const initialUserRequest =
      !workflow &&
      hasPriorHistory &&
      typeof this.deps.conversations.readInitialUserRequestAnchor === 'function'
        ? this.deps.conversations.readInitialUserRequestAnchor(sessionId, {
            excludeMessageId,
            maxSequence: effectiveThrough,
          })
        : undefined
    const recentActivitySummary =
      !workflow &&
      hasPriorHistory &&
      typeof this.deps.conversations.readRecentActivityErrorSummary === 'function'
        ? this.deps.conversations.readRecentActivityErrorSummary(
            sessionId,
            activityThroughSequence !== undefined
              ? { throughSequence: activityThroughSequence }
              : undefined,
          )
        : []
    const anchorBytes = initialUserRequest
      ? Buffer.byteLength(JSON.stringify(initialUserRequest), 'utf8')
      : 0
    const activityBytes = encodedJsonBytes(recentActivitySummary)
    const reservedMetaBytes = anchorBytes + activityBytes
    const sharedHistoryBudget = Math.max(0, l1BudgetBytes - reservedMetaBytes)

    // Trim oldest spine text entries if metadata + spine exceeds the dynamic L1 budget.
    while (spine.length > 0 && spineBytes > sharedHistoryBudget) {
      spine.shift()
      spineBytes = encodedJsonBytes(spine)
    }

    // Enforce the shared dynamic L1 budget across metadata, spine, and inline unseen turns.
    if (!workflow) {
      for (const [index, bundle] of inlineBundles.entries()) {
        inlineBundles[index] = inlineHistoryBundle(bundle)
      }
    }
    let inlineBytes = encodedJsonBytes(inlineBundles)
    while (
      inlineBundles.length > 0 &&
      (reservedMetaBytes + spineBytes + inlineBytes > l1BudgetBytes ||
        inlineBytes > HANDOFF_SAFETY_BYTES)
    ) {
      const folded = inlineBundles.shift()
      if (!folded) break
      pushSpine(folded, sharedHistoryBudget)
      inlineBytes = encodedJsonBytes(inlineBundles)
    }

    return {
      targetAgentId,
      ...(contextMode ? { contextMode } : {}),
      l1BudgetBytes,
      ...(initialUserRequest ? { initialUserRequest } : {}),
      ...(recentActivitySummary.length > 0 ? { recentActivitySummary } : {}),
      ...(earlierOmittedCount > 0 ? { earlierOmittedCount } : {}),
      inlineBundles,
      ...(includeResumableHints ? { includeResumableHints: true } : {}),
      foldedImageGroups,
      spine,
      sourceRefs,
      historySelections,
      afterSequence: range.afterSequence,
      throughSequence: effectiveThrough,
      ...(input.omitFoldedImages ? { foldedImageOmittedCount } : {}),
    }
  }

  private collectPeerWorkspaceChanges(
    candidates: ReturnType<ConversationRepository['workspaceDelivery']>['candidates'],
    signal: AbortSignal,
  ) {
    if (!this.deps.workspaceChanges || !candidates.length)
      return { peers: [] as PeerWorkspaceChangeLedgerEntry[], partial: candidates.length > 0 }
    let partial = false
    const deadline = Date.now() + HANDOFF_READ_DEADLINE_MS
    const checkDeadline = (): void => {
      if (signal.aborted || Date.now() >= deadline) {
        throw new HandoffSourceUnavailableError('Reading the Agent handoff timed out.')
      }
    }
    const isCancellation = (error: unknown): boolean =>
      signal.aborted || Date.now() >= deadline || error instanceof HandoffSourceUnavailableError
    checkDeadline()
    const entries: PeerWorkspaceChangeLedgerEntry[] = []
    let totalLedgerBytes = 2

    for (const candidate of candidates) {
      if (entries.length >= CONTEXT_BROKER_MAX_LEDGER_RUNS) break
      checkDeadline()

      let summary: ReturnType<WorkspaceChanges['summary']>
      try {
        summary = this.deps.workspaceChanges.summary(candidate.runId)
      } catch (error) {
        if (isCancellation(error)) throw error
        continue
      }
      if (!summary || summary.fileCount <= 0 || summary.state === 'undone') continue

      const buildEntry = (
        entryFiles: PeerWorkspaceChangeFile[],
        clippedCount: number,
      ): PeerWorkspaceChangeLedgerEntry => ({
        runId: summary.runId,
        agentId: summary.agentId,
        sequence: candidate.sequence,
        ...(clippedCount > 0 ? { truncatedFileCount: clippedCount } : {}),
        files: entryFiles,
      })

      const separatorBytes = entries.length > 0 ? 1 : 0
      const files: PeerWorkspaceChangeFile[] = []
      let truncatedFileCount = 0
      let budgetExhausted = false
      let afterPath: string | undefined
      let hitPageCapWithMore = false

      for (let pageIndex = 0; pageIndex < MAX_CHANGE_SET_PAGES; pageIndex += 1) {
        checkDeadline()
        let page: ReturnType<WorkspaceChanges['readPage']>
        try {
          page = this.deps.workspaceChanges.readPage(
            afterPath === undefined
              ? { changeSetId: candidate.changeSetId }
              : { changeSetId: candidate.changeSetId, afterPath },
          )
        } catch (error) {
          if (isCancellation(error)) throw error
          partial = true
          break
        }
        for (const file of page.files) {
          if (file.hidden || Reflect.get(file, 'undone') === true) continue
          if (budgetExhausted) {
            truncatedFileCount += 1
            continue
          }
          const projected: PeerWorkspaceChangeFile = {
            path: file.path,
            kind: file.kind,
            additions: file.additions,
            deletions: file.deletions,
          }
          // Enforce actual encoded JSON byte limit starting from the very first entry/file,
          // reserving room for a truncatedFileCount marker in case later files are clipped.
          const probeEntry = buildEntry([...files, projected], 9999)
          const probeBytes = Buffer.byteLength(JSON.stringify(probeEntry), 'utf8')
          if (totalLedgerBytes + separatorBytes + probeBytes > CONTEXT_BROKER_MAX_LEDGER_BYTES) {
            budgetExhausted = true
            truncatedFileCount += 1
            continue
          }
          files.push(projected)
        }
        if (!page.nextPath) break
        if (page.nextPath === afterPath) {
          partial = true
          break
        }
        if (pageIndex === MAX_CHANGE_SET_PAGES - 1) {
          hitPageCapWithMore = true
          break
        }
        afterPath = page.nextPath
      }

      if (hitPageCapWithMore && truncatedFileCount === 0) {
        truncatedFileCount = 1
      }
      if (!files.length && truncatedFileCount === 0) continue

      const entry = buildEntry(files, truncatedFileCount)
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
      if (totalLedgerBytes + separatorBytes + entryBytes > CONTEXT_BROKER_MAX_LEDGER_BYTES) {
        break
      }
      entries.push(entry)
      totalLedgerBytes += separatorBytes + entryBytes
      if (budgetExhausted) break
    }

    return {
      peers: entries.toReversed(),
      partial:
        partial ||
        entries.length < candidates.length ||
        entries.some((entry) => !!entry.truncatedFileCount),
    }
  }

  buildPromptEnvelope(input: {
    sessionId: string
    message: Pick<ConversationSnapshot['messages'][number], 'id' | 'content'>
    comments: AnchoredComment[]
    handoff?: CollectedHandoff | undefined
    pendingImages?: ConversationImage[] | undefined
    imageOwner?: string | undefined
    preparedSkills?: PersistedSkillInvocation | undefined
    suppressSkillInvocation?: boolean | undefined
    suppressInputBatch?: boolean | undefined
  }): AgentPromptEnvelope {
    const {
      sessionId,
      message,
      comments,
      handoff,
      pendingImages,
      imageOwner,
      suppressSkillInvocation,
      suppressInputBatch,
    } = input
    const imageMetadata =
      pendingImages ?? this.deps.conversations.imagesForMessage(message.id, sessionId)
    const currentImages = imageMetadata.map((image) => {
      if (!this.deps.images) throw new Error('Image input is unavailable.')
      return this.deps.images.resolve(sessionId, image, imageOwner)
    })
    const persisted = suppressSkillInvocation
      ? undefined
      : 'preparedSkills' in input
        ? input.preparedSkills
        : this.deps.conversations.persistedSkillInvocation(message.id, sessionId)
    const skillInvocation = nativeInvocationPart(persisted)
    const universalSkillInvocation = universalInvocationPart(persisted)
    const inlineBundles = handoff?.inlineBundles ?? []
    const foldedImageGroups = handoff?.foldedImageGroups ?? []
    const spine = handoff?.spine ?? []
    const handoffImages = foldedImageGroups.map(({ messageId, images }) => ({
      messageId,
      images: images.map((image) => {
        if (!this.deps.images) throw new Error('Saved image input is unavailable.')
        return this.deps.images.resolve(sessionId, image)
      }),
    }))

    const envelope: AgentPromptEnvelope = {
      version: 'pact-agent-prompt-v1',
      sessionId,
      ...(handoff?.contextMode ? { contextMode: handoff.contextMode } : {}),
      ...(skillInvocation ? { skillInvocation } : {}),
      ...(universalSkillInvocation ? { universalSkillInvocation } : {}),
      message: {
        ...message,
        ...(persisted?.version === 'pact-universal-v1' ? { content: persisted.arguments } : {}),
        ...(currentImages.length ? { images: currentImages } : {}),
      },
      inputBatchRef: suppressInputBatch
        ? undefined
        : (this.deps.conversations.inputBatchForMessage(sessionId, message.id) ?? undefined),
      comments: comments.map(({ id, body, anchor }) => ({ id, body, anchor })),
      ...(handoff?.initialUserRequest ? { initialUserRequest: handoff.initialUserRequest } : {}),
      ...(handoff?.recentActivitySummary?.length
        ? { recentActivitySummary: handoff.recentActivitySummary }
        : {}),
      ...(handoff?.earlierOmittedCount
        ? { handoffEarlierOmittedCount: handoff.earlierOmittedCount }
        : {}),
      ...(handoffImages.length > 0 ? { handoffImages } : {}),
      ...(inlineBundles.length > 0
        ? {
            handoffContext: inlineBundles.map(
              ({
                messageId,
                speaker,
                originCrossSession,
                resumableRoleSlug,
                resumableRunId,
                content,
                comments: sent,
                images,
                terminalAttachments,
                conversationAttachments,
              }) => {
                const entry: NonNullable<AgentPromptEnvelope['handoffContext']>[number] = {
                  messageId,
                  inputBatchRef:
                    this.deps.conversations.inputBatchForMessage(sessionId, messageId) ?? undefined,
                  speaker,
                  ...(originCrossSession ? { originCrossSession } : {}),
                  ...(handoff?.includeResumableHints && resumableRoleSlug && resumableRunId
                    ? { resumableRoleSlug, resumableRunId }
                    : {}),
                  content: handoffText(speaker, content),
                  comments: sent,
                  ...(terminalAttachments?.length ? { terminalAttachments } : {}),
                  ...(conversationAttachments?.length ? { conversationAttachments } : {}),
                }
                if (images?.length) {
                  entry.images = images.map((image) => {
                    if (!this.deps.images) throw new Error('Saved image input is unavailable.')
                    return this.deps.images.resolve(sessionId, image)
                  })
                }
                return entry
              },
            ),
          }
        : {}),
      ...(spine.length > 0 ? { handoffSpine: spine } : {}),
      ...(handoff?.foldedImageOmittedCount !== undefined
        ? { foldedImageOmittedCount: handoff.foldedImageOmittedCount }
        : {}),
    }
    if (handoff)
      this.ranges.set(envelope, {
        afterSequence: handoff.afterSequence,
        throughSequence: handoff.throughSequence,
      })
    if (handoff?.targetAgentId) {
      this.envelopeTargets.set(envelope, handoff.targetAgentId)
    }
    if (handoff?.l1BudgetBytes) {
      this.envelopeL1Budgets.set(envelope, handoff.l1BudgetBytes)
    }
    if (inlineBundles.length > 0) {
      this.inlineMetadata.set(
        envelope,
        new Map(
          inlineBundles.map(({ messageId, sequence, content, historyHintOffset }) => [
            messageId,
            historyHintOffset === undefined
              ? { sequence }
              : { sequence, excerpt: { text: content, offset: historyHintOffset } },
          ]),
        ),
      )
    }
    return envelope
  }

  // Only the batch owns this template. Mutable L1 windows and grants belong to each Run.
  prepareDirectFanout(
    batchId: string,
    roles: readonly SessionRole[],
    base: AgentPromptEnvelope,
    handoff: CollectedHandoff,
  ) {
    const snapshotBytes = freezeNativeJsonFrame({ base, sourceRefs: handoff.sourceRefs })
    const imageCount = agentPromptImageGroups(base).reduce(
      (sum, group) => sum + group.images.length,
      0,
    )
    const range = this.ranges.get(base)
    const metadata = this.inlineMetadata.get(base)
    let firstError: unknown
    const targets = roles.flatMap((role, index) => {
      const targetOrdinal = index + 1
      const prompt: AgentPromptEnvelope = {
        ...base,
        targetAgentId: role.agentId,
        message: { ...base.message },
        comments: [...base.comments],
        ...(base.handoffContext ? { handoffContext: base.handoffContext.slice() } : {}),
        handoffSpine: base.handoffSpine?.slice(),
        recentActivitySummary: base.recentActivitySummary?.slice(),
      }
      this.ranges.set(prompt, { ...range, targetOrdinal })
      this.envelopeL1Budgets.set(prompt, this.l1BudgetForEnvelope(base))
      if (metadata) this.inlineMetadata.set(prompt, metadata)
      try {
        this.assertPromptFitsBudget(prompt, role.agentId, role.instructions)
        return [{ role, prompt, targetOrdinal }]
      } catch (error) {
        firstError ??= error
        this.reportFanoutFailure(
          { sessionId: base.sessionId, fanoutBatchId: batchId, agentId: role.agentId },
          targetOrdinal,
          'budget',
          error,
        )
        return []
      }
    })
    if (!targets.length) throw firstError ?? new HandoffSourceUnavailableError()
    recordDiagnostic({
      operation: 'delegation',
      delegationStage: 'fanout_prepare',
      phase: 'completed',
      level: 'debug',
      scope: 'request',
      sessionId: base.sessionId,
      operationId: batchId,
      fanoutPreparation: {
        kind: 'direct',
        targets: roles.length,
        historySelections: handoff.historySelections ?? 0,
        snapshotBytes,
        sharedTargets: targets.length - 1,
        throughSequence: handoff.throughSequence ?? -1,
        imageCount,
      },
    })
    return targets
  }

  reportFanoutFailure(
    owner: Pick<AgentRun, 'sessionId' | 'agentId' | 'fanoutBatchId'> & { id?: string },
    target: number | AgentPromptEnvelope,
    stage: FanoutDispatchFailure['stage'],
    error?: unknown,
  ) {
    const targetOrdinal =
      typeof target === 'number' ? target : this.ranges.get(target)?.targetOrdinal
    if (!owner.fanoutBatchId || !targetOrdinal) return
    let reason: FanoutDispatchFailure['reason'] = 'dispatch_failed'
    if (error instanceof HandoffTooLargeError) reason = 'handoff_too_large'
    else if (error instanceof HandoffSourceUnavailableError) reason = 'source_unavailable'
    else if (error instanceof RunOperationConflictError)
      reason = error.cause === 'role_changed' ? 'role_changed' : 'run_conflict'
    else if (stage === 'capacity') reason = 'slot_failed'
    else if (stage === 'sandbox') reason = 'sandbox_blocked'
    else if (stage === 'adapter') reason = 'adapter_failed'
    else if (stage === 'publish') reason = 'publish_failed'
    else if (stage === 'budget') reason = 'budget_failed'
    recordDiagnostic({
      operation: 'delegation',
      delegationStage: 'fanout_dispatch',
      phase: 'failed',
      level: 'warn',
      scope: owner.id ? 'run' : 'request',
      operationId: owner.fanoutBatchId,
      sessionId: owner.sessionId,
      runId: owner.id,
      agentId: owner.agentId,
      fanoutPreparation: { kind: 'direct', targetOrdinal, stage, reason, runCreated: !!owner.id },
    })
  }

  checkFanoutBudget(prompt: AgentPromptEnvelope, agentId: RuntimeAgentId, instructions?: string) {
    if (this.ranges.get(prompt)?.targetOrdinal)
      this.assertPromptFitsBudget(prompt, agentId, instructions)
  }

  /** Reject oversized serialized prompts or target-aware native image working budgets before acceptance. */
  assertPromptFitsBudget(
    prompt: AgentPromptEnvelope,
    targetAgentId?: RuntimeAgentId,
    roleInstructions = '',
  ): void {
    const instructionBytes = Buffer.byteLength(roleInstructions)
    const serializedBytes =
      Buffer.byteLength(serializeAgentPromptEnvelope(prompt), 'utf8') + instructionBytes
    if (serializedBytes > HANDOFF_SAFETY_BYTES) {
      throw new HandoffTooLargeError('The Agent context is too large to send safely.')
    }
    const imageGroups = agentPromptImageGroups(prompt)
    if (imageGroups.length > FROZEN_EXECUTION_INPUT_ITEMS) {
      throw new HandoffTooLargeError('The required Agent images exceed the safe item budget.')
    }
    const allImages = imageGroups.flatMap((group) => group.images)
    if (allImages.length > 0) {
      const effectiveTarget =
        targetAgentId ?? prompt.targetAgentId ?? this.envelopeTargets.get(prompt)
      const estimatedWorkingBytes =
        effectiveTarget === 'codex'
          ? freezeNativeJsonFrame(codexPromptInput(prompt)) + instructionBytes * 2 + 256 * 1024
          : serializedBytes * 2 + nativeImagePreparationBytes(allImages) + 256 * 1024
      if (estimatedWorkingBytes > NATIVE_OWNER_WORKING_BYTES) {
        throw new HandoffTooLargeError(
          'The required Agent images exceed the safe native working budget.',
        )
      }
    }
  }

  /**
   * L0 (<= 24 KiB): Check remaining inline budget BEFORE querying SQLite, then read bounded,
   * verified frozen Batch members by ordinal while preserving the full Batch ref for pagination.
   */
  inlineCurrentComments(
    envelope: AgentPromptEnvelope,
    target: { sessionId: string; runId: string; batchId?: string | undefined },
  ): void {
    if (envelope.comments.length > 0) return
    const batchId = target.batchId ?? envelope.inputBatchRef?.id
    if (!batchId || envelope.inputBatchRef?.memberCount === 0) return
    const baseBytes =
      Buffer.byteLength(envelope.message.content, 'utf8') +
      (envelope.userClarification
        ? Buffer.byteLength(
            JSON.stringify({
              question: envelope.userClarification.question,
              answer: envelope.userClarification.answer,
            }),
            'utf8',
          )
        : 0)
    const remainingBytes = CONTEXT_BROKER_L0_MAX_BYTES - baseBytes
    if (remainingBytes <= 0) return
    const inlined = this.deps.conversations.readFrozenBatchInlineComments({
      sessionId: target.sessionId,
      runId: target.runId,
      batchId,
      maxBytes: remainingBytes,
      maxItems: FROZEN_EXECUTION_INPUT_ITEMS,
    })
    if (inlined.length > 0) {
      envelope.comments = inlined
    }
  }

  /**
   * L1 (<= 4 KiB inside shared 32 KiB L1 budget): Attach bounded summaries of workspace
   * restores and undos applied since the target Agent's last acknowledged watermark.
   */
  attachWorkspaceStateEvents(
    envelope: AgentPromptEnvelope,
    sessionId: string,
    agentId: RuntimeAgentId,
    bindingGeneration: number,
    options?: {
      roleId?: string | undefined
      ephemeralCold?: boolean | undefined
      afterJournalSeq?: number | undefined
    },
  ): number {
    const { events: raw, hasMore } = this.deps.conversations.unseenWorkspaceStateEvents(
      sessionId,
      agentId,
      bindingGeneration,
      {
        afterJournalSeq: options?.afterJournalSeq,
        ...(options?.roleId ? { roleId: options.roleId } : {}),
        ...(options?.ephemeralCold ? { ephemeralCold: true } : {}),
      },
    )
    if (!raw.length) {
      envelope.workspaceStateEvents = undefined
      return -1
    }
    const events: WorkspaceStateSyncEvent[] = raw.map((entry) =>
      entry.kind === 'checkpoint_worktree_forked'
        ? entry
        : { ...entry, files: entry.files.map(({ path, action }) => ({ path, action })) },
    )
    // Enforce the 4 KiB workspace-sync budget by trimming older file lists first, then older events.
    while (events.length > 0 && encodedJsonBytes(events) > WORKSPACE_STATE_SYNC_MAX_BYTES) {
      const trimmable = events.find(
        (entry) => entry.kind !== 'checkpoint_worktree_forked' && entry.files.length > 0,
      )
      if (trimmable && trimmable.kind !== 'checkpoint_worktree_forked') {
        trimmable.files.pop()
        trimmable.truncatedFileCount = Math.max(
          (trimmable.truncatedFileCount ?? 0) + 1,
          trimmable.appliedFileCount - trimmable.files.length,
        )
        continue
      }
      const oldestNormal = events.findIndex((event) => event.kind !== 'checkpoint_worktree_forked')
      if (events.length === 1 || oldestNormal < 0) break
      events.splice(oldestNormal, 1)
    }
    const bounded = encodedJsonBytes(events) <= WORKSPACE_STATE_SYNC_MAX_BYTES ? events : []
    if (!bounded.length) {
      envelope.workspaceCoverage = 'partial'
      envelope.workspaceStateEvents = undefined
      return -1
    }
    if (
      hasMore ||
      bounded.length < raw.length ||
      bounded.some((e) => e.kind !== 'checkpoint_worktree_forked' && e.truncatedFileCount)
    )
      envelope.workspaceCoverage = 'partial'
    envelope.workspaceStateEvents = bounded
    this.trimL1HistoryToBudget(envelope, 0)
    return bounded.at(-1)?.sequence ?? -1
  }

  private l1BudgetForEnvelope(envelope: AgentPromptEnvelope): number {
    return this.envelopeL1Budgets.get(envelope) ?? CONTEXT_BROKER_L1_MAX_BYTES
  }

  private trimL1HistoryToBudget(envelope: AgentPromptEnvelope, reservedBytes: number): void {
    const budgetBytes = this.l1BudgetForEnvelope(envelope)
    const l1HistoryBytes = (): number =>
      encodedJsonBytes(envelope.peerWorkspaceChanges ?? []) +
      encodedJsonBytes(envelope.workspaceStateEvents ?? []) +
      (envelope.initialUserRequest
        ? Buffer.byteLength(JSON.stringify(envelope.initialUserRequest), 'utf8')
        : 0) +
      encodedJsonBytes(envelope.recentActivitySummary ?? []) +
      encodedJsonBytes(envelope.handoffSpine ?? []) +
      encodedJsonBytes(envelope.handoffContext ?? [])
    const metadata = this.inlineMetadata.get(envelope)
    while (
      envelope.handoffSpine &&
      envelope.handoffSpine.length > 0 &&
      l1HistoryBytes() + reservedBytes > budgetBytes
    ) {
      envelope.handoffSpine.shift()
    }
    if (envelope.handoffSpine && envelope.handoffSpine.length === 0) {
      delete envelope.handoffSpine
    }
    while (
      envelope.handoffContext &&
      envelope.handoffContext.length > 0 &&
      l1HistoryBytes() + reservedBytes > budgetBytes
    ) {
      const folded = envelope.handoffContext.shift()
      if (!folded) break
      if (folded.images?.length && envelope.foldedImageOmittedCount !== undefined)
        envelope.foldedImageOmittedCount += folded.images.length
      else if (folded.images?.length) {
        envelope.handoffImages = [
          ...(envelope.handoffImages ?? []),
          { messageId: folded.messageId, images: folded.images },
        ]
      }
      const terminalPrefix = summarizeTerminalAttachmentsForSpine(folded.terminalAttachments)
      const conversationPrefix = summarizeConversationAttachmentsForSpine(
        folded.conversationAttachments,
      )
      const baseText = [
        terminalPrefix,
        conversationPrefix,
        handoffText(folded.speaker, folded.content),
      ]
        .filter(Boolean)
        .join(' ')
      const previewSource =
        !folded.inputBatchRef && folded.comments.length > 0
          ? `[${folded.comments.length} comment(s)] ${baseText}`
          : baseText
      const spineEntry: HandoffSpineEntry = {
        messageId: folded.messageId,
        sequence: metadata?.get(folded.messageId)?.sequence ?? 0,
        speaker: folded.speaker,
        ...(folded.originCrossSession ? { originCrossSession: folded.originCrossSession } : {}),
        ...(folded.resumableRoleSlug && folded.resumableRunId
          ? {
              resumableRoleSlug: folded.resumableRoleSlug,
              resumableRunId: folded.resumableRunId,
            }
          : {}),
        chars: folded.content.length,
        preview: normalizePreview(previewSource, CONTEXT_BROKER_SPINE_PREVIEW_CHARS),
      }
      const nextSpine = [...(envelope.handoffSpine ?? []), spineEntry]
      while (nextSpine.length > CONTEXT_BROKER_MAX_SPINE_ENTRIES) {
        nextSpine.shift()
      }
      const staticOverhead =
        encodedJsonBytes(envelope.peerWorkspaceChanges ?? []) +
        encodedJsonBytes(envelope.workspaceStateEvents ?? []) +
        (envelope.initialUserRequest
          ? Buffer.byteLength(JSON.stringify(envelope.initialUserRequest), 'utf8')
          : 0) +
        encodedJsonBytes(envelope.recentActivitySummary ?? [])
      while (
        nextSpine.length > 1 &&
        staticOverhead +
          encodedJsonBytes(nextSpine) +
          encodedJsonBytes(envelope.handoffContext) +
          reservedBytes >
          budgetBytes
      ) {
        nextSpine.shift()
      }
      if (
        staticOverhead +
          encodedJsonBytes(nextSpine) +
          encodedJsonBytes(envelope.handoffContext) +
          reservedBytes <=
        budgetBytes
      ) {
        envelope.handoffSpine = nextSpine
      }
    }
    if (envelope.handoffContext && envelope.handoffContext.length === 0) {
      delete envelope.handoffContext
    }
    // Enforce the envelope's dynamic L1 tier budget strictly even when optional summaries/anchors
    // combine with mandatory workspaceStateEvents on tight 12 KiB tiers.
    while (
      envelope.recentActivitySummary &&
      envelope.recentActivitySummary.length > 0 &&
      l1HistoryBytes() + reservedBytes > budgetBytes
    ) {
      envelope.recentActivitySummary.pop()
    }
    if (envelope.recentActivitySummary && envelope.recentActivitySummary.length === 0) {
      delete envelope.recentActivitySummary
    }
    if (envelope.initialUserRequest && l1HistoryBytes() + reservedBytes > budgetBytes) {
      delete envelope.initialUserRequest
    }
    while (
      envelope.peerWorkspaceChanges &&
      envelope.peerWorkspaceChanges.length > 0 &&
      l1HistoryBytes() + reservedBytes > budgetBytes
    ) {
      envelope.peerWorkspaceChanges.shift()
      envelope.workspaceCoverage = 'partial'
    }
    if (envelope.peerWorkspaceChanges && envelope.peerWorkspaceChanges.length === 0) {
      delete envelope.peerWorkspaceChanges
    }
  }

  /**
   * L1 (<= 32 KiB): Attach bounded Plan/Review status and, in open collaboration mode,
   * a bounded reference excerpt of the latest plan within the shared 32 KiB L1 budget.
   */
  attachPlanSummary(envelope: AgentPromptEnvelope, sessionId: string, runId: string): void {
    const task = envelope.collaboration
    if (!task) {
      envelope.planSummary = undefined
      return
    }
    const stage = envelope.collaborationAuthorization?.stage ?? task.stage
    const reviewVerdict = task.review?.verdict
    if (task.planVersion <= 0 && !reviewVerdict) {
      envelope.planSummary = undefined
      return
    }
    const summary: AgentPromptPlanSummary = {
      version: task.planVersion,
      stage,
      ...(reviewVerdict ? { reviewVerdict } : {}),
    }
    const budgetBytes = this.l1BudgetForEnvelope(envelope)
    const l1HistoryBytes = (): number =>
      encodedJsonBytes(envelope.peerWorkspaceChanges ?? []) +
      encodedJsonBytes(envelope.workspaceStateEvents ?? []) +
      (envelope.initialUserRequest
        ? Buffer.byteLength(JSON.stringify(envelope.initialUserRequest), 'utf8')
        : 0) +
      encodedJsonBytes(envelope.recentActivitySummary ?? []) +
      encodedJsonBytes(envelope.handoffSpine ?? []) +
      encodedJsonBytes(envelope.handoffContext ?? [])
    const baseSummaryBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8')
    // Ensure the shared dynamic L1 budget accommodates the base planSummary metadata alongside
    // peer workspace ledger, workspace sync events, anchor, activity, spine, and inline unseen history.
    this.trimL1HistoryToBudget(envelope, baseSummaryBytes)

    const usedBeforePlan = l1HistoryBytes()
    const remainingForPlan = budgetBytes - usedBeforePlan
    const planDoc = task.planReference?.document
    if (isCollaborationOpenMode(task) && planDoc && remainingForPlan > baseSummaryBytes + 20) {
      try {
        const row = this.deps.conversations.collaborationDocumentRow(sessionId, planDoc)
        const page = this.deps.conversations.readPage({
          scope: 'collaboration-text',
          sessionId,
          runId: row.sourceRunId ?? runId,
          document: planDoc,
          offset: 0,
        })
        if (page.scope === 'collaboration-text' && page.text.trim()) {
          const rawText = page.text.trim()
          const maxExcerptBytes = Math.min(
            CONTEXT_BROKER_PLAN_EXCERPT_MAX_BYTES,
            remainingForPlan - baseSummaryBytes - 16,
          )
          if (maxExcerptBytes > 4) {
            let charLimit = Math.min(rawText.length, CONTEXT_BROKER_PLAN_EXCERPT_MAX_CHARS)
            let byteLimit = maxExcerptBytes
            while (charLimit > 0 && byteLimit > 4) {
              const candidate = boundUtf8Text(rawText, charLimit, byteLimit)
              if (!candidate) break
              const totalL1Bytes =
                usedBeforePlan +
                Buffer.byteLength(JSON.stringify({ ...summary, excerpt: candidate }), 'utf8')
              if (totalL1Bytes <= budgetBytes) {
                summary.excerpt = candidate
                break
              }
              charLimit = Math.floor(charLimit * 0.8)
              byteLimit = Math.floor(byteLimit * 0.8)
            }
          }
        }
      } catch {
        // Plan excerpt is a read-only convenience projection; full plan remains readable via L2.
      }
    }
    envelope.planSummary = summary
  }

  // Freeze the history boundary once, before the adapter receives any source handles.
  historyThroughSequence(run: AgentRun, delegatedFanoutThrough?: number): number {
    if (run.fanoutBatchId) {
      if (run.delegationId) return delegatedFanoutThrough ?? -1
      return (
        (this.deps.conversations.messageMetadata(run.userMessageId, run.sessionId)?.sequence ?? 0) -
        1
      )
    }
    return this.deps.conversations.handoffRange(
      run.sessionId,
      run.agentId,
      run.roleId,
      'ephemeral_cold',
    ).throughSequence
  }

  historyAccess(
    run: AgentRun,
    envelope: AgentPromptEnvelope,
    mainSession: boolean,
    fanoutThrough?: number,
    strictFrozenHistoryScope = false,
  ) {
    const workflow = envelope.delegatedWorkflowSources
    const parent = run.delegationId
      ? this.deps.conversations.getRoleDelegation(run.delegationId)
      : undefined
    const auth = parent
      ? this.deps.conversations.collaborationTurnAuthorization(parent.parentRunId)
      : undefined
    if (
      (auth && run.roleId !== LEAD_ROLE_ID && !workflow) ||
      (workflow &&
        (!mainSession ||
          !auth ||
          auth.taskId !== workflow.taskId ||
          auth.stage !== workflow.stage ||
          auth.inputSequence !== workflow.inputSequence ||
          parent?.specialistRunId !== run.id))
    )
      throw new HandoffSourceUnavailableError(
        'The delegated workflow scope changed before dispatch.',
      )
    const roleId = run.roleId ?? LEAD_ROLE_ID
    const invocation: RoleInvocation = run.delegationId
      ? roleId === LEAD_ROLE_ID
        ? { kind: 'lead_clarification' }
        : {
            kind: 'delegated',
            resumeDelegationId: run.resumeFromDelegationId ?? run.resumeFromRunId,
          }
      : roleId === LEAD_ROLE_ID
        ? { kind: 'lead' }
        : {
            kind: 'direct',
            resumeFromRunId: run.resumeFromRunId,
            independentReview:
              run.contextMode === 'clean_brief' && !run.resumeFromRunId ? true : undefined,
          }
    const stage =
      workflow?.stage ??
      envelope.collaborationAuthorization?.stage ??
      envelope.collaboration?.stage ??
      run.collaboration?.stage
    const policy = resolveRoleExecutionPolicy({
      roleId,
      capability: run.roleCapability ?? 'write',
      turnWriteAccess: run.turnWriteAccess ?? 'write',
      invocation,
      collaborationStage: stage,
      isSideChat: !mainSession,
      strictFrozenReadOnly: strictFrozenHistoryScope,
      planReviewReply: stage === 'reply' && run.rolePersistence === 'persistent',
    })
    if (!policy.ok) throw new HandoffSourceUnavailableError(policy.message)
    const allowSessionSearch =
      (policy.historyAccess === 'search' || policy.historyAccess === 'session_history') &&
      (!run.delegationId || !!parent)
    const throughSequence =
      allowSessionSearch || workflow
        ? (this.ranges.get(envelope)?.throughSequence ??
          this.historyThroughSequence(run, fanoutThrough))
        : undefined
    const history =
      throughSequence === undefined
        ? undefined
        : workflow
          ? {
              throughSequence,
              workflowScope: { taskId: workflow.taskId, inputSequence: workflow.inputSequence },
            }
          : policy.historyAccess === 'session_history'
            ? { throughSequence }
            : undefined
    return {
      history,
      allowSessionSearch,
      maxSearchSequence: allowSessionSearch ? throughSequence : undefined,
      policy,
      invocation: invocation.kind,
      stage,
    }
  }

  prepareDelivery(
    run: AgentRun,
    envelope: AgentPromptEnvelope,
    signal: AbortSignal,
    access: ReturnType<CrossAgentContextBroker['historyAccess']>,
  ) {
    const { policy, invocation, stage } = access
    envelope.allowSessionSearch = access.allowSessionSearch
    // Collection precedes authorization. Only amend the marker we generated, never quoted text.
    const metadata = this.inlineMetadata.get(envelope)
    const entries = envelope.handoffContext
    if (metadata && entries) {
      for (const [index, entry] of entries.entries()) {
        const excerpt = metadata.get(entry.messageId)?.excerpt
        if (!excerpt) continue
        const { text, offset } = excerpt
        const content =
          access.history && access.allowSessionSearch
            ? text.slice(0, offset) + HISTORY_HINT + text.slice(offset)
            : text
        if (content !== entry.content) entries[index] = Object.freeze({ ...entry, content })
      }
    }
    const priorCoverage = envelope.workspaceCoverage
    const sync = policy.syncWorkspace ? this.deps.conversations.workspaceDelivery(run) : undefined
    if (sync) {
      const { peers, partial } = this.collectPeerWorkspaceChanges(sync.candidates, signal)
      if (peers.length) envelope.peerWorkspaceChanges = peers
      if (sync.truncated || partial) envelope.workspaceCoverage = 'partial'
      this.attachWorkspaceStateEvents(
        envelope,
        run.sessionId,
        run.agentId,
        run.bindingGeneration ?? 1,
        {
          roleId: run.roleId,
          ephemeralCold: run.rolePersistence === 'ephemeral_cold',
          afterJournalSeq: sync.after ?? -1,
        },
      )
      this.trimL1HistoryToBudget(envelope, 0)
      if (sync.basis === 'missing') envelope.workspaceCoverage = 'missing'
    }
    this.attachPlanSummary(envelope, run.sessionId, run.id)
    // Only an unrecoverable gap can be acknowledged by delivering the recheck notice itself.
    const truncated = Boolean(envelope.workspaceCoverage)
    if (sync?.recordingGap && !truncated) envelope.workspaceCoverage = 'partial'
    const peers = envelope.peerWorkspaceChanges ?? []
    const range = this.ranges.get(envelope)
    const contextDelivery: ContextDeliveryDiagnostic = {
      invocation,
      contextMode: run.contextMode,
      threadMode: policy.threadMode,
      rolePersistence: run.rolePersistence,
      historyAccess: policy.historyAccess,
      workflowStage: stage,
      afterSequence: range?.afterSequence,
      throughSequence:
        range?.throughSequence ?? access.history?.throughSequence ?? access.maxSearchSequence,
      inlineCount: envelope.handoffContext?.length ?? 0,
      spineCount: envelope.handoffSpine?.length ?? 0,
      peerRunCount: peers.length,
      peerFileCount: peers.reduce((total, entry) => total + entry.files.length, 0),
      workspaceEventCount: envelope.workspaceStateEvents?.length ?? 0,
      rootImageCount: envelope.message.images?.length ?? 0,
      foldedImageOmittedCount: envelope.foldedImageOmittedCount,
      workspaceBasis: sync?.basis ?? 'none',
      workspaceAfterJournalSeq: sync?.after,
      workspaceThroughJournalSeq: sync?.through,
      workspaceCoverage: envelope.workspaceCoverage ?? (sync ? 'complete' : 'none'),
      failure: sync?.basis === 'missing' ? 'workspace_basis_missing' : undefined,
    }
    recordDiagnostic({
      operation: 'context_delivery',
      scope: 'run',
      level: contextDelivery.failure ? 'warn' : 'info',
      phase: 'started',
      agentId: run.agentId,
      runId: run.id,
      sessionId: run.sessionId,
      contextDelivery,
    })
    if (run.rolePersistence !== 'persistent' || !sync) return -1
    if (!truncated) return sync.through
    // Acknowledge only the intact creation notice. Later edits still need delivery.
    const first = envelope.workspaceStateEvents?.[0]
    if (
      !priorCoverage &&
      envelope.workspaceCoverage !== 'missing' &&
      first?.kind === 'checkpoint_worktree_forked' &&
      first.sequence > (sync.after ?? -1) &&
      first.sequence <= sync.through &&
      sync.candidates.every((peer) => peer.sequence > first.sequence)
    )
      return first.sequence
    return -1
  }

  needsSourceGrant(
    promptEnvelope: AgentPromptEnvelope,
    authorizedCutoffIds: readonly string[],
  ): boolean {
    return Boolean(
      promptEnvelope.hasSessionHistory ||
      promptEnvelope.delegatedWorkflowSources ||
      promptEnvelope.collaboration ||
      promptEnvelope.inputBatchRef ||
      promptEnvelope.handoffContext?.some((source) => source.inputBatchRef) ||
      Boolean(promptEnvelope.handoffSpine?.length) ||
      Boolean(promptEnvelope.handoffEarlierOmittedCount) ||
      Boolean(promptEnvelope.handoffImages?.length) ||
      Boolean(promptEnvelope.delegationResolution?.reportRef) ||
      Boolean(promptEnvelope.delegationResolutions?.some((entry) => Boolean(entry.reportRef))) ||
      authorizedCutoffIds.length > 0,
    )
  }

  authorizedCutoffsForEnvelope(
    run: Pick<AgentRun, 'sessionId' | 'userMessageId'> & { id?: string | undefined },
    envelope: AgentPromptEnvelope,
    isSideChat: boolean,
  ): string[] {
    if (isSideChat) {
      const anchor = this.deps.conversations.sideChatAnchorCutoff(run.sessionId)
      return anchor && anchor.maxMessageSequence >= 0 ? [anchor.cutoffId] : []
    }
    const frozenHandoffIds = run.id
      ? this.deps.conversations.frozenRunHandoffMessageIdsWithOriginCutoffs(run.id, run.sessionId)
      : []
    const candidateMessageIds = [
      ...new Set(
        [
          run.userMessageId,
          envelope.message.id,
          ...frozenHandoffIds,
          ...(envelope.handoffSpine ?? []).map((entry) => entry.messageId),
          ...(envelope.handoffContext ?? []).map((entry) => entry.messageId),
          ...(envelope.rebuiltContext ?? []).map((entry) => entry.message.id),
          envelope.collaborationBasis?.original?.id,
          envelope.collaborationBasis?.latest?.id,
        ].filter((id): id is string => Boolean(id)),
      ),
    ]
    if (!candidateMessageIds.length) return []
    const origins = this.deps.conversations.messageOriginCutoffs(run.sessionId, candidateMessageIds)
    const unique = new Set<string>()
    for (const entry of origins) {
      if (entry.maxMessageSequence >= 0) unique.add(entry.originCrossSession.cutoffId)
    }
    return [...unique]
  }

  attachCutoffSupplement(
    sessionId: string,
    agentId: RuntimeAgentId,
    bindingGeneration: number,
    envelope: AgentPromptEnvelope,
    authorizedCutoffIds: readonly string[],
    options?: {
      roleId?: string | undefined
      ephemeralCold?: boolean | undefined
      canReadParentSession?: boolean | undefined
      isSideChat?: boolean | undefined
      isCleanBrief?: boolean | undefined
      delegationId?: string | null | undefined
    },
  ): string[] {
    const canReadParentSession =
      options?.canReadParentSession ??
      Boolean(
        options?.isSideChat &&
        !options?.isCleanBrief &&
        !options?.delegationId &&
        !collaborationReviewOrInputCommand(
          envelope.collaboration,
          envelope.collaborationAuthorization,
        ),
      )
    if (!authorizedCutoffIds.length && !canReadParentSession) {
      setPromptCutoffSupplement(envelope, undefined)
      return []
    }
    const delivered = options?.ephemeralCold
      ? new Set<string>()
      : new Set(
          this.deps.conversations.deliveredCutoffIds(
            sessionId,
            agentId,
            bindingGeneration,
            options?.roleId,
          ),
        )
    let remainingBytes = CUTOFF_INLINE_TAIL_MAX_BYTES
    const inlineTails: Array<{ cutoffId: string; text: string }> = []
    const newlyInjected: string[] = []
    for (const cutoffId of authorizedCutoffIds) {
      if (delivered.has(cutoffId)) continue
      if (remainingBytes < 256) break
      const tail = this.deps.conversations.buildCutoffInlineTail(cutoffId, remainingBytes)
      const tailBytes = tail.text ? Buffer.byteLength(tail.text, 'utf8') : 0
      if (tail.text && tailBytes <= remainingBytes) {
        inlineTails.push({ cutoffId, text: tail.text })
        remainingBytes -= tailBytes
        newlyInjected.push(cutoffId)
      }
    }
    setPromptCutoffSupplement(envelope, {
      cutoffIds: [...authorizedCutoffIds],
      inlineTails,
      ...(canReadParentSession ? { canReadParentSession: true } : {}),
    })
    return newlyInjected
  }

  attachSteerCutoffSupplement(input: {
    readonly sessionId: string
    readonly userMessageId: string
    readonly queuedCutoffId?: string | undefined
    readonly isSideChat: boolean
    readonly run: Pick<
      AgentRun,
      | 'agentId'
      | 'bindingGeneration'
      | 'roleId'
      | 'rolePersistence'
      | 'contextMode'
      | 'delegationId'
    >
    readonly envelope: AgentPromptEnvelope
  }): { readonly steerCutoffs: string[]; readonly steerInjectedCutoffs: string[] } {
    const steerCutoffs = [
      ...new Set([
        ...this.authorizedCutoffsForEnvelope(
          { sessionId: input.sessionId, userMessageId: input.userMessageId },
          input.envelope,
          input.isSideChat,
        ),
        ...(input.queuedCutoffId &&
        this.deps.conversations.buildCutoffInlineTail(input.queuedCutoffId, 256)
          .maxMessageSequence >= 0
          ? [input.queuedCutoffId]
          : []),
      ]),
    ]
    const steerInjectedCutoffs = this.attachCutoffSupplement(
      input.sessionId,
      input.run.agentId,
      input.run.bindingGeneration ?? 1,
      input.envelope,
      steerCutoffs,
      {
        roleId: input.run.roleId,
        ephemeralCold: input.run.rolePersistence === 'ephemeral_cold',
        isSideChat: input.isSideChat,
        isCleanBrief: input.run.contextMode !== 'incremental_handoff',
        delegationId: input.run.delegationId,
      },
    )
    return { steerCutoffs, steerInjectedCutoffs }
  }
}
