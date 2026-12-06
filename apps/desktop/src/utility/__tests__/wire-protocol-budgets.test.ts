import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentPromptEnvelope } from '@pact/agent-runtime'

import {
  CHECKPOINT_RESTORE_PREVIEW_BYTES,
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_PAGE_BYTES,
  CONVERSATION_PAGE_ITEMS,
  CONVERSATION_PATCH_BYTES,
  MAX_COMMENTS_PER_MESSAGE,
  SIDE_CHAT_LIST_PAGE_BYTES,
  SIDE_CHAT_LIST_PAGE_ITEMS,
  SIDE_CHAT_LIST_RESIDENT_BYTES,
  SIDE_CHAT_LIST_RESIDENT_ITEMS,
  SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS,
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_CHANGE_PAGE_FILES,
  WORKSPACE_CHANGES_PAGE_BYTES,
  WORKSPACE_STATE_SYNC_MAX_BYTES,
  WORKSPACE_STATE_SYNC_MAX_EVENTS,
  WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT,
  WORKTREE_DELIVERY_STATUS_BYTES,
  conversationPageSchema,
  conversationPatchSchema,
  listSideChatsPageSchema,
  rebuildInputRecoverySchema,
  sessionCheckpointRestorePreviewSchema,
  sessionDiffPageSchema,
  workspaceChangesPageSchema,
  workspaceStateSyncEventSchema,
  worktreeDeliveryStatusSchema,
  type ConversationPage,
  type ConversationPatch,
  type ListSideChatsPage,
  type SessionCheckpointRestorePreview,
  type SessionDiffPage,
  type SideChatSummary,
  type WorkspaceChangeSet,
  type WorkspaceChangesPage,
  type WorkspaceFileChange,
  type WorktreeDeliveryStatus,
  type UtilityResponse,
  MAX_COMPACT_ROSTER_BYTES,
  MAX_DELEGATION_MICRO_LEDGER_BYTES,
  buildLeadCompactRosterPrompt,
  defaultBuiltInAdvisorRole,
  roleDelegationRespondInputSchema,
  revokeDelegationPolicyInputSchema,
} from '@pact/contracts'
import { PactDatabase, paginateWorkspaceFileList } from '@pact/persistence'
import { agentEventJournal, nativeAgentContexts, sessions } from '@pact/persistence/schema'

import { measureLogicalPayloadBytes } from '../../shared/logical-payload-bytes'
import { boundConversationPatchToBudget } from '../conversation/conversation-runtime-core'
import { CrossAgentContextBroker } from '../conversation/cross-agent-context-broker'
import { dispatchUtilityRpcRequest, type UtilityRpcDispatcherContext } from '../rpc-dispatcher'
import { toAppError } from '../session-worktree/worktree-delivery-git'
import { buildBoundedWorktreeDeliveryStatus } from '../session-worktree/worktree-delivery-service'
import { WorkspaceGitTimeoutError } from '../workspace-changes/workspace-git'
import { buildBoundedRestorePreview } from '../workspace-changes/workspace-restore-engine'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const fixedTimestamp = '2026-12-01T00:00:00.000Z'
const fixedSha1 = 'a'.repeat(40)
const fixedSha256 = 'b'.repeat(64)

function assertFitsBudget(label: string, payload: unknown, budgetBytes: number): number {
  const measurement = measureLogicalPayloadBytes(payload, {
    maxBytes: budgetBytes * 2,
    maxNodes: 200_000,
    maxDepth: 64,
  })
  expect(measurement.complete, `${label}: logical payload measurement must complete`).toBe(true)
  expect(
    measurement.totalBytes,
    `${label}: ${measurement.totalBytes} B exceeds budget ${budgetBytes} B`,
  ).toBeLessThanOrEqual(budgetBytes)
  const jsonBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
  expect(measurement.jsonBytes).toBe(jsonBytes)
  return measurement.totalBytes
}

function makeWorkspaceFileChange(
  index: number,
  options: {
    pathLength?: number
    reasonLength?: number
    patchVersionCount?: number
    char?: string
  } = {},
): WorkspaceFileChange {
  const fill = options.char ?? 'p'
  const prefix = `packages/pkg-${String(index).padStart(3, '0')}/`
  const suffix = '.ts'
  const pathLength = options.pathLength ?? 128
  const padLen = Math.max(1, pathLength - prefix.length - suffix.length)
  const path = `${prefix}${fill.repeat(padLen)}${suffix}`
  const prevPrefix = `packages/old-${String(index).padStart(3, '0')}/`
  const prevPadLen = Math.max(1, pathLength - prevPrefix.length - suffix.length)
  const previousPath = `${prevPrefix}${fill.repeat(prevPadLen)}${suffix}`
  const patchVersionCount = options.patchVersionCount ?? 0
  return {
    path,
    previousPath,
    kind: 'renamed',
    before: { hash: fixedSha256, bytes: 1024, mode: 0o100644 },
    after: { hash: fixedSha256, bytes: 2048, mode: 0o100644 },
    additions: 120,
    deletions: 45,
    hidden: false,
    reason: options.reasonLength ? fill.repeat(options.reasonLength) : null,
    beforeAvailable: true,
    afterAvailable: true,
    modeKnown: true,
    undoStrategy: 'three_way',
    undone: false,
    ...(patchVersionCount > 0
      ? {
          patchVersions: Array.from({ length: patchVersionCount }, (_, idx) => ({
            hash: fixedSha256,
            bytes: 512 + idx,
            mode: 0o100644,
          })),
        }
      : {}),
  }
}

function makeWorkspaceChangeSet(
  sessionId: string,
  projectId: string,
  fileCount: number,
): WorkspaceChangeSet {
  return {
    id: randomUUID(),
    runId: randomUUID(),
    sessionId,
    projectId,
    agentId: 'codex',
    state: 'ready',
    revision: 7,
    preCheckpointId: randomUUID(),
    postCheckpointId: randomUUID(),
    fileCount,
    undoableFileCount: fileCount,
    additions: 2400,
    deletions: 900,
    countsAvailable: true,
    undoUnavailableReason: null,
    effectsUncertain: false,
    createdAt: fixedTimestamp,
    finalizedAt: fixedTimestamp,
  }
}

function makeSideChatSummary(
  parentSessionId: string,
  projectId: string,
  index: number,
  options: { titleChar?: string; quoteChar?: string; previewChar?: string } = {},
): SideChatSummary {
  const titleChar = options.titleChar ?? 'T'
  const quoteChar = options.quoteChar ?? 'q'
  const previewChar = options.previewChar ?? 'p'
  return {
    id: randomUUID(),
    parentSessionId,
    projectId,
    title: `${String(index).padStart(3, '0')}-${titleChar.repeat(236)}`,
    origin: 'selection',
    anchorQuotePreview: quoteChar.repeat(SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS),
    previewText: previewChar.repeat(512),
    status: 'idle',
    isRunning: false,
    needsAttention: false,
    hasUnread: true,
    createdAt: fixedTimestamp,
    updatedAt: fixedTimestamp,
  }
}

function makeBasePatch(sessionId: string, text: string): ConversationPatch {
  const msgId = randomUUID()
  return {
    version: 'conversation-patch-v1',
    sessionId,
    observation: {
      incarnation: randomUUID(),
      sequence: 42,
    },
    session: {
      id: sessionId,
      title: 'Wire Budget Session',
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      updatedAt: fixedTimestamp,
    },
    messages: [
      {
        message: {
          id: msgId,
          sessionId,
          role: 'assistant',
          agentId: 'codex',
          state: 'streaming',
          sequence: 41,
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
          contentRevision: 12,
        },
        mode: 'append',
        previousRevision: 11,
        text,
        hasActivities: false,
        hasComments: false,
      },
    ],
    runs: [],
    activities: [],
    activityStates: [],
  }
}

describe('Wire-protocol byte budgets (Iteration A M5 gate)', () => {
  it('enforces CONVERSATION_PAGE_BYTES (1 MiB) with live SQLite oversized descriptors, byte-budget splitting, and lossless pagination', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'wire-budget-project',
        directoryPath: '/tmp/wire-budget-project',
        kind: 'directory',
        createdAt: fixedTimestamp,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Wire Budget Session', createdAt: fixedTimestamp },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )

      // Seed 14 turns (28 messages): Turn 13 emits a 200 KiB assistant reply (> 128 KiB INLINE_CONTENT_BYTES)
      // to force a real `kind: 'oversized'` descriptor; other turns emit 120 KiB inline replies to force
      // early byte-budget page cutoff (< CONVERSATION_PAGE_ITEMS) across multiple pages.
      const oversizedHead = 'OVERSIZED_HEAD_MARKER:'
      const oversizedTail = ':OVERSIZED_TAIL_MARKER'
      const oversizedTargetBytes = 200 * 1024
      const oversizedBody = `${oversizedHead}${'Z'.repeat(
        oversizedTargetBytes - oversizedHead.length - oversizedTail.length,
      )}${oversizedTail}`
      expect(Buffer.byteLength(oversizedBody, 'utf8')).toBe(oversizedTargetBytes)
      expect(oversizedTargetBytes).toBeGreaterThan(CONVERSATION_MARKDOWN_BYTES)

      const largeInlineReply = 'A'.repeat(120 * 1024)
      const totalTurns = 14
      const expectedAssistantBodies = new Map<number, string>()

      for (let turn = 0; turn < totalTurns; turn += 1) {
        const sessionRow = db.drizzle
          .select({ id: sessions.id, commentsRevision: sessions.commentsRevision })
          .from(sessions)
          .all()
          .find((row) => row.id === sessionId)
        const started = db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: `Turn ${turn} prompt: ${'u'.repeat(4096)}`,
          expectedCommentsRevision: sessionRow?.commentsRevision ?? 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        const assistantBody = turn === totalTurns - 1 ? oversizedBody : largeInlineReply
        expectedAssistantBodies.set(turn, assistantBody)
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId: 'codex',
          type: 'text.completed',
          turnId: `turn-${turn}`,
          outputId: `out-${turn}`,
          text: assistantBody,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId: 'codex',
          type: 'turn.completed',
          turnId: `turn-${turn}`,
          outcome: 'completed',
        })
      }

      // Walk backwards from latest page through beforeSequence until all 28 messages are recovered.
      const pages: Array<Extract<ConversationPage, { scope: 'messages' }>> = []
      let beforeSequence: number | undefined
      let guard = 0
      while (guard < 20) {
        guard += 1
        const page = db.conversationRepository.readPage({
          scope: 'messages',
          sessionId,
          ...(beforeSequence === undefined ? {} : { beforeSequence }),
        })
        const parsed = conversationPageSchema.parse(page)
        if (parsed.scope !== 'messages') throw new Error('Expected messages scope page.')
        pages.push(parsed)
        if (!parsed.hasOlder) break
        beforeSequence = parsed.messages[0]?.message.sequence
      }

      // Must span multiple pages and stop strictly before CONVERSATION_PAGE_ITEMS due to byte cap.
      expect(pages.length).toBeGreaterThanOrEqual(2)
      const firstPage = pages[0]!
      expect(firstPage.hasOlder).toBe(true)
      expect(firstPage.messages.length).toBeLessThan(CONVERSATION_PAGE_ITEMS)

      // Every page + IPC envelope fits strictly within CONVERSATION_PAGE_BYTES (1 MiB) and 25 items.
      for (const [pageIdx, page] of pages.entries()) {
        expect(page.messages.length).toBeLessThanOrEqual(CONVERSATION_PAGE_ITEMS)
        assertFitsBudget(`ConversationPage[${pageIdx}]`, page, CONVERSATION_PAGE_BYTES)
        assertFitsBudget(
          `ConversationPage[${pageIdx}] IPC envelope`,
          { ok: true, value: page },
          CONVERSATION_PAGE_BYTES,
        )
      }

      // First page MUST carry a real `kind: 'oversized'` descriptor for the 200 KiB reply.
      const oversizedItems = firstPage.messages.filter((item) => item.kind === 'oversized')
      expect(oversizedItems).toHaveLength(1)
      const oversizedItem = oversizedItems[0]!
      expect(oversizedItem.contentBytes).toBe(oversizedTargetBytes)
      expect(oversizedItem.previewChars).toBeLessThanOrEqual(2048)
      expect(oversizedItem.preview.length).toBeLessThanOrEqual(2048)
      expect(oversizedItem.preview.startsWith(oversizedHead)).toBe(true)

      // Lossless pagination: all 28 unique messages recovered, and durable full text is never truncated.
      const recoveredIds = new Set(pages.flatMap((p) => p.messages.map((m) => m.message.id)))
      expect(recoveredIds.size).toBe(totalTurns * 2)
      const durable = db.conversationRepository.read(sessionId)
      expect(durable.messages).toHaveLength(totalTurns * 2)
      const durableAssistants = durable.messages.filter((m) => m.role === 'assistant')
      expect(durableAssistants).toHaveLength(totalTurns)
      for (const [turn, expectedBody] of expectedAssistantBodies.entries()) {
        expect(durableAssistants[turn]?.content).toBe(expectedBody)
      }
      const durableOversized = durable.messages.find((m) => m.id === oversizedItem.message.id)
      expect(durableOversized?.content).toBe(oversizedBody)
      expect(durableOversized?.content.endsWith(oversizedTail)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('enforces exact CONVERSATION_PATCH_BYTES (64 KiB) schema boundary, JSON-escape expansion, and real production invalidate+resync downgrade', () => {
    const sessionId = randomUUID()
    const runId = randomUUID()

    // 1) Exact 65,536 B / 65,537 B boundary test on conversationPatchSchema.
    const emptyPatch = makeBasePatch(sessionId, '')
    const overheadBytes = Buffer.byteLength(JSON.stringify(emptyPatch), 'utf8')
    const maxTextBytes = CONVERSATION_PATCH_BYTES - overheadBytes
    // Build multi-message patch (4 messages max, each <= 16 KiB text) hitting exact 65,536 B.
    const exactPatch: ConversationPatch = {
      ...makeBasePatch(sessionId, ''),
      messages: Array.from({ length: 4 }, (_, idx) => ({
        message: {
          id: randomUUID(),
          sessionId,
          role: 'assistant' as const,
          agentId: 'codex' as const,
          state: 'streaming' as const,
          sequence: 40 + idx,
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
          contentRevision: 12,
        },
        mode: 'append' as const,
        previousRevision: 11,
        text: idx < 3 ? 'x'.repeat(16 * 1024) : '',
        hasActivities: false,
        hasComments: false,
      })),
    }
    const baseFourBytes = Buffer.byteLength(JSON.stringify(exactPatch), 'utf8')
    const remaining = CONVERSATION_PATCH_BYTES - baseFourBytes
    expect(remaining).toBeGreaterThan(0)
    expect(remaining).toBeLessThanOrEqual(16 * 1024)
    expect(maxTextBytes).toBeGreaterThan(0)
    exactPatch.messages[3]!.text = 'y'.repeat(remaining)

    expect(Buffer.byteLength(JSON.stringify(exactPatch), 'utf8')).toBe(CONVERSATION_PATCH_BYTES)
    const parsedExact = conversationPatchSchema.parse(exactPatch)
    assertFitsBudget(
      'ConversationPatch exact 64 KiB boundary',
      parsedExact,
      CONVERSATION_PATCH_BYTES,
    )

    // +1 byte (65,537 B) MUST be rejected by conversationPatchSchema.
    const overByOne: ConversationPatch = structuredClone(exactPatch)
    overByOne.messages[3]!.text = `${overByOne.messages[3]!.text}z`
    expect(Buffer.byteLength(JSON.stringify(overByOne), 'utf8')).toBe(CONVERSATION_PATCH_BYTES + 1)
    expect(conversationPatchSchema.safeParse(overByOne).success).toBe(false)

    // 2) JSON-escape expansion: each `"` or `\` doubles in JSON wire bytes (<= 16 KiB chars per message -> > 64 KiB JSON).
    const escapedPatch: ConversationPatch = {
      ...makeBasePatch(sessionId, ''),
      messages: Array.from({ length: 4 }, (_, idx) => ({
        message: {
          id: randomUUID(),
          sessionId,
          role: 'assistant' as const,
          agentId: 'codex' as const,
          state: 'streaming' as const,
          sequence: 50 + idx,
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
          contentRevision: 13,
        },
        mode: 'append' as const,
        previousRevision: 12,
        text: '"\\'.repeat(4500), // 9,000 chars each, but 18,000 JSON bytes each -> > 72 KiB total
        hasActivities: false,
        hasComments: false,
      })),
    }
    expect(Buffer.byteLength(JSON.stringify(escapedPatch), 'utf8')).toBeGreaterThan(
      CONVERSATION_PATCH_BYTES,
    )
    expect(conversationPatchSchema.safeParse(escapedPatch).success).toBe(false)

    // 3) Real production downgrade via boundConversationPatchToBudget (called by ConversationRuntimeCore.publish):
    //    clears messages/activities, preserves bounded runs (retaining context_limit failureKind while stripping heavy fields),
    //    and progressively sheds re-readable overlays when stacked past 64 KiB.
    const oversizedForDowngrade: ConversationPatch = {
      ...escapedPatch,
      runs: [
        {
          id: runId,
          sessionId,
          userMessageId: randomUUID(),
          agentId: 'codex',
          status: 'failed',
          attemptCount: 1,
          settingsRevision: 1,
          model: 'gpt-5',
          effort: 'high',
          failureKind: 'context_limit',
          failureMessage: 'F'.repeat(4000),
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
        },
      ],
      activities: [
        {
          activity: {
            id: randomUUID(),
            sessionId,
            runId,
            agentId: 'codex',
            nativeId: 'native-act-0',
            kind: 'tool',
            toolName: 'exec',
            title: 'Run build check',
            detailRevision: 2,
            status: 'running',
            sequence: 0,
            createdAt: fixedTimestamp,
            updatedAt: fixedTimestamp,
          },
          mode: 'replace',
          detail: 'd'.repeat(1024),
          detailBytes: 1024,
        },
      ],
      comments: {
        revision: 3,
        upserts: [],
        removedIds: [],
      },
      pendingNativeInteractions: Array.from({ length: 8 }, (_, idx) => ({
        agentId: 'codex' as const,
        bindingGeneration: 1,
        request: {
          id: randomUUID(),
          kind: 'approval' as const,
          title: `Interaction ${idx}: ${'t'.repeat(180)}`,
          detail: 'd'.repeat(3500),
          createdAt: fixedTimestamp,
        },
      })),
    }
    expect(conversationPatchSchema.safeParse(oversizedForDowngrade).success).toBe(false)

    const downgraded = boundConversationPatchToBudget(structuredClone(oversizedForDowngrade))
    expect(downgraded.messages).toEqual([])
    expect(downgraded.runs).toHaveLength(1)
    expect(downgraded.runs[0]?.failureKind).toBe('context_limit')
    expect(downgraded.runs[0]?.failureMessage).toBeUndefined()
    expect(downgraded.activities).toEqual([])
    expect(downgraded.resync).toEqual({
      messages: true,
      drafts: true,
      activityRunIds: [runId],
    })
    assertFitsBudget(
      'Production downgraded ConversationPatch (with stacked overlays & context_limit run)',
      conversationPatchSchema.parse(downgraded),
      CONVERSATION_PATCH_BYTES,
    )

    // 4) rebuildInputRecoverySchema bounds commentIds to MAX_COMMENTS_PER_MESSAGE.
    expect(
      rebuildInputRecoverySchema.safeParse({
        operationId: randomUUID(),
        agentId: 'codex',
        messageId: randomUUID(),
        bindingGeneration: 1,
        state: 'pending',
        route: { type: 'primary' },
        commentIds: Array.from({ length: MAX_COMMENTS_PER_MESSAGE + 1 }, () => randomUUID()),
      }).success,
    ).toBe(false)
  })

  it('enforces SIDE_CHAT_LIST_PAGE_BYTES (64 KiB) under 3-byte UTF-8 and proves resident window requires byte-based eviction under multi-byte UTF-8', () => {
    const parentSessionId = randomUUID()
    const projectId = randomUUID()

    // 5 maxed summaries filled with 3-byte CJK UTF-8 characters still fit within 64 KiB page budget.
    const cjkPage: ListSideChatsPage = {
      parentSessionId,
      items: Array.from({ length: SIDE_CHAT_LIST_PAGE_ITEMS }, (_, idx) =>
        makeSideChatSummary(parentSessionId, projectId, idx, {
          titleChar: '汉',
          quoteChar: '字',
          previewChar: '评',
        }),
      ),
      nextCursor: { createdAt: fixedTimestamp, id: randomUUID() },
      prevCursor: null,
      hasMoreOlder: true,
      hasMoreNewer: false,
      activeCount: 100,
      attentionCount: 10,
      unreadCount: 5,
    }
    const parsedPage = listSideChatsPageSchema.parse(cjkPage)
    assertFitsBudget(
      'ListSideChatsPage (5 maxed CJK summaries)',
      parsedPage,
      SIDE_CHAT_LIST_PAGE_BYTES,
    )

    // Oversized ListSideChatsPage (> 64 KiB) must be rejected by listSideChatsPageSchema.
    const oversizedPage = {
      ...cjkPage,
      items: Array.from({ length: 25 }, (_, idx) =>
        makeSideChatSummary(parentSessionId, projectId, idx, {
          titleChar: '汉',
          quoteChar: '字',
          previewChar: '评',
        }),
      ),
    }
    expect(Buffer.byteLength(JSON.stringify(oversizedPage), 'utf8')).toBeGreaterThan(
      SIDE_CHAT_LIST_PAGE_BYTES,
    )
    expect(listSideChatsPageSchema.safeParse(oversizedPage).success).toBe(false)

    // 100 worst-case ASCII summaries fit within 256 KiB resident budget.
    const asciiResident = Array.from({ length: SIDE_CHAT_LIST_RESIDENT_ITEMS }, (_, idx) =>
      makeSideChatSummary(parentSessionId, projectId, idx),
    )
    assertFitsBudget(
      'Side-chat resident window (100 maxed ASCII summaries)',
      asciiResident,
      SIDE_CHAT_LIST_RESIDENT_BYTES,
    )

    // 100 worst-case 3-byte CJK summaries exceed 256 KiB (~329 KiB), proving why useSideChats
    // trims by byte budget (not solely item count) to stay <= SIDE_CHAT_LIST_RESIDENT_BYTES.
    const cjkResident = Array.from({ length: SIDE_CHAT_LIST_RESIDENT_ITEMS }, (_, idx) =>
      makeSideChatSummary(parentSessionId, projectId, idx, {
        titleChar: '汉',
        quoteChar: '字',
        previewChar: '评',
      }),
    )
    const rawCjkBytes = Buffer.byteLength(JSON.stringify(cjkResident), 'utf8')
    expect(rawCjkBytes).toBeGreaterThan(SIDE_CHAT_LIST_RESIDENT_BYTES)

    const trimmedResident: SideChatSummary[] = []
    let residentBytes = 2 // '[]'
    for (const item of cjkResident) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
      if (residentBytes + itemBytes > SIDE_CHAT_LIST_RESIDENT_BYTES) break
      trimmedResident.push(item)
      residentBytes += itemBytes
    }
    expect(trimmedResident.length).toBeGreaterThan(0)
    expect(trimmedResident.length).toBeLessThan(SIDE_CHAT_LIST_RESIDENT_ITEMS)
    assertFitsBudget(
      'Side-chat byte-evicted CJK resident window',
      trimmedResident,
      SIDE_CHAT_LIST_RESIDENT_BYTES,
    )
  })

  it('rejects oversized WorkspaceChangesPage/SessionDiffPage, paginates heavy paths via paginateWorkspaceFileList, and trims WorkspaceStateSyncEvent via CrossAgentContextBroker', async () => {
    const sessionId = randomUUID()
    const projectId = randomUUID()
    const changeSet = makeWorkspaceChangeSet(sessionId, projectId, 25)

    // 1) Contract negative rejection on maxed WorkspaceChangesPage & SessionDiffPage (> 256 KiB).
    const oversizedFiles = Array.from({ length: WORKSPACE_CHANGE_PAGE_FILES }, (_, idx) =>
      makeWorkspaceFileChange(idx, {
        pathLength: 4096,
        reasonLength: 1024,
        patchVersionCount: 64,
        char: '文',
      }),
    )
    const oversizedWorkspacePage: WorkspaceChangesPage = {
      changeSet,
      files: oversizedFiles,
      nextPath: oversizedFiles.at(-1)?.path ?? null,
    }
    expect(Buffer.byteLength(JSON.stringify(oversizedWorkspacePage), 'utf8')).toBeGreaterThan(
      WORKSPACE_CHANGES_PAGE_BYTES,
    )
    expect(workspaceChangesPageSchema.safeParse(oversizedWorkspacePage).success).toBe(false)

    const oversizedSessionDiff: SessionDiffPage = {
      sessionId,
      baselineCheckpointId: randomUUID(),
      headCheckpointId: randomUUID(),
      target: 'working_tree',
      fileCount: 25,
      additions: 2400,
      deletions: 900,
      unavailableReason: null,
      files: oversizedFiles,
      nextPath: oversizedFiles.at(-1)?.path ?? null,
    }
    expect(Buffer.byteLength(JSON.stringify(oversizedSessionDiff), 'utf8')).toBeGreaterThan(
      WORKSPACE_CHANGES_PAGE_BYTES,
    )
    expect(sessionDiffPageSchema.safeParse(oversizedSessionDiff).success).toBe(false)

    // 2) Real production paginateWorkspaceFileList splits 25 heavy files across bounded <= 256 KiB pages losslessly.
    const heavyAllFiles = Array.from({ length: 25 }, (_, idx) =>
      makeWorkspaceFileChange(idx, {
        pathLength: 3600,
        reasonLength: 1024,
        patchVersionCount: 64,
      }),
    )
    const pagedWorkspacePages: WorkspaceChangesPage[] = []
    let afterPath: string | undefined
    let pageLoop = 0
    while (pageLoop < 25) {
      pageLoop += 1
      const slice = paginateWorkspaceFileList(heavyAllFiles, afterPath, (files, nextPath) => ({
        changeSet,
        files,
        nextPath,
      }))
      const page: WorkspaceChangesPage = workspaceChangesPageSchema.parse({
        changeSet,
        files: slice.files,
        nextPath: slice.nextPath,
      })
      pagedWorkspacePages.push(page)
      if (!slice.nextPath) break
      afterPath = slice.nextPath
    }
    expect(pagedWorkspacePages.length).toBeGreaterThanOrEqual(2)
    expect(pagedWorkspacePages[0]!.files.length).toBeLessThan(WORKSPACE_CHANGE_PAGE_FILES)
    for (const [idx, page] of pagedWorkspacePages.entries()) {
      assertFitsBudget(`paginateWorkspaceFileList[${idx}]`, page, WORKSPACE_CHANGES_PAGE_BYTES)
    }
    const allPagedPaths = new Set(pagedWorkspacePages.flatMap((p) => p.files.map((f) => f.path)))
    expect(allPagedPaths.size).toBe(heavyAllFiles.length)

    // 3) Real production CrossAgentContextBroker trims 6 heavy restore events to <= 4 events and <= 4 KiB.
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'sync-budget-project',
        directoryPath: '/tmp/sync-budget-project',
        kind: 'git',
        createdAt: fixedTimestamp,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Sync Budget Session', createdAt: fixedTimestamp },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      for (let seq = 0; seq < 6; seq += 1) {
        db.drizzle
          .insert(agentEventJournal)
          .values({
            sessionId,
            sequence: seq,
            runId: `checkpoint_restore:${randomUUID()}`,
            eventType: 'workspace.checkpoint_restored',
            payload: JSON.stringify({
              checkpointId: randomUUID(),
              appliedFileCount: 32,
              files: Array.from({ length: 32 }, (_, fIdx) => ({
                path: `packages/deep-workspace-dir-${seq}/module-${fIdx}/${'s'.repeat(160)}.ts`,
                action: 'modify',
              })),
            }),
            createdAt: fixedTimestamp,
          })
          .run()
      }

      const broker = new CrossAgentContextBroker({ conversations: db.conversationRepository })
      const envelope: AgentPromptEnvelope = {
        version: 'pact-agent-prompt-v1',
        sessionId,
        targetAgentId: 'claude',
        message: { id: randomUUID(), content: 'Continue after restore' },
        comments: [],
      }
      broker.attachWorkspaceStateEvents(envelope, sessionId, 'claude', 1)

      const attached = envelope.workspaceStateEvents ?? []
      expect(attached.length).toBeGreaterThan(0)
      expect(attached.length).toBeLessThanOrEqual(WORKSPACE_STATE_SYNC_MAX_EVENTS)
      expect(attached.at(-1)?.sequence).toBe(5)
      expect(attached.some((evt) => (evt.truncatedFileCount ?? 0) > 0)).toBe(true)
      for (const evt of attached) {
        workspaceStateSyncEventSchema.parse(evt)
      }
      assertFitsBudget(
        'CrossAgentContextBroker workspaceStateEvents array',
        attached,
        WORKSPACE_STATE_SYNC_MAX_BYTES,
      )
    } finally {
      db.close()
    }
  })

  it('rejects oversized SessionCheckpointRestorePreview (> 256 KiB) and WorktreeDeliveryStatus (> 64 KiB) and enforces real production trimming builders', () => {
    const sessionId = randomUUID()
    const projectId = randomUUID()
    const checkpointId = randomUUID()

    // 1) SessionCheckpointRestorePreview: 256 files with 4,096 B paths + previousPaths (> 2 MiB) MUST fail schema,
    //    and real buildBoundedRestorePreview trims files + sets truncated=true while keeping counts truthful <= 256 KiB.
    const rawOversizedPreview: Required<SessionCheckpointRestorePreview> = {
      checkpoint: {
        id: checkpointId,
        sessionId,
        projectId,
        runId: randomUUID(),
        sequence: 12,
        kind: 'turn_settled',
        refName: `refs/pact/checkpoints/${sessionId}/12`,
        commitOid: fixedSha1,
        treeOid: fixedSha1,
        headCommitOid: fixedSha1,
        pinned: true,
        sourceCheckpointId: null,
        createdAt: fixedTimestamp,
      },
      liveTreeOid: fixedSha1,
      alreadyMatches: false,
      fileCount: WORKSPACE_CHANGE_FILES,
      modifiedCount: 128,
      restoredCount: 64,
      deletedCount: 64,
      files: Array.from({ length: WORKSPACE_CHANGE_FILES }, (_, idx) => {
        const prefix = `packages/restore-${String(idx).padStart(3, '0')}/`
        const suffix = '.ts'
        const pad = 'r'.repeat(4096 - prefix.length - suffix.length)
        return {
          path: `${prefix}${pad}${suffix}`,
          previousPath: `packages/prev-${String(idx).padStart(3, '0')}/${'p'.repeat(4096 - 18 - suffix.length)}${suffix}`,
          action: idx % 3 === 0 ? 'modify' : idx % 3 === 1 ? 'restore' : 'delete',
          additions: 50,
          deletions: 25,
        }
      }),
      truncated: false,
      nativeContextPolicy: 'workspace_files_only',
      notice: 'N'.repeat(1024),
      blockers: Array.from({ length: 16 }, (_, idx) => `blocker-${idx}: ${'b'.repeat(490)}`),
      forkEligibility: {
        eligible: true,
        reason: null,
        targetMessageId: randomUUID(),
        sourceRevision: fixedSha256,
        messageRevision: 40,
        settingsRevision: 2,
        fullAccessAgents: ['claude', 'codex'],
      },
      targetAnchor: {
        agentId: 'codex',
        createdAt: fixedTimestamp,
        preview: 'x'.repeat(256),
        messageId: randomUUID(),
      },
    }
    expect(Buffer.byteLength(JSON.stringify(rawOversizedPreview), 'utf8')).toBeGreaterThan(
      CHECKPOINT_RESTORE_PREVIEW_BYTES,
    )
    expect(sessionCheckpointRestorePreviewSchema.safeParse(rawOversizedPreview).success).toBe(false)

    const boundedPreview = buildBoundedRestorePreview(rawOversizedPreview)
    expect(boundedPreview.truncated).toBe(true)
    expect(boundedPreview.fileCount).toBe(WORKSPACE_CHANGE_FILES)
    expect(boundedPreview.files.length).toBeLessThan(WORKSPACE_CHANGE_FILES)
    expect(boundedPreview.files.length).toBeGreaterThan(0)
    assertFitsBudget(
      'buildBoundedRestorePreview output',
      boundedPreview,
      CHECKPOINT_RESTORE_PREVIEW_BYTES,
    )

    // 2) WorktreeDeliveryStatus: 64 conflictPaths × 4,096 B (> 264 KiB) MUST fail schema,
    //    and real buildBoundedWorktreeDeliveryStatus trims conflictPaths cleanly to <= 64 KiB.
    const rawOversizedDelivery: Required<WorktreeDeliveryStatus> = {
      sessionId,
      worktreeId: randomUUID(),
      branchName: `pact/${'b'.repeat(240)}`,
      baseRef: `release/${'r'.repeat(240)}`,
      worktreePath: `/tmp/${'w'.repeat(4000)}`,
      worktreeStatus: 'active',
      dirtyFileCount: 12,
      modifiedCount: 6,
      addedCount: 4,
      deletedCount: 2,
      aheadCommitCount: 8,
      behindCommitCount: 3,
      worktreeHeadOid: fixedSha1,
      baseHeadOid: fixedSha1,
      mainCurrentBranch: `release/${'r'.repeat(240)}`,
      mainDetachedCommit: null,
      mainDirtyFileCount: 0,
      authorConfigured: true,
      authorName: 'A'.repeat(256),
      authorEmail: `${'e'.repeat(240)}@example.com`,
      mergeState: 'merged_undoable',
      preMergeBaseOid: fixedSha1,
      mergedCommitOid: fixedSha1,
      mergedAt: fixedTimestamp,
      canCommit: false,
      commitBlockReason: 'c'.repeat(512),
      canSquashMerge: false,
      mergeBlockCode: 'conflicts',
      mergeBlockReason: 'm'.repeat(1024),
      conflictPaths: Array.from({ length: WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT }, (_, idx) => {
        const prefix = `packages/conflict-${String(idx).padStart(2, '0')}/`
        const suffix = '.ts'
        return `${prefix}${'x'.repeat(4096 - prefix.length - suffix.length)}${suffix}`
      }),
      canUndoMerge: true,
      undoBlockReason: 'u'.repeat(512),
      defaultCommitMessage: 'd'.repeat(512),
    }
    expect(Buffer.byteLength(JSON.stringify(rawOversizedDelivery), 'utf8')).toBeGreaterThan(
      WORKTREE_DELIVERY_STATUS_BYTES,
    )
    expect(worktreeDeliveryStatusSchema.safeParse(rawOversizedDelivery).success).toBe(false)

    const boundedDelivery = buildBoundedWorktreeDeliveryStatus(rawOversizedDelivery)
    expect(boundedDelivery.conflictPaths.length).toBeLessThan(WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT)
    expect(boundedDelivery.conflictPaths.length).toBeGreaterThan(0)
    expect(boundedDelivery.conflictPaths[0]).toBe(rawOversizedDelivery.conflictPaths[0])
    assertFitsBudget(
      'buildBoundedWorktreeDeliveryStatus output',
      boundedDelivery,
      WORKTREE_DELIVERY_STATUS_BYTES,
    )

    // 3) Scalar overflow protection (P0-1): >255-char branches, 555-char undoBlockReason,
    //    long filter names with surrogate pair at index 511 must clamp safely without throwing ZodError.
    const scalarOverflowStatus = buildBoundedWorktreeDeliveryStatus({
      ...rawOversizedDelivery,
      branchName: `feature/${'b'.repeat(300)}`,
      baseRef: `release/${'r'.repeat(300)}`,
      mainCurrentBranch: `main/${'m'.repeat(300)}`,
      commitBlockReason: `${'x'.repeat(511)}😀overflow`,
      undoBlockReason: `Main directory is currently on ${'a'.repeat(255)} (expected ${'b'.repeat(255)}).`,
      mergeBlockReason: `${'z'.repeat(1023)}😀overflow`,
      authorName: 'N'.repeat(400),
      authorEmail: 'E'.repeat(400),
      defaultCommitMessage: 'M'.repeat(700),
      conflictPaths: [],
    })
    expect(scalarOverflowStatus.branchName.length).toBeLessThanOrEqual(255)
    expect(scalarOverflowStatus.mainCurrentBranch?.length).toBeLessThanOrEqual(255)
    expect(scalarOverflowStatus.commitBlockReason).toBe('x'.repeat(511))
    expect(scalarOverflowStatus.undoBlockReason?.length).toBeLessThanOrEqual(512)
    expect(scalarOverflowStatus.mergeBlockReason).toBe('z'.repeat(1023))
    assertFitsBudget(
      'buildBoundedWorktreeDeliveryStatus scalar-clamped output',
      scalarOverflowStatus,
      WORKTREE_DELIVERY_STATUS_BYTES,
    )

    // 4) toAppError must never classify ZodError or raw Git stderr as CONFLICT, and maps timeouts to TIMEOUT.
    const zodFailure = worktreeDeliveryStatusSchema.safeParse({ invalid: true })
    expect(zodFailure.success).toBe(false)
    const zodErr = zodFailure.success ? undefined : zodFailure.error
    expect(toAppError(zodErr, 'Safe fallback message.')).toEqual({
      code: 'INTERNAL',
      message: 'Safe fallback message.',
    })
    expect(toAppError(new WorkspaceGitTimeoutError(), 'Safe fallback message.')).toEqual({
      code: 'TIMEOUT',
      message: 'Git timed out while accessing the repository. Try again.',
    })
    expect(
      toAppError(new Error('fatal: /private/secret/repo/.git failed'), 'Safe fallback message.'),
    ).toEqual({
      code: 'INTERNAL',
      message: 'Safe fallback message.',
    })
  })

  it('preserves user receivedInputIds, workspaceChanges, and explicit clearing sentinels when bounding ConversationPatch and createPatch', async () => {
    const sessionId = randomUUID()
    const projectId = randomUUID()
    const userMessageId = randomUUID()
    const runId = randomUUID()
    const incarnation = randomUUID()

    // 1) boundConversationPatchToBudget keeps receivedInputIds, keeps workspaceChanges when first pass fits,
    //    strips oversized nativeSessionId when forced, and NEVER drops explicit null / [] clearing sentinels.
    const oversizedPatch: ConversationPatch = {
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 5 },
      session: {
        id: sessionId,
        title: 'Clear Sentinels',
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: fixedTimestamp,
      },
      messages: [
        {
          mode: 'replace',
          text: 'M'.repeat(40_000),
          hasActivities: false,
          hasComments: false,
          message: {
            id: userMessageId,
            sessionId,
            role: 'user',
            contentRevision: 0,
            state: 'complete',
            sequence: 1,
            createdAt: fixedTimestamp,
            updatedAt: fixedTimestamp,
          },
        },
      ],
      runs: [
        {
          id: runId,
          sessionId,
          userMessageId,
          agentId: 'codex',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: 'gpt-5',
          effort: 'high',
          nativeSessionId: 'N'.repeat(40_000),
          workspaceChanges: makeWorkspaceChangeSet(sessionId, projectId, 2),
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
        },
      ],
      activities: [],
      activityStates: [],
      rebuildInputRecovery: null,
      pendingNativeInteractions: [],
      nativeContexts: [
        {
          sessionId,
          agentId: 'codex',
          nativeSessionId: 'C'.repeat(30_000),
          bindingGeneration: 1,
          continuationState: 'ready',
          state: 'active',
          updatedAt: fixedTimestamp,
        },
      ],
    }
    const bounded = boundConversationPatchToBudget(structuredClone(oversizedPatch))
    expect(bounded.receivedInputIds).toEqual([userMessageId])
    expect(bounded.rebuildInputRecovery).toBeNull()
    expect(bounded.pendingNativeInteractions).toEqual([])
    expect(bounded.runs[0]?.nativeSessionId).toBeUndefined()
    assertFitsBudget(
      'boundConversationPatchToBudget with clear sentinels + 40 KiB nativeSessionId',
      conversationPatchSchema.parse(bounded),
      CONVERSATION_PATCH_BYTES,
    )

    // 2) Persistence createPatch clamps >2048-char recoveryFailureMessage and survives >64 KiB nativeSessionId.
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'patch-budget-project',
        directoryPath: '/tmp/patch-budget-project',
        kind: 'git',
        createdAt: fixedTimestamp,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Patch Budget Session', createdAt: fixedTimestamp },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId,
          roleId: 'lead',
          agentId: 'codex',
          nativeSessionId: 'S'.repeat(70_000),
          bindingGeneration: 1,
          continuationState: 'recovery_required',
          state: 'missing',
          recoveryReason: 'R'.repeat(300),
          recoveryFailureKind: 'context_resume_failed',
          recoveryFailureMessage: 'E'.repeat(5_000),
          updatedAt: fixedTimestamp,
        })
        .run()

      const loadedContexts = db.conversationRepository.nativeContexts(sessionId)
      expect(loadedContexts[0]?.recoveryFailureMessage?.length).toBe(2048)

      const created = db.conversationRepository.contextPatch(sessionId)
      expect(created.resync?.messages).toBe(true)
      assertFitsBudget(
        'ConversationRepository.createPatch with 70 KiB nativeSessionId',
        conversationPatchSchema.parse(created),
        CONVERSATION_PATCH_BYTES,
      )
    } finally {
      db.close()
    }
  })

  it('replies INTERNAL to the exact requestId when sync, async, or callback RPC handlers throw', async () => {
    const responses: UtilityResponse[] = []
    const errorTypes: string[] = []
    const pending: Promise<void>[] = []

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal dispatcher stub exercising sync/async/callback throw paths.
    const ctx = {
      sessionWorkspace: {
        saveSpeed: () => {
          throw new Error('Simulated SQLite sync throw')
        },
        saveSettingsAndReconcile: async () => {
          throw new Error('Simulated async settings throw')
        },
        savePermissionAndReconcile: async () => {
          // Intentionally never invokes onResult callback to prove replyWithCallback fail-closes.
        },
      },
      projectCatalog: {
        add: async () => {
          throw new Error('Simulated project add rejection')
        },
      },
      conversation: {
        nativeMetadataChanged: vi.fn<() => void>(),
        reconcileSessionSettingsChanged: vi.fn<() => Promise<void>>(async () => undefined),
      },
      postResponse: (response: UtilityResponse) => {
        responses.push(response)
      },
      runRequest: (work: () => Promise<void>) => {
        pending.push(work())
      },
      onResponseError: (responseType: string) => {
        errorTypes.push(responseType)
      },
    } as unknown as UtilityRpcDispatcherContext

    const speedReqId = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'session-speed.save.request',
        requestId: speedReqId,
        input: { sessionId: randomUUID(), agentId: 'codex', speed: 'fast', expectedRevision: 1 },
      },
      ctx,
    )

    const addReqId = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'project-catalog.add.request',
        requestId: addReqId,
        input: { directoryPath: '/tmp/example' },
      },
      ctx,
    )

    const settingsReqId = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'session-settings.save.request',
        requestId: settingsReqId,
        input: {
          sessionId: randomUUID(),
          settings: {
            lead: { agentId: 'codex', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('claude')],
          },
        },
      },
      ctx,
    )

    const permReqId = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'session-permission.save.request',
        requestId: permReqId,
        input: {
          sessionId: randomUUID(),
          agentId: 'codex',
          mode: 'native',
          expectedRevision: 1,
          confirmedFullAccess: false,
        },
      },
      ctx,
    )

    await Promise.all(pending)

    expect(responses).toHaveLength(4)
    const byId = new Map(responses.map((response) => [response.requestId, response]))
    expect(byId.get(speedReqId)?.type).toBe('session-catalog.response')
    expect(byId.get(addReqId)?.type).toBe('project-catalog.response')
    expect(byId.get(settingsReqId)?.type).toBe('session-settings.save.response')
    expect(byId.get(permReqId)?.type).toBe('session-catalog.response')
    for (const response of responses) {
      expect('result' in response && !response.result.ok && response.result.error.code).toBe(
        'INTERNAL',
      )
    }
    expect(errorTypes.toSorted()).toEqual(
      [
        'project-catalog.response',
        'session-catalog.response',
        'session-catalog.response',
        'session-settings.save.response',
      ].toSorted(),
    )
  })

  it('keeps worst-case combined ConversationPatch (8 nativeContexts + 4 delegations + 4 message deltas) strictly within 64 KiB', () => {
    const sessionId = randomUUID()
    const rootMessageId = randomUUID()
    const parentRunId = randomUUID()
    const combined: ConversationPatch = {
      ...makeBasePatch(sessionId, ''),
      nativeContexts: Array.from({ length: 8 }, (_, idx) => ({
        sessionId,
        roleId: idx === 0 ? 'lead' : randomUUID(),
        agentId: (['claude', 'codex', 'agy'] as const)[idx % 3]!,
        nativeSessionId: `native-session-${idx}-${randomUUID()}`,
        bindingGeneration: idx + 1,
        state: 'active' as const,
        continuationState: 'recovery_required' as const,
        recoveryReason: 'x'.repeat(200),
        recoveryAction: 'rebuild' as const,
        recoveryFailureKind: 'transient_transport' as const,
        recoveryFailureMessage: 'y'.repeat(256),
        lastRunId: randomUUID(),
        executorId: randomUUID(),
        updatedAt: fixedTimestamp,
      })),
      delegations: Array.from({ length: 4 }, (_, idx) => ({
        id: randomUUID(),
        sessionId,
        rootUserMessageId: rootMessageId,
        parentRunId,
        turnSequenceOrdinal: idx + 1,
        targetRoleId: randomUUID(),
        targetRoleSlug: `specialist-${idx + 1}`,
        targetRoleDisplayName: `Specialist Role ${idx + 1}`,
        targetRoleRevision: idx + 1,
        targetAgentId: (['claude', 'codex', 'agy'] as const)[idx % 3]!,
        capability: idx % 2 === 0 ? ('write' as const) : ('read_only' as const),
        turnWriteAccess: idx % 2 === 0 ? ('write' as const) : ('read_only' as const),
        status: 'awaiting_approval' as const,
        approvalKind: idx % 2 === 0 ? ('write_git' as const) : ('limit_read_only' as const),
        goal: 'g'.repeat(240),
        doneCriteria: 'c'.repeat(240),
        createdAt: fixedTimestamp,
        updatedAt: fixedTimestamp,
      })),
      messages: Array.from({ length: 4 }, (_, idx) => ({
        message: {
          id: randomUUID(),
          sessionId,
          role: 'assistant' as const,
          agentId: 'codex' as const,
          state: 'streaming' as const,
          sequence: 50 + idx,
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
          contentRevision: 4,
        },
        mode: 'append' as const,
        previousRevision: 3,
        text: 'd'.repeat(8 * 1024),
        hasActivities: true,
        hasComments: false,
      })),
    }

    const parsed = conversationPatchSchema.parse(combined)
    expect(parsed.nativeContexts).toHaveLength(8)
    expect(parsed.delegations).toHaveLength(4)
    expect(parsed.messages).toHaveLength(4)
    assertFitsBudget(
      'Worst-case combined ConversationPatch (8 nativeContexts + 4 delegations + 4 deltas)',
      parsed,
      CONVERSATION_PATCH_BYTES,
    )
  })

  it('keeps Lead compact roster (<= 4 KiB) and delegation control RPC payloads strictly bounded', () => {
    const roles = [
      defaultBuiltInAdvisorRole('claude'),
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: randomUUID(),
        slug: `role-${idx + 1}`,
        isBuiltin: false,
        displayName: `Specialist ${idx + 1}`,
        specialty: 'Focused domain expertise for Pact modules and architecture checks.',
        capability: idx % 2 === 0 ? ('read_only' as const) : ('write' as const),
        ...(idx % 2 === 1 ? { writeScope: ['apps/desktop/src/**'] } : {}),
        agentId: (['claude', 'codex', 'agy'] as const)[idx % 3]!,
        model: null,
        effort: null,
        speed: 'native' as const,
        instructions: '',
        position: idx + 1,
      })),
    ]
    const roster = buildLeadCompactRosterPrompt(roles)
    expect(Buffer.byteLength(roster, 'utf8')).toBeLessThanOrEqual(MAX_COMPACT_ROSTER_BYTES)
    expect(MAX_DELEGATION_MICRO_LEDGER_BYTES).toBe(2 * 1024)

    const respondInput = roleDelegationRespondInputSchema.parse({
      sessionId: randomUUID(),
      delegationId: randomUUID(),
      decision: 'disable_limit_and_allow',
    })
    assertFitsBudget('delegation.respond.request input', respondInput, 1024)

    const revokeInput = revokeDelegationPolicyInputSchema.parse({
      sessionId: randomUUID(),
      kind: 'write_role_grant',
      roleId: randomUUID(),
    })
    assertFitsBudget('delegation.policy.revoke.request input', revokeInput, 1024)
  })
})
