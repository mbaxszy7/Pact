// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import type {
  AgentRun,
  ConversationMessage,
  FanoutBatchProjection,
  RoleDelegationSummary,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'

import { projectConversationTranscriptRows } from './transcript-row-projection'
import {
  areVirtualItemsLayoutSynced,
  computePendingVirtualRowStartDelta,
  estimateTranscriptRowHeight,
  isEditableScrollKeyTarget,
  ProgrammaticScrollFence,
  TranscriptHeightCache,
  transcriptWidthBucket,
  UserScrollGestureTracker,
} from './transcript-scroll-engine'

const sessionId = crypto.randomUUID()
const now = '2026-12-23T08:00:00.000Z'

function makeMessage(seq: number, overrides?: Partial<ConversationMessage>): ConversationMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    role: 'user',
    state: 'complete',
    sequence: seq,
    content: `Message ${seq}`,
    contentRevision: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeRun(id: string, userMessageId: string, overrides?: Partial<AgentRun>): AgentRun {
  return {
    id,
    sessionId,
    userMessageId,
    agentId: 'claude',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    contextMode: 'incremental_handoff',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('transcript-scroll-engine', () => {
  it('estimates heights content-aware across user, assistant markdown/code/images, work log, and fanout rows', () => {
    const emptyRuns = new Map<string, AgentRun>()
    const shortUserRow: ConversationTranscriptRow = {
      key: 'message:u1',
      message: makeMessage(1, { role: 'user', content: 'Hi' }),
      run: undefined,
    }
    const longAssistantMsg = makeMessage(2, {
      role: 'assistant',
      agentId: 'claude',
      content: `${'Line of detailed analysis.\n'.repeat(18)}\`\`\`ts\nconst x = 1\n\`\`\`\n`,
    })
    const longAssistantRow: ConversationTranscriptRow = {
      key: 'message:a1',
      message: longAssistantMsg,
      run: undefined,
    }
    const fanoutRow: ConversationTranscriptRow = {
      key: 'fanout:b1',
      message: undefined,
      run: undefined,
      fanout: {
        batchId: crypto.randomUUID(),
        entries: Array.from({ length: 4 }, (_, i) => ({ key: `m-${i}` })),
      },
    }

    const userHeight = estimateTranscriptRowHeight(shortUserRow, undefined, emptyRuns, 900)
    const assistantHeight = estimateTranscriptRowHeight(
      longAssistantRow,
      {
        [longAssistantMsg.id]: {
          hasComments: true,
          workLogSummary: {
            segmentOrdinal: 0,
            toolSteps: 3,
            failedSteps: 0,
            interruptedSteps: 0,
            hasThinking: true,
            startedAt: now,
            latestTitle: 'Inspecting files',
          },
        },
      },
      emptyRuns,
      900,
    )
    const fanoutHeight = estimateTranscriptRowHeight(fanoutRow, undefined, emptyRuns, 900)

    expect(userHeight).toBeGreaterThanOrEqual(64)
    expect(assistantHeight).toBeGreaterThan(userHeight * 2)
    expect(fanoutHeight).toBeGreaterThan(200)
  })

  it('evicts oldest LRU entries at capacity, refreshes recency on get, and invalidates on 8px width bucket change', () => {
    const cache = new TranscriptHeightCache(3)
    cache.set('k1', 100)
    cache.set('k2', 200)
    cache.set('k3', 300)
    expect(cache.size).toBe(3)
    // Access k1 so k2 becomes least-recently used.
    expect(cache.get('k1')).toBe(100)
    cache.set('k4', 400)
    expect(cache.size).toBe(3)
    expect(cache.get('k2')).toBeUndefined()
    expect(cache.get('k1')).toBe(100)
    expect(cache.get('k3')).toBe(300)
    expect(cache.get('k4')).toBe(400)

    // Sub-bucket width jitter stays cached.
    expect(cache.syncWidth(901)).toBe(false)
    expect(cache.size).toBe(3)

    // Crossing an 8px bucket boundary clears cached measurements.
    expect(transcriptWidthBucket(900)).not.toBe(transcriptWidthBucket(720))
    expect(cache.syncWidth(720)).toBe(true)
    expect(cache.size).toBe(0)
  })

  it('distinguishes programmatic scroll writes from user scroll via ProgrammaticScrollFence', () => {
    let clock = 1000
    const fence = new ProgrammaticScrollFence({
      windowMs: 120,
      tolerancePx: 4,
      now: () => clock,
    })
    expect(fence.consumeIfProgrammatic(500)).toBe(false)

    fence.mark(1074)
    expect(fence.isActive()).toBe(true)
    // User scroll far away from target is NOT consumed as programmatic.
    expect(fence.consumeIfProgrammatic(820)).toBe(false)
    // Matching target within tolerance IS consumed once.
    expect(fence.consumeIfProgrammatic(1072)).toBe(true)
    expect(fence.isActive()).toBe(false)
    expect(fence.consumeIfProgrammatic(1072)).toBe(false)

    // Expired fence does not match.
    fence.mark(400)
    clock += 200
    expect(fence.consumeIfProgrammatic(400)).toBe(false)

    // Smooth-scroll monotonic frames are consumed as programmatic until target or user reversal.
    fence.markSmooth(200, 1000)
    expect(fence.consumeIfProgrammatic(450)).toBe(true)
    expect(fence.consumeIfProgrammatic(780)).toBe(true)
    expect(fence.consumeIfProgrammatic(1000)).toBe(true)
    expect(fence.isActive()).toBe(false)

    // Reversing direction mid-smooth-scroll immediately cancels the fence.
    fence.markSmooth(200, 1000)
    expect(fence.consumeIfProgrammatic(500)).toBe(true)
    expect(fence.consumeIfProgrammatic(420)).toBe(false)
    expect(fence.isActive()).toBe(false)
  })

  it('allows keyboard scrolling from non-editable child elements while ignoring inputs and Space on buttons', () => {
    const div = document.createElement('div')
    const p = document.createElement('p')
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const button = document.createElement('button')
    div.append(p, input, textarea, button)

    expect(isEditableScrollKeyTarget(p, 'PageUp')).toBe(false)
    expect(isEditableScrollKeyTarget(p, 'End')).toBe(false)
    expect(isEditableScrollKeyTarget(p, ' ')).toBe(false)
    expect(isEditableScrollKeyTarget(input, 'PageUp')).toBe(true)
    expect(isEditableScrollKeyTarget(textarea, 'ArrowUp')).toBe(true)
    expect(isEditableScrollKeyTarget(button, ' ')).toBe(true)
    expect(isEditableScrollKeyTarget(button, 'PageUp')).toBe(false)
  })

  it('admits OverlayScrollbars track-click after pointerup, touch pointercancel fling, and middle-click autoscroll while rejecting opposite-direction layout shrink and expired gestures', () => {
    let clock = 1000
    const tracker = new UserScrollGestureTracker(() => clock)

    // Without an active user gesture, scroll events are rejected (e.g., focus/scroll-into-view).
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.admitScroll('older')).toBe(false)

    // Downward wheel nudge at bottom must NEVER admit an upward layout shrink clamp.
    tracker.recordWheel('newer')
    expect(tracker.admitScroll('older')).toBe(false)
    expect(tracker.admitScroll('newer')).toBe(true)
    clock += 400
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.activeDirection()).toBeUndefined()

    // OverlayScrollbars track click: pointerdown -> pointerup BEFORE first scroll frame (200ms ClickScrollPlugin).
    tracker.beginScrollbar()
    clock += 20
    tracker.onPointerRelease('up')
    clock += 80
    expect(tracker.admitScroll('older')).toBe(true)
    expect(tracker.activeDirection()).toBe('older')
    clock += 120
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 400
    expect(tracker.admitScroll('older')).toBe(false)

    // Touch panning: pointerdown -> Chromium pointercancel -> momentum scroll events.
    tracker.beginTouchOrPen()
    clock += 16
    tracker.onPointerRelease('cancel')
    clock += 50
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 150
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 400
    expect(tracker.admitScroll('older')).toBe(false)

    // Middle-click autoscroll stays admitted while active, survives onReachedBottom(), and expires after 1.5s inactivity.
    tracker.beginMiddleClickAutoscroll()
    clock += 100
    expect(tracker.admitScroll('newer')).toBe(true)
    tracker.onReachedBottom()
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 1_600
    expect(tracker.admitScroll('older')).toBe(false)

    // Continuous scrollbar drag down to bottom and back up without pointerup stays admitted.
    tracker.beginScrollbar()
    expect(tracker.admitScroll('newer')).toBe(true)
    tracker.onReachedBottom()
    expect(tracker.admitScroll('older')).toBe(true)
    tracker.onPointerRelease('up')

    // Wheel downward reaching bottom clears directional intent so opposite-direction shrink is rejected.
    tracker.recordWheel('newer')
    tracker.onReachedBottom()
    expect(tracker.admitScroll('older')).toBe(false)
    expect(tracker.admitScroll('newer')).toBe(false)

    // Explicit clear immediately drops directional intent.
    tracker.recordKey('newer')
    tracker.clear()
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.activeDirection()).toBeUndefined()
  })

  it('detects pre-re-render virtual row layout shifts and computes exact pending translateY deltas', () => {
    const rendered = [
      { index: 24, key: 'message:older-24', start: 3492.8, size: 168 },
      { index: 25, key: 'message:anchor', start: 3660.8, size: 112 },
    ]
    const postMeasureCache = [
      ...Array.from({ length: 24 }, (_, i) => ({
        index: i,
        key: `message:older-${i}`,
        start: i * 145,
        size: 145,
      })),
      { index: 24, key: 'message:older-24', start: 3492.8, size: 107.203125 },
      { index: 25, key: 'message:anchor', start: 3600.003125, size: 112 },
    ]
    expect(areVirtualItemsLayoutSynced(rendered, postMeasureCache.slice(24))).toBe(false)

    const li = document.createElement('li')
    li.dataset.pactRowKey = 'message:anchor'
    li.dataset.index = '25'
    const article = document.createElement('article')
    li.append(article)

    const pendingDelta = computePendingVirtualRowStartDelta(article, rendered, postMeasureCache)
    expect(pendingDelta).toBeCloseTo(-60.796875, 5)

    // Once Commit 2 flushes the updated virtualRows, layout is synced and pending delta is 0.
    const syncedRendered = postMeasureCache.slice(24)
    expect(areVirtualItemsLayoutSynced(syncedRendered, postMeasureCache.slice(24))).toBe(true)
    expect(computePendingVirtualRowStartDelta(article, syncedRendered, postMeasureCache)).toBe(0)
  })
})

describe('projectConversationTranscriptRows eb4d6138 Stage 3 row guards', () => {
  function baseSnapshot(
    overrides?: Partial<ConversationViewProjection>,
  ): ConversationViewProjection {
    return {
      observation: { incarnation: 'inc-1', sequence: 1 },
      sessionId,
      session: {
        id: sessionId,
        title: 'Test',
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: now,
      },
      messages: [],
      draftComments: [],
      commentsRevision: 0,
      activities: [],
      runs: [],
      nativeContexts: [],
      ...overrides,
    }
  }

  it('drops unanchored settled fanout batches and standalone failed specialists while preserving live/retryable tail batches and parentRunId-anchored specialists', () => {
    const evictedRootId = crypto.randomUUID()
    const evictedParentRunId = crypto.randomUUID()
    const residentParentRunId = crypto.randomUUID()
    const residentLeadMsg = makeMessage(100, {
      role: 'assistant',
      agentId: 'claude',
      runId: residentParentRunId,
      replyToMessageId: evictedRootId,
      content: 'Latest Lead synthesis',
    })
    const settledBatchId = crypto.randomUUID()
    const retryableBatchId = crypto.randomUUID()
    const unanchoredFailRunId = crypto.randomUUID()
    const parentAnchoredFailRunId = crypto.randomUUID()
    const parentAnchoredDelId = crypto.randomUUID()

    const residentParentRun = makeRun(residentParentRunId, evictedRootId)
    const unanchoredFailRun = makeRun(unanchoredFailRunId, evictedRootId, {
      roleId: 'role-audit',
      roleSlug: 'audit',
      delegationId: crypto.randomUUID(),
      status: 'failed',
      failureKind: 'agent_process_crash',
    })
    const parentAnchoredFailRun = makeRun(parentAnchoredFailRunId, evictedRootId, {
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: parentAnchoredDelId,
      status: 'failed',
      failureKind: 'agent_process_crash',
    })
    const parentAnchoredDel: RoleDelegationSummary = {
      id: parentAnchoredDelId,
      sessionId,
      rootUserMessageId: evictedRootId,
      parentRunId: residentParentRunId,
      targetRoleId: 'role-perf',
      targetRoleSlug: 'perf',
      targetRoleDisplayName: 'Perf',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Check perf',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'failed',
      specialistRunId: parentAnchoredFailRunId,
      turnSequenceOrdinal: 1,
      createdAt: now,
      updatedAt: now,
    }

    const settledUnanchoredBatch: FanoutBatchProjection = {
      batchId: settledBatchId,
      parentRunId: evictedParentRunId,
      rootUserMessageId: evictedRootId,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'a',
          agentId: 'claude',
          status: 'completed',
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'b',
          agentId: 'claude',
          status: 'completed',
          canSkip: false,
        },
      ],
    }
    const retryableUnanchoredBatch: FanoutBatchProjection = {
      batchId: retryableBatchId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: evictedRootId,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'a',
          agentId: 'claude',
          status: 'completed',
          resumeFailedAt: now,
          retryBlockedByBatch: false,
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'b',
          agentId: 'claude',
          status: 'completed',
          canSkip: false,
        },
      ],
    }

    const runs = [residentParentRun, unanchoredFailRun, parentAnchoredFailRun]
    const runsById = new Map(runs.map((r) => [r.id, r]))
    const snap = baseSnapshot({
      messages: [residentLeadMsg],
      runs,
      delegations: [parentAnchoredDel],
      fanoutBatches: [settledUnanchoredBatch, retryableUnanchoredBatch],
    })

    // At live tail (hasNewerHistory=false):
    // - settledUnanchoredBatch is DROPPED (eb4d6138)
    // - retryableUnanchoredBatch IS kept at tail
    // - unanchoredFailRun is DROPPED
    // - parentAnchoredFailRun anchors right under residentLeadMsg via parentRunId!
    const tailRows = projectConversationTranscriptRows({
      snapshot: snap,
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById,
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(tailRows.some((r) => r.key === `fanout:${settledBatchId}`)).toBe(false)
    expect(tailRows.some((r) => r.key === `fanout:${retryableBatchId}`)).toBe(true)
    expect(tailRows.some((r) => r.run?.id === unanchoredFailRunId)).toBe(false)
    const parentIdx = tailRows.findIndex((r) => r.message?.id === residentLeadMsg.id)
    const anchoredSpecIdx = tailRows.findIndex((r) => r.run?.id === parentAnchoredFailRunId)
    expect(parentIdx).toBeGreaterThanOrEqual(0)
    expect(anchoredSpecIdx).toBe(parentIdx + 1)

    // In historical window (hasNewerHistory=true):
    // even unanchored live/retryable tail batch MUST NOT be spliced below older historical rows!
    const histRows = projectConversationTranscriptRows({
      snapshot: snap,
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById,
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: true,
    })
    expect(histRows.some((r) => r.key === `fanout:${settledBatchId}`)).toBe(false)
    expect(histRows.some((r) => r.key === `fanout:${retryableBatchId}`)).toBe(false)
  })
})
