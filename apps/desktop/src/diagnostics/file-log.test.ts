import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  link,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  LOG_DIRECTORY_BYTES,
  LOG_FILE_SLOTS,
  LOG_RETENTION_MS,
  LOG_SLOT_BYTES,
} from '@pact/contracts/diagnostics'

import { FileLog } from './file-log'

const roots = new Set<string>()
const writers = new Set<FileLog>()
afterEach(async () => {
  await Promise.all([...writers].map((writer) => writer.close().catch(() => undefined)))
  writers.clear()
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'pact-log-test-'))
  roots.add(root)
  const directory = join(root, 'logs', 'development')
  const writer = new FileLog(directory, process.pid)
  writers.add(writer)
  await writer.initialize()
  return { root, directory, writer }
}
const line = (launchId = randomUUID()): string =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), operation: 'app', phase: 'started', level: 'info', identity: { launchId, appVersion: '0.0.0', process: 'main', pid: process.pid } })}\n`

describe('Fixed shared file-log ownership', () => {
  it('keeps active files independent across concurrent owners and refuses an eleventh owner', async () => {
    const { directory, writer } = await fixture()
    const owners = [
      writer,
      ...Array.from({ length: LOG_FILE_SLOTS - 1 }, () => new FileLog(directory, process.pid)),
    ]
    for (const owner of owners) writers.add(owner)
    const lines = owners.map(() => line())
    await Promise.all(owners.map((owner, index) => owner.append(lines[index]!)))
    const extra = new FileLog(directory, process.pid)
    writers.add(extra)
    await expect(extra.append(line())).rejects.toThrow('NO_SLOT')
    const files = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'))
    expect(files).toHaveLength(LOG_FILE_SLOTS)
    expect(
      new Set(await Promise.all(files.map((name) => readFile(join(directory, name), 'utf8')))),
    ).toEqual(new Set(lines))
    await Promise.all(owners.map((owner) => owner.close()))
    expect((await readdir(directory)).filter((name) => name.startsWith('.'))).toHaveLength(0)
  })

  it('rotates before overflowing a single slot and keeps all owned bytes under the directory cap', async () => {
    const { directory, writer } = await fixture()
    const largeLine = `${JSON.stringify({ fixture: 'bounded', padding: 'x'.repeat(3900) })}\n`
    const writes = Math.ceil(LOG_SLOT_BYTES / Buffer.byteLength(largeLine)) + 1
    // oxlint-disable-next-line no-await-in-loop -- Exercise one real sequential append owner until the exact byte boundary.
    for (let i = 0; i < writes; i++) await writer.append(largeLine)
    const files = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'))
    expect(files).toHaveLength(2)
    const sizes = await Promise.all(
      files.map(async (name) => (await stat(join(directory, name))).size),
    )
    expect(sizes.every((size) => size <= LOG_SLOT_BYTES)).toBe(true)
    const owned = await Promise.all(
      (await readdir(directory)).map(async (name) => (await stat(join(directory, name))).size),
    )
    expect(owned.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(LOG_DIRECTORY_BYTES)
  })

  it('prunes expired inactive slots without touching a live writer or unrelated file', async () => {
    const { directory, writer } = await fixture()
    await writer.append(line())
    const activeFile = join(directory, 'pact-0.jsonl')
    const expiredFile = join(directory, 'pact-1.jsonl')
    const old = new Date(Date.now() - LOG_RETENTION_MS - 1000)
    await writeFile(expiredFile, line())
    await writeFile(join(directory, 'user-file.txt'), 'preserve user file')
    await utimes(activeFile, old, old)
    await utimes(expiredFile, old, old)
    const other = new FileLog(directory, process.pid)
    writers.add(other)
    await other.initialize()
    expect(await readFile(activeFile, 'utf8')).not.toBe('')
    await expect(stat(expiredFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(directory, 'user-file.txt'), 'utf8')).toBe('preserve user file')
  })

  it('repairs only a partial inactive tail, then protects complete records', async () => {
    const { directory, writer } = await fixture()
    const complete = line()
    const file = join(directory, 'pact-0.jsonl')
    await writeFile(file, complete + '{"partial":')
    await writer.initialize()
    expect(await readFile(file, 'utf8')).toBe(complete)
  })

  it('reclaims a proven dead owner, reports missing close evidence and keeps unknown ownership intact', async () => {
    const { directory, writer } = await fixture()
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      shell: false,
      stdio: 'ignore',
    })
    if (!child.pid) throw new Error('Owned process has no PID')
    await once(child, 'exit')
    const token = randomUUID(),
      launchId = randomUUID()
    const file = join(directory, 'pact-0.jsonl')
    await writeFile(
      file,
      JSON.stringify({
        operation: 'app',
        phase: 'started',
        identity: { launchId, pid: child.pid },
      }) + '\n',
    )
    await writeFile(join(directory, '.pact-0.owner'), JSON.stringify({ pid: child.pid, token }))
    await link(join(directory, '.pact-0.owner'), join(directory, '.pact-0.lock'))
    expect(await writer.initialize()).toBe(1)
    expect((await readdir(directory)).filter((name) => name.startsWith('.'))).toHaveLength(0)
    await writeFile(join(directory, '.pact-0.owner'), '')
    const original = await readFile(file, 'utf8')
    await writer.initialize()
    await writer.append(line())
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(await readFile(join(directory, '.pact-0.owner'), 'utf8')).toBe('')
  })

  it('reclaims orphan dead-owner .lock files without touching live-owner, corrupt-owner, or symlink locks', async () => {
    const { root, directory, writer } = await fixture()
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      shell: false,
      stdio: 'ignore',
    })
    if (!child.pid) throw new Error('Owned process has no PID')
    await once(child, 'exit')

    // All ten slots hold orphan dead-PID .lock files with no .owner files (exact stall pattern).
    for (let index = 0; index < LOG_FILE_SLOTS; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Populate each fixed slot deterministically.
      await writeFile(
        join(directory, `.pact-${index}.lock`),
        JSON.stringify({ pid: child.pid, token: randomUUID() }),
      )
    }
    const record = line()
    await writer.append(record)
    await writer.close()
    const files = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'))
    expect(files).toHaveLength(1)
    expect(await readFile(join(directory, files[0]!), 'utf8')).toBe(record)

    // Remaining slots: orphan live-PID .lock must stay intact.
    const liveLock = join(directory, '.pact-0.lock')
    const livePayload = JSON.stringify({ pid: process.pid, token: randomUUID() })
    await writeFile(liveLock, livePayload)
    // Corrupt .owner paired with a dead-PID .lock must still fail closed.
    await writeFile(join(directory, '.pact-1.owner'), '')
    await writeFile(
      join(directory, '.pact-1.lock'),
      JSON.stringify({ pid: child.pid, token: randomUUID() }),
    )
    // Symlink .lock targeting a dead-PID JSON file must never be unlinked or followed.
    const external = join(root, 'external-owner.json')
    const deadPayload = JSON.stringify({ pid: child.pid, token: randomUUID() })
    await writeFile(external, deadPayload)
    await rm(join(directory, '.pact-2.lock'), { force: true })
    await symlink(external, join(directory, '.pact-2.lock'))

    const second = new FileLog(directory, process.pid)
    writers.add(second)
    await second.append(line())
    await second.close()

    expect(await readFile(liveLock, 'utf8')).toBe(livePayload)
    expect(await readFile(join(directory, '.pact-1.owner'), 'utf8')).toBe('')
    expect(await readFile(external, 'utf8')).toBe(deadPayload)
    expect((await stat(join(directory, '.pact-2.lock'))).isFile()).toBe(true)
  })

  it('recovers mismatched dead markers, skips slots held by another reaper, and clears stale .reap only under exclusiveDirectory', async () => {
    const { root, directory, writer } = await fixture()
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      shell: false,
      stdio: 'ignore',
    })
    if (!child.pid) throw new Error('Owned process has no PID')
    await once(child, 'exit')

    // Slot 0 has mismatched dead .owner (B) and dead .lock (A) with distinct tokens.
    await writeFile(
      join(directory, '.pact-0.owner'),
      JSON.stringify({ pid: child.pid, token: randomUUID() }),
    )
    await writeFile(
      join(directory, '.pact-0.lock'),
      JSON.stringify({ pid: child.pid, token: randomUUID() }),
    )
    // Slot 1 has a live reaper holding .reap next to a dead .lock; competing claim must skip without creating .owner.
    const liveReapPayload = JSON.stringify({ pid: process.pid, token: randomUUID() })
    await writeFile(join(directory, '.pact-1.reap'), liveReapPayload)
    await writeFile(
      join(directory, '.pact-1.lock'),
      JSON.stringify({ pid: child.pid, token: randomUUID() }),
    )
    // Slot 2 has a legacy 0-byte .reap + dead .lock; non-exclusive writer must leave it untouched.
    await writeFile(join(directory, '.pact-2.reap'), '')
    const slot2DeadLock = JSON.stringify({ pid: child.pid, token: randomUUID() })
    await writeFile(join(directory, '.pact-2.lock'), slot2DeadLock)

    const record = line()
    await writer.append(record)
    await writer.close()
    expect(await readFile(join(directory, 'pact-0.jsonl'), 'utf8')).toBe(record)
    // Slot 1 must NOT have a competing .owner created while live .reap is held.
    await expect(stat(join(directory, '.pact-1.owner'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(directory, '.pact-1.reap'), 'utf8')).toBe(liveReapPayload)
    // Slot 2 legacy 0-byte .reap stays intact for non-exclusive writer.
    expect(await readFile(join(directory, '.pact-2.reap'), 'utf8')).toBe('')

    // Exclusive single-instance recovery clears legacy 0-byte .reap and dead-PID .reap across all slots,
    // while preserving live-PID, corrupt non-empty, symlink, and hardlinked .reap files.
    const slot3DeadReap = JSON.stringify({ pid: child.pid, token: randomUUID() })
    await writeFile(join(directory, '.pact-3.reap'), slot3DeadReap)
    await writeFile(
      join(directory, '.pact-3.lock'),
      JSON.stringify({ pid: child.pid, token: randomUUID() }),
    )
    await writeFile(join(directory, '.pact-4.reap'), 'not-json')
    await writeFile(
      join(directory, '.pact-4.lock'),
      JSON.stringify({ pid: child.pid, token: randomUUID() }),
    )
    const externalReap = join(root, 'external-reap.txt')
    await writeFile(externalReap, '')
    await symlink(externalReap, join(directory, '.pact-5.reap'))
    const linkedReap = join(root, 'linked-reap.txt')
    await writeFile(linkedReap, '')
    await link(linkedReap, join(directory, '.pact-6.reap'))

    const exclusive = new FileLog(directory, process.pid, { exclusiveDirectory: true })
    writers.add(exclusive)
    await exclusive.initialize()
    await expect(stat(join(directory, '.pact-2.reap'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(directory, '.pact-3.reap'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(directory, '.pact-1.reap'), 'utf8')).toBe(liveReapPayload)
    expect(await readFile(join(directory, '.pact-4.reap'), 'utf8')).toBe('not-json')
    expect(await readFile(externalReap, 'utf8')).toBe('')
    expect((await stat(join(directory, '.pact-5.reap'))).isFile()).toBe(true)
    expect((await stat(join(directory, '.pact-6.reap'))).isFile()).toBe(true)

    // With all other slots occupied or blocked, exclusive writer can now reclaim slot 2 (legacy 0-byte .reap cleared).
    await writeFile(join(directory, 'pact-2.jsonl'), '')
    const exclusiveRecord = line()
    for (let index = 0; index < LOG_FILE_SLOTS; index += 1) {
      if (index === 2) continue
      // oxlint-disable-next-line no-await-in-loop -- Block every slot except slot 2 to force slot 2 reclamation.
      await writeFile(
        join(directory, `.pact-${index}.lock`),
        JSON.stringify({ pid: process.pid, token: randomUUID() }),
      )
    }
    await exclusive.append(exclusiveRecord)
    await exclusive.close()
    expect(await readFile(join(directory, 'pact-2.jsonl'), 'utf8')).toBe(exclusiveRecord)

    // Distinct .owner and .lock files carrying the same dead token, each with an extra external hardlink,
    // must fail closed without unlinking either marker.
    const sameToken = JSON.stringify({ pid: child.pid, token: randomUUID() })
    const extOwner = join(root, 'ext-owner-alias')
    const extLock = join(root, 'ext-lock-alias')
    await writeFile(extOwner, sameToken)
    await writeFile(extLock, sameToken)
    await rm(join(directory, '.pact-2.owner'), { force: true })
    await rm(join(directory, '.pact-2.lock'), { force: true })
    await link(extOwner, join(directory, '.pact-2.owner'))
    await link(extLock, join(directory, '.pact-2.lock'))
    const blocked = new FileLog(directory, process.pid, { exclusiveDirectory: true })
    writers.add(blocked)
    await expect(blocked.append(line())).rejects.toThrow('NO_SLOT')
    expect((await stat(join(directory, '.pact-2.owner'))).nlink).toBe(2)
    expect((await stat(join(directory, '.pact-2.lock'))).nlink).toBe(2)
  })

  it('refuses a symlink or hardlink before mutating its external target', async () => {
    const { root, directory, writer } = await fixture()
    const target = join(root, 'original.txt')
    await writeFile(target, 'must remain intact')
    await symlink(target, join(directory, 'pact-0.jsonl'))
    await expect(writer.append(line())).rejects.toThrow('EACCES')
    expect(await readFile(target, 'utf8')).toBe('must remain intact')
    await rm(join(directory, 'pact-0.jsonl'))
    await link(target, join(directory, 'pact-0.jsonl'))
    await expect(writer.append(line())).rejects.toThrow('EACCES')
    expect(await readFile(target, 'utf8')).toBe('must remain intact')
  })

  it('keeps private permissions and releases ownership after one hundred open/close cycles', async () => {
    const { directory, writer } = await fixture()
    for (let i = 0; i < 100; i++) {
      // oxlint-disable-next-line no-await-in-loop -- The same owner must release before reacquiring its next slot.
      await writer.append(line())
      // oxlint-disable-next-line no-await-in-loop
      await writer.close()
    }
    const names = await readdir(directory)
    expect(names.filter((name) => name.startsWith('.'))).toHaveLength(0)
    expect(names.filter((name) => name.endsWith('.jsonl'))).toHaveLength(LOG_FILE_SLOTS)
  })
  it.runIf(process.platform !== 'win32')(
    'uses private POSIX directory and file permissions',
    async () => {
      const { directory, writer } = await fixture()
      await writer.append(line())
      expect((await stat(directory)).mode & 0o777).toBe(0o700)
      expect((await stat(join(directory, 'pact-0.jsonl'))).mode & 0o777).toBe(0o600)
    },
  )
})
