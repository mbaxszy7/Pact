import { describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  resolveRoleExecutionPolicy,
} from './role-execution-policy.js'
import {
  buildBoundedDelegationSummary,
  buildBoundedFanoutBatchProjection,
  fanoutBatchProjectionSchema,
  fanoutDelegationSettlementFields,
  leadAgentSettingsSchema,
  MAX_DELEGATION_SUMMARY_BYTES,
  MAX_FANOUT_BATCH_PROJECTION_BYTES,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  parseSpecialistOutcomeTag,
  roleDelegationDeclineCodeSchema,
  roleDelegationSummarySchema,
  sessionLeadAgentSettingsSchema,
} from './roles.js'

const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength
const uuid = () => crypto.randomUUID()

describe('M3a role delegation outcome_reason, bounded projections & settlement merge (08, 30, N11)', () => {
  it('detects brief_conflict strictly before control/zero-width stripping and enforces 160-codepoint emoji budget', () => {
    const realConflict = parseSpecialistOutcomeTag(
      'Cannot proceed.\n<pact_outcome status="blocked" reason="brief_conflict" />',
    )
    expect(realConflict).toMatchObject({
      status: 'blocked',
      outcomeCode: 'brief_conflict',
    })

    // Spoofed zero-width char must NOT collapse into machine code brief_conflict.
    const spoofedConflict = parseSpecialistOutcomeTag(
      'Cannot proceed.\n<pact_outcome status="blocked" reason="brief\u200B_conflict" />',
    )
    expect(spoofedConflict?.status).toBe('blocked')
    expect(spoofedConflict?.outcomeCode).toBeUndefined()

    // 160 emojis (= 320 UTF-16 units) + C0/C1/bidi/zero-width control chars must sanitize & preserve all 160 emojis.
    const rawEmojiReason = `\u0007\u202E${'🚨'.repeat(165)}\u200B`
    const parsedEmoji = parseSpecialistOutcomeTag(
      `Done with gaps.\n<pact_outcome status="partial" reason="${rawEmojiReason}" />`,
    )
    expect(parsedEmoji?.status).toBe('partial')
    expect(Array.from(parsedEmoji?.reason ?? '')).toHaveLength(160)
    expect(parsedEmoji?.reason?.includes('\u0007')).toBe(false)
    expect(parsedEmoji?.reason?.includes('\u200B')).toBe(false)
    expect(parsedEmoji?.reason?.includes('\u202E')).toBe(false)

    // Summary with extreme CJK + 160-emoji outcomeReason + quotes/backslashes stays <= 1,536 B and passes strict Zod.
    const summary = buildBoundedDelegationSummary({
      id: uuid(),
      sessionId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      turnSequenceOrdinal: 1,
      targetRoleId: uuid(),
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: '架构评审专家'.repeat(6),
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      outcomeKind: 'partial',
      outcomeReason: '中断原因"\\😀'.repeat(40),
      goal: '核查所有迁移脚本与触发器一致性'.repeat(10),
      doneCriteria: '给出完整修复结论与验证证据'.repeat(10),
      declineReason: null,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:05:00.000Z',
    })
    expect(roleDelegationSummarySchema.parse(summary)).toEqual(summary)
    expect(utf8Bytes(summary)).toBeLessThanOrEqual(MAX_DELEGATION_SUMMARY_BYTES)
    expect(summary.goal.length).toBeGreaterThan(0)
  })

  it('bounds a 16-member CJK/emoji FanoutBatchProjection to <= 8,192 B while preserving every member goal and all 53 termination codes (30, N11)', () => {
    const allCodes = roleDelegationDeclineCodeSchema.options
    expect(allCodes.length).toBeGreaterThanOrEqual(53)

    const members = Array.from({ length: 16 }, (_, idx) => ({
      delegationId: uuid(),
      ordinal: idx + 1,
      roleSlug: `specialist-${idx + 1}`,
      agentId: (['claude', 'codex', 'agy'] as const)[idx % 3]!,
      canSkip: false,
      status:
        idx % 3 === 0
          ? ('completed' as const)
          : idx % 3 === 1
            ? ('completed' as const)
            : ('failed' as const),
      goal: `检查模块 #${idx + 1} 的完整状态机与数据一致性边界条件 🚀`,
      ...(idx % 3 === 0
        ? {
            outcomeKind: 'done' as const,
            conclusionPreview: `最终结论 #${idx + 1}："全部核心路径已核验通过\\无回归😀"`.repeat(6),
          }
        : idx % 3 === 1
          ? {
              outcomeKind: 'partial' as const,
              outcomeReason: `${'🚨'.repeat(80)} 部分环境不可用"\\`,
            }
          : {
              terminationReason: allCodes[idx]!,
              cancelReason: `手动取消原因 #${idx + 1}：已被更新的任务覆盖`.repeat(3),
            }),
    }))

    const projected = buildBoundedFanoutBatchProjection({
      batchId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      members,
    })!
    expect(fanoutBatchProjectionSchema.parse(projected)).toEqual(projected)
    expect(utf8Bytes(projected)).toBeLessThanOrEqual(MAX_FANOUT_BATCH_PROJECTION_BYTES)
    // Every member MUST keep a recognizable non-empty goal (N11: never strip all goals wholesale).
    for (const member of projected.members) {
      expect(Boolean(member.goal && member.goal.length > 0)).toBe(true)
    }

    // All 53 decline codes pass through fanoutBatchProjectionSchema.
    for (const code of allCodes) {
      const single = buildBoundedFanoutBatchProjection({
        batchId: uuid(),
        parentRunId: uuid(),
        rootUserMessageId: uuid(),
        members: [
          {
            delegationId: uuid(),
            ordinal: 1,
            roleSlug: 'advisor',
            agentId: 'claude',
            canSkip: false,
            status: 'declined',
            goal: 'Verify code pass-through',
            terminationReason: code,
          },
        ],
      })!
      expect(single.members[0]?.terminationReason).toBe(code)
    }
  })

  it('inherits settlement fields only for the same terminal state + specialistRunId and clears them on reopen or new run', () => {
    const run1 = uuid()
    const run2 = uuid()
    const delegationId = uuid()
    const basePrevious = buildBoundedDelegationSummary({
      id: delegationId,
      sessionId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      turnSequenceOrdinal: 1,
      targetRoleId: uuid(),
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      specialistRunId: run1,
      outcomeKind: 'partial',
      outcomeReason: 'Staging cluster offline',
      goal: 'Check staging health',
      doneCriteria: 'Report health',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:05:00.000Z',
    })
    const prevWithPreview = { ...basePrevious, conclusionPreview: 'Old preview' }

    // Same terminal status + same specialistRunId inherits missing outcomeReason.
    const sameRun = fanoutDelegationSettlementFields(
      {
        delegationId,
        ordinal: 1,
        roleSlug: 'advisor',
        agentId: 'claude',
        canSkip: false,
        status: 'completed',
        specialistRunId: run1,
        outcomeKind: 'partial',
      },
      prevWithPreview,
    )
    expect(sameRun.outcomeKind).toBe('partial')
    expect(sameRun.outcomeReason).toBe('Staging cluster offline')
    expect(sameRun.conclusionPreview).toBeUndefined()

    // Reopened (completed -> running) clears every stale settlement field.
    const reopened = fanoutDelegationSettlementFields(
      {
        delegationId,
        ordinal: 1,
        roleSlug: 'advisor',
        agentId: 'claude',
        canSkip: false,
        status: 'running',
        specialistRunId: run1,
      },
      prevWithPreview,
    )
    expect(reopened).toEqual({})

    // Different specialistRunId never inherits previous run's stale outcomeReason.
    const newRun = fanoutDelegationSettlementFields(
      {
        delegationId,
        ordinal: 1,
        roleSlug: 'advisor',
        agentId: 'claude',
        canSkip: false,
        status: 'completed',
        specialistRunId: run2,
        outcomeKind: 'done',
      },
      prevWithPreview,
    )
    expect(newRun.outcomeKind).toBe('done')
    expect(newRun.outcomeReason).toBeUndefined()
    expect(newRun.conclusionPreview).toBeUndefined()

    // Pre-start failed member (specialistRunId === undefined on both) preserves declineReason (Stage 3 F1).
    const preStartId = uuid()
    const preStartPrev = buildBoundedDelegationSummary({
      id: preStartId,
      sessionId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      turnSequenceOrdinal: 2,
      targetRoleId: uuid(),
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'failed',
      declineCode: 'windows_codex_sandbox_blocked',
      declineReason: 'Windows AppLocker blocked Codex sandbox.',
      goal: 'Pre-start fail test',
      doneCriteria: 'Done',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:01:00.000Z',
    })
    const preStartMerged = fanoutDelegationSettlementFields(
      {
        delegationId: preStartId,
        ordinal: 2,
        roleSlug: 'advisor',
        agentId: 'codex',
        canSkip: false,
        status: 'failed',
        terminationReason: 'windows_codex_sandbox_blocked',
      },
      preStartPrev,
    )
    expect(preStartMerged).toEqual({
      declineCode: 'windows_codex_sandbox_blocked',
      declineReason: 'Windows AppLocker blocked Codex sandbox.',
    })
  })

  it('grants session_history to ordinary main-session Lead and direct/delegated writers while isolating Side Chats, independent reviews, and workflows', () => {
    const leadOrdinary = resolveRoleExecutionPolicy({
      roleId: LEAD_ROLE_ID,
      capability: 'write',
      turnWriteAccess: 'write',
      invocation: { kind: 'lead' },
    })
    expect(leadOrdinary).toMatchObject({ ok: true, historyAccess: 'session_history' })

    const leadReadOnly = resolveRoleExecutionPolicy({
      roleId: LEAD_ROLE_ID,
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'lead' },
    })
    expect(leadReadOnly).toMatchObject({ ok: true, historyAccess: 'session_history' })

    const directWriter = resolveRoleExecutionPolicy({
      roleId: 'role-writer',
      capability: 'write',
      turnWriteAccess: 'write',
      invocation: { kind: 'direct' },
    })
    expect(directWriter).toMatchObject({ ok: true, historyAccess: 'session_history' })

    const delegatedWriter = resolveRoleExecutionPolicy({
      roleId: 'role-writer',
      capability: 'write',
      turnWriteAccess: 'write',
      invocation: { kind: 'delegated' },
    })
    expect(delegatedWriter).toMatchObject({ ok: true, historyAccess: 'session_history' })

    const directReader = resolveRoleExecutionPolicy({
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct' },
    })
    expect(directReader).toMatchObject({ ok: true, historyAccess: 'session_history' })

    // Strict negative isolation boundaries MUST remain untouched.
    expect(
      resolveRoleExecutionPolicy({
        roleId: LEAD_ROLE_ID,
        capability: 'write',
        turnWriteAccess: 'write',
        invocation: { kind: 'lead' },
        isSideChat: true,
      }),
    ).toMatchObject({ ok: true, historyAccess: 'none' })

    expect(
      resolveRoleExecutionPolicy({
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        invocation: { kind: 'direct', independentReview: true },
      }),
    ).toMatchObject({ ok: true, historyAccess: 'none' })

    expect(
      resolveRoleExecutionPolicy({
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        invocation: { kind: 'delegated' },
      }),
    ).toMatchObject({ ok: true, historyAccess: 'none' })

    expect(
      resolveRoleExecutionPolicy({
        roleId: LEAD_ROLE_ID,
        capability: 'write',
        turnWriteAccess: 'read_only',
        invocation: { kind: 'lead_clarification' },
      }),
    ).toMatchObject({ ok: true, historyAccess: 'none' })

    expect(
      resolveRoleExecutionPolicy({
        roleId: 'role-writer',
        capability: 'write',
        turnWriteAccess: 'write',
        invocation: { kind: 'delegated' },
        collaborationStage: 'implement',
      }),
    ).toMatchObject({ ok: true, historyAccess: 'workflow' })
  })
})

describe('Lead instructions contract validation (R19, R20)', () => {
  it('accepts omitted, empty, and <= 16 KiB UTF-8 Markdown instructions on lead settings schemas', () => {
    const omitted = leadAgentSettingsSchema.parse({
      agentId: 'codex',
      model: null,
      effort: null,
    })
    expect(omitted.instructions).toBeUndefined()

    const empty = sessionLeadAgentSettingsSchema.parse({
      agentId: 'claude',
      model: null,
      effort: null,
      instructions: '',
    })
    expect(empty.instructions).toBe('')

    // Exact 16 KiB boundary in multi-byte CJK (5461 * 3 + 1 = 16384 UTF-8 bytes)
    const exactBoundary = `${'汉'.repeat(5461)}a`
    expect(new TextEncoder().encode(exactBoundary).byteLength).toBe(MAX_ROLE_INSTRUCTIONS_BYTES)
    expect(
      leadAgentSettingsSchema.parse({
        agentId: 'agy',
        model: null,
        effort: null,
        instructions: exactBoundary,
      }).instructions,
    ).toBe(exactBoundary)
    expect(
      sessionLeadAgentSettingsSchema.parse({
        agentId: 'codex',
        model: null,
        effort: null,
        instructions: exactBoundary,
      }).instructions,
    ).toBe(exactBoundary)
  })

  it('rejects > 16 KiB UTF-8 instructions and unknown extra properties under z.strictObject', () => {
    // 5462 CJK chars = 16,386 UTF-8 bytes (> 16,384 even though UTF-16 length is only 5,462)
    const overUtf8Boundary = '汉'.repeat(5462)
    expect(new TextEncoder().encode(overUtf8Boundary).byteLength).toBe(16_386)
    expect(
      leadAgentSettingsSchema.safeParse({
        agentId: 'codex',
        model: null,
        effort: null,
        instructions: overUtf8Boundary,
      }).success,
    ).toBe(false)
    expect(
      sessionLeadAgentSettingsSchema.safeParse({
        agentId: 'claude',
        model: null,
        effort: null,
        instructions: overUtf8Boundary,
      }).success,
    ).toBe(false)

    // z.strictObject must still reject unknown keys.
    expect(
      leadAgentSettingsSchema.safeParse({
        agentId: 'codex',
        model: null,
        effort: null,
        instructions: 'ok',
        unexpectedField: true,
      }).success,
    ).toBe(false)
    expect(
      sessionLeadAgentSettingsSchema.safeParse({
        agentId: 'codex',
        model: null,
        effort: null,
        instructions: 'ok',
        unexpectedField: true,
      }).success,
    ).toBe(false)
  })
})
