/* oxlint-disable vitest/no-conditional-expect -- Each native scenario asserts its offered actions and exact raw response. */
import { query, getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type { NativePermissionRequest } from '@pact/contracts'

import { ClaudeAgentAdapter } from './claude-agent-adapter'
import { permissionHandler } from './claude/permissions-and-settings'
import { NativePermissionWait } from './native-permission-wait'

it('drains one MiB of synthetic stderr before a real SDK interrupt and exact actor close without model traffic', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-claude-stderr-'))
  const executable = join(directory, 'fixture.mjs')
  const factsPath = join(directory, 'facts.json')
  // This stream-json program only echoes initialization and User/interrupt receipts.
  // It cannot authenticate, load native settings, run tools or contact any model.
  await writeFile(
    executable,
    `
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
const factsPath = ${JSON.stringify(factsPath)}
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
const facts = { pid: process.pid, userInputs: 0, interrupts: 0, stderrBytes: 0, modelCalls: 0, toolCalls: 0, stage: 'starting' }
const save = () => writeFileSync(factsPath, JSON.stringify(facts))
let user
const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  const message = JSON.parse(line)
  if (message.type === 'control_request' && message.request.subtype === 'interrupt') {
    facts.interrupts += 1
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
    send({ type: 'result', subtype: 'error_during_execution', session_id: user.session_id, uuid: 'interrupt-result', user_message_uuid: user.uuid, user_message_uuids: [user.uuid], is_error: true, terminal_reason: 'aborted_tools', errors: ['Interrupted'], duration_ms: 1, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [] })
    facts.stage = 'interrupted'
    save()
    lines.close()
    process.stdin.destroy()
    break
  } else if (message.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {}, hooks_applied: true }, pending_permission_requests: [], pending_user_dialog_requests: [] } })
  } else if (message.type === 'user') {
    user = message
    facts.userInputs += 1
    facts.stage = 'writing-stderr'
    save()
    send({ type: 'user', uuid: user.uuid, user_message_uuid: user.uuid, session_id: user.session_id, parent_tool_use_id: null, message: user.message })
    const chunk = Buffer.alloc(16 * 1024, 's')
    for (let index = 0; index < 64; index += 1) {
      const accepted = process.stderr.write(chunk)
      facts.stderrBytes += chunk.length
      if (!accepted) await once(process.stderr, 'drain')
    }
    facts.stage = 'stderr-drained'
    save()
  }
}
`,
    { mode: 0o700 },
  )
  let actor: ChildProcess | undefined
  const close = Promise.withResolvers<{ pid: number | undefined; code: number | null }>()
  const ownedSpawn = vi.fn<
    (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  >((command, args, options) => {
    if (!args.includes(executable)) throw new Error('Only the owned synthetic program may run.')
    const child = spawn(command, args, options)
    actor = child
    child.once('close', (code) => close.resolve({ pid: child.pid, code }))
    return child
  })
  const metadata = vi.fn<typeof getSessionInfo>(async () => undefined)
  const adapter = new ClaudeAgentAdapter(executable, {
    query,
    getSessionInfo: metadata,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This observer forwards the Adapter's exact three-argument spawn call and returns its real child.
    spawn: ownedSpawn as unknown as typeof spawn,
  })
  const controller = new AbortController()
  const evidence =
    vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['lifecycle']>['recordNativeEvidence']
      >
    >()
  const archived =
    vi.fn<
      NonNullable<NonNullable<NonNullable<AgentRunInput['host']>['effects']>['recordArchivedEvent']>
    >()
  const runId = crypto.randomUUID(),
    sessionId = crypto.randomUUID()
  const outcome = (async () => {
    for await (const event of adapter.run(
      {
        runId,
        sessionId,
        cwd: directory,
        model: null,
        effort: null,
        permissionMode: 'ask',
        peerAssistanceAllowed: false,
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId,
          message: { id: crypto.randomUUID(), content: 'Synthetic zero-model stderr transport' },
          comments: [],
        },
        host: {
          lifecycle: {
            recordNativeEvidence: evidence,
          },
          effects: {
            recordArchivedEvent: archived,
          },
        },
      },
      controller.signal,
    ))
      void event
  })().catch((error: unknown) => error)
  try {
    await vi.waitFor(
      async () => {
        const facts: unknown = JSON.parse(await readFile(factsPath, 'utf8'))
        expect(facts).toMatchObject({
          stage: 'stderr-drained',
          stderrBytes: 1024 * 1024,
          userInputs: 1,
        })
      },
      { timeout: 3_000 },
    )
    controller.abort()
    await expect(outcome).resolves.toMatchObject({ kind: 'unknown_delivery' })
    await vi.waitFor(() =>
      expect(evidence).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ended',
          outcome: 'interrupted',
          identity: expect.objectContaining({ runId, requestId: runId }),
        }),
      ),
    )
    await vi.waitFor(() =>
      expect(adapter.diagnostics()).toEqual({ activeQueries: 0, activeSessions: 0 }),
    )
    expect(await close.promise).toMatchObject({ pid: actor!.pid, code: 0 })
    expect(adapter.hasActiveBackgroundWork(runId)).toBe(false)
    expect(JSON.parse(await readFile(factsPath, 'utf8'))).toMatchObject({
      stage: 'interrupted',
      userInputs: 1,
      interrupts: 1,
      stderrBytes: 1024 * 1024,
      modelCalls: 0,
      toolCalls: 0,
    })
    expect(ownedSpawn).toHaveBeenCalledOnce()
    expect(metadata).not.toHaveBeenCalled()
    expect(JSON.stringify([evidence.mock.calls, archived.mock.calls])).not.toContain('s'.repeat(32))
  } finally {
    // On a failed pre-fix reproducer, stop only this test's synthetic actor.
    if (actor && actor.exitCode === null) actor.kill('SIGTERM')
    await adapter.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}, 10_000)

it.each([
  'approval',
  'question',
  'form',
  'url',
  'abort',
  'decline',
  'session-rule',
  'user-rule',
  'project-rule',
  'local-rule',
  'cli-rule',
  'mixed-rules',
  'forged-rule',
] as const)(
  'encodes %s through the real SDK control-response protocol without running a native tool',
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-claude-control-'))
    const executable = join(directory, 'fixture.mjs')
    const factsPath = join(directory, 'response.json')
    // This executable implements only synthetic stream-json. It cannot load
    // native settings, authenticate, execute a Tool or contact a model.
    await writeFile(
      executable,
      `
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
const kind = ${JSON.stringify(kind)}
const factsPath = ${JSON.stringify(factsPath)}
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
const lines = createInterface({ input: process.stdin })
let user
for await (const line of lines) {
  const message = JSON.parse(line)
  if (message.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {}, hooks_applied: true }, pending_permission_requests: [], pending_user_dialog_requests: [] } })
  } else if (message.type === 'user') {
    user = message
    send({ type: 'system', subtype: 'init', session_id: user.session_id, uuid: 'init', cwd: process.cwd(), tools: [], mcp_servers: [], model: 'fixture', permissionMode: 'default', slash_commands: [], output_style: 'default', apiKeySource: 'none', claude_code_version: 'fixture', skills: [], plugins: [] })
    const rule = destination => ({ type: 'addRules', destination, behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'fixture-only' }] })
    const destinations = { 'session-rule': 'session', 'user-rule': 'userSettings', 'project-rule': 'projectSettings', 'local-rule': 'localSettings', 'cli-rule': 'cliArg', 'forged-rule': 'userSettings' }
    const suggestions = kind === 'mixed-rules' ? [rule('session'), rule('userSettings')] : destinations[kind] ? [rule(destinations[kind])] : []
    const request = kind === 'form' || kind === 'url'
      ? { subtype: 'elicitation', mcp_server_name: 'fixture', message: 'Fixture input', mode: kind === 'url' ? 'url' : 'form', ...(kind === 'url' ? { url: 'https://example.test/authorize', elicitation_id: 'fixture-auth' } : { requested_schema: { type: 'object', properties: { choice: { type: 'string' } }, required: ['choice'] } }) }
      : { subtype: 'can_use_tool', tool_name: kind === 'question' ? 'AskUserQuestion' : 'Bash', tool_use_id: 'fixture-tool', permission_suggestions: suggestions, input: kind === 'question' ? { questions: [{ question: 'Fixture question?', header: 'Fixture', options: [{ label: 'One', description: 'One option' }, { label: 'Two', description: 'Two option' }], multiSelect: false }] } : { command: 'fixture-only' } }
    send({ type: 'control_request', request_id: 'fixture-control', request })
    if (kind === 'abort') send({ type: 'control_cancel_request', request_id: 'fixture-control' })
  } else if (message.type === 'control_response' && message.response.request_id === 'fixture-control') {
    writeFileSync(factsPath, JSON.stringify(message.response))
    send({ type: 'result', subtype: 'success', session_id: user.session_id, uuid: 'result', user_message_uuid: user.uuid, user_message_uuids: [user.uuid], result: 'Fixture finished', is_error: false, duration_ms: 1, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [], stop_reason: 'end_turn' })
    break
  }
}
`,
      { mode: 0o700 },
    )
    const adapter = new ClaudeAgentAdapter(executable)
    const requestPermission = vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestPermission']
      >
    >(async (_request, signal) => {
      if (kind === 'abort')
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) reject(new Error('Interrupted'))
          else
            signal.addEventListener('abort', () => reject(new Error('Interrupted')), {
              once: true,
            })
        })
      if (kind === 'decline') return 'decline' as const
      if (kind === 'session-rule') {
        expect(_request.actions?.map((action) => action.id)).toContain('native-updates')
        return 'native-updates'
      }
      if (kind.endsWith('-rule') || kind === 'mixed-rules') {
        expect(_request.actions?.map((action) => action.id)).not.toContain('native-updates')
        return kind === 'forged-rule' ? 'native-updates' : 'allow'
      }
      throw new Error('Expired fixture callback; token=never-export-this')
    })
    const requestUserInput = vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestUserInput']
      >
    >(async () => {
      throw new Error('Expired fixture input')
    })
    try {
      const sessionId = crypto.randomUUID()
      for await (const event of adapter.run(
        {
          runId: crypto.randomUUID(),
          sessionId,
          cwd: directory,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            sessionId,
            message: { id: crypto.randomUUID(), content: 'Synthetic control request' },
            comments: [],
          },
          model: null,
          effort: null,
          permissionMode: 'ask',
          peerAssistanceAllowed: false,
          host: {
            interactions: {
              requestPermission,
              requestUserInput,
            },
          },
        },
        new AbortController().signal,
      ))
        void event
      const response: unknown = JSON.parse(await readFile(factsPath, 'utf8'))
      const ruleAllowed =
        (kind.endsWith('-rule') && kind !== 'forged-rule') || kind === 'mixed-rules'
      const expected =
        kind === 'decline'
          ? { subtype: 'success', response: { behavior: 'deny' } }
          : ruleAllowed
            ? { subtype: 'success', response: { behavior: 'allow' } }
            : { subtype: 'error' }
      expect(response).toMatchObject(expected)
      expect(JSON.stringify(response)).not.toContain('never-export-this')
      if (!ruleAllowed) expect(JSON.stringify(response)).not.toContain('"behavior":"allow"')
      if (kind === 'session-rule')
        expect(response).toMatchObject({
          response: { updatedPermissions: [{ destination: 'session' }] },
        })
      else expect(JSON.stringify(response)).not.toContain('updatedPermissions')
      await vi.waitFor(() => expect(adapter.diagnostics().activeQueries).toBe(0))
    } finally {
      await adapter.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it('Phase 5 D10 (R24): Claude approval cards surface complete redacted tool targets and disable Allow when targets are missing or exceed budget', async () => {
  const cwd = '/tmp/pact-claude-d10'
  const seen: Omit<NativePermissionRequest, 'id' | 'createdAt'>[] = []
  let nextDecision: string = 'allow'
  const requestPermission = vi.fn<
    NonNullable<
      NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestPermission']
    >
  >(async (req) => {
    seen.push(req)
    return nextDecision
  })
  const wait = new NativePermissionWait()
  const controller = new AbortController()
  const handler = permissionHandler(
    {
      cwd,
      permissionMode: 'ask',
      requestPermission,
    },
    controller.signal,
    wait,
  )
  const opts = (toolUseID: string) => ({
    signal: controller.signal,
    toolUseID,
    requestId: `req-${toolUseID}`,
  })

  // 1. Skill, WebFetch, WebSearch, NotebookEdit, Read/Glob/Grep, Task/Agent (with multi-KB prompt!)
  await expect(
    handler('Skill', { skill: 'review-pr', args: '--strict' }, opts('t-skill')),
  ).resolves.toMatchObject({ behavior: 'allow' })
  await expect(
    handler(
      'WebFetch',
      { url: 'https://user:supersecret@example.test/docs', prompt: 'Summarize API' },
      opts('t-webfetch'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })
  await expect(
    handler(
      'WebSearch',
      { query: 'pact permissions', allowed_domains: ['docs.example.test'] },
      opts('t-websearch'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })
  await expect(
    handler(
      'NotebookEdit',
      { notebook_path: '/tmp/pact-claude-d10/nb.ipynb', edit_mode: 'replace' },
      opts('t-nb'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })
  await expect(
    handler(
      'Agent',
      {
        subagent_type: 'Explore',
        description: 'Inspect permission flow',
        isolation: 'worktree',
        model: 'haiku',
        prompt: 'x'.repeat(6000),
      },
      opts('t-agent'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })
  const syntheticApiKey = ['synthetic', 'key', '123'].join('-')
  await expect(
    handler(
      'mcp__github__list_issues',
      {
        repo: 'pact',
        apiKey: syntheticApiKey,
        nested: {
          authorization: 'Bearer tok-secret-456',
          cookie: 'session=secret-cookie',
          pemPrivateKey: 'KEY-'.repeat(25_000),
          optionalFlag: undefined,
        },
      },
      opts('t-mcp'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })

  expect(seen[0]?.detail).toContain('Skill: review-pr')
  expect(seen[0]?.detail).toContain('Arguments: --strict')
  expect(seen[1]?.detail).toContain('URL: https://[redacted]@example.test/docs')
  expect(seen[1]?.detail).toContain('Prompt: Summarize API')
  expect(seen[1]?.detail).not.toContain('supersecret')
  expect(seen[2]?.detail).toContain('Query: pact permissions')
  expect(seen[2]?.detail).toContain('Allowed domains: ["docs.example.test"]')
  expect(seen[3]?.detail).toContain('Notebook: /tmp/pact-claude-d10/nb.ipynb')
  expect(seen[3]?.detail).toContain('Edit mode: replace')
  expect(seen[4]?.detail).toContain('Subagent: Explore')
  expect(seen[4]?.detail).toContain('Description: Inspect permission flow')
  expect(seen[4]?.detail).toContain('Isolation: worktree')
  expect(seen[4]?.detail).toContain('Model: haiku')
  expect(seen[4]?.actions?.some((a) => a.kind === 'allow')).toBe(true)
  expect(seen[5]?.detail).toContain('MCP server: github')
  expect(seen[5]?.detail).toContain('MCP tool: list_issues')
  expect(seen[5]?.detail).toContain('"repo":"pact"')
  expect(seen[5]?.detail).toContain('"apiKey":"[redacted]"')
  expect(seen[5]?.detail).toContain('"authorization":"[redacted]"')
  expect(seen[5]?.detail).toContain('"cookie":"[redacted]"')
  expect(seen[5]?.detail).toContain('"pemPrivateKey":"[redacted]"')
  expect(seen[5]?.detail).not.toContain(syntheticApiKey)
  expect(seen[5]?.detail).not.toContain('tok-secret-456')
  expect(seen[5]?.detail).not.toContain('secret-cookie')

  // 2. Missing required targets -> decline/cancel ONLY (no allow/rule), defaultToNo: true
  nextDecision = 'decline'
  await expect(handler('Bash', { command: '   ' }, opts('t-missing-cmd'))).resolves.toMatchObject({
    behavior: 'deny',
  })
  await expect(handler('WebFetch', {}, opts('t-missing-url'))).resolves.toMatchObject({
    behavior: 'deny',
  })
  await expect(handler('Skill', {}, opts('t-missing-skill'))).resolves.toMatchObject({
    behavior: 'deny',
  })
  await expect(handler('mcp__broken', { x: 1 }, opts('t-broken-mcp'))).resolves.toMatchObject({
    behavior: 'deny',
  })
  for (const card of seen.slice(6, 10)) {
    expect(card.defaultToNo).toBe(true)
    expect(card.actions?.map((a) => a.kind)).toEqual(['decline', 'cancel'])
  }

  // 3. Over-budget detail (>4096 bytes) -> decline/cancel ONLY, and forged 'allow' is rejected
  await expect(
    handler('Bash', { command: `echo ${'a'.repeat(5000)}` }, opts('t-overlong')),
  ).resolves.toMatchObject({ behavior: 'deny' })
  const overlongCard = seen[10]
  expect(overlongCard?.defaultToNo).toBe(true)
  expect(overlongCard?.actions?.map((a) => a.kind)).toEqual(['decline', 'cancel'])
  expect(overlongCard?.detail).toContain('exceed the display budget')

  nextDecision = 'allow'
  await expect(
    handler('Bash', { command: `echo ${'b'.repeat(5000)}` }, opts('t-forged-allow')),
  ).rejects.toThrow(/did not receive a current user decision/u)

  // 4. Round-1 F1/F4/A4a regressions:
  //    - operationId (+53 B) counted in 4096 B schema budget check so boundary payloads degrade instead of throwing in coordinator
  //    - URI/multi-cookie/non-Bearer Authorization/compound CLI flags/-u user:pass redacted while git push -u / diff -u / LS { path: undefined } stay valid
  const { nativePermissionRequestSchema } = await import('@pact/contracts')
  nextDecision = 'decline'
  await expect(
    handler('Bash', { command: 'x'.repeat(3670) }, opts('t-boundary-opid')),
  ).resolves.toMatchObject({ behavior: 'deny' })
  const boundaryCard = seen[12]!
  expect(
    nativePermissionRequestSchema.safeParse({
      ...boundaryCard,
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    }).success,
  ).toBe(true)

  nextDecision = 'allow'
  await expect(
    handler(
      'Bash',
      {
        command: [
          ['curl', '-u', ['alice', 's3cr3t'].join(':')].join(' '),
          '-H "Cookie: theme=dark; sid=tok_cookie_999" -H "Authorization: ApiKey sk_live_xyz"',
          '--client-secret my_client_sec --refresh-token my_ref_tok',
          'postgres://admin:pg_pass@db.internal/app redis://:redis_pass@127.0.0.1:6379',
          'https://ghp_secret_tok@github.com/org/repo.git && git push -u origin main && diff -u a.ts b.ts',
        ].join(' '),
      },
      opts('t-redact-extended'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })
  const redactDetail = seen[13]?.detail ?? ''
  for (const leaked of [
    's3cr3t',
    'tok_cookie_999',
    'sk_live_xyz',
    'my_client_sec',
    'my_ref_tok',
    'pg_pass',
    'redis_pass',
    'ghp_secret_tok',
  ]) {
    expect(redactDetail).not.toContain(leaked)
  }
  expect(redactDetail).toContain('git push -u origin main')
  expect(redactDetail).toContain('diff -u a.ts b.ts')

  await expect(handler('LS', { path: undefined }, opts('t-ls-undef'))).resolves.toMatchObject({
    behavior: 'allow',
  })

  // 5. Final Gate S2-5 & S2-6 regressions:
  //    - S2-5: Glob/Grep with path only (missing required pattern) MUST disable Allow/rule; pattern without path stays valid.
  //    - S2-6: plain queries ('basic authentication', 'token limit') and URL non-secret query params (&repo=pact#top) MUST NOT be corrupted.
  nextDecision = 'decline'
  await expect(
    handler('Glob', { path: '/tmp/pact-claude-d10' }, opts('t-glob-nopat')),
  ).resolves.toMatchObject({ behavior: 'deny' })
  await expect(
    handler('Grep', { path: '/tmp/pact-claude-d10' }, opts('t-grep-nopat')),
  ).resolves.toMatchObject({ behavior: 'deny' })
  for (const card of seen.slice(15, 17)) {
    expect(card.defaultToNo).toBe(true)
    expect(card.actions?.map((a) => a.kind)).toEqual(['decline', 'cancel'])
  }

  nextDecision = 'allow'
  await expect(handler('Glob', { pattern: '**/*.ts' }, opts('t-glob-ok'))).resolves.toMatchObject({
    behavior: 'allow',
  })
  await expect(
    handler('WebSearch', { query: 'basic authentication and token limit' }, opts('t-s26-query')),
  ).resolves.toMatchObject({ behavior: 'allow' })
  await expect(
    handler(
      'WebFetch',
      { url: 'https://api.example.test/v1?api_key=sk_secret_99&repo=pact#docs' },
      opts('t-s26-url'),
    ),
  ).resolves.toMatchObject({ behavior: 'allow' })
  // Final Gate S2-R2-1: Non-URL unquoted values containing '#' or '&' MUST be redacted completely
  // without leaking fragments/tails, while URL query params still preserve '&repo=pact#docs'.
  await expect(
    handler('Bash', { command: 'PASSWORD=foo#bar&baz echo ok' }, opts('t-s2r21-nonurl')),
  ).resolves.toMatchObject({ behavior: 'allow' })
  expect(seen[18]?.detail).toContain('Query: basic authentication and token limit')
  expect(seen[18]?.detail).not.toContain('[redacted]')
  expect(seen[19]?.detail).toContain(
    'URL: https://api.example.test/v1?api_key=[redacted]&repo=pact#docs',
  )
  expect(seen[19]?.detail).not.toContain('sk_secret_99')
  expect(seen[20]?.detail).toContain('PASSWORD=[redacted] echo ok')
  expect(seen[20]?.detail).not.toContain('foo')
  expect(seen[20]?.detail).not.toContain('bar')
  expect(seen[20]?.detail).not.toContain('baz')
})

it.each(['writable', 'roleReadOnly', 'strictFrozenReadOnly'] as const)(
  'Phase 5 R25: Claude Full access emits zero tool-approval prompts for %s while keeping AskUserQuestion',
  async (roleState) => {
    const cwd = '/tmp/pact-claude-r25'
    const requestPermission = vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestPermission']
      >
    >(async () => 'allow')
    const requestUserInput = vi.fn<
      NonNullable<
        NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestUserInput']
      >
    >(async (req) => ({
      action: 'accept',
      values: { [req.fields[0]!.id]: 'Yes' },
    }))
    const controller = new AbortController()
    const handler = permissionHandler(
      {
        cwd,
        permissionMode: 'full',
        readOnly: roleState !== 'writable',
        strictFrozenReadOnly: roleState === 'strictFrozenReadOnly',
        roleReadOnly: roleState === 'roleReadOnly',
        allowAskUserQuestion: true,
        requestPermission,
        requestUserInput,
      },
      controller.signal,
      new NativePermissionWait(),
    )

    // Tool callbacks under Full access MUST NEVER call requestPermission
    await handler(
      'Bash',
      { command: 'echo hi' },
      { signal: controller.signal, toolUseID: 't-1', requestId: 'req-t-1' },
    )
    await handler(
      'Write',
      { file_path: `${cwd}/a.ts` },
      { signal: controller.signal, toolUseID: 't-2', requestId: 'req-t-2' },
    )
    expect(requestPermission).not.toHaveBeenCalled()

    // Non-permission user question form STILL reaches requestUserInput when interactive
    const qResult = await handler(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Confirm choice?',
            header: 'Q1',
            options: [
              { label: 'Yes', description: 'Proceed' },
              { label: 'No', description: 'Stop' },
            ],
            multiSelect: false,
          },
        ],
      },
      { signal: controller.signal, toolUseID: 't-q', requestId: 'req-t-q' },
    )
    expect(requestPermission).not.toHaveBeenCalled()
    expect(requestUserInput).toHaveBeenCalledOnce()
    expect(qResult).toMatchObject({ behavior: 'allow' })
  },
)
