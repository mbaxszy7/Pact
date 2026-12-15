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

import { collectAgyTargetPaths } from '../native-file-changes'
import { mergeArgsFingerprints } from './frame-validator'
import {
  asString,
  isPlainObject,
  type AgyToolState,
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

type AgyObservedToolKind = 'edit' | 'write' | 'delete' | 'move' | 'read' | 'execute' | 'other'

function classifyAgyToolKind(rawKind: string | undefined): AgyObservedToolKind | undefined {
  const normalized = rawKind?.trim().toLowerCase()
  if (!normalized) return undefined
  if (
    normalized === 'edit' ||
    normalized === 'write' ||
    normalized === 'delete' ||
    normalized === 'move' ||
    normalized === 'read' ||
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

const AGY_GENERIC_PATH_KEYS = ['Path', 'path', 'file_path', 'filePath', 'File', 'file'] as const

const AGY_MAX_OBSERVED_TARGET_PATHS = 64
const AGY_MAX_OBSERVED_MOVE_ENDPOINTS = 32

function extractAgyPathEvidenceFromArgs(argsObj: Record<string, unknown>): {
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
      if (!val || !val.trim()) {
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

function hasAgyDiffContent(item: Record<string, unknown>): boolean {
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

function isRelativeInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isMissingPathErr(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function canonicalizeTargetPathFailClosed(rawTarget: string, cwd: string): string | undefined {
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
