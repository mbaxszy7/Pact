import { describe, expect, it } from 'vitest'

import {
  delegationOutcomeCodeSchema,
  delegationResumeFailureCodeSchema,
  roleDelegationDeclineCodeSchema,
  runFailureKindSchema,
  type AgentRun,
  type FanoutMemberProjection,
  type RoleDelegationSummary,
} from '@pact/contracts'
import { createI18n } from '@pact/i18n'

import {
  DECLINE_CODE_KEYS,
  OUTCOME_CODE_KEYS,
  RESUME_FAILURE_CODE_KEYS,
  RUN_FAILURE_KIND_KEYS,
  localizeDeclineCode,
  localizeOutcomeCode,
  localizeResumeFailureCode,
  localizeRunFailureKind,
  matchDelegationSettlementForRun,
  resolveFanoutFooter,
  resolvePreStartDelegationReason,
  resolveSpecialistOutcomePresentation,
  selectFanoutRetryTarget,
} from './delegation-outcome-presentation'

const RAW_ENUM_RE = /^[a-z0-9_:-]+$/u

describe('delegation-outcome-presentation (M6 exhaustive bilingual catalog & 6-priority footer)', () => {
  it.each(['en', 'zh-Hans'] as const)(
    'maps every RoleDelegationDeclineCode (53), RunFailureKind (14), DelegationResumeFailureCode (8), and DelegationOutcomeCode (1) to human-readable %s copy',
    (locale) => {
      const { t } = createI18n(locale)

      expect(Object.keys(DECLINE_CODE_KEYS)).toHaveLength(
        roleDelegationDeclineCodeSchema.options.length,
      )
      for (const code of roleDelegationDeclineCodeSchema.options) {
        const text = localizeDeclineCode(code, t).trim()
        expect(text.length, `${locale} declineCode ${code}`).toBeGreaterThan(2)
        expect(RAW_ENUM_RE.test(text), `${locale} declineCode ${code} raw enum`).toBe(false)
      }

      expect(Object.keys(RUN_FAILURE_KIND_KEYS)).toHaveLength(runFailureKindSchema.options.length)
      for (const kind of runFailureKindSchema.options) {
        const text = localizeRunFailureKind(kind, t).trim()
        expect(text.length, `${locale} failureKind ${kind}`).toBeGreaterThan(2)
        expect(RAW_ENUM_RE.test(text), `${locale} failureKind ${kind} raw enum`).toBe(false)
      }

      expect(Object.keys(RESUME_FAILURE_CODE_KEYS)).toHaveLength(
        delegationResumeFailureCodeSchema.options.length,
      )
      for (const code of delegationResumeFailureCodeSchema.options) {
        const text = localizeResumeFailureCode(code, t).trim()
        expect(text.length, `${locale} resumeFailureCode ${code}`).toBeGreaterThan(2)
        expect(RAW_ENUM_RE.test(text), `${locale} resumeFailureCode ${code} raw enum`).toBe(false)
      }

      expect(Object.keys(OUTCOME_CODE_KEYS)).toHaveLength(
        delegationOutcomeCodeSchema.options.length,
      )
      for (const code of delegationOutcomeCodeSchema.options) {
        const text = localizeOutcomeCode(code, t).trim()
        expect(text.length, `${locale} outcomeCode ${code}`).toBeGreaterThan(2)
        expect(RAW_ENUM_RE.test(text), `${locale} outcomeCode ${code} raw enum`).toBe(false)
      }
    },
  )

  it.each(['en', 'zh-Hans'] as const)(
    'returns non-duplicate historical fallbacks when outcomeReason is null/absent in %s',
    (locale) => {
      const { t } = createI18n(locale)
      const partialMember: FanoutMemberProjection = {
        delegationId: '11111111-1111-4111-8111-111111111111',
        ordinal: 1,
        roleSlug: 'triage',
        agentId: 'claude',
        status: 'completed',
        outcomeKind: 'partial',
        canSkip: false,
      }
      const partial = resolveSpecialistOutcomePresentation({ member: partialMember }, t)
      expect(partial.state).toBe('partial')
      expect(partial.tone).toBe('warning')
      expect(partial.isAbnormalTerminal).toBe(true)
      expect(partial.reasonText).toBeTruthy()
      expect(partial.reasonText).not.toBe(partial.badgeLabel)

      const blockedMember: FanoutMemberProjection = {
        ...partialMember,
        outcomeKind: 'blocked',
      }
      const blocked = resolveSpecialistOutcomePresentation({ member: blockedMember }, t)
      expect(blocked.state).toBe('blocked')
      expect(blocked.tone).toBe('warning')
      expect(blocked.reasonText).toBeTruthy()
      expect(blocked.reasonText).not.toBe(blocked.badgeLabel)
    },
  )

  it('separates localized code headline from untrusted raw diagnostic detail on failed runs and pre-start rows', () => {
    const { t } = createI18n('en')
    const delegation: RoleDelegationSummary = {
      id: '11111111-1111-4111-8111-111111111112',
      sessionId: '11111111-1111-4111-8111-111111111113',
      rootUserMessageId: '11111111-1111-4111-8111-111111111114',
      parentRunId: '11111111-1111-4111-8111-111111111115',
      turnSequenceOrdinal: 1,
      targetRoleId: 'security-role',
      targetRoleSlug: 'security',
      targetRoleDisplayName: 'Security',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Check sandbox permissions',
      doneCriteria: 'Report findings',
      status: 'failed',
      declineCode: 'quota_or_rate_limit',
      declineReason: 'HTTP 429 rate_limit_exceeded on gateway',
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:05.000Z',
    }
    const run: AgentRun = {
      id: '11111111-1111-4111-8111-111111111116',
      sessionId: delegation.sessionId,
      userMessageId: delegation.rootUserMessageId,
      agentId: 'codex',
      status: 'failed',
      failureKind: 'quota_or_rate_limit',
      failureMessage: 'HTTP 429 rate_limit_exceeded on gateway',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      contextMode: 'clean_brief',
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:05.000Z',
    }

    const pres = resolveSpecialistOutcomePresentation({ run, delegation }, t)
    expect(pres.state).toBe('failed')
    expect(pres.tone).toBe('danger')
    expect(pres.reasonText).toBe('Agent usage limit or rate limit reached.')
    expect(pres.diagnosticDetail).toBe('HTTP 429 rate_limit_exceeded on gateway')

    const preStart = resolvePreStartDelegationReason(delegation, t)
    expect(preStart.reasonText).toBe('Agent usage limit or rate limit reached.')
    expect(preStart.diagnosticDetail).toBe('HTTP 429 rate_limit_exceeded on gateway')

    // Raw enum string in declineReason must NOT leak as diagnosticDetail.
    const rawEnumOnly = resolvePreStartDelegationReason(
      { ...delegation, declineReason: 'quota_or_rate_limit' },
      t,
    )
    expect(rawEnumOnly.reasonText).toBe('Agent usage limit or rate limit reached.')
    expect(rawEnumOnly.diagnosticDetail).toBeUndefined()
  })

  it('enforces all 6 priorities of resolveFanoutFooter cleanly in en and zh-Hans', () => {
    const en = createI18n('en').t
    const zh = createI18n('zh-Hans').t

    // Priority 1: All settled -> hidden (null), even if triage or acceptedCount present.
    expect(
      resolveFanoutFooter(
        {
          totalCount: 4,
          settledCount: 4,
          nonDoneSettledCount: 1,
          acceptedCount: 4,
          incrementalTriage: { phase: 'waiting', arrivedCount: 4, totalCount: 4, summary: 'Done' },
        },
        en,
      ),
    ).toBeNull()

    // Priority 2: Confirmed acceptedCount > 0 with remaining unsettled members wins over triage.
    const p2En = resolveFanoutFooter(
      {
        totalCount: 5,
        settledCount: 1,
        nonDoneSettledCount: 0,
        acceptedCount: 1,
        incrementalTriage: { phase: 'analyzing', arrivedCount: 1, totalCount: 5 },
      },
      en,
    )
    expect(p2En).toEqual({
      kind: 'early_delivered',
      tone: 'info',
      pulse: false,
      text: 'Sent 1/5 results to Lead. 4 still running.',
    })
    const p2Zh = resolveFanoutFooter(
      {
        totalCount: 5,
        settledCount: 1,
        nonDoneSettledCount: 0,
        acceptedCount: 1,
      },
      zh,
    )
    expect(p2Zh?.text).toBe('已将 1/5 项结果交给主 Agent，其余 4 项仍在进行')

    // deliveryUncertain with acceptedCount: 0 MUST NOT claim confirmed early delivery.
    const uncertain = resolveFanoutFooter(
      {
        totalCount: 4,
        settledCount: 1,
        nonDoneSettledCount: 0,
        acceptedCount: 0,
        deliveryUncertain: true,
      },
      en,
    )
    expect(uncertain?.kind).toBe('aggregate')
    expect(uncertain?.text).toBe('Some tasks have finished (1/4). 3 still running.')

    // Priority 3: analyzing
    const p3 = resolveFanoutFooter(
      {
        totalCount: 4,
        settledCount: 1,
        nonDoneSettledCount: 0,
        incrementalTriage: { phase: 'analyzing', arrivedCount: 1, totalCount: 4 },
      },
      en,
    )
    expect(p3).toMatchObject({ kind: 'analyzing', tone: 'info', pulse: true })

    // Priority 4: escalated
    const p4 = resolveFanoutFooter(
      {
        totalCount: 4,
        settledCount: 2,
        nonDoneSettledCount: 1,
        incrementalTriage: {
          phase: 'escalated',
          arrivedCount: 2,
          totalCount: 4,
          summary: 'Critical auth bypass',
        },
      },
      en,
    )
    expect(p4).toEqual({
      kind: 'escalated',
      tone: 'info',
      pulse: false,
      text: 'Early finding (2/4) — Critical auth bypass',
    })

    // Priority 5: fresh waiting ONLY when settledCount === arrivedCount
    const p5 = resolveFanoutFooter(
      {
        totalCount: 4,
        settledCount: 2,
        nonDoneSettledCount: 0,
        incrementalTriage: {
          phase: 'waiting',
          arrivedCount: 2,
          totalCount: 4,
          summary: 'First two checks clean',
        },
      },
      en,
    )
    expect(p5).toEqual({
      kind: 'waiting',
      tone: 'neutral',
      pulse: false,
      text: 'Reviewed 2/4 — First two checks clean',
    })

    // Stale/capped waiting (settledCount 3 > arrivedCount 2) MUST fall through to Priority 6 aggregate!
    const p6Attention = resolveFanoutFooter(
      {
        totalCount: 4,
        settledCount: 3,
        nonDoneSettledCount: 1,
        incrementalTriage: {
          phase: 'waiting',
          arrivedCount: 2,
          totalCount: 4,
          summary: 'Stale waiting summary',
        },
      },
      en,
    )
    expect(p6Attention).toEqual({
      kind: 'aggregate',
      tone: 'neutral',
      pulse: false,
      text: '3/4 finished (1 need attention); 1 still running.',
    })
    const p6AttentionZh = resolveFanoutFooter(
      {
        totalCount: 4,
        settledCount: 3,
        nonDoneSettledCount: 1,
      },
      zh,
    )
    expect(p6AttentionZh?.text).toBe('已结束 3/4 项（含 1 项需关注），其余 1 项仍在进行')

    // Zero settled and no triage -> null
    expect(
      resolveFanoutFooter({ totalCount: 4, settledCount: 0, nonDoneSettledCount: 0 }, en),
    ).toBeNull()
  })

  it('preserves valid single-word model outcomeReason while rejecting cross-run settlement reuse and prioritizing batch-hold retry targets', () => {
    const en = createI18n('en').t
    const zh = createI18n('zh-Hans').t
    const now = '2026-12-21T00:00:00.000Z'

    // 1. Single-word model-authored outcomeReason (timeout/offline/missing) must NOT be discarded by RAW_ENUM_TOKEN_RE.
    for (const word of ['timeout', 'offline', 'missing']) {
      const partial = resolveSpecialistOutcomePresentation(
        {
          member: {
            delegationId: '00000000-0000-4000-8000-000000000031',
            ordinal: 1,
            roleSlug: 'audit',
            agentId: 'codex',
            status: 'completed',
            outcomeKind: 'partial',
            outcomeReason: word,
            canSkip: false,
          },
        },
        zh,
      )
      expect(partial.state).toBe('partial')
      expect(partial.reasonText).toBe(word)
    }

    // 2. matchDelegationSettlementForRun rejects reusing R2's failure/partial settlement on historical R1.
    const r1 = '00000000-0000-4000-8000-000000000041'
    const r2 = '00000000-0000-4000-8000-000000000042'
    const delR2: RoleDelegationSummary = {
      id: '00000000-0000-4000-8000-000000000043',
      sessionId: '00000000-0000-4000-8000-000000000044',
      rootUserMessageId: '00000000-0000-4000-8000-000000000045',
      parentRunId: '00000000-0000-4000-8000-000000000046',
      turnSequenceOrdinal: 1,
      targetRoleId: 'role-audit',
      targetRoleSlug: 'audit',
      targetRoleDisplayName: 'Audit',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Inspect auth',
      doneCriteria: 'Report',
      status: 'failed',
      declineCode: 'agent_process_crash',
      specialistRunId: r2,
      createdAt: now,
      updatedAt: now,
    }
    expect(matchDelegationSettlementForRun(r1, delR2)).toBeUndefined()
    expect(
      matchDelegationSettlementForRun(r1, { ...delR2, specialistRunId: undefined }),
    ).toBeUndefined()
    expect(matchDelegationSettlementForRun(r2, delR2)).toBe(delR2)

    // 3. selectFanoutRetryTarget skips cleared/blocked members, prioritizes holdsFanoutBatch, and works on member-only entries.
    const ordinaryId = '00000000-0000-4000-8000-000000000051'
    const holdId = '00000000-0000-4000-8000-000000000052'
    const clearedId = '00000000-0000-4000-8000-000000000053'
    const target = selectFanoutRetryTarget([
      {
        delegation: {
          ...delR2,
          id: clearedId,
          status: 'completed',
          resumeFailedAt: now,
          resumeLeadRunId: null,
          resumeFailureCode: 'dispatch_not_started',
        },
        member: {
          delegationId: clearedId,
          ordinal: 1,
          roleSlug: 'cleared',
          agentId: 'claude',
          status: 'completed',
          resumeFailedAt: null,
          canSkip: false,
        },
      },
      {
        delegation: {
          ...delR2,
          id: ordinaryId,
          status: 'completed',
          resumeFailedAt: now,
          resumeLeadRunId: null,
          resumeFailureCode: 'dispatch_not_started',
        },
        member: {
          delegationId: ordinaryId,
          ordinal: 2,
          roleSlug: 'early',
          agentId: 'claude',
          status: 'completed',
          resumeFailedAt: now,
          resumeFailureCode: 'dispatch_not_started',
          retryBlockedByBatch: true,
          canSkip: false,
        },
      },
      {
        member: {
          delegationId: holdId,
          ordinal: 3,
          roleSlug: 'hold',
          agentId: 'codex',
          status: 'failed',
          terminationReason: 'specialist_tail_unavailable',
          resumeFailedAt: now,
          resumeFailureCode: 'workspace_record_failed',
          canSkip: false,
        },
      },
    ])
    expect(target?.id).toBe(holdId)
    expect(en('conversation.delegation.resume_reason_workspace_record')).toBeTruthy()
  })

  it('decouples pre-start DECLINE_CODE_KEYS from Lead auto-resume copy while preserving RESUME_FAILURE_CODE_KEYS (04b02c02 R05)', () => {
    const decoupledCodes = [
      'workspace_record_failed',
      'background_work_active',
      'background_work_unconfirmed',
      'native_recovery_required',
      'loop_breaker_paused',
    ] as const
    const en = createI18n('en').t
    const zh = createI18n('zh-Hans').t

    for (const code of decoupledCodes) {
      expect(DECLINE_CODE_KEYS[code]).not.toContain('resume_reason_')
      expect(RESUME_FAILURE_CODE_KEYS[code]).toContain('resume_reason_')

      const enDecline = localizeDeclineCode(code, en)
      const zhDecline = localizeDeclineCode(code, zh)
      expect(enDecline).not.toMatch(/Lead resumption|resuming Lead|Retry once it finishes/i)
      expect(zhDecline).not.toMatch(/主 Agent 自动续跑|重试继续主 Agent|完成后可重试继续/)

      // Resume banner copy remains intact and distinct from pre-start decline copy.
      const enResume = localizeResumeFailureCode(code, en)
      const zhResume = localizeResumeFailureCode(code, zh)
      expect(enResume).not.toBe(enDecline)
      expect(zhResume).not.toBe(zhDecline)
    }
  })
})
