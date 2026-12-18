import { describe, expect, it } from 'vitest'

import {
  isLeadProgressEligible,
  MAX_RUN_PROGRESS_STEP_TITLE_BYTES,
  MAX_RUN_PROGRESS_STEP_TITLE_CHARS,
  MAX_RUN_PROGRESS_STEPS,
  normalizedAgentEventSchema,
  normalizeRunProgressSteps,
  runProgressStepSchema,
  sessionTitleInputSchema,
} from './agent-events.js'
import { stripOversizedPatchRunFields, type ConversationPatch } from './conversation-contracts.js'

it('accepts only bounded title metadata, never a Session selector or host adoption witness', () => {
  expect(sessionTitleInputSchema.parse({ title: '  可靠取消与任务协作  ' })).toEqual({
    title: '可靠取消与任务协作',
  })
  for (const input of [
    { title: '' },
    { title: 'x'.repeat(121) },
    { title: 'line\nline' },
    { title: '[Pact] derived name' },
    { title: 'Title', sessionId: 'foreign' },
    { title: 'Title', titleAdopted: true },
  ])
    expect(sessionTitleInputSchema.safeParse(input).success).toBe(false)
  expect(
    normalizedAgentEventSchema.safeParse({
      agentId: 'codex',
      type: 'session.title.updated',
      title: 'Title',
      origin: 'turn_result',
      titleAdopted: true,
    }).success,
  ).toBe(false)
})

describe('NormalizedAgentEvent', () => {
  it.each([
    { agentId: 'codex', type: 'session.started', nativeSessionId: 'thr_123' },
    { agentId: 'codex', type: 'turn.started', turnId: 'turn_456' },
    {
      agentId: 'codex',
      type: 'text.delta',
      turnId: 'turn_456',
      outputId: 'item_789',
      text: 'Draft',
    },
    {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 'turn_456',
      outputId: 'item_789',
      text: 'Final answer',
    },
    {
      agentId: 'claude',
      type: 'interaction.requested',
      turnId: 'local-turn-1',
      requestId: 'tool-use-1',
      category: 'question',
    },
    {
      agentId: 'claude',
      type: 'run.model.resolved',
      model: 'kimi-k2.5',
      effort: 'high',
    },
    { agentId: 'claude', type: 'turn.completed', turnId: 'local-turn-1', outcome: 'completed' },
    { agentId: 'codex', type: 'unrecognized', nativeType: 'future/notification' },
  ])('accepts the minimal Pact fact %s', (event) => {
    expect(normalizedAgentEventSchema.safeParse(event).success).toBe(true)
  })

  it('accepts an unrecognized native type without a nonexistent Journal reference', () => {
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'claude',
        type: 'unrecognized',
        nativeType: 'new_sdk_event',
      }).success,
    ).toBe(true)
  })

  it('rejects raw payloads and malformed Pact facts without guessing a replacement', () => {
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'codex',
        type: 'unrecognized',
        nativeType: 'future/notification',
        rawPayload: { authorization: 'sensitive' },
      }).success,
    ).toBe(false)
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'codex',
        type: 'text.delta',
        turnId: 'turn_456',
        outputId: '',
        text: 'hello',
      }).success,
    ).toBe(false)
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'claude',
        type: 'interaction.requested',
        turnId: 'local-turn-1',
        requestId: 'tool-use-1',
        category: 'unsupported',
      }).success,
    ).toBe(false)
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'codex',
        type: 'interaction.requested',
        turnId: 'turn_456',
        requestId: 'request-1',
        category: 'approval',
        summary: 'A display sentence is not a shared native field',
      }).success,
    ).toBe(false)
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'claude',
        type: 'run.model.resolved',
        model: ' ',
      }).success,
    ).toBe(false)
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'claude',
        type: 'run.model.resolved',
        model: 'kimi-k2.5',
        effort: '',
      }).success,
    ).toBe(false)
  })
})

describe('Lead run progress checklist contracts', () => {
  it('normalizes aliases, strips control/newline characters, and enforces char + UTF-8 byte bounds without splitting surrogates', () => {
    const emojiStep = '🚀'.repeat(70) // 70 emojis = 140 UTF-16 code units, 280 UTF-8 bytes
    const cjkStep = '中'.repeat(100) // 100 chars = 300 UTF-8 bytes (> 240 bytes)
    const steps = normalizeRunProgressSteps([
      { title: '  Inspect\r\n\tcontracts \u0007 ', status: 'done' },
      { title: 'Active work', status: 'inProgress' },
      { title: emojiStep, status: 'pending' },
      { title: cjkStep, status: 'skipped' },
      { title: '   ', status: 'failed' },
    ])

    expect(steps).toHaveLength(4)
    expect(steps[0]).toEqual({ title: 'Inspect contracts', status: 'completed' })
    expect(steps[1]).toEqual({ title: 'Active work', status: 'in_progress' })
    expect(steps[2]!.title.length).toBeLessThanOrEqual(MAX_RUN_PROGRESS_STEP_TITLE_CHARS)
    expect(new TextEncoder().encode(steps[2]!.title).length).toBeLessThanOrEqual(
      MAX_RUN_PROGRESS_STEP_TITLE_BYTES,
    )
    expect(runProgressStepSchema.safeParse(steps[2]).success).toBe(true)
    expect(new TextEncoder().encode(steps[3]!.title).length).toBeLessThanOrEqual(
      MAX_RUN_PROGRESS_STEP_TITLE_BYTES,
    )
    expect(runProgressStepSchema.safeParse(steps[3]).success).toBe(true)
  })

  it('deterministically windows >20 steps around the active in_progress step', () => {
    const raw = Array.from({ length: 30 }, (_, index) => ({
      title: `Step ${index + 1}`,
      status: index < 22 ? 'completed' : index === 22 ? 'in_progress' : 'pending',
    }))
    const steps = normalizeRunProgressSteps(raw)
    expect(steps).toHaveLength(MAX_RUN_PROGRESS_STEPS)
    expect(steps.some((step) => step.title === 'Step 23' && step.status === 'in_progress')).toBe(
      true,
    )
  })

  it('gates foreground Lead Root eligibility cleanly across roleId, delegationId, depth, and Side Chat', () => {
    expect(isLeadProgressEligible({})).toBe(true)
    expect(isLeadProgressEligible({ roleId: 'lead', subagentDepth: 0, isSideChat: false })).toBe(
      true,
    )
    expect(isLeadProgressEligible({ roleId: 'builtin:advisor' })).toBe(false)
    expect(isLeadProgressEligible({ roleId: 'lead', delegationId: 'del-1' })).toBe(false)
    expect(isLeadProgressEligible({ roleId: 'lead', subagentDepth: 1 })).toBe(false)
    expect(isLeadProgressEligible({ roleId: 'lead', isSideChat: true })).toBe(false)
  })

  it('accepts run.steps.updated events and flags progressStepsOmitted only when stripping non-empty progressSteps', () => {
    expect(
      normalizedAgentEventSchema.safeParse({
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: 'turn-1',
        steps: [{ title: 'Verify contracts', status: 'in_progress' }],
      }).success,
    ).toBe(true)

    const patch: ConversationPatch = {
      version: 'conversation-patch-v1',
      sessionId: '00000000-0000-4000-8000-000000000001',
      observation: { incarnation: '00000000-0000-4000-8000-000000000002', sequence: 2 },
      session: {
        id: '00000000-0000-4000-8000-000000000001',
        title: 'Test',
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      messages: [],
      runs: [
        {
          id: '00000000-0000-4000-8000-000000000003',
          sessionId: '00000000-0000-4000-8000-000000000001',
          contextMode: 'incremental_handoff' as const,
          userMessageId: '00000000-0000-4000-8000-000000000004',
          agentId: 'codex',
          status: 'running',
          dispatchPhase: 'accepted',
          attemptCount: 1,
          settingsRevision: 1,
          model: null,
          effort: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          progressSteps: [{ title: 'Step A', status: 'in_progress' }],
        },
      ],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    }
    let checks = 0
    stripOversizedPatchRunFields(patch, () => {
      checks += 1
      return checks >= 3 // fail workspaceChanges pass (no-op) & progressSteps pass (strips), succeed after
    })
    expect(patch.runs[0]?.progressSteps).toBeUndefined()
    expect(patch.resync?.progressStepsOmitted).toBe(true)
  })
})
