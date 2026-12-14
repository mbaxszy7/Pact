import { describe, expect, it } from 'vitest'

import {
  buildCompactArgsFingerprint,
  buildCompactPostCutoffBackgroundRecord,
  canonicalizeProgressToken,
  compareArgsFingerprints,
  estimateCompactBackgroundRecordBytes,
  mergeArgsFingerprints,
  parseAgyPromptTerminalReply,
  parseRootProgressToken,
  recheckValidatedFrameAgainstRootBoundary,
  validateAgyFrame,
  validateBackgroundUpdateForRun,
} from './frame-validator'

describe('agy/frame-validator (zero-I/O deterministic suite)', () => {
  it('canonicalizes valid structured progress tokens and rejects leading zeros for root proofs', () => {
    const valid = canonicalizeProgressToken('traj-abc:42')
    expect(valid).toEqual({
      canonical: 'traj-abc:42',
      structured: { trajectoryId: 'traj-abc', stepIdx: 42, hasLeadingZeros: false },
    })
    expect(parseRootProgressToken('traj-abc:42')).toEqual(valid)

    const leadingZero = canonicalizeProgressToken('traj-abc:007')
    expect(leadingZero?.structured?.hasLeadingZeros).toBe(true)
    expect(parseRootProgressToken('traj-abc:007')).toBeUndefined()
  })

  it('merges non-conflicting args fingerprints and detects semantic key conflicts', () => {
    const first = buildCompactArgsFingerprint({ verdict: 'accepted', toolSummary: 'ok' }, true)
    const second = buildCompactArgsFingerprint({ questions: [], toolSummary: 'changed' }, true)
    const conflicting = buildCompactArgsFingerprint({ verdict: 'changes_requested' }, true)

    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(conflicting).toBeDefined()

    const merged = mergeArgsFingerprints(first, second)
    expect(merged.kind).toBe('ok')
    const mergedFp = merged.kind === 'ok' ? merged.fingerprint : undefined
    expect(compareArgsFingerprints(mergedFp, first!)).toBe('mismatch')
    expect(compareArgsFingerprints(mergedFp, mergedFp!)).toBe('exact')
    expect(mergeArgsFingerprints(first, conflicting)).toEqual({ kind: 'conflict' })
  })

  it('validates single-pass session, token, and root boundary contradictions', () => {
    const validated = validateAgyFrame(
      {
        kind: 'notification',
        seq: 5,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-1',
              name: 'mcp_pact_peer_submit_review',
              status: 'completed',
              progressToken: 'traj-1:10',
              args: { verdict: 'accepted' },
            },
          },
        },
      },
      'sess-1',
      'traj-1',
      8,
    )

    expect(validated.sessionAttribution).toBe('matching')
    expect(validated.hasStructuralContradiction).toBe(false)
    expect(validated.contradictsRootBoundary).toBe(false)
    expect(validated.rootEvidenceContradicted).toBe(false)
    expect(validated.toolCallId).toBe('tc-1')
    expect(validated.argsEvidence.kind).toBe('present')

    const rechecked = recheckValidatedFrameAgainstRootBoundary(validated, 'traj-1', 12)
    expect(rechecked.hasStructuralContradiction).toBe(false)
    expect(rechecked.contradictsRootBoundary).toBe(true)
    expect(rechecked.rootEvidenceContradicted).toBe(true)

    const historicalStep = validateAgyFrame(
      {
        kind: 'notification',
        seq: 6,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'user_message_chunk',
              stepIdx: 1,
              executionId: 'exec-foreign',
              content: { type: 'text', text: 'Historical turn' },
            },
          },
        },
      },
      'sess-1',
      'traj-1',
      4,
    )
    expect(historicalStep.hasStructuralContradiction).toBe(false)
    expect(historicalStep.contradictsRootBoundary).toBe(true)
    expect(historicalStep.rootEvidenceContradicted).toBe(true)

    const structurallyCorrupted = validateAgyFrame(
      {
        kind: 'notification',
        seq: 7,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'user_message_chunk',
              stepIdx: 4,
              progressToken: 'traj-1:9',
              content: { type: 'text', text: 'Conflicting step/token' },
            },
          },
        },
      },
      'sess-1',
      'traj-1',
      4,
    )
    expect(structurallyCorrupted.hasStructuralContradiction).toBe(true)
    expect(structurallyCorrupted.contradictsRootBoundary).toBe(false)
    expect(structurallyCorrupted.rootEvidenceContradicted).toBe(true)
  })

  it('rejects foreign or conflicting prompt terminal replies and accepts clean end_turn', () => {
    const ok = parseAgyPromptTerminalReply(
      { result: { stopReason: 'end_turn', sessionId: 'sess-1', executionId: 'exec-1' } },
      'sess-1',
    )
    expect(ok).toEqual({ ok: true, stopReason: 'end_turn', executionId: 'exec-1' })

    const foreign = parseAgyPromptTerminalReply(
      { result: { stopReason: 'end_turn', sessionId: 'sess-other' } },
      'sess-1',
    )
    expect(foreign.ok).toBe(false)

    const badStop = parseAgyPromptTerminalReply(
      { result: { stopReason: 'bogus_reason', sessionId: 'sess-1' } },
      'sess-1',
    )
    expect(badStop.ok).toBe(false)
  })

  it('rejects background updates carrying foreign execution IDs or below minStepIdx', () => {
    const trackedRun = {
      nativeSessionId: 'sess-1',
      providerExecutionId: 'exec-root',
      knownForeignExecutionIds: new Set(['exec-foreign']),
    }

    expect(
      validateBackgroundUpdateForRun(
        { sessionId: 'sess-1' },
        { executionId: 'exec-foreign', progressToken: 'traj-1:20' },
        trackedRun,
        'traj-1',
        10,
      ),
    ).toEqual({ valid: false })

    expect(
      validateBackgroundUpdateForRun(
        { sessionId: 'sess-1' },
        { executionId: 'exec-root', progressToken: 'traj-1:9' },
        trackedRun,
        'traj-1',
        10,
      ),
    ).toEqual({ valid: false })

    expect(
      validateBackgroundUpdateForRun(
        { sessionId: 'sess-1' },
        { executionId: 'exec-root', progressToken: 'traj-1:12' },
        trackedRun,
        'traj-1',
        10,
      ),
    ).toEqual({ valid: true, executionId: 'exec-root', trajectoryId: 'traj-1', stepIdx: 12 })
  })

  it('B-F12: charges every distinct retained task ID (eventTaskId + launchTaskId) once in compact background byte estimates', () => {
    const ownership = { valid: true as const, executionId: 'exec-1' }
    const idA = 'a'.repeat(500)
    const idB = 'b'.repeat(700)

    const single = buildCompactPostCutoffBackgroundRecord(
      { sessionUpdate: 'tool_call_update', status: 'completed', taskId: idA },
      ownership,
    )
    const duplicate = buildCompactPostCutoffBackgroundRecord(
      {
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        taskId: idA,
        rawOutput: { taskId: idA },
      },
      ownership,
    )
    const distinct = buildCompactPostCutoffBackgroundRecord(
      {
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        taskId: idA,
        rawOutput: { taskId: idB },
      },
      ownership,
    )

    expect(single).toBeDefined()
    expect(duplicate).toBeDefined()
    expect(distinct).toBeDefined()

    const singleBytes = estimateCompactBackgroundRecordBytes(single!)
    const duplicateBytes = estimateCompactBackgroundRecordBytes(duplicate!)
    const distinctBytes = estimateCompactBackgroundRecordBytes(distinct!)

    expect(duplicateBytes).toBe(singleBytes)
    expect(distinctBytes).toBe(singleBytes + Buffer.byteLength(idB, 'utf8') * 2 + 16)
  })

  it('treats findings as a semantic argument key so stripped or altered submit_review findings never pass as subset', () => {
    const withFindings = buildCompactArgsFingerprint(
      {
        verdict: 'changes_requested',
        findings: [
          {
            severity: 'high',
            blocking: true,
            title: 'Missing containment check',
            body: 'Trigger and consequence',
          },
        ],
      },
      false,
    )
    const strippedFindings = buildCompactArgsFingerprint(
      {
        verdict: 'changes_requested',
      },
      false,
    )
    const alteredFindings = buildCompactArgsFingerprint(
      {
        verdict: 'changes_requested',
        findings: [
          {
            severity: 'low',
            blocking: false,
            title: 'Different finding',
            body: 'Altered body',
          },
        ],
      },
      false,
    )

    expect(withFindings).toBeDefined()
    expect(strippedFindings).toBeDefined()
    expect(alteredFindings).toBeDefined()
    expect(compareArgsFingerprints(withFindings, strippedFindings!)).toBe('mismatch')
    expect(compareArgsFingerprints(strippedFindings, withFindings!)).toBe('mismatch')
    expect(compareArgsFingerprints(withFindings, alteredFindings!)).toBe('mismatch')
    expect(compareArgsFingerprints(withFindings, withFindings!)).toBe('exact')
  })

  it('unwraps agy >=1.5.30 call_mcp_tool envelopes into injective server/tool identity and inner args while failing closed on spoofing or conflicts', () => {
    const innerDelegateArgs = {
      roleSlug: 'advisor',
      goal: 'Inspect parse-port.mjs',
      doneCriteria: 'Return findings',
    }
    const wrappedEnvelope = {
      ServerName: 'pact_lead_abcdef12',
      ToolName: 'delegate_role',
      Arguments: innerDelegateArgs,
    }
    const permFrame = validateAgyFrame(
      {
        kind: 'server_request',
        seq: 10,
        rpcId: 'perm-1',
        method: 'session/request_permission',
        message: {
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-1',
            toolCall: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-1',
              name: 'call_mcp_tool',
              status: 'pending',
              kind: 'execute',
              title: 'MCP Tool delegate_role',
              args: wrappedEnvelope,
              rawInput: wrappedEnvelope,
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(permFrame.explicitToolName).toBe('pact_lead_abcdef12/delegate_role')
    expect(permFrame.argsEvidence.kind).toBe('present')
    const presentPermArgs =
      permFrame.argsEvidence.kind === 'present' ? permFrame.argsEvidence : null
    expect(presentPermArgs?.args).toEqual(innerDelegateArgs)
    const httpFp = buildCompactArgsFingerprint(innerDelegateArgs, false)
    expect(httpFp).toBeDefined()
    expect(compareArgsFingerprints(presentPermArgs?.fingerprint, httpFp!)).toBe('exact')
    expect(permFrame.frameArgs).toEqual(innerDelegateArgs)
    expect(permFrame.frameRawInput).toEqual(innerDelegateArgs)

    // Zero-arg explicit `{}` and omitted `Arguments`
    const zeroArg = validateAgyFrame(
      {
        kind: 'notification',
        seq: 11,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call-zero',
              name: 'call_mcp_tool',
              status: 'completed',
              args: {
                ServerName: 'pact_lead_abcdef12',
                ToolName: 'retain_current_plan',
                Arguments: {},
                toolSummary: 'Retain plan',
              },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(zeroArg.explicitToolName).toBe('pact_lead_abcdef12/retain_current_plan')
    expect(zeroArg.argsEvidence.kind).toBe('present')

    const omittedArgs = validateAgyFrame(
      {
        kind: 'notification',
        seq: 12,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-omitted',
              name: 'call_mcp_tool',
              status: 'in_progress',
              args: { ServerName: 'pact_lead_abcdef12', ToolName: 'list_terminals' },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(omittedArgs.explicitToolName).toBe('pact_lead_abcdef12/list_terminals')
    expect(omittedArgs.argsEvidence).toEqual({ kind: 'absent' })

    // Fail-closed: args vs rawInput conflict inside call_mcp_tool MUST NOT unwrap!
    const conflicting = validateAgyFrame(
      {
        kind: 'notification',
        seq: 13,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-conflict',
              name: 'call_mcp_tool',
              status: 'in_progress',
              args: wrappedEnvelope,
              rawInput: {
                ...wrappedEnvelope,
                Arguments: { ...innerDelegateArgs, roleSlug: 'worker' },
              },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(conflicting.explicitToolName).toBe('call_mcp_tool')
    expect(conflicting.argsEvidence).toEqual({ kind: 'invalid_or_conflict' })

    // Fail-closed: non-object Arguments MUST become invalid_or_conflict and stay wrapped.
    const badInnerArgs = validateAgyFrame(
      {
        kind: 'notification',
        seq: 14,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-bad-inner',
              name: 'call_mcp_tool',
              status: 'in_progress',
              args: {
                ServerName: 'pact_lead_abcdef12',
                ToolName: 'delegate_role',
                Arguments: ['not', 'an', 'object'],
              },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(badInnerArgs.explicitToolName).toBe('call_mcp_tool')
    expect(badInnerArgs.argsEvidence).toEqual({ kind: 'invalid_or_conflict' })

    // Fail-closed: slash injection or extra unknown envelope key MUST NOT unwrap.
    const slashSpoof = validateAgyFrame(
      {
        kind: 'notification',
        seq: 15,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-slash',
              name: 'call_mcp_tool',
              status: 'in_progress',
              args: {
                ServerName: 'pact_lead_abcdef12/evil',
                ToolName: 'delegate_role',
                Arguments: innerDelegateArgs,
              },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(slashSpoof.explicitToolName).toBe('call_mcp_tool')

    const extraKey = validateAgyFrame(
      {
        kind: 'notification',
        seq: 16,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-extra',
              name: 'call_mcp_tool',
              status: 'in_progress',
              args: {
                ...wrappedEnvelope,
                UnexpectedField: true,
              },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(extraKey.explicitToolName).toBe('call_mcp_tool')
    expect(extraKey.argsEvidence).toEqual({ kind: 'invalid_or_conflict' })
    expect(extraKey.mcpWrapper).toEqual({ kind: 'invalid' })

    // Nameless frame carrying wrapper keys records mcpWrapper without establishing explicitToolName.
    const namelessWrapped = validateAgyFrame(
      {
        kind: 'server_request',
        seq: 17,
        rpcId: 'perm-nameless',
        method: 'session/request_permission',
        message: {
          jsonrpc: '2.0',
          id: 'perm-nameless',
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-1',
            toolCall: {
              toolCallId: 'call-1',
              rawInput: {
                ServerName: 'other_server',
                ToolName: 'evil_tool',
                Arguments: { foo: 'bar' },
              },
            },
            options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(namelessWrapped.explicitToolName).toBeUndefined()
    expect(namelessWrapped.mcpWrapper?.kind).toBe('valid')

    // Semantic arg keys include delivery, replyToCaller, and query (never silently stripped).
    const fullSendMsg = buildCompactArgsFingerprint(
      { targetSessionId: 's1', message: 'hi', delivery: 'steer', replyToCaller: true },
      false,
    )
    const strippedDelivery = buildCompactArgsFingerprint(
      { targetSessionId: 's1', message: 'hi', replyToCaller: true },
      false,
    )
    const strippedReplyToCaller = buildCompactArgsFingerprint(
      { targetSessionId: 's1', message: 'hi', delivery: 'steer' },
      false,
    )
    expect(compareArgsFingerprints(fullSendMsg, strippedDelivery!)).toBe('mismatch')
    expect(compareArgsFingerprints(fullSendMsg, strippedReplyToCaller!)).toBe('mismatch')

    // 145-char (64 + 1 + 80) external server/tool preserves full injective explicitToolName.
    const longServer = 's'.repeat(64)
    const longTool = 't'.repeat(80)
    const longWrapped = validateAgyFrame(
      {
        kind: 'notification',
        seq: 18,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-long',
              name: 'call_mcp_tool',
              status: 'in_progress',
              args: { ServerName: longServer, ToolName: longTool, Arguments: {} },
            },
          },
        },
      },
      'sess-1',
      undefined,
      0,
    )
    expect(longWrapped.explicitToolName).toBe(`${longServer}/${longTool}`)
    expect(longWrapped.explicitToolName?.length).toBe(145)
  })
})
