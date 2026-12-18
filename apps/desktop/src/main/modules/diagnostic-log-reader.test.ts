import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, symlinkSync } from 'node:fs'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DIAGNOSTIC_LOG_TAIL_CHUNK_BYTES,
  SESSION_CONTROL_LOGS_MAX_BYTES,
  type DiagnosticRecord,
} from '@pact/contracts'

import { readRecentDiagnosticLogs } from './diagnostic-log-reader'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createLogDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-diag-reader-'))
  tempDirs.push(dir)
  return dir
}

function makeRecord(overrides: Partial<DiagnosticRecord> = {}): DiagnosticRecord {
  return {
    timestamp: new Date().toISOString(),
    identity: {
      launchId: randomUUID(),
      appVersion: '0.1.0',
      process: 'utility',
      pid: 4242,
    },
    operation: 'send',
    phase: 'failed',
    level: 'error',
    ...overrides,
  }
}

describe('Main-owned diagnostic-log-reader', () => {
  it('scans allowlisted pact-0..9 slots newest-mtime first, skips unallowlisted/corrupt/unsafe files, and filters accurately', async () => {
    const dir = await createLogDir()
    const targetSession = randomUUID()
    const otherSession = randomUUID()
    const targetRun = randomUUID()

    const oldRec = makeRecord({
      timestamp: '2026-12-08T10:00:00.000Z',
      sessionId: targetSession,
      runId: targetRun,
      agentId: 'codex',
      level: 'warn',
      operation: 'native_check',
      code: 'TIMEOUT',
    })
    const newRec1 = makeRecord({
      timestamp: '2026-12-08T10:05:00.000Z',
      sessionId: otherSession,
      agentId: 'claude',
      level: 'info',
      operation: 'send',
    })
    const newRec2 = makeRecord({
      timestamp: '2026-12-08T10:06:00.000Z',
      sessionId: targetSession,
      runId: targetRun,
      agentId: 'codex',
      level: 'error',
      operation: 'send',
      code: 'protocol_error',
    })
    const unallowlistedRec = makeRecord({
      timestamp: '2026-12-08T10:09:00.000Z',
      sessionId: targetSession,
      agentId: 'agy',
      level: 'error',
      operation: 'send',
    })
    const secretInjectedLine = JSON.stringify({
      ...newRec2,
      secretHeader: 'Bearer should-be-rejected-by-strict-schema',
    })

    const slot0 = join(dir, 'pact-0.jsonl')
    const slot2 = join(dir, 'pact-2.jsonl')
    const slot3 = join(dir, 'pact-3.jsonl')
    const slot4 = join(dir, 'pact-4.jsonl')
    const extraFile = join(dir, 'pact-10.jsonl')
    const symlinkTarget = join(dir, 'outside.jsonl')

    await writeFile(slot0, `${JSON.stringify(oldRec)}\n`, 'utf8')
    await writeFile(
      slot2,
      [
        '{not-valid-json',
        secretInjectedLine,
        JSON.stringify(newRec1),
        JSON.stringify(newRec2),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(extraFile, `${JSON.stringify(unallowlistedRec)}\n`, 'utf8')
    await writeFile(symlinkTarget, `${JSON.stringify(unallowlistedRec)}\n`, 'utf8')
    symlinkSync(symlinkTarget, slot3)
    // Hardlink slot4 -> slot0 (nlink === 2 must be skipped safely)
    await writeFile(slot4, `${JSON.stringify(unallowlistedRec)}\n`, 'utf8')
    linkSync(slot4, join(dir, 'hardlink-alias.jsonl'))

    const olderDate = new Date('2026-12-08T10:00:01.000Z')
    const newerDate = new Date('2026-12-08T10:06:01.000Z')
    await utimes(slot0, olderDate, olderDate)
    await utimes(slot2, newerDate, newerDate)

    const all = await readRecentDiagnosticLogs(dir, {
      limit: 10,
      maxBytes: SESSION_CONTROL_LOGS_MAX_BYTES,
      deadlineAt: Date.now() + 5_000,
    })
    expect(all.ok).toBe(true)
    if (!all.ok) return
    expect(all.truncated).toBe(false)
    // Newest slot (pact-2) lines in reverse order, then older slot (pact-0); strict schema dropped secretInjectedLine; symlink & hardlink & pact-10 ignored.
    expect(all.entries.map((entry) => entry.timestamp)).toEqual([
      '2026-12-08T10:06:00.000Z',
      '2026-12-08T10:05:00.000Z',
      '2026-12-08T10:00:00.000Z',
    ])
    expect(all.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('pact-3.jsonl'),
        expect.stringContaining('pact-4.jsonl'),
      ]),
    )

    // Filter by sessionId + level + since
    const filtered = await readRecentDiagnosticLogs(dir, {
      sessionId: targetSession,
      runId: targetRun,
      agentId: 'codex',
      level: 'error',
      operation: 'send',
      since: '2026-12-08T10:05:00.000Z',
      limit: 1,
      maxBytes: SESSION_CONTROL_LOGS_MAX_BYTES,
      deadlineAt: Date.now() + 5_000,
    })
    expect(filtered.ok).toBe(true)
    if (!filtered.ok) return
    expect(filtered.entries).toHaveLength(1)
    expect(filtered.entries[0]?.code).toBe('protocol_error')
    expect(filtered.truncated).toBe(false)
  })

  it('reads backwards across multiple 64 KiB chunks with accurate limit/byte truncation flags', async () => {
    const dir = await createLogDir()
    const lines: string[] = []
    const total = 450
    for (let i = 0; i < total; i += 1) {
      const rec = makeRecord({
        timestamp: new Date(Date.UTC(2026, 11, 8, 12, 0, 0, i * 10)).toISOString(),
        durationMs: i,
        count: i,
        sessionId: randomUUID(),
        runId: randomUUID(),
        executorId: randomUUID(),
      })
      lines.push(JSON.stringify(rec))
    }
    const content = `${lines.join('\n')}\n`
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(DIAGNOSTIC_LOG_TAIL_CHUNK_BYTES * 2)
    await writeFile(join(dir, 'pact-0.jsonl'), content, 'utf8')

    // Limit truncation
    const limited = await readRecentDiagnosticLogs(dir, {
      limit: 5,
      maxBytes: SESSION_CONTROL_LOGS_MAX_BYTES,
      deadlineAt: Date.now() + 5_000,
    })
    expect(limited.ok).toBe(true)
    if (!limited.ok) return
    expect(limited.truncated).toBe(true)
    expect(limited.entries.map((entry) => entry.count)).toEqual([449, 448, 447, 446, 445])

    // Byte-cap truncation
    const byteCapped = await readRecentDiagnosticLogs(dir, {
      limit: 100,
      maxBytes: 1500,
      deadlineAt: Date.now() + 5_000,
    })
    expect(byteCapped.ok).toBe(true)
    if (!byteCapped.ok) return
    expect(byteCapped.truncated).toBe(true)
    expect(byteCapped.entries.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify(byteCapped.entries), 'utf8')).toBeLessThanOrEqual(1500)
  })

  it('handles missing/symlinked directory, abort signals, and expired deadlines without throwing', async () => {
    const missing = await readRecentDiagnosticLogs(undefined, {
      limit: 10,
      maxBytes: 4096,
      deadlineAt: Date.now() + 5_000,
    })
    expect(missing).toMatchObject({ ok: false, code: 'UNAVAILABLE' })

    const dir = await createLogDir()
    const symDir = `${dir}-link`
    symlinkSync(dir, symDir)
    tempDirs.push(symDir)
    const symlinkDirResult = await readRecentDiagnosticLogs(symDir, {
      limit: 10,
      maxBytes: 4096,
      deadlineAt: Date.now() + 5_000,
    })
    expect(symlinkDirResult).toMatchObject({ ok: false, code: 'UNAVAILABLE' })

    const controller = new AbortController()
    controller.abort()
    const aborted = await readRecentDiagnosticLogs(
      dir,
      {
        limit: 10,
        maxBytes: 4096,
        deadlineAt: Date.now() + 5_000,
      },
      controller.signal,
    )
    expect(aborted).toMatchObject({ ok: false, code: 'CANCELLED' })

    const timedOut = await readRecentDiagnosticLogs(dir, {
      limit: 10,
      maxBytes: 4096,
      deadlineAt: Date.now() - 1,
    })
    expect(timedOut).toMatchObject({ ok: false, code: 'TIMEOUT' })
  })

  it('rejects symlinked parent logs directories and returns event-time newest entries across out-of-order multi-process appends', async () => {
    const parentTarget = await createLogDir()
    const envDirInsideTarget = join(parentTarget, 'production')
    mkdirSync(envDirInsideTarget, { recursive: true })
    const parentSymlink = `${parentTarget}-parent-link`
    symlinkSync(parentTarget, parentSymlink)
    tempDirs.push(parentSymlink)

    const parentSymlinkRes = await readRecentDiagnosticLogs(join(parentSymlink, 'production'), {
      limit: 10,
      maxBytes: SESSION_CONTROL_LOGS_MAX_BYTES,
      deadlineAt: Date.now() + 5_000,
    })
    expect(parentSymlinkRes).toMatchObject({ ok: false, code: 'UNAVAILABLE' })

    // Append an older Utility event AFTER a newer Main event in the same slot; limit=1 must return the newer timestamp.
    const orderedDir = await createLogDir()
    const newerMain = makeRecord({
      timestamp: '2026-12-08T12:00:05.000Z',
      operation: 'send',
      code: 'TIMEOUT',
      identity: { launchId: randomUUID(), appVersion: '0.1.0', process: 'main', pid: 1001 },
    })
    const olderUtility = makeRecord({
      timestamp: '2026-12-08T12:00:01.000Z',
      operation: 'send',
      code: 'protocol_error',
      identity: { launchId: randomUUID(), appVersion: '0.1.0', process: 'utility', pid: 1002 },
    })
    await writeFile(
      join(orderedDir, 'pact-0.jsonl'),
      `${JSON.stringify(newerMain)}\n${JSON.stringify(olderUtility)}\n`,
      'utf8',
    )
    const newestOnly = await readRecentDiagnosticLogs(orderedDir, {
      limit: 1,
      maxBytes: SESSION_CONTROL_LOGS_MAX_BYTES,
      deadlineAt: Date.now() + 5_000,
    })
    expect(newestOnly.ok).toBe(true)
    if (!newestOnly.ok) return
    expect(newestOnly.entries).toHaveLength(1)
    expect(newestOnly.entries[0]?.code).toBe('TIMEOUT')
    expect(newestOnly.entries[0]?.identity.process).toBe('main')
    expect(newestOnly.truncated).toBe(true)
  })
})
