import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

import type { CollaborationSourceReadResult } from '../../packages/contracts/src/index.js'

import { serializeAgentPromptEnvelope } from '../../packages/agent-runtime/src/index.js'
import { assembleFrozenBatch } from './frozen-batch-evidence.js'
import { readCodexNativeDefaults, readNativeEvidence } from './real-native-evidence.js'
import { sourceReadFailureScript } from './source-read-failure-diagnostics.js'

test('Native exec evidence reads literal templates without evaluating dynamic or tagged scripts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-template-evidence-'))
  try {
    const path = join(root, 'native.jsonl')
    const command = 'node -e "console.log(\'marker\\n\')"'
    const scripts = [
      'await tools.exec_command({cmd: `' + command.replaceAll('\\', '\\\\') + '`});',
      'await tools.exec_command({cmd: `unproven ${globalThis.mustNotExecute()}`});',
      'await tools.exec_command({cmd: String.raw`unproven`});',
      'text("tools.exec_command({cmd: \'quoted prompt\'})");',
    ]
    await writeFile(
      path,
      scripts
        .map((input, index) =>
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'custom_tool_call', name: 'exec', call_id: `call-${index}`, input },
          }),
        )
        .join('\n') + '\n',
    )
    const evidence = await readNativeEvidence(path)
    expect(evidence.shellCommands).toEqual([command])
    expect(evidence.commandCalls).toEqual([{ command, callId: 'call-0' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each(['single-line', 'multiline-unicode'])(
  'Native syntax failure keeps safe location facts and still rejects before cleanup: %s',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'pact-native-syntax-facts-')),
      secret = 'controlled-private-source-grant-never-export',
      input =
        mode === 'single-line'
          ? `const value = {sourceReference:${JSON.stringify(secret)} offset:0}`
          : `const value = {\nsourceReference:${JSON.stringify(secret + ' 🐈 中文')}\noffset:0}`
    try {
      const path = join(root, 'native.jsonl')
      await writeFile(
        path,
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            namespace: 'functions',
            name: 'exec',
            call_id: 'syntax-call',
            input,
          },
        }) + '\n',
      )
      const failure: unknown = await readNativeEvidence(path).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(SyntaxError)
      if (!(failure instanceof SyntaxError)) throw Error('Expected strict native syntax rejection')
      const message = failure.message
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(2048)
      expect(message).not.toContain(input)
      expect(message).not.toContain(secret)
      expect(message).not.toContain('🐈')
      const facts = JSON.parse(message.slice(message.indexOf('{')))
      expect(facts).toMatchObject({
        version: 'pact-native-script-syntax-v1',
        inputSha256: createHash('sha256').update(input).digest('hex'),
        inputUtf8Bytes: Buffer.byteLength(input),
        reasonCode: 'UnexpectedToken',
        rawScriptOrParserMessageRetained: false,
      })
      expect(facts.offset).toBeGreaterThan(0)
      expect(facts.line).toBeGreaterThanOrEqual(1)
      expect(facts.characters.length).toBeGreaterThan(0)
      expect(facts.characters.length).toBeLessThanOrEqual(17)
      expect(Reflect.get(failure, 'cause')).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

// Counter mechanics only; these synthetic records never count as business evidence.
test('Native user-input counts exclude tool results, side chains and zero-query seeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-evidence-mechanics-'))
  try {
    const path = join(root, 'native.jsonl')
    const user = {
      type: 'user',
      sessionId: 'owned',
      uuid: 'accepted-request',
      message: {
        content: [
          {
            type: 'text',
            text: serializeAgentPromptEnvelope({
              version: 'pact-agent-prompt-v1',
              sessionId: 'owned',
              message: { id: 'accepted-message', content: 'accepted task shape' },
              comments: [],
            }),
          },
        ],
      },
    }
    await writeFile(
      path,
      [
        user,
        user,
        { ...user, message: { content: [{ type: 'tool_result', content: 'command result' }] } },
        {
          ...user,
          uuid: 'seed-request',
          message: { content: 'Frozen source: ' + JSON.stringify(user.message.content) },
        },
        { ...user, isSidechain: true },
        { ...user, shouldQuery: false },
        { type: 'event_msg', payload: { type: 'task_started' } },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n') + '\n',
    )
    const facts = await readNativeEvidence(path)
    expect(facts.claudeUserInputs).toBe(1)
    expect(facts.codexModelStarts).toBe(1)
    expect(facts.nativeIds).toEqual(new Set(['owned']))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Native configuration and Bash evidence comes from execution records, not user text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-evidence-mechanics-'))
  try {
    const path = join(root, 'native.jsonl')
    await writeFile(
      path,
      [
        {
          type: 'user',
          message: { content: JSON.stringify({ quotedAnswer: 'Generated answer\nwith "quotes"' }) },
        },
        { type: 'user', message: { content: 'Bash: print an effort, model=pretend' } },
        {
          type: 'assistant',
          message: {
            model: 'actual-assistant',
            content: [{ type: 'tool_use', name: 'Bash', input: { command: 'printf actual' } }],
          },
        },
        {
          type: 'turn_context',
          payload: { turn_id: 'native-turn', model: 'actual-codex', effort: 'high' },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'printf second' }),
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            input:
              'const r = await tools.exec_command({cmd: "printf third", yield_time_ms: 30000}); text(r.output)',
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    )
    const facts = await readNativeEvidence(path)
    expect(facts.containsText('Generated answer\nwith "quotes"')).toBe(true)
    expect(facts.assistantModels).toEqual(['actual-assistant'])
    expect(facts.shellCommands).toEqual(['printf actual', 'printf second', 'printf third'])
    expect(facts.toolNames).toEqual(['Bash', 'function_call:exec_command', 'custom_tool_call:exec'])
    expect(facts.commandCalls).toContainEqual({ command: 'printf third', yieldTimeMs: 30000 })
    expect(facts.codexTurnSettings).toEqual([
      {
        turnId: 'native-turn',
        model: 'actual-codex',
        effort: 'high',
        effortSource: 'effort',
        effortFields: {
          effort: { present: true, value: 'high' },
          reasoning_effort: { present: false },
        },
      },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Native turn-context evidence preserves omitted, explicit None and named effort fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-native-settings-evidence-'))
  try {
    const path = join(root, 'native.jsonl')
    const records = [
      {},
      { effort: null },
      { reasoning_effort: null },
      { effort: null, reasoning_effort: null },
      { effort: 'none' },
      { reasoning_effort: 'high' },
      { effort: 'model-defined-custom', reasoning_effort: 'model-defined-custom' },
    ]
    await writeFile(
      path,
      records
        .map((fields, index) =>
          JSON.stringify({
            type: 'turn_context',
            payload: { turn_id: `native-turn-${index}`, model: 'actual-codex', ...fields },
          }),
        )
        .join('\n') + '\n',
    )
    const facts = await readNativeEvidence(path)
    expect(facts.codexTurnSettings).toEqual([
      {
        turnId: 'native-turn-0',
        model: 'actual-codex',
        effort: null,
        effortSource: 'omitted',
        effortFields: { effort: { present: false }, reasoning_effort: { present: false } },
      },
      {
        turnId: 'native-turn-1',
        model: 'actual-codex',
        effort: null,
        effortSource: 'effort',
        effortFields: {
          effort: { present: true, value: null },
          reasoning_effort: { present: false },
        },
      },
      {
        turnId: 'native-turn-2',
        model: 'actual-codex',
        effort: null,
        effortSource: 'reasoning_effort',
        effortFields: {
          effort: { present: false },
          reasoning_effort: { present: true, value: null },
        },
      },
      {
        turnId: 'native-turn-3',
        model: 'actual-codex',
        effort: null,
        effortSource: 'both',
        effortFields: {
          effort: { present: true, value: null },
          reasoning_effort: { present: true, value: null },
        },
      },
      {
        turnId: 'native-turn-4',
        model: 'actual-codex',
        effort: 'none',
        effortSource: 'effort',
        effortFields: {
          effort: { present: true, value: 'none' },
          reasoning_effort: { present: false },
        },
      },
      {
        turnId: 'native-turn-5',
        model: 'actual-codex',
        effort: 'high',
        effortSource: 'reasoning_effort',
        effortFields: {
          effort: { present: false },
          reasoning_effort: { present: true, value: 'high' },
        },
      },
      {
        turnId: 'native-turn-6',
        model: 'actual-codex',
        effort: 'model-defined-custom',
        effortSource: 'both',
        effortFields: {
          effort: { present: true, value: 'model-defined-custom' },
          reasoning_effort: { present: true, value: 'model-defined-custom' },
        },
      },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Native evidence rejects malformed or conflicting effort fields instead of treating them as None', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-native-invalid-settings-'))
  try {
    const fields = [
      { effort: false },
      { effort: 0 },
      { effort: [] },
      { effort: {} },
      { effort: '' },
      { effort: '\n' },
      { effort: 'x'.repeat(241) },
      { reasoning_effort: 0 },
      { effort: false, reasoning_effort: 'high' },
      { effort: 'high', reasoning_effort: false },
      { effort: 'high', reasoning_effort: 'low' },
      { effort: null, reasoning_effort: 'high' },
      { effort: 'high', reasoning_effort: null },
    ]
    for (const [index, invalid] of fields.entries()) {
      const path = join(root, `invalid-${index}.jsonl`)
      // oxlint-disable-next-line no-await-in-loop -- Keep one bounded Native evidence read active and settled before cleanup.
      await writeFile(
        path,
        JSON.stringify({
          type: 'turn_context',
          payload: { turn_id: 'native-turn', model: 'actual-codex', ...invalid },
        }) + '\n',
      )
      // oxlint-disable-next-line no-await-in-loop -- A failed assertion must not leave sibling reads racing cleanup.
      await expect(readNativeEvidence(path)).rejects.toThrow(/Invalid Native|Conflicting Native/u)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Native settings observation rejects an invalid context structure or model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-native-invalid-context-'))
  try {
    const payloads = [null, [], {}, { model: null }, { model: '' }, { model: false }]
    for (const [index, payload] of payloads.entries()) {
      const path = join(root, `invalid-${index}.jsonl`)
      // oxlint-disable-next-line no-await-in-loop -- Keep this synthetic file and read under one settled owner.
      await writeFile(path, JSON.stringify({ type: 'turn_context', payload }) + '\n')
      // oxlint-disable-next-line no-await-in-loop -- A failed assertion must not leave sibling reads racing cleanup.
      await expect(readNativeEvidence(path)).rejects.toThrow(/Malformed Native|Invalid Native/u)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Native config/read ACK reports actual nullable or named defaults without retaining private fields', () => {
  expect(
    readCodexNativeDefaults({
      result: {
        config: { model: 'actual-codex', model_reasoning_effort: null, unrelated: 'do-not-retain' },
      },
    }),
  ).toEqual({
    model: 'actual-codex',
    effort: { source: 'model_reasoning_effort', present: true, value: null },
  })
  expect(
    readCodexNativeDefaults({
      result: { config: { model: null, model_reasoning_effort: 'model-defined-custom' } },
    }),
  ).toEqual({
    model: null,
    effort: { source: 'model_reasoning_effort', present: true, value: 'model-defined-custom' },
  })
  expect(
    readCodexNativeDefaults({
      result: { config: { model: 'actual-codex', model_reasoning_effort: 'none' } },
    }).effort.value,
  ).toBe('none')
})

test('Native default evidence requires a successful ACK with present, valid settings fields', () => {
  const valid = { model: 'actual-codex', model_reasoning_effort: null }
  const invalidReplies = [
    null,
    {},
    { config: valid },
    { result: null },
    { result: { config: [] } },
    { error: { code: -1, message: 'synthetic rejection' }, result: { config: valid } },
    { result: { config: { model: 'actual-codex' } } },
    { result: { config: { model_reasoning_effort: null } } },
    { result: { config: { ...valid, model: undefined } } },
    { result: { config: { ...valid, model: '' } } },
    ...[undefined, false, 0, [], {}, '', '\n', 'x'.repeat(241)].map((value) => ({
      result: { config: { ...valid, model_reasoning_effort: value } },
    })),
  ]
  for (const reply of invalidReplies)
    expect(() => readCodexNativeDefaults(reply)).toThrow(/Native config\/read|Invalid Native/u)
})

const evidenceSha = (value: string) => createHash('sha256').update(value).digest('hex')
const isEvidenceRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
function requiredEvidenceRecord(value: unknown) {
  if (!isEvidenceRecord(value)) throw Error('Expected a synthetic Native record object')
  return value
}

function frozenBatchPagesFixture(count = 3) {
  const sessionId = randomUUID()
  const batchId = randomUUID()
  const comment = 'A complete frozen Comment 原文.'
  const body = 'The complete current input 正文🙂.'
  const commentDocument = {
    id: randomUUID(),
    sha256: evidenceSha(comment),
    bytes: Buffer.byteLength(comment),
    chars: comment.length,
  }
  const bodyDocument = {
    id: randomUUID(),
    sha256: evidenceSha(body),
    bytes: Buffer.byteLength(body),
    chars: body.length,
  }
  const header = {
    id: batchId,
    revision: 0,
    memberCount: count,
    sessionId,
    sequence: 1,
    commentsRevision: 0,
  }
  const members = Array.from({ length: count }, (_, ordinal) => {
    const id = randomUUID()
    return {
      memberId: id,
      ordinal,
      commentId: id,
      revision: 0,
      anchorDocument: commentDocument,
      body: commentDocument,
      state: 'pending_response',
    }
  })
  return {
    expected: { id: batchId, revision: 0, memberCount: count },
    members,
    page: (offset: number, length: number): CollaborationSourceReadResult => {
      const selected = members.slice(offset, offset + length),
        last = selected.at(-1)?.ordinal ?? offset - 1
      const hasMore = selected.length > 0 && last + 1 < count
      return {
        source: 'batch',
        offset,
        nextOffset: hasMore ? last + 1 : null,
        text: JSON.stringify({
          batch: header,
          body: bodyDocument,
          members: selected,
          hasMore,
          nextOrdinal: last,
        }),
      }
    },
  }
}

test.each(['missing-start', 'missing-cursor', 'missing-eof', 'union-without-edge'] as const)(
  'Batch completeness requires an actual cursor path: %s',
  (mode) => {
    const f = frozenBatchPagesFixture()
    const pages =
      mode === 'missing-start'
        ? [f.page(2, 1)]
        : mode === 'missing-cursor'
          ? [f.page(0, 1), f.page(2, 1)]
          : mode === 'union-without-edge'
            ? [f.page(0, 2), f.page(1, 2)]
            : [f.page(0, 2)]
    expect(assembleFrozenBatch(f.expected, pages).pages).toBeUndefined()
  },
)

test('Batch paths accept both form directions, consistent alternate edges and a genuine empty Batch', () => {
  const f = frozenBatchPagesFixture()
  const pages = [f.page(0, 1), f.page(0, 2), f.page(2, 1), f.page(9, 0)]
  const assembled = assembleFrozenBatch(f.expected, pages)
  expect(assembled.pages?.map((page) => page.offset)).toEqual([0, 2])
  const empty = frozenBatchPagesFixture(0)
  expect(
    assembleFrozenBatch(empty.expected, [empty.page(9, 0), empty.page(0, 0)]).pages,
  ).toHaveLength(1)
  expect(assembleFrozenBatch(empty.expected, [empty.page(9, 0)]).pages).toBeUndefined()
})

test.each([
  'member-omitted',
  'duplicate-member',
  'duplicate-comment',
  'header',
  'body',
  'unselected-conflict',
  'backward',
  'nextOrdinal',
  'hasMore',
] as const)('Batch evidence rejects invalid facts even outside the selected path: %s', (mode) => {
  const f = frozenBatchPagesFixture(),
    correct = f.page(0, 3),
    altered = f.page(0, 3)
  const index = requiredEvidenceRecord(JSON.parse(altered.text)),
    members = index['members']
  if (!Array.isArray(members)) throw Error('Missing controlled members')
  if (mode === 'member-omitted') members.splice(1, 1)
  if (mode === 'duplicate-member')
    requiredEvidenceRecord(members[1])['memberId'] = requiredEvidenceRecord(members[0])['memberId']
  if (mode === 'duplicate-comment')
    requiredEvidenceRecord(members[1])['commentId'] = requiredEvidenceRecord(members[0])[
      'commentId'
    ]
  if (mode === 'header') requiredEvidenceRecord(index['batch'])['revision'] = 1
  if (mode === 'body') requiredEvidenceRecord(index['body'])['id'] = randomUUID()
  if (mode === 'unselected-conflict') requiredEvidenceRecord(members[0])['revision'] = 1
  if (mode === 'backward') altered.nextOffset = 0
  if (mode === 'nextOrdinal') index['nextOrdinal'] = 999
  if (mode === 'hasMore') index['hasMore'] = true
  altered.text = JSON.stringify(index)
  expect(() => assembleFrozenBatch(f.expected, [correct, altered])).toThrow(/Batch|batch/u)
})

test('Batch assembly retains call bounds and does not allocate by an enormous frozen member count', () => {
  const f = frozenBatchPagesFixture()
  expect(() =>
    assembleFrozenBatch(
      f.expected,
      Array.from({ length: 257 }, () => f.page(0, 3)),
    ),
  ).toThrow(/call bound/u)
  const expected = { ...f.expected, memberCount: 1_000_000_000 },
    page = f.page(0, 3)
  const index = requiredEvidenceRecord(JSON.parse(page.text))
  requiredEvidenceRecord(index['batch'])['memberCount'] = expected.memberCount
  index['hasMore'] = true
  page.nextOffset = 3
  page.text = JSON.stringify(index)
  expect(assembleFrozenBatch(expected, [page]).pages).toBeUndefined()
})

test('Batch evidence rejects an enum-shaped array in the only complete page', () => {
  const f = frozenBatchPagesFixture(),
    page = f.page(0, 3),
    index = requiredEvidenceRecord(JSON.parse(page.text)),
    members = index['members']
  if (!Array.isArray(members)) throw Error('Missing controlled members')
  requiredEvidenceRecord(members[0])['state'] = ['resolved']
  page.text = JSON.stringify(index)
  expect(() => assembleFrozenBatch(f.expected, [page])).toThrow(
    /The frozen Batch member state is unavailable/u,
  )
})

test('failed Source script diagnostics retain data flow without literal or identifier secrets', () => {
  const secret = 'private-token-must-not-leave-owner'
  const script = `const privateName = await tools.mcp__pact_peer_${'a'.repeat(32)}__read_collaboration_source({sourceReference: "${secret}", offset:0}); const parsedValue=JSON.parse(privateName.content[0].text); const index=JSON.parse(parsedValue.text); await tools.mcp__pact_peer_${'a'.repeat(32)}__read_collaboration_source(index.clarificationAnswerRead); // ${secret}`
  const result = sourceReadFailureScript(script)
  expect(result.status).toBe('observed')
  expect(result.skeleton).toContain('JSON.parse(')
  expect(result.skeleton).toContain('.clarificationAnswerRead)')
  expect(result.skeleton).toContain('.content[0].text')
  expect(result.skeleton).not.toContain(secret)
  expect(result.skeleton).not.toContain('privateName')
  expect(JSON.stringify(result)).not.toContain('pact_peer_')
  expect(sourceReadFailureScript(' '.repeat(8193)).status).toBe('unavailable')
})
