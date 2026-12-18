import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { executeClaudeNativeFork } from './claude-native-fork'
import { claudePlanInputFingerprint } from './claude-native-plan'
import { executeCodexNativeFork } from './codex-native-fork'
import { nativeHistoryImageBytes } from './native-image-content'
import {
  deterministicClaudeForkStagingPath,
  isNativeForkWorkerInput,
  MAX_LINE_BYTES,
  MAX_RECORDS,
  prepareSerializedTranscriptOutput,
  publishAtomicClaudeForkFile,
  readTranscriptRecords,
  recoverInterruptedClaudeForkStagingLink,
} from './native-transcript-io'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-native-transcript-io-'))
  tempDirs.push(dir)
  return realpath(dir)
}

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('native-transcript-io', () => {
  it('prepares Claude Fork and reads the answer with mirrored Vision tool results', async () => {
    const profile = await makeTempDir(),
      cwd = await makeTempDir()
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)
    const dir = join(profile, 'projects', cwd.replace(/[^a-z0-9]/giu, '-'))
    await mkdir(dir, { recursive: true })
    const nativeSessionId = randomUUID(),
      nativeTurnId = randomUUID()
    const path = join(dir, nativeSessionId + '.jsonl')
    const data = Buffer.alloc(512 * 1024).toString('base64')
    const rows: Record<string, unknown>[] = []
    let parentUuid: string | null = null
    function append(message: object, extra: object = {}) {
      const uuid = parentUuid ? randomUUID() : nativeTurnId
      rows.push({
        sessionId: nativeSessionId,
        cwd,
        timestamp: new Date().toISOString(),
        uuid,
        parentUuid,
        type: Reflect.get(message, 'role'),
        message,
        ...extra,
      })
      parentUuid = uuid
    }
    append({ role: 'user', content: 'Read the screenshots' })
    for (let i = 0; i < 8; i++) {
      const id = 'toolu_' + i
      append({
        role: 'assistant',
        id: 'msg_' + i,
        content: [
          {
            type: 'tool_use',
            id,
            name: 'mcp__pact__read_collaboration_source',
            input: { offset: i },
          },
        ],
      })
      const content = [
        { type: 'text', text: 'overview' },
        { type: 'image', source: { type: 'base64', media_type: 'image/webp', data } },
      ]
      const image = { type: 'image', mimeType: 'image/webp', data }
      append(
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
        { toolUseResult: i % 2 ? [image] : { content: [image] } },
      )
    }
    append({ role: 'assistant', id: 'answer', content: [{ type: 'text', text: 'Answer' }] })
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const input = { provider: 'claude' as const, cwd, nativeSessionId, nativeTurnId }
    const host = {
      requestPlanCheckpointReply: async () => {
        throw Error('Unexpected checkpoint')
      },
      publishForkCandidate: async () => {
        throw Error('Unexpected publish')
      },
    }
    const prepared = await executeClaudeNativeFork(
      {
        ...input,
        action: 'prepare',
        responseHash: createHash('sha256').update('Answer').digest('hex'),
      },
      host,
    )
    expect(prepared).toMatchObject({ nativeCutId: parentUuid })
    await expect(
      executeClaudeNativeFork({ ...input, action: 'read-answer' }, host),
    ).resolves.toMatchObject({ answer: 'Answer' })
    expect((await readTranscriptRecords(path, dir)).imageBytes).toBe(16 * data.length)
    expect(prepareSerializedTranscriptOutput(rows).rawBytes).toBeGreaterThan(8 * 1024 * 1024)
  })

  it('prepares a Codex rollout with both function outputs and MCP completion images', async () => {
    const cwd = await makeTempDir(),
      path = join(cwd, 'rollout.jsonl')
    const nativeSessionId = randomUUID(),
      nativeTurnId = 't1'
    const data = Buffer.alloc(512 * 1024).toString('base64')
    const image = { type: 'image', mimeType: 'image/webp', data }
    const rows = [
      { type: 'session_meta', payload: { id: nativeSessionId, history_mode: 'legacy' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: nativeTurnId } },
      ...Array.from({ length: 8 }, (_, i) => {
        const call_id = 'c' + i
        const output = [
          i % 2 ? image : { type: 'input_image', image_url: 'data:image/webp;base64,' + data },
        ]
        return [
          { type: 'response_item', payload: { type: 'function_call_output', call_id, output } },
          {
            type: 'event_msg',
            payload: { type: 'mcp_tool_call_end', call_id, result: { Ok: { content: [image] } } },
          },
        ]
      }).flat(),
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Answer' }],
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: nativeTurnId } },
    ]
    await writeFile(
      path,
      rows
        .map((row) => JSON.stringify({ timestamp: new Date().toISOString(), ...row }))
        .join('\n') + '\n',
    )
    const prepared = await executeCodexNativeFork(
      {
        provider: 'codex',
        action: 'prepare',
        cwd,
        path,
        storageRoot: cwd,
        nativeSessionId,
        nativeTurnId,
        responseHash: createHash('sha256').update('Answer').digest('hex'),
      },
      {
        resolveHistoryReference: async () => {
          throw Error('Unexpected parent')
        },
      },
    )
    expect(prepared.nativeCutId).toBe(nativeTurnId)
    expect((await readTranscriptRecords(path, cwd)).imageBytes).toBe(16 * data.length)
  })

  it('charges text and malformed or unrelated nested image lookalikes to the 8 MiB budget', async () => {
    const root = await makeTempDir(),
      path = join(root, 'text.jsonl')
    const image = { type: 'image', mimeType: 'image/webp', data: 'YWJj' }
    const content = [
      { type: 'text', text: 'A'.repeat(8 * 1024 * 1024 + 1) },
      { ...image, mimeType: 'image/gif' },
      { ...image, data: 'not base64' },
      { type: 'text', content: [image] },
    ]
    const row = {
      type: 'user',
      message: { content: [{ type: 'tool_result', content }] },
      other: [image],
    }
    expect(nativeHistoryImageBytes(row)).toBe(0)
    await writeFile(path, JSON.stringify(row) + '\n')
    await expect(readTranscriptRecords(path, root)).rejects.toThrow(/8 MiB/u)
    expect(() => prepareSerializedTranscriptOutput([row])).toThrow(/budget/u)
  })

  it('reads bounded JSONL with cumulative prefix hashes and rejects symlinks or root escapes', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir()
    const filePath = join(root, 'transcript.jsonl')
    const line1 = `${JSON.stringify({ type: 'a', value: 1 })}\n`
    const line2 = `${JSON.stringify({ type: 'b', value: 2 })}\n`
    await writeFile(filePath, `${line1}${line2}`, 'utf8')

    const read = await readTranscriptRecords(filePath, root, undefined, 10, true)
    expect(read.entries).toEqual([
      { type: 'a', value: 1 },
      { type: 'b', value: 2 },
    ])
    expect(read.canonicalRoot).toBe(root)
    expect(read.canonicalPath).toBe(filePath)
    expect(read.lineEnds).toEqual([Buffer.byteLength(line1), Buffer.byteLength(line1 + line2)])
    expect(read.lineHashes).toEqual([
      createHash('sha256').update(line1).digest('hex'),
      createHash('sha256').update(`${line1}${line2}`).digest('hex'),
    ])
    expect(MAX_LINE_BYTES).toBe(32 * 1024 * 1024)

    const outsideFile = join(outside, 'escape.jsonl')
    await writeFile(outsideFile, line1, 'utf8')
    const linkPath = join(root, 'escape-link.jsonl')
    await symlink(outsideFile, linkPath)
    await expect(readTranscriptRecords(linkPath, root)).rejects.toThrow(
      'escaped its effective storage root',
    )
  })

  it('keeps read-only interrupted staging inspection side-effect-free while prepare recovers 2->1', async () => {
    const root = await makeTempDir()
    const projectDir = join(root, 'project-a')
    await mkdir(projectDir)
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const targetPath = join(projectDir, `${sessionId}.jsonl`)
    const stagingPath = deterministicClaudeForkStagingPath(projectDir, sessionId)
    await writeFile(stagingPath, `${JSON.stringify({ type: 'user', uuid: sessionId })}\n`, 'utf8')
    await link(stagingPath, targetPath)

    // Read-only Claude inspect reads verified nlink===2 without mutating disk.
    const inspected = await readTranscriptRecords(targetPath, root, undefined, 10, false, {
      allowInterruptedStagingRead: true,
      allowInterruptedStagingRecovery: false,
    })
    expect(inspected.rawRecords).toBe(1)
    expect((await lstat(targetPath)).nlink).toBe(2)
    expect((await lstat(stagingPath)).isFile()).toBe(true)

    // Codex (allowInterruptedStagingRead omitted/false) still rejects any nlink===2 file.
    await expect(readTranscriptRecords(targetPath, root)).rejects.toThrow('linked, unsupported')

    // Authorized recovery (prepare) cleans up ONLY the verified staging link (2 -> 1).
    const recovered = await recoverInterruptedClaudeForkStagingLink(targetPath, root)
    expect(recovered?.nlink).toBe(1n)
    await expect(lstat(stagingPath)).rejects.toMatchObject({ code: 'ENOENT' })

    const otherId = '22222222-2222-4222-8222-222222222222'
    const otherTarget = join(projectDir, `${otherId}.jsonl`)
    const unrelatedHardlink = join(projectDir, 'keep-me.jsonl')
    await writeFile(unrelatedHardlink, `${JSON.stringify({ type: 'user' })}\n`, 'utf8')
    await link(unrelatedHardlink, otherTarget)

    expect(await recoverInterruptedClaudeForkStagingLink(otherTarget, root)).toBeUndefined()
    expect((await lstat(unrelatedHardlink)).isFile()).toBe(true)
  })

  it('publishes Claude fork files atomically, validates preconditions up front, and fails closed on EEXIST', async () => {
    const root = await makeTempDir()
    const projectDir = join(root, 'project-b')
    await mkdir(projectDir)
    const dirIdentity = await lstat(projectDir, { bigint: true })
    const sessionId = '33333333-3333-4333-8333-333333333333'
    const entries = [{ type: 'user', uuid: sessionId, message: { content: 'hello' } }]

    // Preconditions fail before any target file is written.
    await expect(
      publishAtomicClaudeForkFile({
        root,
        canonicalRoot: root,
        projectDirectory: projectDir,
        canonicalDirectory: projectDir,
        directoryIdentity: dirIdentity,
        sessionId: 'not-a-uuid',
        entries,
      }),
    ).rejects.toThrow('Invalid native Fork candidate.')
    await expect(
      publishAtomicClaudeForkFile({
        root,
        canonicalRoot: root,
        projectDirectory: projectDir,
        canonicalDirectory: projectDir,
        directoryIdentity: dirIdentity,
        sessionId,
        entries: Array.from({ length: MAX_RECORDS + 1 }, () => ({ type: 'user' })),
      }),
    ).rejects.toThrow('Invalid native Fork candidate.')
    await expect(lstat(join(projectDir, `${sessionId}.jsonl`))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    const published = await publishAtomicClaudeForkFile({
      root,
      canonicalRoot: root,
      projectDirectory: projectDir,
      canonicalDirectory: projectDir,
      directoryIdentity: dirIdentity,
      sessionId,
      entries,
    })
    expect(published.rawRecords).toBe(1)
    expect(published.rawBytes).toBeGreaterThan(0)
    expect((await lstat(join(projectDir, `${sessionId}.jsonl`))).nlink).toBe(1)

    await expect(
      publishAtomicClaudeForkFile({
        root,
        canonicalRoot: root,
        projectDirectory: projectDir,
        canonicalDirectory: projectDir,
        directoryIdentity: dirIdentity,
        sessionId,
        entries: [{ type: 'user', uuid: sessionId, message: { content: 'overwrite' } }],
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' })
  })
})

describe('worker input validation, Codex depth/identity, and Claude retention', () => {
  it('validates worker boundary inputs strictly without string coercion of arrays', () => {
    const validSessionId = '44444444-4444-4444-8444-444444444444'
    expect(
      isNativeForkWorkerInput({
        provider: 'claude',
        action: 'exists',
        cwd: '/repo',
        nativeSessionId: validSessionId,
      }),
    ).toBe(true)
    expect(
      isNativeForkWorkerInput({
        provider: ['claude'],
        action: 'prepare',
        cwd: '/repo',
        nativeSessionId: validSessionId,
      }),
    ).toBe(false)
    expect(
      isNativeForkWorkerInput({
        provider: 'claude',
        action: ['prepare'],
        cwd: '/repo',
        nativeSessionId: validSessionId,
      }),
    ).toBe(false)
    expect(
      isNativeForkWorkerInput({
        provider: 'codex',
        action: 'exists',
        cwd: '/repo',
        nativeSessionId: validSessionId,
      }),
    ).toBe(false)
    expect(
      isNativeForkWorkerInput({
        provider: 'claude',
        action: 'prepare',
        cwd: '/repo',
        nativeSessionId: validSessionId,
        tempStagingDir: '/tmp/forbidden',
      }),
    ).toBe(false)
  })

  it('rejects cyclic paginated Codex parent chains before issuing a cyclic host RPC', async () => {
    const root = await makeTempDir()
    const parentId = '55555555-5555-4555-8555-555555555555'
    const childId = '66666666-6666-4666-8666-666666666666'
    const childPath = join(root, `${childId}.jsonl`)
    const parentPath = join(root, `${parentId}.jsonl`)

    const parentLine = `${JSON.stringify({
      ordinal: 1,
      type: 'session_meta',
      payload: {
        id: parentId,
        history_mode: 'paginated',
        forked_from_ordinal_exclusive: 1,
        history_base: {
          thread_id: childId,
          end_ordinal_exclusive: 1,
          end_byte_offset: 128,
        },
      },
    })}\n`
    await writeFile(parentPath, parentLine, 'utf8')
    await writeFile(
      childPath,
      `${JSON.stringify({
        ordinal: 2,
        type: 'session_meta',
        payload: {
          id: childId,
          history_mode: 'paginated',
          forked_from_ordinal_exclusive: 2,
          history_base: {
            thread_id: parentId,
            end_ordinal_exclusive: 2,
            end_byte_offset: Buffer.byteLength(parentLine),
          },
        },
      })}\n`,
      'utf8',
    )

    const resolvedIds: string[] = []
    await expect(
      executeCodexNativeFork(
        {
          provider: 'codex',
          action: 'prepare',
          cwd: root,
          nativeSessionId: childId,
          nativeTurnId: 'turn-1',
          path: childPath,
          storageRoot: root,
          historyMode: 'paginated',
        },
        {
          resolveHistoryReference: async (id) => {
            resolvedIds.push(id)
            return {
              nativeSessionId: id,
              path: id === parentId ? parentPath : childPath,
              historyMode: 'paginated',
            }
          },
        },
      ),
    ).rejects.toThrow('cycle or exceeds its 32-parent depth limit')
    // Only the initial parent RPC was issued; the cyclic edge back to childId failed before RPC.
    expect(resolvedIds).toEqual([parentId])
  })

  it('allows exactly 32 paginated Codex parents and rejects a 33rd parent before issuing a 33rd RPC', async () => {
    const buildChain = async (parentCount: number) => {
      const root = await makeTempDir()
      const ids = Array.from({ length: parentCount + 1 }, () => randomUUID())
      const paths = new Map<string, string>()
      let prevId: string | undefined
      let prevBytes = 0
      let nextOrdinal = 0

      // index 0 is the oldest ancestor (chain head, ordinal 0); index parentCount is the target.
      for (let idx = 0; idx < ids.length; idx++) {
        const id = ids[idx]!
        const filePath = join(root, `${id}.jsonl`)
        paths.set(id, filePath)
        const rows: Record<string, unknown>[] = []
        if (idx === 0) {
          rows.push(
            {
              ordinal: 0,
              type: 'session_meta',
              payload: { id, history_mode: 'paginated' },
            },
            {
              ordinal: 1,
              type: 'event_msg',
              payload: { type: 'task_started', turn_id: 'turn-root' },
            },
            {
              ordinal: 2,
              type: 'event_msg',
              payload: { type: 'task_complete', turn_id: 'turn-root' },
            },
          )
          nextOrdinal = 3
        } else {
          rows.push({
            ordinal: nextOrdinal,
            type: 'session_meta',
            payload: {
              id,
              history_mode: 'paginated',
              forked_from_id: prevId,
              forked_from_ordinal_exclusive: nextOrdinal,
              history_base: {
                thread_id: prevId,
                end_ordinal_exclusive: nextOrdinal,
                end_byte_offset: prevBytes,
              },
            },
          })
          nextOrdinal += 1
        }
        const content = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
        // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential chain writes in temp test dir.
        await writeFile(filePath, content, 'utf8')
        prevId = id
        prevBytes = Buffer.byteLength(content)
      }

      const targetId = ids.at(-1)!
      return { root, targetId, targetPath: paths.get(targetId)!, paths }
    }

    // 32 parents: succeeds with exactly 32 parent RPCs.
    const chain32 = await buildChain(32)
    let rpc32 = 0
    const ok32 = await executeCodexNativeFork(
      {
        provider: 'codex',
        action: 'prepare',
        cwd: chain32.root,
        nativeSessionId: chain32.targetId,
        nativeTurnId: 'turn-root',
        path: chain32.targetPath,
        storageRoot: chain32.root,
        historyMode: 'paginated',
      },
      {
        resolveHistoryReference: async (id) => {
          rpc32 += 1
          return {
            nativeSessionId: id,
            path: chain32.paths.get(id)!,
            historyMode: 'paginated',
          }
        },
      },
    )
    expect(rpc32).toBe(32)
    expect(ok32.nativeCutId).toBe('turn-root')

    // 33 parents: rejects BEFORE issuing the 33rd RPC (rpc33 stays 32).
    const chain33 = await buildChain(33)
    let rpc33 = 0
    await expect(
      executeCodexNativeFork(
        {
          provider: 'codex',
          action: 'prepare',
          cwd: chain33.root,
          nativeSessionId: chain33.targetId,
          nativeTurnId: 'turn-root',
          path: chain33.targetPath,
          storageRoot: chain33.root,
          historyMode: 'paginated',
        },
        {
          resolveHistoryReference: async (id) => {
            rpc33 += 1
            return {
              nativeSessionId: id,
              path: chain33.paths.get(id)!,
              historyMode: 'paginated',
            }
          },
        },
      ),
    ).rejects.toThrow('cycle or exceeds its 32-parent depth limit')
    expect(rpc33).toBe(32)
  })

  it('skips api-request-blob snapshots during Claude terminal plan retention while still rejecting real sidechain writes', async () => {
    const profile = await makeTempDir()
    const cwd = await makeTempDir()
    const projectDir = join(profile, 'projects', cwd.replace(/[^a-z0-9]/giu, '-'))
    await mkdir(projectDir, { recursive: true })
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)

    const sessionId = randomUUID()
    const turnId = randomUUID()
    const promptId = randomUUID()
    const assistantId = randomUUID()
    const toolResultId = randomUUID()
    const retainId = 'toolu_retain_1'
    const toolName = 'mcp__pact__retain_current_plan'
    const intent = {
      id: retainId,
      promptId,
      toolName,
      inputFingerprint: claudePlanInputFingerprint(toolName, {}),
    }

    const baseRows = [
      {
        type: 'user',
        uuid: turnId,
        parentUuid: null,
        promptId,
        sessionId,
        cwd,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'Keep current plan' },
      },
      {
        type: 'api-request-blob',
        sessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'old_edit', name: 'Edit', input: { file_path: '/p' } }],
        },
      },
      {
        type: 'assistant',
        uuid: assistantId,
        parentUuid: turnId,
        sessionId,
        cwd,
        timestamp: new Date().toISOString(),
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: retainId, name: toolName, input: {} }],
        },
      },
      {
        type: 'user',
        uuid: toolResultId,
        parentUuid: assistantId,
        sessionId,
        cwd,
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: retainId, is_error: false }],
        },
      },
    ]

    const transcriptPath = join(projectDir, `${sessionId}.jsonl`)
    await writeFile(
      transcriptPath,
      `${baseRows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      'utf8',
    )

    const stubHost = {
      requestPlanCheckpointReply: async () => {
        throw new Error('Unexpected checkpoint request')
      },
      publishForkCandidate: async () => {
        throw new Error('Unexpected candidate publish')
      },
    }

    // With api-request-blob replay only: retention succeeds.
    const result = await executeClaudeNativeFork(
      {
        provider: 'claude',
        action: 'read-answer',
        cwd,
        nativeSessionId: sessionId,
        nativeTurnId: turnId,
        terminalPlanRetention: intent,
      },
      stubHost,
    )
    expect(result).toMatchObject({ nativeSessionId: sessionId, terminalPlanRetention: intent })

    // With a real sidechain Edit in the same raw interval: retention MUST still reject.
    const withSidechainEdit = [
      ...baseRows,
      {
        type: 'assistant',
        uuid: randomUUID(),
        parentUuid: turnId,
        isSidechain: true,
        sessionId,
        cwd,
        timestamp: new Date().toISOString(),
        message: {
          id: 'msg_side',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'side_edit', name: 'Edit', input: { file_path: '/p' } },
          ],
        },
      },
    ]
    await writeFile(
      transcriptPath,
      `${withSidechainEdit.map((row) => JSON.stringify(row)).join('\n')}\n`,
      'utf8',
    )
    await expect(
      executeClaudeNativeFork(
        {
          provider: 'claude',
          action: 'read-answer',
          cwd,
          nativeSessionId: sessionId,
          nativeTurnId: turnId,
          terminalPlanRetention: intent,
        },
        stubHost,
      ),
    ).rejects.toThrow('conflicts with unchanged plan retention')
  })

  it('recognizes verified interrupted nlink===2 files read-only in Claude exists and validates seed image bytes', async () => {
    const profile = await makeTempDir()
    const cwd = await makeTempDir()
    const projectDir = join(profile, 'projects', cwd.replace(/[^a-z0-9]/giu, '-'))
    await mkdir(projectDir, { recursive: true })
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)

    const sessionId = randomUUID()
    const seedId = randomUUID()
    const stubHost = {
      requestPlanCheckpointReply: async () => {
        throw new Error('Unexpected checkpoint request')
      },
      publishForkCandidate: async () => {
        throw new Error('Unexpected candidate publish')
      },
    }

    // Minimal valid 1x1 PNG (67 bytes).
    const validPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const makeSeedRow = (data: string) => ({
      type: 'user',
      uuid: seedId,
      parentUuid: null,
      sessionId,
      cwd,
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'seed-with-image' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
        ],
      },
    })
    const expectedSeed = [
      {
        id: seedId,
        hash: createHash('sha256').update('seed-with-image').digest('hex'),
        images: 1,
      },
    ]

    const targetPath = join(projectDir, `${sessionId}.jsonl`)
    const stagingPath = deterministicClaudeForkStagingPath(projectDir, sessionId)
    await writeFile(stagingPath, `${JSON.stringify(makeSeedRow(validPngBase64))}\n`, 'utf8')
    await link(stagingPath, targetPath)

    // `exists` accepts verified interrupted nlink===2 without mutating disk.
    const existsRes = await executeClaudeNativeFork(
      { provider: 'claude', action: 'exists', cwd, nativeSessionId: sessionId },
      stubHost,
    )
    expect(existsRes).toEqual({ nativeSessionId: sessionId, exists: true })
    expect((await lstat(targetPath)).nlink).toBe(2)

    // `verify-seed` accepts valid PNG bytes.
    const verifiedRes = await executeClaudeNativeFork(
      {
        provider: 'claude',
        action: 'verify-seed',
        cwd,
        nativeSessionId: sessionId,
        expectedSeed,
        rejectAdditionalWork: true,
      },
      stubHost,
    )
    expect(verifiedRes).toEqual({ nativeSessionId: sessionId, seedVerified: true })

    // Corrupt image bytes (AA==) MUST be rejected by `verify-seed`.
    const corruptId = randomUUID()
    const corruptPath = join(projectDir, `${corruptId}.jsonl`)
    await writeFile(
      corruptPath,
      `${JSON.stringify({ ...makeSeedRow('AA=='), sessionId: corruptId })}\n`,
      'utf8',
    )
    await expect(
      executeClaudeNativeFork(
        {
          provider: 'claude',
          action: 'verify-seed',
          cwd,
          nativeSessionId: corruptId,
          expectedSeed,
          rejectAdditionalWork: true,
        },
        stubHost,
      ),
    ).rejects.toThrow('image blocks do not match')
  })

  it('rejects Codex prepare when a child candidate would require 33 parent segments', async () => {
    const root = await makeTempDir()
    const ids = Array.from({ length: 33 }, () => randomUUID())
    const paths = new Map<string, string>()
    let prevId: string | undefined
    let prevBytes = 0
    let nextOrdinal = 0
    for (let idx = 0; idx < ids.length; idx++) {
      const id = ids[idx]!
      const filePath = join(root, `${id}.jsonl`)
      paths.set(id, filePath)
      const rows: Record<string, unknown>[] =
        idx === 0
          ? [{ ordinal: 0, type: 'session_meta', payload: { id, history_mode: 'paginated' } }]
          : [
              {
                ordinal: nextOrdinal,
                type: 'session_meta',
                payload: {
                  id,
                  history_mode: 'paginated',
                  forked_from_id: prevId,
                  forked_from_ordinal_exclusive: nextOrdinal,
                  history_base: {
                    thread_id: prevId,
                    end_ordinal_exclusive: nextOrdinal,
                    end_byte_offset: prevBytes,
                  },
                },
              },
            ]
      nextOrdinal += 1
      if (idx === ids.length - 1) {
        rows.push(
          {
            ordinal: nextOrdinal,
            type: 'event_msg',
            payload: { type: 'task_started', turn_id: 'turn-leaf' },
          },
          {
            ordinal: nextOrdinal + 1,
            type: 'event_msg',
            payload: { type: 'task_complete', turn_id: 'turn-leaf' },
          },
        )
        nextOrdinal += 2
      }
      const content = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential chain writes in temp test dir.
      await writeFile(filePath, content, 'utf8')
      prevId = id
      prevBytes = Buffer.byteLength(content)
    }

    const targetId = ids.at(-1)!
    await expect(
      executeCodexNativeFork(
        {
          provider: 'codex',
          action: 'prepare',
          cwd: root,
          nativeSessionId: targetId,
          nativeTurnId: 'turn-leaf',
          path: paths.get(targetId)!,
          storageRoot: root,
          historyMode: 'paginated',
        },
        {
          resolveHistoryReference: async (id) => ({
            nativeSessionId: id,
            path: paths.get(id)!,
            historyMode: 'paginated',
          }),
        },
      ),
    ).rejects.toThrow('cycle or exceeds its 32-parent depth limit')
  })
})
