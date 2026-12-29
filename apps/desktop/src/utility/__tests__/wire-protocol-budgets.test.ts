import type {
  Options as ClaudeQueryOptions,
  SDKMessage,
  query as claudeQueryFn,
} from '@anthropic-ai/claude-agent-sdk'

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  serializeAgentPromptEnvelope,
  type AgentPromptEnvelope,
  type AgentRunInput,
  type RunSessionControlPort,
} from '@pact/agent-runtime'
import {
  BUILTIN_ADVISOR_ROLE_ID,
  CHECKPOINT_RESTORE_PREVIEW_BYTES,
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_PAGE_BYTES,
  CONVERSATION_PAGE_ITEMS,
  CONVERSATION_PATCH_BYTES,
  LEAD_ROLE_ID,
  MAX_COMMENTS_PER_MESSAGE,
  PACT_MCP_SERVER_NAMES,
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
  runtimeHealthSchema,
  STREAM_TRACE_BYTES,
  conversationPageSchema,
  conversationPatchSchema,
  collaborationTaskSchema,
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
import { measureLogicalPayloadBytes } from '@pact/shared/logical-payload-bytes'

import { AgyRunMcpServer } from '../conversation/agy/peer-mcp-server'
import { buildAgyTurnSystemAppend } from '../conversation/agy/permission-and-elicitation'
import { ClaudeAgentAdapter } from '../conversation/claude-agent-adapter'
import { createClaudeTurnMcpServer } from '../conversation/claude/turn-mcp-server'
import { buildCodexTurnStartParams } from '../conversation/codex/types'
import { fixtureSourceReader } from '../conversation/collaboration-fixture.test-support'
import { boundConversationPatchToBudget } from '../conversation/conversation-runtime-core'
import { CrossAgentContextBroker } from '../conversation/cross-agent-context-broker'
import { NativePermissionWait } from '../conversation/native-permission-wait'
import { PactPeerToolServer } from '../conversation/pact-peer-tool-server'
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
        hasComments: false,
      },
    ],
    runs: [],
    activities: [],
    activityStates: [],
  }
}

const capacityTrace = () => ({
  runId: randomUUID(),
  sessionId: randomUUID(),
  generationSha256: 'f'.repeat(64),
  capturedAfterMs: 1,
  state: 'active',
  nativeBound: true,
  invalid: false,
  outputFailed: false,
  loop: {
    text: 1,
    reasoning: 1,
    bytes: 2,
    foreignThread: 0,
    foreignTurn: 0,
    missingIdentity: 0,
    firstMs: 0,
    lastMs: 1,
  },
  normalized: { text: 1, reasoning: 1, bytes: 2, current: 2, archived: 0, lastMs: 1 },
  publication: { attempts: 1, suppressed: 0, published: 1, lastMs: 1 },
  foregroundBuffer: null,
  archiveBuffer: null,
  transport: null,
})

describe('Wire-protocol byte budgets (Iteration A M5 gate)', () => {
  it('bounds health traces to twelve active runs and one retired run without expanding interest limits', () => {
    const streamTraces = [
      ...Array.from({ length: 12 }, capacityTrace),
      { ...capacityTrace(), state: 'retired' },
    ]
    const conversation = {
      interestedSessions: 8,
      activeExecutions: 12,
      adapterSlots: 12,
      nativeForks: 0,
      forkPreparations: 0,
      suppressedProgress: 0,
      publishedProgress: 0,
      completeReads: 0,
      streamTraces,
    }
    const health = {
      status: 'ready',
      database: 'ready',
      pid: 1,
      checkedAt: new Date().toISOString(),
      conversation,
    }
    expect(runtimeHealthSchema.safeParse(health).success).toBe(true)
    assertFitsBudget('13 bounded traces', streamTraces, 13 * STREAM_TRACE_BYTES + 14)
    expect(
      runtimeHealthSchema.safeParse({
        ...health,
        conversation: { ...conversation, interestedSessions: 9 },
      }).success,
    ).toBe(false)
    expect(
      runtimeHealthSchema.safeParse({
        ...health,
        conversation: { ...conversation, streamTraces: [...streamTraces, capacityTrace()] },
      }).success,
    ).toBe(false)
  })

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
          contextMode: 'incremental_handoff' as const,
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
      fromCheckpointId: null,
      toCheckpointId: null,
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
      expect(
        attached.some(
          (evt) => evt.kind !== 'checkpoint_worktree_forked' && (evt.truncatedFileCount ?? 0) > 0,
        ),
      ).toBe(true)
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
          contextMode: 'incremental_handoff' as const,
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
        saveLeadModel: async () => {
          throw new Error('Simulated async lead model throw')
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

    const leadModelReqId = randomUUID()
    dispatchUtilityRpcRequest(
      {
        type: 'session-lead-model.save.request',
        requestId: leadModelReqId,
        input: {
          sessionId: randomUUID(),
          model: 'gpt-6.3-astra',
          effort: 'high',
          expectedRevision: 1,
        },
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

    expect(responses).toHaveLength(5)
    const byId = new Map(responses.map((response) => [response.requestId, response]))
    expect(byId.get(speedReqId)?.type).toBe('session-catalog.response')
    expect(byId.get(leadModelReqId)?.type).toBe('session-catalog.response')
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
        approvalPrompt:
          idx % 2 === 0
            ? {
                promptId: randomUUID(),
                baseKind: 'write_non_git' as const,
                noGitUndo: true as const,
                unconfirmedPriorWrite: true as const,
              }
            : { promptId: randomUUID(), baseKind: 'read_only_ask' as const },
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
        workLogSummary: {
          segmentOrdinal: idx,
          toolSteps: 12,
          failedSteps: 1,
          interruptedSteps: 0,
          hasThinking: true,
          startedAt: fixedTimestamp,
          endedAt: fixedTimestamp,
          latestTitle: 'Run pnpm test',
        },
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
      expectedPromptId: randomUUID(),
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

interface ListedMcpTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly raw: Record<string, unknown>
}

function getToolMeta(toolDef: ListedMcpTool, key: string): unknown {
  const meta = Reflect.get(toolDef.raw, '_meta')
  return meta && typeof meta === 'object' ? Reflect.get(meta, key) : undefined
}

function parseListedMcpTools(payload: unknown): ListedMcpTool[] {
  const result = payload && typeof payload === 'object' ? Reflect.get(payload, 'result') : undefined
  const rawTools = result && typeof result === 'object' ? Reflect.get(result, 'tools') : undefined
  if (!Array.isArray(rawTools)) return []
  const parsed: ListedMcpTool[] = []
  for (const item of rawTools) {
    if (!item || typeof item !== 'object') continue
    const name = Reflect.get(item, 'name')
    if (typeof name !== 'string') continue
    const description = Reflect.get(item, 'description')
    parsed.push({
      name,
      ...(typeof description === 'string' ? { description } : {}),
      inputSchema: Reflect.get(item, 'inputSchema'),
      raw: Object.fromEntries(Object.entries(item)),
    })
  }
  return parsed
}

async function listClaudeSdkServerTools(
  server: ReturnType<typeof createClaudeTurnMcpServer>,
): Promise<ListedMcpTool[]> {
  const replies: object[] = []
  const transport: Parameters<typeof server.instance.connect>[0] = {
    start: async () => undefined,
    close: async () => undefined,
    send: async (message) => {
      replies.push(message)
    },
  }
  await server.instance.connect(transport)
  let nextId = 0
  const exchange = async (method: string, params: Record<string, unknown>) => {
    const id = ++nextId
    transport.onmessage?.({ jsonrpc: '2.0', id, method, params })
    await vi.waitFor(() => {
      expect(replies.some((reply) => Reflect.get(reply, 'id') === id)).toBe(true)
    })
    return replies.find((reply) => Reflect.get(reply, 'id') === id)!
  }
  try {
    await exchange('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'budget-guard', version: '1' },
    })
    transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const listed = await exchange('tools/list', {})
    return parseListedMcpTools(listed)
  } finally {
    await server.instance.close()
  }
}

async function listHttpMcpTools(url: string): Promise<ListedMcpTool[]> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  expect(response.ok).toBe(true)
  const payload: unknown = await response.json()
  return parseListedMcpTools(payload)
}

function makeStubSessionControlPort(options?: {
  readonly canProposeLeadHandoff?: boolean
}): RunSessionControlPort {
  return {
    canCreateOrMessage: true,
    canOrganize: true,
    ...(options?.canProposeLeadHandoff ? { canProposeLeadHandoff: true } : {}),
    listSessions: async () => ({
      ok: true,
      sessions: [],
      truncated: false,
      totalMatched: 0,
    }),
    readSession: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    readPactLogs: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    listTerminals: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    readTerminal: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    createSession: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    sendSessionMessage: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    organizeSession: async () => ({
      ok: false,
      code: 'not_found',
      message: 'stub',
    }),
    ...(options?.canProposeLeadHandoff
      ? {
          proposeLeadSessionAction: async () => ({
            ok: false,
            code: 'not_found',
            message: 'stub',
          }),
        }
      : {}),
  }
}

function makeBudgetRunInput(options: {
  readonly agentId: 'claude' | 'codex' | 'agy'
  readonly roleId: string
  readonly roleSlug?: string
  readonly roleInstructions?: string
  readonly subagentDepth?: number
  readonly delegationId?: string
  readonly requestSessionTitle?: true
  readonly promptEnvelope: AgentPromptEnvelope
  readonly sessionControl?: RunSessionControlPort
  readonly withDelegationHost?: boolean
}): AgentRunInput {
  const runId = randomUUID()
  return {
    runId,
    sessionId: options.promptEnvelope.sessionId,
    roleId: options.roleId,
    ...(options.roleSlug ? { roleSlug: options.roleSlug } : {}),
    ...(options.roleInstructions ? { roleInstructions: options.roleInstructions } : {}),
    ...(options.subagentDepth !== undefined ? { subagentDepth: options.subagentDepth } : {}),
    ...(options.delegationId ? { delegationId: options.delegationId } : {}),
    permissionMode: 'native',
    cwd: '/tmp/pact-budget-guard',
    model: null,
    effort: null,
    promptEnvelope: {
      ...options.promptEnvelope,
      targetAgentId: options.agentId,
      ...(options.requestSessionTitle ? { requestSessionTitle: true } : {}),
    },
    ...(options.sessionControl || options.withDelegationHost
      ? {
          host: {
            ...(options.sessionControl ? { sessionControl: options.sessionControl } : {}),
            ...(options.withDelegationHost
              ? {
                  workflow: {
                    validateDelegation: () => ({
                      ok: true as const,
                      targetRoleSlug: 'advisor',
                      capability: 'read_only' as const,
                    }),
                    enqueueDelegation: () => ({
                      ok: true as const,
                      delegationId: randomUUID(),
                      targetRoleSlug: 'advisor',
                      status: 'queued_on_turn' as const,
                      idempotentReplay: false,
                    }),
                  },
                }
              : {}),
          },
        }
      : {}),
  }
}

function checkSourceTools(tools: ListedMcpTool[]) {
  const source = tools.find((tool) => tool.name === 'read_collaboration_source')!
  const schema = JSON.stringify(source.inputSchema)
  for (const name of [
    'session_history',
    'catalog',
    'terminal',
    '"images"',
    '"image"',
    'imageId',
    'ordinal',
    'originMessageId',
    'revision',
  ])
    expect(schema).toContain(name)
  expect(Buffer.byteLength(JSON.stringify(source.raw))).toBeLessThanOrEqual(7 * 1024)
  const logs = tools.find((tool) => tool.name === 'read_pact_logs')
  if (
    logs &&
    !['source_read', 'context_delivery'].every((operation) =>
      JSON.stringify(logs.inputSchema).includes(operation),
    )
  )
    throw Error('Missing context or source log filter')
}

describe('Phase 4 prompt + MCP tool schema budgets across Claude, Codex, and Antigravity', () => {
  const CLAUDE_ALWAYS_LOAD_ALLOWLIST = new Set([
    'submit_input_result',
    'publish_session_title',
    'publish_plan',
    'delegate_role',
    'submit_review',
    'retain_current_plan',
    'read_collaboration_source',
  ])

  const CLAUDE_DEFERRED_ON_DEMAND_TOOLS = [
    'list_sessions',
    'read_session',
    'read_pact_logs',
    'list_terminals',
    'read_terminal',
    'create_session',
    'send_session_message',
    'organize_session',
    'propose_lead_session_action',
  ] as const

  it('restricts Claude MCP anthropic/alwaysLoad strictly to turn-critical tools and defers on-demand tools with searchHint', async () => {
    const sessionId = randomUUID()
    const sessionControl = makeStubSessionControlPort({ canProposeLeadHandoff: true })
    const baseEnvelope: AgentPromptEnvelope = {
      version: 'pact-agent-prompt-v1',
      sessionId,
      message: { id: randomUUID(), content: 'Inspect the auth refresh path.' },
      comments: [],
    }

    // 1) Typical Main Lead turn (delegation + all 8 session-control/terminal tools, no title/workflow)
    const leadInput = makeBudgetRunInput({
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      promptEnvelope: baseEnvelope,
      sessionControl,
      withDelegationHost: true,
    })
    const leadTools = await listClaudeSdkServerTools(
      createClaudeTurnMcpServer({
        serverName: PACT_MCP_SERVER_NAMES.lead,
        input: leadInput,
        workflow: undefined,
        authorization: undefined,
        hasSourceReader: false,
        sourceReader: undefined,
        sourceGrant: undefined,
        nativeInputResult: false,
        nativeReview: false,
        nativeOpenPlanPublish: false,
        nativeRetention: false,
        delegateRoleAllowed: true,
        sessionControlReadAllowed: true,
        sessionControlCreateOrMessageAllowed: true,
        sessionControlOrganizeAllowed: true,
        consumeAdmittedSessionControlCall: () => randomUUID(),
        openPlanPublish: { chunks: [], byteLength: 0 },
        permissionWait: new NativePermissionWait(),
        isRetired: () => false,
        canRetainPlan: () => false,
        stageValidatedDelegation: () => ({ ok: true, stageToken: 'stage:test' }),
      }),
    )

    const alwaysLoadedLeadTools = leadTools.filter(
      (toolDef) => getToolMeta(toolDef, 'anthropic/alwaysLoad') === true,
    )
    const deferredLeadTools = leadTools.filter(
      (toolDef) => getToolMeta(toolDef, 'anthropic/alwaysLoad') !== true,
    )
    expect(alwaysLoadedLeadTools.map((toolDef) => toolDef.name)).toEqual(['delegate_role'])
    expect(deferredLeadTools.map((toolDef) => toolDef.name).toSorted()).toEqual(
      CLAUDE_DEFERRED_ON_DEMAND_TOOLS.filter(
        (name) => name !== 'propose_lead_session_action',
      ).toSorted(),
    )
    for (const toolDef of deferredLeadTools) {
      const searchHint = getToolMeta(toolDef, 'anthropic/searchHint')
      expect(typeof searchHint).toBe('string')
      expect(typeof searchHint === 'string' && searchHint.trim().length > 0).toBe(true)
    }

    const alwaysLoadedBytes = Buffer.byteLength(
      JSON.stringify(alwaysLoadedLeadTools.map((toolDef) => toolDef.raw)),
      'utf8',
    )
    const totalLeadToolsBytes = Buffer.byteLength(
      JSON.stringify(leadTools.map((toolDef) => toolDef.raw)),
      'utf8',
    )
    expect(alwaysLoadedBytes).toBeLessThanOrEqual(2_500)
    expect(totalLeadToolsBytes).toBeLessThanOrEqual(14 * 1024)
    expect(alwaysLoadedBytes / totalLeadToolsBytes).toBeLessThanOrEqual(0.25)

    // 2) First-turn Main Lead (`requestSessionTitle: true`) keeps publish_session_title always-loaded
    const firstTurnLeadTools = await listClaudeSdkServerTools(
      createClaudeTurnMcpServer({
        serverName: PACT_MCP_SERVER_NAMES.lead,
        input: makeBudgetRunInput({
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          requestSessionTitle: true,
          promptEnvelope: baseEnvelope,
          sessionControl,
          withDelegationHost: true,
        }),
        workflow: undefined,
        authorization: undefined,
        hasSourceReader: false,
        sourceReader: undefined,
        sourceGrant: undefined,
        nativeInputResult: false,
        nativeReview: false,
        nativeOpenPlanPublish: false,
        nativeRetention: false,
        delegateRoleAllowed: true,
        sessionControlReadAllowed: true,
        sessionControlCreateOrMessageAllowed: true,
        sessionControlOrganizeAllowed: true,
        consumeAdmittedSessionControlCall: () => randomUUID(),
        openPlanPublish: { chunks: [], byteLength: 0 },
        permissionWait: new NativePermissionWait(),
        isRetired: () => false,
        canRetainPlan: () => false,
        stageValidatedDelegation: () => ({ ok: true, stageToken: 'stage:test' }),
      }),
    )
    expect(
      firstTurnLeadTools
        .filter((toolDef) => getToolMeta(toolDef, 'anthropic/alwaysLoad') === true)
        .map((toolDef) => toolDef.name)
        .toSorted(),
    ).toEqual(['delegate_role', 'publish_session_title'])

    // 3) Direct specialist turn has zero alwaysLoad tools (all 6 on-demand tools deferred)
    const directSpecialistTools = await listClaudeSdkServerTools(
      createClaudeTurnMcpServer({
        serverName: PACT_MCP_SERVER_NAMES.specialistDirect,
        input: makeBudgetRunInput({
          agentId: 'claude',
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'advisor',
          promptEnvelope: baseEnvelope,
          sessionControl,
        }),
        workflow: undefined,
        authorization: undefined,
        hasSourceReader: false,
        sourceReader: undefined,
        sourceGrant: undefined,
        nativeInputResult: false,
        nativeReview: false,
        nativeOpenPlanPublish: false,
        nativeRetention: false,
        delegateRoleAllowed: false,
        sessionControlReadAllowed: true,
        sessionControlProposeLeadHandoffAllowed: true,
        consumeAdmittedSessionControlCall: () => randomUUID(),
        openPlanPublish: { chunks: [], byteLength: 0 },
        permissionWait: new NativePermissionWait(),
        isRetired: () => false,
        canRetainPlan: () => false,
      }),
    )
    expect(directSpecialistTools).toHaveLength(6)
    expect(
      directSpecialistTools.filter(
        (toolDef) => getToolMeta(toolDef, 'anthropic/alwaysLoad') === true,
      ),
    ).toHaveLength(0)

    // 4) Full workflow + frozen source Lead turn only marks the exact allowlist as alwaysLoad
    const sourceGrant = { runId: leadInput.runId, grant: randomUUID(), active: true }
    const fullWorkflowTools = await listClaudeSdkServerTools(
      createClaudeTurnMcpServer({
        serverName: PACT_MCP_SERVER_NAMES.lead,
        input: makeBudgetRunInput({
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          requestSessionTitle: true,
          promptEnvelope: { ...baseEnvelope, sourceGrant },
          sessionControl,
          withDelegationHost: true,
        }),
        workflow: undefined,
        authorization: undefined,
        hasSourceReader: true,
        sourceReader: undefined,
        sourceGrant,
        nativeInputResult: true,
        nativeReview: true,
        nativeOpenPlanPublish: true,
        nativeRetention: true,
        delegateRoleAllowed: true,
        sessionControlReadAllowed: true,
        sessionControlCreateOrMessageAllowed: true,
        sessionControlOrganizeAllowed: true,
        consumeAdmittedSessionControlCall: () => randomUUID(),
        openPlanPublish: { chunks: [], byteLength: 0 },
        permissionWait: new NativePermissionWait(),
        isRetired: () => false,
        canRetainPlan: () => true,
        stageValidatedDelegation: () => ({ ok: true, stageToken: 'stage:test' }),
      }),
    )
    checkSourceTools(fullWorkflowTools)
    const allAlwaysLoadedNames = fullWorkflowTools
      .filter((toolDef) => getToolMeta(toolDef, 'anthropic/alwaysLoad') === true)
      .map((toolDef) => toolDef.name)
    expect(new Set(allAlwaysLoadedNames)).toEqual(CLAUDE_ALWAYS_LOAD_ALLOWLIST)
  })

  it('keeps typical Lead and clean_brief specialist prompt + MCP schema overhead within strict budgets across Claude, Codex, and Antigravity', async () => {
    const sessionId = randomUUID()
    const sessionControl = makeStubSessionControlPort()
    const roles = [
      defaultBuiltInAdvisorRole('claude'),
      ...Array.from({ length: 5 }, (_, idx) => ({
        id: randomUUID(),
        slug: `specialist-${idx + 1}`,
        isBuiltin: false,
        displayName: `Specialist ${idx + 1}`,
        specialty: 'Focused module review, security auditing, and read-only architecture checks.',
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
    const compactRoster = buildLeadCompactRosterPrompt(roles)
    const leadEnvelope: AgentPromptEnvelope = {
      version: 'pact-agent-prompt-v1',
      sessionId,
      compactRoster,
      initialUserRequest: {
        messageId: randomUUID(),
        sequence: 1,
        content: 'Harden cross-session worktree permissions and verify refresh-token rotation.',
      },
      recentActivitySummary: [
        {
          runId: randomUUID(),
          sequence: 5,
          toolName: 'Bash',
          title: 'pnpm test packages/persistence',
          status: 'completed',
          excerpt: '42 passed (1.4s)',
        },
      ],
      peerWorkspaceChanges: [
        {
          runId: randomUUID(),
          agentId: 'codex',
          sequence: 4,
          files: [
            {
              path: 'apps/desktop/src/utility/conversation/session-control-tools.ts',
              kind: 'modified',
              additions: 48,
              deletions: 12,
            },
            {
              path: 'packages/persistence/src/conversation-repository/cross-session-inbox-queries.ts',
              kind: 'modified',
              additions: 31,
              deletions: 4,
            },
          ],
        },
      ],
      message: {
        id: randomUUID(),
        content:
          'Check whether any remaining permission escalation edge cases exist in cross-session reply delivery and summarize the fix.',
      },
      comments: [],
    }

    const cleanBriefEnvelope: AgentPromptEnvelope = {
      version: 'pact-agent-prompt-v1',
      sessionId,
      contextMode: 'clean_brief',
      peerWorkspaceChanges: leadEnvelope.peerWorkspaceChanges,
      message: {
        id: randomUUID(),
        content:
          'Goal: Audit monotonic permission enforcement on replyToCaller receipts.\nDone criteria: List any bypass path with exact file/line evidence or confirm none found.',
      },
      comments: [],
    }
    const specialistRoleInstructions =
      'Focus strictly on trust boundaries, permission lattices, and concrete failure paths. Report verified evidence only.'

    // --- 1. Claude ---
    // Claude Lead turns inject compactRoster in systemPrompt.append and omit it from the user prompt.
    const claudeLeadPrompt = serializeAgentPromptEnvelope(
      {
        ...leadEnvelope,
        targetAgentId: 'claude',
      },
      undefined,
      { omitCompactRoster: true },
    )
    const claudeLeadSystemAppendBytes = Buffer.byteLength(compactRoster, 'utf8')
    expect(claudeLeadPrompt).not.toContain('Available session roles')
    const claudeLeadTools = await listClaudeSdkServerTools(
      createClaudeTurnMcpServer({
        serverName: PACT_MCP_SERVER_NAMES.lead,
        input: makeBudgetRunInput({
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          promptEnvelope: leadEnvelope,
          sessionControl,
          withDelegationHost: true,
        }),
        workflow: undefined,
        authorization: undefined,
        hasSourceReader: false,
        sourceReader: undefined,
        sourceGrant: undefined,
        nativeInputResult: false,
        nativeReview: false,
        nativeOpenPlanPublish: false,
        nativeRetention: false,
        delegateRoleAllowed: true,
        sessionControlReadAllowed: true,
        sessionControlCreateOrMessageAllowed: true,
        sessionControlOrganizeAllowed: true,
        consumeAdmittedSessionControlCall: () => randomUUID(),
        openPlanPublish: { chunks: [], byteLength: 0 },
        permissionWait: new NativePermissionWait(),
        isRetired: () => false,
        canRetainPlan: () => false,
        stageValidatedDelegation: () => ({ ok: true, stageToken: 'stage:test' }),
      }),
    )
    const claudeLeadAlwaysLoadedBytes = Buffer.byteLength(
      JSON.stringify(
        claudeLeadTools
          .filter((toolDef) => getToolMeta(toolDef, 'anthropic/alwaysLoad') === true)
          .map((toolDef) => toolDef.raw),
      ),
      'utf8',
    )
    const claudeLeadPromptBytes =
      Buffer.byteLength(claudeLeadPrompt, 'utf8') + claudeLeadSystemAppendBytes
    expect(claudeLeadPromptBytes).toBeLessThanOrEqual(8 * 1024)
    expect(claudeLeadAlwaysLoadedBytes + claudeLeadPromptBytes).toBeLessThanOrEqual(10 * 1024)

    const claudeCleanBriefPrompt = serializeAgentPromptEnvelope({
      ...cleanBriefEnvelope,
      targetAgentId: 'claude',
    })
    expect(claudeCleanBriefPrompt).not.toContain('<pact_handoff_messages>')
    const claudeCleanBriefTotalBytes =
      Buffer.byteLength(claudeCleanBriefPrompt, 'utf8') +
      Buffer.byteLength(`Role instructions:\n${specialistRoleInstructions}`, 'utf8')
    expect(claudeCleanBriefTotalBytes).toBeLessThanOrEqual(4 * 1024)

    // --- 2. Codex ---
    const codexPeerServer = new PactPeerToolServer()
    try {
      const leadUrl = await codexPeerServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
      codexPeerServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          validateDelegation: () => ({
            ok: true,
            targetRoleSlug: 'advisor',
            capability: 'read_only',
          }),
          enqueueDelegation: () => ({
            ok: true,
            delegationId: randomUUID(),
            targetRoleSlug: 'advisor',
            status: 'queued_on_turn',
            idempotentReplay: false,
          }),
          sessionControl,
          requireNativeTurnRoot: true,
        },
      )
      const codexLeadTools = await listHttpMcpTools(leadUrl)
      const codexLeadToolNames = codexLeadTools.map((toolDef) => toolDef.name)
      expect(codexLeadTools).toHaveLength(15)
      expect(codexLeadToolNames).toEqual(
        expect.arrayContaining([
          'delegate_role',
          'list_sessions',
          'read_session',
          'read_pact_logs',
          'list_terminals',
          'read_terminal',
          'create_session',
          'send_session_message',
          'organize_session',
        ]),
      )
      checkSourceTools(codexLeadTools)
      const codexLeadSchemaBytes = Buffer.byteLength(
        JSON.stringify(codexLeadTools.map((toolDef) => toolDef.raw)),
        'utf8',
      )
      const codexLeadTurnParams = buildCodexTurnStartParams({
        threadId: 'th-budget-lead',
        input: makeBudgetRunInput({
          agentId: 'codex',
          roleId: LEAD_ROLE_ID,
          promptEnvelope: leadEnvelope,
          sessionControl,
          withDelegationHost: true,
        }),
        workflow: undefined,
        authorization: undefined,
        sourceReader: undefined,
        sourceReadForm: 'explicitGrant',
        withSourceCallable: (text) => text,
        phasePolicy: undefined,
        readOnly: false,
        modeModel: 'gpt-5.4',
        modeEffort: 'high',
        serviceTier: undefined,
      })
      const codexLeadInputBytes = Buffer.byteLength(
        JSON.stringify(codexLeadTurnParams['input']),
        'utf8',
      )
      expect(codexLeadSchemaBytes).toBeLessThanOrEqual(25 * 1024)
      expect(codexLeadInputBytes).toBeLessThanOrEqual(8 * 1024)
      expect(codexLeadSchemaBytes + codexLeadInputBytes).toBeLessThanOrEqual(33 * 1024)

      const sourceUrl = await codexPeerServer.start(PACT_MCP_SERVER_NAMES.specialistSource, {
        sideChat: false,
      })
      codexPeerServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.specialistSource,
          sideChat: false,
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          subagentDepth: 1,
          delegationId: randomUUID(),
        },
      )
      const codexCleanBriefTools = await listHttpMcpTools(sourceUrl)
      const codexCleanBriefToolNames = codexCleanBriefTools.map((toolDef) => toolDef.name)
      expect(codexCleanBriefToolNames).toEqual(['read_collaboration_source'])
      expect(codexCleanBriefToolNames).not.toContain('delegate_role')
      expect(codexCleanBriefToolNames).not.toContain('list_sessions')
      const codexCleanBriefSchemaBytes = Buffer.byteLength(
        JSON.stringify(codexCleanBriefTools.map((toolDef) => toolDef.raw)),
        'utf8',
      )
      const codexCleanBriefParams = buildCodexTurnStartParams({
        threadId: 'th-budget-spec',
        input: makeBudgetRunInput({
          agentId: 'codex',
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'advisor',
          roleInstructions: specialistRoleInstructions,
          subagentDepth: 1,
          delegationId: randomUUID(),
          promptEnvelope: cleanBriefEnvelope,
        }),
        workflow: undefined,
        authorization: undefined,
        sourceReader: undefined,
        sourceReadForm: 'explicitGrant',
        withSourceCallable: (text) => text,
        phasePolicy: undefined,
        readOnly: true,
        modeModel: 'gpt-5.4',
        modeEffort: 'high',
        serviceTier: undefined,
      })
      const codexCleanBriefInputJson = JSON.stringify(codexCleanBriefParams['input'])
      const codexCleanBriefInputBytes = Buffer.byteLength(codexCleanBriefInputJson, 'utf8')
      expect(codexCleanBriefInputJson).not.toContain('<pact_handoff_messages>')
      expect(codexCleanBriefInputBytes).toBeLessThanOrEqual(4 * 1024)
      expect(codexCleanBriefSchemaBytes + codexCleanBriefInputBytes).toBeLessThanOrEqual(11 * 1024)
    } finally {
      await codexPeerServer.dispose()
    }

    // --- 3. Antigravity ---
    const agyLeadServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      getNativeSessionId: () => 'agy-budget-lead',
      getExecutorId: () => 'agy-exec-budget',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
      validateDelegation: () => ({
        ok: true,
        targetRoleSlug: 'advisor',
        capability: 'read_only',
      }),
      enqueueDelegation: () => ({
        ok: true,
        delegationId: randomUUID(),
        targetRoleSlug: 'advisor',
        status: 'queued_on_turn',
        idempotentReplay: false,
      }),
      sessionControl,
    })
    const agyCleanBriefServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 1,
      delegationId: randomUUID(),
      getNativeSessionId: () => 'agy-budget-spec',
      getExecutorId: () => 'agy-exec-budget',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })
    const identity = { runId: randomUUID(), grant: randomUUID() }
    const agySource = new AgyRunMcpServer({
      runId: identity.runId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      getNativeSessionId: () => 'agy-budget',
      getExecutorId: () => 'agy-exec',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: identity,
      sessionControl,
      sourceReader: {
        ...fixtureSourceReader(identity, () => {
          throw Error('no read')
        }),
        readNativeRoot: () => {
          throw Error('no read')
        },
      },
      isPlanRetentionCurrent: () => false,
    })
    const agyLeadEndpoint = await agyLeadServer.start()
    try {
      checkSourceTools(await listHttpMcpTools((await agySource.start()).url))
      const agyLeadTools = await listHttpMcpTools(agyLeadEndpoint.url)
      expect(agyLeadTools).toHaveLength(9)
      expect(agyLeadTools.map((toolDef) => toolDef.name)).toEqual(
        expect.arrayContaining([
          'delegate_role',
          'list_sessions',
          'read_session',
          'read_pact_logs',
          'list_terminals',
          'read_terminal',
          'create_session',
          'send_session_message',
          'organize_session',
        ]),
      )
      const agyLeadSchemaBytes = Buffer.byteLength(
        JSON.stringify(agyLeadTools.map((toolDef) => toolDef.raw)),
        'utf8',
      )
      const { systemAppend: agyLeadSystemAppend } = buildAgyTurnSystemAppend({
        workflow: undefined,
        authorization: undefined,
        readOnlyStage: false,
        planModeStage: false,
        mcpServer: agyLeadServer,
      })
      const agyLeadPrompt = serializeAgentPromptEnvelope({
        ...leadEnvelope,
        targetAgentId: 'agy',
      })
      const agyLeadSystemBytes = Buffer.byteLength(agyLeadSystemAppend, 'utf8')
      const agyLeadPromptBytes = Buffer.byteLength(agyLeadPrompt, 'utf8')
      expect(agyLeadSystemAppend).not.toContain('contextMode?:')
      expect(agyLeadSchemaBytes).toBeLessThanOrEqual(14 * 1024)
      expect(agyLeadSystemBytes).toBeLessThanOrEqual(6 * 1024)
      expect(agyLeadPromptBytes).toBeLessThanOrEqual(8 * 1024)
      expect(agyLeadSchemaBytes + agyLeadSystemBytes + agyLeadPromptBytes).toBeLessThanOrEqual(
        26 * 1024,
      )

      expect(agyCleanBriefServer.hasTools).toBe(false)
      const { systemAppend: agyCleanBriefSystemAppend } = buildAgyTurnSystemAppend({
        workflow: undefined,
        authorization: undefined,
        readOnlyStage: true,
        planModeStage: false,
        mcpServer: agyCleanBriefServer,
        roleInstructions: specialistRoleInstructions,
      })
      const agyCleanBriefPrompt = serializeAgentPromptEnvelope({
        ...cleanBriefEnvelope,
        targetAgentId: 'agy',
      })
      expect(agyCleanBriefPrompt).not.toContain('<pact_handoff_messages>')
      const agyCleanBriefTotalBytes =
        Buffer.byteLength(agyCleanBriefSystemAppend, 'utf8') +
        Buffer.byteLength(agyCleanBriefPrompt, 'utf8')
      expect(agyCleanBriefTotalBytes).toBeLessThanOrEqual(6 * 1024)
    } finally {
      await agyLeadServer.close()
      await agySource.close()
      await agyCleanBriefServer.close()
    }
  })

  it('permits root ToolSearch (and denies subagents) on Claude read-only and /plan turns with deferred MCP tools', async () => {
    const sessionId = randomUUID()
    const sessionControl = makeStubSessionControlPort({ canProposeLeadHandoff: true })
    interface CapturedClaudeTurn {
      readonly options: ClaudeQueryOptions | undefined
      readonly rootPreToolUse: unknown
      readonly subagentPreToolUse: unknown
      readonly rootCanUseTool: unknown
      readonly subagentCanUseTool: unknown
    }
    const captured: CapturedClaudeTurn[] = []

    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: ({ prompt, options }) => {
        const sid = options?.sessionId ?? randomUUID()
        async function* stream(): AsyncGenerator<SDKMessage, void> {
          for await (const rawMessage of prompt) {
            const rawUuid =
              rawMessage && typeof rawMessage === 'object'
                ? Reflect.get(rawMessage, 'uuid')
                : undefined
            const userMsgUuid = typeof rawUuid === 'string' ? rawUuid : randomUUID()
            const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0]
            const hookAbort = new AbortController().signal
            const rootPreToolUse = preHook
              ? await preHook(
                  {
                    hook_event_name: 'PreToolUse',
                    session_id: sid,
                    transcript_path: '',
                    cwd: '/tmp/pact-budget-guard',
                    tool_name: 'ToolSearch',
                    tool_input: { query: 'select:mcp__pact_lead__list_sessions' },
                    tool_use_id: 'tu-root-search',
                  },
                  'tu-root-search',
                  { signal: hookAbort },
                )
              : undefined
            const subagentPreToolUse = preHook
              ? await preHook(
                  {
                    hook_event_name: 'PreToolUse',
                    session_id: sid,
                    transcript_path: '',
                    cwd: '/tmp/pact-budget-guard',
                    agent_id: 'subagent-1',
                    tool_name: 'ToolSearch',
                    tool_input: { query: 'select:mcp__pact_lead__list_sessions' },
                    tool_use_id: 'tu-sub-search',
                  },
                  'tu-sub-search',
                  { signal: hookAbort },
                )
              : undefined
            const rootCanUseTool = options?.canUseTool
              ? await options.canUseTool(
                  'ToolSearch',
                  { query: 'select:mcp__pact_lead__list_sessions' },
                  {
                    signal: hookAbort,
                    requestId: 'req-root-perm',
                    toolUseID: 'tu-root-perm',
                    decisionReason: 'test',
                  },
                )
              : undefined
            const subagentCanUseTool = options?.canUseTool
              ? await options.canUseTool(
                  'ToolSearch',
                  { query: 'select:mcp__pact_lead__list_sessions' },
                  {
                    signal: hookAbort,
                    requestId: 'req-sub-perm',
                    toolUseID: 'tu-sub-perm',
                    agentID: 'subagent-1',
                    decisionReason: 'test',
                  },
                )
              : undefined
            captured.push({
              options,
              rootPreToolUse,
              subagentPreToolUse,
              rootCanUseTool,
              subagentCanUseTool,
            })
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield {
              type: 'assistant',
              session_id: sid,
              uuid: randomUUID(),
              message: {
                id: randomUUID(),
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [{ type: 'text', text: 'ok' }],
              },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield {
              type: 'result',
              subtype: 'success',
              session_id: sid,
              uuid: randomUUID(),
              user_message_uuid: userMsgUuid,
              result: 'ok',
              is_error: false,
            } as unknown as SDKMessage
            break
          }
        }
        const gen = stream()
        const queryHandle = Object.assign(gen, {
          close: () => undefined,
          interrupt: async () => undefined,
          initializationResult: async () => ({
            current_permission_mode: options?.permissionMode ?? 'default',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedModels: async () => [],
          supportedCommands: async () => [],
          accountInfo: async () => ({}),
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    })

    const runTurn = async (input: AgentRunInput): Promise<void> => {
      const events: unknown[] = []
      for await (const event of adapter.run(input, new AbortController().signal)) {
        events.push(event)
      }
      expect(events.length).toBeGreaterThan(0)
    }

    try {
      // 1) Read-only user-direct @advisor with deferred session-control tools -> ToolSearch enabled for root only
      await runTurn({
        runId: randomUUID(),
        sessionId,
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        strictFrozenReadOnly: true,
        subagentDepth: 0,
        permissionMode: 'native',
        cwd: '/tmp/pact-budget-guard',
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          message: { id: randomUUID(), content: 'Check open terminals' },
          comments: [],
        },
        host: { sessionControl },
      })

      // 2) /plan Lead turn with deferred session-control tools -> ToolSearch enabled for root only
      const planRunId = randomUUID()
      const planTaskId = randomUUID()
      const planMsgId = randomUUID()
      const planTask = collaborationTaskSchema.parse({
        id: planTaskId,
        sessionId,
        protocol: 'native-workflow-v1',
        kind: 'plan',
        task: 'Draft an implementation plan',
        taskMessageId: planMsgId,
        owner: 'claude',
        reviewer: 'claude',
        stage: 'plan',
        actor: 'claude',
        status: 'running',
        automation: 'active',
        openMode: false,
        runId: planRunId,
        revision: 1,
        planVersion: 0,
        inputSequence: 0,
        handledInputSequence: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      })
      await runTurn({
        runId: planRunId,
        sessionId,
        roleId: LEAD_ROLE_ID,
        turnWriteAccess: 'read_only',
        subagentDepth: 0,
        permissionMode: 'native',
        cwd: '/tmp/pact-budget-guard',
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          collaboration: planTask,
          collaborationAuthorization: {
            runId: planRunId,
            taskId: planTaskId,
            taskRevision: 1,
            stage: 'plan',
            actor: 'claude',
            inputSequence: 0,
          },
          message: { id: planMsgId, content: 'Draft an implementation plan' },
          comments: [],
        },
        host: { sessionControl },
      })

      // 3) Delegated read-only specialist (subagentDepth: 1, no session-control tools) -> NO ToolSearch
      await runTurn({
        runId: randomUUID(),
        sessionId,
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        strictFrozenReadOnly: true,
        subagentDepth: 1,
        delegationId: randomUUID(),
        permissionMode: 'native',
        cwd: '/tmp/pact-budget-guard',
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          contextMode: 'clean_brief',
          message: { id: randomUUID(), content: 'Audit auth module' },
          comments: [],
        },
      })
    } finally {
      await adapter.dispose()
    }

    const [directAdvisor, planLead, delegatedAdvisor] = captured
    expect(directAdvisor?.options?.tools).toContain('ToolSearch')
    expect(directAdvisor?.rootPreToolUse).toEqual({})
    expect(directAdvisor?.subagentPreToolUse).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
    expect(directAdvisor?.rootCanUseTool).toMatchObject({ behavior: 'allow' })
    expect(directAdvisor?.subagentCanUseTool).toMatchObject({ behavior: 'deny' })

    expect(planLead?.options?.tools).toContain('ToolSearch')
    expect(planLead?.rootPreToolUse).toEqual({})
    expect(planLead?.subagentPreToolUse).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
    expect(planLead?.rootCanUseTool).toMatchObject({ behavior: 'allow' })
    expect(planLead?.subagentCanUseTool).toMatchObject({ behavior: 'deny' })

    expect(delegatedAdvisor?.options?.tools).not.toContain('ToolSearch')
    expect(delegatedAdvisor?.rootPreToolUse).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
    expect(delegatedAdvisor?.rootCanUseTool).toMatchObject({ behavior: 'deny' })
  })
})
