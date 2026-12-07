import { expect, type ElectronApplication, type Page } from '@playwright/test'

import type { WindowsJobMembers, WindowsLaunchOwner } from './windows-cli-launcher.js'

type ReadJobDiagnostic = () => ReturnType<WindowsLaunchOwner['diagnostic']> | undefined

const completedQuits = new WeakSet<ElectronApplication>()

function emitQuitDiagnostic(output: string): void {
  try {
    console.error('[pact-e2e-quit]', output)
  } catch {
    // Observation cannot replace the original lifecycle failure.
  }
}

function projectJobMembers(value: WindowsJobMembers | undefined) {
  if (!value) return undefined
  if (value.members.length > 16) throw new Error('Observation bound')
  return {
    membersIncomplete: value.membersIncomplete,
    members: value.members.map(({ pid, createdMs, role, image }) => ({
      pid,
      createdMs,
      role,
      image,
    })),
  }
}

/** Fixed lifecycle facts only; never publish paths, arguments, native output or raw failures. */
export function recordQuitFailure(
  app: ElectronApplication,
  readJobDiagnostic: ReadJobDiagnostic,
  phase: 'before-dispose' | 'after-dispose',
): void {
  try {
    const child = app.process()
    const job = readJobDiagnostic()
    const stages = [
      'prepared',
      'armed',
      'connected',
      'authenticated',
      'go',
      'started',
      'empty',
      'failed',
    ] as const
    const output = JSON.stringify({
      phase,
      wrapper: { pid: child.pid, exitCode: child.exitCode, signal: child.signalCode },
      job: job
        ? {
            generation: job.generation,
            stages: Object.fromEntries(stages.map((name) => [name, job.stages[name]])),
            controlFailed: Boolean(job.firstFailure),
            nativeErrorCode: job.nativeErrorCode,
            lastActive: job.lastActive,
            exitCode: job.exitCode,
            stoppingReason: job.stoppingReason,
            rootExit: job.rootExit
              ? {
                  pid: job.rootExit.pid,
                  exitCode: job.rootExit.exitCode,
                  elapsedMs: job.rootExit.elapsedMs,
                  natural: job.rootExit.natural,
                  active: job.rootExit.active,
                  ...projectJobMembers(job.rootExit),
                }
              : undefined,
            membersBeforeStop: projectJobMembers(job.membersBeforeStop),
          }
        : null,
    })
    emitQuitDiagnostic(
      Buffer.byteLength(output) <= 8 * 1024
        ? output
        : JSON.stringify({ phase, status: 'overflow' }),
    )
  } catch {
    emitQuitDiagnostic(JSON.stringify({ phase, status: 'unavailable' }))
  }
}

/** Exercise normal Pact shutdown, including an unsettled background-operation confirmation. */
export async function quitPact(
  app: ElectronApplication,
  page?: Page,
  readJobDiagnostic?: ReadJobDiagnostic,
): Promise<void> {
  if (completedQuits.has(app)) return
  try {
    const child = app.process()
    if (child.exitCode !== null || child.signalCode !== null) {
      expect(child.exitCode).toBe(0)
      expect(child.signalCode).toBeNull()
      completedQuits.add(app)
      return
    }
    const currentPage = page ?? (await app.firstWindow())
    const deadline = Date.now() + 15_000
    const closed = app.waitForEvent('close', { timeout: 15_000 })
    const exit = currentPage.getByRole('button', { name: /^(?:Exit Pact|退出 Pact)$/u })
    await app.evaluate(({ app: nativeApp }) => {
      setImmediate(() => nativeApp.quit())
    })
    const confirm = await Promise.race([
      closed.then(() => false),
      exit
        .waitFor({ state: 'visible', timeout: 15_000 })
        .then(() => true)
        .catch((error) => {
          if (currentPage.isClosed()) return false
          throw error
        }),
    ])
    if (confirm) {
      try {
        await Promise.race([closed, exit.click({ timeout: Math.max(1, deadline - Date.now()) })])
      } catch (error) {
        // The confirmation can disappear while the already-requested native quit
        // completes. Only actual closure, within the original deadline, supersedes
        // a failed click; a missing or forced exit still fails below.
        await closed.catch(() => {
          throw error
        })
      }
    }
    await closed
    expect(child.exitCode).toBe(0)
    expect(child.signalCode).toBeNull()
    completedQuits.add(app)
  } catch (error) {
    recordQuitFailure(app, readJobDiagnostic ?? (() => undefined), 'before-dispose')
    throw error
  }
}
