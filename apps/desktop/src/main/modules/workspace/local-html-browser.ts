import { shell } from 'electron'
import { lstat, realpath } from 'node:fs/promises'
import { extname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  hasWindowsReservedDeviceSegment,
  isUncOrDevicePath,
  localHtmlBrowserOpenInputSchema,
  normalizeLocalMediaPath,
  type LocalHtmlBrowserOpenInput,
  type LocalHtmlBrowserOpenResult,
  type RpcResult,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'
import type { NativeLaunchSlot } from './external-editor-launcher'

export interface LocalHtmlBrowserOpener {
  open(
    input: LocalHtmlBrowserOpenInput,
    confirmTrust: () => void,
  ): Promise<RpcResult<LocalHtmlBrowserOpenResult>>
  dispose(): void
}

const OPEN_DEADLINE_MS = 5_000
const MAX_UNSETTLED_FS_PROBES = 2
const ALLOWED_HTML_EXTENSIONS = new Set(['.html', '.htm'])

function isAllowedHtmlExtension(filePath: string): boolean {
  return ALLOWED_HTML_EXTENSIONS.has(extname(filePath).toLowerCase())
}

/**
 * Local-only controlled "Open in system browser" helper strictly limited to verified local
 * `.html`/`.htm` regular files via `shell.openExternal(pathToFileURL(canonicalPath).href)`.
 * Shares Main's `NativeLaunchSlot` concurrency lock and fails closed on remote hosts,
 * non-HTML files, UNC/SMB shares, Windows device names, missing targets, deadlines, and shutdown.
 */
export function createLocalHtmlBrowserOpener(
  utilityClient: UtilityProcessClient,
  options: {
    readonly launchSlot: NativeLaunchSlot
    readonly isRemoteActive?: (() => boolean) | undefined
    readonly openExternal?: ((url: string) => Promise<void>) | undefined
    readonly deadlineMs?: number | undefined
  },
): LocalHtmlBrowserOpener {
  let disposed = false
  let unsettledFsProbes = 0
  const activeCancels = new Set<() => void>()
  const deadlineBudgetMs = options.deadlineMs ?? OPEN_DEADLINE_MS
  const openExternal = options.openExternal ?? ((url: string) => shell.openExternal(url))
  const isWin32 = process.platform === 'win32'

  const raceBounded = <T>(
    start: () => Promise<T>,
    deadlineAt: number,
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
        activeCancels.delete(onDispose)
      }
      const onDispose = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise({ ok: false, reason: 'disposed' })
      }
      activeCancels.add(onDispose)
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
    async open(
      rawInput: LocalHtmlBrowserOpenInput,
      confirmTrust: () => void,
    ): Promise<RpcResult<LocalHtmlBrowserOpenResult>> {
      if (disposed || options.launchSlot.isDisposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Browser launcher is closing.' },
        }
      }
      if (options.isRemoteActive?.()) {
        return {
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'Opening local HTML files in the browser is unavailable for remote hosts.',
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
      const parsed = localHtmlBrowserOpenInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This HTML file path is invalid.' },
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
      if (!normalized || !isAllowedHtmlExtension(normalized)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Only local .html or .htm files can be opened in the browser.',
          },
        }
      }

      if (!options.launchSlot.tryAcquire()) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Another native launch request is already in progress.',
          },
        }
      }

      let handedOffToNative = false
      const deadlineAt = Date.now() + deadlineBudgetMs

      try {
        let candidatePath = normalized
        if (!isAbsolute(candidatePath)) {
          const projectId = parsed.data.projectId
          if (!projectId || typeof utilityClient.resolveExternalEditorRoot !== 'function') {
            return {
              ok: false,
              error: { code: 'VALIDATION', message: 'Could not resolve this workspace HTML path.' },
            }
          }
          const rootRace = await raceBounded(
            async () => {
              if (typeof utilityClient.resolveExternalEditorRoot !== 'function') {
                return {
                  ok: false as const,
                  error: {
                    code: 'VALIDATION' as const,
                    message: 'Could not resolve this workspace HTML path.',
                  },
                }
              }
              return await utilityClient.resolveExternalEditorRoot({
                projectId,
                ...(parsed.data.worktreeId
                  ? { worktreeId: parsed.data.worktreeId }
                  : { sessionId: parsed.data.sessionId }),
              })
            },
            deadlineAt,
            false,
          )
          if (!rootRace.ok) {
            return {
              ok: false,
              error: {
                code: rootRace.reason === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
                message:
                  rootRace.reason === 'timeout'
                    ? 'Locating this HTML file timed out.'
                    : 'Browser launcher is closing.',
              },
            }
          }
          const resolvedRoot = rootRace.value
          if (!resolvedRoot.ok) {
            return { ok: false, error: resolvedRoot.error }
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
          const realpathRace = await raceBounded(() => realpath(candidatePath), deadlineAt, true)
          if (!realpathRace.ok) {
            return {
              ok: false,
              error: {
                code: realpathRace.reason === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
                message:
                  realpathRace.reason === 'timeout'
                    ? 'Locating this HTML file timed out.'
                    : 'Browser launcher is closing.',
              },
            }
          }
          canonicalPath = realpathRace.value
        } catch {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'This HTML file no longer exists on disk.' },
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
        if (!isAllowedHtmlExtension(canonicalPath)) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'Only local .html or .htm files can be opened in the browser.',
            },
          }
        }

        let info: Awaited<ReturnType<typeof lstat>>
        try {
          const statRace = await raceBounded(
            () => lstat(canonicalPath, { bigint: true }),
            deadlineAt,
            true,
          )
          if (!statRace.ok) {
            return {
              ok: false,
              error: {
                code: statRace.reason === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
                message:
                  statRace.reason === 'timeout'
                    ? 'Locating this HTML file timed out.'
                    : 'Browser launcher is closing.',
              },
            }
          }
          info = statRace.value
        } catch {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'This HTML file no longer exists on disk.' },
          }
        }
        if (!info.isFile() || info.isSymbolicLink()) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'This path does not point to an HTML file.' },
          }
        }

        if (disposed || options.launchSlot.isDisposed) {
          return {
            ok: false,
            error: { code: 'RUNTIME_UNAVAILABLE', message: 'Browser launcher is closing.' },
          }
        }
        if (options.isRemoteActive?.()) {
          return {
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              message: 'Opening local HTML files in the browser is unavailable for remote hosts.',
            },
          }
        }

        const remainingMs = deadlineAt - Date.now()
        if (remainingMs <= 0) {
          return {
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: 'Opening this HTML file in the system browser timed out.',
            },
          }
        }

        confirmTrust()
        const fileUrl = pathToFileURL(canonicalPath).href
        handedOffToNative = true
        const openResult = await options.launchSlot.runBounded(
          remainingMs,
          () =>
            openExternal(fileUrl).then(
              (): RpcResult<true> => ({ ok: true, value: true }),
              (): RpcResult<true> => ({
                ok: false,
                error: {
                  code: 'INTERNAL',
                  message: 'Could not open this HTML file in the system browser.',
                },
              }),
            ),
          () => ({
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: 'Opening this HTML file in the system browser timed out.',
            },
          }),
        )
        if (!openResult.ok) return openResult
        return { ok: true, value: { opened: true } }
      } catch {
        return {
          ok: false,
          error: {
            code: 'INTERNAL',
            message: 'Could not open this HTML file in the system browser.',
          },
        }
      } finally {
        if (!handedOffToNative) {
          options.launchSlot.releaseBeforeLaunch()
        }
      }
    },

    dispose(): void {
      disposed = true
      const cancels = [...activeCancels]
      activeCancels.clear()
      for (const cancel of cancels) cancel()
    },
  }
}
