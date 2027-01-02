import { lstatSync, realpathSync } from 'node:fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from 'node:path'

import { SKILL_CATALOG_ITEMS, type SkillBinding } from '@pact/contracts'

import { hasUnsafeGlobTraversal } from '../local-read-glob'
import { collectAgyTargetPaths } from '../native-file-changes'
import { mergeArgsFingerprints } from './frame-validator'
import {
  asString,
  isPlainObject,
  type AgyToolState,
  type ActiveAgyRun,
  type CompactArgsFingerprint,
  type ValidatedAgyFrame,
} from './types'

const AGY_FILE_WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'move_file',
  'rename_file',
])

const AGY_FILE_EDIT_KINDS = new Set(['edit', 'write', 'delete', 'move'])

type AgyObservedToolKind =
  | 'edit'
  | 'write'
  | 'delete'
  | 'move'
  | 'read'
  | 'search'
  | 'fetch'
  | 'execute'
  | 'other'

function classifyAgyToolKind(rawKind: string | undefined): AgyObservedToolKind | undefined {
  const normalized = rawKind?.trim().toLowerCase()
  if (!normalized) return undefined
  if (
    normalized === 'edit' ||
    normalized === 'write' ||
    normalized === 'delete' ||
    normalized === 'move' ||
    normalized === 'read' ||
    normalized === 'search' ||
    normalized === 'fetch' ||
    normalized === 'execute'
  ) {
    return normalized
  }
  return 'other'
}

const AGY_UNAMBIGUOUS_MOVE_SOURCE_KEYS = [
  'SourcePath',
  'source_path',
  'OldPath',
  'oldPath',
  'old_path',
  'previousPath',
] as const

const AGY_GENERIC_MOVE_SOURCE_KEYS = ['Source', 'source', 'From', 'from'] as const

const AGY_UNAMBIGUOUS_MOVE_DEST_KEYS = [
  'DestinationPath',
  'destination_path',
  'NewPath',
  'newPath',
  'new_path',
  'movePath',
  'move_path',
] as const

const AGY_GENERIC_MOVE_DEST_KEYS = ['Destination', 'destination', 'To', 'to'] as const

const AGY_GENERIC_TARGET_KEYS = ['TargetPath', 'targetPath', 'TargetFile', 'target_file'] as const

const AGY_GENERIC_PATH_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'FilePath',
  'File',
  'file',
  'AbsolutePath',
  'absolute_path',
  'DirectoryPath',
  'directory_path',
  'SearchPath',
  'search_path',
  'SearchDirectory',
  'search_directory',
  'FolderPath',
  'folder_path',
] as const

const AGY_PATH_ARRAY_KEYS = ['Paths', 'paths', 'SearchPaths', 'search_paths'] as const

export const AGY_PATH_ARGUMENT_KEYS: ReadonlySet<string> = new Set([
  ...AGY_UNAMBIGUOUS_MOVE_SOURCE_KEYS,
  ...AGY_GENERIC_MOVE_SOURCE_KEYS,
  ...AGY_UNAMBIGUOUS_MOVE_DEST_KEYS,
  ...AGY_GENERIC_MOVE_DEST_KEYS,
  ...AGY_GENERIC_TARGET_KEYS,
  ...AGY_GENERIC_PATH_KEYS,
  ...AGY_PATH_ARRAY_KEYS,
])

const AGY_STRICT_LOCAL_READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'list_directory',
  'find_by_name',
  'grep_search',
  'search_files',
  'glob',
  'grep',
  'ls',
  'read',
])

const AGY_SINGLE_FILE_READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
])

const AGY_FORBIDDEN_LOCAL_READ_ARG_KEYS = new Set([
  'servername',
  'server_name',
  'toolname',
  'tool_name',
  'commandline',
  'command_line',
  'command',
  'cmd',
  'url',
  'uri',
  'domain',
])

const AGY_FORBIDDEN_MCP_TITLE_RE = /^(?:mcp(?:_|__|\b)|call_mcp_tool\b)/iu
const AGY_FORBIDDEN_MCP_NAME_RE = /^mcp(?:_|\b)/iu

function hasControlCharOrOversizedPath(value: string): boolean {
  if (value.length === 0 || value.length > 4096 || value.trim().length === 0) return true
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isUnsafeAgyLocalReadPathSyntax(
  rawTarget: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (hasControlCharOrOversizedPath(rawTarget)) return true
  if (/^[\\/]{2}/u.test(rawTarget)) return true
  if (/^[A-Za-z]:(?![\\/])/u.test(rawTarget)) return true
  if (platform === 'win32' && /^[\\/]/u.test(rawTarget)) return true
  if (platform !== 'win32' && (/^[A-Za-z]:/u.test(rawTarget) || rawTarget.includes('\\'))) {
    return true
  }
  const isWindowsStyle = platform === 'win32' || /^[A-Za-z]:[\\/]/u.test(rawTarget)
  if (isWindowsStyle) {
    const colonIdx = rawTarget.indexOf(':')
    if (colonIdx >= 0 && (colonIdx !== 1 || rawTarget.indexOf(':', 2) >= 0)) return true
    for (const seg of rawTarget.split(/[/\\]/u)) {
      if (!seg || seg === '.' || seg === '..') continue
      if (seg.endsWith('.') || seg.endsWith(' ')) return true
    }
  }
  return false
}

const fileGlobKeys = new Set([
  'glob',
  'globs',
  'include',
  'includes',
  'includepattern',
  'includepatterns',
  'filepattern',
  'file_pattern',
  'pathpattern',
  'path_pattern',
])
const pathPatternTools = new Set(['glob', 'find_by_name', 'search_files'])

function hasForbiddenAgyLocalReadArgOrTitle(
  verifiedName: string,
  item: Record<string, unknown>,
  argSources: readonly Record<string, unknown>[],
): boolean {
  const title = asString(item.title)?.trim()
  if (title && AGY_FORBIDDEN_MCP_TITLE_RE.test(title)) return true
  for (const argsObj of argSources) {
    for (const [key, value] of Object.entries(argsObj)) {
      if (value === undefined) continue
      const field = key.toLowerCase()
      if (AGY_FORBIDDEN_LOCAL_READ_ARG_KEYS.has(field)) return true
      // Grep patterns and queries describe file contents.
      if (
        fileGlobKeys.has(field) ||
        ((field === 'pattern' || field === 'patterns') && pathPatternTools.has(verifiedName))
      ) {
        for (const pattern of Array.isArray(value) ? value : [value]) {
          if (typeof pattern !== 'string' || hasUnsafeGlobTraversal(pattern)) return true
        }
      }
    }
  }
  return false
}

const AGY_MAX_OBSERVED_TARGET_PATHS = 64
const AGY_MAX_OBSERVED_MOVE_ENDPOINTS = 32

export function extractAgyPathEvidenceFromArgs(argsObj: Record<string, unknown>): {
  readonly paths: string[]
  readonly moveSourcePaths: string[]
  readonly moveDestPaths: string[]
  readonly genericPaths: string[]
  readonly genericTargetPaths: string[]
  readonly hasUnambiguousMoveKey: boolean
  readonly hasGenericMoveKey: boolean
  readonly complete: boolean
} {
  const paths: string[] = []
  const moveSourcePaths: string[] = []
  const moveDestPaths: string[] = []
  const genericTargetPaths: string[] = []
  const genericPaths: string[] = []
  let hasUnambiguousMoveKey = false
  let hasGenericMoveKey = false
  let complete = true

  const inspectKeys = (
    keys: readonly string[],
    bucket: string[],
    moveKind: 'none' | 'unambiguous' | 'generic',
  ): void => {
    for (const key of keys) {
      if (!Object.hasOwn(argsObj, key)) continue
      const raw = argsObj[key]
      if (raw === undefined) continue
      if (moveKind === 'unambiguous') hasUnambiguousMoveKey = true
      else if (moveKind === 'generic') hasGenericMoveKey = true
      const val = asString(raw)
      if (!val || hasControlCharOrOversizedPath(val)) {
        complete = false
        continue
      }
      paths.push(val)
      bucket.push(val)
    }
  }

  inspectKeys(AGY_UNAMBIGUOUS_MOVE_SOURCE_KEYS, moveSourcePaths, 'unambiguous')
  inspectKeys(AGY_GENERIC_MOVE_SOURCE_KEYS, moveSourcePaths, 'generic')
  inspectKeys(AGY_UNAMBIGUOUS_MOVE_DEST_KEYS, moveDestPaths, 'unambiguous')
  inspectKeys(AGY_GENERIC_MOVE_DEST_KEYS, moveDestPaths, 'generic')
  inspectKeys(AGY_GENERIC_TARGET_KEYS, genericTargetPaths, 'none')
  inspectKeys(AGY_GENERIC_PATH_KEYS, genericPaths, 'none')

  for (const key of AGY_PATH_ARRAY_KEYS) {
    if (!Object.hasOwn(argsObj, key)) continue
    const raw = argsObj[key]
    if (raw === undefined) continue
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > AGY_MAX_OBSERVED_TARGET_PATHS) {
      complete = false
      continue
    }
    for (const entry of raw) {
      const val = asString(entry)
      if (!val || hasControlCharOrOversizedPath(val)) {
        complete = false
        continue
      }
      paths.push(val)
      genericPaths.push(val)
    }
  }

  // Common move/rename payload shapes:
  // - `{ path: '/tmp/a', destination: '/tmp/b' }`: generic path acts as source
  // - `{ source: '/tmp/a', targetPath: '/tmp/b' }`: generic target acts as destination
  if (moveDestPaths.length > 0 && moveSourcePaths.length === 0 && genericPaths.length > 0) {
    moveSourcePaths.push(...genericPaths)
  }
  if (moveSourcePaths.length > 0 && moveDestPaths.length === 0 && genericTargetPaths.length > 0) {
    moveDestPaths.push(...genericTargetPaths)
  }

  return {
    paths,
    moveSourcePaths,
    moveDestPaths,
    genericPaths,
    genericTargetPaths,
    hasUnambiguousMoveKey,
    hasGenericMoveKey,
    complete,
  }
}

const AGY_FILE_MOVE_NAME_RE =
  /^(?:mv|move|rename)$|(?:^|[_./:-])(?:move|rename)[_./:-](?:file|path|dir|directory)(?:$|[_./:-])|(?:^|[_./:-])(?:file|path|dir|directory)[_./:-](?:move|rename)(?:$|[_./:-])/u

export function classifyAgyFileOperation(input: {
  readonly verifiedName: string
  readonly verifiedKind: AgyObservedToolKind | undefined
  readonly hasDiff: boolean
  readonly hasUnambiguousMoveKey: boolean
  readonly hasGenericMoveKey: boolean
  readonly observedFileEdit?: boolean | undefined
  readonly observedMoveOrRename?: boolean | undefined
}): { readonly isMoveOrRename: boolean; readonly isFileEditTool: boolean } {
  const slashIdx = input.verifiedName.lastIndexOf('/')
  const leafOperationName =
    slashIdx >= 0 ? input.verifiedName.slice(slashIdx + 1) : input.verifiedName
  const isKnownMoveName =
    AGY_FILE_MOVE_NAME_RE.test(input.verifiedName) || AGY_FILE_MOVE_NAME_RE.test(leafOperationName)
  const isKnownFileWriteName =
    AGY_FILE_WRITE_TOOL_NAMES.has(input.verifiedName) ||
    AGY_FILE_WRITE_TOOL_NAMES.has(leafOperationName)
  const isKnownFileEditKind =
    input.verifiedKind !== undefined && AGY_FILE_EDIT_KINDS.has(input.verifiedKind)
  const hasKnownNonFileKind =
    input.verifiedKind !== undefined && !isKnownFileEditKind && input.verifiedKind !== 'other'
  const hasKnownNonFileIdentity =
    ((input.verifiedName.length > 0 && !isKnownFileWriteName && !isKnownMoveName) ||
      hasKnownNonFileKind) &&
    !input.hasDiff &&
    !input.hasUnambiguousMoveKey &&
    !input.observedFileEdit &&
    !input.observedMoveOrRename
  const isMoveOrRename =
    Boolean(input.observedMoveOrRename) ||
    input.verifiedKind === 'move' ||
    isKnownMoveName ||
    input.hasUnambiguousMoveKey ||
    (!hasKnownNonFileIdentity && input.hasGenericMoveKey)
  const isFileEditTool =
    Boolean(input.observedFileEdit) ||
    isMoveOrRename ||
    input.hasDiff ||
    isKnownFileWriteName ||
    isKnownFileEditKind
  return { isMoveOrRename, isFileEditTool }
}

export function hasAgyDiffContent(item: Record<string, unknown>): boolean {
  if (!Array.isArray(item.content)) return false
  for (const entry of item.content) {
    if (isPlainObject(entry) && asString(entry.type)?.trim().toLowerCase() === 'diff') {
      return true
    }
  }
  return false
}

function estimateStringArrayBytes(list: readonly string[] | undefined): number {
  if (!list || list.length === 0) return 0
  let total = 32
  for (const item of list) {
    total += Buffer.byteLength(item, 'utf8') + 16
  }
  return total
}

function estimateArgsFingerprintBytes(fp: CompactArgsFingerprint | undefined): number {
  if (!fp) return 0
  let total = 32 + (fp.fullDigest ? 64 : 0)
  for (const [k, v] of fp.keyDigests.entries()) {
    total += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8') + 16
  }
  return total
}

function computeObservedEvidenceBytes(state: AgyToolState): number {
  return (
    estimateStringArrayBytes(state.observedTargetPaths) +
    estimateStringArrayBytes(state.observedMoveSourcePaths) +
    estimateStringArrayBytes(state.observedMoveDestPaths) +
    estimateStringArrayBytes(state.observedGenericPaths) +
    estimateStringArrayBytes(state.observedGenericTargetPaths) +
    estimateArgsFingerprintBytes(state.observedArgsFingerprint)
  )
}

export function computeCompactAgyToolStateBytes(state: AgyToolState): number {
  return (
    64 +
    Buffer.byteLength(state.toolCallId, 'utf8') +
    Buffer.byteLength(state.name, 'utf8') +
    Buffer.byteLength(state.title, 'utf8') +
    Buffer.byteLength(state.status, 'utf8') +
    (state.detail ? Buffer.byteLength(state.detail, 'utf8') + 16 : 0) +
    (state.progressToken ? Buffer.byteLength(state.progressToken, 'utf8') + 16 : 0) +
    (state.observedEvidenceBytes ?? 0)
  )
}

export function computeFullAgyToolStateBytes(state: AgyToolState, extraBytes = 0): number {
  return (
    computeCompactAgyToolStateBytes(state) +
    extraBytes +
    (state.argsBytes ?? 0) +
    (state.rawInputBytes ?? 0) +
    (state.mergedArgsBytes ?? 0) +
    (state.rawOutputBytes ?? 0) +
    (state.contentBytes ?? 0) +
    (state.locationsBytes ?? 0)
  )
}

export function releaseCompletedToolEvidenceIfIdle(
  state: AgyToolState,
  resizeToolStateBytes?: (state: AgyToolState, nextBytes: number) => void,
): void {
  if (!state.completedEmitted || (state.pendingPermissionCount ?? 0) > 0) return
  state.observedTargetPaths = undefined
  state.observedMoveSourcePaths = undefined
  state.observedMoveDestPaths = undefined
  state.observedGenericPaths = undefined
  state.observedGenericTargetPaths = undefined
  state.observedArgsFingerprint = undefined
  state.observedEvidenceBytes = 0
  resizeToolStateBytes?.(state, computeFullAgyToolStateBytes(state))
}

function appendBoundedUnique(
  existing: string[] | undefined,
  incoming: readonly string[],
  limit: number,
): { readonly list: string[] | undefined; readonly overflowed: boolean } {
  if (incoming.length === 0) return { list: existing, overflowed: false }
  const out = existing ? [...existing] : []
  const seen = new Set(out)
  let overflowed = false
  for (const item of incoming) {
    if (seen.has(item)) continue
    if (out.length >= limit) {
      overflowed = true
      break
    }
    seen.add(item)
    out.push(item)
  }
  return { list: out.length > 0 ? out : existing, overflowed }
}

export function accumulateAgyToolSecurityFacts(
  state: AgyToolState,
  item: Record<string, unknown>,
  validated: ValidatedAgyFrame,
): void {
  const explicitLower = (
    validated.explicitToolName ??
    (validated.mcpWrapper?.kind === 'valid' ? validated.mcpWrapper.canonicalToolName : undefined) ??
    state.explicitToolName ??
    ''
  )
    .trim()
    .toLowerCase()
  const effectiveArgsEvidence =
    validated.mcpWrapper?.kind === 'valid'
      ? validated.mcpWrapper.argsEvidence
      : validated.argsEvidence
  const classifiedKind = classifyAgyToolKind(asString(item.kind))
  if (classifiedKind !== undefined) {
    if (classifiedKind !== 'read' && classifiedKind !== 'search') {
      state.observedNonLocalReadKind = true
    }
    if (state.observedKind !== undefined && state.observedKind !== classifiedKind) {
      state.toolIdentityConflicted = true
      state.denyPendingPermissions = true
    }
    state.observedKind = classifiedKind
  }
  const hasDiff = hasAgyDiffContent(item)
  const collected = collectAgyTargetPaths(item)
  if (
    !collected.complete ||
    effectiveArgsEvidence.kind === 'invalid_or_conflict' ||
    validated.mcpWrapper?.kind === 'invalid'
  ) {
    state.observedTargetEvidenceIncomplete = true
  }
  const argSources = [
    item,
    ...(effectiveArgsEvidence.kind === 'present' ? [effectiveArgsEvidence.args] : []),
    ...(state.mergedArgs ? [state.mergedArgs] : []),
  ]
  if (hasForbiddenAgyLocalReadArgOrTitle(explicitLower, item, argSources)) {
    state.observedForbiddenLocalReadArg = true
  }
  const incomingPaths = [...collected.paths]
  const incomingSources: string[] = []
  const incomingDests: string[] = []
  const incomingGenericPaths: string[] = []
  const incomingGenericTargets: string[] = []
  let hasUnambiguousMoveKey = false
  let hasGenericMoveKey = false
  for (const argsObj of argSources) {
    const extracted = extractAgyPathEvidenceFromArgs(argsObj)
    if (!extracted.complete) state.observedTargetEvidenceIncomplete = true
    if (extracted.hasUnambiguousMoveKey) hasUnambiguousMoveKey = true
    if (extracted.hasGenericMoveKey) hasGenericMoveKey = true
    incomingPaths.push(...extracted.paths)
    incomingSources.push(...extracted.moveSourcePaths)
    incomingDests.push(...extracted.moveDestPaths)
    incomingGenericPaths.push(...extracted.genericPaths)
    incomingGenericTargets.push(...extracted.genericTargetPaths)
  }
  if (collected.hasMoveTarget || hasUnambiguousMoveKey || hasGenericMoveKey) {
    state.observedForbiddenLocalReadArg = true
  }
  const classification = classifyAgyFileOperation({
    verifiedName: explicitLower,
    verifiedKind: classifiedKind ?? state.observedKind,
    hasDiff,
    hasUnambiguousMoveKey,
    hasGenericMoveKey,
    observedFileEdit: state.observedFileEdit,
    observedMoveOrRename: state.observedMoveOrRename,
  })
  if (classification.isMoveOrRename) state.observedMoveOrRename = true
  if (classification.isFileEditTool) state.observedFileEdit = true
  const nextPaths = appendBoundedUnique(
    state.observedTargetPaths,
    incomingPaths,
    AGY_MAX_OBSERVED_TARGET_PATHS,
  )
  state.observedTargetPaths = nextPaths.list
  if (nextPaths.overflowed) state.observedTargetEvidenceIncomplete = true
  const nextSources = appendBoundedUnique(
    state.observedMoveSourcePaths,
    incomingSources,
    AGY_MAX_OBSERVED_MOVE_ENDPOINTS,
  )
  state.observedMoveSourcePaths = nextSources.list
  if (nextSources.overflowed) state.observedTargetEvidenceIncomplete = true
  const nextDests = appendBoundedUnique(
    state.observedMoveDestPaths,
    incomingDests,
    AGY_MAX_OBSERVED_MOVE_ENDPOINTS,
  )
  state.observedMoveDestPaths = nextDests.list
  if (nextDests.overflowed) state.observedTargetEvidenceIncomplete = true
  const nextGenericPaths = appendBoundedUnique(
    state.observedGenericPaths,
    incomingGenericPaths,
    AGY_MAX_OBSERVED_MOVE_ENDPOINTS,
  )
  state.observedGenericPaths = nextGenericPaths.list
  if (nextGenericPaths.overflowed) state.observedTargetEvidenceIncomplete = true
  const nextGenericTargets = appendBoundedUnique(
    state.observedGenericTargetPaths,
    incomingGenericTargets,
    AGY_MAX_OBSERVED_MOVE_ENDPOINTS,
  )
  state.observedGenericTargetPaths = nextGenericTargets.list
  if (nextGenericTargets.overflowed) state.observedTargetEvidenceIncomplete = true
  state.observedEvidenceBytes = computeObservedEvidenceBytes(state)
}

export function isRelativeInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isMissingPathErr(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function canonicalizeTargetPathFailClosed(
  rawTarget: string,
  cwd: string,
): string | undefined {
  const abs = isAbsolute(rawTarget) ? rawTarget : resolvePath(cwd, rawTarget)
  try {
    return realpathSync(abs)
  } catch (initialError) {
    if (!isMissingPathErr(initialError)) return undefined
    // Walk up ONLY past confirmed-missing segments (ENOENT/ENOTDIR, covering brand-new file creation).
    // Fail closed (`undefined`) on permission errors (EACCES), symlink loops (ELOOP), dangling
    // symlinks, or max depth exceeded.
    const segments: string[] = []
    let cursor = abs
    for (let depth = 0; depth < 32; depth += 1) {
      try {
        const st = lstatSync(cursor)
        if (st.isSymbolicLink()) return undefined
      } catch (statError) {
        if (!isMissingPathErr(statError)) return undefined
      }
      const parent = dirname(cursor)
      if (parent === cursor) break
      segments.unshift(basename(cursor))
      cursor = parent
      try {
        return join(realpathSync(cursor), ...segments)
      } catch (ancestorError) {
        if (!isMissingPathErr(ancestorError)) return undefined
      }
    }
    return undefined
  }
}

function isTargetPathInsideCwdOrUnsafe(
  rawTarget: string,
  cwd: string,
  affectsSubtree = false,
): boolean {
  let canonicalCwd: string
  try {
    canonicalCwd = realpathSync(cwd)
  } catch {
    canonicalCwd = resolvePath(cwd)
  }
  const abs = isAbsolute(rawTarget) ? rawTarget : resolvePath(canonicalCwd, rawTarget)
  // Check the lexical directory entry FIRST (parent canonical path + basename) so deleting,
  // moving, or replacing a repo-local symlink pointing outside `cwd` is caught as a workspace edit.
  const parentDir = dirname(abs)
  const canonicalParent =
    parentDir === abs ? abs : canonicalizeTargetPathFailClosed(parentDir, canonicalCwd)
  if (!canonicalParent) return true
  const lexicalEntry = parentDir === abs ? canonicalParent : join(canonicalParent, basename(abs))
  if (isRelativeInsideRoot(canonicalCwd, lexicalEntry)) return true
  if (affectsSubtree && isRelativeInsideRoot(lexicalEntry, canonicalCwd)) return true
  // Also check the resolved target so writing through an external symlink that points INTO `cwd`
  // or hitting a dangling/unverifiable symlink fails closed. For subtree-mutating operations
  // (move/rename/delete), also reject any ancestor directory of `cwd` (bidirectional containment).
  const canonicalTarget = canonicalizeTargetPathFailClosed(rawTarget, canonicalCwd)
  if (!canonicalTarget) return true
  if (isRelativeInsideRoot(canonicalCwd, canonicalTarget)) return true
  if (affectsSubtree && isRelativeInsideRoot(canonicalTarget, canonicalCwd)) return true
  return false
}

const AGY_SUBTREE_DELETE_NAME_RE = /(?:^|[_/-])(?:delete|remove|unlink|rmdir)(?:$|[_/-])/u

export function tryAccumulateAgyToolSecurityFacts(
  state: AgyToolState,
  item: Record<string, unknown>,
  validated: ValidatedAgyFrame,
  resizeToolStateBytes?: (state: AgyToolState, nextBytes: number) => void,
): boolean {
  const candidate: AgyToolState = { ...state }
  const effectiveName =
    validated.explicitToolName ??
    (validated.mcpWrapper?.kind === 'valid' ? validated.mcpWrapper.canonicalToolName : undefined)
  const effectiveArgsEvidence =
    validated.mcpWrapper?.kind === 'valid'
      ? validated.mcpWrapper.argsEvidence
      : validated.argsEvidence
  if (validated.explicitToolNameInvalid || validated.mcpWrapper?.kind === 'invalid') {
    candidate.toolIdentityConflicted = true
    candidate.denyPendingPermissions = true
  } else if (
    effectiveName &&
    candidate.explicitToolName &&
    candidate.explicitToolName !== effectiveName
  ) {
    candidate.toolIdentityConflicted = true
    candidate.denyPendingPermissions = true
  } else if (effectiveName && !candidate.explicitToolName) {
    candidate.explicitToolName = effectiveName
  }
  if (effectiveArgsEvidence.kind === 'invalid_or_conflict') {
    candidate.argsConflicted = true
    candidate.denyPendingPermissions = true
  } else if (effectiveArgsEvidence.kind === 'present') {
    const mergedFp = mergeArgsFingerprints(
      candidate.observedArgsFingerprint,
      effectiveArgsEvidence.fingerprint,
    )
    if (mergedFp.kind === 'conflict') {
      candidate.argsConflicted = true
      candidate.denyPendingPermissions = true
    } else {
      candidate.observedArgsFingerprint = mergedFp.fingerprint
    }
  }
  accumulateAgyToolSecurityFacts(candidate, item, validated)
  try {
    resizeToolStateBytes?.(state, computeFullAgyToolStateBytes(candidate))
  } catch {
    // Preserve prior state and reservation unchanged; latch compact deny flag so any waiting
    // approval for this tool call fails closed without overflowing the 8 MiB tool-state budget.
    state.denyPendingPermissions = true
    return false
  }
  state.explicitToolName = candidate.explicitToolName
  state.toolIdentityConflicted = candidate.toolIdentityConflicted
  state.argsConflicted = candidate.argsConflicted
  state.denyPendingPermissions = candidate.denyPendingPermissions
  state.observedKind = candidate.observedKind
  state.observedNonLocalReadKind = candidate.observedNonLocalReadKind
  state.observedForbiddenLocalReadArg = candidate.observedForbiddenLocalReadArg
  state.observedFileEdit = candidate.observedFileEdit
  state.observedMoveOrRename = candidate.observedMoveOrRename
  state.observedTargetPaths = candidate.observedTargetPaths
  state.observedMoveSourcePaths = candidate.observedMoveSourcePaths
  state.observedMoveDestPaths = candidate.observedMoveDestPaths
  state.observedGenericPaths = candidate.observedGenericPaths
  state.observedGenericTargetPaths = candidate.observedGenericTargetPaths
  state.observedArgsFingerprint = candidate.observedArgsFingerprint
  state.observedTargetEvidenceIncomplete = candidate.observedTargetEvidenceIncomplete
  state.observedEvidenceBytes = candidate.observedEvidenceBytes
  return true
}

function hasVerifiedNonUnknownKind(kind: AgyObservedToolKind | undefined): boolean {
  return kind !== undefined && kind !== 'other'
}

export function isAgyToolStateDisallowedWorkspaceWrite(
  state: AgyToolState,
  cwd: string,
  options?: { readonly allowPendingIdentity?: boolean | undefined },
): boolean {
  if (
    state.denyPendingPermissions ||
    state.toolIdentityConflicted ||
    state.argsConflicted ||
    state.invalidStatus ||
    state.invalidProgressToken ||
    state.completedEmitted
  ) {
    return true
  }
  const verifiedName = (state.explicitToolName ?? '').trim().toLowerCase()
  if (verifiedName === 'call_mcp_tool') return true
  const verifiedKind = state.observedKind
  const isMoveOrRename = Boolean(state.observedMoveOrRename)
  const isFileEditTool = Boolean(state.observedFileEdit) || isMoveOrRename
  if (!verifiedName && !hasVerifiedNonUnknownKind(verifiedKind) && !isFileEditTool) {
    return !options?.allowPendingIdentity
  }
  if (!isFileEditTool) return false
  if (state.observedTargetEvidenceIncomplete) return true
  const candidatePaths = new Set<string>(state.observedTargetPaths ?? [])
  const moveSourcePaths = new Set<string>(state.observedMoveSourcePaths ?? [])
  const moveDestPaths = new Set<string>(state.observedMoveDestPaths ?? [])
  const genericPaths = new Set<string>(state.observedGenericPaths ?? [])
  const genericTargetPaths = new Set<string>(state.observedGenericTargetPaths ?? [])
  if (moveDestPaths.size > 0 && moveSourcePaths.size === 0 && genericPaths.size > 0) {
    for (const val of genericPaths) moveSourcePaths.add(val)
  }
  if (moveSourcePaths.size > 0 && moveDestPaths.size === 0 && genericTargetPaths.size > 0) {
    for (const val of genericTargetPaths) moveDestPaths.add(val)
  }
  if (candidatePaths.size === 0) return true
  if (isMoveOrRename && (moveSourcePaths.size === 0 || moveDestPaths.size === 0)) return true
  const affectsSubtree =
    isMoveOrRename || verifiedKind === 'delete' || AGY_SUBTREE_DELETE_NAME_RE.test(verifiedName)
  for (const target of candidatePaths) {
    if (isTargetPathInsideCwdOrUnsafe(target, cwd, affectsSubtree)) return true
  }
  return false
}

export function isAgyRoleReadOnlyDisallowedWorkspaceWrite(
  exactToolName: string,
  toolCall: unknown,
  argsEvidence: ValidatedAgyFrame['argsEvidence'],
  cwd: string,
  existingTool?: AgyToolState,
  options?: { readonly allowPendingIdentity?: boolean | undefined },
): boolean {
  if (
    !isPlainObject(toolCall) ||
    existingTool?.toolIdentityConflicted ||
    existingTool?.argsConflicted ||
    existingTool?.completedEmitted ||
    argsEvidence.kind === 'invalid_or_conflict'
  ) {
    return true
  }
  const verifiedName = (exactToolName || existingTool?.explicitToolName || '').trim().toLowerCase()
  if (verifiedName === 'call_mcp_tool') return true
  const verifiedKind = classifyAgyToolKind(asString(toolCall.kind)) ?? existingTool?.observedKind
  const hasDiff =
    hasAgyDiffContent(toolCall) ||
    (existingTool ? hasAgyDiffContent({ content: existingTool.content }) : false)
  const collected = collectAgyTargetPaths(toolCall)
  const historicalCollected =
    existingTool && (existingTool.locations || existingTool.content)
      ? collectAgyTargetPaths({
          ...(existingTool.locations ? { locations: existingTool.locations } : {}),
          ...(existingTool.content ? { content: existingTool.content } : {}),
        })
      : { paths: [] as string[], complete: true, hasMoveTarget: false }
  const candidatePaths = new Set<string>([
    ...collected.paths,
    ...historicalCollected.paths,
    ...(existingTool?.observedTargetPaths ?? []),
  ])
  const moveSourcePaths = new Set<string>(existingTool?.observedMoveSourcePaths ?? [])
  const moveDestPaths = new Set<string>(existingTool?.observedMoveDestPaths ?? [])
  const genericPaths = new Set<string>(existingTool?.observedGenericPaths ?? [])
  const genericTargetPaths = new Set<string>(existingTool?.observedGenericTargetPaths ?? [])
  let argsComplete = true
  let hasUnambiguousMoveKey = false
  let hasGenericMoveKey = false
  const argSources = [
    toolCall,
    ...(argsEvidence.kind === 'present' ? [argsEvidence.args] : []),
    ...(existingTool?.mergedArgs ? [existingTool.mergedArgs] : []),
  ]
  for (const argsObj of argSources) {
    const extracted = extractAgyPathEvidenceFromArgs(argsObj)
    if (!extracted.complete) argsComplete = false
    if (extracted.hasUnambiguousMoveKey) hasUnambiguousMoveKey = true
    if (extracted.hasGenericMoveKey) hasGenericMoveKey = true
    for (const val of extracted.paths) candidatePaths.add(val)
    for (const val of extracted.moveSourcePaths) moveSourcePaths.add(val)
    for (const val of extracted.moveDestPaths) moveDestPaths.add(val)
    for (const val of extracted.genericPaths) genericPaths.add(val)
    for (const val of extracted.genericTargetPaths) genericTargetPaths.add(val)
  }
  // Cross-frame move endpoint pairing when source/path and dest/target arrive in separate frames:
  if (moveDestPaths.size > 0 && moveSourcePaths.size === 0 && genericPaths.size > 0) {
    for (const val of genericPaths) moveSourcePaths.add(val)
  }
  if (moveSourcePaths.size > 0 && moveDestPaths.size === 0 && genericTargetPaths.size > 0) {
    for (const val of genericTargetPaths) moveDestPaths.add(val)
  }
  const { isMoveOrRename, isFileEditTool } = classifyAgyFileOperation({
    verifiedName,
    verifiedKind,
    hasDiff,
    hasUnambiguousMoveKey,
    hasGenericMoveKey,
    observedFileEdit: existingTool?.observedFileEdit,
    observedMoveOrRename: existingTool?.observedMoveOrRename,
  })
  if (!verifiedName && !hasVerifiedNonUnknownKind(verifiedKind) && !isFileEditTool) {
    // Fail closed when neither permission frame nor prior tool_call supplied verified identity
    // (unless caller explicitly defers while lagging notifications sync within the bounded window).
    return !options?.allowPendingIdentity
  }
  if (!isFileEditTool) return false
  if (existingTool?.observedTargetEvidenceIncomplete) return true
  if (
    !collected.complete ||
    !historicalCollected.complete ||
    !argsComplete ||
    candidatePaths.size === 0
  ) {
    // Fail closed for edit/write tools whose target paths cannot be verified outside `cwd`.
    return true
  }
  if (isMoveOrRename && (moveSourcePaths.size === 0 || moveDestPaths.size === 0)) {
    // Move/rename requires independently verified source AND destination endpoints.
    return true
  }
  const affectsSubtree =
    isMoveOrRename || verifiedKind === 'delete' || AGY_SUBTREE_DELETE_NAME_RE.test(verifiedName)
  for (const target of candidatePaths) {
    if (isTargetPathInsideCwdOrUnsafe(target, cwd, affectsSubtree)) return true
  }
  return false
}

function normalizePathForAppDataContainment(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32' || platform === 'darwin' ? candidate.toLowerCase() : candidate
}

// Recheck the physical file at admission and immediately before the permission reply.
// Only the app-data root itself may be an alias (e.g. /tmp on macOS).
function builtinSkillFile(
  target: string,
  cwd: string,
  appDataDirs: readonly string[],
): string | undefined {
  if (
    !isAbsolute(target) ||
    isUnsafeAgyLocalReadPathSyntax(target) ||
    Buffer.byteLength(target) > 4096 ||
    target.split(/[\\/]/u).includes('..') ||
    basename(target).toLowerCase() !== 'skill.md'
  )
    return undefined
  const abs = resolvePath(target)
  const normalizedTarget = normalizePathForAppDataContainment(abs)
  for (const dir of appDataDirs) {
    if (!isAbsolute(dir) || isUnsafeAgyLocalReadPathSyntax(dir)) continue
    try {
      const root = realpathSync(dir)
      const base = [resolvePath(cwd, dir), root]
        .map((path) => normalizePathForAppDataContainment(path))
        .find((path) => isRelativeInsideRoot(join(path, 'builtin', 'skills'), normalizedTarget))
      if (!base) continue
      const expected = join(root, relative(base, normalizedTarget))
      const lexicalEntry = join(realpathSync(dirname(abs)), basename(abs))
      const canonicalTarget = realpathSync(abs)
      const stat = lstatSync(abs)
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        Buffer.byteLength(canonicalTarget) > 4096 ||
        isUnsafeAgyLocalReadPathSyntax(canonicalTarget) ||
        normalizePathForAppDataContainment(lexicalEntry) !==
          normalizePathForAppDataContainment(expected) ||
        normalizePathForAppDataContainment(canonicalTarget) !==
          normalizePathForAppDataContainment(expected)
      )
        return undefined
      return canonicalTarget
    } catch {
      // A missing file or inaccessible root cannot establish a grant.
    }
  }
  return undefined
}

export function extractAllowedAgyBuiltinSkillFiles(
  boundSkills: readonly SkillBinding[],
  cwd: string,
  appDataDirs: readonly string[],
): readonly string[] {
  const files = new Set<string>()
  let candidates = 0
  for (const skill of boundSkills) {
    if (skill.agentId !== 'agy' || skill.source !== 'system' || !skill.path) continue
    if (++candidates > SKILL_CATALOG_ITEMS * 2) break
    const file = builtinSkillFile(skill.path, cwd, appDataDirs)
    if (file) files.add(file)
  }
  return Object.freeze([...files])
}

// An echoed input may settle before its Steer RPC returns. Promote each grant only
// after the consumption barrier, keeping earlier permission waits on their own snapshot.
export function confirmedAgySkillFiles(run: ActiveAgyRun): readonly string[] {
  for (const entry of run.steeredInputs.values()) {
    if (!entry.selectedSkillFiles || !entry.consumed || !entry.consumptionPersisted) continue
    run.allowedExactReadFiles = Object.freeze([
      ...new Set([...(run.allowedExactReadFiles ?? []), ...entry.selectedSkillFiles]),
    ])
    delete entry.selectedSkillFiles
  }
  return run.allowedExactReadFiles ?? []
}

export function isTargetInsideAnyAgyAppDataDir(
  rawTarget: string,
  cwd: string,
  appDataDirs: readonly string[],
  bidirectional = false,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (appDataDirs.length === 0 || isUnsafeAgyLocalReadPathSyntax(rawTarget, platform)) return true
  let canonicalCwd: string
  try {
    canonicalCwd = realpathSync(cwd)
  } catch {
    canonicalCwd = resolvePath(cwd)
  }
  const abs = resolvePath(canonicalCwd, rawTarget)
  const parentDir = dirname(abs)
  const canonicalParent =
    parentDir === abs ? abs : canonicalizeTargetPathFailClosed(parentDir, canonicalCwd)
  if (!canonicalParent) return true
  const lexicalEntry = parentDir === abs ? canonicalParent : join(canonicalParent, basename(abs))
  const canonicalTarget = canonicalizeTargetPathFailClosed(rawTarget, canonicalCwd)
  if (!canonicalTarget) return true

  const targetCandidates = [abs, lexicalEntry, canonicalTarget].map((p) =>
    normalizePathForAppDataContainment(p, platform),
  )
  for (const rawAppDir of appDataDirs) {
    if (!rawAppDir || hasControlCharOrOversizedPath(rawAppDir)) return true
    const lexicalAppDir = resolvePath(rawAppDir)
    const canonicalAppDir = canonicalizeTargetPathFailClosed(rawAppDir, canonicalCwd)
    const appDirRoots = [lexicalAppDir, ...(canonicalAppDir ? [canonicalAppDir] : [])].map((p) =>
      normalizePathForAppDataContainment(p, platform),
    )
    for (const root of appDirRoots) {
      for (const candidate of targetCandidates) {
        if (isRelativeInsideRoot(root, candidate)) return true
        if (bidirectional && isRelativeInsideRoot(candidate, root)) return true
      }
    }
  }
  return false
}

function isAllowedStrictLocalReadToolIdentity(
  verifiedName: string,
  verifiedKind: AgyObservedToolKind | undefined,
): boolean {
  if (verifiedName.length > 0) {
    if (
      verifiedName === 'call_mcp_tool' ||
      verifiedName.includes('/') ||
      AGY_FORBIDDEN_MCP_NAME_RE.test(verifiedName) ||
      !AGY_STRICT_LOCAL_READ_TOOL_NAMES.has(verifiedName)
    ) {
      return false
    }
    return verifiedKind === undefined || verifiedKind === 'read' || verifiedKind === 'search'
  }
  return verifiedKind === 'read' || verifiedKind === 'search'
}

export function isAgyToolStateDisallowedStrictLocalRead(
  state: AgyToolState,
  cwd: string,
  appDataDirs: readonly string[],
  requireCwdInterior = false,
  allowedExactReadFiles?: readonly string[],
  requireExactReadFile = false,
): boolean {
  if (
    state.denyPendingPermissions ||
    state.toolIdentityConflicted ||
    state.argsConflicted ||
    state.invalidStatus ||
    state.invalidProgressToken ||
    state.completedEmitted ||
    state.observedFileEdit ||
    state.observedMoveOrRename ||
    state.observedNonLocalReadKind ||
    state.observedForbiddenLocalReadArg ||
    state.observedTargetEvidenceIncomplete
  ) {
    return true
  }
  const verifiedName = (state.explicitToolName ?? '').trim().toLowerCase()
  const verifiedKind = state.observedKind
  if (!isAllowedStrictLocalReadToolIdentity(verifiedName, verifiedKind)) return true
  return !allowedLocalReadPaths(
    verifiedName,
    new Set(state.observedTargetPaths),
    cwd,
    appDataDirs,
    requireCwdInterior,
    allowedExactReadFiles,
    requireExactReadFile,
  )
}

export function accumulateExistingAgyPermissionToolState(
  existingTracked: AgyToolState,
  rawToolCall: unknown,
  validated: ValidatedAgyFrame,
  resizeToolStateBytes?: (state: AgyToolState, nextBytes: number) => void,
): boolean {
  if (validated.explicitToolNameInvalid) {
    existingTracked.toolIdentityConflicted = true
    existingTracked.denyPendingPermissions = true
  }
  return isPlainObject(rawToolCall)
    ? tryAccumulateAgyToolSecurityFacts(
        existingTracked,
        rawToolCall,
        validated,
        resizeToolStateBytes,
      )
    : true
}

export function isAgyStrictReadOnlyAllowedLocalRead(
  exactToolName: string,
  toolCall: unknown,
  validated: ValidatedAgyFrame,
  argsEvidence: ValidatedAgyFrame['argsEvidence'],
  cwd: string,
  appDataDirs: readonly string[],
  existingTool?: AgyToolState,
  requireCwdInterior = false,
  allowedExactReadFiles?: readonly string[],
  requireExactReadFile = false,
): boolean {
  if (
    !isPlainObject(toolCall) ||
    validated.explicitToolNameInvalid ||
    validated.mcpWrapper !== undefined ||
    argsEvidence.kind === 'invalid_or_conflict' ||
    existingTool?.denyPendingPermissions ||
    existingTool?.toolIdentityConflicted ||
    existingTool?.argsConflicted ||
    existingTool?.invalidStatus ||
    existingTool?.invalidProgressToken ||
    existingTool?.completedEmitted ||
    existingTool?.observedFileEdit ||
    existingTool?.observedMoveOrRename ||
    existingTool?.observedNonLocalReadKind ||
    existingTool?.observedForbiddenLocalReadArg ||
    existingTool?.observedTargetEvidenceIncomplete
  ) {
    return false
  }
  const verifiedName = (exactToolName || existingTool?.explicitToolName || '').trim().toLowerCase()
  const incomingKind = classifyAgyToolKind(asString(toolCall.kind))
  if (
    incomingKind !== undefined &&
    existingTool?.observedKind !== undefined &&
    incomingKind !== existingTool.observedKind
  ) {
    return false
  }
  const verifiedKind = incomingKind ?? existingTool?.observedKind
  if (!isAllowedStrictLocalReadToolIdentity(verifiedName, verifiedKind)) return false
  const hasDiff =
    hasAgyDiffContent(toolCall) ||
    (existingTool ? hasAgyDiffContent({ content: existingTool.content }) : false)
  if (hasDiff) return false
  const argSources = [
    toolCall,
    ...(argsEvidence.kind === 'present' ? [argsEvidence.args] : []),
    ...(existingTool?.mergedArgs ? [existingTool.mergedArgs] : []),
  ]
  if (hasForbiddenAgyLocalReadArgOrTitle(verifiedName, toolCall, argSources)) return false
  const collected = collectAgyTargetPaths(toolCall)
  const historicalCollected =
    existingTool && (existingTool.locations || existingTool.content)
      ? collectAgyTargetPaths({
          ...(existingTool.locations ? { locations: existingTool.locations } : {}),
          ...(existingTool.content ? { content: existingTool.content } : {}),
        })
      : { paths: [] as string[], complete: true, hasMoveTarget: false }
  if (
    !collected.complete ||
    collected.hasMoveTarget ||
    !historicalCollected.complete ||
    historicalCollected.hasMoveTarget
  ) {
    return false
  }
  const candidatePaths = new Set<string>([
    ...collected.paths,
    ...historicalCollected.paths,
    ...(existingTool?.observedTargetPaths ?? []),
  ])
  for (const argsObj of argSources) {
    const extracted = extractAgyPathEvidenceFromArgs(argsObj)
    if (!extracted.complete || extracted.hasUnambiguousMoveKey || extracted.hasGenericMoveKey) {
      return false
    }
    for (const val of extracted.paths) candidatePaths.add(val)
  }
  return allowedLocalReadPaths(
    verifiedName,
    candidatePaths,
    cwd,
    appDataDirs,
    requireCwdInterior,
    allowedExactReadFiles,
    requireExactReadFile,
  )
}

function matchesSelectedSkillFile(allowed: string, file: string): boolean {
  if (allowed === file) return true
  if (normalizePathForAppDataContainment(allowed) !== normalizePathForAppDataContainment(file))
    return false
  // A case-sensitive volume may contain two distinct Skills differing only in case.
  try {
    const selected = lstatSync(allowed, { bigint: true })
    const actual = lstatSync(file, { bigint: true })
    return selected.isFile() && selected.dev === actual.dev && selected.ino === actual.ino
  } catch {
    return false
  }
}

function allowedLocalReadPaths(
  verifiedName: string,
  candidatePaths: ReadonlySet<string>,
  cwd: string,
  appDataDirs: readonly string[],
  requireCwdInterior: boolean,
  allowedExactReadFiles: readonly string[] | undefined,
  requireExactReadFile: boolean,
): boolean {
  if (
    allowedExactReadFiles?.length &&
    candidatePaths.size > 0 &&
    AGY_SINGLE_FILE_READ_TOOL_NAMES.has(verifiedName)
  ) {
    const files = Array.from(candidatePaths, (target) => builtinSkillFile(target, cwd, appDataDirs))
    if (
      allowedExactReadFiles.some((allowed) =>
        files.every((file) => file && matchesSelectedSkillFile(allowed, file)),
      )
    )
      return true
  }
  if (requireExactReadFile) return false
  if (requireCwdInterior && !AGY_STRICT_LOCAL_READ_TOOL_NAMES.has(verifiedName)) return false
  if (candidatePaths.size === 0) return false
  if (requireCwdInterior) {
    try {
      const root = realpathSync(cwd)
      for (const path of candidatePaths) {
        if (
          path.split(/[\\/]/u).includes('..') ||
          isUnsafeAgyLocalReadPathSyntax(path) ||
          !isRelativeInsideRoot(root, realpathSync(resolvePath(root, path)))
        )
          return false
      }
    } catch {
      return false
    }
  }
  const bidirectional = !AGY_SINGLE_FILE_READ_TOOL_NAMES.has(verifiedName)
  for (const target of candidatePaths) {
    if (isTargetInsideAnyAgyAppDataDir(target, cwd, appDataDirs, bidirectional)) return false
  }
  return true
}

export function isAgyCwdInteriorAllowedLocalRead(
  exactToolName: string,
  toolCall: unknown,
  validated: ValidatedAgyFrame,
  argsEvidence: ValidatedAgyFrame['argsEvidence'],
  cwd: string,
  appDataDirs: readonly string[],
  existingTool?: AgyToolState,
  allowedExactReadFiles?: readonly string[],
): boolean {
  return isAgyStrictReadOnlyAllowedLocalRead(
    exactToolName,
    toolCall,
    validated,
    argsEvidence,
    cwd,
    appDataDirs,
    existingTool,
    true,
    allowedExactReadFiles,
  )
}
