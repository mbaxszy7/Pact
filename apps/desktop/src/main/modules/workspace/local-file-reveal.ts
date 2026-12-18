import { shell } from 'electron'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

import {
  hasWindowsReservedDeviceSegment,
  isUncOrDevicePath,
  localFileRevealInputSchema,
  normalizeLocalMediaPath,
  type LocalFileRevealInput,
  type LocalFileRevealResult,
  type RpcResult,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'
import type { NativeLaunchSlot } from './external-editor-launcher'

export interface LocalFileRevealer {
  reveal(
    input: LocalFileRevealInput,
    confirmTrust: () => void,
  ): Promise<RpcResult<LocalFileRevealResult>>
  dispose(): void
}

const REVEAL_DEADLINE_MS = 5_000
const MAX_UNSETTLED_FS_PROBES = 2

/**
 * Local-only controlled "Show in folder" helper using `shell.showItemInFolder` (never executes files).
 * Shares Main's `NativeLaunchSlot` concurrency discipline and fails closed on remote hosts,
 * UNC/SMB network shares, Windows device paths, missing targets, deadlines, and shutdown.
 */
export function createLocalFileRevealer(
  utilityClient: UtilityProcessClient,
  options: {
    readonly launchSlot: NativeLaunchSlot
    readonly isRemoteActive?: (() => boolean) | undefined
    readonly showItemInFolder?: ((targetPath: string) => void) | undefined
    readonly deadlineMs?: number | undefined
  },
): LocalFileRevealer {
  let disposed = false
  let unsettledFsProbes = 0
  const activeCancels = new Set<() => void>()
  const deadlineBudgetMs = options.deadlineMs ?? REVEAL_DEADLINE_MS
  const showItemInFolder =
    options.showItemInFolder ?? ((targetPath: string) => shell.showItemInFolder(targetPath))
  const isWin32 = process.platform === 'win32'

  const raceBounded = <T>(
    start: () => Promise<T>,
    deadlineAt: number,
    onCancelSet: Set<() => void>,
    trackUnsettledFs: boolean,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: 'timeout' | 'disposed' }> => {
    if (disposed || options.launchSlot.isDisposed) {
      return Promise.resolve({ ok: false, reason: 'disposed' })
    }
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) {
      return Promise.resolve({ ok: false, reason: 'timeout' })
    }
    if (trackUnsettledFs) unsettledFsProbes += 1
    let settled = false
    let startedPromise: Promise<T>
    try {
      startedPromise = start()
    } catch (syncError) {
      if (trackUnsettledFs) unsettledFsProbes = Math.max(0, unsettledFsProbes - 1)
      return Promise.reject(syncError instanceof Error ? syncError : new Error(String(syncError)))
    }
    return new Promise((resolvePromise, rejectPromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        onCancelSet.delete(onDispose)
      }
      const onDispose = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise({ ok: false, reason: 'disposed' })
      }
      onCancelSet.add(onDispose)
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise({ ok: false, reason: 'timeout' })
      }, remaining)
      timer.unref?.()
      void startedPromise.then(
        (value) => {
          if (trackUnsettledFs) unsettledFsProbes = Math.max(0, unsettledFsProbes - 1)
          if (settled) return undefined
          settled = true
          cleanup()
          resolvePromise({ ok: true, value })
          return undefined
        },
        (error: unknown) => {
          if (trackUnsettledFs) unsettledFsProbes = Math.max(0, unsettledFsProbes - 1)
          if (settled) return undefined
          settled = true
          cleanup()
          rejectPromise(error instanceof Error ? error : new Error(String(error)))
          return undefined
        },
      )
    })
  }

  return {
    async reveal(
      rawInput: LocalFileRevealInput,
      confirmTrust: () => void,
    ): Promise<RpcResult<LocalFileRevealResult>> {
      if (disposed || options.launchSlot.isDisposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'File manager launcher is closing.' },
        }
      }
      if (options.isRemoteActive?.()) {
        return {
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'Showing files in the local file manager is unavailable for remote hosts.',
          },
        }
      }
      if (unsettledFsProbes >= MAX_UNSETTLED_FS_PROBES) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'File system access is still busy. Try again shortly.',
          },
        }
      }
      const parsed = localFileRevealInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This file path is invalid.' },
        }
      }
      const rawTrimmed = parsed.data.path.trim()
      const isUrlScheme = /^(?:file|sandbox):/iu.test(rawTrimmed)
      const normalized = normalizeLocalMediaPath(parsed.data.path, {
        literalPath: !isUrlScheme,
        allowFileUrl: isUrlScheme,
        allowSandboxUrl: isUrlScheme,
        enforceWindowsReservedNames: isWin32,
      })
      if (!normalized) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This file path cannot be shown in the folder.' },
        }
      }

      if (!options.launchSlot.tryAcquire()) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Another file manager request is already in progress.',
          },
        }
      }

      let released = false
      const release = (): void => {
        if (released) return
        released = true
        options.launchSlot.releaseBeforeLaunch()
      }
      const deadlineAt = Date.now() + deadlineBudgetMs

      try {
        let candidatePath = normalized
        if (!isAbsolute(candidatePath)) {
          const projectId = parsed.data.projectId
          if (!projectId || typeof utilityClient.resolveExternalEditorRoot !== 'function') {
            return {
              ok: false,
              error: { code: 'VALIDATION', message: 'Could not resolve this workspace file path.' },
            }
          }
          const rootRace = await raceBounded(
            async () => {
              if (typeof utilityClient.resolveExternalEditorRoot !== 'function') {
                return {
                  ok: false as const,
                  error: {
                    code: 'VALIDATION' as const,
                    message: 'Could not resolve this workspace file path.',
                  },
                }
              }
              return await utilityClient.resolveExternalEditorRoot({
                projectId,
                sessionId: parsed.data.sessionId,
                ...(parsed.data.worktreeId ? { worktreeId: parsed.data.worktreeId } : {}),
              })
            },
            deadlineAt,
            activeCancels,
            false,
          )
          if (!rootRace.ok) {
            return {
              ok: false,
              error: {
                code: rootRace.reason === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
                message:
                  rootRace.reason === 'timeout'
                    ? 'Locating this file timed out.'
                    : 'File manager launcher is closing.',
              },
            }
          }
          const resolvedRoot = rootRace.value
          if (!resolvedRoot.ok) {
            return {
              ok: false,
              error: resolvedRoot.error,
            }
          }
          candidatePath = resolve(resolvedRoot.value.directoryPath, candidatePath)
        }

        if (
          isUncOrDevicePath(candidatePath) ||
          (isWin32 && hasWindowsReservedDeviceSegment(candidatePath))
        ) {
          return {
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              message: 'Network share or system device paths cannot be opened.',
            },
          }
        }

        let canonicalPath: string
        try {
          const realpathRace = await raceBounded(
            () => realpath(candidatePath),
            deadlineAt,
            activeCancels,
            true,
          )
          if (!realpathRace.ok) {
            return {
              ok: false,
              error: {
                code: realpathRace.reason === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
                message:
                  realpathRace.reason === 'timeout'
                    ? 'Locating this file timed out.'
                    : 'File manager launcher is closing.',
              },
            }
          }
          canonicalPath = realpathRace.value
        } catch {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'This file no longer exists on disk.' },
          }
        }
        if (
          isUncOrDevicePath(canonicalPath) ||
          (isWin32 && hasWindowsReservedDeviceSegment(canonicalPath))
        ) {
          return {
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              message: 'Network share or system device paths cannot be opened.',
            },
          }
        }
        const statRace = await raceBounded(
          () => lstat(canonicalPath, { bigint: true }),
          deadlineAt,
          activeCancels,
          true,
        )
        if (!statRace.ok) {
          return {
            ok: false,
            error: {
              code: statRace.reason === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
              message:
                statRace.reason === 'timeout'
                  ? 'Locating this file timed out.'
                  : 'File manager launcher is closing.',
            },
          }
        }
        const entryStat = statRace.value
        if (!entryStat.isFile() && !entryStat.isDirectory()) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'This path is not a regular file or folder.' },
          }
        }
        if (disposed || options.launchSlot.isDisposed || Date.now() >= deadlineAt) {
          return {
            ok: false,
            error: {
              code: disposed || options.launchSlot.isDisposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
              message:
                disposed || options.launchSlot.isDisposed
                  ? 'File manager launcher is closing.'
                  : 'Locating this file timed out.',
            },
          }
        }

        confirmTrust()
        showItemInFolder(canonicalPath)
        release()
        return { ok: true, value: { revealed: true } }
      } catch {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: 'Could not show this file in the file manager.' },
        }
      } finally {
        release()
      }
    },
    dispose(): void {
      disposed = true
      for (const cancel of activeCancels) {
        cancel()
      }
      activeCancels.clear()
    },
  }
}
