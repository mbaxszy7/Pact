import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { CONVERSATION_PATCH_BYTES, type ConversationPatch } from '@pact/contracts'

import { boundConversationPatchToBudget } from './conversation-patch-budget.js'

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value)) {
      deepFreeze(child)
    }
  }
  return value
}

function makeBasePatch(overrides: Partial<ConversationPatch> = {}): ConversationPatch {
  const sessionId = randomUUID()
  const now = new Date().toISOString()
  return {
    version: 'conversation-patch-v1',
    sessionId,
    observation: { incarnation: randomUUID(), sequence: 5 },
    session: {
      id: sessionId,
      title: 'Patch Budget Session',
      titleSource: 'local',
      status: 'discussing',
      activity: { state: 'agent_working', agentId: 'claude', attemptCount: 1 },
      hasUnread: false,
      updatedAt: now,
    },
    messages: [],
    runs: [],
    activities: [],
    activityStates: [],
    ...overrides,
  }
}

describe('boundConversationPatchToBudget (copy-on-write and R46c invariants)', () => {
  it('returns the original reference untouched when already within the 64 KiB budget', () => {
    const patch = deepFreeze(makeBasePatch())
    expect(boundConversationPatchToBudget(patch)).toBe(patch)
  })

  it('never mutates a deeply frozen oversized patch and preserves user send ACK + workspaceMutationBlocked (true and false)', () => {
    for (const blocked of [true, false] as const) {
      const sessionId = randomUUID()
      const userMsgId = randomUUID()
      const assistantMsgId = randomUUID()
      const now = new Date().toISOString()
      const oversized = deepFreeze(
        makeBasePatch({
          sessionId,
          workspaceMutationBlocked: blocked,
          activeWriteLease: null,
          nativeContexts: [],
          messages: [
            {
              mode: 'replace',
              text: 'User prompt',
              hasComments: false,
              message: {
                id: userMsgId,
                sessionId,
                role: 'user',
                sequence: 1,
                contentRevision: 0,
                state: 'complete',
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              mode: 'replace',
              text: 'X'.repeat(CONVERSATION_PATCH_BYTES + 8192),
              hasComments: false,
              message: {
                id: assistantMsgId,
                sessionId,
                role: 'assistant',
                agentId: 'claude',
                sequence: 2,
                contentRevision: 1,
                state: 'streaming',
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
          documentProjection: {
            runId: randomUUID(),
            preparationId: randomUUID(),
            status: 'ready',
            document: {
              id: randomUUID(),
              sha256: 'a'.repeat(64),
              bytes: 1000,
              chars: 1000,
            },
          },
        }),
      )

      const bounded = boundConversationPatchToBudget(oversized)
      expect(bounded).not.toBe(oversized)
      expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(
        CONVERSATION_PATCH_BYTES,
      )
      // Original frozen input remains intact.
      expect(oversized.messages).toHaveLength(2)
      expect(oversized.receivedInputIds).toBeUndefined()
      // Bounded output preserves durable user ACK, explicit clearing sentinels, resync flag, and BOTH workspaceMutationBlocked booleans.
      expect(bounded.messages).toEqual([])
      expect(bounded.receivedInputIds).toEqual([userMsgId])
      expect(bounded.workspaceMutationBlocked).toBe(blocked)
      expect(bounded.activeWriteLease).toBeNull()
      expect(bounded.nativeContexts).toEqual([])
      expect(bounded.resync?.messages).toBe(true)
    }
  })

  it('preserves workspaceMutationBlocked (true and false) even when progressive shedding exhausts activeWriteLease', () => {
    for (const blocked of [true, false] as const) {
      const sessionId = randomUUID()
      const base = makeBasePatch({
        sessionId,
        workspaceMutationBlocked: blocked,
        activeWriteLease: {
          scope: 'current_session',
          roleSlug: 'lead',
        },
        documentProjection: {
          runId: randomUUID(),
          preparationId: randomUUID(),
          status: 'ready',
          document: {
            id: randomUUID(),
            sha256: 'b'.repeat(64),
            bytes: 1000,
            chars: 1000,
          },
        },
      })
      // Pad session title so the patch exceeds 64 KiB until BOTH documentProjection AND activeWriteLease are shed,
      // then fits cleanly once activeWriteLease is removed (proving the full sheddableKeys loop ran).
      const withoutLeaseBytes = Buffer.byteLength(
        JSON.stringify({
          ...base,
          documentProjection: undefined,
          activeWriteLease: undefined,
          resync: { messages: true, drafts: false, activityRunIds: [] },
        }),
        'utf8',
      )
      const padChars = CONVERSATION_PATCH_BYTES - withoutLeaseBytes - 20
      base.session.title = 'T'.repeat(Math.max(100, padChars))
      expect(Buffer.byteLength(JSON.stringify(base), 'utf8')).toBeGreaterThan(
        CONVERSATION_PATCH_BYTES,
      )

      const bounded = boundConversationPatchToBudget(deepFreeze(base))
      expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(
        CONVERSATION_PATCH_BYTES,
      )
      expect(bounded.documentProjection).toBeUndefined()
      expect(bounded.activeWriteLease).toBeUndefined()
      expect(bounded.workspaceMutationBlocked).toBe(blocked)
      expect(bounded.resync?.messages).toBe(true)
    }
  })
})
