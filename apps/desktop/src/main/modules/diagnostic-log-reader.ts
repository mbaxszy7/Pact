import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  DIAGNOSTIC_LOG_TAIL_CHUNK_BYTES,
  LOG_FILE_SLOTS,
  LOG_RECORD_BYTES,
  LOG_SLOT_BYTES,
  diagnosticLogReadInputSchema,
  diagnosticRecordSchema,
  type DiagnosticLogReadInput,
  type DiagnosticLogReadResult,
  type DiagnosticRecord,
} from '@pact/contracts'

const MAX_LINE_CARRY_BYTES = LOG_RECORD_BYTES * 2
const MAX_TOTAL_SCAN_BYTES = LOG_SLOT_BYTES * 2

const ALLOWLISTED_SLOTS = Array.from({ length: LOG_FILE_SLOTS }, (_, index) => ({
  index,
  name: `pact-${index}.jsonl`,
}))

function matchesFilter(
  record: DiagnosticRecord,
  input: DiagnosticLogReadInput,
  sinceMs: number | undefined,
  untilMs: number | undefined,
): boolean {
  if (input.sessionId !== undefined && record.sessionId !== input.sessionId) return false
  if (input.runId !== undefined && record.runId !== input.runId) return false
  if (input.agentId !== undefined && record.agentId !== input.agentId) return false
  if (input.level !== undefined && record.level !== input.level) return false
  if (input.operation !== undefined && record.operation !== input.operation) return false
  if (sinceMs !== undefined || untilMs !== undefined) {
    const ts = Date.parse(record.timestamp)
    if (!Number.isFinite(ts)) return false
    if (sinceMs !== undefined && ts < sinceMs) return false
    if (untilMs !== undefined && ts > untilMs) return false
  }
  return true
}

function compareNewestFirst(
  left: { readonly tsMs: number; readonly encounterOrder: number },
  right: { readonly tsMs: number; readonly encounterOrder: number },
): number {
  return right.tsMs - left.tsMs || left.encounterOrder - right.encounterOrder
}

function addWarning(warnings: string[], message: string): void {
  if (warnings.length < 8 && !warnings.includes(message)) {
    warnings.push(message.slice(0, 240))
  }
}

interface SlotCandidate {
  readonly index: number
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
  readonly dev: bigint
  readonly ino: bigint
}

/**
 * Main-owned bounded reverse-tail reader for Pact's fixed 10-slot diagnostic JSONL files.
 *
 * Reads directly from Main outside `log-worker.ts` (avoiding its 16 MiB heap / 1s watchdog),
 * strictly allowlists `pact-0.jsonl`..`pact-9.jsonl`, validates non-symlink regular single-link
 * files with `O_NOFOLLOW`, scans backwards in bounded 64 KiB chunks, validates every record
 * through `diagnosticRecordSchema` (redaction by schema), and catches all FS/JSON errors locally
 * without ever faulting `DiagnosticLogs`.
 */
export async function readRecentDiagnosticLogs(
  directory: string | undefined,
  rawInput: unknown,
  signal?: AbortSignal,
  options?: { readonly untilMs?: number | undefined },
): Promise<DiagnosticLogReadResult> {
  if (signal?.aborted) {
    return {
      ok: false,
      code: 'CANCELLED',
      message: 'Diagnostic log read was cancelled before start.',
    }
  }
  const parsed = diagnosticLogReadInputSchema.safeParse(rawInput)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'IO',
      message: 'Diagnostic log read parameters are invalid.',
    }
  }
  if (!directory) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      message: 'Diagnostic log directory is not available.',
    }
  }

  const input = parsed.data
  const sinceMs = input.since !== undefined ? Date.parse(input.since) : undefined
  const untilMs =
    options?.untilMs !== undefined && Number.isFinite(options.untilMs) ? options.untilMs : undefined
  if (Date.now() >= input.deadlineAt) {
    return { ok: false, code: 'TIMEOUT', message: 'Diagnostic log read timed out.' }
  }

  let expectedDirIdentity: { readonly dev: bigint; readonly ino: bigint }
  const parentLogsDir = dirname(directory)
  let expectedParentIdentity: { readonly dev: bigint; readonly ino: bigint }
  try {
    // Reject symlinked parent `logs` directory as well as symlinked leaf `logs/<env>` directory,
    // matching FileLog.initialize's directory trust boundary.
    const parentStat = await lstat(parentLogsDir, { bigint: true })
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        message: 'Diagnostic log parent directory is not a valid local directory.',
      }
    }
    expectedParentIdentity = { dev: parentStat.dev, ino: parentStat.ino }
    const dirStat = await lstat(directory, { bigint: true })
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        message: 'Diagnostic log directory is not a valid local directory.',
      }
    }
    expectedDirIdentity = { dev: dirStat.dev, ino: dirStat.ino }
  } catch {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      message: 'Diagnostic log directory could not be accessed.',
    }
  }

  const verifyDirectoryUnchanged = async (): Promise<boolean> => {
    try {
      const [pStat, dStat] = await Promise.all([
        lstat(parentLogsDir, { bigint: true }),
        lstat(directory, { bigint: true }),
      ])
      return (
        !pStat.isSymbolicLink() &&
        pStat.isDirectory() &&
        pStat.dev === expectedParentIdentity.dev &&
        pStat.ino === expectedParentIdentity.ino &&
        !dStat.isSymbolicLink() &&
        dStat.isDirectory() &&
        dStat.dev === expectedDirIdentity.dev &&
        dStat.ino === expectedDirIdentity.ino
      )
    } catch {
      return false
    }
  }

  const warnings: string[] = []
  const candidates: SlotCandidate[] = []

  const statResults = await Promise.all(
    ALLOWLISTED_SLOTS.map(async (slot) => {
      const slotPath = join(directory, slot.name)
      try {
        const st = await lstat(slotPath, { bigint: true })
        return { slot, slotPath, st }
      } catch (error) {
        const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
        if (code !== 'ENOENT') {
          addWarning(warnings, `Skipped unreadable diagnostic slot ${slot.name}.`)
        }
        return undefined
      }
    }),
  )

  for (const item of statResults) {
    if (!item) continue
    const { slot, slotPath, st } = item
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
      addWarning(warnings, `Skipped unsafe diagnostic slot ${slot.name}.`)
      continue
    }
    const size = Number(st.size)
    if (!Number.isSafeInteger(size) || size <= 0) continue
    if (size > LOG_SLOT_BYTES) {
      addWarning(warnings, `Skipped oversized diagnostic slot ${slot.name}.`)
      continue
    }
    candidates.push({
      index: slot.index,
      path: slotPath,
      mtimeMs: Number(st.mtimeMs),
      size,
      dev: st.dev,
      ino: st.ino,
    })
  }

  const orderedSlots = candidates.toSorted((a, b) => b.mtimeMs - a.mtimeMs || b.index - a.index)
  // Maintain a bounded top-K buffer ordered by event timestamp (newest first), since Utility
  // records timestamps prior to IPC delivery and may land slightly after newer Main entries.
  const ranked: Array<{
    readonly record: DiagnosticRecord
    readonly tsMs: number
    readonly encounterOrder: number
    readonly encodedBytes: number
  }> = []
  let encounterSeq = 0
  let totalMatched = 0
  let truncated = false
  let scannedBytes = 0
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)

  let hitScanBudget = false

  const admitLine = (rawLine: string): void => {
    const trimmed = rawLine.trim()
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > LOG_RECORD_BYTES) return
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(trimmed)
    } catch {
      return
    }
    const validated = diagnosticRecordSchema.safeParse(parsedJson)
    if (!validated.success) return
    if (!matchesFilter(validated.data, input, sinceMs, untilMs)) return

    totalMatched += 1
    const parsedTs = Date.parse(validated.data.timestamp)
    const tsMs = Number.isFinite(parsedTs) ? parsedTs : 0
    const encodedBytes = Buffer.byteLength(JSON.stringify(validated.data), 'utf8')
    const item = {
      record: validated.data,
      tsMs,
      encounterOrder: encounterSeq++,
      encodedBytes,
    }
    if (ranked.length < input.limit) {
      ranked.push(item)
      ranked.sort(compareNewestFirst)
      return
    }
    truncated = true
    const oldest = ranked[ranked.length - 1]
    if (oldest && compareNewestFirst(item, oldest) < 0) {
      ranked[ranked.length - 1] = item
      ranked.sort(compareNewestFirst)
    }
  }

  for (const slot of orderedSlots) {
    if (hitScanBudget) break
    if (signal?.aborted) {
      return { ok: false, code: 'CANCELLED', message: 'Diagnostic log read was cancelled.' }
    }
    if (Date.now() >= input.deadlineAt) {
      truncated = true
      addWarning(warnings, 'Stopped log scan early at read deadline.')
      break
    }
    if (scannedBytes >= MAX_TOTAL_SCAN_BYTES) {
      truncated = true
      break
    }
    // Re-verify parent `logs` and leaf directory identities before opening each slot.
    // oxlint-disable-next-line no-await-in-loop -- Directory identity check must precede slot open.
    if (!(await verifyDirectoryUnchanged())) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        message: 'Diagnostic log directory identity changed during read.',
      }
    }

    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      // oxlint-disable-next-line no-await-in-loop -- Slots must be scanned sequentially newest-first to stop at caps.
      handle = await open(slot.path, openFlags)
      // oxlint-disable-next-line no-await-in-loop -- Re-verify opened fd identity before reading.
      const fdStat = await handle.stat({ bigint: true })
      const fdSize = Number(fdStat.size)
      if (
        !fdStat.isFile() ||
        fdStat.nlink !== 1n ||
        fdStat.dev !== slot.dev ||
        fdStat.ino !== slot.ino ||
        !Number.isSafeInteger(fdSize) ||
        fdSize <= 0 ||
        fdSize > LOG_SLOT_BYTES
      ) {
        continue
      }

      let position = fdSize
      let carry: Buffer = Buffer.alloc(0)

      while (position > 0) {
        if (signal?.aborted) {
          return { ok: false, code: 'CANCELLED', message: 'Diagnostic log read was cancelled.' }
        }
        if (Date.now() >= input.deadlineAt) {
          truncated = true
          hitScanBudget = true
          addWarning(warnings, 'Stopped log scan early at read deadline.')
          break
        }
        const remainingScanBudget = MAX_TOTAL_SCAN_BYTES - scannedBytes
        if (remainingScanBudget <= 0) {
          truncated = true
          hitScanBudget = true
          break
        }

        const chunkLength = Math.min(DIAGNOSTIC_LOG_TAIL_CHUNK_BYTES, position, remainingScanBudget)
        const nextPosition = position - chunkLength
        const buffer = Buffer.allocUnsafe(chunkLength)
        // oxlint-disable-next-line no-await-in-loop -- Reverse tail chunks must be read sequentially from EOF.
        const { bytesRead } = await handle.read(buffer, 0, chunkLength, nextPosition)
        if (bytesRead <= 0) break
        scannedBytes += bytesRead
        position = nextPosition

        const slice = bytesRead === chunkLength ? buffer : buffer.subarray(0, bytesRead)
        const combined = carry.length > 0 ? Buffer.concat([slice, carry]) : slice

        let lineEnd = combined.length
        for (let idx = combined.length - 1; idx >= 0; idx -= 1) {
          if (combined[idx] === 0x0a) {
            if (lineEnd > idx + 1) {
              const line = combined.subarray(idx + 1, lineEnd).toString('utf8')
              admitLine(line)
            }
            lineEnd = idx
          }
        }

        if (lineEnd > MAX_LINE_CARRY_BYTES) {
          // Drop oversized corrupt/partial line carry to keep memory strictly bounded.
          carry = Buffer.alloc(0)
        } else {
          carry = Buffer.from(combined.subarray(0, lineEnd))
        }
      }

      if (!hitScanBudget && carry.length > 0 && position === 0) {
        admitLine(carry.toString('utf8'))
      }
    } catch {
      addWarning(warnings, `Skipped slot ${slot.index} during concurrent log rotation.`)
    } finally {
      if (handle) {
        // oxlint-disable-next-line no-await-in-loop -- Always release each opened slot descriptor immediately.
        await handle.close().catch(() => undefined)
      }
    }
  }

  const entries: DiagnosticRecord[] = []
  let serializedBytes = 2 // JSON array brackets `[]`
  for (const item of ranked) {
    const separatorBytes = entries.length > 0 ? 1 : 0
    if (serializedBytes + separatorBytes + item.encodedBytes > input.maxBytes) {
      truncated = true
      break
    }
    entries.push(item.record)
    serializedBytes += separatorBytes + item.encodedBytes
  }
  if (totalMatched > entries.length) {
    truncated = true
  }

  return {
    ok: true,
    entries,
    truncated,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
