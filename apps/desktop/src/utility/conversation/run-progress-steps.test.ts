/* oxlint-disable typescript/no-unsafe-type-assertion -- Minimal SDKMessage and host test doubles for projector unit tests. */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentRunInput, NativePermissionRequester } from '@pact/agent-runtime'
import type { ConversationPatch, NormalizedAgentEvent } from '@pact/contracts'

import { PACT_MCP_SERVER_NAMES } from '@pact/contracts'

import { isAgyCwdInteriorAllowedLocalRead } from './agy/role-readonly-guard'
import { buildAgyTieredMcpServerName } from './agy/types'
import { ClaudeAnswerAssembler } from './claude-answer-assembler'
import { ClaudeMessageProjector, type ClaudeMessageProjectorHost } from './claude/message-projector'
import { permissionHandler } from './claude/permissions-and-settings'
import { ClaudePlanCaptureCoordinator } from './claude/plan-capture-coordinator'
import { ClaudeNativeWork } from './claude/types'
import { NativePermissionWait } from './native-permission-wait'
import { NativeWorkingMemory } from './native-working-memory'
import { RunOutputArchiver, type RunOutputArchiverHost } from './run-output-archiver'
import { TurnResourceScope } from './turn-resource-scope'

function makePatch(seq: number, label: string): ConversationPatch {
  return {
    version: 'conversation-patch-v1',
    sessionId: '00000000-0000-4000-8000-000000000001',
    observation: {
      incarnation: '00000000-0000-4000-8000-000000000002',
      sequence: seq,
    },
    session: {
      id: '00000000-0000-4000-8000-000000000001',
      title: label,
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    messages: [],
    runs: [],
    activities: [],
    activityStates: [],
  }
}

describe('RunOutputArchiver progress step streaming', () => {
  it('publishes foreground run.steps.updated with progress=true without flushing buffered text, freezes on stop, and no-ops in archive mode', async () => {
    let seq = 0
    let hasControl = true
    const appliedEvents: Array<{ type: string; archive: boolean }> = []
    const streamBatches: Array<{ count: number; archive: boolean }> = []
    const published: Array<{ label: string; progress: boolean }> = []

    const host: RunOutputArchiverHost = {
      run: { id: 'run-1', sessionId: 'session-1', agentId: 'codex', bindingGeneration: 1 },
      peerAssistanceAllowed: true,
      isOwned: () => true,
      isDisposed: () => false,
      ownsCurrentControl: () => hasControl,
      ownsAdmittedForegroundBatch: () => hasControl,
      isRunEnded: () => false,
      applyStreamBatch: (events, archive) => {
        streamBatches.push({ count: events.length, archive })
        seq += 1
        return makePatch(seq, 'stream-batch')
      },
      applyEvent: (event, archive) => {
        appliedEvents.push({ type: event.type, archive })
        seq += 1
        return makePatch(seq, `${archive ? 'archive' : 'fg'}:${event.type}`)
      },
      completeAnswer: async () => makePatch((seq += 1), 'complete'),
      recordNativeEvidence: () => makePatch((seq += 1), 'evidence'),
      recordOutputFailure: () => makePatch((seq += 1), 'output-failure'),
      settleKnownNativeEnding: () => makePatch((seq += 1), 'settle'),
      recordWorkflowPlan: () => undefined,
      recordWorkflowReview: () => undefined,
      publish: (patch, progress) => {
        published.push({ label: patch.session.title, progress: Boolean(progress) })
      },
      observeNormalizedDelta: () => undefined,
      markInjectedCutoffs: () => undefined,
      reconcileCompletedCollaboration: () => undefined,
      observeUncertainEffects: () => undefined,
    }

    const archiver = new RunOutputArchiver(host)

    // First non-empty foreground delta commits via leading-edge; a follow-up cooldown delta stays buffered.
    await archiver.admitEvent(
      {
        agentId: 'codex',
        type: 'text.delta',
        turnId: 'turn-1',
        outputId: 'out-1',
        text: 'Hello ',
      },
      'foreground',
    )
    await archiver.admitEvent(
      {
        agentId: 'codex',
        type: 'text.delta',
        turnId: 'turn-1',
        outputId: 'out-1',
        text: 'world',
      },
      'foreground',
    )
    expect(streamBatches).toHaveLength(1)
    expect(archiver.foregroundBuffer.diagnostics().pendingItems).toBe(1)
    published.length = 0

    // Admit run.steps.updated -> must NOT flush pending cooldown text and must publish progress=true
    await archiver.admitEvent(
      {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: 'turn-1',
        steps: [{ title: 'Step 1', status: 'in_progress' }],
      },
      'foreground',
    )
    expect(streamBatches).toHaveLength(1)
    expect(archiver.foregroundBuffer.diagnostics().pendingItems).toBe(1)
    expect(appliedEvents).toEqual([{ type: 'run.steps.updated', archive: false }])
    expect(published).toEqual([{ label: 'fg:run.steps.updated', progress: true }])

    // After freezeForeground, run.steps.updated is suppressed
    archiver.freezeForeground()
    const publishedAfterFreeze = published.length
    await archiver.admitEvent(
      {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: 'turn-1',
        steps: [{ title: 'Late step after stop', status: 'in_progress' }],
      },
      'foreground',
    )
    expect(appliedEvents).toHaveLength(1)
    expect(published).toHaveLength(publishedAfterFreeze)

    // In archive mode (ownsCurrentControl === false), run.steps.updated is a zero-side-effect no-op
    const archiveArchiver = new RunOutputArchiver(host)
    hasControl = false
    archiveArchiver.admitArchiveEventSync({
      agentId: 'codex',
      type: 'run.steps.updated',
      turnId: 'turn-1',
      steps: [{ title: 'Archive step', status: 'in_progress' }],
    })
    expect(appliedEvents).toHaveLength(1)
    expect(published).toHaveLength(publishedAfterFreeze)

    archiver.dispose()
    archiveArchiver.dispose()
  })
})

describe('Claude permissionHandler progress bookkeeping allowlist', () => {
  it('R13: auto-allows the 5 progress tools and ToolSearch for active non-frozen root turns (main, side chat, roleReadOnly) and never bypasses strictFrozenReadOnly, ended turns, subagents, MCP, or Task', async () => {
    const controller = new AbortController()
    const baseOptions = {
      signal: controller.signal,
      requestId: 'req-1',
      toolUseID: 'tool-1',
    }
    const requestPermission = vi.fn<NativePermissionRequester>(async () => 'decline')

    // 1. Active root turn (main or side chat) in ask mode -> auto-allows the 5 progress tools + ToolSearch
    const rootHandler = permissionHandler(
      {
        cwd: '/tmp/project',
        permissionMode: 'ask',
        readOnly: false,
        allowRootProgressTools: true,
        allowDeferredToolSearch: true,
        isTurnEnded: () => false,
        requestPermission,
      },
      controller.signal,
      new NativePermissionWait(),
    )
    const allowedResults = await Promise.all(
      ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'ToolSearch'].map((tool) =>
        rootHandler(tool, { subject: 'Check' }, baseOptions),
      ),
    )
    for (const res of allowedResults) {
      expect(res?.behavior).toBe('allow')
    }
    expect(requestPermission).not.toHaveBeenCalled()

    // 1b. Non-frozen roleReadOnly root turn (e.g. direct @advisor or read-only side chat) also auto-allows the 5 progress tools
    const roleRoHandler = permissionHandler(
      {
        cwd: '/tmp/project',
        permissionMode: 'ask',
        roleReadOnly: true,
        allowRootProgressTools: true,
        allowDeferredToolSearch: true,
        isTurnEnded: () => false,
        requestPermission,
      },
      controller.signal,
      new NativePermissionWait(),
    )
    expect((await roleRoHandler('TodoWrite', { todos: [] }, baseOptions))?.behavior).toBe('allow')
    expect((await roleRoHandler('ToolSearch', { query: 'parent' }, baseOptions))?.behavior).toBe(
      'allow',
    )
    expect(requestPermission).not.toHaveBeenCalled()

    // 2. Task / TaskOutput / TaskStop must NOT be auto-allowed
    const taskRes = await rootHandler('Task', { prompt: 'subagent' }, baseOptions)
    expect(taskRes?.behavior).toBe('deny')
    expect(requestPermission).toHaveBeenCalledTimes(1)

    // 3. Subagent (agentID) and MCP server must NOT be auto-allowed
    const subRes = await rootHandler('TodoWrite', { todos: [] }, { ...baseOptions, agentID: 'sub' })
    expect(subRes?.behavior).toBe('deny')
    const mcpRes = await rootHandler(
      'TodoWrite',
      { todos: [] },
      { ...baseOptions, mcpServer: { name: 'other', type: 'stdio' } as never },
    )
    expect(mcpRes?.behavior).toBe('deny')

    // 4. strictFrozenReadOnly wall strictly denies progress tools even if allowRootProgressTools is true
    const frozenHandler = permissionHandler(
      {
        cwd: '/tmp/project',
        permissionMode: 'ask',
        readOnly: true,
        allowRootProgressTools: true,
        isTurnEnded: () => false,
        requestPermission,
      },
      controller.signal,
      new NativePermissionWait(),
    )
    expect((await frozenHandler('TodoWrite', { todos: [] }, baseOptions))?.behavior).toBe('deny')

    // 5. allowRootProgressTools=false (delegated specialist) & ended turn must NOT auto-allow
    requestPermission.mockClear()
    const delegatedHandler = permissionHandler(
      {
        cwd: '/tmp/project',
        permissionMode: 'ask',
        readOnly: false,
        allowRootProgressTools: false,
        isTurnEnded: () => false,
        requestPermission,
      },
      controller.signal,
      new NativePermissionWait(),
    )
    expect((await delegatedHandler('TaskCreate', { subject: 'X' }, baseOptions))?.behavior).toBe(
      'deny',
    )
    expect(requestPermission).toHaveBeenCalledTimes(1)

    requestPermission.mockClear()
    const endedHandler = permissionHandler(
      {
        cwd: '/tmp/project',
        permissionMode: 'ask',
        readOnly: false,
        allowRootProgressTools: true,
        isTurnEnded: () => true,
        requestPermission,
      },
      controller.signal,
      new NativePermissionWait(),
    )
    expect((await endedHandler('TaskCreate', { subject: 'X' }, baseOptions))?.behavior).toBe('deny')
    expect(requestPermission).toHaveBeenCalledTimes(1)
  })

  it('R13 & R09: auto-allows verified cwd-interior reads in Ask mode on Claude and Antigravity, blocks symlink/outside-cwd/tmp/run_command escapes, and enforces AGY <= 64-char send_parent_message tool name', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'pact-r13-project-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'pact-r13-outside-'))
    const insideFile = join(projectDir, 'index.ts')
    const outsideFile = join(outsideDir, 'secret.txt')
    const escapingLink = join(projectDir, 'escape-link.txt')
    try {
      await writeFile(insideFile, 'export const ok = true\n')
      await writeFile(outsideFile, 'do not leak\n')
      await symlink(outsideFile, escapingLink)

      const controller = new AbortController()
      const baseOptions = {
        signal: controller.signal,
        requestId: 'req-r13',
        toolUseID: 'tool-r13',
      }
      const requestPermission = vi.fn<NativePermissionRequester>(async () => 'decline')
      const handler = permissionHandler(
        {
          cwd: projectDir,
          permissionMode: 'ask',
          readOnly: false,
          allowRootProgressTools: true,
          allowDeferredToolSearch: true,
          isTurnEnded: () => false,
          requestPermission,
        },
        controller.signal,
        new NativePermissionWait(),
      )

      // Claude: verified cwd-interior Read/Grep/Glob/LS auto-allow with 0 permission prompts
      expect((await handler('Read', { file_path: insideFile }, baseOptions))?.behavior).toBe(
        'allow',
      )
      expect(
        (await handler('Grep', { path: projectDir, pattern: 'ok' }, baseOptions))?.behavior,
      ).toBe('allow')
      expect(requestPermission).not.toHaveBeenCalled()

      // Claude: outside-cwd, symlink escaping cwd, and unrelated /tmp file must ask permission (not auto-allowed)
      expect((await handler('Read', { file_path: outsideFile }, baseOptions))?.behavior).toBe(
        'deny',
      )
      expect((await handler('Read', { file_path: escapingLink }, baseOptions))?.behavior).toBe(
        'deny',
      )
      // F2: brace/comma/whitespace glob escapes must ask permission in Ask mode
      const unsafeGlobs = [
        '{*.ts,/etc/passwd}',
        '{*.ts,~/.ssh/*}',
        '{a, ../secret}',
        'foo ../../bar',
      ]
      const unsafeResults = await Promise.all(
        unsafeGlobs.flatMap((unsafeGlob, idx) => [
          handler(
            'Glob',
            { path: projectDir, pattern: unsafeGlob },
            { ...baseOptions, requestId: `req-glob-${idx}`, toolUseID: `tool-glob-${idx}` },
          ),
          handler(
            'Grep',
            { path: projectDir, pattern: 'ok', glob: unsafeGlob },
            { ...baseOptions, requestId: `req-grep-${idx}`, toolUseID: `tool-grep-${idx}` },
          ),
        ]),
      )
      for (const res of unsafeResults) expect(res?.behavior).toBe('deny')
      expect(requestPermission).toHaveBeenCalledTimes(10)

      // F2: read-only side chat (isSideChat=true, roleReadOnly=true) must NOT silently read tmpdir() outside cwd
      requestPermission.mockClear()
      const sideChatReadOnlyHandler = permissionHandler(
        {
          cwd: projectDir,
          permissionMode: 'ask',
          readOnly: true,
          roleReadOnly: true,
          isSideChat: true,
          allowRootProgressTools: true,
          isTurnEnded: () => false,
          requestPermission,
        },
        controller.signal,
        new NativePermissionWait(),
      )
      expect(
        (await sideChatReadOnlyHandler('Read', { file_path: insideFile }, baseOptions))?.behavior,
      ).toBe('allow')
      expect(requestPermission).not.toHaveBeenCalled()
      expect(
        (await sideChatReadOnlyHandler('Read', { file_path: outsideFile }, baseOptions))?.behavior,
      ).toBe('deny')
      expect(
        (await sideChatReadOnlyHandler('Read', { file_path: escapingLink }, baseOptions))?.behavior,
      ).toBe('deny')
      expect(requestPermission).toHaveBeenCalledTimes(2)

      // Main-chat read-only role (isSideChat=false, roleReadOnly=true) preserves tmpdir() read allowance
      requestPermission.mockClear()
      const mainChatReadOnlyHandler = permissionHandler(
        {
          cwd: projectDir,
          permissionMode: 'ask',
          readOnly: true,
          roleReadOnly: true,
          isSideChat: false,
          allowRootProgressTools: true,
          isTurnEnded: () => false,
          requestPermission,
        },
        controller.signal,
        new NativePermissionWait(),
      )
      expect(
        (await mainChatReadOnlyHandler('Read', { file_path: outsideFile }, baseOptions))?.behavior,
      ).toBe('allow')
      expect(requestPermission).not.toHaveBeenCalled()

      // F2: writable permissionMode='auto' escalations must NOT be silently auto-allowed for Read or TodoWrite
      requestPermission.mockClear()
      const autoHandler = permissionHandler(
        {
          cwd: projectDir,
          permissionMode: 'auto',
          readOnly: false,
          allowRootProgressTools: true,
          isTurnEnded: () => false,
          requestPermission,
        },
        controller.signal,
        new NativePermissionWait(),
      )
      expect((await autoHandler('Read', { file_path: insideFile }, baseOptions))?.behavior).toBe(
        'deny',
      )
      expect((await autoHandler('TodoWrite', { todos: [] }, baseOptions))?.behavior).toBe('deny')
      expect(requestPermission).toHaveBeenCalledTimes(2)

      // Antigravity: verified cwd-interior built-in read_file auto-allows; nameless kind-only, escaping symlink, and run_command are rejected
      const fp = { sha256: '0'.repeat(64), bytes: 16 } as never
      const makeValidated = (name: string, args: Record<string, unknown>) =>
        ({
          explicitToolName: name,
          explicitToolNameInvalid: false,
          mcpWrapper: undefined,
          argsEvidence: { kind: 'present' as const, args, fingerprint: fp },
        }) as never

      const appDataDirs = [join(outsideDir, 'agy-appdata')]
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'read_file',
          { kind: 'read', locations: [{ path: insideFile }] },
          makeValidated('read_file', { Path: insideFile }),
          { kind: 'present', args: { Path: insideFile }, fingerprint: fp },
          projectDir,
          appDataDirs,
        ),
      ).toBe(true)
      // F1: AGY search/glob traversal patterns and Includes escapes must fail closed, while legitimate grep content regex stays allowed
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'glob',
          { kind: 'search', locations: [{ path: projectDir }] },
          makeValidated('glob', { path: projectDir, pattern: '../../secret' }),
          { kind: 'present', args: { path: projectDir, pattern: '../../secret' }, fingerprint: fp },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'find_by_name',
          { kind: 'search', locations: [{ path: projectDir }] },
          makeValidated('find_by_name', { SearchDirectory: projectDir, Pattern: '/etc/passwd' }),
          {
            kind: 'present',
            args: { SearchDirectory: projectDir, Pattern: '/etc/passwd' },
            fingerprint: fp,
          },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'grep_search',
          { kind: 'search', locations: [{ path: projectDir }] },
          makeValidated('grep_search', {
            SearchPath: projectDir,
            Query: 'secret',
            Includes: ['../../.env'],
          }),
          {
            kind: 'present',
            args: { SearchPath: projectDir, Query: 'secret', Includes: ['../../.env'] },
            fingerprint: fp,
          },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'search_files',
          { kind: 'search', locations: [{ path: projectDir }] },
          makeValidated('search_files', { path: projectDir, glob: '{*.ts,/etc/passwd}' }),
          {
            kind: 'present',
            args: { path: projectDir, glob: '{*.ts,/etc/passwd}' },
            fingerprint: fp,
          },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'grep_search',
          { kind: 'search', locations: [{ path: projectDir }] },
          makeValidated('grep_search', {
            SearchPath: projectDir,
            Query: '../foo',
            Includes: ['src/*.ts'],
          }),
          {
            kind: 'present',
            args: { SearchPath: projectDir, Query: '../foo', Includes: ['src/*.ts'] },
            fingerprint: fp,
          },
          projectDir,
          appDataDirs,
        ),
      ).toBe(true)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          '',
          { kind: 'read', locations: [{ path: insideFile }] },
          makeValidated('', { Path: insideFile }),
          { kind: 'present', args: { Path: insideFile }, fingerprint: fp },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'read_file',
          { kind: 'read', locations: [{ path: escapingLink }] },
          makeValidated('read_file', { Path: escapingLink }),
          { kind: 'present', args: { Path: escapingLink }, fingerprint: fp },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)
      expect(
        isAgyCwdInteriorAllowedLocalRead(
          'run_command',
          { kind: 'execute', locations: [{ path: projectDir }] },
          makeValidated('run_command', { CommandLine: 'rg foo' }),
          { kind: 'present', args: { CommandLine: 'rg foo' }, fingerprint: fp },
          projectDir,
          appDataDirs,
        ),
      ).toBe(false)

      // R09: AGY MCP tool name length stays strictly <= 64 chars across all tiers
      for (const tier of Object.values(PACT_MCP_SERVER_NAMES)) {
        const serverName = buildAgyTieredMcpServerName(tier, '11111111-1111-4111-8111-111111111111')
        expect(`mcp_${serverName}_send_parent_message`.length).toBeLessThanOrEqual(64)
      }
    } finally {
      await rm(projectDir, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    }
  })
})

function createClaudeProjector(overrides: Partial<AgentRunInput> = {}): ClaudeMessageProjector {
  const input: AgentRunInput = {
    runId: 'run-claude-1',
    sessionId: 'session-claude-1',
    cwd: '/tmp/project',
    model: 'claude-opus-5-5-high',
    effort: null,
    roleId: 'lead',
    subagentDepth: 0,
    isSideChat: false,
    promptEnvelope: {
      version: 'pact-agent-prompt-v1',
      sessionId: 'session-claude-1',
      message: { id: 'user-msg-1', content: 'Execute tasks' },
      comments: [],
    },
    ...overrides,
  }
  const queryMemory = new NativeWorkingMemory('business')
  const sessionScope = new TurnResourceScope()
  const host: ClaudeMessageProjectorHost = {
    runtime: {
      executorId: 'exec-1',
      running: true,
      disposed: false,
      activeTurns: new Set(),
      sessions: new Map(),
      ephemeralTerminalRunIds: new Set(),
      terminalEvidence: new Map(),
      nativePresenceCache: new Map(),
      skillCatalogCache: new Map(),
      modelCatalogCache: undefined,
      idleTimer: undefined,
      admitEvidenceCache: () => undefined,
      dispose: async () => undefined,
    } as unknown as ClaudeMessageProjectorHost['runtime'],
    input,
    signal: new AbortController().signal,
    resolvedSessionId: 'native-sess-1',
    nativeExecutorId: 'exec-1',
    queryMemory,
    sessionScope,
    answer: new ClaudeAnswerAssembler('run-claude-1', queryMemory),
    nativeWork: new ClaudeNativeWork(),
    planCapture: new ClaudePlanCaptureCoordinator({ queryMemory } as never),
    steeredInputs: new Map(),
    showReasoningSummaries: false,
    nativePlanning: false,
    nativeRetention: false,
    nativeOpenPlanPublish: false,
    nativeReview: false,
    nativeInputResult: false,
    delegateRoleAllowed: false,
    titleToolName: 'mcp__pact__title',
    reviewToolName: 'mcp__pact__review',
    inputResultToolName: 'mcp__pact__input_result',
    retentionToolName: 'mcp__pact__retain_plan',
    publishPlanToolName: 'mcp__pact__publish_plan',
    delegateRoleToolName: 'mcp__pact__delegate_role',
    isSessionStarted: () => true,
    isTurnStarted: () => true,
    markTurnAccepted: () => undefined,
    isTerminalKnown: () => false,
    getTerminalOutcome: () => undefined,
    isCurrentRequestMatched: () => true,
    setCurrentRequestMatched: () => undefined,
    isForegroundReleased: () => false,
    isInterruptRequested: () => false,
    isWakeInterruptRequested: () => false,
    getProjectionFailure: () => undefined,
    getSpeedDetail: () => undefined,
    backgroundWork: () => undefined,
    unfinishedSteering: () => false,
    recordEnding: () => undefined,
    failProjection: () => undefined,
    onObservedBackgroundActivity: () => undefined,
    onNativeWorkObserved: () => undefined,
    onPostTerminalWakeSignal: () => undefined,
    onPostTerminalSessionIdle: () => undefined,
    onPostTerminalWakeResult: () => undefined,
    onPostTerminalToolOverflow: () => undefined,
    onNativeQueueCancellationSupported: () => undefined,
    onSkillCatalogChanged: () => undefined,
    onSteeredInputConsumed: () => undefined,
  }
  return new ClaudeMessageProjector(host)
}

function assistantToolUseMessage(
  blocks: Array<{ id: string; name: string; input: Record<string, unknown> }>,
  parentToolUseId: string | null = null,
): SDKMessage {
  return {
    type: 'assistant',
    uuid: 'msg-1',
    session_id: 'native-sess-1',
    parent_tool_use_id: parentToolUseId,
    message: {
      id: 'm1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5-high',
      content: blocks.map((block) => ({
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      })),
    },
  } as unknown as SDKMessage
}

function userToolResultMessage(
  results: Array<{ tool_use_id: string; content: string; is_error?: boolean }>,
  toolUseResult?: unknown,
): SDKMessage {
  return {
    type: 'user',
    uuid: 'msg-u1',
    session_id: 'native-sess-1',
    parent_tool_use_id: null,
    ...(toolUseResult !== undefined ? { tool_use_result: toolUseResult } : {}),
    message: {
      role: 'user',
      content: results.map((result) => ({
        type: 'tool_result',
        tool_use_id: result.tool_use_id,
        content: result.content,
        ...(result.is_error ? { is_error: true } : {}),
      })),
    },
  } as unknown as SDKMessage
}

describe('ClaudeMessageProjector progress step projection', () => {
  it('preserves subject across activeForm transitions, merges same-batch TaskCreate/TaskUpdate collisions, and suppresses tool activities', () => {
    const projector = createClaudeProjector()

    // 1. TaskCreate(subject + activeForm)
    const createEvents: NormalizedAgentEvent[] = [
      ...projector.projectMessage(
        assistantToolUseMessage([
          {
            id: 'tu-create-1',
            name: 'TaskCreate',
            input: { subject: 'Run lint', activeForm: 'Running lint' },
          },
        ]),
      ),
    ]
    expect(createEvents).toEqual([
      {
        agentId: 'claude',
        type: 'run.steps.updated',
        turnId: 'run-claude-1',
        steps: [{ title: 'Run lint', status: 'pending' }],
      },
    ])

    // Resolve TaskCreate ID = '1'
    const resultEvents = [
      ...projector.projectMessage(
        userToolResultMessage([{ tool_use_id: 'tu-create-1', content: '{"task":{"id":"1"}}' }], {
          task: { id: '1' },
        }),
      ),
    ]
    expect(resultEvents.filter((e) => e.type === 'tool.completed')).toHaveLength(0)

    // 2. TaskUpdate('1', in_progress) -> switches display title to activeForm
    const inProgressEvents = [
      ...projector.projectMessage(
        assistantToolUseMessage([
          { id: 'tu-upd-1', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
        ]),
      ),
    ]
    expect(inProgressEvents).toEqual([
      {
        agentId: 'claude',
        type: 'run.steps.updated',
        turnId: 'run-claude-1',
        steps: [{ title: 'Running lint', status: 'in_progress' }],
      },
    ])

    // 3. TaskUpdate('1', completed) without repeating subject -> restores subject 'Run lint'
    const completedEvents = [
      ...projector.projectMessage(
        assistantToolUseMessage([
          { id: 'tu-upd-2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
        ]),
      ),
    ]
    expect(completedEvents).toEqual([
      {
        agentId: 'claude',
        type: 'run.steps.updated',
        turnId: 'run-claude-1',
        steps: [{ title: 'Run lint', status: 'completed' }],
      },
    ])

    // 4. Same-batch TaskCreate + TaskUpdate('2', in_progress) followed by tool_result(id='2') merges into 1 step
    const batchEvents = [
      ...projector.projectMessage(
        assistantToolUseMessage([
          {
            id: 'tu-create-2',
            name: 'TaskCreate',
            input: { subject: 'Build desktop', activeForm: 'Building desktop' },
          },
          {
            id: 'tu-upd-3',
            name: 'TaskUpdate',
            input: { taskId: '2', status: 'in_progress' },
          },
        ]),
      ),
      ...projector.projectMessage(
        userToolResultMessage([{ tool_use_id: 'tu-create-2', content: 'Task #2 created' }]),
      ),
    ]
    const lastBatchStepEvent = batchEvents.findLast((e) => e.type === 'run.steps.updated')
    expect(lastBatchStepEvent).toEqual({
      agentId: 'claude',
      type: 'run.steps.updated',
      turnId: 'run-claude-1',
      steps: [
        { title: 'Run lint', status: 'completed' },
        { title: 'Building desktop', status: 'in_progress' },
      ],
    })
  })

  it('ignores malformed non-empty TodoWrite arrays, rolls back failed mutations, and isolates subagents + Side Chats', () => {
    const projector = createClaudeProjector()

    // Seed valid TodoWrite
    const valid = [
      ...projector.projectMessage(
        assistantToolUseMessage([
          {
            id: 'tu-todo-1',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Audit auth', status: 'in_progress' }] },
          },
        ]),
      ),
    ]
    expect(valid).toHaveLength(1)

    // Malformed non-empty array must NOT wipe existing steps
    const malformed = [
      ...projector.projectMessage(
        assistantToolUseMessage([{ id: 'tu-todo-bad', name: 'TodoWrite', input: { todos: [{}] } }]),
      ),
    ]
    expect(malformed).toHaveLength(0)

    // TaskCreate + is_error rollback restores prior list cleanly
    const failedCreate = [
      ...projector.projectMessage(
        assistantToolUseMessage([
          { id: 'tu-create-err', name: 'TaskCreate', input: { subject: 'Bad step' } },
        ]),
      ),
      ...projector.projectMessage(
        userToolResultMessage([
          { tool_use_id: 'tu-create-err', content: 'Denied', is_error: true },
        ]),
      ),
    ]
    expect(failedCreate.at(-1)).toEqual({
      agentId: 'claude',
      type: 'run.steps.updated',
      turnId: 'run-claude-1',
      steps: [{ title: 'Audit auth', status: 'in_progress' }],
    })

    // Subagent message (parent_tool_use_id !== null) never leaks into Lead progress steps
    const subagentEvents = [
      ...projector.projectMessage(
        assistantToolUseMessage(
          [{ id: 'tu-sub', name: 'TodoWrite', input: { todos: [{ content: 'Sub' }] } }],
          'parent-agent-call',
        ),
      ),
    ]
    expect(subagentEvents.some((e) => e.type === 'run.steps.updated')).toBe(false)

    // Side Chat emits regular tool.started, NOT run.steps.updated
    const sideProjector = createClaudeProjector({ isSideChat: true })
    const sideEvents = [
      ...sideProjector.projectMessage(
        assistantToolUseMessage([
          { id: 'tu-side', name: 'TodoWrite', input: { todos: [{ content: 'Side' }] } },
        ]),
      ),
    ]
    expect(sideEvents.some((e) => e.type === 'run.steps.updated')).toBe(false)
    expect(sideEvents.some((e) => e.type === 'tool.started')).toBe(true)
  })
})
