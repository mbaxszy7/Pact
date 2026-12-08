import type { query as claudeQueryFn, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { AgentDelegationEnqueueInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  collaborationTaskSchema,
  defaultBuiltInAdvisorRole,
  encodeBoundedOpenPlanCallKey,
  encodeBoundedOpenPlanProgressToken,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { AgyAcpConnectionPool } from './agy-acp-connection.js'
import {
  AgyAgentAdapter,
  buildAgyPactMcpServerName,
  buildAgyTieredMcpServerName,
} from './agy-agent-adapter.js'
import { configureAgyStorageChildScriptForTesting } from './agy-storage-runner.js'
import { buildCompactArgsFingerprint } from './agy/frame-validator.js'
import { McpCallCorrelator } from './agy/mcp-correlator.js'
import { ClaudeAgentAdapter } from './claude-agent-adapter.js'
import { CodexAgentAdapter } from './codex-agent-adapter.js'
import { applyCodexWorkflowMcpToolCall } from './codex/types.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { nativeWorkerFixture } from './native-workers-fixture.test-support.js'
import { PactPeerToolServer } from './pact-peer-tool-server.js'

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
    expect(advisorOpts?.tools).toEqual([
      'Read',
      'Grep',
      'Glob',
      'LS',
      'WebSearch',
      'WebFetch',
      'Agent',
    ])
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
      expect(def.tools).toEqual(['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch'])
      expect(def.disallowedTools).toEqual(
        expect.arrayContaining(['Bash', 'Write', 'Edit', 'Agent', 'mcp__*']),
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
      expect(planOpts?.disallowedTools).toEqual(['Agent'])
      expect(planOpts?.agents).toBeUndefined()
      expect(planOpts?.tools).toEqual([
        'Read',
        'Grep',
        'Glob',
        'LS',
        'WebSearch',
        'WebFetch',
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
          result: { userAgent: 'codex_cli_rs/0.167.0' },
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
              ? buildAgyPactMcpServerName(started.run.id)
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
          resolved: expect.objectContaining({
            plan: expect.objectContaining({ text: '# Recovered legacy_pact_peer' }),
          }),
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
          // Version '0.167.0' supports verified native turn root metadata for fail-closed delegate_role.
          harness.send({
            jsonrpc: '2.0',
            id,
            result: { userAgent: 'codex_cli_rs/0.167.0' },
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
                    sandbox: { type: 'workspaceWrite', networkAccess: false },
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
                    sandbox: { type: 'workspaceWrite', networkAccess: false },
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
          },
          new AbortController().signal,
        ),
      )
      expect(firstTurnToolsList).toContain('delegate_role')
      expect(firstTurnDelegateError).toBe(true)

      // 2. Lead Turn 2 (resumes th-lead-owner with enqueueDelegation on 0.167.0):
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
      await collectEvents(
        adapter.run(
          {
            runId: randomUUID(),
            sessionId,
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'read_only',
            subagentDepth: 0,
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
          harness.send({ jsonrpc: '2.0', id, result: { userAgent: 'codex_cli_rs/0.167.0' } })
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
                      sandbox: { type: 'workspaceWrite', networkAccess: false },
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
      () => ({
        source: 'cutoff',
        offset: 0,
        nextOffset: null,
        totalBytes: 5,
        complete: true,
        text: 'hello',
      }),
      { runId, grant },
      undefined,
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
})
