import { shell } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'

import {
  EXTERNAL_EDITOR_MAX_COLUMN,
  EXTERNAL_EDITOR_MAX_LINE,
  externalEditorListInputSchema,
  externalEditorOpenInputSchema,
  type AppError,
  type ExternalEditorEntry,
  type ExternalEditorListInput,
  type ExternalEditorListResult,
  type ExternalEditorOpenInput,
  type ExternalEditorOpenResult,
  type PersistableExternalEditorId,
  type RpcResult,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'

export type EditorLaunchStyle = 'cursor-goto' | 'vscode-goto' | 'direct-path' | 'jetbrains-line'
export type EditorSpawnMode = 'detached-gui' | 'short-lived-helper'

export interface MacAppBundleSpec {
  readonly appName: string
  readonly bundleIds: readonly string[]
  readonly cliRelativePaths: readonly string[]
}

export interface WindowsInstallCandidate {
  readonly envBase: 'LOCALAPPDATA' | 'ProgramFiles' | 'ProgramFiles(x86)'
  readonly relativePath: string
}

export interface WindowsJetBrainsScanSpec {
  readonly envBase: 'LOCALAPPDATA' | 'ProgramFiles' | 'ProgramFiles(x86)'
  readonly parentRelPath: string
  readonly dirPrefix: string
  readonly exeRelPath: string
}

export interface WhitelistedEditorSpec {
  readonly id: PersistableExternalEditorId
  readonly name: string
  readonly launchStyle: EditorLaunchStyle
  readonly posixCommands: readonly string[]
  readonly macAppBundles: readonly MacAppBundleSpec[]
  readonly windowsExecutables: readonly string[]
  readonly windowsInstallCandidates: readonly WindowsInstallCandidate[]
  readonly windowsJetBrainsScans?: readonly WindowsJetBrainsScanSpec[]
}

export const WHITELISTED_EDITOR_SPECS: readonly WhitelistedEditorSpec[] = [
  {
    id: 'cursor',
    name: 'Cursor',
    launchStyle: 'cursor-goto',
    posixCommands: ['cursor'],
    macAppBundles: [
      {
        appName: 'Cursor.app',
        bundleIds: ['com.todesktop.230313mzl4w4u92'],
        cliRelativePaths: ['Contents/Resources/app/bin/cursor'],
      },
    ],
    windowsExecutables: ['Cursor.exe'],
    windowsInstallCandidates: [
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/cursor/Cursor.exe' },
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/Cursor/Cursor.exe' },
      { envBase: 'ProgramFiles', relativePath: 'cursor/Cursor.exe' },
      { envBase: 'ProgramFiles', relativePath: 'Cursor/Cursor.exe' },
    ],
  },
  {
    id: 'vscode',
    name: 'VS Code',
    launchStyle: 'vscode-goto',
    posixCommands: ['code'],
    macAppBundles: [
      {
        appName: 'Visual Studio Code.app',
        bundleIds: ['com.microsoft.VSCode'],
        cliRelativePaths: ['Contents/Resources/app/bin/code'],
      },
    ],
    windowsExecutables: ['Code.exe'],
    windowsInstallCandidates: [
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/Microsoft VS Code/Code.exe' },
      { envBase: 'ProgramFiles', relativePath: 'Microsoft VS Code/Code.exe' },
      { envBase: 'ProgramFiles(x86)', relativePath: 'Microsoft VS Code/Code.exe' },
    ],
  },
  {
    id: 'vscode-insiders',
    name: 'VS Code Insiders',
    launchStyle: 'vscode-goto',
    posixCommands: ['code-insiders'],
    macAppBundles: [
      {
        appName: 'Visual Studio Code - Insiders.app',
        bundleIds: ['com.microsoft.VSCodeInsiders'],
        cliRelativePaths: ['Contents/Resources/app/bin/code-insiders'],
      },
    ],
    windowsExecutables: ['Code - Insiders.exe'],
    windowsInstallCandidates: [
      {
        envBase: 'LOCALAPPDATA',
        relativePath: 'Programs/Microsoft VS Code Insiders/Code - Insiders.exe',
      },
      { envBase: 'ProgramFiles', relativePath: 'Microsoft VS Code Insiders/Code - Insiders.exe' },
      {
        envBase: 'ProgramFiles(x86)',
        relativePath: 'Microsoft VS Code Insiders/Code - Insiders.exe',
      },
    ],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    launchStyle: 'vscode-goto',
    posixCommands: ['antigravity-ide', 'agy-ide'],
    macAppBundles: [
      {
        appName: 'Antigravity IDE.app',
        bundleIds: ['com.google.antigravity-ide'],
        cliRelativePaths: [
          'Contents/Resources/app/bin/antigravity-ide',
          'Contents/Resources/app/bin/agy-ide',
        ],
      },
    ],
    windowsExecutables: ['Antigravity IDE.exe', 'Antigravity.exe'],
    windowsInstallCandidates: [
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/Antigravity IDE/Antigravity IDE.exe' },
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/Antigravity/Antigravity.exe' },
      { envBase: 'ProgramFiles', relativePath: 'Antigravity IDE/Antigravity IDE.exe' },
      { envBase: 'ProgramFiles', relativePath: 'Antigravity/Antigravity.exe' },
    ],
  },
  {
    id: 'zed',
    name: 'Zed',
    launchStyle: 'direct-path',
    posixCommands: ['zed', 'zeditor'],
    macAppBundles: [
      {
        appName: 'Zed.app',
        bundleIds: ['dev.zed.Zed'],
        cliRelativePaths: ['Contents/MacOS/cli'],
      },
    ],
    windowsExecutables: ['Zed.exe'],
    windowsInstallCandidates: [
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/Zed/Zed.exe' },
      { envBase: 'ProgramFiles', relativePath: 'Zed/Zed.exe' },
    ],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    launchStyle: 'vscode-goto',
    posixCommands: ['windsurf'],
    macAppBundles: [
      {
        appName: 'Windsurf.app',
        bundleIds: ['com.exafunction.windsurf'],
        cliRelativePaths: ['Contents/Resources/app/bin/windsurf'],
      },
    ],
    windowsExecutables: ['Windsurf.exe'],
    windowsInstallCandidates: [
      { envBase: 'LOCALAPPDATA', relativePath: 'Programs/Windsurf/Windsurf.exe' },
      { envBase: 'ProgramFiles', relativePath: 'Windsurf/Windsurf.exe' },
    ],
  },
  {
    id: 'idea',
    name: 'IntelliJ IDEA',
    launchStyle: 'jetbrains-line',
    posixCommands: ['idea', 'intellij-idea', 'intellij-idea-ultimate', 'intellij-idea-community'],
    macAppBundles: [
      {
        appName: 'IntelliJ IDEA.app',
        bundleIds: ['com.jetbrains.intellij', 'com.jetbrains.intellij.ce'],
        cliRelativePaths: ['Contents/MacOS/idea'],
      },
      {
        appName: 'IntelliJ IDEA CE.app',
        bundleIds: ['com.jetbrains.intellij.ce'],
        cliRelativePaths: ['Contents/MacOS/idea'],
      },
    ],
    windowsExecutables: ['idea64.exe'],
    windowsInstallCandidates: [],
    windowsJetBrainsScans: [
      {
        envBase: 'ProgramFiles',
        parentRelPath: 'JetBrains',
        dirPrefix: 'IntelliJ IDEA',
        exeRelPath: 'bin/idea64.exe',
      },
      {
        envBase: 'LOCALAPPDATA',
        parentRelPath: 'Programs',
        dirPrefix: 'IntelliJ IDEA',
        exeRelPath: 'bin/idea64.exe',
      },
    ],
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    launchStyle: 'jetbrains-line',
    posixCommands: ['webstorm'],
    macAppBundles: [
      {
        appName: 'WebStorm.app',
        bundleIds: ['com.jetbrains.WebStorm'],
        cliRelativePaths: ['Contents/MacOS/webstorm'],
      },
    ],
    windowsExecutables: ['webstorm64.exe'],
    windowsInstallCandidates: [],
    windowsJetBrainsScans: [
      {
        envBase: 'ProgramFiles',
        parentRelPath: 'JetBrains',
        dirPrefix: 'WebStorm',
        exeRelPath: 'bin/webstorm64.exe',
      },
      {
        envBase: 'LOCALAPPDATA',
        parentRelPath: 'Programs',
        dirPrefix: 'WebStorm',
        exeRelPath: 'bin/webstorm64.exe',
      },
    ],
  },
] as const

export type ResolvedEditorTarget =
  | {
      readonly kind: 'cli'
      readonly executablePath: string
      readonly canonicalTarget: string
      readonly identityProof: string
      readonly spec: WhitelistedEditorSpec
    }
  | {
      readonly kind: 'macos-open-app'
      readonly appBundlePath: string
      readonly canonicalTarget: string
      readonly identityProof: string
      readonly spec: WhitelistedEditorSpec
    }

export const NATIVE_DIRECTORY_LAUNCH_TIMEOUT_MS = 5_000
const EDITOR_DETECT_CACHE_TTL_MS = 60_000
const EDITOR_DETECT_TIMEOUT_MS = 2_000
const EDITOR_PREFERENCE_RPC_TIMEOUT_MS = 2_000
const MAX_PATH_ENTRIES = 128
const MAX_INFO_PLIST_BYTES = 256 * 1024
const MAX_JETBRAINS_SCAN_ENTRIES = 32
const PLUTIL_TIMEOUT_MS = 500

export class ExternalEditorError extends Error {
  constructor(
    readonly code: 'VALIDATION' | 'PERMISSION_DENIED' | 'RUNTIME_UNAVAILABLE' | 'INTERNAL',
    message: string,
  ) {
    super(message)
    this.name = 'ExternalEditorError'
  }
}

/**
 * Single owner for Main-process native directory/editor launches.
 * Guarantees 0 queue, bounded logical timeout, physical reservation retention until the native
 * promise physically settles, and prompt cancellation on disposal.
 */
export class NativeLaunchSlot {
  private busy = false
  private disposed = false
  private activeTimer: ReturnType<typeof setTimeout> | undefined
  private activeCancel: (() => void) | undefined

  get isDisposed(): boolean {
    return this.disposed
  }

  get isBusy(): boolean {
    return this.busy
  }

  tryAcquire(): boolean {
    if (this.busy || this.disposed) return false
    this.busy = true
    return true
  }

  releaseBeforeLaunch(): void {
    this.busy = false
  }

  runBounded<T>(
    timeoutMs: number,
    start: () => Promise<RpcResult<T>>,
    onTimeout: () => RpcResult<T>,
  ): Promise<RpcResult<T>> {
    if (this.disposed) {
      this.busy = false
      return Promise.resolve(onTimeout())
    }
    return new Promise<RpcResult<T>>((resolve) => {
      let settled = false
      const finish = (result: RpcResult<T>): void => {
        if (settled) return
        settled = true
        clearTimeout(this.activeTimer)
        this.activeTimer = undefined
        this.activeCancel = undefined
        resolve(result)
      }
      this.activeCancel = () => finish(onTimeout())
      this.activeTimer = setTimeout(() => finish(onTimeout()), timeoutMs)
      this.activeTimer.unref?.()

      let nativePromise: Promise<RpcResult<T>>
      try {
        nativePromise = start()
      } catch {
        this.busy = false
        finish(onTimeout())
        return
      }

      const releasePhysical = (): void => {
        // Physical reservation invariant: logical timeout does not release the slot until the
        // underlying native launch settles.
        clearTimeout(this.activeTimer)
        this.activeTimer = undefined
        this.activeCancel = undefined
        this.busy = false
      }

      void nativePromise.then(
        (result) => {
          releasePhysical()
          finish(result)
          return undefined
        },
        () => {
          releasePhysical()
          finish(onTimeout())
          return undefined
        },
      )
    })
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.activeTimer)
    this.activeTimer = undefined
    const cancel = this.activeCancel
    this.activeCancel = undefined
    cancel?.()
  }
}

function assertSafeTargetArg(targetPath: string): void {
  if (!targetPath || targetPath.includes('\0') || /[\r\n]/u.test(targetPath)) {
    throw new ExternalEditorError('VALIDATION', 'Invalid target path.')
  }
  if (targetPath.startsWith('-')) {
    throw new ExternalEditorError('VALIDATION', 'Target path cannot start with a flag prefix.')
  }
}

function assertSafeRelativePath(relativePath: string): void {
  if (
    !relativePath ||
    relativePath.includes('\0') ||
    /[\r\n]/u.test(relativePath) ||
    relativePath.startsWith('-')
  ) {
    throw new ExternalEditorError(
      'VALIDATION',
      'Target file path must be a safe workspace-relative path.',
    )
  }
  if (
    /^file:\/\//iu.test(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    /^[A-Za-z]:/u.test(relativePath)
  ) {
    throw new ExternalEditorError('PERMISSION_DENIED', 'File path must stay inside this workspace.')
  }
  if (relativePath.split(/[\\/]/u).some((segment) => segment === '..')) {
    throw new ExternalEditorError(
      'PERMISSION_DENIED',
      'File path cannot traverse outside workspace.',
    )
  }
}

function assertSafeLineColumn(line?: number, column?: number): void {
  if (line !== undefined) {
    if (!Number.isInteger(line) || line < 1 || line > EXTERNAL_EDITOR_MAX_LINE) {
      throw new ExternalEditorError('VALIDATION', 'Invalid line number.')
    }
  }
  if (column !== undefined) {
    if (line === undefined) {
      throw new ExternalEditorError('VALIDATION', 'Column navigation requires a line number.')
    }
    if (!Number.isInteger(column) || column < 1 || column > EXTERNAL_EDITOR_MAX_COLUMN) {
      throw new ExternalEditorError('VALIDATION', 'Invalid column number.')
    }
  }
}

function hasAmbiguousColon(targetPath: string): boolean {
  const withoutDrive = /^[A-Za-z]:/u.test(targetPath) ? targetPath.slice(2) : targetPath
  return withoutDrive.includes(':')
}

export interface BuiltEditorLaunchPlan {
  readonly executable: string
  readonly args: readonly string[]
  readonly spawnMode: EditorSpawnMode
  readonly locationDegraded: boolean
}

/**
 * Pure argv constructor for whitelisted external editors. Never interpolates shell text, rejects
 * leading `-` flags / NUL / newlines, and avoids `-g` colon ambiguity on plain file opens.
 */
export function buildEditorLaunchArgs(input: {
  readonly resolved: ResolvedEditorTarget
  readonly targetPath: string
  readonly targetKind: 'directory' | 'file'
  readonly line?: number | undefined
  readonly column?: number | undefined
}): BuiltEditorLaunchPlan {
  const { resolved, targetPath, targetKind, line, column } = input
  assertSafeTargetArg(targetPath)
  if (targetKind === 'directory' && (line !== undefined || column !== undefined)) {
    throw new ExternalEditorError('VALIDATION', 'Line navigation is only valid for files.')
  }
  assertSafeLineColumn(line, column)

  if (resolved.kind === 'macos-open-app') {
    assertSafeTargetArg(resolved.appBundlePath)
    return {
      executable: '/usr/bin/open',
      args: ['-a', resolved.appBundlePath, targetPath],
      spawnMode: 'short-lived-helper',
      locationDegraded: targetKind === 'file' && line !== undefined,
    }
  }

  const wantsLocation = targetKind === 'file' && line !== undefined
  const colonLocation = (): string => {
    if (hasAmbiguousColon(targetPath)) {
      throw new ExternalEditorError(
        'VALIDATION',
        'Line navigation is unavailable for file paths containing ":".',
      )
    }
    return column !== undefined ? `${targetPath}:${line}:${column}` : `${targetPath}:${line}`
  }

  switch (resolved.spec.launchStyle) {
    case 'cursor-goto':
      return {
        executable: resolved.executablePath,
        args: wantsLocation ? ['--classic', '-g', colonLocation()] : ['--classic', targetPath],
        spawnMode: 'detached-gui',
        locationDegraded: false,
      }
    case 'vscode-goto':
      return {
        executable: resolved.executablePath,
        args: wantsLocation ? ['-g', colonLocation()] : [targetPath],
        spawnMode: 'detached-gui',
        locationDegraded: false,
      }
    case 'direct-path':
      return {
        executable: resolved.executablePath,
        args: wantsLocation ? [colonLocation()] : [targetPath],
        spawnMode: 'detached-gui',
        locationDegraded: false,
      }
    case 'jetbrains-line':
    default:
      if (wantsLocation) {
        return {
          executable: resolved.executablePath,
          args: [
            '--line',
            String(line),
            ...(column !== undefined ? ['--column', String(column)] : []),
            targetPath,
          ],
          spawnMode: 'detached-gui',
          locationDegraded: false,
        }
      }
      return {
        executable: resolved.executablePath,
        args: [targetPath],
        spawnMode: 'detached-gui',
        locationDegraded: false,
      }
  }
}

/**
 * Validates and canonicalizes a directory or workspace-relative file target inside `canonicalRoot`.
 * Rejects raw leading `-`, `..`, and symlink escapes, and verifies non-symlink identity with `lstat`
 * immediately after `realpath`.
 */
export async function resolveSafeTargetPath(input: {
  readonly canonicalRoot: string
  readonly targetKind: 'directory' | 'file'
  readonly relativePath?: string | undefined
}): Promise<string> {
  const { canonicalRoot, targetKind, relativePath } = input
  if (!canonicalRoot || canonicalRoot.includes('\0') || !isAbsolute(canonicalRoot)) {
    throw new ExternalEditorError('VALIDATION', 'Project workspace root is invalid.')
  }
  let verifiedRoot: string
  try {
    verifiedRoot = await realpath(canonicalRoot)
    const rootInfo = await lstat(verifiedRoot)
    if (verifiedRoot !== canonicalRoot || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new ExternalEditorError('VALIDATION', 'Project workspace directory is unavailable.')
    }
  } catch (error) {
    if (error instanceof ExternalEditorError) throw error
    throw new ExternalEditorError('VALIDATION', 'Project workspace directory is unavailable.')
  }

  if (targetKind === 'directory') {
    if (relativePath !== undefined) {
      throw new ExternalEditorError('VALIDATION', 'Directory launches do not accept a file path.')
    }
    assertSafeTargetArg(verifiedRoot)
    return verifiedRoot
  }

  if (!relativePath) {
    throw new ExternalEditorError('VALIDATION', 'Choose a file to open.')
  }
  assertSafeRelativePath(relativePath)

  const candidate = resolvePath(verifiedRoot, relativePath)
  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(candidate)
  } catch {
    throw new ExternalEditorError('VALIDATION', 'This file no longer exists on disk.')
  }

  const rel = relative(verifiedRoot, canonicalTarget)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new ExternalEditorError(
      'PERMISSION_DENIED',
      'File resolves outside the registered workspace.',
    )
  }

  let targetStat
  try {
    targetStat = await lstat(canonicalTarget)
  } catch {
    throw new ExternalEditorError('VALIDATION', 'This file is no longer accessible.')
  }
  if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
    throw new ExternalEditorError('VALIDATION', 'Only regular files can be opened as file targets.')
  }
  assertSafeTargetArg(canonicalTarget)
  return canonicalTarget
}

function normalizePathForCompare(value: string, caseInsensitive: boolean): string {
  const slashes = caseInsensitive ? value.replaceAll('\\', '/') : value
  const trimmed = slashes.replace(/\/+$/u, '')
  const normalized = trimmed === '' && slashes.startsWith('/') ? '/' : trimmed
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

function isPathWithinRoot(targetPath: string, rootPath: string, caseInsensitive: boolean): boolean {
  const normTarget = normalizePathForCompare(targetPath, caseInsensitive)
  const normRoot = normalizePathForCompare(rootPath, caseInsensitive)
  if (!normRoot) return false
  if (normTarget === normRoot) return true
  const prefix = normRoot === '/' ? '/' : `${normRoot}/`
  return normTarget.startsWith(prefix)
}

function isPathWithinAnyRoot(
  targetPath: string,
  roots: readonly string[],
  caseInsensitive: boolean,
): boolean {
  return roots.some((root) => isPathWithinRoot(targetPath, root, caseInsensitive))
}

function isAbsolutePathForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\') || isAbsolute(value)
  }
  return isAbsolute(value)
}

function joinForPlatform(base: string, rel: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && /^[A-Za-z]:[\\/]/u.test(base)) {
    const cleanBase = base.replace(/[\\/]+$/u, '')
    const cleanRel = rel.replace(/^[\\/]+/u, '').replaceAll('/', '\\')
    return `${cleanBase}\\${cleanRel}`
  }
  return join(base, rel)
}

function boundedPathDirectories(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): string[] {
  if (!pathValue) return []
  const splitChar = platform === 'win32' && pathValue.includes(';') ? ';' : delimiter
  const seen = new Set<string>()
  const dirs: string[] = []
  for (const raw of pathValue.split(splitChar)) {
    const entry = raw.trim()
    if (!entry || !isAbsolutePathForPlatform(entry, platform)) continue
    const key = normalizePathForCompare(entry, platform === 'win32')
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(entry)
    if (dirs.length >= MAX_PATH_ENTRIES) break
  }
  return dirs
}

async function expandCanonicalRoots(roots: readonly string[]): Promise<string[]> {
  const expanded = new Set<string>()
  for (const root of roots) {
    if (!root) continue
    expanded.add(root)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Fixed small allowlist of trusted install roots.
      expanded.add(await realpath(root))
    } catch {
      // Uninstalled/virtual root stays as raw prefix only.
    }
  }
  return [...expanded]
}

function defaultMacAppRoots(homeDirectory: string): string[] {
  return [
    '/Applications',
    join(homeDirectory, 'Applications'),
    join(homeDirectory, 'Applications', 'JetBrains Toolbox'),
  ]
}

function defaultTrustedInstallRoots(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
  macAppRoots: readonly string[],
): string[] {
  if (platform === 'win32') {
    const roots: string[] = []
    if (env.LOCALAPPDATA) {
      roots.push(joinForPlatform(env.LOCALAPPDATA, 'Programs', platform))
      roots.push(joinForPlatform(env.LOCALAPPDATA, 'JetBrains', platform))
    }
    if (env.ProgramFiles) roots.push(env.ProgramFiles)
    if (env['ProgramFiles(x86)']) roots.push(env['ProgramFiles(x86)'])
    if (env.USERPROFILE) {
      roots.push(joinForPlatform(env.USERPROFILE, 'scoop/apps', platform))
    }
    if (env.ProgramData) {
      roots.push(joinForPlatform(env.ProgramData, 'chocolatey', platform))
    }
    return roots
  }
  if (platform === 'darwin') {
    return [
      '/usr/local/bin',
      '/opt/homebrew/bin',
      '/opt/homebrew/Cellar',
      '/opt/homebrew/Caskroom',
      '/usr/bin',
      join(homeDirectory, '.local', 'bin'),
      join(homeDirectory, 'Library', 'Application Support', 'JetBrains', 'Toolbox', 'scripts'),
      ...macAppRoots,
    ]
  }
  return [
    '/usr/bin',
    '/usr/local/bin',
    '/usr/share',
    '/usr/lib',
    '/opt',
    '/snap',
    '/var/lib/flatpak',
    '/nix/store',
    '/run/current-system/sw',
    join(homeDirectory, '.local', 'bin'),
    join(homeDirectory, '.local', 'zed.app'),
    join(homeDirectory, '.local', 'share', 'JetBrains', 'Toolbox', 'scripts'),
    join(homeDirectory, '.local', 'share', 'flatpak'),
    join(homeDirectory, '.nix-profile'),
  ]
}

function extractEnclosingMacAppBundle(canonicalPath: string): string | null {
  const normalized = canonicalPath.replaceAll('\\', '/')
  const match = /^(.*?\.app)\/Contents\//u.exec(normalized)
  return match?.[1] ?? null
}

async function readBinaryPlistBundleId(
  plistPath: string,
  signal: AbortSignal,
): Promise<string | null> {
  return await new Promise<string | null>((resolve) => {
    execFile(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', '--', plistPath],
      { timeout: PLUTIL_TIMEOUT_MS, maxBuffer: 4096, signal },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const value = stdout.trim()
        resolve(value.length > 0 && value.length <= 256 ? value : null)
      },
    )
  })
}

export async function readMacBundleIdentifier(
  bundlePath: string,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted()
  const plistPath = join(bundlePath, 'Contents', 'Info.plist')
  try {
    const canonicalPlist = await realpath(plistPath)
    if (!isPathWithinRoot(canonicalPlist, bundlePath, false)) return null
    const info = await lstat(canonicalPlist)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INFO_PLIST_BYTES) return null
    const raw = await readFile(canonicalPlist)
    if (raw.subarray(0, 8).toString('ascii') === 'bplist00') {
      return await readBinaryPlistBundleId(canonicalPlist, signal)
    }
    const text = raw.toString('utf8')
    const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/u.exec(
      text,
    )
    return match?.[1] ?? null
  } catch (error) {
    if (signal.aborted) throw error
    return null
  }
}

async function resolveExecutableFile(
  candidatePath: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  try {
    const canonical = await realpath(candidatePath)
    const info = await lstat(canonical)
    if (!info.isFile() || info.isSymbolicLink()) return null
    if (platform === 'win32') {
      if (
        !candidatePath.toLowerCase().endsWith('.exe') ||
        !canonical.toLowerCase().endsWith('.exe')
      ) {
        return null
      }
      return canonical
    }
    return (info.mode & 0o111) !== 0 ? canonical : null
  } catch {
    return null
  }
}

export interface DetectEditorOptions {
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly homeDirectory: string
  readonly signal: AbortSignal
  readonly macAppRoots?: readonly string[]
  readonly trustedInstallRoots?: readonly string[]
  readonly excludedRoots?: readonly string[]
}

async function verifyPathCandidate(input: {
  readonly spec: WhitelistedEditorSpec
  readonly entryPath: string
  readonly platform: NodeJS.Platform
  readonly trustedRoots: readonly string[]
  readonly macAppRoots: readonly string[]
  readonly excludedRoots: readonly string[]
  readonly signal: AbortSignal
}): Promise<ResolvedEditorTarget | null> {
  const { spec, entryPath, platform, trustedRoots, macAppRoots, excludedRoots, signal } = input
  const caseInsensitive = platform === 'win32'
  signal.throwIfAborted()

  if (isPathWithinAnyRoot(entryPath, excludedRoots, caseInsensitive)) return null
  if (!isPathWithinAnyRoot(entryPath, trustedRoots, caseInsensitive)) return null

  const canonicalTarget = await resolveExecutableFile(entryPath, platform)
  if (!canonicalTarget) return null
  if (isPathWithinAnyRoot(canonicalTarget, excludedRoots, caseInsensitive)) return null

  if (platform === 'darwin') {
    const enclosingBundle = extractEnclosingMacAppBundle(canonicalTarget)
    if (enclosingBundle) {
      const allowedBundleRoots = [...macAppRoots, '/opt/homebrew/Caskroom']
      if (!isPathWithinAnyRoot(enclosingBundle, allowedBundleRoots, false)) return null
      const bundleId = await readMacBundleIdentifier(enclosingBundle, signal)
      const expectedBundleIds = spec.macAppBundles.flatMap((bundle) => bundle.bundleIds)
      if (!bundleId || !expectedBundleIds.includes(bundleId)) return null
      return {
        kind: 'cli',
        executablePath: entryPath,
        canonicalTarget,
        identityProof: `macos-bundle:${bundleId}`,
        spec,
      }
    }
    if (!isPathWithinAnyRoot(canonicalTarget, trustedRoots, false)) return null
    return {
      kind: 'cli',
      executablePath: entryPath,
      canonicalTarget,
      identityProof: `darwin-trusted-path:${canonicalTarget}`,
      spec,
    }
  }

  if (!isPathWithinAnyRoot(canonicalTarget, trustedRoots, caseInsensitive)) return null
  const proofPrefix =
    platform === 'win32'
      ? 'win32-trusted-exe'
      : entryPath.startsWith('/snap/bin/')
        ? 'linux-snap'
        : 'linux-trusted-path'
  return {
    kind: 'cli',
    executablePath: entryPath,
    canonicalTarget,
    identityProof: `${proofPrefix}:${canonicalTarget}`,
    spec,
  }
}

async function probeMacBundle(input: {
  readonly spec: WhitelistedEditorSpec
  readonly bundle: MacAppBundleSpec
  readonly appRoot: string
  readonly excludedRoots: readonly string[]
  readonly signal: AbortSignal
}): Promise<ResolvedEditorTarget | null> {
  const { spec, bundle, appRoot, excludedRoots, signal } = input
  signal.throwIfAborted()
  const rawBundlePath = join(appRoot, bundle.appName)
  let canonicalBundlePath: string
  try {
    canonicalBundlePath = await realpath(rawBundlePath)
    const canonicalRoot = await realpath(appRoot)
    if (!isPathWithinRoot(canonicalBundlePath, canonicalRoot, false)) return null
    if (isPathWithinAnyRoot(canonicalBundlePath, excludedRoots, false)) return null
    const info = await lstat(canonicalBundlePath)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
  } catch {
    return null
  }

  const bundleId = await readMacBundleIdentifier(canonicalBundlePath, signal)
  if (!bundleId || !bundle.bundleIds.includes(bundleId)) return null

  for (const cliRel of bundle.cliRelativePaths) {
    signal.throwIfAborted()
    const cliPath = join(canonicalBundlePath, cliRel)
    // oxlint-disable-next-line no-await-in-loop -- Bounded bundle CLI list stops at first verified entry.
    const canonicalCli = await resolveExecutableFile(cliPath, 'darwin')
    if (canonicalCli && isPathWithinRoot(canonicalCli, canonicalBundlePath, false)) {
      return {
        kind: 'cli',
        executablePath: cliPath,
        canonicalTarget: canonicalCli,
        identityProof: `macos-bundle:${bundleId}`,
        spec,
      }
    }
  }

  return {
    kind: 'macos-open-app',
    appBundlePath: canonicalBundlePath,
    canonicalTarget: canonicalBundlePath,
    identityProof: `macos-bundle:${bundleId}`,
    spec,
  }
}

async function probeWindowsJetBrainsScans(input: {
  readonly spec: WhitelistedEditorSpec
  readonly env: NodeJS.ProcessEnv
  readonly trustedRoots: readonly string[]
  readonly excludedRoots: readonly string[]
  readonly signal: AbortSignal
}): Promise<ResolvedEditorTarget | null> {
  const { spec, env, trustedRoots, excludedRoots, signal } = input
  if (!spec.windowsJetBrainsScans?.length) return null
  for (const scan of spec.windowsJetBrainsScans) {
    signal.throwIfAborted()
    const base = env[scan.envBase]
    if (!base || !isAbsolutePathForPlatform(base, 'win32')) continue
    const parentDir = joinForPlatform(base, scan.parentRelPath, 'win32')
    let entries: string[]
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded JetBrains parent scan.
      entries = (await readdir(parentDir))
        .filter((name) => name.toLowerCase().startsWith(scan.dirPrefix.toLowerCase()))
        .toSorted((a, b) => b.localeCompare(a))
        .slice(0, MAX_JETBRAINS_SCAN_ENTRIES)
    } catch {
      continue
    }
    for (const dirName of entries) {
      signal.throwIfAborted()
      const candidate = joinForPlatform(
        joinForPlatform(parentDir, dirName, 'win32'),
        scan.exeRelPath,
        'win32',
      )
      // oxlint-disable-next-line no-await-in-loop -- Bounded JetBrains version candidates.
      const resolved = await verifyPathCandidate({
        spec,
        entryPath: candidate,
        platform: 'win32',
        trustedRoots,
        macAppRoots: [],
        excludedRoots,
        signal,
      })
      if (resolved) return resolved
    }
  }
  return null
}

export async function detectEditorSpec(
  spec: WhitelistedEditorSpec,
  options: DetectEditorOptions,
): Promise<ResolvedEditorTarget | null> {
  const { platform, env, homeDirectory, signal } = options
  const rawMacAppRoots = options.macAppRoots ?? defaultMacAppRoots(homeDirectory)
  const rawTrustedRoots =
    options.trustedInstallRoots ??
    defaultTrustedInstallRoots(platform, env, homeDirectory, rawMacAppRoots)
  const [trustedRoots, macAppRoots, excludedRoots] = await Promise.all([
    expandCanonicalRoots(rawTrustedRoots),
    platform === 'darwin' ? expandCanonicalRoots(rawMacAppRoots) : Promise.resolve([]),
    expandCanonicalRoots(options.excludedRoots ?? []),
  ])
  const pathDirs = boundedPathDirectories(env.PATH ?? env.Path, platform)

  if (platform === 'win32') {
    for (const exe of spec.windowsExecutables) {
      for (const dir of pathDirs) {
        signal.throwIfAborted()
        const candidate = joinForPlatform(dir, exe, 'win32')
        // oxlint-disable-next-line no-await-in-loop -- Fixed bounded PATH probe stops at first verified hit.
        const resolved = await verifyPathCandidate({
          spec,
          entryPath: candidate,
          platform: 'win32',
          trustedRoots,
          macAppRoots: [],
          excludedRoots,
          signal,
        })
        if (resolved) return resolved
      }
    }
    for (const install of spec.windowsInstallCandidates) {
      signal.throwIfAborted()
      const base = env[install.envBase]
      if (!base || !isAbsolutePathForPlatform(base, 'win32')) continue
      const candidate = joinForPlatform(base, install.relativePath, 'win32')
      // oxlint-disable-next-line no-await-in-loop -- Fixed bounded Windows install probe.
      const resolved = await verifyPathCandidate({
        spec,
        entryPath: candidate,
        platform: 'win32',
        trustedRoots,
        macAppRoots: [],
        excludedRoots,
        signal,
      })
      if (resolved) return resolved
    }
    return await probeWindowsJetBrainsScans({
      spec,
      env,
      trustedRoots,
      excludedRoots,
      signal,
    })
  }

  for (const command of spec.posixCommands) {
    for (const dir of pathDirs) {
      signal.throwIfAborted()
      const candidate = join(dir, command)
      // oxlint-disable-next-line no-await-in-loop -- Fixed bounded PATH probe stops at first verified hit.
      const resolved = await verifyPathCandidate({
        spec,
        entryPath: candidate,
        platform,
        trustedRoots,
        macAppRoots,
        excludedRoots,
        signal,
      })
      if (resolved) return resolved
    }
  }

  if (platform === 'darwin') {
    for (const bundle of spec.macAppBundles) {
      for (const appRoot of rawMacAppRoots) {
        signal.throwIfAborted()
        // oxlint-disable-next-line no-await-in-loop -- Fixed bounded macOS /Applications probe.
        const resolved = await probeMacBundle({
          spec,
          bundle,
          appRoot,
          excludedRoots,
          signal,
        })
        if (resolved) return resolved
      }
    }
  }

  return null
}

async function verifyCachedResolvedTarget(
  resolved: ResolvedEditorTarget,
  options: DetectEditorOptions,
): Promise<boolean> {
  const { platform, env, homeDirectory, signal } = options
  const caseInsensitive = platform === 'win32'
  const rawMacAppRoots = options.macAppRoots ?? defaultMacAppRoots(homeDirectory)
  const rawTrustedRoots =
    options.trustedInstallRoots ??
    defaultTrustedInstallRoots(platform, env, homeDirectory, rawMacAppRoots)
  const [trustedRoots, macAppRoots, excludedRoots] = await Promise.all([
    expandCanonicalRoots(rawTrustedRoots),
    platform === 'darwin' ? expandCanonicalRoots(rawMacAppRoots) : Promise.resolve([]),
    expandCanonicalRoots(options.excludedRoots ?? []),
  ])

  if (resolved.kind === 'macos-open-app') {
    if (platform !== 'darwin') return false
    if (isPathWithinAnyRoot(resolved.appBundlePath, excludedRoots, false)) return false
    try {
      const canonical = await realpath(resolved.appBundlePath)
      if (canonical !== resolved.canonicalTarget) return false
      if (isPathWithinAnyRoot(canonical, excludedRoots, false)) return false
      const info = await lstat(canonical)
      if (!info.isDirectory() || info.isSymbolicLink()) return false
      const bundleId = await readMacBundleIdentifier(canonical, signal)
      const expected = resolved.spec.macAppBundles.flatMap((bundle) => bundle.bundleIds)
      return Boolean(bundleId && expected.includes(bundleId))
    } catch {
      return false
    }
  }

  const rechecked = await verifyPathCandidate({
    spec: resolved.spec,
    entryPath: resolved.executablePath,
    platform,
    trustedRoots,
    macAppRoots,
    excludedRoots,
    signal,
  })
  return Boolean(
    rechecked &&
    rechecked.kind === 'cli' &&
    normalizePathForCompare(rechecked.canonicalTarget, caseInsensitive) ===
      normalizePathForCompare(resolved.canonicalTarget, caseInsensitive),
  )
}

export interface EditorSpawnOptions {
  readonly mode: EditorSpawnMode
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

export type ExternalEditorSpawner = (
  executable: string,
  args: readonly string[],
  mode: EditorSpawnMode,
  spawnOptions?: EditorSpawnOptions,
) => Promise<void>

export interface ExternalEditorShell {
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
}

function sanitizeSpawnEnv(
  env: NodeJS.ProcessEnv,
  excludedRoots: readonly string[],
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const caseInsensitive = platform === 'win32'
  const pathKey =
    platform === 'win32' && env.Path !== undefined && env.PATH === undefined ? 'Path' : 'PATH'
  const rawPath = env[pathKey]
  if (!rawPath) return { ...env }
  const splitChar = platform === 'win32' && rawPath.includes(';') ? ';' : delimiter
  const filtered = rawPath
    .split(splitChar)
    .filter((entry) => {
      const trimmed = entry.trim()
      if (!trimmed || !isAbsolutePathForPlatform(trimmed, platform)) return false
      return !isPathWithinAnyRoot(trimmed, excludedRoots, caseInsensitive)
    })
    .join(splitChar)
  return { ...env, [pathKey]: filtered }
}

function defaultSpawnEditorProcess(
  executable: string,
  args: readonly string[],
  mode: EditorSpawnMode,
  spawnOptions?: EditorSpawnOptions,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let child: ChildProcess
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve()
    }
    try {
      child = spawn(executable, [...args], {
        shell: false,
        detached: mode === 'detached-gui',
        stdio: 'ignore',
        windowsHide: true,
        ...(spawnOptions ? { cwd: spawnOptions.cwd, env: spawnOptions.env } : {}),
      })
    } catch {
      finish(new ExternalEditorError('INTERNAL', 'Could not launch external editor.'))
      return
    }
    child.once('error', () => {
      finish(
        new ExternalEditorError('RUNTIME_UNAVAILABLE', 'External editor could not be started.'),
      )
    })
    if (mode === 'short-lived-helper') {
      child.once('close', (code, signal) => {
        if (code === 0 && signal === null) {
          finish()
          return
        }
        finish(
          new ExternalEditorError('RUNTIME_UNAVAILABLE', 'External editor could not be opened.'),
        )
      })
      return
    }
    child.once('spawn', () => {
      try {
        child.unref()
      } catch {
        // Best-effort unref after spawn confirmation.
      }
      finish()
    })
  })
}

async function withBoundedRpcTimeout<T>(
  promise: Promise<RpcResult<T>>,
  timeoutMs: number,
): Promise<RpcResult<T> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function mapUnknownEditorError(error: unknown): AppError {
  if (error instanceof ExternalEditorError) {
    return { code: error.code, message: error.message }
  }
  return { code: 'INTERNAL', message: 'Could not open target in external editor.' }
}

export interface ExternalEditorLauncher {
  list(input?: ExternalEditorListInput): Promise<RpcResult<ExternalEditorListResult>>
  open(
    input: ExternalEditorOpenInput,
    confirmTrust: () => void,
  ): Promise<RpcResult<ExternalEditorOpenResult>>
  dispose(): void
}

export interface ExternalEditorLauncherOptions {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly homeDirectory?: string
  readonly macAppRoots?: readonly string[]
  readonly trustedInstallRoots?: readonly string[]
  readonly now?: () => number
  readonly detectSpec?: typeof detectEditorSpec
  readonly spawnDetached?: ExternalEditorSpawner
  readonly nativeShell?: ExternalEditorShell
  readonly launchSlot?: NativeLaunchSlot
}

interface ActivePhysicalDetect {
  readonly generation: number
  readonly excludedKey: string
  readonly controller: AbortController
  readonly promise: Promise<Map<PersistableExternalEditorId, ResolvedEditorTarget>>
  timedOut: boolean
}

class MainExternalEditorLauncher implements ExternalEditorLauncher {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly homeDirectory: string
  private readonly macAppRoots: readonly string[] | undefined
  private readonly trustedInstallRoots: readonly string[] | undefined
  private readonly now: () => number
  private readonly detectSpec: typeof detectEditorSpec
  private readonly spawnProcess: ExternalEditorSpawner
  private readonly nativeShell: ExternalEditorShell
  private readonly launchSlot: NativeLaunchSlot
  private readonly customDetectSpecProvided: boolean

  private cache:
    | {
        readonly resolvedById: Map<PersistableExternalEditorId, ResolvedEditorTarget>
        readonly expiresAt: number
      }
    | undefined
  private detectGeneration = 0
  private activePhysicalDetect: ActivePhysicalDetect | undefined
  private readonly waitingDetectCancels = new Set<() => void>()
  private disposed = false

  constructor(
    private readonly utilityClient: Pick<
      UtilityProcessClient,
      'resolveExternalEditorRoot' | 'getPreferredEditor' | 'setPreferredEditor'
    >,
    options: ExternalEditorLauncherOptions = {},
  ) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.homeDirectory = options.homeDirectory ?? homedir()
    this.macAppRoots = options.macAppRoots
    this.trustedInstallRoots = options.trustedInstallRoots
    this.now = options.now ?? (() => Date.now())
    this.customDetectSpecProvided = options.detectSpec !== undefined
    this.detectSpec = options.detectSpec ?? detectEditorSpec
    this.spawnProcess = options.spawnDetached ?? defaultSpawnEditorProcess
    this.nativeShell = options.nativeShell ?? shell
    this.launchSlot = options.launchSlot ?? new NativeLaunchSlot()
  }

  async list(rawInput?: ExternalEditorListInput): Promise<RpcResult<ExternalEditorListResult>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
      }
    }
    const parsed = externalEditorListInputSchema.safeParse(rawInput === undefined ? {} : rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid editor list request.' },
      }
    }
    try {
      const [resolvedMap, preferredResult] = await Promise.all([
        this.detectInstalled(Boolean(parsed.data.refresh)),
        this.utilityClient.getPreferredEditor
          ? withBoundedRpcTimeout(
              this.utilityClient.getPreferredEditor(),
              EDITOR_PREFERENCE_RPC_TIMEOUT_MS,
            )
          : Promise.resolve(null),
      ])
      if (this.disposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
        }
      }
      const preferenceStatus = preferredResult?.ok ? 'known' : 'unknown'
      const preferredEditor = preferredResult?.ok ? preferredResult.value : null
      const editors: ExternalEditorEntry[] = [
        ...WHITELISTED_EDITOR_SPECS.map((spec) => ({
          id: spec.id,
          name: spec.name,
          available: resolvedMap.has(spec.id),
        })),
        {
          id: 'file-manager',
          name:
            this.platform === 'darwin'
              ? 'Finder'
              : this.platform === 'win32'
                ? 'Explorer'
                : 'Files',
          available: true,
        },
      ]
      return {
        ok: true,
        value: {
          editors,
          preferredEditor,
          preferenceStatus,
          platform: this.platform,
        },
      }
    } catch (error) {
      if (error instanceof ExternalEditorError) {
        return { ok: false, error: { code: error.code, message: error.message } }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not inspect installed editors.' },
      }
    }
  }

  async open(
    rawInput: ExternalEditorOpenInput,
    confirmTrust: () => void,
  ): Promise<RpcResult<ExternalEditorOpenResult>> {
    if (this.disposed || this.launchSlot.isDisposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
      }
    }
    const parsed = externalEditorOpenInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid external editor launch request.' },
      }
    }
    if (!this.utilityClient.resolveExternalEditorRoot) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Workspace root resolution is unavailable.',
        },
      }
    }
    if (!this.launchSlot.tryAcquire()) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'An external editor or folder is already opening. Try again shortly.',
        },
      }
    }

    let handedOffToNative = false
    try {
      // 1. Detect editor BEFORE resolving & validating the target file to keep the verification window tight.
      let resolvedEditor: ResolvedEditorTarget | undefined
      if (parsed.data.editorId !== 'file-manager') {
        let resolvedMap = await this.detectInstalled(false)
        resolvedEditor = resolvedMap.get(parsed.data.editorId)
        if (!resolvedEditor) {
          resolvedMap = await this.detectInstalled(true)
          resolvedEditor = resolvedMap.get(parsed.data.editorId)
        }
        if (!resolvedEditor) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'The selected external editor is not installed.',
            },
          }
        }
      }

      if (this.disposed || this.launchSlot.isDisposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
        }
      }

      // 2. Resolve authoritative Project / Session / Worktree root from Utility.
      const resolveRootInput = {
        projectId: parsed.data.projectId,
        ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
        ...(parsed.data.worktreeId ? { worktreeId: parsed.data.worktreeId } : {}),
      }
      let rootResult = await this.utilityClient.resolveExternalEditorRoot(resolveRootInput)
      if (!rootResult.ok) return rootResult

      if (this.disposed || this.launchSlot.isDisposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
        }
      }

      // 3. Re-verify cached editor identity on disk and exclude both project and effective worktree roots.
      let excludedWorkspaceRoots = [
        rootResult.value.directoryPath,
        ...(rootResult.value.projectDirectoryPath !== rootResult.value.directoryPath
          ? [rootResult.value.projectDirectoryPath]
          : []),
      ]
      if (resolvedEditor && parsed.data.editorId !== 'file-manager') {
        const verified = await this.reverifyEditorForWorkspace(
          resolvedEditor,
          excludedWorkspaceRoots,
        )
        if (!verified) {
          this.cache = undefined
          const refreshed = await this.detectInstalled(true, excludedWorkspaceRoots)
          const candidate = refreshed.get(parsed.data.editorId)
          if (
            !candidate ||
            !(await this.reverifyEditorForWorkspace(candidate, excludedWorkspaceRoots))
          ) {
            return {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'The selected external editor is not installed.',
              },
            }
          }
          resolvedEditor = candidate
        }
        // Re-confirm binding after async editor verification so a concurrent worktree switch fails closed.
        const latestRoot = await this.utilityClient.resolveExternalEditorRoot(resolveRootInput)
        if (!latestRoot.ok) return latestRoot
        if (
          latestRoot.value.directoryPath !== rootResult.value.directoryPath ||
          latestRoot.value.projectDirectoryPath !== rootResult.value.projectDirectoryPath ||
          latestRoot.value.worktreeId !== rootResult.value.worktreeId
        ) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'Workspace binding changed while opening external editor.',
            },
          }
        }
        rootResult = latestRoot
        excludedWorkspaceRoots = [
          rootResult.value.directoryPath,
          ...(rootResult.value.projectDirectoryPath !== rootResult.value.directoryPath
            ? [rootResult.value.projectDirectoryPath]
            : []),
        ]
      }

      if (this.disposed || this.launchSlot.isDisposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
        }
      }

      // 4. Final workspace-root + file containment & lstat identity verification right before commit.
      // Note: Third-party IDEs and Electron shell APIs only accept path strings, not file descriptors;
      // verifying immediately before the synchronous trust+launch handoff eliminates async TOCTOU in Main.
      const targetPath = await resolveSafeTargetPath({
        canonicalRoot: rootResult.value.directoryPath,
        targetKind: parsed.data.targetKind,
        relativePath: parsed.data.relativePath,
      })

      if (parsed.data.editorId === 'file-manager') {
        if (this.disposed || this.launchSlot.isDisposed) {
          return {
            ok: false,
            error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
          }
        }
        confirmTrust()
        if (parsed.data.targetKind === 'directory') {
          handedOffToNative = true
          const openResult = await this.launchSlot.runBounded(
            NATIVE_DIRECTORY_LAUNCH_TIMEOUT_MS,
            () =>
              this.nativeShell.openPath(`${targetPath}${sep}`).then(
                (openError): RpcResult<true> =>
                  openError
                    ? {
                        ok: false,
                        error: {
                          code: 'INTERNAL',
                          message: 'Could not open folder in file manager.',
                        },
                      }
                    : { ok: true, value: true },
                (): RpcResult<true> => ({
                  ok: false,
                  error: { code: 'INTERNAL', message: 'Could not open folder in file manager.' },
                }),
              ),
            () => ({
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Opening the project folder timed out.',
              },
            }),
          )
          if (!openResult.ok) return openResult
        } else {
          this.nativeShell.showItemInFolder(targetPath)
          this.launchSlot.releaseBeforeLaunch()
          handedOffToNative = true
        }
        const receipt = await this.resolvePreferenceReceipt('file-manager', false)
        return {
          ok: true,
          value: {
            opened: true,
            editorId: 'file-manager',
            preferredEditor: receipt.preferredEditor,
            preferenceStatus: receipt.preferenceStatus,
          },
        }
      }

      if (!resolvedEditor) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'The selected external editor is not installed.',
          },
        }
      }

      const launchPlan = buildEditorLaunchArgs({
        resolved: resolvedEditor,
        targetPath,
        targetKind: parsed.data.targetKind,
        line: parsed.data.line,
        column: parsed.data.column,
      })

      // 5. Synchronous commit boundary: verify active lifecycle, confirm frame trust, launch natively.
      if (this.disposed || this.launchSlot.isDisposed) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Editor launcher is shutting down.' },
        }
      }
      confirmTrust()
      handedOffToNative = true
      const launchOptions: EditorSpawnOptions = {
        mode: launchPlan.spawnMode,
        cwd: this.homeDirectory,
        env: sanitizeSpawnEnv(this.env, excludedWorkspaceRoots, this.platform),
      }
      const launchResult = await this.launchSlot.runBounded(
        NATIVE_DIRECTORY_LAUNCH_TIMEOUT_MS,
        () =>
          this.spawnProcess(
            launchPlan.executable,
            launchPlan.args,
            launchPlan.spawnMode,
            launchOptions,
          ).then(
            (): RpcResult<true> => ({ ok: true, value: true }),
            (error): RpcResult<true> => ({ ok: false, error: mapUnknownEditorError(error) }),
          ),
        () => ({
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'External editor launch timed out.' },
        }),
      )
      if (!launchResult.ok) return launchResult

      // 6. Persist preference ONLY after native launch succeeded, reporting verified SQLite truth.
      const receipt = await this.resolvePreferenceReceipt(
        parsed.data.editorId,
        parsed.data.persistPreference !== false,
      )
      return {
        ok: true,
        value: {
          opened: true,
          editorId: parsed.data.editorId,
          preferredEditor: receipt.preferredEditor,
          preferenceStatus: receipt.preferenceStatus,
          ...(launchPlan.locationDegraded ? { locationDegraded: true } : {}),
        },
      }
    } catch (error) {
      return { ok: false, error: mapUnknownEditorError(error) }
    } finally {
      if (!handedOffToNative) {
        this.launchSlot.releaseBeforeLaunch()
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.detectGeneration += 1
    this.activePhysicalDetect?.controller.abort()
    this.cache = undefined
    const cancels = [...this.waitingDetectCancels]
    this.waitingDetectCancels.clear()
    for (const cancel of cancels) cancel()
    this.launchSlot.dispose()
  }

  private async reverifyEditorForWorkspace(
    resolved: ResolvedEditorTarget,
    workspaceRoots: readonly string[],
  ): Promise<boolean> {
    const caseInsensitive = this.platform === 'win32'
    const entryPath = resolved.kind === 'cli' ? resolved.executablePath : resolved.appBundlePath
    if (
      isPathWithinAnyRoot(entryPath, workspaceRoots, caseInsensitive) ||
      isPathWithinAnyRoot(resolved.canonicalTarget, workspaceRoots, caseInsensitive)
    ) {
      return false
    }
    if (this.customDetectSpecProvided) {
      return true
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), EDITOR_DETECT_TIMEOUT_MS)
    timer.unref?.()
    try {
      return await verifyCachedResolvedTarget(resolved, {
        platform: this.platform,
        env: this.env,
        homeDirectory: this.homeDirectory,
        signal: controller.signal,
        ...(this.macAppRoots ? { macAppRoots: this.macAppRoots } : {}),
        ...(this.trustedInstallRoots ? { trustedInstallRoots: this.trustedInstallRoots } : {}),
        excludedRoots: workspaceRoots,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private async resolvePreferenceReceipt(
    editorId: ExternalEditorOpenInput['editorId'],
    shouldPersist: boolean,
  ): Promise<{
    readonly preferredEditor: PersistableExternalEditorId | null
    readonly preferenceStatus: 'persisted' | 'unchanged' | 'unknown'
  }> {
    if (editorId !== 'file-manager' && shouldPersist && this.utilityClient.setPreferredEditor) {
      const persisted = await withBoundedRpcTimeout(
        this.utilityClient.setPreferredEditor({ editorId }),
        EDITOR_PREFERENCE_RPC_TIMEOUT_MS,
      )
      if (persisted?.ok) {
        return { preferredEditor: persisted.value, preferenceStatus: 'persisted' }
      }
      if (this.utilityClient.getPreferredEditor) {
        const readBack = await withBoundedRpcTimeout(
          this.utilityClient.getPreferredEditor(),
          EDITOR_PREFERENCE_RPC_TIMEOUT_MS,
        )
        if (readBack?.ok) {
          return {
            preferredEditor: readBack.value,
            preferenceStatus: readBack.value === editorId ? 'persisted' : 'unchanged',
          }
        }
      }
      return { preferredEditor: null, preferenceStatus: 'unknown' }
    }

    if (this.utilityClient.getPreferredEditor) {
      const current = await withBoundedRpcTimeout(
        this.utilityClient.getPreferredEditor(),
        EDITOR_PREFERENCE_RPC_TIMEOUT_MS,
      )
      if (current?.ok) {
        return { preferredEditor: current.value, preferenceStatus: 'unchanged' }
      }
      return { preferredEditor: null, preferenceStatus: 'unknown' }
    }
    return { preferredEditor: null, preferenceStatus: 'unknown' }
  }

  private async detectInstalled(
    refresh: boolean,
    excludedRoots?: readonly string[],
  ): Promise<Map<PersistableExternalEditorId, ResolvedEditorTarget>> {
    if (this.disposed) {
      throw new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor launcher is shutting down.')
    }
    const deadlineAt = this.now() + EDITOR_DETECT_TIMEOUT_MS
    const remainingBudgetMs = (): number => Math.max(0, deadlineAt - this.now())
    const excludedKey = excludedRoots?.length ? [...excludedRoots].toSorted().join('\0') : ''

    const useCache = !refresh && !excludedKey
    if (useCache && this.cache && this.cache.expiresAt > this.now()) {
      return this.cache.resolvedById
    }
    if (refresh) {
      this.cache = undefined
    }

    let flight = this.activePhysicalDetect
    if (flight && (flight.timedOut || flight.excludedKey !== excludedKey)) {
      const remaining = remainingBudgetMs()
      if (remaining <= 0) {
        throw new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor detection timed out.')
      }
      await this.awaitPhysicalDrain(flight.promise, remaining)
      if (this.disposed) {
        throw new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor launcher is shutting down.')
      }
      flight = this.activePhysicalDetect
    }

    if (!flight) {
      flight = this.startPhysicalDetect(excludedRoots, excludedKey)
    }

    const remaining = remainingBudgetMs()
    if (remaining <= 0) {
      flight.timedOut = true
      flight.controller.abort()
      throw new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor detection timed out.')
    }
    return await this.raceFlightWithDeadline(flight, remaining)
  }

  private startPhysicalDetect(
    excludedRoots: readonly string[] | undefined,
    excludedKey: string,
  ): ActivePhysicalDetect {
    const generation = ++this.detectGeneration
    const controller = new AbortController()
    let incomplete = false
    const active: {
      readonly generation: number
      readonly excludedKey: string
      readonly controller: AbortController
      promise: Promise<Map<PersistableExternalEditorId, ResolvedEditorTarget>>
      timedOut: boolean
    } = {
      generation,
      excludedKey,
      controller,
      timedOut: false,
      promise: Promise.resolve(new Map()),
    }

    active.promise = Promise.all(
      WHITELISTED_EDITOR_SPECS.map(async (spec) => {
        try {
          const resolved = await this.detectSpec(spec, {
            platform: this.platform,
            env: this.env,
            homeDirectory: this.homeDirectory,
            signal: controller.signal,
            ...(this.macAppRoots ? { macAppRoots: this.macAppRoots } : {}),
            ...(this.trustedInstallRoots ? { trustedInstallRoots: this.trustedInstallRoots } : {}),
            ...(excludedRoots?.length ? { excludedRoots } : {}),
          })
          return [spec.id, resolved] as const
        } catch {
          if (controller.signal.aborted || active.timedOut) {
            incomplete = true
          }
          return [spec.id, null] as const
        }
      }),
    )
      .then((entries) => {
        const map = new Map<PersistableExternalEditorId, ResolvedEditorTarget>()
        for (const [id, resolved] of entries) {
          if (resolved) map.set(id, resolved)
        }
        const canCache =
          !this.disposed &&
          !active.timedOut &&
          !controller.signal.aborted &&
          !incomplete &&
          generation === this.detectGeneration &&
          !excludedRoots?.length
        if (canCache) {
          this.cache = {
            resolvedById: map,
            expiresAt: this.now() + EDITOR_DETECT_CACHE_TTL_MS,
          }
        }
        return map
      })
      .finally(() => {
        if (this.activePhysicalDetect === active) {
          this.activePhysicalDetect = undefined
        }
      })

    this.activePhysicalDetect = active
    return active
  }

  private async raceFlightWithDeadline(
    flight: ActivePhysicalDetect,
    timeoutMs: number,
  ): Promise<Map<PersistableExternalEditorId, ResolvedEditorTarget>> {
    const result = await this.racePendingWithDeadline(flight.promise, timeoutMs, () => {
      flight.timedOut = true
      flight.controller.abort()
    })
    if (this.disposed) {
      throw new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor launcher is shutting down.')
    }
    if (flight.timedOut || flight.controller.signal.aborted) {
      throw new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor detection timed out.')
    }
    return result
  }

  private async awaitPhysicalDrain(pending: Promise<unknown>, timeoutMs: number): Promise<void> {
    await this.racePendingWithDeadline(
      pending.then(
        () => undefined,
        () => undefined,
      ),
      timeoutMs,
    )
  }

  private racePendingWithDeadline<T>(
    pending: Promise<T>,
    timeoutMs: number,
    onTimeout?: () => void,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onDispose: (() => void) | undefined
    const deadlinePromise = new Promise<never>((_resolve, reject) => {
      onDispose = () => {
        reject(new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor launcher is shutting down.'))
      }
      this.waitingDetectCancels.add(onDispose)
      timer = setTimeout(() => {
        onTimeout?.()
        reject(new ExternalEditorError('RUNTIME_UNAVAILABLE', 'Editor detection timed out.'))
      }, timeoutMs)
      timer.unref?.()
    })
    return Promise.race([pending, deadlinePromise]).finally(() => {
      if (timer) clearTimeout(timer)
      if (onDispose) this.waitingDetectCancels.delete(onDispose)
    })
  }
}

export function createExternalEditorLauncher(
  utilityClient: Pick<
    UtilityProcessClient,
    'resolveExternalEditorRoot' | 'getPreferredEditor' | 'setPreferredEditor'
  >,
  options?: ExternalEditorLauncherOptions,
): ExternalEditorLauncher {
  return new MainExternalEditorLauncher(utilityClient, options)
}
