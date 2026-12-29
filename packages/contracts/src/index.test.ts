import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { diagnosticEventSchema } from './diagnostics.js'
import {
  admitCollaborationReviewInput,
  advanceCollaboration,
  agentModelOptionSchema,
  appErrorSchema,
  appearanceSettingsUpdateSchema,
  appearanceSnapshotSchema,
  appInfoSchema,
  collaborationReviewObservationSchema,
  rpcResultSchema,
  buildBoundedDelegationSummary,
  buildBoundedFanoutBatchProjection,
  buildDelegateRoleToolDescription,
  buildLeadCompactRosterPrompt,
  BUILTIN_ADVISOR_ROLE_ID,
  classifyCollaborationNotice,
  classifySpecialistOutcome,
  collaborationOpenPlanPublishAllowed,
  collaborationPlanMode,
  collaborationReceivedMetadataSchema,
  collaborationSessionSchema,
  collaborationTaskSchema,
  conversationPageSchema,
  conversationSendInputSchema,
  crossSessionTargetExceedsSourcePrivilege,
  decodeDelegationResumeFailure,
  delegateRoleInputSchema,
  delegateRoleResultSchema,
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  defaultSessionSettingsGetInputSchema,
  deriveRolePersistence,
  fanoutBatchProjectionSchema,
  fitsLeadCompactRosterBudget,
  isConfirmedUnstartedRunFields,
  isEffectiveFullDelegationPermission,
  LEAD_ROLE_ID,
  localTelemetryReasonCodeSchema,
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  RESERVED_INTERACTIVE_OPERATIONS,
  nativeAttentionCursorSchema,
  MAX_COMPACT_ROSTER_BYTES,
  MAX_DELEGATION_BRIEF_BYTES,
  MAX_DELEGATION_SUMMARY_BYTES,
  MAX_FANOUT_BATCH_PROJECTION_BYTES,
  MAX_PARALLEL_READ_ONLY_FANOUT,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  measureLeadCompactRosterBytes,
  parseLeadClarificationTag,
  parseSpecialistNeedsLeadTag,
  parseSpecialistOutcomeTag,
  pendingNativeInteractionSchema,
  requestedAgentsInputSchema,
  resolveRoleExecutionPolicy,
  roleDelegationDeclineCodeSchema,
  supersededDelegationsSchema,
  allowedDecisionsForApprovalPrompt,
  roleDelegationApprovalPromptSchema,
  roleDelegationRespondInputSchema,
  roleDelegationSummarySchema,
  USER_SKIPPED_QUEUED_REASON,
  runtimePreparationSchema,
  runtimeHealthSchema,
  serializeCompactRoster,
  sessionCreationPrepareInputSchema,
  sessionSettingsInputSchema,
  projectAssistantDisplay,
  projectAssistantDisplayText,
  utf8ByteLength,
  IPC_TRAFFIC_UNIT,
  ipcTrafficSchema,
  monacoIpcObservationSchema,
  nativeMemoryDiagnosticsSchema,
  utilityRequestSchema,
  WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES,
  workspaceArchiveTaskSchema,
} from './index.js'

const uuid = (index: number): string =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`

it('keeps delegation decline codes separate from outcomes and bounds trusted cancellation facts', () => {
  for (const code of roleDelegationDeclineCodeSchema.options) {
    expect(localTelemetryReasonCodeSchema.parse(code)).toBe(code)
  }
  expect(roleDelegationDeclineCodeSchema.safeParse('brief_conflict').success).toBe(false)
  expect(roleDelegationDeclineCodeSchema.safeParse('diagnostic detail').success).toBe(false)
  const fact = {
    roleSlug: 'frontend',
    status: 'cancelled',
    reason: 'superseded_by_user_input',
    started: false,
  }
  expect(supersededDelegationsSchema.parse([fact])).toEqual([fact])
  expect(supersededDelegationsSchema.safeParse([{ ...fact, started: true }]).success).toBe(false)
  expect(supersededDelegationsSchema.safeParse([{ ...fact, detail: 'raw output' }]).success).toBe(
    false,
  )
  expect(
    supersededDelegationsSchema.safeParse(Array.from({ length: 5 }, () => ({ ...fact }))).success,
  ).toBe(false)
})

it('accepts the native effects reason for a live background handoff', () => {
  expect(localTelemetryReasonCodeSchema.parse('background_handed_off')).toBe(
    'background_handed_off',
  )
})

it('allows only bounded send conflict codes in diagnostics', () => {
  const event = { operation: 'send', phase: 'blocked', code: 'CONFLICT' }
  expect(
    diagnosticEventSchema.safeParse({ ...event, conflictReason: 'pending_delegation' }).success,
  ).toBe(true)
  expect(
    diagnosticEventSchema.safeParse({ ...event, conflictReason: 'untrusted message text' }).success,
  ).toBe(false)
})

describe('assistant protocol display', () => {
  const prefix = '  🧭  First line\n\t**证据** here'
  const blocked = '<pact_outcome status="blocked"/>'
  const question = '<pact_needs_lead>{"question":"Which scope?"}</pact_needs_lead>'
  const phases = ['streaming', 'complete', 'incomplete', 'preview'] as const

  it.each([
    ['<pact_outcome status="done">completed</pact_outcome>', 'paired_tag'],
    ['`<pact_outcome status="blocked"/>`', 'markdown_wrapped'],
    ['```xml\n<pact_outcome status="done"/>\n```', 'markdown_wrapped'],
    ['<pact_outcome status="failed" reason="a -> b"/>', 'invalid_status'],
    ['<pact_outcome status="failed" reason="x = y"/>', 'invalid_status'],
    ['<pact_outcome status="blocked" extra="x"/>', 'extra_attribute'],
    ['<pact_outcome status="done">', 'incomplete_tail'],
    ['<pact_outcome status="done">body', 'incomplete_tail'],
    ['<pact_outcome status="do', 'incomplete_tail'],
    ['<pact_outcome status="blocked" reason="a -> b', 'incomplete_tail'],
  ])('hides %s consistently without accepting it as an outcome', (suffix, form) => {
    const text = prefix + '\n' + suffix + '\n '
    for (const phase of phases) {
      expect(projectAssistantDisplay(text, { phase, audience: 'delegated' })).toEqual({
        text: prefix,
        stripped: true,
        anomaly: { tag: 'outcome', form, strictAccepted: false },
      })
    }
    expect(parseSpecialistOutcomeTag(text)).toBeUndefined()
    expect(classifySpecialistOutcome({ tailText: text })).toEqual({ outcomeKind: 'done' })
  })

  it('accepts the writer conflict code only from a strict terminal blocked tag', () => {
    const tag = '<pact_outcome status="blocked" reason="brief_conflict"/>'
    const tailText = 'Conflicting requirements.\n' + tag
    expect(parseSpecialistOutcomeTag(tailText)).toEqual({
      status: 'blocked',
      outcomeCode: 'brief_conflict',
    })
    expect(classifySpecialistOutcome({ tailText })).toEqual({
      outcomeKind: 'blocked',
      outcomeCode: 'brief_conflict',
    })
    expect(projectAssistantDisplayText(tailText)).toBe('Conflicting requirements.')
    const prose = 'Example\n```ts\nconst answer = 42\n```'
    expect(projectAssistantDisplayText(prose + '\n' + tag)).toBe(prose)
    const longProse = 'Details. '.repeat(40) + prose
    expect(projectAssistantDisplayText(longProse + '\n<pact_outcome status="done"/>')).toBe(
      longProse,
    )
    expect(projectAssistantDisplayText('Answer\n```xml\n' + tag)).toBe('Answer')
    for (const example of [
      'brief_conflict',
      tag + ' in prose',
      tag.replace('blocked', 'partial'),
      tag.replace(' reason', 'reason'),
      tag.replace('brief_conflict', 'brief_conflict?'),
      tag.replace('/>', ' extra="x"/>'),
      tag.replace('/>', ' reason="brief_conflict"/>'),
      tag.slice(0, -1),
    ]) {
      expect(classifySpecialistOutcome({ tailText: example }).outcomeCode).toBeUndefined()
    }
  })

  it('preserves ordinary prose, quoted examples and all visible prefix offsets', () => {
    for (const phase of phases) {
      for (const prose of [
        'the <pact_outcome> tag is optional.',
        'Without the <pact_outcome tag, Pact defaults to done.',
        'The <pact_outcome attribute syntax is documented here',
        'Example: ' + blocked + ' followed by more text.',
      ])
        expect(projectAssistantDisplay(prose, { phase })).toEqual({ text: prose, stripped: false })
      const text = prefix + '\n' + question + '\n' + blocked
      const projected = projectAssistantDisplay(text, { phase, audience: 'delegated' })
      expect(projected).toEqual({ text: prefix, stripped: true })
      expect(projected.text.indexOf('证据')).toBe(text.indexOf('证据'))
    }
    expect(projectAssistantDisplayText(prefix + '\n<pact_', { phase: 'streaming' })).toBe(prefix)
    expect(projectAssistantDisplayText(prefix + '\n<pact_')).toBe(prefix + '\n<pact_')
  })

  it('limits suffix recognition to 8192 UTF-16 units and identifies duplicates and leaks', () => {
    const within = blocked.padEnd(8192)
    expect(projectAssistantDisplayText(prefix + within)).toBe(prefix)
    expect(projectAssistantDisplayText(prefix + within + ' ')).toBe(prefix + within + ' ')
    expect(
      projectAssistantDisplay(blocked + '\n' + blocked, { audience: 'delegated' }).anomaly,
    ).toEqual({ tag: 'outcome', form: 'duplicate_tag', strictAccepted: true })
    for (const audience of ['direct', 'lead'] as const)
      expect(projectAssistantDisplay(blocked, { audience }).anomaly).toEqual({
        tag: 'outcome',
        form: 'unexpected_audience',
        strictAccepted: true,
      })
  })

  it('hides truncated questions and malformed payloads without driving clarification', () => {
    for (const phase of phases) {
      expect(
        projectAssistantDisplay(prefix + '\n<pact_needs_lead>{"question":"Which', { phase }),
      ).toEqual({
        text: prefix,
        stripped: true,
        anomaly: { tag: 'needs_lead', form: 'incomplete_tail', strictAccepted: false },
      })
    }
    for (const tag of ['needs_lead', 'needs_user', 'lead_clarification']) {
      const text = prefix + '\n<pact_' + tag + '>{}</pact_' + tag + '>'
      expect(projectAssistantDisplay(text)).toEqual({
        text: prefix,
        stripped: true,
        anomaly: { tag, form: 'invalid_payload', strictAccepted: false },
      })
      expect(parseSpecialistNeedsLeadTag(text)).toBeUndefined()
      expect(parseLeadClarificationTag(text)).toBeUndefined()
    }
    expect(parseSpecialistNeedsLeadTag(question + '\n' + blocked)).toEqual({
      question: 'Which scope?',
    })
    expect(
      parseLeadClarificationTag('<pact_lead_clarification>Only A</pact_lead_clarification>'),
    ).toEqual({ kind: 'answer', answer: 'Only A' })
  })
})

describe('foundation contracts', () => {
  it('preserves a bounded shutdown epoch deadline while accepting legacy requests without one', () => {
    const legacy = { type: 'runtime.shutdown.request', requestId: uuid(1) }
    expect(utilityRequestSchema.parse(legacy)).toEqual(legacy)
    const request = { ...legacy, flushDeadlineAt: 1_794_268_804_000 }
    expect(utilityRequestSchema.parse(request)).toEqual(request)
  })
  it.each([0, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, '4000'])(
    'rejects invalid shutdown deadline %s at the process boundary',
    (flushDeadlineAt) => {
      expect(
        utilityRequestSchema.safeParse({
          type: 'runtime.shutdown.request',
          requestId: uuid(1),
          flushDeadlineAt,
        }).success,
      ).toBe(false)
    },
  )
  it('requires truthful, bounded Native reservation scalars and accepts explicit unknown counts', () => {
    const observed = {
      unit: 'native-working-reservations-v1',
      observationsComplete: true,
      chargedBytes: 50,
      reservationItems: 1,
      highWaterBytes: 100,
      highWaterItems: 2,
      acquiredBytes: 150,
      releasedBytes: 100,
      acquiredItems: 3,
      releasedItems: 2,
    }
    expect(nativeMemoryDiagnosticsSchema.safeParse(observed).success).toBe(true)
    expect(
      nativeMemoryDiagnosticsSchema.safeParse({
        ...observed,
        observationsComplete: false,
        acquiredBytes: null,
      }).success,
    ).toBe(true)
    for (const invalid of [
      { ...observed, unit: 'node-active-resources' },
      { ...observed, paths: ['/private/source'] },
      { ...observed, model: 'private-model' },
      { ...observed, body: 'private-body' },
      { ...observed, chargedBytes: -1 },
      { ...observed, chargedBytes: 512 * 1024 * 1024 + 1 },
      { ...observed, acquiredBytes: 149 },
      { ...observed, releasedItems: 3 },
      { ...observed, highWaterBytes: 49 },
      { ...observed, highWaterItems: 0 },
      { ...observed, highWaterBytes: 151 },
      { ...observed, highWaterItems: 4 },
      { ...observed, acquiredItems: Number.MAX_SAFE_INTEGER + 1 },
      { ...observed, reservationItems: 0.5 },
      { ...observed, acquiredBytes: null },
      { ...observed, observationsComplete: false },
      { ...observed, observationsComplete: false, acquiredItems: null, acquiredBytes: 149 },
    ])
      expect(nativeMemoryDiagnosticsSchema.safeParse(invalid).success).toBe(false)
  })
  it('rejects missing and older Monaco measurement units before counting traffic', () => {
    const observation = {
      type: 'message',
      unit: IPC_TRAFFIC_UNIT,
      category: 'renderer-monaco.request',
      measurement: { complete: true, jsonBytes: 38, binaryBytes: 0, totalBytes: 38 },
    }
    expect(monacoIpcObservationSchema.safeParse(observation).success).toBe(true)
    expect(monacoIpcObservationSchema.safeParse({ ...observation, unit: undefined }).success).toBe(
      false,
    )
    expect(
      monacoIpcObservationSchema.safeParse({
        ...observation,
        unit: 'json-utf8-null-binary-skeleton-plus-visible-binary-bytes',
      }).success,
    ).toBe(false)
    expect(monacoIpcObservationSchema.safeParse({ type: 'created' }).success).toBe(false)
  })
  it('keeps optional IPC health backward compatible and rejects fabricated full coverage', () => {
    const health = {
      status: 'ready',
      database: 'ready',
      pid: 100,
      checkedAt: new Date().toISOString(),
    }
    expect(runtimeHealthSchema.safeParse(health).success).toBe(true)
    const observation = {
      schemaVersion: 1,
      unit: IPC_TRAFFIC_UNIT,
      complete: false,
      owners: [],
      uncovered: ['main-directory-worker'],
    }
    expect(runtimeHealthSchema.safeParse({ ...health, ipcTraffic: observation }).success).toBe(true)
    expect(ipcTrafficSchema.safeParse({ ...observation, complete: true }).success).toBe(false)
    expect(
      ipcTrafficSchema.safeParse({
        ...observation,
        unit: 'json-utf8-null-binary-skeleton-plus-visible-binary-bytes',
      }).success,
    ).toBe(false)
    expect(
      ipcTrafficSchema.safeParse({ ...observation, unit: 'electron-wire-bytes' }).success,
    ).toBe(false)
    expect(
      ipcTrafficSchema.safeParse({ ...observation, payload: 'never-export-business-facts' })
        .success,
    ).toBe(false)
  })
  it('preserves native aliases with optional exact wire identity and accepts old catalogs', () => {
    const old = { id: 'haiku', displayName: 'Haiku', supportedEfforts: ['low', 'high'] }
    expect(agentModelOptionSchema.parse(old)).toEqual(old)
    expect(agentModelOptionSchema.parse({ ...old, resolvedModel: 'configured-wire[1m]' })).toEqual({
      ...old,
      resolvedModel: 'configured-wire[1m]',
    })
    expect(agentModelOptionSchema.safeParse({ ...old, resolvedModel: '' }).success).toBe(false)
    expect(
      agentModelOptionSchema.safeParse({ ...old, resolvedModel: 'x'.repeat(241) }).success,
    ).toBe(false)
  })
  it('admits only bounded, content-free first SQLite plan failures while accepting old snapshots', () => {
    const health = {
      status: 'ready',
      database: 'ready',
      pid: 100,
      checkedAt: new Date().toISOString(),
      performance: {
        eventLoopLagP95Ms: 0,
        eventLoopSamples: 0,
        activeResources: {},
        resourceHighWater: 0,
        resourceCapacityExceeded: false,
        sqlite: {
          operations: 65,
          transactions: 0,
          rowsReturned: 65,
          totalMs: 1,
          maxMs: 1,
          planOverflow: true,
          unsupportedOperations: false,
          queryPlans: [],
        },
      },
    }
    const failure = {
      reason: 'plan-capacity',
      sqlSha256: 'a'.repeat(64),
      sourceBytes: 18,
      operationIndex: 65,
      retainedPlans: 64,
      retainedPlanBytes: 16384,
      planRows: null,
    }
    const withFailure = (value: unknown) => ({
      ...health,
      performance: {
        ...health.performance,
        sqlite: { ...health.performance.sqlite, firstPlanFailure: value },
      },
    })
    expect(runtimeHealthSchema.safeParse(health).success).toBe(true)
    const nativeMemory = {
      unit: 'native-working-reservations-v1',
      observationsComplete: true,
      chargedBytes: 0,
      reservationItems: 0,
      highWaterBytes: 4096,
      highWaterItems: 1,
      acquiredBytes: 4096,
      releasedBytes: 4096,
      acquiredItems: 1,
      releasedItems: 1,
    }
    expect(
      runtimeHealthSchema.safeParse({
        ...health,
        performance: { ...health.performance, nativeMemory },
      }).success,
    ).toBe(true)
    expect(
      runtimeHealthSchema.safeParse({
        ...health,
        performance: {
          ...health.performance,
          nativeMemory: { ...nativeMemory, observationsComplete: false },
        },
      }).success,
    ).toBe(false)
    expect(runtimeHealthSchema.safeParse(withFailure(failure)).success).toBe(true)
    expect(
      runtimeHealthSchema.safeParse(
        withFailure({ ...failure, reason: 'statement-bytes', sourceBytes: 8193, sqlSha256: null }),
      ).success,
    ).toBe(true)
    expect(
      runtimeHealthSchema.safeParse(withFailure({ ...failure, reason: 'plan-rows', planRows: 131 }))
        .success,
    ).toBe(true)
    for (const invalid of [
      { ...failure, reason: 'raw-error' },
      { ...failure, source: 'SELECT private_business_content' },
      { ...failure, bindings: ['private_business_content'] },
      { ...failure, error: 'raw provider error' },
      { ...failure, sqlSha256: 'not-a-digest' },
      { ...failure, sqlSha256: null },
      { ...failure, sourceBytes: 8193 },
      { ...failure, reason: 'statement-bytes', sqlSha256: null },
      { ...failure, sourceBytes: Number.MAX_SAFE_INTEGER + 1 },
      { ...failure, operationIndex: 0 },
      { ...failure, operationIndex: Number.MAX_SAFE_INTEGER + 1 },
      { ...failure, retainedPlans: 65 },
      { ...failure, retainedPlanBytes: 16385 },
      { ...failure, planRows: -1 },
      { ...failure, planRows: 0x100000000 },
    ])
      expect(runtimeHealthSchema.safeParse(withFailure(invalid)).success).toBe(false)
  })
  it('accepts valid app metadata', () => {
    expect(
      appInfoSchema.parse({
        name: 'Pact',
        version: '0.0.0',
        platform: 'darwin',
        arch: 'arm64',
        packaged: false,
      }),
    ).toBeDefined()
  })

  it('restricts app metadata to supported desktop operating systems', () => {
    const metadata = { name: 'Pact', version: '0.1.0', arch: 'arm64', packaged: false }
    for (const platform of ['darwin', 'win32'])
      expect(appInfoSchema.safeParse({ ...metadata, platform }).success).toBe(true)
    for (const platform of ['freebsd', 'unsupported'])
      expect(appInfoSchema.safeParse({ ...metadata, platform }).success).toBe(false)
  })

  it('rejects an invalid runtime process id', () => {
    const result = runtimeHealthSchema.safeParse({
      status: 'ready',
      database: 'ready',
      pid: 0,
      checkedAt: new Date().toISOString(),
    })

    expect(result.success).toBe(false)
  })

  it('validates separate first-use readiness for both local agents', () => {
    expect(
      runtimePreparationSchema
        .parse({
          firstUse: true,
          agents: [
            {
              agentId: 'claude',
              state: 'authentication_required',
              executablePath: '/opt/claude',
              checkedAt: new Date().toISOString(),
            },
            {
              agentId: 'codex',
              state: 'ready',
              executablePath: '/opt/codex',
              version: 'codex-cli 1.0.0',
              checkedAt: new Date().toISOString(),
            },
          ],
        })
        .agents.map((agent) => agent.state),
    ).toEqual(['authentication_required', 'ready'])
  })

  it('requires revision-controlled appearance updates and preserves requested/effective separation', () => {
    expect(
      appearanceSettingsUpdateSchema.safeParse({ expectedRevision: 2, materialOpacity: 86 })
        .success,
    ).toBe(true)
    expect(
      appearanceSettingsUpdateSchema.safeParse({
        expectedRevision: 2,
        textSize: 'large',
        conversationWidth: 'wide',
      }).success,
    ).toBe(true)
    expect(
      appearanceSettingsUpdateSchema.safeParse({ expectedRevision: 2, textSize: 'huge' }).success,
    ).toBe(false)
    expect(appearanceSettingsUpdateSchema.safeParse({ expectedRevision: 2 }).success).toBe(false)
    expect(
      appearanceSettingsUpdateSchema.safeParse({ expectedRevision: 2, materialOpacity: 69 })
        .success,
    ).toBe(false)
    expect(
      appearanceSnapshotSchema.parse({
        requested: {
          theme: 'system',
          windowMaterial: 'translucent',
          materialOpacity: 70,
          textSize: 'large',
          conversationWidth: 'wide',
          revision: 3,
        },
        effective: {
          theme: 'dark',
          windowMaterial: 'solid',
          fallbackReason: 'native_material_not_supported',
          revision: 3,
        },
        projectionVersion: 4,
      }),
    ).toBeDefined()
  })

  it('accepts all frozen Comments beyond a projection page and rejects duplicate identities', () => {
    const input = {
      sessionId: uuid(1),
      clientMessageId: uuid(2),
      content: 'Review these Comments.',
      expectedCommentsRevision: 25,
      commentIds: Array.from({ length: 25 }, (_, index) => uuid(index + 3)),
      batchId: uuid(40),
      freezeDrafts: true,
    }

    expect(conversationSendInputSchema.parse(input).commentIds).toHaveLength(25)
    expect(
      conversationSendInputSchema.safeParse({
        ...input,
        commentIds: [...input.commentIds, input.commentIds[0]],
      }).success,
    ).toBe(false)
  })
})

import {
  AGENTS,
  PROVIDER_USAGE_SNAPSHOT_BYTES,
  RUNTIME_MINIMUM_VERSIONS,
  agentDisplayName,
  agentRunSchema,
  confirmedUnsentBoundarySchema,
  defaultSessionSettingsSchema,
  nativeBackgroundReportIdentitySchema,
  nativeForkBoundarySchema,
  nativeForkWitnessSchema,
  nativeInitializationWitnessSchema,
  otherAgent,
  pactSessionEntryPrimary,
  providerUsageExtraUsageSchema,
  providerUsageProviderSchema,
  providerUsageSnapshotSchema,
  runEffectiveExecutionSettingsSchema,
  sessionSettingsSchema,
  unsentBoundaryMatchesProvider,
} from './index.js'

describe('provider usage Extra Usage contracts', () => {
  const snapshot = {
    provider: 'claude',
    revision: 1,
    status: 'partial',
    fiveHour: null,
    sevenDay: null,
    checkedAt: '2026-12-15T12:00:00.000Z',
    cooldownUntil: null,
    identityConfirmed: true,
  }
  const extraUsage = {
    enabled: true,
    usedMinor: 5310,
    limitMinor: 10_000,
    usedPercent: 53,
    currency: 'USD',
    decimalPlaces: 2,
  }

  it.each([
    extraUsage,
    { ...extraUsage, currency: 'JPY', decimalPlaces: 0, usedMinor: 0, limitMinor: 1 },
    {
      ...extraUsage,
      decimalPlaces: 4,
      usedMinor: null,
      limitMinor: null,
      usedPercent: null,
      limitReached: true,
    },
  ])('accepts valid Extra Usage data for $currency with $decimalPlaces decimal places', (extra) => {
    expect(providerUsageExtraUsageSchema.parse(extra)).toStrictEqual(extra)
    const withExtra = { ...snapshot, extraUsage: extra }
    expect(providerUsageSnapshotSchema.parse(withExtra)).toStrictEqual(withExtra)
  })

  it.each([
    { currency: 'usd' },
    { currency: 'EURO' },
    { currency: 'US1' },
    { decimalPlaces: -1 },
    { decimalPlaces: 5 },
    { decimalPlaces: 1.5 },
    { usedMinor: -1 },
    { usedMinor: 1.5 },
    { usedMinor: 1_000_000_000_001 },
    { limitMinor: -1 },
    { limitMinor: 0 },
    { limitMinor: 1_000_000_000_001 },
    { usedPercent: -1 },
    { usedPercent: 101 },
    { limitReached: 'true' },
  ])('rejects invalid Extra Usage fields %j at both validation layers', (invalid) => {
    const extra = { ...extraUsage, ...invalid }
    expect(providerUsageExtraUsageSchema.safeParse(extra).success).toBe(false)
    expect(providerUsageSnapshotSchema.safeParse({ ...snapshot, extraUsage: extra }).success).toBe(
      false,
    )
  })

  it('accepts older snapshots with no extraUsage field', () => {
    expect(providerUsageSnapshotSchema.parse(snapshot)).toStrictEqual(snapshot)
  })

  it('enforces the snapshot byte limit on otherwise valid multibyte data', () => {
    const params = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const withParams = (value: string) => ({
      ...snapshot,
      extraUsage,
      messageParams: Object.fromEntries(params.map((key) => [key, value])),
    })
    const ascii = withParams('\u0000x'.repeat(128))
    const multibyte = withParams('\u0000界'.repeat(128))
    const serialized = JSON.stringify(multibyte)

    expect(providerUsageSnapshotSchema.safeParse(ascii).success).toBe(true)
    expect(serialized.length).toBeLessThanOrEqual(PROVIDER_USAGE_SNAPSHOT_BYTES)
    expect(new TextEncoder().encode(serialized).byteLength).toBeGreaterThan(
      PROVIDER_USAGE_SNAPSHOT_BYTES,
    )
    expect(providerUsageSnapshotSchema.safeParse(multibyte).error?.issues).toEqual([
      expect.objectContaining({ message: 'Provider usage snapshot exceeds its byte limit.' }),
    ])
  })
})

describe('Antigravity (agy) and 2-of-3 active pair contracts', () => {
  it('defines AGENTS, minimum versions, display labels, and 2-or-3 unique agent readiness', () => {
    expect(AGENTS).toEqual(['claude', 'codex', 'agy'])
    expect(RUNTIME_MINIMUM_VERSIONS).toEqual({
      claude: '2.1.358',
      codex: '0.180.0',
      agy: '1.6.4',
    })
    expect(agentDisplayName('agy')).toBe('Antigravity')
    expect(providerUsageProviderSchema.options).toEqual(['claude', 'codex', 'agy'])
    expect(
      nativeBackgroundReportIdentitySchema.safeParse({
        agentId: 'agy',
        runId: uuid(60),
        nativeSessionId: 'agy-1',
        nativeTurnId: 'turn-1',
        bindingGeneration: 1,
        executorId: 'exec-1',
        frameId: uuid(61),
        nativeMessageId: 'msg-1',
      }).success,
    ).toBe(true)

    const checkedAt = new Date().toISOString()
    const threeAgents = runtimePreparationSchema.parse({
      firstUse: false,
      agents: [
        { agentId: 'claude', state: 'ready', version: '2.1.358', checkedAt },
        { agentId: 'codex', state: 'ready', version: '0.180.0', checkedAt },
        {
          agentId: 'agy',
          state: 'ready',
          version: '1.6.4',
          agentInfoVersion: '1.0.0',
          acpVersion: '1',
          checkedAt,
        },
      ],
    })
    expect(threeAgents.agents).toHaveLength(3)
    expect(
      runtimePreparationSchema.safeParse({
        firstUse: false,
        agents: [threeAgents.agents[0], threeAgents.agents[0]],
      }).success,
    ).toBe(false)
  })

  it('supports unified Lead + Custom Roles including same-CLI, built-in @advisor invariants, and UTF-8 budgets', () => {
    for (const leadAgentId of AGENTS) {
      for (const advisorAgentId of AGENTS) {
        const parsedDefault = defaultSessionSettingsSchema.parse({
          lead: { agentId: leadAgentId, model: null, effort: null, speed: 'native' },
          roles: [
            defaultBuiltInAdvisorRole(advisorAgentId, {
              model: advisorAgentId === 'agy' ? 'gemini-3.1-pro' : null,
              effort: advisorAgentId === 'agy' ? 'high' : null,
            }),
          ],
        })
        expect(parsedDefault.lead.agentId).toBe(leadAgentId)
        expect(parsedDefault.roles[0]?.id).toBe(BUILTIN_ADVISOR_ROLE_ID)
        expect(parsedDefault.roles[0]?.agentId).toBe(advisorAgentId)

        const parsedSession = sessionSettingsSchema.parse({
          lead: {
            agentId: leadAgentId,
            model: null,
            effort: null,
            speed: 'native',
            permissionMode: 'ask',
          },
          roles: [
            defaultBuiltInSessionAdvisorRole(advisorAgentId),
            {
              id: uuid(401),
              slug: 'frontend',
              isBuiltin: false,
              displayName: 'Frontend Engineer',
              specialty: 'React components, Tailwind CSS, accessibility',
              capability: 'write',
              writeScope: ['apps/desktop/src/renderer/**'],
              agentId: leadAgentId,
              model: null,
              effort: null,
              speed: 'native',
              instructions: 'Keep UI minimal.',
              position: 1,
              definitionRevision: 1,
              retiredAt: null,
            },
          ],
        })
        expect(parsedSession.lead.permissionMode).toBe('ask')
        expect(parsedSession.roles).toHaveLength(2)
      }
    }

    // Built-in advisor cannot be removed, renamed, made writable, or retired.
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          {
            id: uuid(402),
            slug: 'security',
            isBuiltin: false,
            displayName: 'Security',
            specialty: 'Audit boundaries',
            capability: 'read_only',
            agentId: 'claude',
            model: null,
            effort: null,
            instructions: '',
            position: 0,
          },
        ],
      }).success,
    ).toBe(false)
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [{ ...defaultBuiltInAdvisorRole('claude'), capability: 'write' }],
      }).success,
    ).toBe(false)
    expect(
      sessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          { ...defaultBuiltInSessionAdvisorRole('claude'), retiredAt: '2026-01-01T00:00:00.000Z' },
        ],
      }).success,
    ).toBe(false)

    // Reserved slugs & UTF-8 budgets (16 KiB instructions, 4 KiB compact roster, <= 4 globs / 240 chars).
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: uuid(403),
            slug: 'lead',
            isBuiltin: false,
            displayName: 'Fake Lead',
            specialty: 'Reserved slug test',
            capability: 'read_only',
            agentId: 'claude',
            model: null,
            effort: null,
            instructions: '',
            position: 1,
          },
        ],
      }).success,
    ).toBe(false)
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude', {
            instructions: 'a'.repeat(MAX_ROLE_INSTRUCTIONS_BYTES + 1),
          }),
        ],
      }).success,
    ).toBe(false)

    // 32 verbose roles exceed 6 KiB compact roster budget and fail validation cleanly.
    const oversizedRoles = [
      defaultBuiltInAdvisorRole('claude'),
      ...Array.from({ length: 31 }, (_, idx) => ({
        id: uuid(500 + idx),
        slug: `specialist-${idx}`,
        isBuiltin: false,
        displayName: `Specialist Role Number ${idx}`,
        specialty: 'S'.repeat(115),
        capability: 'write' as const,
        writeScope: ['src/module-a/**', 'src/module-b/**'],
        agentId: 'claude' as const,
        model: null,
        effort: null,
        instructions: '',
        position: idx + 1,
      })),
    ]
    expect(
      new TextEncoder().encode(serializeCompactRoster(oversizedRoles)).byteLength,
    ).toBeGreaterThan(MAX_COMPACT_ROSTER_BYTES)
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: oversizedRoles,
      }).success,
    ).toBe(false)

    expect(() => otherAgent('agy')).toThrow(/explicit 2-member Agent pair/)
  })

  it('validates agy execution-settings boundaries, unsent proof matching, rebuild witness, and route candidates', () => {
    expect(
      runEffectiveExecutionSettingsSchema.safeParse({
        version: 1,
        provider: 'agy',
        model: 'gemini-3.1-pro',
        effort: { known: true, value: 'high' },
        speed: 'native',
        permissionMode: 'ask',
        configurationSha256: 'a'.repeat(64),
        provenance: 'agy_applied_settings',
      }).success,
    ).toBe(true)
    for (const unsupportedSpeed of ['standard', 'fast'] as const) {
      expect(
        runEffectiveExecutionSettingsSchema.safeParse({
          version: 1,
          provider: 'agy',
          model: 'gemini-3.1-pro',
          effort: { known: true, value: 'high' },
          speed: unsupportedSpeed,
          permissionMode: 'ask',
          configurationSha256: 'a'.repeat(64),
          provenance: 'agy_applied_settings',
        }).success,
      ).toBe(false)
    }
    expect(
      confirmedUnsentBoundarySchema.safeParse({
        kind: 'agy_root_frame_not_written',
        requestId: 'req-1',
      }).success,
    ).toBe(true)

    const boundaries = [
      ['codex', 'codex_root_frame_not_written', true],
      ['codex', 'claude_root_not_yielded', false],
      ['codex', 'agy_root_frame_not_written', false],
      ['claude', 'claude_root_not_yielded', true],
      ['claude', 'codex_root_frame_not_written', false],
      ['claude', 'agy_root_frame_not_written', false],
      ['agy', 'agy_root_frame_not_written', true],
      ['agy', 'codex_root_frame_not_written', false],
      ['agy', 'claude_root_not_yielded', false],
      ['agy', 'host_before_root_start', true],
    ] as const
    for (const [provider, boundary, expected] of boundaries) {
      expect(unsentBoundaryMatchesProvider(provider, boundary)).toBe(expected)
    }

    const validAgyRebuildWitness = {
      kind: 'agy_rebuild_v1' as const,
      nativeSessionId: '00000000-0000-4000-8000-000000000001',
      pbSha256: 'a'.repeat(64),
      pbBytes: 256,
      stepCount: 2 as const,
      sourceHash: 'b'.repeat(64),
      coldLoadVerifiedAt: '2026-11-19T12:00:00.000Z',
    }
    expect(nativeInitializationWitnessSchema.safeParse(validAgyRebuildWitness).success).toBe(true)
    expect(
      nativeInitializationWitnessSchema.safeParse({
        ...validAgyRebuildWitness,
        pbBytes: 0,
      }).success,
    ).toBe(false)
    for (const badStepCount of [0, 1, 3] as const) {
      expect(
        nativeInitializationWitnessSchema.safeParse({
          ...validAgyRebuildWitness,
          stepCount: badStepCount,
        }).success,
      ).toBe(false)
    }
    const { sourceHash: _missingSourceHash, ...withoutSourceHash } = validAgyRebuildWitness
    expect(nativeInitializationWitnessSchema.safeParse(withoutSourceHash).success).toBe(false)
    const { coldLoadVerifiedAt: _missingColdLoad, ...withoutColdLoad } = validAgyRebuildWitness
    expect(nativeInitializationWitnessSchema.safeParse(withoutColdLoad).success).toBe(false)

    const baseRun = {
      id: uuid(70),
      contextMode: 'incremental_handoff',
      sessionId: uuid(71),
      userMessageId: uuid(72),
      agentId: 'agy' as const,
      status: 'completed' as const,
      attemptCount: 1,
      settingsRevision: 1,
      model: 'gemini-3.1-pro',
      effort: 'high',
      createdAt: '2026-11-19T12:00:00.000Z',
      updatedAt: '2026-11-19T12:00:01.000Z',
    }
    expect(agentRunSchema.safeParse(baseRun).success).toBe(true)
    expect(
      agentRunSchema.safeParse({
        ...baseRun,
        handoffMessageCount: 2,
        handoffSourceAgents: ['claude', 'codex'],
      }).success,
    ).toBe(true)
    expect(
      agentRunSchema.safeParse({
        ...baseRun,
        handoffSourceAgents: [],
      }).success,
    ).toBe(false)
    expect(
      agentRunSchema.safeParse({
        ...baseRun,
        handoffSourceAgents: ['claude', 'codex', 'agy', 'claude'],
      }).success,
    ).toBe(false)

    const agyCut = {
      version: 'pact-agy-fork-cut-v1' as const,
      trajectoryId: 'traj-parent',
      executionId: 'exec-1',
      cutStepIdx: 4,
    }
    const baseBoundary = {
      nativeSessionId: 'sid-1',
      nativeCutId: 'exec-1',
      nativeTurnId: 'turn-1',
      bindingGeneration: 1,
      throughSequence: 2,
      deliveryCursor: 1,
      prefixHash: 'c'.repeat(64),
      prefixRecords: 5,
      prefixBytes: 512,
    }
    expect(
      nativeForkBoundarySchema.safeParse({
        ...baseBoundary,
        provider: 'agy',
        agyCut,
      }).success,
    ).toBe(true)
    expect(
      nativeForkBoundarySchema.safeParse({
        ...baseBoundary,
        provider: 'agy',
      }).success,
    ).toBe(false)
    for (const nonAgyProvider of [undefined, 'claude', 'codex'] as const) {
      expect(
        nativeForkBoundarySchema.safeParse({
          ...baseBoundary,
          ...(nonAgyProvider ? { provider: nonAgyProvider } : {}),
        }).success,
      ).toBe(true)
      expect(
        nativeForkBoundarySchema.safeParse({
          ...baseBoundary,
          ...(nonAgyProvider ? { provider: nonAgyProvider } : {}),
          agyCut,
        }).success,
      ).toBe(false)
    }

    const baseWitness = {
      version: 'pact-native-fork-v1' as const,
      sourceNativeSessionId: 'sid-parent',
      nativeSessionId: 'sid-child',
      sourceCutId: 'exec-1',
      sourcePrefixHash: 'c'.repeat(64),
      candidatePrefixHash: 'd'.repeat(64),
      idMap: [['turn-1', 'turn-1']] as [string, string][],
      model: 'gemini-3.1-pro',
      effort: 'high',
      permissionMode: 'ask' as const,
    }
    const validAgyWitness = {
      ...baseWitness,
      provider: 'agy' as const,
      sourceTrajectoryId: 'traj-parent',
      candidateTrajectoryId: 'traj-child',
      cutStepIdx: 4,
      agyCut,
    }
    expect(nativeForkWitnessSchema.safeParse(validAgyWitness).success).toBe(true)
    expect(
      nativeForkWitnessSchema.safeParse({
        ...validAgyWitness,
        cutStepIdx: 3,
      }).success,
    ).toBe(false)
    for (const omittedKey of [
      'agyCut',
      'sourceTrajectoryId',
      'candidateTrajectoryId',
      'cutStepIdx',
    ] as const) {
      const copy = { ...validAgyWitness }
      delete copy[omittedKey]
      expect(nativeForkWitnessSchema.safeParse(copy).success).toBe(false)
    }
    for (const nonAgyProvider of [undefined, 'claude', 'codex'] as const) {
      expect(
        nativeForkWitnessSchema.safeParse({
          ...baseWitness,
          ...(nonAgyProvider ? { provider: nonAgyProvider } : {}),
        }).success,
      ).toBe(true)
      expect(
        nativeForkWitnessSchema.safeParse({
          ...baseWitness,
          ...(nonAgyProvider ? { provider: nonAgyProvider } : {}),
          agyCut,
        }).success,
      ).toBe(false)
    }

    expect(pactSessionEntryPrimary('plan', ['claude', 'agy'], 'claude')).toBe('claude')
    expect(pactSessionEntryPrimary('review', ['claude', 'agy'], 'claude')).toBe('agy')

    // Optional requestedAgents input schemas for model catalog loading (1..3 unique CLIs)
    expect(requestedAgentsInputSchema.safeParse(['claude']).success).toBe(true)
    expect(requestedAgentsInputSchema.safeParse(['claude', 'agy']).success).toBe(true)
    expect(requestedAgentsInputSchema.safeParse(['claude', 'codex', 'agy']).success).toBe(true)
    expect(requestedAgentsInputSchema.safeParse(['agy', 'agy']).success).toBe(false)
    expect(requestedAgentsInputSchema.safeParse([]).success).toBe(false)
    expect(defaultSessionSettingsGetInputSchema.safeParse({}).success).toBe(true)
    expect(
      utilityRequestSchema.safeParse({
        type: 'default-session-settings.get.request',
        requestId: uuid(60),
      }).success,
    ).toBe(true)
    expect(
      utilityRequestSchema.safeParse({
        type: 'default-session-settings.get.request',
        requestId: uuid(61),
        input: { requestedAgents: ['claude', 'agy'] },
      }).success,
    ).toBe(true)
    expect(
      utilityRequestSchema.safeParse({
        type: 'default-session-settings.get.request',
        requestId: uuid(62),
        input: { requestedAgents: ['claude', 'claude'] },
      }).success,
    ).toBe(false)
    expect(
      sessionCreationPrepareInputSchema.safeParse({
        projectId: uuid(63),
        requestedAgents: ['codex', 'agy'],
      }).success,
    ).toBe(true)
    expect(
      sessionSettingsInputSchema.safeParse({
        sessionId: uuid(64),
        requestedAgents: ['agy'],
      }).success,
    ).toBe(true)
  })

  it('enforces full rendered roster 6 KiB budget, bounded delegation summary <= 1536 B, planless rebind_plan_reviewer, non-Lead plan gating, and frozen queued target role metadata', () => {
    // 1. Adv 1: validateRolesCollection measures the actual rendered buildLeadCompactRosterPrompt bytes (including header/footer)
    const rolesNearLimit = [
      defaultBuiltInAdvisorRole('codex'),
      ...Array.from({ length: 20 }, (_, idx) => ({
        id: uuid(200 + idx),
        slug: `specialist-${idx}`,
        isBuiltin: false,
        displayName: `Specialist ${idx}`,
        specialty: 'A'.repeat(240),
        capability: 'read_only' as const,
        agentId: 'codex' as const,
        model: null,
        effort: null,
        instructions: 'Inspect carefully.',
        position: idx + 1,
      })),
    ]
    const renderedPrompt = buildLeadCompactRosterPrompt([defaultBuiltInAdvisorRole('codex')])
    expect(renderedPrompt).toContain(
      "By default, use delegate_role for substantive work matching a configured role's specialty",
    )
    expect(renderedPrompt).toContain('requests to work alone')
    expect(renderedPrompt).toContain('Handle trivial or unmatched work and coordination directly')
    expect(renderedPrompt).toContain('Submit independent read-only scopes together')
    expect(renderedPrompt).toContain('independent review')
    expect(renderedPrompt).toContain('Respect dependencies, skips and declines')
    expect(renderedPrompt).toContain('Reuse results')
    expect(renderedPrompt.split('\n\n').at(-1)).not.toMatch(
      /architect|materially improves|remainingQuota/i,
    )
    const tool = buildDelegateRoleToolDescription(renderedPrompt)
    expect(tool).not.toContain('By default, use delegate_role for substantive work')
    expect(tool).toContain('completion criteria')
    expect(tool).toContain('same role allowed for distinct scopes')
    expect(tool).toContain('16 independent read-only calls per turn')
    expect(tool).toContain('6 run concurrently and extra calls queue automatically')
    expect(tool).toContain('one narrow, self-contained scope')
    expect(tool).not.toContain('contextMode')
    expect(tool).toContain('Workflow calls receive frozen evidence')
    expect(tool).toContain('suggestedPaths')
    expect(tool).toContain(
      'requirements, constraints and acceptance tests in goal, doneCriteria and brief',
    )
    expect(tool).toContain('read chat on demand')
    expect(renderedPrompt).not.toContain('bundle related independent targets')
    expect(renderedPrompt).not.toContain('only when an isolated submodule')
    const renderedReadOnlyLeadPrompt = buildLeadCompactRosterPrompt(
      [defaultBuiltInAdvisorRole('codex')],
      { leadReadOnly: true },
    )
    expect(renderedReadOnlyLeadPrompt).toContain('Lead coordinator mode (Read-only):')
    expect(renderedReadOnlyLeadPrompt).toContain('cannot edit files')
    expect(renderedReadOnlyLeadPrompt).toContain('By default, use delegate_role')
    expect(buildDelegateRoleToolDescription(renderedReadOnlyLeadPrompt)).toContain('suggestedPaths')

    const renderedBytes = utf8ByteLength(buildLeadCompactRosterPrompt(rolesNearLimit))
    expect(renderedBytes).toBeGreaterThan(MAX_COMPACT_ROSTER_BYTES)
    const rosterCheck = defaultSessionSettingsSchema.safeParse({
      lead: { agentId: 'claude', model: null, effort: null },
      roles: rolesNearLimit,
    })
    expect(rosterCheck.success).toBe(false)

    // 2. S1-F8 / S2-F3: buildBoundedDelegationSummary always caps JSON UTF-8 bytes <= 1536 even with CJK text
    const boundedSummary = buildBoundedDelegationSummary({
      id: uuid(250),
      sessionId: uuid(248),
      rootUserMessageId: uuid(249),
      parentRunId: uuid(251),
      turnSequenceOrdinal: 1,
      specialistRunId: uuid(252),
      resumeLeadRunId: uuid(253),
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: '首席顾问角色名称'.repeat(8),
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'awaiting_approval',
      approvalPrompt: { promptId: uuid(251), baseKind: 'read_only_ask' },
      goal: '深入审查核心并发状态机与权限隔离边界'.repeat(30),
      doneCriteria: '输出完整根因与验证清单'.repeat(30),
      declineReason: '用户主动拒绝或达到上限'.repeat(20),
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:01.000Z',
    })
    expect(boundedSummary.approvalPrompt?.promptId).toBe(uuid(251))
    expect(utf8ByteLength(JSON.stringify(boundedSummary))).toBeLessThanOrEqual(
      MAX_DELEGATION_SUMMARY_BYTES,
    )

    // 3. S1-F6: rebind_plan_reviewer when !planReference keeps stage='plan' and Lead actor
    const planlessTask = collaborationTaskSchema.parse({
      id: uuid(260),
      sessionId: uuid(261),
      kind: 'plan',
      protocol: 'native-workflow-v1',
      revision: 2,
      owner: 'claude',
      reviewer: 'codex',
      automation: 'paused',
      pauseReason: 'user',
      inputSequence: 0,
      handledInputSequence: 0,
      stage: 'plan',
      actor: 'claude',
      status: 'waiting',
      task: 'Draft architecture plan',
      taskMessageId: uuid(262),
      runId: uuid(259),
      planVersion: 0,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
      reviewerRebindRequired: true,
    })
    const rebound = advanceCollaboration(
      planlessTask,
      'rebind_plan_reviewer',
      { maxDiscussionRounds: 6, maxReviewCycles: 3, maxRepairAttempts: 3 },
      { rebindReviewer: { agentId: 'agy', displayName: 'Chief Advisor' } },
    )
    expect(rebound.stage).toBe('plan')
    expect(rebound.actor).toBe('claude')
    expect(rebound.reviewer).toBe('agy')
    expect(rebound.reviewerRebindRequired).toBeUndefined()

    // 4. S3-F5: Non-Lead roleId on same CLI as Lead MUST NOT authorize plan mode or open-mode publish_plan
    const leadPlanTask = collaborationTaskSchema.parse({
      ...planlessTask,
      reviewerRebindRequired: undefined,
      automation: 'active',
      status: 'running',
      stage: 'reply',
    })
    const advisorAuth = {
      runId: uuid(263),
      taskId: leadPlanTask.id,
      taskRevision: leadPlanTask.revision,
      stage: 'reply' as const,
      actor: 'claude' as const,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      inputSequence: 0,
    }
    expect(collaborationPlanMode(leadPlanTask, advisorAuth)).toBe(false)
    const leadAuth = { ...advisorAuth, roleId: LEAD_ROLE_ID }
    expect(collaborationPlanMode(leadPlanTask, leadAuth)).toBe(true)

    const openPlanTask = collaborationTaskSchema.parse({
      ...leadPlanTask,
      stage: 'collaborate',
      openMode: true,
    })
    expect(
      collaborationOpenPlanPublishAllowed(openPlanTask, {
        ...advisorAuth,
        stage: 'collaborate',
      }),
    ).toBe(false)
    expect(
      collaborationOpenPlanPublishAllowed(openPlanTask, {
        ...leadAuth,
        stage: 'collaborate',
      }),
    ).toBe(true)

    // 5. S4-F2: collaborationReceivedMetadataSchema accepts frozen targetRoleId & targetRoleSlug (including 'lead')
    expect(
      collaborationReceivedMetadataSchema.safeParse({
        targetRoleId: LEAD_ROLE_ID,
        targetRoleSlug: LEAD_ROLE_ID,
      }).success,
    ).toBe(true)
    expect(
      collaborationReceivedMetadataSchema.safeParse({
        targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
        targetRoleSlug: 'advisor',
      }).success,
    ).toBe(true)

    // 6. Role persistence matrix: plan_review and plan-phase reviewer replies resume persistently,
    //    while code_review, delegated read-only consultations, and direct read-only turns stay cold.
    expect(deriveRolePersistence(LEAD_ROLE_ID, 'read_only', 'read_only')).toBe('persistent')
    expect(deriveRolePersistence('custom-coder', 'write', 'write')).toBe('persistent')
    expect(
      deriveRolePersistence(BUILTIN_ADVISOR_ROLE_ID, 'read_only', 'read_only', {
        collaborationStage: 'plan_review',
      }),
    ).toBe('persistent')
    expect(
      deriveRolePersistence(BUILTIN_ADVISOR_ROLE_ID, 'read_only', 'read_only', {
        collaborationStage: 'reply',
        planReviewReply: true,
      }),
    ).toBe('persistent')
    expect(
      deriveRolePersistence(BUILTIN_ADVISOR_ROLE_ID, 'read_only', 'read_only', {
        collaborationStage: 'code_review',
      }),
    ).toBe('ephemeral_cold')
    expect(
      deriveRolePersistence('custom-coder', 'write', 'read_only', {
        collaborationStage: 'code_review',
      }),
    ).toBe('ephemeral_cold')
    expect(
      deriveRolePersistence(BUILTIN_ADVISOR_ROLE_ID, 'read_only', 'read_only', {
        collaborationStage: 'plan_review',
        delegated: true,
      }),
    ).toBe('ephemeral_cold')
    expect(deriveRolePersistence(BUILTIN_ADVISOR_ROLE_ID, 'read_only', 'read_only')).toBe(
      'ephemeral_cold',
    )

    // 7. M1: buildBoundedDelegationSummary keeps extreme CJK + clarification + resumeFailureReason +
    //    repoModifiedPaths strictly within MAX_DELEGATION_SUMMARY_BYTES (1_536 B) and schema-valid.
    const extremeSummary = buildBoundedDelegationSummary({
      id: uuid(10),
      sessionId: uuid(9),
      rootUserMessageId: uuid(8),
      parentRunId: uuid(11),
      specialistRunId: uuid(12),
      resumeLeadRunId: null,
      fanoutBatchId: uuid(13),
      turnSequenceOrdinal: 3,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleRevision: 2,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: '首席架构评审顾问角色名称超长测试',
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      outcomeKind: 'blocked',
      goal: '深度排查整个工作区并发锁与持久化事务边界并给出完整修复方案'.repeat(8),
      doneCriteria: '输出完整证据链、受影响文件及最小化修复建议'.repeat(8),
      declineCode: 'background_work_active',
      declineReason: '背景任务活跃或外部依赖不可用导致恢复暂停'.repeat(8),
      resumeFailureReason: '恢复主控代理前环境探测超时请点击重试继续'.repeat(8),
      resumeFailedAt: '2026-12-11T10:00:00.000Z',
      repoModifiedPaths: [
        'apps/desktop/src/utility/conversation/coordinators/role-delegation-coordinator-中文路径测试一.ts',
        'apps/desktop/src/utility/conversation/coordinators/role-delegation-coordinator-中文路径测试二.ts',
        'apps/desktop/src/utility/conversation/coordinators/role-delegation-coordinator-中文路径测试三.ts',
        'apps/desktop/src/utility/conversation/coordinators/role-delegation-coordinator-中文路径测试四.ts',
        'apps/desktop/src/utility/conversation/coordinators/role-delegation-coordinator-中文路径测试五.ts',
      ],
      repoModifiedCount: 5,
      clarification: {
        status: 'pending_user',
        question: '是否需要针对存量所有旧会话强制启用严格只读隔离并在失败时自动暂停恢复？'.repeat(
          6,
        ),
        options: [
          {
            label: '方案一：严格隔离并自动暂停等待用户确认'.repeat(3),
            recommended: true,
          },
          {
            label: '方案二：仅对新发起的并行只读扇出批次启用'.repeat(3),
          },
          {
            label: '方案三：允许只读诊断脚本在临时目录写入缓存'.repeat(3),
          },
          {
            label: '方案四：跳过此分支交由主控代理人工决策'.repeat(3),
          },
        ],
      },
      createdAt: '2026-12-11T09:59:00.000Z',
      updatedAt: '2026-12-11T10:00:00.000Z',
    })
    expect(() => roleDelegationSummarySchema.parse(extremeSummary)).not.toThrow()
    expect(utf8ByteLength(JSON.stringify(extremeSummary))).toBeLessThanOrEqual(
      MAX_DELEGATION_SUMMARY_BYTES,
    )
    expect(extremeSummary.outcomeKind).toBe('blocked')
    expect(
      roleDelegationSummarySchema.safeParse({
        ...extremeSummary,
        goal: 'Check',
        doneCriteria: 'Verified',
        outcomeCode: 'brief_conflict',
      }).success,
    ).toBe(false)
    expect(extremeSummary.repoModifiedCount).toBe(5)
    expect((extremeSummary.repoModifiedPaths ?? []).length).toBeLessThanOrEqual(4)

    // 8. M2: quota calibration & honest specialist outcome classification + <pact_needs_lead> strip order
    expect(MAX_PARALLEL_READ_ONLY_FANOUT).toBe(4)

    expect(
      parseSpecialistOutcomeTag(
        'Checked logs.\n<pact_outcome status="blocked" reason="Missing VPN"/>',
      ),
    ).toEqual({ status: 'blocked', reason: 'Missing VPN' })
    expect(
      parseSpecialistOutcomeTag(
        'Quoted example <pact_outcome status="blocked"/> inside prose.\nFinal verified summary.',
      ),
    ).toBeUndefined()
    expect(
      projectAssistantDisplayText(
        'Done inspecting.\n<pact_outcome status="partial" reason="1 check skipped"/>',
      ),
    ).toBe('Done inspecting.')
    expect(
      parseSpecialistNeedsLeadTag(
        'Need clarification.\n<pact_needs_lead>{"question":"Use staging?","needsUserDecision":false}</pact_needs_lead>\n<pact_outcome status="blocked" reason="ambiguous"/>',
      ),
    ).toEqual({ question: 'Use staging?', needsUserDecision: false })
    // Module 1: explicit trailing <pact_outcome/> tag is the sole non-done signal; prose and
    // permission denials settle as neutral 'done'.
    expect(
      classifySpecialistOutcome({
        tailText: 'Status: Blocked\nCould not reach staging.',
      }),
    ).toEqual({ outcomeKind: 'done' })
    expect(
      classifySpecialistOutcome({
        tailText: 'Status: Partial\nVerified unit tests only.',
      }),
    ).toEqual({ outcomeKind: 'done' })
    expect(
      classifySpecialistOutcome({
        tailText: 'Completed with a declined shell command.',
      }),
    ).toEqual({ outcomeKind: 'done' })
    expect(
      parseSpecialistOutcomeTag(
        'Checked logs.\n<pact_outcome status="blocked" reason="git status -> permission denied"/>',
      ),
    ).toEqual({ status: 'blocked', reason: 'git status -> permission denied' })
    expect(
      projectAssistantDisplayText(
        'Checked logs.\n<pact_outcome status="blocked" reason="git status -> permission denied"/>',
      ),
    ).toBe('Checked logs.')
    expect(
      classifySpecialistOutcome({
        tailText:
          'Checked logs.\n<pact_outcome status="blocked" reason="git status -> permission denied"/>',
      }),
    ).toEqual({ outcomeKind: 'blocked', reason: 'git status -> permission denied' })
    expect(
      classifySpecialistOutcome({
        tailText:
          'Verified unit tests only.\n<pact_outcome status="partial" reason="skipped e2e"/>',
      }),
    ).toEqual({ outcomeKind: 'partial', reason: 'skipped e2e' })
    expect(
      classifySpecialistOutcome({
        tailText: 'All checked with exact file citations.',
      }),
    ).toEqual({ outcomeKind: 'done' })

    // Markdown fences and quoted prose never override neutral 'done'.
    expect(
      classifySpecialistOutcome({
        tailText: [
          'Checked service error formatting.',
          '```log',
          'Status: Blocked',
          '```',
          'All checks passed.',
        ].join('\n'),
      }),
    ).toEqual({ outcomeKind: 'done' })
    expect(
      classifySpecialistOutcome({
        tailText: '~~~\nStatus: Partial\n~~~\nChecked cleanly.',
      }),
    ).toEqual({ outcomeKind: 'done' })
    // Legacy wire/prompt <pact_outcome status="verified"/> strips cleanly and normalizes to 'done'.
    expect(projectAssistantDisplayText('Checked.\n<pact_outcome status="verified"/>')).toBe(
      'Checked.',
    )
    expect(
      classifySpecialistOutcome({
        tailText: 'Checked.\n<pact_outcome status="verified"/>',
      }),
    ).toEqual({ outcomeKind: 'done' })
    // Cross-version wire normalization: legacy 'verified' -> 'done', unknown enum rejected.
    const legacySummaryBase = {
      id: uuid(690),
      sessionId: uuid(691),
      rootUserMessageId: uuid(692),
      parentRunId: uuid(693),
      turnSequenceOrdinal: 1,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Chief Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex' as const,
      capability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      contextMode: 'clean_brief' as const,
      goal: 'Check logs',
      doneCriteria: 'Cite lines',
      status: 'completed' as const,
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    }
    expect(
      roleDelegationSummarySchema.safeParse({ ...legacySummaryBase, outcomeKind: 'verified' })
        .success,
    ).toBe(false)
    expect(
      roleDelegationSummarySchema.safeParse({ ...legacySummaryBase, outcomeKind: 'invalid_state' })
        .success,
    ).toBe(false)

    // Creating a resume Run is not evidence of delivery. Only proven pre-dispatch
    // failure may release its claim, even when legacy fields are missing.
    for (const fields of [
      { dispatchPhase: 'possibly_sent' },
      { dispatchPhase: 'accepted' },
      { dispatchPhase: 'ended' },
      { dispatchPhase: 'not_sent', failureKind: 'unknown_delivery' },
      { dispatchPhase: null, nativeEffectsState: null },
      { dispatchPhase: 'rejected', nativeTurnId: 'accepted-turn' },
    ]) {
      expect(
        isConfirmedUnstartedRunFields(
          { status: 'failed', nativeEffectsState: 'not_dispatched', ...fields },
          true,
        ),
      ).toBe(false)
    }
    // R6-A1: Shared confirmed-unstarted predicate treats null and undefined identically and
    // honors `settled` + `workflow_input_withheld` / `native_turn_not_started`.
    expect(
      isConfirmedUnstartedRunFields(
        {
          status: 'failed',
          dispatchPhase: 'not_sent',
          nativeEffectsState: 'not_dispatched',
          nativeTurnId: undefined,
          nativeOutcome: undefined,
        },
        true,
      ),
    ).toBe(true)
    expect(
      isConfirmedUnstartedRunFields(
        {
          status: 'failed',
          dispatchPhase: 'rejected',
          nativeEffectsState: 'settled',
          nativeEffectsReason: 'workflow_input_withheld',
        },
        true,
      ),
    ).toBe(true)
    expect(
      isConfirmedUnstartedRunFields(
        {
          status: 'failed',
          dispatchPhase: 'not_sent',
          nativeEffectsState: 'settled',
          nativeEffectsReason: 'native_work_drained',
        },
        true,
      ),
    ).toBe(false)

    // 9. M2: 2D cross-session privilege partial order (non-frozen read_only preserves shell/MCP mode rank)
    expect(
      crossSessionTargetExceedsSourcePrivilege({
        sourceMode: 'ask',
        sourceReadOnly: false,
        targetMode: 'full',
        targetReadOnly: true,
      }),
    ).toBe(true)
    expect(
      crossSessionTargetExceedsSourcePrivilege({
        sourceMode: 'auto',
        sourceReadOnly: true,
        targetMode: 'ask',
        targetReadOnly: false,
      }),
    ).toBe(true)
    expect(
      crossSessionTargetExceedsSourcePrivilege({
        sourceMode: 'full',
        sourceReadOnly: false,
        targetMode: 'full',
        targetReadOnly: true,
      }),
    ).toBe(false)
    expect(
      crossSessionTargetExceedsSourcePrivilege({
        sourceMode: 'auto',
        sourceReadOnly: true,
        targetMode: 'auto',
        targetReadOnly: true,
      }),
    ).toBe(false)

    // 10. M3: 16 KiB multi-line brief, droppedPaths receipt, 6 KiB enriched adaptive roster & dynamic tool description
    expect(MAX_COMPACT_ROSTER_BYTES).toBe(6 * 1024)
    expect(MAX_DELEGATION_BRIEF_BYTES).toBe(16 * 1024)
    expect(
      delegateRoleInputSchema.safeParse({
        roleSlug: 'advisor',
        goal: 'Inspect traces',
        doneCriteria: 'Cite exact failing test',
        brief: 'Line 1\n\tIndented line 2\nLine 3',
      }).success,
    ).toBe(true)
    expect(
      delegateRoleInputSchema.safeParse({
        roleSlug: 'advisor',
        goal: 'Inspect traces',
        doneCriteria: 'Done',
        brief: 'bad\u0000nul',
      }).success,
    ).toBe(false)
    expect(
      delegateRoleInputSchema.safeParse({
        roleSlug: 'advisor',
        goal: 'Inspect traces',
        doneCriteria: 'Done',
        brief: 'x'.repeat(MAX_DELEGATION_BRIEF_BYTES + 1),
      }).success,
    ).toBe(false)
    expect(
      delegateRoleInputSchema.safeParse({
        roleSlug: 'advisor',
        goal: 'Inspect traces',
        doneCriteria: 'Done',
        // Many quotes push JSON-escaped length past 24 KiB even though UTF-8 is <= 16 KiB.
        brief: '"'.repeat(13_000),
      }).success,
    ).toBe(false)
    expect(
      delegateRoleInputSchema.safeParse({
        roleSlug: 'advisor',
        goal: 'Re-verify fixes',
        doneCriteria: 'Confirm findings resolved',
        resumeDelegationId: uuid(902),
      }).success,
    ).toBe(true)
    expect(
      delegateRoleInputSchema.safeParse({
        roleSlug: 'advisor',
        goal: 'Re-verify fixes',
        doneCriteria: 'Confirm findings resolved',
        resumeDelegationId: 'not-a-uuid',
      }).success,
    ).toBe(false)
    expect(
      delegateRoleResultSchema.safeParse({
        ok: false,
        code: 'delegation_resume_busy',
        message: 'Another active or queued delegation is already resuming this review thread.',
        nextStep: 'Wait for that resumed delegation to finish or omit resumeDelegationId.',
      }).success,
    ).toBe(true)
    expect(
      delegateRoleResultSchema.safeParse({
        ok: true,
        delegationId: uuid(901),
        targetRoleSlug: 'advisor',
        status: 'queued_on_turn',
        idempotentReplay: false,
        droppedPaths: ['/etc/passwd'],
      }).success,
    ).toBe(true)

    const enrichedRoster = buildLeadCompactRosterPrompt([
      defaultBuiltInAdvisorRole('codex', {
        model: 'gpt-5.4',
        instructions: 'Always check concurrency invariants.',
      }),
    ])
    expect(enrichedRoster).toContain('codex · gpt-5.4')
    expect(enrichedRoster).toContain('custom playbook')
    const enrichedDesc = buildDelegateRoleToolDescription(enrichedRoster)
    expect(enrichedDesc).toContain('@advisor (read-only)')
    expect(enrichedDesc).toContain('resumeDelegationId')

    // Carbon M3 #3 & #4: bracketed model IDs (opus[1m]) & displayName brackets preserve exact capability;
    // readOnlyOnly (/plan) filters out write roles and suppresses write-delegation prompt text.
    const bracketedRoster = buildLeadCompactRosterPrompt([
      defaultBuiltInAdvisorRole('claude', {
        displayName: 'Reviewer [write]',
        model: 'claude-opus-4-6[1m]',
      }),
      {
        slug: 'coder',
        displayName: 'Core Coder',
        specialty: 'Implements backend fixes',
        capability: 'write',
        writeScope: ['src/**'],
        agentId: 'claude',
        model: 'sonnet[1m]',
        instructions: '',
      },
    ])
    const bracketedDesc = buildDelegateRoleToolDescription(bracketedRoster)
    expect(bracketedDesc).toContain('@advisor (read-only)')
    expect(bracketedDesc).toContain('@coder (write)')
    expect(bracketedDesc).not.toContain('@advisor (write)')
    const planOnlyRoster = buildLeadCompactRosterPrompt(
      [
        defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6[1m]' }),
        {
          slug: 'coder',
          displayName: 'Core Coder',
          specialty: 'Implements backend fixes',
          capability: 'write',
          writeScope: ['src/**'],
        },
      ],
      { readOnlyOnly: true },
    )
    expect(planOnlyRoster).toContain('@advisor')
    expect(planOnlyRoster).toContain('By default, use delegate_role')
    expect(planOnlyRoster).not.toContain('@coder')
    expect(buildDelegateRoleToolDescription(planOnlyRoster)).toContain(
      'file-editing roles disabled during planning',
    )

    const restrictedTurnRoster = buildLeadCompactRosterPrompt(
      [
        defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6[1m]' }),
        {
          slug: 'coder',
          displayName: 'Core Coder',
          specialty: 'Implements backend fixes',
          capability: 'write',
          writeScope: ['src/**'],
        },
      ],
      { readOnlyOnly: true, readOnlyOnlyReason: 'restricted_turn' },
    )
    expect(restrictedTurnRoster).toContain('@advisor')
    expect(restrictedTurnRoster).toContain('restricted turn')
    expect(restrictedTurnRoster).toContain('file-editing roles disabled on this turn')
    expect(restrictedTurnRoster).not.toContain('for planning')
    expect(restrictedTurnRoster).not.toContain('@coder')
    expect(buildDelegateRoleToolDescription(restrictedTurnRoster)).toContain(
      'file-editing roles disabled on this turn',
    )
    expect(buildDelegateRoleToolDescription(restrictedTurnRoster)).not.toContain(
      'disabled during planning',
    )
    expect(
      measureLeadCompactRosterBytes([defaultBuiltInAdvisorRole('claude')]),
    ).toBeGreaterThanOrEqual(
      utf8ByteLength(
        buildLeadCompactRosterPrompt([defaultBuiltInAdvisorRole('claude')], {
          readOnlyOnly: true,
          readOnlyOnlyReason: 'restricted_turn',
        }),
      ),
    )

    expect(
      diagnosticEventSchema.parse({
        operation: 'send',
        scope: 'run',
        phase: 'dispatched',
        sessionId: uuid(901),
        runId: uuid(902),
        agentId: 'claude',
        runAccess: {
          purpose: 'delegation_synthesis',
          writeAccess: 'write',
          readOnlyTier: 'none',
          reason: 'writable',
          intentChanged: true,
        },
      }).runAccess,
    ).toEqual({
      purpose: 'delegation_synthesis',
      writeAccess: 'write',
      readOnlyTier: 'none',
      reason: 'writable',
      intentChanged: true,
    })
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'send',
        scope: 'run',
        phase: 'dispatched',
        runAccess: {
          purpose: 'delegation_synthesis',
          writeAccess: 'read_only',
          readOnlyTier: 'strict_frozen',
          reason: 'unknown_reason',
        },
      }).success,
    ).toBe(false)

    // Adaptive compaction: a team whose full metadata exceeds 6 KiB drops metadata cleanly to fit <= 6 KiB.
    const adaptiveTeam = [
      defaultBuiltInAdvisorRole('claude', {
        model: 'claude-sonnet-5-5',
        instructions: 'Playbook.',
      }),
      ...Array.from({ length: 24 }, (_, idx) => ({
        id: uuid(600 + idx),
        slug: `role-${idx}`,
        isBuiltin: false,
        displayName: `Specialist ${idx}`,
        specialty: '检查'.repeat(21),
        capability: 'read_only' as const,
        agentId: 'claude' as const,
        model: 'claude-opus-5-5-extended-model-id',
        effort: null,
        instructions: 'Custom playbook instructions.',
        position: idx + 1,
      })),
    ]
    const fullWithMetaBytes = utf8ByteLength(
      `Available session roles (delegate_role: up to 16 read-only per turn, or 1 write per turn):\n${serializeCompactRoster(adaptiveTeam, { includeMetadata: true })}\n\n${buildLeadCompactRosterPrompt(
        [defaultBuiltInAdvisorRole('claude')],
      )
        .split('\n\n')
        .slice(1)
        .join('\n\n')}`,
    )
    expect(fullWithMetaBytes).toBeGreaterThan(MAX_COMPACT_ROSTER_BYTES)
    const adaptedPrompt = buildLeadCompactRosterPrompt(adaptiveTeam)
    expect(utf8ByteLength(adaptedPrompt)).toBeLessThanOrEqual(MAX_COMPACT_ROSTER_BYTES)
    expect(adaptedPrompt).not.toContain('custom playbook')
    // S1-11: shared fitsLeadCompactRosterBudget agrees with adaptive compaction & schema validation.
    expect(fitsLeadCompactRosterBudget(adaptiveTeam)).toBe(true)
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: { agentId: 'claude', model: null, effort: null },
        roles: adaptiveTeam,
      }).success,
    ).toBe(true)

    // Module 1: prose/markdown status headings (EN/ZH) never misclassify as partial/blocked;
    // attribute-order <pact_outcome/> tags remain supported and legacy 'verified' normalizes to 'done'.
    expect(classifySpecialistOutcome({ tailText: '状态：受阻\n无法访问 staging 环境' })).toEqual({
      outcomeKind: 'done',
    })
    expect(classifySpecialistOutcome({ tailText: '状态：部分完成，已完成日志排查' })).toEqual({
      outcomeKind: 'done',
    })
    expect(
      classifySpecialistOutcome({ tailText: '**Status:** **Blocked**\nMissing creds' }),
    ).toEqual({
      outcomeKind: 'done',
    })
    expect(classifySpecialistOutcome({ tailText: 'UNFINISHED: None' })).toEqual({
      outcomeKind: 'done',
    })
    expect(
      classifySpecialistOutcome({
        tailText:
          'All checks passed.\n<pact_outcome reason="quoted status=\'blocked\' in prose" status="done"/>',
      }),
    ).toEqual({
      outcomeKind: 'done',
      reason: "quoted status='blocked' in prose",
    })
    expect(
      classifySpecialistOutcome({
        tailText: 'All checks passed.\n<pact_outcome reason="legacy verified" status="verified"/>',
      }),
    ).toEqual({
      outcomeKind: 'done',
    })
    expect(
      classifySpecialistOutcome({
        tailText:
          'Only checked trace A.\n<pact_outcome reason="trace B missing" status="partial"/>',
      }),
    ).toEqual({
      outcomeKind: 'partial',
      reason: 'trace B missing',
    })

    // delegation-brief page validates UTF-8 byte length <= 16 KiB (not UTF-16 code units)
    const cjkWithinBytes = '中'.repeat(Math.floor(MAX_DELEGATION_BRIEF_BYTES / 3))
    const cjkOverBytes = '中'.repeat(Math.floor(MAX_DELEGATION_BRIEF_BYTES / 3) + 1)
    expect(
      conversationPageSchema.safeParse({
        scope: 'delegation-brief',
        sessionId: uuid(700),
        delegationId: uuid(701),
        brief: cjkWithinBytes,
      }).success,
    ).toBe(true)
    expect(
      conversationPageSchema.safeParse({
        scope: 'delegation-brief',
        sessionId: uuid(700),
        delegationId: uuid(701),
        brief: cjkOverBytes,
      }).success,
    ).toBe(false)

    // R4-1B-1: queued parallelTargets allows up to MAX_PARALLEL_READ_ONLY_FANOUT (4) and rejects 5.
    const makeTarget = (n: number) => ({
      roleId: uuid(710 + n),
      roleSlug: `role-${n}`,
      agentId: 'codex' as const,
    })
    expect(
      collaborationReceivedMetadataSchema.safeParse({
        commentIds: [],
        parallelTargets: [makeTarget(1), makeTarget(2), makeTarget(3), makeTarget(4)],
      }).success,
    ).toBe(true)
    expect(
      collaborationReceivedMetadataSchema.safeParse({
        commentIds: [],
        parallelTargets: [
          makeTarget(1),
          makeTarget(2),
          makeTarget(3),
          makeTarget(4),
          makeTarget(5),
        ],
      }).success,
    ).toBe(false)

    // Non-tag Markdown emphasis prose stays neutral 'done'.
    expect(classifySpecialistOutcome({ tailText: '__Status:__ __Blocked__\nMissing env' })).toEqual(
      { outcomeKind: 'done' },
    )
    expect(classifySpecialistOutcome({ tailText: 'Status: _Partial_ — only checked A' })).toEqual({
      outcomeKind: 'done',
    })
    expect(classifySpecialistOutcome({ tailText: '__状态：__ __未验证__\n无法访问' })).toEqual({
      outcomeKind: 'done',
    })
    // Advisory: preserve leading/trailing whitespace on valid filenames in repoModifiedPaths.
    const spacedSummary = buildBoundedDelegationSummary({
      id: uuid(720),
      sessionId: uuid(721),
      rootUserMessageId: uuid(722),
      parentRunId: uuid(723),
      turnSequenceOrdinal: 1,
      targetRoleId: uuid(724),
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      goal: 'Inspect',
      doneCriteria: 'Done',
      repoModifiedPaths: [' report.txt'],
      repoModifiedCount: 1,
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    })
    expect(spacedSummary.repoModifiedPaths).toEqual([' report.txt'])

    // R7-1B1-2 & R7-1B1-3: legacy roleSlug passes pendingNativeInteractionSchema, and
    // decodeDelegationResumeFailure + buildBoundedDelegationSummary emit localized codes cleanly.
    expect(
      pendingNativeInteractionSchema.safeParse({
        agentId: 'codex',
        roleSlug: 'legacy:codex',
        bindingGeneration: 1,
        request: {
          id: uuid(730),
          kind: 'approval',
          title: 'Run command',
          detail: 'git status',
          actions: [{ id: 'allow', label: 'Allow', kind: 'allow' }],
          createdAt: '2026-12-12T00:00:00.000Z',
        },
      }).success,
    ).toBe(true)
    expect(decodeDelegationResumeFailure('loop_breaker_paused')).toEqual({
      code: 'loop_breaker_paused',
    })
    expect(decodeDelegationResumeFailure('CLI offline before resume')).toEqual({
      detail: 'CLI offline before resume',
    })
    // R7-A3 / R7-B2-6: classifyCollaborationNotice maps every structured delegation pause/failure
    // code to a bundled i18n key while keeping external CLI/Git diagnostics verbatim (undefined).
    for (const code of [
      'background_work_unconfirmed',
      'background_work_active',
      'native_recovery_required',
      'loop_breaker_paused',
      'restart_interrupted',
      'workspace_record_failed',
      'dispatch_not_started',
    ] as const) {
      expect(classifyCollaborationNotice(code)?.messageKey).toBeTruthy()
    }
    expect(classifyCollaborationNotice('upgrade_backfill')).toBeUndefined()
    expect(classifyCollaborationNotice('fatal: git worktree locked by pid 1234')).toBeUndefined()
    const codeSummary = buildBoundedDelegationSummary({
      id: uuid(735),
      sessionId: uuid(736),
      rootUserMessageId: uuid(737),
      parentRunId: uuid(738),
      turnSequenceOrdinal: 1,
      targetRoleId: uuid(739),
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'completed',
      goal: 'Inspect',
      doneCriteria: 'Done',
      resumeFailureReason: 'restart_interrupted',
      resumeFailedAt: '2026-12-12T00:00:00.000Z',
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    })
    expect(codeSummary.resumeFailureCode).toBe('restart_interrupted')
    expect(codeSummary.resumeFailureReason).toBeUndefined()
  })

  it('bounds 16-member CJK FanoutBatchProjection to 8 KiB, enforces unique delegationId, skip_queued schema, and effective Full access', () => {
    expect(MAX_READ_ONLY_DELEGATIONS_PER_TURN).toBe(16)
    expect(
      isEffectiveFullDelegationPermission({
        leadPermissionMode: 'full',
        parentRunPermissionMode: 'full',
      }),
    ).toBe(true)
    expect(
      isEffectiveFullDelegationPermission({
        leadPermissionMode: 'full',
        parentRunPermissionMode: undefined,
      }),
    ).toBe(false)
    expect(
      isEffectiveFullDelegationPermission({
        leadPermissionMode: 'full',
        parentRunPermissionMode: 'ask',
      }),
    ).toBe(false)
    expect(
      isEffectiveFullDelegationPermission({
        leadPermissionMode: 'ask',
        parentRunPermissionMode: 'full',
      }),
    ).toBe(false)
    const members: Parameters<typeof buildBoundedFanoutBatchProjection>[0]['members'] = Array.from(
      { length: 16 },
      (_, idx) => ({
        delegationId: uuid(800 + idx),
        ordinal: idx + 1,
        roleSlug: `role-${idx + 1}`,
        agentId: idx % 3 === 0 ? 'claude' : idx % 3 === 1 ? 'codex' : 'agy',
        status:
          idx < 2 ? 'completed' : idx < 8 ? 'running' : idx === 15 ? 'declined' : 'queued_on_turn',
        goal: `并发审计目标-${idx + 1}：` + '深入验证跨进程队列调度与持久化契约边界'.repeat(12),
        ...(idx < 8 ? { specialistRunId: uuid(900 + idx) } : {}),
        ...(idx < 2 ? { outcomeKind: 'done' as const } : {}),
        ...(idx === 15 ? { skipped: true } : {}),
        canSkip: idx >= 8 && idx < 15,
      }),
    )
    const bounded = buildBoundedFanoutBatchProjection({
      batchId: uuid(799),
      parentRunId: uuid(798),
      rootUserMessageId: uuid(797),
      members,
    })
    if (!bounded) throw new Error('expected non-empty fanout batch projection')
    expect(bounded.members).toHaveLength(16)
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      MAX_FANOUT_BATCH_PROJECTION_BYTES,
    )
    expect(fanoutBatchProjectionSchema.safeParse(bounded).success).toBe(true)

    // Reject duplicate delegationId in fanoutBatchProjectionSchema
    expect(
      fanoutBatchProjectionSchema.safeParse({
        ...bounded,
        members: [
          bounded.members[0]!,
          { ...bounded.members[1]!, delegationId: bounded.members[0]!.delegationId },
        ],
      }).success,
    ).toBe(false)

    // skip_queued validation: accepts plain skip_queued, rejects answer/expectedPromptId
    expect(
      roleDelegationRespondInputSchema.safeParse({
        sessionId: uuid(790),
        delegationId: uuid(791),
        decision: 'skip_queued',
      }).success,
    ).toBe(true)
    expect(
      roleDelegationRespondInputSchema.safeParse({
        sessionId: uuid(790),
        delegationId: uuid(791),
        decision: 'skip_queued',
        answer: 'not allowed',
      }).success,
    ).toBe(false)
    expect(
      roleDelegationRespondInputSchema.safeParse({
        sessionId: uuid(790),
        delegationId: uuid(791),
        decision: 'skip_queued',
        expectedPromptId: 'read_only_ask',
      }).success,
    ).toBe(false)
    expect(USER_SKIPPED_QUEUED_REASON).toBe('user_skipped_queued')

    // measureLeadCompactRosterBytes covers all 3 variants including planning-stage readOnlyOnly
    const roles = [defaultBuiltInAdvisorRole('codex')]
    expect(measureLeadCompactRosterBytes(roles)).toBeGreaterThanOrEqual(
      utf8ByteLength(buildLeadCompactRosterPrompt(roles, { readOnlyOnly: true })),
    )

    expect([
      MAX_AGENT_OPERATIONS,
      MAX_BACKGROUND_READ_ONLY_OPERATIONS,
      RESERVED_INTERACTIVE_OPERATIONS,
    ]).toEqual([12, 8, 4])
    const cursor = {
      incarnation: '6dbceb75-1608-41b7-a44a-8aebbad37c29',
      revision: 1,
      liveOffset: 12,
    }
    expect(nativeAttentionCursorSchema.safeParse(cursor).success).toBe(true)
    expect(nativeAttentionCursorSchema.safeParse({ ...cursor, liveOffset: 13 }).success).toBe(false)
    const healthBase = {
      status: 'ready' as const,
      database: 'ready' as const,
      pid: 1234,
      checkedAt: '2026-12-13T12:00:00.000Z',
      conversation: {
        interestedSessions: 0,
        suppressedProgress: 0,
        publishedProgress: 0,
        activeExecutions: 0,
        completeReads: 0,
      },
    }
    expect(
      runtimeHealthSchema.safeParse({
        ...healthBase,
        conversation: {
          ...healthBase.conversation,
          nativeForks: MAX_AGENT_OPERATIONS,
          forkPreparations: MAX_AGENT_OPERATIONS,
        },
      }).success,
    ).toBe(true)
    expect(
      runtimeHealthSchema.safeParse({
        ...healthBase,
        conversation: {
          ...healthBase.conversation,
          nativeForks: MAX_AGENT_OPERATIONS + 1,
        },
      }).success,
    ).toBe(false)
    expect(
      runtimeHealthSchema.safeParse({
        ...healthBase,
        conversation: {
          ...healthBase.conversation,
          forkPreparations: MAX_AGENT_OPERATIONS + 1,
        },
      }).success,
    ).toBe(false)

    // Astra R1 A7: workspaceArchiveTaskSchema enforces 2048 UTF-8 bytes (not code points) on identity.
    const exact2048Utf8 = `${'汉'.repeat(682)}ab` // 682 * 3 + 2 = 2048 bytes
    const over2049Utf8 = '汉'.repeat(683) // 683 * 3 = 2049 bytes (only 683 code points!)
    expect(utf8ByteLength(exact2048Utf8)).toBe(WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES)
    expect(utf8ByteLength(over2049Utf8)).toBe(WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES + 1)
    expect(
      workspaceArchiveTaskSchema.safeParse({
        sessionId: uuid(795),
        title: 'Task',
        state: 'continuing',
        identity: exact2048Utf8,
      }).success,
    ).toBe(true)
    expect(
      workspaceArchiveTaskSchema.safeParse({
        sessionId: uuid(795),
        title: 'Task',
        state: 'continuing',
        identity: over2049Utf8,
      }).success,
    ).toBe(false)
  })

  it('validates direct read-only thread persistence and resumeFromRunId contracts', () => {
    const baseSend = {
      sessionId: uuid(801),
      clientMessageId: uuid(802),
      content: '@security Follow up on sandbox isolation',
      expectedCommentsRevision: 0,
      commentIds: [],
    }
    expect(
      conversationSendInputSchema.safeParse({ ...baseSend, resumeFromRunId: uuid(803) }).success,
    ).toBe(true)
    expect(
      conversationSendInputSchema.safeParse({
        ...baseSend,
        resumeFromRunId: uuid(803),
        contextMode: 'clean_brief',
      }).success,
    ).toBe(false)
    expect(
      conversationSendInputSchema.safeParse({
        ...baseSend,
        resumeFromRunId: uuid(803),
        contextMode: 'incremental_handoff',
      }).success,
    ).toBe(false)
    expect(
      conversationSendInputSchema.safeParse({
        ...baseSend,
        resumeFromRunId: uuid(803),
        route: { type: 'all' },
      }).success,
    ).toBe(false)
    expect(
      conversationSendInputSchema.safeParse({
        sessionId: uuid(801),
        clientMessageId: uuid(804),
        content: '',
        expectedCommentsRevision: 0,
        commentIds: [],
        freezeDrafts: false,
        resendFreshFromRunId: uuid(803),
      }).success,
    ).toBe(true)
    expect(
      conversationSendInputSchema.safeParse({
        ...baseSend,
        freezeDrafts: false,
        resendFreshFromRunId: uuid(803),
      }).success,
    ).toBe(false)
    expect(
      conversationSendInputSchema.safeParse({
        sessionId: uuid(801),
        clientMessageId: uuid(804),
        content: '',
        expectedCommentsRevision: 0,
        commentIds: [],
        freezeDrafts: true,
        resendFreshFromRunId: uuid(803),
      }).success,
    ).toBe(false)

    expect(
      conversationSendInputSchema.safeParse({ ...baseSend, independentReview: true }).success,
    ).toBe(true)
    expect(
      conversationSendInputSchema.safeParse({
        ...baseSend,
        independentReview: true,
        resumeFromRunId: uuid(803),
      }).success,
    ).toBe(false)
    for (const contextMode of ['clean_brief', 'incremental_handoff', 'brief_on_demand']) {
      expect(
        delegateRoleInputSchema.safeParse({
          roleSlug: 'advisor',
          goal: 'Inspect',
          doneCriteria: 'Report',
          contextMode,
        }).success,
      ).toBe(false)
    }
    const writer = { roleId: uuid(806), capability: 'write', turnWriteAccess: 'write' } as const
    const reader = {
      roleId: uuid(807),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
    } as const
    expect(resolveRoleExecutionPolicy({ ...writer, invocation: { kind: 'direct' } })).toMatchObject(
      { threadMode: 'role_session', contextMode: 'incremental_handoff', syncWorkspace: true },
    )
    expect(
      resolveRoleExecutionPolicy({ ...writer, invocation: { kind: 'delegated' } }),
    ).toMatchObject({
      threadMode: 'role_session',
      contextMode: 'brief_on_demand',
      historyAccess: 'session_history',
      syncWorkspace: true,
    })
    expect(
      resolveRoleExecutionPolicy({
        ...writer,
        invocation: { kind: 'delegated' },
        collaborationStage: 'repair',
      }),
    ).toMatchObject({ contextMode: 'brief_on_demand', historyAccess: 'workflow' })
    expect(
      resolveRoleExecutionPolicy({ ...reader, invocation: { kind: 'delegated' } }),
    ).toMatchObject({
      contextMode: 'clean_brief',
      historyAccess: 'none',
      persistNativeThread: true,
      syncWorkspace: false,
    })
    expect(
      resolveRoleExecutionPolicy({
        ...reader,
        invocation: { kind: 'delegated', resumeDelegationId: uuid(805) },
      }),
    ).toMatchObject({
      threadMode: 'resume_delegation',
      syncWorkspace: true,
      contextMode: 'clean_brief',
    })
    expect(
      resolveRoleExecutionPolicy({
        ...reader,
        invocation: { kind: 'direct', independentReview: true },
      }),
    ).toMatchObject({
      threadMode: 'fresh_thread',
      syncWorkspace: false,
      contextMode: 'clean_brief',
    })
    expect(
      resolveRoleExecutionPolicy({
        ...reader,
        roleId: 'lead',
        invocation: { kind: 'lead_clarification' },
      }),
    ).toMatchObject({
      threadMode: 'fresh_thread',
      persistNativeThread: false,
      historyAccess: 'none',
    })
    expect(
      resolveRoleExecutionPolicy({ ...reader, roleId: 'lead', invocation: { kind: 'lead' } }),
    ).toMatchObject({ threadMode: 'role_session', contextMode: 'incremental_handoff' })
    for (const invocation of [
      { kind: 'direct', independentReview: true },
      { kind: 'direct', resumeFromRunId: uuid(803) },
      { kind: 'delegated', resumeDelegationId: uuid(804) },
    ] as const)
      expect(resolveRoleExecutionPolicy({ ...writer, invocation }).ok).toBe(false)
    expect(
      resolveRoleExecutionPolicy({
        ...reader,
        invocation: { kind: 'direct', independentReview: true, resumeFromRunId: uuid(803) },
      }).ok,
    ).toBe(false)
    // Direct non-Lead read-only role persists in main session, stays ephemeral in side chat / strictFrozenReadOnly.
    const directReadOnly = resolveRoleExecutionPolicy({
      roleId: uuid(810),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct' },
    })
    expect(directReadOnly).toEqual({
      ok: true,
      threadMode: 'fresh_thread',
      rolePersistence: 'ephemeral_cold',
      contextMode: 'incremental_handoff',
      syncWorkspace: true,
      historyAccess: 'session_history',
      persistNativeThread: true,
    })
    const directSideChat = resolveRoleExecutionPolicy({
      roleId: uuid(810),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct' },
      isSideChat: true,
    })
    expect(directSideChat.ok && directSideChat.persistNativeThread).toBe(false)
    const directStrictFrozen = resolveRoleExecutionPolicy({
      roleId: uuid(810),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct' },
      strictFrozenReadOnly: true,
    })
    expect(directStrictFrozen.ok && directStrictFrozen.persistNativeThread).toBe(false)
    // Delegated read-only specialist under a frozen workflow (/plan) must stay non-persisted and forbid resume.
    const delegatedStrictFrozenFresh = resolveRoleExecutionPolicy({
      roleId: uuid(810),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'delegated' },
      strictFrozenReadOnly: true,
    })
    expect(delegatedStrictFrozenFresh.ok && delegatedStrictFrozenFresh.persistNativeThread).toBe(
      false,
    )
    const delegatedStrictFrozenResume = resolveRoleExecutionPolicy({
      roleId: uuid(810),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'delegated', resumeDelegationId: uuid(803) },
      strictFrozenReadOnly: true,
    })
    expect(delegatedStrictFrozenResume.ok).toBe(false)

    // Standalone read-only turn on a writable role stays non-persisted and rejects resumeFromRunId.
    const writeRoleReadOnly = resolveRoleExecutionPolicy({
      roleId: uuid(811),
      capability: 'write',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct' },
    })
    expect(writeRoleReadOnly.ok && writeRoleReadOnly.persistNativeThread).toBe(false)
    const writeRoleResume = resolveRoleExecutionPolicy({
      roleId: uuid(811),
      capability: 'write',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct', resumeFromRunId: uuid(803) },
    })
    expect(writeRoleResume.ok).toBe(false)

    // Direct read-only resume resolves to resume_delegation + clean_brief + persisted thread.
    const directResumed = resolveRoleExecutionPolicy({
      roleId: uuid(810),
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct', resumeFromRunId: uuid(803) },
    })
    expect(directResumed).toEqual({
      ok: true,
      threadMode: 'resume_delegation',
      rolePersistence: 'ephemeral_cold',
      contextMode: 'clean_brief',
      syncWorkspace: true,
      historyAccess: 'none',
      persistNativeThread: true,
    })
  })
})

describe('Delegation approval prompts', () => {
  it('allows only one-time consent for every prior-write risk', () => {
    const promptId = 'one'
    for (const baseKind of [undefined, 'write_git', 'limit_exceeded', 'write_non_git'] as const) {
      for (const noGitUndo of [true, undefined] as const) {
        if (baseKind === 'write_git' && noGitUndo) continue
        const prompt = roleDelegationApprovalPromptSchema.parse({
          promptId,
          baseKind,
          noGitUndo,
          unconfirmedPriorWrite: true,
        })
        expect(allowedDecisionsForApprovalPrompt(prompt)).toEqual(['allow_once', 'decline'])
      }
    }
    expect(
      roleDelegationApprovalPromptSchema.safeParse({
        promptId,
        baseKind: 'write_git',
        noGitUndo: true,
        unconfirmedPriorWrite: true,
      }).success,
    ).toBe(false)
    expect(
      roleDelegationApprovalPromptSchema.safeParse({ promptId, noGitUndo: true }).success,
    ).toBe(false)
    expect(
      roleDelegationApprovalPromptSchema.safeParse({
        promptId,
        unconfirmedPriorWrite: true,
        risk: { fingerprint: 'private' },
      }).success,
    ).toBe(false)
    for (const baseKind of ['read_only_ask', 'write_git'] as const)
      expect(allowedDecisionsForApprovalPrompt({ promptId, baseKind })).toEqual([
        'allow_once',
        'allow_session',
        'decline',
      ])
    expect(allowedDecisionsForApprovalPrompt({ promptId, baseKind: 'limit_exceeded' })).toEqual([
      'allow_once',
      'disable_limit_and_allow',
      'decline',
    ])
    expect(allowedDecisionsForApprovalPrompt({ promptId, baseKind: 'write_non_git' })).toEqual([
      'allow_once',
      'decline',
    ])
  })

  it('binds approval decisions exclusively to prompt IDs', () => {
    const target = { sessionId: uuid(800), delegationId: uuid(801) }
    for (const decision of ['allow_once', 'allow_session', 'decline', 'disable_limit_and_allow']) {
      for (const expectedPromptId of [undefined, '', 'x'.repeat(65)]) {
        expect(
          roleDelegationRespondInputSchema.safeParse({ ...target, decision, expectedPromptId })
            .success,
        ).toBe(false)
      }
      expect(
        roleDelegationRespondInputSchema.safeParse({ ...target, decision, expectedPromptId: 'id' })
          .success,
      ).toBe(true)
    }
    for (const response of [
      { decision: 'cancel_waiting_write' },
      { decision: 'skip_queued' },
      { decision: 'retry_resume' },
      { decision: 'answer_clarification', answer: 'ok' },
      { decision: 'answer_clarification', answer: { optionIndex: 0 } },
    ]) {
      expect(roleDelegationRespondInputSchema.safeParse({ ...target, ...response }).success).toBe(
        true,
      )
      expect(
        roleDelegationRespondInputSchema.safeParse({
          ...target,
          ...response,
          expectedPromptId: 'id',
        }).success,
      ).toBe(false)
    }
    expect(
      roleDelegationRespondInputSchema.safeParse({ ...target, decision: 'answer_clarification' })
        .success,
    ).toBe(false)
  })
})

describe('collaborationSessionSchema latestUserPromptPreview', () => {
  const baseSession = {
    id: uuid(901),
    projectId: uuid(902),
    title: 'Hover preview session',
    titleSource: 'user' as const,
    status: 'idle' as const,
    activity: { state: 'idle' as const },
    hasUnread: false,
    settings: {
      lead: { agentId: 'codex' as const, model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('claude')],
    },
    settingsRevision: 1,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  }

  it('accepts omitted or 1..240 char latestUserPromptPreview and rejects empty or oversized values', () => {
    expect(collaborationSessionSchema.safeParse(baseSession).success).toBe(true)
    expect(
      collaborationSessionSchema.safeParse({ ...baseSession, latestUserPromptPreview: 'a' })
        .success,
    ).toBe(true)
    expect(
      collaborationSessionSchema.safeParse({
        ...baseSession,
        latestUserPromptPreview: 'x'.repeat(240),
      }).success,
    ).toBe(true)
    expect(
      collaborationSessionSchema.safeParse({ ...baseSession, latestUserPromptPreview: '' }).success,
    ).toBe(false)
    expect(
      collaborationSessionSchema.safeParse({
        ...baseSession,
        latestUserPromptPreview: 'x'.repeat(241),
      }).success,
    ).toBe(false)
  })
})

describe('rpcResultSchema caching and appErrorSchema invariants', () => {
  it('memoizes rpcResultSchema per value schema and keeps appErrorSchema codes unique', () => {
    const valueSchema = z.strictObject({ count: z.number().int() })
    const first = rpcResultSchema(valueSchema)
    const second = rpcResultSchema(valueSchema)
    expect(second).toBe(first)
    expect(first.safeParse({ ok: true, value: { count: 3 } }).success).toBe(true)
    expect(
      first.safeParse({ ok: false, error: { code: 'VALIDATION', message: 'bad' } }).success,
    ).toBe(true)
    expect(
      first.safeParse({ ok: true, error: { code: 'VALIDATION', message: 'bad' } }).success,
    ).toBe(false)
    const codes = appErrorSchema.shape.code.options
    expect(new Set(codes).size).toBe(codes.length)
  })

  it('guarantees admitted collaboration review outputs always satisfy collaborationReviewObservationSchema with identical key order and trimming', () => {
    const samples: unknown[] = [
      { verdict: 'accepted' },
      {
        verdict: 'changes_requested',
        findings: [
          {
            id: 'finding-1',
            severity: 'high',
            blocking: true,
            title: `  ${'Long finding title '.repeat(20)}  `,
            body: '  evictOldestDelta reads undefined after destroy.  ',
            recommendation: '  Bail out when instance identity no longer matches.  ',
            location: {
              file: './apps/desktop/src/utility/terminal/terminal-worker.ts',
              startLine: 230,
              endLine: 249,
            },
          },
          {
            severity: 'low',
            blocking: false,
            title: 'Non-blocking note',
            body: 'Keep location optional.',
            recommendation: 'No urgent change.',
          },
        ],
      },
      {
        verdict: 'needs_user',
        questions: [
          {
            prompt: '  Keep strict WAL FULL?  ',
            selection: 'single',
            options: [
              { label: '  Yes (Recommended)  ', description: '  Zero data loss  ' },
              { label: '  No  ' },
            ],
          },
        ],
      },
      { verdict: 'changes_requested', findings: [] },
    ]
    for (const sample of samples) {
      const admitted = admitCollaborationReviewInput(sample)
      expect(admitted.ok).toBe(true)
      const parsed = collaborationReviewObservationSchema.safeParse(
        admitted.ok ? admitted.data : undefined,
      )
      expect(parsed.success).toBe(true)
      expect(JSON.stringify(admitted.ok ? admitted.data : null)).toBe(
        JSON.stringify(parsed.success ? parsed.data : undefined),
      )
    }
    const keptCheck = admitCollaborationReviewInput(samples[1])
    expect(keptCheck.ok && keptCheck.data.findings?.length).toBe(2)
    expect(keptCheck.ok && keptCheck.data.findings?.[0]?.location?.file).toBe(
      'apps/desktop/src/utility/terminal/terminal-worker.ts',
    )
    expect(keptCheck.ok && (keptCheck.data.findings?.[0]?.title.length ?? 0)).toBeLessThanOrEqual(
      240,
    )
  })
})
