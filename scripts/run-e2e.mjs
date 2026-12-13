import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  isExternalPullRequestEnvironment,
  loadProviderConfiguration,
} from '../tests/e2e/provider-environment.ts'
import { collectUiDiagnostics, writeUiReports } from './ci-ui-diagnostics.mjs'
import { publicReportIdentity, readE2EJson, reportRepository } from './e2e-report.mjs'
import {
  AGY_COLLAB_OPT_IN,
  agyCollaborationGrep,
  agyCollaborationRealCases,
  coreRealGrep,
  evaluateAgyCollaborationReport,
  evaluateRealReport,
  requireRealScope,
  writeAgyCollaborationReport,
  writeRealReport,
} from './real-e2e-policy.mjs'
import { isScriptEntry } from './script-entry.mjs'

const outputLimit = 256 * 1024
const terminationGrace = 5000
const confirmationDeadline = 5000
const groupCheckInterval = 25
const ownershipSampleInterval = 1000
const maxOwnedProcesses = 256
const maxOwnedGroups = 16
const totalDeadline = 2 * 60 * 60_000
const buildDeadline = 5 * 60_000
const repositoryRoot = resolve(import.meta.dirname, '..')
const safeErrors = new WeakSet()

function failure(message) {
  const error = new Error(message)
  safeErrors.add(error)
  return error
}

function safeCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(error.code)
    ? error.code
    : 'unknown'
}

function scrubHeaders(text) {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/giu, '$1 [REDACTED]')
    .replace(
      /(\b(?:authorization|proxy-authorization|x-api-key|api-key|[a-z_]*api_key|[a-z_]*auth_token|password|secret|cookie|set-cookie)["']?\s*[:=]\s*["']?)[^\r\n]+/giu,
      '$1[REDACTED]',
    )
}

function readProcessTable(timeout = 1000) {
  return new Promise((resolveTable, reject) => {
    execFile(
      '/bin/ps',
      ['-axo', 'pid=,ppid=,pgid=,lstart=,stat='],
      {
        env: { PATH: process.env.PATH, LC_ALL: 'C' },
        encoding: 'utf8',
        timeout,
        maxBuffer: 256 * 1024,
        shell: false,
      },
      (error, output) => {
        if (error) {
          const signal = ['SIGTERM', 'SIGKILL'].includes(error.signal) ? error.signal : 'none'
          reject(
            failure(
              `E2E process ownership query failed (${safeCode(error)}; timeout=${timeout}ms; killed=${Boolean(error.killed)}; signal=${signal}; stdoutBytes=${Buffer.byteLength(output ?? '')}).`,
            ),
          )
          return
        }
        const lines = output.trim().split('\n')
        if (lines.length > 4096) {
          reject(failure('E2E process ownership query exceeded 4096 rows.'))
          return
        }
        const rows = new Map()
        for (const line of lines) {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s+([A-Za-z+<>?]{1,8})\s*$/u.exec(line)
          if (!match) {
            const fields = line.trim().split(/\s+/u)
            const flags = fields.at(-1) ?? ''
            reject(
              failure(
                `E2E process ownership query returned an invalid row (pidFields=${/^\s*\d+\s+\d+\s+\d+\s/u.test(line)}; fieldCount=${Math.min(fields.length, 4097)}; stat=${/^[A-Za-z+<>?]{1,8}$/u.test(flags) ? flags : 'unrecognized'}).`,
              ),
            )
            return
          }
          const [, pidText, parentText, groupText, started, stat] = match
          const pid = Number(pidText)
          const ppid = Number(parentText)
          const pgid = Number(groupText)
          if (![pid, ppid, pgid].every(Number.isSafeInteger) || started.length > 64) {
            reject(failure('E2E process ownership query returned an invalid identity.'))
            return
          }
          rows.set(pid, { pid, ppid, pgid, started, stat })
        }
        resolveTable(rows)
      },
    )
  })
}

function sameProcess(known, row) {
  return row && known.pid === row.pid && known.pgid === row.pgid && known.started === row.started
}

/** One job owns its verified descendant groups, bounded buffers and termination timers. */
export function run(
  args,
  timeout,
  {
    executable = 'pnpm',
    cwd = repositoryRoot,
    env = process.env,
    signal,
    redact = (text) => text,
    write,
    onState = () => {},
    onOwnership,
    posixOwnedGroupLimit,
    windowsArgumentMode,
    inspectProcesses = readProcessTable,
  } = {},
) {
  if (signal?.aborted) return Promise.reject(failure('E2E job cancelled before admission.'))
  if (
    windowsArgumentMode !== undefined &&
    (process.platform !== 'win32' || windowsArgumentMode !== 'nsis')
  )
    return Promise.reject(failure('The named NSIS argument mode requires a Windows Job.'))
  if (
    posixOwnedGroupLimit !== undefined &&
    (!Number.isSafeInteger(posixOwnedGroupLimit) ||
      posixOwnedGroupLimit < 1 ||
      posixOwnedGroupLimit > maxOwnedGroups)
  )
    return Promise.reject(failure('POSIX owned-group limit must be an integer from 1 to 16.'))
  if (process.platform === 'win32' && posixOwnedGroupLimit !== undefined)
    return Promise.reject(failure('A POSIX owned-group limit cannot apply to a Windows Job.'))
  const groupLimit = posixOwnedGroupLimit ?? maxOwnedGroups
  if (process.platform === 'win32') {
    return import('./run-e2e-windows.mjs').then(({ runWindows }) =>
      runWindows(
        args,
        timeout,
        { executable, cwd, env, signal, redact, write, onState, windowsArgumentMode },
        { failure, scrubHeaders },
      ),
    )
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return Promise.reject(failure('E2E job deadline must be positive and finite.'))
  }
  return new Promise((done, reject) => {
    let child
    try {
      child = spawn(executable, args, {
        cwd,
        env,
        detached: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(failure(`E2E job could not start (${safeCode(error)}).`))
      return
    }
    const buffers = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
    const abort = new AbortController()
    let bufferedBytes = 0
    let maxBufferedBytes = 0
    let stopping = false
    let settled = false
    let directClosed = false
    let pumpsClosed = false
    let groupGone = !child.pid
    let exitCode = 1
    let startupError
    let killTimer
    let confirmTimer
    let groupTimer
    let observerFailed = false
    const ownedProcesses = new Map()
    const ownedGroups = new Map(
      child.pid ? [[child.pid, { admitted: true, started: undefined }]] : [],
    )
    let ownershipEvidenceIncomplete = false
    let cleanupError
    let ownershipProbeIncomplete = false
    let ownershipSequence = 0
    let ownershipSample
    let ownershipTimer
    let cleanupRefreshing = false
    const uncertainGroups = new Map()
    const invalidGroups = new Set()
    const sentSignals = new Map()
    let requestedSignal
    let drainTimer

    const state = (kind, reason) => {
      if (observerFailed) return
      try {
        onState({
          kind,
          reason,
          pid: child.pid ?? null,
          bufferedBytes,
          maxBufferedBytes,
          groupGone,
          ownedProcessCount: identityCount(),
          ownedGroupCount: admittedGroupCount(),
          cleanupGroupCount: ownedGroups.size,
          ownershipEvidenceIncomplete,
          ownershipProbeIncomplete,
          ...(cleanupError && safeErrors.has(cleanupError)
            ? { cleanupFailure: cleanupError.message }
            : {}),
          ...(startupError && safeErrors.has(startupError)
            ? { failure: startupError.message }
            : {}),
        })
      } catch {
        observerFailed = true
        stop('observer-failed')
      }
    }
    const groupExists = (pgid) => {
      try {
        process.kill(-pgid, 0)
        return true
      } catch (error) {
        if (error.code === 'ESRCH') return false
        if (error.code === 'EPERM') return true
        throw failure(`E2E process-group check failed (${safeCode(error)}).`)
      }
    }
    const groupAlive = () => {
      let alive = false
      for (const pgid of ownedGroups.keys()) {
        try {
          alive = groupExists(pgid) || alive
        } catch (error) {
          recordFailure(error)
          alive = true
        }
      }
      return alive
    }
    const admittedGroupCount = () =>
      [...ownedGroups.values()].filter((group) => group.admitted).length
    const recordFailure = (error) => {
      if (!startupError) startupError = error
      else if (error !== startupError) cleanupError ??= error
    }
    const identityCount = () =>
      ownedProcesses.size +
      [...uncertainGroups.values()].reduce((count, pending) => count + pending.identities.length, 0)
    const pendingConfirmations = () =>
      [...uncertainGroups].filter(([pgid]) => !invalidGroups.has(pgid))
    const retainInvalidGroup = (pgid, previous) => {
      invalidGroups.add(pgid)
      const retained = new Map(
        (uncertainGroups.get(pgid)?.identities ?? []).map((known) => [known.pid, known]),
      )
      for (const known of [...previous, ...ownedProcesses.values()]) {
        if (known.pgid === pgid) retained.set(known.pid, known)
      }
      uncertainGroups.set(pgid, {
        identities: [...retained.values()],
        deadline: performance.now(),
      })
      for (const [pid, known] of ownedProcesses) {
        if (known.pgid === pgid) ownedProcesses.delete(pid)
      }
    }
    const observeOwnership = (stage, rows, problem) => {
      if (typeof onOwnership !== 'function' || ownershipProbeIncomplete) return
      const snapshot = {
        stage,
        sequence: ++ownershipSequence,
        elapsedMs: Math.round(performance.now()),
        rootPid: child.pid ?? null,
        requestedSignal: requestedSignal ?? null,
        problem: problem && safeErrors.has(problem) ? problem.message : null,
        admittedGroupCount: admittedGroupCount(),
        evidenceIncomplete: ownershipEvidenceIncomplete,
        groups: [...ownedGroups].map(([pgid, group]) => ({
          pgid,
          admitted: group.admitted,
          started: group.started ?? null,
          uncertain: uncertainGroups.has(pgid),
          invalid: invalidGroups.has(pgid),
          signal: sentSignals.get(pgid) ?? null,
        })),
        identities: [
          ...ownedProcesses.values(),
          ...[...uncertainGroups.values()].flatMap((pending) => pending.identities),
        ].map((known) => ({
          pid: known.pid,
          ppid: known.ppid,
          pgid: known.pgid,
          started: known.started,
          observed: sameProcess(known, rows.get(known.pid)) === true,
          stat: rows.get(known.pid)?.stat ?? null,
        })),
      }
      // A diagnostic callback never becomes a second owner or changes the job's
      // verdict. Its fixed scalar snapshot has the existing identity bounds.
      try {
        if (
          snapshot.groups.length > maxOwnedProcesses ||
          snapshot.identities.length > maxOwnedProcesses ||
          Buffer.byteLength(JSON.stringify(snapshot)) > 64 * 1024
        )
          throw new Error('Ownership observation exceeded its bound')
        const observation = onOwnership(snapshot)
        if (observation !== undefined) {
          // The contract is synchronous/void. Observe one invalid return's
          // rejection without awaiting it or admitting another callback.
          ownershipProbeIncomplete = true
          void Promise.resolve(observation).catch(() => {})
        }
      } catch {
        ownershipProbeIncomplete = true
      }
    }
    const retireGroup = (pgid) => {
      ownedGroups.delete(pgid)
      uncertainGroups.delete(pgid)
      invalidGroups.delete(pgid)
      sentSignals.delete(pgid)
      for (const [pid, known] of ownedProcesses) {
        if (known.pgid === pgid) ownedProcesses.delete(pid)
      }
    }
    const refreshOwnership = () => {
      if (ownershipSample) return ownershipSample
      ownershipSample = (async () => {
        let rows
        const retired = new Set()
        let problem
        do {
          for (const [pgid, pending] of uncertainGroups) {
            if (invalidGroups.has(pgid)) continue
            if (pending.deadline > performance.now()) continue
            try {
              if (groupExists(pgid)) {
                retainInvalidGroup(pgid, [])
                problem ??= failure(
                  'E2E owned group has no previously verified live process anchor after confirmation deadline.',
                )
              } else {
                retireGroup(pgid)
                retired.add(pgid)
              }
            } catch (error) {
              retainInvalidGroup(pgid, [])
              problem ??= error
            }
          }
          const available = Math.min(
            1000,
            ...pendingConfirmations().map(([, pending]) => pending.deadline - performance.now()),
          )
          // oxlint-disable-next-line no-await-in-loop -- One OS query owns the single-flight; unknown groups retain a fixed five-second deadline.
          rows = await inspectProcesses(Math.max(1, Math.floor(available)))
          const previous = [...ownedProcesses.values()]
          const root = rows.get(child.pid)
          const rootGroup = ownedGroups.get(child.pid)
          if (
            rootGroup &&
            !rootGroup.started &&
            !uncertainGroups.has(child.pid) &&
            !invalidGroups.has(child.pid) &&
            identityCount() < maxOwnedProcesses &&
            root?.ppid === process.pid &&
            root.pgid === child.pid
          ) {
            ownedProcesses.set(root.pid, root)
            rootGroup.started = root.started
          }
          for (const [pid, known] of ownedProcesses) {
            if (!sameProcess(known, rows.get(pid))) ownedProcesses.delete(pid)
          }
          const verifiedGroups = new Set()
          for (const [pgid, group] of ownedGroups) {
            try {
              if (!groupExists(pgid)) {
                retireGroup(pgid)
                retired.add(pgid)
                continue
              }
            } catch (error) {
              retainInvalidGroup(pgid, previous)
              problem ??= error
              continue
            }
            if (invalidGroups.has(pgid)) {
              problem ??= failure('E2E owned group identity remains unconfirmed.')
              continue
            }
            const leader = rows.get(pgid)
            const started = group.started
            if (!started || (leader && leader.started !== started)) {
              retainInvalidGroup(pgid, previous)
              problem ??= failure('E2E owned group lost its verifiable process identity.')
              continue
            }
            const pending = uncertainGroups.get(pgid)
            if (pending) {
              for (const known of pending.identities) {
                const row = rows.get(known.pid)
                if (sameProcess(known, row)) ownedProcesses.set(row.pid, row)
              }
            }
            if ([...ownedProcesses.values()].some((known) => known.pgid === pgid)) {
              verifiedGroups.add(pgid)
              uncertainGroups.delete(pgid)
              continue
            }
            if (!pending) {
              uncertainGroups.set(pgid, {
                identities: previous.filter((known) => known.pgid === pgid),
                deadline: performance.now() + confirmationDeadline,
              })
            }
            if (performance.now() >= uncertainGroups.get(pgid).deadline) {
              retainInvalidGroup(pgid, previous)
              problem ??= failure(
                'E2E owned group has no previously verified live process anchor after confirmation deadline.',
              )
            }
          }
          let changed = true
          while (changed) {
            changed = false
            for (const row of rows.values()) {
              if (
                ownedProcesses.has(row.pid) ||
                retired.has(row.pgid) ||
                uncertainGroups.has(row.pgid) ||
                invalidGroups.has(row.pgid)
              )
                continue
              if (!verifiedGroups.has(row.pgid) && !ownedProcesses.has(row.ppid)) continue
              if (identityCount() >= maxOwnedProcesses) {
                ownershipEvidenceIncomplete = true
                problem ??= failure('E2E job exceeded 256 owned process identities.')
                continue
              }
              ownedProcesses.set(row.pid, row)
              changed = true
            }
          }
          for (const known of ownedProcesses.values()) {
            if (ownedGroups.has(known.pgid)) continue
            const leader = rows.get(known.pgid)
            const verifiedLeader =
              leader && sameProcess(ownedProcesses.get(leader.pid) ?? {}, leader)
            const admitted = Boolean(verifiedLeader) && admittedGroupCount() < groupLimit
            // Admission can fail without releasing cleanup responsibility. Every
            // retained group is backed by one of the bounded verified identities.
            if (ownedGroups.size >= maxOwnedProcesses) {
              ownershipEvidenceIncomplete = true
              problem ??= failure('E2E cleanup responsibility exceeded 256 process groups.')
              continue
            }
            ownedGroups.set(known.pgid, {
              admitted,
              started: verifiedLeader ? leader.started : undefined,
            })
            if (!verifiedLeader) {
              retainInvalidGroup(known.pgid, [])
              problem ??= failure('E2E descendant group has no verified owned leader.')
            }
            if (!admitted)
              problem ??= failure(`E2E job exceeded ${groupLimit} active owned process groups.`)
          }
          // Pending confirmation never blocks cancellation of independently
          // verified groups. An unknown group is neither adopted nor signalled.
          observeOwnership(problem ? 'rejected' : 'sampled', rows, problem)
          if (requestedSignal) signalGroups(requestedSignal, rows)
          if (problem) throw problem
          if (pendingConfirmations().length) {
            // oxlint-disable-next-line no-await-in-loop -- Only this single-flight owns the bounded confirmation cadence.
            await new Promise((resume) =>
              setTimeout(
                resume,
                Math.max(
                  0,
                  Math.min(
                    groupCheckInterval,
                    ...pendingConfirmations().map(
                      ([, pending]) => pending.deadline - performance.now(),
                    ),
                  ),
                ),
              ),
            )
          }
        } while (pendingConfirmations().length)
        return rows
      })().finally(() => {
        ownershipSample = undefined
      })
      return ownershipSample
    }
    const signalGroups = (requested, rows) => {
      for (const pgid of ownedGroups.keys()) {
        try {
          if (!groupExists(pgid)) continue
        } catch (error) {
          retainInvalidGroup(pgid, [])
          recordFailure(error)
          continue
        }
        const anchor = [...ownedProcesses.values()].find(
          (known) => known.pgid === pgid && sameProcess(known, rows.get(known.pid)),
        )
        if (
          !anchor ||
          uncertainGroups.has(pgid) ||
          invalidGroups.has(pgid) ||
          sentSignals.get(pgid) === requested ||
          sentSignals.get(pgid) === 'SIGKILL' ||
          (requestedSignal === 'SIGKILL' && requested !== 'SIGKILL')
        )
          continue
        try {
          process.kill(-pgid, requested)
          sentSignals.set(pgid, requested)
        } catch (error) {
          if (error.code !== 'ESRCH') {
            recordFailure(failure(`E2E owned group could not be signalled (${safeCode(error)}).`))
          }
        }
      }
    }
    const finish = () => {
      if (
        settled ||
        !directClosed ||
        !pumpsClosed ||
        !groupGone ||
        cleanupRefreshing ||
        ownershipSample
      )
        return
      settled = true
      clearTimeout(deadline)
      clearTimeout(killTimer)
      clearTimeout(confirmTimer)
      clearTimeout(drainTimer)
      clearInterval(groupTimer)
      clearInterval(ownershipTimer)
      process.removeListener('SIGINT', onInterrupt)
      process.removeListener('SIGTERM', onTerminate)
      signal?.removeEventListener('abort', onCancel)
      ownedProcesses.clear()
      ownedGroups.clear()
      uncertainGroups.clear()
      invalidGroups.clear()
      sentSignals.clear()
      state('settled')
      if (startupError) reject(startupError)
      else done(stopping ? 1 : exitCode)
    }
    const checkGroup = () => {
      try {
        groupGone = !groupAlive() && !ownershipEvidenceIncomplete
        if (groupGone && !cleanupRefreshing && !ownershipSample) {
          clearTimeout(killTimer)
          clearTimeout(confirmTimer)
          clearInterval(groupTimer)
          finish()
        }
      } catch (error) {
        recordFailure(error)
        stop('group-check-failed')
      }
    }
    const monitorGroup = () => {
      if (settled) return
      if (!groupTimer) groupTimer = setInterval(checkGroup, groupCheckInterval)
      checkGroup()
    }
    const discard = () => {
      buffers.stdout = Buffer.alloc(0)
      buffers.stderr = Buffer.alloc(0)
      bufferedBytes = 0
    }
    const stop = (reason) => {
      if (stopping || settled) return
      stopping = true
      discard()
      abort.abort()
      state('stopping', reason)
      clearTimeout(drainTimer)
      cleanupRefreshing = true
      const refreshAndSignal = async (requested) => {
        requestedSignal = requested
        try {
          const rows = await refreshOwnership()
          signalGroups(requestedSignal, rows)
        } catch (error) {
          recordFailure(error)
        } finally {
          cleanupRefreshing = false
          monitorGroup()
          finish()
        }
      }
      void refreshAndSignal('SIGTERM')
      // The worker's JS exit hooks may not run after KILL. This independent
      // owner signals every previously verified Electron/descendant group too.
      killTimer = setTimeout(() => {
        if (settled) return
        cleanupRefreshing = true
        void refreshAndSignal('SIGKILL')
        confirmTimer = setTimeout(() => {
          checkGroup()
          if (groupGone || settled) return
          settled = true
          clearTimeout(deadline)
          clearInterval(groupTimer)
          clearInterval(ownershipTimer)
          process.removeListener('SIGINT', onInterrupt)
          process.removeListener('SIGTERM', onTerminate)
          signal?.removeEventListener('abort', onCancel)
          child.stdout?.destroy()
          child.stderr?.destroy()
          reject(
            failure(
              (startupError && safeErrors.has(startupError) ? `${startupError.message} ` : '') +
                'E2E owned process groups could not be confirmed closed after SIGKILL.' +
                (cleanupError && safeErrors.has(cleanupError)
                  ? ` Cleanup observation: ${cleanupError.message}`
                  : ''),
            ),
          )
        }, confirmationDeadline)
      }, terminationGrace)
      monitorGroup()
    }
    const onInterrupt = () => stop('interrupted-SIGINT')
    const onTerminate = () => stop('interrupted-SIGTERM')
    const onCancel = () => stop('cancelled')
    process.once('SIGINT', onInterrupt)
    process.once('SIGTERM', onTerminate)
    signal?.addEventListener('abort', onCancel, { once: true })
    const deadline = setTimeout(() => stop('deadline'), timeout)
    const sample = () => {
      if (settled || stopping) return
      void refreshOwnership().then(
        () => {
          checkGroup()
          finish()
          return undefined
        },
        (error) => {
          recordFailure(error)
          stop('ownership-query-failed')
          return undefined
        },
      )
    }
    sample()
    ownershipTimer = setInterval(sample, ownershipSampleInterval)

    const emitLine = async (channel, bytes) => {
      const line = scrubHeaders(redact(bytes.toString('utf8'))) + '\n'
      if (Buffer.byteLength(line) > outputLimit) {
        stop('redacted-output-budget')
        return
      }
      if (write) await write(channel, line)
      else if (!process[channel].write(line)) {
        await once(process[channel], 'drain', { signal: abort.signal })
      }
    }
    const emit = async (channel, chunk) => {
      if (stopping) return
      let offset = 0
      while (offset < chunk.length) {
        if (stopping) return
        const newline = chunk.indexOf(10, offset)
        const end = newline === -1 ? chunk.length : newline
        const piece = chunk.subarray(offset, end)
        if (bufferedBytes + piece.length > outputLimit) {
          stop('output-budget')
          return
        }
        buffers[channel] = Buffer.concat([buffers[channel], piece])
        bufferedBytes += piece.length
        maxBufferedBytes = Math.max(maxBufferedBytes, bufferedBytes)
        state('buffered')
        if (newline === -1) return
        const line = buffers[channel]
        bufferedBytes -= line.length
        buffers[channel] = Buffer.alloc(0)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Preserve complete-line order and output backpressure within one bounded chunk.
        await emitLine(channel, line)
        offset = newline + 1
      }
    }
    const pump = async (channel, stream) => {
      if (!stream) return
      try {
        for await (const chunk of stream) {
          // Continue draining stopped producers while retaining no more bytes.
          if (!stopping) await emit(channel, chunk)
        }
        if (!stopping && buffers[channel].length) {
          const tail = buffers[channel]
          bufferedBytes -= tail.length
          buffers[channel] = Buffer.alloc(0)
          await emitLine(channel, tail)
        }
      } catch {
        if (!stopping) stop('output-transfer-failed')
      }
    }
    child.once('error', (error) => {
      recordFailure(failure(`E2E job could not start (${safeCode(error)}).`))
      stop('spawn-failed')
    })
    child.once('exit', (code) => {
      exitCode = code ?? 1
      // Workers and Electron helpers may close just after their parent. Preserve
      // the parent's result during this bounded natural drain; cleanup remains
      // mandatory if any group or pipe persists beyond the grace period.
      drainTimer = setTimeout(() => {
        if (settled || stopping) return
        if (groupAlive()) stop('descendants-still-running')
        else if (!pumpsClosed || !directClosed) stop('pipes-still-open')
        else {
          groupGone = true
          finish()
        }
      }, terminationGrace)
      monitorGroup()
    })
    child.once('close', (code) => {
      directClosed = true
      exitCode = code ?? 1
      monitorGroup()
      finish()
    })
    state('started')
    void Promise.allSettled([pump('stdout', child.stdout), pump('stderr', child.stderr)]).then(
      () => {
        pumpsClosed = true
        finish()
        return undefined
      },
    )
  })
}

/** Natural exit and verified cleanup distinguish test failure from forced supervision. */
export async function runNaturally(args, timeout, options = {}) {
  let stopped = false,
    settled = false
  const code = await run(args, timeout, {
    ...options,
    onState(state) {
      stopped ||= state.kind === 'stopping'
      if (state.kind === 'settled')
        settled = state.groupGone === true && state.ownedProcessCount === 0
      options.onState?.(state)
    },
  })
  if (stopped || !settled) throw failure('E2E supervisor did not finish naturally')
  return code
}

/** Configuration admission precedes the sole build; all jobs share one two-hour deadline. */
export async function main({
  lane = 'all',
  realScope = 'full',
  realProfile = 'default',
  forwarded = [],
  env = process.env,
  selectCollaborationCases = agyCollaborationRealCases,
  loadConfiguration,
  runJob = run,
  beforeBuild,
} = {}) {
  if (!['all', 'golden', 'extended', 'uncredentialed', 'real'].includes(lane)) {
    throw failure('Choose E2E lane: all, golden, extended, uncredentialed or real')
  }
  requireRealScope(realScope)
  if (!['default', 'agy-collaboration'].includes(realProfile)) {
    throw failure('Choose real E2E profile: default or agy-collaboration')
  }
  if (realScope === 'core' && lane !== 'real')
    throw failure('Core selection applies only to the real E2E lane')
  if (realProfile === 'agy-collaboration' && lane !== 'real')
    throw failure('Antigravity collaboration profile applies only to the real E2E lane')
  if (realProfile === 'agy-collaboration' && realScope !== 'full')
    throw failure('Antigravity collaboration profile requires full real E2E scope')
  const argumentsForTests = forwarded.filter((value) => value !== '--')
  if (realScope === 'core' && argumentsForTests.some((value) => value !== '--reporter=line,json'))
    throw failure('Core E2E selection cannot be narrowed by forwarded arguments')
  if (
    realProfile === 'agy-collaboration' &&
    argumentsForTests.some((value) => value !== '--reporter=line,json')
  )
    throw failure(
      'Antigravity collaboration E2E selection cannot be narrowed by forwarded arguments',
    )
  if (argumentsForTests.some((value) => value.startsWith('--project'))) {
    throw failure('Select the E2E lane through this command, not a second --project override')
  }
  if (realProfile === 'agy-collaboration') {
    if (isExternalPullRequestEnvironment(env)) {
      throw failure('Paid real Antigravity E2E cannot be authorized on external pull requests')
    }
    if (env?.[AGY_COLLAB_OPT_IN] !== '1') {
      throw failure(
        `Set ${AGY_COLLAB_OPT_IN}=1 to authorize local real Antigravity collaboration E2E`,
      )
    }
  }
  const effectiveLoadConfiguration =
    loadConfiguration ??
    (realProfile === 'agy-collaboration'
      ? () => loadProviderConfiguration(undefined, env, {}, { profile: 'all' })
      : () => loadProviderConfiguration())
  let configuration
  let result
  let problem
  const deadline = Date.now() + totalDeadline
  try {
    let collabCases = null
    let collabGrep = null
    if (realProfile === 'agy-collaboration') {
      try {
        collabCases = selectCollaborationCases()
        collabGrep = agyCollaborationGrep(collabCases)
      } catch (error) {
        throw failure(
          error instanceof Error
            ? error.message
            : 'No real Antigravity collaboration E2E cases are registered',
        )
      }
    }
    configuration = ['all', 'real'].includes(lane) ? await effectiveLoadConfiguration() : null
    const redact = (text) => configuration?.redact(text) ?? text
    await beforeBuild?.({ redact })
    const built = await runJob(
      ['build'],
      Math.min(buildDeadline, Math.max(1, deadline - Date.now())),
      { redact },
    )
    result = built
    if (built === 0) {
      const projects =
        lane === 'all'
          ? ['golden', 'extended', 'real']
          : lane === 'uncredentialed'
            ? ['golden', 'extended']
            : [lane]
      const targetArguments =
        realProfile === 'agy-collaboration'
          ? [...new Set(collabCases.map((item) => item.path)), '--grep', collabGrep]
          : realScope === 'core'
            ? ['--grep', coreRealGrep()]
            : []
      result = await runJob(
        [
          'exec',
          'playwright',
          'test',
          ...projects.map((project) => `--project=${project}`),
          ...targetArguments,
          ...argumentsForTests,
        ],
        Math.max(1, deadline - Date.now()),
        { redact },
      )
    }
  } catch (error) {
    problem = safeErrors.has(error)
      ? error
      : failure('E2E preparation or execution failed; unsafe exception details were withheld.')
  }
  try {
    await configuration?.assertSourceIntegrity()
  } catch {
    problem = failure(
      problem
        ? `${problem.message}; E2E provider source-integrity verification failed.`
        : 'E2E provider source-integrity verification failed.',
    )
  }
  if (problem) throw problem
  return result
}

async function localCodeIdentity() {
  const git = (args) =>
    new Promise((done, reject) =>
      execFile(
        'git',
        ['-c', 'core.fsmonitor=false', ...args],
        {
          cwd: repositoryRoot,
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 4096,
          shell: false,
        },
        (error, value) => (error ? reject(error) : done(value.trim())),
      ),
    )
  try {
    if (await git(['status', '--porcelain'])) return null
    return publicReportIdentity({
      schemaVersion: 1,
      kind: 'local',
      repository: reportRepository,
      sourceSha: await git(['rev-parse', 'HEAD']),
    })
  } catch {
    return null
  }
}

/** Local commands keep safe reports outside disposable Playwright output, including admission failures. */
export async function mainWithReports({
  lane = 'all',
  realScope = 'full',
  realProfile = 'default',
  forwarded = [],
  env = process.env,
  selectCollaborationCases = agyCollaborationRealCases,
  runJob = runNaturally,
  reportWorkspace = repositoryRoot,
  ...options
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pact-e2e-report-'))
  const inventoryPath = join(directory, 'inventory.json'),
    rawPath = join(directory, 'execution.json')
  const originalOutput = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE
  const originalArtifacts = process.env.PACT_E2E_OUTPUT_DIR
  const identityBefore = await localCodeIdentity()
  let code = 1,
    completed = false,
    problem
  try {
    if (forwarded.some((value) => value.startsWith('--reporter')))
      throw failure('The E2E report owner selects the reporter')
    process.env.PLAYWRIGHT_JSON_OUTPUT_FILE = rawPath
    process.env.PACT_E2E_OUTPUT_DIR = join(directory, 'test-results')
    code = await main({
      lane,
      realScope,
      realProfile,
      env,
      selectCollaborationCases,
      ...options,
      runJob,
      forwarded: [...forwarded, '--reporter=line,json'],
      beforeBuild: async ({ redact }) => {
        process.env.PLAYWRIGHT_JSON_OUTPUT_FILE = inventoryPath
        try {
          const listed = await runJob(
            ['exec', 'playwright', 'test', '--list', '--reporter=json'],
            30_000,
            { redact },
          )
          if (listed !== 0) throw failure('E2E discovery failed')
        } finally {
          process.env.PLAYWRIGHT_JSON_OUTPUT_FILE = rawPath
        }
      },
    })
    completed = [0, 1].includes(code)
  } catch (error) {
    problem = error
    code = 1
  } finally {
    const identityAfter = await localCodeIdentity()
    const identity =
      identityBefore && JSON.stringify(identityBefore) === JSON.stringify(identityAfter)
        ? identityBefore
        : null
    const identityPath = join(directory, 'identity.json')
    try {
      await writeFile(identityPath, JSON.stringify(identity), { mode: 0o600, flag: 'wx' })
      const projects =
        lane === 'all'
          ? ['golden', 'extended', 'real']
          : lane === 'uncredentialed'
            ? ['golden', 'extended']
            : [lane]
      let raw = null
      try {
        raw = await readE2EJson(rawPath)
      } catch {
        /* Admission failure still gets a safe complete inventory. */
      }
      if (projects.includes('real')) {
        if (realProfile === 'agy-collaboration') {
          const report = evaluateAgyCollaborationReport(raw, {
            cases: selectCollaborationCases(),
            identity,
            execution: completed ? 'completed' : 'unavailable',
            env,
          })
          const receipt = await writeAgyCollaborationReport(report, directory, undefined, {
            workspace: reportWorkspace,
          })
          console.log(
            `Safe real Antigravity collaboration E2E report: ${receipt.report.reportFiles.localDirectory}/real-summary.md`,
          )
          if (!report.gatePassed) code = 1
        } else {
          const report = evaluateRealReport(raw, {
            suite: realScope,
            gate: realScope,
            identity,
            execution: completed ? 'completed' : 'unavailable',
          })
          const receipt = await writeRealReport(report, directory, undefined, {
            workspace: reportWorkspace,
          })
          console.log(
            `Safe real E2E report: ${receipt.report.reportFiles.localDirectory}/real-summary.md`,
          )
          if (!forwarded.length && !report.gatePassed) code = 1
        }
      }
      if (projects.some((project) => project !== 'real')) {
        const noCredProjects = projects.filter((selected) => selected !== 'real')
        if (raw)
          for (const project of noCredProjects) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Private raw evidence is only used by the report owner and removed with this run.
            await writeFile(join(directory, `${project}.json`), JSON.stringify(raw), {
              mode: 0o600,
              flag: 'wx',
            })
          }
        const receipts = await writeUiReports({
          evidence: directory,
          workspace: reportWorkspace,
          identityPath,
          inventoryPath,
          lanes: noCredProjects,
          execution: Object.fromEntries(
            noCredProjects.map((project) => [project, completed ? 'completed' : 'unavailable']),
          ),
        })
        for (const receipt of receipts) {
          console.log(
            `Safe ${receipt.report.lane} E2E report: ${receipt.report.reportFiles.localDirectory}/${receipt.report.reportFiles.markdown}`,
          )
          if (!forwarded.length && !receipt.report.gatePassed) code = 1
          // Only an exclusively credential-free invocation owns exportable browser artifacts.
          // Explicit --output remains caller-owned; mixed/real runs retain safe summaries only.
          if (
            ['golden', 'extended', 'uncredentialed'].includes(lane) &&
            (receipt.report.lane === lane ||
              (lane === 'uncredentialed' && receipt.report.lane === noCredProjects[0])) &&
            code !== 0 &&
            !forwarded.some((value) => value === '--output' || value.startsWith('--output='))
          ) {
            let collected = false
            try {
              // oxlint-disable-next-line eslint/no-await-in-loop -- One failed no-credential lane exports through the existing bounded, no-follow collector.
              await collectUiDiagnostics(
                join(directory, 'test-results'),
                join(receipt.directory, 'diagnostics'),
                { lane: receipt.report.lane },
              )
              collected = true
            } catch {
              code = 1
            }
            // oxlint-disable-next-line eslint/no-await-in-loop -- Publish a fixed safe index beside this immutable case report, excluding raw execution/configuration.
            await writeFile(
              join(receipt.directory, 'diagnostics.md'),
              collected
                ? '# Local failure diagnostics\n\nBounded credential-free traces and snapshots: [inventory](diagnostics/inventory.json).\n\nRaw execution JSON and configuration are excluded.\n'
                : '# Local failure diagnostics\n\nArtifact collection failed; the case summary remains available. No passing result is inferred from missing diagnostics.\n',
              { flag: 'wx', mode: 0o600 },
            )
            console.log(
              `Local ${lane} failure diagnostics: ${receipt.report.reportFiles.localDirectory}/diagnostics.md`,
            )
          }
        }
      }
    } finally {
      if (originalOutput === undefined) delete process.env.PLAYWRIGHT_JSON_OUTPUT_FILE
      else process.env.PLAYWRIGHT_JSON_OUTPUT_FILE = originalOutput
      if (originalArtifacts === undefined) delete process.env.PACT_E2E_OUTPUT_DIR
      else process.env.PACT_E2E_OUTPUT_DIR = originalArtifacts
      await rm(directory, { recursive: true, force: true })
    }
  }
  if (problem) throw problem
  return code
}

if (isScriptEntry(import.meta.url)) {
  const command = process.argv[2]
  const core = command === 'real-core'
  const agyCollab = command === 'real-agy-collaboration'
  void mainWithReports({
    lane: core || agyCollab ? 'real' : (command ?? 'all'),
    realScope: core ? 'core' : 'full',
    realProfile: agyCollab ? 'agy-collaboration' : 'default',
    forwarded: process.argv.slice(3),
  }).then(
    (code) => {
      process.exitCode = code
      return undefined
    },
    (error) => {
      console.error(error.message)
      process.exitCode = 1
      return undefined
    },
  )
}
