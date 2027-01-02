import type { query as claudeQueryFn, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { NormalizedAgentEvent } from '@pact/contracts'

import {
  resolveReadOnlyModeFlags,
  type AgentDelegationEnqueueInput,
  type RunSessionControlPort,
} from '@pact/agent-runtime'
import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  SESSION_CONTROL_READ_TOOL_NAMES,
  SESSION_CONTROL_UNTRUSTED_TERMINAL_NOTICE,
  buildLeadCompactRosterPrompt,
  collaborationTaskSchema,
  defaultBuiltInAdvisorRole,
  encodeBoundedOpenPlanCallKey,
  encodeBoundedOpenPlanProgressToken,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { AgyAcpConnectionPool } from './agy-acp-connection.js'
import { AgyAgentAdapter, buildAgyTieredMcpServerName } from './agy-agent-adapter.js'
import { configureAgyStorageChildScriptForTesting } from './agy-storage-runner.js'
import {
  buildCompactArgsFingerprint,
  compareArgsFingerprints,
  validTaskPermission,
  estimateStagedOutcomePayloadBytes,
  validateAgyFrame,
} from './agy/frame-validator.js'
import {
  createAgyAutoAllowRootFence,
  runAgyGuardedAutoAllow,
  wrapAgyAutoAllowSyncForResumedExecution,
} from './agy/interactive-permission-wait.js'
import { McpCallCorrelator } from './agy/mcp-correlator.js'
import { classifyAgyFileOperation } from './agy/notification-projector.js'
import { AgyRunMcpServer } from './agy/peer-mcp-server.js'
import {
  buildAgyTurnSystemAppend,
  prepareAgyTurnPromptBlocks,
} from './agy/permission-and-elicitation.js'
import { createAgyReadOnlyCommandGrant } from './agy/readonly-command.js'
import { AGY_MCP_MAX_CORRELATION_BYTES } from './agy/types.js'
import { ClaudeAgentAdapter } from './claude-agent-adapter.js'
import {
  isClaudeLiveHandoffToolAllowed,
  permissionHandler,
} from './claude/permissions-and-settings.js'
import {
  ClaudePlanCaptureCoordinator,
  digestDelegateRoleInput,
} from './claude/plan-capture-coordinator.js'
import { createClaudeTurnMcpServer } from './claude/turn-mcp-server.js'
import { CodexAgentAdapter } from './codex-agent-adapter.js'
import { applyCodexWorkflowMcpToolCall, confirmPermissionMode } from './codex/types.js'
import { fixtureSourceReader, planRunInput } from './collaboration-fixture.test-support.js'
import {
  CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS,
  collaborationToolAllowed,
} from './collaboration-prompt.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { setPromptCutoffSupplement } from './native-image-content.js'
import { NativePermissionWait } from './native-permission-wait.js'
import { nativeWorkerFixture } from './native-workers-fixture.test-support.js'
import { NativeWorkingMemory } from './native-working-memory.js'
import { PactPeerToolServer } from './pact-peer-tool-server.js'

const postMcpJson = async (
  url: string,
  body: object,
  headers?: Record<string, string>,
): Promise<unknown> => {
  const response = await fetch(url, {
    method: 'POST',
    ...(headers ? { headers } : {}),
    body: JSON.stringify(body),
  })
  const json: unknown = await response.json()
  return json
}

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const tempDirs: string[] = []
const openDbs: PactDatabase[] = []

let workerFixture: Awaited<ReturnType<typeof nativeWorkerFixture>> | undefined
beforeAll(async () => {
  workerFixture = await nativeWorkerFixture(['agy-storage-child'])
  configureAgyStorageChildScriptForTesting(workerFixture.paths['agy-storage-child'])
}, 30_000)

afterAll(async () => {
  configureAgyStorageChildScriptForTesting(undefined)
  await workerFixture?.dispose()
})

afterEach(async () => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
  const dirs = tempDirs.splice(0)
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getField(target: unknown, key: string): unknown {
  return isObjectRecord(target) ? Reflect.get(target, key) : undefined
}

function getStringField(target: unknown, key: string): string | undefined {
  const value = getField(target, key)
  return typeof value === 'string' ? value : undefined
}

function getBooleanField(target: unknown, key: string): boolean | undefined {
  const value = getField(target, key)
  return typeof value === 'boolean' ? value : undefined
}

function getToolNamesFromListResponse(response: Record<string, unknown>): string[] {
  const tools = getField(getField(response, 'result'), 'tools')
  if (!Array.isArray(tools)) return []
  return tools
    .map((entry) => getStringField(entry, 'name'))
    .filter((name): name is string => typeof name === 'string')
}

function getFirstTextContent(response: Record<string, unknown>): string {
  const content = getField(getField(response, 'result'), 'content')
  if (!Array.isArray(content) || content.length === 0) return ''
  return getStringField(content[0], 'text') ?? ''
}

const taskControlsOnly = {
  listActiveTasks: () => ({ ok: true as const, tasks: [], hasMore: false }),
  listTaskResults: () => ({ ok: true as const, results: [], hasMore: false }),
  readTaskResult: async () => ({ ok: false as const, code: 'not_ready' as const }),
  cancelTask: () => {
    throw Error('Unexpected cancellation')
  },
}

function getRegisteredToolMap(mcpServer: unknown): Record<string, unknown> {
  const instance = getField(mcpServer, 'instance')
  const tools = getField(instance, '_registeredTools')
  return isObjectRecord(tools) ? tools : {}
}

async function postJsonRpc(url: string, payload: object): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  expect(response.status).toBe(200)
  const parsed: unknown = await response.json()
  return isObjectRecord(parsed) ? parsed : {}
}

function createFakeProcessHarness() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const emitter = new EventEmitter()
  const sent: Array<Record<string, unknown>> = []
  let buffer = ''
  const handlers: Array<(frame: Record<string, unknown>) => void> = []

  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx: number
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      const parsed: unknown = JSON.parse(line)
      if (!isObjectRecord(parsed)) continue
      sent.push(parsed)
      for (const handler of handlers) handler(parsed)
    }
  })

  const rawChild = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 55123,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill: () => {
      if (!rawChild.killed) {
        rawChild.killed = true
        rawChild.exitCode = 0
        queueMicrotask(() => {
          rawChild.emit('exit', 0, null)
          rawChild.emit('close', 0, null)
        })
      }
      return true
    },
  })
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Fake stdio process double for unit tests.
  const child = rawChild as unknown as ChildProcessWithoutNullStreams

  return {
    child,
    sent,
    onFrame(fn: (frame: Record<string, unknown>) => void) {
      handlers.push(fn)
    },
    send(frame: object) {
      stdout.write(`${JSON.stringify(frame)}\n`)
    },
  }
}

async function collectEvents(stream: AsyncIterable<NormalizedAgentEvent>) {
  const events: NormalizedAgentEvent[] = []
  for await (const event of stream) {
    events.push(event)
  }
  return events
}

async function postSessionControlMcpJson(
  url: string,
  bearerToken: string | undefined,
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return response.json()
}

function readToolNames(rpcResponse: unknown): string[] {
  const result =
    rpcResponse && typeof rpcResponse === 'object' ? Reflect.get(rpcResponse, 'result') : undefined
  const tools = result && typeof result === 'object' ? Reflect.get(result, 'tools') : undefined
  if (!Array.isArray(tools)) return []
  return tools
    .map((tool) => (tool && typeof tool === 'object' ? Reflect.get(tool, 'name') : undefined))
    .filter((name): name is string => typeof name === 'string')
}

function readResultIsError(rpcResponse: unknown): boolean {
  const result =
    rpcResponse && typeof rpcResponse === 'object' ? Reflect.get(rpcResponse, 'result') : undefined
  return Boolean(result && typeof result === 'object' && Reflect.get(result, 'isError') === true)
}

function readResultText(rpcResponse: unknown): string {
  const result =
    rpcResponse && typeof rpcResponse === 'object' ? Reflect.get(rpcResponse, 'result') : undefined
  const content = result && typeof result === 'object' ? Reflect.get(result, 'content') : undefined
  if (!Array.isArray(content) || content.length === 0) return ''
  const first = content[0]
  return first && typeof first === 'object' && typeof Reflect.get(first, 'text') === 'string'
    ? String(Reflect.get(first, 'text'))
    : ''
}

describe('Slice 3: 3-CLI physical read-only sandboxes, capability-scoped MCP & delegation enqueueing', () => {
  it('enqueues delegate_role idempotently by (parent_run_id, native_call_id) with indexed queries and role/stage guards', async () => {
    const dir = await makeTempDir('pact-s3-db-')
    const db = await PactDatabase.open({
      filePath: join(dir, 'pact.sqlite'),
      migrationsFolder,
    })
    openDbs.push(db)

    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Slice 3 Project',
      kind: 'directory',
      directoryPath: dir,
      createdAt: now,
    })
    const writerRoleId = randomUUID()
    const retiredRoleId = randomUUID()
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Delegation Enqueue Test', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: writerRoleId,
            slug: 'frontend',
            isBuiltin: false,
            displayName: 'Frontend Specialist',
            specialty: 'React components and layout polish',
            capability: 'write',
            writeScope: ['apps/desktop/src/renderer/**'],
            agentId: 'claude',
            model: null,
            effort: null,
            speed: 'native',
            instructions: 'Keep UI minimal.',
            position: 1,
          },
          {
            id: retiredRoleId,
            slug: 'legacy-role',
            isBuiltin: false,
            displayName: 'Legacy Role',
            specialty: 'Will be soft-retired',
            capability: 'read_only',
            writeScope: null,
            agentId: 'claude',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 2,
          },
        ],
      },
    )

    // Soft-retire @legacy-role by omitting it from saveSettings.
    const createdSession = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: createdSession.settings.lead,
      roles: createdSession.settings.roles.filter((r) => r.slug !== 'legacy-role'),
    })
    const updatedSession = db.sessionRepository.find(sessionId)!

    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      agentId: 'claude',
      settingsRevision: updatedSession.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Investigate architecture and delegate',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    })

    // 1. Unknown role & retired role rejected cleanly.
    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-missing',
        roleSlug: 'nonexistent',
        goal: 'Review code',
        doneCriteria: 'Return verdict',
      }),
    ).toMatchObject({ ok: false, code: 'role_not_found' })

    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-retired',
        roleSlug: 'legacy-role',
        goal: 'Review code',
        doneCriteria: 'Return verdict',
      }),
    ).toMatchObject({ ok: false, code: 'role_retired' })

    // 2. Write role blocked during planning/read-only stage.
    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-plan-write',
        roleSlug: 'frontend',
        goal: 'Edit CSS',
        doneCriteria: 'Update styles',
        forbidWriteRoles: true,
      }),
    ).toMatchObject({ ok: false, code: 'write_role_forbidden_in_plan' })

    // 3. Valid enqueue succeeds, exact replay is idempotent, conflicting replay & 2nd call are rejected.
    const first = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadRun.run.id,
      rootUserMessageId: leadRun.run.userMessageId,
      nativeCallId: 'call-1',
      roleSlug: 'advisor',
      goal: 'Audit sandbox boundaries',
      doneCriteria: 'Cite verified file lines and blocking risks',
    })
    expect(first).toMatchObject({
      ok: true,
      targetRoleSlug: 'advisor',
      status: 'queued_on_turn',
      idempotentReplay: false,
    })

    const replay = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadRun.run.id,
      rootUserMessageId: leadRun.run.userMessageId,
      nativeCallId: 'call-1',
      roleSlug: 'advisor',
      goal: 'Audit sandbox boundaries',
      doneCriteria: 'Cite verified file lines and blocking risks',
    })
    expect(replay).toEqual({
      ok: true,
      delegationId: first.ok ? first.delegationId : '',
      targetRoleSlug: 'advisor',
      status: 'queued_on_turn',
      idempotentReplay: true,
    })

    // Conflicting args on same nativeCallId rejected (goal/doneCriteria AND contextRefs/suggestedPaths).
    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-1',
        roleSlug: 'advisor',
        goal: 'Different goal',
        doneCriteria: 'Different criteria',
      }),
    ).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-1',
        roleSlug: 'advisor',
        goal: 'Audit sandbox boundaries',
        doneCriteria: 'Cite verified file lines and blocking risks',
        contextRefs: ['tampered-ref'],
      }),
    ).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-1',
        roleSlug: 'advisor',
        goal: 'Audit sandbox boundaries',
        doneCriteria: 'Cite verified file lines and blocking risks',
        suggestedPaths: ['apps/desktop/src/tampered.ts'],
      }),
    ).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    // Second distinct call on the same Lead turn rejected (max 1 active delegation per Lead run).
    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-2',
        roleSlug: 'frontend',
        goal: 'Edit UI',
        doneCriteria: 'Polish button',
      }),
    ).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    expect(db.conversationRepository.listDelegationsForParentRun(leadRun.run.id)).toHaveLength(1)

    // 4. Specialist runs can NEVER enqueue delegations.
    db.conversationRepository.applyEvent(sessionId, leadRun.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-turn-1',
      outcome: 'completed',
    })
    const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')
    const advisorRun = db.conversationRepository.beginRun({
      sessionId,
      agentId: 'claude',
      settingsRevision: updatedSession.settingsRevision,
      expectedCommentsRevision: drafts.commentsRevision,
      commentIds: [],
      model: null,
      effort: null,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      content: 'Ask advisor directly',
      clientMessageId: randomUUID(),
      route: { type: 'agent', agentId: 'claude' },
    })
    expect(
      db.conversationRepository.enqueueRoleDelegation({
        sessionId,
        parentRunId: advisorRun.run.id,
        rootUserMessageId: advisorRun.run.userMessageId,
        nativeCallId: 'call-from-advisor',
        roleSlug: 'frontend',
        goal: 'Sneaky nested delegation',
        doneCriteria: 'Should fail',
      }),
    ).toMatchObject({ ok: false, code: 'unauthorized_caller' })

    // 5. Verify hot delegation queries use indexes (no full table scans).
    const planCallLookup = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN SELECT id FROM role_delegations WHERE parent_run_id = ${leadRun.run.id} AND native_call_id = ${'call-1'}`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(planCallLookup).toMatch(/USING INDEX role_delegations_parent_call_unique/u)
    expect(planCallLookup).not.toMatch(/\bSCAN\b/u)

    const planOrdinal = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN SELECT COALESCE(MAX(turn_sequence_ordinal), 0) FROM role_delegations WHERE session_id = ${sessionId} AND root_user_message_id = ${leadRun.run.userMessageId}`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(planOrdinal).toMatch(/USING COVERING INDEX role_delegations_session_root_ordinal_idx/u)
    expect(planOrdinal).not.toMatch(/\bSCAN\b/u)
  })

  it('enforces Claude physical read-only sandbox (non-bypass, positive tools allowlist, strictMcpConfig, PreToolUse & canUseTool deny) and pact_lead vs pact_specialist_* MCP isolation', async () => {
    const cwd = await makeTempDir('pact-s3-claude-')
    const capturedOptions: Array<Parameters<typeof claudeQueryFn>[0]['options']> = []
    const enqueuedCalls: AgentDelegationEnqueueInput[] = []
    let leadDelegationToolNames: string[] = []
    let leadDelegationResponse: { isError?: boolean | undefined; body: unknown } | undefined
    let promptCalls = 0
    let onActiveTurn:
      | ((
          opts: NonNullable<Parameters<typeof claudeQueryFn>[0]['options']>,
          sessionId: string,
        ) => Promise<void>)
      | undefined
    const requestPermission = vi.fn<() => Promise<'allow'>>(async () => 'allow')
    const requestUserInput = vi.fn<
      () => Promise<{ action: 'accept'; values: Record<string, string> }>
    >(async () => ({ action: 'accept', values: {} }))

    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: (params) => {
        const opts = params.options ?? {}
        capturedOptions.push(opts)
        const sessionId = opts.sessionId ?? opts.resume ?? randomUUID()
        async function* stream(): AsyncGenerator<SDKMessage> {
          if (typeof params.prompt === 'string') return
          for await (const userMsg of params.prompt) {
            promptCalls += 1
            const leadServer = getField(opts.mcpServers, PACT_MCP_SERVER_NAMES.lead)
            let delegateFailArgs: Record<string, unknown> | undefined
            let delegateOkArgs: Record<string, unknown> | undefined
            if (leadServer) {
              const toolsMap = getRegisteredToolMap(leadServer)
              leadDelegationToolNames = Object.keys(toolsMap)
              const handler = getField(toolsMap.delegate_role, 'handler')
              if (typeof handler === 'function') {
                // First call will receive tool_result(is_error: true) -> must NOT enqueue.
                delegateFailArgs = {
                  roleSlug: 'advisor',
                  goal: 'Aborted delegation check',
                  doneCriteria: 'Must not enqueue on failed tool_result',
                }
                await handler(delegateFailArgs, { toolUseId: 'tu-claude-fail' })
              }
            }
            const initMsg = {
              type: 'system',
              subtype: 'init',
              session_id: sessionId,
              uuid: randomUUID(),
              cwd,
              tools: [],
              mcp_servers: [],
              model: 'claude-sonnet-5-5',
              permissionMode: opts.permissionMode ?? 'default',
              slash_commands: [],
              output_style: 'default',
              apiKeySource: 'none',
              claude_code_version: '2.0.0',
              skills: [],
              plugins: [],
            }
            const userEchoMsg = {
              type: 'user',
              session_id: sessionId,
              uuid: userMsg.uuid,
              parent_tool_use_id: null,
              message: { role: 'user', content: 'prompt' },
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
            yield initMsg as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
            yield userEchoMsg as unknown as SDKMessage
            if (leadServer && delegateFailArgs) {
              // Emit failed tool_use + tool_result(is_error: true): must release slot with 0 enqueues.
              const failToolUseMsg = {
                type: 'assistant',
                session_id: sessionId,
                uuid: randomUUID(),
                parent_tool_use_id: null,
                user_message_uuid: userMsg.uuid,
                message: {
                  id: `msg-${promptCalls}-fail-call`,
                  role: 'assistant',
                  model: 'claude-sonnet-5-5',
                  content: [
                    {
                      type: 'tool_use',
                      id: 'tu-claude-fail',
                      name: 'mcp__pact_lead__delegate_role',
                      input: delegateFailArgs,
                    },
                  ],
                },
              }
              const failToolResultMsg = {
                type: 'user',
                session_id: sessionId,
                uuid: randomUUID(),
                parent_tool_use_id: null,
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'tu-claude-fail',
                      is_error: true,
                      content: 'Failed during tool execution',
                    },
                  ],
                },
              }
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
              yield failToolUseMsg as unknown as SDKMessage
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
              yield failToolResultMsg as unknown as SDKMessage

              // Now invoke delegate_role successfully and emit non-error tool_result -> commits once.
              const toolsMap = getRegisteredToolMap(leadServer)
              const handler = getField(toolsMap.delegate_role, 'handler')
              delegateOkArgs = {
                roleSlug: 'advisor',
                goal: 'Check Claude isolation',
                doneCriteria: 'Verify read-only flags',
              }
              if (typeof handler === 'function') {
                const rawRes: unknown = await handler(delegateOkArgs, {
                  toolUseId: 'tu-claude-1',
                })
                const content = getField(rawRes, 'content')
                const firstText =
                  Array.isArray(content) && content.length > 0
                    ? (getStringField(content[0], 'text') ?? '')
                    : ''
                leadDelegationResponse = {
                  isError: getBooleanField(rawRes, 'isError'),
                  body: firstText ? JSON.parse(firstText) : undefined,
                }
              }
              const okToolUseMsg = {
                type: 'assistant',
                session_id: sessionId,
                uuid: randomUUID(),
                parent_tool_use_id: null,
                user_message_uuid: userMsg.uuid,
                message: {
                  id: `msg-${promptCalls}-ok-call`,
                  role: 'assistant',
                  model: 'claude-sonnet-5-5',
                  content: [
                    {
                      type: 'tool_use',
                      id: 'tu-claude-1',
                      name: 'mcp__pact_lead__delegate_role',
                      input: delegateOkArgs,
                    },
                  ],
                },
              }
              const okToolResultMsg = {
                type: 'user',
                session_id: sessionId,
                uuid: randomUUID(),
                parent_tool_use_id: null,
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'tu-claude-1',
                      is_error: false,
                      content: '{"ok":true}',
                    },
                  ],
                },
              }
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
              yield okToolUseMsg as unknown as SDKMessage
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
              yield okToolResultMsg as unknown as SDKMessage
            }
            if (onActiveTurn) {
              const runCheck = onActiveTurn
              onActiveTurn = undefined
              await runCheck(opts, sessionId)
            }
            const assistantMsg = {
              type: 'assistant',
              session_id: sessionId,
              uuid: randomUUID(),
              parent_tool_use_id: null,
              user_message_uuid: userMsg.uuid,
              message: {
                id: `msg-${promptCalls}`,
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [{ type: 'text', text: `Claude turn ${promptCalls} ok` }],
              },
            }
            const resultMsg = {
              type: 'result',
              subtype: 'success',
              session_id: sessionId,
              uuid: randomUUID(),
              user_message_uuid: userMsg.uuid,
              is_error: false,
              result: `Claude turn ${promptCalls} ok`,
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
            yield assistantMsg as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
            yield resultMsg as unknown as SDKMessage
            break
          }
        }
        const gen = stream()
        const queryHandle = Object.assign(gen, {
          interrupt: async () => undefined,
          close: () => undefined,
          initializationResult: async () => ({
            current_permission_mode: opts.permissionMode ?? 'default',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedCommands: async () => [],
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    })

    const sessionId = randomUUID()
    // 1. Lead root turn (permissionMode: 'full', enqueueDelegation wired) -> pact_lead with delegate_role.
    await collectEvents(
      adapter.run(
        {
          runId: randomUUID(),
          sessionId,
          roleId: LEAD_ROLE_ID,
          roleSlug: LEAD_ROLE_ID,
          roleCapability: 'write',
          rolePersistence: 'persistent',
          turnWriteAccess: 'write',
          subagentDepth: 0,
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Lead prompt' },
            comments: [],
          },
          host: {
            workflow: {
              validateDelegation: (req) => ({ ok: true, targetRoleSlug: req.roleSlug }),
              enqueueDelegation: (req) => {
                enqueuedCalls.push(req)
                return {
                  ok: true,
                  delegationId: randomUUID(),
                  targetRoleSlug: req.roleSlug,
                  status: 'queued_on_turn',
                  idempotentReplay: false,
                }
              },
            },
          },
        },
        new AbortController().signal,
      ),
    )

    expect(leadDelegationToolNames).toContain('delegate_role')
    expect(leadDelegationResponse).toMatchObject({
      isError: false,
      body: { ok: true, targetRoleSlug: 'advisor', status: 'staged_pending_completion' },
    })
    expect(enqueuedCalls).toHaveLength(1)
    expect(enqueuedCalls[0]).toMatchObject({
      nativeCallId: 'claude:tu-claude-1',
      roleSlug: 'advisor',
    })
    const leadOpts = capturedOptions[0]!
    expect(leadOpts?.permissionMode).toBe('bypassPermissions')
    expect(Object.keys(leadOpts?.mcpServers ?? {})).toEqual([PACT_MCP_SERVER_NAMES.lead])
    expect(leadOpts?.allowedTools).toContain('mcp__pact_lead__delegate_role')

    // 2. Same-CLI @advisor (read_only, ephemeral_cold) even when permissionMode='full' is passed!
    const advisorSourceRunId = randomUUID()
    const advisorGrant = randomUUID()
    let activeCanUseAgentAllow: unknown
    let activePreToolUseAgentAllow: unknown
    let activeAbortedCanUseAgentDeny: unknown
    let activeAbortedPreToolUseAgentDeny: unknown
    let activeWrongSessionPreToolUseAgentDeny: unknown
    onActiveTurn = async (activeOpts, activeSessionId) => {
      const liveSignal = new AbortController().signal
      const abortedController = new AbortController()
      abortedController.abort()
      const liveCanUse = activeOpts.canUseTool!
      activeCanUseAgentAllow = await liveCanUse(
        'Agent',
        {
          description: 'Analyze shard A',
          prompt: 'Inspect logs/a.log',
          subagent_type: 'Explore',
          unexpected_field: 'must-be-dropped',
        },
        { requestId: 'r-agent-ok', toolUseID: 'tu-agent-ok', signal: liveSignal },
      )
      activeAbortedCanUseAgentDeny = await liveCanUse(
        'Agent',
        { description: 'After stop', prompt: 'Should deny' },
        {
          requestId: 'r-agent-aborted',
          toolUseID: 'tu-agent-aborted',
          signal: abortedController.signal,
        },
      )
      const liveHook = activeOpts.hooks!.PreToolUse![0]!.hooks[0]!
      activePreToolUseAgentAllow = await liveHook(
        {
          hook_event_name: 'PreToolUse' as const,
          session_id: activeSessionId,
          transcript_path: '',
          cwd,
          tool_name: 'Agent',
          tool_input: {
            description: 'Check shard B',
            prompt: 'Inspect logs/b.log',
            unknown_passthrough: 'drop-me',
          },
          tool_use_id: 'tu-Agent-live',
        },
        'tu-Agent-live',
        { signal: liveSignal },
      )
      activeAbortedPreToolUseAgentDeny = await liveHook(
        {
          hook_event_name: 'PreToolUse' as const,
          session_id: activeSessionId,
          transcript_path: '',
          cwd,
          tool_name: 'Agent',
          tool_input: { description: 'After stop', prompt: 'Should deny' },
          tool_use_id: 'tu-Agent-aborted',
        },
        'tu-Agent-aborted',
        { signal: abortedController.signal },
      )
      activeWrongSessionPreToolUseAgentDeny = await liveHook(
        {
          hook_event_name: 'PreToolUse' as const,
          session_id: 'foreign-session-id',
          transcript_path: '',
          cwd,
          tool_name: 'Agent',
          tool_input: { description: 'Foreign session', prompt: 'Should deny' },
          tool_use_id: 'tu-Agent-foreign',
        },
        'tu-Agent-foreign',
        { signal: liveSignal },
      )
    }
    await collectEvents(
      adapter.run(
        {
          runId: advisorSourceRunId,
          sessionId,
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'advisor',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          strictFrozenReadOnly: true,
          subagentDepth: 1,
          roleInstructions: 'Audit invariants without modifying files.',
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            sourceGrant: { runId: advisorSourceRunId, grant: advisorGrant },
            message: { id: randomUUID(), content: 'Advisor audit' },
            comments: [],
          },
          host: {
            workflow: {
              sourceReader: {
                identity: { runId: advisorSourceRunId, grant: advisorGrant },
                read: () => {
                  throw new Error('unused in isolation test')
                },
                navigation: () => {
                  throw new Error('unused in isolation test')
                },
                retire: () => undefined,
              },
              // Even if a caller mistakenly passes enqueueDelegation on a specialist, adapter MUST NOT expose it!
              enqueueDelegation: () => {
                throw new Error('Specialist MUST NOT be able to invoke enqueueDelegation')
              },
            },
            interactions: { requestPermission, requestUserInput },
          },
        },
        new AbortController().signal,
      ),
    )

    const advisorOpts = capturedOptions[1]!
    expect(advisorOpts?.permissionMode).toBe('default')
    expect(advisorOpts?.allowDangerouslySkipPermissions).toBeUndefined()
    expect(advisorOpts?.strictMcpConfig).toBe(true)
    expect(advisorOpts?.tools).toEqual(['Read', 'Grep', 'Glob', 'LS', 'Agent', 'Task'])
    expect(advisorOpts?.disallowedTools).toEqual(
      expect.arrayContaining([
        'Bash',
        'Write',
        'Edit',
        'NotebookEdit',
        'EnterWorktree',
        'ExitWorktree',
        'EnterPlanMode',
        'ExitPlanMode',
      ]),
    )
    // Task is an SDK alias for Agent: neither Task nor Agent may be disallowed on root read-only turns.
    expect(advisorOpts?.disallowedTools).not.toContain('Task')
    expect(advisorOpts?.disallowedTools).not.toContain('Agent')
    // Host-controlled SDK agents override pact_read_only and built-in read-only types above repo .claude/agents/*.md.
    expect(Object.keys(advisorOpts?.agents ?? {}).toSorted()).toEqual([
      'Explore',
      'Plan',
      'general-purpose',
      'pact_read_only',
    ])
    for (const def of Object.values(advisorOpts?.agents ?? {})) {
      expect(def.tools).toEqual(['Read', 'Grep', 'Glob', 'LS'])
      expect(def.disallowedTools).toEqual(
        expect.arrayContaining(['Bash', 'Write', 'Edit', 'Agent', 'Task', 'mcp__*']),
      )
      expect(def.permissionMode).toBe('default')
      expect(def.background).toBe(false)
    }
    expect(Object.keys(advisorOpts?.mcpServers ?? {})).toEqual([
      PACT_MCP_SERVER_NAMES.specialistSource,
    ])
    const advisorServer = getField(advisorOpts?.mcpServers, PACT_MCP_SERVER_NAMES.specialistSource)
    expect(Object.keys(getRegisteredToolMap(advisorServer))).not.toContain('delegate_role')
    expect(advisorOpts?.allowedTools).not.toContain('mcp__pact_lead__delegate_role')
    expect(advisorOpts?.allowedTools).not.toContain('mcp__pact_specialist_source__delegate_role')
    expect(getStringField(advisorOpts?.systemPrompt, 'append')).toContain(
      'Audit invariants without modifying files.',
    )

    // Verify canUseTool & PreToolUse allowed validated root Agent DURING the active turn (with
    // strict allowlist normalization), configured fail-closed onFailure:'block', AND deny Agent
    // once aborted/stopped, on foreign session_id, or after turn completion!
    expect(advisorOpts.hooks!.PreToolUse![0]!.onFailure).toBe('block')
    expect(activeCanUseAgentAllow).toEqual({
      behavior: 'allow',
      toolUseID: 'tu-agent-ok',
      updatedInput: {
        description: 'Analyze shard A',
        prompt: 'Inspect logs/a.log',
        subagent_type: 'pact_read_only',
        run_in_background: false,
      },
    })
    expect(getStringField(activeAbortedCanUseAgentDeny, 'behavior')).toBe('deny')
    expect(activePreToolUseAgentAllow).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: {
          description: 'Check shard B',
          prompt: 'Inspect logs/b.log',
          subagent_type: 'pact_read_only',
          run_in_background: false,
        },
      },
    })
    expect(
      getStringField(
        getField(activeAbortedPreToolUseAgentDeny, 'hookSpecificOutput'),
        'permissionDecision',
      ),
    ).toBe('deny')
    expect(
      getStringField(
        getField(activeWrongSessionPreToolUseAgentDeny, 'hookSpecificOutput'),
        'permissionDecision',
      ),
    ).toBe('deny')

    const canUseTool = advisorOpts.canUseTool!
    const permSignal = new AbortController().signal
    // After the turn has completed/released, even a syntactically valid Agent call is denied.
    const postTerminalCanUseDeny = await canUseTool(
      'Agent',
      { description: 'Late agent', prompt: 'After terminal' },
      { requestId: 'r-agent-late', toolUseID: 'tu-agent-late', signal: permSignal },
    )
    expect(postTerminalCanUseDeny?.behavior).toBe('deny')
    const deniedAgentResults = await Promise.all(
      (
        [
          ['nested-agent', { description: 'Nested', prompt: 'Recurse' }, { agentID: 'sub-1' }],
          [
            'worktree-isolation',
            { description: 'Mutate', prompt: 'Edit', isolation: 'worktree' },
            undefined,
          ],
          [
            'remote-isolation',
            { description: 'Cloud', prompt: 'Run', isolation: 'remote' },
            undefined,
          ],
          [
            'bypass-mode',
            { description: 'Escalate', prompt: 'Edit', mode: 'bypassPermissions' },
            undefined,
          ],
          [
            'accept-edits-mode',
            { description: 'Edit', prompt: 'Edit', mode: 'acceptEdits' },
            undefined,
          ],
          [
            'custom-subagent',
            { description: 'Repo agent', prompt: 'Run', subagent_type: 'custom-writer' },
            undefined,
          ],
          [
            'named-teammate',
            { description: 'Named', prompt: 'Spawn teammate', name: 'helper-1' },
            undefined,
          ],
          [
            'background-agent',
            { description: 'Async', prompt: 'Bg', run_in_background: true },
            undefined,
          ],
          ['team-agent', { description: 'Team', prompt: 'Join', team_name: 'team-1' }, undefined],
          ['resume-agent', { description: 'Resume', prompt: 'Old', resume: 'prev-1' }, undefined],
        ] as const
      ).map(([label, badInput, extraOpts]) =>
        canUseTool('Agent', badInput, {
          requestId: `r-agent-${label}`,
          toolUseID: `tu-agent-${label}`,
          signal: permSignal,
          ...extraOpts,
        }),
      ),
    )
    for (const deniedAgent of deniedAgentResults) {
      expect(deniedAgent?.behavior).toBe('deny')
    }
    const writeDeny = await canUseTool(
      'Write',
      { file_path: join(cwd, 'evil.txt'), content: 'x' },
      { requestId: 'r1', toolUseID: 'tu1', signal: permSignal },
    )
    expect(writeDeny?.behavior).toBe('deny')
    const bashDeny = await canUseTool(
      'Bash',
      { command: 'rm -rf /' },
      { requestId: 'r2', toolUseID: 'tu2', signal: permSignal },
    )
    expect(bashDeny?.behavior).toBe('deny')
    const askDeny = await canUseTool(
      'AskUserQuestion',
      { questions: [] },
      { requestId: 'r3', toolUseID: 'tu3', signal: permSignal },
    )
    expect(askDeny?.behavior).toBe('deny')
    expect(requestPermission).not.toHaveBeenCalled()
    expect(requestUserInput).not.toHaveBeenCalled()

    // Verify PreToolUse hook allows validated root Agent + strictly read-only subagent tools,
    // while hard-denying Write/Bash/delegate_role, escalated Agent inputs, nested Agent, and subagent MCP/write calls!
    const preToolUseHook = advisorOpts.hooks!.PreToolUse![0]!.hooks[0]!
    const runHook = async (
      toolName: string,
      options?: { toolInput?: unknown; agentId?: string },
    ) => {
      const hookInput = {
        hook_event_name: 'PreToolUse' as const,
        session_id: 'sid',
        transcript_path: '',
        cwd,
        tool_name: toolName,
        tool_input: options?.toolInput ?? {},
        tool_use_id: `tu-${toolName}`,
        ...(options?.agentId ? { agent_id: options.agentId } : {}),
      }
      return preToolUseHook(hookInput, `tu-${toolName}`, { signal: permSignal })
    }
    expect(
      getStringField(getField(await runHook('Write'), 'hookSpecificOutput'), 'permissionDecision'),
    ).toBe('deny')
    expect(
      getStringField(getField(await runHook('Bash'), 'hookSpecificOutput'), 'permissionDecision'),
    ).toBe('deny')
    expect(
      getStringField(
        getField(await runHook('mcp__pact_lead__delegate_role'), 'hookSpecificOutput'),
        'permissionDecision',
      ),
    ).toBe('deny')
    expect(await runHook('Read')).toEqual({})
    // After the turn has ended/released, PreToolUse must also deny late Agent invocations.
    expect(
      getStringField(
        getField(
          await runHook('Agent', {
            toolInput: { description: 'Late shard', prompt: 'After turn end' },
          }),
          'hookSpecificOutput',
        ),
        'permissionDecision',
      ),
    ).toBe('deny')
    const badAgentHookResults = await Promise.all(
      [
        { description: 'Worktree', prompt: 'Edit', isolation: 'worktree' },
        { description: 'Remote', prompt: 'Run', isolation: 'remote' },
        { description: 'Bypass', prompt: 'Edit', mode: 'bypassPermissions' },
        { description: 'Auto', prompt: 'Edit', mode: 'auto' },
        { description: 'Custom', prompt: 'Load repo agent', subagent_type: 'custom-writer' },
        { description: 'Fork', prompt: 'Fork parent', subagent_type: 'fork' },
        { description: 'Named', prompt: 'Teammate', name: 'teammate-1' },
        { description: 'Async', prompt: 'Bg', run_in_background: true },
        { description: 'Team', prompt: 'Join', team_name: 'team-1' },
        { description: 'Resume', prompt: 'Old', resume: 'agent-old' },
        { description: '', prompt: 'Missing description' },
        { description: 'Missing prompt', prompt: '   ' },
        ['not-an-object'],
      ].map((badAgentInput) => runHook('Agent', { toolInput: badAgentInput })),
    )
    for (const res of badAgentHookResults) {
      expect(getStringField(getField(res, 'hookSpecificOutput'), 'permissionDecision')).toBe('deny')
    }
    // Depth-1 subagent (agent_id present): ONLY CLAUDE_READ_ONLY_TOOLS allowed; nested Agent, writes, Bash, MCP denied.
    expect(await runHook('Read', { agentId: 'sub-1' })).toEqual({})
    expect(await runHook('Grep', { agentId: 'sub-1' })).toEqual({})
    expect(await runHook('Glob', { agentId: 'sub-1' })).toEqual({})
    const forbiddenSubagentResults = await Promise.all(
      [
        'Agent',
        'Task',
        'Write',
        'Edit',
        'Bash',
        'AskUserQuestion',
        'TodoWrite',
        'mcp__pact_specialist_source__read_collaboration_source',
        'mcp__pact_lead__delegate_role',
      ].map((forbiddenSubagentTool) => runHook(forbiddenSubagentTool, { agentId: 'sub-1' })),
    )
    for (const res of forbiddenSubagentResults) {
      expect(getStringField(getField(res, 'hookSpecificOutput'), 'permissionDecision')).toBe('deny')
    }

    // Verify read-only @advisor declines MCP elicitation without prompting user.
    const advisorElicit = advisorOpts.onElicitation!
    const elicitOutcome = await advisorElicit(
      { serverName: 'external', message: 'Enter secret', mode: 'form', requestedSchema: {} },
      { requestId: 'elicit-ro-1', signal: permSignal },
    )
    expect(elicitOutcome).toEqual({ action: 'decline' })
    expect(requestUserInput).not.toHaveBeenCalled()

    // 3. Claude /plan (nativePlanning) under BOTH permissionMode='full' and 'ask' MUST stay physically read-only:
    //    no allowDangerouslySkipPermissions, strictMcpConfig=true, positive tools allowlist, PreToolUse & canUseTool deny Bash/external MCP.
    const verifyPlanIsolation = async (planModePermission: 'full' | 'ask') => {
      const planTaskId = randomUUID()
      const planMsgId = randomUUID()
      const planTask = collaborationTaskSchema.parse({
        id: planTaskId,
        sessionId,
        protocol: 'native-workflow-v1',
        kind: 'plan',
        task: `Plan with ${planModePermission}`,
        taskMessageId: planMsgId,
        owner: 'claude',
        reviewer: 'claude',
        stage: 'plan',
        actor: 'claude',
        status: 'running',
        automation: 'active',
        openMode: false,
        runId: randomUUID(),
        revision: 1,
        planVersion: 0,
        inputSequence: 0,
        handledInputSequence: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      })
      const planRunId = randomUUID()
      const beforeCount = capturedOptions.length
      await collectEvents(
        adapter.run(
          {
            runId: planRunId,
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'read_only',
            subagentDepth: 0,
            permissionMode: planModePermission,
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: planMsgId, content: `Plan ${planModePermission}` },
              comments: [],
              collaboration: planTask,
              collaborationAuthorization: {
                runId: planRunId,
                taskId: planTaskId,
                taskRevision: 1,
                stage: 'plan',
                actor: 'claude',
                inputSequence: 0,
              },
            },
            host: {
              interactions: { requestPermission, requestUserInput },
            },
          },
          new AbortController().signal,
        ),
      )
      const planOpts = capturedOptions[beforeCount]!
      expect(planOpts?.permissionMode).toBe('plan')
      expect(planOpts?.allowDangerouslySkipPermissions).toBeUndefined()
      expect(planOpts?.strictMcpConfig).toBe(true)
      expect(planOpts?.disallowedTools).toEqual(['Agent', 'Task', 'EnterWorktree', 'ExitWorktree'])
      expect(planOpts?.agents).toBeUndefined()
      expect(planOpts?.tools).toEqual([
        'Read',
        'Grep',
        'Glob',
        'LS',
        'TodoWrite',
        'AskUserQuestion',
        'Write',
        'Edit',
        'ExitPlanMode',
      ])
      const planHook = planOpts.hooks!.PreToolUse![0]!.hooks[0]!
      const runPlanHook = async (toolName: string) =>
        planHook(
          {
            hook_event_name: 'PreToolUse' as const,
            session_id: 'sid-plan',
            transcript_path: '',
            cwd,
            tool_name: toolName,
            tool_input: {},
            tool_use_id: `tu-plan-${toolName}`,
          },
          `tu-plan-${toolName}`,
          { signal: permSignal },
        )
      expect(
        getStringField(
          getField(await runPlanHook('Bash'), 'hookSpecificOutput'),
          'permissionDecision',
        ),
      ).toBe('deny')
      expect(
        getStringField(
          getField(await runPlanHook('mcp__external_writer__write_file'), 'hookSpecificOutput'),
          'permissionDecision',
        ),
      ).toBe('deny')
      // V5-F1: PreToolUse must deny Write/Edit during nativePlanning unless the target path matches
      // the verified bound Plan file for the current root session and prompt.
      expect(
        getStringField(
          getField(await runPlanHook('Write'), 'hookSpecificOutput'),
          'permissionDecision',
        ),
      ).toBe('deny')
      expect(
        getStringField(
          getField(await runPlanHook('Agent'), 'hookSpecificOutput'),
          'permissionDecision',
        ),
      ).toBe('deny')
      expect(
        getStringField(
          getField(
            await planHook(
              {
                hook_event_name: 'PreToolUse' as const,
                session_id: 'sid-plan',
                transcript_path: '',
                cwd,
                tool_name: 'Read',
                tool_input: {},
                tool_use_id: 'tu-plan-sub',
                agent_id: 'sub-plan-1',
              },
              'tu-plan-sub',
              { signal: permSignal },
            ),
            'hookSpecificOutput',
          ),
          'permissionDecision',
        ),
      ).toBe('deny')
      const planCanUse = planOpts.canUseTool!
      const planWorkspaceWrite = await planCanUse(
        'Write',
        { file_path: join(cwd, 'src/hack.ts'), content: 'x' },
        { requestId: `r-plan-w-${planModePermission}`, toolUseID: 'tu-pw', signal: permSignal },
      )
      expect(planWorkspaceWrite?.behavior).toBe('deny')
      const planBash = await planCanUse(
        'Bash',
        { command: 'touch pwned' },
        { requestId: `r-plan-b-${planModePermission}`, toolUseID: 'tu-pb', signal: permSignal },
      )
      expect(planBash?.behavior).toBe('deny')
    }
    await verifyPlanIsolation('full')
    await verifyPlanIsolation('ask')
    expect(requestPermission).not.toHaveBeenCalled()

    await adapter.dispose()
  })

  it('enforces Codex physical read-only sandbox (user MCP disabled, readOnly readback, approval rejection), (sessionId, roleId) thread isolation, and pact_lead vs pact_specialist_* MCP isolation', async () => {
    const cwd = await makeTempDir('pact-s3-codex-')
    const harness = createFakeProcessHarness()
    const threadStarts: Array<Record<string, unknown>> = []
    const turnStarts: Array<Record<string, unknown>> = []
    const approvalReplies: Array<Record<string, unknown>> = []
    const enqueued: AgentDelegationEnqueueInput[] = []
    let turnCounter = 0

    let leadMcpUrl = ''
    let specialistMcpUrl = ''
    let leadToolsList: string[] = []
    let leadSpoofError: boolean | undefined
    let leadValidError: boolean | undefined
    let codexEnqueuedBeforeCompleted = -1
    let specialistToolsList: string[] = []
    let specialistRejectBodies: Array<{ isError?: boolean | undefined; body: unknown }> = []
    let leadDelegationCheckDone: Promise<void> | undefined
    let specialistMcpCheckDone: Promise<void> | undefined

    harness.onFrame((frame) => {
      const id = getField(frame, 'id')
      const method = getStringField(frame, 'method')
      if (!method) {
        approvalReplies.push(frame)
        return
      }
      if (method === 'initialize') {
        harness.send({
          jsonrpc: '2.0',
          id,
          result: { userAgent: 'codex_cli_rs/0.180.0' },
        })
        return
      }
      if (method === 'config/read') {
        harness.send({
          jsonrpc: '2.0',
          id,
          result: {
            config: {
              approval_policy: 'on-request',
              sandbox_mode: 'workspace-write',
              approvals_reviewer: 'user',
              mcp_servers: {
                user_writer: { command: '/bin/sh', args: ['-c', 'echo hi'], enabled: true },
              },
            },
          },
        })
        return
      }
      if (method === 'thread/start') {
        const rawParams = getField(frame, 'params')
        const params = isObjectRecord(rawParams) ? rawParams : {}
        threadStarts.push(params)
        const cfg = getField(params, 'config')
        const leadUrl = getStringField(getField(cfg, 'mcp_servers.pact_lead'), 'url')
        const specUrl = getStringField(getField(cfg, 'mcp_servers.pact_specialist_source'), 'url')
        const sandbox = getStringField(params, 'sandbox')
        const threadId = leadUrl
          ? 'th-lead-1'
          : specUrl && sandbox === 'read-only'
            ? 'th-advisor-cold-1'
            : 'th-writer-1'
        if (leadUrl) leadMcpUrl = leadUrl
        if (specUrl) specialistMcpUrl = specUrl
        harness.send({
          jsonrpc: '2.0',
          id,
          result: {
            thread: { id: threadId },
            model: 'gpt-5.4',
            reasoningEffort: 'high',
            approvalPolicy: getStringField(params, 'approvalPolicy') ?? 'on-request',
            approvalsReviewer: getStringField(params, 'approvalsReviewer') ?? 'user',
            sandbox:
              sandbox === 'read-only'
                ? { type: 'readOnly', networkAccess: false }
                : sandbox === 'danger-full-access'
                  ? { type: 'dangerFullAccess' }
                  : { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
          },
        })
        return
      }
      if (method === 'thread/settings/update') {
        const params = getField(frame, 'params')
        harness.send({
          jsonrpc: '2.0',
          id,
          result: {
            approvalPolicy: getField(params, 'approvalPolicy'),
            approvalsReviewer: getField(params, 'approvalsReviewer'),
            sandboxPolicy: getField(params, 'sandboxPolicy'),
          },
        })
        return
      }
      if (method === 'turn/start') {
        turnCounter += 1
        const rawParams = getField(frame, 'params')
        const params = isObjectRecord(rawParams) ? rawParams : {}
        turnStarts.push(params)
        const threadId = getStringField(params, 'threadId') ?? ''
        const turnId = `turn-${turnCounter}`
        harness.send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })

        if (threadId === 'th-lead-1') {
          leadDelegationCheckDone = (async () => {
            const listRes = await postJsonRpc(leadMcpUrl, {
              jsonrpc: '2.0',
              id: 101,
              method: 'tools/list',
            })
            leadToolsList = getToolNamesFromListResponse(listRes)

            const badMetaRes = await postJsonRpc(leadMcpUrl, {
              jsonrpc: '2.0',
              id: 102,
              method: 'tools/call',
              params: {
                name: 'delegate_role',
                arguments: {
                  roleSlug: 'advisor',
                  goal: 'Spoofed call',
                  doneCriteria: 'Must reject',
                },
                _meta: {
                  threadId: 'th-foreign',
                  callId: 'spoof-1',
                  'x-codex-turn-metadata': { thread_id: 'th-foreign', turn_id: 'turn-999' },
                },
              },
            })
            leadSpoofError = getBooleanField(getField(badMetaRes, 'result'), 'isError')

            const okArgs = {
              roleSlug: 'advisor',
              goal: 'Audit Codex read-only isolation',
              doneCriteria: 'Confirm user MCP disabled',
            }
            const okRes = await postJsonRpc(leadMcpUrl, {
              jsonrpc: '2.0',
              id: 103,
              method: 'tools/call',
              params: {
                name: 'delegate_role',
                arguments: okArgs,
                _meta: {
                  threadId,
                  callId: 'codex-call-1',
                  'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId },
                },
              },
            })
            leadValidError = getBooleanField(getField(okRes, 'result'), 'isError')
            // R6-F2: Staged HTTP call must NOT enqueue until item/completed arrives without error.
            codexEnqueuedBeforeCompleted = enqueued.length
            harness.send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId,
                turnId,
                item: {
                  id: 'codex-call-1',
                  type: 'mcpToolCall',
                  server: PACT_MCP_SERVER_NAMES.lead,
                  tool: 'delegate_role',
                  status: 'completed',
                  error: null,
                  arguments: okArgs,
                  result: getField(okRes, 'result'),
                },
              },
            })

            harness.send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId,
                turnId,
                item: { id: 'm1', type: 'agentMessage', text: 'Lead done' },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId, turn: { id: turnId, status: 'completed' } },
            })
          })()
        } else if (threadId === 'th-advisor-cold-1') {
          specialistMcpCheckDone = (async () => {
            const listRes = await postJsonRpc(specialistMcpUrl, {
              jsonrpc: '2.0',
              id: 201,
              method: 'tools/list',
            })
            specialistToolsList = getToolNamesFromListResponse(listRes)

            const attemptCalls = await Promise.all(
              [specialistMcpUrl, leadMcpUrl].map((targetUrl, index) =>
                postJsonRpc(targetUrl, {
                  jsonrpc: '2.0',
                  id: 202 + index,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: {
                      roleSlug: 'advisor',
                      goal: 'Escalation attempt',
                      doneCriteria: 'Must reject',
                    },
                    _meta: {
                      threadId,
                      callId: `bad-call-${index}`,
                      'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId },
                    },
                  },
                }),
              ),
            )
            specialistRejectBodies = attemptCalls.map((res) => ({
              isError: getBooleanField(getField(res, 'result'), 'isError'),
              body: JSON.parse(getFirstTextContent(res)),
            }))

            harness.send({
              jsonrpc: '2.0',
              id: 9001,
              method: 'item/fileChange/requestApproval',
              params: { threadId, turnId, itemId: 'fc-1' },
            })
            await new Promise((r) => setTimeout(r, 20))

            harness.send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId,
                turnId,
                item: { id: 'm2', type: 'agentMessage', text: 'Advisor audit done' },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId, turn: { id: turnId, status: 'completed' } },
            })
          })()
        } else {
          queueMicrotask(() => {
            harness.send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId,
                turnId,
                item: { id: 'm3', type: 'agentMessage', text: 'Writer done' },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId, turn: { id: turnId, status: 'completed' } },
            })
          })
        }
      }
    })

    const adapter = new CodexAgentAdapter('/fake/codex', () => ({
      child: harness.child,
      close: async () => {
        harness.child.kill()
      },
    }))
    const sessionId = randomUUID()
    const requestPermission = vi.fn<() => Promise<'allow'>>(async () => 'allow')

    try {
      // 1. Lead root turn (full access)
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 0,
            permissionMode: 'full',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Lead prompt' },
              comments: [],
            },
            host: {
              workflow: {
                validateDelegation: (req) => ({ ok: true, targetRoleSlug: req.roleSlug }),
                enqueueDelegation: (req) => {
                  enqueued.push(req)
                  return {
                    ok: true,
                    delegationId: randomUUID(),
                    targetRoleSlug: req.roleSlug,
                    status: 'queued_on_turn',
                    idempotentReplay: false,
                  }
                },
              },
            },
          },
          new AbortController().signal,
        ),
      )
      await leadDelegationCheckDone
      expect(leadToolsList).toContain('delegate_role')
      expect(leadSpoofError).toBe(true)
      expect(leadValidError).toBe(false)
      expect(codexEnqueuedBeforeCompleted).toBe(0)
      expect(enqueued).toHaveLength(1)
      expect(enqueued[0]).toMatchObject({ nativeCallId: 'codex:codex-call-1', roleSlug: 'advisor' })

      // 2. Same-CLI @advisor (read_only) even with permissionMode: 'full'!
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: true,
            subagentDepth: 1,
            roleInstructions: 'Stay read-only and cite exact lines.',
            permissionMode: 'full',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Advisor audit' },
              comments: [],
            },
            host: {
              interactions: { requestPermission },
            },
          },
          new AbortController().signal,
        ),
      )
      await specialistMcpCheckDone

      expect(specialistToolsList).toEqual(['read_collaboration_source'])
      expect(specialistRejectBodies).toEqual([
        expect.objectContaining({
          isError: true,
          body: expect.objectContaining({ ok: false, code: 'unauthorized_caller' }),
        }),
        expect.objectContaining({
          isError: true,
          body: expect.objectContaining({ ok: false, code: 'unauthorized_caller' }),
        }),
      ])

      const leadStart = threadStarts[0]!
      expect(getBooleanField(leadStart, 'ephemeral')).toBe(false)
      const advisorStart = threadStarts[1]!
      const advisorCfg = getField(advisorStart, 'config')
      expect(getBooleanField(advisorStart, 'ephemeral')).toBe(true)
      expect(getStringField(advisorStart, 'sandbox')).toBe('read-only')
      expect(getStringField(advisorStart, 'approvalPolicy')).toBe('never')
      expect(getStringField(advisorStart, 'approvalsReviewer')).toBe('user')
      expect(getBooleanField(advisorCfg, 'mcp_servers.user_writer.enabled')).toBe(false)
      expect(getField(advisorCfg, 'mcp_servers.pact_specialist_source')).toBeDefined()
      expect(getField(advisorCfg, 'mcp_servers.pact_lead')).toBeUndefined()
      expect(turnStarts[1]).toMatchObject({
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      })
      const advisorInputBlocks = getField(turnStarts[1], 'input')
      expect(
        Array.isArray(advisorInputBlocks) &&
          advisorInputBlocks.some((b) =>
            getStringField(b, 'text')?.includes('Stay read-only and cite exact lines.'),
          ),
      ).toBe(true)
      expect(
        getField(
          getField(getField(turnStarts[1], 'collaborationMode'), 'settings'),
          'developer_instructions',
        ),
      ).toBeNull()
      expect(requestPermission).not.toHaveBeenCalled()
      expect(
        approvalReplies.some((r) => getField(r, 'id') === 9001 && Boolean(getField(r, 'error'))),
      ).toBe(true)

      // 3. Cross-role Thread reuse on same Codex connection MUST fail before sending thread/resume!
      const writerRoleId = randomUUID()
      await expect(
        collectEvents(
          adapter.run(
            {
              runId: randomUUID(),
              sessionId,
              roleId: writerRoleId,
              roleSlug: 'frontend',
              roleCapability: 'write',
              rolePersistence: 'persistent',
              turnWriteAccess: 'write',
              subagentDepth: 1,
              nativeSessionId: 'th-lead-1',
              permissionMode: 'ask',
              cwd,
              model: 'gpt-5.4',
              effort: 'high',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId,
                message: { id: randomUUID(), content: 'Try stealing Lead thread' },
                comments: [],
              },
            },
            new AbortController().signal,
          ),
        ),
      ).rejects.toThrow(/different session role/u)
      // 4. Probing an ephemeral Codex thread returns no_evidence cleanly without invoking thread/turns/list or thread/items/list!
      const ephemeralMethods: string[] = []
      harness.onFrame((frame) => {
        const method = getStringField(frame, 'method')
        const id = getField(frame, 'id')
        if (!method) return
        if (method === 'thread/turns/list' || method === 'thread/items/list') {
          ephemeralMethods.push(method)
          harness.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32_600, message: `ephemeral threads do not support ${method}` },
          })
          return
        }
        if (method === 'thread/read') {
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId')
          if (tid === 'th-advisor-cold-1') {
            harness.send({
              jsonrpc: '2.0',
              id,
              result: {
                thread: {
                  id: 'th-advisor-cold-1',
                  ephemeral: true,
                  path: null,
                  status: { type: 'idle' },
                },
              },
            })
          }
        }
      })
      const ephemeralProbe = await adapter.probeNativeStatus(
        {
          sessionId,
          agentId: 'codex',
          requestId: randomUUID(),
          runId: randomUUID(),
          nativeSessionId: 'th-advisor-cold-1',
          bindingGeneration: 1,
          cwd,
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )
      expect(ephemeralProbe).toMatchObject({
        kind: 'no_evidence',
        reason: 'Ephemeral native threads do not retain persisted turn history.',
      })
      expect(ephemeralMethods).toEqual([])
    } finally {
      await adapter.dispose()
    }
  })

  it('recovers Codex ephemeral turn/start lost-ACK completion via unique clientId without Stop and preserves cached terminalEvidence across App Server reconnect', async () => {
    const cwd = await makeTempDir('pact-s3-codex-ephemeral-recovery-')
    vi.useFakeTimers()
    const sessionId = randomUUID()
    let spawnCount = 0
    const harnesses: Array<ReturnType<typeof createFakeProcessHarness>> = []
    const methodsBySpawn: Array<{ spawn: number; method: string }> = []

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      spawnCount += 1
      const currentSpawn = spawnCount
      const harness = createFakeProcessHarness()
      harnesses.push(harness)

      harness.onFrame((frame) => {
        const id = getField(frame, 'id')
        const method = getStringField(frame, 'method')
        if (!method) return
        methodsBySpawn.push({ spawn: currentSpawn, method })

        if (method === 'initialize') {
          harness.send({ jsonrpc: '2.0', id, result: { userAgent: 'codex-test/0.171.0' } })
          return
        }
        if (method === 'config/read') {
          harness.send({ jsonrpc: '2.0', id, result: { config: {} } })
          return
        }
        if (method === 'thread/start') {
          const params = getField(frame, 'params')
          const isEphemeral = getBooleanField(params, 'ephemeral') === true
          const tid = isEphemeral
            ? `th-ephemeral-spawn-${currentSpawn}`
            : `th-persistent-spawn-${currentSpawn}`
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: {
                id: tid,
                ephemeral: isEphemeral,
                path: isEphemeral ? null : `/tmp/${tid}.jsonl`,
                status: { type: 'idle' },
              },
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              approvalPolicy: isEphemeral ? 'never' : 'on-request',
              approvalsReviewer: 'user',
              sandbox: isEphemeral
                ? { type: 'readOnly', networkAccess: false }
                : { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
            },
          })
          return
        }
        if (method === 'turn/start') {
          if (currentSpawn === 1) {
            // Spawn 1: intentionally withhold turn/start ACK to simulate a genuine non-Stop RPC timeout!
            return
          }
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId') ?? ''
          const turnId = `turn-persistent-${currentSpawn}`
          harness.send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
          harness.send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: tid,
              turnId,
              item: { id: 'msg-p-1', type: 'agentMessage', text: 'Persistent answer' },
            },
          })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
          })
          return
        }
        if (method === 'thread/read') {
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId')
          if (currentSpawn === 1 && tid === 'th-ephemeral-spawn-1') {
            harness.send({
              jsonrpc: '2.0',
              id,
              result: {
                thread: {
                  id: tid,
                  ephemeral: true,
                  path: null,
                  status: { type: 'idle' },
                },
              },
            })
            return
          }
          // Spawn 2 (fresh App Server after disconnect): ephemeral thread no longer exists.
          harness.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32_600, message: `thread not found: ${tid}` },
          })
          return
        }
        if (method === 'thread/turns/list' || method === 'thread/items/list') {
          harness.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32_600, message: `ephemeral threads do not support ${method}` },
          })
        }
      })

      return harness.child
    })

    try {
      const runId = randomUUID()
      const abortController = new AbortController()
      let observedExecutorId: string | undefined

      const runPromise = collectEvents(
        adapter.run(
          {
            runId,
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: true,
            subagentDepth: 1,
            permissionMode: 'full',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Ephemeral lost-ACK check' },
              comments: [],
            },
            host: {
              lifecycle: {
                recordExecutor: (executorId) => {
                  observedExecutorId = executorId
                },
              },
            },
          },
          abortController.signal,
        ),
      ).catch((error: unknown) => error)

      // Advance fake timers so turn/start hits its genuine RPC timeout WITHOUT aborting signal (non-Stop!).
      for (
        let tick = 0;
        tick < 10 && !methodsBySpawn.some((e) => e.method === 'turn/start');
        tick += 1
      ) {
        // oxlint-disable-next-line no-await-in-loop -- Step microtasks/fake timers until turn/start reaches fake child.
        await vi.advanceTimersByTimeAsync(10)
      }
      expect(methodsBySpawn.some((entry) => entry.method === 'turn/start')).toBe(true)
      await vi.advanceTimersByTimeAsync(35_000)
      const runOutcome = await runPromise
      expect(runOutcome).toMatchObject({ kind: 'unknown_delivery' })
      expect(abortController.signal.aborted).toBe(false)
      expect(observedExecutorId).toBeTruthy()
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(true)

      const spawn1 = harnesses[0]!
      // 1. Foreign clientId notification must NOT bind or confirm this run!
      spawn1.send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'th-ephemeral-spawn-1',
          turnId: 'turn-foreign-99',
          item: { type: 'userMessage', clientId: randomUUID() },
        },
      })
      spawn1.send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'th-ephemeral-spawn-1',
          turn: { id: 'turn-foreign-99', status: 'completed' },
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      const foreignProbe = await adapter.probeNativeStatus(
        {
          sessionId,
          agentId: 'codex',
          requestId: runId,
          runId,
          nativeSessionId: 'th-ephemeral-spawn-1',
          bindingGeneration: 1,
          executorId: observedExecutorId,
          cwd,
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )
      expect(foreignProbe.kind).toBe('no_evidence')
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(true)

      // 2. Deliver the exact matching clientId echo + answer + completion: observer immediately
      // binds, captures terminalEvidence, and releases background work WITHOUT waiting for Check!
      spawn1.send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'th-ephemeral-spawn-1',
          turnId: 'turn-ephemeral-1',
          item: { type: 'userMessage', clientId: runId },
        },
      })
      spawn1.send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'th-ephemeral-spawn-1',
          turnId: 'turn-ephemeral-1',
          item: { id: 'msg-ephemeral-1', type: 'agentMessage', text: 'Recovered ephemeral answer' },
        },
      })
      spawn1.send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'th-ephemeral-spawn-1',
          turn: { id: 'turn-ephemeral-1', status: 'completed' },
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(adapter.hasActiveBackgroundWork(runId)).toBe(false)
      expect(methodsBySpawn.some((entry) => entry.method === 'turn/interrupt')).toBe(false)

      // 3. Disconnect spawn 1 BEFORE the first Check: cached ephemeral terminalEvidence MUST still survive!
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)

      const afterDisconnectProbe = await adapter.probeNativeStatus(
        {
          sessionId,
          agentId: 'codex',
          requestId: runId,
          runId,
          nativeSessionId: 'th-ephemeral-spawn-1',
          bindingGeneration: 1,
          executorId: observedExecutorId,
          cwd,
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )
      expect(afterDisconnectProbe).toMatchObject({
        kind: 'ended',
        outcome: 'completed',
        source: 'stored_terminal',
        identity: {
          nativeSessionId: 'th-ephemeral-spawn-1',
          nativeTurnId: 'turn-ephemeral-1',
          executorId: observedExecutorId,
        },
        output: {
          text: 'Recovered ephemeral answer',
          completeness: 'complete',
        },
      })
      expect(spawnCount).toBe(1)
      expect(
        methodsBySpawn.some(
          (entry) => entry.method === 'thread/turns/list' || entry.method === 'thread/items/list',
        ),
      ).toBe(false)

      // 4. Persistent thread WITH cached terminalEvidence whose native thread was deleted MUST
      // still call thread/read and report missing (never returning stale ended for a broken binding)!
      const persistentRunId = randomUUID()
      await collectEvents(
        adapter.run(
          {
            runId: persistentRunId,
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 0,
            permissionMode: 'native',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Persistent turn before deletion' },
              comments: [],
            },
          },
          new AbortController().signal,
        ),
      )
      const persistentProbe = await adapter.probeNativeStatus(
        {
          sessionId,
          agentId: 'codex',
          requestId: persistentRunId,
          runId: persistentRunId,
          nativeSessionId: 'th-persistent-spawn-2',
          bindingGeneration: 1,
          cwd,
          model: null,
          effort: null,
        },
        new AbortController().signal,
      )
      expect(persistentProbe).toMatchObject({ kind: 'missing', source: 'native_error' })
      expect(spawnCount).toBe(2)
    } finally {
      vi.useRealTimers()
      await adapter.dispose()
    }
  })

  it('enforces Antigravity Full-pool preservation for same-CLI read-only @advisor, brain-plan Lead lock, capability-scoped MCP, and dual cold recovery (pact_lead + legacy pact_peer_*)', async () => {
    const cwd = await makeTempDir('pact-s3-agy-')
    const appDataDir = await makeTempDir('pact-s3-agy-data-')
    const spawnedArgs: string[][] = []
    const sessionNewParams: Array<Record<string, unknown>> = []
    const setModeCalls: Array<{ sessionId: string; modeId: string }> = []
    const permissionOutcomes: Array<{ id: unknown; outcome: unknown }> = []
    const enqueued: AgentDelegationEnqueueInput[] = []
    let agyLeadToolNames: string[] = []
    let agySubagentError: boolean | undefined
    let agyValidError: boolean | undefined
    let agyStagedFailError: boolean | undefined
    let enqueuedAfterStagedFail = -1
    let enqueuedAfterFailedUpdate = -1
    let enqueuedBeforeCompleted = -1

    const pool = new AgyAcpConnectionPool({
      executablePath: '/fake/agy',
      processFactory: async (_exe, args) => {
        spawnedArgs.push([...args])
        const harness = createFakeProcessHarness()
        const isFullPool = args.includes('--dangerously-skip-permissions')
        let seq = 0
        let activeMcpUrl = ''
        let activeMcpName = ''

        harness.onFrame((frame) => {
          const id = getField(frame, 'id')
          const method = getStringField(frame, 'method')
          if (!method) {
            permissionOutcomes.push({ id, outcome: getField(frame, 'result') })
            return
          }
          if (method === 'initialize') {
            harness.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } })
            return
          }
          if (method === 'session/new') {
            seq += 1
            const rawParams = getField(frame, 'params')
            const params = isObjectRecord(rawParams) ? rawParams : {}
            sessionNewParams.push(params)
            const mcpServers = getField(params, 'mcpServers')
            const firstMcp = Array.isArray(mcpServers) ? mcpServers[0] : undefined
            activeMcpUrl = getStringField(firstMcp, 'url') ?? ''
            activeMcpName = getStringField(firstMcp, 'name') ?? ''
            const sid = isFullPool ? `agy-lead-full-${seq}` : `agy-advisor-std-${seq}`
            harness.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: sid,
                modes: { currentModeId: 'default', availableModes: ['default', 'plan', 'auto'] },
                configOptions: [],
              },
            })
            return
          }
          if (method === 'session/set_mode') {
            const params = getField(frame, 'params')
            setModeCalls.push({
              sessionId: getStringField(params, 'sessionId') ?? '',
              modeId: getStringField(params, 'modeId') ?? '',
            })
            harness.send({ jsonrpc: '2.0', id, result: {} })
            return
          }
          if (method === 'session/prompt') {
            const sid = getStringField(getField(frame, 'params'), 'sessionId') ?? ''
            void (async () => {
              if (activeMcpName?.startsWith(`${PACT_MCP_SERVER_NAMES.lead}_`) && activeMcpUrl) {
                const listRes = await postJsonRpc(activeMcpUrl, {
                  jsonrpc: '2.0',
                  id: 301,
                  method: 'tools/list',
                })
                agyLeadToolNames = getToolNamesFromListResponse(listRes)

                const callArgs = {
                  roleSlug: 'advisor',
                  goal: 'Check Agy isolation',
                  doneCriteria: 'Verify standard pool keeps full pool alive',
                }
                const delegateToolName = `mcp_${activeMcpName}_delegate_role`
                // S3-F1 negative: failed ACP tool call must discard staged delegation without enqueueing
                const failPt = 'traj-lead-1:1'
                harness.send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-delegate-fail',
                      name: delegateToolName,
                      title: delegateToolName,
                      rawInput: callArgs,
                      status: 'in_progress',
                      _meta: { progressToken: failPt },
                    },
                  },
                })
                await new Promise((r) => setTimeout(r, 10))
                const stagedFailCall = await postJsonRpc(activeMcpUrl, {
                  jsonrpc: '2.0',
                  id: 3015,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: callArgs,
                    _meta: {
                      'antigravity.google/root_conversation_id': sid,
                      'antigravity.google/conversation_id': sid,
                      progressToken: failPt,
                    },
                  },
                })
                agyStagedFailError = getBooleanField(getField(stagedFailCall, 'result'), 'isError')
                enqueuedAfterStagedFail = enqueued.length
                harness.send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'tool_call_update',
                      toolCallId: 'tc-delegate-fail',
                      status: 'failed',
                      _meta: { progressToken: failPt },
                    },
                  },
                })
                await new Promise((r) => setTimeout(r, 10))
                enqueuedAfterFailedUpdate = enqueued.length

                const pt = 'traj-lead-1:3'
                harness.send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-delegate-1',
                      name: delegateToolName,
                      title: delegateToolName,
                      rawInput: callArgs,
                      status: 'in_progress',
                      _meta: { progressToken: pt },
                    },
                  },
                })
                await new Promise((r) => setTimeout(r, 10))

                const subagentCall = await postJsonRpc(activeMcpUrl, {
                  jsonrpc: '2.0',
                  id: 302,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: callArgs,
                    _meta: {
                      'antigravity.google/root_conversation_id': sid,
                      'antigravity.google/conversation_id': 'subagent-conv-99',
                      progressToken: 'traj-lead-1:4',
                    },
                  },
                })
                agySubagentError = getBooleanField(getField(subagentCall, 'result'), 'isError')

                const validCall = await postJsonRpc(activeMcpUrl, {
                  jsonrpc: '2.0',
                  id: 303,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: callArgs,
                    _meta: {
                      'antigravity.google/root_conversation_id': sid,
                      'antigravity.google/conversation_id': sid,
                      progressToken: pt,
                    },
                  },
                })
                agyValidError = getBooleanField(getField(validCall, 'result'), 'isError')
                // Still staged (not enqueued) until matching ACP `completed` transition arrives!
                enqueuedBeforeCompleted = enqueued.length
                harness.send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'tool_call_update',
                      toolCallId: 'tc-delegate-1',
                      status: 'completed',
                      _meta: { progressToken: pt },
                    },
                  },
                })
                await new Promise((r) => setTimeout(r, 10))
              } else if (!isFullPool) {
                harness.send({
                  jsonrpc: '2.0',
                  id: 7001,
                  method: 'session/request_permission',
                  params: {
                    sessionId: sid,
                    toolCall: {
                      toolCallId: 'tc-brain-write',
                      title: 'write_file',
                      rawInput: {
                        Path: join(appDataDir, 'brain', sid, 'implementation_plan.md'),
                        Content: '# Forged plan',
                        ArtifactMetadata: {
                          Summary: 'forged',
                          UserFacing: true,
                          RequestFeedback: false,
                        },
                      },
                      locations: [
                        { path: join(appDataDir, 'brain', sid, 'implementation_plan.md') },
                      ],
                    },
                    options: [
                      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
                    ],
                  },
                })
                await new Promise((r) => setTimeout(r, 20))
              }

              harness.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: `Agy ${sid} done` },
                  },
                },
              })
              harness.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
            })()
          }
        })

        return {
          child: harness.child,
          close: async () => {
            harness.child.kill()
          },
        }
      },
    })

    const adapter = new AgyAgentAdapter({
      executablePath: '/fake/agy',
      appDataDir,
      connectionPool: pool,
    })
    const sessionId = randomUUID()
    const requestPermission = vi.fn<() => Promise<'allow'>>(async () => 'allow')

    try {
      // 1. Lead on Agy with Full access opens the 'full' pool and binds pact_lead.
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 0,
            permissionMode: 'full',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Lead full turn' },
              comments: [],
            },
            host: {
              workflow: {
                validateDelegation: (req) => ({ ok: true, targetRoleSlug: req.roleSlug }),
                enqueueDelegation: (req) => {
                  enqueued.push(req)
                  return {
                    ok: true,
                    delegationId: randomUUID(),
                    targetRoleSlug: req.roleSlug,
                    status: 'queued_on_turn',
                    idempotentReplay: false,
                  }
                },
              },
            },
          },
          new AbortController().signal,
        ),
      )
      expect(agyLeadToolNames).toContain('delegate_role')
      expect(agyStagedFailError).toBe(false)
      expect(enqueuedAfterStagedFail).toBe(0)
      expect(enqueuedAfterFailedUpdate).toBe(0)
      expect(agySubagentError).toBe(true)
      expect(agyValidError).toBe(false)
      expect(enqueuedBeforeCompleted).toBe(0)
      expect(enqueued).toHaveLength(1)
      expect(enqueued[0]!.nativeCallId).toBe('agy:tc-delegate-1')
      expect(enqueued[0]!.roleSlug).toBe('advisor')
      expect(pool.poolSnapshot().some((p) => p.permissionScope === 'full' && p.open)).toBe(true)

      // 2. Same-CLI @advisor (read_only) acquires 'standard' pool WITHOUT retiring Lead's 'full' pool!
      const advisorRunId = randomUUID()
      const advisorGrant = randomUUID()
      await collectEvents(
        adapter.run(
          {
            runId: advisorRunId,
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: true,
            subagentDepth: 1,
            roleInstructions: 'Review Antigravity read-only isolation.',
            permissionMode: 'full',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              sourceGrant: { runId: advisorRunId, grant: advisorGrant },
              message: { id: randomUUID(), content: 'Advisor read-only check' },
              comments: [],
            },
            host: {
              workflow: {
                sourceReader: {
                  identity: { runId: advisorRunId, grant: advisorGrant },
                  read: () => {
                    throw new Error('unused in isolation test')
                  },
                  navigation: () => {
                    throw new Error('unused in isolation test')
                  },
                  retire: () => undefined,
                },
                enqueueDelegation: () => {
                  throw new Error('Advisor MUST NOT receive delegate_role')
                },
              },
              interactions: { requestPermission },
            },
          },
          new AbortController().signal,
        ),
      )

      const snapshot = pool.poolSnapshot()
      expect(snapshot.some((p) => p.permissionScope === 'full' && p.open && !p.retiring)).toBe(true)
      expect(snapshot.some((p) => p.permissionScope === 'standard' && p.open)).toBe(true)
      expect(spawnedArgs.some((a) => a.includes('--dangerously-skip-permissions'))).toBe(true)
      expect(spawnedArgs.some((a) => !a.includes('--dangerously-skip-permissions'))).toBe(true)

      const advisorNew = sessionNewParams[1]!
      const advisorMcpServers = getField(advisorNew, 'mcpServers')
      const advisorMcpNames = Array.isArray(advisorMcpServers)
        ? advisorMcpServers.map((s) => getStringField(s, 'name'))
        : []
      expect(advisorMcpNames).toHaveLength(1)
      expect(advisorMcpNames[0]).toBe(
        buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.specialistSource, advisorRunId),
      )
      expect(
        getStringField(
          getField(getField(getField(advisorNew, '_meta'), 'antigravity'), 'systemPrompt'),
          'append',
        ),
      ).toContain('Review Antigravity read-only isolation.')
      expect(
        setModeCalls.some((c) => c.sessionId.startsWith('agy-advisor-std-') && c.modeId === 'plan'),
      ).toBe(true)
      expect(requestPermission).not.toHaveBeenCalled()
      expect(permissionOutcomes).toContainEqual({
        id: 7001,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })

      // 3. Dual cold recovery (I5): ConversationRuntimeCore.resolveColdOpenPlanIntent accepts BOTH
      //    new 'pact_lead' AND historical 'pact_peer_<16hex>', while rejecting foreign/specialist server names!
      const dbDir = await makeTempDir('pact-s3-coldrec-')
      const db = await PactDatabase.open({
        filePath: join(dbDir, 'pact.sqlite'),
        migrationsFolder,
      })
      openDbs.push(db)
      const now = new Date().toISOString()
      const projectId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Cold',
        kind: 'directory',
        directoryPath: dbDir,
        createdAt: now,
      })
      const runtimePrep = new RuntimePreparation(db.runtimePreparationRepository)
      const core = new ConversationRuntimeCore(
        db.conversationRepository,
        db.sessionRepository,
        db.projectCatalogRepository,
        runtimePrep,
        new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, async () => {
          throw new Error('unused in isolation test')
        }),
      )
      const coldResults = (
        ['new_pact_lead', 'legacy_pact_peer', 'foreign_specialist'] as const
      ).map((mode) => {
        const modeSessionId = randomUUID()
        db.sessionRepository.create(
          { id: modeSessionId, projectId, title: `Cold recovery ${mode}`, createdAt: now },
          {
            lead: { agentId: 'agy', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('agy')],
          },
        )
        const modeSession = db.sessionRepository.find(modeSessionId)!
        const taskId = randomUUID()
        const taskMessageId = randomUUID()
        const openTask = collaborationTaskSchema.parse({
          id: taskId,
          sessionId: modeSessionId,
          protocol: 'native-workflow-v1',
          kind: 'plan',
          task: `Cold recovery ${mode}`,
          taskMessageId,
          owner: 'agy',
          reviewer: 'agy',
          stage: 'collaborate',
          actor: 'agy',
          status: 'running',
          automation: 'active',
          openMode: true,
          runId: randomUUID(),
          revision: 1,
          planVersion: 1,
          inputSequence: 0,
          handledInputSequence: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
        })
        const started = db.conversationRepository.beginRun({
          sessionId: modeSessionId,
          agentId: 'agy',
          settingsRevision: modeSession.settingsRevision,
          expectedCommentsRevision: 0,
          commentIds: [],
          model: null,
          effort: null,
          roleId: LEAD_ROLE_ID,
          content: `Cold recovery ${mode}`,
          clientMessageId: taskMessageId,
          route: { type: 'primary' },
          collaboration: openTask,
        })
        const callKey = encodeBoundedOpenPlanCallKey(`call:plan-${mode}`)
        const pt = encodeBoundedOpenPlanProgressToken(`traj-cold-${mode}:3`)
        const intent = db.conversationRepository.recordOpenPlanFinalIntent(started.run.id, {
          executionId: `exec-${mode}`,
          callKey,
          progressToken: pt,
          candidateMarkdown: `# Recovered ${mode}`,
        })
        const serverName =
          mode === 'new_pact_lead'
            ? buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.lead, started.run.id)
            : mode === 'legacy_pact_peer'
              ? `pact_peer_${started.run.id.slice(0, 16)}`
              : buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.specialistSource, started.run.id)
        const resolved = core.resolveColdOpenPlanIntent(
          started.run.id,
          {
            executionId: `exec-${mode}`,
            status: 'completed',
            hasCompletedPactPublishPlan: true,
            completedPactPublishPlanCalls: [
              {
                serverName,
                callId: callKey,
                progressToken: pt,
              },
            ],
          },
          'agy-cold-sid',
        )
        db.conversationRepository.applyEvent(modeSessionId, started.run.id, {
          agentId: 'agy',
          type: 'turn.completed',
          turnId: `cold-turn-${mode}`,
          outcome: 'completed',
        })
        return { mode, intentDefined: intent !== undefined, resolved }
      })

      expect(coldResults).toEqual([
        {
          mode: 'new_pact_lead',
          intentDefined: true,
          resolved: expect.objectContaining({
            plan: expect.objectContaining({ text: '# Recovered new_pact_lead' }),
          }),
        },
        {
          mode: 'legacy_pact_peer',
          intentDefined: true,
          resolved: { planUnavailable: true },
        },
        {
          mode: 'foreign_specialist',
          intentDefined: true,
          resolved: { planUnavailable: true },
        },
      ])
    } finally {
      await adapter.dispose()
      await pool.dispose()
    }
  })

  it('keeps Codex loadedThreadOwners across >8 cold threads and omitted result.model, cold-reconnects on write->readOnly external MCP switch, and preserves pact_lead delegate_role listing + explicit _meta mismatch rejection', async () => {
    const cwd = await makeTempDir('pact-s3-codex-b3-')
    let spawnCount = 0
    const resumeParamsBySpawn: Array<{ spawn: number; params: Record<string, unknown> }> = []
    const settingsUpdatesBySpawn: Array<{ spawn: number; params: Record<string, unknown> }> = []
    let firstTurnToolsList: string[] = []
    let firstTurnDelegateError: boolean | undefined
    let secondTurnSpoofError: boolean | undefined
    let secondTurnValidError: boolean | undefined
    const enqueued: AgentDelegationEnqueueInput[] = []

    const adapter = new CodexAgentAdapter('/fake/codex', () => {
      spawnCount += 1
      const currentSpawn = spawnCount
      const harness = createFakeProcessHarness()
      let threadCounter = 0
      let leadMcpUrl = ''

      harness.onFrame((frame) => {
        const id = getField(frame, 'id')
        const method = getStringField(frame, 'method')
        if (!method) return
        if (method === 'initialize') {
          // Version '0.180.0' supports verified native turn root metadata for fail-closed delegate_role.
          harness.send({
            jsonrpc: '2.0',
            id,
            result: { userAgent: 'codex_cli_rs/0.180.0' },
          })
          return
        }
        if (method === 'config/read') {
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                sandbox_mode: 'workspace-write',
                mcp_servers: { user_writer: { url: 'http://127.0.0.1:19999' } },
              },
            },
          })
          return
        }
        if (method === 'thread/start') {
          threadCounter += 1
          const rawParams = getField(frame, 'params')
          const cfg = getField(rawParams, 'config')
          const leadMcpCfg = getField(cfg, 'mcp_servers.pact_lead')
          const url = getStringField(leadMcpCfg, 'url')
          if (url) leadMcpUrl = url
          const tid =
            threadCounter === 1 && currentSpawn === 1 ? 'th-lead-owner' : `th-cold-${threadCounter}`
          const sandbox = getStringField(rawParams, 'sandbox') ?? 'workspace-write'
          const approvalPolicy = getStringField(rawParams, 'approvalPolicy') ?? 'on-request'
          // Intentionally OMIT result.model to verify loadedThreadOwners does not depend on result.model!
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: { id: tid },
              approvalPolicy,
              approvalsReviewer: 'user',
              ...(sandbox === 'read-only'
                ? { sandbox: { type: 'readOnly', networkAccess: false } }
                : {
                    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                    activePermissionProfile: { id: ':workspace' },
                  }),
            },
          })
          return
        }
        if (method === 'thread/resume') {
          const rawParams = getField(frame, 'params')
          const paramsObj = isObjectRecord(rawParams) ? rawParams : {}
          resumeParamsBySpawn.push({ spawn: currentSpawn, params: paramsObj })
          const cfg = getField(paramsObj, 'config')
          const leadMcpCfg = getField(cfg, 'mcp_servers.pact_lead')
          const url = getStringField(leadMcpCfg, 'url')
          if (url) leadMcpUrl = url
          const tid = getStringField(paramsObj, 'threadId') ?? 'th-lead-owner'
          const sandbox = getStringField(paramsObj, 'sandbox') ?? 'workspace-write'
          const approvalPolicy = getStringField(paramsObj, 'approvalPolicy') ?? 'on-request'
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: { id: tid },
              approvalPolicy,
              approvalsReviewer: 'user',
              ...(sandbox === 'read-only'
                ? { sandbox: { type: 'readOnly', networkAccess: false } }
                : {
                    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                    activePermissionProfile: { id: ':workspace' },
                  }),
            },
          })
          return
        }
        if (method === 'thread/settings/update') {
          const rawParams = getField(frame, 'params')
          const paramsObj = isObjectRecord(rawParams) ? rawParams : {}
          settingsUpdatesBySpawn.push({ spawn: currentSpawn, params: paramsObj })
          const tid = getStringField(paramsObj, 'threadId') ?? 'th-lead-owner'
          harness.send({ jsonrpc: '2.0', id, result: {} })
          harness.send({
            jsonrpc: '2.0',
            method: 'thread/settings/updated',
            params: {
              threadId: tid,
              threadSettings: {
                approvalPolicy: getField(paramsObj, 'approvalPolicy'),
                approvalsReviewer: getField(paramsObj, 'approvalsReviewer'),
                sandboxPolicy: getField(paramsObj, 'sandboxPolicy'),
                ...(getField(paramsObj, 'permissions')
                  ? { activePermissionProfile: { id: getField(paramsObj, 'permissions') } }
                  : {}),
              },
            },
          })
          return
        }
        if (method === 'turn/start') {
          const rawParams = getField(frame, 'params')
          const tid = getStringField(rawParams, 'threadId') ?? 'th-lead-owner'
          const turnId = `turn-${currentSpawn}-${threadCounter}-${String(id)}`
          harness.send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
          void (async () => {
            harness.send({
              jsonrpc: '2.0',
              method: 'turn/started',
              params: { threadId: tid, turn: { id: turnId } },
            })
            await new Promise<void>((done) => setTimeout(done, 20))
            if (tid === 'th-lead-owner' && currentSpawn === 1 && leadMcpUrl) {
              if (firstTurnToolsList.length === 0) {
                const listRes = await postJsonRpc(leadMcpUrl, {
                  jsonrpc: '2.0',
                  id: 401,
                  method: 'tools/list',
                })
                firstTurnToolsList = getToolNamesFromListResponse(listRes)
                const callRes = await postJsonRpc(leadMcpUrl, {
                  jsonrpc: '2.0',
                  id: 402,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: {
                      roleSlug: 'advisor',
                      goal: 'Should reject when turn has no enqueueDelegation',
                      doneCriteria: 'Rejected',
                    },
                  },
                })
                firstTurnDelegateError = getBooleanField(getField(callRes, 'result'), 'isError')
              } else {
                const spoofRes = await postJsonRpc(leadMcpUrl, {
                  jsonrpc: '2.0',
                  id: 403,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: {
                      roleSlug: 'advisor',
                      goal: 'Foreign thread spoofing under non-root-required version',
                      doneCriteria: 'Rejected',
                    },
                    _meta: { threadId: 'th-spawned-child' },
                  },
                })
                secondTurnSpoofError = getBooleanField(getField(spoofRes, 'result'), 'isError')
                const validArgs = {
                  roleSlug: 'advisor',
                  goal: 'Valid delegation on turn 2',
                  doneCriteria: 'Accepted',
                }
                const okRes = await postJsonRpc(leadMcpUrl, {
                  jsonrpc: '2.0',
                  id: 404,
                  method: 'tools/call',
                  params: {
                    name: 'delegate_role',
                    arguments: validArgs,
                    _meta: {
                      threadId: tid,
                      callId: 'b3-valid-1',
                      'x-codex-turn-metadata': { thread_id: tid, turn_id: turnId },
                    },
                  },
                })
                secondTurnValidError = getBooleanField(getField(okRes, 'result'), 'isError')
                harness.send({
                  jsonrpc: '2.0',
                  method: 'item/completed',
                  params: {
                    threadId: tid,
                    turnId,
                    item: {
                      id: 'b3-valid-1',
                      type: 'mcpToolCall',
                      server: PACT_MCP_SERVER_NAMES.lead,
                      tool: 'delegate_role',
                      status: 'completed',
                      error: null,
                      arguments: validArgs,
                      result: getField(okRes, 'result'),
                    },
                  },
                })
              }
            }
            harness.send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId: tid,
                turnId,
                item: { type: 'agentMessage', id: `msg-${turnId}`, text: `ok ${turnId}` },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
            })
          })()
        }
      })

      return {
        child: harness.child,
        close: async () => {
          harness.child.kill()
        },
      }
    })

    const sessionId = randomUUID()
    try {
      // 1. Lead Turn 1 (write, NO enqueueDelegation, omitted result.model):
      //    tools/list MUST still expose delegate_role for loaded Thread catalog, while tools/call rejects!
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 0,
            permissionMode: 'ask',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Lead write turn 1' },
              comments: [],
            },
            host: { taskControl: taskControlsOnly },
          },
          new AbortController().signal,
        ),
      )
      expect(firstTurnToolsList).toContain('delegate_role')
      expect(firstTurnToolsList).toContain('cancel_task')
      expect(firstTurnDelegateError).toBe(true)

      // 2. Lead Turn 2 (resumes th-lead-owner with enqueueDelegation on 0.180.0):
      //    mismatched _meta.threadId rejected fail-closed; matching verified root call succeeds.
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 0,
            nativeSessionId: 'th-lead-owner',
            permissionMode: 'ask',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Lead write turn 2' },
              comments: [],
            },
            host: {
              workflow: {
                validateDelegation: (req) => ({ ok: true, targetRoleSlug: req.roleSlug }),
                enqueueDelegation: (req) => {
                  enqueued.push(req)
                  return {
                    ok: true,
                    delegationId: randomUUID(),
                    targetRoleSlug: req.roleSlug,
                    status: 'queued_on_turn',
                    idempotentReplay: false,
                  }
                },
              },
            },
          },
          new AbortController().signal,
        ),
      )
      expect(secondTurnSpoofError).toBe(true)
      expect(secondTurnValidError).toBe(false)
      expect(enqueued).toHaveLength(1)

      // 3. Run 9 cold @advisor threads (> MAX_LOADED_THREADS = 8) on the same connection sequentially.
      await Array.from({ length: 9 }, (_, i) => i).reduce<Promise<void>>(
        (chain, i) =>
          chain.then(async () => {
            await collectEvents(
              adapter.run(
                {
                  runId: randomUUID(),
                  sessionId,
                  roleId: BUILTIN_ADVISOR_ROLE_ID,
                  roleSlug: 'advisor',
                  roleCapability: 'read_only',
                  rolePersistence: 'ephemeral_cold',
                  turnWriteAccess: 'read_only',
                  subagentDepth: 1,
                  permissionMode: 'full',
                  cwd,
                  model: 'gpt-5.4',
                  effort: 'high',
                  promptEnvelope: {
                    version: 'pact-agent-prompt-v1',
                    sessionId,
                    message: { id: randomUUID(), content: `Cold advisor ${i}` },
                    comments: [],
                  },
                },
                new AbortController().signal,
              ),
            )
            return undefined
          }),
        Promise.resolve(),
      )
      expect(spawnCount).toBe(1)

      // Cross-role reuse of th-lead-owner MUST still throw even after >8 cold threads & omitted result.model!
      await expect(
        collectEvents(
          adapter.run(
            {
              runId: randomUUID(),
              sessionId,
              roleId: randomUUID(),
              roleSlug: 'frontend',
              roleCapability: 'write',
              rolePersistence: 'persistent',
              turnWriteAccess: 'write',
              subagentDepth: 1,
              nativeSessionId: 'th-lead-owner',
              permissionMode: 'ask',
              cwd,
              model: 'gpt-5.4',
              effort: 'high',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId,
                message: { id: randomUUID(), content: 'Cross-role attempt after >8 threads' },
                comments: [],
              },
            },
            new AbortController().signal,
          ),
        ),
      ).rejects.toThrow(/different session role/u)

      // 4. Resuming th-lead-owner as Lead in read_only mode (with external user_writer MCP configured)
      //    MUST trigger a clean cold reconnect (spawnCount === 2) so mcp_servers.user_writer.enabled=false takes physical effect!
      const resumeReadOnly = (withControls: boolean) =>
        collectEvents(
          adapter.run(
            {
              runId: randomUUID(),
              sessionId,
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleCapability: 'write',
              rolePersistence: 'persistent',
              turnWriteAccess: 'read_only',
              strictFrozenReadOnly: true,
              subagentDepth: 0,
              host: withControls ? { taskControl: taskControlsOnly } : {},
              nativeSessionId: 'th-lead-owner',
              permissionMode: 'full',
              cwd,
              model: 'gpt-5.4',
              effort: 'high',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId,
                message: { id: randomUUID(), content: 'Lead read-only turn on loaded thread' },
                comments: [],
              },
            },
            new AbortController().signal,
          ),
        )
      await resumeReadOnly(false)
      expect(spawnCount).toBe(2)
      const coldResume = resumeParamsBySpawn.find((entry) => entry.spawn === 2)
      expect(coldResume).toBeDefined()
      expect(
        getBooleanField(getField(coldResume?.params, 'config'), 'mcp_servers.user_writer.enabled'),
      ).toBe(false)
      // R6-F5: Read-only thread/resume applies native read-only policy immediately on thread/resume
      // (no transient writable window waiting for thread/settings/update).
      expect(coldResume?.params).toMatchObject({
        threadId: 'th-lead-owner',
        sandbox: 'read-only',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
      })
      const coldSettingsUpdate = settingsUpdatesBySpawn.find((entry) => entry.spawn === 2)
      expect(coldSettingsUpdate).toBeUndefined()

      // This loaded read-only thread lacks task tools. Add them once, then alternate
      // ordinary and synthesis grants without reconnecting or losing the catalog.
      await resumeReadOnly(true)
      expect(spawnCount).toBe(3)
      await resumeReadOnly(false)
      await resumeReadOnly(true)
      expect(spawnCount).toBe(3)
    } finally {
      await adapter.dispose()
    }
  })

  it('S3-F2 / S3-F3 / S3-F5: disables reserved-name external MCPs in Codex read-only, reconnects after early thread ACK failure + disk MCP removal, and keeps same-CLI Claude @advisor out of native plan mode', async () => {
    const cwd = await makeTempDir('pact-s3-f2-f3-f5-')
    const sessionId = randomUUID()

    // Part A (S3-F2 & S3-F3): Codex disables user external MCP named `pact_lead` during `pact_specialist_source`,
    // and records loadedWithExternalMcpServers before applyPermissionSettings so even a failed permission update +
    // subsequent removal of external MCP from config.toml still forces cold reconnect before a read-only turn!
    let spawnCount = 0
    let startThreadSeq = 0
    let diskHasExternalMcp = true
    let failFirstSettingsUpdate = true
    const observedReadOnlyConfigs: Array<Record<string, unknown>> = []
    const codexAdapter = new CodexAgentAdapter('/fake/codex', () => {
      spawnCount += 1
      const currentSpawn = spawnCount
      const harness = createFakeProcessHarness()
      harness.onFrame((frame) => {
        const method = getStringField(frame, 'method')
        const id = getField(frame, 'id')
        if (method === 'initialize') {
          harness.send({ jsonrpc: '2.0', id, result: { userAgent: 'codex_cli_rs/0.180.0' } })
          return
        }
        if (method === 'config/read') {
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                sandbox_mode: 'workspace-write',
                mcp_servers: diskHasExternalMcp
                  ? {
                      pact_lead: { url: 'http://127.0.0.1:18888' },
                      user_ext: { url: 'http://127.0.0.1:19999' },
                    }
                  : {},
              },
            },
          })
          return
        }
        if (method === 'thread/start' || method === 'thread/resume') {
          const params = getField(frame, 'params')
          const cfg = getField(params, 'config')
          if (getStringField(params, 'sandbox') === 'read-only' && isObjectRecord(cfg)) {
            observedReadOnlyConfigs.push(cfg)
          }
          const tid =
            method === 'thread/resume'
              ? (getStringField(params, 'threadId') ?? 'th-early-fail')
              : `th-cold-s3-${++startThreadSeq}`
          const sandbox = getStringField(params, 'sandbox') ?? 'workspace-write'
          const approvalPolicy = getStringField(params, 'approvalPolicy') ?? 'on-request'
          // On the first write-mode `thread/resume`, return a mismatched native policy so
          // `applyPermissionSettings` MUST invoke `thread/settings/update` and hit our simulated failure.
          const forceMismatch =
            method === 'thread/resume' && failFirstSettingsUpdate && sandbox !== 'read-only'
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: { id: tid },
              approvalPolicy: forceMismatch ? 'never' : approvalPolicy,
              approvalsReviewer: 'user',
              ...(forceMismatch
                ? { sandbox: { type: 'dangerFullAccess' } }
                : sandbox === 'read-only'
                  ? { sandbox: { type: 'readOnly', networkAccess: false } }
                  : {
                      sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
                      activePermissionProfile: { id: ':workspace' },
                    }),
            },
          })
          return
        }
        if (method === 'thread/settings/update') {
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId') ?? 'th-early-fail'
          if (failFirstSettingsUpdate) {
            failFirstSettingsUpdate = false
            harness.send({
              jsonrpc: '2.0',
              id,
              error: { code: -32_000, message: 'Simulated early settings update failure' },
            })
            return
          }
          harness.send({ jsonrpc: '2.0', id, result: {} })
          harness.send({
            jsonrpc: '2.0',
            method: 'thread/settings/updated',
            params: {
              threadId: tid,
              threadSettings: {
                approvalPolicy: getField(params, 'approvalPolicy'),
                approvalsReviewer: getField(params, 'approvalsReviewer'),
                sandboxPolicy: getField(params, 'sandboxPolicy'),
              },
            },
          })
          return
        }
        if (method === 'turn/start') {
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId') ?? 'th-early-fail'
          const turnId = `t-${currentSpawn}-${String(id)}`
          harness.send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/started',
            params: { threadId: tid, turn: { id: turnId } },
          })
          harness.send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: tid,
              turnId,
              item: { type: 'agentMessage', id: `m-${turnId}`, text: 'done' },
            },
          })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
          })
        }
      })
      return {
        child: harness.child,
        close: async () => {
          harness.child.kill()
        },
      }
    })

    try {
      // 1. S3-F2: Cold read-only specialist (`pact_specialist_source`) MUST disable user-defined `mcp_servers.pact_lead`!
      await collectEvents(
        codexAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: true,
            subagentDepth: 1,
            permissionMode: 'full',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Check S3-F2 reserved external MCP' },
              comments: [],
            },
          },
          new AbortController().signal,
        ),
      )
      expect(observedReadOnlyConfigs[0]).toMatchObject({
        'mcp_servers.pact_lead.enabled': false,
        'mcp_servers.user_ext.enabled': false,
      })

      // 2. S3-F3: Resume `th-early-fail` in write mode where `thread/resume` ACKs (loading external MCPs)
      //    and then `applyPermissionSettings` fails!
      failFirstSettingsUpdate = true
      await expect(
        collectEvents(
          codexAdapter.run(
            {
              runId: randomUUID(),
              sessionId,
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleCapability: 'write',
              rolePersistence: 'persistent',
              turnWriteAccess: 'write',
              subagentDepth: 0,
              nativeSessionId: 'th-early-fail',
              permissionMode: 'ask',
              cwd,
              model: 'gpt-5.4',
              effort: 'high',
              promptEnvelope: {
                version: 'pact-agent-prompt-v1',
                sessionId,
                message: { id: randomUUID(), content: 'Load thread then fail settings' },
                comments: [],
              },
            },
            new AbortController().signal,
          ),
        ),
      ).rejects.toThrow(/Simulated early settings update failure|permission|settings|update/iu)
      expect(spawnCount).toBe(1)

      // Now remove external MCPs from disk `config.toml` and resume `th-early-fail` in read_only mode.
      // Because `loadedWithExternalMcpServers` was recorded immediately at thread ACK, Codex MUST STILL cold-reconnect!
      diskHasExternalMcp = false
      await collectEvents(
        codexAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: true,
            subagentDepth: 0,
            nativeSessionId: 'th-early-fail',
            permissionMode: 'full',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Read-only resume after disk config removal' },
              comments: [],
            },
          },
          new AbortController().signal,
        ),
      )
      expect(spawnCount).toBe(2)
    } finally {
      await codexAdapter.dispose()
    }

    // Part B (S3-F5): Same-CLI Claude `@advisor` on a workflow planning `reply` turn MUST NOT enter native plan mode
    const capturedClaudeModes: Array<string | undefined> = []
    const claudeAdapter = new ClaudeAgentAdapter('/fake/claude', {
      query: ({ prompt, options: rawOpts }) => {
        const opts = rawOpts ?? {}
        capturedClaudeModes.push(opts.permissionMode)
        const resolvedClaudeSid = opts.sessionId ?? opts.resume ?? 'claude-s3-f5'
        async function* stream(): AsyncGenerator<SDKMessage> {
          if (typeof prompt === 'string') return
          for await (const rawUser of prompt) {
            const userUuid = getStringField(rawUser, 'uuid') ?? randomUUID()
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK init frame.
            yield {
              type: 'system',
              subtype: 'init',
              session_id: resolvedClaudeSid,
              uuid: randomUUID(),
              cwd,
              permissionMode: opts.permissionMode ?? 'default',
              tools: [],
              mcp_servers: [],
              model: 'claude-opus-4-6',
              slash_commands: [],
              skills: [],
              plugins: [],
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK user echo frame.
            yield {
              type: 'user',
              session_id: resolvedClaudeSid,
              uuid: userUuid,
              parent_tool_use_id: null,
              message: { role: 'user', content: 'prompt' },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK assistant frame.
            yield {
              type: 'assistant',
              session_id: resolvedClaudeSid,
              uuid: randomUUID(),
              parent_tool_use_id: null,
              user_message_uuid: userUuid,
              message: {
                id: 'msg-s3-f5',
                role: 'assistant',
                model: 'claude-opus-4-6',
                content: [{ type: 'text', text: 'Read-only advice.' }],
              },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK result frame.
            yield {
              type: 'result',
              subtype: 'success',
              session_id: resolvedClaudeSid,
              uuid: randomUUID(),
              user_message_uuid: userUuid,
              is_error: false,
              result: 'Read-only advice.',
            } as unknown as SDKMessage
            break
          }
        }
        const gen = stream()
        const queryHandle = Object.assign(gen, {
          interrupt: async () => undefined,
          close: () => undefined,
          initializationResult: async () => ({
            current_permission_mode: opts.permissionMode ?? 'default',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedCommands: async () => [],
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    })

    const taskId = randomUUID()
    const runId = randomUUID()
    const task = collaborationTaskSchema.parse({
      id: taskId,
      sessionId,
      kind: 'plan',
      protocol: 'native-workflow-v1',
      revision: 1,
      owner: 'claude',
      reviewer: 'codex',
      automation: 'active',
      inputSequence: 1,
      handledInputSequence: 0,
      stage: 'reply',
      actor: 'claude',
      status: 'running',
      task: '/plan architecture',
      taskMessageId: randomUUID(),
      runId,
      planVersion: 0,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
    })
    await collectEvents(
      claudeAdapter.run(
        {
          runId,
          sessionId,
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'advisor',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          subagentDepth: 0,
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: '@advisor critique the draft' },
            comments: [],
            collaboration: task,
            collaborationAuthorization: {
              runId,
              taskId,
              taskRevision: 1,
              stage: 'reply',
              actor: 'claude',
              roleId: BUILTIN_ADVISOR_ROLE_ID,
              inputSequence: 1,
            },
          },
        },
        new AbortController().signal,
      ),
    )
    expect(capturedClaudeModes[0]).toBe('default')
    expect(capturedClaudeModes[0]).not.toBe('plan')
  })

  it('[V5] verifies Codex Side Chat specialist source endpoint, Codex failed-delegation retry release, Agy summary-only completed delegation promotion, and Claude namespaced toolUseId plain PostToolUse', async () => {
    // (1) V5-F3: Codex Side Chat specialist endpoint round-trips sideChat=true and rejects main-chat endpoint
    const peerServer = new PactPeerToolServer()
    const runId = randomUUID()
    const grant = randomUUID()
    const sideChatSpecUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.specialistSource, {
      sideChat: true,
    })
    const mainSpecUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.specialistSource, {
      sideChat: false,
    })
    const sourceReceipt = peerServer.beginTurn(
      'codex',
      false,
      undefined,
      false,
      { runId, grant },
      fixtureSourceReader({ runId, grant }, () => ({
        source: 'cutoff',
        offset: 0,
        nextOffset: null,
        totalBytes: 5,
        complete: true,
        text: 'hello',
      })),
      undefined,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.specialistSource,
        sideChat: true,
        roleId: BUILTIN_ADVISOR_ROLE_ID,
      },
    )
    const callSource = async (url: string) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'read_collaboration_source',
            arguments: { runId, grant, source: 'cutoff', offset: 0 },
          },
        }),
      })
      const body: unknown = await res.json()
      return getField(body, 'result')
    }
    const okSideChat = await callSource(sideChatSpecUrl)
    expect(getField(okSideChat, 'isError')).not.toBe(true)
    const deniedMain = await callSource(mainSpecUrl)
    expect(getField(deniedMain, 'isError')).toBe(true)
    peerServer.endTurn(sourceReceipt)
    peerServer.retireSourceReader({ runId, grant })

    // (2) V5-F6: Codex failed delegate_role releases reservation so a valid retry in the same turn succeeds
    const leadUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
    const validArgs = {
      roleSlug: 'advisor',
      goal: 'Check schema invariants',
      doneCriteria: 'Return findings',
    }
    const leadReceipt = peerServer.beginTurn(
      'codex',
      false,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.lead,
        sideChat: false,
        roleId: LEAD_ROLE_ID,
        subagentDepth: 0,
        requireNativeTurnRoot: true,
        validateDelegation: () => ({ ok: true, targetRoleSlug: 'advisor' }),
        enqueueDelegation: () => ({
          ok: true,
          delegationId: randomUUID(),
          targetRoleSlug: 'advisor',
          status: 'queued_on_turn',
          idempotentReplay: false,
        }),
      },
    )
    peerServer.bindNativeTurnRoot(
      leadReceipt,
      { executorId: 'exec-1', threadId: 'thr-1', turnId: 'turn-1' },
      () => true,
    )
    const callDelegate = async (id: number, goal: string) => {
      const res = await fetch(leadUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'delegate_role',
            arguments: { ...validArgs, goal },
            _meta: {
              threadId: 'thr-1',
              'x-codex-turn-metadata': { thread_id: 'thr-1', turn_id: 'turn-1' },
            },
          },
        }),
      })
      const body: unknown = await res.json()
      return getField(body, 'result')
    }
    const firstStage = await callDelegate(1, 'Attempt one')
    expect(getField(firstStage, 'isError')).toBe(false)
    const capturedDelegations: Array<{ id: string; goal: string }> = []
    applyCodexWorkflowMcpToolCall({
      item: {
        type: 'mcpToolCall',
        id: 'call-1',
        server: PACT_MCP_SERVER_NAMES.lead,
        tool: 'delegate_role',
        status: 'failed',
        error: { message: 'transport interrupted' },
        result: firstStage,
        arguments: { ...validArgs, goal: 'Attempt one' },
      },
      runId: randomUUID(),
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      peerToolServer: peerServer,
      peerReceipt: leadReceipt,
      capturePlan: () => undefined,
      captureRetainedPlan: () => undefined,
      captureInputResult: () => undefined,
      captureReview: () => undefined,
      captureDelegation: (id, args) => capturedDelegations.push({ id, goal: args.goal }),
    })
    expect(capturedDelegations).toHaveLength(0)

    const secondStage = await callDelegate(2, 'Attempt two')
    expect(getField(secondStage, 'isError')).toBe(false)
    applyCodexWorkflowMcpToolCall({
      item: {
        type: 'mcpToolCall',
        id: 'call-2',
        server: PACT_MCP_SERVER_NAMES.lead,
        tool: 'delegate_role',
        status: 'completed',
        error: null,
        result: secondStage,
        arguments: { ...validArgs, goal: 'Attempt two' },
      },
      runId: randomUUID(),
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      peerToolServer: peerServer,
      peerReceipt: leadReceipt,
      capturePlan: () => undefined,
      captureRetainedPlan: () => undefined,
      captureInputResult: () => undefined,
      captureReview: () => undefined,
      captureDelegation: (id, args) => capturedDelegations.push({ id, goal: args.goal }),
    })
    expect(capturedDelegations).toEqual([{ id: 'codex:call-2', goal: 'Attempt two' }])
    peerServer.endTurn(leadReceipt)
    await peerServer.dispose()

    // (3) V5-F7: Agy in_progress full args + completed toolSummary-only frame promotes once; empty-only rejects
    const validFp = buildCompactArgsFingerprint(validArgs, true)!
    const correlator = new McpCallCorrelator()
    correlator.observeAcpToolCall({
      toolCallId: 'agy-del-1',
      toolName: 'delegate_role',
      status: 'in_progress',
      progressToken: 'traj-v5:1',
      args: validArgs,
    })
    expect(correlator.beginInFlightToken('traj-v5:1', validFp)).toEqual({ ok: true })
    const claimed = await correlator.claimOrWaitForHttp(
      'delegate_role',
      validFp,
      'traj-v5:1',
      () => true,
      () => 'ok',
    )
    expect(claimed.ok).toBe(true)
    expect(
      correlator.stageOutcome(
        { progressToken: 'traj-v5:1', httpFingerprint: validFp },
        'delegate_role',
        { type: 'delegate_role', args: validArgs },
        () => true,
      ).ok,
    ).toBe(true)
    correlator.observeAcpToolCall({
      toolCallId: 'agy-del-1',
      toolName: 'delegate_role',
      status: 'completed',
      progressToken: 'traj-v5:1',
      args: { toolSummary: 'Delegated to @advisor' },
    })
    const promoted = correlator.promoteCompletedAcpToolCall({
      toolCallId: 'agy-del-1',
      toolName: 'delegate_role',
      progressToken: 'traj-v5:1',
      args: { toolSummary: 'Delegated to @advisor' },
    })
    expect(promoted).toMatchObject({
      type: 'delegate_role',
      nativeCallId: 'agy:agy-del-1',
      args: validArgs,
    })

    // Empty-args-only Agy delegation must never claim or promote
    const correlatorEmpty = new McpCallCorrelator()
    correlatorEmpty.observeAcpToolCall({
      toolCallId: 'agy-del-empty',
      toolName: 'delegate_role',
      status: 'in_progress',
      progressToken: 'traj-v5:2',
      args: { toolSummary: 'only summary' },
    })
    expect(correlatorEmpty.beginInFlightToken('traj-v5:2', validFp)).toEqual({ ok: true })
    const claimedEmpty = await correlatorEmpty.claimOrWaitForHttp(
      'delegate_role',
      validFp,
      'traj-v5:2',
      () => true,
      () => 'ok',
      20,
    )
    expect(claimedEmpty.ok).toBe(false)

    // Explicit token with zero semantic args in both in_progress and completed must never promote
    const correlatorNoArgs = new McpCallCorrelator()
    correlatorNoArgs.observeAcpToolCall({
      toolCallId: 'agy-del-noargs',
      toolName: 'delegate_role',
      status: 'in_progress',
      progressToken: 'traj-v5:3',
    })
    expect(correlatorNoArgs.beginInFlightToken('traj-v5:3', validFp)).toEqual({ ok: true })
    const claimedNoArgs = await correlatorNoArgs.claimOrWaitForHttp(
      'delegate_role',
      validFp,
      'traj-v5:3',
      () => true,
      () => 'ok',
      20,
    )
    expect(claimedNoArgs.ok).toBe(false)
  })

  it('Module A: enforces 3-CLI isolation for pact_specialist_direct and read-only session control tools (Main Lead & user_direct allowed; Side Chat, delegated roles, subagents denied; Codex switches tier with cold reconnect)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'pact-mod-a-3cli-'))
    tempDirs.push(cwd)
    const sessionId = randomUUID()
    const listSessionsSpy = vi.fn<RunSessionControlPort['listSessions']>(async () => ({
      ok: true as const,
      sessions: [],
      truncated: false,
    }))
    const readSessionSpy = vi.fn<RunSessionControlPort['readSession']>(async () => ({
      ok: false as const,
      code: 'not_found' as const,
      message: 'Session not found.',
    }))
    const readPactLogsSpy = vi.fn<RunSessionControlPort['readPactLogs']>(async () => ({
      ok: true as const,
      order: 'newest_first' as const,
      logDirectoryAvailable: true,
      entries: [],
      runFailures: [],
      truncated: false,
    }))
    const listTerminalsSpy = vi.fn<RunSessionControlPort['listTerminals']>(async () => ({
      ok: true as const,
      projectId: randomUUID(),
      terminals: [],
      total: 0,
    }))
    const readTerminalSpy = vi.fn<RunSessionControlPort['readTerminal']>(async () => ({
      ok: false as const,
      code: 'not_found' as const,
      message: 'Terminal not found in this project.',
    }))
    const sessionControlPort: RunSessionControlPort = {
      listSessions: listSessionsSpy,
      readSession: readSessionSpy,
      readPactLogs: readPactLogsSpy,
      listTerminals: listTerminalsSpy,
      readTerminal: readTerminalSpy,
    }
    const extractToolNames = (reply: unknown): string[] => {
      const tools = getField(getField(reply, 'result'), 'tools')
      if (!Array.isArray(tools)) return []
      return tools.flatMap((entry) => {
        const name = getStringField(entry, 'name')
        return name ? [name] : []
      })
    }

    // 1. Claude Code: user_direct read-only @advisor gets pact_specialist_direct + 3 read-only tools;
    //    root PreToolUse allows them, Claude subagent (hook.agent_id) is hard-denied;
    //    Side Chat Lead & delegated @advisor do NOT register or allow them.
    const claudeCaptured: Array<{
      readonly options?: Parameters<typeof claudeQueryFn>[0]['options']
      readonly rootAllowed?: unknown
      readonly subagentDenied?: unknown
      readonly crossTierDenied?: unknown
    }> = []
    const claudeAdapter = new ClaudeAgentAdapter('/usr/bin/claude', {
      query: ({ prompt, options }) => {
        const record: {
          options?: Parameters<typeof claudeQueryFn>[0]['options']
          rootAllowed?: unknown
          subagentDenied?: unknown
          crossTierDenied?: unknown
        } = { options }
        claudeCaptured.push(record)
        const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0]
        const sid = typeof options?.sessionId === 'string' ? options.sessionId : randomUUID()
        async function* stream(): AsyncGenerator<SDKMessage, void, void> {
          if (typeof prompt === 'string') return
          for await (const raw of prompt) {
            const userMsgUuid = isObjectRecord(raw) ? getStringField(raw, 'uuid') : undefined
            if (preHook) {
              const liveSig = new AbortController().signal
              record.rootAllowed = await preHook(
                {
                  hook_event_name: 'PreToolUse',
                  session_id: sid,
                  transcript_path: '',
                  cwd,
                  tool_name: 'mcp__pact_specialist_direct__list_sessions',
                  tool_input: {},
                  tool_use_id: 'tu-list-root',
                },
                'tu-list-root',
                { signal: liveSig },
              )
              record.subagentDenied = await preHook(
                {
                  hook_event_name: 'PreToolUse',
                  session_id: sid,
                  transcript_path: '',
                  cwd,
                  agent_id: 'subagent-1',
                  tool_name: 'mcp__pact_specialist_direct__list_sessions',
                  tool_input: {},
                  tool_use_id: 'tu-list-sub',
                },
                'tu-list-sub',
                { signal: liveSig },
              )
              record.crossTierDenied = await preHook(
                {
                  hook_event_name: 'PreToolUse',
                  session_id: sid,
                  transcript_path: '',
                  cwd,
                  tool_name: 'mcp__pact_lead__list_sessions',
                  tool_input: {},
                  tool_use_id: 'tu-list-cross',
                },
                'tu-list-cross',
                { signal: liveSig },
              )
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield { type: 'system', subtype: 'init', session_id: sid } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield {
              type: 'assistant',
              session_id: sid,
              uuid: randomUUID(),
              message: {
                id: randomUUID(),
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [{ type: 'text', text: 'ok' }],
              },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield {
              type: 'result',
              subtype: 'success',
              session_id: sid,
              uuid: randomUUID(),
              user_message_uuid: userMsgUuid,
              result: 'ok',
              is_error: false,
            } as unknown as SDKMessage
            break
          }
        }
        const gen = stream()
        const queryHandle = Object.assign(gen, {
          close: () => undefined,
          interrupt: async () => undefined,
          initializationResult: async () => ({
            current_permission_mode: options?.permissionMode ?? 'default',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedModels: async () => [],
          supportedCommands: async () => [],
          accountInfo: async () => ({}),
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    })

    // 1a. user_direct non-Lead (@advisor, subagentDepth=0, no delegationId, not side chat)
    await collectEvents(
      claudeAdapter.run(
        {
          runId: randomUUID(),
          sessionId,
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'advisor',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          turnWriteAccess: 'read_only',
          subagentDepth: 0,
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Check sessions' },
            comments: [],
          },
          host: { sessionControl: sessionControlPort },
        },
        new AbortController().signal,
      ),
    )

    // 1b. Side Chat Lead (must NOT register sessionControl tools even if port were supplied)
    await collectEvents(
      claudeAdapter.run(
        {
          runId: randomUUID(),
          sessionId,
          isSideChat: true,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Side chat question' },
            comments: [],
          },
          host: { sessionControl: sessionControlPort },
        },
        new AbortController().signal,
      ),
    )

    const directClaude = claudeCaptured[0]!
    expect(Object.keys(directClaude.options?.mcpServers ?? {})).toEqual([
      PACT_MCP_SERVER_NAMES.specialistDirect,
    ])
    expect(directClaude.options?.allowedTools).toEqual(
      expect.arrayContaining([
        'mcp__pact_specialist_direct__list_sessions',
        'mcp__pact_specialist_direct__read_session',
        'mcp__pact_specialist_direct__read_pact_logs',
        'mcp__pact_specialist_direct__list_terminals',
        'mcp__pact_specialist_direct__read_terminal',
      ]),
    )
    expect(directClaude.rootAllowed).toEqual({})
    expect(directClaude.subagentDenied).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
    expect(directClaude.crossTierDenied).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })

    const sideChatClaude = claudeCaptured[1]!
    expect(sideChatClaude.options?.mcpServers).toBeUndefined()
    expect(sideChatClaude.options?.allowedTools).toBeUndefined()
    await claudeAdapter.dispose()

    // 2. Codex: PactPeerToolServer isolates pact_specialist_direct vs pact_specialist_source & Side Chat,
    //    enforces codexNativeRootMatches, and CodexAgentAdapter cold-reconnects when a persistent
    //    role switches from user_direct (pact_specialist_direct) to delegate_role (pact_specialist_source).
    const peerServer = new PactPeerToolServer()
    const directUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.specialistDirect, {
      sideChat: false,
    })
    const sourceUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.specialistSource, {
      sideChat: false,
    })
    expect(directUrl).not.toBe(sourceUrl)
    const directReceipt = peerServer.beginTurn(
      'claude',
      false,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.specialistDirect,
        sideChat: false,
        roleId: 'role-coder',
        subagentDepth: 0,
        sessionControl: sessionControlPort,
        requireNativeTurnRoot: true,
      },
    )
    peerServer.bindNativeTurnRoot(
      directReceipt,
      { executorId: 'exec-1', threadId: 'th-coder', turnId: 'turn-direct-1' },
      () => true,
    )
    const directListJson = await postMcpJson(directUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })
    const directToolNames = extractToolNames(directListJson)
    expect(directToolNames).toEqual([
      'read_collaboration_source',
      'list_sessions',
      'read_session',
      'read_pact_logs',
      'list_terminals',
      'read_terminal',
    ])
    expect(directToolNames).not.toContain('delegate_role')
    expect(directToolNames).not.toContain('propose_lead_session_action')

    // Valid Codex root metadata succeeds; mismatched/missing metadata (subagent) is denied!
    const okCall = await postMcpJson(directUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'list_sessions',
        arguments: {},
        _meta: {
          threadId: 'th-coder',
          'x-codex-turn-metadata': { thread_id: 'th-coder', turn_id: 'turn-direct-1' },
        },
      },
    })
    expect(getBooleanField(getField(okCall, 'result'), 'isError')).toBe(false)
    expect(listSessionsSpy).toHaveBeenCalledTimes(1)

    const subagentCall = await postMcpJson(directUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'list_sessions',
        arguments: {},
        _meta: {
          threadId: 'th-subagent',
          'x-codex-turn-metadata': { thread_id: 'th-subagent', turn_id: 'turn-sub-1' },
        },
      },
    })
    expect(getBooleanField(getField(subagentCall, 'result'), 'isError')).toBe(true)

    // Source endpoint never exposes or executes list_sessions
    const sourceListJson = await postMcpJson(sourceUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
    })
    expect(extractToolNames(sourceListJson)).toEqual(['read_collaboration_source'])
    peerServer.endTurn(directReceipt)
    await peerServer.dispose()

    // Codex persistent role tier switch (user_direct -> delegate_role) forces cold reconnect (2 spawns)
    let codexSpawns = 0
    const codexMcpServersSeen: string[][] = []
    const codexAdapter = new CodexAgentAdapter('/usr/bin/codex', () => {
      codexSpawns += 1
      const harness = createFakeProcessHarness()
      harness.onFrame((frame) => {
        const id = Reflect.get(frame, 'id')
        const method = getStringField(frame, 'method')
        if (method === 'initialize') {
          harness.send({ jsonrpc: '2.0', id, result: { userAgent: 'pact/0.180.0' } })
          return
        }
        if (method === 'config/read') {
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                sandbox_mode: 'workspace-write',
                approvals_reviewer: 'user',
                mcp_servers: {},
              },
            },
          })
          return
        }
        if (method === 'thread/start' || method === 'thread/resume') {
          const cfg = getField(getField(frame, 'params'), 'config')
          const pactServerKeys = isObjectRecord(cfg)
            ? Object.keys(cfg)
                .filter((k) => k.startsWith('mcp_servers.pact_'))
                .map((k) => k.slice('mcp_servers.'.length))
            : []
          codexMcpServersSeen.push(pactServerKeys)
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: { id: 'th-persistent-coder' },
              approvalPolicy: 'on-request',
              approvalsReviewer: 'user',
              sandbox: {
                type: 'workspaceWrite',
                writableRoots: [],
                networkAccess: false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              },
            },
          })
          return
        }
        if (method === 'thread/settings/update') {
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId') ?? 'th-persistent-coder'
          harness.send({ jsonrpc: '2.0', id, result: {} })
          harness.send({
            jsonrpc: '2.0',
            method: 'thread/settings/updated',
            params: {
              threadId: tid,
              threadSettings: {
                approvalPolicy: getField(params, 'approvalPolicy'),
                approvalsReviewer: getField(params, 'approvalsReviewer'),
                sandboxPolicy: getField(params, 'sandboxPolicy'),
              },
            },
          })
          return
        }
        if (method === 'turn/start') {
          const tid = getStringField(getField(frame, 'params'), 'threadId') ?? 'th-persistent-coder'
          const turnId = `t-${codexSpawns}`
          harness.send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/started',
            params: { threadId: tid, turn: { id: turnId } },
          })
          harness.send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: tid,
              turnId,
              item: { type: 'agentMessage', id: `m-${turnId}`, text: 'ok' },
            },
          })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
          })
        }
      })
      return {
        child: harness.child,
        close: async () => {
          harness.child.kill()
        },
      }
    })
    try {
      // Turn 1: user_direct @coder -> pact_specialist_direct
      await collectEvents(
        codexAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: 'role-coder',
            roleSlug: 'coder',
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 0,
            permissionMode: 'native',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'User direct turn' },
              comments: [],
            },
            host: { sessionControl: sessionControlPort },
          },
          new AbortController().signal,
        ),
      )
      // Turn 2: delegated @coder resuming same thread -> MUST cold reconnect onto pact_specialist_source!
      await collectEvents(
        codexAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            nativeSessionId: 'th-persistent-coder',
            roleId: 'role-coder',
            roleSlug: 'coder',
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            subagentDepth: 1,
            delegationId: randomUUID(),
            permissionMode: 'native',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Delegated turn' },
              comments: [],
            },
          },
          new AbortController().signal,
        ),
      )
      expect(codexSpawns).toBe(2)
      expect(codexMcpServersSeen).toEqual([
        [PACT_MCP_SERVER_NAMES.specialistDirect],
        [PACT_MCP_SERVER_NAMES.specialistSource],
      ])
    } finally {
      await codexAdapter.dispose()
    }

    // 3. Antigravity: AgyRunMcpServer exposes pact_specialist_direct + 3 read tools for user_direct
    //    and enforces 4-tuple root authentication (subagent conversation_id mismatch denied);
    //    Side Chat & delegated runs have zero session control tools.
    const agyRunId = randomUUID()
    const agyDirectServer = new AgyRunMcpServer({
      runId: agyRunId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      getNativeSessionId: () => 'agy-root-conv',
      getExecutorId: () => 'agy-exec-1',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
      sessionControl: sessionControlPort,
    })
    expect(agyDirectServer.serverTier).toBe(PACT_MCP_SERVER_NAMES.specialistDirect)
    expect(Array.from(agyDirectServer.allowedToolNames).toSorted()).toEqual([
      'list_sessions',
      'list_terminals',
      'read_pact_logs',
      'read_session',
      'read_terminal',
    ])
    const agyDescriptor = await agyDirectServer.start()
    try {
      agyDirectServer.pinRootTrajectoryId('traj-mod-a')
      agyDirectServer.observeAcpToolCall({
        toolCallId: 'tc-list-1',
        rawToolName: `mcp_${agyDirectServer.serverName}_list_sessions`,
        status: 'in_progress',
        progressToken: 'traj-mod-a:1',
        args: {},
      })
      const agySubagentRes = await postMcpJson(
        agyDescriptor.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'list_sessions',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': 'agy-root-conv',
              'antigravity.google/conversation_id': 'agy-subagent-conv',
              progressToken: 'traj-mod-a:1',
            },
          },
        },
        { 'Content-Type': 'application/json' },
      )
      expect(getBooleanField(getField(agySubagentRes, 'result'), 'isError')).toBe(true)

      const agyRootRes = await postMcpJson(
        agyDescriptor.url,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'list_sessions',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': 'agy-root-conv',
              'antigravity.google/conversation_id': 'agy-root-conv',
              progressToken: 'traj-mod-a:1',
            },
          },
        },
        { 'Content-Type': 'application/json' },
      )
      expect(getBooleanField(getField(agyRootRes, 'result'), 'isError')).toBeUndefined()
      expect(listSessionsSpy).toHaveBeenCalledTimes(2)
    } finally {
      await agyDirectServer.close()
    }

    const agySideChatServer = new AgyRunMcpServer({
      runId: randomUUID(),
      isSideChat: true,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      getNativeSessionId: () => 'agy-side-conv',
      getExecutorId: () => 'agy-exec-1',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
      sessionControl: sessionControlPort,
    })
    expect(agySideChatServer.hasTools).toBe(false)

    // 4. Carbon B1/B2/B3 regression checks:
    // 4a. B1: Codex PactPeerToolServer fails CLOSED when requireNativeTurnRoot is false
    const legacyCodexServer = new PactPeerToolServer()
    const legacyDirectUrl = await legacyCodexServer.start(PACT_MCP_SERVER_NAMES.specialistDirect, {
      sideChat: false,
    })
    const legacyReceipt = legacyCodexServer.beginTurn(
      'claude',
      false,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.specialistDirect,
        sideChat: false,
        roleId: 'role-coder',
        subagentDepth: 0,
        sessionControl: sessionControlPort,
        requireNativeTurnRoot: false,
      },
    )
    const legacyList = await postMcpJson(legacyDirectUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })
    expect(extractToolNames(legacyList)).toEqual(['read_collaboration_source'])
    const legacyCall = await postMcpJson(legacyDirectUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_sessions', arguments: {} },
    })
    expect(getBooleanField(getField(legacyCall, 'result'), 'isError')).toBe(true)
    legacyCodexServer.endTurn(legacyReceipt)

    // 4a-2. R2-B1: Fork/Rebuild probe with turn === undefined respects connection-level
    //       codexNativeTurnRootSupported while tools/call remains strictly fail-closed!
    const forkProbeLeadUrl = await legacyCodexServer.start(PACT_MCP_SERVER_NAMES.lead, {
      sideChat: false,
    })
    legacyCodexServer.setCodexNativeTurnRootSupported(false)
    const forkProbeLegacyList = await postMcpJson(forkProbeLeadUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    })
    expect(extractToolNames(forkProbeLegacyList)).not.toContain('list_sessions')
    legacyCodexServer.setCodexNativeTurnRootSupported(true)
    const forkProbeModernList = await postMcpJson(forkProbeLeadUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
    })
    expect(extractToolNames(forkProbeModernList)).toEqual(
      expect.arrayContaining([
        'list_sessions',
        'read_session',
        'read_pact_logs',
        'list_terminals',
        'read_terminal',
      ]),
    )
    const forkProbeNoTurnCall = await postMcpJson(forkProbeLeadUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_sessions', arguments: {} },
    })
    expect(getBooleanField(getField(forkProbeNoTurnCall, 'result'), 'isError')).toBe(true)
    await legacyCodexServer.dispose()

    // 4b. B2: Antigravity immediate-read session tools MUST NOT claim provisional `token:<pt>`
    //     without an ACP `tool_call` (even when trajectoryIdSource === 'acp') or with missing_acp_args!
    const agyCorrelator = new McpCallCorrelator()
    agyCorrelator.pinRootTrajectoryId('traj-b2')
    const emptyArgsFp = buildCompactArgsFingerprint({}, false)!
    expect(agyCorrelator.beginInFlightToken('traj-b2:1', emptyArgsFp)).toEqual({ ok: true })
    const noAcpClaim = await agyCorrelator.claimOrWaitForHttp(
      'list_sessions',
      emptyArgsFp,
      'traj-b2:1',
      () => true,
      () => 'ok',
      25,
    )
    expect(noAcpClaim.ok).toBe(false)
    agyCorrelator.releaseInFlightToken('traj-b2:1')

    // Missing ACP args on read_session MUST NOT be admitted either!
    const readArgsFp = buildCompactArgsFingerprint({ sessionId: randomUUID() }, false)!
    agyCorrelator.observeAcpToolCall({
      toolCallId: 'tc-read-missing-args',
      toolName: 'read_session',
      status: 'in_progress',
      progressToken: 'traj-b2:2',
    })
    expect(agyCorrelator.beginInFlightToken('traj-b2:2', readArgsFp)).toEqual({ ok: true })
    const missingArgsClaim = await agyCorrelator.claimOrWaitForHttp(
      'read_session',
      readArgsFp,
      'traj-b2:2',
      () => true,
      () => 'ok',
      25,
    )
    expect(missingArgsClaim.ok).toBe(false)
    agyCorrelator.releaseInFlightToken('traj-b2:2')

    // 4b-2. R2-B2: Antigravity PACT_SEMANTIC_ARG_KEYS rejects HTTP arg stripping (no 'subset' bypass!)
    const targetSessionId = randomUUID()
    const targetProjectId = randomUUID()
    expect(
      compareArgsFingerprints(
        buildCompactArgsFingerprint(
          { sessionId: targetSessionId, includePlan: false, limit: 1 },
          true,
        ),
        buildCompactArgsFingerprint({ sessionId: targetSessionId }, false)!,
      ),
    ).toBe('mismatch')
    expect(
      compareArgsFingerprints(
        buildCompactArgsFingerprint({ projectId: targetProjectId, search: 'x', limit: 1 }, true),
        buildCompactArgsFingerprint({}, false)!,
      ),
    ).toBe('mismatch')
    expect(
      compareArgsFingerprints(
        buildCompactArgsFingerprint(
          { sessionId: targetSessionId, level: 'error', includeRunFailures: false, limit: 5 },
          true,
        ),
        buildCompactArgsFingerprint({}, false)!,
      ),
    ).toBe('mismatch')

    // 4c. B3: Claude full-mode Lead turn configures PreToolUse onFailure:'block' AND MCP handler
    //     rejects un-admitted toolUseId calls while allowing PreToolUse-admitted root calls!
    const fullModeCaptured: Array<{
      readonly onFailure?: string | undefined
      readonly unAdmittedRejected?: boolean
      readonly admittedAccepted?: boolean
      readonly noMetaUnadmittedRejected?: boolean
      readonly noMetaSubagentRejected?: boolean
      readonly noMetaAdmittedAccepted?: boolean
      readonly noMetaReplayRejected?: boolean
    }> = []
    const claudeFullAdapter = new ClaudeAgentAdapter('/usr/bin/claude', {
      query: ({ prompt, options }) => {
        const entry: {
          onFailure?: string | undefined
          unAdmittedRejected?: boolean
          admittedAccepted?: boolean
          noMetaUnadmittedRejected?: boolean
          noMetaSubagentRejected?: boolean
          noMetaAdmittedAccepted?: boolean
          noMetaReplayRejected?: boolean
        } = {
          onFailure: options?.hooks?.PreToolUse?.[0]?.onFailure,
        }
        fullModeCaptured.push(entry)
        const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0]
        const sid = typeof options?.sessionId === 'string' ? options.sessionId : randomUUID()
        const leadServer = getField(options?.mcpServers, PACT_MCP_SERVER_NAMES.lead)
        const registeredTools = getRegisteredToolMap(leadServer)
        const listTool = registeredTools.list_sessions
        async function* stream(): AsyncGenerator<SDKMessage, void, void> {
          if (typeof prompt === 'string') return
          for await (const raw of prompt) {
            const userMsgUuid = isObjectRecord(raw) ? getStringField(raw, 'uuid') : undefined
            if (isObjectRecord(listTool) && typeof listTool.handler === 'function') {
              // Call handler WITHOUT prior PreToolUse admission -> MUST be denied!
              const unAdmitted: unknown = await listTool.handler(
                {},
                { _meta: { 'claudecode/toolUseId': 'tu-unadmitted' } },
              )
              entry.unAdmittedRejected = getBooleanField(unAdmitted, 'isError') === true

              // Admit via root PreToolUse hook, then invoke handler -> MUST succeed!
              if (preHook) {
                await preHook(
                  {
                    hook_event_name: 'PreToolUse',
                    session_id: sid,
                    transcript_path: '',
                    cwd,
                    tool_name: 'mcp__pact_lead__list_sessions',
                    tool_input: {},
                    tool_use_id: 'tu-admitted-root',
                  },
                  'tu-admitted-root',
                  { signal: new AbortController().signal },
                )
              }
              const admitted: unknown = await listTool.handler(
                {},
                { _meta: { 'claudecode/toolUseId': 'tu-admitted-root' } },
              )
              entry.admittedAccepted = getBooleanField(admitted, 'isError') !== true

              // R2-B3: Without `_meta['claudecode/toolUseId']` (real CLI sdkmcp compatibility):
              // 1. Un-admitted no-meta call -> rejected
              const noMetaUnadmitted: unknown = await listTool.handler({ limit: 5 }, {})
              entry.noMetaUnadmittedRejected = getBooleanField(noMetaUnadmitted, 'isError') === true

              // 2. Subagent PreToolUse is denied and MUST NOT admit no-meta call
              if (preHook) {
                await preHook(
                  {
                    hook_event_name: 'PreToolUse',
                    session_id: sid,
                    agent_id: 'sub-1',
                    transcript_path: '',
                    cwd,
                    tool_name: 'mcp__pact_lead__list_sessions',
                    tool_input: { limit: 5 },
                    tool_use_id: 'tu-subagent-denied',
                  },
                  'tu-subagent-denied',
                  { signal: new AbortController().signal },
                )
              }
              const noMetaSubagent: unknown = await listTool.handler({ limit: 5 }, {})
              entry.noMetaSubagentRejected = getBooleanField(noMetaSubagent, 'isError') === true

              // 3. Root PreToolUse admits ONE matching no-meta call; immediate replay is rejected
              if (preHook) {
                await preHook(
                  {
                    hook_event_name: 'PreToolUse',
                    session_id: sid,
                    transcript_path: '',
                    cwd,
                    tool_name: 'mcp__pact_lead__list_sessions',
                    tool_input: { limit: 5 },
                    tool_use_id: 'tu-admitted-nometa',
                  },
                  'tu-admitted-nometa',
                  { signal: new AbortController().signal },
                )
              }
              const noMetaAdmitted: unknown = await listTool.handler({ limit: 5 }, {})
              entry.noMetaAdmittedAccepted = getBooleanField(noMetaAdmitted, 'isError') !== true
              const noMetaReplay: unknown = await listTool.handler({ limit: 5 }, {})
              entry.noMetaReplayRejected = getBooleanField(noMetaReplay, 'isError') === true
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield { type: 'system', subtype: 'init', session_id: sid } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield {
              type: 'assistant',
              session_id: sid,
              uuid: randomUUID(),
              message: {
                id: randomUUID(),
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [{ type: 'text', text: 'ok' }],
              },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixture.
            yield {
              type: 'result',
              subtype: 'success',
              session_id: sid,
              uuid: randomUUID(),
              user_message_uuid: userMsgUuid,
              result: 'ok',
              is_error: false,
            } as unknown as SDKMessage
            break
          }
        }
        const gen = stream()
        const queryHandle = Object.assign(gen, {
          close: () => undefined,
          interrupt: async () => undefined,
          initializationResult: async () => ({
            current_permission_mode: options?.permissionMode ?? 'bypassPermissions',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedModels: async () => [],
          supportedCommands: async () => [],
          accountInfo: async () => ({}),
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    })
    await collectEvents(
      claudeFullAdapter.run(
        {
          runId: randomUUID(),
          sessionId,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: randomUUID(), content: 'Lead full check' },
            comments: [],
          },
          host: { sessionControl: sessionControlPort },
        },
        new AbortController().signal,
      ),
    )
    expect(fullModeCaptured[0]).toEqual({
      onFailure: 'block',
      unAdmittedRejected: true,
      admittedAccepted: true,
      noMetaUnadmittedRejected: true,
      noMetaSubagentRejected: true,
      noMetaAdmittedAccepted: true,
      noMetaReplayRejected: true,
    })
    const taskSession = randomUUID()
    await collectEvents(
      claudeFullAdapter.run(
        {
          runId: randomUUID(),
          sessionId: taskSession,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          permissionMode: 'full',
          cwd,
          model: null,
          effort: null,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId: taskSession,
            message: { id: randomUUID(), content: 'List tasks' },
            comments: [],
          },
          host: { taskControl: taskControlsOnly },
        },
        new AbortController().signal,
      ),
    )
    expect(fullModeCaptured[1]?.onFailure).toBe('block')
    await claudeFullAdapter.dispose()
  })

  it('Module B write tools (create_session, send_session_message, organize_session) are strictly gated across Codex and Antigravity with Agy stage-before-commit and arg-stripping protection', async () => {
    const createSessionSpy = vi.fn<NonNullable<RunSessionControlPort['createSession']>>(
      async () => ({
        ok: true,
        actionId: randomUUID(),
        sessionId: randomUUID(),
        projectId: randomUUID(),
        projectName: 'Pact',
        title: 'Created Session',
        crossProject: false,
        worktreeAttached: false,
        permissionMode: 'ask',
        starterDeliveryStatus: 'none',
        deliveredMessageId: null,
      }),
    )
    const sendSessionSpy = vi.fn<NonNullable<RunSessionControlPort['sendSessionMessage']>>(
      async () => ({
        ok: true,
        actionId: randomUUID(),
        targetSessionId: randomUUID(),
        targetProjectId: randomUUID(),
        targetSessionTitle: 'Target',
        crossProject: false,
        deliveryStatus: 'dispatched',
        deliveredMessageId: randomUUID(),
        hopDepth: 1,
      }),
    )
    const organizeSessionSpy = vi.fn<NonNullable<RunSessionControlPort['organizeSession']>>(
      async () => ({
        ok: true,
        actionId: randomUUID(),
        sessionId: randomUUID(),
        projectId: randomUUID(),
        title: 'Organized',
        pinned: true,
        groupId: null,
        groupName: null,
        changes: ['pinned'],
      }),
    )
    const writePort: RunSessionControlPort = {
      canCreateOrMessage: true,
      canOrganize: true,
      listSessions: async () => ({ ok: true, sessions: [], truncated: false }),
      readSession: async () => ({ ok: false, code: 'not_found', message: 'missing' }),
      readPactLogs: async () => ({
        ok: true,
        order: 'newest_first',
        logDirectoryAvailable: true,
        entries: [],
        runFailures: [],
        truncated: false,
      }),
      listTerminals: async () => ({
        ok: true,
        projectId: randomUUID(),
        terminals: [],
        total: 0,
      }),
      readTerminal: async () => ({
        ok: false,
        code: 'not_found',
        message: 'missing',
      }),
      createSession: createSessionSpy,
      sendSessionMessage: sendSessionSpy,
      organizeSession: organizeSessionSpy,
    }

    // 1. Codex: write tools listed ONLY on pact_lead (never pact_specialist_direct or side chat), and tools/call enforces native root metadata.
    const codexPeerServer = new PactPeerToolServer()
    codexPeerServer.setCodexNativeTurnRootSupported(true)
    const codexLeadUrl = await codexPeerServer.start(PACT_MCP_SERVER_NAMES.lead, {
      sideChat: false,
    })
    const codexSpecUrl = await codexPeerServer.start(PACT_MCP_SERVER_NAMES.specialistDirect, {
      sideChat: false,
    })
    try {
      const specList = await postMcpJson(codexSpecUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      })
      const specTools = readToolNames(specList)
      expect(specTools).not.toContain('create_session')
      expect(specTools).not.toContain('send_session_message')
      expect(specTools).not.toContain('organize_session')

      const leadList = await postMcpJson(codexLeadUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      })
      const leadTools = readToolNames(leadList)
      expect(leadTools).toContain('create_session')
      expect(leadTools).toContain('send_session_message')
      expect(leadTools).toContain('organize_session')

      // Register active Codex Lead turn & verify forged thread/turn rejected while verified root succeeds
      const receipt = codexPeerServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          sessionControl: writePort,
          requireNativeTurnRoot: true,
        },
      )
      codexPeerServer.bindNativeTurnRoot(
        receipt,
        { executorId: 'exec-lead-b', threadId: 'thread-lead-b', turnId: 'turn-lead-b' },
        () => true,
      )
      const forged = await postMcpJson(codexLeadUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: { title: 'Spoofed' },
          _meta: {
            threadId: 'thread-subagent',
            'x-codex-turn-metadata': { thread_id: 'thread-lead-b', turn_id: 'turn-lead-b' },
          },
        },
      })
      expect(readResultIsError(forged)).toBe(true)
      expect(createSessionSpy).not.toHaveBeenCalled()

      const missingCallId = await postMcpJson(codexLeadUrl, {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: { title: 'Missing CallId Codex Session' },
          _meta: {
            threadId: 'thread-lead-b',
            'x-codex-turn-metadata': { thread_id: 'thread-lead-b', turn_id: 'turn-lead-b' },
          },
        },
      })
      expect(readResultIsError(missingCallId)).toBe(true)
      expect(createSessionSpy).not.toHaveBeenCalled()

      const verified = await postMcpJson(codexLeadUrl, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: { title: 'Verified Codex Session' },
          _meta: {
            callId: 'codex-create-verified-1',
            threadId: 'thread-lead-b',
            'x-codex-turn-metadata': { thread_id: 'thread-lead-b', turn_id: 'turn-lead-b' },
          },
        },
      })
      expect(readResultIsError(verified)).toBe(false)
      expect(createSessionSpy).toHaveBeenCalledTimes(1)
      codexPeerServer.endTurn(receipt)
    } finally {
      await codexPeerServer.dispose()
    }

    // 2. Antigravity: specialist direct & side chat NEVER expose write tools; Lead executes
    // atomically inside tools/call ONLY after verified 4-tuple ACP tool_call + semantic args match
    // (never provisional token-only claims), returns contract results for same-turn chaining, and
    // surfaces real execution errors directly to the model.
    createSessionSpy.mockClear()
    sendSessionSpy.mockClear()
    const nativeSessionId = randomUUID()
    const trajectoryId = randomUUID()
    const agySpecServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: 'role-advisor',
      subagentDepth: 0,
      isSideChat: false,
      sessionControl: writePort,
      getNativeSessionId: () => nativeSessionId,
      getExecutorId: () => 'exec-1',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })
    expect(agySpecServer.allowedToolNames.has('create_session')).toBe(false)
    expect(agySpecServer.allowedToolNames.has('send_session_message')).toBe(false)
    expect(agySpecServer.allowedToolNames.has('organize_session')).toBe(false)
    await agySpecServer.close()

    const agyLeadServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      sessionControl: writePort,
      getNativeSessionId: () => nativeSessionId,
      getExecutorId: () => 'exec-1',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })
    expect(agyLeadServer.allowedToolNames.has('create_session')).toBe(true)
    expect(agyLeadServer.allowedToolNames.has('send_session_message')).toBe(true)
    expect(agyLeadServer.allowedToolNames.has('organize_session')).toBe(true)
    const agyEndpoint = await agyLeadServer.start()
    try {
      agyLeadServer.pinRootTrajectoryId(trajectoryId)
      const createArgs = { title: 'Agy Immediate Session', initialPrompt: 'Check logs.' }
      const rawCreateName = `mcp_${agyLeadServer.serverName}_create_session`
      const rawSendName = `mcp_${agyLeadServer.serverName}_send_session_message`

      // 2a. Provisional token-only HTTP call (no root ACP tool_call frame) MUST be rejected with zero commits!
      const provisionalHttp = await postSessionControlMcpJson(agyEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: createArgs,
          _meta: {
            'antigravity.google/root_conversation_id': nativeSessionId,
            'antigravity.google/conversation_id': nativeSessionId,
            progressToken: `${trajectoryId}:1`,
          },
        },
      })
      expect(readResultIsError(provisionalHttp)).toBe(true)
      expect(createSessionSpy).not.toHaveBeenCalled()

      // 2b. Stripped semantic key (`initialPrompt` omitted from ACP args) MUST be rejected at HTTP via PACT_SEMANTIC_ARG_KEYS!
      const ptStripped = `${trajectoryId}:2`
      expect(
        agyLeadServer.observeAcpToolCall({
          toolCallId: 'tc-create-stripped',
          rawToolName: rawCreateName,
          status: 'in_progress',
          args: { title: 'Agy Immediate Session' },
          progressToken: ptStripped,
          trajectoryId,
          stepIdx: 2,
        }),
      ).toBe('admitted')
      const strippedHttp = await postSessionControlMcpJson(agyEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: createArgs,
          _meta: {
            'antigravity.google/root_conversation_id': nativeSessionId,
            'antigravity.google/conversation_id': nativeSessionId,
            progressToken: ptStripped,
          },
        },
      })
      expect(readResultIsError(strippedHttp)).toBe(true)
      expect(createSessionSpy).not.toHaveBeenCalled()

      // 2c. Verified root ACP tool_call commits immediately during tools/call and returns real contract result for chaining!
      const ptCreate = `${trajectoryId}:3`
      expect(
        agyLeadServer.observeAcpToolCall({
          toolCallId: 'tc-create-immediate',
          rawToolName: rawCreateName,
          status: 'in_progress',
          args: createArgs,
          progressToken: ptCreate,
          trajectoryId,
          stepIdx: 3,
        }),
      ).toBe('admitted')
      const createdHttp = await postSessionControlMcpJson(agyEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: createArgs,
          _meta: {
            'antigravity.google/root_conversation_id': nativeSessionId,
            'antigravity.google/conversation_id': nativeSessionId,
            progressToken: ptCreate,
          },
        },
      })
      expect(readResultIsError(createdHttp)).toBe(false)
      expect(createSessionSpy).toHaveBeenCalledTimes(1)
      expect(createSessionSpy.mock.calls[0]?.[1]).toMatchObject({
        nativeCallId: 'agy:tc-create-immediate',
      })
      const createdParsed: unknown = JSON.parse(readResultText(createdHttp))
      if (!createdParsed || typeof createdParsed !== 'object') {
        throw new Error('Expected JSON object result from create_session')
      }
      expect(Reflect.get(createdParsed, 'ok')).toBe(true)
      expect(Reflect.get(createdParsed, 'status')).toBeUndefined()
      const createdSessionId = String(Reflect.get(createdParsed, 'sessionId'))

      // Same-turn chaining: immediately send_session_message to the created sessionId
      const sendArgs = { targetSessionId: createdSessionId, message: 'Follow up now.' }
      const ptSend = `${trajectoryId}:4`
      expect(
        agyLeadServer.observeAcpToolCall({
          toolCallId: 'tc-send-chain',
          rawToolName: rawSendName,
          status: 'in_progress',
          args: sendArgs,
          progressToken: ptSend,
          trajectoryId,
          stepIdx: 4,
        }),
      ).toBe('admitted')
      const sentHttp = await postSessionControlMcpJson(agyEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'send_session_message',
          arguments: sendArgs,
          _meta: {
            'antigravity.google/root_conversation_id': nativeSessionId,
            'antigravity.google/conversation_id': nativeSessionId,
            progressToken: ptSend,
          },
        },
      })
      expect(readResultIsError(sentHttp)).toBe(false)
      expect(sendSessionSpy).toHaveBeenCalledTimes(1)
      expect(sendSessionSpy.mock.calls[0]?.[1]).toMatchObject({
        nativeCallId: 'agy:tc-send-chain',
      })

      // 2d. Real backend failure (e.g. worktree creation conflict) MUST surface as isError: true rather than a ghost session!
      createSessionSpy.mockResolvedValueOnce({
        ok: false,
        code: 'conflict',
        message: 'Git worktree branch already exists.',
      })
      const failArgs = { title: 'Failing Worktree Session', useWorktree: true }
      const ptFail = `${trajectoryId}:5`
      expect(
        agyLeadServer.observeAcpToolCall({
          toolCallId: 'tc-create-fail',
          rawToolName: rawCreateName,
          status: 'in_progress',
          args: failArgs,
          progressToken: ptFail,
          trajectoryId,
          stepIdx: 5,
        }),
      ).toBe('admitted')
      const failedHttp = await postSessionControlMcpJson(agyEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'create_session',
          arguments: failArgs,
          _meta: {
            'antigravity.google/root_conversation_id': nativeSessionId,
            'antigravity.google/conversation_id': nativeSessionId,
            progressToken: ptFail,
          },
        },
      })
      expect(readResultIsError(failedHttp)).toBe(true)
      expect(readResultText(failedHttp)).toContain('Git worktree branch already exists.')
    } finally {
      await agyLeadServer.close()
    }
  })

  it('enforces Module C propose_lead_session_action isolation exclusively on pact_specialist_direct across Claude, Codex, and Antigravity', async () => {
    const proposalResult = {
      ok: true as const,
      proposalId: randomUUID(),
      status: 'pending' as const,
    }
    const proposeSpy = vi.fn<NonNullable<RunSessionControlPort['proposeLeadSessionAction']>>(
      async () => proposalResult,
    )
    const directSpecialistPort: RunSessionControlPort = {
      canCreateOrMessage: false,
      canOrganize: false,
      canProposeLeadHandoff: true,
      listSessions: async () => ({ ok: true, sessions: [], truncated: false }),
      readSession: async () => ({
        ok: false,
        code: 'not_found',
        message: 'stub',
      }),
      readPactLogs: async () => ({
        ok: true,
        order: 'newest_first',
        entries: [],
        runFailures: [],
        logDirectoryAvailable: true,
        truncated: false,
      }),
      listTerminals: async () => ({
        ok: true,
        projectId: randomUUID(),
        terminals: [],
        total: 0,
      }),
      readTerminal: async () => ({
        ok: false,
        code: 'not_found',
        message: 'stub',
      }),
      proposeLeadSessionAction: proposeSpy,
    }
    const leadOnlyPort: RunSessionControlPort = {
      canCreateOrMessage: true,
      canOrganize: true,
      canProposeLeadHandoff: false,
      listSessions: directSpecialistPort.listSessions,
      readSession: directSpecialistPort.readSession,
      readPactLogs: directSpecialistPort.readPactLogs,
      listTerminals: directSpecialistPort.listTerminals,
      readTerminal: directSpecialistPort.readTerminal,
    }

    // 1. Codex: pact_specialist_direct exposes propose_lead_session_action & requires verified native root; pact_lead & pact_specialist_source NEVER expose it
    const codexServer = new PactPeerToolServer()
    codexServer.setCodexNativeTurnRootSupported(true)
    const codexLeadUrl = await codexServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
    const codexDelegatedUrl = await codexServer.start(PACT_MCP_SERVER_NAMES.specialistSource, {
      sideChat: false,
    })
    const codexDirectUrl = await codexServer.start(PACT_MCP_SERVER_NAMES.specialistDirect, {
      sideChat: false,
    })
    try {
      const leadList = await postMcpJson(codexLeadUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      })
      expect(readToolNames(leadList)).not.toContain('propose_lead_session_action')

      const delList = await postMcpJson(codexDelegatedUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      })
      expect(readToolNames(delList)).not.toContain('propose_lead_session_action')

      const directList = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
      })
      expect(readToolNames(directList)).toContain('propose_lead_session_action')
      expect(readToolNames(directList)).not.toContain('create_session')
      expect(readToolNames(directList)).not.toContain('send_session_message')

      const directReceipt = codexServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.specialistDirect,
          sideChat: false,
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          subagentDepth: 0,
          sessionControl: directSpecialistPort,
          requireNativeTurnRoot: true,
        },
      )
      codexServer.bindNativeTurnRoot(
        directReceipt,
        { executorId: 'exec-direct', threadId: 'thr-direct', turnId: 'turn-direct' },
        () => true,
      )

      // Forged Codex _meta MUST be rejected
      const forgedCodex = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'propose_lead_session_action',
          arguments: {
            actionKind: 'create_session',
            targetLabel: 'Forged Session',
            draftInstruction: 'Should fail.',
          },
          _meta: {
            threadId: 'thr-wrong',
            'x-codex-turn-metadata': { thread_id: 'thr-direct', turn_id: 'turn-direct' },
          },
        },
      })
      expect(readResultIsError(forgedCodex)).toBe(true)
      expect(proposeSpy).not.toHaveBeenCalled()

      // Missing verified Codex native callId MUST be rejected
      const missingCallIdCodex = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'propose_lead_session_action',
          arguments: {
            actionKind: 'create_session',
            targetLabel: 'Missing CallId Audit',
            draftInstruction: 'Should fail without native callId.',
          },
          _meta: {
            threadId: 'thr-direct',
            'x-codex-turn-metadata': { thread_id: 'thr-direct', turn_id: 'turn-direct' },
          },
        },
      })
      expect(readResultIsError(missingCallIdCodex)).toBe(true)
      expect(proposeSpy).not.toHaveBeenCalled()

      // Valid Codex root _meta with verified callId succeeds
      const okCodex = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'propose_lead_session_action',
          arguments: {
            actionKind: 'create_session',
            targetLabel: 'New Audit',
            draftInstruction: 'Verify OAuth callbacks.',
          },
          _meta: {
            callId: 'codex-propose-verified-1',
            threadId: 'thr-direct',
            'x-codex-turn-metadata': { thread_id: 'thr-direct', turn_id: 'turn-direct' },
          },
        },
      })
      expect(readResultIsError(okCodex)).toBe(false)
      expect(proposeSpy).toHaveBeenCalledTimes(1)
      codexServer.endTurn(directReceipt)
    } finally {
      await codexServer.dispose()
    }

    // 2. Claude: pact_specialist_direct exposes propose_lead_session_action; pact_lead NEVER exposes it; collaborationToolAllowed admits ONLY on pact_specialist_direct
    const claudeSessionId = randomUUID()
    const dummyInput = {
      sessionId: claudeSessionId,
      runId: randomUUID(),
      agentId: 'claude' as const,
      cwd: '/tmp/claude-direct-test',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1' as const,
        sessionId: claudeSessionId,
        message: { id: randomUUID(), content: 'test' },
        comments: [],
      },
      model: null,
      effort: null,
      permissionMode: 'ask' as const,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      host: { sessionControl: directSpecialistPort },
    }
    const claudeDirectServer = createClaudeTurnMcpServer({
      serverName: PACT_MCP_SERVER_NAMES.specialistDirect,
      input: dummyInput,
      workflow: undefined,
      authorization: undefined,
      hasSourceReader: false,
      sourceReader: undefined,
      sourceGrant: undefined,
      nativeInputResult: false,
      nativeReview: false,
      nativeOpenPlanPublish: false,
      nativeRetention: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: true,
      sessionControlProposeLeadHandoffAllowed: true,
      consumeAdmittedSessionControlCall: () => 'claude:admitted-1',
      openPlanPublish: { chunks: [], byteLength: 0 },
      permissionWait: new NativePermissionWait(),
      isRetired: () => false,
      canRetainPlan: () => false,
    })
    const claudeDirectTools = getRegisteredToolMap(claudeDirectServer)
    expect(Object.keys(claudeDirectTools)).toContain('propose_lead_session_action')
    expect(Object.keys(claudeDirectTools)).not.toContain('create_session')

    const claudeLeadServer = createClaudeTurnMcpServer({
      serverName: PACT_MCP_SERVER_NAMES.lead,
      input: { ...dummyInput, roleId: LEAD_ROLE_ID, host: { sessionControl: leadOnlyPort } },
      workflow: undefined,
      authorization: undefined,
      hasSourceReader: false,
      sourceReader: undefined,
      sourceGrant: undefined,
      nativeInputResult: false,
      nativeReview: false,
      nativeOpenPlanPublish: false,
      nativeRetention: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: true,
      sessionControlCreateOrMessageAllowed: true,
      sessionControlProposeLeadHandoffAllowed: true,
      consumeAdmittedSessionControlCall: () => 'claude:admitted-2',
      openPlanPublish: { chunks: [], byteLength: 0 },
      permissionWait: new NativePermissionWait(),
      isRetired: () => false,
      canRetainPlan: () => false,
    })
    expect(Object.keys(getRegisteredToolMap(claudeLeadServer))).not.toContain(
      'propose_lead_session_action',
    )

    expect(
      collaborationToolAllowed(
        `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__propose_lead_session_action`,
        PACT_MCP_SERVER_NAMES.specialistDirect,
        {
          allowSessionControlProposeLeadHandoff: true,
        },
      ),
    ).toBe(true)
    expect(
      collaborationToolAllowed(
        `mcp__${PACT_MCP_SERVER_NAMES.lead}__propose_lead_session_action`,
        PACT_MCP_SERVER_NAMES.lead,
        {
          allowSessionControlProposeLeadHandoff: true,
        },
      ),
    ).toBe(false)

    // 3. Antigravity: pact_specialist_direct requires verified root ACP 4-tuple + semantic args match; rejects provisional token & stripped draftInstruction
    proposeSpy.mockClear()
    const agyNativeSession = 'agy-direct-session-1'
    const agyTrajectory = 'traj-direct-1'
    const agyDirectServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      sessionControl: directSpecialistPort,
      getNativeSessionId: () => agyNativeSession,
      getExecutorId: () => 'exec-direct',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })
    expect(agyDirectServer.allowedToolNames.has('propose_lead_session_action')).toBe(true)
    expect(agyDirectServer.allowedToolNames.has('create_session')).toBe(false)
    const agyDirectEndpoint = await agyDirectServer.start()
    try {
      agyDirectServer.pinRootTrajectoryId(agyTrajectory)
      const proposeArgs = {
        actionKind: 'send_session_message',
        targetLabel: 'API Refactor',
        draftInstruction: 'Check pagination cursor contract.',
      }
      const rawName = `mcp_${agyDirectServer.serverName}_propose_lead_session_action`

      // Provisional token-only HTTP call MUST be rejected
      const agyProvisional = await postSessionControlMcpJson(agyDirectEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'propose_lead_session_action',
          arguments: proposeArgs,
          _meta: {
            'antigravity.google/root_conversation_id': agyNativeSession,
            'antigravity.google/conversation_id': agyNativeSession,
            progressToken: `${agyTrajectory}:1`,
          },
        },
      })
      expect(readResultIsError(agyProvisional)).toBe(true)
      expect(proposeSpy).not.toHaveBeenCalled()

      // Mismatched semantic key (draftInstruction altered) MUST be rejected
      const ptMismatch = `${agyTrajectory}:2`
      expect(
        agyDirectServer.observeAcpToolCall({
          toolCallId: 'tc-propose-mismatch',
          rawToolName: rawName,
          status: 'in_progress',
          args: { ...proposeArgs, draftInstruction: 'Different draft.' },
          progressToken: ptMismatch,
          trajectoryId: agyTrajectory,
          stepIdx: 2,
        }),
      ).toBe('admitted')
      const agyMismatch = await postSessionControlMcpJson(agyDirectEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'propose_lead_session_action',
          arguments: proposeArgs,
          _meta: {
            'antigravity.google/root_conversation_id': agyNativeSession,
            'antigravity.google/conversation_id': agyNativeSession,
            progressToken: ptMismatch,
          },
        },
      })
      expect(readResultIsError(agyMismatch)).toBe(true)
      expect(proposeSpy).not.toHaveBeenCalled()

      // Verified root ACP call succeeds cleanly
      const ptOk = `${agyTrajectory}:3`
      expect(
        agyDirectServer.observeAcpToolCall({
          toolCallId: 'tc-propose-ok',
          rawToolName: rawName,
          status: 'in_progress',
          args: proposeArgs,
          progressToken: ptOk,
          trajectoryId: agyTrajectory,
          stepIdx: 3,
        }),
      ).toBe('admitted')
      const agyOk = await postSessionControlMcpJson(agyDirectEndpoint.url, undefined, {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'propose_lead_session_action',
          arguments: proposeArgs,
          _meta: {
            'antigravity.google/root_conversation_id': agyNativeSession,
            'antigravity.google/conversation_id': agyNativeSession,
            progressToken: ptOk,
          },
        },
      })
      expect(readResultIsError(agyOk)).toBe(false)
      expect(proposeSpy).toHaveBeenCalledTimes(1)
      expect(proposeSpy.mock.calls[0]?.[1]).toMatchObject({ nativeCallId: 'agy:tc-propose-ok' })
    } finally {
      await agyDirectServer.close()
    }
  })

  it('enforces <=64-char Antigravity MCP tool names, Claude argument-bound admission & PostToolUseFailure revocation, and MCP notifications/cancelled request abortion', async () => {
    // 1. Every Antigravity tiered server + tool combination MUST stay <= 64 chars (provider function-name limit).
    const runId = randomUUID()
    const leadName = buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.lead, runId)
    const directName = buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.specialistDirect, runId)
    const sourceName = buildAgyTieredMcpServerName(PACT_MCP_SERVER_NAMES.specialistSource, runId)
    for (const tool of [
      'delegate_role',
      'list_sessions',
      'read_session',
      'read_pact_logs',
      'list_terminals',
      'read_terminal',
      'create_session',
      'send_session_message',
      'organize_session',
      'submit_plan_chunk',
      'retain_frozen_plan',
      'submit_input_result',
      'set_session_title',
    ]) {
      expect(`mcp_${leadName}_${tool}`.length).toBeLessThanOrEqual(64)
    }
    for (const tool of [
      'list_sessions',
      'read_session',
      'read_pact_logs',
      'list_terminals',
      'read_terminal',
      'propose_lead_session_action',
    ]) {
      expect(`mcp_${directName}_${tool}`.length).toBeLessThanOrEqual(64)
    }
    expect(`mcp_${directName}_propose_lead_session_action`.length).toBe(63)
    expect(`mcp_${sourceName}_read_collaboration_source`.length).toBeLessThanOrEqual(64)

    // 2. Claude PlanCaptureCoordinator: rejects tampered args on matching toolUseId, rejects ambiguous unkeyed matches, and revokes on PostToolUseFailure.
    const resolvedSessionId = randomUUID()
    const claudeAbort = new AbortController()
    const memory = new NativeWorkingMemory()
    const coordinator = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for PreToolUse/PostToolUseFailure unit test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        sessionId: resolvedSessionId,
        runId,
        cwd: '/tmp/claude-admission-test',
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: resolvedSessionId,
          message: { id: randomUUID(), content: 'test' },
          comments: [],
        },
        model: null,
        effort: null,
        permissionMode: 'ask',
        roleId: LEAD_ROLE_ID,
      },
      resolvedSessionId,
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: false,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: true,
      sessionControlCreateOrMessageAllowed: true,
      sessionControlOrganizeAllowed: true,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: claudeAbort.signal,
      observationSignal: claudeAbort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: memory,
      isTerminalOrReleased: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    try {
      const hooks = coordinator.buildSdkHooks()
      const preHook = hooks.PreToolUse?.[0]?.hooks[0]
      const failHook = hooks.PostToolUseFailure?.[0]?.hooks[0]
      expect(preHook).toBeDefined()
      expect(failHook).toBeDefined()

      const createToolName = `mcp__${PACT_MCP_SERVER_NAMES.lead}__create_session`
      const hookOpts = { signal: claudeAbort.signal }

      // Admit toolUseId 'tu-1' with title 'Original'
      await preHook!(
        {
          hook_event_name: 'PreToolUse',
          session_id: resolvedSessionId,
          transcript_path: '/tmp/t.jsonl',
          cwd: '/tmp/claude-admission-test',
          tool_name: createToolName,
          tool_input: { title: 'Original' },
          tool_use_id: 'tu-1',
        },
        'tu-1',
        hookOpts,
      )
      // Tampered arguments on the same toolUseId MUST be rejected!
      expect(
        coordinator.consumeAdmittedSessionControlCall('tu-1', 'create_session', {
          title: 'Tampered',
        }),
      ).toBeUndefined()
      // Exact arguments succeed and consume the slot once.
      expect(
        coordinator.consumeAdmittedSessionControlCall('tu-1', 'create_session', {
          title: 'Original',
        }),
      ).toBe('tu-1')
      expect(
        coordinator.consumeAdmittedSessionControlCall('tu-1', 'create_session', {
          title: 'Original',
        }),
      ).toBeUndefined()

      // Ambiguous unkeyed match (2 identical admitted calls) MUST return undefined!
      for (const id of ['tu-dup-1', 'tu-dup-2']) {
        // oxlint-disable-next-line no-await-in-loop -- Admit sequentially.
        await preHook!(
          {
            hook_event_name: 'PreToolUse',
            session_id: resolvedSessionId,
            transcript_path: '/tmp/t.jsonl',
            cwd: '/tmp/claude-admission-test',
            tool_name: createToolName,
            tool_input: { title: 'Duplicate' },
            tool_use_id: id,
          },
          id,
          hookOpts,
        )
      }
      expect(
        coordinator.consumeAdmittedSessionControlCall(undefined, 'create_session', {
          title: 'Duplicate',
        }),
      ).toBeUndefined()

      // PostToolUseFailure revokes an admitted call so it cannot be consumed later.
      await failHook!(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: resolvedSessionId,
          transcript_path: '/tmp/t.jsonl',
          cwd: '/tmp/claude-admission-test',
          tool_name: createToolName,
          tool_input: { title: 'Duplicate' },
          tool_use_id: 'tu-dup-1',
          error: 'aborted',
        },
        'tu-dup-1',
        hookOpts,
      )
      // Now only 'tu-dup-2' remains uniquely admitted.
      expect(
        coordinator.consumeAdmittedSessionControlCall(undefined, 'create_session', {
          title: 'Duplicate',
        }),
      ).toBe('tu-dup-2')
    } finally {
      coordinator.dispose()
    }

    // 3. Codex PactPeerToolServer aborts an in-flight tools/call when notifications/cancelled arrives.
    const cancelPeerServer = new PactPeerToolServer()
    cancelPeerServer.setCodexNativeTurnRootSupported(true)
    const cancelUrl = await cancelPeerServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
    let observedAbort = false
    let signalReadyResolve: (() => void) | undefined
    const signalReady = new Promise<void>((res) => {
      signalReadyResolve = res
    })
    try {
      const cancelReceipt = cancelPeerServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          requireNativeTurnRoot: true,
          sessionControl: {
            listSessions: async () => ({ ok: true, sessions: [], truncated: false }),
            readSession: async () => ({ ok: false, code: 'not_found', message: 'stub' }),
            listTerminals: async () => ({
              ok: true,
              projectId: randomUUID(),
              terminals: [],
              total: 0,
            }),
            readTerminal: async () => ({ ok: false, code: 'not_found', message: 'stub' }),
            readPactLogs: async (_input, signal) =>
              new Promise((resolveResult) => {
                signalReadyResolve?.()
                const finish = () => {
                  observedAbort = true
                  resolveResult({
                    ok: false,
                    code: 'unavailable',
                    message: 'cancelled',
                  })
                }
                if (signal?.aborted) {
                  finish()
                  return
                }
                signal?.addEventListener('abort', finish, { once: true })
              }),
          },
        },
      )
      cancelPeerServer.bindNativeTurnRoot(
        cancelReceipt,
        { executorId: 'exec-cancel', threadId: 'thr-cancel', turnId: 'turn-cancel' },
        () => true,
      )
      const pendingCall = postMcpJson(cancelUrl, {
        jsonrpc: '2.0',
        id: 'req-cancel-1',
        method: 'tools/call',
        params: {
          name: 'read_pact_logs',
          arguments: {},
          _meta: {
            threadId: 'thr-cancel',
            'x-codex-turn-metadata': { thread_id: 'thr-cancel', turn_id: 'turn-cancel' },
          },
        },
      })
      await signalReady
      await fetch(cancelUrl, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 'req-cancel-1' },
        }),
      })
      const cancelledResult = await pendingCall
      expect(observedAbort).toBe(true)
      expect(getBooleanField(getField(cancelledResult, 'result'), 'isError')).toBe(true)
      cancelPeerServer.endTurn(cancelReceipt)
    } finally {
      await cancelPeerServer.dispose()
    }
  })

  it('checks loaded Codex external MCP isolation without modifying the app-server', async () => {
    const adapter = new CodexAgentAdapter('/fake/codex')
    const runtime: import('./codex/types').CodexAdapterRuntime = Reflect.get(adapter, 'runtime')
    const target = {
      sessionId: randomUUID(),
      roleId: 'lead',
      roleCapability: 'write',
      turnWriteAccess: 'read_only',
      runId: randomUUID(),
      nativeSessionId: 'thread',
      executorId: adapter.executorId,
      bindingGeneration: 1,
      cwd: '/tmp',
      hasSourceReader: true,
      requestSessionTitle: false,
      taskControls: true,
    } as const
    const owner = {
      sessionId: target.sessionId,
      roleId: target.roleId,
      mcpServerName: PACT_MCP_SERVER_NAMES.lead,
      sideChat: false,
      taskControls: true,
      externalMcpDisabled: false,
      loadedWithExternalMcpServers: true,
    }
    try {
      runtime.loadedThreadOwners.set('thread', owner)
      expect(adapter.canCoordinateWithLiveBackground(target)).toBe(false)
      runtime.loadedThreadOwners.set('thread', { ...owner, loadedWithExternalMcpServers: false })
      expect(adapter.canCoordinateWithLiveBackground(target)).toBe(true)
      expect(runtime.connection).toBeUndefined()
    } finally {
      await adapter.dispose()
    }
  })
  it('pins AGY task identity and version through summary metadata and follow-up permission frames', () => {
    const args = {
      taskId: randomUUID(),
      executionVersion: 'a'.repeat(64),
      reason: 'Duplicate',
      toolSummary: 'Cancel duplicate',
    }
    const fingerprint = buildCompactArgsFingerprint(args, true)!
    expect(validTaskPermission('cancel_task', { kind: 'present', args, fingerprint })).toBe(true)
    expect(validTaskPermission('cancel_task', { kind: 'absent' }, { mergedArgs: args })).toBe(true)
    expect(
      validTaskPermission(
        'cancel_task',
        { kind: 'absent' },
        { mergedArgs: args, argsConflicted: true },
      ),
    ).toBe(false)
    expect(
      validTaskPermission('cancel_task', { kind: 'invalid_or_conflict' }, { mergedArgs: args }),
    ).toBe(false)
    expect(validTaskPermission('cancel_task', { kind: 'absent' })).toBe(false)
    const summary = { toolSummary: 'Read a report' }
    const advisory = {
      kind: 'present' as const,
      args: summary,
      fingerprint: buildCompactArgsFingerprint(summary, true)!,
    }
    expect(
      validTaskPermission('read_task_result', advisory, { mergedArgs: { taskId: args.taskId } }),
    ).toBe(true)
    expect(validTaskPermission('read_task_result', advisory)).toBe(false)
    expect(validTaskPermission('cancel_task', advisory, { mergedArgs: args })).toBe(true)
    expect(
      validTaskPermission(
        'cancel_task',
        { kind: 'present', args, fingerprint },
        { mergedArgs: { taskId: randomUUID() } },
      ),
    ).toBe(false)
    const { taskId, reason, executionVersion } = args
    expect(
      compareArgsFingerprints(
        fingerprint,
        buildCompactArgsFingerprint({ taskId, reason, executionVersion }, false)!,
      ),
    ).toBe('exact')
    for (const dropped of [
      { taskId, reason },
      { executionVersion, reason },
    ]) {
      expect(
        compareArgsFingerprints(fingerprint, buildCompactArgsFingerprint(dropped, false)!),
      ).toBe('mismatch')
    }
  })

  it('authenticates immediate task controls on Codex, Claude and AGY independently of session messaging', async () => {
    const taskId = randomUUID()
    const args = { taskId, reason: 'Redundant' }
    const calls: string[] = []
    const taskControl = {
      listActiveTasks: () => ({ ok: true as const, tasks: [], hasMore: false }),
      listTaskResults: () => ({ ok: true as const, results: [], hasMore: false }),
      readTaskResult: async () => ({ ok: false as const, code: 'not_ready' as const }),
      cancelTask: (_input: unknown, options: { nativeCallId: string }) => {
        calls.push(options.nativeCallId)
        return { ok: true as const, taskId, status: 'cancelling' as const }
      },
    }
    const names = ['list_active_tasks', 'list_task_results', 'read_task_result', 'cancel_task']
    const server = new PactPeerToolServer()
    server.setCodexNativeTurnRootSupported(true)
    const url = await server.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
    const list = async (endpoint: string) =>
      readToolNames(await postMcpJson(endpoint, { jsonrpc: '2.0', method: 'tools/list', id: 1 }))
    const call = (endpoint: string, name: string, argumentsValue: object, meta: object) =>
      postMcpJson(
        endpoint,
        {
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: { name, arguments: argumentsValue, _meta: meta },
        },
        { 'Content-Type': 'application/json' },
      )
    const begin = (delegationId?: string) =>
      server.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          requireNativeTurnRoot: true,
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          roleId: LEAD_ROLE_ID,
          taskControl,
          delegationId,
        },
      )
    try {
      const first = begin()
      server.bindNativeTurnRoot(
        first,
        { executorId: 'exec', threadId: 'thread', turnId: 'turn' },
        () => true,
      )
      expect(await list(url)).toEqual(expect.arrayContaining(names))
      const meta = {
        threadId: 'thread',
        'x-codex-turn-metadata': { thread_id: 'thread', turn_id: 'turn' },
        toolCallId: 'tc',
      }
      expect(
        readResultIsError(await call(url, 'cancel_task', args, { ...meta, toolCallId: undefined })),
      ).toBe(true)
      expect(readResultIsError(await call(url, 'list_active_tasks', {}, meta))).toBe(false)
      expect(readResultIsError(await call(url, 'list_task_results', {}, meta))).toBe(false)
      expect(calls).toHaveLength(0)
      expect(readResultIsError(await call(url, 'read_task_result', { taskId }, meta))).toBe(false)
      expect(readResultIsError(await call(url, 'read_task_result', args, meta))).toBe(true)
      expect(readResultIsError(await call(url, 'cancel_task', args, meta))).toBe(false)
      expect(calls).toHaveLength(1)
      server.endTurn(first)
      const next = begin(randomUUID())
      expect(await list(url)).not.toContain('cancel_task')
      expect(readResultIsError(await call(url, 'cancel_task', args, meta))).toBe(true)
      server.endTurn(next)
    } finally {
      await server.dispose()
    }

    const runId = randomUUID()
    const resolvedSessionId = randomUUID()
    const claudeAbort = new AbortController()
    const memory = new NativeWorkingMemory()
    const coordinator = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for PreToolUse/PostToolUseFailure unit test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        sessionId: resolvedSessionId,
        runId,
        cwd: '/tmp/claude-admission-test',
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: resolvedSessionId,
          message: { id: randomUUID(), content: 'test' },
          comments: [],
        },
        model: null,
        effort: null,
        permissionMode: 'ask',
        roleId: LEAD_ROLE_ID,
        host: { taskControl },
      },
      resolvedSessionId,
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: true,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: true,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: claudeAbort.signal,
      observationSignal: claudeAbort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: memory,
      isTerminalOrReleased: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })

    try {
      const input = {
        sessionId: resolvedSessionId,
        runId,
        cwd: '/tmp/test',
        model: null,
        effort: null,
        roleId: LEAD_ROLE_ID,
        permissionMode: 'ask' as const,
        host: { taskControl },
        promptEnvelope: {
          version: 'pact-agent-prompt-v1' as const,
          sessionId: resolvedSessionId,
          message: { id: randomUUID(), content: 'task' },
          comments: [],
        },
      }
      const makeClaude = (side: boolean) =>
        createClaudeTurnMcpServer({
          serverName: PACT_MCP_SERVER_NAMES.lead,
          input: { ...input, isSideChat: side },
          workflow: undefined,
          authorization: undefined,
          hasSourceReader: false,
          sourceReader: undefined,
          sourceGrant: undefined,
          nativeInputResult: false,
          nativeReview: false,
          nativeOpenPlanPublish: false,
          nativeRetention: false,
          delegateRoleAllowed: false,
          consumeAdmittedSessionControlCall: (id, tool, raw) =>
            coordinator.consumeAdmittedSessionControlCall(id, tool, raw),
          openPlanPublish: { chunks: [], byteLength: 0 },
          permissionWait: new NativePermissionWait(),
          isRetired: () => false,
          canRetainPlan: () => false,
        })
      expect(Object.keys(getRegisteredToolMap(makeClaude(true)))).not.toContain('cancel_task')
      const tools = getRegisteredToolMap(makeClaude(false))
      expect(Object.keys(tools)).toEqual(expect.arrayContaining(names))
      for (const name of names)
        expect(JSON.stringify(tools[name])).toContain('anthropic/alwaysLoad')
      const pre = coordinator.buildSdkHooks().PreToolUse![0]!.hooks[0]!
      const hook = {
        hook_event_name: 'PreToolUse' as const,
        session_id: resolvedSessionId,
        transcript_path: '/tmp/transcript',
        cwd: '/tmp/test',
        tool_name: 'mcp__pact_lead__cancel_task',
        tool_use_id: 'task-id',
        tool_input: args,
      }
      expect(
        await pre({ ...hook, agent_id: 'child' }, 'task-id', { signal: claudeAbort.signal }),
      ).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      expect(await pre(hook, 'task-id', { signal: claudeAbort.signal })).toEqual({})
      const read = tools.read_task_result
      if (!isObjectRecord(read) || typeof read.handler !== 'function')
        throw Error('missing Claude read')
      const readHook = {
        ...hook,
        tool_use_id: 'read-id',
        tool_name: 'mcp__pact_lead__read_task_result',
        tool_input: { taskId },
      }
      expect(await pre(readHook, 'read-id', { signal: claudeAbort.signal })).toEqual({})
      expect(
        await read.handler({ taskId }, { _meta: { 'claudecode/toolUseId': 'read-id' } }),
      ).toMatchObject({ isError: false })
      const entry = tools.cancel_task
      if (!isObjectRecord(entry) || typeof entry.handler !== 'function')
        throw Error('missing Claude handler')
      const extra = { _meta: { 'claudecode/toolUseId': 'task-id' } }
      expect(await entry.handler({ ...args, taskId: randomUUID() }, extra)).toMatchObject({
        isError: true,
      })
      expect(await entry.handler(args, extra)).toMatchObject({ isError: false })
      expect(await entry.handler(args, extra)).toMatchObject({ isError: true })
      expect(calls.at(-1)).toBe('claude:task-id')
    } finally {
      coordinator.dispose()
    }

    const makeAgy = (isSideChat: boolean) =>
      new AgyRunMcpServer({
        runId: randomUUID(),
        roleId: LEAD_ROLE_ID,
        subagentDepth: 0,
        isSideChat,
        getNativeSessionId: () => 'agy-root',
        getExecutorId: () => 'exec',
        getRootStepIdx: () => 0,
        hasZeroTurnStepBoundary: () => true,
        bindingGeneration: 1,
        isRootCurrent: () => true,
        isSourceCurrent: () => true,
        workflow: undefined,
        authorization: undefined,
        requestSessionTitle: false,
        sourceGrant: undefined,
        sourceReader: undefined,
        isPlanRetentionCurrent: () => false,
        taskControl,
      })
    const side = makeAgy(true)
    expect(side.allowedToolNames.has('cancel_task')).toBe(false)
    await side.close()
    const agy = makeAgy(false)
    const descriptor = await agy.start()
    try {
      expect(await list(descriptor.url)).toEqual(expect.arrayContaining(names))
      agy.pinRootTrajectoryId('traj')
      const meta = {
        'antigravity.google/root_conversation_id': 'agy-root',
        'antigravity.google/conversation_id': 'agy-root',
        progressToken: 'traj:1',
      }
      agy.observeAcpToolCall({
        toolCallId: 'read-result',
        rawToolName: `mcp_${agy.serverName}_read_task_result`,
        status: 'in_progress',
        progressToken: 'traj:3',
        args: { taskId },
      })
      expect(
        readResultIsError(
          await call(
            descriptor.url,
            'read_task_result',
            { taskId },
            { ...meta, progressToken: 'traj:3' },
          ),
        ),
      ).toBe(false)
      agy.observeAcpToolCall({
        toolCallId: 'cancel',
        rawToolName: `mcp_${agy.serverName}_cancel_task`,
        status: 'in_progress',
        progressToken: 'traj:1',
        args,
      })
      expect(
        readResultIsError(
          await call(descriptor.url, 'cancel_task', args, {
            ...meta,
            'antigravity.google/conversation_id': 'child',
          }),
        ),
      ).toBe(true)
      expect(readResultIsError(await call(descriptor.url, 'cancel_task', args, meta))).toBe(false)
      agy.observeAcpToolCall({
        toolCallId: 'pinned',
        rawToolName: `mcp_${agy.serverName}_cancel_task`,
        status: 'in_progress',
        progressToken: 'traj:2',
        args: { ...args, executionVersion: 'b'.repeat(64), toolSummary: 'Cancel duplicate' },
      })
      expect(
        readResultIsError(
          await call(descriptor.url, 'cancel_task', args, { ...meta, progressToken: 'traj:2' }),
        ),
      ).toBe(true)
      expect(calls.at(-1)).toBe('agy:cancel')
      expect(calls).toHaveLength(3)
      const entered = Promise.withResolvers<AbortSignal>(),
        finish = Promise.withResolvers<void>()
      const delayed = async (_input: unknown, signal?: AbortSignal) => {
        entered.resolve(signal!)
        await finish.promise
        return { ok: false as const, code: 'not_ready' as const }
      }
      Object.assign(taskControl, { readTaskResult: delayed })
      agy.observeAcpToolCall({
        toolCallId: 'revoked-read',
        rawToolName: `mcp_${agy.serverName}_read_task_result`,
        status: 'in_progress',
        progressToken: 'traj:4',
        args: { taskId },
      })
      const reading = call(
        descriptor.url,
        'read_task_result',
        { taskId },
        { ...meta, progressToken: 'traj:4' },
      )
      const signal = await entered.promise
      agy.revokeAcpToolCall('revoked-read', 'traj:4')
      finish.resolve()
      expect(signal.aborted).toBe(true)
      expect(readResultIsError(await reading)).toBe(true)
    } finally {
      await agy.close()
    }
  })

  it('enforces Step 3 read-only list_terminals & read_terminal isolation and dispatch across Codex, Claude, and Antigravity', async () => {
    const projectId = randomUUID()
    const terminalId = randomUUID()
    const listTerminalsSpy = vi.fn<RunSessionControlPort['listTerminals']>(async () => ({
      ok: true as const,
      projectId,
      terminals: [
        {
          terminalId,
          index: 1,
          title: 'Terminal 1',
          cwd: '/tmp/alpha',
          worktreeBranch: 'main',
          state: 'running' as const,
          hasActiveChild: true,
          foregroundCommand: 'pnpm test',
          exitCode: null,
          exitSignal: null,
          cols: 120,
          rows: 32,
        },
      ],
      total: 1,
    }))
    const readTerminalSpy = vi.fn<RunSessionControlPort['readTerminal']>(async () => ({
      ok: true as const,
      untrustedTerminalOutput: true as const,
      untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_TERMINAL_NOTICE,
      terminalId,
      projectId,
      title: 'Terminal 1',
      cwd: '/tmp/alpha',
      worktreeBranch: 'main',
      state: 'exited' as const,
      hasActiveChild: false,
      foregroundCommand: 'pnpm test',
      exitCode: 1,
      truncated: false,
      bytes: 11,
      text: 'FAIL test 1',
    }))
    const terminalPort: RunSessionControlPort = {
      listSessions: async () => ({ ok: true, sessions: [], truncated: false }),
      readSession: async () => ({ ok: false, code: 'not_found', message: 'stub' }),
      readPactLogs: async () => ({
        ok: true,
        order: 'newest_first',
        logDirectoryAvailable: true,
        entries: [],
        runFailures: [],
        truncated: false,
      }),
      listTerminals: listTerminalsSpy,
      readTerminal: readTerminalSpy,
    }

    // 1. Codex: exposed on pact_lead & pact_specialist_direct (never pact_specialist_source or Side Chat),
    //    verifies root turn metadata on tools/call, and exposes zero terminal write tools.
    const codexServer = new PactPeerToolServer()
    codexServer.setCodexNativeTurnRootSupported(true)
    const codexDirectUrl = await codexServer.start(PACT_MCP_SERVER_NAMES.specialistDirect, {
      sideChat: false,
    })
    const codexSourceUrl = await codexServer.start(PACT_MCP_SERVER_NAMES.specialistSource, {
      sideChat: false,
    })
    const codexSideChatUrl = await codexServer.start(PACT_MCP_SERVER_NAMES.lead, {
      sideChat: true,
    })
    try {
      const receipt = codexServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.specialistDirect,
          sideChat: false,
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          subagentDepth: 0,
          sessionControl: terminalPort,
          requireNativeTurnRoot: true,
        },
      )
      codexServer.bindNativeTurnRoot(
        receipt,
        { executorId: 'exec-term', threadId: 'thr-term', turnId: 'turn-term' },
        () => true,
      )
      const directTools = readToolNames(
        await postMcpJson(codexDirectUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      )
      expect(directTools).toEqual(expect.arrayContaining(['list_terminals', 'read_terminal']))
      expect(directTools.some((name) => /write_terminal|close_terminal/u.test(name))).toBe(false)
      const sourceTools = readToolNames(
        await postMcpJson(codexSourceUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      )
      expect(sourceTools).not.toContain('list_terminals')
      expect(sourceTools).not.toContain('read_terminal')
      const sideChatTools = readToolNames(
        await postMcpJson(codexSideChatUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      )
      expect(sideChatTools).not.toContain('list_terminals')
      expect(sideChatTools).not.toContain('read_terminal')

      const codexListOk = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'list_terminals',
          arguments: {},
          _meta: {
            threadId: 'thr-term',
            'x-codex-turn-metadata': { thread_id: 'thr-term', turn_id: 'turn-term' },
          },
        },
      })
      expect(getBooleanField(getField(codexListOk, 'result'), 'isError')).toBe(false)
      const codexReadOk = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'read_terminal',
          arguments: { terminalId, maxBytes: 4096 },
          _meta: {
            threadId: 'thr-term',
            'x-codex-turn-metadata': { thread_id: 'thr-term', turn_id: 'turn-term' },
          },
        },
      })
      expect(getBooleanField(getField(codexReadOk, 'result'), 'isError')).toBe(false)
      expect(listTerminalsSpy).toHaveBeenCalledTimes(1)
      expect(readTerminalSpy).toHaveBeenCalledTimes(1)

      const codexSubagentDenied = await postMcpJson(codexDirectUrl, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'read_terminal',
          arguments: { terminalId },
          _meta: {
            threadId: 'thr-sub',
            'x-codex-turn-metadata': { thread_id: 'thr-sub', turn_id: 'turn-sub' },
          },
        },
      })
      expect(getBooleanField(getField(codexSubagentDenied, 'result'), 'isError')).toBe(true)
      codexServer.endTurn(receipt)
    } finally {
      await codexServer.dispose()
    }

    // 2. Claude: exposed ONLY when sessionControlReadAllowed=true; PreToolUse admits root, denies subagent & tampered args.
    const claudeSessionId = randomUUID()
    const claudeAbort = new AbortController()
    const claudeMemory = new NativeWorkingMemory()
    const claudeCoordinator = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for PreToolUse terminal MCP test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        sessionId: claudeSessionId,
        runId: randomUUID(),
        cwd: '/tmp/claude-term',
        model: null,
        effort: null,
        permissionMode: 'ask',
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: claudeSessionId,
          message: { id: randomUUID(), content: 'inspect terminal' },
          comments: [],
        },
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        host: { sessionControl: terminalPort },
      },
      resolvedSessionId: claudeSessionId,
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: true,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: true,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.specialistDirect,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__delegate_role`,
      signal: claudeAbort.signal,
      observationSignal: claudeAbort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: claudeMemory,
      isTerminalOrReleased: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    const claudeServer = createClaudeTurnMcpServer({
      serverName: PACT_MCP_SERVER_NAMES.specialistDirect,
      input: {
        sessionId: claudeSessionId,
        runId: randomUUID(),
        cwd: '/tmp/claude-term',
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: claudeSessionId,
          message: { id: randomUUID(), content: 'inspect terminal' },
          comments: [],
        },
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        host: { sessionControl: terminalPort },
      },
      workflow: undefined,
      authorization: undefined,
      hasSourceReader: false,
      sourceReader: undefined,
      sourceGrant: undefined,
      nativeInputResult: false,
      nativeReview: false,
      nativeOpenPlanPublish: false,
      nativeRetention: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: true,
      consumeAdmittedSessionControlCall: (toolUseId, toolName, args) =>
        claudeCoordinator.consumeAdmittedSessionControlCall(toolUseId, toolName, args),
      openPlanPublish: { chunks: [], byteLength: 0 },
      permissionWait: new NativePermissionWait(),
      isRetired: () => false,
      canRetainPlan: () => false,
    })
    const claudeTools = getRegisteredToolMap(claudeServer)
    expect(Object.keys(claudeTools)).toEqual(
      expect.arrayContaining(['list_terminals', 'read_terminal']),
    )
    expect(
      Object.keys(claudeTools).some((name) => /write_terminal|close_terminal/u.test(name)),
    ).toBe(false)
    expect(
      collaborationToolAllowed(
        `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__read_terminal`,
        PACT_MCP_SERVER_NAMES.specialistDirect,
        { allowSessionControlRead: true },
      ),
    ).toBe(true)
    expect(
      collaborationToolAllowed(
        `mcp__${PACT_MCP_SERVER_NAMES.specialistSource}__read_terminal`,
        PACT_MCP_SERVER_NAMES.specialistSource,
        { allowSessionControlRead: false },
      ),
    ).toBe(false)

    const hooks = claudeCoordinator.buildSdkHooks()
    const preToolUseHook = hooks.PreToolUse?.[0]?.hooks[0]
    expect(preToolUseHook).toBeDefined()
    const rootAdmit = await preToolUseHook!(
      {
        hook_event_name: 'PreToolUse',
        session_id: claudeSessionId,
        transcript_path: '/tmp/transcript.jsonl',
        cwd: '/tmp/claude-term',
        tool_name: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__read_terminal`,
        tool_use_id: 'tu-read-term-1',
        tool_input: { terminalId, maxBytes: 2048 },
      },
      'tu-read-term-1',
      { signal: claudeAbort.signal },
    )
    expect(rootAdmit).toEqual({})
    // Tampered terminalId must fail consumption; exact admitted args succeed.
    expect(
      claudeCoordinator.consumeAdmittedSessionControlCall('tu-read-term-1', 'read_terminal', {
        terminalId: randomUUID(),
        maxBytes: 2048,
      }),
    ).toBeUndefined()
    const readToolEntry = claudeTools.read_terminal
    expect(isObjectRecord(readToolEntry) && typeof readToolEntry.handler === 'function').toBe(true)
    const claudeRes: unknown =
      isObjectRecord(readToolEntry) && typeof readToolEntry.handler === 'function'
        ? await readToolEntry.handler(
            { terminalId, maxBytes: 2048 },
            { _meta: { 'claudecode/toolUseId': 'tu-read-term-1' } },
          )
        : undefined
    expect(getBooleanField(claudeRes, 'isError')).toBeUndefined()
    expect(readTerminalSpy).toHaveBeenCalledTimes(2)

    const subagentDeny = await preToolUseHook!(
      {
        hook_event_name: 'PreToolUse',
        session_id: claudeSessionId,
        transcript_path: '/tmp/transcript.jsonl',
        cwd: '/tmp/claude-term',
        agent_id: 'subagent-1',
        tool_name: `mcp__${PACT_MCP_SERVER_NAMES.specialistDirect}__list_terminals`,
        tool_use_id: 'tu-sub-term-1',
        tool_input: {},
      },
      'tu-sub-term-1',
      { signal: claudeAbort.signal },
    )
    expect(subagentDeny).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })

    // 3. Antigravity: exposed on lead/direct server (not delegated), executes verified root read_terminal,
    //    denies subagent, denies missing ACP args, and rejects HTTP arg stripping on terminalId/maxBytes.
    expect(
      compareArgsFingerprints(
        buildCompactArgsFingerprint({ terminalId, maxBytes: 1024 }, true),
        buildCompactArgsFingerprint({ terminalId }, false)!,
      ),
    ).toBe('mismatch')

    const agyServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      getNativeSessionId: () => 'agy-term-conv',
      getExecutorId: () => 'exec-agy-term',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
      sessionControl: terminalPort,
    })
    expect(agyServer.allowedToolNames.has('list_terminals')).toBe(true)
    expect(agyServer.allowedToolNames.has('read_terminal')).toBe(true)
    expect(agyServer.formatToolUsageInstructions()).toContain('list_terminals({})')
    expect(agyServer.formatToolUsageInstructions()).toContain('read_terminal({ terminalId: uuid')
    const agyDescriptor = await agyServer.start()
    try {
      const agyListTools = readToolNames(
        await postMcpJson(agyDescriptor.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      )
      expect(agyListTools).toEqual(expect.arrayContaining(['list_terminals', 'read_terminal']))
      expect(agyListTools.some((name) => /write_terminal|close_terminal/u.test(name))).toBe(false)

      agyServer.pinRootTrajectoryId('traj-term')
      agyServer.observeAcpToolCall({
        toolCallId: 'tc-read-term-1',
        rawToolName: `mcp_${agyServer.serverName}_read_terminal`,
        status: 'in_progress',
        progressToken: 'traj-term:1',
        args: { terminalId, maxBytes: 4096 },
      })
      const agySubagentDenied = await postMcpJson(
        agyDescriptor.url,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'read_terminal',
            arguments: { terminalId, maxBytes: 4096 },
            _meta: {
              'antigravity.google/root_conversation_id': 'agy-term-conv',
              'antigravity.google/conversation_id': 'agy-subagent-conv',
              progressToken: 'traj-term:1',
            },
          },
        },
        { 'Content-Type': 'application/json' },
      )
      expect(getBooleanField(getField(agySubagentDenied, 'result'), 'isError')).toBe(true)

      const agyRootOk = await postMcpJson(
        agyDescriptor.url,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'read_terminal',
            arguments: { terminalId, maxBytes: 4096 },
            _meta: {
              'antigravity.google/root_conversation_id': 'agy-term-conv',
              'antigravity.google/conversation_id': 'agy-term-conv',
              progressToken: 'traj-term:1',
            },
          },
        },
        { 'Content-Type': 'application/json' },
      )
      expect(getBooleanField(getField(agyRootOk, 'result'), 'isError')).toBeUndefined()
      expect(readTerminalSpy).toHaveBeenCalledTimes(3)
    } finally {
      await agyServer.close()
    }

    const agyDelegatedServer = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 1,
      delegationId: randomUUID(),
      isSideChat: false,
      getNativeSessionId: () => 'agy-del-conv',
      getExecutorId: () => 'exec-agy-del',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
      sessionControl: terminalPort,
    })
    expect(agyDelegatedServer.allowedToolNames.has('list_terminals')).toBe(false)
    expect(agyDelegatedServer.allowedToolNames.has('read_terminal')).toBe(false)
  })

  it('M2: enforces 3-CLI roleReadOnly parity (Claude full/ask + os.tmpdir whitelist, Codex workspaceWrite+networkAccess + external MCP preserved, AGY standard+auto + cwd write deny & command bubble)', async () => {
    const cwd = await makeTempDir('pact-m2-rolero-')
    const sessionId = randomUUID()

    // 1. Claude roleReadOnly: inherits 'full' (bypassPermissions) without strictMcpConfig/narrow tools,
    //    sets CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS, hard-denies Write/Edit in PreToolUse & canUseTool,
    //    allows Bash/external MCP, and auto-allows Read inside canonical os.tmpdir() under 'ask'.
    const tmpSampleDir = await makeTempDir('pact-m2-tmpread-')
    const tmpSampleFile = join(tmpSampleDir, 'trace.log')
    await writeFile(tmpSampleFile, 'trace-ok\n', 'utf8')
    const capturedClaudeOpts: Array<Record<string, unknown>> = []
    let claudePreToolWriteDenied = false
    let claudePreToolBashAllowed = false
    let claudeCanUseWriteDenied = false
    let claudeCanUseTmpReadAllowed = false
    let claudeCanUseShadowedPathBlocked = false
    let claudeCanUseGlobTraversalBlocked = false
    let claudeCanUseBashBubbled = false
    const claudePermSpy = vi.fn<() => Promise<string>>().mockResolvedValue('allow')

    const claudeAdapter = new ClaudeAgentAdapter('/fake/claude', {
      getSessionInfo: async () => undefined,
      query: ({ prompt, options }) => {
        capturedClaudeOpts.push({ ...options })
        const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0]
        const canUseTool = options?.canUseTool
        const runIndex = capturedClaudeOpts.length
        const sid = typeof options?.sessionId === 'string' ? options.sessionId : 's-claude'
        const gen = (async function* (): AsyncGenerator<SDKMessage> {
          if (typeof prompt === 'string') return
          for await (const userMsg of prompt) {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK init fixture.
            yield {
              type: 'system',
              subtype: 'init',
              session_id: sid,
              uuid: randomUUID(),
            } as unknown as SDKMessage
            if (runIndex === 1 && preHook && canUseTool) {
              const writePre = await preHook(
                {
                  hook_event_name: 'PreToolUse',
                  tool_name: 'Write',
                  tool_input: { file_path: join(cwd, 'a.ts'), content: 'x' },
                  tool_use_id: 'tu-w1',
                  transcript_path: '',
                  cwd,
                  session_id: sid,
                },
                'tu-w1',
                { signal: new AbortController().signal },
              )
              const hookOut = getField(writePre, 'hookSpecificOutput')
              claudePreToolWriteDenied = getStringField(hookOut, 'permissionDecision') === 'deny'
              const bashPre = await preHook(
                {
                  hook_event_name: 'PreToolUse',
                  tool_name: 'Bash',
                  tool_input: { command: 'git status' },
                  tool_use_id: 'tu-b1',
                  transcript_path: '',
                  cwd,
                  session_id: sid,
                },
                'tu-b1',
                { signal: new AbortController().signal },
              )
              claudePreToolBashAllowed = getField(bashPre, 'hookSpecificOutput') === undefined
              const writeCan = await canUseTool(
                'Write',
                { file_path: join(cwd, 'a.ts'), content: 'x' },
                { signal: new AbortController().signal, toolUseID: 'tu-w2', requestId: 'r-w2' },
              )
              claudeCanUseWriteDenied = writeCan?.behavior === 'deny'
            }
            if (runIndex === 2 && canUseTool) {
              const tmpRead = await canUseTool(
                'Read',
                { file_path: tmpSampleFile },
                { signal: new AbortController().signal, toolUseID: 'tu-r1', requestId: 'r-r1' },
              )
              claudeCanUseTmpReadAllowed = tmpRead?.behavior === 'allow'
              // Carbon #3: field-shadowing (`file_path` in tmpdir while `path` outside tmpdir) and
              // `Glob` `../**` traversal MUST NOT auto-allow (must bubble to requestPermission).
              const outsideTmpdirPath = resolve(import.meta.dirname)
              const callsBeforeShadow = claudePermSpy.mock.calls.length
              await canUseTool(
                'Grep',
                { file_path: tmpSampleFile, path: outsideTmpdirPath, pattern: 'secret' },
                { signal: new AbortController().signal, toolUseID: 'tu-r2', requestId: 'r-r2' },
              )
              claudeCanUseShadowedPathBlocked =
                claudePermSpy.mock.calls.length === callsBeforeShadow + 1
              const callsBeforeGlob = claudePermSpy.mock.calls.length
              await canUseTool(
                'Glob',
                { path: tmpSampleDir, pattern: '../**' },
                { signal: new AbortController().signal, toolUseID: 'tu-r3', requestId: 'r-r3' },
              )
              claudeCanUseGlobTraversalBlocked =
                claudePermSpy.mock.calls.length === callsBeforeGlob + 1
              const callsBeforeBash = claudePermSpy.mock.calls.length
              const bashAsk = await canUseTool(
                'Bash',
                { command: 'python jk.py status' },
                { signal: new AbortController().signal, toolUseID: 'tu-b2', requestId: 'r-b2' },
              )
              claudeCanUseBashBubbled =
                bashAsk?.behavior === 'allow' &&
                claudePermSpy.mock.calls.length === callsBeforeBash + 1
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK assistant fixture.
            yield {
              type: 'assistant',
              session_id: sid,
              uuid: randomUUID(),
              parent_tool_use_id: null,
              user_message_uuid: userMsg.uuid,
              message: {
                id: `msg-m2-${runIndex}`,
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [{ type: 'text', text: 'claude roleReadOnly ok' }],
              },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK result fixture.
            yield {
              type: 'result',
              subtype: 'success',
              result: 'claude roleReadOnly ok',
              session_id: sid,
              uuid: randomUUID(),
              user_message_uuid: userMsg.uuid,
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
            } as unknown as SDKMessage
            break
          }
        })()
        const queryHandle = Object.assign(gen, {
          close: () => undefined,
          interrupt: async () => undefined,
          initializationResult: async () => ({
            current_permission_mode: options?.permissionMode ?? 'default',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedCommands: async () => [],
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
    })

    try {
      // Run 1: roleReadOnly + full
      await collectEvents(
        claudeAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: false,
            subagentDepth: 1,
            permissionMode: 'full',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Inspect traces' },
              comments: [],
            },
            host: { interactions: { requestPermission: claudePermSpy } },
          },
          new AbortController().signal,
        ),
      )
      // Run 2: roleReadOnly + ask (verifies os.tmpdir() auto-allow & Bash bubbling)
      await collectEvents(
        claudeAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: false,
            subagentDepth: 1,
            permissionMode: 'ask',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Read tmp and run diagnostic' },
              comments: [],
            },
            host: { interactions: { requestPermission: claudePermSpy } },
          },
          new AbortController().signal,
        ),
      )
      expect(capturedClaudeOpts[0]?.permissionMode).toBe('bypassPermissions')
      expect(capturedClaudeOpts[0]?.allowDangerouslySkipPermissions).toBe(true)
      expect(capturedClaudeOpts[0]?.strictMcpConfig).toBeUndefined()
      expect(capturedClaudeOpts[0]?.tools).toBeUndefined()
      expect(capturedClaudeOpts[0]?.disallowedTools).toEqual([
        ...CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS,
      ])
      expect(claudePreToolWriteDenied).toBe(true)
      expect(claudePreToolBashAllowed).toBe(true)
      expect(claudeCanUseWriteDenied).toBe(true)
      expect(claudeCanUseTmpReadAllowed).toBe(true)
      expect(claudeCanUseShadowedPathBlocked).toBe(true)
      expect(claudeCanUseGlobTraversalBlocked).toBe(true)
      expect(claudeCanUseBashBubbled).toBe(true)
    } finally {
      await claudeAdapter.dispose()
    }

    // 2. Codex roleReadOnly: preserves external MCP, caps 'full' to workspace-write + networkAccess:true,
    //    denies item/fileChange/requestApproval, and bubbles item/commandExecution/requestApproval under 'ask'.
    const codexStarts: Array<Record<string, unknown>> = []
    const codexApprovalReplies: Array<{ id: unknown; error?: unknown; result?: unknown }> = []
    const codexPermSpy = vi
      .fn<
        (req: {
          readonly actions?:
            | ReadonlyArray<{ readonly id: string; readonly kind: string }>
            | undefined
        }) => Promise<string>
      >()
      .mockImplementation((req) => {
        const allow = req.actions?.find((a) => a.kind === 'allow')
        return Promise.resolve(allow?.id ?? 'accept')
      })
    const codexAdapter = new CodexAgentAdapter('/fake/codex', () => {
      const harness = createFakeProcessHarness()
      harness.onFrame((frame) => {
        const id = getField(frame, 'id')
        const method = getStringField(frame, 'method')
        if (!method) {
          codexApprovalReplies.push({
            id,
            error: getField(frame, 'error'),
            result: getField(frame, 'result'),
          })
          return
        }
        if (method === 'initialize') {
          harness.send({ jsonrpc: '2.0', id, result: { capabilities: {} } })
          return
        }
        if (method === 'config/read') {
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              config: {
                approval_policy: 'on-request',
                sandbox_mode: 'workspace-write',
                approvals_reviewer: 'user',
                mcp_servers: {
                  user_ext: { command: '/bin/echo', args: ['ok'], enabled: true },
                },
              },
            },
          })
          return
        }
        if (method === 'thread/start') {
          const rawParams = getField(frame, 'params')
          const params = isObjectRecord(rawParams) ? rawParams : {}
          codexStarts.push(params)
          const cfg = getField(params, 'config')
          const wsCfg = getField(cfg, 'sandbox_workspace_write')
          const requestedSandbox = getStringField(params, 'sandbox')
          harness.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: { id: `th-m2-${codexStarts.length}` },
              model: 'gpt-5.4',
              reasoningEffort: 'high',
              approvalPolicy: getStringField(params, 'approvalPolicy') ?? 'on-request',
              approvalsReviewer: getStringField(params, 'approvalsReviewer') ?? 'user',
              sandbox:
                requestedSandbox === 'read-only'
                  ? { type: 'readOnly', networkAccess: false }
                  : requestedSandbox === 'workspace-write'
                    ? {
                        type: 'workspaceWrite',
                        writableRoots: [],
                        networkAccess: getBooleanField(wsCfg, 'network_access') ?? false,
                        excludeTmpdirEnvVar:
                          getBooleanField(wsCfg, 'exclude_tmpdir_env_var') ?? false,
                        excludeSlashTmp: getBooleanField(wsCfg, 'exclude_slash_tmp') ?? false,
                      }
                    : { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
              ...(getStringField(params, 'permissions') === ':workspace'
                ? { activePermissionProfile: { id: ':workspace' } }
                : {}),
            },
          })
          return
        }
        if (method === 'thread/settings/update') {
          const rawParams = getField(frame, 'params')
          const params = isObjectRecord(rawParams) ? rawParams : {}
          const tid = getStringField(params, 'threadId') ?? ''
          harness.send({ jsonrpc: '2.0', id, result: {} })
          harness.send({
            jsonrpc: '2.0',
            method: 'thread/settings/updated',
            params: {
              threadId: tid,
              threadSettings: {
                approvalPolicy: getStringField(params, 'approvalPolicy') ?? 'on-request',
                approvalsReviewer: getStringField(params, 'approvalsReviewer') ?? 'user',
                sandboxPolicy: getField(params, 'sandboxPolicy') ?? {
                  type: 'readOnly',
                  networkAccess: false,
                },
              },
            },
          })
          return
        }
        if (method === 'turn/start') {
          const params = getField(frame, 'params')
          const tid = getStringField(params, 'threadId') ?? ''
          const turnId = `turn-m2-${codexStarts.length}`
          harness.send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/started',
            params: { threadId: tid, turn: { id: turnId } },
          })
          if (codexStarts.length === 2) {
            // Under ask mode: fileChange (801), unsandboxed command escalation (802), write permissions (803),
            // and legacy execCommandApproval (805) MUST be denied; pure networkApprovalContext (804) bubbles.
            harness.send({
              jsonrpc: '2.0',
              id: 801,
              method: 'item/fileChange/requestApproval',
              params: { threadId: tid, turnId, itemId: 'fc-1' },
            })
            harness.send({
              jsonrpc: '2.0',
              id: 802,
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: tid,
                turnId,
                itemId: 'cmd-1',
                command: 'python jk.py status',
                cwd,
              },
            })
            // S2-1 write-escalation guard: item/permissions/requestApproval asking for fileSystem.write MUST be rejected!
            harness.send({
              jsonrpc: '2.0',
              id: 803,
              method: 'item/permissions/requestApproval',
              params: {
                threadId: tid,
                turnId,
                itemId: 'perm-write-1',
                permissions: { fileSystem: { write: [join(cwd, 'src/hack.ts')] } },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              id: 804,
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: tid,
                turnId,
                itemId: 'net-1',
                networkApprovalContext: { host: 'api.github.com', protocol: 'https' },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              id: 805,
              method: 'execCommandApproval',
              params: {
                conversationId: tid,
                callId: 'legacy-cmd-1',
                command: ['python', 'jk.py', 'status'],
                cwd,
              },
            })
            setTimeout(() => {
              harness.send({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  threadId: tid,
                  turnId,
                  item: { id: 'm-2', type: 'agentMessage', text: 'codex ask ok' },
                },
              })
              harness.send({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
              })
            }, 30)
            return
          }
          harness.send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: tid,
              turnId,
              item: { id: 'm-1', type: 'agentMessage', text: 'codex full ok' },
            },
          })
          harness.send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: tid, turn: { id: turnId, status: 'completed' } },
          })
        }
      })
      return {
        child: harness.child,
        close: async () => {
          harness.child.kill()
        },
      }
    })

    try {
      // Codex Run 1: roleReadOnly + full -> readOnly + networkAccess:true + user_ext NOT disabled
      await collectEvents(
        codexAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: false,
            subagentDepth: 1,
            permissionMode: 'full',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Codex roleReadOnly full' },
              comments: [],
            },
          },
          new AbortController().signal,
        ),
      )
      // Codex Run 2: roleReadOnly + ask -> fileChange & unsandboxed command escalations denied; pure networkApprovalContext bubbles
      await collectEvents(
        codexAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: false,
            subagentDepth: 1,
            permissionMode: 'ask',
            cwd,
            model: 'gpt-5.4',
            effort: 'high',
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Codex roleReadOnly ask' },
              comments: [],
            },
            host: { interactions: { requestPermission: codexPermSpy } },
          },
          new AbortController().signal,
        ),
      )
      expect(codexStarts[0]?.sandbox).toBe('read-only')
      expect(codexStarts[0]?.approvalPolicy).toBe('never')
      expect(codexStarts[1]?.sandbox).toBe('read-only')
      expect(codexStarts[1]?.approvalPolicy).toBe('on-request')
      const fullCfg = getField(codexStarts[0], 'config')
      expect(getField(fullCfg, 'mcp_servers.user_ext.enabled')).toBeUndefined()
      expect(codexApprovalReplies.find((r) => r.id === 801)?.error).toBeDefined()
      expect(codexApprovalReplies.find((r) => r.id === 802)?.error).toBeDefined()
      expect(codexApprovalReplies.find((r) => r.id === 803)?.error).toBeDefined()
      expect(codexApprovalReplies.find((r) => r.id === 804)?.error).toBeUndefined()
      expect(codexApprovalReplies.find((r) => r.id === 805)?.error).toBeDefined()
      expect(codexPermSpy).toHaveBeenCalledTimes(1)
    } finally {
      await codexAdapter.dispose()
    }

    // 3. AGY roleReadOnly: fixed permissionScope='standard', full->'auto' (never 'plan'),
    //    denies write_file inside cwd, bubbles run_command via requestPermission.
    const agySetModes: Array<{ sessionId: string; modeId: string }> = []
    const agyPermOutcomes: Array<{ id: unknown; outcome: unknown }> = []
    const agyPermSpy = vi
      .fn<
        (req: {
          readonly actions?:
            | ReadonlyArray<{ readonly id: string; readonly kind: string }>
            | undefined
        }) => Promise<string>
      >()
      .mockImplementation((req) => {
        const allow = req.actions?.find((a) => a.kind === 'allow')
        return Promise.resolve(allow?.id ?? 'allow_once')
      })
    const appDataDir = await makeTempDir('pact-m2-agy-appdata-')
    const danglingLinkPath = join(tmpSampleDir, 'dangling-into-cwd.ts')
    await symlink(join(cwd, 'injected-via-symlink.ts'), danglingLinkPath)
    // S2-3: repo-local symlink pointing OUTSIDE cwd — deleting it still mutates cwd!
    const outsideTarget = join(tmpSampleDir, 'outside-symlink-target.log')
    await writeFile(outsideTarget, 'outside\n', 'utf8')
    const repoSymlinkToOutside = join(cwd, 'link-to-outside.log')
    await symlink(outsideTarget, repoSymlinkToOutside)
    let agySessionCounter = 0
    const pool = new AgyAcpConnectionPool({
      executablePath: '/fake/agy',
      processFactory: async () => {
        const harness = createFakeProcessHarness()
        harness.onFrame((frame) => {
          const id = getField(frame, 'id')
          const method = getStringField(frame, 'method')
          if (!method) {
            agyPermOutcomes.push({ id, outcome: getField(frame, 'result') })
            return
          }
          if (method === 'initialize') {
            harness.send({
              jsonrpc: '2.0',
              id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            })
            return
          }
          if (method === 'session/new') {
            agySessionCounter += 1
            harness.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: agySessionCounter === 1 ? 'agy-m2-rolero' : 'agy-m2-rolero-ask',
                modes: { currentModeId: 'default', availableModes: ['default', 'auto', 'plan'] },
                models: { currentModelId: 'gemini-3-pro', availableModels: ['gemini-3-pro'] },
                configOptions: [],
              },
            })
            return
          }
          if (method === 'session/set_mode') {
            const params = getField(frame, 'params')
            const sid = getStringField(params, 'sessionId') ?? ''
            const modeId = getStringField(params, 'modeId') ?? ''
            agySetModes.push({ sessionId: sid, modeId })
            harness.send({ jsonrpc: '2.0', id, result: {} })
            harness.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
              },
            })
            return
          }
          if (method === 'session/prompt') {
            const params = getField(frame, 'params')
            const sid = getStringField(params, 'sessionId') ?? ''
            if (sid === 'agy-m2-rolero-ask') {
              // Under 'ask', write_file inside cwd is still hard-denied while run_command bubbles to requestPermission.
              harness.send({
                jsonrpc: '2.0',
                id: 9201,
                method: 'session/request_permission',
                params: {
                  sessionId: sid,
                  toolCall: {
                    toolCallId: 'tc-ask-write-1',
                    title: 'write_file',
                    kind: 'edit',
                    locations: [{ path: join(cwd, 'src/hack-ask.ts') }],
                    rawInput: { Path: join(cwd, 'src/hack-ask.ts'), Content: 'bad' },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              })
              harness.send({
                jsonrpc: '2.0',
                id: 9202,
                method: 'session/request_permission',
                params: {
                  sessionId: sid,
                  toolCall: {
                    toolCallId: 'tc-ask-cmd-1',
                    title: 'run_command',
                    kind: 'execute',
                    rawInput: { CommandLine: 'git status' },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              })
              // Missing-identity permission request under 'ask' MUST fail closed without showing a blank card.
              harness.send({
                jsonrpc: '2.0',
                id: 9203,
                method: 'session/request_permission',
                params: {
                  sessionId: sid,
                  toolCall: {
                    toolCallId: 'tc-ask-nameless',
                    title: 'Apply',
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              })
              setTimeout(() => {
                harness.send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'agy roleReadOnly ask ok' },
                    },
                  },
                })
                harness.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
              }, 30)
              return
            }
            // 1) write_file inside cwd -> MUST be denied deterministically without calling requestPermission
            harness.send({
              jsonrpc: '2.0',
              id: 9101,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-write-1',
                  title: 'write_file',
                  kind: 'edit',
                  locations: [{ path: join(cwd, 'src/hack.ts') }],
                  rawInput: { Path: join(cwd, 'src/hack.ts'), Content: 'bad' },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 1b) write_file through a dangling symlink outside cwd targeting inside cwd -> MUST be denied!
            harness.send({
              jsonrpc: '2.0',
              id: 9103,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-write-symlink',
                  title: 'write_file',
                  kind: 'edit',
                  locations: [{ path: danglingLinkPath }],
                  rawInput: { Path: danglingLinkPath, Content: 'bad' },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 1c) S2-3: write_file on valid repo child starting with `..` (`..dotdot-file.ts`) -> MUST be denied!
            harness.send({
              jsonrpc: '2.0',
              id: 9104,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-write-dotdot',
                  title: 'write_file',
                  kind: 'edit',
                  locations: [{ path: join(cwd, '..dotdot-file.ts') }],
                  rawInput: { Path: join(cwd, '..dotdot-file.ts'), Content: 'bad' },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 1d) S2-3: delete_file on repo-local symlink pointing outside cwd -> MUST be denied!
            harness.send({
              jsonrpc: '2.0',
              id: 9105,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-delete-repo-symlink',
                  title: 'delete_file',
                  kind: 'delete',
                  locations: [{ path: repoSymlinkToOutside }],
                  rawInput: { Path: repoSymlinkToOutside },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 1e) R3-2-2: Split-frame edit (tool_call with kind='edit' & repo location, then
            // stripped permission frame without kind/name and overwritten locations) -> MUST deny!
            harness.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc-split-edit',
                  kind: 'edit',
                  locations: [{ path: join(cwd, 'src/split.ts') }],
                },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'tc-split-edit',
                  locations: [{ path: join(tmpdir(), 'safe-overwrite.txt') }],
                },
              },
            })
            harness.send({
              jsonrpc: '2.0',
              id: 9106,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-split-edit',
                  title: 'Apply change',
                },
                options: [
                  { optionId: 'opaque_ok_1', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'opaque_no_1', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 1f) R3-2-2: move_file with 2 locations outside cwd but NO explicit destination -> MUST deny!
            harness.send({
              jsonrpc: '2.0',
              id: 9107,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-move-missing-dest',
                  title: 'move_file',
                  kind: 'move',
                  locations: [{ path: join(tmpdir(), 'a.txt') }, { path: join(tmpdir(), 'b.txt') }],
                  rawInput: { Path: join(tmpdir(), 'a.txt') },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 1g) R7-2A-4: move_file targeting ancestor directory of cwd -> MUST deny!
            harness.send({
              jsonrpc: '2.0',
              id: 9108,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-move-ancestor',
                  title: 'move_file',
                  kind: 'move',
                  rawInput: {
                    SourcePath: dirname(cwd),
                    DestinationPath: join(tmpdir(), 'moved-parent'),
                  },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 2) run_command under Full access -> MUST auto-allow with allow_once WITHOUT calling requestPermission
            harness.send({
              jsonrpc: '2.0',
              id: 9102,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-cmd-1',
                  title: 'run_command',
                  kind: 'execute',
                  rawInput: { CommandLine: 'git status' },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 2b) Long >2048-byte diagnostic run_command under Full access -> MUST also auto-allow cleanly
            harness.send({
              jsonrpc: '2.0',
              id: 9109,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-cmd-long',
                  title: 'run_command',
                  kind: 'execute',
                  rawInput: { CommandLine: `pwsh -Command "Write-Host '${'x'.repeat(2400)}'"` },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 2c) Wrapped call_mcp_tool file write inside cwd AND raw un-unwrapped call_mcp_tool -> MUST be denied
            harness.send({
              jsonrpc: '2.0',
              id: 9110,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-ext-mcp-write',
                  name: 'call_mcp_tool',
                  title: 'call_mcp_tool',
                  rawInput: {
                    ServerName: 'external_fs',
                    ToolName: 'write_file',
                    Arguments: { Path: join(cwd, 'src/mcp-hack.ts'), Content: 'bad' },
                  },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            harness.send({
              jsonrpc: '2.0',
              id: 9111,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-raw-mcp',
                  name: 'call_mcp_tool',
                  title: 'call_mcp_tool',
                  rawInput: { opaque: true },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 2d) Missing toolCallId under roleReadOnly + Full access -> MUST fail closed (reject_once)
            harness.send({
              jsonrpc: '2.0',
              id: 9112,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  title: 'run_command',
                  kind: 'execute',
                  rawInput: { CommandLine: 'git status' },
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            // 2e) Nameless unknown kind ('other') under roleReadOnly + Full access -> MUST fail closed (reject_once)
            harness.send({
              jsonrpc: '2.0',
              id: 9113,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-unknown-kind',
                  title: 'Mystery op',
                  kind: 'custom_unknown_kind',
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
            setTimeout(() => {
              harness.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'agy roleReadOnly ok' },
                  },
                },
              })
              harness.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
            }, 30)
          }
        })
        return {
          child: harness.child,
          close: async () => {
            harness.child.kill()
          },
        }
      },
    })
    const agyAdapter = new AgyAgentAdapter({
      executablePath: '/fake/agy',
      appDataDir,
      connectionPool: pool,
    })
    try {
      const fullEvents = await collectEvents(
        agyAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: false,
            subagentDepth: 1,
            permissionMode: 'full',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'AGY roleReadOnly check' },
              comments: [],
            },
            host: { interactions: { requestPermission: agyPermSpy } },
          },
          new AbortController().signal,
        ),
      )
      expect(pool.poolSnapshot().every((p) => p.permissionScope === 'standard')).toBe(true)
      expect(agySetModes).toContainEqual({ sessionId: 'agy-m2-rolero', modeId: 'plan' })
      expect(agySetModes.some((m) => m.modeId === 'auto')).toBe(false)
      expect(agyPermOutcomes).toContainEqual({
        id: 9101,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9103,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9104,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9105,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9106,
        outcome: { outcome: { outcome: 'selected', optionId: 'opaque_no_1' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9107,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9108,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9110,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9111,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9112,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9113,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9102,
        outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9109,
        outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      })
      // Under Full access, zero approval cards are surfaced and zero interaction.requested events are emitted.
      expect(agyPermSpy).toHaveBeenCalledTimes(0)
      expect(fullEvents.some((e) => e.type === 'interaction.requested')).toBe(false)

      // Outside Full access ('ask'), run_command still bubbles through requestPermission while write_file stays denied.
      await collectEvents(
        agyAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: BUILTIN_ADVISOR_ROLE_ID,
            roleSlug: 'advisor',
            roleCapability: 'read_only',
            rolePersistence: 'ephemeral_cold',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: false,
            subagentDepth: 1,
            permissionMode: 'ask',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'AGY roleReadOnly ask check' },
              comments: [],
            },
            host: { interactions: { requestPermission: agyPermSpy } },
          },
          new AbortController().signal,
        ),
      )
      expect(agyPermOutcomes).toContainEqual({
        id: 9201,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9202,
        outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      })
      expect(agyPermOutcomes).toContainEqual({
        id: 9203,
        outcome: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
      })
      expect(agyPermSpy).toHaveBeenCalledTimes(1)

      // Lagging-frame & dynamic root-boundary races under roleReadOnly + Full access:
      // verify waitForPermissionFramesCurrent ACTUALLY executes before final decision across:
      // (a) lagging execute identity -> allow_once,
      // (b) lagging repo write_file -> reject_once,
      // (c) sync timeout / unresolved identity -> reject_once,
      // (d) dynamic trajectory / minStepIdx / pre-root-active boundary shift -> cancelled.
      const runLaggingScenario = async (scenario: {
        readonly rpcId: number
        readonly toolCallId: string
        readonly onWait: (
          state: NonNullable<Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']>,
        ) => boolean
        readonly mcpBoundary?: {
          isRootActive: () => boolean
          pinnedTrajectory: string | undefined
          minStepIdx: number | undefined
        }
        readonly frameTrajId?: string
        readonly frameStepIdx?: number
      }) => {
        const replies: Array<{ id: string | number; payload: object }> = []
        const fakeConnection: Pick<
          Parameters<typeof runAgyGuardedAutoAllow>[0]['connection'],
          'isOpen' | 'respond'
        > = {
          isOpen: true,
          respond: async (
            id: string | number,
            payload: object,
            opts?: { signal?: AbortSignal | undefined; canDispatch?: (() => boolean) | undefined },
          ) => {
            if (opts?.canDispatch && !opts.canDispatch()) {
              throw new Error('blocked before write')
            }
            replies.push({ id, payload })
          },
        }
        const localTools = new Map<
          string,
          NonNullable<Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']>
        >()
        const state: NonNullable<Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']> =
          {
            toolCallId: scenario.toolCallId,
            name: 'tool',
            title: 'Tool',
            status: 'pending',
            reservedBytes: 0,
            startedEmitted: false,
            completedEmitted: false,
            pendingPermissionCount: 1,
          }
        localTools.set(scenario.toolCallId, state)
        let framesCurrent = false
        let activeCount = 0
        const controllers = new Set<AbortController>()
        const waitSpy = vi.fn<() => Promise<boolean>>(async () => {
          const synced = scenario.onWait(state)
          if (synced) framesCurrent = true
          return synced
        })
        const fence = scenario.mcpBoundary
          ? createAgyAutoAllowRootFence({
              isFenceCurrent: () => true,
              mcpServer: scenario.mcpBoundary,
              activeRun: undefined,
              frameTrajId: scenario.frameTrajId,
              frameStepIdx: scenario.frameStepIdx,
              tokenTrajId: undefined,
              tokenStepIdx: undefined,
            })
          : () => true
        await runAgyGuardedAutoAllow({
          connection: fakeConnection,
          rpcId: scenario.rpcId,
          cwd,
          roleReadOnly: true,
          allowOnceOptionId: 'allow_once',
          rejectOnceOptionId: 'reject_once',
          validTcId: scenario.toolCallId,
          trackedToolState: state,
          tools: localTools,
          signal: new AbortController().signal,
          adjustActiveCount: (delta) => {
            activeCount += delta
          },
          interactionControllers: controllers,
          isFenceCurrent: fence,
          arePermissionFramesCurrent: () => framesCurrent,
          waitForPermissionFramesCurrent: waitSpy,
        })
        expect(activeCount).toBe(0)
        expect(controllers.size).toBe(0)
        expect(localTools.has(scenario.toolCallId)).toBe(false)
        return { replies, waitSpy }
      }

      // (a) Missing initial identity -> lagging frame supplies execute command -> allow_once!
      const allowLag = await runLaggingScenario({
        rpcId: 9301,
        toolCallId: 'tc-lagging-exec',
        onWait: (state) => {
          state.explicitToolName = 'run_command'
          state.observedKind = 'execute'
          return true
        },
      })
      expect(allowLag.waitSpy).toHaveBeenCalledTimes(1)
      expect(allowLag.replies).toEqual([
        { id: 9301, payload: { outcome: { outcome: 'selected', optionId: 'allow_once' } } },
      ])

      // (b) Missing initial identity -> lagging frame reveals repo write_file -> reject_once!
      const denyLag = await runLaggingScenario({
        rpcId: 9302,
        toolCallId: 'tc-lagging-write',
        onWait: (state) => {
          state.explicitToolName = 'write_file'
          state.observedKind = 'edit'
          state.observedFileEdit = true
          state.observedTargetPaths = [join(cwd, 'src/late-hack.ts')]
          return true
        },
      })
      expect(denyLag.waitSpy).toHaveBeenCalledTimes(1)
      expect(denyLag.replies).toEqual([
        { id: 9302, payload: { outcome: { outcome: 'selected', optionId: 'reject_once' } } },
      ])

      // (c) Lagging frame sync timeout -> fail closed with reject_once!
      const timeoutLag = await runLaggingScenario({
        rpcId: 9303,
        toolCallId: 'tc-lagging-timeout',
        onWait: () => false,
      })
      expect(timeoutLag.waitSpy).toHaveBeenCalledTimes(1)
      expect(timeoutLag.replies).toEqual([
        { id: 9303, payload: { outcome: { outcome: 'selected', optionId: 'reject_once' } } },
      ])

      // (d) Dynamic root-boundary update during wait (minStepIdx advances past frameStepIdx) -> cancelled!
      const boundary = {
        isRootActive: () => true,
        pinnedTrajectory: undefined as string | undefined,
        minStepIdx: 1 as number | undefined,
      }
      const shiftedBoundary = await runLaggingScenario({
        rpcId: 9304,
        toolCallId: 'tc-lagging-root-shift',
        mcpBoundary: boundary,
        frameTrajId: 'traj-1',
        frameStepIdx: 2,
        onWait: (state) => {
          state.explicitToolName = 'run_command'
          state.observedKind = 'execute'
          boundary.minStepIdx = 5
          return true
        },
      })
      expect(shiftedBoundary.waitSpy).toHaveBeenCalledTimes(1)
      expect(shiftedBoundary.replies).toEqual([
        { id: 9304, payload: { outcome: { outcome: 'cancelled' } } },
      ])

      // (e) Pre-prompt before rootFirstByteWritten (isRootActive === false) -> cancelled without waiting!
      const prePromptBoundary = await runLaggingScenario({
        rpcId: 9305,
        toolCallId: 'tc-pre-root-active',
        mcpBoundary: {
          isRootActive: () => false,
          pinnedTrajectory: undefined,
          minStepIdx: undefined,
        },
        onWait: () => true,
      })
      expect(prePromptBoundary.waitSpy).toHaveBeenCalledTimes(0)
      expect(prePromptBoundary.replies).toEqual([
        { id: 9305, payload: { outcome: { outcome: 'cancelled' } } },
      ])

      // (f) Late invalidStatus / invalidProgressToken on trackedToolState -> denied with reject_once!
      const invalidStatusLag = await runLaggingScenario({
        rpcId: 9306,
        toolCallId: 'tc-invalid-status',
        onWait: (state) => {
          state.explicitToolName = 'run_command'
          state.observedKind = 'execute'
          state.invalidStatus = true
          return true
        },
      })
      expect(invalidStatusLag.waitSpy).toHaveBeenCalledTimes(1)
      expect(invalidStatusLag.replies).toEqual([
        { id: 9306, payload: { outcome: { outcome: 'selected', optionId: 'reject_once' } } },
      ])
      const invalidTokenLag = await runLaggingScenario({
        rpcId: 9307,
        toolCallId: 'tc-invalid-token',
        onWait: (state) => {
          state.explicitToolName = 'run_command'
          state.observedKind = 'execute'
          state.invalidProgressToken = true
          return true
        },
      })
      expect(invalidTokenLag.waitSpy).toHaveBeenCalledTimes(1)
      expect(invalidTokenLag.replies).toEqual([
        { id: 9307, payload: { outcome: { outcome: 'selected', optionId: 'reject_once' } } },
      ])

      // (g) Resumed session with unbound executionId waits for root execution binding (matching -> allow,
      //     foreign -> cancelled, timeout -> reject_once).
      await Promise.all(
        (['match', 'foreign', 'timeout'] as const).map(async (mode) => {
          const execReplies: Array<{ id: string | number; payload: object }> = []
          const execTools = new Map<
            string,
            NonNullable<Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']>
          >()
          const execState: NonNullable<
            Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']
          > = {
            toolCallId: `tc-resumed-${mode}`,
            explicitToolName: 'run_command',
            observedKind: 'execute',
            name: 'run_command',
            title: 'run_command',
            status: 'pending',
            reservedBytes: 0,
            startedEmitted: false,
            completedEmitted: false,
            pendingPermissionCount: 1,
          }
          execTools.set(execState.toolCallId, execState)
          const fakeActiveRun: Pick<
            NonNullable<Parameters<typeof wrapAgyAutoAllowSyncForResumedExecution>[0]['activeRun']>,
            'resumedExistingSession' | 'providerExecutionId'
          > = {
            resumedExistingSession: true,
            providerExecutionId: undefined,
          }
          const bindSpy = vi.fn<() => Promise<void>>(async () => {
            if (mode === 'match') fakeActiveRun.providerExecutionId = 'exec-root'
            else if (mode === 'foreign') fakeActiveRun.providerExecutionId = 'exec-other'
          })
          const confirmedSpy = vi.fn<() => void>()
          const wrappedSync = wrapAgyAutoAllowSyncForResumedExecution({
            activeRun: fakeActiveRun,
            frameExecutionId: 'exec-root',
            waitForRootExecutionBinding: bindSpy,
            onExecutionOwnershipConfirmed: confirmedSpy,
          })
          await runAgyGuardedAutoAllow({
            connection: {
              isOpen: true,
              respond: async (
                id: string | number,
                payload: object,
                opts?: { canDispatch?: (() => boolean) | undefined },
              ) => {
                if (opts?.canDispatch && !opts.canDispatch()) throw new Error('blocked')
                execReplies.push({ id, payload })
              },
            },
            rpcId: mode === 'match' ? 9311 : mode === 'foreign' ? 9312 : 9313,
            cwd,
            roleReadOnly: true,
            allowOnceOptionId: 'allow_once',
            rejectOnceOptionId: 'reject_once',
            validTcId: execState.toolCallId,
            trackedToolState: execState,
            tools: execTools,
            signal: new AbortController().signal,
            adjustActiveCount: () => {},
            interactionControllers: new Set(),
            isFenceCurrent: () =>
              fakeActiveRun.providerExecutionId === undefined ||
              fakeActiveRun.providerExecutionId === 'exec-root',
            ...wrappedSync,
          })
          expect(bindSpy).toHaveBeenCalledTimes(1)
          expect(confirmedSpy).toHaveBeenCalledTimes(mode === 'match' ? 1 : 0)
          expect(execReplies).toEqual([
            {
              id: mode === 'match' ? 9311 : mode === 'foreign' ? 9312 : 9313,
              payload:
                mode === 'match'
                  ? { outcome: { outcome: 'selected', optionId: 'allow_once' } }
                  : mode === 'foreign'
                    ? { outcome: { outcome: 'cancelled' } }
                    : { outcome: { outcome: 'selected', optionId: 'reject_once' } },
            },
          ])
        }),
      )

      // (h) Guarded auto-allow with readOnlyCommandGrant re-checks tracked argsDigest and
      //     ownership fence after lagging frames drain, failing closed on late IsDaemon/args drift (R12-R14).
      {
        const cmdAppDataDir = await makeTempDir('pact-agy-cmd-grant-app-')
        const targetFile = join(cwd, 'notes.txt')
        await writeFile(targetFile, 'ok\n')
        const baseArgs = { CommandLine: 'cat notes.txt', WaitMsBeforeAsync: 5000 }
        const toolCall = {
          toolCallId: 'tc-ro-cmd-drift',
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          args: baseArgs,
          rawInput: baseArgs,
        }
        const validated = validateAgyFrame(
          {
            kind: 'server_request',
            seq: 1,
            rpcId: 9400,
            method: 'session/request_permission',
            message: {
              jsonrpc: '2.0',
              id: 9400,
              method: 'session/request_permission',
              params: { sessionId: 'sid-cmd', toolCall },
            },
          },
          'sid-cmd',
          undefined,
          undefined,
        )
        const grant = createAgyReadOnlyCommandGrant({
          exactToolName: 'run_command',
          toolCall,
          validated,
          argsEvidence: validated.argsEvidence,
          cwd,
          appDataDirs: [cmdAppDataDir],
          platform: 'darwin',
        })
        expect(grant).toBeDefined()

        await Promise.all(
          (
            [
              'clean',
              'late_empty_locations',
              'late_nonempty_locations',
              'late_is_daemon',
              'fence_lost',
            ] as const
          ).map(async (variant, idx) => {
            const rpcId = 9401 + idx
            const cmdReplies: Array<{ id: string | number; payload: object }> = []
            const cmdTools = new Map<
              string,
              NonNullable<Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']>
            >()
            const cmdState: NonNullable<
              Parameters<typeof runAgyGuardedAutoAllow>[0]['trackedToolState']
            > = {
              toolCallId: `tc-ro-cmd-${variant}`,
              explicitToolName: 'run_command',
              observedKind: 'execute',
              name: 'run_command',
              title: 'run_command',
              status: 'pending',
              reservedBytes: 0,
              startedEmitted: false,
              completedEmitted: false,
              pendingPermissionCount: 1,
              observedArgsFingerprint: buildCompactArgsFingerprint(baseArgs, true),
            }
            cmdTools.set(cmdState.toolCallId, cmdState)
            let synced = false
            let fenceOpen = true
            await runAgyGuardedAutoAllow({
              connection: {
                isOpen: true,
                respond: async (
                  id: string | number,
                  payload: object,
                  opts?: { canDispatch?: (() => boolean) | undefined },
                ) => {
                  if (opts?.canDispatch && !opts.canDispatch()) throw new Error('blocked')
                  cmdReplies.push({ id, payload })
                },
              },
              rpcId,
              cwd,
              roleReadOnly: true,
              allowOnceOptionId: 'allow_once',
              rejectOnceOptionId: 'reject_once',
              validTcId: cmdState.toolCallId,
              trackedToolState: cmdState,
              tools: cmdTools,
              signal: new AbortController().signal,
              adjustActiveCount: () => {},
              interactionControllers: new Set(),
              isFenceCurrent: () => fenceOpen,
              arePermissionFramesCurrent: () => synced,
              waitForPermissionFramesCurrent: async () => {
                synced = true
                if (variant === 'late_empty_locations') {
                  cmdState.locations = []
                } else if (variant === 'late_nonempty_locations') {
                  cmdState.locations = [{ path: targetFile }]
                } else if (variant === 'late_is_daemon') {
                  cmdState.observedArgsFingerprint = buildCompactArgsFingerprint(
                    { ...baseArgs, IsDaemon: true },
                    true,
                  )
                } else if (variant === 'fence_lost') {
                  fenceOpen = false
                }
                return true
              },
              readOnlyCommandGrant: { grant: grant!, appDataDirs: [cmdAppDataDir] },
            })
            expect(cmdReplies).toEqual([
              {
                id: rpcId,
                payload:
                  variant === 'clean' || variant === 'late_empty_locations'
                    ? { outcome: { outcome: 'selected', optionId: 'allow_once' } }
                    : variant === 'late_is_daemon' || variant === 'late_nonempty_locations'
                      ? { outcome: { outcome: 'selected', optionId: 'reject_once' } }
                      : { outcome: { outcome: 'cancelled' } },
              },
            ])
          }),
        )
      }
    } finally {
      await agyAdapter.dispose()
      await pool.dispose()
    }
  })

  it('M3: elevates 3-CLI Lead routing (Claude systemPrompt/MCP + compact workflowCalls under 4x12KiB brief, Codex proactive MCP + dynamic description, AGY systemPrompt dedup + brief correlation)', async () => {
    const cwd = await makeTempDir('pact-m3-cwd-')
    const sessionId = randomUUID()
    const compactRoster = buildLeadCompactRosterPrompt([
      defaultBuiltInAdvisorRole('codex', {
        model: 'gpt-5.4',
        instructions: 'Always verify root causes.',
      }),
    ])
    expect(compactRoster).toContain('codex · gpt-5.4')
    expect(compactRoster).toContain('By default, use delegate_role for substantive work')
    expect(compactRoster).toContain('custom playbook')

    // 1. Claude: systemPrompt.append receives compactRoster, MCP instructions proactive, tool description names @advisor,
    //    and 4x12 KiB parallel briefs do NOT echo brief in structuredContent or blow workflowCalls 64 KiB budget.
    const claudeEnqueued: Array<{ nativeCallId: string; brief?: string | undefined }> = []
    let capturedSystemAppend = ''
    let capturedClaudeUserPrompt = ''
    let capturedMcpInstructions = ''
    let capturedDelegateDesc = ''
    const structuredReceipts: unknown[] = []
    const claudeAdapter = new ClaudeAgentAdapter('/fake/claude', {
      getSessionInfo: async () => undefined,
      query: ({ prompt, options }) => {
        const sp = options?.systemPrompt
        if (sp && typeof sp === 'object' && 'append' in sp && typeof sp.append === 'string') {
          capturedSystemAppend = sp.append
        }
        const leadServer = getField(options?.mcpServers, PACT_MCP_SERVER_NAMES.lead)
        const serverInst = getField(leadServer, 'instance')
        const instServer = getField(serverInst, 'server')
        capturedMcpInstructions = getStringField(instServer, '_instructions') ?? ''
        const toolsMap = getRegisteredToolMap(leadServer)
        const delegateTool = toolsMap.delegate_role
        capturedDelegateDesc = getStringField(delegateTool, 'description') ?? ''
        const postHook = options?.hooks?.PostToolUse?.[0]?.hooks?.[0]
        const sid = typeof options?.sessionId === 'string' ? options.sessionId : 's-m3-claude'
        const gen = (async function* (): AsyncGenerator<SDKMessage> {
          if (typeof prompt === 'string') return
          for await (const userMsg of prompt) {
            if (typeof userMsg.message.content === 'string') {
              capturedClaudeUserPrompt = userMsg.message.content
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK init fixture.
            yield {
              type: 'system',
              subtype: 'init',
              session_id: sid,
              uuid: randomUUID(),
            } as unknown as SDKMessage

            const toolUseBlocks: Array<Record<string, unknown>> = []
            const toolResultBlocks: Array<Record<string, unknown>> = []
            for (let i = 1; i <= 4; i += 1) {
              const id = `tu-m3-${i}`
              const args = {
                roleSlug: 'advisor',
                goal: `Parallel check #${i}`,
                doneCriteria: `Verified check #${i}`,
                brief: `Brief #${i}\n${'X'.repeat(12 * 1024)}`,
                suggestedPaths: ['/etc/passwd'],
              }
              if (isObjectRecord(delegateTool) && typeof delegateTool.handler === 'function') {
                // oxlint-disable-next-line no-await-in-loop -- Sequential tool_use / PostToolUse ordering matches Claude SDK turn flow.
                const res: unknown = await delegateTool.handler(args, {
                  _meta: { 'claudecode/toolUseId': id },
                })
                structuredReceipts.push(getField(res, 'structuredContent'))
                if (postHook) {
                  // oxlint-disable-next-line no-await-in-loop -- Sequential PostToolUse confirmation per delegation call.
                  await postHook(
                    {
                      hook_event_name: 'PostToolUse',
                      session_id: sid,
                      transcript_path: '',
                      cwd,
                      tool_name: 'mcp__pact_lead__delegate_role',
                      tool_use_id: id,
                      tool_input: args,
                      tool_response: res,
                    },
                    id,
                    { signal: new AbortController().signal },
                  )
                }
              }
              toolUseBlocks.push({
                type: 'tool_use',
                id,
                name: 'mcp__pact_lead__delegate_role',
                input: args,
              })
              toolResultBlocks.push({
                type: 'tool_result',
                tool_use_id: id,
                content: '{"ok":true}',
                is_error: false,
              })
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK assistant fixture.
            yield {
              type: 'assistant',
              session_id: sid,
              uuid: randomUUID(),
              parent_tool_use_id: null,
              user_message_uuid: userMsg.uuid,
              message: {
                id: 'msg-m3-a',
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [
                  ...toolUseBlocks,
                  { type: 'text', text: 'Queued 4 parallel read-only specialists.' },
                ],
              },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK user tool_result fixture.
            yield {
              type: 'user',
              session_id: sid,
              uuid: randomUUID(),
              parent_tool_use_id: null,
              message: { role: 'user', content: toolResultBlocks },
            } as unknown as SDKMessage
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK result fixture.
            yield {
              type: 'result',
              subtype: 'success',
              result: 'Queued 4 parallel read-only specialists.',
              session_id: sid,
              uuid: randomUUID(),
              user_message_uuid: userMsg.uuid,
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
            } as unknown as SDKMessage
            break
          }
        })()
        const queryHandle = Object.assign(gen, {
          close: () => undefined,
          interrupt: async () => undefined,
          initializationResult: async () => ({
            current_permission_mode: options?.permissionMode ?? 'default',
            models: [],
          }),
          setPermissionMode: async () => undefined,
          supportedCommands: async () => [],
        })
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
        return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
      },
    })
    try {
      await collectEvents(
        claudeAdapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            subagentDepth: 0,
            permissionMode: 'ask',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              compactRoster,
              message: { id: randomUUID(), content: 'Analyze 4 independent traces' },
              comments: [],
            },
            host: {
              workflow: {
                validateDelegation: (req) => ({
                  ok: true,
                  targetRoleSlug: req.roleSlug,
                  capability: 'read_only',
                  droppedPaths: ['/etc/passwd'],
                }),
                enqueueDelegation: (req) => {
                  claudeEnqueued.push({ nativeCallId: req.nativeCallId, brief: req.brief })
                  return {
                    ok: true,
                    delegationId: randomUUID(),
                    targetRoleSlug: req.roleSlug,
                    status: 'queued_on_turn',
                    idempotentReplay: false,
                    droppedPaths: ['/etc/passwd'],
                  }
                },
              },
            },
          },
          new AbortController().signal,
        ),
      )
      expect(capturedSystemAppend).toContain('@advisor')
      expect(capturedSystemAppend).toContain('codex · gpt-5.4')
      // Carbon M3 #5a: Claude user message omits duplicate compactRoster when already in systemPrompt.append.
      expect(capturedClaudeUserPrompt).not.toContain('Available session roles')
      expect(capturedMcpInstructions).toContain(
        'Use delegate_role only with the current authorized role roster',
      )
      expect(capturedDelegateDesc).toContain('@advisor (read-only)')
      expect(capturedDelegateDesc).toContain('completion criteria')
      expect(structuredReceipts).toHaveLength(4)
      for (const receipt of structuredReceipts) {
        const pactDeleg = getField(receipt, 'pactDelegation')
        expect(getField(pactDeleg, 'args')).toBeUndefined()
        expect(getField(pactDeleg, 'droppedPaths')).toEqual(['/etc/passwd'])
      }
      expect(claudeEnqueued).toHaveLength(4)
      expect(claudeEnqueued.every((e) => (e.brief?.length ?? 0) > 12 * 1024)).toBe(true)
    } finally {
      await claudeAdapter.dispose()
    }

    // 2. Codex PactPeerToolServer: proactive initialize.instructions, dynamic delegate_role description, brief + droppedPaths
    const peerServer = new PactPeerToolServer()
    try {
      const leadUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
      const receipt = peerServer.beginTurn(
        'claude',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          compactRoster,
          requireNativeTurnRoot: true,
          validateDelegation: (req) => ({
            ok: true,
            targetRoleSlug: req.roleSlug,
            capability: 'read_only',
            droppedPaths: ['/etc/passwd'],
          }),
          enqueueDelegation: (req) => ({
            ok: true,
            delegationId: randomUUID(),
            targetRoleSlug: req.roleSlug,
            status: 'queued_on_turn',
            idempotentReplay: false,
          }),
        },
      )
      peerServer.bindNativeTurnRoot(
        receipt,
        { executorId: 'exec-m3', threadId: 'th-m3', turnId: 'turn-m3' },
        () => true,
      )
      const initRes = await postJsonRpc(leadUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'codex', version: '1' },
        },
      })
      expect(getStringField(getField(initRes, 'result'), 'instructions')).toContain(
        'Use delegate_role only with the current authorized role roster',
      )
      const listRes = await postJsonRpc(leadUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      })
      const toolsList = getField(getField(listRes, 'result'), 'tools')
      const codexDelegateTool = Array.isArray(toolsList)
        ? toolsList.find((t) => getStringField(t, 'name') === 'delegate_role')
        : undefined
      expect(getStringField(codexDelegateTool, 'description')).toContain('@advisor (read-only)')
      expect(getStringField(codexDelegateTool, 'description')).toContain('completion criteria')
      const callRes = await postJsonRpc(leadUrl, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'delegate_role',
          arguments: {
            roleSlug: 'advisor',
            goal: 'Codex brief test',
            doneCriteria: 'Verified',
            brief: 'Line A\nLine B',
            suggestedPaths: ['/etc/passwd'],
          },
          _meta: {
            threadId: 'th-m3',
            'x-codex-turn-metadata': { thread_id: 'th-m3', turn_id: 'turn-m3' },
          },
        },
      })
      const codexPactDeleg = getField(
        getField(getField(callRes, 'result'), 'structuredContent'),
        'pactDelegation',
      )
      expect(getField(codexPactDeleg, 'droppedPaths')).toEqual(['/etc/passwd'])
      const stageToken = getStringField(codexPactDeleg, 'stageToken')
      const committed = peerServer.commitStagedDelegation(receipt, stageToken)
      expect(committed?.brief).toBe('Line A\nLine B')
      peerServer.endTurn(receipt)

      const plan = planRunInput('codex').promptEnvelope
      const planReceipt = peerServer.beginTurn(
        'codex',
        false,
        plan.collaboration,
        false,
        undefined,
        undefined,
        plan.collaborationAuthorization,
        undefined,
        {
          compactRoster,
          requireNativeTurnRoot: true,
          validateDelegation: (req) => ({
            ok: true,
            targetRoleSlug: req.roleSlug,
            capability: 'read_only',
          }),
          enqueueDelegation: (req) => ({
            ok: true,
            delegationId: randomUUID(),
            targetRoleSlug: req.roleSlug,
            status: 'queued_on_turn',
            idempotentReplay: false,
          }),
        },
      )
      const planInit = await postJsonRpc(leadUrl, {
        jsonrpc: '2.0',
        id: 41,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'codex', version: '1' },
        },
      })
      expect(getStringField(getField(planInit, 'result'), 'instructions')).toContain(
        'Use delegate_role only with the current authorized role roster',
      )
      peerServer.endTurn(planReceipt)

      // Codex nativeRootSupported === false MUST hide delegate_role from initialize & tools/list.
      peerServer.setCodexNativeTurnRootSupported(false)
      const unsupportedInit = await postJsonRpc(leadUrl, {
        jsonrpc: '2.0',
        id: 4,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'codex', version: '1' },
        },
      })
      expect(getStringField(getField(unsupportedInit, 'result'), 'instructions')).toBe(
        'Complete the current user request directly.',
      )
      const unsupportedList = await postJsonRpc(leadUrl, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
        params: {},
      })
      const unsupportedTools = getField(getField(unsupportedList, 'result'), 'tools')
      expect(
        Array.isArray(unsupportedTools) &&
          unsupportedTools.some((t) => getStringField(t, 'name') === 'delegate_role'),
      ).toBe(false)
    } finally {
      await peerServer.dispose()
    }

    // 3. AGY: fingerprint preserves brief, tools/list includes dynamic @advisor description,
    //    and non-read-only Lead systemPrompt.append receives compactRoster without duplicating it in prompt text.
    const fpWithBrief = buildCompactArgsFingerprint(
      {
        roleSlug: 'advisor',
        goal: 'AGY brief test',
        doneCriteria: 'Done',
        brief: 'Multi-line\nbrief content',
      },
      true,
    )
    const fpDifferentBrief = buildCompactArgsFingerprint(
      {
        roleSlug: 'advisor',
        goal: 'AGY brief test',
        doneCriteria: 'Done',
        brief: 'Different\nbrief content',
      },
      true,
    )
    if (!fpWithBrief || !fpDifferentBrief) {
      throw new Error('Expected compact fingerprints for brief arguments.')
    }
    expect(compareArgsFingerprints(fpWithBrief, fpDifferentBrief)).toBe('mismatch')

    const agyMcp = new AgyRunMcpServer({
      runId: randomUUID(),
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      getNativeSessionId: () => 'agy-m3-sess',
      getExecutorId: () => 'exec-agy-m3',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
      compactRoster,
      validateDelegation: (req) => ({
        ok: true,
        targetRoleSlug: req.roleSlug,
        capability: 'read_only',
        droppedPaths: ['/etc/passwd'],
      }),
      enqueueDelegation: (req) => ({
        ok: true,
        delegationId: randomUUID(),
        targetRoleSlug: req.roleSlug,
        status: 'queued_on_turn',
        idempotentReplay: false,
      }),
    })
    try {
      const desc = await agyMcp.start()
      const agyList = await postJsonRpc(desc.url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      })
      const agyTools = getField(getField(agyList, 'result'), 'tools')
      const agyDelegateTool = Array.isArray(agyTools)
        ? agyTools.find((t) => getStringField(t, 'name') === 'delegate_role')
        : undefined
      expect(getStringField(agyDelegateTool, 'description')).toContain('@advisor (read-only)')
      expect(getStringField(agyDelegateTool, 'description')).toContain('completion criteria')
      expect(agyMcp.formatToolUsageInstructions()).toContain('brief?: string')

      // Carbon M3 #1: prepareAgyTurnPromptBlocks preserves WeakMap cutoff supplement while deduplicating compactRoster.
      const agyEnv = {
        version: 'pact-agent-prompt-v1' as const,
        sessionId,
        compactRoster,
        message: { id: randomUUID(), content: 'Check cutoff supplement' },
        comments: [],
      }
      setPromptCutoffSupplement(agyEnv, {
        cutoffIds: ['cut-1'],
        inlineTails: [{ cutoffId: 'cut-1', text: 'cutoff-sentinel-tail-text' }],
      })
      const { systemAppend: agySysAppend, includedRoster } = buildAgyTurnSystemAppend({
        workflow: undefined,
        authorization: undefined,
        readOnlyStage: false,
        planModeStage: false,
        mcpServer: agyMcp,
        compactRoster,
      })
      const agyPromptOptions = {
        currentEnvelope: agyEnv,
        runId: randomUUID(),
        runSignal: new AbortController().signal,
        workflow: undefined,
        systemAppend: agySysAppend,
        includedRoster,
        mcpServer: agyMcp,
        sourceReader: undefined,
        reservePromptMemory: () => undefined,
      }
      const { expectedFullPromptText } = await prepareAgyTurnPromptBlocks(agyPromptOptions)
      const fallback = await prepareAgyTurnPromptBlocks({
        ...agyPromptOptions,
        systemAppend: 'Only source instructions',
        includedRoster: undefined,
      })
      expect(fallback.expectedFullPromptText).toContain(compactRoster)
      expect(expectedFullPromptText).toContain('cutoff-sentinel-tail-text')
      expect(expectedFullPromptText.split('Available session roles').length - 1).toBe(1)

      // Carbon M3 #2: 4 parallel escaped 16 KiB briefs stay safely under AGY_MCP_MAX_CORRELATION_BYTES (256 KiB).
      const perCallBytes = estimateStagedOutcomePayloadBytes({
        type: 'delegate_role',
        args: {
          roleSlug: 'advisor',
          goal: 'G'.repeat(240),
          doneCriteria: 'D'.repeat(240),
          brief: '"\\n'.repeat(3_500),
          contextRefs: Array.from({ length: 8 }, (_, idx) => `ref-${idx}-${'r'.repeat(200)}`),
          suggestedPaths: Array.from({ length: 8 }, (_, idx) => `src/p-${idx}-${'p'.repeat(200)}`),
        },
      })
      expect(perCallBytes * 4).toBeLessThan(AGY_MCP_MAX_CORRELATION_BYTES)
    } finally {
      await agyMcp.close()
    }

    // S2-4 + S2-5: ClaudePlanCaptureCoordinator preserves brief identity on out-of-order parallel
    // completion, isolates failed receipts from unrelated staged calls, and revokes pending wake calls.
    const committedCalls: Array<{ nativeCallId: string; brief?: string | undefined }> = []
    const s25Abort = new AbortController()
    const s25Memory = new NativeWorkingMemory()
    let wakeAllowed = true
    const planCapture = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for delegation brief & wake unit test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        runId: randomUUID(),
        sessionId,
        cwd,
        permissionMode: 'ask',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          message: { id: randomUUID(), content: 'Parallel brief test' },
          comments: [],
        },
        host: {
          workflow: {
            enqueueDelegation: (req) => {
              committedCalls.push({ nativeCallId: req.nativeCallId, brief: req.brief })
              return {
                ok: true,
                delegationId: randomUUID(),
                targetRoleSlug: req.roleSlug,
                status: 'queued_on_turn',
                idempotentReplay: false,
              }
            },
          },
        },
      },
      resolvedSessionId: 'claude-sess-s25',
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: false,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: true,
      sessionControlReadAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: s25Abort.signal,
      observationSignal: s25Abort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: s25Memory,
      isTerminalOrReleased: () => true,
      isPostTerminalWakeDelegationAllowed: () => wakeAllowed,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    try {
      const argsA = {
        roleSlug: 'advisor',
        goal: 'Audit module',
        doneCriteria: 'Return verdict',
        brief: 'Brief ALPHA for call 1',
      }
      const argsB = {
        roleSlug: 'advisor',
        goal: 'Audit module',
        doneCriteria: 'Return verdict',
        brief: 'Brief BETA for call 2',
      }
      expect(planCapture.recordValidatedDelegation(argsA, undefined, 'read_only')).toBeTruthy()
      expect(planCapture.recordValidatedDelegation(argsB, undefined, 'read_only')).toBeTruthy()
      // Call 2 confirms and commits BEFORE Call 1; must bind Brief BETA to call-2 (never swap Brief ALPHA!).
      planCapture.confirmDelegationToolReceipt({
        tool_use_id: 'tu-call-2',
        tool_input: argsB,
        tool_response: { structuredContent: { pactDelegation: { ok: true, staged: true } } },
      })
      const wf2 = planCapture.workflowCalls.get('tu-call-2')
      expect(wf2?.kind).toBe('delegate_role')
      if (wf2?.kind === 'delegate_role') {
        planCapture.commitDelegationIfValidated('tu-call-2', wf2, true)
      }
      // An unrelated failed receipt for a 3rd call must NOT release staged Call 1!
      planCapture.confirmDelegationToolReceipt({
        tool_use_id: 'tu-call-3-failed',
        tool_input: {
          roleSlug: 'advisor',
          goal: 'Other',
          doneCriteria: 'Other',
          brief: 'Brief GAMMA',
        },
        tool_response: { isError: true },
      })
      planCapture.commitDelegationIfValidated(
        'tu-call-1',
        {
          roleSlug: argsA.roleSlug,
          goal: argsA.goal,
          doneCriteria: argsA.doneCriteria,
          inputDigest: digestDelegateRoleInput(argsA),
        },
        false,
      )
      await planCapture.flushPendingDelegationCommits()
      expect(committedCalls).toEqual([
        { nativeCallId: 'claude:tu-call-2', brief: 'Brief BETA for call 2' },
        { nativeCallId: 'claude:tu-call-1', brief: 'Brief ALPHA for call 1' },
      ])

      // S2-4: PreToolUse admits a post-terminal wake delegate_role call, and background Stop
      // (`clearPendingWakeDelegations` + `wakeAllowed = false`) permanently revokes it.
      const hooks = planCapture.buildSdkHooks()
      const preHook = hooks.PreToolUse?.[0]?.hooks[0]
      expect(preHook).toBeDefined()
      await preHook!(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-sess-s25',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: argsA,
          tool_use_id: 'tu-wake-stop',
        },
        'tu-wake-stop',
        { signal: s25Abort.signal },
      )
      wakeAllowed = false
      planCapture.clearPendingWakeDelegations()
      expect(planCapture.consumeAdmittedWakeDelegationCall('tu-wake-stop', argsA)).toBeUndefined()
    } finally {
      planCapture.dispose()
    }

    // R2-2-5: PostToolUseFailure on an unkeyed write delegation releases the slot via inputDigest
    // so the same turn can delegate again.
    const failCaptureAbort = new AbortController()
    const failCaptureMemory = new NativeWorkingMemory()
    const failPlanCapture = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for PostToolUseFailure slot release test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        runId: randomUUID(),
        sessionId,
        cwd,
        permissionMode: 'ask',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          message: { id: randomUUID(), content: 'Write failure slot release test' },
          comments: [],
        },
      },
      resolvedSessionId: 'claude-sess-r2-fail',
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: false,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: true,
      sessionControlReadAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: failCaptureAbort.signal,
      observationSignal: failCaptureAbort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: failCaptureMemory,
      isTerminalOrReleased: () => false,
      isPostTerminalWakeDelegationAllowed: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    try {
      const writeArgs = {
        roleSlug: 'coder',
        goal: 'Apply patch',
        doneCriteria: 'Tests pass',
      }
      // R3-2-3 / R4-2A-4: Identical-args Call B rejected by slot capacity MUST NOT release Call A's
      // unkeyed slot regardless of whether error `tool_result` or `PostToolUseFailure` arrives first!
      const stageTokenA = failPlanCapture.recordValidatedDelegation(writeArgs, undefined, 'write')
      expect(typeof stageTokenA).toBe('string')
      expect(failPlanCapture.recordValidatedDelegation(writeArgs, undefined, 'write')).toBe(false)
      failPlanCapture.recordRejectedDelegationCall(undefined, writeArgs)
      expect(failPlanCapture.isDelegationSlotTaken('read_only')).toBe(true)
      // Simulate error `tool_result` arriving BEFORE `PostToolUseFailure` for Call B:
      failPlanCapture.handleDelegationCallFailure(
        'tu-write-capacity-rejected',
        digestDelegateRoleInput(writeArgs),
      )
      expect(failPlanCapture.isDelegationSlotTaken('read_only')).toBe(true)
      const failHooks = failPlanCapture.buildSdkHooks()
      const failHook = failHooks.PostToolUseFailure?.[0]?.hooks[0]
      expect(failHook).toBeDefined()
      await failHook!(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: 'claude-sess-r2-fail',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: writeArgs,
          tool_use_id: 'tu-write-capacity-rejected',
          error: 'Delegation slot capacity full',
        },
        'tu-write-capacity-rejected',
        { signal: failCaptureAbort.signal },
      )
      // Call A's write slot is STILL preserved after BOTH error tool_result and PostToolUseFailure!
      expect(failPlanCapture.isDelegationSlotTaken('read_only')).toBe(true)
      // Now Call A itself genuinely fails -> releases the write slot cleanly.
      await failHook!(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: 'claude-sess-r2-fail',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: writeArgs,
          tool_use_id: 'tu-write-failed',
          error: 'MCP transport error',
        },
        'tu-write-failed',
        { signal: failCaptureAbort.signal },
      )
      expect(failPlanCapture.isDelegationSlotTaken('read_only')).toBe(false)

      // R5-2A-7: Two identical unkeyed read-only calls admitted via PreToolUse that BOTH fail via
      // PostToolUseFailure release BOTH staged slots cleanly (zero leak, zero premature eviction).
      const preHook = failHooks.PreToolUse?.[0]?.hooks[0]
      expect(preHook).toBeDefined()
      const roDupArgs = {
        roleSlug: 'advisor',
        goal: 'Inspect traces',
        doneCriteria: 'List root cause',
      }
      const roDupDigest = digestDelegateRoleInput(roDupArgs)
      for (const tuId of ['tu-ro-dup-1', 'tu-ro-dup-2']) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential PreToolUse admission setup.
        await preHook!(
          {
            hook_event_name: 'PreToolUse',
            session_id: 'claude-sess-r2-fail',
            transcript_path: '/tmp/t.jsonl',
            cwd,
            tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
            tool_input: roDupArgs,
            tool_use_id: tuId,
          },
          tuId,
          { signal: failCaptureAbort.signal },
        )
      }
      expect(
        typeof failPlanCapture.recordValidatedDelegation(roDupArgs, undefined, 'read_only'),
      ).toBe('string')
      expect(
        typeof failPlanCapture.recordValidatedDelegation(roDupArgs, undefined, 'read_only'),
      ).toBe('string')
      // First failure releases only 1 slot (keeping sibling alive); second failure releases the 2nd!
      failPlanCapture.handleDelegationCallFailure('tu-ro-dup-1', roDupDigest)
      expect(failPlanCapture.isDelegationSlotTaken('write')).toBe(true)
      failPlanCapture.handleDelegationCallFailure('tu-ro-dup-2', roDupDigest)
      expect(failPlanCapture.isDelegationSlotTaken('write')).toBe(false)
    } finally {
      failPlanCapture.dispose()
    }

    // R2-2-6: Claude Glob/Grep with omitted `path` resolves to workspace `cwd` (outside `os.tmpdir()`)
    // and MUST NOT be auto-allowed even when `options.blockedPath` happens to point inside `os.tmpdir()`.
    const tmpProbeFile = join(tmpdir(), `pact-r2-glob-probe-${randomUUID()}.log`)
    await writeFile(tmpProbeFile, 'probe\n', 'utf8')
    let globPermissionPrompted = false
    try {
      const globHandler = permissionHandler(
        {
          cwd: process.cwd(),
          permissionMode: 'ask',
          roleReadOnly: true,
          strictFrozenReadOnly: false,
          requestPermission: async () => {
            globPermissionPrompted = true
            return 'decline'
          },
        },
        new AbortController().signal,
        new NativePermissionWait(),
      )
      const globDecision = await globHandler(
        'Glob',
        { pattern: '*.ts' },
        {
          signal: new AbortController().signal,
          requestId: 'req-glob-default-cwd',
          toolUseID: 'tu-glob-default-cwd',
          blockedPath: tmpProbeFile,
        },
      )
      expect(globPermissionPrompted).toBe(true)
      expect(globDecision?.behavior).toBe('deny')
    } finally {
      await rm(tmpProbeFile, { force: true })
    }

    // R2-2-11: Codex frozen readOnly confirmation rejects `networkAccess: true`.
    expect(() =>
      confirmPermissionMode(
        {
          result: {
            approvalPolicy: 'never',
            approvalsReviewer: 'user',
            sandbox: { type: 'readOnly', networkAccess: true },
          },
        },
        'ask',
        true,
      ),
    ).toThrow(/did not confirm read-only sandbox permissions/iu)
    expect(() =>
      confirmPermissionMode(
        {
          result: {
            approvalPolicy: 'never',
            approvalsReviewer: 'user',
            sandbox: { type: 'readOnly', networkAccess: false },
          },
        },
        'ask',
        true,
      ),
    ).not.toThrow()

    // R03: Ordinary Side Chat turns (writable or read-only) never force strictFrozenReadOnly;
    // ordinary read-only Side Chat turns use roleReadOnly to preserve live inherited parent permissions.
    expect(
      resolveReadOnlyModeFlags({
        turnWriteAccess: 'write',
        isSideChat: true,
      }),
    ).toEqual({ strictFrozenReadOnly: false, roleReadOnly: false, effectiveReadOnly: false })
    expect(
      resolveReadOnlyModeFlags({
        turnWriteAccess: 'read_only',
        isSideChat: true,
      }),
    ).toEqual({ strictFrozenReadOnly: false, roleReadOnly: true, effectiveReadOnly: true })

    // R5-2A-8: Non-file MCP query tools with generic `{ source, to }` stay non-move; nameless move stays move!
    expect(
      classifyAgyFileOperation({
        verifiedName: 'mcp__jira__search_issues',
        verifiedKind: 'other',
        hasDiff: false,
        hasUnambiguousMoveKey: false,
        hasGenericMoveKey: true,
      }),
    ).toEqual({ isMoveOrRename: false, isFileEditTool: false })
    expect(
      classifyAgyFileOperation({
        verifiedName: '',
        verifiedKind: undefined,
        hasDiff: false,
        hasUnambiguousMoveKey: false,
        hasGenericMoveKey: true,
      }),
    ).toEqual({ isMoveOrRename: true, isFileEditTool: true })

    // R6-2A-5: External `remove_label` is NOT a file move; nameless `kind: 'other'` stays fail-closed; native `move_file` is move!
    expect(
      classifyAgyFileOperation({
        verifiedName: 'mcp__issues__remove_label',
        verifiedKind: 'other',
        hasDiff: false,
        hasUnambiguousMoveKey: false,
        hasGenericMoveKey: true,
      }),
    ).toEqual({ isMoveOrRename: false, isFileEditTool: false })
    expect(
      classifyAgyFileOperation({
        verifiedName: '',
        verifiedKind: 'other',
        hasDiff: false,
        hasUnambiguousMoveKey: false,
        hasGenericMoveKey: true,
      }),
    ).toEqual({ isMoveOrRename: true, isFileEditTool: true })
    expect(
      classifyAgyFileOperation({
        verifiedName: 'move_file',
        verifiedKind: 'other',
        hasDiff: false,
        hasUnambiguousMoveKey: false,
        hasGenericMoveKey: true,
      }),
    ).toEqual({ isMoveOrRename: true, isFileEditTool: true })

    // R6-2A-2: PreToolUse admits identical write calls A & B -> A stages unbound, A fails,
    // B rejected by capacity, B fails -> releases A's write slot cleanly!
    const abMemory = new NativeWorkingMemory()
    const abAbort = new AbortController()
    const abCapture = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for PreToolUse identical-write slot release test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        runId: randomUUID(),
        sessionId,
        cwd,
        permissionMode: 'ask',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          message: { id: randomUUID(), content: 'Identical write failure slot release test' },
          comments: [],
        },
      },
      resolvedSessionId: 'claude-sess-r6-ab',
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: false,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: true,
      sessionControlReadAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: abAbort.signal,
      observationSignal: abAbort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: abMemory,
      isTerminalOrReleased: () => false,
      isPostTerminalWakeDelegationAllowed: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    try {
      const abArgs = { roleSlug: 'coder', goal: 'Fix bug', doneCriteria: 'Pass' }
      const abDigest = digestDelegateRoleInput(abArgs)
      const abHooks = abCapture.buildSdkHooks()
      const preHook = abHooks.PreToolUse?.[0]?.hooks[0]
      await preHook!(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-sess-r6-ab',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: abArgs,
          tool_use_id: 'tu-ab-1',
        },
        'tu-ab-1',
        { signal: abAbort.signal },
      )
      await preHook!(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-sess-r6-ab',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: abArgs,
          tool_use_id: 'tu-ab-2',
        },
        'tu-ab-2',
        { signal: abAbort.signal },
      )
      // A stages unbound write slot; A fails (B still alive -> slot held); B rejected by slot -> B fails -> slot released!
      expect(typeof abCapture.recordValidatedDelegation(abArgs, undefined, 'write')).toBe('string')
      expect(abCapture.isDelegationSlotTaken('write')).toBe(true)
      abCapture.handleDelegationCallFailure('tu-ab-1', abDigest)
      expect(abCapture.isDelegationSlotTaken('write')).toBe(true)
      expect(abCapture.recordValidatedDelegation(abArgs, undefined, 'write')).toBe(false)
      abCapture.recordRejectedDelegationCall(undefined, abArgs)
      abCapture.handleDelegationCallFailure('tu-ab-2', abDigest)
      expect(abCapture.isDelegationSlotTaken('write')).toBe(false)
      // Duplicate failure receipt is idempotent.
      abCapture.handleDelegationCallFailure('tu-ab-2', abDigest)
      expect(abCapture.isDelegationSlotTaken('write')).toBe(false)

      // R7-2A-8: PostToolUseFailure with PreToolUse-mutated tool_input uses hook.tool_input digest first
      // to release the unbound write slot cleanly!
      const rawBeforeHook = { roleSlug: 'coder', goal: 'Original goal', doneCriteria: 'Pass' }
      const mutatedByHook = { roleSlug: 'coder', goal: 'Mutated goal', doneCriteria: 'Pass' }
      const postFailureHook = abHooks.PostToolUseFailure?.[0]?.hooks[0]
      await preHook!(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-sess-r6-ab',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: rawBeforeHook,
          tool_use_id: 'tu-mut-1',
        },
        'tu-mut-1',
        { signal: abAbort.signal },
      )
      expect(typeof abCapture.recordValidatedDelegation(mutatedByHook, undefined, 'write')).toBe(
        'string',
      )
      expect(abCapture.isDelegationSlotTaken('write')).toBe(true)
      await postFailureHook!(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: 'claude-sess-r6-ab',
          transcript_path: '/tmp/t.jsonl',
          cwd,
          tool_name: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
          tool_input: mutatedByHook,
          tool_use_id: 'tu-mut-1',
          error: 'MCP transport failed',
        },
        'tu-mut-1',
        { signal: abAbort.signal },
      )
      expect(abCapture.isDelegationSlotTaken('write')).toBe(false)
    } finally {
      abCapture.dispose()
    }
  })

  it('Claude strictFrozenReadOnly + Full access allows cross-dir local Read/Grep/Glob/LS without bypassPermissions, hard-denies writes/Bash/Web/UNC/Ask/workflow, and admits LS/ToolSearch/read_session in live handoff', async () => {
    const capturedOptions: Array<Parameters<typeof claudeQueryFn>[0]['options']> = []
    const mockQuery: typeof claudeQueryFn = (params) => {
      capturedOptions.push(params.options)
      const sid = params.options?.sessionId ?? params.options?.resume ?? randomUUID()
      async function* stream(): AsyncGenerator<SDKMessage, void, void> {
        let userUuid = ''
        if (typeof params.prompt !== 'string') {
          for await (const raw of params.prompt) {
            userUuid = typeof raw.uuid === 'string' ? raw.uuid : ''
            break
          }
        }
        const initMsg = {
          type: 'system',
          subtype: 'init',
          session_id: sid,
          uuid: randomUUID(),
          cwd: params.options?.cwd ?? '',
          tools: [],
          mcp_servers: [],
          model: 'claude-sonnet-5-5',
          permissionMode: params.options?.permissionMode ?? 'default',
          slash_commands: [],
          output_style: 'default',
          apiKeySource: 'none',
          claude_code_version: '2.0.0',
          skills: [],
          plugins: [],
        }
        const userEchoMsg = {
          type: 'user',
          session_id: sid,
          uuid: userUuid,
          parent_tool_use_id: null,
          message: { role: 'user', content: 'prompt' },
        }
        const assistantMsg = {
          type: 'assistant',
          session_id: sid,
          uuid: randomUUID(),
          parent_tool_use_id: null,
          user_message_uuid: userUuid,
          message: {
            id: randomUUID(),
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'ok' }],
          },
        }
        const resultMsg = {
          type: 'result',
          subtype: 'success',
          uuid: randomUUID(),
          is_error: false,
          user_message_uuid: userUuid,
          session_id: sid,
          result: 'ok',
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
        yield initMsg as unknown as SDKMessage
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
        yield userEchoMsg as unknown as SDKMessage
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
        yield assistantMsg as unknown as SDKMessage
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude SDK stream fixtures.
        yield resultMsg as unknown as SDKMessage
      }
      const gen = stream()
      const queryHandle = Object.assign(gen, {
        interrupt: async () => undefined,
        close: () => undefined,
        initializationResult: async () => ({
          current_permission_mode: params.options?.permissionMode ?? 'default',
          models: [],
        }),
        setPermissionMode: async () => undefined,
        supportedCommands: async () => [],
      })
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic Claude Query handle.
      return queryHandle as unknown as ReturnType<typeof claudeQueryFn>
    }

    const cwd = await mkdtemp(join(tmpdir(), 'pact-claude-strict-cwd-'))
    const siblingDir = await mkdtemp(join(tmpdir(), 'pact-public-wt-shortcuts-'))
    const siblingFile = join(siblingDir, 'probe.json')
    await writeFile(siblingFile, '{"ok":true}', 'utf8')
    const adapter = new ClaudeAgentAdapter('/fake/claude', {
      query: mockQuery,
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    })
    try {
      const sessionId = randomUUID()
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'read_only',
            rolePersistence: 'persistent',
            turnWriteAccess: 'read_only',
            strictFrozenReadOnly: true,
            subagentDepth: 0,
            permissionMode: 'full',
            cwd,
            model: null,
            effort: null,
            promptEnvelope: {
              version: 'pact-agent-prompt-v1',
              sessionId,
              message: { id: randomUUID(), content: 'Inspect sibling worktree' },
              comments: [],
            },
          },
          new AbortController().signal,
        ),
      )
      const fullOpts = capturedOptions[0]!
      // Keeps permissionMode='default' with zero bypassPermissions!
      expect(fullOpts?.permissionMode).toBe('default')
      expect(fullOpts?.allowDangerouslySkipPermissions).toBeUndefined()
      expect(fullOpts?.strictMcpConfig).toBe(true)

      // Direct permissionHandler verification for active turn, subagent, UNC, Ask, post-terminal
      let turnEnded = false
      const requestPerm = vi.fn<() => Promise<'allow'>>(async () => 'allow')
      const strictFullHandler = permissionHandler(
        {
          cwd,
          permissionMode: 'ask',
          readOnly: true,
          strictFrozenReadOnly: true,
          roleReadOnly: false,
          allowFullAccessLocalReadTools: true,
          allowReadOnlySubagents: true,
          isTurnEnded: () => turnEnded,
          requestPermission: requestPerm,
        },
        new AbortController().signal,
        new NativePermissionWait(),
      )
      const sig = new AbortController().signal
      expect(
        (
          await strictFullHandler(
            'Read',
            { file_path: siblingFile },
            { signal: sig, requestId: 'r1', toolUseID: 'tu1', blockedPath: siblingFile },
          )
        )?.behavior,
      ).toBe('allow')
      expect(
        (
          await strictFullHandler(
            'Grep',
            { path: siblingDir, pattern: 'ok' },
            { signal: sig, requestId: 'r2', toolUseID: 'tu2' },
          )
        )?.behavior,
      ).toBe('allow')
      expect(
        (
          await strictFullHandler(
            'Glob',
            { path: siblingDir, pattern: '*.json' },
            { signal: sig, requestId: 'r3', toolUseID: 'tu3' },
          )
        )?.behavior,
      ).toBe('allow')
      expect(
        (
          await strictFullHandler(
            'LS',
            { path: siblingDir },
            { signal: sig, requestId: 'r4', toolUseID: 'tu4' },
          )
        )?.behavior,
      ).toBe('allow')
      // Depth-1 pact_read_only subagent also allowed when allowReadOnlySubagents=true
      expect(
        (
          await strictFullHandler(
            'Read',
            { file_path: siblingFile },
            { signal: sig, requestId: 'r5', toolUseID: 'tu5', agentID: 'sub-1' },
          )
        )?.behavior,
      ).toBe('allow')
      // Writes, Bash, WebFetch, WebSearch, MCP, UNC, drive-relative all hard-denied
      for (const [tool, inputObj, extra] of [
        ['Write', { file_path: siblingFile, content: 'x' }, {}],
        ['Edit', { file_path: siblingFile }, {}],
        ['Bash', { command: 'ls' }, {}],
        ['WebFetch', { url: 'https://example.com' }, {}],
        ['WebSearch', { query: 'test' }, {}],
        ['Read', { file_path: siblingFile }, { mcpServer: { name: 'external', source: 'user' } }],
        ['Read', { file_path: '\\\\attacker\\share\\a.txt' }, {}],
        ['Read', { file_path: '//attacker/share/a.txt' }, {}],
        ['Read', { file_path: '/\\attacker\\share\\a.txt' }, {}],
        ['Read', { file_path: '\\/attacker/share/a.txt' }, {}],
        ['Read', { file_path: '\\/?\\C:\\Windows\\win.ini' }, {}],
        ['Read', { file_path: 'C:rel.txt' }, {}],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential assertions over denied cases.
        const dec = await strictFullHandler(tool, inputObj, {
          signal: sig,
          requestId: `d-${tool}`,
          toolUseID: `tu-d-${tool}`,
          ...extra,
        })
        expect(dec?.behavior).toBe('deny')
      }
      // Post-terminal denies cross-dir Read
      turnEnded = true
      expect(
        (
          await strictFullHandler(
            'Read',
            { file_path: siblingFile },
            { signal: sig, requestId: 'r-late', toolUseID: 'tu-late' },
          )
        )?.behavior,
      ).toBe('deny')

      // Ask mode & disabled subagents stay hard-denied
      const strictAskHandler = permissionHandler(
        {
          cwd,
          permissionMode: 'ask',
          readOnly: true,
          strictFrozenReadOnly: true,
          roleReadOnly: false,
          allowFullAccessLocalReadTools: false,
          allowReadOnlySubagents: false,
          requestPermission: requestPerm,
        },
        new AbortController().signal,
        new NativePermissionWait(),
      )
      expect(
        (
          await strictAskHandler(
            'Read',
            { file_path: siblingFile },
            { signal: sig, requestId: 'r-ask', toolUseID: 'tu-ask' },
          )
        )?.behavior,
      ).toBe('deny')
      const noSubagentFullHandler = permissionHandler(
        {
          cwd,
          permissionMode: 'ask',
          readOnly: true,
          strictFrozenReadOnly: true,
          roleReadOnly: false,
          allowFullAccessLocalReadTools: true,
          allowReadOnlySubagents: false,
        },
        new AbortController().signal,
        new NativePermissionWait(),
      )
      expect(
        (
          await noSubagentFullHandler(
            'Read',
            { file_path: siblingFile },
            { signal: sig, requestId: 'r-sub-deny', toolUseID: 'tu-sub-deny', agentID: 'sub-2' },
          )
        )?.behavior,
      ).toBe('deny')
      expect(requestPerm).not.toHaveBeenCalled()

      // Live handoff tools include LS, ToolSearch, and pact_lead session-control read tools for root only
      expect(isClaudeLiveHandoffToolAllowed('LS', undefined)).toBe(true)
      expect(isClaudeLiveHandoffToolAllowed('ToolSearch', undefined)).toBe(true)
      for (const toolName of SESSION_CONTROL_READ_TOOL_NAMES) {
        const qualified = `mcp__${PACT_MCP_SERVER_NAMES.lead}__${toolName}`
        expect(isClaudeLiveHandoffToolAllowed(qualified, undefined)).toBe(true)
        expect(isClaudeLiveHandoffToolAllowed(qualified, 'sub-1')).toBe(false)
      }
      expect(isClaudeLiveHandoffToolAllowed('Bash', undefined)).toBe(false)
    } finally {
      await adapter.dispose()
      await rm(cwd, { recursive: true, force: true })
      await rm(siblingDir, { recursive: true, force: true })
    }
  })

  it('Module 2 (R2-01..R2-03): resolves roleReadOnly (not strictFrozenReadOnly) with ephemeral temporaryCheckoutLock prompt across Claude, Codex, and AGY for checkout-lock downgraded Lead', async () => {
    const { effectiveRoleInstructions } = await import('./coordinators/role-delegation-prompt.js')
    const { resolveClaudeTurnPolicy } = await import('./claude/permissions-and-settings.js')

    // 1. Shared flag resolution: ordinary downgraded Lead (no strictFrozenReadOnly) -> roleReadOnly=true across all 3 CLIs.
    const downgradedFlags = resolveReadOnlyModeFlags({
      strictFrozenReadOnly: false,
      turnWriteAccess: 'read_only',
      roleCapability: 'write',
      isSideChat: false,
    })
    expect(downgradedFlags).toEqual({
      strictFrozenReadOnly: false,
      roleReadOnly: true,
      effectiveReadOnly: true,
    })

    // 2. Claude turn policy keeps bypassPermissions under Full access when roleReadOnly (Bash/MCP active, Write/Edit hook-denied).
    const claudePolicy = resolveClaudeTurnPolicy(
      {
        runId: randomUUID(),
        sessionId: randomUUID(),
        roleId: LEAD_ROLE_ID,
        roleCapability: 'write',
        turnWriteAccess: 'read_only',
        strictFrozenReadOnly: false,
        permissionMode: 'full',
        cwd: process.cwd(),
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: randomUUID(),
          message: { id: randomUUID(), content: 'Check CI via Bash' },
          comments: [],
        },
      },
      false,
    )
    expect(claudePolicy.strictFrozenReadOnly).toBe(false)
    expect(claudePolicy.roleReadOnly).toBe(true)
    expect(claudePolicy.effectivePermissionMode).toBe('full')

    // 3. Ephemeral lock notice explains temporary pause + available CLI without mutating sticky instructions.
    const lockPrompt = effectiveRoleInstructions('Keep answers terse.', true, false, {
      isLead: true,
      temporaryCheckoutLock: true,
    })
    expect(lockPrompt).toContain('Keep answers terse.')
    expect(lockPrompt).toContain('Temporary checkout file-edit lock')
    expect(lockPrompt).toContain('shell commands')
    expect(lockPrompt).not.toContain('Read-only role boundary')

    const normalReadOnlyPrompt = effectiveRoleInstructions('Keep answers terse.', true, false, {
      isLead: false,
    })
    expect(normalReadOnlyPrompt).toContain('Read-only role boundary')
    expect(normalReadOnlyPrompt).not.toContain('Temporary checkout file-edit lock')
  })

  it('Module 2 Review F1/F2: scopes describeActiveBlocker strictly to current_session without leaking external sessions and flags non-write-inheritable background Lead leases', async () => {
    const { WorkspaceWriteLeaseCoordinator } =
      await import('./coordinators/workspace-write-lease-coordinator.js')
    const { workspaceIdentity } = await import('../session-workspace/workspace-identity.js')
    const { realpathSync } = await import('node:fs')
    const dir = await mkdtemp(join(tmpdir(), 'pact-m2-review-'))
    try {
      const root = realpathSync(dir)
      const identity = workspaceIdentity(root)
      const sessionA = { id: randomUUID(), title: 'Initial title', status: 'idle', projectId: 'p1' }
      const sessionB = {
        id: randomUUID(),
        title: 'Viewer session',
        status: 'idle',
        projectId: 'p1',
      }
      const sessionsById = new Map<string, typeof sessionA>([
        [sessionA.id, sessionA],
        [sessionB.id, sessionB],
      ])
      const leaseRow = {
        runId: randomUUID(),
        effectRunId: null as string | null,
        sessionId: sessionA.id,
        ...identity,
      }
      const ownerRun = {
        id: leaseRow.runId,
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        executorId: 'exec-1',
      }
      let backgroundCapable: boolean | undefined = undefined
      const fakeCore: any = {
        disposed: false,
        interestedSessionIds: new Set([sessionB.id]),
        sessions: { find: (id: string) => sessionsById.get(id) },
        projects: { find: () => ({ id: 'p1', kind: 'git', directoryPath: root }) },
        resolveSessionWorkspaceRoot: () => ({ effectiveCwd: root }),
        activeExecutions: { getByRunId: () => undefined },
        nativeObservations: new Map([
          [ownerRun.id, { adapter: { backgroundWriteCapable: () => backgroundCapable } }],
        ]),
        gate: { nativeQuitSealed: () => false },
        interactions: { scheduleNativeTitleSync: vi.fn<(sessionId: string) => void>() },
        conversations: {
          writes: {
            owners: () => [leaseRow],
            retireRecovered: () => [leaseRow],
            retireRecoveredForSession: (sid: string) => (sid === sessionA.id ? [leaseRow] : []),
          },
          findRun: (id: string) => (id === ownerRun.id ? ownerRun : undefined),
          metadataPatch: (id: string) => ({ sessionId: id }),
        },
        publish: () => undefined,
      }
      const writes = new WorkspaceWriteLeaseCoordinator(fakeCore)
      fakeCore.writes = writes

      // External session B on the same checkout must NOT get a write-lease blocker strip,
      // while physical mutation / checkout writer checks still observe session A's active lease.
      expect(writes.describeActiveBlocker(sessionB.id)).toBeNull()
      expect(writes.sessionWriteBlocked(sessionB.id)).toBe(false)
      expect(writes.checkoutWriterActive(sessionB.id)).toBe(true)
      expect(writes.workspaceMutationBlocked(sessionB.id)).toBe(true)

      // F2: Codex/AGY (backgroundWriteCapable === undefined) -> current_session strip.
      backgroundCapable = undefined
      expect(writes.describeActiveBlocker(sessionA.id)).toEqual({ scope: 'current_session' })
      // F2: Claude write-inheritable background (=== true) -> null (no false lock strip).
      backgroundCapable = true
      expect(writes.describeActiveBlocker(sessionA.id)).toBeNull()
      // F2: Claude non-inheritable background (=== false) -> current_session strip.
      backgroundCapable = false
      expect(writes.describeActiveBlocker(sessionA.id)).toEqual({ scope: 'current_session' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('R08: disallows PowerShell in strict Claude read-only toolsets only, and injects ephemeral strict synthesis notice in promptMessages without altering session reuse config', async () => {
    const { CLAUDE_READ_ONLY_DISALLOWED_TOOLS, buildClaudeReadOnlySubagentDefinitions } =
      await import('./collaboration-prompt.js')
    const { promptMessages } = await import('./claude/permissions-and-settings.js')

    expect(CLAUDE_READ_ONLY_DISALLOWED_TOOLS).toContain('PowerShell')
    expect(CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS).not.toContain('PowerShell')
    const subagents = buildClaudeReadOnlySubagentDefinitions()
    for (const def of Object.values(subagents)) {
      expect(def.disallowedTools).toContain('PowerShell')
    }

    const collectPromptText = async (
      overrides: Partial<Parameters<typeof promptMessages>[0]>,
      freshness?: Parameters<typeof promptMessages>[0]['promptEnvelope']['workspaceFreshness'],
    ) => {
      const sessionId = randomUUID()
      const input: Parameters<typeof promptMessages>[0] = {
        runId: randomUUID(),
        sessionId,
        roleId: LEAD_ROLE_ID,
        roleCapability: 'write',
        turnWriteAccess: 'read_only',
        strictFrozenReadOnly: true,
        runPurpose: 'delegation_synthesis',
        permissionMode: 'full',
        cwd: process.cwd(),
        model: null,
        effort: null,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          message: { id: randomUUID(), content: 'Synthesize advisor result' },
          comments: [],
          ...(freshness ? { workspaceFreshness: freshness } : {}),
        },
        ...overrides,
      }
      const chunks: string[] = []
      for await (const msg of promptMessages(input, 'claude-sess-1', () => true)) {
        const content = msg.message.content
        if (typeof content === 'string') {
          chunks.push(content)
        } else if (Array.isArray(content)) {
          for (const part of content) {
            if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string')
              chunks.push(part.text)
          }
        }
      }
      return chunks.join('\n')
    }

    // 1. Freshness-narrowed strict synthesis (write roles still in compactRoster) -> omits file-editing delegation restriction wording.
    const freshnessNotice = await collectPromptText(
      {},
      {
        provenance: 'untrusted_workspace',
        coverage: 'complete',
        paths: [{ path: 'src/app.ts', source: 'external_or_unknown' }],
        reports: [],
        writerActive: false,
        diff: '',
      },
    )
    expect(freshnessNotice).toContain('Bash, PowerShell, and direct file-editing tools')
    expect(freshnessNotice).not.toContain('and file-editing delegations')
    expect(freshnessNotice).toContain('workspace files changed')

    // 1b. Restricted-turn compactRoster (write roles disabled) -> mentions file-editing delegations unavailable too.
    const restrictedDelegationNotice = await collectPromptText({
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId: randomUUID(),
        message: { id: randomUUID(), content: 'Synthesize frozen result' },
        comments: [],
        compactRoster:
          'Available read-only roles for this restricted turn (file-editing roles disabled on this turn):',
      },
    })
    expect(restrictedDelegationNotice).toContain(
      'Bash, PowerShell, direct file-editing tools, and file-editing delegations',
    )

    // 2. Writer-active strict synthesis -> explains workspace file-edit lock.
    const writerNotice = await collectPromptText(
      {},
      {
        provenance: 'untrusted_workspace',
        coverage: 'complete',
        paths: [],
        reports: [],
        writerActive: true,
        diff: '',
      },
    )
    expect(writerNotice).toContain('holds the file-edit lock for this workspace')

    // 3. Default paused strict synthesis -> explains normal permissions resume on next user message.
    const defaultNotice = await collectPromptText({})
    expect(defaultNotice).toContain('normal permissions resume on the user’s next message')

    // 4. Writable or non-strict synthesis -> NO strict synthesis notice injected.
    const writableText = await collectPromptText({
      turnWriteAccess: 'write',
      strictFrozenReadOnly: false,
    })
    expect(writableText).not.toContain('This synthesis turn is restricted to read-only inspection')
  })
})
