import { describe, expect, it } from 'vitest'

import {
  diagnosticEventSchema,
  diagnosticRecordSchema,
  diagnosticRequestTypeSchema,
  LOG_RECORD_BYTES,
  sourceReadDiagnosticSchema,
  sourceReadCallIdentity,
  transcriptScrollDiagnosticInputSchema,
} from './diagnostics.js'
import { utilityRequestSchema } from './index.js'

const randomUUID = (): string => '00000000-0000-4000-8000-000000000001'
const catalogIdentity = {
  reason: 'missing',
  initialPresent: false,
  refreshed: true,
  captureExited: false,
  captureClosed: false,
  cleanupExited: true,
  cleanupClosed: false,
  pidZero: 'ESRCH',
  groupZero: 'ESRCH',
} as const

describe('Diagnostic trust contract', () => {
  it('bounds conflict evidence and excludes raw delegation details', () => {
    const blocked = { operation: 'delegation', scope: 'run', phase: 'blocked', level: 'warn' }
    const settlement = {
      ...blocked,
      delegationStage: 'settlement',
      delegationReason: 'brief_conflict',
    }
    const outcome = {
      kind: 'blocked',
      conflictCount: 2,
      changedFileCount: 1,
      workspaceEvidence: 'recorded',
      writeUsed: 2,
    }
    expect(
      diagnosticEventSchema.safeParse({
        ...blocked,
        delegationStage: 'admit',
        delegationReason: 'duplicate_brief_conflict',
      }).success,
    ).toBe(true)
    for (const evidence of [
      {},
      { workspaceEvidence: 'none', changedFileCount: 0 },
      { workspaceEvidence: 'unavailable', changedFileCount: null },
    ]) {
      const parsed = diagnosticEventSchema.parse({
        ...settlement,
        delegationOutcome: { ...outcome, ...evidence },
      })
      expect(new TextEncoder().encode(JSON.stringify(parsed)).byteLength).toBeLessThan(
        LOG_RECORD_BYTES,
      )
    }
    for (const invalid of [
      { conflictCount: 3 },
      { workspaceEvidence: 'none' },
      { changedFileCount: 0 },
      { changedFileCount: null },
      { brief: 'secret' },
      { path: '/private' },
      { roleSlug: 'custom' },
    ]) {
      expect(
        diagnosticEventSchema.safeParse({
          ...settlement,
          delegationOutcome: { ...outcome, ...invalid },
        }).success,
      ).toBe(false)
    }
  })

  it('only accepts bounded direct fan-out summaries and classified dispatch failures', () => {
    const base = { operation: 'delegation', operationId: randomUUID() }
    const batch = {
      kind: 'direct',
      targets: 4,
      sharedTargets: 3,
      historySelections: 1,
      snapshotBytes: 32768,
      throughSequence: -1,
      imageCount: 4,
    }
    const failure = {
      kind: 'direct',
      stage: 'create_run',
      reason: 'run_conflict',
      targetOrdinal: 3,
      runCreated: false,
    }
    for (const event of [
      {
        ...base,
        delegationStage: 'fanout_prepare',
        phase: 'completed',
        level: 'debug',
        fanoutPreparation: batch,
      },
      {
        ...base,
        delegationStage: 'fanout_dispatch',
        phase: 'failed',
        level: 'warn',
        fanoutPreparation: failure,
      },
    ]) {
      const parsed = diagnosticEventSchema.parse(event)
      expect(new TextEncoder().encode(JSON.stringify(parsed)).byteLength).toBeLessThanOrEqual(
        LOG_RECORD_BYTES,
      )
      for (const extra of [
        { roleSlug: 'secret' },
        { displayName: 'secret' },
        { message: 'secret' },
        { path: 'secret' },
        { grant: 'secret' },
        { reason: 'raw' },
        { targetOrdinal: 0 },
        { historySelections: 2 },
      ]) {
        expect(
          diagnosticEventSchema.safeParse({
            ...event,
            fanoutPreparation: { ...event.fanoutPreparation, ...extra },
          }).success,
        ).toBe(false)
      }
    }
  })
  it('accepts bounded delivery facts and rejects private or unclassified context', () => {
    const event = { operation: 'context_delivery', phase: 'started', level: 'info' }
    const facts = {
      invocation: 'delegated',
      threadMode: 'role_session',
      contextMode: 'brief_on_demand',
      rolePersistence: 'persistent',
      historyAccess: 'session_history',
      afterSequence: -1,
      throughSequence: 42,
      workspaceBasis: 'role_session',
      workspaceCoverage: 'complete',
      workspaceAfterJournalSeq: 1,
      workspaceThroughJournalSeq: 99,
      peerRunCount: 2,
      peerFileCount: 3,
      rootImageCount: 0,
    }
    const parsed = diagnosticEventSchema.parse({ ...event, contextDelivery: facts })
    expect(new TextEncoder().encode(JSON.stringify(parsed)).byteLength).toBeLessThanOrEqual(
      LOG_RECORD_BYTES,
    )
    for (const field of [
      { path: 'private' },
      { brief: 'private' },
      { content: 'private' },
      { grant: 'token' },
      { failure: 'raw' },
      { peerFileCount: -1 },
      { workspaceAfterJournalSeq: -2 },
    ])
      expect(
        diagnosticEventSchema.safeParse({ ...event, contextDelivery: { ...facts, ...field } })
          .success,
      ).toBe(false)
  })
  it('accepts only classified protocol anomalies without message or reason text', () => {
    const event = { operation: 'send', phase: 'completed', level: 'warn' }
    const metadata = {
      audience: 'direct',
      tag: 'outcome',
      form: 'unexpected_audience',
      strictAccepted: true,
      displayHidden: true,
      resumed: false,
    }
    expect(diagnosticEventSchema.safeParse({ ...event, protocolAnomaly: metadata }).success).toBe(
      true,
    )
    for (const extra of [
      { text: 'raw' },
      { reason: 'private' },
      { form: 'other' },
      { resumed: 1 },
    ]) {
      expect(
        diagnosticEventSchema.safeParse({
          ...event,
          protocolAnomaly: { ...metadata, ...extra },
        }).success,
      ).toBe(false)
    }
  })

  it('accepts only closed information refusal reasons without field values', () => {
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'send',
        phase: 'blocked',
        inputAdviceResult: 'stale',
      }).success,
    ).toBe(true)
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'send',
        phase: 'blocked',
        inputAdviceResult: randomUUID(),
      }).success,
    ).toBe(false)
    for (const informationAdviceRefusal of [
      'missing_field',
      'unavailable_field',
      'field_mismatch',
      'host_validation',
    ])
      expect(
        diagnosticEventSchema.safeParse({
          operation: 'send',
          phase: 'blocked',
          informationAdviceRefusal,
        }).success,
      ).toBe(true)
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'send',
        phase: 'blocked',
        informationAdviceRefusal: randomUUID(),
      }).success,
    ).toBe(false)
  })
  it.each([
    { reason: 'private-output' },
    { initialPresent: 'private-output' },
    { pidZero: '/private/credential/path' },
    { pid: 1234 },
    { env: 'private-output' },
  ])('rejects unreviewed identity facts $reason$initialPresent$pidZero$pid$env', (extra) => {
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'ipc',
        phase: 'failed',
        settingsCatalogFailure: 'root_identity',
        settingsCatalogIdentity: { ...catalogIdentity, ...extra },
      }).success,
    ).toBe(false)
  })
  it('accepts structured code_intelligence diagnostics and rejects unsafe extra fields', () => {
    const valid = diagnosticEventSchema.parse({
      operation: 'code_intelligence',
      phase: 'timeout',
      level: 'warn',
      durationMs: 45_010,
      code: 'TIMEOUT',
      codeIntelligence: {
        serverId: 'typescript',
        engineKind: 'ts-legacy',
        stage: 'query',
        queryKind: 'hover',
        outcome: 'timeout',
        cold: true,
        acquireMs: 1200,
        remoteRestricted: true,
      },
    })
    expect(valid.operation).toBe('code_intelligence')
    expect(valid.codeIntelligence?.acquireMs).toBe(1200)

    expect(
      diagnosticEventSchema.safeParse({
        operation: 'code_intelligence',
        phase: 'failed',
        codeIntelligence: {
          serverId: 'typescript',
          stage: 'query',
          outcome: 'failed',
          relativePath: 'src/secret.ts',
        },
      }).success,
    ).toBe(false)
  })

  it('has a fixed safe name for every accepted Utility operation', () => {
    const names = utilityRequestSchema.options.map((option) => option.shape.type.value)
    expect(new Set(diagnosticRequestTypeSchema.options)).toEqual(new Set(names))
  })

  it.each([
    'body',
    'message',
    'stack',
    'params',
    'result',
    'stdout',
    'stderr',
    'env',
    'url',
    'authorization',
  ])('rejects arbitrary %s payloads', (key) => {
    expect(
      diagnosticEventSchema.safeParse({ operation: 'ipc', phase: 'failed', [key]: 'private-data' })
        .success,
    ).toBe(false)
  })

  it.each([
    { planStage: 'private-stage' },
    { planReason: 'private-body' },
    { planCapture: { code: 'hook_prompt_missing', tool: 'Write', phase: 'begin', path: 'secret' } },
    { planCapture: { code: 'private-body', tool: 'Write', phase: 'begin' } },
    { planCapture: { code: 'hook_prompt_missing', tool: 'private-tool', phase: 'begin' } },
    { planCapture: { code: 'hook_prompt_missing', tool: 'Write', phase: 'private-phase' } },
    { requestType: 'arbitrary-user-text' },
    { nativeMethod: 'method-with-a-token' },
    { nativeErrorCode: 'secret' },
    { nativeErrorCode: 1.5 },
    { nativeErrorCode: 2 ** 40 },
    { executorId: '/private/native/path' },
    { failureSource: 'arbitrary-output' },
    { settingsCatalogPhase: '/private/configuration/path' },
    { settingsCatalogFailure: 'private-native-output' },
  ])(
    'rejects unsafe diagnostic metadata $requestType$nativeMethod$nativeErrorCode$executorId$failureSource',
    (metadata) => {
      expect(
        diagnosticEventSchema.safeParse({ operation: 'ipc', phase: 'failed', ...metadata }).success,
      ).toBe(false)
    },
  )

  it('keeps a fully populated error below the record budget with all identifiers', () => {
    const event = diagnosticEventSchema.parse({
      operation: 'process',
      planStage: 'submission',
      planReason: 'submission_hook_unverified',
      planCapture: { code: 'history_binding_missing', tool: 'ExitPlanMode', phase: 'success' },
      scope: 'request',
      phase: 'blocked',
      level: 'warn',
      requestType: 'workspace-changes.file-read.request',
      nativeMethod: 'thread/resume',
      nativeErrorCode: -32600,
      failureSource: 'native_rpc_rejection',
      settingsCatalogPhase: 'claude_close',
      settingsCatalogFailure: 'root_identity',
      settingsCatalogIdentity: catalogIdentity,
      executorId: randomUUID(),
      operationId: randomUUID(),
      sessionId: randomUUID(),
      runId: randomUUID(),
      agentId: 'codex',
      cliVersion: '99999.99999.99999',
      durationMs: Number.MAX_SAFE_INTEGER,
      count: Number.MAX_SAFE_INTEGER,
      pid: 0x7fffffff,
      exitCode: -0x7fffffff,
      code: 'native_rpc_rejected',
      sourceRead: {
        version: 'source-read-failure-v1',
        form: 'nativeRoot',
        source: 'handoff_sources',
        offset: Number.MAX_SAFE_INTEGER,
        nativeCallSha256: 'a'.repeat(64),
        requestSha256: 'b'.repeat(64),
        entryOwner: 'passed',
        rootBinding: 'passed',
        currentBeforeRead: 'passed',
        readerEntered: true,
        stage: 'repository_scope',
      },
    })
    const bytes =
      new TextEncoder().encode(
        JSON.stringify({
          ...event,
          timestamp: new Date().toISOString(),
          identity: {
            launchId: randomUUID(),
            process: 'utility',
            pid: 1234,
            appVersion: '99999.99999.99999',
          },
        }),
      ).length + 1
    expect(bytes).toBeLessThan(LOG_RECORD_BYTES)
  })
})

it('source failure metadata rejects private fields and unsafe cursor/identity inputs', () => {
  const safe = {
    version: 'source-read-failure-v1',
    form: 'nativeRoot',
    source: 'inputs',
    offset: 0,
    nativeCallSha256: null,
    requestSha256: null,
    entryOwner: 'passed',
    rootBinding: 'passed',
    currentBeforeRead: 'passed',
    readerEntered: true,
    stage: 'repository_scope',
  }
  expect(sourceReadDiagnosticSchema.safeParse(safe).success).toBe(true)
  for (const extra of [
    { source: 'private-credential' },
    { source: 'search', requestSha256: 'a'.repeat(64) },
    { source: 'session_history', query: 'private' },
    { part: 'other_image' },
    { imageDeliveredBytes: 512 * 1024 + 1 },
    { data: 'private' },
    { cache: 'secret' },
    { reason: 'private' },
    { queueWaitMs: -1 },
    { offset: -1 },
    { offset: 1.5 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { stage: 'private-error' },
    { grant: 'secret' },
    { nativeCallSha256: 'raw-call-id' },
    { body: 'private-body' },
  ])
    expect(sourceReadDiagnosticSchema.safeParse({ ...safe, ...extra }).success).toBe(false)
  for (const value of ['', 'x'.repeat(1025), null, 1, {}])
    expect(sourceReadCallIdentity('thread', 'turn', value)).toBeUndefined()
  expect(sourceReadCallIdentity('a', 'bc', 'd')).not.toBe(sourceReadCallIdentity('ab', 'c', 'd'))
})

it('enforces redacted settlement metadata and fanoutTelemetry partial+blocked <= completed invariants (M3b 30)', () => {
  expect(
    diagnosticEventSchema.safeParse({
      operation: 'delegation',
      phase: 'completed',
      delegationOutcomeKind: 'partial',
      hasOutcomeReason: true,
    }).success,
  ).toBe(true)
  // Raw reason text or length fields must be strictly rejected.
  for (const forbidden of [
    { outcomeReason: 'SECRET_REASON_SENTINEL_991' },
    { outcomeReasonChars: 24 },
  ]) {
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'delegation',
        phase: 'completed',
        delegationOutcomeKind: 'partial',
        hasOutcomeReason: true,
        ...forbidden,
      }).success,
    ).toBe(false)
  }
  // fanoutTelemetry rejects partialCount + blockedCount > completedCount.
  expect(
    diagnosticEventSchema.safeParse({
      operation: 'delegation',
      phase: 'completed',
      fanoutTelemetry: {
        fanoutBatchId: randomUUID(),
        totalSiblings: 2,
        completedCount: 1,
        partialCount: 1,
        blockedCount: 1,
        failedCount: 1,
        declinedCount: 0,
        cancelledCount: 0,
      },
    }).success,
  ).toBe(false)

  // M4: triageFailure diagnostics accept controlled enums and reject raw text fields.
  expect(
    diagnosticEventSchema.safeParse({
      operation: 'delegation',
      phase: 'failed',
      triageFailure: {
        batchId: randomUUID(),
        stage: 'output',
        reason: 'invalid_output',
      },
    }).success,
  ).toBe(true)
  expect(
    diagnosticEventSchema.safeParse({
      operation: 'delegation',
      phase: 'failed',
      triageFailure: {
        batchId: randomUUID(),
        stage: 'output',
        reason: 'invalid_output',
        rawOutput: 'secret model prose',
      },
    }).success,
  ).toBe(false)

  // R10: sendTiming strictly accepts bounded non-negative int durations and rejects unknown/invalid fields.
  expect(
    diagnosticEventSchema.safeParse({
      operation: 'send',
      scope: 'run',
      phase: 'completed',
      sendTiming: {
        freshnessMs: 2,
        writesStartMs: 45,
        adapterMs: 12,
        turnStartedMs: 90,
        firstDeltaMs: 240,
      },
    }).success,
  ).toBe(true)
  expect(
    diagnosticEventSchema.safeParse({
      operation: 'send',
      scope: 'run',
      phase: 'completed',
      sendTiming: {
        freshnessMs: 0,
        readOnlyBaselineMs: 15,
      },
    }).success,
  ).toBe(true)
  for (const invalidSendTiming of [
    { freshnessMs: -1 },
    { writesStartMs: 12.5 },
    { firstDeltaMs: '100' },
    { extraField: 1 },
  ]) {
    expect(
      diagnosticEventSchema.safeParse({
        operation: 'send',
        scope: 'run',
        phase: 'completed',
        sendTiming: invalidSendTiming,
      }).success,
    ).toBe(false)
  }

  // Transcript scroll jump diagnostics: worst-case 10-entry record must strictly fit within LOG_RECORD_BYTES and reject free text.
  const worstCaseTraceEntry = {
    dt: -600_000,
    op: 'layout_clamp_reconcile',
    m: 'gap_or_visibility',
    d: 'older',
    top: -100_000_000,
    vOff: -100_000_000,
    sh: -100_000_000,
    ch: 1_000_000,
    r0: 1_000_000,
    r1: 1_000_000,
    idx: 1_000_000,
    seq: 1_000_000,
    aSeq: 1_000_000,
    aOff: -100_000_000,
    oSz: 1_000_000,
    nSz: 1_000_000,
    dSz: -100_000_000,
    fl: 1023,
  } as const
  const worstCaseScrollJump = {
    kind: 'unexplained_upward_scroll',
    mode: 'gap_or_visibility',
    dir: 'older',
    top: -100_000_000,
    prevTop: -100_000_000,
    vOff: -100_000_000,
    sh: -100_000_000,
    prevSh: -100_000_000,
    ch: 1_000_000,
    listOff: 1_000_000,
    msgs: 1_000_000,
    rows: 1_000_000,
    oldSeq: 1_000_000,
    newSeq: 1_000_000,
    r0: 1_000_000,
    r1: 1_000_000,
    aIdx: 1_000_000,
    aSeq: 1_000_000,
    aExpOff: -100_000_000,
    aActOff: -100_000_000,
    unmeasAbove: 1_000_000,
    dropped: 1_000_000,
    trace: Array.from({ length: 10 }, () => ({ ...worstCaseTraceEntry })),
  } as const
  const parsedInput = transcriptScrollDiagnosticInputSchema.parse({
    sessionId: randomUUID(),
    ...worstCaseScrollJump,
  })
  expect(parsedInput.trace).toHaveLength(10)
  const worstCaseRecord = diagnosticRecordSchema.parse({
    operation: 'renderer',
    phase: 'completed',
    level: 'warn',
    code: 'STARTUP_FAILURE_DISPLAY_FAILED',
    sessionId: randomUUID(),
    timestamp: '2026-12-25T17:35:26.123Z',
    identity: {
      launchId: randomUUID(),
      appVersion: '99999.99999.99999',
      process: 'renderer',
      pid: 2_147_483_647,
    },
    scrollJump: worstCaseScrollJump,
  })
  expect(
    new TextEncoder().encode(JSON.stringify(worstCaseRecord)).byteLength + 1,
  ).toBeLessThanOrEqual(LOG_RECORD_BYTES)
  expect(
    transcriptScrollDiagnosticInputSchema.safeParse({
      ...worstCaseScrollJump,
      trace: Array.from({ length: 11 }, () => ({ ...worstCaseTraceEntry })),
    }).success,
  ).toBe(false)
  for (const extra of [
    { content: 'secret' },
    { message: 'secret' },
    { rowKey: 'msg:1' },
    { path: '/private' },
    { quote: 'secret' },
  ]) {
    expect(
      transcriptScrollDiagnosticInputSchema.safeParse({ ...worstCaseScrollJump, ...extra }).success,
    ).toBe(false)
    expect(
      transcriptScrollDiagnosticInputSchema.safeParse({
        ...worstCaseScrollJump,
        trace: [{ ...worstCaseTraceEntry, ...extra }],
      }).success,
    ).toBe(false)
  }
})
