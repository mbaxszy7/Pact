import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UtilityProcessClient } from '../../utility-process/client'

import { NativeLaunchSlot } from './external-editor-launcher'
import { createLocalFileRevealer } from './local-file-reveal'
import { createLocalHtmlBrowserOpener } from './local-html-browser'

const SESSION_ID = '22222222-2222-4222-8222-222222222222'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'

let tempDir: string
let launchSlot: NativeLaunchSlot

beforeEach(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'pact-local-launchers-'))
  launchSlot = new NativeLaunchSlot()
})

afterEach(async () => {
  launchSlot.dispose()
  vi.restoreAllMocks()
  await fs.rm(tempDir, { recursive: true, force: true })
})

function stubUtilityClient(resolvedRootDir?: string): UtilityProcessClient {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal UtilityProcessClient test double.
  return {
    resolveExternalEditorRoot: vi.fn<
      NonNullable<UtilityProcessClient['resolveExternalEditorRoot']>
    >(async () =>
      resolvedRootDir
        ? {
            ok: true as const,
            value: {
              projectId: PROJECT_ID,
              projectDirectoryPath: resolvedRootDir,
              directoryPath: resolvedRootDir,
              worktreeId: null,
            },
          }
        : {
            ok: false as const,
            error: { code: 'CONTEXT_UNAVAILABLE' as const, message: 'Project root not found.' },
          },
    ),
  } as unknown as UtilityProcessClient
}

describe('Local-only native preview launchers (reveal & open HTML in browser)', () => {
  it('blocks both launchers fail-closed when connected to a remote host', async () => {
    const htmlFile = join(tempDir, 'index.html')
    await fs.writeFile(htmlFile, '<!doctype html><p>Hi</p>')
    const showItemInFolder = vi.fn<(targetPath: string) => void>()
    const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined)
    const utility = stubUtilityClient(tempDir)

    const revealer = createLocalFileRevealer(utility, {
      launchSlot,
      isRemoteActive: () => true,
      showItemInFolder,
    })
    const htmlOpener = createLocalHtmlBrowserOpener(utility, {
      launchSlot,
      isRemoteActive: () => true,
      openExternal,
    })

    const revealRes = await revealer.reveal(
      { sessionId: SESSION_ID, path: htmlFile },
      () => undefined,
    )
    expect(revealRes).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    const openRes = await htmlOpener.open(
      { sessionId: SESSION_ID, path: htmlFile },
      () => undefined,
    )
    expect(openRes).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    expect(showItemInFolder).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
    revealer.dispose()
    htmlOpener.dispose()
  })

  it('opens verified local .html/.htm regular files via file:// URL and rejects non-HTML, UNC, reserved, directory, and symlink-to-non-HTML targets', async () => {
    const htmlFile = join(tempDir, 'mockup.html')
    const txtFile = join(tempDir, 'notes.txt')
    const subDir = join(tempDir, 'folder.html')
    await fs.writeFile(htmlFile, '<!doctype html><h1>Mockup</h1>')
    await fs.writeFile(txtFile, 'not html')
    await fs.mkdir(subDir)

    const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined)
    const htmlOpener = createLocalHtmlBrowserOpener(stubUtilityClient(tempDir), {
      launchSlot,
      openExternal,
    })

    // Valid local HTML regular file succeeds and opens canonical file:// URL
    const okRes = await htmlOpener.open({ sessionId: SESSION_ID, path: htmlFile }, () => undefined)
    const canonicalHtml = await fs.realpath(htmlFile)
    expect(okRes).toEqual({ ok: true, value: { opened: true } })
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(pathToFileURL(canonicalHtml).href)

    // Workspace-relative HTML resolves through Utility root resolver
    openExternal.mockClear()
    const relRes = await htmlOpener.open(
      { sessionId: SESSION_ID, projectId: PROJECT_ID, path: 'mockup.html' },
      () => undefined,
    )
    expect(relRes).toEqual({ ok: true, value: { opened: true } })
    expect(openExternal).toHaveBeenCalledTimes(1)

    // Non-HTML file, UNC path, reserved Windows device name, and directory named .html all fail closed
    openExternal.mockClear()
    for (const badPath of [
      txtFile,
      '\\\\server\\share\\index.html',
      'C:\\repo\\CON.html',
      subDir,
      join(tempDir, 'missing.html'),
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Assert each invalid target deterministically.
      const res = await htmlOpener.open({ sessionId: SESSION_ID, path: badPath }, () => undefined)
      expect(res.ok).toBe(false)
    }
    expect(openExternal).not.toHaveBeenCalled()

    // Symlink named .html pointing to a .txt file must be rejected after realpath()
    const symlinkHtml = join(tempDir, 'sneaky.html')
    let symlinkCreated = false
    try {
      await fs.symlink(txtFile, symlinkHtml)
      symlinkCreated = true
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow symlink creation.
    }
    const symlinkRejected = symlinkCreated
      ? !(await htmlOpener.open({ sessionId: SESSION_ID, path: symlinkHtml }, () => undefined)).ok
      : true
    expect(symlinkRejected).toBe(true)
    expect(openExternal).not.toHaveBeenCalled()

    htmlOpener.dispose()
  })

  it('enforces shared NativeLaunchSlot concurrency, strict overall deadline without inflation, physical slot retention on hung native open, and dispose()', async () => {
    const htmlFile = join(tempDir, 'slow.html')
    await fs.writeFile(htmlFile, '<!doctype html><p>Slow</p>')

    let resolveNativeOpen!: () => void
    const openExternal = vi.fn<(url: string) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          resolveNativeOpen = resolve
        }),
    )
    const showItemInFolder = vi.fn<(targetPath: string) => void>()
    const utility = stubUtilityClient(tempDir)

    const htmlOpener = createLocalHtmlBrowserOpener(utility, {
      launchSlot,
      openExternal,
      deadlineMs: 60,
    })
    const revealer = createLocalFileRevealer(utility, {
      launchSlot,
      showItemInFolder,
    })

    const startedAt = Date.now()
    const timedOut = await htmlOpener.open(
      { sessionId: SESSION_ID, path: htmlFile },
      () => undefined,
    )
    const elapsedMs = Date.now() - startedAt
    expect(timedOut).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    // Must honor the strict overall 60 ms deadline without inflating to a 250 ms floor.
    expect(elapsedMs).toBeLessThan(220)

    // Physical NativeLaunchSlot MUST stay reserved while the underlying openExternal is still pending.
    expect(launchSlot.isBusy).toBe(true)
    const overlappingReveal = await revealer.reveal(
      { sessionId: SESSION_ID, path: htmlFile },
      () => undefined,
    )
    expect(overlappingReveal).toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })
    expect(showItemInFolder).not.toHaveBeenCalled()

    // Once the hung native launch settles, the shared slot releases and reveal succeeds.
    resolveNativeOpen()
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15))
    expect(launchSlot.isBusy).toBe(false)

    const revealOk = await revealer.reveal(
      { sessionId: SESSION_ID, path: htmlFile },
      () => undefined,
    )
    const canonicalHtml = await fs.realpath(htmlFile)
    expect(revealOk).toEqual({ ok: true, value: { revealed: true } })
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(canonicalHtml)

    // Disposing fails closed immediately.
    htmlOpener.dispose()
    revealer.dispose()
    const afterDispose = await htmlOpener.open(
      { sessionId: SESSION_ID, path: htmlFile },
      () => undefined,
    )
    expect(afterDispose).toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })
  })
})
