import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import type { ProjectCatalogRepository, ProjectScriptsRepository } from '@pact/persistence'

import {
  MAX_PACKAGE_JSON_PREVIEW_SCRIPTS,
  MAX_PROJECT_SCRIPT_COMMAND_CHARS,
  projectScriptSaveInputSchema,
  type PackageJsonScriptPreview,
  type ProjectScript,
  type ProjectScriptDeleteInput,
  type ProjectScriptDeleteResult,
  type ProjectScriptIcon,
  type ProjectScriptPackageJsonPreviewInput,
  type ProjectScriptPackageJsonPreviewResult,
  type ProjectScriptReorderInput,
  type ProjectScriptRunInput,
  type ProjectScriptRunResult,
  type ProjectScriptSaveInput,
  type ProjectScriptsListInput,
  type ProjectScriptsListResult,
  type RpcResult,
} from '@pact/contracts'
import { ProjectScriptsLimitError, ProjectScriptsNotFoundError } from '@pact/persistence'

import type { RunScriptCommandInput, RunScriptCommandResult } from './terminal-manager'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'

export const MAX_PACKAGE_JSON_PREVIEW_BYTES = 256 * 1024

// Strict allowlist applied to untrimmed raw package.json script keys:
// rejects leading/trailing whitespace, leading '-' (CLI options like --help),
// leading '@' (PowerShell splatting like @args), and any shell metacharacters.
const SAFE_PACKAGE_SCRIPT_KEY_RE = /^[A-Za-z0-9_.:/][A-Za-z0-9_.:/@-]*$/u

export interface ProjectScriptsTerminalPort {
  runScriptCommand(input: RunScriptCommandInput): Promise<RpcResult<RunScriptCommandResult>>
}

export interface ProjectScriptsServiceOptions {
  readonly projectCatalog: ProjectCatalogRepository
  readonly scripts: ProjectScriptsRepository
  readonly terminals: ProjectScriptsTerminalPort
  readonly isClosing?: () => boolean
}

function sameFileIdentity(
  a: { readonly dev: bigint; readonly ino: bigint },
  b: { readonly dev: bigint; readonly ino: bigint },
): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function suggestScriptIcon(name: string, rawScriptValue: string): ProjectScriptIcon {
  const haystack = `${name} ${rawScriptValue}`
  if (/\b(test|spec|vitest|jest|e2e|playwright|cypress)\b/iu.test(haystack)) return 'test'
  if (/\b(lint|format|fmt|typecheck|check|tsc|oxlint|eslint|prettier)\b/iu.test(haystack)) {
    return 'lint'
  }
  if (/\b(build|compile|bundle|package|dist|release)\b/iu.test(haystack)) return 'build'
  if (/\b(debug|inspect|trace|profile)\b/iu.test(haystack)) return 'debug'
  if (/\b(setup|init|migrate|install|prepare|config|clean)\b|^db:/iu.test(haystack)) {
    return 'configure'
  }
  return 'play'
}

async function fileExistsInsideRoot(rootPath: string, fileName: string): Promise<boolean> {
  const candidate = join(rootPath, fileName)
  try {
    const info = await lstat(candidate)
    if (info.isSymbolicLink()) {
      const resolved = await realpath(candidate)
      if (!isPathInsideRoot(resolved, rootPath)) return false
      const targetInfo = await lstat(resolved)
      return targetInfo.isFile() && !targetInfo.isSymbolicLink()
    }
    return info.isFile()
  } catch {
    return false
  }
}

async function detectPackageManager(
  canonicalProjectRoot: string,
  packageManagerField: unknown,
): Promise<'pnpm' | 'yarn' | 'bun' | 'npm'> {
  if (await fileExistsInsideRoot(canonicalProjectRoot, 'pnpm-lock.yaml')) return 'pnpm'
  if (await fileExistsInsideRoot(canonicalProjectRoot, 'yarn.lock')) return 'yarn'
  if (
    (await fileExistsInsideRoot(canonicalProjectRoot, 'bun.lock')) ||
    (await fileExistsInsideRoot(canonicalProjectRoot, 'bun.lockb'))
  ) {
    return 'bun'
  }
  if (typeof packageManagerField === 'string') {
    const lower = packageManagerField.trim().toLowerCase()
    if (lower.startsWith('pnpm@') || lower === 'pnpm') return 'pnpm'
    if (lower.startsWith('yarn@') || lower === 'yarn') return 'yarn'
    if (lower.startsWith('bun@') || lower === 'bun') return 'bun'
  }
  return 'npm'
}

/**
 * Verifies every intermediate directory component under `canonicalProjectRoot` is a real
 * non-symlink directory and the leaf is a real non-symlink regular file, returning the
 * pinned path and leaf `(dev, ino)` identity for non-blocking fd verification.
 */
async function resolveVerifiedInRootRegularFile(
  canonicalProjectRoot: string,
  resolvedTargetPath: string,
): Promise<
  | {
      readonly ok: true
      readonly filePath: string
      readonly leafStat: { dev: bigint; ino: bigint }
    }
  | { readonly ok: false; readonly message: string }
> {
  if (!isPathInsideRoot(resolvedTargetPath, canonicalProjectRoot)) {
    return {
      ok: false,
      message: 'package.json symlink resolves outside the project directory.',
    }
  }
  const rel = relative(canonicalProjectRoot, resolvedTargetPath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, message: 'package.json resolves outside the project directory.' }
  }
  const segments = rel.split(sep).filter(Boolean)
  if (segments.length === 0) {
    return { ok: false, message: 'package.json must be a regular file.' }
  }
  let currentPath = canonicalProjectRoot
  for (let i = 0; i < segments.length - 1; i += 1) {
    currentPath = join(currentPath, segments[i]!)
    // oxlint-disable-next-line no-await-in-loop -- Sequential path-component symlink verification.
    const dirInfo = await lstat(currentPath, { bigint: true })
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return {
        ok: false,
        message: 'package.json target traverses a linked or non-directory ancestor.',
      }
    }
  }
  const finalPath = join(currentPath, segments[segments.length - 1]!)
  const leafInfo = await lstat(finalPath, { bigint: true })
  if (leafInfo.isSymbolicLink() || !leafInfo.isFile()) {
    return { ok: false, message: 'package.json must be a regular file.' }
  }
  return { ok: true, filePath: finalPath, leafStat: leafInfo }
}

/**
 * Utility-process owner for Project Quick Scripts CRUD, strictly read-only `package.json`
 * preview (zero auto-execution, zero DB writes), and explicit user-triggered script runs via
 * `TerminalManager.runScriptCommand`.
 */
export class ProjectScriptsService {
  constructor(private readonly options: ProjectScriptsServiceOptions) {}

  private requireActiveProject(projectId: string) {
    const project = this.options.projectCatalog.find(projectId)
    if (!project || project.archivedAt) {
      return undefined
    }
    return project
  }

  list(input: ProjectScriptsListInput): RpcResult<ProjectScriptsListResult> {
    if (!this.requireActiveProject(input.projectId)) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Select an active Project first.' },
      }
    }
    return {
      ok: true,
      value: {
        projectId: input.projectId,
        scripts: this.options.scripts.list(input.projectId),
      },
    }
  }

  save(input: ProjectScriptSaveInput): RpcResult<ProjectScript> {
    if (!this.requireActiveProject(input.projectId)) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Select an active Project first.' },
      }
    }
    const parsed = projectScriptSaveInputSchema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: parsed.error.issues[0]?.message ?? 'Invalid project script input.',
        },
      }
    }
    try {
      return { ok: true, value: this.options.scripts.save(parsed.data) }
    } catch (error) {
      if (error instanceof ProjectScriptsLimitError) {
        return { ok: false, error: { code: 'VALIDATION', message: error.message } }
      }
      if (error instanceof ProjectScriptsNotFoundError) {
        return { ok: false, error: { code: 'CONTEXT_UNAVAILABLE', message: error.message } }
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: error instanceof Error ? error.message : 'Failed to save project script.',
        },
      }
    }
  }

  delete(input: ProjectScriptDeleteInput): RpcResult<ProjectScriptDeleteResult> {
    if (!this.requireActiveProject(input.projectId)) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Select an active Project first.' },
      }
    }
    return {
      ok: true,
      value: this.options.scripts.delete(input),
    }
  }

  reorder(input: ProjectScriptReorderInput): RpcResult<ProjectScriptsListResult> {
    if (!this.requireActiveProject(input.projectId)) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Select an active Project first.' },
      }
    }
    return {
      ok: true,
      value: {
        projectId: input.projectId,
        scripts: this.options.scripts.reorder(input),
      },
    }
  }

  /**
   * Read-only preview of scripts declared in `<projectRoot>/package.json`.
   * Rejects special files (FIFOs/sockets/directories) before opening, verifies root & ancestor
   * containment, opens with `O_NONBLOCK | O_NOFOLLOW`, validates `(dev, ino)` identity on the open
   * descriptor, and caps reads at 256 KiB. Performs ZERO writes and ZERO command execution.
   */
  async previewPackageJson(
    input: ProjectScriptPackageJsonPreviewInput,
  ): Promise<RpcResult<ProjectScriptPackageJsonPreviewResult>> {
    const project = this.requireActiveProject(input.projectId)
    if (!project) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Select an active Project first.' },
      }
    }

    let canonicalProjectRoot: string
    let rootIdentity: { dev: bigint; ino: bigint }
    try {
      canonicalProjectRoot = await realpath(project.directoryPath)
      const rootStat = await stat(canonicalProjectRoot, { bigint: true })
      if (!rootStat.isDirectory() || canonicalProjectRoot !== project.directoryPath) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Project directory is invalid or changed since registration.',
          },
        }
      }
      rootIdentity = { dev: rootStat.dev, ino: rootStat.ino }
    } catch {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Project directory is unavailable.' },
      }
    }

    const packageJsonPath = join(canonicalProjectRoot, 'package.json')
    let initialEntryStat: Awaited<ReturnType<typeof lstat>> & { dev: bigint; ino: bigint }
    try {
      initialEntryStat = await lstat(packageJsonPath, { bigint: true })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        const packageManager = await detectPackageManager(canonicalProjectRoot, undefined)
        return {
          ok: true,
          value: {
            projectId: input.projectId,
            found: false,
            packageManager,
            scripts: [],
          },
        }
      }
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Could not inspect package.json.' },
      }
    }

    // Reject FIFOs, sockets, devices, or directories BEFORE calling open().
    if (!initialEntryStat.isFile() && !initialEntryStat.isSymbolicLink()) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'package.json must be a regular file.' },
      }
    }

    let openTargetPath = packageJsonPath
    let expectedLeafIdentity: { dev: bigint; ino: bigint } = initialEntryStat
    if (initialEntryStat.isSymbolicLink()) {
      let canonicalTarget: string
      try {
        canonicalTarget = await realpath(packageJsonPath)
      } catch {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'package.json target could not be resolved.' },
        }
      }
      try {
        const verified = await resolveVerifiedInRootRegularFile(
          canonicalProjectRoot,
          canonicalTarget,
        )
        if (!verified.ok) {
          return { ok: false, error: { code: 'VALIDATION', message: verified.message } }
        }
        openTargetPath = verified.filePath
        expectedLeafIdentity = verified.leafStat
      } catch {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'package.json target could not be verified.' },
        }
      }
    }

    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
    const nonBlock = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0
    let rawText: string
    try {
      const handle = await open(openTargetPath, fsConstants.O_RDONLY | nonBlock | noFollow)
      try {
        const fdStat = await handle.stat({ bigint: true })
        const liveRootStat = await stat(canonicalProjectRoot, { bigint: true })
        if (
          !fdStat.isFile() ||
          !sameFileIdentity(fdStat, expectedLeafIdentity) ||
          !sameFileIdentity(liveRootStat, rootIdentity)
        ) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'package.json identity changed during inspection.',
            },
          }
        }
        if (fdStat.size > BigInt(MAX_PACKAGE_JSON_PREVIEW_BYTES)) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'package.json exceeds the 256 KiB preview limit.',
            },
          }
        }
        const buf = Buffer.allocUnsafe(MAX_PACKAGE_JSON_PREVIEW_BYTES + 1)
        let totalRead = 0
        while (totalRead < buf.byteLength) {
          // oxlint-disable-next-line no-await-in-loop -- Bounded single-file read up to 256 KiB + 1 sentinel byte.
          const { bytesRead } = await handle.read(
            buf,
            totalRead,
            buf.byteLength - totalRead,
            totalRead,
          )
          if (bytesRead === 0) break
          totalRead += bytesRead
        }
        if (totalRead > MAX_PACKAGE_JSON_PREVIEW_BYTES) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'package.json exceeds the 256 KiB preview limit.',
            },
          }
        }
        rawText = buf.subarray(0, totalRead).toString('utf8')
      } finally {
        await handle.close()
      }
    } catch {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Could not read package.json.' },
      }
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawText)
    } catch {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'package.json could not be parsed as valid JSON.' },
      }
    }

    const parsedRecord =
      parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
        ? parsedJson
        : undefined
    const packageManagerField: unknown = parsedRecord
      ? Reflect.get(parsedRecord, 'packageManager')
      : undefined
    const packageManager = await detectPackageManager(canonicalProjectRoot, packageManagerField)

    const rawScripts: unknown = parsedRecord ? Reflect.get(parsedRecord, 'scripts') : undefined
    const scripts: PackageJsonScriptPreview[] = []
    if (rawScripts && typeof rawScripts === 'object' && !Array.isArray(rawScripts)) {
      for (const [rawKey, rawValue] of Object.entries(rawScripts)) {
        if (scripts.length >= MAX_PACKAGE_JSON_PREVIEW_SCRIPTS) break
        // Validate exact untrimmed rawKey (reject leading/trailing whitespace & leading '-').
        if (
          !rawKey ||
          rawKey.length > 120 ||
          !SAFE_PACKAGE_SCRIPT_KEY_RE.test(rawKey) ||
          typeof rawValue !== 'string'
        ) {
          continue
        }
        const trimmedVal = rawValue.trim()
        if (!trimmedVal || /[\0\r\n]/u.test(trimmedVal)) continue
        const command = `${packageManager} run ${rawKey}`
        if (command.length > MAX_PROJECT_SCRIPT_COMMAND_CHARS) continue
        scripts.push({
          name: rawKey,
          command,
          suggestedIcon: suggestScriptIcon(rawKey, trimmedVal),
        })
      }
    }

    return {
      ok: true,
      value: {
        projectId: input.projectId,
        found: true,
        packageManager,
        scripts,
      },
    }
  }

  /**
   * Executes ONLY a saved `project_scripts` record for `input.projectId` upon explicit user action.
   * Re-verifies the saved script snapshot immediately before PTY write (preventing stale/deleted
   * command execution) and treats `lastUsedAt` persistence as best-effort after PTY commit so
   * already-submitted commands are never masked by metadata errors.
   */
  async runScript(
    input: ProjectScriptRunInput,
    ownerKey?: string,
  ): Promise<RpcResult<ProjectScriptRunResult>> {
    if (this.options.isClosing?.()) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' },
      }
    }
    if (!this.requireActiveProject(input.projectId)) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Select an active Project first.' },
      }
    }
    const initialScript = this.options.scripts.find(input.projectId, input.scriptId)
    if (!initialScript) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Saved project script was not found.' },
      }
    }
    if (
      input.expectedUpdatedAt !== undefined &&
      initialScript.updatedAt !== input.expectedUpdatedAt
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'This quick script changed on the host. Refresh and try again.',
        },
      }
    }

    const execution = await this.options.terminals.runScriptCommand({
      projectId: input.projectId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.target ? { target: input.target } : {}),
      title: initialScript.name,
      ...(input.cols !== undefined ? { cols: input.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : {}),
      ...(ownerKey ? { ownerKey } : {}),
      resolveCommand: () => {
        const live = this.options.scripts.find(input.projectId, input.scriptId)
        if (
          !live ||
          live.command !== initialScript.command ||
          live.updatedAt !== initialScript.updatedAt
        ) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'This quick script changed or was deleted before it could run.',
            },
          }
        }
        return { ok: true, value: live.command }
      },
    })
    if (!execution.ok) return execution

    let finalScript: ProjectScript = initialScript
    try {
      const touched = this.options.scripts.touchLastUsed(input.projectId, initialScript.id)
      if (touched && touched.command === execution.value.executedCommand) {
        finalScript = touched
      } else if (touched) {
        finalScript = { ...initialScript, lastUsedAt: touched.lastUsedAt }
      }
    } catch {
      // PTY command was already committed; never fail the RPC and risk duplicate execution on retry.
    }

    return {
      ok: true,
      value: {
        script: finalScript,
        terminal: execution.value.terminal,
        reusedTerminal: execution.value.reusedTerminal,
      },
    }
  }
}
