/* oxlint-disable typescript/no-unsafe-type-assertion -- Protocol stubs supply only the fields exercised by adapter helpers. */
import { describe, expect, it, vi } from 'vitest'

import type { AgentAdapter, AgentPromptEnvelope, AgentRunInput } from '@pact/agent-runtime'

import { LEAD_ROLE_ID } from '@pact/contracts'

import type { ResolvedSessionRoleConfig } from './conversation-types.js'
import type { CrossAgentContextBroker } from './cross-agent-context-broker.js'

import { buildAgyTurnSystemAppend } from './agy/permission-and-elicitation.js'
import { buildClaudeSystemPromptOption } from './claude/permissions-and-settings.js'
import {
  buildCodexLeadDeveloperInstructionsField,
  createDeferredCodexLeadInstructionsRecorder,
  formatCodexInjectedLeadDeveloperUpdate,
  formatCodexStickyLeadDeveloperInstructions,
  isPersistentCodexLead,
  sha256LeadInstructions,
  syncCodexLeadDeveloperInstructions,
} from './codex/lead-instructions.js'
import {
  buildCodexStartupRequest,
  buildCodexTurnStartParams,
  classifyCodexRpcError,
} from './codex/types.js'
import {
  effectiveRoleInstructions as buildRoleInstructions,
  preflightRoleSendPrompt,
} from './coordinators/role-delegation-prompt.js'

function makePromptEnvelope(text = 'Implement the change.'): AgentPromptEnvelope {
  return {
    version: 'pact-agent-prompt-v1',
    sessionId: 'sess-1',
    message: {
      id: 'msg-1',
      content: text,
    },
    comments: [],
  }
}

function makeCodexRunInput(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return {
    runId: 'run-1',
    sessionId: 'sess-1',
    roleId: LEAD_ROLE_ID,
    roleCapability: 'write',
    turnWriteAccess: 'write',
    rolePersistence: 'persistent',
    bindingGeneration: 1,
    cwd: '/tmp/repo',
    peerAssistanceAllowed: false,
    promptEnvelope: makePromptEnvelope(),
    model: 'gpt-5.4',
    effort: 'high',
    ...overrides,
  }
}

describe('Lead Agent instructions runtime & 3-CLI adapters (R01–R12, R14, R17, R21, R22)', () => {
  it('formats sticky Codex developerInstructions cleanly, passes empty string on clear, and sanitizes closing tags (R01, R03)', () => {
    expect(formatCodexStickyLeadDeveloperInstructions(undefined)).toBe('')
    expect(formatCodexStickyLeadDeveloperInstructions('   ')).toBe('')

    const formatted = formatCodexStickyLeadDeveloperInstructions(
      '### Rules\nAvoid </lead_instructions> spoofing.',
    )
    expect(formatted).toContain('<lead_instructions>')
    expect(formatted).toContain('<\\/lead_instructions>')
    expect(formatted.match(/<\/lead_instructions>/gu)?.length).toBe(1)

    const cleared = formatCodexInjectedLeadDeveloperUpdate('')
    expect(cleared).toContain('cleared')
    expect(cleared).toContain('Disregard any earlier <lead_instructions>')
  })

  it('isolates Codex persistent Lead from incremental_triage and Custom Roles, keeps Read-only boundary ephemeral, and keeps collaborationMode.developer_instructions null (R04, R06, R10, R14, R21)', () => {
    const leadInput = makeCodexRunInput({
      leadInstructions: '### Style\n- Keep answers terse',
      roleInstructions: 'Read-only role boundary: do not edit files directly.',
    })
    expect(isPersistentCodexLead(leadInput)).toBe(true)
    expect(buildCodexLeadDeveloperInstructionsField(leadInput).developerInstructions).toContain(
      'Keep answers terse',
    )
    expect(buildCodexLeadDeveloperInstructionsField(leadInput).developerInstructions).not.toContain(
      'Read-only role boundary',
    )

    // Startup request for fresh start and resume carries developerInstructions; clear sends ""
    const startReq = buildCodexStartupRequest(leadInput, { config: {}, nativePolicy: {} })
    expect(startReq.method).toBe('thread/start')
    expect(startReq.params.developerInstructions).toContain('<lead_instructions>')
    expect(startReq.params.developerInstructions).not.toContain('Read-only role boundary')

    const clearResumeReq = buildCodexStartupRequest(
      makeCodexRunInput({ nativeSessionId: 'thr-1', leadInstructions: '' }),
      { config: {}, nativePolicy: {} },
    )
    expect(clearResumeReq.method).toBe('thread/resume')
    expect(clearResumeReq.params.developerInstructions).toBe('')

    // Turn start keeps ephemeral Read-only role boundary in turn input AND collaborationMode.developer_instructions === null
    const turnParams = buildCodexTurnStartParams({
      threadId: 'thr-1',
      input: leadInput,
      workflow: undefined,
      authorization: undefined,
      sourceReader: undefined,
      sourceReadForm: 'nativeRoot',
      withSourceCallable: (text) => text,
      phasePolicy: undefined,
      readOnly: true,
      modeModel: 'gpt-5.4',
      modeEffort: 'high',
      serviceTier: undefined,
    })
    const turnInputItems = turnParams.input as Array<{ type: string; text?: string }>
    expect(turnInputItems.some((item) => item.text?.includes('Read-only role boundary'))).toBe(true)
    expect(turnInputItems.some((item) => item.text?.includes('<lead_instructions>'))).toBe(false)
    expect(
      (turnParams.collaborationMode as { settings: { developer_instructions: unknown } }).settings
        .developer_instructions,
    ).toBeNull()

    // incremental_triage strictly skips developerInstructions & fallback text
    const triageInput = makeCodexRunInput({
      runPurpose: 'incremental_triage',
      leadInstructions: 'Should never be injected into triage',
    })
    expect(isPersistentCodexLead(triageInput)).toBe(false)
    const triageStartup = buildCodexStartupRequest(triageInput, { config: {}, nativePolicy: {} })
    expect('developerInstructions' in triageStartup.params).toBe(false)

    // Persistent writable Custom Role (@coder) does NOT use sticky developerInstructions
    const customRoleInput = makeCodexRunInput({
      roleId: 'role-coder',
      leadInstructions: 'Should never apply to custom role',
    })
    expect(isPersistentCodexLead(customRoleInput)).toBe(false)
    expect(buildCodexLeadDeveloperInstructionsField(customRoleInput)).toEqual({})
  })

  it('synchronizes Codex mid-session changes via thread/inject_items with immediate ACK cursor advance, silent legacy empty upgrade, and -32601 fallback (R01, R02, R03, R05)', async () => {
    const delivered = new Map<string, string>()
    const requestMock =
      vi.fn<(method: string, params: unknown, options: unknown) => Promise<object>>()
    const fakeConnection = { request: requestMock } as never
    const makeHost = () => ({
      lifecycle: {
        readDeliveredInstructionsSha256: (tid: string) => delivered.get(tid) ?? null,
        recordDeliveredInstructionsSha256: (tid: string, sha: string) => {
          delivered.set(tid, sha)
        },
      },
    })

    // 1. Fresh thread/start: records sha256(V1) immediately without calling thread/inject_items
    const resFresh = await syncCodexLeadDeveloperInstructions({
      connection: fakeConnection,
      input: makeCodexRunInput({ leadInstructions: 'V1 rule', host: makeHost() }),
      threadId: 'thr-1',
      bindingGeneration: 1,
      wasExistingThread: false,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      classifyRpcError: classifyCodexRpcError,
    })
    expect(resFresh).toEqual({})
    expect(requestMock).not.toHaveBeenCalled()
    expect(delivered.get('thr-1')).toBe(sha256LeadInstructions('V1 rule'))

    // 2. Existing thread with unchanged V1: 0 inject_items calls
    await syncCodexLeadDeveloperInstructions({
      connection: fakeConnection,
      input: makeCodexRunInput({
        nativeSessionId: 'thr-1',
        leadInstructions: '  V1 rule  ',
        host: makeHost(),
      }),
      threadId: 'thr-1',
      bindingGeneration: 1,
      wasExistingThread: true,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      classifyRpcError: classifyCodexRpcError,
    })
    expect(requestMock).not.toHaveBeenCalled()

    // 3. Legacy NULL cursor + empty instructions: silently records sha256("") with 0 inject_items calls (R01)
    await syncCodexLeadDeveloperInstructions({
      connection: fakeConnection,
      input: makeCodexRunInput({
        nativeSessionId: 'thr-legacy',
        leadInstructions: '',
        host: makeHost(),
      }),
      threadId: 'thr-legacy',
      bindingGeneration: 1,
      wasExistingThread: true,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      classifyRpcError: classifyCodexRpcError,
    })
    expect(requestMock).not.toHaveBeenCalled()
    expect(delivered.get('thr-legacy')).toBe(sha256LeadInstructions(''))

    // 4. Mid-session V1 -> V2: calls thread/inject_items once with role="developer" and records sha256(V2) on ACK (R02)
    requestMock.mockResolvedValueOnce({ result: {} })
    const resV2 = await syncCodexLeadDeveloperInstructions({
      connection: fakeConnection,
      input: makeCodexRunInput({
        nativeSessionId: 'thr-1',
        leadInstructions: 'V2 rule',
        host: makeHost(),
      }),
      threadId: 'thr-1',
      bindingGeneration: 1,
      wasExistingThread: true,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      classifyRpcError: classifyCodexRpcError,
    })
    expect(resV2).toEqual({})
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock.mock.calls[0]?.[0]).toBe('thread/inject_items')
    expect(delivered.get('thr-1')).toBe(sha256LeadInstructions('V2 rule'))

    // 5. Fallback when older Codex returns -32601: does NOT advance cursor until deferred recorder fires on turn ACK (R05)
    requestMock.mockResolvedValueOnce({ error: { code: -32601, message: 'Method not found' } })
    const hostForFallback = makeHost()
    const fallbackInput = makeCodexRunInput({
      nativeSessionId: 'thr-1',
      leadInstructions: '',
      host: hostForFallback,
    })
    const resFallback = await syncCodexLeadDeveloperInstructions({
      connection: fakeConnection,
      input: fallbackInput,
      threadId: 'thr-1',
      bindingGeneration: 1,
      wasExistingThread: true,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      classifyRpcError: classifyCodexRpcError,
    })
    expect(resFallback.fallbackInputText).toContain('cleared')
    expect(resFallback.deferredSha256).toBe(sha256LeadInstructions(''))
    // Cursor still at V2 prior to turn ACK
    expect(delivered.get('thr-1')).toBe(sha256LeadInstructions('V2 rule'))

    // Turn ACK invokes deferred recorder -> cursor advances to sha256("")
    const recordDeferred = createDeferredCodexLeadInstructionsRecorder(
      fallbackInput,
      'thr-1',
      resFallback,
    )
    recordDeferred()
    expect(delivered.get('thr-1')).toBe(sha256LeadInstructions(''))

    // 6. Non-unsupported RPC error classifies via classifyCodexRpcError (never throws raw JSON)
    requestMock.mockResolvedValueOnce({
      error: { code: -32000, message: 'Rate limit exceeded (429)' },
    })
    await expect(
      syncCodexLeadDeveloperInstructions({
        connection: fakeConnection,
        input: makeCodexRunInput({
          nativeSessionId: 'thr-1',
          leadInstructions: 'V3 rule',
          host: makeHost(),
        }),
        threadId: 'thr-1',
        bindingGeneration: 1,
        wasExistingThread: true,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        classifyRpcError: classifyCodexRpcError,
      }),
    ).rejects.toMatchObject({
      name: 'AgentExecutionError',
      kind: 'quota_or_rate_limit',
    })
  })

  it('keeps AGY Lead instructions solely in systemAppend/_meta without duplicating into turnHostAppend (R07)', () => {
    const fakeMcp = {
      hasTools: true,
      allowedToolNames: new Set(['delegate_role']),
      sourceCapability: { sourceReference: false, nativeRoot: false, legacy: false },
      formatToolUsageInstructions: () => 'Use delegate_role for specialist work.',
    } as never

    const built = buildAgyTurnSystemAppend({
      workflow: undefined,
      authorization: undefined,
      readOnlyStage: false,
      roleReadOnly: false,
      planModeStage: false,
      leadReadOnly: false,
      isLeadRoot: true,
      mcpServer: fakeMcp,
      roleInstructions: '### AGY Lead Rule\n- Always verify types.',
      compactRoster: 'Available roles: @advisor',
    })
    expect(built.systemAppend).toContain('Lead instructions:\n### AGY Lead Rule')
    expect(built.turnHostAppend).not.toContain('AGY Lead Rule')
    expect(built.turnHostAppend).toContain('Use delegate_role for specialist work.')
    expect(built.systemPromptMeta).toEqual({
      _meta: { antigravity: { systemPrompt: { append: built.systemAppend } } },
    })

    // Clearing Lead instructions with no tools omits _meta cleanly
    const cleared = buildAgyTurnSystemAppend({
      workflow: undefined,
      authorization: undefined,
      readOnlyStage: false,
      roleReadOnly: false,
      planModeStage: false,
      leadReadOnly: false,
      isLeadRoot: true,
      mcpServer: {
        hasTools: false,
        allowedToolNames: new Set<string>(),
        sourceCapability: { sourceReference: false, nativeRoot: false, legacy: false },
        formatToolUsageInstructions: () => '',
      } as never,
      roleInstructions: '',
      compactRoster: undefined,
    })
    expect(cleared.systemAppend).toBe('')
    expect(cleared.systemPromptMeta).toEqual({})
  })

  it('labels Claude systemPrompt append as Lead instructions for Lead root and preserves protocol precedence on clarification (R08, R10, R12, R17)', () => {
    const claudeLead = buildClaudeSystemPromptOption({
      workflow: undefined,
      authorization: undefined,
      leadReadOnly: false,
      isLeadRoot: true,
      roleInstructions: '### Claude Lead Rule\n- Prefer minimal diffs.',
      compactRoster: undefined,
      hasSourceReader: false,
    })
    expect(
      typeof claudeLead === 'object' && claudeLead !== null ? claudeLead.append : '',
    ).toContain('Lead instructions:\n### Claude Lead Rule')

    const claudeCustomRole = buildClaudeSystemPromptOption({
      workflow: undefined,
      authorization: undefined,
      leadReadOnly: false,
      isLeadRoot: false,
      roleInstructions: 'Audit SQL queries.',
      compactRoster: undefined,
      hasSourceReader: false,
    })
    expect(
      typeof claudeCustomRole === 'object' && claudeCustomRole !== null
        ? claudeCustomRole.append
        : '',
    ).toContain('Role instructions:\nAudit SQL queries.')

    // Lead delegation clarification preserves protocol-tag precedence reminder (R10)
    const clarificationInstructions = buildRoleInstructions(
      'Respond in bullet points only.',
      false,
      false,
      {
        isLead: true,
        isClarification: true,
      },
    )
    expect(clarificationInstructions).toContain('Respond in bullet points only.')
    expect(clarificationInstructions).toContain(
      'Protocol precedence: Follow the required <pact_lead_clarification> or <pact_needs_user> terminal tag',
    )

    // Preflight routes leadInstructions for Codex Lead vs roleInstructions for Claude Lead (R12)
    const assertPromptFitsBudget = vi.fn<(...args: unknown[]) => void>()
    const preflightPrompt = vi.fn<(...args: unknown[]) => void>()
    const broker = { assertPromptFitsBudget } as unknown as CrossAgentContextBroker
    const adapter = { preflightPrompt } as unknown as AgentAdapter
    const config: ResolvedSessionRoleConfig = {
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      model: null,
      effort: null,
      speed: 'native',
      permissionMode: 'ask',
      instructions: '### Preflight Rule',
    }

    preflightRoleSendPrompt({
      contextBroker: broker,
      adapter,
      prompt: makePromptEnvelope(),
      agentId: 'codex',
      config,
      clientMessageId: 'msg-1',
      sessionId: 'sess-1',
      projectDirectory: '/tmp/repo',
      skipBudgetCheck: false,
      skipAdapterPreflight: false,
    })
    expect(assertPromptFitsBudget).toHaveBeenCalledWith(
      expect.anything(),
      'codex',
      '### Preflight Rule',
    )
    expect(preflightPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        leadInstructions: '### Preflight Rule',
      }),
    )
    expect(preflightPrompt.mock.calls[0]?.[0]).not.toHaveProperty('roleInstructions')

    preflightPrompt.mockClear()
    preflightRoleSendPrompt({
      contextBroker: broker,
      adapter,
      prompt: makePromptEnvelope(),
      agentId: 'claude',
      config,
      clientMessageId: 'msg-2',
      sessionId: 'sess-1',
      projectDirectory: '/tmp/repo',
      skipBudgetCheck: false,
      skipAdapterPreflight: false,
    })
    expect(preflightPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        roleId: LEAD_ROLE_ID,
        roleInstructions: '### Preflight Rule',
      }),
    )
  })
})
