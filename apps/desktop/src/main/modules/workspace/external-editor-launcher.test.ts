import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  IPC_CHANNELS,
  type DefaultSessionSettings,
  type ExternalEditorTargetRootInput,
  type ExternalEditorTargetRootResult,
  type PersistableExternalEditorId,
  type PreferredEditorUpdateInput,
  type ProjectContext,
  type ProjectContextInput,
  type RpcResult,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectCatalog } from '../../../utility/project-catalog/project-catalog'
import { createRendererTrust, type TrustedIpcEvent } from '../../renderer-trust'
import { createUtilityProcessClient } from '../../utility-process/client'

const mockShellOpenPath = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>())
const mockShellShowItemInFolder = vi.hoisted(() => vi.fn<(path: string) => void>())
const mockIpcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, arg?: unknown) => unknown>(),
)
const simulatedPosixExecutables = vi.hoisted(() => new Set<string>())

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  if (process.platform !== 'win32') return actual
  return {
    ...actual,
    lstat: (async (
      targetPath: Parameters<typeof actual.lstat>[0],
      options?: Parameters<typeof actual.lstat>[1],
    ) => {
      const info =
        options === undefined
          ? await actual.lstat(targetPath)
          : await actual.lstat(targetPath, options)
      if (
        typeof targetPath === 'string' &&
        info.isFile() &&
        !info.isSymbolicLink() &&
        simulatedPosixExecutables.has(targetPath.toLowerCase())
      ) {
        return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
          mode: typeof info.mode === 'bigint' ? info.mode | 0o111n : info.mode | 0o111,
        })
      }
      return info
    }) as typeof actual.lstat,
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  dialog: { showOpenDialog: vi.fn<() => Promise<{ canceled: boolean; filePaths: string[] }>>() },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg?: unknown) => unknown) => {
      mockIpcHandlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mockIpcHandlers.delete(channel)
    },
  },
  shell: {
    openPath: mockShellOpenPath,
    showItemInFolder: mockShellShowItemInFolder,
  },
}))

import {
  buildEditorLaunchArgs,
  createExternalEditorLauncher,
  detectEditorSpec,
  NativeLaunchSlot,
  resolveSafeTargetPath,
  WHITELISTED_EDITOR_SPECS,
  type EditorSpawnMode,
  type ResolvedEditorTarget,
} from './external-editor-launcher'
import { registerWorkspaceIpcHandlers } from './ipc'
import { createProjectCatalogController } from './project-catalog-controller'

const migrationsFolder = resolve(
  import.meta.dirname,
  '../../../../../../packages/persistence/drizzle',
)
const baseSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const unusedCatalogCall = async (): Promise<RpcResult<never>> => ({
  ok: false,
  error: { code: 'RUNTIME_UNAVAILABLE', message: 'unused' },
})

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  mockShellOpenPath.mockReset()
  mockShellShowItemInFolder.mockReset()
  mockIpcHandlers.clear()
  simulatedPosixExecutables.clear()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Sequentially remove temp fixtures.
    await fn()
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function createExecutable(filePath: string): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true })
  await writeFile(filePath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(filePath, 0o755)
  if (process.platform === 'win32') {
    simulatedPosixExecutables.add((await realpath(filePath)).toLowerCase())
  }
}

async function createMacAppBundle(options: {
  readonly appRoot: string
  readonly appName: string
  readonly bundleId: string
  readonly cliRelPath?: string
}): Promise<{ readonly bundlePath: string; readonly cliPath?: string }> {
  const bundlePath = join(options.appRoot, options.appName)
  const plistPath = join(bundlePath, 'Contents', 'Info.plist')
  await mkdir(join(bundlePath, 'Contents'), { recursive: true })
  await writeFile(
    plistPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${options.bundleId}</string></dict></plist>`,
    'utf8',
  )
  if (options.cliRelPath) {
    const cliPath = join(bundlePath, options.cliRelPath)
    await createExecutable(cliPath)
    return { bundlePath, cliPath }
  }
  return { bundlePath }
}

function getSpec(id: PersistableExternalEditorId) {
  const spec = WHITELISTED_EDITOR_SPECS.find((item) => item.id === id)
  if (!spec) throw new Error(`Missing spec: ${id}`)
  return spec
}

describe('buildEditorLaunchArgs', () => {
  it('omits -g for plain files (including notes:12) and formats line/column navigation safely', () => {
    const cursorSpec = getSpec('cursor')
    const vscodeSpec = getSpec('vscode')
    const zedSpec = getSpec('zed')
    const ideaSpec = getSpec('idea')

    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: '/usr/local/bin/code',
          canonicalTarget: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
          identityProof: 'macos-bundle:com.microsoft.VSCode',
          spec: vscodeSpec,
        },
        targetPath: '/repo/notes:12',
        targetKind: 'file',
      }),
    ).toEqual({
      executable: '/usr/local/bin/code',
      args: ['/repo/notes:12'],
      spawnMode: 'detached-gui',
      locationDegraded: false,
    })

    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: '/usr/local/bin/cursor',
          canonicalTarget: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
          identityProof: 'macos-bundle:com.todesktop.230313mzl4w4u92',
          spec: cursorSpec,
        },
        targetPath: '/repo/notes:12',
        targetKind: 'file',
      }),
    ).toEqual({
      executable: '/usr/local/bin/cursor',
      args: ['--classic', '/repo/notes:12'],
      spawnMode: 'detached-gui',
      locationDegraded: false,
    })

    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: '/usr/local/bin/cursor',
          canonicalTarget: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
          identityProof: 'macos-bundle:com.todesktop.230313mzl4w4u92',
          spec: cursorSpec,
        },
        targetPath: '/repo/src/app.ts',
        targetKind: 'file',
        line: 42,
        column: 8,
      }),
    ).toEqual({
      executable: '/usr/local/bin/cursor',
      args: ['--classic', '-g', '/repo/src/app.ts:42:8'],
      spawnMode: 'detached-gui',
      locationDegraded: false,
    })

    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: '/usr/local/bin/zed',
          canonicalTarget: '/Applications/Zed.app/Contents/MacOS/cli',
          identityProof: 'macos-bundle:dev.zed.Zed',
          spec: zedSpec,
        },
        targetPath: '/repo/src/app.ts',
        targetKind: 'file',
        line: 9,
      }),
    ).toEqual({
      executable: '/usr/local/bin/zed',
      args: ['/repo/src/app.ts:9'],
      spawnMode: 'detached-gui',
      locationDegraded: false,
    })

    // Windows drive colon is allowed with line navigation; filename colons are rejected for goto/direct-path.
    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
          canonicalTarget: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
          identityProof: 'win32-trusted-exe',
          spec: vscodeSpec,
        },
        targetPath: 'C:\\repo\\src\\app.ts',
        targetKind: 'file',
        line: 5,
      }).args,
    ).toEqual(['-g', 'C:\\repo\\src\\app.ts:5'])

    expect(() =>
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: '/usr/local/bin/code',
          canonicalTarget: '/usr/local/bin/code',
          identityProof: 'test',
          spec: vscodeSpec,
        },
        targetPath: '/repo/notes:12',
        targetKind: 'file',
        line: 5,
      }),
    ).toThrow(/containing ":"/u)

    // JetBrains uses explicit --line/--column flags, so filename colons remain unambiguous.
    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'cli',
          executablePath: '/usr/local/bin/idea',
          canonicalTarget: '/usr/local/bin/idea',
          identityProof: 'test',
          spec: ideaSpec,
        },
        targetPath: '/repo/notes:12',
        targetKind: 'file',
        line: 18,
        column: 3,
      }),
    ).toEqual({
      executable: '/usr/local/bin/idea',
      args: ['--line', '18', '--column', '3', '/repo/notes:12'],
      spawnMode: 'detached-gui',
      locationDegraded: false,
    })

    // macOS fallback uses short-lived helper mode and marks line navigation as degraded.
    expect(
      buildEditorLaunchArgs({
        resolved: {
          kind: 'macos-open-app',
          appBundlePath: '/Applications/Visual Studio Code.app',
          canonicalTarget: '/Applications/Visual Studio Code.app',
          identityProof: 'macos-bundle:com.microsoft.VSCode',
          spec: vscodeSpec,
        },
        targetPath: '/repo/src/app.ts',
        targetKind: 'file',
        line: 12,
      }),
    ).toEqual({
      executable: '/usr/bin/open',
      args: ['-a', '/Applications/Visual Studio Code.app', '/repo/src/app.ts'],
      spawnMode: 'short-lived-helper',
      locationDegraded: true,
    })
  })

  it('rejects leading-dash flags, NUL/newline injection, and directory line numbers', () => {
    const vscodeResolved: ResolvedEditorTarget = {
      kind: 'cli',
      executablePath: '/usr/local/bin/code',
      canonicalTarget: '/usr/local/bin/code',
      identityProof: 'test',
      spec: getSpec('vscode'),
    }
    expect(() =>
      buildEditorLaunchArgs({
        resolved: vscodeResolved,
        targetPath: '--malicious-flag',
        targetKind: 'file',
      }),
    ).toThrow(/flag prefix/u)
    expect(() =>
      buildEditorLaunchArgs({
        resolved: vscodeResolved,
        targetPath: '/repo/a.ts\n--evil',
        targetKind: 'file',
      }),
    ).toThrow(/Invalid target path/u)
    expect(() =>
      buildEditorLaunchArgs({
        resolved: vscodeResolved,
        targetPath: '/repo',
        targetKind: 'directory',
        line: 1,
      }),
    ).toThrow(/only valid for files/u)
  })
})

describe('resolveSafeTargetPath', () => {
  it('enforces workspace containment, blocks symlink escapes, and rejects raw leading-dash paths', async () => {
    const root = await makeTempDir('pact-editor-root-')
    const outside = await makeTempDir('pact-editor-outside-')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(root, '-draft'), 'leading dash\n', 'utf8')
    await writeFile(join(root, 'notes:12'), 'literal colon\n', 'utf8')
    await writeFile(join(outside, 'secret.txt'), 'secret\n', 'utf8')
    await symlink(join(outside, 'secret.txt'), join(root, 'escape-link.txt'))
    await symlink(join(root, 'src', 'index.ts'), join(root, 'inside-link.ts'))

    expect(
      await resolveSafeTargetPath({
        canonicalRoot: root,
        targetKind: 'file',
        relativePath: 'src/index.ts',
      }),
    ).toBe(join(root, 'src', 'index.ts'))

    expect(
      await resolveSafeTargetPath({
        canonicalRoot: root,
        targetKind: 'file',
        relativePath: 'inside-link.ts',
      }),
    ).toBe(join(root, 'src', 'index.ts'))

    expect(
      await resolveSafeTargetPath({
        canonicalRoot: root,
        targetKind: 'file',
        relativePath: 'notes:12',
      }),
    ).toBe(join(root, 'notes:12'))

    await expect(
      resolveSafeTargetPath({
        canonicalRoot: root,
        targetKind: 'file',
        relativePath: '-draft',
      }),
    ).rejects.toThrow(/safe workspace-relative path/u)

    await expect(
      resolveSafeTargetPath({
        canonicalRoot: root,
        targetKind: 'file',
        relativePath: 'escape-link.txt',
      }),
    ).rejects.toThrow(/outside the registered workspace/u)

    await expect(
      resolveSafeTargetPath({
        canonicalRoot: root,
        targetKind: 'file',
        relativePath: '../secret.txt',
      }),
    ).rejects.toThrow(/traverse outside workspace/u)
  })
})

describe('detectEditorSpec trusted product identity & platform layouts', () => {
  it('rejects project-controlled PATH entries, verifies macOS bundle IDs (Antigravity.app vs Antigravity IDE.app), and accepts trusted symlinks', async () => {
    const base = await makeTempDir('pact-detect-mac-')
    const projectBin = join(base, 'repo', 'bin')
    const trustedBin = join(base, 'trusted-usr-local-bin')
    const appsDir = join(base, 'Applications')

    // Project-controlled fake `code` placed FIRST in PATH must never be selected.
    await createExecutable(join(projectBin, 'code'))

    // Real VS Code bundle + trusted symlink in /usr/local/bin -> bundle CLI.
    const vscodeBundle = await createMacAppBundle({
      appRoot: appsDir,
      appName: 'Visual Studio Code.app',
      bundleId: 'com.microsoft.VSCode',
      cliRelPath: 'Contents/Resources/app/bin/code',
    })
    await mkdir(trustedBin, { recursive: true })
    const vscodeSymlink = join(trustedBin, 'code')
    await symlink(vscodeBundle.cliPath!, vscodeSymlink)

    // Both Antigravity bundles present: non-IDE Antigravity.app MUST be ignored; Antigravity IDE.app MUST be selected.
    await createMacAppBundle({
      appRoot: appsDir,
      appName: 'Antigravity.app',
      bundleId: 'com.google.antigravity',
    })
    const agyIde = await createMacAppBundle({
      appRoot: appsDir,
      appName: 'Antigravity IDE.app',
      bundleId: 'com.google.antigravity-ide',
      cliRelPath: 'Contents/Resources/app/bin/antigravity-ide',
    })

    const controller = new AbortController()
    const vscodeHit = await detectEditorSpec(getSpec('vscode'), {
      platform: 'darwin',
      env: { PATH: [projectBin, trustedBin].join(delimiter) },
      homeDirectory: base,
      macAppRoots: [appsDir],
      trustedInstallRoots: [trustedBin, appsDir],
      excludedRoots: [join(base, 'repo')],
      signal: controller.signal,
    })
    expect(vscodeHit?.kind).toBe('cli')
    expect(vscodeHit && vscodeHit.kind === 'cli' ? vscodeHit.executablePath : null).toBe(
      vscodeSymlink,
    )
    expect(vscodeHit?.canonicalTarget).toBe(vscodeBundle.cliPath)
    expect(vscodeHit?.identityProof).toBe('macos-bundle:com.microsoft.VSCode')

    const agyHit = await detectEditorSpec(getSpec('antigravity'), {
      platform: 'darwin',
      env: { PATH: projectBin },
      homeDirectory: base,
      macAppRoots: [appsDir],
      trustedInstallRoots: [trustedBin, appsDir],
      signal: controller.signal,
    })
    expect(agyHit?.kind).toBe('cli')
    expect(agyHit?.canonicalTarget).toBe(agyIde.cliPath)
    expect(agyHit?.identityProof).toBe('macos-bundle:com.google.antigravity-ide')

    // Removing Antigravity IDE.app leaves only Antigravity.app -> MUST return null (never match non-IDE app!).
    await rm(agyIde.bundlePath, { recursive: true, force: true })
    const agyMissing = await detectEditorSpec(getSpec('antigravity'), {
      platform: 'darwin',
      env: { PATH: '' },
      homeDirectory: base,
      macAppRoots: [appsDir],
      trustedInstallRoots: [trustedBin, appsDir],
      signal: controller.signal,
    })
    expect(agyMissing).toBeNull()

    // A non-executable file in the same trusted directory MUST be rejected by POSIX 0o111 checks.
    const nonExecutableZed = join(trustedBin, 'zed')
    await writeFile(nonExecutableZed, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(nonExecutableZed, 0o644)
    const nonExecHit = await detectEditorSpec(getSpec('zed'), {
      platform: 'darwin',
      env: { PATH: trustedBin },
      homeDirectory: base,
      macAppRoots: [appsDir],
      trustedInstallRoots: [trustedBin, appsDir],
      signal: controller.signal,
    })
    expect(nonExecHit).toBeNull()
  })

  it('finds Windows user & system VS Code layouts, JetBrains installs, and rejects .cmd/.bat shims', async () => {
    const base = await makeTempDir('pact-detect-win-')
    const localAppData = join(base, 'LocalAppData')
    const programFiles = join(base, 'ProgramFiles')
    const fakePathBin = join(base, 'repo', 'bin')
    await mkdir(fakePathBin, { recursive: true })
    await writeFile(join(fakePathBin, 'code.cmd'), '@echo off\r\n', 'utf8')
    await writeFile(join(fakePathBin, 'Code.exe'), 'untrusted-repo-exe', 'utf8')

    // System-wide VS Code at ProgramFiles/Microsoft VS Code/Code.exe (NO extra Programs/ segment!).
    const systemVsCode = join(programFiles, 'Microsoft VS Code', 'Code.exe')
    await mkdir(join(systemVsCode, '..'), { recursive: true })
    await writeFile(systemVsCode, 'MZ', 'utf8')

    // User-level Cursor at LOCALAPPDATA/Programs/cursor/Cursor.exe.
    const userCursor = join(localAppData, 'Programs', 'cursor', 'Cursor.exe')
    await mkdir(join(userCursor, '..'), { recursive: true })
    await writeFile(userCursor, 'MZ', 'utf8')

    // JetBrains IntelliJ IDEA at ProgramFiles/JetBrains/IntelliJ IDEA 2025.1/bin/idea64.exe.
    const ideaExe = join(programFiles, 'JetBrains', 'IntelliJ IDEA 2025.1', 'bin', 'idea64.exe')
    await mkdir(join(ideaExe, '..'), { recursive: true })
    await writeFile(ideaExe, 'MZ', 'utf8')

    const controller = new AbortController()
    const env = {
      PATH: fakePathBin,
      LOCALAPPDATA: localAppData,
      ProgramFiles: programFiles,
    }
    const vscodeHit = await detectEditorSpec(getSpec('vscode'), {
      platform: 'win32',
      env,
      homeDirectory: base,
      signal: controller.signal,
    })
    expect(vscodeHit?.kind).toBe('cli')
    expect(vscodeHit?.canonicalTarget).toBe(systemVsCode)

    const cursorHit = await detectEditorSpec(getSpec('cursor'), {
      platform: 'win32',
      env,
      homeDirectory: base,
      signal: controller.signal,
    })
    expect(cursorHit?.kind).toBe('cli')
    expect(cursorHit?.canonicalTarget).toBe(userCursor)

    const ideaHit = await detectEditorSpec(getSpec('idea'), {
      platform: 'win32',
      env,
      homeDirectory: base,
      signal: controller.signal,
    })
    expect(ideaHit?.kind).toBe('cli')
    expect(ideaHit?.canonicalTarget).toBe(ideaExe)
  })

  it('detects Linux IDEA Snap symlink and official Linux ~/.local/zed.app layout', async () => {
    const base = await makeTempDir('pact-detect-linux-')
    const snapBinDir = join(base, 'snap', 'bin')
    const usrBinDir = join(base, 'usr', 'bin')
    const snapReal = join(usrBinDir, 'snap')
    await createExecutable(snapReal)
    await mkdir(snapBinDir, { recursive: true })
    const ideaSnap = join(snapBinDir, 'intellij-idea')
    await symlink(snapReal, ideaSnap)

    // Official Linux Zed installation: ~/.local/bin/zed -> ~/.local/zed.app/bin/zed.
    const localBinDir = join(base, '.local', 'bin')
    const zedReal = join(base, '.local', 'zed.app', 'bin', 'zed')
    await createExecutable(zedReal)
    await mkdir(localBinDir, { recursive: true })
    const zedLink = join(localBinDir, 'zed')
    await symlink(zedReal, zedLink)

    const controller = new AbortController()
    const hit = await detectEditorSpec(getSpec('idea'), {
      platform: 'linux',
      env: { PATH: snapBinDir },
      homeDirectory: base,
      trustedInstallRoots: [join(base, 'snap'), usrBinDir],
      signal: controller.signal,
    })
    expect(hit?.kind).toBe('cli')
    expect(hit && hit.kind === 'cli' ? hit.executablePath : null).toBe(ideaSnap)
    expect(hit?.canonicalTarget).toBe(snapReal)

    const zedHit = await detectEditorSpec(getSpec('zed'), {
      platform: 'linux',
      env: { PATH: localBinDir },
      homeDirectory: base,
      signal: controller.signal,
    })
    expect(zedHit?.kind).toBe('cli')
    expect(zedHit && zedHit.kind === 'cli' ? zedHit.executablePath : null).toBe(zedLink)
    expect(zedHit?.canonicalTarget).toBe(zedReal)
  })
})

describe('ProjectCatalog.resolveExternalEditorRoot & real SQLite worktree isolation', () => {
  it('resolves main checkout, isolated worktrees, and side-chat inheritance while blocking cross-project, stale, and mismatched bindings', async () => {
    const base = await makeTempDir('pact-sqlite-root-')
    const projectAMain = join(base, 'project-a')
    const projectAWtActive = join(base, 'project-a-wt-active')
    const projectAWtRemoved = join(base, 'project-a-wt-removed')
    const projectBMain = join(base, 'project-b')
    for (const dir of [projectAMain, projectAWtActive, projectAWtRemoved, projectBMain]) {
      // oxlint-disable-next-line no-await-in-loop -- Small fixed list of fixture dirs.
      await mkdir(dir, { recursive: true })
      // oxlint-disable-next-line no-await-in-loop -- Write shared probe file in each root.
      await writeFile(join(dir, 'index.ts'), `// ${dir}\n`, 'utf8')
    }

    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => db.close())

    const now = new Date().toISOString()
    const projectAId = randomUUID()
    const projectBId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectAId,
      name: 'Project A',
      directoryPath: projectAMain,
      kind: 'git',
      createdAt: now,
    })
    db.projectCatalogRepository.add({
      id: projectBId,
      name: 'Project B',
      directoryPath: projectBMain,
      kind: 'git',
      createdAt: now,
    })

    const sessionAMainId = randomUUID()
    const sessionAWtId = randomUUID()
    const sessionBId = randomUUID()
    db.sessionRepository.create(
      { id: sessionAMainId, projectId: projectAId, title: 'Main Session', createdAt: now },
      baseSettings,
    )
    db.sessionRepository.create(
      { id: sessionAWtId, projectId: projectAId, title: 'WT Session', createdAt: now },
      baseSettings,
    )
    db.sessionRepository.create(
      { id: sessionBId, projectId: projectBId, title: 'Project B Session', createdAt: now },
      baseSettings,
    )

    const activeWtId = randomUUID()
    db.sessionWorktreeRepository.beginCreate({
      id: activeWtId,
      projectId: projectAId,
      canonicalPath: projectAWtActive,
      branchName: 'feat/isolated',
      baseRef: 'main',
      baseCommitOid: 'a'.repeat(40),
      createdAt: now,
    })
    db.sessionWorktreeRepository.activateAndBindToSession({
      worktreeId: activeWtId,
      sessionId: sessionAWtId,
      canonicalPath: projectAWtActive,
      branchName: 'feat/isolated',
      baseCommitOid: 'a'.repeat(40),
      requireEmptySession: true,
    })

    // Side chat inherits parent session's isolated worktree.
    const sideChatReceipt = db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: sessionAWtId,
    })
    const sideChatId = sideChatReceipt.sideChat.id

    // Stale / removed worktree record.
    const removedWtId = randomUUID()
    db.sessionWorktreeRepository.beginCreate({
      id: removedWtId,
      projectId: projectAId,
      canonicalPath: projectAWtRemoved,
      branchName: 'feat/removed',
      baseRef: 'main',
      baseCommitOid: 'b'.repeat(40),
      createdAt: now,
    })
    db.sessionWorktreeRepository.updateStatus(removedWtId, 'removed', { removedAt: now })

    const catalog = new ProjectCatalog(
      db.projectCatalogRepository,
      db.sessionRepository,
      undefined,
      db.sessionWorktreeRepository,
    )

    const spawns: Array<{ executable: string; args: readonly string[]; mode: EditorSpawnMode }> = []
    const launcher = createExternalEditorLauncher(
      {
        resolveExternalEditorRoot: (input: ExternalEditorTargetRootInput) =>
          catalog.resolveExternalEditorRoot(input),
        getPreferredEditor: async () => ({
          ok: true,
          value: db.preferredEditorRepository.get(),
        }),
        setPreferredEditor: async (input: PreferredEditorUpdateInput) => ({
          ok: true,
          value: db.preferredEditorRepository.set(input),
        }),
      },
      {
        platform: 'darwin',
        detectSpec: async (spec) =>
          spec.id === 'vscode'
            ? {
                kind: 'cli',
                executablePath: '/usr/local/bin/code',
                canonicalTarget:
                  '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
                identityProof: 'macos-bundle:com.microsoft.VSCode',
                spec,
              }
            : null,
        spawnDetached: async (executable, args, mode) => {
          spawns.push({ executable, args, mode })
        },
      },
    )

    // 1. Project-only resolves to main checkout.
    const mainRes = await launcher.open(
      { editorId: 'vscode', projectId: projectAId, targetKind: 'file', relativePath: 'index.ts' },
      () => undefined,
    )
    expect(mainRes.ok).toBe(true)
    expect(spawns.at(-1)?.args).toEqual([join(projectAMain, 'index.ts')])

    // 2. Session bound to isolated worktree resolves to worktree checkout.
    const wtSessionRes = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        sessionId: sessionAWtId,
        targetKind: 'file',
        relativePath: 'index.ts',
      },
      () => undefined,
    )
    expect(wtSessionRes.ok).toBe(true)
    expect(spawns.at(-1)?.args).toEqual([join(projectAWtActive, 'index.ts')])

    // 3. Explicit worktreeId (both standalone and paired with matching sessionId).
    const wtExplicitRes = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        worktreeId: activeWtId,
        targetKind: 'directory',
      },
      () => undefined,
    )
    expect(wtExplicitRes.ok).toBe(true)
    expect(spawns.at(-1)?.args).toEqual([projectAWtActive])

    // 4. Side chat inherits parent session's worktree.
    const sideRes = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        sessionId: sideChatId,
        worktreeId: activeWtId,
        targetKind: 'file',
        relativePath: 'index.ts',
      },
      () => undefined,
    )
    expect(sideRes.ok).toBe(true)
    expect(spawns.at(-1)?.args).toEqual([join(projectAWtActive, 'index.ts')])

    const validLaunchCount = spawns.length

    // 5. Cross-project session -> rejected, 0 native calls.
    const crossProj = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        sessionId: sessionBId,
        targetKind: 'file',
        relativePath: 'index.ts',
      },
      () => undefined,
    )
    expect(crossProj.ok).toBe(false)

    // 6. Non-existent session -> rejected, 0 native calls.
    const missingSession = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        sessionId: randomUUID(),
        targetKind: 'file',
        relativePath: 'index.ts',
      },
      () => undefined,
    )
    expect(missingSession.ok).toBe(false)

    // 7. Removed/stale worktree -> rejected, 0 native calls.
    const staleWt = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        worktreeId: removedWtId,
        targetKind: 'file',
        relativePath: 'index.ts',
      },
      () => undefined,
    )
    expect(staleWt.ok).toBe(false)

    // 8. Mismatched sessionId (bound to main) + worktreeId (activeWtId) -> rejected, 0 native calls.
    const mismatched = await launcher.open(
      {
        editorId: 'vscode',
        projectId: projectAId,
        sessionId: sessionAMainId,
        worktreeId: activeWtId,
        targetKind: 'file',
        relativePath: 'index.ts',
      },
      () => undefined,
    )
    expect(mismatched.ok).toBe(false)

    expect(spawns).toHaveLength(validLaunchCount)
    launcher.dispose()
    catalog.dispose()
  })
})

describe('MainExternalEditorLauncher TOCTOU, concurrency, clocks, and preference receipts', () => {
  it('blocks TOCTOU swap and disposal during paused detection, handles notes:12 vs -draft via public open', async () => {
    const root = await makeTempDir('pact-toctou-root-')
    const outside = await makeTempDir('pact-toctou-out-')
    await writeFile(join(root, 'target.ts'), 'ok\n', 'utf8')
    await writeFile(join(root, 'notes:12'), 'literal\n', 'utf8')
    await writeFile(join(root, '-draft'), 'dash\n', 'utf8')
    await writeFile(join(outside, 'secret.ts'), 'secret\n', 'utf8')

    const projectId = randomUUID()
    let releaseDetect: (() => void) | undefined
    const spawns: Array<{ args: readonly string[] }> = []
    let prefWrites = 0

    const makeUtility = () => ({
      resolveExternalEditorRoot: async (): Promise<RpcResult<ExternalEditorTargetRootResult>> => ({
        ok: true,
        value: { projectId, projectDirectoryPath: root, directoryPath: root, worktreeId: null },
      }),
      getPreferredEditor: async (): Promise<RpcResult<PersistableExternalEditorId | null>> => ({
        ok: true,
        value: null,
      }),
      setPreferredEditor: async (
        input: PreferredEditorUpdateInput,
      ): Promise<RpcResult<PersistableExternalEditorId | null>> => {
        prefWrites += 1
        return { ok: true, value: input.editorId }
      },
    })

    // 1. Target swapped to outside symlink while detection is paused -> blocked, 0 spawns, 0 writes.
    const swapLauncher = createExternalEditorLauncher(makeUtility(), {
      platform: 'darwin',
      detectSpec: async (spec) => {
        if (spec.id !== 'vscode') return null
        await new Promise<void>((resolveWait) => {
          releaseDetect = resolveWait
        })
        return {
          kind: 'cli',
          executablePath: '/usr/local/bin/code',
          canonicalTarget: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
          identityProof: 'macos-bundle:com.microsoft.VSCode',
          spec,
        }
      },
      spawnDetached: async (_exe, args) => {
        spawns.push({ args })
      },
    })

    const swapPromise = swapLauncher.open(
      { editorId: 'vscode', projectId, targetKind: 'file', relativePath: 'target.ts' },
      () => undefined,
    )
    await vi.waitFor(() => {
      expect(releaseDetect).toBeDefined()
    })
    await unlink(join(root, 'target.ts'))
    await symlink(join(outside, 'secret.ts'), join(root, 'target.ts'))
    releaseDetect!()
    const swapResult = await swapPromise
    expect(swapResult).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'PERMISSION_DENIED' }),
    })
    expect(spawns).toHaveLength(0)
    expect(prefWrites).toBe(0)

    // 2. Launcher disposed during paused detection -> blocked, 0 spawns, 0 writes.
    releaseDetect = undefined
    const disposeLauncher = createExternalEditorLauncher(makeUtility(), {
      platform: 'darwin',
      detectSpec: async (spec) => {
        if (spec.id !== 'vscode') return null
        await new Promise<void>((resolveWait) => {
          releaseDetect = resolveWait
        })
        return {
          kind: 'cli',
          executablePath: '/usr/local/bin/code',
          canonicalTarget: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
          identityProof: 'macos-bundle:com.microsoft.VSCode',
          spec,
        }
      },
      spawnDetached: async (_exe, args) => {
        spawns.push({ args })
      },
    })
    const disposePromise = disposeLauncher.open(
      { editorId: 'vscode', projectId, targetKind: 'file', relativePath: 'notes:12' },
      () => undefined,
    )
    await vi.waitFor(() => {
      expect(releaseDetect).toBeDefined()
    })
    disposeLauncher.dispose()
    releaseDetect!()
    const disposeResult = await disposePromise
    expect(disposeResult).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })
    expect(spawns).toHaveLength(0)
    expect(prefWrites).toBe(0)

    // 3. Public open(): literal notes:12 succeeds without -g; normal file line jump works; -draft is rejected.
    const publicLauncher = createExternalEditorLauncher(makeUtility(), {
      platform: 'darwin',
      detectSpec: async (spec) =>
        spec.id === 'vscode'
          ? {
              kind: 'cli',
              executablePath: '/usr/local/bin/code',
              canonicalTarget:
                '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
              identityProof: 'macos-bundle:com.microsoft.VSCode',
              spec,
            }
          : null,
      spawnDetached: async (_exe, args) => {
        spawns.push({ args })
      },
    })

    const literalColon = await publicLauncher.open(
      { editorId: 'vscode', projectId, targetKind: 'file', relativePath: 'notes:12' },
      () => undefined,
    )
    expect(literalColon.ok).toBe(true)
    expect(spawns.at(-1)?.args).toEqual([join(root, 'notes:12')])

    await writeFile(join(root, 'normal.ts'), 'line1\n', 'utf8')
    const lineJump = await publicLauncher.open(
      {
        editorId: 'vscode',
        projectId,
        targetKind: 'file',
        relativePath: 'normal.ts',
        line: 3,
        column: 7,
      },
      () => undefined,
    )
    expect(lineJump.ok).toBe(true)
    expect(spawns.at(-1)?.args).toEqual(['-g', `${join(root, 'normal.ts')}:3:7`])

    const leadingDash = await publicLauncher.open(
      { editorId: 'vscode', projectId, targetKind: 'file', relativePath: '-draft' },
      () => undefined,
    )
    expect(leadingDash).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })
    swapLauncher.dispose()
    publicLauncher.dispose()
  })

  it('coalesces concurrent refreshes to 1 probe round, enforces 2s detect timeout, and prevents stale cache writes', async () => {
    vi.useFakeTimers()
    let probeCalls = 0
    let releaseFirstRound: (() => void) | undefined
    let cursorInstalled = false

    const launcher = createExternalEditorLauncher(
      {
        resolveExternalEditorRoot: async () => ({
          ok: false,
          error: { code: 'VALIDATION', message: 'unused' },
        }),
        getPreferredEditor: async () => ({ ok: true, value: null }),
        setPreferredEditor: async () => ({ ok: true, value: null }),
      },
      {
        platform: 'darwin',
        now: () => Date.now(),
        detectSpec: async (spec) => {
          probeCalls += 1
          if (probeCalls <= WHITELISTED_EDITOR_SPECS.length && spec.id === 'cursor') {
            await new Promise<void>((resolveWait) => {
              releaseFirstRound = resolveWait
            })
          }
          return spec.id === 'cursor' && cursorInstalled
            ? {
                kind: 'cli',
                executablePath: '/usr/local/bin/cursor',
                canonicalTarget: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
                identityProof: 'macos-bundle:com.todesktop.230313mzl4w4u92',
                spec,
              }
            : null
        },
      },
    )

    // 1. Two concurrent refresh: true calls share ONE physical probe round (8 calls, not 16).
    const p1 = launcher.list({ refresh: true })
    const p2 = launcher.list({ refresh: true })
    expect(probeCalls).toBe(WHITELISTED_EDITOR_SPECS.length)

    // 2. Advance 2,000ms -> both hit visible 2s timeout even though the blocked probe never respected abort.
    await vi.advanceTimersByTimeAsync(2_000)
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })
    expect(r2).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })

    // 3. Late resolution of timed-out probe MUST NOT populate cache.
    releaseFirstRound!()
    await Promise.resolve()
    await Promise.resolve()

    // 4. Subsequent non-refresh list runs a fresh probe and discovers newly installed Cursor.
    cursorInstalled = true
    const r3 = await launcher.list()
    expect(r3.ok).toBe(true)
    expect(r3.ok ? r3.value.editors.find((entry) => entry.id === 'cursor')?.available : false).toBe(
      true,
    )
    expect(probeCalls).toBe(WHITELISTED_EDITOR_SPECS.length * 2)

    // 5. Next non-refresh list within 60s hits cache (0 extra probes).
    const r4 = await launcher.list()
    expect(r4.ok).toBe(true)
    expect(probeCalls).toBe(WHITELISTED_EDITOR_SPECS.length * 2)

    launcher.dispose()
  })

  it('shares one native directory launch slot across ProjectCatalogController and ExternalEditorLauncher with 5s timeout & physical retention', async () => {
    const root = await makeTempDir('pact-shared-slot-')
    vi.useFakeTimers()
    const projectId = randomUUID()
    let finishShellOpen: ((err: string) => void) | undefined
    mockShellOpenPath.mockImplementation(
      () =>
        new Promise<string>((resolveOpen) => {
          finishShellOpen = resolveOpen
        }),
    )

    const sharedSlot = new NativeLaunchSlot()
    const catalogController = createProjectCatalogController(
      {
        getProjectCatalog: unusedCatalogCall,
        addProjectDirectory: unusedCatalogCall,
        archiveProject: unusedCatalogCall,
        restoreProject: unusedCatalogCall,
        renameProject: unusedCatalogCall,
        readProjectContext: async (
          _input: ProjectContextInput,
        ): Promise<RpcResult<ProjectContext>> => ({
          ok: true,
          value: { projectId, directoryPath: root, folderName: 'slot', git: { state: 'none' } },
        }),
      },
      undefined,
      () => 'en',
      sharedSlot,
    )
    const editorLauncher = createExternalEditorLauncher(
      {
        resolveExternalEditorRoot: async () => ({
          ok: true,
          value: { projectId, projectDirectoryPath: root, directoryPath: root, worktreeId: null },
        }),
        getPreferredEditor: async () => ({ ok: true, value: null }),
        setPreferredEditor: async () => ({ ok: true, value: null }),
      },
      {
        platform: 'darwin',
        nativeShell: {
          openPath: (p) => mockShellOpenPath(p),
          showItemInFolder: (p) => mockShellShowItemInFolder(p),
        },
        launchSlot: sharedSlot,
      },
    )

    // Start directory open via old IPC controller.
    const firstOpen = catalogController.openDirectory({ projectId }, () => undefined)
    await Promise.resolve()
    await Promise.resolve()

    // Concurrent externalEditorOpen is rejected as busy because they share the same physical slot.
    const whileBusy = await editorLauncher.open(
      { editorId: 'file-manager', projectId, targetKind: 'directory' },
      () => undefined,
    )
    expect(whileBusy).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })

    // At 5,000ms logical deadline expires for caller, yet physical reservation stays held until shell.openPath settles!
    await vi.advanceTimersByTimeAsync(5_000)
    const timedOut = await firstOpen
    expect(timedOut.ok).toBe(false)

    const stillReserved = await editorLauncher.open(
      { editorId: 'file-manager', projectId, targetKind: 'directory' },
      () => undefined,
    )
    expect(stillReserved).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })

    // Once shell.openPath physically settles, slot releases and subsequent open succeeds.
    finishShellOpen!('')
    await vi.advanceTimersByTimeAsync(0)

    mockShellOpenPath.mockResolvedValueOnce('')
    const afterSettle = await editorLauncher.open(
      { editorId: 'file-manager', projectId, targetKind: 'directory' },
      () => undefined,
    )
    expect(afterSettle).toEqual({
      ok: true,
      value: {
        opened: true,
        editorId: 'file-manager',
        preferredEditor: null,
        preferenceStatus: 'unchanged',
      },
    })

    editorLauncher.dispose()
    catalogController.dispose()
  })

  it('handles short-lived helper failures, SQLite write failures, and read-back timeouts honestly without re-launching', async () => {
    const root = await makeTempDir('pact-receipt-root-')
    await writeFile(join(root, 'a.ts'), 'export {}\n', 'utf8')
    const projectId = randomUUID()

    let storedPreference: PersistableExternalEditorId | null = 'cursor'
    let setBehavior: 'ok' | 'error' | 'hang' = 'ok'
    let getBehavior: 'ok' | 'hang' = 'ok'
    let onSetHang: (() => void) | undefined
    let onGetHang: (() => void) | undefined
    let helperShouldFail = true
    let spawnCount = 0

    const launcher = createExternalEditorLauncher(
      {
        resolveExternalEditorRoot: async () => ({
          ok: true,
          value: { projectId, projectDirectoryPath: root, directoryPath: root, worktreeId: null },
        }),
        getPreferredEditor: async () => {
          if (getBehavior === 'hang') {
            onGetHang?.()
            return await new Promise<RpcResult<PersistableExternalEditorId | null>>(() => undefined)
          }
          return { ok: true, value: storedPreference }
        },
        setPreferredEditor: async (input) => {
          if (setBehavior === 'hang') {
            onSetHang?.()
            return await new Promise<RpcResult<PersistableExternalEditorId | null>>(() => undefined)
          }
          if (setBehavior === 'error') {
            return { ok: false, error: { code: 'INTERNAL', message: 'SQLite busy' } }
          }
          storedPreference = input.editorId
          return { ok: true, value: storedPreference }
        },
      },
      {
        platform: 'darwin',
        detectSpec: async (spec) => {
          if (spec.id === 'vscode') {
            return {
              kind: 'macos-open-app',
              appBundlePath: '/Applications/Visual Studio Code.app',
              canonicalTarget: '/Applications/Visual Studio Code.app',
              identityProof: 'macos-bundle:com.microsoft.VSCode',
              spec,
            }
          }
          if (spec.id === 'zed') {
            return {
              kind: 'cli',
              executablePath: '/usr/local/bin/zed',
              canonicalTarget: '/Applications/Zed.app/Contents/MacOS/cli',
              identityProof: 'macos-bundle:dev.zed.Zed',
              spec,
            }
          }
          return null
        },
        spawnDetached: async (_exe, _args, mode) => {
          spawnCount += 1
          if (mode === 'short-lived-helper' && helperShouldFail) {
            throw new Error('open exited with status 1')
          }
        },
      },
    )

    // 1. Short-lived helper (/usr/bin/open) non-zero exit fails open and NEVER updates storedPreference.
    const helperFail = await launcher.open(
      { editorId: 'vscode', projectId, targetKind: 'file', relativePath: 'a.ts' },
      () => undefined,
    )
    expect(helperFail.ok).toBe(false)
    expect(storedPreference).toBe('cursor')
    expect(spawnCount).toBe(1)

    // 2. Helper succeeds with line requested -> marks locationDegraded and persists preference.
    helperShouldFail = false
    const helperOk = await launcher.open(
      { editorId: 'vscode', projectId, targetKind: 'file', relativePath: 'a.ts', line: 10 },
      () => undefined,
    )
    expect(helperOk).toEqual({
      ok: true,
      value: {
        opened: true,
        editorId: 'vscode',
        preferredEditor: 'vscode',
        preferenceStatus: 'persisted',
        locationDegraded: true,
      },
    })
    expect(storedPreference).toBe('vscode')
    expect(spawnCount).toBe(2)

    // 3. Direct GUI spawn succeeds, SQLite write fails -> read-back confirms storedPreference is still 'vscode' ('unchanged'), no replay.
    setBehavior = 'error'
    const writeFail = await launcher.open(
      { editorId: 'zed', projectId, targetKind: 'file', relativePath: 'a.ts' },
      () => undefined,
    )
    expect(writeFail).toEqual({
      ok: true,
      value: {
        opened: true,
        editorId: 'zed',
        preferredEditor: 'vscode',
        preferenceStatus: 'unchanged',
      },
    })
    expect(storedPreference).toBe('vscode')
    expect(spawnCount).toBe(3)

    // 4. Direct GUI spawn succeeds, both SQLite write & read-back time out -> reports preferenceStatus 'unknown', preserves opened:true, no replay.
    vi.useFakeTimers()
    setBehavior = 'hang'
    getBehavior = 'hang'
    const setHangStarted = new Promise<void>((resolveWait) => {
      onSetHang = resolveWait
    })
    const getHangStarted = new Promise<void>((resolveWait) => {
      onGetHang = resolveWait
    })
    const timeoutOpenPromise = launcher.open(
      { editorId: 'zed', projectId, targetKind: 'file', relativePath: 'a.ts' },
      () => undefined,
    )
    await setHangStarted
    await vi.advanceTimersByTimeAsync(2_000)
    await getHangStarted
    await vi.advanceTimersByTimeAsync(2_000)
    const timeoutOpen = await timeoutOpenPromise
    expect(timeoutOpen).toEqual({
      ok: true,
      value: {
        opened: true,
        editorId: 'zed',
        preferredEditor: null,
        preferenceStatus: 'unknown',
      },
    })
    expect(spawnCount).toBe(4)

    launcher.dispose()
  })

  it('returns VALIDATION for malformed IPC payloads and RUNTIME_UNAVAILABLE when launcher service is absent', async () => {
    const trust = createRendererTrust({ isPackaged: true })
    const trustedFrame = { url: trust.loadUrl }
    const trustedSender: TrustedIpcEvent['sender'] = {
      mainFrame: trustedFrame,
      getURL: () => trust.loadUrl,
      isDestroyed: () => false,
      send: () => undefined,
    }
    trust.registerWindow({
      webContents: trustedSender,
      isDestroyed: () => false,
      once: () => undefined,
    })
    const trustedEvent: TrustedIpcEvent = {
      sender: trustedSender,
      senderFrame: trustedFrame,
    }
    const utilityClient = createUtilityProcessClient()
    const catalogController = createProjectCatalogController(utilityClient)
    const dispose = registerWorkspaceIpcHandlers(trust, utilityClient, catalogController, undefined)

    const listHandler = mockIpcHandlers.get(IPC_CHANNELS.externalEditorsList)!
    const openHandler = mockIpcHandlers.get(IPC_CHANNELS.externalEditorOpen)!

    expect(await listHandler(trustedEvent, { refresh: 'not-a-bool' })).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })
    expect(await listHandler(trustedEvent, null)).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })
    expect(await listHandler(trustedEvent, {})).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })
    expect(await openHandler(trustedEvent, { editorId: 'unknown' })).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })
    expect(
      await openHandler(trustedEvent, {
        editorId: 'file-manager',
        projectId: randomUUID(),
        targetKind: 'directory',
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }),
    })
    dispose()
    catalogController.dispose()
  })

  it('sanitizes spawn cwd and PATH against project/worktree roots, aborts on worktree rebind, and reports list preferenceStatus honestly', async () => {
    const base = await makeTempDir('pact-r2-hygiene-')
    const projectRoot = join(base, 'repo')
    const worktreeRoot = join(base, 'repo-wt')
    const homeDir = join(base, 'home')
    await mkdir(join(projectRoot, 'bin'), { recursive: true })
    await mkdir(join(worktreeRoot, 'bin'), { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await writeFile(join(worktreeRoot, 'app.ts'), 'export {}\n', 'utf8')

    const projectId = randomUUID()
    const wtId = randomUUID()
    let resolveCount = 0
    let simulateRebind = false
    let listPrefOk = false
    const capturedOpts: Array<{ cwd: string; path: string | undefined }> = []

    const launcher = createExternalEditorLauncher(
      {
        resolveExternalEditorRoot: async () => {
          resolveCount += 1
          if (simulateRebind && resolveCount === 2) {
            return {
              ok: true,
              value: {
                projectId,
                projectDirectoryPath: projectRoot,
                directoryPath: projectRoot,
                worktreeId: null,
              },
            }
          }
          return {
            ok: true,
            value: {
              projectId,
              projectDirectoryPath: projectRoot,
              directoryPath: worktreeRoot,
              worktreeId: wtId,
            },
          }
        },
        getPreferredEditor: async () =>
          listPrefOk
            ? { ok: true, value: 'vscode' }
            : { ok: false, error: { code: 'INTERNAL', message: 'db offline' } },
        setPreferredEditor: async (input) => ({ ok: true, value: input.editorId }),
      },
      {
        platform: 'darwin',
        homeDirectory: homeDir,
        env: {
          PATH: [
            join(projectRoot, 'bin'),
            join(worktreeRoot, 'bin'),
            '.',
            '/usr/local/bin',
            '/usr/bin',
          ].join(delimiter),
        },
        detectSpec: async (spec) =>
          spec.id === 'vscode'
            ? {
                kind: 'cli',
                executablePath: '/usr/local/bin/code',
                canonicalTarget:
                  '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
                identityProof: 'macos-bundle:com.microsoft.VSCode',
                spec,
              }
            : null,
        spawnDetached: async (_exe, _args, _mode, spawnOptions) => {
          capturedOpts.push({
            cwd: spawnOptions?.cwd ?? '',
            path: spawnOptions?.env.PATH,
          })
        },
      },
    )

    // 1. list() distinguishes failed SQLite preference read ('unknown') from confirmed ('known').
    const listUnknown = await launcher.list()
    expect(listUnknown.ok).toBe(true)
    expect(listUnknown.ok ? listUnknown.value.preferenceStatus : null).toBe('unknown')
    expect(listUnknown.ok ? listUnknown.value.preferredEditor : 'bad').toBeNull()

    listPrefOk = true
    const listKnown = await launcher.list()
    expect(listKnown.ok).toBe(true)
    expect(listKnown.ok ? listKnown.value.preferenceStatus : null).toBe('known')
    expect(listKnown.ok ? listKnown.value.preferredEditor : null).toBe('vscode')

    // 2. open() strips project root, worktree root, and relative `.` from spawned PATH and uses safe cwd.
    const opened = await launcher.open(
      {
        editorId: 'vscode',
        projectId,
        worktreeId: wtId,
        targetKind: 'file',
        relativePath: 'app.ts',
      },
      () => undefined,
    )
    expect(opened.ok).toBe(true)
    expect(capturedOpts).toEqual([
      { cwd: homeDir, path: ['/usr/local/bin', '/usr/bin'].join(delimiter) },
    ])

    // 3. Worktree rebind detected during verification aborts with 0 extra launches.
    resolveCount = 0
    simulateRebind = true
    const rebound = await launcher.open(
      {
        editorId: 'vscode',
        projectId,
        worktreeId: wtId,
        targetKind: 'file',
        relativePath: 'app.ts',
      },
      () => undefined,
    )
    expect(rebound).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })
    expect(capturedOpts).toHaveLength(1)
    launcher.dispose()

    // 4. Windows Path key strips case-varied project/worktree roots and `.` while retaining trusted dirs.
    const winCaptured: Array<string | undefined> = []
    const winLauncher = createExternalEditorLauncher(
      {
        resolveExternalEditorRoot: async () => ({
          ok: true,
          value: {
            projectId,
            projectDirectoryPath: projectRoot,
            directoryPath: worktreeRoot,
            worktreeId: wtId,
          },
        }),
        getPreferredEditor: async () => ({ ok: true, value: null }),
        setPreferredEditor: async (input) => ({ ok: true, value: input.editorId }),
      },
      {
        platform: 'win32',
        homeDirectory: homeDir,
        env: {
          Path: [
            join(projectRoot, 'bin').toUpperCase(),
            join(worktreeRoot, 'bin').toLowerCase(),
            '.',
            'C:\\Program Files\\Microsoft VS Code\\bin',
          ].join(';'),
        },
        detectSpec: async (spec) =>
          spec.id === 'vscode'
            ? {
                kind: 'cli',
                executablePath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
                canonicalTarget: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
                identityProof: 'win32-trusted-exe:C:\\Program Files\\Microsoft VS Code\\Code.exe',
                spec,
              }
            : null,
        spawnDetached: async (_exe, _args, _mode, spawnOptions) => {
          winCaptured.push(spawnOptions?.env.Path)
        },
      },
    )
    const winOpened = await winLauncher.open(
      {
        editorId: 'vscode',
        projectId,
        worktreeId: wtId,
        targetKind: 'file',
        relativePath: 'app.ts',
      },
      () => undefined,
    )
    expect(winOpened.ok).toBe(true)
    expect(winCaptured).toEqual(['C:\\Program Files\\Microsoft VS Code\\bin'])
    winLauncher.dispose()
  })
})
