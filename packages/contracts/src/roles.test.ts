import { describe, expect, it } from 'vitest'

import { conversationGetInputSchema, conversationPageSchema } from './conversation-contracts.js'
import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  resolveRoleExecutionPolicy,
} from './role-execution-policy.js'
import {
  buildBoundedDelegationSummary,
  buildBoundedFanoutBatchProjection,
  delegationPermissionMode,
  fanoutBatchProjectionSchema,
  fanoutDelegationSettlementFields,
  intersectPermissionModes,
  leadAgentSettingsSchema,
  MAX_DELEGATION_SUMMARY_BYTES,
  MAX_FANOUT_BATCH_PROJECTION_BYTES,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  parseSpecialistOutcomeTag,
  roleDelegationDeclineCodeSchema,
  roleDelegationSummarySchema,
  sessionLeadAgentSettingsSchema,
} from './roles.js'
import {
  clampCreatedSessionPermissionMode,
  clampCrossSessionPermissionMode,
  crossSessionTargetExceedsSourcePrivilege,
} from './session-control.js'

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

describe('Silent Lead Q&A summary compaction & on-demand full clarification contracts (R03)', () => {
  it('omits options on answered clarifications and compacts doneCriteria before starving clarification answer within 1,536 B', () => {
    const longQuestion =
      '我没有命令行，读不到四个构建的 trace。请指派能执行命令的角色把 trace 下载解压到 %TEMP%/handoff/master1224/triage-release-extra/<build>/ 后重派，或者确认是否先基于现有日志给初判并列出待下载清单？'
    const longAnswer =
      '不接受用替代证据定论：E2E 失败必须看实际 trace 才能区分产品回归与环境问题。请先不要下最终结论，现在直接结束本任务，把 15 个 case 的日志初判和精确的 trace 下载解压路径清单交回，我会安排有命令行的步骤先下载 trace 再重派给你核验。'
    const summary = buildBoundedDelegationSummary({
      id: uuid(),
      sessionId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      fanoutBatchId: uuid(),
      specialistRunId: uuid(),
      turnSequenceOrdinal: 1,
      targetRoleId: uuid(),
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      outcomeKind: 'partial',
      outcomeReason: '四个构建的 trace 尚未下载，本角色没有命令行；15 个 case 均未确认',
      goal: '看 trace 判断监控名单之外的 acme-master release 构建（hippo #360、speech #95、web-portal cno release #42、acme-e2e #188）',
      doneCriteria:
        '结合实际 Playwright trace 给出所有 15 个失败 case 的完整归因结论与证据路径，严禁仅靠控制台日志拍脑袋定性。'.repeat(
          2,
        ),
      clarification: {
        status: 'answered',
        question: longQuestion,
        options: [
          { label: '选项 A：先交回初判与待下载清单', recommended: true },
          { label: '选项 B：仅依据控制台摘要给结论' },
        ],
        answer: longAnswer,
        resolvedBy: 'lead',
      },
      createdAt: '2026-12-24T04:00:00.000Z',
      updatedAt: '2026-12-24T04:05:00.000Z',
    })

    expect(roleDelegationSummarySchema.parse(summary)).toEqual(summary)
    expect(utf8Bytes(summary)).toBeLessThanOrEqual(MAX_DELEGATION_SUMMARY_BYTES)
    expect(summary.clarification?.options).toBeUndefined()
    // Must not starve answer down to the legacy 48-byte (~14 CJK char) cutoff.
    expect(utf8Bytes(summary.clarification?.answer ?? '')).toBeGreaterThan(100)
    expect(utf8Bytes(summary.clarification?.question ?? '')).toBeGreaterThan(100)
  })

  it('validates includeResolved input and priorSpecialistRunIds output bounds on delegation-clarification scope', () => {
    const sessionId = uuid()
    const delegationId = uuid()
    expect(
      conversationGetInputSchema.parse({
        scope: 'delegation-clarification',
        sessionId,
        delegationId,
        includeResolved: true,
      }),
    ).toMatchObject({ includeResolved: true })

    const validPage = conversationPageSchema.parse({
      scope: 'delegation-clarification',
      sessionId,
      delegationId,
      clarification: {
        status: 'answered',
        question: 'Q',
        answer: 'A',
        resolvedBy: 'lead',
      },
      priorSpecialistRunIds: [uuid(), uuid()],
    })
    expect(validPage.scope).toBe('delegation-clarification')

    // Exceeding max 4 priorSpecialistRunIds must fail schema validation.
    expect(
      conversationPageSchema.safeParse({
        scope: 'delegation-clarification',
        sessionId,
        delegationId,
        clarification: null,
        priorSpecialistRunIds: [uuid(), uuid(), uuid(), uuid(), uuid()],
      }).success,
    ).toBe(false)
  })

  it('keeps emoji surrogate pairs, whitespace-only answers, and maximal co-occurring fields schema-valid and <= 1,536 B (F2)', () => {
    // 250 emojis = 500 UTF-16 units (> 400 max on delegationClarificationSchema.question)
    const emojiSummary = buildBoundedDelegationSummary({
      id: uuid(),
      sessionId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      turnSequenceOrdinal: 1,
      targetRoleId: uuid(),
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      goal: 'Check emoji',
      doneCriteria: 'Done',
      clarification: {
        status: 'answered',
        question: '😀'.repeat(250),
        answer: '   ',
        resolvedBy: 'lead',
      },
      createdAt: '2026-12-24T04:00:00.000Z',
      updatedAt: '2026-12-24T04:05:00.000Z',
    })
    expect(roleDelegationSummarySchema.parse(emojiSummary)).toEqual(emojiSummary)
    expect((emojiSummary.clarification?.question ?? '').length).toBeLessThanOrEqual(400)
    expect(emojiSummary.clarification?.answer).toBeUndefined()

    // Maximal co-occurring optional fields + 48 CJK display name + approvalPrompt + clarification
    const maxSummary = buildBoundedDelegationSummary({
      id: uuid(),
      sessionId: uuid(),
      parentRunId: uuid(),
      rootUserMessageId: uuid(),
      fanoutBatchId: uuid(),
      resumeFromDelegationId: uuid(),
      specialistRunId: uuid(),
      resumeLeadRunId: uuid(),
      turnSequenceOrdinal: 16,
      targetRoleId: uuid(),
      targetRoleSlug: 'specialist-maximum-slug-length-1',
      targetRoleDisplayName: '超长中文专家角色名称边界压力测试专用标签'.repeat(3).slice(0, 48),
      targetRoleRevision: 99,
      targetAgentId: 'claude',
      capability: 'write',
      turnWriteAccess: 'write',
      contextMode: 'clean_brief',
      status: 'awaiting_approval',
      outcomeKind: 'blocked',
      outcomeReason: '阻塞原因'.repeat(40),
      approvalPrompt: {
        promptId: uuid(),
        baseKind: 'limit_exceeded',
        unconfirmedPriorWrite: true,
        noGitUndo: true,
      },
      goal: '完整目标描述'.repeat(40),
      doneCriteria: '完整完成标准'.repeat(40),
      hasBrief: true,
      declineCode: 'background_effects_uncertain',
      declineReason: '拒绝原因'.repeat(40),
      resumeFailureCode: 'background_work_unconfirmed',
      resumeFailureReason: '恢复失败原因'.repeat(40),
      resumeFailedAt: '2026-12-24T04:05:00.000Z',
      repoModifiedPaths: ['a/b/c.ts'],
      repoModifiedCount: 12,
      clarification: {
        status: 'pending_user',
        question: '完整提问'.repeat(80),
        options: [
          { label: '选项一'.repeat(25), recommended: true },
          { label: '选项二'.repeat(25) },
          { label: '选项三'.repeat(25) },
          { label: '选项四'.repeat(25) },
        ],
        answer: '完整回答'.repeat(80),
        resolvedBy: 'lead',
      },
      createdAt: '2026-12-24T04:00:00.000Z',
      updatedAt: '2026-12-24T04:05:00.000Z',
    })
    expect(roleDelegationSummarySchema.parse(maxSummary)).toEqual(maxSummary)
    expect(utf8Bytes(maxSummary)).toBeLessThanOrEqual(MAX_DELEGATION_SUMMARY_BYTES)
  })

  it('Phase 1 (R01/R02): intersectPermissionModes, delegationPermissionMode & cross-session clamping satisfy 16-pair matrix and algebraic laws', () => {
    const modes = ['native', 'ask', 'auto', 'full'] as const
    const expectedSameDomain: Record<
      (typeof modes)[number],
      Record<(typeof modes)[number], (typeof modes)[number]>
    > = {
      native: { native: 'native', ask: 'ask', auto: 'ask', full: 'ask' },
      ask: { native: 'ask', ask: 'ask', auto: 'ask', full: 'ask' },
      auto: { native: 'ask', ask: 'ask', auto: 'auto', full: 'auto' },
      full: { native: 'ask', ask: 'ask', auto: 'auto', full: 'full' },
    }

    for (const a of modes) {
      expect(intersectPermissionModes(a, a)).toBe(a)
      expect(delegationPermissionMode(a, null)).toBe('ask')
      expect(delegationPermissionMode(a, undefined)).toBe('ask')
      for (const b of modes) {
        const ab = intersectPermissionModes(a, b)
        const ba = intersectPermissionModes(b, a)
        expect(ab).toBe(expectedSameDomain[a][b])
        expect(ba).toBe(ab)
        expect(delegationPermissionMode(a, b)).toBe(ab)

        // Same-domain cross-session (side chat <-> parent) preserves native x native -> native.
        expect(clampCrossSessionPermissionMode(a, b, { sameDomain: true })).toBe(ab)

        // Independent cross-session clamps native x native -> ask as well as ask <-> native -> ask.
        const expectedCross = a === 'native' && b === 'native' ? 'ask' : ab
        expect(clampCrossSessionPermissionMode(a, b)).toBe(expectedCross)
        expect(clampCreatedSessionPermissionMode(a, b, false)).toBe(expectedCross)
        expect(clampCreatedSessionPermissionMode(a, b, true)).toBe('ask')

        expect(
          crossSessionTargetExceedsSourcePrivilege({
            sourceMode: b,
            targetMode: a,
          }),
        ).toBe(expectedCross !== a)
        expect(
          crossSessionTargetExceedsSourcePrivilege({
            sourceMode: b,
            targetMode: a,
            sameDomain: true,
          }),
        ).toBe(ab !== a)

        // Associativity across all 64 triples
        for (const c of modes) {
          expect(intersectPermissionModes(intersectPermissionModes(a, b), c)).toBe(
            intersectPermissionModes(a, intersectPermissionModes(b, c)),
          )
        }
      }
    }
  })
})
