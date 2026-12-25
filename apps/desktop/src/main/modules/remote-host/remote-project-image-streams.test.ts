import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
  REMOTE_PROJECT_IMAGE_MAX_TOTAL_GRANTS,
  type ProjectImageStreamGrantMeta,
  type RpcResult,
  type UtilityProjectImage,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'

import { RemoteProjectImageStreamHost } from './remote-project-image-streams'
import { createRemoteConnectionQuotaState, RemoteRpcExecutor } from './remote-rpc-executor'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function buildLargePng(extraBytes: number): Buffer {
  const head = ONE_PIXEL_PNG.subarray(0, 33)
  const tail = ONE_PIXEL_PNG.subarray(33)
  const chunkLen = Buffer.alloc(4)
  chunkLen.writeUInt32BE(extraBytes, 0)
  const chunkType = Buffer.from('tEXt', 'ascii')
  const payload = Buffer.alloc(extraBytes, 0x42)
  const crc = Buffer.alloc(4)
  return Buffer.concat([head, chunkLen, chunkType, payload, crc, tail])
}

async function metaFor(filePath: string): Promise<ProjectImageStreamGrantMeta> {
  const stat = await fs.stat(filePath, { bigint: true })
  return {
    canonicalPath: filePath,
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    byteLength: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    mimeType: 'image/png',
  }
}

let tempDir: string
let host: RemoteProjectImageStreamHost

beforeEach(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'pact-remote-img-stream-'))
  host = new RemoteProjectImageStreamHost()
})

afterEach(async () => {
  host.dispose()
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('RemoteProjectImageStreamHost & RemoteRpcExecutor streaming lifecycle', () => {
  it('streams multi-chunk 256 KiB slices, blocks cross-connection theft, and detects mid-stream disk mutation with CONFLICT', async () => {
    const filePath = join(tempDir, 'big.png')
    const pngBytes = buildLargePng(600 * 1024)
    await fs.writeFile(filePath, pngBytes)
    const meta = await metaFor(filePath)

    const connA = '11111111-1111-4111-8111-111111111111'
    const connB = '22222222-2222-4222-8222-222222222222'
    const streamId = host.mint(connA, meta)!
    expect(streamId).toBeDefined()

    // Cross-connection streamId theft MUST fail with PERMISSION_DENIED
    const stolen = await host.readChunk(connB, {
      streamId,
      offset: 0,
      length: REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
    })
    expect(stolen).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // Stream all chunks sequentially and verify byte-exact reassembly
    const chunks: Buffer[] = []
    let offset = 0
    let lastEof = false
    while (offset < pngBytes.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential chunk assembly test.
      const res = await host.readChunk(connA, {
        streamId,
        offset,
        length: REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
      })
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error(res.error.message)
      const buf = Buffer.from(res.value.dataBase64, 'base64')
      chunks.push(buf)
      offset += buf.length
      lastEof = res.value.eof
    }
    expect(lastEof).toBe(true)
    expect(Buffer.concat(chunks).equals(pngBytes)).toBe(true)

    // Mutate file on disk -> next chunk read returns CONFLICT and purges grant
    await fs.writeFile(filePath, buildLargePng(610 * 1024))
    const conflictRes = await host.readChunk(connA, {
      streamId,
      offset: 0,
      length: REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
    })
    expect(conflictRes).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    const afterPurge = await host.readChunk(connA, {
      streamId,
      offset: 0,
      length: REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
    })
    expect(afterPurge).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  })

  it('keeps grantsByConn synchronized after global capacity eviction so revokeForConnection always revokes newly minted handles', async () => {
    const filePath = join(tempDir, 'cap.png')
    await fs.writeFile(filePath, ONE_PIXEL_PNG)
    const meta = await metaFor(filePath)

    const targetConn = '33333333-3333-4333-8333-333333333333'
    // Mint 1 grant for targetConn (oldest globally), then saturate global cap across other connections
    const firstId = host.mint(targetConn, meta)!
    expect(firstId).toBeDefined()
    for (let i = 1; i < REMOTE_PROJECT_IMAGE_MAX_TOTAL_GRANTS; i += 1) {
      const otherConn = `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`
      expect(host.mint(otherConn, meta)).toBeDefined()
    }

    // Minting again for targetConn evicts its sole oldest grant globally first, then re-registers targetConn
    const secondId = host.mint(targetConn, meta)!
    expect(secondId).toBeDefined()

    // Revoking targetConn MUST immediately revoke secondId
    host.revokeForConnection(targetConn)
    const afterRevoke = await host.readChunk(targetConn, {
      streamId: secondId,
      offset: 0,
      length: 64,
    })
    expect(afterRevoke).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  })

  it('prevents RemoteRpcExecutor from minting a late remoteStreamId if the peer disconnects while readProjectImage is in flight', async () => {
    const filePath = join(tempDir, 'inflight.png')
    await fs.writeFile(filePath, ONE_PIXEL_PNG)
    const meta = await metaFor(filePath)
    const connOwnerKey = '55555555-5555-4555-8555-555555555555'
    const sessionId = '66666666-6666-4666-8666-666666666666'

    let resolveRead!: (res: RpcResult<UtilityProjectImage>) => void
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal UtilityProcessClient test double.
    const mockUtilityClient = {
      readProjectImage: () =>
        new Promise<RpcResult<UtilityProjectImage>>((resolve) => {
          resolveRead = resolve
        }),
      releaseConversationInputs: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      releaseProviderUsageOwner: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      releaseRemoteTerminalControl: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
    } as unknown as UtilityProcessClient

    const executor = new RemoteRpcExecutor(mockUtilityClient)
    const quota = createRemoteConnectionQuotaState(connOwnerKey)

    try {
      const pendingRpc = executor.execute(
        'project-image.read.request',
        { input: { sessionId, path: 'docs/big.png' } },
        quota,
      )
      await new Promise((r) => setTimeout(r, 10))
      // Peer disconnects while readProjectImage is awaiting Utility
      await executor.releaseWorkspaceLeases(connOwnerKey, { disconnect: true })
      // Utility finishes late with streamGrantMeta
      resolveRead({
        ok: true,
        value: {
          sessionId,
          relativePath: 'docs/big.png',
          mimeType: 'image/png',
          byteLength: meta.byteLength,
          width: 1,
          height: 1,
          revision: 'rev-late',
          streamGrantMeta: meta,
        },
      })

      const rpcRes = await pendingRpc
      expect(rpcRes).toMatchObject({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE' },
      })
    } finally {
      executor.dispose()
    }
  })

  it('queues 8 concurrent chunk reads smoothly behind the 4 physical slots without throwing RUNTIME_UNAVAILABLE', async () => {
    const filePath = join(tempDir, 'queued-8.png')
    const pngBytes = buildLargePng(600 * 1024)
    await fs.writeFile(filePath, pngBytes)
    const meta = await metaFor(filePath)
    const conn = '77777777-7777-4777-8777-777777777777'
    const streamId = host.mint(conn, meta)!
    expect(streamId).toBeDefined()

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        host.readChunk(conn, {
          streamId,
          offset: idx * 64 * 1024,
          length: 64 * 1024,
        }),
      ),
    )
    for (const [idx, res] of results.entries()) {
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error(res.error.message)
      const expected = pngBytes.subarray(idx * 64 * 1024, (idx + 1) * 64 * 1024)
      expect(Buffer.from(res.value.dataBase64, 'base64').equals(expected)).toBe(true)
    }
  })
})
