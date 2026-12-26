import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import type { AgentRunInput } from '@pact/agent-runtime'

function canonicalOrResolved(targetPath: string): string {
  const tailSegments: string[] = []
  let current = resolve(targetPath)
  for (;;) {
    try {
      const canonical = realpathSync(current)
      return tailSegments.length ? resolve(canonical, ...tailSegments) : canonical
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        return tailSegments.length ? resolve(current, ...tailSegments) : current
      }
      tailSegments.unshift(relative(parent, current))
      current = parent
    }
  }
}

export function workspaceRelativePath(rawPath: string, cwd: string): string | undefined {
  if (!rawPath || rawPath.length > 4096) return undefined
  for (const ch of rawPath) if (ch.charCodeAt(0) < 32) return undefined
  const canonicalCwd = canonicalOrResolved(cwd)
  const resolvedTarget = canonicalOrResolved(resolve(canonicalCwd, rawPath))
  const rel = relative(canonicalCwd, resolvedTarget).replaceAll('\\', '/')
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel))
    return undefined
  const segments = rel.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return undefined
  return rel
}

export function isAgyBrainArtifactPath(
  rawPath: string,
  cwd: string,
  appDataDir: string | undefined,
  nativeSessionId: string | undefined,
): boolean {
  if (!appDataDir || !nativeSessionId || !rawPath || rawPath.length > 4096) return false
  if (workspaceRelativePath(rawPath, cwd) !== undefined) return false
  const brainDir = canonicalOrResolved(resolve(appDataDir, 'brain', nativeSessionId))
  const resolvedTarget = canonicalOrResolved(resolve(canonicalOrResolved(cwd), rawPath))
  const rel = relative(brainDir, resolvedTarget).replaceAll('\\', '/')
  return Boolean(rel) && !rel.startsWith('../') && rel !== '..' && !isAbsolute(rel)
}

const AGY_PRIMARY_PATH_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'Source',
  'source',
  'OldPath',
  'oldPath',
] as const

const AGY_MOVE_PATH_KEYS = [
  'Destination',
  'destination',
  'TargetPath',
  'targetPath',
  'NewPath',
  'newPath',
  'movePath',
  'move_path',
  'previousPath',
] as const

const AGY_DIFF_MOVE_KEYS = ['movePath', 'move_path', 'previousPath'] as const

function isValidTargetPathString(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 4096) return false
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) < 32 || value.charCodeAt(index) === 127) return false
  }
  return true
}

function collectPathsFromObjectKeys(
  source: object,
  keys: readonly string[],
  found: string[],
  markMoveTarget?: () => void,
): boolean {
  let valid = true
  for (const key of keys) {
    if (!Object.hasOwn(source, key)) continue
    const raw = Reflect.get(source, key)
    if (raw === undefined) continue
    markMoveTarget?.()
    if (isValidTargetPathString(raw)) {
      found.push(raw)
    } else {
      valid = false
    }
  }
  return valid
}

const MAX_NATIVE_CHANGES = 256

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Collects target paths from an Antigravity tool call for Brain Plan write authorization checks. */
export function collectAgyTargetPaths(item: object): {
  paths: string[]
  complete: boolean
  hasMoveTarget: boolean
} {
  const found: string[] = []
  let complete = true
  let hasMoveTarget = false
  const markMoveTarget = (): void => {
    hasMoveTarget = true
  }

  for (const argField of ['args', 'rawInput'] as const) {
    if (!Object.hasOwn(item, argField)) continue
    const container = Reflect.get(item, argField)
    if (container === undefined) continue
    if (!isPlainObject(container)) {
      complete = false
      continue
    }
    if (!collectPathsFromObjectKeys(container, AGY_PRIMARY_PATH_KEYS, found)) {
      complete = false
    }
    if (!collectPathsFromObjectKeys(container, AGY_MOVE_PATH_KEYS, found, markMoveTarget)) {
      complete = false
    }
  }

  if (Object.hasOwn(item, 'locations') && Reflect.get(item, 'locations') !== undefined) {
    const locations = Reflect.get(item, 'locations')
    if (!Array.isArray(locations) || locations.length > MAX_NATIVE_CHANGES) {
      complete = false
    } else {
      for (const loc of locations) {
        const rawPath = isPlainObject(loc) ? Reflect.get(loc, 'path') : undefined
        if (isPlainObject(loc) && isValidTargetPathString(rawPath)) {
          found.push(rawPath)
        } else {
          complete = false
        }
      }
    }
  }

  if (Object.hasOwn(item, 'content') && Reflect.get(item, 'content') !== undefined) {
    const content = Reflect.get(item, 'content')
    if (!Array.isArray(content) || content.length > MAX_NATIVE_CHANGES) {
      complete = false
    } else {
      for (const entry of content) {
        if (!isPlainObject(entry)) {
          complete = false
          continue
        }
        const hasPathField =
          Reflect.get(entry, 'type') === 'diff' ||
          Object.hasOwn(entry, 'path') ||
          AGY_DIFF_MOVE_KEYS.some((moveKey) => Object.hasOwn(entry, moveKey))
        if (!hasPathField) continue
        const rawPath = Reflect.get(entry, 'path')
        if (isValidTargetPathString(rawPath)) found.push(rawPath)
        else complete = false
        if (!collectPathsFromObjectKeys(entry, AGY_DIFF_MOVE_KEYS, found, markMoveTarget)) {
          complete = false
        }
      }
    }
  }

  return { paths: [...new Set(found)], complete, hasMoveTarget }
}

export function nativeEffectsUncertain(
  input: Pick<AgentRunInput, 'host'>,
  reason: string,
  scope: 'unlisted' | 'recorded_files' = 'unlisted',
): void {
  try {
    input.host?.effects?.recordUncertainEffects?.(reason, scope)
  } catch {
    /* Observation never changes a native operation's result. */
  }
}

export function nativeFileChangesSettled(
  input: Pick<AgentRunInput, 'runId' | 'nativeGeneration' | 'host'>,
  state: 'settled' | 'unknown' = 'settled',
  reason?: string,
): void {
  try {
    input.host?.effects?.reportNativeEffects?.({
      runId: input.runId,
      generation: input.nativeGeneration ?? input.runId,
      state,
      ...(reason ? { reason } : {}),
    })
  } catch {
    nativeEffectsUncertain(
      input,
      'The native observation state could not be saved; its final outcome is not confirmed.',
    )
  }
}
